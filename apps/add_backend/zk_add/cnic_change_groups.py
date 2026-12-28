"""Past CNICs: which punches still carry an older CNIC of a person, and whose they are.

docs/cnic-change.md and docs/cnic-change-leftovers.md (rules 2 and 3) are the
contract; zk_add/cnic_change.py corrects what is started here.

A group is (older CNIC, terminal serial, terminal user ID). For the groups of
the person's own user ID on this machine (``THIS_MACHINE``) only the name is
compared: another one has to be confirmed. All others (``OTHER_MACHINE``, also
this machine under another user ID), and every group of a typed CNIC, may
belong to somebody else, so they are checked:

* blocked, and never started: HR has an employee with the older CNIC, Oracle
  could not be asked, somebody with another name has it on a machine today, or
  the operator's last answer for those punches was "a different person";
* to be confirmed by the operator: the name on the punches is another one, no
  name is known, they were made under another user ID, somebody with another
  name has the older CNIC on a board that was removed from ADD, or whoever has
  that user ID on that machine today has a third CNIC.

The checks run when the groups are listed and again, on fresh data, when one
is started. This module never talks to Oracle and never waits for it: the API
asks (``Listing.questions``) while no transaction is open and hands the
answers back in. No answer always means blocked.

A punch sent by a direct release keeps no CNIC in the dashboard. It counts to
the CNIC that release sent to Oracle (models.SENT_CNIC_HASH_SQL).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime
import hashlib
import hmac
import json
import re

from sqlalchemy import String, and_, case, func, literal_column, or_, select
from sqlalchemy.orm import Session, aliased

from zk_add import cnic_change as cc
from zk_add.attendance_release_safety import NAME_SAME, NAME_SHORTER, name_check
from zk_add.crypto import cnic_lookup, decrypt_json, encrypt_cnic, format_cnic, normalize_cnic
from zk_add.models import (
    SENT_CNIC_HASH_SQL,
    AttendanceEvent,
    AttendanceForceReleaseDecision as Decision,
    AuditEvent,
    CnicChangeJob as Job,
    Connector,
    DeviceUser,
    ZKTDevice,
)
from zk_add.ords_states import ORDS_ACKNOWLEDGED_STATUSES
from zk_add.settings import settings
from zk_add.terminal_change import in_doubt
from zk_add.time_utils import ensure_utc, utc_now


THIS_MACHINE = "THIS_MACHINE"
OTHER_MACHINE = "OTHER_MACHINE"
NAME_DIFFERS = "NAME_DIFFERS"
NAME_UNKNOWN = "NAME_UNKNOWN"
OTHER_USER_ID = "OTHER_USER_ID"
OTHER_CNIC = "OTHER_CNIC"
MACHINE_IN_DOUBT = "CNIC_CHANGE_MACHINE_IN_DOUBT"
MACHINE_IN_DOUBT_TEXT = (
    "The dashboard is not sure which machine this device is on right now. "
    "Wait until it has read the people of that machine, then open Past CNICs again."
)
# Not the serial of a machine: punches with one of these cannot be told apart by machine.
NO_SERIAL = ("", "unknown")
READ_CHUNK = 500
# A row this session already holds is filled again from the database.
FRESH = {"populate_existing": True}
# "<expiry>.<signature><seal>", and for a typed CNIC ".<that CNIC, encrypted>": the
# dashboard may know no punch and no change that names a typed CNIC. The seal
# stands for what the operator was asked to check (``Group.seal``).
_TOKEN = re.compile(r"([0-9]{1,12})\.([0-9a-f]{64})([0-9a-f]{16})(?:\.([A-Za-z0-9_=-]{1,120}))?")
# The CNIC (lookup hash) a direct release sent: exactly the text of its index.
_SENT = literal_column(SENT_CNIC_HASH_SQL, String)


@dataclass(eq=False)
class Group:
    kind: str
    serial: str | None
    user_id: str
    cnic_hash: str
    typed: bool = False
    total: int = 0
    released: int = 0
    first_at: datetime | None = None
    last_at: datetime | None = None
    names: set[str] = field(default_factory=set, repr=False)
    cnic: str | None = field(default=None, repr=False)
    last4: str | None = field(default=None, repr=False)
    device_name: str | None = None
    connector_id: str | None = None
    also_change_there: bool = False
    blocked: str | None = None  # By the dashboard's own records; Oracle's answer comes on top.
    held_by: str | None = field(default=None, repr=False)  # Who has the older CNIC today, and where.
    reasons: list[str] = field(default_factory=list)
    confirm_text: str | None = field(default=None, repr=False)
    asked_about: list[str] = field(default_factory=list, repr=False)  # Every name behind the reasons.
    board: int | None = None
    board_at: datetime | None = None

    @property
    def checked(self) -> bool:
        """True when these punches may be somebody else's."""
        return self.kind == OTHER_MACHINE or self.typed

    def add(self, count: int, first_at: datetime, last_at: datetime, board: int, name: str | None) -> None:
        first_at, last_at = ensure_utc(first_at), ensure_utc(last_at)
        self.total += count
        self.first_at = min(self.first_at or first_at, first_at)
        self.last_at = max(self.last_at or last_at, last_at)
        if self.board_at is None or last_at > self.board_at:
            self.board, self.board_at = board, last_at
        if name and name.strip():
            self.names.add(name)

    @property
    def seal(self) -> str:
        """The reasons and names the operator has to check. A tick counts only for these."""
        return _signed("cnic-change-confirm-v1", self.reasons, self.asked_about, self.confirm_text)[:16]

    def blocked_text(self, code: str) -> str:
        if code == "OLD_CNIC_IN_USE" and self.held_by:
            return f"{self.held_by}, so these punches may be that person's."
        return cc.ERROR_TEXT[code]

    def refusal(self, oracle: dict[str, dict]) -> str | None:
        """Why this group can never be started, if there is a reason."""
        if not self.checked:
            return None
        if self.blocked:
            return self.blocked
        in_hr = (oracle.get(self.cnic_hash) or {}).get("old_cnic_in_hr")
        if in_hr is True:
            return "OLD_CNIC_IN_HR"
        return None if in_hr is False else "ORACLE_NOT_ASKED"


