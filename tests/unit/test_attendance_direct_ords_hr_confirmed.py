"""A punch ADD's records refuse is released only on HR's word, stated per punch.

11 Dec 2026: about 420 held punches are refused as CNIC_CONFLICT (ADD's
records show another CNIC or person for the user ID at or near the punch
time) and could never be released from ADD. An administrator may now state,
punch by punch, that HR confirmed today's terminal user made the punch; ADD
then sends today's CNIC with today's name. Nothing else makes that choice:
not ADD's records, not the one-click release, not the automatic release.
"""

from datetime import timedelta

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_release_safety import (
    PUNCH_CNIC,
    add_colleague_holding,
    add_interval,
    add_punch_time_interval,
    approved,
    clone_event,
    held_event,
    start,
)
from test_attendance_repair import CORRECT_CNIC, repair_store as repair_store  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_force_delivery as delivery
from zk_add import attendance_release_safety as safety
from zk_add import attendance_unknown_auto_release as auto
from zk_add import worker
from zk_add.attendance_direct_ords_schemas import DirectOrdsCnicChoice, DirectOrdsStartRequest
from zk_add.crypto import cnic_lookup, decrypt_json, encrypt_cnic, encrypt_text, format_cnic
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision as Decision,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Job,
    AuditEvent,
    Connector,
    DeviceUser,
    IdentityTombstone,
    OrdsOutbox,
)
from zk_add.security import ADMIN_COOKIE, create_admin_session, hash_admin_password
from zk_add.settings import AddSettings, settings
from zk_add.web import app, get_db

HR = "HR_CONFIRMED_CURRENT"
THIRD_CNIC = "3520255555551"
FOURTH_CNIC = "3520277777771"
PASSWORD = "hr-confirmed-test-password"


def conflict_event(sessions, *, name="Former Holder") -> int:
    """A held punch whose records show two other CNICs around it: refused as CNIC_CONFLICT."""
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = name
        add_interval(db, event, cnic=PUNCH_CNIC, start=-timedelta(days=5), end=-timedelta(hours=2))
        add_interval(db, event, cnic=THIRD_CNIC, start=timedelta(hours=1), end=timedelta(days=4))
        db.commit()
    return event_id


def preview_row(db, event_id):
    return direct.preview(db, [event_id])["rows"][0]


def approve_hr(db, event_id, key, *, send_now=False):
    job = direct.create(db, actor="operator", request=start(db, event_id, key=key, choice=HR, send_now=send_now))
    db.commit()
    return job


def advance(sessions):
    with sessions() as db:
        direct.advance_once(db)
        db.commit()


def client_for(db, monkeypatch):
    monkeypatch.setattr(settings, "admin_username", "StateHealthAdmin")
    monkeypatch.setattr(settings, "admin_password_hash", hash_admin_password(PASSWORD))
    monkeypatch.setattr(settings, "admin_cookie_secure", False)
    raw_session, admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest",
    )
    db.commit()
    app.dependency_overrides[get_db] = lambda: db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    return client, {"X-CSRF-Token": admin.csrf_token}


@pytest.fixture(autouse=True)
def _clear_overrides():
    yield
    app.dependency_overrides.clear()


# What the dialog and the list are told ---------------------------------------------


def test_the_setting_is_on_by_default_and_documented():
    assert AddSettings(_env_file=None).direct_ords_hr_confirmed_release_allowed is True
    from pathlib import Path

    example = (Path(__file__).resolve().parents[2] / ".env.add.example").read_text(encoding="utf-8")
    assert "# ADD_DIRECT_ORDS_HR_CONFIRMED_RELEASE_ALLOWED=true" in example


def test_the_identity_evidence_report_names_the_hr_confirmed_way_out_of_a_conflict():
    # IT reads this report for one punch; it must not say a conflict can never be sent by hand.
    from zk_add.web import IDENTITY_RELEASE_HINTS

    hint = IDENTITY_RELEASE_HINTS["PUNCH_TIME_CNIC_CONFLICT"]
    assert "A manual send refuses this punch, unless the HR-confirmed release is switched on" in hint
    assert "HR confirmed today's terminal user made it." in hint


