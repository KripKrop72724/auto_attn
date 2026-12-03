"""Final-review regressions for Remove from ADD / Restore (integrity-4, security-1,
integrity-5, classic-integration-1)."""
from __future__ import annotations

import secrets
from datetime import timedelta
from uuid import uuid4

from sqlalchemy import select

from test_add_backend import SERIAL, db as db  # noqa: F401
from test_device_health import admin_client, heartbeat, open_alert
from test_device_removal import NEW_MAC, OLD_MAC, board, remove_body, swat_swap
from zk_add.models import (
    AttendanceEvent,
    DeviceAlert,
    DeviceCommand,
    DeviceUser,
    TemporaryAdminLease,
)
from zk_add.redundancy import ROLE_BACKUP, ROLE_PRIMARY
from zk_add.service import queue_due_revokes
from zk_add.time_utils import ensure_utc, utc_now


def _user(db, connector, *, uid="7", user_id="1001") -> DeviceUser:
    row = DeviceUser(zkt_device_id=connector.zkt_device.id, uid=uid, user_id=user_id,
                     display_name="Enrolling clerk", privilege=14, lifecycle_state="ACTIVE")
    db.add(row)
    db.flush()
    return row


def _lease(db, connector, user, *, state, expires_at=None, grant_command_id=None) -> TemporaryAdminLease:
    row = TemporaryAdminLease(lease_id=str(uuid4()), zkt_device_id=connector.zkt_device.id,
                              device_user_id=user.id, state=state, expires_at=expires_at,
                              grant_command_id=grant_command_id)
    db.add(row)
    db.commit()
    return row


def _grant_command(db, connector, *, status, dispatched=False) -> DeviceCommand:
    row = DeviceCommand(
        command_id=str(uuid4()), connector_id=connector.id, command_type="GRANT_TEMP_ADMIN",
        payload_encrypted="", expected_state_encrypted="", desired_state_encrypted="",
        idempotency_key=f"grant-{uuid4().hex[:8]}", status=status, actor="tester",
        dispatched_at=utc_now() if dispatched else None, attempt_count=1 if dispatched else 0)
    db.add(row)
    db.flush()
    return row


def _codes(preview: dict) -> dict[str, str]:
    return {row["code"]: row["message"] for row in preview["warnings"]}


# ------------------------------------------------------------ integrity-4


def test_active_admin_lease_is_handed_to_the_promoted_backup_and_revoked_there(db):
    main, _ = board(db, OLD_MAC)
    backup, _ = board(db, NEW_MAC, name="LF-ZONE-SWAT-01-DUP", device_id="2")
    main.redundancy_role = ROLE_PRIMARY
    backup.redundancy_role, backup.primary_connector_id = ROLE_BACKUP, main.id
    main_user, backup_user = _user(db, main), _user(db, backup)
    lease = _lease(db, main, main_user, state="ACTIVE", expires_at=utc_now() + timedelta(minutes=5))
    client, headers = admin_client(db)

    preview = client.get(f"/api/v1/devices/{main.connector_id}/removal-preview").json()
    assert preview["will_cancel"]["admin_leases"] == 0
    kept = _codes(preview)["ADMIN_ACCESS_KEPT"]
    assert "user ID 1001" in kept and "revoke it through" in kept
    assert "administrator" not in _codes(preview).get("WORK_CANCELLED", "")

    response = client.post(f"/api/v1/devices/{main.connector_id}/remove", json=remove_body(main),
                           headers=headers)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["promoted"]["connector_id"] == backup.connector_id
    assert result["admin_leases_handed_over"] == 1 and result["admin_leases_left_open"] == 0
    assert result["admin_leases_revoked_by"]["connector_id"] == backup.connector_id
    assert result["cancelled"]["admin_leases"] == 0
    db.expire_all()
    assert lease.state == "ACTIVE"
    assert lease.zkt_device_id == backup.zkt_device.id
    assert lease.device_user_id == backup_user.id
    assert "CONNECTOR_REMOVED" in lease.last_error

    # The lease watchdog revokes it through the board that is still in service.
    lease.expires_at = utc_now() - timedelta(seconds=1)
    db.commit()
    [command] = queue_due_revokes(db)
    assert (command.command_type, command.connector_id) == ("REVOKE_TEMP_ADMIN", backup.id)
    db.commit()
    db.expire_all()
    assert lease.state == "REVOKING" and lease.revoke_command_id == command.id


def test_dispatched_grant_moves_to_the_replacement_board_and_is_due_at_once(db):
    old, new, _token = swat_swap(db)
    grant = _grant_command(db, old, status="DISPATCHED", dispatched=True)
    lease = _lease(db, old, _user(db, old), state="GRANTING", grant_command_id=grant.id)
    client, headers = admin_client(db)
    response = client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old),
                           headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["admin_leases_handed_over"] == 1
    db.expire_all()
    assert (grant.status, grant.error_code) == ("EXPIRED", "CONNECTOR_REMOVED")
    # Not FAILED/CANCELLED: the grant may have been applied, so it must be revoked.
    assert lease.state == "ACTIVE" and lease.zkt_device_id == new.zkt_device.id
    assert ensure_utc(lease.expires_at) <= utc_now()
    [command] = queue_due_revokes(db)
    assert (command.command_type, command.connector_id) == ("REVOKE_TEMP_ADMIN", new.id)


