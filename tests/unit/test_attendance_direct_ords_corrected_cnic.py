"""A CNIC an operator corrected is not sent again for the punches still held.

ADD's records name the CNIC a terminal user had at the punch time. When an
operator said "same person" on the change from that CNIC, it is a wrong number:
one click, the automatic release and "Release all now" no longer send it. They
do not send today's CNIC either, because ADD cannot prove that the answer was
about the one who punched; a person chooses
(docs/cnic-change-leftovers.md, rule 5).
"""

from datetime import date, datetime, timedelta, timezone

import pytest
from sqlalchemy import event as sa_event, select

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_release_safety import (
    PUNCH_CNIC,
    add_colleague_holding,
    add_interval as add_named_interval,
    approved,
    clone_event,
    held_event,
    start,
)
from test_attendance_repair import CORRECT_CNIC, SERIAL, repair_store as repair_store  # noqa: F401 - fixture
from test_unknown_identity_auto_release import backend as backend  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_unknown_auto_release as auto
from zk_add import cnic_change
from zk_add.cnic_change_facts import CORRECTED, HELD, operator_answers
from zk_add.crypto import cnic_lookup, encrypt_cnic
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision as Decision,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Run,
    AuditEvent,
    CnicChangeJob,
    DeviceUser,
)

OTHER_CNIC = "3520255555551"
TODAYS_NAME = "Correct Name"
STATUS = {"UPDATE": "COMPLETED", "KEEP": "KEPT", "PENDING": "AWAITING_DECISION"}
DECIDED = datetime(2026, 12, 1, tzinfo=timezone.utc)


def answer(db, decision="UPDATE", *, old=PUNCH_CNIC, new=CORRECT_CNIC, **changes):
    """A CNIC change of the store's terminal user, answered after every earlier one."""
    user = db.scalar(select(DeviceUser).where(DeviceUser.user_id == "1007"))
    earlier = len(db.scalars(select(CnicChangeJob.id)).all())
    values = {
        "connector_id": 1, "zkt_device_id": user.zkt_device_id, "device_user_id": user.id,
        "user_id": user.user_id, "terminal_serial": SERIAL, "display_name": "Correct Name",
        "old_cnic_encrypted": encrypt_cnic(old), "old_cnic_lookup_hash": cnic_lookup(old),
        "old_cnic_last4": old[-4:], "new_cnic_encrypted": encrypt_cnic(new),
        "new_cnic_lookup_hash": cnic_lookup(new), "new_cnic_last4": new[-4:],
        "from_hashes": [cnic_lookup(old)], "source": "TERMINAL", "decision": decision,
        "decided_at": None if decision == "PENDING" else DECIDED + timedelta(hours=earlier),
        "status": STATUS[decision], "created_by": "test", **changes,
    }
    change = CnicChangeJob(**values)
    db.add(change)
    db.flush()
    return change


def add_interval(db, event, *, name=TODAYS_NAME, **record):
    """A record kept under today's name: only the CNIC was corrected."""
    add_named_interval(db, event, name=name, **record)


def add_punch_time_interval(db, event, *, cnic=PUNCH_CNIC, **record):
    add_interval(db, event, cnic=cnic, start=-timedelta(days=1), end=timedelta(days=1), **record)


