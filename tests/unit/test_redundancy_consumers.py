"""How the rest of ADD treats -DUP backup ESPs and boards removed from ADD.

A backup reads its main device's terminal; on the legacy ZKT path both boards
compute the same event UID for a punch and the first arrival owns it. So a
place is one row on /status, one friendly name with " · Backup", one set of
people, one reconciliation (run on the main device), and its attendance
filter covers both boards. A removed board leaves every live list but keeps
its history.
"""
from __future__ import annotations

import base64
import hashlib
import os
import secrets
from datetime import timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import MetaData, create_engine, select, text
from sqlalchemy.orm import Session

from test_add_backend import connector_fixture, db as db  # noqa: F401
from test_device_health import admin_client
from zk_add import (
    attendance_force_release as force,
    attendance_safe_repair as safe_repair,
    dashboard_cache,
    device_names,
    people_read,
    public_status,
    web,
)
from zk_add.attendance_force_schemas import ForceCheckRequest
from zk_add.attendance_repair import _terminal_eligibility
from zk_add.db import Base
from zk_add.hil_scope import HilTarget, target_matches
from zk_add.hikvision_reconciliation import preflight as hikvision_preflight
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseTask,
    AttendanceSafeRepairTask,
    Connector,
    PublicDeviceStatus,
    ZKTDevice,
)
from zk_add.ota import FirmwareCampaign, FirmwareDeployment, FirmwareRelease, zone_queue_head
from zk_add.public_status import OFFLINE, ONLINE, StatusTracker
from zk_add.reconciliation import (
    BACKUP_READ_ONLY,
    _bound_source_attendance,
    _owner_still_bound,
    create_reconciliation_job,
    preflight_reconciliation,
)
from zk_add.redundancy import ROLE_BACKUP, ROLE_PRIMARY
from zk_add.rejection import EvidenceRejected
from zk_add.schemas import AttendanceEventIn, UserSnapshotRequest, UserSnapshotRow
from zk_add.service import replace_user_snapshot
from zk_add.settings import settings
from zk_add.time_utils import utc_now

STARTED = utc_now() - timedelta(hours=1)  # the /status restart warmup is long over
SERIAL = "PGB1261300035"


@pytest.fixture(autouse=True)
def _clean():
    device_names.forget_fleet()
    public_status.remember_statuses([])
    dashboard_cache.invalidate()
    yield
    device_names.forget_fleet()
    public_status.remember_statuses([])
    dashboard_cache.invalidate()


def _device(db, code, number, *, online=True, serial=None):
    """An onboarded ZKT board (test_public_status style) named ``code``."""
    connector = connector_fixture(db, hardware_id=f"e0:72:a1:d6:f9:{number:02x}",
                                  expected_serial=serial or f"SERIAL-{number:04d}")
    connector.display_name = connector.zone_id = connector.zone_name = code
    connector.connected = online
    connector.lifecycle_state = "ONLINE" if online else "OFFLINE"
    connector.last_seen_at = utc_now() if online else utc_now() - timedelta(hours=2)
    zkt = connector.zkt_device
    zkt.connection_state = "ONLINE"
    zkt.online = True
    zkt.last_seen_at = connector.last_seen_at
    db.commit()
    return connector


def _link(db, main, *backups):
    main.redundancy_role = ROLE_PRIMARY
    for backup in backups:
        backup.redundancy_role = ROLE_BACKUP
        backup.primary_connector_id = main.id
        backup.redundancy_linked_at = utc_now()
    db.commit()


def _remove(db, connector):
    connector.active = False
    connector.connected = False
    connector.removed_at = utc_now()
    connector.removed_by = "StateHealthAdmin"
    db.commit()


# --- /status and the APEX mirror ----------------------------------------------

