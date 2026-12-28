"""CNIC change: the faults an independent verification proved, each kept as a test.

Whose punches a change may move (a UID slot handed to another user ID, an
edit that carries no choice, an answer given on the card before the result of
the edit lands), what a replaced correction tells the operator, and the small
ones around a manual start and the waits. Every Oracle call goes to the
in-process Oracle of test_cnic_change.py; the CNICs are synthetic.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import select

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
from test_cnic_change_chains import in_oracle, jobs_of, lost_answer, refusal
from zk_add import cnic_change as cc
from zk_add.crypto import cnic_lookup, format_cnic
from zk_add.models import (
    CnicChangeJob as Job,
    Connector,
    DeviceCommand,
    DeviceUser,
)
from zk_add.service import (
    apply_command_update,
    delete_device_user_command,
    update_device_user_command,
)
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now


MARCH = datetime(2026, 3, 10, 4, tzinfo=timezone.utc)
SEPTEMBER = datetime(2026, 9, 10, 4, tzinfo=timezone.utc)
E = "3520255555555"
# The card of a replaced change once a different person has the ID. It begins
# with what stopped it: that very answer, or something else before the ID
# changed hands.
STOPPED_BY_IT = "A newer CNIC change says a different person now uses this ID, so this one stopped. "
HANDED_ON_LATER = (
    "A newer CNIC change replaced this one, "
    "and a later one says a different person now uses this ID. "
)
WARNING = (
    "They belong to the person who had this ID before. "
    "Do not use Past CNICs for them: it would move them to the person who has the ID now."
)
# It never started: nothing was sent to Oracle, it is not listed, nothing is needed.
# The person IT would correct them for is named: not "that person", which reads
# as the person who has the ID now.
NOT_SENT = (
    f"{WARNING} Leave them as they are. "
    "If they still have to be corrected for the person who had this ID before, ask IT."
)
# It had started: Oracle may hold the new CNIC for some, it is listed, and IT is asked.
MAYBE_SENT = (
    f"Oracle may already hold the new CNIC for some of them. {WARNING} "
    "Ask IT to correct them for the person who had this ID before, in the dashboard and in Oracle."
)


def held(db, connector, oracle: FakeOracle, cnic: str, count: int = 1, **more):
    """Punches the dashboard and Oracle both hold under ``cnic``."""
    events = [punch(db, connector, cnic=cnic, **more) for _ in range(count)]
    for event in events:
        oracle.hold(event, cnic)
    return events


def card(db, job) -> dict:
    return cc.serialize(db.get(Job, job.id), db)


def attention(db) -> list[str]:
    """The changes listed under "needs a look". The summary counts the very same ones."""
    listed = [row["job_id"] for row in cc.list_jobs(db, state="attention")["items"]]
    assert cc.summary(db)["counts"]["attention"] == len(listed)
    return listed


def tokens(db, user) -> dict[str, str]:
    return {group["cnic_masked"]: group["group_token"] for group in cc.past_cnics(db, user)}


# --------------------------------------------------------------------------
# A UID slot of the machine handed to another user ID is another person
# --------------------------------------------------------------------------


def test_a_uid_slot_given_to_another_user_id_is_not_a_cnic_change_of_the_first_person(
    store, monkeypatch
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])  # Ali: user ID 1034 in UID slot 7.
        [first_sent] = held(db, connector, oracle, A, when=utc_now() - timedelta(days=3))
        [sent] = held(db, connector, oracle, A, when=utc_now() - timedelta(days=2))
        unsent = punch(db, connector, cnic=A, status="PENDING", when=utc_now() - timedelta(days=1))
        # Ali's CNIC is fixed (the same person): A -> B.
        succeed(db, connector, edit(db, connector, user_of(db, connector), past_attendance="UPDATE"))
        db.commit()
        [first] = jobs_of(db)
    assert step(oracle).worked  # One of three corrected, then it is interrupted.
    assert in_oracle(oracle, [first_sent]) == [B]
    with store() as db:
        connector = db.get(Connector, connector.id)
        # Ali is removed on the machine; Sara is enrolled as user ID 2000 and gets UID slot 7.
        snapshot(db, connector, [("7", "2000", f"Sara-{C}")])
        db.commit()
        # That is not Ali's CNIC changing: nothing is recorded and nobody is asked "same person?".
        [only] = jobs_of(db)
        assert only.id == first.id and only.status != "SUPERSEDED"
        assert cc.summary(db)["counts"]["awaiting"] == 0
        # The person who has Ali's user ID today: nobody. His card keeps his
        # name, and Sara has no change of her own.
        assert cc._holder(db, only) is None
        assert card(db, only)["user"] == {
            "user_key": None, "user_id": "1034", "display_name": "Ali"}
        assert cc.unfinished_job(db, user_of(db, connector, "2000")) is None
    drain(oracle)
    with store() as db:
        waiting = db.get(Job, first.id)
        assert (waiting.status, waiting.wait_code) == (
            "WAITING_ORACLE", "CNIC_CHANGE_USER_NOT_ACTIVE")
    # Ali's other punches were left alone, and nothing was asked for Sara's user ID.
    assert {body["user_id"] for body in oracle.calls("changes")} == {"1034"}
    assert in_oracle(oracle, [sent]) == [A] and event_cnic(store, sent) == A
    assert event_cnic(store, unsent) == A

    # Sara's own CNIC is then corrected on the machine. That is her change only.
    with store() as db:
        connector = db.get(Connector, connector.id)
        [saras] = held(db, connector, oracle, C, user_id="2000")
        snapshot(db, connector, [("7", "2000", f"Sara-{D}")])
        db.commit()
        alis, hers = jobs_of(db)
        assert (hers.user_id, hers.status) == ("2000", "AWAITING_DECISION")
        assert hers.from_hashes == [cnic_lookup(C)] and cc._carried_on(db, hers) == []
        said = card(db, hers)["detail_text"]
        assert said == "The CNIC was changed on the machine. Choose what to do with past attendance."
        # Ali's correction had to give way (one unfinished change per saved
        # row). Its card says why, and it is listed under "needs a look".
        assert alis.status == "SUPERSEDED"
        assert card(db, alis)["detail_text"] == (
            "This user ID's place on the machine was given to another user ID, "
            "so this change stopped. 2 punches stay under the old CNIC."
        )
        assert attention(db) == [alis.job_id]
        assert [row.after["carried_on"] for row in db.scalars(
            select(cc.AuditEvent).where(cc.AuditEvent.action == "CNIC_CHANGE_SUPERSEDED")
        )] == [False]
        cc.decide(db, hers, "UPDATE", None, ADMIN)  # "Same person", for Sara.
        db.commit()
    drain(oracle)
    done = assert_counters(store, hers)
    assert done.status == "COMPLETED" and done.total_items == 1
    assert in_oracle(oracle, [saras]) == [D] and event_cnic(store, saras) == D
    # Not one punch of Ali carries Sara's CNIC, in Oracle or on the dashboard.
    assert in_oracle(oracle, [first_sent, sent]) == [B, A]
    assert [event_cnic(store, event) for event in (first_sent, sent, unsent)] == [B, A, A]
    asked_for_sara = [body for body in oracle.calls("changes") if body["user_id"] == "2000"]
    assert [item["event_uid"] for body in asked_for_sara for item in body["items"]] == [
        saras.event_uid]


def test_a_correction_is_never_carried_on_into_a_change_of_another_user_id(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        sent = held(db, connector, oracle, A, 2)
        unsent = punch(db, connector, cnic=A, status="PENDING")
        succeed(db, connector, edit(db, connector, user_of(db, connector), past_attendance="UPDATE"))
        db.commit()
        [first] = jobs_of(db)
    assert step(oracle).worked  # A -> B started: one punch corrected.
    with store() as db:
        connector = db.get(Connector, connector.id)
        # The slot goes to user ID 2000, who has the very CNIC the correction goes to...
        snapshot(db, connector, [("7", "2000", f"Sara-{B}")])
        db.commit()
        assert [job.id for job in jobs_of(db)] == [first.id]
        # ...and that CNIC is then changed on the machine. B -> C follows on
        # from A -> B, but it is a change of another user ID.
        snapshot(db, connector, [("7", "2000", f"Sara-{C}")])
        db.commit()
        _alis, hers = jobs_of(db)
        assert hers.user_id == "2000" and hers.from_hashes == [cnic_lookup(B)]
        assert "earlier correction" not in card(db, hers)["detail_text"]
        cc.decide(db, hers, "UPDATE", None, ADMIN)
        db.commit()
    drain(oracle)
    done = assert_counters(store, hers)
    assert done.status == "COMPLETED" and done.total_items == 0 and items_of(store, hers) == []
    assert {body["user_id"] for body in oracle.calls("changes")} == {"1034"}
    assert sorted(in_oracle(oracle, sent)) == [A, B] and event_cnic(store, unsent) == A


def test_a_recording_made_up_for_later_is_dropped_when_the_row_holds_another_user_id(
    store, monkeypatch
):
    real = cc._record

    def lost(*_args, **_kwargs):
        raise RuntimeError("the recording was lost")

    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        user = user_of(db, connector)
        command = edit(db, connector, user, key="edit-0001", past_attendance="UPDATE")
        monkeypatch.setattr(cc, "_record", lost)
        succeed(db, connector, command)  # Ali: A -> B; the recording fails and is kept.
        db.commit()
        assert len(cc._UNRECORDED) == 1 and not jobs_of(db)
        # Before it is made up for, the slot goes to user ID 2000, who has the same CNIC.
        snapshot(db, connector, [("7", "2000", f"Sara-{B}")])
        db.commit()
        monkeypatch.setattr(cc, "_record", real)
        cc._UNRECORDED[0]["not_before"] = 0.0
        # Neither the kept recording nor the look at recent user updates makes
        # it a change of user ID 2000.
        assert cc.record_missed() == 0 and not cc._UNRECORDED
        assert cc.record_missed_commands() == 0
        assert not jobs_of(db)


def test_an_edit_result_that_lands_after_the_slot_went_to_another_user_id_leaves_that_row_alone(
    store,
):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])  # Ali: user ID 1034 in UID slot 7.
        command = edit(db, connector, user_of(db, connector), past_attendance="UPDATE")  # A -> B.
        db.commit()
        # Before its result lands, Ali is removed and Sara (user ID 2000, CNIC C) gets slot 7.
        snapshot(db, connector, [("7", "2000", f"Sara-{C}")])
        saras = held(db, connector, oracle, D, 2, user_id="2000")  # Her older punches, under D.
        db.commit()
        sara = user_of(db, connector, "2000")
        version, name, role = sara.row_version, sara.machine_name_encrypted, sara.privilege
        assert sara.current_command_id == command.id
        succeed(db, connector, db.get(DeviceCommand, command.id))  # The late result.
        db.commit()
        # The row is Sara's: the edit's name and CNIC are not written onto it.
        # Only the finished command lets go of the row.
        sara = user_of(db, connector, "2000")
        assert (sara.display_name, sara.cnic_lookup_hash) == ("Sara", cnic_lookup(C))
        assert (sara.row_version, sara.machine_name_encrypted, sara.privilege) == (
            version, name, role)
        assert sara.current_command_id is None
        assert db.get(DeviceCommand, command.id).status == "SUCCEEDED"
        assert not jobs_of(db)  # And it is not a CNIC change of anyone.
        # Past CNICs for Sara goes to her own CNIC, not to the one of Ali's edit.
        offered = tokens(db, sara)
        assert list(offered) == [format_cnic(D)]
        manual = cc.start_manual(
            db, sara, offered[format_cnic(D)], None, ADMIN, confirmed_same_person=True,  # Another name.
        )
        db.commit()
    drain(oracle)
    assert assert_counters(store, manual).status == "COMPLETED"
    assert in_oracle(oracle, saras) == [C, C]
    assert [event_cnic(store, event) for event in saras] == [C, C]


def test_a_delete_result_that_lands_after_the_slot_went_to_another_user_id_leaves_that_row_alone(
    store,
):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        ali = user_of(db, connector)
        command = delete_device_user_command(
            db, connector=connector, user=ali, expected_version=ali.row_version,
            typed_confirmation=ali.user_id, idempotency_key="delete-0001", actor=ADMIN,
        )
        db.commit()
        # The machine removes Ali; before the result lands its list shows Sara in his slot.
        snapshot(db, connector, [("7", "2000", f"Sara-{C}")])
        db.commit()
        apply_command_update(
            db, connector=connector, command_id=command.command_id, status="SUCCEEDED",
            result={"user_absent": True, "attendance_count_before": 5, "attendance_count_after": 5},
            error_code=None, error_message=None,
        )
        db.commit()
        assert db.get(DeviceCommand, command.id).status == "SUCCEEDED"
        # Sara is on the machine: her row is not marked as removed by the operator.
        sara = user_of(db, connector, "2000")
        assert sara is not None and sara.id == ali.id and sara.present
        assert (sara.deleted_at, sara.deleted_by, sara.current_command_id) == (None, None, None)
        # The machine's next list finds her as she is: one row, no second one.
        snapshot(db, connector, [("7", "2000", f"Sara-{C}")])
        db.commit()
        rows = db.scalars(select(DeviceUser).where(DeviceUser.zkt_device_id == sara.zkt_device_id))
        assert [(row.user_id, row.lifecycle_state) for row in rows] == [("2000", "ACTIVE")]


def test_a_delete_result_for_the_user_the_row_still_holds_removes_the_user(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        ali = user_of(db, connector)
        command = delete_device_user_command(
            db, connector=connector, user=ali, expected_version=ali.row_version,
            typed_confirmation=ali.user_id, idempotency_key="delete-0001", actor=ADMIN,
        )
        apply_command_update(
            db, connector=connector, command_id=command.command_id, status="SUCCEEDED",
            result={"user_absent": True, "attendance_count_before": 5, "attendance_count_after": 5},
            error_code=None, error_message=None,
        )
        db.commit()
        gone = db.get(DeviceUser, ali.id)
        assert (gone.lifecycle_state, gone.present, gone.deleted_by) == ("DELETED", False, ADMIN)
        assert gone.current_command_id is None


# --------------------------------------------------------------------------
# The answer given on the card stands when the result of the edit lands later
# --------------------------------------------------------------------------


def answered_before_the_result(store, oracle, *, dialog, answer, since=None, finish=True):
    """An edit A -> B whose user list arrives first; the operator answers the
    card; only then the result of the edit is applied."""
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Previous Holder")])
        [march] = held(db, connector, oracle, A, when=MARCH)
        [september] = held(db, connector, oracle, A, when=SEPTEMBER)
        more = {"past_attendance": dialog} if dialog else {}
        command = edit(db, connector, user_of(db, connector), **more)
        snapshot(db, connector, [person(B, "Hamid")])  # The machine's list comes first.
        [waiting] = jobs_of(db)
        assert waiting.status == "AWAITING_DECISION"
        cc.decide(db, waiting, answer, since, ADMIN)  # The operator answers the card.
        db.commit()
    if finish:
        drain(oracle)
    with store() as db:
        connector = db.get(Connector, connector.id)
        succeed(db, connector, db.get(DeviceCommand, command.id))  # Only now the result lands.
        db.commit()
    drain(oracle)
    with store() as db:
        jobs = jobs_of(db)
    return jobs, command, in_oracle(oracle, [march, september])


@pytest.mark.parametrize("dialog", [None, "UPDATE"])
def test_a_late_edit_result_does_not_undo_leave_as_it_is_answered_on_the_card(store, dialog):
    jobs, command, now_in_oracle = answered_before_the_result(
        store, FakeOracle(), dialog=dialog, answer="KEEP")
    [job] = jobs  # Still one change, not a second one with the dialog's choice.
    assert (job.status, job.decision, job.command_id) == ("KEPT", "KEEP", command.id)
    assert now_in_oracle == [A, A]


@pytest.mark.parametrize("finish", [True, False])
def test_a_late_edit_result_does_not_widen_a_start_date_answered_on_the_card(store, finish):
    jobs, command, now_in_oracle = answered_before_the_result(
        store, FakeOracle(), dialog="UPDATE", answer="UPDATE", since=date(2026, 6, 1),
        finish=finish,
    )
    [job] = jobs
    assert (job.status, job.from_date, job.total_items) == ("COMPLETED", date(2026, 6, 1), 1)
    # The March punch of the earlier holder of the ID stays where it was.
    assert now_in_oracle == [A, B]


def test_a_different_person_in_the_edit_still_stops_a_same_person_answer_on_the_card(store):
    # The two answers disagree: nothing more is moved.
    jobs, _command, now_in_oracle = answered_before_the_result(
        store, FakeOracle(), dialog="KEEP", answer="UPDATE", finish=False)
    first, second = jobs
    assert (first.status, second.status, second.decision) == ("SUPERSEDED", "KEPT", "KEEP")
    assert now_in_oracle == [A, A]


def test_an_earlier_edit_of_the_same_change_is_not_mistaken_for_an_answer(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        user = user_of(db, connector)
        succeed(db, connector, edit(db, connector, user, key="edit-0001", past_attendance="KEEP"))
        succeed(db, connector, edit(db, connector, user, cnic=A, key="edit-0002", past_attendance="KEEP"))
        events = held(db, connector, oracle, A, 2)
        # A -> B once more, later, this time for the same person.
        succeed(db, connector, edit(db, connector, user, key="edit-0003", past_attendance="UPDATE"))
        db.commit()
        assert [(job.decision, job.status) for job in jobs_of(db)] == [
            ("KEEP", "KEPT"), ("KEEP", "KEPT"), ("UPDATE", "QUEUED")]
    drain(oracle)
    assert in_oracle(oracle, events) == [B, B]


# --------------------------------------------------------------------------
# An edit that carries no choice moves nothing before the operator is asked
# --------------------------------------------------------------------------


def test_an_edit_without_a_choice_for_past_attendance_asks_before_anything_moves(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        alis = held(db, connector, oracle, A, 3)
        user = user_of(db, connector)
        # What a screen without the "Past attendance" block sends: the user ID
        # is given to Bilal, name and CNIC, and no choice.
        command = update_device_user_command(
            db, connector=connector, user=user, display_name="Bilal", cnic=B, shift_worker=None,
            privilege=None, expected_version=user.row_version, idempotency_key="new-ui-edit-1",
            actor=ADMIN,
        )
        succeed(db, connector, command)
        db.commit()
        [job] = jobs_of(db)
        assert (job.source, job.decision, job.status) == (
            "OPERATOR_EDIT", "PENDING", "AWAITING_DECISION")
        assert job.decided_by is None and job.created_by == ADMIN and job.command_id == command.id
        shown = card(db, job)
        assert shown["status_text"] == "Waiting for your decision" and shown["can"]["decide"]
        assert shown["detail_text"] == (
            "The CNIC was changed in the dashboard without a choice for past attendance. "
            "Choose what to do with past attendance."
        )
        assert cc.summary(db)["counts"]["awaiting"] == 1
    drain(oracle)
    assert not oracle.calls("changes") and in_oracle(oracle, alis) == [A, A, A]
    assert [event_cnic(store, event) for event in alis] == [A, A, A]
    with store() as db:
        cc.decide(db, db.get(Job, job.id), "KEEP", None, ADMIN)  # A different person.
        db.commit()
    drain(oracle)
    assert in_oracle(oracle, alis) == [A, A, A]


def test_an_edit_without_a_choice_leaves_the_question_the_machine_already_raised(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        command = edit(db, connector, user_of(db, connector))  # No choice.
        snapshot(db, connector, [person(B)])  # The machine's list first: one question.
        succeed(db, connector, command)
        db.commit()
        [job] = jobs_of(db)
        assert (job.source, job.status, job.command_id) == (
            "OPERATOR_EDIT", "AWAITING_DECISION", command.id)


def test_an_edit_without_a_choice_does_not_ask_again_about_a_correction_under_way(store):
    with store() as db:
        connector, user, first, _events = start(db)  # A -> B, decided: correct.
        again = record(db, user, A, decision="PENDING", command_id=77)
        db.commit()
        assert again.id == first.id and [job.status for job in jobs_of(db)] == ["QUEUED"]


# --------------------------------------------------------------------------
# A manual start never closes, or widens, a question that is still open
# --------------------------------------------------------------------------


def test_correct_these_punches_on_a_waiting_change_that_covers_more_is_answered_on_its_card(
    store, monkeypatch
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(D)])
        olds = held(db, connector, oracle, D, 3)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=A,
                                    past_attendance="UPDATE"))  # D -> A, same person.
        db.commit()
    assert step(oracle).worked  # One of the three D punches is now A.
    with store() as db:
        connector = db.get(Connector, connector.id)
        snapshot(db, connector, [person(B, "Bilal")])  # A -> B waits; it carries D -> A on.
        db.commit()
        user = user_of(db, connector)
        waiting = jobs_of(db)[-1]
        assert waiting.status == "AWAITING_DECISION" and len(cc._coverage(waiting)) == 2
        listed = {group["cnic_masked"]: group["total"] for group in cc.past_cnics(db, user)}
        assert listed == {format_cnic(D): 2, format_cnic(A): 1}
        # The A row says one punch. Starting it would decide the waiting
        # change, which moves the D punches too: that is answered on its card.
        assert refusal(
            lambda: cc.start_manual(db, user, tokens(db, user)[format_cnic(A)], None, ADMIN)
        ) == "CNIC_CHANGE_DECIDE_FIRST"
        assert db.get(Job, waiting.id).status == "AWAITING_DECISION"
    drain(oracle)
    assert sorted(in_oracle(oracle, olds)) == [A, D, D]


def test_a_manual_start_does_not_close_a_question_raised_on_the_backup_board(store):
    oracle = FakeOracle()
    with store() as db:
        main = make_connector(db)
        backup = make_connector(db, mac="e0:72:a1:00:00:52", zone="LF-ZONE-SWAT-01-DUP")
        main.redundancy_role, backup.redundancy_role = "PRIMARY", "BACKUP"
        backup.primary_connector_id = main.id
        db.flush()
        snapshot(db, main, [person(A, "Ali")])
        snapshot(db, backup, [person(A, "Ali")])
        under_a = held(db, main, oracle, A, 2)
        [older] = held(db, main, oracle, D)
        snapshot(db, backup, [person(B, "Bilal")])  # Recorded from the backup board: it waits.
        snapshot(db, main, [person(B, "Bilal")])
        db.commit()
        [waiting] = jobs_of(db)
        user = user_of(db, main)
        assert waiting.device_user_id != user.id  # The question belongs to the other board's row.
        assert refusal(
            lambda: cc.start_manual(db, user, tokens(db, user)[format_cnic(D)], None, ADMIN)
        ) == "CNIC_CHANGE_DECIDE_FIRST"
        [still] = jobs_of(db)
        assert still.status == "AWAITING_DECISION"
        # Once it is answered, the older CNIC can be corrected from the main device's row.
        cc.decide(db, still, "KEEP", None, ADMIN)
        db.commit()
        manual = cc.start_manual(
            db, user, tokens(db, user)[format_cnic(D)], None, ADMIN, confirmed_same_person=True,  # Another name.
        )
        db.commit()
    drain(oracle)
    assert assert_counters(store, manual).status == "COMPLETED"
    assert in_oracle(oracle, under_a) == [A, A] and in_oracle(oracle, [older]) == [B]


def test_the_same_key_for_another_older_cnic_is_refused_not_answered(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(C)])
        held(db, connector, oracle, A, 2)
        held(db, connector, oracle, B, 1, when=utc_now() - timedelta(days=9))
        db.commit()
        user = user_of(db, connector)
        mine = tokens(db, user)
        key = "manual-key-0001"
        first = cc.start_manual(db, user, mine[format_cnic(A)], None, ADMIN, idempotency_key=key)
        db.commit()
        # The same request again (a double click): the same change, nothing new.
        again = cc.start_manual(db, user, mine[format_cnic(A)], None, ADMIN, idempotency_key=key)
        assert again.id == first.id
        # A list opened a minute later signs the same CNICs with another
        # expiry: still the same request.
        later = cc.past_cnics(db, user, now=utc_now() + timedelta(minutes=1))
        fresh = {group["cnic_masked"]: group["group_token"] for group in later}
        assert fresh[format_cnic(A)] != mine[format_cnic(A)]
        assert cc.start_manual(
            db, user, fresh[format_cnic(A)], None, ADMIN, idempotency_key=key).id == first.id
        # The same key for the other older CNIC, or with something that is no token.
        for other in (mine[format_cnic(B)], "not-a-token", f"12.{'0' * 64}"):
            assert refusal(
                lambda other=other: cc.start_manual(db, user, other, None, ADMIN, idempotency_key=key)
            ) == "IDEMPOTENCY_KEY_REUSED"
        assert [job.old_cnic_lookup_hash for job in jobs_of(db)] == [cnic_lookup(A)]


# --------------------------------------------------------------------------
# A paused correction is not finished behind the operator's back
# --------------------------------------------------------------------------


def paused_after_one_of_three(store, oracle):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        events = held(db, connector, oracle, A, 3)
        succeed(db, connector, edit(db, connector, user_of(db, connector), past_attendance="UPDATE"))
        db.commit()
        [first] = jobs_of(db)
    assert step(oracle).worked  # One of three corrected.
    with store() as db:
        cc.pause(db, db.get(Job, first.id), ADMIN)
        db.commit()
    return connector, first, events


def test_a_paused_correction_is_not_carried_on_by_the_next_change(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    connector, first, events = paused_after_one_of_three(store, oracle)
    with store() as db:
        connector = db.get(Connector, connector.id)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=C,
                                    key="edit-0002", past_attendance="UPDATE"))  # B -> C.
        db.commit()
        _first, second = jobs_of(db)
        assert second.from_hashes == [cnic_lookup(B)] and cc._carried_on(db, second) == []
        assert card(db, second)["detail_text"] == "Past attendance will be corrected shortly."
        assert card(db, first)["detail_text"] == (
            "A newer CNIC change for this person replaced this one. "
            "2 punches stay under the old CNIC. Use Past CNICs to correct them."
        )
        assert attention(db) == [first.job_id]
    for _ in range(4):
        drain(oracle)
    # The punch already corrected follows the person; the two the operator
    # stopped at stay where they were.
    assert sorted(in_oracle(oracle, events)) == [A, A, C]
    # They are still there to be corrected by hand, and then nothing is left to look at.
    with store() as db:
        user = user_of(db, db.get(Connector, connector.id))
        manual = cc.start_manual(db, user, tokens(db, user)[format_cnic(A)], None, ADMIN)
        db.commit()
    for _ in range(4):
        drain(oracle)
    assert assert_counters(store, manual).status == "COMPLETED"
    assert in_oracle(oracle, events) == [C, C, C]
    with store() as db:
        assert attention(db) == []
        assert card(db, first)["detail_text"] == (
            "A newer CNIC change for this person replaced this one.")


def test_changing_back_still_undoes_a_paused_correction(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    connector, first, events = paused_after_one_of_three(store, oracle)
    with store() as db:
        connector = db.get(Connector, connector.id)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=A,
                                    key="edit-0002", past_attendance="UPDATE"))  # B -> A.
        db.commit()
        _first, back = jobs_of(db)
        assert [job.id for job in cc._carried_on(db, back)] == [first.id]
        assert card(db, first)["detail_text"] == "A newer CNIC change for this person took over."
        assert attention(db) == []
    for _ in range(6):
        drain(oracle)
        make_due(store, back)
    assert in_oracle(oracle, events) == [A, A, A]
    assert [event_cnic(store, event) for event in events] == [A, A, A]


# --------------------------------------------------------------------------
# What a replaced correction tells the operator
# --------------------------------------------------------------------------


def test_after_a_different_person_the_stopped_correction_does_not_point_to_past_cnics(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, user, first, events = start(db, punches=4, in_oracle=oracle)  # A -> B, queued.
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        record(db, user, B, decision="KEEP")  # A different person now uses this ID.
        db.commit()
        said = card(db, first)["detail_text"]
        assert said == f"{STOPPED_BY_IT}Its punches stay under the old CNIC. {NOT_SENT}"
        assert "Use Past CNICs" not in said
        # It had not started: nothing was sent to Oracle for it, and the only
        # thing that would take it off the list is the Past CNICs move its
        # card forbids. So it is not listed, and the card says what to do.
        assert attention(db) == []
        assert cc.summary(db)["counts"] == {"active": 0, "awaiting": 0, "attention": 0, "total": 2}
    drain(oracle)
    assert in_oracle(oracle, events) == [A] * 4


def test_a_lost_answer_and_then_a_different_person_is_flagged_not_called_unchanged(store):
    oracle = FakeOracle()
    _connector, user, first, events = lost_answer(store, oracle)  # Oracle moved all three to B.
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        record(db, user, B, decision="KEEP")
        db.commit()
    drain(oracle)
    # The dashboard and Oracle differ, and the operator is told so.
    assert [event_cnic(store, event) for event in events] == [A, A, A]
    assert in_oracle(oracle, events) == [B, B, B]
    with store() as db:
        assert card(db, first)["detail_text"] == (
            f"{STOPPED_BY_IT}3 punches stay under the old CNIC. {MAYBE_SENT}"
        )
        # It had started, so it stays under "needs a look".
        assert attention(db) == [first.job_id]


@pytest.mark.parametrize("lost", [False, True])
def test_a_correction_dropped_by_changes_nobody_decided_says_so_and_is_listed(store, lost):
    oracle = FakeOracle()
    if lost:  # Oracle moved all three to B; the answer never arrived.
        connector, _user, first, events = lost_answer(store, oracle)
    else:  # The correction had not started yet.
        with store() as db:
            connector, _user, first, events = start(db, punches=3, in_oracle=oracle)
    with store() as db:
        connector = db.get(Connector, connector.id)
        snapshot(db, connector, [person(C)])  # B -> C on the machine: it takes A -> B over, and waits.
        db.commit()
        assert card(db, first)["detail_text"] == (
            "A newer CNIC change for this person took over. It is waiting for your decision.")
        assert attention(db) == []
        snapshot(db, connector, [person(D)])  # C -> D before anyone answered.
        db.commit()
        first_row, second, third = jobs_of(db)
        assert [job.status for job in (first_row, second, third)] == [
            "SUPERSEDED", "SUPERSEDED", "AWAITING_DECISION"]
        assert third.from_hashes == [cnic_lookup(C)]
        # Nothing "took over": the change in between was never decided.
        before = "3 punches stay" if lost else "Its punches stay"
        lead = (
            "A newer CNIC change for this person replaced this one. " if lost
            else "A newer CNIC change for this person replaced this one before it started. "
        )
        assert card(db, first)["detail_text"] == (
            f"{lead}{before} under the old CNIC. Use Past CNICs to correct them.")
        assert attention(db) == [first.job_id]
        # The card that can still be decided says that it does not cover it.
        assert card(db, third)["detail_text"] == (
            "The CNIC was changed on the machine. Choose what to do with past attendance. "
            "An earlier correction for this person stopped before it finished and is not part "
            "of this decision. It is listed under the changes that need a look."
        )
        cc.decide(db, third, "UPDATE", None, ADMIN)  # Same person.
        db.commit()
    drain(oracle)
    assert assert_counters(store, third).status == "COMPLETED"
    assert [event_cnic(store, event) for event in events] == [A, A, A]
    with store() as db:
        assert attention(db) == [first.job_id]
        # Following the card: Past CNICs, "Correct these punches".
        user = user_of(db, db.get(Connector, connector.id))
        manual = cc.start_manual(db, user, tokens(db, user)[format_cnic(A)], None, ADMIN)
        db.commit()
    for _ in range(4):
        drain(oracle)
        make_due(store, manual)
    assert assert_counters(store, manual).status == "COMPLETED"
    # Oracle held B after the lost answer, the dashboard A: both end at D.
    assert in_oracle(oracle, events) == [D, D, D]
    assert [event_cnic(store, event) for event in events] == [D, D, D]
    with store() as db:
        assert attention(db) == []  # Corrected: nothing is left to look at.


# --------------------------------------------------------------------------
# After "a different person" for the ID, no earlier change points to Past CNICs
# --------------------------------------------------------------------------


def test_a_paused_correction_replaced_by_unanswered_changes_stops_pointing_to_past_cnics(
    store, monkeypatch
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    connector, first, events = paused_after_one_of_three(store, oracle)  # A -> B: 1 of 3, paused.
    with store() as db:
        connector = db.get(Connector, connector.id)
        snapshot(db, connector, [person(C)])  # B -> C on the machine. Nobody answers.
        db.commit()
        snapshot(db, connector, [person(D)])  # C -> D on the machine.
        db.commit()
        _first, second, third = jobs_of(db)
        # So far it is the same person as far as anyone has said.
        assert card(db, first)["detail_text"] == (
            "A newer CNIC change for this person replaced this one. "
            "2 punches stay under the old CNIC. Use Past CNICs to correct them."
        )
        cc.decide(db, third, "KEEP", None, ADMIN)  # The last card: a different person.
        db.commit()
        assert [job.status for job in jobs_of(db)] == ["SUPERSEDED", "SUPERSEDED", "KEPT"]
        # The paused correction was not replaced by that answer, but the ID
        # changed hands after it: Past CNICs would move its two punches to
        # the person who has the ID now.
        assert card(db, first)["detail_text"] == (
            f"{HANDED_ON_LATER}2 punches stay under the old CNIC. {MAYBE_SENT}"
        )
        assert card(db, second)["detail_text"] == (
            f"{STOPPED_BY_IT}Its punches stay under the old CNIC. {NOT_SENT}")
        assert all("Use Past CNICs" not in card(db, job)["detail_text"] for job in jobs_of(db))
        assert attention(db) == [first.job_id]  # It had started.
    drain(oracle)
    assert sorted(in_oracle(oracle, events)) == [A, A, B]
    assert sorted(event_cnic(store, event) for event in events) == [A, A, B]


def test_a_different_person_long_after_a_correction_stopped_takes_the_past_cnics_advice_away(
    store, monkeypatch
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    connector, first, events = paused_after_one_of_three(store, oracle)  # A -> B: 1 of 3, paused.
    with store() as db:
        connector = db.get(Connector, connector.id)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=C,
                                    key="edit-0002", past_attendance="UPDATE"))  # B -> C, same person.
        db.commit()
    for _ in range(4):
        drain(oracle)
    with store() as db:
        assert card(db, first)["detail_text"].endswith("Use Past CNICs to correct them.")
        assert attention(db) == [first.job_id]
        # Much later the user ID is given to someone else: C -> D, a different person.
        connector = db.get(Connector, connector.id)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=D,
                                    key="edit-0003", past_attendance="KEEP"))
        db.commit()
        _first, second, third = jobs_of(db)
        assert (second.status, third.status) == ("COMPLETED", "KEPT")
        assert card(db, first)["detail_text"] == (
            f"{HANDED_ON_LATER}2 punches stay under the old CNIC. {MAYBE_SENT}"
        )
        assert attention(db) == [first.job_id]
    drain(oracle)
    assert sorted(in_oracle(oracle, events)) == [A, A, C]


def test_changes_nobody_answered_stop_pointing_to_past_cnics_after_a_different_person(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        events = held(db, connector, oracle, A, 2)
        db.commit()
        for cnic in (B, C, D):  # Three changes on the machine. Nobody answers the first two.
            snapshot(db, connector, [person(cnic, "Ali")])
            db.commit()
        first, second, third = jobs_of(db)
        assert card(db, first)["detail_text"] == (
            "A newer CNIC change for this person replaced this one before it was decided. "
            "Its punches stay under the old CNIC. Use Past CNICs to correct them."
        )
        cc.decide(db, third, "KEEP", None, ADMIN)  # A different person now uses this ID.
        db.commit()
        # No card says "Use Past CNICs" while the one next to it says "Do not".
        assert card(db, first)["detail_text"] == (
            f"{HANDED_ON_LATER}Its punches stay under the old CNIC. {NOT_SENT}")
        # Nobody punched under B: the card does not speak of punches that are not there.
        assert card(db, second)["detail_text"] == STOPPED_BY_IT.strip()
        assert attention(db) == []
    drain(oracle)
    assert in_oracle(oracle, events) == [A, A]


def test_a_correction_dropped_before_it_started_needs_no_look_after_a_later_different_person(
    store,
):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, first, events = start(db, punches=3, in_oracle=oracle)  # A -> B, queued.
        snapshot(db, connector, [person(C)])  # Two changes on the machine nobody answers...
        db.commit()
        snapshot(db, connector, [person(D)])
        db.commit()
        cc.decide(db, jobs_of(db)[-1], "UPDATE", None, ADMIN)  # ...then "Same person" on the last.
        db.commit()
    drain(oracle)
    with store() as db:
        assert card(db, first)["detail_text"].endswith("Use Past CNICs to correct them.")
        assert attention(db) == [first.job_id]
        connector = db.get(Connector, connector.id)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=E,
                                    key="edit-0009", past_attendance="KEEP"))  # D -> E, someone else.
        db.commit()
        assert card(db, first)["detail_text"] == (
            f"{HANDED_ON_LATER}Its punches stay under the old CNIC. {NOT_SENT}")
        # Nothing was ever sent to Oracle for it, and Past CNICs is no longer
        # the way: there is nothing left to look at.
        assert attention(db) == []
    drain(oracle)
    assert in_oracle(oracle, events) == [A, A, A]
    assert [event_cnic(store, event) for event in events] == [A, A, A]


@pytest.mark.parametrize("back", ["UPDATE", "KEEP"])
def test_past_cnics_is_the_way_again_when_the_id_carries_the_corrections_own_cnic_again(
    store, monkeypatch, back
):
    """ "A different person" was a mistake and the CNIC was put back ("Same
    person"), or the ID went back to the earlier person (again "a different
    person"). Either way the ID carries the CNIC the correction was moving
    its punches to, so Past CNICs does what the operator had decided for them."""
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    connector, first, events = paused_after_one_of_three(store, oracle)  # A -> B: 1 of 3, paused.
    with store() as db:
        connector = db.get(Connector, connector.id)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=C,
                                    key="edit-0002", past_attendance="KEEP"))  # B -> C, someone else.
        db.commit()
        assert card(db, first)["detail_text"] == (
            f"{STOPPED_BY_IT}2 punches stay under the old CNIC. {MAYBE_SENT}"
        )
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=B,
                                    key="edit-0003", past_attendance=back))  # C -> B again.
        db.commit()
        assert card(db, first)["detail_text"] == (
            "A newer CNIC change for this person replaced this one. "
            "2 punches stay under the old CNIC. Use Past CNICs to correct them."
        )
        assert attention(db) == [first.job_id]
    for _ in range(4):
        drain(oracle)
    # Following the card moves the two punches to B, where the operator had decided they go.
    with store() as db:
        user = user_of(db, db.get(Connector, connector.id))
        manual = cc.start_manual(db, user, tokens(db, user)[format_cnic(A)], None, ADMIN)
        db.commit()
    for _ in range(4):
        drain(oracle)
        make_due(store, manual)
    assert assert_counters(store, manual).status == "COMPLETED"
    assert in_oracle(oracle, events) == [B, B, B]
    assert [event_cnic(store, event) for event in events] == [B, B, B]
    with store() as db:
        assert attention(db) == []


def test_an_undone_different_person_answer_counts_again_when_the_id_changes_hands_once_more(
    store, monkeypatch
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    connector, first, _events = paused_after_one_of_three(store, oracle)  # A -> B: 1 of 3, paused.
    with store() as db:
        connector = db.get(Connector, connector.id)
        for number, (cnic, choice) in enumerate([(C, "KEEP"), (B, "UPDATE"), (D, "KEEP")], 2):
            succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=cnic,
                                        key=f"edit-000{number}", past_attendance=choice))
            db.commit()
        # B -> C someone else, C -> B put back, B -> D someone else: the ID is not at B any more.
        assert "Use Past CNICs" not in card(db, first)["detail_text"]
        assert card(db, first)["detail_text"].endswith(MAYBE_SENT)


def test_a_change_nobody_decided_keeps_the_warning_when_the_id_carries_its_new_cnic_again(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Ali")])
        held(db, connector, oracle, A, 2)
        db.commit()
        for cnic in (B, C):  # A -> B, then B -> C on the machine; nobody answers A -> B.
            snapshot(db, connector, [person(cnic, "Ali")])
            db.commit()
        first, second = jobs_of(db)
        cc.decide(db, second, "KEEP", None, ADMIN)  # A different person now uses this ID.
        db.commit()
        snapshot(db, connector, [person(B, "Ali")])  # C -> B on the machine.
        db.commit()
        # Nobody ever said the punches under A belong to the person with B.
        assert card(db, first)["detail_text"] == (
            f"{STOPPED_BY_IT}Its punches stay under the old CNIC. {NOT_SENT}")


# --------------------------------------------------------------------------
# The ID back with the person who had it before "a different person"
# --------------------------------------------------------------------------

# The card of a replaced change whose punches an earlier "a different person"
# answer keeps apart from the person who has the ID now.
HANDED_BACK = (
    "A newer CNIC change replaced this one, "
    "and an earlier one says the person who has this ID now is a different person. "
)


def ali_then_bilal(db, oracle, bilal_punches: int):
    """Ali (A) has user ID 1034; then it is Bilal's (B): "a different person"."""
    connector = make_connector(db)
    snapshot(db, connector, [person(A, "Ali")])
    alis = held(db, connector, oracle, A, 2)
    db.commit()
    succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=B,
                                key="edit-0001", past_attendance="KEEP"))
    db.commit()
    bilals = held(db, connector, oracle, B, bilal_punches)
    db.commit()
    return connector, alis, bilals


