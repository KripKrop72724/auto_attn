"""CNIC change: the punches a correction left behind (docs/cnic-change-leftovers.md).

Rule 1: Oracle is asked about every delivered punch of the person, also one
the dashboard has without a CNIC or with the new one already. Rule 4: a
finished card says how many punches Oracle still has under the old CNIC.
Every Oracle call goes to the in-process Oracle of test_cnic_change.py; the
CNICs are synthetic. The last tests need PostgreSQL (its delivery guards).
"""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone
import logging
import time
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import func, select, text, update

from test_cnic_change import OTHER_SERIAL, SERIAL
from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    D,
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
    reload_job,
    set_cnic,
    snapshot,
    start,
    step,
    user_of,
)
from test_cnic_change_postgres import pg as pg  # noqa: F401  (a fixture)
from test_cnic_change_verified import attention, card
from zk_add import cnic_change as cc
from zk_add.crypto import cnic_lookup, encrypt_cnic
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision,
    AttendanceRecoveryItem,
    AttendanceRecoveryJob,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    DeviceUser,
    OrdsOutbox,
)
from zk_add.settings import settings
from zk_add.terminal_change import of_other_terminal
from zk_add.time_utils import ensure_utc, utc_now


MARCH = datetime(2026, 3, 10, 4, tzinfo=timezone.utc)
SEPTEMBER = datetime(2026, 9, 10, 4, tzinfo=timezone.utc)


def released(db, connector, sent: str, *, status: str = "ACKED", outbox: str | None = None, **more):
    """A held punch without a CNIC that a direct release sent (or is sending) with ``sent``."""
    event = punch(db, connector, cnic=None, status="BLOCKED_IDENTITY", manual=True, **more)
    recovery = AttendanceRecoveryJob(
        action="DIRECT_ORDS", actor=ADMIN, reason="synthetic release", candidate_digest="0" * 64,
        idempotency_key=f"release-{uuid4().hex}",
    )
    db.add(recovery)
    db.flush()
    item = AttendanceRecoveryItem(
        job_id=recovery.id, source_kind="ATTENDANCE", source_ref=event.event_uid,
        connector_id=connector.id, attendance_event_id=event.id, expected_state_digest="0" * 64,
        lane="IDENTITY",
        result={"oracle_verified_payload_digest": "1" * 64, "oracle_content_token": "synthetic"},
    )
    db.add(item)
    db.flush()
    db.add(AttendanceForceReleaseDecision(
        item_id=item.id, attendance_event_id=event.id, job_id=recovery.id, actor=ADMIN,
        reason_encrypted="x", proof={"cnic_source": "PUNCH_TIME_HISTORY", "sent_cnic_hash": cnic_lookup(sent)},
        prior_state_encrypted="x", payload_encrypted="x", payload_digest="1" * 64,
        operation_id=str(uuid4()),
    ))
    db.flush()
    event.ords_status = status
    if status == "ACKED":
        event.oracle_confirmed_at = utc_now() - timedelta(hours=1)
    db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id)).status = outbox or status
    db.flush()
    assert event.ords_status == status and event.manual_release_required
    return event


def oracle_cnic(oracle: FakeOracle, event) -> str:
    return oracle.rows[event.event_uid]["cnic"]


def chosen(sessions, job) -> dict[int, Item]:
    return {item.attendance_event_id: item for item in items_of(sessions, job)}


def asked(oracle: FakeOracle) -> list[tuple[str, str, set[str], int]]:
    """(serial, user ID, old CNICs, punches) of every request, in order."""
    return [
        (body["device_serial"], body["user_id"], {item["old_cnic"] for item in body["items"]},
         len(body["items"]))
        for body in oracle.calls("changes")
    ]


# --------------------------------------------------------------------------
# Rule 1: every delivered punch of the person
# --------------------------------------------------------------------------


