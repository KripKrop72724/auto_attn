"""A board that is put on another machine: no punch may go out for a person of the other machine.

User IDs and UIDs are small numbers that every machine gives out again. Here "1007" is Ayesha on the
old machine and Imtiaz on the new one. Everything goes through real heartbeats and real lists.
"""
import asyncio
import json
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, func, inspect, select, text
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from test_add_backend import (
    CNIC, MAC, SERIAL, Base, HeartbeatPayload, UserSnapshotRequest, UserSnapshotRow, connector_fixture, event,
    ingest_attendance, make_writable, onboard_connector, replace_user_snapshot, update_heartbeat,
)
from test_add_backend import db as _settings_and_database
from test_attendance_direct_ords import request as direct_request
from test_hikvision_evidence import db as hikvision  # noqa: F401
from test_unknown_identity_auto_release import _postgres_url
from test_users_orders import NEW_SERIAL, OTHER_CNIC, claim, replace, update
from test_users_orders import client as _client
from zk_add import attendance_direct_ords as direct
from zk_add import (
    attendance_list, attendance_recovery, people_read, redundancy, service, terminal_change, time_utils, web, worker,
)
from zk_add import attendance_unknown_auto_release as auto
from zk_add.attendance_manual_guard import decision_for
from zk_add.crypto import decrypt_cnic
from zk_add.hikvision_delivery import profile_identity
from zk_add.hikvision_profiles import accept_profile_page
from zk_add.models import (
    AdminSession, AttendanceEvent, AuditEvent, CnicChangeJob, DeviceCommand, DeviceUser, IdentityTombstone, ZKTDevice,
)
from zk_add.schemas import Envelope

AYESHA = ("7", "1007", f"Ayesha-{CNIC}")
AYESHA_NO_CNIC = ("7", "1007", "Ayesha")
IMTIAZ = ("7", "1007", f"Imtiaz-{OTHER_CNIC}")
IMTIAZ_NO_CNIC = ("7", "1007", "Imtiaz")
SANA = ("9", "1009", "Sana-9000000000025")
ZARA = ("8", "1008", "Zara-9000000000041")


@pytest.fixture()
def db():
    """As in production: the session does not flush by itself and keeps its objects after a commit."""
    for _settings in _settings_and_database.__wrapped__():
        engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                               poolclass=StaticPool)
        Base.metadata.create_all(engine)
        with sessionmaker(engine, autoflush=False, expire_on_commit=False)() as session:
            yield session


class Clock:
    """The time ADD sees. It stands still until a test moves it."""

    fromisoformat = staticmethod(datetime.fromisoformat)

    def __init__(self):
        self.at = datetime.now(timezone.utc) - timedelta(days=9)

    def now(self, _zone):
        return self.at

    def forward(self, **time):
        self.at += timedelta(**time)


@pytest.fixture()
def clock(monkeypatch):
    clock = Clock()
    monkeypatch.setattr(time_utils, "datetime", clock)
    return clock


@pytest.fixture()
def client(clock, db, monkeypatch):
    """The operator stays signed in, however far a test moves the clock."""
    signed_in = _client.__wrapped__(db, monkeypatch)
    for session in db.scalars(select(AdminSession)):
        session.absolute_expires_at = clock.at + timedelta(days=99)
        session.last_seen_at = clock.at + timedelta(days=98)
    db.commit()
    return signed_in


def fingerprint(uid, user_id):
    """The board makes it from UID, user ID and card: equal for two people with the same numbers."""
    return f"{int(uid) * 100_000 + int(user_id):064x}"


class Board:
    """An ESP board and the messages it sends."""

    def __init__(self, db, clock, *people, serial=SERIAL, hardware_id=MAC):
        self.db, self.clock, self.count, self.boot = db, clock, 0, "boot-1"
        self.connector = connector_fixture(db, hardware_id=hardware_id, expected_serial=serial)
        self.zkt = self.connector.zkt_device
        self.beat(serial)
        make_writable(self.connector)
        self.zkt.serial = serial
        db.commit()
        if people:
            self.list(*people)
            clock.forward(minutes=20)
            self.beat(serial)

    def message(self, serial):
        """The heartbeat as a whole message; the answer says what ADD sends back."""
        self.clock.forward(seconds=15)
        self.count += 1
        return web.persist_envelope(self.connector.id, Envelope(
            schema_version="2", message_id=f"message-{self.count}", connector_id=self.connector.connector_id,
            boot_id=self.boot, seq=self.count, sent_at=self.clock.at, type="heartbeat",
            payload=self.heartbeat(serial).model_dump(mode="json")))

    def beat(self, serial, state="ONLINE", activity="LIVE_CAPTURE"):
        """The heartbeat of every 15 seconds."""
        self.clock.forward(seconds=15)
        self.count += 1
        update_heartbeat(self.db, connector=self.connector, boot_id=self.boot, sequence=self.count,
                         payload=self.heartbeat(serial, state, activity))
        self.db.commit()

    @staticmethod
    def heartbeat(serial, state="ONLINE", activity="LIVE_CAPTURE"):
        return HeartbeatPayload(firmware_version="2.8.3", current_activity=activity, zkt={
            "online": state == "ONLINE", "connection_state": state, "serial": serial, "user_count": 1,
            "attendance_count": 1, "user_record_size": 72})

    def list(self, *people, complete=True, stable=True):
        """The list of people, as the board has read it from its machine."""
        self.clock.forward(seconds=1)
        self.count += 1
        replace_user_snapshot(self.db, connector=self.connector, snapshot=UserSnapshotRequest(
            snapshot_id=f"list-{self.count}", complete=complete, stable=stable, observed_at=self.clock.at, users=[
                UserSnapshotRow(uid=uid, user_id=user_id, name=name,
                                terminal_identity_fingerprint=fingerprint(uid, user_id),
                                terminal_state_fingerprint=f"{sum(name.encode()) + int(uid):064x}")
                for uid, user_id, name in people]))
        self.db.commit()

    def punch(self, serial, name=None, *, uid="7", user_id="1007", at=None, source="LIVE"):
        self.clock.forward(seconds=1)
        self.count += 1
        made = event(event_uid=f"{self.count:064x}", raw_name=name, uid=uid, user_id=user_id)
        made.terminal_serial, made.source = serial, source
        made.terminal_identity_fingerprint = fingerprint(uid, user_id) if uid else None
        made.device_event_time = made.captured_at = at or self.clock.at
        ingest_attendance(self.db, connector=self.connector, events=[made])
        self.db.commit()
        return self.db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == made.event_uid))

    def works_with_any_machine(self):
        """Confirmed long ago, and the serial number was never stored on the board itself."""
        self.zkt.expected_serial = None
        self.db.commit()

    def set_up_again(self, minutes=5):
        self.clock.forward(minutes=minutes)
        self.boot += "-again"
        _connector, _token, created = onboard_connector(
            self.db, hardware_id=self.connector.hardware_id, zone_id="ZONE-OTHER", zone_name="ZONE-OTHER", device_id="1",
            firmware_version="2.8.3", expected_serial=None, actor="test", ip_address="127.0.0.1")
        assert not created
        self.db.commit()

    def people(self, state="ACTIVE"):
        return self.db.scalars(select(DeviceUser).where(
            DeviceUser.zkt_device_id == self.zkt.id, DeviceUser.lifecycle_state == state,
        ).order_by(DeviceUser.id)).all()

    def names(self, state="ACTIVE"):
        return [user.display_name for user in self.people(state)]

    def orders(self):
        return self.db.scalars(select(DeviceCommand).where(
            DeviceCommand.connector_id == self.connector.id, DeviceCommand.command_type == "REFRESH_USERS",
        ).order_by(DeviceCommand.id)).all()

    def told(self):
        """The removed people that ADD tells the board of."""
        return [row["display_name"] for row in web.identity_catalog_payload(self.db, self.connector)["rows"]]


