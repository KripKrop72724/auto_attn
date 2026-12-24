"""Read-only checks behind an administrator's manual Oracle send.

A manual send overrides ADD's delivery holds, so it must never be the step
that delivers an impossible time or silently attributes an older punch to
whoever holds the terminal user ID today. Nothing here writes attendance or
changes the automatic identity proof; it only reads and reuses it.

Who held a terminal user ID when a punch happened is judged from everything
ADD retained about that user ID, not only from the current roster:

* retained identity intervals covering the punch time (including revoked ones
  and ones recorded for another terminal UID),
* the CNIC hash the terminal itself captured with the punch,
* deleted identities (tombstones) for the same user ID or UID removed at or
  after the punch time,
* the terminal user the punch was linked to at ingest,
* the name saved with the punch,
* the machine the punch was made on: on another machine than the one today's
  people were read from, the same user ID is somebody else, and only that
  machine's own records can name the person, and
* when nothing covers the punch, the retained interval that ended just before
  it and the one that started just after it (and whether the punch precedes
  ADD's first record of the user ID).

Any other CNIC (or another person with an unknown CNIC) in that evidence is a
conflict, and so is an unresolved duplicate CNIC. Only evidence that names
exactly one CNIC at punch time can supply that CNIC; today's CNIC is used
without asking only when ADD's own records at punch time show nothing else.

A punch in a break between two records of the same terminal user with the same
CNIC takes that CNIC, as if covered (today's CNIC only for today's terminal
user record). When the records around an uncovered punch disagree, a CNIC is
offered only from a record that is close to the punch in time: the old CNIC
only from today's own terminal user record that ended at most
``NEAR_RECORD_GAP`` before the punch with no deletion in between, and today's
CNIC only when its record started at most ``NEAR_RECORD_GAP`` after the punch.
A record on one side only (before ADD's first record, after its last) never
supplies another CNIC, and never lets today's CNIC override it.
"""

from __future__ import annotations

import logging
import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import timedelta
from types import SimpleNamespace

from sqlalchemy import and_, func, or_, select, tuple_
from sqlalchemy.orm import Session, aliased

from zk_add.crypto import decrypt_cnic, decrypt_text, format_cnic, normalize_cnic
from zk_add.models import (
    AttendanceIdentityHistory as History,
    Connector,
    DeviceUser,
    IdentityTombstone,
    ZKTDevice,
)
from zk_add.settings import settings
from zk_add.terminal_change import of_other_terminal
from zk_add.time_utils import ensure_utc, utc_now

log = logging.getLogger(__name__)

CLOCK_INVALID = "CLOCK_INVALID"
TIME_IMPOSSIBLE = "TIME_IMPOSSIBLE"
TIME_REFUSALS = frozenset({CLOCK_INVALID, TIME_IMPOSSIBLE})

# Which CNIC the terminal held for this user ID when the punch happened.
MATCHES_CURRENT = "MATCHES_CURRENT"  # ADD's records at punch time show only today's CNIC
DIFFERS = "DIFFERS"  # they name exactly one other CNIC (Toheed: edited on the terminal 19 Oct)
# Another CNIC or person, but not one usable CNIC: never sent on ADD's own
# records; only an administrator stating that HR confirmed who punched can.
CONFLICT = "CONFLICT"
# No record covers the punch; the old CNIC's record ended before it and
# today's started after it, so the CNIC changed around the punch.
CHANGED_NEAR_PUNCH = "CHANGED_NEAR_PUNCH"
AMBIGUOUS = "AMBIGUOUS"  # records exist but do not prove today's CNIC (revoked, other UID, other user)
NONE = "NONE"  # no record at all (pre-history, a new hire's first punches, no CNIC then)

# Evidence notes shown to the administrator. They never carry a CNIC.
REVOKED_RECORD = "REVOKED_RECORD"
OTHER_UID_RECORD = "OTHER_UID_RECORD"
CAPTURED_CNIC_DIFFERS = "CAPTURED_CNIC_DIFFERS"
CAPTURED_CNIC_MATCHES = "CAPTURED_CNIC_MATCHES"
PREVIOUS_HOLDER_DELETED = "PREVIOUS_HOLDER_DELETED"
PUNCH_LINKED_TO_OTHER_USER = "PUNCH_LINKED_TO_OTHER_USER"
UID_DIFFERS = "UID_DIFFERS"
IDENTITY_CONFLICT_UNRESOLVED = "IDENTITY_CONFLICT_UNRESOLVED"
CNIC_CHANGED_NEAR_PUNCH = "CNIC_CHANGED_NEAR_PUNCH"
RECORDS_TRUNCATED = "RECORDS_TRUNCATED"
PUNCH_TIME_CNIC_HELD_BY_OTHER = "PUNCH_TIME_CNIC_HELD_BY_OTHER"
# ADD's first record of this terminal user ID starts after the punch: a user
# ID reused before ADD's history began cannot be detected.
PUNCH_BEFORE_FIRST_OBSERVATION = "PUNCH_BEFORE_FIRST_OBSERVATION"
# No record covers the punch, but the records just before and after it are
# the same terminal user with the same CNIC (a break, not a change).
GAP_BRIDGED_SAME_CNIC = "GAP_BRIDGED_SAME_CNIC"
# The name saved with the punch is not today's user's name.
NAME_DIFFERS = "NAME_DIFFERS"
# The terminal user holding the record before the punch was deleted between
# that record's end and the punch: that record says nothing about the punch.
RECORD_HOLDER_DELETED_BEFORE_PUNCH = "RECORD_HOLDER_DELETED_BEFORE_PUNCH"
# The punch was made on another machine than the one today's people were read
# from (zk_add.terminal_change).
OTHER_TERMINAL = "OTHER_TERMINAL"
# Signals that stop "matches today's CNIC" without naming another CNIC.
SOFT_SIGNALS = frozenset({
    REVOKED_RECORD, OTHER_UID_RECORD, PREVIOUS_HOLDER_DELETED, PUNCH_LINKED_TO_OTHER_USER,
    UID_DIFFERS, IDENTITY_CONFLICT_UNRESOLVED,
})
# Signals that refuse a manual send outright (CONFLICT) whatever else is seen:
# two active terminal users claim today's CNIC and nobody resolved it, or ADD
# cannot read every record at the punch time.
REFUSING_SIGNALS = frozenset({IDENTITY_CONFLICT_UNRESOLVED, RECORDS_TRUNCATED})

# Where a punch that no record covers sits in the user ID's retained history.
NO_RECORDS = "NO_RECORDS"
BEFORE_FIRST_RECORD = "BEFORE_FIRST_RECORD"
BETWEEN_RECORDS = "BETWEEN_RECORDS"
AFTER_LAST_RECORD = "AFTER_LAST_RECORD"

