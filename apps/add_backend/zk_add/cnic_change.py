"""CNIC change: correct past attendance in Oracle.

docs/cnic-change.md is the design contract, docs/cnic-change-leftovers.md its
addition; this module is the dashboard side.

* Recording. ``record_change`` writes one ``add_cnic_change_jobs`` row whenever
  an ACTIVE terminal user's CNIC goes from one valid CNIC to a different valid
  CNIC. It is called from the user-update result and the user-snapshot
  transactions, so it never commits, never talks to Oracle and never raises:
  a failure is logged and audited and the user update still succeeds. A newer
  change takes over an unfinished older one (``SUPERSEDED``). It also finishes
  what the older one had not moved, but only when the operator had decided
  that older change (UPDATE), had not paused it, the two follow on from each
  other and both are changes of the same terminal user ID on the same
  terminal. A change nobody decided on is never moved by a later one, and a
  change of another user ID is never carried on (a UID slot of the machine
  can be handed to another user ID; that is another person).
* Which punches. ``freeze`` selects the punches once, by the terminal user ID,
  the terminal serial and the CNIC lookup hashes, and writes one
  ``add_cnic_change_items`` row for each. It also selects the delivered
  punches of the same person that carry no CNIC, or the new one already
  ("check items"): only Oracle knows whether it holds the old CNIC for them.
  One it does not hold under the old CNIC is taken out again without a word.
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
* The person must still have the CNIC a change corrects to. Before a decision
  is taken and before every request, the terminal user is read again. When
  the person has left the machine, has another CNIC by now, or shares the
  CNIC with someone else on the machine, nothing is sent and the change is
  put on hold with the reason shown.
* Telling the browsers. The worker loop publishes the ``cnic_change`` event
  for every step, and also for a change recorded by a device message or a
  user update, once that transaction has committed (``recorded_events``). The
  API publishes its own actions itself (zk_add/cnic_change_api.py).
* Oracle not ready. When the feature is switched off, the Oracle side is not
  installed (404), the sign-in is refused (401/403) or the capability check
  fails, no job is touched. ``oracle_status`` gives the one shared reason, and
  Oracle is asked again after ``cnic_change_capability_seconds``.
* What is left. When a decided change has finished, ``LeftOverCheck`` asks
  Oracle how many punches it still has under the old CNIC, so that the card
  says so. It only asks while no change is due, and nothing waits for it.

The Oracle password is never logged, audited or returned. Full CNICs are
never logged or audited: logs carry job IDs and counts, audit rows carry
masked CNICs. The answers an operator reads on a screen show CNICs in full
(the owner's rule: the dashboard hides no CNIC from a signed-in operator).
"""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass, field
from datetime import date, datetime, time as day_time, timedelta, timezone
import logging
import re
import threading
import time
from typing import Any
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import httpx
from sqlalchemy import (
    DateTime, String, and_, case, false, func, literal, literal_column, not_, null, or_, select,
    update,
)
from sqlalchemy import event as sa_event
from sqlalchemy.exc import DBAPIError, InterfaceError, OperationalError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.orm import Session, object_session

from zk_add.audit import append_audit
from zk_add.crypto import (
    cnic_lookup,
    decrypt_cnic,
    decrypt_json,
    encrypt_cnic,
    format_cnic,
    mask_cnic,
    normalize_cnic,
)
from zk_add.db import database_busy, session_scope
from zk_add.models import (
    SENT_CNIC_HASH_SQL,
    AttendanceEvent,
    AttendanceForceReleaseDecision,
    AuditChainHead,
    AuditEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    Connector,
    DeviceCommand,
    DeviceUser,
    OrdsOutbox,
    ZKTDevice,
    ZktOracleIntent,
)
from zk_add.ords_states import (
    ORDS_ACKNOWLEDGED_STATUSES,
    ORDS_FIRMWARE_UNVERIFIED_STATUSES,
    ORDS_MEMBERSHIP_REVERIFY_STATUSES,
)
from zk_add.settings import settings
from zk_add.terminal_change import readable_serial
from zk_add.time_utils import ensure_utc, utc_now


logger = logging.getLogger(__name__)

CONTRACT_VERSION = "1"
SOURCES = ("OPERATOR_EDIT", "TERMINAL", "MANUAL")
DECISIONS = ("UPDATE", "KEEP", "PENDING")
# The same list as models.CNIC_CHANGE_UNFINISHED (one unfinished change per user).
UNFINISHED = ("AWAITING_DECISION", "QUEUED", "RUNNING", "WAITING_ORACLE", "PAUSED")
# States the worker picks up.
WORKABLE = ("QUEUED", "RUNNING", "WAITING_ORACLE")
FINISHED = ("COMPLETED", "COMPLETED_WITH_ATTENTION")
ORACLE_STATES = frozenset({"UPDATED", "ALREADY", "NOT_IN_ORACLE", "REVIEW"})
# A job waiting with one of these codes is not tried again by itself; the
# operator presses "Try again now".
MANUAL_WAIT_CODES = frozenset({"ORACLE_REJECTED", "CNIC_UNREADABLE"})
# Kept in ``wait_code`` of a SUPERSEDED change: the operator had decided to
# correct it, and the change that replaced it does not finish it. Such a
# change is listed under "needs a look" while it has punches left.
LEFT_BEHIND = "LEFT_BEHIND"
# The change is on hold because of the person on the machine, not because of
# Oracle. The dashboard looks again by itself.
HOLD_CODES = frozenset(
    {
        "CNIC_CHANGED_AGAIN", "CNIC_CHANGE_USER_NOT_ACTIVE", "CNIC_CHANGE_DUPLICATE_CNIC",
        "DIFFERENT_PERSON",
    }
)
# Punches that need a look and may be asked again with "Try again now".
RETRYABLE_REVIEW_CODES = frozenset({
    "OTHER_CNIC", "STILL_BEING_SENT", "LOCAL_UPDATE_FAILED", "ORACLE_FAILED",
    "NOT_FOUND_IN_ORACLE",
})
# A punch in one of these states was given the job's new CNIC.
MOVED_STATES = ("ORACLE_UPDATED", "ORACLE_ALREADY", "LOCAL_UPDATED")
# Outbox states in which the punch is on its way to Oracle.
SENDING_STATUSES = frozenset({"PENDING", "FAILED_RETRYABLE", "RETRYING", "IN_FLIGHT"})
# Delivery states in which the dashboard counts the punch as arrived in Oracle.
DELIVERED_STATUSES = (
    ORDS_ACKNOWLEDGED_STATUSES
    | ORDS_FIRMWARE_UNVERIFIED_STATUSES
    | ORDS_MEMBERSHIP_REVERIFY_STATUSES
)
# Notes kept on a punch that is still pending (in its result_code, joined
# with "+"): Oracle already moved it; the dashboard counts it as delivered
# although Oracle did not have it; it is asked on its own, after requests
# with it failed FAILED_1 and FAILED_2 times; "TRY_<n>" is the next CNIC to
# name as the old one; it has no serial and is asked under the serial
# "unknown" (a direct release sends such a punch so).
MARK_UPDATED = "UPDATED_IN_ORACLE"
MARK_DELIVERED = "DELIVERED"
MARK_ALONE = "ASK_ALONE"
MARK_FAILED = ("FAILED_1", "FAILED_2")
MARK_TRY = "TRY_"
MARK_NO_SERIAL = "UNKNOWN"
# The first note of a check item, for as long as it is pending: a punch the
# dashboard has without a CNIC, or with the new one already. Whether Oracle
# holds the old CNIC for it, only Oracle can say. It is never counted, listed
# or shown while it is pending, and never becomes a punch that needs a look.
MARK_CHECK = "CHECK"
# A check item without a CNIC whose request was sent and not answered yet.
MARK_ASKED = "ASKED"
# The serial a direct release sends for a punch that has none.
NO_SERIAL = "unknown"
# The first date a change may start from, and a clock margin between workers.
EARLIEST_FROM_DATE = date(2000, 1, 1)
CLOCK_MARGIN = timedelta(seconds=2)
MAX_CURSOR = 2_147_483_647
# How long a punch that is being sent is left alone before it is asked again
# (by how many times it was already left), and after how many times it is
# shown to the operator instead.
DEFER_DELAYS = (5, 10, 20, 40, 80, 160, 300)
DEFER_LIMIT = 12
# A check item whose punch is still being sent is asked again at the longest
# delay instead, until this long after the change started.
CHECK_SENDING_UNTIL = timedelta(hours=24)
# What Oracle still has under the old CNIC of a finished change: at most one
# request in this time, asked again every day for this long after it finished.
LEFT_CHECK_SECONDS = 2.0
LEFT_CHECK_AGAIN = timedelta(days=1)
LEFT_CHECK_UNTIL = timedelta(days=30)
# A change Oracle gave no such answer for is left alone this long.
LEFT_CHECK_LATER_SECONDS = 15 * 60.0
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
# A finished change while Oracle still has punches under its old CNIC.
LEFT_IN_ORACLE_TEXT = "Corrected, more left in Oracle"
# The same, when the change itself moved no punch.
NOTHING_CORRECTED_TEXT = "Nothing corrected yet, more left in Oracle"
WAIT_TEXT = {
    "ORDS_UNAVAILABLE": "Oracle is not answering.",
    "ORDS_BUSY": "Oracle is busy.",
    "ORDS_SERVER_ERROR": "Oracle reported a problem.",
    # No "in a few seconds" here: after two minutes of it the next try is
    # further away, and the job JSON says when it is (waiting.next_try_at).
    "ORACLE_HR_SYNC_RUNNING": "HR's attendance job is running in Oracle.",
    "ORACLE_ROWS_BUSY": "Oracle is saving other punches of these days right now.",
    "ORDS_MALFORMED_RESPONSE": "Oracle sent an answer the dashboard could not read.",
    "ORDS_AUTHENTICATION_FAILED": "Oracle did not accept the dashboard's sign-in.",
    "ORDS_NOT_CONFIGURED": "The dashboard has no Oracle address or sign-in for CNIC changes.",
    "ORACLE_SIDE_NOT_INSTALLED": "The Oracle side of CNIC change is not installed yet.",
    "ORACLE_SIDE_NOT_READY": "The Oracle side of CNIC change is not ready yet.",
    "ORACLE_REJECTED": "Oracle refused this request.",
    "CNIC_UNREADABLE": "The dashboard could not read the new CNIC saved for this change.",
    "CNIC_CHANGE_DISABLED": "Correcting past attendance is switched off.",
    "CNIC_CHANGED_AGAIN": (
        "This person's CNIC on the machine is no longer the one this change corrects to."
    ),
    "CNIC_CHANGE_USER_NOT_ACTIVE": "This person is no longer on the machine.",
    "CNIC_CHANGE_DUPLICATE_CNIC": (
        "This CNIC is also on another person on this machine. Fix that on the machine first."
    ),
    "DIFFERENT_PERSON": (
        "The last answer for these punches was that they belong to a different person."
    ),
    "DASHBOARD_ERROR": "The dashboard could not work on this change just now.",
}
ITEM_TEXT = {
    "PENDING": "Waiting to be corrected.",
    "ORACLE_UPDATED": "Corrected in Oracle.",
    "ORACLE_ALREADY": "Oracle already had the new CNIC.",
    "LOCAL_UPDATED": "Not sent to Oracle yet. It will be sent with the new CNIC.",
}
REVIEW_TEXT = {
    "OTHER_CNIC": "Oracle holds a different CNIC for this punch. Ask HR which CNIC is right.",
    "SOURCE_MISMATCH": (
        "Oracle has this punch under a different machine or user ID. Ask IT to look at it."
    ),
    "NOT_BIOMETRIC": (
        "Oracle has this punch as a phone app punch, so it was left alone. "
        "Ask HR only if the CNIC on it is wrong."
    ),
    "LOCAL_CNIC_CHANGED": (
        "This punch was given a different CNIC in the dashboard, so it was left alone. "
        "Nothing to do if that CNIC is right."
    ),
    "STILL_BEING_SENT": "This punch is still being sent to Oracle with the old CNIC. Try again later.",
    "LOCAL_UPDATE_FAILED": (
        "Oracle was corrected, but the dashboard could not save the new CNIC on this punch. "
        "Try again."
    ),
    "CNIC_UNREADABLE": (
        "The dashboard could not read the old CNIC saved on this punch. Ask IT to look at it."
    ),
    "PUNCH_MISSING": "The dashboard no longer has this punch. Ask IT to look at it.",
    "ORACLE_FAILED": "Oracle could not correct this punch. Try again later.",
    "NOT_FOUND_IN_ORACLE": (
        "The dashboard has this punch as delivered, but Oracle does not have it. "
        "It was left alone. Ask IT to look at it."
    ),
}
REVIEW_TEXT_DEFAULT = "This punch needs a look."
# CNIC_CHANGE_RUNNING, when waiting alone does not help or takes longer.
RUNNING_PAUSED_TEXT = "Another correction of this person is paused. Resume it first."
RUNNING_SENDING_TEXT = (
    "Another correction of this person is waiting for punches that are still being sent to Oracle. "
    "Wait until it has finished. This can take up to a day."
)
ERROR_TEXT = {
    "CNIC_CHANGE_NOT_FOUND": "This CNIC change was not found.",
    "CNIC_CHANGE_NOT_AWAITING_DECISION": "This change is not waiting for a decision.",
    "CNIC_CHANGE_INVALID_ACTION": "Choose to correct past attendance or to leave it as it is.",
    "CNIC_CHANGE_INVALID_DATE": "Choose a start date from the year 2000 up to today.",
    "CNIC_CHANGE_INVALID_CURSOR": "This page is not available.",
    "CNIC_CHANGE_DEVICE_NOT_FOUND": "This device was not found.",
    "BACKUP_READ_ONLY": "This is a backup device. Make this change on its main device.",
    "CNIC_CHANGE_DECIDE_FIRST": (
        "A CNIC change for this person is waiting for your decision. Decide that one first."
    ),
    "CNIC_CHANGED_AGAIN": WAIT_TEXT["CNIC_CHANGED_AGAIN"],
    "CNIC_CHANGE_DUPLICATE_CNIC": WAIT_TEXT["CNIC_CHANGE_DUPLICATE_CNIC"],
    "CNIC_CHANGE_CANNOT_PAUSE": "This change is not running, so it cannot be paused.",
    "CNIC_CHANGE_CANNOT_RESUME": "This change is not paused.",
    "CNIC_CHANGE_CANNOT_RETRY": "This change cannot be tried again.",
    "CNIC_CHANGE_PAUSED": "This change is paused. Resume it first.",
    "CNIC_CHANGE_NOTHING_TO_RETRY": "Nothing in this change can be tried again.",
    "CNIC_CHANGE_NEWER_CHANGE": "This person's CNIC was changed again later. Use the newer change.",
    "CNIC_CHANGE_USER_NOT_ACTIVE": WAIT_TEXT["CNIC_CHANGE_USER_NOT_ACTIVE"],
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
    "CNIC_CHANGE_RUNNING": (
        "Another correction of this person is still running. Wait until it has finished."
    ),
    "CNIC_CHANGE_CONFIRM_REQUIRED": (
        "Check that these punches belong to this same person, and confirm it first."
    ),
    # Why the punches of an older CNIC cannot be given to this person at all.
    "OLD_CNIC_IN_HR": (
        "HR has an employee with this older CNIC, so these punches may be that employee's. "
        "Ask HR whose CNIC it is."
    ),
    "OLD_CNIC_IN_USE": (
        "Someone with another name has this older CNIC on a machine today, "
        "so these punches may be that person's."
    ),
    "DIFFERENT_PERSON": (
        "The last answer for these punches was that they belong to a different person, "
        "so they stay as they are."
    ),
    "ORACLE_NOT_ASKED": (
        "Oracle could not be asked whether HR has an employee with this older CNIC. "
        "Try again in a few minutes."
    ),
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
    """A masked CNIC from its saved last four digits, as crypto.mask_cnic writes it.

    For audit rows, and for a screen only when the saved CNIC cannot be read.
    """
    if not last4 or len(last4) != 4 or not last4.isdigit():
        return None
    return mask_cnic("0" * 9 + last4)


def shown_cnic(
    encrypted: str | None, last4: str | None, lookup_hash: str | None = None,
) -> str | None:
    """The CNIC as an operator reads it, in full: 90000-1234567-1.

    Read from the saved ciphertext. Only when that cannot be read (or is not
    the CNIC its lookup hash names) does the answer fall back to the old mask
    of the last four digits, so one damaged row never fails a whole list.
    """
    cnic = _readable(encrypted)
    if cnic and (lookup_hash is None or cnic_lookup(cnic) == lookup_hash):
        return format_cnic(cnic)
    return masked(last4)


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
    from_date: date | None = None,
    punch_sources: list[dict] | None = None,
) -> Job | None:
    """Record that ``user`` now has a different CNIC than the one given as old.

    ``punch_sources`` names the machine and user ID of the punches when the
    change is about another machine's punches instead of the user's own.

    Returns the job, or None when this is not a change to record (the user is
    not ACTIVE, either CNIC is missing, or both are the same). Safe inside the
    command-result and snapshot transactions: no commit, no network, and it
    never raises. A failure is logged and audited, None is returned, and the
    worker loop records the change again a little later (``record_missed``).
    """
    job, _failed = _try_record(
        session, user=user,
        old=(old_cnic_encrypted, old_cnic_lookup_hash, old_cnic_last4),
        source=source, actor=actor, decision=decision, command_id=command_id,
        idempotency_key=idempotency_key, from_date=from_date, punch_sources=punch_sources,
    )
    return job