def test_an_unanswered_change_back_to_the_earlier_person_does_not_point_to_past_cnics(store):
    """The machine later shows Ali's CNIC A on the ID again, and nobody answers
    that; then Ali's CNIC is corrected A -> C, "same person". Past CNICs would
    move Bilal's punches to Ali's C."""
    oracle = FakeOracle()
    with store() as db:
        connector, alis, bilals = ali_then_bilal(db, oracle, 2)
        snapshot(db, connector, [person(A, "Ali")])  # B -> A on the machine: Ali is back.
        db.commit()
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=C,
                                    key="edit-0002", past_attendance="UPDATE"))
        db.commit()
    drain(oracle)
    with store() as db:
        kept, back, _fixed = jobs_of(db)
        assert [(job.status, job.decision) for job in jobs_of(db)] == [
            ("KEPT", "KEEP"), ("SUPERSEDED", "PENDING"), ("COMPLETED", "UPDATE")]
        assert card(db, back)["detail_text"] == (
            f"{HANDED_BACK}Its punches stay under the old CNIC. {NOT_SENT}")
        assert all("Use Past CNICs" not in card(db, job)["detail_text"] for job in jobs_of(db))
        assert attention(db) == []
        # Past CNICs still offers Bilal's punches: the card is what keeps them where they are.
        user = user_of(db, db.get(Connector, connector.id))
        assert list(tokens(db, user)) == [format_cnic(B)]
    assert in_oracle(oracle, alis) == [C, C]
    assert in_oracle(oracle, bilals) == [B, B]
    assert [event_cnic(store, event) for event in bilals] == [B, B]