def test_oracle_is_asked_about_delivered_punches_the_dashboard_cannot_answer_for(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, own = start(db, punches=2, in_oracle=oracle)
        was_released = released(db, connector, A)
        shown_as_new = punch(db, connector, cnic=B)  # Changed before this feature existed.
        for event in (was_released, shown_as_new):
            oracle.hold(event, A)
        right = {
            "released with the new CNIC": (released(db, connector, B), B),
            "released with another CNIC": (released(db, connector, D), D),
            "made after the change": (punch(db, connector, cnic=B), B),
        }
        for event, cnic in right.values():
            oracle.hold(event, cnic)
        punch(db, connector, cnic=B)  # Delivered, says the dashboard; Oracle does not have it.
        held = punch(db, connector, cnic=None, status="BLOCKED_IDENTITY", manual=True)
        other = punch(db, connector, cnic=C)
        oracle.hold(other, A)  # Saved with a CNIC that is neither: never asked about.
        db.commit()
    first = step(oracle)
    assert first.worked and first.status == "RUNNING"
    # The punches known to be under the old CNIC go first, in a request of their own.
    assert asked(oracle) == [(SERIAL, "1034", {A}, 2)]
    with store() as db:
        running = card(db, job)
        assert running["status"] == "RUNNING"  # Not finished: Oracle is still to be asked.
        assert running["counts"] == {
            "total": 2, "updated": 2, "already": 0, "not_sent_yet": 0, "attention": 0,
            "remaining": 0, "checking": 6}
        assert running["progress_percent"] == 100
        assert running["detail_text"] == (
            "2 of 2 punches corrected in Oracle. 6 more punches to check in Oracle.")
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and (done.total_items, done.oracle_updated) == (4, 4)
    assert asked(oracle)[1:] == [(SERIAL, "1034", {A}, 6)]
    # Corrected in Oracle, and on the dashboard.
    for event in (*own, was_released, shown_as_new):
        assert oracle_cnic(oracle, event) == B and event_cnic(store, event) == B
    # Everything else was taken out again without a word, and nothing changed on it.
    assert set(chosen(store, job)) == {event.id for event in (*own, was_released, shown_as_new)}
    for event, cnic in right.values():
        assert oracle_cnic(oracle, event) == cnic
    assert oracle_cnic(oracle, other) == A and event_cnic(store, other) == C
    with store() as db:
        assert db.get(AttendanceEvent, right["released with the new CNIC"][0].id).cnic_encrypted is None
        assert db.get(AttendanceEvent, held.id).cnic_encrypted is None
        gave = db.get(AttendanceEvent, was_released.id)
        assert gave.ords_status == "ACKED" and gave.manual_release_required
        assert gave.identity_repair_reason == "CNIC_CHANGE" and gave.cnic_last4 == B[-4:]
        finished = card(db, job)
        assert finished["counts"]["checking"] == 0
        assert finished["detail_text"] == "4 punches corrected in Oracle."
        assert cc.job_detail(db, db.get(Job, job.id))["items"] == []
        # The terminal's own record of that punch still says the old CNIC: explained.
        assert cc.explains_older_cnic(db, gave, cnic_lookup(A))


def test_only_check_items_and_none_to_correct(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        for _ in range(3):
            oracle.hold(punch(db, connector, cnic=B), B)
        db.commit()
        cc.freeze(db, job)
        job.status = "RUNNING"
        db.commit()
        waiting = card(db, job)
        assert waiting["counts"]["checking"] == 3 and waiting["counts"]["total"] == 0
        assert waiting["progress_percent"] == 0
        assert waiting["detail_text"] == "3 punches of this person to check in Oracle."
    steps = drain(oracle)
    assert [event["status"] for current in steps for event in current.events] == ["COMPLETED"]
    done = assert_counters(store, job)
    assert (done.status, done.total_items) == ("COMPLETED", 0) and items_of(store, job) == []
    with store() as db:
        assert card(db, job)["detail_text"] == "No past punches needed correcting."


def test_an_answer_that_was_lost_still_gives_the_released_punch_its_cnic(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        lost, new_already = released(db, connector, A), released(db, connector, B)
        oracle.hold(lost, A)
        oracle.hold(new_already, D)
        db.commit()
    oracle.lose_next_answer = True
    step(oracle)
    assert oracle_cnic(oracle, lost) == B and event_cnic(store, lost) is None
    waiting = reload_job(store, job)
    assert waiting.status == "WAITING_ORACLE" and waiting.remaining == waiting.total_items == 0
    assert {item.result_code for item in items_of(store, job)} == {"CHECK+ASKED"}
    make_due(store, job)
    drain(oracle)  # Oracle answers ALREADY for the repeat.
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and (done.total_items, done.oracle_already) == (1, 1)
    assert event_cnic(store, lost) == B and event_cnic(store, new_already) is None


def test_a_punch_without_a_serial_is_asked_under_the_machines_serial_and_as_unknown(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        named = punch(db, connector, serial=None)  # Sent under the machine's serial.
        unknown = punch(db, connector, serial=None)
        elsewhere = punch(db, connector, serial=None)
        sent_unknown = released(db, connector, A, serial=None)
        for event, serial in (
            (named, SERIAL), (unknown, "unknown"), (elsewhere, OTHER_SERIAL), (sent_unknown, "unknown"),
        ):
            oracle.hold(event, A, serial=serial)
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.total_items, done.oracle_updated, done.needs_review) == (4, 3, 1)
    for event in (named, unknown, sent_unknown):
        assert oracle_cnic(oracle, event) == B and event_cnic(store, event) == B
    # A mismatch counts only when it is under neither, and is only shown for a known punch.
    review = chosen(store, job)[elsewhere.id]
    assert (review.state, review.result_code) == ("NEEDS_REVIEW", "SOURCE_MISMATCH")
    assert event_cnic(store, elsewhere) == A
    assert [(serial, count) for serial, _user, _old, count in asked(oracle)] == [
        (SERIAL, 3), ("unknown", 2), (SERIAL, 1), ("unknown", 1)]


def test_a_punch_without_a_serial_from_the_boards_former_machine_is_not_this_machines(store):
    """The board was moved: before that day the user ID was somebody else's on another machine."""
    oracle = FakeOracle()
    moved = datetime(2026, 6, 1, 6, tzinfo=timezone.utc)
    with store() as db:
        connector, user, job, _own = start(db)
        former = [
            punch(db, connector, serial=None, when=MARCH), released(db, connector, A, serial=None, when=MARCH),
        ]
        named = punch(db, connector, when=MARCH)  # It names this machine.
        here = [
            punch(db, connector, serial=None, when=SEPTEMBER),
            released(db, connector, A, serial=None, when=SEPTEMBER),
        ]
        for event in (*former, *here):
            oracle.hold(event, A, serial="unknown")
        oracle.hold(named, A)
        zkt = connector.zkt_device
        zkt.identity_snapshot_serial, zkt.terminal_changed_at = zkt.serial, moved
        db.commit()
        for event in (*former, named, *here):
            assert of_other_terminal(zkt, event.device_serial, event.captured_at) is (event in former)
        # Past CNICs and the edit dialog count by the same rule.
        (group,) = cc.past_cnics(db, user)
        assert group["total"] == 3
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.status, done.total_items, done.oracle_updated) == ("COMPLETED", 3, 3)
    assert [oracle_cnic(oracle, event) for event in (*former, named, *here)] == [A, A, B, B, B]
    assert [event_cnic(store, event) for event in former] == [A, None]


@pytest.mark.parametrize("nothing", ["unknown", ""])
def test_a_serial_nobody_could_read_names_no_machine(store, nothing):
    """Two boards whose machines gave no serial: each has its own punches only."""
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
        connector.zkt_device.serial = other.zkt_device.serial = job.terminal_serial = nothing
        db.flush()
        own = [
            punch(db, connector, serial="unknown" if nothing else None), punch(db, connector, serial=None),
            released(db, connector, A, serial=None),
        ]
        theirs = [punch(db, other, serial="unknown"), released(db, other, A, serial="unknown")]
        for event in (*own, *theirs):
            oracle.hold(event, A, serial="unknown")
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).oracle_updated == 3
    assert [oracle_cnic(oracle, event) for event in (*own, *theirs)] == [B, B, B, A, A]


def test_a_check_item_is_never_shown_as_a_punch_that_needs_a_look(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        for changes in ({"cnic": D}, {"serial": OTHER_SERIAL}, {"user_id": "77"}, {"mobile": True}):
            event = punch(db, connector, cnic=B)
            oracle.hold(event, **{"cnic": A, **changes})
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.status, done.total_items) == ("COMPLETED", 0) and items_of(store, job) == []
    assert [row["cnic"] for row in oracle.rows.values()] == [D, A, A, A]


def test_a_start_date_applies_to_the_punches_oracle_is_asked_about(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        before, after = released(db, connector, A, when=MARCH), released(db, connector, A, when=SEPTEMBER)
        for event in (before, after):
            oracle.hold(event, A)
        job.from_date = date(2026, 6, 1)
        db.commit()
    drain(oracle)
    assert (oracle_cnic(oracle, before), oracle_cnic(oracle, after)) == (A, B)
    assert assert_counters(store, job).total_items == 1


def test_a_release_on_its_way_is_waited_for_and_then_corrected(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        flying = released(db, connector, A, status="PENDING", outbox="IN_FLIGHT")
        queued = released(db, connector, A, status="PENDING")
        released(db, connector, B, status="PENDING")  # Cannot arrive under the old CNIC.
        punch(db, connector, cnic=None, status="PENDING", outbox="PENDING")  # No approval sends it.
        db.commit()
    drain(oracle)
    waiting = assert_counters(store, job)
    assert waiting.status == "RUNNING" and waiting.next_attempt_at is not None
    assert not oracle.calls("changes")  # Nothing to ask before it arrives.
    assert set(chosen(store, job)) == {flying.id, queued.id}
    with store() as db:
        for event in (flying, queued):
            row = db.get(AttendanceEvent, event.id)
            row.ords_status, row.oracle_confirmed_at = "ACKED", utc_now()
            db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id)).status = "ACKED"
            oracle.hold(row, A)
        db.commit()
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.status, done.oracle_updated) == ("COMPLETED", 2)
    assert event_cnic(store, flying) == event_cnic(store, queued) == B