def _try_record(
    session: Session,
    *,
    user: DeviceUser,
    old: tuple[str | None, str | None, str | None],
    source: str,
    actor: str,
    decision: str,
    command_id: int | None = None,
    idempotency_key: str | None = None,
    from_date: date | None = None,
    punch_sources: list[dict] | None = None,
    again: bool = True,
) -> tuple[Job | None, bool]:
    """record_change, also saying whether recording failed (True) or was not needed.

    ``again`` is True on the first try: a failure is then audited and kept for
    the worker loop, which tries later with ``again`` False.
    """
    old_encrypted, old_hash, old_last4 = old
    if source not in SOURCES or decision not in DECISIONS:
        # A mistake in the calling code: trying it again later would not help.
        logger.error("CNIC change with an unknown source or decision was not recorded")
        return None, False
    try:
        if (
            user is None
            or user.id is None
            or user.lifecycle_state != "ACTIVE"
            or not (old_encrypted and old_hash and old_last4)
            or not (user.cnic_encrypted and user.cnic_lookup_hash and user.cnic_last4)
            or old_hash == user.cnic_lookup_hash
        ):
            return None, False
    except Exception:  # A detached or half-built user is never a reason to fail.
        return None, False
    actor = (actor or "system")[:120]
    later = {
        "user_pk": user.id, "user_id": user.user_id, "new_hash": user.cnic_lookup_hash,
        "old": (old_encrypted, old_hash, old_last4), "source": source, "actor": actor,
        "decision": decision, "command_id": command_id, "from_date": from_date,
        "tries": 0, "not_before": 0.0,
    }
    busy_in = session.info.get(_BUSY_IN)
    if (
        again
        and source != "MANUAL"
        and busy_in is not None
        and busy_in is session.get_transaction()
    ):
        # Another change of this same transaction (a user list with several
        # changes) just found the database busy. Waiting for the same lock
        # once more per change would only hold the list up: this one goes
        # straight to the worker loop, which records it after the commit.
        logger.warning(
            "CNIC change will be recorded after this update (the database is busy) "
            "user=%s source=%s", getattr(user, "user_key", None), source,
        )
        _record_again_after_commit(session, later)
        return None, True
    # Send what the surrounding update already changed to the database first.
    # It would be sent at its commit anyway; doing it here keeps an error in
    # that update (not in this recording) from being hidden below.
    session.flush()
    try:
        # A savepoint: a failure in here cannot undo the user update around it.
        with session.begin_nested():
            job = _record(
                session, user=user, old=(old_encrypted, old_hash, old_last4), source=source,
                actor=actor, decision=decision, command_id=command_id,
                idempotency_key=idempotency_key, from_date=from_date, punch_sources=punch_sources,
            )
    except Exception as exc:
        logger.error(
            "CNIC change could not be recorded user=%s source=%s error=%s",
            getattr(user, "user_key", None), source, type(exc).__name__,
        )
        if again and not database_busy(exc):
            # Audited once, on the first try. In a savepoint of its own: when
            # this audit row fails too (the audit chain is busy), the update
            # around it must still be whole. After a busy database it is not
            # even tried: it would wait for the same lock a second time.
            try:
                with session.begin_nested():
                    append_audit(
                        session,
                        actor=actor,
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
        if again and source != "MANUAL":  # The operator starts a manual change again.
            if database_busy(exc):
                # Remembered for this transaction only (the next one is another object).
                session.info[_BUSY_IN] = session.get_transaction()
            _record_again_after_commit(session, later)
        return None, True
    if job is not None:
        _announce_after_commit(session, job)
    return job, False


# Changes recorded inside another transaction (a user list from the device, the
# result of a user update) are told to the browser by the worker loop, once
# that transaction has committed. Nothing extra is sent from the device
# message path itself.
_RECORDED: deque[dict] = deque(maxlen=1000)
# Changes that could not be recorded (the database was busy): the worker loop
# records them again. Kept in memory only; a user update is also found again
# from its saved request (record_missed_commands).
_UNRECORDED: deque[dict] = deque(maxlen=1000)
_UNRECORDED_TRIES = 12
# Session.info key: the transaction in which a recording found the database busy.
_BUSY_IN = "cnic_change_busy_in"
# How often the worker loop looks at recent user updates for a lost recording.
MISSED_COMMANDS_SECONDS = 60.0
# User updates already looked at by record_missed_commands: every one up to
# the floor (a database ID), and those above it listed one by one.
_COMMANDS_FLOOR = [0]
_COMMANDS_SEEN: set[int] = set()


def forget_kept() -> None:
    """Forget everything this module keeps in memory between steps."""
    _RECORDED.clear()
    _UNRECORDED.clear()
    _COMMANDS_SEEN.clear()
    _COMMANDS_FLOOR[0] = 0


def _after_commit(session: Session, keep) -> None:
    """Run ``keep`` once, when (and only when) the surrounding transaction commits.

    A savepoint that is released or rolled back inside that transaction
    (another change recorded in the same user list, for one) raises the same
    two events. It is neither the commit nor the end of the transaction, so
    it is passed over.
    """
    waiting = [keep]

    def _commit(_session) -> None:
        if not _session.in_nested_transaction() and waiting:
            waiting.pop()()

    def _rollback(_session) -> None:
        if not _session.in_nested_transaction():
            waiting.clear()

    sa_event.listen(session, "after_commit", _commit)
    sa_event.listen(session, "after_rollback", _rollback)


def _announce_after_commit(session: Session, job: Job) -> None:
    """Keep the job's browser event for the worker loop, from the moment this commits.

    A transaction that is rolled back announces nothing, also not at a later
    commit of the same session.
    """
    try:
        event = _event(session, job)
        _after_commit(session, lambda: _RECORDED.append(event))
    except Exception as exc:  # Telling the browser never fails the update around it.
        logger.warning("CNIC change event could not be kept error=%s", type(exc).__name__)


def _record_again_after_commit(session: Session, entry: dict) -> None:
    try:
        _after_commit(session, lambda: _UNRECORDED.append(entry))
    except Exception as exc:
        logger.warning("CNIC change could not be kept for later error=%s", type(exc).__name__)


def recorded_events() -> list[dict]:
    """Browser events of the changes recorded since the last call, each given once."""
    events: list[dict] = []
    while True:
        try:
            events.append(_RECORDED.popleft())
        except IndexError:
            return events


def record_missed() -> int:
    """Record the changes that could not be recorded when they happened.

    Called by the worker loop. Each is tried again with a growing wait (5 s
    doubling to 5 minutes) and dropped after _UNRECORDED_TRIES. A change is
    dropped at once when the person no longer has the CNIC it was for: that
    newer CNIC is a change of its own.
    """
    recorded: set[str] = set()
    for _ in range(len(_UNRECORDED)):
        try:
            entry = _UNRECORDED.popleft()
        except IndexError:
            break
        if entry["not_before"] > time.monotonic():
            _UNRECORDED.append(entry)
            continue
        job, failed = None, True
        try:
            with session_scope() as session:
                user = session.get(DeviceUser, entry["user_pk"])
                if (
                    user is None
                    or user.cnic_lookup_hash != entry["new_hash"]
                    # The row was given to another terminal user ID meanwhile:
                    # that is another person, whatever CNIC they have.
                    or user.user_id != entry.get("user_id", user.user_id)
                ):
                    continue
                job, failed = _try_record(
                    session, user=user, old=entry["old"], source=entry["source"],
                    actor=entry["actor"], decision=entry["decision"],
                    command_id=entry["command_id"], from_date=entry["from_date"], again=False,
                )
        except Exception as exc:
            job, failed = None, True
            logger.warning("CNIC change could not be recorded again error=%s", type(exc).__name__)
        if failed and entry["tries"] + 1 < _UNRECORDED_TRIES:
            entry["tries"] += 1
            entry["not_before"] = time.monotonic() + min(300, 5 * 2 ** entry["tries"])
            _UNRECORDED.append(entry)
        elif job is not None:
            recorded.add(job.job_id)
            logger.info("CNIC change recorded on a later try job=%s", job.job_id)
    return len(recorded)


def record_missed_commands(*, now: datetime | None = None) -> int:
    """Record the CNIC change of a user update whose recording was lost.

    A user update that replaced a CNIC saved the old CNIC and the operator's
    choice with its request. This looks at the updates that succeeded in the
    last day and have no change yet, and records it for those whose person
    still has the CNIC the update gave. It survives a restart, unlike
    ``record_missed``. Each update is looked at once; one that could not be
    looked at is looked at again on the next round.
    """
    now = now or utc_now()
    recorded = 0
    with session_scope() as session:
        commands = session.scalars(
            select(DeviceCommand)
            .where(
                DeviceCommand.id > _COMMANDS_FLOOR[0],
                DeviceCommand.command_type == "UPDATE_USER",
                DeviceCommand.status == "SUCCEEDED",
                DeviceCommand.completed_at >= now - timedelta(days=1),
                ~select(Job.id).where(Job.command_id == DeviceCommand.id).exists(),
            )
            .order_by(DeviceCommand.id)
            .limit(200)
        ).all()
        settled_so_far = True
        for command in commands:
            if command.id not in _COMMANDS_SEEN:
                try:
                    failed = _record_missed_command(session, command)
                except Exception as exc:
                    failed = True
                    logger.warning(
                        "CNIC change of a user update could not be looked at error=%s",
                        type(exc).__name__,
                    )
                if not failed:
                    _COMMANDS_SEEN.add(command.id)
                    recorded += session.scalar(
                        select(func.count(Job.id)).where(Job.command_id == command.id)
                    ) or 0
            # The floor moves up over every update that needs no second look.
            if settled_so_far and command.id in _COMMANDS_SEEN:
                _COMMANDS_FLOOR[0] = command.id
                _COMMANDS_SEEN.discard(command.id)
            else:
                settled_so_far = False
    return recorded


def _record_missed_command(session: Session, command: DeviceCommand) -> bool:
    """True when the change of this user update still has to be recorded later."""
    payload = decrypt_json(command.payload_encrypted)
    desired = decrypt_json(command.desired_state_encrypted)
    previous = normalize_cnic(desired.get("previous_cnic"))
    given = normalize_cnic(desired.get("cnic"))
    user_key = payload.get("user_key") or desired.get("user_key")
    if not previous or not given or previous == given or not user_key:
        return False
    user = session.scalar(select(DeviceUser).where(DeviceUser.user_key == user_key))
    if user is None or user.cnic_lookup_hash != cnic_lookup(given):
        return False  # The person has another CNIC by now.
    edited = payload.get("user_id")
    if edited is not None and str(edited) != user.user_id:
        return False  # The row holds another terminal user ID by now: another person.
    known = session.scalar(
        select(Job.id)
        .where(
            Job.device_user_id == user.id,
            Job.old_cnic_lookup_hash == cnic_lookup(previous),
            Job.new_cnic_lookup_hash == user.cnic_lookup_hash,
            Job.created_at >= command.created_at,
        )
        .limit(1)
    )
    if known is not None:
        return False  # This very change was recorded, by the terminal or an earlier request.
    choice = desired.get("past_attendance")
    _job, failed = _try_record(
        session, user=user, old=(encrypt_cnic(previous), cnic_lookup(previous), previous[-4:]),
        source="OPERATOR_EDIT", actor=command.actor,
        # No choice was sent with the edit: the operator is asked.
        decision=choice if choice in {"UPDATE", "KEEP"} else "PENDING",
        command_id=command.id, again=False,
    )
    return failed


def _continues(older: Job, old_hash: str, new_hash: str) -> bool:
    """True when a new change (old to new) also finishes what ``older`` had not moved.

    Only a change the operator decided to correct is carried on, and only when
    the two follow on from each other: the older one ends where the new one
    starts, or both end at the same CNIC. A change that still waits for a
    decision is never carried on: nobody said its punches belong to this
    person.
    """
    return older.decision == "UPDATE" and older.new_cnic_lookup_hash in {old_hash, new_hash}


def _same_terminal_user(older: Job, user_id: str, serial: str | None) -> bool:
    """True when ``older`` is a change of this terminal user ID on this terminal.

    The saved user row does not say that. A UID slot of the machine can be
    handed to another user ID, and a board can be moved to another machine:
    the same row then holds someone else, and a change found through it is
    another person's.
    """
    return older.user_id == user_id and older.terminal_serial == serial


def _carries_on(
    older: Job, *, user_id: str, serial: str | None, old_hash: str, new_hash: str, decision: str,
    punch_sources: list | None = None,
) -> bool:
    """True when a new change (old to new) of this terminal user also finishes ``older``."""
    if decision == "KEEP":
        return False  # A change that leaves past attendance as it is carries nothing on.
    if (older.punch_sources or []) != (punch_sources or []):
        # One of the two is about the punches of another machine. The operator
        # decided about those punches only: that decision moves no others.
        return False
    if not _same_terminal_user(older, user_id, serial):
        return False
    if not _continues(older, old_hash, new_hash):
        return False
    # A correction the operator paused is not finished behind their back; its
    # punches stay reachable under Past CNICs. Going back to the CNIC it moved
    # away from only undoes what it did, so that is still carried on.
    return older.status != "PAUSED" or older.old_cnic_lookup_hash == new_hash


def _took_over(newer: Job, older: Job) -> bool:
    """True when ``newer`` was recorded as also finishing ``older``.

    Read from what was saved, so it gives the same answer long after both
    were recorded: the two are changes of the same terminal user, they follow
    on from each other, the newer one does not leave past attendance as it
    is, and the newer one covers the CNIC the older one moved away from.
    """
    if newer.decision == "KEEP":
        return False
    if (older.punch_sources or []) != (newer.punch_sources or []):
        return False  # They are about the punches of different machines.
    if not _same_terminal_user(older, newer.user_id, newer.terminal_serial):
        return False
    if not _continues(older, newer.old_cnic_lookup_hash, newer.new_cnic_lookup_hash):
        return False
    return older.old_cnic_lookup_hash in {newer.new_cnic_lookup_hash, *_coverage(newer)}


def _taken_over(session: Session, job: Job) -> list[Job]:
    """Every older change ``job`` also finishes, directly or through one in between."""
    found: list[Job] = []
    seen = {job.id}
    waiting = [job]
    while waiting:
        newer = waiting.pop()
        for older in session.scalars(
            select(Job).where(Job.superseded_by_id == newer.id).order_by(Job.id)
        ).all():
            if older.id in seen or not _took_over(newer, older):
                continue
            seen.add(older.id)
            found.append(older)
            waiting.append(older)
    return found


def _note_left_behind(session: Session, jobs: list[Job]) -> None:
    """These replaced changes will not be finished by the change that replaced them.

    One the operator had decided to correct, and that has punches it did not
    correct, is marked. It is then counted and listed under "needs a look"
    for as long as that helps (``_left_behind_now``), and its card says what
    was left (``_superseded_text``).
    """
    for job in jobs:
        if job.status != "SUPERSEDED" or job.decision != "UPDATE":
            continue
        if job.frozen_at is not None:
            left = int(job.remaining or 0) > 0
        else:  # It never started: are there punches it would have corrected?
            left = bool(_from_hashes(job)) and session.scalar(
                select(AttendanceEvent.id).where(*job_punches(job)).limit(1)
            ) is not None
        if left:
            job.wait_code = LEFT_BEHIND
            job.wait_message = None


def _answered_since(
    session: Session, user: DeviceUser, old_hash: str, new_hash: str, command_id: int
) -> Job | None:
    """This very change, when the operator answered it after the edit was sent.

    The machine's user list can arrive before the result of the edit. The
    change then waits on its card, and the operator may answer it there
    (leave past attendance, or correct it from a start date) before the
    result lands. That answer stands: the result must not record the same
    change a second time with the choice of the edit dialog.
    """
    command = session.get(DeviceCommand, command_id)
    if command is None or command.created_at is None:
        return None
    return session.scalar(
        select(Job)
        .where(
            Job.device_user_id == user.id,
            Job.user_id == user.user_id,
            Job.old_cnic_lookup_hash == old_hash,
            Job.new_cnic_lookup_hash == new_hash,
            Job.decision != "PENDING",
            Job.created_at >= command.created_at,
        )
        .order_by(Job.id.desc())
        .limit(1)
    )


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
    from_date: date | None = None,
    punch_sources: list[dict] | None = None,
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
    for same in unfinished:
        if (
            same.device_user_id != user.id
            or same.user_id != user.user_id  # The row was given to another user ID.
            or same.old_cnic_lookup_hash != old_hash
            or same.new_cnic_lookup_hash != new_hash
            # The same two CNICs, but about the punches of another machine.
            or (same.punch_sources or None) != (punch_sources or None)
        ):
            continue
        if source == "TERMINAL":
            return same  # The machine shows a change that is already recorded.
        if same.status == "AWAITING_DECISION":
            # The terminal showed this very change first (the device sends
            # its fresh user list before the result of the edit). The
            # operator's choice decides it; it is still one change.
            return _adopt(
                session, same, source=source, actor=actor, decision=decision,
                command_id=command_id, idempotency_key=idempotency_key,
                from_date=from_date, now=now,
            )
        if same.decision == "UPDATE" and decision in {"UPDATE", "PENDING"}:
            return same  # This very correction is already under way.
    if source == "OPERATOR_EDIT" and command_id is not None:
        answered = _answered_since(session, user, old_hash, new_hash, command_id)
        # The operator answered this change on its card while the result of
        # the edit was still on its way. That answer stands. Only "a different
        # person" in the edit against "same person" on the card is recorded
        # as before: when the two disagree, nothing more is moved.
        if answered is not None and not (decision == "KEEP" and answered.decision == "UPDATE"):
            if answered.command_id is None:
                answered.command_id = command_id
                session.flush()
            return answered
    # What this change moves away from: its own old CNIC, and what an older
    # change it carries on had not finished (each with its own start date).
    covers: list = [old_hash]
    known = {old_hash, new_hash}
    carried_on: list[Job] = []
    for older in unfinished:
        if not _carries_on(
            older, user_id=user.user_id, serial=zkt.serial, old_hash=old_hash,
            new_hash=new_hash, decision=decision, punch_sources=punch_sources,
        ):
            continue
        carried_on.append(older)
        for value, since in _coverage(older).items():
            if value not in known:
                known.add(value)
                covers.append({"hash": value, "from_date": since.isoformat()} if since else value)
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
        from_hashes=covers,
        punch_sources=punch_sources or None,
        from_date=from_date if decision == "UPDATE" else None,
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
        if older not in carried_on:
            # Nothing finishes it now, nor what it had taken over itself.
            _note_left_behind(session, [older, *_taken_over(session, older)])
        _audit(
            session, older, "CNIC_CHANGE_SUPERSEDED", actor,
            extra={"superseded_by": job.job_id, "carried_on": older in carried_on},
        )
    _audit(
        session, job, "CNIC_CHANGE_RECORDED", actor,
        extra={
            "superseded": [older.job_id for older in unfinished],
            # The older changes whose unfinished punches this one also covers.
            "carries_on": [older.job_id for older in carried_on],
            # The other machine and user ID whose punches it is about, if it is.
            **({"punch_sources": punch_sources} if punch_sources else {}),
        },
        # A change started by hand: its key is found again by _same_request.
        request_id=idempotency_key,
    )
    session.flush()
    return job


def _partner_jobs(
    session: Session, connector: Connector, zkt: ZKTDevice, user: DeviceUser, *, lock: bool = True
) -> list[Job]:
    """The newest change of the same terminal user recorded from each partner board.

    ``lock`` False only reads (for a caller that does not hold the audit lock yet).
    """
    from zk_add.redundancy import partner_ids

    if not zkt.serial:
        return []
    partners = partner_ids(session, connector)
    if not partners:
        return []
    statement = (
        select(Job)
        .where(
            Job.connector_id.in_(partners),
            Job.user_id == user.user_id,
            Job.terminal_serial == zkt.serial,
            Job.device_user_id != user.id,
        )
        .order_by(Job.id.desc())
    )
    rows = session.scalars(statement.with_for_update() if lock else statement).all()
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
    from_date: date | None = None,
) -> Job:
    if source == "OPERATOR_EDIT":
        job.source = source
        job.created_by = actor
    if command_id is not None:
        job.command_id = command_id
    if idempotency_key and not job.idempotency_key:
        job.idempotency_key = idempotency_key
    if decision != "PENDING":
        _decide(
            session, job, decision, from_date if decision == "UPDATE" else None, actor, now,
            request_id=idempotency_key,
        )
    session.flush()
    return job