@dataclass
class Listing:
    """The groups of one person. Read from the database once; needs no session after that."""

    user_key: str
    user_id: str
    target_hash: str | None
    target: str | None = field(repr=False)
    groups: list[Group] = field(default_factory=list)
    typed: str | None = field(default=None, repr=False)

    def questions(self, *, every: bool = False) -> list[tuple[str, str]]:
        """The older CNICs Oracle has to be asked about: (lookup hash, encrypted).

        Not one whose groups are all blocked already, unless ``every``.
        """
        if self.target is None:
            return []
        asked = {
            group.cnic_hash: group.cnic
            for group in self.groups
            if group.checked and group.cnic and (every or not group.blocked)
        }
        return [(cnic_hash, encrypt_cnic(cnic)) for cnic_hash, cnic in asked.items()]

    def token(self, group: Group, expires: int, sealed: str | None = None) -> str:
        """What starts this group. It holds no CNIC and no lookup hash that can be read.

        ``sealed`` is a typed CNIC, encrypted.
        """
        seal = group.seal
        signature = _sign_group(
            self.user_key, self.user_id, group.kind, group.serial, group.user_id,
            group.cnic_hash, self.target_hash, expires, typed=group.typed, seal=seal,
        )
        return f"{expires}.{signature}{seal}" + (f".{sealed}" if group.typed else "")

    def rows(self, oracle: dict[str, dict] | None = None, *, now: datetime | None = None) -> list[dict]:
        """The groups as the API answers them. ``oracle`` is what Oracle said, by lookup hash."""
        oracle = oracle or {}
        expires = int(ensure_utc(now or utc_now()).timestamp()) + cc.GROUP_TOKEN_SECONDS
        sealed = encrypt_cnic(self.typed)
        rows = []
        for group in self.groups:
            names = sorted(group.names)
            blocked = group.refusal(oracle)
            rows.append({
                "kind": group.kind,
                "machine": {
                    "serial": group.serial,
                    "device_name": group.device_name,
                    "connector_id": group.connector_id,
                },
                "user_id": group.user_id,
                "cnic_masked": format_cnic(group.cnic) or cc.masked(group.last4),
                "total": group.total,
                "released": group.released,
                "first_at": cc._iso(group.first_at),
                "last_at": cc._iso(group.last_at),
                "display_name": names[-1] if names else None,
                "other_name": names[0] if len(names) > 1 else None,
                # Oracle is asked about every delivered punch of the group, also
                # the ones the dashboard does not have under this CNIC.
                "asks_oracle": True,
                "oracle_rows": (
                    (oracle.get(group.cnic_hash) or {}).get("old_cnic_rows") if group.typed else None
                ),
                "also_change_there": group.also_change_there and not blocked,
                "blocked": {"code": blocked, "text": group.blocked_text(blocked)} if blocked else None,
                "confirm": (
                    {"reasons": list(group.reasons), "text": group.confirm_text}
                    if group.reasons and not blocked else None
                ),
                "group_token": self.token(group, expires, sealed),
            })
        return rows


# --------------------------------------------------------------------------
# Finding the groups
# --------------------------------------------------------------------------


def _elsewhere(user: DeviceUser, zkt: ZKTDevice, *, other_ids: bool):
    """Punches made on any other machine; with ``other_ids`` also on this one under another user ID.

    Never punches without a serial: nobody can say which machine they are from.
    """
    known = AttendanceEvent.device_serial.not_in(NO_SERIAL)  # Never true for a missing serial.
    if not zkt.serial:
        return known
    other = AttendanceEvent.device_serial != zkt.serial
    return and_(known, or_(other, AttendanceEvent.user_id != user.user_id) if other_ids else other)


def _released_punches():
    """The condition for a punch a direct release sent, which kept no CNIC itself.

    Only its newest release counts, and only when Oracle has the punch or it
    is on its way there.
    """
    newer = aliased(Decision)
    return and_(
        AttendanceEvent.cnic_lookup_hash.is_(None),
        or_(
            AttendanceEvent.oracle_confirmed_at.is_not(None),
            AttendanceEvent.ords_status.in_(tuple(cc.DELIVERED_STATUSES | cc.SENDING_STATUSES)),
        ),
        ~select(newer.id)
        .where(newer.attendance_event_id == Decision.attendance_event_id, newer.id > Decision.id)
        .exists(),
    )


