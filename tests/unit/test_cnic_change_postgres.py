"""CNIC change against real PostgreSQL row locks, in a disposable schema.

SQLite ignores FOR UPDATE and SKIP LOCKED, and the delivery guards (the
manual-approval triggers on the punch and outbox tables) exist only in
PostgreSQL. These tests install the same guard functions production runs.
"""

from datetime import timedelta
from importlib.util import module_from_spec, spec_from_file_location
import os
from pathlib import Path
import time
from uuid import uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
from cryptography.fernet import Fernet
import pytest
from sqlalchemy import MetaData, create_engine, func, insert, select, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from test_cnic_change_api import ROOT, act, found_on_the_terminal, refused, saved, signed_in
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    ORDS,
    PASSWORD,
    SERIAL,
    FakeOracle,
    assert_counters,
    drain,
    event_cnic,
    items_of,
    make_connector,
    make_due,
    person,
    punch,
    record,
    set_cnic,
    snapshot,
    start,
    step,
    user_of,
)
from zk_add import cnic_change as cc
from zk_add.crypto import cnic_lookup, encrypt_cnic
from zk_add.db import Base
from zk_add.models import (
    AttendanceEvent,
    AttendanceRecoveryItem,
    AttendanceRecoveryJob,
    AttendanceSafeRepairDecision,
    AuditEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    DeviceUser,
    OrdsOutbox,
)
from zk_add.settings import settings
from zk_add.time_utils import utc_now

MIGRATIONS = Path(__file__).resolve().parents[2] / "apps/add_backend/migrations/versions"
# The delivery guards, oldest first; each one only creates or replaces functions.
GUARDS = (
    "20260923_0035_manual_force_release.py",
    "20260925_0036_auto_synced_cnic.py",
    "20260929_0037_reconciled_cnic_guard.py",
    "20260929_0038_saved_reconcile_cnic_guard.py",
    "20260929_0039_delayed_record_uid_guard.py",
    "20260929_0040_manual_hold_event_diagnostic.py",
    "20260929_0041_legacy_reconcile_cnic_guard.py",
    "20261012_0053_reconciled_record_uid_sources.py",
    "20261022_0056_identity_dump_auto_release.py",
    "20261104_0060_tailed_record_uid_guard.py",
)


def install_delivery_guards(engine) -> None:
    with engine.begin() as connection:
        with Operations.context(MigrationContext.configure(connection)):
            for index, name in enumerate(GUARDS):
                spec = spec_from_file_location(f"cnic_change_guard_{index}", MIGRATIONS / name)
                migration = module_from_spec(spec)
                spec.loader.exec_module(migration)
                if index == 0:
                    migration.install_delivery_guards()
                else:
                    migration.upgrade()


@pytest.fixture()
def pg(monkeypatch):
    url = os.environ.get("ADD_SAFE_REPAIR_TEST_DATABASE_URL")
    if not url and os.environ.get("CI"):
        url = os.environ.get("ADD_DATABASE_URL")
    if not url or not url.startswith("postgresql"):
        pytest.skip("Set ADD_SAFE_REPAIR_TEST_DATABASE_URL for PostgreSQL qualification")
    monkeypatch.setattr(settings, "pii_fernet_key", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "pii_lookup_key", "synthetic-cnic-change-lookup-key")
    monkeypatch.setattr(settings, "fleet_root_secret", "synthetic-cnic-change-fleet-root-secret")
    monkeypatch.setattr(settings, "ords_base_url", ORDS)
    monkeypatch.setattr(settings, "cnic_change_ords_base_url", None)
    monkeypatch.setattr(settings, "attendance_repair_ords_username", "synthetic-repair-user")
    monkeypatch.setattr(settings, "attendance_repair_ords_password", PASSWORD)
    monkeypatch.setattr(settings, "cnic_change_enabled", True)
    monkeypatch.setattr(settings, "cnic_change_batch_size", 100)
    schema = "cnic_change_test_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(url, connect_args={
        "options": f"-csearch_path={schema} -clock_timeout=5000 -cstatement_timeout=30000"})
    try:
        # Keep this database's DDL metadata independent of the ORM (see
        # test_safe_attendance_repair_postgres.py).
        metadata = MetaData()
        for table in Base.metadata.tables.values():
            table.to_metadata(metadata)
        metadata.create_all(engine)
        install_delivery_guards(engine)
        sessions = sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)
        monkeypatch.setattr("zk_add.db.SessionLocal", sessions)
        cc.reset_oracle_state()
        yield sessions
    finally:
        cc.reset_oracle_state()
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