# How a single other punch-time CNIC is known.
COVERING_RECORD = "COVERING_RECORD"
BRIDGED_GAP = "BRIDGED_GAP"
# Today's own terminal user record held it until at most NEAR_RECORD_GAP
# before the punch; today's CNIC was first recorded after the punch.
RECORD_BEFORE_PUNCH = "RECORD_BEFORE_PUNCH"

# How close to an uncovered punch a record must end (or start) to be offered
# as evidence of who held the user ID: one missed 15-minute user snapshot
# closes every interval, so a routine break between records is up to about
# 30 minutes long.
NEAR_RECORD_GAP = timedelta(minutes=30)

# Saved with an approval that sends a punch-time CNIC another active terminal
# user holds today; a later approval check stops if this appears unaccepted.
HELD_BY_OTHER_TOKEN = "HELD_BY_OTHER"

HELD_FOR_SNAPSHOT = frozenset({"BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT"})
# Identity resolution states the automatic proof (synced_cnic_identity_proven) accepts.
AUTO_RELEASE_RESOLUTION_STATUSES = frozenset({
    "BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT", "BLOCKED_PROVENANCE", "RESOLVED_SYNCED_CNIC",
})
KEY_CHUNK = 50
CHUNK_ROW_LIMIT = 5000
PER_KEY_LIMIT = 500
MAX_COVERING = 100


def time_refusal(event) -> str | None:
    """A punch whose time cannot be true must never reach Oracle by hand.

    24 Sep: a manual send delivered rows dated 2027-10-11 and 2074-08-24.
    """
    from zk_add.service import MAX_DEVICE_CLOCK_LEAD, attendance_device_time_is_plausible

    if event.clock_quality == "INVALID":
        return CLOCK_INVALID
    if event.device_event_time is None or event.captured_at is None:
        return TIME_IMPOSSIBLE
    when = ensure_utc(event.device_event_time)
    if (
        not attendance_device_time_is_plausible(when, event.captured_at)
        or when > utc_now() + MAX_DEVICE_CLOCK_LEAD
        or (
            event.received_at is not None
            and when > ensure_utc(event.received_at) + MAX_DEVICE_CLOCK_LEAD
        )
    ):
        return TIME_IMPOSSIBLE
    return None


def safe_cnic(encrypted: str | None) -> str | None:
    """Decrypt a CNIC without ever failing the caller's transaction."""
    try:
        return normalize_cnic(decrypt_cnic(encrypted))
    except Exception:
        return None


def safe_text(encrypted: str | None) -> str | None:
    try:
        return decrypt_text(encrypted)
    except Exception:
        return None


@dataclass
class PunchEvidence:
    """Everything ADD retained about who held a terminal user ID at one punch."""

    covering: list = field(default_factory=list)
    before: History | None = None
    after: History | None = None
    tombstones: list = field(default_factory=list)  # deleted at or after the punch
    earlier_deletions: list = field(default_factory=list)  # deleted before the punch
    prior_user: DeviceUser | SimpleNamespace | None = None
    truncated: bool = False
    conflict_resolved: bool = False
    other_terminal: bool = False


@dataclass(frozen=True)
class PunchTimeIdentity:
    state: str
    cnic_hash: str | None = None  # the single punch-time CNIC hash (DIFFERS)
    interval: History | None = None  # the retained interval that names it (DIFFERS)
    evidence_hashes: frozenset = frozenset()  # every CNIC hash seen at or near punch time
    # Every other person whose CNIC ADD never had, by terminal user record: an
    # approval accepts the ones it was shown, and another one found later stops it.
    unknown_holders: frozenset = frozenset()
    unknown_sources: tuple = ()  # (terminal user record id, what ADD kept of that person) for display
    signals: frozenset = frozenset()
    continuity: bool = False  # DIFFERS: the same terminal user record, only its CNIC changed
    history_ids: tuple[int, ...] = ()
    good_intervals: tuple = ()  # non-revoked intervals for the punch's UID at punch time
    sources: tuple = ()  # (cnic hash, object with cnic_encrypted) for display
    uid_matches_current: bool = True
    position: str | None = None  # where an uncovered punch sits among the retained records
    first_observed_at: object = None  # BEFORE_FIRST_RECORD: when ADD first recorded the user ID
    basis: str | None = None  # how ``cnic_hash`` is known (COVERING_RECORD, BRIDGED_GAP, RECORD_BEFORE_PUNCH)
    # CHANGED_NEAR_PUNCH: today's CNIC was recorded within NEAR_RECORD_GAP after the punch.
    current_nearby: bool = False
    # Uncovered punch: when the record before it ended and the record after it started.
    record_before_until: object = None
    record_after_from: object = None

    @property
    def unknown_holder(self) -> bool:
        """Another person whose CNIC ADD never had is on record for this user ID."""
        return bool(self.unknown_holders)

    @property
    def cnic(self) -> str | None:
        """The single other CNIC at or near punch time; None when it cannot be read."""
        if self.interval is None:
            return None
        value = safe_cnic(self.interval.cnic_encrypted)
        from zk_add.crypto import cnic_lookup

        return value if value and cnic_lookup(value) == self.cnic_hash else None

    @property
    def display_name(self) -> str | None:
        return safe_text(self.interval.display_name_encrypted) if self.interval is not None else None


def _covers(history: History, when, tolerance: timedelta) -> bool:
    until = ensure_utc(history.observed_until)
    return ensure_utc(history.observed_from) <= when and (
        until >= when or (not history.closed and until >= when - tolerance)
    )


def _tolerance() -> timedelta:
    return timedelta(seconds=settings.identity_snapshot_capture_tolerance_seconds)


def _name_key(value: str | None) -> str:
    """A name compared case-, punctuation- and CNIC-suffix-insensitively."""
    from zk_add.identity import clean_display_name

    cleaned = clean_display_name(value or "")
    return " ".join(re.sub(r"[\W_]+", " ", cleaned.casefold()).split())


# Same person, written differently (docs/attendance-clarity.md, 3.2) ------------
#
# The name saved with a held punch is compared with today's terminal user's
# name before today's CNIC is sent without a person looking. Terminals cut
# names off, drop spaces and carry CNIC digits in the name field, so "is not
# the same string" would send thousands of one person's punches to a person
# for nothing; "is roughly similar" would send a reused user ID's punches
# under the new holder's CNIC. The rules below accept only a name written
# shorter or with CNIC digits, never another spelling.

NAME_SAME = "SAME"
NAME_SHORTER = "SHORTER"
NAME_DIFFERENT = "DIFFERENT"

