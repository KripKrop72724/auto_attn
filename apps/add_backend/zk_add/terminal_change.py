"""The people ADD lists for a board belong to the machine they were read from.

ADD keeps one list of people per ESP board. User IDs and UIDs are small numbers
that every attendance machine gives out again, so on another machine the same
number is somebody else. A board that is put on another machine keeps its entry
in ADD, and until this module existed it kept the people as well: a punch of
the new machine could be sent for a person of the old one, and a held punch of
the old machine for a person of the new one.

ADD now notes which machine today's people were read from
(``ZKTDevice.identity_snapshot_serial``) and keeps the two apart:

* A heartbeat that names another machine closes the people at once and orders
  the new machine's list (``note_terminal``). Until it arrives nobody is on the
  list, and punches wait.
* A changed list that arrives while ADD cannot tell which machine the board is
  on is not stored; ADD orders it again with the heartbeat that names the
  machine (``list_must_wait``). Until it is there, a punch that names nobody
  waits too: by its number alone it may be somebody else's (``list_awaited``).
  With the list it gets its person's name (``name_waiting_punches``).
* Punches and removed people of another machine are never matched with today's
  people by their number alone (``of_other_terminal``, ``made_here``,
  ``removed_here``). The ESP, which fills in removed people by itself, is told
  only of those of the machine it is on (``catalog_terminal``).

A machine that restarts, loses its network or gets a newly set up ESP names the
same serial number: nothing here acts. A board that has stored its machine's
serial number turns every other machine away by itself, so its lists never have
to wait (``_refuses_others``). A closed person whose very entry is listed again
is opened again (``opened_again``), so a board that comes back to its machine
finds the people whose entries did not change there in the meantime.

Every page of a Hikvision list names its machine, and another machine's is
refused (``hikvision_profiles``). Hikvision people are therefore not closed
here; only the machine of their list is noted, for the held punches.
"""

from __future__ import annotations

from datetime import datetime, timedelta

from sqlalchemy import and_, func, or_, select, true, update
from sqlalchemy.orm import Session

from zk_add.audit import append_audit
from zk_add.crypto import decrypt_text
from zk_add.models import AttendanceEvent, Connector, DeviceUser, IdentityTombstone, OrdsOutbox, ZKTDevice
from zk_add.time_utils import ensure_utc, utc_now

ACTOR = "system:terminal-change"
# ``DeviceUser.deleted_by`` of the people closed here, followed by their machine's serial number.
CLOSED_BY = "device:terminal-change"
UNKNOWN = "unknown"  # what the ESP writes when it could not read the serial number
# Stands for the serial number of a machine that ADD never learned. No machine has it.
NEVER_NAMED = "never-named"
CONNECTED_STATES = frozenset({"ONLINE", "RECOVERING", "SESSION_REFRESH"})
# The ESP sends a heartbeat every 15 seconds. One this recent still tells which machine the board is on.
HEARTBEAT_FRESH = timedelta(seconds=45)
# A list that ADD cannot place is kept out this long: no fault may keep a list out for good.
# The time starts anew when the board can have been moved in between (``_may_have_moved``, ``note_return``).
LIST_WAIT = timedelta(minutes=2)
# ADD asks for the list this long after ``ZKTDevice.list_wanted_since``, and a later wait starts anew.
# Well above the 15 minutes after which the ESP sends its list anyway. The next list that is stored ends it.
LIST_WANTED = timedelta(hours=1)
# A board that brings its machine's serial number along when it is set up: ADD notes both within this time.
SET_UP_WITH_SERIAL = timedelta(seconds=5)


def readable_serial(value: str | None) -> str | None:
    """A serial number that a machine really gave."""
    text = (value or "").strip()
    return value if text and text.casefold() != UNKNOWN else None


# -- which machine a punch or a removed person belongs to ---------------------


def of_other_terminal(zkt: ZKTDevice | None, serial: str | None, captured_at: datetime | None) -> bool:
    """Whether a punch was made on another machine than the one today's people were read from.

    ``serial`` is the machine that the punch names. One that names none was
    made on another machine when the ESP got it before the board came to
    this one.
    """
    if zkt is None or zkt.identity_snapshot_serial is None:
        return False
    if readable_serial(serial) is not None:
        return serial != zkt.identity_snapshot_serial
    changed = zkt.terminal_changed_at
    return bool(changed and captured_at and ensure_utc(captured_at) < ensure_utc(changed))


