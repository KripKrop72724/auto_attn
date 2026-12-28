"""Past CNICs: punches on other machines, direct releases and a typed CNIC.

docs/cnic-change-leftovers.md, rules 2 and 3 and the API. The wrong-person
rules are what matters most here: a group that may be somebody else's is
blocked or has to be confirmed, when it is listed and again when it is
started. Every Oracle call goes to the in-process Oracle of
test_cnic_change.py; names, CNICs and serials are synthetic.
"""

from __future__ import annotations

import ast
import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import re
import time
from uuid import uuid4

import pytest
from sqlalchemy import select, text

from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    D,
    GROUP_KEYS,
    OTHER_SERIAL,
    SERIAL,
    make_connector,
    person,
    punch,
    record,
    set_cnic,
    snapshot,
    user_of,
)
from test_cnic_change_api import api as api  # noqa: F401  (a fixture)
from test_cnic_change_api import job_count, key, preview, refused, signed_in, start_by_hand, user_url
from test_cnic_change_chains import refusal
from test_cnic_change_postgres import MIGRATIONS
from test_cnic_change_postgres import pg as pg  # noqa: F401  (a fixture)
from test_cnic_change_true_words import pair
from zk_add import cnic_change as cc
from zk_add import cnic_change_api
from zk_add import cnic_change_groups as groups
from zk_add.crypto import cnic_lookup, decrypt_cnic, encrypt_cnic, encrypt_json, format_cnic
from zk_add.models import (
    SENT_CNIC_HASH_SQL,
    AttendanceForceReleaseDecision,
    AttendanceRecoveryItem,
    AttendanceRecoveryJob,
    AuditEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    DeviceUser,
)
from zk_add.time_utils import utc_now


JUNE = datetime(2026, 6, 10, 4, tzinfo=timezone.utc)
THIRD_SERIAL = "PGB1261300077"


def asked(in_hr: bool | None = False, rows: int = 0, *cnics) -> dict[str, dict]:
    """What Oracle answered about these older CNICs."""
    return {cnic_lookup(cnic): {"old_cnic_in_hr": in_hr, "old_cnic_rows": rows} for cnic in cnics or (A,)}


def place(db, serial: str = OTHER_SERIAL, zone: str = "LF-ZONE-DIR-05", mac: str = "e0:72:a1:00:00:61"):
    return make_connector(db, mac=mac, zone=zone, serial=serial)


def moved_person(db, *, today: str = B, old: str = A, decision: str = "UPDATE", finished: bool = True):
    """Hamid (1034): his CNIC went old -> today, and the operator answered it."""
    connector = make_connector(db)
    snapshot(db, connector, [person(today)])
    user = user_of(db, connector)
    job = record(db, user, old, decision=decision)
    if finished and job.status in cc.UNFINISHED and decision == "UPDATE":
        job.status, job.finished_at = "COMPLETED", utc_now()
    db.commit()
    return connector, user, job


def release(db, connector, *, sent: str | None = A, name: str | None = "Hamid Khan", proof: dict | None = None,
            event=None, sent_name: str = "Hamid Khan", status: str = "ACKED", **more):
    """A punch held without a CNIC, sent to Oracle by a direct release."""
    if event is None:
        event = punch(db, connector, cnic=None, status=status, **more)
        event.display_name = name
    job = AttendanceRecoveryJob(
        action="DIRECT_ORDS", actor=ADMIN, reason="A test release.", idempotency_key=uuid4().hex,
        candidate_digest="0" * 64,
    )
    db.add(job)
    db.flush()
    item = AttendanceRecoveryItem(
        job_id=job.id, source_kind="ATTENDANCE_EVENT", source_ref=event.event_uid,
        attendance_event_id=event.id, expected_state_digest="0" * 64, lane="IDENTITY_HELD",
    )
    db.add(item)
    db.flush()
    db.add(AttendanceForceReleaseDecision(
        item_id=item.id, attendance_event_id=event.id, job_id=job.id, actor=ADMIN,
        reason_encrypted="sealed", prior_state_encrypted="sealed",
        proof=proof if proof is not None else {"sent_cnic_hash": cnic_lookup(sent)},
        payload_encrypted=encrypt_json({"cnic": sent, "employee_name": sent_name}),
        payload_digest="0" * 64, operation_id=str(uuid4()),
    ))
    db.flush()
    return event


def listed(db, user, oracle: dict | None = None, *, typed: str | None = None) -> list[dict]:
    if typed is not None:
        return groups.look_up(db, user, typed).rows(oracle)
    return cc.past_cnics(db, user, oracle=oracle)


def codes(rows: list[dict]) -> list[str | None]:
    return [row["blocked"] and row["blocked"]["code"] for row in rows]


def begin(db, user, row: dict, oracle: dict | None = None, **more) -> Job:
    return cc.start_manual(db, user, row["group_token"], None, ADMIN, oracle=oracle, **more)


# --------------------------------------------------------------------------
# Punches of the person on another machine
# --------------------------------------------------------------------------


