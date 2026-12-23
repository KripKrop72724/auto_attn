"""Automatic, paced release of "Held · CNIC on synced user" punches.

These are held punches with no CNIC saved on them whose terminal user has a
CNIC today, whether or not a name was saved with the punch (the terminal user
often got the CNIC, or got it typed correctly, only after punching).

The owner's switch (ON unless an administrator turned it OFF with their
password and a reason) keeps ADD's one-click quick release running from the
worker, so these punches never pile up as a separate chore. A one-shot
"Release all now" does the same while the switch is OFF, until no untried
punch remains.

Every batch is an ordinary ``attendance_direct_ords.quick_release``: the same
audited Direct ORDS approval, the same per-punch checks, the same skips. This
module only decides when and which punches to hand it:

* Paced and bounded. One small batch (``batch_size``) at most every
  ``min_interval_seconds``, and none while this releaser's approved punches
  still waiting for Oracle reach ``in_flight_limit``, so the forced Oracle
  lane stays bounded and live delivery keeps its priority.
* No re-picking. A punch the checks skipped stays in the filter; it is tried
  again at most every ``retry_hours`` (a roster or CNIC may be fixed later).
  Two things shorten that wait. A skip that fixes itself (the WAIT group of
  ``attendance_hold_reasons``: the punch changed while it was checked, it is
  already on its way, the terminal has not confirmed its newest record) is
  tried again on the next pass, at most ``NEXT_PASS_CHECK_LIMIT`` times in a
  retry window: the next time it comes up the punch is saved as
  ``STILL_WAITING`` instead of being checked, and waits like any other skip
  (some such skips never clear). And ``retry_from``, set by "Check skipped
  punches again now" and by a deploy that changes the rules, makes every
  earlier check stop counting, so the next pass checks every held punch
  again. A punch another approval holds READY is left to that approval while
  the approval can still send it; a READY item of a run that ended, or of a
  check whose preview expired before anyone approved it, no longer holds the
  punch (``held_by_live_approval``).
* One bad punch does not stall it. When a batch fails unexpectedly its
  punches are checked one at a time, each in a savepoint that is rolled back,
  to find the ones that fail; those are saved as tried (``CHECK_FAILED``) and
  the others are released together as one ordinary batch. A fault that makes
  every punch of a batch fail is not about one punch: nothing is saved and
  the error is raised, so the worker reports it.
* Bounded reads. Each batch reads the next newest punches below a saved
  cursor, plus any punch that arrived since the pass started, so a pass over
  the whole backlog reads it once. Reads are paced like batches (at most one
  every ``min_interval_seconds``, whether or not they found anything). When a
  pass reaches the oldest punch the releaser rests until the first punch it
  tried becomes eligible again, at most ``SCAN_REST_SECONDS``; while resting
  it reads only punches saved since (a short index range), so new punches are
  not delayed.
* The backlog count and the progress totals are computed here at most every
  ``count_interval_seconds`` and saved with a timestamp; the status endpoint
  reads them and the few active runs, never the whole table. The attempt is
  saved before the count runs, so a count that times out waits its interval
  too, and failures in a row back off further. The punches other approvals
  hold are counted separately, so a timeout there loses only that figure; the
  figure is dropped when a check it covered expires, and counted again then.
  Skips are counted by reason and by group for punches that are still held,
  from each punch's latest check, so the panel never shows a punch that has
  since been sent.

Turning the switch OFF only stops new batches: a batch being built when the
switch turns OFF is discarded (the switch is re-read under its row lock before
the batch is saved). Punches already approved stay in their Direct ORDS runs
and follow through to Oracle, which cannot be undone.
"""

from __future__ import annotations

import logging
import math
from datetime import datetime, timedelta

from pydantic import BaseModel, ConfigDict, Field, SecretStr
from sqlalchemy import and_, case, func, or_, select, text, update
from sqlalchemy.exc import OperationalError

from zk_add import attendance_direct_ords as direct
from zk_add import attendance_force_release as force_release
from zk_add import attendance_hold_reasons as hold_reasons
from zk_add import attendance_safe_repair as safe_repair
from zk_add.attendance_cnic_link import (
    UNKNOWN_SYNCED_HELD_STATUSES, held_synced_punches, unknown_synced_cnic_expression,
)
from zk_add.attendance_recovery import RecoveryError, _digest
from zk_add.audit import append_audit
from zk_add.crypto import decrypt_text, encrypt_text
from zk_add.db import database_busy, session_scope
from zk_add.models import (
    AttendanceEvent,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Job,
    UnknownIdentityAutoRelease as State,
)
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, iso_utc, parse_datetime, utc_now

log = logging.getLogger(__name__)

# Runs this releaser creates carry this actor (indexed) and a scope flag.
AUTO_ACTOR = "ADD automatic release"
SCOPE_FLAG = "automatic_unknown_release"
# One automatic tick at a time across ADD, whichever process runs it.
TICK_LOCK_KEY = 0x41_44_44_55_4E_4B_52
IN_FLIGHT_STATUSES = ("READY", "WAITING_ORACLE")
# Held punch IDs read per filter query, and at most per batch (head and tail each).
SCAN_WINDOW = 500
SCAN_BUDGET = 5_000
# Longest rest after a pass found nothing more to release (new punches are still read).
SCAN_REST_SECONDS = 15 * 60
# A count that failed this many times in a row waits 2**n count intervals (n capped).
COUNT_BACKOFF_STEPS = 2
# Saved counts older than this many count intervals (at least 5 minutes) are old:
# ``status`` says so and works out no speed from them.
COUNT_OLD_INTERVALS = 5
AUDIT_TARGET = "unknown_identity_auto_release"
# The runs that save READY items, and the statuses in which each never acts on
# them again: a Direct ORDS send completes only once no item is READY; a force
# release or repair run ends in its TERMINAL statuses. Any other action or
# status (running, waiting, paused, stopping, a check still in progress) may
# still send, so its READY items keep holding their punches.
ENDED_RUN_STATUSES = {
    direct.ACTION: ("COMPLETED", "COMPLETED_WITH_REVIEW"),
    force_release.ACTION: tuple(sorted(force_release.TERMINAL)),
    safe_repair.ACTION: tuple(sorted(safe_repair.TERMINAL)),
}
# Checks never approved stay CHECKED; their start refuses an expired preview
# (verify_recovery_preview: PREVIEW_EXPIRED), so they can never send either.
PREVIEW_CHECK_ACTIONS = (force_release.ACTION, safe_repair.ACTION)
# A check that ended without sending: the punch is still held and counts as
# tried. (READY, WAITING_ORACLE and CONFIRMED are on their way or done.)
NOT_SENT_STATUSES = ("SKIPPED", "NEEDS_REVIEW")
# How often one punch may be skipped for a reason that "fixes itself" within
# one retry window before it stops being checked on every pass. Some of those
# reasons never clear (a stopped force release is the punch's latest approval;
# the newest record of a terminal that is never read again): without a limit
# such a punch gets a new run and item on every pass, for ever.
NEXT_PASS_CHECK_LIMIT = 3
# A batch of at least this many punches in which every check raised: the fault
# is not in one punch. Nothing is saved as tried; the error is raised.
WHOLE_BATCH_FAULT_SIZE = 5