def test_only_one_unfinished_change_per_terminal_user(pg):
    with pg() as db:
        _connector, user, first, _events = start(db)  # A -> B, queued
        user_pk, first_pk = user.id, first.id
        copy = Job(
            connector_id=first.connector_id, zkt_device_id=first.zkt_device_id,
            device_user_id=user.id, user_id=user.user_id, source="MANUAL", decision="UPDATE",
            old_cnic_encrypted=encrypt_cnic(C), old_cnic_lookup_hash=cnic_lookup(C), old_cnic_last4=C[-4:],
            new_cnic_encrypted=encrypt_cnic(B), new_cnic_lookup_hash=cnic_lookup(B), new_cnic_last4=B[-4:],
            from_hashes=[cnic_lookup(C)], status="RUNNING", created_by=ADMIN,
        )
        db.add(copy)
        with pytest.raises(IntegrityError, match="uq_add_cnic_change_unfinished_user"):
            db.flush()
        db.rollback()
    with pg() as db:
        # Recording takes the older change out of the way first, in one transaction.
        user = db.get(DeviceUser, user_pk)
        set_cnic(user, C)
        second = record(db, user, B)
        db.commit()
        first = db.get(Job, first_pk)
        assert first.status == "SUPERSEDED" and first.superseded_by_id == second.id
        assert second.status == "QUEUED" and second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]
        # A finished change and a new one for the same user live side by side.
        second.status = "COMPLETED"
        set_cnic(user, A)
        third = record(db, user, C)
        db.commit()
        assert third.status == "QUEUED" and db.scalar(select(func.count(Job.id))) == 3


def test_a_database_error_while_recording_leaves_the_user_update_intact(pg, monkeypatch):
    def broken(session, **_kwargs):
        session.execute(text("SELECT 1 / 0"))  # PostgreSQL aborts the statement's transaction.

    with pg() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        monkeypatch.setattr(cc, "_record", broken)
        user.display_name = "Hamid Khan"  # The surrounding update.
        assert record(db, user, A) is None
        db.commit()  # The savepoint took the error; the update still commits.
        user_pk = user.id
    with pg() as db:
        assert db.get(DeviceUser, user_pk).display_name == "Hamid Khan"
        assert db.scalar(select(func.count(Job.id))) == 0
        failed = db.scalars(select(AuditEvent).where(AuditEvent.action == "CNIC_CHANGE_RECORD_FAILED")).one()
        assert failed.after["source"] == "OPERATOR_EDIT" and failed.outcome == "FAILED"


def approved_and_delivered(db, connector, oracle: FakeOracle) -> AttendanceEvent:
    """A punch an administrator approved, already delivered to Oracle."""
    event = punch(db, connector, status="BLOCKED_IDENTITY", manual=True)
    recovery = AttendanceRecoveryJob(
        action="SAFE_REPAIR", actor=ADMIN, reason="synthetic approval", candidate_digest="0" * 64,
        idempotency_key=f"approval-{uuid4().hex}",
    )
    db.add(recovery)
    db.flush()
    item = AttendanceRecoveryItem(
        job_id=recovery.id, source_kind="ATTENDANCE", source_ref=event.event_uid,
        connector_id=connector.id, attendance_event_id=event.id, expected_state_digest="0" * 64,
        lane="IDENTITY",
    )
    db.add(item)
    db.flush()
    db.add(AttendanceSafeRepairDecision(
        item_id=item.id, attendance_event_id=event.id, actor=ADMIN, proof={}, prior_state={}))
    db.flush()
    event.ords_status = "ACKED"
    db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id)).status = "ACKED"
    db.flush()
    oracle.hold(event, A)
    return event