def _payloads(session: Session, decision_ids: list[int]) -> dict[int, dict]:
    """What these direct releases sent to Oracle. One that cannot be read is left out."""
    found: dict[int, dict] = {}
    for start in range(0, len(decision_ids), READ_CHUNK):
        for decision_id, payload in session.execute(
            select(Decision.id, Decision.payload_encrypted)
            .where(Decision.id.in_(decision_ids[start:start + READ_CHUNK]))
        ):
            try:
                found[decision_id] = decrypt_json(payload)
            except Exception:
                continue
    return found


class _Finder:
    """Collects the punches of one person's groups."""

    def __init__(self, session: Session, user: DeviceUser, zkt: ZKTDevice, typed: str | None) -> None:
        self.session, self.user, self.zkt, self.typed = session, user, zkt, typed
        self.groups: dict[tuple, Group] = {}

    def group(self, kind: str, cnic_hash: str, serial: str | None, user_id: str) -> Group:
        if kind == THIS_MACHINE:  # By the machine as it is known today; its punches may lack a serial.
            serial, user_id = self.zkt.serial, self.user.user_id
        return self.groups.setdefault(
            (kind, cnic_hash, serial, user_id),
            Group(kind, serial, user_id, cnic_hash, typed=self.typed is not None, cnic=self.typed),
        )

    def saved(self, kind: str, *conditions) -> None:
        """Punches that carry the older CNIC."""
        event = AttendanceEvent
        for cnic_hash, serial, user_id, board, name, total, first_at, last_at, last4, encrypted in (
            self.session.execute(
                select(
                    event.cnic_lookup_hash, event.device_serial, event.user_id, event.connector_id,
                    event.display_name, func.count(event.id), func.min(event.device_event_time),
                    func.max(event.device_event_time), func.max(event.cnic_last4),
                    # Any ciphertext of the group reads as the same CNIC: the
                    # group key is its lookup hash.
                    func.max(event.cnic_encrypted),
                )
                .where(*conditions, event.cnic_lookup_hash.is_not(None), event.cnic_encrypted.is_not(None))
                .group_by(
                    event.cnic_lookup_hash, event.device_serial, event.user_id, event.connector_id,
                    event.display_name,
                )
            ).all()
        ):
            group = self.group(kind, cnic_hash, serial, user_id)
            group.add(int(total), first_at, last_at, board, name)
            group.last4 = group.last4 or last4
            self.name_cnic(group, cc._readable(encrypted))

    def released(self, kind: str, *conditions) -> None:
        """Punches a direct release sent to Oracle with the older CNIC."""
        event = AttendanceEvent
        rows = self.session.execute(
            select(
                Decision.id, _SENT, event.device_serial, event.user_id, event.connector_id,
                event.display_name, event.device_event_time,
            )
            .join(event, event.id == Decision.attendance_event_id)
            .where(_released_punches(), _SENT.is_not(None), *conditions)
        ).all()
        nameless: dict[int, Group] = {}
        samples: dict[int, Group] = {}
        for decision_id, cnic_hash, serial, user_id, board, name, moment in rows:
            group = self.group(kind, cnic_hash, serial, user_id)
            group.add(1, moment, moment, board, name)
            group.released += 1
            if not (name and name.strip()):
                nameless[decision_id] = group
            elif not group.cnic and group not in samples.values():
                samples[decision_id] = group  # One is enough to read the CNIC that was sent.
        for decision_id, payload in _payloads(self.session, [*nameless, *samples]).items():
            # A punch without a name of its own: the name that was sent with it.
            group, name = nameless.get(decision_id), payload.get("employee_name")
            if group is not None and isinstance(name, str) and name.strip():
                group.names.add(name)
            self.name_cnic(
                group or samples[decision_id], normalize_cnic(str(payload.get("cnic") or ""))
            )

    @staticmethod
    def name_cnic(group: Group, cnic: str | None) -> None:
        if not group.cnic and cnic and cnic_lookup(cnic) == group.cnic_hash:
            group.cnic = cnic


def _same_person_cnics(session: Session, target_hash: str) -> dict[str, str | None]:
    """The older CNICs an operator said belong to the person with this CNIC, on any machine.

    Followed back to the first one: when A was corrected to B and B to C, the
    person with C is the one with A. ``_check`` decides what may be started.
    """
    found: dict[str, str | None] = {}
    followed: set[str] = set()
    newer = {target_hash}
    while newer:
        followed |= newer
        for job in session.scalars(
            select(Job).where(Job.decision == "UPDATE", Job.new_cnic_lookup_hash.in_(newer))
        ).all():
            old = job.old_cnic_lookup_hash
            found[old] = found.get(old) or cc._readable(job.old_cnic_encrypted)
            for value in cc._coverage(job):
                found.setdefault(value, None)
        newer = set(found) - followed
    found.pop(target_hash, None)
    return found


