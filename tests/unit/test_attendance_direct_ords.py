"""Direct Oracle approval still has durable custody and two explicit exclusions."""

import asyncio
from copy import deepcopy
from datetime import timedelta

import httpx

import pytest
from sqlalchemy import select

from test_attendance_force_release import store as store
from test_attendance_repair import CORRECT_CNIC, WRONG_CNIC, repair_store as repair_store
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_force_delivery as delivery
from zk_add import attendance_force_release as force
from zk_add import worker
from zk_add.attendance_legacy_uid import matches_original, potentially_recoverable
from zk_add.attendance_direct_ords_schemas import DirectOrdsStartRequest
from zk_add.attendance_recovery import RecoveryError
from zk_add.crypto import decrypt_json, encrypt_cnic, format_cnic
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision as Decision,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Job,
    Connector,
    DeviceUser,
    OrdsOutbox,
)
from zk_add.settings import settings
from zk_add.time_utils import utc_now


def request(event_id, *, key="direct-approval-one", choice=None, send_now=False, db=None):
    """A send request; a CNIC choice echoes the evidence digest the preview shows."""
    digest = direct.preview(db, [event_id])["rows"][0]["evidence_digest"] if choice else None
    return DirectOrdsStartRequest(
        event_ids=[event_id], reason="Administrator reviewed saved punch",
        password="test-admin-password", idempotency_key=key,
        cnic_choices=[{"event_id": event_id, "choice": choice, "evidence_digest": digest}] if choice else [],
        send_now_event_ids=[event_id] if send_now else [],
    )


def source_ready(sessions):
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.cnic_encrypted = encrypt_cnic(CORRECT_CNIC)
        event.display_name = "Captured employee"
        db.commit()
        return event.id


def damaged_uid(original="a" * 64):
    return original[:32] + "?\x14??" + original[36:]


def test_only_one_four_character_legacy_block_can_match_an_original():
    original = "a" * 64
    damaged = damaged_uid(original)
    assert potentially_recoverable(damaged)
    assert matches_original(damaged, original)
    assert potentially_recoverable(original[:32] + "b\b??" + original[36:])
    assert matches_original(original[:32] + "b\b??" + original[36:], original)
    assert matches_original(original[:24] + "????" + original[28:], original)
    assert not potentially_recoverable(original[:32] + "?\x14" + original[34:])
    assert not potentially_recoverable("????" + original[4:])
    assert not potentially_recoverable(original[:25] + "?" + original[26:34] + "??" + original[36:])
    assert not matches_original(damaged, "b" + original[1:])


