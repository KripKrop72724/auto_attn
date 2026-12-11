"""The attendance list, its count, its "select all" IDs and its search suggestions.

Through the HTTP routes on SQLite. Every name and CNIC here is invented.
The same ``Ledger`` helper builds the PostgreSQL cases in
``test_attendance_list_postgres.py``.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event as sqlalchemy_event
from sqlalchemy.exc import OperationalError

from test_add_backend import db as db  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_list
from zk_add import attendance_unknown_auto_release as releaser
from zk_add.attendance_recovery import _digest
from zk_add.crypto import cnic_lookup, encrypt_cnic, encrypt_json, encrypt_text, format_cnic
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Job,
    Connector,
    DeviceUser,
    UnknownIdentityAutoRelease as State,
    ZKTDevice,
)
from zk_add.security import ADMIN_COOKIE, create_admin_session
from zk_add.settings import settings
from zk_add.web import app, get_db

JUNAID_CNIC = "9110100000017"
HAMNA_CNIC = "9110100000025"
OTHER_CNIC = "9110100000033"
NOW = datetime(2026, 12, 11, 6, 0, tzinfo=timezone.utc)


class Ledger:
    """Builds machines, machine users, punches and automatic-release attempts for one test."""

    def __init__(self, session):
        self.db = session
        self.number = 0

    def machine(self, name="ZONE-DEMO-01", **fields) -> Connector:
        self.number += 1
        connector = Connector(
            connector_id=str(uuid4()), hardware_id=f"aa:bb:cc:dd:00:{self.number:02x}", zone_id=name,
            zone_name=fields.pop("zone_name", name), device_id="1", display_name=name, **fields,
        )
        self.db.add(connector)
        self.db.flush()
        self.db.add(ZKTDevice(connector_id=connector.id, serial=f"SERIAL{self.number:04d}"))
        self.db.flush()
        return connector

    def user(self, machine, user_id, name, *, cnic=None, **fields) -> DeviceUser:
        self.number += 1
        user = DeviceUser(
            zkt_device_id=machine.zkt_device.id, uid=fields.pop("uid", str(self.number)), user_id=user_id,
            display_name=name, present=fields.pop("present", True),
            cnic_encrypted=encrypt_cnic(cnic), cnic_lookup_hash=cnic_lookup(cnic),
            cnic_last4=cnic[-4:] if cnic else None, **fields,
        )
        self.db.add(user)
        self.db.flush()
        return user

    def punch(self, machine, user_id, *, name=None, cnic=None, status="BLOCKED_IDENTITY", captured_cnic=None,
              at=None, **fields) -> int:
        """One punch; a status starting with ACK is confirmed by Oracle."""
        self.number += 1
        when = at or NOW - timedelta(days=30) + timedelta(minutes=self.number)
        event = AttendanceEvent(
            event_uid=f"{self.number:064x}", connector_id=machine.id, zkt_device_id=machine.zkt_device.id,
            device_serial=machine.zkt_device.serial, uid=fields.pop("uid", None), user_id=user_id,
            display_name=name, cnic_encrypted=encrypt_cnic(cnic), cnic_lookup_hash=cnic_lookup(cnic),
            cnic_last4=cnic[-4:] if cnic else None, captured_cnic_lookup_hash=cnic_lookup(captured_cnic),
            device_event_time=when, captured_at=when, source=fields.pop("source", "LIVE"),
            punch=fields.pop("punch", "0"), clock_quality=fields.pop("clock_quality", "OK"), raw_event={},
            ords_status=status, oracle_confirmed_at=when if status.startswith("ACK") else None, **fields,
        )
        self.db.add(event)
        self.db.flush()
        return event.id

    def attempt(self, outcomes: dict, *, at=None, actor=releaser.AUTO_ACTOR) -> Job:
        """One Direct ORDS run: ``outcomes`` maps a punch ID to (item status, code)."""
        self.number += 1
        when = at or NOW - timedelta(hours=1)
        job = Job(
            action=direct.ACTION, actor=actor, reason="test", status="COMPLETED_WITH_REVIEW",
            idempotency_key=f"list-attempt-{self.number}",  # gitleaks:allow -- test idempotency key, not a secret
            scope={"approval": {"at": when.isoformat()}}, candidate_digest="d" * 64, created_at=when,
        )
        self.db.add(job)
        self.db.flush()
        for event_id, (status, code) in outcomes.items():
            self.db.add(Item(
                job_id=job.id, source_kind="ATTENDANCE_EVENT", source_ref=str(event_id),
                attendance_event_id=event_id, expected_state_digest="e" * 64, lane="DIRECT_ORDS",
                status=status, error_code=code, result={},
            ))
        self.db.flush()
        return job

    def forced(self, event_id, *, name, cnic) -> None:
        """An administrator's approved identity for a punch that had none saved."""
        job = self.attempt({event_id: ("CONFIRMED", None)}, actor="StateHealthAdmin")
        item = self.db.query(Item).filter(Item.job_id == job.id).one()
        payload = {"cnic": cnic, "employee_name": name}
        self.db.add(AttendanceForceReleaseDecision(
            item_id=item.id, attendance_event_id=event_id, job_id=job.id, actor="StateHealthAdmin",
            reason_encrypted=encrypt_text("HR confirmed"), proof={"policy": "manual-direct-ords-v1"},
            prior_state_encrypted=encrypt_text("{}"), payload_encrypted=encrypt_json(payload),
            payload_digest=_digest(payload), operation_id=str(uuid4()),
        ))
        self.db.flush()

    def client(self):
        raw_session, admin = create_admin_session(
            self.db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest",
        )
        self.db.commit()
        app.dependency_overrides[get_db] = lambda: self.db
        client = TestClient(app)
        client.cookies.set(ADMIN_COOKIE, raw_session)
        return client, {"X-CSRF-Token": admin.csrf_token}


def listed(client, *params, **named) -> list[int]:
    """IDs the list returns for the filters, newest first."""
    response = client.get("/api/v1/attendance", params=[*params, *named.items()])
    assert response.status_code == 200, response.text
    return [row["id"] for row in response.json()["rows"]]