def test_a_correction_of_the_other_persons_cnic_stays_theirs_when_the_id_goes_back(store):
    """Bilal's CNIC is corrected B -> D, "same person" (not started yet). The
    machine shows Ali's A again: that change takes Bilal's correction over and
    waits. Then Ali's CNIC is corrected A -> E, which drops both."""
    oracle = FakeOracle()
    with store() as db:
        connector, alis, bilals = ali_then_bilal(db, oracle, 3)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=D,
                                    key="edit-0002", past_attendance="UPDATE"))
        db.commit()
        snapshot(db, connector, [person(A, "Ali")])  # D -> A on the machine: Ali is back.
        db.commit()
        _kept, bilal_fix, back = jobs_of(db)
        assert card(db, bilal_fix)["detail_text"] == (
            "A newer CNIC change for this person took over. It is waiting for your decision.")
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=E,
                                    key="edit-0003", past_attendance="UPDATE"))
        db.commit()
    drain(oracle)
    with store() as db:
        bilal_fix, back = db.get(Job, bilal_fix.id), db.get(Job, back.id)
        assert (bilal_fix.status, bilal_fix.wait_code, bilal_fix.frozen_at) == (
            "SUPERSEDED", cc.LEFT_BEHIND, None)
        # Neither points to Past CNICs: it would move Bilal's punches to Ali's E.
        assert card(db, bilal_fix)["detail_text"] == (
            f"{HANDED_BACK}Its punches stay under the old CNIC. {NOT_SENT}")
        # Nobody punched under D: the card does not speak of punches that are not there.
        assert card(db, back)["detail_text"] == HANDED_BACK.strip()
        # It never started: nothing was sent to Oracle for it, nothing to look at.
        assert attention(db) == []
    assert in_oracle(oracle, alis) == [E, E]
    assert in_oracle(oracle, bilals) == [B, B, B]
    assert [event_cnic(store, event) for event in bilals] == [B, B, B]


