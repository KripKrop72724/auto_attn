"""Orders to a machine: confirming it again, its held punches, taking back access, and the words of the box."""
from contextlib import nullcontext
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from test_add_backend import (
    ADMIN_COOKIE, CNIC, SERIAL, app, apply_command_update, connector_fixture, create_admin_lease, create_admin_session,
    create_command, db, event, get_db, ingest_attendance, make_writable, snapshot_user,  # noqa: F401
)
from test_add_backend import UserSnapshotRequest, UserSnapshotRow, replace_user_snapshot
from zk_add import service, web, worker
from zk_add.settings import settings
from zk_add.models import AttendanceEvent, AuditEvent, OrdsOutbox
from zk_add.time_utils import utc_now

NEW_SERIAL = "REPLACED-MACHINE-02"
OTHER_CNIC = "9000000000017"
HELD = "QUARANTINED_MISSING_TERMINAL_PROVENANCE"


@pytest.fixture()
def client(db, monkeypatch):  # noqa: F811
    raw, admin = create_admin_session(db, username=settings.admin_username, ip_address="127.0.0.1", user_agent="test")
    db.commit()
    app.dependency_overrides[get_db] = lambda: db
    monkeypatch.setattr(worker, "session_scope", lambda: nullcontext(db))

    async def not_connected(*_args, **_kwargs):
        return False

    monkeypatch.setattr(web.connector_hub, "send", not_connected)
    result = TestClient(app, headers={"X-CSRF-Token": admin.csrf_token})
    result.cookies.set(ADMIN_COOKIE, raw)
    return result


def ready(db):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector)
    db.commit()
    return connector


def update(db, connector, command_id, status, result=None):  # noqa: F811
    command = apply_command_update(db, connector=connector, command_id=command_id, status=status, result=result or {},
                                   error_code=None, error_message=None)
    db.commit()
    return command


def replace(client, connector):
    answer = client.post(f"/api/v1/devices/{connector.connector_id}/terminal-binding/replace", json={
        "current_serial": SERIAL, "observed_serial": NEW_SERIAL, "reason": "Terminal was replaced at the site",
        "typed_confirmation": f"REPLACE {connector.connector_id} {SERIAL} {NEW_SERIAL}",
        "password": "correct-password", "idempotency_key": "replace-0001"})
    assert answer.status_code == 202, answer.text
    return answer.json()["command"]["command_id"]


def confirm(client, connector, serial=NEW_SERIAL, password="correct-password", key="confirm-0001"):
    return client.post(f"/api/v1/devices/{connector.connector_id}/terminal-binding/confirm",
                       json={"observed_serial": serial, "password": password, "idempotency_key": key})


# --- The machine can be confirmed again after a request that ran out ---------

@pytest.mark.parametrize("ended", ["EXPIRED", "CANCELLED"])
def test_a_replacement_that_ran_out_can_be_confirmed_again(db, client, ended):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    first = replace(client, connector)
    assert confirm(client, connector, key="confirm-0000").status_code == 409  # still on its way
    pin = db.scalar(select(web.DeviceCommand).where(web.DeviceCommand.command_id == first))
    pin.status = ended
    db.commit()

    assert confirm(client, connector, password="wrong-password").status_code == 403
    assert confirm(client, connector, serial="OTHER-MACHINE-9").status_code == 409
    answer = confirm(client, connector)

    assert answer.status_code == 202, answer.text
    assert connector.zkt_device.confirmed_serial == NEW_SERIAL


# --- Punches made before the confirmation are checked again and sent ---------

def punch(db, connector, number, serial, name=f"Ayesha-{CNIC}", fingerprint=None):  # noqa: F811
    uid = f"{number:064x}"
    made = event(event_uid=uid, raw_name=name)
    made.terminal_identity_fingerprint = fingerprint
    ingest_attendance(db, connector=connector, events=[made])
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == uid))
    row.device_serial = serial
    db.commit()
    return row


def next_list(db, connector, **person):  # noqa: F811
    """The complete list of people a board sends every 15 minutes."""
    snapshot_user(db, connector, **person)
    db.commit()


def claim(db):  # noqa: F811
    batch = worker.claim_ords_batch(10)
    db.commit()
    return batch


def states(db, *rows):  # noqa: F811
    result = []
    for row in rows:
        db.refresh(row)
        saved = db.scalar(select(OrdsOutbox.status).where(OrdsOutbox.attendance_event_id == row.id))
        assert saved == row.ords_status
        result.append(saved)
    return result


