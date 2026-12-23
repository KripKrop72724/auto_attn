"""A change of a person that ADD dropped is still told after the page was reloaded."""

from datetime import timedelta

import pytest
from fastapi.testclient import TestClient

from test_add_backend import connector_fixture, db as db, make_writable  # noqa: F401
from zk_add.models import DeviceCommand
from zk_add.security import ADMIN_COOKIE, create_admin_session
from zk_add.time_utils import utc_now
from zk_add.web import app, get_db


@pytest.fixture()
def ask(db):
    connector = connector_fixture(db)
    make_writable(connector)
    raw_session, _admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest"
    )
    made = 0

    def add(command_type, status, *, hours_ago=1.0, key=None):
        nonlocal made
        made += 1
        row = DeviceCommand(
            command_id=f"command-{made}",
            connector_id=connector.id,
            command_type=command_type,
            payload_encrypted="x",
            expected_state_encrypted="x",
            desired_state_encrypted="x",
            payload_summary={"user_id": "1007"},
            idempotency_key=key or f"key-{made}",
            status=status,
            actor="test",
            created_at=utc_now() - timedelta(hours=hours_ago),
            error_code="COMMAND_EXPIRED" if status == "EXPIRED" else None,
        )
        db.add(row)
        db.commit()
        return row.command_id

    def answer():
        response = client.get(f"/api/v1/devices/{connector.connector_id}")
        assert response.status_code == 200, response.text
        return response.json()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    yield add, answer
    app.dependency_overrides.pop(get_db, None)


@pytest.mark.parametrize("status", ["EXPIRED", "FAILED"])
def test_a_dropped_change_is_told_until_a_newer_one_is_made(ask, status):
    add, answer = ask
    assert answer()["ended_user_command"] is None
    ended = add("UPDATE_USER", status, hours_ago=2)
    device = answer()
    assert device["ended_user_command"]["command_id"] == ended
    assert device["ended_user_command"]["status"] == status
    # It is not a running change: nothing on the page may wait for it.
    assert device["active_command"] is None

    add("UPDATE_USER", "QUEUED", hours_ago=1)
    device = answer()
    assert device["active_command"] is not None
    assert device["ended_user_command"] is None


def test_a_newer_change_that_worked_ends_it(ask):
    add, answer = ask
    add("CREATE_USER", "EXPIRED", hours_ago=2)
    add("CREATE_USER", "SUCCEEDED", hours_ago=1)
    assert answer()["ended_user_command"] is None


def test_orders_that_are_no_change_of_one_person_are_left_out(ask):
    add, answer = ask
    add("RESTART_ZKT", "EXPIRED")
    add("REFRESH_USERS", "FAILED")
    add("DELETE_USER", "FAILED", key="bulk-delete:job-one:1")
    assert answer()["ended_user_command"] is None


def test_it_is_told_for_three_days(ask):
    add, answer = ask
    add("DELETE_USER", "EXPIRED", hours_ago=73)
    assert answer()["ended_user_command"] is None
    shown = add("DELETE_USER", "EXPIRED", hours_ago=71)
    assert answer()["ended_user_command"]["command_id"] == shown
