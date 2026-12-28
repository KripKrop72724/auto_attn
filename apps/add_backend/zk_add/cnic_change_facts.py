"""What the operator's answers about CNIC changes say about a punch still held.

"Same person" on a CNIC change means the old CNIC was a wrong one of the same
person. A held punch whose records name that old CNIC must not be sent under
it any more (docs/cnic-change-leftovers.md, rule 5). This module only reads
those answers; the changes themselves live in ``zk_add.cnic_change``.
"""

from __future__ import annotations

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from zk_add.attendance_release_safety import NAME_SAME, NAME_SHORTER, name_check
from zk_add.crypto import decrypt_text
from zk_add.models import AttendanceIdentityHistory as History, CnicChangeJob as Job, DeviceUser, ZKTDevice
from zk_add.time_utils import ensure_utc

USERS_PER_QUERY = 500

# What the answers say about the CNIC ADD's records name for a punch.
CORRECTED = "CORRECTED"  # a wrong number of the person who has today's CNIC: today's is sent
HELD = "HELD"  # a wrong number, but not (surely) of that person, or paused: neither is sent by itself


class Answers:
    """The operator's answers about the CNICs of one terminal user, newest first.

    ``changes`` are the changes of one user ID on one machine, whichever of
    its boards recorded them, also those nobody answered: one that replaced a
    correction says whether it went on with it.
    """

    def __init__(self, today: str, changes: list[Job]) -> None:
        from zk_add.cnic_change import _answered_at

        self._today = today
        self._by_id = {change.id: change for change in changes}
        self._answers = sorted(
            # A correction of another machine's punches is no answer about this one's.
            (change for change in changes if change.decision == "KEEP" or (
                change.decision == "UPDATE" and not change.punch_sources
            )),
            key=_answered_at, reverse=True,
        )

    def about(self, cnic_hash: str, when) -> str | None:
        """What they say about a punch made at ``when`` under this CNIC (None: nothing).

        The newest answer that names the CNIC decides. "Same person" leads to
        the CNIC it was corrected to, and from there on in the same way.
        ``CORRECTED`` when that ends at today's CNIC. ``HELD`` when it ends
        elsewhere, when a correction on the way is paused or does not cover
        the punch, or when a CNIC corrected more than once meets "a different
        person" on the way.
        """
        way = [cnic_hash]
        while way[-1] != self._today:
            answer = next((change for change in self._answers if way[-1] in _named(change)), None)
            if answer is None or not _moves(answer, way[-1], when):
                return HELD if len(way) > 1 or self._corrected_elsewhere(answer, cnic_hash, when) else None
            if self._paused(answer, way[-1]):
                return HELD
            # Never in a circle: an answer that names the next CNIC too is as new or newer.
            way.append(answer.new_cnic_lookup_hash)
        if len(way) > 2 and any(
            change.decision == "KEEP" and {change.old_cnic_lookup_hash, change.new_cnic_lookup_hash} <= set(way)
            for change in self._answers
        ):
            return HELD
        return CORRECTED if len(way) > 1 else None

    def old_cnics(self) -> set[str]:
        """Every CNIC a "same person" answer moved away from, except today's."""
        return {
            old for change in self._answers if change.decision == "UPDATE" for old in _named(change)
        } - {self._today}

    def _corrected_elsewhere(self, answer: Job | None, cnic_hash: str, when) -> bool:
        """"A different person" takes back "same person" about the same two CNICs only.

        The CNIC may have been corrected to a third one as well: it is still a wrong number.
        """
        return answer is not None and answer.decision == "KEEP" and any(
            _moves(change, cnic_hash, when)
            and change.new_cnic_lookup_hash not in {answer.old_cnic_lookup_hash, answer.new_cnic_lookup_hash}
            for change in self._answers
        )

    def _paused(self, change: Job, cnic_hash: str) -> bool:
        """The operator paused this correction, also when a newer change replaced it since.

        So is an edit that found no punch of its own (see below).

        A paused correction is not finished by the change that replaces it
        (``cnic_change._carries_on``). One that is replaced and not finished
        counts as paused: ADD does not keep why.
        """
        from zk_add.cnic_change import _coverage, _took_over

        if change.source == "OPERATOR_EDIT" and not change.total_items:
            # Nobody may have been asked: the edit form of the release before
            # this one said "same person" by itself when it counted no punch.
            # (An answer on the card was always asked for.)
            return True
        if change.status != "SUPERSEDED":
            return change.status == "PAUSED"
        newer = self._by_id.get(change.superseded_by_id)
        return newer is None or not _took_over(newer, change) or cnic_hash not in _coverage(newer)