def test_a_full_run_under_the_delivery_guards_changes_only_the_cnic(pg, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 3)
    oracle = FakeOracle()
    with pg() as db:
        connector, _user, job, plain = start(db, punches=3, in_oracle=oracle)
        synced = punch(db, connector, resolution="RESOLVED_SYNCED_CNIC")
        synced.identity_repair_reason = "VERIFIED_SYNCED_CNIC"
        oracle.hold(synced, A)
        approved = approved_and_delivered(db, connector, oracle)
        held = punch(db, connector, status="BLOCKED_IDENTITY", manual=True, outbox=None)
        queued = punch(db, connector, status="PENDING")
        db.commit()
        before = {
            event.id: (event.ords_status, event.manual_release_required, event.identity_resolution_status)
            for event in (*plain, synced, approved, held, queued)
        }
    drain(oracle)
    done = assert_counters(pg, job)
    assert done.status == "COMPLETED"
    assert (done.oracle_updated, done.local_updated, done.needs_review) == (5, 2, 0)
    with pg() as db:
        for event_id, unchanged in before.items():
            event = db.get(AttendanceEvent, event_id)
            assert event.cnic_lookup_hash == cnic_lookup(B)
            # The guards accepted the commit and nothing was held back or released by it.
            assert (event.ords_status, event.manual_release_required,
                    event.identity_resolution_status) == unchanged
        assert db.get(AttendanceEvent, approved.id).identity_repair_reason == "CNIC_CHANGE"
        assert db.get(AttendanceEvent, held.id).identity_repair_reason is None
        assert db.scalar(select(OrdsOutbox.status).where(
            OrdsOutbox.attendance_event_id == queued.id)) == "PENDING"
    assert all(row["cnic"] == B for row in oracle.rows.values())


def test_an_outbox_row_the_delivery_worker_holds_is_skipped_not_waited_for(pg):
    oracle = FakeOracle()
    with pg() as db:
        connector, _user, job, _events = start(db)
        queued = punch(db, connector, status="PENDING")
        flying = punch(db, connector, status="IN_FLIGHT")
        db.commit()
    with pg() as delivery:
        # The delivery worker has claimed the queued punch's outbox row.
        delivery.scalar(select(OrdsOutbox).where(
            OrdsOutbox.attendance_event_id == queued.id).with_for_update())
        started = time.monotonic()
        first = step(oracle)
        assert time.monotonic() - started < 4  # SKIP LOCKED: no waiting for the lock.
        delivery.rollback()
    assert first.worked
    # Only the queued punch was asked about; neither was rewritten.
    assert [[item["event_uid"] for item in body["items"]] for body in oracle.calls("changes")] == [
        [queued.event_uid]]
    assert event_cnic(pg, queued) == A and event_cnic(pg, flying) == A
    waiting = assert_counters(pg, job)
    assert waiting.status == "RUNNING" and waiting.remaining == 2
    assert {row.attempt_count for row in items_of(pg, job)} == {1}
    assert not step(oracle).worked and len(oracle.calls("changes")) == 1  # Not on every tick.
    # The lock is gone: the queued punch is rewritten so it is delivered with the new
    # CNIC. The other one arrives in Oracle with the old CNIC and is corrected there.
    with pg() as db:
        event = db.get(AttendanceEvent, flying.id)
        event.ords_status = "ACKED"
        db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == flying.id)).status = "ACKED"
        oracle.hold(event, A)
        db.commit()
    make_due(pg, job)
    drain(oracle)
    done = assert_counters(pg, job)
    assert done.status == "COMPLETED" and (done.local_updated, done.oracle_updated) == (1, 1)
    assert event_cnic(pg, queued) == B and event_cnic(pg, flying) == B
    assert oracle.rows[flying.event_uid]["cnic"] == B
    with pg() as db:
        assert db.get(AttendanceEvent, queued.id).ords_status == "PENDING"