def _decide(
    session: Session, job: Job, action: str, from_date: date | None, actor: str, now: datetime,
    *, request_id: str | None = None, ip_address: str | None = None,
) -> None:
    # What this change would also have finished, read before the answer is saved.
    behind = _taken_over(session, job) if action != "UPDATE" else []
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
        # A different person: the earlier correction it had taken over stops here.
        _note_left_behind(session, behind)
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


def _same_request(
    session: Session, job: Job, action: str, request_id: str | None
) -> AuditEvent | None:
    """The audit row of this very request, when it was already carried out.

    The operator's idempotency key is saved as the request ID of the audit row
    the action wrote. The same key for the same change and action is a repeat
    (a double click, a retry after a lost answer): nothing is done again. The
    same key for anything else is refused. Called with the job row locked.
    """
    if not request_id:
        return None
    row = session.scalar(
        select(AuditEvent)
        .where(AuditEvent.request_id == request_id)
        .order_by(AuditEvent.id.desc())
        .limit(1)
    )
    if row is None:
        return None
    if row.target_type != "cnic_change" or row.target_id != job.job_id or row.action != action:
        raise CnicChangeError("IDEMPOTENCY_KEY_REUSED")
    return row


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


def _as_date(value: object) -> date | None:
    try:
        return date.fromisoformat(value) if isinstance(value, str) else None
    except ValueError:
        return None


def _coverage(job: Job) -> dict[str, date | None]:
    """Every CNIC (lookup hash) the job moves away from, with the first day it covers.

    None means every day. ``from_hashes`` holds the job's own old CNIC as a
    plain hash; its start date is the job's ``from_date``. A CNIC carried on
    from an older change is a plain hash (every day) or
    ``{"hash": ..., "from_date": "YYYY-MM-DD"}``: it keeps the date that older
    change was given. So a date chosen for one CNIC never widens or narrows
    another. An entry that cannot be read is left out: fewer punches, never
    more.
    """
    covered: dict[str, date | None] = {}
    for entry in job.from_hashes or []:
        if isinstance(entry, str):
            value = entry
            since = job.from_date if entry == job.old_cnic_lookup_hash else None
        elif isinstance(entry, dict):
            value, since = entry.get("hash"), _as_date(entry.get("from_date"))
            if since is None:
                continue
        else:
            continue
        if (
            isinstance(value, str)
            and value
            and value != job.new_cnic_lookup_hash
            and value not in covered
        ):
            covered[value] = since
    return covered


def _from_hashes(job: Job) -> list[str]:
    return list(_coverage(job))


def _terminal_punches(user_id: str, serial: str | None, zkt_device_id: int):
    """The punches of one terminal user: by terminal serial, not by board.

    A replaced ESP or a backup board of the same terminal wrote the same
    serial, so its punches are included. Punches saved without a serial
    belong to the board that captured them, but not those it got before it
    came to the machine it is on: there the user ID was somebody else's
    (the rule of ``terminal_change.made_here``). A machine whose serial could
    not be read ("unknown") has none: another such machine is not this one.
    """
    event = AttendanceEvent
    unnamed = event.device_serial.is_(None)
    if readable_serial(serial) is None:
        unnamed = or_(unnamed, event.device_serial == serial) if serial else unnamed
        serial = None
    on_another_machine = (
        select(ZKTDevice.id)
        .where(
            ZKTDevice.id == event.zkt_device_id,
            ZKTDevice.identity_snapshot_serial.is_not(None),
            event.captured_at < ZKTDevice.terminal_changed_at,
        )
        .correlate(event)
        .exists()
    )
    own = and_(unnamed, event.zkt_device_id == zkt_device_id, not_(on_another_machine))
    return and_(event.user_id == user_id, or_(event.device_serial == serial, own) if serial else own)


def sources_of(job: Job) -> list[tuple[str | None, str]]:
    """The (terminal serial, terminal user ID) pairs whose punches the job is about.

    Its own pair, or, for a correction of another machine's punches, exactly
    the pairs of ``punch_sources`` and not its own. A pair that cannot be read,
    or whose serial names no machine, is left out: fewer punches, never more.
    """
    if not job.punch_sources:
        return [(job.terminal_serial, job.user_id)]
    pairs: list[tuple[str | None, str]] = []
    for entry in job.punch_sources:
        serial = entry.get("serial") if isinstance(entry, dict) else None
        user_id = entry.get("user_id") if isinstance(entry, dict) else None
        if isinstance(serial, str) and readable_serial(serial) and isinstance(user_id, str) and user_id:
            if (serial, user_id) not in pairs:
                pairs.append((serial, user_id))
    return pairs


def _source_punches(job: Job):
    """The punches of the job's pairs, whatever CNIC they carry.

    Punches saved without a serial belong to the board that captured them, so
    they are only looked for on the job's own machine.
    """
    choices = [
        _terminal_punches(user_id, serial, job.zkt_device_id)
        if serial == job.terminal_serial
        else and_(AttendanceEvent.user_id == user_id, AttendanceEvent.device_serial == serial)
        for serial, user_id in sources_of(job)
    ]
    return or_(false(), *choices)


def _pakistan_day_start(day: date) -> datetime:
    try:
        return datetime.combine(day, day_time.min, tzinfo=PKT).astimezone(timezone.utc)
    except (OverflowError, ValueError):  # The very first day of the calendar.
        return datetime.min.replace(tzinfo=timezone.utc)


def _date_refusal(from_date: date | None, now: datetime) -> bool:
    """True when a start date is not one the dashboard takes."""
    return from_date is not None and not (
        EARLIEST_FROM_DATE <= from_date <= ensure_utc(now).astimezone(PKT).date()
    )


def job_punches(job: Job) -> list:
    """The conditions that select the job's punches ("Which punches" in the contract).

    The CNIC lookup hash comes first: it is indexed and names one person's
    punches (a short list of hashes), so the punch table is never scanned.
    """
    covered = _coverage(job)
    conditions = [
        AttendanceEvent.cnic_lookup_hash.in_(list(covered)),
        AttendanceEvent.cnic_encrypted.is_not(None),
        _source_punches(job),
    ]
    dated = {value: since for value, since in covered.items() if since is not None}
    if dated:
        # Each CNIC from its own first day.
        every_day = [value for value in covered if value not in dated]
        choices = [
            and_(
                AttendanceEvent.cnic_lookup_hash == value,
                AttendanceEvent.device_event_time >= _pakistan_day_start(since),
            )
            for value, since in dated.items()
        ]
        if every_day:
            choices.append(AttendanceEvent.cnic_lookup_hash.in_(every_day))
        conditions.append(or_(*choices))
    return conditions


def _check_punches(job: Job) -> list:
    """The conditions that select the job's check items (docs/cnic-change-leftovers.md, rule 1).

    Delivered punches of the same pairs whose CNIC is missing, or is already
    the new one. Also one that is on its way by a direct release: the punch
    itself does not say which CNIC such a release sends, its approval does,
    and one that sends another CNIC cannot arrive under an old one. A punch
    with any other saved CNIC is never chosen.

    Found by the terminal user ID and the serial (both indexed).
    """
    release = AttendanceForceReleaseDecision
    # Only that table has a "proof" column, so the expression needs no table name.
    sent = literal_column(SENT_CNIC_HASH_SQL)
    on_its_way = and_(
        AttendanceEvent.ords_status.in_(tuple(SENDING_STATUSES)),
        AttendanceEvent.manual_release_required.is_(True),
        select(release.id)
        .where(
            release.attendance_event_id == AttendanceEvent.id,
            or_(sent.is_(None), sent.in_(_from_hashes(job))),
        )
        .exists(),
    )
    conditions = [
        _source_punches(job),
        or_(
            AttendanceEvent.cnic_lookup_hash.is_(None),
            AttendanceEvent.cnic_lookup_hash == job.new_cnic_lookup_hash,
        ),
        or_(
            AttendanceEvent.oracle_confirmed_at.is_not(None),
            AttendanceEvent.ords_status.in_(tuple(DELIVERED_STATUSES)),
            on_its_way,
        ),
    ]
    if job.from_date is not None:
        conditions.append(AttendanceEvent.device_event_time >= _pakistan_day_start(job.from_date))
    return conditions


def _pending_check(items=Item.__table__.c):
    """SQL: the item is a check item (see MARK_CHECK). ``items``: the columns to read."""
    return and_(
        items.state == "PENDING",
        func.coalesce(items.result_code, "").startswith(MARK_CHECK, autoescape=True),
    )


def _carried_on(session: Session, job: Job) -> list[Job]:
    """The older changes whose unfinished punches this job finishes.

    Only those that had started (their punches were chosen). An older change
    that never started brings along what it had carried on itself.
    """
    found: list[Job] = []
    seen = {job.id}
    waiting = [job]
    while waiting:
        newer = waiting.pop()
        for older in session.scalars(
            select(Job).where(Job.superseded_by_id == newer.id).order_by(Job.id)
        ).all():
            if older.id in seen or not _took_over(newer, older):
                continue
            seen.add(older.id)
            if older.frozen_at is not None:
                found.append(older)
            else:
                waiting.append(older)
    return found


def freeze(session: Session, job: Job, *, now: datetime | None = None) -> int:
    """Select the job's punches once and write one item for each.

    Three kinds of punches. First, by CNIC: every punch of the terminal user
    that carries one of the job's old CNICs. Second, by punch: the punches an
    older change this job carries on had chosen and not settled, whatever
    CNIC they carry on the dashboard now. Oracle may already hold that older
    change's CNIC for them (its answer was lost), so they cannot be found by
    their CNIC. Not the older change's check items: this job chooses its own.
    Third, the check items (``_check_punches``): written last, so they are
    asked after the punches known to be under an old CNIC.

    Repeating it is harmless: (job, punch) is unique and a repeat inserts
    nothing.
    """
    now = now or utc_now()
    connection = session.connection()
    if connection.dialect.name == "postgresql":
        from sqlalchemy.dialects.postgresql import insert as dialect_insert
    elif connection.dialect.name == "sqlite":
        from sqlalchemy.dialects.sqlite import insert as dialect_insert
    else:  # pragma: no cover - the dashboard runs on PostgreSQL, tests on SQLite.
        raise RuntimeError("Unsupported database for CNIC changes")
    columns = [
        "job_id", "attendance_event_id", "event_uid", "device_event_time",
        "before_cnic_encrypted", "before_cnic_lookup_hash", "state",
        "result_code", "attempt_count", "created_at", "updated_at",
    ]
    stamp = literal(now, type_=DateTime(timezone=True))
    no_note = null().cast(String(60))
    if _from_hashes(job):
        conditions = job_punches(job)
        punches = select(
            literal(job.id),
            AttendanceEvent.id,
            AttendanceEvent.event_uid,
            AttendanceEvent.device_event_time,
            AttendanceEvent.cnic_encrypted,
            AttendanceEvent.cnic_lookup_hash,
            literal("PENDING"),
            no_note,
            literal(0),
            stamp,
            stamp,
        # Oldest punch first: that is the order they are corrected and listed in.
        ).where(*conditions).order_by(AttendanceEvent.device_event_time, AttendanceEvent.id)
        session.flush()
        session.execute(
            dialect_insert(Item.__table__)
            .from_select(columns, punches, include_defaults=False)
            .on_conflict_do_nothing(index_elements=["job_id", "attendance_event_id"])
        )
    older_item = Item.__table__.alias("older_item")
    for older in _carried_on(session, job):
        unsettled = select(
            literal(job.id),
            older_item.c.attendance_event_id,
            older_item.c.event_uid,
            older_item.c.device_event_time,
            older_item.c.before_cnic_encrypted,
            older_item.c.before_cnic_lookup_hash,
            literal("PENDING"),
            no_note,
            literal(0),
            stamp,
            stamp,
        ).where(
            older_item.c.job_id == older.id,
            or_(
                and_(older_item.c.state == "PENDING", not_(_pending_check(older_item.c))),
                and_(
                    older_item.c.state == "NEEDS_REVIEW",
                    older_item.c.result_code.in_(tuple(RETRYABLE_REVIEW_CODES)),
                ),
            ),
        ).order_by(older_item.c.id)
        session.flush()
        session.execute(
            dialect_insert(Item.__table__)
            .from_select(columns, unsettled, include_defaults=False)
            .on_conflict_do_nothing(index_elements=["job_id", "attendance_event_id"])
        )
    if job.old_cnic_lookup_hash in _coverage(job):
        # The old CNIC to name first is the job's own: the punch carries none.
        checks = select(
            literal(job.id),
            AttendanceEvent.id,
            AttendanceEvent.event_uid,
            AttendanceEvent.device_event_time,
            literal(job.old_cnic_encrypted),
            literal(job.old_cnic_lookup_hash),
            literal("PENDING"),
            literal(MARK_CHECK),
            literal(0),
            stamp,
            stamp,
        ).where(*_check_punches(job)).order_by(
            AttendanceEvent.device_event_time, AttendanceEvent.id
        )
        session.flush()
        session.execute(
            dialect_insert(Item.__table__)
            .from_select(columns, checks, include_defaults=False)
            .on_conflict_do_nothing(index_elements=["job_id", "attendance_event_id"])
        )
    job.frozen_at = job.updated_at = now
    _refresh_counters(session, job)
    return int(job.total_items or 0)


def _refresh_counters(session: Session, job: Job) -> int:
    """Counters always come from the items themselves, so they cannot drift.

    Check items are in none of the job's counters while they are pending; how
    many there are is the answer.
    """
    session.flush()
    checking = 0
    by_state: dict[str, int] = {}
    for state, count, checks in session.execute(
        select(Item.state, func.count(Item.id), func.sum(case((_pending_check(), 1), else_=0)))
        .where(Item.job_id == job.id)
        .group_by(Item.state)
    ).all():
        by_state[state] = int(count) - int(checks or 0)
        checking += int(checks or 0)
    job.total_items = sum(by_state.values())
    job.oracle_updated = by_state.get("ORACLE_UPDATED", 0)
    job.oracle_already = by_state.get("ORACLE_ALREADY", 0)
    job.local_updated = by_state.get("LOCAL_UPDATED", 0)
    job.needs_review = by_state.get("NEEDS_REVIEW", 0)
    job.remaining = by_state.get("PENDING", 0)
    return checking


def _checking(job: Job, session: Session | None) -> int:
    """How many punches of an unfinished change Oracle is still only asked about."""
    if session is None or job.status not in UNFINISHED or job.frozen_at is None:
        return 0
    return int(
        session.scalar(select(func.count(Item.id)).where(Item.job_id == job.id, _pending_check())) or 0
    )


# --------------------------------------------------------------------------
# The Oracle client
# --------------------------------------------------------------------------


class OracleError(RuntimeError):
    """A classified failure of the Oracle side. The message is plain and safe."""

    def __init__(
        self, code: str, message: str | None = None, *, retryable: bool = False,
        stop_all: bool = False, status_code: int | None = None, about_request: bool = False,
        quick: bool = False,
    ) -> None:
        self.code = code
        self.message = message or WAIT_TEXT.get(code, "Oracle could not be asked.")
        # retryable: the job waits and tries again by itself.
        # stop_all: no job is touched until the capability check passes again.
        # about_request: Oracle was reached and failed or refused this very
        # request, so one of its punches may be the cause (not the network).
        self.retryable = retryable
        self.stop_all = stop_all
        self.status_code = status_code
        self.about_request = about_request
        # quick: Oracle held back on purpose for a moment (HR's job is running,
        # or the rows are in use); ask again in seconds, and blame no punch.
        self.quick = quick
        super().__init__(self.message)


@dataclass(frozen=True)
class BatchItem:
    item_id: int
    event_uid: str
    old_cnic: str = field(repr=False)
    # A check item whose earlier request was never answered.
    again: bool = False