def _here(serial, seen_at, zkt: ZKTDevice):
    if zkt.identity_snapshot_serial is None:
        return true()
    unnamed = func.lower(func.trim(func.coalesce(serial, ""))).in_(("", UNKNOWN))
    if zkt.terminal_changed_at is not None:
        unnamed = and_(unnamed, seen_at >= zkt.terminal_changed_at)
    return or_(serial == zkt.identity_snapshot_serial, unnamed)


def made_here(zkt: ZKTDevice):
    """SQL: punches of the machine today's people were read from."""
    return _here(AttendanceEvent.device_serial, AttendanceEvent.captured_at, zkt)


def removed_here(zkt: ZKTDevice):
    """SQL: people removed from the machine today's people were read from."""
    return _here(IdentityTombstone.device_serial, IdentityTombstone.created_at, zkt)


def not_closed_elsewhere(zkt: ZKTDevice):
    """SQL: leaves out people closed on another machine; their numbers are free on this one."""
    return or_(
        DeviceUser.deleted_by.is_(None),
        DeviceUser.deleted_by.not_like(f"{CLOSED_BY}:%"),
        DeviceUser.deleted_by.in_([_closed_by(zkt.identity_snapshot_serial), _closed_by(None)]),
    )


def _closed_by(serial: str | None) -> str:
    return f"{CLOSED_BY}:{serial or NEVER_NAMED}"[:120]


def closed_on(user: DeviceUser) -> str | None:
    """The machine that the board left when this person was closed; None for everybody else."""
    mark = f"{CLOSED_BY}:"
    return user.deleted_by[len(mark):] if (user.deleted_by or "").startswith(mark) else None


def can_be_of(user: DeviceUser, event: AttendanceEvent, removed_from: str | None) -> bool:
    """False when the person left one machine and the punch was made on another.

    ``removed_from``: the machine in the person's removal note, if there is one.
    """
    closed = closed_on(user)
    machine = readable_serial(removed_from if closed is None else closed)
    if machine not in (None, NEVER_NAMED) and readable_serial(event.device_serial) is not None:
        return event.device_serial == machine
    return closed is None or ensure_utc(event.captured_at) < ensure_utc(user.deleted_at)


# -- which machine the board is on --------------------------------------------


def set_up_since_seen(connector: Connector) -> bool:
    """The board was set up again and has not been seen on a machine since."""
    set_up = connector.last_onboarded_at
    seen = connector.zkt_device.last_online_at if connector.zkt_device is not None else None
    return bool(set_up and (seen is None or ensure_utc(seen) < ensure_utc(set_up)))


def in_doubt(connector: Connector) -> bool:
    """ADD cannot tell whether the board is still on the machine today's people were read from."""
    zkt = connector.zkt_device
    return set_up_since_seen(connector) or bool(
        zkt is not None and zkt.identity_snapshot_serial is not None and zkt.serial != zkt.identity_snapshot_serial
    )


def catalog_terminal(connector: Connector) -> str | None:
    """Whose removed people the ESP is told of; None while that is not known.

    When this changes, the ESP must be told anew.
    """
    zkt = connector.zkt_device
    return None if zkt is None or in_doubt(connector) else zkt.identity_snapshot_serial or UNKNOWN


def _wanted(zkt: ZKTDevice, now: datetime) -> bool:
    return bool(zkt.list_wanted_since and now - ensure_utc(zkt.list_wanted_since) <= LIST_WANTED)


def list_awaited(zkt: ZKTDevice) -> bool:
    """ADD knows of a newer list than the one it has: a number may be somebody else's by now."""
    return zkt.list_wanted_since is not None


def of_board_awaiting_its_list():
    """SQL: punches of a board whose newer list ADD does not have yet."""
    return select(ZKTDevice.id).where(
        ZKTDevice.id == AttendanceEvent.zkt_device_id, ZKTDevice.list_wanted_since.is_not(None),
    ).exists()


def _connected_here(connector: Connector, zkt: ZKTDevice, now: datetime) -> bool:
    """The last heartbeat said that the board is on the machine today's people belong to."""
    return bool(
        zkt.connection_state in CONNECTED_STATES
        and zkt.last_online_at and now - ensure_utc(zkt.last_online_at) <= HEARTBEAT_FRESH
        and not in_doubt(connector)
    )


def note_terminal(
    session: Session, *, connector: Connector, zkt: ZKTDevice, reported: str | None,
    seen_before: bool, now: datetime,
) -> None:
    """A heartbeat was stored: close the people read from another machine than the one it names.

    ``seen_before``: the board was on a machine at an earlier heartbeat.
    """
    if connector.firmware_family == "hikvision":
        return
    serial, former = readable_serial(reported), zkt.identity_snapshot_serial
    if serial is not None and serial != former:
        zkt.identity_snapshot_serial = serial
        # Whatever a new board sent before its first heartbeat came from its first machine.
        if former is not None or seen_before:
            _close_people(session, connector=connector, zkt=zkt, former=former, now=now)
    if _wanted(zkt, now) and _connected_here(connector, zkt, now):
        _order_list(session, connector=connector, now=now)


