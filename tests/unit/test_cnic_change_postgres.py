"""CNIC change against real PostgreSQL row locks, in a disposable schema.

SQLite ignores FOR UPDATE and SKIP LOCKED, and the delivery guards (the
manual-approval triggers on the punch and outbox tables) exist only in
PostgreSQL. These tests install the same guard functions production runs.
"""

from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from importlib.util import module_from_spec, spec_from_file_location
import os
from pathlib import Path
import time
from uuid import uuid4

from alembic.migration import MigrationContext
from alembic.operations import Operations
from cryptography.fernet import Fernet
import pytest
from sqlalchemy import MetaData, create_engine, event as sa_event, func, insert, select, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker

from test_cnic_change_api import ROOT, act, found_on_the_terminal, refused, saved, signed_in
from test_cnic_change_resilience import StubbornOracle, refused_400, run_until_finished
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    D,
    ORDS,
    PASSWORD,
    SERIAL,
    FakeOracle,
    assert_counters,
    drain,
    edit,
    event_cnic,
    forget_other_tests,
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
    succeed,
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
    AuditChainHead,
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
        forget_other_tests()
        yield sessions
    finally:
        forget_other_tests()
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


@contextmanager
def lock_waits_given_up(sessions):
    """The statements inside that waited for a lock and gave up, as a list.

    The tests below hold their lock until the step under test is over, so a
    statement that waits for it can only end in PostgreSQL's lock timeout
    (55P03). Counting those says "it did not wait" or "it waited once" by
    what happened, not by a stopwatch that a busy machine stretches.
    """
    engine = sessions.kw["bind"]
    given_up: list[str] = []

    def note(context) -> None:
        original = context.original_exception
        code = getattr(original, "sqlstate", None) or getattr(original, "pgcode", None)
        if code == "55P03":
            given_up.append(str(context.statement))

    sa_event.listen(engine, "handle_error", note)
    try:
        yield given_up
    finally:
        sa_event.remove(engine, "handle_error", note)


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
        with lock_waits_given_up(pg) as waits:
            first = step(oracle)
        assert waits == []  # SKIP LOCKED: no waiting for the lock.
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
        with lock_waits_given_up(pg) as waits:
            skipped = step(oracle)
        assert waits == []  # The job row was skipped, not waited for.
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
        with lock_waits_given_up(pg) as waits:
            step(oracle)
        # No waiting, so this worker can never be in a deadlock with that one.
        assert waits == []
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


def test_a_punch_acknowledged_while_oracle_is_asked_is_corrected_in_oracle_too(pg, monkeypatch):
    from zk_add import worker

    oracle = FakeOracle()
    with pg() as db:
        connector, _user, job, _events = start(db)
        queued = punch(db, connector, status="PENDING")
        outbox_pk = db.scalar(select(OrdsOutbox.id).where(OrdsOutbox.attendance_event_id == queued.id))
        db.commit()
    real = oracle._move

    def delivered_meanwhile(body, item):
        answer = real(body, item)  # Oracle does not have the punch yet.
        with pg() as db:
            # The delivery worker claims the punch, sends it with the old CNIC
            # and saves Oracle's 201, all while this request is on its way.
            row = db.get(OrdsOutbox, outbox_pk)
            row.status, row.attempt_count, row.last_attempt_at = "IN_FLIGHT", 1, utc_now()
            db.commit()
            worker.apply_ords_delivery_result(
                db, claimed_id=outbox_pk, status=201, body={"success": True},
                transport_error=None, response_parsed=True, delivered_cnic=A,
            )
            db.commit()
            oracle.hold(db.get(AttendanceEvent, queued.id), A)
        return answer

    monkeypatch.setattr(oracle, "_move", delivered_meanwhile)
    step(oracle)
    waiting = assert_counters(pg, job)
    # Not finished with "will be sent with the new CNIC": it was sent, with the old one.
    assert waiting.status == "RUNNING" and (waiting.remaining, waiting.local_updated) == (1, 0)
    assert event_cnic(pg, queued) == A and oracle.rows[queued.event_uid]["cnic"] == A
    [left] = items_of(pg, job)
    assert (left.state, left.result_code) == ("PENDING", "DELIVERED")
    with pg() as db:
        assert db.get(AttendanceEvent, queued.id).ords_status == "ACKED"
    monkeypatch.setattr(oracle, "_move", real)
    make_due(pg, job)
    drain(oracle)
    done = assert_counters(pg, job)
    assert done.status == "COMPLETED" and (done.oracle_updated, done.local_updated) == (1, 0)
    assert event_cnic(pg, queued) == B and oracle.rows[queued.event_uid]["cnic"] == B