def test_damaged_legacy_uid_verifies_existing_oracle_row_without_post(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    original = "a" * 64
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.event_uid = damaged_uid(original)
        db.commit()
        assert direct.identity_hints_for_page(db, [event])[event_id]["eligible"] is True
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    _normal, forced = delivery.split_claims(worker.claim_ords_batch(1))
    assert len(forced) == 1
    calls = []

    async def checked(path, *, payload):
        calls.append(path)
        assert payload["items"][0]["event_uid"] == damaged_uid(original)
        return {"success": True, "results": [{
            "event_uid": damaged_uid(original), "classification": "LEGACY_SOURCE_MATCH",
            "matched_event_uid": original, "current_content_token": "c" * 64,
        }]}

    monkeypatch.setattr(delivery, "_ords_request", checked)
    asyncio.run(delivery.deliver_forced(forced, concurrency=1))
    assert calls == ["raw-captures/identity-repairs/check"]
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        item = db.scalar(select(Item))
        assert event.event_uid == damaged_uid(original)
        assert event.ords_status == "ACKED_CHECK"
        assert event.oracle_confirmation_path == "ADD_FORCE_LEGACY_SOURCE_CHECK"
        assert item.status == "CONFIRMED"
        assert item.result["matched_oracle_event_uid"] == original


@pytest.mark.parametrize("classification", [
    "LEGACY_SOURCE_MISSING", "LEGACY_SOURCE_CONFLICT", "LEGACY_SOURCE_AMBIGUOUS",
])
def test_damaged_legacy_uid_never_inserts_when_oracle_cannot_match(store, monkeypatch, classification):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        db.get(AttendanceEvent, event_id).event_uid = damaged_uid()
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    _normal, forced = delivery.split_claims(worker.claim_ords_batch(1))

    async def checked(_path, *, payload):
        return {"success": True, "results": [{
            "event_uid": payload["items"][0]["event_uid"], "classification": classification,
        }]}

    monkeypatch.setattr(delivery, "_ords_request", checked)
    asyncio.run(delivery.deliver_forced(forced, concurrency=1))
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        assert event.ords_status == "QUARANTINED_INVALID_EVENT_UID"
        assert event.oracle_confirmed_at is None
        assert db.scalar(select(Item)).error_code == classification


def test_saved_legacy_approval_can_be_rechecked_idempotently(store):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        db.get(AttendanceEvent, event_id).event_uid = damaged_uid()
        job = direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    _normal, forced = delivery.split_claims(worker.claim_ords_batch(1))
    delivery.persist_result(forced[0], "INVALID_EVENT_UID")
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        job = db.get(Job, job.id)
        assert job.status == "COMPLETED_WITH_REVIEW"
        assert direct.recheck_legacy(db, job, actor="operator") == 1
        assert direct.recheck_legacy(db, job, actor="operator") == 0
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        assert event.ords_status == "PENDING"
        assert db.scalar(select(Item)).status == "WAITING_ORACLE"
        assert db.get(Job, job.id).status == "WAITING_ORACLE"


def test_identity_conflict_is_approved_and_queued_without_rewriting_source(store):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        original_uid = event.event_uid
        original_identity = event.identity_resolution_status
        job = direct.create(db, actor="operator", request=request(event_id))
        assert direct.create(db, actor="operator", request=request(event_id)).id == job.id
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        decision = db.scalar(select(Decision))
        outbox = db.scalar(select(OrdsOutbox))
        item = db.scalar(select(Item))
        assert event.event_uid == original_uid
        assert event.identity_resolution_status == original_identity
        assert event.ords_status == outbox.status == "PENDING"
        assert decision.proof["policy"] == direct.POLICY
        assert item.status == "WAITING_ORACLE"
        assert direct.approved_payload(db, event, db.get(Connector, event.connector_id), decision) is not None
        assert len(db.scalars(select(Decision)).all()) == 1


@pytest.mark.parametrize("missing", ["user", "current_cnic"])
def test_only_unknown_user_or_missing_cnic_is_excluded(store, missing):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        if missing == "user":
            db.scalar(select(DeviceUser)).present = False
        else:
            db.scalar(select(DeviceUser)).cnic_encrypted = None
        db.commit()
    with sessions() as db:
        job = direct.create(db, actor="operator", request=request(event_id))
        db.commit()
        assert job.status == "COMPLETED_WITH_REVIEW"
        assert db.scalar(select(Item)).error_code == ("UNKNOWN_USER" if missing == "user" else "CNIC_MISSING")
        assert db.scalar(select(Decision)) is None


def test_held_punch_without_saved_cnic_uses_synced_user_and_keeps_source_unchanged(store):
    sessions, _connector_id, _uid = store
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event_id = event.id
        original_uid = event.event_uid
        event.cnic_encrypted = None
        event.display_name = None
        event.ords_status = "BLOCKED_IDENTITY"
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        hint = direct.identity_hints_for_page(db, [event])[event_id]
        # No retained identity interval covers this older punch, so today's
        # CNIC is never used by user ID alone: the administrator must choose it.
        # The row has no CNIC of its own, so the hint carries the synced
        # user's CNIC in full for the "CNIC on synced user" line.
        assert hint == {
            "eligible": True, "cnic_source": "SYNCED_USER", "exclusion": None,
            "punch_time_cnic": "NONE", "cnic_choice_required": True,
            "current_cnic": "35202-1234567-1", "current_name": "Correct Name",
            "hr_confirmation_required": False,
        }
        assert hint["current_cnic"] == format_cnic(CORRECT_CNIC)
        direct.create(db, actor="operator", request=request(event_id, choice="CURRENT", db=db))
        db.commit()
        item = db.scalar(select(Item))
        assert item.status == "READY"
        assert item.result["cnic_source"] == "SYNCED_USER"
        assert item.result["cnic_choice"] == "CURRENT"
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        decision = db.scalar(select(Decision))
        payload = direct.approved_payload(db, event, db.get(Connector, event.connector_id), decision)
        assert payload["cnic"] == CORRECT_CNIC
        assert payload["employee_name"] == db.scalar(select(DeviceUser)).display_name
        assert event.cnic_encrypted is None
        assert event.display_name is None
        assert event.event_uid == original_uid
        assert event.ords_status == "PENDING"
        assert db.scalar(select(Item)).status == "WAITING_ORACLE"
        approved = force.metadata_for_page(db, [event])[event_id]["approved_identity"]
        # The approved CNIC is shown in full, as written.
        assert approved == {
            "display_name": payload["employee_name"],
            "cnic_masked": format_cnic(CORRECT_CNIC),
        }
        assert approved["cnic_masked"] == "35202-1234567-1"
        decision.payload_digest = "0" * 64
        assert force.metadata_for_page(db, [event])[event_id]["approved_identity"] is None


@pytest.mark.parametrize("missing_serial", [None, ""])
def test_approved_direct_missing_serial_checks_frozen_unknown_namespace(
    store, monkeypatch, missing_serial,
):
    sessions, _connector_id, _uid = store
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.device_serial = missing_serial
        event_id = event.id
        direct.create(db, actor="operator", request=request(event_id, choice="CURRENT", db=db))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
        decision = db.scalar(select(Decision))
        frozen_proof = deepcopy(decision.proof)
        frozen_payload = decrypt_json(decision.payload_encrypted)
        frozen_digest = decision.payload_digest
        assert frozen_proof["terminal"] == missing_serial
        assert frozen_proof["immutable_facts"]["device_serial"] == missing_serial
        assert frozen_payload["device_serial"] == "unknown"

    ordinary, claims = delivery.split_claims(worker.claim_ords_batch(1))
    assert not ordinary and len(claims) == 1
    claim = claims[0]
    assert claim["payload"] == frozen_payload
    assert claim["check"]["terminal_serial"] == "unknown"
    checked_facts = claim["check"]["items"][0]["immutable_facts"]
    assert checked_facts == {**frozen_proof["immutable_facts"], "device_serial": "unknown"}
    assert claim["check"]["items"][0]["immutable_facts_digest"] == delivery._protected_digest(checked_facts)
    calls = []

    async def checked(path, *, payload):
        calls.append(path)
        assert payload["items"][0]["immutable_facts"]["device_serial"] == "unknown"
        return {"success": True, "results": [{
            "event_uid": payload["items"][0]["event_uid"],
            "classification": "MATCH", "current_content_token": "c" * 64,
        }]}

    monkeypatch.setattr(delivery, "_ords_request", checked)
    asyncio.run(delivery.deliver_forced(claims, concurrency=1))
    assert calls == ["raw-captures/identity-repairs/check"]
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        decision = db.scalar(select(Decision))
        assert event.device_serial == missing_serial
        assert event.ords_status == "ACKED_CHECK"
        assert decision.proof == frozen_proof
        assert decision.payload_digest == frozen_digest
        assert decrypt_json(decision.payload_encrypted) == frozen_payload
        assert db.scalar(select(Item)).status == "CONFIRMED"


@pytest.mark.parametrize("incompatible", [
    "other_policy", "missing_policy", "real_proof_terminal", "real_fact_serial",
    "different_payload_serial", "absent_proof_terminal", "absent_fact_serial",
])
def test_missing_serial_check_placeholder_requires_exact_direct_approval(incompatible):
    proof = {
        "policy": direct.POLICY, "terminal": None,
        "immutable_facts": {"device_serial": None, "source_user_id": "1007"},
    }
    payload = {"device_serial": "unknown"}
    if incompatible == "other_policy":
        proof["policy"] = force.POLICY
    elif incompatible == "missing_policy":
        del proof["policy"]
    elif incompatible == "real_proof_terminal":
        proof["terminal"] = "REAL-SERIAL"
    elif incompatible == "real_fact_serial":
        proof["immutable_facts"]["device_serial"] = "REAL-SERIAL"
    elif incompatible == "different_payload_serial":
        payload["device_serial"] = "REAL-SERIAL"
    elif incompatible == "absent_proof_terminal":
        del proof["terminal"]
    elif incompatible == "absent_fact_serial":
        del proof["immutable_facts"]["device_serial"]
    frozen = deepcopy(proof)
    assert delivery.content_check_facts(proof, payload) == frozen["immutable_facts"]
    assert proof == frozen


def test_real_serial_added_after_missing_serial_approval_still_blocks_dispatch(store):
    sessions, _connector_id, _uid = store
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.device_serial = None
        event_id = event.id
        direct.create(db, actor="operator", request=request(event_id, choice="CURRENT", db=db))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.device_serial = "REAL-SERIAL"
        decision = db.scalar(select(Decision))
        assert direct.approved_payload(
            db, event, db.get(Connector, event.connector_id), decision,
        ) is None
        assert decision.proof["immutable_facts"]["device_serial"] is None


def test_synced_cnic_change_after_approval_stops_dispatch(store):
    sessions, _connector_id, _uid = store
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.cnic_encrypted = None
        event.ords_status = "BLOCKED_IDENTITY"
        event_id = event.id
        db.commit()
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id, choice="CURRENT", db=db))
        db.commit()
    with sessions() as db:
        db.scalar(select(DeviceUser)).cnic_encrypted = encrypt_cnic(WRONG_CNIC)
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
        assert db.scalar(select(Item)).error_code == "SOURCE_CHANGED"
        assert db.scalar(select(Decision)) is None