def differs_event(sessions, *answers, name=None, kept_name=TODAYS_NAME) -> int:
    """A held punch made under PUNCH_CNIC; the user has CORRECT_CNIC today."""
    event_id = held_event(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = name
        add_punch_time_interval(db, event, name=kept_name)
        for given in answers:
            answer(db, **given)
        db.commit()
    return event_id


def preview_row(sessions, event_id):
    with sessions() as db:
        return direct.preview(db, [event_id])["rows"][0]


def one_click(sessions, event_id, key="one-click-corrected-1"):
    with sessions() as db:
        direct.quick_release(db, actor="operator", event_ids=[event_id], idempotency_key=key)
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()


def sent_cnic(sessions, event_id):
    with sessions() as db:
        return approved(db, event_id)["cnic"] if db.scalar(select(Decision)) is not None else None


def by_hand(sessions, event_id, choice, key="chosen-by-a-person"):
    with sessions() as db:
        direct.create(db, actor="operator", request=start(db, event_id, key=key, choice=choice))
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()


def last_item(sessions):
    with sessions() as db:
        item = db.scalars(select(Item).order_by(Item.id.desc())).first()
        return item.status, item.error_code


# Every way ADD sends without a person choosing ------------------------------------------


@pytest.mark.parametrize("decided, sent", [(False, PUNCH_CNIC), (True, None)])
def test_one_click_sends_neither_cnic_once_the_old_one_was_corrected(backend, decided, sent):
    """Without the operator's answer the punch-time CNIC goes out, as before."""
    event_id = differs_event(backend, *([{"decision": "UPDATE"}] if decided else []))
    row = preview_row(backend, event_id)
    assert row["punch_time_cnic"] == "DIFFERS" and row["cnic_choices"] == ["PUNCH_TIME", "CURRENT"]
    assert row["punch_time_cnic_corrected"] is decided
    assert row["default_cnic_choice"] == (None if decided else "PUNCH_TIME")
    one_click(backend, event_id)
    assert sent_cnic(backend, event_id) == sent
    if decided:
        assert last_item(backend) == ("SKIPPED", "CNIC_CHOICE_REQUIRED")
        with backend() as db:
            assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"


@pytest.mark.parametrize("choice, sent", [("CURRENT", CORRECT_CNIC), ("PUNCH_TIME", PUNCH_CNIC)])
def test_a_person_chooses_either_cnic(backend, choice, sent):
    event_id = differs_event(backend, {"decision": "UPDATE"})
    by_hand(backend, event_id, choice)
    assert sent_cnic(backend, event_id) == sent
    with backend() as db:
        proof = db.scalar(select(Decision)).proof
        assert proof["cnic_source"] == ("SYNCED_USER" if choice == "CURRENT" else "PUNCH_TIME_HISTORY")
        assert proof["sent_cnic_hash"] == cnic_lookup(sent)
        queued = db.scalar(select(AuditEvent).where(AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_QUEUED"))
        assert queued.after["cnic_choice"] == choice


@pytest.mark.parametrize("way", ["automatic", "release_all", "one_at_a_time"])
def test_the_automatic_release_sends_neither_cnic(backend, way):
    event_id = differs_event(backend, {"decision": "UPDATE"})
    if way == "release_all":
        with backend() as db:
            auto._ensure(db).enabled = False
            auto.request_drain(db, actor="owner", request=auto.AutoReleaseDrainRequest(idempotency_key="drain-0001"))
            db.commit()
    if way == "one_at_a_time":  # the second try of a batch that failed
        with backend() as db:
            assert auto.run_once(db, one_at_a_time=True) == "BATCH"
            db.commit()
    else:
        assert auto.tick() == "BATCH"
    with backend() as db:
        assert db.scalar(select(Run)).actor == auto.AUTO_ACTOR
        direct.advance_once(db)
        db.commit()
    assert sent_cnic(backend, event_id) is None and last_item(backend) == ("SKIPPED", "CNIC_CHOICE_REQUIRED")
    # The check left nothing behind that stops a person.
    by_hand(backend, event_id, "CURRENT")
    assert sent_cnic(backend, event_id) == CORRECT_CNIC


# Held when today's CNIC is not offered -----------------------------------------------------


def not_todays_record(db, event):
    """The old CNIC's record is another terminal user record's: today's CNIC is not offered."""
    former = DeviceUser(
        zkt_device_id=event.zkt_device_id, user_key="former", uid="7", user_id="1007",
        display_name="Former", cnic_encrypted=encrypt_cnic(PUNCH_CNIC), cnic_lookup_hash=cnic_lookup(PUNCH_CNIC),
        present=False, lifecycle_state="INACTIVE",
    )
    db.add(former)
    db.flush()
    add_interval(
        db, event, cnic=PUNCH_CNIC, start=-timedelta(days=1), end=timedelta(days=1), device_user_id=former.id,
    )


def todays_record_far(db, event):
    """The old CNIC ended just before the punch, today's was first seen a day later."""
    add_interval(db, event, cnic=PUNCH_CNIC, start=-timedelta(days=5), end=-timedelta(minutes=1))
    add_interval(db, event, cnic=CORRECT_CNIC, start=timedelta(days=1), end=timedelta(days=2))


@pytest.mark.parametrize("records, state", [
    (not_todays_record, "DIFFERS"), (todays_record_far, "CHANGED_NEAR_PUNCH"),
])
def test_a_corrected_cnic_stays_held_when_todays_is_not_offered(store, records, state):
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        records(db, db.get(AttendanceEvent, event_id))
        answer(db)
        db.commit()
    row = preview_row(sessions, event_id)
    assert (row["punch_time_cnic"], row["cnic_choices"]) == (state, ["PUNCH_TIME"])
    assert row["punch_time_cnic_corrected"] is True and row["default_cnic_choice"] is None
    one_click(sessions, event_id)
    assert last_item(sessions) == ("SKIPPED", "CNIC_CHOICE_REQUIRED")
    with sessions() as db:
        assert db.scalar(select(Decision)) is None
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"


# A paused correction -----------------------------------------------------------------------


def pause(db, action="pause"):
    getattr(cnic_change, action)(db, db.scalar(select(CnicChangeJob)), "operator")


@pytest.mark.parametrize("automatic", [False, True])
def test_a_paused_correction_keeps_the_punch_held_and_so_does_one_that_goes_on_again(backend, automatic):
    """The operator stopped the change, perhaps because the answer was a slip: neither CNIC goes out."""
    event_id = differs_event(backend, {"decision": "UPDATE", "status": "RUNNING"})
    with backend() as db:
        pause(db)
        db.commit()
    row = preview_row(backend, event_id)
    assert row["cnic_choices"] == ["PUNCH_TIME", "CURRENT"] and row["default_cnic_choice"] is None
    assert row["punch_time_cnic_corrected"] is True
    if automatic:
        with backend() as db:
            auto.run_once(db)
            db.commit()
        with backend() as db:
            direct.advance_once(db)
            db.commit()
    else:
        one_click(backend, event_id)
    assert last_item(backend) == ("SKIPPED", "CNIC_CHOICE_REQUIRED")
    assert sent_cnic(backend, event_id) is None
    with backend() as db:
        pause(db, "resume")
        db.commit()
    one_click(backend, event_id, key="after-resume-1")
    assert sent_cnic(backend, event_id) is None


def test_a_paused_correction_leaves_the_punches_before_its_start_date_alone(store):
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions, {
        "decision": "UPDATE", "status": "PAUSED", "from_date": date(2026, 8, 21),
    })
    assert preview_row(sessions, event_id)["default_cnic_choice"] == "PUNCH_TIME"


def test_a_person_can_still_choose_while_the_correction_is_paused(store):
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions, {"decision": "UPDATE", "status": "PAUSED"})
    by_hand(sessions, event_id, "PUNCH_TIME")
    assert sent_cnic(sessions, event_id) == PUNCH_CNIC


def answers_say(sessions, event_id):
    """What the operators' answers say about this punch: CORRECTED, HELD or None."""
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        user = db.scalar(select(DeviceUser).where(DeviceUser.user_id == "1007"))
        found = operator_answers(db, {user.id: cnic_lookup(CORRECT_CNIC)}).get(user.id)
        return found.about(cnic_lookup(PUNCH_CNIC), event.device_event_time) if found else None


@pytest.mark.parametrize("carried_on, said", [(False, HELD), (True, CORRECTED)])
def test_a_correction_that_was_replaced_counts_unless_it_was_paused(store, carried_on, said):
    """A change nobody answered goes on with the one it replaces, but never with a paused one."""
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions)
    with sessions() as db:
        older = answer(db, status="SUPERSEDED")
        hashes = [cnic_lookup(CORRECT_CNIC), *([cnic_lookup(PUNCH_CNIC)] if carried_on else [])]
        older.superseded_by_id = answer(db, "PENDING", old=CORRECT_CNIC, new=OTHER_CNIC, from_hashes=hashes).id
        db.commit()
    assert answers_say(sessions, event_id) == said
    assert preview_row(sessions, event_id)["default_cnic_choice"] is None