def test_a_busy_audit_chain_while_recording_leaves_the_update_around_it_whole(pg, monkeypatch):
    with pg() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user_pk = user_of(db, connector).id
        db.commit()
    real = cc._record

    def broken(session, **_kwargs):
        raise RuntimeError("not the database")

    for name, record_function, waits in (("Hamid Khan", real, 1), ("Hameed Khan", broken, 1)):
        monkeypatch.setattr(cc, "_record", record_function)
        with pg() as holder, pg() as db:
            # Another transaction holds the audit chain longer than this one waits for a lock.
            holder.scalar(select(AuditChainHead).where(AuditChainHead.id == 1).with_for_update())
            db.execute(text("SET LOCAL lock_timeout = '400ms'"))
            user = db.get(DeviceUser, user_pk)
            user.display_name = name  # The update the recording is part of.
            with lock_waits_given_up(pg) as given_up:
                assert record(db, user, A, source="TERMINAL", decision="PENDING") is None
            # It waited for the audit chain once, not a second time for a failure row.
            assert len(given_up) == waits
            # The transaction around it is not broken: it reads, writes and commits.
            assert db.scalar(text("SELECT 1")) == 1
            db.commit()
            holder.rollback()
        with pg() as db:
            assert db.get(DeviceUser, user_pk).display_name == name
            assert db.scalar(select(func.count(Job.id))) == 0
    monkeypatch.setattr(cc, "_record", real)
    # Both were kept, and the worker loop records the change once the chain is free.
    assert len(cc._UNRECORDED) == 2
    assert cc.record_missed() == 1 and not cc._UNRECORDED
    with pg() as db:
        job = db.scalars(select(Job)).one()
        assert (job.source, job.status) == ("TERMINAL", "AWAITING_DECISION")
        assert job.old_cnic_lookup_hash == cnic_lookup(A)


def test_a_lost_answer_and_a_third_cnic_end_in_oracle_and_try_again_is_one_statement(pg, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle = FakeOracle()
    with pg() as db:
        connector, user, first, events = start(db, punches=3, in_oracle=oracle)
        elsewhere = punch(db, connector)
        oracle.hold(elsewhere, "3520299999999")  # A CNIC no change of the dashboard wrote.
        user_pk = user.id
        db.commit()
    oracle.lose_next_answer = True  # Oracle moved two punches; the answer never arrived.
    assert step(oracle).reason == "ORDS_UNAVAILABLE"
    with pg() as db:
        user = db.get(DeviceUser, user_pk)
        set_cnic(user, C)
        second = record(db, user, B)
        db.commit()
        assert db.get(Job, first.id).status == "SUPERSEDED"
        assert second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]
    drain(oracle)
    done = assert_counters(pg, second)
    assert done.status == "COMPLETED_WITH_ATTENTION"
    assert (done.total_items, done.oracle_updated, done.needs_review) == (4, 3, 1)
    assert [oracle.rows[event.event_uid]["cnic"] for event in events] == [C, C, C]
    assert [event_cnic(pg, event) for event in events] == [C, C, C]
    assert event_cnic(pg, elsewhere) == A
    with pg() as db:
        # "Try again now" on the one punch that needs a look: one UPDATE, whatever the number.
        row = db.get(Job, second.id)
        cc.retry(db, row, ADMIN)
        db.commit()
        [again] = [item for item in db.scalars(select(Item).where(Item.job_id == second.id)) if item.state == "PENDING"]
        assert (again.result_code, again.attempt_count, again.settled_at) == (None, 0, None)
    drain(oracle)
    assert assert_counters(pg, second).status == "COMPLETED_WITH_ATTENTION"
    assert event_cnic(pg, elsewhere) == A


