"""Remove from ADD and Restore (zk_add.device_removal)."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import timedelta
import os
from uuid import uuid4

import pytest
from sqlalchemy import MetaData, create_engine, select, text
from sqlalchemy.orm import Session, sessionmaker

from test_add_backend import SERIAL, _make_recovery_event, connector_fixture, db as db  # noqa: F401
from test_attendance_force_release import store as store  # noqa: F401
from test_attendance_repair import repair_store as repair_store  # noqa: F401
from test_device_health import admin_client, heartbeat, open_alert
from zk_add import device_removal
from zk_add import web as add_web
from zk_add.attendance_recovery import _terminal_provenance_verified
from zk_add.db import Base
from zk_add.models import (
    AuditEvent,
    Connector,
    ConnectorCredential,
    DeviceAlert,
    DeviceCommand,
    OrdsOutbox,
    PublicDeviceStatus,
    ReconciliationJob,
    TemporaryAdminLease,
    UserDeletionItem,
    UserDeletionJob,
)
from zk_add.ota import FirmwareCampaign, FirmwareDeployment, FirmwareRelease
from zk_add.provisioning import ensure_assignment_available
from zk_add.redundancy import ROLE_BACKUP, ROLE_PRIMARY
from zk_add.schemas import Envelope
from zk_add.security import authenticate_websocket_token
from zk_add.service import onboard_connector
from zk_add.time_utils import ensure_utc, utc_now

OLD_MAC = "e0:72:a1:d6:f3:28"
NEW_MAC = "e0:72:a1:00:00:77"
REASON = "ESP replaced at Swat after a power surge"


def board(db: Session, mac: str, *, serial: str = SERIAL, name: str = "LF-ZONE-SWAT-01",
          device_id: str = "1") -> tuple[Connector, str]:
    connector, token, _created = onboard_connector(
        db, hardware_id=mac, zone_id="ZONE-SWAT", zone_name=name, device_id=device_id,
        firmware_version="2.6.15", expected_serial=serial, actor="test", ip_address="127.0.0.1")
    db.commit()
    return connector, token


def swat_swap(db: Session) -> tuple[Connector, Connector, str]:
    """The 27 Nov case: the old ESP and its replacement both read one terminal."""
    old, old_token = board(db, OLD_MAC)
    new, _ = board(db, NEW_MAC, device_id="2")
    for connector in (old, new):
        connector.connected, connector.lifecycle_state = True, "ONLINE"
    heartbeat(db, old, 1)
    heartbeat(db, new, 1)
    db.commit()
    assert old.lifecycle_state == new.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
    return old, new, old_token


def remove_body(connector: Connector, **values) -> dict:
    return {"typed_confirmation": connector.display_name, "reason": REASON,
            "idempotency_key": "remove-key-0001", **values}


def test_swat_swap_removal_frees_the_terminal_and_keeps_history(db):
    old, new, _token = swat_swap(db)
    event = _make_recovery_event(db, old, event_number=7)
    outbox = OrdsOutbox(attendance_event_id=event.id, status="PENDING", payload_hash="0" * 64)
    db.add(outbox)
    db.add(PublicDeviceStatus(connector_id=old.id, status="ONLINE", since=utc_now()))
    db.commit()
    client, headers = admin_client(db)

    preview = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert preview["confirmation_phrase"] == "LF-ZONE-SWAT-01"
    assert preview["undelivered_punches"] == 1
    assert preview["seen_recently"] is True
    [claimant] = preview["serial_also_claimed_by"]
    assert claimant["connector_id"] == new.connector_id
    assert claimant["quarantined"] and claimant["quarantine_lifted_by_removal"]
    codes = {row["code"] for row in preview["warnings"]}
    assert {"SEEN_RECENTLY", "UNDELIVERED_PUNCHES", "QUARANTINE_LIFTED"} <= codes

    published: list[tuple[str, dict]] = []

    async def record(topic, data):
        published.append((topic, data))

    add_web.browser_events.publish, original_publish = record, add_web.browser_events.publish
    try:
        response = client.post(f"/api/v1/devices/{old.connector_id}/remove",
                               json=remove_body(old), headers=headers)
    finally:
        add_web.browser_events.publish = original_publish
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["removed"] is True and result["replayed"] is False
    assert result["original_hardware_id"] == OLD_MAC
    assert [row["connector_id"] for row in result["cleared_quarantine"]] == [new.connector_id]
    assert ("device", {"connector_id": old.connector_id, "removed": True, "restored": False}) in published

    db.expire_all()
    # The replacement is no longer quarantined, at once (no heartbeat needed).
    assert new.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL"
    assert new.zkt_device.certification_state != "QUARANTINED"
    # The removed board: inactive, renamed MAC, serials kept for provenance.
    assert not old.active and old.lifecycle_state == "REMOVED"
    assert old.hardware_id == f"removed:{old.id}:{OLD_MAC}"
    assert (old.zkt_device.serial, old.zkt_device.confirmed_serial) == (SERIAL, SERIAL)
    assert old.removed_by == "StateHealthAdmin" and old.removed_reason == REASON
    assert db.scalar(select(DeviceAlert).where(
        DeviceAlert.connector_id == old.id, DeviceAlert.state != "RESOLVED")) is None
    resolved = db.scalar(select(DeviceAlert).where(
        DeviceAlert.connector_id == old.id, DeviceAlert.code == "QUARANTINED_DUPLICATE_SERIAL"))
    assert resolved.details["resolution"]["kind"] == "DEVICE_REMOVED"
    for credential in db.scalars(select(ConnectorCredential).where(
            ConnectorCredential.connector_id == old.id)):
        assert not credential.active
        assert ensure_utc(credential.revoked_at) == ensure_utc(old.removed_at)
    assert db.get(PublicDeviceStatus, old.id) is None
    # Its undelivered punch is still deliverable: provenance holds, outbox untouched.
    assert _terminal_provenance_verified(event, old)
    assert db.get(OrdsOutbox, outbox.id).status == "PENDING"
    audit = db.scalar(select(AuditEvent).where(AuditEvent.action == "DEVICE_REMOVED_FROM_ADD"))
    assert audit.before["hardware_id"] == OLD_MAC and audit.before["serial"] == SERIAL
    assert audit.after["hardware_id"] == old.hardware_id and audit.after["serial"] == SERIAL
    assert audit.after["cleared_quarantine_connector_ids"] == [new.id]
    assert audit.request_id == "remove-key-0001"

    # Lists: hidden by default, shown on request, and in Fleet > Removed.
    listed = {row["connector_id"] for row in client.get("/api/v1/devices").json()["rows"]}
    assert listed == {new.connector_id}
    rows = client.get("/api/v1/devices", params={"include_removed": True}).json()["rows"]
    assert {row["connector_id"]: row["removed"] for row in rows} == {
        old.connector_id: True, new.connector_id: False}
    [removed] = client.get("/api/v1/removed-devices").json()["rows"]
    assert removed["connector_id"] == old.connector_id
    assert removed["terminal_serial"] == SERIAL and removed["removed_reason"] == REASON
    detail = client.get(f"/api/v1/devices/{old.connector_id}").json()
    assert detail["removed_at"] and detail["original_hardware_id"] == OLD_MAC
    # Open alert queues leave it out; its history stays in Fixed.
    open_rows = client.get("/api/v1/alerts", params={"queue": "NEEDS_ACTION"}).json()["rows"]
    assert all(row["device"]["connector_id"] != old.connector_id for row in open_rows)
    fixed = client.get("/api/v1/alerts", params={"queue": "RESOLVED"}).json()["rows"]
    assert any(row["device"]["connector_id"] == old.connector_id for row in fixed)
    assert {row["device"]["removed"] for row in fixed if row["device"]["connector_id"] == old.connector_id} == {True}


def test_confirmation_reason_and_idempotent_repeat(db):
    old, _new, _token = swat_swap(db)
    client, headers = admin_client(db)
    url = f"/api/v1/devices/{old.connector_id}/remove"

    assert client.post(url, json=remove_body(old)).status_code == 403  # no CSRF header
    wrong = client.post(url, json=remove_body(old, typed_confirmation="LF-ZONE-SWAT-02"),
                        headers=headers)
    assert wrong.status_code == 409 and wrong.json()["detail"]["code"] == "CONFIRMATION_MISMATCH"
    short = client.post(url, json=remove_body(old, reason=" no "), headers=headers)
    assert short.status_code == 422 and short.json()["detail"]["code"] == "REASON_REQUIRED"
    db.expire_all()
    assert old.active and old.removed_at is None

    # Trimmed, any case.
    first = client.post(url, json=remove_body(old, typed_confirmation="  lf-zone-swat-01 "),
                        headers=headers)
    assert first.status_code == 200
    again = client.post(url, json=remove_body(old, typed_confirmation="  lf-zone-swat-01 "),
                        headers=headers)
    assert again.status_code == 200
    assert again.json()["replayed"] is True
    assert {**again.json(), "replayed": False} == first.json()
    other = client.post(url, json=remove_body(old, idempotency_key="remove-key-0002"),
                        headers=headers)
    assert other.status_code == 409 and other.json()["detail"]["code"] == "ALREADY_REMOVED"
    assert len(db.scalars(select(AuditEvent).where(
        AuditEvent.action == "DEVICE_REMOVED_FROM_ADD")).all()) == 1


def test_same_mac_onboards_as_a_new_device_and_restore_refuses_mac_reused(db):
    old, _token = board(db, OLD_MAC)
    client, headers = admin_client(db)
    assert client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old),
                       headers=headers).status_code == 200
    # The technician reuses the same zone and device number for the replacement.
    assert ensure_assignment_available(db, hardware_mac=NEW_MAC, zone_id="ZONE-SWAT", device_id="1") is None
    # The same board, re-flashed, comes back as a NEW connector.
    again, _new_token = board(db, OLD_MAC)
    assert again.id != old.id and again.hardware_id == OLD_MAC
    preview = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert preview["restorable"] is False
    assert "MAC_REUSED" in {row["code"] for row in preview["warnings"]}
    refused = client.post(f"/api/v1/devices/{old.connector_id}/restore",
                          json={"idempotency_key": "restore-key-01"}, headers=headers)
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "MAC_REUSED"


def test_restore_gives_back_the_mac_and_the_token_it_held(db):
    old, token = board(db, OLD_MAC)
    rotated_out = ConnectorCredential(connector_id=old.id, token_hash="f" * 64, token_last4="ffff",
                                      active=False, revoked_at=utc_now() - timedelta(days=3))
    db.add(rotated_out)
    db.commit()
    client, headers = admin_client(db)
    assert client.post(f"/api/v1/devices/{old.connector_id}/restore",
                       json={"idempotency_key": "restore-key-01"},
                       headers=headers).json()["detail"]["code"] == "NOT_REMOVED"
    assert client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old),
                       headers=headers).status_code == 200
    with pytest.raises(ValueError):
        authenticate_websocket_token(db, old.connector_id, token)

    restored = client.post(f"/api/v1/devices/{old.connector_id}/restore",
                           json={"idempotency_key": "restore-key-02"}, headers=headers)
    assert restored.status_code == 200, restored.text
    assert restored.json()["restored_credentials"] == 1
    db.expire_all()
    assert old.active and old.removed_at is None and old.hardware_id == OLD_MAC
    assert old.lifecycle_state == "OFFLINE"
    assert authenticate_websocket_token(db, old.connector_id, token).id == old.id
    assert not db.get(ConnectorCredential, rotated_out.id).active  # only its own tokens
    assert db.scalar(select(AuditEvent).where(AuditEvent.action == "DEVICE_RESTORED_TO_ADD")) is not None
    repeat = client.post(f"/api/v1/devices/{old.connector_id}/restore",
                         json={"idempotency_key": "restore-key-02"}, headers=headers)
    assert repeat.status_code == 200 and repeat.json()["replayed"] is True


def test_restoring_onto_a_shared_terminal_quarantines_both_again(db):
    old, new, _token = swat_swap(db)
    client, headers = admin_client(db)
    client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old), headers=headers)
    db.expire_all()
    assert new.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL"
    preview = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert "RESTORE_QUARANTINES" in {row["code"] for row in preview["warnings"]}
    response = client.post(f"/api/v1/devices/{old.connector_id}/restore",
                           json={"idempotency_key": "restore-key-03"}, headers=headers)
    assert response.status_code == 200 and response.json()["duplicate_serial_quarantine"] is True
    db.expire_all()
    assert new.lifecycle_state == old.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"


def test_removal_cancels_everything_running_for_the_board(db):
    old, _token = board(db, OLD_MAC)
    zkt = old.zkt_device
    command = DeviceCommand(
        command_id=str(uuid4()), connector_id=old.id, command_type="ESP_REBOOT",
        payload_encrypted="", expected_state_encrypted="", desired_state_encrypted="",
        idempotency_key="cmd-1", status="QUEUED", actor="tester")
    # A lease that never reached the board; granted leases are kept (test_device_removal_final).
    lease = TemporaryAdminLease(lease_id=str(uuid4()), zkt_device_id=zkt.id, device_user_id=1,
                                state="REQUESTED")
    job = ReconciliationJob(connector_id=old.id, zkt_device_id=zkt.id, actor="tester", reason="r",
                            idempotency_key="rec-1", request_digest="0" * 64, status="QUEUED")
    deletion = UserDeletionJob(connector_id=old.id, zkt_device_id=zkt.id, actor="tester", reason="r",
                               idempotency_key="del-1", request_digest="0" * 64, status="QUEUED",
                               requested_count=1, expires_at=utc_now() + timedelta(hours=1))
    release = FirmwareRelease(release_id="r1", version="2.6.99", git_sha="a" * 40, image_sha256="b" * 64,
                              image_size=1, signing_key_id="k", partition_layout="p", storage_name="s",
                              manifest={}, manifest_signature="sig")
    db.add_all([command, lease, job, deletion, release])
    db.flush()
    db.add(UserDeletionItem(job_id=deletion.id, device_user_id=1, user_key=str(uuid4()), uid="1",
                            user_id="1", display_name_encrypted="", expected_row_version=1))
    campaign = FirmwareCampaign(campaign_id="c1", release_id=release.id, zone_id="ZONE-SWAT", actor="t",
                                idempotency_key="camp-1", reason="r", typed_confirmation="t")
    db.add(campaign)
    db.flush()
    pending = FirmwareDeployment(deployment_id="d1", campaign_id=campaign.id, release_id=release.id,
                                 connector_id=old.id, status="PENDING", target_version="2.6.99")
    booting = FirmwareDeployment(deployment_id="d2", campaign_id=campaign.id, release_id=release.id,
                                 connector_id=old.id, status="BOOTED_PENDING", target_version="2.6.99")
    db.add_all([pending, booting])
    db.commit()
    client, headers = admin_client(db)

    preview = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert preview["will_cancel"] == {"commands": 1, "reconciliations": 1, "user_deletions": 1,
                                      "comm_key_operations": 0, "admin_leases": 1,
                                      "firmware_updates": 2, "repairs": 0,
                                      "force_release_checks": 0}
    response = client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old),
                           headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["cancelled"]["firmware_updates"] == 2
    db.expire_all()
    assert (command.status, command.error_code) == ("EXPIRED", "CONNECTOR_REMOVED")
    assert lease.state == "CANCELLED"
    assert (job.status, job.error_code) == ("CANCELLED", "CONNECTOR_REMOVED")
    assert deletion.status == "CANCELED"
    assert (pending.status, pending.error_code) == ("CANCELLED", "CONNECTOR_REMOVED")
    assert booting.status == "FAILED"
    after = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert set(after["will_cancel"].values()) == {0}


def test_removing_a_main_device_promotes_its_backup(db):
    main, _ = board(db, OLD_MAC)
    backup, _ = board(db, NEW_MAC, name="LF-ZONE-SWAT-01-DUP", device_id="2")
    main.redundancy_role = ROLE_PRIMARY
    backup.redundancy_role, backup.primary_connector_id = ROLE_BACKUP, main.id
    db.commit()
    client, headers = admin_client(db)
    preview = client.get(f"/api/v1/devices/{main.connector_id}/removal-preview").json()
    assert preview["redundancy"]["promote_on_remove"]["connector_id"] == backup.connector_id
    result = client.post(f"/api/v1/devices/{main.connector_id}/remove", json=remove_body(main),
                         headers=headers).json()
    assert result["promoted"]["connector_id"] == backup.connector_id
    db.expire_all()
    assert (backup.redundancy_role, backup.primary_connector_id) == ("STANDALONE", None)
    assert main.redundancy_role == "STANDALONE"


def test_a_removed_boards_open_socket_is_closed_and_its_message_dropped(db, monkeypatch):
    old, _token = board(db, OLD_MAC)
    old.active, old.removed_at = False, utc_now()
    db.commit()

    @contextmanager
    def scope():
        yield db

    monkeypatch.setattr(add_web, "session_scope", scope)

    class FakeStream:
        def __init__(self):
            self.closed: tuple | None = None
            self.sent: list = []

        async def run_in_thread(self, function, *args):
            return function(*args)

        async def send_json(self, message):
            self.sent.append(message)

        async def close(self, code, reason=""):
            self.closed = (code, reason)

    stream = FakeStream()
    envelope = Envelope(message_id="m-1", connector_id=old.connector_id, boot_id="boot-1", seq=5,
                        sent_at=utc_now(), type="heartbeat", payload={})
    keep_going = asyncio.run(add_web.handle_device_envelope(stream, old.id, old.connector_id, envelope))
    assert keep_going is False
    assert stream.closed == (4401, "Removed from ADD")
    assert stream.sent == []
    db.expire_all()
    assert old.last_sequence != 5
    assert db.scalar(select(DeviceAlert).where(DeviceAlert.connector_id == old.id)) is None
    # The plain handler used by HTTP-era callers refuses it the same way.
    other = FakeStream()
    asyncio.run(add_web.handle_envelope(old.id, envelope, other))
    assert other.closed == (4401, "Removed from ADD") and other.sent == []


def test_live_socket_is_closed_with_the_auth_revoked_code():
    closed: list = []

    class Socket:
        async def close(self, code, reason):
            closed.append((code, reason))

    add_web.connector_hub._connections["c-removed"] = Socket()
    try:
        assert asyncio.run(device_removal.close_live_session("c-removed")) is True
    finally:
        add_web.connector_hub._connections.pop("c-removed", None)
    assert closed == [(4401, "Removed from ADD")]
    assert asyncio.run(device_removal.close_live_session("c-unknown")) is False


def test_open_alert_of_a_removed_board_never_shows_in_the_queue(db):
    old, _token = board(db, OLD_MAC)
    open_alert(db, old, "ESP_OFFLINE")
    old.active, old.removed_at = False, utc_now()
    db.commit()
    client, _headers = admin_client(db)
    body = client.get("/api/v1/alerts").json()
    assert body["rows"] == [] and body["totals"]["open"] == 0


# ------------------------------------------------------- approved punches still go


def _remove_in(sessions, connector_id: str, key: str = "remove-approved-01") -> None:
    with sessions() as session:
        connector = session.scalar(select(Connector).where(Connector.connector_id == connector_id))
        device_removal.remove(session, connector, typed_confirmation=connector.display_name,
                              reason=REASON, actor="tester", idempotency_key=key)
        session.commit()
        assert connector.hardware_id.startswith("removed:")


def test_direct_ords_approved_punch_of_a_removed_board_is_still_sent(store):
    from test_attendance_direct_ords import request as direct_request, source_ready
    from zk_add import attendance_direct_ords as direct
    from zk_add import attendance_force_delivery as delivery
    from zk_add import worker
    from zk_add.models import AttendanceEvent

    sessions, connector_id, _uid = store
    event_id = source_ready(sessions)
    with sessions() as session:
        direct.create(session, actor="operator", request=direct_request(event_id))
        session.commit()
    with sessions() as session:
        direct.advance_once(session)
        session.commit()
        assert session.get(AttendanceEvent, event_id).ords_status == "PENDING"
    _remove_in(sessions, connector_id)

    _normal, forced = delivery.split_claims(worker.claim_ords_batch(1))
    assert len(forced) == 1
    with sessions() as session:
        outbox = session.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event_id))
        assert outbox.status == "IN_FLIGHT"
        assert session.get(AttendanceEvent, event_id).ords_status != "BLOCKED_IDENTITY"


def test_force_released_punch_of_a_removed_board_is_still_sent(store):
    from test_attendance_force_release import approve, checked, tick
    from zk_add import attendance_force_delivery as delivery
    from zk_add.models import AttendanceEvent
    from zk_add.worker import claim_ords_batch

    sessions, connector_id, _uid = store
    approve(store, checked(store))
    tick(sessions)  # the approved punch gets its decision and outbox row
    with sessions() as session:
        assert session.scalar(select(OrdsOutbox)).status == "PENDING"
    _remove_in(sessions, connector_id)

    claims = claim_ords_batch(1)
    _ordinary, forced = delivery.split_claims(claims)
    assert len(forced) == 1
    with sessions() as session:
        assert session.scalar(select(OrdsOutbox)).status == "IN_FLIGHT"
        assert session.scalar(select(AttendanceEvent)).ords_status != "BLOCKED_IDENTITY"


def test_removal_stops_an_unapproved_force_release_check(store):
    from test_attendance_force_release import checked
    from zk_add.models import AttendanceForceReleaseTask, AttendanceRecoveryItem

    sessions, connector_id, _uid = store
    checked(store)
    with sessions() as session:
        connector = session.scalar(select(Connector).where(Connector.connector_id == connector_id))
        preview = device_removal.preview(session, connector)
        assert preview["will_cancel"]["force_release_checks"] == 1
        assert "force release check" in next(
            row["message"] for row in preview["warnings"] if row["code"] == "WORK_CANCELLED")
    _remove_in(sessions, connector_id, key="remove-check-0001")
    with sessions() as session:
        item = session.scalar(select(AttendanceRecoveryItem))
        assert (item.status, item.error_code) == ("STOPPED", "STOPPED")
        for task in session.scalars(select(AttendanceForceReleaseTask)):
            assert task.status in {"DONE", "UNAVAILABLE"}


def test_a_repeat_that_waited_on_the_lock_answers_the_original_result(db):
    old, _token = board(db, OLD_MAC)
    first = device_removal.remove(db, old, typed_confirmation=old.display_name, reason=REASON,
                                  actor="tester", idempotency_key="twin-key-0001")
    db.commit()
    # The twin passed the early replay check before the first committed, then
    # got the lock: it must answer the first result, not ALREADY_REMOVED.
    twin = device_removal._remove_locked(db, old, reason=REASON, actor="tester",
                                         idempotency_key="twin-key-0001", ip_address=None)
    assert twin == {**first, "replayed": True}
    restored = device_removal.restore(db, old, reason=None, actor="tester",
                                      idempotency_key="twin-key-0002")
    db.commit()
    twin = device_removal._restore_locked(db, old, reason=None, actor="tester",
                                          idempotency_key="twin-key-0002", ip_address=None)
    assert twin == {**restored, "replayed": True}


def test_the_lock_covers_every_other_claimant_of_the_serial(db):
    old, new, _token = swat_swap(db)
    other, _ = board(db, "e0:72:a1:00:00:99", serial="OTHER-SERIAL", device_id="3")
    locked = {row.id for row in device_removal._lock_group(db, old)}
    assert locked == {old.id, new.id}
    assert other.id not in locked


@pytest.mark.parametrize("sqlstate", ["55P03", "57014", "40P01"])
def test_any_lock_wait_during_removal_answers_device_busy(db, sqlstate):
    from sqlalchemy.exc import OperationalError

    class Orig(Exception):
        pass

    orig = Orig("lock")
    orig.sqlstate = sqlstate
    with pytest.raises(device_removal.RemovalError) as busy:
        with device_removal._busy_guard(db):
            raise OperationalError("UPDATE add_connectors", {}, orig)
    assert (busy.value.status_code, busy.value.code) == (409, "DEVICE_BUSY")


def test_fleet_counts_leave_removed_boards_out(db):
    from zk_add.service import fleet_counts

    old, _new, _token = swat_swap(db)
    before = fleet_counts(db)
    device_removal.remove(db, old, typed_confirmation=old.display_name, reason=REASON,
                          actor="tester", idempotency_key="fleet-key-0001")
    db.commit()
    after = fleet_counts(db)
    assert after["total"] == before["total"] - 1
    assert "removed" not in after


# ------------------------------------------------------------------ PostgreSQL


@pytest.fixture()
def postgres(monkeypatch):
    url = os.environ.get("ADD_SAFE_REPAIR_TEST_DATABASE_URL")
    if not url and os.environ.get("CI"):
        url = os.environ.get("ADD_DATABASE_URL")
    if not url or not url.startswith("postgresql"):
        pytest.skip("Set ADD_SAFE_REPAIR_TEST_DATABASE_URL for PostgreSQL qualification")
    schema = "device_removal_test_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(url, connect_args={
        "options": f"-csearch_path={schema} -clock_timeout=1000 -cstatement_timeout=30000"})
    try:
        metadata = MetaData()
        for table in Base.metadata.tables.values():
            table.to_metadata(metadata)
        metadata.create_all(engine)
        yield sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


def test_postgres_remove_restore_and_busy_device(postgres, db):  # noqa: F811 - db sets the test keys
    sessions = postgres
    with sessions() as session:
        old, token = board(session, OLD_MAC)
        connector_pk = old.id
    with sessions() as holder, sessions() as session:
        # A device message holds the connector row: removal answers 409 DEVICE_BUSY.
        holder.execute(select(Connector).where(Connector.id == connector_pk).with_for_update())
        connector = session.get(Connector, connector_pk)
        with pytest.raises(device_removal.RemovalError) as busy:
            device_removal.remove(session, connector, typed_confirmation=connector.display_name,
                                  reason=REASON, actor="tester", idempotency_key="pg-remove-1")
        assert busy.value.code == "DEVICE_BUSY"
        holder.rollback()
    with sessions() as session:
        connector = session.get(Connector, connector_pk)
        device_removal.remove(session, connector, typed_confirmation=connector.display_name,
                              reason=REASON, actor="tester", idempotency_key="pg-remove-2")
        session.commit()
    with sessions() as session:
        connector = session.get(Connector, connector_pk)
        assert connector.hardware_id == f"removed:{connector_pk}:{OLD_MAC}"
        result = device_removal.restore(session, connector, reason=None, actor="tester",
                                        idempotency_key="pg-restore-1")
        session.commit()
        assert result["restored_credentials"] == 1
    with sessions() as session:
        assert authenticate_websocket_token(session, old.connector_id, token).id == connector_pk
        # A repeat of the removal key returns the original answer, even after restore.
        connector = session.get(Connector, connector_pk)
        replay = device_removal.remove(session, connector, typed_confirmation="", reason="",
                                       actor="tester", idempotency_key="pg-remove-2")
        assert replay["replayed"] is True and replay["original_hardware_id"] == OLD_MAC
