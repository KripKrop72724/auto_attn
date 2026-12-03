"""Final-review fixes for -DUP backups (zk_add.redundancy).

- A main device and its backup ingesting the same punch at once take turns
  (PostgreSQL advisory lock), so the second board settles it as DUPLICATE.
- Receipts and punches owned by a removed or unlinked board on the same
  terminal are sibling duplicates: no HIGH alert, no error ACK.
- A backup promoted by a removal is not an operator unlink: the name rule may
  link it to a replacement main device, but never demotes it otherwise.
- LINK refuses unsupported pairs and boards on different terminals.
- The redundancy route runs off the event loop and answers DEVICE_BUSY.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import os
import time
from uuid import uuid4

import pytest
from sqlalchemy import MetaData, create_engine, func, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

from test_add_backend import SERIAL, db as db, event, snapshot_user  # noqa: F401
from test_device_health import admin_client, heartbeat
from test_redundancy import MAIN, audits, board, linked_pair, post, receipt_batch
from zk_add import device_removal
from zk_add.models import AttendanceEvent, Connector, DeviceAlert, OracleReceipt
from zk_add.redundancy import HANDOVER_ACTOR, group_state, link_by_name, serial_conflicts
from zk_add.service import ingest_attendance, record_oracle_receipts, serialize_connector

MISMATCH = "ORACLE_RECEIPT_CONNECTOR_MISMATCH"


def mismatch_alerts(db):
    return db.scalars(select(DeviceAlert).where(DeviceAlert.code == MISMATCH)).all()


def remove(db, connector, key="final-remove-0001"):  # gitleaks:allow -- test idempotency key, not a secret
    device_removal.remove(db, connector, typed_confirmation=connector.display_name,
                          reason="Replaced on site", actor="tester", idempotency_key=key)
    db.commit()


# ------------------------------------------- integrity-2: former siblings

def test_receipt_for_a_removed_main_devices_punch_is_a_sibling_duplicate(db):
    main, backup = linked_pair(db)
    snapshot_user(db, main)
    uid = "a" * 64
    ingest_attendance(db, connector=main, events=[event(event_uid=uid)])
    db.commit()
    remove(db, main)
    db.refresh(backup)
    assert backup.redundancy_role == "STANDALONE"
    # The promoted board reports Oracle acceptance of the punch its old main owns.
    assert record_oracle_receipts(db, connector=backup, batch=receipt_batch(uid)) == (0, 0, 0)
    assert mismatch_alerts(db) == []
    row = db.scalar(select(OracleReceipt).where(OracleReceipt.event_uid == uid))
    assert row is None  # not applied to the removed board's event


def test_receipt_owned_by_an_unlinked_former_partner_raises_no_alert(db):
    main, backup = linked_pair(db)
    uid = "b" * 64
    # The main device reported the receipt first; its event has not arrived yet.
    assert record_oracle_receipts(db, connector=main, batch=receipt_batch(uid)) == (0, 1, 0)
    client, headers = admin_client(db)
    assert post(client, headers, backup, action="UNLINK").status_code == 200
    db.expire_all()
    assert backup.redundancy_role == "STANDALONE"
    # The unlinked board reports the same receipt, then ingests the same punch.
    assert record_oracle_receipts(db, connector=backup, batch=receipt_batch(uid)) == (0, 0, 0)
    snapshot_user(db, backup)
    accepted, _duplicates = ingest_attendance(db, connector=backup, events=[event(event_uid=uid)])
    assert accepted == [uid]
    assert mismatch_alerts(db) == []
    # A board on another terminal is still a HIGH mismatch.
    stranger = board(db, 3, "LF-ZONE-QUETTA-01", serial="OTHER")
    assert record_oracle_receipts(db, connector=stranger, batch=receipt_batch(uid)) == (0, 0, 1)
    [alert] = mismatch_alerts(db)
    assert alert.connector_id == stranger.id and alert.severity == "HIGH"


def test_receipt_of_a_removed_main_does_not_alarm_the_promoted_boards_ingest(db):
    main, backup = linked_pair(db)
    uid = "c" * 64
    assert record_oracle_receipts(db, connector=main, batch=receipt_batch(uid)) == (0, 1, 0)
    db.commit()
    remove(db, main)
    db.refresh(backup)
    snapshot_user(db, backup)
    accepted, _duplicates = ingest_attendance(db, connector=backup, events=[event(event_uid=uid)])
    assert accepted == [uid]
    assert mismatch_alerts(db) == []


# ------------------------------------------------- integrity-1: handover

def test_handover_backup_relinks_to_a_replacement_main_by_name(db):
    main, backup = linked_pair(db)
    remove(db, main)
    db.refresh(backup)
    assert (backup.redundancy_role, backup.redundancy_linked_by, backup.redundancy_linked_at) == (
        "STANDALONE", HANDOVER_ACTOR, None)
    # Serving alone as the main device: not a backup looking for its main.
    assert group_state(db, backup) == "OK"
    assert serialize_connector(backup)["redundancy"]["group_state"] == "OK"
    heartbeat(db, backup, 1)
    assert (backup.redundancy_role, backup.primary_connector_id) == ("STANDALONE", None)

    replacement = board(db, 3, MAIN)
    replacement.connected, replacement.lifecycle_state = True, "ONLINE"
    db.commit()
    heartbeat(db, backup, 2)
    db.commit()
    assert (backup.redundancy_role, backup.primary_connector_id) == ("BACKUP", replacement.id)
    assert replacement.redundancy_role == "PRIMARY"
    assert serial_conflicts(db, backup.zkt_device) == []
    assert "QUARANTINED_DUPLICATE_SERIAL" not in (backup.lifecycle_state, replacement.lifecycle_state)


def test_handover_backup_is_never_demoted_when_mains_are_ambiguous(db):
    main, backup = linked_pair(db)
    remove(db, main)
    db.refresh(backup)
    board(db, 3, MAIN)
    board(db, 4, "Swat other", zone_id=MAIN)
    assert link_by_name(db, backup) is None
    assert (backup.redundancy_role, backup.primary_connector_id) == ("STANDALONE", None)
    assert group_state(db, backup) == "OK"


def test_operator_unlink_still_sticks(db):
    _main, backup = linked_pair(db)
    client, headers = admin_client(db)
    assert post(client, headers, backup, action="UNLINK").status_code == 200
    db.expire_all()
    assert backup.redundancy_linked_by != HANDOVER_ACTOR and backup.redundancy_linked_at is not None
    assert link_by_name(db, backup) is None and backup.redundancy_role == "STANDALONE"


# ------------------------------------- contract-3 / security-2: LINK checks

@pytest.mark.parametrize("variant", ["custody", "hikvision"])
def test_link_refuses_an_unsupported_pair(db, variant):
    family = "hikvision" if variant == "hikvision" else "zkt"
    main = board(db, 1, "LF-ZONE-QUETTA-01", family=family)
    target = board(db, 2, "LF-ZONE-QUETTA-02", family=family)
    if variant == "custody":
        target.zkt_custody_enabled = True
        db.commit()
    client, headers = admin_client(db)
    response = post(client, headers, target, action="LINK", primary_connector_id=main.connector_id)
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "UNSUPPORTED_PAIR"
    db.expire_all()
    assert target.redundancy_role == "STANDALONE" and audits(db, "DEVICE_REDUNDANCY_LINKED") == []


def test_name_rule_never_links_to_a_custody_main(db):
    main = board(db, 1, MAIN)
    main.zkt_custody_enabled = True
    db.commit()
    backup = board(db, 2, f"{MAIN}-DUP")
    assert backup.primary_connector_id is None
    assert main.redundancy_role == "STANDALONE"
    assert audits(db, "DEVICE_REDUNDANCY_LINKED") == []


def test_link_refuses_boards_on_different_terminals(db):
    main = board(db, 1, "LF-ZONE-QUETTA-01")
    target = board(db, 2, "LF-ZONE-QUETTA-02", serial="OTHER")
    unknown = board(db, 3, "LF-ZONE-QUETTA-03", serial=None)
    client, headers = admin_client(db)
    response = post(client, headers, target, action="LINK", primary_connector_id=main.connector_id)
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "SERIAL_DIFFERS"
    # A new board that has not read its terminal yet can still be linked.
    response = post(client, headers, unknown, action="LINK", primary_connector_id=main.connector_id)
    assert response.status_code == 200, response.text
    assert response.json()["redundancy"]["role"] == "BACKUP"


# ---------------------------------------------- security-3: the route

def test_redundancy_route_runs_off_the_event_loop_and_answers_device_busy(db, monkeypatch):
    from zk_add import redundancy

    main = board(db, 1, MAIN)
    target = board(db, 2, "LF-ZONE-QUETTA-01")
    real = redundancy.apply_redundancy_action
    loops = []

    def watched(*args, **kwargs):
        try:
            loops.append(asyncio.get_running_loop())
        except RuntimeError:
            loops.append(None)
        return real(*args, **kwargs)

    monkeypatch.setattr(redundancy, "apply_redundancy_action", watched)
    client, headers = admin_client(db)
    response = post(client, headers, target, action="LINK", primary_connector_id=main.connector_id)
    assert response.status_code == 200, response.text
    assert loops == [None]  # no running event loop: it ran in the thread pool

    class LockTimeout(Exception):
        sqlstate = "55P03"

    def busy(*_args, **_kwargs):
        raise OperationalError("UPDATE connectors", {}, LockTimeout("lock timeout"))

    monkeypatch.setattr(redundancy, "apply_redundancy_action", busy)
    response = post(client, headers, target, action="UNLINK")
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "DEVICE_BUSY"


# ------------------------- performance-1 / integrity-3: PostgreSQL race

@pytest.fixture()
def pg_sessions():
    from zk_add.db import Base

    url = os.environ.get("ADD_SAFE_REPAIR_TEST_DATABASE_URL")
    if not url and os.environ.get("CI"):
        url = os.environ.get("ADD_DATABASE_URL")
    if not url or not url.startswith("postgresql"):
        pytest.skip("Set ADD_SAFE_REPAIR_TEST_DATABASE_URL for PostgreSQL qualification")
    schema = "redundancy_final_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(url, connect_args={
        "options": f"-csearch_path={schema} -clock_timeout=10000 -cstatement_timeout=30000"})
    try:
        metadata = MetaData()
        for table in Base.metadata.tables.values():
            table.to_metadata(metadata)
        metadata.create_all(engine)
        yield sessionmaker(bind=engine, expire_on_commit=False)
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


def advisory_locks(session) -> int:
    return session.scalar(text(
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()"))


def test_pair_ingesting_one_punch_at_once_settles_it_as_duplicate_on_postgres(pg_sessions, db):
    sessions = pg_sessions
    with sessions() as setup:
        main = board(setup, 1, MAIN)
        backup = board(setup, 2, f"{MAIN}-DUP")
        stranger = board(setup, 3, "LF-ZONE-QUETTA-01", serial="OTHER")
        assert backup.primary_connector_id == main.id
        ids = (main.id, backup.id, stranger.id)
    uid, receipt_uid = "d" * 64, "e" * 64

    first, second = sessions(), sessions()
    try:
        first_main = first.get(Connector, ids[0])
        assert ingest_attendance(first, connector=first_main, events=[event(event_uid=uid)])[0] == [uid]
        assert advisory_locks(first) == 1  # held until commit

        def backup_ingest():
            connector = second.get(Connector, ids[1])
            result = ingest_attendance(second, connector=connector, events=[event(event_uid=uid)])
            second.commit()
            return result

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(backup_ingest)
            time.sleep(0.5)
            assert not future.done()  # the backup waits for its main device's turn
            first.commit()
            accepted, duplicates = future.result(timeout=15)
        assert (accepted, duplicates) == ([], [uid])
        assert first.scalar(select(func.count()).select_from(AttendanceEvent).where(
            AttendanceEvent.event_uid == uid)) == 1

        # Oracle receipts take the same turn: the second board sees the first's row.
        assert record_oracle_receipts(first, connector=first.get(Connector, ids[0]),
                                      batch=receipt_batch(receipt_uid)) == (0, 1, 0)

        def backup_receipt():
            connector = second.get(Connector, ids[1])
            result = record_oracle_receipts(second, connector=connector, batch=receipt_batch(receipt_uid))
            second.commit()
            return result

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(backup_receipt)
            time.sleep(0.5)
            assert not future.done()
            first.commit()
            assert future.result(timeout=15) == (0, 0, 0)

        # A standalone board takes no lock.
        ingest_attendance(first, connector=first.get(Connector, ids[2]),
                          events=[event(event_uid="f" * 64)])
        assert advisory_locks(first) == 0
        first.commit()
        assert first.scalar(select(func.count()).select_from(DeviceAlert).where(
            DeviceAlert.code.in_([MISMATCH, "ADD_MESSAGE_PROCESSING_FAILED"]))) == 0
    finally:
        first.close()
        second.close()



def test_name_rule_never_links_boards_that_read_different_terminals(db):
    """A DUP-named board whose only same-named main reports another terminal stays unlinked."""
    main = board(db, 91, "LF-ZONE-FOLLOWUP-01", serial="SERIAL-A")
    backup = board(db, 92, "LF-ZONE-FOLLOWUP-01-DUP", serial="SERIAL-B")
    assert link_by_name(db, backup) is None
    assert backup.primary_connector_id is None
    assert backup.redundancy_role == "STANDALONE"
    assert main.redundancy_role == "STANDALONE"