def confirmed(client, board, current=SERIAL, observed=NEW_SERIAL):
    """Somebody confirms the machine the board is on now, and the board answers."""
    zkt = board.zkt
    if (current, observed) == (SERIAL, NEW_SERIAL):
        command_id = replace(client, board.connector)
        update(board.db, board.connector, command_id, "SUCCEEDED", {"expected_serial": NEW_SERIAL, "persisted": True})
    else:
        zkt.expected_serial = zkt.confirmed_serial = observed
        zkt.serial_confirmed_at = board.clock.at
        board.db.commit()
    assert (zkt.confirmed_serial, zkt.terminal_binding_state) == (observed, "CONFIRMED")


def sent(db, clock):
    """What goes to Oracle: at once, by the automatic release, and by its next try one day later."""
    found = {}
    for wait in ({}, {"minutes": 16}, {"seconds": 10}, {"hours": 25}, {"seconds": 10}):
        clock.forward(**wait)
        auto.run_once(db)
        db.commit()
        direct.advance_once(db)
        db.commit()
        for _id, payload, *_rest in claim(db):
            found.setdefault(payload["event_uid"], set()).add(payload["cnic"])
    return found


def sent_now(db):
    """What goes to Oracle at this very moment; the automatic release looks as well."""
    auto._ensure(db).last_scan_at = None
    auto.run_once(db)
    db.commit()
    direct.advance_once(db)
    db.commit()
    return {payload["event_uid"]: payload["cnic"] for _id, payload, *_rest in claim(db)}


def offered(db, row):
    """The send dialog: why the punch is held, what can be chosen, and the signals behind it."""
    shown = direct.preview(db, [row.id])["rows"][0]
    return shown["exclusion"], shown["cnic_choices"], set(shown["evidence_signals"])


def cnic_of(row):
    return decrypt_cnic(row.cnic_encrypted) if row.cnic_encrypted else None


def closings(db):
    return db.scalars(select(AuditEvent).where(AuditEvent.action == "TERMINAL_CHANGED_PEOPLE_CLOSED")).all()


# --- A punch of the new machine, while ADD does not have its list yet -----------------------------

@pytest.mark.parametrize("name", [None, "Imtiaz", IMTIAZ[2]])
def test_a_punch_before_the_first_list_waits_and_goes_out_for_the_right_person(db, clock, client, name):
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    punch = board.punch(NEW_SERIAL, name)
    assert board.names() == []
    assert punch.device_user_id is None and cnic_of(punch) == (OTHER_CNIC if name == IMTIAZ[2] else None)

    board.list(IMTIAZ)

    assert sent(db, clock) == {punch.event_uid: {OTHER_CNIC}}


@pytest.mark.parametrize("name", [None, "Imtiaz"])
def test_nobody_is_guessed_when_the_new_machines_list_never_comes(db, clock, client, name):
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    punch = board.punch(NEW_SERIAL, name)
    with pytest.raises(ValueError):  # ADD refuses a list with the same user ID twice
        board.list(IMTIAZ, ("8", "1007", "Somebody"))
    db.rollback()

    assert sent(db, clock) == {}
    assert offered(db, punch)[:2] == ("UNKNOWN_USER", [])


@pytest.mark.parametrize(("list_first", "name"), [(True, IMTIAZ[2]), (False, IMTIAZ[2]), (False, None)])
def test_a_punch_from_before_the_confirmation_is_sent_after_it_for_the_right_person(
        db, clock, client, list_first, name):
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    if list_first:
        board.list(IMTIAZ)
    punch = board.punch(NEW_SERIAL, name)
    assert claim(db) == []
    if not list_first:
        clock.forward(seconds=20)
        board.list(IMTIAZ)
    clock.forward(minutes=2)
    confirmed(client, board)
    clock.forward(minutes=15)
    board.list(IMTIAZ)

    assert sent(db, clock) == {punch.event_uid: {OTHER_CNIC}}


@pytest.mark.parametrize("tried", ["before the list", "after the list", "after a cut list", "on an earlier visit"])
def test_a_finger_tried_before_the_people_were_loaded_is_not_sent(db, clock, client, tried):
    """The board can fill in the name of somebody who had the number earlier: then every CNIC agrees in the end."""
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    punch = board.punch(NEW_SERIAL, IMTIAZ[2]) if tried == "before the list" else None
    board.list(SANA, complete=tried != "after a cut list")
    punch = punch or board.punch(NEW_SERIAL, IMTIAZ[2])
    assert claim(db) == [] and punch.ords_status == "QUARANTINED_MISSING_TERMINAL_PROVENANCE"
    clock.forward(minutes=5)
    if tried == "on an earlier visit":
        board.beat(SERIAL)
        board.beat(NEW_SERIAL)
    board.list(SANA, IMTIAZ)
    clock.forward(minutes=2)
    confirmed(client, board)
    clock.forward(minutes=15)
    board.list(SANA, IMTIAZ)

    assert sent(db, clock) == {} and punch.ords_status == "QUARANTINED_MISSING_TERMINAL_PROVENANCE"


@pytest.mark.parametrize("name", [IMTIAZ[2], None])
def test_a_punch_from_before_the_confirmation_is_not_sent_for_the_next_holder(db, clock, client, name):
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    board.list(IMTIAZ)
    punch = board.punch(NEW_SERIAL, name)
    assert claim(db) == [] and punch.ords_status == "QUARANTINED_MISSING_TERMINAL_PROVENANCE"
    clock.forward(minutes=2)
    confirmed(client, board)
    clock.forward(minutes=15)
    board.list(("7", "1007", "Bilal-9000000000066"))

    assert sent(db, clock) == {} and cnic_of(punch) == OTHER_CNIC


def test_a_new_colleague_with_a_number_of_the_old_machine_is_not_the_old_person(db, clock, client):
    """The new machine's list is there, then somebody new gets number 1007 and punches before the next list."""
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    board.list(SANA)
    punch = board.punch(NEW_SERIAL)
    assert board.told() == []  # or the board itself would write Ayesha on the punch
    assert sent(db, clock) == {}

    board.beat(NEW_SERIAL)
    board.list(SANA, IMTIAZ)
    assert sent(db, clock) == {punch.event_uid: {OTHER_CNIC}}


# --- A held punch of the old machine, when the new machine's list is there ------------------------

@pytest.mark.parametrize(("serial", "source"), [
    (SERIAL, "LIVE"), (SERIAL, "DUMP_RECONNECT"), (SERIAL, "FULL_HISTORY"), (None, "LIVE"), (None, "DUMP_STARTUP")])
@pytest.mark.parametrize("uid", ["7", None])
@pytest.mark.parametrize("arrives", ["before", "after the heartbeat", "after the list"])
def test_a_punch_of_the_old_machine_never_goes_to_todays_person_of_that_number(
        db, clock, client, serial, source, uid, arrives):
    board = Board(db, clock, AYESHA_NO_CNIC)
    clock.forward(minutes=5)
    made = clock.at
    punch = board.punch(serial, uid=uid, at=made, source=source) if arrives == "before" else None
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    punch = board.punch(serial, uid=uid, at=made, source=source) if arrives == "after the heartbeat" else punch
    board.list(IMTIAZ)
    punch = punch or board.punch(serial, uid=uid, at=made, source=source)

    assert sent(db, clock) == {}
    refusal, choices, signals = offered(db, punch)
    assert (refusal, choices) == (None, [direct.HR_CONFIRMED]) and "OTHER_TERMINAL" in signals


def test_a_punch_the_old_machine_kept_while_the_board_was_away(db, clock, client):
    """The board goes there, back, and there again: Imtiaz was on the new machine at the very time of the punch."""
    board = Board(db, clock, AYESHA_NO_CNIC)
    board.beat(NEW_SERIAL)
    board.list(IMTIAZ)
    made = clock.at + timedelta(minutes=30)
    clock.forward(hours=1)
    board.beat(NEW_SERIAL)
    board.list(IMTIAZ, SANA)
    board.beat(SERIAL)
    board.list(AYESHA_NO_CNIC)
    punch = board.punch(SERIAL, uid=None, at=made, source="DUMP_RECONNECT")
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    board.list(IMTIAZ, SANA)

    assert sent(db, clock) == {}
    refusal, choices, signals = offered(db, punch)
    assert (refusal, choices) == (None, [direct.HR_CONFIRMED]) and "OTHER_TERMINAL" in signals


