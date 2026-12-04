"""CNIC change: correct past attendance in Oracle.

docs/cnic-change.md is the design contract; this module is the dashboard side.

* Recording. ``record_change`` writes one ``add_cnic_change_jobs`` row whenever
  an ACTIVE terminal user's CNIC goes from one valid CNIC to a different valid
  CNIC. It is called from the user-update result and the user-snapshot
  transactions, so it never commits, never talks to Oracle and never raises:
  a failure is logged and audited and the user update still succeeds. A newer
  change takes over an unfinished older one (``SUPERSEDED``) and also covers
  the CNICs the older one had not finished moving (``from_hashes``).
* Which punches. ``freeze`` selects the punches once, by the terminal user ID,
  the terminal serial and the CNIC lookup hashes, and writes one
  ``add_cnic_change_items`` row for each.
* Processing. ``advance_once`` is one step of the worker: claim one due job
  with a lease, take up to 100 pending punches, release the database, ask
  Oracle, then save every answer under row locks in a new transaction.
  Oracle's answer decides what happens to each punch. The request is safe to
  repeat (Oracle answers ALREADY for a punch it already moved), so a crash at
  any point just repeats the batch; there is no in-flight marker.
* A punch that is being sent to Oracle right now, or whose sending rests on
  an administrator approval of the old CNIC, is never rewritten under that
  delivery. It is left pending and asked again a little later; Oracle then
  answers UPDATED. This keeps this feature from holding back or quarantining
  a punch the existing delivery was about to send.
* Telling the browsers. The worker loop publishes the ``cnic_change`` event
  for every step, and also for a change recorded by a device message or a
  user update, once that transaction has committed (``recorded_events``). The
  API publishes its own actions itself (zk_add/cnic_change_api.py).
* Oracle not ready. When the feature is switched off, the Oracle side is not
  installed (404), the sign-in is refused (401/403) or the capability check
  fails, no job is touched. ``oracle_status`` gives the one shared reason, and
  Oracle is asked again after ``cnic_change_capability_seconds``.

Full CNICs and the Oracle password are never logged, audited or returned:
logs carry job IDs and counts, audit rows carry masked CNICs.
"""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
from datetime import date, datetime, time as day_time, timedelta, timezone
import hashlib
import hmac
import json
import logging
import re
import threading
import time
from typing import Any
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import httpx
from sqlalchemy import DateTime, and_, func, literal, or_, select
from sqlalchemy import event as sa_event
from sqlalchemy.orm import Session, object_session

from zk_add.audit import append_audit
from zk_add.crypto import cnic_lookup, decrypt_cnic, encrypt_cnic, mask_cnic, normalize_cnic
from zk_add.db import database_busy, session_scope
from zk_add.models import (
    AttendanceEvent,
    AuditChainHead,
    AuditEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    Connector,
    DeviceUser,
    OrdsOutbox,
    ZKTDevice,
    ZktOracleIntent,
)
from zk_add.ords_states import ORDS_ACKNOWLEDGED_STATUSES
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now


logger = logging.getLogger(__name__)

CONTRACT_VERSION = "1"
SOURCES = ("OPERATOR_EDIT", "TERMINAL", "MANUAL")
DECISIONS = ("UPDATE", "KEEP", "PENDING")
# The same list as models.CNIC_CHANGE_UNFINISHED (one unfinished change per user).
UNFINISHED = ("AWAITING_DECISION", "QUEUED", "RUNNING", "WAITING_ORACLE", "PAUSED")
# States the worker picks up.
WORKABLE = ("QUEUED", "RUNNING", "WAITING_ORACLE")
ORACLE_STATES = frozenset({"UPDATED", "ALREADY", "NOT_IN_ORACLE", "REVIEW"})
# A job waiting with one of these codes is not tried again by itself; the
# operator presses "Try again now".
MANUAL_WAIT_CODES = frozenset({"ORACLE_REJECTED", "CNIC_UNREADABLE"})
# Punches that need a look and may be asked again with "Try again now".
RETRYABLE_REVIEW_CODES = frozenset({"OTHER_CNIC", "STILL_BEING_SENT", "LOCAL_UPDATE_FAILED"})
# Outbox states in which the punch is on its way to Oracle.
SENDING_STATUSES = frozenset({"PENDING", "FAILED_RETRYABLE", "RETRYING", "IN_FLIGHT"})
# How long a punch that is being sent is left alone before it is asked again
# (by how many times it was already left), and after how many times it is
# shown to the operator instead.
DEFER_DELAYS = (5, 10, 20, 40, 80, 160, 300)
DEFER_LIMIT = 12
GROUP_TOKEN_SECONDS = 15 * 60
# Pakistan Standard Time has no daylight saving; a fixed offset needs no tzdata.
PKT = timezone(timedelta(hours=5))
WORKER_ID = uuid4().hex
_EVENT_UID = re.compile(r"^[0-9a-f]{64}$")
_CODE = re.compile(r"^[A-Z][A-Z0-9_]{1,58}$")


# --------------------------------------------------------------------------
# Plain words (written once, used by serialize, serialize_item and the API)
# --------------------------------------------------------------------------

STATUS_TEXT = {
    "AWAITING_DECISION": "Waiting for your decision",
    "QUEUED": "Waiting to start",
    "RUNNING": "Correcting past attendance",
    "WAITING_ORACLE": "Waiting for Oracle",
    "PAUSED": "Paused",
    "COMPLETED": "Past attendance corrected",
    "COMPLETED_WITH_ATTENTION": "Finished, some punches need a look",
    "KEPT": "Past attendance left as it is",
    "SUPERSEDED": "Replaced by a newer change",
}
WAIT_TEXT = {
    "ORDS_UNAVAILABLE": "Oracle is not answering.",
    "ORDS_BUSY": "Oracle is busy.",
    "ORDS_SERVER_ERROR": "Oracle reported a problem.",
    "ORDS_MALFORMED_RESPONSE": "Oracle sent an answer the dashboard could not read.",
    "ORDS_AUTHENTICATION_FAILED": "Oracle did not accept the dashboard's sign-in.",
    "ORDS_NOT_CONFIGURED": "The dashboard has no Oracle address or sign-in for CNIC changes.",
    "ORACLE_SIDE_NOT_INSTALLED": "The Oracle side of CNIC change is not installed yet.",
    "ORACLE_SIDE_NOT_READY": "The Oracle side of CNIC change is not ready yet.",
    "ORACLE_REJECTED": "Oracle refused this request.",
    "CNIC_UNREADABLE": "The dashboard could not read the new CNIC saved for this change.",
    "CNIC_CHANGE_DISABLED": "Correcting past attendance is switched off.",
}
ITEM_TEXT = {
    "PENDING": "Waiting to be corrected.",
    "ORACLE_UPDATED": "Corrected in Oracle.",
    "ORACLE_ALREADY": "Oracle already had the new CNIC.",
    "LOCAL_UPDATED": "Not sent to Oracle yet. It will be sent with the new CNIC.",
}
REVIEW_TEXT = {
    "OTHER_CNIC": "Oracle holds a different CNIC for this punch.",
    "SOURCE_MISMATCH": "Oracle has this punch under a different machine or user ID.",
    "NOT_BIOMETRIC": "Oracle has this punch as a phone app punch, so it was left alone.",
    "LOCAL_CNIC_CHANGED": "This punch was given a different CNIC in the dashboard, so it was left alone.",
    "STILL_BEING_SENT": "This punch is still being sent to Oracle with the old CNIC. Try again later.",
    "LOCAL_UPDATE_FAILED": (
        "Oracle was corrected, but the dashboard could not save the new CNIC on this punch. "
        "Try again."
    ),
    "CNIC_UNREADABLE": "The dashboard could not read the old CNIC saved on this punch.",
    "PUNCH_MISSING": "The dashboard no longer has this punch.",
}
REVIEW_TEXT_DEFAULT = "This punch needs a look."
ERROR_TEXT = {
    "CNIC_CHANGE_NOT_FOUND": "This CNIC change was not found.",
    "CNIC_CHANGE_NOT_AWAITING_DECISION": "This change is not waiting for a decision.",
    "CNIC_CHANGE_INVALID_ACTION": "Choose to correct past attendance or to leave it as it is.",
    "CNIC_CHANGE_INVALID_DATE": "The start date cannot be in the future.",
    "CNIC_CHANGE_CANNOT_PAUSE": "This change is not running, so it cannot be paused.",
    "CNIC_CHANGE_CANNOT_RESUME": "This change is not paused.",
    "CNIC_CHANGE_CANNOT_RETRY": "This change cannot be tried again.",
    "CNIC_CHANGE_PAUSED": "This change is paused. Resume it first.",
    "CNIC_CHANGE_NOTHING_TO_RETRY": "Nothing in this change can be tried again.",
    "CNIC_CHANGE_NEWER_CHANGE": "This person's CNIC was changed again later. Use the newer change.",
    "CNIC_CHANGE_USER_NOT_ACTIVE": "This person is no longer on the machine.",
    "CNIC_CHANGE_NO_CNIC": "This person has no CNIC on the machine yet.",
    "CNIC_INVALID": "A CNIC has exactly 13 digits.",
    "CNIC_UNCHANGED": "This person already has this CNIC.",
    "CNIC_CHANGE_NO_MACHINE": "This device has no machine yet, so it has no people.",
    "CNIC_CHANGE_USER_NOT_FOUND": "This person was not found on this machine.",
    "CNIC_CHANGE_BUSY": "The dashboard is busy with this change right now. Try again in a few seconds.",
    "IDEMPOTENCY_KEY_REUSED": "This request was already used for something else. Try again.",
    "CNIC_CHANGE_TOKEN_INVALID": "This list is out of date. Open Past CNICs again.",
    "CNIC_CHANGE_TOKEN_EXPIRED": "This list has expired. Open Past CNICs again.",
    "CNIC_CHANGE_NOT_RECORDED": "The dashboard could not start this change. Try again.",
    "CNIC_CHANGE_SIGNING_UNAVAILABLE": "The dashboard cannot sign this request right now.",
}


class CnicChangeError(ValueError):
    """An operator action the state of the change does not allow."""

    def __init__(self, code: str, message: str | None = None) -> None:
        self.code = code
        self.message = message or ERROR_TEXT.get(code, "This action is not possible right now.")
        super().__init__(self.message)


def _iso(value: datetime | None) -> str | None:
    return ensure_utc(value).isoformat() if value else None


def masked(last4: str | None) -> str | None:
    """A masked CNIC from its saved last four digits, as crypto.mask_cnic writes it."""
    if not last4 or len(last4) != 4 or not last4.isdigit():
        return None
    return mask_cnic("0" * 9 + last4)


def _count(value: int, word: str = "punch") -> str:
    plural = f"{word}es" if word.endswith("ch") else f"{word}s"
    return f"{value} {word if value == 1 else plural}"


