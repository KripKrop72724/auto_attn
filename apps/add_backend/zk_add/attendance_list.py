"""Attendance list: one filter builder for the list, its count and its "select all" IDs.

``GET /api/v1/attendance``, ``/count`` and ``/ids`` all turn the same request
filters into one ``Plan`` here, so a row shown, a number counted and an ID
selected can never disagree.

A plan is read newest first without ever running a per-punch lookup over the
whole table:

* Text is resolved first against small things (the machine user lists, the
  distinct names and user IDs saved with punches), then punches are matched
  by exact values the indexes can serve.
* Conditions that need a lookup per punch (is a CNIC known from the machine
  user list?) are ``exact`` conditions. They are evaluated only on windows of
  candidate IDs, newest first, under a budget; when the budget runs out the
  page is returned as far as it got and ``next_cursor`` continues the scan.
* "Held, CNIC on synced user" names one held status per statement
  (``branches``), which lets PostgreSQL walk the machine users through the
  held-punch index instead of every punch.
"""

from __future__ import annotations

import re
import threading
import time
import weakref
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from itertools import product

from sqlalchemy import and_, case, func, not_, or_, select, text, tuple_
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, aliased

from zk_add import attendance_groups, attendance_summary, checkin_notify, connector_naming
from zk_add import attendance_hold_reasons as hold_reasons
from zk_add.attendance_cnic_link import (
    UNKNOWN_SYNCED_HELD_STATUSES,
    _linkage,
    cnic_not_linked_expression,
    held_synced_cnic_expression,
    synced_cnic_available_expression,
)
from zk_add.crypto import cnic_lookup, normalize_cnic
from zk_add.db import database_busy
from zk_add.models import (
    AttendanceCheckinNotification,
    AttendanceEvent,
    AttendanceForceReleaseDecision,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Job,
    Connector,
    DeviceUser,
    UnknownIdentityAutoRelease as State,
    ZKTDevice,
)
from zk_add.redundancy import ROLE_BACKUP
from zk_add.settings import settings
from zk_add.terminal_change import of_other_terminal
from zk_add.time_utils import ensure_utc, parse_datetime, utc_now


IDENTITY_KINDS = ("saved", "synced", "held_synced", "not_linked", "named", "unnamed")
# Group keys of ``auto_release_skip`` (lower case); anything else is an exact code.
SKIP_GROUPS = {
    "decide": hold_reasons.DECIDE,
    "hr": hold_reasons.HR,
    "fix": hold_reasons.FIX,
    "wait": hold_reasons.WAIT,
    "never": hold_reasons.NEVER,
    "tech": hold_reasons.TECH,
}
SKIP_ANY = "any"
# How the automatic-release status names a skip saved without a code.
NO_CODE = "UNKNOWN"
_CODE = re.compile(r"[A-Z][A-Z0-9_]{0,119}")
_CNIC_TEXT = re.compile(r"[0-9]{13}")

MAX_DEVICES = 50
MAX_PEOPLE = 50
MAX_CHOICES = 30
MAX_SEARCH_WORDS = 12
# The count answers "10,000+" beyond this, and gives up after a short time.
COUNT_CAP = 10_000
COUNT_TIMEOUT_MS = 1_500
# "Select all matching" hands at most this many punches to the send dialog.
IDS_CAP = 5_000
# Candidate IDs read per statement when a filter needs a lookup per punch,
# and how many one request examines before it answers with what it has.
SCAN_WINDOW_MIN = 500
SCAN_WINDOW_MAX = 20_000
# IDs one window statement may cross: bounds its time when candidates are few.
SCAN_SPAN = 250_000
PAGE_SCAN_BUDGET = 120_000
PAGE_SCAN_SECONDS = 0.8
IDS_SCAN_BUDGET = 600_000
IDS_SCAN_SECONDS = 6.0
# Resolved values sent to the database as exact lists. Beyond these the search
# is broad (many punches match), so reading newest first finds a page quickly.
NAME_LIST_CAP = 400
USER_ID_LIST_CAP = 400
PAIR_LIST_CAP = 40
# Distinct names and user IDs saved with punches are kept in process memory:
# reloaded in full this often, topped up from the newest punches on every search.
SAVED_TEXT_REFRESH_SECONDS = 300
SAVED_TEXT_OVERLAP = 2_000
# Statuses in which Oracle already holds the punch (the ledger never offers a send).
CONFIRMED_STATUSES = tuple(sorted(
    status for status in attendance_groups.KNOWN_STATUSES if status.startswith("ACK")
))
SUGGEST_DEVICES = 6


class FilterError(ValueError):
    """A filter value the request must fix; the route answers 422 with this text."""


@dataclass(frozen=True)
class Filters:
    """The filter parameters the list, its count and its IDs share (as sent, not yet checked)."""

    device_id: tuple[str, ...] = ()
    q: str | None = None
    cnic: str | None = None
    punch: tuple[str, ...] = ()
    source: tuple[str, ...] = ()
    clock_quality: tuple[str, ...] = ()
    forced: bool = False
    manual: str | None = None
    ords_status: tuple[str, ...] = ()
    notify_status: tuple[str, ...] = ()
    cnic_present: bool | None = None
    unknown_synced_cnic: bool = False
    identity: tuple[str, ...] = ()
    person: tuple[str, ...] = ()
    auto_release_skip: tuple[str, ...] = ()
    auto_release_review: bool = False
    from_time: str | None = None
    to_time: str | None = None
    to_exclusive: bool = False
    division: str | None = None
    delivery_group: tuple[str, ...] = ()
    source_group: str | None = None


