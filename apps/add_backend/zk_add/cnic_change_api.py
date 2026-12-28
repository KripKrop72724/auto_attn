"""CNIC change: the administrator routes (docs/cnic-change.md, "API").

The routes are thin; zk_add/cnic_change.py does the work, and
zk_add/cnic_change_groups.py for "Past CNICs…" and the edit dialog's counts
(docs/cnic-change-leftovers.md).

* Every route needs an administrator session. Every route that changes
  something also needs the CSRF token and an idempotency key, and is audited.
  There is no password step (one click, by the owner's rule).
* A full CNIC only ever arrives in a POST body and is never put in a URL.
  Answers show CNICs in full (the owner's rule: nothing is hidden from a
  signed-in operator); audit rows and logs still carry masked CNICs only.
* A refusal answers {"detail": {"code", "message"}} with a plain sentence.
* Oracle is asked with a short wait. When it cannot be asked, the answer says
  "not known" (null); a screen never fails because Oracle is down.

web.py builds the router with its own session, CSRF and device look-up
functions, so these routes behave like every other dashboard route.
"""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import date
import logging
import time
from typing import Callable, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from zk_add import cnic_change as cc
from zk_add import cnic_change_groups as groups
from zk_add.crypto import cnic_lookup, format_cnic, normalize_cnic
from zk_add.db import database_busy
from zk_add.models import CnicChangeJob, Connector, DeviceUser, ZKTDevice
from zk_add.realtime import browser_events
from zk_add.security import AdminContext
from zk_add.service import find_terminal_cnic_claims


logger = logging.getLogger(__name__)

# How long a screen waits for Oracle before it is told "not known".
ORACLE_ANSWER_SECONDS = 5.0
# After Oracle did not answer in time, it is not asked again for this long.
ORACLE_PAUSE_SECONDS = 30.0
# Tests put an in-process Oracle here. None: the real Oracle address.
ORACLE_TRANSPORT = None
_oracle_gave_up_at: float | None = None

# Refusals are 409 unless listed here.
_STATUS = {
    "CNIC_CHANGE_NOT_FOUND": 404,
    "CNIC_CHANGE_USER_NOT_FOUND": 404,
    "CNIC_CHANGE_DEVICE_NOT_FOUND": 404,
    "CNIC_INVALID": 422,
    "CNIC_CHANGE_INVALID_ACTION": 422,
    "CNIC_CHANGE_INVALID_DATE": 422,
    "CNIC_CHANGE_INVALID_CURSOR": 422,
    "CNIC_CHANGE_SIGNING_UNAVAILABLE": 503,
}

Auth = tuple[Session, AdminContext]
# An idempotency key is plain printable text (no control characters: the
# database cannot store a NUL, and a key is saved as it was sent).
KEY_PATTERN = r"^[\x20-\x7e]+$"


class CnicChangePreviewRequest(BaseModel):
    cnic: str = Field(min_length=1, max_length=40)


class CnicChangeDecisionRequest(BaseModel):
    action: Literal["UPDATE", "KEEP"]
    # A Pakistan date, from the year 2000 up to today (the engine checks it
    # and refuses in plain words). Punches before it stay as they are.
    from_date: date | None = None
    idempotency_key: str = Field(min_length=8, max_length=120, pattern=KEY_PATTERN)


class CnicChangeActionRequest(BaseModel):
    idempotency_key: str = Field(min_length=8, max_length=120, pattern=KEY_PATTERN)


class PastCnicLookupRequest(BaseModel):
    cnic: str = Field(min_length=1, max_length=40)


class CnicChangeManualRequest(BaseModel):
    group_token: str = Field(min_length=1, max_length=200)
    from_date: date | None = None
    # The operator's "I checked: this is the same person", for a group that asks it.
    confirmed_same_person: bool = False
    idempotency_key: str = Field(min_length=8, max_length=120, pattern=KEY_PATTERN)


def _refusal(code: str, message: str | None = None) -> HTTPException:
    return HTTPException(
        status_code=_STATUS.get(code, 409),
        detail={
            "code": code,
            "message": message or cc.ERROR_TEXT.get(code, "This action is not possible right now."),
        },
    )


@contextmanager
def _refusals(db: Session):
    """Turn a refused action, or a database that is busy, into a plain refusal."""
    try:
        yield
    except cc.CnicChangeError as error:
        db.rollback()
        raise _refusal(error.code, error.message) from error
    except OperationalError as error:
        original = getattr(error, "orig", None)
        code = getattr(original, "sqlstate", None) or getattr(original, "pgcode", None)
        if not (database_busy(error) or code == "40P01"):
            raise
        db.rollback()
        raise _refusal("CNIC_CHANGE_BUSY") from error


def _unstorable(value: str) -> bool:
    """An ID with a NUL in it: the database cannot even be asked for it."""
    return "\x00" in value


