"""A signed-in operator sees every CNIC in full; open pages, events, audit rows and logs carry none.

The owner's rule: the dashboard hides no CNIC. The answers an operator reads
keep their old field names (``cnic_masked`` ...) and now hold the number as
written, 35202-1234567-1. What never needed a CNIC still never gets one: the
status page that needs no sign-in, the events pushed to browsers, audit rows
and server logs.
"""
from __future__ import annotations

import asyncio
import json
from contextlib import contextmanager
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from test_add_backend import CNIC, connector_fixture, event, db as db  # noqa: F401
from test_device_health import admin_client
from zk_add import attendance_direct_ords as direct
from zk_add import public_status, web
from zk_add.crypto import cnic_lookup, encrypt_cnic, format_cnic, mask_cnic
from zk_add.models import AttendanceEvent, AuditEvent, DeviceLog, DeviceUser
from zk_add.public_status import StatusHub, StatusTracker
from zk_add.realtime import BrowserEventHub, sse_encode
from zk_add.schemas import DeviceLogIn, LogBatchRequest, UserSnapshotRequest, UserSnapshotRow
from zk_add.service import ingest_attendance, replace_user_snapshot
from zk_add.time_utils import utc_now
from zk_add.web import app, serialize_attendance, serialize_user

WRITTEN = "35202-1234567-1"  # CNIC as an operator reads it
OTHER_CNIC = "4230111028815"


def _people(db, connector, users, snapshot_id="shown-in-full"):
    replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
        snapshot_id=snapshot_id, complete=True, observed_at=utc_now(), users=users))
    db.commit()


def _user(db, user_id: str) -> DeviceUser:
    return db.scalar(select(DeviceUser).where(DeviceUser.user_id == user_id))


# --------------------------------------------------------------------------
# The helper
# --------------------------------------------------------------------------


@pytest.mark.parametrize("value", [CNIC, WRITTEN, f" {CNIC} ", "35202 1234567 1"])
def test_format_cnic_writes_thirteen_digits_as_five_seven_one(value):
    assert format_cnic(value) == WRITTEN
    assert format_cnic(format_cnic(value)) == WRITTEN  # safe to apply twice


@pytest.mark.parametrize("value", [
    None, "", "352021234567", "35202123456712", "*****-****567-1", "unreadable", "not a cnic",
])
def test_format_cnic_gives_none_for_anything_else(value):
    # None means "no CNIC": never an empty string, because screens test it for truth.
    assert format_cnic(value) is None


def test_mask_cnic_is_unchanged_for_audit_rows_and_logs():
    assert mask_cnic(CNIC) == "*****-****567-1"
    assert mask_cnic(WRITTEN) == "*****-****567-1"
    assert mask_cnic(None) is None and mask_cnic("123") is None


# --------------------------------------------------------------------------
# People
# --------------------------------------------------------------------------


def test_a_person_row_shows_the_cnic_and_the_exact_terminal_name(db):
    connector = connector_fixture(db)
    _people(db, connector, [
        UserSnapshotRow(uid="1", user_id="1001", name=f"Zara-{CNIC}"),
        UserSnapshotRow(uid="2", user_id="1002", name="Ali Khan"),  # no CNIC
        UserSnapshotRow(uid="3", user_id="1003", name=f"Saba-S-{OTHER_CNIC}"),
    ])
    client, _headers = admin_client(db)
    response = client.get(f"/api/v2/devices/{connector.connector_id}/users")
    assert response.status_code == 200, response.text
    rows = {row["user_id"]: row for row in response.json()["rows"]}
    zara, ali, saba = rows["1001"], rows["1002"], rows["1003"]
    # As written for reading, and the 13 plain digits for the terminal-name preview.
    assert (zara["cnic_masked"], zara["cnic"], zara["cnic_available"]) == (WRITTEN, CNIC, True)
    assert zara["machine_name_preview"] == f"Zara-{CNIC}"
    assert (saba["cnic_masked"], saba["cnic"]) == ("42301-1102881-5", OTHER_CNIC)
    assert saba["machine_name_preview"] == f"Saba-S-{OTHER_CNIC}"
    # No CNIC is null in both fields, never an empty string.
    assert (ali["cnic_masked"], ali["cnic"], ali["cnic_available"]) == (None, None, False)
    assert ali["machine_name_preview"] == "Ali Khan"
    assert "*" not in response.text and "[CNIC]" not in response.text
    # The older list reads the same.
    older = client.get("/api/v1/users", params={"device_id": connector.connector_id}).json()["rows"]
    assert {row["user_id"]: row["cnic_masked"] for row in older} == {
        "1001": WRITTEN, "1002": None, "1003": "42301-1102881-5",
    }