def test_the_old_machines_own_record_still_names_its_person(db, clock, client):
    """A punch that waited in the board, made while the old machine's list said Ayesha with a CNIC."""
    board = Board(db, clock, AYESHA)
    clock.forward(minutes=5)
    made = clock.at
    board.list(AYESHA)
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    board.list(IMTIAZ)
    punch = board.punch(SERIAL, at=made)
    assert punch.device_user_id is None

    assert offered(db, punch) == (None, [direct.PUNCH_TIME], {"OTHER_TERMINAL"})
    assert sent(db, clock) == {punch.event_uid: {CNIC}}


def test_nothing_of_todays_person_beside_a_punch_of_the_old_machine(db, clock, client):
    board = Board(db, clock, AYESHA_NO_CNIC)
    old = board.punch(SERIAL)
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    new = board.punch(NEW_SERIAL)
    board.list(IMTIAZ)

    assert attendance_list._machine_user_names(db, [old, new]) == {new.id: "Imtiaz"}
    shown = direct.identity_hints_for_page(db, [old, new])
    assert [(shown[row.id]["current_cnic"], shown[row.id]["current_name"]) for row in (old, new)] == [
        (None, None), (web.format_cnic(OTHER_CNIC), "Imtiaz")]


def test_a_waiting_punch_of_the_old_machine_keeps_its_own_person(db, clock, client):
    """Oracle was away during the exchange. The new list says nothing about the old machine's punches."""
    board = Board(db, clock, AYESHA)
    punch = board.punch(SERIAL)
    assert (punch.ords_status, cnic_of(punch)) == ("PENDING", CNIC)
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    board.list(IMTIAZ_NO_CNIC)

    assert (punch.ords_status, cnic_of(punch)) == ("PENDING", CNIC)
    assert sent(db, clock) == {}  # as before the update: the sender sets it aside for its machine's serial number
    assert cnic_of(punch) == CNIC


@pytest.mark.parametrize("source", ["LIVE", "DUMP_STARTUP", "DUMP_RECONNECT"])
def test_a_punch_kept_on_a_visit_to_another_machine_does_not_get_the_own_machines_serial(db, clock, client, source):
    """Old firmware names no machine. The board was away for ten minutes and brings a punch from there."""
    board = Board(db, clock, AYESHA)
    clock.forward(hours=1)
    board.beat(NEW_SERIAL)
    clock.forward(minutes=5)
    made = clock.at
    clock.forward(minutes=5)
    board.beat(SERIAL)
    board.list(AYESHA)
    punch = board.punch(None, at=made, source=source)

    assert punch.device_serial is None and cnic_of(punch) is None
    assert sent(db, clock) == {}


def test_punches_that_never_get_a_serial_do_not_keep_later_ones_waiting(db, clock):
    board = Board(db, clock, AYESHA)
    clock.forward(hours=1)
    board.beat(NEW_SERIAL)
    made = clock.at
    clock.forward(minutes=5)
    board.beat(SERIAL)
    never = [board.punch(None, at=made, source="DUMP_RECONNECT") for _ in range(2)]
    later = board.punch(SERIAL, source="DUMP_RECONNECT")
    later.device_serial = None  # as old firmware left it
    db.commit()
    assert service.repair_missing_terminal_provenance(db, limit=1) == 1
    assert [punch.device_serial for punch in (*never, later)] == [None, None, SERIAL]


# --- The same machine: nothing happens ------------------------------------------------------------

def reboots(board):
    board.boot += "-again"
    board.beat("", "DISCOVERING")
    board.beat(SERIAL)


def loses_the_network(board):
    board.beat(SERIAL, "OFFLINE")
    board.clock.forward(hours=30)
    board.beat(SERIAL, "RECOVERING")


def is_set_up_again(board):
    board.set_up_again()
    board.beat("", "DISCOVERING")
    board.beat(SERIAL)


def cannot_read_the_serial(board):
    board.beat("unknown")
    board.beat("  ")
    board.beat(SERIAL)


def is_busy(board):
    board.beat(NEW_SERIAL, activity="STATE_LOCK_BUSY")
    board.beat(SERIAL)


@pytest.mark.parametrize("what", [reboots, loses_the_network, is_set_up_again, cannot_read_the_serial, is_busy])
def test_on_the_same_machine_everything_goes_on(db, clock, client, what):
    board = Board(db, clock, AYESHA, SANA)
    before = [(user.id, user.row_version) for user in board.people()]
    revision = board.zkt.identity_snapshot_revision

    what(board)
    punch = board.punch(SERIAL)  # no new list is needed

    assert sent(db, clock) == {punch.event_uid: {CNIC}}
    assert [(user.id, user.row_version) for user in board.people()] == before
    assert board.zkt.identity_snapshot_revision == revision and board.zkt.snapshot_complete
    assert board.orders() == [] and closings(db) == [] and board.zkt.terminal_changed_at is None
    board.list(AYESHA, SANA)
    assert [user.id for user in board.people()] == [user_id for user_id, _version in before]


def test_a_new_boards_first_machine_is_not_another_machine(db, clock):
    connector = connector_fixture(db, expected_serial=None)
    board = object.__new__(Board)
    board.db, board.clock, board.count, board.boot, board.connector = db, clock, 0, "boot-1", connector
    board.zkt = connector.zkt_device
    board.list(AYESHA)  # the board sends its list as soon as it has read it
    board.beat(SERIAL)

    assert board.names() == ["Ayesha"] and board.zkt.identity_snapshot_serial == SERIAL
    assert board.orders() == [] and closings(db) == []


# --- To another machine and back, and a machine with the same people ------------------------------

def test_back_on_its_machine_the_board_loses_nothing(db, clock, client):
    board = Board(db, clock, AYESHA, SANA)
    before = [user.id for user in board.people()]
    board.beat(NEW_SERIAL)
    board.list(IMTIAZ)
    assert board.names() == ["Imtiaz"]
    waiting = board.punch(NEW_SERIAL)
    board.beat(SERIAL)
    assert board.names() == [] and len(closings(db)) == 2
    early = board.punch(SERIAL)
    board.list(AYESHA, SANA)

    assert [user.id for user in board.people()] == before
    punch = board.punch(SERIAL)
    assert sent(db, clock) == {early.event_uid: {CNIC}, punch.event_uid: {CNIC}}
    assert cnic_of(waiting) == OTHER_CNIC  # held until somebody decides, and never Ayesha's
    assert db.scalars(select(CnicChangeJob)).all() == []


def away(board, how):
    """The board is on another machine for a while, or ADD never learned the number of its machine."""
    if how == "never noted":
        board.zkt.identity_snapshot_serial = None
        board.db.commit()
    else:
        board.beat(NEW_SERIAL)
        if how == "long":
            board.list(ZARA)
            board.clock.forward(days=3)
    board.beat(SERIAL)
    assert board.names() == []


@pytest.mark.parametrize("how", ["short", "long", "never noted"])
@pytest.mark.parametrize("given", ["at once", "later", "later, same UID"])
def test_who_left_the_machine_while_the_board_was_away_is_removed_like_anybody_else(db, clock, client, how, given):
    board = Board(db, clock, AYESHA_NO_CNIC, SANA)
    held = board.punch(SERIAL, uid=None)
    made = clock.at
    away(board, how)
    late = board.punch(SERIAL, at=made, source="DUMP_RECONNECT")  # read back before the list is there
    imtiaz = IMTIAZ if given == "later, same UID" else ("8", "1007", IMTIAZ[2])
    if given != "at once":
        board.list(SANA)
        clock.forward(days=1)
        board.beat(SERIAL)
    board.list(SANA, imtiaz)

    notes = db.scalars(select(IdentityTombstone)).all()
    assert [(note.uid, note.user_id, note.device_serial) for note in notes] == [("7", "1007", SERIAL)]
    assert sent(db, clock) == {}
    for punch in (held, late):
        _held, choices, signals = offered(db, punch)
        assert choices == ["HR_CONFIRMED_CURRENT"] and "PREVIOUS_HOLDER_DELETED" in signals