def test_synced_cnic_change_after_queue_blocks_approved_payload(store):
    sessions, _connector_id, _uid = store
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.cnic_encrypted = None
        event.ords_status = "BLOCKED_IDENTITY"
        event_id = event.id
        db.commit()
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id, choice="CURRENT", db=db))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        db.scalar(select(DeviceUser)).cnic_encrypted = encrypt_cnic(WRONG_CNIC)
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        assert direct.approved_payload(
            db, event, db.get(Connector, event.connector_id), db.scalar(select(Decision)),
        ) is None


def test_missing_saved_and_current_cnic_is_excluded(store):
    sessions, _connector_id, _uid = store
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.cnic_encrypted = None
        event.ords_status = "BLOCKED_IDENTITY"
        db.scalar(select(DeviceUser)).cnic_encrypted = None
        event_id = event.id
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        assert direct.identity_hints_for_page(db, [event])[event_id]["exclusion"] == "CNIC_MISSING"
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
        assert db.scalar(select(Item)).error_code == "CNIC_MISSING"
        assert db.scalar(select(Decision)) is None


def test_unreadable_saved_cnic_stays_visible_and_uses_synced_user(store):
    from zk_add.web import serialize_attendance

    sessions, _connector_id, _uid = store
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.cnic_encrypted = "damaged-protected-value"
        event.ords_status = "BLOCKED_IDENTITY"
        db.commit()
        shown = serialize_attendance(event)
        assert shown["cnic_masked"] is None and shown["cnic"] is None
        hint = direct.identity_hints_for_page(db, [event])[event.id]
        assert hint["cnic_source"] == "SYNCED_USER"
        assert hint["current_cnic"] == format_cnic(CORRECT_CNIC)