def test_status_shows_one_row_per_place_online_through_the_backup(db):
    main = _device(db, "LF-ZONE-SWAT-01", 1, online=False)
    backup = _device(db, "LF-ZONE-SWAT-01-DUP", 2)
    _device(db, "LF-ZONE-BLD9-03", 3)
    _link(db, main, backup)

    snapshot = StatusTracker(STARTED).refresh_in(db, utc_now())

    swat = [device for device in snapshot["devices"] if device["location"] == "Swat"]
    assert len(swat) == 1
    row = swat[0]
    assert (row["code"], row["name"], row["status"]) == ("LF-ZONE-SWAT-01", "Swat", ONLINE)
    assert row["backup"]["status"] == ONLINE and row["backup"]["since"]
    assert row["reason_code"] is None
    assert snapshot["total"] == 2 and snapshot["online"] == 2
    # A place without a backup keeps exactly the old row shape (APEX contract).
    other = next(device for device in snapshot["devices"] if device["location"] == "Building 9")
    assert "backup" not in other
    # Each board's own device row still reads its own answer.
    assert public_status.status_for(main)["status"] == OFFLINE
    assert public_status.status_for(backup)["status"] == ONLINE


def test_status_is_offline_only_when_every_board_of_the_place_is_offline(db):
    main = _device(db, "ZONE-SWAT-01", 1, online=False)
    backup = _device(db, "ZONE-SWAT-01-DUP", 2, online=False)
    _link(db, main, backup)

    row = StatusTracker(STARTED).refresh_in(db, utc_now())["devices"][0]

    assert (row["code"], row["status"], row["reason_code"]) == ("ZONE-SWAT-01", OFFLINE, "no_internet")
    assert row["backup"]["status"] == OFFLINE


def test_failover_to_the_backup_keeps_the_place_online_since(db):
    tracker = StatusTracker(STARTED)
    main = _device(db, "ZONE-SWAT-01", 1)
    backup = _device(db, "ZONE-SWAT-01-DUP", 2)
    _link(db, main, backup)
    start = utc_now()
    first = tracker.refresh_in(db, start)["devices"][0]
    assert first["status"] == ONLINE

    main.connected = False
    db.commit()
    later = start + timedelta(seconds=settings.public_status_offline_grace_seconds + 60)
    tracker.refresh_in(db, start + timedelta(seconds=30))
    for connector in (backup,):
        connector.last_seen_at = later
        connector.zkt_device.last_seen_at = later
    db.commit()
    after = tracker.refresh_in(db, later)["devices"][0]

    assert public_status.status_for(main)["status"] == OFFLINE
    assert (after["status"], after["since"]) == (ONLINE, first["since"])


def test_a_dup_board_without_a_main_device_stands_in_for_the_place(db):
    lone = _device(db, "LF-ZONE-SWAT-01-DUP", 2)
    row = StatusTracker(STARTED).refresh_in(db, utc_now())["devices"][0]
    assert (row["code"], row["name"], row["location"], row["status"]) == (
        "LF-ZONE-SWAT-01", "Swat", "Swat", ONLINE)
    # It is the place's only board, so it is not shown as a backup of nothing.
    assert "backup" not in row
    assert device_names.naming_for(lone)["friendly_name"] == "Swat"


def test_an_unlinked_dup_board_folds_into_its_main_device_by_name(db):
    _device(db, "ZONE-SWAT-01", 1)
    _device(db, "ZONE-SWAT-01-DUP", 2)
    devices = StatusTracker(STARTED).refresh_in(db, utc_now())["devices"]
    assert [device["code"] for device in devices] == ["ZONE-SWAT-01"]
    assert devices[0]["backup"]["status"] == ONLINE


def test_removed_board_leaves_status_and_its_stored_row_is_dropped(db):
    kept = _device(db, "ZONE-LAHORE-01", 1)
    gone = _device(db, "ZONE-LAHORE-02", 2)
    tracker = StatusTracker(STARTED)
    assert len(tracker.refresh_in(db, utc_now())["devices"]) == 2
    db.commit()
    assert db.get(PublicDeviceStatus, gone.id) is not None

    _remove(db, gone)
    snapshot = tracker.refresh_in(db, utc_now())
    db.commit()

    assert [device["code"] for device in snapshot["devices"]] == ["ZONE-LAHORE-01"]
    assert snapshot["devices"][0]["name"] == "Lahore"  # no longer numbered against the removed board
    assert db.get(PublicDeviceStatus, gone.id) is None
    assert db.get(PublicDeviceStatus, kept.id) is not None
    assert public_status.status_for(gone) is None