@pytest.mark.parametrize("how", ["short", "long", "never noted"])
def test_a_late_punch_of_somebody_who_left_while_the_board_was_away_goes_out_for_that_person(db, clock, client, how):
    board = Board(db, clock, AYESHA, SANA)
    made = clock.at
    away(board, how)
    board.list(SANA, ("8", "1007", IMTIAZ[2]))
    assert board.told() == ["Ayesha"]
    late = board.punch(SERIAL, at=made)  # the board had kept it
    assert sent(db, clock) == {late.event_uid: {CNIC}}


@pytest.mark.parametrize("how", ["short", "long", "never noted"])
def test_who_is_still_on_the_machine_was_not_removed(db, clock, client, how):
    board = Board(db, clock, AYESHA_NO_CNIC, SANA)
    held = board.punch(SERIAL)
    away(board, how)
    board.list(AYESHA_NO_CNIC, SANA)
    clock.forward(minutes=20)
    board.list(AYESHA, SANA)  # her CNIC was added on the machine
    assert db.scalars(select(IdentityTombstone)).all() == []
    assert "PREVIOUS_HOLDER_DELETED" not in offered(db, held)[2]


def test_people_who_were_copied_to_the_new_machine_keep_their_entries(db, clock, client):
    board = Board(db, clock, AYESHA, SANA, ("8", "1008", "Bilal"))
    ayesha, sana, bilal = board.people()
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    board.list(AYESHA, SANA, ("8", "1008", "Bilal"))

    # Without a CNIC nobody can say that it is the same Bilal.
    assert [user.id for user in board.people()][:2] == [ayesha.id, sana.id]
    assert bilal.lifecycle_state == "DELETED" and board.names() == ["Ayesha", "Sana", "Bilal"]
    punch = board.punch(NEW_SERIAL)
    assert sent(db, clock) == {punch.event_uid: {CNIC}}


def test_no_question_about_a_changed_cnic_between_two_machines(db, clock):
    board = Board(db, clock, AYESHA)
    board.list(IMTIAZ)  # on one machine it is a question
    assert db.scalar(select(func.count()).select_from(CnicChangeJob)) == 1
    board.beat(NEW_SERIAL)
    board.list(AYESHA)
    assert db.scalar(select(func.count()).select_from(CnicChangeJob)) == 1


# --- The list and the heartbeat come in any order -------------------------------------------------

def test_the_list_is_ordered_with_the_heartbeat_that_names_the_new_machine(db, clock):
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    assert [order.actor for order in board.orders()] == [terminal_change.ACTOR]
    clock.forward(minutes=6)
    board.beat(NEW_SERIAL)
    assert len(board.orders()) == 2  # asked again until it comes
    board.list(IMTIAZ)
    clock.forward(minutes=6)
    board.beat(NEW_SERIAL)
    assert len(board.orders()) == 2


def test_the_order_ends_when_no_list_comes_for_an_hour(db, clock):
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    clock.forward(minutes=61)
    board.beat(NEW_SERIAL)
    assert len(board.orders()) == 1
    board.list(IMTIAZ)  # the list of every 15 minutes is still welcome
    assert board.names() == ["Imtiaz"]


@pytest.mark.parametrize("way", ["set up again", "switched off", "tied to another machine"])
def test_a_list_before_the_heartbeat_waits_for_it(db, clock, client, way):
    board = Board(db, clock, AYESHA)
    before = board.zkt.identity_snapshot_revision
    if way == "set up again":
        board.set_up_again()
    else:
        board.zkt.expected_serial = None if way == "switched off" else NEW_SERIAL
        clock.forward(hours=2)
        board.beat("", "DISCOVERING")
    board.list(IMTIAZ)
    assert board.names() == ["Ayesha"] and board.zkt.identity_snapshot_revision == before
    assert board.told() == ([] if way == "set up again" else board.told())

    board.beat(NEW_SERIAL)
    assert board.names() == [] and len(board.orders()) == 1
    assert [row.device_serial for row in db.scalars(select(IdentityTombstone))] == []
    board.list(IMTIAZ)
    confirmed(client, board)
    punch = board.punch(NEW_SERIAL)
    assert board.names() == ["Imtiaz"] and sent(db, clock) == {punch.event_uid: {OTHER_CNIC}}


def test_a_waiting_list_of_the_same_machine_is_ordered_again(db, clock):
    board = Board(db, clock, AYESHA)
    board.set_up_again()
    board.list(AYESHA, SANA)  # somebody new, but which machine is it?
    assert board.names() == ["Ayesha"]
    board.beat(SERIAL)
    assert len(board.orders()) == 1
    board.list(AYESHA, SANA)
    assert board.names() == ["Ayesha", "Sana"] and closings(db) == []


def out_of_reach(board):
    board.beat(SERIAL, "OFFLINE")
    board.clock.forward(hours=1)


def restarted(board):
    board.clock.forward(hours=1)
    board.boot += "-again"
    board.beat("", "DISCOVERING")


def set_up_again(board):
    board.set_up_again()
    board.beat("", "DISCOVERING")


def silent(board):
    board.clock.forward(hours=1)


def without_a_link(board, **time):
    web.set_stream_connected(board.connector.id, False)
    board.clock.forward(**time)
    web.set_stream_connected(board.connector.id, True)


@pytest.mark.parametrize("why", [out_of_reach, restarted, set_up_again, silent])
@pytest.mark.parametrize("tied", [True, False])
@pytest.mark.parametrize("colleague", [IMTIAZ, IMTIAZ_NO_CNIC])
@pytest.mark.parametrize("before", ["on the list", "removed"])
def test_a_number_given_to_somebody_else_while_the_board_was_away(db, clock, client, why, tied, colleague, before):
    """One machine. The list comes before the heartbeat, and the new colleague punches at once, by number alone."""
    board = Board(db, clock, AYESHA, SANA)
    if not tied:
        board.works_with_any_machine()
    if before == "removed":
        board.list(SANA)
        clock.forward(minutes=20)
        board.beat(SERIAL)
    why(board)
    kept_out = not tied or why is set_up_again
    board.list(colleague, SANA)
    assert (board.zkt.list_wanted_since is not None) == kept_out

    first, unchanged = board.punch(SERIAL), board.punch(SERIAL, uid="9", user_id="1009")
    named = board.punch(SERIAL, SANA[2], uid="9", user_id="1009")
    now = sent_now(db)
    assert first.event_uid not in now or now[first.event_uid] == OTHER_CNIC
    assert now[named.event_uid] == "9000000000025" and (unchanged.event_uid in now) == (not kept_out)
    board.beat(SERIAL)
    second = board.punch(SERIAL)
    assert len([order for order in board.orders() if order.idempotency_key.startswith("people-of-terminal:")]) == int(kept_out)
    now = sent_now(db)
    assert second.event_uid not in now or now[second.event_uid] == OTHER_CNIC
    board.list(colleague, SANA)
    third = board.punch(SERIAL)

    right = {OTHER_CNIC} if colleague == IMTIAZ else set()
    later = sent(db, clock)
    assert closings(db) == [] and board.zkt.list_wanted_since is None
    assert all(later.get(row.event_uid, set()) <= right for row in (first, second, third))
    assert cnic_of(third) == (OTHER_CNIC if right else None)
    if kept_out:  # nobody else than the new colleague waits longer than until the list is there
        assert later[unchanged.event_uid] == {"9000000000025"}


def test_nobody_is_guessed_when_the_board_drops_off_before_its_list_is_stored(db, clock, client):
    """Its changed list was kept out, and no heartbeat followed. More than a day later it is back."""
    board = Board(db, clock, AYESHA, SANA)
    board.set_up_again()
    board.list(IMTIAZ, SANA)
    punch, unchanged = board.punch(SERIAL), board.punch(SERIAL, uid="9", user_id="1009")
    assert sent(db, clock) == {}

    board.list(IMTIAZ, SANA)
    assert board.names() == ["Ayesha", "Sana"]
    board.beat(SERIAL)
    board.list(IMTIAZ, SANA)
    assert sent(db, clock) == {unchanged.event_uid: {"9000000000025"}}
    # The number changed hands on that day, and nothing says at what time: a person decides.
    assert "CNIC_CHANGED_NEAR_PUNCH" in offered(db, punch)[2]