def test_overdue_lease_without_another_board_stays_open_with_its_alert(db):
    old, _ = board(db, OLD_MAC)
    lease = _lease(db, old, _user(db, old), state="OVERDUE",
                   expires_at=utc_now() - timedelta(minutes=1))
    alert = open_alert(db, old, "ADMIN_REVOKE_OVERDUE", severity="CRITICAL",
                       details={"lease_id": lease.lease_id})
    open_alert(db, old, "ESP_OFFLINE")
    client, headers = admin_client(db)
    preview = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert "Remove the administrator right at the terminal" in _codes(preview)["ADMIN_ACCESS_KEPT"]

    result = client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old),
                         headers=headers).json()
    assert result["admin_leases_left_open"] == 1 and result["admin_leases_revoked_by"] is None
    db.expire_all()
    assert lease.state == "OVERDUE" and lease.zkt_device_id == old.zkt_device.id
    assert "CONNECTOR_REMOVED" in lease.last_error
    assert alert.state == "OPEN"
    assert db.scalar(select(DeviceAlert).where(
        DeviceAlert.connector_id == old.id, DeviceAlert.code == "ESP_OFFLINE")).state == "RESOLVED"
    after = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert "Restoring this board lets ADD revoke it" in _codes(after)["ADMIN_ACCESS_KEPT"]


def test_a_grant_that_never_reached_the_board_is_cancelled(db):
    old, _ = board(db, OLD_MAC)
    grant = _grant_command(db, old, status="QUEUED")
    lease = _lease(db, old, _user(db, old), state="GRANTING", grant_command_id=grant.id)
    client, headers = admin_client(db)
    preview = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert preview["will_cancel"]["admin_leases"] == 1
    assert "ADMIN_ACCESS_KEPT" not in _codes(preview)
    assert "1 unsent temporary administrator access request" in _codes(preview)["WORK_CANCELLED"]
    result = client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old),
                         headers=headers).json()
    assert result["cancelled"]["admin_leases"] == 1 and result["admin_leases_handed_over"] == 0
    db.expire_all()
    assert lease.state == "CANCELLED"


# ------------------------------------------------- security-1 / integrity-5


def _linked_dup_pair(db):
    main, _ = board(db, OLD_MAC)
    backup, _ = board(db, NEW_MAC, name="LF-ZONE-SWAT-01-DUP", device_id="2")
    for connector in (main, backup):
        connector.connected, connector.lifecycle_state = True, "ONLINE"
    heartbeat(db, main, 1)
    heartbeat(db, backup, 1)
    db.commit()
    assert (backup.redundancy_role, backup.primary_connector_id) == (ROLE_BACKUP, main.id)
    assert main.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL"
    return main, backup


def test_restoring_a_dup_backup_relinks_it_instead_of_quarantining_its_main(db):
    main, backup = _linked_dup_pair(db)
    client, headers = admin_client(db)
    response = client.post(f"/api/v1/devices/{backup.connector_id}/remove", json=remove_body(backup),
                           headers=headers)
    assert response.status_code == 200, response.text
    db.expire_all()
    backup.zkt_device.online = False  # unplugged: no heartbeat of its own will fix anything
    backup.connected = False
    db.commit()

    preview = client.get(f"/api/v1/devices/{backup.connector_id}/removal-preview").json()
    assert "RESTORE_QUARANTINES" not in _codes(preview)
    response = client.post(f"/api/v1/devices/{backup.connector_id}/restore",
                           json={"idempotency_key": "restore-dup-01"}, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["duplicate_serial_quarantine"] is False
    db.expire_all()
    assert (backup.redundancy_role, backup.primary_connector_id) == (ROLE_BACKUP, main.id)
    assert main.redundancy_role == ROLE_PRIMARY
    assert main.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL"
    assert main.zkt_device.certification_state != "QUARANTINED"
    heartbeat(db, main, 2)
    db.commit()
    assert main.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL"
    assert db.scalar(select(DeviceAlert).where(
        DeviceAlert.connector_id == main.id, DeviceAlert.code == "QUARANTINED_DUPLICATE_SERIAL",
        DeviceAlert.state == "OPEN")) is None


def test_restoring_an_unrelated_board_on_a_shared_terminal_still_warns(db):
    old, _new, _token = swat_swap(db)
    client, headers = admin_client(db)
    client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old), headers=headers)
    preview = client.get(f"/api/v1/devices/{old.connector_id}/removal-preview").json()
    assert "RESTORE_QUARANTINES" in _codes(preview)


# ------------------------------------------------- classic-integration-1


def test_replacement_boards_place_filter_keeps_the_removed_boards_punches(db):
    old, new, _token = swat_swap(db)
    for owner, user_id in ((old, "1001"), (new, "1002")):
        db.add(AttendanceEvent(
            event_uid=secrets.token_hex(32), connector_id=owner.id, zkt_device_id=owner.zkt_device.id,
            device_serial=SERIAL, user_id=user_id, device_event_time=utc_now() - timedelta(hours=1),
            captured_at=utc_now(), source="LIVE", punch="0"))
    db.commit()
    client, headers = admin_client(db)
    response = client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old),
                           headers=headers)
    assert response.status_code == 200, response.text

    rows = client.get("/api/v1/attendance", params={"device_id": new.connector_id}).json()["rows"]
    assert sorted(row["user_id"] for row in rows) == ["1001", "1002"]
    since = (utc_now() - timedelta(days=1)).isoformat()
    summary = client.get("/api/v1/attendance/summary",
                         params={"from_time": since, "device_id": new.connector_id})
    assert summary.status_code == 200, summary.text
    assert summary.json()["totals"]["received"] == 2