class AutoReleaseControlRequest(BaseModel):
    """Turn the automatic release ON or OFF: the administrator's password and a reason."""

    model_config = ConfigDict(extra="forbid")
    enabled: bool
    reason: str = Field(min_length=3, max_length=500)
    password: SecretStr = Field(min_length=1, max_length=512)
    idempotency_key: str = Field(min_length=8, max_length=120)


class AutoReleaseDrainRequest(BaseModel):
    """One click, like the quick release: release every such punch now while OFF."""

    model_config = ConfigDict(extra="forbid")
    idempotency_key: str = Field(min_length=8, max_length=120)


class AutoReleaseRetryRequest(BaseModel):
    """One click: check every skipped punch again now, not after the retry window."""

    model_config = ConfigDict(extra="forbid")
    idempotency_key: str = Field(min_length=8, max_length=120)


class AutoReleaseError(Exception):
    def __init__(self, message: str, code: str):
        super().__init__(message)
        self.code = code


# State ---------------------------------------------------------------------


def _ensure(session) -> State:
    """The singleton row; a missing row means ON (create_all stores, first start)."""
    row = session.get(State, 1)
    if row is None:
        # Production migrations seed the row; create_all stores create it here.
        row = State(id=1, enabled=True, stats={})
        session.add(row)
        session.flush()
    return row


def _lock(session) -> State:
    _ensure(session)
    return session.scalar(
        select(State).where(State.id == 1).with_for_update()
        .execution_options(populate_existing=True)
    )


def _auto_jobs():
    return and_(Job.action == direct.ACTION, Job.actor == AUTO_ACTOR)


def _in_flight(session) -> dict[str, int]:
    """This releaser's approved punches not yet confirmed or refused, from its active runs only."""
    counts = dict(session.execute(
        select(Item.status, func.count(Item.id))
        .join(Job, Job.id == Item.job_id)
        .where(_auto_jobs(), Job.status.in_(direct.ACTIVE), Item.status.in_(IN_FLIGHT_STATUSES))
        .group_by(Item.status)
    ).all())
    return {status: int(counts.get(status, 0)) for status in IN_FLIGHT_STATUSES}


def _run_never_acts_again(now):
    """Runs (``Job``) that will never act on their READY items again.

    Ended runs, and force release or repair checks still CHECKED whose preview
    expired by ``now``: their start refuses an expired preview. Nothing else
    counts as dead, so a punch is never handed to two approvals that may send.
    """
    expired_check = and_(
        Job.action.in_(PREVIEW_CHECK_ACTIONS),
        Job.status == "CHECKED",
        Job.preview_expires_at.is_not(None),
        Job.preview_expires_at <= now,
    )
    ended = [
        and_(Job.action == action, Job.status.in_(statuses))
        for action, statuses in ENDED_RUN_STATUSES.items()
    ]
    return or_(expired_check, *ended)


def held_by_live_approval(now):
    """A READY item (``Item`` joined to its ``Job``) whose run may still send its punch."""
    return and_(Item.status == "READY", ~_run_never_acts_again(now))


def _retry_from(state: State | None, now):
    """The saved "check again" moment, once this process's clock has reached it.

    The database clock sets it at a deploy and may be a little ahead. Until
    this clock catches up it does not apply; otherwise every check made in
    between would be forgotten again on each step.
    """
    value = state.retry_from if state is not None else None
    if value is None or ensure_utc(value) > now:
        return None
    return ensure_utc(value)


def retry_cutoff(state: State | None, now):
    """Checks this releaser made before this moment no longer count as tried.

    The retry window, cut short by ``retry_from`` ("Check skipped punches
    again now", or a deploy that changed the rules).
    """
    cutoff = now - timedelta(hours=settings.unknown_identity_auto_release_retry_hours)
    retry_from = _retry_from(state, now)
    return cutoff if retry_from is None else max(cutoff, retry_from)


def retry_cutoff_now(session, *, now=None):
    """``retry_cutoff`` for the saved state: the window every list and count of skips uses."""
    now = now or utc_now()
    return retry_cutoff(session.get(State, 1), now)


def _retry_pending(state: State, now) -> bool:
    """A "check again" was asked for after the current pass (or the rest that followed it) began."""
    retry_from = _retry_from(state, now)
    if retry_from is None:
        return False
    return state.scan_started_at is None or ensure_utc(state.scan_started_at) < retry_from


def _tried_recently(cutoff, now, pass_started=None):
    """A punch this releaser checked since ``cutoff``, or one a live approval holds READY.

    A skip that fixes itself (``RETRY_NEXT_PASS_CODES``) counts only while the
    pass that made it runs, and through the rest after it: the next full pass
    checks the punch again. It still counts within its own pass, so a new
    punch read at the top of every batch is not checked every few seconds.
    """
    own = and_(_auto_jobs(), Job.created_at >= cutoff)
    if pass_started is not None:
        fixes_itself = and_(
            Item.status == "SKIPPED", Item.error_code.is_not(None),
            Item.error_code.in_(hold_reasons.RETRY_NEXT_PASS_CODES),
        )
        own = and_(own, or_(~fixes_itself, Job.created_at >= pass_started))
    return (
        select(Item.id).join(Job, Job.id == Item.job_id).where(
            Item.attendance_event_id == AttendanceEvent.id,
            or_(own, held_by_live_approval(now)),
        ).exists()
    )


def _recent_not_sent(cutoff):
    """This releaser's checks since ``cutoff`` that ended without sending (skipped or stopped)."""
    return and_(_auto_jobs(), Job.created_at >= cutoff, Item.status.in_(NOT_SENT_STATUSES))


def _recent_skips(cutoff):
    """This releaser's SKIPPED items from runs since ``cutoff``.

    Kept under this name with this meaning: the attendance list's "why held"
    filter (``attendance_list._skipped_event_ids``) builds on it.
    """
    return and_(_auto_jobs(), Job.created_at >= cutoff, Item.status == "SKIPPED")


def _own_ready():
    """This releaser's READY items in its active runs (the panel's ready count)."""
    return and_(_auto_jobs(), Job.status.in_(direct.ACTIVE), Item.status == "READY")