# The shorter writing needs this many letters, and so does one of its pieces:
# "M.Ali" would otherwise match every Muhammad Ali, Mehmood Ali and Mumtaz Ali.
NAME_MIN_LETTERS = 4
# Name words that very many unrelated people carry: titles and the commonest
# words of a name. Letters inside these words of the longer name never count
# towards NAME_MIN_LETTERS.
#
# On a 24-byte terminal ADD itself cuts today's name when it writes the CNIC
# into the name field (identity.build_machine_name leaves 10 bytes, 8 for a
# shift worker), and the next user list saves the cut name. "Muhammad Aslam"
# is then "Muhammad A", a shift worker just "Muhammad": written shorter than
# every Muhammad's name. A match that rests on such a word alone says nothing
# about who punched, so a person decides.
#
# The list the owner agreed on 11 Dec 2026 (measured on production that day:
# 8 people, 44 punches move from automatic to "needs your decision"). Every
# word added here sends more punches to a person instead of releasing them.
NAME_COMMON_WORDS = frozenset({
    "muhammad", "mohammad", "muhammed", "mohammed", "mohd", "md", "m",
    "abdul", "syed", "hafiz", "malik", "sheikh", "shaikh", "ghulam",
    "chaudhry", "chaudhary", "choudhry", "chaudary",
    "rana", "raja", "mian", "haji",
    "khan", "shah", "ali", "ahmed", "ahmad", "hussain",
})
# "Muhammad" is also typed run together with the next word ("MuhammadAslam"):
# at the start of a longer word its letters do not count either, or
# "MuhammadAsif" would still be ADD's cut "Muhammad A" written longer.
_NAME_COMMON_STARTS = ("muhammad", "mohammad", "muhammed", "mohammed")
# Fewer digits than this at the end of a name are not a CNIC being typed.
NAME_CNIC_MIN_DIGITS = 6
# No person's name on a terminal comes near these; beyond them only a plain
# cut-off is looked for, so a freak name cannot make the comparison slow.
NAME_MAX_WORDS = 40
NAME_MAX_SHORT_LETTERS = 80
# A CNIC typed into the name: a run of digits at the end (dashes, dots or
# spaces inside it as people type them), with or without a separator before
# it, and ADD's own "-S" shift-worker marker before that.
_NAME_CNIC_DIGITS_RE = re.compile(
    r"^(?P<name>.*?)(?:[ _.\-]+S(?=[ _.\-]*\d))?[ _.\-]*"
    r"(?P<digits>\d(?:[ _.\-]?\d){%d,})$" % (NAME_CNIC_MIN_DIGITS - 1)
)


def _split_case(value: str) -> str:
    """A space where a name typed run together changes case: "SheikhAli" is "Sheikh Ali".

    Between a small and a capital letter, and before the last capital of a
    run of capitals followed by a small letter ("MIrfan" is "M Irfan").
    """
    characters = list(value)
    out: list[str] = []
    for index, character in enumerate(characters):
        if index and character.isupper():
            before = characters[index - 1]
            after = characters[index + 1] if index + 1 < len(characters) else ""
            if before.islower() or (before.isupper() and after.islower()):
                out.append(" ")
        out.append(character)
    return "".join(out)


def _name_words(value: str, *, split_case: bool = False) -> list[str]:
    """Lower-case words of letters and digits; anything else separates words.

    With ``split_case`` a change from small to capital letters separates words
    too, so a name typed run together keeps the word boundaries its writer showed.
    """
    words: list[str] = []
    word: list[str] = []
    value = unicodedata.normalize("NFKC", value)
    if split_case:
        value = _split_case(value)
    for character in value.casefold():
        if character.isalnum():
            word.append(character)
        elif unicodedata.category(character).startswith("M"):
            continue  # an accent or vowel mark belongs to its letter; it never splits a word
        elif word:
            words.append("".join(word))
            word = []
    if word:
        words.append("".join(word))
    return words


def _without_cnic_digits(value: str | None) -> tuple[str, str]:
    """(the name without a CNIC typed at its end, the digits that were removed)."""
    name = " ".join(str(value or "").split())
    match = _NAME_CNIC_DIGITS_RE.match(name)
    if match is None:
        return name, ""
    # Whatever script the digits were typed in, they are compared as 0-9.
    digits = "".join(
        str(unicodedata.decimal(character)) for character in match.group("digits") if character.isdecimal()
    )
    return match.group("name"), digits


def _common_letters(word: str) -> int:
    """How many letters at the start of a word of the longer name do not count.

    All of a common name word (``NAME_COMMON_WORDS``); the "Muhammad" of a
    word that starts with it run together ("muhammadaslam"); else none.
    """
    if word in NAME_COMMON_WORDS:
        return len(word)
    return next((len(common) for common in _NAME_COMMON_STARTS if word.startswith(common)), 0)


def _written_shorter(words: list[str], short_words: list[str]) -> bool:
    """``short_words`` are the longer name cut off, or made of the starts of its words in order.

    Only letters inside words of the longer name that are not common name
    words count towards ``NAME_MIN_LETTERS``. "Sohail Af" is "Sohail Afzal"
    cut off; "Muhammad A" is not known to be "Muhammad Aslam" rather than
    "Muhammad Asif".

    A piece never runs across a space or mark between two words of the
    shorter name: "Sheikh Ali" run together is "shei" + "khali", the start of
    "Sheikh Khalid", but "Ali" is not the start of "Khalid". A change from
    small to capital letters counts as such a boundary ("SheikhAli",
    "MumtaAhmed"). Inside one written word a piece may end only after a whole
    word of the longer name or a single initial: "mirfan" is "m" + "irfan" and
    "imtiazakbar" is "imtiaz" + "akbar", but "sheikhali" is not "shei" + "khali".
    """
    short = "".join(short_words)
    if len(short) < NAME_MIN_LETTERS:
        return False
    common = [_common_letters(word) for word in words]
    if "".join(words).startswith(short):
        # A cut-off: count the letters of the short form that fall in the
        # telling part of each word it covers.
        telling, position = 0, 0
        for word, skipped in zip(words, common):
            covered = max(0, min(len(word), len(short) - position))
            telling += max(0, covered - skipped)
            position += len(word)
        return telling >= NAME_MIN_LETTERS
    if len(words) > NAME_MAX_WORDS or len(short) > NAME_MAX_SHORT_LETTERS:
        return False
    # For each letter of ``short``: where the written word it is in ends. A piece ends there at the latest.
    word_end: list[int] = []
    for written in short_words:
        word_end.extend([len(word_end) + len(written)] * len(written))
    failed: set[tuple[int, int, bool]] = set()

    def fits(position: int, first_word: int, long_piece: bool) -> bool:
        # short[position:] cut into pieces, each the start of a different later word.
        if position == len(short):
            return long_piece
        state = (position, first_word, long_piece)
        if state in failed:
            return False
        end = word_end[position]
        for index in range(first_word, len(words)):
            word = words[index]
            size = 0
            while (
                size < len(word) and position + size < end
                and word[size] == short[position + size]
            ):
                size += 1
            for length in range(size, 0, -1):
                if position + length < end and length not in (1, len(word)):
                    # Ends inside a word typed run together: only after a whole
                    # word or an initial, never part-way through a word.
                    continue
                if fits(position + length, index + 1, long_piece or length - common[index] >= NAME_MIN_LETTERS):
                    return True
        failed.add(state)
        return False

    return fits(0, 0, False)