def near_both(db, event):
    add_interval(db, event, cnic=PUNCH_CNIC, start=-timedelta(days=5), end=-timedelta(minutes=1))
    add_interval(db, event, cnic=CORRECT_CNIC, start=timedelta(minutes=2), end=timedelta(days=1), closed=False)


def near_today_only(db, event):
    """The old CNIC's record ended long before: no punch-time CNIC is known."""
    add_interval(db, event, cnic=PUNCH_CNIC, start=-timedelta(days=5), end=-timedelta(hours=5))
    add_interval(db, event, cnic=CORRECT_CNIC, start=timedelta(minutes=2), end=timedelta(days=1), closed=False)


def held_by_a_colleague(db, event):
    add_punch_time_interval(db, event)
    add_colleague_holding(db, event)


def conflict(db, event):
    add_interval(db, event, cnic=PUNCH_CNIC, start=-timedelta(days=5), end=-timedelta(hours=2))
    add_interval(db, event, cnic=OTHER_CNIC, start=timedelta(hours=1), end=timedelta(days=4))


def revoked_today(db, event):
    add_punch_time_interval(db, event, cnic=CORRECT_CNIC, revoked=True)


def bad_clock(db, event):
    add_punch_time_interval(db, event)
    event.clock_quality = "INVALID"