def find_groups(session: Session, user: DeviceUser, *, typed: str | None = None) -> Listing:
    """Every group of this person, or only those of the CNIC the operator typed.

    By indexes only: the person's own punches by the terminal user ID, all
    others by the CNIC (the one saved on the punch, or the one a direct
    release sent).
    """
    zkt = cc._user_terminal(session, user)
    target_hash = user.cnic_lookup_hash or None
    listing = Listing(
        user_key=user.user_key, user_id=user.user_id, target_hash=target_hash,
        target=cc._readable(user.cnic_encrypted) if target_hash else None, typed=typed,
    )
    finder = _Finder(session, user, zkt, typed)
    own = cc._terminal_punches(user.user_id, zkt.serial, zkt.id)
    wanted: dict[str, str | None] = {}
    if typed is not None:
        typed_hash = cnic_lookup(typed)
        wanted = {typed_hash: typed}
        finder.group(THIS_MACHINE, typed_hash, None, "")  # Always one row for this machine.
        finder.saved(THIS_MACHINE, own, AttendanceEvent.cnic_lookup_hash == typed_hash)
        finder.released(THIS_MACHINE, own, _SENT == typed_hash)
    else:
        finder.saved(THIS_MACHINE, own, *(
            [AttendanceEvent.cnic_lookup_hash != target_hash] if target_hash else []
        ))
        finder.released(THIS_MACHINE, own, *([_SENT != target_hash] if target_hash else []))
        if target_hash and user.lifecycle_state == "ACTIVE":
            wanted = _same_person_cnics(session, target_hash)
    if wanted:
        others = _elsewhere(user, zkt, other_ids=True)
        finder.saved(OTHER_MACHINE, others, AttendanceEvent.cnic_lookup_hash.in_(list(wanted)))
        finder.released(OTHER_MACHINE, others, _SENT.in_(list(wanted)))
    for group in finder.groups.values():
        finder.name_cnic(group, wanted.get(group.cnic_hash))
    listing.groups = sorted(
        finder.groups.values(),
        key=lambda group: (
            group.kind == OTHER_MACHINE, -(group.last_at.timestamp() if group.last_at else 0),
        ),
    )
    _name_machines(session, zkt, listing.groups)
    _check(session, user, zkt, listing)
    return listing


def _name_machines(session: Session, zkt: ZKTDevice, groups: list[Group]) -> None:
    from zk_add.device_names import device_code

    wanted = {zkt.connector_id, *(group.board for group in groups if group.board is not None)}
    boards = {board.id: board for board in session.scalars(select(Connector).where(Connector.id.in_(wanted)))}
    for group in groups:
        # For another machine: the board that captured its newest punch.
        board = boards.get(zkt.connector_id if group.kind == THIS_MACHINE else group.board)
        if board is not None:
            group.device_name, group.connector_id = device_code(board) or None, board.connector_id


# --------------------------------------------------------------------------
# Whose punches are they?
# --------------------------------------------------------------------------


def _same_name(saved: str | None, user: DeviceUser, *cnics: str | None) -> bool:
    """The same name, or the same name written shorter.

    Digits typed after a name must be the start of the person's CNIC of today
    or of the older one: any other digits are somebody else's.
    """
    return any(
        name_check(saved, user.display_name, current_cnic=cnic) in (NAME_SAME, NAME_SHORTER)
        for cnic in [cnic for cnic in cnics if cnic] or [None]
    )


def _linked_answers(session: Session, cnics: set[str]) -> list[Job]:
    """Every answer about these CNICs, and about those they are linked to, to the end.

    A CNIC may have been corrected again and again since "a different person"
    was answered: each correction in between is a link that leads to it.
    """
    found: dict[int, Job] = {}
    known: set[str] = set()
    while cnics:
        known |= cnics
        jobs = session.scalars(
            select(Job).where(
                Job.decision.in_(("UPDATE", "KEEP")),
                or_(Job.old_cnic_lookup_hash.in_(cnics), Job.new_cnic_lookup_hash.in_(cnics)),
            ),
            execution_options=FRESH,
        ).all()
        found.update({job.id: job for job in jobs})
        cnics = {
            cnic for job in jobs
            for cnic in (job.old_cnic_lookup_hash, job.new_cnic_lookup_hash, *cc._coverage(job))
        } - known
    return list(found.values())


def _different_people(session: Session, zkt: ZKTDevice, listing: Listing, groups: list[Group]) -> set[int]:
    """The groups (by their place in ``groups``) an operator's answer keeps from this person.

    The last answer for that serial and user ID was "a different person"; or,
    over every machine, the newest answers say that the older CNIC and the
    person's CNIC of today are two people. (An answer a newer one contradicts
    does not count: cnic_change._People.)
    """
    serials = {group.serial for group in groups if group.serial}
    answers = session.scalars(
        select(Job).where(
            Job.decision.in_(("UPDATE", "KEEP")),
            or_(
                Job.terminal_serial.in_(serials),
                Job.zkt_device_id == zkt.id,
                Job.punch_sources.is_not(None),
            ),
        ),
        execution_options=FRESH,
    ).all()
    people = cc._People(
        _linked_answers(session, {group.cnic_hash for group in groups} | {listing.target_hash})
    )
    newest_first = sorted(answers, key=cc._answered_at, reverse=True)
    apart = set()
    for place, group in enumerate(groups):
        last = next(
            (
                job for job in newest_first
                if (group.serial, group.user_id) in cc.sources_of(job)
                # Without a serial only the changes of this very board are about this machine.
                and (group.serial or job.zkt_device_id == zkt.id)
            ),
            None,
        )
        if (last is not None and last.decision == "KEEP") or people.apart(
            group.cnic_hash, listing.target_hash
        ):
            apart.add(place)
    return apart