def name_check(saved: str | None, current: str | None, *, current_cnic: str | None = None) -> str | None:
    """How the name saved with a punch compares with today's user's name.

    ``SAME``: the same name (case, spaces, punctuation and a CNIC typed after
    it aside). ``SHORTER``: one is the other written shorter (cut off, a word
    dropped, an initial for a word), by letters that tell people apart (see
    ``NAME_COMMON_WORDS``). ``DIFFERENT``: anything else, including every
    spelling variant: a person decides. None: no name was saved with the
    punch, so the punch carries no name evidence.

    A name saved with the punch while today's user has none cannot be
    compared at all: that is ``DIFFERENT`` too, never "nothing against it".

    ``current_cnic`` is today's CNIC of the user. Digits typed after a name
    must be the start of it: other digits are another person's CNIC, a
    mistyped one or no CNIC at all, and the names are then different whatever
    the letters say. Without it such digits are ignored. The digits are only
    ever compared; they never become anyone's CNIC.
    """
    if not _name_key(saved):
        return None
    if not _name_key(current):
        return NAME_DIFFERENT
    saved_all, current_all = _name_words(saved or ""), _name_words(current or "")
    if saved_all == current_all:
        return NAME_SAME  # the same as written: nothing was removed to make them match
    cnic = re.sub(r"[^0-9]", "", current_cnic or "")
    (saved_name, saved_digits), (current_name, current_digits) = (
        _without_cnic_digits(saved), _without_cnic_digits(current),
    )
    if cnic and any(
        digits and not cnic.startswith(digits[:13]) for digits in (saved_digits, current_digits)
    ):
        return NAME_DIFFERENT
    if _name_key(saved) == _name_key(current):
        return NAME_SAME
    saved_words, current_words = _name_words(saved_name), _name_words(current_name)
    saved_compact, current_compact = "".join(saved_words), "".join(current_words)
    if not saved_compact or not current_compact:
        # Nothing but digits on one side: no name is left to compare.
        return NAME_DIFFERENT
    if saved_compact == current_compact:
        return NAME_SAME
    if not (saved_compact.isalpha() and current_compact.isalpha()):
        # A digit that is not a CNIC at the end ("Ali Khan 2") tells two people apart.
        return NAME_DIFFERENT
    longer, shorter_name = (
        (saved_words, current_name) if len(saved_compact) >= len(current_compact)
        else (current_words, saved_name)
    )
    # The shorter name keeps the word boundaries its writer showed, capitals included.
    shorter = _name_words(shorter_name, split_case=True)
    return NAME_SHORTER if _written_shorter(longer, shorter) else NAME_DIFFERENT


def names_differ(saved: str | None, current: str | None, *, current_cnic: str | None = None) -> bool:
    """Whether the name saved with a punch is another person's than today's user's.

    False for the same person written differently (see ``name_check``) and
    when no name was saved with the punch. True when a name was saved and
    today's user has none.
    """
    return name_check(saved, current, current_cnic=current_cnic) == NAME_DIFFERENT


def _isolated(session: Session, read):
    """Run a read whose failure the caller tolerates without spoiling its transaction.

    On PostgreSQL a failed statement aborts the whole transaction (a delivery
    claim batch, a snapshot). A savepoint confines it; SQLite has no such
    abort, and its driver does not nest transactions reliably.
    """
    if session.get_bind().dialect.name == "postgresql":
        with session.begin_nested():
            return read()
    return read()


def _bridges(before: History, after: History, uid_ok) -> bool:
    """The same terminal user and UID, holding the same CNIC, on both sides of a break."""
    return bool(
        before.cnic_lookup_hash
        and before.cnic_lookup_hash == after.cnic_lookup_hash
        and before.device_user_id == after.device_user_id
        and before.uid == after.uid
        and not before.revoked and not after.revoked
        and uid_ok(before) and uid_ok(after)
    )


def _event_key(event):
    if not (event.zkt_device_id and event.device_serial and event.user_id and event.device_event_time):
        return None
    return (event.zkt_device_id, event.device_serial, event.user_id)


def _key_match(key):
    return and_(
        History.zkt_device_id == key[0],
        History.terminal_serial == key[1],
        History.user_id == key[2],
    )


def _neighbours(session: Session, windows: dict, *, before: bool) -> dict:
    """The nearest interval ending before (or starting after) each key's window."""
    tolerance = _tolerance()
    partition = (History.zkt_device_id, History.terminal_serial, History.user_id)
    if before:
        order = (History.observed_until.desc(), History.id.desc())
        bounds = [
            and_(_key_match(key), History.observed_until < low - tolerance)
            for key, (low, _high) in windows.items()
        ]
    else:
        order = (History.observed_from.asc(), History.id.asc())
        bounds = [
            and_(_key_match(key), History.observed_from > high)
            for key, (_low, high) in windows.items()
        ]
    ranked = select(
        History, func.row_number().over(partition_by=partition, order_by=order).label("rank")
    ).where(or_(*bounds)).subquery()
    nearest = aliased(History, ranked)
    return {
        (row.zkt_device_id, row.terminal_serial, row.user_id): row
        for row in session.scalars(select(nearest).where(ranked.c.rank == 1)).all()
    }


ORDERING = (
    History.zkt_device_id, History.terminal_serial, History.user_id,
    History.observed_from, History.id,
)


@dataclass
class _Span:
    """One terminal user ID's punches read as one time window."""

    key: tuple
    times: list  # the punch times, sorted
    rows: list = field(default_factory=list)
    before: History | None = None
    after: History | None = None
    truncated: bool = False

    @property
    def low(self):
        return self.times[0]

    @property
    def high(self):
        return self.times[-1]


def _window(key, low, high):
    return and_(
        _key_match(key), History.observed_from <= high,
        History.observed_until >= low - _tolerance(),
    )