def test_each_cnic_from_its_own_first_day_still_starts_from_the_cnic_index(pg):
    with pg() as db:
        connector, _user, job, _events = start(db)
        zkt_id = connector.zkt_device.id
        early = datetime(2026, 3, 1, 4, tzinfo=timezone.utc)
        late = datetime(2026, 9, 1, 4, tzinfo=timezone.utc)
        db.execute(insert(AttendanceEvent.__table__), [
            {
                "event_uid": f"{index:064x}", "connector_id": connector.id, "zkt_device_id": zkt_id,
                "device_serial": SERIAL, "user_id": "1034", "cnic_encrypted": "x",
                "cnic_lookup_hash": f"{index % 400:064x}", "device_event_time": early,
                "captured_at": early, "source": "DUMP_STARTUP", "ords_status": "ACKED",
                "identity_resolution_status": "RESOLVED", "manual_release_required": False,
                "raw_event": {}, "raw_punch": False, "clock_quality": "OK",
            }
            for index in range(4000)
        ])
        covered = [punch(db, connector, cnic=A, when=late), punch(db, connector, cnic=C, when=early)]
        punch(db, connector, cnic=A, when=early)  # Before the day A is covered from.
        job.from_date = date(2026, 6, 1)
        job.from_hashes = [cnic_lookup(A), cnic_lookup(C)]
        db.commit()
        db.execute(text("ANALYZE add_attendance_events"))
        statement = select(AttendanceEvent.id).where(*cc.job_punches(job))
        sql = str(statement.compile(dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}))
        plan = "\n".join(row[0] for row in db.execute(text("EXPLAIN " + sql)))
        assert "ix_add_attendance_events_cnic_lookup_hash" in plan and "Seq Scan" not in plan, plan
        assert cc.freeze(db, job) == 2
        db.commit()
        assert set(db.scalars(select(Item.attendance_event_id))) == {event.id for event in covered}
        # Oldest punch first.
        assert db.scalars(select(Item.attendance_event_id).order_by(Item.id)).all() == [
            covered[1].id, covered[0].id]


def test_a_cnic_changed_again_in_a_list_that_recorded_nothing_is_recorded_at_the_next_stable_list(pg):
    oracle = FakeOracle()
    with pg() as db:
        connector, _user, first, events = start(db, punches=1, in_oracle=oracle)
        snapshot(db, connector, [person(C)], stable=False)
        db.commit()
    assert not step(oracle).worked and not oracle.calls("changes")
    with pg() as db:
        held = db.get(Job, first.id)
        assert (held.status, held.wait_code) == ("WAITING_ORACLE", "CNIC_CHANGED_AGAIN")
        snapshot(db, db.get(type(connector), connector.id), [person(C)])
        db.commit()
        first, second = db.scalars(select(Job).order_by(Job.id)).all()
        assert (first.status, second.status, second.source) == (
            "SUPERSEDED", "AWAITING_DECISION", "TERMINAL")
        assert second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]
    assert oracle.rows[events[0].event_uid]["cnic"] == A