def test_a_started_correction_of_the_other_person_is_listed_and_sent_to_it_when_the_id_goes_back(
    store, monkeypatch
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    with store() as db:
        connector, _alis, bilals = ali_then_bilal(db, oracle, 3)
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=D,
                                    key="edit-0002", past_attendance="UPDATE"))
        db.commit()
    assert step(oracle).worked  # One of Bilal's three punches is corrected to D.
    with store() as db:
        connector = db.get(Connector, connector.id)
        _kept, bilal_fix = jobs_of(db)
        cc.pause(db, bilal_fix, ADMIN)
        db.commit()
        snapshot(db, connector, [person(A, "Ali")])  # D -> A on the machine: Ali is back.
        db.commit()
        _kept, bilal_fix, back = jobs_of(db)
        assert card(db, bilal_fix)["detail_text"] == (
            f"{HANDED_BACK}2 punches stay under the old CNIC. {MAYBE_SENT}")
        assert attention(db) == [bilal_fix.job_id]
        # The waiting card says where the stopped correction is, and it is there.
        assert card(db, back)["detail_text"].endswith(
            "It is listed under the changes that need a look.")
        succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=E,
                                    key="edit-0003", past_attendance="UPDATE"))
        db.commit()
        assert card(db, back)["detail_text"] == (
            f"{HANDED_BACK}Its punches stay under the old CNIC. {NOT_SENT}")
        assert card(db, bilal_fix)["detail_text"] == (
            f"{HANDED_BACK}2 punches stay under the old CNIC. {MAYBE_SENT}")
        assert attention(db) == [bilal_fix.job_id]
    drain(oracle)
    assert sorted(in_oracle(oracle, bilals)) == [B, B, D]