# --------------------------------------------------------------------------
# Recording a change
# --------------------------------------------------------------------------


def record_change(
    session: Session,
    *,
    user: DeviceUser,
    old_cnic_encrypted: str | None,
    old_cnic_lookup_hash: str | None,
    old_cnic_last4: str | None,
    source: str,
    actor: str,
    decision: str,
    command_id: int | None = None,
    idempotency_key: str | None = None,
) -> Job | None:
    """Record that ``user`` now has a different CNIC than the one given as old.

    Returns the job, or None when this is not a change to record (the user is
    not ACTIVE, either CNIC is missing, or both are the same). Safe inside the
    command-result and snapshot transactions: no commit, no network, and it
    never raises. A failure is logged and audited and None is returned.
    """
    try:
        if (
            user is None
            or user.id is None
            or user.lifecycle_state != "ACTIVE"
            or not (old_cnic_encrypted and old_cnic_lookup_hash and old_cnic_last4)
            or not (user.cnic_encrypted and user.cnic_lookup_hash and user.cnic_last4)
            or old_cnic_lookup_hash == user.cnic_lookup_hash
        ):
            return None
    except Exception:  # A detached or half-built user is never a reason to fail.
        return None
    # Send what the surrounding update already changed to the database first.
    # It would be sent at its commit anyway; doing it here keeps an error in
    # that update (not in this recording) from being hidden below.
    session.flush()
    try:
        # A savepoint: a failure in here cannot undo the user update around it.
        with session.begin_nested():
            job = _record(
                session,
                user=user,
                old=(old_cnic_encrypted, old_cnic_lookup_hash, old_cnic_last4),
                source=source,
                actor=(actor or "system")[:120],
                decision=decision,
                command_id=command_id,
                idempotency_key=idempotency_key,
            )
    except Exception as exc:
        logger.error(
            "CNIC change could not be recorded user=%s source=%s error=%s",
            getattr(user, "user_key", None), source, type(exc).__name__,
        )
        try:
            append_audit(
                session,
                actor=(actor or "system")[:120],
                action="CNIC_CHANGE_RECORD_FAILED",
                target_type="device_user",
                target_id=getattr(user, "user_key", None),
                outcome="FAILED",
                after={"source": source, "error": type(exc).__name__},
            )
        except Exception as audit_exc:
            logger.error(
                "CNIC change failure could not be audited error=%s", type(audit_exc).__name__
            )
        return None
    if job is not None:
        _announce_after_commit(session, job)
    return job


# Changes recorded inside another transaction (a user list from the device, the
# result of a user update) are told to the browser by the worker loop, once
# that transaction has committed. Nothing extra is sent from the device
# message path itself.
_RECORDED: deque[dict] = deque(maxlen=1000)


def _announce_after_commit(session: Session, job: Job) -> None:
    """Keep the job's browser event for the worker loop, from the moment this commits.

    A transaction that is rolled back announces nothing, also not at a later
    commit of the same session.
    """
    try:
        event = _event(session, job)
        pending = [event]

        def _keep(_session) -> None:
            if pending:
                _RECORDED.append(pending.pop())

        def _drop(_session) -> None:
            pending.clear()

        sa_event.listen(session, "after_commit", _keep, once=True)
        sa_event.listen(session, "after_rollback", _drop, once=True)
    except Exception as exc:  # Telling the browser never fails the update around it.
        logger.warning("CNIC change event could not be kept error=%s", type(exc).__name__)


def recorded_events() -> list[dict]:
    """Browser events of the changes recorded since the last call, each given once."""
    events: list[dict] = []
    while True:
        try:
            events.append(_RECORDED.popleft())
        except IndexError:
            return events


def _record(
    session: Session,
    *,
    user: DeviceUser,
    old: tuple[str, str, str],
    source: str,
    actor: str,
    decision: str,
    command_id: int | None,
    idempotency_key: str | None,
) -> Job | None:
    if source not in SOURCES or decision not in DECISIONS:
        raise ValueError("Unknown CNIC change source or decision.")
    old_encrypted, old_hash, old_last4 = old
    new_hash = user.cnic_lookup_hash
    if command_id is not None:
        replay = session.scalar(
            select(Job).where(Job.device_user_id == user.id, Job.command_id == command_id)
        )
        if replay is not None:
            return replay
    if idempotency_key:
        replay = session.scalar(select(Job).where(Job.idempotency_key == idempotency_key))
        if replay is not None:
            return replay
    zkt = session.get(ZKTDevice, user.zkt_device_id)
    connector = session.get(Connector, zkt.connector_id) if zkt is not None else None
    if zkt is None or connector is None:
        return None
    now = utc_now()
    _lock_audit_first(session)
    unfinished = list(
        session.scalars(
            select(Job)
            .where(Job.device_user_id == user.id, Job.status.in_(UNFINISHED))
            .order_by(Job.id)
            .with_for_update()
        ).all()
    )
    # A backup board reads the same terminal as its main device, so both see
    # the same person change. That is one change, not two (no query when the
    # board has no partner).
    for sibling in _partner_jobs(session, connector, zkt, user):
        if source == "TERMINAL" and sibling.new_cnic_lookup_hash == new_hash:
            return None  # Already recorded from the partner board.
        if sibling.status in UNFINISHED:
            unfinished.append(sibling)
    if source != "TERMINAL":
        for same in unfinished:
            if (
                same.device_user_id != user.id
                or same.old_cnic_lookup_hash != old_hash
                or same.new_cnic_lookup_hash != new_hash
            ):
                continue
            if same.status == "AWAITING_DECISION":
                # The terminal showed this very change first (the device sends
                # its fresh user list before the result of the edit). The
                # operator's choice decides it; it is still one change.
                return _adopt(
                    session, same, source=source, actor=actor, decision=decision,
                    command_id=command_id, idempotency_key=idempotency_key, now=now,
                )
            if decision == "UPDATE" and same.decision == "UPDATE":
                return same  # This very correction is already under way.
    from_hashes = [old_hash]
    for older in unfinished:
        for value in older.from_hashes or []:
            if isinstance(value, str) and value and value not in from_hashes:
                from_hashes.append(value)
    from_hashes = [value for value in from_hashes if value != new_hash]
    for older in unfinished:
        older.status = "SUPERSEDED"
        older.finished_at = older.updated_at = now
        older.next_attempt_at = older.lease_owner = older.lease_expires_at = None
        older.wait_code = older.wait_message = older.wait_since = None
    # The one-unfinished-change-per-user index: the older rows leave first.
    session.flush()
    decided = decision != "PENDING"
    job = Job(
        connector_id=connector.id,
        zkt_device_id=zkt.id,
        device_user_id=user.id,
        user_id=user.user_id,
        terminal_serial=zkt.serial,
        display_name=(user.display_name or "")[:255],
        old_cnic_encrypted=old_encrypted,
        old_cnic_lookup_hash=old_hash,
        old_cnic_last4=old_last4,
        new_cnic_encrypted=user.cnic_encrypted,
        new_cnic_lookup_hash=new_hash,
        new_cnic_last4=user.cnic_last4,
        from_hashes=from_hashes,
        source=source,
        decision=decision,
        decided_by=actor if decided else None,
        decided_at=now if decided else None,
        status={"UPDATE": "QUEUED", "KEEP": "KEPT"}.get(decision, "AWAITING_DECISION"),
        next_attempt_at=now if decision == "UPDATE" else None,
        command_id=command_id,
        idempotency_key=idempotency_key,
        created_by=actor,
        created_at=now,
        updated_at=now,
        finished_at=now if decision == "KEEP" else None,
    )
    session.add(job)
    session.flush()
    for older in unfinished:
        older.superseded_by_id = job.id
        _audit(session, older, "CNIC_CHANGE_SUPERSEDED", actor, extra={"superseded_by": job.job_id})
    _audit(
        session, job, "CNIC_CHANGE_RECORDED", actor,
        extra={"superseded": [older.job_id for older in unfinished]},
    )
    session.flush()
    return job


def _partner_jobs(
    session: Session, connector: Connector, zkt: ZKTDevice, user: DeviceUser
) -> list[Job]:
    """The newest change of the same terminal user recorded from each partner board."""
    from zk_add.redundancy import partner_ids

    if not zkt.serial:
        return []
    partners = partner_ids(session, connector)
    if not partners:
        return []
    rows = session.scalars(
        select(Job)
        .where(
            Job.connector_id.in_(partners),
            Job.user_id == user.user_id,
            Job.terminal_serial == zkt.serial,
            Job.device_user_id != user.id,
        )
        .order_by(Job.id.desc())
        .with_for_update()
    ).all()
    newest: dict[int, Job] = {}
    for row in rows:
        newest.setdefault(row.device_user_id, row)
    return list(newest.values())


def _adopt(
    session: Session,
    job: Job,
    *,
    source: str,
    actor: str,
    decision: str,
    command_id: int | None,
    idempotency_key: str | None,
    now: datetime,
) -> Job:
    if source == "OPERATOR_EDIT":
        job.source = source
        job.created_by = actor
    if command_id is not None:
        job.command_id = command_id
    if idempotency_key and not job.idempotency_key:
        job.idempotency_key = idempotency_key
    if decision != "PENDING":
        _decide(session, job, decision, None, actor, now)
    session.flush()
    return job


def _decide(
    session: Session, job: Job, action: str, from_date: date | None, actor: str, now: datetime,
    *, request_id: str | None = None, ip_address: str | None = None,
) -> None:
    job.decision = action
    job.decided_by = actor[:120]
    job.decided_at = job.updated_at = now
    if action == "UPDATE":
        job.from_date = from_date
        job.status = "QUEUED"
        job.next_attempt_at = now
    else:
        job.status = "KEPT"
        job.finished_at = now
        job.next_attempt_at = None
    _audit(
        session, job, "CNIC_CHANGE_DECIDED", actor, request_id=request_id, ip_address=ip_address
    )


def _lock_audit_first(session: Session) -> None:
    """Take the audit chain lock before a job row lock.

    Every transaction that locks a job and writes an audit row does it in this
    order (the snapshot transaction may already hold the audit lock when it
    records a change), so two of them can never wait for each other. The
    worker never holds both: it writes its audit rows after its commit.
    """
    session.scalar(select(AuditChainHead.id).where(AuditChainHead.id == 1).with_for_update())


def _audit_values(job: Job, action: str, extra: dict | None = None) -> dict:
    """One audit row for one job state change; masked CNICs and counts only."""
    return {
        "action": action,
        "target_type": "cnic_change",
        "target_id": job.job_id,
        "outcome": job.status,
        "after": {
            "source": job.source,
            "decision": job.decision,
            "status": job.status,
            "old_cnic": masked(job.old_cnic_last4),
            "new_cnic": masked(job.new_cnic_last4),
            "terminal_serial": job.terminal_serial,
            "user_id": job.user_id,
            "from_date": job.from_date.isoformat() if job.from_date else None,
            "counts": _counts(job),
            **(extra or {}),
        },
    }