def _held_by_other_approval(now, cutoff):
    """A punch READY in a live approval that is not this releaser's own run.

    Leaves out a punch the panel already subtracts as one this releaser
    checked and did not send, or as its own READY item, so "Still to release"
    never subtracts it twice.
    """
    def item_of_punch(*where):
        return select(Item.id).join(Job, Job.id == Item.job_id).where(
            Item.attendance_event_id == AttendanceEvent.id, *where,
        ).exists()

    return and_(
        item_of_punch(held_by_live_approval(now), ~_auto_jobs()),
        ~item_of_punch(or_(_recent_not_sent(cutoff), _own_ready())),
    )


def _due(stamp, now, seconds) -> bool:
    return stamp is None or now >= ensure_utc(stamp) + timedelta(seconds=seconds)


def _held_until(stats) -> datetime | None:
    """When the saved count of punches other approvals hold goes stale, if ever.

    The earliest preview expiry of a check still unapproved when counted: from
    then the punches it held are this releaser's to release.
    """
    value = (stats or {}).get("held_until")
    try:
        return parse_datetime(value) if isinstance(value, str) else None
    except ValueError:
        return None


def _count_due(state: State, now) -> bool:
    """Gated on the last attempt, not the last success, with back-off after failures.

    Also due once when a check the held count covered has expired, so its
    punches are not left out of "Still to release" for a whole interval.
    """
    failures = min(int(state.count_failures or 0), COUNT_BACKOFF_STEPS)
    attempted = state.count_attempted_at or state.backlog_counted_at
    until = _held_until(state.stats)
    if failures == 0 and until is not None and now >= until and (
        attempted is None or ensure_utc(attempted) < until
    ):
        return True
    interval = settings.unknown_identity_auto_release_count_interval_seconds * (2 ** failures)
    return _due(attempted, now, interval)


# Worker ----------------------------------------------------------------------


def _held_window(session, *, below, above, size):
    """The next held, unconfirmed punch IDs below ``below``, newest first: a cheap index range."""
    query = select(AttendanceEvent.id).where(
        AttendanceEvent.ords_status.in_(UNKNOWN_SYNCED_HELD_STATUSES),
        AttendanceEvent.oracle_confirmed_at.is_(None),
    )
    if below is not None:
        query = query.where(AttendanceEvent.id < below)
    if above is not None:
        query = query.where(AttendanceEvent.id > above)
    return list(session.scalars(query.order_by(AttendanceEvent.id.desc()).limit(size)).all())


def _scan(session, *, below, above, need, budget, cutoff, now, pass_started=None):
    """Matching punches, newest first, reading at most ``budget`` held rows.

    The full filter (two correlated lookups per punch) runs only on a window
    of held IDs, never on the whole table: PostgreSQL cannot estimate it and
    would otherwise evaluate every held punch and sort them for each batch.
    Returns (found, lowest ID fully examined, whether the range is exhausted).
    """
    found: list[int] = []
    examined_to = below
    while need > len(found) and budget > 0:
        size = min(SCAN_WINDOW, budget)
        window = _held_window(session, below=examined_to, above=above, size=size)
        budget -= size
        if window:
            matches = list(session.scalars(
                select(AttendanceEvent.id).where(
                    AttendanceEvent.id.in_(window),
                    unknown_synced_cnic_expression(), ~_tried_recently(cutoff, now, pass_started),
                ).order_by(AttendanceEvent.id.desc())
            ).all())
            wanted = need - len(found)
            if len(matches) > wanted:
                # Stop at the last punch taken; the rest of the window is read next time.
                found += matches[:wanted]
                return found, found[-1], False
            found += matches
            examined_to = window[-1]
        if len(window) < size:
            return found, examined_to, True
    return found, examined_to, False


def _pick(session, state: State, now, limit: int):
    """The next batch, newest first, and the scan position after it.

    A pass reads down from the newest punch saved when it started; punches
    saved since then are read first on every batch (they are few).
    """
    cutoff = retry_cutoff(state, now)
    drain_at = state.drain_requested_at
    restart = state.scan_head_id is None or (
        drain_at is not None and not state.enabled and (
            state.scan_started_at is None or ensure_utc(state.scan_started_at) < ensure_utc(drain_at)
        )
    )
    # "Check again" asked for during this pass: the punches it already passed
    # would wait for the next one, so the pass starts over from the newest.
    restart = restart or _retry_pending(state, now)
    if restart:
        head = session.scalar(select(func.max(AttendanceEvent.id))) or 0
        cursor, started = head + 1, now
    else:
        head, cursor, started = state.scan_head_id, state.scan_cursor_id, ensure_utc(state.scan_started_at)
    budget = SCAN_BUDGET
    picked, _lowest, _done = _scan(
        session, below=None, above=head, need=limit, budget=budget, cutoff=cutoff, now=now,
        pass_started=started,
    )
    pass_done = False
    if len(picked) < limit:
        tail, lowest, pass_done = _scan(
            session, below=cursor, above=None, need=limit - len(picked), budget=budget,
            cutoff=cutoff, now=now, pass_started=started,
        )
        if lowest is not None:
            cursor = lowest
        picked += tail
    scan = (
        # Resting after the pass reads only punches above the pass head.
        {"scan_head_id": None, "scan_cursor_id": None, "scan_started_at": started, "idle_head_id": head}
        if pass_done else
        {"scan_head_id": head, "scan_cursor_id": cursor, "scan_started_at": started}
    )
    return picked, scan, pass_done, started


def _pick_new(session, state: State, now, limit: int):
    """While resting: only punches saved since the last read, a short index range above ``idle_head_id``."""
    cutoff = retry_cutoff(state, now)
    top = session.scalar(select(func.max(AttendanceEvent.id))) or 0
    above = state.idle_head_id if state.idle_head_id is not None else top
    picked, _lowest, done = _scan(
        session, below=None, above=above, need=limit, budget=SCAN_BUDGET, cutoff=cutoff, now=now,
        # The rest belongs to the pass before it: its self-fixing skips wait for the next pass.
        pass_started=ensure_utc(state.scan_started_at) if state.scan_started_at is not None else cutoff,
    )
    # Every held punch above ``above`` was read: next time start from the newest seen now.
    scan = {"idle_head_id": max(top, above)} if done and len(picked) < limit else {}
    return picked, scan


def _rest_until(session, now, cutoff):
    """After a full pass: until the first punch this releaser tried may be retried, within bounds.

    Nothing below the pass head can become eligible earlier, except a punch
    whose roster or CNIC changed, whose other approval ended (or whose check
    expired unapproved), or whose skip fixes itself; those wait at most
    ``SCAN_REST_SECONDS``.
    """
    retry = timedelta(hours=settings.unknown_identity_auto_release_retry_hours)
    rest = now + timedelta(seconds=SCAN_REST_SECONDS)
    oldest = session.scalar(
        select(func.min(Job.created_at)).where(_auto_jobs(), Job.created_at >= cutoff)
    )
    if oldest is not None:
        rest = min(rest, ensure_utc(oldest) + retry)
    return max(rest, now + timedelta(seconds=settings.unknown_identity_auto_release_count_interval_seconds))