def duplicate_cnic(db, event):
    add_punch_time_interval(db, event)
    db.scalar(select(DeviceUser)).identity_conflict_code = "DUPLICATE_USER_CNIC"


@pytest.mark.parametrize("records, before", [
    # Held before.
    (near_both, None),
    (held_by_a_colleague, None),
    (near_today_only, None),
    (todays_record_far, None),
    (conflict, None),
    (revoked_today, None),
    (bad_clock, None),
    (duplicate_cnic, None),
    # Sent before under the old CNIC.
    (not_todays_record, "PUNCH_TIME"),
    (add_punch_time_interval, "PUNCH_TIME"),
])
def test_the_rule_only_ever_holds_a_punch(store, monkeypatch, records, before):
    """It never sends a CNIC the release before would not have sent."""
    sessions, _connector_id, _uid = store
    event_id = held_event(sessions)
    with sessions() as db:
        records(db, db.get(AttendanceEvent, event_id))
        answer(db)
        db.commit()

    def chosen(row):
        choices, send_now = direct.quick_decisions([row])
        assert send_now == []
        return choices[0].choice if choices else None

    row = preview_row(sessions, event_id)
    with monkeypatch.context() as patched:
        patched.setattr(direct, "_corrected_punches", lambda _session, _pairs: {})
        plain = preview_row(sessions, event_id)
    assert (chosen(plain), chosen(row)) == (before, None)
    # What the rule cannot change: what is offered, what is refused and why.
    for key in ("cnic_choices", "exclusion", "cnic_choice_required", "hr_confirmation_required", "punch_time_cnic"):
        assert row[key] == plain[key]


# Which answers count ------------------------------------------------------------------------

KEEP, UPDATE = {"decision": "KEEP"}, {"decision": "UPDATE"}
BACK = {"old": CORRECT_CNIC, "new": PUNCH_CNIC}


TO_OTHER, ON_TO_TODAYS = {**UPDATE, "new": OTHER_CNIC}, {**UPDATE, "old": OTHER_CNIC}
KEPT_LINK = {"decision": "KEEP", "old": OTHER_CNIC}
OTHER_BOARD, OTHER_MACHINE = {"device_user_id": 999}, {"device_user_id": 999, "terminal_serial": "OTHER-SERIAL"}


