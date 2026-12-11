"""The attendance list on PostgreSQL.

The cases of ``test_attendance_list.py`` run again on PostgreSQL (its own
planner, LIKE rules and row comparisons), then the parts only PostgreSQL has:
windows over thousands of held punches, the held-punch index path, and a
count cut off by the statement timeout.

Runs when ADD_SAFE_REPAIR_TEST_DATABASE_URL is set, or in CI on ADD_DATABASE_URL.
One schema per module; every test starts with empty tables.
"""

from __future__ import annotations

import os
from uuid import uuid4

import pytest
from cryptography.fernet import Fernet
from sqlalchemy import MetaData, create_engine, func, insert, select, text
from sqlalchemy.orm import Session

from test_attendance_list import (  # noqa: F401 - fixtures and the cases to run again
    JUNAID_CNIC,
    NOW,
    Ledger,
    directory,
    junaid,
    listed,
    read_all_pages,
    skipped,
    steady,
    test_a_check_again_moment_still_ahead_of_this_clock_does_not_apply_yet,
    test_a_cnic_search_leaves_out_punches_saved_with_another_cnic_under_a_reused_user_id,
    test_a_count_the_database_cannot_finish_in_time_is_unknown_not_an_error,
    test_a_name_saved_a_moment_ago_is_found_and_a_changed_one_after_the_reload,
    test_a_page_takes_the_same_number_of_queries_whatever_its_size,
    test_a_punch_nobody_can_name_has_no_person_name,
    test_a_scan_that_runs_out_of_budget_returns_what_it_has_and_continues,
    test_a_typed_cnic_finds_saved_held_and_captured_punches,
    test_bad_times_answer_422_and_after_reads_only_newer_rows,
    test_broad_searches_beyond_the_list_limits_still_match_exactly,
    test_cnic_not_linked_still_widens_the_status_choice,
    test_cnics_are_suggested_by_all_13_digits_or_by_their_last_digits,
    test_count_and_ids_agree_with_the_list_for_the_same_filters,
    test_count_and_ids_refuse_the_same_bad_filters_as_the_list,
    test_count_and_ids_stop_at_their_caps,
    test_devices_are_suggested_without_spares_removed_boards_and_backups,
    test_few_candidates_far_apart_are_reached_span_by_span,
    test_forced_sends_can_be_shown_alone_or_left_out,
    test_held_synced_is_only_for_punches_still_held,
    test_identity_filters_and_the_row_label_come_from_one_rule,
    test_name_search_finds_named_and_unnamed_punches_of_the_person,
    test_name_search_with_the_held_synced_filter_finds_both_held_punches,
    test_people_are_suggested_best_match_first_from_the_machine_lists,
    test_people_devices_punch_types_and_sources_take_several_values,
    test_punches_stopped_for_review_are_listed_until_oracle_confirms_them,
    test_rows_name_the_person_and_say_where_the_name_comes_from,
    test_rows_say_what_the_latest_automatic_attempt_decided,
    test_search_words_match_the_saved_name_or_the_machine_user_but_all_of_them_must,
    test_skip_groups_list_the_punches_still_held_by_their_latest_attempt,
    test_suggestions_are_bounded_and_need_a_signed_in_post,
    test_the_retry_window_and_its_floor_decide_which_attempts_count,
    test_user_id_matches_exactly_or_by_its_start_from_three_characters_and_uid_exactly,
    test_wildcard_characters_are_literal,
    test_windows_page_without_gaps_or_repeats,
)
from zk_add import attendance_list
from zk_add.db import Base
from zk_add.models import AttendanceEvent
from zk_add.security import hash_admin_password
from zk_add.settings import settings
from zk_add.web import app


def _postgres_url() -> str | None:
    url = os.environ.get("ADD_SAFE_REPAIR_TEST_DATABASE_URL")
    if not url and os.environ.get("CI"):
        url = os.environ.get("ADD_DATABASE_URL")
    return url if url and url.startswith("postgresql") else None