@pytest.mark.parametrize("moved", [0, 1])
def test_a_different_person_in_the_edit_against_same_person_on_the_card_keeps_the_warning(
    store, monkeypatch, moved
):
    """The edit said "a different person"; the machine's list came first and
    the card was answered "same person". The two disagree, so nothing more is
    moved, and the stopped correction does not point to Past CNICs: the ID
    carries the CNIC it was moving to only because the edit itself put it
    there, not because that answer was undone."""
    monkeypatch.setattr(settings, "cnic_change_batch_size", 1)
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A, "Previous Holder")])
        events = held(db, connector, oracle, A, 3)
        command = edit(db, connector, user_of(db, connector), past_attendance="KEEP")
        snapshot(db, connector, [person(B, "Hamid")])  # The machine's list comes first.
        [first] = jobs_of(db)
        cc.decide(db, first, "UPDATE", None, ADMIN)  # The card: same person.
        db.commit()
    for _ in range(moved):
        assert step(oracle).worked
    with store() as db:
        succeed(db, db.get(Connector, connector.id), db.get(DeviceCommand, command.id))
        db.commit()
        first, kept = jobs_of(db)
        assert (first.status, first.wait_code, kept.status) == ("SUPERSEDED", cc.LEFT_BEHIND, "KEPT")
        assert (kept.old_cnic_lookup_hash, kept.new_cnic_lookup_hash) == (
            first.old_cnic_lookup_hash, first.new_cnic_lookup_hash)
        said = card(db, first)["detail_text"]
        if moved:
            assert said == f"{STOPPED_BY_IT}2 punches stay under the old CNIC. {MAYBE_SENT}"
            assert attention(db) == [first.job_id]
        else:
            assert said == f"{STOPPED_BY_IT}Its punches stay under the old CNIC. {NOT_SENT}"
            assert attention(db) == []
    drain(oracle)
    assert sorted(in_oracle(oracle, events)) == ([A, A, B] if moved else [A, A, A])


