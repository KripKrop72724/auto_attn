"""One entry per number: adds that wait for their result, or failed, and the machine's list."""
# ruff: noqa: F811 -- pytest passes the imported "db" fixture by its name
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from test_add_backend import (
    ADMIN_COOKIE, CNIC, app, apply_command_update, connector_fixture, create_admin_session,
    create_device_user_command, db, get_db, make_writable, replace_user_snapshot,  # noqa: F401
)
from zk_add.attendance_recovery import _verified_device_user
from zk_add.crypto import encrypt_text
from zk_add.models import AttendanceEvent, CnicChangeJob, DeviceUser
from zk_add.schemas import UserSnapshotRequest, UserSnapshotRow
from zk_add.service import apply_user_command_terminal_state
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now

NAME = f"Ayesha Test-{CNIC}"


def ready(db):
    connector = connector_fixture(db)
    make_writable(connector)
    machine_list(db, connector)
    return connector


def machine_list(db, connector, *people):
    users = [("90", "900", "Other Test-9000012345679"), *people]
    replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
        snapshot_id=f"list-{len(people)}-{utc_now().timestamp()}", complete=True, observed_at=utc_now(),
        users=[UserSnapshotRow(uid=uid, user_id=user_id, name=name) for uid, user_id, name in users]))
    db.commit()


def add(db, connector, key, number="9101", cnic=CNIC):
    row = create_device_user_command(
        db, connector=connector, display_name="Ayesha Test", cnic=cnic, shift_worker=False,
        user_id_override=number, idempotency_key=key, actor="test-admin")
    db.commit()
    return row


def cancel(db, command):
    command.status = "CANCELLED"
    apply_user_command_terminal_state(db, command=command, status="CANCELLED")
    db.commit()


def succeed(db, connector, command):
    apply_command_update(db, connector=connector, command_id=command.command_id, status="SUCCEEDED",
                         result={}, error_code=None, error_message=None)
    db.commit()


def entries(db, connector, number="9101"):
    return [(row.uid, row.lifecycle_state) for row in db.scalars(select(DeviceUser).where(
        DeviceUser.zkt_device_id == connector.zkt_device.id, DeviceUser.user_id == number).order_by(DeviceUser.id))]


def recognised(db, connector, number="9101"):
    zkt, now = connector.zkt_device, utc_now()
    return _verified_device_user(db, AttendanceEvent(
        connector_id=connector.id, zkt_device_id=zkt.id, user_id=number, device_serial=zkt.confirmed_serial,
        device_event_time=now, captured_at=now, event_uid="a" * 64, source="LIVE"), connector) is not None


def test_add_is_finished_when_the_list_arrives_before_its_result(db):  # noqa: F811
    connector = ready(db)
    user, command = add(db, connector, "add-person-0001")
    machine_list(db, connector, (user.uid, "9101", NAME))
    succeed(db, connector, command)
    assert command.status == "SUCCEEDED"
    assert entries(db, connector) == [(user.uid, "ACTIVE")] and recognised(db, connector)


def test_number_of_a_failed_add_can_be_typed_again(db):  # noqa: F811
    connector = ready(db)
    first, command = add(db, connector, "add-person-0001")
    cancel(db, command)
    second, again = add(db, connector, "add-person-0002")
    assert second.id == first.id and entries(db, connector) == [(second.uid, "PENDING")]
    machine_list(db, connector, (second.uid, "9101", NAME))
    succeed(db, connector, again)
    assert entries(db, connector) == [(second.uid, "ACTIVE")] and recognised(db, connector)


def test_person_enrolled_on_the_machine_after_a_failed_add_has_one_entry(db):  # noqa: F811
    connector = ready(db)
    _user, command = add(db, connector, "add-person-0001")
    cancel(db, command)
    machine_list(db, connector, ("50", "9101", NAME))
    assert entries(db, connector) == [("50", "ACTIVE")] and recognised(db, connector)