@dataclass(frozen=True)
class Batch:
    """One Oracle request: up to 100 punches of one job, of one serial and one user ID."""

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


# What the Oracle procedure answers (500, with only a number) when it held
# back on purpose and changed nothing: -20953 while HR's attendance job runs,
# -54 and -20951 while other sessions hold or keep changing the same rows.
ORACLE_BUSY_SQLCODES = {
    -20953: "ORACLE_HR_SYNC_RUNNING",
    -54: "ORACLE_ROWS_BUSY",
    -20951: "ORACLE_ROWS_BUSY",
}
QUICK_RETRY_SECONDS = 5
QUICK_RETRY_LIMIT = 24  # About two minutes of quick tries, then the usual back-off.


def _oracle_busy_code(response: httpx.Response) -> str | None:
    try:
        body = response.json()
    except ValueError:
        return None
    if not isinstance(body, dict) or body.get("error_code") != "CNIC_CHANGE_FAILED":
        return None
    sqlcode = body.get("oracle_sqlcode")
    return ORACLE_BUSY_SQLCODES.get(sqlcode) if type(sqlcode) is int else None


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
            busy = _oracle_busy_code(response)
            if busy:
                raise OracleError(busy, retryable=True, status_code=status, quick=True)
            raise OracleError(
                "ORDS_SERVER_ERROR",
                WAIT_TEXT["ORDS_SERVER_ERROR"][:-1] + _oracle_failure_numbers(response) + ".",
                retryable=True, status_code=status,
                # The procedure itself failed on this request (it rolled back).
                about_request=_oracle_error_code(response) == "CNIC_CHANGE_FAILED",
            )
        if status in {400, 409}:
            code = _oracle_error_code(response)
            if code == "NOT_READY":
                raise OracleError("ORACLE_SIDE_NOT_READY", stop_all=True, status_code=status)
            raise OracleError(
                "ORACLE_REJECTED",
                WAIT_TEXT["ORACLE_REJECTED"][:-1] + (f" ({code})." if code else "."),
                status_code=status,
                about_request=code in {"INVALID_ITEM", "DUPLICATE_EVENT_UID", "BATCH_LIMIT"},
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
            # None, never 0, when Oracle gave no such number: 0 says "nothing is left".
            "old_cnic_rows": _whole_number_or_none(answer.get("old_cnic_rows")),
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
        # Oracle answered this request with something the dashboard cannot
        # use; one of its punches may be why.
        unreadable = OracleError("ORDS_MALFORMED_RESPONSE", retryable=True, about_request=True)
        if answer.get("success") is not True or not isinstance(rows, list):
            raise unreadable
        wanted = {item.event_uid for item in batch.items}
        results: dict[str, tuple[str, str | None]] = {}
        for row in rows:
            uid = row.get("event_uid") if isinstance(row, dict) else None
            state = row.get("state") if isinstance(row, dict) else None
            code = row.get("code") if isinstance(row, dict) else None
            if (
                not isinstance(uid, str)
                or not isinstance(state, str)
                or uid not in wanted
                or uid in results
                or state not in ORACLE_STATES
                or (state == "REVIEW" and not (isinstance(code, str) and _CODE.fullmatch(code)))
            ):
                raise unreadable
            results[uid] = (state, code if state == "REVIEW" else None)
        if set(results) != wanted:
            raise unreadable
        new_in_hr, old_in_hr = answer.get("new_cnic_in_hr"), answer.get("old_cnic_in_hr")
        return ChangeAnswer(
            results=results,
            new_cnic_in_hr=new_in_hr if isinstance(new_in_hr, bool) else None,
            old_cnic_in_hr=old_in_hr if isinstance(old_in_hr, bool) else None,
            old_employee_days=_whole_number(answer.get("old_employee_days")),
        )


def _whole_number_or_none(value: object) -> int | None:
    return value if type(value) is int and 0 <= value <= MAX_CURSOR else None


def _whole_number(value: object) -> int:
    return value if type(value) is int and value >= 0 else 0


async def preview_oracle(
    old_cnic_encrypted: str | None,
    new_cnic: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """What Oracle knows about the two CNICs, for the edit dialog. Never raises.

    The answers are None when Oracle could not be asked. ``old_cnic_rows`` is
    how many punches Oracle has under the old CNIC, on all machines together.
    """
    unknown = {
        "new_cnic_in_hr": None, "old_cnic_in_hr": None, "old_cnic_rows": None,
        "oracle_ready": False,
    }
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
        "old_cnic_rows": answer["old_cnic_rows"],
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
    # When the batch was put together: what the delivery did to a punch after
    # this moment happened while Oracle was being asked.
    asked_at: datetime | None = None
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


# -- notes on a punch that is still pending -----------------------------------


def _marks(item: Item) -> list[str]:
    if item.state != "PENDING" or not item.result_code:
        return []
    return [mark for mark in item.result_code.split("+") if mark]


def _set_marks(item: Item, marks: list[str]) -> None:
    # The column holds 60 characters: a note that has no room is left out whole.
    kept = ""
    for mark in marks:
        longer = f"{kept}+{mark}" if kept else mark
        if len(longer) <= 60:
            kept = longer
    item.result_code = kept or None


def _mark(item: Item, mark: str) -> None:
    marks = _marks(item)
    if mark not in marks:
        _set_marks(item, [*marks, mark])


def _unmark(item: Item, mark: str) -> None:
    marks = _marks(item)
    if mark in marks:
        _set_marks(item, [kept for kept in marks if kept != mark])


def _is_check(item: Item) -> bool:
    return MARK_CHECK in _marks(item)


def _try_number(item: Item) -> int:
    """Which of the CNICs Oracle may hold is named as the old one next (0: the first)."""
    for mark in _marks(item):
        if mark.startswith(MARK_TRY) and mark[len(MARK_TRY):].isdigit():
            return int(mark[len(MARK_TRY):])
    return 0


def _count_failure(item: Item) -> None:
    """A request with this punch failed. After the third time it is asked on its own."""
    marks = _marks(item)
    if MARK_ALONE in marks:
        return
    first, second = MARK_FAILED
    if second in marks:
        marks[marks.index(second)] = MARK_ALONE
    elif first in marks:
        marks[marks.index(first)] = second
    else:
        marks.append(first)
    _set_marks(item, marks)


def _ask_alone(item: Item) -> None:
    marks = [mark for mark in _marks(item) if mark not in MARK_FAILED]
    if MARK_ALONE not in marks:
        marks.append(MARK_ALONE)
    _set_marks(item, marks)


def _settle(item: Item, state: str, now: datetime, code: str | None = None) -> None:
    item.state = state
    item.result_code = code
    item.updated_at = item.settled_at = now


def _drop(item: Item) -> None:
    """Take a check item out again: its punch was not one to correct."""
    session = object_session(item)
    if session is not None:
        session.delete(item)


def _review(item: Item, code: str, now: datetime) -> None:
    """Show this punch to the operator. A check item is never shown, only logged."""
    marks = _marks(item)
    if MARK_CHECK not in marks:
        _settle(item, "NEEDS_REVIEW", now, code)
    elif MARK_UPDATED in marks:
        # Oracle was corrected; only the dashboard's own punch could not be.
        logger.warning("CNIC change could not save a checked punch item=%s code=%s", item.id, code)
        _settle(item, "ORACLE_UPDATED", now)
    else:
        logger.warning("CNIC change stopped checking a punch item=%s code=%s", item.id, code)
        _drop(item)


def _defer(
    item: Item, now: datetime, *, marker: str | None = None, give_up: str = "STILL_BEING_SENT"
) -> None:
    """Leave the punch pending and ask again later; after too many times, show it.

    A check item is not given up while its punch is still being sent, for a day.
    """
    item.attempt_count = int(item.attempt_count or 0) + 1
    item.updated_at = now
    if marker:
        _mark(item, marker)
    if item.attempt_count > DEFER_LIMIT and not (
        give_up == "STILL_BEING_SENT" and _check_still_sending(item, now)
    ):
        _review(item, give_up, now)


def _check_still_sending(item: Item, now: datetime) -> bool:
    """A check item whose punch is still queued for Oracle, in the first day of its change.

    Taken out now, the change would finish as corrected, and the punch would
    arrive under the old CNIC after that.
    """
    session = object_session(item)
    if session is None or not _is_check(item):
        return False
    started = session.scalar(select(Job.started_at).where(Job.id == item.job_id))
    if started is None or now >= ensure_utc(started) + CHECK_SENDING_UNTIL:
        return False
    return session.scalar(
        select(OrdsOutbox.id)
        .where(
            OrdsOutbox.attendance_event_id == item.attendance_event_id,
            OrdsOutbox.status.in_(tuple(SENDING_STATUSES)),
        )
        .limit(1)
    ) is not None


# -- the person on the machine ------------------------------------------------


def _holder(session: Session, job: Job) -> DeviceUser | None:
    """The person who has the job's terminal user ID on the machine today."""
    user = session.get(DeviceUser, job.device_user_id)
    if user is not None and user.lifecycle_state == "ACTIVE" and user.user_id == job.user_id:
        return user
    # The saved row was replaced, or its place on the machine was given to
    # another user ID (that is another person): look for the job's own user
    # ID, under which the person may have been enrolled again.
    return session.scalar(
        select(DeviceUser)
        .where(
            DeviceUser.zkt_device_id == job.zkt_device_id,
            DeviceUser.user_id == job.user_id,
            DeviceUser.lifecycle_state == "ACTIVE",
        )
        .limit(1)
    )


def _in_cnic_conflict(session: Session, user: DeviceUser) -> bool:
    """True while the dashboard does not trust this person's CNIC.

    The CNIC is also on another person of the same machine and nobody has
    confirmed that the two are one employee. Punches of such a person are
    held back from Oracle for the same reason.
    """
    if not user.identity_conflict_code:
        return False
    try:
        from zk_add.identity_conflicts import valid_resolution_for_user

        zkt = session.get(ZKTDevice, user.zkt_device_id)
        return not (
            user.identity_conflict_code == "DUPLICATE_CNIC"
            and zkt is not None
            and valid_resolution_for_user(session, zkt=zkt, user=user) is not None
        )
    except Exception:
        return True


def hold_reason(session: Session, job: Job) -> str | None:
    """Why no punch of this change may be moved right now, if there is a reason.

    A change moves punches to the CNIC the person had when it was recorded
    and decided. It only goes on while the person on the machine still has
    that CNIC: not when the person left the machine, was given another CNIC
    since (seen in a user list that recorded no change), or shares the CNIC
    with someone else on the machine. And a correction of another machine's
    punches not once they were said to be a different person's.
    """
    user = _holder(session, job)
    if user is None:
        return "CNIC_CHANGE_USER_NOT_ACTIVE"
    if user.cnic_lookup_hash != job.new_cnic_lookup_hash:
        return "CNIC_CHANGED_AGAIN"
    if _in_cnic_conflict(session, user):
        return "CNIC_CHANGE_DUPLICATE_CNIC"
    if _given_to_another(session, job):
        return "DIFFERENT_PERSON"
    return None


def _given_to_another(session: Session, job: Job) -> bool:
    """Is "a different person" the newest answer for a (serial, user ID) pair of this change?

    Only asked for a correction of another machine's punches. Its own decision
    is one of those answers, so only a later one counts.
    """
    if not job.punch_sources:
        return False
    pairs = sources_of(job)
    answers = session.scalars(
        select(Job).where(
            Job.decision.in_(("UPDATE", "KEEP")),
            or_(
                Job.terminal_serial.in_([serial for serial, _user_id in pairs]),
                Job.punch_sources.is_not(None),
            ),
        )
    ).all()
    for pair in pairs:
        given = [change for change in answers if pair in sources_of(change)]
        if given and max(given, key=_answered_at).decision == "KEEP":
            return True
    return False


def _wait_without_oracle(
    session: Session, job: Job, code: str, now: datetime, events: list[dict], audits: list[dict]
) -> None:
    """Put the job on hold for a reason that is not Oracle's; it is looked at again by itself."""
    first = job.status != "WAITING_ORACLE" or job.wait_code != code
    job.status = "WAITING_ORACLE"
    job.wait_code = code
    job.wait_message = WAIT_TEXT[code]
    if first or job.wait_since is None:
        job.wait_since = now
    job.attempt_count = 1 if first else int(job.attempt_count or 0) + 1
    job.next_attempt_at = now + timedelta(seconds=backoff_seconds(job.attempt_count))
    job.lease_owner = job.lease_expires_at = None
    job.updated_at = now
    if first:
        events.append(_event(session, job))
        audits.append(_audit_values(job, "CNIC_CHANGE_ON_HOLD", {"reason": code}))
        logger.warning("CNIC change is on hold job=%s code=%s", job.job_id, code)


# -- one punch ----------------------------------------------------------------


def _readable(encrypted: str | None) -> str | None:
    try:
        return normalize_cnic(decrypt_cnic(encrypted))
    except Exception:
        return None


def _carried_on_cnics(session: Session, job: Job, item: Item) -> list[str]:
    """The old CNICs (encrypted) of the changes this job carries on, for this punch.

    Not one whose own start date is after the punch: the operator left the
    punches before that date out.
    """
    covered = {
        value: since for value, since in _coverage(job).items() if value != job.old_cnic_lookup_hash
    }
    if not covered:
        return []
    saved = {
        older.old_cnic_lookup_hash: older.old_cnic_encrypted for older in _taken_over(session, job)
    }
    return [
        saved[value]
        for value, since in covered.items()
        if value in saved
        and (
            since is None
            or (
                item.device_event_time is not None
                and ensure_utc(item.device_event_time) >= _pakistan_day_start(since)
            )
        )
    ]


def _old_cnics(session: Session, job: Job, item: Item, new_cnic: str) -> list[str]:
    """Every CNIC Oracle may hold for this punch, the most likely first.

    First the CNIC the punch carried when this change chose it. Then the new
    CNIC of every other change that chose this same punch, newest first: when
    such a change moved the punch in Oracle and its answer was lost, or the
    dashboard could not save it, Oracle holds that CNIC while the dashboard
    still shows the older one. Then the old CNICs of the changes this one
    carries on. Oracle answers by what its row holds, so naming one of these
    as the old CNIC is safe. The job's own new CNIC is left out.

    For a check item only the CNICs the operator decided this change moves
    away from: its own old CNIC, then those of the changes it carries on.
    """
    others = [] if _is_check(item) else session.scalars(
        select(Job.new_cnic_encrypted)
        .join(Item, Item.job_id == Job.id)
        .where(Item.attendance_event_id == item.attendance_event_id, Job.id != job.id)
        .order_by(Job.id.desc())
    ).all()
    found: list[str] = []
    for encrypted in (
        item.before_cnic_encrypted, *others, *_carried_on_cnics(session, job, item)
    ):
        cnic = _readable(encrypted)
        if cnic and cnic != new_cnic and cnic not in found:
            found.append(cnic)
    return found


def _try_next_old_cnic(session: Session, job: Job, item: Item) -> bool:
    """Oracle holds another CNIC than the one named: is there one more to name?"""
    new_cnic = _readable(job.new_cnic_encrypted)
    if not new_cnic:
        return False
    number = _try_number(item) + 1
    if number >= len(_old_cnics(session, job, item, new_cnic)):
        return False
    marks = [mark for mark in _marks(item) if not mark.startswith(MARK_TRY)]
    _set_marks(item, [*marks, f"{MARK_TRY}{number}"])
    return True


def _try_no_serial(session: Session, job: Job, item: Item) -> bool:
    """Oracle has this punch under another serial: was it sent without one?

    A punch saved without a serial is first asked under the machine's serial.
    A direct release sent it under the serial "unknown", so that is asked too.
    """
    if not job.terminal_serial or MARK_NO_SERIAL in _marks(item):
        return False
    if session.scalar(
        select(AttendanceEvent.device_serial).where(AttendanceEvent.id == item.attendance_event_id)
    ):
        return False
    _mark(item, MARK_NO_SERIAL)
    return True


def _request_serial(job: Job, item: Item, device_serial: str | None) -> str:
    """The serial Oracle should have for this punch: the punch's own, not the job's."""
    if device_serial:
        return device_serial
    if MARK_NO_SERIAL in _marks(item):
        return NO_SERIAL
    return job.terminal_serial or NO_SERIAL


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


def _locked_outbox(session: Session, event: AttendanceEvent) -> tuple[bool, OrdsOutbox | None]:
    """The punch's outbox row under a lock: (it has one, the row or None when it is busy).

    Taken with SKIP LOCKED, so this never waits for the delivery worker and
    can never deadlock with it.
    """
    found = session.execute(
        select(OrdsOutbox.id).where(OrdsOutbox.attendance_event_id == event.id)
    ).first()
    if found is None:
        return False, None
    return True, session.scalar(
        select(OrdsOutbox)
        .where(OrdsOutbox.id == found[0])
        .with_for_update(skip_locked=True)
        .execution_options(populate_existing=True)
    )


def _being_sent(session: Session, event: AttendanceEvent) -> bool:
    """True when the punch must be left alone for now (under row locks)."""
    queued, outbox = _locked_outbox(session, event)
    if not queued:
        return False  # Not queued for Oracle at all.
    if outbox is None:
        return True  # The delivery worker holds it right now.
    if outbox.status == "IN_FLIGHT":
        return True
    return outbox.status in SENDING_STATUSES and _bound_to_old_cnic(session, event, None)


def _delivery_window() -> timedelta:
    """How long after a delivery try its request may still arrive in Oracle.

    The delivery gives up on a request after ords_timeout_seconds, but Oracle
    may still finish the insert it was working on. The same span after which
    the delivery worker itself takes back a punch that stayed IN_FLIGHT.
    """
    return timedelta(seconds=max(60, int(settings.ords_timeout_seconds * 3)))


def _not_in_oracle(session: Session, event: AttendanceEvent, asked_at: datetime | None) -> str:
    """What the dashboard knows about a punch Oracle says it does not have.

    FREE: not delivered and nothing is sending it; it may get the new CNIC here.
    BUSY: it is being sent, was tried while Oracle was asked, or is still
    queued after a try so recent that its request may yet arrive; ask again.
    DELIVERED_NOW: the dashboard counts it as delivered, and that happened
    while Oracle was asked (or at a time nobody wrote down); ask again.
    DELIVERED: it was delivered before Oracle was asked, and Oracle still does
    not have it.
    """
    queued, outbox = _locked_outbox(session, event)
    if queued and (outbox is None or outbox.status == "IN_FLIGHT"):
        return "BUSY"
    statuses = {event.ords_status, outbox.status if outbox is not None else None}
    tried_at = (
        ensure_utc(outbox.last_attempt_at)
        if outbox is not None and outbox.last_attempt_at
        else None
    )
    if event.oracle_confirmed_at is not None or statuses & DELIVERED_STATUSES:
        stamps = [
            ensure_utc(stamp)
            for stamp in (
                event.oracle_confirmed_at,
                outbox.acknowledged_at if outbox is not None else None,
                tried_at,
            )
            if stamp is not None
        ]
        if asked_at is None or not stamps or max(stamps) >= asked_at - CLOCK_MARGIN:
            return "DELIVERED_NOW"
        return "DELIVERED"
    if outbox is not None:
        if asked_at is not None and tried_at is not None and tried_at >= asked_at - CLOCK_MARGIN:
            return "BUSY"  # A delivery was tried while Oracle was asked; it may have arrived.
        if (
            asked_at is not None
            and tried_at is not None
            and outbox.status in SENDING_STATUSES
            and tried_at >= asked_at - _delivery_window()
        ):
            # A try shortly before Oracle was asked ended without an answer
            # (a timeout): Oracle may still be saving that punch with the old
            # CNIC. Asked again later, Oracle answers UPDATED if it arrived.
            return "BUSY"
        if outbox.status in SENDING_STATUSES and _bound_to_old_cnic(session, event, None):
            return "BUSY"
    return "FREE"


def _rewrite(event: AttendanceEvent, job: Job, now: datetime, *, in_oracle: bool) -> None:
    """Give the punch the job's new CNIC. Nothing else on the punch changes."""
    event.cnic_encrypted = job.new_cnic_encrypted
    event.cnic_lookup_hash = job.new_cnic_lookup_hash
    event.cnic_last4 = job.new_cnic_last4
    if in_oracle:
        event.identity_repaired_at = now
        event.identity_repair_reason = "CNIC_CHANGE"


def _locked_punch(session: Session, item: Item) -> tuple[bool, AttendanceEvent | None]:
    """The item's punch under a lock: (it exists, the punch or None when it is busy)."""
    event = session.scalar(
        select(AttendanceEvent)
        .where(AttendanceEvent.id == item.attendance_event_id)
        .with_for_update(skip_locked=True)
        .execution_options(populate_existing=True)
    )
    if event is not None:
        return True, event
    return session.scalar(
        select(AttendanceEvent.id).where(AttendanceEvent.id == item.attendance_event_id)
    ) is not None, None


def _apply_check(
    session: Session, job: Job, item: Item, state: str, code: str | None, now: datetime,
    *, asked_at: datetime | None, again: bool,
) -> None:
    """Save Oracle's answer for a check item: corrected, or taken out again.

    UPDATED: Oracle had the punch under the old CNIC and has the new one now,
    so the dashboard's punch gets it too. Any other answer means that this
    was not a punch to correct. One exception: ALREADY to a request that was
    sent before and never answered (``again``). That may be this change's own
    work, and it proves that Oracle holds the new CNIC, so a punch without a
    CNIC gets it.
    """
    _unmark(item, MARK_ASKED)  # This request was answered.
    if state == "REVIEW":
        if not (
            (code == "OTHER_CNIC" and _try_next_old_cnic(session, job, item))
            or (code == "SOURCE_MISMATCH" and _try_no_serial(session, job, item))
        ):
            _drop(item)
        return  # Otherwise still pending: asked again under the next one.
    moved = state == "UPDATED" or MARK_UPDATED in _marks(item)
    if state == "ALREADY" and not moved and not again:
        _drop(item)
        return
    exists, event = _locked_punch(session, item)
    if event is None:
        if exists:  # Another transaction is working on this punch right now.
            _defer(item, now, marker=MARK_UPDATED if moved else MARK_ASKED if again else None)
        else:
            _review(item, "PUNCH_MISSING", now)
        return
    if state == "NOT_IN_ORACLE":
        known = _not_in_oracle(session, event, asked_at)
        if known == "BUSY":
            _defer(item, now)
        elif (
            known == "DELIVERED_NOW"
            and event.oracle_confirmed_at is not None
            and MARK_DELIVERED not in _marks(item)
        ):
            _defer(item, now, marker=MARK_DELIVERED)  # It may have arrived while Oracle was asked.
        else:
            _drop(item)
        return
    current = event.cnic_lookup_hash
    if not moved and current is not None:
        _drop(item)  # The dashboard has a CNIC for it, and Oracle already had the new one.
        return
    if current is None or current in _from_hashes(job):
        if _being_sent(session, event):
            _defer(item, now, marker=MARK_UPDATED if moved else MARK_ASKED)
            return
        _rewrite(event, job, now, in_oracle=True)
    # Any other CNIC was given to the punch since it was chosen: it is left as it is.
    _settle(item, "ORACLE_UPDATED" if moved else "ORACLE_ALREADY", now)


def _apply_item(
    session: Session, job: Job, item: Item, state: str, code: str | None, now: datetime,
    *, asked_at: datetime | None = None, again: bool = False,
) -> None:
    """Save Oracle's answer for one punch, with the punch row locked.

    The punch row and its outbox row are both taken with SKIP LOCKED. This
    transaction therefore never waits for a lock the delivery or ingest
    workers hold, so it can never be part of a deadlock with them. A punch
    that is busy right now is simply asked again later.

    ``asked_at`` is when the request was put together. A punch Oracle does
    not have is only given the new CNIC here when nothing sent it since.
    """
    if _is_check(item):
        _apply_check(session, job, item, state, code, now, asked_at=asked_at, again=again)
        return
    if state == "REVIEW":
        if code == "OTHER_CNIC" and _try_next_old_cnic(session, job, item):
            return  # Still pending: asked again with the next CNIC Oracle may hold.
        if code == "SOURCE_MISMATCH" and _try_no_serial(session, job, item):
            return  # Still pending: asked again under the serial "unknown".
        _review(item, code or "REVIEW", now)
        return
    exists, event = _locked_punch(session, item)
    if event is None:
        if not exists:
            _review(item, "PUNCH_MISSING", now)
        else:  # Another transaction is working on this punch right now.
            _defer(item, now, marker=MARK_UPDATED if state == "UPDATED" else None)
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
    if state in {"UPDATED", "ALREADY"}:
        moved = state == "UPDATED" or MARK_UPDATED in _marks(item)
        settled = "ORACLE_UPDATED" if moved else "ORACLE_ALREADY"
        if at_target:
            _settle(item, settled, now)
            return
        if _being_sent(session, event):
            _defer(item, now, marker=MARK_UPDATED if state == "UPDATED" else None)
            return
        _rewrite(event, job, now, in_oracle=True)
        _settle(item, settled, now)
        return
    # Oracle does not have this punch.
    known = _not_in_oracle(session, event, asked_at)
    if known == "BUSY":
        _defer(item, now)
        return
    if known == "DELIVERED_NOW" and MARK_DELIVERED not in _marks(item):
        # It arrived in Oracle with the old CNIC while Oracle was being asked.
        # Asked once more, Oracle answers UPDATED.
        _defer(item, now, marker=MARK_DELIVERED)
        return
    if known in {"DELIVERED", "DELIVERED_NOW"}:
        # Delivered as far as the dashboard knows, yet Oracle has no such
        # punch. It will not be sent again, so the new CNIC is not written
        # over it here: that would only hide the difference.
        _review(item, "NOT_FOUND_IN_ORACLE", now)
        return
    if not at_target:
        _rewrite(event, job, now, in_oracle=False)
    _settle(item, "LOCAL_UPDATED", now)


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
    audits: list[dict], nothing_to_ask: bool = False, checked: bool = False,
) -> None:
    """Counters, the wait, and COMPLETED when nothing is pending any more.

    ``nothing_to_ask``: the job was due and no punch could be put to Oracle
    (the step made no request). ``checked``: Oracle answered check items, so
    fewer of them are pending now.
    """
    before = (job.status, job.wait_code, _counts(job))
    checking = _refresh_counters(session, job)
    job.updated_at = now
    if job.lease_owner == WORKER_ID:
        job.lease_owner = job.lease_expires_at = None
    if job.status in {"RUNNING", "WAITING_ORACLE"}:
        if oracle_answered:
            job.status = "RUNNING"
            job.wait_code = job.wait_message = job.wait_since = None
            job.attempt_count = 0
        if not job.remaining and not checking:
            job.status = "COMPLETED_WITH_ATTENTION" if job.needs_review else "COMPLETED"
            job.finished_at = now
            job.next_attempt_at = None
            job.wait_code = job.wait_message = job.wait_since = None
            audits.append(_audit_values(job, "CNIC_CHANGE_COMPLETED"))
            logger.info(
                "CNIC change finished job=%s status=%s total=%s attention=%s",
                job.job_id, job.status, job.total_items, job.needs_review,
            )
        else:
            due = _next_item_due(session, job, now)
            if job.status == "WAITING_ORACLE" and nothing_to_ask and due is not None:
                # Its wait for Oracle is over, and every punch left is being
                # sent right now. That is not an Oracle fault any more: the
                # card shows the progress. The back-off count is kept in case
                # Oracle fails again at the next request.
                job.status = "RUNNING"
                job.wait_code = job.wait_message = job.wait_since = None
            if job.status == "RUNNING":
                job.next_attempt_at = due
            elif (
                due is not None
                and job.next_attempt_at is not None
                and ensure_utc(job.next_attempt_at) < due
            ):
                # Waiting for Oracle, and every punch left is being sent right
                # now: there is nothing to ask before the first of them is due.
                job.next_attempt_at = due
    # The browsers are told only when something they show has changed.
    if checked or (job.status, job.wait_code, _counts(job)) != before:
        events.append(_event(session, job))


def _claim(batch_limit: int) -> _Claim | None:
    """Claim one due job, freeze it if needed and prepare one Oracle request.

    A fault inside the dashboard while working on one job never keeps the
    other jobs from their turn: that job is set back with a growing wait.
    """
    working: dict = {}
    try:
        claim = _claim_job(batch_limit, working)
    except Exception as exc:
        if "job_pk" not in working:
            raise
        logger.error(
            "CNIC change step failed job=%s error=%s", working["job_id"], type(exc).__name__
        )
        claim = _set_back(working["job_pk"], working["job_id"])
    if claim is not None:
        _write_worker_audits(claim.job_id, claim.audits)
    return claim


def _set_back(job_pk: int, job_id: str) -> _Claim:
    claim = _Claim(job_pk, job_id)
    with session_scope() as session:
        job = session.scalar(
            select(Job).where(Job.id == job_pk).with_for_update(skip_locked=True)
        )
        if job is not None and job.status in WORKABLE:
            _wait_without_oracle(
                session, job, "DASHBOARD_ERROR", utc_now(), claim.events, claim.audits
            )
    return claim


def _claim_job(batch_limit: int, working: dict) -> _Claim | None:
    limit = max(1, min(settings.cnic_change_batch_size, batch_limit, 100))
    with session_scope() as session:
        now = utc_now()
        job = session.scalar(
            # The job worked on longest ago first, so every due job gets its
            # turn, one request at a time.
            _due_jobs(now)
            .order_by(Job.updated_at, Job.id)
            .limit(1)
            .with_for_update(skip_locked=True)
        )
        if job is None:
            return None
        working.update(job_pk=job.id, job_id=job.job_id)
        claim = _Claim(job.id, job.job_id, asked_at=now)
        reason = hold_reason(session, job)
        if reason:
            _wait_without_oracle(session, job, reason, now, claim.events, claim.audits)
            return claim
        if job.status == "WAITING_ORACLE" and (
            job.wait_code in HOLD_CODES or job.wait_code == "DASHBOARD_ERROR"
        ):
            # What held it back is over.
            job.status = "RUNNING"
            job.wait_code = job.wait_message = job.wait_since = None
            job.attempt_count = 0
            claim.worked = True
        job.lease_owner = WORKER_ID
        job.lease_expires_at = now + timedelta(seconds=settings.cnic_change_lease_seconds)
        if job.status == "QUEUED" or job.frozen_at is None:
            total = freeze(session, job, now=now)
            job.status = "RUNNING"
            job.started_at = job.started_at or now
            job.next_attempt_at = None
            claim.audits.append(_audit_values(job, "CNIC_CHANGE_STARTED"))
            logger.info("CNIC change started job=%s punches=%s", job.job_id, total)
            claim.worked = True
        due = select(Item).where(Item.job_id == job.id, Item.state == "PENDING", _item_due(now))
        alone = Item.result_code.contains(MARK_ALONE)
        check = _pending_check()
        items: list[Item] = []
        # The punches known to be under an old CNIC first, and never in one
        # request with check items: those can neither hold them up nor fail them.
        for kind in (not_(check), check):
            items = list(
                session.scalars(
                    due.where(kind, or_(Item.result_code.is_(None), ~alone))
                    .order_by(Item.id)
                    .limit(limit)
                    .with_for_update()
                ).all()
            )
            if items:
                break
        if not items:
            # A punch whose requests kept failing is asked on its own, and
            # only when no other punch is due: the others are never held up
            # by it. Among such punches the one that failed least goes first.
            items = list(
                session.scalars(
                    due.where(alone)
                    .order_by(case((check, 1), else_=0), Item.attempt_count, Item.id)
                    .limit(1)
                    .with_for_update()
                ).all()
            )
        new_cnic = _readable(job.new_cnic_encrypted)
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
        # Oracle checks the serial and the user ID of every punch it is asked
        # about, so one request holds the punches of one such pair.
        pair: tuple[str, str] | None = None
        if items:
            event_ids = [item.attendance_event_id for item in items]
            events = {
                row.id: row
                for row in session.execute(
                    select(
                        AttendanceEvent.id,
                        AttendanceEvent.device_serial,
                        AttendanceEvent.user_id,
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
                if _is_check(item):
                    if current not in (None, job.new_cnic_lookup_hash) and current not in moving:
                        _review(item, "LOCAL_CNIC_CHANGED", now)  # Given another CNIC since.
                        claim.worked = True
                        continue
                elif current != job.new_cnic_lookup_hash and current != item.before_cnic_lookup_hash:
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
                    _apply_item(session, job, item, "NOT_IN_ORACLE", None, now, asked_at=now)
                    claim.worked = True
                    continue
                # The CNIC to name as the old one: the punch's own, or, after
                # Oracle said it holds another one, the next it may hold.
                number = _try_number(item)
                old_cnic = _readable(item.before_cnic_encrypted)
                if number or not old_cnic or old_cnic == new_cnic:
                    choices = _old_cnics(session, job, item, new_cnic)
                    old_cnic = choices[number] if number < len(choices) else None
                if not old_cnic:
                    _review(item, "OTHER_CNIC" if number else "CNIC_UNREADABLE", now)
                    claim.worked = True
                    continue
                target = (_request_serial(job, item, event.device_serial), event.user_id)
                if pair is None:
                    pair = target
                elif target != pair:
                    continue  # Still due: it goes with a request of its own pair.
                again = MARK_ASKED in _marks(item)
                if _is_check(item) and current is None and MARK_UPDATED not in _marks(item):
                    # Saved before Oracle is asked: when the answer is lost,
                    # the next answer (ALREADY) is known to be a repeat.
                    _mark(item, MARK_ASKED)
                send.append(BatchItem(item.id, item.event_uid, old_cnic, again=again))
        if send:
            claim.batch = Batch(
                job_pk=job.id,
                job_id=job.job_id,
                requested_by=(job.decided_by or job.created_by or "dashboard")[:120],
                device_serial=pair[0],
                user_id=pair[1],
                new_cnic=new_cnic,
                items=tuple(send),
            )
            job.updated_at = now
            if claim.worked:
                _refresh_counters(session, job)
                claim.events.append(_event(session, job))
        else:
            _finish_step(
                session, job, now, oracle_answered=False, events=claim.events,
                audits=claim.audits, nothing_to_ask=True,
            )
            if claim.worked and not claim.events:
                claim.events.append(_event(session, job))  # It started, or its hold is over.
            if job.status in {"COMPLETED", "COMPLETED_WITH_ATTENTION"}:
                claim.worked = True
        return claim


def _note_failed_request(
    session: Session, claim: _Claim, error: OracleError, now: datetime
) -> bool:
    """Oracle failed or refused this very request: find the punch that causes it.

    A request that fails the same way every time would keep its job from the
    punches behind it. So the punches of a request that failed three times
    are asked one by one. A punch that still fails on its own is set aside:
    after a refusal at once, after a failure once its bounded wait is used
    up. It is then shown to the operator (ORACLE_FAILED) and can be tried
    again; a check item is taken out and logged. Returns True when the job can
    go on by itself after a refusal.
    """
    items = [
        item
        for item in session.scalars(
            select(Item)
            .where(Item.id.in_([entry.item_id for entry in claim.batch.items]))
            .order_by(Item.id)
            .with_for_update()
        ).all()
        if item.state == "PENDING"
    ]
    only_one = len(claim.batch.items) == 1
    if only_one and items and MARK_ALONE in _marks(items[0]):
        if error.retryable:
            _defer(items[0], now, give_up="ORACLE_FAILED")
        else:
            _review(items[0], "ORACLE_FAILED", now)
        return not error.retryable
    for item in items:
        if error.retryable:
            _count_failure(item)
        else:
            _ask_alone(item)  # A refusal repeats; there is no point in the same request.
    return not error.retryable and not only_one


def _save_failure(claim: _Claim, error: OracleError) -> list[dict]:
    """Oracle could not be asked: the job waits with the reason shown."""
    events: list[dict] = []
    audits: list[dict] = []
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
        goes_on = (
            error.about_request
            and claim.batch is not None
            and _note_failed_request(session, claim, error, now)
        )
        job.attempt_count = int(job.attempt_count or 0) + (1 if error.retryable or goes_on else 0)
        retry_at = now + timedelta(seconds=backoff_seconds(max(1, job.attempt_count)))
        if error.quick and job.attempt_count <= QUICK_RETRY_LIMIT:
            retry_at = now + timedelta(seconds=QUICK_RETRY_SECONDS)
        elif error.quick:
            # The quick tries are used up: the usual back-off, from its
            # beginning (5 s, doubling), not from its 15-minute end.
            retry_at = now + timedelta(
                seconds=backoff_seconds(job.attempt_count - QUICK_RETRY_LIMIT)
            )
        if goes_on:
            # The punch Oracle refused is out of the way (or each will be asked
            # on its own): go on after a short wait, without the operator.
            job.status = "RUNNING"
            job.wait_code = job.wait_message = job.wait_since = None
        else:
            job.status = "WAITING_ORACLE"
            job.wait_code = error.code[:60]
            job.wait_message = error.message
            job.wait_since = job.wait_since or now
            job.next_attempt_at = retry_at if error.retryable else None
        job.updated_at = now
        logger.warning(
            "CNIC change is waiting for Oracle job=%s code=%s attempt=%s",
            job.job_id, error.code, job.attempt_count,
        )
        if error.about_request:
            # A punch may have been set aside: the counters, and the end of
            # the job when that was its last punch.
            _finish_step(
                session, job, now, oracle_answered=False, events=events, audits=audits
            )
            if goes_on and job.status == "RUNNING":
                job.next_attempt_at = retry_at
        if not events:
            events.append(_event(session, job))
    _write_worker_audits(claim.job_id, audits)
    return events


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
        again = {entry.item_id for entry in claim.batch.items if entry.again}
        checked = any(_is_check(item) for item in items)
        for item in items:
            if item.state != "PENDING":
                continue  # Another worker saved the same answer first.
            state, code = answer.results[item.event_uid]
            _apply_item(
                session, job, item, state, code, now, asked_at=claim.asked_at,
                again=item.id in again,
            )
        _save_summary(session, job, answer)
        _finish_step(
            session, job, now, oracle_answered=True, events=events, audits=audits, checked=checked
        )
    _write_worker_audits(claim.job_id, audits)
    return events


def _passing_fault(error: BaseException) -> bool:
    """A database fault that passes by itself: the punch is simply asked again.

    Busy (a lock or statement ran out of time), a deadlock, a lost
    connection, no free connection, the database restarting. Everything else
    (a value the database refuses, a delivery guard that says no) would
    happen again, so that punch is shown to the operator instead.
    """
    if database_busy(error) or isinstance(error, PoolTimeoutError):
        return True
    if not isinstance(error, DBAPIError):
        return False
    if error.connection_invalidated:
        return True
    original = getattr(error, "orig", None)
    code = getattr(original, "sqlstate", None) or getattr(original, "pgcode", None)
    if code:
        # Deadlock, serialization failure; connection, resources, shutdown.
        return code in {"40P01", "40001"} or code[:2] in {"08", "53", "57"}
    return isinstance(error, (OperationalError, InterfaceError))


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
                _apply_item(
                    session, job, item, state, code, utc_now(), asked_at=claim.asked_at,
                    again=batch_item.again,
                )
        except Exception as exc:
            passing = _passing_fault(exc)
            logger.warning(
                "CNIC change could not save one punch job=%s passing=%s error=%s",
                claim.job_id, passing, type(exc).__name__,
            )
            try:
                with session_scope() as session:
                    item = session.scalar(
                        select(Item).where(Item.id == batch_item.item_id).with_for_update()
                    )
                    if item is not None and item.state == "PENDING":
                        now = utc_now()
                        if _is_check(item) and state == "UPDATED":
                            _unmark(item, MARK_ASKED)
                            _mark(item, MARK_UPDATED)
                        if passing:
                            _defer(item, now, marker=MARK_UPDATED if state == "UPDATED" else None)
                        else:
                            _review(item, "LOCAL_UPDATE_FAILED", now)
            except Exception as again:
                # The punch stays pending and is asked again; Oracle answers ALREADY.
                logger.warning(
                    "CNIC change could not note one punch job=%s error=%s",
                    claim.job_id, type(again).__name__,
                )
    events: list[dict] = []
    audits: list[dict] = []
    with session_scope() as session:
        job = session.scalar(select(Job).where(Job.id == claim.job_pk).with_for_update())
        if job is not None:
            _save_summary(session, job, answer)
            _finish_step(
                session, job, utc_now(), oracle_answered=True, events=events, audits=audits,
                checked=True,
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


# --------------------------------------------------------------------------
# What Oracle still has under the old CNIC of a finished change
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class _LeftOver:
    """One finished change to ask Oracle about."""

    job_pk: int
    # Before the request: a change of the same CNIC that finishes meanwhile
    # makes this answer old, and Oracle is asked again.
    asked_at: datetime
    old_cnic: str | None = field(repr=False)
    new_cnic: str | None = field(repr=False)


def _next_left_over(later: set[int]) -> _LeftOver | None:
    """The finished "same person" change to ask Oracle about next, if there is one.

    Never asked, or a change of the same old CNIC finished since it was
    asked, or asked a day ago and finished in the last 30 days. None while a
    correction is due: those go first. ``later``: changes Oracle gave no
    answer for a moment ago.
    """
    if _has_due_job():
        return None
    with session_scope() as session:
        now = utc_now()
        done = and_(Job.status.in_(FINISHED), Job.decision == "UPDATE")
        newest = (
            select(Job.old_cnic_lookup_hash.label("cnic"), func.max(Job.finished_at).label("at"))
            .where(done)
            .group_by(Job.old_cnic_lookup_hash)
            .subquery()
        )
        statement = (
            select(Job)
            .join(newest, newest.c.cnic == Job.old_cnic_lookup_hash)
            .where(
                done,
                or_(
                    Job.oracle_left_checked_at.is_(None),
                    newest.c.at > Job.oracle_left_checked_at,
                    and_(
                        Job.oracle_left_checked_at <= now - LEFT_CHECK_AGAIN,
                        Job.finished_at >= now - LEFT_CHECK_UNTIL,
                    ),
                ),
            )
            .order_by(Job.finished_at.desc(), Job.id.desc())
            .limit(1)
        )
        if later:
            statement = statement.where(Job.id.not_in(later))
        job = session.scalar(statement)
        if job is None:
            return None
        return _LeftOver(
            job.id, now, _readable(job.old_cnic_encrypted), _readable(job.new_cnic_encrypted)
        )


def _save_left_over(found: _LeftOver, answer: dict | None) -> list[dict]:
    """Keep Oracle's answer on the change. Returns its browser event when the card changes."""
    with session_scope() as session:
        job = session.scalar(
            select(Job).where(Job.id == found.job_pk).with_for_update(skip_locked=True)
        )
        if job is None or job.status not in FINISHED:
            return []  # Being tried again right now: asked when it has finished.
        before = (
            job.oracle_left_rows, job.old_cnic_in_hr, job.new_cnic_in_hr,
            job.oracle_left_checked_at is None,
        )
        job.oracle_left_checked_at = found.asked_at
        if answer is not None:
            job.oracle_left_rows = answer["old_cnic_rows"]
            job.old_cnic_in_hr = answer["old_cnic_in_hr"]
            job.new_cnic_in_hr = answer["new_cnic_in_hr"]
        after = (job.oracle_left_rows, job.old_cnic_in_hr, job.new_cnic_in_hr, False)
        return [_event(session, job)] if after != before else []


class LeftOverCheck:
    """Asks Oracle what it still has under the old CNIC of a finished change.

    The worker loop calls ``tick`` when it has nothing to correct. One change
    at a time, at most one request every LEFT_CHECK_SECONDS. The request runs
    beside the loop and is looked at on a later tick, so a slow or silent
    Oracle never holds a correction up. Without an answer the next request
    waits longer each time (up to 15 minutes), and another change is asked
    about first.
    """

    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.transport = transport
        self._found: _LeftOver | None = None
        self._request: asyncio.Task | None = None
        self._next_at = 0.0
        self._failures = 0
        self._later: dict[int, float] = {}

    async def tick(self) -> list[dict]:
        """Save an answer that arrived and ask about the next change. Never raises."""
        try:
            return await self._tick()
        except Exception as exc:
            logger.warning(
                "CNIC change could not look at what Oracle has left error=%s", type(exc).__name__
            )
            self._wait_longer()
            return []

    async def _tick(self) -> list[dict]:
        events: list[dict] = []
        if not settings.cnic_change_enabled:
            return events
        if self._request is not None:
            if not self._request.done():
                return events
            found, request = self._found, self._request
            self._found = self._request = None
            try:
                answer = request.result()
            except Exception as exc:
                logger.info(
                    "CNIC change has no answer about what Oracle has left error=%s",
                    exc.code if isinstance(exc, OracleError) else type(exc).__name__,
                )
                self._later[found.job_pk] = time.monotonic() + LEFT_CHECK_LATER_SECONDS
                self._wait_longer()
                return events
            self._failures = 0
            events = await asyncio.to_thread(_save_left_over, found, answer)
        if time.monotonic() < self._next_at:
            return events
        self._later = {
            job_pk: until for job_pk, until in self._later.items() if until > time.monotonic()
        }
        found = await asyncio.to_thread(_next_left_over, set(self._later))
        if found is None:
            return events
        self._next_at = time.monotonic() + LEFT_CHECK_SECONDS
        if not found.old_cnic or not found.new_cnic or found.old_cnic == found.new_cnic:
            # Nothing Oracle can be asked with: noted, so it is not looked at all the time.
            return events + await asyncio.to_thread(_save_left_over, found, None)
        self._found = found
        # Only the preview, not the capability check: a failure in here must
        # not become the shared reason that keeps corrections waiting.
        self._request = asyncio.create_task(
            OracleClient(self.transport).preview(found.old_cnic, found.new_cnic)
        )
        return events

    def _wait_longer(self) -> None:
        self._failures += 1
        self._next_at = time.monotonic() + min(
            LEFT_CHECK_LATER_SECONDS, 5 * 2 ** min(self._failures, 10)
        )

    async def close(self) -> None:
        """Let go of a request that is still open; the change is asked about again later."""
        request, self._request, self._found = self._request, None, None
        if request is not None:
            request.cancel()
            await asyncio.gather(request, return_exceptions=True)


async def cnic_change_loop(stop: asyncio.Event, publish=None) -> None:
    """Run the worker until stopped. An error never ends the loop.

    Again at once while work was done, else after cnic_change_idle_seconds.
    After an unexpected error it waits longer each time (up to a minute), so
    a fault that repeats cannot hammer the database or Oracle.
    """
    left_over = LeftOverCheck()
    try:
        await _run_loop(stop, publish, left_over)
    finally:
        await left_over.close()


async def _run_loop(stop: asyncio.Event, publish, left_over: LeftOverCheck) -> None:
    errors = 0
    looked_at = 0.0  # When user updates were last looked at for a lost recording.
    while not stop.is_set():
        step = Step()
        try:
            # A change that could not be recorded when it happened is recorded now.
            if _UNRECORDED:
                await asyncio.to_thread(record_missed)
            if time.monotonic() - looked_at >= MISSED_COMMANDS_SECONDS:
                looked_at = time.monotonic()
                await asyncio.to_thread(record_missed_commands)
        except Exception as exc:
            logger.warning(
                "CNIC change could not look for lost recordings error=%s", type(exc).__name__
            )
        try:
            if publish is not None:
                # Changes recorded by a device message or a user update since the last step.
                for event in recorded_events():
                    await publish("cnic_change", event)
            step = await advance_once()
            errors = 0
            events = list(step.events)
            if not step.worked:  # Nothing to correct right now.
                events += await left_over.tick()
            if publish is not None:
                for event in events:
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
    earlier = _same_request(session, job, "CNIC_CHANGE_DECIDED", request_id)
    if earlier is not None:
        # The same key must also carry the same answer.
        said = earlier.after or {}
        wanted_date = from_date.isoformat() if action == "UPDATE" and from_date else None
        if said.get("decision") != action or said.get("from_date") != wanted_date:
            raise CnicChangeError("IDEMPOTENCY_KEY_REUSED")
        return job
    if job.status != "AWAITING_DECISION":
        if job.decision == action and job.status != "SUPERSEDED":
            return job  # The same answer again.
        raise CnicChangeError("CNIC_CHANGE_NOT_AWAITING_DECISION")
    now = utc_now()
    if action == "UPDATE":
        if _date_refusal(from_date, now):
            raise CnicChangeError("CNIC_CHANGE_INVALID_DATE")
        # Past punches are only moved to a CNIC the person still has.
        reason = hold_reason(session, job)
        if reason:
            raise CnicChangeError(reason)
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
    reason = hold_reason(session, job)
    if reason:
        raise CnicChangeError(reason)
    now = utc_now()
    job.status = "RUNNING" if job.frozen_at else "QUEUED"
    job.next_attempt_at = job.updated_at = now
    job.attempt_count = 0
    _audit(session, job, "CNIC_CHANGE_RESUMED", actor, request_id=request_id, ip_address=ip_address)
    session.flush()
    return job


def _can_ask_again(session: Session, job: Job) -> bool:
    """Has this change a punch that needs a look and may be asked about again?"""
    return session.scalar(
        select(Item.id)
        .where(
            Item.job_id == job.id,
            Item.state == "NEEDS_REVIEW",
            Item.result_code.in_(tuple(RETRYABLE_REVIEW_CODES)),
        )
        .limit(1)
    ) is not None


def _only_sending_left(session: Session, job: Job) -> bool:
    """This change only waits for punches that take long to be sent (``_check_still_sending``)."""
    return job.status == "RUNNING" and not job.remaining and session.scalar(
        select(Item.id)
        .where(Item.job_id == job.id, _pending_check(), Item.attempt_count > DEFER_LIMIT)
        .limit(1)
    ) is not None


def _reopen_refusal(session: Session, job: Job) -> str | None:
    """Why a finished change cannot be tried again, if it cannot."""
    if not _can_ask_again(session, job):
        return "CNIC_CHANGE_NOTHING_TO_RETRY"
    others = session.execute(
        select(Job.id, Job.status, Job.punch_sources).where(
            Job.device_user_id == job.device_user_id, Job.id != job.id
        )
    ).all()
    # A newer correction of another machine's punches says nothing about these.
    if any(
        other.id > job.id and (not other.punch_sources or other.punch_sources == job.punch_sources)
        for other in others
    ):
        return "CNIC_CHANGE_NEWER_CHANGE"
    # A person has one unfinished change at a time.
    return "CNIC_CHANGE_RUNNING" if any(other.status in UNFINISHED for other in others) else None


def running_error(session: Session, other: Job | None) -> CnicChangeError:
    """CNIC_CHANGE_RUNNING, saying what the operator can do about that ``other`` correction."""
    text = None
    if other is not None and other.status == "PAUSED":
        text = RUNNING_PAUSED_TEXT
    elif other is not None and _only_sending_left(session, other):
        text = RUNNING_SENDING_TEXT
    return CnicChangeError("CNIC_CHANGE_RUNNING", text)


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
        if refusal == "CNIC_CHANGE_RUNNING":
            raise running_error(session, session.scalar(
                select(Job)
                .where(
                    Job.device_user_id == job.device_user_id, Job.id != job.id,
                    Job.status.in_(UNFINISHED),
                )
                .limit(1)
            ))
        if refusal:
            raise CnicChangeError(refusal)
    elif job.status not in WORKABLE:
        raise CnicChangeError("CNIC_CHANGE_CANNOT_RETRY")
    reason = hold_reason(session, job)
    if reason:
        raise CnicChangeError(reason)
    now = utc_now()
    # One statement, however many punches: this runs under the audit lock.
    session.flush()
    session.execute(
        update(Item)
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
        .values(
            # A pending punch keeps its notes; a punch to look at starts afresh.
            result_code=case((Item.state == "NEEDS_REVIEW", null()), else_=Item.result_code),
            state="PENDING",
            attempt_count=0,
            settled_at=None,
            updated_at=now,
        )
        .execution_options(synchronize_session=False)
    )
    for loaded in list(session.identity_map.values()):
        if isinstance(loaded, Item) and loaded.job_id == job.id:
            session.expire(loaded)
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


def _fate(job: Job, session: Session | None) -> str:
    """What became of a change a newer one replaced.

    CARRIED: a newer change the operator decided to correct finishes it.
    WAITING: the newer change that would finish it waits for a decision.
    OTHER_PERSON: the change that stopped it says a different person now
    uses the ID.
    OTHER_PERSON_LATER: something else stopped it (a pause, changes nobody
    answered), and a later change of the same terminal user ID says a
    different person now uses the ID.
    OTHER_PERSON_EARLIER: something else stopped it, and the ID is now with a
    person an earlier "a different person" answer keeps apart from these
    punches (the ID went back to the person who had it before that answer).
    OTHER_ID: the user's place on the machine was given to another user ID.
    DROPPED: nothing finishes it (it, or a change between it and the newest
    one, was never decided, was paused, or does not follow on).

    The whole chain of replacements is followed, not only the next change: a
    change that took this one over may itself have been replaced by one that
    did not. Whose punches it left is read from every answer given for the
    terminal user ID, not only from that chain (``_different_person``): Past
    CNICs would move them to the person who has the ID now. Only DROPPED
    ("use Past CNICs") and the three OTHER_PERSON fates ("do not") make the
    card speak of Past CNICs (``_superseded_text``).
    """
    older, seen = job, {job.id}
    stopped_by_it = False
    while session is not None:
        newer = session.get(Job, older.superseded_by_id) if older.superseded_by_id else None
        if newer is None or newer.id in seen:
            break
        seen.add(newer.id)
        if newer.user_id != older.user_id:
            return "OTHER_ID"
        if newer.decision == "KEEP":
            stopped_by_it = True
            break
        # The very same change, started from the other board of this machine.
        same = older is job and _same_terminal_user(older, newer.user_id, newer.terminal_serial) and (
            newer.old_cnic_lookup_hash, newer.new_cnic_lookup_hash, newer.punch_sources or []
        ) == (job.old_cnic_lookup_hash, job.new_cnic_lookup_hash, job.punch_sources or [])
        if not same and not _took_over(newer, older):
            break
        if newer.status != "SUPERSEDED":
            return "WAITING" if newer.decision == "PENDING" else "CARRIED"
        older = newer
    if session is not None:
        different, later = _different_person(job, session)
        if different:
            if stopped_by_it:
                return "OTHER_PERSON"
            return "OTHER_PERSON_LATER" if later else "OTHER_PERSON_EARLIER"
    return "DROPPED"


def _answered_at(change: Job) -> tuple[datetime, int]:
    """When the operator gave this change its answer (the row ID breaks a tie)."""
    moment = change.decided_at or change.created_at
    return (ensure_utc(moment) if moment else datetime.min.replace(tzinfo=timezone.utc), change.id)


class _People:
    """Who is who among the CNICs of one terminal user ID, by the operator's own answers.

    "Same person" (a decided correction, also one started under Past CNICs)
    puts the CNICs it moves away from and its new CNIC together. "A different
    person now uses this ID" keeps its old and its new CNIC apart. The
    answers are read newest first, and one that a newer answer contradicts
    is left out: "same person" back to a CNIC after "a different person"
    undoes it (that answer was a slip), and "a different person" in the edit
    dialog after "same person" on the card stands (when the two disagree,
    nothing more is moved).
    """

    def __init__(self, changes: list[Job]) -> None:
        self._parent: dict[str, str] = {}
        self._apart: list[tuple[str, str]] = []
        for change in sorted(changes, key=_answered_at, reverse=True):
            new = change.new_cnic_lookup_hash
            if change.decision == "UPDATE":
                for old in (change.old_cnic_lookup_hash, *_coverage(change)):
                    if not self.apart(old, new):
                        self._join(old, new)
            elif change.decision == "KEEP" and not self.same(change.old_cnic_lookup_hash, new):
                self._apart.append((change.old_cnic_lookup_hash, new))

    def _root(self, value: str) -> str:
        while self._parent.get(value, value) != value:
            value = self._parent[value]
        return value

    def _join(self, one: str, other: str) -> None:
        one, other = self._root(one), self._root(other)
        if one != other:
            self._parent[one] = other

    def same(self, one: str, other: str) -> bool:
        return self._root(one) == self._root(other)

    def apart(self, one: str, other: str) -> bool:
        """True when the answers say these two CNICs are two different people."""
        roots = {self._root(one), self._root(other)}
        return len(roots) == 2 and any(
            {self._root(first), self._root(second)} == roots for first, second in self._apart
        )


def _changes_of_this_id(session: Session, job: Job) -> list[Job]:
    """Every change of this terminal user ID on this terminal, this one included.

    The same terminal is what Past CNICs reads (``_terminal_punches``): the
    same serial, or the same board when this change has no serial. A change
    of the same saved row counts as well, also when the board's serial
    changed between the two. Not a correction of another machine's punches:
    that answer was given for those punches, not for this terminal's.
    """
    terminal = (
        Job.terminal_serial == job.terminal_serial
        if job.terminal_serial
        else Job.zkt_device_id == job.zkt_device_id
    )
    return [
        change
        for change in session.scalars(
            select(Job).where(
                Job.user_id == job.user_id,
                or_(Job.device_user_id == job.device_user_id, terminal),
            )
        ).all()
        if change.id == job.id or not change.punch_sources
    ]


def _cnic_now(session: Session, job: Job) -> str | None:
    """The CNIC (lookup hash) the change's terminal user ID has today on its saved row.

    None when the row holds another user ID by now (the UID slot was handed
    on), or the person is no longer on the machine.
    """
    user = session.get(DeviceUser, job.device_user_id)
    if user is None or user.user_id != job.user_id or user.lifecycle_state != "ACTIVE":
        return None
    return user.cnic_lookup_hash or None


def _different_person(job: Job, session: Session) -> tuple[bool, bool]:
    """Would Past CNICs move this change's punches to someone else?

    The second value: "a different person now uses this ID" was answered
    after this change (a later change of the same terminal user ID ended
    KEPT; KEPT goes with KEEP and is final, so rows written by any version
    read the same).

    Read from every answer given for this terminal user ID on this terminal
    (``_changes_of_this_id``). True when

    - by those answers (``_People``), a CNIC this change moves away from
      belongs to another person than the CNIC the ID has now. That holds both
      ways: "a different person" answered after this change, and one
      answered before it when the ID went back to the person who had it
      then (to that very CNIC, or to one a "same person" answer ties to it).
      It also holds when "a different person" in the edit dialog stopped
      this very correction decided "same person" on the card;
    - or "a different person" was answered after this change, and nothing
      ties these punches to the person who has the ID now: they belong to
      whoever had the ID before that answer. Only a decided correction is
      let off: while the ID carries again the very CNIC it was moving its
      punches to, and the answers do not keep that CNIC apart from them (the
      answer was undone: "same person" back to that CNIC, or the ID went
      back to that person), Past CNICs moves them exactly where the operator
      had decided they go. A change nobody decided is not let off: nobody
      said whose punches those are.

    The card (``_fate``) and the "needs a look" list (``_never_started_left``)
    both ask this, so they cannot disagree.
    """
    changes = _changes_of_this_id(session, job)
    later = any(change.id > job.id and change.status == "KEPT" for change in changes)
    holder = _cnic_now(session, job)
    if holder is not None:
        people = _People(changes)
        moved_from = {job.old_cnic_lookup_hash, *_coverage(job)} - {holder}
        if any(people.apart(value, holder) for value in moved_from):
            return True, later
    back = job.decision == "UPDATE" and holder == job.new_cnic_lookup_hash and not any(
        # Answered on the other board of this machine, whose list has the next
        # person already: this board's list is only older, nothing went back.
        change.id > job.id
        and change.status == "KEPT"
        and change.device_user_id != job.device_user_id
        and change.new_cnic_lookup_hash != holder
        and _cnic_now(session, change) == change.new_cnic_lookup_hash
        for change in changes
    )
    return later and not back, later


# What stopped a change whose punches belong to someone else than the person
# who has the ID now (``_fate``).
OTHER_PERSON_LEAD = {
    "OTHER_PERSON": (
        "A newer CNIC change says a different person now uses this ID, so this one stopped."
    ),
    "OTHER_PERSON_LATER": (
        "A newer CNIC change replaced this one, "
        "and a later one says a different person now uses this ID."
    ),
    "OTHER_PERSON_EARLIER": (
        "A newer CNIC change replaced this one, "
        "and an earlier one says the person who has this ID now is a different person."
    ),
}


def _superseded_text(job: Job, session: Session | None) -> str:
    """What became of a change a newer one replaced: carried on, or left as it was."""
    fate = _fate(job, session)
    if fate == "CARRIED":
        return "A newer CNIC change for this person took over."
    if fate == "WAITING":
        return "A newer CNIC change for this person took over. It is waiting for your decision."
    decided, started = job.decision == "UPDATE", job.frozen_at is not None
    left = _left(job, session) if decided and started else 0
    nothing_left = not left if decided and started else _none_under_old_cnic(job, session)
    theirs = session is not None and _given_to_another(session, job)
    unchecked = 0
    if decided and started and fate == "DROPPED" and not theirs:
        unchecked = _unchecked(job, session)
    if decided and started:
        what = f"{_count(left)} {'stays' if left == 1 else 'stay'} under the old CNIC."
    else:
        what = "Its punches stay under the old CNIC."
    if fate == "OTHER_ID":
        lead = (
            "This user ID's place on the machine was given to another user ID, "
            "so this change stopped."
        )
        return lead if nothing_left else f"{lead} {what}"
    if nothing_left and not unchecked:
        # No punch, so no word about punches: only what stopped it.
        return OTHER_PERSON_LEAD.get(
            fate, "A newer CNIC change for this person replaced this one."
        )
    if fate in OTHER_PERSON_LEAD:
        # The person who has the ID now is someone else. "Past CNICs" would
        # move these punches to that person, so it is never the way here.
        lead = OTHER_PERSON_LEAD[fate]
        warning = (
            "They belong to the person who had this ID before. "
            "Do not use Past CNICs for them: it would move them to the person who has the ID now."
        )
        if decided and started:
            # A request whose answer never arrived may have moved some: the
            # dashboard and Oracle may differ. Listed under "needs a look"
            # (``_left_behind_now``) until those punches are corrected.
            return (
                f"{lead} {what} Oracle may already hold the new CNIC for some of them. "
                f"{warning} Ask IT to correct them for the person who had this ID before, "
                "in the dashboard and in Oracle."
            )
        # Nothing was sent to Oracle for them. Not listed: nothing is needed.
        return (
            f"{lead} {what} {warning} Leave them as they are. "
            "If they still have to be corrected for the person who had this ID before, ask IT."
        )
    if theirs:
        # Past CNICs refuses these punches for the same reason. Those of a change
        # that had started stay under "needs a look" (``_left_behind_now``).
        maybe = (
            " Oracle may already hold the new CNIC for some of them. Ask IT to look at them."
            if started else ""
        )
        return (
            "A newer CNIC change for this person replaced this one. "
            f"{what} {WAIT_TEXT['DIFFERENT_PERSON']}{maybe}"
        )
    if decided and started:
        if unchecked:
            more = (
                f"{_count(unchecked).replace(' ', ' more ')} "
                f"{'was' if unchecked == 1 else 'were'} not checked in Oracle."
            )
            what = f"{what} {more}" if left else more
        them = "it" if unchecked == 1 and not left else "them"
        return (
            "A newer CNIC change for this person replaced this one. "
            f"{what} Use Past CNICs to correct {them}."
        )
    before = "it started" if decided else "it was decided"
    return (
        f"A newer CNIC change for this person replaced this one before {before}. "
        f"{what} Use Past CNICs to correct them."
    )


def _left(job: Job, session: Session | None) -> int:
    """How many punches a replaced change chose and did not correct, and that
    still carry the CNIC it saw (nobody corrected them since). Its check items
    were never known to be under that CNIC, so they do not count."""
    left = int(job.remaining or 0)
    if not left or session is None:
        return left
    return int(
        session.scalar(
            select(func.count(Item.id))
            .join(AttendanceEvent, AttendanceEvent.id == Item.attendance_event_id)
            .where(
                Item.job_id == job.id,
                Item.state == "PENDING",
                not_(_pending_check()),
                AttendanceEvent.cnic_lookup_hash == Item.before_cnic_lookup_hash,
            )
        )
        or 0
    )


def _unchecked(job: Job, session: Session | None) -> int:
    """How many check items a replaced change left that Oracle was not asked about since.

    Not one whose punch was given another CNIC since. None when a later
    correction of the same punches from the same old CNIC has started (it asks
    about them, and its own card says what it left), or when the person has
    the old CNIC again.
    """
    if session is None:
        return 0
    count = int(
        session.scalar(
            select(func.count(Item.id))
            .join(AttendanceEvent, AttendanceEvent.id == Item.attendance_event_id)
            .where(
                Item.job_id == job.id,
                _pending_check(),
                or_(
                    AttendanceEvent.cnic_lookup_hash.is_(None),
                    AttendanceEvent.cnic_lookup_hash == job.new_cnic_lookup_hash,
                ),
            )
        )
        or 0
    )
    if not count or _cnic_now(session, job) == job.old_cnic_lookup_hash:
        return 0
    later = session.scalars(
        select(Job).where(
            Job.id > job.id,
            Job.frozen_at.is_not(None),
            Job.user_id == job.user_id,
            or_(
                Job.device_user_id == job.device_user_id,
                and_(
                    Job.terminal_serial.is_not(None), Job.terminal_serial == job.terminal_serial
                ),
            ),
        )
    ).all()
    asked = any(
        job.old_cnic_lookup_hash in _coverage(change) and sources_of(change) == sources_of(job)
        for change in later
    )
    return 0 if asked else count


def _left_behind_now(never_started: list[int]):
    """SQL: a replaced change marked LEFT_BEHIND that still has punches left today.

    One that had started: a punch it chose and did not correct still carries
    the CNIC it saw. Once those punches are corrected (by hand, under Past
    CNICs) it is no longer listed. It stays listed also after "a different
    person now uses this ID": it was frozen in the step that sends its first
    request, so Oracle may already hold the new CNIC for some of its punches
    (an answer that never arrived leaves no trace on them); its card says to
    ask IT.

    One that never started: ``never_started``, the ones
    ``_never_started_listed`` found (``_never_started_left`` says which).
    """
    punch = AttendanceEvent.__table__.alias("left_punch")
    item = Item.__table__.alias("left_item")
    chosen = (
        select(literal(1))
        .select_from(item.join(punch, punch.c.id == item.c.attendance_event_id))
        .where(
            item.c.job_id == Job.id,
            item.c.state == "PENDING",
            not_(_pending_check(item.c)),
            punch.c.cnic_lookup_hash == item.c.before_cnic_lookup_hash,
        )
        .exists()
    )
    return and_(
        Job.status == "SUPERSEDED",
        Job.wait_code == LEFT_BEHIND,
        or_(
            and_(Job.frozen_at.is_not(None), chosen),
            and_(Job.frozen_at.is_(None), Job.id.in_(never_started)),
        ),
    )


def _never_started_left(session: Session, job: Job) -> bool:
    """A replaced correction that never started still has punches to look at.

    A punch of its terminal user is still under its old CNIC, from its start
    date when it has one (the punches before it were never its own), and
    that is not the CNIC the person has today (after a change back those
    punches are where they belong; nothing was ever sent for them). Once
    those punches are corrected (under Past CNICs, with that start date) it
    is no longer listed.

    Not listed either when Past CNICs would move its punches to someone else
    (``_different_person``): nothing was sent to Oracle for it, its punches
    belong to the earlier person, and Past CNICs, the only thing that would
    take it off the list, is the one thing its card forbids. Nor when Past
    CNICs refuses them (``_given_to_another``).
    """
    return (
        not _none_under_old_cnic(job, session)
        and not _different_person(job, session)[0]
        and not _given_to_another(session, job)
    )


def _none_under_old_cnic(job: Job, session: Session | None) -> bool:
    """True when a replaced change that never started has nothing left to correct.

    Its punches were corrected since (by the newer change, or by hand under
    Past CNICs), or the person has the old CNIC again and they are where they
    belong. The card (``_superseded_text``) and the "needs a look" list
    (``_never_started_left``) both ask this, so they cannot disagree.
    """
    if session is None:
        return False
    if _cnic_now(session, job) == job.old_cnic_lookup_hash:
        return True
    punches = [
        AttendanceEvent.cnic_lookup_hash == job.old_cnic_lookup_hash,
        AttendanceEvent.cnic_encrypted.is_not(None),
        _source_punches(job),
    ]
    if job.from_date is not None:  # The same first day as its own punches (``job_punches``).
        punches.append(AttendanceEvent.device_event_time >= _pakistan_day_start(job.from_date))
    return session.scalar(select(AttendanceEvent.id).where(*punches).limit(1)) is None


def _never_started_listed(session: Session) -> list[int]:
    """The replaced corrections that never started and are listed under "needs a look".

    Asked one by one (``_never_started_left``): there are few, and whose
    punches they left is read from the answers of their terminal user ID.
    """
    candidates = session.scalars(
        select(Job)
        .where(
            Job.status == "SUPERSEDED",
            Job.wait_code == LEFT_BEHIND,
            Job.frozen_at.is_(None),
        )
        .order_by(Job.id)
    ).all()
    return [job.id for job in candidates if _never_started_left(session, job)]


def _still_left_behind(session: Session, job: Job) -> bool:
    """True when this change is listed under "needs a look" as left behind (``_left_behind_now``)."""
    if job.status != "SUPERSEDED" or job.wait_code != LEFT_BEHIND:
        return False
    if job.frozen_at is None:
        return _never_started_left(session, job)
    return session.scalar(select(Job.id).where(Job.id == job.id, _left_behind_now([]))) is not None


def _earlier_correction_dropped(job: Job, session: Session | None) -> bool:
    """True when a correction the operator had decided ends at ``job`` without
    being part of it, and is listed under "needs a look".

    The changes between the two were never decided (or the correction was
    paused), so answering ``job`` does not finish that correction. The card
    of ``job`` says where it is listed, so only one that is listed counts.
    """
    if session is None or job.id is None:
        return False
    marked = session.scalars(
        select(Job).where(
            Job.device_user_id == job.device_user_id,
            Job.id < job.id,
            Job.status == "SUPERSEDED",
            Job.wait_code == LEFT_BEHIND,
        )
    ).all()
    for dropped in marked:
        if not _same_terminal_user(dropped, job.user_id, job.terminal_serial):
            continue  # Another user ID had this place on the machine before.
        older, seen = dropped, {dropped.id}
        while older.superseded_by_id and older.superseded_by_id not in seen:
            newer = session.get(Job, older.superseded_by_id)
            if newer is None:
                break
            if newer.id == job.id:
                if _still_left_behind(session, dropped):
                    return True
                break
            seen.add(newer.id)
            older = newer
    return False


def _on_hold(job: Job) -> bool:
    """Waiting for something on the dashboard or the machine, not for Oracle."""
    return job.status == "WAITING_ORACLE" and (
        job.wait_code in HOLD_CODES or job.wait_code == "DASHBOARD_ERROR"
    )


def _nothing_for_past_cnics(job: Job, session: Session | None) -> bool:
    """The punches under this change's old CNIC are not ones "Past CNICs…" should move.

    - A correction from that CNIC has a start date: the user ID was somebody
      else's before that day, and those punches stay under it on purpose.
    - The person has that CNIC again (then they are where they belong), or a
      different person has the user ID now: Past CNICs would open for that person.
    - Somebody with another name has that CNIC on a machine today: they may be
      that person's own.
    """
    if job.from_date is not None or any(_coverage(job).values()):
        return True
    return session is not None and (
        _cnic_now(session, job) == job.old_cnic_lookup_hash
        or _has_start_date(job, session)
        or _different_person(job, session)[0]
        or _old_cnic_in_use(job, session)
    )


def _has_start_date(job: Job, session: Session) -> bool:
    """Was a start date given for this old CNIC of this user ID, by any correction?"""
    return session.scalar(
        select(Job.id)
        .where(
            Job.decision == "UPDATE",
            Job.from_date.is_not(None),
            Job.old_cnic_lookup_hash == job.old_cnic_lookup_hash,
            Job.user_id == job.user_id,
            or_(
                Job.device_user_id == job.device_user_id, Job.terminal_serial == job.terminal_serial
            ),
        )
        .limit(1)
    ) is not None


def _old_cnic_in_use(job: Job, session: Session) -> bool:
    """Does somebody with another name have the old CNIC on a machine today?

    The rule by which Past CNICs blocks such punches (OLD_CNIC_IN_USE).
    """
    from zk_add.cnic_change_groups import _same_name

    user = _holder(session, job)
    others = session.scalars(
        select(DeviceUser).where(
            DeviceUser.cnic_lookup_hash == job.old_cnic_lookup_hash,
            DeviceUser.lifecycle_state == "ACTIVE",
            DeviceUser.id != (user.id if user is not None else job.device_user_id),
        )
    ).all()
    return any(
        user is None or not _same_name(
            other.display_name, user, _readable(user.cnic_encrypted), _readable(job.old_cnic_encrypted)
        )
        for other in others
    )


def _left_rows(job: Job, session: Session | None) -> int | None:
    """How many punches Oracle still has under the old CNIC, for the screens.

    None when it is not known, when it is nothing for the person of this card,
    or when they can all be the punches the card lists as needing a look.
    """
    if job.oracle_left_rows and (
        job.oracle_left_rows <= int(job.needs_review or 0) or _nothing_for_past_cnics(job, session)
    ):
        return None
    return job.oracle_left_rows


def _left_in_oracle(job: Job, left_rows: int | None) -> int:
    """How many punches left in Oracle (``_left_rows``) the card of a finished change speaks about.

    0 when there is nothing to tell the operator: Oracle was not asked yet or
    has none, or HR has an employee with that CNIC (they may be that
    employee's own).
    """
    if job.status not in FINISHED or job.old_cnic_in_hr is not False:
        return 0
    return int(left_rows or 0)


def _left_text(left: int, attention: int = 0) -> str:
    """The sentence a finished card gets while Oracle has punches left. Empty for none.

    ``attention``: the punches the same card lists as needing a look.
    """
    if not left:
        return ""
    if left == 1:
        return (
            " Oracle still has 1 punch under the old CNIC that this correction did not cover. "
            "Open Past CNICs… to see whether the dashboard knows it. If it does not, ask HR."
        )
    return (
        f" Oracle still has {_count(left)} under the old CNIC"
        + (". Some of them may be the punches that need a look." if attention
           else " that this correction did not cover.")
        + " Open Past CNICs… to see which of them the dashboard knows. Ask HR about the others."
    )


def _detail_text(
    job: Job, shared: dict | None, session: Session | None = None, *, in_conflict: bool = False,
    checking: int = 0, left: int = 0,
) -> str:
    """``checking``: punches Oracle is only asked about. ``left``: see ``_left_in_oracle``."""
    counts = _counts(job)
    total, done = counts["total"], counts["updated"] + counts["already"]
    progress = f"{done} of {_count(total)} corrected in Oracle."
    if checking and not counts["remaining"]:
        # Only check items are left: punches Oracle is asked about to be sure.
        progress = (
            f"{progress} {_count(checking).replace(' ', ' more ')} to check in Oracle."
            if total
            else f"{_count(checking)} of this person to check in Oracle."
        )
    status = job.status
    if status == "AWAITING_DECISION":
        if job.source == "OPERATOR_EDIT":
            # The edit carried no choice for past attendance (a screen that
            # does not ask for one), so nothing is moved before it is made.
            text = "The CNIC was changed in the dashboard without a choice for past attendance."
        else:
            text = "The CNIC was changed on the machine."
        if in_conflict:
            return f"{text} {WAIT_TEXT['CNIC_CHANGE_DUPLICATE_CNIC']}"
        text += " Choose what to do with past attendance."
        if len(_coverage(job)) > 1:
            # The operator decides this, too, with "Same person".
            text += (
                " An earlier correction for this person was not finished. "
                "Choosing the same person also finishes it."
            )
        if _earlier_correction_dropped(job, session):
            text += (
                " An earlier correction for this person stopped before it finished "
                "and is not part of this decision. It is listed under the changes that need a look."
            )
        return text
    if status == "QUEUED":
        when = "when Oracle is ready" if shared else "shortly"
        text = f"Past attendance will be corrected {when}."
        if len(_coverage(job)) > 1:
            text += " This also finishes an earlier correction for this person."
        return text
    if status == "RUNNING":
        return progress
    if _on_hold(job):
        reason = job.wait_message or WAIT_TEXT.get(job.wait_code or "", "")
        if job.wait_code == "DASHBOARD_ERROR":
            return f"{reason} It will try again by itself."
        return (
            f"{reason} Past attendance is not corrected meanwhile. "
            "The dashboard checks again by itself."
        )
    if status == "WAITING_ORACLE":
        if job.wait_code in MANUAL_WAIT_CODES:
            return f"{progress} Press Try again now when the problem is fixed."
        return f"{progress} The dashboard will try again by itself."
    if status == "PAUSED":
        return progress if job.frozen_at else "It had not started yet."
    if status == "COMPLETED":
        text = f"{_count(done)} corrected in Oracle."
        if not total and left:
            text = "This correction found no punch to move here."
        elif not total:
            text = "No past punches needed correcting."
        elif counts["not_sent_yet"]:
            text += f" {_count(counts['not_sent_yet'])} not sent yet will go with the new CNIC."
        return text + _left_text(left)
    if status == "COMPLETED_WITH_ATTENTION":
        text = f"{progress} {_count(counts['attention'])} need{'s' if counts['attention'] == 1 else ''} a look."
        return text + _left_text(left, counts["attention"])
    if status == "KEPT":
        return "Past attendance stays under the old CNIC."
    return _superseded_text(job, session)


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
    if user is not None and user.user_id != job.user_id:
        # The saved row holds another user ID by now (the UID slot was handed
        # on). That is another person: the card keeps the name it was recorded with.
        user = None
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
    if job.needs_review and session is not None and _only_sending_left(session, job):
        # It would have finished without those: its own punches do not wait for them.
        can_reopen = _can_ask_again(session, job)
    # A CNIC another person on the machine also has cannot be decided yet.
    in_conflict = (
        status == "AWAITING_DECISION"
        and session is not None
        and user is not None
        and _in_cnic_conflict(session, user)
    )
    counts = _counts(job)
    left_rows = _left_rows(job, session)
    left = _left_in_oracle(job, left_rows)
    if _on_hold(job):
        status_text = "On hold"
    elif left:
        moved = counts["updated"] + counts["already"] + counts["not_sent_yet"]
        status_text = LEFT_IN_ORACLE_TEXT if moved else NOTHING_CORRECTED_TEXT
    else:
        status_text = STATUS_TEXT["WAITING_ORACLE"] if shared else STATUS_TEXT.get(status, status)
    if status == "SUPERSEDED" and counts["remaining"]:
        # Punches the newer change took over are counted there. Of the others,
        # only those still under the old CNIC today (the same two answers as the sentence).
        counts["remaining"] = 0 if _fate(job, session) == "CARRIED" else _left(job, session)
    # Punches Oracle is only asked about; not part of any other number.
    counts["checking"] = _checking(job, session)
    new_in_hr = job.new_cnic_in_hr
    if new_in_hr is False and status not in UNFINISHED and session is not None and session.scalar(
        select(Item.id)
        .join(AttendanceEvent, AttendanceEvent.id == Item.attendance_event_id)
        .where(
            Item.job_id == job.id,
            not_(_pending_check()),
            AttendanceEvent.cnic_lookup_hash == job.new_cnic_lookup_hash,
        )
        .limit(1)
    ) is None:
        new_in_hr = None  # Its punches carry another CNIC by now: HR need not add this one.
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
        # Full CNICs; the field names are older than the rule that shows them.
        "old_cnic_masked": shown_cnic(
            job.old_cnic_encrypted, job.old_cnic_last4, job.old_cnic_lookup_hash
        ),
        "new_cnic_masked": shown_cnic(
            job.new_cnic_encrypted, job.new_cnic_last4, job.new_cnic_lookup_hash
        ),
        "source": job.source,
        "status": status,
        "status_text": status_text,
        "detail_text": _detail_text(
            job, shared, session, in_conflict=in_conflict, checking=counts["checking"], left=left
        ),
        "decision": job.decision,
        "decided_by": job.decided_by,
        "decided_at": _iso(job.decided_at),
        "from_date": job.from_date.isoformat() if job.from_date else None,
        "counts": counts,
        "progress_percent": _progress_percent(job),
        "oracle": {
            "new_cnic_in_hr": new_in_hr,
            "old_cnic_in_hr": job.old_cnic_in_hr,
            "old_employee_days": int(job.old_employee_days or 0),
            "left_rows": left_rows,
            "left_checked_at": _iso(job.oracle_left_checked_at),
        },
        "waiting": waiting,
        "created_at": _iso(job.created_at),
        "created_by": job.created_by,
        "started_at": _iso(job.started_at),
        "finished_at": _iso(job.finished_at),
        "updated_at": _iso(job.updated_at),
        "can": {
            "decide": status == "AWAITING_DECISION" and not in_conflict,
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


def _cursor(value: object) -> int | None:
    """A page cursor as the row ID it stands for; anything else is refused."""
    if value is None or value == "":
        return None
    try:
        number = int(str(value))
    except ValueError as exc:
        raise CnicChangeError("CNIC_CHANGE_INVALID_CURSOR") from exc
    if not 0 <= number <= MAX_CURSOR:
        raise CnicChangeError("CNIC_CHANGE_INVALID_CURSOR")
    return number


def _connector_pk(session: Session, connector_id: str | None) -> int | None:
    if not connector_id or "\x00" in str(connector_id):  # No device has such an ID.
        return None
    return session.scalar(select(Connector.id).where(Connector.connector_id == str(connector_id)))


def _of_machine(session: Session, connector_id: str | None):
    """The condition for every change of this board's machine; None for an unknown board.

    A main device and its -DUP backup read the same machine, and a change is
    recorded once, from the board that saw it first (``_record``). So both
    pages show both boards' changes. The serial leaves out what the other
    board recorded on a machine it was connected to before.
    """
    from zk_add.redundancy import partner_ids

    connector_pk = _connector_pk(session, connector_id)
    if connector_pk is None:
        return None
    own = Job.connector_id == connector_pk
    connector = session.get(Connector, connector_pk)
    partners = partner_ids(session, connector)
    serial = connector.zkt_device.serial if partners and connector.zkt_device else None
    if not serial:
        return own
    return or_(own, and_(Job.connector_id.in_(partners), Job.terminal_serial == serial))


def _state_filter(state: str, session: Session):
    if state == "active":
        return Job.status.in_(UNFINISHED)
    if state == "awaiting":
        return Job.status == "AWAITING_DECISION"
    if state == "attention":
        return or_(
            and_(Job.needs_review > 0, Job.status.not_in(("SUPERSEDED", "KEPT"))),
            # A correction the operator had decided, replaced by a change that
            # does not finish it, with punches still not corrected.
            _left_behind_now(_never_started_listed(session)),
        )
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
    after = _cursor(cursor)
    statement = select(Job).order_by(Job.id.desc()).limit(limit + 1)
    if connector_id:
        machine = _of_machine(session, connector_id)
        if machine is None:
            return {"items": [], "next_cursor": None}
        statement = statement.where(machine)
    condition = _state_filter(state, session)
    if condition is not None:
        statement = statement.where(condition)
    if after is not None:
        statement = statement.where(Job.id < after)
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
        machine = _of_machine(session, connector_id)
        scope.append(Job.id == -1 if machine is None else machine)
    counts = {}
    for name in ("active", "awaiting", "attention"):
        counts[name] = int(
            session.scalar(select(func.count(Job.id)).where(_state_filter(name, session), *scope))
            or 0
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
    after = _cursor(cursor)
    if after is not None:
        statement = statement.where(Item.id > after)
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


def unfinished_job(session: Session, user: DeviceUser) -> Job | None:
    """The user's change that has not finished yet, if there is one.

    Only a change of this user ID: the saved row may have held another user
    ID before (a UID slot handed on), and that person's change is not theirs.
    """
    own = session.scalar(
        select(Job)
        .where(
            Job.device_user_id == user.id,
            Job.user_id == user.user_id,
            Job.status.in_(UNFINISHED),
        )
        .order_by(Job.id.desc())
        .limit(1)
    )
    zkt = session.get(ZKTDevice, user.zkt_device_id) if own is None else None
    connector = session.get(Connector, zkt.connector_id) if zkt is not None else None
    if connector is None:
        return own
    # The same person's change, recorded from the main or backup board of this machine.
    # Not one that has not started, or was paused, and is about the punches under
    # the CNIC this board's list still has: a new CNIC saved here is about those very punches.
    partners = _partner_jobs(session, connector, zkt, user, lock=False)
    return next(
        (
            job for job in partners
            if job.status in UNFINISHED
            and (
                (job.frozen_at is not None and job.status != "PAUSED")
                or set(_coverage(job)) != {user.cnic_lookup_hash}
            )
        ),
        None,
    )


# "Past CNICs…" and the counts of the edit dialog live in zk_add/cnic_change_groups.py,
# which builds on this module. Their names still work from here.
_IN_GROUPS = frozenset({"user_preview", "past_cnics", "start_manual"})


def __getattr__(name: str):
    if name in _IN_GROUPS:
        from zk_add import cnic_change_groups

        return getattr(cnic_change_groups, name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


# --------------------------------------------------------------------------
# Two questions other parts of the dashboard ask
# --------------------------------------------------------------------------


def record_changes_seen_late(
    session: Session, *, connector: Connector, actor: str, skip: tuple[int, ...] | set[int] = ()
) -> None:
    """At a stable, complete user list: a person who no longer has the CNIC an
    unfinished change corrects to.

    The user list hook records a change when it sees the CNIC differ from the
    row it had. But the row is also updated by a list that is not stable or
    not complete, and when a CNIC is removed and later added again; neither
    records a change. The unfinished change would then go on moving punches
    to a CNIC the person no longer has. Here that later CNIC is recorded as a
    change of its own (from the unfinished change's CNIC to the person's CNIC
    of today), so the usual rules apply: the older change is replaced and the
    operator is asked. ``skip`` are the users this list already recorded.

    Called inside the user list transaction: no commit, and it never raises
    for a fault of its own.
    """
    # What the user list already changed goes to the database first, so an
    # error in that update is not mistaken for one in this look-up.
    session.flush()
    try:
        with session.begin_nested():
            rows = session.execute(
                select(Job, DeviceUser)
                .join(DeviceUser, DeviceUser.id == Job.device_user_id)
                .where(
                    Job.connector_id == connector.id,
                    Job.status.in_(UNFINISHED),
                    # The row may hold another user ID by now (the UID slot was
                    # handed on). That is another person, not this person's CNIC
                    # changing: nothing is recorded and the change goes on hold.
                    DeviceUser.user_id == Job.user_id,
                    DeviceUser.lifecycle_state == "ACTIVE",
                    DeviceUser.cnic_lookup_hash.is_not(None),
                    DeviceUser.cnic_lookup_hash != Job.new_cnic_lookup_hash,
                )
                .order_by(Job.id)
            ).all()
    except Exception as exc:
        logger.error(
            "CNIC change could not look for changes seen late error=%s", type(exc).__name__
        )
        return
    for job, user in rows:
        if user.id in skip:
            continue
        record_change(
            session,
            user=user,
            old_cnic_encrypted=job.new_cnic_encrypted,
            old_cnic_lookup_hash=job.new_cnic_lookup_hash,
            old_cnic_last4=job.new_cnic_last4,
            source="TERMINAL",
            actor=actor,
            decision="PENDING",
        )


def explains_older_cnic(session: Session, event: AttendanceEvent, observed_hash: str) -> bool:
    """True when a CNIC change is why this punch no longer carries ``observed_hash``.

    A terminal's own record of a punch keeps the CNIC the person had when
    punching. When that record is read again after a CNIC change moved the
    punch, the two differ. That is not a conflict between two sources: it is
    the old CNIC of a punch this dashboard corrected. True only when a change
    moved this punch away from exactly that CNIC, and a change gave it the
    CNIC it carries now. One read by the punch's ID, in a savepoint: a fault
    of this read never breaks the saving of the terminal's record around it
    (the answer is then False, which is how such a reading was always judged).
    """
    # What the caller already changed goes to the database first, so an error
    # in that is not mistaken for one in this read.
    session.flush()
    try:
        with session.begin_nested():
            moves = session.execute(
                select(Item.before_cnic_lookup_hash, Job.new_cnic_lookup_hash)
                .join(Job, Job.id == Item.job_id)
                .where(Item.attendance_event_id == event.id, Item.state.in_(MOVED_STATES))
            ).all()
    except Exception as exc:
        logger.warning(
            "CNIC change history of a punch could not be read error=%s", type(exc).__name__
        )
        return False
    return any(before == observed_hash for before, _new in moves) and any(
        new == event.cnic_lookup_hash for _before, new in moves
    )