@pytest.mark.parametrize("serial", [SERIAL, NEW_SERIAL])
@pytest.mark.parametrize("punched", ["before the heartbeat", "after it"])
@pytest.mark.parametrize("later", ["the number is somebody else's", "the CNIC is added"])
def test_a_waiting_punch_keeps_the_name_of_its_person(db, clock, client, serial, punched, later):
    """Kamran has no CNIC on the machine, so his punch stays held. Weeks later his number may be Farah's."""
    kamran = ("6", "1006", "Kamran")
    board = Board(db, clock, AYESHA, kamran)
    board.works_with_any_machine()
    out_of_reach(board)
    board.list(kamran, SANA)
    early = board.punch(serial, uid="6", user_id="1006")
    board.beat(serial)
    late = board.punch(serial, uid="6", user_id="1006")
    old = board.punch(serial, uid="6", user_id="1006", source="DUMP_STARTUP", at=clock.at - timedelta(days=2))
    board.list(kamran, SANA)
    assert [punch.display_name or None for punch in (early, late, old)] == ["Kamran", "Kamran", None]

    punch = early if punched == "before the heartbeat" else late
    if serial == NEW_SERIAL:
        confirmed(client, board)
    clock.forward(days=20)
    board.beat(serial)
    board.list(("6", "1006", f"{'Farah' if later.startswith('the number') else 'Kamran'}-9000000000058"), SANA)
    now = sent(db, clock).get(punch.event_uid)
    assert now == (None if later.startswith("the number") else {"9000000000058"})
    assert ("NAME_DIFFERS" in offered(db, punch)[2]) == (now is None)


@pytest.mark.parametrize("serial", [SERIAL, NEW_SERIAL])
def test_a_waiting_punch_does_not_go_to_a_later_holder_of_its_number(db, clock, client, serial):
    """1007 goes from Ayesha to Imtiaz while the board is away and later to Zubair. Only he has a CNIC on the machine."""
    board = Board(db, clock, AYESHA_NO_CNIC, SANA)
    board.works_with_any_machine()
    out_of_reach(board)
    then = clock.at - timedelta(minutes=30)
    board.list(IMTIAZ_NO_CNIC, SANA)
    punches = [board.punch(serial, at=then), board.punch(serial, at=then, source="DUMP_RECONNECT"), board.punch(serial)]
    board.beat(serial)
    board.list(IMTIAZ_NO_CNIC, SANA)
    assert [punch.display_name for punch in punches] == ["Imtiaz"] * 3
    if serial == NEW_SERIAL:
        confirmed(client, board)
    clock.forward(days=1)
    board.beat(serial)
    board.list(("7", "1007", "Zubair-9000000000058"), SANA)
    assert sent(db, clock) == {}


def test_a_name_does_not_stop_a_punch_that_oracle_is_being_asked_about(db, clock, client):
    """Somebody sent it by hand while ADD waited. A punch that changes at that moment would be stopped for good."""
    board = Board(db, clock, AYESHA, SANA)
    board.works_with_any_machine()
    out_of_reach(board)
    board.list(AYESHA, SANA, ZARA)
    punch = board.punch(SERIAL, uid="9", user_id="1009", source="DUMP_RECONNECT")
    direct.create(db, actor="operator", request=direct_request(punch.id, db=db, choice="CURRENT", send_now=True))
    db.commit()
    direct.advance_once(db)
    db.commit()
    assert [payload["cnic"] for _id, payload, *_rest in claim(db)] == ["9000000000025"]
    board.beat(SERIAL)
    board.list(AYESHA, SANA, ZARA)
    assert board.names() == ["Ayesha", "Sana", "Zara"]
    assert direct.approved_payload(db, punch, board.connector, decision_for(db, punch))["cnic"] == "9000000000025"


def test_a_board_that_waits_for_its_list_does_not_hold_up_the_others(db, clock, client, monkeypatch):
    """Its waiting punches are the newest ones, and they are enough to fill every batch of the automatic release."""
    monkeypatch.setattr(auto.settings, "unknown_identity_auto_release_batch_size", 2)
    board = Board(db, clock, AYESHA, SANA)
    other = Board(db, clock, ("8", "1008", "Zara"), serial="MACHINE-03", hardware_id="00:11:22:33:44:99")
    other.count = 1000  # its messages have numbers of their own
    held = [other.punch("MACHINE-03", uid="8", user_id="1008") for _ in range(5)]
    clock.forward(minutes=20)
    other.list(ZARA)  # her CNIC was added on the machine
    clock.forward(minutes=1)
    assert auto.run_once(db) == "BATCH"
    db.commit()
    board.set_up_again()
    board.list(AYESHA, SANA, ("8", "1008", IMTIAZ[2]))
    waiting = [board.punch(SERIAL, uid="9", user_id="1009") for _ in range(3)]
    assert direct.unknown_synced_event_ids(db, [punch.id for punch in waiting]) == []
    assert sent(db, clock) == {punch.event_uid: {"9000000000041"} for punch in held}


def test_an_incomplete_list_ends_the_wait_as_well(db, clock, client):
    """A machine may never give a complete one. Then ADD is as far as it can be, as before this rule."""
    board = Board(db, clock, AYESHA, SANA)
    board.set_up_again()
    board.list(IMTIAZ, SANA)
    waiting = board.punch(SERIAL, uid="9", user_id="1009")
    board.beat(SERIAL)
    board.list(SANA, complete=False)
    assert board.zkt.list_wanted_since is None
    punch = board.punch(SERIAL, uid="9", user_id="1009")
    assert cnic_of(punch) == "9000000000025"
    assert sent(db, clock) == {waiting.event_uid: {"9000000000025"}, punch.event_uid: {"9000000000025"}}


@pytest.mark.parametrize(("listed", "complete"), [
    ((AYESHA, SANA, ("8", "1009", "Zara")), True), ((AYESHA, SANA, ("9", "1008", "Zara")), True),
    ((AYESHA, ("8", "1009", "Zara")), False),
], ids=["user ID twice", "UID twice", "cut short and unclear"])
def test_a_list_that_add_refuses_keeps_no_punch_waiting(db, clock, client, listed, complete):
    """As before this rule: whoever was on the last good list stays, and the punches go out."""
    board = Board(db, clock, AYESHA, SANA)
    board.works_with_any_machine()
    out_of_reach(board)
    with pytest.raises(ValueError):
        board.list(*listed, complete=complete)
    db.rollback()
    punch = board.punch(SERIAL)
    assert board.zkt.list_wanted_since is None and sent(db, clock) == {punch.event_uid: {CNIC}}


@pytest.mark.parametrize("meanwhile", ["no list comes", "every list is refused", "the board is away"])
def test_a_waiting_punch_never_goes_by_the_list_that_add_knows_to_be_old(db, clock, client, monkeypatch, meanwhile):
    """1007 was Ayesha's and is Imtiaz's now. The list that said so came before the heartbeat; for two hours no other gets in."""
    monkeypatch.setattr(web, "session_scope", lambda: nullcontext(db))
    board = Board(db, clock, AYESHA, SANA)
    board.works_with_any_machine()
    out_of_reach(board)
    board.list(IMTIAZ, SANA)
    punch = board.punch(SERIAL)
    for _quarter in range(8):
        without_a_link(board, minutes=15)
        if meanwhile == "every list is refused":
            with pytest.raises(ValueError):
                board.list(IMTIAZ, SANA, ("8", "1009", "Zara"))
            db.rollback()
        if meanwhile != "the board is away":
            board.beat(SERIAL)
        assert sent_now(db) == {}
    board.beat(SERIAL)
    assert sent_now(db) == {}
    board.list(IMTIAZ, SANA)
    assert punch.display_name == "Imtiaz" and sent(db, clock).get(punch.event_uid, set()) <= {OTHER_CNIC}