def _still_releasing(session) -> bool:
    """The switch as committed now, read under its row lock.

    ``control`` changes the row under the same lock, so an OFF committed while
    this batch was being built is seen here, and an OFF that arrives after this
    read waits until the batch is saved (it was created before the OFF).
    """
    row = session.execute(
        select(State.enabled, State.drain_requested_at).where(State.id == 1).with_for_update()
    ).one()
    return bool(row.enabled) or row.drain_requested_at is not None


def _record_own_skips(session, codes: dict, *, kind: str, reason: str, batch_number: int, now, results=None) -> Job:
    """Save skips this releaser decides itself: one small run of skipped items.

    ``codes`` maps each punch to its skip code. The run has the shape of every
    Direct ORDS run (the run list and the item list read it), sends nothing
    and is complete at once.
    """
    event_ids = sorted(codes)
    connectors = dict(session.execute(
        select(AttendanceEvent.id, AttendanceEvent.connector_id).where(AttendanceEvent.id.in_(event_ids))
    ).all())
    job = Job(
        action=direct.ACTION, status="COMPLETED_WITH_REVIEW", actor=AUTO_ACTOR, reason=reason,
        idempotency_key=f"auto-unknown-release-{batch_number}-{kind}-{_digest(event_ids)[:16]}",
        scope={
            "policy": direct.POLICY, "selected_event_ids": event_ids,
            "approval": {"at": now.isoformat(), "reason_encrypted": encrypt_text(direct.QUICK_REASON)},
            "cnic_choices": {}, "send_now_event_ids": [], f"check_{kind}": True,
        },
        candidate_digest=_digest([direct.ACTION, AUTO_ACTOR, event_ids, kind]),
        requested_count=len(event_ids), eligible_count=0, excluded_count=len(event_ids),
        skipped_count=len(event_ids), started_at=now, completed_at=now, updated_at=now,
    )
    session.add(job)
    session.flush()
    for event_id in event_ids:
        session.add(Item(
            job_id=job.id, source_kind="ATTENDANCE_EVENT", source_ref=str(event_id),
            connector_id=connectors.get(event_id), attendance_event_id=event_id,
            expected_state_digest=_digest(event_id), lane="DIRECT_ORDS",
            status="SKIPPED", error_code=codes[event_id],
            result={"reason": hold_reasons.sentence(codes[event_id]), **((results or {}).get(event_id) or {})},
            completed_at=now,
        ))
    session.flush()
    return job


def _record_failed_checks(session, event_ids, *, batch_number: int, now) -> Job:
    """Save punches whose own check failed as tried (``CHECK_FAILED``)."""
    return _record_own_skips(
        session, {event_id: hold_reasons.CHECK_FAILED for event_id in event_ids}, kind="failed",
        reason="Automatic release: these punches could not be checked", batch_number=batch_number, now=now,
    )


def _still_waiting(session, event_ids, cutoff) -> dict[int, str]:
    """Of these punches, the ones whose self-fixing skips have not cleared often enough.

    {punch: the reason it was last skipped for}, for every punch this releaser
    already skipped ``NEXT_PASS_CHECK_LIMIT`` times since ``cutoff`` for a
    reason of ``RETRY_NEXT_PASS_CODES``, whether the skip was made when the
    batch was checked or later, when its approval was queued. Reads this
    releaser's items of the given punches only (by punch ID).
    """
    skips: dict[int, list[str]] = {}
    for event_id, code in session.execute(
        select(Item.attendance_event_id, Item.error_code)
        .join(Job, Job.id == Item.job_id)
        .where(
            _auto_jobs(), Job.created_at >= cutoff, Item.status == "SKIPPED",
            Item.error_code.in_(hold_reasons.RETRY_NEXT_PASS_CODES),
            Item.attendance_event_id.in_(sorted(event_ids)),
        ).order_by(Item.id)
    ).all():
        skips.setdefault(event_id, []).append(code)
    return {
        event_id: codes[-1] for event_id, codes in skips.items()
        if len(codes) >= NEXT_PASS_CHECK_LIMIT
    }


def _record_still_waiting(session, waiting: dict, *, batch_number: int, now) -> Job:
    """Save punches whose self-fixing skip has not cleared as ``STILL_WAITING``, unchecked.

    The item becomes the punch's latest check, so the punch counts as tried
    until the retry window passes (it is no longer checked on every pass) and
    the panel and the list show it as needing a technical check. The reason
    it kept being skipped for stays on the item for whoever looks into it.
    """
    return _record_own_skips(
        session, {event_id: hold_reasons.STILL_WAITING for event_id in waiting}, kind="waiting",
        reason="Automatic release: these punches kept waiting and did not clear",
        batch_number=batch_number, now=now,
        results={event_id: {"waited_for": code} for event_id, code in waiting.items()},
    )


class _Discard(Exception):
    """Leaves a savepoint by rolling it back."""


def _release_one_at_a_time(session, event_ids, *, batch_number: int, now):
    """The punches of a batch that failed unexpectedly: find the bad ones, release the rest.

    Each punch is first checked on its own in a savepoint that is always
    rolled back: nothing of the search is saved, and what it locked (the
    delivery scheduler, the audit chain, the punch) is given back punch by
    punch instead of being held for the whole batch. A punch whose own check
    raises is saved as tried (``CHECK_FAILED``), so it is skipped until the
    retry window passes instead of failing every batch it lands in. The other
    punches then go into one ordinary run, as from any batch.

    When every punch of a batch of ``WHOLE_BATCH_FAULT_SIZE`` or more fails,
    the fault is not in one punch: nothing is saved and the error is raised,
    so the worker reports it and no punch uses up its retry window.

    Returns the runs saved, the punches that failed, and a refusal code if
    one was met.
    """
    jobs, failed, refused, error = [], [], None, None
    if session.get_bind().dialect.name == "sqlite":
        # SQLite's driver begins a transaction at the first write, not at
        # SAVEPOINT: a savepoint opened first would be the whole transaction.
        # A write that changes nothing begins it. (SQLite has no row locks;
        # on PostgreSQL the switch row is deliberately not touched here.)
        session.execute(update(State).where(State.id == 1).values(updated_at=State.updated_at))
    for event_id in event_ids:
        try:
            with session.begin_nested():
                direct.quick_release(
                    session, actor=AUTO_ACTOR, event_ids=[event_id],
                    idempotency_key=f"auto-unknown-release-{batch_number}-probe-{event_id}",
                )
                session.flush()
                raise _Discard
        except (_Discard, RecoveryError):
            # It can be checked. (A refusal is an answer too; the batch below meets it again.)
            pass
        except Exception as exc:  # noqa: BLE001 - the punch is recorded and the releaser moves on.
            if database_busy(exc):
                raise
            # No name or CNIC in the log: the punch number and the kind of error only.
            log.error(
                "Automatic release could not check punch %s (%s)", event_id, type(exc).__name__,
            )
            failed.append(event_id)
            error = exc
    if error is not None and len(failed) == len(event_ids) >= WHOLE_BATCH_FAULT_SIZE:
        raise error
    bad = set(failed)
    rest = [event_id for event_id in event_ids if event_id not in bad]
    if rest:
        try:
            job, _not_matching = direct.quick_release(
                session, actor=AUTO_ACTOR, event_ids=rest,
                idempotency_key=f"auto-unknown-release-{batch_number}-rest-{_digest(sorted(rest))[:16]}",
            )
            jobs.append(job)
        except RecoveryError as exc:
            # NOTHING_TO_RELEASE: they left the filter meanwhile; like a batch, not tried.
            if exc.code != "NOTHING_TO_RELEASE":
                refused = exc.code
    if failed:
        jobs.append(_record_failed_checks(session, failed, batch_number=batch_number, now=now))
    return jobs, failed, refused


