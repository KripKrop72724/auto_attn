"""Status page: a device that is not in use yet says so, not "Online" or "No internet"."""
from __future__ import annotations

from datetime import timedelta

from test_add_backend import connector_fixture, db as db  # noqa: F401
from zk_add import public_status
from zk_add.hikvision_delivery import HikvisionPolicy
from zk_add.public_status import OFFLINE, ONLINE, StatusTracker
from zk_add.time_utils import utc_now

STARTED = utc_now() - timedelta(hours=1)


def _hikvision(db, now, *, enabled=None):
    connector = connector_fixture(db)
    connector.display_name = connector.zone_id = "ZONE-MIRPUR-01"
    connector.firmware_family = "hikvision"
    connector.connected = True
    connector.zkt_device.connection_state = "ONLINE"
    connector.zkt_device.online = True
    if enabled is not None:
        db.add(HikvisionPolicy(connector_id=connector.id, enabled=enabled, terminal_serial="SERIAL-0001",
                               source_epoch="epoch-1", profile_id="profile-1"))
    _seen(db, connector, now)
    return connector


def _seen(db, connector, now):
    connector.last_seen_at = connector.zkt_device.last_seen_at = now
    db.commit()


def _row(db, tracker, now):
    return tracker.refresh_in(db, now)["devices"][0]


def test_a_connected_hikvision_machine_is_offline_until_its_attendance_is_switched_on(db):
    now = utc_now()
    connector = _hikvision(db, now)  # no policy at all, as after the first set-up
    tracker = StatusTracker(STARTED)
    row = _row(db, tracker, now)
    assert (row["status"], row["reason_code"], row["reason"], row["reason_detail"]) == (
        OFFLINE, "attendance_off", "Attendance not switched on yet",
        "The machine is connected, but its attendance is not taken in yet.")
    assert public_status.status_for(connector)["reason_code"] == "attendance_off"

    db.add(HikvisionPolicy(connector_id=connector.id, enabled=True, terminal_serial="SERIAL-0001",
                           source_epoch="epoch-1", profile_id="profile-1"))
    for seconds in (10, 95):
        _seen(db, connector, now + timedelta(seconds=seconds))
        row = _row(db, tracker, now + timedelta(seconds=seconds))
    assert (row["status"], row["reason"]) == (ONLINE, None)


def test_a_switched_off_policy_counts_as_not_switched_on(db):
    now = utc_now()
    _hikvision(db, now, enabled=False)
    assert _row(db, StatusTracker(STARTED), now)["reason_code"] == "attendance_off"


def test_a_silent_machine_that_is_not_switched_on_still_says_no_internet(db):
    now = utc_now()
    connector = _hikvision(db, now - timedelta(hours=2), enabled=False)
    connector.connected = False
    db.commit()
    assert _row(db, StatusTracker(STARTED), now)["reason_code"] == "no_internet"


def test_a_zkt_machine_needs_no_switch(db):
    now = utc_now()
    connector = _hikvision(db, now)
    connector.firmware_family = "zkt"
    db.commit()
    assert _row(db, StatusTracker(STARTED), now)["status"] == ONLINE


def test_a_device_that_never_connected_is_not_set_up_yet(db):
    connector = connector_fixture(db)
    connector.last_seen_at = None
    db.commit()
    now = utc_now()
    row = _row(db, StatusTracker(STARTED), now)
    assert (row["status"], row["reason_code"], row["reason"]) == (OFFLINE, "not_set_up", "Not set up yet")
    connector.last_seen_at = now - timedelta(hours=2)
    db.commit()
    assert _row(db, StatusTracker(STARTED), now)["reason_code"] == "no_internet"
