"""CNIC change: what the screens are told about a change is true today.

A machine with a -DUP backup board shows one list of changes on both pages,
a correction by hand is only started from the main device, a replaced change
counts and names only punches that are really still under the old CNIC, and
Past CNICs names a second person on the punches. Every Oracle call goes to
the in-process Oracle of test_cnic_change.py; the CNICs are synthetic.
"""

from __future__ import annotations

from datetime import date, datetime, timezone

import pytest

from test_cnic_change import OTHER_SERIAL, SERIAL
from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    D,
    FakeOracle,
    drain,
    make_connector,
    person,
    punch,
    record,
    set_cnic,
    snapshot,
    start,
    step,
    user_of,
)
from test_cnic_change_api import api as api  # noqa: F401  (a fixture)
from test_cnic_change_api import preview
from test_cnic_change_chains import in_oracle, jobs_of, refusal
from test_cnic_change_verified import attention, held, tokens
from zk_add import cnic_change as cc
from zk_add.crypto import format_cnic
from zk_add.models import CnicChangeJob as Job, Connector, DeviceUser
from zk_add.service import duplicate_cnic_message
from zk_add.settings import settings


MARCH = datetime(2026, 3, 10, 4, tzinfo=timezone.utc)
SEPTEMBER = datetime(2026, 9, 10, 4, tzinfo=timezone.utc)
TOOK_OVER = "A newer CNIC change for this person took over."
REPLACED = "A newer CNIC change for this person replaced this one."
STAYS = "Its punches stay under the old CNIC. Use Past CNICs to correct them."


def pair(db) -> tuple[Connector, Connector]:
    """A main device and its backup board on the same machine."""
    main = make_connector(db)
    backup = make_connector(db, mac="e0:72:a1:00:00:52", zone="LF-ZONE-SWAT-01-DUP")
    main.redundancy_role, backup.redundancy_role = "PRIMARY", "BACKUP"
    backup.primary_connector_id = main.id
    db.flush()
    return main, backup


def words(db, job) -> str:
    return cc.serialize(db.get(Job, job.id), db)["detail_text"]


def by_hand(db, board, cnic, since=None) -> Job:
    user = user_of(db, board)
    job = cc.start_manual(db, user, tokens(db, user)[format_cnic(cnic)], since, ADMIN)
    db.commit()
    return job


# --------------------------------------------------------------------------
# A machine with a backup board
# --------------------------------------------------------------------------


def test_a_correction_by_hand_is_refused_on_a_backup_board(store):
    oracle = FakeOracle()
    with store() as db:
        main, backup = pair(db)
        snapshot(db, main, [person(B)])
        snapshot(db, backup, [person(A)])  # The backup's list is older: it still has the old CNIC.
        corrected = held(db, main, oracle, B, 2)
        older = held(db, main, oracle, D)
        db.commit()
        user = user_of(db, backup)
        # There the right CNIC looks like the older one. Starting it would move the punches back.
        token = tokens(db, user)[format_cnic(B)]
        assert refusal(lambda: cc.start_manual(db, user, token, None, ADMIN)) == "BACKUP_READ_ONLY"
        assert jobs_of(db) == []
        by_hand(db, main, D)  # The main device still starts one.
    drain(oracle)
    assert in_oracle(oracle, corrected) == [B, B] and in_oracle(oracle, older) == [B]


def test_a_question_seen_by_the_backup_first_is_on_both_pages(store):
    with store() as db:
        main, backup = pair(db)
        snapshot(db, main, [person(A)])
        snapshot(db, backup, [person(A)])
        snapshot(db, backup, [person(B)])  # The backup board sees the change first.
        snapshot(db, main, [person(B)])
        db.commit()
        [waiting] = jobs_of(db)
        assert waiting.connector_id == backup.id
        for board in (main, backup):
            listed = cc.list_jobs(db, connector_id=board.connector_id, state="awaiting")["items"]
            assert [row["job_id"] for row in listed] == [waiting.job_id]
            assert cc.summary(db, connector_id=board.connector_id)["counts"]["awaiting"] == 1
        # The edit dialog of the main device knows about it too: saving there closes that question.
        assert cc.unfinished_job(db, user_of(db, main)).id == waiting.id
        # An unknown device has no list at all.
        assert cc.list_jobs(db, connector_id="no-such-device")["items"] == []
        assert cc.summary(db, connector_id="no-such-device")["counts"]["total"] == 0