def _job(db: Session, job_id: str) -> CnicChangeJob:
    job = None if _unstorable(job_id) else cc.find_job(db, job_id)
    if job is None:
        raise _refusal("CNIC_CHANGE_NOT_FOUND")
    return job


def _oracle_paused() -> bool:
    return (
        _oracle_gave_up_at is not None
        and time.monotonic() - _oracle_gave_up_at < ORACLE_PAUSE_SECONDS
    )


async def _within_the_wait(question):
    """Oracle's answer to ``question``, or None when it did not come in time."""
    global _oracle_gave_up_at
    try:
        answer = await asyncio.wait_for(question, timeout=ORACLE_ANSWER_SECONDS)
    except asyncio.TimeoutError:
        _oracle_gave_up_at = time.monotonic()
        logger.warning(
            "CNIC change: Oracle did not answer within %.0f s; the screen was told it is not known",
            ORACLE_ANSWER_SECONDS,
        )
        return None
    _oracle_gave_up_at = None
    return answer


async def _oracle_preview(old_cnic_encrypted: str, new_cnic: str) -> dict:
    """What Oracle knows about the two CNICs. Never raises and never waits long."""
    unknown = {"new_cnic_in_hr": None, "old_cnic_in_hr": None, "oracle_ready": False}
    if _oracle_paused():
        return unknown
    try:
        answer = await _within_the_wait(
            cc.preview_oracle(old_cnic_encrypted, new_cnic, transport=ORACLE_TRANSPORT)
        )
    except Exception as exc:
        logger.warning("CNIC change preview could not ask Oracle error=%s", type(exc).__name__)
        return unknown
    return {key: (answer or unknown).get(key, unknown[key]) for key in unknown}


async def _oracle_about(questions: list[tuple[str, str]], new_cnic: str | None) -> dict[str, dict]:
    """What Oracle knows about older CNICs, by lookup hash. Never raises and never waits long.

    One wait for all of them together. A CNIC without an answer is left out,
    and its punches then cannot be started.
    """
    answers: dict[str, dict] = {}
    if not questions or not new_cnic or _oracle_paused():
        return answers

    async def ask() -> None:
        for cnic_hash, old_cnic_encrypted in questions:
            answers[cnic_hash] = await cc.preview_oracle(
                old_cnic_encrypted, new_cnic, transport=ORACLE_TRANSPORT
            )

    try:
        await _within_the_wait(ask())
    except Exception as exc:
        logger.warning("Past CNICs could not ask Oracle error=%s", type(exc).__name__)
    return answers


async def _oracle_readiness() -> dict:
    """Whether the Oracle side is ready, asking Oracle when the last answer is old.

    The capability answer is remembered for a minute (ready or not), so an
    open screen asks Oracle at most once a minute.
    """
    status = cc.oracle_status()
    if not status["enabled"] or _oracle_paused():
        return status
    try:
        await _within_the_wait(cc.OracleClient(ORACLE_TRANSPORT).capabilities())
    except cc.OracleError:
        pass  # Remembered with its reason; oracle_status() gives it below.
    except Exception as exc:
        logger.warning("CNIC change summary could not ask Oracle error=%s", type(exc).__name__)
    return cc.oracle_status()