def run_once(session, *, now=None, one_at_a_time: bool = False) -> str:
    """One paced step: at most one batch. Returns what it did (for logs and tests).

    ``one_at_a_time`` is the second try of a batch that failed unexpectedly
    (see ``tick``): the same punches, each checked on its own first.
    """
    now = now or utc_now()
    if not settings.unknown_identity_auto_release_allowed:
        return "NOT_ALLOWED"
    if session.get_bind().dialect.name == "postgresql" and not session.scalar(
        text("SELECT pg_try_advisory_xact_lock(:key)"), {"key": TICK_LOCK_KEY}
    ):
        return "LOCKED"
    state = _ensure(session)
    drain_at = state.drain_requested_at
    if not (state.enabled or drain_at):
        return "OFF"
    # Every read of held punches is paced, whether or not it finds a batch.
    if not one_at_a_time and not _due(
        state.last_scan_at or state.last_batch_at, now,
        settings.unknown_identity_auto_release_min_interval_seconds,
    ):
        return "INTERVAL"
    in_flight = sum(_in_flight(session).values())
    if in_flight >= settings.unknown_identity_auto_release_in_flight_limit:
        return "BACKPRESSURE"
    limit = settings.unknown_identity_auto_release_batch_size
    batch_number = (state.batches_created or 0) + 1
    cutoff = retry_cutoff(state, now)
    resting = (
        state.scan_idle_until is not None and now < ensure_utc(state.scan_idle_until)
        # A "check again" ends the rest: the pass it follows began before it.
        and not _retry_pending(state, now)
    )
    if resting:
        ids, scan = _pick_new(session, state, now, limit)
        pass_done, started, outcome = False, None, "IDLE"
    else:
        ids, scan, pass_done, started = _pick(session, state, now, limit)
        outcome = "NOTHING_LEFT" if pass_done else "SCANNING"
    values: dict = dict(scan)
    failed: list[int] = []
    if ids:
        outcome = "BATCH"
        jobs: list[Job] = []
        # Punches that kept being skipped for a reason that should have cleared
        # are not checked yet again: they are saved as still waiting below.
        waiting = _still_waiting(session, ids, cutoff)
        handed_over = [event_id for event_id in ids if event_id not in waiting]
        if handed_over and one_at_a_time:
            # The switch row is not written (or locked) before the batch is
            # built, here either: an administrator's OFF must never wait for it.
            jobs, failed, refused = _release_one_at_a_time(
                session, handed_over, batch_number=batch_number, now=now,
            )
            if failed:
                # Stays on record until the next clean step.
                values.update(last_error_code="BATCH_FAILED", last_error_at=now)
            elif refused:
                values.update(last_error_code=refused[:80], last_error_at=now)
        elif handed_over:
            key = f"auto-unknown-release-{batch_number}-{_digest(sorted(handed_over))[:16]}"
            try:
                job, _not_matching = direct.quick_release(
                    session, actor=AUTO_ACTOR, event_ids=handed_over, idempotency_key=key,
                )
                jobs = [job]
            except RecoveryError as exc:
                # NOTHING_TO_RELEASE: they left the filter meanwhile. Anything
                # else is recorded; the cursor moves on so a batch never loops.
                outcome = exc.code
                if exc.code != "NOTHING_TO_RELEASE":
                    values.update(last_error_code=exc.code[:80], last_error_at=now)
        if not _still_releasing(session):
            # Switched OFF (or Release all stopped) while this batch was being
            # built: discard it; nothing of it is saved or sent.
            session.rollback()
            return "OFF"
        if jobs:
            values.update(last_batch_job_id=jobs[-1].job_id)
        if waiting:
            jobs.append(_record_still_waiting(session, waiting, batch_number=batch_number, now=now))
        for job in jobs:
            job.scope = {**(job.scope or {}), SCOPE_FLAG: True, "batch_number": batch_number}
        values.update(
            last_batch_at=max(now, utc_now()), last_batch_size=len(ids),
            batches_created=State.batches_created + 1,
            punches_submitted=State.punches_submitted + len(ids),
        )
    if pass_done:
        values["scan_idle_until"] = _rest_until(session, now, cutoff)
    if outcome in {"BATCH", "NOTHING_LEFT", "NOTHING_TO_RELEASE", "SCANNING", "IDLE"} and (
        "last_error_code" not in values
    ):
        values.update(last_error_code=None, last_error_at=None)
    # The pause runs from the end of this read: a slow batch or scan is
    # followed by the full pause, never by the next read at once.
    values["last_scan_at"] = max(now, utc_now())
    values["updated_at"] = now
    session.execute(update(State).where(State.id == 1).values(**values))
    if pass_done and drain_at is not None and started >= ensure_utc(drain_at):
        # Cleared only if no newer "Release all" arrived during this batch.
        session.execute(
            update(State).where(State.id == 1, State.drain_requested_at == drain_at)
            .values(drain_requested_at=None, drain_requested_by=None, drain_completed_at=now)
        )
    return outcome


def claim_count(session, *, now=None) -> bool:
    """Whether a count is due; if so, save the attempt first (commit before counting).

    A count that then times out still waits its interval (doubled for every
    failure in a row), so it never turns into a retry loop on a busy database.
    """
    now = now or utc_now()
    state = _lock(session)
    if not _count_due(state, now):
        return False
    state.count_attempted_at = now
    return True