def test_numbers_of_living_removed_and_waiting_people_stay_refused(db):  # noqa: F811
    connector = ready(db)
    add(db, connector, "add-person-0001", number="9200")
    machine_list(db, connector, ("50", "9101", NAME))
    for key, number in (("add-person-0002", "9101"), ("add-person-0003", "9200")):
        with pytest.raises(ValueError, match="already been used"):
            add(db, connector, key, number=number, cnic="9000012345678")
    machine_list(db, connector)
    assert entries(db, connector) == [("50", "DELETED")]
    with pytest.raises(ValueError, match="already been used"):
        add(db, connector, "add-person-0004", cnic="9000012345678")


def test_automatic_number_still_skips_a_failed_add(db):  # noqa: F811
    connector = ready(db)
    _user, command = add(db, connector, "add-person-0001")
    cancel(db, command)
    user, _command = add(db, connector, "add-person-0002", number=None)
    assert user.user_id == "9102"


def test_enrollment_access_goes_to_the_person_on_the_machine_now(db):  # noqa: F811
    connector = ready(db)
    machine_list(db, connector, ("50", "9101", NAME))
    machine_list(db, connector)
    machine_list(db, connector, ("50", "9205", "Bano Test-9000012345678"))
    raw, admin = create_admin_session(db, username=settings.admin_username, ip_address="127.0.0.1", user_agent="test")
    db.commit()
    app.dependency_overrides[get_db] = lambda: db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw)

    def grant(key, user_id):
        return client.post(f"/api/v1/devices/{connector.connector_id}/admin-leases", headers={"X-CSRF-Token": admin.csrf_token},
                           json={"uid": "50", "user_id": user_id, "password": "correct-password", "idempotency_key": key})

    assert grant("lease-000001", "9101").status_code == 404  # an old page still shows the person who left
    answer = grant("lease-000002", "9205")
    assert answer.status_code == 202 and answer.json()["lease"]["user_id"] == "9205"


def test_existing_double_entry_survives_a_move_to_another_uid(db):  # noqa: F811
    """Pairs made before this fix: the machine then lists the number under a new UID."""
    connector = ready(db)
    _user, command = add(db, connector, "add-person-0001")
    cancel(db, command)
    zkt, now = connector.zkt_device, utc_now()
    db.add(DeviceUser(zkt_device_id=zkt.id, uid="50", user_id="9101", display_name="Ayesha Test",
                      machine_name_encrypted=encrypt_text(NAME), present=True, lifecycle_state="ACTIVE",
                      source="DEVICE_SNAPSHOT", observed_at=now, updated_at=now))
    db.commit()
    machine_list(db, connector, ("51", "9101", NAME))
    assert sorted(entries(db, connector)) == [("50", "DELETED"), ("51", "ACTIVE")]


def jobs(db):
    return db.scalar(select(func.count()).select_from(CnicChangeJob))


def test_taking_over_a_failed_add_never_records_a_cnic_change(db):  # noqa: F811
    connector = ready(db)
    _user, command = add(db, connector, "add-person-0001")
    cancel(db, command)
    machine_list(db, connector, ("50", "9101", "Bano Test-9000012345678"))
    assert jobs(db) == 0
    machine_list(db, connector, ("50", "9101", "Bano Test-9000012345687"))  # control: a real change is recorded
    assert jobs(db) == 1


def test_waiting_add_overtaken_by_somebody_else_records_no_cnic_change(db):  # noqa: F811
    connector = ready(db)
    add(db, connector, "add-person-0001")
    machine_list(db, connector, ("50", "9101", "Bano Test-9000012345678"))
    assert jobs(db) == 0