@pytest.mark.parametrize("answers, corrected", [  # True: to today's CNIC; None: not surely; False: the old one is right
    ([UPDATE], True),
    ([{**UPDATE, "source": "MANUAL"}], True),
    ([{**UPDATE, "status": "RUNNING"}], True),
    ([KEEP], False),
    ([{"decision": "PENDING"}], False),  # nobody answered
    ([UPDATE, KEEP], False),  # "a different person" lifts it
    ([KEEP, UPDATE], True),  # that answer was a slip
    ([UPDATE, {**KEEP, **BACK}], False),
    ([UPDATE, {"decision": "PENDING", **BACK}], True),  # an open question is no answer
    # "A different person" on the other board of the same machine counts too...
    ([UPDATE, {**KEEP, "device_user_id": 999}], False),
    # ...but not one of another machine, of another user ID, or about another CNIC.
    ([UPDATE, {**KEEP, "device_user_id": 999, "terminal_serial": "OTHER-SERIAL"}], True),
    ([UPDATE, {**KEEP, "user_id": "1008"}], True),
    ([UPDATE, {**KEEP, "old": OTHER_CNIC}], True),
    # "Same person" on the other board counts as well, not on another machine or for another user ID.
    ([{**UPDATE, **OTHER_BOARD}], True),
    ([KEEP, {**UPDATE, **OTHER_BOARD}], True),
    ([{**UPDATE, **OTHER_BOARD, "status": "PAUSED"}], None),
    ([{**UPDATE, **OTHER_MACHINE}], False),
    ([{**UPDATE, "user_id": "1008"}], False),
    ([{**UPDATE, "old": OTHER_CNIC}], False),
    # Corrected twice, "same person" both times: the old CNIC leads to today's.
    ([TO_OTHER, ON_TO_TODAYS], True),
    ([{**TO_OTHER, **OTHER_BOARD}, ON_TO_TODAYS], True),
    ([TO_OTHER, {**ON_TO_TODAYS, **OTHER_BOARD}], True),
    ([TO_OTHER, {**ON_TO_TODAYS, **OTHER_MACHINE}], None),
    ([TO_OTHER, {**ON_TO_TODAYS, "user_id": "1008"}], None),
    # A wrong number, but not surely of the person who has today's CNIC: held.
    ([TO_OTHER], None),
    ([UPDATE, TO_OTHER], None),
    ([TO_OTHER, {**ON_TO_TODAYS, "decision": "PENDING"}], None),
    ([TO_OTHER, KEPT_LINK], None),
    ([TO_OTHER, KEPT_LINK, ON_TO_TODAYS], None),
    ([TO_OTHER, ON_TO_TODAYS, KEPT_LINK], None),
    ([KEEP, TO_OTHER, ON_TO_TODAYS], None),
    ([TO_OTHER, ON_TO_TODAYS, KEEP], None),
    ([{**KEEP, "new": OTHER_CNIC}, TO_OTHER, ON_TO_TODAYS], None),
    ([{**TO_OTHER, "status": "PAUSED"}, ON_TO_TODAYS], None),
    ([{**TO_OTHER, "status": "SUPERSEDED"}, ON_TO_TODAYS], None),
    ([TO_OTHER, {**ON_TO_TODAYS, "status": "PAUSED"}], None),
    # "A different person" takes back the answer about the same two CNICs: the old one is right again.
    ([TO_OTHER, {**KEEP, "new": OTHER_CNIC}], False),
    # A start date of either correction (the punch was made on 20 Aug 2026).
    ([{**TO_OTHER, "from_date": date(2026, 8, 20)}, {**ON_TO_TODAYS, "from_date": date(2026, 8, 20)}], True),
    ([{**TO_OTHER, "from_date": date(2026, 8, 21)}, ON_TO_TODAYS], False),
    ([TO_OTHER, {**ON_TO_TODAYS, "from_date": date(2026, 8, 21)}], None),
    # A correction of another machine's punches says nothing about this machine's.
    ([{**UPDATE, "punch_sources": [{"serial": "OTHER-SERIAL", "user_id": "1007"}]}], False),
    ([KEEP, {**UPDATE, "punch_sources": [{"serial": "OTHER-SERIAL", "user_id": "1007"}]}], False),
    # From a start date on (the punch was made on 20 Aug 2026, 08:15 in Pakistan).
    ([{**UPDATE, "from_date": date(2026, 8, 20)}], True),
    ([{**UPDATE, "from_date": date(2026, 8, 21)}], False),
])
def test_only_the_newest_answer_of_this_very_person_counts(backend, answers, corrected):
    event_id = differs_event(backend, *answers)
    assert answers_say(backend, event_id) == {True: CORRECTED, None: HELD, False: None}[corrected]
    row, old_is_right = preview_row(backend, event_id), corrected is False
    assert row["punch_time_cnic_corrected"] is not old_is_right
    assert row["default_cnic_choice"] == ("PUNCH_TIME" if old_is_right else None)
    one_click(backend, event_id)
    assert sent_cnic(backend, event_id) == (PUNCH_CNIC if old_is_right else None)