def test_forget_connector_clears_memory_and_the_next_refresh_drops_the_row(db, monkeypatch):
    device = _device(db, "ZONE-LAHORE-01", 1)
    tracker = StatusTracker(STARTED)
    monkeypatch.setattr(public_status, "tracker", tracker)
    tracker.refresh_in(db, utc_now())
    db.commit()
    tracker._reason[device.id] = "no_internet"

    _remove(db, device)
    public_status.forget_connector(db, device.id)
    db.commit()
    # Memory only: a refresh running at the same moment can still update the row.
    assert public_status._latest.get(device.id) is None
    assert device.id not in tracker._reason
    assert db.get(PublicDeviceStatus, device.id) is not None

    assert tracker.refresh_in(db, utc_now())["devices"] == []
    db.commit()
    assert db.get(PublicDeviceStatus, device.id) is None


# --- Names -------------------------------------------------------------------

def test_backup_names_follow_the_main_device_and_never_renumber_it(db):
    main = _device(db, "LF-ZONE-SWAT-01", 1)
    backup = _device(db, "LF-ZONE-SWAT-01-DUP", 2)
    second = _device(db, "LF-ZONE-SWAT-01-DUP2", 3)
    _link(db, main, backup, second)
    device_names.remember_fleet([main, backup, second])

    assert device_names.naming_for(main)["friendly_name"] == "Swat"
    assert device_names.naming_for(backup)["friendly_name"] == "Swat · Backup"
    assert device_names.naming_for(second)["friendly_name"] == "Swat · Backup 2"
    assert device_names.naming_for(backup)["place"] == "Swat"

    other = _device(db, "LF-ZONE-SWAT-02", 4)
    device_names.remember_fleet([main, backup, second, other])
    assert device_names.naming_for(main)["friendly_name"] == "Swat · Device 1"
    assert device_names.naming_for(backup)["friendly_name"] == "Swat · Device 1 · Backup"


def test_role_wins_over_the_dup_name():
    promoted = SimpleNamespace(id=1, display_name="ZONE-SWAT-01-DUP", zone_name="ZONE-SWAT-01-DUP",
                               zone_id="ZONE-SWAT-01", redundancy_role=ROLE_PRIMARY, is_spare=False)
    demoted = SimpleNamespace(id=2, display_name="ZONE-SWAT-01", zone_name="ZONE-SWAT-01",
                              zone_id="ZONE-SWAT-01", redundancy_role=ROLE_BACKUP, is_spare=False)
    assert device_names.backup_number(promoted) is None
    assert device_names.backup_number(demoted) == 1
    assert device_names.naming_for(promoted)["friendly_name"] == "Swat · Device 1"
    assert device_names.naming_for(demoted)["friendly_name"] == "Swat · Device 1 · Backup"
    assert device_names.numbered_places(["ZONE-SWAT-01", "ZONE-SWAT-01-DUP"]) == {("health", "Swat"): 1}


def test_the_board_left_when_its_main_device_is_removed_is_the_main_device(db):
    main = _device(db, "LF-ZONE-SWAT-01", 1)
    backup = _device(db, "LF-ZONE-SWAT-01-DUP", 2)
    other = _device(db, "LF-ZONE-SWAT-02", 3)
    _link(db, main, backup)
    device_names.remember_fleet([main, backup, other])
    assert device_names.naming_for(backup)["friendly_name"] == "Swat · Device 1 · Backup"

    # Removal hands the place over: the single backup becomes STANDALONE.
    _remove(db, main)
    backup.redundancy_role, backup.primary_connector_id = "STANDALONE", None
    db.commit()
    device_names.remember_fleet([main, backup, other])

    assert device_names.backup_number(backup) is None
    assert device_names.naming_for(backup)["friendly_name"] == "Swat · Device 1"
    assert device_names.naming_for(other)["friendly_name"] == "Swat · Device 2"
    assert not people_read._is_backup(backup)


# --- People ------------------------------------------------------------------

def _people(db, connector, users):
    replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
        snapshot_id=f"{connector.display_name}-people", complete=True, observed_at=utc_now(), users=users))
    db.commit()