def test_a_conflict_is_shown_as_a_decision_only_hr_can_take(store):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        result = direct.preview(db, [event_id])
        row = result["rows"][0]
        assert row["punch_time_cnic"] == "CONFLICT"
        assert row["exclusion"] is None and row["exclusion_reason"] is None
        assert row["hr_confirmation_required"] is True and row["cnic_choice_required"] is True
        assert row["cnic_choices"] == [HR] and row["default_cnic_choice"] is None
        assert row["decision_kind"] == "CONFIRM_HR" and row["decision_group"] == f"row|{event_id}"
        # The evidence a person needs to ask HR: who else the records show, and when.
        assert row["other_cnics_masked"] == sorted([format_cnic(PUNCH_CNIC), format_cnic(THIRD_CNIC)])
        assert row["unknown_holder_names"] == []  # both other holders have a CNIC on record
        assert row["current_cnic_masked"] == format_cnic(CORRECT_CNIC)
        assert row["display_name"] == "Correct Name" and row["punch_display_name"] == "Former Holder"
        assert row["name_check"] == "DIFFERENT" and "NAME_DIFFERS" in row["evidence_signals"]
        assert row["record_position"] == "BETWEEN_RECORDS"
        assert row["record_before_ended_at"] is not None and row["record_after_started_at"] is not None
        assert len(row["evidence_digest"]) == 64
        assert result["counts"] == {
            "selected": 1, "refused": 0, "cnic_choice_required": 0, "hr_confirmation_required": 1,
            "auto_release_soon": 0,
        }
        hint = direct.identity_hints_for_page(db, [db.get(AttendanceEvent, event_id)])[event_id]
        assert hint == {
            "eligible": True, "cnic_source": "SYNCED_USER", "exclusion": None,
            "punch_time_cnic": "CONFLICT", "cnic_choice_required": True,
            "current_cnic": format_cnic(CORRECT_CNIC), "current_name": "Correct Name",
            "hr_confirmation_required": True,
        }


def test_every_conflict_punch_is_its_own_decision(store):
    """HR answers for one punch: two punches with identical evidence never share a tick."""
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        twin = clone_event(db, event, device_event_time=event.device_event_time + timedelta(minutes=1))
        db.commit()
        twin_id = twin.id
    with sessions() as db:
        rows = direct.preview(db, [event_id, twin_id])["rows"]
        assert [row["decision_kind"] for row in rows] == ["CONFIRM_HR", "CONFIRM_HR"]
        assert [row["decision_group"] for row in rows] == [f"row|{event_id}", f"row|{twin_id}"]
        # Confirming one sends one: the other stays held as a conflict.
        direct.create(db, actor="operator", request=DirectOrdsStartRequest(
            event_ids=[event_id, twin_id], reason="HR confirmed the first punch",
            password="x", idempotency_key="hr-confirmed-one-of-two",  # gitleaks:allow -- test idempotency key, not a secret
            cnic_choices=[{"event_id": event_id, "choice": HR, "evidence_digest": rows[0]["evidence_digest"]}],
        ))
        db.commit()
        items = {item.attendance_event_id: item for item in db.scalars(select(Item)).all()}
        assert (items[event_id].status, items[event_id].error_code) == ("READY", None)
        assert (items[twin_id].status, items[twin_id].error_code) == ("SKIPPED", "CNIC_CONFLICT")


def test_the_choice_is_a_valid_request_value_like_the_others():
    choice = DirectOrdsCnicChoice(event_id=1, choice=HR, evidence_digest="a" * 64)
    assert choice.choice == "HR_CONFIRMED_CURRENT" and choice.held_by_other_confirmed is False
    with pytest.raises(ValueError):
        DirectOrdsCnicChoice(event_id=1, choice="HR_CONFIRMED", evidence_digest="a" * 64)
    with pytest.raises(ValueError):  # the evidence the administrator saw is always echoed
        DirectOrdsCnicChoice(event_id=1, choice=HR)


# The release itself -------------------------------------------------------------------