def test_duplicate_request_conflict_and_changed_source_cannot_send(store):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        with pytest.raises(RecoveryError, match="request key"):
            direct.create(
                db, actor="operator",
                request=DirectOrdsStartRequest(
                    event_ids=[event_id], reason="Different approval reason",
                    password="test-admin-password", idempotency_key="direct-approval-one",
                ),
            )
        event = db.get(AttendanceEvent, event_id)
        event.punch = "1"
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        assert db.scalar(select(Item)).error_code == "SOURCE_CHANGED"
        assert db.scalar(select(Decision)) is None
        assert db.scalar(select(Job)).status == "COMPLETED_WITH_REVIEW"


def test_invalid_uid_is_excluded_before_new_approval(store):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        db.get(AttendanceEvent, event_id).event_uid = "saved-but-invalid-id"
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        assert direct.identity_hints_for_page(db, [event])[event_id] == {
            "eligible": False, "cnic_source": "SAVED_PUNCH", "exclusion": "INVALID_EVENT_UID",
            "punch_time_cnic": None, "cnic_choice_required": False,
            "current_cnic": format_cnic(CORRECT_CNIC), "current_name": "Correct Name",
            "hr_confirmation_required": False,
        }
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
        assert db.scalar(select(Item)).error_code == "INVALID_EVENT_UID"
        assert db.scalar(select(Decision)) is None
        assert db.scalar(select(Job)).status == "COMPLETED_WITH_REVIEW"


