"""Punches of a person who has left are sent by hand only, after a look at the name and the CNIC.

HR's details for such a person are saved under Users, Historical backlog. The
user ID is no longer on the terminal, so nothing releases these punches by
itself. An administrator may send them with an explicit confirmation; no
automatic or one-click release ever does.
"""

from datetime import timedelta

import pytest
from sqlalchemy import select

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_release_safety import approved, clone_event, start
from test_attendance_repair import CORRECT_CNIC, repair_store as repair_store  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_force_delivery as delivery
from zk_add import worker
from zk_add.crypto import cnic_lookup, decrypt_json, encrypt_cnic, format_cnic
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision as Decision,
    AttendanceRecoveryItem as Item,
    AuditEvent,
    Connector,
    DeviceUser,
)
from zk_add.service import (
    build_historical_identity_report,
    create_historical_directory_identity,
    create_historical_event_group_identity,
)
from zk_add.time_utils import utc_now

LEFT_CNIC = "9000000000011"
LEFT_ID = "2044"


def orphan(sessions) -> int:
    """A held punch of a user ID that is not on the terminal."""
    with sessions() as db:
        event = db.scalar(select(AttendanceEvent))
        event.user_id, event.uid, event.display_name = LEFT_ID, "44", "Former Employee"
        event.device_user_id = event.cnic_encrypted = event.cnic_lookup_hash = event.cnic_last4 = None
        event.identity_resolution_status, event.ords_status = "UNRESOLVED", "BLOCKED_IDENTITY"
        db.commit()
        return event.id


def save_hr_details(sessions) -> None:
    with sessions() as db:
        connector = db.scalar(select(Connector))
        group = build_historical_identity_report(db, zkt=connector.zkt_device)["unassigned_groups"][0]
        create_historical_event_group_identity(
            db, connector=connector, group_token=group["group_token"], source_user_id=LEFT_ID, source_uid="44",
            source_cnic=LEFT_CNIC, directory_employee_id="5294", directory_service_number=LEFT_ID,
            directory_employee_name="Former Employee", directory_zone_code=None,
            reason="Checked against the HR record.", idempotency_key="person-left-hr", actor="operator",
        )
        # The next delivery pass finds nobody on the terminal and holds the punches again.
        for event in db.scalars(select(AttendanceEvent).where(AttendanceEvent.user_id == LEFT_ID)).all():
            event.ords_status = "BLOCKED_IDENTITY"
        db.commit()


def left_event(sessions) -> int:
    event_id = orphan(sessions)
    save_hr_details(sessions)
    return event_id


def hire(sessions, *, name="New Person", cnic="9000000000029"):
    """Somebody on the terminal has the user ID now."""
    with sessions() as db:
        zkt = db.scalar(select(Connector)).zkt_device
        db.add(DeviceUser(
            zkt_device_id=zkt.id, uid="61", user_id=LEFT_ID, display_name=name, cnic_encrypted=encrypt_cnic(cnic),
            cnic_lookup_hash=cnic_lookup(cnic), cnic_last4=cnic[-4:], present=True, lifecycle_state="ACTIVE",
            source="TERMINAL", row_version=1, observed_at=utc_now(), privilege=0, shift_worker=False,
        ))
        db.commit()


def approve(sessions, event_id, key):
    with sessions() as db:
        job = direct.create(db, actor="operator", request=start(db, event_id, key=key, choice="CURRENT"))
        db.commit()
        return job


def advance(sessions):
    with sessions() as db:
        direct.advance_once(db)
        db.commit()


