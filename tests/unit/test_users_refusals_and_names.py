"""Refusals in plain words, and the name of the machine in what a person types and reads."""
import pytest
from sqlalchemy import select

from test_add_backend import (  # noqa: F401
    CNIC, UserSnapshotRequest, UserSnapshotRow, connector_fixture, create_admin_lease, create_command,
    create_user_deletion_job, db, make_writable, replace_user_snapshot, snapshot_user,
)
from test_users_orders import client, ready  # noqa: F401
from zk_add.models import DeviceCommand, DeviceUser
from zk_add.service import fleet_counts
from zk_add.time_utils import utc_now


def lease(db, connector, user):  # noqa: F811
    row, _command = create_admin_lease(db, connector=connector, user=user, idempotency_key="lease-0001", actor="Admin")
    db.commit()
    return row


def waiting_change(db, connector, user):  # noqa: F811
    create_command(db, connector=connector, command_type="UPDATE_USER",
                   payload={"uid": user.uid, "user_id": user.user_id}, expected_state={}, desired_state={},
                   idempotency_key="waiting-0001", actor="Admin", expires_in_seconds=1800)
    db.commit()


def test_taking_back_access_that_is_still_being_given_says_what_to_do(db, client):  # noqa: F811
    connector = ready(db)
    row = lease(db, connector, db.scalar(select(DeviceUser)))
    row.state = "GRANTING"
    db.commit()
    answer = client.post(f"/api/v1/admin-leases/{row.lease_id}/revoke")
    assert answer.status_code == 409
    assert answer.json()["detail"] == (
        "This access is still being given. Close this window and press Cancel before execution on the card below, "
        "or wait until the access is active and revoke it again.")
    assert db.scalar(select(DeviceCommand).where(DeviceCommand.command_type == "REVOKE_TEMP_ADMIN")) is None


def test_taking_back_access_while_another_change_waits_says_so(db, client):  # noqa: F811
    connector = ready(db)
    user = db.scalar(select(DeviceUser))
    row = lease(db, connector, user)
    for command in db.scalars(select(DeviceCommand)).all():
        command.status = "SUCCEEDED"
    row.state = "ACTIVE"
    waiting_change(db, connector, user)
    answer = client.post(f"/api/v1/admin-leases/{row.lease_id}/revoke")
    assert answer.status_code == 409
    assert answer.json()["detail"] == "Another change is still waiting on this machine. Wait until it has finished, then revoke again."


def test_a_restart_while_a_change_waits_says_so(db, client):  # noqa: F811
    connector = ready(db)
    connector.zkt_device.capability_profile = {**connector.zkt_device.capability_profile, "protocol_restart": True}
    waiting_change(db, connector, db.scalar(select(DeviceUser)))
    answer = client.post(f"/api/v1/devices/{connector.connector_id}/restart", json={
        "reason": "Test restart", "idempotency_key": "restart-0001", "password": "correct-password"})
    assert answer.status_code == 409
    assert answer.json()["detail"] == "Another change is still waiting on this machine. Wait until it has finished, then restart again."


def test_the_overview_names_the_machines_with_temporary_access(db):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    assert fleet_counts(db)["active_lease_devices"] == []
    lease(db, connector, snapshot_user(db, connector))
    counts = fleet_counts(db)
    assert (counts["active_leases"], counts["active_lease_devices"]) == (1, [connector.display_name])


def people(db, connector, number):  # noqa: F811
    replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
        snapshot_id="people", complete=True, observed_at=utc_now(), users=[
            UserSnapshotRow(uid="11", user_id="1011", name=f"First-{CNIC}"),
            UserSnapshotRow(uid="12", user_id="1012", name="Second-6110112345671"),
        ][:number]))
    return [(user.user_key, user.row_version) for user in db.scalars(select(DeviceUser).order_by(DeviceUser.uid)).all()]


def delete(db, connector, targets, phrase):  # noqa: F811
    return create_user_deletion_job(db, connector=connector, targets=targets, reason="Approved clean-up of the machine",
                                    typed_confirmation=phrase, idempotency_key="delete-0001", actor="Admin")


@pytest.mark.parametrize(("number", "phrase"), [
    (1, "DELETE 1 USER FROM {name}"), (2, "DELETE 2 USERS FROM {name}"), (2, " DELETE 2 USERS FROM {name} "),
    (1, "DELETE 1 USERS FROM {number}"), (2, "DELETE 2 USERS FROM {number}"),
])
def test_a_deletion_is_confirmed_with_the_name_or_the_number_of_the_machine(db, number, phrase):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    targets = people(db, connector, number)
    job = delete(db, connector, targets, phrase.format(name=connector.display_name, number=connector.device_id))
    assert job.requested_count == number


@pytest.mark.parametrize("phrase", ["DELETE 2 USERS FROM Another Machine", "DELETE 1 USER FROM {name}", "delete 2 users from {name}", ""])
def test_another_machine_or_another_number_of_people_is_refused(db, phrase):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    targets = people(db, connector, 2)
    with pytest.raises(ValueError, match=f"DELETE 2 USERS FROM {connector.display_name}"):
        delete(db, connector, targets, phrase.format(name=connector.display_name))


@pytest.mark.parametrize(("place", "status"), [("name", 202), ("number", 202), ("other", 409)])
def test_an_administrator_is_confirmed_with_the_name_or_the_number(db, client, place, status):  # noqa: F811
    connector = ready(db)
    user = db.scalar(select(DeviceUser))
    where = {"name": connector.display_name, "number": connector.device_id, "other": "Another Machine"}[place]
    answer = client.patch(f"/api/v2/devices/{connector.connector_id}/users/{user.user_key}", json={
        "privilege": 14, "expected_version": user.row_version, "idempotency_key": "elevate-0001", "password": "correct-password",
        "reason": "Needed for the machine", "typed_confirmation": f"ELEVATE {user.user_id} ON {where}"})
    assert answer.status_code == status, answer.text
    if status == 409:
        assert answer.json()["detail"].endswith(f"ELEVATE {user.user_id} ON {connector.display_name}")


@pytest.mark.parametrize("typed", [" ", "   "])
def test_nothing_typed_never_deletes_a_person_without_a_name(db, client, typed):  # noqa: F811
    connector = ready(db)
    user = db.scalar(select(DeviceUser))
    user.display_name = ""
    db.commit()
    path = f"/api/v2/devices/{connector.connector_id}/users/{user.user_key}"
    body = {"expected_version": user.row_version, "idempotency_key": "nameless-0001", "password": "correct-password"}
    answer = client.request("DELETE", path, json={**body, "typed_confirmation": typed})
    assert answer.status_code == 409
    assert answer.json()["detail"] == "Typed confirmation must exactly match the user name or user ID."
    assert db.scalar(select(DeviceCommand).where(DeviceCommand.command_type == "DELETE_USER")) is None
    assert client.request("DELETE", path, json={**body, "typed_confirmation": user.user_id}).status_code == 202