def _audit(
    session: Session, job: Job, action: str, actor: str, *, extra: dict | None = None,
    request_id: str | None = None, ip_address: str | None = None,
) -> None:
    """One audit row. ``request_id`` is the operator's idempotency key, when there is one."""
    append_audit(
        session, actor=(actor or "system")[:120], request_id=request_id, ip_address=ip_address,
        **_audit_values(job, action, extra),
    )


def _same_request(session: Session, job: Job, action: str, request_id: str | None) -> bool:
    """True when this very request was already carried out.

    The operator's idempotency key is saved as the request ID of the audit row
    the action wrote. The same key for the same change and action is a repeat
    (a double click, a retry after a lost answer): nothing is done again. The
    same key for anything else is refused. Called with the job row locked.
    """
    if not request_id:
        return False
    row = session.scalar(
        select(AuditEvent)
        .where(AuditEvent.request_id == request_id)
        .order_by(AuditEvent.id.desc())
        .limit(1)
    )
    if row is None:
        return False
    if row.target_type != "cnic_change" or row.target_id != job.job_id or row.action != action:
        raise CnicChangeError("IDEMPOTENCY_KEY_REUSED")
    return True


def _write_worker_audits(job_id: str, rows: list[dict]) -> None:
    """The worker's audit rows, written after its transaction committed.

    Written on their own so the worker never waits for the audit chain while
    it holds a job or punch lock. A failure here never undoes the work.
    """
    if not rows:
        return
    try:
        with session_scope() as session:
            for row in rows:
                append_audit(session, actor="system:cnic-change", **row)
    except Exception as exc:
        logger.error(
            "CNIC change audit row could not be written job=%s actions=%s error=%s",
            job_id, ",".join(row["action"] for row in rows), type(exc).__name__,
        )


def _counts(job: Job) -> dict[str, int]:
    return {
        "total": int(job.total_items or 0),
        "updated": int(job.oracle_updated or 0),
        "already": int(job.oracle_already or 0),
        "not_sent_yet": int(job.local_updated or 0),
        "attention": int(job.needs_review or 0),
        "remaining": int(job.remaining or 0),
    }


# --------------------------------------------------------------------------
# Which punches
# --------------------------------------------------------------------------


def _from_hashes(job: Job) -> list[str]:
    return [
        value
        for value in (job.from_hashes or [])
        if isinstance(value, str) and value and value != job.new_cnic_lookup_hash
    ]


def _terminal_punches(user_id: str, serial: str | None, zkt_device_id: int):
    """The punches of one terminal user: by terminal serial, not by board.

    A replaced ESP or a backup board of the same terminal wrote the same
    serial, so its punches are included. Punches saved without a serial
    belong to the board that captured them.
    """
    own = and_(
        AttendanceEvent.device_serial.is_(None), AttendanceEvent.zkt_device_id == zkt_device_id
    )
    return and_(
        AttendanceEvent.user_id == user_id,
        or_(AttendanceEvent.device_serial == serial, own) if serial else own,
    )


def _pakistan_day_start(day: date) -> datetime:
    return datetime.combine(day, day_time.min, tzinfo=PKT).astimezone(timezone.utc)


def job_punches(job: Job) -> list:
    """The conditions that select the job's punches ("Which punches" in the contract).

    The CNIC lookup hash comes first: it is indexed and names one person's
    punches (a short list of hashes), so the punch table is never scanned.
    """
    conditions = [
        AttendanceEvent.cnic_lookup_hash.in_(_from_hashes(job)),
        AttendanceEvent.cnic_encrypted.is_not(None),
        _terminal_punches(job.user_id, job.terminal_serial, job.zkt_device_id),
    ]
    if job.from_date is not None:
        conditions.append(AttendanceEvent.device_event_time >= _pakistan_day_start(job.from_date))
    return conditions


def freeze(session: Session, job: Job, *, now: datetime | None = None) -> int:
    """Select the job's punches once and write one item for each.

    Repeating it is harmless: (job, punch) is unique and a repeat inserts
    nothing.
    """
    now = now or utc_now()
    if _from_hashes(job):
        connection = session.connection()
        if connection.dialect.name == "postgresql":
            from sqlalchemy.dialects.postgresql import insert as dialect_insert
        elif connection.dialect.name == "sqlite":
            from sqlalchemy.dialects.sqlite import insert as dialect_insert
        else:  # pragma: no cover - the dashboard runs on PostgreSQL, tests on SQLite.
            raise RuntimeError("Unsupported database for CNIC changes")
        conditions = job_punches(job)
        stamp = literal(now, type_=DateTime(timezone=True))
        punches = select(
            literal(job.id),
            AttendanceEvent.id,
            AttendanceEvent.event_uid,
            AttendanceEvent.device_event_time,
            AttendanceEvent.cnic_encrypted,
            AttendanceEvent.cnic_lookup_hash,
            literal("PENDING"),
            literal(0),
            stamp,
            stamp,
        ).where(*conditions)
        session.flush()
        session.execute(
            dialect_insert(Item.__table__)
            .from_select(
                [
                    "job_id", "attendance_event_id", "event_uid", "device_event_time",
                    "before_cnic_encrypted", "before_cnic_lookup_hash", "state",
                    "attempt_count", "created_at", "updated_at",
                ],
                punches,
                include_defaults=False,
            )
            .on_conflict_do_nothing(index_elements=["job_id", "attendance_event_id"])
        )
    job.frozen_at = job.updated_at = now
    _refresh_counters(session, job)
    return int(job.total_items or 0)


def _refresh_counters(session: Session, job: Job) -> None:
    """Counters always come from the items themselves, so they cannot drift."""
    session.flush()
    by_state = {
        state: int(count)
        for state, count in session.execute(
            select(Item.state, func.count(Item.id)).where(Item.job_id == job.id).group_by(Item.state)
        ).all()
    }
    job.total_items = sum(by_state.values())
    job.oracle_updated = by_state.get("ORACLE_UPDATED", 0)
    job.oracle_already = by_state.get("ORACLE_ALREADY", 0)
    job.local_updated = by_state.get("LOCAL_UPDATED", 0)
    job.needs_review = by_state.get("NEEDS_REVIEW", 0)
    job.remaining = by_state.get("PENDING", 0)


# --------------------------------------------------------------------------
# The Oracle client
# --------------------------------------------------------------------------


class OracleError(RuntimeError):
    """A classified failure of the Oracle side. The message is plain and safe."""

    def __init__(
        self, code: str, message: str | None = None, *, retryable: bool = False,
        stop_all: bool = False, status_code: int | None = None,
    ) -> None:
        self.code = code
        self.message = message or WAIT_TEXT.get(code, "Oracle could not be asked.")
        # retryable: the job waits and tries again by itself.
        # stop_all: no job is touched until the capability check passes again.
        self.retryable = retryable
        self.stop_all = stop_all
        self.status_code = status_code
        super().__init__(self.message)


@dataclass(frozen=True)
class BatchItem:
    item_id: int
    event_uid: str
    old_cnic: str = field(repr=False)


@dataclass(frozen=True)
class Batch:
    """One Oracle request: up to 100 punches of one job."""

    job_pk: int
    job_id: str
    requested_by: str
    device_serial: str
    user_id: str
    new_cnic: str = field(repr=False)
    items: tuple[BatchItem, ...] = ()


@dataclass(frozen=True)
class ChangeAnswer:
    results: dict[str, tuple[str, str | None]]
    new_cnic_in_hr: bool | None
    old_cnic_in_hr: bool | None
    old_employee_days: int


@dataclass
class _OracleState:
    ready: bool | None = None  # None: Oracle was not asked yet.
    code: str | None = None
    text: str | None = None
    checked_at: datetime | None = None
    since: datetime | None = None
    batch_limit: int = 100
    capabilities: dict | None = None
    error: OracleError | None = None
    checked_monotonic: float | None = None


_STATE = _OracleState()
_STATE_LOCK = threading.Lock()


def reset_oracle_state() -> None:
    """Forget what Oracle last said, so the next step asks again."""
    global _STATE
    with _STATE_LOCK:
        _STATE = _OracleState()


def _expire_capabilities() -> None:
    with _STATE_LOCK:
        _STATE.checked_monotonic = None


def _remember_ready(capabilities: dict) -> None:
    with _STATE_LOCK:
        _STATE.ready, _STATE.code, _STATE.text, _STATE.since = True, None, None, None
        _STATE.capabilities, _STATE.error = capabilities, None
        _STATE.batch_limit = int(capabilities["batch_limit"])
        _STATE.checked_at, _STATE.checked_monotonic = utc_now(), time.monotonic()


def _remember_stopped(error: OracleError) -> None:
    with _STATE_LOCK:
        was_ready = _STATE.ready is not False
        _STATE.ready, _STATE.code, _STATE.text = False, error.code, error.message
        _STATE.capabilities, _STATE.error = None, error
        _STATE.checked_at, _STATE.checked_monotonic = utc_now(), time.monotonic()
        if was_ready or _STATE.since is None:
            _STATE.since = _STATE.checked_at
    logger.warning("CNIC change is waiting for the Oracle side code=%s", error.code)


def oracle_status() -> dict[str, Any]:
    """The one shared reason no change is being sent to Oracle, if there is one."""
    if not settings.cnic_change_enabled:
        return {
            "enabled": False, "ready": False, "code": "CNIC_CHANGE_DISABLED",
            "text": WAIT_TEXT["CNIC_CHANGE_DISABLED"], "checked_at": None, "since": None,
            "next_check_at": None,
        }
    with _STATE_LOCK:
        state = _STATE
        next_check = (
            state.checked_at + timedelta(seconds=settings.cnic_change_capability_seconds)
            if state.checked_at is not None and state.ready is False
            else None
        )
        return {
            "enabled": True,
            "ready": state.ready,
            "code": state.code,
            "text": state.text,
            "checked_at": _iso(state.checked_at),
            "since": _iso(state.since),
            "next_check_at": _iso(next_check),
        }


def oracle_base_url() -> str | None:
    """Where the Oracle side lives: the override, or ORDS with its last path segment replaced."""
    override = (settings.cnic_change_ords_base_url or "").strip().rstrip("/")
    base = override or (settings.ords_base_url or "").strip().rstrip("/")
    try:
        parts = urlsplit(base)
    except ValueError:
        return None
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        return None
    if override:
        return override
    if "/" not in parts.path.strip("/"):
        return None
    path = parts.path.rsplit("/", 1)[0] + "/add_cnic_change"
    return urlunsplit((parts.scheme, parts.netloc, path, "", ""))