def test_hr_confirmed_sends_todays_cnic_and_name_and_is_recorded(store):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        job = approve_hr(db, event_id, "send")
        assert job.eligible_count == 1 and job.scope["cnic_choices"] == {str(event_id): HR}
        item = db.scalar(select(Item))
        assert item.status == "READY" and item.error_code is None
        assert item.result["cnic_choice"] == HR and item.result["cnic_source"] == "SYNCED_USER"
        assert item.result["punch_time_state"] == "CONFLICT"
        assert item.result["sent_cnic_hash"] == cnic_lookup(CORRECT_CNIC)
        # What the administrator accepted: exactly the other CNICs shown, by keyed hash.
        assert item.result["evidence_tokens"] == sorted(
            f"CNIC:{cnic_lookup(value)}" for value in (PUNCH_CNIC, THIRD_CNIC)
        )
        approved_audit = db.scalar(select(AuditEvent).where(AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_APPROVED"))
        assert approved_audit.after["hr_confirmed"] == 1 and approved_audit.after["ready"] == 1
        assert approved_audit.after["cnic_choices"] == {HR: 1}
        # No CNIC in the audit row, only that HR's word was used.
        for cnic in (CORRECT_CNIC, PUNCH_CNIC, THIRD_CNIC):
            assert cnic not in str(approved_audit.after) and format_cnic(cnic) not in str(approved_audit.after)
    advance(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        assert event.ords_status == "PENDING" and event.manual_release_required is True
        # The source row is not rewritten: the punch keeps the name it was saved with.
        assert event.display_name == "Former Holder" and event.cnic_encrypted is None
        item = db.scalar(select(Item))
        assert item.status == "WAITING_ORACLE" and item.result["cnic_choice"] == HR
        decision = db.scalar(select(Decision))
        assert decision.proof["cnic_choice"] == HR and decision.proof["cnic_source"] == "SYNCED_USER"
        assert decision.proof["punch_time_state"] == "CONFLICT"
        payload = decrypt_json(decision.payload_encrypted)
        assert payload["cnic"] == CORRECT_CNIC and payload["employee_name"] == "Correct Name"
        queued = db.scalar(select(AuditEvent).where(AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_QUEUED"))
        assert queued.after["cnic_choice"] == HR and queued.after["cnic_source"] == "SYNCED_USER"
        assert queued.after["name_check"] == "DIFFERENT"  # sent on HR's word although the names differ
        assert "Former Holder" not in str(queued.after) and "Correct Name" not in str(queued.after)
        assert approved(db, event_id)["cnic"] == CORRECT_CNIC
    normal, forced = delivery.split_claims(worker.claim_ords_batch(5))
    assert normal == [] and len(forced) == 1
    assert forced[0]["payload"]["cnic"] == CORRECT_CNIC
    assert forced[0]["payload"]["employee_name"] == "Correct Name"


@pytest.mark.parametrize("choice", [None, "CURRENT", "PUNCH_TIME"])
def test_without_hrs_word_a_conflict_is_never_sent(store, choice):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        direct.create(db, actor="operator", request=start(
            db, event_id, key=f"no-hr-{choice}", choice=choice, send_now=True,
        ))
        db.commit()
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "CNIC_CONFLICT")
        assert item.result["payload_encrypted"] is None and item.result["cnic_choice"] is None
        assert db.scalar(select(Decision)) is None
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"


def test_the_one_click_release_never_confirms_for_hr(store):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["hr_confirmation_required"] is True
        assert direct.quick_decisions([row]) == ([], [])
        # Even a row that claims ADD's own proof is about to release it.
        assert direct.quick_decisions([{**row, "auto_release_at_next_snapshot": True}]) == ([], [])
        job, not_matching = direct.quick_release(
            db, actor="operator", event_ids=[event_id], idempotency_key="hr-quick-release-1",  # gitleaks:allow -- test idempotency key, not a secret
        )
        db.commit()
        assert not_matching == 0 and job.eligible_count == 0 and job.scope["cnic_choices"] == {}
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "CNIC_CONFLICT")
        assert db.scalar(select(Decision)) is None
        audit = db.scalar(select(AuditEvent).where(AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_APPROVED"))
        assert audit.after["hr_confirmed"] == 0 and audit.after["excluded"] == {"CNIC_CONFLICT": 1}


def test_the_one_click_route_cannot_carry_hrs_word(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        client, headers = client_for(db, monkeypatch)
        digest = preview_row(db, event_id)["evidence_digest"]
        refused = client.post("/api/v2/attendance-direct-ords/quick-release", headers=headers, json={
            "event_ids": [event_id], "idempotency_key": "hr-quick-route-1",  # gitleaks:allow -- test idempotency key, not a secret
            "cnic_choices": [{"event_id": event_id, "choice": HR, "evidence_digest": digest}],
        })
        assert refused.status_code == 422  # the one-click body takes punches and a key, nothing else
        response = client.post("/api/v2/attendance-direct-ords/quick-release", headers=headers, json={
            "event_ids": [event_id], "idempotency_key": "hr-quick-route-2",  # gitleaks:allow -- test idempotency key, not a secret
        })
        assert response.status_code == 202, response.text
        assert response.json()["ready"] == 0 and response.json()["skipped_by_reason"] == {"CNIC_CONFLICT": 1}


def test_the_automatic_release_keeps_skipping_conflicts(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    monkeypatch.setattr(settings, "unknown_identity_auto_release_allowed", True)
    assert auto.tick() == "BATCH"
    with sessions() as db:
        job = db.scalar(select(Job))
        assert job.actor == auto.AUTO_ACTOR and job.scope["cnic_choices"] == {}
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "CNIC_CONFLICT")
        assert db.scalar(select(Decision)) is None
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"
        auto.refresh_counts(db, force=True)
        db.commit()
        progress = auto.status(db)["progress"]
        assert [(row["code"], row["group"], row["count"]) for row in progress["skipped_by_reason"]] == [
            ("CNIC_CONFLICT", "HR", 1)]
    advance(sessions)
    with sessions() as db:
        assert db.scalar(select(Decision)) is None


# Refused for everything that is not CNIC_CONFLICT ----------------------------------------


def _duplicate_cnic(db, event):
    db.scalar(select(DeviceUser)).identity_conflict_code = "DUPLICATE_USER_CNIC"


def _invalid_clock(db, event):
    event.clock_quality = "INVALID"


def _impossible_time(db, event):
    event.device_event_time = event.device_event_time.replace(year=2001)


def _invalid_punch_id(db, event):
    event.event_uid = "saved-but-invalid-id"


def _user_without_cnic(db, event):
    user = db.scalar(select(DeviceUser))
    user.cnic_encrypted = user.cnic_lookup_hash = None


def _user_gone(db, event):
    db.scalar(select(DeviceUser)).lifecycle_state = "DELETED"


def _newest_slot(db, event):
    pass  # the newest-slot check itself is patched in the test


# (how the conflict punch is changed, the code that refuses it)
OTHER_REFUSALS = [
    (_duplicate_cnic, "IDENTITY_CONFLICT_UNRESOLVED"),
    (_invalid_clock, "CLOCK_INVALID"),
    (_impossible_time, "TIME_IMPOSSIBLE"),
    (_invalid_punch_id, "INVALID_EVENT_UID"),
    (_user_without_cnic, "CNIC_MISSING"),
    (_user_gone, "UNKNOWN_USER"),
    (_newest_slot, "TERMINAL_NEWEST_RECORD_UNCONFIRMED"),
]


@pytest.mark.parametrize("change, code", OTHER_REFUSALS, ids=[code for _change, code in OTHER_REFUSALS])
def test_hrs_word_lifts_no_other_refusal(store, monkeypatch, change, code):
    from zk_add import source_newest_slot

    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        digest = preview_row(db, event_id)["evidence_digest"]
        change(db, db.get(AttendanceEvent, event_id))
        db.commit()
    if code == "TERMINAL_NEWEST_RECORD_UNCONFIRMED":
        monkeypatch.setattr(
            source_newest_slot, "newest_only_event_ids", lambda _session, events: {row.id for row in events},
        )
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["exclusion"] == code and row["hr_confirmation_required"] is False
        assert HR not in row["cnic_choices"] and row["decision_kind"] is None
        if code != "TERMINAL_NEWEST_RECORD_UNCONFIRMED":  # the list hint does not read the newest slot
            hint = direct.identity_hints_for_page(db, [db.get(AttendanceEvent, event_id)])[event_id]
            assert hint["eligible"] is False and hint["exclusion"] == code
            assert hint["hr_confirmation_required"] is False
        # HR's word echoing the evidence shown now (when the preview still shows
        # any), echoing the evidence shown before the change, and no word at all.
        echoes = {"before": digest, "none": None}
        if row["evidence_digest"]:
            echoes["now"] = row["evidence_digest"]
        codes = {}
        for key, echoed in sorted(echoes.items()):
            job = direct.create(db, actor="operator", request=start(
                db, event_id, key=f"other-{code}-{key}", choice=HR if echoed else None, digest=echoed,
                send_now=True,
            ))
            db.commit()
            item = db.scalar(select(Item).where(Item.job_id == job.id))
            assert item.status == "SKIPPED" and item.result["payload_encrypted"] is None
            codes[key] = item.error_code
        assert codes["none"] == code
        # A statement made against evidence that has since changed is stale; it is never applied.
        assert codes["before"] in {code, "CNIC_CHOICE_STALE"}
        assert codes.get("now", code) == code
        assert db.scalar(select(Decision)) is None


def test_hrs_word_does_not_lift_too_many_records(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        for _ in range(4):
            add_punch_time_interval(db, event)
        db.commit()
    monkeypatch.setattr(safety, "CHUNK_ROW_LIMIT", 3)
    monkeypatch.setattr(safety, "PER_KEY_LIMIT", 2)
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["exclusion"] == "PUNCH_TIME_RECORDS_TOO_MANY" and row["hr_confirmation_required"] is False
        assert row["cnic_choices"] == []
        direct.create(db, actor="operator", request=start(db, event_id, key="too-many", choice=HR))
        db.commit()
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "PUNCH_TIME_RECORDS_TOO_MANY")


def test_hrs_word_does_not_replace_an_approval_that_may_be_in_oracle(store):
    """PREVIOUS_POST_UNCERTAIN: an earlier approval may have stored another identity in Oracle."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        direct.create(db, actor="operator", request=start(db, event_id, key="first", choice="CURRENT", send_now=True))
        db.commit()
    advance(sessions)
    with sessions() as db:
        decision = db.scalar(select(Decision))
        item = db.get(Item, decision.item_id)
        item.result = {**item.result, "direct_post_attempts": 1}
        event = db.get(AttendanceEvent, event_id)
        event.ords_status = db.scalar(select(OrdsOutbox)).status = "FAILED_RETRYABLE"
        # The records now show two other CNICs: a conflict, were it not for the earlier POST.
        add_interval(db, event, cnic=PUNCH_CNIC, start=-timedelta(days=5), end=-timedelta(hours=2))
        add_interval(db, event, cnic=THIRD_CNIC, start=timedelta(hours=1), end=timedelta(days=4))
        db.commit()
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["exclusion"] == "PREVIOUS_POST_UNCERTAIN" and row["hr_confirmation_required"] is False
        assert row["cnic_choices"] == [] and row["decision_kind"] is None
        direct.create(db, actor="operator", request=start(db, event_id, key="after-post", choice=HR))
        db.commit()
        skipped = db.scalars(select(Item).order_by(Item.id.desc())).first()
        assert (skipped.status, skipped.error_code) == ("SKIPPED", "PREVIOUS_POST_UNCERTAIN")
        assert len(db.scalars(select(Decision)).all()) == 1


def _no_record(db, event):
    pass


def _revoked_record_of_todays_cnic(db, event):
    add_punch_time_interval(db, event, cnic=CORRECT_CNIC, revoked=True)


def _one_other_cnic(db, event):
    add_punch_time_interval(db, event)


def _one_other_cnic_held_by_a_colleague(db, event):
    add_punch_time_interval(db, event)
    add_colleague_holding(db, event)


# (the records, the punch-time state, the choices offered)
CHOICE_STATES = [
    (_no_record, "NONE", ["CURRENT"]),
    (_revoked_record_of_todays_cnic, "AMBIGUOUS", ["CURRENT"]),
    (_one_other_cnic, "DIFFERS", ["PUNCH_TIME", "CURRENT"]),
    (_one_other_cnic_held_by_a_colleague, "DIFFERS", ["PUNCH_TIME", "CURRENT"]),
]


@pytest.mark.parametrize(
    "records, state, offered", CHOICE_STATES,
    ids=["no_record", "revoked_record", "one_other_cnic", "other_cnic_held_by_colleague"],
)
def test_hrs_word_is_not_a_choice_where_the_records_offer_one(store, records, state, offered):
    """A punch that asks for a CNIC choice is decided by that choice, never by the HR statement."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        records(db, db.get(AttendanceEvent, event_id))
        db.commit()
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["punch_time_cnic"] == state and row["cnic_choices"] == offered
        assert row["hr_confirmation_required"] is False and row["decision_kind"] != "CONFIRM_HR"
        direct.create(db, actor="operator", request=start(db, event_id, key=f"choice-{state}", choice=HR, send_now=True))
        db.commit()
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "CNIC_CHOICE_REQUIRED")
        assert db.scalar(select(Decision)) is None


def test_a_punch_that_needs_no_choice_is_not_marked_hr_confirmed(store):
    """Records that prove today's CNIC send it as before; the statement adds nothing and is not recorded."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        add_punch_time_interval(db, db.get(AttendanceEvent, event_id), cnic=CORRECT_CNIC)
        db.commit()
    with sessions() as db:
        assert preview_row(db, event_id)["punch_time_cnic"] == "MATCHES_CURRENT"
        direct.create(db, actor="operator", request=DirectOrdsStartRequest(
            event_ids=[event_id], reason="Sent with a stray HR tick", password="x",
            idempotency_key="hr-not-needed-1",  # gitleaks:allow -- test idempotency key, not a secret
            cnic_choices=[{"event_id": event_id, "choice": HR, "evidence_digest": preview_row(db, event_id)["evidence_digest"]}],
            send_now_event_ids=[event_id],
        ))
        db.commit()
        item = db.scalar(select(Item))
        assert item.status == "READY" and item.result["cnic_choice"] is None
        audit = db.scalar(select(AuditEvent).where(AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_APPROVED"))
        assert audit.after["hr_confirmed"] == 0


# New evidence stops it ---------------------------------------------------------------------


def _another_cnic_on_record(db, event):
    add_punch_time_interval(db, event, cnic=FOURTH_CNIC)


def _another_person_with_no_cnic(db, event):
    zkt = db.get(Connector, event.connector_id).zkt_device
    db.add(IdentityTombstone(
        zkt_device_id=zkt.id, device_user_id=event.device_user_id + 500, device_serial=zkt.serial,
        uid="99", user_id=event.user_id, display_name_encrypted=encrypt_text("Earlier holder"),
        cnic_encrypted=None, cnic_lookup_hash=None,
    ))


def _another_deleted_holder_with_a_cnic(db, event):
    zkt = db.get(Connector, event.connector_id).zkt_device
    db.add(IdentityTombstone(
        zkt_device_id=zkt.id, device_user_id=event.device_user_id + 500, device_serial=zkt.serial,
        uid="99", user_id=event.user_id, display_name_encrypted=encrypt_text("Earlier holder"),
        cnic_encrypted=encrypt_cnic(FOURTH_CNIC), cnic_lookup_hash=cnic_lookup(FOURTH_CNIC),
    ))


def _the_terminal_captured_another_cnic(db, event):
    event.captured_cnic_lookup_hash = cnic_lookup(FOURTH_CNIC)


NEW_EVIDENCE = [
    (_another_cnic_on_record, "PUNCH_TIME_CNIC_DIFFERS"),
    (_another_person_with_no_cnic, "PUNCH_TIME_CNIC_DIFFERS"),
    (_another_deleted_holder_with_a_cnic, "PUNCH_TIME_CNIC_DIFFERS"),
    (_duplicate_cnic, "PUNCH_TIME_CNIC_DIFFERS"),
]
NEW_EVIDENCE_IDS = ["another_cnic", "unknown_person", "deleted_holder", "duplicate_cnic"]


@pytest.mark.parametrize("evidence, code", NEW_EVIDENCE, ids=NEW_EVIDENCE_IDS)
def test_new_evidence_after_the_approval_stops_it_before_queueing(store, evidence, code):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "stopped-before-queue")
        evidence(db, db.get(AttendanceEvent, event_id))
        db.commit()
    advance(sessions)
    with sessions() as db:
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", code)
        assert db.scalar(select(Decision)) is None and db.scalar(select(OrdsOutbox)) is None
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"
    assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])


@pytest.mark.parametrize("evidence, _code", NEW_EVIDENCE, ids=NEW_EVIDENCE_IDS)
def test_new_evidence_after_queueing_stops_it_before_delivery(store, evidence, _code):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "stopped-before-delivery")
    advance(sessions)
    with sessions() as db:
        assert approved(db, event_id)["cnic"] == CORRECT_CNIC
        evidence(db, db.get(AttendanceEvent, event_id))
        db.commit()
    with sessions() as db:
        assert approved(db, event_id) is None
    assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])
    with sessions() as db:
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"
        assert db.get(AttendanceEvent, event_id).oracle_confirmed_at is None


def test_the_terminals_own_captured_cnic_changes_the_punch_and_stops_the_approval(store):
    """The punch row itself changed after the approval: stopped as a changed source."""
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "captured-later")
        db.get(AttendanceEvent, event_id).cnic_encrypted = encrypt_cnic(FOURTH_CNIC)
        db.commit()
    advance(sessions)
    with sessions() as db:
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "SOURCE_CHANGED")
        assert db.scalar(select(Decision)) is None


def test_evidence_that_changed_since_the_dialog_was_loaded_is_not_approved(store):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        seen = preview_row(db, event_id)["evidence_digest"]
        _another_person_with_no_cnic(db, db.get(AttendanceEvent, event_id))
        db.commit()
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["evidence_digest"] != seen and row["hr_confirmation_required"] is True
        assert "PREVIOUS_HOLDER_DELETED" in row["evidence_signals"]
        direct.create(db, actor="operator", request=start(db, event_id, key="stale", choice=HR, digest=seen))
        db.commit()
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "CNIC_CHOICE_STALE")
        # Confirmed again against what the records show now, it is accepted.
        approve_hr(db, event_id, "fresh")
        fresh = db.scalars(select(Item).order_by(Item.id.desc())).first()
        assert fresh.status == "READY" and fresh.result["cnic_choice"] == HR
        # The person without a CNIC it accepted, by terminal user record: not "some such person".
        holder = db.get(AttendanceEvent, event_id).device_user_id + 500
        assert f"UNKNOWN_HOLDER:{holder}" in fresh.result["evidence_tokens"]
        assert "UNKNOWN_HOLDER" not in fresh.result["evidence_tokens"]


# A second person with no CNIC -----------------------------------------------------------
#
# 11 Dec 2026 review: every person with no CNIC was one shared token, so an
# approval that accepted one such person on record also "accepted" a second,
# different one found later.


def _a_second_person_with_no_cnic(db, event):
    zkt = db.get(Connector, event.connector_id).zkt_device
    db.add(IdentityTombstone(
        zkt_device_id=zkt.id, device_user_id=event.device_user_id + 600, device_serial=zkt.serial,
        uid="98", user_id=event.user_id, display_name_encrypted=encrypt_text("Second holder"),
        cnic_encrypted=None, cnic_lookup_hash=None,
    ))


def unknown_holder_conflict(sessions) -> int:
    """A held punch refused because a deleted holder with no CNIC is on record for its user ID."""
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = "Former Holder"
        _another_person_with_no_cnic(db, event)
        db.commit()
    return event_id


def test_the_dialog_is_told_the_names_of_holders_whose_cnic_add_never_had(store):
    sessions, _connector_id, _uid = store
    event_id = unknown_holder_conflict(sessions)
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["punch_time_cnic"] == "CONFLICT" and row["decision_kind"] == "CONFIRM_HR"
        # No CNIC to show for that person, so the name ADD kept is what HR can be asked about.
        assert row["other_cnics_masked"] == [] and row["unknown_holder_names"] == ["Earlier holder"]
        _a_second_person_with_no_cnic(db, db.get(AttendanceEvent, event_id))
        db.commit()
    with sessions() as db:
        assert preview_row(db, event_id)["unknown_holder_names"] == ["Earlier holder", "Second holder"]


def test_a_second_person_with_no_cnic_changes_what_the_administrator_must_confirm(store):
    sessions, _connector_id, _uid = store
    event_id = unknown_holder_conflict(sessions)
    with sessions() as db:
        seen = preview_row(db, event_id)["evidence_digest"]
        _a_second_person_with_no_cnic(db, db.get(AttendanceEvent, event_id))
        db.commit()
    with sessions() as db:
        assert preview_row(db, event_id)["evidence_digest"] != seen
        # A statement made on the older preview is not applied to the new evidence.
        direct.create(db, actor="operator", request=start(db, event_id, key="one-unknown", choice=HR, digest=seen))
        db.commit()
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "CNIC_CHOICE_STALE")


def test_a_second_person_with_no_cnic_stops_an_approval_that_accepted_the_first(store):
    sessions, _connector_id, _uid = store
    event_id = unknown_holder_conflict(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "second-unknown-before-queue")
        holder = db.get(AttendanceEvent, event_id).device_user_id + 500
        assert db.scalar(select(Item)).result["evidence_tokens"] == [f"UNKNOWN_HOLDER:{holder}"]
        _a_second_person_with_no_cnic(db, db.get(AttendanceEvent, event_id))
        db.commit()
    advance(sessions)
    with sessions() as db:
        item = db.scalar(select(Item))
        assert (item.status, item.error_code) == ("SKIPPED", "PUNCH_TIME_CNIC_DIFFERS")
        assert db.scalar(select(Decision)) is None and db.scalar(select(OrdsOutbox)) is None
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"
    assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])


def test_a_second_person_with_no_cnic_found_after_queueing_stops_the_delivery(store):
    sessions, _connector_id, _uid = store
    event_id = unknown_holder_conflict(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "second-unknown-before-delivery")
    advance(sessions)
    with sessions() as db:
        assert approved(db, event_id)["cnic"] == CORRECT_CNIC
        _a_second_person_with_no_cnic(db, db.get(AttendanceEvent, event_id))
        db.commit()
    with sessions() as db:
        assert approved(db, event_id) is None
    assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])
    with sessions() as db:
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"
        assert db.get(AttendanceEvent, event_id).oracle_confirmed_at is None


def test_the_same_person_with_no_cnic_on_record_twice_does_not_stop_the_approval(store):
    """The accepted holder is still the only one: nothing new is against the send."""
    sessions, _connector_id, _uid = store
    event_id = unknown_holder_conflict(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "same-unknown", send_now=True)
        event = db.get(AttendanceEvent, event_id)
        assert event.uid
        zkt = db.get(Connector, event.connector_id).zkt_device
        # The same deleted terminal user record, found again through the punch's UID.
        db.add(IdentityTombstone(
            zkt_device_id=zkt.id, device_user_id=event.device_user_id + 500, device_serial=zkt.serial,
            uid=event.uid, user_id="an-earlier-user-id", display_name_encrypted=encrypt_text("Earlier holder"),
            cnic_encrypted=None, cnic_lookup_hash=None,
        ))
        db.commit()
    advance(sessions)
    with sessions() as db:
        assert db.scalar(select(Item)).status == "WAITING_ORACLE"
        assert approved(db, event_id)["cnic"] == CORRECT_CNIC
        assert preview_row(db, event_id)["unknown_holder_names"] == ["Earlier holder"]


def test_evidence_going_away_does_not_stop_the_approval(store):
    """Less against the send than HR's word already accepted is not new evidence."""
    from sqlalchemy import delete

    from zk_add.models import AttendanceIdentityHistory

    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "less-evidence", send_now=True)
        db.execute(delete(AttendanceIdentityHistory).where(
            AttendanceIdentityHistory.cnic_lookup_hash == cnic_lookup(THIRD_CNIC)))
        db.commit()
    advance(sessions)
    with sessions() as db:
        assert db.scalar(select(Item)).status == "WAITING_ORACLE"
        assert approved(db, event_id)["cnic"] == CORRECT_CNIC


# The deployment switch -------------------------------------------------------------------


def test_with_the_setting_off_a_conflict_is_refused_as_before(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    monkeypatch.setattr(settings, "direct_ords_hr_confirmed_release_allowed", False)
    with sessions() as db:
        result = direct.preview(db, [event_id])
        row = result["rows"][0]
        assert row["punch_time_cnic"] == "CONFLICT"
        assert row["exclusion"] == "CNIC_CONFLICT" and "another CNIC" in row["exclusion_reason"]
        assert row["cnic_choices"] == [] and row["default_cnic_choice"] is None
        assert row["decision_kind"] is None and row["decision_group"] is None
        assert row["hr_confirmation_required"] is False and row["cnic_choice_required"] is False
        assert row["other_cnics_masked"] == sorted([format_cnic(PUNCH_CNIC), format_cnic(THIRD_CNIC)])
        assert result["counts"]["refused"] == 1 and result["counts"]["hr_confirmation_required"] == 0
        hint = direct.identity_hints_for_page(db, [db.get(AttendanceEvent, event_id)])[event_id]
        assert hint == {
            "eligible": False, "cnic_source": None, "exclusion": "CNIC_CONFLICT",
            "punch_time_cnic": "CONFLICT", "cnic_choice_required": False,
            "current_cnic": format_cnic(CORRECT_CNIC), "current_name": "Correct Name",
            "hr_confirmation_required": False,
        }
        for choice in (HR, "CURRENT", "PUNCH_TIME", None):
            direct.create(db, actor="operator", request=start(
                db, event_id, key=f"off-{choice}", choice=choice, digest=row["evidence_digest"], send_now=True,
            ))
            db.commit()
        items = db.scalars(select(Item)).all()
        assert [(item.status, item.error_code) for item in items] == [("SKIPPED", "CNIC_CONFLICT")] * 4
        assert all(item.result["payload_encrypted"] is None for item in items)
        assert db.scalar(select(Decision)) is None


@pytest.mark.parametrize("queued", [False, True], ids=["before_queueing", "after_queueing"])
def test_turning_the_setting_off_stops_approvals_not_yet_delivered(store, monkeypatch, queued):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        approve_hr(db, event_id, "switched-off")
    if queued:
        advance(sessions)
        with sessions() as db:
            assert approved(db, event_id)["cnic"] == CORRECT_CNIC
    monkeypatch.setattr(settings, "direct_ords_hr_confirmed_release_allowed", False)
    if queued:
        with sessions() as db:
            assert approved(db, event_id) is None
    else:
        advance(sessions)
        with sessions() as db:
            item = db.scalar(select(Item))
            assert (item.status, item.error_code) == ("SKIPPED", "CNIC_CONFLICT")
            assert db.scalar(select(Decision)) is None
    assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])
    with sessions() as db:
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"


def test_the_setting_does_not_touch_other_choices(store, monkeypatch):
    """OFF only removes the HR statement: a punch with no record is still confirmed as today."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    monkeypatch.setattr(settings, "direct_ords_hr_confirmed_release_allowed", False)
    with sessions() as db:
        row = preview_row(db, event_id)
        assert row["cnic_choices"] == ["CURRENT"] and row["decision_kind"] == "CONFIRM_TODAY"
        direct.create(db, actor="operator", request=start(db, event_id, key="off-current", choice="CURRENT", send_now=True))
        db.commit()
        assert db.scalar(select(Item)).status == "READY"


# Through the API ---------------------------------------------------------------------------


def test_the_send_route_takes_hrs_word_with_the_password_and_a_reason(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = conflict_event(sessions)
    with sessions() as db:
        client, headers = client_for(db, monkeypatch)
        preview = client.post("/api/v2/attendance-direct-ords/preview", json={"event_ids": [event_id]}).json()
        row = preview["rows"][0]
        assert row["decision_kind"] == "CONFIRM_HR" and row["hr_confirmation_required"] is True
        listed = client.get("/api/v1/attendance").json()["rows"][0]["direct_ords_identity"]
        assert listed["eligible"] is True and listed["hr_confirmation_required"] is True
        assert listed["current_name"] == "Correct Name"
        body = {
            "event_ids": [event_id], "reason": "HR confirmed by phone that this employee punched",
            "password": PASSWORD, "idempotency_key": "hr-confirmed-route-1",  # gitleaks:allow -- test idempotency key, not a secret
            "cnic_choices": [{"event_id": event_id, "choice": HR, "evidence_digest": row["evidence_digest"]}],
        }
        assert client.post("/api/v2/attendance-direct-ords", json=body).status_code == 403  # no CSRF token
        wrong = client.post("/api/v2/attendance-direct-ords", json={**body, "password": "wrong"}, headers=headers)
        assert wrong.status_code == 403
        db.rollback()
        assert db.scalar(select(Item)) is None
        response = client.post("/api/v2/attendance-direct-ords", json=body, headers=headers)
        assert response.status_code == 202, response.text
        assert response.json()["ready"] == 1 and response.json()["skipped"] == 0
        db.commit()
        assert db.scalar(select(Item)).result["cnic_choice"] == HR
