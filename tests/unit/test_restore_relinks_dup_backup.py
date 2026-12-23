"""Restoring a main device takes its -DUP backup back at once."""
from __future__ import annotations

import pytest

from test_add_backend import db as db  # noqa: F401
from test_device_health import admin_client, heartbeat
from test_device_removal import remove_body, swat_swap
from test_device_removal_final import _linked_dup_pair
from zk_add.redundancy import ROLE_BACKUP, ROLE_PRIMARY


@pytest.mark.parametrize("backup_silent", [False, True])
def test_restoring_a_main_device_takes_its_dup_backup_back(db, backup_silent):
    main, backup = _linked_dup_pair(db)
    client, headers = admin_client(db)
    response = client.post(f"/api/v1/devices/{main.connector_id}/remove", json=remove_body(main),
                           headers=headers)
    assert response.status_code == 200, response.text
    db.expire_all()
    if backup_silent:
        backup.connected, backup.zkt_device.online, backup.lifecycle_state = False, False, "OFFLINE"
        db.commit()
    response = client.post(f"/api/v1/devices/{main.connector_id}/restore",
                           json={"idempotency_key": "restore-main-01"}, headers=headers)
    assert response.status_code == 200, response.text
    assert response.json()["duplicate_serial_quarantine"] is False
    db.expire_all()
    assert (backup.redundancy_role, backup.primary_connector_id) == (ROLE_BACKUP, main.id)
    assert main.redundancy_role == ROLE_PRIMARY
    heartbeat(db, main, 2)
    db.commit()
    assert "QUARANTINED_DUPLICATE_SERIAL" not in (main.lifecycle_state, backup.lifecycle_state)


def test_restore_says_blocked_also_when_the_other_board_is_silent(db):
    old, new, _token = swat_swap(db)
    client, headers = admin_client(db)
    client.post(f"/api/v1/devices/{old.connector_id}/remove", json=remove_body(old), headers=headers)
    db.expire_all()
    new.connected, new.zkt_device.online, new.lifecycle_state = False, False, "OFFLINE"
    db.commit()
    response = client.post(f"/api/v1/devices/{old.connector_id}/restore",
                           json={"idempotency_key": "restore-old-01"}, headers=headers)
    assert response.status_code == 200, response.text
    db.expire_all()
    heartbeat(db, old, 2)  # the restored board reports: both are blocked from here on
    db.commit()
    assert old.lifecycle_state == new.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
    assert response.json()["duplicate_serial_quarantine"] is True