def test_a_damaged_saved_cnic_reads_as_none_instead_of_failing_the_list(db):
    connector = connector_fixture(db)
    _people(db, connector, [UserSnapshotRow(uid="1", user_id="1001", name=f"Zara-{CNIC}")])
    user = _user(db, "1001")
    user.cnic_encrypted = "damaged-protected-value"
    db.commit()
    shown = serialize_user(user)
    assert (shown["cnic_masked"], shown["cnic"], shown["cnic_available"]) == (None, None, False)
    assert shown["identity_complete"] is False


# --------------------------------------------------------------------------
# Attendance
# --------------------------------------------------------------------------


def _held_punch_then_synced_user(db):
    """A punch saved with no CNIC, then the terminal user arrives with one."""
    connector = connector_fixture(db)
    ingest_attendance(
        db, connector=connector, events=[event(event_uid="c" * 64, user_id="1001", uid="1")],
    )
    db.commit()
    _people(db, connector, [UserSnapshotRow(uid="1", user_id="1001", name=f"Zara-{CNIC}")])
    held = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "c" * 64))
    return connector, held


def test_an_attendance_row_shows_the_cnic_saved_with_the_punch(db):
    connector = connector_fixture(db)
    _people(db, connector, [UserSnapshotRow(uid="7", user_id="1007", name=f"Zara-{CNIC}")])
    ingest_attendance(db, connector=connector, events=[event(event_uid="b" * 64)])
    db.commit()
    client, _headers = admin_client(db)
    response = client.get("/api/v1/attendance")
    assert response.status_code == 200, response.text
    row = response.json()["rows"][0]
    assert (row["cnic_masked"], row["cnic"]) == (WRITTEN, CNIC)
    assert row["direct_ords_identity"]["current_cnic"] == WRITTEN
    assert "*" not in response.text


def test_a_punch_with_the_cnic_on_the_synced_user_still_shows_that_cnic(db):
    """The owner's row: "Unknown identity · CNIC on synced user" had no CNIC to show."""
    _connector, held = _held_punch_then_synced_user(db)
    assert held.cnic_encrypted is None
    client, _headers = admin_client(db)
    row = client.get("/api/v1/attendance").json()["rows"][0]
    # Nothing is saved on the punch itself ...
    assert (row["cnic_masked"], row["cnic"]) == (None, None)
    # ... so the hint carries the synced user's CNIC, in full.
    assert row["direct_ords_identity"]["cnic_source"] == "SYNCED_USER"
    assert row["direct_ords_identity"]["current_cnic"] == WRITTEN