def _people_with_these_ids(
    session: Session, user: DeviceUser, groups: list[Group],
) -> dict[tuple[str, str], list[tuple[str, str]]]:
    """Who has the user IDs of other machines' groups there today: (name, CNIC) by (serial, user ID)."""
    found: dict[tuple[str, str], list[tuple[str, str]]] = {}
    places = {(group.serial, group.user_id) for group in groups if group.kind == OTHER_MACHINE}
    if places:
        for serial, user_id, name, cnic_hash in session.execute(
            select(ZKTDevice.serial, DeviceUser.user_id, DeviceUser.display_name, DeviceUser.cnic_lookup_hash)
            .join(ZKTDevice, ZKTDevice.id == DeviceUser.zkt_device_id)
            .where(
                ZKTDevice.serial.in_({serial for serial, _user_id in places}),
                DeviceUser.user_id.in_({user_id for _serial, user_id in places}),
                DeviceUser.lifecycle_state == "ACTIVE",
                DeviceUser.cnic_lookup_hash.is_not(None),
                DeviceUser.id != user.id,
            )
        ):
            found.setdefault((serial, user_id), []).append((name, cnic_hash))
    return found


def _check(session: Session, user: DeviceUser, zkt: ZKTDevice, listing: Listing) -> None:
    """Block, or ask to confirm, every group that may be somebody else's."""
    if not listing.target_hash:
        return
    for group in listing.groups:
        if not group.checked:
            # Under the person's own user ID, but they may be of whoever had
            # that ID before. Only the name tells.
            _ask_to_confirm(user, group, listing.target)
    groups = [group for group in listing.groups if group.checked]
    if not groups:
        return
    # The people of a board that was removed from ADD stay on record, and nobody
    # can change their CNIC any more: such a person never blocks for good.
    removed = or_(Connector.removed_at.is_not(None), Connector.active.is_(False))
    holders = session.execute(
        select(DeviceUser, ZKTDevice.serial, removed, Connector)
        .outerjoin(ZKTDevice, ZKTDevice.id == DeviceUser.zkt_device_id)
        .outerjoin(Connector, Connector.id == ZKTDevice.connector_id)
        .where(
            DeviceUser.cnic_lookup_hash.in_({group.cnic_hash for group in groups}),
            DeviceUser.lifecycle_state == "ACTIVE",
            DeviceUser.id != user.id,
        ),
        execution_options=FRESH,
    ).all()
    different = _different_people(session, zkt, listing, groups)
    with_these_ids = _people_with_these_ids(session, user, groups)
    for place, group in enumerate(groups):
        having_it, had_it = [], []
        for holder, serial, gone, board in holders:
            if holder.cnic_lookup_hash == group.cnic_hash:
                (had_it if gone else having_it).append((holder, serial, board))
        others, had_by = (
            [
                holder.display_name for holder, _serial, _board in some
                if not _same_name(holder.display_name, user, listing.target, group.cnic)
            ]
            for some in (having_it, had_it)
        )
        if others:
            group.blocked = "OLD_CNIC_IN_USE"
            group.held_by = _held_by(next(
                (holder, board) for holder, _serial, board in having_it
                if not _same_name(holder.display_name, user, listing.target, group.cnic)
            ))
        elif place in different:
            group.blocked = "DIFFERENT_PERSON"
        # The same person (somebody with another name blocks the group) still has
        # the older CNIC on that machine: new punches there go on arriving under
        # it until it is changed there too.
        group.also_change_there = group.kind == OTHER_MACHINE and any(
            serial == group.serial for _holder, serial, _board in having_it
        )
        _ask_to_confirm(user, group, listing.target, had_by=had_by, id_of=[
            name for name, cnic_hash in with_these_ids.get((group.serial, group.user_id), ())
            if cnic_hash not in (group.cnic_hash, listing.target_hash)
        ])


def _held_by(found: tuple[DeviceUser, Connector | None]) -> str:
    from zk_add.device_names import device_code

    holder, board = found
    name = (holder.display_name or "").strip() or "Someone without a name"
    place = (device_code(board) if board is not None else None) or "another machine"
    return f"{name} (user ID {holder.user_id}) has this older CNIC today on {place}"


def _some(names: list[str]) -> str:
    return ", ".join(names[:3]) + (" and others" if len(names) > 3 else "")


def _ask_to_confirm(
    user: DeviceUser, group: Group, target: str | None, *,
    had_by: list[str] | tuple = (), id_of: list[str] | tuple = (),
) -> None:
    """What the operator has to check before these punches are this person's.

    ``had_by``: people with another name who have the older CNIC on a removed
    board. ``id_of``: people with a third CNIC who have the group's user ID on
    its machine.
    """
    said = []
    other_names = [name for name in sorted(group.names) if not _same_name(name, user, target, group.cnic)]
    had_by, id_of = (sorted({name or "someone without a name" for name in names}) for names in (had_by, id_of))
    group.asked_about = [*other_names, *had_by, *id_of]
    if other_names or had_by:
        group.reasons.append(NAME_DIFFERS)
        if other_names:
            said.append(f"The name on these punches is {_some(other_names)}.")
        if had_by:
            said.append(f"On a device that was removed from the dashboard, {_some(had_by)} had this older CNIC.")
        said.append(f"This person is {user.display_name or 'without a name'}.")
    # The person's own punches, saved with the older CNIC, need no name: only a
    # direct release may have sent somebody else's CNIC for them.
    if not group.names and (group.checked or group.released):
        group.reasons.append(NAME_UNKNOWN)
        said.append(
            "The dashboard has no name on these punches." if group.total
            else "The dashboard has no punch under this CNIC here, so it cannot compare the name."
        )
    if group.user_id != user.user_id:
        group.reasons.append(OTHER_USER_ID)
        said.append(f"They were made under user ID {group.user_id}. This person has user ID {user.user_id}.")
    if id_of:
        group.reasons.append(OTHER_CNIC)
        said.append(f"On that machine, {_some(id_of)} has user ID {group.user_id} with another CNIC.")
    if said:
        group.confirm_text = " ".join([*said, "Correct them only if you checked that this is the same person."])