def wait_long(sessions, oracle, *jobs) -> None:
    """More tries than a punch that is being sent usually gets."""
    for _ in range(cc.DEFER_LIMIT + 2):
        for job in jobs:
            make_due(sessions, job)
        drain(oracle)


def test_a_release_that_takes_hours_is_waited_for_and_holds_nothing_else_up(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, (own,) = start(db, punches=1)
        oracle.hold(own, D)  # OTHER_CNIC: it needs a look.
        late = released(db, connector, A, status="PENDING")
        db.commit()
    wait_long(store, oracle, job)
    waiting = assert_counters(store, job)
    assert (waiting.status, waiting.remaining, waiting.needs_review) == ("RUNNING", 0, 1)
    assert set(chosen(store, job)) == {own.id, late.id}
    # Asked at the longest delay, and not due before that: others get every turn.
    assert timedelta(seconds=280) < ensure_utc(waiting.next_attempt_at) - utc_now() <= timedelta(seconds=300)
    assert not cc._has_due_job() and len(oracle.calls("changes")) == 1
    with store() as db:
        shown = card(db, job)
        assert shown["detail_text"] == (
            "0 of 1 punch corrected in Oracle. 1 more punch to check in Oracle.")
        # The punch that needs a look can be tried again now, not in a day.
        assert shown["can"]["retry"] is True
        assert cc.list_jobs(db)["items"][0]["can"]["retry"] is True
        oracle.rows[own.event_uid]["cnic"] = A
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
        assert card(db, job)["can"]["retry"] is False
    drain(oracle)
    assert event_cnic(store, own) == B and reload_job(store, job).status == "RUNNING"
    wait_long(store, oracle, job)
    with store() as db:
        row = db.get(AttendanceEvent, late.id)
        row.ords_status, row.oracle_confirmed_at = "ACKED", utc_now()
        db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == late.id)).status = "ACKED"
        oracle.hold(row, A)
        db.commit()
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.status, done.oracle_updated) == ("COMPLETED", 2) and event_cnic(store, late) == B


def test_a_release_that_never_arrives_does_not_keep_the_change_open(store, caplog):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        stuck = released(db, connector, A, status="PENDING")
        db.commit()
    wait_long(store, oracle, job)
    assert reload_job(store, job).status == "RUNNING" and "stopped checking" not in caplog.text
    with store() as db:
        db.get(Job, job.id).started_at -= cc.CHECK_SENDING_UNTIL
        db.commit()
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.status, done.total_items, done.needs_review) == ("COMPLETED", 0, 0)
    assert "stopped checking a punch" in caplog.text
    assert event_cnic(store, stuck) is None  # Its delivery was left alone.
    with store() as db:
        assert db.get(AttendanceEvent, stuck.id).ords_status == "PENDING"


def test_a_punch_that_arrives_while_oracle_is_asked_is_asked_once_more(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        arriving = released(db, connector, A)
        arriving.oracle_confirmed_at = utc_now() + timedelta(seconds=1)
        db.commit()
    drain(oracle)
    assert [item.result_code for item in items_of(store, job)] == ["CHECK+DELIVERED"]
    with store() as db:
        oracle.hold(db.get(AttendanceEvent, arriving.id), A)
    make_due(store, job)
    drain(oracle)
    assert assert_counters(store, job).oracle_updated == 1 and event_cnic(store, arriving) == B


def test_a_check_item_given_another_cnic_meanwhile_is_left_alone(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db)
        changed, before_answer = released(db, connector, A), released(db, connector, A)
        for event in (changed, before_answer):
            oracle.hold(event, A)
        cc.freeze(db, job)
        job.status = "RUNNING"
        for event, cnic in ((changed, D), (before_answer, A)):
            row = db.get(AttendanceEvent, event.id)
            row.cnic_encrypted, row.cnic_lookup_hash = encrypt_cnic(cnic), cnic_lookup(cnic)
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.status, done.total_items, done.needs_review) == ("COMPLETED", 1, 0)
    assert (event_cnic(store, changed), oracle_cnic(oracle, changed)) == (D, A)
    assert (event_cnic(store, before_answer), oracle_cnic(oracle, before_answer)) == (B, B)


class OraclePoisoned(FakeOracle):
    """Oracle fails on every request that holds one punch."""

    def __init__(self, status: int, body: dict):
        super().__init__()
        self.poison, self.status, self.body = "", status, body

    def __call__(self, request):
        if request.url.path.endswith("/changes") and self.poison.encode() in request.content:
            self.requests.append((request.method, "changes", None, {}))
            return httpx.Response(self.status, json=self.body)
        return super().__call__(request)