def _read_span(session: Session, span: _Span) -> list[_Span]:
    """Read one terminal user ID's window, halving it until each part reads in full.

    A long selection for one user ID can overlap hundreds of intervals (every
    incomplete snapshot closes them all). Splitting by punch time keeps each
    read bounded; only a single punch time overlapping more than
    ``PER_KEY_LIMIT`` intervals is unprovable.
    """
    rows = session.scalars(
        select(History).where(_window(span.key, span.low, span.high))
        .order_by(*ORDERING).limit(PER_KEY_LIMIT + 1)
    ).all()
    distinct = sorted(set(span.times))
    if len(rows) > PER_KEY_LIMIT and len(distinct) > 1:
        pivot = distinct[len(distinct) // 2]
        return [
            part
            for times in (
                [when for when in span.times if when < pivot],
                [when for when in span.times if when >= pivot],
            )
            for part in _read_span(session, _Span(span.key, times))
        ]
    span.rows = rows[:PER_KEY_LIMIT]
    span.truncated = len(rows) > PER_KEY_LIMIT
    bounds = {span.key: (span.low, span.high)}
    span.before = _neighbours(session, bounds, before=True).get(span.key)
    span.after = _neighbours(session, bounds, before=False).get(span.key)
    return [span]


def _read_spans(session: Session, spans: list[_Span]) -> list[_Span]:
    """Intervals and neighbours for many terminal user IDs, in bounded batches."""
    done: list[_Span] = []
    for start in range(0, len(spans), KEY_CHUNK):
        chunk = spans[start:start + KEY_CHUNK]
        windows = {span.key: (span.low, span.high) for span in chunk}
        rows = session.scalars(
            select(History).where(or_(*[_window(key, *bounds) for key, bounds in windows.items()]))
            .order_by(*ORDERING).limit(CHUNK_ROW_LIMIT + 1)
        ).all()
        if len(rows) > CHUNK_ROW_LIMIT:
            # Unusually many intervals: read each terminal user ID on its own.
            for span in chunk:
                done.extend(_read_span(session, span))
            continue
        by_key: dict = defaultdict(list)
        for row in rows:
            by_key[(row.zkt_device_id, row.terminal_serial, row.user_id)].append(row)
        before = _neighbours(session, windows, before=True)
        after = _neighbours(session, windows, before=False)
        for span in chunk:
            span.rows, span.before, span.after = by_key.get(span.key, []), before.get(span.key), after.get(span.key)
            done.append(span)
    return done


def load_punch_evidence(session: Session, events, users: dict) -> dict[int, PunchEvidence]:
    """Bounded, batched evidence for many punches.

    ``users`` maps an event id to the single current active terminal user
    (or None). Queries are chunked by terminal user ID, each with its own
    time window, and a window too large to read in full is split by punch
    time, so a wide selection never reads a truncated interval list.
    """
    evidence = {event.id: PunchEvidence() for event in events}
    times: dict = defaultdict(list)
    for event in events:
        key = _event_key(event)
        if key is not None:
            times[key].append(ensure_utc(event.device_event_time))
    span_for: dict = {}
    for span in _read_spans(session, [_Span(key, sorted(values)) for key, values in sorted(times.items())]):
        for when in span.times:
            span_for[(span.key, when)] = span

    # Deleted identities that held the same user ID or UID.
    tombstone_keys = set()
    for event in events:
        if not event.zkt_device_id:
            continue
        tombstone_keys.add((event.zkt_device_id, "user_id", event.user_id))
        user = users.get(event.id)
        for uid in {event.uid, user.uid if user else None} - {None, ""}:
            tombstone_keys.add((event.zkt_device_id, "uid", uid))
    tombstones: dict = defaultdict(list)
    by_user_id = sorted((zkt, value) for zkt, kind, value in tombstone_keys if kind == "user_id" and value)
    by_uid = sorted((zkt, value) for zkt, kind, value in tombstone_keys if kind == "uid")
    for start in range(0, max(len(by_user_id), len(by_uid)), 200):
        conditions = []
        if by_user_id[start:start + 200]:
            conditions.append(tuple_(IdentityTombstone.zkt_device_id, IdentityTombstone.user_id).in_(
                by_user_id[start:start + 200]))
        if by_uid[start:start + 200]:
            conditions.append(tuple_(IdentityTombstone.zkt_device_id, IdentityTombstone.uid).in_(
                by_uid[start:start + 200]))
        for row in session.scalars(
            select(IdentityTombstone).where(or_(*conditions)).order_by(IdentityTombstone.id)
        ).all():
            tombstones[row.zkt_device_id].append(row)

    prior_ids = sorted({
        event.device_user_id for event in events
        if event.device_user_id and users.get(event.id) is not None
        and event.device_user_id != users[event.id].id
    })
    prior = {
        row.id: row for start in range(0, len(prior_ids), 500)
        for row in session.scalars(
            select(DeviceUser).where(DeviceUser.id.in_(prior_ids[start:start + 500]))
        ).all()
    }

    zkt_ids = {event.zkt_device_id for event in events if event.zkt_device_id}
    terminals = {
        row.id: row for row in session.scalars(select(ZKTDevice).where(ZKTDevice.id.in_(zkt_ids))).all()
    } if zkt_ids else {}

    resolved: dict = {}
    tolerance = _tolerance()
    for event in events:
        item = evidence[event.id]
        user = users.get(event.id)
        item.other_terminal = of_other_terminal(
            terminals.get(event.zkt_device_id), event.device_serial, event.captured_at
        )
        key = _event_key(event)
        if key is not None:
            when = ensure_utc(event.device_event_time)
            span = span_for[(key, when)]
            rows = span.rows
            item.covering = sorted((row for row in rows if _covers(row, when, tolerance)), key=lambda row: row.id)
            item.truncated = span.truncated or len(item.covering) > MAX_COVERING
            earlier = [row for row in rows if ensure_utc(row.observed_until) < when]
            later = [row for row in rows if ensure_utc(row.observed_from) > when]
            if span.before is not None:
                earlier.append(span.before)
            if span.after is not None:
                later.append(span.after)
            item.before = max(earlier, key=lambda row: (ensure_utc(row.observed_until), row.id), default=None)
            item.after = min(later, key=lambda row: (ensure_utc(row.observed_from), row.id), default=None)
        if event.device_event_time is not None:
            when = ensure_utc(event.device_event_time)
            uids = {event.uid, user.uid if user else None} - {None, ""}
            deleted = [
                row for row in tombstones.get(event.zkt_device_id, [])
                if (row.user_id == event.user_id or row.uid in uids)
                and row.device_serial in {event.device_serial, None, ""}
                and (user is None or row.device_user_id != user.id)
                and row.created_at is not None
            ]
            item.tombstones = [row for row in deleted if ensure_utc(row.created_at) >= when]
            item.earlier_deletions = [row for row in deleted if ensure_utc(row.created_at) < when]
        if user is not None and event.device_user_id and event.device_user_id != user.id:
            item.prior_user = prior.get(event.device_user_id)
            if item.prior_user is None:
                # The linked terminal user row is gone: another person, CNIC unknown.
                item.prior_user = SimpleNamespace(
                    id=event.device_user_id, cnic_lookup_hash=None, cnic_encrypted=None,
                )
        if user is not None and user.identity_conflict_code:
            if user.id not in resolved:
                resolved[user.id] = _conflict_resolved(session, user)
            item.conflict_resolved = resolved[user.id]
    return evidence


def _conflict_resolved(session: Session, user: DeviceUser) -> bool:
    from zk_add.identity_conflicts import RESOLUTION_SAME_EMPLOYEE, valid_resolution_for_user
    from zk_add.models import ZKTDevice

    zkt = session.get(ZKTDevice, user.zkt_device_id)
    if zkt is None:
        return False
    try:
        # Called inside delivery claims: a failure must not abort that batch.
        resolution = _isolated(session, lambda: valid_resolution_for_user(session, zkt=zkt, user=user))
    except Exception:
        log.exception("Identity conflict resolution could not be read for user %s", user.id)
        return False
    return bool(resolution and resolution.resolution_type == RESOLUTION_SAME_EMPLOYEE)


def _todays_record(row, user) -> bool:
    """A record of today's own terminal user row and UID (an in-place edit keeps both)."""
    return bool(user is not None and row.device_user_id == user.id and row.uid == user.uid)


def _change_around_punch(event, user, before, after, earlier_deletions, uid_ok):
    """What an uncovered punch between the old CNIC's record and today's may use.

    Returns (record of the old CNIC to offer or None, offer today's CNIC,
    the old record's holder was deleted before the punch).

    Who punched depends on when the CNIC changed, which ADD never saw. So:

    * the old CNIC is offered only from today's own terminal user record
      (the CNIC was edited in place, like Toheed's) that ended at most
      NEAR_RECORD_GAP before the punch, with no deletion of its holder since;
    * today's CNIC is offered only when its record started at most
      NEAR_RECORD_GAP after the punch;
    * another terminal user's record that ended just before the punch means
      someone else may have punched: nothing is offered (a conflict).

    Neither near the punch is also a conflict.
    """
    when = ensure_utc(event.device_event_time)
    tolerance = _tolerance()
    ended = ensure_utc(before.observed_until)
    refuted = any(
        row.device_user_id == before.device_user_id
        and ended - tolerance <= ensure_utc(row.created_at) < when
        for row in earlier_deletions
    )
    old_near = when - ended <= NEAR_RECORD_GAP and not refuted
    old_usable = old_near and not before.revoked and uid_ok(before) and _todays_record(before, user)
    if old_near and not old_usable:
        return None, False, refuted
    current_near = bool(
        ensure_utc(after.observed_from) - when <= NEAR_RECORD_GAP
        and not after.revoked and uid_ok(after)
    )
    return (before if old_usable else None), current_near, refuted


def classify(event, user, current_hash: str | None, evidence: PunchEvidence) -> PunchTimeIdentity:
    """Name the CNIC ADD's records show for the punch time, or why it cannot."""
    covering = evidence.covering
    signals: set = set()
    hashes: set = set()
    unknown: dict = {}  # other people with no CNIC, by terminal user record
    sources: list = []
    uid_matches = bool(user is None or not event.uid or not user.uid or event.uid == user.uid)
    if not uid_matches:
        signals.add(UID_DIFFERS)
    if user is not None and user.identity_conflict_code and not evidence.conflict_resolved:
        signals.add(IDENTITY_CONFLICT_UNRESOLVED)
    if evidence.truncated:
        signals.add(RECORDS_TRUNCATED)
    if evidence.other_terminal:
        signals.add(OTHER_TERMINAL)

    def uid_ok(row) -> bool:
        return not event.uid or row.uid == event.uid

    for row in covering:
        hashes.add(row.cnic_lookup_hash)
        sources.append((row.cnic_lookup_hash, row))
        if row.revoked:
            signals.add(REVOKED_RECORD)
        if not uid_ok(row):
            signals.add(OTHER_UID_RECORD)
    captured = event.captured_cnic_lookup_hash
    if captured:
        hashes.add(captured)
        signals.add(CAPTURED_CNIC_MATCHES if captured == current_hash else CAPTURED_CNIC_DIFFERS)
    for row in evidence.tombstones:
        signals.add(PREVIOUS_HOLDER_DELETED)
        if row.cnic_lookup_hash:
            hashes.add(row.cnic_lookup_hash)
            sources.append((row.cnic_lookup_hash, row))
        else:
            unknown[row.device_user_id] = row
    prior = evidence.prior_user
    if prior is not None:
        signals.add(PUNCH_LINKED_TO_OTHER_USER)
        if prior.cnic_lookup_hash:
            hashes.add(prior.cnic_lookup_hash)
            sources.append((prior.cnic_lookup_hash, prior))
        else:
            unknown.setdefault(prior.id, prior)
    unknown_holder = bool(unknown)
    if user is not None and event.display_name and names_differ(
        event.display_name, user.display_name,
        # Today's CNIC is only compared with digits typed in a name: most
        # names have none, and the CNIC is then not read at all.
        current_cnic=(
            safe_cnic(user.cnic_encrypted)
            if any(character.isdigit() for character in event.display_name + (user.display_name or ""))
            else None
        ),
    ):
        # Soft evidence: the name saved with the punch is someone else's name.
        signals.add(NAME_DIFFERS)
    position = first_observed_at = before_until = after_from = None
    bridged: tuple = ()  # the same terminal user and CNIC on both sides of a break
    old_record = None  # CHANGED_NEAR_PUNCH: today's own record of the old CNIC, just before
    current_nearby = False  # CHANGED_NEAR_PUNCH: today's CNIC recorded just after
    if not covering and not captured:
        before, after = evidence.before, evidence.after
        position = (
            BETWEEN_RECORDS if before is not None and after is not None
            else BEFORE_FIRST_RECORD if after is not None
            else AFTER_LAST_RECORD if before is not None
            else NO_RECORDS
        )
        before_until = ensure_utc(before.observed_until) if before is not None else None
        after_from = ensure_utc(after.observed_from) if after is not None else None
        if position == BEFORE_FIRST_RECORD and event.device_event_time is not None:
            first_observed_at = after_from
            if first_observed_at - ensure_utc(event.device_event_time) > _tolerance():
                signals.add(PUNCH_BEFORE_FIRST_OBSERVATION)
        others = [row for row in (before, after) if row is not None and row.cnic_lookup_hash != current_hash]
        for row in others:
            hashes.add(row.cnic_lookup_hash)
            sources.append((row.cnic_lookup_hash, row))
            signals.add(CNIC_CHANGED_NEAR_PUNCH)
        if position == BETWEEN_RECORDS and _bridges(before, after, uid_ok):
            if before.cnic_lookup_hash != current_hash:
                bridged = (before, after)
                signals.add(GAP_BRIDGED_SAME_CNIC)
                signals.discard(CNIC_CHANGED_NEAR_PUNCH)
            elif _todays_record(before, user):
                # Today's own terminal user record, today's CNIC, both sides.
                bridged = (before, after)
                signals.add(GAP_BRIDGED_SAME_CNIC)
        elif position == BETWEEN_RECORDS and others == [before]:
            # The old CNIC before the punch, today's after it: the CNIC was
            # changed around the punch. Offer only what is near the punch.
            old_record, current_nearby, refuted = _change_around_punch(
                event, user, before, after, evidence.earlier_deletions, uid_ok,
            )
            if refuted:
                signals.add(RECORD_HOLDER_DELETED_BEFORE_PUNCH)
        # Anything else naming another CNIC around an uncovered punch (a
        # record on one side only, today's CNIC before and another after,
        # two other CNICs) offers nothing and is refused below.
    ids = tuple(row.id for row in covering) + tuple(row.id for row in bridged)
    good = [row for row in covering if not row.revoked and uid_ok(row)] + list(bridged)
    common = dict(
        evidence_hashes=frozenset(hashes), unknown_holders=frozenset(unknown),
        unknown_sources=tuple(sorted(unknown.items(), key=lambda pair: pair[0])),
        history_ids=ids, good_intervals=tuple(good), sources=tuple(sources),
        uid_matches_current=uid_matches, position=position, first_observed_at=first_observed_at,
        record_before_until=before_until, record_after_from=after_from,
    )
    if signals & REFUSING_SIGNALS:
        return PunchTimeIdentity(CONFLICT, signals=frozenset(signals), **common)

    good_hashes = {row.cnic_lookup_hash for row in good}
    if len(good_hashes) == 1 and next(iter(good_hashes)) != current_hash:
        punch_hash = next(iter(good_hashes))
        if hashes == {punch_hash} and not unknown_holder:
            chosen = max(good, key=lambda row: row.id)
            continuity = bool(
                user is not None and uid_matches and prior is None and not evidence.tombstones
                and not evidence.other_terminal
                and all(row.device_user_id == user.id and row.uid == user.uid for row in good)
            )
            return PunchTimeIdentity(
                DIFFERS, cnic_hash=punch_hash, interval=chosen,
                signals=frozenset(signals), continuity=continuity,
                basis=BRIDGED_GAP if bridged else COVERING_RECORD, **common,
            )
        return PunchTimeIdentity(CONFLICT, signals=frozenset(signals), **common)
    proven = bool(good) or captured == current_hash
    if evidence.other_terminal and not (proven and hashes <= {current_hash} and not unknown_holder):
        # That machine's own records do not name one person, and the user ID
        # says nothing about today's person of this machine.
        return PunchTimeIdentity(CONFLICT, signals=frozenset(signals), **common)
    if unknown_holder or hashes - {current_hash}:
        # The old CNIC's record ended before the punch and today's started
        # after it, and nothing else names anyone: offer what is near the
        # punch (see _change_around_punch). Any other holder, another CNIC
        # with no record on the other side, or nothing near enough to offer
        # is a conflict: ADD's records cannot say who punched.
        if (
            CNIC_CHANGED_NEAR_PUNCH in signals and len(hashes - {current_hash}) == 1
            and not unknown_holder
            and not signals & {CAPTURED_CNIC_DIFFERS, PREVIOUS_HOLDER_DELETED, PUNCH_LINKED_TO_OTHER_USER}
            and (current_nearby or old_record is not None)
        ):
            return PunchTimeIdentity(
                CHANGED_NEAR_PUNCH, signals=frozenset(signals),
                cnic_hash=old_record.cnic_lookup_hash if old_record is not None else None,
                interval=old_record, basis=RECORD_BEFORE_PUNCH if old_record is not None else None,
                current_nearby=current_nearby, **common,
            )
        return PunchTimeIdentity(CONFLICT, signals=frozenset(signals), **common)
    if proven and not signals & SOFT_SIGNALS:
        return PunchTimeIdentity(MATCHES_CURRENT, signals=frozenset(signals), **common)
    if covering or signals & SOFT_SIGNALS:
        return PunchTimeIdentity(AMBIGUOUS, signals=frozenset(signals), **common)
    return PunchTimeIdentity(NONE, signals=frozenset(signals), **common)


def approval_tokens(identity: PunchTimeIdentity, sent_hash: str | None, *, held_by_other: bool = False) -> frozenset:
    """``contradiction_tokens`` plus another active user holding the sent CNIC today."""
    tokens = set(contradiction_tokens(identity, sent_hash))
    if held_by_other:
        tokens.add(HELD_BY_OTHER_TOKEN)
    return frozenset(tokens)


def contradiction_tokens(identity: PunchTimeIdentity, sent_hash: str | None) -> frozenset:
    """Evidence against sending ``sent_hash``; an approval stores what it accepted.

    A revoked or other-UID record with the same CNIC is not a contradiction:
    it does not name anyone else, and a resolved duplicate-CNIC restore
    depends on that.
    """
    tokens = {f"CNIC:{value}" for value in identity.evidence_hashes if value and value != sent_hash}
    # One token per person: an approval that accepted one such person on
    # record does not accept a second one found afterwards.
    tokens.update(f"UNKNOWN_HOLDER:{value}" for value in identity.unknown_holders)
    for signal in (IDENTITY_CONFLICT_UNRESOLVED, RECORDS_TRUNCATED):
        if signal in identity.signals:
            tokens.add(signal)
    return frozenset(tokens)


def other_cnics_masked(identity: PunchTimeIdentity, current_hash: str | None) -> list[str]:
    """CNICs of every other identity in the punch-time evidence, in full.

    The name still says "masked" because the answer field does; the operator
    is shown each CNIC as it is, or "unreadable" when its record cannot be read.
    """
    from zk_add.crypto import cnic_lookup

    shown: dict[str, str] = {}
    for value, row in identity.sources:
        if not value or value == current_hash or value in shown:
            continue
        cnic = safe_cnic(row.cnic_encrypted)
        shown[value] = (format_cnic(cnic) if cnic and cnic_lookup(cnic) == value else None) or "unreadable"
    return sorted(shown.values())


NAME_NOT_KEPT = "name not kept"


def unknown_holder_names(identity: PunchTimeIdentity) -> list[str]:
    """The names ADD kept of the other people on record whose CNIC it never had.

    Shown to the administrator who must ask HR who punched. One entry per
    person; a person whose name ADD did not keep is listed as such.
    """
    names = []
    for _holder, row in identity.unknown_sources:
        name = (
            safe_text(row.display_name_encrypted) if isinstance(row, IdentityTombstone)
            else getattr(row, "display_name", None)
        )
        names.append(" ".join(str(name or "").split()) or NAME_NOT_KEPT)
    return sorted(names)


def punch_cnics_held_elsewhere(session: Session, pairs) -> set[tuple[str, int]]:
    """(hash, user id) pairs whose punch-time CNIC another active terminal user holds today."""
    hashes = sorted({value for value, _user_id in pairs if value})
    holders: dict = defaultdict(set)
    for start in range(0, len(hashes), 500):
        for value, user_id in session.execute(
            select(DeviceUser.cnic_lookup_hash, DeviceUser.id).where(
                DeviceUser.cnic_lookup_hash.in_(hashes[start:start + 500]),
                DeviceUser.present.is_(True),
                DeviceUser.lifecycle_state == "ACTIVE",
            )
        ).all():
            holders[value].add(user_id)
    return {(value, user_id) for value, user_id in pairs if holders.get(value, set()) - {user_id}}


def single_event_identity(session: Session, event, user, current_hash: str | None) -> PunchTimeIdentity:
    evidence = load_punch_evidence(session, [event], {event.id: user})[event.id]
    return classify(event, user, current_hash, evidence)


def database_guard_state(session: Session, *, event, zkt, user) -> str:
    """Ask the installed PostgreSQL release guard, without changing anything.

    The guard check is a SELECT over a proposed copy of the row. It runs in a
    savepoint so an unexpected database error cannot spoil the caller's
    transaction.
    """
    from zk_add.attendance_auto_release_guard import database_synced_cnic_release_proven

    if session.get_bind().dialect.name != "postgresql":
        return "NOT_APPLICABLE"
    try:
        with session.begin_nested():
            accepted = database_synced_cnic_release_proven(
                session, row=event, zkt=zkt, user=user,
            )
    except Exception:
        return "UNAVAILABLE"
    return "ACCEPTED" if accepted else "REJECTED"


def auto_release_preview(
    session: Session, event, *, user=None, identity: PunchTimeIdentity | None = None,
    include_guard: bool = True,
) -> dict:
    """Would ADD's own proof release this held punch without an administrator?

    ``at_next_snapshot``: the automatic proof passes now and the database
    guard does not reject it (an unreadable guard counts as pending), so the
    next user snapshot releases it. ``awaiting_snapshot``: the punch arrived
    after the latest snapshot and the next one can still prove it (normally
    within 15 minutes). A punch whose punch-time records contradict today's
    CNIC is never "awaiting": ADD cannot release it automatically.
    """
    from zk_add.service import synced_cnic_identity_proven

    result = {
        "held": event.ords_status in HELD_FOR_SNAPSHOT,
        "proof": False,
        "database_guard": "NOT_CHECKED",
        "at_next_snapshot": False,
        "awaiting_snapshot": False,
    }
    if not result["held"] or time_refusal(event):
        return result
    connector = session.get(Connector, event.connector_id)
    zkt = connector.zkt_device if connector else None
    if zkt is None:
        return result
    if user is None:
        users = session.scalars(select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_id == event.user_id,
            DeviceUser.lifecycle_state == "ACTIVE",
        ).limit(2)).all()
        if len(users) != 1:
            return result
        user = users[0]
    try:
        # Runs inside delivery claims and approvals: a failure must not abort them.
        result["proof"] = bool(_isolated(
            session, lambda: synced_cnic_identity_proven(session, connector, zkt, user, event),
        ))
    except Exception:
        # Unreadable retained data: the snapshot's own release fails the same
        # way, so nothing is released automatically.
        log.exception("Automatic identity proof could not be evaluated for event %s", event.id)
    if result["proof"]:
        result["database_guard"] = (
            database_guard_state(session, event=event, zkt=zkt, user=user)
            if include_guard else "NOT_CHECKED"
        )
        result["at_next_snapshot"] = result["database_guard"] != "REJECTED"
        return result
    result["awaiting_snapshot"] = _awaiting_snapshot(session, event, connector, zkt, user, identity)
    return result


