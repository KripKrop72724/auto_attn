from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import json
import logging
import re
import time
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal
from uuid import uuid4

import httpx
from fastapi import (
    BackgroundTasks,
    Body,
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Query,
    Request,
    Response,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.encoders import jsonable_encoder
from fastapi.middleware.cors import CORSMiddleware
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool
from sqlalchemy import and_, case, func, or_, select, text
from sqlalchemy import event as sa_event
from sqlalchemy.exc import IntegrityError, OperationalError, SQLAlchemyError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from sqlalchemy.orm import Session, selectinload

from zk_add import APP_VERSION
from zk_add.hil_transport import TransportInterrupted, enforce_transport
from zk_add import attendance_force_release as force_release
from zk_add import attendance_direct_ords as direct_ords
from zk_add import checkin_notify
from zk_add import dashboard_cache
from zk_add import device_names
from zk_add import device_removal
from zk_add import people_read
from zk_add import public_status
from zk_add import source_newest_slot as newest_slot
from zk_add.attendance_cnic_link import held_synced_punches
from zk_add.attendance_release_safety import safe_cnic
# Read-side page helpers (UI/UX revamp): status groups, totals, plain words, names.
from zk_add import attendance_groups
from zk_add import attendance_summary
from zk_add import connector_naming
from zk_add import alert_list
from zk_add import problem_words
from zk_add import firmware_list
from zk_add.attendance_force_schemas import ForceCheckRequest, ForceStartRequest, ForceControlRequest, UserRefreshRequest
from zk_add.attendance_direct_ords_schemas import (
    DirectOrdsPreviewRequest,
    DirectOrdsQuickReleaseRequest,
    DirectOrdsRecheckRequest,
    DirectOrdsStartRequest,
)
from zk_add.audit import append_audit
from zk_add.hikvision_evidence import ObservationIn, preserve_observation
from zk_add.schemas import HikvisionPolicyRequest, HikvisionWriteExceptionRequest
from zk_add.attendance_batches import (
    attendance_quarantine_item,
    attendance_quarantine_summary,
    reveal_attendance_quarantine,
    review_attendance_quarantine,
    settle_attendance_batch,
)
from zk_add.queue_evidence import (
    QueueEvidenceRequest, evidence_ack, held_record, preserve_queue_evidence, refused_copy,
)
from zk_add.models import QueueEvidence
from zk_add.crypto import decrypt_json
from zk_add.crypto import cnic_lookup, decrypt_cnic, decrypt_text, format_cnic, normalize_cnic
from zk_add.identity_conflicts import (
    build_identity_conflict_report,
    create_same_employee_resolution,
    revoke_identity_resolution,
    valid_identity_resolutions,
)
from zk_add.identity_catalog import identity_catalog_messages
from zk_add.db import SessionLocal, database_busy, init_db, session_scope
from zk_add.device_session import DeviceStreamSession
from zk_add.models import (
    AdminSession,
    AttendanceEvent,
    AttendanceRecoveryJob,
    Connector,
    CommKeyOperation,
    DeviceAlert,
    DeviceCommand,
    DeviceCommandEvent,
    DeviceConnectionEvent,
    DeviceLog,
    DeviceUser,
    IdentityConflictResolution,
    IdentityTombstone,
    OnboardingNonce,
    ReconciliationJob,
    ReconciliationDivergence,
    TemporaryAdminLease,
    UserDeletionJob,
    ZKTDevice,
)
from zk_add.realtime import browser_events, connector_hub, sse_encode
from zk_add.schemas import (
    AdminLeaseRequest,
    AlertAcknowledgeRequest,
    AlertResolveRequest,
    BulkUserDeleteCancelRequest,
    BulkUserDeleteRequest,
    CommandUpdate,
    CommKeyChangeRequest,
    CommKeyRevealRequest,
    Envelope,
    HeartbeatPayload,
    HistoricalCurrentIdentityRequest,
    HistoricalDirectoryIdentityRequest,
    HistoricalEventGroupIdentityRequest,
    HistoricalIdentityAliasRequest,
    IdentityConflictResolveRequest,
    IdentityConflictRevokeRequest,
    LoginRequest,
    OnboardRequest,
    DeviceLogIn,
    DeviceErrorClearRequest,
    HealthCleanupApplyRequest,
    HealthCleanupPreviewRequest,
    DeviceSpareUpdateRequest,
    AttendanceRecoveryControlRequest,
    AttendanceRecoveryCreateRequest,
    AttendanceRecoveryPreviewRequest,
    AttendanceSourceCorrectionCreateRequest,
    AttendanceSourceCorrectionPreviewRequest,
    LogBatchRequest,
    OracleReceiptBatchRequest,
    RestartRequest,
    ReconciliationAssignmentReleaseRequest,
    ReconciliationAnchorRequest,
    ReconciliationChunkRequest,
    ReconciliationArchiveRequest,
    ReconciliationBulkCreateRequest,
    ReconciliationClearHistoryRequest,
    ReconciliationControlRequest,
    ReconciliationCreateRequest,
    ReconciliationManifestRequest,
    SourceExceptionActionRequest,
    SourceProbeResultRequest,
    SourceTailChunkRequest,
    TerminalSerialConfirmRequest,
    TerminalSerialReplaceRequest,
    UserCreateRequest,
    UserDeleteRequest,
    UserSelectionValidationRequest,
    UserSnapshotRequest,
    UserUpdateRequest,
)
from zk_add.security import (
    ADMIN_COOKIE,
    AdminContext,
    LoginRateLimiter,
    admin_context,
    authenticate_connector_request,
    authenticate_websocket_token,
    create_admin_session,
    login_rate_limiter,
    require_csrf,
    require_step_up,
    verify_admin_password,
)
from zk_add.onboarding import normalize_mac, verify_onboarding_signature
from zk_add.service import (
    ACTIVE_COMMAND_STATES,
    apply_command_update,
    apply_user_command_terminal_state,
    cancel_user_deletion_job,
    build_historical_identity_report,
    create_admin_lease,
    create_command,
    create_device_user_command,
    create_historical_directory_identity,
    create_historical_event_group_identity,
    create_historical_identity_alias,
    create_user_deletion_job,
    delete_device_user_command,
    fleet_counts,
    ingest_logs,
    replace_user_snapshot,
    record_oracle_receipts,
    reconcile_device_user_identity_conflicts,
    reconcile_admin_lease_command,
    resolve_historical_event_group_to_current_identity,
    record_message_rejection,
    resolve_message_rejection,
    onboard_connector,
    serialize_command,
    serialize_connector,
    serialize_user_deletion_job,
    terminal_fingerprint_preconditions,
    update_heartbeat,
    update_device_user_command,
)
from zk_add.device_health_actions import HealthActionError, clear_device_error, resolve_alert_by_operator
from zk_add.device_health_cleanup import CleanupError, apply_plan as apply_cleanup_plan, preview as cleanup_preview
from zk_add.device_health import (
    apply_device_health,
    evaluate_health,
    evaluate_health_batch,
    health_detail,
    shadow_report,
)
from zk_add.settings import settings
from zk_add.comm_keys import (
    cancel_comm_key_operation,
    create_comm_key_change,
    phrase_confirmed,
    reveal_comm_key,
    serialize_comm_key_state,
    serialize_operation as serialize_comm_key_operation,
)
from zk_add.worker import maintenance_loop, ords_delivery_metrics
from zk_add.ords_outbox_coverage import event_ords_status_counts, ords_outbox_coverage
from zk_add.attendance_repair import attendance_release_states, repair_worker_metrics
from zk_add.attendance_recovery import (
    RecoveryError,
    build_source_correction_preview,
    control_recovery_job,
    create_source_correction_job,
    list_source_correction_candidates,
    hikvision_source_evidence_detail,
    reveal_hikvision_source_evidence,
    list_recovery_items,
    recovery_summary,
    recovery_summary_flags,
    serialize_recovery_job,
    sign_recovery_preview,
    verify_recovery_preview,
)
from zk_add.time_utils import ensure_utc, parse_datetime, utc_now
from zk_add.reconciliation import (
    SOURCE_TAIL_STALE_GENERATION,
    coverage_authority_payload,
    source_epoch_uuid,
    apply_reconciliation_assignment_release,
    apply_reconciliation_anchor,
    apply_reconciliation_chunk,
    apply_reconciliation_manifest,
    apply_source_tail_chunk,
    apply_source_probe_result,
    active_coverage,
    archive_reconciliation_job,
    cancel_and_archive_reconciliation_job,
    clear_reconciliation_history,
    control_reconciliation_job,
    create_bulk_reconciliation_jobs,
    ReconciliationBlocked,
    WORKING_PHASES,
    create_reconciliation_job,
    preflight_reconciliation,
    reconciliation_manifest_authority,
    reconciliation_scheduler_state,
    refresh_reconciliations_for_source_exception,
    serialize_job,
    serialize_coverage,
    source_exception_assurance,
)
from zk_add.source_exceptions import (
    exception_or_404_row,
    list_source_exceptions,
    reveal_source_exception,
    review_source_exception,
    source_exception_detail,
)
from zk_add.source_tail_authority import (
    active_coverage_push,
    inactive_coverage_push,
    refuse_tail_without_authority,
)


logger = logging.getLogger(__name__)
# A larger device frame (text length) closes the stream with 4400. A complete
# user snapshot from a 2,500-user ZKT terminal is about 0.7 MB in one message,
# and zone-lite 2.8.3 holds up to 4,096 users, so 512 KiB was too small.
DEVICE_MESSAGE_MAX_LENGTH = 2 * 1024 * 1024
# Waits between connect-bootstrap attempts after a database fault.
STREAM_BOOTSTRAP_RETRY_SECONDS = (1.0, 2.0)
comm_key_reveal_rate_limiter = LoginRateLimiter(
    attempts=3, window_seconds=5 * 60, lock_seconds=15 * 60
)


def get_db():
    session = SessionLocal()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def identity_catalog_payload(db: Session, connector: Connector) -> dict:
    """People removed from the machine the board is on. The ESP writes them on their late punches."""
    from zk_add.terminal_change import in_doubt, removed_here

    rows = []
    if connector.zkt_device and not in_doubt(connector):
        for item in db.scalars(
            select(IdentityTombstone)
            .where(
                IdentityTombstone.zkt_device_id == connector.zkt_device.id,
                removed_here(connector.zkt_device),
            )
            .order_by(IdentityTombstone.id.asc())
        ).all():
            rows.append(
                {
                    "uid": item.uid,
                    "user_id": item.user_id,
                    "display_name": decrypt_text(item.display_name_encrypted),
                    "cnic": decrypt_cnic(item.cnic_encrypted),
                    "shift_worker": item.shift_worker,
                }
            )
    return {"schema_version": "2", "type": "identity_catalog", "rows": rows}


async def send_identity_catalog(connector_id: str, catalog: dict, *, only_to: WebSocket | None = None) -> bool:
    return await connector_hub.send_many(
        connector_id,
        identity_catalog_messages(catalog),
        only_to=only_to,
    )


async def monitor_event_loop_lag(stop: asyncio.Event) -> None:
    """Report stalls that make lightweight HTTP requests and WebSockets wait."""

    interval = 1.0
    loop = asyncio.get_running_loop()
    expected = loop.time() + interval
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
            break
        except asyncio.TimeoutError:
            pass
        observed = loop.time()
        lag = max(0.0, observed - expected)
        if lag >= settings.event_loop_lag_warning_seconds:
            logger.warning("ADD event loop lag detected lag_seconds=%.3f", lag)
        expected = observed + interval


@asynccontextmanager
async def lifespan(_app: FastAPI):
    settings.require_production_secrets()
    if settings.auto_create_schema:
        init_db()
    stop = asyncio.Event()
    tasks = [
        asyncio.create_task(maintenance_loop(stop)),
        asyncio.create_task(monitor_event_loop_lag(stop)),
        asyncio.create_task(public_status.public_status_loop(stop)),
    ]
    try:
        yield
    finally:
        stop.set()
        await asyncio.gather(*tasks, return_exceptions=True)


app = FastAPI(
    title="Attendance Device Dashboard API",
    version=APP_VERSION,
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[],
    allow_credentials=True,
    allow_methods=["GET", "POST", "PATCH", "DELETE"],
    allow_headers=["Content-Type", "X-CSRF-Token", "X-Request-Id"],
)


@app.exception_handler(RequestValidationError)
async def sanitized_validation_error(_request: Request, error: RequestValidationError):
    # Pydantic's default response includes the rejected input value. That is
    # useful for ordinary APIs but would reflect Wi-Fi/terminal credentials on
    # a failed provisioning request. Preserve field/type/message without ever
    # echoing request values or validation context.
    detail = [
        {
            "type": item.get("type", "value_error"),
            "loc": list(item.get("loc", ())),
            "msg": item.get("msg", "Invalid value"),
        }
        for item in error.errors()
    ]
    return JSONResponse(status_code=422, content={"detail": detail})


@app.exception_handler(PoolTimeoutError)
@app.exception_handler(OperationalError)
async def busy_database(request: Request, error: OperationalError | PoolTimeoutError):
    """A lock or a statement ran out of time, or every database connection was in use:
    ADD is busy, not broken. Say so instead of a bare 500.

    Every other database fault stays a 500. The link boxes (/device/) and the
    installer app, which goes by the status number, keep today's answers.
    """
    path = request.url.path
    # The installer names itself on every request, also when it signs in under /api/v1/auth/.
    installer = is_installer_path(path) or request.headers.get("user-agent", "").startswith("StateLifeDeviceInstaller/")
    crowded = isinstance(error, PoolTimeoutError)
    if not (crowded or database_busy(error)) or not path.startswith("/api/") or installer:
        raise error
    # Only the driver's own line (it names the locked table): no SQL, no values.
    reason = "no free database connection" if crowded else " ".join(str(error.orig).split())
    logger.warning("ADD busy method=%s path=%s reason=%s", request.method, path, reason)
    detail = (
        "ADD is busy at the moment. Try again in a few seconds."
        if request.method == "GET"
        else "ADD was busy and did not finish this. Look at the page, then press again in a few seconds."
    )
    return JSONResponse(status_code=503, content={"detail": detail}, headers={"Retry-After": "5"})


@app.middleware("http")
async def security_headers(request: Request, call_next):
    request_id = request.headers.get("X-Request-Id") or str(uuid4())
    started = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        duration = time.perf_counter() - started
        logger.exception(
            "ADD request failed method=%s path=%s duration_seconds=%.3f request_id=%s",
            request.method,
            request.url.path,
            duration,
            request_id,
        )
        raise
    duration = time.perf_counter() - started
    if duration >= settings.slow_request_seconds:
        logger.warning(
            "ADD slow request method=%s path=%s status=%s duration_seconds=%.3f request_id=%s",
            request.method,
            request.url.path,
            response.status_code,
            duration,
            request_id,
        )
    response.headers["X-Request-Id"] = request_id
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "same-origin"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    response.headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'"
    # List answers carry full CNICs, so no browser or proxy may keep a copy.
    # An endpoint that already chose its own caching rule keeps it.
    if request.url.path.startswith("/api/") and "cache-control" not in response.headers:
        response.headers["Cache-Control"] = "no-store"
    if settings.admin_cookie_secure:
        response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"
    return response


def client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def require_admin(request: Request, db: Session = Depends(get_db)) -> tuple[Session, AdminContext]:
    return db, admin_context(request, db)


def require_admin_mutation(
    request: Request,
    x_csrf_token: str | None = Header(default=None, alias="X-CSRF-Token"),
    db: Session = Depends(get_db),
) -> tuple[Session, AdminContext]:
    context = admin_context(request, db)
    require_csrf(context, x_csrf_token)
    return db, context


async def require_connector(
    request: Request,
    authorization: str | None = Header(default=None),
    connector_id: str | None = Header(default=None, alias="X-ADD-Connector-Id"),
    timestamp: str | None = Header(default=None, alias="X-ADD-Timestamp"),
    nonce: str | None = Header(default=None, alias="X-ADD-Nonce"),
    supplied_body_hash: str | None = Header(default=None, alias="X-ADD-Body-SHA256"),
    signature: str | None = Header(default=None, alias="X-ADD-Signature"),
    db: Session = Depends(get_db),
) -> tuple[Session, Connector]:
    connector = await authenticate_connector_request(
        request,
        db,
        authorization,
        connector_id,
        timestamp,
        nonce,
        supplied_body_hash,
        signature,
    )
    await asyncio.to_thread(_guard_hil_http, db, connector)
    return db, connector


def _guard_hil_http(db: Session, connector: Connector) -> None:
    try:
        enforce_transport(db, connector, transport="HTTP")
    except TransportInterrupted as error:
        raise HTTPException(status_code=503, detail="HIL_ADD_INTERRUPT_30S",
                            headers={"Retry-After": str(error.retry_after)}) from error


@app.get("/health/live")
async def health_live():
    return {"ok": True, "app": "attendance-device-dashboard", "version": APP_VERSION}


@app.get("/health/serve")
def health_serve():
    """Prove a synchronous request can obtain a Starlette worker-thread slot."""

    return {"ok": True, "request_threadpool": True}


@app.get("/health/ready")
def health_ready(db: Session = Depends(get_db)):
    try:
        db.execute(text("SELECT 1"))
    except Exception as exc:
        logger.exception("ADD database readiness check failed")
        raise HTTPException(status_code=503, detail="Database unavailable.") from exc
    provisioner_ready = not settings.provisioning_enabled
    if settings.provisioning_enabled:
        try:
            response = httpx.get(
                f"{settings.provisioning_worker_url.rstrip('/')}/health/ready",
                timeout=2,
            )
            response.raise_for_status()
            provisioner_ready = True
        except httpx.HTTPError as exc:
            logger.warning("Protected provisioner readiness check failed")
            raise HTTPException(
                status_code=503, detail="Protected provisioner unavailable."
            ) from exc
    return {
        "ok": True,
        "database": True,
        "provisioner": provisioner_ready,
        "server_utc": utc_now(),
    }


@app.post("/api/v1/auth/login")
def login(request: Request, body: LoginRequest, response: Response, db: Session = Depends(get_db)):
    key = f"{body.username}:{client_ip(request)}"
    if not login_rate_limiter.allow(key):
        wait = login_rate_limiter.wait_minutes(key)
        raise HTTPException(
            status_code=429,
            detail=f"Too many wrong passwords. Wait {wait} minute{'' if wait == 1 else 's'}, then try again.",
        )
    if not verify_admin_password(body.username, body.password):
        login_rate_limiter.fail(key)
        # Only tries with the real name are kept: any other text can be a password typed
        # into the wrong box, and the limiter above does not bound invented names.
        if body.username == settings.admin_username:
            append_audit(
                db,
                actor=body.username,
                action="ADMIN_LOGIN",
                target_type="session",
                target_id=None,
                outcome="FAILED",
                ip_address=client_ip(request),
            )
            db.commit()  # The 401 below makes get_db roll back.
        raise HTTPException(status_code=401, detail="Invalid username or password.")
    login_rate_limiter.success(key)
    raw, row = create_admin_session(
        db,
        username=body.username,
        ip_address=client_ip(request),
        user_agent=request.headers.get("User-Agent"),
    )
    append_audit(
        db,
        actor=body.username,
        action="ADMIN_LOGIN",
        target_type="session",
        target_id=str(row.id),
        outcome="SUCCESS",
        ip_address=client_ip(request),
    )
    # Yield-dependency cleanup can run after the response has been sent.
    # An immediate authenticated request must see both the session and audit;
    # a failed commit must never issue a successful login cookie.
    db.commit()
    response.set_cookie(
        ADMIN_COOKIE,
        raw,
        httponly=True,
        secure=settings.admin_cookie_secure,
        samesite="strict",
        max_age=settings.admin_session_absolute_seconds,
        path="/",
    )
    return {"ok": True, "username": row.username, "csrf_token": row.csrf_token}


@app.post("/api/v1/auth/logout")
def logout(
    request: Request,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    row = db.get(AdminSession, context.row_id)
    if row:
        row.revoked_at = utc_now()
    append_audit(
        db,
        actor=context.username,
        action="ADMIN_LOGOUT",
        target_type="session",
        target_id=str(context.row_id),
        outcome="SUCCESS",
        ip_address=client_ip(request),
    )
    # Successful logout means the old token is durably revoked, including
    # requests on another connection immediately after this response.
    db.commit()
    response.delete_cookie(ADMIN_COOKIE, path="/")
    return {"ok": True}


@app.get("/api/v1/auth/session")
def session_info(auth: tuple[Session, AdminContext] = Depends(require_admin)):
    _db, context = auth
    return {"authenticated": True, "username": context.username, "csrf_token": context.csrf_token}


# The overview's delivery, repair, recovery and check-in sections scan the
# whole attendance and outbox tables. The Fleet and Reconciliation pages poll
# them on every realtime event, so one computation is shared by every browser
# for this many seconds (single-flight: concurrent requests wait for it).
DASHBOARD_METRICS_KEY = "dashboard-metrics"
DASHBOARD_METRICS_TTL_SECONDS = 15
# A failed refresh (statement timeout, busy database) serves the last value
# while it is younger than this, instead of failing the page. The same value is
# served while another request refreshes it.
DASHBOARD_METRICS_STALE_SECONDS = 120
# With no usable value (cold start), a request waits this long for the refresh
# another request is running, then answers 503 instead of holding its thread.
DASHBOARD_METRICS_WAIT_SECONDS = 30
# Release and recovery actions mark the figures out of date instead of dropping
# them. A bulk release posts hundreds of these a minute; the figures refresh at
# most once per this many seconds and viewers keep the last value meanwhile.
DASHBOARD_METRICS_MARK_MIN_AGE_SECONDS = 5


def _dashboard_metrics(session: Session) -> dict:
    """The overview's heavy, read-only sections, computed together.

    The delivery and recovery sections report the same outbox anti-join and
    the same per-status event counts; each scan runs once and is shared.
    """

    coverage = ords_outbox_coverage(session)
    status_counts = event_ords_status_counts(session)
    return {
        "ords_delivery": ords_delivery_metrics(
            session, outbox_coverage=coverage, event_status_counts=status_counts
        ),
        "attendance_repair": repair_worker_metrics(session),
        "attendance_recovery": recovery_summary(
            session, outbox_coverage=coverage, event_status_counts=status_counts
        ),
        "checkin_notifications": checkin_notify.overview(session),
        # Plain status groups over every retained check-in, from the same counts.
        "attendance_all_time": attendance_summary.all_time_totals(status_counts),
    }


def _compute_shared_dashboard_metrics() -> dict:
    """Compute the cached sections on a session of their own.

    The request's session only authenticates, so a slow or cancelled scan
    never aborts its transaction. On PostgreSQL the scans get a larger
    work_mem (hash aggregates over ~600k events) and a bounded run time.
    """

    session = SessionLocal()
    try:
        if session.get_bind().dialect.name == "postgresql":
            session.execute(text("SET LOCAL statement_timeout = '20s'"))
            session.execute(text("SET LOCAL work_mem = '64MB'"))
        return _dashboard_metrics(session)
    finally:
        # Read-only: close() rolls the transaction back and ends SET LOCAL.
        session.close()


def _dashboard_cache_applies(db: Session) -> bool:
    """The process cache holds figures for the application's own database only.

    A request session bound elsewhere (a test or tool engine) computes live.
    """

    return db.get_bind() is SessionLocal.kw.get("bind")


def dashboard_metrics(db: Session) -> tuple[dict, datetime, int]:
    """Return (sections, computed_at, max_age_seconds) for the overview."""

    if not _dashboard_cache_applies(db):
        computed_at = utc_now()
        return _dashboard_metrics(db), computed_at, 0
    # End the request's transaction (authentication, live counts) before a
    # possible wait, so its pooled connection never sits idle in a transaction.
    db.commit()
    try:
        entry = dashboard_cache.get_or_compute_entry(
            DASHBOARD_METRICS_KEY,
            DASHBOARD_METRICS_TTL_SECONDS,
            _compute_shared_dashboard_metrics,
            stale_s=DASHBOARD_METRICS_STALE_SECONDS,
            wait_s=DASHBOARD_METRICS_WAIT_SECONDS,
        )
    except dashboard_cache.DashboardCacheUnavailable as error:
        raise HTTPException(
            status_code=503,
            detail="Dashboard figures are being refreshed. Try again shortly.",
            headers={"Retry-After": "5"},
        ) from error
    return entry.value, entry.computed_at, DASHBOARD_METRICS_TTL_SECONDS


def invalidate_dashboard_metrics_after_commit(db: Session) -> None:
    """Mark the cached delivery/recovery figures out of date once this commits.

    For operator actions that change attendance delivery (releases, recovery
    controls), so a Refresh a few seconds later shows their effect instead of
    figures up to a TTL old. It does not drop the figures: during a bulk
    release every viewer would otherwise wait on a full recompute after each
    POST. A rolled-back request leaves the cache alone.
    """

    def _invalidate(_session) -> None:
        dashboard_cache.mark_stale(
            DASHBOARD_METRICS_KEY, DASHBOARD_METRICS_MARK_MIN_AGE_SECONDS
        )
        attendance_summary.mark_summaries_stale(DASHBOARD_METRICS_MARK_MIN_AGE_SECONDS)

    sa_event.listen(db, "after_commit", _invalidate, once=True)


@app.get("/api/v1/overview")
def overview(
    sections: Literal["fleet"] | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """The dashboard overview.

    sections=fleet returns only the live device and alert counts: it never
    waits for the cached delivery figures and never answers 503.
    """
    db, _context = auth
    # Device and alert counts stay live: they are cheap and change with
    # operator actions such as marking a spare.
    result = fleet_counts(db)
    if sections == "fleet":
        result["sections"] = ["fleet"]
        return result
    metrics, computed_at, max_age = dashboard_metrics(db)
    # Shallow copies: the cached sections are shared between requests.
    result.update({key: dict(value) for key, value in metrics.items()})
    result["metrics_computed_at"] = computed_at.isoformat()
    result["metrics_max_age_seconds"] = max_age
    return result


from zk_add import attendance_safe_repair as safe_repair  # noqa: E402
from zk_add.attendance_safe_repair_schemas import (  # noqa: E402
    SafeRepairCheckRequest, SafeRepairStartRequest, SafeRepairControlRequest,
)
from zk_add import attendance_identity_backlog as identity_backlog  # noqa: E402
from zk_add.attendance_identity_backlog_schemas import (  # noqa: E402
    IdentityBacklogReleaseRequest, IdentityBacklogStopRequest,
)


@app.get("/api/v2/attendance-force-releases")
def list_force_releases(
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=20, ge=1, le=50),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, context = auth
    query = select(AttendanceRecoveryJob).where(AttendanceRecoveryJob.action == force_release.ACTION)
    if before:
        query = query.where(AttendanceRecoveryJob.id < before)
    rows = db.scalars(query.order_by(AttendanceRecoveryJob.id.desc()).limit(limit + 1)).all()
    return {"enabled": settings.attendance_force_release_preview_enabled,
        "rows": [force_release.serialize(db, row, context.username) for row in rows[:limit]],
        "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


@app.get("/api/v2/attendance-direct-ords")
def list_direct_ords_runs(
    limit: int = Query(default=10, ge=1, le=30),
    exclude_automatic: bool = Query(default=False),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    query = select(AttendanceRecoveryJob).where(AttendanceRecoveryJob.action == direct_ords.ACTION)
    if exclude_automatic:
        # The automatic release saves a run every few seconds; a person's own
        # sends would otherwise never be among the newest runs.
        query = query.where(AttendanceRecoveryJob.actor != unknown_auto_release.AUTO_ACTOR)
    rows = db.scalars(query.order_by(AttendanceRecoveryJob.id.desc()).limit(limit)).all()
    return {"rows": [direct_ords.serialize(db, row) for row in rows]}


# With ?ids=true the summary also lists up to this many punch IDs, newest first.
UNKNOWN_SYNCED_ID_LIMIT = 10_000


@app.get("/api/v2/attendance-direct-ords/unknown-synced")
def unknown_synced_summary(
    ids: bool = Query(default=False),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Count per device of "Held · CNIC on synced user" punches (named or not).

    Releasing all of them is server-side (attendance_unknown_auto_release), so
    the sorted ID list is read only on request: it is a second full pass of
    the filter.
    """
    db, _context = auth
    held = held_synced_punches(AttendanceEvent.id, AttendanceEvent.connector_id)
    devices = db.execute(
        select(Connector.connector_id, Connector.display_name, Connector.zone_id, func.count(held.c.id))
        .join(Connector, Connector.id == held.c.connector_id)
        .group_by(Connector.connector_id, Connector.display_name, Connector.zone_id)
        .order_by(func.count(held.c.id).desc())
    ).all()
    total = sum(row[3] for row in devices)
    event_ids = direct_ords.unknown_synced_event_ids(db, limit=UNKNOWN_SYNCED_ID_LIMIT) if ids else []
    return {
        "count": total,
        "devices": [
            {"connector_id": connector_id, "display_name": name, "zone_id": zone_id, "count": count}
            for connector_id, name, zone_id, count in devices
        ],
        "event_ids": event_ids,
        "truncated": ids and total > len(event_ids),
    }


@app.post("/api/v2/attendance-direct-ords/quick-release", status_code=202)
def quick_release_direct_ords(
    body: DirectOrdsQuickReleaseRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click, no reason or password: send selected "Held · CNIC on synced user" punches now."""
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    try:
        job, not_matching = direct_ords.quick_release(
            db, actor=context.username, event_ids=body.event_ids, idempotency_key=body.idempotency_key,
        )
        db.commit()
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    except OperationalError as exc:
        if not database_busy(exc):
            raise
        # Nothing was saved; the dashboard retries this batch with the same key.
        raise HTTPException(status_code=503, detail={
            "code": "ADD_BUSY", "message": "ADD is busy delivering earlier punches. Retrying shortly.",
        }) from exc
    return {
        **direct_ords.serialize(db, job),
        "not_matching": not_matching,
        "skipped_by_reason": direct_ords.skipped_by_reason(db, job),
    }


from zk_add import attendance_unknown_auto_release as unknown_auto_release  # noqa: E402


@app.get("/api/v2/unknown-identity-auto-release")
def unknown_identity_auto_release_status(auth: tuple[Session, AdminContext] = Depends(require_admin)):
    """The automatic release switch and its progress, from saved counts (no backlog scan)."""
    db, _context = auth
    return unknown_auto_release.status(db)


@app.post("/api/v2/unknown-identity-auto-release/control")
def control_unknown_identity_auto_release(
    request: Request,
    body: unknown_auto_release.AutoReleaseControlRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Turn the automatic release ON or OFF: password and a written reason, audited."""
    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        unknown_auto_release.control(db, actor=context.username, request=body, ip_address=client_ip(request))
        db.commit()
    except unknown_auto_release.AutoReleaseError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    return unknown_auto_release.status(db)


@app.post("/api/v2/unknown-identity-auto-release/release-all", status_code=202)
def release_all_unknown_identity(
    request: Request,
    body: unknown_auto_release.AutoReleaseDrainRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click: the worker releases every such punch, paced, until none is left untried."""
    db, context = auth
    try:
        outcome = unknown_auto_release.request_drain(
            db, actor=context.username, request=body, ip_address=client_ip(request),
        )
        db.commit()
    except unknown_auto_release.AutoReleaseError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    return {**unknown_auto_release.status(db), "outcome": outcome}


@app.post("/api/v2/unknown-identity-auto-release/retry-skipped", status_code=202)
def retry_skipped_unknown_identity(
    request: Request,
    body: unknown_auto_release.AutoReleaseRetryRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click: the worker checks every skipped punch again now, with the same checks."""
    db, context = auth
    try:
        outcome = unknown_auto_release.request_retry(
            db, actor=context.username, request=body, ip_address=client_ip(request),
        )
        db.commit()
    except unknown_auto_release.AutoReleaseError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    return {**unknown_auto_release.status(db), "outcome": outcome}


@app.post("/api/v2/attendance-direct-ords/preview")
def preview_direct_ords_run(
    body: DirectOrdsPreviewRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Read-only: refused punch times, CNIC choices and imminent automatic releases."""
    db, _context = auth
    return direct_ords.preview(db, body.event_ids)


@app.post("/api/v2/attendance-direct-ords", status_code=202)
def start_direct_ords_run(
    body: DirectOrdsStartRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        job = direct_ords.create(db, actor=context.username, request=body)
        db.commit()
        return direct_ords.serialize(db, job)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    except OperationalError as exc:
        if not database_busy(exc):
            raise
        # The worker held the delivery lock longer than this request may wait.
        # Nothing was saved; the same request key may be sent again.
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ADD_BUSY",
                "message": "ADD is busy delivering earlier punches. Nothing was sent; try again in a few seconds.",
            },
            headers={"Retry-After": "5"},
        ) from exc


def _direct_ords_job(db, job_id):
    row = _recovery_job_or_404(db, job_id)
    if row.action != direct_ords.ACTION:
        raise HTTPException(status_code=404, detail="Oracle send run not found.")
    return row


@app.get("/api/v2/attendance-direct-ords/{job_id}")
def get_direct_ords_run(
    job_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    return direct_ords.serialize(db, _direct_ords_job(db, job_id))


@app.get("/api/v2/attendance-direct-ords/{job_id}/items")
def get_direct_ords_items(
    job_id: str, cursor: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    return direct_ords.items_page(db, _direct_ords_job(db, job_id), cursor=cursor, limit=limit)


@app.post("/api/v2/attendance-direct-ords/{job_id}/recheck", status_code=202)
def recheck_direct_ords_legacy(
    job_id: str,
    body: DirectOrdsRecheckRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    require_step_up(body.password.get_secret_value(), db, context)
    job = _direct_ords_job(db, job_id)
    try:
        direct_ords.recheck_legacy(db, job, actor=context.username)
        db.commit()
        return direct_ords.serialize(db, job)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@app.get("/api/v2/attendance-identity-backlog/preview")
def preview_identity_backlog(
    zone_id: str = Query(min_length=1, max_length=100),
    after_id: int = Query(default=0, ge=0),
    limit: int = Query(default=200, ge=1, le=identity_backlog.PREVIEW_PAGE_MAX),
    as_of: str | None = Query(default=None, max_length=64),
    until_id: int | None = Query(default=None, ge=0),
    window_hours: int | None = Query(default=None, ge=0, le=14 * 24),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Read-only count of a zone's held dump punches the release proof would accept.

    The first page freezes and signs the check; later pages pass its as_of,
    until_id and window_hours back. One page runs at a time across ADD.
    """
    db, context = auth
    try:
        return identity_backlog.preview_page(
            db, zone_id=zone_id, actor=context.username, after_id=after_id, limit=limit,
            as_of=as_of, until_id=until_id, window_hours=window_hours,
        )
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@app.get("/api/v2/attendance-identity-backlog/releases")
def list_identity_backlog_releases(
    zone_id: str | None = Query(default=None, max_length=100),
    limit: int = Query(default=10, ge=1, le=30),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    rows = db.scalars(
        select(AttendanceRecoveryJob)
        .where(AttendanceRecoveryJob.action == identity_backlog.ACTION)
        .order_by(AttendanceRecoveryJob.id.desc())
        .limit(200 if zone_id else limit)
    ).all()
    if zone_id:
        rows = [row for row in rows if row.scope["request"]["zone_id"] == zone_id][:limit]
    return {
        "rows": [identity_backlog.serialize(db, row) for row in rows],
        "confirmation": identity_backlog.confirmation_phrase(zone_id) if zone_id else None,
    }


@app.post("/api/v2/attendance-identity-backlog/releases", status_code=202)
def start_identity_backlog_release(
    body: IdentityBacklogReleaseRequest,
    request: Request,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Owner step-up: release a zone's held dump punches that pass the same proof."""
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        job = identity_backlog.create_release(
            db, actor=context.username, zone_id=body.zone_id, reason=body.reason,
            typed_confirmation=body.typed_confirmation, idempotency_key=body.idempotency_key,
            scope=body.scope.model_dump(), expires_at=body.expires_at,
            signature=body.signature,
            groups=[group.model_dump() for group in body.groups],
            approved_count=body.approved_count, previewed_held=body.previewed_held,
            ip_address=client_ip(request),
        )
        db.commit()
        return identity_backlog.serialize(db, job)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


def _identity_backlog_job(db, job_id):
    row = _recovery_job_or_404(db, job_id)
    if row.action != identity_backlog.ACTION:
        raise HTTPException(status_code=404, detail="Zone release not found.")
    return row


@app.get("/api/v2/attendance-identity-backlog/releases/{job_id}")
def get_identity_backlog_release(
    job_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    return identity_backlog.serialize(db, _identity_backlog_job(db, job_id))


@app.post("/api/v2/attendance-identity-backlog/releases/{job_id}/stop")
def stop_identity_backlog_release(
    job_id: str,
    body: IdentityBacklogStopRequest,
    request: Request,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    require_step_up(body.password.get_secret_value(), db, context)
    job = identity_backlog.stop(
        db, _identity_backlog_job(db, job_id), actor=context.username,
        ip_address=client_ip(request),
    )
    db.commit()
    return identity_backlog.serialize(db, job)


@app.post("/api/v2/attendance-force-releases", status_code=202)
def create_force_check(body: ForceCheckRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation)):
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    try:
        job = force_release.create_check(db, actor=context.username, request=body)
        db.commit()
        return force_release.serialize(db, job, context.username)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


def _force_job(db, job_id):
    row = _recovery_job_or_404(db, job_id)
    if row.action != force_release.ACTION:
        raise HTTPException(status_code=404, detail="Force release run not found.")
    return row


@app.get("/api/v2/attendance-force-releases/{job_id}")
def get_force_run(job_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin)):
    db, context = auth
    return force_release.serialize(db, _force_job(db, job_id), context.username)


@app.get("/api/v2/attendance-force-releases/{job_id}/items")
def get_force_items(job_id: str, cursor: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=100), state: str | None = Query(default=None, max_length=40),
    search: str | None = Query(default=None, max_length=100),
    auth: tuple[Session, AdminContext] = Depends(require_admin)):
    db, _context = auth
    return force_release.items_page(db, _force_job(db, job_id), cursor=cursor, limit=limit, state=state, search=search)


@app.post("/api/v2/attendance-force-releases/{job_id}/start", status_code=202)
def start_force_run(job_id: str, body: ForceStartRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation)):
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        job = force_release.start(db, _force_job(db, job_id), actor=context.username,
            signature=body.signature, reason=body.reason, key=body.idempotency_key)
        db.commit()
        return force_release.serialize(db, job, context.username)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@app.post("/api/v2/attendance-force-releases/{job_id}/control")
def control_force_run(job_id: str, body: ForceControlRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation)):
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        job = force_release.control(db, _force_job(db, job_id), actor=context.username,
            action=body.action, key=body.idempotency_key)
        db.commit()
        return force_release.serialize(db, job, context.username)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc


@app.get("/api/v2/attendance-recovery/coverage")
def attendance_saved_coverage(
    connector_id: str | None = Query(default=None, max_length=100),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    return safe_repair.delivery_coverage(db, connector_id)


@app.get("/api/v2/attendance-recovery/checks")
def list_safe_repair_checks(
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=20, ge=1, le=50),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, context = auth
    query = select(AttendanceRecoveryJob).where(AttendanceRecoveryJob.action == safe_repair.ACTION)
    if before:
        query = query.where(AttendanceRecoveryJob.id < before)
    rows = db.scalars(query.order_by(AttendanceRecoveryJob.id.desc()).limit(limit + 1)).all()
    return {"enabled": False,
            "rows": [safe_repair.serialize(db, row, context.username) for row in rows[:limit]],
            "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


@app.post("/api/v2/attendance-recovery/checks", status_code=202)
def create_safe_repair_check(
    body: SafeRepairCheckRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    raise HTTPException(status_code=410, detail="This repair workflow is retired. Use Force release attendance.")


@app.get("/api/v2/attendance-recovery/checks/{check_id}")
def get_safe_repair_check(check_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin)):
    db, context = auth
    row = _recovery_job_or_404(db, check_id)
    if row.action != safe_repair.ACTION:
        raise HTTPException(status_code=404, detail="Repair check not found.")
    return safe_repair.serialize(db, row, context.username)


def _recovery_job_or_404(db: Session, job_id: str) -> AttendanceRecoveryJob:
    job = db.scalar(select(AttendanceRecoveryJob).where(AttendanceRecoveryJob.job_id == job_id))
    if job is None:
        raise HTTPException(status_code=404, detail="Attendance recovery job not found.")
    return job


@app.get("/api/v2/attendance-recovery/summary")
def attendance_recovery_summary(
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    if not _dashboard_cache_applies(db):
        computed_at = utc_now()
        summary = recovery_summary(db)
        max_age = 0
    else:
        # The same cached computation as the overview's attendance_recovery.
        metrics, computed_at, max_age = dashboard_metrics(db)
        summary = dict(metrics["attendance_recovery"])
    # Feature flags come from settings and are always current.
    summary.update(recovery_summary_flags())
    summary["metrics_computed_at"] = computed_at.isoformat()
    summary["metrics_max_age_seconds"] = max_age
    return summary


@app.post("/api/v2/attendance-recovery/preview")
def attendance_recovery_preview(
    body: AttendanceRecoveryPreviewRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    raise HTTPException(status_code=410, detail="This repair workflow is retired. Use Force release attendance.")


@app.post("/api/v2/attendance-recovery/jobs", status_code=201)
def create_attendance_recovery_job(
    body: AttendanceRecoveryCreateRequest | SafeRepairStartRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    raise HTTPException(status_code=410, detail="This repair workflow is retired. Use Force release attendance.")


@app.get("/api/v2/attendance-recovery/jobs/{job_id}")
def get_attendance_recovery_job(
    job_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, context = auth
    job = _recovery_job_or_404(db, job_id)
    if job.action == safe_repair.ACTION:
        return safe_repair.serialize(db, job, context.username)
    return serialize_recovery_job(db, job, include_items=True)


@app.get("/api/v2/attendance-recovery/jobs/{job_id}/items")
def get_attendance_recovery_items(
    job_id: str,
    cursor: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=500),
    state: str | None = Query(default=None, max_length=40),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    job = _recovery_job_or_404(db, job_id)
    if job.action == safe_repair.ACTION:
        return safe_repair.items_page(db, job, after=cursor or 0, limit=limit, state=state)
    return list_recovery_items(db, job, limit=limit, cursor=cursor)


@app.post("/api/v2/attendance-recovery/jobs/{job_id}/control")
def control_attendance_recovery_job(
    job_id: str,
    body: AttendanceRecoveryControlRequest | SafeRepairControlRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    invalidate_dashboard_metrics_after_commit(db)
    if _recovery_job_or_404(db, job_id).action == force_release.ACTION:
        raise HTTPException(status_code=409, detail="Use this saved run's Force release controls.")
    if isinstance(body, SafeRepairControlRequest):
        require_step_up(body.password.get_secret_value(), db, context)
        job = db.scalar(select(AttendanceRecoveryJob).where(AttendanceRecoveryJob.job_id == job_id).with_for_update())
        if job is None:
            raise HTTPException(status_code=404, detail="Repair run not found.")
        try:
            safe_repair.control(db, job, action=body.action, actor=context.username)
            db.commit()
        except RecoveryError as exc:
            raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
        return safe_repair.serialize(db, job, context.username)
    require_step_up(body.password, db, context)
    try:
        job = control_recovery_job(
            db,
            job=_recovery_job_or_404(db, job_id),
            candidate_digest=body.candidate_digest,
            typed_confirmation=body.typed_confirmation,
            action=body.action,
            actor=context.username,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
        )
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    db.commit()
    return serialize_recovery_job(db, job, include_items=True)


@app.post("/api/v2/source-corrections/preview")
def source_correction_preview(
    body: AttendanceSourceCorrectionPreviewRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, context = auth
    try:
        result = build_source_correction_preview(db, body.corrections)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    result["preview_signature"] = sign_recovery_preview(digest=result["candidate_digest"], expires_at=result["preview_expires_at"], actor=context.username, action="CREATE_TIMESTAMP_CORRECTION")
    result.pop("_candidate_rows", None)
    result["confirmation"] = f"CORRECT {result['counts']['eligible']} SOURCE TIMESTAMPS"
    return result


@app.get("/api/v2/source-corrections/candidates")
def source_correction_candidates(
    limit: int = Query(default=100, ge=1, le=500),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    return list_source_correction_candidates(db, limit=limit)


@app.get("/api/v2/source-corrections/evidence/{evidence_id}")
def source_correction_evidence_detail(
    evidence_id: int,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    try:
        return hikvision_source_evidence_detail(db, evidence_id)
    except RecoveryError as exc:
        raise HTTPException(status_code=404, detail={"code": exc.code, "message": str(exc)}) from exc


@app.post("/api/v2/source-corrections/evidence/{evidence_id}/reveal")
def reveal_source_correction_evidence(
    evidence_id: int,
    body: SourceExceptionActionRequest,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    try:
        result = reveal_hikvision_source_evidence(
            db,
            evidence_id=evidence_id,
            actor=context.username,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
        )
    except RecoveryError as exc:
        status = 404 if exc.code == "SOURCE_MISSING" else 409
        raise HTTPException(status_code=status, detail={"code": exc.code, "message": str(exc)}) from exc
    db.commit()  # Protected bytes cannot precede their durable access audit.
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return result


@app.post("/api/v2/source-corrections/jobs", status_code=201)
def create_source_correction_recovery_job(
    body: AttendanceSourceCorrectionCreateRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    try:
        require_step_up(body.password, db, context)
        existing = db.scalar(select(AttendanceRecoveryJob).where(AttendanceRecoveryJob.idempotency_key == body.idempotency_key))
        if existing:
            if existing.actor != context.username or existing.action != "CREATE_TIMESTAMP_CORRECTION" or existing.candidate_digest != body.candidate_digest or existing.reason != body.reason.strip():
                raise RecoveryError("Idempotency key was already used for a different batch.", "IDEMPOTENCY_CONFLICT")
            return serialize_recovery_job(db, existing, include_items=True)
        verify_recovery_preview(digest=body.candidate_digest, expires_at=body.preview_expires_at, actor=context.username, action="CREATE_TIMESTAMP_CORRECTION", signature=body.preview_signature)
        preview = build_source_correction_preview(db, body.corrections)
        if ensure_utc(body.preview_expires_at) <= utc_now():
            raise RecoveryError("The correction preview has expired; generate a new preview.", "PREVIEW_EXPIRED")
        expected_confirmation = f"CORRECT {preview['counts']['eligible']} SOURCE TIMESTAMPS"
        if body.typed_confirmation.strip() != expected_confirmation:
            raise RecoveryError("Typed confirmation does not match the frozen correction scope.", "CONFIRMATION_MISMATCH")
        job = create_source_correction_job(
            db,
            corrections=body.corrections,
            candidate_digest=body.candidate_digest,
            actor=context.username,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
            preview_expires_at=body.preview_expires_at,
        )
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    db.commit()
    return serialize_recovery_job(db, job, include_items=True)


@app.post("/device/v2/onboard")
async def onboard(
    request: Request,
    body: OnboardRequest,
    x_zone_mac: str | None = Header(default=None, alias="X-Zone-MAC"),
    timestamp: str | None = Header(default=None, alias="X-ADD-Timestamp"),
    nonce: str | None = Header(default=None, alias="X-ADD-Nonce"),
    supplied_body_hash: str | None = Header(default=None, alias="X-ADD-Body-SHA256"),
    signature: str | None = Header(default=None, alias="X-ADD-Signature"),
    db: Session = Depends(get_db),
):
    if not all([x_zone_mac, timestamp, nonce, supplied_body_hash, signature]):
        raise HTTPException(status_code=401, detail="Missing signed onboarding headers.")
    try:
        header_mac = normalize_mac(x_zone_mac or "")
    except ValueError as exc:
        raise HTTPException(status_code=401, detail=str(exc)) from exc
    if header_mac != body.hardware_id:
        raise HTTPException(status_code=401, detail="Onboarding MAC does not match the body.")
    if db.scalar(
        select(OnboardingNonce).where(
            OnboardingNonce.hardware_id == header_mac,
            OnboardingNonce.nonce == nonce,
        )
    ):
        raise HTTPException(status_code=409, detail="Onboarding nonce replay rejected.")
    raw_body = await request.body()
    try:
        verified = verify_onboarding_signature(
            mac=header_mac,
            method=request.method,
            path=request.url.path,
            timestamp=timestamp or "",
            nonce=nonce or "",
            supplied_body_hash=supplied_body_hash or "",
            signature=signature or "",
            body=raw_body,
        )
    except Exception:
        verified = False
    if not verified:
        raise HTTPException(status_code=401, detail="Invalid or expired onboarding signature.")
    # Serialize onboarding for one MAC. This closes both the nonce-check race
    # and the first-onboard unique-hardware race without locking the fleet.
    if db.bind is not None and db.bind.dialect.name == "postgresql":
        db.execute(
            text("SELECT pg_advisory_xact_lock(hashtextextended(:hardware_id, 0))"),
            {"hardware_id": header_mac},
        )
    if db.scalar(
        select(OnboardingNonce).where(
            OnboardingNonce.hardware_id == header_mac,
            OnboardingNonce.nonce == nonce,
        )
    ):
        raise HTTPException(status_code=409, detail="Onboarding nonce replay rejected.")

    db.add(
        OnboardingNonce(
            hardware_id=header_mac,
            nonce=nonce or "",
            request_timestamp=parse_datetime(timestamp or ""),
        )
    )
    try:
        connector, token, created = onboard_connector(
            db,
            hardware_id=header_mac,
            zone_id=body.zone_id,
            zone_name=body.zone_name,
            device_id=body.device_id,
            firmware_version=body.firmware_version,
            firmware_family=body.firmware_family,
            expected_serial=body.expected_serial,
            actor=f"esp:{header_mac}",
            ip_address=client_ip(request),
        )
    except ValueError as exc:
        # A MAC ADD knows under the other family is refused (rolled back) as
        # before; the ESP now gets a conflict it can log instead of a 500.
        if str(exc) != "FIRMWARE_FAMILY_MISMATCH":
            raise
        raise HTTPException(
            status_code=409,
            detail=(
                "FIRMWARE_FAMILY_MISMATCH: ADD registers this ESP for the other "
                "firmware family, so it cannot onboard with this firmware."
            ),
        ) from exc
    from zk_add.provisioning_api import correlate_onboarding

    provisioning_session = correlate_onboarding(db, connector)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Onboarding replay or conflict rejected.") from exc
    ws_url = f"{settings.public_device_ws_url}?connector_id={connector.connector_id}"
    if provisioning_session:
        await browser_events.publish(
            "provisioning",
            {"session_id": provisioning_session.session_id, "state": provisioning_session.state},
        )
    return {
        "ok": True,
        "created": created,
        "connector_id": connector.connector_id,
        "device_token": token,
        "ws_url": ws_url,
        "schema_version": "2",
        "token_overlap_seconds": settings.onboarding_token_overlap_seconds,
    }


@app.get("/api/v1/devices")
def list_devices(
    state: str | None = None,
    q: str | None = None,
    view: Literal["full", "list"] = "full",
    include_removed: bool = False,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Every device. view=list returns the slim rows (serialize_connector).

    Boards removed from ADD are left out unless include_removed=true; their
    detail page (GET /api/v1/devices/{connector_id}) keeps working for history.
    """
    db, _context = auth
    # serialize_connector reads connector.zkt_device: load them in one query.
    statement = (
        select(Connector).options(selectinload(Connector.zkt_device)).order_by(Connector.display_name.asc())
    )
    if not include_removed:
        statement = statement.where(Connector.removed_at.is_(None))
    if state:
        statement = statement.where(Connector.lifecycle_state == state.upper())
    if q:
        like = f"%{q.strip()}%"
        statement = statement.where(
            or_(
                Connector.display_name.ilike(like),
                Connector.zone_name.ilike(like),
                Connector.connector_id.ilike(like),
                Connector.hardware_id.ilike(like),
            )
        )
    rows = db.scalars(statement).all()
    if not state and not q:
        # Every connector is loaded: refresh the remembered fleet for names.
        device_names.remember_fleet(rows)
    healths = evaluate_health_batch(db, rows)
    # Written out in this worker thread. FastAPI would do the same two steps on the
    # event loop, where every page and every board waits for them.
    if include_removed:
        return JSONResponse(jsonable_encoder({"rows": [
            {**serialize_connector(row, health=healths[row.id], view=view),
             **device_removal.removal_fields(row)}
            for row in rows
        ]}))
    return JSONResponse(jsonable_encoder({"rows": [
        serialize_connector(row, health=healths[row.id], view=view) for row in rows
    ]}))


def connector_or_404(db: Session, connector_id: str) -> Connector:
    row = db.scalar(select(Connector).where(Connector.connector_id == connector_id))
    if row is None:
        raise HTTPException(status_code=404, detail="Connector not found.")
    return row


@app.get("/api/v1/devices/{connector_id}")
def get_device(connector_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin)):
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    active_command = db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
        ).order_by(DeviceCommand.created_at.asc()).limit(1)
    )
    # A change of a person that was dropped or failed stays readable for three
    # days (over a weekend), until a newer change is made. It has its own key:
    # active_command means "busy" for every page that reads it.
    ended_user_command = None if active_command else db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.command_type.in_(["CREATE_USER", "UPDATE_USER", "DELETE_USER", "GRANT_TEMP_ADMIN"]),
            DeviceCommand.created_at >= utc_now() - timedelta(hours=72),
            ~DeviceCommand.idempotency_key.like("bulk-delete:%"),
        ).order_by(DeviceCommand.created_at.desc(), DeviceCommand.id.desc()).limit(1)
    )
    if ended_user_command and ended_user_command.status not in {"EXPIRED", "FAILED"}:
        ended_user_command = None
    active_lease = None
    if connector.zkt_device:
        active_lease = db.scalar(
            select(TemporaryAdminLease).where(
                TemporaryAdminLease.zkt_device_id == connector.zkt_device.id,
                TemporaryAdminLease.state.in_(["GRANTING", "ACTIVE", "REVOKING", "OVERDUE"]),
            ).order_by(TemporaryAdminLease.requested_at.desc()).limit(1)
        )
    health = evaluate_health(db, connector)
    row = serialize_connector(connector)
    status = row["public_status"] or {}
    return {
        **row,
        "health": health_detail(db, connector, health),
        "active_command": command_response(active_command) if active_command else None,
        "ended_user_command": command_response(ended_user_command) if ended_user_command else None,
        "active_lease": (
            serialize_lease(active_lease, db.get(DeviceUser, active_lease.device_user_id))
            if active_lease else None
        ),
        # Read-side figures for the device page; the /status answer's since
        # and reason, so the page and /status never disagree.
        "attendance_today": device_attendance_today(db, connector),
        "status_since": status.get("since"),
        "offline_reason": status.get("reason_code"),
        # A removed board's page stays reachable from attendance history.
        **device_removal.removal_fields(connector),
    }


def device_attendance_today(db: Session, connector: Connector) -> dict | None:
    from zk_add.device_detail import attendance_today

    try:
        return attendance_today(db, connector, cached=_dashboard_cache_applies(db))
    except dashboard_cache.DashboardCacheUnavailable:
        return None


@app.get("/api/v1/device-health/shadow")
def device_health_shadow(auth: tuple[Session, AdminContext] = Depends(require_admin)):
    """Read-only: where the derived lifecycle and error differ from the stored pair."""
    db, _context = auth
    return shadow_report(db)


@app.patch("/api/v1/devices/{connector_id}/spare")
async def update_device_spare_state(
    request: Request,
    connector_id: str,
    body: DeviceSpareUpdateRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    connector = connector_or_404(db, connector_id)
    previous = connector.is_spare
    if previous != body.spare and connector.redundancy_role != "STANDALONE":
        # A spare is out of the fleet; a main device or backup must leave its
        # -DUP group first so the other board is not left half-linked.
        raise HTTPException(status_code=409, detail={
            "code": "UNLINK_FIRST",
            "message": "This device is linked as a main device or backup. Unlink it first (UNLINK_FIRST).",
        })
    if previous != body.spare:
        connector.is_spare = body.spare
        connector.updated_at = utc_now()
        append_audit(
            db,
            actor=context.username,
            action="DEVICE_MARKED_SPARE" if body.spare else "DEVICE_RETURNED_TO_FLEET",
            target_type="connector",
            target_id=connector.connector_id,
            outcome="SUCCESS",
            ip_address=client_ip(request),
            before={"is_spare": previous},
            after={"is_spare": body.spare},
        )
        db.commit()
        await browser_events.publish(
            "device",
            {"connector_id": connector.connector_id, "is_spare": connector.is_spare},
        )
    return serialize_connector(connector)


from pydantic import BaseModel as _RedundancyModel, Field as _RedundancyField  # noqa: E402


class DeviceRedundancyRequest(_RedundancyModel):
    """LINK this board as a backup of a main device, UNLINK it, or PROMOTE it to main."""

    action: Literal["LINK", "UNLINK", "PROMOTE"]
    # The main device's connector_id (uuid); LINK only.
    primary_connector_id: str | None = _RedundancyField(default=None, min_length=1, max_length=100)
    idempotency_key: str = _RedundancyField(min_length=8, max_length=120)


@app.post("/api/v1/devices/{connector_id}/redundancy")
async def update_device_redundancy(
    request: Request,
    connector_id: str,
    body: DeviceRedundancyRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click, like the spare toggle: no password (owner decision, October).

    Refusals answer {"detail": {"code", "message"}}: 409 SELF_LINK, BACKUP_CHAIN,
    NOT_IN_SERVICE, IS_SPARE, FAMILY_MISMATCH, UNLINK_FIRST, NOT_A_BACKUP,
    ADMIN_LEASE_ACTIVE, USER_DELETION_RUNNING, RECONCILIATION_RUNNING; 404/422
    PRIMARY_NOT_FOUND, UNSUPPORTED_PAIR, SERIAL_DIFFERS, DEVICE_BUSY. A repeat
    that already holds changes nothing.
    """
    from zk_add.redundancy import apply_redundancy_action

    db, context = auth
    ip_address = client_ip(request)

    def persist() -> tuple[bool, list[dict], dict]:
        # Off the event loop: a board's own message holds its row lock, so the
        # UPDATEs here may wait up to the lock timeout.
        connector = connector_or_404(db, connector_id)
        changed, members = apply_redundancy_action(
            db, connector, action=body.action, primary_connector_id=body.primary_connector_id,
            actor=context.username, ip_address=ip_address, idempotency_key=body.idempotency_key,
        )
        if changed:
            db.commit()
        events = [{"connector_id": member.connector_id, "redundancy_role": member.redundancy_role}
                  for member in members] if changed else []
        return changed, events, serialize_connector(connector)

    try:
        _changed, events, payload = await run_in_threadpool(persist)
    except OperationalError as exc:
        db.rollback()
        if not database_busy(exc):
            raise
        raise HTTPException(status_code=409, detail={
            "code": "DEVICE_BUSY",
            "message": "This device is busy sending data to ADD. Try again in a few seconds (DEVICE_BUSY)",
        }) from exc
    for data in events:
        await browser_events.publish("device", data)
    return payload


@app.get("/api/v1/devices/{connector_id}/comm-key")
def get_device_comm_key_state(
    connector_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    return serialize_comm_key_state(db, connector)


@app.post("/api/v1/devices/{connector_id}/comm-key/changes", status_code=202)
async def change_device_comm_key(
    request: Request,
    connector_id: str,
    body: CommKeyChangeRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt:
        active_lease = db.scalar(
            select(TemporaryAdminLease).where(
                TemporaryAdminLease.zkt_device_id == zkt.id,
                TemporaryAdminLease.state.in_(["GRANTING", "ACTIVE", "REVOKING", "OVERDUE"]),
            )
        )
        if active_lease:
            raise HTTPException(
                status_code=409,
                detail="COMM Key changes are blocked by an active enrollment lease.",
            )
    try:
        operation, command = create_comm_key_change(
            db,
            connector=connector,
            new_key=body.new_key.get_secret_value(),
            mode=body.mode,
            expected_revision=body.expected_revision,
            expected_terminal_serial=body.expected_terminal_serial,
            reason=body.reason,
            typed_confirmation=body.typed_confirmation,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="COMM Key protection is unavailable.") from exc
    append_audit(
        db,
        actor=context.username,
        action="COMM_KEY_CHANGE_STEP_UP_CONFIRMED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome=operation.status,
        ip_address=client_ip(request),
        after={
            "operation_id": operation.operation_id,
            "mode": operation.mode,
            "expected_terminal_serial": operation.expected_terminal_serial,
            "reason": operation.reason,
            "provisional_serial_attestation": bool(
                zkt and zkt.terminal_binding_state == "RECOVERY_EXPECTED_SERIAL"
            ),
        },
    )
    db.commit()
    if command is not None:
        await dispatch_command(connector, command)
    response = {
        "state": serialize_comm_key_state(db, connector),
        "operation": serialize_comm_key_operation(operation),
        "command": command_response(command) if command else None,
    }
    await browser_events.publish(
        "device",
        {
            "connector_id": connector.connector_id,
            "comm_key_state": response["state"]["management_state"],
        },
    )
    return response


@app.post("/api/v1/devices/{connector_id}/comm-key/reveal")
def reveal_device_comm_key(
    request: Request,
    connector_id: str,
    body: CommKeyRevealRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    rate_limit_key = f"{context.username}:{client_ip(request)}:{connector_id}"
    if not comm_key_reveal_rate_limiter.allow(rate_limit_key):
        raise HTTPException(
            status_code=429,
            detail="Too many COMM Key reveal attempts. Try again later.",
            headers={"Retry-After": "900"},
        )
    # Count every admitted attempt, including an incorrect password. The API
    # runs one production worker, matching the existing login limiter model.
    comm_key_reveal_rate_limiter.fail(rate_limit_key)
    require_step_up(body.password.get_secret_value(), db, context)
    connector = connector_or_404(db, connector_id)
    expected_confirmation = f"REVEAL {connector.display_name}"
    if not phrase_confirmed(
        body.typed_confirmation, expected_confirmation, f"REVEAL {connector.connector_id}"
    ):
        raise HTTPException(
            status_code=409,
            detail=f"Type '{expected_confirmation}' to reveal the managed key.",
        )
    try:
        comm_key, state = reveal_comm_key(db, connector=connector)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail="COMM Key protection is unavailable.") from exc
    append_audit(
        db,
        actor=context.username,
        action="COMM_KEY_REVEALED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome="SUCCEEDED",
        ip_address=client_ip(request),
        after={
            "revision": state.applied_revision,
            "verified_terminal_serial": state.expected_terminal_serial,
            "reason": body.reason,
        },
    )
    db.commit()
    return JSONResponse(
        content={
            "comm_key": comm_key,
            "applied_revision": state.applied_revision,
            "verified_terminal_serial": state.expected_terminal_serial,
            "last_verified_at": (
                state.last_verified_at.isoformat() if state.last_verified_at else None
            ),
        },
        headers={
            "Cache-Control": "no-store, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
            "X-Content-Type-Options": "nosniff",
        },
    )


@app.post("/api/v1/comm-key-operations/{operation_id}/cancel")
async def cancel_device_comm_key_operation(
    operation_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    operation = db.scalar(
        select(CommKeyOperation).where(CommKeyOperation.operation_id == operation_id)
    )
    if operation is None:
        raise HTTPException(status_code=404, detail="COMM Key operation not found.")
    try:
        connector, command, remote_cancel = cancel_comm_key_operation(
            db, operation=operation, actor=context.username
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    if remote_cancel and command is not None:
        await connector_hub.send(
            connector.connector_id,
            {
                "schema_version": "2",
                "type": "command_cancel",
                "command_id": command.command_id,
            },
        )
    return {
        "state": serialize_comm_key_state(db, connector),
        "operation": serialize_comm_key_operation(operation),
    }


@app.post(
    "/api/v1/devices/{connector_id}/terminal-binding/confirm",
    status_code=202,
)
async def confirm_device_terminal_binding(
    request: Request,
    connector_id: str,
    body: TerminalSerialConfirmRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None or not zkt.serial:
        raise HTTPException(
            status_code=409,
            detail="The authenticated connector has not reported a terminal serial.",
        )
    migrated_binding_without_pin = (
        zkt.terminal_binding_state == "CONFIRMED"
        and not zkt.expected_serial
        and zkt.confirmed_serial == zkt.serial
        and zkt.serial_confirmed_by == "MIGRATED_PREEXISTING"
    )
    # An expired or cancelled pin can leave the old binding pending even after firmware
    # recovery. Reissue only the same previously confirmed identity, retaining
    # password step-up and a new authenticated device acknowledgement.
    previous_pin = db.scalar(select(DeviceCommand).where(
        DeviceCommand.connector_id == connector.id,
        DeviceCommand.command_type == "PIN_TERMINAL_SERIAL",
    ).order_by(DeviceCommand.id.desc()).limit(1))
    expired_matching_pin = bool(
        zkt.terminal_binding_state == "PENDING_DEVICE_ACK"
        and zkt.expected_serial == zkt.serial == body.observed_serial
        # Empty after a replacement whose request ran out.
        and zkt.confirmed_serial in (None, zkt.serial)
        and previous_pin is not None and previous_pin.status in {"EXPIRED", "CANCELLED"}
        and decrypt_json(previous_pin.desired_state_encrypted).get("expected_serial") == zkt.serial
        and db.scalar(select(DeviceCommand.id).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.command_type == "PIN_TERMINAL_SERIAL",
            DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
        ).limit(1)) is None
    )
    if (zkt.terminal_binding_state != "SERIAL_CONFIRMATION_REQUIRED"
            and not migrated_binding_without_pin and not expired_matching_pin):
        raise HTTPException(
            status_code=409,
            detail="This terminal is not awaiting serial confirmation.",
        )
    if body.observed_serial != zkt.serial:
        raise HTTPException(
            status_code=409,
            detail="Observed terminal serial changed; refresh the authenticated terminal evidence.",
        )
    # Removed boards and this board's linked -DUP partner do not count, so a
    # backup can confirm its own binding to the terminal it shares.
    from zk_add.redundancy import binding_conflicts

    if binding_conflicts(db, zkt, body.observed_serial, ("confirmed_serial",)):
        raise HTTPException(status_code=409, detail="That terminal serial is already pinned.")

    zkt.expected_serial = body.observed_serial
    zkt.confirmed_serial = body.observed_serial
    zkt.terminal_binding_state = "PENDING_DEVICE_ACK"
    zkt.serial_confirmed_by = context.username
    zkt.serial_confirmed_at = utc_now()
    zkt.certification_state = "READ_ONLY"
    zkt.writes_disabled_reason = "TERMINAL_SERIAL_PENDING_DEVICE_ACK"
    try:
        command = create_command(
            db,
            connector=connector,
            command_type="PIN_TERMINAL_SERIAL",
            payload={"serial": body.observed_serial},
            expected_state={"serial": body.observed_serial},
            desired_state={"expected_serial": body.observed_serial},
            idempotency_key=body.idempotency_key,
            actor=context.username,
            expires_in_seconds=10 * 60,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    append_audit(
        db,
        actor=context.username,
        action="TERMINAL_SERIAL_CONFIRMATION_REQUESTED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome=command.status,
        ip_address=client_ip(request),
        after={
            "hardware_mac": connector.hardware_id,
            "terminal_serial": body.observed_serial,
            "command_id": command.command_id,
        },
    )
    db.commit()
    await dispatch_command(connector, command)
    await browser_events.publish(
        "device",
        {
            "connector_id": connector.connector_id,
            "terminal_binding_state": zkt.terminal_binding_state,
        },
    )
    return {
        "device": serialize_connector(connector),
        "command": command_response(command),
    }


@app.post(
    "/api/v1/devices/{connector_id}/terminal-binding/replace",
    status_code=202,
)
async def replace_device_terminal_binding(
    request: Request,
    connector_id: str,
    body: TerminalSerialReplaceRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None or not zkt.serial:
        raise HTTPException(
            status_code=409,
            detail="The authenticated connector has not reported a replacement terminal serial.",
        )
    current_serial = zkt.confirmed_serial or zkt.expected_serial
    if not current_serial or body.current_serial != current_serial:
        raise HTTPException(
            status_code=409,
            detail="The current terminal binding changed; refresh before replacing it.",
        )
    if body.observed_serial != zkt.serial:
        raise HTTPException(
            status_code=409,
            detail="Observed replacement serial changed; refresh the authenticated terminal evidence.",
        )
    if body.observed_serial == current_serial:
        raise HTTPException(status_code=409, detail="The replacement serial matches the current binding.")
    expected_confirmation = (
        f"REPLACE {connector.display_name} {current_serial} {body.observed_serial}"
    )
    if not phrase_confirmed(
        body.typed_confirmation, expected_confirmation,
        f"REPLACE {connector.connector_id} {current_serial} {body.observed_serial}",
    ):
        raise HTTPException(
            status_code=409,
            detail=f"Type '{expected_confirmation}' to confirm this terminal replacement.",
        )
    if not connector.connected or zkt.connection_state not in {"RECOVERING", "ONLINE"}:
        raise HTTPException(
            status_code=409,
            detail="A current authenticated replacement-terminal observation is required.",
        )
    from zk_add.redundancy import binding_conflicts

    if binding_conflicts(db, zkt, body.observed_serial):
        raise HTTPException(
            status_code=409,
            detail="That replacement terminal serial is already associated with another connector.",
        )

    zkt.expected_serial = body.observed_serial
    zkt.confirmed_serial = None
    zkt.terminal_binding_state = "PENDING_DEVICE_ACK"
    zkt.serial_confirmed_by = context.username
    zkt.serial_confirmed_at = utc_now()
    zkt.certification_state = "READ_ONLY"
    zkt.certification_fingerprint = None
    zkt.certification_observations = 0
    zkt.writes_disabled_reason = "TERMINAL_SERIAL_PENDING_DEVICE_ACK"
    try:
        command = create_command(
            db,
            connector=connector,
            command_type="PIN_TERMINAL_SERIAL",
            payload={"serial": body.observed_serial},
            expected_state={"serial": body.observed_serial},
            desired_state={"expected_serial": body.observed_serial},
            idempotency_key=body.idempotency_key,
            actor=context.username,
            expires_in_seconds=10 * 60,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    append_audit(
        db,
        actor=context.username,
        action="TERMINAL_BINDING_REPLACEMENT_REQUESTED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome=command.status,
        ip_address=client_ip(request),
        before={"terminal_serial": current_serial},
        after={
            "hardware_mac": connector.hardware_id,
            "terminal_serial": body.observed_serial,
            "command_id": command.command_id,
            "reason": body.reason,
        },
    )
    db.commit()
    await dispatch_command(connector, command)
    await browser_events.publish(
        "device",
        {
            "connector_id": connector.connector_id,
            "terminal_binding_state": zkt.terminal_binding_state,
        },
    )
    return {
        "device": serialize_connector(connector),
        "command": command_response(command),
    }


def reconciliation_or_404(db: Session, job_id: str) -> ReconciliationJob:
    row = db.scalar(
        select(ReconciliationJob).where(ReconciliationJob.job_id == job_id)
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Reconciliation job not found.")
    return row


@app.put("/api/v1/devices/{connector_id}/hikvision-write-exception")
def configure_hikvision_write_exception(
    connector_id: str, body: HikvisionWriteExceptionRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    from zk_add.hikvision_write_exception import configure
    from zk_add.service import auto_certify_zkt
    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    connector = connector_or_404(db, connector_id)
    try:
        result = configure(db, connector, actor=context.username,
                           **body.model_dump(exclude={"password"}))
        auto_certify_zkt(db, connector, connector.zkt_device)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return result


@app.put("/api/v1/devices/{connector_id}/hikvision-policy")
def configure_hikvision_policy(
    connector_id: str,
    body: HikvisionPolicyRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    from zk_add.hikvision_delivery import configure_policy
    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    connector = connector_or_404(db, connector_id)
    try:
        policy = configure_policy(db, connector, actor=context.username,
                                  **body.model_dump(exclude={"password"}))
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return {"enabled": policy.enabled, "profile_id": policy.profile_id,
            "mapping_revision": policy.mapping_revision, "capture_mode": "poll",
            "poll_interval_seconds": 2, "identity_rule": "name-cnic",
            "stored_event_recheck": "QUEUED" if policy.recheck_after_id is not None else "IDLE"}


@app.get("/api/v1/devices/{connector_id}/reconciliations/preflight")
def reconciliation_preflight(
    connector_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    return preflight_reconciliation(db, connector_or_404(db, connector_id))


@app.post(
    "/api/v1/devices/{connector_id}/reconciliations/full-history",
    status_code=201,
)
async def start_full_history_reconciliation(
    connector_id: str,
    body: ReconciliationCreateRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    # One click: the admin session and CSRF token authorize it; reason,
    # confirmation and password are no longer asked for.
    db, context = auth
    connector = connector_or_404(db, connector_id)
    try:
        job = create_reconciliation_job(
            db,
            connector=connector,
            actor=context.username,
            idempotency_key=body.idempotency_key,
            scope=body.scope,
        )
    except ReconciliationBlocked as exc:
        # A backup or removed board: the code tells the UI to send the
        # operator to the main device.
        raise HTTPException(status_code=409, detail={"code": exc.code, "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    await browser_events.publish(
        "reconciliation", {"job_id": job.job_id, "status": job.status}
    )
    return serialize_job(db, job, include_events=True)


@app.post("/api/v1/reconciliations/bulk")
async def start_bulk_reconciliation(
    body: ReconciliationBulkCreateRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth

    def create_all() -> dict:
        created = create_bulk_reconciliation_jobs(
            db,
            connector_ids=body.connector_ids,
            actor=context.username,
            idempotency_key=body.idempotency_key,
            scope=body.scope,
        )
        db.commit()
        return created

    # Up to 100 preflights and inserts: keep them off the event loop.
    result = await run_in_threadpool(create_all)
    for row in result["results"]:
        if row["outcome"] == "CREATED":
            await browser_events.publish(
                "reconciliation", {"job_id": row["job_id"], "status": row["status"]}
            )
    return result


@app.post("/api/v1/reconciliations/clear-history")
async def clear_reconciliation_history_route(
    body: ReconciliationClearHistoryRequest | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    # Committed batches over the whole history: keep them off the event loop.
    try:
        result = await run_in_threadpool(
            clear_reconciliation_history,
            db,
            actor=context.username,
            request_id=body.idempotency_key if body else None,
        )
    except OperationalError as exc:
        if not database_busy(exc):
            raise
        # Batches already committed stay done; pressing again finishes the rest.
        raise HTTPException(status_code=503, detail={
            "code": "ADD_BUSY", "message": "ADD's database is busy. Press Clear reconcile history again to finish."
        }) from exc
    await browser_events.publish("reconciliation", {"history_cleared": True})
    return result


@app.get("/api/v1/reconciliations")
def list_reconciliations(
    connector_id: str | None = None,
    status: str | None = None,
    status_group: str | None = None,
    zone_id: str | None = None,
    q: str | None = Query(default=None, max_length=120),
    cursor: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=500),
    include_archived: bool = False,
    division: str | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    try:
        chosen_division = connector_naming.parse_division(division)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    # Archived jobs leave the dashboard and its totals; their evidence stays
    # readable by job ID and by every check that uses it.
    visible = [] if include_archived else [ReconciliationJob.archived_at.is_(None)]
    if chosen_division is not None:
        # Life / Health narrows the rows and the totals alike.
        visible.append(ReconciliationJob.connector_id.in_(
            connector_naming.connector_ids_for_division(db, chosen_division)
        ))
    clauses = [*visible]
    if connector_id:
        connector = connector_or_404(db, connector_id)
        clauses.append(ReconciliationJob.connector_id == connector.id)
    if status:
        clauses.append(ReconciliationJob.status == status.upper())
    if zone_id:
        clauses.append(Connector.zone_id == zone_id)
    if q and q.strip():
        term = _search_term(q)
        clauses.append(
            or_(
                ReconciliationJob.job_id.ilike(term),
                Connector.connector_id.ilike(term),
                Connector.device_id.ilike(term),
                Connector.display_name.ilike(term),
                Connector.zone_id.ilike(term),
                Connector.hardware_id.ilike(term),
                ReconciliationJob.terminal_serial.ilike(term),
            )
        )
    open_job = ReconciliationJob.status.in_(["QUEUED", "RUNNING"])
    # Same rule as the tile in reconciliation_scheduler_state.
    waiting_job = and_(
        open_job,
        ReconciliationJob.capture_certified_at.is_(None),
        or_(
            ReconciliationJob.wait_reason.is_not(None),
            ReconciliationJob.phase.not_in(WORKING_PHASES),
        ),
    )
    status_groups = {
        "ACTIVE": and_(open_job, ~waiting_job),
        "QUEUED_WAITING": waiting_job,
        "PAUSED": ReconciliationJob.status.in_(
            ["PAUSED", "PAUSE_REQUESTED", "CANCEL_REQUESTED"]
        ),
        "ATTENTION": ReconciliationJob.status.in_(
            ["NEEDS_ATTENTION", "FAILED", "INVALIDATED"]
        ),
        "COMPLETED": ReconciliationJob.status == "COMPLETED",
        "CANCELLED": ReconciliationJob.status == "CANCELLED",
    }
    if status_group:
        normalized_group = status_group.upper()
        if normalized_group not in status_groups:
            raise HTTPException(status_code=422, detail="Unknown reconciliation status group.")
        clauses.append(status_groups[normalized_group])

    filtered_total = db.scalar(
        select(func.count(ReconciliationJob.id))
        .join(Connector, ReconciliationJob.connector_id == Connector.id)
        .where(*clauses)
    ) or 0
    statement = (
        select(ReconciliationJob)
        .join(Connector, ReconciliationJob.connector_id == Connector.id)
        .where(*clauses)
    )
    if cursor is not None:
        statement = statement.where(ReconciliationJob.id < cursor)
    fetched = list(
        db.scalars(
            statement.order_by(ReconciliationJob.id.desc()).limit(limit + 1)
        ).all()
    )
    rows = fetched[:limit]
    next_cursor = rows[-1].id if len(fetched) > limit and rows else None
    totals = {
        "all": int(db.scalar(select(func.count(ReconciliationJob.id)).where(*visible)) or 0),
        "active": int(
            db.scalar(
                select(func.count(ReconciliationJob.id)).where(status_groups["ACTIVE"], *visible)
            )
            or 0
        ),
        "queued_waiting": int(
            db.scalar(
                select(func.count(ReconciliationJob.id)).where(
                    status_groups["QUEUED_WAITING"], *visible
                )
            )
            or 0
        ),
        "paused": int(
            db.scalar(
                select(func.count(ReconciliationJob.id)).where(status_groups["PAUSED"], *visible)
            )
            or 0
        ),
        "attention": int(
            db.scalar(
                select(func.count(ReconciliationJob.id)).where(
                    status_groups["ATTENTION"], *visible
                )
            )
            or 0
        ),
        "completed": int(
            db.scalar(
                select(func.count(ReconciliationJob.id)).where(
                    status_groups["COMPLETED"], *visible
                )
            )
            or 0
        ),
        "cancelled": int(
            db.scalar(
                select(func.count(ReconciliationJob.id)).where(
                    status_groups["CANCELLED"], *visible
                )
            )
            or 0
        ),
    }
    row_connectors = {
        connector.id: connector
        for connector in db.scalars(
            select(Connector).where(Connector.id.in_({row.connector_id for row in rows}))
        ).all()
    } if rows else {}
    return {
        "enabled": settings.reconciliation_enabled,
        "scheduler": reconciliation_scheduler_state(db),
        "rows": [
            {
                **serialize_job(db, row, reuse_assurance=_dashboard_cache_applies(db)),
                **(connector_naming.naming(row_connectors[row.connector_id])
                   if row.connector_id in row_connectors else {}),
            }
            for row in rows
        ],
        "next_cursor": next_cursor,
        "filtered_total": int(filtered_total),
        "totals": totals,
    }


@app.get("/api/v1/reconciliations/{job_id}")
def get_reconciliation(
    job_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    return serialize_job(db, reconciliation_or_404(db, job_id), include_events=True)


@app.get("/api/v1/reconciliations/{job_id}/evidence")
def get_reconciliation_evidence(
    job_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    job = reconciliation_or_404(db, job_id)
    return {
        "schema_version": "1",
        "policy": "APPEND_ONLY_MEMBERSHIP",
        "job": serialize_job(db, job, include_events=True),
    }


@app.get("/api/v1/source-exceptions")
def source_exceptions(
    job_id: str | None = None,
    device_id: str | None = None,
    disposition: str | None = None,
    error_code: str | None = None,
    review_state: str | None = None,
    ordinal: int | None = Query(default=None, ge=0),
    corrected: bool | None = None,
    cursor: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=500),
    division: str | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    try:
        chosen_division = connector_naming.parse_division(division)
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    job = reconciliation_or_404(db, job_id) if job_id else None
    connector_pk = None
    if device_id:
        connector_pk = connector_or_404(db, device_id).id
    if job is not None and connector_pk is not None and job.connector_id != connector_pk:
        raise HTTPException(
            status_code=422,
            detail="The selected device does not belong to the reconciliation job.",
        )
    if disposition and disposition not in {"INVALID_TIME", "MALFORMED", "IDENTITY_UNRESOLVED"}:
        raise HTTPException(status_code=422, detail="Unknown source exception disposition.")
    if review_state and review_state not in {"OPEN", "REVIEWED"}:
        raise HTTPException(status_code=422, detail="Unknown source exception review state.")
    result = list_source_exceptions(
        db,
        job=job,
        connector_id=connector_pk,
        disposition=disposition,
        error_code=error_code,
        review_state=review_state,
        ordinal=ordinal,
        corrected=corrected,
        cursor=cursor,
        limit=limit,
        connector_ids=(
            connector_naming.connector_ids_for_division(db, chosen_division)
            if chosen_division is not None else None
        ),
    )
    if job is not None:
        assurance = source_exception_assurance(db, job)
        job_connector = db.get(Connector, job.connector_id)
        result["scope"] = {
            "job_id": job.job_id,
            "device_id": job_connector.connector_id if job_connector else None,
            "terminal_serial": job.terminal_serial,
            "cutoff_count": job.cutoff_count,
            "source_exception_assurance": {
                key: assurance[key]
                for key in (
                    "total",
                    "reviewed",
                    "corrected",
                    "open",
                    "invalid_time",
                    "malformed",
                    "identity_unresolved",
                    "identity_unresolved_open",
                    "state",
                    "cohort_digest",
                    "correction_ids",
                    "newest_held",
                    "newest_punch_unreceived",
                )
            },
        }
    return result


@app.get("/api/v1/attendance-quarantine")
def attendance_quarantine(
    device_id: str | None = None,
    review_state: str | None = None,
    cursor: int | None = Query(default=None, ge=1),
    limit: int = Query(default=100, ge=1, le=500),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector_pk = connector_or_404(db, device_id).id if device_id else None
    if review_state and review_state not in {"OPEN", "REVIEWED"}:
        raise HTTPException(
            status_code=422, detail="Unknown attendance quarantine review state."
        )
    return attendance_quarantine_summary(
        db,
        connector_id=connector_pk,
        review_state=review_state,
        cursor=cursor,
        limit=limit,
    )


@app.get("/api/v1/attendance-batch-replays")
def attendance_batch_replays(
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Attendance batch replays this API process has settled since it started."""
    from zk_add.attendance_batches import (
        REPLAY_LOG_INTERVAL_SECONDS,
        attendance_batch_replay_metrics,
    )

    db, _context = auth
    metrics = attendance_batch_replay_metrics()
    names = dict(
        db.execute(
            select(Connector.connector_id, Connector.display_name).where(
                Connector.connector_id.in_(list(metrics))
            )
        ).all()
    ) if metrics else {}
    return {
        "scope": "PROCESS_SINCE_START",
        "log_interval_seconds": int(REPLAY_LOG_INTERVAL_SECONDS),
        "rows": [
            {
                "connector_id": connector_id,
                "display_name": names.get(connector_id),
                "counts": counts,
            }
            for connector_id, counts in sorted(metrics.items())
        ],
    }


@app.post("/api/v1/attendance-quarantine/{item_id}/review")
def review_attendance_quarantine_endpoint(
    item_id: int,
    body: SourceExceptionActionRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    item = attendance_quarantine_item(db, item_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Attendance quarantine item not found.")
    try:
        review_attendance_quarantine(
            db,
            item=item,
            actor=context.username,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return {
        "id": item.id,
        "review_state": item.review_state,
        "reviewed_by": item.reviewed_by,
        "review_reason": item.review_reason,
        "reviewed_at": item.reviewed_at,
    }


@app.post("/api/v1/attendance-quarantine/{item_id}/reveal")
def reveal_attendance_quarantine_endpoint(
    item_id: int,
    body: SourceExceptionActionRequest,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    item = attendance_quarantine_item(db, item_id)
    if item is None:
        raise HTTPException(status_code=404, detail="Attendance quarantine item not found.")
    result = reveal_attendance_quarantine(
        db,
        item=item,
        actor=context.username,
        reason=body.reason,
        idempotency_key=body.idempotency_key,
    )
    db.commit()
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return result


@app.get("/api/v1/source-exceptions/{exception_id}")
def source_exception(
    exception_id: int,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    row = exception_or_404_row(db, exception_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Source exception not found.")
    return source_exception_detail(db, row)


@app.post("/api/v1/source-exceptions/{exception_id}/review")
async def review_source_exception_endpoint(
    exception_id: int,
    body: SourceExceptionActionRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    row = exception_or_404_row(db, exception_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Source exception not found.")
    review_source_exception(
        db,
        row=row,
        actor=context.username,
        reason=body.reason,
        idempotency_key=body.idempotency_key,
    )
    db.flush()
    affected_jobs = refresh_reconciliations_for_source_exception(db, row)
    result = source_exception_detail(db, row)
    db.commit()
    for job in affected_jobs:
        await browser_events.publish(
            "reconciliation",
            {
                "job_id": job.job_id,
                "status": job.status,
                "source_exception_state": source_exception_assurance(db, job)[
                    "state"
                ],
            },
        )
    return result


@app.post("/api/v1/source-exceptions/{exception_id}/reveal")
def reveal_source_exception_endpoint(
    exception_id: int,
    body: SourceExceptionActionRequest,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    row = exception_or_404_row(db, exception_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Source exception not found.")
    try:
        result = reveal_source_exception(
            db,
            row=row,
            actor=context.username,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()  # The access audit must be durable before protected bytes leave ADD.
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return result


@app.get("/api/v1/devices/{connector_id}/source-evidence")
def zkt_source_evidence_list(
    connector_id: str,
    response: Response,
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=20, ge=1, le=50),
    disposition: str | None = Query(default=None, max_length=50),
    newest: bool = False,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    from zk_add.zkt_source_evidence import list_evidence
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    try:
        response.headers["Cache-Control"] = "no-store, max-age=0"
        response.headers["Pragma"] = "no-cache"
        return list_evidence(db, connector, before=before, limit=limit, disposition=disposition,
                             newest=newest)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.get("/api/v1/devices/{connector_id}/source-load-baseline")
def zkt_source_load_baseline(
    connector_id: str,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    from zk_add.zkt_source_load import source_load_baseline
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    response.headers["Cache-Control"] = "no-store, max-age=0"
    try:
        return source_load_baseline(db, connector)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/v1/devices/{connector_id}/source-evidence/{manifest_id}/reveal")
def zkt_source_evidence_reveal(
    connector_id: str,
    manifest_id: int,
    body: SourceExceptionActionRequest,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    from zk_add.zkt_source_evidence import reveal_evidence
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    try:
        result = reveal_evidence(db, connector, manifest_id, actor=context.username,
                                reason=body.reason, idempotency_key=body.idempotency_key)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if result is None:
        raise HTTPException(status_code=404, detail="Source evidence not found.")
    # No protected bytes leave the service if the audit cannot commit.
    db.commit()
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return result


@app.get("/api/v1/devices/{connector_id}/zkt-custody")
def zkt_custody_status(
    connector_id: str,
    response: Response,
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=50, ge=1, le=100),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    from zk_add.zkt_custody_work import work_status
    from zk_add.zkt_custody_runtime import custody_processor
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    response.headers["Cache-Control"] = "no-store, max-age=0"
    result = work_status(db, connector, before=before, limit=limit)
    result["processor"] = custody_processor.snapshot()
    from zk_add.zkt_handoff import boundary_status
    result["source_boundary"] = boundary_status(db, connector)
    from zk_add.zkt_handoff_commit import handoff_status
    result["legacy_handoff"] = handoff_status(db, connector)
    return result


from pydantic import BaseModel, Field  # noqa: E402


class ZktHandoffIn(BaseModel):
    release_id: str = Field(min_length=1, max_length=100)
    idempotency_key: str = Field(min_length=8, max_length=120)


@app.post("/api/v1/devices/{connector_id}/zkt-custody/enable")
def enable_zkt_custody(connector_id: str, body: ZktHandoffIn,
                       auth: tuple[Session, AdminContext] = Depends(require_admin_mutation)):
    from zk_add.zkt_handoff_commit import enable_custody
    db, context = auth
    try:
        result = enable_custody(db, connector_id, release_id=body.release_id,
                               actor=context.username, idempotency_key=body.idempotency_key)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return result


@app.post("/api/v1/devices/{connector_id}/zkt-custody/handoff")
def commit_zkt_handoff(connector_id: str, body: ZktHandoffIn,
                       auth: tuple[Session, AdminContext] = Depends(require_admin_mutation)):
    from zk_add.zkt_handoff_commit import commit_handoff
    db, context = auth
    try:
        result = commit_handoff(db, connector_id, release_id=body.release_id,
                               actor=context.username, idempotency_key=body.idempotency_key)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return result


@app.get("/api/v1/devices/{connector_id}/queue-evidence")
def list_queue_evidence(
    connector_id: str,
    before: int | None = Query(default=None, ge=1),
    limit: int = Query(default=50, ge=1, le=100),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = db.scalar(select(Connector).where(Connector.connector_id == connector_id))
    if connector is None:
        raise HTTPException(status_code=404, detail="Connector not found.")
    query = select(QueueEvidence).where(QueueEvidence.connector_id == connector.id)
    if before is not None:
        query = query.where(QueueEvidence.id < before)
    rows = list(db.scalars(query.order_by(QueueEvidence.id.desc()).limit(limit + 1)))
    return {
        "rows": [{"receipt_id": row.receipt_id, "queue": row.queue,
                  "queue_generation": row.queue_generation, "record_id": row.record_id,
                  "payload_digest": row.payload_digest, "byte_count": row.byte_count,
                  "disposition": row.disposition, "created_at": row.created_at}
                 for row in rows[:limit]],
        "next_cursor": rows[limit - 1].id if len(rows) > limit else None,
    }


@app.post("/api/v1/queue-evidence/{receipt_id}/reveal")
def reveal_queue_evidence(
    receipt_id: str,
    body: SourceExceptionActionRequest,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    row = db.scalar(select(QueueEvidence).where(QueueEvidence.receipt_id == receipt_id))
    if row is None:
        raise HTTPException(status_code=404, detail="Queue evidence not found.")
    protected = decrypt_json(row.protected_evidence)
    connector = db.get(Connector, row.connector_id)
    try:
        validated = QueueEvidenceRequest.model_validate({
            "connector_id": connector.connector_id, "queue": row.queue,
            "queue_generation": row.queue_generation, "record_id": row.record_id,
            "payload_digest": row.payload_digest, **protected,
        })
    except ValueError as exc:
        raise HTTPException(status_code=409, detail="Protected queue evidence failed verification.") from exc
    append_audit(db, actor=context.username, action="QUEUE_EVIDENCE_REVEALED",
                 target_type="queue_evidence", target_id=row.receipt_id, outcome="SUCCESS",
                 after={"reason": body.reason.strip()}, request_id=body.idempotency_key)
    db.commit()
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return {"receipt_id": row.receipt_id, "disposition": row.disposition,
            "raw_b64": validated.raw_b64, "provenance": validated.provenance.model_dump()}


@app.get("/api/v1/reconciliation-divergences/{divergence_id}")
def reconciliation_divergence_detail(
    divergence_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    row = db.scalar(
        select(ReconciliationDivergence).where(
            ReconciliationDivergence.divergence_id == divergence_id
        )
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Reconciliation divergence not found.")
    job = db.get(ReconciliationJob, row.job_id)
    return {
        "divergence_id": row.divergence_id,
        "job_id": job.job_id if job else None,
        "ordinal": row.ordinal,
        "state": row.state,
        "old_raw_digest": row.old_raw_digest,
        "new_raw_digest": row.new_raw_digest,
        "old_disposition": row.old_disposition,
        "new_disposition": row.new_disposition,
        "observations": row.observations or [],
        "evidence_available": bool(row.protected_new_raw_record),
        "created_at": row.created_at,
        "resolved_at": row.resolved_at,
    }


@app.post("/api/v1/reconciliation-divergences/{divergence_id}/reveal")
def reveal_reconciliation_divergence(
    divergence_id: str,
    body: SourceExceptionActionRequest,
    response: Response,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    row = db.scalar(
        select(ReconciliationDivergence).where(
            ReconciliationDivergence.divergence_id == divergence_id
        )
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Reconciliation divergence not found.")
    if not row.protected_new_raw_record:
        raise HTTPException(status_code=409, detail="Protected divergence evidence is unavailable.")
    raw_b64 = decrypt_text(row.protected_new_raw_record)
    try:
        raw = base64.b64decode(raw_b64, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise HTTPException(status_code=409, detail="Protected divergence evidence is invalid.") from exc
    append_audit(
        db,
        actor=context.username,
        action="RECONCILIATION_DIVERGENCE_EVIDENCE_REVEALED",
        target_type="reconciliation_divergence",
        target_id=row.divergence_id,
        outcome="SUCCESS",
        after={"reason": body.reason.strip(), "ordinal": row.ordinal},
        request_id=body.idempotency_key,
    )
    db.commit()
    response.headers["Cache-Control"] = "no-store, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return {
        "divergence_id": row.divergence_id,
        "raw_record_b64": raw_b64,
        "raw_record_hex": raw.hex(),
        "new_raw_digest": row.new_raw_digest,
    }


async def _reconciliation_action(db: Session, job_id: str, act) -> ReconciliationJob:
    """One job button. Off the event loop: it may wait for a row that a device message holds."""
    def persist() -> ReconciliationJob:
        job = act(reconciliation_or_404(db, job_id))
        db.commit()
        return job

    try:
        return await run_in_threadpool(persist)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


# Registered before the generic {action} route below, which would match first.
@app.post("/api/v1/reconciliations/{job_id}/archive")
async def archive_reconciliation(
    job_id: str,
    body: ReconciliationArchiveRequest | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    job = await _reconciliation_action(db, job_id, lambda job: archive_reconciliation_job(
        db, job=job, actor=context.username,
        request_id=body.idempotency_key if body else None,
    ))
    await browser_events.publish(
        "reconciliation", {"job_id": job.job_id, "status": job.status, "archived": True}
    )
    return await run_in_threadpool(serialize_job, db, job)


@app.post("/api/v1/reconciliations/{job_id}/cancel-and-archive")
async def cancel_and_archive_reconciliation(
    job_id: str,
    body: ReconciliationArchiveRequest | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    job = await _reconciliation_action(db, job_id, lambda job: cancel_and_archive_reconciliation_job(
        db, job=job, actor=context.username,
        idempotency_key=(body.idempotency_key if body else None) or str(uuid4()),
    ))
    await browser_events.publish(
        "reconciliation", {"job_id": job.job_id, "status": job.status, "archived": True}
    )
    return await run_in_threadpool(serialize_job, db, job)


@app.post("/api/v1/reconciliations/{job_id}/{action}")
async def control_reconciliation(
    job_id: str,
    action: str,
    body: ReconciliationControlRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    if action not in {"pause", "resume", "cancel", "retry"}:
        raise HTTPException(status_code=404, detail="Unknown reconciliation action.")
    # One click: no reason or password. A guarded retry still binds expected_state.
    db, context = auth
    job = await _reconciliation_action(db, job_id, lambda job: control_reconciliation_job(
        db, job=job, action=action, actor=context.username,
        idempotency_key=body.idempotency_key, expected_state=body.expected_state,
    ))
    await browser_events.publish(
        "reconciliation", {"job_id": job.job_id, "status": job.status}
    )
    return await run_in_threadpool(serialize_job, db, job, include_events=True)


@app.get("/api/v1/users")
def list_users(
    device_id: str,
    q: str | None = None,
    cnic: str | None = None,
    privilege: int | None = None,
    present: bool = True,
    limit: int = Query(default=100, ge=1, le=500),
    cursor: str | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = connector_or_404(db, device_id)
    if not connector.zkt_device:
        return {"rows": [], "next_cursor": None}
    statement = select(DeviceUser).where(
        DeviceUser.zkt_device_id == connector.zkt_device.id,
        DeviceUser.present == present,
    )
    if cursor:
        statement = statement.where(DeviceUser.id > cursor)
    if q:
        like = f"%{q.strip()}%"
        statement = statement.where(
            or_(DeviceUser.display_name.ilike(like), DeviceUser.user_id.ilike(like), DeviceUser.uid.ilike(like))
        )
    if cnic:
        normalized = normalize_cnic(cnic)
        if normalized is None:
            raise HTTPException(status_code=422, detail="CNIC must contain exactly 13 digits.")
        try:
            lookup = cnic_lookup(normalized)
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        statement = statement.where(DeviceUser.cnic_lookup_hash == lookup)
    if privilege is not None:
        statement = statement.where(DeviceUser.privilege == privilege)
    rows = db.scalars(statement.order_by(DeviceUser.id.asc()).limit(limit + 1)).all()
    next_cursor = rows[limit - 1].id if len(rows) > limit else None
    resolutions = valid_identity_resolutions(db, zkt=connector.zkt_device)
    return {
        "rows": [
            serialize_user(
                row,
                identity_resolution=resolutions.get(row.cnic_lookup_hash or ""),
            )
            for row in rows[:limit]
        ],
        "next_cursor": next_cursor,
    }


@app.get("/api/v2/devices/{connector_id}/users")
def list_device_users_v2(
    connector_id: str,
    q: str | None = None,
    cnic: str | None = None,
    privilege: int | None = None,
    identity: str | None = None,
    present: bool = True,
    limit: int = Query(default=200, ge=1, le=500),
    cursor: int | None = None,
    sort: Literal["problems", "name", "employee_id", "newest"] | None = None,
    offset: int = Query(default=0, ge=0),
    shift_worker: bool | None = None,
    changing: bool | None = None,
    added_within_days: int | None = Query(default=None, ge=1, le=90),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """People on one machine.

    Without sort the rows keep today's id order and cursor paging. With sort
    they page by offset (next_offset). total counts everyone on the machine,
    filtered_total the rows that match every filter.
    """
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        return {"rows": [], "next_cursor": None, "device": serialize_connector(connector)}
    statement = select(DeviceUser).where(
        DeviceUser.zkt_device_id == zkt.id,
        DeviceUser.present == present,
        DeviceUser.lifecycle_state == ("ACTIVE" if present else "DELETED"),
    )
    if cursor:
        statement = statement.where(DeviceUser.id > cursor)
    # Every typed word must match, so two spaces between names do no harm.
    for word in (q or "").split():
        like = people_read._like(word)
        statement = statement.where(
            or_(
                DeviceUser.display_name.ilike(like, escape="\\"),
                DeviceUser.user_id.ilike(like, escape="\\"),
                DeviceUser.uid.ilike(like, escape="\\"),
            )
        )
    if cnic:
        normalized = normalize_cnic(cnic)
        if normalized is None:
            raise HTTPException(status_code=422, detail="CNIC must contain exactly 13 digits.")
        statement = statement.where(DeviceUser.cnic_lookup_hash == cnic_lookup(normalized))
    if privilege is not None:
        statement = statement.where(DeviceUser.privilege == privilege)
    if shift_worker is not None:
        statement = statement.where(DeviceUser.shift_worker.is_(shift_worker))
    if changing is not None:
        statement = statement.where(
            DeviceUser.current_command_id.is_not(None) if changing else DeviceUser.current_command_id.is_(None)
        )
    rows = list(db.scalars(statement.order_by(DeviceUser.id.asc())).all())
    integrity, conflict_members, resolutions_by_user = device_user_identity_integrity(
        db, zkt=zkt
    )
    first_read = people_read.first_list_read_at(db, zkt)
    added_recently = people_read.added_since(first_read, people_read.ADDED_RECENTLY_DAYS)
    if added_within_days is not None:
        added = people_read.added_since(first_read, added_within_days)
        rows = [row for row in rows if added(row)]
    if identity == "COMPLETE":
        rows = [
            row
            for row in rows
            if row.cnic_lookup_hash
            and (row.identity_conflict_code is None or row.id in resolutions_by_user)
        ]
    elif identity == "MISSING":
        rows = [
            row
            for row in rows
            if not row.cnic_lookup_hash
            or (row.identity_conflict_code is not None and row.id not in resolutions_by_user)
        ]
    elif identity == "CONFLICT":
        rows = [
            row
            for row in rows
            if row.identity_conflict_code is not None and row.id not in resolutions_by_user
        ]
    elif identity == "RESOLVED_ALIAS":
        rows = [row for row in rows if row.id in resolutions_by_user]
    elif identity in {"NO_CNIC", "TYPED_WRONG"}:
        from zk_add.identity import suspect_cnic_name

        typed_wrong = {
            row.id for row in rows
            if not row.cnic_lookup_hash and suspect_cnic_name(decrypt_text(row.machine_name_encrypted))
        }
        rows = [
            row for row in rows
            if not row.cnic_lookup_hash and ((row.id in typed_wrong) == (identity == "TYPED_WRONG"))
        ]

    def needs_fixing(row: DeviceUser) -> bool:
        return not row.cnic_lookup_hash or (
            row.identity_conflict_code is not None and row.id not in resolutions_by_user
        )

    filtered_total = len(rows)
    next_cursor = None
    next_offset = None
    if sort is None:
        page = rows[:limit]
        next_cursor = rows[limit - 1].id if len(rows) > limit else None
    else:
        ordered = people_read.sort_users(rows, sort, needs_fixing=needs_fixing)
        page = ordered[offset:offset + limit]
        next_offset = offset + limit if len(ordered) > offset + limit else None
    commands = people_read.command_ids(db, page)
    return {
        "rows": [
            serialize_user(
                row,
                zkt=zkt,
                identity_conflict_members=conflict_members.get(row.id, []),
                identity_resolution=resolutions_by_user.get(row.id),
                added_recently=added_recently(row),
                current_command_id=commands.get(row.current_command_id),
            )
            for row in page
        ],
        "next_cursor": next_cursor,
        "next_offset": next_offset,
        "total": integrity["total_users"] if present else filtered_total,
        "filtered_total": filtered_total,
        "device": serialize_connector(connector),
        "identity_integrity": integrity,
    }


PEOPLE_SUMMARY_KEY = "people_summary"


@app.get("/api/v2/people/summary")
def people_summary(auth: tuple[Session, AdminContext] = Depends(require_admin)):
    """Per device: people, CNIC totals, admins and who has admin access. No CNICs."""
    db, _context = auth
    if not _dashboard_cache_applies(db):
        return people_read.people_summary(db, device_user_identity_integrity)
    db.commit()
    try:
        return dashboard_cache.get_or_compute(
            PEOPLE_SUMMARY_KEY, 60, lambda: _compute_people_summary(), stale_s=300, wait_s=20
        )
    except dashboard_cache.DashboardCacheUnavailable as error:
        raise HTTPException(
            status_code=503, detail="People totals are being counted. Try again shortly.",
            headers={"Retry-After": "5"},
        ) from error


def _compute_people_summary() -> dict:
    session = SessionLocal()
    try:
        return people_read.people_summary(session, device_user_identity_integrity)
    finally:
        session.close()


class PeopleSearchRequest(BaseModel):
    """A name or Employee ID, or a 13-digit CNIC. Kept out of the URL on purpose."""

    q: str = Field(min_length=2, max_length=100)
    # Read only this device's own list (the Users page of one device).
    connector_id: str | None = Field(default=None, max_length=100)


@app.post("/api/v2/people/search")
def search_people(
    body: PeopleSearchRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Find a person on any device. A CNIC is matched by its lookup hash; rows show it in full."""
    db, _context = auth
    text = body.q.strip()
    digits = re.sub(r"[\s-]", "", text)
    cnic_hash = None
    if digits.isdigit() and len(digits) == 13:
        try:
            cnic_hash = cnic_lookup(normalize_cnic(digits))
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
    elif len(text) < 2:
        raise HTTPException(status_code=422, detail="Type at least 2 letters or numbers.")
    rows = people_read.search_people(db, q=text, cnic_hash=cnic_hash, connector_id=body.connector_id)
    # Nobody on the device asked about: say on which other devices the person is.
    elsewhere = (people_read.search_people(db, q=text, cnic_hash=cnic_hash)
                 if body.connector_id and not rows else [])
    return {"rows": rows, "elsewhere": elsewhere, "limit": people_read.SEARCH_LIMIT}


@app.post("/api/v2/devices/{connector_id}/users/validate-selection")
def validate_device_user_selection_v2(
    connector_id: str,
    body: UserSelectionValidationRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Return current authoritative rows for an exact, bounded selection."""
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        return {"rows": [], "missing_user_keys": body.user_keys}
    rows = list(
        db.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.user_key.in_(body.user_keys),
                DeviceUser.present.is_(True),
                DeviceUser.lifecycle_state == "ACTIVE",
            )
        ).all()
    )
    rows_by_key = {row.user_key: row for row in rows}
    return {
        "rows": [
            serialize_user(rows_by_key[user_key], zkt=zkt)
            for user_key in body.user_keys
            if user_key in rows_by_key
        ],
        "missing_user_keys": [
            user_key for user_key in body.user_keys if user_key not in rows_by_key
        ],
    }


@app.get("/api/v2/devices/{connector_id}/identity-conflicts")
def identity_conflict_report(
    connector_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    if connector.zkt_device is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    return build_identity_conflict_report(db, zkt=connector.zkt_device)


@app.post("/api/v2/devices/{connector_id}/identity-conflicts/resolve", status_code=201)
def resolve_identity_conflict(
    connector_id: str,
    body: IdentityConflictResolveRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    try:
        resolution = create_same_employee_resolution(
            db,
            zkt=zkt,
            group_token=body.group_token,
            members=[(member.user_key, member.expected_version) for member in body.members],
            reason=body.reason,
            idempotency_key=body.idempotency_key,
            actor=context.username,
            ip_address=client_ip(request),
        )
        reconcile_device_user_identity_conflicts(db, connector=connector, zkt=zkt)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    background_tasks.add_task(browser_events.publish, "identity_conflict", {"connector_id": connector_id})
    return {
        "resolution": serialize_identity_resolution(resolution),
        "report": build_identity_conflict_report(db, zkt=zkt),
    }


@app.post(
    "/api/v2/devices/{connector_id}/identity-conflicts/{resolution_id}/revoke"
)
def revoke_resolved_identity_conflict(
    connector_id: str,
    resolution_id: str,
    body: IdentityConflictRevokeRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    try:
        resolution = revoke_identity_resolution(
            db,
            zkt=zkt,
            resolution_id=resolution_id,
            reason=body.reason,
            actor=context.username,
            ip_address=client_ip(request),
        )
        reconcile_device_user_identity_conflicts(db, connector=connector, zkt=zkt)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    background_tasks.add_task(browser_events.publish, "identity_conflict", {"connector_id": connector_id})
    return {
        "resolution": serialize_identity_resolution(resolution),
        "report": build_identity_conflict_report(db, zkt=zkt),
    }


@app.post("/api/v2/devices/{connector_id}/identity-aliases", status_code=201)
async def create_identity_alias(
    connector_id: str,
    body: HistoricalIdentityAliasRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    target_user = db.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_key == body.target_user_key,
        )
    )
    if target_user is None:
        raise HTTPException(status_code=404, detail="Target terminal user not found.")
    if target_user.row_version != body.expected_version:
        raise HTTPException(
            status_code=409,
            detail="Target user changed since it was selected. Refresh and retry.",
        )
    expected_confirmation = f"{body.source_user_id} -> {target_user.user_id}"
    if body.typed_confirmation.strip() != expected_confirmation:
        raise HTTPException(
            status_code=409,
            detail=f"Typed confirmation must exactly match {expected_confirmation}.",
        )
    try:
        tombstone, repaired = create_historical_identity_alias(
            db,
            connector=connector,
            source_user_id=body.source_user_id,
            source_cnic=body.source_cnic,
            target_user=target_user,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    db.refresh(connector)
    payload = identity_catalog_payload(db, connector)
    delivered = await send_identity_catalog(connector.connector_id, payload)
    await browser_events.publish(
        "identity_alias",
        {
            "connector_id": connector.connector_id,
            "source_user_id": body.source_user_id,
            "repaired_events": repaired,
        },
    )
    return {
        "ok": True,
        "alias_id": tombstone.id,
        "source_user_id": tombstone.user_id,
        "target_user_key": target_user.user_key,
        "target_user_id": target_user.user_id,
        "repaired_events": repaired,
        "catalog_delivered": delivered,
    }


@app.get("/api/v2/devices/{connector_id}/historical-identities")
def historical_identity_report(
    connector_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    return build_historical_identity_report(db, zkt=zkt)


@app.post(
    "/api/v2/devices/{connector_id}/historical-identities/resolve",
    status_code=201,
)
async def resolve_historical_directory_identity(
    connector_id: str,
    body: HistoricalDirectoryIdentityRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    try:
        safe_repair.assert_no_active_safe_repair(db, connector.id)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    source_user = db.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_key == body.source_user_key,
        )
    )
    if source_user is None:
        raise HTTPException(status_code=404, detail="Historical terminal user not found.")
    expected_confirmation = (
        f"{source_user.user_id} -> HR {body.directory_employee_id}"
    )
    if body.typed_confirmation.strip() != expected_confirmation:
        raise HTTPException(
            status_code=409,
            detail=f"Typed confirmation must exactly match {expected_confirmation}.",
        )
    try:
        tombstone, repaired = create_historical_directory_identity(
            db,
            connector=connector,
            source_user=source_user,
            source_cnic=body.source_cnic,
            directory_employee_id=body.directory_employee_id,
            directory_service_number=body.directory_service_number,
            directory_employee_name=body.directory_employee_name,
            directory_zone_code=body.directory_zone_code,
            expected_version=body.expected_version,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    db.refresh(connector)
    payload = identity_catalog_payload(db, connector)
    delivered = await send_identity_catalog(connector.connector_id, payload)
    await browser_events.publish(
        "historical_directory_identity",
        {
            "connector_id": connector.connector_id,
            "source_user_id": source_user.user_id,
            "repaired_events": repaired,
        },
    )
    return {
        "ok": True,
        "tombstone_id": tombstone.id,
        "source_user_key": source_user.user_key,
        "source_user_id": source_user.user_id,
        "repaired_events": repaired,
        "catalog_delivered": delivered,
    }


@app.post(
    "/api/v2/devices/{connector_id}/historical-identities/resolve-event-group",
    status_code=201,
)
async def resolve_historical_event_group_identity(
    connector_id: str,
    body: HistoricalEventGroupIdentityRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    try:
        safe_repair.assert_no_active_safe_repair(db, connector.id)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    expected_confirmation = (
        f"{body.source_user_id} -> HR {body.directory_employee_id}"
    )
    if body.typed_confirmation.strip() != expected_confirmation:
        raise HTTPException(
            status_code=409,
            detail=f"Typed confirmation must exactly match {expected_confirmation}.",
        )
    try:
        tombstone, repaired = create_historical_event_group_identity(
            db,
            connector=connector,
            group_token=body.group_token,
            source_user_id=body.source_user_id,
            source_uid=body.source_uid,
            source_cnic=body.source_cnic,
            directory_employee_id=body.directory_employee_id,
            directory_service_number=body.directory_service_number,
            directory_employee_name=body.directory_employee_name,
            directory_zone_code=body.directory_zone_code,
            reason=body.reason,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    db.refresh(connector)
    payload = identity_catalog_payload(db, connector)
    delivered = await send_identity_catalog(connector.connector_id, payload)
    await browser_events.publish(
        "historical_event_group_identity",
        {
            "connector_id": connector.connector_id,
            "source_user_id": body.source_user_id,
            "source_uid": body.source_uid,
            "repaired_events": repaired,
        },
    )
    return {
        "ok": True,
        "tombstone_id": tombstone.id,
        "source_user_id": tombstone.user_id,
        "source_uid": tombstone.uid,
        "repaired_events": repaired,
        "catalog_delivered": delivered,
    }


@app.post(
    "/api/v2/devices/{connector_id}/historical-identities/resolve-current-identity",
    status_code=201,
)
async def resolve_historical_current_identity(
    connector_id: str,
    body: HistoricalCurrentIdentityRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    try:
        safe_repair.assert_no_active_safe_repair(db, connector.id)
    except RecoveryError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    expected_confirmation = (
        f"{body.source_user_id} -> CURRENT {body.source_user_id}"
    )
    if body.typed_confirmation.strip() != expected_confirmation:
        raise HTTPException(
            status_code=409,
            detail=f"Typed confirmation must exactly match {expected_confirmation}.",
        )
    try:
        resolution, target_user, repaired = (
            resolve_historical_event_group_to_current_identity(
                db,
                connector=connector,
                group_token=body.group_token,
                source_user_id=body.source_user_id,
                source_uid=body.source_uid,
                target_user_key=body.target_user_key,
                expected_version=body.expected_version,
                source_cnic=body.source_cnic,
                verified_employee_name=body.verified_employee_name,
                reason=body.reason,
                idempotency_key=body.idempotency_key,
                actor=context.username,
            )
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    await browser_events.publish(
        "historical_current_identity",
        {
            "connector_id": connector.connector_id,
            "source_user_id": body.source_user_id,
            "source_uid": body.source_uid,
            "target_user_key": target_user.user_key,
            "repaired_events": repaired,
        },
    )
    return {
        "ok": True,
        "resolution_id": resolution.resolution_id,
        "source_user_id": body.source_user_id,
        "source_uid": body.source_uid,
        "target_user_key": target_user.user_key,
        "target_user_id": target_user.user_id,
        "repaired_events": repaired,
    }


@app.post("/api/v1/devices/{connector_id}/users/refresh", status_code=202)
def refresh_users(
    connector_id: str,
    body: UserRefreshRequest | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    connector = connector_or_404(db, connector_id)
    from zk_add.service import user_refresh_timeout_seconds
    try:
        command = create_command(
            db,
            connector=connector,
            command_type="REFRESH_USERS",
            payload={},
            expected_state={},
            desired_state={},
            idempotency_key="refresh:" + force_release._digest([connector_id, body.idempotency_key if body and body.idempotency_key else str(uuid4())]),
            actor=context.username,
            expires_in_seconds=user_refresh_timeout_seconds(connector),
        )
        db.commit()
        # The durable command dispatcher sends this after commit. Keeping this
        # endpoint synchronous puts database work off the ASGI event loop.
        return {
            **command_response(command),
            "identity_snapshot": {
                "revision": connector.zkt_device.identity_snapshot_revision,
                "observed_at": connector.zkt_device.identity_snapshot_observed_at,
                "stable": connector.zkt_device.identity_snapshot_stable,
            } if connector.zkt_device else None,
        }
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@app.post("/api/v2/devices/{connector_id}/users", status_code=202)
async def create_user_v2(
    connector_id: str,
    body: UserCreateRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    try:
        user, command = create_device_user_command(
            db,
            connector=connector,
            display_name=body.display_name,
            cnic=body.cnic,
            shift_worker=body.shift_worker,
            user_id_override=body.user_id_override,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    await dispatch_command(connector, command)
    return {"user": serialize_user(user, zkt=connector.zkt_device), "command": command_response(command)}


@app.patch("/api/v2/devices/{connector_id}/users/{user_key}", status_code=202)
async def update_user_v2(
    connector_id: str,
    user_key: str,
    body: UserUpdateRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    user = db.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_key == user_key,
        )
    )
    if user is None:
        raise HTTPException(status_code=404, detail="Device user not found.")
    if body.privilege == 14 and user.privilege != 14:
        expected_confirmation = f"ELEVATE {user.user_id} ON {connector.display_name}"
        # Pages opened before this release and the preview still type the number.
        if (body.typed_confirmation or "").strip() not in {
            expected_confirmation, f"ELEVATE {user.user_id} ON {connector.device_id}",
        }:
            raise HTTPException(
                status_code=409,
                detail=f"Typed confirmation must exactly match: {expected_confirmation}",
            )
        if body.reason is None:
            raise HTTPException(
                status_code=422,
                detail="A reason is required for permanent administrator elevation.",
            )
    try:
        command = update_device_user_command(
            db,
            connector=connector,
            user=user,
            display_name=body.display_name,
            cnic=body.cnic,
            shift_worker=body.shift_worker,
            privilege=body.privilege,
            expected_version=body.expected_version,
            idempotency_key=body.idempotency_key,
            actor=context.username,
            reason=body.reason,
            # Used only when the CNIC is replaced (docs/cnic-change.md).
            past_attendance=body.past_attendance,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    await dispatch_command(connector, command)
    return {"user": serialize_user(user, zkt=zkt), "command": command_response(command)}


@app.delete("/api/v2/devices/{connector_id}/users/{user_key}", status_code=202)
async def delete_user_v2(
    connector_id: str,
    user_key: str,
    body: UserDeleteRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    user = db.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_key == user_key,
        )
    )
    if user is None:
        raise HTTPException(status_code=404, detail="Device user not found.")
    try:
        command = delete_device_user_command(
            db,
            connector=connector,
            user=user,
            expected_version=body.expected_version,
            typed_confirmation=body.typed_confirmation,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    await dispatch_command(connector, command)
    return {"user": serialize_user(user, zkt=zkt), "command": command_response(command)}


@app.post("/api/v2/devices/{connector_id}/user-deletion-jobs", status_code=202)
def create_user_deletion_job_v2(
    connector_id: str,
    body: BulkUserDeleteRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    try:
        job = create_user_deletion_job(
            db,
            connector=connector,
            targets=[
                (target.user_key, target.expected_version) for target in body.targets
            ],
            reason=body.reason,
            typed_confirmation=body.typed_confirmation,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return {"job": serialize_user_deletion_job(db, job)}


@app.get("/api/v2/devices/{connector_id}/user-deletion-jobs/latest")
def latest_user_deletion_job_v2(
    connector_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    job = db.scalar(
        select(UserDeletionJob)
        .where(UserDeletionJob.connector_id == connector.id)
        .order_by(UserDeletionJob.created_at.desc())
    )
    return {"job": serialize_user_deletion_job(db, job) if job else None}


@app.get("/api/v2/user-deletion-jobs/{job_id}")
def get_user_deletion_job_v2(
    job_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    job = db.scalar(select(UserDeletionJob).where(UserDeletionJob.job_id == job_id))
    if job is None:
        raise HTTPException(status_code=404, detail="User deletion job not found.")
    return {"job": serialize_user_deletion_job(db, job)}


@app.post("/api/v2/user-deletion-jobs/{job_id}/cancel", status_code=202)
def cancel_user_deletion_job_v2(
    job_id: str,
    body: BulkUserDeleteCancelRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    job = db.scalar(select(UserDeletionJob).where(UserDeletionJob.job_id == job_id))
    if job is None:
        raise HTTPException(status_code=404, detail="User deletion job not found.")
    cancel_user_deletion_job(db, job=job, actor=context.username)
    db.commit()
    return {"job": serialize_user_deletion_job(db, job)}


@app.post("/api/v1/devices/{connector_id}/admin-leases", status_code=202)
async def grant_admin_lease(
    connector_id: str,
    body: AdminLeaseRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None:
        raise HTTPException(status_code=409, detail="No assigned ZKT device.")
    # Only the person who has this UID on the machine now: removed people and
    # failed adds keep their UID, and the machine may give it to somebody else.
    user = db.scalar(select(DeviceUser).where(
        DeviceUser.zkt_device_id == zkt.id, DeviceUser.uid == body.uid,
        DeviceUser.lifecycle_state == "ACTIVE", DeviceUser.present.is_(True),
    ))
    if user is None or (body.user_id is not None and body.user_id != user.user_id):
        raise HTTPException(status_code=404, detail="Device user not found.")
    try:
        lease, command = create_admin_lease(
            db,
            connector=connector,
            user=user,
            idempotency_key=body.idempotency_key,
            actor=context.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    await dispatch_command(connector, command)
    return {"lease": serialize_lease(lease, user), "command": command_response(command)}


@app.post("/api/v1/admin-leases/{lease_id}/revoke", status_code=202)
async def revoke_admin_lease(
    lease_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    lease = db.scalar(select(TemporaryAdminLease).where(TemporaryAdminLease.lease_id == lease_id))
    if lease is None:
        raise HTTPException(status_code=404, detail="Lease not found.")
    zkt = db.get(ZKTDevice, lease.zkt_device_id)
    connector = db.get(Connector, zkt.connector_id) if zkt else None
    user = db.get(DeviceUser, lease.device_user_id)
    if connector is None or user is None:
        raise HTTPException(status_code=409, detail="Lease target is unavailable.")
    # Ask again only after the last try failed, ran out or was cancelled,
    # the same rule as the automatic revoke (service.queue_due_revokes).
    previous = db.get(DeviceCommand, lease.revoke_command_id) if lease.revoke_command_id else None
    if previous is not None and previous.status not in {"FAILED", "EXPIRED", "CANCELED", "CANCELLED"}:
        return {"lease": serialize_lease(lease, user), "command": command_response(previous)}
    try:
        command = create_command(
            db,
            connector=connector,
            command_type="REVOKE_TEMP_ADMIN",
            payload={"lease_id": lease.lease_id, "uid": user.uid, "user_id": user.user_id},
            expected_state={
                "serial": zkt.serial if zkt else None,
                "uid": user.uid,
                "user_id": user.user_id,
                "privilege": 14,
                **terminal_fingerprint_preconditions(user),
            },
            desired_state={"privilege": 0},
            idempotency_key=f"manual-revoke:{lease.lease_id}:{lease.revoke_command_id or 0}",
            actor=context.username,
            expires_in_seconds=None,
        )
    except HTTPException:
        raise  # a backup or removed board already answers in its own words
    except ValueError as exc:
        detail = str(exc)
        if detail.startswith("Device already has active"):
            detail = (
                "This access is still being given. Close this window and press Cancel before execution on the card below, "
                "or wait until the access is active and revoke it again."
                if lease.state == "GRANTING"
                else "Another change is still waiting on this machine. Wait until it has finished, then revoke again."
            )
        raise HTTPException(status_code=409, detail=detail) from exc
    lease.revoke_command_id = command.id
    lease.state = "REVOKING"
    lease.updated_at = utc_now()
    db.commit()
    await dispatch_command(connector, command)
    return {"lease": serialize_lease(lease, user), "command": command_response(command)}


@app.post("/api/v1/devices/{connector_id}/restart", status_code=202)
async def restart_device(
    connector_id: str,
    body: RestartRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    connector = connector_or_404(db, connector_id)
    zkt = connector.zkt_device
    if zkt is None or not zkt.capability_profile.get("protocol_restart", False):
        raise HTTPException(status_code=409, detail="This ZKT profile is not certified for restart.")
    active_lease = db.scalar(
        select(TemporaryAdminLease).where(
            TemporaryAdminLease.zkt_device_id == zkt.id,
            TemporaryAdminLease.state.in_(["GRANTING", "ACTIVE", "REVOKING", "OVERDUE"]),
        )
    )
    if active_lease:
        raise HTTPException(status_code=409, detail="Restart is blocked by an active enrollment lease.")
    try:
        command = create_command(
            db,
            connector=connector,
            command_type="RESTART_ZKT",
            payload={"reason": body.reason, "mode": "protocol"},
            expected_state={"serial": zkt.serial or zkt.expected_serial},
            desired_state={"restart": True},
            idempotency_key=body.idempotency_key,
            actor=context.username,
            expires_in_seconds=120,
        )
    except HTTPException:
        raise
    except ValueError as exc:
        detail = str(exc)
        if detail.startswith("Device already has active"):
            detail = "Another change is still waiting on this machine. Wait until it has finished, then restart again."
        raise HTTPException(status_code=409, detail=detail) from exc
    db.commit()
    await dispatch_command(connector, command)
    return command_response(command)


@app.get("/api/v2/attendance/{event_id}/identity-evidence")
def attendance_identity_evidence_report(
    event_id: int,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Show an administrator why a held punch can or cannot be auto released."""
    from zk_add.attendance_identity_evidence import (
        identity_evidence,
        owner_source_manifest,
        source_evidence,
    )
    from zk_add.models import AttendanceIdentityHistory, TerminalRecordManifest, TerminalSourceEpoch
    from zk_add.service import synced_cnic_identity_proven

    db, _context = auth
    event = db.get(AttendanceEvent, event_id)
    if event is None:
        raise HTTPException(status_code=404, detail="Attendance event not found.")
    connector = db.get(Connector, event.connector_id)
    zkt = connector.zkt_device if connector else None
    users = (
        db.scalars(select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_id == event.user_id,
            DeviceUser.lifecycle_state == "ACTIVE",
        ).limit(2)).all()
        if zkt else []
    )
    user = users[0] if len(users) == 1 else None
    # The owner's own record, as source_evidence reads it. manifest_rows below
    # still lists a later baseline's replay retained under another connector.
    manifest = owner_source_manifest(db, event)
    epoch = (
        db.get(TerminalSourceEpoch, manifest.source_epoch_id)
        if manifest and manifest.source_epoch_id else None
    )
    manifest_rows = db.scalars(
        select(TerminalRecordManifest).where(
            TerminalRecordManifest.attendance_event_id == event.id
        ).order_by(
            TerminalRecordManifest.canonical_source.desc(), TerminalRecordManifest.id.desc()
        ).limit(5)
    ).all()
    history_filters = [
        AttendanceIdentityHistory.zkt_device_id == event.zkt_device_id,
        AttendanceIdentityHistory.terminal_serial == event.device_serial,
        AttendanceIdentityHistory.user_id == event.user_id,
    ]
    if event.uid:
        history_filters.append(AttendanceIdentityHistory.uid == event.uid)
    history_count = db.scalar(select(func.count(AttendanceIdentityHistory.id)).where(
        *history_filters
    )) or 0
    covering_filters = [
        *history_filters,
        AttendanceIdentityHistory.revoked.is_(False),
        AttendanceIdentityHistory.observed_from <= event.device_event_time,
        AttendanceIdentityHistory.observed_until >= event.device_event_time,
    ]
    covering_count = db.scalar(select(func.count(AttendanceIdentityHistory.id)).where(
        *covering_filters
    )) or 0
    matching_cnic_count = (
        db.scalar(select(func.count(AttendanceIdentityHistory.id)).where(
            *covering_filters,
            AttendanceIdentityHistory.device_user_id == user.id,
            AttendanceIdentityHistory.cnic_lookup_hash == user.cnic_lookup_hash,
        )) or 0
        if user and user.cnic_lookup_hash else 0
    )
    covering_rows = db.scalars(select(AttendanceIdentityHistory).where(
        *history_filters,
        AttendanceIdentityHistory.observed_from <= event.device_event_time,
        AttendanceIdentityHistory.observed_until >= event.device_event_time,
    ).order_by(AttendanceIdentityHistory.id).limit(5)).all()
    latest_history = db.scalars(select(AttendanceIdentityHistory).where(
        *history_filters,
    ).order_by(AttendanceIdentityHistory.id.desc()).limit(5)).all()
    from zk_add.attendance_identity_evidence import manifest_identity_matches_event

    source = source_evidence(db, event, connector) if connector else None
    evidence = identity_evidence(db, event, connector) if connector else None
    auto_release_eligible = bool(
        connector and zkt and user
        and synced_cnic_identity_proven(db, connector, zkt, user, event)
    )
    safety = _identity_release_safety(
        db, event, connector=connector, zkt=zkt, user=user, manifest=manifest,
        source=source, auto_release_eligible=auto_release_eligible,
    )
    return {
        "event_id": event.id,
        "ords_status": event.ords_status,
        "clock_quality": event.clock_quality,
        "source": event.source,
        "source_proof": source["kind"] if source else None,
        "manifest_disposition": manifest.disposition if manifest else None,
        "manifest_canonical_source": manifest.canonical_source if manifest else None,
        "manifest_owner_matches": bool(
            manifest and connector
            and manifest.connector_id == connector.id
            and manifest.zkt_device_id == event.zkt_device_id
            and manifest.terminal_serial == event.device_serial
            and manifest_identity_matches_event(manifest, event)
        ),
        "manifest_epoch_state": epoch.state if epoch else None,
        "manifest_rows": [
            {
                "canonical_source": row.canonical_source,
                "disposition": row.disposition,
                "connector_matches": bool(connector and row.connector_id == connector.id),
                "device_matches": row.zkt_device_id == event.zkt_device_id,
                "serial_matches": row.terminal_serial == event.device_serial,
                "observed_user_id": row.observed_user_id,
                "observed_user_id_matches": bool(
                    not row.observed_user_id or row.observed_user_id == event.user_id
                ),
                "observed_uid": row.observed_uid,
                "record_size": row.record_size,
                "event_record_uid_matches": bool(
                    row.observed_uid
                    and (event.raw_event or {}).get("attendance_record_uid") == row.observed_uid
                ),
                "observed_uid_matches": bool(
                    not event.uid or not row.observed_uid or row.observed_uid == event.uid
                ),
            }
            for row in manifest_rows
        ],
        "history_identity_intervals": history_count,
        "history_covering_intervals": covering_count,
        "history_covering_current_cnic_intervals": matching_cnic_count,
        "history_covering_rows": [
            {
                "revoked": row.revoked,
                "closed": row.closed,
                "device_user_matches_current": bool(user and row.device_user_id == user.id),
                "cnic_matches_current": bool(
                    user and user.cnic_lookup_hash == row.cnic_lookup_hash
                ),
                "fingerprint_present": bool(row.fingerprint),
                "fingerprint_matches_event": bool(
                    event.identity_terminal_fingerprint
                    and row.fingerprint == event.identity_terminal_fingerprint
                ),
                "observed_from": row.observed_from,
                "observed_until": row.observed_until,
            }
            for row in covering_rows
        ],
        "history_latest_rows": [
            {
                "revoked": row.revoked,
                "closed": row.closed,
                "device_user_matches_current": bool(user and row.device_user_id == user.id),
                "cnic_matches_current": bool(user and user.cnic_lookup_hash == row.cnic_lookup_hash),
                "fingerprint_matches_current": bool(
                    user and user.terminal_identity_fingerprint == row.fingerprint
                ),
                "fingerprint_matches_event": bool(
                    event.identity_terminal_fingerprint
                    and row.fingerprint == event.identity_terminal_fingerprint
                ),
                "observed_from": row.observed_from,
                "observed_until": row.observed_until,
                "last_revision": row.last_revision,
            }
            for row in latest_history
        ],
        "snapshot_observed_at": zkt.identity_snapshot_observed_at if zkt else None,
        "snapshot_revision": zkt.identity_snapshot_revision if zkt else None,
        "last_identity_change_at": zkt.last_identity_change_at if zkt else None,
        "identity_proof": evidence.proof["kind"] if evidence else None,
        "active_user_count": len(users),
        "active_user_uid_matches": bool(user and event.uid and user.uid == event.uid),
        "active_user_cnic_matches_history": bool(
            user and evidence and user.cnic_lookup_hash == evidence.cnic_hash
        ),
        "auto_release_eligible": auto_release_eligible,
        **safety,
    }


IDENTITY_RELEASE_HINTS = {
    "CLOCK_INVALID": "The terminal clock was invalid for this punch. It can never be sent to Oracle.",
    "TIME_IMPOSSIBLE": "The punch time is impossible. It can never be sent to Oracle.",
    "AUTO_RELEASE_AT_NEXT_SNAPSHOT": (
        "ADD's own proof and the database guard pass: the next user snapshot "
        "(normally within 15 minutes) releases this punch. Do not send it by hand."
    ),
    "AWAITING_NEXT_SNAPSHOT": (
        "This punch arrived after the latest user snapshot. ADD checks it again at the next "
        "snapshot (normally within 15 minutes) and may release it automatically."
    ),
    "DATABASE_GUARD_REJECTS": (
        "ADD's proof passes but the installed database guard would keep this punch held."
    ),
    "NO_SAVED_TERMINAL_RECORD": (
        "No saved terminal record yet: a full-history or tail read must link this punch "
        "to the terminal's own attendance log before ADD can prove its source."
    ),
    "DATABASE_GUARD_UNAVAILABLE": (
        "ADD's proof passes but the database guard could not be read. Treat the punch as "
        "about to be released automatically."
    ),
    "PUNCH_TIME_CNIC_DIFFERS": (
        "The terminal held a different CNIC for this user ID at punch time. A manual send "
        "must choose which CNIC to use; the punch-time CNIC is the default."
    ),
    "PUNCH_TIME_CNIC_CONFLICT": (
        "ADD's records show another CNIC or another person for this user ID at or near the "
        "punch time, and nothing close enough to the punch says which (see "
        "other_cnics_masked, evidence_signals, record_before_ended_at and "
        "record_after_started_at). A manual send refuses this punch, unless the HR-confirmed "
        "release is switched on and an administrator states that HR confirmed today's "
        "terminal user made it."
    ),
    "IDENTITY_CONFLICT_UNRESOLVED": (
        "Two active terminal users have today's CNIC and the duplicate is not resolved. A "
        "manual send refuses this punch until it is resolved in ADD Users."
    ),
    "PUNCH_TIME_CNIC_CHANGED_NEARBY": (
        "No record covers the punch time: the old CNIC's record ended before it and today's "
        "started after it (see record_before_ended_at and record_after_started_at). A manual "
        "send asks for this punch on its own and offers only a record within 30 minutes of "
        "the punch: the old CNIC from today's own terminal user record, today's CNIC from "
        "its first record. Choose only after HR confirms who held the user ID."
    ),
    "PUNCH_TIME_CNIC_BRIDGED_GAP": (
        "No record covers the punch time, but the records just before and after it are the "
        "same terminal user with the same CNIC. A manual send treats that CNIC as the "
        "punch-time CNIC."
    ),
    "RECORD_HOLDER_DELETED_BEFORE_PUNCH": (
        "The terminal user on the record before the punch was deleted before the punch, so "
        "that record says nothing about who punched."
    ),
    "PUNCH_BEFORE_FIRST_OBSERVATION": (
        "The punch is older than ADD's first record of this terminal user ID (see "
        "first_observed_at). A user ID reused before then cannot be detected; confirm with HR."
    ),
    "NAME_DIFFERS": (
        "The name saved with the punch is not today's user's name. Confirm with HR who punched."
    ),
    "OTHER_TERMINAL": (
        "The punch was made on another machine than the one connected now. The same user ID "
        "can be somebody else there. Confirm with HR who punched."
    ),
    "PUNCH_TIME_CNIC_AMBIGUOUS": (
        "The records at punch time are revoked, belong to another terminal UID or terminal "
        "user, or the punch was linked to another user. They do not prove today's CNIC."
    ),
    "NO_PUNCH_TIME_IDENTITY": (
        "ADD has no identity record for this user ID at punch time. Today's CNIC may only be "
        "used after HR confirms the user ID belonged to the same employee then."
    ),
}


def _identity_release_safety(
    db, event, *, connector, zkt, user, manifest, source, auto_release_eligible,
) -> dict:
    """Read-only facts an administrator needs before overriding a hold by hand."""
    from zk_add.attendance_identity_evidence import TERMINAL_RECONCILE_SOURCES
    from zk_add.attendance_release_safety import (
        AMBIGUOUS,
        CHANGED_NEAR_PUNCH,
        CONFLICT,
        DIFFERS,
        GAP_BRIDGED_SAME_CNIC,
        IDENTITY_CONFLICT_UNRESOLVED,
        NAME_DIFFERS,
        NONE,
        OTHER_TERMINAL,
        PUNCH_BEFORE_FIRST_OBSERVATION,
        RECORD_HOLDER_DELETED_BEFORE_PUNCH,
        auto_release_preview,
        database_guard_state,
        other_cnics_masked,
        single_event_identity,
        time_refusal,
    )

    current_cnic = safe_cnic(user.cnic_encrypted) if user else None
    current_hash = cnic_lookup(current_cnic) if current_cnic else None
    punch = single_event_identity(db, event, user, current_hash)
    guard = (
        database_guard_state(db, event=event, zkt=zkt, user=user)
        if connector and zkt and user else "NOT_CHECKED"
    )
    release = auto_release_preview(db, event, identity=punch, include_guard=False)
    at_next_snapshot = bool(
        release["held"] and auto_release_eligible
        and guard in {"ACCEPTED", "NOT_APPLICABLE", "UNAVAILABLE"}
    )
    saved_record = manifest is not None
    codes = []
    refusal = time_refusal(event)
    if refusal:
        codes.append(refusal)
    if at_next_snapshot:
        codes.append("AUTO_RELEASE_AT_NEXT_SNAPSHOT")
    elif release["awaiting_snapshot"]:
        codes.append("AWAITING_NEXT_SNAPSHOT")
    if auto_release_eligible and guard == "REJECTED":
        codes.append("DATABASE_GUARD_REJECTS")
    if auto_release_eligible and guard == "UNAVAILABLE":
        codes.append("DATABASE_GUARD_UNAVAILABLE")
    if not saved_record and source is None and event.source in TERMINAL_RECONCILE_SOURCES:
        codes.append("NO_SAVED_TERMINAL_RECORD")
    punch_code = {
        DIFFERS: "PUNCH_TIME_CNIC_DIFFERS",
        CONFLICT: "PUNCH_TIME_CNIC_CONFLICT",
        CHANGED_NEAR_PUNCH: "PUNCH_TIME_CNIC_CHANGED_NEARBY",
        AMBIGUOUS: "PUNCH_TIME_CNIC_AMBIGUOUS",
        NONE: "NO_PUNCH_TIME_IDENTITY",
    }.get(punch.state)
    if punch_code:
        codes.append(punch_code)
    for signal, code in (
        (IDENTITY_CONFLICT_UNRESOLVED, "IDENTITY_CONFLICT_UNRESOLVED"),
        (GAP_BRIDGED_SAME_CNIC, "PUNCH_TIME_CNIC_BRIDGED_GAP"),
        (RECORD_HOLDER_DELETED_BEFORE_PUNCH, "RECORD_HOLDER_DELETED_BEFORE_PUNCH"),
        (PUNCH_BEFORE_FIRST_OBSERVATION, "PUNCH_BEFORE_FIRST_OBSERVATION"),
        (NAME_DIFFERS, "NAME_DIFFERS"),
        (OTHER_TERMINAL, "OTHER_TERMINAL"),
    ):
        if signal in punch.signals:
            codes.append(code)
    other_cnic = bool(punch.cnic_hash and punch.interval is not None)
    return {
        "time_refusal": refusal,
        "database_guard": guard,
        "auto_release_at_next_snapshot": at_next_snapshot,
        "awaiting_next_snapshot": release["awaiting_snapshot"],
        "saved_terminal_record": saved_record,
        "punch_time_cnic": {
            "state": punch.state,
            # The single other CNIC at or near the punch (DIFFERS, or today's
            # own record that ended just before it for CHANGED_NEAR_PUNCH), in full.
            "cnic_masked": format_cnic(punch.cnic) if other_cnic and punch.cnic else None,
            "display_name": punch.display_name if other_cnic else None,
            "basis": punch.basis if other_cnic else None,
            "record_position": punch.position,
            "first_observed_at": punch.first_observed_at,
            "record_before_ended_at": punch.record_before_until,
            "record_after_started_at": punch.record_after_from,
            "history_ids": list(punch.history_ids),
            "other_cnics_masked": other_cnics_masked(punch, current_hash),
            "evidence_signals": sorted(punch.signals),
            "uid_matches_current": punch.uid_matches_current,
        },
        "current_cnic_masked": format_cnic(current_cnic),
        "punch_time_cnic_matches_current": punch.state == "MATCHES_CURRENT",
        "hints": [{"code": code, "message": IDENTITY_RELEASE_HINTS[code]} for code in codes],
    }


from zk_add import attendance_list  # noqa: E402


def attendance_filters(
    device_id: list[str] = Query(default=[]),
    q: str | None = Query(default=None, max_length=200),
    cnic: str | None = None,
    punch: list[str] = Query(default=[]),
    source: list[str] = Query(default=[]),
    clock_quality: list[str] = Query(default=[]),
    forced: bool = False,
    manual: Literal["only", "exclude"] | None = None,
    ords_status: list[str] = Query(default=[]),
    notify_status: list[str] = Query(default=[]),
    cnic_present: bool | None = None,
    unknown_synced_cnic: bool = False,
    identity: list[str] = Query(default=[]),
    person: list[str] = Query(default=[]),
    auto_release_skip: list[str] = Query(default=[]),
    auto_release_review: bool = False,
    from_time: str | None = None,
    to_time: str | None = None,
    division: str | None = None,
    delivery_group: list[str] = Query(default=[]),
    source_group: Literal["live", "later"] | None = None,
    to_exclusive: bool = False,
) -> attendance_list.Filters:
    """The filter parameters of the attendance list, its count and its IDs.

    One declaration for the three routes, so they accept exactly the same
    filters. Repeated values of one parameter are OR-ed; different parameters
    are AND-ed. ``forced=true`` is the older spelling of ``manual=only``.
    """
    return attendance_list.Filters(
        device_id=tuple(device_id), q=q, cnic=cnic, punch=tuple(punch), source=tuple(source),
        clock_quality=tuple(clock_quality), forced=forced, manual=manual, ords_status=tuple(ords_status),
        notify_status=tuple(notify_status), cnic_present=cnic_present, unknown_synced_cnic=unknown_synced_cnic,
        identity=tuple(identity), person=tuple(person), auto_release_skip=tuple(auto_release_skip),
        auto_release_review=auto_release_review, from_time=from_time, to_time=to_time,
        to_exclusive=to_exclusive, division=division, delivery_group=tuple(delivery_group),
        source_group=source_group,
    )


def _attendance_plan(db: Session, filters: attendance_list.Filters) -> attendance_list.Plan:
    """What the filters match: built once here for the list, its count and its IDs."""
    try:
        return attendance_list.build(db, filters, place_connector_ids=_place_connector_ids)
    except attendance_list.FilterError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


@app.get("/api/v1/attendance")
def attendance(
    filters: attendance_list.Filters = Depends(attendance_filters),
    cursor: int | None = None,
    after: int | None = None,
    limit: int = Query(default=100, ge=1, le=500),
    notify_summary: bool = True,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """The attendance ledger, newest first.

    ``cursor`` gives rows with a lower ID (older pages); ``after`` gives rows
    with a higher ID (a live refresh reads only what is new). ``partial`` is
    true when a filter that needs a lookup per punch used up its scan budget
    before the page was full: ``next_cursor`` then continues the search.
    """
    db, _context = auth
    # The immutable ledger also shows invalid-UID quarantine rows. They remain
    # visibly locked and can never enter the identity-release candidate set.
    page = attendance_list.page(db, _attendance_plan(db, filters), limit=limit, cursor=cursor, after=after)
    page_rows = page.rows
    source_connectors = {
        connector.id: connector
        for connector in db.scalars(
            select(Connector).where(
                Connector.id.in_({row.connector_id for row in page_rows})
            )
        ).all()
    } if page_rows else {}
    release_states = attendance_release_states(db, page_rows)
    force_metadata = force_release.metadata_for_page(db, page_rows)
    direct_ords_identity = direct_ords.identity_hints_for_page(db, page_rows)
    notifications = checkin_notify.pills_for_page(db, page_rows)
    additions = attendance_list.page_additions(db, page, force_metadata)
    return {
        "rows": [
            {
                **serialize_attendance(
                    row,
                    release_states.get(row.id),
                    source_connector=source_connectors.get(row.connector_id),
                ),
                "force_release": force_metadata.get(row.id),
                "direct_ords_identity": direct_ords_identity.get(row.id),
                "checkin_notification": notifications.get(row.id),
                # identity_link, cnic_not_linked, person_name(+source), auto_release.
                **additions[row.id],
            }
            for row in page_rows
        ],
        "next_cursor": page.next_cursor,
        "partial": page.partial,
        # A compact summary for the first page; older pages and live refreshes
        # (cursor / after) do not repeat it, and notify_summary=false skips it.
        "checkin_notifications": (
            None if cursor or after is not None or not notify_summary else checkin_notify.overview(db)
        ),
        # A fixed list: no DISTINCT scan of the whole table on every refresh.
        "status_options": [*attendance_groups.STATUS_OPTIONS, "CNIC_NOT_LINKED"],
    }


def _place_connector_ids(db: Session, device_ids, *, skip_unknown: bool = False) -> list[int]:
    """Connector pks for chosen devices, each main device with every board of its terminal.

    A backup reads its main device's terminal and keeps the punches it
    delivered first, so filtering by the main device alone would hide part of
    the place's attendance. Linked backups are added, and so are boards that
    are no longer in service but read the same terminal (a removed or unlinked
    backup, a replaced board): their punches stay visible after they leave.
    An in-service board that claims the terminal without being linked is not
    added (that is a duplicate-serial conflict, not this place). Choosing a
    backup itself still shows only its own punches. ``skip_unknown`` leaves
    out an ID ADD does not know (a request for several devices must not fail
    because one of them was removed meanwhile); otherwise it answers 404.
    """
    from zk_add.redundancy import ROLE_BACKUP, group_backups, in_service

    ids: list[int] = []
    for value in device_ids:
        if skip_unknown:
            connector = db.scalar(select(Connector).where(Connector.connector_id == value))
            if connector is None:
                continue
        else:
            connector = connector_or_404(db, value)
        ids.append(connector.id)
        if connector.redundancy_role == ROLE_BACKUP:
            continue
        ids.extend(backup.id for backup in group_backups(db, connector))
        zkt = connector.zkt_device
        serials = {serial for serial in ((zkt.serial, zkt.confirmed_serial) if zkt else ()) if serial}
        if not serials:
            continue
        past = db.scalars(
            select(Connector)
            .join(ZKTDevice, ZKTDevice.connector_id == Connector.id)
            .where(
                Connector.id != connector.id,
                or_(ZKTDevice.serial.in_(serials), ZKTDevice.confirmed_serial.in_(serials)),
            )
            .order_by(Connector.id)
        ).all()
        ids.extend(other.id for other in past if not in_service(other))
    return list(dict.fromkeys(ids))


@app.get("/api/v1/attendance/summary")
def attendance_summary_totals(
    from_time: str,
    to_time: str | None = None,
    division: str | None = None,
    device_id: list[str] = Query(default=[]),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Totals per plain status group for one window (Home and Attendance tiles).

    ``to_time`` is exclusive. ``totals`` follow ``division`` and ``device_id``;
    ``by_division`` always covers both divisions for the chosen places.
    """
    db, _context = auth
    try:
        chosen_division = connector_naming.parse_division(division)
        lower = parse_datetime(from_time)
        upper = parse_datetime(to_time) if to_time else None
    except ValueError as error:
        raise HTTPException(status_code=422, detail={
            "code": "INVALID_FILTER", "message": "Choose a valid date range and division."}) from error
    device_ids = list(dict.fromkeys(value for value in device_id if value))
    if len(device_ids) > 50:
        raise HTTPException(status_code=422, detail={
            "code": "TOO_MANY_PLACES", "message": "Choose 50 places or fewer."})
    # As the list: with several places one ADD no longer knows (removed
    # meanwhile) is left out, and if none is left the totals are zero, never
    # every place. One unknown place alone still answers 404.
    connector_ids = (
        _place_connector_ids(db, device_ids, skip_unknown=len(device_ids) > 1)
        if device_ids else None
    )
    use_cache = _dashboard_cache_applies(db)
    if use_cache:
        # End the request's transaction before a possible wait on the cache.
        db.commit()
    try:
        return attendance_summary.summary(
            db, from_time=lower, to_time=upper, division=chosen_division,
            connector_ids=connector_ids, use_cache=use_cache,
            compute_session=SessionLocal if use_cache else None,
        )
    except attendance_summary.SummaryRangeError as error:
        raise HTTPException(status_code=422, detail={"code": error.code, "message": error.message}) from error
    except dashboard_cache.DashboardCacheUnavailable as error:
        raise HTTPException(
            status_code=503,
            detail="Attendance totals are being refreshed. Try again shortly.",
            headers={"Retry-After": "5"},
        ) from error


@app.get("/api/v1/attendance/count")
def attendance_count(
    filters: attendance_list.Filters = Depends(attendance_filters),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """How many punches the list filters match, up to 10,000 (``capped`` means more).

    ``count`` is null when the database could not answer in time.
    """
    db, _context = auth
    count, capped = attendance_list.count(db, _attendance_plan(db, filters))
    return {"count": count, "capped": capped}


@app.get("/api/v1/attendance/ids")
def attendance_ids(
    filters: attendance_list.Filters = Depends(attendance_filters),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """IDs of the matching punches Oracle has not confirmed, newest first, for "select all"."""
    db, _context = auth
    event_ids, truncated = attendance_list.event_ids(db, _attendance_plan(db, filters))
    return {"event_ids": event_ids, "truncated": truncated}


class AttendanceSuggestRequest(BaseModel):
    """What was typed in the attendance search box. Kept out of the URL: it may be a CNIC."""

    q: str = Field(min_length=2, max_length=100)


@app.post("/api/v1/attendance/suggest")
def attendance_suggest(
    body: AttendanceSuggestRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """People (from the machine user lists) and devices matching the typed text, best first."""
    db, _context = auth
    try:
        return attendance_list.suggest(db, body.q)
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.get("/api/v1/attendance/{event_id}/journey")
def attendance_journey(
    event_id: int,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """One check-in's times from the machine to the HR system (no CNIC, no payload)."""
    db, _context = auth
    event = db.get(AttendanceEvent, event_id)
    if event is None:
        raise HTTPException(status_code=404, detail="Check-in not found.")
    return attendance_summary.journey(db, event)


@app.get("/api/v1/checkin-notifications")
def checkin_notification_settings(auth: tuple[Session, AdminContext] = Depends(require_admin)):
    """Mode, pilot allowlist, health and 24-hour counts of check-in notifications."""
    db, _context = auth
    return checkin_notify.describe_control(db)


@app.put("/api/v1/checkin-notifications/settings")
def update_checkin_notification_settings(
    request: Request,
    body: checkin_notify.CheckinNotifySettingsRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Switch OFF / PILOT / ALL at runtime; password step-up and audited."""
    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        result = checkin_notify.update_control(
            db, body, actor=context.username, ip_address=client_ip(request)
        )
    except checkin_notify.CheckinNotifyError as error:
        raise HTTPException(status_code=error.status, detail=error.detail) from error
    db.commit()
    # The overview shows the check-in mode; do not let it lag the switch.
    dashboard_cache.invalidate(DASHBOARD_METRICS_KEY)
    return result


@app.post("/api/v1/attendance/{event_id}/checkin-notification/retry")
def retry_checkin_notification(
    request: Request,
    event_id: int,
    body: checkin_notify.CheckinNotifyRetryRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Queue one failed notification again; password step-up and audited."""
    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        result = checkin_notify.retry_notification(
            db, event_id=event_id, actor=context.username, reason=body.reason,
            ip_address=client_ip(request),
        )
    except checkin_notify.CheckinNotifyError as error:
        raise HTTPException(status_code=error.status, detail=error.detail) from error
    db.commit()
    return {"checkin_notification": result}


@app.get("/api/v1/devices/{connector_id}/logs")
def logs(
    connector_id: str,
    level: list[str] | None = Query(default=None),
    code: list[str] | None = Query(default=None),
    since: datetime | None = None,
    until: datetime | None = None,
    subsystem: str | None = None,
    cursor: int | None = None,
    limit: int = Query(default=200, ge=1, le=1000),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """The device's stored log rows, newest first.

    level and code are repeatable (or comma separated); since/until bound
    received_at (until is exclusive). Without them the answer is unchanged.
    """
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    statement = select(DeviceLog).where(DeviceLog.connector_id == connector.id)
    if cursor:
        statement = statement.where(DeviceLog.id < cursor)
    levels = _query_values(level, upper=True)
    if levels:
        statement = statement.where(
            DeviceLog.level == levels[0] if len(levels) == 1 else DeviceLog.level.in_(levels)
        )
    codes = _query_values(code)
    if codes:
        statement = statement.where(DeviceLog.code.in_(codes))
    if since is not None:
        statement = statement.where(DeviceLog.received_at >= ensure_utc(since))
    if until is not None:
        statement = statement.where(DeviceLog.received_at < ensure_utc(until))
    if subsystem:
        statement = statement.where(DeviceLog.subsystem == subsystem)
    rows = db.scalars(statement.order_by(DeviceLog.id.desc()).limit(limit + 1)).all()
    return {
        "rows": [serialize_log(row) for row in rows[:limit]],
        "next_cursor": rows[limit - 1].id if len(rows) > limit else None,
    }


@app.get("/api/v1/devices/{connector_id}/activity")
def device_activity(
    connector_id: str,
    show: Literal["all", "problems"] = "all",
    topic: list[str] | None = Query(default=None),
    since: datetime | None = None,
    until: datetime | None = None,
    before: str | None = Query(default=None, max_length=80),
    after: int | None = Query(default=None, ge=0),
    limit: int = Query(default=50, ge=1, le=100),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """The device's activity in plain words (device_activity), newest first.

    since/until bound received_at (default: the last 24 hours); before is the
    previous page's next_cursor; after returns only rows newer than a log id.
    """
    from zk_add.device_activity import ActivityCursorError, build_activity

    db, _context = auth
    connector = connector_or_404(db, connector_id)
    try:
        return build_activity(
            db, connector, serialize_log=serialize_log, show=show, topics=_query_values(topic),
            since=since, until=until, before=before, after=after, limit=limit,
        )
    except ActivityCursorError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error


def _query_values(values: list[str] | None, *, upper: bool = False) -> list[str]:
    """Repeatable query values, also accepting "a,b"; blanks dropped, order kept."""
    result: list[str] = []
    for value in values or []:
        for part in value.split(","):
            part = part.strip()
            if part:
                part = part.upper() if upper else part
                if part not in result:
                    result.append(part)
    return result


@app.get("/api/v1/devices/{connector_id}/connectivity")
def connectivity_history(
    connector_id: str,
    limit: int = Query(default=50, ge=1, le=500),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    rows = db.scalars(
        select(DeviceConnectionEvent)
        .where(DeviceConnectionEvent.connector_id == connector.id)
        .order_by(DeviceConnectionEvent.id.desc())
        .limit(limit)
    ).all()
    return {
        "rows": [
            {
                "id": row.id,
                "from_state": row.from_state,
                "to_state": row.to_state,
                "reason": row.reason,
                "consecutive_failures": row.consecutive_failures,
                "consecutive_successes": row.consecutive_successes,
                "flap_count_15m": row.flap_count_15m,
                "observed_at": row.observed_at,
            }
            for row in rows
        ]
    }


ALERT_QUEUE_PATTERN = "^(NEEDS_ACTION|ACKNOWLEDGED|SEEN|LEGACY_SEEN|ACTIVE|RESOLVED|ALL)$"


def alert_queue_filters(queue: str | None) -> list:
    """Operator queues over the alert lifecycle.

    Acknowledgement annotates an OPEN alert. Rows acknowledged before that
    change keep the legacy ACKNOWLEDGED state and stay in the acknowledged queue.
    """
    if queue is None or queue == "ALL":
        return []
    if queue == "NEEDS_ACTION":
        return [DeviceAlert.state == "OPEN", DeviceAlert.acknowledged_at.is_(None)]
    if queue == "ACKNOWLEDGED":
        return [or_(
            and_(DeviceAlert.state == "OPEN", DeviceAlert.acknowledged_at.is_not(None)),
            DeviceAlert.state == "ACKNOWLEDGED",
        )]
    if queue == "SEEN":
        # Seen and still open; the legacy ACKNOWLEDGED rows are kept apart.
        return alert_list.seen_filters()
    if queue == "LEGACY_SEEN":
        return alert_list.legacy_seen_filters()
    if queue == "ACTIVE":
        return [DeviceAlert.state.in_(["OPEN", "ACKNOWLEDGED"])]
    return [DeviceAlert.state == "RESOLVED"]


@app.get("/api/v1/devices/{connector_id}/alerts")
def alerts(
    connector_id: str,
    queue: str | None = Query(default=None, pattern=ALERT_QUEUE_PATTERN),
    limit: int = Query(default=200, ge=1, le=500),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    connector = connector_or_404(db, connector_id)
    rows = db.scalars(
        select(DeviceAlert)
        .where(DeviceAlert.connector_id == connector.id, *alert_queue_filters(queue))
        .order_by(DeviceAlert.last_seen_at.desc(), DeviceAlert.id.desc())
        .limit(limit)
    ).all()
    operators = alert_list.operators_for_page(db, [(row, connector) for row in rows])
    punches = alert_list.punches_for_page(db, rows)
    return {"rows": [
        {**serialize_alert(row), **({"operator": operators[row.id]} if row.id in operators else {}),
         **({"punches": punches[row.id]} if row.id in punches else {})}
        for row in rows
    ]}


@app.get("/api/v1/alerts")
def global_alerts(
    state: str | None = None,
    severity: str | None = None,
    connector_id: str | None = None,
    zone_id: str | None = None,
    queue: str | None = Query(default=None, pattern=ALERT_QUEUE_PATTERN),
    limit: int = Query(default=100, ge=1, le=500),
    cursor: str | None = None,
    division: str | None = None,
    type: list[str] = Query(default=[]),
    affects_attendance: bool = False,
    q: str | None = Query(default=None, max_length=100),
    from_time: str | None = None,
    to_time: str | None = None,
    order: Literal["serious", "newest", "oldest", "fixed_newest"] = "serious",
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    try:
        chosen_division = connector_naming.parse_division(division)
        codes_of_type = alert_list.type_codes(alert_list.parse_list(type))
        first_seen_window = alert_list.date_condition(DeviceAlert.first_seen_at, from_time, to_time)
        resolved_window = alert_list.date_condition(DeviceAlert.resolved_at, from_time, to_time)
    except (ValueError, alert_list.AlertFilterError) as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    # A removed board's alerts were resolved at removal, so they normally stay in
    # the Fixed history only. The one exception is ADMIN_REVOKE_OVERDUE, which
    # removal deliberately leaves open when temporary admin access may still be
    # live on the terminal and no other board can revoke it: an operator must see it.
    scope_filters = [
        Connector.is_spare.is_(False),
        or_(
            Connector.removed_at.is_(None),
            DeviceAlert.state == "RESOLVED",
            DeviceAlert.code == "ADMIN_REVOKE_OVERDUE",
        ),
    ]
    state_filter = alert_queue_filters(queue)
    state_only: list = []
    if state:
        state_only.append(DeviceAlert.state == state.strip().upper())
        state_filter.append(state_only[0])
    severity_filter: list = []
    severities = alert_list.severity_values(severity)
    if severities:
        # One value keeps its old meaning; a comma list matches any of them.
        severity_filter.append(
            DeviceAlert.severity == severities[0] if len(severities) == 1
            else DeviceAlert.severity.in_(severities)
        )
    if connector_id:
        scope_filters.append(Connector.connector_id == connector_id)
    if zone_id:
        scope_filters.append(Connector.zone_id == zone_id)
    # counts.by_division covers both divisions; counts() applies the division itself.
    count_scope = [*scope_filters]
    if chosen_division is not None:
        scope_filters.append(Connector.id.in_(
            connector_naming.connector_ids_for_division(db, chosen_division, include_spares=False)
        ))
    type_filter = [DeviceAlert.code.in_(codes_of_type)] if type else []
    attention_filter = (
        [DeviceAlert.code.in_(sorted(problem_words.AFFECTS_ATTENDANCE))] if affects_attendance else []
    )
    search_filter = [alert_list.search_condition(db, q)] if q and q.strip() else []
    # Dates apply to when a problem started, or for the Fixed list when it was fixed.
    page_window = resolved_window if queue == "RESOLVED" or order == "fixed_newest" else first_seen_window
    scope_filters.extend([*severity_filter, *type_filter, *attention_filter, *search_filter])
    severity_order = case(
        (DeviceAlert.severity == "CRITICAL", 0),
        (DeviceAlert.severity == "HIGH", 1),
        (DeviceAlert.severity == "WARNING", 2),
        (DeviceAlert.severity == "MEDIUM", 3),
        (DeviceAlert.severity == "INFO", 4),
        else_=5,
    )
    page_filters = [*scope_filters, *state_filter, *page_window]
    if order != "serious":
        if order == "fixed_newest":
            page_filters.append(or_(DeviceAlert.resolved_at.is_not(None), DeviceAlert.state == "RESOLVED"))
        if cursor:
            try:
                page_filters.append(alert_list.time_page_filter(order, cursor))
            except alert_list.AlertFilterError as error:
                raise HTTPException(status_code=422, detail=str(error)) from error
        column, descending = alert_list.time_order(order)
        ordering = (column.desc(), DeviceAlert.id.desc()) if descending else (column.asc(), DeviceAlert.id.asc())
    elif cursor:
        try:
            raw = base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4))
            cursor_payload = json.loads(raw)
            cursor_rank = int(cursor_payload["severity_rank"])
            cursor_seen_at = parse_datetime(str(cursor_payload["last_seen_at"]))
            cursor_id = int(cursor_payload["id"])
        except (ValueError, TypeError, KeyError, json.JSONDecodeError, binascii.Error) as error:
            raise HTTPException(status_code=422, detail="Alert cursor is invalid or expired.") from error
        page_filters.append(
            or_(
                severity_order > cursor_rank,
                and_(severity_order == cursor_rank, DeviceAlert.last_seen_at < cursor_seen_at),
                and_(
                    severity_order == cursor_rank,
                    DeviceAlert.last_seen_at == cursor_seen_at,
                    DeviceAlert.id < cursor_id,
                ),
            )
        )
    if order == "serious":
        ordering = (severity_order.asc(), DeviceAlert.last_seen_at.desc(), DeviceAlert.id.desc())
    rows = db.execute(
        select(DeviceAlert, Connector)
        .join(Connector, Connector.id == DeviceAlert.connector_id)
        .options(selectinload(Connector.zkt_device))
        .where(*page_filters)
        .order_by(*ordering)
        .limit(limit + 1)
    ).all()
    page = rows[:limit]
    # One grouped question gives all eight totals below; same rules as alert_queue_filters.
    unseen_column = DeviceAlert.acknowledged_at.is_(None)
    state_rows = db.execute(
        select(DeviceAlert.state, unseen_column, func.count(DeviceAlert.id))
        .select_from(DeviceAlert)
        .join(Connector, Connector.id == DeviceAlert.connector_id)
        .where(*scope_filters)
        .group_by(DeviceAlert.state, unseen_column)
    ).all()

    def counted(state: str | None = None, unseen: bool | None = None) -> int:
        return sum(
            int(count) for row_state, row_unseen, count in state_rows
            if (state is None or row_state == state) and (unseen is None or bool(row_unseen) == unseen)
        )

    next_cursor = None
    if len(rows) > limit and page and order != "serious":
        next_cursor = alert_list.time_next_cursor(order, page[-1][0])
    elif len(rows) > limit and page:
        last_row = page[-1][0]
        rank = {"CRITICAL": 0, "HIGH": 1, "WARNING": 2, "MEDIUM": 3, "INFO": 4}.get(
            last_row.severity,
            5,
        )
        next_cursor = base64.urlsafe_b64encode(
            json.dumps(
                {
                    "severity_rank": rank,
                    "last_seen_at": last_row.last_seen_at.isoformat(),
                    "id": last_row.id,
                },
                separators=(",", ":"),
            ).encode()
        ).rstrip(b"=").decode()

    operators = alert_list.operators_for_page(db, list(page))
    punches = alert_list.punches_for_page(db, [row for row, _connector in page])
    return {
        "rows": [
            {
                **serialize_alert(row),
                **({"operator": operators[row.id]} if row.id in operators else {}),
                **({"punches": punches[row.id]} if row.id in punches else {}),
                "device": {
                    "connector_id": connector.connector_id,
                    "display_name": connector.display_name,
                    "zone_id": connector.zone_id,
                    "hardware_id": connector.hardware_id,
                    "removed": connector.removed_at is not None,
                    **alert_list.device_fields(connector),
                },
            }
            for row, connector in page
        ],
        "next_cursor": next_cursor,
        "totals": {
            "all": counted(),
            "open": counted("OPEN"),
            "acknowledged": counted("ACKNOWLEDGED"),
            "resolved": counted("RESOLVED"),
        },
        "queue_totals": {
            "needs_action": counted("OPEN", True),
            "acknowledged": counted("OPEN", False) + counted("ACKNOWLEDGED"),
            "resolved": counted("RESOLVED"),
            "all": counted(),
        },
        # Tab and chip counts; each ignores only the filter it counts.
        "counts": alert_list.counts(
            db,
            base={
                "scope": count_scope, "severity": severity_filter, "type": type_filter,
                "attention": attention_filter, "search": search_filter, "state": state_only,
            },
            division=chosen_division,
            first_seen_window=first_seen_window,
            resolved_window=resolved_window,
            page_window=[*state_filter, *page_window],
        ),
    }


@app.post("/api/v1/alerts/{alert_id}/acknowledge")
def acknowledge_alert(
    request: Request,
    alert_id: int,
    body: AlertAcknowledgeRequest,
    background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    row = db.get(DeviceAlert, alert_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Alert not found.")
    # Heartbeats lock the connector before its alerts; keep the same order.
    db.scalar(select(Connector).where(Connector.id == row.connector_id).with_for_update(key_share=True))
    row = db.scalar(
        select(DeviceAlert)
        .where(DeviceAlert.id == alert_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if row is None:
        raise HTTPException(status_code=404, detail="Alert not found.")
    if row.state == "RESOLVED":
        raise HTTPException(
            status_code=409,
            detail={"code": "ALERT_NOT_ACTIVE", "message": "This alert is already resolved."},
        )
    if row.state == "ACKNOWLEDGED" or row.acknowledged_at is not None:
        db.commit()  # A second press changes nothing; let go of the two locked rows now.
        return serialize_alert(row)
    # Acknowledgement is an annotation: the alert stays OPEN, keeps driving
    # device health, and later evidence refreshes the same row.
    row.acknowledged_at = utc_now()
    row.details = {
        **(row.details or {}),
        "acknowledged_by": context.username,
        "acknowledgement_note": body.note,
    }
    append_audit(
        db,
        actor=context.username,
        action="ALERT_ACKNOWLEDGED",
        target_type="alert",
        target_id=str(alert_id),
        outcome="SUCCESS",
        ip_address=client_ip(request),
        before={"state": "OPEN", "acknowledged_at": None},
        after={"state": "OPEN", "acknowledged_at": row.acknowledged_at.isoformat(), "note": body.note},
    )
    # Saved here, in this request's own thread: get_db would save only after the
    # answer, on the event loop, where another press may already wait for the audit row.
    db.commit()
    # Only after the save: the notice makes other open pages read this row again.
    _publish_health_action(background_tasks, None, row)
    return serialize_alert(row)


def _publish_health_action(background_tasks: BackgroundTasks, connector: Connector | None,
                           alert: DeviceAlert | None = None) -> None:
    if alert is not None:
        background_tasks.add_task(browser_events.publish, "alert", serialize_alert(alert))
    if connector is not None:
        background_tasks.add_task(browser_events.publish, "device", serialize_connector(connector))


@app.post("/api/v1/alerts/{alert_id}/resolve")
def resolve_alert_with_reason(
    request: Request,
    alert_id: int,
    body: AlertResolveRequest,
    background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Resolve an alert whose condition the latest evidence no longer asserts."""
    db, context = auth
    require_step_up(body.password, db, context)  # before any row lock
    try:
        result = resolve_alert_by_operator(
            db, alert_id=alert_id, actor=context.username, reason=body.reason,
            idempotency_key=body.idempotency_key, ip_address=client_ip(request))
    except HealthActionError as error:
        raise HTTPException(status_code=error.status, detail=error.detail) from error
    alert = db.get(DeviceAlert, result["alert_id"])
    connector = db.get(Connector, alert.connector_id)
    db.commit()
    if not result.get("replayed"):
        _publish_health_action(background_tasks, connector, alert)
    return {**result, "alert": serialize_alert(alert)}


@app.post("/api/v1/device-health/cleanup/preview")
def preview_device_health_cleanup(
    body: HealthCleanupPreviewRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """Read-only: stranded alerts and stale device errors, with a signed plan."""
    db, context = auth
    try:
        return cleanup_preview(db, connector_ids=body.connector_ids, actor=context.username)
    except CleanupError as error:
        raise HTTPException(status_code=error.status, detail=error.detail) from error


@app.post("/api/v1/device-health/cleanup/apply")
def apply_device_health_cleanup(
    request: Request,
    body: HealthCleanupApplyRequest,
    background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    require_step_up(body.password, db, context)
    try:
        result = apply_cleanup_plan(db, body=body, actor=context.username, ip_address=client_ip(request))
    except CleanupError as error:
        raise HTTPException(status_code=error.status, detail=error.detail) from error
    connectors = db.scalars(select(Connector).where(
        Connector.connector_id.in_(result["rederived_connector_ids"]))).all()
    db.commit()
    if not result.get("replayed"):
        for connector in connectors:
            _publish_health_action(background_tasks, connector)
    return result


@app.post("/api/v1/devices/{connector_id}/clear-error")
def clear_device_error_with_reason(
    request: Request,
    connector_id: str,
    body: DeviceErrorClearRequest,
    background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Re-derive a device error that no active alert backs any more."""
    db, context = auth
    require_step_up(body.password, db, context)
    try:
        result = clear_device_error(
            db, connector_id=connector_id, expected_code=body.expected_code, actor=context.username,
            reason=body.reason, idempotency_key=body.idempotency_key, ip_address=client_ip(request))
    except HealthActionError as error:
        raise HTTPException(status_code=error.status, detail=error.detail) from error
    connector = db.scalar(select(Connector).where(Connector.connector_id == connector_id))
    db.commit()
    if not result.get("replayed"):
        _publish_health_action(background_tasks, connector)
    return result


@app.get("/api/v1/commands/{command_id}")
@app.get("/api/v2/commands/{command_id}")
def command(command_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin)):
    db, _context = auth
    row = db.scalar(select(DeviceCommand).where(DeviceCommand.command_id == command_id))
    if row is None:
        raise HTTPException(status_code=404, detail="Command not found.")
    return command_response(row)


@app.post("/api/v2/commands/{command_id}/cancel")
async def cancel_command(
    command_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    row = db.scalar(select(DeviceCommand).where(DeviceCommand.command_id == command_id))
    if row is None:
        raise HTTPException(status_code=404, detail="Command not found.")
    if row.command_type == "ESP_REBOOT":
        from zk_add.hil_reboot import request_reboot_cancellation

        try:
            row = request_reboot_cancellation(db, row, actor=context.username)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        connector = db.get(Connector, row.connector_id)
        append_audit(db, actor=context.username, action="COMMAND_ESP_REBOOT_CANCEL_REQUESTED",
            target_type="command", target_id=row.command_id, outcome=row.status)
        db.commit()
        if connector:
            await connector_hub.send(connector.connector_id, serialize_command(row))
        await browser_events.publish("command", command_response(row))
        return command_response(row)
    if row.status == "CANCEL_REQUESTED":
        return command_response(row)
    if row.status in {"RUNNING", "SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED"}:
        raise HTTPException(status_code=409, detail="This command can no longer be cancelled.")
    connector = db.get(Connector, row.connector_id)
    can_cancel_locally = row.attempt_count == 0 and row.status in {
        "QUEUED",
        "WAITING_FOR_DEVICE",
        "WAITING_FOR_ZKT",
    }
    row.status = "CANCELLED" if can_cancel_locally else "CANCEL_REQUESTED"
    if can_cancel_locally:
        row.completed_at = utc_now()
        apply_user_command_terminal_state(db, command=row, status="CANCELLED")
        reconcile_admin_lease_command(db, command=row, now=row.completed_at)
    db.add(
        DeviceCommandEvent(
            command_id=row.id,
            status=row.status,
            details={"requested_by": context.username},
        )
    )
    append_audit(
        db,
        actor=context.username,
        action=f"COMMAND_{row.command_type}_{row.status}",
        target_type="command",
        target_id=row.command_id,
        outcome=row.status,
    )
    db.commit()
    if connector and not can_cancel_locally:
        await connector_hub.send(
            connector.connector_id,
            {"schema_version": "2", "type": "command_cancel", "command_id": row.command_id},
        )
    await browser_events.publish("command", command_response(row))
    return command_response(row)


def require_stream_admin(request: Request) -> AdminContext:
    # Streaming responses can stay open for hours. Finish authentication's
    # transaction before subscribing so the stream owns no database connection.
    with session_scope() as db:
        return admin_context(request, db)


@app.get("/events/v1/stream")
async def browser_stream(
    request: Request,
    last_event_id: str | None = Query(default=None, max_length=100),
    _context: AdminContext = Depends(require_stream_admin),
):
    header_id = request.headers.get("Last-Event-ID")
    if header_id and len(header_id) <= 100:
        last_event_id = int(header_id) if header_id.isdigit() else header_id

    async def stream():
        async for event in browser_events.subscribe(last_event_id):
            if await request.is_disconnected():
                break
            yield sse_encode(event)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# The public status page and API (zk_add/public_status.py): no sign-in, any
# origin, and only device names with Online/Offline and since when.
PUBLIC_HEADERS = {"Cache-Control": "no-store", "Access-Control-Allow-Origin": "*"}
PublicZone = Literal["life", "health"]


def public_status_json(snapshot: dict, zone: str | None) -> str:
    return json.dumps(public_status.for_zone(snapshot, zone), separators=(",", ":"))


@app.get("/api/public/v1/status")
async def public_device_status(zone: PublicZone | None = None):
    snapshot = await public_status.hub.current()
    return Response(public_status_json(snapshot, zone), media_type="application/json",
                    headers=PUBLIC_HEADERS)


@app.get("/events/public/v1/status")
async def public_device_status_stream(request: Request, zone: PublicZone | None = None):
    if public_status.hub.full():
        raise HTTPException(status_code=503, detail="Too many live connections. Try again shortly.",
                            headers={"Retry-After": "30"})

    async def stream():
        async for snapshot in public_status.hub.updates():
            if await request.is_disconnected():
                break
            yield f"event: status\ndata: {public_status_json(snapshot, zone)}\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={**PUBLIC_HEADERS, "X-Accel-Buffering": "no"})


@app.websocket("/api/public/v1/status/ws")
async def public_device_status_socket(websocket: WebSocket, zone: PublicZone | None = None):
    if public_status.hub.full():
        await websocket.close(code=1013, reason="Too many live connections")
        return
    await websocket.accept()
    # Read and drop anything the client sends, so the connection keeps
    # answering pings and its close ends this handler at once.
    reader = asyncio.create_task(_drain_websocket(websocket))
    updates = public_status.hub.updates()
    update = None
    try:
        while not reader.done():
            update = asyncio.ensure_future(anext(updates))
            await asyncio.wait({update, reader}, return_when=asyncio.FIRST_COMPLETED)
            if update.done():
                await websocket.send_text(public_status_json(update.result(), zone))
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        reader.cancel()
        if update is not None and not update.done():
            update.cancel()
            # The generator must stop running before it can be closed. Not
            # gather: cancelled meanwhile, it raises the update task's own
            # CancelledError, which the canceller (an anyio cancel scope, as
            # in Starlette's TestClient) does not recognise and lets escape.
            await asyncio.wait({update})
        await updates.aclose()


async def _drain_websocket(websocket: WebSocket) -> None:
    try:
        while True:
            await websocket.receive_text()
    except (WebSocketDisconnect, RuntimeError):
        pass


@app.post("/device/v1/attendance/batches")
async def device_attendance(
    body: object = Body(...),
    auth: tuple[Session, Connector] = Depends(require_connector),
):
    response, events = await run_in_threadpool(persist_device_attendance, body, auth)
    for event_type, payload in events:
        await browser_events.publish(event_type, payload)
    return response


def persist_device_attendance(
    body: object,
    auth: tuple[Session, Connector],
):
    events = []
    db, connector = auth
    settlement = settle_attendance_batch(db, connector=connector, payload=body)
    db.commit()
    # A retry or replay repeats an earlier receipt and accepted nothing new.
    accepted_now = () if settlement.duplicate_batch else settlement.accepted_event_uids
    for event_uid in accepted_now:
        events.append(("attendance", {"connector_id": connector.connector_id, "event_uid": event_uid}))
    response = settlement.response()

    return response, events


@app.post("/device/v2/reconciliations/anchor")
async def device_reconciliation_anchor(
    body: ReconciliationAnchorRequest,
    auth: tuple[Session, Connector] = Depends(require_connector),
):
    response, events = await run_in_threadpool(persist_device_reconciliation_anchor, body, auth)
    for event_type, payload in events:
        await browser_events.publish(event_type, payload)
    return response


def persist_device_reconciliation_anchor(
    body: ReconciliationAnchorRequest,
    auth: tuple[Session, Connector],
):
    events = []
    db, connector = auth
    try:
        job = apply_reconciliation_anchor(db, connector=connector, payload=body)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    events.append(("reconciliation", {"job_id": job.job_id, "phase": job.phase}))
    response = {
        "ok": job.status != "NEEDS_ATTENTION",
        "job_id": job.job_id,
        "status": job.status,
        "phase": job.phase,
        "committed_next_ordinal": job.committed_next_ordinal,
    }

    return response, events


@app.post("/device/v2/reconciliations/chunks")
async def device_reconciliation_chunk(
    body: ReconciliationChunkRequest,
    auth: tuple[Session, Connector] = Depends(require_connector),
):
    response, events = await run_in_threadpool(persist_device_reconciliation_chunk, body, auth)
    for event_type, payload in events:
        await browser_events.publish(event_type, payload)
    return response


def persist_device_reconciliation_chunk(
    body: ReconciliationChunkRequest,
    auth: tuple[Session, Connector],
):
    events = []
    db, connector = auth
    try:
        job, chunk, duplicate = apply_reconciliation_chunk(
            db, connector=connector, payload=body
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    events.append(("reconciliation", {
            "job_id": job.job_id,
            "phase": job.phase,
            "committed_next_ordinal": job.committed_next_ordinal,
        }))
    # A safety hold or a source-change probe commits no chunk; answer with
    # the submitted chunk's identity, as the device stream does.
    response = {
        "ok": chunk is not None and job.status != "NEEDS_ATTENTION",
        "job_id": job.job_id,
        "generation": chunk.generation if chunk is not None else body.generation,
        "sequence": chunk.sequence if chunk is not None else body.sequence,
        "committed_next_ordinal": job.committed_next_ordinal,
        "resulting_chain_digest": (
            chunk.resulting_chain_digest if chunk is not None else body.resulting_chain_digest
        ),
        "duplicate": duplicate,
    }

    return response, events


@app.post("/device/v2/reconciliations/manifest")
async def device_reconciliation_manifest(
    body: ReconciliationManifestRequest,
    auth: tuple[Session, Connector] = Depends(require_connector),
):
    response, events = await run_in_threadpool(persist_device_reconciliation_manifest, body, auth)
    for event_type, payload in events:
        await browser_events.publish(event_type, payload)
    return response


def persist_device_reconciliation_manifest(
    body: ReconciliationManifestRequest,
    auth: tuple[Session, Connector],
):
    events = []
    db, connector = auth
    try:
        job = apply_reconciliation_manifest(db, connector=connector, payload=body)
        authority = reconciliation_manifest_authority(db, connector, job)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    events.append(("reconciliation", {"job_id": job.job_id, "status": job.status, "phase": job.phase}))
    response = {
        "ok": job.capture_certified_at is not None and authority is None,
        "code": "SOURCE_COVERAGE_RETAINED" if authority is not None else job.error_code,
        "job_id": job.job_id,
        "status": job.status,
        "phase": job.phase,
        "capture_certificate": job.capture_certificate or None,
        "oracle_certificate": job.oracle_certificate or None,
        "source_coverage": authority,
    }

    return response, events


@app.post("/device/v1/user-snapshots")
async def device_users(
    body: UserSnapshotRequest,
    auth: tuple[Session, Connector] = Depends(require_connector),
):
    response, events = await run_in_threadpool(persist_device_users, body, auth)
    for event_type, payload in events:
        await browser_events.publish(event_type, payload)
    return response


def persist_device_users(
    body: UserSnapshotRequest,
    auth: tuple[Session, Connector],
):
    events = []
    db, connector = auth
    try:
        count = replace_user_snapshot(db, connector=connector, snapshot=body)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    events.append(("users", {"connector_id": connector.connector_id, "count": count}))
    response = {"ok": True, "snapshot_id": body.snapshot_id, "count": count}

    return response, events


@app.post("/device/v1/logs/batches")
async def device_logs(
    body: LogBatchRequest,
    auth: tuple[Session, Connector] = Depends(require_connector),
):
    response, events = await run_in_threadpool(persist_device_logs, body, auth)
    for event_type, payload in events:
        await browser_events.publish(event_type, payload)
    return response


def log_event(connector: Connector, level: str | None, code: str | None) -> dict:
    """The browser "log" event: which device, how serious, which code. No text."""
    return {"connector_id": connector.connector_id, "level": level, "code": code}


def persist_device_logs(
    body: LogBatchRequest,
    auth: tuple[Session, Connector],
):
    events = []
    db, connector = auth
    count = ingest_logs(db, connector=connector, logs=body.logs)
    db.commit()
    for item in body.logs[-min(count, 50):]:
        # Browsers only learn that a device logged something; they read the
        # stored row (secrets removed from its context) through /logs or /activity.
        events.append(("log", log_event(connector, item.level, item.code)))
    response = {"ok": True, "accepted": count}

    return response, events


@app.get("/device/v1/commands")
def poll_commands(auth: tuple[Session, Connector] = Depends(require_connector)):
    db, connector = auth
    rows = db.scalars(
        select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
            or_(DeviceCommand.expires_at == None, DeviceCommand.expires_at > utc_now(),  # noqa: E711
                (DeviceCommand.command_type == "ESP_REBOOT") & (DeviceCommand.status == "CANCEL_REQUESTED")),
        ).order_by(DeviceCommand.created_at.asc()).limit(10)
    ).all()
    from zk_add.hil_reboot import reboot_transport_allowed

    rows = [row for row in rows if reboot_transport_allowed(db, row)]
    for row in rows:
        if row.status in {"QUEUED", "WAITING_FOR_DEVICE", "WAITING_FOR_ZKT", "RETRYING"}:
            row.status = "DISPATCHED"
            row.dispatched_at = utc_now()
            row.attempt_count += 1
    return {"commands": [serialize_command(row) for row in rows]}


@app.post("/device/v1/commands/result")
async def command_result(
    body: CommandUpdate,
    auth: tuple[Session, Connector] = Depends(require_connector),
):
    response, events = await run_in_threadpool(persist_command_result, body, auth)
    for event_type, payload in events:
        await browser_events.publish(event_type, payload)
    return response


def persist_command_result(
    body: CommandUpdate,
    auth: tuple[Session, Connector],
):
    events = []
    db, connector = auth
    try:
        row = apply_command_update(
            db,
            connector=connector,
            command_id=body.command_id,
            status=body.status,
            result=body.result,
            error_code=body.error_code,
            error_message=body.error_message,
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    db.commit()
    events.append(("command", command_response(row)))
    response = {"ok": True, "command_id": row.command_id, "status": row.status}

    return response, events


@app.get("/device/v1/config")
@app.get("/device/v2/config")
def device_config(auth: tuple[Session, Connector] = Depends(require_connector)):
    db, connector = auth
    return {
        "config_version": connector.config_version,
        "heartbeat_seconds": settings.heartbeat_interval_seconds,
        "reconcile_seconds": settings.reconcile_interval_seconds,
        "user_integrity_seconds": settings.user_integrity_interval_seconds,
        "timezone": "Asia/Karachi",
        "restart_slots": ["02:00", "12:00", "22:00"],
        "restart_window_minutes": 30,
        "restart_jitter_minutes": 10,
        "led_fault_latch_seconds": 120,
        "identity_tombstones": identity_catalog_payload(db, connector)["rows"],
    }


@app.websocket("/device/v1/stream")
@app.websocket("/device/v2/stream")
async def device_stream(websocket: WebSocket):
    connector_id = websocket.query_params.get("connector_id") or websocket.headers.get("X-ADD-Connector-Id")
    authorization = websocket.headers.get("Authorization", "")
    token = authorization.removeprefix("Bearer ").strip()
    if not connector_id or not token:
        await websocket.close(code=4401)
        return
    try:
        connector_pk = await asyncio.to_thread(authenticate_stream, connector_id, token)
    except TransportInterrupted:
        await websocket.close(code=1013)
        return
    except ValueError:
        await websocket.close(code=4401)
        return
    except SQLAlchemyError as exc:
        # A database fault is not an authentication failure. Refuse the
        # handshake without a driver traceback; the device simply retries.
        logger.warning("ADD device stream authentication unavailable error_type=%s", type(exc).__name__)
        await websocket.close(code=1013)
        return
    await connector_hub.connect(connector_id, websocket)
    # Read from the moment the socket is accepted, through the bootstrap push
    # and every message's transaction, so pongs and uploads keep flowing.
    session = DeviceStreamSession(
        websocket, connector_id, slow_message_seconds=settings.slow_request_seconds,
        is_current=lambda: connector_hub.current(connector_id) is websocket,
    )
    session.start()
    try:
        if await open_device_stream(session, connector_pk, connector_id):
            session.startup_complete()
            while (raw := await session.next_message()) is not None:
                if not await process_device_message(session, connector_pk, connector_id, raw):
                    break
    except WebSocketDisconnect as exc:
        session.mark_end("connection_lost", exc.code)
    except asyncio.CancelledError:
        session.mark_end("cancelled")
        raise
    except Exception as exc:
        # Close with a frame rather than a bare TCP reset, then let uvicorn log it.
        session.mark_end("error", 1011, type(exc).__name__)
        await session.close(1011, "ADD internal error")
        raise
    finally:
        try:
            await session.stop()
            # A session superseded by the same ESP's newer socket must not mark
            # the connector disconnected: the newer session is live, and the
            # flag would otherwise read OFFLINE until its next message.
            still_current = connector_hub.current(connector_id) is websocket
            await connector_hub.disconnect(connector_id, websocket)
            if still_current:
                try:
                    await asyncio.to_thread(set_stream_connected, connector_pk, False)
                    # The ESP may have registered its newer socket while this
                    # write ran, and that socket's own connected write may have
                    # committed first. Restore the flag for the live session.
                    replaced = connector_hub.current(connector_id) is not None
                    if replaced:
                        await asyncio.to_thread(set_stream_connected, connector_pk, True)
                except Exception as exc:
                    replaced = False
                    logger.warning(
                        "ADD device stream could not record its disconnection connector_id=%s error_type=%s",
                        connector_id, type(exc).__name__,
                    )
                if not replaced:
                    await browser_events.publish("device", {"connector_id": connector_id, "connected": False})
        finally:
            # Even a cleanup cut short by cancellation reports the session.
            session.log_end()


async def open_device_stream(session: DeviceStreamSession, connector_pk: int, connector_id: str) -> bool:
    """Push the connect bootstrap. Messages received meanwhile wait, in order."""
    try:
        state = await asyncio.to_thread(set_stream_connected, connector_pk, True)
    except Exception as exc:
        # Bookkeeping only: the first accepted message marks the connector
        # connected again, so a database fault here must not cost the session.
        logger.warning(
            "ADD device stream could not record its connection connector_id=%s error_type=%s",
            connector_id, type(exc).__name__,
        )
        state = None
    await browser_events.publish("device", {"connector_id": connector_id, "connected": True, "state": state})
    try:
        bootstrap = await load_stream_bootstrap(session, connector_pk, connector_id)
    except Exception as exc:
        logger.error(
            "ADD device stream bootstrap failed connector_id=%s error_type=%s",
            connector_id, type(exc).__name__,
        )
        if not session.should_stop():
            await session.close(1011, "ADD bootstrap failed")
        return False
    if session.should_stop():
        # Superseded or closed while the bootstrap was being built: nothing of
        # it may reach the newer session's socket through the hub.
        return False
    if bootstrap is None:
        # Never run a session without its identity catalog: the device's
        # memory-only catalog fallback relies on a re-push at reconnect.
        await session.close(1013, "ADD database unavailable; retry")
        return False
    catalog, coverage_payload = bootstrap
    # Every bootstrap send goes only to this session's own socket, never to a
    # session that superseded it meanwhile.
    if not await send_identity_catalog(connector_id, catalog, only_to=session.websocket):
        if not session.should_stop():
            await session.close(1011, "Identity catalog delivery failed")
        return False
    if coverage_payload is not None:
        if not await connector_hub.send(
            connector_id,
            {"type": "source_coverage", **coverage_payload},
            only_to=session.websocket,
        ):
            if not session.should_stop():
                await session.close(1011, "Source coverage delivery failed")
            return False
        session.coverage_push_outstanding = True
    try:
        await send_pending_commands(connector_id, only_to=session.websocket)
    except Exception as exc:
        # Active commands are flushed again after every accepted heartbeat.
        logger.warning(
            "ADD device stream could not send pending commands connector_id=%s error_type=%s",
            connector_id, type(exc).__name__,
        )
    return True


async def load_stream_bootstrap(
    session: DeviceStreamSession, connector_pk: int, connector_id: str
) -> tuple[dict, dict | None] | None:
    """Build the bootstrap, retrying transient database faults within the session.

    The reader keeps the socket alive meanwhile, so a short database stall no
    longer costs the device a reconnect and another full user snapshot.
    None means the database stayed unavailable, the device already left or a
    newer session replaced this one.
    """
    for attempt, delay in enumerate((*STREAM_BOOTSTRAP_RETRY_SECONDS, None), start=1):
        try:
            return await asyncio.to_thread(stream_bootstrap, connector_pk)
        except SQLAlchemyError as exc:
            logger.warning(
                "ADD device stream bootstrap database fault connector_id=%s attempt=%d error_type=%s",
                connector_id, attempt, type(exc).__name__,
            )
            if delay is None or session.transport_closed or not session.is_current():
                return None
            await asyncio.sleep(delay)
    return None


async def process_device_message(
    session: DeviceStreamSession, connector_pk: int, connector_id: str, raw: str | bytes
) -> bool:
    """Handle one complete device message in arrival order; False ends the session."""
    if len(raw) > DEVICE_MESSAGE_MAX_LENGTH:
        await session.close(4400, "Message too large")
        return False
    try:
        if not isinstance(raw, str):
            raise ValueError("Device envelopes are text frames")
        envelope = Envelope.model_validate_json(raw)
    except Exception:
        await session.send_json({"type": "error", "code": "INVALID_ENVELOPE"})
        return True
    if envelope.connector_id != connector_id:
        await session.close(4403)
        return False
    return await session.process(
        envelope.type, handle_device_envelope(session, connector_pk, connector_id, envelope)
    )


async def handle_device_envelope(
    session: DeviceStreamSession, connector_pk: int, connector_id: str, envelope: Envelope
) -> bool:
    try:
        outcome = await accept_envelope(
            connector_pk, envelope, session, in_thread=session.run_in_thread
        )
    except TransportInterrupted:
        await session.close(1013, "Controlled ADD interruption")
        return False
    except device_removal.ConnectorNotInService:
        # Never an alert or a rejection record: the board is no longer ours.
        device_removal.log_refused_message(connector_id)
        await session.close(device_removal.AUTH_REVOKED_CLOSE_CODE, "Removed from ADD")
        return False
    except Exception as exc:
        # All device payloads can contain attendance or credential
        # evidence. Tracebacks from validation/database drivers can
        # include those inputs, so operational logs use metadata only.
        from zk_add.rejection import rejection_reason

        logger.error(
            "Rejected protected source envelope connector_id=%s "
            "type=%s message_id=%s error_type=%s error_reason=%s",
            connector_id, envelope.type, envelope.message_id,
            type(exc).__name__, rejection_reason(exc),
        )
        try:
            await asyncio.to_thread(record_envelope_rejection, connector_pk, envelope, exc)
        except Exception as record_error:
            # Recording takes the same connector row lock that may just have
            # timed out. The device still needs its rejection to release the
            # message's ACK waiter, so a bookkeeping failure never ends the
            # session.
            logger.error(
                "ADD could not record a rejected envelope connector_id=%s "
                "type=%s message_id=%s error_type=%s",
                connector_id, envelope.type, envelope.message_id,
                type(record_error).__name__,
            )
        await session.send_json(
            {
                "type": "error",
                "code": "MESSAGE_REJECTED",
                "message_id": envelope.message_id,
                "message_type": envelope.type,
            }
        )
        return True
    if outcome is None:
        return True
    try:
        if session.attached:
            await send_envelope_follow_ups(envelope, outcome, session, only_to=session.websocket)
        else:
            # The ACK found the socket closed or replaced. Commands sent through
            # the hub would reach a newer session's socket ahead of its own
            # bootstrap, which sends them itself; coverage has no socket left.
            # The message is committed, so browsers still hear about it.
            await publish_envelope_events(envelope, outcome)
    except TransportInterrupted:
        await session.close(1013, "Controlled ADD interruption")
        return False
    except Exception as exc:
        # The message is committed and ACKed. Pending commands are flushed
        # again after the next heartbeat, so this is logged, never reported
        # to the device or to device health as a rejected message.
        logger.error(
            "ADD follow-up after a committed envelope failed connector_id=%s "
            "type=%s message_id=%s error_type=%s",
            connector_id, envelope.type, envelope.message_id,
            type(exc).__name__,
        )
    return True


def authenticate_stream(connector_id: str, token: str) -> int:
    with session_scope() as db:
        connector = authenticate_websocket_token(db, connector_id, token)
        enforce_transport(db, connector, transport="WEBSOCKET")
        return connector.id


def set_stream_connected(connector_pk: int, connected: bool) -> str | None:
    """Record the socket; derived health keeps OFFLINE until a heartbeat is accepted."""
    with session_scope() as db:
        connector = db.get(Connector, connector_pk)
        if connector is None:
            return None
        connector.connected = connected
        if connected:
            from zk_add.terminal_change import note_return

            if not settings.device_health_derived_enabled:
                connector.lifecycle_state = "ONLINE"
            now = utc_now()
            note_return(connector, now)
            connector.last_seen_at = now
        else:
            connector.last_disconnect_at = utc_now()
        return connector.lifecycle_state


def stream_bootstrap(connector_pk: int) -> tuple[dict, dict | None]:
    """Build detached wire payloads in the thread that owns the transaction."""
    with session_scope() as db:
        connector = db.get(Connector, connector_pk)
        catalog = identity_catalog_payload(db, connector) if connector else {
            "schema_version": "2", "type": "identity_catalog", "rows": [],
        }
        coverage = (
            active_coverage(db, connector.zkt_device)
            if connector is not None and connector.zkt_device is not None
            else None
        )
        coverage_payload = serialize_coverage(db, coverage)
        if coverage_payload is None and connector is not None and connector.zkt_device is not None:
            terminal_serial = (
                connector.zkt_device.serial or connector.zkt_device.expected_serial
            )
            if terminal_serial:
                coverage_payload = {
                    "terminal_serial": terminal_serial,
                    "terminal_generation": max(1, connector.onboarding_generation),
                    "source_committed_cursor": 0,
                    "source_committed_chain_digest": "0" * 64,
                    "active": False,
                }
    return catalog, coverage_payload


def record_envelope_rejection(connector_pk: int, envelope: Envelope, error: Exception) -> None:
    """Record a rejected envelope; it never refreshes last_seen_at or connected."""
    error_type = type(error).__name__[:80]
    from pydantic import ValidationError

    from zk_add.rejection import rejection_category, rejection_reason, rejection_site

    category = rejection_category(error)
    # Field locations and pydantic error types only: rejected values can carry
    # attendance or credentials, and neither of these ever includes one.
    schema_errors = error.errors(include_input=False, include_url=False)[:5] \
        if isinstance(error, ValidationError) else []
    error_paths = [".".join(str(part) for part in row.get("loc", ()))[:120] for row in schema_errors]
    error_types = [str(row.get("type"))[:80] for row in schema_errors]
    # A bounded code and the ADD code location, never the message or payload.
    error_reason = rejection_reason(error)
    error_site = rejection_site(error) if error_reason is not None else None
    # Which custody record was refused, so its later acceptance can be proven.
    evidence = refused_copy(envelope.payload) if envelope.type == "queue_evidence" else None
    with session_scope() as db:
        connector = db.scalar(select(Connector).where(Connector.id == connector_pk).with_for_update(key_share=True))
        if connector is None:
            return
        alert = record_message_rejection(
            db, connector, message_type=envelope.type, category=category, error_type=error_type,
            error_paths=error_paths, request_id=envelope.message_id, boot_id=envelope.boot_id,
            error_reason=error_reason, error_site=error_site, error_types=error_types, evidence=evidence)
        if settings.device_health_derived_enabled:
            apply_device_health(db, connector, source="REJECTION")
        elif alert.state == "OPEN":
            connector.lifecycle_state = "DEGRADED"
            connector.last_error_code = alert.code
            connector.last_error_message = alert.message
        elif connector.last_error_code == alert.code:
            # A refused copy ADD already held closed its alert at once.
            connector.lifecycle_state = "ONLINE"
            connector.last_error_code = None
            connector.last_error_message = None
        ingest_logs(
            db,
            connector=connector,
            logs=[
                DeviceLogIn(
                    boot_id=envelope.boot_id,
                    sequence=envelope.seq,
                    level="ERROR",
                    subsystem="add_backend",
                    code=alert.code,
                    message=alert.message,
                    context={"message_type": envelope.type, "error_type": error_type,
                             "request_id": envelope.message_id, "error_category": category,
                             "error_paths": error_paths, "error_types": error_types,
                             **({"error_reason": error_reason, "error_site": error_site}
                                if error_reason is not None else {}),
                             **({"evidence": evidence} if evidence is not None else {})},
                    device_time=envelope.sent_at,
                )
            ],
        )


@dataclass(frozen=True)
class EnvelopeOutcome:
    ack: dict
    event: dict | None = None
    commands_for: str | None = None
    coverage: dict | None = None
    provisioning: dict | None = None
    # Sent before the ACK (send_coverage_before_ack). coverage_before_ack is a
    # tail answer's own push; ack_coverage is ADD's coverage as of a positive
    # tail or manifest ACK, sent only to a stream session that still owes one.
    coverage_before_ack: dict | None = None
    ack_coverage: dict | None = None
    # The board is on another machine: the people removed from that one, sent before any command.
    identity_catalog: dict | None = None


def persist_envelope(connector_pk: int, envelope: Envelope) -> EnvelopeOutcome | None:
    """Keep blocking database work and its session entirely off the event loop."""
    provisioning_payload = None
    event_payload = None
    ack_payload = None
    held_evidence = None
    authoritative_coverage_payload = None
    coverage_before_ack_payload = None
    ack_coverage_payload = None
    identity_catalog = None
    send_commands_after_ack = False
    connector_id_to_flush = None
    stale_generation_tail = False
    with session_scope() as db:
        # Separate sockets may overlap during reconnect. Serialize sequence checks
        # and acceptance for the same connector before acknowledging either socket.
        connector = db.scalar(
            select(Connector).where(Connector.id == connector_pk).with_for_update(key_share=True)
        )
        if connector is None:
            return
        if not connector.active or connector.removed_at is not None:
            # Removed from ADD (or switched off): this socket may have opened
            # before the removal, or on another worker. Drop the message.
            raise device_removal.ConnectorNotInService(connector.connector_id)
        enforce_transport(db, connector, transport="WEBSOCKET")
        sequence_replay = connector.boot_id == envelope.boot_id and envelope.seq <= connector.last_sequence
        # Custody ACKs must carry the original durable receipt on replay. A
        # generic transport ACK cannot authorize retiring preserved bytes.
        receipt_message = envelope.type in {"attendance_batch", "queue_evidence", "zkt_observation_batch",
                                           "reconcile_source_manifest"}
        if envelope.type == "command_update":
            update = CommandUpdate.model_validate(envelope.payload)
            # A preboot intent ACK is an action authorization. Even a repeated
            # sequence must recheck cancellation and the action deadline.
            receipt_message = (update.result.get("kind") == "ESP_REBOOT" or bool(db.scalar(
                select(DeviceCommand.id).where(DeviceCommand.connector_id == connector.id,
                    DeviceCommand.command_id == update.command_id, DeviceCommand.command_type == "ESP_REBOOT"))))
        if sequence_replay and not receipt_message:
            return EnvelopeOutcome(
                ack={"type": "ack", "message_id": envelope.message_id, "duplicate": True},
            )
        # Replaying an older boot's custody must not replace current telemetry
        # identity. A new boot establishes that identity with its heartbeat.
        if not sequence_replay and (not receipt_message or connector.boot_id is None
                                    or connector.boot_id == envelope.boot_id):
            connector.boot_id = envelope.boot_id
            connector.last_sequence = envelope.seq
        connector.last_seen_at = utc_now()
        connector.connected = True
        if envelope.type == "heartbeat":
            from zk_add.terminal_change import catalog_terminal

            payload = HeartbeatPayload.model_validate(envelope.payload)
            told_of = catalog_terminal(connector)
            event_payload = update_heartbeat(
                db,
                connector=connector,
                boot_id=envelope.boot_id,
                sequence=envelope.seq,
                payload=payload,
                device_sent_at=envelope.sent_at,
            )
            if catalog_terminal(connector) != told_of:
                identity_catalog = identity_catalog_payload(db, connector)
            # A firmware capability heartbeat can materialize a previously staged
            # recovery command. The initial WebSocket backlog was sent before this
            # heartbeat, so flush the active queue again after its ACK.
            send_commands_after_ack = True
            connector_id_to_flush = connector.connector_id
            from zk_add.provisioning_api import correlate_onboarding

            provisioning_session = correlate_onboarding(db, connector)
            if provisioning_session:
                provisioning_payload = {
                    "session_id": provisioning_session.session_id,
                    "state": provisioning_session.state,
                }
        elif envelope.type == "command_update":
            update = CommandUpdate.model_validate(envelope.payload)
            command = apply_command_update(
                db,
                connector=connector,
                command_id=update.command_id,
                status=update.status,
                result=update.result,
                error_code=update.error_code,
                error_message=update.error_message,
                envelope_boot_id=envelope.boot_id,
                envelope_sent_at=ensure_utc(envelope.sent_at),
            )
            from zk_add.attendance_sync_evidence import record_command

            record_command(db, connector, command, envelope)
            event_payload = command_response(command)
        elif envelope.type == "log":
            log = DeviceLogIn(
                boot_id=envelope.boot_id,
                sequence=envelope.seq,
                level=envelope.payload.get("level", "INFO"),
                subsystem=envelope.payload.get("subsystem", "firmware"),
                code=envelope.payload.get("code"),
                message=envelope.payload.get("message", ""),
                context=envelope.payload.get("context", {}),
                device_time=envelope.sent_at,
            )
            ingest_logs(db, connector=connector, logs=[log])
            # Never republish the device's message or context: the event
            # names the device and the code only.
            event_payload = log_event(connector, log.level, log.code)
        elif envelope.type == "user_snapshot":
            snapshot = UserSnapshotRequest.model_validate(envelope.payload)
            count = replace_user_snapshot(db, connector=connector, snapshot=snapshot)
            from zk_add.attendance_sync_evidence import record_roster

            record_roster(db, connector, envelope)
            event_payload = {"connector_id": connector.connector_id, "count": count}
        elif envelope.type == "zkt_observation_batch":
            from zk_add.zkt_custody import settle_observations
            receipt = settle_observations(db, connector, envelope.payload)
            ack_payload = {"type": "zkt_observation_ack", "message_id": envelope.message_id, **receipt}
            event_payload = {"connector_id": connector.connector_id, "count": len(receipt["items"])}
        elif envelope.type == "attendance_batch":
            settlement = settle_attendance_batch(
                db, connector=connector, payload=envelope.payload
            )
            # A retry or replay repeats an earlier receipt (its ACK carries
            # that receipt's counts); this message settled no new rows.
            repeated = settlement.duplicate_batch
            event_payload = {
                "connector_id": connector.connector_id,
                "receipt_id": settlement.receipt_id,
                "outcome": settlement.outcome,
                "accepted": 0 if repeated else settlement.accepted_count,
                "duplicates": 0 if repeated else settlement.duplicate_count,
                "quarantined": 0 if repeated else settlement.quarantined_count,
                "duplicate_batch": repeated,
            }
            ack_payload = settlement.ack(
                message_id=envelope.message_id, sequence=envelope.seq
            )
        elif envelope.type == "hikvision_profile_page":
            from zk_add.hikvision_profiles import accept_profile_page
            receipt = accept_profile_page(db, connector, envelope.payload)
            ack_payload = {"type": "ack", "message_id": envelope.message_id, **receipt}
            event_payload = {"connector_id": connector.connector_id, "type": envelope.type}
        elif envelope.type == "hikvision_history_page":
            from zk_add.hikvision_reconciliation import apply_page
            receipt = apply_page(db, connector, envelope.payload)
            ack_payload = {"type": "ack", "message_id": envelope.message_id, **receipt}
            event_payload = {"connector_id": connector.connector_id, "type": envelope.type}
        elif envelope.type == "hikvision_observation":
            receipt = preserve_observation(db, connector, ObservationIn.model_validate(envelope.payload))
            ack_payload = {"type": "hikvision_observation_ack", "message_id": envelope.message_id,
                           **receipt}
            event_payload = {"connector_id": connector.connector_id, "type": envelope.type}
        elif envelope.type == "queue_evidence":
            evidence = preserve_queue_evidence(
                db, connector, QueueEvidenceRequest.model_validate(envelope.payload)
            )
            held_evidence = held_record(evidence)
            ack_payload = evidence_ack(evidence, connector, envelope.message_id)
            event_payload = {"connector_id": connector.connector_id,
                             "receipt_id": evidence.receipt_id, "disposition": evidence.disposition}
        elif envelope.type == "oracle_receipt_batch":
            receipt_batch = OracleReceiptBatchRequest.model_validate(envelope.payload)
            applied, awaiting_event, rejected = record_oracle_receipts(
                db,
                connector=connector,
                batch=receipt_batch,
            )
            event_payload = {
                "connector_id": connector.connector_id,
                "applied": applied,
                "awaiting_event": awaiting_event,
                "rejected": rejected,
                "confirmation_path": receipt_batch.confirmation_path,
            }
            if rejected:
                # A generic acknowledgement must not retire firmware proof
                # that this connector was not authorized to settle.
                ack_payload = {
                    "type": "error", "message_id": envelope.message_id,
                    "code": "ORACLE_RECEIPT_REJECTED",
                    "detail": "Receipt ownership could not be verified; retain source evidence.",
                }
        elif envelope.type == "reconcile_anchor":
            anchor = ReconciliationAnchorRequest.model_validate(envelope.payload)
            job = apply_reconciliation_anchor(db, connector=connector, payload=anchor)
            event_payload = {
                "connector_id": connector.connector_id,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "status": job.status,
                "phase": job.phase,
            }
            ack_payload = {
                "type": (
                    "error" if job.status == "NEEDS_ATTENTION" else "reconcile_anchor_ack"
                ),
                "message_id": envelope.message_id,
                "code": job.error_code,
                "message_type": envelope.type,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "status": job.status,
                "committed_next_ordinal": job.committed_next_ordinal,
            }
        elif envelope.type == "reconcile_assignment_release":
            release = ReconciliationAssignmentReleaseRequest.model_validate(
                envelope.payload
            )
            job = apply_reconciliation_assignment_release(
                db,
                connector=connector,
                payload=release,
            )
            event_payload = {
                "connector_id": connector.connector_id,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "phase": job.phase,
                "committed_next_ordinal": job.committed_next_ordinal,
            }
        elif envelope.type == "reconcile_chunk":
            source_chunk = ReconciliationChunkRequest.model_validate(envelope.payload)
            job, chunk, duplicate = apply_reconciliation_chunk(
                db, connector=connector, payload=source_chunk
            )
            event_payload = {
                "connector_id": connector.connector_id,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "phase": job.phase,
                "committed_next_ordinal": job.committed_next_ordinal,
            }
            ack_payload = {
                "type": (
                    "error" if job.status == "NEEDS_ATTENTION" and not duplicate else "reconcile_chunk_ack"
                ),
                "message_id": envelope.message_id,
                "code": None if duplicate else job.error_code,
                "message_type": envelope.type,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "assignment_id": source_chunk.assignment_id,
                "generation": chunk.generation if chunk is not None else source_chunk.generation,
                "sequence": chunk.sequence if chunk is not None else source_chunk.sequence,
                "committed_next_ordinal": chunk.end_ordinal if chunk is not None else job.committed_next_ordinal,
                "resulting_chain_digest": (
                    chunk.resulting_chain_digest
                    if chunk is not None
                    else source_chunk.resulting_chain_digest
                ),
                "duplicate": duplicate,
                "continue_allowed": bool(
                    job.status in {"QUEUED", "RUNNING"}
                    and source_chunk.assignment_id
                    and job.active_assignment_id == source_chunk.assignment_id
                    and job.credit_end_ordinal is not None
                    and job.committed_next_ordinal < job.credit_end_ordinal
                ),
                "credit_end_ordinal": job.credit_end_ordinal,
                # WebSocket.send_json uses the standard JSON encoder directly,
                # unlike FastAPI HTTP responses. Keep this value JSON-native so
                # a durable chunk commit can always receive its ACK.
                "lease_expires_at": (
                    job.assignment_expires_at.isoformat()
                    if job.assignment_expires_at is not None
                    else None
                ),
            }
        elif envelope.type == "reconcile_source_manifest":
            manifest = ReconciliationManifestRequest.model_validate(envelope.payload)
            job = apply_reconciliation_manifest(db, connector=connector, payload=manifest)
            authoritative_coverage_payload = reconciliation_manifest_authority(db, connector, job)
            event_payload = {
                "connector_id": connector.connector_id,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "status": job.status,
                "phase": job.phase,
            }
            ack_payload = {
                "type": (
                    "error"
                    if job.capture_certified_at is None or authoritative_coverage_payload is not None
                    else "reconcile_manifest_ack"
                ),
                "message_id": envelope.message_id,
                "code": "SOURCE_COVERAGE_RETAINED" if authoritative_coverage_payload is not None else job.error_code,
                "message_type": envelope.type,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "status": job.status,
                "capture_certificate": job.capture_certificate or None,
            }
            if ack_payload["type"] == "reconcile_manifest_ack":
                # The reader installs this certificate on the ACK, then applies
                # whatever push it queued meanwhile (send_coverage_before_ack).
                certified = active_coverage(db, connector.zkt_device)
                if certified is not None:
                    ack_coverage_payload = active_coverage_push(db, certified)
        elif envelope.type == "source_probe_result":
            probe = SourceProbeResultRequest.model_validate(envelope.payload)
            job = apply_source_probe_result(db, connector=connector, payload=probe)
            event_payload = {
                "connector_id": connector.connector_id,
                "job_id": job.job_id,
                "source_epoch": source_epoch_uuid(db, job),
                "status": job.status,
                "phase": job.phase,
            }
            ack_payload = {
                "type": "source_probe_ack",
                "message_id": envelope.message_id,
                "message_type": envelope.type,
                "job_id": job.job_id,
                "source_epoch": probe.source_epoch or source_epoch_uuid(db, job),
                "status": job.status,
                "phase": job.phase,
                "committed_next_ordinal": job.committed_next_ordinal,
            }
            if job.phase == "RECOVERING_AFTER_SOURCE_CHANGE":
                # A confirmed mutation supersedes the old coverage epoch. Tell a
                # still-connected ESP immediately so it cannot continue tail work
                # with a locally cached certificate while the replacement epoch is
                # rebuilt from ADD's preserved checkpoint.
                authoritative_coverage_payload = {
                    "type": "source_coverage",
                    "source_epoch_id": job.source_epoch_id,
                    "source_epoch": source_epoch_uuid(db, job),
                    "terminal_serial": job.terminal_serial,
                    "terminal_generation": job.terminal_generation,
                    "source_committed_cursor": 0,
                    "source_committed_chain_digest": "0" * 64,
                    "active": False,
                }
        elif envelope.type == "source_tail_chunk" and (
            tail_refusal := refuse_tail_without_authority(db, connector=connector, envelope=envelope)
        ) is not None:
            # The ESP is extending a certificate ADD no longer holds, or holds
            # under another epoch. A plain rejection would leave its state
            # unchanged and it would resend the same range every interval.
            # The refusal committed no evidence, so it clears no rejection.
            return EnvelopeOutcome(
                ack=tail_refusal.ack,
                event=tail_refusal.event,
                coverage_before_ack=tail_refusal.coverage,
            )
        elif envelope.type == "source_tail_chunk":
            tail = SourceTailChunkRequest.model_validate(envelope.payload)
            coverage, chunk, duplicate, error_code = apply_source_tail_chunk(
                db,
                connector=connector,
                payload=tail,
            )
            if error_code and not coverage.active:
                # This tail just invalidated the certificate it extended. The
                # ESP drops its certificate only on a coverage push.
                coverage_before_ack_payload = inactive_coverage_push(
                    connector, terminal_serial=tail.terminal_serial
                )
            elif error_code is None and coverage.active:
                ack_coverage_payload = active_coverage_push(db, coverage)
            event_payload = {
                "connector_id": connector.connector_id,
                "coverage_id": coverage.coverage_id,
                "source_committed_cursor": coverage.source_committed_cursor,
                "tail_exception_count": coverage.tail_exception_count,
                "raw_preserved_count": coverage.raw_preserved_count,
                "error_code": error_code,
            }
            ack_payload = {
                "type": "error" if error_code else "source_tail_ack",
                "message_id": envelope.message_id,
                "message_type": envelope.type,
                "code": error_code,
                "terminal_serial": coverage.terminal_serial,
                "source_epoch": source_epoch_uuid(db, coverage),
                "terminal_generation": coverage.terminal_generation,
                "committed_next_ordinal": (
                    chunk.end_ordinal
                    if chunk is not None
                    else coverage.source_committed_cursor
                ),
                "resulting_chain_digest": (
                    chunk.resulting_chain_digest
                    if chunk is not None
                    else coverage.source_committed_chain_digest
                ),
                "duplicate": duplicate,
                "exception_count": chunk.exception_count if chunk is not None else 0,
                "raw_preserved_count": chunk.raw_preserved_count if chunk is not None else 0,
            }
            if error_code == SOURCE_TAIL_STALE_GENERATION:
                # The device tails a retired generation. Its message is not a
                # rejection (no DEGRADED, no last_error_code): it needs ADD's
                # current coverage, exactly like the manifest authority path.
                authoritative_coverage_payload = coverage_authority_payload(db, coverage)
                stale_generation_tail = True
            elif error_code == newest_slot.REPLAY_SUPERSEDED_CODE:
                # A rewound reader replayed committed ordinals and differed only
                # in newest-slot reads. Like a refused stale epoch, it resumes
                # from ADD's unchanged committed cursor: the push goes before
                # the error ACK so the reader applies it before its next tail.
                # Its replay committed no tail evidence, so it clears nothing.
                coverage_before_ack_payload = active_coverage_push(db, coverage)
                stale_generation_tail = True
        else:
            event_payload = {"connector_id": connector.connector_id, "type": envelope.type}
        # The same transaction that accepted the message clears its type's
        # rejection; a replayed duplicate returned above proves nothing new.
        # A stale-generation tail committed nothing, so it clears nothing.
        # A refused queue_evidence clears only when this holds that record.
        if not stale_generation_tail:
            resolve_message_rejection(db, connector, message_type=envelope.type, evidence=held_evidence)
    return EnvelopeOutcome(
        ack=ack_payload or {"type": "ack", "message_id": envelope.message_id, "seq": envelope.seq},
        event=event_payload or {},
        commands_for=connector_id_to_flush if send_commands_after_ack else None,
        coverage=authoritative_coverage_payload,
        provisioning=provisioning_payload,
        coverage_before_ack=coverage_before_ack_payload,
        ack_coverage=ack_coverage_payload,
        identity_catalog=identity_catalog,
    )


async def handle_envelope(
    connector_pk: int, envelope: Envelope, websocket: WebSocket | DeviceStreamSession
) -> None:
    try:
        outcome = await accept_envelope(connector_pk, envelope, websocket)
    except device_removal.ConnectorNotInService:
        device_removal.log_refused_message(envelope.connector_id)
        await websocket.close(device_removal.AUTH_REVOKED_CLOSE_CODE, "Removed from ADD")
        return
    if outcome is not None:
        await send_envelope_follow_ups(envelope, outcome, websocket)


async def accept_envelope(
    connector_pk: int,
    envelope: Envelope,
    websocket: WebSocket | DeviceStreamSession,
    *,
    in_thread=asyncio.to_thread,
) -> EnvelopeOutcome | None:
    """Commit one device message, then ACK it; anything raised is answered as a rejection."""
    outcome = await in_thread(persist_envelope, connector_pk, envelope)
    if outcome is None:
        return None
    # The worker returns only after commit. No acknowledgement or browser success
    # can escape a failed transaction; reconnects replay the unacknowledged input.
    await send_coverage_before_ack(envelope, outcome, websocket)
    await websocket.send_json(outcome.ack)
    return outcome


async def send_coverage_before_ack(
    envelope: Envelope,
    outcome: EnvelopeOutcome,
    websocket: WebSocket | DeviceStreamSession,
) -> None:
    """Put ADD's source coverage in the reader's queue before its ACK releases the waiting step.

    Every Zone Lite generation keeps source_coverage pushes in a queue of one
    (xQueueOverwrite) and applies the queued push only at the top of its main
    loop, after the tail or manifest step that waits for this ACK returns. A
    push sent while the reader waited (a connect bootstrap's, when the tail or
    manifest was sent during the bootstrap) would otherwise be applied after
    the ACK and step the reader back to the older cursor it carries ("Local
    tail cursor was ahead of ADD"); its next tail then resends a committed
    range. PESHAWAR-06 and SLICTOWER-3FL logged that step back before they
    lost their coverage. The reader handles frames in order, so a push sent
    first replaces the queued one before the ACK can release the step,
    however the link delays either frame. Both pushes are ADD's committed
    state after the commit the ACK reports: they certify nothing.
    """
    stream = isinstance(websocket, DeviceStreamSession)
    if outcome.coverage_before_ack is not None:
        push, owed = outcome.coverage_before_ack, True
    elif outcome.ack_coverage is not None and stream and websocket.coverage_push_outstanding:
        push, owed = outcome.ack_coverage, False
    else:
        return
    try:
        sent = await websocket.send_json(push)
    except Exception as exc:
        # The message is committed: its ACK must still go out and must never
        # be answered as a rejection. The reader keeps its own cursor.
        logger.error(
            "ADD could not send source coverage before an ACK connector_id=%s "
            "type=%s message_id=%s error_type=%s",
            envelope.connector_id, envelope.type, envelope.message_id, type(exc).__name__,
        )
        return
    if stream and sent is not False:
        # A tail answer's own push is conservatively treated as still owed, so
        # the next positive ACK repeats ADD's coverage once more.
        websocket.coverage_push_outstanding = owed


async def send_envelope_follow_ups(
    envelope: Envelope,
    outcome: EnvelopeOutcome,
    websocket: WebSocket | DeviceStreamSession,
    *,
    only_to: WebSocket | None = None,
) -> None:
    """Work after a committed message's ACK. Its failure never un-accepts the message."""
    if outcome.identity_catalog is not None:
        await send_identity_catalog(envelope.connector_id, outcome.identity_catalog, only_to=only_to)
    if outcome.commands_for:
        await send_pending_commands(outcome.commands_for, only_to=only_to)
    if outcome.coverage is not None:
        sent = await websocket.send_json(outcome.coverage)
        if sent is not False and isinstance(websocket, DeviceStreamSession):
            # It may sit in the reader's queue while a later tail or manifest
            # waits for its ACK: see send_coverage_before_ack.
            websocket.coverage_push_outstanding = True
    await publish_envelope_events(envelope, outcome)


async def publish_envelope_events(envelope: Envelope, outcome: EnvelopeOutcome) -> None:
    if outcome.provisioning is not None:
        await browser_events.publish("provisioning", outcome.provisioning)
    if outcome.event is not None:
        await browser_events.publish(envelope.type, outcome.event)


def pending_command_payloads(connector_id: str) -> list[dict]:
    with session_scope() as db:
        connector = connector_or_404(db, connector_id)
        rows = db.scalars(
            select(DeviceCommand).where(
                DeviceCommand.connector_id == connector.id,
                DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
                or_(DeviceCommand.expires_at == None, DeviceCommand.expires_at > utc_now(),  # noqa: E711
                    (DeviceCommand.command_type == "ESP_REBOOT") & (DeviceCommand.status == "CANCEL_REQUESTED")),
            ).order_by(DeviceCommand.created_at.asc())
        ).all()
        from zk_add.hil_reboot import reboot_transport_allowed
        from zk_add.redundancy import dispatch_refusal

        # Same send gate as the worker: a backup never gets a terminal write
        # and a removed board gets nothing, even if the row was queued (or
        # already sent) before the change. The worker ends the unsent ones.
        payloads = [
            serialize_command(row) for row in rows
            if dispatch_refusal(connector, row) is None and reboot_transport_allowed(db, row)
        ]
    return payloads


async def send_pending_commands(connector_id: str, *, only_to: WebSocket | None = None) -> None:
    for payload in await asyncio.to_thread(pending_command_payloads, connector_id):
        if payload.get("command_type") == "ESP_REBOOT":
            from zk_add.hil_reboot import refresh_reboot_dispatch

            payload = await asyncio.to_thread(refresh_reboot_dispatch, payload["command_id"])
            if payload is None:
                continue
        await connector_hub.send(connector_id, payload, only_to=only_to)


def mark_command_dispatched(command_id: str) -> None:
    with session_scope() as db:
        row = db.scalar(select(DeviceCommand).where(DeviceCommand.command_id == command_id))
        if row and row.command_type == "ESP_REBOOT":
            from zk_add.hil_reboot import lock_reboot_command, reboot_transport_allowed

            lock_reboot_command(db, row)
            if not reboot_transport_allowed(db, row):
                return
            if row.status == "CANCEL_REQUESTED":
                row.dispatched_at = utc_now()
                row.attempt_count += 1
                return
        if row and row.status in {"QUEUED", "WAITING_FOR_DEVICE", "WAITING_FOR_ZKT", "RETRYING"}:
            row.status = "DISPATCHED"
            row.dispatched_at = utc_now()
            row.attempt_count += 1


async def dispatch_command(connector: Connector, command: DeviceCommand) -> None:
    command_id = command.command_id
    payload = serialize_command(command)
    if command.command_type == "ESP_REBOOT":
        from zk_add.hil_reboot import refresh_reboot_dispatch

        payload = await asyncio.to_thread(refresh_reboot_dispatch, command_id)
        if payload is None:
            return
    if await connector_hub.send(connector.connector_id, payload):
        await asyncio.to_thread(mark_command_dispatched, command_id)


def command_response(row: DeviceCommand) -> dict:
    return {
        "command_id": row.command_id,
        "user_id": (row.payload_summary or {}).get("user_id"),
        "type": row.command_type,
        "status": row.status,
        "created_at": row.created_at,
        "expires_at": row.expires_at,
        "dispatched_at": row.dispatched_at,
        "acknowledged_at": row.acknowledged_at,
        "started_at": row.started_at,
        "completed_at": row.completed_at,
        "result": row.result,
        "error_code": row.error_code,
        "error_message": row.error_message,
        # One person of a deletion of several people (its Cancel stops only this one).
        "bulk_deletion": (row.idempotency_key or "").startswith("bulk-delete:"),
    }


def device_user_identity_integrity(
    db: Session, *, zkt: ZKTDevice
) -> tuple[
    dict,
    dict[int, list[dict[str, str]]],
    dict[int, IdentityConflictResolution],
]:
    """Build exact-match evidence without returning CNICs or lookup hashes."""

    active = list(
        db.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.lifecycle_state == "ACTIVE",
                DeviceUser.present == True,  # noqa: E712
            )
        ).all()
    )
    groups: dict[str, list[DeviceUser]] = {}
    for user in active:
        if user.cnic_lookup_hash:
            groups.setdefault(user.cnic_lookup_hash, []).append(user)
    duplicate_groups = [group for group in groups.values() if len(group) > 1]
    valid_resolutions = valid_identity_resolutions(db, zkt=zkt, groups=groups)
    conflict_members: dict[int, list[dict[str, str]]] = {}
    resolutions_by_user: dict[int, IdentityConflictResolution] = {}
    for group in duplicate_groups:
        ordered = sorted(group, key=lambda user: (user.user_id, user.uid))
        resolution = valid_resolutions.get(ordered[0].cnic_lookup_hash or "")
        for user in ordered:
            if user.id is None:
                continue
            if resolution is not None:
                resolutions_by_user[user.id] = resolution
            conflict_members[user.id] = [
                {"user_id": member.user_id, "uid": member.uid}
                for member in ordered
                if member.id != user.id
            ]
    with_cnic = sum(bool(user.cnic_lookup_hash) for user in active)
    from zk_add.attendance_release_safety import suspect_user_count

    cnic_format_suspect = suspect_user_count(active)
    unresolved_groups = [
        group
        for group in duplicate_groups
        if (group[0].cnic_lookup_hash or "") not in valid_resolutions
    ]
    return (
        {
            "source": (
                "CURRENT_COMPLETE_ZKT_SNAPSHOT"
                if zkt.snapshot_complete
                else "PARTIAL_ZKT_SNAPSHOT"
            ),
            "total_users": len(active),
            "with_cnic": with_cnic,
            "missing_cnic": len(active) - with_cnic,
            "cnic_format_suspect_users": cnic_format_suspect,
            "duplicate_groups": len(duplicate_groups),
            "duplicate_users": sum(len(group) for group in duplicate_groups),
            "resolved_duplicate_groups": len(duplicate_groups) - len(unresolved_groups),
            "unresolved_duplicate_groups": len(unresolved_groups),
            "unresolved_duplicate_users": sum(len(group) for group in unresolved_groups),
            "admins": sum(user.privilege == people_read.ADMIN_PRIVILEGE for user in active),
            "added_recently": sum(map(people_read.added_since(
                people_read.first_list_read_at(db, zkt), people_read.ADDED_RECENTLY_DAYS), active)),
            "shift_workers": sum(bool(user.shift_worker) for user in active),
        },
        conflict_members,
        resolutions_by_user,
    )


def serialize_user(
    row: DeviceUser,
    *,
    zkt: ZKTDevice | None = None,
    identity_conflict_members: list[dict[str, str]] | None = None,
    identity_resolution: IdentityConflictResolution | None = None,
    added_recently: bool = False,
    current_command_id: str | None = None,
) -> dict:
    """One person on a machine. added_recently and current_command_id are
    filled by the People list (people_read); other callers leave them unset."""
    from zk_add.service import user_profile_is_writable

    from zk_add.identity import suspect_cnic_name

    # A damaged saved CNIC reads as "no CNIC" instead of failing the whole list.
    cnic = safe_cnic(row.cnic_encrypted)
    # The name exactly as the terminal holds it, CNIC included.
    machine_name = decrypt_text(row.machine_name_encrypted) or ""
    # Never parsed or used: an operator confirms the CNIC with HR first.
    suspect = None if cnic else suspect_cnic_name(machine_name)
    return {
        "id": row.id,
        "user_key": row.user_key,
        "uid": row.uid,
        "user_id": row.user_id,
        "display_name": row.display_name,
        # Both are the full CNIC. "cnic_masked" keeps its old name so every
        # screen that prints it shows the number as written (90000-1234567-1);
        # "cnic" is the 13 plain digits for the terminal-name preview.
        "cnic_masked": format_cnic(cnic),
        "cnic": cnic,
        "cnic_available": bool(cnic),
        "identity_complete": bool(
            cnic
            and row.display_name
            and (row.identity_conflict_code is None or identity_resolution is not None)
        ),
        "identity_conflict_code": row.identity_conflict_code,
        "identity_conflict_members": identity_conflict_members or [],
        "identity_conflict_resolved": identity_resolution is not None,
        "identity_resolution_id": (
            identity_resolution.resolution_id if identity_resolution is not None else None
        ),
        "shift_worker": row.shift_worker,
        "privilege": row.privilege,
        "present": row.present,
        "lifecycle_state": row.lifecycle_state,
        "row_version": row.row_version,
        "observed_at": row.observed_at,
        "machine_name_preview": machine_name or None,
        "current_command_state": "PENDING" if row.current_command_id else None,
        "read_only": bool(zkt and not user_profile_is_writable(zkt.connector, zkt)),
        "cnic_format_suspect": suspect is not None,
        "cnic_format_suspect_reason": suspect.reason if suspect else None,
        "suggested_display_name": suspect.display_name if suspect and suspect.display_name else None,
        # The unparsed name's "-S" marker; the edit dialog keeps it as the flag.
        "suggested_shift_worker": bool(suspect and suspect.shift_worker),
        "created_at": row.created_at,
        "added_recently": added_recently,
        "current_command_id": current_command_id,
        "looks_damaged": people_read.looks_damaged(
            row, hikvision=bool(zkt and zkt.connector and zkt.connector.firmware_family == "hikvision")
        ),
    }


def serialize_identity_resolution(row: IdentityConflictResolution) -> dict:
    return {
        "resolution_id": row.resolution_id,
        "resolution_type": row.resolution_type,
        "classification": row.classification,
        "status": row.status,
        "reason": row.reason,
        "created_by": row.created_by,
        "created_at": row.created_at,
        "updated_at": row.updated_at,
        "revoked_by": row.revoked_by,
        "revoked_at": row.revoked_at,
    }


def serialize_attendance(
    row: AttendanceEvent,
    release: dict | None = None,
    *,
    source_connector: Connector | None = None,
) -> dict:
    # A damaged saved identity must remain visible for manual review, so an
    # unreadable CNIC is shown as none instead of failing the row.
    cnic = safe_cnic(row.cnic_encrypted)
    raw_provenance = (row.raw_event or {}).get("terminal_provenance")
    if row.device_serial and raw_provenance == "VERIFIED_SOURCE_REPLAY":
        provenance_state = "VERIFIED_SOURCE_REPLAY"
        provenance_explanation = "Terminal serial was verified by a matching terminal source reread."
    elif row.device_serial and raw_provenance == "VERIFIED_CONNECTOR_BINDING":
        provenance_state = "VERIFIED_CONNECTOR_BINDING"
        provenance_explanation = "Terminal serial was bound to this connector at capture time."
    elif row.device_serial:
        provenance_state = "SERIAL_PRESENT"
        provenance_explanation = "The retained event includes a terminal serial; connector binding is shown in terminal details."
    else:
        provenance_state = "MISSING_TERMINAL_PROVENANCE"
        provenance_explanation = "The retained event has no verified terminal serial, so it is excluded from automatic delivery."
    result = {
        "id": row.id,
        "event_uid": row.event_uid,
        "device_serial": row.device_serial,
        # Retained connector custody is distinct from physical terminal proof.
        # Labels are current inventory metadata for the retained owner FK,
        # not evidence of the terminal's historical location.
        # Never infer a missing capture-time serial from the current binding.
        "source_connector": {
            "connector_id": source_connector.connector_id,
            "display_name": source_connector.display_name,
            "zone_id": source_connector.zone_id,
            "zone_name": source_connector.zone_name,
            # Plain place name and Life/Health tag, so the page never parses codes.
            **connector_naming.naming(source_connector),
        } if source_connector is not None and source_connector.id == row.connector_id else None,
        "terminal_provenance": {
            "state": provenance_state,
            "serial": row.device_serial,
            "confidence": "VERIFIED" if provenance_state in {
                "VERIFIED_CONNECTOR_BINDING", "VERIFIED_SOURCE_REPLAY",
            } else "REVIEW_REQUIRED",
            "explanation": provenance_explanation,
        },
        "uid": row.uid,
        "user_id": row.user_id,
        "display_name": row.display_name,
        # The CNIC saved with the punch, in full: as written and as 13 digits.
        "cnic_masked": format_cnic(cnic),
        "cnic": cnic,
        "device_event_time": row.device_event_time,
        "captured_at": row.captured_at,
        "received_at": row.received_at,
        "source": row.source,
        "status": row.status,
        "punch": row.punch,
        "clock_quality": row.clock_quality,
        "clock_drift_seconds": row.clock_drift_seconds,
        "ords_status": row.ords_status,
        # One of sent / waiting / not_matched / set_aside / problem (read side only).
        "delivery_group": attendance_groups.delivery_group(row.ords_status),
        "oracle_confirmed_at": row.oracle_confirmed_at,
        "oracle_confirmation_path": row.oracle_confirmation_path,
        "identity_resolution_id": row.identity_resolution_id,
        "identity_content_status": row.identity_content_status,
        "identity_content_confirmed_at": row.identity_content_confirmed_at,
        "identity_downstream_confirmed_at": row.identity_downstream_confirmed_at,
    }
    result.update(
        release
        or {
            "release_state": "NOT_APPLICABLE",
            "release_state_label": "Not held for review",
            "effective_identity_confirmed_at": row.identity_content_confirmed_at,
            "effective_identity_downstream_confirmed_at": (
                row.identity_downstream_confirmed_at
            ),
            "active_release_job_id": None,
            "latest_release_job_id": None,
            "release_target_user_key": None,
            "release_connector_id": None,
            "release_lock_reason": None,
        }
    )
    return result


def serialize_log(row: DeviceLog) -> dict:
    return {
        "id": row.id,
        "boot_id": row.boot_id,
        "sequence": row.sequence,
        "level": row.level,
        "subsystem": row.subsystem,
        "code": row.code,
        "message": row.message,
        "context": row.context,
        "device_time": row.device_time,
        "received_at": row.received_at,
    }


def serialize_alert(row: DeviceAlert) -> dict:
    return {
        "id": row.id,
        "code": row.code,
        "severity": row.severity,
        "state": row.state,
        "message": row.message,
        "details": row.details,
        "first_seen_at": row.first_seen_at,
        "last_seen_at": row.last_seen_at,
        "acknowledged_at": row.acknowledged_at,
        "acknowledged_by": (row.details or {}).get("acknowledged_by"),
        "resolved_at": row.resolved_at,
        "resolution": (row.details or {}).get("resolution"),
        # Plain words, type and attendance flag (the stored message stays above).
        **problem_words.alert_fields(row.code, row.details, severity=row.severity, message=row.message),
    }


def serialize_lease(row: TemporaryAdminLease | None, user: DeviceUser | None = None) -> dict | None:
    """A temporary admin access; with ``user``, who it was given to (no CNIC)."""
    if row is None:
        return None
    return {
        "user_id": user.user_id if user is not None else None,
        "user_display_name": user.display_name if user is not None else None,
        "lease_id": row.lease_id,
        "state": row.state,
        "requested_at": row.requested_at,
        "granted_at": row.granted_at,
        "expires_at": row.expires_at,
        "revoked_at": row.revoked_at,
        "last_error": row.last_error,
    }

# Firmware OTA routes are intentionally additive. Legacy connectors never call
# these endpoints and remain supported by the existing device protocol.
from pathlib import Path as _Path  # noqa: E402
from typing import Annotated as _Annotated, Literal as _Literal  # noqa: E402

from fastapi.responses import StreamingResponse as _StreamingResponse  # noqa: E402
from pydantic import BaseModel as _BaseModel, Field as _Field, SecretStr as _SecretStr, ConfigDict as _ConfigDict  # noqa: E402
from pydantic import field_validator as _field_validator  # noqa: E402
from sqlalchemy import select as _select  # noqa: E402

from zk_add.audit import append_audit as _append_audit  # noqa: E402
from zk_add.ota import (  # noqa: E402
    FirmwareCampaign as _FirmwareCampaign,
    FirmwareRelease as _FirmwareRelease,
    assignment_for_connector as _assignment_for_connector,
    campaign_detail as _campaign_detail,
    control_campaign as _control_firmware_campaign_state,
    campaign_page as _campaign_page,
    create_campaign as _create_firmware_campaign,
    parse_single_range as _parse_single_range,
    preview_campaign_scope as _preview_firmware_campaign_scope,
    record_progress as _record_firmware_progress,
    progress_receipt as _firmware_progress_receipt,
    release_page as _release_page,
    search_term as _search_term,
    resolve_download as _resolve_firmware_download,
    version_at_least as _firmware_version_at_least,
)
from zk_add.time_utils import utc_now as _ota_utc_now  # noqa: E402


from zk_add.hil_scope import HilTarget as _HilTarget  # noqa: E402
from zk_add.hil_runs import (  # noqa: E402
    start_run as _start_hil_run, cancel_run as _cancel_hil_run, serialize_run as _serialize_hil_run,
)
from zk_add.ota import FirmwareHilRun as _FirmwareHilRun  # noqa: E402


class _HilRunIn(_BaseModel):
    deployment_id: str = _Field(min_length=1, max_length=100)
    target: _HilTarget
    idempotency_key: str = _Field(min_length=8, max_length=120)
    profile: _Literal["FULL_REMOTE_HIL_V1", "BRIDGE_READINESS_V1"] = "FULL_REMOTE_HIL_V1"


class _HilInterruptionIn(_BaseModel):
    model_config = _ConfigDict(extra="forbid")
    password: _SecretStr
    idempotency_key: str = _Field(min_length=8, max_length=120)


class _HilCompletionIn(_BaseModel):
    model_config = _ConfigDict(extra="forbid")
    password: _SecretStr = _Field(min_length=1, max_length=512)


def _hil_interruption_socket_scope(run_id: str, control_id: str):
    from zk_add.hil_transport import pending_stream_close
    with session_scope() as db:
        return pending_stream_close(db, run_id, control_id)


async def _close_hil_interrupted_stream(run_id: str, control_id: str) -> None:
    scope = await asyncio.to_thread(_hil_interruption_socket_scope, run_id, control_id)
    if scope is not None:
        await connector_hub.interrupt_until(*scope)


@app.post("/api/v1/firmware/hil-runs/{run_id}/interrupt-add")
def interrupt_hil_add_transport(
    run_id: str, body: _HilInterruptionIn, background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    from zk_add.hil_transport import start_interruption

    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        control, created = start_interruption(db, run_id, actor=context.username,
                                              idempotency_key=body.idempotency_key)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    run = db.scalar(_select(_FirmwareHilRun).where(_FirmwareHilRun.run_id == run_id))
    if created:
        _append_audit(db, actor=context.username, action="FIRMWARE_HIL_ADD_INTERRUPT_STARTED",
            target_type="connector", target_id=run.target["connector_id"], outcome="REQUESTED",
            after={"run_id": run_id, "control_id": control["control_id"], "expires_at": control["expires_at"]})
    db.commit()
    if created:
        background_tasks.add_task(_close_hil_interrupted_stream, run_id, control["control_id"])
    return {"control": control, "created": created}


@app.post("/api/v1/firmware/hil-runs/{run_id}/reboot-esp")
def reboot_hil_esp(
    run_id: str, body: _HilInterruptionIn, background_tasks: BackgroundTasks,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    from zk_add.hil_reboot import start_reboot

    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    try:
        control, created = start_reboot(db, run_id, actor=context.username,
                                       idempotency_key=body.idempotency_key)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    run = db.scalar(_select(_FirmwareHilRun).where(_FirmwareHilRun.run_id == run_id))
    if created:
        _append_audit(db, actor=context.username, action="FIRMWARE_HIL_ESP_REBOOT_REQUESTED",
            target_type="connector", target_id=run.target["connector_id"], outcome="REQUESTED",
            after={"run_id": run_id, "command_id": control["command_id"],
                   "action_expires_at": control["action_expires_at"]})
    db.commit()
    if created:
        background_tasks.add_task(send_pending_commands, run.target["connector_id"])
    return {"control": control, "created": created}


@app.post("/api/v1/firmware/hil-runs", status_code=201)
def start_firmware_hil_run(
    body: _HilRunIn, auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    try:
        run = _start_hil_run(db, deployment_id=body.deployment_id, target=body.target,
                             actor=context.username, idempotency_key=body.idempotency_key, profile=body.profile)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    _append_audit(db, actor=context.username, action="FIRMWARE_HIL_STARTED", target_type="connector",
                  target_id=body.target.connector_id, outcome=run.status, after={"run_id": run.run_id})
    db.commit()
    return _serialize_hil_run(run)


@app.post("/api/v1/firmware/hil-runs/{run_id}/complete-bridge")
def complete_firmware_bridge_observation(
    run_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    from zk_add.bridge_observation import complete_bridge_run

    db, context = auth
    try:
        run = complete_bridge_run(db, run_id, actor=context.username)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    _append_audit(db, actor=context.username, action="FIRMWARE_BRIDGE_OBSERVATION_COMPLETED",
                  target_type="connector", target_id=run.target["connector_id"],
                  outcome=run.status, after={"run_id": run.run_id, "profile": run.baseline["profile"]})
    db.commit()
    return _serialize_hil_run(run)


@app.post("/api/v1/firmware/hil-runs/{run_id}/complete-full")
def complete_firmware_full_observation(
    run_id: str, body: _HilCompletionIn,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    from zk_add.hil_observation import complete_full_run

    db, context = auth
    require_step_up(body.password.get_secret_value(), db, context)
    # Authentication touches administrator session timestamps. Flush those
    # before the collector's clean-session guard; commit only after sealing
    # server-owned evidence and its audit in this same transaction.
    db.flush()
    try:
        run = complete_full_run(db, run_id, actor=context.username)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    _append_audit(db, actor=context.username, action="FIRMWARE_FULL_OBSERVATION_COMPLETED",
        target_type="connector", target_id=run.target["connector_id"], outcome=run.status,
        after={"run_id": run.run_id, "profile": run.baseline["profile"],
               "evidence_sha256": run.result.get("evidence_sha256")})
    db.commit()
    return _serialize_hil_run(run)


@app.get("/api/v1/firmware/hil-runs/{run_id}")
def get_firmware_hil_run(run_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin)):
    db, _ = auth
    run = db.scalar(_select(_FirmwareHilRun).where(_FirmwareHilRun.run_id == run_id))
    if run is None:
        raise HTTPException(status_code=404, detail="HIL observation not found")
    return _serialize_hil_run(run)


@app.post("/api/v1/firmware/hil-runs/{run_id}/cancel")
def cancel_firmware_hil_run(
    run_id: str, auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    try:
        run = _cancel_hil_run(db, run_id, actor=context.username)
    except ValueError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    _append_audit(db, actor=context.username, action="FIRMWARE_HIL_CANCELLED", target_type="connector",
                  target_id=run.target["connector_id"], outcome=run.status, after={"run_id": run.run_id})
    db.commit()
    return _serialize_hil_run(run)


class _FirmwareCapabilityIn(_BaseModel):
    capable: bool
    secure_boot: bool
    rollback_enabled: bool
    partition_layout: str = _Field(max_length=80)
    running_version: str = _Field(max_length=80)
    running_partition: str = _Field(max_length=40)
    image_sha256: str | None = _Field(default=None, pattern=r"^[0-9a-f]{64}$")
    signing_key_id: str | None = _Field(default=None, max_length=80)


class _FirmwareProgressIn(_BaseModel):
    state: _Literal[
        "OFFERED", "DOWNLOADING", "VERIFYING", "READY_TO_BOOT", "BOOTED_PENDING",
        "RECONCILING", "SUCCEEDED", "FAILED", "ROLLED_BACK", "CANCELLED",
        "SUPERSEDED", "RELEASE_REVOKED",
    ]
    bytes_written: int = _Field(default=0, ge=0)
    running_version: str | None = _Field(default=None, max_length=80)
    running_partition: str | None = _Field(default=None, max_length=40)
    image_sha256: str | None = _Field(default=None, pattern=r"^[0-9a-f]{64}$")
    error_code: str | None = _Field(default=None, max_length=120)
    error_message: str | None = _Field(default=None, max_length=500)


class _FirmwareCampaignIn(_BaseModel):
    release_id: str = _Field(min_length=1, max_length=100)
    zone_id: str = _Field(min_length=1, max_length=100)
    # One click: no reason, typed version or password. Accepted (and ignored)
    # so a dashboard tab opened before this change still works.
    reason: str | None = _Field(default=None, max_length=500)
    typed_confirmation: str | None = _Field(default=None, max_length=80)
    password: str | None = _Field(default=None, max_length=512)
    scope_token: str = _Field(min_length=32, max_length=4096)
    idempotency_key: str = _Field(min_length=8, max_length=120)
    # Required when the preflight reports ESP stability warnings (A3), with
    # the preflight's stability_warnings_digest: the override covers exactly
    # the warnings the owner reviewed.
    override_stability_warnings: bool = False
    stability_warnings_digest: str | None = _Field(default=None, pattern=r"^[0-9a-f]{64}$")


class _FirmwarePreflightIn(_BaseModel):
    release_id: str = _Field(min_length=1, max_length=100)
    zone_id: str = _Field(min_length=1, max_length=100)


class _FirmwareBulkCampaignIn(_BaseModel):
    model_config = _ConfigDict(extra="forbid")
    release_id: str = _Field(min_length=1, max_length=100)
    zone_ids: list[_Annotated[str, _Field(min_length=1, max_length=100)]] = _Field(min_length=1, max_length=30)
    idempotency_key: str = _Field(min_length=8, max_length=120)

    @_field_validator("zone_ids")
    @classmethod
    def _distinct_zones(cls, value: list[str]) -> list[str]:
        if len(set(value)) != len(value):
            raise ValueError("Each zone may appear once.")
        return value


class _FirmwareRetryTargetIn(_BaseModel):
    model_config = _ConfigDict(extra="forbid")
    deployment_id: str = _Field(min_length=1, max_length=100)
    # One click; accepted and ignored for an older open dashboard tab.
    reason: str | None = _Field(default=None, max_length=200)
    typed_confirmation: str | None = _Field(default=None, max_length=80)
    password: str | None = _Field(default=None, max_length=512)
    override_stability_warnings: bool = False
    stability_warnings_digest: str | None = _Field(default=None, pattern=r"^[0-9a-f]{64}$")
    # The campaign's other PENDING deployments that resuming it also offers.
    resume_pending_deployments: int = _Field(default=0, ge=0, le=10_000)


class _FirmwareControlIn(_BaseModel):
    # Release revocation keeps its audited reason and step-up password.
    # FirmwareCampaign.pause_reason is deliberately bounded to 200 characters.
    # Validate at the API boundary so an overlong audit reason is a clear 422,
    # not a database error after the operator has already stepped up.
    reason: str = _Field(min_length=10, max_length=200)
    password: str = _Field(min_length=1, max_length=512)


class _FirmwareCampaignControlIn(_BaseModel):
    # Pause, resume and cancel are one click. An optional reason (still
    # bounded by the 200-character pause_reason column) and a password from
    # an older open tab are accepted; the password is ignored.
    reason: str | None = _Field(default=None, max_length=200)
    password: str | None = _Field(default=None, max_length=512)


async def _require_ota_connector(
    request: Request,
    authorization: str | None = Header(default=None),
    connector_id: str | None = Header(default=None, alias="X-ADD-Connector-Id"),
    timestamp: str | None = Header(default=None, alias="X-ADD-Timestamp"),
    nonce: str | None = Header(default=None, alias="X-ADD-Nonce"),
    body_hash: str | None = Header(default=None, alias="X-ADD-Body-SHA256"),
    signature: str | None = Header(default=None, alias="X-ADD-Signature"),
    db: Session = Depends(get_db),
) -> tuple[Session, Connector]:
    try:
        connector = await authenticate_connector_request(
            request,
            db,
            authorization=authorization,
            connector_id=connector_id,
            timestamp=timestamp,
            nonce=nonce,
            supplied_body_hash=body_hash,
            signature=signature,
            allow_hil_clock_recovery=True,
        )
    except HTTPException as error:
        if error.status_code == 401:
            reason = {
                "Missing connector credentials.": "CREDENTIALS_MISSING",
                "Invalid connector credentials.": "CREDENTIALS_INVALID",
                "Missing signed connector headers.": "HEADERS_MISSING",
                "Invalid connector timestamp.": "TIMESTAMP_INVALID",
                "Connector body hash mismatch.": "BODY_HASH_MISMATCH",
                "Invalid connector signature.": "SIGNATURE_INVALID",
            }.get(str(error.detail), "OTHER")
            connector_fp = hashlib.sha256((connector_id or "").encode()[:120]).hexdigest()[:12]
            logger.warning("OTA_AUTH_REJECTED connector_fp=%s reason=%s", connector_fp, reason)
        raise
    await asyncio.to_thread(_guard_hil_http, db, connector)
    return db, connector


@app.post("/device/v2/firmware/capability")
async def report_firmware_capability(
    body: _FirmwareCapabilityIn,
    auth: tuple[Session, Connector] = Depends(_require_ota_connector),
):
    db, connector = auth
    eligible = bool(
        body.capable
        and body.secure_boot
        and body.rollback_enabled
        and body.partition_layout == "zone-lite-ota-v1"
        and _firmware_version_at_least(body.running_version, "2.2.0")
    )
    connector.ota_capable = eligible
    connector.ota_secure_boot = body.secure_boot
    connector.ota_rollback_enabled = body.rollback_enabled
    connector.ota_partition_layout = body.partition_layout
    connector.ota_running_partition = body.running_partition
    connector.ota_image_sha256 = body.image_sha256
    connector.ota_signing_key_id = body.signing_key_id or "fleet-key-0"
    connector.ota_state = "OTA_READY" if eligible else "OTA_BLOCKED"
    connector.firmware_version = body.running_version
    from zk_add.legacy_bld5_bridge import verify_legacy_capability

    try:
        verify_legacy_capability(db, connector=connector, capability=body.model_dump())
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    db.commit()
    return {"accepted": eligible, "ota_state": connector.ota_state}


@app.get("/device/v2/firmware/assignment")
async def firmware_assignment(
    auth: tuple[Session, Connector] = Depends(_require_ota_connector),
):
    db, connector = auth
    assignment = _assignment_for_connector(
        db,
        connector=connector,
        public_base=settings.firmware_public_base_url,
    )
    db.commit()
    if assignment is None:
        return Response(status_code=204)
    return assignment


from zk_add.zkt_factory_trial import FactoryTrialProof  # noqa: E402


@app.get("/device/v2/firmware/deployments/{deployment_id}/factory-trial")
async def factory_trial_context(deployment_id: str,
    auth: tuple[Session, Connector] = Depends(_require_ota_connector)):
    from zk_add.zkt_factory_trial import context
    db, connector = auth
    try:
        result = context(db, connector, deployment_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@app.post("/device/v2/firmware/deployments/{deployment_id}/factory-trial")
async def factory_trial_report(deployment_id: str, body: FactoryTrialProof,
    auth: tuple[Session, Connector] = Depends(_require_ota_connector)):
    from zk_add.zkt_factory_trial import accept_proof
    db, connector = auth
    try:
        result = accept_proof(db, connector, deployment_id, body.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    db.commit()
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@app.post("/device/v2/firmware/deployments/{deployment_id}/progress")
async def firmware_progress(
    deployment_id: str,
    body: _FirmwareProgressIn,
    auth: tuple[Session, Connector] = Depends(_require_ota_connector),
):
    db, connector = auth
    try:
        # Connector, then deployment, then campaign: the order of the
        # WebSocket heartbeat and of campaign control, so a report racing an
        # owner's pause or cancel (or this ESP's own heartbeat) waits instead
        # of deadlocking. Every report already took this row lock when it
        # committed its ota_state; it is only taken first now.
        db.execute(_select(Connector.id).where(Connector.id == connector.id).with_for_update(key_share=True))
        from zk_add.legacy_bld5_bridge import accept_legacy_progress

        legacy = accept_legacy_progress(
            db, connector=connector, deployment_id=deployment_id, report=body.model_dump(),
        )
        if legacy is not None:
            db.commit()
            return JSONResponse(legacy, status_code=202 if legacy.get("awaiting_signed_capability") else 200)
        deployment = None
        from zk_add.service import device_reported_return_candidate, record_device_reported_return

        if body.state == "ROLLED_BACK" and device_reported_return_candidate(
                db, connector=connector, deployment_public_id=deployment_id,
                running_version=body.running_version, error_code=body.error_code):
            # A 2.6.x return report gets the heartbeat path's evidence and
            # classification; its 7-day reset scan runs off the event loop.
            # Every other report keeps the unchanged synchronous path.
            deployment = await run_in_threadpool(
                record_device_reported_return, db, connector=connector, deployment_public_id=deployment_id,
                bytes_written=body.bytes_written, running_version=body.running_version,
                running_partition=body.running_partition, image_sha256=body.image_sha256,
                error_code=body.error_code, error_message=body.error_message,
            )
        if deployment is None:
            deployment = _record_firmware_progress(
                db,
                connector=connector,
                deployment_public_id=deployment_id,
                state=body.state,
                bytes_written=body.bytes_written,
                running_version=body.running_version,
                running_partition=body.running_partition,
                image_sha256=body.image_sha256,
                error_code=body.error_code,
                error_message=body.error_message,
            )
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error
    receipt = _firmware_progress_receipt(db, deployment, requested_state=body.state)
    db.commit()
    return receipt


def _firmware_chunks(path: _Path, start: int, end: int):
    with path.open("rb") as handle:
        handle.seek(start)
        remaining = end - start + 1
        while remaining:
            chunk = handle.read(min(64 * 1024, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk


@app.head("/device/v2/firmware/download/{token}")
@app.get("/device/v2/firmware/download/{token}")
def download_firmware(token: str, request: Request, db: Session = Depends(get_db)):
    try:
        release, image = _resolve_firmware_download(db, token)
        requested = _parse_single_range(request.headers.get("range"), release.image_size)
    except ValueError as error:
        raise HTTPException(status_code=416 if "range" in str(error).lower() else 404, detail=str(error)) from error
    db.commit()
    start, end = requested or (0, release.image_size - 1)
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-transform, immutable",
        "ETag": f'"{release.image_sha256}"',
        "Content-Length": str(end - start + 1),
        "Content-Disposition": f'attachment; filename="zone-lite-{release.version}.bin"',
    }
    status_code = 206 if requested else 200
    if requested:
        headers["Content-Range"] = f"bytes {start}-{end}/{release.image_size}"
    if request.method == "HEAD":
        return Response(status_code=status_code, headers=headers, media_type="application/octet-stream")
    return _StreamingResponse(
        _firmware_chunks(image, start, end), status_code=status_code,
        headers=headers, media_type="application/octet-stream"
    )


@app.get("/api/v1/firmware/releases")
def list_firmware_releases(
    q: str | None = Query(default=None, max_length=120),
    state: str | None = Query(default=None, max_length=30),
    cursor: int | None = Query(default=None, ge=1),
    limit: int | None = Query(default=None, ge=1, le=200),
    # "current" hides superseded releases from the view; it never changes a
    # release's state. "all" stays the default for existing scripts.
    scope: _Literal["current", "all"] = "all",
    family: _Literal["zkt", "hikvision"] | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _ = auth
    result = _release_page(
        db, query=q, state=state, cursor=cursor, limit=limit, scope=scope,
        release_ids=firmware_list.release_ids_for_family(db, family) if family else None,
    )
    return {
        **result,
        "enabled": settings.firmware_ota_enabled,
        "hil_enabled": settings.firmware_hil_enabled,
    }


@app.get("/api/v1/firmware/campaigns")
def list_firmware_campaigns(
    view: _Literal["full", "summary"] = "full",
    q: str | None = Query(default=None, max_length=120),
    status: str | None = Query(default=None, max_length=30),
    zone_id: str | None = Query(default=None, max_length=100),
    release_id: str | None = Query(default=None, max_length=100),
    cursor: int | None = Query(default=None, ge=1),
    limit: int | None = Query(default=None, ge=1, le=200),
    include_archived: bool = False,
    division: str | None = None,
    attention: bool = False,
    waiting: bool = False,
    created_from: str | None = None,
    created_to: str | None = None,
    sort: _Literal["newest", "attention"] = "newest",
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _ = auth
    try:
        chosen_division = connector_naming.parse_division(division)
        created = firmware_list.created_window(
            parse_datetime(created_from) if created_from else None,
            parse_datetime(created_to) if created_to else None,
        )
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    scope_clauses = []
    if chosen_division is not None:
        scope_clauses.append(_FirmwareCampaign.zone_id.in_(
            connector_naming.zone_ids_for_division(db, chosen_division)
        ))
    extra_clauses = [*created]
    if attention:
        extra_clauses.append(firmware_list.attention_condition())
    if waiting:
        extra_clauses.append(firmware_list.waiting_condition())
    result = _campaign_page(
        db,
        query=q,
        status=status,
        zone_id=zone_id,
        release_id=release_id,
        cursor=cursor,
        limit=limit,
        include_deployments=view == "full",
        include_archived=include_archived,
        scope_clauses=tuple(scope_clauses),
        extra_clauses=tuple(extra_clauses),
        extra_search=(firmware_list.zone_name_search,),
        # With sort=attention the cursor is a row offset (next_cursor gives it).
        order_by=firmware_list.attention_order() if sort == "attention" else None,
    )
    result["rows"] = firmware_list.decorate_rows(db, result["rows"])
    return {
        **result,
        "enabled": settings.firmware_ota_enabled,
        "hil_enabled": settings.firmware_hil_enabled,
    }


@app.get("/api/v1/firmware/campaigns/{campaign_id}")
def get_firmware_campaign(
    campaign_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _ = auth
    row = _campaign_detail(db, campaign_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Firmware campaign not found.")
    return row


@app.post("/api/v1/firmware/campaigns/preflight")
def preflight_firmware_campaign(
    body: _FirmwarePreflightIn,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    db, _context = auth
    try:
        return _preview_firmware_campaign_scope(
            db,
            release_public_id=body.release_id,
            zone_id=body.zone_id,
        )
    except (ValueError, RuntimeError) as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


@app.post("/api/v1/firmware/campaigns", status_code=201)
async def start_firmware_campaign(
    body: _FirmwareCampaignIn,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    if not (settings.firmware_ota_enabled or settings.firmware_hil_enabled):
        raise HTTPException(status_code=409, detail="Firmware OTA remains disabled until pilot acceptance.")

    def persist():
        # One click (session + CSRF): no step-up or typed version. The scope
        # locks and the 7-day stability scans stay off the event loop that
        # serves the device WebSockets.
        db, context = auth
        try:
            campaign = _create_firmware_campaign(
                db, release_public_id=body.release_id, zone_id=body.zone_id, reason=body.reason,
                actor=context.username,
                scope_token=body.scope_token, idempotency_key=body.idempotency_key,
                override_stability_warnings=body.override_stability_warnings,
                stability_warnings_digest=body.stability_warnings_digest,
            )
        except (ValueError, RuntimeError) as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        from zk_add.zkt_hil_schedule import campaign_audit_scope
        _append_audit(db, actor=context.username, action="FIRMWARE_CAMPAIGN_CREATED", target_type="zone",
                      target_id=body.zone_id, outcome="ACTIVE", after={"campaign_id": campaign.campaign_id,
                          "release_id": body.release_id, **campaign_audit_scope(db, campaign),
                          **({"override_stability_warnings": True,
                              "stability_warnings_digest": body.stability_warnings_digest}
                             if body.override_stability_warnings else {})})
        db.commit()
        return {"campaign_id": campaign.campaign_id, "status": campaign.status,
                "eligible": campaign.eligible_count, "legacy_skipped": campaign.legacy_skipped_count}

    result = await run_in_threadpool(persist)
    await browser_events.publish(
        "firmware",
        {"campaign_id": result["campaign_id"], "status": result["status"], "zone_id": body.zone_id},
    )
    return result


def _firmware_ota_open() -> None:
    if not (settings.firmware_ota_enabled or settings.firmware_hil_enabled):
        raise HTTPException(status_code=409, detail="Firmware OTA remains disabled until pilot acceptance.")


@app.post("/api/v1/firmware/campaigns/bulk")
async def start_firmware_campaigns_for_zones(
    body: _FirmwareBulkCampaignIn,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click: one campaign per zone (each in its own savepoint) from a fresh scope preview.

    Each zone reports CREATED, BUSY (a campaign with a queued or updating
    device already runs there) or BLOCKED (the server's reason). Every OTA
    guard is unchanged: a created campaign whose device is offline simply
    waits.
    """
    from zk_add.firmware_campaigns import create_for_zones

    _firmware_ota_open()

    def persist():
        db, context = auth
        try:
            result = create_for_zones(db, release_public_id=body.release_id, zone_ids=body.zone_ids,
                                      actor=context.username, idempotency_key=body.idempotency_key)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        db.commit()
        return result

    result = await run_in_threadpool(persist)
    for row in result["results"]:
        if row["outcome"] == "CREATED":
            await browser_events.publish(
                "firmware", {"campaign_id": row["campaign_id"], "status": row["status"], "zone_id": row["zone_id"]})
        for closed in row["closed"]:
            await browser_events.publish("firmware", closed)
    return result


@app.post("/api/v1/firmware/campaigns/archive-cancelled")
async def archive_closed_firmware_campaigns(
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click: hide every cancelled or completed campaign; their evidence is unchanged."""
    from zk_add.firmware_campaigns import archive_closed

    def persist():
        db, context = auth
        archived = archive_closed(db, actor=context.username)
        if archived:
            _append_audit(db, actor=context.username, action="FIRMWARE_CAMPAIGNS_ARCHIVED",
                          target_type="firmware_campaigns", target_id=None, outcome="ARCHIVED",
                          after={"archived": len(archived), "campaign_ids": archived[:500]})
        db.commit()
        return len(archived)

    archived = await run_in_threadpool(persist)
    if archived:
        await browser_events.publish("firmware", {"archived": archived})
    return {"archived": archived}


@app.post("/api/v1/firmware/campaigns/clear-history")
async def clear_firmware_campaign_history(
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click: finish, cancel, then delete or archive old firmware attempts.

    A campaign with a device mid-install in the last 6 hours keeps running
    (reported in kept_running). Only campaigns that never offered anything
    and are evidence for no other check are deleted; the rest are archived.
    """
    from zk_add.firmware_campaigns import clear_history

    def persist():
        db, context = auth
        try:
            result = clear_history(db, actor=context.username)
            db.commit()
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        except OperationalError as error:
            if not database_busy(error):
                raise
            raise HTTPException(status_code=503, detail={
                "code": "ADD_BUSY", "message": "ADD's database is busy. Press Clear firmware history again.",
            }) from error
        return result

    result = await run_in_threadpool(persist)
    await browser_events.publish("firmware", {"history_cleared": True})
    return result


@app.get("/api/v1/firmware/campaigns/{campaign_id}/retry-target")
def preview_firmware_campaign_retry_target(
    campaign_id: str,
    deployment_id: str = Query(min_length=1, max_length=100),
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """What the owner reviews before "Retry same target": refusal, stability warnings, ESP state.

    Read-only; the 7-day stability scan runs only here and in the retry itself.
    """
    from zk_add.ota_interruption import retry_preflight

    db, _context = auth
    try:
        return retry_preflight(db, campaign_public_id=campaign_id, deployment_public_id=deployment_id)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error)) from error


# Registered before the generic {action} route, which would otherwise match.
@app.post("/api/v1/firmware/campaigns/{campaign_id}/retry-target")
async def retry_firmware_campaign_target(
    campaign_id: str,
    body: _FirmwareRetryTargetIn,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """Owner-only: one new attempt for a target boot ADD classified as interrupted."""
    from zk_add.ota_interruption import retry_interrupted_target

    if not (settings.firmware_ota_enabled or settings.firmware_hil_enabled):
        raise HTTPException(status_code=409, detail="Firmware OTA remains disabled until pilot acceptance.")

    def persist():
        # One click (session + CSRF). Row locks and the 7-day stability scan
        # stay off the event loop.
        db, context = auth
        try:
            result = retry_interrupted_target(
                db, campaign_public_id=campaign_id, deployment_public_id=body.deployment_id,
                actor=context.username, reason=body.reason,
                override_stability_warnings=body.override_stability_warnings,
                stability_warnings_digest=body.stability_warnings_digest,
                resume_pending_deployments=body.resume_pending_deployments,
            )
        except LookupError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        _append_audit(db, actor=context.username, action="FIRMWARE_CAMPAIGN_RETRY_TARGET",
                      target_type="firmware_campaign", target_id=campaign_id, outcome=result["status"],
                      after={"reason": body.reason or "One-click retry", "deployment_id": result["deployment_id"],
                             "retry_of": result["retry_of"], "connector_id": result["connector_id"],
                             "stability_warnings_overridden": result["stability_warnings_overridden"],
                             "resumed_pending_deployments": result["resumed_pending_deployments"]})
        db.commit()
        return result

    result = await run_in_threadpool(persist)
    await browser_events.publish("firmware", {"campaign_id": campaign_id, "status": result["status"]})
    return result


# Registered before the generic {action} route, which would otherwise match.
@app.post("/api/v1/firmware/campaigns/{campaign_id}/archive")
async def archive_firmware_campaign(
    campaign_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    """One click: hide a cancelled or completed campaign. Idempotent; evidence is unchanged."""
    from zk_add.firmware_campaigns import archive_campaign

    def persist():
        db, context = auth
        try:
            campaign, changed = archive_campaign(db, campaign_public_id=campaign_id, actor=context.username)
        except LookupError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        if changed:
            _append_audit(db, actor=context.username, action="FIRMWARE_CAMPAIGN_ARCHIVED",
                          target_type="firmware_campaign", target_id=campaign_id, outcome=campaign.status,
                          after={"zone_id": campaign.zone_id,
                                 "archived_at": ensure_utc(campaign.archived_at).isoformat()})
        result = {"campaign_id": campaign_id, "status": campaign.status,
                  "archived_at": ensure_utc(campaign.archived_at), "archived_by": campaign.archived_by}
        db.commit()
        return result, changed

    result, changed = await run_in_threadpool(persist)
    if changed:
        await browser_events.publish("firmware", {"campaign_id": campaign_id, "archived": True})
    return result


@app.post("/api/v1/firmware/campaigns/{campaign_id}/{action}")
async def control_firmware_campaign(
    campaign_id: str,
    action: _Literal["pause", "resume", "cancel"],
    body: _FirmwareCampaignControlIn | None = None,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    def persist():
        # One click (session + CSRF). The control takes row locks; keep it
        # off the event loop. Pause only from ACTIVE, resume only from
        # PAUSED, cancel only from ACTIVE or PAUSED: anything else is a 409.
        db, context = auth
        reason = getattr(body, "reason", None)
        try:
            campaign, failed = _control_firmware_campaign_state(
                db, campaign_public_id=campaign_id, action=action, reason=reason)
        except LookupError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        _append_audit(db, actor=context.username, action=f"FIRMWARE_CAMPAIGN_{action.upper()}",
                      target_type="firmware_campaign", target_id=campaign_id,
                      outcome=campaign.status, after={"reason": campaign.pause_reason or reason or "One click",
                                                      **({"held_downloads_failed": failed} if failed else {})})
        try:
            db.commit()
        except IntegrityError as error:
            # A resume raced another campaign into this zone (its partial unique index).
            db.rollback()
            raise HTTPException(status_code=409, detail="This zone already has another active or paused "
                                                        "firmware campaign.") from error
        return campaign.status

    status = await run_in_threadpool(persist)
    await browser_events.publish(
        "firmware", {"campaign_id": campaign_id, "status": status}
    )
    return {"campaign_id": campaign_id, "status": status}


@app.post("/api/v1/firmware/releases/{release_id}/revoke")
async def revoke_firmware_release(
    release_id: str,
    body: _FirmwareControlIn,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    def persist():
        # Failing a held download takes row locks; keep them off the event loop.
        db, context = auth
        require_step_up(body.password, db, context)
        release = db.scalar(_select(_FirmwareRelease).where(_FirmwareRelease.release_id == release_id))
        if release is None:
            raise HTTPException(status_code=404, detail="Firmware release not found.")
        release.state = "REVOKED"
        release.revoked_at = _ota_utc_now()
        release.revoked_by = context.username
        from zk_add.ota_interruption import fail_held_downloads

        for campaign in db.scalars(_select(_FirmwareCampaign).where(
            _FirmwareCampaign.release_id == release.id,
            _FirmwareCampaign.status.in_(["ACTIVE", "PAUSED"]))).all():
            # A 2.6.x download held for a re-offer fails closed: nothing re-offers it.
            fail_held_downloads(db, campaign.id, reason=f"the release was revoked ({body.reason})")
            campaign.status = "PAUSED"
            # The complete operator reason remains in the audit event below.
            # Reserve the prefix within the column's 200-character bound too.
            campaign.pause_reason = f"Release revoked: {body.reason}"[:200]
        _append_audit(db, actor=context.username, action="FIRMWARE_RELEASE_REVOKED",
                      target_type="firmware_release", target_id=release_id,
                      outcome="REVOKED", after={"reason": body.reason})
        db.commit()
        return release.state

    state = await run_in_threadpool(persist)
    await browser_events.publish(
        "firmware", {"release_id": release_id, "state": state}
    )
    return {"release_id": release_id, "state": state}


# ------------------------------------------------------------------ Remove from ADD
# zk_add/device_removal.py: a soft removal that frees the terminal and the MAC,
# and Restore. No password (owner, Oct 2026): the typed device name and a reason
# guard removal; restore is one click. Nothing blocks a removal; what it stops
# is listed by the preview.


def _removal_http_error(error: device_removal.RemovalError) -> HTTPException:
    return HTTPException(status_code=error.status_code,
                         detail={"code": error.code, "message": error.message})


async def _after_removal_change(result: dict, *, removed: bool) -> None:
    """Work after commit: drop the board's socket, tell browsers, refresh cached totals."""
    connector_id = result["connector_id"]
    if removed:
        await device_removal.close_live_session(connector_id)
    dashboard_cache.invalidate(PEOPLE_SUMMARY_KEY)
    await browser_events.publish("device", {
        "connector_id": connector_id, "removed": removed, "restored": not removed,
    })
    others = [row for row in [result.get("promoted"), *(result.get("cleared_quarantine") or [])] if row]
    for row in others:
        if row["connector_id"] != connector_id:
            await browser_events.publish("device", {"connector_id": row["connector_id"]})


@app.get("/api/v1/devices/{connector_id}/removal-preview")
def device_removal_preview(
    connector_id: str,
    auth: tuple[Session, AdminContext] = Depends(require_admin),
):
    """What removing (or restoring) this board stops and changes. Read-only."""
    db, _context = auth
    return device_removal.preview(db, connector_or_404(db, connector_id))


@app.post("/api/v1/devices/{connector_id}/remove")
async def remove_device_from_add(
    request: Request,
    connector_id: str,
    body: device_removal.DeviceRemoveRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    ip_address = client_ip(request)

    def persist() -> dict:
        # Off the event loop: the row locks may wait up to the lock timeout.
        connector = connector_or_404(db, connector_id)
        result = device_removal.remove(
            db, connector, typed_confirmation=body.typed_confirmation, reason=body.reason,
            actor=context.username, idempotency_key=body.idempotency_key, ip_address=ip_address,
        )
        if not result.get("replayed"):
            invalidate_dashboard_metrics_after_commit(db)
            db.commit()
        return result

    try:
        result = await run_in_threadpool(persist)
    except device_removal.RemovalError as error:
        db.rollback()
        raise _removal_http_error(error) from error
    if not result.get("replayed"):
        await _after_removal_change(result, removed=True)
    return result


@app.post("/api/v1/devices/{connector_id}/restore")
async def restore_device_to_add(
    request: Request,
    connector_id: str,
    body: device_removal.DeviceRestoreRequest,
    auth: tuple[Session, AdminContext] = Depends(require_admin_mutation),
):
    db, context = auth
    ip_address = client_ip(request)

    def persist() -> dict:
        connector = connector_or_404(db, connector_id)
        result = device_removal.restore(
            db, connector, reason=body.reason, actor=context.username,
            idempotency_key=body.idempotency_key, ip_address=ip_address,
        )
        if not result.get("replayed"):
            invalidate_dashboard_metrics_after_commit(db)
            db.commit()
        return result

    try:
        result = await run_in_threadpool(persist)
    except device_removal.RemovalError as error:
        db.rollback()
        raise _removal_http_error(error) from error
    if not result.get("replayed"):
        await _after_removal_change(result, removed=False)
    return result


@app.get("/api/v1/removed-devices")
def list_removed_devices(auth: tuple[Session, AdminContext] = Depends(require_admin)):
    """Fleet > Removed: who removed each board, when and why (newest first)."""
    db, _context = auth
    return {"rows": device_removal.removed_devices(db)}


# Physical provisioning is isolated in an additive router so the existing
# device, attendance and OTA paths remain unchanged when the feature is dark.
from zk_add.provisioning_api import router as provisioning_router  # noqa: E402
from zk_add.attendance_repair_api import router as attendance_repair_router  # noqa: E402
# The State Life Device Installer API (docs/esp-installer-server.md) is another
# additive router. Its error shape applies only under /api/v1/installer/.
from zk_add.installer_api import install_error_handlers, is_installer_path  # noqa: E402
from zk_add.installer_api import router as installer_router  # noqa: E402

app.router.routes.extend(provisioning_router.routes)
app.router.routes.extend(attendance_repair_router.routes)
app.router.routes.extend(installer_router.routes)
install_error_handlers(app)

# CNIC change (docs/cnic-change.md) is one more additive router. It is built
# with this module's session, CSRF and device look-up, so its routes sign in
# exactly like the routes above (and a test that replaces get_db replaces it
# for them too).
from zk_add import cnic_change_api  # noqa: E402

app.router.routes.extend(
    cnic_change_api.build_router(
        require_admin=require_admin,
        require_admin_mutation=require_admin_mutation,
        connector_or_404=connector_or_404,
        client_ip=client_ip,
        dependency_overrides_provider=app,
    ).routes
)