def test_a_job_another_worker_holds_is_skipped(pg):
    oracle = FakeOracle()
    with pg() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
    with pg() as other:
        other.scalar(select(Job).where(Job.id == job.id).with_for_update())
        started = time.monotonic()
        skipped = step(oracle)
        assert time.monotonic() - started < 4
        other.rollback()
    assert not skipped.worked and not oracle.calls("changes")
    with pg() as db:
        assert db.get(Job, job.id).status == "QUEUED" and not db.scalars(select(Item)).all()
    drain(oracle)
    assert assert_counters(pg, job).status == "COMPLETED"
    assert all(event_cnic(pg, event) == B for event in events)


def test_a_punch_row_another_transaction_holds_is_never_waited_for(pg):
    oracle = FakeOracle()
    with pg() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
    with pg() as other:
        # The ingest or delivery worker is working on one of the punches.
        other.scalar(select(AttendanceEvent).where(
            AttendanceEvent.id == events[0].id).with_for_update())
        started = time.monotonic()
        step(oracle)
        # No waiting, so this worker can never be in a deadlock with that one.
        assert time.monotonic() - started < 4
        other.rollback()
    waiting = assert_counters(pg, job)
    # Oracle moved both; the free punch is saved, the busy one is left pending.
    assert waiting.status == "RUNNING" and (waiting.oracle_updated, waiting.remaining) == (1, 1)
    assert event_cnic(pg, events[0]) == A and event_cnic(pg, events[1]) == B
    make_due(pg, job)
    drain(oracle)
    done = assert_counters(pg, job)
    # Oracle answers ALREADY now; the punch still counts as moved by this change.
    assert done.status == "COMPLETED" and done.oracle_updated == 2 and event_cnic(pg, events[0]) == B


def test_the_punch_selection_starts_from_the_cnic_index(pg):
    with pg() as db:
        connector, _user, job, _events = start(db, punches=3)
        zkt_id = connector.zkt_device.id
        moment = utc_now() - timedelta(days=1)
        # Many punches of the same terminal user under other CNICs.
        db.execute(insert(AttendanceEvent.__table__), [
            {
                "event_uid": f"{index:064x}", "connector_id": connector.id, "zkt_device_id": zkt_id,
                "device_serial": SERIAL, "user_id": "1034", "cnic_encrypted": "x",
                "cnic_lookup_hash": f"{index % 400:064x}", "device_event_time": moment,
                "captured_at": moment, "source": "DUMP_STARTUP", "ords_status": "ACKED",
                "identity_resolution_status": "RESOLVED", "manual_release_required": False,
                "raw_event": {}, "raw_punch": False, "clock_quality": "OK",
            }
            for index in range(4000)
        ])
        db.commit()
        db.execute(text("ANALYZE add_attendance_events"))
        statement = select(AttendanceEvent.id).where(*cc.job_punches(job))
        sql = str(statement.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}))
        plan = "\n".join(row[0] for row in db.execute(text("EXPLAIN " + sql)))
        assert "ix_add_attendance_events_cnic_lookup_hash" in plan and "Seq Scan" not in plan, plan
        assert cc.freeze(db, job) == 3
        db.commit()


def test_a_snapshot_change_and_the_operator_edit_are_recorded_inside_their_transactions(pg):
    with pg() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        snapshot(db, connector, [person(B)])
        db.commit()
        waiting = db.scalars(select(Job)).one()
        assert waiting.status == "AWAITING_DECISION" and waiting.from_hashes == [cnic_lookup(A)]
        decided = record(db, user_of(db, connector), A, decision="UPDATE", command_id=None)
        db.commit()
        assert decided.id == waiting.id and decided.status == "QUEUED"


# --------------------------------------------------------------------------
# The administrator routes on PostgreSQL
# --------------------------------------------------------------------------


@pytest.fixture()
def pg_api(pg, monkeypatch):
    def impatient(session):
        # A request gives up on a row lock quickly, so the busy test is fast.
        session.execute(text("SET LOCAL lock_timeout = '400ms'"))

    with signed_in(pg, monkeypatch, on_request=impatient) as namespace:
        yield namespace