def _awaiting_snapshot(session: Session, event, connector, zkt, user, identity) -> bool:
    """The punch arrived after the latest snapshot and the next one can still prove it.

    Only the preconditions the automatic proof (``synced_cnic_identity_proven``)
    checks that a new snapshot cannot change are required, so a punch the
    next snapshot can never release does not ask for "send now".
    """
    from zk_add.attendance_identity_evidence import source_evidence
    from zk_add.service import AUTO_SYNC_LIVE_EVENT_AGE

    live = event.source in {"LIVE", "LIVE_POLL"}
    snapshot_at = zkt.identity_snapshot_observed_at
    if not (
        (not event.captured_cnic_lookup_hash or event.captured_cnic_lookup_hash == user.cnic_lookup_hash)
        and user.present and user.cnic_lookup_hash and not user.identity_conflict_code
        and zkt.snapshot_complete and zkt.identity_snapshot_stable
        and zkt.confirmed_serial and zkt.confirmed_serial == zkt.serial
        and event.device_serial == zkt.confirmed_serial
        and event.clock_quality == "OK"
        and event.identity_resolution_status in AUTO_RELEASE_RESOLUTION_STATUSES
        and (snapshot_at is None or ensure_utc(event.captured_at) > ensure_utc(snapshot_at))
    ):
        return False
    if identity is not None and (
        identity.state not in {MATCHES_CURRENT, NONE}
        or contradiction_tokens(identity, user.cnic_lookup_hash)
    ):
        # ADD's records name someone else at punch time: never "about to release".
        return False
    if live:
        # The LIVE proof: the roster unchanged since before the punch, the
        # saved name today's name, and captured within minutes of the punch.
        changed_at = zkt.last_identity_change_at
        age = ensure_utc(event.captured_at) - ensure_utc(event.device_event_time)
        return bool(
            changed_at is not None
            and ensure_utc(event.device_event_time) >= ensure_utc(changed_at)
            and (not event.display_name or event.display_name.casefold() == (user.display_name or "").casefold())
            and timedelta(0) <= age <= AUTO_SYNC_LIVE_EVENT_AGE
        )
    return source_evidence(session, event, connector) is not None