def test_the_synced_user_hint_is_null_without_one_readable_cnic(db):
    _connector, held = _held_punch_then_synced_user(db)
    user = _user(db, "1001")
    # Oracle already has the punch: the hint still names today's CNIC.
    held.oracle_confirmed_at = utc_now()
    confirmed = direct.identity_hints_for_page(db, [held])[held.id]
    assert (confirmed["exclusion"], confirmed["current_cnic"]) == ("ALREADY_CONFIRMED", WRITTEN)
    held.oracle_confirmed_at = None
    # The synced user has no CNIC.
    user.cnic_encrypted = user.cnic_lookup_hash = user.cnic_last4 = None
    db.flush()
    missing = direct.identity_hints_for_page(db, [held])[held.id]
    assert (missing["exclusion"], missing["current_cnic"]) == ("CNIC_MISSING", None)
    # No terminal user at all.
    user.present = False
    db.flush()
    unknown = direct.identity_hints_for_page(db, [held])[held.id]
    assert (unknown["exclusion"], unknown["current_cnic"]) == ("UNKNOWN_USER", None)
    held.oracle_confirmed_at = utc_now()
    assert direct.identity_hints_for_page(db, [held])[held.id]["current_cnic"] is None
    # Every branch answers with the same keys, so a screen can rely on the field.
    assert set(confirmed) == set(missing) == set(unknown) == {
        "eligible", "cnic_source", "exclusion", "punch_time_cnic", "cnic_choice_required",
        "current_cnic", "current_name", "hr_confirmation_required",
    }


def test_serialize_attendance_reads_a_damaged_cnic_as_none(db):
    connector = connector_fixture(db)
    _people(db, connector, [UserSnapshotRow(uid="7", user_id="1007", name=f"Zara-{CNIC}")])
    ingest_attendance(db, connector=connector, events=[event(event_uid="b" * 64)])
    row = db.scalar(select(AttendanceEvent))
    shown = serialize_attendance(row)
    assert (shown["cnic_masked"], shown["cnic"]) == (WRITTEN, CNIC)
    row.cnic_encrypted = "damaged-protected-value"
    shown = serialize_attendance(row)
    assert (shown["cnic_masked"], shown["cnic"]) == (None, None)


# --------------------------------------------------------------------------
# Nothing is kept by a browser or a proxy
# --------------------------------------------------------------------------


def test_api_answers_are_never_stored_and_other_rules_are_kept(db):
    connector = connector_fixture(db)
    _people(db, connector, [UserSnapshotRow(uid="1", user_id="1001", name=f"Zara-{CNIC}")])
    client, _headers = admin_client(db)
    for path in (
        f"/api/v2/devices/{connector.connector_id}/users", "/api/v1/attendance", "/api/v1/overview",
    ):
        response = client.get(path)
        assert response.status_code == 200, path
        assert response.headers["cache-control"] == "no-store", path
    # A refusal is not stored either.
    assert TestClient(app).get("/api/v1/attendance").headers["cache-control"] == "no-store"
    # Outside /api/ the header is left to the route.
    assert "cache-control" not in client.get("/health/live").headers


# --------------------------------------------------------------------------
# Where a CNIC must never appear
# --------------------------------------------------------------------------


@contextmanager
def _open_status(db, monkeypatch):
    @contextmanager
    def scope():
        yield db

    monkeypatch.setattr(public_status, "session_scope", scope)
    monkeypatch.setattr(public_status, "hub", StatusHub())
    monkeypatch.setattr(public_status, "tracker", StatusTracker(utc_now() - timedelta(hours=1)))
    yield TestClient(app)


def _carries_no_identity(text: str) -> None:
    for cnic in (CNIC, OTHER_CNIC):
        assert cnic not in text and format_cnic(cnic) not in text and mask_cnic(cnic) not in text
        assert cnic_lookup(cnic) not in text
    assert "Zara" not in text and "Saba" not in text