def test_a_cnic_carried_on_from_an_earlier_correction_counts(store):
    """A correction that also finishes an earlier one moves that older CNIC too, from its own first day."""
    sessions, _connector_id, _uid = store
    differs_event(sessions)
    with sessions() as db:
        old, carried = cnic_lookup(OTHER_CNIC), cnic_lookup(PUNCH_CNIC)
        change = answer(db, old=OTHER_CNIC, from_hashes=[old, {"hash": carried, "from_date": "2026-08-01"}])
        found = operator_answers(db, {change.device_user_id: cnic_lookup(CORRECT_CNIC)})
        assert set(found) == {change.device_user_id}
        said = found[change.device_user_id].about
        first, before = (datetime(2026, 7, 31, hour, tzinfo=timezone.utc) for hour in (19, 18))
        assert (said(old, first), said(old, before), said(old, None)) == (CORRECTED, CORRECTED, CORRECTED)
        assert (said(carried, first), said(carried, before), said(carried, None)) == (CORRECTED, None, None)
        assert said(cnic_lookup(CORRECT_CNIC), first) is None
        assert operator_answers(db, {}) == {}


# Choices made before an answer ----------------------------------------------------------------


@pytest.mark.parametrize("first, choice, then", [
    ([], "PUNCH_TIME", UPDATE), ([UPDATE], "CURRENT", KEEP),
])
def test_an_answer_given_after_the_approval_stops_it_before_it_is_queued(store, first, choice, then):
    """The approved CNIC was right only without that answer; the next check chooses again."""
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions, *first)
    with sessions() as db:
        digest = direct.preview(db, [event_id])["rows"][0]["evidence_digest"]
        direct.create(db, actor="operator", request=start(db, event_id, key="answered-after-1", choice=choice))
        db.commit()
        assert db.scalar(select(Item)).result["cnic_choice"] == choice
        answer(db, **then)
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    assert last_item(sessions) == ("SKIPPED", "CNIC_CHOICE_STALE")
    assert sent_cnic(sessions, event_id) is None
    with sessions() as db:
        # The same for a dialog that was open while the answer was given.
        direct.create(db, actor="operator", request=start(
            db, event_id, key="open-dialog", choice=choice, digest=digest,
        ))
        db.commit()
    assert last_item(sessions) == ("SKIPPED", "CNIC_CHOICE_STALE")
    one_click(sessions, event_id, key="answered-after-2")
    assert sent_cnic(sessions, event_id) == (None if choice == "PUNCH_TIME" else PUNCH_CNIC)


@pytest.mark.parametrize("first, action, choice", [("RUNNING", "pause", "CURRENT"), ("PAUSED", "resume", "PUNCH_TIME")])
def test_a_pause_after_the_approval_stops_it_before_it_is_queued(store, first, action, choice):
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions, {**UPDATE, "status": first})
    with sessions() as db:
        direct.create(db, actor="operator", request=start(db, event_id, key="before-the-pause", choice=choice))
        db.commit()
        assert db.scalar(select(Item)).status == "READY"
        pause(db, action)
        db.commit()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    assert last_item(sessions) == ("SKIPPED", "CNIC_CHOICE_STALE")
    assert sent_cnic(sessions, event_id) is None
    by_hand(sessions, event_id, choice, key="after-the-pause-1")
    assert sent_cnic(sessions, event_id) == (CORRECT_CNIC if choice == "CURRENT" else PUNCH_CNIC)