def test_existing_invalid_uid_approval_stops_retry_without_oracle_request(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        db.get(AttendanceEvent, event_id).event_uid = "saved-but-invalid-id"
        db.commit()
    original_validator = worker.event_uid_is_valid
    monkeypatch.setattr(worker, "event_uid_is_valid", lambda _value: True)
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    monkeypatch.setattr(worker, "event_uid_is_valid", original_validator)
    normal, forced = delivery.split_claims(worker.claim_ords_batch(1))
    assert normal == [] and len(forced) == 1 and forced[0]["direct"] is True

    async def unexpected_oracle_request(*_args, **_kwargs):
        raise AssertionError("Invalid IDs must never reach Oracle")

    monkeypatch.setattr(delivery, "_ords_request", unexpected_oracle_request)
    asyncio.run(delivery.deliver_forced(forced, concurrency=1))
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        item = db.scalar(select(Item))
        outbox = db.scalar(select(OrdsOutbox))
        assert event.ords_status == outbox.status == "QUARANTINED_INVALID_EVENT_UID"
        assert event.oracle_confirmed_at is None
        assert item.status == "NEEDS_REVIEW"
        assert item.error_code == "INVALID_EVENT_UID"
        assert item.result["needs_attention"] is True
        assert outbox.next_attempt_at is None


def test_existing_invalid_uid_run_finishes_without_waiting_for_retry(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        db.get(AttendanceEvent, event_id).event_uid = "saved-but-invalid-id"
        db.commit()
    original_validator = worker.event_uid_is_valid
    monkeypatch.setattr(worker, "event_uid_is_valid", lambda _value: True)
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        outbox = db.scalar(select(OrdsOutbox))
        event = db.get(AttendanceEvent, event_id)
        outbox.status = event.ords_status = "FAILED_RETRYABLE"
        outbox.attempt_count = 12
        outbox.next_attempt_at = utc_now() + timedelta(minutes=10)
        db.commit()
    monkeypatch.setattr(worker, "event_uid_is_valid", original_validator)
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        outbox = db.scalar(select(OrdsOutbox))
        item = db.scalar(select(Item))
        job = db.scalar(select(Job))
        assert event.ords_status == outbox.status == "QUARANTINED_INVALID_EVENT_UID"
        assert event.oracle_confirmed_at is None
        assert outbox.attempt_count == 12
        assert outbox.next_attempt_at is None
        assert item.status == "NEEDS_REVIEW"
        assert item.error_code == "INVALID_EVENT_UID"
        assert item.result["needs_attention"] is True
        assert job.status == "COMPLETED_WITH_REVIEW"
        assert direct.serialize(db, job)["waiting"] == 0
        assert direct.serialize(db, job)["attention"] == 1


def test_direct_send_attempts_known_oracle_conflict_but_acks_only_matching_content(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    _normal, forced = delivery.split_claims(worker.claim_ords_batch(1))
    assert len(forced) == 1
    checks, posts = [], []

    async def content_check(path, *, payload):
        checks.append(payload)
        return {"success": True, "results": [{
            "event_uid": forced[0]["payload"]["event_uid"],
            "classification": "MISMATCH" if len(checks) == 1 else "MATCH",
            "current_content_token": "a" * 64,
        }]}

    def transport(request):
        posts.append(request)
        return httpx.Response(200, json={"success": True})

    original_client = httpx.AsyncClient
    monkeypatch.setattr(delivery, "_ords_request", content_check)
    monkeypatch.setattr(
        delivery.httpx, "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(transport), **kwargs),
    )
    monkeypatch.setattr(settings, "ords_base_url", "https://ords.invalid")
    monkeypatch.setattr(settings, "ords_username", "test")
    monkeypatch.setattr(settings, "ords_password", "test")
    asyncio.run(delivery.deliver_forced(forced, concurrency=1))
    assert len(posts) == 1 and len(checks) == 2
    with sessions() as db:
        assert db.get(AttendanceEvent, event_id).ords_status == "ACKED_CHECK"
        assert db.scalar(select(Item)).result["direct_post_attempts"] == 1


def test_uncertain_direct_post_is_not_repeated_without_definitive_missing_content(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    _normal, forced = delivery.split_claims(worker.claim_ords_batch(1))
    checks, posts = [], []

    async def unknown_check(path, *, payload):
        checks.append(payload)
        return {"success": False, "results": []}

    def transport(request):
        posts.append(request)
        raise httpx.ReadTimeout("reply lost", request=request)

    original_client = httpx.AsyncClient
    monkeypatch.setattr(delivery, "_ords_request", unknown_check)
    monkeypatch.setattr(
        delivery.httpx, "AsyncClient",
        lambda **kwargs: original_client(transport=httpx.MockTransport(transport), **kwargs),
    )
    monkeypatch.setattr(settings, "ords_base_url", "https://ords.invalid")
    monkeypatch.setattr(settings, "ords_username", "test")
    monkeypatch.setattr(settings, "ords_password", "test")
    asyncio.run(delivery.deliver_forced(forced, concurrency=1))
    assert len(posts) == 1
    with sessions() as db:
        outbox = db.scalar(select(OrdsOutbox))
        outbox.status = "PENDING"
        db.commit()
    _normal, retry = delivery.split_claims(worker.claim_ords_batch(1))
    asyncio.run(delivery.deliver_forced(retry, concurrency=1))
    assert len(posts) == 1
    with sessions() as db:
        assert db.get(AttendanceEvent, event_id).ords_status == "FAILED_RETRYABLE"
        assert db.scalar(select(Item)).result["direct_post_attempts"] == 1
        item = db.scalar(select(Item))
        item.result = {**item.result, "needs_attention": True, "reason": "Oracle verification unavailable."}
        db.flush()
        assert direct.serialize(db, db.scalar(select(Job)))["attention"] == 1
        assert direct.items_page(db, db.scalar(select(Job)))["rows"][0]["status"] == "NEEDS_ATTENTION"