def refresh_counts(session, *, now=None, force: bool = False) -> bool:
    """Backlog count and progress totals, at most every count interval."""
    now = now or utc_now()
    state = _ensure(session)
    if not force and not _count_due(state, now):
        return False
    if session.get_bind().dialect.name == "postgresql":
        # Bounded like the dashboard's scans; SET LOCAL ends with the transaction.
        session.execute(text("SET LOCAL statement_timeout = '20s'"))
    backlog = _count_backlog(session)
    cutoff = retry_cutoff(state, now)
    held_elsewhere, held_until = _count_held_elsewhere(session, now, cutoff)
    hour_ago = now - timedelta(hours=1)
    by_status, confirmed_last_hour = {}, 0
    for status, count, recent in session.execute(
        select(
            Item.status, func.count(Item.id),
            func.sum(case((and_(Item.status == "CONFIRMED", Item.completed_at >= hour_ago), 1), else_=0)),
        ).join(Job, Job.id == Item.job_id).where(_auto_jobs()).group_by(Item.status)
    ).all():
        by_status[status] = int(count)
        confirmed_last_hour += int(recent or 0)
    skipped, not_sent_in_backlog = _count_not_sent(session, cutoff)
    if backlog is None:
        # Only this figure is old now, with its own time; the others are saved below.
        saved = {"count_failures": State.count_failures + 1, "last_error_code": "COUNT_BUSY", "last_error_at": now}
    else:
        saved = {"count_failures": 0, "backlog_count": backlog, "backlog_counted_at": now}
        if state.last_error_code == "COUNT_BUSY":
            saved.update(last_error_code=None, last_error_at=None)
    session.execute(update(State).where(State.id == 1).values(
        count_attempted_at=now, **saved,
        stats={
            "items_by_status": by_status,
            "confirmed_last_hour": confirmed_last_hour,
            # Punches still held whose latest check here skipped them, by code.
            "skipped_by_reason": skipped,
            # Of the backlog: checked here since the cutoff and not sent.
            "not_sent_in_backlog": not_sent_in_backlog,
            "needs_review_open": _count_needs_review(session),
            "held_by_other_approval": held_elsewhere,
            "held_until": _iso(held_until),
        },
        stats_counted_at=now,
    ))
    return True


def latest_checks(cutoff):
    """Subquery: the newest item of each punch this releaser checked since ``cutoff`` (``item_id``)."""
    return (
        select(func.max(Item.id).label("item_id"))
        .join(Job, Job.id == Item.job_id)
        .where(_auto_jobs(), Job.created_at >= cutoff, Item.attendance_event_id.is_not(None))
        .group_by(Item.attendance_event_id)
        .subquery()
    )


def not_sent_checks(cutoff, *columns):
    """SELECT over punches still held whose latest check here since ``cutoff`` did not send them.

    One row per punch: ``Item`` is that latest check (``Item.status`` is
    SKIPPED or NEEDS_REVIEW, ``Item.error_code`` the reason) and
    ``AttendanceEvent`` the punch. A punch released since (by hand, by ADD's
    own proof, by a later pass) is not in it. The panel's skip counts are
    these rows; a list of "the punches skipped for this reason" must use the
    same rows so the two can never disagree. Driven by this releaser's items
    of the window and joined to the punches by ID: the punch table is never
    scanned.
    """
    latest = latest_checks(cutoff)
    return (
        select(*columns)
        .select_from(Item)
        .join(latest, latest.c.item_id == Item.id)
        .join(AttendanceEvent, AttendanceEvent.id == Item.attendance_event_id)
        .where(
            Item.status.in_(NOT_SENT_STATUSES),
            AttendanceEvent.ords_status.in_(UNKNOWN_SYNCED_HELD_STATUSES),
            AttendanceEvent.oracle_confirmed_at.is_(None),
        )
    )


def needs_review_checks(*columns):
    """SELECT over this releaser's approvals that stopped for review, for punches Oracle has not confirmed.

    The contract's meaning (docs/attendance-clarity.md, 3.4), and the one the
    attendance list's ``auto_release_review`` filter uses, so the number on
    the panel is the number of punches that filter shows. Any age: a stopped
    approval waits until someone handles it. A punch checked again later
    stays here until Oracle confirms it (it may also be counted as skipped
    then); a punch with two stopped approvals has two rows, so count punches,
    not rows.
    """
    return (
        select(*columns)
        .select_from(Item)
        .join(Job, Job.id == Item.job_id)
        .join(AttendanceEvent, AttendanceEvent.id == Item.attendance_event_id)
        .where(
            _auto_jobs(), Item.status == "NEEDS_REVIEW",
            AttendanceEvent.oracle_confirmed_at.is_(None),
        )
    )


def _count_not_sent(session, cutoff):
    """Skips by code, and how much of the backlog was checked and not sent."""
    verdicts = not_sent_checks(
        cutoff, Item.status.label("status"), Item.error_code.label("code"),
        # Evaluated per checked punch only: the filter is two lookups per row.
        case((unknown_synced_cnic_expression(), 1), else_=0).label("in_backlog"),
    ).subquery()
    skipped: dict[str, int] = {}
    in_backlog = 0
    for status, code, count, backlog in session.execute(
        select(verdicts.c.status, verdicts.c.code, func.count(), func.sum(verdicts.c.in_backlog))
        .group_by(verdicts.c.status, verdicts.c.code)
    ).all():
        in_backlog += int(backlog or 0)
        if status == "SKIPPED":
            skipped[code or "UNKNOWN"] = skipped.get(code or "UNKNOWN", 0) + int(count)
    return skipped, in_backlog


def _count_needs_review(session) -> int:
    return int(session.scalar(
        needs_review_checks(func.count(func.distinct(Item.attendance_event_id)))
    ) or 0)


def _count_backlog(session) -> int | None:
    """Every punch this releaser may still release; None when the database could not count it in time.

    In a savepoint: a count that runs out of time loses only this figure.
    """
    try:
        with session.begin_nested():
            return int(session.scalar(
                select(func.count()).select_from(held_synced_punches(AttendanceEvent.id))
            ) or 0)
    except OperationalError as exc:
        if not database_busy(exc):
            raise
        return None


def _count_held_elsewhere(session, now, cutoff):
    """Held punches a live approval other than this releaser holds READY, and until when.

    Its own statements in a savepoint, after the backlog count: if they run
    out of time only this figure is lost (None: nothing is left out of "Still
    to release"), never the backlog count.
    """
    try:
        with session.begin_nested():
            held = session.scalar(
                select(func.count(AttendanceEvent.id))
                .where(unknown_synced_cnic_expression(), _held_by_other_approval(now, cutoff))
            )
            until = session.scalar(
                select(func.min(Job.preview_expires_at)).where(
                    Job.action.in_(PREVIEW_CHECK_ACTIONS), Job.status == "CHECKED",
                    Job.preview_expires_at > now,
                )
            )
    except OperationalError as exc:
        if not database_busy(exc):
            raise
        return None, None
    held = int(held or 0)
    return held, until if held else None


def _record_error(code: str, *, count_failed: bool = False) -> None:
    try:
        with session_scope() as session:
            _ensure(session)
            now = utc_now()
            values = {"last_error_code": code, "last_error_at": now, "updated_at": now}
            if count_failed:
                values["count_failures"] = State.count_failures + 1
            session.execute(update(State).where(State.id == 1).values(**values))
    except Exception:  # noqa: BLE001 - telemetry only; the worker loop reports the original error.
        pass