def test_people_search_shows_the_main_device_copy_and_ranks_backup_people_last(db):
    main = _device(db, "ZONE-MULTAN-01", 1)
    backup = _device(db, "ZONE-MULTAN-01-DUP", 2)
    _link(db, main, backup)
    _people(db, main, [UserSnapshotRow(uid="1", user_id="1001", name="Zara Khan")])
    _people(db, backup, [UserSnapshotRow(uid="1", user_id="1001", name="Zara Khan"),
                         UserSnapshotRow(uid="2", user_id="1002", name="Zara Ali")])

    rows = people_read.search_people(db, q="Zara", cnic_hash=None)

    assert [(row["connector_id"], row["user_id"]) for row in rows] == [
        (main.connector_id, "1001"), (backup.connector_id, "1002")]
    assert rows[1]["friendly_name"].endswith("· Backup")


def test_people_summary_marks_a_backup_row_with_its_main_device(db):
    main = _device(db, "ZONE-MULTAN-01", 1)
    backup = _device(db, "ZONE-MULTAN-01-DUP", 2)
    other = _device(db, "ZONE-QUETTA-01", 3)
    _link(db, main, backup)
    for connector in (main, backup):
        _people(db, connector, [UserSnapshotRow(uid="1", user_id="1001", name="Zara Khan")])

    rows = {row["connector_id"]: row
            for row in people_read.people_summary(db, web.device_user_identity_integrity)["rows"]}

    assert (rows[main.connector_id]["redundancy_role"], rows[main.connector_id]["primary_connector_id"]) == (
        ROLE_PRIMARY, None)
    assert (rows[backup.connector_id]["redundancy_role"],
            rows[backup.connector_id]["primary_connector_id"]) == (ROLE_BACKUP, main.connector_id)
    assert rows[other.connector_id]["redundancy_role"] == "STANDALONE"
    # The UI drops backup rows: the place's people are counted once.
    assert sum(row["people"] for row in rows.values() if row["primary_connector_id"] is None) == 1


def test_people_skip_removed_boards(db):
    kept = _device(db, "ZONE-MULTAN-01", 1)
    gone = _device(db, "ZONE-MULTAN-02", 2)
    for connector in (kept, gone):
        _people(db, connector, [UserSnapshotRow(uid="1", user_id="1001", name="Zara Khan")])
    _remove(db, gone)

    summary = people_read.people_summary(db, web.device_user_identity_integrity)
    found = people_read.search_people(db, q="Zara", cnic_hash=None)

    assert [row["connector_id"] for row in summary["rows"]] == [kept.connector_id]
    assert [row["connector_id"] for row in found] == [kept.connector_id]


# --- Reconciliation and repair ----------------------------------------------

def test_reconciliation_and_repair_are_refused_on_a_backup(db, monkeypatch):
    monkeypatch.setattr(settings, "reconciliation_enabled", True)
    main = _device(db, "ZONE-SWAT-01", 1, serial=SERIAL)
    backup = _device(db, "ZONE-SWAT-01-DUP", 2, serial=SERIAL)
    _link(db, main, backup)

    blockers = preflight_reconciliation(db, backup)["hard_blockers"]
    assert blockers[0]["code"] == BACKUP_READ_ONLY
    assert "Run this on the main device" in blockers[0]["message"]
    assert BACKUP_READ_ONLY not in {row["code"] for row in preflight_reconciliation(db, main)["hard_blockers"]}
    with pytest.raises(ValueError, match="Run this on the main device"):
        create_reconciliation_job(db, connector=backup, actor="test", idempotency_key="backup-recon")
    assert _terminal_eligibility(db, backup)[0][0]["code"] == BACKUP_READ_ONLY
    assert hikvision_preflight(db, backup)["hard_blockers"][0]["code"] == BACKUP_READ_ONLY

    client, headers = admin_client(db)
    response = client.post(f"/api/v1/devices/{backup.connector_id}/reconciliations/full-history",
                           json={"idempotency_key": "backup-recon-http"}, headers=headers)
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["code"] == BACKUP_READ_ONLY
    assert "Run this on the main device" in detail["message"]