def _close_people(
    session: Session, *, connector: Connector, zkt: ZKTDevice, former: str | None, now: datetime,
) -> None:
    session.flush()  # sessions here do not flush by themselves
    closed = session.execute(
        update(DeviceUser)
        .where(DeviceUser.zkt_device_id == zkt.id, DeviceUser.lifecycle_state == "ACTIVE")
        .values(
            present=False, lifecycle_state="DELETED", deleted_at=now, deleted_by=_closed_by(former),
            row_version=DeviceUser.row_version + 1, updated_at=now,
        )
        .execution_options(synchronize_session="fetch")
    ).rowcount
    zkt.terminal_changed_at = zkt.list_wanted_since = now
    zkt.snapshot_complete = zkt.identity_snapshot_stable = False
    zkt.identity_snapshot_state_hash = None  # the former machine's list, should it come again, is not this one's
    append_audit(
        session, actor=ACTOR, action="TERMINAL_CHANGED_PEOPLE_CLOSED",
        target_type="connector", target_id=connector.connector_id, outcome="SUCCEEDED",
        before={"serial": former}, after={"serial": zkt.identity_snapshot_serial, "closed_people": closed},
    )


def _order_list(session: Session, *, connector: Connector, now: datetime) -> None:
    """Ask the ESP for its list, at most once in five minutes. It gets the order after this heartbeat."""
    from zk_add.redundancy import command_refusal
    from zk_add.service import create_command

    if command_refusal(connector, "REFRESH_USERS") is None:
        create_command(
            session, connector=connector, command_type="REFRESH_USERS",
            payload={}, expected_state={}, desired_state={},
            idempotency_key=f"people-of-terminal:{connector.id}:{int(now.timestamp()) // 300}",
            # Long enough for a big machine that is busy when the order arrives.
            actor=ACTOR, expires_in_seconds=600,
        )


# -- a list arrives -----------------------------------------------------------


def note_list_terminal(zkt: ZKTDevice, serial: str | None) -> bool:
    """A Hikvision list names its machine. True when the people until now were read from another."""
    former = zkt.identity_snapshot_serial
    if serial is None or serial == former:
        return False
    zkt.identity_snapshot_serial = serial
    if former is None:
        return False
    zkt.terminal_changed_at = utc_now()
    return True


def _refuses_others(connector: Connector, zkt: ZKTDevice) -> bool:
    """The board has stored this machine's serial number since it was last set up.

    Its firmware then ends the connection to every other machine before it
    reads anything there, so its list can only be this machine's.
    """
    set_up, stored = connector.last_onboarded_at, zkt.serial_confirmed_at
    return bool(
        zkt.terminal_binding_state == "CONFIRMED" and zkt.expected_serial == zkt.identity_snapshot_serial
        and set_up and stored and ensure_utc(set_up) <= ensure_utc(stored) + SET_UP_WITH_SERIAL
    )


def list_must_wait(*, connector: Connector, zkt: ZKTDevice, state_hash: str) -> bool:
    """True when this changed list may be another machine's and ADD cannot tell yet.

    The ESP sends its list as soon as it has read it; the heartbeat that names
    the machine may follow seconds later. Such a list is not stored. ADD notes
    that it wants one and orders it with that heartbeat.
    """
    now = utc_now()
    if (
        connector.firmware_family == "hikvision"
        or zkt.identity_snapshot_serial is None
        or zkt.last_online_at is None  # a new board: there was no other machine
        or state_hash == zkt.identity_snapshot_state_hash
        or _refuses_others(connector, zkt)
        or _connected_here(connector, zkt, now)
    ):
        return False
    if not _wanted(zkt, now) or _may_have_moved(connector, zkt, now):
        zkt.list_wanted_since = now
    return now - ensure_utc(zkt.list_wanted_since) <= LIST_WAIT