def test_held_punches_of_a_replaced_machine_are_sent_after_the_confirmation(db, client):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    known = punch(db, connector, 1, NEW_SERIAL)
    no_cnic = punch(db, connector, 2, NEW_SERIAL)
    no_cnic.cnic_encrypted = None
    foreign = punch(db, connector, 3, "OTHER-MACHINE-9")
    assert claim(db) == []
    assert states(db, known, no_cnic, foreign) == [HELD, HELD, HELD]

    command_id = replace(client, connector)
    assert states(db, known, no_cnic, foreign) == [HELD, HELD, HELD]  # asked is not confirmed
    next_list(db, connector)  # a list before the board has answered decides nothing
    update(db, connector, command_id, "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})
    assert claim(db) == []
    assert states(db, known, no_cnic, foreign) == [HELD, HELD, HELD]  # the new machine's list decides
    next_list(db, connector)
    assert states(db, known, no_cnic, foreign) == ["PENDING", "PENDING", HELD]

    sent = claim(db)
    assert [claim[1]["event_uid"] for claim in sent] == [known.event_uid]
    assert states(db, no_cnic, foreign) == ["BLOCKED_IDENTITY", HELD]
    audit = db.scalar(select(AuditEvent).where(AuditEvent.action == "ATTENDANCE_REQUEUED_AFTER_TERMINAL_CONFIRMATION"))
    assert audit is not None


def test_released_punches_never_go_ahead_of_live_ones(db, client):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    held = [punch(db, connector, number, NEW_SERIAL) for number in range(1, 13)]
    while claim(db):
        pass
    assert set(states(db, *held)) == {HELD}
    update(db, connector, replace(client, connector), "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})
    next_list(db, connector)
    assert set(states(db, *held)) == {"PENDING"}

    live = punch(db, connector, 99, NEW_SERIAL)  # arrives last, goes out with the first batch
    assert live.event_uid in {payload["event_uid"] for _id, payload, *_rest in claim(db)}


FINGERPRINT = "a" * 64  # record size, UID, user ID and card: the same for both people


SAME = {"name": f"Ayesha-{CNIC}"}


@pytest.mark.parametrize(("said", "person"), [
    # The board filled in the name from the old list, the new machine's list says somebody else.
    (f"Ayesha-{CNIC}", {"name": "Imtiaz Test"}), (f"Ayesha-{CNIC}", {"name": f"Imtiaz-{OTHER_CNIC}"}),
    (f"Ayesha-{CNIC}", {**SAME, "uid": "8", "user_id": "1008"}),
    # The machine named somebody else at the punch; the number was given to this person only later.
    ("Imtiaz Test", SAME), (None, SAME)])
def test_a_held_punch_is_not_sent_when_its_number_belonged_to_somebody_else(db, client, said, person):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    ids = {"terminal_identity_fingerprint": FINGERPRINT, "terminal_state_fingerprint": "1" * 64}
    snapshot_user(db, connector, **ids)
    connector.zkt_device.serial = NEW_SERIAL
    db.commit()
    # The punch of the new machine comes before the new machine's list: ADD matches it with the old list.
    held = punch(db, connector, 1, NEW_SERIAL, name=said, fingerprint=FINGERPRINT)
    assert held.cnic_last4 == CNIC[-4:]
    assert claim(db) == []
    update(db, connector, replace(client, connector), "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})

    for _ in range(2):
        next_list(db, connector, **{**ids, "terminal_state_fingerprint": "2" * 64, **person})
        assert claim(db) == []
        assert states(db, held) == [HELD]


def list_of(db, connector, *people):  # noqa: F811
    """A complete list with exactly these people: (UID, name)."""
    replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
        snapshot_id="list-of", complete=True, observed_at=utc_now(), users=[
            UserSnapshotRow(uid=uid, user_id=f"100{uid}", name=name, privilege=0) for uid, name in people]))
    db.commit()


ADMIN, AYESHA = ("1", "Admin"), ("7", f"Ayesha-{CNIC}")


@pytest.mark.parametrize("loaded_before_the_confirmation", [True, False])
@pytest.mark.parametrize("clock", [timedelta(0), timedelta(hours=5)])
def test_a_test_finger_from_before_the_people_were_loaded_is_not_sent(
        db, client, loaded_before_the_confirmation, clock):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    list_of(db, connector, ADMIN)  # the new machine does not have the people yet
    # Somebody tries a finger as number 1007. The board does not know the number, so it fills in
    # the name of the person who had it: later every CNIC agrees.
    tried = punch(db, connector, 1, NEW_SERIAL)
    tried.device_event_time += clock
    assert claim(db) == []
    if loaded_before_the_confirmation:
        list_of(db, connector, ADMIN, AYESHA)
    update(db, connector, replace(client, connector), "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})

    for _ in range(2):
        list_of(db, connector, ADMIN, AYESHA)
        assert claim(db) == []
        assert states(db, tried) == [HELD]


def test_a_held_punch_waits_for_a_person_when_the_list_changed_after_it(db, client):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    list_of(db, connector, ADMIN, AYESHA)
    before = punch(db, connector, 1, NEW_SERIAL)
    list_of(db, connector, ADMIN, AYESHA, ("8", "New colleague"))
    after = punch(db, connector, 2, NEW_SERIAL)
    assert claim(db) == []
    update(db, connector, replace(client, connector), "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})
    list_of(db, connector, ADMIN, AYESHA, ("8", "New colleague"))

    assert [sent[1]["event_uid"] for sent in claim(db)] == [after.event_uid]
    assert states(db, before) == [HELD]


@pytest.mark.parametrize(("error", "list_is_saved"), [
    (ValueError("a fault in this step"), True),
    # A busy database: the board's next list repeats everything.
    (OperationalError("SELECT", {}, Exception("lock timeout")), False)])
def test_a_fault_while_held_punches_are_checked_never_blocks_the_list(
        db, client, monkeypatch, error, list_is_saved):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    held = punch(db, connector, 1, NEW_SERIAL)
    assert claim(db) == []
    update(db, connector, replace(client, connector), "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})
    revision = connector.zkt_device.identity_snapshot_revision

    def fail(*_args, **_values):
        raise error

    with monkeypatch.context() as patch:
        patch.setattr(service, "append_audit", fail)
        if list_is_saved:
            next_list(db, connector)
        else:
            with pytest.raises(OperationalError):
                next_list(db, connector)
            db.rollback()
    assert connector.zkt_device.identity_snapshot_revision == revision + list_is_saved
    assert states(db, held) == [HELD]

    next_list(db, connector)
    assert states(db, held) == [HELD if list_is_saved else "PENDING"]


def test_a_held_punch_is_not_sent_while_two_people_share_its_cnic(db, client):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    held = punch(db, connector, 1, NEW_SERIAL)
    assert claim(db) == []
    update(db, connector, replace(client, connector), "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})
    replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
        snapshot_id="two-people", complete=True, observed_at=utc_now(), users=[
            UserSnapshotRow(uid="7", user_id="1007", name=f"Ayesha-{CNIC}", privilege=0),
            UserSnapshotRow(uid="8", user_id="1008", name=f"Zahid-{CNIC}", privilege=0)]))
    db.commit()

    assert claim(db) == []
    assert states(db, held) == [HELD]


def test_only_the_first_list_after_a_confirmation_sends_held_punches(db, client):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    update(db, connector, replace(client, connector), "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})
    next_list(db, connector)
    # Set aside long ago, before ADD had this step: a person decides, not the next list.
    old = punch(db, connector, 1, NEW_SERIAL)
    old.ords_status = HELD
    db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == old.id)).status = HELD
    db.commit()

    next_list(db, connector)
    assert states(db, old) == [HELD]


def test_held_punches_of_a_first_machine_are_sent_after_the_confirmation(db, client):  # noqa: F811
    connector = connector_fixture(db, expected_serial=None)
    make_writable(connector)
    snapshot_user(db, connector)
    db.commit()
    held = punch(db, connector, 1, SERIAL)
    assert claim(db) == []
    assert states(db, held) == [HELD]

    answer = confirm(client, connector, serial=SERIAL)
    assert answer.status_code == 202, answer.text
    update(db, connector, answer.json()["command"]["command_id"], "SUCCEEDED",
           {"expected_serial": SERIAL, "persisted": True})
    next_list(db, connector)

    assert [claim[1]["event_uid"] for claim in claim(db)] == [held.event_uid]


def test_a_refused_confirmation_and_confirmed_punches_change_nothing(db, client):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.serial = NEW_SERIAL
    held, in_oracle = (punch(db, connector, number, NEW_SERIAL) for number in (1, 2))
    claim(db)
    in_oracle.oracle_confirmed_at = utc_now()
    db.commit()
    update(db, connector, replace(client, connector), "FAILED")
    assert states(db, held, in_oracle) == [HELD, HELD]

    answer = confirm(client, connector)
    update(db, connector, answer.json()["command"]["command_id"], "SUCCEEDED", {"expected_serial": NEW_SERIAL})
    next_list(db, connector)
    assert states(db, held, in_oracle) == ["PENDING", HELD]


# --- “Revoke access” asks again only when the last try ended badly -----------

@pytest.mark.parametrize("ended,asks_again", [
    ("FAILED", True), ("CANCELLED", True), ("EXPIRED", True), ("SUCCEEDED", False), (None, False)])
def test_second_revoke_press_asks_again_only_after_a_failed_try(db, client, ended, asks_again):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, name=f"Ayesha-S-{CNIC}")
    lease, grant = create_admin_lease(db, connector=connector, user=user, idempotency_key="revoke-twice", actor="test")
    update(db, connector, grant.command_id, "SUCCEEDED", {
        "verified_privilege": 14, "expires_epoch": int((utc_now() + timedelta(minutes=10)).timestamp())})

    def press():
        answer = client.post(f"/api/v1/admin-leases/{lease.lease_id}/revoke")
        assert answer.status_code == 202, answer.text
        return answer.json()["command"]["command_id"]

    first = press()
    if ended:
        update(db, connector, first, ended)
    second = press()

    assert (second != first) is asks_again
    assert lease.state == ("REVOKED" if ended == "SUCCEEDED" else "REVOKING")


# --- The box does not jump back while the machine works ----------------------

def order(db, connector, key="sync-0001", command_type="REFRESH_USERS"):  # noqa: F811
    command = create_command(db, connector=connector, command_type=command_type, payload={}, expected_state={},
                             desired_state={}, idempotency_key=key, actor="test", expires_in_seconds=None)
    db.commit()
    return command


def repeat(db, monkeypatch, command):  # noqa: F811
    """One round of the watcher after the repeat time, then the order goes out again."""
    monkeypatch.setattr(worker, "refresh_all_reconciliation_assurance", lambda _session: [])
    command.dispatched_at = utc_now() - timedelta(seconds=settings.command_redispatch_seconds + 5)
    db.flush()  # a commit would read it back from SQLite without its time zone
    dispatch = worker.prepare_maintenance_tick(utc_now())[0]
    assert [row["command_id"] for _connector, row in dispatch] == [command.command_id]
    between = command.status
    worker.mark_command_dispatched(command.command_id)
    db.commit()
    return between, command.status


def test_running_order_is_repeated_without_a_step_back(db, client, monkeypatch):  # noqa: F811
    connector = ready(db)
    command = order(db, connector)
    worker.mark_command_dispatched(command.command_id)
    update(db, connector, command.command_id, "ACKNOWLEDGED")
    assert command.status == "ACKNOWLEDGED"
    assert repeat(db, monkeypatch, command) == ("ACKNOWLEDGED", "ACKNOWLEDGED")
    update(db, connector, command.command_id, "RUNNING")
    assert repeat(db, monkeypatch, command) == ("RUNNING", "RUNNING")
    update(db, connector, command.command_id, "ACKNOWLEDGED")  # the answer to the repeated order
    assert command.status == "RUNNING" and command.attempt_count == 3
    update(db, connector, command.command_id, "SUCCEEDED")
    assert command.status == "SUCCEEDED"


def test_order_without_any_answer_still_shows_that_it_is_tried_again(db, client, monkeypatch):  # noqa: F811
    connector = ready(db)
    command = order(db, connector)
    worker.mark_command_dispatched(command.command_id)
    assert repeat(db, monkeypatch, command) == ("RETRYING", "DISPATCHED")


def test_running_order_of_an_offline_machine_shows_that_it_waits(db, client, monkeypatch):  # noqa: F811
    connector = ready(db)
    command = order(db, connector)
    worker.mark_command_dispatched(command.command_id)
    update(db, connector, command.command_id, "RUNNING")
    connector.connected = False
    monkeypatch.setattr(worker, "refresh_all_reconciliation_assurance", lambda _session: [])
    db.commit()
    worker.prepare_maintenance_tick(utc_now())
    assert command.status == "WAITING_FOR_DEVICE"


# --- One person of a deletion of several people ------------------------------

@pytest.mark.parametrize("key,bulk", [("bulk-delete:job-one:7", True), ("delete-user-0001", False)])
def test_command_says_whether_it_belongs_to_a_deletion_of_several_people(db, client, key, bulk):  # noqa: F811
    command = order(db, ready(db), key=key)
    answer = client.get(f"/api/v2/commands/{command.command_id}")
    assert answer.status_code == 200 and answer.json()["bulk_deletion"] is bulk