@pytest.mark.parametrize("dropped_by", ["changes nobody answered", "a pause"])
def test_a_dated_correction_dropped_before_it_started_needs_a_look_only_from_its_start_date(
    store, dropped_by
):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        march = held(db, connector, oracle, A, 2, when=MARCH)
        september = held(db, connector, oracle, A, 2, when=SEPTEMBER)
        db.commit()
        snapshot(db, connector, [person(B)])  # A -> B on the machine.
        db.commit()
        [first] = jobs_of(db)
        # The same person, but only from 1 September: the ID was someone else's before.
        cc.decide(db, first, "UPDATE", date(2026, 9, 1), ADMIN)
        db.commit()
        if dropped_by == "a pause":
            cc.pause(db, first, ADMIN)
            db.commit()
            succeed(db, connector, edit(db, connector, user_of(db, connector), cnic=C,
                                        key="edit-0002", past_attendance="UPDATE"))
            db.commit()
        else:
            snapshot(db, connector, [person(C)])  # Takes the correction over and waits...
            db.commit()
            snapshot(db, connector, [person(D)])  # ...and drops it: nobody answered B -> C.
            db.commit()
            cc.decide(db, jobs_of(db)[-1], "UPDATE", None, ADMIN)
            db.commit()
    drain(oracle)
    now = C if dropped_by == "a pause" else D
    with store() as db:
        first = db.get(Job, first.id)
        assert (first.status, first.wait_code, first.frozen_at) == ("SUPERSEDED", cc.LEFT_BEHIND, None)
        shown = card(db, first)
        assert shown["from_date"] == "2026-09-01"
        assert shown["detail_text"].endswith("Use Past CNICs to correct them.")
        assert attention(db) == [first.job_id]
        # Past CNICs with the correction's own start date (its card shows it).
        user = user_of(db, db.get(Connector, connector.id))
        manual = cc.start_manual(db, user, tokens(db, user)[format_cnic(A)], date(2026, 9, 1), ADMIN)
        db.commit()
    for _ in range(4):
        drain(oracle)
        make_due(store, manual)
    assert in_oracle(oracle, september) == [now, now]
    assert in_oracle(oracle, march) == [A, A]  # The earlier holder's punches stay.
    with store() as db:
        # Only punches from before its start date are left under A: they were
        # never its own, so there is nothing left to look at.
        assert attention(db) == []