def test_enrollment_access_for_a_person_just_added_from_add(db):  # noqa: F811
    connector = ready(db)
    user, command = add(db, connector, "add-person-0001")
    uid = user.uid
    machine_list(db, connector, (uid, "9101", NAME))
    succeed(db, connector, command)
    raw, admin = create_admin_session(db, username=settings.admin_username, ip_address="127.0.0.1", user_agent="test")
    db.commit()
    app.dependency_overrides[get_db] = lambda: db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw)
    answer = client.post(f"/api/v1/devices/{connector.connector_id}/admin-leases", headers={"X-CSRF-Token": admin.csrf_token},
                         json={"uid": uid, "password": "correct-password", "idempotency_key": "lease-000001"})
    assert (answer.status_code, answer.json().get("detail")) == (202, None)


def test_added_person_stays_when_the_result_never_arrives(db):  # noqa: F811
    connector = ready(db)
    user, command = add(db, connector, "add-person-0001")
    machine_list(db, connector, (user.uid, "9101", NAME))
    command.status = "EXPIRED"
    apply_user_command_terminal_state(db, command=command, status="EXPIRED")
    db.commit()
    assert entries(db, connector) == [(user.uid, "ACTIVE")]


def test_result_before_the_list_and_a_repeated_list_change_nothing(db):  # noqa: F811
    connector = ready(db)
    user, command = add(db, connector, "add-person-0001")
    key = user.user_key
    succeed(db, connector, command)
    for _ in range(2):
        machine_list(db, connector, (user.uid, "9101", NAME))
        assert entries(db, connector) == [(user.uid, "ACTIVE")]
    assert db.scalar(select(DeviceUser.user_key).where(DeviceUser.user_id == "9101")) == key


def test_somebody_else_with_the_ordered_number_gets_no_word_of_the_order(db):  # noqa: F811
    """The machine lists another person under the number; the refused order must not touch that person."""
    connector = ready(db)
    _user, command = add(db, connector, "add-person-0001")
    machine_list(db, connector, ("50", "9101", "Bano Test-9000012345678"))
    apply_command_update(db, connector=connector, command_id=command.command_id, status="FAILED",
                         result={}, error_code="USER_ID_EXISTS", error_message=None)
    db.commit()
    assert command.status == "FAILED" and entries(db, connector) == [("50", "ACTIVE")]
    person = db.scalar(select(DeviceUser).where(DeviceUser.user_id == "9101"))
    assert (person.display_name, person.cnic_last4) == ("Bano Test", "5678") and recognised(db, connector)


def test_late_result_of_an_add_never_lands_on_another_person(db):  # noqa: F811
    connector = ready(db)
    user, command = add(db, connector, "add-person-0001")
    uid = user.uid
    machine_list(db, connector, (uid, "9101", NAME))
    machine_list(db, connector, (uid, "9205", "Bano Test-9000012345678"))
    person = db.scalar(select(DeviceUser).where(DeviceUser.uid == uid, DeviceUser.lifecycle_state == "ACTIVE"))
    before = (person.user_id, person.row_version, person.terminal_state_fingerprint)
    apply_command_update(db, connector=connector, command_id=command.command_id, status="SUCCEEDED",
                         result={"verified_terminal_state_fingerprint": "a" * 64}, error_code=None, error_message=None)
    db.commit()
    db.refresh(person)
    assert (person.user_id, person.row_version, person.terminal_state_fingerprint) == before
    assert person.user_id == "9205" and person.current_command_id is None


@pytest.mark.parametrize("again_from", ["add", "machine"])
def test_person_with_the_number_of_an_old_failed_add_counts_as_new(db, again_from):  # noqa: F811
    """The lists "Added this week" and "newest" read when the entry was made."""
    connector = ready(db)
    user, command = add(db, connector, "add-person-0001")
    cancel(db, command)
    user.created_at = utc_now() - timedelta(days=90)
    db.commit()
    if again_from == "add":
        add(db, connector, "add-person-0002")
    else:
        machine_list(db, connector, ("50", "9101", NAME))
    db.refresh(user)
    assert user.user_id == "9101" and ensure_utc(user.created_at) > utc_now() - timedelta(minutes=5)