def test_a_refused_punch_is_set_aside_and_the_rest_is_corrected(pg, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 3)
    oracle = StubbornOracle(refused_400)
    with pg() as db:
        _connector, _user, job, events = start(db, punches=4, in_oracle=oracle)
    oracle.poison = events[1].event_uid
    assert step(oracle).reason == "ORACLE_REJECTED"
    done = run_until_finished(pg, oracle, job)
    assert_counters(pg, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and (done.oracle_updated, done.needs_review) == (3, 1)
    assert [event_cnic(pg, event) for event in events] == [B, A, B, B]
    assert [row.result_code for row in items_of(pg, job) if row.state == "NEEDS_REVIEW"] == ["ORACLE_FAILED"]


def test_a_user_update_whose_recording_was_lost_is_found_again(pg, monkeypatch):
    real = cc._record

    def lost(session, **_kwargs):
        raise RuntimeError("the recording was lost")

    with pg() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        user = user_of(db, connector)
        command = edit(db, connector, user, past_attendance="KEEP")
        monkeypatch.setattr(cc, "_record", lost)
        succeed(db, connector, command)
        db.commit()  # The user update itself is saved.
        command_pk, user_pk = command.id, user.id
    monkeypatch.setattr(cc, "_record", real)
    with pg() as db:
        assert db.get(DeviceUser, user_pk).cnic_lookup_hash == cnic_lookup(B)
        assert db.scalar(select(func.count(Job.id))) == 0
    forget_other_tests()  # As after a restart: nothing is kept in memory.
    assert cc.record_missed_commands() == 1
    assert cc.record_missed_commands() == 0
    with pg() as db:
        job = db.scalars(select(Job)).one()
        assert (job.source, job.status, job.decision, job.command_id) == (
            "OPERATOR_EDIT", "KEPT", "KEEP", command_pk)
        assert job.old_cnic_lookup_hash == cnic_lookup(A)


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
        # The request gives up on the held row (after the 400 ms of pg_api) and says so.
        with lock_waits_given_up(api.sessions) as given_up:
            refused(act(api, job, "decision", action="KEEP"), 409, "CNIC_CHANGE_BUSY")
        assert len(given_up) == 1
        holder.rollback()
    assert saved(api, job).status == "AWAITING_DECISION" and not api.published
    with api.sessions() as db:
        assert db.scalar(select(func.count(AuditEvent.id)).where(AuditEvent.action == "CNIC_CHANGE_DECIDED")) == 0
    # The same request, once the row is free.
    assert act(api, job, "decision", action="KEEP").json()["job"]["status"] == "KEPT"



def test_what_postgresql_cannot_store_or_compare_is_refused_not_a_server_error(pg_api):
    api = pg_api
    connector, job, _events = found_on_the_terminal(api)
    user = user_of(api.db, connector)
    api.db.commit()
    # A page cursor beyond the largest row ID, on the list and on one change.
    for url in (ROOT, f"{ROOT}/{job.job_id}"):
        for cursor in ("2147483648", "99999999999999999999"):
            refused(api.client.get(url, params={"cursor": cursor}), 422, "CNIC_CHANGE_INVALID_CURSOR")
        assert api.client.get(url, params={"cursor": "2147483647"}).status_code == 200
    # A NUL in an ID or a key.
    refused(api.client.get(f"{ROOT}/no%00such"), 404, "CNIC_CHANGE_NOT_FOUND")
    assert api.client.get(ROOT, params={"connector_id": "no\x00such"}).json() == {
        "rows": [], "next_cursor": None}
    assert api.client.get(f"{ROOT}/summary", params={"connector_id": "no\x00such"}).status_code == 200
    refused(
        api.client.get("/api/v2/devices/no%00such/users/x/past-cnics"), 404,
        "CNIC_CHANGE_DEVICE_NOT_FOUND",
    )
    refused(
        api.client.get(f"/api/v2/devices/{connector.connector_id}/users/no%00such/past-cnics"), 404,
        "CNIC_CHANGE_USER_NOT_FOUND",
    )
    bad_key = api.client.post(
        f"{ROOT}/{job.job_id}/decision", headers=api.headers,
        json={"action": "KEEP", "idempotency_key": "pg-key-\x00-0001"},
    )
    assert bad_key.status_code == 422
    assert saved(api, job).status == "AWAITING_DECISION"
    # And the person's own routes still work.
    assert api.client.get(
        f"/api/v2/devices/{connector.connector_id}/users/{user.user_key}/past-cnics"
    ).status_code == 200


# --------------------------------------------------------------------------
# Found by the independent verification, on real PostgreSQL
# --------------------------------------------------------------------------


def test_a_delivery_that_timed_out_before_oracle_was_asked_is_asked_again_not_called_unsent(
    pg, monkeypatch
):
    """The real delivery worker (claim_ords_batch, apply_ords_batch_results).

    A delivery POST with the old CNIC gets no answer and is given up 25 s
    before the CNIC question. Oracle answers "not here", then finishes that
    insert after all. The punch must not be settled as "not sent yet".
    """
    from zk_add import worker

    oracle = FakeOracle()
    with pg() as db:
        connector, _user, job, _events = start(db)
        zkt = connector.zkt_device  # What the delivery claim wants from the terminal.
        zkt.confirmed_serial = zkt.serial
        zkt.terminal_binding_state = "CONFIRMED"
        queued = punch(db, connector, status="PENDING")
        db.get(Job, job.id).next_attempt_at = utc_now() + timedelta(hours=1)  # Delivery goes first.
        db.commit()
    real_now = worker.utc_now
    monkeypatch.setattr(worker, "utc_now", lambda: real_now() - timedelta(seconds=25))
    claims = worker.claim_ords_batch(10)
    monkeypatch.setattr(worker, "utc_now", real_now)
    assert len(claims) == 1 and claims[0][1]["cnic"] == A
    row_id, _payload, connector_id, _retry = claims[0]
    # The client gave up after its timeout: no answer. Oracle is still working on the insert.
    worker.apply_ords_batch_results(
        claims, [], None, [(row_id, connector_id, None, None, "ReadTimeout", False)])
    with pg() as db:
        assert db.get(OrdsOutbox, row_id).status == "FAILED_RETRYABLE"
        db.get(Job, job.id).next_attempt_at = utc_now() - timedelta(seconds=1)
        db.commit()
    # The CNIC change asks Oracle, which has not committed the insert yet.
    drain(oracle)
    [item] = items_of(pg, job)
    waiting = assert_counters(pg, job)
    assert (item.state, waiting.status, event_cnic(pg, queued)) == ("PENDING", "RUNNING", A)
    # The insert Oracle was working on commits: the punch is there, with the old CNIC,
    # and the delivery retry finds it and counts the punch as delivered.
    with pg() as db:
        oracle.hold(db.get(AttendanceEvent, queued.id), A)
        db.get(OrdsOutbox, row_id).next_attempt_at = utc_now() - timedelta(seconds=1)
        db.commit()
    again = worker.claim_ords_batch(10)
    assert len(again) == 1 and again[0][1]["cnic"] == A
    worker.apply_ords_batch_results(again, [again[0][0]], None, [])
    with pg() as db:
        assert db.get(AttendanceEvent, queued.id).ords_status in cc.DELIVERED_STATUSES
    # Asked again, Oracle has it and corrects it: both sides end with the new CNIC.
    make_due(pg, job)
    drain(oracle)
    done = assert_counters(pg, job)
    assert (done.status, done.oracle_updated, done.local_updated) == ("COMPLETED", 1, 0)
    assert event_cnic(pg, queued) == B and oracle.rows[queued.event_uid]["cnic"] == B


def test_a_user_list_with_several_changes_waits_for_a_busy_audit_chain_only_once(pg):
    people = [("7", "1034", A), ("8", "1035", B), ("9", "1036", C)]
    new = {"1034": "3520255555555", "1035": "3520266666666", "1036": "3520277777777"}
    with pg() as db:
        connector = make_connector(db)
        snapshot(db, connector, [
            person(cnic, uid=uid, user_id=user_id) for uid, user_id, cnic in people])
        db.commit()
        connector_pk = connector.id
    with pg() as holder, pg() as db:
        holder.scalar(select(AuditChainHead).where(AuditChainHead.id == 1).with_for_update())
        db.execute(text("SET LOCAL lock_timeout = '500ms'"))
        connector = db.get(type(connector), connector_pk)
        started = time.monotonic()
        with lock_waits_given_up(pg) as given_up:
            snapshot(db, connector, [
                person(new[user_id], uid=uid, user_id=user_id) for uid, user_id, _cnic in people])
        waited = time.monotonic() - started
        assert db.scalar(text("SELECT 1")) == 1  # The list's transaction is whole.
        db.commit()
        holder.rollback()
    # The busy lock was tried once in this transaction, by the first change,
    # not once for each of the three. (No upper limit on the time: a busy
    # machine stretches it. The wait itself cannot be shorter than the 0.5 s.)
    assert len(given_up) == 1 and "add_audit_chain_head" in given_up[0]
    assert waited >= 0.45
    with pg() as db:
        for user_id, cnic in new.items():
            assert user_of(db, connector, user_id).cnic_lookup_hash == cnic_lookup(cnic)
        assert db.scalar(select(func.count(Job.id))) == 0
    # All three were kept, and the worker loop records them once the chain is free.
    assert len(cc._UNRECORDED) == 3 and cc.record_missed() == 3
    with pg() as db:
        assert db.scalar(
            select(func.count(Job.id)).where(Job.status == "AWAITING_DECISION")) == 3
    # The next list is another transaction: a change in it is recorded at once.
    with pg() as db:
        connector = db.get(type(connector), connector_pk)
        snapshot(db, connector, [
            person("3520288888888" if user_id == "1034" else new[user_id], uid=uid, user_id=user_id)
            for uid, user_id, _cnic in people])
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 4 and not cc._UNRECORDED


def listed(db, **scope) -> list[str]:
    """The changes under "needs a look"; the summary counts the very same ones."""
    rows = [row["job_id"] for row in cc.list_jobs(db, state="attention", **scope)["items"]]
    assert cc.summary(db, **scope)["counts"]["attention"] == len(rows)
    return rows


def test_a_correction_left_behind_is_listed_until_its_punches_are_corrected(pg):
    """The "needs a look" filter for a replaced correction, on PostgreSQL."""
    oracle = FakeOracle()
    with pg() as db:
        connector, user, first, events = start(db, punches=2, in_oracle=oracle)  # A -> B, queued.
        other, _user, kept, _events = start(
            db, connector=make_connector(db, mac="e0:72:a1:00:00:61", zone="LF-ZONE-SWAT-02",
                                         serial="PGB1261300061"))
        # Two changes on the machine that nobody answers: the queued correction is dropped.
        snapshot(db, connector, [person(C)])
        db.commit()
        snapshot(db, connector, [person("3520244444444")])
        db.commit()
        assert db.get(Job, first.id).wait_code == cc.LEFT_BEHIND
        assert listed(db) == [first.job_id]
        assert listed(db, connector_id=connector.connector_id) == [first.job_id]
        assert listed(db, connector_id=other.connector_id) == []
        # Its punches get another CNIC (corrected by other means): nothing is left to look at.
        for event in events:
            row = db.get(AttendanceEvent, event.id)
            row.cnic_encrypted, row.cnic_lookup_hash = encrypt_cnic(B), cnic_lookup(B)
        db.commit()
        assert listed(db) == []
    # A correction that never started, and the person has its old CNIC again:
    # those punches are where they belong, so there is nothing to look at.
    with pg() as db:
        connector = make_connector(db, mac="e0:72:a1:00:00:63", zone="LF-ZONE-SWAT-04",
                                   serial="PGB1261300063")
        _c, user, undone, _events = start(db, punches=2, in_oracle=oracle, connector=connector)
        snapshot(db, connector, [person(C)])  # B -> C on the machine takes it over, and waits.
        db.commit()
        assert listed(db) == []
        snapshot(db, connector, [person(A)])  # C -> A before anyone answered: back at A.
        db.commit()
        assert db.get(Job, undone.id).wait_code == cc.LEFT_BEHIND
        assert listed(db) == []
    drain(oracle)  # The other device's change finishes; nothing else is due.
    # A correction that had started: listed while a punch it chose is still under the CNIC it saw.
    with pg() as db:
        connector = make_connector(db, mac="e0:72:a1:00:00:62", zone="LF-ZONE-SWAT-03",
                                   serial="PGB1261300062")
        _c, user, started, events = start(db, punches=2, in_oracle=oracle, connector=connector)
    oracle.lose_next_answer = True
    step(oracle)
    with pg() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        record(db, user, B, decision="KEEP")
        db.commit()
        assert listed(db) == [started.job_id]
        assert "2 punches stay under the old CNIC" in cc.serialize(
            db.get(Job, started.id), db)["detail_text"]


def test_a_correction_stopped_by_a_different_person_is_listed_only_when_it_had_started(
    pg, monkeypatch
):
    """After "a different person now uses this ID": the card and the list, on PostgreSQL."""
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    different_person = "Do not use Past CNICs for them"
    # One that never started: nothing was sent to Oracle, so it needs no look.
    with pg() as db:
        connector, user, queued, untouched = start(db, punches=2, in_oracle=oracle)  # A -> B.
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        record(db, user, B, decision="KEEP")  # A different person now uses this ID.
        db.commit()
        assert db.get(Job, queued.id).wait_code == cc.LEFT_BEHIND
        assert different_person in cc.serialize(db.get(Job, queued.id), db)["detail_text"]
        assert listed(db) == []
    # One that had started, was paused and then replaced by changes nobody
    # answered. The last of them is answered "a different person".
    with pg() as db:
        connector = make_connector(db, mac="e0:72:a1:00:00:62", zone="LF-ZONE-SWAT-03",
                                   serial="PGB1261300062")
        _c, _user, paused, events = start(db, punches=3, in_oracle=oracle, connector=connector)
    assert step(oracle).worked  # One of three corrected.
    with pg() as db:
        connector = db.get(type(connector), connector.id)
        cc.pause(db, db.get(Job, paused.id), ADMIN)
        db.commit()
        snapshot(db, connector, [person(C)])
        db.commit()
        snapshot(db, connector, [person("3520244444444")])
        db.commit()
        said = cc.serialize(db.get(Job, paused.id), db)["detail_text"]
        assert said.endswith("2 punches stay under the old CNIC. Use Past CNICs to correct them.")
        assert listed(db) == [paused.job_id]
        last = db.scalars(select(Job).order_by(Job.id.desc())).first()
        cc.decide(db, last, "KEEP", None, ADMIN)
        db.commit()
        said = cc.serialize(db.get(Job, paused.id), db)["detail_text"]
        assert "Use Past CNICs" not in said and different_person in said
        assert "Oracle may already hold the new CNIC for some of them." in said
        assert listed(db) == [paused.job_id]
        assert listed(db, connector_id=connector.connector_id) == [paused.job_id]
    drain(oracle)
    assert sorted(oracle.rows[event.event_uid]["cnic"] for event in events) == [A, A, B]
    assert [oracle.rows[event.event_uid]["cnic"] for event in untouched] == [A, A]


def test_corrections_that_never_started_are_listed_by_whose_punches_and_their_start_date(pg):
    """The never-started half of "needs a look", on PostgreSQL. It is decided
    one change at a time and handed to the list's SQL as row IDs; the summary
    counts the very same ones."""
    oracle = FakeOracle()
    e = "3520255555555"
    # Ali (A) -> Bilal (B): "a different person". Bilal's correction B -> D is
    # taken over by the machine's D -> A (Ali is back) and dropped by A -> E.
    with pg() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        db.commit()
        for key, cnic, choice in (("edit-0001", B, "KEEP"), ("edit-0002", D, "UPDATE")):
            if cnic == D:
                for event in [punch(db, connector, cnic=B) for _ in range(2)]:
                    oracle.hold(event, B)
            succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=cnic, key=key,
                                        past_attendance=choice))
            db.commit()
        snapshot(db, connector, [person(A, "Ali")])
        db.commit()
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=e, key="edit-0003",
                                    past_attendance="UPDATE"))
        db.commit()
        bilal_fix = db.scalars(select(Job).order_by(Job.id)).all()[1]
        assert (bilal_fix.status, bilal_fix.wait_code) == ("SUPERSEDED", cc.LEFT_BEHIND)
        said = cc.serialize(bilal_fix, db)["detail_text"]
        assert said.startswith(
            "A newer CNIC change replaced this one, and an earlier one says "
            "the person who has this ID now is a different person.")
        assert "Use Past CNICs" not in said and "Do not use Past CNICs" in said
        assert listed(db) == []
    # A correction from 1 September (the ID was someone else's before),
    # paused before it started and replaced by the next change.
    with pg() as db:
        connector = make_connector(db, mac="e0:72:a1:00:00:62", zone="LF-ZONE-SWAT-03",
                                   serial="PGB1261300062")
        snapshot(db, connector, [person(A)])
        march = punch(db, connector, cnic=A, when=datetime(2026, 3, 10, 4, tzinfo=timezone.utc))
        september = punch(db, connector, cnic=A, when=datetime(2026, 9, 10, 4, tzinfo=timezone.utc))
        snapshot(db, connector, [person(B)])
        db.commit()
        dated = db.scalars(select(Job).where(Job.connector_id == connector.id)).one()
        cc.decide(db, dated, "UPDATE", date(2026, 9, 1), ADMIN)
        db.commit()
        cc.pause(db, dated, ADMIN)
        db.commit()
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=C, key="edit-0004",
                                    past_attendance="UPDATE"))
        db.commit()
        assert db.get(Job, dated.id).wait_code == cc.LEFT_BEHIND
        assert listed(db) == [dated.job_id]
        assert listed(db, connector_id=connector.connector_id) == [dated.job_id]
        # Its September punch is corrected (Past CNICs from 1 September does
        # that). Only the March punch is left under A: never its own.
        row = db.get(AttendanceEvent, september.id)
        row.cnic_encrypted, row.cnic_lookup_hash = encrypt_cnic(C), cnic_lookup(C)
        db.commit()
        assert listed(db) == []
        assert db.get(AttendanceEvent, march.id).cnic_lookup_hash == cnic_lookup(A)