CNIC_FORMAT_ALERT = "USER_CNIC_FORMAT_SUSPECT"


def refresh_cnic_format_alert(session: Session, connector: Connector, zkt) -> int:
    """Raise USER_CNIC_FORMAT_SUSPECT while an active user's name hides a CNIC typo.

    Such a user has no CNIC in ADD, so every punch is held. The alert names
    terminal user IDs only; the suspect digits are never parsed or stored.
    It is an INFO data-quality note with no health effect, and an unchanged
    set of users does not refresh it, so it never appears as a new warning
    inside a firmware HIL observation window.
    """
    from zk_add.identity import suspect_cnic_name
    from zk_add.service import open_alert_row, resolve_alert, upsert_alert

    suspect_user_ids = sorted(
        user.user_id
        for user in session.scalars(select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.lifecycle_state == "ACTIVE",
            DeviceUser.present.is_(True),
            DeviceUser.cnic_lookup_hash.is_(None),
        )).all()
        if suspect_cnic_name(safe_text(user.machine_name_encrypted))
    )
    if suspect_user_ids:
        details = {"affected_users": len(suspect_user_ids), "user_ids": suspect_user_ids[:50]}
        current = open_alert_row(session, connector, CNIC_FORMAT_ALERT)
        if current is None or (current.details or {}).get("user_ids") != details["user_ids"] or (
            (current.details or {}).get("affected_users") != details["affected_users"]
        ):
            upsert_alert(
                session,
                connector,
                code="USER_CNIC_FORMAT_SUSPECT",  # literal: the alert policy test reads it
                severity="INFO",
                message=(
                    "A terminal user name contains a CNIC in a format ADD cannot use "
                    "(for example a letter before the 13 digits, or dashes). Their punches "
                    "stay held. Confirm the CNIC with HR and set it in ADD Users."
                ),
                details=details,
            )
    else:
        resolve_alert(session, connector, code=CNIC_FORMAT_ALERT, touch_last_seen=False)
    return len(suspect_user_ids)


def suspect_user_count(users) -> int:
    from zk_add.identity import suspect_cnic_name

    return sum(
        1 for user in users
        if not user.cnic_lookup_hash
        and suspect_cnic_name(safe_text(user.machine_name_encrypted))
    )
