"""CNIC change: the worker when things around it go wrong.

A punch that is delivered while Oracle is being asked, a request that fails
the same way every time, a job that cannot be worked on, a database fault
that passes, and what the operator's "Try again now" costs. Every Oracle call
goes to the in-process Oracle of test_cnic_change.py; the CNICs are synthetic.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone
import json

import httpx
import pytest
from sqlalchemy import event as sa_event
from sqlalchemy import select
from sqlalchemy.exc import DataError, IntegrityError, InterfaceError, InternalError, OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError

from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    OTHER_SERIAL,
    FakeOracle,
    assert_counters,
    drain,
    event_cnic,
    items_of,
    make_connector,
    make_due,
    punch,
    reload_job,
    start,
    step,
)
from zk_add import cnic_change as cc
from zk_add.models import (
    AttendanceEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    OrdsOutbox,
)
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now


def outbox_of(db, event) -> OrdsOutbox:
    return db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id))


def item_of(sessions, job, event) -> Item:
    return next(row for row in items_of(sessions, job) if row.attendance_event_id == event.id)


def second_device(db, punches: int = 0, oracle: FakeOracle | None = None):
    """A change on another machine, recorded after the first."""
    other = make_connector(db, mac="e0:72:a1:00:00:71", zone="LF-ZONE-DIR-11", serial=OTHER_SERIAL)
    return start(db, punches=punches, in_oracle=oracle, connector=other)


# --------------------------------------------------------------------------
# A punch the delivery worker sends while Oracle is being asked
# --------------------------------------------------------------------------


def test_a_punch_delivered_while_oracle_is_asked_is_asked_again_not_called_done(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        queued = punch(db, connector, status="PENDING")
        db.commit()
    real = oracle._move

    def delivered_meanwhile(body, item):
        answer = real(body, item)  # Oracle does not have the punch yet.
        with store() as db:  # The delivery worker sends it and saves Oracle's 201.
            event, outbox = db.get(AttendanceEvent, queued.id), outbox_of(db, queued)
            event.ords_status = outbox.status = "ACKED"
            outbox.last_attempt_at = utc_now()
            event.oracle_confirmed_at = outbox.acknowledged_at = utc_now()
            oracle.hold(event, A)
            db.commit()
        return answer

    monkeypatch.setattr(oracle, "_move", delivered_meanwhile)
    step(oracle)
    # Not "will be sent with the new CNIC": it was sent, with the old one.
    waiting = assert_counters(store, job)
    assert waiting.status == "RUNNING" and (waiting.remaining, waiting.local_updated) == (1, 0)
    assert event_cnic(store, queued) == A and oracle.rows[queued.event_uid]["cnic"] == A
    left = item_of(store, job, queued)
    assert (left.state, left.result_code, left.attempt_count) == ("PENDING", "DELIVERED", 1)
    monkeypatch.setattr(oracle, "_move", real)
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and (done.oracle_updated, done.local_updated) == (1, 0)
    assert event_cnic(store, queued) == B and oracle.rows[queued.event_uid]["cnic"] == B


def test_a_delivery_tried_while_oracle_is_asked_leaves_the_punch_for_the_next_ask(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        queued = punch(db, connector, status="PENDING")
        db.commit()
    real = oracle._move

    def tried_meanwhile(body, item):
        answer = real(body, item)
        with store() as db:  # The delivery timed out: it may or may not have arrived.
            event, outbox = db.get(AttendanceEvent, queued.id), outbox_of(db, queued)
            event.ords_status = outbox.status = "FAILED_RETRYABLE"
            outbox.last_attempt_at = utc_now()
            db.commit()
        return answer

    monkeypatch.setattr(oracle, "_move", tried_meanwhile)
    step(oracle)
    assert event_cnic(store, queued) == A and item_of(store, job, queued).state == "PENDING"
    # Asked again half a minute after that try: the request that timed out may
    # still arrive in Oracle, so the punch is not given the new CNIC yet.
    monkeypatch.setattr(oracle, "_move", real)
    with store() as db:
        outbox_of(db, queued).last_attempt_at = utc_now() - timedelta(seconds=30)
        db.commit()
    make_due(store, job)
    step(oracle)
    assert event_cnic(store, queued) == A and item_of(store, job, queued).state == "PENDING"
    # Asked again long after the try, with no delivery in between: it really is not in Oracle.
    with store() as db:
        outbox_of(db, queued).last_attempt_at = utc_now() - cc._delivery_window() - timedelta(seconds=5)
        db.commit()
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.local_updated == 1 and event_cnic(store, queued) == B


@pytest.mark.parametrize("status,stamped", [
    ("ACKED", True), ("ACKED", False), ("ACKED_CHECK", True), ("ACKED_FIRMWARE", False),
    ("FIRMWARE_RECEIPT_UNVERIFIED", True), ("MEMBERSHIP_REVERIFYING", False),
])
def test_a_punch_counted_as_delivered_that_oracle_does_not_have_is_shown_not_rewritten(
    store, status, stamped
):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        missing = punch(db, connector, status=status)
        if stamped:  # Delivered an hour before Oracle was asked.
            missing.oracle_confirmed_at = utc_now() - timedelta(hours=1)
            outbox_of(db, missing).acknowledged_at = missing.oracle_confirmed_at
        db.commit()
    step(oracle)
    if not stamped:
        # Nobody wrote down when it was delivered: Oracle is asked once more first.
        left = item_of(store, job, missing)
        assert (left.state, left.result_code) == ("PENDING", "DELIVERED")
        make_due(store, job)
        step(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and done.local_updated == 0
    row = item_of(store, job, missing)
    assert (row.state, row.result_code) == ("NEEDS_REVIEW", "NOT_FOUND_IN_ORACLE")
    assert event_cnic(store, missing) == A  # The dashboard does not pretend it was corrected.
    with store() as db:
        detail = cc.job_detail(db, db.get(Job, job.id))
        assert detail["items"][0]["text"] == (
            "The dashboard has this punch as delivered, but Oracle does not have it. "
            "It was left alone. Ask IT to look at it."
        )
        assert detail["job"]["can"]["retry"] is True
        assert db.get(AttendanceEvent, missing.id).ords_status == status


# --------------------------------------------------------------------------
# One job never holds back the others
# --------------------------------------------------------------------------


def test_a_waiting_job_whose_punches_are_all_being_sent_is_not_claimed_on_every_tick(
    store, monkeypatch
):
    # A punch left alone is due again after minutes here, so a slow machine cannot reach it.
    monkeypatch.setattr(cc, "DEFER_DELAYS", (600,) * len(cc.DEFER_DELAYS))
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        busy = punch(db, connector, status="PENDING")
        db.commit()
    oracle.script.append(httpx.Response(503))
    assert step(oracle).reason == "ORDS_SERVER_ERROR"
    with store() as db:  # Oracle is down for the delivery worker too: it keeps trying this punch.
        outbox_of(db, busy).status = "IN_FLIGHT"
        db.commit()
    make_due(store, job)
    first = step(oracle)
    waiting = reload_job(store, job)
    assert len(oracle.calls("changes")) == 1  # Nothing could be asked.
    # Its wait for Oracle is over and its only punch is being sent: the card
    # no longer blames Oracle, it shows the progress.
    assert (waiting.status, waiting.wait_code, waiting.wait_message) == ("RUNNING", None, None)
    assert [event["status"] for event in first.events] == ["RUNNING"]
    with store() as db:
        card = cc.serialize(db.get(Job, job.id), db)
        assert (card["status_text"], card["waiting"]) == ("Correcting past attendance", None)
        assert card["detail_text"] == "0 of 1 punch corrected in Oracle."
    # Moved on to when the punch is due.
    assert ensure_utc(waiting.next_attempt_at) > utc_now()
    with store() as db:
        _c, _u, second, events = second_device(db, punches=1, oracle=oracle)
    ticks = [step(oracle) for _ in range(4)]
    assert [tick.job_id for tick in ticks if tick.job_id] == [second.job_id]  # Never the first.
    assert not [event for tick in ticks for event in tick.events if event["job_id"] == job.job_id]
    assert reload_job(store, second).status == "COMPLETED" and event_cnic(store, events[0]) == B
    assert reload_job(store, job).status == "RUNNING"


def test_due_jobs_take_turns_one_request_at_a_time(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    with store() as db:
        _c, _u, first, _e = start(db, punches=3, in_oracle=oracle)
        _c2, _u2, second, _e2 = second_device(db, punches=2, oracle=oracle)
    turns = [step(oracle).job_id for _ in range(5)]
    assert turns == [first.job_id, second.job_id, first.job_id, second.job_id, first.job_id]
    assert reload_job(store, first).status == reload_job(store, second).status == "COMPLETED"


def test_a_job_the_dashboard_cannot_work_on_is_set_back_and_the_others_go_on(store, monkeypatch, caplog):
    oracle = FakeOracle()
    with store() as db:
        _c, _u, broken, broken_events = start(db, punches=1, in_oracle=oracle)
        _c2, _u2, healthy, events = second_device(db, punches=1, oracle=oracle)
    real = cc.freeze

    def fails_for_one(session, job, **more):
        if job.id == broken.id:
            raise OverflowError("date value out of range")
        return real(session, job, **more)

    monkeypatch.setattr(cc, "freeze", fails_for_one)
    monkeypatch.setattr(cc, "backoff_seconds", lambda attempt: 600 * attempt)  # No race with the clock.
    set_back = step(oracle)  # Does not raise, and names the job in the log.
    assert not set_back.worked and f"job={broken.job_id}" in caplog.text
    held = reload_job(store, broken)
    assert (held.status, held.wait_code) == ("WAITING_ORACLE", "DASHBOARD_ERROR")
    assert ensure_utc(held.next_attempt_at) > utc_now() and held.lease_owner is None
    with store() as db:
        shown = cc.serialize(db.get(Job, broken.id), db)
        assert shown["status_text"] == "On hold" and shown["can"]["retry"] is True
        assert shown["detail_text"] == (
            "The dashboard could not work on this change just now. It will try again by itself."
        )
    drain(oracle)
    assert reload_job(store, healthy).status == "COMPLETED" and event_cnic(store, events[0]) == B
    # Tried again with a growing wait; once the fault is gone the job runs from its start.
    make_due(store, broken)
    step(oracle)
    assert reload_job(store, broken).attempt_count == 2
    monkeypatch.setattr(cc, "freeze", real)
    make_due(store, broken)
    drain(oracle)
    done = assert_counters(store, broken)
    assert done.status == "COMPLETED" and done.wait_code is None and done.oracle_updated == 1
    assert event_cnic(store, broken_events[0]) == B


# --------------------------------------------------------------------------
# A request that fails the same way every time
# --------------------------------------------------------------------------


class StubbornOracle(FakeOracle):
    """Oracle fails or refuses every request that names one certain punch."""

    def __init__(self, answer):
        super().__init__()
        self.poison: str | None = None
        self.answer = answer

    def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        if request.url.path.endswith("/changes") and any(
            item["event_uid"] == self.poison for item in body["items"]
        ):
            self.requests.append((request.method, "changes", body, dict(request.headers)))
            return self.answer()
        return super().__call__(request)


def failed_500() -> httpx.Response:
    return httpx.Response(500, json={
        "success": False, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": -1, "failure_line": 77})


def refused_400() -> httpx.Response:
    return httpx.Response(400, json={"success": False, "error_code": "INVALID_ITEM"})


def run_until_finished(sessions, oracle, job, limit: int = 60) -> Job:
    """Every wait is skipped; stops when the job has finished."""
    for _ in range(limit):
        step(oracle)
        current = reload_job(sessions, job)
        if current.status in {"COMPLETED", "COMPLETED_WITH_ATTENTION"}:
            return current
        make_due(sessions, job)
    raise AssertionError(f"the job did not finish: {current.status} {current.wait_code}")


def test_a_punch_oracle_fails_on_every_time_does_not_block_the_punches_behind_it(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle = StubbornOracle(failed_500)
    with store() as db:
        _c, _u, job, events = start(db, punches=5, in_oracle=oracle)
    oracle.poison = events[2].event_uid
    assert step(oracle).worked  # The first two punches.
    # The request with the third punch fails; three times it is the same request.
    for attempt in (1, 2, 3):
        assert step(oracle).reason == "ORDS_SERVER_ERROR"
        waiting = reload_job(store, job)
        assert waiting.status == "WAITING_ORACLE" and waiting.attempt_count == attempt
        assert waiting.wait_message == "Oracle reported a problem (code -1, line 77)."
        make_due(store, job)
    marks = {row.attendance_event_id: row.result_code for row in items_of(store, job)}
    assert marks[events[2].id] == marks[events[3].id] == "ASK_ALONE" and marks[events[4].id] is None
    # The punch behind them goes first; then the two are asked one by one.
    assert step(oracle).worked
    assert [item["event_uid"] for item in oracle.calls("changes")[-1]["items"]] == [events[4].event_uid]
    done = run_until_finished(store, oracle, job)
    assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and (done.oracle_updated, done.needs_review) == (4, 1)
    states = {row.attendance_event_id: (row.state, row.result_code) for row in items_of(store, job)}
    assert states[events[2].id] == ("NEEDS_REVIEW", "ORACLE_FAILED")
    assert [event_cnic(store, event) for event in events] == [B, B, A, B, B]
    # Asked alone, the punch was tried for as long as a punch that is being sent.
    alone = [
        body for body in oracle.calls("changes")
        if [item["event_uid"] for item in body["items"]] == [events[2].event_uid]
    ]
    assert len(alone) == cc.DEFER_LIMIT + 1
    with store() as db:
        detail = cc.job_detail(db, db.get(Job, job.id))
        assert detail["items"][0]["text"] == "Oracle could not correct this punch. Try again later."
        assert detail["job"]["can"]["retry"] is True
        # Oracle is repaired: "Try again now" finishes it.
        oracle.poison = None
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED" and event_cnic(store, events[2]) == B


def test_a_punch_oracle_refuses_is_set_aside_without_waiting_for_the_operator(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 3)
    oracle = StubbornOracle(refused_400)
    with store() as db:
        _c, _u, job, events = start(db, punches=5, in_oracle=oracle)
    oracle.poison = events[1].event_uid
    assert step(oracle).reason == "ORACLE_REJECTED"
    going = reload_job(store, job)
    # A refusal repeats, so the same request is not sent again: each punch is asked alone,
    # after a short wait and without "Try again now".
    assert going.status == "RUNNING" and going.wait_code is None and going.next_attempt_at is not None
    assert {row.result_code for row in items_of(store, job)[:3]} == {"ASK_ALONE"}
    done = run_until_finished(store, oracle, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and (done.oracle_updated, done.needs_review) == (4, 1)
    assert item_of(store, job, events[1]).result_code == "ORACLE_FAILED"
    assert [event_cnic(store, event) for event in events] == [B, A, B, B, B]
    # The refused punch was asked exactly twice: in the first request and once alone.
    asked = [body for body in oracle.calls("changes")
             if events[1].event_uid in [item["event_uid"] for item in body["items"]]]
    assert [len(body["items"]) for body in asked] == [3, 1]


def test_a_refusal_of_a_single_punch_still_waits_for_the_operator_first(store):
    oracle = StubbornOracle(refused_400)
    with store() as db:
        _c, _u, job, events = start(db, punches=1, in_oracle=oracle)
    oracle.poison = events[0].event_uid
    assert step(oracle).reason == "ORACLE_REJECTED"
    waiting = reload_job(store, job)
    assert (waiting.status, waiting.wait_code, waiting.next_attempt_at) == (
        "WAITING_ORACLE", "ORACLE_REJECTED", None)
    with store() as db:
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
    step(oracle)  # Refused again: the punch is shown, the job is finished.
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and len(oracle.calls("changes")) == 2
    assert item_of(store, job, events[0]).result_code == "ORACLE_FAILED"


def test_a_failure_that_is_not_about_the_request_never_sets_a_punch_aside(store):
    oracle = FakeOracle()
    with store() as db:
        _c, _u, job, events = start(db, punches=2, in_oracle=oracle)
    for _ in range(8):  # Oracle is down, or a proxy answers for it.
        oracle.script.append(httpx.Response(503, text="<html>down</html>"))
        assert step(oracle).reason == "ORDS_SERVER_ERROR"
        make_due(store, job)
    assert {(row.state, row.result_code) for row in items_of(store, job)} == {("PENDING", None)}
    assert [len(body["items"]) for body in oracle.calls("changes")] == [2] * 8
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED"


def test_an_answer_with_a_list_or_an_object_where_a_word_belongs_is_only_unreadable(store):
    oracle = FakeOracle()
    with store() as db:
        _c, _u, job, events = start(db, punches=1, in_oracle=oracle)
    uid = events[0].event_uid
    for results in (
        [{"event_uid": [uid], "state": "UPDATED"}],
        [{"event_uid": uid, "state": ["UPDATED"]}],
        [{"event_uid": {"is": uid}, "state": {"is": "UPDATED"}}],
    ):
        oracle.script.append(httpx.Response(200, json={"success": True, "results": results}))
        answer = step(oracle)  # No TypeError: the job waits and tries again.
        assert answer.reason == "ORDS_MALFORMED_RESPONSE"
        assert reload_job(store, job).lease_owner is None
        make_due(store, job)
    assert event_cnic(store, events[0]) == A
    with store() as db:  # The same answer every time: after the third the punch is on its own.
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED"


# --------------------------------------------------------------------------
# A database fault that passes
# --------------------------------------------------------------------------


class Fault(Exception):
    def __init__(self, sqlstate: str | None):
        super().__init__(sqlstate or "connection lost")
        self.sqlstate = sqlstate


@pytest.mark.parametrize("error,passing", [
    (OperationalError("UPDATE", {}, Fault("40P01")), True),   # A deadlock.
    (OperationalError("UPDATE", {}, Fault("40001")), True),
    (OperationalError("UPDATE", {}, Fault("55P03")), True),   # A lock ran out of time.
    (OperationalError("UPDATE", {}, Fault("57P01")), True),   # The database is restarting.
    (OperationalError("UPDATE", {}, Fault("08006")), True),   # The connection dropped.
    (OperationalError("UPDATE", {}, Fault("53300")), True),   # Too many connections.
    (OperationalError("UPDATE", {}, Fault(None)), True),
    (InterfaceError("UPDATE", {}, Fault(None)), True),
    (PoolTimeoutError("no free connection"), True),
    (IntegrityError("UPDATE", {}, Fault("23505")), False),
    (DataError("UPDATE", {}, Fault("22001")), False),
    (InternalError("UPDATE", {}, Fault("P0001")), False),     # A delivery guard said no.
    (RuntimeError("anything else"), False),
])
def test_which_database_faults_pass_by_themselves(error, passing):
    assert cc._passing_fault(error) is passing


def test_a_passing_database_fault_leaves_the_punch_pending_not_for_the_operator(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        _c, _u, job, events = start(db, punches=2, in_oracle=oracle)
    real = cc._apply_item

    def deadlock_on_one(session, job_row, item, state, code, now, **more):
        if item.attendance_event_id == events[1].id:
            raise OperationalError("UPDATE add_attendance_events", {}, Fault("40P01"))
        return real(session, job_row, item, state, code, now, **more)

    monkeypatch.setattr(cc, "_apply_item", deadlock_on_one)
    step(oracle)
    going = assert_counters(store, job)
    assert going.status == "RUNNING" and (going.oracle_updated, going.needs_review, going.remaining) == (1, 0, 1)
    left = item_of(store, job, events[1])
    assert (left.state, left.result_code, left.attempt_count) == ("PENDING", "UPDATED_IN_ORACLE", 1)
    assert event_cnic(store, events[1]) == A and oracle.rows[events[1].event_uid]["cnic"] == B
    # The database is back: the worker finishes it by itself, and it counts as corrected.
    monkeypatch.setattr(cc, "_apply_item", real)
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and (done.oracle_updated, done.oracle_already) == (2, 0)
    assert event_cnic(store, events[1]) == B


# --------------------------------------------------------------------------
# "Try again now" and the start date
# --------------------------------------------------------------------------


def test_try_again_resets_every_punch_in_one_statement(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        others = [punch(db, connector) for _ in range(3)]
        mismatch, busy, fine = punch(db, connector), punch(db, connector, status="IN_FLIGHT"), punch(db, connector)
        for event in others:
            oracle.hold(event, C)
        oracle.hold(mismatch, A, serial=OTHER_SERIAL)
        oracle.hold(fine, A)
        db.commit()
    step(oracle)
    with store() as db:
        left = db.scalar(select(Item).where(Item.attendance_event_id == busy.id))
        left.result_code = "ASK_ALONE"  # A note on a pending punch.
        db.commit()
        statements: list[str] = []

        def seen(_conn, _cursor, statement, _parameters, _context, _many):
            statements.append(statement)

        sa_event.listen(db.get_bind(), "before_cursor_execute", seen)
        try:
            cc.retry(db, db.get(Job, job.id), ADMIN)
            db.commit()
        finally:
            sa_event.remove(db.get_bind(), "before_cursor_execute", seen)
    on_items = [text for text in statements if "add_cnic_change_items" in text]
    assert len([text for text in on_items if text.lstrip().startswith("UPDATE")]) == 1
    # No punch is loaded: only the counters are read.
    assert all("count(" in text.lower() for text in on_items if text.lstrip().startswith("SELECT"))
    rows = {row.attendance_event_id: row for row in items_of(store, job)}
    for event in others:
        row = rows[event.id]
        assert (row.state, row.result_code, row.attempt_count, row.settled_at) == ("PENDING", None, 0, None)
    assert (rows[mismatch.id].state, rows[mismatch.id].result_code) == ("NEEDS_REVIEW", "SOURCE_MISMATCH")
    assert rows[mismatch.id].settled_at is not None
    assert (rows[busy.id].state, rows[busy.id].result_code, rows[busy.id].attempt_count) == (
        "PENDING", "ASK_ALONE", 0)
    assert rows[fine.id].state == "ORACLE_UPDATED"
    again = assert_counters(store, job)
    assert again.status == "RUNNING" and again.remaining == 4 and again.needs_review == 1


def test_a_start_date_before_2000_or_after_today_is_refused(store):
    with store() as db:
        connector, user, job, _events = start(db, decision="PENDING")
        punch(db, connector, cnic=C)
        db.commit()
        [group] = cc.past_cnics(db, user)
        today = utc_now().astimezone(cc.PKT).date()
        for bad in (date(1, 1, 1), date(1999, 12, 31), today + timedelta(days=1)):
            with pytest.raises(cc.CnicChangeError) as refused:
                cc.decide(db, job, "UPDATE", bad, ADMIN)
            assert refused.value.code == "CNIC_CHANGE_INVALID_DATE"
            assert refused.value.message == "Choose a start date from the year 2000 up to today."
            with pytest.raises(cc.CnicChangeError) as refused:
                cc.start_manual(db, user, group["group_token"], bad, ADMIN)
            assert refused.value.code == "CNIC_CHANGE_INVALID_DATE"
        assert db.get(Job, job.id).status == "AWAITING_DECISION"
        assert cc.decide(db, job, "UPDATE", date(2000, 1, 1), ADMIN).status == "QUEUED"
        db.commit()


def test_the_first_day_of_the_calendar_cannot_stop_the_worker(store):
    assert cc._pakistan_day_start(date(1, 1, 1)) == datetime.min.replace(tzinfo=timezone.utc)
    assert cc._pakistan_day_start(date(2026, 11, 20)) == datetime(2026, 11, 19, 19, tzinfo=timezone.utc)
    oracle = FakeOracle()
    with store() as db:
        _c, _u, job, events = start(db, punches=1, in_oracle=oracle)
        db.get(Job, job.id).from_date = date(1, 1, 1)  # Saved before the date was checked.
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED" and event_cnic(store, events[0]) == B


# --------------------------------------------------------------------------
# Oracle holds back on purpose (HR's job is running, or the rows are in use)
# --------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("sqlcode", "code"),
    [(-20953, "ORACLE_HR_SYNC_RUNNING"), (-54, "ORACLE_ROWS_BUSY"), (-20951, "ORACLE_ROWS_BUSY")],
)
def test_oracle_holding_back_on_purpose_is_asked_again_in_seconds_and_blames_no_punch(
    store, sqlcode, code
):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
    answer = {"success": False, "error_code": "CNIC_CHANGE_FAILED",
              "oracle_sqlcode": sqlcode, "failure_line": 12}
    # More times than a failing request is allowed before its punches are asked one by one.
    for _ in range(6):
        oracle.script.append(httpx.Response(500, json=answer))
        assert step(oracle).reason == code
        waiting = reload_job(store, job)
        assert (waiting.status, waiting.wait_code) == ("WAITING_ORACLE", code)
        assert waiting.wait_message == cc.WAIT_TEXT[code]
        # From the moment the failure was saved: the same clock reading sets both.
        delay = (ensure_utc(waiting.next_attempt_at) - ensure_utc(waiting.updated_at)).total_seconds()
        assert delay == cc.QUICK_RETRY_SECONDS  # Seconds, never the doubling back-off.
        make_due(store, job, age_items=False)
    # No punch was blamed: none set aside, none marked to be asked on its own.
    rows = items_of(store, job)
    assert [(row.state, row.result_code, row.attempt_count) for row in rows] == [("PENDING", None, 0)] * 2
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.wait_code is None
    assert [event_cnic(store, event) for event in events] == [B, B]
    # Both punches went in one request again: the batch was never split.
    assert len(oracle.calls("changes")[-1]["items"]) == 2


def test_many_quick_tries_in_a_row_fall_back_to_the_usual_back_off(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
    answer = {"success": False, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": -20953}
    for _ in range(cc.QUICK_RETRY_LIMIT + 2):
        oracle.script.append(httpx.Response(500, json=answer))
        step(oracle)
        make_due(store, job, age_items=False)
    oracle.script.append(httpx.Response(500, json=answer))
    step(oracle)
    waiting = reload_job(store, job)
    delay = (ensure_utc(waiting.next_attempt_at) - ensure_utc(waiting.updated_at)).total_seconds()
    assert delay > cc.QUICK_RETRY_SECONDS + 5


def test_an_ordinary_oracle_failure_is_not_a_quick_retry(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
    oracle.script.append(httpx.Response(500, json={
        "success": False, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": -1, "failure_line": 7}))
    assert step(oracle).reason == "ORDS_SERVER_ERROR"