def test_the_open_status_page_carries_no_cnic_and_no_person(db, monkeypatch):
    connector = connector_fixture(db)
    connector.display_name = connector.zone_id = connector.zone_name = "ZONE-QUETTA-01"
    connector.connected = True
    connector.lifecycle_state = "ONLINE"
    connector.zkt_device.connection_state = "ONLINE"
    connector.zkt_device.online = True
    db.commit()
    _people(db, connector, [
        UserSnapshotRow(uid="7", user_id="1007", name=f"Zara-{CNIC}"),
        UserSnapshotRow(uid="3", user_id="1003", name=f"Saba-S-{OTHER_CNIC}"),
    ])
    ingest_attendance(db, connector=connector, events=[event(event_uid="b" * 64)])
    db.commit()
    with _open_status(db, monkeypatch) as client:
        # No sign-in: this is the data behind /status and the Oracle APEX mirror.
        answer = client.get("/api/public/v1/status")
        assert answer.status_code == 200, answer.text
        assert [device["name"] for device in answer.json()["devices"]] == ["Quetta"]
        _carries_no_identity(answer.text)
        with client.websocket_connect("/api/public/v1/status/ws") as socket:
            _carries_no_identity(socket.receive_text())


def test_browser_events_carry_no_cnic(db):
    """What is pushed to every open browser names the device and a count, never a person."""
    connector = connector_fixture(db)
    events = []
    # A user list with CNICs in the terminal names.
    _answer, sent = web.persist_device_users(UserSnapshotRequest(
        snapshot_id="events", complete=True, observed_at=utc_now(), users=[
            UserSnapshotRow(uid="7", user_id="1007", name=f"Zara-{CNIC}"),
            UserSnapshotRow(uid="3", user_id="1003", name=f"Saba-S-{OTHER_CNIC}"),
        ]), (db, connector))
    events += sent
    # A device log line that names a CNIC both ways.
    _answer, sent = web.persist_device_logs(LogBatchRequest(logs=[DeviceLogIn(
        boot_id="boot-1", sequence=1, level="WARN", subsystem="zkt", code="USER_NAME_REJECTED",
        message=f"Zara-{CNIC} rejected ({WRITTEN})", context={"user_id": "1007"},
    )]), (db, connector))
    events += sent
    assert [kind for kind, _payload in events] == ["users", "log"]
    hub = BrowserEventHub()
    pushed = "".join(
        sse_encode(asyncio.run(hub.publish(kind, payload))) for kind, payload in events
    )
    assert connector.connector_id in pushed and "USER_NAME_REJECTED" in pushed
    _carries_no_identity(pushed)


def test_a_device_log_line_is_kept_as_the_device_wrote_it(db):
    connector = connector_fixture(db)
    web.persist_device_logs(LogBatchRequest(logs=[DeviceLogIn(
        boot_id="boot-1", sequence=1, level="WARN", subsystem="zkt", code="USER_NAME_REJECTED",
        message=f"Zara-{CNIC} rejected ({WRITTEN})",
        context={"user_id": "1007", "wifi_password": "never-shown"},
    )]), (db, connector))
    row = db.scalar(select(DeviceLog))
    # The line in the device drawer is no longer "[CNIC-REDACTED]" ...
    assert row.message == f"Zara-{CNIC} rejected ({WRITTEN})"
    assert web.serialize_log(row)["message"] == row.message
    # ... and a secret in its context is still never stored.
    assert row.context == {"user_id": "1007", "wifi_password": "[REDACTED]"}


def test_audit_rows_keep_the_masked_form(db):
    from test_add_backend import make_writable
    from zk_add.service import create_device_user_command

    connector = connector_fixture(db)
    make_writable(connector)
    _user_row, _command = create_device_user_command(
        db, connector=connector, display_name="Zara", cnic=CNIC, shift_worker=False,
        user_id_override=None, idempotency_key="audit-stays-masked", actor="StateHealthAdmin",
    )
    db.commit()
    audit = db.scalar(select(AuditEvent).where(AuditEvent.action == "DEVICE_USER_CREATE_REQUESTED"))
    assert audit is not None and audit.after["cnic"] == "*****-****567-1"
    text = json.dumps([audit.before, audit.after], default=str)
    assert CNIC not in text and WRITTEN not in text
    # The screen answer for the same person shows the CNIC in full.
    assert serialize_user(_user_row)["cnic_masked"] == WRITTEN
    assert encrypt_cnic(CNIC) != CNIC  # at rest it stays encrypted