def _named(change: Job) -> set[str]:
    from zk_add.cnic_change import _coverage

    moved = _coverage(change) if change.decision == "UPDATE" else ()
    return {change.old_cnic_lookup_hash, change.new_cnic_lookup_hash, *moved}


def _moves(change: Job, cnic_hash: str, when) -> bool:
    """Does this answer say the CNIC is a wrong one, for a punch made at ``when``?

    A correction with a start date leaves the punches before it as they are
    (the user ID belonged to someone else then).
    """
    from zk_add.cnic_change import _coverage, _pakistan_day_start

    covered = _coverage(change) if change.decision == "UPDATE" else {}
    if cnic_hash not in covered:
        return False
    since = covered[cnic_hash]
    return since is None or (when is not None and ensure_utc(when) >= _pakistan_day_start(since))


def operator_answers(session: Session, today: dict[int, str]) -> dict[int, Answers]:
    """The answers about each terminal user's CNICs, by the user's row ID.

    ``today`` maps a terminal user's row ID to the lookup hash of today's
    CNIC. The changes of the same row, and of the same user ID on the same
    machine (its other board), count. One query for a page of punches,
    however many users it has (up to ``USERS_PER_QUERY``).
    """
    changes: dict[int, list[Job]] = {}
    ids = sorted(today)
    for start in range(0, len(ids), USERS_PER_QUERY):
        for user_pk, change in session.execute(
            select(DeviceUser.id, Job)
            .select_from(Job)
            .join(DeviceUser, DeviceUser.user_id == Job.user_id)
            .join(ZKTDevice, ZKTDevice.id == DeviceUser.zkt_device_id)
            .where(
                DeviceUser.id.in_(ids[start:start + USERS_PER_QUERY]),
                or_(Job.device_user_id == DeviceUser.id, Job.terminal_serial == ZKTDevice.serial),
            )
        ).all():
            changes.setdefault(user_pk, []).append(change)
    return {user_pk: Answers(today[user_pk], rows) for user_pk, rows in changes.items()}


def handed_on(session: Session, punches: list[tuple]) -> set[int]:
    """The punches whose old CNIC had another holder since, by punch ID.

    A user ID can be given to the next person by changing only the name: the
    next person then keeps the CNIC of the one before, and "same person" is
    said about the last one who had it. So every record of a corrected CNIC
    from the punch on must carry the name of its last record. A name written
    shorter is the same name; a missing one is not.

    ``punches`` are (punch ID, terminal user, the user's old CNICs, the
    punch-time identity, when). One query for all of them.
    """
    if not punches:
        return set()
    records: dict[tuple, list[History]] = {}
    boards = {user.zkt_device_id for _id, user, *_rest in punches} | {
        said.interval.zkt_device_id for *_rest, said, _when in punches if said.interval is not None
    }
    for record in session.scalars(
        select(History).where(
            History.zkt_device_id.in_(boards),
            History.user_id.in_({user.user_id for _id, user, *_rest in punches}),
            History.cnic_lookup_hash.in_(set().union(*(old for _id, _user, old, *_rest in punches))),
            History.revoked.is_(False),
        ).order_by(History.observed_until, History.id)
    ):
        records.setdefault((record.user_id, record.terminal_serial), []).append(record)
    found = set()
    for punch_id, user, old_cnics, said, when in punches:
        serial = said.interval.terminal_serial if said.interval is not None else None
        names: dict[str, list[str | None]] = {said.cnic_hash: [said.display_name]}
        for (user_id, on), rows in records.items():
            if user_id != user.user_id or (serial is not None and on != serial):
                continue
            for record in rows:
                if record.cnic_lookup_hash in old_cnics and ensure_utc(record.observed_until) >= ensure_utc(when):
                    names.setdefault(record.cnic_lookup_hash, []).append(decrypt_text(record.display_name_encrypted))
        if any(not _one_name(kept) for kept in names.values()):
            found.add(punch_id)
    return found


def _one_name(names: list[str | None]) -> bool:
    last = names[-1]
    return all(
        name_check(name, last) in (NAME_SAME, NAME_SHORTER)
        or not ((name or "").strip() or (last or "").strip())
        for name in names
    )
