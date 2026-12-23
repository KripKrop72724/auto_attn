"""The words typed before a COMM Key step or a replaced machine: the device name, or the older connector id."""
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from test_add_backend import (
    ADMIN_COOKIE, SERIAL, app, connector_fixture, create_admin_session, db, get_db, make_writable,  # noqa: F401
)
from zk_add import web
from zk_add.comm_keys import encrypt_managed_key, phrase_confirmed
from zk_add.models import AuditEvent, CommKeyOperation, ConnectorCommKeyState
from zk_add.settings import settings

NEW_SERIAL = "REPLACED-MACHINE-02"


@pytest.fixture()
def client(db, monkeypatch):  # noqa: F811
    raw, admin = create_admin_session(db, username=settings.admin_username, ip_address="127.0.0.1", user_agent="test")
    db.commit()
    app.dependency_overrides[get_db] = lambda: db

    async def not_connected(*_args, **_kwargs):
        return False

    monkeypatch.setattr(web.connector_hub, "send", not_connected)
    result = TestClient(app, headers={"X-CSRF-Token": admin.csrf_token})
    result.cookies.set(ADMIN_COOKIE, raw)
    return result


def ready(db, step):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    connector.display_name = "Zone A  device"
    if step == "REPLACE":
        connector.zkt_device.serial = NEW_SERIAL
    if step == "REVEAL":
        db.add(ConnectorCommKeyState(
            connector_id=connector.id, applied_secret_encrypted=encrypt_managed_key("1979"), applied_revision=1,
            desired_revision=1, status="APPLIED", expected_terminal_serial=SERIAL))
    db.commit()
    return connector


def send(client, connector, step, name):
    common = {"password": "correct-password", "reason": "The machine was changed at the site"}
    path, phrase, body = {
        "CHANGE": ("comm-key/changes", f"CHANGE {name} {SERIAL}", {
            "new_key": "1234", "mode": "ESP_ONLY", "expected_revision": 0, "expected_terminal_serial": SERIAL,
            "idempotency_key": "device-name-0001"}),
        "REVEAL": ("comm-key/reveal", f"REVEAL {name}", {}),
        "REPLACE": ("terminal-binding/replace", f"REPLACE {name} {SERIAL} {NEW_SERIAL}", {
            "current_serial": SERIAL, "observed_serial": NEW_SERIAL, "idempotency_key": "device-name-0002"}),
    }[step]
    return client.post(f"/api/v1/devices/{connector.connector_id}/{path}", json={**common, **body, "typed_confirmation": phrase})


@pytest.mark.parametrize("step", ["CHANGE", "REVEAL", "REPLACE"])
@pytest.mark.parametrize("typed", ["Zone A device", " zone a  DEVICE ", "connector id"])
def test_the_device_name_or_the_connector_id_confirms_the_step(db, client, step, typed):  # noqa: F811
    connector = ready(db, step)
    answer = send(client, connector, step, connector.connector_id if typed == "connector id" else typed)
    assert answer.status_code in {200, 202}, answer.text


@pytest.mark.parametrize("step", ["CHANGE", "REVEAL", "REPLACE"])
@pytest.mark.parametrize("typed", ["Zone B device", "Zone A", ""])
def test_another_device_name_is_refused_and_changes_nothing(db, client, step, typed):  # noqa: F811
    connector = ready(db, step)
    answer = send(client, connector, step, typed)
    assert answer.status_code == 409
    assert f"Type '{step} Zone A  device" in answer.json()["detail"]
    assert db.scalar(select(CommKeyOperation)) is None
    assert connector.zkt_device.confirmed_serial == SERIAL
    assert db.scalar(select(AuditEvent).where(AuditEvent.action.in_(
        ["COMM_KEY_REVEALED", "TERMINAL_BINDING_REPLACEMENT_REQUESTED"]))) is None


def test_the_serial_numbers_stay_part_of_the_words():
    expected = f"REPLACE Zone A device {SERIAL} {NEW_SERIAL}"
    assert phrase_confirmed(expected.lower(), expected)
    for typed in ("", "REPLACE Zone A device", f"REPLACE Zone A device {NEW_SERIAL} {SERIAL}", f"CHANGE Zone A device {SERIAL}"):
        assert not phrase_confirmed(typed, expected)