def test_the_edit_form_names_no_earlier_question_about_the_very_punches_it_asks_about(api):
    db = api.db
    main, backup = pair(db)
    snapshot(db, main, [person(A)])
    snapshot(db, backup, [person(A)])
    punch(db, main, cnic=A)
    snapshot(db, backup, [person(B)])  # The main device's list still has A.
    db.commit()
    [waiting] = jobs_of(db)
    user = user_of(db, main)
    for typed in (B, C):
        # "Its punches are not moved" would be wrong: the form's own answer is about them.
        answer = preview(api, main, user, typed).json()
        assert (answer["punches"]["total"], answer["active_job"]) == (1, None)
    set_cnic(user, B)  # Saved on the main device with "same person".
    saved = record(db, user, A)
    db.commit()
    assert words(db, waiting) == TOOK_OVER and cc.freeze(db, saved) == 1  # Its punch is moved.


def test_the_edit_form_does_not_call_the_punches_of_a_paused_change_unmoved(api, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle, db = FakeOracle(), api.db
    main, backup = pair(db)
    snapshot(db, main, [person(A)])
    snapshot(db, backup, [person(A)])
    events = held(db, main, oracle, A, 5)
    snapshot(db, backup, [person(B)])  # The main device's list still has A.
    [first] = jobs_of(db)
    cc.decide(db, first, "UPDATE", None, ADMIN)
    db.commit()
    assert step(oracle).worked  # Two of five corrected.
    db.expire_all()
    user = user_of(db, main)
    running = preview(api, main, user, C).json()
    assert (running["punches"]["total"], running["active_job"]["job_id"]) == (3, first.job_id)
    cc.pause(db, first, ADMIN)
    db.commit()
    # "The punches it has not moved stay" would be wrong: the form's own answer moves these three.
    paused = preview(api, main, user, C).json()
    assert (paused["punches"]["total"], paused["active_job"]) == (3, None)
    set_cnic(user, C)
    record(db, user, A)
    db.commit()
    drain(oracle)
    assert in_oracle(oracle, events) == [B, B, C, C, C]


@pytest.mark.parametrize("paused", [True, False])
def test_past_cnics_is_not_advised_while_the_backup_list_is_older_than_a_different_person(
    store, monkeypatch, paused
):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle = FakeOracle()
    with store() as db:
        main, backup = pair(db)
        snapshot(db, main, [person(A)])
        snapshot(db, backup, [person(A)])
        events = held(db, main, oracle, A, 5)
        snapshot(db, backup, [person(B)])  # The backup board sees the change first.
        [first] = jobs_of(db)
        cc.decide(db, first, "UPDATE", None, ADMIN)
        db.commit()
    assert step(oracle).worked  # Two of five corrected.
    with store() as db:
        first = db.get(Job, first.id)
        if paused:
            cc.pause(db, first, ADMIN)
        user = user_of(db, main)
        set_cnic(user, C)  # Saved on the main device: a different person uses this ID now.
        record(db, user, A, decision="KEEP")
        db.commit()
        # Past CNICs would move these three punches to that person.
        assert user_of(db, backup).cnic_lookup_hash == first.new_cnic_lookup_hash
        before = words(db, first)
        assert "Do not use Past CNICs for them" in before
        snapshot(db, backup, [person(C)])  # The backup's list follows: nothing else is said.
        db.commit()
        assert words(db, first) == before
        # The person of the first change has the ID again, on both lists: Past CNICs is right.
        snapshot(db, backup, [person(B)])
        snapshot(db, main, [person(B)])
        db.commit()
        assert "Use Past CNICs to correct them." in words(db, first)
    drain(oracle)
    assert in_oracle(oracle, events) == [B, B, A, A, A]


def test_the_list_of_a_machine_leaves_out_what_its_backup_recorded_elsewhere(store):
    with store() as db:
        main = make_connector(db)
        board = make_connector(db, mac="e0:72:a1:00:00:52", zone="LF-ZONE-DIR-09", serial=OTHER_SERIAL)
        snapshot(db, board, [person(A)])
        snapshot(db, board, [person(B)])  # A change on the machine this board was on before.
        [old] = jobs_of(db)
        # The board is moved: it is now the backup of the main device's machine.
        board.zkt_device.serial = SERIAL
        main.redundancy_role, board.redundancy_role = "PRIMARY", "BACKUP"
        board.primary_connector_id = main.id
        db.commit()
        assert cc.list_jobs(db, connector_id=main.connector_id)["items"] == []
        assert cc.summary(db, connector_id=main.connector_id)["counts"]["total"] == 0
        listed = cc.list_jobs(db, connector_id=board.connector_id)["items"]
        assert [row["job_id"] for row in listed] == [old.job_id]


# --------------------------------------------------------------------------
# What a replaced change says about its punches
# --------------------------------------------------------------------------


@pytest.mark.parametrize("since", [None, date(2026, 6, 1)])
def test_the_same_change_started_from_the_other_board_took_over(store, since):
    oracle = FakeOracle()
    with store() as db:
        main, backup = pair(db)
        snapshot(db, main, [person(A)])
        snapshot(db, backup, [person(A)])
        old = held(db, main, oracle, A, when=MARCH)
        new = held(db, main, oracle, A, 2, when=SEPTEMBER)
        snapshot(db, backup, [person(B)])  # The backup asks first.
        snapshot(db, main, [person(B)])
        db.commit()
        [asked] = jobs_of(db)
        by_hand(db, main, A, since)
        assert words(db, asked) == TOOK_OVER
    drain(oracle)
    assert in_oracle(oracle, new) == [B, B] and in_oracle(oracle, old) == [A if since else B]
    with store() as db:
        assert words(db, asked) == TOOK_OVER and attention(db) == []


def test_a_step_further_back_in_the_chain_still_says_that_its_punches_stay(store):
    oracle = FakeOracle()
    with store() as db:
        main, backup = pair(db)
        snapshot(db, main, [person(D)])
        snapshot(db, backup, [person(D)])
        oldest = held(db, main, oracle, D, 4)
        set_cnic(user_of(db, main), A)
        first = record(db, user_of(db, main), D)  # D -> A, decided in the dashboard.
        db.commit()
        snapshot(db, backup, [person(A)])
        newer = held(db, main, oracle, A, 2)
        snapshot(db, backup, [person(B)])  # The backup sees A -> B before it is saved.
        db.commit()
        set_cnic(user_of(db, main), B)
        record(db, user_of(db, main), A)  # A -> B, saved in the dashboard.
        db.commit()
    drain(oracle)
    # Its punches were left under D, and only the hand correction moves them.
    assert in_oracle(oracle, newer) == [B, B] and in_oracle(oracle, oldest) == [D] * 4
    with store() as db:
        assert words(db, first).endswith(STAYS)
        assert [group["total"] for group in cc.past_cnics(db, user_of(db, main))] == [4]


def test_a_replaced_change_stops_naming_punches_once_they_are_corrected_by_hand(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        events = held(db, connector, oracle, A, 3)
        snapshot(db, connector, [person(B)])  # A -> B is asked, nobody answers.
        snapshot(db, connector, [person(C)])  # B -> C replaces it.
        db.commit()
        first, second = jobs_of(db)
        cc.decide(db, second, "UPDATE", None, ADMIN)
        db.commit()
    drain(oracle)
    with store() as db:
        assert words(db, first).endswith(STAYS)  # Still true: they are under A.
        by_hand(db, db.get(Connector, connector.id), A)
    drain(oracle)
    assert in_oracle(oracle, events) == [C, C, C]
    with store() as db:
        assert words(db, first) == REPLACED


@pytest.mark.parametrize(("punches", "newest"), [(2, A), (0, C)])
def test_a_replaced_change_with_nothing_to_correct_names_no_punches(store, punches, newest):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        for _ in range(punches):
            punch(db, connector, cnic=A)
        snapshot(db, connector, [person(B)])
        snapshot(db, connector, [person(newest)])  # Back to A, or on to C with no punch at all.
        db.commit()
        assert words(db, jobs_of(db)[0]) == REPLACED


@pytest.mark.parametrize("newest", [C, A])  # Another CNIC, or back to the first one.
def test_a_replaced_change_does_not_count_punches_the_newer_one_corrected(store, monkeypatch, newest):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle = FakeOracle()
    with store() as db:
        connector, _user, _first, events = start(db, punches=5, in_oracle=oracle)  # A -> B
    assert step(oracle).worked  # Two of five corrected.
    with store() as db:
        snapshot(db, db.get(Connector, connector.id), [person(newest)])
        db.commit()
        first, second = jobs_of(db)
        assert cc.serialize(first, db)["counts"]["remaining"] == 3  # Nobody has decided yet.
        cc.decide(db, second, "UPDATE", None, ADMIN)
        db.commit()
    drain(oracle)
    assert in_oracle(oracle, events) == [newest] * 5
    with store() as db:
        first, _second = jobs_of(db)
        assert (first.status, first.remaining) == ("SUPERSEDED", 3)  # Its own record stays.
        assert cc.serialize(first, db)["counts"] == {
            "total": 5, "updated": 2, "already": 0, "not_sent_yet": 0, "attention": 0, "remaining": 0,
            "checking": 0}


def test_a_replaced_change_without_punches_left_asks_the_database_nothing_more(store, monkeypatch):
    with store() as db:
        connector = make_connector(db)
        for cnic in (A, B, C):
            snapshot(db, connector, [person(cnic)])
        db.commit()
        first = jobs_of(db)[0]
        asked = []
        fate = cc._fate
        monkeypatch.setattr(cc, "_fate", lambda *values: asked.append(1) or fate(*values))
        assert cc.serialize(first, db)["counts"]["remaining"] == 0
        assert len(asked) == 1  # Only the sentence; the count needs no answer of its own.


def test_a_replaced_change_still_counts_the_punches_that_really_stay(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle = FakeOracle()
    with store() as db:
        _connector, user, first, _events = start(db, punches=5, in_oracle=oracle)
    assert step(oracle).worked  # Two of five corrected.
    with store() as db:
        user = db.get(DeviceUser, user.id)
        set_cnic(user, C)
        record(db, user, B, decision="KEEP")  # A different person now uses this ID.
        db.commit()
        assert cc.serialize(db.get(Job, first.id), db)["counts"]["remaining"] == 3


def test_a_finished_change_stops_asking_hr_for_a_cnic_no_punch_carries_any_more(store):
    oracle = FakeOracle()
    oracle.hr = {A, C}  # HR does not have B: it was a typing mistake.
    with store() as db:
        connector, _user, first, _events = start(db, punches=3, in_oracle=oracle)  # A -> B
    drain(oracle)
    with store() as db:
        assert cc.serialize(db.get(Job, first.id), db)["oracle"]["new_cnic_in_hr"] is False
        snapshot(db, db.get(Connector, connector.id), [person(C)])  # The mistake is put right.
        db.commit()
        cc.decide(db, jobs_of(db)[1], "UPDATE", None, ADMIN)
        db.commit()
    drain(oracle)
    with store() as db:
        first, second = jobs_of(db)
        assert first.new_cnic_in_hr is False  # Its own record stays.
        assert cc.serialize(first, db)["oracle"]["new_cnic_in_hr"] is None
        assert cc.serialize(second, db)["oracle"]["new_cnic_in_hr"] is True


# --------------------------------------------------------------------------
# Whose punches, and whose CNIC
# --------------------------------------------------------------------------


@pytest.mark.parametrize(("names", "shown", "other"), [
    (["Hamid Khan", "Bilal", ""], "Hamid Khan", "Bilal"),
    (["Hamid Khan", "Hamid Khan"], "Hamid Khan", None),
    (["Hamid Khan", ""], "Hamid Khan", None),
])
def test_past_cnics_names_a_second_person_on_the_punches(store, names, shown, other):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        for name in names:
            punch(db, connector, cnic=A).display_name = name
        db.commit()
        [group] = cc.past_cnics(db, user_of(db, connector))
        assert (group["display_name"], group["other_name"]) == (shown, other)


def test_the_preview_names_the_person_on_this_machine_who_has_the_cnic(api):
    db = api.db
    connector = make_connector(db)
    elsewhere = make_connector(db, mac="e0:72:a1:00:00:61", zone="LF-ZONE-DIR-05", serial=OTHER_SERIAL)
    snapshot(db, connector, [person(A), person(B, "Sara", "8", "2000")])
    snapshot(db, elsewhere, [person(C, "Bilal", "9", "3000")])
    db.commit()
    user = user_of(db, connector)
    taken = preview(api, connector, user, B)
    assert taken.status_code == 200, taken.text
    assert taken.json()["new_cnic_taken_by"] == [{"user_id": "2000", "display_name": "Sara"}]
    # Free on this machine; the same CNIC on another machine is no reason to refuse it.
    for free in (C, D):
        assert preview(api, connector, user, free).json()["new_cnic_taken_by"] == []


def test_the_refusal_of_a_cnic_that_is_taken_is_in_plain_words():
    def users(state, *ids):
        return [DeviceUser(user_id=value, lifecycle_state=state) for value in ids]

    assert duplicate_cnic_message(users("ACTIVE", "3")) == (
        "This CNIC is already on user 3 on this machine. "
        "Check the number you typed, or correct the other user first."
    )
    many = duplicate_cnic_message(users("ACTIVE", *"1234567") + users("PENDING", "9"))
    assert many.startswith(
        "This CNIC is already on users 1, 2, 3, 4, 5 (+2 more) on this machine. "
        "It is also being added for user 9."
    )
    assert duplicate_cnic_message(users("PENDING", "9")) == (
        "This CNIC is being added for user 9 on this machine right now. "
        "Wait until that is finished, or cancel it, then try again."
    )