def test_the_dialog_shows_the_name_and_cnic_from_hr_and_asks_for_a_confirmation(store):
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        twin_id = clone_event(db, event, device_event_time=event.device_event_time + timedelta(days=1)).id
        db.commit()
        rows = direct.preview(db, [event_id, twin_id])["rows"]
        for row in rows:
            assert row["person_left"] is True and row["exclusion"] is None
            assert row["display_name"] == "Former Employee"
            assert row["current_cnic_masked"] == format_cnic(LEFT_CNIC)
            assert row["cnic_choice_required"] is True and row["cnic_choices"] == ["CURRENT"]
            assert row["default_cnic_choice"] is None and row["decision_kind"] == "CONFIRM_TODAY"
            assert row["auto_release_at_next_snapshot"] is False and row["awaiting_next_snapshot"] is False
            assert len(row["evidence_digest"]) == 64
        # One tick for one person, not one for every punch.
        assert rows[0]["decision_group"] == rows[1]["decision_group"]
        hint = direct.identity_hints_for_page(db, [event])[event_id]
        assert hint["eligible"] is True and hint["person_left"] is True
        assert hint["cnic_source"] == "SAVED_PUNCH" and hint["cnic_choice_required"] is True


def test_a_confirmed_punch_reaches_delivery_with_the_cnic_from_hr(store):
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    assert approve(sessions, event_id, "send").eligible_count == 1
    with sessions() as db:
        audit = db.scalar(select(AuditEvent).where(AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_APPROVED"))
        assert audit.after["person_left"] == 1 and LEFT_CNIC not in str(audit.after)
    advance(sessions)
    with sessions() as db:
        assert db.get(AttendanceEvent, event_id).ords_status == "PENDING"
        assert db.scalar(select(Item)).status == "WAITING_ORACLE"
        payload = decrypt_json(db.scalar(select(Decision)).payload_encrypted)
        assert payload["cnic"] == LEFT_CNIC and payload["employee_name"] == "Former Employee"
        assert approved(db, event_id)["cnic"] == LEFT_CNIC
    normal, forced = delivery.split_claims(worker.claim_ords_batch(5))
    assert normal == [] and [row["payload"]["cnic"] for row in forced] == [LEFT_CNIC]


def test_details_saved_for_a_user_deleted_from_the_terminal_count_too(store):
    """The other way to save HR's details: ADD still has the deleted user, without a CNIC."""
    sessions, _connector_id, _uid = store
    event_id = orphan(sessions)
    with sessions() as db:
        connector = db.scalar(select(Connector))
        person = DeviceUser(
            zkt_device_id=connector.zkt_device.id, uid="44", user_id=LEFT_ID, display_name="Former Employee",
            present=False, lifecycle_state="DELETED", source="TERMINAL", row_version=1, observed_at=utc_now(),
            privilege=0, shift_worker=False,
        )
        db.add(person)
        db.commit()
        assert direct.preview(db, [event_id])["rows"][0]["exclusion"] == "UNKNOWN_USER"
        create_historical_directory_identity(
            db, connector=connector, source_user=person, source_cnic=LEFT_CNIC, directory_employee_id="5294",
            directory_service_number=LEFT_ID, directory_employee_name="Former Employee", directory_zone_code=None,
            expected_version=1, reason="Checked against the HR record.", idempotency_key="deleted-user-hr",
            actor="operator",
        )
        event = db.get(AttendanceEvent, event_id)
        assert event.identity_resolution_status == "RESOLVED_DIRECTORY_EVIDENCE"
        event.ords_status = "BLOCKED_IDENTITY"
        db.commit()
        row = direct.preview(db, [event_id])["rows"][0]
        assert row["person_left"] is True and row["cnic_choices"] == ["CURRENT"]
    assert approve(sessions, event_id, "deleted-user").eligible_count == 1
    advance(sessions)
    normal, forced = delivery.split_claims(worker.claim_ords_batch(5))
    assert normal == [] and [row["payload"]["cnic"] for row in forced] == [LEFT_CNIC]


def test_without_the_confirmation_the_punch_stays_held(store):
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    with sessions() as db:
        job = direct.create(db, actor="operator", request=start(db, event_id, key="no-tick"))
        db.commit()
        assert job.eligible_count == 0
        assert db.scalar(select(Item)).error_code == "CNIC_CHOICE_REQUIRED"
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"


def test_without_details_from_hr_the_punch_is_still_refused(store):
    sessions, _connector_id, _uid = store
    event_id = orphan(sessions)
    with sessions() as db:
        row = direct.preview(db, [event_id])["rows"][0]
        assert row["exclusion"] == "UNKNOWN_USER" and row["person_left"] is False
        hint = direct.identity_hints_for_page(db, [db.get(AttendanceEvent, event_id)])[event_id]
        assert hint["eligible"] is False and "person_left" not in hint
    assert approve(sessions, event_id, "no-hr").eligible_count == 0


@pytest.mark.parametrize("change", ["cnic", "conflict", "other_punch_status"])
def test_only_the_person_hr_named_for_this_punch_counts(store, change):
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        person = db.get(DeviceUser, event.device_user_id)
        if change == "cnic":
            person.cnic_encrypted, person.cnic_lookup_hash = encrypt_cnic(CORRECT_CNIC), cnic_lookup(CORRECT_CNIC)
        elif change == "conflict":
            person.identity_conflict_code = "DUPLICATE_CNIC"
        else:
            event.identity_resolution_status = "BLOCKED_PROVENANCE"
        db.commit()
        assert direct.preview(db, [event_id])["rows"][0]["exclusion"] == "UNKNOWN_USER"


@pytest.mark.parametrize("queued", [False, True])
def test_a_new_person_with_the_same_user_id_stops_the_send(store, queued):
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    approve(sessions, event_id, "new-person")
    if queued:
        advance(sessions)
    hire(sessions)
    advance(sessions)
    assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])
    with sessions() as db:
        if queued:
            assert approved(db, event_id) is None
        else:
            item = db.scalar(select(Item))
            assert (item.status, item.error_code) == ("SKIPPED", "SOURCE_CHANGED")