def test_the_routes_run_a_change_from_the_decision_to_the_end(pg_api):
    api = pg_api
    connector, job, events = found_on_the_terminal(api, punches=3)
    for event in events:
        api.oracle.hold(event, A)
    user = user_of(api.db, connector)
    api.db.commit()
    counted = api.client.post(
        f"/api/v2/devices/{connector.connector_id}/users/{user.user_key}/cnic-change-preview",
        json={"cnic": C}, headers=api.headers,
    )
    assert counted.status_code == 200, counted.text
    assert counted.json()["active_job"]["job_id"] == job.job_id and counted.json()["oracle_ready"] is True
    decided = act(api, job, "decision", action="UPDATE")
    assert decided.status_code == 200, decided.text
    assert decided.json()["job"]["status"] == "QUEUED"
    assert act(api, job, "decision", action="UPDATE").json()["job"]["status"] == "QUEUED"  # The same request.
    assert act(api, job, "pause").json()["job"]["status"] == "PAUSED"
    assert act(api, job, "resume").json()["job"]["status"] == "QUEUED"
    assert act(api, job, "pause").json()["job"]["status"] == "QUEUED"  # A late repeat pauses nothing.
    drain(api.oracle)
    shown = api.client.get(f"{ROOT}/{job.job_id}").json()
    assert shown["job"]["status"] == "COMPLETED" and shown["job"]["counts"]["updated"] == 3
    assert shown["items"] == [] and [event_cnic(api.sessions, event) for event in events] == [B, B, B]
    listed = api.client.get(ROOT, params={"connector_id": connector.connector_id, "state": "all"}).json()
    assert [row["job_id"] for row in listed["rows"]] == [job.job_id]
    summary = api.client.get(f"{ROOT}/summary").json()
    assert summary["active"] == 0 and summary["counts"]["total"] == 1 and summary["oracle"]["ready"] is True
    refused(act(api, job, "retry", "after-the-end"), 409, "CNIC_CHANGE_CANNOT_RETRY")
    with api.sessions() as db:
        actions = [row.action for row in db.scalars(
            select(AuditEvent).where(AuditEvent.target_id == job.job_id).order_by(AuditEvent.id))]
    assert actions == [
        "CNIC_CHANGE_RECORDED", "CNIC_CHANGE_DECIDED", "CNIC_CHANGE_PAUSED", "CNIC_CHANGE_RESUMED",
        "CNIC_CHANGE_STARTED", "CNIC_CHANGE_COMPLETED",
    ]
    # Past CNICs and a change started by hand, on the same person.
    with api.sessions() as db:
        leftover = punch(db, db.get(type(connector), connector.id), cnic=A)
        db.commit()
    api.oracle.hold(leftover, A)
    past = api.client.get(f"/api/v2/devices/{connector.connector_id}/users/{user.user_key}/past-cnics").json()
    assert [row["total"] for row in past["rows"]] == [1]
    body = {"group_token": past["rows"][0]["group_token"], "from_date": None, "idempotency_key": "pg-manual-0001"}
    url = f"/api/v2/devices/{connector.connector_id}/users/{user.user_key}/cnic-changes"
    started = api.client.post(url, json=body, headers=api.headers)
    assert started.status_code == 200, started.text
    assert api.client.post(url, json=body, headers=api.headers).json() == started.json() | {
        "job": api.client.get(f"{ROOT}/{started.json()['job']['job_id']}").json()["job"]}
    with api.sessions() as db:
        assert db.scalar(select(func.count(Job.id))) == 2
    drain(api.oracle)
    assert event_cnic(api.sessions, leftover) == B


def test_a_change_whose_row_is_held_answers_busy_and_works_afterwards(pg_api):
    api = pg_api
    _connector, job, _events = found_on_the_terminal(api)
    api.db.commit()
    with api.sessions() as holder:
        holder.execute(select(Job).where(Job.id == job.id).with_for_update())
        started = time.monotonic()
        refused(act(api, job, "decision", action="KEEP"), 409, "CNIC_CHANGE_BUSY")
        assert time.monotonic() - started < 4
        holder.rollback()
    assert saved(api, job).status == "AWAITING_DECISION" and not api.published
    with api.sessions() as db:
        assert db.scalar(select(func.count(AuditEvent.id)).where(AuditEvent.action == "CNIC_CHANGE_DECIDED")) == 0
    # The same request, once the row is free.
    assert act(api, job, "decision", action="KEEP").json()["job"]["status"] == "KEPT"