@pytest.fixture(scope="module")
def schema():
    """(database URL, schema name): a fresh schema with every table, dropped after the module."""
    url = _postgres_url()
    if url is None:
        pytest.skip("Set ADD_SAFE_REPAIR_TEST_DATABASE_URL for PostgreSQL qualification")
    name = "attendance_list_test_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{name}"'))
    engine = create_engine(url, connect_args={"options": f"-csearch_path={name}"})
    try:
        # PostgreSQL DDL marks cyclic foreign keys use_alter on the metadata it
        # creates; build a copy so later SQLite create_all calls keep them.
        metadata = MetaData()
        for table in Base.metadata.tables.values():
            table.to_metadata(metadata)
        metadata.create_all(engine)
        engine.dispose()
        yield url, name
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{name}" CASCADE'))
        admin.dispose()


@pytest.fixture()
def ledger(schema, monkeypatch):
    url, name = schema
    monkeypatch.setattr(settings, "pii_fernet_key", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "pii_lookup_key", "test-lookup-key-with-enough-entropy")
    monkeypatch.setattr(settings, "admin_username", "StateHealthAdmin")
    monkeypatch.setattr(settings, "admin_password_hash", hash_admin_password("correct-password"))
    monkeypatch.setattr(settings, "admin_cookie_secure", False)
    steady(monkeypatch)
    # An engine per test: what the list keeps in process memory is kept per engine.
    engine = create_engine(url, connect_args={
        "options": f"-csearch_path={name} -clock_timeout=5000 -cstatement_timeout=30000"})
    with engine.begin() as connection:
        tables = ", ".join(f'"{table.name}"' for table in Base.metadata.sorted_tables)
        connection.execute(text(f"TRUNCATE {tables} RESTART IDENTITY CASCADE"))
    try:
        with Session(engine) as session:
            yield Ledger(session)
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def many_punches(ledger, machine, user_id, count, *, people: int = 1) -> list[int]:
    """``count`` held punches in one statement; returns their IDs, oldest first.

    All of one user ID, or with ``people`` spread over that many user IDs
    starting at ``user_id``.
    """
    first = ledger.number + 1
    ledger.number += count
    ledger.db.execute(insert(AttendanceEvent), [
        {
            "event_uid": f"{number:064x}", "connector_id": machine.id, "zkt_device_id": machine.zkt_device.id,
            "device_serial": machine.zkt_device.serial, "user_id": str(int(user_id) + number % people),
            "device_event_time": NOW, "captured_at": NOW, "source": "FULL_HISTORY", "raw_event": {},
            "ords_status": "BLOCKED_IDENTITY",
        }
        for number in range(first, first + count)
    ])
    ledger.db.flush()
    return list(ledger.db.scalars(
        select(AttendanceEvent.id).where(AttendanceEvent.event_uid >= f"{first:064x}")
        .order_by(AttendanceEvent.id)
    ).all())