@pytest.mark.parametrize("link", ["stays", "breaks"])
def test_on_another_machine_punches_wait_however_long_its_list_takes(db, clock, client, link):
    board = Board(db, clock, AYESHA, SANA)
    board.set_up_again()
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    punch = board.punch(NEW_SERIAL)
    if link == "breaks":
        board.works_with_any_machine()
        silent(board)
        board.list(IMTIAZ_NO_CNIC)
        assert board.names() == []
    for _quarter in range(9):
        clock.forward(minutes=15)
        board.beat(NEW_SERIAL)
    assert board.zkt.list_wanted_since is not None and sent_now(db) == {}
    board.list(IMTIAZ_NO_CNIC)
    assert punch.display_name == "Imtiaz" and sent(db, clock) == {}


def machine_dies(board):
    """The board itself stays connected and says that it has no machine."""
    board.beat(SERIAL)
    for _beat in range(12):
        board.beat("", "RETRY_WAIT")


def board_is_unplugged(board):
    """Before its first heartbeat."""
    without_a_link(board, minutes=3)


def board_is_unplugged_twice(board):
    """The second time before it has sent the other machine's list."""
    without_a_link(board, minutes=20)
    without_a_link(board, seconds=30)


def board_is_set_up_for_the_other_machine(board):
    board.beat(SERIAL)
    board.beat(SERIAL)
    board.set_up_again(minutes=1)
    board.clock.forward(seconds=30)


@pytest.mark.parametrize("then", [
    machine_dies, board_is_unplugged, board_is_unplugged_twice, board_is_set_up_for_the_other_machine])
@pytest.mark.parametrize("arrives", ["before the exchange", "with the list"])
def test_another_machines_list_is_not_taken_for_the_newer_one_that_add_waits_for(
    db, clock, client, monkeypatch, then, arrives,
):
    """Somebody was added on the old machine, its list did not get through, and then the machine was exchanged."""
    monkeypatch.setattr(web, "session_scope", lambda: nullcontext(db))
    board = Board(db, clock, AYESHA, SANA)
    board.works_with_any_machine()
    out_of_reach(board)
    board.list(AYESHA, SANA, ZARA)
    made = clock.at
    if arrives == "before the exchange":
        punch = board.punch(SERIAL, at=made, source="DUMP_RECONNECT")
    then(board)
    board.list(IMTIAZ, SANA)
    assert board.names() == ["Ayesha", "Sana"]
    if arrives == "with the list":
        punch = board.punch(SERIAL, at=made, source="DUMP_RECONNECT")
    assert sent_now(db) == {}
    board.beat(NEW_SERIAL)
    board.list(IMTIAZ, SANA)
    assert sorted(board.names()) == ["Imtiaz", "Sana"]
    assert sent(db, clock) == {} and punch.display_name is None
    assert "OTHER_TERMINAL" in offered(db, punch)[2]


@pytest.mark.parametrize("back", ["at once", "after a while"])
@pytest.mark.parametrize("its_list", ["never came", "was cut short", "was refused", "was kept out again"])
def test_the_own_machines_list_is_not_taken_for_that_of_the_machine_just_visited(db, clock, client, its_list, back):
    """The visit did not work out. The board is back, and its list comes before the heartbeat that says so."""
    board = Board(db, clock, AYESHA, SANA)
    board.set_up_again()
    board.beat(NEW_SERIAL)
    if its_list == "was cut short":
        board.list(ZARA, complete=False)
    elif its_list == "was refused":
        with pytest.raises(ValueError):
            board.list(ZARA, ("11", "1008", "Zara"))
        db.rollback()
    elif its_list == "was kept out again":
        out_of_reach(board)
        board.list(ZARA)
        board.beat(NEW_SERIAL)
    visitor = board.punch(NEW_SERIAL)
    for _beat in range(12):
        board.beat(NEW_SERIAL)
    clock.forward(minutes=1 if back == "at once" else 5)
    there = board.names()
    board.list(AYESHA, SANA)
    assert board.names() == there and sent_now(db) == {}
    board.beat(SERIAL)
    board.list(AYESHA, SANA)
    punch = board.punch(SERIAL)
    assert board.names() == ["Ayesha", "Sana"] and sent(db, clock) == {punch.event_uid: {CNIC}}
    assert "OTHER_TERMINAL" in offered(db, visitor)[2]  # only a person can decide


def test_a_board_tied_to_its_machine_is_not_asked_twice(db, clock):
    """Its firmware turns every other machine away, so its list is taken at once, as before this rule."""
    board = Board(db, clock, AYESHA)
    clock.forward(hours=2)
    board.list(AYESHA, SANA)
    assert board.names() == ["Ayesha", "Sana"] and board.zkt.list_wanted_since is None
    board.beat(SERIAL)
    assert board.orders() == []


@pytest.mark.parametrize("fault", ["ADD refuses every heartbeat", "the serial number stays unreadable"])
def test_no_fault_keeps_a_list_out_for_good(db, clock, monkeypatch, fault):
    monkeypatch.setattr(worker, "session_scope", lambda: nullcontext(db))
    monkeypatch.setattr(worker, "PROCESS_STARTED_AT", clock.at)
    board = Board(db, clock, AYESHA)
    board.works_with_any_machine()
    clock.forward(hours=1)
    board.beat("", "DISCOVERING")
    board.list(AYESHA, SANA)
    assert board.names() == ["Ayesha"]
    clock.forward(minutes=3)
    if fault == "the serial number stays unreadable":
        board.beat("unknown")
    else:
        assert worker.mark_stale_connectors(clock.at)  # ADD takes the board for lost, but its link stands
        clock.forward(minutes=12)
    board.list(AYESHA, SANA)
    assert board.names() == ["Ayesha", "Sana"]


def test_the_new_machines_list_gets_in_when_its_serial_number_cannot_be_read_any_more(db, clock):
    board = Board(db, clock, AYESHA)
    board.works_with_any_machine()
    board.beat(NEW_SERIAL)
    for _minute in range(2):
        assert board.names() == []
        clock.forward(minutes=1)
        board.beat("unknown")
        board.list(ZARA)
    assert board.names() == ["Zara"] and board.zkt.list_wanted_since is None


def test_a_link_that_breaks_after_every_heartbeat_keeps_no_list_out_for_long(db, clock, monkeypatch):
    """Each time the ordered list does not get through. The board stands on its own machine."""
    monkeypatch.setattr(web, "session_scope", lambda: nullcontext(db))
    board = Board(db, clock, AYESHA)
    board.works_with_any_machine()
    for _connection in range(3):
        without_a_link(board, minutes=1)
        assert board.names() == ["Ayesha"]
        board.list(AYESHA, SANA)
        board.beat(SERIAL)
    assert board.names() == ["Ayesha", "Sana"] and board.zkt.list_wanted_since is None


def test_the_known_list_is_taken_at_any_time(db, clock):
    board = Board(db, clock, AYESHA)
    clock.forward(hours=1)
    revision = board.zkt.identity_snapshot_revision
    board.list(AYESHA)
    assert board.zkt.identity_snapshot_revision == revision + 1 and board.zkt.list_wanted_since is None


# --- What ADD tells the board ---------------------------------------------------------------------

def test_the_board_is_told_only_of_people_removed_from_the_machine_it_is_on(db, clock):
    board = Board(db, clock, AYESHA, SANA)
    board.list(SANA)
    assert board.told() == ["Ayesha"]
    board.beat(NEW_SERIAL)
    assert board.told() == []
    board.list(IMTIAZ, SANA)
    board.list(SANA)
    assert board.told() == ["Imtiaz"]
    board.set_up_again()
    assert board.told() == []  # until a heartbeat says where the board is
    board.beat(SERIAL)
    assert board.told() == ["Ayesha"]