def _oracle_error_code(response: httpx.Response) -> str | None:
    """Oracle's own error code, only when it looks like a code (never free text)."""
    try:
        body = response.json()
    except ValueError:
        return None
    value = body.get("error_code") if isinstance(body, dict) else None
    return value if isinstance(value, str) and _CODE.fullmatch(value) else None


def _oracle_failure_numbers(response: httpx.Response) -> str:
    """The SQL code and package line Oracle gives for a 500; numbers only."""
    try:
        body = response.json()
    except ValueError:
        return ""
    if not isinstance(body, dict):
        return ""
    parts = []
    sqlcode, line = body.get("oracle_sqlcode"), body.get("failure_line")
    if type(sqlcode) is int and -99999 <= sqlcode <= 99999:
        parts.append(f"code {sqlcode}")
    if type(line) is int and 0 < line <= 100000:
        parts.append(f"line {line}")
    return f" ({', '.join(parts)})" if parts else ""


class OracleClient:
    """The three routes of the Oracle side. ``transport`` is injectable for tests."""

    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.transport = transport

    async def _request(self, path: str, payload: dict | None = None) -> dict:
        base = oracle_base_url()
        username = settings.attendance_repair_ords_username
        password = settings.attendance_repair_ords_password
        if not base or not username or not password:
            raise OracleError("ORDS_NOT_CONFIGURED", stop_all=True)
        try:
            async with httpx.AsyncClient(
                timeout=settings.ords_timeout_seconds,
                headers={"X-API-Username": username, "X-API-Password": password},
                transport=self.transport,
                follow_redirects=False,
            ) as client:
                response = await client.request(
                    "GET" if payload is None else "POST", f"{base}/{path}", json=payload
                )
        except (httpx.InvalidURL, ValueError) as exc:  # Not an address at all.
            raise OracleError("ORDS_NOT_CONFIGURED", stop_all=True) from exc
        except (httpx.HTTPError, OSError) as exc:
            raise OracleError("ORDS_UNAVAILABLE", retryable=True) from exc
        status = response.status_code
        if status in {401, 403}:
            raise OracleError("ORDS_AUTHENTICATION_FAILED", stop_all=True, status_code=status)
        if status == 404:
            raise OracleError("ORACLE_SIDE_NOT_INSTALLED", stop_all=True, status_code=status)
        if status in {408, 429}:
            raise OracleError("ORDS_BUSY", retryable=True, status_code=status)
        if status >= 500:
            raise OracleError(
                "ORDS_SERVER_ERROR",
                WAIT_TEXT["ORDS_SERVER_ERROR"][:-1] + _oracle_failure_numbers(response) + ".",
                retryable=True, status_code=status,
            )
        if status in {400, 409}:
            code = _oracle_error_code(response)
            if code == "NOT_READY":
                raise OracleError("ORACLE_SIDE_NOT_READY", stop_all=True, status_code=status)
            raise OracleError(
                "ORACLE_REJECTED",
                WAIT_TEXT["ORACLE_REJECTED"][:-1] + (f" ({code})." if code else "."),
                status_code=status,
            )
        if not 200 <= status < 300:
            raise OracleError("ORDS_MALFORMED_RESPONSE", retryable=True, status_code=status)
        try:
            decoded = response.json()
        except ValueError as exc:
            raise OracleError("ORDS_MALFORMED_RESPONSE", retryable=True, status_code=status) from exc
        if not isinstance(decoded, dict):
            raise OracleError("ORDS_MALFORMED_RESPONSE", retryable=True, status_code=status)
        return decoded

    async def capabilities(self, *, force: bool = False) -> dict:
        """Oracle's capability answer, remembered for cnic_change_capability_seconds.

        Raises OracleError (stop_all) while the Oracle side is not ready; that
        answer is remembered just as long, so Oracle is asked once a minute.
        """
        with _STATE_LOCK:
            fresh = (
                not force
                and _STATE.checked_monotonic is not None
                and time.monotonic() - _STATE.checked_monotonic
                < settings.cnic_change_capability_seconds
            )
            cached, error = _STATE.capabilities, _STATE.error
        if fresh and cached is not None:
            return cached
        if fresh and error is not None:
            raise error
        try:
            answer = await self._request("capabilities")
            limit = answer.get("batch_limit")
            if (
                answer.get("contract_version") != CONTRACT_VERSION
                or answer.get("add_only_auth") is not True
                or answer.get("ready") is not True
                or type(limit) is not int
                or limit < 1
            ):
                raise OracleError("ORACLE_SIDE_NOT_READY", stop_all=True)
        except OracleError as exc:
            stopped = OracleError(exc.code, exc.message, stop_all=True, status_code=exc.status_code)
            _remember_stopped(stopped)
            raise stopped from exc
        _remember_ready(answer)
        return answer

    async def preview(self, old_cnic: str, new_cnic: str) -> dict:
        answer = await self._request(
            "preview",
            {"contract_version": CONTRACT_VERSION, "old_cnic": old_cnic, "new_cnic": new_cnic},
        )
        if (
            answer.get("success") is not True
            or not isinstance(answer.get("old_cnic_in_hr"), bool)
            or not isinstance(answer.get("new_cnic_in_hr"), bool)
        ):
            raise OracleError("ORDS_MALFORMED_RESPONSE", retryable=True)
        return {
            "old_cnic_in_hr": answer["old_cnic_in_hr"],
            "new_cnic_in_hr": answer["new_cnic_in_hr"],
            "old_cnic_rows": _whole_number(answer.get("old_cnic_rows")),
            "old_cnic_unsynced_rows": _whole_number(answer.get("old_cnic_unsynced_rows")),
        }

    async def change(self, batch: Batch) -> ChangeAnswer:
        """Ask Oracle to move one batch. Every requested punch must be answered."""
        answer = await self._request(
            "changes",
            {
                "contract_version": CONTRACT_VERSION,
                "change_id": batch.job_id,
                "requested_by": batch.requested_by,
                "device_serial": batch.device_serial,
                "user_id": batch.user_id,
                "new_cnic": batch.new_cnic,
                "items": [
                    {"event_uid": item.event_uid, "old_cnic": item.old_cnic}
                    for item in batch.items
                ],
            },
        )
        rows = answer.get("results")
        if answer.get("success") is not True or not isinstance(rows, list):
            raise OracleError("ORDS_MALFORMED_RESPONSE", retryable=True)
        wanted = {item.event_uid for item in batch.items}
        results: dict[str, tuple[str, str | None]] = {}
        for row in rows:
            uid = row.get("event_uid") if isinstance(row, dict) else None
            state = row.get("state") if isinstance(row, dict) else None
            code = row.get("code") if isinstance(row, dict) else None
            if (
                uid not in wanted
                or uid in results
                or state not in ORACLE_STATES
                or (state == "REVIEW" and not (isinstance(code, str) and _CODE.fullmatch(code)))
            ):
                raise OracleError("ORDS_MALFORMED_RESPONSE", retryable=True)
            results[uid] = (state, code if state == "REVIEW" else None)
        if set(results) != wanted:
            raise OracleError("ORDS_MALFORMED_RESPONSE", retryable=True)
        new_in_hr, old_in_hr = answer.get("new_cnic_in_hr"), answer.get("old_cnic_in_hr")
        return ChangeAnswer(
            results=results,
            new_cnic_in_hr=new_in_hr if isinstance(new_in_hr, bool) else None,
            old_cnic_in_hr=old_in_hr if isinstance(old_in_hr, bool) else None,
            old_employee_days=_whole_number(answer.get("old_employee_days")),
        )


def _whole_number(value: object) -> int:
    return value if type(value) is int and value >= 0 else 0


