"""The -DUP name rule and the shared serial-claim rule (zk_add.redundancy)."""
from __future__ import annotations

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from zk_add.db import Base
from zk_add.models import Connector, DeviceAlert, ZKTDevice
from zk_add.redundancy import (
    ROLE_BACKUP,
    ROLE_PRIMARY,
    dup_base,
    parse_dup,
    reevaluate_serial,
    serial_conflicts,
)
from zk_add.service import auto_certify_zkt
from zk_add.time_utils import utc_now


@pytest.mark.parametrize(("value", "expected"), [
    ("LF-ZONE-SWAT-01-DUP", ("LF-ZONE-SWAT-01", 1)),
    ("lf-zone-swat-01-dup", ("lf-zone-swat-01", 1)),
    ("LF-ZONE-SWAT-01_DUP", ("LF-ZONE-SWAT-01", 1)),
    ("LF-ZONE-SWAT-01 DUP", ("LF-ZONE-SWAT-01", 1)),
    ("LF-ZONE-SWAT-01-DUP2", ("LF-ZONE-SWAT-01", 2)),
    ("  LF-ZONE-SWAT-01-DUP  ", ("LF-ZONE-SWAT-01", 1)),
])
def test_dup_suffix_is_recognised(value, expected):
    assert parse_dup(value) == expected


@pytest.mark.parametrize("value", [None, "", "DUP", "-DUP", "LF-ZONE-SWAT-01", "LF-ZONE-DUPLEX-01",
                                   "LF-ZONE-SWAT-01-DUPLICATE", "LF-ZONE-SWAT-01DUP"])
def test_other_names_are_not_backups(value):
    assert parse_dup(value) is None


@pytest.fixture
def session():
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        yield db


def board(db: Session, number: int, name: str, serial: str | None, **values) -> tuple[Connector, ZKTDevice]:
    connector = Connector(
        connector_id=f"connector-{number}", hardware_id=f"aa:bb:cc:dd:ee:{number:02x}",
        zone_id=name, zone_name=name, device_id=str(number), display_name=name,
        connected=True, lifecycle_state="ONLINE", **values)
    db.add(connector)
    db.flush()
    zkt = ZKTDevice(connector_id=connector.id, serial=serial, online=True)
    db.add(zkt)
    db.flush()
    return connector, zkt


def test_dup_base_reads_zone_name_then_zone_id(session):
    backup, _ = board(session, 1, "LF-ZONE-SWAT-01-DUP", "S1")
    assert dup_base(backup) == "LF-ZONE-SWAT-01"
    main, _ = board(session, 2, "LF-ZONE-SWAT-01", "S1")
    assert dup_base(main) is None


def test_removed_boards_and_linked_backups_do_not_conflict(session):
    main, main_zkt = board(session, 1, "LF-ZONE-SWAT-01", "S1")
    old, old_zkt = board(session, 2, "LF-ZONE-SWAT-01-OLD", "S1")
    assert [row.id for row in serial_conflicts(session, main_zkt)] == [old_zkt.id]

    old.active = False
    old.removed_at = utc_now()
    session.flush()
    assert serial_conflicts(session, main_zkt) == []

    backup, backup_zkt = board(session, 3, "LF-ZONE-SWAT-01-DUP", "S1")
    assert [row.id for row in serial_conflicts(session, main_zkt)] == [backup_zkt.id]
    main.redundancy_role = ROLE_PRIMARY
    backup.redundancy_role = ROLE_BACKUP
    backup.primary_connector_id = main.id
    session.flush()
    assert serial_conflicts(session, main_zkt) == []
    assert serial_conflicts(session, backup_zkt) == []


