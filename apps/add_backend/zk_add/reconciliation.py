from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
from datetime import timedelta
import hashlib
import hmac
import json
import re
import time
from uuid import uuid4

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session, aliased

from zk_add import source_newest_slot as newest_slot
from zk_add.audit import append_audit
from zk_add.crypto import encrypt_text
from zk_add.models import (
    AttendanceEvent,
    AttendanceSourceCorrection,
    Connector,
    DeviceCommand,
    OrdsOutbox,
    ReconciliationChunk,
    ReconciliationCoverage,
    ReconciliationDivergence,
    ReconciliationEvent,
    ReconciliationJob,
    SourceTailChunk,
    TemporaryAdminLease,
    TerminalRecordManifest,
    TerminalRecordReview,
    TerminalSourceEpoch,
    ZKTDevice,
)
from zk_add.ords_states import (
    ORDS_IDENTITY_HELD_STATUSES,
    classify_ords_assurance_status,
    normalize_ords_status,
)
from zk_add.redundancy import ROLE_BACKUP, in_service, partners_exempt
from zk_add.rejection import EvidenceRejected
from zk_add.schemas import (
    ReconciliationAssignmentReleaseRequest,
    ReconciliationAnchorRequest,
    ReconciliationChunkRequest,
    ReconciliationManifestRequest,
    ReconciliationRetryExpectedState,
    SourceProbeResultRequest,
    SourceTailChunkRequest,
)
from zk_add.settings import settings
from zk_add.storage_contract import FLEET_PLATFORM_VERSIONS
from zk_add.time_utils import ensure_utc, utc_now
from zk_add.zkt_decode import SOURCE_SIZES, TEXT_SOURCE_SIZES


TERMINAL_JOB_STATES = {"COMPLETED", "CANCELLED", "FAILED", "INVALIDATED"}
PAUSED_JOB_STATES = {"PAUSED", "PAUSE_REQUESTED", "CANCEL_REQUESTED"}
ACTIVE_COMMAND_STATES = {
    "QUEUED",
    "WAITING_FOR_DEVICE",
    "WAITING_FOR_ZKT",
    "RETRYING",
    "DISPATCHED",
    "ACKNOWLEDGED",
    "RUNNING",
    "CANCEL_REQUESTED",
}
ACTIVE_LEASE_STATES = {"REQUESTED", "GRANTING", "ACTIVE", "REVOKING", "OVERDUE"}
RECONCILIATION_CAPABILITY = "history_stream_v1"
RECONCILIATION_V2_CAPABILITY = "history_stream_v2"
RANGE_RESUME_CAPABILITY = "history_range_resume_verified"
SOURCE_PROBE_CAPABILITY = "source_divergence_probe_v1"
SOURCE_EXCEPTION_DISPOSITIONS = {"INVALID_TIME", "MALFORMED", "IDENTITY_UNRESOLVED"}
SOURCE_EXCEPTION_REVIEW_HOLD = "SOURCE_QUARANTINE_REQUIRES_REVIEW"
SOURCE_IDENTITY_HOLD = "SOURCE_IDENTITY_EVIDENCE_REQUIRED"
SOURCE_INTERPRETATION_HOLD = "SOURCE_INTERPRETATION_REQUIRED"
SOURCE_EXCEPTION_SCOPE_MISMATCH = "SOURCE_EXCEPTION_SCOPE_MISMATCH"
SOURCE_IDENTITY_GUARD_VERSION = "zkt-source-identity-guard-1"
SOURCE_MISSING_REFERENCE = "HISTORICAL_IDENTITY_EVIDENCE_REQUIRED"
SOURCE_GENERATION_LINEAGE_DIVERGED = "SOURCE_GENERATION_LINEAGE_DIVERGED"
SOURCE_GENERATION_KEY_DIVERGED = "SOURCE_GENERATION_KEY_DIVERGED"
SOURCE_GENERATION_JOB_EVIDENCE_INVALID = "SOURCE_GENERATION_JOB_EVIDENCE_INVALID"
SOURCE_GENERATION_STALE = "SOURCE_GENERATION_STALE"
SOURCE_TAIL_STALE_GENERATION = "SOURCE_TAIL_STALE_GENERATION"
SOURCE_TAIL_LINEAGE_DIVERGED = "SOURCE_TAIL_LINEAGE_DIVERGED"
GENERATION_SUPERSEDED_REASON = "SUPERSEDED_BY_NEW_GENERATION_CERTIFICATE"
GENERATION_LINEAGE_ALERT = "ADD_SOURCE_GENERATION_LINEAGE_DIVERGED"
COVERAGE_UNVERIFIED_ALERT = "ADD_SOURCE_COVERAGE_UNVERIFIED"
STALE_TAIL_ALERT = "ADD_SOURCE_TAIL_STALE_GENERATION"
# Sealing derives these holds from committed evidence alone. The device sends
# the same manifest again on a plain retry, so the same evidence gives the
# same hold; a retry helps only after that evidence changed.
COVERAGE_FINALISATION_HOLDS = frozenset({
    "SOURCE_COVERAGE_RETENTION_BINDING_MISMATCH",
    "SOURCE_COVERAGE_RETENTION_COUNT_REGRESSION",
    "SOURCE_COVERAGE_RETAINED_CERTIFICATE_INVALID",
    "SOURCE_COVERAGE_PROOF_LIMIT",
    "SOURCE_COVERAGE_CHAIN_GAP",
    "SOURCE_COVERAGE_CHAIN_DIVERGED",
    "SOURCE_COVERAGE_CHAIN_ENDPOINT_DIVERGED",
    "SOURCE_COVERAGE_CANONICAL_GAP",
    "SOURCE_COVERAGE_CANONICAL_EVIDENCE_MISSING",
    SOURCE_GENERATION_LINEAGE_DIVERGED,
    SOURCE_GENERATION_KEY_DIVERGED,
    SOURCE_GENERATION_JOB_EVIDENCE_INVALID,
    SOURCE_GENERATION_STALE,
})
# Holds that say nothing against the active coverage: ADD verified it, or the
# failure is the job's own. Only these may tell the operator to cancel freely.
COVERAGE_KEPT_HOLDS = frozenset({
    "SOURCE_COVERAGE_RETENTION_BINDING_MISMATCH",
    "SOURCE_COVERAGE_PROOF_LIMIT",
    SOURCE_GENERATION_JOB_EVIDENCE_INVALID,
    SOURCE_GENERATION_STALE,
})
# The terminal's history as read now disagrees with the older generation's ledger.
GENERATION_LINEAGE_HOLDS = frozenset({SOURCE_GENERATION_LINEAGE_DIVERGED, SOURCE_GENERATION_KEY_DIVERGED})


def _release_assignment(job: ReconciliationJob) -> None:
    job.active_assignment_id = None
    job.credit_start_ordinal = None
    job.credit_end_ordinal = None
    job.credit_committed_through = job.committed_next_ordinal
    job.assignment_granted_at = None
    job.assignment_expires_at = None
    job.assignment_accepted_at = None
    job.assignment_heartbeat_at = None


def _version_tuple(value: str | None) -> tuple[int, int, int]:
    match = re.fullmatch(
        r"(?:zone-lite-)?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?",
        value or "",
    )
    return tuple(int(item) for item in match.groups()) if match else (0, 0, 0)


def source_epoch_uuid(
    session: Session, row: ReconciliationJob | ReconciliationCoverage,
) -> str | None:
    epoch = session.get(TerminalSourceEpoch, row.source_epoch_id) if row.source_epoch_id else None
    if epoch is None or (
        epoch.zkt_device_id != row.zkt_device_id
        or epoch.terminal_generation != row.terminal_generation
        or epoch.state not in {"ACTIVE", "CANDIDATE"}
    ):
        return None
    return epoch.epoch_id


def _require_source_epoch(
    session: Session, connector: Connector,
    row: ReconciliationJob | ReconciliationCoverage, supplied: str | None,
) -> None:
    version = _version_tuple(connector.firmware_version)
    # The 2.7 platform images keep 2.6.15's legacy authority: like 2.6.15 they
    # echo an epoch only when ADD supplied one, and a supplied one is checked.
    legacy_platform = ".".join(map(str, version)) in FLEET_PLATFORM_VERSIONS
    required = connector.firmware_family == "zkt" and (
        connector.zkt_custody_enabled or version == (2, 6, 16) or (version >= (2, 7, 0) and not legacy_platform)
    )
    if supplied is None and not required:
        return
    expected = source_epoch_uuid(session, row)
    if supplied is None or expected is None or not hmac.compare_digest(supplied, expected):
        # Reject stale transport before either duplicate ACK or safety-hold
        # mutation: an old epoch must not invalidate valid replacement coverage.
        raise EvidenceRejected(
            "SOURCE_EPOCH_MISMATCH", "Source epoch is missing, stale, or belongs to another terminal."
        )


def _request_mode(scope: str) -> str:
    return scope if scope in {"ACTIVE_USERS", "RECENT_TAIL"} else "FULL_HISTORY_BASELINE"


def _request_digest(*, connector: Connector, scope: str = "ALL_RECORDS",
                    reason: str | None = None, confirmation: str | None = None) -> str:
    """A start is one click: the digest binds only the connector and scope.

    Reason and typed confirmation are accepted from older callers and ignored,
    so a replay with the same idempotency key always returns the same job."""
    material = json.dumps(
        {"connector_id": connector.connector_id, "mode": _request_mode(scope)},
        separators=(",", ":"),
        sort_keys=True,
    )
    return hashlib.sha256(material.encode()).hexdigest()


def _active_or_new_source_epoch(
    session: Session, *, zkt_device_id: int, terminal_generation: int
) -> TerminalSourceEpoch:
    epoch = session.scalar(
        select(TerminalSourceEpoch)
        .where(
            TerminalSourceEpoch.zkt_device_id == zkt_device_id,
            TerminalSourceEpoch.terminal_generation == terminal_generation,
            TerminalSourceEpoch.state.in_(["ACTIVE", "CANDIDATE"]),
        )
        .order_by(TerminalSourceEpoch.sequence.desc())
    )
    if epoch is not None:
        return epoch
    latest = session.scalar(
        select(func.max(TerminalSourceEpoch.sequence)).where(
            TerminalSourceEpoch.zkt_device_id == zkt_device_id,
            TerminalSourceEpoch.terminal_generation == terminal_generation,
        )
    ) or 0
    now = utc_now()
    epoch = TerminalSourceEpoch(
        zkt_device_id=zkt_device_id,
        terminal_generation=terminal_generation,
        sequence=latest + 1,
        state="ACTIVE",
        activated_at=now,
        created_at=now,
        updated_at=now,
    )
    session.add(epoch)
    session.flush()
    return epoch


def _generation_preflight(connector: Connector, coverage: ReconciliationCoverage | None) -> dict:
    """How a new job's generation relates to the certified coverage it would meet."""
    connector_generation = max(1, connector.onboarding_generation or 0)
    coverage_generation = coverage.terminal_generation if coverage is not None else None
    if coverage_generation is None:
        state, message = "NO_ACTIVE_COVERAGE", "No certified source coverage exists; a new job certifies its own."
    elif coverage_generation == connector_generation:
        state, message = "MATCHED", "The certified coverage belongs to the connector's current generation."
    elif coverage_generation < connector_generation:
        state = "PREVIOUS_GENERATION"
        message = (
            f"The certified coverage is generation {coverage_generation}; this connector re-onboarded as "
            f"generation {connector_generation}. A new job replaces that coverage only after ADD proves its "
            "scan holds the same raw terminal history (ordinal, raw digest and record size). Otherwise it "
            "holds for review and the existing coverage, tail and evidence stay unchanged."
        )
    else:
        state = "NEWER_THAN_CONNECTOR"
        message = (
            f"The certified coverage is generation {coverage_generation}, newer than the connector's "
            f"generation {connector_generation}. ADD never replaces newer coverage with an older generation."
        )
    return {"connector_generation": connector_generation, "coverage_generation": coverage_generation,
            "next_job_generation": connector_generation, "state": state, "message": message}


BACKUP_READ_ONLY = "BACKUP_READ_ONLY"
BACKUP_READ_ONLY_MESSAGE = (
    "This is a backup ESP that reads the main device's terminal. Run this on the main device."
)