def test_the_heartbeat_that_names_another_machine_brings_the_new_list_of_removed_people(db, clock, monkeypatch):
    board = Board(db, clock, AYESHA, SANA)
    board.list(SANA)
    monkeypatch.setattr(web, "session_scope", lambda: nullcontext(db))
    assert board.message(SERIAL).identity_catalog is None
    assert board.message(NEW_SERIAL).identity_catalog["rows"] == []
    assert board.message(NEW_SERIAL).identity_catalog is None
    answer = board.message(SERIAL)
    assert [row["display_name"] for row in answer.identity_catalog["rows"]] == ["Ayesha"]
    # Unreadable for a moment, perhaps on another machine: rather nobody than the people of this one.
    assert board.message("unknown").identity_catalog["rows"] == []
    assert board.message(SERIAL).identity_catalog == answer.identity_catalog
    board.set_up_again()
    assert board.message(SERIAL).identity_catalog == answer.identity_catalog

    # It goes out before the orders, so that no punch after them is named with the former machine's people.
    done = []

    async def note(name):
        done.append(name)

    monkeypatch.setattr(web, "send_identity_catalog", lambda *_args, **_kwargs: note("people"))
    monkeypatch.setattr(web, "send_pending_commands", lambda *_args, **_kwargs: note("orders"))
    monkeypatch.setattr(web, "publish_envelope_events", lambda *_args, **_kwargs: note("events"))
    asyncio.run(web.send_envelope_follow_ups(SimpleNamespace(connector_id=board.connector.connector_id), answer, None))
    assert done == ["people", "orders", "events"]


# --- Around it ------------------------------------------------------------------------------------

@pytest.mark.parametrize("moved", ["both", "only the backup"])
def test_a_backup_board_does_not_borrow_people_of_another_machine(db, clock, client, moved):
    main = Board(db, clock, AYESHA)
    backup = Board(db, clock, SANA, hardware_id="00:11:22:33:44:99", serial=None)
    for board in (main, backup):
        board.beat(SERIAL)
    backup.connector.redundancy_role, backup.connector.primary_connector_id = redundancy.ROLE_BACKUP, main.connector.id
    db.commit()
    assert redundancy.roster_partner_zkt(db, backup.connector) is main.zkt
    backup.beat(NEW_SERIAL)
    if moved == "both":
        main.zkt.serial = NEW_SERIAL  # its heartbeat was stored by an older ADD that closed nobody
        db.commit()
    assert redundancy.roster_partner_zkt(db, backup.connector) is None
    if moved == "both":
        main.beat(NEW_SERIAL)
        main.list(IMTIAZ)
        assert redundancy.roster_partner_zkt(db, backup.connector) is main.zkt


def test_a_backup_board_waits_with_the_list_of_its_main_board(db, clock, client):
    main, backup = Board(db, clock, AYESHA), Board(db, clock, hardware_id="00:11:22:33:44:99", serial=None)
    for board in (main, backup):
        board.beat(SERIAL)
    backup.connector.redundancy_role, backup.connector.primary_connector_id = redundancy.ROLE_BACKUP, main.connector.id
    db.commit()
    assert cnic_of(backup.punch(SERIAL)) == CNIC
    main.set_up_again()
    main.list(IMTIAZ)  # kept out until a heartbeat says where the main board is
    punch = backup.punch(SERIAL)
    assert main.names() == ["Ayesha"] and cnic_of(punch) is None
    assert punch.event_uid not in sent_now(db)


@pytest.mark.parametrize(("serial", "state"), [(NEW_SERIAL, "CREATE_FAILED"), (SERIAL, "ACTIVE")])
def test_the_late_answer_to_an_add_on_the_old_machine_adds_nobody_on_the_new_one(db, clock, serial, state):
    board = Board(db, clock, AYESHA)
    bano, order = service.create_device_user_command(
        db, connector=board.connector, display_name="Bano", cnic="9000000000033", shift_worker=False,
        user_id_override="1010", idempotency_key="add-bano-0001", actor="test")
    db.commit()
    board.beat(serial)
    update(db, board.connector, order.command_id, "SUCCEEDED", {
        "uid": bano.uid, "user_id": "1010", "name": "Bano-9000000000033", "privilege": 0, "card": 0})
    assert bano.lifecycle_state == state


def test_old_entries_of_another_machine_do_not_make_a_number_unclear(db, clock, client):
    """Release rules refuse a number that two people had, but not when it was on another machine."""
    board = Board(db, clock, AYESHA)
    board.beat(NEW_SERIAL)
    confirmed(client, board)
    board.list(IMTIAZ)
    punch = board.punch(NEW_SERIAL)
    found = attendance_recovery._verified_device_user(db, punch, board.connector)
    assert found is not None and found.display_name == "Imtiaz"
    others = select(DeviceUser.display_name).where(DeviceUser.zkt_device_id == board.zkt.id)
    assert db.scalars(others.where(terminal_change.not_closed_elsewhere(board.zkt))).all() == ["Imtiaz"]
    board.beat(SERIAL)
    assert db.scalars(others.where(terminal_change.not_closed_elsewhere(board.zkt))).all() == ["Ayesha"]


@pytest.mark.parametrize("left", ["with the exchange", "before it"])
def test_past_people_are_offered_only_for_punches_of_their_own_machine(db, clock, left):
    board = Board(db, clock, AYESHA_NO_CNIC, SANA)
    old = board.punch(SERIAL, uid=None)
    ayesha = board.people()[0]
    if left == "before it":
        board.list(SANA)
    board.beat(NEW_SERIAL)
    board.list(SANA)
    new = board.punch(NEW_SERIAL, uid=None)
    note = db.scalar(select(IdentityTombstone.device_serial))
    assert note == (SERIAL if left == "before it" else None)
    assert [terminal_change.can_be_of(ayesha, punch, note) for punch in (old, new)] == [True, False]

    report = service.build_historical_identity_report(db, zkt=board.zkt)
    assert [(row["display_name"], row["event_count"]) for row in report["rows"]] == [("Ayesha", 1)]
    assert [group["event_count"] for group in report["unassigned_groups"]] == [1]
    note, repaired = service.create_historical_directory_identity(
        db, connector=board.connector, source_user=ayesha, source_cnic=CNIC, directory_employee_id="77",
        directory_service_number="1007", directory_employee_name="Ayesha", directory_zone_code=None,
        expected_version=ayesha.row_version, reason="Checked with HR", idempotency_key="hr-form-0001", actor="test")
    db.commit()
    assert (note.device_serial, repaired) == (SERIAL, 1)
    assert (cnic_of(old), cnic_of(new)) == (CNIC, None)


def test_the_first_reading_of_the_new_machine_is_not_that_of_the_old_one(db, clock):
    board = Board(db, clock, AYESHA)
    first = people_read.first_list_read_at(db, board.zkt)
    board.beat(NEW_SERIAL)
    assert people_read.first_list_read_at(db, board.zkt) is None
    board.list(IMTIAZ)
    assert people_read.first_list_read_at(db, board.zkt) == clock.at > first


# --- Hikvision: every list names its machine ------------------------------------------------------

def hikvision_list(session, connector, serial, name, key, number="00111"):
    record = json.dumps({"employeeNo": number, "name": name, "userType": "normal", "localUIRight": False},
                        separators=(",", ":"))
    for phase in (1, 2):
        accept_profile_page(session, connector, {
            "snapshot_id": key * 32, "terminal_serial": serial, "position": 0, "total": 1, "phase": phase,
            "records": [record]})
    session.commit()


def test_a_hikvision_punch_is_not_matched_with_the_list_of_another_machine(hikvision):  # noqa: F811
    session, connector = hikvision
    zkt = connector.zkt_device
    hikvision_list(session, connector, "terminal", f"Ayesha-{CNIC}", "a")
    assert zkt.identity_snapshot_serial == "terminal" and zkt.terminal_changed_at is None
    user, _identity = profile_identity(session, connector, "00111", "terminal")
    assert user.display_name == "Ayesha"
    zkt.serial = zkt.confirmed_serial = "terminal-2"
    session.commit()
    assert profile_identity(session, connector, "00111", "terminal-2") == (None, None)

    hikvision_list(session, connector, "terminal-2", f"Imtiaz-{OTHER_CNIC}", "b")
    assert zkt.identity_snapshot_serial == "terminal-2" and zkt.terminal_changed_at is not None
    user, _identity = profile_identity(session, connector, "00111", "terminal-2")
    assert user.display_name == "Imtiaz"
    assert profile_identity(session, connector, "00111", "terminal") == (None, None)
    assert session.scalars(select(CnicChangeJob)).all() == []
    zkt.serial = zkt.confirmed_serial = "terminal"
    session.commit()
    hikvision_list(session, connector, "terminal", f"Ayesha-{CNIC}", "c", number="00222")
    assert [note.device_serial for note in session.scalars(select(IdentityTombstone))] == ["terminal-2"]