async def preview_oracle(
    old_cnic_encrypted: str | None,
    new_cnic: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """What Oracle knows about the two CNICs, for the edit dialog. Never raises.

    The two answers are None when Oracle could not be asked.
    """
    unknown = {"new_cnic_in_hr": None, "old_cnic_in_hr": None, "oracle_ready": False}
    if not settings.cnic_change_enabled:
        return unknown
    client = OracleClient(transport)
    try:
        await client.capabilities()
    except OracleError:
        return unknown
    except Exception as exc:
        logger.warning("CNIC change preview could not ask Oracle error=%s", type(exc).__name__)
        return unknown
    ready = {**unknown, "oracle_ready": True}
    try:
        new = normalize_cnic(new_cnic)
        old = normalize_cnic(decrypt_cnic(old_cnic_encrypted))
        if not old or not new or old == new:
            return ready
        answer = await client.preview(old, new)
    except OracleError as exc:
        if exc.stop_all:
            _remember_stopped(exc)
            return unknown
        return ready
    except Exception as exc:
        logger.warning("CNIC change preview could not ask Oracle error=%s", type(exc).__name__)
        return ready
    return {
        **ready,
        "new_cnic_in_hr": answer["new_cnic_in_hr"],
        "old_cnic_in_hr": answer["old_cnic_in_hr"],
    }


# --------------------------------------------------------------------------
# The worker: claim, ask Oracle, save the answers
# --------------------------------------------------------------------------


@dataclass
class Step:
    """What one worker step did."""

    worked: bool = False  # Something moved on; run again without sleeping.
    job_id: str | None = None
    status: str | None = None
    reason: str | None = None  # Why nothing was sent, when that is the case.
    events: list[dict] = field(default_factory=list)  # Browser "cnic_change" events.


@dataclass
class _Claim:
    job_pk: int
    job_id: str
    batch: Batch | None = None
    worked: bool = False
    events: list[dict] = field(default_factory=list)
    audits: list[dict] = field(default_factory=list)


def backoff_seconds(attempt: int) -> int:
    """5 s, doubling, capped at cnic_change_retry_max_seconds."""
    return int(min(settings.cnic_change_retry_max_seconds, 5 * 2 ** max(0, min(attempt - 1, 20))))


def _defer_delay(attempt: int) -> timedelta:
    return timedelta(seconds=DEFER_DELAYS[max(0, min(attempt, len(DEFER_DELAYS)) - 1)])


def _item_due(now: datetime):
    """A pending punch that was left alone is asked again after its delay.

    The delay comes from the item's own attempt_count and updated_at, so no
    extra column is needed and a punch that is being sent is not asked again
    on every tick.
    """
    last = len(DEFER_DELAYS)
    steps = [
        and_(Item.attempt_count == attempt, Item.updated_at <= now - _defer_delay(attempt))
        for attempt in range(1, last)
    ]
    steps.append(and_(Item.attempt_count >= last, Item.updated_at <= now - _defer_delay(last)))
    return or_(Item.attempt_count <= 0, *steps)


def _due_jobs(now: datetime):
    return select(Job).where(
        Job.status.in_(WORKABLE),
        or_(Job.next_attempt_at.is_(None), Job.next_attempt_at <= now),
        # Waiting for the operator's "Try again now".
        or_(
            Job.status != "WAITING_ORACLE",
            Job.wait_code.is_(None),
            Job.wait_code.not_in(tuple(MANUAL_WAIT_CODES)),
        ),
        # Another worker is in the middle of this job.
        or_(
            Job.lease_owner.is_(None),
            Job.lease_owner == WORKER_ID,
            Job.lease_expires_at.is_(None),
            Job.lease_expires_at < now,
        ),
    )


def _has_due_job() -> bool:
    with session_scope() as session:
        return session.scalar(_due_jobs(utc_now()).with_only_columns(Job.id).limit(1)) is not None


def _event(session: Session, job: Job) -> dict:
    connector = session.get(Connector, job.connector_id)
    return {
        "job_id": job.job_id,
        "status": job.status,
        "connector_id": connector.connector_id if connector is not None else None,
    }


def browser_event(job: Job, session: Session | None = None) -> dict:
    """The "cnic_change" browser event for a job (published on the users topic)."""
    return _event(session or object_session(job), job)


def _settle(item: Item, state: str, now: datetime, code: str | None = None) -> None:
    item.state = state
    item.result_code = code
    item.updated_at = item.settled_at = now


def _review(item: Item, code: str, now: datetime) -> None:
    _settle(item, "NEEDS_REVIEW", now, code)


def _defer(item: Item, now: datetime, *, marker: str | None = None) -> None:
    """Leave the punch pending and ask again later; after too many times, show it."""
    item.attempt_count = int(item.attempt_count or 0) + 1
    item.updated_at = now
    if marker:
        item.result_code = marker
    if item.attempt_count > DEFER_LIMIT:
        _review(item, "STILL_BEING_SENT", now)


def _bound_to_old_cnic(session: Session, event: AttendanceEvent, prepared: set[int] | None) -> bool:
    """True when the punch's sending rests on evidence of the CNIC it carries.

    An administrator approval, a retained-identity proof or an already prepared
    Oracle request names the old CNIC. Rewriting the punch under it would hold
    the punch back or quarantine it, so it is sent as approved and corrected in
    Oracle afterwards.
    """
    if event.manual_release_required or event.identity_resolution_status == "RESOLVED_RETAINED_IDENTITY":
        return True
    if prepared is not None:
        return event.id in prepared
    return (
        session.scalar(
            select(ZktOracleIntent.id)
            .where(
                ZktOracleIntent.attendance_event_id == event.id,
                ZktOracleIntent.payload_digest.is_not(None),
            )
            .limit(1)
        )
        is not None
    )


def _being_sent(session: Session, event: AttendanceEvent) -> bool:
    """True when the punch must be left alone for now (under row locks).

    The outbox row is taken with SKIP LOCKED, so this never waits for the
    delivery worker and can never deadlock with it.
    """
    found = session.execute(
        select(OrdsOutbox.id).where(OrdsOutbox.attendance_event_id == event.id)
    ).first()
    if found is None:
        return False  # Not queued for Oracle at all.
    outbox = session.scalar(
        select(OrdsOutbox)
        .where(OrdsOutbox.id == found[0])
        .with_for_update(skip_locked=True)
        .execution_options(populate_existing=True)
    )
    if outbox is None:
        return True  # The delivery worker holds it right now.
    if outbox.status == "IN_FLIGHT":
        return True
    return outbox.status in SENDING_STATUSES and _bound_to_old_cnic(session, event, None)


def _rewrite(event: AttendanceEvent, job: Job, now: datetime, *, in_oracle: bool) -> None:
    """Give the punch the job's new CNIC. Nothing else on the punch changes."""
    event.cnic_encrypted = job.new_cnic_encrypted
    event.cnic_lookup_hash = job.new_cnic_lookup_hash
    event.cnic_last4 = job.new_cnic_last4
    if in_oracle:
        event.identity_repaired_at = now
        event.identity_repair_reason = "CNIC_CHANGE"


def _apply_item(
    session: Session, job: Job, item: Item, state: str, code: str | None, now: datetime
) -> None:
    """Save Oracle's answer for one punch, with the punch row locked.

    The punch row and its outbox row are both taken with SKIP LOCKED. This
    transaction therefore never waits for a lock the delivery or ingest
    workers hold, so it can never be part of a deadlock with them. A punch
    that is busy right now is simply asked again later.
    """
    if state == "REVIEW":
        _review(item, code or "REVIEW", now)
        return
    event = session.scalar(
        select(AttendanceEvent)
        .where(AttendanceEvent.id == item.attendance_event_id)
        .with_for_update(skip_locked=True)
        .execution_options(populate_existing=True)
    )
    if event is None:
        exists = session.scalar(
            select(AttendanceEvent.id).where(AttendanceEvent.id == item.attendance_event_id)
        )
        if exists is None:
            _review(item, "PUNCH_MISSING", now)
        else:  # Another transaction is working on this punch right now.
            _defer(item, now, marker="UPDATED_IN_ORACLE" if state == "UPDATED" else None)
        return
    current = event.cnic_lookup_hash
    at_target = current == job.new_cnic_lookup_hash
    movable = not at_target and (
        current == item.before_cnic_lookup_hash or current in _from_hashes(job)
    )
    if not at_target and not movable:
        # Someone else gave this punch another CNIC since the job froze it.
        _review(item, "LOCAL_CNIC_CHANGED", now)
        return
    in_oracle = state in {"UPDATED", "ALREADY"}
    if in_oracle:
        moved = state == "UPDATED" or item.result_code == "UPDATED_IN_ORACLE"
        settled = "ORACLE_UPDATED" if moved else "ORACLE_ALREADY"
    else:
        settled = "LOCAL_UPDATED"
    if at_target:
        _settle(item, settled, now)
        return
    if _being_sent(session, event):
        _defer(item, now, marker="UPDATED_IN_ORACLE" if state == "UPDATED" else None)
        return
    _rewrite(event, job, now, in_oracle=in_oracle)
    _settle(item, settled, now)


def _next_item_due(session: Session, job: Job, now: datetime) -> datetime | None:
    """When the earliest pending punch is due; None when one is due now."""
    earliest: datetime | None = None
    for attempt, updated in session.execute(
        select(Item.attempt_count, func.min(Item.updated_at))
        .where(Item.job_id == job.id, Item.state == "PENDING")
        .group_by(Item.attempt_count)
    ).all():
        if not attempt or attempt <= 0 or updated is None:
            return None
        due = ensure_utc(updated) + _defer_delay(int(attempt))
        if due <= now:
            return None
        earliest = due if earliest is None or due < earliest else earliest
    return earliest


def _finish_step(
    session: Session, job: Job, now: datetime, *, oracle_answered: bool, events: list[dict],
    audits: list[dict],
) -> None:
    """Counters, the wait, and COMPLETED when nothing is pending any more."""
    before = job.status
    _refresh_counters(session, job)
    job.updated_at = now
    if job.lease_owner == WORKER_ID:
        job.lease_owner = job.lease_expires_at = None
    if job.status in {"RUNNING", "WAITING_ORACLE"}:
        if oracle_answered:
            job.status = "RUNNING"
            job.wait_code = job.wait_message = job.wait_since = None
            job.attempt_count = 0
        if not job.remaining:
            job.status = "COMPLETED_WITH_ATTENTION" if job.needs_review else "COMPLETED"
            job.finished_at = now
            job.next_attempt_at = None
            job.wait_code = job.wait_message = job.wait_since = None
            audits.append(_audit_values(job, "CNIC_CHANGE_COMPLETED"))
            logger.info(
                "CNIC change finished job=%s status=%s total=%s attention=%s",
                job.job_id, job.status, job.total_items, job.needs_review,
            )
        elif job.status == "RUNNING":
            job.next_attempt_at = _next_item_due(session, job, now)
    if before != job.status or oracle_answered or not events:
        events.append(_event(session, job))


def _claim(batch_limit: int) -> _Claim | None:
    """Claim one due job, freeze it if needed and prepare one Oracle request."""
    claim = _claim_job(batch_limit)
    if claim is not None:
        _write_worker_audits(claim.job_id, claim.audits)
    return claim


def _claim_job(batch_limit: int) -> _Claim | None:
    limit = max(1, min(settings.cnic_change_batch_size, batch_limit, 100))
    with session_scope() as session:
        now = utc_now()
        job = session.scalar(
            _due_jobs(now).order_by(Job.id).limit(1).with_for_update(skip_locked=True)
        )
        if job is None:
            return None
        claim = _Claim(job.id, job.job_id)
        job.lease_owner = WORKER_ID
        job.lease_expires_at = now + timedelta(seconds=settings.cnic_change_lease_seconds)
        if job.status == "QUEUED":
            total = freeze(session, job, now=now)
            job.status = "RUNNING"
            job.started_at = job.started_at or now
            job.next_attempt_at = None
            claim.audits.append(_audit_values(job, "CNIC_CHANGE_STARTED"))
            logger.info("CNIC change started job=%s punches=%s", job.job_id, total)
            claim.worked = True
        items = list(
            session.scalars(
                select(Item)
                .where(Item.job_id == job.id, Item.state == "PENDING", _item_due(now))
                .order_by(Item.id)
                .limit(limit)
                .with_for_update()
            ).all()
        )
        try:
            new_cnic = normalize_cnic(decrypt_cnic(job.new_cnic_encrypted))
        except Exception:
            new_cnic = None
        if items and not new_cnic:
            # Without the new CNIC nothing can be asked; wait for the operator.
            job.status = "WAITING_ORACLE"
            job.wait_code = "CNIC_UNREADABLE"
            job.wait_message = WAIT_TEXT["CNIC_UNREADABLE"]
            job.wait_since = job.wait_since or now
            job.next_attempt_at = job.lease_owner = job.lease_expires_at = None
            job.updated_at = now
            claim.events.append(_event(session, job))
            return claim
        send: list[BatchItem] = []
        if items:
            event_ids = [item.attendance_event_id for item in items]
            events = {
                row.id: row
                for row in session.execute(
                    select(
                        AttendanceEvent.id,
                        AttendanceEvent.cnic_encrypted,
                        AttendanceEvent.cnic_lookup_hash,
                        AttendanceEvent.manual_release_required,
                        AttendanceEvent.identity_resolution_status,
                    ).where(AttendanceEvent.id.in_(event_ids))
                ).all()
            }
            outbox = dict(
                session.execute(
                    select(OrdsOutbox.attendance_event_id, OrdsOutbox.status).where(
                        OrdsOutbox.attendance_event_id.in_(event_ids)
                    )
                ).all()
            )
            prepared = set(
                session.scalars(
                    select(ZktOracleIntent.attendance_event_id).where(
                        ZktOracleIntent.attendance_event_id.in_(event_ids),
                        ZktOracleIntent.payload_digest.is_not(None),
                    )
                ).all()
            )
            moving = set(_from_hashes(job))
            for item in items:
                event = events.get(item.attendance_event_id)
                if event is None:
                    _review(item, "PUNCH_MISSING", now)
                    claim.worked = True
                    continue
                current = event.cnic_lookup_hash
                if current != job.new_cnic_lookup_hash and current != item.before_cnic_lookup_hash:
                    if current in moving and event.cnic_encrypted:
                        # Still one of the CNICs this job moves away from.
                        item.before_cnic_encrypted = event.cnic_encrypted
                        item.before_cnic_lookup_hash = current
                    else:
                        _review(item, "LOCAL_CNIC_CHANGED", now)
                        claim.worked = True
                        continue
                status = outbox.get(item.attendance_event_id)
                if status == "IN_FLIGHT" or (
                    status in SENDING_STATUSES and _bound_to_old_cnic(session, event, prepared)
                ):
                    # On its way to Oracle with the old CNIC: ask after it arrives.
                    _defer(item, now)
                    continue
                if not _EVENT_UID.fullmatch(item.event_uid or ""):
                    # Never sent to Oracle (the delivery refuses such an ID).
                    _apply_item(session, job, item, "NOT_IN_ORACLE", None, now)
                    claim.worked = True
                    continue
                try:
                    old_cnic = normalize_cnic(decrypt_cnic(item.before_cnic_encrypted))
                except Exception:
                    old_cnic = None
                if not old_cnic or old_cnic == new_cnic:
                    _review(item, "CNIC_UNREADABLE", now)
                    claim.worked = True
                    continue
                send.append(BatchItem(item.id, item.event_uid, old_cnic))
        if send:
            claim.batch = Batch(
                job_pk=job.id,
                job_id=job.job_id,
                requested_by=(job.decided_by or job.created_by or "dashboard")[:120],
                device_serial=job.terminal_serial or "unknown",
                user_id=job.user_id,
                new_cnic=new_cnic,
                items=tuple(send),
            )
            job.updated_at = now
            if claim.worked:
                _refresh_counters(session, job)
                claim.events.append(_event(session, job))
        else:
            _finish_step(
                session, job, now, oracle_answered=False, events=claim.events, audits=claim.audits
            )
            if job.status in {"COMPLETED", "COMPLETED_WITH_ATTENTION"}:
                claim.worked = True
        return claim


def _save_failure(claim: _Claim, error: OracleError) -> list[dict]:
    """Oracle could not be asked: the job waits with the reason shown."""
    with session_scope() as session:
        now = utc_now()
        job = session.scalar(select(Job).where(Job.id == claim.job_pk).with_for_update())
        if job is None:
            return []
        if job.lease_owner == WORKER_ID:
            job.lease_owner = job.lease_expires_at = None
        if error.stop_all or job.status not in {"RUNNING", "WAITING_ORACLE"}:
            # A shared reason (or the job was paused meanwhile): the job stays as it is.
            return []
        job.status = "WAITING_ORACLE"
        job.wait_code = error.code[:60]
        job.wait_message = error.message
        job.wait_since = job.wait_since or now
        job.updated_at = now
        if error.retryable:
            job.attempt_count = int(job.attempt_count or 0) + 1
            job.next_attempt_at = now + timedelta(seconds=backoff_seconds(job.attempt_count))
        else:
            job.next_attempt_at = None
        logger.warning(
            "CNIC change is waiting for Oracle job=%s code=%s attempt=%s",
            job.job_id, error.code, job.attempt_count,
        )
        return [_event(session, job)]


def _save_summary(session: Session, job: Job, answer: ChangeAnswer) -> None:
    if answer.new_cnic_in_hr is not None:
        job.new_cnic_in_hr = answer.new_cnic_in_hr
    if answer.old_cnic_in_hr is not None:
        job.old_cnic_in_hr = answer.old_cnic_in_hr
    job.old_employee_days = int(job.old_employee_days or 0) + answer.old_employee_days


def _save_answer(claim: _Claim, answer: ChangeAnswer) -> list[dict]:
    """Save every answer of the batch in one transaction, under row locks."""
    events: list[dict] = []
    audits: list[dict] = []
    with session_scope() as session:
        now = utc_now()
        job = session.scalar(select(Job).where(Job.id == claim.job_pk).with_for_update())
        if job is None:
            return events
        items = session.scalars(
            select(Item)
            .where(Item.id.in_([item.item_id for item in claim.batch.items]))
            .order_by(Item.id)
            .with_for_update()
        ).all()
        for item in items:
            if item.state != "PENDING":
                continue  # Another worker saved the same answer first.
            state, code = answer.results[item.event_uid]
            _apply_item(session, job, item, state, code, now)
        _save_summary(session, job, answer)
        _finish_step(session, job, now, oracle_answered=True, events=events, audits=audits)
    _write_worker_audits(claim.job_id, audits)
    return events


def _save_answer_one_by_one(claim: _Claim, answer: ChangeAnswer) -> list[dict]:
    """The batch could not be saved in one go: save each punch on its own.

    One punch the database refuses must not keep the others, or the job, from
    moving on. Oracle already holds the new CNIC for it, so asking again later
    is safe (Oracle answers ALREADY).
    """
    for batch_item in claim.batch.items:
        state, code = answer.results[batch_item.event_uid]
        try:
            with session_scope() as session:
                job = session.scalar(select(Job).where(Job.id == claim.job_pk).with_for_update())
                item = session.scalar(
                    select(Item).where(Item.id == batch_item.item_id).with_for_update()
                )
                if job is None or item is None or item.state != "PENDING":
                    continue
                _apply_item(session, job, item, state, code, utc_now())
        except Exception as exc:
            busy = database_busy(exc)
            logger.warning(
                "CNIC change could not save one punch job=%s busy=%s error=%s",
                claim.job_id, busy, type(exc).__name__,
            )
            with session_scope() as session:
                item = session.scalar(
                    select(Item).where(Item.id == batch_item.item_id).with_for_update()
                )
                if item is not None and item.state == "PENDING":
                    now = utc_now()
                    if busy:
                        _defer(item, now, marker="UPDATED_IN_ORACLE" if state == "UPDATED" else None)
                    else:
                        _review(item, "LOCAL_UPDATE_FAILED", now)
    events: list[dict] = []
    audits: list[dict] = []
    with session_scope() as session:
        job = session.scalar(select(Job).where(Job.id == claim.job_pk).with_for_update())
        if job is not None:
            _save_summary(session, job, answer)
            _finish_step(
                session, job, utc_now(), oracle_answered=True, events=events, audits=audits
            )
    _write_worker_audits(claim.job_id, audits)
    return events


def _apply_answer(claim: _Claim, answer: ChangeAnswer) -> list[dict]:
    try:
        return _save_answer(claim, answer)
    except Exception as exc:
        logger.warning(
            "CNIC change batch could not be saved in one go job=%s error=%s",
            claim.job_id, type(exc).__name__,
        )
        return _save_answer_one_by_one(claim, answer)


async def advance_once(*, transport: httpx.AsyncBaseTransport | None = None) -> Step:
    """One step of the worker: at most one Oracle request for one job."""
    if not settings.cnic_change_enabled:
        return Step(reason="CNIC_CHANGE_DISABLED")
    if not await asyncio.to_thread(_has_due_job):
        return Step()
    client = OracleClient(transport)
    try:
        capabilities = await client.capabilities()
    except OracleError as exc:
        return Step(reason=exc.code)  # No job is touched.
    claim = await asyncio.to_thread(_claim, int(capabilities["batch_limit"]))
    if claim is None:
        return Step()
    step = Step(worked=claim.worked, job_id=claim.job_id, events=list(claim.events))
    if claim.batch is not None:
        try:
            answer = await client.change(claim.batch)
        except OracleError as exc:
            if exc.stop_all:
                _remember_stopped(exc)
            step.events += await asyncio.to_thread(_save_failure, claim, exc)
            step.worked, step.reason = False, exc.code
        else:
            step.events += await asyncio.to_thread(_apply_answer, claim, answer)
            step.worked = True
    if step.events:
        step.status = step.events[-1]["status"]
    return step


async def cnic_change_loop(stop: asyncio.Event, publish=None) -> None:
    """Run the worker until stopped. An error never ends the loop.

    Again at once while work was done, else after cnic_change_idle_seconds.
    After an unexpected error it waits longer each time (up to a minute), so
    a fault that repeats cannot hammer the database or Oracle.
    """
    errors = 0
    while not stop.is_set():
        step = Step()
        try:
            if publish is not None:
                # Changes recorded by a device message or a user update since the last step.
                for event in recorded_events():
                    await publish("cnic_change", event)
            step = await advance_once()
            errors = 0
            if publish is not None:
                for event in step.events:
                    await publish("cnic_change", event)
        except Exception as exc:
            step = Step()
            errors += 1
            logger.warning("CNIC change worker step failed error=%s", type(exc).__name__)
            if publish is not None:
                try:
                    await publish(
                        "backend_error",
                        {
                            "code": "CNIC_CHANGE_WORKER_ERROR",
                            "message": (
                                "Correcting past attendance will try again. "
                                "Punches are unaffected."
                            ),
                        },
                    )
                except Exception:
                    pass
        if step.worked:
            delay = 0.05
        else:
            delay = min(60.0, settings.cnic_change_idle_seconds * 2 ** min(errors, 6))
        try:
            await asyncio.wait_for(stop.wait(), timeout=delay)
        except asyncio.TimeoutError:
            pass


# --------------------------------------------------------------------------
# Operator actions (the API layer checks the session and CSRF, and commits)
#
# ``request_id`` is the operator's idempotency key: the same key for the same
# action on the same change does nothing the second time.
# --------------------------------------------------------------------------


def _locked(session: Session, job: Job) -> Job:
    _lock_audit_first(session)
    return session.scalar(
        select(Job)
        .where(Job.id == job.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )


def find_job(session: Session, job_id: str) -> Job | None:
    return session.scalar(select(Job).where(Job.job_id == str(job_id)))


def decide(
    session: Session, job: Job, action: str, from_date: date | None, actor: str,
    *, request_id: str | None = None, ip_address: str | None = None,
) -> Job:
    """The operator's answer for a change found on the terminal."""
    job = _locked(session, job)
    if action not in {"UPDATE", "KEEP"}:
        raise CnicChangeError("CNIC_CHANGE_INVALID_ACTION")
    if _same_request(session, job, "CNIC_CHANGE_DECIDED", request_id):
        return job
    if job.status != "AWAITING_DECISION":
        if job.decision == action and job.status != "SUPERSEDED":
            return job  # The same answer again.
        raise CnicChangeError("CNIC_CHANGE_NOT_AWAITING_DECISION")
    now = utc_now()
    if action == "UPDATE" and from_date is not None and from_date > now.astimezone(PKT).date():
        raise CnicChangeError("CNIC_CHANGE_INVALID_DATE")
    _decide(
        session, job, action, from_date if action == "UPDATE" else None, actor, now,
        request_id=request_id, ip_address=ip_address,
    )
    session.flush()
    return job


def pause(
    session: Session, job: Job, actor: str,
    *, request_id: str | None = None, ip_address: str | None = None,
) -> Job:
    job = _locked(session, job)
    if _same_request(session, job, "CNIC_CHANGE_PAUSED", request_id) or job.status == "PAUSED":
        return job
    if job.status not in WORKABLE:
        raise CnicChangeError("CNIC_CHANGE_CANNOT_PAUSE")
    now = utc_now()
    job.status = "PAUSED"
    job.next_attempt_at = job.lease_owner = job.lease_expires_at = None
    job.wait_code = job.wait_message = job.wait_since = None
    job.updated_at = now
    _audit(session, job, "CNIC_CHANGE_PAUSED", actor, request_id=request_id, ip_address=ip_address)
    session.flush()
    return job


def resume(
    session: Session, job: Job, actor: str,
    *, request_id: str | None = None, ip_address: str | None = None,
) -> Job:
    job = _locked(session, job)
    if _same_request(session, job, "CNIC_CHANGE_RESUMED", request_id) or job.status in WORKABLE:
        return job
    if job.status != "PAUSED":
        raise CnicChangeError("CNIC_CHANGE_CANNOT_RESUME")
    now = utc_now()
    job.status = "RUNNING" if job.frozen_at else "QUEUED"
    job.next_attempt_at = job.updated_at = now
    job.attempt_count = 0
    _audit(session, job, "CNIC_CHANGE_RESUMED", actor, request_id=request_id, ip_address=ip_address)
    session.flush()
    return job


def _reopen_refusal(session: Session, job: Job) -> str | None:
    """Why a finished change cannot be tried again, if it cannot."""
    retryable = session.scalar(
        select(Item.id)
        .where(
            Item.job_id == job.id,
            Item.state == "NEEDS_REVIEW",
            Item.result_code.in_(tuple(RETRYABLE_REVIEW_CODES)),
        )
        .limit(1)
    )
    if retryable is None:
        return "CNIC_CHANGE_NOTHING_TO_RETRY"
    newer = session.scalar(
        select(Job.id).where(Job.device_user_id == job.device_user_id, Job.id > job.id).limit(1)
    )
    return "CNIC_CHANGE_NEWER_CHANGE" if newer is not None else None


def retry(
    session: Session, job: Job, actor: str,
    *, request_id: str | None = None, ip_address: str | None = None,
) -> Job:
    """"Try again now": clear the wait and ask again for punches that may now work."""
    job = _locked(session, job)
    if _same_request(session, job, "CNIC_CHANGE_RETRIED", request_id):
        return job
    if job.status == "PAUSED":
        raise CnicChangeError("CNIC_CHANGE_PAUSED")
    if job.status == "COMPLETED_WITH_ATTENTION":
        refusal = _reopen_refusal(session, job)
        if refusal:
            raise CnicChangeError(refusal)
    elif job.status not in WORKABLE:
        raise CnicChangeError("CNIC_CHANGE_CANNOT_RETRY")
    now = utc_now()
    for item in session.scalars(
        select(Item)
        .where(
            Item.job_id == job.id,
            or_(
                and_(
                    Item.state == "NEEDS_REVIEW",
                    Item.result_code.in_(tuple(RETRYABLE_REVIEW_CODES)),
                ),
                and_(Item.state == "PENDING", Item.attempt_count > 0),
            ),
        )
        .with_for_update()
    ).all():
        if item.state == "NEEDS_REVIEW":
            item.result_code = None
        item.state = "PENDING"
        item.attempt_count = 0
        item.settled_at = None
        item.updated_at = now
    if job.status != "QUEUED":
        job.status = "RUNNING"
    job.finished_at = None
    job.wait_code = job.wait_message = job.wait_since = None
    job.attempt_count = 0
    job.next_attempt_at = job.updated_at = now
    _refresh_counters(session, job)
    _audit(session, job, "CNIC_CHANGE_RETRIED", actor, request_id=request_id, ip_address=ip_address)
    session.flush()
    # A shared "Oracle side not ready" is asked again now, not in a minute.
    _expire_capabilities()
    return job


# --------------------------------------------------------------------------
# Read models
# --------------------------------------------------------------------------


def _detail_text(job: Job, shared: dict | None) -> str:
    counts = _counts(job)
    total, done = counts["total"], counts["updated"] + counts["already"]
    progress = f"{done} of {_count(total)} corrected in Oracle."
    status = job.status
    if status == "AWAITING_DECISION":
        return "The CNIC was changed on the machine. Choose what to do with past attendance."
    if status == "QUEUED":
        if shared:
            return "Past attendance will be corrected when Oracle is ready."
        return "Past attendance will be corrected shortly."
    if status == "RUNNING":
        return progress
    if status == "WAITING_ORACLE":
        if job.wait_code in MANUAL_WAIT_CODES:
            return f"{progress} Press Try again now when the problem is fixed."
        return f"{progress} The dashboard will try again by itself."
    if status == "PAUSED":
        return f"Paused. {progress}" if job.frozen_at else "Paused before it started."
    if status == "COMPLETED":
        if not total:
            return "No past punches needed correcting."
        text = f"{_count(done)} corrected in Oracle."
        if counts["not_sent_yet"]:
            text += f" {_count(counts['not_sent_yet'])} not sent yet will go with the new CNIC."
        return text
    if status == "COMPLETED_WITH_ATTENTION":
        return f"{progress} {_count(counts['attention'])} need{'s' if counts['attention'] == 1 else ''} a look."
    if status == "KEPT":
        return "Past attendance stays under the old CNIC."
    return "A newer CNIC change for this person took over."


def _progress_percent(job: Job) -> int:
    if job.status in {"COMPLETED", "COMPLETED_WITH_ATTENTION"}:
        return 100
    total = int(job.total_items or 0)
    if total <= 0:
        return 0
    return max(0, min(100, (total - int(job.remaining or 0)) * 100 // total))


def serialize(job: Job, session: Session | None = None, *, can_reopen: bool | None = None) -> dict:
    """The job JSON of the contract (docs/cnic-change.md, "Job JSON")."""
    from zk_add.device_names import device_code

    session = session or object_session(job)
    connector = session.get(Connector, job.connector_id) if session is not None else None
    user = session.get(DeviceUser, job.device_user_id) if session is not None else None
    status = job.status
    shared = None
    if status in {"QUEUED", "RUNNING"}:
        oracle = oracle_status()
        if oracle["ready"] is False:
            shared = oracle
    waiting = None
    if status == "WAITING_ORACLE":
        waiting = {
            "code": job.wait_code,
            "text": job.wait_message or WAIT_TEXT.get(job.wait_code or "", "Oracle could not be asked."),
            "since": _iso(job.wait_since),
            "next_try_at": _iso(job.next_attempt_at),
        }
    elif shared:
        waiting = {
            "code": shared["code"],
            "text": shared["text"],
            "since": shared["since"],
            "next_try_at": shared["next_check_at"],
        }
    if can_reopen is None:
        can_reopen = (
            status == "COMPLETED_WITH_ATTENTION"
            and session is not None
            and _reopen_refusal(session, job) is None
        )
    return {
        "job_id": job.job_id,
        "connector_id": connector.connector_id if connector is not None else None,
        "device_name": device_code(connector) if connector is not None else None,
        "terminal_serial": job.terminal_serial,
        "user": {
            "user_key": user.user_key if user is not None else None,
            "user_id": job.user_id,
            "display_name": (user.display_name if user is not None else None) or job.display_name,
        },
        "old_cnic_masked": masked(job.old_cnic_last4),
        "new_cnic_masked": masked(job.new_cnic_last4),
        "source": job.source,
        "status": status,
        "status_text": STATUS_TEXT["WAITING_ORACLE"] if shared else STATUS_TEXT.get(status, status),
        "detail_text": _detail_text(job, shared),
        "decision": job.decision,
        "decided_by": job.decided_by,
        "decided_at": _iso(job.decided_at),
        "from_date": job.from_date.isoformat() if job.from_date else None,
        "counts": _counts(job),
        "progress_percent": _progress_percent(job),
        "oracle": {
            "new_cnic_in_hr": job.new_cnic_in_hr,
            "old_cnic_in_hr": job.old_cnic_in_hr,
            "old_employee_days": int(job.old_employee_days or 0),
        },
        "waiting": waiting,
        "created_at": _iso(job.created_at),
        "created_by": job.created_by,
        "started_at": _iso(job.started_at),
        "finished_at": _iso(job.finished_at),
        "updated_at": _iso(job.updated_at),
        "can": {
            "decide": status == "AWAITING_DECISION",
            "pause": status in WORKABLE,
            "resume": status == "PAUSED",
            # Asking again helps while Oracle is not ready, not while the feature is off.
            "retry": (
                status == "WAITING_ORACLE"
                or bool(shared and shared["enabled"])
                or bool(can_reopen)
            ),
        },
    }


def serialize_item(item: Item, punch: str | None = None) -> dict:
    """The attention item JSON of the contract."""
    if item.state == "NEEDS_REVIEW":
        text = REVIEW_TEXT.get(item.result_code or "", REVIEW_TEXT_DEFAULT)
        code = item.result_code
    else:
        text = ITEM_TEXT.get(item.state, REVIEW_TEXT_DEFAULT)
        code = None
    return {
        "event_time": _iso(item.device_event_time),
        "punch": punch,
        "state": item.state,
        "code": code,
        "text": text,
    }


def _connector_pk(session: Session, connector_id: str | None) -> int | None:
    if not connector_id:
        return None
    return session.scalar(select(Connector.id).where(Connector.connector_id == str(connector_id)))


def _state_filter(state: str):
    if state == "active":
        return Job.status.in_(UNFINISHED)
    if state == "awaiting":
        return Job.status == "AWAITING_DECISION"
    if state == "attention":
        return and_(Job.needs_review > 0, Job.status.not_in(("SUPERSEDED", "KEPT")))
    return None


def _preload(session: Session, jobs: list[Job]) -> set[int]:
    """Load the jobs' devices and users in two queries; return jobs that may be reopened."""
    if not jobs:
        return set()
    session.scalars(select(Connector).where(Connector.id.in_({job.connector_id for job in jobs}))).all()
    session.scalars(select(DeviceUser).where(DeviceUser.id.in_({job.device_user_id for job in jobs}))).all()
    return {
        job.id
        for job in jobs
        if job.status == "COMPLETED_WITH_ATTENTION" and _reopen_refusal(session, job) is None
    }


def list_jobs(
    session: Session,
    *,
    connector_id: str | None = None,
    state: str = "all",
    limit: int = 50,
    cursor: str | None = None,
) -> dict:
    """Changes, newest first. ``state`` is all, active, awaiting or attention."""
    limit = max(1, min(int(limit or 50), 200))
    statement = select(Job).order_by(Job.id.desc()).limit(limit + 1)
    if connector_id:
        connector_pk = _connector_pk(session, connector_id)
        if connector_pk is None:
            return {"items": [], "next_cursor": None}
        statement = statement.where(Job.connector_id == connector_pk)
    condition = _state_filter(state)
    if condition is not None:
        statement = statement.where(condition)
    if cursor:
        try:
            statement = statement.where(Job.id < int(cursor))
        except (TypeError, ValueError) as exc:
            raise CnicChangeError("CNIC_CHANGE_NOT_FOUND", "This page of changes is not available.") from exc
    rows = list(session.scalars(statement).all())
    page = rows[:limit]
    reopen = _preload(session, page)
    return {
        "items": [serialize(job, session, can_reopen=job.id in reopen) for job in page],
        "next_cursor": str(page[-1].id) if len(rows) > limit else None,
    }


def summary(session: Session, *, connector_id: str | None = None) -> dict:
    """How many changes are unfinished, waiting for a decision or need a look."""
    scope = []
    if connector_id:
        connector_pk = _connector_pk(session, connector_id)
        scope.append(Job.connector_id == (connector_pk if connector_pk is not None else -1))
    counts = {}
    for name in ("active", "awaiting", "attention"):
        counts[name] = int(
            session.scalar(select(func.count(Job.id)).where(_state_filter(name), *scope)) or 0
        )
    counts["total"] = int(session.scalar(select(func.count(Job.id)).where(*scope)) or 0)
    oracle = oracle_status()
    return {"counts": counts, "oracle": oracle, "oracle_ready": oracle["ready"] is True}


def job_detail(
    session: Session, job: Job, *, cursor: str | None = None, limit: int = 100
) -> dict:
    """The job and its punches that need a look, oldest first."""
    limit = max(1, min(int(limit or 100), 500))
    statement = (
        select(Item, AttendanceEvent.punch)
        .outerjoin(AttendanceEvent, AttendanceEvent.id == Item.attendance_event_id)
        .where(Item.job_id == job.id, Item.state == "NEEDS_REVIEW")
        .order_by(Item.id)
        .limit(limit + 1)
    )
    if cursor:
        try:
            statement = statement.where(Item.id > int(cursor))
        except (TypeError, ValueError) as exc:
            raise CnicChangeError("CNIC_CHANGE_NOT_FOUND", "This page of punches is not available.") from exc
    rows = session.execute(statement).all()
    page = rows[:limit]
    return {
        "job": serialize(job, session),
        "items": [serialize_item(item, punch) for item, punch in page],
        "next_cursor": str(page[-1][0].id) if len(rows) > limit else None,
    }


# --------------------------------------------------------------------------
# The edit dialog preview, and "Past CNICs…"
# --------------------------------------------------------------------------


def _user_terminal(session: Session, user: DeviceUser) -> ZKTDevice:
    zkt = session.get(ZKTDevice, user.zkt_device_id)
    if zkt is None:
        raise CnicChangeError("CNIC_CHANGE_USER_NOT_ACTIVE")
    return zkt


def user_preview(session: Session, user: DeviceUser, new_cnic: str) -> dict:
    """What changing this user's CNIC would cover, from the dashboard's own records.

    The Oracle answers (new_cnic_in_hr, old_cnic_in_hr) are None here; the API
    fills them with preview_oracle, outside the database transaction.
    """
    from zk_add.device_names import device_code

    if normalize_cnic(new_cnic) is None:
        raise CnicChangeError("CNIC_INVALID")
    answer = {
        "total": 0, "in_oracle": 0, "first_at": None, "last_at": None,
        "new_cnic_in_hr": None, "old_cnic_in_hr": None, "other_devices": [],
        "oracle_ready": oracle_status()["ready"] is True,
    }
    current = user.cnic_lookup_hash
    if user.lifecycle_state != "ACTIVE" or not current or current == cnic_lookup(new_cnic):
        return answer  # Nothing to correct: no CNIC yet, or the same CNIC.
    zkt = _user_terminal(session, user)
    punches = and_(
        AttendanceEvent.cnic_lookup_hash == current,
        _terminal_punches(user.user_id, zkt.serial, zkt.id),
    )
    total, first_at, last_at = session.execute(
        select(
            func.count(AttendanceEvent.id),
            func.min(AttendanceEvent.device_event_time),
            func.max(AttendanceEvent.device_event_time),
        ).where(punches)
    ).one()
    answer["total"] = int(total or 0)
    answer["first_at"], answer["last_at"] = _iso(first_at), _iso(last_at)
    if total:
        answer["in_oracle"] = int(
            session.scalar(
                select(func.count(AttendanceEvent.id)).where(
                    punches, AttendanceEvent.ords_status.in_(tuple(ORDS_ACKNOWLEDGED_STATUSES))
                )
            )
            or 0
        )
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


def unfinished_job(session: Session, user: DeviceUser) -> Job | None:
    """The user's change that has not finished yet, if there is one."""
    return session.scalar(
        select(Job)
        .where(Job.device_user_id == user.id, Job.status.in_(UNFINISHED))
        .order_by(Job.id.desc())
        .limit(1)
    )


def _sign_group(user_key: str, cnic_hash: str, expires: int) -> str:
    if not settings.pii_lookup_key:
        raise CnicChangeError("CNIC_CHANGE_SIGNING_UNAVAILABLE")
    material = json.dumps(
        ["cnic-change-group-v1", user_key, cnic_hash, expires], separators=(",", ":")
    )
    return hmac.new(settings.pii_lookup_key.encode(), material.encode(), hashlib.sha256).hexdigest()


def _past_groups(session: Session, user: DeviceUser) -> list[dict]:
    zkt = _user_terminal(session, user)
    conditions = [
        _terminal_punches(user.user_id, zkt.serial, zkt.id),
        AttendanceEvent.cnic_lookup_hash.is_not(None),
        AttendanceEvent.cnic_encrypted.is_not(None),
    ]
    if user.cnic_lookup_hash:
        conditions.append(AttendanceEvent.cnic_lookup_hash != user.cnic_lookup_hash)
    rows = session.execute(
        select(
            AttendanceEvent.cnic_lookup_hash,
            func.count(AttendanceEvent.id),
            func.min(AttendanceEvent.device_event_time),
            func.max(AttendanceEvent.device_event_time),
            func.max(AttendanceEvent.cnic_last4),
            func.max(AttendanceEvent.display_name),
            func.max(AttendanceEvent.id),
        )
        .where(*conditions)
        .group_by(AttendanceEvent.cnic_lookup_hash)
    ).all()
    groups = [
        {
            "hash": cnic_hash, "total": int(total), "first_at": first_at, "last_at": last_at,
            "last4": last4, "display_name": name, "sample_event_id": sample,
        }
        for cnic_hash, total, first_at, last_at, last4, name, sample in rows
    ]
    return sorted(groups, key=lambda group: ensure_utc(group["last_at"]), reverse=True)


def past_cnics(session: Session, user: DeviceUser, *, now: datetime | None = None) -> list[dict]:
    """Older CNICs still on this user's punches, each with a signed group_token.

    The token binds the terminal user, that CNIC and an expiry. It carries no
    CNIC and no lookup hash.
    """
    expires = int(ensure_utc(now or utc_now()).timestamp()) + GROUP_TOKEN_SECONDS
    return [
        {
            "cnic_masked": masked(group["last4"]),
            "total": group["total"],
            "first_at": _iso(group["first_at"]),
            "last_at": _iso(group["last_at"]),
            "display_name": group["display_name"],
            "group_token": f"{expires}.{_sign_group(user.user_key, group['hash'], expires)}",
        }
        for group in _past_groups(session, user)
    ]


def start_manual(
    session: Session,
    user: DeviceUser,
    group_token: str,
    from_date: date | None,
    actor: str,
    *,
    idempotency_key: str | None = None,
    now: datetime | None = None,
) -> Job:
    """Start a MANUAL change: move an older CNIC's punches to the user's CNIC of today."""
    now = ensure_utc(now or utc_now())
    if idempotency_key:
        replay = session.scalar(select(Job).where(Job.idempotency_key == idempotency_key))
        if replay is not None:
            if replay.device_user_id != user.id:
                raise CnicChangeError("IDEMPOTENCY_KEY_REUSED")
            return replay
    if user.lifecycle_state != "ACTIVE":
        raise CnicChangeError("CNIC_CHANGE_USER_NOT_ACTIVE")
    if not (user.cnic_encrypted and user.cnic_lookup_hash and user.cnic_last4):
        raise CnicChangeError("CNIC_CHANGE_NO_CNIC")
    expires_text, _, signature = str(group_token or "").partition(".")
    if not expires_text.isdigit() or not re.fullmatch(r"[0-9a-f]{64}", signature):
        raise CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    expires = int(expires_text)
    if from_date is not None and from_date > now.astimezone(PKT).date():
        raise CnicChangeError("CNIC_CHANGE_INVALID_DATE")
    group = next(
        (
            candidate
            for candidate in _past_groups(session, user)
            if hmac.compare_digest(_sign_group(user.user_key, candidate["hash"], expires), signature)
        ),
        None,
    )
    if group is None:
        raise CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    if expires <= int(now.timestamp()):
        raise CnicChangeError("CNIC_CHANGE_TOKEN_EXPIRED")
    sample = session.get(AttendanceEvent, group["sample_event_id"])
    try:
        old_cnic = normalize_cnic(decrypt_cnic(sample.cnic_encrypted)) if sample is not None else None
        old_encrypted = encrypt_cnic(old_cnic)
    except Exception:
        old_cnic = old_encrypted = None
    if not old_cnic or not old_encrypted or cnic_lookup(old_cnic) != group["hash"]:
        raise CnicChangeError("CNIC_CHANGE_TOKEN_INVALID")
    session.flush()
    job = record_change(
        session,
        user=user,
        old_cnic_encrypted=old_encrypted,
        old_cnic_lookup_hash=group["hash"],
        old_cnic_last4=old_cnic[-4:],
        source="MANUAL",
        actor=actor,
        decision="UPDATE",
        idempotency_key=idempotency_key,
    )
    if job is None:
        raise CnicChangeError("CNIC_CHANGE_NOT_RECORDED")
    if from_date is not None and job.status == "QUEUED" and job.frozen_at is None:
        job.from_date = from_date
    session.flush()
    return job