@dataclass
class Plan:
    """What a request matches, ready to read newest first.

    ``branches`` are disjoint sets of conditions on the punch; each is read by
    its own statement. No branch means nothing can match. ``exact`` conditions
    need a lookup per punch and are evaluated on windows of candidate IDs.
    """

    branches: list[list] = field(default_factory=list)
    exact: list = field(default_factory=list)
    notify: bool = False
    # Every statement recomputes a whole set of IDs (the held, synced punches):
    # read all the candidates the budget allows in one window.
    wide: bool = False

    @property
    def empty(self) -> bool:
        return not self.branches


@dataclass
class Page:
    rows: list[AttendanceEvent]
    next_cursor: int | None
    # The scan budget ran out before the page was full: ``next_cursor`` continues it.
    partial: bool = False
    # Per punch ID: (no CNIC saved, CNIC on the synced user, CNIC not linked), read with the rows.
    links: dict[int, tuple] = field(default_factory=dict)


# Building ---------------------------------------------------------------------


def _saved_cnic_missing():
    return _linkage()[0]


def _named():
    return and_(AttendanceEvent.display_name.is_not(None), AttendanceEvent.display_name != "")


def _contains(word: str) -> str:
    """A LIKE pattern for text containing ``word``; ``%``, ``_`` and ``\\`` are literal."""
    return f"%{_escape(word)}%"


def _escape(word: str) -> str:
    return word.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _chosen(values, *, limit: int, message: str) -> list[str]:
    chosen = list(dict.fromkeys(value for value in values if value))
    if len(chosen) > limit:
        raise FilterError(message)
    return chosen


def cnic_from_text(value: str | None) -> str | None:
    """13 digits typed as a CNIC (dashes or spaces allowed), else None."""
    digits = re.sub(r"[\s-]", "", value or "")
    return digits if _CNIC_TEXT.fullmatch(digits) else None


def _active_users(*where):
    return select(DeviceUser.zkt_device_id, DeviceUser.user_id).where(
        DeviceUser.present.is_(True), DeviceUser.lifecycle_state == "ACTIVE", *where,
    )


def _pairs_condition(db: Session, matching, *, per_punch: bool = False):
    """Punches of the machine users ``matching`` selects, or None when it selects nobody.

    A few people are sent as an exact list (index lookups per person). Many
    people stay a sub-select, which PostgreSQL hashes once and probes for
    every punch it reads: right for a scan of the newest punches. With
    ``per_punch`` it is a lookup per punch instead: right when another filter
    already narrowed the punches (PostgreSQL costs the hashed form as if it
    were rebuilt for each of them and then avoids the good plan).
    """
    pairs = [tuple(row) for row in db.execute(matching.limit(PAIR_LIST_CAP + 1)).all()]
    if not pairs:
        return None
    if len(pairs) <= PAIR_LIST_CAP:
        return tuple_(AttendanceEvent.zkt_device_id, AttendanceEvent.user_id).in_(pairs)
    if per_punch:
        return matching.where(
            DeviceUser.zkt_device_id == AttendanceEvent.zkt_device_id,
            DeviceUser.user_id == AttendanceEvent.user_id,
        ).correlate(AttendanceEvent).exists()
    return tuple_(AttendanceEvent.zkt_device_id, AttendanceEvent.user_id).in_(matching)