def test_a_confirmation_given_before_the_details_changed_does_not_count(store):
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    with sessions() as db:
        digest = direct.preview(db, [event_id])["rows"][0]["evidence_digest"]
        event = db.get(AttendanceEvent, event_id)
        db.get(DeviceUser, event.device_user_id).display_name = "Another Name"
        db.commit()
        direct.create(db, actor="operator", request=start(db, event_id, key="stale", choice="CURRENT", digest=digest))
        assert db.scalar(select(Item)).error_code == "CNIC_CHOICE_STALE"


def test_no_release_without_a_person_takes_these_punches(store):
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    with sessions() as db:
        assert direct.unknown_synced_event_ids(db, [event_id]) == []
        assert direct.quick_decisions(direct.preview(db, [event_id])["rows"]) == ([], [])
    # Ordinary delivery holds them, exactly as before.
    with sessions() as db:
        db.get(AttendanceEvent, event_id).ords_status = "PENDING"
        db.commit()
    assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])


@pytest.mark.parametrize("queued", [False, True])
def test_an_approval_for_a_user_on_the_terminal_ends_when_that_user_is_deleted(store, queued):
    # The approval was for a person on the terminal; nobody looked at the details of one who left.
    sessions, _connector_id, _uid = store
    event_id = left_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        person = db.get(DeviceUser, event.device_user_id)
        person.present, person.lifecycle_state = True, "ACTIVE"
        db.commit()
        assert direct.create(db, actor="operator", request=start(db, event_id, key="active")).eligible_count == 1
        db.commit()
    if queued:
        advance(sessions)
    with sessions() as db:
        person = db.get(DeviceUser, db.get(AttendanceEvent, event_id).device_user_id)
        person.present, person.lifecycle_state = False, "DELETED"
        db.commit()
    if queued:
        with sessions() as db:
            event, decision = db.get(AttendanceEvent, event_id), db.scalar(select(Decision))
            connector = db.get(Connector, event.connector_id)
            assert direct.approved_payload(db, event, connector, decision) is None
            # An approval queued before ADD saved where the CNIC came from.
            decision.proof = {key: value for key, value in decision.proof.items() if key != "cnic_source"}
            assert direct.approved_payload(db, event, connector, decision) is None
            db.rollback()
        assert delivery.split_claims(worker.claim_ords_batch(5)) == ([], [])
        return
    advance(sessions)
    with sessions() as db:
        assert db.scalar(select(Item)).error_code == "UNKNOWN_USER"