def steady(monkeypatch) -> None:
    """A fixed "now" and no time limit on scans, so no test depends on how fast the machine is."""
    monkeypatch.setattr(attendance_list, "utc_now", lambda: NOW)
    monkeypatch.setattr(attendance_list, "PAGE_SCAN_SECONDS", 3600.0)
    monkeypatch.setattr(attendance_list, "IDS_SCAN_SECONDS", 3600.0)
    monkeypatch.setattr(attendance_list, "COUNT_TIMEOUT_MS", 30_000)


@pytest.fixture()
def ledger(db, monkeypatch):  # noqa: F811 - the fixture
    steady(monkeypatch)
    return Ledger(db)


@pytest.fixture()
def junaid(ledger):
    """The owner's case: held punches of one person whose CNIC was added to the machine later.

    Returns (client, punches by kind, machine). The saved name of the named
    punch carries a cut-off CNIC, as the machine's 24-character name field left it.
    """
    machine = ledger.machine()
    ledger.user(machine, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    ledger.user(machine, "1204", "Hamna Tariq")
    punches = {
        "named": ledger.punch(machine, "1203", name="Rafay Junaid-911010000001"),
        "unnamed": ledger.punch(machine, "1203"),
        "delivered": ledger.punch(machine, "1203", name="Rafay Junaid", cnic=JUNAID_CNIC, status="ACKED"),
        "no_cnic_user": ledger.punch(machine, "1204", name="Hamna Tariq"),
        "no_user": ledger.punch(machine, "7001"),
    }
    client, _headers = ledger.client()
    return client, punches, machine


# Search -------------------------------------------------------------------------


@pytest.mark.parametrize("query", ["Rafay Junaid", "junaid rafay", "  JUNAID   raf ", "rafay"])
def test_name_search_finds_named_and_unnamed_punches_of_the_person(junaid, query):
    client, punches, _machine = junaid
    assert set(listed(client, q=query)) == {punches["named"], punches["unnamed"], punches["delivered"]}


@pytest.mark.parametrize("held_filter", [("identity", "held_synced"), ("unknown_synced_cnic", "true")])
@pytest.mark.parametrize("query", ["Rafay Junaid", "junaid rafay"])
def test_name_search_with_the_held_synced_filter_finds_both_held_punches(junaid, held_filter, query):
    """This exact combination returned nothing before: the filter wanted no saved name, the search wanted one."""
    client, punches, _machine = junaid
    assert listed(client, held_filter, q=query) == [punches["unnamed"], punches["named"]]
    assert listed(client, held_filter) == [punches["unnamed"], punches["named"]]


@pytest.mark.parametrize("typed", [JUNAID_CNIC, "91101-0000001-7", "91101 0000001 7"])
def test_a_typed_cnic_finds_saved_held_and_captured_punches(junaid, ledger, typed):
    client, punches, machine = junaid
    # Captured from the machine at punch time, nothing saved, user ID no longer on the machine.
    captured = ledger.punch(machine, "8100", captured_cnic=JUNAID_CNIC)
    someone_else = ledger.punch(machine, "8101", name="Rafay Junaid", cnic=OTHER_CNIC, status="ACKED")
    ledger.db.commit()
    expected = {punches["named"], punches["unnamed"], punches["delivered"], captured}
    assert set(listed(client, q=typed)) == expected
    assert set(listed(client, cnic=typed)) == expected
    assert someone_else not in expected
    assert listed(client, ("identity", "held_synced"), q=typed) == [punches["unnamed"], punches["named"]]
    assert listed(client, ("identity", "held_synced"), cnic=typed) == [punches["unnamed"], punches["named"]]


def test_a_cnic_search_leaves_out_punches_saved_with_another_cnic_under_a_reused_user_id(junaid, ledger):
    """Today's machine user speaks for a punch only when no CNIC was saved with it.

    User ID 1203 belonged to someone else before: their punches carry their
    own CNIC and are theirs, whoever holds the user ID today.
    """
    client, punches, machine = junaid
    earlier_holder = ledger.punch(machine, "1203", name="Hamid Qazi", cnic=OTHER_CNIC, status="ACKED")
    earlier_held = ledger.punch(machine, "1203", name="Hamid Qazi", cnic=OTHER_CNIC, status="QUARANTINED_IDENTITY_REUSE")
    ledger.db.commit()
    junaid_punches = {punches["named"], punches["unnamed"], punches["delivered"]}
    for params in ({"cnic": JUNAID_CNIC}, {"q": "91101-0000001-7"}):
        assert set(listed(client, **params)) == junaid_punches
        assert client.get("/api/v1/attendance/count", params=params).json() == {"count": 3, "capped": False}
        assert earlier_held not in client.get("/api/v1/attendance/ids", params=params).json()["event_ids"]
    assert listed(client, cnic=OTHER_CNIC) == [earlier_held, earlier_holder]
    rows = {row["id"]: row for row in client.get("/api/v1/attendance").json()["rows"]}
    assert rows[earlier_holder]["identity_link"] == "SAVED"


def test_search_words_match_the_saved_name_or_the_machine_user_but_all_of_them_must(junaid, ledger):
    client, punches, machine = junaid
    # A named punch whose user ID is no longer on the machine is found by its saved name only.
    gone = ledger.punch(machine, "9001", name="Zubair Lashari")
    ledger.db.commit()
    assert listed(client, q="lashari zubair") == [gone]
    assert listed(client, q="zubair junaid") == []
    assert listed(client, q="rafay lashari") == []
    # The digits the machine cut off are part of the saved name.
    assert listed(client, q="junaid 911010000001") == [punches["named"]]
    assert listed(client, q="nobody-by-this-name") == []
    assert listed(client, q="junaid " * 12) == listed(client, q="junaid")
    too_many = client.get("/api/v1/attendance", params={"q": "junaid " * 13})
    assert (too_many.status_code, too_many.json()["detail"]) == (422, "Search with 12 words or fewer.")


def test_wildcard_characters_are_literal(junaid, ledger):
    client, _punches, machine = junaid
    percent = ledger.punch(machine, "9002", name="100% Sure_Name")
    ledger.db.commit()
    assert listed(client, q="%") == [percent]
    assert listed(client, q="_") == [percent]
    assert listed(client, q="sure_n") == [percent]
    assert listed(client, q="sure%n") == []
    assert listed(client, q="\\") == []


def test_user_id_matches_exactly_or_by_its_start_from_three_characters_and_uid_exactly(junaid, ledger):
    client, punches, machine = junaid
    other = ledger.punch(machine, "12039", name="Saleha Mirza", uid="77")
    short = ledger.punch(machine, "12", name="Kashan Awan", uid="5")
    ledger.db.commit()
    person = {punches["named"], punches["unnamed"], punches["delivered"]}
    assert set(listed(client, q="1203")) == person | {other}
    assert set(listed(client, q="120")) == person | {other, punches["no_cnic_user"]}
    # Two characters are too few for a start match: only the exact user ID.
    assert listed(client, q="12") == [short]
    assert listed(client, q="77") == [other]
    assert listed(client, q="mirza 12039") == [other]
    assert listed(client, q="mirza 1203") == [other]
    assert listed(client, q="mirza 77") == [other]
    assert listed(client, q="mirza 5") == []
    # A punch with no machine user is found by its own user ID.
    assert listed(client, q="7001") == [punches["no_user"]]


def test_a_name_saved_a_moment_ago_is_found_and_a_changed_one_after_the_reload(junaid, ledger, monkeypatch):
    client, _punches, machine = junaid
    assert listed(client, q="gardezi") == []
    fresh = ledger.punch(machine, "9003", name="Bushra Gardezi")
    ledger.db.commit()
    assert listed(client, q="gardezi") == [fresh]
    # A name changed on an old punch is read at the next full reload of saved names.
    ledger.db.get(AttendanceEvent, fresh).display_name = "Bushra Hamdani"
    ledger.db.commit()
    monkeypatch.setattr(attendance_list, "SAVED_TEXT_REFRESH_SECONDS", 0)
    assert listed(client, q="hamdani") == [fresh]
    assert listed(client, q="gardezi") == []


def test_broad_searches_beyond_the_list_limits_still_match_exactly(junaid, monkeypatch):
    client, punches, _machine = junaid
    monkeypatch.setattr(attendance_list, "NAME_LIST_CAP", 0)
    monkeypatch.setattr(attendance_list, "USER_ID_LIST_CAP", 0)
    monkeypatch.setattr(attendance_list, "PAIR_LIST_CAP", 0)
    person = {punches["named"], punches["unnamed"], punches["delivered"]}
    assert set(listed(client, q="junaid rafay")) == person
    assert set(listed(client, q="1203")) == person
    assert set(listed(client, q="120")) == person | {punches["no_cnic_user"]}
    assert set(listed(client, cnic=JUNAID_CNIC)) == person
    assert listed(client, q="rafay%") == []


# Filters ------------------------------------------------------------------------


def test_identity_filters_and_the_row_label_come_from_one_rule(junaid):
    client, punches, _machine = junaid
    rows = {row["id"]: row for row in client.get("/api/v1/attendance").json()["rows"]}
    assert {key: rows[punch]["identity_link"] for key, punch in punches.items()} == {
        "named": "SYNCED", "unnamed": "SYNCED", "delivered": "SAVED",
        "no_cnic_user": "NOT_LINKED", "no_user": "NOT_LINKED",
    }
    for kind, label in (("saved", "SAVED"), ("synced", "SYNCED"), ("not_linked", "NOT_LINKED")):
        assert set(listed(client, ("identity", kind))) == {
            punch for punch, row in rows.items() if row["identity_link"] == label
        }
    assert all(rows[punch]["cnic_not_linked"] == (rows[punch]["identity_link"] == "NOT_LINKED") for punch in rows)
    assert set(listed(client, ("identity", "named"))) == {
        punches["named"], punches["delivered"], punches["no_cnic_user"]}
    assert set(listed(client, ("identity", "unnamed"))) == {punches["unnamed"], punches["no_user"]}
    # Values of one parameter are OR-ed; different parameters are AND-ed.
    assert set(listed(client, ("identity", "saved"), ("identity", "not_linked"))) == {
        punches["delivered"], punches["no_cnic_user"], punches["no_user"]}
    assert set(listed(client, ("identity", "synced"), ("identity", "not_linked"))) == set(rows) - {
        punches["delivered"]}
    assert set(listed(client, ("identity", "held_synced"), ("identity", "unnamed"))) == {
        punches["named"], punches["unnamed"], punches["no_user"]}
    assert listed(client, ("identity", "synced"), ("identity", "named"), ords_status="ACKED") == [
        punches["delivered"]]
    assert listed(client, ("identity", "unnamed"), unknown_synced_cnic="true") == [punches["unnamed"]]
    # Contradictions are empty, never an error.
    assert listed(client, ("identity", "saved"), unknown_synced_cnic="true") == []
    assert listed(client, ("identity", "not_linked"), cnic_present="true") == []
    assert client.get("/api/v1/attendance", params={"identity": "everyone"}).status_code == 422


def test_held_synced_is_only_for_punches_still_held(junaid, ledger):
    client, punches, machine = junaid
    released = ledger.punch(machine, "1203", status="ACKED")
    quarantined = ledger.punch(machine, "1203", status="QUARANTINED_IDENTITY_REUSE")
    ledger.db.commit()
    assert set(listed(client, ("identity", "synced"))) == {
        punches["named"], punches["unnamed"], released, quarantined}
    assert set(listed(client, ("identity", "held_synced"))) == {punches["named"], punches["unnamed"]}


def test_cnic_not_linked_still_widens_the_status_choice(junaid):
    client, punches, _machine = junaid
    assert set(listed(client, ords_status="CNIC_NOT_LINKED")) == {punches["no_cnic_user"], punches["no_user"]}
    assert set(listed(client, ("ords_status", "CNIC_NOT_LINKED"), ("ords_status", "ACKED"))) == {
        punches["no_cnic_user"], punches["no_user"], punches["delivered"]}


def test_people_devices_punch_types_and_sources_take_several_values(ledger):
    first, second = ledger.machine("ZONE-DEMO-01"), ledger.machine("LF-ZONE-DEMO-02")
    a_in = ledger.punch(first, "10", name="Aamir Baig", punch="0", source="LIVE", status="ACKED")
    a_out = ledger.punch(first, "10", name="Aamir Baig", punch="1", source="FULL_HISTORY", status="ACKED")
    same_id_elsewhere = ledger.punch(second, "10", name="Nadia Rizvi", punch="0", source="LIVE_POLL")
    b_in = ledger.punch(second, "11", name="Sobia Zaidi", punch="255", source="RECONCILE_15M")
    client, _headers = ledger.client()

    def person(machine, user_id):
        return ("person", f"{machine.connector_id}:{user_id}")

    assert listed(client, person(first, "10")) == [a_out, a_in]
    assert listed(client, person(first, "10"), person(second, "11")) == [b_in, a_out, a_in]
    assert listed(client, person(second, "10"), person(second, "11")) == [b_in, same_id_elsewhere]
    assert listed(client, person(second, "10")) == [same_id_elsewhere]
    assert listed(client, person(first, "10"), ("device_id", second.connector_id)) == []
    # One unknown machine among several is skipped; alone it is an error, as for devices.
    assert listed(client, person(first, "10"), ("person", "gone-machine:10")) == [a_out, a_in]
    assert client.get("/api/v1/attendance", params={"person": "gone-machine:10"}).status_code == 404
    assert client.get("/api/v1/attendance", params={"person": "no-separator"}).status_code == 422
    assert listed(client, ("device_id", first.connector_id), ("device_id", second.connector_id)) == [
        b_in, same_id_elsewhere, a_out, a_in]
    assert listed(client, ("device_id", "gone-machine"), ("device_id", second.connector_id)) == [
        b_in, same_id_elsewhere]
    assert listed(client, ("device_id", "gone-machine"), ("device_id", "also-gone")) == []
    assert client.get("/api/v1/attendance", params={"device_id": "gone-machine"}).status_code == 404

    assert listed(client, punch="1") == [a_out]
    assert listed(client, ("punch", "1"), ("punch", "255")) == [b_in, a_out]
    assert listed(client, source="LIVE") == [a_in]
    assert listed(client, ("source", "LIVE"), ("source", "LIVE_POLL")) == [same_id_elsewhere, a_in]
    assert listed(client, ("source", "LIVE"), ("punch", "1")) == []
    assert listed(client, division="life") == [b_in, same_id_elsewhere]


def test_forced_sends_can_be_shown_alone_or_left_out(junaid, ledger):
    client, punches, _machine = junaid
    ledger.forced(punches["unnamed"], name="Rafay Junaid", cnic=JUNAID_CNIC)
    ledger.db.commit()
    everything = set(punches.values())
    assert listed(client, manual="only") == [punches["unnamed"]]
    assert listed(client, forced="true") == [punches["unnamed"]]
    assert set(listed(client, manual="exclude")) == everything - {punches["unnamed"]}
    assert set(listed(client, forced="false")) == everything
    assert listed(client, manual="exclude", forced="true") == []
    assert client.get("/api/v1/attendance", params={"manual": "sometimes"}).status_code == 422


def test_bad_times_answer_422_and_after_reads_only_newer_rows(junaid):
    client, punches, _machine = junaid
    for name in ("from_time", "to_time"):
        response = client.get("/api/v1/attendance", params={name: "yesterday"})
        assert response.status_code == 422
        assert response.json()["detail"] == "Choose a valid date range."
    ordered = sorted(punches.values())
    assert listed(client, after=ordered[2]) == [ordered[4], ordered[3]]
    assert listed(client, after=ordered[-1]) == []
    assert listed(client, after=ordered[0], cursor=ordered[3]) == [ordered[2], ordered[1]]
    page = client.get("/api/v1/attendance", params={"after": ordered[0], "limit": 2}).json()
    assert [row["id"] for row in page["rows"]] == [ordered[4], ordered[3]]
    assert page["next_cursor"] == ordered[3] and page["partial"] is False
    # A live refresh does not repeat the phone-message summary.
    assert page["checkin_notifications"] is None
    assert client.get("/api/v1/attendance").json()["checkin_notifications"] is not None


# Why held: the automatic releaser's results ----------------------------------------


@pytest.fixture()
def skipped(ledger):
    """Held punches of one person, each with a different history of automatic attempts."""
    machine = ledger.machine()
    ledger.user(machine, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    punches = {key: ledger.punch(machine, "1203") for key in (
        "choice", "conflict", "missing", "waiting", "clock", "technical", "new_code", "no_code",
        "superseded", "old_skip", "retried", "review", "in_flight", "never_tried",
    )}
    punches["released"] = ledger.punch(machine, "1203", status="ACKED")
    ledger.attempt({
        punches["old_skip"]: ("SKIPPED", "CNIC_CONFLICT"),
        punches["retried"]: ("SKIPPED", "SOURCE_CHANGED"),
        punches["review"]: ("NEEDS_REVIEW", "ORACLE_REJECTED"),
    }, at=NOW - timedelta(hours=30))
    ledger.attempt({
        punches["choice"]: ("SKIPPED", "CNIC_CHOICE_REQUIRED"),
        punches["conflict"]: ("SKIPPED", "CNIC_CONFLICT"),
        punches["missing"]: ("SKIPPED", "CNIC_MISSING"),
        punches["waiting"]: ("SKIPPED", "SOURCE_CHANGED"),
        punches["clock"]: ("SKIPPED", "CLOCK_INVALID"),
        punches["technical"]: ("SKIPPED", "PREVIOUS_POST_UNCERTAIN"),
        punches["new_code"]: ("SKIPPED", "A_CODE_NOBODY_GROUPED"),
        punches["no_code"]: ("SKIPPED", None),
        punches["superseded"]: ("SKIPPED", "SUPERSEDED"),
        punches["retried"]: ("SKIPPED", "SOURCE_CHANGED"),
        punches["in_flight"]: ("SKIPPED", "CNIC_CHOICE_REQUIRED"),
        punches["released"]: ("SKIPPED", "CNIC_CHOICE_REQUIRED"),
    }, at=NOW - timedelta(hours=3))
    # A later attempt of the same pass replaces the earlier result.
    ledger.attempt({
        punches["retried"]: ("SKIPPED", "CNIC_CHOICE_REQUIRED"),
        punches["in_flight"]: ("READY", None),
    }, at=NOW - timedelta(hours=1))
    # An administrator's own run is not the automatic releaser's.
    ledger.attempt({punches["never_tried"]: ("SKIPPED", "CNIC_CONFLICT")}, actor="StateHealthAdmin")
    client, _headers = ledger.client()
    return client, punches


def test_skip_groups_list_the_punches_still_held_by_their_latest_attempt(skipped):
    client, punches = skipped

    def group(*values):
        return {key for key, punch in punches.items()
                if punch in listed(client, *[("auto_release_skip", value) for value in values])}

    assert group("decide") == {"choice", "retried"}
    assert group("hr") == {"conflict"}
    assert group("fix") == {"missing"}
    assert group("wait") == {"waiting"}
    assert group("never") == {"clock"}
    assert group("tech") == {"technical", "new_code", "no_code"}
    # Group keys are lower case; anything else is an exact code.
    assert group("DECIDE") == set()
    assert group("CNIC_CONFLICT") == {"conflict"}
    assert group("SUPERSEDED") == {"superseded"}
    assert group("hr", "never", "SOURCE_CHANGED") == {"conflict", "clock", "waiting"}
    # "any" leaves out what was already handled another way.
    assert group("any") == {
        "choice", "retried", "conflict", "missing", "waiting", "clock", "technical", "new_code", "no_code"}
    assert group("any", "SUPERSEDED") == group("any") | {"superseded"}
    assert client.get("/api/v1/attendance", params={"auto_release_skip": "not a code"}).status_code == 422
    # The panel lists a skip recorded without a code as "UNKNOWN"; its button must show those punches.
    assert group("UNKNOWN") == {"no_code"}
    assert listed(client, ("auto_release_skip", "hr"), ("identity", "held_synced")) == [punches["conflict"]]
    assert listed(client, ("auto_release_skip", "hr"), ("identity", "saved")) == []


def test_punches_stopped_for_review_are_listed_until_oracle_confirms_them(skipped, ledger):
    client, punches = skipped
    assert listed(client, auto_release_review="true") == [punches["review"]]
    assert listed(client, ("auto_release_skip", "any"), auto_release_review="true") == []
    # An administrator then sends it by hand and Oracle confirms it.
    ledger.forced(punches["review"], name="Rafay Junaid", cnic=JUNAID_CNIC)
    event = ledger.db.get(AttendanceEvent, punches["review"])
    event.ords_status, event.oracle_confirmed_at = "ACKED", NOW
    ledger.db.commit()
    assert listed(client, auto_release_review="true") == []


def test_rows_say_what_the_latest_automatic_attempt_decided(skipped):
    client, punches = skipped
    rows = {row["id"]: row["auto_release"] for row in client.get("/api/v1/attendance").json()["rows"]}
    shown = {key: rows[punch] and (rows[punch]["status"], rows[punch]["code"], rows[punch]["group"])
             for key, punch in punches.items()}
    assert shown == {
        "choice": ("SKIPPED", "CNIC_CHOICE_REQUIRED", "DECIDE"),
        "conflict": ("SKIPPED", "CNIC_CONFLICT", "HR"),
        "missing": ("SKIPPED", "CNIC_MISSING", "FIX"),
        "waiting": ("SKIPPED", "SOURCE_CHANGED", "WAIT"),
        "clock": ("SKIPPED", "CLOCK_INVALID", "NEVER"),
        "technical": ("SKIPPED", "PREVIOUS_POST_UNCERTAIN", "TECH"),
        "new_code": ("SKIPPED", "A_CODE_NOBODY_GROUPED", "TECH"),
        "no_code": ("SKIPPED", None, "TECH"),
        "superseded": ("SKIPPED", "SUPERSEDED", "DONE"),
        "old_skip": None,
        "retried": ("SKIPPED", "CNIC_CHOICE_REQUIRED", "DECIDE"),
        "review": ("NEEDS_REVIEW", "ORACLE_REJECTED", "TECH"),
        "in_flight": None,
        "never_tried": None,
        "released": None,
    }
    at = datetime.fromisoformat(rows[punches["choice"]]["at"].replace("Z", "+00:00"))
    assert (at if at.tzinfo else at.replace(tzinfo=timezone.utc)) == NOW - timedelta(hours=3)


def test_the_retry_window_and_its_floor_decide_which_attempts_count(skipped, ledger, monkeypatch):
    client, punches = skipped
    monkeypatch.setattr(settings, "unknown_identity_auto_release_retry_hours", 48)
    assert punches["old_skip"] in listed(client, auto_release_skip="hr")
    monkeypatch.setattr(settings, "unknown_identity_auto_release_retry_hours", 2)
    assert listed(client, auto_release_skip="any") == [punches["retried"]]
    # "Check skipped punches again now" moves the floor: earlier attempts no longer count.
    monkeypatch.setattr(settings, "unknown_identity_auto_release_retry_hours", 48)
    state = State(id=1, enabled=True, stats={})
    ledger.db.add(state)
    ledger.db.commit()
    floor = NOW - timedelta(minutes=90)
    if "retry_from" in State.__table__.columns:
        state.retry_from = floor
        ledger.db.commit()
    else:
        # The column arrives with the releaser's own change; until then the list reads it if present.
        monkeypatch.setattr(State, "retry_from", floor, raising=False)
    assert listed(client, auto_release_skip="any") == [punches["retried"]]
    row = next(row for row in client.get("/api/v1/attendance").json()["rows"] if row["id"] == punches["choice"])
    assert row["auto_release"] is None


def test_a_check_again_moment_still_ahead_of_this_clock_does_not_apply_yet(skipped, ledger, monkeypatch):
    """The database clock sets ``retry_from`` at a deploy and may run ahead: the releaser waits for it, so does the list.

    Otherwise the panel counts the skipped punches while the list behind its
    buttons shows none of them.
    """
    client, punches = skipped
    before = set(listed(client, auto_release_skip="any"))
    assert punches["choice"] in before
    state = State(id=1, enabled=True, stats={})
    ledger.db.add(state)
    ledger.db.commit()
    ahead = NOW + timedelta(minutes=2)
    if "retry_from" in State.__table__.columns:
        state.retry_from = ahead
        ledger.db.commit()
    else:
        monkeypatch.setattr(State, "retry_from", ahead, raising=False)
    assert set(listed(client, auto_release_skip="any")) == before
    row = next(row for row in client.get("/api/v1/attendance").json()["rows"] if row["id"] == punches["choice"])
    assert row["auto_release"]["code"] == "CNIC_CHOICE_REQUIRED"
    assert attendance_list.retry_cutoff(ledger.db, NOW) == NOW - timedelta(
        hours=settings.unknown_identity_auto_release_retry_hours)
    # Once this clock reaches it, it applies.
    assert attendance_list.retry_cutoff(ledger.db, ahead + timedelta(seconds=1)) == ahead


# Row additions -------------------------------------------------------------------


def test_rows_name_the_person_and_say_where_the_name_comes_from(junaid, ledger):
    client, punches, _machine = junaid
    ledger.forced(punches["no_user"], name="Tahira Naqvi", cnic=OTHER_CNIC)
    ledger.db.commit()
    rows = {row["id"]: row for row in client.get("/api/v1/attendance").json()["rows"]}
    assert {key: (rows[punch]["person_name"], rows[punch]["person_name_source"])
            for key, punch in punches.items()} == {
        "named": ("Rafay Junaid-911010000001", "PUNCH"),
        "unnamed": ("Rafay Junaid", "MACHINE_USER"),
        "delivered": ("Rafay Junaid", "PUNCH"),
        "no_cnic_user": ("Hamna Tariq", "PUNCH"),
        "no_user": ("Tahira Naqvi", "APPROVAL"),
    }
    assert rows[punches["unnamed"]]["display_name"] is None
    assert rows[punches["unnamed"]]["direct_ords_identity"]["current_cnic"] == format_cnic(JUNAID_CNIC)


def test_a_punch_nobody_can_name_has_no_person_name(ledger):
    machine = ledger.machine()
    ledger.user(machine, "40", "Removed Person", lifecycle_state="DELETED", present=False)
    punch = ledger.punch(machine, "40")
    client, _headers = ledger.client()
    row = client.get("/api/v1/attendance").json()["rows"][0]
    assert (row["id"], row["person_name"], row["person_name_source"]) == (punch, None, None)
    assert listed(client, q="removed person") == []


def test_a_page_takes_the_same_number_of_queries_whatever_its_size(ledger):
    machine = ledger.machine()
    for number in range(40):
        ledger.user(machine, str(500 + number), f"Person {number}", cnic=f"91101000{number:05d}")
        ledger.punch(machine, str(500 + number), name=None if number % 2 else f"Person {number}")
    ledger.attempt({number: ("SKIPPED", "CNIC_CONFLICT") for number in range(1, 41)})
    ledger.db.commit()
    plan = attendance_list.build(ledger.db, attendance_list.Filters(), place_connector_ids=None)
    statements: list[str] = []
    listener = lambda *args: statements.append(args[2])  # noqa: E731
    sqlalchemy_event.listen(ledger.db.get_bind(), "before_cursor_execute", listener)
    try:
        counts = []
        for size in (2, 40):
            statements.clear()
            page = attendance_list.page(ledger.db, plan, limit=size)
            additions = attendance_list.page_additions(ledger.db, page, {})
            counts.append(len(statements))
            assert len(additions) == size
            assert {row["person_name_source"] for row in additions.values()} == {"PUNCH", "MACHINE_USER"}
            assert all(row["auto_release"]["code"] == "CNIC_CONFLICT" for row in additions.values())
    finally:
        sqlalchemy_event.remove(ledger.db.get_bind(), "before_cursor_execute", listener)
    assert counts[0] == counts[1] <= 5


# Count and "select all" ---------------------------------------------------------------


FILTER_SETS = [
    [],
    [("q", "rafay junaid")],
    [("identity", "held_synced")],
    [("identity", "held_synced"), ("q", "junaid")],
    [("identity", "synced")],
    [("identity", "not_linked"), ("identity", "saved")],
    [("ords_status", "CNIC_NOT_LINKED"), ("ords_status", "ACKED")],
    [("cnic", JUNAID_CNIC)],
    [("q", "91101-0000001-7"), ("unknown_synced_cnic", "true")],
    [("delivery_group", "not_matched"), ("identity", "unnamed")],
    [("identity", "saved"), ("unknown_synced_cnic", "true")],
    [("notify_status", "NOT_SENT"), ("identity", "synced")],
]


@pytest.mark.parametrize("filters", FILTER_SETS, ids=[
    "&".join(f"{name}={value}" for name, value in filters) or "none" for filters in FILTER_SETS
])
def test_count_and_ids_agree_with_the_list_for_the_same_filters(junaid, filters):
    client, punches, _machine = junaid
    rows = client.get("/api/v1/attendance", params=filters).json()["rows"]
    assert client.get("/api/v1/attendance/count", params=filters).json() == {"count": len(rows), "capped": False}
    # "Select all" hands over what can still be sent: Oracle has not confirmed it.
    assert client.get("/api/v1/attendance/ids", params=filters).json() == {
        "event_ids": [row["id"] for row in rows if row["id"] != punches["delivered"]],
        "truncated": False,
    }


def test_count_and_ids_stop_at_their_caps(junaid, monkeypatch):
    client, punches, _machine = junaid
    monkeypatch.setattr(attendance_list, "COUNT_CAP", 3)
    monkeypatch.setattr(attendance_list, "IDS_CAP", 3)
    assert client.get("/api/v1/attendance/count").json() == {"count": 3, "capped": True}
    assert client.get("/api/v1/attendance/count", params={"identity": "synced"}).json() == {
        "count": 2, "capped": False}
    assert client.get("/api/v1/attendance/count", params={"q": "junaid"}).json() == {"count": 3, "capped": False}
    newest_unconfirmed = sorted(set(punches.values()) - {punches["delivered"]}, reverse=True)
    assert client.get("/api/v1/attendance/ids").json() == {
        "event_ids": newest_unconfirmed[:3], "truncated": True}
    assert client.get("/api/v1/attendance/ids", params={"identity": "not_linked"}).json() == {
        "event_ids": [punches["no_user"], punches["no_cnic_user"]], "truncated": False}


def test_a_count_the_database_cannot_finish_in_time_is_unknown_not_an_error(junaid, monkeypatch):
    client, _punches, _machine = junaid

    class Cancelled(Exception):
        sqlstate = "57014"

    def too_slow(*_args, **_kwargs):
        raise OperationalError("SELECT count", {}, Cancelled("canceling statement due to statement timeout"))

    monkeypatch.setattr(attendance_list, "_statement", too_slow)
    response = client.get("/api/v1/attendance/count")
    assert response.status_code == 200
    assert response.json() == {"count": None, "capped": True}


def test_count_and_ids_refuse_the_same_bad_filters_as_the_list(junaid):
    client, _punches, _machine = junaid
    for path in ("/api/v1/attendance", "/api/v1/attendance/count", "/api/v1/attendance/ids"):
        assert client.get(path, params={"cnic": "123"}).status_code == 422
        assert client.get(path, params={"from_time": "soon"}).status_code == 422
        assert client.get(path, params={"device_id": "gone-machine"}).status_code == 404
        assert client.get(path, params={"notify_status": "MAYBE"}).status_code == 422


# Lookups per punch are read in windows ---------------------------------------------------


def synced_and_unlinked(ledger, pairs: int = 30):
    """Alternating punches: CNIC on the machine user, then nobody on the machine."""
    machine = ledger.machine()
    ledger.user(machine, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    synced, unlinked = [], []
    for _ in range(pairs):
        unlinked.append(ledger.punch(machine, "7001"))
        synced.append(ledger.punch(machine, "1203"))
    return machine, synced, unlinked


def read_all_pages(client, params, limit):
    """Every page until the list says there is no more: (ids, pages read, partial pages)."""
    ids, pages, partial, cursor = [], 0, 0, None
    while True:
        query = [*params, ("limit", limit)] + ([("cursor", cursor)] if cursor else [])
        body = client.get("/api/v1/attendance", params=query).json()
        ids += [row["id"] for row in body["rows"]]
        pages += 1
        partial += bool(body["partial"])
        cursor = body["next_cursor"]
        if cursor is None:
            return ids, pages, partial
        assert pages < 500


def test_a_scan_that_runs_out_of_budget_returns_what_it_has_and_continues(ledger, monkeypatch):
    _machine, synced, unlinked = synced_and_unlinked(ledger)
    client, _headers = ledger.client()
    monkeypatch.setattr(attendance_list, "SCAN_WINDOW_MIN", 4)
    monkeypatch.setattr(attendance_list, "SCAN_WINDOW_MAX", 8)
    monkeypatch.setattr(attendance_list, "PAGE_SCAN_BUDGET", 8)
    first = client.get("/api/v1/attendance", params={"identity": "synced", "limit": 25}).json()
    assert first["partial"] is True and first["next_cursor"] is not None
    assert 0 < len(first["rows"]) < 25
    for params, expected in (
        ([("identity", "synced")], synced),
        ([("identity", "not_linked")], unlinked),
        ([("identity", "synced"), ("identity", "unnamed")], synced + unlinked),
        ([("ords_status", "CNIC_NOT_LINKED")], unlinked),
        ([("ords_status", "CNIC_NOT_LINKED"), ("ords_status", "ACKED")], unlinked),
    ):
        ids, pages, partial = read_all_pages(client, params, limit=25)
        assert ids == sorted(expected, reverse=True)
        assert partial > 0 and pages > len(expected) // 25 + 1
    # The IDs route has its own, larger budget; when that runs out it says so.
    monkeypatch.setattr(attendance_list, "IDS_SCAN_BUDGET", 8)
    assert client.get("/api/v1/attendance/ids", params={"identity": "synced"}).json()["truncated"] is True
    monkeypatch.setattr(attendance_list, "IDS_SCAN_BUDGET", 10_000)
    assert client.get("/api/v1/attendance/ids", params={"identity": "synced"}).json() == {
        "event_ids": sorted(synced, reverse=True), "truncated": False}


def test_windows_page_without_gaps_or_repeats(ledger, monkeypatch):
    _machine, synced, _unlinked = synced_and_unlinked(ledger)
    client, _headers = ledger.client()
    monkeypatch.setattr(attendance_list, "SCAN_WINDOW_MIN", 3)
    for limit in (1, 4, 7, 30, 31):
        ids, _pages, partial = read_all_pages(client, [("identity", "synced")], limit=limit)
        assert ids == sorted(synced, reverse=True)
        assert partial == 0
    ids, _pages, _partial = read_all_pages(client, [("identity", "synced"), ("after", synced[20])], limit=4)
    assert ids == sorted(synced[21:], reverse=True)


def test_few_candidates_far_apart_are_reached_span_by_span(ledger, monkeypatch):
    """No single statement may read the whole table looking for candidates that are not there."""
    machine = ledger.machine()
    ledger.user(machine, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    oldest = [ledger.punch(machine, "1203") for _ in range(3)]
    # Delivered punches with a saved CNIC are never candidates for "CNIC on synced user".
    for _ in range(40):
        ledger.punch(machine, "1203", name="Rafay Junaid", cnic=JUNAID_CNIC, status="ACKED")
    middle = [ledger.punch(machine, "1203") for _ in range(2)]
    for _ in range(25):
        ledger.punch(machine, "1203", name="Rafay Junaid", cnic=JUNAID_CNIC, status="ACKED")
    client, _headers = ledger.client()
    monkeypatch.setattr(attendance_list, "SCAN_SPAN", 7)
    expected = sorted(oldest + middle, reverse=True)
    assert listed(client, ("identity", "synced")) == expected
    assert listed(client, ("identity", "synced"), after=oldest[1]) == expected[:3]
    assert listed(client, ("identity", "synced"), cursor=middle[0]) == expected[2:]
    assert read_all_pages(client, [("identity", "synced")], limit=2) == (expected, 3, 0)
    assert client.get("/api/v1/attendance/ids", params={"identity": "synced"}).json() == {
        "event_ids": expected, "truncated": False}

    # When time runs out between spans the page says so and the cursor goes on from there.
    ticks = iter(range(10_000))
    monkeypatch.setattr(attendance_list, "time", SimpleNamespace(monotonic=lambda: float(next(ticks))))
    monkeypatch.setattr(attendance_list, "PAGE_SCAN_SECONDS", 2.5)
    first = client.get("/api/v1/attendance", params={"identity": "synced"}).json()
    assert first["rows"] == [] and first["partial"] is True
    assert oldest[-1] < first["next_cursor"] < middle[0] + 60
    ids, pages, partial = read_all_pages(client, [("identity", "synced")], limit=100)
    assert ids == expected and partial == pages - 1 > 1


# Suggestions --------------------------------------------------------------------


@pytest.fixture()
def directory(ledger):
    main = ledger.machine("ZONE-MIRPUR-01", zone_name="Mirpur zone")
    life = ledger.machine("LF-ZONE-MIRPUR-02", zone_name="Mirpur zone")
    spare = ledger.machine("ZONE-SPARE-01", is_spare=True)
    removed = ledger.machine("ZONE-MIRPUR-OLD", active=False, removed_at=NOW)
    backup = ledger.machine("ZONE-MIRPUR-01-DUP", redundancy_role="BACKUP", primary_connector_id=main.id)
    ledger.user(main, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)
    ledger.user(main, "1204", "Junaid", cnic=HAMNA_CNIC)
    ledger.user(main, "77", "Muhammad Junaid Butt")
    ledger.user(life, "1203", "Junaid Akhtar")
    ledger.user(life, "12039", "Saleha Mirza", cnic=OTHER_CNIC)
    ledger.user(main, "90", "Left Long Ago", lifecycle_state="DELETED", present=False)
    ledger.user(spare, "1", "Junaid On Spare")
    ledger.user(removed, "2", "Junaid On Removed Board")
    ledger.user(backup, "1203", "Rafay Junaid", cnic=JUNAID_CNIC)  # the main device's person, read twice
    client, headers = ledger.client()

    def suggest(text):
        response = client.post("/api/v1/attendance/suggest", json={"q": text}, headers=headers)
        assert response.status_code == 200, response.text
        return response.json()

    return suggest, main, life, client


def test_people_are_suggested_best_match_first_from_the_machine_lists(directory):
    suggest, main, life, _client = directory
    people = suggest("junaid")["people"]
    assert [(row["display_name"], row["user_id"]) for row in people] == [
        ("Junaid", "1204"), ("Junaid Akhtar", "1203"), ("Muhammad Junaid Butt", "77"), ("Rafay Junaid", "1203"),
    ]
    assert people[0] == {
        "connector_id": main.connector_id, "device_name": "ZONE-MIRPUR-01", "zone_name": "Mirpur zone",
        "friendly_name": people[0]["friendly_name"], "user_id": "1204", "display_name": "Junaid",
        "cnic": format_cnic(HAMNA_CNIC),
    }
    assert people[1]["connector_id"] == life.connector_id and people[1]["cnic"] is None
    assert [row["display_name"] for row in suggest("junaid rafay")["people"]] == ["Rafay Junaid"]
    assert suggest("junaid mirza")["people"] == []
    assert suggest("long ago")["people"] == []
    # A user ID: exact first, then IDs that start with it.
    assert [(row["user_id"], row["display_name"]) for row in suggest("1203")["people"]] == [
        ("1203", "Junaid Akhtar"), ("1203", "Rafay Junaid"), ("12039", "Saleha Mirza")]
    assert [row["user_id"] for row in suggest("77")["people"]] == ["77"]
    assert suggest("%%")["people"] == [] and suggest("__")["people"] == []


def test_cnics_are_suggested_by_all_13_digits_or_by_their_last_digits(directory):
    suggest, _main, _life, _client = directory
    for typed in (JUNAID_CNIC, "91101-0000001-7"):
        answer = suggest(typed)
        assert [(row["display_name"], row["cnic"]) for row in answer["people"]] == [
            ("Rafay Junaid", format_cnic(JUNAID_CNIC))]
        assert answer["devices"] == []
    assert [row["display_name"] for row in suggest("0017")["people"]] == ["Rafay Junaid"]
    assert [row["display_name"] for row in suggest("00000017")["people"]] == ["Rafay Junaid"]
    # The same last four digits but another CNIC before them: not this person.
    assert suggest("50000017")["people"] == []
    assert suggest("911010000001")["people"] == []


def test_devices_are_suggested_without_spares_removed_boards_and_backups(directory):
    suggest, main, life, _client = directory
    devices = suggest("mirpur")["devices"]
    assert [row["display_name"] for row in devices] == ["LF-ZONE-MIRPUR-02", "ZONE-MIRPUR-01"]
    assert devices[1] == {
        "connector_id": main.connector_id, "display_name": "ZONE-MIRPUR-01", "zone_name": "Mirpur zone",
        "friendly_name": devices[1]["friendly_name"], "division": "health",
    }
    assert [row["connector_id"] for row in suggest("zone-mirpur-01")["devices"]] == [main.connector_id]
    assert [row["connector_id"] for row in suggest("mirpur lf")["devices"]] == [life.connector_id]
    assert suggest("spare")["devices"] == [] and suggest("junaid")["devices"] == []


def test_suggestions_are_bounded_and_need_a_signed_in_post(directory, ledger):
    suggest, main, _life, client = directory
    for number in range(30):
        ledger.user(main, str(3000 + number), f"Crowd Member {number:02d}")
        ledger.machine(f"ZONE-CROWD-{number:02d}")
    ledger.db.commit()
    answer = suggest("crowd")
    assert len(answer["people"]) == 8 and len(answer["devices"]) == 6
    assert answer["people"][0]["display_name"] == "Crowd Member 00"
    assert client.post("/api/v1/attendance/suggest", json={"q": "junaid"}).status_code == 403
    headers = {"X-CSRF-Token": "wrong"}
    assert client.post("/api/v1/attendance/suggest", json={"q": "junaid"}, headers=headers).status_code == 403
    assert client.get("/api/v1/attendance/suggest", params={"q": "junaid"}).status_code == 405