class _SavedText:
    """Distinct names and user IDs saved with punches, each with its case-folded form."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.names: dict[str, str] = {}
        self.user_ids: dict[str, str] = {}
        self.max_id = 0
        self.loaded_at: float | None = None


_SAVED_TEXT: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()
_SAVED_TEXT_GUARD = threading.Lock()


def _folded(values) -> dict[str, str]:
    return {value: value.casefold() for value in values if value}


def saved_text(db: Session) -> tuple[dict[str, str], dict[str, str]]:
    """(names, user IDs) saved with punches, kept per database in process memory.

    Searching saved names with LIKE reads every punch (over a second on a
    million rows). There are only some ten thousand distinct names, so they
    are read once, kept, and matched here; punches are then found by exact
    name through the index. Every search re-reads the newest punches, so a
    name saved a moment ago is found at once. A name that changed on an old
    punch, or a punch committed late by a long history read, is picked up by
    the next full reload (``SAVED_TEXT_REFRESH_SECONDS``); until then it is
    still found through the machine user list.
    """
    bind = db.get_bind()
    with _SAVED_TEXT_GUARD:
        entry = _SAVED_TEXT.get(bind)
        if entry is None:
            entry = _SAVED_TEXT[bind] = _SavedText()
    with entry.lock:
        top = db.scalar(select(func.max(AttendanceEvent.id))) or 0
        now = time.monotonic()
        stale = entry.loaded_at is None or now - entry.loaded_at >= SAVED_TEXT_REFRESH_SECONDS
        if stale or top < entry.max_id:
            entry.names = _folded(db.scalars(
                select(AttendanceEvent.display_name).where(AttendanceEvent.display_name.is_not(None))
                .group_by(AttendanceEvent.display_name)
            ).all())
            entry.user_ids = _folded(db.scalars(
                select(AttendanceEvent.user_id).group_by(AttendanceEvent.user_id)
            ).all())
            entry.loaded_at = now
        else:
            # Overlap: punches are not always committed in ID order.
            recent = db.execute(
                select(AttendanceEvent.display_name, AttendanceEvent.user_id)
                .where(AttendanceEvent.id > entry.max_id - SAVED_TEXT_OVERLAP).distinct()
            ).all()
            names = _folded(name for name, _user_id in recent if name not in entry.names)
            user_ids = _folded(user_id for _name, user_id in recent if user_id not in entry.user_ids)
            # Replaced, never changed in place: another request may be reading them.
            if names:
                entry.names = {**entry.names, **names}
            if user_ids:
                entry.user_ids = {**entry.user_ids, **user_ids}
        entry.max_id = top
        return entry.names, entry.user_ids


def _search_condition(db: Session, query: str, *, per_punch: bool = False):
    """Punches of the person ``query`` names.

    Every word must match. A punch matches by what was saved with it (name,
    user ID, UID) or by its machine user as listed today (name, user ID): an
    unnamed held punch is found by the person's name, and a named punch whose
    machine user was renamed or removed is still found by the saved name.
    """
    typed = query.split()
    words = [word.casefold() for word in typed]
    names, user_ids = saved_text(db)
    arms = []

    # Saved with the punch: every word is in the saved name ...
    full_names = [name for name, folded in names.items() if all(word in folded for word in words)]
    if len(full_names) > NAME_LIST_CAP:
        arms.append(and_(*[AttendanceEvent.display_name.ilike(_contains(word), escape="\\") for word in words]))
    elif full_names:
        arms.append(AttendanceEvent.display_name.in_(full_names))
    # ... or at least one word is the punch's user ID (exact, or its start
    # when 3+ characters) or UID (exact), and every other word matches too.
    by_id, per_word = [], []
    for word, as_typed in zip(words, typed):
        matching_ids = [
            value for value, folded in user_ids.items()
            if folded == word or (len(word) >= 3 and folded.startswith(word))
        ]
        if len(matching_ids) > USER_ID_LIST_CAP:
            pattern = _escape(word) + ("%" if len(word) >= 3 else "")
            id_match = or_(AttendanceEvent.user_id.ilike(pattern, escape="\\"), AttendanceEvent.uid == as_typed)
        elif matching_ids:
            id_match = or_(AttendanceEvent.user_id.in_(matching_ids), AttendanceEvent.uid == as_typed)
        else:
            id_match = AttendanceEvent.uid == as_typed
        by_id.append(id_match)
        per_word.append(or_(AttendanceEvent.display_name.ilike(_contains(word), escape="\\"), id_match))
    arms.append(or_(*by_id) if len(words) == 1 else and_(or_(*by_id), *per_word))

    # The machine user as listed today.
    listed = _pairs_condition(db, _active_users(*[
        or_(
            DeviceUser.display_name.ilike(_contains(word), escape="\\"),
            DeviceUser.user_id.ilike(_escape(word) + ("%" if len(word) >= 3 else ""), escape="\\"),
        )
        for word in words
    ]), per_punch=per_punch)
    if listed is not None:
        arms.append(listed)
    return or_(*arms)


def _cnic_alternatives(db: Session, cnic: str, *, per_punch: bool = False) -> list[list]:
    """Punches of one CNIC, as two disjoint sets of conditions.

    The first is served by indexes: the CNIC saved with the punch, or, for a
    punch saved without a CNIC, its machine user holding that CNIC today (the
    row's "CNIC on synced user"). A punch saved with another CNIC is that
    other person's, even when its user ID was given to this person later.
    The second (only the CNIC captured from the machine at punch time
    matches) has no index and reads the table once, so it is a statement of
    its own and never slows the first.
    """
    lookup = cnic_lookup(cnic)
    saved = AttendanceEvent.cnic_lookup_hash == lookup
    not_saved = or_(AttendanceEvent.cnic_lookup_hash.is_(None), AttendanceEvent.cnic_lookup_hash != lookup)
    holder = _pairs_condition(db, _active_users(DeviceUser.cnic_lookup_hash == lookup), per_punch=per_punch)
    captured = AttendanceEvent.captured_cnic_lookup_hash == lookup
    if holder is None:
        return [[saved], [captured, not_saved]]
    synced = and_(_saved_cnic_missing(), holder)
    return [[or_(saved, synced)], [captured, not_saved, not_(synced)]]


def retry_cutoff(db: Session, now: datetime | None = None) -> datetime:
    """Automatic-release attempts since this time count as the current pass.

    The same window the releaser uses: ``retry_hours`` back, but never before
    the moment every held punch was ordered to be checked again
    (``retry_from``, absent on databases older than that column). The
    database clock sets that moment at a deploy and may run a little ahead:
    like the releaser, the list applies it only once this clock reaches it.
    """
    now = now or utc_now()
    cutoff = now - timedelta(hours=settings.unknown_identity_auto_release_retry_hours)
    retry_from = getattr(db.get(State, 1), "retry_from", None)
    if retry_from is None or ensure_utc(retry_from) > now:
        return cutoff
    return max(cutoff, ensure_utc(retry_from))


def _releaser():
    # Imported late: the releaser loads the send modules, which only these filters need.
    from zk_add import attendance_unknown_auto_release

    return attendance_unknown_auto_release


def _skip_codes(values) -> list:
    """SQL conditions on the skip code, one per chosen group or exact code."""
    conditions = []
    grouped = hold_reasons.GROUP_OF
    for value in values:
        key = value.strip()
        group = SKIP_GROUPS.get(key)
        if key == SKIP_ANY:
            done = hold_reasons.codes_in(hold_reasons.DONE)
            conditions.append(or_(Item.error_code.is_(None), Item.error_code.not_in(done)))
        elif group == hold_reasons.TECH:
            # Every code no other group claims, known or not, and a missing code.
            claimed = sorted(code for code, owner in grouped.items() if owner != hold_reasons.TECH)
            conditions.append(or_(Item.error_code.is_(None), Item.error_code.not_in(claimed)))
        elif group is not None:
            conditions.append(Item.error_code.in_(hold_reasons.codes_in(group)))
        elif key == NO_CODE:
            # The automatic-release panel's name for a skip saved without a code.
            conditions.append(or_(Item.error_code.is_(None), Item.error_code.in_(("", NO_CODE))))
        elif _CODE.fullmatch(key):
            conditions.append(Item.error_code == key)
        else:
            raise FilterError("Choose a valid reason for skipped punches.")
    return conditions


def _skipped_event_ids(db: Session, values, now: datetime | None):
    """IDs of punches whose latest automatic attempt of the current pass was skipped for these reasons."""
    releaser = _releaser()
    cutoff = retry_cutoff(db, now)
    later, later_job = aliased(Item), aliased(Job)
    newer_attempt = (
        select(later.id).join(later_job, later_job.id == later.job_id).where(
            later.attendance_event_id == Item.attendance_event_id, later.id > Item.id,
            later_job.action == releaser.direct.ACTION, later_job.actor == releaser.AUTO_ACTOR,
            later_job.created_at >= cutoff,
        ).exists()
    )
    return select(Item.attendance_event_id).join(Job, Job.id == Item.job_id).where(
        releaser._recent_skips(cutoff), or_(*_skip_codes(values)), ~newer_attempt,
    )


def _held_synced(status: str):
    """Punches held with ``status`` whose CNIC is known from the synced machine user.

    The shared rule (``held_synced_cnic_expression``), read as a set of IDs
    of its own. Naming one held status lets PostgreSQL walk the machine users
    who have a CNIC and reach their held punches through the held-punch
    index; with both statuses in one statement it read every punch of every
    such user (26 s on a million punches). OFFSET 0 keeps that plan whatever
    other filters the request has: they are applied to the IDs it returns.
    """
    found = select(AttendanceEvent.id).where(
        AttendanceEvent.ords_status == status, held_synced_cnic_expression(),
    ).offset(0).subquery()
    return AttendanceEvent.id.in_(select(found.c.id))


def _held():
    return [
        AttendanceEvent.ords_status.in_(UNKNOWN_SYNCED_HELD_STATUSES),
        AttendanceEvent.oracle_confirmed_at.is_(None),
    ]


def build(db: Session, filters: Filters, *, place_connector_ids, now: datetime | None = None) -> Plan:
    """Check the filters and turn them into a plan. Raises ``FilterError`` for a value to fix.

    ``place_connector_ids(db, device_ids, skip_unknown=...)`` gives the
    connector keys of chosen devices, each with its backups and replaced boards.
    """
    conditions: list = []
    exact: list = []
    # Each entry is a list of disjoint alternatives; the plan is their product.
    splits: list[list[list]] = []
    nothing = Plan()

    ords_status = list(filters.ords_status)
    if len(ords_status) > MAX_CHOICES or any(not value or len(value) > 40 for value in ords_status):
        raise FilterError("Select at most 30 valid Oracle delivery statuses.")
    try:
        groups = attendance_groups.parse_groups(filters.delivery_group)
        division = connector_naming.parse_division(filters.division)
    except ValueError as error:
        raise FilterError(str(error)) from error
    identity = list(dict.fromkeys(value.strip().lower() for value in filters.identity if value))
    if not set(identity) <= set(IDENTITY_KINDS):
        raise FilterError("Choose valid identity filters.")
    if filters.manual not in (None, "", "only", "exclude"):
        raise FilterError("Choose forced sends only, or leave them out.")
    device_ids = _chosen(filters.device_id, limit=MAX_DEVICES, message="Choose 50 places or fewer.")
    people = _chosen(filters.person, limit=MAX_PEOPLE, message="Choose 50 people or fewer.")
    # "<connector_id>:<user_id>": the user IDs asked for, per machine.
    people_by_machine: dict[str, list[str]] = {}
    for value in people:
        connector, separator, user_id = value.partition(":")
        if not (connector and separator and user_id):
            raise FilterError("Choose a person from the suggestions.")
        people_by_machine.setdefault(connector, []).append(user_id)
    query = (filters.q or "").strip()
    if len(query.split()) > MAX_SEARCH_WORDS:
        raise FilterError("Search with 12 words or fewer.")

    # "Held, CNIC on synced user", asked for by either spelling, is read as a
    # set of punch IDs of its own (see below); text is then matched per punch.
    held_synced = bool(filters.unknown_synced_cnic) or set(identity) == {"held_synced"}

    # The automatic release saves its decisions in the same table: "manual" is a run that a person approved.
    # Asked through the run, whose approver is indexed; the decision rows are large and many.
    by_a_person = select(AttendanceForceReleaseDecision.attendance_event_id).join(
        Job, Job.id == AttendanceForceReleaseDecision.job_id
    ).where(Job.actor != _releaser().AUTO_ACTOR)
    if filters.forced or filters.manual == "only":
        conditions.append(AttendanceEvent.id.in_(by_a_person))
    if filters.manual == "exclude":
        # NOT EXISTS, not NOT IN: one index lookup per punch, whatever the number of sends.
        conditions.append(~by_a_person.where(
            AttendanceForceReleaseDecision.attendance_event_id == AttendanceEvent.id
        ).exists())
    if device_ids:
        # Repeated device_id values are OR-ed; one value keeps its old meaning.
        # A main device also brings its backups' punches: each punch belongs
        # to whichever board of the place delivered it first. In a request for
        # several devices one that is unknown (removed meanwhile) is skipped.
        connector_ids = place_connector_ids(db, device_ids, skip_unknown=len(device_ids) > 1)
        if not connector_ids:
            return nothing
        conditions.append(AttendanceEvent.connector_id.in_(connector_ids))
    if people_by_machine:
        # That user ID on that machine, its backups and replaced boards
        # included, as for device_id. People are OR-ed.
        chosen = []
        for connector, user_ids in people_by_machine.items():
            connector_ids = place_connector_ids(db, [connector], skip_unknown=len(people_by_machine) > 1)
            if connector_ids:
                chosen.append(and_(
                    AttendanceEvent.connector_id.in_(connector_ids), AttendanceEvent.user_id.in_(user_ids),
                ))
        if not chosen:
            return nothing
        conditions.append(or_(*chosen))
    if division is not None:
        conditions.append(AttendanceEvent.connector_id.in_(
            connector_naming.connector_ids_for_division(db, division)
        ))
    if filters.source_group == "live":
        conditions.append(AttendanceEvent.source.in_(attendance_summary.LIVE_SOURCES))
    elif filters.source_group == "later":
        conditions.append(AttendanceEvent.source.not_in(attendance_summary.LIVE_SOURCES))

    cnics = []
    if query:
        typed_cnic = cnic_from_text(query)
        if typed_cnic:
            cnics.append(typed_cnic)
        else:
            conditions.append(_search_condition(db, query, per_punch=held_synced))
    if filters.cnic:
        normalized = normalize_cnic(filters.cnic)
        if normalized is None:
            raise FilterError("CNIC must contain exactly 13 digits.")
        cnics.append(normalized)
    for cnic in dict.fromkeys(cnics):
        splits.append(_cnic_alternatives(db, cnic, per_punch=held_synced))

    if filters.cnic_present is True:
        conditions += [
            AttendanceEvent.cnic_lookup_hash.is_not(None),
            AttendanceEvent.cnic_encrypted.is_not(None),
            AttendanceEvent.cnic_encrypted != "",
        ]
    elif filters.cnic_present is False:
        conditions.append(or_(
            AttendanceEvent.cnic_lookup_hash.is_(None),
            AttendanceEvent.cnic_encrypted.is_(None),
            AttendanceEvent.cnic_encrypted == "",
        ))

    if identity:
        chosen = set(identity)
        if chosen != {"held_synced"}:
            if {"synced", "not_linked"} <= chosen:
                # Together they are every punch without a saved CNIC: no lookup needed.
                chosen -= {"synced", "not_linked", "held_synced"}
                cheap = [_saved_cnic_missing()]
            else:
                cheap = []
            if "saved" in chosen:
                cheap.append(not_(_saved_cnic_missing()))
            if "named" in chosen:
                cheap.append(_named())
            if "unnamed" in chosen:
                cheap.append(not_(_named()))
            looked_up = [
                expression() for kind, expression in (
                    ("synced", synced_cnic_available_expression),
                    ("held_synced", held_synced_cnic_expression),
                    ("not_linked", cnic_not_linked_expression),
                ) if kind in chosen
            ]
            if not looked_up:
                conditions.append(or_(*cheap))
            else:
                exact.append(or_(*cheap, *looked_up))
                if not cheap:
                    # Each of the three needs a punch without a saved CNIC:
                    # only those are candidates for the lookup.
                    conditions.append(_saved_cnic_missing())
    if held_synced:
        splits.append([[_held_synced(status)] for status in UNKNOWN_SYNCED_HELD_STATUSES])

    notify_status = list(filters.notify_status)
    if notify_status:
        if not set(notify_status) <= set(checkin_notify.PILL_FILTERS):
            raise FilterError("Select valid phone notification statuses.")
        conditions.append(checkin_notify.filter_condition(sorted(set(notify_status))))
    if ords_status:
        stored = AttendanceEvent.ords_status.in_(sorted(set(ords_status) - {"CNIC_NOT_LINKED"}))
        if "CNIC_NOT_LINKED" not in ords_status:
            conditions.append(stored)
        elif len(set(ords_status)) == 1:
            conditions.append(_saved_cnic_missing())
            exact.append(cnic_not_linked_expression())
        else:
            # A chosen status OR "CNIC not linked" (a union, as before).
            exact.append(or_(stored, cnic_not_linked_expression()))
    if groups:
        # The plain status groups narrow the list further (AND), so "Waiting"
        # plus "No CNIC" means waiting check-ins that have no CNIC.
        conditions.append(attendance_groups.group_condition(groups))
    punches = _chosen(filters.punch, limit=MAX_CHOICES, message="Select at most 30 punch types.")
    if punches:
        conditions.append(AttendanceEvent.punch.in_(punches))
    sources = _chosen(filters.source, limit=MAX_CHOICES, message="Select at most 30 capture sources.")
    if sources:
        conditions.append(AttendanceEvent.source.in_(sources))
    clock_qualities = _chosen(filters.clock_quality, limit=10, message="Select at most 10 clock states.")
    if clock_qualities:
        conditions.append(AttendanceEvent.clock_quality.in_(clock_qualities))

    skips = _chosen(filters.auto_release_skip, limit=MAX_CHOICES, message="Select at most 30 skip reasons.")
    if skips:
        conditions += [AttendanceEvent.id.in_(_skipped_event_ids(db, skips, now)), *_held()]
    if filters.auto_release_review:
        conditions += [
            AttendanceEvent.id.in_(
                select(Item.attendance_event_id).join(Job, Job.id == Item.job_id)
                .where(_releaser()._auto_jobs(), Item.status == "NEEDS_REVIEW")
            ),
            AttendanceEvent.oracle_confirmed_at.is_(None),
        ]

    try:
        lower = parse_datetime(filters.from_time) if filters.from_time else None
        upper = parse_datetime(filters.to_time) if filters.to_time else None
    except ValueError as error:
        raise FilterError("Choose a valid date range.") from error
    if lower is not None:
        conditions.append(AttendanceEvent.device_event_time >= lower)
    if upper is not None:
        # to_exclusive=true is for whole-day windows ending at the next
        # midnight; older callers keep the inclusive bound.
        conditions.append(
            AttendanceEvent.device_event_time < upper if filters.to_exclusive
            else AttendanceEvent.device_event_time <= upper
        )

    branches = [
        [*conditions, *[condition for alternative in combination for condition in alternative]]
        for combination in product(*splits)
    ]
    return Plan(branches=branches, exact=exact, notify=bool(notify_status), wide=held_synced)


# Reading ----------------------------------------------------------------------


def _passes(exact):
    """``exact`` as a value per punch, never as a join.

    Written as a plain condition PostgreSQL may turn the lookup into a join
    driven from the machine user list and read every punch of every listed
    user; as a value it is computed only for the rows it is asked for.
    """
    return case((and_(*exact), 1), else_=0)


def _statement(plan: Plan, conditions, *columns):
    statement = select(*columns)
    if plan.notify:
        statement = statement.outerjoin(
            AttendanceCheckinNotification,
            AttendanceCheckinNotification.attendance_event_id == AttendanceEvent.id,
        )
    return statement.where(*conditions)


def _candidates(db: Session, plan: Plan, *, below, above, size: int) -> list:
    """The next ``size`` candidates, newest first: (id,) or, with ``exact``, (id, passes)."""
    columns = [AttendanceEvent.id]
    if plan.exact:
        columns.append(_passes(plan.exact))
    found: list = []
    for conditions in plan.branches:
        statement = _statement(plan, conditions, *columns)
        if below is not None:
            statement = statement.where(AttendanceEvent.id < below)
        if above is not None:
            statement = statement.where(AttendanceEvent.id > above)
        found.extend(db.execute(statement.order_by(AttendanceEvent.id.desc()).limit(size)).all())
    if len(plan.branches) > 1:
        found.sort(key=lambda row: row[0], reverse=True)
        del found[size:]
    return found


def read_ids(db: Session, plan: Plan, *, need: int, below=None, above=None,
             budget: int | None = None, seconds: float | None = None):
    """Up to ``need`` matching IDs, newest first.

    Returns (ids, lowest ID examined, whether the whole range was read). With
    ``exact`` conditions candidates are read in growing windows, each within a
    span of ``SCAN_SPAN`` IDs so that no single statement can read the whole
    table when candidates are few. The scan stops at the last ID taken, at the
    end of the range, or when ``budget`` candidates or ``seconds`` are used up.
    """
    if plan.empty:
        return [], below, True
    if not plan.exact:
        ids = [row[0] for row in _candidates(db, plan, below=below, above=above, size=need)]
        return ids, (ids[-1] if ids else below), len(ids) < need
    found: list[int] = []
    budget = PAGE_SCAN_BUDGET if budget is None else budget
    largest = budget if plan.wide else SCAN_WINDOW_MAX
    size = largest if plan.wide else max(SCAN_WINDOW_MIN, need * 2)
    deadline = time.monotonic() + (PAGE_SCAN_SECONDS if seconds is None else seconds)
    lowest = above or 0
    examined = below
    if examined is None and not plan.wide:
        # Spans are counted down from the newest punch.
        examined = (db.scalar(select(func.max(AttendanceEvent.id))) or 0) + 1
    while True:
        size = max(1, min(size, largest, budget))
        # A wide plan computes its whole set of IDs whatever the range: no span.
        floor = lowest if plan.wide else max(lowest, examined - SCAN_SPAN - 1)
        window = _candidates(
            db, plan, below=examined, above=floor if floor > 0 or above is not None else None, size=size,
        )
        for event_id, passes in window:
            if passes:
                found.append(event_id)
                if len(found) == need:
                    # Stop at the last punch taken; the rest is read by the next page.
                    return found, event_id, False
        if len(window) == size:
            examined = window[-1][0]
        elif floor > lowest:
            # Every candidate of this span was read: go on below it.
            examined = floor + 1
        else:
            return found, (window[-1][0] if window else examined), True
        budget -= len(window)
        if budget <= 0 or time.monotonic() >= deadline:
            return found, examined, False
        size *= 4


def page(db: Session, plan: Plan, *, limit: int, cursor: int | None = None, after: int | None = None) -> Page:
    """One page, newest first: rows with ID below ``cursor`` and above ``after``."""
    ids, examined, complete = read_ids(db, plan, need=limit + 1, below=cursor or None, above=after)
    partial = False
    if len(ids) > limit:
        ids = ids[:limit]
        next_cursor = ids[-1]
    elif complete:
        next_cursor = None
    else:
        next_cursor, partial = examined, True
    # The rows and their linkage labels in one statement. The labels are the
    # filters' own SQL expressions, so a label and a filter can never disagree.
    loaded = {
        row[0].id: row
        for row in db.execute(
            select(
                AttendanceEvent,
                _passes([_saved_cnic_missing()]),
                _passes([synced_cnic_available_expression()]),
                _passes([cnic_not_linked_expression()]),
            ).where(AttendanceEvent.id.in_(ids))
        ).all()
    } if ids else {}
    ids = [event_id for event_id in ids if event_id in loaded]
    return Page(
        [loaded[event_id][0] for event_id in ids], next_cursor, partial,
        {event_id: tuple(loaded[event_id][1:]) for event_id in ids},
    )


def count(db: Session, plan: Plan) -> tuple[int | None, bool]:
    """(matching punches up to ``COUNT_CAP``, whether there are more).

    Bounded in rows and in time; (None, True) when the database could not
    answer in time, never an error.
    """
    if plan.empty:
        return 0, False
    total = 0
    postgres = db.get_bind().dialect.name == "postgresql"
    try:
        with db.begin_nested():
            if postgres:
                # A failed count ends with its savepoint, and so does this
                # setting. A finished one releases the savepoint, which keeps
                # it: the limit the request had is put back below.
                before = db.scalar(text("SELECT current_setting('statement_timeout')"))
                db.execute(text(f"SET LOCAL statement_timeout = '{int(COUNT_TIMEOUT_MS)}ms'"))
            for conditions in plan.branches:
                statement = _statement(plan, conditions, AttendanceEvent.id)
                if plan.exact:
                    statement = statement.where(_passes(plan.exact) == 1)
                counted = statement.limit(COUNT_CAP + 1 - total).subquery()
                total += int(db.scalar(select(func.count()).select_from(counted)) or 0)
                if total > COUNT_CAP:
                    break
            if postgres:
                db.execute(text("SELECT set_config('statement_timeout', :value, true)"), {"value": before})
    except OperationalError as error:
        if not database_busy(error):
            raise
        return None, True
    return min(total, COUNT_CAP), total > COUNT_CAP


def not_confirmed() -> list:
    """Punches Oracle does not hold yet (what a manual send may still offer)."""
    return [
        AttendanceEvent.oracle_confirmed_at.is_(None),
        AttendanceEvent.ords_status.not_in(CONFIRMED_STATUSES),
    ]


def event_ids(db: Session, plan: Plan) -> tuple[list[int], bool]:
    """(IDs of matching punches Oracle has not confirmed, newest first, at most ``IDS_CAP``; whether there are more)."""
    unconfirmed = Plan(
        branches=[[*conditions, *not_confirmed()] for conditions in plan.branches],
        exact=plan.exact, notify=plan.notify, wide=plan.wide,
    )
    ids, _examined, complete = read_ids(
        db, unconfirmed, need=IDS_CAP + 1, budget=IDS_SCAN_BUDGET, seconds=IDS_SCAN_SECONDS,
    )
    return ids[:IDS_CAP], len(ids) > IDS_CAP or not complete


# Row additions ------------------------------------------------------------------


def _machine_user_names(db: Session, rows) -> dict:
    """Per punch: today's name of the active machine user with its user ID, in bounded queries.

    Not for a punch of another machine than the one the people were read from:
    there the user ID is somebody else.
    """
    people: dict = {}
    keys = sorted({(row.zkt_device_id, row.user_id) for row in rows if row.zkt_device_id})
    for start in range(0, len(keys), 200):
        for person in db.execute(
            select(
                DeviceUser.zkt_device_id, DeviceUser.user_id, DeviceUser.display_name,
                ZKTDevice.identity_snapshot_serial, ZKTDevice.terminal_changed_at,
            ).join(ZKTDevice, ZKTDevice.id == DeviceUser.zkt_device_id).where(
                tuple_(DeviceUser.zkt_device_id, DeviceUser.user_id).in_(keys[start:start + 200]),
                DeviceUser.present.is_(True),
                DeviceUser.lifecycle_state == "ACTIVE",
            ).order_by(DeviceUser.id)
        ).all():
            people.setdefault((person.zkt_device_id, person.user_id), person)
    names: dict = {}
    for row in rows:
        person = people.get((row.zkt_device_id, row.user_id))
        if person is not None and not of_other_terminal(person, row.device_serial, row.captured_at):
            names[row.id] = person.display_name
    return names


def _automatic_attempts(db: Session, rows, now: datetime | None) -> dict:
    """The latest automatic-release attempt per punch that still says why it is held."""
    ids = [row.id for row in rows if row.oracle_confirmed_at is None]
    if not ids:
        return {}
    cutoff = retry_cutoff(db, now)
    latest: dict = {}
    for event_id, status, code, at in db.execute(
        select(Item.attendance_event_id, Item.status, Item.error_code, Job.created_at)
        .join(Job, Job.id == Item.job_id)
        .where(
            Item.attendance_event_id.in_(ids), _releaser()._auto_jobs(),
            # The current pass, and anything that stopped for a person to look at.
            or_(Job.created_at >= cutoff, Item.status == "NEEDS_REVIEW"),
        ).order_by(Item.attendance_event_id, Item.id.desc())
    ).all():
        latest.setdefault(event_id, (status, code, at))
    return latest


def page_additions(db: Session, page: Page, force_metadata: dict, *, now: datetime | None = None) -> dict[int, dict]:
    """Per row: ``identity_link``, ``cnic_not_linked``, ``person_name`` (+ source), ``auto_release``.

    Bounded queries per page (machine user names in chunks, one read of the
    automatic attempts), never one per row.
    """
    rows, links = page.rows, page.links
    if not rows:
        return {}
    approved = {
        event_id: ((metadata or {}).get("approved_identity") or {}).get("display_name")
        for event_id, metadata in force_metadata.items()
    }
    listed = _machine_user_names(
        db, [row for row in rows if not row.display_name and not approved.get(row.id)],
    )
    attempts = _automatic_attempts(db, rows, now)
    additions: dict[int, dict] = {}
    for row in rows:
        missing, synced, not_linked = links.get(row.id, (1, 0, 0))
        if row.display_name:
            name, source = row.display_name, "PUNCH"
        elif approved.get(row.id):
            name, source = approved[row.id], "APPROVAL"
        else:
            name = listed.get(row.id) or None
            source = "MACHINE_USER" if name else None
        automatic = None
        status, code, at = attempts.get(row.id, (None, None, None))
        still_held = row.ords_status in UNKNOWN_SYNCED_HELD_STATUSES and row.oracle_confirmed_at is None
        if (status == "SKIPPED" and still_held) or (status == "NEEDS_REVIEW" and row.oracle_confirmed_at is None):
            automatic = {"status": status, "code": code, "group": hold_reasons.group_of(code), "at": at}
        additions[row.id] = {
            "identity_link": "SAVED" if not missing else "SYNCED" if synced else "NOT_LINKED",
            "cnic_not_linked": bool(not_linked),
            "person_name": name,
            "person_name_source": source,
            "auto_release": automatic,
        }
    return additions


# Suggestions ---------------------------------------------------------------------


def _match_rank(query: str, *texts) -> int:
    """0 exact, 1 starts with, 2 contains."""
    folded = [value.casefold() for value in texts if value]
    if query in folded:
        return 0
    return 1 if any(value.startswith(query) for value in folded) else 2


def suggest_devices(db: Session, query: str, *, limit: int = SUGGEST_DEVICES) -> list[dict]:
    """Devices whose name or zone holds every word, best match first.

    Removed boards, spares and linked backups are left out: choosing a main
    device already brings their punches.
    """
    words = query.casefold().split()
    if not words:
        return []
    found = []
    for connector in db.scalars(select(Connector).where(
        Connector.active.is_(True), Connector.removed_at.is_(None), Connector.is_spare.is_(False),
        Connector.redundancy_role != ROLE_BACKUP,
    )).all():
        naming = connector_naming.naming(connector)
        texts = (connector.display_name, connector.zone_name, naming["friendly_name"])
        haystack = " ".join(value.casefold() for value in texts if value)
        if all(word in haystack for word in words):
            found.append((
                _match_rank(" ".join(words), *texts), (connector.display_name or "").casefold(), connector.id,
                {
                    "connector_id": connector.connector_id,
                    "display_name": connector.display_name,
                    "zone_name": connector.zone_name,
                    "friendly_name": naming["friendly_name"],
                    "division": naming["division"],
                },
            ))
    return [row[-1] for row in sorted(found, key=lambda row: row[:3])[:limit]]


def suggest(db: Session, query: str) -> dict:
    """People and devices for the attendance search box."""
    from zk_add import people_read

    text_value = " ".join(query.split())
    return {
        "people": people_read.suggest_people(db, text_value),
        "devices": [] if cnic_from_text(text_value) else suggest_devices(db, text_value),
    }