# --------------------------------------------------------------------------
# "Past CNICs…"
# --------------------------------------------------------------------------


def _signed(*parts) -> str:
    if not settings.pii_lookup_key:
        raise cc.CnicChangeError("CNIC_CHANGE_SIGNING_UNAVAILABLE")
    material = json.dumps(parts, separators=(",", ":"))
    return hmac.new(settings.pii_lookup_key.encode(), material.encode(), hashlib.sha256).hexdigest()


def _sign_group(
    user_key: str, own_user_id: str, kind: str, serial: str | None, user_id: str, cnic_hash: str,
    target_hash: str | None, expires: int, *, typed: bool, seal: str,
) -> str:
    return _signed(
        "cnic-change-group-v3", user_key, own_user_id, kind, "typed" if typed else "listed",
        serial or "", user_id, cnic_hash, target_hash or "", expires, seal,
    )


def past_cnics(
    session: Session, user: DeviceUser, *, now: datetime | None = None,
    oracle: dict[str, dict] | None = None,
) -> list[dict]:
    """Older CNICs still on this person's punches, each with a signed group_token.

    Each row shows its CNIC in full. The token binds the person (user key and
    user ID), the kind, serial and user ID of the group, its older CNIC, the
    CNIC the person has now (where the punches would go), what the operator is
    asked to check, and an expiry. When the person's CNIC changes, the tokens of
    the list the operator was looking at stop working. Without ``oracle`` the
    groups of other machines are blocked.
    """
    return find_groups(session, user).rows(oracle, now=now)


def look_up(session: Session, user: DeviceUser, cnic: str | None) -> Listing:
    """The groups of a CNIC the operator typed, on every machine."""
    typed = normalize_cnic(cnic)
    if typed is None:
        raise cc.CnicChangeError("CNIC_INVALID")
    if user.lifecycle_state != "ACTIVE":
        raise cc.CnicChangeError("CNIC_CHANGE_USER_NOT_ACTIVE")
    if not user.cnic_lookup_hash:
        raise cc.CnicChangeError("CNIC_CHANGE_NO_CNIC")
    if user.cnic_lookup_hash == cnic_lookup(typed):
        raise cc.CnicChangeError("CNIC_UNCHANGED")
    return find_groups(session, user, typed=typed)


@dataclass(frozen=True)
class _Token:
    expires: int
    signature: str
    seal: str
    sealed: str | None

    @classmethod
    def read(cls, value: str) -> _Token | None:
        match = _TOKEN.fullmatch(str(value or ""))
        return cls(int(match[1]), match[2], match[3], match[4]) if match else None

    def names(self, *parts) -> bool:
        """True when this token was signed for exactly these parts (see ``_sign_group``)."""
        return hmac.compare_digest(
            _sign_group(*parts, self.expires, typed=self.sealed is not None, seal=self.seal), self.signature
        )


def _named_group(session: Session, user: DeviceUser, token: _Token) -> tuple[Listing, Group | None]:
    """The group a token was given for, found and checked again on today's data."""
    typed = cc._readable(token.sealed) if token.sealed is not None else None
    if token.sealed is not None and (typed is None or cnic_lookup(typed) == user.cnic_lookup_hash):
        raise cc.CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    listing = find_groups(session, user, typed=typed)
    for group in listing.groups:
        if token.names(
            user.user_key, user.user_id, group.kind, group.serial, group.user_id,
            group.cnic_hash, listing.target_hash,
        ):
            return listing, group
    return listing, None


def manual_question(
    session: Session, user: DeviceUser, group_token: str, *, idempotency_key: str | None = None,
) -> tuple[list[tuple[str, str]], str] | None:
    """What Oracle has to be asked before this group is started: (questions, CNIC of today).

    None when nothing has to be asked, also when the start will be refused or
    is a repeat: ``start_manual`` says so itself.
    """
    token = _Token.read(group_token)
    if token is None or user.lifecycle_state != "ACTIVE" or not user.cnic_lookup_hash:
        return None
    if idempotency_key and session.scalar(select(Job.id).where(Job.idempotency_key == idempotency_key)):
        return None
    listing, group = _named_group(session, user, token)
    if group is None or not group.checked:
        return None
    questions = [question for question in listing.questions() if question[0] == group.cnic_hash]
    return (questions, listing.target) if questions else None


def _is_the_same_change(job: Job, user: DeviceUser, group: Group, sources: list[dict] | None) -> bool:
    """True when ``job`` already does exactly what is asked for."""
    return (
        job.device_user_id == user.id
        and job.user_id == user.user_id
        and job.old_cnic_lookup_hash == group.cnic_hash
        and job.new_cnic_lookup_hash == user.cnic_lookup_hash
        and (job.punch_sources or None) == sources
    )