def _retry_one_at_a_time() -> str:
    try:
        with session_scope() as session:
            return run_once(session, one_at_a_time=True)
    except OperationalError as exc:
        if not database_busy(exc):
            raise
        _record_error("ADD_BUSY")
        return "ADD_BUSY"


def tick() -> str:
    """Worker entry point (worker._safe_attendance_repair_loop, in a thread)."""
    if not settings.unknown_identity_auto_release_allowed:
        return "NOT_ALLOWED"
    try:
        with session_scope() as session:
            outcome = run_once(session)
    except Exception as exc:
        if database_busy(exc):
            # A lock or statement ran out of time: nothing was saved; retry later.
            _record_error("ADD_BUSY")
            outcome = "ADD_BUSY"
        else:
            # Nothing of the batch was saved. The same batch would fail on
            # every tick, so its punches are checked one at a time: the bad one
            # is saved as tried and the rest go on. If every punch fails, or
            # the rest fail together again, the error is raised, as before,
            # and the worker reports it.
            _record_error("BATCH_FAILED")
            log.error(
                "Automatic release batch failed (%s); trying its punches one at a time",
                type(exc).__name__,
            )
            outcome = _retry_one_at_a_time()
    counting = False
    try:
        with session_scope() as session:
            counting = claim_count(session)
        if counting:
            # The attempt is committed above, so a timeout here is not retried at once.
            with session_scope() as session:
                refresh_counts(session, force=True)
    except OperationalError as exc:
        if not database_busy(exc):
            raise
        _record_error("COUNT_BUSY", count_failed=counting)
    return outcome


# Owner actions ----------------------------------------------------------------


def control(session, *, actor: str, request: AutoReleaseControlRequest, ip_address: str | None = None) -> State:
    """Switch ON or OFF (the caller has already checked the password).

    OFF also ends a running "Release all now". A repeat of the same request
    key changes nothing and writes no second audit row.
    """
    state = _lock(session)
    if state.control_key == request.idempotency_key:
        if bool(state.enabled) != request.enabled:
            raise AutoReleaseError("This request key belongs to another change.", "IDEMPOTENCY_CONFLICT")
        return state
    reason = request.reason.strip()
    if len(reason) < 3:
        raise AutoReleaseError("Write a reason of at least 3 characters.", "REASON_REQUIRED")
    now = utc_now()
    before = {"enabled": bool(state.enabled), "drain_active": state.drain_requested_at is not None}
    state.enabled = request.enabled
    state.changed_by, state.changed_at = actor, now
    state.reason_encrypted = encrypt_text(reason)
    state.control_key = request.idempotency_key
    state.drain_requested_at = state.drain_requested_by = None
    state.scan_idle_until = None
    state.updated_at = now
    append_audit(
        session, actor=actor, action="ATTENDANCE_UNKNOWN_AUTO_RELEASE_SWITCHED",
        target_type=AUDIT_TARGET, target_id="1", outcome="ON" if request.enabled else "OFF",
        ip_address=ip_address, before=before,
        after={"enabled": request.enabled, "reason_digest": _digest(reason)},
    )
    return state


def request_drain(session, *, actor: str, request: AutoReleaseDrainRequest, ip_address: str | None = None) -> str:
    """"Release all now" while OFF. Returns ALREADY_AUTOMATIC, ALREADY_RUNNING or STARTED."""
    if not settings.unknown_identity_auto_release_allowed:
        raise AutoReleaseError(
            "Automatic release is turned off for this ADD deployment.", "AUTO_RELEASE_NOT_ALLOWED",
        )
    state = _lock(session)
    if state.enabled:
        return "ALREADY_AUTOMATIC"
    if state.drain_requested_at is not None:
        return "ALREADY_RUNNING"
    now = utc_now()
    state.drain_requested_at, state.drain_requested_by = now, actor
    state.drain_key = request.idempotency_key
    state.scan_idle_until = None
    state.updated_at = now
    append_audit(
        session, actor=actor, action="ATTENDANCE_UNKNOWN_RELEASE_ALL_REQUESTED",
        target_type=AUDIT_TARGET, target_id="1", outcome="STARTED", ip_address=ip_address,
        after={"backlog_count": state.backlog_count, "request_key": request.idempotency_key},
    )
    return "STARTED"


def request_retry(session, *, actor: str, request: AutoReleaseRetryRequest, ip_address: str | None = None) -> str:
    """"Check skipped punches again now". Returns STARTED or ALREADY_REQUESTED.

    Every check made before now stops counting as tried, the rest after a
    finished pass ends and the next pass starts from the newest held punch. A
    repeat of the same request key changes nothing and writes no second audit
    row. The same per-punch checks run again; nothing is sent that they refuse.
    """
    if not settings.unknown_identity_auto_release_allowed:
        raise AutoReleaseError(
            "Automatic release is turned off for this ADD deployment.", "AUTO_RELEASE_NOT_ALLOWED",
        )
    state = _lock(session)
    if state.retry_key == request.idempotency_key:
        return "ALREADY_REQUESTED"
    now = utc_now()
    before = _iso(state.retry_from)
    state.retry_from, state.retry_key = now, request.idempotency_key
    state.scan_head_id = state.scan_cursor_id = state.idle_head_id = None
    state.scan_idle_until = None
    state.updated_at = now
    append_audit(
        session, actor=actor, action="ATTENDANCE_UNKNOWN_RETRY_SKIPPED_REQUESTED",
        target_type=AUDIT_TARGET, target_id="1", outcome="STARTED", ip_address=ip_address,
        before={"retry_from": before},
        after={
            "retry_from": _iso(now), "backlog_count": state.backlog_count,
            "request_key": request.idempotency_key,
        },
    )
    return "STARTED"


# Status ------------------------------------------------------------------------


def _skip_reason(code: str) -> str:
    """One plain sentence for a skip code: never the code with its underscores removed."""
    if code == "UNKNOWN":
        return hold_reasons.sentence(None)
    if code == "CNIC_CONFLICT" and not direct.hr_confirmed_release_allowed():
        return hold_reasons.CNIC_CONFLICT_NOT_SENDABLE
    return hold_reasons.sentence(code)


def _skips(stats) -> tuple[list[dict], list[dict]]:
    """(skips by reason, skips by group) for the panel, without what is already handled.

    A code of the DONE group means the punch was sent another way; it is not
    a skipped punch. Groups come in the order a person can act on them.
    """
    by_reason = [
        {"code": code, "reason": _skip_reason(code), "count": int(count), "group": hold_reasons.group_of(
            None if code == "UNKNOWN" else code)}
        for code, count in sorted(
            (stats.get("skipped_by_reason") or {}).items(), key=lambda pair: (-int(pair[1]), pair[0])
        )
        if int(count) > 0
    ]
    by_reason = [row for row in by_reason if row["group"] != hold_reasons.DONE]
    totals: dict[str, int] = {}
    for row in by_reason:
        totals[row["group"]] = totals.get(row["group"], 0) + row["count"]
    by_group = [
        {"group": group, "count": totals[group]} for group in hold_reasons.GROUP_ORDER if totals.get(group)
    ]
    return by_reason, by_group