# A page of punches ------------------------------------------------------------------------------


def test_punches_before_the_start_date_are_never_in_one_group_with_those_after(store):
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions, {**UPDATE, "from_date": date(2026, 8, 20)})
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        earlier = clone_event(db, event, device_event_time=event.device_event_time - timedelta(hours=10))
        later = clone_event(db, event, device_event_time=event.device_event_time + timedelta(hours=1))
        db.commit()
        ids = {"event": event_id, "earlier": earlier.id, "later": later.id}
        rows = {row["event_id"]: row for row in direct.preview(db, list(ids.values()))["rows"]}
    shown = {name: rows[value] for name, value in ids.items()}
    assert shown["event"]["decision_group"] == shown["later"]["decision_group"]
    assert shown["event"]["decision_group"] != shown["earlier"]["decision_group"]
    assert [shown[name]["default_cnic_choice"] for name in ("earlier", "event", "later")] == [
        "PUNCH_TIME", None, None,
    ]


def test_one_choice_is_never_for_two_names(store):
    """A person answers for one name on ADD's record and one saved with the punch: the dialog shows both."""
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions, UPDATE)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)

        def another(minutes, saved):
            at = event.device_event_time + timedelta(minutes=minutes)
            return clone_event(
                db, event, device_event_time=at, captured_at=at, received_at=at, display_name=saved,
            ).id

        # A break in the lists, and the next person has the same CNIC under the user ID.
        add_interval(db, event, cnic=PUNCH_CNIC, start=timedelta(days=2), end=timedelta(days=4), name="Hamid Khan")
        ids = {
            "same": another(1, None), "todays name": another(2, TODAYS_NAME),
            "one": another(3, "Former Holder"), "one again": another(4, "FORMER  holder"),
            "two": another(5, "Zed Ali"), "next person": another(3 * 24 * 60, None),
        }
        db.commit()
        rows = {row["event_id"]: row for row in direct.preview(db, [event_id, *ids.values()])["rows"]}
    group = {name: rows[value]["decision_group"] for name, value in ids.items()}
    assert {row["decision_kind"] for row in rows.values()} == {"CHOOSE_CNIC"}
    assert group["same"] == rows[event_id]["decision_group"] and group["one"] == group["one again"]
    # No name at all is not today's name: that punch may be the former holder's.
    assert len({group[name] for name in ("same", "todays name", "one", "two", "next person")}) == 5
    # The person who decides sees every name, also when it is today's.
    assert {name: rows[value]["punch_display_name"] for name, value in ids.items()} == {
        "same": None, "todays name": TODAYS_NAME, "one": "Former Holder", "one again": "FORMER  holder",
        "two": "Zed Ali", "next person": None,
    }
    assert rows[ids["next person"]]["punch_time_display_name"] == "Hamid Khan"


def test_the_answers_are_read_once_for_a_page_and_not_at_all_without_a_changed_cnic(store):
    sessions, _connector_id, _uid = store
    event_id = differs_event(sessions, UPDATE)
    reads = []

    def record(_connection, _cursor, statement, *_rest):
        if "add_cnic_change_jobs" in statement:
            reads.append(statement)

    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        ids = [event_id] + [
            clone_event(db, event, device_event_time=event.device_event_time + timedelta(minutes=number)).id
            for number in range(1, 6)
        ]
        plain = clone_event(db, event, device_event_time=event.device_event_time - timedelta(days=30)).id
        db.commit()
        sa_event.listen(db.get_bind(), "before_cursor_execute", record)
        try:
            rows = direct.preview(db, ids)["rows"]
            assert [row["default_cnic_choice"] for row in rows] == [None] * 6 and len(reads) == 1
            assert direct.preview(db, [plain])["rows"][0]["punch_time_cnic_corrected"] is False
            assert len(reads) == 1
        finally:
            sa_event.remove(db.get_bind(), "before_cursor_execute", record)