def _refuse_beside_another(
    session: Session, user: DeviceUser, zkt: ZKTDevice, connector: Connector | None,
    group: Group, sources: list[dict] | None,
) -> None:
    """One change of a person at a time: an unfinished one is never replaced by hand.

    Except one that is on hold because its punches were said to be a
    different person's: it would hold up every other start until that answer
    is taken back. The start replaces it.
    """
    asked = [cc.unfinished_job(session, user)]
    if connector is not None:
        # The same person's change recorded from a backup board of this machine.
        asked += cc._partner_jobs(session, connector, zkt, user, lock=False)
    for other in asked:
        if other is None:
            continue
        session.refresh(other)
        if other.status not in cc.UNFINISHED or cc._given_to_another(session, other):
            continue
        if other.status != "AWAITING_DECISION":
            if not _is_the_same_change(other, user, group, sources):
                raise cc.running_error(session, other)
        elif (
            other.old_cnic_lookup_hash != group.cnic_hash or len(cc._coverage(other)) > 1 or sources
        ):
            # Starting this would replace the change that waits, and nobody
            # would be asked about its punches any more. And a waiting change
            # that also finishes an earlier correction moves more punches than
            # this one older CNIC: its card says so, so it is answered there.
            raise cc.CnicChangeError("CNIC_CHANGE_DECIDE_FIRST")


def _machine_in_doubt(connector: Connector, zkt: ZKTDevice) -> bool:
    """Today's people may be of another machine than the one the board is on.

    A board that was never seen on a machine did not leave one either.
    """
    seen = zkt.last_online_at is not None or zkt.identity_snapshot_serial is not None
    return seen and in_doubt(connector)


def start_manual(
    session: Session,
    user: DeviceUser,
    group_token: str,
    from_date: date | None,
    actor: str,
    *,
    idempotency_key: str | None = None,
    now: datetime | None = None,
    confirmed_same_person: bool = False,
    oracle: dict[str, dict] | None = None,
) -> Job:
    """Start a MANUAL change: move the punches of one group to the user's CNIC of today.

    ``oracle`` holds what Oracle answered to ``manual_question``, by lookup
    hash. A group that may be somebody else's is not started without it.
    """
    now = ensure_utc(now or utc_now())
    token = _Token.read(group_token)
    if idempotency_key:
        replay = session.scalar(select(Job).where(Job.idempotency_key == idempotency_key))
        if replay is not None:
            # The same request: the same person, the same start date and a
            # token for the very punches and CNICs that change was started for.
            kind = OTHER_MACHINE if replay.punch_sources else THIS_MACHINE
            same_group = token is not None and any(
                token.names(
                    user.user_key, replay.user_id, kind, serial, user_id,
                    replay.old_cnic_lookup_hash, replay.new_cnic_lookup_hash,
                )
                for serial, user_id in cc.sources_of(replay)
            )
            if replay.device_user_id != user.id or replay.from_date != from_date or not same_group:
                raise cc.CnicChangeError("IDEMPOTENCY_KEY_REUSED")
            return replay
        used = session.scalar(
            select(AuditEvent.id).where(AuditEvent.request_id == idempotency_key).limit(1)
        )
        if used is not None:  # The key of a decision, a pause or another request.
            raise cc.CnicChangeError("IDEMPOTENCY_KEY_REUSED")
    if user.lifecycle_state != "ACTIVE":
        raise cc.CnicChangeError("CNIC_CHANGE_USER_NOT_ACTIVE")
    if not (user.cnic_encrypted and user.cnic_lookup_hash and user.cnic_last4):
        raise cc.CnicChangeError("CNIC_CHANGE_NO_CNIC")
    if cc._in_cnic_conflict(session, user):
        raise cc.CnicChangeError("CNIC_CHANGE_DUPLICATE_CNIC")
    if token is None:
        raise cc.CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    if cc._date_refusal(from_date, now):
        raise cc.CnicChangeError("CNIC_CHANGE_INVALID_DATE")
    # Every recording and every decision of a change takes this lock first, so
    # none can slip in between the checks below and the new change. The person
    # and the changes are read again after it (FRESH).
    session.flush()
    cc._lock_audit_first(session)
    session.refresh(user)
    zkt = cc._user_terminal(session, user)
    session.refresh(zkt)
    listing, group = _named_group(session, user, token)
    if group is None or user.lifecycle_state != "ACTIVE":
        raise cc.CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    if token.expires <= int(now.timestamp()):
        raise cc.CnicChangeError("CNIC_CHANGE_TOKEN_EXPIRED")
    connector = session.get(Connector, zkt.connector_id, populate_existing=True)
    if connector is not None and connector.redundancy_role == "BACKUP":
        # A backup's people list can be older than its main device's. A CNIC that
        # was already corrected looks like an older one there, and this would
        # move the punches back to the wrong CNIC.
        raise cc.CnicChangeError("BACKUP_READ_ONLY")
    if connector is not None and _machine_in_doubt(connector, zkt):
        # "This machine" may be another one than the person is from.
        raise cc.CnicChangeError(MACHINE_IN_DOUBT, MACHINE_IN_DOUBT_TEXT)
    sources = (
        [{"serial": group.serial, "user_id": group.user_id}] if group.kind == OTHER_MACHINE else None
    )
    _refuse_beside_another(session, user, zkt, connector, group, sources)
    old_encrypted = encrypt_cnic(group.cnic)
    if not old_encrypted:  # The older CNIC cannot be read.
        raise cc.CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    blocked = group.refusal(oracle or {})
    if blocked:
        raise cc.CnicChangeError(blocked)
    if group.reasons:
        if not confirmed_same_person:
            raise cc.CnicChangeError("CNIC_CHANGE_CONFIRM_REQUIRED")
        if not hmac.compare_digest(token.seal, group.seal):
            # There is something else to check now than what the operator ticked.
            raise cc.CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    job = cc.record_change(
        session,
        user=user,
        old_cnic_encrypted=old_encrypted,
        old_cnic_lookup_hash=group.cnic_hash,
        old_cnic_last4=group.cnic[-4:],
        source="MANUAL",
        actor=actor,
        decision="UPDATE",
        idempotency_key=idempotency_key,
        from_date=from_date,
        punch_sources=sources,
    )
    if job is None:
        raise cc.CnicChangeError("CNIC_CHANGE_NOT_RECORDED")
    if from_date is not None and job.status == "QUEUED" and job.frozen_at is None:
        job.from_date = from_date  # The same correction was already waiting to start.
    if group.reasons:  # The reasons only: an audit row holds no names.
        cc._audit(session, job, "CNIC_CHANGE_CONFIRMED", actor, extra={"confirmed": list(group.reasons)})
    session.flush()
    return job