# --- The update itself ----------------------------------------------------------------------------

@pytest.mark.parametrize("serial", [SERIAL, NEW_SERIAL])
def test_a_board_whose_machine_add_never_noted(db, clock, serial):
    """The migration leaves it open where nothing says which machine the people came from: they are read anew."""
    board = Board(db, clock, AYESHA)
    before = [user.id for user in board.people()]
    board.zkt.identity_snapshot_serial = None
    db.commit()
    board.beat(serial)
    assert board.names() == [] and len(board.orders()) == 1
    board.list(AYESHA)
    assert [user.id for user in board.people()] == before


MIGRATION = next((Path(__file__).resolve().parents[2] / "apps/add_backend/migrations/versions").glob("*_0067_*.py"))
NEW_COLUMNS = {"identity_snapshot_serial", "terminal_changed_at", "list_wanted_since"}


@pytest.fixture(params=["sqlite", "postgresql"])
def engine(request):
    if request.param == "sqlite":
        engine = create_engine("sqlite+pysqlite:///:memory:", poolclass=StaticPool)
        yield engine
        engine.dispose()
        return
    url = _postgres_url()
    if url is None:
        pytest.skip("Set ADD_SAFE_REPAIR_TEST_DATABASE_URL for PostgreSQL qualification")
    schema = "terminal_change_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(url, connect_args={"options": f"-csearch_path={schema}"})
    try:
        yield engine
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


def load_migration(path):
    spec = spec_from_file_location(f"migration_{path.stem}", path)
    migration = module_from_spec(spec)
    spec.loader.exec_module(migration)
    return migration


def migrate(engine, step):
    with engine.connect() as connection:
        with Operations.context(MigrationContext.configure(connection)):
            getattr(load_migration(MIGRATION), step)()
        connection.commit()


def test_the_migration_notes_the_machine_of_todays_people(db, clock, engine):
    """``db`` only for its settings. The people of every board are those of the release before."""
    def put_on(board, serial, *people, complete=True):
        # The release before: nobody was closed, and the new machine's list was written over the old one's people.
        zkt = board.zkt
        zkt.serial = zkt.expected_serial = zkt.confirmed_serial = zkt.identity_snapshot_serial = serial
        clock.forward(hours=2)
        board.list(*people, complete=complete)
        return clock.at

    Base.metadata.create_all(engine)
    with sessionmaker(engine, autoflush=False, expire_on_commit=False)() as session:
        boards = {name: Board(session, clock, *people, serial=f"MACHINE-{number}", hardware_id=f"00:11:22:33:44:{number}")
                  for number, (name, people) in enumerate({
                      "stayed": [AYESHA, SANA], "moved": [AYESHA, SANA], "moving": [AYESHA], "without CNICs": [IMTIAZ_NO_CNIC],
                      "set up again": [IMTIAZ_NO_CNIC], "CNICs, set up again": [AYESHA], "no list": [], "never seen": [],
                      "moved, no CNICs there": [AYESHA], "back again": [AYESHA], "moving, cut list": [AYESHA],
                      "only cut lists": [],
                  }.items(), start=10)}
        serial = {name: board.zkt.serial for name, board in boards.items()}
        boards["stayed"].beat(serial["stayed"])
        boards["stayed"].list(SANA)
        changed = {"moved": put_on(boards["moved"], "MACHINE-99", IMTIAZ_NO_CNIC, ZARA)}
        boards["moved"].list(ZARA)
        changed["moved, no CNICs there"] = put_on(boards["moved, no CNICs there"], "MACHINE-97", IMTIAZ_NO_CNIC)
        clock.forward(minutes=15)
        boards["moved, no CNICs there"].list(IMTIAZ_NO_CNIC)
        put_on(boards["back again"], "MACHINE-96", ZARA)
        changed["back again"] = put_on(boards["back again"], serial["back again"], AYESHA)
        boards["back again"].list(AYESHA)
        put_on(boards["moving, cut list"], "MACHINE-95", ZARA, complete=False)
        session.execute(text("UPDATE add_zkt_devices SET serial = 'MACHINE-98' WHERE id = :id"), {"id": boards["moving"].zkt.id})
        boards["set up again"].set_up_again()
        boards["CNICs, set up again"].set_up_again()
        boards["only cut lists"].list(IMTIAZ_NO_CNIC, complete=False)
        session.execute(text("UPDATE add_zkt_devices SET serial = 'unknown' WHERE id = :id"), {"id": boards["never seen"].zkt.id})
        session.commit()
        ids = {board.zkt.id: name for name, board in boards.items()}
        orders = {name: len(board.orders()) for name, board in boards.items()}

    def columns():
        return {column["name"] for column in inspect(engine).get_columns("add_zkt_devices")}

    def noted():
        with engine.connect() as connection:
            rows = connection.execute(select(
                ZKTDevice.id, ZKTDevice.identity_snapshot_serial, ZKTDevice.terminal_changed_at, ZKTDevice.list_wanted_since,
            )).all()
            assert all(row.list_wanted_since is None for row in rows)
            arrived = {ids[row.id]: time_utils.ensure_utc(row.terminal_changed_at) for row in rows if row.terminal_changed_at}
            removed = connection.execute(text(
                "SELECT zkt_device_id, user_id, device_serial FROM add_identity_tombstones ORDER BY id")).all()
        return {ids[row[0]]: row[1] for row in rows}, arrived, sorted((ids[row[0]], *row[1:]) for row in removed)

    everything = columns()
    migrate(engine, "downgrade")
    migrate(engine, "downgrade")
    assert columns() == everything - NEW_COLUMNS
    migrate(engine, "upgrade")
    assert columns() == everything
    machines, arrived, removed = noted()
    assert machines == {
        "stayed": serial["stayed"], "moved": "MACHINE-99", "without CNICs": serial["without CNICs"],
        "moved, no CNICs there": "MACHINE-97", "back again": serial["back again"],
        # The history of today's list names its machine: the next heartbeat closes the people of the old one.
        "moving": serial["moving"], "CNICs, set up again": serial["CNICs, set up again"],
        "moving, cut list": serial["moving, cut list"],
        # Nothing tells: the next heartbeat asks for the list anew.
        "set up again": None, "no list": None, "never seen": None, "only cut lists": None,
    }
    assert arrived == changed
    assert removed == [
        ("back again", "1007", serial["back again"]), ("back again", "1008", "MACHINE-96"),
        # Sana was only on the old machine. Imtiaz, removed from the new one, got the entry Ayesha had on the old one.
        ("moved", "1007", "MACHINE-99"), ("moved", "1009", serial["moved"]),
        ("stayed", "1007", serial["stayed"]),
    ]
    migrate(engine, "upgrade")  # a retried deploy
    assert noted() == (machines, arrived, removed)

    with sessionmaker(engine, autoflush=False, expire_on_commit=False)() as session:
        for name, board in boards.items():
            board.db, board.connector = session, session.get(type(board.connector), board.connector.id)
            board.zkt = board.connector.zkt_device
            board.beat({"moving": "MACHINE-98", "moved": "MACHINE-99", "moved, no CNICs there": "MACHINE-97",
                        "moving, cut list": "MACHINE-95"}.get(name, serial[name]))
        # A list is asked for only where the board is on another machine or nothing tells which one its people are from.
        assert {name for name, board in boards.items() if len(board.orders()) > orders[name]} == {
            "moving", "moving, cut list", "set up again", "no list", "never seen", "only cut lists"}
        assert [boards["moved"].names(), boards["moving"].names(), boards["moving"].names("DELETED")] == [["Zara"], [], ["Ayesha"]]


def test_the_migration_follows_the_last_one():
    migration, last = (load_migration(path) for path in (MIGRATION, next(MIGRATION.parent.glob("*_0066_*.py"))))
    assert migration.down_revision == last.revision and len(migration.revision) <= 32
