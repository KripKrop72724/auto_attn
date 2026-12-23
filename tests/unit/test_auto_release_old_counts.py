"""The automatic release panel never shows an old count as the state of things now.

A count of the held punches that ran out of time used to throw away every
other figure counted in the same step, and the note about it was wiped by the
next clean step of the worker: the panel then showed figures of hours ago as
if they were new. The held punches are also counted one status at a time, so
the count can use the index of held punches.

Runs on SQLite and, when ADD_SAFE_REPAIR_TEST_DATABASE_URL is set, on PostgreSQL.
"""

from __future__ import annotations

from datetime import timedelta

import pytest
from sqlalchemy import event, func, select
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import OperationalError

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_repair import repair_store as repair_store  # noqa: F401 - fixture
from test_unknown_identity_auto_release import (
    backend as backend,  # noqa: F401 - fixture
    client_for,
    state,
    unknown_punches,
)
from zk_add import attendance_unknown_auto_release as auto
from zk_add.attendance_cnic_link import held_synced_cnic_expression, held_synced_punches
from zk_add.models import AttendanceEvent, UnknownIdentityAutoRelease as State
from zk_add.time_utils import utc_now


class Canceled(Exception):
    sqlstate = "57014"


class Broken(Exception):
    sqlstate = "42P01"


def switch_off(sessions):
    """Counts run while the release is OFF too; no batch in the way."""
    with sessions() as db:
        auto._ensure(db).enabled = False
        db.commit()
        return db.get_bind()


def count_fails(engine, error):
    """Make only the count of all held punches fail. It is the only one that adds up the two held statuses."""
    seen = []

    def fail(_conn, _cursor, statement, _parameters, _context, _executemany):
        if "UNION ALL" in statement and "count(" in statement:
            seen.append(statement)
            raise OperationalError(statement, {}, error)

    event.listen(engine, "before_cursor_execute", fail)
    return seen, lambda: event.remove(engine, "before_cursor_execute", fail)


def test_held_synced_punches_are_the_ones_of_the_filter(backend):
    sessions = backend
    ids = unknown_punches(sessions, 6)
    with sessions() as db:
        db.get(AttendanceEvent, ids[1]).ords_status = "WAITING_FOR_SNAPSHOT"
        db.get(AttendanceEvent, ids[2]).ords_status = "QUARANTINED_IDENTITY_REUSE"
        db.get(AttendanceEvent, ids[3]).user_id = "nobody-on-the-machine"
        db.commit()
        wanted = set(db.scalars(select(AttendanceEvent.id).where(held_synced_cnic_expression())))
        held = held_synced_punches(AttendanceEvent.id)
        rows = list(db.scalars(select(held.c.id)))
        assert db.scalar(select(func.count()).select_from(held)) == len(rows)
    assert set(rows) == wanted == {ids[0], ids[1], ids[4], ids[5]}
    assert len(rows) == len(wanted)


def test_each_held_status_is_written_into_the_sql():
    held = held_synced_punches(AttendanceEvent.id)
    sql = str(select(func.count()).select_from(held).compile(
        dialect=postgresql.dialect(), compile_kwargs={"render_postcompile": True},
    ))
    assert "ords_status = 'BLOCKED_IDENTITY'" in sql
    assert "ords_status = 'WAITING_FOR_SNAPSHOT'" in sql


def test_a_backlog_count_that_times_out_keeps_the_other_figures_new(backend):
    sessions = backend
    unknown_punches(sessions, 3)
    engine = switch_off(sessions)
    earlier = utc_now() - timedelta(hours=10)
    with sessions() as db:
        assert auto.refresh_counts(db, now=earlier, force=True) is True
        db.commit()
    seen, stop = count_fails(engine, Canceled("canceling statement due to statement timeout"))
    try:
        assert auto.tick() == "OFF"
    finally:
        stop()
    assert len(seen) == 1
    row = state(sessions)
    assert row.count_failures == 1 and row.last_error_code == "COUNT_BUSY"
    assert row.backlog_count == 3
    with sessions() as db:
        body = auto.status(db)
    # Only the figure that could not be counted is old, and it says so.
    assert body["backlog"]["old"] is True and body["backlog"]["counted_at"] is not None
    assert body["progress"]["old"] is False
    assert body["rate_per_min"] == 0 and body["eta_minutes"] is None

    with sessions() as db:
        assert auto.refresh_counts(db, force=True) is True
        db.commit()
        body = auto.status(db)
    row = state(sessions)
    assert row.count_failures == 0 and row.last_error_code is None
    assert body["backlog"]["old"] is False


def test_a_real_fault_of_the_count_is_still_raised(backend):
    sessions = backend
    unknown_punches(sessions, 1)
    engine = switch_off(sessions)
    _seen, stop = count_fails(engine, Broken("relation does not exist"))
    try:
        with sessions() as db, pytest.raises(OperationalError):
            auto.refresh_counts(db, force=True)
    finally:
        stop()


def test_status_says_when_the_numbers_are_old(backend):
    sessions = backend
    unknown_punches(sessions, 2)
    switch_off(sessions)
    now = utc_now()

    def counted(minutes, *, failures):
        with sessions() as db:
            auto.refresh_counts(db, now=now - timedelta(minutes=minutes), force=True)
            db.get(State, 1).count_failures = failures
            db.commit()
            # The next clean step of the worker has wiped the note of the failed count.
            assert db.get(State, 1).last_error_code is None
            return auto.status(db, now=now)

    fresh = counted(4, failures=1)
    assert fresh["backlog"]["old"] is False and fresh["progress"]["old"] is False
    assert fresh["last_error_code"] is None and fresh["rate_per_min"] == 0

    old = counted(600, failures=3)
    assert old["backlog"]["old"] is True and old["progress"]["old"] is True
    assert old["last_error_code"] == "COUNT_BUSY" and old["last_error_at"]
    # Never "0 per minute" or a finish time from figures of ten hours ago.
    assert old["rate_per_min"] is None and old["eta_minutes"] is None


def test_no_finish_time_from_an_old_number_of_punches(backend):
    sessions = backend
    unknown_punches(sessions, 2)
    switch_off(sessions)
    now = utc_now()
    with sessions() as db:
        auto.refresh_counts(db, now=now, force=True)
        row = db.get(State, 1)
        row.stats = {**row.stats, "confirmed_last_hour": 60}
        db.commit()
        assert auto.status(db, now=now)["eta_minutes"] == 2
        # Only the number of held punches is old: the speed is still known.
        row.backlog_counted_at = now - timedelta(hours=10)
        db.commit()
        body = auto.status(db, now=now)
    assert body["rate_per_min"] == 1 and body["progress"]["old"] is False
    assert body["backlog"]["old"] is True and body["eta_minutes"] is None


def test_the_button_counts_the_same_punches_per_device(backend):
    sessions = backend
    ids = unknown_punches(sessions, 3)
    with sessions() as db:
        db.get(AttendanceEvent, ids[1]).ords_status = "WAITING_FOR_SNAPSHOT"
        db.commit()
        client, _headers = client_for(db)
        body = client.get("/api/v2/attendance-direct-ords/unknown-synced").json()
    assert body["count"] == 3 and [row["count"] for row in body["devices"]] == [3]
