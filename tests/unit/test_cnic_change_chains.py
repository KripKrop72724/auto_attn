"""CNIC change: one change after another for the same person.

What a newer change may take over from an older one, what happens to the
start date, what happens when Oracle's answer was lost in between, and what
happens when the person on the machine no longer has the CNIC a change
corrects to. Every Oracle call goes to the in-process Oracle of
test_cnic_change.py; the CNICs are synthetic.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import func, select

from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    D,
    FakeOracle,
    assert_counters,
    audits,
    drain,
    edit,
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
    succeed,
    user_of,
)
from zk_add import cnic_change as cc
from zk_add.crypto import cnic_lookup, format_cnic
from zk_add.models import (
    AttendanceEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    Connector,
    DeviceUser,
)
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now


E = "3520255555555"


def jobs_of(db) -> list[Job]:
    return db.scalars(select(Job).order_by(Job.id)).all()


def refusal(action) -> str:
    with pytest.raises(cc.CnicChangeError) as refused:
        action()
    assert refused.value.message and "_" not in refused.value.message
    return refused.value.code


def in_oracle(oracle: FakeOracle, events) -> list[str]:
    return [oracle.rows[event.event_uid]["cnic"] for event in events]


# --------------------------------------------------------------------------
# A change nobody decided on is never moved by a later change
# --------------------------------------------------------------------------


def test_a_change_nobody_decided_is_not_moved_when_the_next_one_is_corrected(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        alis = [punch(db, connector, cnic=A) for _ in range(3)]
        for event in alis:
            oracle.hold(event, A)
        # The machine gives the user ID to Bilal. Nobody answers the question.
        snapshot(db, connector, [person(B, "Bilal")])
        bilals = punch(db, connector, cnic=B)
        oracle.hold(bilals, B)
        # Bilal's CNIC is corrected on the machine.
        snapshot(db, connector, [person(C, "Bilal")])
        db.commit()
        first, second = jobs_of(db)
        assert first.status == "SUPERSEDED" and first.decision == "PENDING"
        assert second.status == "AWAITING_DECISION" and second.from_hashes == [cnic_lookup(B)]
        assert cc.serialize(first, db)["detail_text"] == (
            "A newer CNIC change for this person replaced this one before it was decided. "
            "Its punches stay under the old CNIC. Use Past CNICs to correct them."
        )
        # The card of the second change does not speak of an earlier correction.
        assert "earlier correction" not in cc.serialize(second, db)["detail_text"]
        cc.decide(db, second, "UPDATE", None, ADMIN)  # The same person, for B -> C.
        db.commit()
    drain(oracle)
    done = assert_counters(store, second)
    assert done.status == "COMPLETED" and (done.total_items, done.oracle_updated) == (1, 1)
    # Ali's punches were not touched, in Oracle or on the dashboard.
    assert in_oracle(oracle, alis) == [A, A, A] and [event_cnic(store, e) for e in alis] == [A, A, A]
    assert in_oracle(oracle, [bilals]) == [C] and event_cnic(store, bilals) == C
    asked = {item["old_cnic"] for body in oracle.calls("changes") for item in body["items"]}
    assert asked == {B}
    replaced = audits(store, "CNIC_CHANGE_SUPERSEDED")[0]
    assert replaced.after["carried_on"] is False
    assert audits(store, "CNIC_CHANGE_RECORDED")[-1].after["carries_on"] == []
    with store() as db:  # Ali's punches are still there to be corrected by hand.
        groups = cc.past_cnics(db, db.get(DeviceUser, second.device_user_id))
        assert [(group["cnic_masked"], group["total"]) for group in groups] == [(format_cnic(A), 3)]


def test_an_operator_edit_does_not_move_a_change_that_still_waits_for_a_decision(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        alis = [punch(db, connector, cnic=A) for _ in range(3)]
        for event in alis:
            oracle.hold(event, A)
        snapshot(db, connector, [person(B)])  # Found on the machine: waits for a decision.
        user = user_of(db, connector)
        assert cc.user_preview(db, user, C)["total"] == 0  # Nothing is under B.
        command = edit(db, connector, user, cnic=C, past_attendance="UPDATE")  # Same person.
        succeed(db, connector, command)
        db.commit()
        first, second = jobs_of(db)
        assert (first.status, first.decision) == ("SUPERSEDED", "PENDING")
        assert (second.status, second.source) == ("QUEUED", "OPERATOR_EDIT")
        assert second.from_hashes == [cnic_lookup(B)]
    drain(oracle)
    done = assert_counters(store, second)
    # Exactly what the preview said: nothing to move.
    assert done.status == "COMPLETED" and done.total_items == 0 and not oracle.calls("changes")
    assert in_oracle(oracle, alis) == [A, A, A] and [event_cnic(store, e) for e in alis] == [A, A, A]


def test_correcting_another_old_cnic_by_hand_waits_until_the_open_question_is_answered(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        ali = punch(db, connector, cnic=A)
        old = punch(db, connector, cnic=D, when=utc_now() - timedelta(days=90))
        for event, cnic in ((ali, A), (old, D)):
            oracle.hold(event, cnic)
        snapshot(db, connector, [person(B)])
        db.commit()
        user = user_of(db, connector)
        tokens = {group["cnic_masked"]: group["group_token"] for group in cc.past_cnics(db, user)}
        assert refusal(
            lambda: cc.start_manual(db, user, tokens[format_cnic(D)], None, ADMIN)
        ) == "CNIC_CHANGE_DECIDE_FIRST"
        [waiting] = jobs_of(db)
        assert waiting.status == "AWAITING_DECISION"
        # Once it is answered (here: a different person), the older CNIC can be corrected.
        cc.decide(db, waiting, "KEEP", None, ADMIN)
        db.commit()
        manual = cc.start_manual(db, user, tokens[format_cnic(D)], None, ADMIN)
        db.commit()
        assert manual.source == "MANUAL" and manual.from_hashes == [cnic_lookup(D)]
    drain(oracle)
    assert assert_counters(store, manual).status == "COMPLETED"
    assert in_oracle(oracle, [ali, old]) == [A, B] and event_cnic(store, ali) == A


def test_a_decided_change_is_carried_on_and_the_cards_say_so(store):
    with store() as db:
        connector, user, first, _events = start(db)  # A -> B, decided: correct.
        punch(db, connector, cnic=A)
        snapshot(db, connector, [person(C)])  # Changed again on the machine.
        db.commit()
        first, second = jobs_of(db)
        assert first.status == "SUPERSEDED" and second.status == "AWAITING_DECISION"
        assert second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]
        assert cc.serialize(second, db)["detail_text"] == (
            "The CNIC was changed on the machine. Choose what to do with past attendance. "
            "An earlier correction for this person was not finished. "
            "Choosing the same person also finishes it."
        )
        assert cc.serialize(first, db)["detail_text"] == (
            "A newer CNIC change for this person took over. It is waiting for your decision."
        )
        recorded = audits(store, "CNIC_CHANGE_RECORDED")[-1]
        assert recorded.after["carries_on"] == [first.job_id]
        assert audits(store, "CNIC_CHANGE_SUPERSEDED")[0].after["carried_on"] is True
        assert cc.summary(db)["counts"]["attention"] == 0
        # A different person: nothing is carried on, and the older card says what was left.
        # It does not point to Past CNICs: that would move the punches of the
        # person who had the ID before to the person who has it now.
        cc.decide(db, second, "KEEP", None, ADMIN)
        db.commit()
        assert cc.serialize(db.get(Job, first.id), db)["detail_text"] == (
            "A newer CNIC change says a different person now uses this ID, so this one stopped. "
            "Its punches stay under the old CNIC. "
            "They belong to the person who had this ID before. "
            "Do not use Past CNICs for them: it would move them to the person who has the ID now. "
            "Leave them as they are. "
            "If they still have to be corrected for the person who had this ID before, ask IT."
        )
        # The correction had not started: nothing was sent to Oracle for it,
        # so it is not listed under "needs a look".
        assert cc.summary(db)["counts"]["attention"] == 0
        assert cc.list_jobs(db, state="attention")["items"] == []


def test_leaving_past_attendance_stops_an_unfinished_correction_and_says_what_was_left(
    store, monkeypatch
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle = FakeOracle()
    with store() as db:
        _connector, user, first, events = start(db, punches=5, in_oracle=oracle)
    assert step(oracle).worked  # Two of five corrected.
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        kept = record(db, user, B, decision="KEEP")  # A different person now uses this ID.
        db.commit()
        first = db.get(Job, first.id)
        assert (first.status, kept.status) == ("SUPERSEDED", "KEPT")
        assert kept.from_hashes == [cnic_lookup(B)]  # It carries nothing on.
        assert cc.serialize(first, db)["detail_text"] == (
            "A newer CNIC change says a different person now uses this ID, so this one stopped. "
            "3 punches stay under the old CNIC. "
            "Oracle may already hold the new CNIC for some of them. "
            "They belong to the person who had this ID before. "
            "Do not use Past CNICs for them: it would move them to the person who has the ID now. "
            "Ask IT to correct them for the person who had this ID before, "
            "in the dashboard and in Oracle."
        )
        # It had started, so it is listed under "needs a look".
        assert cc.summary(db)["counts"]["attention"] == 1
        assert [row["job_id"] for row in cc.list_jobs(db, state="attention")["items"]] == [
            first.job_id]
        assert audits(store, "CNIC_CHANGE_SUPERSEDED")[0].after["carried_on"] is False
    assert not step(oracle).worked and len(oracle.calls("changes")) == 1
    assert sorted(in_oracle(oracle, events)) == [A, A, A, B, B]


# --------------------------------------------------------------------------
# The start date stays with the CNIC it was chosen for
# --------------------------------------------------------------------------

MARCH = datetime(2026, 3, 10, 4, tzinfo=timezone.utc)
AUGUST = datetime(2026, 8, 10, 4, tzinfo=timezone.utc)
SEPTEMBER = datetime(2026, 9, 10, 4, tzinfo=timezone.utc)


def test_a_start_date_is_kept_when_a_newer_change_takes_over(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        # The user ID belonged to someone else until the summer.
        before, after = punch(db, connector, when=MARCH), punch(db, connector, when=SEPTEMBER)
        for event in (before, after):
            oracle.hold(event, A)
        snapshot(db, connector, [person(B)])
        [first] = jobs_of(db)
        cc.decide(db, first, "UPDATE", date(2026, 6, 1), ADMIN)  # Only from 1 June.
        db.commit()
        # Before that correction ran, a typo in the new CNIC is fixed.
        user = user_of(db, connector)
        succeed(db, connector, edit(db, connector, user, cnic=C, past_attendance="UPDATE"))
        db.commit()
        first, second = jobs_of(db)
        assert first.status == "SUPERSEDED" and second.from_date is None
        assert second.from_hashes == [
            cnic_lookup(B), {"hash": cnic_lookup(A), "from_date": "2026-06-01"}]
        # The card and the audit row say that more than B is covered.
        assert cc.serialize(second, db)["detail_text"] == (
            "Past attendance will be corrected shortly. "
            "This also finishes an earlier correction for this person."
        )
        assert audits(store, "CNIC_CHANGE_RECORDED")[-1].after["carries_on"] == [first.job_id]
        assert cc._coverage(second) == {cnic_lookup(B): None, cnic_lookup(A): date(2026, 6, 1)}
    drain(oracle)
    done = assert_counters(store, second)
    assert done.status == "COMPLETED" and done.total_items == 1
    # The punch of the earlier holder of the ID stays where it was.
    assert in_oracle(oracle, [before, after]) == [A, C]
    assert (event_cnic(store, before), event_cnic(store, after)) == (A, C)


def test_a_start_date_given_to_a_newer_change_does_not_narrow_what_it_takes_over(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, first, _events = start(db)  # A -> B, every day, not started yet.
        under_a = punch(db, connector, cnic=A, when=MARCH)
        early_d = punch(db, connector, cnic=D, when=AUGUST)
        late_d = punch(db, connector, cnic=D, when=SEPTEMBER)
        for event, cnic in ((under_a, A), (early_d, D), (late_d, D)):
            oracle.hold(event, cnic)
        db.commit()
        token = {
            group["cnic_masked"]: group["group_token"] for group in cc.past_cnics(db, user)
        }[format_cnic(D)]
        # By hand it is not started beside a correction that is still unfinished.
        since = date(2026, 9, 1)
        assert refusal(lambda: cc.start_manual(db, user, token, since, ADMIN)) == "CNIC_CHANGE_RUNNING"
        assert db.get(Job, first.id).status == "QUEUED"
        second = record(db, user, D, source="MANUAL", from_date=since)  # D from 1 September.
        db.commit()
        assert db.get(Job, first.id).status == "SUPERSEDED"
        assert second.from_date == date(2026, 9, 1)
        assert second.from_hashes == [cnic_lookup(D), cnic_lookup(A)]
        assert cc._coverage(second) == {cnic_lookup(D): date(2026, 9, 1), cnic_lookup(A): None}
    drain(oracle)
    assert assert_counters(store, second).status == "COMPLETED"
    assert in_oracle(oracle, [under_a, early_d, late_d]) == [B, D, B]


def test_a_carried_on_cnic_whose_date_cannot_be_read_is_left_out(store):
    with store() as db:
        _connector, _user, job, _events = start(db)
        job.from_hashes = [cnic_lookup(A), {"hash": cnic_lookup(C), "from_date": "soon"},
                           {"hash": cnic_lookup(D)}, 7, cnic_lookup(B)]
        assert cc._coverage(job) == {cnic_lookup(A): None}  # Fewer punches, never more.


# --------------------------------------------------------------------------
# Oracle's answer was lost, and the CNIC was changed again
# --------------------------------------------------------------------------


def lost_answer(store, oracle: FakeOracle):
    """A -> B: Oracle moved three punches, the answer never arrived."""
    with store() as db:
        connector, user, first, events = start(db, punches=3, in_oracle=oracle)
    oracle.lose_next_answer = True
    assert step(oracle).reason == "ORDS_UNAVAILABLE"
    assert in_oracle(oracle, events) == [B, B, B]
    assert [event_cnic(store, event) for event in events] == [A, A, A]
    return connector, user, first, events


def test_a_lost_answer_and_then_a_change_back_puts_oracle_back_too(store):
    oracle = FakeOracle()
    _connector, user, first, events = lost_answer(store, oracle)
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, A)  # The undo: changed back.
        second = record(db, user, B)
        db.commit()
        assert db.get(Job, first.id).status == "SUPERSEDED" and second.from_hashes == [cnic_lookup(B)]
    drain(oracle)
    done = assert_counters(store, second)
    # Not "0 punches, done": the three punches Oracle had moved are moved back.
    assert done.status == "COMPLETED" and (done.total_items, done.oracle_updated) == (3, 3)
    assert in_oracle(oracle, events) == [A, A, A]
    assert [event_cnic(store, event) for event in events] == [A, A, A]
    back = oracle.calls("changes")[-1]
    assert back["new_cnic"] == A and {item["old_cnic"] for item in back["items"]} == {B}


def test_a_change_back_when_the_lost_request_never_arrived_changes_nothing(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, user, first, events = start(db, punches=2, in_oracle=oracle)
    oracle.script.append(httpx.ConnectError("no route"))  # Oracle was never reached.
    assert step(oracle).reason == "ORDS_UNAVAILABLE"
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, A)
        second = record(db, user, B)
        db.commit()
    drain(oracle)
    done = assert_counters(store, second)
    assert done.status == "COMPLETED" and (done.oracle_updated, done.oracle_already) == (0, 2)
    assert in_oracle(oracle, events) == [A, A]


def test_a_lost_answer_and_then_a_third_cnic_finds_the_punches_in_oracle(store):
    oracle = FakeOracle()
    _connector, user, first, events = lost_answer(store, oracle)
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        second = record(db, user, B)
        db.commit()
        assert second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]
    drain(oracle)
    done = assert_counters(store, second)
    # Oracle held B, the dashboard A. Not "needs a look" for ever: asked with B, too.
    assert done.status == "COMPLETED" and (done.total_items, done.oracle_updated) == (3, 3)
    assert in_oracle(oracle, events) == [C, C, C]
    assert [event_cnic(store, event) for event in events] == [C, C, C]
    named = [{item["old_cnic"] for item in body["items"]} for body in oracle.calls("changes")]
    assert named == [{A}, {A}, {B}]  # The lost request, then A again, then B.


def test_a_change_that_never_started_passes_on_what_it_had_taken_over(store):
    oracle = FakeOracle()
    _connector, user, first, events = lost_answer(store, oracle)  # A -> B, Oracle holds B.
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        second = record(db, user, B)  # B -> C: recorded, never started.
        set_cnic(user, D)
        third = record(db, user, C)  # C -> D.
        db.commit()
        assert [job.status for job in jobs_of(db)] == ["SUPERSEDED", "SUPERSEDED", "QUEUED"]
        assert second.frozen_at is None
        assert third.from_hashes == [cnic_lookup(C), cnic_lookup(B), cnic_lookup(A)]
        assert [job.id for job in cc._carried_on(db, third)] == [first.id]
    drain(oracle)
    done = assert_counters(store, third)
    assert done.status == "COMPLETED" and (done.total_items, done.oracle_updated) == (3, 3)
    assert in_oracle(oracle, events) == [D, D, D]
    assert [event_cnic(store, event) for event in events] == [D, D, D]


def test_a_punch_only_the_dashboard_failed_to_save_is_found_again_from_past_cnics(
    store, monkeypatch
):
    oracle = FakeOracle()
    with store() as db:
        connector, user, first, events = start(db, punches=1, in_oracle=oracle)
    real = cc._apply_item

    def refuse(*_args, **_more):
        raise RuntimeError("the database refused this row")

    monkeypatch.setattr(cc, "_apply_item", refuse)
    drain(oracle)
    monkeypatch.setattr(cc, "_apply_item", real)
    assert reload_job(store, first).status == "COMPLETED_WITH_ATTENTION"
    assert in_oracle(oracle, events) == [B] and event_cnic(store, events[0]) == A
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        second = record(db, user, B)  # A newer change: the first cannot be tried again.
        db.commit()
        assert refusal(lambda: cc.retry(db, db.get(Job, first.id), ADMIN)) == "CNIC_CHANGE_NEWER_CHANGE"
    drain(oracle)
    assert assert_counters(store, second).status == "COMPLETED"
    with store() as db:
        user = db.get(DeviceUser, user.id)
        [group] = cc.past_cnics(db, user)
        assert (group["cnic_masked"], group["total"]) == (format_cnic(A), 1)
        third = cc.start_manual(db, user, group["group_token"], None, ADMIN)
        db.commit()
    drain(oracle)
    done = assert_counters(store, third)
    assert done.status == "COMPLETED" and done.oracle_updated == 1
    assert in_oracle(oracle, events) == [C] and event_cnic(store, events[0]) == C


def test_a_cnic_no_change_of_the_dashboard_wrote_is_still_left_for_the_operator(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        other = punch(db, connector)
        oracle.hold(other, D)  # Someone else put D there.
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION"
    assert [(row.state, row.result_code) for row in items_of(store, job)] == [
        ("NEEDS_REVIEW", "OTHER_CNIC")]
    assert in_oracle(oracle, [other]) == [D] and len(oracle.calls("changes")) == 1


# --------------------------------------------------------------------------
# The person must still have the CNIC a change corrects to
# --------------------------------------------------------------------------


def test_a_cnic_changed_again_in_a_list_that_recorded_nothing_stops_the_older_change(
    store, monkeypatch
):
    monkeypatch.setattr(cc, "backoff_seconds", lambda attempt: 600 * attempt)  # No race with the clock.
    oracle = FakeOracle()
    with store() as db:
        connector, _user, first, events = start(db, punches=2, in_oracle=oracle)  # A -> B, queued.
        snapshot(db, connector, [person(C)], stable=False)  # Not stable: no change is recorded.
        db.commit()
        assert len(jobs_of(db)) == 1 and user_of(db, connector).cnic_lookup_hash == cnic_lookup(C)
    held = step(oracle)
    assert not held.worked and not oracle.calls("changes")
    waiting = reload_job(store, first)
    assert (waiting.status, waiting.wait_code) == ("WAITING_ORACLE", "CNIC_CHANGED_AGAIN")
    assert waiting.frozen_at is None and ensure_later(waiting.next_attempt_at)
    assert held.events == [{
        "job_id": first.job_id, "status": "WAITING_ORACLE", "connector_id": held.events[0]["connector_id"]}]
    with store() as db:
        shown = cc.serialize(db.get(Job, first.id), db)
        assert shown["status_text"] == "On hold" and shown["waiting"]["code"] == "CNIC_CHANGED_AGAIN"
        assert shown["detail_text"] == (
            "This person's CNIC on the machine is no longer the one this change corrects to. "
            "Past attendance is not corrected meanwhile. The dashboard checks again by itself."
        )
        assert refusal(lambda: cc.retry(db, db.get(Job, first.id), ADMIN)) == "CNIC_CHANGED_AGAIN"
    # Not looked at on every tick, and the browsers are not told again.
    for _ in range(3):
        again = step(oracle)
        assert not again.worked and not again.events
    assert [row.action for row in audits(store) if row.action == "CNIC_CHANGE_ON_HOLD"] == [
        "CNIC_CHANGE_ON_HOLD"]
    # The next stable list shows the same CNIC: now it is a change of its own.
    with store() as db:
        connector = user_of_job(db, first)
        snapshot(db, connector, [person(C)])
        db.commit()
        first, second = jobs_of(db)
        assert first.status == "SUPERSEDED"
        assert (second.source, second.status) == ("TERMINAL", "AWAITING_DECISION")
        assert second.old_cnic_lookup_hash == cnic_lookup(B)
        assert second.new_cnic_lookup_hash == cnic_lookup(C)
        assert second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]  # The first was decided.
        snapshot(db, connector, [person(C)])  # The same list again records nothing more.
        db.commit()
        assert len(jobs_of(db)) == 2
        cc.decide(db, second, "UPDATE", None, ADMIN)
        db.commit()
    drain(oracle)
    assert assert_counters(store, second).status == "COMPLETED"
    assert in_oracle(oracle, events) == [C, C]  # Never B.


def ensure_later(moment) -> bool:
    return moment is not None and ensure_utc(moment) > utc_now()


def user_of_job(db, job) -> Connector:
    """The device a change belongs to."""
    return db.get(Connector, job.connector_id)


def test_a_change_goes_on_by_itself_when_the_person_has_its_cnic_again(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, events = start(db, punches=1, in_oracle=oracle)
        snapshot(db, connector, [person(C)], stable=False)
        db.commit()
    assert not step(oracle).worked
    with store() as db:
        snapshot(db, user_of_job(db, job), [person(B)], stable=False)  # A misread; B again.
        db.commit()
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.wait_code is None and in_oracle(oracle, events) == [B]


def test_a_cnic_removed_and_added_again_cannot_be_decided_as_the_old_change(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        event = punch(db, connector)
        oracle.hold(event, A)
        snapshot(db, connector, [person(B)])  # Waits for a decision.
        snapshot(db, connector, [person(None)])  # The CNIC is taken off the name.
        db.commit()
        [first] = jobs_of(db)
        assert refusal(lambda: cc.decide(db, first, "UPDATE", None, ADMIN)) == "CNIC_CHANGED_AGAIN"
        assert db.get(Job, first.id).status == "AWAITING_DECISION"
        snapshot(db, connector, [person(C)])  # And a different one is put on.
        db.commit()
        first, second = jobs_of(db)
        assert first.status == "SUPERSEDED"
        assert (second.old_cnic_lookup_hash, second.new_cnic_lookup_hash) == (
            cnic_lookup(B), cnic_lookup(C))
        assert second.from_hashes == [cnic_lookup(B)]  # Nobody decided A -> B.
        # The stale card can no longer move anything.
        assert refusal(
            lambda: cc.decide(db, first, "UPDATE", None, ADMIN)
        ) == "CNIC_CHANGE_NOT_AWAITING_DECISION"
    assert not step(oracle).worked and in_oracle(oracle, [event]) == [A]


def test_a_person_who_left_the_machine_puts_the_change_on_hold(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, events = start(db, punches=1, in_oracle=oracle)
        waiting_connector = make_connector(db, mac="e0:72:a1:00:00:61", zone="LF-ZONE-DIR-09",
                                           serial="PGB1261300777")
        snapshot(db, waiting_connector, [person(A)])
        snapshot(db, waiting_connector, [person(B)])
        # Only someone else is on the first machine now.
        snapshot(db, connector, [person(D, "Sara", "8", "2000")])
        snapshot(db, waiting_connector, [person(D, "Sara", "8", "2000")])
        db.commit()
        waiting = db.scalars(select(Job).where(Job.status == "AWAITING_DECISION")).one()
        assert refusal(
            lambda: cc.decide(db, waiting, "UPDATE", None, ADMIN)
        ) == "CNIC_CHANGE_USER_NOT_ACTIVE"
        # Leaving past attendance as it is always works.
        assert cc.decide(db, waiting, "KEEP", None, ADMIN).status == "KEPT"
        db.commit()
    step(oracle)
    held = reload_job(store, job)
    assert (held.status, held.wait_code) == ("WAITING_ORACLE", "CNIC_CHANGE_USER_NOT_ACTIVE")
    assert not oracle.calls("changes") and in_oracle(oracle, events) == [A]
    with store() as db:
        # Paused, it cannot be resumed while the person is gone.
        paused = cc.pause(db, db.get(Job, job.id), ADMIN)
        db.commit()
        assert refusal(lambda: cc.resume(db, paused, ADMIN)) == "CNIC_CHANGE_USER_NOT_ACTIVE"
        assert db.get(Job, job.id).status == "PAUSED"


def test_a_person_enrolled_again_under_the_same_id_and_cnic_is_still_the_person(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, job, events = start(db, punches=1, in_oracle=oracle)
        snapshot(db, connector, [person(B, uid="9")])  # Deleted and added again on the machine.
        db.commit()
        assert db.get(DeviceUser, user.id).lifecycle_state == "DELETED"
        assert cc.hold_reason(db, db.get(Job, job.id)) is None
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED" and in_oracle(oracle, events) == [B]


def test_a_cnic_another_person_on_the_machine_also_has_cannot_be_corrected_to(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        colleague = person(C, "Sara", "8", "2000")
        snapshot(db, connector, [person(A), colleague])
        event = punch(db, connector)
        oracle.hold(event, A)
        snapshot(db, connector, [person(C), colleague])  # A typo that is a colleague's CNIC.
        db.commit()
        [job] = jobs_of(db)
        user = user_of(db, connector)
        assert user.identity_conflict_code and job.status == "AWAITING_DECISION"
        shown = cc.serialize(job, db)
        assert shown["can"]["decide"] is False
        assert shown["detail_text"] == (
            "The CNIC was changed on the machine. This CNIC is also on another person "
            "on this machine. Fix that on the machine first."
        )
        assert refusal(lambda: cc.decide(db, job, "UPDATE", None, ADMIN)) == "CNIC_CHANGE_DUPLICATE_CNIC"
        # Nor by hand, from the older CNIC still on the punches.
        [group] = cc.past_cnics(db, user)
        assert refusal(
            lambda: cc.start_manual(db, user, group["group_token"], None, ADMIN)
        ) == "CNIC_CHANGE_DUPLICATE_CNIC"
        # Fixed on the machine: the change is asked about as usual.
        snapshot(db, connector, [person(B), colleague])
        db.commit()
        latest = jobs_of(db)[-1]
        assert user_of(db, connector).identity_conflict_code is None
        assert cc.serialize(latest, db)["can"]["decide"] is True
    assert not step(oracle).worked and in_oracle(oracle, [event]) == [A]


def test_a_running_change_stops_while_its_cnic_is_shared_with_someone_else(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, job, events = start(db, punches=1, in_oracle=oracle)
        user = db.get(DeviceUser, user.id)
        user.identity_conflict_code = "DUPLICATE_CNIC"
        db.commit()
    step(oracle)
    held = reload_job(store, job)
    assert (held.status, held.wait_code) == ("WAITING_ORACLE", "CNIC_CHANGE_DUPLICATE_CNIC")
    assert not oracle.calls("changes")
    with store() as db:
        db.get(DeviceUser, user.id).identity_conflict_code = None
        db.commit()
    make_due(store, job)
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED" and in_oracle(oracle, events) == [B]


def test_a_past_cnics_token_only_works_for_the_cnic_the_operator_saw(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        punch(db, connector, cnic=A)
        user = user_of(db, connector)
        db.commit()
        [group] = cc.past_cnics(db, user)  # "Correct these punches" to B.
        set_cnic(user, D)  # The person's CNIC changes before the operator confirms.
        db.commit()
        assert refusal(
            lambda: cc.start_manual(db, user, group["group_token"], None, ADMIN)
        ) == "CNIC_CHANGE_TOKEN_INVALID"
        assert db.scalar(select(func.count(Job.id))) == 0
        # The list opened again names D and works.
        [fresh] = cc.past_cnics(db, user)
        job = cc.start_manual(db, user, fresh["group_token"], None, ADMIN)
        db.commit()
        assert job.new_cnic_lookup_hash == cnic_lookup(D)


# --------------------------------------------------------------------------
# A change that could not be recorded is recorded later
# --------------------------------------------------------------------------


def test_a_change_that_could_not_be_recorded_is_recorded_on_a_later_try(store, monkeypatch):
    real = cc._record

    def busy(*_args, **_kwargs):
        raise RuntimeError("no lock in time")

    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        db.commit()
        monkeypatch.setattr(cc, "_record", busy)
        snapshot(db, connector, [person(B)])  # Seen on the machine; the recording fails.
        assert not cc._UNRECORDED  # Nothing is kept before the user list is saved.
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 0 and len(cc._UNRECORDED) == 1
        # Still failing: kept for another try, with a wait.
        assert cc.record_missed() == 0 and len(cc._UNRECORDED) == 1
        assert cc._UNRECORDED[0]["tries"] == 1 and cc._UNRECORDED[0]["not_before"] > 0
        monkeypatch.setattr(cc, "_record", real)
        assert cc.record_missed() == 0  # Not before its wait is over.
        cc._UNRECORDED[0]["not_before"] = 0.0
        assert cc.record_missed() == 1 and not cc._UNRECORDED
        [job] = jobs_of(db)
        assert (job.source, job.status) == ("TERMINAL", "AWAITING_DECISION")
        assert (job.old_cnic_lookup_hash, job.new_cnic_lookup_hash) == (cnic_lookup(A), cnic_lookup(B))
        # The browsers are told, like for any recorded change.
        assert [event["job_id"] for event in cc.recorded_events()] == [job.job_id]


def test_a_recording_that_failed_is_dropped_when_the_cnic_moved_on_or_nothing_was_saved(
    store, monkeypatch
):
    real = cc._record

    def busy(*_args, **_kwargs):
        raise RuntimeError("no lock in time")

    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        db.commit()
        monkeypatch.setattr(cc, "_record", busy)
        snapshot(db, connector, [person(B)])
        db.rollback()  # The user list itself was not saved.
        assert not cc._UNRECORDED
        snapshot(db, connector, [person(B)])
        db.commit()
        monkeypatch.setattr(cc, "_record", real)
        set_cnic(user_of(db, connector), C)  # Another CNIC by now.
        db.commit()
        assert len(cc._UNRECORDED) == 1 and cc.record_missed() == 0
        assert not cc._UNRECORDED and db.scalar(select(func.count(Job.id))) == 0


@pytest.mark.parametrize("choice,status", [
    (None, "AWAITING_DECISION"), ("UPDATE", "QUEUED"), ("KEEP", "KEPT"),
])
def test_a_user_update_whose_change_was_not_recorded_is_found_again_after_a_restart(
    store, monkeypatch, choice, status
):
    real = cc._record

    def busy(*_args, **_kwargs):
        raise RuntimeError("no lock in time")

    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        user = user_of(db, connector)
        more = {"past_attendance": choice} if choice else {}
        command = edit(db, connector, user, **more)
        monkeypatch.setattr(cc, "_record", busy)
        succeed(db, connector, command)
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 0
        cc._UNRECORDED.clear()  # The dashboard was restarted: nothing is kept in memory.
        monkeypatch.setattr(cc, "_record", real)
        assert cc.record_missed_commands() == 1
        [job] = jobs_of(db)
        assert (job.source, job.status, job.command_id) == ("OPERATOR_EDIT", status, command.id)
        assert job.created_by == ADMIN
        assert (job.old_cnic_lookup_hash, job.new_cnic_lookup_hash) == (cnic_lookup(A), cnic_lookup(B))
        # Looked at once; nothing is recorded twice.
        assert cc._COMMANDS_FLOOR[0] == command.id and not cc._COMMANDS_SEEN
        assert cc.record_missed_commands() == 0 and len(jobs_of(db)) == 1


def test_only_a_lost_recording_is_made_up_for(store, monkeypatch):
    real = cc._record

    def busy(*_args, **_kwargs):
        raise RuntimeError("no lock in time")

    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A), person(E, "Sara", "8", "2000")])
        user, sara = user_of(db, connector), user_of(db, connector, "2000")
        # Recorded as usual: nothing to make up for.
        succeed(db, connector, edit(db, connector, user, key="edit-recorded"))
        # A rename only, and an update that failed on the machine.
        succeed(db, connector, edit(db, connector, sara, cnic=None, key="edit-rename"))
        succeed(db, connector, edit(db, connector, sara, cnic=C, key="edit-failed"), status="FAILED")
        db.commit()
        assert len(jobs_of(db)) == 1
        assert cc.record_missed_commands() == 0 and len(jobs_of(db)) == 1
        # Lost, but the person has another CNIC by now: that is a change of its own.
        user = db.get(DeviceUser, user.id)
        command = edit(db, connector, user, cnic=C, key="edit-lost")
        monkeypatch.setattr(cc, "_record", busy)
        succeed(db, connector, command)
        db.commit()
        monkeypatch.setattr(cc, "_record", real)
        cc._UNRECORDED.clear()
        set_cnic(user, D)
        db.commit()
        assert cc.record_missed_commands() == 0 and len(jobs_of(db)) == 1
        # An update of more than a day ago is not looked at.
        set_cnic(user, C)
        command.completed_at = utc_now() - timedelta(days=2)
        db.commit()
        cc.forget_kept()  # Looked at afresh, as after a restart.
        assert cc.record_missed_commands() == 0 and len(jobs_of(db)) == 1
        command.completed_at = utc_now()
        db.commit()
        assert cc.record_missed_commands() == 1 and len(jobs_of(db)) == 2  # Within the day it is.
        assert db.scalar(select(func.count(Item.id))) == 0
        assert db.scalar(select(func.count(AttendanceEvent.id))) == 0