def _may_have_moved(connector: Connector, zkt: ZKTDevice, now: datetime) -> bool:
    """The board can be on another machine by now than when ADD began to want the list.

    Then this is a new doubt, and the wait starts anew: the board was set up
    again, or it lost its machine for longer than the wait. A shorter break
    counts only while ADD has no list of a new machine yet: the board may be
    back on the former one. Elsewhere a link that breaks after every heartbeat
    would keep a changed list out for as long as it does.
    """
    since, seen = ensure_utc(zkt.list_wanted_since), ensure_utc(zkt.last_online_at)
    if connector.last_onboarded_at and ensure_utc(connector.last_onboarded_at) >= since:
        return True
    without_its_list = (
        zkt.terminal_changed_at is not None and zkt.identity_snapshot_state_hash is None
        and zkt.serial == zkt.identity_snapshot_serial
    )
    return seen >= since and (without_its_list or now - seen > LIST_WAIT)


def note_return(connector: Connector, now: datetime) -> None:
    """The board's link to ADD is back. After a longer absence the board can be on another machine.

    What ADD was waiting for says nothing about that, so the next changed list
    starts a new wait. Punches that wait for a list go on waiting.
    """
    zkt, seen = connector.zkt_device, connector.last_seen_at
    if zkt and seen and _wanted(zkt, now) and now - ensure_utc(seen) > LIST_WAIT:
        zkt.list_wanted_since = ensure_utc(zkt.list_wanted_since) - LIST_WANTED  # too long ago for ``_wanted``


def opened_again(session: Session, zkt: ZKTDevice, users) -> dict[str, DeviceUser]:
    """People closed by ``note_terminal`` whose very entry these listed users are, by UID.

    The same UID, user ID and name on the machine, and the same machine or a
    CNIC that says it is the same person. The entry is opened instead of
    written anew, so approvals and punches that refer to it stay valid and
    nobody is shown as newly added.
    """
    if zkt.terminal_changed_at is None or not users:
        return {}
    listed = {(user.uid, user.user_id): user.name for user in users}
    return {
        person.uid: person
        for person in session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.lifecycle_state == "DELETED",
                DeviceUser.deleted_by.like(f"{CLOSED_BY}:%"),
                or_(
                    DeviceUser.cnic_lookup_hash.is_not(None),
                    DeviceUser.deleted_by == _closed_by(zkt.identity_snapshot_serial),
                ),
            ).order_by(DeviceUser.id)
        ).all()
        if (person.uid, person.user_id) in listed
        and listed[(person.uid, person.user_id)] == (decrypt_text(person.machine_name_encrypted) or "")
    }


def name_waiting_punches(session: Session, zkt: ZKTDevice, people: list[DeviceUser], since: datetime) -> None:
    """The awaited list is here: punches made since the last one get the name their number has on it.

    Every other punch gets its name when it arrives. Without one only the
    number would count, however late it is given to a new colleague. Where the
    number changed hands while ADD waited, an older punch gets the new holder's
    name: that too keeps it from whoever has the number after that.
    """
    holders = {person.user_id: person for person in people}
    for punch in session.scalars(
        select(AttendanceEvent).where(
            AttendanceEvent.zkt_device_id == zkt.id,
            made_here(zkt),
            AttendanceEvent.device_event_time >= since,
            AttendanceEvent.received_at >= since,
            AttendanceEvent.oracle_confirmed_at.is_(None),
            AttendanceEvent.captured_cnic_lookup_hash.is_(None),
            or_(AttendanceEvent.display_name.is_(None), AttendanceEvent.display_name == ""),
            # One that Oracle is being asked about right now goes out as it was approved.
            ~select(OrdsOutbox.id).where(
                OrdsOutbox.attendance_event_id == AttendanceEvent.id, OrdsOutbox.status == "IN_FLIGHT",
            ).exists(),
        ).with_for_update(skip_locked=True)  # one that is being released right now needs no name
    ):
        holder = holders.get(punch.user_id)
        if holder is not None and punch.uid in (None, "", holder.uid):
            punch.display_name = holder.display_name


def gone_meanwhile(
    session: Session, zkt: ZKTDevice, users, previous_list_at: datetime | None,
) -> list[DeviceUser]:
    """People closed by ``note_terminal`` who are not on their own machine any more.

    The first complete list after the closing shows it. They were removed like
    anybody else whom a complete list leaves out: without that, a held punch
    of theirs could go to the next holder of the number.
    """
    changed = zkt.terminal_changed_at
    if changed is None or (previous_list_at and ensure_utc(previous_list_at) >= ensure_utc(changed)):
        return []
    listed = {(user.uid, user.user_id, user.name) for user in users}
    return [
        person
        for person in session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.deleted_by.in_([_closed_by(zkt.identity_snapshot_serial), _closed_by(None)]),
            ).order_by(DeviceUser.id)
        ).all()
        if (person.uid, person.user_id, decrypt_text(person.machine_name_encrypted) or "") not in listed
    ]