def _engine_params():
    url = os.environ.get("ADD_DATABASE_URL", "")
    return ["sqlite", "postgres"] if url.startswith("postgresql") else ["sqlite"]


@pytest.fixture(params=_engine_params())
def session(request):
    """A bare model session on SQLite and, when ADD_DATABASE_URL is set, on PostgreSQL."""
    if request.param == "sqlite":
        engine = create_engine("sqlite+pysqlite:///:memory:")
        Base.metadata.create_all(engine)
        with Session(engine) as db_session:
            yield db_session
        return
    url = os.environ["ADD_DATABASE_URL"]
    schema = "redundancy_consumers_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
    metadata = MetaData()
    for table in Base.metadata.tables.values():
        table.to_metadata(metadata)
    try:
        metadata.create_all(engine)
        with Session(engine) as db_session:
            yield db_session
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


def board(db, number: int, name: str, serial: str | None = SERIAL, **values) -> Connector:
    connector = Connector(
        connector_id=f"connector-{number}", hardware_id=f"aa:bb:cc:dd:ee:{number:02x}",
        zone_id=values.pop("zone_id", name), zone_name=name, device_id=str(number), display_name=name,
        connected=True, active=True, lifecycle_state="ONLINE", **values)
    connector.zkt_device = ZKTDevice(serial=serial, expected_serial=serial, confirmed_serial=serial,
                                     terminal_binding_state="CONFIRMED", online=True)
    db.add(connector)
    db.flush()
    return connector


PUNCH_TIME = utc_now().replace(microsecond=0) - timedelta(days=1)


def _uid(user_id: str) -> str:
    return hashlib.sha256(f"{PUNCH_TIME.isoformat()}|{SERIAL}|0|{user_id}".encode()).hexdigest()


def _owned(db, owner: Connector, user_id: str) -> AttendanceEvent:
    row = AttendanceEvent(
        event_uid=_uid(user_id), connector_id=owner.id, zkt_device_id=owner.zkt_device.id,
        device_serial=SERIAL, user_id=user_id, device_event_time=PUNCH_TIME, captured_at=PUNCH_TIME,
        source="LIVE", punch="0")
    db.add(row)
    db.flush()
    return row


def _source(user_id: str):
    raw = bytearray(40)
    raw[2:2 + len(user_id)] = user_id.encode()
    return SimpleNamespace(
        raw_record_b64=base64.b64encode(bytes(raw)).decode(),
        event=AttendanceEventIn(terminal_serial=SERIAL, event_uid=_uid(user_id), user_id=user_id,
                                device_event_time=PUNCH_TIME, captured_at=PUNCH_TIME,
                                source="FULL_HISTORY", punch="0"))


def test_a_punch_owned_by_the_backup_counts_as_already_present(session):
    main = board(session, 1, "ZONE-SWAT-01")
    backup = board(session, 2, "ZONE-SWAT-01-DUP")
    main.redundancy_role, backup.redundancy_role, backup.primary_connector_id = (
        ROLE_PRIMARY, ROLE_BACKUP, main.id)
    stranger = board(session, 3, "ZONE-OTHER-01")
    sibling_row = _owned(session, backup, "1001")

    # Tail: the backup's punch is present, not SOURCE_TAIL_FOREIGN_OWNER.
    _events, foreign = _bound_source_attendance(
        session, connector=main, terminal_serial=SERIAL, records=[_source("1001")],
        link_retained_elsewhere=False)
    assert foreign == []
    # Baseline replay: not SOURCE_REPLAY_OWNER_STILL_BOUND; the row stays the backup's.
    _bound_source_attendance(session, connector=main, terminal_serial=SERIAL, records=[_source("1001")])
    assert sibling_row.connector_id == backup.id
    assert not _owner_still_bound(session, [sibling_row], zkt=main.zkt_device, terminal_serial=SERIAL)

    # Another board still reading this terminal is a second reader.
    stranger_row = _owned(session, stranger, "1002")
    _events, foreign = _bound_source_attendance(
        session, connector=main, terminal_serial=SERIAL, records=[_source("1002")],
        link_retained_elsewhere=False)
    assert foreign == [stranger_row]
    with pytest.raises(EvidenceRejected) as error:
        _bound_source_attendance(session, connector=main, terminal_serial=SERIAL, records=[_source("1002")])
    assert error.value.reason_code == "SOURCE_REPLAY_OWNER_STILL_BOUND"

    # Once that board is removed from ADD it is no longer bound.
    stranger.active = False
    stranger.removed_at = utc_now()
    session.flush()
    assert not _owner_still_bound(session, [stranger_row], zkt=main.zkt_device, terminal_serial=SERIAL)
    _events, foreign = _bound_source_attendance(
        session, connector=main, terminal_serial=SERIAL, records=[_source("1002")],
        link_retained_elsewhere=False)
    assert foreign == []


