"""Past CNICs: what a review of the wrong-person rules found (docs/cnic-change-leftovers.md, rules 2 and 3).

Names, CNICs and serials are synthetic. The helpers are those of
test_cnic_change_leftovers_groups.py.
"""

from __future__ import annotations

from datetime import timedelta
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

from alembic.migration import MigrationContext
from alembic.operations import Operations
import pytest
from sqlalchemy import event as sa_event, inspect, select, text

from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A, B, C, D, OTHER_SERIAL, SERIAL, make_connector, person, punch, record, set_cnic, snapshot, user_of,
)
from test_cnic_change_api import api as api  # noqa: F401  (a fixture)
from test_cnic_change_api import job_count, refused, start_by_hand
from test_cnic_change_chains import refusal
from test_cnic_change_leftovers_groups import (
    JUNE, THIRD_SERIAL, asked, begin, codes, listed, look_up, moved_person, past, place,
)
from test_cnic_change_postgres import pg as pg  # noqa: F401  (a fixture)
from zk_add import cnic_change as cc
from zk_add.crypto import cnic_lookup, format_cnic
from zk_add.models import AuditEvent, CnicChangeJob as Job, DeviceUser
from zk_add.time_utils import utc_now


E = "3520100000055"
MIGRATION = (
    Path(__file__).resolve().parents[2]
    / "apps/add_backend/migrations/versions/20261228_0068_cnic_leftovers.py"
)


def confirmed(db) -> list[AuditEvent]:
    return db.scalars(
        select(AuditEvent).where(AuditEvent.action == "CNIC_CHANGE_CONFIRMED").order_by(AuditEvent.id)
    ).all()


# --------------------------------------------------------------------------
# "A different person" is followed to the end
# --------------------------------------------------------------------------


@pytest.mark.parametrize("later", [(), (C,), (C, D), (C, D, E)])
def test_a_different_person_stays_one_however_often_the_cnic_is_corrected_later(store, later):
    """A was somebody else's. Every correction of today's person since then leads back to that answer."""
    with store() as db:
        connector, user, kept = moved_person(db, decision="KEEP")
        answered, old = kept.decided_at, B
        for number, cnic in enumerate(later, start=1):
            set_cnic(user, cnic)
            job = record(db, user, old)
            job.status, job.decided_at = "COMPLETED", answered + timedelta(minutes=number)
            old = cnic
        punch(db, connector)
        punch(db, place(db))
        db.commit()
        rows = listed(db, user, asked(), typed=A)
        assert [row["kind"] for row in rows] == ["THIS_MACHINE", "OTHER_MACHINE"]
        assert codes(rows) == ["DIFFERENT_PERSON"] * 2 and not any(row["confirm"] for row in rows)
        for row in rows:
            assert refusal(
                lambda: begin(db, user, row, asked(), confirmed_same_person=True)
            ) == "DIFFERENT_PERSON"
        assert db.scalar(select(Job.id).where(Job.source == "MANUAL")) is None


def test_a_newer_same_person_answer_at_the_end_of_the_links_still_counts(store):
    with store() as db:
        connector, user, kept = moved_person(db, decision="KEEP")
        undone = record(db, user, A)  # That answer was a slip.
        undone.status, undone.decided_at = "COMPLETED", kept.decided_at + timedelta(minutes=1)
        for number, (old, new) in enumerate(((B, C), (C, D)), start=2):
            set_cnic(user, new)
            job = record(db, user, old)
            job.status, job.decided_at = "COMPLETED", kept.decided_at + timedelta(minutes=number)
        punch(db, connector)
        db.commit()
        assert codes(listed(db, user, asked(), typed=A)) == [None]


# --------------------------------------------------------------------------
# "The same person" is followed back to the first CNIC
# --------------------------------------------------------------------------


def corrected_again(db, user, *steps: tuple[str, str]) -> list[Job]:
    """More corrections of this person, each answered "same person" and finished."""
    jobs = []
    for number, (old, new) in enumerate(steps, start=1):
        set_cnic(user, new)
        job = record(db, user, old)
        job.status, job.decided_at = "COMPLETED", utc_now() + timedelta(minutes=number)
        jobs.append(job)
    return jobs