def test_lookups_cross_thousands_of_held_punches_in_windows(ledger):
    """A few synced punches under thousands nobody can link: found, in order, without a table scan per row."""
    machine = ledger.machine()
    ledger.user(machine, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    old_synced = many_punches(ledger, machine, "1203", 150)
    unlinked = many_punches(ledger, machine, "7001", 2_600)
    newest_synced = many_punches(ledger, machine, "1203", 3)
    client, _headers = ledger.client()
    expected = sorted(old_synced + newest_synced, reverse=True)

    first = client.get("/api/v1/attendance", params={"identity": "synced"}).json()
    assert [row["id"] for row in first["rows"]] == expected[:100]
    assert first["partial"] is False and first["next_cursor"] == expected[99]
    assert {row["identity_link"] for row in first["rows"]} == {"SYNCED"}
    ids, pages, partial = read_all_pages(client, [("identity", "synced")], limit=100)
    assert (ids, pages, partial) == (expected, 2, 0)
    assert listed(client, ("identity", "held_synced"), limit=500) == expected
    assert listed(client, ("identity", "not_linked"), limit=3) == sorted(unlinked, reverse=True)[:3]
    assert listed(client, ("ords_status", "CNIC_NOT_LINKED"), cursor=unlinked[1]) == [unlinked[0]]
    assert client.get("/api/v1/attendance/count", params={"identity": "synced"}).json() == {
        "count": 153, "capped": False}
    assert client.get("/api/v1/attendance/count", params={"identity": "held_synced"}).json() == {
        "count": 153, "capped": False}
    assert client.get("/api/v1/attendance/count", params={"identity": "not_linked"}).json() == {
        "count": 2_600, "capped": False}
    assert client.get("/api/v1/attendance/ids", params={"identity": "synced"}).json() == {
        "event_ids": expected, "truncated": False}
    assert client.get("/api/v1/attendance/ids", params={"unknown_synced_cnic": "true", "q": "junaid"}).json() == {
        "event_ids": expected, "truncated": False}


def test_a_page_stops_at_its_scan_budget_and_the_cursor_goes_on(ledger, monkeypatch):
    machine = ledger.machine()
    ledger.user(machine, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    old_synced = many_punches(ledger, machine, "1203", 5)
    unlinked = many_punches(ledger, machine, "7001", 3_000)
    client, _headers = ledger.client()
    monkeypatch.setattr(attendance_list, "PAGE_SCAN_BUDGET", 1_000)
    page = client.get("/api/v1/attendance", params={"identity": "synced"}).json()
    assert page["rows"] == [] and page["partial"] is True
    # 500 candidates, then the 500 the budget still allows.
    assert page["next_cursor"] == sorted(unlinked, reverse=True)[999]
    ids, pages, partial = read_all_pages(client, [("identity", "synced")], limit=100)
    assert ids == sorted(old_synced, reverse=True)
    assert (pages, partial) == (4, 3)


def test_held_synced_reaches_held_punches_through_the_held_punch_index(ledger):
    """The speed of "Held, CNIC on synced user" rests on this: its statement fits the held-punch index.

    The index covers BLOCKED_IDENTITY (and one quarantine status). A statement
    that names both held statuses at once cannot use it, and PostgreSQL then
    reads every punch of every machine user who has a CNIC.
    """
    machine = ledger.machine()
    ledger.user(machine, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    many_punches(ledger, machine, "7000", 3_000, people=600)
    held = many_punches(ledger, machine, "1203", 4)
    ledger.db.commit()
    ledger.db.execute(text("ANALYZE add_attendance_events"))
    ledger.db.execute(text("ANALYZE add_device_users"))
    plan = attendance_list.build(
        ledger.db, attendance_list.Filters(identity=("held_synced",)), place_connector_ids=None,
    )
    assert len(plan.branches) == 2 and not plan.exact
    statement = attendance_list._statement(plan, plan.branches[0], AttendanceEvent.id)
    assert sorted(ledger.db.scalars(statement).all()) == held
    sql = str(statement.compile(ledger.db.get_bind(), compile_kwargs={"literal_binds": True}))
    explained = "\n".join(row[0] for row in ledger.db.execute(text("EXPLAIN " + sql)).all())
    assert "ix_add_attendance_release_queue" in explained, explained
    assert "Seq Scan on add_attendance_events" not in explained, explained


def test_a_count_cut_off_by_the_statement_timeout_leaves_the_request_usable(ledger, monkeypatch):
    machine = ledger.machine()
    punch = ledger.punch(machine, "1203")
    client, _headers = ledger.client()
    real = attendance_list._statement
    monkeypatch.setattr(attendance_list, "COUNT_TIMEOUT_MS", 20)
    monkeypatch.setattr(
        attendance_list, "_statement",
        lambda plan, conditions, *columns: real(plan, [*conditions, func.pg_sleep(0.5).is_not(None)], *columns),
    )
    assert client.get("/api/v1/attendance/count").json() == {"count": None, "capped": True}
    # The same database session answers the next request: only the count's savepoint was lost.
    monkeypatch.setattr(attendance_list, "_statement", real)
    assert client.get("/api/v1/attendance/count").json() == {"count": 1, "capped": False}
    assert listed(client) == [punch]


def test_a_finished_count_hands_the_transaction_back_with_its_own_statement_timeout(ledger, monkeypatch):
    """The count's short timeout is for the count: what the request does after it keeps its own limit."""
    monkeypatch.setattr(attendance_list, "COUNT_TIMEOUT_MS", 1_500)
    machine = ledger.machine()
    ledger.punch(machine, "1203")
    ledger.db.commit()
    ledger.db.execute(text("SET LOCAL statement_timeout = '25s'"))
    plan = attendance_list.build(ledger.db, attendance_list.Filters(), place_connector_ids=None)
    assert attendance_list.count(ledger.db, plan) == (1, False)
    assert ledger.db.scalar(text("SHOW statement_timeout")) == "25s"
    ledger.db.rollback()
    assert ledger.db.scalar(text("SHOW statement_timeout")) == "30s"
    assert attendance_list.count(ledger.db, plan) == (1, False)
    assert ledger.db.scalar(text("SHOW statement_timeout")) == "30s"