@pytest.mark.parametrize("status,body", [
    (400, {"success": False, "error_code": "INVALID_ITEM"}),
    (500, {"success": False, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": -1}),
])
def test_a_check_item_oracle_keeps_failing_on_is_taken_out_and_only_logged(store, caplog, status, body):
    oracle = OraclePoisoned(status, body)
    with store() as db:
        connector, _user, job, own = start(db, punches=2, in_oracle=oracle)
        poison, good = released(db, connector, A), released(db, connector, A)
        for event in (poison, good):
            oracle.hold(event, A)
        oracle.poison = poison.event_uid
        db.commit()
    step(oracle)
    # The punches to correct were not in one request with it.
    assert assert_counters(store, job).oracle_updated == 2
    for _ in range(40):
        drain(oracle)
        make_due(store, job)
        if reload_job(store, job).status == "COMPLETED":
            break
    done = assert_counters(store, job)
    assert (done.status, done.oracle_updated, done.needs_review) == ("COMPLETED", 3, 0)
    assert event_cnic(store, good) == B and event_cnic(store, poison) is None
    assert "code=ORACLE_FAILED" in caplog.text and poison.event_uid not in caplog.text


def test_the_notes_on_a_check_item_always_fit_and_stay_whole():
    item = Item(state="PENDING", result_code="CHECK")
    for mark in (cc.MARK_NO_SERIAL, cc.MARK_DELIVERED, cc.MARK_ALONE, f"{cc.MARK_TRY}12", cc.MARK_UPDATED,
                 "ONE_MORE_NOTE"):
        cc._mark(item, mark)
        assert len(item.result_code) <= 60 and cc._is_check(item)
    assert item.result_code == "CHECK+UNKNOWN+DELIVERED+ASK_ALONE+TRY_12+UPDATED_IN_ORACLE"
    assert cc._try_number(item) == 12
    cc._ask_alone(item)
    cc._count_failure(item)
    assert item.result_code.startswith("CHECK+")


# --------------------------------------------------------------------------
# One change after another
# --------------------------------------------------------------------------


def interrupted(db, oracle: FakeOracle, *, since=None):
    """A -> B was started and nothing of it was answered; then the person's CNIC became C.

    Returns the first change and punches: known under A, released with A,
    released with A and moved to B in Oracle (the answer was lost), and one
    shown under B that Oracle has under A.
    """
    connector, user, first, (known,) = start(db, punches=1)
    first.from_date = since
    punches = [
        known, released(db, connector, A, when=SEPTEMBER), released(db, connector, A, when=SEPTEMBER),
        punch(db, connector, cnic=B, when=SEPTEMBER),
    ]
    for event, cnic in zip(punches, (A, A, B, A), strict=True):
        oracle.hold(event, cnic)
    cc.freeze(db, first)
    first.status = "RUNNING"
    db.flush()
    assert (first.total_items, first.remaining) == (1, 1)
    set_cnic(user, C)
    return connector, user, first, punches


def test_a_newer_change_asks_oracle_about_the_older_cnics_too(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, user, first, punches = interrupted(db, oracle)
        second = record(db, user, B)  # The same person again: B -> C, and it finishes A -> B.
        db.commit()
        assert first.status == "SUPERSEDED" and second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]
        assert card(db, first)["counts"]["checking"] == 0
    drain(oracle)
    done = assert_counters(store, second)
    # None became a punch that needs a look, also not the one shown under B.
    assert (done.status, done.total_items, done.oracle_updated) == ("COMPLETED", 4, 4)
    for event in punches:
        assert oracle_cnic(oracle, event) == C and event_cnic(store, event) == C
    with store() as db:
        assert card(db, first)["counts"]["remaining"] == 0 and attention(db) == []


def test_an_older_changes_start_date_stays_with_its_cnic(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, first, punches = interrupted(db, oracle, since=date(2026, 6, 1))
        early = released(db, connector, A, when=MARCH)
        oracle.hold(early, A)
        second = record(db, user, B)
        db.commit()
    drain(oracle)
    assert assert_counters(store, second).status == "COMPLETED"
    assert [oracle_cnic(oracle, event) for event in punches] == [C] * 4
    # The operator left the punches before that date out of A -> B.
    assert oracle_cnic(oracle, early) == A and event_cnic(store, early) is None


def test_the_check_items_of_a_stopped_change_are_not_punches_left_behind(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, first, _own = start(db)
        oracle.hold(released(db, connector, A), A)
        cc.freeze(db, first)
        first.status = "RUNNING"
        db.commit()
        cc.pause(db, first, ADMIN)
        assert card(db, first)["counts"]["checking"] == 1
        set_cnic(user, C)
        record(db, user, B)  # A paused correction is not carried on.
        db.commit()
        stopped = card(db, first)
        assert first.status == "SUPERSEDED" and first.wait_code is None
        assert stopped["counts"]["remaining"] == stopped["counts"]["checking"] == 0
        assert stopped["detail_text"] == (
            "A newer CNIC change for this person replaced this one. "
            "1 more punch was not checked in Oracle. Use Past CNICs to correct it.")
        assert attention(db) == []


def test_trying_again_leaves_check_items_check_items(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, (own,) = start(db, punches=1)
        oracle.hold(own, D)
        flying = released(db, connector, A, status="PENDING", outbox="IN_FLIGHT")
        db.commit()
    drain(oracle)
    with store() as db:
        assert db.get(Job, job.id).needs_review == 1
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
    items = chosen(store, job)
    assert (items[own.id].result_code, items[flying.id].result_code) == (None, "CHECK")
    assert items[flying.id].attempt_count == 0
    waiting = assert_counters(store, job)
    assert (waiting.total_items, waiting.remaining) == (1, 1)


@pytest.mark.parametrize("steps, said", [
    (1, "5 more punches were not checked in Oracle. Use Past CNICs to correct them."),
    (0, "2 punches stay under the old CNIC. 5 more punches were not checked in Oracle. "
        "Use Past CNICs to correct them."),
])
def test_a_paused_change_that_is_replaced_says_what_was_not_checked(store, steps, said):
    oracle = FakeOracle()
    with store() as db:
        connector, user, job, own = start(db, punches=2, in_oracle=oracle)
        late = [released(db, connector, A) for _ in range(5)]
        for event in late:
            oracle.hold(event, A)
        db.commit()
    if steps:
        step(oracle)
    with store() as db:
        row = db.get(Job, job.id)
        if not steps:
            cc.freeze(db, row)
            row.status = "RUNNING"
            db.commit()
        cc.pause(db, row, ADMIN)
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        newer = record(db, user, B)
        db.commit()
        replaced = "A newer CNIC change for this person replaced this one. "
        assert card(db, job)["detail_text"] == replaced + said
    drain(oracle)
    with store() as db:  # The newer change asked about them, but not whether they are under A.
        assert db.get(Job, newer.id).status == "COMPLETED"
        assert card(db, job)["detail_text"] == replaced + said
        again = record(db, db.get(DeviceUser, user.id), A, source="MANUAL")
        db.commit()
    drain(oracle)
    assert reload_job(store, again).status == "COMPLETED"
    assert {oracle_cnic(oracle, event) for event in (*own, *late)} == {C}
    with store() as db:
        assert card(db, job)["detail_text"] == replaced.strip()


# --------------------------------------------------------------------------
# The punches of another machine
# --------------------------------------------------------------------------


def elsewhere(db, *, user_id: str = "88"):
    """A correction A -> B of the person's punches on another machine only."""
    connector, user, job, (own,) = start(db, punches=1)
    other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
    job.punch_sources = [{"serial": OTHER_SERIAL, "user_id": user_id}]
    known = punch(db, other, user_id=user_id)
    sent = released(db, other, A, user_id=user_id)
    db.commit()
    return connector, other, user, job, own, known, sent


def test_a_change_about_another_machine_covers_exactly_those_punches(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, other, _user, job, own, known, sent = elsewhere(db)
        same_id_here = punch(db, _connector, user_id="88")
        same_person_there = punch(db, other)
        everything = (own, known, sent, same_id_here, same_person_there)
        for event in everything:
            oracle.hold(event, A)
        db.commit()
        assert cc.sources_of(job) == [(OTHER_SERIAL, "88")]
    drain(oracle)
    done = assert_counters(store, job)
    assert (done.status, done.total_items) == ("COMPLETED", 2)
    assert [oracle_cnic(oracle, event) for event in everything] == [A, B, B, A, A]
    assert {request[:2] for request in asked(oracle)} == {(OTHER_SERIAL, "88")}


def test_sources_that_cannot_be_read_cover_nothing():
    job = Job(user_id="1034", terminal_serial=SERIAL, punch_sources=[])
    assert cc.sources_of(job) == [(SERIAL, "1034")]
    job.punch_sources = [{"serial": None, "user_id": "88"}, {"serial": "X"}, "text", {}]
    assert cc.sources_of(job) == []
    job.punch_sources = [{"serial": "X", "user_id": "88"}] * 2
    assert cc.sources_of(job) == [("X", "88")]
    job.punch_sources = [{"serial": serial, "user_id": "88"} for serial in ("", "unknown", "Unknown ")]
    assert cc.sources_of(job) == []  # Not the serial of any machine.


def test_a_correction_of_another_machines_punches_waits_once_they_are_said_to_be_somebody_elses(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, other, _user, job, _own, known, sent = elsewhere(db)
        for event in (known, sent):
            oracle.hold(event, A)
        snapshot(db, other, [person(D, "Sara Noor", "9", "88")])
        theirs = user_of(db, other, "88")
        earlier = record(db, theirs, C, decision="KEEP")
        earlier.decided_at = job.decided_at - timedelta(days=1)
        db.commit()
        # An answer from before this change was known when it was started.
        assert cc.hold_reason(db, job) is None
        later = record(db, theirs, A, decision="KEEP")
        db.commit()
        assert cc.hold_reason(db, job) == "DIFFERENT_PERSON"
    assert step(oracle).status == "WAITING_ORACLE"
    make_due(store, job)
    assert not step(oracle).worked and not oracle.calls("changes")
    with store() as db:
        shown = card(db, job)
        assert (shown["status_text"], shown["waiting"]["code"]) == ("On hold", "DIFFERENT_PERSON")
        assert shown["detail_text"] == (
            "The last answer for these punches was that they belong to a different person. "
            "Past attendance is not corrected meanwhile. The dashboard checks again by itself.")
        with pytest.raises(cc.CnicChangeError) as refused:
            cc.retry(db, db.get(Job, job.id), ADMIN)
        assert refused.value.code == "DIFFERENT_PERSON"
        db.rollback()
        # That answer was a slip: "same person" was said there since.
        undone = record(db, db.get(DeviceUser, theirs.id), A)
        assert cc._answered_at(undone) > cc._answered_at(later)
        undone.status, undone.next_attempt_at = "COMPLETED", None
        db.commit()
    make_due(store, job)
    drain(oracle)
    assert assert_counters(store, job).oracle_updated == 2
    assert [oracle_cnic(oracle, event) for event in (known, sent)] == [B, B]


def test_a_correction_of_another_machines_punches_does_not_end_trying_again(store):
    """It is not a newer change of this machine's punches. But only one change runs at a time."""
    oracle = FakeOracle()
    with store() as db:
        _connector, user, job, (own,) = start(db, punches=1)
        oracle.hold(own, C)  # OTHER_CNIC: it needs a look.
        db.commit()
    drain(oracle)
    oracle.rows[own.event_uid]["cnic"] = A

    def refusal() -> str | None:
        with store() as db:
            row = db.get(Job, job.id)
            answer = cc._reopen_refusal(db, row)
            assert cc.serialize(row, db)["can"]["retry"] is (answer is None)
            return answer

    assert refusal() is None
    with store() as db:
        away = record(
            db, db.get(DeviceUser, user.id), A, punch_sources=[{"serial": OTHER_SERIAL, "user_id": "88"}])
        db.commit()
    assert refusal() == "CNIC_CHANGE_RUNNING"
    drain(oracle)
    assert reload_job(store, away).status == "COMPLETED" and refusal() is None
    with store() as db:
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
        # Now the older one runs: the other may not start beside it.
        db.add(Item(
            job_id=away.id, attendance_event_id=own.id, event_uid=own.event_uid, before_cnic_encrypted="x",
            before_cnic_lookup_hash="x", state="NEEDS_REVIEW", result_code="OTHER_CNIC"))
        db.flush()
        assert cc._reopen_refusal(db, db.get(Job, away.id)) == "CNIC_CHANGE_RUNNING"
        db.rollback()
    drain(oracle)
    assert oracle_cnic(oracle, own) == B and assert_counters(store, job).status == "COMPLETED"
    with store() as db:  # A newer change of his own punches still ends it.
        db.get(Job, job.id).status = "COMPLETED_WITH_ATTENTION"
        db.execute(update(Item).where(Item.job_id == job.id).values(state="NEEDS_REVIEW", result_code="OTHER_CNIC"))
        newer = record(db, db.get(DeviceUser, user.id), D)
        newer.status = "COMPLETED"
        db.commit()
    assert refusal() == "CNIC_CHANGE_NEWER_CHANGE"


def test_a_correction_for_another_machine_is_not_carried_on_to_this_ones_punches(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _other, user, first, own, known, sent = elsewhere(db)
        for event in (own, known, sent):
            oracle.hold(event, A)
        set_cnic(user, C)
        second = record(db, user, B)
        db.commit()
        assert second.from_hashes == [cnic_lookup(B)] and cc._carried_on(db, second) == []
        assert first.status == "SUPERSEDED" and first.wait_code == cc.LEFT_BEHIND
        assert attention(db) == [first.job_id]
        assert card(db, first)["detail_text"].endswith("Use Past CNICs to correct them.")
    drain(oracle)
    assert [oracle_cnic(oracle, event) for event in (own, known, sent)] == [A, A, A]
    with store() as db:  # Once those punches are corrected it is no longer listed.
        db.execute(update(AttendanceEvent).where(AttendanceEvent.id == known.id).values(
            cnic_lookup_hash=cnic_lookup(C)))
        assert attention(db) == []


def test_an_answer_about_another_machine_says_nothing_about_this_machines_punches(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        kept = record(db, user, A, decision="KEEP")  # Here A is somebody else.
        away = record(db, user, A)
        away.punch_sources = [{"serial": OTHER_SERIAL, "user_id": "88"}]
        db.commit()
        assert [change.id for change in cc._changes_of_this_id(db, kept)] == [kept.id]
        assert {change.id for change in cc._changes_of_this_id(db, away)} == {kept.id, away.id}


# --------------------------------------------------------------------------
# Rule 4: what Oracle still has
# --------------------------------------------------------------------------


def look(check: cc.LeftOverCheck, *, wait: bool = True) -> list[dict]:
    """One tick, its request, and the tick that saves the answer (no new request)."""

    async def run():
        check._next_at = 0.0
        events = await check.tick()
        if wait and check._request is not None:
            await asyncio.wait([check._request])
            check._next_at = time.monotonic() + 60
            events += await check.tick()
        return events

    return asyncio.run(run())


def test_the_card_says_how_many_punches_oracle_still_has(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _own = start(db, punches=2, in_oracle=oracle)
        other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
        away = [punch(db, other) for _ in range(2)]
        for event in away:
            oracle.hold(event, A)
        db.commit()
    check = cc.LeftOverCheck(oracle.transport)
    assert look(check) == [] and not oracle.calls("preview")  # A correction is due: it goes first.
    drain(oracle)
    with store() as db:
        assert card(db, job)["oracle"]["left_checked_at"] is None
        assert card(db, job)["status_text"] == "Past attendance corrected"
    events = look(check)
    assert [event["job_id"] for event in events] == [job.job_id]
    assert events[0]["status"] == "COMPLETED"
    assert oracle.calls("preview") == [{"contract_version": "1", "old_cnic": A, "new_cnic": B}]
    with store() as db:
        shown = card(db, job)
        assert shown["oracle"]["left_rows"] == 2 and shown["oracle"]["left_checked_at"] is not None
        assert shown["oracle"]["old_cnic_in_hr"] is False
        assert shown["status_text"] == "Corrected, more left in Oracle"
        assert shown["detail_text"] == (
            "2 punches corrected in Oracle. Oracle still has 2 punches under the old CNIC. "
            "They were made on another machine or under another user ID, or the dashboard has no "
            "record of them. Open Past CNICs… to correct the ones the dashboard knows.")
        assert shown["status"] == "COMPLETED"
    assert look(check) == [] and len(oracle.calls("preview")) == 1  # Once, not all the time.
    # The person has the old CNIC again: those punches are where they belong.
    with store() as db:
        row = db.get(Job, job.id)
        set_cnic(db.get(DeviceUser, row.device_user_id), A)
        shown = cc.serialize(row, db)
        assert shown["status_text"] == "Past attendance corrected" and shown["oracle"]["left_rows"] is None
        db.rollback()
        row = db.get(Job, job.id)
        row.oracle_left_rows = 1
        assert cc.serialize(row, db)["detail_text"].endswith(
            "Oracle still has 1 punch under the old CNIC. It was made on another machine or under "
            "another user ID, or the dashboard has no record of it. "
            "Open Past CNICs… to correct the ones the dashboard knows.")
        # The punches this card lists as needing a look are not left a second time.
        row.status, row.needs_review = "COMPLETED_WITH_ATTENTION", 2
        for left, said in ((1, False), (2, False), (5, True)):
            row.oracle_left_rows = left
            shown = cc.serialize(row, db)
            assert shown["oracle"]["left_rows"] == (left if said else None)
            assert shown["status_text"] == (
                "Corrected, more left in Oracle" if said else "Finished, some punches need a look")
            assert shown["detail_text"] == "2 of 2 punches corrected in Oracle. 2 punches need a look." + (
                " Oracle still has 5 punches under the old CNIC. "
                "Some of them may be the punches that need a look. "
                "The others were made on another machine or under another user ID, or the dashboard "
                "has no record of them. Open Past CNICs… to correct the ones the dashboard knows."
                if said else "")
        db.rollback()


def test_a_correction_that_found_nothing_does_not_say_corrected(store):
    """The machine was replaced: every old punch is on the other one."""
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _own = start(db)
        other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
        for _ in range(3):
            oracle.hold(punch(db, other), A)
        db.commit()
    drain(oracle)
    with store() as db:  # Not asked yet: nothing is known to be left.
        shown = card(db, job)
        assert (shown["status_text"], shown["detail_text"]) == (
            "Past attendance corrected", "No past punches needed correcting.")
    look(cc.LeftOverCheck(oracle.transport))
    with store() as db:
        shown = card(db, job)
        assert shown["counts"]["total"] == 0 and shown["oracle"]["left_rows"] == 3
        assert shown["status_text"] == cc.NOTHING_CORRECTED_TEXT == "Nothing corrected yet, more left in Oracle"
        assert shown["detail_text"].startswith(
            "This correction found no punch to move here. Oracle still has 3 punches under the old CNIC. ")
        # Neither when every punch it found needs a look.
        row = db.get(Job, job.id)
        row.status, row.total_items, row.needs_review = "COMPLETED_WITH_ATTENTION", 1, 1
        shown = cc.serialize(row, db)
        assert shown["status_text"] == cc.NOTHING_CORRECTED_TEXT
        assert shown["detail_text"].startswith("0 of 1 punch corrected in Oracle. 1 punch needs a look. Oracle still")
        row.oracle_updated, row.total_items = 1, 2
        assert cc.serialize(row, db)["status_text"] == cc.LEFT_IN_ORACLE_TEXT
        db.rollback()


def says_what_is_left(db, row: Job, left: int = 2) -> bool:
    """Does the card speak of ``left`` punches in Oracle? Its text, headline and number agree."""
    row.oracle_left_rows, row.old_cnic_in_hr = left, False
    shown = cc.serialize(row, db)
    said = shown["oracle"]["left_rows"] == left
    assert shown["oracle"]["left_rows"] in (left, None)
    assert ("Past CNICs" in shown["detail_text"]) is said
    assert ("left in Oracle" in shown["status_text"]) is said
    return said


def test_nothing_is_said_about_what_a_start_date_leaves_behind(store):
    """The user ID was somebody else's before that day: those punches stay on purpose."""
    oracle = FakeOracle()
    with store() as db:
        connector, user, job, _own = start(db, punches=1, in_oracle=oracle)
        job.from_date = date(2026, 6, 1)
        db.commit()
    drain(oracle)
    with store() as db:
        row = db.get(Job, job.id)
        assert not says_what_is_left(db, row)
        # Nor by a later correction of his other machine's punches from the same CNIC.
        later = record(db, db.get(DeviceUser, user.id), A)
        later.punch_sources, later.status = [{"serial": OTHER_SERIAL, "user_id": "1034"}], "COMPLETED"
        db.flush()
        assert not says_what_is_left(db, later)
        row.from_date = None
        db.flush()
        assert says_what_is_left(db, row) and says_what_is_left(db, later)
        # A change that finished an older one, which had a start date.
        row.old_cnic_lookup_hash, row.from_hashes = cnic_lookup(C), [
            cnic_lookup(C), {"hash": cnic_lookup(A), "from_date": "2026-06-01"}]
        assert not says_what_is_left(db, row)
        row.from_hashes = [cnic_lookup(C), cnic_lookup(A)]
        assert says_what_is_left(db, row)
        db.rollback()


def test_nothing_is_said_when_somebody_else_has_the_old_cnic_today(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, user, job, _own = start(db, punches=1, in_oracle=oracle)
    drain(oracle)
    with store() as db:
        row = db.get(Job, job.id)
        assert says_what_is_left(db, row)
        other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
        snapshot(db, other, [person(A, "Bilal Tariq", "9", "3001")])
        db.flush()
        assert not says_what_is_left(db, row)
        # The same person, still with the old CNIC there: that is what Past CNICs… is for.
        holder = user_of(db, other, "3001")
        holder.display_name = db.get(DeviceUser, user.id).display_name
        db.flush()
        assert says_what_is_left(db, row)
        holder.display_name, holder.lifecycle_state = "Bilal Tariq", "DELETED"
        db.flush()
        assert says_what_is_left(db, row)
        db.rollback()


@pytest.mark.parametrize("answer, said", [("KEEP", False), ("UPDATE", True)])
def test_the_card_never_points_to_past_cnics_for_the_next_person_with_the_id(store, answer, said):
    """After "a different person now uses this ID", Past CNICs would open for that person."""
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _own = start(db, punches=1, in_oracle=oracle)
    drain(oracle)
    with store() as db:
        row = db.get(Job, job.id)
        row.oracle_left_rows, row.old_cnic_in_hr = 2, False
        user = db.get(DeviceUser, row.device_user_id)
        set_cnic(user, C)
        record(db, user, B, decision=answer)
        shown = cc.serialize(row, db)
        assert (shown["status_text"] == "Corrected, more left in Oracle") is said
        assert ("Past CNICs" in shown["detail_text"]) is said
        assert shown["oracle"]["left_rows"] == (2 if said else None)


def test_nothing_is_said_when_hr_has_an_employee_with_the_old_cnic(store):
    oracle = FakeOracle()
    oracle.hr.update({A, B})
    with store() as db:
        connector, _user, job, _own = start(db, punches=1, in_oracle=oracle)
        theirs = punch(db, connector, user_id="2000")
        oracle.hold(theirs, A)
        db.commit()
    drain(oracle)
    look(cc.LeftOverCheck(oracle.transport))
    with store() as db:
        shown = card(db, job)
        assert shown["oracle"]["left_rows"] == 1 and shown["oracle"]["old_cnic_in_hr"] is True
        assert shown["status_text"] == "Past attendance corrected" and "still has" not in shown["detail_text"]


def test_when_oracle_is_asked_again(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, job, _own = start(db, punches=1, in_oracle=oracle)
    drain(oracle)
    check = cc.LeftOverCheck(oracle.transport)

    def asked_now() -> int:
        before = len(oracle.calls("preview"))
        look(check)
        return len(oracle.calls("preview")) - before

    def moved(**values) -> None:
        with store() as db:
            db.execute(update(Job).where(Job.id == job.id).values(**values))
            db.commit()

    now = utc_now()
    assert asked_now() == 1 and asked_now() == 0
    with store() as db:
        assert ensure_utc(db.get(Job, job.id).oracle_left_checked_at) >= now
    moved(oracle_left_checked_at=now - timedelta(hours=25))  # Finished today: every day.
    assert asked_now() == 1 and asked_now() == 0
    moved(finished_at=now - timedelta(days=31), oracle_left_checked_at=now - timedelta(days=2))
    assert asked_now() == 0  # Long finished: not any more.
    moved(oracle_left_checked_at=None)  # Finished before this release: once.
    assert asked_now() == 1 and asked_now() == 0
    # Another change of the same old CNIC finishes, on another machine.
    with store() as db:
        other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
        start(db, connector=other, punches=1, in_oracle=oracle)
    drain(oracle)
    assert asked_now() == 1 and asked_now() == 1 and asked_now() == 0  # Both changes.
    # A change nobody decided, and one that was left as it is, are never asked about.
    with store() as db:
        third = make_connector(db, mac="e0:72:a1:00:00:54", zone="LF-ZONE-DIR-02", serial="PGB1261300098")
        start(db, connector=third, decision="KEEP", old=C, new=D)
    assert asked_now() == 0


def test_an_answer_that_never_comes_holds_nothing_up_and_is_not_repeated_all_the_time(store, caplog):
    class Silent(FakeOracle):
        answers = False

        def __call__(self, request):
            if request.url.path.endswith("/preview") and not self.answers:
                self.requests.append((request.method, "preview", None, {}))
                return httpx.Response(404)
            return super().__call__(request)

    oracle = Silent()
    with store() as db:
        _connector, _user, job, _own = start(db, punches=1, in_oracle=oracle)
        other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
        start(db, connector=other, old=C, new=D)
    drain(oracle)
    check = cc.LeftOverCheck(oracle.transport)
    assert look(check) == [] and look(check) == []
    assert check._failures == 2 and check._next_at > time.monotonic() + 5
    assert look(check) == []
    assert len(oracle.calls("preview")) == 2  # Each change once; both are left alone for a while.
    # It is not a reason to stop corrections.
    assert cc.oracle_status()["ready"] is True
    with store() as db:
        assert card(db, job)["oracle"] == {
            "new_cnic_in_hr": False, "old_cnic_in_hr": False, "old_employee_days": 0,
            "left_rows": None, "left_checked_at": None}
    oracle.answers = True
    check._later.clear()
    assert len(look(check)) == 1 and check._failures == 0


def test_an_answer_without_the_number_is_not_read_as_nothing_left(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _own = start(db, punches=1, in_oracle=oracle)
    drain(oracle)
    real = oracle.__call__

    def without(request):
        answer = real(request)
        body = answer.json()
        body.pop("old_cnic_rows", None)
        return httpx.Response(200, json=body)

    look(cc.LeftOverCheck(httpx.MockTransport(without)))
    with store() as db:
        shown = card(db, job)["oracle"]
        assert shown["left_rows"] is None and shown["left_checked_at"] is not None
    answer = asyncio.run(cc.preview_oracle(encrypt_cnic(A), B, transport=httpx.MockTransport(without)))
    assert answer["old_cnic_rows"] is None and answer["old_cnic_in_hr"] is False


def test_a_change_with_a_cnic_that_cannot_be_read_is_passed_over(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _own = start(db)
    drain(oracle)
    with store() as db:
        db.get(Job, job.id).old_cnic_encrypted = "damaged"
        db.commit()
    check = cc.LeftOverCheck(oracle.transport)
    assert len(look(check)) == 1 and look(check) == [] and not oracle.calls("preview")
    assert reload_job(store, job).oracle_left_rows is None


def test_the_loop_corrects_while_oracle_is_silent_about_what_is_left(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_idle_seconds", 0.01)
    oracle = FakeOracle()
    with store() as db:
        connector, user, first, _own = start(db, punches=1, in_oracle=oracle)
    drain(oracle)
    cc.recorded_events()
    waiting = asyncio.Event()

    async def silent(self, old_cnic, new_cnic):
        waiting.set()
        await asyncio.Event().wait()  # Oracle never answers.

    monkeypatch.setattr(cc.OracleClient, "preview", silent)
    real = cc.advance_once
    monkeypatch.setattr(cc, "advance_once", lambda: real(transport=oracle.transport))
    finished: list[str] = []

    async def run():
        stop = asyncio.Event()

        async def publish(_kind, data):
            if data.get("status") == "COMPLETED":
                finished.append(data["job_id"])
                stop.set()

        loop = asyncio.create_task(cc.cnic_change_loop(stop, publish=publish))
        await asyncio.wait_for(waiting.wait(), timeout=10)
        with store() as db:
            set_cnic(db.get(DeviceUser, user.id), C)
            second = record(db, db.get(DeviceUser, user.id), B)
            db.commit()
        await asyncio.wait_for(loop, timeout=10)  # Ends too: the open request is let go.
        return second

    second = asyncio.run(run())
    assert finished == [second.job_id]
    assert reload_job(store, second).status == "COMPLETED"


# --------------------------------------------------------------------------
# PostgreSQL: the delivery guards, the indexes and many punches
# --------------------------------------------------------------------------


def test_the_delivery_guards_accept_a_cnic_on_a_released_punch(pg, caplog):
    oracle = FakeOracle()
    with pg() as db:
        connector, _user, job, _own = start(db)
        sent = released(db, connector, A)
        by_unknown = released(db, connector, A, serial=None)
        oracle.hold(sent, A)
        oracle.hold(by_unknown, A, serial="unknown")
        flying = released(db, connector, A, status="PENDING", outbox="IN_FLIGHT")
        db.commit()
    with caplog.at_level(logging.WARNING):
        drain(oracle)
    assert "could not be saved" not in caplog.text
    with pg() as db:
        for event in (sent, by_unknown):
            row = db.get(AttendanceEvent, event.id)
            assert row.cnic_lookup_hash == cnic_lookup(B) and row.ords_status == "ACKED"
            assert row.manual_release_required and row.oracle_confirmed_at is not None
            assert row.captured_cnic_lookup_hash is None and row.identity_repair_reason == "CNIC_CHANGE"
            assert db.scalar(select(OrdsOutbox.status).where(
                OrdsOutbox.attendance_event_id == event.id)) == "ACKED"
        assert db.get(AttendanceEvent, flying.id).cnic_lookup_hash is None
    waiting = assert_counters(pg, job)
    assert waiting.status == "RUNNING" and waiting.oracle_updated == 2


def test_a_punch_the_guards_refuse_is_counted_and_never_loses_its_delivery(pg, caplog):
    oracle = FakeOracle()
    with pg() as db:
        connector, _user, job, _own = start(db)
        good, refused = released(db, connector, A), released(db, connector, A)
        for event in (good, refused):
            oracle.hold(event, A)
        db.commit()
        # An old approval without Oracle's content proof: the guard refuses every change to it.
        db.execute(update(AttendanceRecoveryItem).where(
            AttendanceRecoveryItem.attendance_event_id == refused.id).values(result={}))
        db.commit()
    drain(oracle)
    done = assert_counters(pg, job)
    assert (done.status, done.oracle_updated, done.needs_review) == ("COMPLETED", 2, 0)
    assert "could not save a checked punch" in caplog.text
    assert event_cnic(pg, good) == B
    with pg() as db:  # Oracle was corrected; the dashboard's punch is exactly as it was.
        row = db.get(AttendanceEvent, refused.id)
        assert row.cnic_encrypted is None and row.ords_status == "ACKED" and row.oracle_confirmed_at


def test_many_punches_are_chosen_by_an_index_and_checked_in_few_requests(pg):
    oracle = FakeOracle()
    with pg() as db:
        connector, _user, job, (own,) = start(db, punches=1, in_oracle=oracle)
        db.execute(text("""
            INSERT INTO add_attendance_events (
              event_uid, connector_id, zkt_device_id, identity_resolution_status, manual_release_required,
              device_serial, user_id, cnic_encrypted, cnic_lookup_hash, cnic_last4, device_event_time,
              captured_at, received_at, source, raw_punch, clock_quality, raw_event, ords_status,
              identity_content_status, oracle_confirmed_at)
            SELECT encode(sha256(n::text::bytea), 'hex'), connector_id, zkt_device_id, 'RESOLVED', false,
              device_serial, user_id, :encrypted, :hash, :last4, device_event_time - n * interval '1 hour',
              captured_at, received_at, source, false, 'OK', '{}', 'ACKED', 'NOT_CHECKED', now()
            FROM add_attendance_events, generate_series(1, 450) n WHERE id = :own
        """), {"encrypted": encrypt_cnic(B), "hash": cnic_lookup(B), "last4": B[-4:], "own": own.id})
        db.commit()
        for event in db.scalars(select(AttendanceEvent).where(AttendanceEvent.id != own.id)):
            oracle.hold(event, B)
        db.execute(text("ANALYZE add_attendance_events"))
        db.execute(text("SET LOCAL enable_seqscan = off"))
        chosen_by = select(AttendanceEvent.id).where(*cc._check_punches(job))
        plan = "\n".join(db.execute(text("EXPLAIN " + str(chosen_by.compile(
            db.get_bind(), compile_kwargs={"literal_binds": True}))).execution_options(
            no_parameters=True)).scalars())
        assert "Seq Scan on add_attendance_events" not in plan
        assert "ix_add_attendance_events_user_id" in plan or "ix_add_attendance_events_device_serial" in plan
        db.commit()
    drain(oracle)
    done = assert_counters(pg, job)
    assert (done.status, done.total_items) == ("COMPLETED", 1)
    assert [request[3] for request in asked(oracle)] == [1, 100, 100, 100, 100, 50]
    with pg() as db:
        assert db.scalar(select(func.count(Item.id))) == 1