def test_hikvision_and_custody_pairs_still_conflict(session):
    main, main_zkt = board(session, 1, "LF-ZONE-SWAT-01", "S1", firmware_family="hikvision")
    backup, backup_zkt = board(session, 2, "LF-ZONE-SWAT-01-DUP", "S1", firmware_family="hikvision",
                               redundancy_role=ROLE_BACKUP)
    main.redundancy_role = ROLE_PRIMARY
    backup.primary_connector_id = main.id
    session.flush()
    assert [row.id for row in serial_conflicts(session, main_zkt)] == [backup_zkt.id]

    main.firmware_family = backup.firmware_family = "zkt"
    main.zkt_custody_enabled = True
    session.flush()
    assert [row.id for row in serial_conflicts(session, main_zkt)] == [backup_zkt.id]


def test_removing_the_old_board_lifts_the_quarantine_of_the_replacement(session):
    old, old_zkt = board(session, 1, "LF-ZONE-SWAT-01", "PGB1261300035")
    new, new_zkt = board(session, 2, "LF-ZONE-SWAT-01", "PGB1261300035")
    auto_certify_zkt(session, new, new_zkt)
    session.flush()
    assert new.lifecycle_state == old.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
    assert new_zkt.certification_state == "QUARANTINED"
    assert session.query(DeviceAlert).filter_by(code="QUARANTINED_DUPLICATE_SERIAL", state="OPEN").count() == 2

    old.active = False
    old.removed_at = utc_now()
    session.flush()
    cleared = reevaluate_serial(session, "PGB1261300035")
    session.flush()

    assert cleared == [new.id]
    assert new.lifecycle_state == "ONLINE"
    assert new_zkt.certification_state != "QUARANTINED"
    assert new_zkt.writes_disabled_reason != "DUPLICATE_SERIAL"
    open_alerts = session.query(DeviceAlert).filter_by(code="QUARANTINED_DUPLICATE_SERIAL", state="OPEN").all()
    assert [alert.connector_id for alert in open_alerts] == [old.id]
    # The removed board keeps its serial so its undelivered punches keep their provenance.
    assert old_zkt.serial == "PGB1261300035"


def link(backup: Connector, main: Connector) -> None:
    main.redundancy_role = ROLE_PRIMARY
    backup.redundancy_role = ROLE_BACKUP
    backup.primary_connector_id = main.id


def test_removing_a_backup_leaves_a_lone_main_standalone(session):
    from zk_add.redundancy import detach_member

    main, _ = board(session, 1, "LF-ZONE-SWAT-01", "S1")
    backup, _ = board(session, 2, "LF-ZONE-SWAT-01-DUP", "S1")
    link(backup, main)
    session.flush()
    assert detach_member(session, backup, actor="tester") is None
    assert (backup.redundancy_role, backup.primary_connector_id) == ("STANDALONE", None)
    assert main.redundancy_role == "STANDALONE"


def test_removing_a_main_device_hands_over_to_its_oldest_backup(session):
    from zk_add.redundancy import detach_member

    main, _ = board(session, 1, "LF-ZONE-SWAT-01", "S1")
    first, _ = board(session, 2, "LF-ZONE-SWAT-01-DUP", "S1")
    second, _ = board(session, 3, "LF-ZONE-SWAT-01-DUP2", "S1")
    link(first, main)
    link(second, main)
    session.flush()
    promoted = detach_member(session, main, actor="tester")
    assert promoted is first
    assert main.redundancy_role == "STANDALONE"
    assert (first.redundancy_role, first.primary_connector_id) == ("PRIMARY", None)
    assert (second.redundancy_role, second.primary_connector_id) == ("BACKUP", first.id)


def test_a_single_backup_becomes_a_standalone_main_device(session):
    from zk_add.redundancy import detach_member

    main, _ = board(session, 1, "LF-ZONE-SWAT-01", "S1")
    backup, _ = board(session, 2, "LF-ZONE-SWAT-01-DUP", "S1")
    link(backup, main)
    session.flush()
    assert detach_member(session, main, actor="tester") is backup
    assert (backup.redundancy_role, backup.primary_connector_id) == ("STANDALONE", None)