def test_the_first_cnic_is_still_looked_for_after_the_second_correction(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        db.commit()
        [before] = listed(db, user, asked())
        corrected_again(db, user, (B, C), (C, D))
        punch(db, other, cnic=C, when=JUNE)
        db.commit()
        rows = listed(db, user, asked(False, 0, A, C))
        assert [(row["cnic_masked"], row["blocked"]) for row in rows] == [(before["cnic_masked"], None), (
            format_cnic(C), None)]
        job = begin(db, user, rows[0], asked())
        assert (job.old_cnic_lookup_hash, job.new_cnic_lookup_hash) == (cnic_lookup(A), cnic_lookup(D))
        assert job.punch_sources == [{"serial": OTHER_SERIAL, "user_id": "1034"}]


def test_a_cnic_that_came_back_ends_the_way_back(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        for cnic in (A, B, C):
            punch(db, other, cnic=cnic)
        corrected_again(db, user, (B, A), (A, B))
        db.commit()
        assert [row["cnic_masked"] for row in listed(db, user, asked())] == [format_cnic(A)]


def test_what_a_different_person_keeps_apart_is_shown_and_blocked(store):
    """The list names them, with the reason: leaving them out would hide why nothing can be done."""
    with store() as db:
        _connector, user, first = moved_person(db)
        punch(db, place(db))
        third = place(db, THIRD_SERIAL, "LF-ZONE-MTN-01", "e0:72:a1:00:00:71")
        snapshot(db, third, [person(B)])
        kept = record(db, user_of(db, third), A, decision="KEEP")
        kept.decided_at = first.decided_at + timedelta(seconds=1)
        corrected_again(db, user, (B, C))
        db.commit()
        [row] = listed(db, user, asked())
        assert codes([row]) == ["DIFFERENT_PERSON"]
        assert refusal(
            lambda: begin(db, user, row, asked(), confirmed_same_person=True)
        ) == "DIFFERENT_PERSON"


# --------------------------------------------------------------------------
# This machine: another user ID, and another name on saved punches
# --------------------------------------------------------------------------


def test_a_colleagues_own_punches_on_this_machine_are_blocked(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        snapshot(db, connector, [person(B), person(A, "Bilal", "9", "3000")])
        punch(db, connector, user_id="3000").display_name = "Bilal"
        db.commit()
        [row] = listed(db, user, asked())
        assert (row["kind"], row["machine"]["serial"], row["user_id"]) == ("OTHER_MACHINE", SERIAL, "3000")
        assert codes([row]) == ["OLD_CNIC_IN_USE"]
        assert row["also_change_there"] is False and row["confirm"] is None
        assert refusal(
            lambda: begin(db, user, row, asked(), confirmed_same_person=True)
        ) == "OLD_CNIC_IN_USE"


@pytest.mark.parametrize(("names", "reasons"), [
    (["Hamid Khan", None], None), (["Hamid"], None), ([None, ""], None),
    (["Hamid Khan", "Kamran Azam"], ["NAME_DIFFERS"]),
])
def test_another_name_on_this_machines_saved_punches_has_to_be_confirmed(store, names, reasons):
    """Whoever had this user ID before: their punches stay under their CNIC on purpose."""
    with store() as db:
        connector, user, _job = moved_person(db)
        for name in names:
            punch(db, connector).display_name = name
        db.commit()
        [row] = listed(db, user)
        assert (row["kind"], row["released"], row["blocked"]) == ("THIS_MACHINE", 0, None)
        assert (row["confirm"] and row["confirm"]["reasons"]) == reasons
        if reasons:
            assert "Kamran Azam" in row["confirm"]["text"]
            assert refusal(lambda: begin(db, user, row)) == "CNIC_CHANGE_CONFIRM_REQUIRED"
        assert begin(db, user, row, confirmed_same_person=bool(reasons)).punch_sources is None
        assert [entry.after["confirmed"] for entry in confirmed(db)] == ([reasons] if reasons else [])


# --------------------------------------------------------------------------
# "Also change the CNIC there"
# --------------------------------------------------------------------------


@pytest.mark.parametrize(("in_hr", "code"), [
    (False, None), (True, "OLD_CNIC_IN_HR"), (None, "ORACLE_NOT_ASKED"),
])
def test_a_blocked_group_never_says_to_change_the_cnic_there(store, in_hr, code):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        snapshot(db, other, [person(A, "Hamid Khan")])  # He still has it there.
        db.commit()
        [row] = listed(db, user, asked(in_hr))
        assert codes([row]) == [code] and row["also_change_there"] is (code is None)


# --------------------------------------------------------------------------
# The people of a board that was removed from ADD
# --------------------------------------------------------------------------


@pytest.mark.parametrize("how", ["removed", "inactive"])
@pytest.mark.parametrize(("name", "reasons"), [("Bilal", ["NAME_DIFFERS"]), ("Hamid Khan", None)])
def test_a_person_of_a_removed_board_is_asked_about_and_blocks_nothing(store, how, name, reasons):
    with store() as db:
        _connector, user, _job = moved_person(db)
        old_board = place(db)
        snapshot(db, old_board, [person(A, name)])
        punch(db, old_board)
        db.commit()
        [before] = listed(db, user, asked())
        assert codes([before]) == ["OLD_CNIC_IN_USE" if reasons else None]
        assert before["also_change_there"] is not bool(reasons)
        old_board.active = False
        if how == "removed":
            old_board.removed_at = utc_now()
        db.commit()
        [row] = listed(db, user, asked())
        assert row["blocked"] is None and row["also_change_there"] is False
        assert (row["confirm"] and row["confirm"]["reasons"]) == reasons
        if reasons:
            assert "removed" in row["confirm"]["text"] and "Bilal" in row["confirm"]["text"]
            assert refusal(lambda: begin(db, user, row, asked())) == "CNIC_CHANGE_CONFIRM_REQUIRED"
        job = begin(db, user, row, asked(), confirmed_same_person=bool(reasons))
        assert job.punch_sources == [{"serial": OTHER_SERIAL, "user_id": "1034"}]


def test_a_person_of_a_board_in_use_blocks_also_beside_a_removed_one(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        old_board = place(db)
        snapshot(db, old_board, [person(A, "Hamid Khan")])
        punch(db, old_board)
        old_board.active, old_board.removed_at = False, utc_now()
        third = place(db, THIRD_SERIAL, "LF-ZONE-MTN-01", "e0:72:a1:00:00:71")
        snapshot(db, third, [person(A, "Bilal", "9", "3000")])
        db.commit()
        assert codes(listed(db, user, asked())) == ["OLD_CNIC_IN_USE"]


# --------------------------------------------------------------------------
# What was confirmed
# --------------------------------------------------------------------------


def test_a_tick_counts_only_for_the_reasons_and_names_that_were_shown(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other, user_id="77", when=JUNE)

        def start(row) -> str:
            return refusal(lambda: begin(db, user, row, asked(), confirmed_same_person=True))

        db.commit()
        [first] = listed(db, user, asked())
        assert first["confirm"]["reasons"] == ["OTHER_USER_ID"]
        punch(db, other, user_id="77").display_name = "Bilal"  # Old punches were read in meanwhile.
        db.commit()
        assert start(first) == "CNIC_CHANGE_TOKEN_INVALID"  # A new reason.
        assert refusal(lambda: begin(db, user, first, asked())) == "CNIC_CHANGE_CONFIRM_REQUIRED"
        [second] = listed(db, user, asked())
        assert second["confirm"]["reasons"] == ["NAME_DIFFERS", "OTHER_USER_ID"]
        assert "Bilal" not in second["group_token"]
        punch(db, other, user_id="77").display_name = "Tariq"
        db.commit()
        assert start(second) == "CNIC_CHANGE_TOKEN_INVALID"  # The same reasons, another name.
        [third] = listed(db, user, asked())
        punch(db, other, user_id="77")  # One more punch with this person's name changes nothing.
        db.commit()
        assert db.scalar(select(Job.id).where(Job.source == "MANUAL")) is None and not confirmed(db)
        # A token whose last part was exchanged is no token.
        expires, signature = third["group_token"].split(".")
        mixed = f"{expires}.{signature[:64]}{first['group_token'].split('.')[1][64:]}"
        assert start({"group_token": mixed}) == "CNIC_CHANGE_TOKEN_INVALID"
        job = begin(db, user, third, asked(), confirmed_same_person=True, idempotency_key="tick-0001")
        db.commit()
        assert job.status == "QUEUED"
        # The same request again is answered, whatever has changed by then.
        punch(db, other, user_id="77").display_name = "Nadeem"
        db.commit()
        again = begin(db, user, third, asked(), confirmed_same_person=True, idempotency_key="tick-0001")
        assert again.id == job.id
        [row] = confirmed(db)
        assert (row.target_id, row.after["confirmed"]) == (job.job_id, ["NAME_DIFFERS", "OTHER_USER_ID"])
        assert "Bilal" not in str(row.after) and A not in str(row.after) and cnic_lookup(A) not in str(row.after)


def test_nothing_is_written_as_confirmed_when_nothing_was_asked(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        punch(db, place(db))
        db.commit()
        [row] = listed(db, user, asked())
        assert row["confirm"] is None
        begin(db, user, row, asked(), confirmed_same_person=True)
        assert confirmed(db) == []


def test_the_token_of_a_typed_cnic_fits_the_request(api):
    connector, user, _job = moved_person(api.db)
    punch(api.db, place(api.db), user_id="77").display_name = "Bilal"
    api.db.commit()
    _own, row = look_up(api, connector, user, A).json()["rows"]
    assert len(row["group_token"]) <= 200  # CnicChangeManualRequest.group_token
    started = start_by_hand(api, connector, user, row["group_token"], confirmed_same_person=True)
    assert started.status_code == 200, started.text


# --------------------------------------------------------------------------
# Whoever has that user ID there today
# --------------------------------------------------------------------------


@pytest.mark.parametrize(("cnic", "asks"), [(C, True), (B, False), (A, False), (None, False)])
def test_somebody_with_a_third_cnic_under_that_user_id_is_named(store, cnic, asks):
    """Two people once had the same wrong CNIC: a punch left behind may be the other one's."""
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        snapshot(db, other, [person(cnic, "Hamid Khan")])
        db.commit()
        [row] = listed(db, user, asked())
        assert row["blocked"] is None
        assert (row["confirm"] and row["confirm"]["reasons"]) == (["OTHER_CNIC"] if asks else None)
        if asks:
            assert "Hamid Khan has user ID 1034 with another CNIC" in row["confirm"]["text"]
            assert "_" not in row["confirm"]["text"]
            assert refusal(lambda: begin(db, user, row, asked())) == "CNIC_CHANGE_CONFIRM_REQUIRED"
        assert begin(db, user, row, asked(), confirmed_same_person=asks).punch_sources
        assert [entry.after["confirmed"] for entry in confirmed(db)] == ([["OTHER_CNIC"]] if asks else [])


def test_a_third_cnic_counts_only_under_that_id_and_while_the_person_is_there(store):
    with store() as db:
        _connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        snapshot(db, other, [person(C, "Bilal", "9", "2000"), person(D, "Tariq", "7", "1034")])
        db.commit()
        [row] = listed(db, user, asked())
        assert "Tariq" in row["confirm"]["text"] and "Bilal" not in row["confirm"]["text"]
        user_of(db, other, "1034").lifecycle_state = "DELETED"
        db.commit()
        [row] = listed(db, user, asked())
        assert row["confirm"] is None


# --------------------------------------------------------------------------
# A board that may be on another machine
# --------------------------------------------------------------------------


def test_nothing_starts_while_the_board_may_be_on_another_machine(api):
    connector, user, _job = moved_person(api.db)
    zkt = connector.zkt_device
    zkt.identity_snapshot_serial = SERIAL
    zkt.serial = THIRD_SERIAL  # Moved, and the list of the people there has not arrived.
    punch(api.db, connector).display_name = "Bilal"
    punch(api.db, place(api.db))
    api.db.commit()
    rows = past(api, connector, user)
    assert {row["kind"] for row in rows} == {"THIS_MACHINE", "OTHER_MACHINE"}
    for number, row in enumerate(rows):
        answer = refused(
            start_by_hand(api, connector, user, row["group_token"], f"moved-{number}", confirmed_same_person=True),
            409, "CNIC_CHANGE_MACHINE_IN_DOUBT",
        )
        assert "which machine" in answer["message"]
    assert job_count(api.db) == 1
    # The board was seen there, its list has arrived, and the person is on it.
    zkt.identity_snapshot_serial, zkt.last_online_at = THIRD_SERIAL, utc_now()
    api.db.commit()
    [row] = [row for row in past(api, connector, user) if row["machine"]["serial"] == OTHER_SERIAL]
    assert start_by_hand(api, connector, user, row["group_token"], "settled").status_code == 200


def test_nothing_starts_after_a_board_was_set_up_again_until_it_is_seen(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        punch(db, connector)
        zkt = connector.zkt_device
        zkt.last_online_at = connector.last_onboarded_at - timedelta(days=1)
        db.commit()
        [row] = listed(db, user)
        assert refusal(lambda: begin(db, user, row)) == "CNIC_CHANGE_MACHINE_IN_DOUBT"
        zkt.last_online_at = connector.last_onboarded_at + timedelta(minutes=1)
        db.commit()
        assert begin(db, user, row).status == "QUEUED"


# --------------------------------------------------------------------------
# Many groups
# --------------------------------------------------------------------------


def test_the_machine_names_are_read_at_once(store):
    with store() as db:
        connector, user, _job = moved_person(db)
        boards = [connector, *(
            place(db, f"PGB12613000{number}", f"LF-ZONE-DIR-{number}", f"e0:72:a1:00:01:{number}")
            for number in range(10, 14)
        )]
        for board in boards:
            punch(db, board)
        db.commit()
        db.expunge_all()
        user = db.get(DeviceUser, user.id)
        said: list[str] = []

        def note(_conn, _cursor, statement, *_rest) -> None:
            said.append(statement)

        sa_event.listen(db.get_bind(), "before_cursor_execute", note)
        try:
            rows = listed(db, user, asked())
        finally:
            sa_event.remove(db.get_bind(), "before_cursor_execute", note)
        assert {row["machine"]["device_name"] for row in rows} == {
            "LF-ZONE-SWAT-01", *(f"LF-ZONE-DIR-{number}" for number in range(10, 14))
        }
        assert sum("FROM add_connectors" in statement for statement in said) == 1


# --------------------------------------------------------------------------
# Going back to the release before
# --------------------------------------------------------------------------


def downgrade(engine) -> None:
    spec = spec_from_file_location("cnic_leftovers_migration", MIGRATION)
    migration = module_from_spec(spec)
    spec.loader.exec_module(migration)
    with engine.connect() as connection:
        context = MigrationContext.configure(connection)
        with context.begin_transaction(_per_migration=True), Operations.context(context):
            migration.downgrade()
        if connection.in_transaction():  # Building an index apart from it leaves one open.
            connection.commit()


def check_downgrade(sessions) -> None:
    """The release before would take such a change as one about the person's own machine."""
    with sessions() as db:
        connector = make_connector(db)
        people = [person(B, "Hamid", str(uid), str(1000 + uid)) for uid in range(1, 8)]
        snapshot(db, connector, [(uid, user_id, name.split("-")[0]) for uid, user_id, name in people])
        far = [{"serial": OTHER_SERIAL, "user_id": "1034"}]
        jobs = {}
        for number, (status, sources) in enumerate((
            ("QUEUED", far), ("RUNNING", far), ("WAITING_ORACLE", far), ("PAUSED", far),
            ("COMPLETED", far), ("QUEUED", None), ("WAITING_ORACLE", None),
        ), start=1):
            user = user_of(db, connector, str(1000 + number))
            set_cnic(user, f"{int(B) + number:013d}")
            job = record(db, user, A, punch_sources=sources)
            job.status, job.lease_owner, job.wait_code = status, "a-worker", "ORDS_BUSY"
            jobs[job.id] = (status, sources)
        db.commit()
        engine = db.get_bind()
    downgrade(engine)
    downgrade(engine)  # A second run finds nothing to do.
    columns = {column["name"] for column in inspect(engine).get_columns("add_cnic_change_jobs")}
    assert not columns & {"punch_sources", "oracle_left_rows", "oracle_left_checked_at"}
    with engine.connect() as connection:
        after = {
            row.id: row for row in connection.execute(text(
                "SELECT id, status, lease_owner, next_attempt_at, wait_code FROM add_cnic_change_jobs"
            ))
        }
    assert len(after) == len(jobs)
    for job_id, (status, sources) in jobs.items():
        row = after[job_id]
        if sources and status in cc.WORKABLE:
            assert (row.status, row.lease_owner, row.next_attempt_at, row.wait_code) == ("PAUSED", None, None, None)
        else:
            assert (row.status, row.lease_owner, row.wait_code) == (status, "a-worker", "ORDS_BUSY")


def test_going_back_pauses_the_corrections_of_other_machines(store):
    check_downgrade(store)


def test_going_back_pauses_the_corrections_of_other_machines_on_postgresql(pg):
    check_downgrade(pg)


def test_the_new_rules_on_postgresql(pg):
    with pg() as db:
        connector, user, _job = moved_person(db)
        other = place(db)
        punch(db, other)
        snapshot(db, other, [person(D, "Tariq", "7", "1034")])
        gone = place(db, THIRD_SERIAL, "LF-ZONE-MTN-01", "e0:72:a1:00:00:71")
        snapshot(db, gone, [person(A, "Bilal", "9", "3000")])
        gone.active, gone.removed_at = False, utc_now()
        db.commit()
        corrected_again(db, user, (B, C))
        punch(db, connector, user_id="900", when=JUNE)
        db.commit()
        row, here = listed(db, user, asked())
        assert row["blocked"] is None and row["confirm"]["reasons"] == ["NAME_DIFFERS", "OTHER_CNIC"]
        assert (here["machine"]["serial"], here["user_id"]) == (SERIAL, "900")
        assert here["confirm"]["reasons"] == ["NAME_DIFFERS", "OTHER_USER_ID"]
        job = begin(db, user, row, asked(), confirmed_same_person=True)
        db.commit()
        assert job.status == "QUEUED" and confirmed(db)[0].after["confirmed"] == row["confirm"]["reasons"]