def build_router(
    *,
    require_admin: Callable[..., Auth],
    require_admin_mutation: Callable[..., Auth],
    connector_or_404: Callable[[Session, str], Connector],
    client_ip: Callable[[Request], str],
    dependency_overrides_provider: object | None = None,
) -> APIRouter:
    router = APIRouter(
        tags=["cnic-change"], dependency_overrides_provider=dependency_overrides_provider
    )

    def _user(db: Session, connector_id: str, user_key: str) -> DeviceUser:
        if _unstorable(connector_id):
            raise _refusal("CNIC_CHANGE_DEVICE_NOT_FOUND")
        if _unstorable(user_key):
            raise _refusal("CNIC_CHANGE_USER_NOT_FOUND")
        try:
            connector = connector_or_404(db, connector_id)
        except HTTPException as error:
            if error.status_code != 404:
                raise
            # The same {code, message} shape as every other refusal here.
            raise _refusal("CNIC_CHANGE_DEVICE_NOT_FOUND") from error
        zkt = connector.zkt_device
        if zkt is None:
            raise _refusal("CNIC_CHANGE_NO_MACHINE")
        user = db.scalar(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id, DeviceUser.user_key == user_key
            )
        )
        if user is None:
            raise _refusal("CNIC_CHANGE_USER_NOT_FOUND")
        return user

    async def _change(db: Session, job_id: str, work: Callable[[CnicChangeJob], CnicChangeJob]) -> dict:
        """Run one operator action on a change, commit, tell the browsers, answer the job."""

        def persist() -> tuple[dict, dict]:
            # Off the event loop: the row locks may wait for the worker.
            with _refusals(db):
                job = work(_job(db, job_id))
                answer, event = cc.serialize(job, db), cc.browser_event(job, db)
                db.commit()
            return answer, event

        answer, event = await run_in_threadpool(persist)
        await browser_events.publish("cnic_change", event)
        return {"job": answer}

    # ------------------------------------------------------------ the edit dialog

    @router.post("/api/v2/devices/{connector_id}/users/{user_key}/cnic-change-preview")
    async def cnic_change_preview(
        connector_id: str,
        user_key: str,
        body: CnicChangePreviewRequest,
        auth: Auth = Depends(require_admin_mutation),
    ):
        """What replacing this person's CNIC would cover. Changes nothing.

        A POST, so the typed CNIC stays out of URLs and logs.
        """
        db, _context = auth
        new_cnic = normalize_cnic(body.cnic)
        if new_cnic is None:
            raise _refusal("CNIC_INVALID")

        def read() -> tuple[dict, str | None]:
            with _refusals(db):
                user = _user(db, connector_id, user_key)
                if user.cnic_lookup_hash and user.cnic_lookup_hash == cnic_lookup(new_cnic):
                    raise cc.CnicChangeError("CNIC_UNCHANGED")
                counted = groups.user_preview(db, user, new_cnic)
                active = cc.unfinished_job(db, user)
                # The look-up that refuses the save: other people on this machine with this CNIC.
                taken = find_terminal_cnic_claims(
                    db, zkt=db.get(ZKTDevice, user.zkt_device_id),
                    lookup=cnic_lookup(new_cnic), exclude_user_id=user.id,
                )
                answer = {
                    "current_cnic_masked": cc.shown_cnic(
                        user.cnic_encrypted, user.cnic_last4, user.cnic_lookup_hash
                    ),
                    "new_cnic_masked": format_cnic(new_cnic),
                    "punches": {
                        key: counted[key] for key in ("total", "in_oracle", "first_at", "last_at")
                    },
                    "oracle_ready": counted["oracle_ready"],
                    "new_cnic_in_hr": None,
                    "old_cnic_in_hr": None,
                    "new_cnic_taken_by": [
                        {"user_id": row.user_id, "display_name": row.display_name} for row in taken[:5]
                    ],
                    "other_devices": counted["other_devices"],
                    # Under the same CNIC on other machines: the edit does not move them.
                    "elsewhere": counted["elsewhere"],
                    "active_job": cc.serialize(active, db) if active is not None else None,
                }
                replaced = (
                    user.cnic_encrypted
                    if user.lifecycle_state == "ACTIVE" and user.cnic_lookup_hash
                    else None
                )
                # The database is not held while Oracle is asked.
                db.commit()
            return answer, replaced

        answer, replaced = await run_in_threadpool(read)
        if replaced:
            answer.update(await _oracle_preview(replaced, new_cnic))
        return answer

    # ------------------------------------------------------------ lists

    @router.get("/api/v2/cnic-changes")
    def cnic_changes(
        connector_id: str | None = Query(default=None, max_length=64),
        state: Literal["all", "active", "awaiting", "attention"] = "all",
        limit: int = Query(default=50, ge=1, le=100),
        cursor: str | None = Query(default=None, max_length=20),
        auth: Auth = Depends(require_admin),
    ):
        """CNIC changes, newest first."""
        db, _context = auth
        with _refusals(db):
            page = cc.list_jobs(
                db, connector_id=connector_id, state=state, limit=limit, cursor=cursor
            )
        return {"rows": page["items"], "next_cursor": page["next_cursor"]}

    # Before "/{job_id}", or "summary" would be read as a job ID.
    @router.get("/api/v2/cnic-changes/summary")
    async def cnic_change_summary(
        connector_id: str | None = Query(default=None, max_length=64),
        auth: Auth = Depends(require_admin),
    ):
        """How many changes need the operator, and whether Oracle is ready."""
        db, _context = auth

        def read() -> dict:
            counts = cc.summary(db, connector_id=connector_id)["counts"]
            db.commit()  # The database is not held while Oracle is asked.
            return counts

        counts = await run_in_threadpool(read)
        oracle = await _oracle_readiness()
        return {
            "enabled": oracle["enabled"],
            "oracle": {key: oracle[key] for key in ("ready", "checked_at", "code", "text")},
            "awaiting_decision": counts["awaiting"],
            "active": counts["active"],
            "attention": counts["attention"],
            "counts": counts,
        }

    @router.get("/api/v2/cnic-changes/{job_id}")
    def cnic_change_detail(
        job_id: str,
        cursor: str | None = Query(default=None, max_length=20),
        limit: int = Query(default=100, ge=1, le=200),
        auth: Auth = Depends(require_admin),
    ):
        """One change and its punches that need a look (oldest first)."""
        db, _context = auth
        with _refusals(db):
            return cc.job_detail(db, _job(db, job_id), cursor=cursor, limit=limit)

    # ------------------------------------------------------------ operator actions

    @router.post("/api/v2/cnic-changes/{job_id}/decision")
    async def decide_cnic_change(
        request: Request,
        job_id: str,
        body: CnicChangeDecisionRequest,
        auth: Auth = Depends(require_admin_mutation),
    ):
        """Correct past attendance, or leave it, for a change found on the machine."""
        db, context = auth
        ip_address = client_ip(request)
        return await _change(
            db, job_id,
            lambda job: cc.decide(
                db, job, body.action, body.from_date, context.username,
                request_id=body.idempotency_key, ip_address=ip_address,
            ),
        )

    def _action(name: str, act):
        async def route(
            request: Request,
            job_id: str,
            body: CnicChangeActionRequest,
            auth: Auth = Depends(require_admin_mutation),
        ):
            db, context = auth
            ip_address = client_ip(request)
            return await _change(
                db, job_id,
                lambda job: act(
                    db, job, context.username,
                    request_id=body.idempotency_key, ip_address=ip_address,
                ),
            )

        route.__name__ = f"{name}_cnic_change"
        router.post(f"/api/v2/cnic-changes/{{job_id}}/{name}")(route)

    _action("pause", cc.pause)
    _action("resume", cc.resume)
    _action("retry", cc.retry)

    # ------------------------------------------------------------ Past CNICs

    async def _groups(
        db: Session, connector_id: str, user_key: str,
        find: Callable[[DeviceUser], groups.Listing], *, every: bool,
    ) -> dict:
        """The groups ``find`` gives for a person, with what Oracle says about them."""

        def read() -> tuple[str | None, groups.Listing]:
            with _refusals(db):
                user = _user(db, connector_id, user_key)
                current = cc.shown_cnic(user.cnic_encrypted, user.cnic_last4, user.cnic_lookup_hash)
                listing = find(user)
                db.commit()  # The database is not held while Oracle is asked.
            return current, listing

        current, listing = await run_in_threadpool(read)
        oracle = await _oracle_about(listing.questions(every=every), listing.target)
        with _refusals(db):
            return {"current_cnic_masked": current, "rows": listing.rows(oracle)}

    @router.get("/api/v2/devices/{connector_id}/users/{user_key}/past-cnics")
    async def past_cnics(
        connector_id: str,
        user_key: str,
        auth: Auth = Depends(require_admin),
    ):
        """Older CNICs still on this person's punches (in full), each with a signed token.

        Oracle is only asked when punches of another machine are among them.
        """
        db, _context = auth
        return await _groups(
            db, connector_id, user_key, lambda user: groups.find_groups(db, user), every=False
        )

    @router.post("/api/v2/devices/{connector_id}/users/{user_key}/past-cnics/lookup")
    async def look_up_past_cnic(
        connector_id: str,
        user_key: str,
        body: PastCnicLookupRequest,
        auth: Auth = Depends(require_admin_mutation),
    ):
        """The punches under a CNIC the operator types, on every machine. Changes nothing.

        A POST, so the typed CNIC stays out of URLs and logs.
        """
        db, _context = auth
        return await _groups(
            db, connector_id, user_key, lambda user: groups.look_up(db, user, body.cnic), every=True
        )

    @router.post("/api/v2/devices/{connector_id}/users/{user_key}/cnic-changes")
    async def start_cnic_change(
        connector_id: str,
        user_key: str,
        body: CnicChangeManualRequest,
        auth: Auth = Depends(require_admin_mutation),
    ):
        """Move the punches of one older CNIC to the person's CNIC of today."""
        db, context = auth

        def question() -> tuple[list[tuple[str, str]], str] | None:
            with _refusals(db):
                asked = groups.manual_question(
                    db, _user(db, connector_id, user_key), body.group_token,
                    idempotency_key=body.idempotency_key,
                )
                db.commit()  # The database is not held while Oracle is asked.
            return asked

        asked = await run_in_threadpool(question)
        oracle = await _oracle_about(*asked) if asked else {}

        def persist() -> tuple[dict, dict]:
            with _refusals(db):
                db.expire_all()  # Oracle was asked in between: everything is read and checked again.
                user = _user(db, connector_id, user_key)
                job = groups.start_manual(
                    db, user, body.group_token, body.from_date, context.username,
                    idempotency_key=body.idempotency_key,
                    confirmed_same_person=body.confirmed_same_person, oracle=oracle,
                )
                answer, event = cc.serialize(job, db), cc.browser_event(job, db)
                db.commit()
            return answer, event

        answer, event = await run_in_threadpool(persist)
        await browser_events.publish("cnic_change", event)
        return {"job": answer}

    return router