# --- "All devices" scopes ----------------------------------------------------

def test_all_device_checks_skip_removed_boards_and_read_each_terminal_once(session, monkeypatch):
    monkeypatch.setattr(settings, "attendance_safe_repair_preview_enabled", True)
    monkeypatch.setattr(settings, "attendance_force_release_preview_enabled", True)
    main = board(session, 1, "ZONE-SWAT-01")
    backup = board(session, 2, "ZONE-SWAT-01-DUP", redundancy_role=ROLE_BACKUP)
    backup.primary_connector_id = main.id
    gone = board(session, 3, "ZONE-LAHORE-01", serial="OTHER")
    gone.active, gone.removed_at = False, utc_now()
    session.flush()

    job = safe_repair.create_check(session, actor="operator", key="all-safe", connector_ids=[])
    safe_ids = set(session.scalars(select(AttendanceSafeRepairTask.connector_id).where(
        AttendanceSafeRepairTask.job_id == job.id)))
    job = force.create_check(session, actor="operator", request=ForceCheckRequest(
        scope="ALL_PAKISTAN", connector_ids=[], idempotency_key="all-force"))
    force_ids = set(session.scalars(select(AttendanceForceReleaseTask.connector_id).where(
        AttendanceForceReleaseTask.job_id == job.id)))

    # Safe repair reads saved punches only: the backup's own punches (it
    # delivered them first) are checked through the backup.
    assert safe_ids == {main.id, backup.id}
    # Force release re-reads the terminal's users: the main device only.
    assert force_ids == {main.id}
    # A backup chosen on its own can still be checked.
    job = force.create_check(session, actor="operator", request=ForceCheckRequest(
        scope="SELECTED", connector_ids=[backup.connector_id], idempotency_key="backup-force"))
    assert set(session.scalars(select(AttendanceForceReleaseTask.connector_id).where(
        AttendanceForceReleaseTask.job_id == job.id))) == {backup.id}


def test_force_release_binding_keeps_a_removed_board_history():
    terminal = SimpleNamespace(terminal_binding_state="CONFIRMED", serial=SERIAL, confirmed_serial=SERIAL)
    removed = SimpleNamespace(active=False, removed_at=utc_now(), is_spare=False, zkt_device=terminal,
                              hardware_id="removed:7:aa:bb", original_hardware_id="aa:bb:cc:dd:ee:07")
    task = SimpleNamespace(hardware_id="aa:bb:cc:dd:ee:07", terminal_serial=SERIAL)
    assert force._binding(task, removed)
    inactive = SimpleNamespace(**{**vars(removed), "removed_at": None})
    assert not force._binding(task, inactive)


# --- Attendance filter ---------------------------------------------------------