def test_a_waiting_card_names_the_needs_a_look_list_only_while_the_dropped_correction_is_on_it(
    store,
):
    oracle = FakeOracle()
    dropped = (
        "An earlier correction for this person stopped before it finished and is not part "
        "of this decision. It is listed under the changes that need a look."
    )
    with store() as db:
        connector, _user, first, _events = start(db, punches=2, in_oracle=oracle)  # A -> B, queued.
        snapshot(db, connector, [person(C)])  # B -> C on the machine takes it over...
        db.commit()
        snapshot(db, connector, [person(D)])  # ...C -> D drops it: nobody answered B -> C.
        db.commit()
        assert attention(db) == [first.job_id]
        assert card(db, jobs_of(db)[-1])["detail_text"].endswith(dropped)
        snapshot(db, connector, [person(A)])  # D -> A: back at the CNIC it moved away from.
        db.commit()
        # Its punches are where they belong: it is not listed, and the card does not say it is.
        assert attention(db) == []
        assert card(db, jobs_of(db)[-1])["detail_text"] == (
            "The CNIC was changed on the machine. Choose what to do with past attendance.")


# --------------------------------------------------------------------------
# The waits
# --------------------------------------------------------------------------


def test_after_the_quick_tries_the_back_off_starts_from_its_beginning(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
    answer = {"success": False, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": -20953}
    delays = []
    for _ in range(cc.QUICK_RETRY_LIMIT + 9):
        oracle.script.append(httpx.Response(500, json=answer))
        assert step(oracle).reason == "ORACLE_HR_SYNC_RUNNING"
        waiting = reload_job(store, job)
        # From the moment the failure was saved: the same clock reading sets both.
        delays.append(round(
            (ensure_utc(waiting.next_attempt_at) - ensure_utc(waiting.updated_at)).total_seconds()))
        make_due(store, job, age_items=False)
    quick, slow = delays[:cc.QUICK_RETRY_LIMIT], delays[cc.QUICK_RETRY_LIMIT:]
    assert set(quick) == {cc.QUICK_RETRY_SECONDS}
    # Not straight to the 15-minute end of the back-off.
    assert slow == [5, 10, 20, 40, 80, 160, 320, 640, 900]
    with store() as db:
        shown = card(db, job)
        assert shown["waiting"]["code"] == "ORACLE_HR_SYNC_RUNNING"
        # The words never promise "a few seconds": next_try_at says when.
        assert shown["waiting"]["text"] == "HR's attendance job is running in Oracle."
    assert all("few seconds" not in text for text in cc.WAIT_TEXT.values())