def test_punches_on_another_machine_are_a_group_of_their_own_and_start_only_themselves(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        other = place(db)
        first = punch(db, other, when=JUNE)
        last = punch(db, other, when=JUNE + timedelta(days=3))
        punch(db, other, cnic=C)  # Another CNIC: nobody said it is this person's.
        punch(db, connector, cnic=B)
        db.commit()
        [row] = listed(db, user, asked())
        assert set(row) == GROUP_KEYS
        assert (row["kind"], row["user_id"], row["cnic_masked"]) == ("OTHER_MACHINE", "1034", format_cnic(A))
        assert row["machine"] == {
            "serial": OTHER_SERIAL, "device_name": "LF-ZONE-DIR-05",
            "connector_id": other.connector_id,
        }
        assert row["also_change_there"] is False
        assert (row["total"], row["released"], row["asks_oracle"], row["oracle_rows"]) == (2, 0, True, None)
        assert row["first_at"] == first.device_event_time.isoformat()
        assert row["last_at"] == last.device_event_time.isoformat()
        assert row["blocked"] is None and row["confirm"] is None
        assert A not in row["group_token"] and cnic_lookup(A) not in row["group_token"]
        job = begin(db, user, row, asked())
        db.commit()
        assert job.punch_sources == [{"serial": OTHER_SERIAL, "user_id": "1034"}]
        assert (job.source, job.status, job.decision) == ("MANUAL", "QUEUED", "UPDATE")
        # Whose card it is stays the person the operator opened.
        assert (job.device_user_id, job.connector_id, job.terminal_serial) == (user.id, connector.id, SERIAL)
        assert decrypt_cnic(job.old_cnic_encrypted) == A and job.new_cnic_lookup_hash == cnic_lookup(B)
        said = db.scalars(select(AuditEvent).where(AuditEvent.action == "CNIC_CHANGE_RECORDED")).all()[-1]
        assert said.after["punch_sources"] == job.punch_sources


@pytest.mark.parametrize("decision", ["PENDING", "KEEP"])
def test_an_older_cnic_nobody_called_the_same_person_is_not_looked_for(store, decision):
    with store() as db:
        _connector, user, _job = moved_person(db, decision=decision)
        punch(db, place(db))
        db.commit()
        assert listed(db, user, asked()) == []


def test_an_answer_given_on_another_machine_counts_for_the_person_everywhere(store):
    with store() as db:
        connector = make_connector(db)
        other = place(db)
        for board in (connector, other):
            snapshot(db, board, [person(B)])
        there = record(db, user_of(db, other), A)  # Same person, answered on the other machine.
        there.status = "COMPLETED"
        punch(db, other)
        db.commit()
        [row] = listed(db, user_of(db, connector), asked())
        assert row["kind"] == "OTHER_MACHINE" and row["blocked"] is None and row["confirm"] is None


@pytest.mark.parametrize(("answer", "code"), [
    (lambda: asked(True), "OLD_CNIC_IN_HR"),
    (lambda: asked(None), "ORACLE_NOT_ASKED"),
    (lambda: asked(False, 0, C), "ORACLE_NOT_ASKED"),  # An answer about another CNIC.
    (lambda: None, "ORACLE_NOT_ASKED"),
])
def test_hr_decides_first_and_no_answer_means_no(store, answer, code):
    oracle = answer()
    with store() as db:
        _connector, user, _job = moved_person(db)
        punch(db, place(db))
        db.commit()
        [row] = listed(db, user, oracle)
        assert row["blocked"] == {"code": code, "text": cc.ERROR_TEXT[code]} and row["confirm"] is None
        # Not even confirmed; and what counts is the answer at the start, not the one of the list.
        [free] = listed(db, user, asked())
        for token in (row, free):
            assert refusal(lambda: begin(db, user, token, oracle, confirmed_same_person=True)) == code


@pytest.mark.parametrize(("name", "blocked"), [("Bilal", True), ("", True), ("Hamid Khan", False)])
def test_an_active_person_who_has_the_older_cnic(store, name, blocked):
    """With another name it is theirs. With the same name it must also be changed there."""
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        db.commit()
        [before] = listed(db, user, asked())
        snapshot(db, other, [person(A, "Bilal", "9", "3000")])
        user_of(db, other, "3000").display_name = name
        db.commit()
        [row] = listed(db, user, asked())
        assert codes([row]) == ["OLD_CNIC_IN_USE" if blocked else None]
        # Somebody else's CNIC there is never to be changed.
        assert row["also_change_there"] is not blocked
        if blocked:
            assert row["blocked"]["text"].startswith(
                f"{name or 'Someone without a name'} (user ID 3000) has this older CNIC today on ")
            assert refusal(
                lambda: begin(db, user, before, asked(), confirmed_same_person=True)
            ) == "OLD_CNIC_IN_USE"
        else:
            assert begin(db, user, row, asked()).punch_sources


def test_a_different_person_was_the_last_answer_for_that_machine_and_id(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        punch(db, other, user_id="2000")
        snapshot(db, other, [person(C, "Bilal", "9", "1034")])
        there = user_of(db, other)
        db.commit()
        rows = {row["user_id"]: row for row in listed(db, user, asked())}
        assert codes(list(rows.values())) == [None, None]
        kept = record(db, there, A, decision="KEEP")  # Someone else uses 1034 there now.
        db.commit()
        now = {row["user_id"]: row["blocked"] and row["blocked"]["code"] for row in listed(db, user, asked())}
        assert now == {"1034": "DIFFERENT_PERSON", "2000": None}
        assert refusal(
            lambda: begin(db, user, rows["1034"], asked(), confirmed_same_person=True)
        ) == "DIFFERENT_PERSON"
        # Only the last answer counts: a slip that was corrected there blocks nothing.
        again = record(db, there, A)
        again.status, again.decided_at = "COMPLETED", kept.decided_at + timedelta(minutes=1)
        db.commit()
        assert codes(listed(db, user, asked())) == [None, None]


def test_answers_that_disagree_about_the_two_cnics_keep_the_punches_where_they_are(store):
    """A is Hamid's by one answer; the newest one says A and B are two people."""
    with store() as db:
        _connector, user, first = moved_person(db)
        punch(db, place(db))
        third = place(db, THIRD_SERIAL, "LF-ZONE-MTN-01", "e0:72:a1:00:00:71")
        snapshot(db, third, [person(B)])
        kept = record(db, user_of(db, third), A, decision="KEEP")
        kept.decided_at = first.decided_at + timedelta(minutes=1)
        db.commit()
        assert codes(listed(db, user, asked())) == ["DIFFERENT_PERSON"]
        kept.decided_at = first.decided_at - timedelta(minutes=1)
        db.commit()
        assert codes(listed(db, user, asked())) == [None]


@pytest.mark.parametrize(("names", "user_id", "reasons"), [
    (["Hamid Khan"], "1034", None),
    (["Hamid Khan", None], "1034", None),
    (["Hamid Khan", "Bilal"], "1034", ["NAME_DIFFERS"]),
    ([None, ""], "1034", ["NAME_UNKNOWN"]),
    (["Hamid Khan"], "77", ["OTHER_USER_ID"]),
    (["Bilal"], "77", ["NAME_DIFFERS", "OTHER_USER_ID"]),
    ([f"Hamid-{A}"], "1034", None),  # The older CNIC typed after the name.
    ([f"Hamid-{D}"], "1034", ["NAME_DIFFERS"]),  # Somebody else's CNIC.
])
def test_what_the_operator_has_to_confirm(store, names, user_id, reasons):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        for name in names:
            punch(db, other, user_id=user_id).display_name = name
        db.commit()
        [row] = listed(db, user, asked())
        assert row["blocked"] is None
        assert (row["confirm"] and row["confirm"]["reasons"]) == reasons
        if reasons:
            assert "same person" in row["confirm"]["text"] and "_" not in row["confirm"]["text"]
            assert refusal(lambda: begin(db, user, row, asked())) == "CNIC_CHANGE_CONFIRM_REQUIRED"
            assert db.scalar(select(Job.id).where(Job.source == "MANUAL")) is None
        job = begin(db, user, row, asked(), confirmed_same_person=bool(reasons))
        assert job.punch_sources == [{"serial": OTHER_SERIAL, "user_id": user_id}]


def test_this_machine_under_another_user_id_is_listed_and_has_to_be_confirmed(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        punch(db, connector, user_id="900")
        punch(db, connector, serial=None, user_id="900")  # No serial: not told apart, not offered.
        db.commit()
        [row] = listed(db, user, asked())
        _own, typed = listed(db, user, asked(), typed=A)
        for found in (row, typed):
            assert (found["kind"], found["machine"]["serial"], found["user_id"], found["total"]) == (
                "OTHER_MACHINE", SERIAL, "900", 1,  # Checked like any other machine's.
            )
            assert found["blocked"] is None and found["confirm"]["reasons"] == ["OTHER_USER_ID"]
        assert refusal(lambda: begin(db, user, row, asked())) == "CNIC_CHANGE_CONFIRM_REQUIRED"
        job = begin(db, user, row, asked(), confirmed_same_person=True)
        assert job.punch_sources == [{"serial": SERIAL, "user_id": "900"}]


# --------------------------------------------------------------------------
# Punches a direct release sent
# --------------------------------------------------------------------------


def test_released_punches_count_to_the_cnic_that_was_sent(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        other = place(db)
        saved = punch(db, connector, when=JUNE)
        release(db, connector, when=JUNE + timedelta(days=1))
        release(db, connector, sent=B)  # Sent with today's CNIC.
        release(db, connector, sent=C)  # Another older CNIC, known from the release alone.
        release(db, connector, status="BLOCKED_IDENTITY")  # Not sent (any more).
        release(db, connector, user_id="2000")
        release(db, other, user_id="2000", when=JUNE)
        release(db, other)
        # An approval of before "sent_cnic_hash": today's CNIC was sent when the source was the synced user.
        release(db, other, proof={"cnic_source": "SYNCED_USER", "current_cnic_hash": cnic_lookup(A)})
        release(db, other, proof={"cnic_source": "SAVED_PUNCH", "current_cnic_hash": cnic_lookup(A)})
        # Sent again later with another CNIC: only the newest release counts.
        twice = release(db, other)
        release(db, other, sent=D, event=twice)
        # Corrected since: the punch has a CNIC of its own now.
        corrected = release(db, other)
        corrected.cnic_encrypted, corrected.cnic_lookup_hash = encrypt_cnic(B), cnic_lookup(B)
        db.commit()
        rows = listed(db, user, asked())
        assert [
            (row["kind"], row["user_id"], row["cnic_masked"], row["total"], row["released"]) for row in rows
        ] == [
            ("THIS_MACHINE", "1034", format_cnic(C), 1, 1),
            ("THIS_MACHINE", "1034", format_cnic(A), 2, 1),
            ("OTHER_MACHINE", "1034", format_cnic(A), 2, 2),
            ("OTHER_MACHINE", "2000", format_cnic(A), 1, 1),  # This machine, another user ID.
            ("OTHER_MACHINE", "2000", format_cnic(A), 1, 1),
        ]
        assert rows[1]["first_at"] == saved.device_event_time.isoformat()
        job = begin(db, user, rows[0])  # This machine's own punches: as before, nothing to ask.
        assert decrypt_cnic(job.old_cnic_encrypted) == C and job.punch_sources is None


def test_a_punch_released_for_the_person_who_had_this_id_before_is_not_moved_unasked(store):
    """The release sent Bilal's own CNIC for a punch of Bilal; Hamid has his user ID now."""
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        release(db, connector, sent=D, name="Bilal")
        db.commit()
        [row] = listed(db, user)
        assert (row["kind"], row["blocked"], row["confirm"]["reasons"]) == (
            "THIS_MACHINE", None, ["NAME_DIFFERS"],
        )
        assert "Bilal" in row["confirm"]["text"]
        assert refusal(lambda: begin(db, user, row)) == "CNIC_CHANGE_CONFIRM_REQUIRED"


@pytest.mark.parametrize(("sent_name", "reasons"), [
    ("Hamid Khan", None), ("Bilal", ["NAME_DIFFERS"]), ("", ["NAME_UNKNOWN"]),
])
def test_a_released_punch_without_a_name_has_the_name_that_was_sent(store, sent_name, reasons):
    with store() as db:
        _connector, user, _job = moved_person(db)
        release(db, place(db), name=None, sent_name=sent_name)
        db.commit()
        [row] = listed(db, user, asked())
        assert row["display_name"] == (sent_name or None)
        assert (row["confirm"] and row["confirm"]["reasons"]) == reasons


# --------------------------------------------------------------------------
# A CNIC the operator types
# --------------------------------------------------------------------------


def test_a_typed_cnic_always_has_a_row_for_this_machine(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        db.commit()
        [row] = listed(db, user, asked(False, 22), typed=format_cnic(A))
        assert (row["kind"], row["machine"]["serial"], row["user_id"]) == ("THIS_MACHINE", SERIAL, "1034")
        assert (row["cnic_masked"], row["total"], row["oracle_rows"]) == (format_cnic(A), 0, 22)
        assert row["first_at"] is row["last_at"] is row["display_name"] is None
        assert row["confirm"]["reasons"] == ["NAME_UNKNOWN"]
        assert A not in row["group_token"] and cnic_lookup(A) not in row["group_token"]
        assert len(row["group_token"]) <= 200
        assert refusal(lambda: begin(db, user, row, asked())) == "CNIC_CHANGE_CONFIRM_REQUIRED"
        job = begin(db, user, row, asked(), confirmed_same_person=True, idempotency_key="typed-0001")
        db.commit()
        assert job.punch_sources is None and decrypt_cnic(job.old_cnic_encrypted) == A
        assert job.old_cnic_last4 == A[-4:] and job.from_hashes == [cnic_lookup(A)]
        # The same request again is the same change; the key for another group is refused.
        again = begin(db, user, row, idempotency_key="typed-0001")
        assert again.id == job.id
        [other] = listed(db, user, asked(False, 0, D), typed=D)
        assert refusal(
            lambda: begin(db, user, other, idempotency_key="typed-0001")
        ) == "IDEMPOTENCY_KEY_REUSED"


def test_a_typed_cnic_is_looked_for_on_every_machine(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        other = place(db)
        punch(db, connector)
        punch(db, connector, cnic=C)  # Not the CNIC that was typed.
        punch(db, other)
        release(db, other, user_id="77", name="Bilal")
        db.commit()
        assert len(listed(db, user)) == 2  # Without typing it, only this machine's.
        rows = {(row["kind"], row["user_id"]): row for row in listed(db, user, asked(), typed=A)}
        assert {place: row["confirm"] and row["confirm"]["reasons"] for place, row in rows.items()} == {
            ("THIS_MACHINE", "1034"): None,
            ("OTHER_MACHINE", "1034"): None,
            ("OTHER_MACHINE", "77"): ["NAME_DIFFERS", "OTHER_USER_ID"],
        }
        assert all(row["cnic_masked"] == format_cnic(A) for row in rows.values())
        job = begin(db, user, rows["OTHER_MACHINE", "1034"], asked())
        assert job.punch_sources == [{"serial": OTHER_SERIAL, "user_id": "1034"}]


def test_the_row_of_this_machine_of_a_typed_cnic_follows_the_same_rules(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B), person(D, "Bilal", "8", "2000")])
        user = user_of(db, connector)
        punch(db, connector)
        punch(db, connector, cnic=D)
        db.commit()
        assert codes(listed(db, user, asked(True), typed=A)) == ["OLD_CNIC_IN_HR"]
        assert codes(listed(db, user, {}, typed=A)) == ["ORACLE_NOT_ASKED"]
        [colleague] = listed(db, user, asked(False, 0, D), typed=D)
        assert codes([colleague]) == ["OLD_CNIC_IN_USE"]
        assert refusal(
            lambda: begin(db, user, colleague, asked(False, 0, D), confirmed_same_person=True)
        ) == "OLD_CNIC_IN_USE"
        # "A different person now uses this ID": the typed CNIC is not a way around that answer.
        record(db, user, A, decision="KEEP")
        db.commit()
        assert codes(listed(db, user, asked(), typed=A)) == ["DIFFERENT_PERSON"]
        # Its own row under Past CNICs stays the way to take a slip back.
        own = next(row for row in listed(db, user) if row["cnic_masked"] == format_cnic(A))
        assert own["blocked"] is None and begin(db, user, own).decision == "UPDATE"


def test_what_cannot_be_looked_up(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        assert refusal(lambda: groups.look_up(db, user, "12345")) == "CNIC_INVALID"
        assert refusal(lambda: groups.look_up(db, user, format_cnic(B))) == "CNIC_UNCHANGED"
        set_cnic(user, None)
        assert refusal(lambda: groups.look_up(db, user, A)) == "CNIC_CHANGE_NO_CNIC"
        user.lifecycle_state = "DELETED"
        assert refusal(lambda: groups.look_up(db, user, A)) == "CNIC_CHANGE_USER_NOT_ACTIVE"


# --------------------------------------------------------------------------
# Tokens, and who may start one
# --------------------------------------------------------------------------


def test_a_token_starts_exactly_its_own_group(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        db.commit()
        [row] = listed(db, user, asked())
        typed_own, typed_other = listed(db, user, asked(), typed=A)
        assert typed_own["kind"] == "THIS_MACHINE" and typed_other["kind"] == "OTHER_MACHINE"
        signatures = {row["group_token"].split(".")[1] for row in (row, typed_own, typed_other)}
        assert len(signatures) == 3
        expires, signature, sealed = typed_own["group_token"].split(".")
        for bad in (
            f"{expires}.{signature}",  # Without the CNIC it was signed for.
            f"{expires}.{signature}.{encrypt_cnic(D)}",  # For another CNIC.
            f"{expires}.{signature}.{encrypt_cnic(B)}",  # For the CNIC of today.
            f"{expires}.{signature}.not-a-cnic",
            f"{row['group_token']}.{sealed}",  # A listed group is not a typed one.
        ):
            assert refusal(
                lambda: cc.start_manual(
                    db, user, bad, None, ADMIN, oracle=asked(False, 0, A, D), confirmed_same_person=True,
                )
            ) == "CNIC_CHANGE_TOKEN_INVALID"
        late = utc_now() + timedelta(hours=1)
        assert refusal(lambda: begin(db, user, row, asked(), now=late)) == "CNIC_CHANGE_TOKEN_EXPIRED"
        # The person's CNIC changed after the list was opened.
        set_cnic(user, C)
        assert refusal(lambda: begin(db, user, row, asked())) == "CNIC_CHANGE_TOKEN_INVALID"


def test_a_slot_given_to_another_user_id_and_a_deleted_person_start_nothing(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        punch(db, place(db))
        db.commit()
        [row] = listed(db, user, asked())
        [typed] = listed(db, user, asked(), typed=C)
        user.user_id = "2222"  # The machine gave the place to someone else; the row is the same.
        db.commit()
        for token in (row, typed):
            assert refusal(
                lambda: begin(db, user, token, asked(False, 0, A, C), confirmed_same_person=True)
            ) == "CNIC_CHANGE_TOKEN_INVALID"
        user.user_id, user.lifecycle_state = "1034", "DELETED"
        db.commit()
        assert listed(db, user, asked()) == []
        assert refusal(lambda: begin(db, user, row, asked())) == "CNIC_CHANGE_USER_NOT_ACTIVE"
        assert db.scalar(select(Job.id).where(Job.source == "MANUAL")) is None


def test_a_backup_board_starts_no_group_of_another_machine_or_typed_cnic(store):
    with store() as db:
        main, backup = pair(db)
        for board in (main, backup):
            snapshot(db, board, [person(B)])
        record(db, user_of(db, main), A).status = "COMPLETED"
        punch(db, place(db))
        db.commit()
        user = user_of(db, backup)
        [row] = listed(db, user, asked())
        [typed] = listed(db, user, asked(False, 0, C), typed=C)
        for token in (row, typed):
            assert refusal(
                lambda: begin(db, user, token, asked(False, 0, A, C), confirmed_same_person=True)
            ) == "BACKUP_READ_ONLY"


# --------------------------------------------------------------------------
# One correction of a person at a time
# --------------------------------------------------------------------------


@pytest.mark.parametrize("status", ["QUEUED", "RUNNING", "WAITING_ORACLE", "PAUSED"])
def test_a_running_correction_is_not_replaced_by_hand(store, status):
    with store() as db:
        connector, user, job = moved_person(db, finished=False)
        job.status = status
        punch(db, connector)
        punch(db, connector, cnic=C)
        punch(db, place(db))
        db.commit()
        rows = {(row["kind"], row["cnic_masked"]): row for row in listed(db, user, asked())}
        for place_and_cnic in (("THIS_MACHINE", format_cnic(C)), ("OTHER_MACHINE", format_cnic(A))):
            assert refusal(lambda: begin(db, user, rows[place_and_cnic], asked())) == "CNIC_CHANGE_RUNNING"
        # The very same change is that change, not another one.
        assert begin(db, user, rows["THIS_MACHINE", format_cnic(A)]).id == job.id
        db.expire_all()
        assert job.status == status and db.scalar(select(Job.id).where(Job.id != job.id)) is None


def test_a_refusal_says_what_the_other_correction_waits_for(store):
    with store() as db:
        connector, user, job = moved_person(db, finished=False)
        late = release(db, connector, manual=True)
        late.ords_status = "PENDING"  # Still on its way.
        punch(db, place(db))
        db.flush()
        cc.freeze(db, job)
        job.status = "RUNNING"
        db.commit()
        (far,) = [row for row in listed(db, user, asked()) if row["kind"] == "OTHER_MACHINE"]

        def said() -> str:
            with pytest.raises(cc.CnicChangeError) as refused:
                begin(db, user, far, asked())
            assert refused.value.code == "CNIC_CHANGE_RUNNING"
            return refused.value.message

        assert said() == cc.ERROR_TEXT["CNIC_CHANGE_RUNNING"]
        item = db.scalar(select(Item).where(Item.attendance_event_id == late.id))
        item.attempt_count = cc.DEFER_LIMIT + 1
        db.commit()
        assert said() == (
            "Another correction of this person is waiting for punches that are still being sent to "
            "Oracle. Wait until it has finished. This can take up to a day.")
        cc.pause(db, job, ADMIN)
        assert said() == "Another correction of this person is paused. Resume it first."


@pytest.mark.parametrize("state", ["never started", "started", "paused"])
def test_a_start_replaces_a_correction_held_for_a_different_person(store, state):
    """Its punches were said to be somebody else's, so it would never finish by itself."""
    with store() as db:
        connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, connector)
        theirs = punch(db, other)
        snapshot(db, other, [person(C, "Bilal", "9", "1034")])
        db.commit()
        rows = {row["kind"]: row for row in listed(db, user, asked())}
        far = begin(db, user, rows["OTHER_MACHINE"], asked(), confirmed_same_person=True)
        if state == "started":
            cc.freeze(db, far)
        db.commit()
        assert refusal(lambda: begin(db, user, rows["THIS_MACHINE"])) == "CNIC_CHANGE_RUNNING"
        record(db, user_of(db, other), A, decision="KEEP")
        assert cc.hold_reason(db, far) == "DIFFERENT_PERSON"
        far.status, far.wait_code = "WAITING_ORACLE", "DIFFERENT_PERSON"
        if state == "paused":
            cc.pause(db, far, ADMIN)
        db.commit()
        # Not by a start for the very punches it is about.
        assert refusal(
            lambda: begin(db, user, rows["OTHER_MACHINE"], asked(), confirmed_same_person=True)
        ) == "DIFFERENT_PERSON"
        near = begin(db, user, rows["THIS_MACHINE"])
        db.commit()
        assert (near.status, near.punch_sources) == ("QUEUED", None)
        assert (far.status, far.superseded_by_id) == ("SUPERSEDED", near.id)
        cc.freeze(db, near)
        assert theirs.id not in db.scalars(select(Item.attendance_event_id).where(Item.job_id == near.id)).all()
        said = cc.serialize(far, db)["detail_text"]
        assert said.startswith("A newer CNIC change for this person replaced this one. ")
        assert cc.WAIT_TEXT["DIFFERENT_PERSON"] in said and "Past CNICs" not in said
        listed_now = [job["job_id"] for job in cc.list_jobs(db, state="attention")["items"]]
        assert listed_now == ([far.job_id] if state == "started" else [])


def test_the_same_two_cnics_on_two_machines_are_two_corrections(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        punch(db, connector)
        punch(db, place(db))
        db.commit()
        rows = {row["kind"]: row for row in listed(db, user, asked())}
        far = begin(db, user, rows["OTHER_MACHINE"], asked())
        db.commit()
        assert refusal(lambda: begin(db, user, rows["THIS_MACHINE"])) == "CNIC_CHANGE_RUNNING"
        assert begin(db, user, rows["OTHER_MACHINE"], asked()).id == far.id
        far.status = "COMPLETED"
        db.commit()
        near = begin(db, user, rows["THIS_MACHINE"])
        assert near.id != far.id and near.punch_sources is None


def test_a_change_that_waits_for_a_decision_is_answered_first(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        punch(db, connector)
        punch(db, place(db))
        waiting = record(db, user, A, source="TERMINAL", decision="PENDING")
        db.commit()
        rows = {row["kind"]: row for row in listed(db, user, asked())}
        assert refusal(lambda: begin(db, user, rows["OTHER_MACHINE"], asked())) == "CNIC_CHANGE_DECIDE_FIRST"
        assert db.get(Job, waiting.id).status == "AWAITING_DECISION"
        assert begin(db, user, rows["THIS_MACHINE"]).id == waiting.id  # Its own punches: that is the answer.


def test_a_newer_change_never_takes_the_cnic_of_another_machines_correction_home(store):
    """A was only this person's on the other machine. A new CNIC must not move A here."""
    with store() as db:
        _connector, user, _job = moved_person(db)
        punch(db, place(db))
        db.commit()
        [row] = listed(db, user, asked())
        far = begin(db, user, row, asked())
        db.commit()
        set_cnic(user, C)
        newer = record(db, user, B)
        db.commit()
        assert newer.from_hashes == [cnic_lookup(B)] and newer.punch_sources is None
        assert db.get(Job, far.id).status == "SUPERSEDED"


# --------------------------------------------------------------------------
# The routes
# --------------------------------------------------------------------------


def look_up(api, connector, user, cnic: str):
    return api.client.post(
        f"{user_url(connector, user)}/past-cnics/lookup", json={"cnic": cnic}, headers=api.headers
    )


def past(api, connector, user) -> list[dict]:
    response = api.client.get(f"{user_url(connector, user)}/past-cnics")
    assert response.status_code == 200, response.text
    return response.json()["rows"]


def test_oracle_is_asked_when_listed_and_again_when_started(store, monkeypatch):
    sessions = []
    with signed_in(store, monkeypatch, on_request=sessions.append) as api:
        connector, user, _job = moved_person(api.db)
        punch(api.db, place(api.db))
        api.db.commit()
        real = cc.preview_oracle

        async def outside_a_transaction(*args, **more):
            assert not sessions[-1].in_transaction()  # The database is never held while Oracle is asked.
            return await real(*args, **more)

        monkeypatch.setattr(cc, "preview_oracle", outside_a_transaction)
        [row] = past(api, connector, user)
        assert row["blocked"] is None and len(api.oracle.calls("preview")) == 1
        assert api.oracle.calls("preview")[0]["old_cnic"] == A
        # HR got an employee with the older CNIC after the list was opened.
        api.oracle.hr.add(A)
        answer = refused(
            start_by_hand(api, connector, user, row["group_token"], confirmed_same_person=True),
            409, "OLD_CNIC_IN_HR",
        )
        assert "HR" in answer["message"] and job_count(api.db) == 1 and not api.published
        api.oracle.hr.clear()
        started = start_by_hand(api, connector, user, row["group_token"], "now")
        assert started.status_code == 200, started.text
        asked_so_far = len(api.oracle.calls("preview"))
        # The same request again asks nobody anything.
        again = start_by_hand(api, connector, user, row["group_token"], "now")
        assert again.json()["job"]["job_id"] == started.json()["job"]["job_id"]
        assert len(api.oracle.calls("preview")) == asked_so_far == 3
        # Another CNIC of this person has to wait for it.
        [typed] = look_up(api, connector, user, C).json()["rows"]
        refused(
            start_by_hand(
                api, connector, user, typed["group_token"], "other", confirmed_same_person=True
            ), 409, "CNIC_CHANGE_RUNNING",
        )


def test_what_happened_while_oracle_was_asked_is_seen_at_the_start(api, monkeypatch):
    connector, user, _job = moved_person(api.db)
    other = place(api.db)
    punch(api.db, other)
    api.db.commit()
    [row] = past(api, connector, user)
    real = cc.preview_oracle

    async def someone_is_enrolled_meanwhile(*args, **more):
        with api.sessions() as db:
            snapshot(db, db.merge(other), [person(A, "Bilal", "9", "3000")])
            db.commit()
        return await real(*args, **more)

    monkeypatch.setattr(cc, "preview_oracle", someone_is_enrolled_meanwhile)
    refused(start_by_hand(api, connector, user, row["group_token"]), 409, "OLD_CNIC_IN_USE")
    assert job_count(api.db) == 1


def test_an_oracle_that_does_not_answer_blocks_and_never_fails_the_list(api, monkeypatch):
    connector, user, _job = moved_person(api.db)
    punch(api.db, connector)
    punch(api.db, place(api.db))
    api.db.commit()
    monkeypatch.setattr(cnic_change_api, "ORACLE_ANSWER_SECONDS", 0.05)

    async def never(*_args, **_more):
        await asyncio.sleep(30)

    monkeypatch.setattr(cc, "preview_oracle", never)
    rows = past(api, connector, user)
    assert [(row["kind"], row["blocked"] and row["blocked"]["code"]) for row in rows] == [
        ("THIS_MACHINE", None), ("OTHER_MACHINE", "ORACLE_NOT_ASKED"),
    ]
    refused(
        start_by_hand(api, connector, user, rows[1]["group_token"], "far", confirmed_same_person=True),
        409, "ORACLE_NOT_ASKED",
    )
    # This machine's own punches never needed that answer.
    assert start_by_hand(api, connector, user, rows[0]["group_token"], "near").status_code == 200


def test_a_cnic_is_looked_up_and_corrected_by_hand(api):
    connector = make_connector(api.db)
    snapshot(api.db, connector, [person(B)])
    user = user_of(api.db, connector)
    for number in range(7):  # Only Oracle knows these.
        api.oracle.rows[f"{number:064x}"] = {
            "cnic": A, "serial": SERIAL, "user_id": "1034", "mobile": False,
        }
    api.db.commit()
    response = look_up(api, connector, user, format_cnic(A))
    assert response.status_code == 200, response.text
    assert set(response.json()) == {"current_cnic_masked", "rows"}
    assert response.json()["current_cnic_masked"] == format_cnic(B)
    [row] = response.json()["rows"]
    assert set(row) == GROUP_KEYS and (row["total"], row["oracle_rows"]) == (0, 7)
    assert A not in response.text and cnic_lookup(A) not in response.text
    refused(
        start_by_hand(api, connector, user, row["group_token"], "unconfirmed"), 409,
        "CNIC_CHANGE_CONFIRM_REQUIRED",
    )
    started = start_by_hand(api, connector, user, row["group_token"], "typed", confirmed_same_person=True)
    assert started.status_code == 200, started.text
    assert started.json()["job"]["old_cnic_masked"] == format_cnic(A)
    assert started.json()["job"]["source"] == "MANUAL"
    refused(look_up(api, connector, user, B), 409, "CNIC_UNCHANGED")
    for bad in ("12345", "not a cnic", "1" * 14):
        refused(look_up(api, connector, user, bad), 422, "CNIC_INVALID")
    nobody = f"/api/v2/devices/{connector.connector_id}/users/no-such-user/past-cnics/lookup"
    refused(api.client.post(nobody, json={"cnic": A}, headers=api.headers), 404, "CNIC_CHANGE_USER_NOT_FOUND")
    assert key("typed") in {job.idempotency_key for job in api.db.scalars(select(Job)).all()}


def test_the_edit_dialog_counts_released_punches_and_those_elsewhere(api):
    connector = make_connector(api.db)
    snapshot(api.db, connector, [person(A)])
    user = user_of(api.db, connector)
    other = place(api.db)
    third = place(api.db, THIRD_SERIAL, "LF-ZONE-MTN-01", "e0:72:a1:00:00:71")
    first = release(api.db, connector, when=JUNE)
    release(api.db, connector, status="PENDING", when=JUNE + timedelta(days=1))
    last = punch(api.db, connector)
    release(api.db, connector, sent=C)
    punch(api.db, connector, user_id="900")  # Not on another machine, and not this ID's.
    punch(api.db, other)
    release(api.db, other, user_id="77")
    punch(api.db, third)
    punch(api.db, third, cnic=C)
    api.db.commit()
    body = preview(api, connector, user, B).json()
    assert body["punches"] == {
        "total": 3, "in_oracle": 2, "first_at": first.device_event_time.isoformat(),
        "last_at": last.device_event_time.isoformat(),
    }
    assert body["elsewhere"] == {"punches": 3, "machines": 2}


# --------------------------------------------------------------------------
# PostgreSQL
# --------------------------------------------------------------------------


def test_two_starts_at_the_same_moment_are_one_correction(pg):
    """Two windows start two groups: the second one waits for the first, then sees it."""
    with pg() as db:
        connector, user, _job = moved_person(db)
        punch(db, connector)
        punch(db, place(db))
        db.commit()
        near, far = listed(db, user, asked())
        person_pk = user.id

        def second_window() -> str:
            with pg() as other:
                return refusal(lambda: begin(other, other.get(DeviceUser, person_pk), near))

        with ThreadPoolExecutor(max_workers=1) as pool:
            first = begin(db, user, far, asked())
            waiting = pool.submit(second_window)
            time.sleep(0.5)
            assert not waiting.done()
            db.commit()
            assert waiting.result(timeout=20) == "CNIC_CHANGE_RUNNING"
        db.expire_all()
        assert db.get(Job, first.id).status == "QUEUED"


def test_the_update_builds_the_index_for_the_very_expression_the_queries_use():
    """In one line: a line break in it would break every query that names a list of CNICs."""
    source = (MIGRATIONS / "20261228_0068_cnic_leftovers.py").read_text()
    written = re.search(r"^SENT_CNIC_HASH = (\(.*?^\))", source, re.S | re.M)[1]
    assert ast.literal_eval(written) == SENT_CNIC_HASH_SQL and "\n" not in SENT_CNIC_HASH_SQL


def test_groups_on_postgresql_and_the_release_index_is_used(pg):
    with pg() as db:
        connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, connector)
        punch(db, other)
        release(db, connector)
        release(db, other, name=None)
        db.commit()
        assert [
            (row["kind"], row["total"], row["released"], row["confirm"]) for row in listed(db, user, asked())
        ] == [("THIS_MACHINE", 2, 1, None), ("OTHER_MACHINE", 2, 1, None)]
        assert [row["total"] for row in listed(db, user, asked(), typed=A)] == [2, 2]
        assert groups.user_preview(db, user, C)["elsewhere"] == {"punches": 0, "machines": 0}
        row = listed(db, user, asked())[1]
        job = begin(db, user, row, asked())
        db.commit()
        assert db.get(Job, job.id).punch_sources == [{"serial": OTHER_SERIAL, "user_id": "1034"}]
        assert db.scalar(select(DeviceUser.id).where(DeviceUser.id == user.id)) == user.id
        db.execute(text("SET LOCAL enable_seqscan = off"))
        statement = select(AttendanceForceReleaseDecision.id).where(
            groups._SENT.in_([cnic_lookup(A), cnic_lookup(B)])
        )
        plan = "\n".join(db.scalars(text("EXPLAIN " + str(
            statement.compile(db.get_bind(), compile_kwargs={"literal_binds": True})
        ))))
        assert "ix_add_force_decision_sent_cnic" in plan and SENT_CNIC_HASH_SQL in str(statement)