# --------------------------------------------------------------------------
# The edit dialog preview
# --------------------------------------------------------------------------


def _count_punches(session: Session, current: str, place, *columns) -> list[tuple]:
    """Punches under this CNIC at ``place``: saved with it, and sent with it by a direct release."""
    event = AttendanceEvent
    figures = (
        func.count(event.id), func.min(event.device_event_time), func.max(event.device_event_time),
        func.sum(case((event.ords_status.in_(tuple(ORDS_ACKNOWLEDGED_STATUSES)), 1), else_=0)),
    )
    saved = select(*figures, *columns).where(event.cnic_lookup_hash == current, place)
    released = (
        select(*figures, *columns)
        .select_from(Decision)
        .join(event, event.id == Decision.attendance_event_id)
        .where(_SENT == current, _released_punches(), place)
    )
    if columns:
        saved, released = saved.group_by(*columns), released.group_by(*columns)
    return [row for statement in (saved, released) for row in session.execute(statement).all() if row[0]]


def user_preview(session: Session, user: DeviceUser, new_cnic: str) -> dict:
    """What changing this user's CNIC would cover, from the dashboard's own records.

    ``elsewhere`` counts the punches under the same CNIC on other machines:
    the edit does not move them. The Oracle answers (new_cnic_in_hr,
    old_cnic_in_hr) are None here; the API fills them with preview_oracle,
    outside the database transaction.
    """
    from zk_add.device_names import device_code

    if normalize_cnic(new_cnic) is None:
        raise cc.CnicChangeError("CNIC_INVALID")
    answer = {
        "total": 0, "in_oracle": 0, "first_at": None, "last_at": None,
        "new_cnic_in_hr": None, "old_cnic_in_hr": None, "other_devices": [],
        "elsewhere": {"punches": 0, "machines": 0},
        "oracle_ready": cc.oracle_status()["ready"] is True,
    }
    current = user.cnic_lookup_hash
    if user.lifecycle_state != "ACTIVE" or not current or current == cnic_lookup(new_cnic):
        return answer  # Nothing to correct: no CNIC yet, or the same CNIC.
    zkt = cc._user_terminal(session, user)
    own = _count_punches(session, current, cc._terminal_punches(user.user_id, zkt.serial, zkt.id))
    if own:
        answer["total"] = sum(int(row[0]) for row in own)
        answer["first_at"] = cc._iso(min(ensure_utc(row[1]) for row in own))
        answer["last_at"] = cc._iso(max(ensure_utc(row[2]) for row in own))
        answer["in_oracle"] = sum(int(row[3] or 0) for row in own)
    far = _count_punches(session, current, _elsewhere(user, zkt, other_ids=False), AttendanceEvent.device_serial)
    answer["elsewhere"] = {
        "punches": sum(int(row[0]) for row in far), "machines": len({row[4] for row in far}),
    }
    # Other machines where a person has the same CNIC today: each has its own change.
    others = session.execute(
        select(Connector, ZKTDevice.serial)
        .join(ZKTDevice, ZKTDevice.connector_id == Connector.id)
        .join(DeviceUser, DeviceUser.zkt_device_id == ZKTDevice.id)
        .where(
            DeviceUser.cnic_lookup_hash == current,
            DeviceUser.lifecycle_state == "ACTIVE",
            DeviceUser.zkt_device_id != zkt.id,
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
        )
    ).all()
    named: dict[str, str] = {}
    for connector, serial in others:
        if zkt.serial and serial == zkt.serial:
            continue  # A backup board of this same machine.
        name = device_code(connector)
        if name:
            named.setdefault(connector.connector_id, name)
    answer["other_devices"] = [
        {"connector_id": connector_id, "device_name": name}
        for connector_id, name in sorted(named.items(), key=lambda item: (item[1], item[0]))
    ]
    return answer