def test_filtering_by_the_main_device_includes_its_backup_punches(db):
    main = _device(db, "ZONE-SWAT-01", 1, serial=SERIAL)
    backup = _device(db, "ZONE-SWAT-01-DUP", 2, serial=SERIAL)
    _link(db, main, backup)
    for owner, user_id in ((main, "1001"), (backup, "1002")):
        db.add(AttendanceEvent(
            event_uid=secrets.token_hex(32), connector_id=owner.id, zkt_device_id=owner.zkt_device.id,
            device_serial=SERIAL, user_id=user_id, device_event_time=utc_now(), captured_at=utc_now(),
            source="LIVE", punch="0"))
    db.commit()
    client, _headers = admin_client(db)

    def users(device):
        response = client.get("/api/v1/attendance", params={"device_id": device.connector_id})
        assert response.status_code == 200, response.text
        return sorted(row["user_id"] for row in response.json()["rows"])

    assert users(main) == ["1001", "1002"]
    assert users(backup) == ["1002"]
    since = (utc_now() - timedelta(days=1)).isoformat()
    response = client.get("/api/v1/attendance/summary",
                          params={"from_time": since, "device_id": main.connector_id})
    assert response.status_code == 200, response.text

    # The backup is removed (and unlinked): its punches stay with the place.
    stranger = _device(db, "ZONE-OTHER-01", 3, serial=SERIAL)  # in service, not linked
    db.add(AttendanceEvent(
        event_uid=secrets.token_hex(32), connector_id=stranger.id, zkt_device_id=stranger.zkt_device.id,
        device_serial=SERIAL, user_id="1003", device_event_time=utc_now(), captured_at=utc_now(),
        source="LIVE", punch="0"))
    for connector in (main, backup, stranger):
        connector.zkt_device.serial = connector.zkt_device.confirmed_serial = SERIAL
    backup.redundancy_role, backup.primary_connector_id = "STANDALONE", None
    main.redundancy_role = "STANDALONE"
    _remove(db, backup)
    assert users(main) == ["1001", "1002"]


# --- Firmware queue and HIL ----------------------------------------------------

def test_a_removed_board_never_holds_the_zone_firmware_queue(session):
    release = FirmwareRelease(
        release_id="zone-lite-9.9.9", version="9.9.9", git_sha="a" * 40, image_sha256="b" * 64,
        image_size=1024, signing_key_id="key", partition_layout="zone-lite-ota-v1",
        minimum_bootstrap_version="2.2.0", storage_name="9.9.9.bin", manifest_signature="sig",
        state="AVAILABLE", manifest={})
    session.add(release)
    session.flush()
    gone = board(session, 1, "ZONE-SWAT-01", zone_id="ZONE-SWAT")
    main = board(session, 2, "ZONE-SWAT-01", zone_id="ZONE-SWAT", serial="NEW")
    backup = board(session, 3, "ZONE-SWAT-01-DUP", zone_id="ZONE-SWAT", serial="NEW",
                   redundancy_role=ROLE_BACKUP)
    backup.primary_connector_id = main.id
    campaign = FirmwareCampaign(
        campaign_id=secrets.token_hex(16), release_id=release.id, zone_id="ZONE-SWAT", status="ACTIVE",
        actor="test", idempotency_key=secrets.token_hex(8), reason="test", typed_confirmation="9.9.9",
        eligible_count=3, legacy_skipped_count=0)
    session.add(campaign)
    session.flush()
    deployments = {}
    for connector in (gone, main, backup):
        deployments[connector.id] = FirmwareDeployment(
            deployment_id=secrets.token_hex(16), campaign_id=campaign.id, release_id=release.id,
            connector_id=connector.id, status="PENDING", target_version="9.9.9")
        session.add(deployments[connector.id])
        session.flush()

    assert zone_queue_head(session, "ZONE-SWAT") == (deployments[gone.id], True)
    gone.active, gone.removed_at = False, utc_now()
    session.flush()
    assert zone_queue_head(session, "ZONE-SWAT") == (deployments[main.id], True)
    # The backup stays in the queue, after its main device.
    deployments[main.id].status = "SUCCEEDED"
    session.flush()
    assert zone_queue_head(session, "ZONE-SWAT") == (deployments[backup.id], True)


def test_hil_targets_never_match_a_removed_board():
    target = HilTarget(connector_id="c-1", mac="aa:bb:cc:dd:ee:01", terminal_serial=SERIAL)
    terminal = SimpleNamespace(serial=SERIAL, confirmed_serial=SERIAL, expected_serial=SERIAL,
                               terminal_binding_state="CONFIRMED")
    connector = SimpleNamespace(active=True, removed_at=None, is_spare=False, connector_id="c-1",
                                hardware_id="aa:bb:cc:dd:ee:01", zkt_device=terminal)
    assert target_matches(target, connector)
    connector.removed_at = utc_now()
    assert not target_matches(target, connector)