def _old(counted_at, now) -> bool:
    """Whether a saved count is too old to be shown as the state of things now."""
    interval = settings.unknown_identity_auto_release_count_interval_seconds
    return counted_at is not None and _due(counted_at, now, max(300, COUNT_OLD_INTERVALS * interval))


def _iso(value):
    return iso_utc(value) if value is not None else None


def _reason_text(state: State) -> str | None:
    try:
        return decrypt_text(state.reason_encrypted)
    except Exception:  # noqa: BLE001 - an unreadable reason is shown as missing, never fails the page.
        return None


def status(session, *, now=None) -> dict:
    """The panel's poll: the saved row plus the few active runs. No backlog scan."""
    now = now or utc_now()
    state = session.get(State, 1)
    stats = (state.stats if state is not None else None) or {}
    by_status = stats.get("items_by_status") or {}
    live = _in_flight(session)
    ready, waiting = live["READY"], live["WAITING_ORACLE"]
    confirmed_last_hour = int(stats.get("confirmed_last_hour") or 0)
    skipped_by_reason, skipped_groups = _skips(stats)
    skipped_total = sum(row["count"] for row in skipped_groups)
    # Counts saved before 11 Dec 2026 have neither figure: the old ones stand in until the next count.
    not_sent = int(stats.get("not_sent_in_backlog", stats.get("skipped_recent") or 0) or 0)
    needs_review = int(stats.get("needs_review_open", by_status.get("NEEDS_REVIEW", 0)) or 0)
    progress_old = state is not None and _old(state.stats_counted_at, now)
    backlog_old = state is not None and _old(state.backlog_counted_at, now)
    error_code, error_at = (state.last_error_code, state.last_error_at) if state is not None else (None, None)
    if error_code is None and (progress_old or backlog_old) and state.count_failures:
        # The worker's next clean step clears the note of a failed count; it applies until a count succeeds.
        error_code, error_at = "COUNT_BUSY", state.count_attempted_at
    # "In the last hour" from an old count is not the last hour: no speed then, never 0/min.
    rate = (
        round(confirmed_last_hour / 60, 2)
        if state is not None and state.stats_counted_at and not progress_old else None
    )
    backlog = state.backlog_count if state is not None else None
    # Held punches another live approval holds READY are its to send, not this
    # releaser's; once a check counted there has expired they are its own again.
    until = _held_until(stats)
    held_elsewhere = int(stats.get("held_by_other_approval") or 0)
    if until is not None and now >= until:
        held_elsewhere = 0
    # Of the backlog, what was checked and not sent, what is already queued
    # and what another approval holds is not waiting for this releaser.
    remaining = (
        None if backlog is None
        else max(0, backlog - not_sent - ready - held_elsewhere) + ready + waiting
    )
    allowed = settings.unknown_identity_auto_release_allowed
    enabled = True if state is None else bool(state.enabled)
    drain_active = state is not None and state.drain_requested_at is not None
    limit = settings.unknown_identity_auto_release_in_flight_limit
    return {
        "allowed": allowed,
        "enabled": enabled,
        "active": allowed and (enabled or drain_active),
        # Whether this ADD offers the "HR confirmed" release for the HR group
        # (CNIC_CONFLICT). When it does not, those punches cannot be sent from
        # ADD at all and the screens must not point the operator to that tick.
        "hr_confirmed_release_allowed": direct.hr_confirmed_release_allowed(),
        "changed_by": state.changed_by if state is not None else None,
        "changed_at": _iso(state.changed_at) if state is not None else None,
        "reason": _reason_text(state) if state is not None else None,
        "drain_active": drain_active,
        "drain_requested_at": _iso(state.drain_requested_at) if state is not None else None,
        "drain_requested_by": state.drain_requested_by if state is not None else None,
        "drain_completed_at": _iso(state.drain_completed_at) if state is not None else None,
        # After a full pass: older punches are read again from then; new ones meanwhile.
        "resting_until": (
            _iso(state.scan_idle_until)
            if state is not None and state.scan_idle_until is not None and now < ensure_utc(state.scan_idle_until)
            else None
        ),
        "backlog": {
            "count": backlog,
            "counted_at": _iso(state.backlog_counted_at) if state is not None else None,
            "old": backlog_old,
            "remaining_estimate": remaining,
            "held_by_other_approval": None if backlog is None else held_elsewhere,
        },
        "progress": {
            "ready": ready,
            "waiting_oracle": waiting,
            "in_flight": ready + waiting,
            "queued_total": sum(int(by_status.get(key, 0)) for key in ("READY", "WAITING_ORACLE", "CONFIRMED")),
            "confirmed_total": int(by_status.get("CONFIRMED", 0)),
            "confirmed_last_hour": confirmed_last_hour,
            # Punches still held that the latest check skipped, without those
            # already handled another way: the sum of ``skipped_groups``.
            "skipped_total": skipped_total,
            "skipped_window_hours": settings.unknown_identity_auto_release_retry_hours,
            "skipped_by_reason": skipped_by_reason,
            "skipped_groups": skipped_groups,
            # Approvals that stopped after queueing, for punches Oracle has not confirmed.
            "needs_review": needs_review,
            "checked_total": sum(int(value) for value in by_status.values()),
            "counted_at": _iso(state.stats_counted_at) if state is not None else None,
            "old": progress_old,
            # Checks before this moment no longer count as tried ("check again", or a deploy).
            "retry_from": _iso(state.retry_from) if state is not None else None,
        },
        "rate_per_min": rate,
        "eta_minutes": (
            None if backlog_old else math.ceil(remaining / rate) if rate and remaining
            else (0 if remaining == 0 else None)
        ),
        "last_batch_at": _iso(state.last_batch_at) if state is not None else None,
        "last_batch_size": state.last_batch_size if state is not None else 0,
        "last_batch_job_id": state.last_batch_job_id if state is not None else None,
        "batches_created": state.batches_created if state is not None else 0,
        "punches_submitted": state.punches_submitted if state is not None else 0,
        "batch_size": settings.unknown_identity_auto_release_batch_size,
        "min_interval_seconds": settings.unknown_identity_auto_release_min_interval_seconds,
        "in_flight_limit": limit,
        "backpressure": ready + waiting >= limit,
        "last_error_code": error_code,
        "last_error_at": _iso(error_at),
        "server_time": iso_utc(now),
    }