class ReconciliationBlocked(ValueError):
    """A start refused by a hard blocker that has a stable code the caller can show.

    It is still a ValueError with the plain message as its text, so every
    existing caller (bulk start, repair) keeps working unchanged; the single
    start route also returns the code (for example BACKUP_READ_ONLY).
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def redundancy_blockers(connector: Connector) -> list[dict[str, str]]:
    """Hard blockers for terminal reads and repairs started on a removed board or a backup.

    A backup reads the same terminal as its main device, so reconciling or
    repairing through it would run the same work twice against one terminal
    and race the main device's own reads. The main device covers the place.
    """
    blockers = []
    if getattr(connector, "removed_at", None) is not None:
        blockers.append({"code": "CONNECTOR_REMOVED", "message": "This device was removed from ADD."})
    if getattr(connector, "redundancy_role", None) == ROLE_BACKUP:
        blockers.append({"code": BACKUP_READ_ONLY, "message": BACKUP_READ_ONLY_MESSAGE})
    return blockers


def _active_job_blocker(session: Session, connector: Connector) -> dict[str, str] | None:
    """The open job that refuses a new one; the start refuses with the same words."""
    active_job = session.scalar(
        select(ReconciliationJob).where(
            ReconciliationJob.connector_id == connector.id,
            ReconciliationJob.status.not_in(TERMINAL_JOB_STATES),
        ).order_by(ReconciliationJob.id.desc()).limit(1)
    )
    if active_job is None:
        return None
    held = active_job.status == "NEEDS_ATTENTION"
    return {
        "code": "RECONCILIATION_HELD" if held else "RECONCILIATION_ACTIVE",
        "message": f"Device already has active reconciliation {active_job.job_id}."
        + (f" It is held for review ({active_job.error_code or active_job.wait_reason});"
           " retry or cancel it before starting another." if held else ""),
        "job_id": active_job.job_id,
    }


def preflight_reconciliation(
    session: Session, connector: Connector, *, include_active_job: bool = True, scope: str | None = None,
) -> dict:
    """Readiness for a new job. The scheduler passes include_active_job=False
    for the job it is running, which must not block itself."""
    active_job = _active_job_blocker(session, connector) if include_active_job else None
    if connector.firmware_family == "hikvision":
        from zk_add.hikvision_reconciliation import preflight
        result = preflight(session, connector, scope)
        if active_job:
            result["hard_blockers"].append(active_job)
            result.update(eligible=False, ready_now=False)
        return result
    hard: list[dict[str, str]] = redundancy_blockers(connector)
    waitable: list[dict[str, str]] = []
    zkt = connector.zkt_device
    if not settings.reconciliation_enabled:
        hard.append(
            {
                "code": "FEATURE_DISABLED",
                "message": "ADD-owned reconciliation has not been enabled for production.",
            }
        )
    if not connector.active:
        hard.append({"code": "CONNECTOR_INACTIVE", "message": "Connector is inactive."})
    if connector.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL":
        hard.append(
            {
                "code": "DUPLICATE_SERIAL_QUARANTINE",
                "message": "Duplicate terminal serial quarantine must be resolved first.",
            }
        )
    if zkt is None:
        hard.append({"code": "NO_ZKT", "message": "No ZKT terminal is assigned."})
    else:
        capabilities = zkt.capability_profile or {}
        if _version_tuple(connector.firmware_version) < (2, 3, 0):
            hard.append(
                {
                    "code": "FIRMWARE_UNSUPPORTED",
                    "message": "Zone Lite 2.3.0 or newer is required.",
                }
            )
        if not bool(capabilities.get(RECONCILIATION_CAPABILITY)):
            hard.append(
                {
                    "code": "HISTORY_STREAM_UNCERTIFIED",
                    "message": "The connector has not attested bounded history streaming.",
                }
            )
        if not bool(capabilities.get(RANGE_RESUME_CAPABILITY)):
            hard.append(
                {
                    "code": "RANGE_RESUME_UNCERTIFIED",
                    "message": "This terminal model has not passed nonzero-offset resume certification.",
                }
            )
        if not zkt.serial:
            hard.append({"code": "SERIAL_UNKNOWN", "message": "Terminal serial is unknown."})
        if not zkt.identity_snapshot_stable or not zkt.snapshot_complete:
            waitable.append(
                {
                    "code": "IDENTITY_SNAPSHOT_UNSTABLE",
                    "message": "Waiting for a complete stable terminal user snapshot.",
                }
            )
        if not zkt.online or zkt.connection_state not in {"ONLINE", "STABLE"}:
            waitable.append(
                {"code": "WAITING_FOR_ZKT", "message": "The ZKT terminal is not stable online."}
            )
    if not connector.connected:
        waitable.append(
            {"code": "WAITING_FOR_DEVICE", "message": "The ESP connector is offline."}
        )
    active_command = session.scalar(
        select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
        )
    )
    if active_command:
        waitable.append(
            {
                "code": "COMMAND_ACTIVE",
                "message": f"Waiting for command {active_command.command_id} to finish.",
            }
        )
    if zkt is not None:
        active_lease = session.scalar(
            select(TemporaryAdminLease).where(
                TemporaryAdminLease.zkt_device_id == zkt.id,
                TemporaryAdminLease.state.in_(ACTIVE_LEASE_STATES),
            )
        )
        if active_lease:
            waitable.append(
                {
                    "code": "LEASE_ACTIVE",
                    "message": "Waiting for the temporary administrator lease to be safely revoked.",
                }
            )
    coverage = active_coverage(session, zkt) if zkt else None
    coverage_payload = serialize_coverage(session, coverage)
    if coverage is not None and coverage_payload is not None:
        source_count, first_ordinal, last_ordinal = session.execute(
            select(
                func.count(TerminalRecordManifest.id),
                func.min(TerminalRecordManifest.ordinal),
                func.max(TerminalRecordManifest.ordinal),
            ).where(
                TerminalRecordManifest.zkt_device_id == coverage.zkt_device_id,
                TerminalRecordManifest.generation == coverage.terminal_generation,
                TerminalRecordManifest.source_epoch_id == coverage.source_epoch_id,
                TerminalRecordManifest.canonical_source == True,  # noqa: E712
                TerminalRecordManifest.ordinal < coverage.source_committed_cursor,
            )
        ).one()
        cursor = coverage.source_committed_cursor
        ledger_complete = (
            int(source_count or 0) == cursor
            and (
                cursor == 0
                or (first_ordinal == 0 and last_ordinal == cursor - 1)
            )
        )
        coverage_payload.update(
            {
                "source_ledger_count": int(source_count or 0),
                "source_ledger_complete": ledger_complete,
                "terminal_source_parity": bool(
                    zkt is not None
                    and zkt.attendance_count is not None
                    and cursor == zkt.attendance_count
                ),
                "chain_continuous": bool(
                    coverage.active
                    and len(coverage.source_committed_chain_digest or "") == 64
                ),
            }
        )
    generation = _generation_preflight(connector, coverage)
    # Both blockers below concern a new job; the scheduler's running job keeps
    # its own generation and is judged when it seals.
    if include_active_job and generation["state"] == "NEWER_THAN_CONNECTOR":
        hard.append({"code": SOURCE_GENERATION_STALE, "message": generation["message"]})
    if active_job:
        hard.append(active_job)
    return {
        "eligible": not hard,
        "ready_now": not hard and not waitable,
        "hard_blockers": hard,
        "waitable_blockers": waitable,
        "connector": {
            "connector_id": connector.connector_id,
            "device_id": connector.device_id,
            "display_name": connector.display_name,
            "zone_id": connector.zone_id,
            "connected": connector.connected,
            "firmware_version": connector.firmware_version,
            "onboarding_generation": connector.onboarding_generation,
        },
        "generation": generation,
        "terminal": None
        if zkt is None
        else {
            "serial": zkt.serial,
            "model": zkt.model,
            "attendance_count": zkt.attendance_count,
            "user_count": zkt.user_count,
            "connection_state": zkt.connection_state,
            "identity_snapshot_revision": zkt.identity_snapshot_revision,
            "range_resume_verified": bool(
                (zkt.capability_profile or {}).get(RANGE_RESUME_CAPABILITY)
            ),
        },
        "coverage": coverage_payload,
    }


ONE_CLICK_START_REASON = "One-click reconcile"
HIKVISION_ONLY_SCOPE_MESSAGE = (
    "Active-user history and recent-tail recovery are supported only for Hikvision terminals."
)


def _one_click_reason(reason: str | None, default: str) -> str:
    return (reason or "").strip() or default


def create_reconciliation_job(
    session: Session,
    *,
    connector: Connector,
    actor: str,
    idempotency_key: str,
    scope: str = "ALL_RECORDS",
    reason: str | None = None,
    confirmation: str | None = None,
) -> ReconciliationJob:
    """Queue a job in one click. `confirmation` is accepted and ignored;
    `reason` is optional and only recorded."""
    if scope not in {"ALL_RECORDS", "ACTIVE_USERS", "RECENT_TAIL"} or (
            scope != "ALL_RECORDS" and connector.firmware_family != "hikvision"):
        raise ValueError(HIKVISION_ONLY_SCOPE_MESSAGE)
    locked_connector = session.scalar(
        select(Connector).where(Connector.id == connector.id).with_for_update(key_share=True)
    )
    if locked_connector is None:
        raise ValueError("Connector no longer exists.")
    connector = locked_connector
    reason = _one_click_reason(reason, ONE_CLICK_START_REASON)
    digest = _request_digest(connector=connector, scope=scope)
    existing = session.scalar(
        select(ReconciliationJob).where(
            ReconciliationJob.connector_id == connector.id,
            ReconciliationJob.idempotency_key == idempotency_key,
        )
    )
    if existing:
        if existing.request_digest != digest:
            raise ValueError("That idempotency key was used for a different request.")
        return existing
    preflight = preflight_reconciliation(session, connector, scope=scope)
    if preflight["hard_blockers"]:
        blocker = preflight["hard_blockers"][0]
        if blocker["code"] in {BACKUP_READ_ONLY, "CONNECTOR_REMOVED"}:
            raise ReconciliationBlocked(blocker["code"], blocker["message"])
        raise ValueError(blocker["message"])
    active = session.scalar(
        select(ReconciliationJob).where(
            ReconciliationJob.connector_id == connector.id,
            ReconciliationJob.status.not_in(TERMINAL_JOB_STATES),
        )
    )
    if active:
        raise ValueError(f"Device already has active reconciliation {active.job_id}.")
    zkt = connector.zkt_device
    assert zkt is not None
    generation = max(1, connector.onboarding_generation)
    source_epoch = None if connector.firmware_family == "hikvision" else _active_or_new_source_epoch(
        session,
        zkt_device_id=zkt.id,
        terminal_generation=generation,
    )
    operation_id = str(uuid4())
    waitable = preflight["waitable_blockers"]
    job = ReconciliationJob(
        connector_id=connector.id,
        zkt_device_id=zkt.id,
        actor=actor,
        reason=reason,
        idempotency_key=idempotency_key,
        request_digest=digest,
        status="QUEUED",
        phase=("WAITING_FOR_SAFE_WINDOW" if waitable else "PREFLIGHT"),
        wait_reason=(waitable[0]["code"] if waitable else None),
        terminal_serial=zkt.serial,
        terminal_generation=generation,
        source_epoch_id=source_epoch.id if source_epoch else None,
        operation_id=operation_id,
        firmware_version=connector.firmware_version,
        identity_snapshot_id=zkt.identity_snapshot_id,
        latest_terminal_count=zkt.attendance_count,
    )
    session.add(job)
    session.flush()
    if connector.firmware_family == "hikvision":
        from zk_add.hikvision_reconciliation import initialize
        initialize(session, job, connector, scope)
    _event(session, job, "QUEUED", {"wait_reason": job.wait_reason})
    append_audit(
        session,
        actor=actor,
        action="FULL_HISTORY_RECONCILIATION_QUEUED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome="QUEUED",
        after={"job_id": job.job_id, "reason": reason, "scope": scope},
    )
    return job


def control_reconciliation_job(
    session: Session,
    *,
    job: ReconciliationJob,
    action: str,
    actor: str,
    idempotency_key: str,
    reason: str | None = None,
    expected_state: ReconciliationRetryExpectedState | None = None,
) -> ReconciliationJob:
    """One-click control; a missing reason records a default text."""
    reason = _one_click_reason(reason, f"One-click {action} by operator")
    if expected_state is not None and action != "retry":
        raise ValueError("Expected state is supported only for a guarded retry.")
    # A request without the newer connector-generation field keeps its
    # original digest, so its lost-response replay still matches.
    digest_exclude = {"connector_generation"} if (
        expected_state is not None and expected_state.connector_generation is None) else set()
    connector = session.scalar(select(Connector).where(Connector.id == job.connector_id)
        .with_for_update(key_share=True).execution_options(populate_existing=True))
    locked = session.scalar(
        select(ReconciliationJob)
        .where(ReconciliationJob.id == job.id)
        .with_for_update().execution_options(populate_existing=True)
    )
    if locked is None:
        raise ValueError("Reconciliation job no longer exists.")
    job = locked
    if action not in {"pause", "resume", "cancel", "retry"}:
        raise ValueError("Unknown reconciliation control action.")
    expected_digest = hashlib.sha256(json.dumps(expected_state.model_dump(mode="json", exclude=digest_exclude),
        sort_keys=True, separators=(",", ":")).encode()).hexdigest() if expected_state is not None else None
    replay = session.scalar(
        select(ReconciliationEvent).where(
            ReconciliationEvent.job_id == job.id,
            ReconciliationEvent.idempotency_key == idempotency_key,
        )
    )
    if replay:
        if expected_state is not None and (replay.details or {}).get("expected_state_sha256") != expected_digest:
            raise ValueError("Retry idempotency key has different expected state.")
        return job
    if expected_state is not None:
        binding_serial = session.scalar(select(ZKTDevice.serial).where(
            ZKTDevice.id == job.zkt_device_id, ZKTDevice.connector_id == job.connector_id))
        actual = {"status": job.status, "phase": job.phase, "error_code": job.error_code,
            "wait_reason": job.wait_reason, "source_epoch": source_epoch_uuid(session, job),
            "terminal_serial": job.terminal_serial, "terminal_generation": job.terminal_generation,
            "committed_next_ordinal": job.committed_next_ordinal, "cutoff_count": job.cutoff_count,
            "chain_digest": job.last_chain_digest, "retry_count": job.retry_count,
            "updated_at": ensure_utc(job.updated_at) if job.updated_at else None,
            "connector_boot_id": connector.boot_id if connector else None,
            "firmware_version": connector.firmware_version if connector else None,
            "application_sha256": connector.ota_image_sha256 if connector else None,
            "diagnostics_sample_sequence": (connector.firmware_diagnostics or {}).get("sample_sequence") if connector else None,
            "diagnostics_at": ensure_utc(connector.firmware_diagnostics_at) if connector and connector.firmware_diagnostics_at else None}
        # The job keeps the generation it was created in. The connector's own
        # generation is pinned separately, and must be once it differs, so a
        # re-onboard or token rotation after review is never passed silently.
        connector_generation = max(1, connector.onboarding_generation or 0) if connector else None
        if (actual != expected_state.model_dump(exclude={"connector_generation"}) or connector is None
                or binding_serial != expected_state.terminal_serial
                or job.terminal_generation != expected_state.terminal_generation
                or (expected_state.connector_generation is not None
                    and connector_generation != expected_state.connector_generation)):
            raise ValueError("Reconciliation retry evidence changed; refresh and review before retrying.")
        if expected_state.connector_generation is None and connector_generation != job.terminal_generation:
            raise ValueError(
                f"The connector re-onboarded as generation {connector_generation} after this generation "
                f"{job.terminal_generation} job was created; review it and pin connector_generation to retry."
            )
    if job.status in TERMINAL_JOB_STATES:
        if action == "retry" and job.status == "FAILED":
            raise ValueError("Failed jobs retain evidence; create a new audited job instead.")
        raise ValueError(f"Reconciliation is already {job.status.lower()}.")
    # Resume re-queues a held job too, and Pause keeps the hold's error code,
    # so neither a resume nor a pause-then-resume can bypass this check.
    if (action in {"retry", "resume"} and job.error_code in COVERAGE_FINALISATION_HOLDS
            and predicted_finalisation_hold(session, job) == job.error_code):
        raise ValueError(
            f"Retry would hold again with {job.error_code}: ADD re-checked the sealed checkpoint "
            "against the current source coverage and the same evidence gives the same answer. "
            f"{finalisation_hold_guidance(job.error_code)} Retry once the source evidence changes."
        )
    if action == "retry" and (job.quarantined_count or job.raw_preserved_count):
        source_assurance = source_exception_assurance(session, job)
        if source_assurance["raw_interpretation_open"]:
            raise ValueError("Raw source custody requires qualified interpretation; generic retry cannot certify delivery.")
        if source_assurance["identity_unresolved_open"]:
            raise ValueError(
                "Historical source identity requires verified correction evidence; "
                "review notes and generic retries cannot resolve it."
            )
        if source_assurance["state"] == "REVIEW_REQUIRED":
            raise ValueError(
                f"Review the {source_assurance['open']} remaining source exception{'' if source_assurance['open'] == 1 else 's'}; "
                "assurance continues automatically after the certified cohort is reviewed."
            )
        if source_assurance["state"] == "SCOPE_MISMATCH":
            raise ValueError(
                "The source-exception cohort does not match its capture certificate; "
                "generic retry cannot override this safety hold."
            )
    if action in {"retry", "resume"} and job.error_code == newest_slot.PUNCH_PENDING_HOLD and (
            source_exception_assurance(session, job)["state"] == newest_slot.PUNCH_PENDING_STATE):
        # Resume re-queues a held job too; neither reads the slot again.
        raise ValueError(
            "A terminal newest-record slot in this job's range holds a punch ADD has not "
            "received; a retry or resume cannot read it. Assurance resumes by itself if LIVE "
            "capture delivers that punch. Otherwise cancel this job and run another complete "
            "source reconcile after the next punch."
        )
    if action in {"retry", "resume"} and job.error_code == newest_slot.OPEN_JOB_HOLD and (
            open_job := newest_slot.other_open_certified_job(session, job)) is not None:
        raise ValueError(
            f"Reconciliation {open_job} sealed these terminal newest-record rows and is still open; "
            "finish or cancel it before retrying this job."
        )
    # Two people can press Resume on the same card. The second press must not
    # take a job that already continues back to the waiting line.
    if action == "resume" and job.status in {"QUEUED", "RUNNING"}:
        raise ValueError(
            "This reconciliation is already running or waiting for its turn. Nothing was changed."
        )
    before = job.status
    _release_assignment(job)
    if action == "pause":
        # A device source step advances only after ADD's atomic transaction is
        # acknowledged. Holding the job row lock therefore makes pause/cancel
        # immediate without a device-side durable job state.
        job.status = "PAUSED"
        job.wait_reason = reason.strip()
    elif action == "resume":
        job.status = "QUEUED"
        job.phase = "WAITING_FOR_SAFE_WINDOW"
        job.wait_reason = None
        job.error_code = None
        job.error_message = None
    elif action == "cancel":
        job.status = "CANCELLED"
        job.wait_reason = reason.strip()
        job.completed_at = utc_now()
    else:
        if job.status != "NEEDS_ATTENTION":
            raise ValueError("Only a safety-held job can retry from its checkpoint.")
        job.status = "QUEUED"
        job.phase = "WAITING_FOR_SAFE_WINDOW"
        job.wait_reason = None
        job.error_code = None
        job.error_message = None
        job.retry_count += 1
    job.updated_at = utc_now()
    _event(
        session,
        job,
        job.status,
        {"action": action, "reason": reason.strip(),
         **({"expected_state_sha256": expected_digest} if expected_digest else {})},
        idempotency_key=idempotency_key,
    )
    append_audit(
        session,
        actor=actor,
        action=f"FULL_HISTORY_RECONCILIATION_{action.upper()}",
        target_type="reconciliation_job",
        target_id=job.job_id,
        outcome=job.status,
        before={"status": before},
        after={"status": job.status, "reason": reason.strip()},
    )
    return job


BULK_RECONCILIATION_LIMIT = 100
HISTORY_CLEARED_ACTION = "RECONCILIATION_HISTORY_CLEARED"
CLEAR_HISTORY_BATCH_SIZE = 100


class ReconciliationNotTerminal(ValueError):
    """Archive refused: the job is still open and must be cancelled first."""


def _bulk_idempotency_key(idempotency_key: str, connector_id: str) -> str:
    key = f"{idempotency_key}:{connector_id}"
    return key if len(key) <= 120 else "bulk:" + hashlib.sha256(key.encode()).hexdigest()


def create_bulk_reconciliation_jobs(
    session: Session,
    *,
    connector_ids: list[str],
    actor: str,
    idempotency_key: str,
    scope: str = "ALL_RECORDS",
) -> dict:
    """Start one job per terminal in one click.

    Each terminal is created inside its own savepoint, so one blocked terminal
    never rolls back the others. A replay with the same key returns the jobs
    it created; a terminal that already has an open job is reported, not failed.
    """
    connectors = {
        row.connector_id: row
        for row in session.scalars(select(Connector).where(Connector.connector_id.in_(connector_ids)))
    }
    results: dict[str, dict] = {}
    # One lock order for every bulk start, so two concurrent ones cannot deadlock.
    for connector_id in sorted(connector_ids, key=lambda value: (
            connectors[value].id if value in connectors else 0, value)):
        connector = connectors.get(connector_id)
        row = results[connector_id] = {
            "connector_id": connector_id,
            "display_name": connector.display_name if connector else None,
            "zone_id": connector.zone_id if connector else None,
            "outcome": "BLOCKED",
            "job_id": None,
            "status": None,
            "message": None,
        }
        if connector is None:
            row["message"] = "Terminal not found."
            continue
        key = _bulk_idempotency_key(idempotency_key, connector_id)
        replay = session.scalar(select(ReconciliationJob.id).where(
            ReconciliationJob.connector_id == connector.id, ReconciliationJob.idempotency_key == key))
        active = None if replay else session.scalar(
            select(ReconciliationJob).where(
                ReconciliationJob.connector_id == connector.id,
                ReconciliationJob.status.not_in(TERMINAL_JOB_STATES),
            ).order_by(ReconciliationJob.id.desc()).limit(1)
        )
        if active is not None:
            row.update(outcome="ALREADY_ACTIVE", job_id=active.job_id, status=active.status,
                       message=f"A reconcile is already {humanize_status(active.status)} on this terminal.")
            continue
        try:
            with session.begin_nested():
                job = create_reconciliation_job(
                    session, connector=connector, actor=actor, idempotency_key=key, scope=scope,
                )
        except ValueError as exc:
            row["message"] = str(exc)
            continue
        except IntegrityError:
            row["message"] = "Another reconcile started on this terminal at the same moment; refresh to see it."
            continue
        row.update(outcome="CREATED", job_id=job.job_id, status=job.status)
    ordered = [results[connector_id] for connector_id in connector_ids]
    return {"results": ordered, "created": sum(row["outcome"] == "CREATED" for row in ordered)}


def humanize_status(status: str) -> str:
    return status.lower().replace("_", " ")


def _lock_job(session: Session, job: ReconciliationJob) -> ReconciliationJob:
    locked = session.scalar(
        select(ReconciliationJob).where(ReconciliationJob.id == job.id)
        .with_for_update().execution_options(populate_existing=True)
    )
    if locked is None:
        raise ValueError("Reconciliation job no longer exists.")
    return locked


def archive_reconciliation_job(
    session: Session,
    *,
    job: ReconciliationJob,
    actor: str,
    request_id: str | None = None,
) -> ReconciliationJob:
    """Hide a finished job from the dashboards. Its evidence stays readable."""
    job = _lock_job(session, job)
    if job.archived_at is not None:
        return job
    if job.status not in TERMINAL_JOB_STATES:
        raise ReconciliationNotTerminal(
            f"Reconciliation is still {humanize_status(job.status)}; cancel it before archiving."
        )
    now = utc_now()
    job.archived_at = now
    job.archived_by = actor
    append_audit(
        session,
        actor=actor,
        action="RECONCILIATION_ARCHIVED",
        target_type="reconciliation_job",
        target_id=job.job_id,
        outcome="ARCHIVED",
        before={"status": job.status},
        after={"status": job.status, "archived_at": now.isoformat()},
        request_id=request_id,
    )
    return job


def cancel_and_archive_reconciliation_job(
    session: Session,
    *,
    job: ReconciliationJob,
    actor: str,
    idempotency_key: str,
) -> ReconciliationJob:
    """Cancel an open job (if it is still open) and archive it, in one transaction."""
    job = _lock_job(session, job)
    if job.status not in TERMINAL_JOB_STATES:
        job = control_reconciliation_job(
            session, job=job, action="cancel", actor=actor, idempotency_key=idempotency_key,
            reason="One-click cancel and archive by operator",
        )
    return archive_reconciliation_job(session, job=job, actor=actor, request_id=idempotency_key)


def _kept_job_reasons(session: Session, job_ids: list[int]) -> dict[int, str]:
    """Why each terminal job must be kept (archived) instead of deleted.

    A job is kept while any evidence other code reads hangs off it: its source
    coverage, terminal record manifest (custody, tail, ordinal and attendance
    proofs), divergences, an attendance repair's source, Hikvision source
    state or pages (tail resume spans), or a recovery child that is kept.
    """
    from zk_add.hikvision_reconciliation import (
        HikvisionReconciliationPage,
        HikvisionReconciliationState,
    )
    from zk_add.models import AttendanceRepairJob

    checks = (
        ("SOURCE_COVERAGE", select(ReconciliationCoverage.job_id)
         .where(ReconciliationCoverage.job_id.in_(job_ids))),
        ("TERMINAL_RECORD_MANIFEST", select(TerminalRecordManifest.job_id)
         .where(TerminalRecordManifest.job_id.in_(job_ids))),
        ("TERMINAL_RECORD_MANIFEST", select(ReconciliationChunk.job_id)
         .join(TerminalRecordManifest, TerminalRecordManifest.chunk_id == ReconciliationChunk.id)
         .where(ReconciliationChunk.job_id.in_(job_ids))),
        ("SOURCE_DIVERGENCE", select(ReconciliationDivergence.job_id)
         .where(ReconciliationDivergence.job_id.in_(job_ids))),
        ("ATTENDANCE_REPAIR_SOURCE", select(AttendanceRepairJob.source_reconciliation_job_id)
         .where(AttendanceRepairJob.source_reconciliation_job_id.in_(job_ids))),
        ("HIKVISION_SOURCE_STATE", select(HikvisionReconciliationState.job_id)
         .where(HikvisionReconciliationState.job_id.in_(job_ids))),
        ("HIKVISION_SOURCE_PAGES", select(HikvisionReconciliationPage.job_id)
         .where(HikvisionReconciliationPage.job_id.in_(job_ids))),
    )
    reasons: dict[int, str] = {}
    for reason, statement in checks:
        for job_id in session.scalars(statement.distinct()):
            reasons.setdefault(job_id, reason)
    # A parent stays while a child that is not deleted with it still names it.
    candidates = {job_id for job_id in job_ids if job_id not in reasons}
    while candidates:
        kept_parents = {
            parent for child, parent in session.execute(
                select(ReconciliationJob.id, ReconciliationJob.recovery_parent_job_id)
                .where(ReconciliationJob.recovery_parent_job_id.in_(candidates))
            ) if child not in candidates
        }
        if not kept_parents:
            break
        for parent in kept_parents:
            reasons[parent] = "RECOVERY_PARENT"
        candidates -= kept_parents
    return reasons


def _open_job_keep_reason(session: Session, job: ReconciliationJob) -> str | None:
    """Why clearing history leaves this open job running, if it must.

    A Hikvision recent-tail job keeps following the terminal: it is a live
    capture path, not history. An open attendance repair waits on its source
    reconcile and would stall without it. Either can still be cancelled one
    job at a time.
    """
    from zk_add.attendance_repair import JOB_TERMINAL_STATES as REPAIR_TERMINAL_STATES
    from zk_add.models import AttendanceRepairJob

    if hikvision_tail_job(session, job):
        return "HIKVISION_TAIL_CAPTURE"
    if session.scalar(select(AttendanceRepairJob.id).where(
            AttendanceRepairJob.source_reconciliation_job_id == job.id,
            AttendanceRepairJob.status.not_in(REPAIR_TERMINAL_STATES)).limit(1)) is not None:
        return "ATTENDANCE_REPAIR_SOURCE"
    return None


def clear_reconciliation_history(
    session: Session,
    *,
    actor: str,
    request_id: str | None = None,
    batch_size: int = CLEAR_HISTORY_BATCH_SIZE,
    commit=None,
) -> dict:
    """Cancel every open job, then delete or archive every finished job.

    Open Hikvision recent-tail jobs (live capture) and the source reconcile of
    an open attendance repair keep running and are counted in kept_running.
    A finished job is deleted (with its events and chunks) only when nothing
    load-bearing references it; otherwise it is archived, so every proof that
    reads it keeps working. Work runs in committed batches so a long history
    never holds locks for long, and a second call finds nothing left to do.
    A job whose connector or row another transaction holds past the lock
    timeout (a device's live traffic) is skipped and counted in busy; the
    next call finishes it. Audit rows are never touched.
    """
    from zk_add.db import database_busy
    from zk_add.models import AuditEvent

    commit = commit or session.commit
    request_id = request_id or str(uuid4())
    previous = session.scalar(select(AuditEvent).where(
        AuditEvent.action == HISTORY_CLEARED_ACTION, AuditEvent.request_id == request_id))
    if previous is not None:
        return dict(previous.after or {})
    counts: dict = {"cancelled": 0, "deleted": 0, "archived": 0, "busy": 0, "kept_reasons": {}, "kept_running": {}}
    busy_cancels = 0
    cancel_key = "clear-history-" + hashlib.sha256(request_id.encode()).hexdigest()[:48]
    last_id = 0
    while True:
        open_jobs = session.scalars(
            select(ReconciliationJob).where(
                ReconciliationJob.status.not_in(TERMINAL_JOB_STATES), ReconciliationJob.id > last_id,
            ).order_by(ReconciliationJob.id.asc()).limit(batch_size)
        ).all()
        if not open_jobs:
            break
        for job in open_jobs:
            last_id = job.id
            keep = _open_job_keep_reason(session, job)
            if keep:
                counts["kept_running"][keep] = counts["kept_running"].get(keep, 0) + 1
                continue
            try:
                # A savepoint per job: a lock timeout on one busy connector
                # rolls back only that job's cancel.
                with session.begin_nested():
                    job = control_reconciliation_job(
                        session, job=job, action="cancel", actor=actor, idempotency_key=cancel_key,
                        reason="Cancelled by clear reconcile history",
                    )
            except ValueError:
                continue  # It finished by itself meanwhile; the sweep below handles it.
            except OperationalError as error:
                if not database_busy(error):
                    raise
                busy_cancels += 1
                continue
            counts["cancelled"] += int(job.status == "CANCELLED")
        commit()
    cursor: int | None = None
    while True:
        statement = select(ReconciliationJob).where(
            ReconciliationJob.status.in_(TERMINAL_JOB_STATES), ReconciliationJob.archived_at.is_(None),
        )
        if cursor is not None:
            statement = statement.where(ReconciliationJob.id < cursor)
        # Newest first: a recovery child is handled before the parent it names.
        # A row another transaction holds is left for the next call.
        batch = session.scalars(
            statement.order_by(ReconciliationJob.id.desc()).limit(batch_size).with_for_update(skip_locked=True)
        ).all()
        if not batch:
            break
        cursor = batch[-1].id
        ids = [row.id for row in batch]
        reasons = _kept_job_reasons(session, ids)
        deletable = [job_id for job_id in ids if job_id not in reasons]
        if deletable:
            try:
                with session.begin_nested():
                    for model, column in ((ReconciliationEvent, ReconciliationEvent.job_id),
                                          (ReconciliationChunk, ReconciliationChunk.job_id),
                                          (ReconciliationJob, ReconciliationJob.id)):
                        session.execute(
                            delete(model).where(column.in_(deletable)),
                            execution_options={"synchronize_session": False},
                        )
            except IntegrityError:
                # Something began referencing these rows; keep them instead.
                reasons.update({job_id: "REFERENCED" for job_id in deletable})
            except OperationalError as error:
                if not database_busy(error):
                    raise
                # Left unarchived for the next call, which deletes them.
            else:
                counts["deleted"] += len(deletable)
                gone = set(deletable)
                for row in batch:
                    if row.id in gone:
                        session.expunge(row)
        now = utc_now()
        for row in batch:
            reason = reasons.get(row.id)
            if reason is None:
                continue
            row.archived_at = now
            row.archived_by = actor
            counts["archived"] += 1
            counts["kept_reasons"][reason] = counts["kept_reasons"].get(reason, 0) + 1
        commit()
    counts["busy"] = busy_cancels + int(session.scalar(select(func.count(ReconciliationJob.id)).where(
        ReconciliationJob.status.in_(TERMINAL_JOB_STATES), ReconciliationJob.archived_at.is_(None))) or 0)
    append_audit(
        session,
        actor=actor,
        action=HISTORY_CLEARED_ACTION,
        target_type="reconciliation_history",
        target_id=None,
        outcome="CLEARED",
        after=counts,
        request_id=request_id,
    )
    commit()
    return counts


def apply_reconciliation_anchor(
    session: Session,
    *,
    connector: Connector,
    payload: ReconciliationAnchorRequest,
) -> ReconciliationJob:
    job = _device_job(session, connector, payload.job_id)
    _require_runnable(job, payload.generation)
    _require_source_epoch(session, connector, job, payload.source_epoch)
    if payload.source_epoch is not None and payload.terminal_generation != job.terminal_generation:
        raise ValueError("Source epoch cannot change terminal generation while anchoring.")
    if job.terminal_serial and job.terminal_serial != payload.terminal_serial:
        return _safety_hold(
            session, job, "TERMINAL_SERIAL_CHANGED", "Terminal serial changed while anchoring."
        )
    if payload.latest_terminal_count < payload.cutoff_count:
        return _safety_hold(
            session, job, "TERMINAL_COUNT_REGRESSION", "Terminal count is below the source cutoff."
        )
    expected_bytes = 4 + payload.cutoff_count * payload.record_size
    if payload.source_total_bytes < expected_bytes:
        return _safety_hold(
            session,
            job,
            "SOURCE_SIZE_MISMATCH",
            "Prepared source buffer is smaller than the advertised record count.",
        )
    if job.cutoff_count is not None and (
        job.cutoff_count != payload.cutoff_count
        or job.record_size != payload.record_size
        or job.first_anchor_digest != payload.first_anchor_digest
    ):
        return _safety_hold(
            session,
            job,
            "ANCHOR_DIVERGED",
            "A resumed prepared source no longer matches the committed anchor.",
        )
    now = utc_now()
    job.terminal_serial = payload.terminal_serial
    job.terminal_generation = payload.terminal_generation
    job.cutoff_count = payload.cutoff_count
    job.latest_terminal_count = payload.latest_terminal_count
    job.record_size = payload.record_size
    job.source_total_bytes = payload.source_total_bytes
    job.first_anchor_digest = payload.first_anchor_digest
    job.status = "RUNNING"
    job.phase = "SCANNING_TERMINAL"
    job.wait_reason = None
    job.started_at = job.started_at or now
    job.last_progress_at = now
    job.updated_at = now
    job.next_retry_at = None
    _release_assignment(job)
    _event(
        session,
        job,
        "ANCHORED",
        {
            "cutoff_count": payload.cutoff_count,
            "record_size": payload.record_size,
            "source_total_bytes": payload.source_total_bytes,
        },
    )
    return job


def _source_identity_missing(source) -> bool:
    """Negative evidence only: this does not qualify any profile or identity.

    Called after raw length/digest verification. An 8-byte attendance UID is
    not an enrollment reference; an empty 40- or 49-byte text field supplies
    neither.
    Legacy claims remain encrypted evidence, never a reason to infer an ID.
    """
    if source.event is None:
        return False
    raw = base64.b64decode(source.raw_record_b64, validate=True)
    return len(raw) == 8 or (
        len(raw) in TEXT_SOURCE_SIZES and not raw[2:26].split(b"\0", 1)[0].rstrip(b" ")
    )


def _require_raw_custody(connector: Connector, records) -> None:
    for row in records:
        if row.disposition != "RAW_PRESERVED":
            continue
        if connector.firmware_family != "zkt" or not connector.zkt_custody_enabled:
            raise ValueError("RAW_SOURCE_CUSTODY_NOT_ENABLED")
        if any(value is not None for value in (row.event, row.raw_timestamp,
                row.observed_uid, row.observed_user_id, row.error_code)):
            raise ValueError("RAW_SOURCE_CUSTODY_CANNOT_CLAIM_INTERPRETATION")
        if not settings.pii_fernet_key:
            raise ValueError("RAW_SOURCE_CUSTODY_KEY_UNAVAILABLE")


def _source_claim_evidence(source, *, identity_missing: bool) -> dict:
    if not identity_missing:
        return {"declared_disposition": source.disposition}
    claim = {
        "schema_version": 1,
        "interpretation_version": SOURCE_IDENTITY_GUARD_VERSION,
        "reason": SOURCE_MISSING_REFERENCE,
        # The immutable bytes already have their own encrypted field. Keep the
        # original digest, IDs, classification and nested event together.
        "record": source.model_dump(mode="json", exclude={"raw_record_b64"}),
    }
    return {
        "declared_disposition": source.disposition,
        "interpretation_version": SOURCE_IDENTITY_GUARD_VERSION,
        "protected_source_claim": encrypt_text(json.dumps(claim, sort_keys=True, separators=(",", ":"))),
    }


def _replay_conflict(row, incoming, *, terminal_serial: str, owned: bool) -> str | None:
    """The first retained fact a verified source replay contradicts, as a code.

    Zone Lite derives a punch's event UID only from its device time, terminal
    serial, punch and user ID, never from the connector. A terminal that moved
    to another connector therefore replays rows its previous connector still
    owns. Such a row is the same punch only when every fact the UID covers
    agrees, including a retained serial: ADD never recomputes the UID, so a
    row without one proves nothing about the terminal. The owner's own rows
    keep their original comparison, where a missing serial is legacy capture.
    """
    if not owned and row.device_serial is None:
        return "SOURCE_REPLAY_TERMINAL_UNPROVEN"
    if row.device_serial not in {None, terminal_serial}:
        return "SOURCE_REPLAY_TERMINAL_MISMATCH"
    if row.user_id != incoming.user_id:
        return "SOURCE_REPLAY_USER_MISMATCH"
    if ensure_utc(row.device_event_time) != ensure_utc(incoming.device_event_time):
        return "SOURCE_REPLAY_TIME_MISMATCH"
    if not owned and row.punch != (None if incoming.punch is None else str(incoming.punch)):
        return "SOURCE_REPLAY_PUNCH_MISMATCH"
    return None


def _owner_still_bound(session, rows, *, zkt, terminal_serial: str) -> bool:
    """Whether a connector that owns replayed rows still claims this terminal.

    Heartbeats record a terminal serial without a collision check, so two ESPs
    can read one terminal at once. Only a terminal its previous connector no
    longer reports, expects or has confirmed has moved. A board removed from
    ADD is not bound (it keeps its serials only for provenance), and a linked
    backup or main device of this connector reads the same terminal on
    purpose: its rows are the same punches, checked fact by fact afterwards.
    """
    connector_ids = {row.connector_id for row in rows}
    zkt_device_ids = {row.zkt_device_id for row in rows}
    claimants = session.scalars(
        select(ZKTDevice.connector_id)
        .join(Connector, Connector.id == ZKTDevice.connector_id)
        .where(
            or_(ZKTDevice.connector_id.in_(connector_ids), ZKTDevice.id.in_(zkt_device_ids)),
            ZKTDevice.id != zkt.id,
            or_(
                ZKTDevice.serial == terminal_serial,
                ZKTDevice.confirmed_serial == terminal_serial,
                ZKTDevice.expected_serial == terminal_serial,
            ),
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
        )
    ).all()
    me = session.get(Connector, zkt.connector_id)
    for claimant_id in claimants:
        claimant = session.get(Connector, claimant_id)
        if me is not None and claimant is not None and claimant.id != me.id and partners_exempt(me, claimant):
            continue
        return True
    return False


def _still_foreign(session, connector, rows, events, *, terminal_serial: str) -> list:
    """Retained rows a tail must still refuse: not the same punch from a partner or a removed board.

    A linked backup (or main device) reads this terminal too, and ingest keeps
    whichever board delivered a punch first, so its rows are this tail's
    punches already present. So are a removed board's rows: it read this
    terminal before it was replaced. Either counts only when every fact the
    event UID covers agrees; anything else stays SOURCE_TAIL_FOREIGN_OWNER.
    """
    by_uid = {event.event_uid: event for event in events}
    foreign = []
    for row in rows:
        owner = session.get(Connector, row.connector_id)
        incoming = by_uid.get(row.event_uid)
        exempt = (
            owner is not None and incoming is not None and owner.id != connector.id
            and (not in_service(owner) or partners_exempt(connector, owner))
            and _replay_conflict(row, incoming, terminal_serial=terminal_serial, owned=False) is None
        )
        if not exempt:
            foreign.append(row)
    return foreign


def _bound_source_attendance(
    session, *, connector, terminal_serial, records, link_retained_elsewhere: bool = True,
):
    """Bind nested events to the verified source envelope, including legacy rows.

    Returns the events to ingest and the retained rows another connector (or
    an earlier binding of this terminal) already owns for the same punches.
    A baseline links such rows once the terminal has provably moved here. A
    tail passes ``link_retained_elsewhere=False``: rows owned elsewhere are
    then returned unchecked, before anything is changed, for it to refuse,
    except the same punches owned by a linked partner or a removed board
    (_still_foreign), which count as already present.
    """
    zkt = connector.zkt_device
    if not terminal_serial or not zkt or terminal_serial != zkt.serial:
        raise EvidenceRejected(
            "SOURCE_TERMINAL_BINDING_MISMATCH",
            "Source terminal no longer matches the connector binding.",
        )
    events = []
    retained_elsewhere = []
    for source in records:
        incoming = source.event
        if incoming is None:
            continue
        if incoming.terminal_serial not in {None, terminal_serial}:
            raise EvidenceRejected(
                "SOURCE_EVENT_TERMINAL_MISMATCH", "Attendance terminal differs from its source envelope."
            )
        if incoming.source not in {"FULL_HISTORY", "CURRENT_RECONCILE"}:
            raise EvidenceRejected(
                "SOURCE_EVENT_CAPTURE_TYPE_INVALID", "Source history must use a historical capture type."
            )
        if _source_identity_missing(source):
            continue
        events.append(incoming.model_copy(update={
            "terminal_serial": terminal_serial,
            "raw_event": {
                **(incoming.raw_event or {}),
                "reconciliation_source": "VERIFIED_TERMINAL_SOURCE",
            },
        }))
    if events:
        existing = session.scalars(select(AttendanceEvent).where(
            AttendanceEvent.event_uid.in_([event.event_uid for event in events])
        )).all()
        by_uid = {event.event_uid: event for event in events}
        owned_rows = []
        for row in existing:
            if row.connector_id == connector.id and row.zkt_device_id == zkt.id:
                owned_rows.append(row)
            else:
                retained_elsewhere.append(row)
        if retained_elsewhere and not link_retained_elsewhere:
            # The same punches from a linked partner or a removed board are
            # already present; only other owners are returned to refuse.
            foreign = _still_foreign(session, connector, retained_elsewhere, events,
                                     terminal_serial=terminal_serial)
            if foreign:
                return events, foreign
            retained_elsewhere = []
        if retained_elsewhere and _owner_still_bound(
            session, retained_elsewhere, zkt=zkt, terminal_serial=terminal_serial,
        ):
            raise EvidenceRejected(
                "SOURCE_REPLAY_OWNER_STILL_BOUND",
                "Replayed attendance conflicts with retained source ownership.",
            )
        for row in existing:
            owned = row.connector_id == connector.id and row.zkt_device_id == zkt.id
            conflict = _replay_conflict(
                row, by_uid[row.event_uid], terminal_serial=terminal_serial, owned=owned,
            )
            if conflict is not None:
                raise EvidenceRejected(
                    conflict, "Replayed attendance conflicts with retained source ownership."
                )
        # Only this connector's own rows are upgraded. A row owned elsewhere is
        # the same punch, captured before this terminal moved here. It stays
        # its owner's row: linked and counted as already present, never
        # rewritten or released through this connector's roster. A held owned
        # row is released after its saved record is linked, by
        # _release_source_synced_attendance.
        for row in owned_rows:
            # Do not rewrite immutable facts used by an existing repair approval.
            from zk_add.models import AttendanceRepairItem
            reviewed = session.scalar(select(AttendanceRepairItem.id).where(
                AttendanceRepairItem.attendance_event_id == row.id
            ).limit(1))
            if row.device_serial is None and reviewed is None:
                row.device_serial = terminal_serial
                row.raw_event = {**(row.raw_event or {}),
                                 "terminal_provenance": "VERIFIED_SOURCE_REPLAY"}
    return events, retained_elsewhere


def _retained_elsewhere_details(session, rows, *, start_ordinal: int, end_ordinal: int) -> dict:
    """Bounded, non-secret evidence of replayed rows another connector owns."""
    owner_ids = sorted({row.connector_id for row in rows})
    owners = session.scalars(
        select(Connector.connector_id).where(Connector.id.in_(owner_ids[:8]))
    ).all()
    return {
        "start_ordinal": start_ordinal,
        "end_ordinal": end_ordinal,
        "retained_elsewhere": len({row.id for row in rows}),
        "owner_count": len(owner_ids),
        "owner_connector_ids": sorted(owners),
    }


def _release_source_synced_attendance(session, *, connector, events) -> set[int]:
    """Resolve this source batch only after its canonical manifests are durable.

    Every punch read back from the terminal's log qualifies, including a held
    row this chunk found already present (a legacy dump or an earlier read)
    and linked to its saved record. The proof is the one the next roster
    snapshot would apply; it only runs sooner. The device waits for this
    chunk's acknowledgement, so rows other than current-reconcile ones are
    capped per chunk; the next roster snapshot releases the rest.
    """
    from zk_add.attendance_identity_evidence import TERMINAL_RECONCILE_SOURCES

    zkt = connector.zkt_device
    held = [
        row for row in events
        if row.source in TERMINAL_RECONCILE_SOURCES
        and row.ords_status in {"BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT"}
        # A row retained by another connector is released only by its owner.
        and row.connector_id == connector.id and row.zkt_device_id == zkt.id
    ]
    if not held:
        return set()
    session.flush()
    held.sort(key=lambda row: row.id)
    candidates = [row for row in held if row.source == "CURRENT_RECONCILE"] + [
        row for row in held if row.source != "CURRENT_RECONCILE"
    ][:settings.attendance_chunk_history_release_limit]
    if not candidates:
        return set()
    # A roster snapshot or the owner's backlog release may have released one
    # of these rows since this chunk loaded it. Lock and re-read them; a row
    # another transaction holds is left to it (it is not released twice).
    candidates = [
        row for row in session.scalars(
            select(AttendanceEvent)
            .where(AttendanceEvent.id.in_([row.id for row in candidates]))
            .order_by(AttendanceEvent.id)
            .with_for_update(skip_locked=True)
            .execution_options(populate_existing=True)
        ).all()
        if row.ords_status in {"BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT"}
    ]
    if not candidates:
        return set()
    from zk_add.models import DeviceUser
    from zk_add.service import release_synced_cnic_attendance_event

    users = {
        user.user_id: user
        for user in session.scalars(select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_id.in_({row.user_id for row in candidates}),
            DeviceUser.lifecycle_state == "ACTIVE",
        )).all()
    }
    return {
        row.id for row in candidates
        if (user := users.get(row.user_id)) is not None
        and release_synced_cnic_attendance_event(session, zkt=zkt, user=user, row=row)
    }


def apply_reconciliation_chunk(
    session: Session,
    *,
    connector: Connector,
    payload: ReconciliationChunkRequest,
) -> tuple[ReconciliationJob, ReconciliationChunk | None, bool]:
    job = _device_job(session, connector, payload.job_id)
    if payload.generation != job.terminal_generation:
        raise EvidenceRejected(
            "SOURCE_GENERATION_MISMATCH", "Reconciliation generation does not match the assignment."
        )
    _require_source_epoch(session, connector, job, payload.source_epoch)
    if job.cutoff_count is None or job.record_size is None:
        raise EvidenceRejected(
            "SOURCE_NOT_ANCHORED", "Reconciliation must be anchored before accepting chunks."
        )
    existing = session.scalar(
        select(ReconciliationChunk).where(
            ReconciliationChunk.job_id == job.id,
            ReconciliationChunk.generation == payload.generation,
            ReconciliationChunk.start_ordinal == payload.start_ordinal,
        )
    )
    if existing:
        if (
            existing.chunk_digest != payload.chunk_digest
            or existing.end_ordinal != payload.end_ordinal
            or existing.resulting_chain_digest != payload.resulting_chain_digest
            or (existing.raw_preserved_count and reconciliation_chunk_digest(payload) != payload.chunk_digest)
        ):
            _require_runnable(job, payload.generation)
            _safety_hold(
                session,
                job,
                "COMMITTED_RANGE_DIVERGED",
                "A replayed source range had different immutable evidence.",
            )
            # Return the already-committed row so the transport can send an
            # explicit negative acknowledgement after this safety hold is
            # committed. Raising here would roll back the durable hold.
            return job, existing, False
        return job, existing, True
    _require_runnable(job, payload.generation)
    _require_raw_custody(connector, payload.records)
    if payload.assignment_id is not None:
        if job.active_assignment_id != payload.assignment_id:
            raise EvidenceRejected(
                "ASSIGNMENT_LEASE_INACTIVE", "Reconciliation assignment lease is no longer active."
            )
        if (
            job.credit_start_ordinal is None
            or job.credit_end_ordinal is None
            or payload.start_ordinal < job.credit_start_ordinal
            or payload.end_ordinal > job.credit_end_ordinal
        ):
            raise EvidenceRejected(
                "CHUNK_OUTSIDE_CREDIT", "Chunk is outside its durable reconciliation credit."
            )
    if payload.start_ordinal != job.committed_next_ordinal:
        raise EvidenceRejected(
            "CHUNK_ORDINAL_UNEXPECTED",
            f"Expected source ordinal {job.committed_next_ordinal}, got {payload.start_ordinal}.",
        )
    if payload.end_ordinal > job.cutoff_count:
        raise EvidenceRejected("CHUNK_EXCEEDS_CUTOFF", "Chunk exceeds the anchored source cutoff.")
    for source in payload.records:
        try:
            raw_record = base64.b64decode(source.raw_record_b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise EvidenceRejected(
                "SOURCE_RECORD_BASE64_INVALID", "Source record contains invalid base64 evidence."
            ) from exc
        if len(raw_record) != job.record_size:
            raise EvidenceRejected(
                "SOURCE_RECORD_SIZE_MISMATCH",
                "Source record evidence does not match the anchored record size.",
            )
        if hashlib.sha256(raw_record).hexdigest() != source.raw_record_digest:
            raise EvidenceRejected(
                "SOURCE_RECORD_DIGEST_MISMATCH",
                "Source record digest does not match its protected raw evidence.",
            )
    if (
        payload.start_ordinal == 0
        and payload.records[0].raw_record_digest != job.first_anchor_digest
    ):
        raise EvidenceRejected(
            "SOURCE_FIRST_ANCHOR_MISMATCH",
            "The first committed source row does not match the immutable anchor.",
        )
    canonical_digest = reconciliation_chunk_digest(payload)
    if canonical_digest != payload.chunk_digest:
        raise EvidenceRejected(
            "CHUNK_DIGEST_MISMATCH", "Chunk digest does not match its canonical source records."
        )
    expected_previous = job.last_chain_digest
    if payload.previous_chain_digest != expected_previous:
        raise EvidenceRejected(
            "CHUNK_CHAIN_DISCONTINUOUS", "Chunk chain does not continue from the committed checkpoint."
        )
    expected_result = reconciliation_chain_digest(
        expected_previous,
        start_ordinal=payload.start_ordinal,
        end_ordinal=payload.end_ordinal,
        chunk_digest=payload.chunk_digest,
    )
    if payload.resulting_chain_digest != expected_result:
        raise EvidenceRejected("CHUNK_CHAIN_RESULT_INVALID", "Resulting chunk chain digest is invalid.")

    existing_source_rows = {
        row.ordinal: row
        for row in session.scalars(
            select(TerminalRecordManifest).where(
                TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
                TerminalRecordManifest.generation == payload.generation,
                TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
                TerminalRecordManifest.canonical_source == True,  # noqa: E712
                TerminalRecordManifest.ordinal >= payload.start_ordinal,
                TerminalRecordManifest.ordinal < payload.end_ordinal,
            )
        ).all()
    }
    # A new generation re-reads history an older generation already holds.
    # Compare before anything is ingested, exactly like a same-epoch re-read:
    # changed bytes go through fresh-read probes and source-change recovery,
    # and a changed derived key holds. An older row that was itself a read of
    # the terminal's unwritten newest slot is not evidence of the record the
    # slot holds now; the new read replaces it in this generation's ledger.
    predecessor = _lineage_predecessor(session, zkt_device_id=job.zkt_device_id, generation=job.terminal_generation,
                                       serial=job.terminal_serial, source_epoch_id=job.source_epoch_id)
    lineage_newest: list[tuple[TerminalRecordManifest, object]] = []
    if predecessor is not None:
        previous = _predecessor_rows(session, predecessor, zkt_device_id=job.zkt_device_id,
                                     start=payload.start_ordinal, stop=payload.end_ordinal)
        previous_newest = newest_slot.ledger_newest_ids(session, previous.values()) if previous else set()
        for source in payload.records:
            prior = previous.get(source.ordinal)
            if prior is None:
                continue
            if prior.raw_record_digest != source.raw_record_digest or prior.record_size != job.record_size:
                if (prior.id in previous_newest and prior.record_size == job.record_size
                        and source.disposition != "RAW_PRESERVED"):
                    lineage_newest.append((prior, source))
                    continue
                _begin_source_divergence(session, job=job, prior=prior, source=source)
                return job, None, False
            if (prior.terminal_record_key != source.terminal_record_key
                    or prior.occurrence_index != source.occurrence_index):
                _safety_hold(
                    session,
                    job,
                    "SOURCE_DERIVED_KEY_DIVERGED",
                    "Raw evidence matched the previous generation's ledger but its derived source key changed; "
                    "scanning stopped fail-closed.",
                )
                return job, None, False
    interpretation_drift_ordinals: set[int] = set()
    # Earlier reads of the terminal's newest slot (see source_newest_slot).
    # A held punch is always one, even once a re-read confirmed its bytes.
    newest_priors = newest_slot.newest_read_ids(session, existing_source_rows.values()) | {
        row.id for row in existing_source_rows.values() if newest_slot.is_held(row)
    }
    newest_ordinal = newest_slot.baseline_newest_ordinal(job)
    settled_priors: dict[int, TerminalRecordManifest] = {}
    reread_states: dict[int, str] = {}
    out_of_order: set[int] = set()
    ordinary: list[tuple[TerminalRecordManifest, object]] = []
    for source in payload.records:
        prior = existing_source_rows.get(source.ordinal)
        if prior is None:
            continue
        if prior.id not in newest_priors or source.disposition == "RAW_PRESERVED":
            # Raw custody and genuine records keep the ordinary comparison.
            ordinary.append((prior, source))
            continue
        # An earlier read of the terminal's newest slot is not evidence of the
        # punch it later holds. This job's own final ordinal may be the newest
        # slot again, so a different read there is kept only as a receipt.
        # Anywhere else this job read the slot while later records existed:
        # different bytes settle it whatever the earlier read delivered, and
        # identical bytes confirm it (a held punch in time order is then
        # settled, so it is ingested). None of these is a source mutation.
        same_bytes = prior.raw_record_digest == source.raw_record_digest
        if source.ordinal == newest_ordinal:
            if same_bytes:
                ordinary.append((prior, source))
            else:
                reread_states[source.ordinal] = newest_slot.REREAD_STATE
            continue
        if not same_bytes:
            settled_priors[source.ordinal] = prior
            continue
        if not newest_slot.same_source_read(prior, source):
            # Identical bytes with another derived key: the ordinary key check holds.
            ordinary.append((prior, source))
            continue
        if not newest_slot.is_held(prior):
            reread_states[source.ordinal] = newest_slot.CONFIRMED_STATE
            ordinary.append((prior, source))
        elif newest_slot.in_time_order(session, job=job, ordinal=source.ordinal, source=source,
                                       records=payload.records):
            settled_priors[source.ordinal] = prior
        else:
            # The terminal really holds these bytes here, but they may be a
            # stale record with another person's identity: keep them excluded.
            reread_states[source.ordinal] = newest_slot.CONFIRMED_STATE
            out_of_order.add(source.ordinal)
    sources_by_ordinal = {source.ordinal: source for source in payload.records}
    settled_pairs = [(prior, sources_by_ordinal[ordinal]) for ordinal, prior in sorted(settled_priors.items())]
    orphans = newest_slot.orphaned_events(
        session, [*settled_pairs, *lineage_newest], records=payload.records) if (settled_pairs or lineage_newest) else {}
    corrected = newest_slot.corrections_by_row(session, list(settled_priors.values())) if settled_priors else {}

    def alert_newest_slot_changes() -> None:
        # Raised even when this chunk is not committed: the bytes ADD took a
        # punch or a correction from were not the slot's record.
        newest_slot.alert_changed(session, connector, job_id=job.job_id, rows=[
            (prior, orphans[prior.id]) for prior, _ in settled_pairs if prior.id in orphans])
        newest_slot.alert_corrected(session, connector, corrected=corrected,
                                    rows=list(settled_priors.values()), job_id=job.job_id)

    for prior, source in ordinary:
        prior_parsed = prior.disposition in {
            "EVENT",
            "BLOCKED_IDENTITY",
            "TERMINAL_DUPLICATE",
        }
        source_parsed = source.disposition in {"EVENT", "BLOCKED_IDENTITY"}
        if prior.raw_record_digest != source.raw_record_digest:
            alert_newest_slot_changes()
            _begin_source_divergence(session, job=job, prior=prior, source=source)
            return job, None, False
        if (
            prior.terminal_record_key != source.terminal_record_key
            or prior.occurrence_index != source.occurrence_index
        ):
            alert_newest_slot_changes()
            _safety_hold(
                session,
                job,
                "SOURCE_DERIVED_KEY_DIVERGED",
                "Raw evidence matched but its derived source key changed; scanning stopped fail-closed.",
            )
            return job, None, False
        if prior_parsed != source_parsed or (
            not prior_parsed and prior.disposition != source.disposition
        ):
            interpretation_drift_ordinals.add(source.ordinal)
            _event(
                session,
                job,
                "SOURCE_INTERPRETATION_DRIFT",
                {
                    "ordinal": source.ordinal,
                    "preserved_disposition": prior.disposition,
                    "observed_disposition": source.disposition,
                    "raw_record_digest": source.raw_record_digest,
                },
            )
    alert_newest_slot_changes()
    if settled_priors:
        block = newest_slot.open_job_block(session, job=job, priors=list(settled_priors.values()))
        if block is not None:
            code, message, details = block
            _safety_hold(session, job, code, message)
            _event(session, job, code, details)
            return job, None, False

    from zk_add.service import ingest_attendance

    newest_rereads = {
        ordinal for ordinal, state in reread_states.items() if state == newest_slot.REREAD_STATE
    }
    # This job's final ordinal read for the first time in its epoch may be the
    # terminal's unwritten newest slot: a punch there that no capture has
    # delivered is held, not ingested, exactly like a tail's newest read.
    held_uids = newest_slot.held_newest_uids(
        session, records=payload.records, newest_ordinal=newest_ordinal,
    ) if (newest_ordinal is not None and newest_ordinal not in existing_source_rows
          and payload.start_ordinal <= newest_ordinal < payload.end_ordinal) else {}
    attendance, retained_elsewhere = _bound_source_attendance(
        session, connector=connector, terminal_serial=job.terminal_serial,
        records=[row for row in payload.records
                 if row.ordinal not in interpretation_drift_ordinals
                 and row.ordinal not in newest_rereads
                 and row.ordinal not in out_of_order
                 and row.ordinal not in held_uids],
    )
    accepted_uids: set[str] = set()
    duplicate_uids: set[str] = set()
    if attendance:
        accepted, duplicates = ingest_attendance(
            session, connector=connector, events=attendance,
            defer_synced_identity_release=True,
        )
        accepted_uids = set(accepted)
        duplicate_uids = set(duplicates)
    session.flush()
    event_uids = [row.event_uid for row in attendance]
    events_by_uid = {
        row.event_uid: row
        for row in session.scalars(
            select(AttendanceEvent).where(AttendanceEvent.event_uid.in_(event_uids))
        ).all()
    } if event_uids else {}
    chunk = ReconciliationChunk(
        job_id=job.id,
        generation=payload.generation,
        sequence=payload.sequence,
        start_ordinal=payload.start_ordinal,
        end_ordinal=payload.end_ordinal,
        record_count=len(payload.records),
        chunk_digest=payload.chunk_digest,
        previous_chain_digest=payload.previous_chain_digest,
        resulting_chain_digest=payload.resulting_chain_digest,
    )
    session.add(chunk)
    session.flush()
    blocked = 0
    blocked_events = []
    quarantined = 0
    terminal_duplicates = 0
    current_terminal_keys = [row.terminal_record_key for row in payload.records]
    seen_terminal_keys = set(
        session.scalars(
            select(TerminalRecordManifest.terminal_record_key).where(
                TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
                TerminalRecordManifest.generation == payload.generation,
                TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
                TerminalRecordManifest.canonical_source == True,  # noqa: E712
                TerminalRecordManifest.ordinal < payload.start_ordinal,
                TerminalRecordManifest.terminal_record_key.in_(current_terminal_keys),
            )
        ).all()
    )
    for ordinal, prior in settled_priors.items():
        # The settled read becomes this ordinal's canonical row below.
        newest_slot.retire(session, prior)
        existing_source_rows.pop(ordinal)
    settled_manifests: dict[int, TerminalRecordManifest] = {}
    reread_receipts: dict[int, TerminalRecordManifest] = {}
    held_manifests: list[TerminalRecordManifest] = []
    raw_manifests = []
    for source in payload.records:
        identity_missing = _source_identity_missing(source)
        held = source.ordinal in held_uids
        event = (events_by_uid.get(source.event.event_uid)
                 if source.event and not identity_missing and not held else None)
        disposition = "IDENTITY_UNRESOLVED" if identity_missing or held else source.disposition
        if event and source.terminal_record_key in seen_terminal_keys:
            disposition = "TERMINAL_DUPLICATE"
        elif event and event.ords_status == "BLOCKED_IDENTITY":
            disposition = "BLOCKED_IDENTITY"
        elif event and disposition == "BLOCKED_IDENTITY" and event.cnic_lookup_hash:
            disposition = "EVENT"
        prior = existing_source_rows.get(source.ordinal)
        if prior is not None:
            # A new interpretation cannot overwrite a previously committed
            # source row, including older accepted/Oracle-confirmed evidence.
            disposition = prior.disposition
        seen_terminal_keys.add(source.terminal_record_key)
        if disposition in {"BLOCKED_IDENTITY", "IDENTITY_UNRESOLVED"}:
            blocked += 1
            blocked_events.append(event)
        if disposition in SOURCE_EXCEPTION_DISPOSITIONS:
            quarantined += 1
        if disposition == "TERMINAL_DUPLICATE":
            terminal_duplicates += 1
        if prior is None:
            manifest = TerminalRecordManifest(
                job_id=job.id,
                chunk_id=chunk.id,
                connector_id=connector.id,
                zkt_device_id=job.zkt_device_id,
                terminal_serial=job.terminal_serial or "unknown",
                generation=payload.generation,
                source_epoch_id=job.source_epoch_id,
                ordinal=source.ordinal,
                source_kind="BASELINE",
                canonical_source=True,
                record_size=job.record_size,
                raw_record_digest=source.raw_record_digest,
                terminal_record_key=source.terminal_record_key,
                occurrence_index=source.occurrence_index,
                attendance_event_id=event.id if event else None,
                disposition=disposition,
                protected_raw_record=encrypt_text(source.raw_record_b64),
                error_code=(SOURCE_MISSING_REFERENCE if identity_missing
                            else newest_slot.HELD_CODE if held else source.error_code),
                raw_timestamp=source.raw_timestamp,
                observed_uid=source.observed_uid,
                observed_user_id=None if identity_missing else source.observed_user_id,
                **(newest_slot.claim_evidence(source, reason=newest_slot.HELD_CODE) if held
                   else _source_claim_evidence(source, identity_missing=identity_missing)),
            )
            session.add(manifest)
            if source.ordinal in settled_priors:
                settled_manifests[source.ordinal] = manifest
            if held:
                held_manifests.append(manifest)
        elif source.ordinal in reread_states:
            reread_receipts[source.ordinal] = newest_slot.reread_receipt(
                job=job, chunk_id=chunk.id, connector=connector, source=source,
            )
            session.add(reread_receipts[source.ordinal])
        if disposition == "RAW_PRESERVED":
            raw_manifests.append(prior if prior is not None else manifest)
    if settled_manifests or reread_receipts or held_manifests:
        session.flush()
    if settled_manifests:
        _event(session, job, newest_slot.SETTLED_STATE, {"chunk_id": chunk.id, "rows": [
            newest_slot.record_settlement(
                session, job=job, chunk_id=chunk.id, prior=settled_priors[ordinal], settled=manifest,
                orphaned_event_id=orphans.get(settled_priors[ordinal].id),
                correction_ids=corrected.get(settled_priors[ordinal].id),
            )
            for ordinal, manifest in sorted(settled_manifests.items())
        ]})
    newest_slot.note_lineage_newest(session, connector, pairs=lineage_newest, job=job)
    # A re-read of this job's own final ordinal that decodes as a punch ADD
    # has not received is evidence of a missed punch, not of an exclusion.
    unreceived = set(newest_slot.unreceived_ordinals(session, connector=connector, records=[
        source for source in payload.records if reread_states.get(source.ordinal) == newest_slot.REREAD_STATE
    ])) if newest_rereads else set()
    for state in (newest_slot.CONFIRMED_STATE, newest_slot.REREAD_STATE):
        rows = [
            {"ordinal": ordinal, "manifest_id": existing_source_rows[ordinal].id,
             "receipt_manifest_id": receipt.id, "raw_record_digest": receipt.raw_record_digest,
             "committed_raw_record_digest": existing_source_rows[ordinal].raw_record_digest,
             **({"punch_unreceived": ordinal in unreceived} if state == newest_slot.REREAD_STATE else {})}
            for ordinal, receipt in sorted(reread_receipts.items()) if reread_states[ordinal] == state
        ]
        if rows:
            _event(session, job, state, {"chunk_id": chunk.id, "rows": rows})
    if out_of_order:
        _event(session, job, newest_slot.OUT_OF_ORDER_STATE, {"chunk_id": chunk.id, "rows": [
            {"ordinal": ordinal, "manifest_id": existing_source_rows[ordinal].id,
             "receipt_manifest_id": reread_receipts[ordinal].id}
            for ordinal in sorted(out_of_order)
        ]})
    if held_manifests:
        _event(session, job, newest_slot.HELD_STATE, {"chunk_id": chunk.id, "rows": [
            {"ordinal": row.ordinal, "manifest_id": row.id} for row in held_manifests]})
    alerted = [
        {"ordinal": ordinal, "generation": job.terminal_generation, "source_epoch_id": job.source_epoch_id,
         "manifest_id": reread_receipts[ordinal].id}
        for ordinal in sorted(unreceived)
    ]
    if alerted:
        newest_slot.alert_unreceived(session, connector, cause=newest_slot.REREAD_SOURCE_KIND,
                                     slots=alerted, details={"job_id": job.job_id})
    if held_manifests:
        newest_slot.alert_unreceived(session, connector, cause=newest_slot.HELD_CAUSE, slots=[
            {"ordinal": row.ordinal, "generation": job.terminal_generation,
             "source_epoch_id": job.source_epoch_id, "manifest_id": row.id}
            for row in held_manifests
        ], details={"job_id": job.job_id})
    if settled_manifests:
        # A settled slot may clear the unreceived-punch alert.
        newest_slot.run_advisory(session, "alert refresh", newest_slot.refresh_alerts, connector=connector)
    from zk_add.zkt_custody_work import attach_source_work
    attach_source_work(session, connector, raw_manifests)
    released = _release_source_synced_attendance(
        session, connector=connector, events=events_by_uid.values()
    )
    blocked -= sum(row is not None and row.id in released for row in blocked_events)
    chunk.accepted_count = len(accepted_uids)
    chunk.already_present_count = len(duplicate_uids)
    chunk.blocked_identity_count = blocked
    chunk.quarantined_count = quarantined
    chunk.raw_preserved_count = len(raw_manifests)
    now = utc_now()
    job.committed_next_ordinal = payload.end_ordinal
    job.scanned_count = payload.end_ordinal
    job.add_durable_count += len(payload.records)
    job.already_present_count += len(duplicate_uids)
    job.terminal_duplicate_count += terminal_duplicates
    job.blocked_identity_count += blocked
    job.quarantined_count += quarantined
    job.raw_preserved_count += len(raw_manifests)
    job.last_chain_digest = payload.resulting_chain_digest
    job.last_progress_at = now
    job.updated_at = now
    job.next_retry_at = None
    if payload.assignment_id is not None:
        job.assignment_accepted_at = job.assignment_accepted_at or now
        job.assignment_heartbeat_at = now
        job.credit_committed_through = payload.end_ordinal
        job.assignment_expires_at = now + timedelta(
            seconds=settings.reconciliation_v2_assignment_seconds
        )
        if job.credit_end_ordinal is not None and payload.end_ordinal >= job.credit_end_ordinal:
            _release_assignment(job)
    job.status = "RUNNING"
    job.phase = "SCANNING_TERMINAL"
    if retained_elsewhere:
        _event(
            session,
            job,
            "SOURCE_REPLAY_RETAINED_ELSEWHERE",
            _retained_elsewhere_details(
                session, retained_elsewhere,
                start_ordinal=payload.start_ordinal, end_ordinal=payload.end_ordinal,
            ),
        )
    _event(
        session,
        job,
        "CHUNK_COMMITTED",
        {
            "start_ordinal": payload.start_ordinal,
            "end_ordinal": payload.end_ordinal,
            "accepted": chunk.accepted_count,
            "already_present": chunk.already_present_count,
            "retained_elsewhere": len({row.id for row in retained_elsewhere}),
            "blocked_identity": blocked,
            "quarantined": quarantined,
            "raw_preserved": len(raw_manifests),
        },
    )
    return job, chunk, False


def apply_reconciliation_assignment_release(
    session: Session,
    *,
    connector: Connector,
    payload: ReconciliationAssignmentReleaseRequest,
) -> ReconciliationJob:
    """Release only transport credit; the committed source checkpoint is immutable."""

    job = _device_job(session, connector, payload.job_id)
    _require_source_epoch(session, connector, job, payload.source_epoch)
    if job.capture_certified_at is not None:
        certificate = job.capture_certificate or {}
        if (payload.generation != job.terminal_generation
                or payload.source_epoch != source_epoch_uuid(session, job)
                or payload.committed_next_ordinal != job.cutoff_count
                or job.committed_next_ordinal != job.cutoff_count
                or job.active_assignment_id is not None
                or not _valid_sealed_evidence(certificate)
                or certificate.get("certified_source_cursor") != job.cutoff_count
                or certificate.get("source_chain_digest") != (job.last_chain_digest or "0" * 64)
                or _assurance_coverage(session, job) is None):
            raise ValueError("Released certified reconciliation credit does not match its committed receipt.")
        # A legacy reader reports a failed transport step after the deliberate
        # negative manifest handoff. Its committed job has no credit to release.
        return job
    _require_runnable(job, payload.generation)
    # A chunk can commit in ADD before the connector receives its ACK.  The
    # connector may then release its credit with the last cursor it knows.
    # ADD's committed cursor remains authoritative; reject only a claimed
    # cursor ahead of durable evidence.
    if payload.committed_next_ordinal > job.committed_next_ordinal:
        raise ValueError("Released reconciliation credit exceeded ADD's durable cursor.")
    if job.active_assignment_id == payload.assignment_id:
        _release_assignment(job)
        now = utc_now()
        if payload.reason == "TRANSIENT_STEP_FAILED":
            delays = (5, 15, 30, 60)
            delay = delays[min(job.auto_retry_count, len(delays) - 1)]
            job.auto_retry_count += 1
            job.phase = "RECOVERING_AFTER_INTERRUPTION"
            job.wait_reason = "TRANSIENT_STEP_RETRY"
            job.next_retry_at = now + timedelta(seconds=delay)
        else:
            job.next_retry_at = now
        job.updated_at = now
        _event(
            session,
            job,
            "ASSIGNMENT_RELEASED",
            {
                "assignment_id": payload.assignment_id,
                "committed_next_ordinal": job.committed_next_ordinal,
                "reported_next_ordinal": payload.committed_next_ordinal,
                "reason": payload.reason,
            },
        )
    return job


# Receipt proofs are bounded independently of the terminal's reported size.
# A larger history stays on hold until a separately bounded verifier exists.
COVERAGE_PROOF_MAX_RECORDS = 200_000
COVERAGE_PROOF_PAGE = 256
RETAINED_COVERAGE_POLICY = "PRESERVE_LONGER_SAME_EPOCH_V1"


def _valid_sealed_evidence(evidence: object) -> bool:
    if not isinstance(evidence, dict) or evidence.get("evidence_algorithm") != "HMAC-SHA256":
        return False
    signature = evidence.get("evidence_signature")
    if not isinstance(signature, str):
        return False
    body = {key: value for key, value in evidence.items()
            if key not in {"evidence_algorithm", "evidence_signature"}}
    return hmac.compare_digest(signature, _sealed_evidence(body)["evidence_signature"])


def _committed_chain_proof(session, statement, *, start, end, previous, final):
    """Check server-committed receipts, not reconstructed mutable attendance.

    Chunk acceptance validates raw bytes and digest, source keys and occurrence
    identity against the canonical epoch before committing this receipt. A
    different chunk layout legitimately has a different resulting chain.
    """
    if not 0 <= start <= end <= COVERAGE_PROOF_MAX_RECORDS:
        raise ValueError("SOURCE_COVERAGE_PROOF_LIMIT")
    cursor, chain, count = start, previous, 0
    proof = hashlib.sha256()
    model = statement.column_descriptions[0]["entity"]
    while cursor < end:
        rows = session.scalars(statement.where(model.start_ordinal >= cursor,
            model.start_ordinal < end).order_by(model.start_ordinal)
            .limit(COVERAGE_PROOF_PAGE)).all()
        if not rows:
            raise ValueError("SOURCE_COVERAGE_CHAIN_GAP")
        for row in rows:
            if (row.start_ordinal != cursor or not cursor < row.end_ordinal <= end
                    or row.record_count != row.end_ordinal - cursor
                    or not 1 <= row.record_count <= 100
                    or row.previous_chain_digest != chain
                    or not re.fullmatch(r"[0-9a-f]{64}", row.chunk_digest or "")
                    or row.committed_at is None
                    or row.resulting_chain_digest != reconciliation_chain_digest(chain,
                        start_ordinal=cursor, end_ordinal=row.end_ordinal,
                        chunk_digest=row.chunk_digest)):
                raise ValueError("SOURCE_COVERAGE_CHAIN_DIVERGED")
            proof.update(json.dumps([row.id, cursor, row.end_ordinal, row.chunk_digest,
                row.previous_chain_digest, row.resulting_chain_digest],
                separators=(",", ":")).encode() + b"\n")
            cursor, chain, count = row.end_ordinal, row.resulting_chain_digest, count + 1
    if (chain or "0" * 64) != final:
        raise ValueError("SOURCE_COVERAGE_CHAIN_ENDPOINT_DIVERGED")
    return {"receipt_count": count, "receipts_sha256": proof.hexdigest()}


def _canonical_inventory_proof(session, job, *, cursor):
    if not 0 <= cursor <= COVERAGE_PROOF_MAX_RECORDS:
        raise ValueError("SOURCE_COVERAGE_PROOF_LIMIT")
    scope = (TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
        TerminalRecordManifest.generation == job.terminal_generation,
        TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
        TerminalRecordManifest.canonical_source == True,  # noqa: E712
        TerminalRecordManifest.ordinal < cursor)
    count, first, last = session.execute(select(func.count(TerminalRecordManifest.id),
        func.min(TerminalRecordManifest.ordinal), func.max(TerminalRecordManifest.ordinal))
        .where(*scope)).one()
    # The unique canonical source-ordinal constraint plus these bounds proves
    # contiguity. Negative ordinals cannot replace an otherwise missing record.
    if count != cursor or (cursor and (first != 0 or last != cursor - 1)):
        raise ValueError("SOURCE_COVERAGE_CANONICAL_GAP")
    after = -1
    proof = hashlib.sha256()
    while after + 1 < cursor:
        rows = session.execute(select(TerminalRecordManifest.ordinal,
            TerminalRecordManifest.connector_id, TerminalRecordManifest.terminal_serial,
            TerminalRecordManifest.record_size, TerminalRecordManifest.raw_record_digest,
            TerminalRecordManifest.terminal_record_key, TerminalRecordManifest.occurrence_index,
            (TerminalRecordManifest.protected_raw_record.is_not(None)
             & (func.length(TerminalRecordManifest.protected_raw_record) > 0)).label("raw_present"))
            .where(*scope, TerminalRecordManifest.ordinal > after)
            .order_by(TerminalRecordManifest.ordinal).limit(COVERAGE_PROOF_PAGE)).all()
        if not rows:
            raise ValueError("SOURCE_COVERAGE_CANONICAL_GAP")
        for row in rows:
            if (row.ordinal != after + 1 or row.connector_id != job.connector_id
                    or row.terminal_serial != job.terminal_serial or row.record_size != job.record_size
                    or not row.raw_present or row.occurrence_index < 1
                    or not re.fullmatch(r"[0-9a-f]{64}", row.raw_record_digest or "")
                    or not re.fullmatch(r"[0-9a-f]{64}", row.terminal_record_key or "")):
                raise ValueError("SOURCE_COVERAGE_CANONICAL_EVIDENCE_MISSING")
            proof.update(json.dumps([row.ordinal, row.raw_record_digest, row.terminal_record_key,
                row.occurrence_index, row.record_size], separators=(",", ":")).encode() + b"\n")
            after = row.ordinal
    return {"record_count": count, "canonical_inventory_sha256": proof.hexdigest()}


def _retained_coverage_proof(session, job, coverage):
    epoch = session.get(TerminalSourceEpoch, job.source_epoch_id) if job.source_epoch_id else None
    prior_job = session.get(ReconciliationJob, coverage.job_id)
    if (epoch is None or epoch.state != "ACTIVE" or epoch.zkt_device_id != job.zkt_device_id
            or epoch.terminal_generation != job.terminal_generation
            or not coverage.active or coverage.source_epoch_id != job.source_epoch_id
            or coverage.terminal_serial != job.terminal_serial
            or coverage.terminal_generation != job.terminal_generation
            or prior_job is None or prior_job.source_epoch_id != job.source_epoch_id
            or prior_job.zkt_device_id != job.zkt_device_id or prior_job.connector_id != job.connector_id
            or prior_job.terminal_serial != job.terminal_serial
            or prior_job.terminal_generation != job.terminal_generation
            or job.record_size not in SOURCE_SIZES or prior_job.record_size != job.record_size):
        raise ValueError("SOURCE_COVERAGE_RETENTION_BINDING_MISMATCH")
    if coverage.source_committed_cursor < job.cutoff_count:
        raise ValueError("SOURCE_COVERAGE_RETENTION_COUNT_REGRESSION")
    evidence = coverage.capture_evidence or {}
    if (not _valid_sealed_evidence(evidence) or evidence != prior_job.capture_certificate
            or evidence.get("job_id") != prior_job.job_id
            or evidence.get("terminal_serial") != job.terminal_serial
            or evidence.get("terminal_generation") != job.terminal_generation
            or evidence.get("certified_source_cursor") != coverage.certified_source_cursor
            or evidence.get("source_chain_digest") != coverage.source_chain_digest
            or prior_job.cutoff_count != coverage.certified_source_cursor):
        raise ValueError("SOURCE_COVERAGE_RETAINED_CERTIFICATE_INVALID")
    short_chain = _committed_chain_proof(session, select(ReconciliationChunk).where(
        ReconciliationChunk.job_id == job.id, ReconciliationChunk.generation == job.terminal_generation),
        start=0, end=job.cutoff_count, previous=None, final=job.last_chain_digest or "0" * 64)
    baseline_chain = _committed_chain_proof(session, select(ReconciliationChunk).where(
        ReconciliationChunk.job_id == prior_job.id, ReconciliationChunk.generation == job.terminal_generation),
        start=0, end=coverage.certified_source_cursor, previous=None, final=coverage.source_chain_digest)
    tail_chain = _committed_chain_proof(session, select(SourceTailChunk).where(
        SourceTailChunk.coverage_id == coverage.id, SourceTailChunk.connector_id == job.connector_id,
        SourceTailChunk.zkt_device_id == job.zkt_device_id, SourceTailChunk.generation == job.terminal_generation),
        start=coverage.certified_source_cursor, end=coverage.source_committed_cursor,
        previous=coverage.source_chain_digest, final=coverage.source_committed_chain_digest)
    inventory = _canonical_inventory_proof(session, job, cursor=coverage.source_committed_cursor)
    return {"policy": RETAINED_COVERAGE_POLICY, "coverage_id": coverage.coverage_id,
        "source_epoch": epoch.epoch_id, "terminal_serial": job.terminal_serial,
        "terminal_generation": job.terminal_generation, "record_size": job.record_size,
        "source_committed_cursor": coverage.source_committed_cursor,
        "source_committed_chain_digest": coverage.source_committed_chain_digest,
        "job_chain": short_chain, "retained_baseline_chain": baseline_chain,
        "retained_tail_chain": tail_chain, "canonical_inventory": inventory}


GENERATION_SUPERSEDE_POLICY = "SUPERSEDE_PREVIOUS_GENERATION_RAW_LINEAGE_V1"
GENERATION_SUPERSEDED = "SUPERSEDED"
GENERATION_PREVIOUS_INVALIDATED = "PREVIOUS_COVERAGE_INVALIDATED"
LINEAGE_SAMPLE = 20
# Each page is one indexed join of two small rows per ordinal: 95k ordinals
# (the largest fleet terminal) take under a hundred round trips.
LINEAGE_PROOF_PAGE = 1000
_DIGEST = re.compile(r"[0-9a-f]{64}")


class _LineageHold(ValueError):
    def __init__(self, code: str, details: dict | None = None):
        super().__init__(code)
        self.code = code
        self.details = details or {}


def _ledger_scope(row, *, zkt_device_id, generation, epoch_id, start, stop):
    return (row.zkt_device_id == zkt_device_id, row.generation == generation,
            row.source_epoch_id == epoch_id, row.canonical_source == True,  # noqa: E712
            row.ordinal >= start, row.ordinal < stop)


def _raw_present(row):
    return (row.protected_raw_record.is_not(None) & (func.length(row.protected_raw_record) > 0))


def _ledger_row_valid(*, serial, connector_id, size, raw, key, occurrence, present, expected_serial,
                      expected_connector, expected_size=None) -> bool:
    """The checks _canonical_inventory_proof applies to one canonical ledger row."""
    return (serial == expected_serial and connector_id == expected_connector and size in SOURCE_SIZES
            and (expected_size is None or size == expected_size) and bool(present)
            and bool(_DIGEST.fullmatch(raw or "")) and bool(_DIGEST.fullmatch(key or ""))
            and occurrence is not None and occurrence >= 1)


def _generation_lineage_proof(session, job, coverage, *, cutoff, latest_count):
    """Compare, read-only, an older generation's ledger with this job's ledger.

    A connector re-onboards (a new generation) while its terminal keeps the
    same history. Every Zone Lite release derives a record's key from the
    terminal serial and raw digest and its occurrence from the ordinal, so a
    terminal record is its ordinal, raw digest, record size, key and
    occurrence. Every canonical source kind is compared, including a recovery
    epoch's RECOVERY_PREFIX rows.

    Holds (_LineageHold) leave everything unchanged: different bytes
    (LINEAGE_DIVERGED), identical bytes with a different key or occurrence
    (KEY_DIVERGED), a fault in this job's own ledger, or the proof bound.
    Otherwise it returns the sealed `superseded_generation` block. Its outcome
    is SUPERSEDED when the older ledger holds every ordinal its coverage
    committed and agrees wherever both hold, or PREVIOUS_COVERAGE_INVALIDATED
    when that coverage fails on its own evidence (no binding to this terminal's
    ledger, missing or malformed rows, or a manifest terminal count below its
    committed cursor). `replay` names the older ledger every later read in
    this job's epoch must still match, and every tail must reach, when the
    terminal re-reads the ordinals after the cutoff.
    """
    epoch = session.get(TerminalSourceEpoch, job.source_epoch_id) if job.source_epoch_id else None
    if (epoch is None or epoch.state != "ACTIVE" or epoch.zkt_device_id != job.zkt_device_id
            or epoch.terminal_generation != job.terminal_generation or not job.terminal_serial
            or job.record_size not in SOURCE_SIZES):
        raise _LineageHold(SOURCE_GENERATION_JOB_EVIDENCE_INVALID, {"reason": "JOB_EPOCH_BINDING"})
    old_cursor = coverage.source_committed_cursor
    if not (0 <= cutoff <= COVERAGE_PROOF_MAX_RECORDS and 0 <= old_cursor <= COVERAGE_PROOF_MAX_RECORDS):
        raise _LineageHold("SOURCE_COVERAGE_PROOF_LIMIT", {"cutoff": cutoff, "previous_committed_cursor": old_cursor,
                                                           "limit": COVERAGE_PROOF_MAX_RECORDS})
    previous = session.get(TerminalSourceEpoch, coverage.source_epoch_id) if coverage.source_epoch_id else None
    prior_job = session.get(ReconciliationJob, coverage.job_id)
    block = {
        "policy": GENERATION_SUPERSEDE_POLICY,
        "coverage_id": coverage.coverage_id,
        "job_id": prior_job.job_id if prior_job is not None else None,
        "terminal_serial": coverage.terminal_serial,
        "terminal_generation": coverage.terminal_generation,
        "source_epoch": previous.epoch_id if previous is not None else None,
        "source_epoch_sequence": previous.sequence if previous is not None else None,
        "certified_source_cursor": coverage.certified_source_cursor,
        "source_chain_digest": coverage.source_chain_digest,
        "source_committed_cursor": old_cursor,
        "source_committed_chain_digest": coverage.source_committed_chain_digest,
        "capture_state": coverage.capture_state,
        "oracle_state": coverage.oracle_state,
        "capture_evidence_signature": (coverage.capture_evidence or {}).get("evidence_signature"),
        "latest_terminal_count": latest_count,
    }
    if (previous is None or previous.id == epoch.id or previous.state != "ACTIVE"
            or previous.zkt_device_id != job.zkt_device_id
            or previous.terminal_generation != coverage.terminal_generation
            or coverage.terminal_serial != job.terminal_serial):
        # Nothing binds that coverage to a ledger of this terminal, so there is
        # nothing to compare: it is retired on its own evidence.
        return {**block, "outcome": GENERATION_PREVIOUS_INVALIDATED, "failure": "PREVIOUS_BINDING_UNPROVEN",
                "lineage": None, "replay": None, "replayed_after_cutoff": 0}
    old, new = aliased(TerminalRecordManifest), aliased(TerminalRecordManifest)
    old_scope = _ledger_scope(old, zkt_device_id=job.zkt_device_id, generation=coverage.terminal_generation,
                              epoch_id=previous.id, start=0, stop=old_cursor)
    new_scope = _ledger_scope(new, zkt_device_id=job.zkt_device_id, generation=job.terminal_generation,
                              epoch_id=epoch.id, start=0, stop=cutoff)
    # The unique canonical-ordinal index plus these bounds proves the job's
    # ledger is contiguous from zero; a negative ordinal fails here.
    count, first, last = session.execute(select(func.count(new.id), func.min(new.ordinal),
        func.max(new.ordinal)).where(*new_scope)).one()
    if count != cutoff or (cutoff and (first != 0 or last != cutoff - 1)):
        raise _LineageHold(SOURCE_GENERATION_JOB_EVIDENCE_INVALID, {"reason": "JOB_LEDGER_GAP"})
    span = min(cutoff, old_cursor)
    lineage = hashlib.sha256()
    compared, unproven, after = 0, [], -1
    # Ordinals the older ledger read as the terminal's unwritten newest slot:
    # their bytes are not the record the slot holds, so a different read in
    # this job's ledger is the slot's record, not a lineage divergence.
    previous_newest = newest_slot.ledger_newest_ordinals(
        session, zkt_device_id=job.zkt_device_id, generation=coverage.terminal_generation,
        epoch_id=previous.id, stop=span) if span else set()
    newest_exempt: list[int] = []
    while after + 1 < span:
        rows = session.execute(select(
            new.ordinal.label("ordinal"), new.raw_record_digest.label("raw"), new.record_size.label("size"),
            new.terminal_record_key.label("key"), new.occurrence_index.label("occurrence"),
            new.terminal_serial.label("serial"), new.connector_id.label("connector_id"),
            _raw_present(new).label("present"), old.ordinal.label("old_ordinal"), old.raw_record_digest.label("old_raw"),
            old.record_size.label("old_size"), old.terminal_record_key.label("old_key"),
            old.occurrence_index.label("old_occurrence"), old.terminal_serial.label("old_serial"),
            old.connector_id.label("old_connector_id"), _raw_present(old).label("old_present"),
        ).select_from(new).outerjoin(old, and_(*old_scope, old.ordinal == new.ordinal))
            .where(*new_scope, new.ordinal > after, new.ordinal < span)
            .order_by(new.ordinal).limit(LINEAGE_PROOF_PAGE)).all()
        if not rows:
            raise _LineageHold(SOURCE_GENERATION_JOB_EVIDENCE_INVALID, {"reason": "JOB_LEDGER_GAP"})
        for row in rows:
            if row.ordinal != after + 1 or not _ledger_row_valid(
                    serial=row.serial, connector_id=row.connector_id, size=row.size, raw=row.raw, key=row.key,
                    occurrence=row.occurrence, present=row.present, expected_serial=job.terminal_serial,
                    expected_connector=job.connector_id, expected_size=job.record_size):
                raise _LineageHold(SOURCE_GENERATION_JOB_EVIDENCE_INVALID,
                                   {"reason": "JOB_LEDGER_EVIDENCE", "ordinal": row.ordinal})
            after = row.ordinal
            if row.old_ordinal is None or not _ledger_row_valid(
                    serial=row.old_serial, connector_id=row.old_connector_id, size=row.old_size, raw=row.old_raw,
                    key=row.old_key, occurrence=row.old_occurrence, present=row.old_present,
                    expected_serial=coverage.terminal_serial, expected_connector=job.connector_id):
                # Nothing durable to compare: the older coverage certified an
                # ordinal ADD cannot show. It is retired below, never trusted.
                unproven.append(row.ordinal)
                continue
            details = {
                "ordinal": row.ordinal, "previous_generation": coverage.terminal_generation,
                "generation": job.terminal_generation, "coverage_id": coverage.coverage_id, "job_id": job.job_id,
                "previous_raw_record_digest": row.old_raw, "raw_record_digest": row.raw,
                "previous_record_size": row.old_size, "record_size": row.size,
            }
            if row.raw != row.old_raw and row.size == row.old_size and row.ordinal in previous_newest:
                newest_exempt.append(row.ordinal)
                lineage.update(json.dumps([row.ordinal, row.raw, row.size, row.key, row.occurrence,
                                           "previous_newest_slot", row.old_raw], separators=(",", ":")).encode()
                               + b"\n")
                continue
            if row.raw != row.old_raw or row.size != row.old_size:
                raise _LineageHold(SOURCE_GENERATION_LINEAGE_DIVERGED, details)
            if (row.key, row.occurrence) != (row.old_key, row.old_occurrence):
                # Identical bytes cannot give another key on any fleet
                # firmware: one of the ledgers is not what its terminal sent.
                raise _LineageHold(SOURCE_GENERATION_KEY_DIVERGED, {
                    **details, "previous_terminal_record_key": row.old_key, "terminal_record_key": row.key,
                    "previous_occurrence_index": row.old_occurrence, "occurrence_index": row.occurrence})
            compared += 1
            lineage.update(json.dumps([row.ordinal, row.raw, row.size, row.key, row.occurrence],
                                      separators=(",", ":")).encode() + b"\n")
    # The tail re-reads the older coverage's ordinals after the cutoff and is
    # compared with them, so that part of its ledger must be sound too.
    replay_unproven, after = 0, span - 1
    while after + 1 < old_cursor:
        rows = session.execute(select(old.ordinal, old.raw_record_digest, old.record_size, old.terminal_record_key,
            old.occurrence_index, old.terminal_serial, old.connector_id, _raw_present(old).label("present"))
            .where(*old_scope, old.ordinal > after).order_by(old.ordinal).limit(LINEAGE_PROOF_PAGE)).all()
        if not rows:
            replay_unproven += old_cursor - after - 1
            break
        for row in rows:
            replay_unproven += row.ordinal - after - 1
            if not _ledger_row_valid(serial=row.terminal_serial, connector_id=row.connector_id,
                    size=row.record_size, raw=row.raw_record_digest, key=row.terminal_record_key,
                    occurrence=row.occurrence_index, present=row.present, expected_serial=coverage.terminal_serial,
                    expected_connector=job.connector_id):
                replay_unproven += 1
            after = row.ordinal
    sealed = {
        "lineage": {"compared_records": compared,
                    "bound_fields": ["ordinal", "raw_record_digest", "record_size", "terminal_record_key",
                                     "occurrence_index"],
                    "lineage_sha256": lineage.hexdigest(),
                    **({"previous_newest_slot_reads": {
                        "count": len(newest_exempt), "first_ordinals": newest_exempt[:LINEAGE_SAMPLE],
                        "rule": "PREVIOUS_READ_WAS_UNWRITTEN_NEWEST_SLOT"}} if newest_exempt else {})},
        # Ordinals the old coverage committed past this cutoff. The terminal
        # re-reads them as this generation's tail and each must match.
        "replayed_after_cutoff": max(0, old_cursor - cutoff),
    }
    # The firmware reads the terminal count just before it sends the manifest.
    # A count below the old committed cursor says the terminal no longer holds
    # ordinals the old coverage certified, so that coverage is never marked as
    # superseded by proof: it is invalidated with a latched CRITICAL alert.
    # The job still certifies only the ledger it proved, and every tail of the
    # new coverage carries a fresh count that must reach `through`, so a
    # terminal that really lost those ordinals fails closed on its first tail
    # before anything from it is ingested. (A manifest replayed after a later
    # tail can carry an older count; the cost is a spurious alert, never
    # custody.)
    count_regressed = latest_count is not None and latest_count < old_cursor
    sealed["terminal_count_below_previous_cursor"] = count_regressed
    replay = {"source_epoch": previous.epoch_id, "through": old_cursor,
              "previous_row_required": not (unproven or replay_unproven)}
    if unproven or replay_unproven:
        return {**block, **sealed, "outcome": GENERATION_PREVIOUS_INVALIDATED, "failure": "PREVIOUS_LEDGER_INCOMPLETE",
                "previous_ledger": {"unproven_below_cutoff": len(unproven), "first_unproven_ordinals":
                                    unproven[:LINEAGE_SAMPLE], "unproven_after_cutoff": replay_unproven},
                "replay": replay}
    if count_regressed:
        return {**block, **sealed, "outcome": GENERATION_PREVIOUS_INVALIDATED,
                "failure": "TERMINAL_ATTENDANCE_COUNT_REGRESSED", "replay": replay}
    return {**block, **sealed, "outcome": GENERATION_SUPERSEDED, "replay": replay}


@dataclass
class _FinalisationPlan:
    hold: str | None = None
    message: str | None = None
    details: dict | None = None
    alert: str | None = None
    retained: ReconciliationCoverage | None = None
    retention: dict | None = None
    predecessor: ReconciliationCoverage | None = None
    superseded: dict | None = None


def _lineage_hold_message(exc: _LineageHold, job, predecessor) -> str:
    previous = predecessor.terminal_generation
    if exc.code == SOURCE_GENERATION_LINEAGE_DIVERGED:
        return (f"The generation {job.terminal_generation} scan read different raw terminal history at ordinal "
                f"{exc.details['ordinal']} than the certified generation {previous} ledger. ADD replaced nothing.")
    if exc.code == SOURCE_GENERATION_KEY_DIVERGED:
        return (f"At ordinal {exc.details['ordinal']} both generations hold identical raw bytes but a different "
                "record key or occurrence, which every Zone Lite release derives identically from the terminal "
                "serial and ordinal. One ledger is not what its terminal sent; ADD replaced nothing.")
    if exc.code == "SOURCE_COVERAGE_PROOF_LIMIT":
        return (f"The generation {previous} ledger is larger than the bounded proof allows "
                f"({COVERAGE_PROOF_MAX_RECORDS} records); ADD replaced nothing.")
    return (f"This job's own generation {job.terminal_generation} source ledger could not be proven "
            f"({exc.details.get('reason', exc.code)}); ADD replaced nothing.")


def _finalisation_plan(session, job, prior_coverages, *, cutoff, latest_count=None) -> _FinalisationPlan:
    """Decide, read-only, how a sealed cutoff relates to the terminal's active coverage.

    Same generation keeps the longer-coverage retention proof unchanged. An
    older generation is compared with this job's ledger first. Newer coverage
    is never replaced by an older generation's job.
    """
    newer = [row for row in prior_coverages if row.terminal_generation > job.terminal_generation]
    if newer:
        return _FinalisationPlan(hold=SOURCE_GENERATION_STALE, message=(
            f"The active source coverage is generation {newer[0].terminal_generation}, newer than this "
            f"job's generation {job.terminal_generation}. ADD never replaces newer coverage with an older "
            "generation."))
    older = [row for row in prior_coverages if row.terminal_generation < job.terminal_generation]
    if older:
        if len(prior_coverages) != 1:
            return _FinalisationPlan(hold="SOURCE_COVERAGE_RETENTION_BINDING_MISMATCH", message=(
                "More than one active source coverage exists; nothing was replaced."))
        predecessor = older[0]
        try:
            superseded = _generation_lineage_proof(session, job, predecessor, cutoff=cutoff,
                                                   latest_count=latest_count)
        except _LineageHold as exc:
            return _FinalisationPlan(
                hold=exc.code, details=exc.details, message=_lineage_hold_message(exc, job, predecessor),
                alert=GENERATION_LINEAGE_ALERT if exc.code in GENERATION_LINEAGE_HOLDS else None)
        return _FinalisationPlan(predecessor=predecessor, superseded=superseded)
    retained = next((row for row in prior_coverages if row.source_committed_cursor >= cutoff), None)
    if retained is None:
        return _FinalisationPlan()
    try:
        retention = _retained_coverage_proof(session, job, retained)
    except ValueError as exc:
        code = str(exc)
        return _FinalisationPlan(hold=code, details={"coverage_id": retained.coverage_id, "job_id": job.job_id},
            alert=None if code in COVERAGE_KEPT_HOLDS else COVERAGE_UNVERIFIED_ALERT, message=(
                "The longer committed source coverage could not be safely retained; its cursor and evidence "
                "remain unchanged."))
    return _FinalisationPlan(retained=retained, retention=retention)


def predicted_finalisation_hold(session, job) -> str | None:
    """The hold a manifest at this job's sealed checkpoint would now produce, read-only.

    None means sealing would certify (or the job is not at its cutoff, where a
    prediction says nothing). Nothing is locked or changed.
    """
    if (job.capture_certified_at is not None or job.cutoff_count is None
            or job.committed_next_ordinal != job.cutoff_count):
        return None
    prior = session.scalars(select(ReconciliationCoverage).where(
        ReconciliationCoverage.zkt_device_id == job.zkt_device_id,
        ReconciliationCoverage.active == True)).all()  # noqa: E712
    return _finalisation_plan(session, job, prior, cutoff=job.cutoff_count).hold


def finalisation_hold_guidance(code: str | None) -> str:
    """What a sealing hold leaves in place, and what Cancel does and does not resolve."""
    if code in COVERAGE_KEPT_HOLDS:
        return ("The live tail and the current source coverage keep custody, and every committed record is kept. "
                "Cancelling is safe.")
    if code == SOURCE_GENERATION_LINEAGE_DIVERGED:
        return ("The current coverage and its live tail keep running, so attendance capture continues, and the "
                f"{GENERATION_LINEAGE_ALERT} alert stays open for a source coverage review. Cancelling keeps them; "
                "a new full reconcile then compares each record with that ledger before ingesting it and confirms "
                "a changed record with fresh terminal reads through ADD's source-change recovery.")
    if code == SOURCE_GENERATION_KEY_DIVERGED:
        return ("The current coverage and its live tail keep running, and the "
                f"{GENERATION_LINEAGE_ALERT} alert stays open. Cancelling keeps them, but a new full reconcile "
                "holds at the same record (SOURCE_DERIVED_KEY_DIVERGED) until both ledgers are reviewed.")
    return ("The current coverage still holds custody and its tail continues, but committed source receipts did not "
            f"verify: the {COVERAGE_UNVERIFIED_ALERT} alert stays open for a source coverage review, and cancelling "
            "this job does not resolve it.")


def _replay_window(block) -> dict | None:
    replay = block.get("replay") if isinstance(block, dict) else None
    return replay if isinstance(replay, dict) and type(replay.get("through")) is int else None


def _lineage_predecessor(session, *, zkt_device_id: int, generation: int, serial: str | None,
                         source_epoch_id: int | None, coverage: ReconciliationCoverage | None = None):
    """The older-generation ledger a read in `generation` must still match, or None.

    An older generation's coverage that is still active has not been replaced
    yet. After a lineage supersede, the replacing coverage's certificate names
    the replaced ledger and the ordinals the terminal re-reads from it. That
    window belongs to the epoch, not to one coverage: every later job and
    coverage in it stays bound, even after the replacing coverage was itself
    replaced or invalidated, until a confirmed source change moves the
    terminal to a new epoch.
    Returns (epoch row id, ledger generation, through ordinal, row required).
    """
    if coverage is None:
        actives = session.scalars(select(ReconciliationCoverage).where(
            ReconciliationCoverage.zkt_device_id == zkt_device_id,
            ReconciliationCoverage.active == True)).all()  # noqa: E712
        older = [row for row in actives if row.terminal_generation < generation
                 and row.terminal_serial == serial and row.source_epoch_id is not None]
        if older:
            return older[0].source_epoch_id, older[0].terminal_generation, older[0].source_committed_cursor, False
    block = (coverage.capture_evidence or {}).get("superseded_generation") if coverage is not None else None
    if _replay_window(block) is None:
        block = None
        # Generation 1 never replaced an older generation; skip the lookup on
        # the fleet's common path.
        if generation > 1 and source_epoch_id is not None:
            for evidence in session.scalars(select(ReconciliationCoverage.capture_evidence).where(
                    ReconciliationCoverage.zkt_device_id == zkt_device_id,
                    ReconciliationCoverage.terminal_generation == generation,
                    ReconciliationCoverage.source_epoch_id == source_epoch_id,
            ).order_by(ReconciliationCoverage.id)):
                candidate = (evidence or {}).get("superseded_generation")
                if _replay_window(candidate) is not None:
                    block = candidate
                    break
    replay = _replay_window(block)
    if replay is None:
        return None
    epoch = session.scalar(select(TerminalSourceEpoch).where(
        TerminalSourceEpoch.epoch_id == replay.get("source_epoch"),
        TerminalSourceEpoch.zkt_device_id == zkt_device_id))
    # A sealed replay window whose ledger is gone compares as all-missing, so a
    # required row fails closed instead of silently skipping the check.
    return (epoch.id if epoch is not None else None, block.get("terminal_generation"), replay["through"],
            replay.get("previous_row_required") is True)


def _predecessor_rows(session, predecessor, *, zkt_device_id: int, start: int, stop: int) -> dict:
    epoch_id, generation, through, _required = predecessor
    if epoch_id is None or start >= min(stop, through):
        return {}
    return {row.ordinal: row for row in session.scalars(select(TerminalRecordManifest).where(
        *_ledger_scope(TerminalRecordManifest, zkt_device_id=zkt_device_id, generation=generation,
                       epoch_id=epoch_id, start=start, stop=min(stop, through))))}


def _assurance_coverage(session, job):
    """Resolve a job's own certificate without lending it another job's tail."""
    certificate = job.capture_certificate or {}
    active = session.scalar(select(ReconciliationCoverage).where(
        ReconciliationCoverage.job_id == job.id, ReconciliationCoverage.active == True))  # noqa: E712
    if active is not None:
        return None if "retained_coverage" in certificate else active
    binding = certificate.get("retained_coverage")
    if not isinstance(binding, dict) or not _valid_sealed_evidence(certificate):
        return None
    if binding.get("policy") != RETAINED_COVERAGE_POLICY:
        return None
    own = session.scalar(select(ReconciliationCoverage).where(
        ReconciliationCoverage.job_id == job.id, ReconciliationCoverage.active == False,  # noqa: E712
        ReconciliationCoverage.invalidated_reason == RETAINED_COVERAGE_POLICY))
    retained = session.scalar(select(ReconciliationCoverage).where(
        ReconciliationCoverage.coverage_id == binding.get("coverage_id"),
        ReconciliationCoverage.active == True))  # noqa: E712
    epoch = session.get(TerminalSourceEpoch, job.source_epoch_id) if job.source_epoch_id else None
    cursor = binding.get("source_committed_cursor")
    if (own is None or own.capture_evidence != certificate or retained is None or epoch is None
            or epoch.state != "ACTIVE" or binding.get("source_epoch") != epoch.epoch_id
            or epoch.zkt_device_id != job.zkt_device_id or epoch.terminal_generation != job.terminal_generation
            or retained.source_epoch_id != job.source_epoch_id or own.source_epoch_id != job.source_epoch_id
            or own.certified_source_cursor != job.cutoff_count or own.source_committed_cursor != job.cutoff_count
            or own.source_chain_digest != (job.last_chain_digest or "0" * 64)
            or own.source_committed_chain_digest != (job.last_chain_digest or "0" * 64)
            or any(row.zkt_device_id != job.zkt_device_id or row.terminal_serial != job.terminal_serial
                   or row.terminal_generation != job.terminal_generation for row in (own, retained))
            or binding.get("terminal_serial") != job.terminal_serial
            or binding.get("terminal_generation") != job.terminal_generation
            or binding.get("record_size") != job.record_size
            or type(cursor) is not int or not job.cutoff_count <= cursor <= retained.source_committed_cursor):
        return None
    try:
        _committed_chain_proof(session, select(SourceTailChunk).where(
            SourceTailChunk.coverage_id == retained.id, SourceTailChunk.connector_id == job.connector_id,
            SourceTailChunk.zkt_device_id == job.zkt_device_id,
            SourceTailChunk.generation == job.terminal_generation),
            start=cursor, end=retained.source_committed_cursor,
            previous=binding.get("source_committed_chain_digest"), final=retained.source_committed_chain_digest)
    except ValueError:
        return None
    return own


def reconciliation_manifest_authority(session, connector, job):
    """Return current source authority when the manifest ACK must not install its cutoff.

    Existing readers install their assignment cutoff on a positive manifest
    ACK. An older certificate is durable, but it does not authorize replacing a
    longer live cursor. The transport sends a matched negative handoff followed
    by this existing authority, never a fabricated successful protocol ACK.
    """
    if job.capture_certified_at is None:
        return None
    coverage = active_coverage(session, connector.zkt_device)
    if (coverage is None or coverage.source_epoch_id != job.source_epoch_id
            or coverage.terminal_serial != job.terminal_serial
            or coverage.terminal_generation != job.terminal_generation):
        raise ValueError("Committed source manifest has no matching current source authority.")
    if (coverage.source_committed_cursor == job.cutoff_count
            and coverage.source_committed_chain_digest == (job.last_chain_digest or "0" * 64)):
        return None
    if coverage.source_committed_cursor < job.cutoff_count:
        raise ValueError("Committed source authority regressed below the manifest cutoff.")
    return coverage_authority_payload(session, coverage)


def coverage_authority_payload(session, coverage: ReconciliationCoverage) -> dict:
    """The JSON-native source_coverage push every Zone Lite generation parses."""
    return {"type": "source_coverage", "coverage_id": coverage.coverage_id,
        "source_epoch_id": coverage.source_epoch_id, "source_epoch": source_epoch_uuid(session, coverage),
        "terminal_serial": coverage.terminal_serial, "terminal_generation": coverage.terminal_generation,
        "certified_source_cursor": coverage.certified_source_cursor,
        "source_chain_digest": coverage.source_chain_digest,
        "source_committed_cursor": coverage.source_committed_cursor,
        "source_committed_chain_digest": coverage.source_committed_chain_digest, "active": True}


def apply_reconciliation_manifest(
    session: Session,
    *,
    connector: Connector,
    payload: ReconciliationManifestRequest,
) -> ReconciliationJob:
    # Match WebSocket ingestion's connector-first ordering for HTTP callers as
    # well. Tail extension and final certification must see one serialized cut.
    session.scalar(select(Connector.id).where(Connector.id == connector.id).with_for_update(key_share=True))
    job = _device_job(session, connector, payload.job_id)
    _require_source_epoch(session, connector, job, payload.source_epoch)
    if job.capture_certified_at is not None:
        if (payload.generation != job.terminal_generation
                or payload.terminal_generation != job.terminal_generation
                or payload.terminal_serial != job.terminal_serial
                or payload.cutoff_count != job.cutoff_count
                or payload.final_chain_digest != (job.last_chain_digest or "0" * 64)
                or payload.latest_terminal_count < payload.cutoff_count
                or not _valid_sealed_evidence(job.capture_certificate)
                or job.capture_certificate.get("certified_source_cursor") != job.cutoff_count
                or job.capture_certificate.get("source_chain_digest") != (job.last_chain_digest or "0" * 64)):
            raise ValueError("Replayed source manifest differs from its committed certificate.")
        # The original response may have been lost, including after Oracle
        # completion or a later tail commit. Return its immutable receipt.
        return job
    _require_runnable(job, payload.generation)
    if (
        job.terminal_serial != payload.terminal_serial
        or job.terminal_generation != payload.terminal_generation
    ):
        return _safety_hold(
            session, job, "TERMINAL_GENERATION_CHANGED", "Terminal generation changed before sealing."
        )
    if payload.latest_terminal_count < payload.cutoff_count:
        return _safety_hold(
            session, job, "TERMINAL_COUNT_REGRESSION", "Terminal count regressed before sealing."
        )
    if (
        job.cutoff_count != payload.cutoff_count
        or job.committed_next_ordinal != payload.cutoff_count
        or (job.last_chain_digest or ("0" * 64)) != payload.final_chain_digest
    ):
        return _safety_hold(
            session,
            job,
            "SOURCE_MANIFEST_INCOMPLETE",
            "Final source manifest does not match the contiguous ADD checkpoint.",
        )
    manifest_count = session.scalar(
        select(func.count(TerminalRecordManifest.id)).where(
            TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
            TerminalRecordManifest.generation == payload.generation,
            TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
            TerminalRecordManifest.canonical_source == True,  # noqa: E712
            TerminalRecordManifest.ordinal < payload.cutoff_count,
        )
    ) or 0
    if manifest_count != payload.cutoff_count:
        return _safety_hold(
            session,
            job,
            "SOURCE_MANIFEST_GAP",
            "ADD does not hold one source-manifest row for every terminal ordinal.",
        )
    prior_coverages = session.scalars(select(ReconciliationCoverage).where(
        ReconciliationCoverage.zkt_device_id == job.zkt_device_id,
        ReconciliationCoverage.active == True).with_for_update()  # noqa: E712
        .execution_options(populate_existing=True)).all()
    plan = _finalisation_plan(session, job, prior_coverages, cutoff=payload.cutoff_count,
                              latest_count=payload.latest_terminal_count)
    if plan.hold is not None:
        if plan.alert is not None:
            # The hold says something against the active coverage; Cancel
            # clears the job, so the signal must outlive it.
            _event(session, job, plan.hold, plan.details or {})
            from zk_add.service import upsert_alert
            upsert_alert(session, connector, code=plan.alert, severity="CRITICAL", message=plan.message,
                details={"failure_category": plan.hold, "job_id": job.job_id, **(plan.details or {})})
        return _safety_hold(session, job, plan.hold, plan.message)
    retained, retention, superseded = plan.retained, plan.retention, plan.superseded
    now = utc_now()
    # The final ordinal may have been read as the terminal's unwritten newest
    # slot. The certificate names it: no read of its eventual punch backs it.
    unconfirmed_newest = newest_slot.unconfirmed_newest_ordinals(session, job)
    evidence = _sealed_evidence({
        "job_id": job.job_id,
        "terminal_serial": job.terminal_serial,
        "terminal_generation": job.terminal_generation,
        "certified_source_cursor": payload.cutoff_count,
        "source_chain_digest": payload.final_chain_digest,
        "blocked_identity": job.blocked_identity_count,
        "quarantined": job.quarantined_count,
        "raw_preserved": job.raw_preserved_count,
        "terminal_duplicates": job.terminal_duplicate_count,
        "firmware_version": job.firmware_version,
        "certified_at": now.isoformat(),
        **({"retained_coverage": retention} if retention is not None else {}),
        **({"superseded_generation": superseded} if superseded is not None else {}),
        **({"unconfirmed_newest_ordinals": unconfirmed_newest} if unconfirmed_newest else {}),
    })
    capture_state = (
        "SOURCE_CAPTURE_CERTIFIED_RAW_PENDING"
        if job.raw_preserved_count else
        "SOURCE_CAPTURE_CERTIFIED_WITH_EXCEPTIONS"
        if job.blocked_identity_count or job.quarantined_count
        else "SOURCE_CAPTURE_CERTIFIED"
    )
    if retained is None:
        for prior in prior_coverages:
            if plan.predecessor is not None and prior.id == plan.predecessor.id:
                continue
            prior.active = False
            prior.invalidated_reason = "SUPERSEDED_BY_NEW_SOURCE_CERTIFICATE"
            prior.invalidated_at = now
            prior.updated_at = now
    if plan.predecessor is not None:
        _retire_previous_generation(session, connector=connector, job=job, coverage=plan.predecessor,
                                    sealed=superseded, cutoff=payload.cutoff_count, now=now)
    coverage = ReconciliationCoverage(
        zkt_device_id=job.zkt_device_id,
        job_id=job.id,
        source_epoch_id=job.source_epoch_id,
        terminal_serial=job.terminal_serial or "unknown",
        terminal_generation=job.terminal_generation,
        certified_source_cursor=payload.cutoff_count,
        source_chain_digest=payload.final_chain_digest,
        source_committed_cursor=payload.cutoff_count,
        source_committed_chain_digest=payload.final_chain_digest,
        tail_exception_count=0,
        raw_preserved_count=job.raw_preserved_count,
        capture_state=capture_state,
        oracle_state="ORACLE_MEMBERSHIP_PENDING",
        capture_evidence=evidence,
        active=retained is None,
        invalidated_reason=RETAINED_COVERAGE_POLICY if retained is not None else None,
    )
    session.add(coverage)
    job.latest_terminal_count = payload.latest_terminal_count
    job.capture_certificate = evidence
    job.capture_certified_at = now
    job.phase = (
        "WAITING_FOR_IDENTITY"
        if job.blocked_identity_count or job.quarantined_count
        else "DRAINING_ORDS"
    )
    # Assurance owns the source-review hold so the first sealed response is
    # actionable rather than inheriting a generic pre-capture wait reason.
    job.status = "RUNNING"
    job.wait_reason = None
    job.error_code = None
    job.error_message = None
    job.last_progress_at = now
    job.updated_at = now
    job.next_retry_at = None
    _release_assignment(job)
    _event(session, job, capture_state, evidence)
    # Production sessions disable autoflush. The assurance lookup and transport
    # handoff must see the certificate created in this same transaction.
    session.flush()
    return refresh_reconciliation_assurance(session, job)


def _retire_previous_generation(session, *, connector, job, coverage, sealed, cutoff, now) -> None:
    """Retire the older generation's coverage in the transaction that certifies its replacement."""
    proven = sealed["outcome"] == GENERATION_SUPERSEDED
    if proven:
        # Its rows stay as immutable evidence; only new tails are refused, and
        # the device is answered with the current coverage.
        coverage.active = False
        coverage.invalidated_reason = GENERATION_SUPERSEDED_REASON
        coverage.invalidated_at = now
        coverage.updated_at = now
        previous_epoch = session.get(TerminalSourceEpoch, coverage.source_epoch_id)
        previous_epoch.state = "SUPERSEDED"
        previous_epoch.superseded_at = now
        previous_epoch.updated_at = now
    else:
        # That coverage failed on its own evidence. Retire it the way a tail
        # divergence does: latched CRITICAL alert, its job INVALIDATED. This
        # job's coverage stands on its own complete ledger.
        if sealed["failure"] == "TERMINAL_ATTENDANCE_COUNT_REGRESSED":
            message = (f"The terminal reported {sealed['latest_terminal_count']} attendance records, fewer than the "
                       f"{coverage.source_committed_cursor} its generation {coverage.terminal_generation} source "
                       f"coverage {coverage.coverage_id} committed. That coverage was invalidated while generation "
                       f"{job.terminal_generation} job {job.job_id} certified the {cutoff} records it proved; "
                       "tails must still match the older ledger and reach its committed cursor.")
        else:
            message = (f"Generation {coverage.terminal_generation} source coverage {coverage.coverage_id} could not "
                       f"be proven against this terminal's ledger ({sealed['failure']}) and was invalidated while "
                       f"generation {job.terminal_generation} job {job.job_id} certified its own complete ledger.")
        _invalidate_tail_coverage(session, connector=connector, coverage=coverage, code=sealed["failure"],
                                  message=message)
    _event(session, job, "SOURCE_GENERATION_SUPERSEDED" if proven else "SOURCE_GENERATION_PREVIOUS_INVALIDATED",
           sealed)
    append_audit(
        session,
        actor="system:source-generation",
        action="SOURCE_COVERAGE_GENERATION_SUPERSEDED" if proven else "SOURCE_COVERAGE_GENERATION_INVALIDATED",
        target_type="reconciliation_coverage",
        target_id=coverage.coverage_id,
        outcome=GENERATION_SUPERSEDED_REASON if proven else sealed["failure"],
        before={"active": True, "terminal_generation": coverage.terminal_generation,
                "source_epoch": sealed["source_epoch"], "source_committed_cursor": coverage.source_committed_cursor},
        after={"job_id": job.job_id, "terminal_generation": job.terminal_generation,
               "certified_source_cursor": cutoff,
               "lineage_sha256": (sealed.get("lineage") or {}).get("lineage_sha256")},
    )


def _invalidate_tail_coverage(
    session: Session,
    *,
    connector: Connector,
    coverage: ReconciliationCoverage,
    code: str,
    message: str,
) -> None:
    """Persist a source-evidence divergence instead of losing it to rollback."""

    now = utc_now()
    coverage.active = False
    coverage.capture_state = "SOURCE_COVERAGE_INVALIDATED"
    coverage.invalidated_reason = code
    coverage.invalidated_at = now
    coverage.updated_at = now
    job = session.get(ReconciliationJob, coverage.job_id)
    if job is not None:
        job.status = "INVALIDATED"
        job.phase = "WAITING_FOR_SAFE_WINDOW"
        job.wait_reason = code
        job.error_code = code
        job.error_message = message
        job.updated_at = now
        _event(session, job, "COVERAGE_INVALIDATED", {"reason": code})
    from zk_add.service import upsert_alert

    upsert_alert(
        session,
        connector,
        code="ADD_SOURCE_COVERAGE_INVALIDATED",
        severity="CRITICAL",
        message=message,
        details={"failure_category": code},
    )


def _stale_generation_tail(session, zkt, coverage, payload) -> bool:
    """A tail from this terminal in an older generation than ADD's active coverage.

    The device has not applied ADD's newer certificate yet (a tail already in
    flight, or a lost manifest ACK). A supplied epoch must be one of this
    terminal's epochs in that older generation; anything else keeps the
    ordinary epoch rejection.
    """
    if (payload.terminal_serial != coverage.terminal_serial
            or not 1 <= payload.terminal_generation < coverage.terminal_generation):
        return False
    if payload.source_epoch is None:
        return True
    return session.scalar(select(TerminalSourceEpoch.id).where(
        TerminalSourceEpoch.epoch_id == payload.source_epoch,
        TerminalSourceEpoch.zkt_device_id == zkt.id,
        TerminalSourceEpoch.terminal_generation == payload.terminal_generation,
    ).limit(1)) is not None


STALE_TAIL_ALERT_AFTER = timedelta(minutes=10)


def _note_stale_generation_tail(session, *, connector, coverage, payload) -> None:
    """Escalate a device that keeps tailing a retired generation.

    One late tail is expected (in flight during the supersede, or a lost ACK)
    and the pushed coverage fixes it. Tails that keep coming mean the device
    cannot adopt it (for example ADD_SOURCE_COVERAGE_DEFERRED on a storage
    fault); tail custody has then stopped, so ADD raises a non-degrading alert
    once that lasts STALE_TAIL_ALERT_AFTER. The first stale tail since the
    coverage last advanced is recorded once, idempotently.
    """
    job = session.get(ReconciliationJob, coverage.job_id)
    if job is None:
        return
    key = (f"stale-tail:{coverage.coverage_id}:{payload.terminal_generation}:"
           f"{coverage.source_committed_cursor}")
    first = session.scalar(select(ReconciliationEvent).where(
        ReconciliationEvent.job_id == job.id, ReconciliationEvent.idempotency_key == key))
    details = {"coverage_id": coverage.coverage_id, "coverage_generation": coverage.terminal_generation,
               "tail_generation": payload.terminal_generation, "start_ordinal": payload.start_ordinal,
               "source_committed_cursor": coverage.source_committed_cursor}
    if first is None:
        _event(session, job, SOURCE_TAIL_STALE_GENERATION, details, idempotency_key=key)
        return
    since = ensure_utc(first.created_at)
    if utc_now() - since < STALE_TAIL_ALERT_AFTER:
        return
    from zk_add.service import upsert_alert
    upsert_alert(session, connector, code="ADD_SOURCE_TAIL_STALE_GENERATION", severity="HIGH", message=(
        f"The device has kept sending generation {payload.terminal_generation} tails since {since.isoformat()} "
        f"and has not adopted ADD's generation {coverage.terminal_generation} coverage, so tail custody has "
        "stopped. Check its storage diagnostics and source coverage log."),
        details={"failure_category": SOURCE_TAIL_STALE_GENERATION, "first_stale_at": since.isoformat(), **details})


def apply_source_tail_chunk(
    session: Session,
    *,
    connector: Connector,
    payload: SourceTailChunkRequest,
) -> tuple[ReconciliationCoverage, SourceTailChunk | None, bool, str | None]:
    """Atomically commit a contiguous terminal tail, including poison rows.

    The caller must send an ACK only after the surrounding transaction commits.
    Content dispositions never fail the batch; only evidence/cursor divergence
    invalidates source coverage.
    """

    session.scalar(select(Connector.id).where(Connector.id == connector.id).with_for_update(key_share=True))
    zkt = connector.zkt_device
    if zkt is None:
        raise ValueError("Connector has no assigned ZKT terminal.")
    coverage = session.scalar(
        select(ReconciliationCoverage)
        .where(
            ReconciliationCoverage.zkt_device_id == zkt.id,
            ReconciliationCoverage.active == True,  # noqa: E712
        )
        .with_for_update().execution_options(populate_existing=True)
    )
    if coverage is None:
        raise ValueError("Terminal has no active certified source coverage.")
    if _stale_generation_tail(session, zkt, coverage, payload):
        # Checked before the epoch: a late tail carries its retired epoch. It
        # is not a terminal change and not a rejected message: nothing is
        # committed, the newer coverage stays, and the transport answers with
        # a structured error plus that coverage for the device to adopt.
        _note_stale_generation_tail(session, connector=connector, coverage=coverage, payload=payload)
        return coverage, None, False, SOURCE_TAIL_STALE_GENERATION
    _require_source_epoch(session, connector, coverage, payload.source_epoch)

    def invalidate(code: str, message: str):
        _invalidate_tail_coverage(
            session,
            connector=connector,
            coverage=coverage,
            code=code,
            message=message,
        )
        return coverage, None, False, code

    if (
        payload.terminal_serial != coverage.terminal_serial
        or payload.terminal_generation != coverage.terminal_generation
    ):
        return invalidate(
            "SOURCE_TAIL_GENERATION_DIVERGED",
            "Terminal identity changed while extending certified source coverage.",
        )
    committed_cursor = coverage.source_committed_cursor
    committed_chain = coverage.source_committed_chain_digest
    existing = session.scalar(
        select(SourceTailChunk).where(
            SourceTailChunk.coverage_id == coverage.id,
            SourceTailChunk.generation == payload.terminal_generation,
            SourceTailChunk.start_ordinal == payload.start_ordinal,
        )
    )
    if existing is not None:
        if (
            existing.end_ordinal != payload.end_ordinal
            or existing.chunk_digest != payload.chunk_digest
            or existing.resulting_chain_digest != payload.resulting_chain_digest
            or (existing.raw_preserved_count and reconciliation_chunk_digest(payload) != payload.chunk_digest)
        ):
            # A rewound reader re-reads committed ordinals. Only a change
            # outside unsettled newest-slot reads is a source divergence; the
            # replay itself never changes a committed row.
            code = newest_slot.judge_tail_replay(
                session, connector=connector, coverage=coverage, existing=existing, payload=payload,
            )
            if code is None:
                return coverage, None, False, newest_slot.REPLAY_SUPERSEDED_CODE
            return invalidate(
                code,
                "A replayed terminal tail range no longer matched its committed evidence.",
            )
        return coverage, existing, True, None
    _require_raw_custody(connector, payload.records)
    if payload.latest_terminal_count < committed_cursor:
        return invalidate(
            "SOURCE_TAIL_COUNT_REGRESSION",
            "Terminal attendance count regressed below ADD's committed source cursor.",
        )
    if payload.start_ordinal != committed_cursor:
        return invalidate(
            "SOURCE_TAIL_CURSOR_DIVERGED",
            "Terminal tail did not begin at ADD's exact committed source cursor.",
        )
    for source in payload.records:
        try:
            raw_record = base64.b64decode(source.raw_record_b64, validate=True)
        except (binascii.Error, ValueError):
            return invalidate(
                "SOURCE_TAIL_EVIDENCE_INVALID",
                "Terminal tail contained invalid protected source evidence.",
            )
        if (
            len(raw_record) != payload.record_size
            or hashlib.sha256(raw_record).hexdigest() != source.raw_record_digest
        ):
            return invalidate(
                "SOURCE_TAIL_EVIDENCE_INVALID",
                "Terminal tail raw evidence did not match its declared record layout or digest.",
            )
    canonical_digest = reconciliation_chunk_digest(payload)
    if canonical_digest != payload.chunk_digest:
        return invalidate(
            "SOURCE_TAIL_CHUNK_DIGEST_DIVERGED",
            "Terminal tail canonical digest did not match its source records.",
        )
    if payload.previous_chain_digest != committed_chain:
        return invalidate(
            "SOURCE_TAIL_CHAIN_DIVERGED",
            "Terminal tail did not continue from ADD's committed source chain.",
        )
    expected_result = reconciliation_chain_digest(
        committed_chain,
        start_ordinal=payload.start_ordinal,
        end_ordinal=payload.end_ordinal,
        chunk_digest=payload.chunk_digest,
    )
    if payload.resulting_chain_digest != expected_result:
        return invalidate(
            "SOURCE_TAIL_CHAIN_DIVERGED",
            "Terminal tail resulting chain digest was invalid.",
        )

    predecessor = _lineage_predecessor(session, zkt_device_id=zkt.id, generation=coverage.terminal_generation,
                                       serial=coverage.terminal_serial, source_epoch_id=coverage.source_epoch_id,
                                       coverage=coverage)
    lineage_newest: list = []
    if predecessor is not None:
        # After a generation supersede the terminal re-reads, as this tail,
        # ordinals the replaced generation already committed. Each must be the
        # record ADD holds; nothing that differs is ingested.
        through, required = predecessor[2], predecessor[3]
        if payload.latest_terminal_count < through:
            return invalidate(
                "SOURCE_TAIL_COUNT_REGRESSION",
                f"Terminal attendance count {payload.latest_terminal_count} regressed below the committed cursor "
                f"{through} of the generation {predecessor[1]} coverage this coverage replaced.",
            )
        previous = _predecessor_rows(session, predecessor, zkt_device_id=zkt.id,
                                     start=payload.start_ordinal, stop=payload.end_ordinal)
        previous_newest = newest_slot.ledger_newest_ids(session, previous.values()) if previous else set()
        for source in payload.records:
            if source.ordinal >= through:
                break
            prior = previous.get(source.ordinal)
            if prior is None and not required:
                continue
            if (prior is not None and prior.id in previous_newest
                    and prior.raw_record_digest != source.raw_record_digest
                    and prior.record_size == payload.record_size and source.disposition != "RAW_PRESERVED"):
                # The replaced ledger read this ordinal as the terminal's
                # unwritten newest slot; this read holds the slot's record.
                lineage_newest.append((prior, source))
                continue
            if prior is None or (prior.raw_record_digest, prior.record_size, prior.terminal_record_key,
                                 prior.occurrence_index) != (source.raw_record_digest, payload.record_size,
                                                             source.terminal_record_key, source.occurrence_index):
                return invalidate(
                    SOURCE_TAIL_LINEAGE_DIVERGED,
                    f"The terminal re-read ordinal {source.ordinal} with different source evidence than the "
                    f"generation {predecessor[1]} ledger this coverage replaced; nothing from this tail was "
                    "ingested.",
                )

    from zk_add.service import ingest_attendance, resolve_alert, upsert_alert

    # The read of the terminal's newest slot may precede the terminal writing
    # it: a punch there that no capture has delivered is held, not ingested.
    held_uids = newest_slot.held_newest_uids(
        session, records=payload.records, newest_ordinal=payload.latest_terminal_count - 1,
    )
    attendance, retained_elsewhere = _bound_source_attendance(
        session, connector=connector, terminal_serial=coverage.terminal_serial,
        records=payload.records, link_retained_elsewhere=False,
    )
    if retained_elsewhere:
        # Tail ordinals follow the certified cutoff, so they were read after
        # this terminal moved here. Another connector owning one of them means
        # a second reader, not a moved terminal.
        return invalidate(
            "SOURCE_TAIL_FOREIGN_OWNER",
            "Terminal tail replayed punches another connector owns; a second reader may share this terminal.",
        )
    if held_uids:
        attendance = [row for row in attendance if row.event_uid not in set(held_uids.values())]
    if attendance:
        ingest_attendance(
            session, connector=connector, events=attendance,
            defer_synced_identity_release=True,
        )
    session.flush()
    event_uids = [row.event_uid for row in attendance]
    events_by_uid = (
        {
            row.event_uid: row
            for row in session.scalars(
                select(AttendanceEvent).where(AttendanceEvent.event_uid.in_(event_uids))
            ).all()
        }
        if event_uids
        else {}
    )
    chunk = SourceTailChunk(
        coverage_id=coverage.id,
        connector_id=connector.id,
        zkt_device_id=zkt.id,
        generation=payload.terminal_generation,
        start_ordinal=payload.start_ordinal,
        end_ordinal=payload.end_ordinal,
        latest_terminal_count=payload.latest_terminal_count,
        record_count=len(payload.records),
        chunk_digest=payload.chunk_digest,
        previous_chain_digest=payload.previous_chain_digest,
        resulting_chain_digest=payload.resulting_chain_digest,
    )
    session.add(chunk)
    session.flush()
    blocked = 0
    blocked_events = []
    exceptions = 0
    event_count = 0
    current_terminal_keys = [row.terminal_record_key for row in payload.records]
    seen_terminal_keys = set(
        session.scalars(
            select(TerminalRecordManifest.terminal_record_key).where(
                TerminalRecordManifest.zkt_device_id == zkt.id,
                TerminalRecordManifest.generation == payload.terminal_generation,
                TerminalRecordManifest.source_epoch_id == coverage.source_epoch_id,
                TerminalRecordManifest.canonical_source == True,  # noqa: E712
                TerminalRecordManifest.ordinal < payload.start_ordinal,
                TerminalRecordManifest.terminal_record_key.in_(current_terminal_keys),
            )
        ).all()
    )
    raw_manifests = []
    held_manifests = []
    for source in payload.records:
        identity_missing = _source_identity_missing(source)
        held = source.ordinal in held_uids
        event = (events_by_uid.get(source.event.event_uid)
                 if source.event and not identity_missing and not held else None)
        disposition = "IDENTITY_UNRESOLVED" if identity_missing or held else source.disposition
        if event is not None:
            event_count += 1
            if source.terminal_record_key in seen_terminal_keys:
                disposition = "TERMINAL_DUPLICATE"
            elif event.ords_status == "BLOCKED_IDENTITY":
                disposition = "BLOCKED_IDENTITY"
            elif disposition == "BLOCKED_IDENTITY" and event.cnic_lookup_hash:
                disposition = "EVENT"
        seen_terminal_keys.add(source.terminal_record_key)
        if disposition in {"BLOCKED_IDENTITY", "IDENTITY_UNRESOLVED"}:
            blocked += 1
            blocked_events.append(event)
        if disposition in SOURCE_EXCEPTION_DISPOSITIONS:
            exceptions += 1
        manifest = TerminalRecordManifest(
                job_id=None,
                chunk_id=None,
                connector_id=connector.id,
                zkt_device_id=zkt.id,
                terminal_serial=coverage.terminal_serial,
                generation=payload.terminal_generation,
                source_epoch_id=coverage.source_epoch_id,
                ordinal=source.ordinal,
                source_kind="TAIL",
                canonical_source=True,
                record_size=payload.record_size,
                raw_record_digest=source.raw_record_digest,
                terminal_record_key=source.terminal_record_key,
                occurrence_index=source.occurrence_index,
                attendance_event_id=event.id if event else None,
                disposition=disposition,
                protected_raw_record=encrypt_text(source.raw_record_b64),
                error_code=(SOURCE_MISSING_REFERENCE if identity_missing
                            else newest_slot.HELD_CODE if held else source.error_code),
                raw_timestamp=source.raw_timestamp,
                observed_uid=source.observed_uid,
                observed_user_id=None if identity_missing else source.observed_user_id,
                **(newest_slot.claim_evidence(source, reason=newest_slot.HELD_CODE) if held
                   else _source_claim_evidence(source, identity_missing=identity_missing)),
        )
        session.add(manifest)
        if disposition == "RAW_PRESERVED":
            raw_manifests.append(manifest)
        if held:
            held_manifests.append(manifest)
    from zk_add.zkt_custody_work import attach_source_work
    attach_source_work(session, connector, raw_manifests)
    released = _release_source_synced_attendance(
        session, connector=connector, events=events_by_uid.values()
    )
    blocked -= sum(row is not None and row.id in released for row in blocked_events)
    chunk.event_count = event_count
    chunk.blocked_identity_count = blocked
    chunk.exception_count = exceptions
    chunk.raw_preserved_count = len(raw_manifests)
    now = utc_now()
    coverage.source_committed_cursor = payload.end_ordinal
    coverage.source_committed_chain_digest = payload.resulting_chain_digest
    # A tail in the coverage's own generation proves the device adopted it.
    resolve_alert(session, connector, code=STALE_TAIL_ALERT,
                  resolution={"kind": "CURRENT_GENERATION_TAIL_COMMITTED", "end_ordinal": payload.end_ordinal},
                  touch_last_seen=False)
    coverage.tail_exception_count += exceptions
    coverage.raw_preserved_count += len(raw_manifests)
    coverage.tail_last_committed_at = now
    coverage.updated_at = now
    if raw_manifests:
        coverage.capture_state = "SOURCE_CAPTURE_CERTIFIED_RAW_PENDING"
        coverage.oracle_state = "ORACLE_SOURCE_INTERPRETATION_PENDING"
        coverage.oracle_certified_at = None
    session.flush()
    if held_manifests:
        newest_slot.alert_unreceived(session, connector, cause=newest_slot.HELD_CAUSE, slots=[
            {"ordinal": row.ordinal, "generation": payload.terminal_generation,
             "source_epoch_id": coverage.source_epoch_id, "manifest_id": row.id}
            for row in held_manifests
        ], details={"coverage_id": coverage.coverage_id})
    newest_slot.note_lineage_newest(session, connector, pairs=lineage_newest, coverage=coverage)
    # The terminal has written the slot the previous read saw as its newest.
    newest_slot.run_advisory(session, "filled-slot", newest_slot.note_filled_newest_slot,
                             connector=connector, coverage=coverage, payload=payload)
    if exceptions:
        coverage.capture_state = "SOURCE_CAPTURE_CERTIFIED_WITH_EXCEPTIONS"
        upsert_alert(
            session,
            connector,
            code="TERMINAL_SOURCE_EXCEPTION",
            severity="HIGH",
            message=(
                "ADD preserved terminal source exceptions and safely "
                "continued reconciliation."
            ),
            details={
                "failure_category": "TERMINAL_SOURCE_EXCEPTION",
                "exception_count": coverage.tail_exception_count,
                "last_start_ordinal": payload.start_ordinal,
                "last_end_ordinal": payload.end_ordinal,
                "inspector_path": (
                    "/reconciliation?tab=source-exceptions&device_id="
                    f"{connector.connector_id}"
                ),
            },
        )
    return coverage, chunk, False, None


def source_exception_assurance(
    session: Session, job: ReconciliationJob
) -> dict:
    """Derive the immutable source-exception review gate for one certified job."""
    empty = {
        "total": 0,
        "reviewed": 0,
        "corrected": 0,
        "open": 0,
        "invalid_time": 0,
        "malformed": 0,
        "identity_unresolved": 0,
        "identity_unresolved_open": 0,
        "raw_preserved": 0,
        "raw_interpretation_open": 0,
        "state": "NONE",
        "cohort_digest": None,
        "review_evidence_digest": None,
        "review_ids": [],
        "correction_ids": [],
        "newest_held": 0,
        "newest_punch_unreceived": 0,
        "newest_received_event_ids": [],
    }
    if not (job.quarantined_count or job.raw_preserved_count):
        if (job.capture_certified_at is not None
                and "retained_coverage" in (job.capture_certificate or {})
                and _assurance_coverage(session, job) is None):
            return {**empty, "state": "SCOPE_MISMATCH",
                    "mismatch_reasons": ["RETAINED_COVERAGE_BINDING_INVALID"]}
        if job.capture_certified_at is None or not job.cutoff_count:
            return empty
        # No exception cohort, but this job's re-read of its own final ordinal
        # or a tail replay may still show a punch ADD has not received.
        newest = newest_slot.newest_evidence(session, job, [])
        if not (newest["pending_ordinals"] or newest["received_event_ids"]):
            return empty
        return {
            **empty,
            "newest_punch_unreceived": len(newest["pending_ordinals"]),
            "newest_received_event_ids": sorted(newest["received_event_ids"]),
            "state": newest_slot.PUNCH_PENDING_STATE if newest["pending_ordinals"] else "NONE",
        }

    cutoff = job.cutoff_count or 0
    manifests = session.scalars(
        select(TerminalRecordManifest)
        .where(
            TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
            TerminalRecordManifest.generation == job.terminal_generation,
            TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
            TerminalRecordManifest.canonical_source == True,  # noqa: E712
            TerminalRecordManifest.ordinal < cutoff,
            TerminalRecordManifest.disposition.in_(SOURCE_EXCEPTION_DISPOSITIONS | {"RAW_PRESERVED"}),
        )
        .order_by(TerminalRecordManifest.ordinal.asc(), TerminalRecordManifest.id.asc())
    ).all()
    # A later job may settle this job's final ordinal; the sealed cohort keeps
    # the row this job certified and reviewed.
    manifests = newest_slot.sealed_cohort(
        session, job, manifests, dispositions=SOURCE_EXCEPTION_DISPOSITIONS | {"RAW_PRESERVED"},
    )
    manifest_ids = [row.id for row in manifests]
    earliest_reviews: dict[int, TerminalRecordReview] = {}
    if manifest_ids:
        for review in session.scalars(
            select(TerminalRecordReview)
            .where(
                TerminalRecordReview.manifest_id.in_(manifest_ids),
                TerminalRecordReview.state == "REVIEWED",
            )
            .order_by(TerminalRecordReview.id.asc())
        ).all():
            earliest_reviews.setdefault(review.manifest_id, review)

    invalid_time = sum(row.disposition == "INVALID_TIME" for row in manifests)
    malformed = sum(row.disposition == "MALFORMED" for row in manifests)
    # Held newest-slot punches resolve once ADD accounts for their slot;
    # slots with evidence of a punch ADD has not received cannot be excluded
    # by a review or a correction. A held punch a reconcile confirmed out of
    # time order is an ordinary reviewable exception.
    newest = newest_slot.newest_evidence(session, job, manifests)
    held_ids, pending_ids = newest["held"], newest["pending_ids"]
    pending_ordinals, newest_events = newest["pending_ordinals"], newest["received_event_ids"]
    identity_manifest_ids = {
        row.id for row in manifests if row.disposition == "IDENTITY_UNRESOLVED"
    } - held_ids - newest["out_of_order"]
    raw_manifest_ids = {row.id for row in manifests if row.disposition == "RAW_PRESERVED"}
    reviewed = len(earliest_reviews)
    corrections = session.scalars(
        select(AttendanceSourceCorrection)
        .join(AttendanceEvent, AttendanceEvent.id == AttendanceSourceCorrection.derived_attendance_event_id)
        .where(
            AttendanceSourceCorrection.manifest_id.in_(manifest_ids),
            AttendanceSourceCorrection.status == "CREATED",
        )
        .order_by(AttendanceSourceCorrection.id.asc())
    ).all() if manifest_ids else []
    # A generic review or clock correction is not qualified source decoding.
    corrections = [row for row in corrections if row.manifest_id not in raw_manifest_ids]
    corrected_manifest_ids = {row.manifest_id for row in corrections if row.manifest_id is not None}
    corrected = len(corrected_manifest_ids)
    # A reviewed invalid source exclusion can complete its review gate. Missing
    # identity is different: an audit note cannot turn a possible punch into an
    # exclusion or prove its employee. Only derived correction evidence may
    # supply an event, whose identity and Oracle result are checked separately.
    resolved_manifest_ids = (
        (set(earliest_reviews) - identity_manifest_ids - raw_manifest_ids - held_ids)
        | corrected_manifest_ids | held_ids
    ) - pending_ids
    identity_open = len(identity_manifest_ids - corrected_manifest_ids)
    cohort_material = {
        "job_id": job.job_id,
        "terminal_serial": job.terminal_serial,
        "terminal_generation": job.terminal_generation,
        "source_epoch_id": job.source_epoch_id,
        "cutoff_count": job.cutoff_count,
        "source_chain_digest": job.last_chain_digest,
        "exceptions": [
            {
                "manifest_id": row.id,
                "ordinal": row.ordinal,
                "terminal_record_key": row.terminal_record_key,
                "raw_record_digest": row.raw_record_digest,
                "disposition": row.disposition,
            }
            for row in manifests
        ],
    }
    cohort_digest = hashlib.sha256(
        json.dumps(cohort_material, separators=(",", ":"), sort_keys=True).encode()
    ).hexdigest()
    review_material = {
        "cohort_digest": cohort_digest,
        "reviews": [
            {
                "manifest_id": row.id,
                "review_id": earliest_reviews[row.id].review_id,
            }
            for row in manifests
            if row.id in earliest_reviews
        ],
        "corrections": [
            {"manifest_id": row.manifest_id, "correction_id": row.correction_id}
            for row in corrections
        ],
    }
    if held_ids or pending_ordinals or newest_events or newest["out_of_order"]:
        # Only cohorts with newest-slot punch evidence carry this, so every
        # earlier sealed review gate keeps its evidence digest.
        review_material["newest_slot"] = {
            "held": sorted(held_ids), "pending": sorted(pending_ordinals),
            "received_event_ids": sorted(newest_events), "out_of_order": sorted(newest["out_of_order"]),
        }
    review_evidence_digest = hashlib.sha256(
        json.dumps(review_material, separators=(",", ":"), sort_keys=True).encode()
    ).hexdigest()
    result = {
        "total": len(manifests),
        "reviewed": reviewed,
        "corrected": corrected,
        "open": max(0, len(manifests) - len(resolved_manifest_ids)),
        "invalid_time": invalid_time,
        "malformed": malformed,
        "identity_unresolved": len(identity_manifest_ids),
        "identity_unresolved_open": identity_open,
        "raw_preserved": len(raw_manifest_ids),
        "raw_interpretation_open": len(raw_manifest_ids),
        "newest_held": len(held_ids),
        "newest_punch_unreceived": len(pending_ordinals),
        "newest_received_event_ids": sorted(newest_events),
        "state": "INTERPRETATION_REQUIRED" if raw_manifest_ids else
                 "IDENTITY_EVIDENCE_REQUIRED" if identity_open else
                 newest_slot.PUNCH_PENDING_STATE if pending_ordinals else "REVIEW_REQUIRED",
        "cohort_digest": cohort_digest,
        "review_evidence_digest": review_evidence_digest,
        "review_ids": [
            earliest_reviews[row.id].review_id
            for row in manifests
            if row.id in earliest_reviews
        ],
        "correction_ids": [row.correction_id for row in corrections],
        "mismatch_reasons": [],
    }
    if job.capture_certified_at is None:
        if not result["open"] and not pending_ordinals:
            result["state"] = "CORRECTED_DERIVED_EVENTS" if corrected else "REVIEWED_EXCLUSIONS"
        return result

    mismatches: list[str] = []
    certificate = job.capture_certificate or {}
    if job.source_epoch_id is None:
        mismatches.append("SOURCE_EPOCH_MISSING")
    if job.cutoff_count is None:
        mismatches.append("CERTIFIED_CUTOFF_MISSING")
    if job.committed_next_ordinal != job.cutoff_count:
        mismatches.append("CHECKPOINT_CUTOFF_MISMATCH")
    if certificate.get("certified_source_cursor") != job.cutoff_count:
        mismatches.append("CERTIFICATE_CUTOFF_MISMATCH")
    if certificate.get("source_chain_digest") != job.last_chain_digest:
        mismatches.append("CERTIFICATE_CHAIN_MISMATCH")
    if certificate.get("quarantined") != job.quarantined_count:
        mismatches.append("CERTIFICATE_EXCEPTION_COUNT_MISMATCH")
    if certificate.get("raw_preserved", 0) != job.raw_preserved_count:
        mismatches.append("CERTIFICATE_RAW_COUNT_MISMATCH")
    if len(raw_manifest_ids) != job.raw_preserved_count:
        mismatches.append("MANIFEST_RAW_COUNT_MISMATCH")
    if len(manifests) - len(raw_manifest_ids) != job.quarantined_count:
        mismatches.append("MANIFEST_EXCEPTION_COUNT_MISMATCH")
    if any(row.attendance_event_id is not None for row in manifests):
        mismatches.append("EXCEPTION_HAS_ATTENDANCE_EVENT")

    coverage = _assurance_coverage(session, job)
    if coverage is None:
        mismatches.append("ACTIVE_COVERAGE_MISSING")
    else:
        if coverage.source_epoch_id != job.source_epoch_id:
            mismatches.append("COVERAGE_EPOCH_MISMATCH")
        if coverage.certified_source_cursor != job.cutoff_count:
            mismatches.append("COVERAGE_CUTOFF_MISMATCH")
        if coverage.source_chain_digest != job.last_chain_digest:
            mismatches.append("COVERAGE_CHAIN_MISMATCH")

    result["mismatch_reasons"] = mismatches
    if mismatches:
        result["state"] = "SCOPE_MISMATCH"
    elif not result["open"] and not pending_ordinals:
        result["state"] = "CORRECTED_DERIVED_EVENTS" if corrected else "REVIEWED_EXCLUSIONS"
    return result


# Display only: the job list shows the figures the background pass has just
# worked out. Retry, certification and the evidence views never read this.
LIST_ASSURANCE_SECONDS = 60
_list_assurance: dict[str, tuple[float, tuple, dict]] = {}


def _list_assurance_facts(job: ReconciliationJob) -> tuple:
    return (job.status, job.cutoff_count, job.committed_next_ordinal, job.quarantined_count,
            job.raw_preserved_count, job.capture_certified_at, job.last_chain_digest, job.source_epoch_id)


def _remember_list_assurance(job: ReconciliationJob, assurance: dict) -> None:
    if len(_list_assurance) >= 1000:
        _list_assurance.clear()
    _list_assurance[job.job_id] = (time.monotonic(), _list_assurance_facts(job), assurance)


def list_source_assurance(session: Session, job: ReconciliationJob) -> dict:
    hit = _list_assurance.get(job.job_id)
    if hit and time.monotonic() - hit[0] < LIST_ASSURANCE_SECONDS and hit[1] == _list_assurance_facts(job):
        return hit[2]
    assurance = source_exception_assurance(session, job)
    _remember_list_assurance(job, assurance)
    return assurance


def _source_review_gate_evidence(
    session: Session, job: ReconciliationJob, assurance: dict
) -> dict:
    # The cohort digest identifies the immutable source set, while the review
    # evidence digest identifies which rows have been reviewed or corrected.
    # Include both so a later timestamp correction produces a new sealed gate
    # record instead of reusing the earlier review-only evidence.
    evidence_key = hashlib.sha256(
        f"{assurance['cohort_digest']}:{assurance['review_evidence_digest']}".encode()
    ).hexdigest()
    idempotency_key = f"source-review-gate:{evidence_key}"
    existing = session.scalar(
        select(ReconciliationEvent).where(
            ReconciliationEvent.job_id == job.id,
            ReconciliationEvent.idempotency_key == idempotency_key,
        )
    )
    if existing is not None:
        return existing.details or {}
    evidence = _sealed_evidence(
        {
            "job_id": job.job_id,
            "terminal_serial": job.terminal_serial,
            "terminal_generation": job.terminal_generation,
            "certified_source_cursor": job.cutoff_count,
            "source_chain_digest": job.last_chain_digest,
            "source_exception_count": assurance["total"],
            "cohort_digest": assurance["cohort_digest"],
            "review_evidence_digest": assurance["review_evidence_digest"],
            "review_ids": assurance["review_ids"],
            "cleared_at": utc_now().isoformat(),
            "policy": "REVIEWED_FAIL_CLOSED_EXCLUSIONS",
        }
    )
    _event(
        session,
        job,
        "SOURCE_EXCEPTION_REVIEW_GATE_CLEARED",
        evidence,
        idempotency_key=idempotency_key,
    )
    return evidence


def refresh_reconciliations_for_source_exception(
    session: Session, row: TerminalRecordManifest
) -> list[ReconciliationJob]:
    # A review also changes jobs this refresh skips (still reading, or finished).
    _list_assurance.clear()
    jobs = session.scalars(
        select(ReconciliationJob)
        .where(
            ReconciliationJob.zkt_device_id == row.zkt_device_id,
            ReconciliationJob.terminal_generation == row.generation,
            ReconciliationJob.source_epoch_id == row.source_epoch_id,
            ReconciliationJob.cutoff_count > row.ordinal,
            ReconciliationJob.capture_certified_at.is_not(None),
            ReconciliationJob.status.not_in(TERMINAL_JOB_STATES),
        )
        .order_by(ReconciliationJob.id.asc())
        .with_for_update()
    ).all()
    return [refresh_reconciliation_assurance(session, job) for job in jobs]


def refresh_reconciliation_assurance(
    session: Session, job: ReconciliationJob
) -> ReconciliationJob:
    locked = session.scalar(
        select(ReconciliationJob)
        .where(ReconciliationJob.id == job.id)
        .with_for_update()
    )
    if locked is None:
        return job
    job = locked
    if job.status in TERMINAL_JOB_STATES:
        return job
    if job.mode == "HIKVISION_SERIAL_HISTORY":
        from zk_add.hikvision_reconciliation import refresh_assurance
        return refresh_assurance(session, job)
    manifest_scope = (
        TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
        TerminalRecordManifest.generation == job.terminal_generation,
        TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
        TerminalRecordManifest.canonical_source == True,  # noqa: E712
        TerminalRecordManifest.ordinal < (job.cutoff_count or 0),
    )
    manifest_events = select(TerminalRecordManifest.attendance_event_id).where(
        *manifest_scope,
        TerminalRecordManifest.attendance_event_id.is_not(None),
    ).distinct()
    corrected_events = (
        select(AttendanceSourceCorrection.derived_attendance_event_id)
        .join(
            TerminalRecordManifest,
            TerminalRecordManifest.id == AttendanceSourceCorrection.manifest_id,
        )
        .where(
            TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
            TerminalRecordManifest.generation == job.terminal_generation,
            TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
            TerminalRecordManifest.canonical_source == True,  # noqa: E712
            TerminalRecordManifest.ordinal < (job.cutoff_count or 0),
            AttendanceSourceCorrection.status == "CREATED",
            AttendanceSourceCorrection.derived_attendance_event_id.is_not(None),
        )
        .distinct()
    )
    # Do not materialize a growing exception cohort on every unfinished scan.
    # Sealed review evidence is checked after capture; the ongoing identity
    # count is a scoped aggregate while capture is still incomplete.
    source_assurance = source_exception_assurance(session, job) if job.capture_certified_at else None
    if source_assurance is not None:
        _remember_list_assurance(job, source_assurance)
    # An independent capture of a punch a newest-slot read held or re-read
    # belongs to this job's Oracle membership.
    newest_events = (source_assurance or {}).get("newest_received_event_ids") or []
    event_ids = (
        manifest_events.union(corrected_events, select(AttendanceEvent.id).where(
            AttendanceEvent.id.in_(newest_events)))
        if newest_events else manifest_events.union(corrected_events)
    ).subquery()
    status_rows = session.execute(
        select(AttendanceEvent.ords_status, func.count(AttendanceEvent.id))
        .where(AttendanceEvent.id.in_(select(event_ids.c.attendance_event_id)))
        .group_by(AttendanceEvent.ords_status)
    ).all()
    status_counts: dict[str, int] = {}
    for status, count in status_rows:
        normalized = normalize_ords_status(status)
        status_counts[normalized] = status_counts.get(normalized, 0) + int(count)
    outcome_counts = {
        "CONFIRMED": 0,
        "IDENTITY_HELD": 0,
        "PENDING": 0,
        "REVIEW_REQUIRED": 0,
    }
    for status, count in status_counts.items():
        outcome_counts[classify_ords_assurance_status(status)] += count
    target = sum(status_counts.values())
    confirmed = outcome_counts["CONFIRMED"]
    if source_assurance is None:
        corrected_identity = (
            select(AttendanceSourceCorrection.id)
            .join(AttendanceEvent, AttendanceEvent.id == AttendanceSourceCorrection.derived_attendance_event_id)
            .where(AttendanceSourceCorrection.manifest_id == TerminalRecordManifest.id,
                   AttendanceSourceCorrection.status == "CREATED")
            .exists()
        )
        source_identity_open = session.scalar(
            select(func.count(TerminalRecordManifest.id)).where(
                *manifest_scope, TerminalRecordManifest.disposition == "IDENTITY_UNRESOLVED",
                ~corrected_identity,
            )
        ) or 0
    else:
        source_identity_open = source_assurance["identity_unresolved_open"]
    blocked = outcome_counts["IDENTITY_HELD"] + source_identity_open
    pending = outcome_counts["PENDING"]
    review = outcome_counts["REVIEW_REQUIRED"]
    review_state_counts = {
        status: count
        for status, count in sorted(status_counts.items())
        if classify_ords_assurance_status(status) == "REVIEW_REQUIRED"
    }
    identity_state_counts = {
        status: count
        for status, count in sorted(status_counts.items())
        if status in ORDS_IDENTITY_HELD_STATUSES
    }
    previous_counts = (
        job.ords_target_count,
        job.ords_confirmed_count,
        job.ords_pending_count,
        job.ords_review_count,
        job.blocked_identity_count,
    )
    job.ords_target_count = target
    job.ords_confirmed_count = confirmed
    job.ords_pending_count = pending
    job.ords_review_count = review
    job.blocked_identity_count = blocked
    now = utc_now()
    counts_changed = previous_counts != (
        target,
        confirmed,
        pending,
        review,
        blocked,
    )
    if counts_changed:
        job.last_progress_at = now
        job.updated_at = now
    coverage = _assurance_coverage(session, job)
    if job.capture_certified_at is None:
        return job
    if job.status in PAUSED_JOB_STATES:
        return job
    managed_oracle_hold = (
        job.error_code == "ORACLE_TERMINAL_OUTCOME_REQUIRES_REVIEW"
    )
    source_holds = {
        SOURCE_EXCEPTION_REVIEW_HOLD, SOURCE_EXCEPTION_SCOPE_MISMATCH, SOURCE_IDENTITY_HOLD,
        SOURCE_INTERPRETATION_HOLD, newest_slot.PUNCH_PENDING_HOLD,
    }
    managed_source_hold = (
        job.wait_reason in source_holds
        or job.error_code in source_holds
        or (
            (job.quarantined_count > 0 or job.raw_preserved_count > 0)
            and job.error_code is None
            and job.phase in {"WAITING_FOR_IDENTITY", "FINAL_ASSURANCE"}
            and job.wait_reason in {None, SOURCE_EXCEPTION_REVIEW_HOLD, SOURCE_IDENTITY_HOLD}
        )
    )
    if (
        job.status == "NEEDS_ATTENTION"
        and not managed_oracle_hold
        and not managed_source_hold
    ):
        # Reconciliation assurance must never clear an unrelated source,
        # identity, device, or operator safety hold.
        return job
    gate_evidence: dict | None = None
    if source_assurance["state"] == "SCOPE_MISMATCH":
        job.phase = "FINAL_ASSURANCE"
        job.status = "NEEDS_ATTENTION"
        job.wait_reason = SOURCE_EXCEPTION_SCOPE_MISMATCH
        job.error_code = SOURCE_EXCEPTION_SCOPE_MISMATCH
        job.error_message = (
            "The certified source-exception cohort no longer matches its immutable "
            "capture evidence. Automatic continuation remains fail-closed; inspect "
            "the job evidence before taking any further action."
        )
    elif source_assurance["state"] == "INTERPRETATION_REQUIRED":
        job.phase, job.status = "WAITING_FOR_PROTOCOL", "NEEDS_ATTENTION"
        job.wait_reason = job.error_code = SOURCE_INTERPRETATION_HOLD
        unread = source_assurance["raw_interpretation_open"]
        job.error_message = (
            f"{unread:,} source record{' has' if unread == 1 else 's have'} committed raw custody "
            f"but still {'requires' if unread == 1 else 'require'} qualified interpretation. No attendance or Oracle completion is inferred."
        )
        if coverage is not None:
            coverage.oracle_state = "ORACLE_SOURCE_INTERPRETATION_PENDING"
    elif source_assurance["state"] == "IDENTITY_EVIDENCE_REQUIRED":
        job.phase = "WAITING_FOR_IDENTITY"
        job.status = "NEEDS_ATTENTION"
        job.wait_reason = SOURCE_IDENTITY_HOLD
        job.error_code = SOURCE_IDENTITY_HOLD
        unnamed = source_assurance["identity_unresolved_open"]
        job.error_message = (
            f"{unnamed:,} preserved source record{' lacks' if unnamed == 1 else 's lack'} "
            "an independently supported user reference. Historical attendance "
            "UIDs cannot identify a current employee. Identity operations must supply "
            "verified correction evidence; review notes alone cannot certify delivery."
        )
        if coverage is not None:
            coverage.oracle_state = "ORACLE_IDENTITY_EVIDENCE_REQUIRED"
    elif source_assurance["state"] == newest_slot.PUNCH_PENDING_STATE:
        job.phase = "FINAL_ASSURANCE"
        job.status = "NEEDS_ATTENTION"
        job.wait_reason = job.error_code = newest_slot.PUNCH_PENDING_HOLD
        waiting = source_assurance["newest_punch_unreceived"]
        job.error_message = (
            f"{waiting:,} terminal newest-record slot{'' if waiting == 1 else 's'} in this "
            f"job's range hold{'s' if waiting == 1 else ''} a punch ADD has not received. "
            f"A review cannot exclude {'it' if waiting == 1 else 'them'}. Assurance "
            "resumes automatically if LIVE capture delivers the same punch; otherwise cancel this "
            "job and, after the next punch on the terminal, run another complete source reconcile, "
            "which reads the slot while a later record exists."
        )
        if coverage is not None:
            coverage.oracle_state = "ORACLE_MEMBERSHIP_PENDING"
    elif source_assurance["state"] == "REVIEW_REQUIRED":
        job.phase = "FINAL_ASSURANCE"
        job.status = "NEEDS_ATTENTION"
        job.wait_reason = SOURCE_EXCEPTION_REVIEW_HOLD
        job.error_code = SOURCE_EXCEPTION_REVIEW_HOLD
        job.error_message = (
            f"{source_assurance['open']:,} of {source_assurance['total']:,} "
            f"preserved invalid or malformed source record{'' if source_assurance['total'] == 1 else 's'} "
            f"still require{'s' if source_assurance['open'] == 1 else ''} "
            "administrator review. The records remain excluded from attendance and "
            "Oracle; reviewing the complete certified cohort resumes assurance "
            "automatically from the existing checkpoint."
        )
    else:
        if job.error_code == newest_slot.PUNCH_PENDING_HOLD:
            # ADD now accounts for every newest-slot punch it held evidence of.
            job.wait_reason = job.error_code = job.error_message = None
            _event(session, job, "SOURCE_NEWEST_PUNCH_ACCOUNTED", {
                "received_event_ids": source_assurance.get("newest_received_event_ids", []),
            })
        if source_assurance["state"] in {"REVIEWED_EXCLUSIONS", "CORRECTED_DERIVED_EVENTS"}:
            gate_evidence = _source_review_gate_evidence(
                session, job, source_assurance
            )
            job.review_required = True
            if managed_source_hold:
                job.wait_reason = None
                job.error_code = None
                job.error_message = None
        if review > 0:
            details = _sealed_evidence({
                "job_id": job.job_id,
                "oracle_target": target,
                "oracle_confirmed": confirmed,
                "identity_held": blocked,
                "oracle_pending": pending,
                "oracle_review_required": review,
                "review_state_counts": review_state_counts,
                "observed_at": now.isoformat(),
                "policy": "APPEND_ONLY_MEMBERSHIP",
            })
            state_summary = ", ".join(
                f"{status}={count}" for status, count in review_state_counts.items()
            )
            entering_hold = not managed_oracle_hold or job.status != "NEEDS_ATTENTION"
            job.phase = "FINAL_ASSURANCE"
            job.status = "NEEDS_ATTENTION"
            job.wait_reason = "ORACLE_TERMINAL_OUTCOME_REQUIRES_REVIEW"
            job.error_code = "ORACLE_TERMINAL_OUTCOME_REQUIRES_REVIEW"
            job.error_message = (
                f"{review:,} preserved attendance event{'' if review == 1 else 's'} reached a terminal Oracle "
                f"outcome requiring review ({state_summary}). No attendance or Oracle "
                "rows were deleted; resolve the recorded outcome before retrying assurance."
            )
            if coverage:
                coverage.oracle_state = "ORACLE_MEMBERSHIP_REVIEW_REQUIRED"
                if entering_hold or counts_changed or not coverage.oracle_evidence:
                    coverage.oracle_evidence = details
                    coverage.updated_at = now
            if entering_hold or counts_changed:
                _event(session, job, "ORACLE_MEMBERSHIP_REVIEW_REQUIRED", details)
        elif pending > 0:
            job.phase = "DRAINING_ORDS"
            job.status = "RUNNING"
            job.wait_reason = None
            if managed_oracle_hold:
                job.error_code = None
                job.error_message = None
                _event(
                    session,
                    job,
                    "ORACLE_MEMBERSHIP_RETRYING",
                    {
                        "oracle_pending": pending,
                        "oracle_confirmed": confirmed,
                        "identity_held": blocked,
                    },
                )
            if coverage:
                coverage.oracle_state = "ORACLE_MEMBERSHIP_PENDING"
                coverage.updated_at = now
        else:
            evidence_body = {
                "job_id": job.job_id,
                "terminal_serial": job.terminal_serial,
                "certified_source_cursor": job.committed_next_ordinal,
                "oracle_membership_confirmed": confirmed,
                "blocked_identity": blocked,
                "identity_held_by_status": identity_state_counts,
                "oracle_review_required": 0,
                "resolvable_event_count": target - blocked,
                "source_chain_digest": job.last_chain_digest,
                "certified_at": now.isoformat(),
                "policy": "APPEND_ONLY_MEMBERSHIP",
            }
            unconfirmed_newest = (job.capture_certificate or {}).get("unconfirmed_newest_ordinals")
            if unconfirmed_newest:
                evidence_body["unconfirmed_newest_ordinals"] = unconfirmed_newest
            if gate_evidence is not None:
                evidence_body["reviewed_source_exceptions"] = {
                    "count": source_assurance["total"],
                    "corrected": source_assurance.get("corrected", 0),
                    "cohort_digest": source_assurance["cohort_digest"],
                    "review_evidence_digest": source_assurance[
                        "review_evidence_digest"
                    ],
                    "correction_ids": source_assurance.get("correction_ids", []),
                    "gate_evidence_signature": gate_evidence.get(
                        "evidence_signature"
                    ),
                    "policy": "EXCLUDED_FAIL_CLOSED",
                }
            evidence = _sealed_evidence(evidence_body)
            job.oracle_certificate = evidence
            job.oracle_certified_at = now
            job.completed_at = now
            job.phase = "FINAL_ASSURANCE"
            job.status = "COMPLETED"
            job.wait_reason = None
            if gate_evidence is not None:
                job.completion_outcome = (
                    "CERTIFIED_WITH_CORRECTED_SOURCE_EXCEPTIONS"
                    if source_assurance["state"] == "CORRECTED_DERIVED_EVENTS"
                    else "CERTIFIED_WITH_REVIEWED_SOURCE_EXCEPTIONS"
                )
            if managed_oracle_hold or managed_source_hold:
                job.error_code = None
                job.error_message = None
            if coverage:
                coverage.oracle_state = "ORACLE_MEMBERSHIP_CERTIFIED"
                coverage.oracle_evidence = evidence
                coverage.oracle_certified_at = now
                coverage.updated_at = now
            _event(session, job, "ORACLE_MEMBERSHIP_CERTIFIED", evidence)
    # The job certificate covers its sealed cutoff only. Later raw tail custody
    # must remain visibly unfinished when that older baseline becomes delivered.
    if coverage is not None and coverage.raw_preserved_count:
        coverage.oracle_state = "ORACLE_SOURCE_INTERPRETATION_PENDING"
        coverage.oracle_certified_at = None
    job.updated_at = now
    return job


def refresh_all_reconciliation_assurance(session: Session) -> list[dict]:
    rows = session.scalars(
        select(ReconciliationJob).where(
            ReconciliationJob.capture_certified_at.is_not(None),
            ReconciliationJob.status.not_in(TERMINAL_JOB_STATES),
            ReconciliationJob.status.not_in(PAUSED_JOB_STATES),
        )
    ).all()
    updates: list[dict] = []
    for row in rows:
        before = (
            row.status,
            row.phase,
            row.wait_reason,
            row.error_code,
            row.ords_confirmed_count,
            row.ords_pending_count,
            row.ords_review_count,
        )
        refresh_reconciliation_assurance(session, row)
        after = (
            row.status,
            row.phase,
            row.wait_reason,
            row.error_code,
            row.ords_confirmed_count,
            row.ords_pending_count,
            row.ords_review_count,
        )
        if before != after:
            updates.append(
                {
                    "job_id": row.job_id,
                    "status": row.status,
                    "phase": row.phase,
                    "wait_reason": row.wait_reason,
                }
            )
    # A newest-record slot clears from its alert once ADD accounts for it,
    # for example when LIVE capture delivers its punch late.
    newest_slot.run_advisory(session, "alert refresh", newest_slot.refresh_alerts)
    return updates


def hikvision_tail_job(session: Session, job: ReconciliationJob) -> bool:
    if job.mode != "HIKVISION_SERIAL_HISTORY":
        return False
    from zk_add.hikvision_reconciliation import TAIL_SCOPE, HikvisionReconciliationState

    state = session.get(HikvisionReconciliationState, job.id)
    return bool(state and (state.data or {}).get("scope") == TAIL_SCOPE)


def assignment_rows(session: Session) -> list[tuple[str, dict]]:
    if not settings.reconciliation_enabled:
        return []
    rows = session.scalars(
        select(ReconciliationJob)
        .where(
            ReconciliationJob.status.in_(["QUEUED", "RUNNING"]),
            ReconciliationJob.capture_certified_at.is_(None),
        )
        .order_by(ReconciliationJob.requested_at.asc())
    ).all()
    assignments: list[tuple[str, dict]] = []
    history_backlog = session.scalar(
        select(func.count(OrdsOutbox.id)).where(
            OrdsOutbox.delivery_type == "FULL_HISTORY",
            OrdsOutbox.status.in_(["PENDING", "FAILED_RETRYABLE", "IN_FLIGHT"]),
        )
    ) or 0
    now = utc_now()
    reserved_credit = 0
    for leased in rows:
        if (
            leased.active_assignment_id
            and leased.assignment_expires_at
            and ensure_utc(leased.assignment_expires_at) > now
            and leased.credit_end_ordinal is not None
        ):
            reserved_credit += max(
                0,
                leased.credit_end_ordinal - leased.committed_next_ordinal,
            )
    # Each ready job owns one isolated device slot through its short assignment
    # cooldown. A disconnected or safety-blocked device releases its slot so it
    # cannot stall another zone; the durable checkpoint lets it resume later.
    # The global Oracle backlog gate still stops all new source intake before
    # ADD or ORDS can be overloaded.
    slot_limit = settings.reconciliation_device_concurrency
    slots_owned = 0
    for job in rows:
        connector = session.get(Connector, job.connector_id)
        if connector is None or not connector.connected:
            job.phase = "WAITING_FOR_DEVICE"
            job.wait_reason = "WAITING_FOR_DEVICE"
            continue
        backlog_limit = (
            settings.reconciliation_history_backlog_resume
            if job.wait_reason == "HISTORY_BACKLOG_BACKPRESSURE"
            else settings.reconciliation_history_backlog_pause
        )
        # A recent-tail job is a device's only capture path while its own poll
        # is blocked, and its new punches use the current-reconcile lane. It is
        # not paused by the history backlog; its catch-up is paced instead.
        tail = hikvision_tail_job(session, job)
        if history_backlog >= backlog_limit and not tail:
            job.phase = "WAITING_FOR_SAFE_WINDOW"
            job.wait_reason = "HISTORY_BACKLOG_BACKPRESSURE"
            continue
        # This job is the device's active job: it must not block itself.
        preflight = preflight_reconciliation(
            session, connector, include_active_job=False, scope="RECENT_TAIL" if tail else None
        )
        if preflight["hard_blockers"]:
            _safety_hold(
                session,
                job,
                preflight["hard_blockers"][0]["code"],
                preflight["hard_blockers"][0]["message"],
            )
            continue
        if preflight["waitable_blockers"]:
            job.phase = "WAITING_FOR_SAFE_WINDOW"
            job.wait_reason = preflight["waitable_blockers"][0]["code"]
            continue
        if (
            job.active_assignment_id is None
            and job.next_retry_at is not None
            and ensure_utc(job.next_retry_at) > now
        ):
            # A Hikvision page that is still on its way: the job is at work.
            page_asked = (job.mode == "HIKVISION_SERIAL_HISTORY" and job.wait_reason is None
                          and job.phase in WORKING_PHASES)
            if job.phase != "VERIFYING_SOURCE_CHANGE" and not page_asked:
                job.phase = "RECOVERING_AFTER_INTERRUPTION"
                job.wait_reason = job.wait_reason or "TRANSIENT_STEP_RETRY"
            continue
        if job.mode == "HIKVISION_SERIAL_HISTORY":
            from zk_add.hikvision_reconciliation import tail_waiting_to_follow
            if tail_waiting_to_follow(session, job, paced=history_backlog >= backlog_limit):
                continue
        if slots_owned >= slot_limit:
            job.phase = "WAITING_FOR_CAPACITY"
            job.wait_reason = "WAITING_FOR_SCAN_SLOT"
            continue
        slots_owned += 1
        job.wait_reason = None
        if job.mode == "HIKVISION_SERIAL_HISTORY":
            from zk_add.hikvision_reconciliation import assignment
            if job.next_retry_at and ensure_utc(job.next_retry_at) > now:
                continue
            message = assignment(session, job, connector)
            if message:
                assignments.append((connector.connector_id, message))
            continue
        if job.phase != "VERIFYING_SOURCE_CHANGE":
            job.phase = "ANCHORING" if job.cutoff_count is None else "SCANNING_TERMINAL"
        zkt = connector.zkt_device
        capabilities = (zkt.capability_profile if zkt else {}) or {}
        supports_v2 = bool(capabilities.get(RECONCILIATION_V2_CAPABILITY))
        assignment_v2 = supports_v2 and job.cutoff_count is not None
        if job.phase == "VERIFYING_SOURCE_CHANGE":
            divergence = session.scalar(
                select(ReconciliationDivergence)
                .where(
                    ReconciliationDivergence.job_id == job.id,
                    ReconciliationDivergence.state.in_(["OBSERVED", "PROBING"]),
                )
                .order_by(ReconciliationDivergence.id.desc())
            )
            if divergence is None:
                _safety_hold(
                    session,
                    job,
                    "SOURCE_DIVERGENCE_EVIDENCE_MISSING",
                    "The source-recovery state had no immutable divergence evidence.",
                )
                continue
            if not bool(capabilities.get(SOURCE_PROBE_CAPABILITY)):
                _safety_hold(
                    session,
                    job,
                    "SOURCE_PROBE_UNSUPPORTED",
                    "Zone Lite 2.4.4 source-probe capability is required for automatic recovery.",
                )
                continue
            if divergence.next_probe_at and ensure_utc(divergence.next_probe_at) > now:
                job.wait_reason = "SOURCE_DIVERGENCE_PROBE_PENDING"
                continue
            assignments.append(
                (
                    connector.connector_id,
                    {
                        "schema_version": "1",
                        "type": "source_probe_assignment",
                        "source_epoch": source_epoch_uuid(session, job),
                        "job_id": job.job_id,
                        "generation": job.terminal_generation,
                        "expected_terminal_serial": job.terminal_serial,
                        "ordinal": divergence.ordinal,
                        "probe_attempt": len(divergence.observations or []),
                    },
                )
            )
            job.wait_reason = None
            job.next_retry_at = now + timedelta(seconds=30)
            continue
        if supports_v2 and job.active_assignment_id:
            lease_live = bool(
                job.assignment_expires_at
                and ensure_utc(job.assignment_expires_at) > now
            )
            credit_matches = bool(
                job.credit_start_ordinal is not None
                and job.credit_end_ordinal is not None
                and job.credit_start_ordinal <= job.committed_next_ordinal
                and job.committed_next_ordinal < job.credit_end_ordinal
            )
            if lease_live and credit_matches:
                continue
            reserved_credit -= max(
                0,
                (job.credit_end_ordinal or job.committed_next_ordinal)
                - job.committed_next_ordinal,
            )
            _release_assignment(job)
            job.auto_retry_count += 1
            job.phase = "RECOVERING_AFTER_INTERRUPTION"
            _event(
                session,
                job,
                "STALE_ASSIGNMENT_RECOVERED",
                {"committed_next_ordinal": job.committed_next_ordinal},
            )
        if job.next_retry_at is not None and job.next_retry_at > now:
            continue
        try:
            device_chunk_limit = int(
                ((zkt.capability_profile if zkt else {}) or {}).get(
                    "history_chunk_max_records", 1
                )
            )
        except (TypeError, ValueError):
            device_chunk_limit = 1
        predecessor = None
        if job.committed_next_ordinal > 0:
            predecessor = session.scalar(
                select(TerminalRecordManifest).where(
                    TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
                    TerminalRecordManifest.generation == job.terminal_generation,
                    TerminalRecordManifest.source_epoch_id == job.source_epoch_id,
                    TerminalRecordManifest.canonical_source == True,  # noqa: E712
                    TerminalRecordManifest.ordinal == job.committed_next_ordinal - 1,
                )
            )
        chunk_records = min(
            100,
            max(1, settings.reconciliation_chunk_records),
            max(1, device_chunk_limit),
        )
        assignment_id = None
        credit_end = None
        max_chunks = 1
        lease_expires = None
        if assignment_v2:
            try:
                device_credit_limit = int(
                    capabilities.get("history_credit_max_records") or chunk_records
                )
            except (TypeError, ValueError):
                device_credit_limit = chunk_records
            remaining_records = max(
                0, job.cutoff_count - job.committed_next_ordinal
            )
            available_credit = max(
                0,
                settings.reconciliation_history_backlog_pause
                - history_backlog
                - reserved_credit,
            )
            requested_credit = min(
                settings.reconciliation_v2_credit_records,
                max(chunk_records, device_credit_limit),
                chunk_records * settings.reconciliation_v2_max_chunks,
                remaining_records,
                available_credit,
            )
            minimum_grant = min(chunk_records, remaining_records)
            if requested_credit < minimum_grant and remaining_records > 0:
                job.phase = "WAITING_FOR_SAFE_WINDOW"
                job.wait_reason = "HISTORY_BACKLOG_BACKPRESSURE"
                continue
            assignment_id = str(uuid4())
            credit_end = job.committed_next_ordinal + requested_credit
            max_chunks = max(1, (requested_credit + chunk_records - 1) // chunk_records)
            lease_expires = now + timedelta(
                seconds=settings.reconciliation_v2_assignment_seconds
            )
            job.active_assignment_id = assignment_id
            job.credit_start_ordinal = job.committed_next_ordinal
            job.credit_end_ordinal = credit_end
            job.credit_committed_through = job.committed_next_ordinal
            job.assignment_granted_at = now
            job.assignment_expires_at = lease_expires
            job.assignment_accepted_at = None
            job.assignment_heartbeat_at = None
            reserved_credit += requested_credit
        payload = {
            "schema_version": "2" if assignment_v2 else "1",
            "type": "reconcile_assignment",
            "source_epoch": source_epoch_uuid(session, job),
            "protocol": "history_stream_v2" if assignment_v2 else "history_stream_v1",
            "assignment_id": assignment_id,
            "job_id": job.job_id,
            "generation": job.terminal_generation,
            "mode": job.mode,
            "expected_terminal_serial": job.terminal_serial,
            "committed_next_ordinal": job.committed_next_ordinal,
            "cutoff_count": job.cutoff_count,
            "first_anchor_digest": job.first_anchor_digest,
            "preceding_chain_digest": job.last_chain_digest,
            "committed_predecessor_digest": (
                predecessor.raw_record_digest if predecessor is not None else None
            ),
            "chunk_records": chunk_records,
            "credit_end_ordinal": credit_end,
            "max_chunks": max_chunks,
            "lease_expires_at": lease_expires.isoformat() if lease_expires else None,
            "lease_expires_epoch": int(lease_expires.timestamp()) if lease_expires else None,
            "source_policy": "APPEND_ONLY_NO_DELETE",
        }
        assignments.append((connector.connector_id, payload))
        job.next_retry_at = now + timedelta(
            seconds=max(
                2,
                settings.reconciliation_v2_assignment_seconds
                if assignment_v2
                else settings.reconciliation_assignment_seconds,
            )
        )
    return assignments


SCANNING_PHASES = ("ANCHORING", "SCANNING_TERMINAL", "VERIFYING_SOURCE_CHANGE")
# A caught-up Hikvision tail follows the machine: it works, but uses no scan slot.
WORKING_PHASES = (*SCANNING_PHASES, "FOLLOWING_TERMINAL_TAIL")


def job_waits(job: ReconciliationJob) -> bool:
    """An open job that is not at work: what the tile "Queued and waiting" counts.

    The job filter in web.py asks the same question in SQL, and the card says it in words.
    """
    return (
        job.status in {"QUEUED", "RUNNING"}
        and job.capture_certified_at is None
        and (job.wait_reason is not None or job.phase not in WORKING_PHASES)
    )


def reconciliation_scheduler_state(session: Session) -> dict:
    rows = session.scalars(
        select(ReconciliationJob).where(
            ReconciliationJob.status.in_(["QUEUED", "RUNNING"]),
            ReconciliationJob.capture_certified_at.is_(None),
        )
    ).all()
    active = sum(
        row.phase in SCANNING_PHASES
        and row.wait_reason is None
        for row in rows
    )
    waiting = sum(job_waits(row) for row in rows)
    history_backlog = session.scalar(
        select(func.count(OrdsOutbox.id)).where(
            OrdsOutbox.delivery_type == "FULL_HISTORY",
            OrdsOutbox.status.in_(["PENDING", "FAILED_RETRYABLE", "IN_FLIGHT"]),
        )
    ) or 0
    now = utc_now()
    reserved_credit = sum(
        max(0, (row.credit_end_ordinal or row.committed_next_ordinal) - row.committed_next_ordinal)
        for row in rows
        if row.active_assignment_id
        and row.assignment_expires_at
        and ensure_utc(row.assignment_expires_at) > now
    )
    return {
        "policy": "BOUNDED_PARALLEL_PER_DEVICE",
        "device_concurrency": settings.reconciliation_device_concurrency,
        "active_scan_jobs": active,
        "waiting_scan_jobs": waiting,
        "available_scan_slots": max(
            0, settings.reconciliation_device_concurrency - active
        ),
        "history_backlog": history_backlog,
        "history_backlog_limit": settings.reconciliation_history_backlog_pause,
        "reserved_credit": reserved_credit,
        "available_credit": max(
            0,
            settings.reconciliation_history_backlog_pause
            - history_backlog
            - reserved_credit,
        ),
    }


def serialize_job(
    session: Session, job: ReconciliationJob, *, include_events: bool = False, reuse_assurance: bool = False
) -> dict:
    connector = session.get(Connector, job.connector_id)
    chunks = session.scalar(
        select(func.count(ReconciliationChunk.id)).where(ReconciliationChunk.job_id == job.id)
    ) or 0
    eta = _eta(job, chunks=chunks, connected=bool(connector and connector.connected))
    remaining = None if job.cutoff_count is None else max(0, job.cutoff_count - job.scanned_count)
    divergence = session.scalar(
        select(ReconciliationDivergence)
        .where(ReconciliationDivergence.job_id == job.id)
        .order_by(ReconciliationDivergence.id.desc())
    )
    source_epoch = session.get(TerminalSourceEpoch, job.source_epoch_id) if job.source_epoch_id else None
    operator_state, operator_message = _operator_status(job, connected=bool(connector and connector.connected))
    exception_assurance = (list_source_assurance if reuse_assurance else source_exception_assurance)(session, job)
    result = {
        "job_id": job.job_id,
        "mode": job.mode,
        "status": job.status,
        "phase": job.phase,
        "wait_reason": job.wait_reason,
        "error_code": job.error_code,
        "error_message": job.error_message,
        "operator_state": operator_state,
        "operator_message": operator_message,
        "completion_outcome": job.completion_outcome,
        "assurance_outcome": _assurance_outcome(job),
        "review_required": job.review_required,
        "source_exception_assurance": {
            "total": exception_assurance["total"],
            "reviewed": exception_assurance["reviewed"],
            "corrected": exception_assurance.get("corrected", 0),
            "open": exception_assurance["open"],
            "invalid_time": exception_assurance["invalid_time"],
            "malformed": exception_assurance["malformed"],
            "identity_unresolved": exception_assurance["identity_unresolved"],
            "identity_unresolved_open": exception_assurance["identity_unresolved_open"],
            "raw_preserved": exception_assurance["raw_preserved"],
            "raw_interpretation_open": exception_assurance["raw_interpretation_open"],
            "newest_held": exception_assurance.get("newest_held", 0),
            "newest_punch_unreceived": exception_assurance.get("newest_punch_unreceived", 0),
            "state": exception_assurance["state"],
            "cohort_digest": exception_assurance.get("cohort_digest"),
            "correction_ids": exception_assurance.get("correction_ids", []),
        },
        "connector": None if connector is None else {
            "connector_id": connector.connector_id,
            "device_id": connector.device_id,
            "display_name": connector.display_name,
            "zone_id": connector.zone_id,
            "connected": connector.connected,
            "onboarding_generation": connector.onboarding_generation,
        },
        "terminal": {
            "serial": job.terminal_serial,
            "generation": job.terminal_generation,
            "cutoff_count": job.cutoff_count,
            "latest_count": job.latest_terminal_count,
            "record_size": job.record_size,
            "source_total_bytes": job.source_total_bytes,
        },
        "progress": {
            "scanned": job.scanned_count,
            "remaining": remaining,
            "add_durable": job.add_durable_count,
            "already_present": job.already_present_count,
            "terminal_duplicates": job.terminal_duplicate_count,
            "blocked_identity": job.blocked_identity_count,
            "quarantined": job.quarantined_count,
            "raw_preserved": job.raw_preserved_count,
            "oracle_target": job.ords_target_count,
            "oracle_confirmed": job.ords_confirmed_count,
            "oracle_pending": job.ords_pending_count,
            "oracle_review_required": job.ords_review_count,
            "retry_count": job.retry_count,
            "auto_retry_count": job.auto_retry_count,
        },
        "checkpoint": {
            "next_ordinal": job.committed_next_ordinal,
            "chain_digest": job.last_chain_digest,
            "last_progress_at": job.last_progress_at,
        },
        "assignment": {
            "assignment_id": job.active_assignment_id,
            "credit_start_ordinal": job.credit_start_ordinal,
            "credit_end_ordinal": job.credit_end_ordinal,
            "credit_committed_through": job.credit_committed_through,
            "granted_at": job.assignment_granted_at,
            "expires_at": job.assignment_expires_at,
            "accepted_at": job.assignment_accepted_at,
            "heartbeat_at": job.assignment_heartbeat_at,
        },
        "eta": eta,
        "recovery": {
            "operation_id": job.operation_id or job.job_id,
            "source_epoch": source_epoch.sequence if source_epoch else 1,
            "source_epoch_id": source_epoch.epoch_id if source_epoch else None,
            "divergence": None if divergence is None else {
                "divergence_id": divergence.divergence_id,
                "ordinal": divergence.ordinal,
                "state": divergence.state,
                "old_raw_digest": divergence.old_raw_digest,
                "new_raw_digest": divergence.new_raw_digest,
                "observation_count": len(divergence.observations or []),
                "next_probe_at": divergence.next_probe_at,
            },
        },
        "capture_certificate": job.capture_certificate or None,
        "oracle_certificate": job.oracle_certificate or None,
        "requested_at": job.requested_at,
        "started_at": job.started_at,
        "capture_certified_at": job.capture_certified_at,
        "oracle_certified_at": job.oracle_certified_at,
        "completed_at": job.completed_at,
        "updated_at": job.updated_at,
        "archived_at": job.archived_at,
        "archived_by": job.archived_by,
    }
    if job.mode == "HIKVISION_SERIAL_HISTORY":
        from zk_add.hikvision_reconciliation import HikvisionReconciliationState
        hik_state = session.get(HikvisionReconciliationState, job.id)
        source = hik_state.data if hik_state else {}
        checkpoint = source.get("checkpoint", {})
        result["scope"] = source.get("scope", "ALL_RECORDS")
        if result["scope"] == "RECENT_TAIL":
            from zk_add.hikvision_reconciliation import tail_operator_status, tail_summary
            result["recent_tail"] = tail_summary(source)
            result["progress"]["remaining"] = None
            checkpoint = {"last_serial": source.get("last_serial")}
            status = tail_operator_status(job, source)
            if status:
                result["operator_state"], result["operator_message"] = status
        if result["scope"] == "ACTIVE_USERS":
            result["active_user_scope"] = {
                "user_count": len(source["employee_numbers"]),
                "completed_users": source["user_index"],
                "snapshot_id": source["snapshot_id"],
                "snapshot_received_at": source["snapshot_received_at"],
                "cutoff_serial": source.get("scope_cutoff"),
                "all_terminal_records": False,
            }
            if not job.capture_certified_at:
                result["progress"]["remaining"] = None
        result["source_protocol"] = "hikvision-isapi-v1"
        result["checkpoint"] = {"next_ordinal": None,
                                "source_serial": checkpoint.get("last_serial"),
                                "source_pass": source.get("phase"),
                                "chain_digest": checkpoint.get("chain_digest"),
                                "last_progress_at": job.last_progress_at}
        result["recovery"]["source_epoch_id"] = hik_state.source_epoch if hik_state else None
        # A recent tail's last serial is how far it has read, not a certified cutoff.
        result["terminal"].update(first_serial=source.get("first_serial"),
                                  cutoff_serial=None if result["scope"] == "RECENT_TAIL" else source.get("last_serial"))
    if include_events:
        result["events"] = [
            {"state": row.state, "details": row.details, "created_at": row.created_at}
            for row in session.scalars(
                select(ReconciliationEvent)
                .where(ReconciliationEvent.job_id == job.id)
                .order_by(ReconciliationEvent.id.asc())
            ).all()
        ]
    return result


def serialize_coverage(session: Session, row: ReconciliationCoverage | None) -> dict | None:
    if row is None:
        return None
    return {
        "coverage_id": row.coverage_id,
        "source_epoch_id": row.source_epoch_id,
        "source_epoch": source_epoch_uuid(session, row),
        "terminal_serial": row.terminal_serial,
        "terminal_generation": row.terminal_generation,
        "certified_source_cursor": row.certified_source_cursor,
        "source_chain_digest": row.source_chain_digest,
        "source_committed_cursor": row.source_committed_cursor,
        "source_committed_chain_digest": row.source_committed_chain_digest,
        "tail_exception_count": row.tail_exception_count,
        "raw_preserved_count": row.raw_preserved_count,
        "tail_last_committed_at": row.tail_last_committed_at,
        "capture_state": row.capture_state,
        "oracle_state": row.oracle_state,
        "capture_evidence": row.capture_evidence,
        "oracle_evidence": row.oracle_evidence,
        "active": row.active,
        "invalidated_reason": row.invalidated_reason,
        "captured_at": row.captured_at,
        "oracle_certified_at": row.oracle_certified_at,
        "invalidated_at": row.invalidated_at,
    }


def active_coverage(
    session: Session, zkt: ZKTDevice | None
) -> ReconciliationCoverage | None:
    if zkt is None:
        return None
    return session.scalar(
        select(ReconciliationCoverage).where(
            ReconciliationCoverage.zkt_device_id == zkt.id,
            ReconciliationCoverage.active == True,  # noqa: E712
        )
    )


def invalidate_coverage_for_terminal_change(
    session: Session,
    *,
    zkt: ZKTDevice,
    previous_serial: str | None,
    previous_attendance_count: int | None,
) -> bool:
    coverage = active_coverage(session, zkt)
    if coverage is None:
        return False
    try:
        reported_coverage_cursor = int(
            (zkt.capability_profile or {}).get("source_coverage_cursor") or 0
        )
    except (TypeError, ValueError):
        reported_coverage_cursor = 0
    coverage_checkpoint_grace_elapsed = (
        coverage.captured_at is not None
        and utc_now() - ensure_utc(coverage.captured_at) >= timedelta(seconds=60)
    )
    reason = None
    if previous_serial and zkt.serial and previous_serial != zkt.serial:
        reason = "TERMINAL_SERIAL_CHANGED"
    elif (
        zkt.online
        and zkt.connection_state in {"ONLINE", "STABLE"}
        and coverage_checkpoint_grace_elapsed
        and bool((zkt.capability_profile or {}).get(RECONCILIATION_CAPABILITY))
        and not bool(
            (zkt.capability_profile or {}).get("source_coverage_certified")
        )
    ):
        reason = "FIRMWARE_COVERAGE_CHECKPOINT_LOST"
    elif (
        zkt.online
        and zkt.connection_state in {"ONLINE", "STABLE"}
        and coverage_checkpoint_grace_elapsed
        and reported_coverage_cursor < coverage.certified_source_cursor
    ):
        reason = "FIRMWARE_COVERAGE_CURSOR_REGRESSED"
    elif (
        zkt.online
        and zkt.connection_state in {"ONLINE", "STABLE"}
        and previous_attendance_count is not None
        and zkt.attendance_count is not None
        and zkt.attendance_count >= 0
        and zkt.attendance_count < previous_attendance_count
        and zkt.attendance_count < coverage.certified_source_cursor
    ):
        reason = "TERMINAL_ATTENDANCE_COUNT_REGRESSED"
    if reason is None:
        return False
    now = utc_now()
    coverage.active = False
    coverage.invalidated_reason = reason
    coverage.invalidated_at = now
    coverage.updated_at = now
    job = session.get(ReconciliationJob, coverage.job_id)
    if job is not None:
        job.status = "INVALIDATED"
        job.phase = "WAITING_FOR_SAFE_WINDOW"
        job.wait_reason = reason
        job.error_code = reason
        job.error_message = "Certified terminal coverage changed and was invalidated fail-closed."
        job.updated_at = now
        _event(session, job, "COVERAGE_INVALIDATED", {"reason": reason})
    return True


def apply_reconciliation_device_fault(
    session: Session,
    *,
    connector: Connector,
    code: str | None,
) -> bool:
    """Persist fail-closed firmware source faults as ADD control-plane state."""

    if not code:
        return False
    scan_faults = {
        "SOURCE_RANGE_LAYOUT_INVALID",
        "SOURCE_RANGE_COUNT_REGRESSION",
        "SOURCE_FIRST_ANCHOR_DIVERGED",
        "SOURCE_COMMITTED_BOUNDARY_DIVERGED",
    }
    if code in scan_faults:
        job = session.scalar(
            select(ReconciliationJob)
            .where(
                ReconciliationJob.connector_id == connector.id,
                ReconciliationJob.capture_certified_at.is_(None),
                ReconciliationJob.status.in_(["QUEUED", "RUNNING"]),
            )
            .order_by(ReconciliationJob.requested_at.asc())
            .with_for_update()
        )
        if job is None:
            return False
        _safety_hold(
            session,
            job,
            code,
            "Firmware stopped source reconciliation after immutable terminal evidence diverged.",
        )
        return True
    if code != "ADD_SOURCE_COVERAGE_INVALIDATED" or connector.zkt_device is None:
        return False
    coverage = active_coverage(session, connector.zkt_device)
    if coverage is None:
        return False
    now = utc_now()
    coverage.active = False
    coverage.invalidated_reason = code
    coverage.invalidated_at = now
    coverage.updated_at = now
    job = session.get(ReconciliationJob, coverage.job_id)
    if job is not None:
        job.status = "INVALIDATED"
        job.phase = "WAITING_FOR_SAFE_WINDOW"
        job.wait_reason = code
        job.error_code = code
        job.error_message = "Firmware invalidated its certified source checkpoint fail-closed."
        job.updated_at = now
        _event(session, job, "COVERAGE_INVALIDATED", {"reason": code})
    return True


def reconciliation_chunk_digest(payload: ReconciliationChunkRequest) -> str:
    records = [
        {
            "disposition": row.disposition,
            "event_uid": row.event.event_uid if row.event else None,
            "occurrence_index": row.occurrence_index,
            "ordinal": row.ordinal,
            "raw_record_digest": row.raw_record_digest,
            "terminal_record_key": row.terminal_record_key,
        }
        for row in payload.records
    ]
    material = json.dumps(records, separators=(",", ":"), sort_keys=True)
    return hashlib.sha256(material.encode()).hexdigest()


def reconciliation_chain_digest(
    previous: str | None,
    *,
    start_ordinal: int,
    end_ordinal: int,
    chunk_digest: str,
) -> str:
    material = f"{previous or ('0' * 64)}:{start_ordinal}:{end_ordinal}:{chunk_digest}"
    return hashlib.sha256(material.encode()).hexdigest()


def _sealed_evidence(evidence: dict) -> dict:
    material = json.dumps(evidence, separators=(",", ":"), sort_keys=True)
    signature = hmac.new(
        settings.effective_fleet_root_secret.encode(),
        material.encode(),
        hashlib.sha256,
    ).hexdigest()
    return {
        **evidence,
        "evidence_algorithm": "HMAC-SHA256",
        "evidence_signature": signature,
    }


def _device_job(session: Session, connector: Connector, job_id: str) -> ReconciliationJob:
    if connector.firmware_family == "hikvision":
        raise EvidenceRejected(
            "HIKVISION_SERIAL_SOURCE_REQUIRED",
            "Hikvision reconciliation requires serial-source page evidence.",
        )
    job = session.scalar(
        select(ReconciliationJob)
        .where(
            ReconciliationJob.job_id == job_id,
            ReconciliationJob.connector_id == connector.id,
        )
        .with_for_update()
    )
    if job is None:
        raise EvidenceRejected("RECONCILIATION_JOB_UNKNOWN", "Unknown reconciliation assignment.")
    return job


def _require_runnable(job: ReconciliationJob, generation: int) -> None:
    if job.status in TERMINAL_JOB_STATES | PAUSED_JOB_STATES:
        raise EvidenceRejected(
            "RECONCILIATION_NOT_RUNNABLE",
            f"Reconciliation is not accepting source data while {job.status}.",
        )
    if generation != job.terminal_generation:
        raise EvidenceRejected(
            "SOURCE_GENERATION_MISMATCH", "Reconciliation generation does not match the assignment."
        )


def _begin_source_divergence(
    session: Session,
    *,
    job: ReconciliationJob,
    prior: TerminalRecordManifest,
    source,
) -> ReconciliationDivergence:
    """Persist the first mismatch and switch to bounded fresh-source probes."""

    now = utc_now()
    row = session.scalar(
        select(ReconciliationDivergence).where(
            ReconciliationDivergence.job_id == job.id,
            ReconciliationDivergence.ordinal == source.ordinal,
            ReconciliationDivergence.state.in_(["OBSERVED", "PROBING"]),
        )
    )
    observation = {
        "raw_record_digest": source.raw_record_digest,
        "disposition": source.disposition,
        "observed_at": now.isoformat(),
        "kind": "RECONCILIATION_CHUNK",
    }
    if row is None:
        row = ReconciliationDivergence(
            job_id=job.id,
            source_epoch_id=job.source_epoch_id,
            ordinal=source.ordinal,
            state="OBSERVED",
            old_raw_digest=prior.raw_record_digest,
            new_raw_digest=source.raw_record_digest,
            old_disposition=prior.disposition,
            new_disposition=source.disposition,
            protected_new_raw_record=encrypt_text(source.raw_record_b64),
            observations=[observation],
            next_probe_at=now + timedelta(seconds=5),
            created_at=now,
            updated_at=now,
        )
        session.add(row)
        session.flush()
    else:
        row.observations = [*(row.observations or []), observation]
        row.updated_at = now
    _release_assignment(job)
    if not settings.reconciliation_self_healing_enabled:
        job.status = "NEEDS_ATTENTION"
        job.phase = "WAITING_FOR_SAFE_WINDOW"
        job.wait_reason = "SELF_HEALING_RECOVERY_DISABLED"
        job.error_code = "SELF_HEALING_RECOVERY_DISABLED"
        job.error_message = (
            "A raw terminal-source change was preserved while automatic recovery is gated."
        )
        job.updated_at = now
        _event(
            session,
            job,
            "SOURCE_DIVERGENCE_OBSERVED",
            {
                "divergence_id": row.divergence_id,
                "ordinal": row.ordinal,
                "recovery_gated": True,
            },
        )
        return row
    job.status = "RUNNING"
    job.phase = "VERIFYING_SOURCE_CHANGE"
    job.wait_reason = "SOURCE_DIVERGENCE_PROBE_PENDING"
    job.error_code = None
    job.error_message = None
    job.next_retry_at = row.next_probe_at
    job.updated_at = now
    _event(
        session,
        job,
        "SOURCE_DIVERGENCE_OBSERVED",
        {
            "divergence_id": row.divergence_id,
            "ordinal": row.ordinal,
            "old_raw_digest": row.old_raw_digest,
            "new_raw_digest": row.new_raw_digest,
        },
    )
    return row


def apply_source_probe_result(
    session: Session,
    *,
    connector: Connector,
    payload: SourceProbeResultRequest,
) -> ReconciliationJob:
    """Resolve a mismatch only after independent fresh terminal preparations."""

    job = _device_job(session, connector, payload.job_id)
    _require_runnable(job, payload.generation)
    _require_source_epoch(session, connector, job, payload.source_epoch)
    if job.terminal_serial != payload.terminal_serial:
        return _safety_hold(
            session,
            job,
            "TERMINAL_SERIAL_CHANGED",
            "Terminal identity changed while confirming a source divergence.",
        )
    divergence = session.scalar(
        select(ReconciliationDivergence)
        .where(
            ReconciliationDivergence.job_id == job.id,
            ReconciliationDivergence.ordinal == payload.ordinal,
            ReconciliationDivergence.state.in_(["OBSERVED", "PROBING"]),
        )
        .with_for_update()
    )
    if divergence is None:
        raise ValueError("Source probe has no active divergence to verify.")
    if payload.record.ordinal != payload.ordinal:
        raise ValueError("Source probe record did not match its requested ordinal.")
    try:
        raw = base64.b64decode(payload.record.raw_record_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Source probe contains invalid base64 evidence.") from exc
    if (
        len(raw) != payload.record_size
        or hashlib.sha256(raw).hexdigest() != payload.record.raw_record_digest
    ):
        raise ValueError("Source probe raw evidence did not match its digest or layout.")

    now = utc_now()
    observations = [*(divergence.observations or [])]
    observations.append(
        {
            "raw_record_digest": payload.record.raw_record_digest,
            "disposition": payload.record.disposition,
            "observed_at": now.isoformat(),
            "kind": "FRESH_SOURCE_PROBE",
        }
    )
    divergence.observations = observations
    divergence.protected_new_raw_record = encrypt_text(payload.record.raw_record_b64)
    divergence.updated_at = now
    if _newest_slot_divergence(session, job=job, divergence=divergence, probed=payload.record):
        # Opened before ADD recognised the terminal's newest slot. The chunk
        # is read again from the checkpoint, where a newest-slot row is
        # settled, re-read or held for review instead of recovered as a
        # source change.
        divergence.state = newest_slot.PROBE_SUPERSEDED_STATE
        divergence.resolved_at = now
        divergence.next_probe_at = None
        job.status = "QUEUED"
        job.phase = "RECOVERING_AFTER_INTERRUPTION"
        job.wait_reason = None
        job.next_retry_at = now
        job.auto_retry_count += 1
        _event(session, job, newest_slot.PROBE_REQUEUED_STATE,
               {"divergence_id": divergence.divergence_id, "ordinal": divergence.ordinal})
        job.updated_at = now
        return job
    recent_probe_digests = [
        item.get("raw_record_digest")
        for item in observations
        if item.get("kind") == "FRESH_SOURCE_PROBE"
    ]

    if len(recent_probe_digests) >= 2 and recent_probe_digests[-2:] == [
        divergence.old_raw_digest,
        divergence.old_raw_digest,
    ]:
        divergence.state = "TRANSIENT_RECOVERED"
        divergence.resolved_at = now
        divergence.next_probe_at = None
        job.status = "QUEUED"
        job.phase = "RECOVERING_AFTER_INTERRUPTION"
        job.wait_reason = None
        job.next_retry_at = now
        job.auto_retry_count += 1
        _event(
            session,
            job,
            "SOURCE_DIVERGENCE_TRANSIENT_RECOVERED",
            {"divergence_id": divergence.divergence_id, "ordinal": divergence.ordinal},
        )
    elif len(observations) >= 3 and all(
        item.get("raw_record_digest") == divergence.new_raw_digest
        for item in observations[-3:]
    ):
        _activate_recovery_epoch(
            session,
            job=job,
            divergence=divergence,
            now=now,
        )
    elif len(recent_probe_digests) >= 3 and len(set(recent_probe_digests[-3:])) == 1:
        # A terminal may rewrite a record more than once while its clock or
        # history index settles. Three consecutive fresh reads agreeing with
        # each other are the stable replacement, even when that replacement
        # differs from the first changed read. Preserve every earlier digest
        # in observations and promote the verified candidate before recovery.
        stable_digest = recent_probe_digests[-1]
        stable_observation = next(
            item
            for item in reversed(observations)
            if item.get("kind") == "FRESH_SOURCE_PROBE"
            and item.get("raw_record_digest") == stable_digest
        )
        divergence.new_raw_digest = stable_digest
        divergence.new_disposition = stable_observation.get(
            "disposition", divergence.new_disposition
        )
        _activate_recovery_epoch(
            session,
            job=job,
            divergence=divergence,
            now=now,
        )
    else:
        elapsed = (now - ensure_utc(divergence.created_at)).total_seconds()
        if elapsed >= 15 * 60:
            divergence.state = "UNSTABLE_REVIEW_REQUIRED"
            divergence.next_probe_at = None
            job.status = "NEEDS_ATTENTION"
            job.phase = "FINAL_ASSURANCE"
            job.wait_reason = "SOURCE_DIVERGENCE_UNSTABLE"
            job.error_code = "SOURCE_DIVERGENCE_UNSTABLE"
            job.error_message = (
                "Fresh terminal reads did not converge within the protected verification window."
            )
        else:
            probe_count = len(recent_probe_digests)
            delay = (5, 15, 30, 60)[min(probe_count, 3)]
            divergence.state = "PROBING"
            divergence.next_probe_at = now + timedelta(seconds=delay)
            job.status = "RUNNING"
            job.phase = "VERIFYING_SOURCE_CHANGE"
            job.wait_reason = "SOURCE_DIVERGENCE_PROBE_PENDING"
            job.next_retry_at = divergence.next_probe_at
    job.updated_at = now
    return job


def _newest_slot_divergence(session, *, job, divergence, probed) -> bool:
    """Whether a divergence only compares against a read of the terminal's newest slot.

    The read it compares with is in the job's own epoch, or, for a new
    terminal generation, in the older generation's ledger the job is bound to.
    """
    if "RAW_PRESERVED" in {divergence.new_disposition, probed.disposition}:
        return False
    if divergence.source_epoch_id != job.source_epoch_id:
        return False
    scopes = [(job.terminal_generation, job.source_epoch_id)]
    predecessor = _lineage_predecessor(session, zkt_device_id=job.zkt_device_id, generation=job.terminal_generation,
                                       serial=job.terminal_serial, source_epoch_id=job.source_epoch_id)
    if predecessor is not None and predecessor[0] is not None and divergence.ordinal < predecessor[2]:
        scopes.append((predecessor[1], predecessor[0]))
    for generation, epoch_id in scopes:
        prior = session.scalar(select(TerminalRecordManifest).where(
            TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
            TerminalRecordManifest.generation == generation,
            TerminalRecordManifest.source_epoch_id == epoch_id,
            TerminalRecordManifest.canonical_source == True,  # noqa: E712
            TerminalRecordManifest.ordinal == divergence.ordinal,
            TerminalRecordManifest.raw_record_digest == divergence.old_raw_digest,
        ))
        if prior is not None and prior.id in newest_slot.ledger_newest_ids(session, [prior]):
            return True
    return False


def _activate_recovery_epoch(
    session: Session,
    *,
    job: ReconciliationJob,
    divergence: ReconciliationDivergence,
    now,
) -> None:
    old_epoch = session.get(TerminalSourceEpoch, job.source_epoch_id)
    recent_epoch_count = session.scalar(
        select(func.count(TerminalSourceEpoch.id)).where(
            TerminalSourceEpoch.zkt_device_id == job.zkt_device_id,
            TerminalSourceEpoch.created_at >= now - timedelta(hours=24),
            TerminalSourceEpoch.sequence > 1,
        )
    ) or 0
    if recent_epoch_count >= 3:
        divergence.state = "MUTATION_LIMIT_REVIEW_REQUIRED"
        divergence.resolved_at = now
        job.status = "NEEDS_ATTENTION"
        job.phase = "FINAL_ASSURANCE"
        job.wait_reason = "SOURCE_EPOCH_RECOVERY_LIMIT"
        job.error_code = "SOURCE_EPOCH_RECOVERY_LIMIT"
        job.error_message = "Terminal history changed repeatedly; automatic epoch recovery stopped."
        return
    sequence = (old_epoch.sequence if old_epoch else 0) + 1
    new_epoch = TerminalSourceEpoch(
        zkt_device_id=job.zkt_device_id,
        terminal_generation=job.terminal_generation,
        sequence=sequence,
        state="ACTIVE",
        parent_epoch_id=old_epoch.id if old_epoch else None,
        activated_at=now,
        created_at=now,
        updated_at=now,
    )
    session.add(new_epoch)
    session.flush()
    if old_epoch is not None:
        old_epoch.state = "SUPERSEDED"
        old_epoch.superseded_at = now
        old_epoch.updated_at = now
    # Copy retained custody in bounded pages. The new epoch is not published
    # unless every copied raw record and its interpretation obligation commit.
    from zk_add.zkt_custody_work import attach_source_work
    connector = session.get(Connector, job.connector_id)
    after_id = 0
    while True:
        prefix = session.scalars(
            select(TerminalRecordManifest).where(
                TerminalRecordManifest.zkt_device_id == job.zkt_device_id,
                TerminalRecordManifest.generation == job.terminal_generation,
                TerminalRecordManifest.source_epoch_id == divergence.source_epoch_id,
                TerminalRecordManifest.canonical_source == True,  # noqa: E712
                TerminalRecordManifest.ordinal < job.committed_next_ordinal,
                TerminalRecordManifest.id > after_id,
            ).order_by(TerminalRecordManifest.id).limit(100)
        ).all()
        if not prefix:
            break
        raw_manifests = []
        for prior in prefix:
            copied = TerminalRecordManifest(
                job_id=None,
                chunk_id=None,
                connector_id=prior.connector_id,
                zkt_device_id=prior.zkt_device_id,
                terminal_serial=prior.terminal_serial,
                generation=prior.generation,
                source_epoch_id=new_epoch.id,
                ordinal=prior.ordinal,
                source_kind="RECOVERY_PREFIX",
                canonical_source=True,
                record_size=prior.record_size,
                raw_record_digest=prior.raw_record_digest,
                terminal_record_key=prior.terminal_record_key,
                occurrence_index=prior.occurrence_index,
                attendance_event_id=prior.attendance_event_id,
                disposition=prior.disposition,
                protected_raw_record=prior.protected_raw_record,
                declared_disposition=prior.declared_disposition,
                interpretation_version=prior.interpretation_version,
                protected_source_claim=prior.protected_source_claim,
                error_code=prior.error_code,
                raw_timestamp=prior.raw_timestamp,
                observed_uid=prior.observed_uid,
                observed_user_id=prior.observed_user_id,
            )
            session.add(copied)
            if copied.disposition == "RAW_PRESERVED":
                raw_manifests.append(copied)
        attach_source_work(session, connector, raw_manifests)
        session.flush()
        after_id = prefix[-1].id
    for coverage in session.scalars(
        select(ReconciliationCoverage).where(
            ReconciliationCoverage.zkt_device_id == job.zkt_device_id,
            ReconciliationCoverage.active == True,  # noqa: E712
        )
    ).all():
        coverage.active = False
        coverage.invalidated_reason = "SUPERSEDED_BY_CONFIRMED_SOURCE_MUTATION"
        coverage.invalidated_at = now
        coverage.updated_at = now
    job.source_epoch_id = new_epoch.id
    job.status = "QUEUED"
    job.phase = "RECOVERING_AFTER_SOURCE_CHANGE"
    job.wait_reason = None
    job.error_code = None
    job.error_message = None
    job.next_retry_at = now
    job.auto_retry_count += 1
    job.review_required = True
    job.completion_outcome = "CURRENT_TRUTH_CERTIFIED_WITH_SOURCE_CHANGE"
    divergence.state = "CONFIRMED_NEW_EPOCH"
    divergence.resolved_at = now
    divergence.next_probe_at = None
    _event(
        session,
        job,
        "SOURCE_RECOVERY_EPOCH_ACTIVATED",
        {
            "divergence_id": divergence.divergence_id,
            "source_epoch_id": new_epoch.epoch_id,
            "reused_prefix_through": job.committed_next_ordinal,
        },
    )


def _safety_hold(
    session: Session, job: ReconciliationJob, code: str, message: str
) -> ReconciliationJob:
    _release_assignment(job)
    job.status = "NEEDS_ATTENTION"
    job.phase = "WAITING_FOR_SAFE_WINDOW"
    job.wait_reason = code
    job.error_code = code
    job.error_message = message
    job.updated_at = utc_now()
    _event(session, job, "SAFETY_HOLD", {"code": code, "message": message})
    return job


def _event(
    session: Session,
    job: ReconciliationJob,
    state: str,
    details: dict,
    *,
    idempotency_key: str | None = None,
) -> None:
    session.add(
        ReconciliationEvent(
            job_id=job.id,
            state=state,
            details=details,
            idempotency_key=idempotency_key,
        )
    )


def _assurance_outcome(job: ReconciliationJob) -> str | None:
    """Return a stable operator-facing assurance outcome.

    ``completion_outcome`` predates the recovery workflow and is retained for
    compatibility with existing certificates.  This derived value gives the
    UI and API the explicit lanes promised by the recovery contract without
    rewriting historical job rows.
    """

    if job.status != "COMPLETED":
        return "REVIEW_REQUIRED" if job.status == "NEEDS_ATTENTION" else None
    if job.completion_outcome == "LIVE_POLL_RESTORED":
        # A Hikvision recent tail ends when the ESP poll recovers; it never
        # certifies source coverage or Oracle membership.
        return "NOT_CERTIFIED"
    if job.completion_outcome == "CERTIFIED_WITH_CORRECTED_SOURCE_EXCEPTIONS":
        return "COMPLETED_WITH_CORRECTIONS"
    if job.completion_outcome == "COMPLETED_WITH_IDENTITY_HOLDS":
        return "COMPLETED_WITH_IDENTITY_HOLDS"
    if job.completion_outcome == "CERTIFIED_WITH_REVIEWED_SOURCE_EXCEPTIONS":
        return "COMPLETED_WITH_REVIEW"
    if job.blocked_identity_count and not job.ords_review_count:
        return "COMPLETED_WITH_IDENTITY_HOLDS"
    return "ALL_CONFIRMED"


# Why a job that has not started, or has stopped for a moment, is waiting.
WAITING_FOR_TURN_COPY = {
    "WAITING_FOR_SCAN_SLOT": "Waiting for a free slot; other machines are being read first. ADD continues by itself.",
    "COMMAND_ACTIVE": "Waiting for another command on this machine to finish. ADD continues by itself.",
    "LEASE_ACTIVE": "Waiting until the enrollment access on this machine has ended. ADD continues by itself.",
    "IDENTITY_SNAPSHOT_UNSTABLE": "Waiting for the complete user list of this machine. ADD continues by itself.",
    "WAITING_FOR_ZKT": "Waiting for the attendance machine to answer. ADD continues by itself.",
}


def _operator_status(job: ReconciliationJob, *, connected: bool) -> tuple[str, str]:
    if job.status in {"PAUSED", "PAUSE_REQUESTED"}:
        return (
            "PAUSED",
            "Reconciliation is durably paused. Its committed checkpoint is safe and will be used when an administrator resumes it.",
        )
    if job.status == "CANCELLED":
        return (
            "CANCELLED",
            "Reconciliation was cancelled without deleting its committed source evidence.",
        )
    # Only a job that still has to read the machine waits for its box.
    if (
        job.status in {"QUEUED", "RUNNING"}
        and job.capture_certified_at is None
        and (not connected or job.wait_reason == "WAITING_FOR_DEVICE")
    ):
        return (
            "WAITING_FOR_DEVICE",
            "Waiting for the device to reconnect. Committed progress is safe and will resume automatically.",
        )
    if job.phase == "VERIFYING_SOURCE_CHANGE":
        return (
            "VERIFYING_SOURCE_CHANGE",
            "Waiting to read this machine again, to confirm a change in its history. ADD continues by itself."
            if job_waits(job)
            else "ADD is confirming a terminal-history change with independent fresh reads.",
        )
    if job.phase in {"RECOVERING_AFTER_INTERRUPTION", "RECOVERING_AFTER_SOURCE_CHANGE"}:
        return (
            "RECOVERING",
            "Waiting for the next try. ADD continues by itself from the last saved point."
            if job_waits(job)
            else "Reconciliation is recovering automatically from its last durable checkpoint.",
        )
    if job.wait_reason in {"HISTORY_BACKLOG_BACKPRESSURE", "HISTORY_BACKLOG_CREDIT_EXHAUSTED"}:
        return (
            "WAITING_FOR_ORACLE_CAPACITY",
            "Terminal capture is temporarily paused while previously committed Oracle work drains.",
        )
    if job.status == "NEEDS_ATTENTION" and job.error_code in COVERAGE_FINALISATION_HOLDS:
        return (
            "REVIEW_REQUIRED",
            f"{job.error_message or 'Sealing this source checkpoint was held fail-closed.'} "
            f"{finalisation_hold_guidance(job.error_code)} Retry is accepted only when ADD's re-check of "
            "this checkpoint no longer predicts the same hold.",
        )
    if job.status == "NEEDS_ATTENTION":
        return (
            "REVIEW_REQUIRED",
            job.error_message or "A correctness check needs administrator review; committed progress remains safe.",
        )
    if (
        job.status == "COMPLETED"
        and job.completion_outcome == "CERTIFIED_WITH_REVIEWED_SOURCE_EXCEPTIONS"
    ):
        return (
            "COMPLETED_WITH_REVIEW",
            "Terminal source coverage and Oracle membership are certified. Reviewed invalid or malformed source records remain preserved and excluded fail-closed.",
        )
    if job.status == "COMPLETED" and _assurance_outcome(job) == "COMPLETED_WITH_IDENTITY_HOLDS":
        return (
            "COMPLETED_WITH_IDENTITY_HOLDS",
            "Terminal source coverage and confirmed Oracle deliveries completed. Identity-held punches remain preserved for exact identity review and were not bulk released.",
        )
    if job.status == "COMPLETED" and _assurance_outcome(job) == "COMPLETED_WITH_CORRECTIONS":
        return (
            "COMPLETED_WITH_CORRECTIONS",
            "Terminal source coverage and Oracle membership are certified. Corrected events are linked to immutable source evidence and delivered through the normal outbox.",
        )
    if job.status == "COMPLETED" and job.review_required:
        return (
            "COMPLETED_WITH_REVIEW",
            "Current terminal truth is certified. A preserved historical source change remains available for review.",
        )
    if job.status == "COMPLETED":
        return ("COMPLETED", "Terminal source coverage and Oracle membership are certified.")
    if job.status == "INVALIDATED":
        return (
            "INVALIDATED",
            "This result is no longer valid. If no newer job covers this machine, start a new reconcile.",
        )
    if job.capture_certified_at is not None:
        return ("VERIFYING_ORACLE", "Terminal source capture is complete; ADD is proving Oracle membership.")
    if job.status == "QUEUED" or job_waits(job):
        return (
            "WAITING_FOR_ITS_TURN",
            WAITING_FOR_TURN_COPY.get(job.wait_reason, "Waiting for its turn. ADD continues by itself."),
        )
    return (
        "CAPTURING_SOURCE",
        "ADD is committing terminal source records in bounded restart-safe chunks.",
    )


def _eta(job: ReconciliationJob, *, chunks: int, connected: bool) -> dict:
    unavailable = None
    if job.status in TERMINAL_JOB_STATES:
        unavailable = job.status
    elif job.status in {"PAUSED", "PAUSE_REQUESTED", "NEEDS_ATTENTION"}:
        unavailable = job.wait_reason or job.status
    elif job.capture_certified_at is not None:
        # Source scan throughput does not measure the independent Oracle
        # delivery/check path, so projecting it as an Oracle ETA is misleading.
        unavailable = (
            "ORACLE_OUTCOME_REVIEW_REQUIRED"
            if job.ords_review_count
            else "ORACLE_PROGRESS_RATE_UNAVAILABLE"
        )
    elif not connected:
        unavailable = "WAITING_FOR_DEVICE"
    elif chunks < 5 or job.started_at is None or job.last_progress_at is None:
        unavailable = "COLLECTING_THROUGHPUT"
    elapsed = 0.0
    if job.started_at and job.last_progress_at:
        elapsed = max(0.0, (ensure_utc(job.last_progress_at) - ensure_utc(job.started_at)).total_seconds())
    if elapsed < 60:
        unavailable = unavailable or "COLLECTING_THROUGHPUT"
    if unavailable or not job.cutoff_count or job.scanned_count <= 0:
        return {
            "low_seconds": None,
            "high_seconds": None,
            "confidence": "UNAVAILABLE",
            "unavailable_reason": unavailable or "SCOPE_UNKNOWN",
        }
    rate = job.scanned_count / elapsed
    scan_remaining = max(0, job.cutoff_count - job.scanned_count)
    scan_seconds = scan_remaining / max(rate, 0.001)
    point = max(scan_seconds, float(job.ords_pending_count) / max(rate, 0.001))
    return {
        "low_seconds": int(point * 0.8),
        "high_seconds": max(1, int(point * 1.3)),
        "confidence": "HIGH" if chunks >= 20 else "MEDIUM",
        "unavailable_reason": None,
    }
