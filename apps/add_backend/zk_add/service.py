from __future__ import annotations

import hashlib
import json
import re
import secrets
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy import func, literal_column, or_, select
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from zk_add.audit import append_audit
from zk_add.device_health import (
    Health,
    bind_unbound_row,
    ROLLBACK_SLOT_RESIDUE,
    classify_led_latch,
    rollback_slot_residue_candidate,
    rollback_slot_residue_history,
    rollback_slot_residue_latch,
    diagnostics_evidence,
    diagnostics_reporting,
    DEVICE_REJECTION_CATEGORIES,
    apply_device_health,
    diagnostics_starting,
    hard_storage_evidence,
    health_summary,
    health_telemetry,
    soft_owner_not_ready,
    storage_recovery_role,
    terminal_link,
)
from zk_add.crypto import (
    cnic_lookup,
    decrypt_cnic,
    decrypt_json,
    decrypt_text,
    encrypt_cnic,
    encrypt_json,
    encrypt_text,
    mask_cnic,
    normalize_cnic,
)
from zk_add.attendance_identity_evidence import TERMINAL_RECONCILE_SOURCES
from zk_add.identity import (
    build_machine_name,
    clean_display_name,
    parse_machine_name,
    suspect_cnic_name,
)
from zk_add.identity_conflicts import (
    valid_identity_resolutions,
    valid_resolution_for_user,
)
from zk_add.models import (
    AttendanceEvent,
    AttendanceDeliverySweep,
    AttendanceRepairItem,
    Connector,
    ConnectorCredential,
    DeviceAlert,
    DeviceCommand,
    DeviceCommandEvent,
    DeviceConnectionEvent,
    DeviceLog,
    DeviceTelemetry,
    DeviceUser,
    DeviceUserSnapshot,
    HistoricalCurrentIdentityResolution,
    IdentityConflictResolution,
    IdentityTombstone,
    OracleReceipt,
    OrdsOutbox,
    Site,
    TemporaryAdminLease,
    UserDeletionItem,
    UserDeletionJob,
    ZKTDevice,
)
from zk_add.attendance_identity_evidence import DUMP_RECONCILE_SOURCES
from zk_add.schemas import (
    AttendanceEventIn,
    HeartbeatPayload,
    OracleReceiptBatchRequest,
    UserSnapshotRequest,
)
from zk_add.queue_evidence import (
    LATER_ACCEPTANCE, custody_only, evidence_identity, find_held_copy, holds_refused_copy, unheld_evidence,
)
from zk_add.security import connector_token_hash
from zk_add.settings import settings
from zk_add.identity_states import (
    PINNED_IDENTITY_RESOLUTION_STATUSES,
    VERIFIED_IDENTITY_RESOLUTION_STATUSES,
)
from zk_add.identity_provenance import historical_identity_is_supported
from zk_add.time_utils import ensure_utc, parse_datetime, plain_duration, utc_now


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

# These captures are created by the authenticated connector itself.  They may
# omit the per-row serial on older firmware, but the connector's confirmed
# binding is still usable as provenance when the capture was received after
# that binding was established.  Operator/manual replay is deliberately not
# included: a manually supplied row must carry its own terminal evidence.
CONNECTOR_OWNED_CAPTURE_SOURCES = frozenset(
    {"DUMP_STARTUP", "DUMP_RECONNECT", "RECONCILE_15M"}
)

ORDS_DELIVERY_ACKED_STATUSES = frozenset(
    {"ACKED", "ACKED_CHECK", "ACKED_FIRMWARE"}
)
ORDS_DELIVERY_QUARANTINE_STATUSES = frozenset(
    {
        "QUARANTINED_INVALID_EVENT_UID",
        "QUARANTINED_INVALID_DEVICE_TIME",
        "QUARANTINED_IDENTITY_REUSE",
        "QUARANTINED_SOURCE_CONFLICT",
        "QUARANTINED_MISSING_TERMINAL_PROVENANCE",
        "QUARANTINED_ORDS_REJECTED",
    }
)


def trusted_capture_terminal_serial(
    *,
    zkt: ZKTDevice,
    source: str,
    supplied_serial: str | None,
    captured_at: datetime,
) -> tuple[str | None, str | None]:
    """Return a terminal serial only when its provenance is independently bound.

    An explicit serial remains authoritative for the normal namespace check;
    this helper only fills the legacy missing-serial case.  The timestamp gates
    prevent a current connector assignment from being projected onto an old
    punch captured before the terminal was confirmed (for example after a
    hardware replacement) or while the board was on another terminal.
    """
    if supplied_serial:
        return supplied_serial, "PAYLOAD"
    if source not in CONNECTOR_OWNED_CAPTURE_SOURCES:
        return None, None
    serial = zkt.serial
    if not (
        serial
        and zkt.terminal_binding_state == "CONFIRMED"
        and zkt.confirmed_serial == serial
        and zkt.serial_confirmed_at is not None
        and ensure_utc(captured_at) >= ensure_utc(zkt.serial_confirmed_at)
        and (
            zkt.terminal_changed_at is None
            or ensure_utc(captured_at) >= ensure_utc(zkt.terminal_changed_at)
        )
    ):
        return None, None
    return serial, "VERIFIED_CONNECTOR_BINDING"
TERMINAL_COMMAND_STATES = {
    "SUCCEEDED",
    "FAILED",
    "CANCELLED",
    "CANCELED",
    "EXPIRED",
}
MUTATING_COMMANDS = {
    "CREATE_USER",
    "UPDATE_USER",
    "DELETE_USER",
    "GRANT_TEMP_ADMIN",
    "REVOKE_TEMP_ADMIN",
    "RESTART_ZKT",
    "ESP_REBOOT",
    "APPLY_CONFIG",
    "PIN_TERMINAL_SERIAL",
}
ORACLE_ALLOWED_CAPTURE_TYPES = {
    "LIVE",
    "LIVE_POLL",
    "DUMP_RECONNECT",
    "DUMP_STARTUP",
    "MANUAL_REPROCESS",
}
IDENTITY_CONFLICT_DUPLICATE_CNIC = "DUPLICATE_CNIC"
ACTIVE_USER_DELETION_JOB_STATES = {"QUEUED", "RUNNING", "CANCEL_REQUESTED"}
TERMINAL_USER_DELETION_ITEM_STATES = {"SUCCEEDED", "FAILED", "CANCELED", "EXPIRED"}
UNRESOLVED_HISTORICAL_IDENTITY_STATES = {
    "BLOCKED_IDENTITY",
    "QUARANTINED_IDENTITY_REUSE",
}
ORACLE_CONFIRMATION_PATH_PRIORITY = {
    "FIRMWARE_LIVE": 1,
    "FIRMWARE_BULK": 2,
    "FIRMWARE_RECONCILE": 3,
}
MIN_PLAUSIBLE_ATTENDANCE_TIME = datetime(2010, 1, 1, tzinfo=timezone.utc)
MAX_DEVICE_CLOCK_LEAD = timedelta(days=1)
AUTO_SYNC_LIVE_EVENT_AGE = timedelta(minutes=10)
OTA_FAILURE_CODE_PATTERN = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
OTA_FAILURE_MESSAGES = {
    "IMAGE_TOO_LARGE": "The signed OTA image does not fit the inactive application slot.",
    "DOWNLOAD_BEGIN_FAILED": "The ESP could not begin the secure OTA download.",
    "IMAGE_DESCRIPTOR_MISMATCH": "The downloaded image descriptor does not match the assigned release.",
    "DOWNLOAD_OR_SIGNATURE_FAILED": "The ESP could not complete and authenticate the OTA download.",
    # ZKT 2.7.7: esp_partition_get_sha256 failed on the written slot (its
    # header, its own appended digest, or reading it). The owner may retry the
    # same target; the fresh deployment downloads from byte 0.
    "PARTITION_HASH_FAILED": ("The downloaded image did not verify on the device. Retry the same target to "
                              "download it again from the start."),
    "IMAGE_HASH_MISMATCH": "The written OTA partition digest does not match the signed release.",
    # ZKT 2.7.7: the device's OTA floor refused an image that cannot read its redo area.
    "STORAGE_REDO_FLOOR": "The ESP keeps custody in its storage redo area; only 2.7.6 or later may be installed.",
}
LOCAL_BOOT_WAIT_REASONS = frozenset({
    "BOOT_LOCAL_STORAGE_UPGRADE", "BOOT_LOCAL_JOURNAL_RECOVERY",
    "BOOT_LOCAL_STORAGE_UNVERIFIED", "BOOT_LOCAL_TELEMETRY_LOCK",
    "BOOT_LOCAL_TERMINAL_SESSION", "BOOT_LOCAL_TERMINAL_COUNTS",
    "BOOT_LOCAL_LEGACY_WORKERS",
})


def _local_boot_is_waiting(payload: HeartbeatPayload, release) -> bool:
    """Recognize bounded local validation, without granting any boot verdict.

    Journal-capable firmware exposes its current local wait reason in
    last_error while READY_TO_BOOT. The task gets 900 seconds to recover;
    allow one minute for startup/scheduling, but never suppress a terminal
    error, an expired wait, or evidence for a different running image.
    """
    from zk_add.ota import _application_sha256, _versions_match
    from zk_add.zkt_bridge_contract import BRIDGE_VERSIONS

    ota = payload.ota
    digest = _application_sha256(release)
    return (
        release.version in {*BRIDGE_VERSIONS, "2.7.0"}
        and (release.manifest or {}).get("firmware_family", "zkt") == "zkt"
        and ota.state == "READY_TO_BOOT"
        and ota.last_error in LOCAL_BOOT_WAIT_REASONS
        and _versions_match(payload.firmware_version, release.version)
        and _versions_match(ota.running_version, release.version)
        and ota.running_partition in {"ota_0", "ota_1"}
        and bool(digest) and ota.image_sha256 == digest
        and ota.secure_boot and ota.rollback_enabled
        and ota.partition_layout == release.partition_layout
        and ota.bytes_written == release.image_size == ota.image_size
        and 0 < ota.boot_health_checks < 900
        and not ota.boot_health_last_ready
        and payload.uptime_seconds is not None
        and 0 <= payload.uptime_seconds <= 960
    )


def attendance_device_time_is_plausible(
    device_event_time: datetime,
    captured_at: datetime,
) -> bool:
    event_time = ensure_utc(device_event_time)
    capture_time = ensure_utc(captured_at)
    return (
        event_time >= MIN_PLAUSIBLE_ATTENDANCE_TIME
        and event_time <= capture_time + MAX_DEVICE_CLOCK_LEAD
    )


def apply_ota_heartbeat_diagnostics(
    session: Session,
    *,
    connector: Connector,
    payload: HeartbeatPayload,
) -> None:
    """Turn a legacy local-only OTA failure into durable, fail-closed evidence.

    Zone Lite releases predating explicit failure reporting still include their
    bounded OTA journal in every heartbeat. Only a matching, non-terminal
    deployment may be changed by that evidence, so stale journal state cannot
    fail a later release.
    """

    ota = payload.ota
    target_version = ota.target_version.strip()
    runtime_state = ota.state.strip().upper()
    reported_error = ota.last_error.strip().upper()

    # Keep imports local: OTA models already depend on the connector model and
    # service imports are also used by migration/bootstrap tooling.
    from zk_add.ota import (
        ACTIVE_DEPLOYMENT_STATES,
        FirmwareCampaign,
        FirmwareDeployment,
        FirmwareRelease,
        _versions_match,
        record_progress,
    )

    deployment = session.scalar(
        select(FirmwareDeployment)
        .join(FirmwareCampaign)
        .where(
            FirmwareDeployment.connector_id == connector.id,
            FirmwareDeployment.status.in_(ACTIVE_DEPLOYMENT_STATES),
            FirmwareCampaign.status.in_(["ACTIVE", "PAUSED"]),
        )
        .order_by(FirmwareDeployment.id.desc())
    )
    if deployment is None:
        return

    from zk_add.ota import previous_firmware_return_evidence

    evidence = previous_firmware_return_evidence(
        session, connector=connector, deployment=deployment, payload=payload,
    )
    if evidence is not None:
        # The ESP's own BOOTLOADER_ROLLBACK report may have been recorded
        # while this heartbeat was read: label and alert only a transition
        # this heartbeat makes.
        locked = session.scalar(select(FirmwareDeployment).where(FirmwareDeployment.id == deployment.id)
                                .with_for_update().execution_options(populate_existing=True))
        if locked is None or locked.status not in {"BOOTED_PENDING", "RECONCILING"}:
            return
        diagnosis = _diagnose_target_return(session, connector, deployment, evidence)
        from zk_add.ota_interruption import TARGET_BOOT_INTERRUPTED, interrupted_message

        interrupted = diagnosis["classification"] == TARGET_BOOT_INTERRUPTED
        rollback_code = TARGET_BOOT_INTERRUPTED if interrupted else "PREVIOUS_FIRMWARE_OBSERVED"
        rollback_message = interrupted_message(diagnosis) if interrupted else (
            "The ESP has returned to its previous firmware after a verified "
            "target boot. Two fresh heartbeats confirm the return; the reset "
            "cause was not reported. The campaign remains paused for review."
        )
        record_progress(
            session, connector=connector,
            deployment_public_id=deployment.deployment_id,
            state="ROLLED_BACK", bytes_written=deployment.bytes_written,
            running_version=payload.firmware_version,
            running_partition=ota.running_partition,
            image_sha256=ota.image_sha256,
            error_code=rollback_code, error_message=rollback_message,
            event_details={"return_evidence": evidence, "diagnosis": diagnosis},
        )
        _flag_target_return(session, connector, code=rollback_code, message=rollback_message,
                            evidence=evidence, diagnosis=diagnosis)
        return

    # A heartbeat for another target, or a heartbeat with no OTA evidence,
    # must not affect the current deployment.
    if not target_version or not _versions_match(
        target_version, deployment.target_version
    ):
        return

    # Releases through 2.4.12 retain the previous attempt's error in RAM. A
    # fresh assignment for the same target therefore reports that stale error
    # while the OTA task is actively transferring. Once an attempt actually
    # stops, the runtime returns to the durable journal state (for example,
    # DOWNLOADING), so only UPDATING is safe to treat as active work here.
    if runtime_state == "UPDATING":
        connector.ota_state = "UPDATING"
        return

    # ZKT 2.7.7: PARTITION_HASH_FAILED needs a complete download of this
    # deployment. A heartbeat built before its latest download grant carries
    # the previous attempt's error (kept in RAM until a reboot) and must not
    # fail the owner's retry, even once the retry has reported progress.
    if reported_error == "PARTITION_HASH_FAILED" and deployment.status in {"OFFERED", "DOWNLOADING"}:
        from zk_add.ota_interruption import unverified_image_current
        if not unverified_image_current(session, connector, deployment, payload.uptime_seconds):
            connector.ota_state = "UPDATING"
            return

    if not reported_error:
        if runtime_state in {
            "DOWNLOADING",
            "VERIFYING",
            "READY_TO_BOOT",
            "BOOTED_PENDING",
            "RECONCILING",
        }:
            connector.ota_state = "UPDATING"
        return

    error_code = (
        reported_error
        if OTA_FAILURE_CODE_PATTERN.fullmatch(reported_error)
        else "DEVICE_REPORTED_FAILURE"
    )
    release = session.get(FirmwareRelease, deployment.release_id)
    if release is None:
        return
    if (connector.firmware_family == "zkt"
            and deployment.status == "READY_TO_BOOT"
            and _local_boot_is_waiting(payload, release)):
        connector.ota_state = "UPDATING"
        return
    from zk_add.ota_interruption import download_interruption

    interruption = download_interruption(
        session, connector=connector, deployment=deployment, release=release,
        payload=payload, error_code=error_code, runtime_state=runtime_state,
    )
    if interruption is not None and interruption["decision"] in {"WAIT", "RETRY_SCHEDULED"}:
        # 2.6.0-2.6.15 resume this deployment when it is offered again; the
        # end-to-end signature and digest checks still gate boot selection.
        connector.ota_state = "UPDATING"
        return
    error_message = OTA_FAILURE_MESSAGES.get(
        error_code,
        "The ESP reported a fail-closed OTA error.",
    )
    if interruption is not None:
        error_code, error_message = interruption["error_code"], interruption["message"]
    fail_ota_deployment(
        session, connector=connector, deployment=deployment, error_code=error_code,
        error_message=error_message, runtime_state=runtime_state,
        bytes_written=min(release.image_size, max(deployment.bytes_written, ota.bytes_written)),
    )


def fail_ota_deployment(session: Session, *, connector: Connector, deployment, error_code: str,
                        error_message: str, runtime_state: str, bytes_written: int | None = None) -> None:
    """Fail an active deployment closed: FAILED, the campaign paused, the ESP's OTA blocked, an alert."""
    from zk_add.ota import record_progress

    record_progress(
        session,
        connector=connector,
        deployment_public_id=deployment.deployment_id,
        state="FAILED",
        bytes_written=deployment.bytes_written if bytes_written is None else bytes_written,
        error_code=error_code,
        error_message=error_message,
    )
    connector.ota_state = "OTA_BLOCKED"
    connector.last_error_code = f"OTA_{error_code}"
    connector.last_error_message = error_message
    upsert_alert(
        session,
        connector,
        code="OTA_DEVICE_REPORTED_FAILURE",
        severity="HIGH",
        message=error_message,
        details={
            "error_code": error_code,
            "runtime_state": runtime_state[:40],
            "target_version": deployment.target_version,
        },
    )


def _diagnose_target_return(session: Session, connector: Connector, deployment, evidence: dict) -> dict:
    """Classification and rollback evidence; missing evidence never blocks the fail-closed return."""
    from zk_add.ota_interruption import diagnose_return

    try:
        return diagnose_return(session, connector=connector, deployment=deployment, return_evidence=evidence)
    except (ArithmeticError, KeyError, TypeError, ValueError):
        return {"classification": "UNCLASSIFIED", "unclassified_reasons": ["EVIDENCE_UNAVAILABLE"]}


def _flag_target_return(session: Session, connector: Connector, *, code: str, message: str,
                        evidence: dict, diagnosis: dict) -> None:
    connector.last_error_code = f"OTA_{code}"
    connector.last_error_message = message
    upsert_alert(
        session, connector, code="OTA_DEVICE_ROLLED_BACK", severity="HIGH",
        message=message, details={
            **evidence, "classification": diagnosis["classification"], "diagnosis": diagnosis,
        },
    )


def _device_return_in_scope(session: Session, deployment, *, running_version: str | None) -> bool:
    from zk_add.ota import FirmwareRelease, _versions_match
    from zk_add.ota_interruption import return_in_scope

    return (deployment is not None and deployment.status == "BOOTED_PENDING"
            and _versions_match(running_version, deployment.previous_version)
            and not _versions_match(running_version, deployment.target_version)
            and return_in_scope(deployment, session.get(FirmwareRelease, deployment.release_id)))


def device_reported_return_candidate(
    session: Session, *, connector: Connector, deployment_public_id: str,
    running_version: str | None, error_code: str | None,
) -> bool:
    """A cheap, lock-free scope check; every other progress report keeps the unchanged path.

    record_device_reported_return re-checks the same conditions under its locks.
    """
    from zk_add.ota import FirmwareDeployment

    if connector.firmware_family != "zkt" or (error_code or "").strip().upper() != "BOOTLOADER_ROLLBACK":
        return False
    deployment = session.scalar(select(FirmwareDeployment).where(
        FirmwareDeployment.deployment_id == deployment_public_id,
        FirmwareDeployment.connector_id == connector.id))
    return _device_return_in_scope(session, deployment, running_version=running_version)


def record_device_reported_return(
    session: Session, *, connector: Connector, deployment_public_id: str, bytes_written: int,
    running_version: str | None, running_partition: str | None, image_sha256: str | None,
    error_code: str | None, error_message: str | None,
):
    """A 2.6.0-2.6.15 ESP's own ROLLED_BACK BOOTLOADER_ROLLBACK report from an unconfirmed target boot.

    The same evidence and classification as the heartbeat-inferred return, so
    which of the two reaches ADD first no longer decides the label, the alert
    or the owner's retry. None when the report is outside that scope: the
    caller records it unchanged. Raises ReturnEvidencePending (a 409 the ESP
    repeats every 60 s) while the return boot has sent no heartbeat yet, for
    at most RETURN_REPORT_WAIT_SECONDS after the target's last report.

    The connector is locked before the deployment, the order of the
    WebSocket heartbeat that can observe the same return, so the two never
    deadlock; the heartbeat then waits for this report's commit.
    """
    from zk_add.ota import FirmwareDeployment, record_progress
    from zk_add.ota_interruption import (
        TARGET_BOOT_INTERRUPTED,
        ReturnEvidencePending,
        device_return_evidence,
        interrupted_message,
        return_report_may_wait,
    )

    if connector.firmware_family != "zkt" or (error_code or "").strip().upper() != "BOOTLOADER_ROLLBACK":
        return None
    # Re-read under the lock: the return boot's first heartbeat may have
    # committed a newer boot_id since this request authenticated.
    session.scalar(select(Connector).where(Connector.id == connector.id).with_for_update(key_share=True)
                   .execution_options(populate_existing=True))
    deployment = session.scalar(select(FirmwareDeployment).where(
        FirmwareDeployment.deployment_id == deployment_public_id,
        FirmwareDeployment.connector_id == connector.id,
    ).with_for_update().execution_options(populate_existing=True))
    if not _device_return_in_scope(session, deployment, running_version=running_version):
        return None
    evidence = device_return_evidence(session, connector=connector, deployment=deployment)
    if evidence is None:
        if return_report_may_wait(session, deployment):
            raise ReturnEvidencePending(
                "RETURN_EVIDENCE_PENDING: ADD records this return once the return boot's first heartbeat "
                "arrives; repeat the report.")
        return None
    diagnosis = _diagnose_target_return(session, connector, deployment, evidence)
    interrupted = diagnosis["classification"] == TARGET_BOOT_INTERRUPTED
    code = TARGET_BOOT_INTERRUPTED if interrupted else "BOOTLOADER_ROLLBACK"
    message = interrupted_message(diagnosis) if interrupted else (
        error_message or "The ESP reported that its bootloader returned to the previous firmware before the "
        "new image was confirmed; the reset cause was not reported. The campaign remains paused for review.")
    record_progress(
        session, connector=connector, deployment_public_id=deployment.deployment_id,
        state="ROLLED_BACK", bytes_written=bytes_written, running_version=running_version,
        running_partition=running_partition, image_sha256=image_sha256,
        error_code=code, error_message=message,
        event_details={"return_evidence": evidence, "diagnosis": diagnosis,
                       "device_error_code": "BOOTLOADER_ROLLBACK", "device_error_message": error_message},
    )
    _flag_target_return(session, connector, code=code, message=message, evidence=evidence, diagnosis=diagnosis)
    return deployment


def user_snapshot_state_hash(snapshot: UserSnapshotRequest) -> str:
    """Hash every terminal field that can change attendance identity or authorization."""
    digest = hashlib.sha256()
    for row in snapshot.users:
        for value in (
            row.uid,
            row.user_id,
            row.terminal_identity_fingerprint or "",
            row.terminal_state_fingerprint or "",
        ):
            digest.update(value.encode("utf-8"))
            digest.update(b"\0")
    return digest.hexdigest()


def ensure_site(session: Session, zone_id: str, zone_name: str) -> Site:
    site = session.scalar(select(Site).where(Site.site_id == zone_id))
    if site is None:
        site = Site(site_id=zone_id, name=zone_name, timezone="Asia/Karachi")
        session.add(site)
        session.flush()
    return site


def onboard_connector(
    session: Session,
    *,
    hardware_id: str,
    zone_id: str,
    zone_name: str,
    device_id: str,
    firmware_version: str,
    expected_serial: str | None,
    actor: str,
    ip_address: str | None,
    firmware_family: str = "zkt",
) -> tuple[Connector, str, bool]:
    from zk_add.terminal_families import firmware_family as validate_family
    firmware_family = validate_family(firmware_family)
    site = ensure_site(session, zone_id, zone_name)
    connector = session.scalar(select(Connector).where(Connector.hardware_id == hardware_id))
    created = connector is None
    if connector is not None and validate_family(connector.firmware_family) != firmware_family:
        raise ValueError("FIRMWARE_FAMILY_MISMATCH")
    if connector is None:
        connector = Connector(
            connector_id=str(uuid4()),
            hardware_id=hardware_id,
            site_id=site.id,
            zone_id=zone_id,
            zone_name=zone_name,
            device_id=device_id,
            display_name=zone_name,
            firmware_version=firmware_version,
            firmware_family=firmware_family,
            terminal_vendor=firmware_family,
            terminal_protocol="isapi" if firmware_family == "hikvision" else "zkt_tcp",
            lifecycle_state="ONBOARDING",
        )
        session.add(connector)
        session.flush()
        session.add(
            ZKTDevice(
                connector_id=connector.id,
                expected_serial=expected_serial,
                serial=expected_serial,
                terminal_binding_state=(
                    "CONFIRMED" if expected_serial else "SERIAL_CONFIRMATION_REQUIRED"
                ),
                confirmed_serial=expected_serial,
                serial_confirmed_by=("AUTO_ONBOARD_EXPECTED_SERIAL" if expected_serial else None),
                serial_confirmed_at=(utc_now() if expected_serial else None),
                certification_state="READ_ONLY",
                capability_profile={
                    "read_users": True,
                    "read_attendance": True,
                    "user_write": False,
                    "create_user": False,
                    "delete_user": False,
                    "admin_lease": False,
                    "protocol_restart": False,
                    "telnet_recovery": False,
                    "name_bytes": 24,
                },
            )
        )
    else:
        connector.site_id = site.id
        connector.zone_id = zone_id
        connector.zone_name = zone_name
        connector.device_id = device_id
        connector.display_name = zone_name
        connector.firmware_version = firmware_version
        if connector.zkt_device and expected_serial and not connector.zkt_device.expected_serial:
            connector.zkt_device.expected_serial = expected_serial
            connector.zkt_device.confirmed_serial = expected_serial
            connector.zkt_device.terminal_binding_state = "CONFIRMED"
            connector.zkt_device.serial_confirmed_by = "AUTO_ONBOARD_EXPECTED_SERIAL"
            connector.zkt_device.serial_confirmed_at = utc_now()

    now = utc_now()
    overlap_until = now + timedelta(seconds=settings.onboarding_token_overlap_seconds)
    for credential in session.scalars(
        select(ConnectorCredential).where(
            ConnectorCredential.connector_id == connector.id,
            ConnectorCredential.active == True,  # noqa: E712
            ConnectorCredential.revoked_at == None,  # noqa: E711
        )
    ).all():
        credential.valid_until = overlap_until
    raw_token = secrets.token_urlsafe(48)
    session.add(
        ConnectorCredential(
            connector_id=connector.id,
            token_hash=connector_token_hash(raw_token),
            token_last4=raw_token[-4:],
        )
    )
    connector.onboarding_generation = (connector.onboarding_generation or 0) + 1
    connector.last_onboarded_at = now
    connector.updated_at = now
    append_audit(
        session,
        actor=actor,
        action="CONNECTOR_AUTO_ONBOARDED" if created else "CONNECTOR_TOKEN_ROTATED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome="SUCCESS",
        ip_address=ip_address,
        after={
            "hardware_id": hardware_id,
            "zone_id": zone_id,
            "device_id": device_id,
            "generation": connector.onboarding_generation,
        },
    )
    # -DUP backups link to their main device as soon as they are set up. A
    # re-flashed board an operator had unlinked keeps that decision.
    from zk_add.redundancy import link_by_name

    session.flush()
    link_by_name(session, connector, ip_address=ip_address)
    return connector, raw_token, created


def auto_certify_zkt(session: Session, connector: Connector, zkt: ZKTDevice) -> None:
    if not zkt.serial or not zkt.online:
        return
    if zkt.expected_serial and zkt.expected_serial != zkt.serial:
        zkt.certification_state = "READ_ONLY"
        zkt.writes_disabled_reason = "SERIAL_MISMATCH"
        return
    # Removed connectors and linked -DUP partners never count as a second
    # claimant (zk_add.redundancy.serial_conflicts).
    from zk_add.redundancy import serial_conflicts

    duplicates = serial_conflicts(session, zkt)
    if not duplicates:
        resolve_on_evidence(session, connector, code="QUARANTINED_DUPLICATE_SERIAL")
        if connector.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL":
            connector.lifecycle_state = "ONLINE" if connector.connected else "OFFLINE"
        if zkt.certification_state == "QUARANTINED" and zkt.writes_disabled_reason == "DUPLICATE_SERIAL":
            zkt.certification_state = "READ_ONLY"
            zkt.writes_disabled_reason = None
    if duplicates:
        # A duplicate serial is ambiguous by definition. Quarantining only the
        # newest claimant would leave an older connector able to mutate the same
        # terminal, so every authenticated claimant is made read-only.
        for claimed in [zkt, *duplicates]:
            claimant = session.get(Connector, claimed.connector_id)
            if claimant is None:
                continue
            claimant.lifecycle_state = "QUARANTINED_DUPLICATE_SERIAL"
            claimant.last_error_code = "QUARANTINED_DUPLICATE_SERIAL"
            claimant.last_error_message = (
                "This ZKT serial is claimed by more than one authenticated connector."
            )
            claimed.certification_state = "QUARANTINED"
            claimed.writes_disabled_reason = "DUPLICATE_SERIAL"
            claimed.capability_profile = {
                **(claimed.capability_profile or {}),
                "user_write": False,
                "create_user": False,
                "delete_user": False,
                "admin_lease": False,
                "protocol_restart": False,
                "telnet_recovery": False,
            }
            upsert_alert(
                session,
                claimant,
                code="QUARANTINED_DUPLICATE_SERIAL",
                severity="CRITICAL",
                message=claimant.last_error_message,
                details={"serial": zkt.serial},
            )
        return

    # One writer per terminal: a -DUP backup reads attendance and users but
    # never writes, so it never races its main device (zk_add.redundancy).
    backup = connector.redundancy_role == "BACKUP"
    if backup and (connector.firmware_family or "zkt") != "zkt":
        from zk_add.redundancy import make_backup_read_only

        make_backup_read_only(zkt)
        return

    if connector.firmware_family == "hikvision":
        profile = {key: value for key, value in (zkt.capability_profile or {}).items()
                   if key not in {"delete_face_qualified", "delete_fingerprint_card_qualified"}}
        approval = profile.get("hikvision_profile_approval") or {}
        health = profile.get("hikvision_health") or {}
        from zk_add.hikvision_write_exception import (
            active as write_exception_active, permanent_active as permanent_write_active,
        )
        temporary_exception = write_exception_active(connector, zkt)
        permanent_exception = permanent_write_active(connector, zkt)
        grant = profile.get("hikvision_write_exception") or {}
        permanent_requested = grant.get("enabled") is True and grant.get("permanent") is True
        writable = (
            approval.get("enabled") is True
            and approval.get("terminal_serial") == zkt.serial == zkt.confirmed_serial
            and approval.get("profile_id") == health.get("capability_profile")
            == "ds-k1t342efwx-v3.3.5-220310-poll5-pilot-v1"
            and health.get("profile_command_version") in {1, 2}
            and zkt.terminal_binding_state == "CONFIRMED"
            and zkt.snapshot_complete and zkt.identity_snapshot_stable
        )
        # Stable-fact profile (Jhelum DS-K1T321MFWX): renames and deletions of
        # regular users only, verified by the ESP on stable facts (version 5).
        from zk_add.hikvision_profiles import STABLE_FACT_PROFILES
        stable_writes = (
            not writable
            and approval.get("enabled") is True
            and approval.get("terminal_serial") == zkt.serial == zkt.confirmed_serial
            and approval.get("profile_id") == health.get("capability_profile")
            and health.get("capability_profile") in STABLE_FACT_PROFILES
            and health.get("profile_command_version") == 5
            and zkt.terminal_binding_state == "CONFIRMED"
            and zkt.snapshot_complete and zkt.identity_snapshot_stable
        )
        # Limited profile pilot capability is not full attendance/OTA certification.
        writable = writable or temporary_exception or stable_writes
        zkt.certification_state = "PROFILE_EXCEPTION" if temporary_exception else "PROFILE_PILOT" if writable else "READ_ONLY"
        zkt.writes_disabled_reason = None if writable else "HIKVISION_WRITE_QUALIFICATION_PENDING"
        zkt.capability_profile = {
            **profile,
            "user_write": bool(writable), "create_user": bool(writable and not stable_writes),
            "delete_user": bool(writable),
            "user_role_write": bool(writable and not temporary_exception and not stable_writes),
            "stable_fact_writes": bool(stable_writes),
            "write_exception_expires_at": None if permanent_exception else "2026-10-15T16:00:00Z" if temporary_exception else "",
            "write_exception_permanent": permanent_exception,
            "write_exception_pending_firmware": permanent_requested and not permanent_exception,
            "delete_all_credentials": bool(writable and not stable_writes and (health.get("profile_command_version") == 2 or temporary_exception)),
            "name_bytes": 128,
            "admin_lease": False, "protocol_restart": False, "telnet_recovery": False,
        }
        return

    if (
        zkt.terminal_binding_state != "CONFIRMED"
        or not zkt.confirmed_serial
        or zkt.confirmed_serial != zkt.serial
    ):
        zkt.certification_state = "READ_ONLY"
        zkt.writes_disabled_reason = "TERMINAL_SERIAL_CONFIRMATION_REQUIRED"
        zkt.capability_profile = {
            **(zkt.capability_profile or {}),
            "user_write": False,
            "create_user": False,
            "delete_user": False,
            "admin_lease": False,
            "protocol_restart": False,
            "telnet_recovery": False,
        }
        return

    if (connector.firmware_family or "zkt") != "zkt":
        return
    record_size = int((zkt.capability_profile or {}).get("observed_user_record_bytes", 0))
    fingerprint = f"{zkt.serial}|{zkt.model or ''}|{zkt.platform or ''}|{record_size}"
    if zkt.certification_fingerprint != fingerprint:
        zkt.certification_fingerprint = fingerprint
        zkt.certification_observations = 1
    else:
        zkt.certification_observations = min(zkt.certification_observations + 1, 1000)
    if backup:
        # Observations keep counting, so a promoted backup certifies promptly.
        from zk_add.redundancy import make_backup_read_only

        make_backup_read_only(zkt)
        return
    if not zkt.stability_since:
        return
    stability_since = ensure_utc(zkt.stability_since)
    if utc_now() - stability_since < timedelta(minutes=2):
        return
    if zkt.certification_observations < 2:
        return

    writable = record_size == 72 and zkt.snapshot_complete
    zkt.certification_state = "CERTIFIED" if writable else "READ_ONLY"
    zkt.writes_disabled_reason = None if writable else (
        "LEGACY_28_BYTE_RECORD" if record_size == 28 else "FULL_USER_SNAPSHOT_REQUIRED"
    )
    zkt.capability_profile = {
        **(zkt.capability_profile or {}),
        "read_users": True,
        "read_attendance": True,
        "user_write": writable,
        "create_user": writable,
        "delete_user": writable,
        "admin_lease": writable,
        "protocol_restart": record_size in {28, 72},
        "telnet_recovery": False,
        "name_bytes": 24 if record_size == 72 else 8,
    }
    if writable:
        resolve_alert(session, connector, code="USER_SNAPSHOT_TRUNCATED")


def apply_firmware_diagnostics(session: Session, connector: Connector, payload: HeartbeatPayload,
                               *, sampled_at: datetime | None = None) -> None:
    from zk_add.runtime_contract import journal_storage_status, runtime_contract, worker_snapshot_fresh

    now = utc_now()
    diagnostics = payload.diagnostics
    # By alias: a repair entry's "class" is stored as the firmware sent it.
    evidence = diagnostics.model_dump(mode="json", by_alias=True) if diagnostics else None
    recovery_role = storage_recovery_role(session, connector, payload)
    if evidence is not None:
        # Bind runtime image/boot evidence to this authenticated sample. The
        # separately registered OTA capability can still belong to an older
        # image while a new boot is waiting or has failed local validation.
        evidence.update(boot_id=connector.boot_id, sample_sequence=connector.last_sequence,
                        sampled_at=ensure_utc(sampled_at).isoformat() if sampled_at else None,
                        ota_runtime=payload.ota.model_dump(mode="json"))
        if recovery_role:
            evidence["worker_contract"] = "NOT_APPLICABLE_STORAGE_RECOVERY"
    connector.firmware_diagnostics = evidence
    connector.firmware_diagnostics_at = now if diagnostics else None
    # ZKT 2.7.7 (design 14.1 item 3): the redo-area OTA floor is latched
    # the moment any heartbeat shows it; a device that rolls back to an image
    # whose heartbeats carry no evidence keeps it.
    if connector.ota_floor_latched_at is None:
        from zk_add.ota import redo_floor_evidence
        if redo_floor_evidence(evidence):
            connector.ota_floor_latched_at = now
    storage = diagnostics.storage if diagnostics else None
    journal_status = journal_storage_status(evidence or {}, payload.uptime_seconds)
    starting = diagnostics_starting(evidence or {}, payload.uptime_seconds)
    # A journal owner that is still starting is neither failed nor verified;
    # hard storage evidence raises at once even then.
    owner_starting = (starting and soft_owner_not_ready(evidence or {})
                      and not hard_storage_evidence(evidence or {}))
    storage_failed = not owner_starting and (
        (storage is not None and storage.durability in {"DEGRADED", "FULL"}) or journal_status in {"DEGRADED", "FULL"})
    storage_verified = not owner_starting and bool(
        storage and storage.durability == "HEALTHY" and storage.persistence_verified
        and storage.recovery_complete and journal_status in {None, "HEALTHY"})
    workers = diagnostics.workers if diagnostics else []
    try:
        runtime = runtime_contract(evidence or {}, connector.firmware_family or "zkt")
    except ValueError:
        # A recovering writer can legitimately report UNKNOWN authority.
        # Preserve that diagnostic instead of rejecting the heartbeat, but
        # never let an incomplete capability claim clear a worker incident.
        runtime = None
    def activity_fresh(row) -> bool:
        return runtime is not None and worker_snapshot_fresh(row.model_dump(), payload.uptime_seconds, runtime)

    if recovery_role:
        failing_workers = []
    elif runtime is None:
        # Without a valid contract a stale tick proves nothing; explicit
        # failure states still count once the device is past its startup.
        failing_workers = [] if starting else [
            (row.model_dump(mode="json"), row.state) for row in workers
            if row.state in {"STOPPED", "FAULT", "WAITING_RESOURCE"}]
    else:
        failing_workers = [
            (row.model_dump(mode="json"),
             row.state if row.state in {"STOPPED", "FAULT", "WAITING_RESOURCE"} else f"{row.state} with a stale tick")
            for row in workers
            if row.state in {"STOPPED", "FAULT", "WAITING_RESOURCE"}
            or (row.last_activity_uptime_ms is not None and not activity_fresh(row))]
    workers_failed = bool(failing_workers)
    workers_verified = (
        not recovery_role and runtime is not None and {row.name for row in workers} >= runtime.workers
        and {row.name for row in workers} <= runtime.workers | runtime.auxiliary_workers
        and len({row.name for row in workers}) == len(workers)
        and all(row.state in {"RUNNING", "WAITING_NETWORK"} and activity_fresh(row) for row in workers)
    )
    if (runtime is None and (evidence or {}).get("runtime_profile") == "ZKT_JOURNAL_V1"
            and payload.uptime_seconds is not None
            and payload.uptime_seconds >= settings.journal_startup_grace_seconds):
        upsert_alert(session, connector, code="DELIVERY_AUTHORITY_UNKNOWN", severity="WARNING",
                     message=(f"Journal delivery authority is still {evidence.get('delivery_authority') or 'unknown'} "
                              f"{plain_duration(payload.uptime_seconds // 60)} after boot; worker faults cannot clear until it is ADD."),
                     details={"boot_id": connector.boot_id, "firmware_version": connector.firmware_version,
                              "delivery_authority": evidence.get("delivery_authority")})
    elif runtime is not None:
        resolve_alert(session, connector, code="DELIVERY_AUTHORITY_UNKNOWN",
                      resolution={"kind": "CONDITION_CLEARED"}, touch_last_seen=False)
    latch = classify_led_latch(payload.led_state, evidence, storage_verified=storage_verified,
                               workers_verified=workers_verified, firmware_version=connector.firmware_version)
    residue_history = None
    if latch is None and rollback_slot_residue_candidate(evidence, connector.firmware_version):
        from zk_add.ota_interruption import rollback_slot_residue_record

        # Every device gate held on this boot; the latch also needs ADD's own
        # record that a later download wrote the other slot after the running
        # image's install (2.6.15, 2.7.8 or 2.8.0), and no storage I/O fault on
        # the ESP's earlier boots.
        residue_record = rollback_slot_residue_record(session, connector)
        if residue_record:
            # Earlier boots cannot change, so one check per boot suffices. 2.7.8
            # and 2.8.0 report durability UNKNOWN, so their LED row keeps it.
            kept = [(row.details or {}).get("residue_history") for row in (
                open_alert_row(session, connector, "ESP_DURABILITY_FAULT"),
                open_alert_row(session, connector, "ESP_LOCAL_FAILURE")) if row is not None]
            residue_history = next((item for item in kept if isinstance(item, dict)
                                    and item.get("boot_id") == connector.boot_id), None
                                   ) or rollback_slot_residue_history(session, connector, now=now)
        latch = rollback_slot_residue_latch(residue_record, residue_history,
                                            firmware_version=connector.firmware_version)
    for code, failed, verified, message in (
        ("ESP_DURABILITY_FAULT", storage_failed, storage_verified,
         "Attendance preservation needs recovery; connectivity alone does not confirm durable storage."),
        ("ESP_DELIVERY_WORKER_FAULT", workers_failed, workers_verified,
         "An attendance delivery worker is stopped or waiting for resources."),
    ):
        existing = open_alert_row(session, connector, code)
        if failed:
            record = diagnostics_evidence(code, evidence or {}, payload.uptime_seconds, failing_workers)
            message = (f"Attendance preservation needs recovery: {record['summary']}."
                       if code == "ESP_DURABILITY_FAULT" else
                       f"Attendance delivery worker fault: {record['summary']}.")[:1000]
            if code == "ESP_DURABILITY_FAULT" and (latch or {}).get("kind") == ROLLBACK_SLOT_RESIDUE:
                message = f"Persistence unverified - OTA rollback slot residue: {record['summary']}."[:1000]
            previous = (existing.details or {}) if existing is not None else {}
            same_boot = previous.get("boot_id") == connector.boot_id and previous.get("boot_first_seen_at")
            upsert_alert(session, connector, code=code, severity="HIGH", message=message, details={
                "diagnostics_schema_version": diagnostics.schema_version,
                "boot_id": connector.boot_id, "firmware_version": connector.firmware_version,
                "binding": "OBSERVED",
                "boot_first_seen_at": previous["boot_first_seen_at"] if same_boot else now.isoformat(),
                "evidence": record,
                **({"latch": latch} if latch and code == "ESP_DURABILITY_FAULT" else {}),
                **({"residue_history": residue_history}
                   if residue_history and code == "ESP_DURABILITY_FAULT" else {}),
            })
        elif verified:
            resolution = {"kind": "VERIFIED"}
            if code == "ESP_DURABILITY_FAULT" and storage is not None and storage.recoveries:
                # ZKT 2.7.1 recovers a fault only after a fresh audit of every
                # queue and a passing probe; keep which fault that was.
                resolution["recovered"] = {
                    "recoveries": storage.recoveries, "error_code": storage.recovered_error_code,
                    "error_operation": storage.recovered_error_operation,
                    "error_file": storage.recovered_error_file, "uptime_ms": storage.recovered_uptime_ms}
            resolve_alert(session, connector, code=code, resolution=resolution)
            resolved_codes = {code}
            if code == "ESP_DURABILITY_FAULT":
                resolve_alert(session, connector, code="ESP_PRESERVATION_UNVERIFIED",
                              resolution={"kind": "VERIFIED"}, touch_last_seen=False)
                resolved_codes.add("ESP_PRESERVATION_UNVERIFIED")
            if connector.last_error_code in resolved_codes:
                connector.last_error_code = None
                connector.last_error_message = None
        else:
            details = (existing.details or {}) if existing is not None else {}
            if (settings.device_health_derived_enabled and code == "ESP_DELIVERY_WORKER_FAULT"
                    and existing is not None and details.get("binding") in {"OBSERVED", "INFERRED_CURRENT"}
                    and details.get("boot_id") != connector.boot_id):
                # Workers restart with every boot. The new boot's own evidence was
                # evaluated first and did not fail, so the old boot's fault ended.
                close_alert_row(existing, touch_last_seen=False, now=now, resolution={
                    "kind": "BOOT_ENDED", "previous_boot_id": details.get("boot_id"),
                    "current_boot_id": connector.boot_id, "current_firmware": connector.firmware_version})
            else:
                bind_unbound_row(session, existing, connector, uptime_seconds=payload.uptime_seconds, now=now)
        if settings.device_health_derived_enabled:
            continue  # the derived health owns lifecycle and the device error
        unresolved = None if verified and not failed else session.scalar(select(DeviceAlert.id).where(
            DeviceAlert.connector_id == connector.id, DeviceAlert.code == code,
            DeviceAlert.state == "OPEN",
        ))
        if failed or unresolved:
            if connector.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL":
                connector.lifecycle_state = "DEGRADED"
            connector.last_error_code = code
            connector.last_error_message = message
    led_row = open_alert_row(session, connector, "ESP_LOCAL_FAILURE") if evidence is not None else None
    # The raised durability row keeps the residue history; without one the LED row does.
    led_history = residue_history if residue_history and not storage_failed else None
    if led_row is not None and (latch or led_history or "latch" in (led_row.details or {})):
        details = {key: value for key, value in (led_row.details or {}).items() if key != "latch"}
        led_row.details = {**details, **({"latch": latch} if latch else {}),
                           **({"residue_history": led_history} if led_history else {})}


def resolve_on_evidence(session: Session, connector: Connector, *, code: str,
                        kind: str = "CONDITION_CLEARED", **resolution) -> int:
    """Close an alert that fresh evidence disproved.

    last_seen_at stays put so the old alert never lands in a later HIL
    evidence window, and a stale legacy device error for the code is cleared.
    """
    resolved = resolve_alert(session, connector, code=code, resolution={"kind": kind, **resolution},
                             touch_last_seen=False)
    if connector.last_error_code == code:
        connector.last_error_code = None
        connector.last_error_message = None
    return resolved


OTA_DEVICE_ALERT_CODES = ("OTA_DEVICE_ROLLED_BACK", "OTA_DEVICE_REPORTED_FAILURE")


def resolve_superseded_ota_alerts(session: Session, connector: Connector) -> int:
    """A later successful deployment supersedes earlier device-reported OTA failures.

    This runs on the heartbeat, which already holds the connector lock. The
    device progress endpoint locks the deployment before the connector, so
    resolving there would invert the lock order.
    """
    rows = session.scalars(select(DeviceAlert).where(
        DeviceAlert.connector_id == connector.id, DeviceAlert.code.in_(OTA_DEVICE_ALERT_CODES),
        DeviceAlert.state == "OPEN")).all()
    if not rows:
        return 0
    from zk_add.ota import FirmwareDeployment

    deployment = session.scalar(
        select(FirmwareDeployment).where(
            FirmwareDeployment.connector_id == connector.id, FirmwareDeployment.status == "SUCCEEDED",
            FirmwareDeployment.completed_at.is_not(None))
        .order_by(FirmwareDeployment.completed_at.desc()).limit(1))
    if deployment is None:
        return 0
    completed = ensure_utc(deployment.completed_at)
    superseded = [row for row in rows if completed > ensure_utc(row.first_seen_at)]
    for row in superseded:
        close_alert_row(row, resolution={"kind": "DEPLOYMENT_SUCCEEDED", "deployment_id": deployment.deployment_id,
                                         "target_version": deployment.target_version}, touch_last_seen=False)
    if superseded and len(superseded) == len(rows) and (connector.last_error_code or "").startswith("OTA_"):
        connector.last_error_code = None
        connector.last_error_message = None
    return len(superseded)


def observe_restart_loop(session: Session, connector: Connector, *, uptime_seconds: int | None,
                         now: datetime) -> None:
    """Raise ESP_RESTART_LOOP for repeated boots; an ESP that stays up clears it."""
    if uptime_seconds is None:
        return
    window = settings.restart_loop_window_seconds
    if uptime_seconds >= window:
        resolve_on_evidence(session, connector, code="ESP_RESTART_LOOP")
        return
    if uptime_seconds >= 180:
        return
    rows = session.execute(
        select(DeviceTelemetry.boot_id, DeviceTelemetry.created_at)
        .where(DeviceTelemetry.connector_id == connector.id)
        .order_by(DeviceTelemetry.id.desc()).limit(240)
    ).all()
    start = now - timedelta(seconds=window)
    boots = []
    for boot, created_at in reversed(rows):
        if boot and boot not in boots and ensure_utc(created_at) >= start:
            boots.append(boot)
    if connector.boot_id and connector.boot_id not in boots:
        boots.append(connector.boot_id)
    if len(boots) >= settings.restart_loop_boots:
        upsert_alert(
            session, connector, code="ESP_RESTART_LOOP", severity="HIGH",
            message=f"The ESP booted {len(boots)} times in {window // 60} minutes.",
            details={"boots": boots[-20:], "window_seconds": window, "boot_id": connector.boot_id,
                     "firmware_version": connector.firmware_version},
        )


def evaluate_terminal_link_down(session: Session, connector: Connector, *, now: datetime,
                                transition_reason: str | None = None) -> None:
    """Notify once a ZKT terminal has been unreachable for a long time."""
    if (connector.firmware_family or "zkt") != "zkt" or connector.zkt_device is None:
        return
    link = terminal_link(connector, now)
    since = link["since"]
    if link["state"] == "DISCONNECTED" and since is not None and (
            now - since).total_seconds() >= settings.terminal_link_down_alert_seconds:
        upsert_alert(
            session, connector, code="TERMINAL_LINK_DOWN", severity="WARNING",
            message=f"The ZKT terminal has been unreachable since {since.isoformat()} ({link['raw_state']}).",
            details={"raw_state": link["raw_state"], "since": since.isoformat(),
                     "transition_reason": (transition_reason or "")[:160] or None},
        )
    elif link["state"] in {"CONNECTED", "STABILIZING"}:
        resolve_on_evidence(session, connector, code="TERMINAL_LINK_DOWN")


def update_heartbeat(
    session: Session,
    *,
    connector: Connector,
    boot_id: str,
    sequence: int,
    payload: HeartbeatPayload,
    device_sent_at: datetime | None = None,
) -> dict:
    if (connector.firmware_family or "zkt") != payload.firmware_family:
        raise ValueError("FIRMWARE_FAMILY_MISMATCH")
    now = utc_now()
    connector.connected = True
    connector.lifecycle_state = "ONLINE"
    connector.boot_id = boot_id
    connector.last_sequence = max(connector.last_sequence, sequence)
    connector.last_seen_at = now
    connector.updated_at = now
    connector.firmware_version = payload.firmware_version or connector.firmware_version
    connector.config_version = payload.config_version
    connector.comm_key_capable = payload.comm_key_management
    connector.comm_key_revision = payload.comm_key_revision
    connector.current_activity = payload.current_activity
    # A valid heartbeat is the authoritative recovery signal for the ESP
    # transport.  The maintenance loop opens this alert when heartbeats go
    # stale, so resolve it immediately when the connector reports again.
    resolve_alert(session, connector, code="ESP_OFFLINE")
    resolve_alert(session, connector, code="BACKUP_OFFLINE")
    zkt = connector.zkt_device
    if zkt is not None:
        # The accepted-heartbeat marker: a connector that stays connected but
        # stops heartbeating is told apart from one that is merely quiet.
        zkt.last_seen_at = now
    zkt_payload = (payload.terminal.model_dump(exclude_none=True)
                   if payload.firmware_family == "hikvision" and payload.terminal else payload.zkt)
    if zkt and payload.terminal:
        zkt.capability_profile = {**(zkt.capability_profile or {}),
                                  "source_protocol": "hikvision-isapi-v1",
                                  "hikvision_health": zkt_payload}
    # When the connector's state lock is busy it sends a zeroed terminal
    # snapshot; it says nothing about the terminal, so it must not move it.
    lock_busy = payload.firmware_family == "zkt" and payload.current_activity == "STATE_LOCK_BUSY"
    if zkt and not lock_busy:
        previous_terminal_serial = zkt.serial
        previous_attendance_count = zkt.attendance_count
        reported_state = str(
            zkt_payload.get("connection_state")
            or ("ONLINE" if zkt_payload.get("online", False) else "OFFLINE")
        ).upper()
        previous_state = zkt.connection_state
        # SESSION_REFRESH is a short, deliberate socket rotation used between
        # bounded truth reads. It remains command-gated by the connector while
        # the socket is closed, but must not be classified as a network flap.
        zkt.online = reported_state in {"ONLINE", "RECOVERING"}
        zkt.connection_state = reported_state
        zkt.consecutive_failures = int(
            zkt_payload.get("consecutive_failures", zkt.consecutive_failures)
        )
        zkt.consecutive_successes = int(
            zkt_payload.get("consecutive_successes", zkt.consecutive_successes)
        )
        zkt.flap_count_15m = int(zkt_payload.get("flap_count_15m", zkt.flap_count_15m))
        zkt.probe_latency_ms = zkt_payload.get("probe_latency_ms", zkt.probe_latency_ms)
        observed_record_size = zkt_payload.get("user_record_size")
        if observed_record_size:
            zkt.capability_profile = {
                **(zkt.capability_profile or {}),
                "observed_user_record_bytes": int(observed_record_size),
                "read_users": True,
                "read_attendance": True,
            }
        if "comm_key_write_v1" in zkt_payload:
            zkt.capability_profile = {
                **(zkt.capability_profile or {}),
                "comm_key_write_v1": zkt_payload.get("comm_key_write_v1") is True,
            }
        zkt.serial = zkt_payload.get("serial") or zkt.serial
        zkt.ip_address = zkt_payload.get("ip_address") or zkt.ip_address
        zkt.model = zkt_payload.get("model") or zkt.model
        zkt.platform = zkt_payload.get("platform") or zkt.platform
        zkt.firmware_version = zkt_payload.get("firmware_version") or zkt.firmware_version
        zkt.user_count = zkt_payload.get("user_count", zkt.user_count)
        zkt.attendance_count = zkt_payload.get("attendance_count", zkt.attendance_count)
        capabilities = zkt_payload.get("reconciliation_capabilities")
        if isinstance(capabilities, dict):
            try:
                max_chunk_records = int(capabilities.get("max_chunk_records") or 1)
            except (TypeError, ValueError):
                max_chunk_records = 1
            try:
                source_coverage_cursor = int(
                    capabilities.get("source_coverage_cursor") or 0
                )
            except (TypeError, ValueError):
                source_coverage_cursor = 0
            try:
                max_credit_records = int(
                    capabilities.get("max_credit_records") or 100
                )
            except (TypeError, ValueError):
                max_credit_records = 100
            zkt.capability_profile = {
                **(zkt.capability_profile or {}),
                "history_stream_v1": bool(capabilities.get("history_stream_v1")),
                "history_stream_v2": bool(capabilities.get("history_stream_v2")),
                "partial_final_chunk_v1": bool(
                    capabilities.get("partial_final_chunk_v1")
                ),
                "source_divergence_probe_v1": bool(
                    capabilities.get("source_divergence_probe_v1")
                ),
                "source_tail_v1": bool(capabilities.get("source_tail_v1")),
                "history_range_resume_verified": bool(
                    capabilities.get("history_range_resume_verified")
                ),
                "history_chunk_max_records": max(
                    1, min(100, max_chunk_records)
                ),
                "history_credit_max_records": max(
                    100,
                    min(2000, max_credit_records),
                ),
                "source_coverage_certified": bool(
                    capabilities.get("source_coverage_certified")
                ),
                "source_coverage_cursor": max(
                    0, source_coverage_cursor
                ),
            }
        from zk_add.reconciliation import invalidate_coverage_for_terminal_change

        invalidate_coverage_for_terminal_change(
            session,
            zkt=zkt,
            previous_serial=previous_terminal_serial,
            previous_attendance_count=previous_attendance_count,
        )
        zkt.device_time_drift_seconds = zkt_payload.get(
            "drift_seconds", zkt.device_time_drift_seconds
        )
        zkt.updated_at = now
        seen_before = zkt.last_online_at is not None
        if reported_state in {"ONLINE", "RECOVERING", "SESSION_REFRESH"}:
            zkt.last_online_at = now
            zkt.offline_since = None
        elif zkt.offline_since is None:
            zkt.offline_since = now
        from zk_add.terminal_change import note_terminal

        note_terminal(
            session, connector=connector, zkt=zkt, reported=zkt_payload.get("serial"),
            seen_before=seen_before, now=now,
        )
        # Null explicitly clears current-state timestamps. Omitted fields are
        # left alone so older firmware cannot erase newer backend state.
        for field_name in ("backoff_until", "stability_since", "next_restart_at"):
            if field_name in zkt_payload:
                value = zkt_payload[field_name]
                setattr(zkt, field_name, parse_datetime(value) if value else None)
        # A rebooted connector initially reports no completed reconcile. Keep
        # the last known successful one until a newer success is reported.
        last_reconcile = zkt_payload.get("last_reconcile_at")
        if last_reconcile:
            zkt.last_reconcile_at = parse_datetime(last_reconcile)
        if previous_state != reported_state:
            zkt.last_transition_at = now
            session.add(
                DeviceConnectionEvent(
                    connector_id=connector.id,
                    zkt_device_id=zkt.id,
                    from_state=previous_state,
                    to_state=reported_state,
                    reason=(zkt_payload.get("transition_reason") or "connector heartbeat")[:160],
                    consecutive_failures=zkt.consecutive_failures,
                    consecutive_successes=zkt.consecutive_successes,
                    flap_count_15m=zkt.flap_count_15m,
                )
            )
        if reported_state == "FLAPPING":
            connector.lifecycle_state = "FLAPPING"
            connector.last_error_code = "ZKT_CONNECTION_FLAPPING"
            connector.last_error_message = (
                "ZKT connectivity is unstable; connector is in protective backoff."
            )
            upsert_alert(
                session,
                connector,
                code="ZKT_CONNECTION_FLAPPING",
                severity="WARNING",
                message=connector.last_error_message,
                details={
                    "flaps_15m": zkt.flap_count_15m,
                    "backoff_until": zkt_payload.get("backoff_until"),
                },
            )
        elif reported_state in {"OFFLINE", "RETRY_WAIT", "DISCOVERING"}:
            connector.lifecycle_state = "DEGRADED"
        elif reported_state in {"ONLINE", "RECOVERING"}:
            connector.lifecycle_state = "ONLINE" if reported_state == "ONLINE" else "DEGRADED"
            if zkt.consecutive_successes >= 3:
                resolve_alert(session, connector, code="ZKT_CONNECTION_FLAPPING")
        elif reported_state == "SESSION_REFRESH":
            connector.lifecycle_state = "ONLINE"
        if payload.firmware_family == "hikvision":
            # Transport heartbeats prove ESP connectivity, not terminal capture.
            reasons = {
                1: ("CONFIGURATION", "Hikvision terminal configuration is incomplete or invalid."),
                2: ("NETWORK", "ESP is connected to ADD, but the Hikvision terminal is unreachable or its request timed out."),
                3: ("AUTH", "Hikvision terminal rejected authentication; check its configured credentials."),
                4: ("HTTP_STATUS", "Hikvision terminal returned an unsuccessful HTTP response."),
                5: ("OVERSIZED", "Hikvision terminal response exceeds the supported size."),
                6: ("SOURCE_CHANGED", "Hikvision identity or saved history anchor changed; source review is required."),
                7: ("INVALID_RESPONSE", "Hikvision terminal returned an invalid or inconsistent response."),
                8: ("STORAGE", "Hikvision records could not be committed to local storage."),
            }
            error = int(zkt_payload.get("poll_error") or 0)
            healthy = reported_state == "ONLINE" and error == 0
            if not healthy:
                suffix, message = reasons.get(error, ("WAITING", "ESP is connected; waiting for the first successful Hikvision terminal check."))
                from zk_add.device_health import hikvision_live_capture_ready
                if (reported_state == "ONLINE" and error == 6 and zkt_payload.get("poll_stage") == "events"
                        and hikvision_live_capture_ready(zkt_payload, now)):
                    message = "Live Hikvision capture is connected; retained-history verification requires review."
                code = "HIK_" + suffix
                connector.lifecycle_state = "DEGRADED"
                connector.last_error_code, connector.last_error_message = code, message
                upsert_alert(session, connector, code="HIK_CAPTURE_UNHEALTHY", severity="WARNING",
                             message=message, details={"reason": code, "poll_error": error,
                             "terminal_address": zkt.ip_address})
            else:
                resolve_alert(session, connector, code="HIK_CAPTURE_UNHEALTHY")
                if (connector.last_error_code or "").startswith("HIK_"):
                    connector.last_error_code = None
                    connector.last_error_message = None
            audit = payload.terminal.light_reconcile if payload.terminal else None
            if audit and audit.state == "BLOCKED":
                message = "Automatic Hikvision history audit is blocked; inspect its source or storage error in live logs."
                upsert_alert(session, connector, code="HIK_LIGHT_RECONCILE_BLOCKED", severity="WARNING",
                             message=message, details=audit.model_dump())
                connector.lifecycle_state = "DEGRADED"
                if healthy:
                    connector.last_error_code = "HIK_LIGHT_RECONCILE_BLOCKED"
                    connector.last_error_message = message
            elif audit and audit.state in {"SCANNING", "COMPLETE"}:
                resolve_alert(session, connector, code="HIK_LIGHT_RECONCILE_BLOCKED")
            clock = payload.terminal.clock_sample if payload.terminal else None
            # The sample's sampled_epoch is the ESP's own clock. The envelope's
            # sent_at uses that clock too, so ADD's time measures the ESP's
            # error. When the ESP is off by more than two minutes, re-base the
            # sample on ADD time. Before this, ADD discarded every sample from
            # an ESP 77 minutes slow as stale, while the firmware's own clock
            # log read the correct terminal as 77 minutes fast (LF-ZONE-BLD1-01).
            from zk_add.hikvision_clock import ESP_OFFSET_WINDOW, esp_clock_offset_seconds, stable_esp_offset
            measured = esp_clock_offset_seconds(now, device_sent_at)
            offsets = list(((zkt.capability_profile or {}).get("esp_clock_offsets") or [])[-(ESP_OFFSET_WINDOW - 1):])
            if measured is not None:
                offsets.append(measured)
                zkt.capability_profile = {**(zkt.capability_profile or {}), "esp_clock_offsets": offsets}
            # A single late heartbeat neither raises the alert nor shifts the sample.
            esp_offset = stable_esp_offset(offsets) if measured is not None else None
            zkt_payload["esp_clock_offset_seconds"] = esp_offset
            sampled_epoch = (clock.sampled_epoch + (esp_offset if esp_offset is not None and abs(esp_offset) > 120
                                                    else 0)) if clock else None
            if esp_offset is not None and abs(esp_offset) > 120:
                upsert_alert(
                    session, connector, code="ESP_CLOCK_SKEW", severity="WARNING",
                    message=("The ESP clock differs from ADD time by more than two minutes; terminal clock "
                             "checks are corrected for it. Do not change the terminal clock for this."),
                    details={"esp_offset_seconds": esp_offset},
                )
            elif esp_offset is not None:
                resolve_alert(session, connector, code="ESP_CLOCK_SKEW")
            # A missing/stale sample must not leave the previous clock looking live.
            # Freshness is judged on ADD's processing time, so a heartbeat that
            # waited behind a burst fails it rather than shifting the sample.
            if clock and 0 <= now.timestamp() - sampled_epoch <= 180:
                zkt_payload["device_time"] = datetime.fromtimestamp(clock.device_epoch, timezone.utc).isoformat()
                zkt_payload["device_time_sampled_at"] = datetime.fromtimestamp(sampled_epoch, timezone.utc).isoformat()
            else:
                zkt.sampled_device_time = None
                zkt.device_time_sampled_at = None
                zkt.device_time_drift_seconds = None
        sample = zkt_payload.get("device_time")
        sampled_at = zkt_payload.get("device_time_sampled_at")
        if sample:
            zkt.sampled_device_time = parse_datetime(sample)
        if sampled_at:
            zkt.device_time_sampled_at = parse_datetime(sampled_at)
        clock_alert = "HIK_CLOCK_DRIFT" if payload.firmware_family == "hikvision" else "ZKT_CLOCK_DRIFT"
        if zkt.sampled_device_time and zkt.device_time_sampled_at:
            zkt.device_time_drift_seconds = (
                zkt.sampled_device_time - zkt.device_time_sampled_at
            ).total_seconds()
            if abs(zkt.device_time_drift_seconds) > 120:
                upsert_alert(
                    session,
                    connector,
                    code=clock_alert,
                    severity="WARNING",
                    message="Terminal clock differs from trusted connector time by more than two minutes.",
                    details={"drift_seconds": zkt.device_time_drift_seconds},
                )
            else:
                resolve_alert(session, connector, code=clock_alert)
        if zkt.expected_serial and zkt.serial and zkt.expected_serial != zkt.serial:
            connector.lifecycle_state = "DEGRADED"
            connector.last_error_code = "ZKT_SERIAL_MISMATCH"
            connector.last_error_message = (
                "Authenticated ZKT serial does not match the assigned device."
            )
            zkt.online = False
            upsert_alert(
                session,
                connector,
                code="ZKT_SERIAL_MISMATCH",
                severity="CRITICAL",
                message=connector.last_error_message,
            )
        elif zkt_payload.get("serial") and (
            not zkt.expected_serial or zkt_payload.get("serial") == zkt.expected_serial
        ):
            resolve_on_evidence(session, connector, code="ZKT_SERIAL_MISMATCH")
        # A -DUP board that is not linked yet (boards set up before this
        # release, or one whose main device was set up after it). Existing
        # links are never changed here.
        from zk_add.redundancy import dup_base, link_by_name

        if dup_base(connector) is not None:
            link_by_name(session, connector)
        if connector.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL":
            auto_certify_zkt(session, connector, zkt)
        history = zkt_payload.get("history_backfill")
        if isinstance(history, dict):
            history_state = str(history.get("state") or "NOT_STARTED").upper()
            allowed_history_states = {
                "NOT_STARTED",
                "RUNNING",
                "RETRYING",
                "BLOCKED",
                "COMPLETE",
            }
            if history_state not in allowed_history_states:
                history_state = "NOT_STARTED"
            try:
                history_failed_windows = max(
                    0, int(history.get("failed_windows") or 0)
                )
            except (TypeError, ValueError):
                history_failed_windows = 0
            zkt.capability_profile = {
                **(zkt.capability_profile or {}),
                "history_backfill_state": history_state,
                "history_coverage_start_month": str(
                    history.get("coverage_start_month") or ""
                )[:7],
                "history_cursor_month": str(history.get("cursor_month") or "")[:7],
                "history_last_sweep_at": str(history.get("last_sweep_at") or "")[:40],
                "history_failed_windows": history_failed_windows,
            }
            if history_state == "BLOCKED":
                upsert_alert(
                    session,
                    connector,
                    code="HISTORY_BACKFILL_BLOCKED",
                    severity="HIGH",
                    message=(
                        "Historical attendance truth contains unresolved identity windows; "
                        "Oracle replacement stayed fail-closed."
                    ),
                    details={
                        "coverage_start_month": history.get("coverage_start_month"),
                        "failed_windows": history_failed_windows,
                    },
                )
            elif history_state in {"RUNNING", "RETRYING", "COMPLETE"}:
                resolve_alert(session, connector, code="HISTORY_BACKFILL_BLOCKED")
        evaluate_terminal_link_down(session, connector, now=now,
                                    transition_reason=zkt_payload.get("transition_reason"))
    reported_led_state = (payload.led_state or "").strip().upper()
    if reported_led_state in {"FATAL", "LOCAL_FAILURE"}:
        code = "ESP_FATAL" if reported_led_state == "FATAL" else "ESP_LOCAL_FAILURE"
        message = (
            "The connector reports a fatal boot/security failure and may be inert."
            if reported_led_state == "FATAL"
            else "The connector reports a recoverable local storage/resource failure."
        )
        if connector.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL":
            connector.lifecycle_state = "DEGRADED"
        connector.last_error_code = code
        connector.last_error_message = message
        existing = open_alert_row(session, connector, code)
        previous = (existing.details or {}) if existing is not None else {}
        same_boot = previous.get("boot_id") == boot_id
        first_uptime = previous.get("first_uptime_seconds") if same_boot else payload.uptime_seconds
        upsert_alert(
            session,
            connector,
            code=code,
            severity="CRITICAL" if reported_led_state == "FATAL" else "HIGH",
            message=message,
            details={
                "led_state": reported_led_state, "boot_id": boot_id,
                "firmware_version": connector.firmware_version, "first_uptime_seconds": first_uptime,
                # 2.5.2 raises this at boot only for a SPIFFS mount or UID-cache
                # allocation failure, which it never retries (e7fa651 zone_lite.c).
                "boot_time": bool(
                    code == "ESP_LOCAL_FAILURE" and first_uptime is not None
                    and first_uptime <= settings.led_boot_time_hold_uptime_seconds
                    and diagnostics_reporting(connector) == "NOT_REPORTED_BY_FIRMWARE"),
                # Diagnostics re-classify the latch below; a sample without
                # them keeps this boot's classification, like the durability row.
                **({"latch": previous["latch"]} if same_boot and previous.get("latch") else {}),
                **({"residue_history": previous["residue_history"]}
                   if same_boot and previous.get("residue_history") else {}),
            },
        )
    elif reported_led_state and reported_led_state not in {"STATE_LOCK_BUSY", "UNAVAILABLE"}:
        # Busy, unavailable and missing LED states are not evidence either way.
        resolve_alert(session, connector, code="ESP_FATAL", resolution={"kind": "CONDITION_CLEARED"})
        local = open_alert_row(session, connector, "ESP_LOCAL_FAILURE")
        local_details = (local.details or {}) if local is not None else {}
        held = local is not None and local_details.get("boot_time") is True and local_details.get("boot_id") == boot_id
        if held:
            # The LED's two-minute latch expired, but the boot-time failure
            # was never retried: keep it as a gating warning until reboot.
            if not local_details.get("led_clear_since"):
                local.details = {**local_details, "led_clear_since": now.isoformat()}
        else:
            resolve_alert(session, connector, code="ESP_LOCAL_FAILURE", resolution={"kind": "CONDITION_CLEARED"})
        if connector.last_error_code == "ESP_FATAL" or (
                connector.last_error_code == "ESP_LOCAL_FAILURE" and not held):
            connector.last_error_code = None
            connector.last_error_message = None
    if payload.diagnostics and payload.diagnostics.schema_version == 2:
        sample = payload.diagnostics
        if sample.boot_id != boot_id or sample.sampled_uptime_ms is None or (
            payload.uptime_seconds is None or not -5000 <=
            payload.uptime_seconds * 1000 - sample.sampled_uptime_ms <= 5000
        ):
            raise ValueError("DIAGNOSTICS_SAMPLE_MISMATCH")
    apply_firmware_diagnostics(session, connector, payload, sampled_at=device_sent_at)
    apply_ota_heartbeat_diagnostics(
        session,
        connector=connector,
        payload=payload,
    )
    resolve_superseded_ota_alerts(session, connector)
    observe_restart_loop(session, connector, uptime_seconds=payload.uptime_seconds, now=now)
    # An accepted heartbeat proves its own message path; derive with that known.
    resolve_message_rejection(session, connector, message_type="heartbeat", rederive=False)
    health = apply_device_health(session, connector, source="HEARTBEAT", now=now,
                                 uptime_seconds=payload.uptime_seconds)
    telemetry_payload = redact_context(payload.model_dump(mode="json"))
    if device_sent_at is not None:
        # The authenticated WebSocket envelope supplies a bounded clock sample
        # for legacy OTA clients whose ESP clock is skewed but still advancing.
        telemetry_payload["_trusted_envelope_sent_at"] = ensure_utc(device_sent_at).isoformat()
    telemetry_payload["_add_health"] = health_telemetry(health, connector)
    telemetry = DeviceTelemetry(
        connector_id=connector.id,
        boot_id=boot_id,
        sequence=sequence,
        created_at=now,
        rssi=payload.rssi,
        free_heap=payload.free_heap,
        uptime_seconds=payload.uptime_seconds,
        outbox_depth=payload.outbox_depth,
        current_activity=payload.current_activity,
        led_state=payload.led_state,
        payload=telemetry_payload,
    )
    session.add(telemetry)
    if payload.diagnostics and payload.diagnostics.controlled_esp_reboot_v1 is True:
        from zk_add.hil_reboot import observe_reboot_heartbeat

        observe_reboot_heartbeat(session, connector, telemetry, now=now)
    if connector.comm_key_capable:
        try:
            from zk_add.comm_keys import (
                dispatch_pending_comm_key_operation,
                reconcile_comm_key_heartbeat,
            )

            dispatch_pending_comm_key_operation(session, connector=connector)
            reconcile_comm_key_heartbeat(session, connector=connector)
        except (RuntimeError, ValueError):
            # Another mutually exclusive command may still be draining. The
            # pending operation remains durable and is retried on the next heartbeat;
            # an unavailable wrapping key never triggers an unsealed fallback.
            pass
    # Published to browsers as the heartbeat event: the slim list row.
    return serialize_connector(connector, health=health, view="list")


def replace_user_snapshot(
    session: Session, *, connector: Connector, snapshot: UserSnapshotRequest
) -> int:
    if connector.firmware_family == "hikvision":
        raise ValueError("Hikvision snapshots require the vendor profile contract.")
    return _replace_user_snapshot(session, connector=connector, snapshot=snapshot)


def _replace_user_snapshot(
    session: Session, *, connector: Connector, snapshot: UserSnapshotRequest,
    terminal_serial: str | None = None,
) -> int:
    """Store a list of people. ``terminal_serial``: the machine that a Hikvision list names."""
    zkt = connector.zkt_device
    if zkt is None:
        raise ValueError("Connector has no assigned ZKT device.")

    computed_state_hash = user_snapshot_state_hash(snapshot)
    if snapshot.state_hash and snapshot.state_hash != computed_state_hash:
        raise ValueError("User snapshot state hash does not match its terminal rows.")
    # First whatever refuses the list: punches must not wait for one that never gets in.
    incoming_by_uid = {}
    incoming_user_ids: set[str] = set()
    for incoming in snapshot.users:
        if incoming.uid in incoming_by_uid:
            raise ValueError(f"Duplicate UID {incoming.uid} in user snapshot.")
        if incoming.user_id in incoming_user_ids:
            raise ValueError(f"Duplicate device user ID {incoming.user_id} in user snapshot.")
        incoming_by_uid[incoming.uid] = incoming
        incoming_user_ids.add(incoming.user_id)

    existing_rows = list(
        session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.lifecycle_state == "ACTIVE",
            )
        ).all()
    )
    rows_by_uid = {row.uid: row for row in existing_rows}
    uid_claiming_user_id = {incoming.user_id: incoming.uid for incoming in snapshot.users}
    if not snapshot.complete:
        # A partial snapshot is evidence about rows that were observed, never
        # evidence that an unobserved identity disappeared.  Refuse ambiguous
        # UID/user-ID replacement until a complete table can resolve it.
        for row in existing_rows:
            claiming_uid = uid_claiming_user_id.get(row.user_id)
            if claiming_uid not in {None, row.uid} and row.uid not in incoming_by_uid:
                raise ValueError(
                    "A partial user snapshot cannot replace an unobserved identity."
                )
    from zk_add.terminal_change import (
        gone_meanwhile, list_must_wait, name_waiting_punches, note_list_terminal, opened_again,
    )

    if list_must_wait(connector=connector, zkt=zkt, state_hash=computed_state_hash):
        return len(snapshot.users)
    awaited, zkt.list_wanted_since = zkt.list_wanted_since is not None, None
    removed_from = zkt.identity_snapshot_serial or zkt.serial
    other_terminal = note_list_terminal(zkt, terminal_serial)
    stable_complete = snapshot.complete and snapshot.stable
    previous_list_at = zkt.identity_snapshot_received_at
    latest_recorded_revision = session.scalar(
        select(func.max(DeviceUserSnapshot.revision)).where(
            DeviceUserSnapshot.zkt_device_id == zkt.id
        )
    )
    next_revision = max(zkt.identity_snapshot_revision or 0, latest_recorded_revision or 0) + 1
    snapshot_record = DeviceUserSnapshot(
        zkt_device_id=zkt.id,
        snapshot_id=snapshot.snapshot_id,
        revision=next_revision,
        state_hash=computed_state_hash,
        complete=snapshot.complete,
        stable=snapshot.stable,
        reason=snapshot.reason,
        user_count=len(snapshot.users),
        started_at=ensure_utc(snapshot.started_at) if snapshot.started_at else None,
        observed_at=ensure_utc(snapshot.observed_at),
        connector_boot_id=connector.boot_id,
    )
    session.add(snapshot_record)
    session.flush()

    # A policy write changes the V1 fingerprint because V1 includes card. The
    # only continuity exception is a complete, adjacent, promptly acknowledged
    # pre-write snapshot followed by the same roster with cards cleared. When
    # ADD is offline the firmware still clears credentials, but this bridge
    # remains unavailable and ambiguous attendance stays held.
    previous_snapshot = session.scalar(
        select(DeviceUserSnapshot).where(
            DeviceUserSnapshot.zkt_device_id == zkt.id,
            DeviceUserSnapshot.revision == next_revision - 1,
        )
    )
    card_transition_user_ids: set[int] = set()
    if (
        stable_complete
        and previous_snapshot is not None
        and previous_snapshot.complete
        and previous_snapshot.stable
        and previous_snapshot.reason == "CREDENTIAL_POLICY_BEFORE"
        and snapshot.reason in {
            "CREDENTIAL_POLICY_AFTER",
            "CREDENTIAL_POLICY_BEFORE",  # recovery after an interrupted write
            "VERIFIED_TERMINAL_READ",  # recovery after a reboot
        }
        and previous_snapshot.user_count == len(snapshot.users) == len(existing_rows)
        and ensure_utc(previous_snapshot.observed_at) <= ensure_utc(snapshot.observed_at)
        and ensure_utc(snapshot.observed_at) - ensure_utc(previous_snapshot.observed_at)
        <= timedelta(minutes=10)
    ):
        transition_valid = True
        changed: set[int] = set()
        for incoming in snapshot.users:
            old = rows_by_uid.get(incoming.uid)
            if (
                old is None
                or old.id is None
                or old.snapshot_revision != previous_snapshot.revision
                or old.identity_conflict_code is not None
                or old.user_id != incoming.user_id
                or (decrypt_text(old.machine_name_encrypted) or "") != incoming.name
                or old.privilege != incoming.privilege
                or not old.present
                or old.lifecycle_state != "ACTIVE"
            ):
                transition_valid = False
                break
            if (old.card or 0) == (incoming.card or 0):
                if (
                    old.terminal_identity_fingerprint
                    != incoming.terminal_identity_fingerprint
                    or old.terminal_state_fingerprint
                    != incoming.terminal_state_fingerprint
                ):
                    transition_valid = False
                    break
            elif (
                (old.card or 0) > 0
                and incoming.card == 0
                and old.terminal_identity_fingerprint
                and incoming.terminal_identity_fingerprint
                and old.terminal_identity_fingerprint
                != incoming.terminal_identity_fingerprint
                and old.terminal_state_fingerprint
                and incoming.terminal_state_fingerprint
                and old.terminal_state_fingerprint
                != incoming.terminal_state_fingerprint
            ):
                changed.add(old.id)
            else:
                transition_valid = False
                break
        if transition_valid:
            card_transition_user_ids = changed
    for row in existing_rows:
        incoming = incoming_by_uid.get(row.uid)
        changes_user_id = incoming is not None and incoming.user_id != row.user_id
        claimed_by_other_uid = uid_claiming_user_id.get(row.user_id) not in {None, row.uid}
        if changes_user_id or claimed_by_other_uid:
            row.lifecycle_state = "STAGING"
    session.flush()
    # Adds whose result is still on its way (the board sends its list first) and
    # adds that failed. When the machine lists their number, that entry is used.
    # A second entry would make the result clash and late punches unmatchable.
    # Kept apart from rows_by_uid: the CNIC typed in such an add is not the
    # person's old CNIC and must never start a CNIC change.
    unfinished_adds = {
        row.user_id: row
        for row in session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.lifecycle_state.in_(["CREATE_FAILED", "PENDING"]),
            )
        ).all()
    }
    reopened = opened_again(
        session, zkt, [incoming for incoming in snapshot.users if incoming.uid not in rows_by_uid]
    )
    seen: set[str] = set()
    identity_changed: list[DeviceUser] = []
    # Users whose valid CNIC became a different valid CNIC (docs/cnic-change.md).
    cnic_changes: list[tuple[DeviceUser, str | None, str, str | None]] = []
    observed_at = ensure_utc(snapshot.observed_at)
    updated_at = utc_now()
    for incoming in snapshot.users:
        seen.add(incoming.uid)
        parsed = parse_machine_name(incoming.name)
        row = rows_by_uid.get(incoming.uid)
        previous_cnic_hash = row.cnic_lookup_hash if row is not None else None
        # Only for the same terminal user ID: a UID given to another ID is another person,
        # and so is every number on another terminal.
        previous_cnic = (
            (row.cnic_encrypted, row.cnic_last4)
            if row is not None and row.user_id == incoming.user_id and not other_terminal
            else None
        )
        previous_state_fingerprint = row.terminal_state_fingerprint if row is not None else None
        terminal_state_changed = bool(
            row is not None
            and (
                row.user_id != incoming.user_id
                or (decrypt_text(row.machine_name_encrypted) or "") != incoming.name
                or row.terminal_identity_fingerprint
                != incoming.terminal_identity_fingerprint
                or row.terminal_state_fingerprint != incoming.terminal_state_fingerprint
                or row.privilege != incoming.privilege
                or row.card != incoming.card
                or not row.present
                or row.lifecycle_state != "ACTIVE"
            )
        )
        if row is None:
            conflicting = session.scalar(
                select(DeviceUser).where(
                    DeviceUser.zkt_device_id == zkt.id,
                    DeviceUser.user_id == incoming.user_id,
                    DeviceUser.lifecycle_state == "ACTIVE",
                )
            )
            if conflicting is not None:
                persist_identity_tombstone(
                    session, zkt=zkt, user=conflicting, removed_from=removed_from
                )
                conflicting.present = False
                conflicting.lifecycle_state = "DELETED"
                conflicting.deleted_at = updated_at
                conflicting.deleted_by = "device:snapshot-replacement"
                conflicting.row_version += 1
                session.flush()
            row = unfinished_adds.get(incoming.user_id)
            if row is not None:
                row.uid = incoming.uid
                row.created_at = updated_at  # on the machine from now on, not since the old try
            elif (row := reopened.get(incoming.uid)) is not None:
                row.row_version = (row.row_version or 0) + 1
            else:
                row = DeviceUser(
                    zkt_device_id=zkt.id,
                    uid=incoming.uid,
                    user_id=incoming.user_id,
                    machine_name_encrypted=encrypt_text(incoming.name),
                    terminal_identity_fingerprint=incoming.terminal_identity_fingerprint,
                    terminal_state_fingerprint=incoming.terminal_state_fingerprint,
                    display_name=parsed.display_name,
                    row_version=1,
                    lifecycle_state="ACTIVE",
                    source="DEVICE_SNAPSHOT",
                )
                session.add(row)
            session.flush()
            rows_by_uid[incoming.uid] = row
        elif terminal_state_changed:
            row.row_version = (row.row_version or 0) + 1
        row.user_id = incoming.user_id
        row.machine_name_encrypted = encrypt_text(incoming.name)
        row.terminal_identity_fingerprint = incoming.terminal_identity_fingerprint
        row.terminal_state_fingerprint = incoming.terminal_state_fingerprint
        row.display_name = parsed.display_name
        if parsed.cnic:
            next_hash = cnic_lookup(parsed.cnic)
            # Exclude every participant from the partial unique index before
            # assigning a colliding hash. This also handles older terminals
            # that legitimately report the same CNIC on multiple user IDs.
            conflicting_rows = [
                candidate
                for candidate in rows_by_uid.values()
                if candidate is not row
                and candidate.lifecycle_state in {"ACTIVE", "STAGING"}
                and candidate.cnic_lookup_hash == next_hash
            ]
            if conflicting_rows:
                row.identity_conflict_code = IDENTITY_CONFLICT_DUPLICATE_CNIC
                for conflicting_row in conflicting_rows:
                    conflicting_row.identity_conflict_code = IDENTITY_CONFLICT_DUPLICATE_CNIC
                session.flush()
            row.cnic_encrypted = encrypt_cnic(parsed.cnic)
            row.cnic_lookup_hash = next_hash
            row.cnic_last4 = parsed.cnic[-4:]
            row.shift_worker = parsed.shift_worker
        else:
            row.cnic_encrypted = None
            row.cnic_lookup_hash = None
            row.cnic_last4 = None
            row.shift_worker = False
        if (
            previous_cnic_hash != row.cnic_lookup_hash
            or previous_state_fingerprint != incoming.terminal_state_fingerprint
        ):
            identity_changed.append(row)
        if (
            stable_complete
            and previous_cnic is not None
            and previous_cnic_hash
            and row.cnic_lookup_hash
            and previous_cnic_hash != row.cnic_lookup_hash
        ):
            cnic_changes.append((row, previous_cnic[0], previous_cnic_hash, previous_cnic[1]))
        row.privilege = incoming.privilege
        row.card = incoming.card
        row.present = True
        row.lifecycle_state = "ACTIVE"
        row.deleted_at = None
        row.deleted_by = None
        row.snapshot_id = snapshot.snapshot_id
        row.snapshot_revision = next_revision
        row.observed_at = observed_at
        row.updated_at = updated_at
    if stable_complete:
        gone = [row for row in existing_rows if row.uid not in seen]
        for row in gone + gone_meanwhile(session, zkt, snapshot.users, previous_list_at):
            persist_identity_tombstone(
                session, zkt=zkt, user=row, removed_from=removed_from
            )
            row.present = False
            row.lifecycle_state = "DELETED"
            row.deleted_at = updated_at
            row.deleted_by = "device:complete-snapshot"
            row.row_version += 1
            row.updated_at = updated_at
        zkt.user_count = len(snapshot.users)
        zkt.snapshot_complete = True
        zkt.identity_snapshot_revision = next_revision
        zkt.identity_snapshot_id = snapshot_record.id
        zkt.identity_snapshot_state_hash = computed_state_hash
        zkt.identity_snapshot_observed_at = observed_at
        zkt.identity_snapshot_received_at = updated_at
        zkt.identity_snapshot_stable = True
        # Reconstruct the start of the current uninterrupted identity state
        # from durable snapshot revisions. This safely recovers back-dated
        # missing-UID punches when several complete snapshots prove that the
        # terminal catalog did not change. A different, partial, or unstable
        # snapshot is an evidence boundary and prevents repair across it.
        continuity_boundary_revision = session.scalar(
            select(func.max(DeviceUserSnapshot.revision)).where(
                DeviceUserSnapshot.zkt_device_id == zkt.id,
                or_(
                    DeviceUserSnapshot.complete == False,  # noqa: E712
                    DeviceUserSnapshot.stable == False,  # noqa: E712
                    DeviceUserSnapshot.state_hash.is_(None),
                    DeviceUserSnapshot.state_hash != computed_state_hash,
                ),
            )
        )
        continuity_filters = [
            DeviceUserSnapshot.zkt_device_id == zkt.id,
            DeviceUserSnapshot.complete == True,  # noqa: E712
            DeviceUserSnapshot.stable == True,  # noqa: E712
            DeviceUserSnapshot.state_hash == computed_state_hash,
        ]
        if continuity_boundary_revision is not None:
            continuity_filters.append(
                DeviceUserSnapshot.revision > continuity_boundary_revision
            )
        if zkt.terminal_changed_at is not None:
            # An identical list read from the former machine proves nothing here.
            continuity_filters.append(
                DeviceUserSnapshot.received_at >= zkt.terminal_changed_at
            )
        continuity_started_at = session.scalar(
            select(func.min(DeviceUserSnapshot.observed_at)).where(*continuity_filters)
        )
        zkt.last_identity_change_at = continuity_started_at or observed_at
        if zkt.writes_disabled_reason == "USER_SNAPSHOT_TRUNCATED":
            zkt.writes_disabled_reason = None
        resolve_on_evidence(session, connector, code="USER_SNAPSHOT_TRUNCATED")
    else:
        for row in existing_rows:
            if row.uid not in seen and row.lifecycle_state == "STAGING":
                row.lifecycle_state = "ACTIVE"
        zkt.snapshot_complete = False
        zkt.identity_snapshot_stable = False
        zkt.writes_disabled_reason = "USER_SNAPSHOT_TRUNCATED"
        zkt.certification_state = "READ_ONLY"
        zkt.capability_profile = {
            **(zkt.capability_profile or {}),
            "user_write": False,
            "create_user": False,
            "delete_user": False,
            "admin_lease": False,
        }
        upsert_alert(
            session,
            connector,
            code="USER_SNAPSHOT_TRUNCATED",
            severity="CRITICAL",
            message="The connector reported a partial user snapshot; terminal writes are disabled.",
            details={"snapshot_id": snapshot.snapshot_id, "rows_received": len(snapshot.users)},
        )
    resolved_conflicts = reconcile_device_user_identity_conflicts(
        session, connector=connector, zkt=zkt
    )
    affected = {
        row.id: row
        for row in [*identity_changed, *resolved_conflicts]
        if row.id is not None
        and row.lifecycle_state == "ACTIVE"
    }
    for row in session.scalars(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.lifecycle_state == "ACTIVE",
            DeviceUser.identity_conflict_code.is_not(None),
        )
    ).all():
        if row.id is not None:
            affected[row.id] = row
    for row in affected.values():
        resolved_same_employee = bool(
            row.identity_conflict_code == IDENTITY_CONFLICT_DUPLICATE_CNIC
            and valid_resolution_for_user(session, zkt=zkt, user=row) is not None
        )
        if not row.cnic_lookup_hash or (
            row.identity_conflict_code is not None and not resolved_same_employee
        ):
            block_undelivered_attendance(
                session, zkt=zkt, user=row, snapshot=snapshot_record
            )
        elif resolved_same_employee and stable_complete:
            restore_resolved_alias_direct_approvals(
                session, zkt=zkt, user=row, snapshot=snapshot_record
            )
    from zk_add.attendance_identity_evidence import record_identity_observation
    session.flush()
    if awaited and previous_snapshot is not None:
        name_waiting_punches(
            session, zkt, [rows_by_uid[uid] for uid in seen], since=previous_snapshot.received_at
        )
    # After the flush so a user this snapshot removed or fixed is not counted.
    refresh_cnic_format_alert_safely(session, connector, zkt)
    record_identity_observation(
        session,
        connector,
        snapshot_record,
        card_transition_user_ids=card_transition_user_ids,
    )
    if stable_complete:
        # Sessions intentionally disable autoflush. The release queries must
        # see the identity interval extended by this snapshot in the same
        # transaction, including an unchanged user across another user's edit.
        session.flush()
        held_user_ids = session.scalars(select(AttendanceEvent.user_id).where(
            AttendanceEvent.zkt_device_id == zkt.id,
            AttendanceEvent.ords_status.in_(("BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT")),
        ).distinct()).all()
        if held_user_ids:
            # In zones the owner enabled, recent legacy dump punches can use
            # their authenticated batch proof, capped per snapshot and per
            # hour. Older punches and holds, and punches ADD did not observe
            # the roster around, need the owner's audited backlog release.
            # The proof check runs once per held punch either way.
            dump_release = dump_identity_auto_release(session, connector)
            for row in session.scalars(select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.user_id.in_(held_user_ids),
                DeviceUser.lifecycle_state == "ACTIVE",
            )).all():
                release_synced_cnic_attendance(
                    session, zkt=zkt, user=row, dump_release=dump_release
                )
            if dump_release is not None and (
                dump_release.released_ids or dump_release.rereleased_ids
            ):
                append_audit(
                    session,
                    actor=DUMP_AUTO_RELEASE_ACTOR,
                    action=DUMP_AUTO_RELEASE_ACTION,
                    target_type="connector",
                    target_id=connector.connector_id,
                    outcome="RELEASED",
                    after={
                        "snapshot_id": snapshot_record.snapshot_id,
                        "zone_id": connector.zone_id,
                        "proof": DUMP_RELEASE_PROOF,
                        "released": len(dump_release.released_ids),
                        "event_ids": dump_release.released_ids,
                        # Released before, then re-held by delivery because
                        # this newer snapshot arrived first. Separate cap.
                        "rereleased": len(dump_release.rereleased_ids),
                        "rereleased_event_ids": dump_release.rereleased_ids,
                        "window_hours": settings.attendance_dump_identity_auto_release_hours,
                        "batch_cap": settings.attendance_dump_identity_auto_release_batch,
                        "hourly_cap": settings.attendance_dump_identity_auto_release_hourly_cap,
                        "max_snapshot_gap_minutes": (
                            settings.attendance_dump_identity_auto_release_max_snapshot_gap_minutes
                        ),
                    },
                )
        try:
            with session.begin_nested():
                _requeue_punches_of_confirmed_terminal(
                    session, connector=connector, zkt=zkt, previous_list_at=previous_list_at
                )
        except OperationalError:
            raise  # The database is busy: the board's next list repeats this step.
        except Exception:
            import logging

            # The list itself is good and must be saved; the punches stay set aside.
            logging.getLogger(__name__).exception(
                "Set-aside punches were not checked again for connector %s", connector.id,
            )
    if cnic_changes:
        # Last, when every user row of this snapshot is settled. The operator
        # decides what happens to past attendance (docs/cnic-change.md).
        from zk_add.cnic_change import record_change

        for row, old_encrypted, old_hash, old_last4 in cnic_changes:
            record_change(
                session,
                user=row,
                old_cnic_encrypted=old_encrypted,
                old_cnic_lookup_hash=old_hash,
                old_cnic_last4=old_last4,
                source="TERMINAL",
                actor=f"connector:{connector.connector_id}",
                decision="PENDING",
            )
    if stable_complete:
        # A person whose CNIC changed in a list that recorded nothing (not
        # stable, or removed and added again) while a correction for them is
        # unfinished: that correction must not go on to the older CNIC.
        from zk_add.cnic_change import record_changes_seen_late

        record_changes_seen_late(
            session,
            connector=connector,
            actor=f"connector:{connector.connector_id}",
            skip={row.id for row, _encrypted, _hash, _last4 in cnic_changes},
        )
    zkt.updated_at = utc_now()
    return len(snapshot.users)


def reconcile_device_user_identity_conflicts(
    session: Session, *, connector: Connector, zkt: ZKTDevice
) -> list[DeviceUser]:
    """Quarantine duplicate active CNICs without deleting identity or punch data."""

    with session.no_autoflush:
        rows = list(
            session.scalars(
                select(DeviceUser).where(
                    DeviceUser.zkt_device_id == zkt.id,
                    DeviceUser.lifecycle_state == "ACTIVE",
                )
            ).all()
        )
    groups: dict[str, list[DeviceUser]] = {}
    for row in rows:
        if row.cnic_lookup_hash:
            groups.setdefault(row.cnic_lookup_hash, []).append(row)

    valid_resolutions = valid_identity_resolutions(
        session,
        zkt=zkt,
        groups=groups,
        mark_stale=True,
    )

    duplicate_rows = {
        row.id: row
        for group in groups.values()
        if len(group) > 1
        for row in group
        if row.id is not None
    }
    unresolved_groups = {
        lookup: group
        for lookup, group in groups.items()
        if len(group) > 1 and lookup not in valid_resolutions
    }
    unresolved_rows = {
        row.id: row
        for group in unresolved_groups.values()
        for row in group
        if row.id is not None
    }
    previously_conflicted = {
        row.id
        for row in rows
        if row.id is not None
        and row.identity_conflict_code == IDENTITY_CONFLICT_DUPLICATE_CNIC
    }

    # Phase one excludes every duplicate from the partial unique index. Only
    # after that flush is it safe to clear conflicts that became singletons.
    for row in duplicate_rows.values():
        row.identity_conflict_code = IDENTITY_CONFLICT_DUPLICATE_CNIC
    session.flush()
    for row in rows:
        if (
            row.id not in duplicate_rows
            and row.identity_conflict_code == IDENTITY_CONFLICT_DUPLICATE_CNIC
        ):
            row.identity_conflict_code = None
    session.flush()

    if unresolved_rows:
        upsert_alert(
            session,
            connector,
            code="DUPLICATE_USER_CNIC",
            severity="HIGH",
            message=(
                "Multiple active terminal users share a CNIC without a verified "
                "same-employee resolution."
            ),
            details={
                "affected_users": len(unresolved_rows),
                "duplicate_groups": len(unresolved_groups),
            },
        )
    else:
        resolve_alert(session, connector, code="DUPLICATE_USER_CNIC")

    return [
        row
        for row in rows
        if row.id in previously_conflicted and row.identity_conflict_code is None
    ]


def refresh_cnic_format_alert_safely(session: Session, connector: Connector, zkt: ZKTDevice) -> None:
    """A data-quality note must never fail the user snapshot that carries it."""
    from zk_add.attendance_release_safety import refresh_cnic_format_alert

    try:
        if session.get_bind().dialect.name == "postgresql":
            with session.begin_nested():
                refresh_cnic_format_alert(session, connector, zkt)
        else:
            refresh_cnic_format_alert(session, connector, zkt)
    except Exception:
        import logging

        logging.getLogger(__name__).exception(
            "CNIC format alert refresh failed for connector %s", connector.id,
        )


def persist_identity_tombstone(
    session: Session, *, zkt: ZKTDevice, user: DeviceUser, removed_from: str | None = None
) -> IdentityTombstone:
    existing = session.scalar(
        select(IdentityTombstone).where(
            IdentityTombstone.zkt_device_id == zkt.id,
            IdentityTombstone.user_id == user.user_id,
            IdentityTombstone.device_user_id == user.id,
        )
    )
    if existing is not None:
        return existing
    conflict_is_resolved = bool(
        user.identity_conflict_code
        and valid_resolution_for_user(session, zkt=zkt, user=user)
    )
    identity_is_usable = user.identity_conflict_code is None or conflict_is_resolved
    row = IdentityTombstone(
        zkt_device_id=zkt.id,
        device_user_id=user.id,
        # The machine the person was read from, not one a later heartbeat named.
        device_serial=removed_from or zkt.identity_snapshot_serial or zkt.serial,
        uid=user.uid,
        user_id=user.user_id,
        display_name_encrypted=encrypt_text(user.display_name) or "",
        cnic_encrypted=(user.cnic_encrypted if identity_is_usable else None),
        cnic_lookup_hash=(user.cnic_lookup_hash if identity_is_usable else None),
        cnic_last4=user.cnic_last4 if identity_is_usable else None,
        shift_worker=user.shift_worker,
        privilege=user.privilege,
    )
    session.add(row)
    return row


def create_historical_identity_alias(
    session: Session,
    *,
    connector: Connector,
    source_user_id: str,
    source_cnic: str,
    target_user: DeviceUser,
    reason: str,
    idempotency_key: str,
    actor: str,
) -> tuple[IdentityTombstone, int]:
    zkt = connector.zkt_device
    if zkt is None:
        raise ValueError("Connector has no assigned ZKT device.")
    source_user_id = source_user_id.strip()
    if not source_user_id or source_user_id == target_user.user_id:
        raise ValueError("Historical user ID must differ from the active target user ID.")
    if target_user.zkt_device_id != zkt.id or not target_user.present or (
        target_user.lifecycle_state != "ACTIVE"
    ):
        raise ValueError("Historical aliases require a present active user on this terminal.")
    if target_user.identity_conflict_code is not None:
        raise ValueError("Resolve the target user's identity conflict before creating an alias.")
    cnic = decrypt_cnic(target_user.cnic_encrypted)
    if not cnic or not target_user.cnic_lookup_hash:
        raise ValueError("Historical aliases require a verified target CNIC.")
    if not secrets.compare_digest(source_cnic, cnic):
        raise ValueError(
            "Historical source evidence does not match the active target CNIC."
        )
    if session.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_id == source_user_id,
            DeviceUser.present == True,  # noqa: E712
            DeviceUser.lifecycle_state == "ACTIVE",
        )
    ):
        raise ValueError("Historical user ID is currently active on the terminal.")
    existing = session.scalar(
        select(IdentityTombstone)
        .where(
            IdentityTombstone.zkt_device_id == zkt.id,
            IdentityTombstone.user_id == source_user_id,
        )
        .order_by(IdentityTombstone.id.desc())
    )
    if existing is not None:
        if existing.device_user_id != target_user.id:
            raise ValueError("Historical user ID is already bound to another identity.")
        return existing, 0

    eligible_statuses = {
        "BLOCKED_IDENTITY",
        "PENDING",
        "FAILED_RETRYABLE",
        "RETRYING",
    }
    blocked_rows = session.scalars(
        select(AttendanceEvent).where(
            AttendanceEvent.zkt_device_id == zkt.id,
            AttendanceEvent.user_id == source_user_id,
            AttendanceEvent.ords_status.in_(eligible_statuses),
            AttendanceEvent.cnic_lookup_hash == None,  # noqa: E711
        )
    ).all()
    if not blocked_rows:
        raise ValueError("No unresolved attendance exists for that historical user ID.")

    tombstone = IdentityTombstone(
        zkt_device_id=zkt.id,
        device_user_id=target_user.id,
        device_serial=zkt.serial,
        uid=target_user.uid,
        user_id=source_user_id,
        display_name_encrypted=encrypt_text(target_user.display_name) or "",
        cnic_encrypted=target_user.cnic_encrypted,
        cnic_lookup_hash=target_user.cnic_lookup_hash,
        cnic_last4=target_user.cnic_last4,
        shift_worker=target_user.shift_worker,
        privilege=target_user.privilege,
    )
    session.add(tombstone)
    session.flush()

    repaired = 0
    for row in blocked_rows:
        if row.device_user_id not in {None, target_user.id}:
            row.ords_status = "QUARANTINED_IDENTITY_REUSE"
            row.identity_resolution_status = "QUARANTINED_REUSE"
            continue
        row.device_user_id = target_user.id
        row.identity_snapshot_id = zkt.identity_snapshot_id
        row.identity_terminal_fingerprint = None
        row.identity_resolution_status = "RESOLVED_HISTORICAL_ALIAS"
        row.identity_resolved_at = utc_now()
        row.identity_repaired_at = utc_now()
        row.identity_repair_reason = "VERIFIED_HISTORICAL_ALIAS"
        row.display_name = target_user.display_name
        row.cnic_encrypted = target_user.cnic_encrypted
        row.cnic_lookup_hash = target_user.cnic_lookup_hash
        row.cnic_last4 = target_user.cnic_last4
        row.raw_punch = row.raw_punch or target_user.shift_worker
        row.ords_status = "PENDING"
        outbox = session.scalar(
            select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
        )
        if outbox is None:
            session.add(OrdsOutbox(attendance_event_id=row.id, status="PENDING"))
        else:
            outbox.status = "PENDING"
            outbox.next_attempt_at = None
            outbox.last_http_status = None
            outbox.last_error = None
        repaired += 1

    append_audit(
        session,
        actor=actor,
        action="HISTORICAL_IDENTITY_ALIAS_VERIFIED",
        target_type="zkt_user_identity_alias",
        target_id=f"{zkt.id}:{source_user_id}",
        outcome="SUCCEEDED",
        before={
            "source_user_id": source_user_id,
            "source_cnic": mask_cnic(source_cnic),
            "blocked_events": len(blocked_rows),
        },
        after={
            "target_user_key": target_user.user_key,
            "target_user_id": target_user.user_id,
            "target_cnic": mask_cnic(cnic),
            "repaired_events": repaired,
            "reason": reason,
            "idempotency_key": idempotency_key,
        },
    )
    return tombstone, repaired


def create_historical_directory_identity(
    session: Session,
    *,
    connector: Connector,
    source_user: DeviceUser,
    source_cnic: str,
    directory_employee_id: str,
    directory_service_number: str,
    directory_employee_name: str,
    directory_zone_code: str | None,
    expected_version: int,
    reason: str,
    idempotency_key: str,
    actor: str,
) -> tuple[IdentityTombstone, int]:
    """Repair a deleted terminal identity from exact authoritative HR evidence."""

    zkt = connector.zkt_device
    if zkt is None:
        raise ValueError("Connector has no assigned ZKT device.")
    if source_user.zkt_device_id != zkt.id:
        raise ValueError("Historical user does not belong to this terminal.")
    session.refresh(source_user)
    if source_user.row_version != expected_version:
        raise ValueError("Historical user changed since it was selected. Refresh and retry.")
    if source_user.present or source_user.lifecycle_state == "ACTIVE":
        raise ValueError("Directory evidence repair is only allowed for a deleted user.")
    if source_user.identity_conflict_code is not None:
        raise ValueError("Resolve the historical user's identity conflict first.")

    normalized_cnic = normalize_cnic(source_cnic)
    normalized_user_id = source_user.user_id.strip()
    normalized_service_number = directory_service_number.strip()
    if normalized_user_id.isdigit() and normalized_service_number.isdigit():
        service_number_matches = (
            (normalized_user_id.lstrip("0") or "0")
            == (normalized_service_number.lstrip("0") or "0")
        )
    else:
        service_number_matches = secrets.compare_digest(
            normalized_user_id.upper(),
            normalized_service_number.upper(),
        )
    if not service_number_matches:
        raise ValueError(
            "Terminal user ID does not exactly match the authoritative HR service number."
        )

    def normalized_name(value: str) -> str:
        return re.sub(r"[^A-Z0-9]", "", value.upper())

    terminal_name = normalized_name(source_user.display_name)
    directory_name = normalized_name(directory_employee_name)
    if (
        len(terminal_name) < 5
        or len(directory_name) < 5
        or not (
            secrets.compare_digest(terminal_name, directory_name)
            or terminal_name.startswith(directory_name)
            or directory_name.startswith(terminal_name)
        )
    ):
        raise ValueError(
            "Terminal name does not match the authoritative HR employee name."
        )

    cnic_hash = cnic_lookup(normalized_cnic)
    conflicting_claim = session.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.cnic_lookup_hash == cnic_hash,
            DeviceUser.id != source_user.id,
        )
    )
    if conflicting_claim is not None:
        raise ValueError(
            "That CNIC is already bound to another identity on this terminal."
        )

    existing = session.scalar(
        select(IdentityTombstone)
        .where(
            IdentityTombstone.zkt_device_id == zkt.id,
            IdentityTombstone.user_id == source_user.user_id,
            IdentityTombstone.device_user_id == source_user.id,
        )
        .order_by(IdentityTombstone.id.desc())
    )
    if existing is not None and existing.cnic_encrypted:
        existing_cnic = decrypt_cnic(existing.cnic_encrypted)
        if not existing_cnic or not secrets.compare_digest(existing_cnic, normalized_cnic):
            raise ValueError("Historical identity already has different verified evidence.")
        return existing, 0

    eligible_statuses = {
        "BLOCKED_IDENTITY",
        "PENDING",
        "FAILED_RETRYABLE",
        "RETRYING",
    }
    from zk_add.terminal_change import can_be_of, closed_on

    blocked_rows = [
        row for row in session.scalars(
            select(AttendanceEvent).where(
                AttendanceEvent.zkt_device_id == zkt.id,
                AttendanceEvent.user_id == source_user.user_id,
                AttendanceEvent.ords_status.in_(eligible_statuses),
                AttendanceEvent.cnic_lookup_hash == None,  # noqa: E711
            )
        ).all()
        if can_be_of(source_user, row, existing.device_serial if existing is not None else None)
    ]
    if not blocked_rows:
        raise ValueError("No unresolved attendance exists for that historical user ID.")

    encrypted_cnic = encrypt_cnic(normalized_cnic)
    encrypted_name = encrypt_text(directory_employee_name.strip()) or ""
    if existing is None:
        existing = IdentityTombstone(
            zkt_device_id=zkt.id,
            device_user_id=source_user.id,
            device_serial=closed_on(source_user) or zkt.serial,
            uid=source_user.uid,
            user_id=source_user.user_id,
            display_name_encrypted=encrypted_name,
            cnic_encrypted=encrypted_cnic,
            cnic_lookup_hash=cnic_hash,
            cnic_last4=normalized_cnic[-4:],
            shift_worker=source_user.shift_worker,
            privilege=source_user.privilege,
        )
        session.add(existing)
    else:
        existing.display_name_encrypted = encrypted_name
        existing.cnic_encrypted = encrypted_cnic
        existing.cnic_lookup_hash = cnic_hash
        existing.cnic_last4 = normalized_cnic[-4:]

    # Preserve verified evidence on both the deleted source and its tombstone
    # so future historical sweeps resolve without operator intervention.
    source_user.cnic_encrypted = encrypted_cnic
    source_user.cnic_lookup_hash = cnic_hash
    source_user.cnic_last4 = normalized_cnic[-4:]
    source_user.row_version += 1

    repaired = 0
    for row in blocked_rows:
        identity_reused = bool(
            (row.device_user_id is not None and row.device_user_id != source_user.id)
            or (
                row.device_user_id is None
                and row.uid
                and source_user.uid
                and row.uid != source_user.uid
            )
        )
        if identity_reused:
            row.ords_status = "QUARANTINED_IDENTITY_REUSE"
            row.identity_resolution_status = "QUARANTINED_REUSE"
            continue
        row.device_user_id = source_user.id
        row.identity_snapshot_id = zkt.identity_snapshot_id
        row.identity_terminal_fingerprint = source_user.terminal_identity_fingerprint
        row.identity_resolution_status = "RESOLVED_DIRECTORY_EVIDENCE"
        row.identity_resolved_at = utc_now()
        row.identity_repaired_at = utc_now()
        row.identity_repair_reason = "VERIFIED_HR_DIRECTORY_EVIDENCE"
        row.display_name = directory_employee_name.strip()
        row.cnic_encrypted = encrypted_cnic
        row.cnic_lookup_hash = cnic_hash
        row.cnic_last4 = normalized_cnic[-4:]
        row.raw_punch = row.raw_punch or source_user.shift_worker
        row.ords_status = "PENDING"
        outbox = session.scalar(
            select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
        )
        if outbox is None:
            session.add(OrdsOutbox(attendance_event_id=row.id, status="PENDING"))
        else:
            outbox.status = "PENDING"
            outbox.next_attempt_at = None
            outbox.last_http_status = None
            outbox.last_error = None
        repaired += 1

    append_audit(
        session,
        actor=actor,
        action="HISTORICAL_DIRECTORY_IDENTITY_VERIFIED",
        target_type="zkt_historical_identity",
        target_id=f"{zkt.id}:{source_user.user_id}",
        outcome="SUCCEEDED",
        before={
            "source_user_key": source_user.user_key,
            "source_user_id": source_user.user_id,
            "blocked_events": len(blocked_rows),
        },
        after={
            "directory_employee_id": directory_employee_id,
            "directory_service_number": directory_service_number,
            "directory_employee_name": directory_employee_name.strip(),
            "directory_zone_code": directory_zone_code,
            "directory_cnic": mask_cnic(normalized_cnic),
            "repaired_events": repaired,
            "reason": reason,
            "idempotency_key": idempotency_key,
        },
    )
    return existing, repaired


def _historical_identity_group_token(
    zkt: ZKTDevice,
    events: list[AttendanceEvent],
) -> str:
    """Version one exact unresolved terminal-identity cohort.

    The token includes every event and the fields that can change its identity
    disposition.  An operator can therefore never apply evidence to a cohort
    that changed after it was reviewed.
    """

    digest = hashlib.sha256()
    digest.update(str(zkt.id).encode("utf-8"))
    digest.update(b"\0")
    for event in sorted(events, key=lambda row: (row.id or 0, row.event_uid)):
        for value in (
            event.id,
            event.event_uid,
            event.user_id,
            event.uid or "",
            event.device_user_id,
            event.ords_status,
        ):
            digest.update(str(value if value is not None else "").encode("utf-8"))
            digest.update(b"\0")
    return digest.hexdigest()


def _service_number_matches(user_id: str, service_number: str) -> bool:
    normalized_user_id = user_id.strip()
    normalized_service_number = service_number.strip()
    if normalized_user_id.isdigit() and normalized_service_number.isdigit():
        return (
            normalized_user_id.lstrip("0") or "0"
        ) == (normalized_service_number.lstrip("0") or "0")
    return secrets.compare_digest(
        normalized_user_id.upper(),
        normalized_service_number.upper(),
    )


def _normalized_identity_name(value: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", value.upper())


def _identity_names_match(left: str, right: str) -> bool:
    normalized_left = _normalized_identity_name(left)
    normalized_right = _normalized_identity_name(right)
    if not normalized_left or not normalized_right:
        return False
    return bool(
        secrets.compare_digest(normalized_left, normalized_right)
        or normalized_left.startswith(normalized_right)
        or normalized_right.startswith(normalized_left)
    )


def create_historical_event_group_identity(
    session: Session,
    *,
    connector: Connector,
    group_token: str,
    source_user_id: str,
    source_uid: str,
    source_cnic: str,
    directory_employee_id: str,
    directory_service_number: str,
    directory_employee_name: str,
    directory_zone_code: str | None,
    reason: str,
    idempotency_key: str,
    actor: str,
) -> tuple[IdentityTombstone, int]:
    """Bind exact orphaned historical events to authoritative HR evidence.

    This path exists for old attendance whose terminal identity disappeared
    before ADD captured a stable user snapshot.  It never matches on a name or
    service number alone: the exact terminal user ID, non-empty terminal UID,
    complete unresolved event membership, and a versioned group token must all
    agree.  A synthetic *deleted* device-user record preserves that evidence
    without mutating the live terminal.
    """

    zkt = connector.zkt_device
    if zkt is None:
        raise ValueError("Connector has no assigned ZKT device.")
    source_user_id = source_user_id.strip()
    source_uid = source_uid.strip()
    if not source_user_id:
        raise ValueError("Orphaned historical evidence requires a terminal user ID.")
    if not re.fullmatch(r"[A-Za-z0-9._-]+", source_user_id):
        raise ValueError(
            "Historical terminal user ID contains unsupported characters."
        )
    if not _service_number_matches(source_user_id, directory_service_number):
        raise ValueError(
            "Terminal user ID does not exactly match the authoritative HR service number."
        )

    normalized_cnic = normalize_cnic(source_cnic)
    normalized_directory_name = _normalized_identity_name(directory_employee_name)
    if len(normalized_directory_name) < 5:
        raise ValueError("Authoritative HR employee name is too short to verify.")
    # The backlog card's own words for "no name known" are not a name.
    if normalized_directory_name == _normalized_identity_name("Unknown historical user"):
        raise ValueError("Enter the employee name from the HR record.")

    uid_condition = (
        AttendanceEvent.uid == source_uid
        if source_uid
        else ((AttendanceEvent.uid == None) | (AttendanceEvent.uid == ""))  # noqa: E711
    )
    events = list(
        session.scalars(
            select(AttendanceEvent)
            .where(
                AttendanceEvent.zkt_device_id == zkt.id,
                AttendanceEvent.user_id == source_user_id,
                uid_condition,
                AttendanceEvent.device_user_id == None,  # noqa: E711
                AttendanceEvent.cnic_lookup_hash == None,  # noqa: E711
                AttendanceEvent.ords_status.in_(
                    UNRESOLVED_HISTORICAL_IDENTITY_STATES
                ),
            )
            .order_by(AttendanceEvent.id.asc())
            .with_for_update()
        ).all()
    )
    if not events:
        existing = session.scalar(
            select(IdentityTombstone)
            .where(
                IdentityTombstone.zkt_device_id == zkt.id,
                IdentityTombstone.user_id == source_user_id,
                IdentityTombstone.uid == source_uid,
                IdentityTombstone.cnic_lookup_hash == cnic_lookup(normalized_cnic),
            )
            .order_by(IdentityTombstone.id.desc())
        )
        if existing is not None:
            return existing, 0
        raise ValueError("No unresolved exact historical event cohort remains.")
    if not secrets.compare_digest(
        _historical_identity_group_token(zkt, events),
        group_token,
    ):
        raise ValueError(
            "Historical event cohort changed since it was selected. Refresh and retry."
        )

    event_names = {
        normalized
        for normalized in (
            _normalized_identity_name(event.display_name or "") for event in events
        )
        if normalized
    }
    if len(event_names) > 1:
        raise ValueError(
            "Historical cohort contains multiple terminal names and remains fail-closed."
        )
    if not source_uid and not event_names:
        raise ValueError(
            "A legacy cohort without a UID also requires one stable terminal name."
        )
    if event_names:
        terminal_name = next(iter(event_names))
        if not (
            secrets.compare_digest(terminal_name, normalized_directory_name)
            or terminal_name.startswith(normalized_directory_name)
            or normalized_directory_name.startswith(terminal_name)
        ):
            raise ValueError(
                "Terminal name does not match the authoritative HR employee name."
            )

    current_identity = session.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.lifecycle_state == "ACTIVE",
            (
                (DeviceUser.user_id == source_user_id)
                | (
                    (DeviceUser.uid == source_uid)
                    if source_uid
                    else (DeviceUser.id == -1)
                )
            ),
        )
    )
    if current_identity is not None:
        raise ValueError(
            "A current terminal user claims this user ID or UID. Enrich or resolve "
            "that live identity instead of creating historical evidence."
        )

    cnic_hash = cnic_lookup(normalized_cnic)
    conflicting_claim = session.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.cnic_lookup_hash == cnic_hash,
            DeviceUser.lifecycle_state == "ACTIVE",
        )
    )
    if conflicting_claim is not None:
        raise ValueError(
            "That CNIC is already active on this terminal. Resolve the exact identity "
            "relationship before applying historical evidence."
        )

    encrypted_cnic = encrypt_cnic(normalized_cnic)
    source = DeviceUser(
        zkt_device_id=zkt.id,
        uid=source_uid,
        user_id=source_user_id,
        machine_name_encrypted=None,
        terminal_identity_fingerprint=None,
        terminal_state_fingerprint=None,
        display_name=directory_employee_name.strip(),
        cnic_encrypted=encrypted_cnic,
        cnic_lookup_hash=cnic_hash,
        cnic_last4=normalized_cnic[-4:],
        identity_conflict_code=None,
        shift_worker=any(event.raw_punch for event in events),
        privilege=0,
        card=None,
        present=False,
        lifecycle_state="DELETED",
        source="HR_DIRECTORY_EVIDENCE",
        deleted_at=max(event.device_event_time for event in events),
        deleted_by=actor,
        row_version=1,
        observed_at=min(event.device_event_time for event in events),
    )
    session.add(source)
    session.flush()

    tombstone = IdentityTombstone(
        zkt_device_id=zkt.id,
        device_user_id=source.id,
        device_serial=zkt.serial,
        uid=source_uid,
        user_id=source_user_id,
        display_name_encrypted=encrypt_text(directory_employee_name.strip()) or "",
        cnic_encrypted=encrypted_cnic,
        cnic_lookup_hash=cnic_hash,
        cnic_last4=normalized_cnic[-4:],
        shift_worker=source.shift_worker,
        privilege=source.privilege,
    )
    session.add(tombstone)
    session.flush()

    for event in events:
        event.device_user_id = source.id
        event.identity_snapshot_id = zkt.identity_snapshot_id
        event.identity_terminal_fingerprint = None
        event.identity_resolution_status = "RESOLVED_DIRECTORY_EVENT_GROUP"
        event.identity_resolved_at = utc_now()
        event.identity_repaired_at = utc_now()
        event.identity_repair_reason = "VERIFIED_HR_DIRECTORY_EVENT_GROUP"
        event.display_name = directory_employee_name.strip()
        event.cnic_encrypted = encrypted_cnic
        event.cnic_lookup_hash = cnic_hash
        event.cnic_last4 = normalized_cnic[-4:]
        event.raw_punch = event.raw_punch or source.shift_worker
        event.ords_status = "PENDING"
        outbox = session.scalar(
            select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id)
        )
        if outbox is None:
            session.add(OrdsOutbox(attendance_event_id=event.id, status="PENDING"))
        else:
            outbox.status = "PENDING"
            outbox.next_attempt_at = None
            outbox.last_http_status = None
            outbox.last_error = None

    append_audit(
        session,
        actor=actor,
        action="HISTORICAL_EVENT_GROUP_IDENTITY_VERIFIED",
        target_type="zkt_historical_event_group",
        target_id=f"{zkt.id}:{source_user_id}:{source_uid}",
        outcome="SUCCEEDED",
        before={
            "group_token": group_token,
            "source_user_id": source_user_id,
            "source_uid": source_uid,
            "blocked_events": len(events),
        },
        after={
            "directory_employee_id": directory_employee_id,
            "directory_service_number": directory_service_number,
            "directory_employee_name": directory_employee_name.strip(),
            "directory_zone_code": directory_zone_code,
            "directory_cnic": mask_cnic(normalized_cnic),
            "repaired_events": len(events),
            "reason": reason,
            "idempotency_key": idempotency_key,
        },
    )
    return tombstone, len(events)


def resolve_historical_event_group_to_current_identity(
    session: Session,
    *,
    connector: Connector,
    group_token: str,
    source_user_id: str,
    source_uid: str,
    target_user_key: str,
    expected_version: int,
    source_cnic: str,
    verified_employee_name: str,
    reason: str,
    idempotency_key: str,
    actor: str,
) -> tuple[HistoricalCurrentIdentityResolution, DeviceUser, int]:
    """Attach one exact legacy cohort to its current, independently verified user.

    This is deliberately narrower than a historical alias. The terminal user ID
    must be unchanged, a non-empty historical UID must match, the active identity
    must already own the same verified CNIC, the terminal and evidence names must
    agree, and the reviewed cohort token and active row version must still be
    current. No terminal user or attendance event is deleted.
    """

    zkt = connector.zkt_device
    if zkt is None:
        raise ValueError("Connector has no assigned ZKT device.")
    source_user_id = source_user_id.strip()
    source_uid = source_uid.strip()
    verified_employee_name = verified_employee_name.strip()
    if not re.fullmatch(r"[A-Za-z0-9._-]+", source_user_id):
        raise ValueError(
            "Historical terminal user ID contains unsupported characters."
        )
    if len(_normalized_identity_name(verified_employee_name)) < 5:
        raise ValueError("Authoritative employee name is too short to verify.")

    target_user = session.scalar(
        select(DeviceUser)
        .where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_key == target_user_key,
        )
        .with_for_update()
    )
    if target_user is None:
        raise ValueError("The selected current terminal user no longer exists.")
    if (
        not target_user.present
        or target_user.lifecycle_state != "ACTIVE"
        or target_user.user_id != source_user_id
    ):
        raise ValueError(
            "The selected target is not the active user with this exact terminal user ID."
        )
    if target_user.row_version != expected_version:
        raise ValueError(
            "Current terminal identity changed since it was selected. Refresh and retry."
        )
    if source_uid and target_user.uid != source_uid:
        raise ValueError(
            "Historical UID does not match the selected current terminal identity."
        )
    if target_user.identity_conflict_code is not None:
        raise ValueError(
            "Resolve the current terminal user's identity conflict before using it."
        )

    normalized_cnic = normalize_cnic(source_cnic)
    cnic_hash = cnic_lookup(normalized_cnic)
    current_cnic = decrypt_cnic(target_user.cnic_encrypted)
    if (
        not current_cnic
        or not target_user.cnic_lookup_hash
        or not secrets.compare_digest(current_cnic, normalized_cnic)
        or not secrets.compare_digest(target_user.cnic_lookup_hash, cnic_hash)
    ):
        raise ValueError(
            "Authoritative CNIC evidence does not match the selected current identity."
        )
    if not _identity_names_match(verified_employee_name, target_user.display_name):
        raise ValueError(
            "Authoritative employee name does not match the selected current identity."
        )
    conflicting_claim = session.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.id != target_user.id,
            DeviceUser.lifecycle_state == "ACTIVE",
            DeviceUser.cnic_lookup_hash == cnic_hash,
        )
    )
    if conflicting_claim is not None:
        raise ValueError(
            "Another active terminal user claims this CNIC. Resolve that conflict first."
        )

    def validate_existing(
        existing: HistoricalCurrentIdentityResolution,
    ) -> tuple[HistoricalCurrentIdentityResolution, DeviceUser, int]:
        if (
            existing.group_token != group_token
            or existing.device_user_id != target_user.id
            or existing.source_user_id != source_user_id
            or existing.source_uid != source_uid
            or not secrets.compare_digest(
                existing.source_cnic_lookup_hash,
                cnic_hash,
            )
        ):
            raise ValueError(
                "That resolution key or cohort is already bound to different evidence."
            )
        return existing, target_user, 0

    existing = session.scalar(
        select(HistoricalCurrentIdentityResolution).where(
            HistoricalCurrentIdentityResolution.zkt_device_id == zkt.id,
            HistoricalCurrentIdentityResolution.idempotency_key == idempotency_key,
        )
    )
    if existing is not None:
        return validate_existing(existing)
    existing = session.scalar(
        select(HistoricalCurrentIdentityResolution).where(
            HistoricalCurrentIdentityResolution.zkt_device_id == zkt.id,
            HistoricalCurrentIdentityResolution.group_token == group_token,
        )
    )
    if existing is not None:
        return validate_existing(existing)

    uid_condition = (
        AttendanceEvent.uid == source_uid
        if source_uid
        else ((AttendanceEvent.uid == None) | (AttendanceEvent.uid == ""))  # noqa: E711
    )
    events = list(
        session.scalars(
            select(AttendanceEvent)
            .where(
                AttendanceEvent.zkt_device_id == zkt.id,
                AttendanceEvent.user_id == source_user_id,
                uid_condition,
                AttendanceEvent.device_user_id == None,  # noqa: E711
                AttendanceEvent.cnic_lookup_hash == None,  # noqa: E711
                AttendanceEvent.ords_status.in_(
                    UNRESOLVED_HISTORICAL_IDENTITY_STATES
                ),
            )
            .order_by(AttendanceEvent.id.asc())
            .with_for_update()
        ).all()
    )
    if not events:
        raise ValueError("No unresolved exact historical event cohort remains.")
    if not secrets.compare_digest(
        _historical_identity_group_token(zkt, events),
        group_token,
    ):
        raise ValueError(
            "Historical event cohort changed since it was selected. Refresh and retry."
        )

    event_names = {
        (event.display_name or "").strip()
        for event in events
        if (event.display_name or "").strip()
    }
    normalized_event_names = {
        _normalized_identity_name(name) for name in event_names
    }
    if len(normalized_event_names) != 1:
        raise ValueError(
            "Current-identity resolution requires one stable historical terminal name."
        )
    terminal_name = next(iter(event_names))
    if (
        not _identity_names_match(terminal_name, verified_employee_name)
        or not _identity_names_match(terminal_name, target_user.display_name)
    ):
        raise ValueError(
            "Historical terminal name does not match the authoritative current identity."
        )

    resolution = HistoricalCurrentIdentityResolution(
        zkt_device_id=zkt.id,
        device_user_id=target_user.id,
        group_token=group_token,
        source_user_id=source_user_id,
        source_uid=source_uid,
        source_cnic_lookup_hash=cnic_hash,
        verified_employee_name=verified_employee_name,
        event_count=len(events),
        actor=actor,
        reason=reason,
        idempotency_key=idempotency_key,
    )
    try:
        with session.begin_nested():
            session.add(resolution)
            session.flush()
    except IntegrityError:
        concurrent = session.scalar(
            select(HistoricalCurrentIdentityResolution).where(
                HistoricalCurrentIdentityResolution.zkt_device_id == zkt.id,
                (
                    (
                        HistoricalCurrentIdentityResolution.idempotency_key
                        == idempotency_key
                    )
                    | (HistoricalCurrentIdentityResolution.group_token == group_token)
                ),
            )
        )
        if concurrent is None:
            raise ValueError(
                "The exact historical resolution changed concurrently. Refresh and retry."
            )
        return validate_existing(concurrent)

    repaired_at = utc_now()
    for event in events:
        event.device_user_id = target_user.id
        event.identity_snapshot_id = zkt.identity_snapshot_id
        event.identity_terminal_fingerprint = None
        event.identity_resolution_status = "RESOLVED_CURRENT_IDENTITY_EVIDENCE"
        event.identity_resolved_at = repaired_at
        event.identity_repaired_at = repaired_at
        event.identity_repair_reason = "VERIFIED_CURRENT_IDENTITY_EVENT_GROUP"
        event.display_name = target_user.display_name
        event.cnic_encrypted = target_user.cnic_encrypted
        event.cnic_lookup_hash = target_user.cnic_lookup_hash
        event.cnic_last4 = target_user.cnic_last4
        event.raw_punch = event.raw_punch or target_user.shift_worker
        event.ords_status = "PENDING"
        outbox = session.scalar(
            select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id)
        )
        if outbox is None:
            session.add(OrdsOutbox(attendance_event_id=event.id, status="PENDING"))
        else:
            outbox.status = "PENDING"
            outbox.next_attempt_at = None
            outbox.last_http_status = None
            outbox.last_error = None

    append_audit(
        session,
        actor=actor,
        action="HISTORICAL_CURRENT_IDENTITY_VERIFIED",
        target_type="zkt_historical_event_group",
        target_id=f"{zkt.id}:{source_user_id}:{source_uid}",
        outcome="SUCCEEDED",
        request_id=idempotency_key,
        before={
            "group_token": group_token,
            "source_user_id": source_user_id,
            "source_uid": source_uid,
            "blocked_events": len(events),
        },
        after={
            "resolution_id": resolution.resolution_id,
            "target_user_key": target_user.user_key,
            "target_user_id": target_user.user_id,
            "target_row_version": target_user.row_version,
            "verified_employee_name": verified_employee_name,
            "verified_cnic": mask_cnic(normalized_cnic),
            "repaired_events": len(events),
            "reason": reason,
        },
    )
    return resolution, target_user, len(events)


def build_historical_identity_report(
    session: Session,
    *,
    zkt: ZKTDevice,
) -> dict:
    """Describe unresolved history without exposing or mutating identity data.

    Rows are attributed to a deleted terminal user only when the preserved
    device-user foreign key matches, or when one unique deleted user has the
    exact same terminal user ID and a compatible UID. Ambiguous rows stay in
    the unassigned count and therefore remain fail-closed.
    """

    deleted_users = list(
        session.scalars(
            select(DeviceUser)
            .where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.present == False,  # noqa: E712
                DeviceUser.lifecycle_state == "DELETED",
            )
            .order_by(DeviceUser.id.asc())
        ).all()
    )
    active_users = list(
        session.scalars(
            select(DeviceUser)
            .where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.present == True,  # noqa: E712
                DeviceUser.lifecycle_state == "ACTIVE",
            )
            .order_by(DeviceUser.id.asc())
        ).all()
    )
    active_users_by_user_id: dict[str, list[DeviceUser]] = {}
    for active_user in active_users:
        active_users_by_user_id.setdefault(active_user.user_id, []).append(active_user)
    active_uids = {active_user.uid for active_user in active_users if active_user.uid}
    unresolved_events = list(
        session.scalars(
            select(AttendanceEvent)
            .where(
                AttendanceEvent.zkt_device_id == zkt.id,
                AttendanceEvent.cnic_lookup_hash == None,  # noqa: E711
                AttendanceEvent.ords_status.in_(
                    UNRESOLVED_HISTORICAL_IDENTITY_STATES
                ),
            )
            .order_by(AttendanceEvent.id.asc())
        ).all()
    )

    from zk_add.terminal_change import can_be_of

    users_by_id = {row.id: row for row in deleted_users if row.id is not None}
    removed_from = dict(session.execute(
        select(IdentityTombstone.device_user_id, IdentityTombstone.device_serial)
        .where(IdentityTombstone.zkt_device_id == zkt.id).order_by(IdentityTombstone.id)
    ).tuples().all())
    users_by_user_id: dict[str, list[DeviceUser]] = {}
    for row in deleted_users:
        users_by_user_id.setdefault(row.user_id, []).append(row)

    attributed: dict[int, list[AttendanceEvent]] = {}
    unassigned_events: list[AttendanceEvent] = []
    for event in unresolved_events:
        source = users_by_id.get(event.device_user_id)
        if source is None:
            candidates = [
                candidate
                for candidate in users_by_user_id.get(event.user_id, [])
                if (not event.uid or not candidate.uid or event.uid == candidate.uid)
                and can_be_of(candidate, event, removed_from.get(candidate.id))
            ]
            if len(candidates) == 1:
                source = candidates[0]
        if source is None or source.id is None:
            unassigned_events.append(event)
            continue
        attributed.setdefault(source.id, []).append(event)

    rows = []
    for source in deleted_users:
        events = attributed.get(source.id or -1, [])
        if not events:
            continue
        blocked_count = sum(
            event.ords_status == "BLOCKED_IDENTITY" for event in events
        )
        quarantined_count = sum(
            event.ords_status == "QUARANTINED_IDENTITY_REUSE"
            for event in events
        )
        event_times = [event.device_event_time for event in events]
        if quarantined_count:
            resolution_path = "IDENTITY_REUSE_REVIEW"
        elif source.cnic_lookup_hash:
            resolution_path = "VERIFIED_TOMBSTONE_REPAIR"
        elif source.identity_conflict_code:
            resolution_path = "IDENTITY_CONFLICT_REVIEW"
        else:
            resolution_path = "HR_DIRECTORY_EVIDENCE"
        rows.append(
            {
                "source_user_key": source.user_key,
                "source_kind": "DELETED_USER",
                "uid": source.uid,
                "user_id": source.user_id,
                "display_name": source.display_name,
                "row_version": source.row_version,
                "observed_at": source.observed_at,
                "deleted_at": source.deleted_at,
                "cnic_available": bool(source.cnic_lookup_hash),
                "identity_conflict_code": source.identity_conflict_code,
                "event_count": len(events),
                "blocked_count": blocked_count,
                "quarantined_count": quarantined_count,
                "first_event_at": min(event_times) if event_times else None,
                "last_event_at": max(event_times) if event_times else None,
                "resolution_path": resolution_path,
                "operator_actionable": resolution_path == "HR_DIRECTORY_EVIDENCE",
            }
        )

    rows.sort(
        key=lambda row: (
            -int(row["event_count"]),
            str(row["user_id"]),
            str(row["source_user_key"]),
        )
    )
    unassigned_groups: list[dict] = []
    grouped_unassigned: dict[tuple[str, str], list[AttendanceEvent]] = {}
    for event in unassigned_events:
        grouped_unassigned.setdefault((event.user_id, event.uid or ""), []).append(event)
    for (user_id, uid), events in grouped_unassigned.items():
        display_names: dict[str, str] = {}
        for event in events:
            display_name = (event.display_name or "").strip()
            normalized_display_name = _normalized_identity_name(display_name)
            if normalized_display_name:
                display_names.setdefault(normalized_display_name, display_name)
        linked_user_ids = {
            event.device_user_id for event in events if event.device_user_id is not None
        }
        linked_user = (
            session.get(DeviceUser, next(iter(linked_user_ids)))
            if len(linked_user_ids) == 1
            else None
        )
        active_enrichment = bool(
            linked_user
            and linked_user.present
            and linked_user.lifecycle_state == "ACTIVE"
            and linked_user.user_id == user_id
            and linked_user.cnic_lookup_hash is None
            and linked_user.identity_conflict_code is None
        )
        current_identity_candidates = [
            candidate
            for candidate in active_users_by_user_id.get(user_id, [])
            if candidate.cnic_lookup_hash
            and candidate.cnic_encrypted
            and candidate.identity_conflict_code is None
            and (not uid or candidate.uid == uid)
            and len(display_names) == 1
            and _identity_names_match(
                next(iter(display_names.values())),
                candidate.display_name,
            )
        ]
        current_identity = (
            current_identity_candidates[0]
            if not linked_user_ids and len(current_identity_candidates) == 1
            else None
        )
        exact_name = len(display_names) == 1
        service_number_shape = bool(re.fullmatch(r"[A-Za-z0-9._-]+", user_id))
        # create_historical_event_group_identity refuses a group whose user ID or
        # UID a person on the terminal has today: do not offer the HR form for it.
        claimed_today = user_id in active_users_by_user_id or bool(uid and uid in active_uids)
        exact_orphan = (
            not claimed_today
            and not linked_user_ids
            and len(display_names) <= 1
            and service_number_shape
            and (bool(uid) or exact_name)
        )
        event_times = [event.device_event_time for event in events]
        unassigned_groups.append(
            {
                "group_token": _historical_identity_group_token(zkt, events),
                "source_user_key": None,
                "source_kind": "EVENT_GROUP",
                "active_user_key": (
                    linked_user.user_key
                    if active_enrichment and linked_user
                    else (
                        current_identity.user_key
                        if current_identity is not None
                        else None
                    )
                ),
                "active_user_row_version": (
                    current_identity.row_version
                    if current_identity is not None
                    else (
                        linked_user.row_version
                        if active_enrichment and linked_user
                        else None
                    )
                ),
                "uid": uid,
                "user_id": user_id,
                "display_name": (
                    next(iter(display_names.values()))
                    if len(display_names) == 1
                    else (
                        "Unknown historical user"
                        if not display_names
                        else "Multiple terminal names"
                    )
                ),
                "row_version": None,
                "observed_at": min(event_times) if event_times else None,
                "deleted_at": max(event_times) if event_times else None,
                "cnic_available": False,
                "identity_conflict_code": None,
                "event_count": len(events),
                "blocked_count": sum(
                    event.ords_status == "BLOCKED_IDENTITY" for event in events
                ),
                "quarantined_count": sum(
                    event.ords_status == "QUARANTINED_IDENTITY_REUSE"
                    for event in events
                ),
                "first_event_at": min(event_times) if event_times else None,
                "last_event_at": max(event_times) if event_times else None,
                "resolution_path": (
                    "ACTIVE_USER_ENRICHMENT"
                    if active_enrichment
                    else (
                        "CURRENT_IDENTITY_EVIDENCE"
                        if current_identity is not None
                        else (
                            "HR_DIRECTORY_EVENT_GROUP"
                            if exact_orphan
                            else "IDENTITY_REUSE_REVIEW"
                        )
                    )
                ),
                "operator_actionable": (
                    exact_orphan
                    or active_enrichment
                    or current_identity is not None
                ),
            }
        )
    unassigned_groups.sort(
        key=lambda row: (
            -int(row["event_count"]),
            str(row["user_id"]),
            str(row["uid"]),
        )
    )

    return {
        "device_serial": zkt.serial,
        "snapshot_revision": zkt.identity_snapshot_revision,
        "totals": {
            "unresolved_events": len(unresolved_events),
            "blocked_identity": sum(
                event.ords_status == "BLOCKED_IDENTITY"
                for event in unresolved_events
            ),
            "quarantined_identity_reuse": sum(
                event.ords_status == "QUARANTINED_IDENTITY_REUSE"
                for event in unresolved_events
            ),
            "attributed_to_deleted_users": sum(
                len(events) for events in attributed.values()
            ),
            "unassigned_events": len(unassigned_events),
            "actionable_event_groups": sum(
                bool(group["operator_actionable"]) for group in unassigned_groups
            ),
            "candidate_users": len(rows),
        },
        "rows": rows,
        "unassigned_groups": unassigned_groups,
    }


def enrich_undelivered_attendance(
    session: Session,
    *,
    zkt: ZKTDevice,
    user: DeviceUser,
    snapshot: DeviceUserSnapshot | None = None,
) -> int:
    owner = session.get(Connector, zkt.connector_id)
    if owner is not None and owner.firmware_family == "hikvision":
        # Hikvision uses its preserved source record for name-CNIC identity.
        # A newer ZKT-style snapshot must not silently rewrite older punches.
        return 0
    try:
        cnic = decrypt_cnic(user.cnic_encrypted)
    except Exception:
        # A damaged protected identity must remain held without interrupting
        # the bounded historical sweep for every other event.
        return 0
    if not cnic:
        return 0
    eligible_statuses = {
        "BLOCKED_IDENTITY",
        "PENDING",
        "FAILED_RETRYABLE",
        "RETRYING",  # Compatibility with rows written before the durable outbox rename.
    }
    from zk_add.terminal_change import made_here

    rows = session.scalars(
        select(AttendanceEvent).where(
            AttendanceEvent.zkt_device_id == zkt.id,
            made_here(zkt),
            AttendanceEvent.user_id == user.user_id,
            AttendanceEvent.ords_status.in_(eligible_statuses),
            or_(
                AttendanceEvent.identity_resolution_status.is_(None),
                AttendanceEvent.identity_resolution_status != "BLOCKED_PROVENANCE",
            ),
            or_(
                AttendanceEvent.identity_resolution_status.is_(None),
                AttendanceEvent.identity_resolution_status.not_in(
                    PINNED_IDENTITY_RESOLUTION_STATUSES
                ),
            ),
        )
    ).all()
    changed = 0
    for row in rows:
        if row.ords_status not in eligible_statuses:
            continue
        from zk_add.attendance_manual_guard import requires_approval
        if requires_approval(row):
            continue
        identity_reused = bool(
            (row.device_user_id is not None and row.device_user_id != user.id)
            or (
                row.device_user_id is None
                and row.uid
                and user.uid
                and row.uid != user.uid
            )
            or (
                row.identity_terminal_fingerprint
                and user.terminal_identity_fingerprint
                and row.identity_terminal_fingerprint != user.terminal_identity_fingerprint
            )
        )
        if (
            identity_reused
            and row.device_user_id in {None, user.id}
            and row.uid in {None, user.uid}
            and row.identity_terminal_fingerprint
            and owner is not None
        ):
            from zk_add.attendance_identity_evidence import identity_evidence

            retained = identity_evidence(session, row, owner)
            if (
                retained is not None
                and retained.user_id == user.id
                and retained.cnic_hash == user.cnic_lookup_hash
            ):
                # The previous card-bearing fingerprint remains proven by the
                # bounded policy transition. Leave a held punch for safe repair
                # and an already pending punch untouched; never rewrite its
                # captured fingerprint to the new one or mark it as reuse.
                continue
        if identity_reused:
            row.ords_status = "QUARANTINED_IDENTITY_REUSE"
            row.identity_resolution_status = "QUARANTINED_REUSE"
            outbox = session.scalar(
                select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
            )
            if outbox is not None:
                outbox.status = "QUARANTINED_IDENTITY_REUSE"
                outbox.next_attempt_at = None
            continue
        row.device_user_id = user.id
        row.identity_snapshot_id = snapshot.id if snapshot else zkt.identity_snapshot_id
        row.identity_terminal_fingerprint = user.terminal_identity_fingerprint
        row.identity_resolution_status = "RESOLVED"
        row.identity_resolved_at = utc_now()
        row.identity_repaired_at = utc_now()
        row.identity_repair_reason = "VERIFIED_TERMINAL_SNAPSHOT"
        row.display_name = user.display_name
        row.cnic_encrypted = user.cnic_encrypted
        row.cnic_lookup_hash = user.cnic_lookup_hash
        row.cnic_last4 = user.cnic_last4
        row.raw_punch = row.raw_punch or user.shift_worker
        row.ords_status = "PENDING"
        outbox = session.scalar(
            select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
        )
        if outbox is None:
            session.add(OrdsOutbox(attendance_event_id=row.id, status="PENDING"))
        else:
            outbox.status = "PENDING"
            outbox.next_attempt_at = None
            outbox.last_http_status = None
            outbox.last_error = None
        changed += 1
    return changed


def synced_cnic_identity_proven(
    session: Session, connector: Connector, zkt: ZKTDevice,
    user: DeviceUser, row: AttendanceEvent, *, allow_reconcile_batch: bool = False,
) -> bool:
    """Check the roster and capture proof used by both repair and delivery.

    allow_reconcile_batch also accepts a legacy dump row without a saved
    terminal record (AUTHENTICATED_RECONCILE_BATCH). That proof always needs a
    retained, fingerprint-bound interval whose CNIC is the user's current one.
    """
    return synced_cnic_proof_kind(
        session, connector, zkt, user, row, allow_reconcile_batch=allow_reconcile_batch
    ) is not None


def synced_cnic_proof_kind(
    session: Session, connector: Connector, zkt: ZKTDevice,
    user: DeviceUser, row: AttendanceEvent, *, allow_reconcile_batch: bool = False,
) -> str | None:
    """The synced-CNIC proof that holds for this punch, or None.

    "CAPTURED_CNIC" or "LIVE_ROSTER" for a punch captured with its identity;
    otherwise the authenticated source of a terminal reconcile record, such
    as "SAVED_TERMINAL_RECORD" or "AUTHENTICATED_RECONCILE_BATCH". Allowing
    the batch proof never changes the verdict for a row another source
    proves: source_evidence offers it only when no other source applies.
    """
    if not (
        zkt.snapshot_complete and zkt.identity_snapshot_stable
        and zkt.identity_snapshot_observed_at and zkt.confirmed_serial == zkt.serial
        and user.present and user.lifecycle_state == "ACTIVE"
        and user.identity_conflict_code is None
        and user.snapshot_revision == zkt.identity_snapshot_revision
        and user.cnic_lookup_hash and user.cnic_encrypted
        and row.zkt_device_id == zkt.id and row.user_id == user.user_id
        and row.device_serial == zkt.confirmed_serial
        and row.clock_quality == "OK"
        and attendance_device_time_is_plausible(row.device_event_time, row.captured_at)
        and row.identity_resolution_status in {
            "BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT", "BLOCKED_PROVENANCE", "RESOLVED_SYNCED_CNIC"
        }
        and (not row.captured_cnic_lookup_hash
             or row.captured_cnic_lookup_hash == user.cnic_lookup_hash)
    ):
        return None
    try:
        cnic = decrypt_cnic(user.cnic_encrypted)
        if not cnic or cnic_lookup(cnic) != user.cnic_lookup_hash:
            return None
    except Exception:
        return None
    if row.captured_cnic_lookup_hash == user.cnic_lookup_hash:
        if row.source not in {"LIVE", "LIVE_POLL"} and punch_time_cnic_conflict(
            session, zkt=zkt, user=user, row=row
        ):
            return None
        return "CAPTURED_CNIC"
    if (
        row.source in {"LIVE", "LIVE_POLL"}
            and zkt.last_identity_change_at is not None
            and (not row.display_name or row.display_name.casefold() == user.display_name.casefold())
            and timedelta(0) <= ensure_utc(row.captured_at) - ensure_utc(row.device_event_time)
                <= AUTO_SYNC_LIVE_EVENT_AGE
            and ensure_utc(row.device_event_time) >= ensure_utc(zkt.last_identity_change_at)
            and ensure_utc(zkt.identity_snapshot_observed_at)
            >= ensure_utc(row.captured_at)
    ):
        return "LIVE_ROSTER"
    # A reconciled ID-only record needs its own authenticated source and proof
    # that the same CNIC covered the punch time. A later roster observation
    # alone cannot attribute a historical punch to this employee.
    if (
        row.source not in TERMINAL_RECONCILE_SOURCES
        or not row.uid or row.uid != user.uid or row.connector_id != connector.id
    ):
        return None
    from zk_add.attendance_identity_evidence import identity_evidence
    from zk_add.models import AttendanceIdentityHistory

    evidence = identity_evidence(
        session, row, connector, allow_reconcile_batch=allow_reconcile_batch
    )
    if (
        evidence
        and evidence.proof["source"]["kind"] == "AUTHENTICATED_RECONCILE_BATCH"
        and evidence.proof["kind"] not in {"RETAINED_INTERVAL", "RETAINED_EQUIVALENT_INTERVALS"}
    ):
        return None
    if evidence and evidence.proof["kind"] == "LEGACY_CONTINUITY":
        # A revoked or conflicting interval cannot be bypassed by the older
        # aggregate roster proof. Use that fallback only when no per-user
        # observation exists for the punch time at all.
        prior_interval = session.scalar(select(AttendanceIdentityHistory.id).where(
            AttendanceIdentityHistory.zkt_device_id == zkt.id,
            AttendanceIdentityHistory.terminal_serial == row.device_serial,
            AttendanceIdentityHistory.user_id == row.user_id,
            AttendanceIdentityHistory.uid == row.uid,
            AttendanceIdentityHistory.observed_from <= row.device_event_time,
            AttendanceIdentityHistory.observed_until >= row.device_event_time,
        ).limit(1))
        if prior_interval is not None:
            return None
    if (
        evidence and evidence.proof["kind"] in {
            "RETAINED_INTERVAL", "RETAINED_EQUIVALENT_INTERVALS", "LEGACY_CONTINUITY"
        }
        and evidence.user_id == user.id
        and evidence.cnic_hash == user.cnic_lookup_hash
    ):
        return evidence.proof["source"]["kind"]
    return None


def punch_time_cnic_conflict(
    session: Session, *, zkt: ZKTDevice, user: DeviceUser, row: AttendanceEvent,
) -> bool:
    """A retained interval shows another CNIC for this terminal user at punch time.

    Firmware before 2.6 (2.4.12, 2.5.2) fills a dump or reconcile record's
    CNIC from the user table when it reads the log, not when the employee
    punched. If the user ID changed hands since, that captured CNIC is the
    new holder's. Only positive evidence counts: an unrevoked interval with a
    different, known CNIC covering the punch. A live capture carries the
    punch-time CNIC and is not checked here. Mirrors migration 0056's
    add_auto_synced_cnic_verified.
    """
    from zk_add.models import AttendanceIdentityHistory

    return session.scalar(select(AttendanceIdentityHistory.id).where(
        AttendanceIdentityHistory.zkt_device_id == zkt.id,
        AttendanceIdentityHistory.terminal_serial == row.device_serial,
        AttendanceIdentityHistory.user_id == row.user_id,
        AttendanceIdentityHistory.revoked.is_(False),
        AttendanceIdentityHistory.cnic_lookup_hash.is_not(None),
        AttendanceIdentityHistory.cnic_lookup_hash != user.cnic_lookup_hash,
        AttendanceIdentityHistory.observed_from <= row.device_event_time,
        AttendanceIdentityHistory.observed_until >= row.device_event_time,
    ).limit(1)) is not None


DUMP_AUTO_RELEASE_ACTOR = "system:identity-dump-auto-release"
DUMP_AUTO_RELEASE_ACTION = "ATTENDANCE_DUMP_IDENTITY_AUTO_RELEASED"
DUMP_RELEASE_PROOF = "AUTHENTICATED_RECONCILE_BATCH"
HELD_ORDS_STATUSES = frozenset({"BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT"})


def dump_identity_release_enabled() -> bool:
    """The owner's switch for AUTHENTICATED_RECONCILE_BATCH everywhere."""
    return bool(settings.attendance_dump_identity_release_enabled)


def dump_auto_release_zone_enabled(zone_id: str | None) -> bool:
    zones = {
        value.strip()
        for value in settings.attendance_dump_identity_auto_release_zones.split(",")
        if value.strip()
    }
    return bool(zone_id) and ("*" in zones or zone_id in zones)


def previously_synced_cnic_release(row: AttendanceEvent) -> bool:
    """A held row that a synced-CNIC proof released before.

    Delivery re-holds such a row when a newer roster snapshot arrives before
    Oracle acknowledges it; it is not new backlog.
    """
    return (
        row.identity_resolution_status == "RESOLVED_SYNCED_CNIC"
        and row.identity_repair_reason == "VERIFIED_SYNCED_CNIC"
    )


def _roster_snapshot_times(session: Session, row: AttendanceEvent):
    """The terminal's complete, stable roster snapshots just before and after the punch."""
    when = ensure_utc(row.device_event_time)
    observed = (
        DeviceUserSnapshot.zkt_device_id == row.zkt_device_id,
        DeviceUserSnapshot.complete.is_(True),
        DeviceUserSnapshot.stable.is_(True),
    )
    before = session.scalar(select(func.max(DeviceUserSnapshot.observed_at)).where(
        *observed, DeviceUserSnapshot.observed_at <= when
    ))
    after = session.scalar(select(func.min(DeviceUserSnapshot.observed_at)).where(
        *observed, DeviceUserSnapshot.observed_at >= when
    ))
    return (
        ensure_utc(before) if before is not None else None,
        ensure_utc(after) if after is not None else None,
    )


@dataclass
class DumpIdentityRelease:
    """Permission to release legacy dump rows on AUTHENTICATED_RECONCILE_BATCH.

    Automatic release (held_since set) admits a new hold only when both the
    punch and ADD's receipt of it fall inside the rollout window, and ADD
    observed the terminal's roster shortly before and after the punch (at
    most max_snapshot_gap apart). A dump that uploads punches from an outage,
    or old punches for the first time, therefore waits for the owner.
    remaining caps new holds; rereleases_remaining separately caps rows a
    synced-CNIC proof released before and delivery re-held, so a re-hold
    cannot use up the new-hold cap or loop without bound.

    The owner's backlog release (held_since None) has no age or gap limit and
    sets only_dump_proof: it releases nothing another proof would, and lists
    such rows in other_proof_ids for the next roster snapshot. A row an
    administrator approved for a manual or forced send keeps that custody and
    is never admitted.
    """

    held_since: datetime | None
    remaining: int
    rereleases_remaining: int = 0
    max_snapshot_gap: timedelta | None = None
    only_dump_proof: bool = False
    released_ids: list[int] = field(default_factory=list)
    rereleased_ids: list[int] = field(default_factory=list)
    other_proof_ids: list[int] = field(default_factory=list)

    def admits(self, row: AttendanceEvent) -> bool:
        """Checks that need no query; the proof runs only for admitted rows."""
        if not dump_identity_release_enabled() or row.source not in DUMP_RECONCILE_SOURCES:
            return False
        if previously_synced_cnic_release(row):
            return self.rereleases_remaining > 0
        if self.remaining <= 0:
            return False
        if self.held_since is None:
            return True
        return bool(
            row.received_at and ensure_utc(row.received_at) >= self.held_since
            and row.device_event_time
            and ensure_utc(row.device_event_time) >= self.held_since
        )

    def confirms(self, session: Session, row: AttendanceEvent) -> bool:
        """After the dump proof passed: custody and, if automatic, observation."""
        from zk_add.attendance_manual_guard import decision_for

        if decision_for(session, row) is not None:
            return False
        if self.max_snapshot_gap is None or previously_synced_cnic_release(row):
            return True
        before, after = _roster_snapshot_times(session, row)
        return bool(before and after and after - before <= self.max_snapshot_gap)

    def record(self, row: AttendanceEvent, *, rerelease: bool) -> None:
        if rerelease:
            self.rereleases_remaining -= 1
            self.rereleased_ids.append(row.id)
        else:
            self.remaining -= 1
            self.released_ids.append(row.id)


def _automatic_dump_release_on(connector: Connector) -> bool:
    return bool(
        settings.attendance_dump_identity_auto_release_hours > 0
        and settings.attendance_dump_identity_auto_release_batch > 0
        and settings.attendance_dump_identity_auto_release_hourly_cap > 0
        and dump_identity_release_enabled()
        and connector.firmware_family != "hikvision"
        and dump_auto_release_zone_enabled(connector.zone_id)
    )


def _automatic_dump_release_policy(
    now: datetime, *, remaining: int, rereleases_remaining: int,
) -> DumpIdentityRelease:
    return DumpIdentityRelease(
        held_since=now - timedelta(hours=settings.attendance_dump_identity_auto_release_hours),
        remaining=remaining,
        rereleases_remaining=rereleases_remaining,
        max_snapshot_gap=timedelta(
            minutes=settings.attendance_dump_identity_auto_release_max_snapshot_gap_minutes
        ),
    )


def dump_auto_released_last_hour(
    session: Session, connector: Connector, now: datetime | None = None,
) -> tuple[int, int]:
    """New and repeated automatic dump releases for this connector in the last hour."""
    from zk_add.models import AuditEvent

    since = ensure_utc(now or utc_now()) - timedelta(hours=1)
    released = rereleased = 0
    for after in session.scalars(select(AuditEvent.after).where(
        AuditEvent.action == DUMP_AUTO_RELEASE_ACTION,
        AuditEvent.target_type == "connector",
        AuditEvent.target_id == connector.connector_id,
        AuditEvent.created_at >= since,
    )).all():
        released += int((after or {}).get("released") or 0)
        rereleased += int((after or {}).get("rereleased") or 0)
    return released, rereleased


def dump_identity_auto_release(
    session: Session, connector: Connector, now: datetime | None = None,
) -> DumpIdentityRelease | None:
    """The automatic policy for one connector snapshot, or None when off.

    Off unless the proof is enabled, the connector's zone is listed in
    ADD_ATTENDANCE_DUMP_IDENTITY_AUTO_RELEASE_ZONES, and the window and caps
    are positive. Each snapshot may release at most the batch cap, and the
    connector at most the hourly cap in any hour: 2.6.x sends a snapshot on
    every reconnect, so a per-snapshot cap alone would not bound the rate.
    """
    if not _automatic_dump_release_on(connector):
        return None
    now = ensure_utc(now or utc_now())
    cap = settings.attendance_dump_identity_auto_release_batch
    hourly = settings.attendance_dump_identity_auto_release_hourly_cap
    released, rereleased = dump_auto_released_last_hour(session, connector, now)
    return _automatic_dump_release_policy(
        now,
        remaining=max(0, min(cap, hourly - released)),
        rereleases_remaining=max(0, min(cap, hourly - rereleased)),
    )


def synced_cnic_release_proof(
    session: Session, *, zkt: ZKTDevice, user: DeviceUser, row: AttendanceEvent,
    dump_release: DumpIdentityRelease | None = None,
) -> str | None:
    """Read-only: the proof an automatic release would use now, or None.

    Returns "SYNCED_CNIC" for the established proofs, or
    "AUTHENTICATED_RECONCILE_BATCH" when only the dump-row proof applies and
    dump_release admits and confirms the row. The punch is evaluated once.
    Both must also pass the installed database guard, so a preview counts
    exactly what a release would change. With dump_release.only_dump_proof,
    a row an established proof releases is noted in other_proof_ids instead.
    """
    if row.ords_status not in HELD_ORDS_STATUSES:
        return None
    kind = synced_cnic_proof_kind(
        session, zkt.connector, zkt, user, row,
        allow_reconcile_batch=dump_release is not None and dump_release.admits(row),
    )
    if kind is None:
        return None
    if kind == DUMP_RELEASE_PROOF and not dump_release.confirms(session, row):
        return None
    from zk_add.attendance_auto_release_guard import database_synced_cnic_release_proven

    if not database_synced_cnic_release_proven(session, row=row, zkt=zkt, user=user):
        return None
    if kind == DUMP_RELEASE_PROOF:
        return DUMP_RELEASE_PROOF
    if dump_release is not None and dump_release.only_dump_proof:
        dump_release.other_proof_ids.append(row.id)
        return None
    return "SYNCED_CNIC"


def _dump_awaits_next_snapshot(
    session: Session, event: AttendanceEvent, connector: Connector, zkt: ZKTDevice,
    user: DeviceUser,
) -> bool:
    """A punch after the latest roster snapshot whose identity is still open.

    The batch proof needs an interval covering the punch. When the open
    interval of exactly this user ID, UID, fingerprint, device user and
    current CNIC ends just before the punch, the next snapshot that still
    shows this identity extends it over the punch.
    """
    from zk_add.attendance_identity_evidence import authenticated_reconcile_batch
    from zk_add.attendance_manual_guard import decision_for
    from zk_add.models import AttendanceIdentityHistory

    when = ensure_utc(event.device_event_time)
    if not (
        authenticated_reconcile_batch(session, event, connector) is not None
        and user.uid == event.uid and user.cnic_lookup_hash
        and user.terminal_identity_fingerprint == event.identity_terminal_fingerprint
        and (not event.captured_cnic_lookup_hash
             or event.captured_cnic_lookup_hash == user.cnic_lookup_hash)
        and decision_for(session, event) is None
    ):
        return False
    return session.scalar(select(AttendanceIdentityHistory.id).where(
        AttendanceIdentityHistory.zkt_device_id == zkt.id,
        AttendanceIdentityHistory.device_user_id == user.id,
        AttendanceIdentityHistory.terminal_serial == event.device_serial,
        AttendanceIdentityHistory.user_id == event.user_id,
        AttendanceIdentityHistory.uid == event.uid,
        AttendanceIdentityHistory.fingerprint == event.identity_terminal_fingerprint,
        AttendanceIdentityHistory.cnic_lookup_hash == user.cnic_lookup_hash,
        AttendanceIdentityHistory.revoked.is_(False),
        AttendanceIdentityHistory.closed.is_(False),
        AttendanceIdentityHistory.observed_from <= when,
        AttendanceIdentityHistory.observed_until < when,
    ).limit(1)) is not None


def dump_release_outlook(session: Session, event: AttendanceEvent) -> dict:
    """Read-only: whether only the dump-row proof can release this held punch, and how.

    For fix/attendance-release-safety's identity evidence report; this branch
    leaves that endpoint unchanged. awaiting_next_snapshot: the proof cannot
    pass yet only because the punch is newer than the latest roster snapshot.
    release_path is "AUTOMATIC_SNAPSHOT_RELEASE" when a roster snapshot
    releases it on its own (subject to the caps), or "OWNER_BACKLOG_RELEASE"
    when only the owner's zone release can. A manual send of such a punch
    would bypass the stronger proof.
    """
    result = {
        "proof": None,
        "proof_passes": False,
        "awaiting_next_snapshot": False,
        "release_path": None,
        "automatic_zone_enabled": False,
        "window_hours": settings.attendance_dump_identity_auto_release_hours,
    }
    if (
        event.source not in DUMP_RECONCILE_SOURCES
        or event.ords_status not in HELD_ORDS_STATUSES
        or not dump_identity_release_enabled()
    ):
        return result
    connector = session.get(Connector, event.connector_id)
    zkt = connector.zkt_device if connector else None
    if zkt is None:
        return result
    result["automatic_zone_enabled"] = dump_auto_release_zone_enabled(connector.zone_id)
    users = session.scalars(select(DeviceUser).where(
        DeviceUser.zkt_device_id == zkt.id,
        DeviceUser.user_id == event.user_id,
        DeviceUser.lifecycle_state == "ACTIVE",
    ).limit(2)).all()
    if len(users) != 1:
        return result
    owner = DumpIdentityRelease(
        held_since=None, remaining=1, rereleases_remaining=1, only_dump_proof=True
    )
    now = utc_now()
    # Whether a snapshot would release it, regardless of this hour's budget.
    automatic = (
        _automatic_dump_release_policy(now, remaining=1, rereleases_remaining=1)
        if _automatic_dump_release_on(connector) else None
    )
    if synced_cnic_release_proof(
        session, zkt=zkt, user=users[0], row=event, dump_release=owner
    ) == DUMP_RELEASE_PROOF:
        result.update(proof=DUMP_RELEASE_PROOF, proof_passes=True)
        by_snapshot = bool(
            automatic is not None and automatic.admits(event)
            and automatic.confirms(session, event)
        )
    elif not owner.other_proof_ids and _dump_awaits_next_snapshot(
        session, event, connector, zkt, users[0]
    ):
        result.update(proof=DUMP_RELEASE_PROOF, awaiting_next_snapshot=True)
        # The next snapshot closes the bracket; it can be no shorter than
        # the time since the last one before the punch.
        before, _after = _roster_snapshot_times(session, event)
        by_snapshot = bool(
            automatic is not None and automatic.admits(event)
            and (previously_synced_cnic_release(event) or (
                before is not None and now - before <= automatic.max_snapshot_gap
            ))
        )
    else:
        return result
    result["release_path"] = (
        "AUTOMATIC_SNAPSHOT_RELEASE" if by_snapshot else "OWNER_BACKLOG_RELEASE"
    )
    return result


def release_synced_cnic_attendance(
    session: Session, *, zkt: ZKTDevice, user: DeviceUser,
    limit: int | None = None, after_id: int = 0,
    dump_release: DumpIdentityRelease | None = None,
) -> int:
    """Release held ZKT punches when the device roster proves their CNIC.

    A captured CNIC is the strongest evidence. For a live punch without one,
    the roster must have been observed again after capture and remained
    unchanged across the punch. A current reconciliation record without CNIC
    needs a retained per-user interval or whole-roster continuity spanning the
    punch time.
    """
    rows = session.scalars(
        select(AttendanceEvent).where(
            AttendanceEvent.zkt_device_id == zkt.id,
            AttendanceEvent.user_id == user.user_id,
            AttendanceEvent.id > after_id,
            AttendanceEvent.ords_status.in_(("BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT")),
        ).order_by(AttendanceEvent.id).limit(limit).with_for_update(skip_locked=True)
    ).all()
    return sum(
        release_synced_cnic_attendance_event(
            session, zkt=zkt, user=user, row=row, dump_release=dump_release
        )
        for row in rows
    )


def release_synced_cnic_attendance_event(
    session: Session, *, zkt: ZKTDevice, user: DeviceUser, row: AttendanceEvent,
    dump_release: DumpIdentityRelease | None = None,
) -> bool:
    """Use the same retained proof for newly ingested punches and backlog repair."""
    rerelease = previously_synced_cnic_release(row)
    proof = synced_cnic_release_proof(
        session, zkt=zkt, user=user, row=row, dump_release=dump_release
    )
    if proof is None:
        return False
    from zk_add.source_newest_slot import alert_release_held, newest_only_event_ids

    if newest_only_event_ids(session, [row]):
        # Read only from the terminal's unwritten newest slot: its identity
        # bytes may belong to someone else until a later read confirms them.
        if zkt.connector is not None:
            alert_release_held(session, zkt.connector, row)
        return False
    # Only after the proof, so a roster snapshot over many held punches pays
    # this query only for those it would release.
    outbox = _attendance_ords_outbox(session, row)
    if outbox is not None and outbox.status == "IN_FLIGHT":
        # Only a stale read sees a held punch with a claim in flight. Leave
        # it to the delivery result; never return it to the send queue.
        return False
    if proof == DUMP_RELEASE_PROOF:
        dump_release.record(row, rerelease=rerelease)
    row.device_user_id = user.id
    row.identity_snapshot_id = zkt.identity_snapshot_id
    row.identity_resolution_status = "RESOLVED_SYNCED_CNIC"
    row.identity_resolved_at = row.identity_repaired_at = utc_now()
    row.identity_repair_reason = "VERIFIED_SYNCED_CNIC"
    row.display_name = user.display_name
    row.cnic_encrypted = user.cnic_encrypted
    row.cnic_lookup_hash = user.cnic_lookup_hash
    row.cnic_last4 = user.cnic_last4
    row.manual_release_required = False
    row.ords_status = "PENDING"
    outbox, _ = ensure_attendance_ords_outbox(session, row, status="PENDING")
    outbox.next_attempt_at = None
    outbox.last_error = None
    if proof == DUMP_RELEASE_PROOF:
        # Recovered history: the per-connector background lane, so a large
        # release never queues ahead of live punches. The Oracle capture type
        # still comes from the event's own source.
        outbox.delivery_type = "FULL_HISTORY"
    return True


def _ords_delivery_type_for_event(row: AttendanceEvent) -> str:
    if row.source == "LIVE" or row.source == "LIVE_POLL":
        return "LIVE"
    if row.source in {
        "CURRENT_RECONCILE",
        "DUMP_RECONNECT",
        "DUMP_STARTUP",
        "RECONCILE_15M",
    }:
        return "CURRENT_RECONCILE"
    return "FULL_HISTORY"


def _attendance_ords_outbox(session: Session, row: AttendanceEvent) -> OrdsOutbox | None:
    # The backlog sweep can release a held row and revisit its delivery state
    # in the same transaction. Sessions with autoflush disabled cannot see the
    # first pending INSERT through a SELECT, so reuse it before querying.
    outbox = next(
        (
            pending for pending in session.new
            if isinstance(pending, OrdsOutbox)
            and pending.attendance_event_id == row.id
        ),
        None,
    )
    if outbox is None:
        outbox = session.scalar(
            select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
        )
    return outbox


def ensure_attendance_ords_outbox(
    session: Session,
    row: AttendanceEvent,
    *,
    status: str | None = None,
) -> tuple[OrdsOutbox, bool]:
    """Create the single durable ORDS row for an attendance event.

    This helper is deliberately idempotent and is used by both normal
    ingestion repairs and the historical sweep.  It never creates an ORDS
    delivery row for a second time and never changes an acknowledged row.
    """
    outbox = _attendance_ords_outbox(session, row)
    created = outbox is None
    if outbox is None:
        outbox = OrdsOutbox(
            attendance_event_id=row.id,
            delivery_type=_ords_delivery_type_for_event(row),
            status=status or row.ords_status,
        )
        session.add(outbox)
    elif status and outbox.status not in ORDS_DELIVERY_ACKED_STATUSES:
        outbox.status = status
        outbox.next_attempt_at = None
        if status == "PENDING":
            outbox.last_http_status = None
            outbox.last_error = None
    return outbox, created


def repair_attendance_delivery_backlog(
    session: Session,
    *,
    limit: int = 100,
    sweep_owner: str = "maintenance",
) -> dict[str, int | str]:
    """Drain every retained eligible event in oldest-first, restart-safe pages.

    The durable cursor advances past held rows so they cannot starve later
    events. A changed roster revision makes holds eligible again. A six-hour
    bounded audit also covers evidence arriving through other identity paths.
    """
    bounded_limit = max(1, min(int(limit), 500))
    now = utc_now()
    sweep = session.scalar(
        select(AttendanceDeliverySweep).where(AttendanceDeliverySweep.id == 1).with_for_update()
    )
    if sweep is None:
        sweep = AttendanceDeliverySweep(id=1, state="RUNNING", started_at=now)
        session.add(sweep)
        session.flush()
    sweep.state = "RUNNING"
    sweep.lease_owner = sweep_owner
    sweep.lease_until = now + timedelta(seconds=30)
    sweep.last_error = None
    sweep.updated_at = now

    candidates = session.scalars(
        select(AttendanceEvent)
        .join(ZKTDevice, ZKTDevice.id == AttendanceEvent.zkt_device_id)
        .outerjoin(OrdsOutbox, OrdsOutbox.attendance_event_id == AttendanceEvent.id)
        .where(
            AttendanceEvent.id > (sweep.last_event_id or 0),
            AttendanceEvent.ords_status.in_(("PENDING", "FAILED_RETRYABLE", "RETRYING", "BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT")),
            or_(
                AttendanceEvent.ords_status.not_in(("BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT")),
                AttendanceEvent.identity_retry_after.is_(None),
                AttendanceEvent.identity_retry_after <= now,
                AttendanceEvent.identity_checked_revision.is_(None),
                AttendanceEvent.identity_checked_revision != ZKTDevice.identity_snapshot_revision,
            ),
            or_(
                OrdsOutbox.id.is_(None),
                AttendanceEvent.ords_status.in_(
                    ("BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT")
                ),
                OrdsOutbox.status == "BLOCKED_IDENTITY",
            ),
        )
        .order_by(AttendanceEvent.id.asc())
        .limit(bounded_limit)
        .with_for_update(skip_locked=True, of=AttendanceEvent)
    ).all()

    repaired = 0
    created = 0
    unresolved = 0
    quarantined = 0
    for row in candidates:
        sweep.last_event_id = row.id
        sweep.scanned_count += 1
        if row.ords_status in {"BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT"}:
            zkt = session.get(ZKTDevice, row.zkt_device_id)
            row.identity_checked_revision = zkt.identity_snapshot_revision if zkt else None
            row.identity_retry_after = now + timedelta(hours=6)
        event_uid_valid = bool(re.fullmatch(r"[0-9a-f]{64}", row.event_uid or ""))
        if not event_uid_valid:
            row.ords_status = "QUARANTINED_INVALID_EVENT_UID"
            row.identity_resolution_status = "BLOCKED_INVALID_EVENT_UID"
            ensure_attendance_ords_outbox(
                session, row, status="QUARANTINED_INVALID_EVENT_UID"
            )
            quarantined += 1
            continue

        if row.clock_quality == "INVALID" or not attendance_device_time_is_plausible(
            row.device_event_time, row.captured_at
        ):
            row.ords_status = "QUARANTINED_INVALID_DEVICE_TIME"
            ensure_attendance_ords_outbox(
                session, row, status="QUARANTINED_INVALID_DEVICE_TIME"
            )
            quarantined += 1
            continue

        if row.ords_status in {"BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT"}:
            connector = session.get(Connector, row.connector_id)
            zkt = session.get(ZKTDevice, row.zkt_device_id)
            if connector is not None and zkt is not None and connector.firmware_family != "hikvision":
                user = session.scalar(select(DeviceUser).where(
                    DeviceUser.zkt_device_id == zkt.id,
                    DeviceUser.user_id == row.user_id,
                    DeviceUser.lifecycle_state == "ACTIVE",
                ))
                if user is not None:
                    repaired += release_synced_cnic_attendance(
                        session, zkt=zkt, user=user, limit=1, after_id=row.id - 1
                    )
        from zk_add.attendance_manual_guard import requires_approval
        if requires_approval(row):
            unresolved += 1
            continue

        # Reconcile/source rows may be released only after retained source
        # evidence proves continuity.  This is also the HIK/ZKT boundary that
        # prevents a current user ID from silently claiming reused history.
        if row.identity_resolution_status == "BLOCKED_PROVENANCE":
            # A held row was offered to the synced-CNIC release above. Past the
            # approval check, the recovery contract accepts a current, exact
            # UID/user match when the durable event itself carries a verified
            # serial and the identity snapshot proves continuity. Keep this
            # inside the row lock; ambiguous or stale history remains
            # fail-closed.
            connector = session.get(Connector, row.connector_id)
            from zk_add.attendance_recovery import _apply_verified_identity
            outbox = session.scalar(
                select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
            )
            if connector is None or not _apply_verified_identity(
                session, row, outbox, connector
            ):
                unresolved += 1
                continue
            repaired += 1

        if row.cnic_lookup_hash and row.identity_resolution_status in VERIFIED_IDENTITY_RESOLUTION_STATUSES:
            row.ords_status = "PENDING"
            outbox, was_created = ensure_attendance_ords_outbox(
                session, row, status="PENDING"
            )
            created += int(was_created)
            repaired += int(was_created or outbox.status == "PENDING")
            continue

        connector = session.get(Connector, row.connector_id)
        zkt = session.get(ZKTDevice, row.zkt_device_id)
        if connector is not None and zkt is not None and connector.firmware_family != "hikvision":
            user = session.scalar(
                select(DeviceUser).where(
                    DeviceUser.zkt_device_id == zkt.id,
                    DeviceUser.user_id == row.user_id,
                    DeviceUser.lifecycle_state == "ACTIVE",
                )
            )
            if user is not None:
                repaired += enrich_undelivered_attendance(
                    session, zkt=zkt, user=user
                )
                if row.cnic_lookup_hash and row.identity_resolution_status in VERIFIED_IDENTITY_RESOLUTION_STATUSES:
                    outbox, was_created = ensure_attendance_ords_outbox(
                        session, row, status="PENDING"
                    )
                    created += int(was_created)
                    repaired += int(was_created)
                    continue

        ensure_attendance_ords_outbox(session, row, status=row.ords_status)
        unresolved += 1

    if not candidates:
        sweep.last_event_id = 0
    sweep.pages += 1
    sweep.repaired_count += repaired
    sweep.outbox_created_count += created
    sweep.unresolved_count += unresolved
    sweep.quarantined_count += quarantined
    sweep.completed_at = now if not candidates else None
    sweep.state = "IDLE" if not candidates else "RUNNING"
    sweep.lease_owner = None
    sweep.lease_until = None
    sweep.updated_at = utc_now()
    return {
        "scanned": len(candidates),
        "repaired": repaired,
        "outbox_created": created,
        "unresolved": unresolved,
        "quarantined": quarantined,
        "state": sweep.state,
    }


def repair_verified_tombstone_backlog(
    session: Session,
    *,
    limit: int = 500,
) -> int:
    """Retired: held attendance requires an explicit manual force-release run."""
    return 0


def repair_verified_active_identity_backlog(
    session: Session,
    *,
    limit: int = 500,
) -> int:
    """Retired: held attendance requires an explicit manual force-release run."""
    return 0


def restore_resolved_alias_direct_approvals(
    session: Session,
    *,
    zkt: ZKTDevice,
    user: DeviceUser,
    snapshot: DeviceUserSnapshot,
) -> int:
    """Resume an unchanged sealed approval held by a resolved duplicate snapshot.

    Captured identity/source fields and the original approval remain untouched.
    The ordinary forced worker still verifies Oracle content before any write.
    """
    from zk_add import attendance_direct_ords as direct
    from zk_add.attendance_manual_guard import decision_for
    from zk_add.attendance_repair import _immutable_facts
    from zk_add.identity_conflicts import RESOLUTION_SAME_EMPLOYEE
    from zk_add.models import (
        AttendanceForceReleaseDecision as Decision,
        AttendanceRecoveryItem as Item,
        AttendanceRecoveryJob as Job,
    )

    if not (
        snapshot.complete and snapshot.stable
        and snapshot.zkt_device_id == zkt.id
        and zkt.snapshot_complete and zkt.identity_snapshot_stable
        and zkt.identity_snapshot_id == snapshot.id
        and zkt.identity_snapshot_revision == snapshot.revision
        and user.present and user.lifecycle_state == "ACTIVE"
        and user.snapshot_revision == snapshot.revision
        and user.identity_conflict_code == IDENTITY_CONFLICT_DUPLICATE_CNIC
    ):
        return 0
    resolution = valid_resolution_for_user(session, zkt=zkt, user=user)
    if resolution is None or resolution.resolution_type != RESOLUTION_SAME_EMPLOYEE:
        return 0
    # Serialize a concurrent revocation with checkpoint recovery.
    resolution = session.get(
        IdentityConflictResolution, resolution.id,
        with_for_update=True, populate_existing=True,
    )
    if (
        resolution is None
        or resolution.resolution_type != RESOLUTION_SAME_EMPLOYEE
        or valid_resolution_for_user(session, zkt=zkt, user=user) is None
    ):
        return 0
    latest_decision_id = (
        select(func.max(Decision.id))
        .where(Decision.attendance_event_id == AttendanceEvent.id)
        .correlate(AttendanceEvent).scalar_subquery()
    )
    rows = session.execute(
        select(AttendanceEvent, OrdsOutbox, Decision, Item, Job)
        .join(OrdsOutbox, OrdsOutbox.attendance_event_id == AttendanceEvent.id)
        .join(Decision, Decision.attendance_event_id == AttendanceEvent.id)
        .join(Item, Item.id == Decision.item_id)
        .join(Job, Job.id == Decision.job_id)
        .where(
            AttendanceEvent.zkt_device_id == zkt.id,
            AttendanceEvent.user_id == user.user_id,
            AttendanceEvent.ords_status == "BLOCKED_IDENTITY",
            AttendanceEvent.oracle_confirmed_at.is_(None),
            AttendanceEvent.oracle_confirmation_path.is_(None),
            OrdsOutbox.status == "BLOCKED_IDENTITY",
            OrdsOutbox.acknowledged_at.is_(None),
            Decision.id == latest_decision_id,
            Decision.proof["policy"].as_string() == direct.POLICY,
            Item.attendance_event_id == AttendanceEvent.id,
            Item.job_id == Job.id,
            Item.status == "NEEDS_REVIEW",
            Item.error_code == "BLOCKED_IDENTITY",
            Job.action == direct.ACTION,
            Job.status.in_(("RUNNING", "WAITING_ORACLE", "COMPLETED_WITH_REVIEW")),
        ).order_by(AttendanceEvent.id).limit(100).with_for_update(skip_locked=True)
    ).all()
    from zk_add.redundancy import provenance_hardware_id

    restored = 0
    for row, outbox, decision, item, job in rows:
        connector = session.get(Connector, row.connector_id)
        if (
            connector is None
            or decision_for(session, row) is not decision
            or decision.actor != job.actor
            or decision.proof.get("immutable_facts") != _immutable_facts(row)
            or "terminal" not in decision.proof
            or decision.proof["terminal"] != row.device_serial
            or decision.proof.get("hardware_id") != provenance_hardware_id(connector)
            # A punch-time approval is restored too: approved_payload re-checks
            # its retained record, new evidence and another holder of its CNIC.
            or decision.proof.get("cnic_source") not in {"SYNCED_USER", "SAVED_PUNCH", direct.PUNCH_TIME_SOURCE}
            or decision.proof.get("current_user_key") != user.user_key
            or item.connector_id != row.connector_id
            or direct.approved_payload(session, row, connector, decision) is None
        ):
            continue
        now = utc_now()
        row.ords_status = outbox.status = "PENDING"
        outbox.next_attempt_at = outbox.last_error = None
        item.status, item.error_code, item.completed_at = "WAITING_ORACLE", None, None
        item.result = {
            **item.result,
            "reason": "Saved approval revalidated after the current same-employee snapshot.",
            "needs_attention": False,
        }
        item.updated_at = now
        job.status, job.completed_at, job.updated_at = "WAITING_ORACLE", None, now
        append_audit(
            session, actor="system:snapshot-validation",
            action="ATTENDANCE_DIRECT_ORDS_APPROVAL_REVALIDATED",
            target_type="attendance_event", target_id=str(row.id),
            outcome="WAITING_ORACLE",
            after={"job_id": job.job_id, "decision_id": decision.id, "item_id": item.id},
        )
        restored += 1
    return restored


def block_undelivered_attendance(
    session: Session,
    *,
    zkt: ZKTDevice,
    user: DeviceUser,
    snapshot: DeviceUserSnapshot | None = None,
) -> int:
    from zk_add.terminal_change import made_here

    eligible_statuses = {"BLOCKED_IDENTITY", "PENDING", "FAILED_RETRYABLE", "RETRYING"}
    rows = session.scalars(
        select(AttendanceEvent).where(
            AttendanceEvent.zkt_device_id == zkt.id,
            made_here(zkt),
            AttendanceEvent.user_id == user.user_id,
            AttendanceEvent.ords_status.in_(eligible_statuses),
            or_(
                AttendanceEvent.identity_resolution_status.is_(None),
                AttendanceEvent.identity_resolution_status != "BLOCKED_PROVENANCE",
            ),
            or_(
                AttendanceEvent.identity_resolution_status.is_(None),
                AttendanceEvent.identity_resolution_status.not_in(
                    PINNED_IDENTITY_RESOLUTION_STATUSES
                ),
            ),
        )
    ).all()
    changed = 0
    for row in rows:
        if row.device_user_id not in {None, user.id}:
            row.ords_status = "QUARANTINED_IDENTITY_REUSE"
            row.identity_resolution_status = "QUARANTINED_REUSE"
        else:
            row.device_user_id = user.id
            row.identity_snapshot_id = snapshot.id if snapshot else zkt.identity_snapshot_id
            row.identity_terminal_fingerprint = user.terminal_identity_fingerprint
            row.cnic_encrypted = None
            row.cnic_lookup_hash = None
            row.cnic_last4 = None
            row.ords_status = "BLOCKED_IDENTITY"
            row.identity_resolution_status = (
                "BLOCKED_CONFLICT" if user.identity_conflict_code else "BLOCKED_MALFORMED_IDENTITY"
            )
        outbox = session.scalar(
            select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
        )
        if outbox is not None:
            outbox.status = row.ords_status
            outbox.next_attempt_at = None
        changed += 1
    return changed


def repair_missing_terminal_provenance(
    session: Session,
    *,
    limit: int = 500,
) -> int:
    """Fill legacy connector-owned rows from a still-valid serial binding.

    This is intentionally narrower than identity repair.  It changes only the
    nullable display/provenance column; attendance facts, identity fields,
    Oracle status, and repair approvals are untouched.  A row is eligible only
    when its connector owns the same ZKT device, the device serial is confirmed
    and unchanged, and the row was captured after that confirmation.  Rows
    protected by an attendance repair item or lacking those proofs remain
    unresolved for operator review instead of being guessed.
    """
    bounded_limit = max(1, min(int(limit), 500))
    candidates = session.execute(
        select(AttendanceEvent, ZKTDevice)
        .join(ZKTDevice, ZKTDevice.id == AttendanceEvent.zkt_device_id)
        .where(
            AttendanceEvent.device_serial.is_(None),
            AttendanceEvent.source.in_(tuple(CONNECTOR_OWNED_CAPTURE_SOURCES)),
            AttendanceEvent.connector_id == ZKTDevice.connector_id,
            ZKTDevice.serial.is_not(None),
            ZKTDevice.confirmed_serial == ZKTDevice.serial,
            ZKTDevice.terminal_binding_state == "CONFIRMED",
            ZKTDevice.serial_confirmed_at.is_not(None),
            AttendanceEvent.captured_at >= ZKTDevice.serial_confirmed_at,
            # Left out here, not only below: rows that never get one must not fill every pass.
            or_(
                ZKTDevice.terminal_changed_at.is_(None),
                AttendanceEvent.captured_at >= ZKTDevice.terminal_changed_at,
            ),
            ~select(AttendanceRepairItem.id)
            .where(AttendanceRepairItem.attendance_event_id == AttendanceEvent.id)
            .exists(),
        )
        .order_by(AttendanceEvent.id.asc())
        .limit(bounded_limit)
        .with_for_update(skip_locked=True)
    ).all()
    repaired = 0
    serials: set[str] = set()
    for row, zkt in candidates:
        serial, _source = trusted_capture_terminal_serial(
            zkt=zkt,
            source=row.source,
            supplied_serial=row.device_serial,
            captured_at=row.captured_at,
        )
        if not serial:
            continue
        row.device_serial = serial
        serials.add(serial)
        repaired += 1
    if repaired:
        append_audit(
            session,
            actor="SYSTEM",
            action="ATTENDANCE_TERMINAL_PROVENANCE_REPAIRED",
            target_type="attendance_events",
            target_id="bounded-maintenance-pass",
            outcome="REPAIRED",
            after={"count": repaired, "serial_count": len(serials)},
        )
    return repaired


def repair_verified_source_identity_backlog(session: Session, *, limit: int = 1000) -> int:
    """Retired: held attendance requires an explicit manual force-release run."""
    return 0


def ingest_attendance(
    session: Session, *, connector: Connector, events: list[AttendanceEventIn],
    defer_synced_identity_release: bool = False,
) -> tuple[list[str], list[str]]:
    from zk_add.rejection import EvidenceRejected

    if connector.firmware_family == "hikvision":
        raise EvidenceRejected(
            "HIKVISION_SOURCE_EVIDENCE_REQUIRED",
            "Hikvision attendance requires source-evidence ingestion.",
        )
    zkt = connector.zkt_device
    if zkt is None:
        raise EvidenceRejected("ZKT_DEVICE_UNASSIGNED", "Connector has no assigned ZKT device.")
    from zk_add.redundancy import lock_group_ingest

    # A main device and its backup send the same punch at once: take turns, so
    # the second board settles it as DUPLICATE instead of failing the batch.
    lock_group_ingest(session, connector)
    accepted: list[str] = []
    duplicates: list[str] = []
    event_uids = [incoming.event_uid for incoming in events]
    existing_uids = set(
        session.scalars(
            select(AttendanceEvent.event_uid).where(
                AttendanceEvent.event_uid.in_(event_uids)
            )
        ).all()
    )
    seen_uids = set(existing_uids)
    pending_events: list[AttendanceEventIn] = []
    for incoming in events:
        if incoming.event_uid in seen_uids:
            duplicates.append(incoming.event_uid)
            continue
        seen_uids.add(incoming.event_uid)
        pending_events.append(incoming)
    if not pending_events:
        return accepted, duplicates

    user_ids = {incoming.user_id for incoming in pending_events}
    users_by_id = {
        row.user_id: row
        for row in session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.user_id.in_(user_ids),
                DeviceUser.lifecycle_state == "ACTIVE",
            )
        ).all()
    }
    # A -DUP backup reads the same terminal as its main device. When its own
    # roster has not caught up with a user yet, the main device's roster of
    # that terminal is the same people, so its punch is not held as unknown.
    # Only users the main's roster can fully resolve (a CNIC and no identity
    # conflict) are borrowed: a punch that would be held anyway stays anchored
    # to this board's own roster, which is what every repair path reads.
    from zk_add.redundancy import partner_ids, roster_partner_zkt

    roster_zkt_by_user: dict[str, ZKTDevice] = {}
    missing_user_ids = user_ids - set(users_by_id)
    partner_zkt = roster_partner_zkt(session, connector) if missing_user_ids else None
    if partner_zkt is not None:
        for row in session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == partner_zkt.id,
                DeviceUser.user_id.in_(missing_user_ids),
                DeviceUser.lifecycle_state == "ACTIVE",
                DeviceUser.cnic_lookup_hash.is_not(None),
                DeviceUser.cnic_encrypted.is_not(None),
                DeviceUser.identity_conflict_code.is_(None),
            )
        ).all():
            users_by_id[row.user_id] = row
            roster_zkt_by_user[row.user_id] = partner_zkt
    receipt_partners = partner_ids(session, connector)
    from zk_add.terminal_change import list_awaited, of_other_terminal, removed_here

    tombstones_by_id: dict[str, list[IdentityTombstone]] = {}
    if user_ids:
        for row in session.scalars(
            select(IdentityTombstone)
            .where(
                IdentityTombstone.zkt_device_id == zkt.id,
                removed_here(zkt),
                IdentityTombstone.user_id.in_(user_ids),
            )
            .order_by(IdentityTombstone.id.desc())
        ).all():
            tombstones_by_id.setdefault(row.user_id, []).append(row)
    receipts_by_uid = {
        row.event_uid: row
        for row in session.scalars(
            select(OracleReceipt).where(
                OracleReceipt.event_uid.in_(
                    [incoming.event_uid for incoming in pending_events]
                )
            )
        ).all()
    }
    # Receipts from a removed or unlinked board on the same terminal are
    # sibling duplicates too (queries only when such a receipt exists).
    foreign_receipt_owners = {
        row.connector_id for row in receipts_by_uid.values()
        if row.connector_id != connector.id and row.connector_id not in receipt_partners
    }
    if foreign_receipt_owners:
        from zk_add.redundancy import former_terminal_siblings

        receipt_partners = receipt_partners | former_terminal_siblings(
            session, connector, foreign_receipt_owners)

    identity_resolution_cache: dict[str, IdentityConflictResolution | None] = {}
    pending_rows: list[
        tuple[AttendanceEvent, OracleReceipt | None, bool, bool, bool]
    ] = []
    for incoming in pending_events:
        plausible_device_time = attendance_device_time_is_plausible(
            incoming.device_event_time,
            incoming.captured_at,
        )
        parsed = parse_machine_name(incoming.raw_name)
        source_attested = bool(
            incoming.raw_event.get("reconciliation_source")
            == "VERIFIED_TERMINAL_SOURCE"
        )
        active_user = users_by_id.get(incoming.user_id)
        user = active_user
        captured_cnic_matches_user = bool(
            parsed.cnic and active_user and active_user.cnic_lookup_hash
            and cnic_lookup(parsed.cnic) == active_user.cnic_lookup_hash
            and active_user.identity_conflict_code is None
        )
        live_synced_user = bool(
            active_user and incoming.source in {"LIVE", "LIVE_POLL"}
            and active_user.identity_conflict_code is None
            and (not parsed.display_name or parsed.display_name.casefold() == active_user.display_name.casefold())
            and zkt.snapshot_complete and zkt.identity_snapshot_stable
            and zkt.confirmed_serial == zkt.serial
            and zkt.identity_snapshot_observed_at
            and zkt.last_identity_change_at
            and active_user.snapshot_revision == zkt.identity_snapshot_revision
            and timedelta(0) <= ensure_utc(incoming.captured_at) - ensure_utc(incoming.device_event_time)
                <= AUTO_SYNC_LIVE_EVENT_AGE
            and ensure_utc(incoming.device_event_time) >= ensure_utc(zkt.last_identity_change_at)
            and ensure_utc(zkt.identity_snapshot_observed_at) >= ensure_utc(incoming.captured_at)
            and (not parsed.cnic or captured_cnic_matches_user)
        )
        # A terminal user ID can be reused. A UID mismatch is accepted only
        # when the captured CNIC agrees with the synced roster or a later
        # complete snapshot proves continuous identity across a live punch.
        if (
            user is not None
            and not (captured_cnic_matches_user or live_synced_user)
            and (
                (not incoming.uid and not source_attested)
                or not user.uid
                    or (incoming.uid and not secrets.compare_digest(incoming.uid, user.uid))
                or (
                    incoming.terminal_identity_fingerprint
                    and user.terminal_identity_fingerprint
                    and not secrets.compare_digest(
                        incoming.terminal_identity_fingerprint,
                        user.terminal_identity_fingerprint,
                    )
                )
            )
        ):
            user = None
        tombstone = None
        if user is None and incoming.uid:
            matching_tombstones = [
                candidate
                for candidate in tombstones_by_id.get(incoming.user_id, [])
                if candidate.uid
                and secrets.compare_digest(candidate.uid, incoming.uid)
            ]
            if len(matching_tombstones) == 1:
                tombstone = matching_tombstones[0]
        identity_resolution = None
        # The terminal row whose roster supplied the user: the main device's
        # row for a backup's fallback user, otherwise this board's own.
        roster_zkt = roster_zkt_by_user.get(user.user_id, zkt) if user is not None else zkt
        if user and user.identity_conflict_code and user.cnic_lookup_hash:
            lookup = user.cnic_lookup_hash
            if lookup not in identity_resolution_cache:
                identity_resolution_cache[lookup] = valid_resolution_for_user(
                    session, zkt=roster_zkt, user=user
                )
            identity_resolution = identity_resolution_cache[lookup]
        usable_user_identity = bool(
            user and (user.identity_conflict_code is None or identity_resolution is not None
                      or captured_cnic_matches_user or live_synced_user)
        )
        snapshot_verified = bool(
            roster_zkt.identity_snapshot_stable
            and roster_zkt.identity_snapshot_id
            and roster_zkt.identity_snapshot_observed_at
            and (
                live_synced_user
                or captured_cnic_matches_user
                or ensure_utc(roster_zkt.identity_snapshot_observed_at)
                >= ensure_utc(incoming.captured_at)
                - timedelta(seconds=settings.identity_snapshot_capture_tolerance_seconds)
            )
        )
        if settings.identity_snapshot_gate_enabled and not snapshot_verified:
            usable_user_identity = False
        cnic = (
            decrypt_cnic(user.cnic_encrypted)
            if usable_user_identity and user
            else (parsed.cnic if user is None and active_user is None else None)
        )
        if settings.identity_snapshot_gate_enabled and not snapshot_verified:
            cnic = None
        display_name = user.display_name if user else parsed.display_name or incoming.raw_name
        cnic_encrypted = user.cnic_encrypted if usable_user_identity and user else encrypt_cnic(cnic)
        cnic_hash = user.cnic_lookup_hash if usable_user_identity and user else cnic_lookup(cnic)
        cnic_last4 = (
            user.cnic_last4
            if usable_user_identity and user
            else (cnic[-4:] if cnic else None)
        )
        shift_worker = user.shift_worker if user else parsed.shift_worker
        if not cnic and tombstone is not None:
            cnic_encrypted = tombstone.cnic_encrypted
            cnic_hash = tombstone.cnic_lookup_hash
            cnic_last4 = tombstone.cnic_last4
            cnic = decrypt_cnic(tombstone.cnic_encrypted)
            display_name = decrypt_text(tombstone.display_name_encrypted) or display_name
            shift_worker = tombstone.shift_worker
        historical = incoming.source not in {"LIVE", "LIVE_POLL"}
        effective_terminal_serial, terminal_serial_source = trusted_capture_terminal_serial(
            zkt=zkt,
            source=incoming.source,
            supplied_serial=incoming.terminal_serial,
            captured_at=incoming.captured_at,
        )
        other_terminal = of_other_terminal(zkt, effective_terminal_serial, incoming.captured_at)
        namespace_mismatch = other_terminal or bool(
            effective_terminal_serial and effective_terminal_serial != zkt.serial
        )
        captured_cnic_conflict = bool(
            parsed.cnic and active_user and active_user.cnic_lookup_hash
            and cnic_lookup(parsed.cnic) != active_user.cnic_lookup_hash
        )
        # A newer list is on its way: by its number alone the punch may be somebody else's.
        list_outdated = bool((user or tombstone) and not parsed.cnic and list_awaited(roster_zkt))
        provenance_blocked = namespace_mismatch or captured_cnic_conflict or list_outdated or (
            historical
            and not historical_identity_is_supported(
                serial=effective_terminal_serial,
                bound_serial=zkt.serial,
                confirmed_serial=zkt.confirmed_serial,
                uid=incoming.uid,
                expected_uid=user.uid if user else None,
                fingerprint=incoming.terminal_identity_fingerprint,
                expected_fingerprint=user.terminal_identity_fingerprint if user else None,
                event_time=incoming.device_event_time,
                continuity_started=roster_zkt.last_identity_change_at,
                snapshot_observed=roster_zkt.identity_snapshot_observed_at,
                snapshot_stable=snapshot_verified,
                tolerance_seconds=settings.identity_snapshot_capture_tolerance_seconds,
                allow_user_id_only=source_attested,
                expected_user_id=user.user_id if user else None,
            )
        )
        if provenance_blocked:
            # Keep the raw row, but never attach a current person or tombstone
            # merely because a historical user ID/UID was reused.
            cnic = cnic_encrypted = cnic_hash = cnic_last4 = None
            user = tombstone = identity_resolution = None
            display_name = parsed.display_name or incoming.raw_name
            snapshot_verified = False
            shift_worker = False
        receipt = receipts_by_uid.get(incoming.event_uid)
        receipt_matches_connector = bool(
            receipt is not None and receipt.connector_id == connector.id
        )
        # A -DUP sibling reads the same terminal, so it may report Oracle
        # acceptance of the same punch first. That is a duplicate, not a
        # foreign receipt: it is kept but not applied, and raises nothing.
        sibling_receipt = bool(
            receipt is not None and receipt.connector_id in receipt_partners
        )
        if receipt is not None and not receipt_matches_connector and not sibling_receipt:
            upsert_alert(
                session,
                connector,
                code="ORACLE_RECEIPT_CONNECTOR_MISMATCH",
                severity="HIGH",
                message=(
                    "A device reported Oracle acceptance for an event owned by another "
                    "connector; the receipt was not applied."
                ),
                details={"event_uid_prefix": incoming.event_uid[:12]},
            )
        if not plausible_device_time:
            upsert_alert(
                session,
                connector,
                code="ATTENDANCE_TIMESTAMP_QUARANTINED",
                severity="HIGH",
                message=(
                    "ADD preserved a terminal record with an impossible attendance "
                    "timestamp and excluded it from normal Oracle delivery."
                ),
                details={"event_uid_prefix": incoming.event_uid[:12]},
            )
        raw_event = sanitize_raw_event(incoming.raw_event)
        if terminal_serial_source == "VERIFIED_CONNECTOR_BINDING":
            raw_event = {
                **raw_event,
                "terminal_provenance": "VERIFIED_CONNECTOR_BINDING",
            }
        # A backup punch resolved from its main device's roster records that
        # roster (terminal row and snapshot) as its provenance. If it still
        # ends up held, it keeps no pointer into the main's roster, so a later
        # repair re-anchors it on this board's own roster like any held punch.
        row_user = user
        row_snapshot_id = roster_zkt.identity_snapshot_id if snapshot_verified else None
        if user is not None and roster_zkt is not zkt:
            if usable_user_identity and cnic and not provenance_blocked:
                raw_event = {**raw_event, "identity_roster_zkt_id": roster_zkt.id}
            else:
                row_user = None
                row_snapshot_id = None
        row = AttendanceEvent(
            event_uid=incoming.event_uid,
            connector_id=connector.id,
            zkt_device_id=zkt.id,
            device_user_id=(
                row_user.id if row_user else (tombstone.device_user_id if tombstone else None)
            ),
            identity_resolution_id=(
                identity_resolution.id if identity_resolution is not None else None
            ),
            identity_snapshot_id=row_snapshot_id,
            identity_terminal_fingerprint=(
                (
                    incoming.terminal_identity_fingerprint
                    or user.terminal_identity_fingerprint
                )
                if usable_user_identity and user
                else incoming.terminal_identity_fingerprint
            ),
            identity_resolution_status=(
                "BLOCKED_PROVENANCE"
                if provenance_blocked
                else "RESOLVED"
                if cnic
                else (
                    "WAITING_FOR_SNAPSHOT"
                    if settings.identity_snapshot_gate_enabled and not snapshot_verified
                    else "BLOCKED_IDENTITY"
                )
            ),
            manual_release_required=bool(provenance_blocked or not cnic),
            captured_cnic_lookup_hash=cnic_lookup(parsed.cnic),
            identity_resolved_at=utc_now() if cnic else None,
            device_serial=effective_terminal_serial or (
                None if historical or other_terminal else zkt.serial
            ),
            uid=incoming.uid,
            user_id=incoming.user_id,
            display_name=display_name,
            cnic_encrypted=cnic_encrypted,
            cnic_lookup_hash=cnic_hash,
            cnic_last4=cnic_last4,
            device_event_time=ensure_utc(incoming.device_event_time),
            captured_at=ensure_utc(incoming.captured_at),
            source=incoming.source,
            status=None if incoming.status is None else str(incoming.status),
            punch=None if incoming.punch is None else str(incoming.punch),
            raw_punch=incoming.raw_punch or shift_worker,
            clock_drift_seconds=incoming.clock_drift_seconds,
            clock_quality=(
                incoming.clock_quality if plausible_device_time else "INVALID"
            ),
            boot_id=incoming.boot_id,
            sequence=incoming.sequence,
            raw_event=raw_event,
            ords_status=(
                "QUARANTINED_INVALID_DEVICE_TIME"
                if not plausible_device_time
                else (
                    "FIRMWARE_RECEIPT_UNVERIFIED"
                    if receipt_matches_connector
                    else ("PENDING" if cnic else "BLOCKED_IDENTITY")
                )
            ),
            oracle_confirmed_at=None,
            oracle_confirmation_path=None,
        )
        session.add(row)
        pending_rows.append(
            (row, receipt, receipt_matches_connector, bool(cnic), plausible_device_time)
        )
        accepted.append(incoming.event_uid)

    # Assign all attendance IDs in one flush. The previous per-event
    # SELECT/flush loop made a 100-event firmware batch exceed its ACK timeout
    # and stalled the device's durable outbox.
    session.flush()
    for row, receipt, receipt_matches_connector, has_cnic, plausible_device_time in pending_rows:
        if not plausible_device_time:
            if receipt_matches_connector:
                assert receipt is not None
                receipt.attendance_event_id = row.id
                row.oracle_confirmed_at = receipt.oracle_observed_at
                row.oracle_confirmation_path = receipt.confirmation_path
            continue
        if receipt_matches_connector:
            assert receipt is not None
            receipt.attendance_event_id = row.id
            session.add(
                OrdsOutbox(
                    attendance_event_id=row.id,
                    delivery_type=(
                        "FULL_HISTORY"
                        if row.source == "FULL_HISTORY"
                        else (
                            "CURRENT_RECONCILE"
                            if row.source in {"CURRENT_RECONCILE", "DUMP_RECONNECT", "DUMP_STARTUP", "RECONCILE_15M"}
                            else "LIVE"
                        )
                    ),
                    status="FIRMWARE_RECEIPT_UNVERIFIED",
                )
            )
        elif (
            not has_cnic and row.source == "CURRENT_RECONCILE"
            and not defer_synced_identity_release
        ):
            # A roster change elsewhere on the terminal may have made the
            # global continuity check conservative. Retained per-user proof
            # can already cover this exact punch; use it now instead of
            # waiting for another snapshot or the maintenance sweep.
            user = users_by_id.get(row.user_id)
            if user is not None:
                release_synced_cnic_attendance_event(
                    session, zkt=zkt, user=user, row=row
                )
        elif has_cnic:
            session.add(
                OrdsOutbox(
                    attendance_event_id=row.id,
                    delivery_type=(
                        "FULL_HISTORY"
                        if row.source == "FULL_HISTORY"
                        else (
                            "CURRENT_RECONCILE"
                            if row.source in {"CURRENT_RECONCILE", "DUMP_RECONNECT", "DUMP_STARTUP", "RECONCILE_15M"}
                            else "LIVE"
                        )
                    ),
                    status="PENDING",
                )
            )
    # Persist the corresponding Oracle outbox rows in one second flush so the
    # whole firmware message is durable before its websocket acknowledgement.
    session.flush()
    if connector.connected and zkt.online and any(
        row.source in {"LIVE", "LIVE_POLL"}
        and row.ords_status == "BLOCKED_IDENTITY"
        and row.clock_quality == "OK"
        and row.captured_cnic_lookup_hash is None
        and (candidate := users_by_id.get(row.user_id)) is not None
        and candidate.cnic_lookup_hash is not None
        and candidate.identity_conflict_code is None
        for row, _, _, _, _ in pending_rows
    ):
        now = utc_now()
        recent_refresh = session.scalar(select(DeviceCommand.id).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.command_type == "REFRESH_USERS",
            DeviceCommand.created_at >= now - timedelta(minutes=5),
        ).limit(1))
        active_write = session.scalar(select(DeviceCommand.id).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.command_type.in_(MUTATING_COMMANDS),
            DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
        ).limit(1))
        # A board removed or switched off while its socket is still open keeps
        # its punches, but gets no new commands (create_command would refuse
        # NOT_IN_SERVICE and fail the whole batch).
        from zk_add.redundancy import in_service

        if recent_refresh is None and active_write is None and in_service(connector):
            create_command(
                session, connector=connector, command_type="REFRESH_USERS",
                payload={}, expected_state={}, desired_state={},
                idempotency_key=f"auto-identity-sync:{connector.id}:{int(now.timestamp()) // 300}",
                actor="system:attendance-identity", expires_in_seconds=user_refresh_timeout_seconds(connector),
            )
    return accepted, duplicates


def record_oracle_receipts(
    session: Session,
    *,
    connector: Connector,
    batch: OracleReceiptBatchRequest,
) -> tuple[int, int, int]:
    """Persist device-observed Oracle acknowledgements before replying to firmware.

    Receipts are independent of attendance arrival order.  A receipt that reaches
    ADD before its attendance batch is retained and applied by ``ingest_attendance``
    when that immutable event later arrives.

    A -DUP sibling (zk_add.redundancy) reads the same terminal, so its punches
    carry the same event_uid. Its receipt for an event another member of the
    group owns is a sibling duplicate: not applied, not rejected (the board must
    not keep retrying it) and no alert. When the owner reports the event that a
    sibling's receipt already names, the receipt moves to the owner and applies.
    Sibling duplicates are not counted in the returned tuple.
    """
    from zk_add.redundancy import former_terminal_siblings, lock_group_ingest, partner_ids

    lock_group_ingest(session, connector)
    observed_at = ensure_utc(batch.oracle_observed_at)
    now = utc_now()
    applied = 0
    awaiting_event = 0
    rejected = 0
    event_uids = list(batch.event_uids)
    receipts_by_uid = {
        row.event_uid: row
        for row in session.scalars(
            select(OracleReceipt).where(OracleReceipt.event_uid.in_(event_uids))
        ).all()
    }
    events_by_uid = {
        row.event_uid: row
        for row in session.scalars(
            select(AttendanceEvent).where(AttendanceEvent.event_uid.in_(event_uids))
        ).all()
    }
    owned_event_ids = [
        row.id for row in events_by_uid.values() if row.connector_id == connector.id
    ]
    from zk_add.models import ZktOracleIntent
    # Resolve the sticky route before mutating the batch. Per-event queries
    # would autoflush each newly preserved receipt and defeat batched custody.
    zkt_content_event_ids = set(session.scalars(select(ZktOracleIntent.attendance_event_id).where(
        ZktOracleIntent.attendance_event_id.in_(owned_event_ids)
    )).all()) if owned_event_ids else set()
    outboxes_by_event_id = (
        {
            row.attendance_event_id: row
            for row in session.scalars(
                select(OrdsOutbox).where(
                    OrdsOutbox.attendance_event_id.in_(owned_event_ids)
                )
            ).all()
        }
        if owned_event_ids
        else {}
    )

    partners = partner_ids(session, connector)
    # A removed or unlinked board that read the same terminal (for example the
    # main device whose backup took over) owns punches this board saw too.
    foreign_owners = {
        row.connector_id
        for rows in (receipts_by_uid.values(), events_by_uid.values())
        for row in rows
        if row.connector_id != connector.id and row.connector_id not in partners
    }
    if foreign_owners:
        partners = partners | former_terminal_siblings(session, connector, foreign_owners)
    for event_uid in batch.event_uids:
        receipt = receipts_by_uid.get(event_uid)
        event = events_by_uid.get(event_uid)
        foreign_receipt = receipt is not None and receipt.connector_id != connector.id
        foreign_event = event is not None and event.connector_id != connector.id
        if (foreign_receipt or foreign_event) and partners and (
            not foreign_receipt or receipt.connector_id in partners
        ) and (not foreign_event or event.connector_id in partners):
            if foreign_event or event is None:
                continue  # sibling duplicate: the owning board settles this event
            receipt.connector_id = connector.id  # the owner confirms what its sibling saw
            foreign_receipt = False
        if foreign_receipt or foreign_event:
            rejected += 1
            upsert_alert(
                session,
                connector,
                code="ORACLE_RECEIPT_CONNECTOR_MISMATCH",
                severity="HIGH",
                message=(
                    "A device reported Oracle acceptance for an event owned by another "
                    "connector; the receipt was not applied."
                ),
                details={"event_uid_prefix": event_uid[:12]},
            )
            continue
        if receipt is None:
            receipt = OracleReceipt(
                event_uid=event_uid,
                connector_id=connector.id,
                confirmation_path=batch.confirmation_path,
                oracle_observed_at=observed_at,
                first_received_at=now,
                last_received_at=now,
                observation_count=1,
            )
            session.add(receipt)
            receipts_by_uid[event_uid] = receipt
        else:
            receipt.last_received_at = now
            receipt.observation_count += 1
            receipt.oracle_observed_at = max(
                ensure_utc(receipt.oracle_observed_at), observed_at
            )
            if ORACLE_CONFIRMATION_PATH_PRIORITY[batch.confirmation_path] >= (
                ORACLE_CONFIRMATION_PATH_PRIORITY.get(receipt.confirmation_path, 0)
            ):
                receipt.confirmation_path = batch.confirmation_path

        if event is None:
            awaiting_event += 1
            continue

        receipt.attendance_event_id = event.id
        from zk_add.attendance_manual_guard import generic_confirmation_allowed
        if not generic_confirmation_allowed(session, event, zkt_content_event_ids=zkt_content_event_ids):
            # Keep the receipt itself as evidence, without changing the held
            # record or replacing the manual delivery's content verification.
            awaiting_event += 1
            continue
        outbox = outboxes_by_event_id.get(event.id)
        if outbox is None:
            outbox = OrdsOutbox(attendance_event_id=event.id)
            session.add(outbox)
            outboxes_by_event_id[event.id] = outbox
        if outbox.status not in {
            "ACKED",
            "ACKED_CHECK",
            "MEMBERSHIP_REVERIFYING",
            "MEMBERSHIP_REVERIFY_RETRY",
        }:
            event.ords_status = "FIRMWARE_RECEIPT_UNVERIFIED"
            event.oracle_confirmed_at = None
            event.oracle_confirmation_path = None
            outbox.status = "FIRMWARE_RECEIPT_UNVERIFIED"
            outbox.acknowledged_at = None
            outbox.next_attempt_at = None
            outbox.last_error = None
        applied += 1

    # One flush makes the complete receipt batch durable before the websocket
    # acknowledgement while avoiding the previous per-event flush/query loop.
    session.flush()
    remaining_failure = session.scalar(
        select(OrdsOutbox.id)
        .join(AttendanceEvent, AttendanceEvent.id == OrdsOutbox.attendance_event_id)
        .where(
            AttendanceEvent.connector_id == connector.id,
            OrdsOutbox.status.in_(
                [
                    "PENDING",
                    "FAILED_RETRYABLE",
                    "IN_FLIGHT",
                    "ACKED_FIRMWARE",
                    "FIRMWARE_RECEIPT_UNVERIFIED",
                    "FIRMWARE_RECEIPT_VERIFYING",
                ]
            ),
        )
        .limit(1)
    )
    if remaining_failure is None:
        resolve_alert(session, connector, code="ORDS_DELIVERY_FAILED")
    if rejected == 0:
        resolve_alert(session, connector, code="ORACLE_RECEIPT_CONNECTOR_MISMATCH")
    return applied, awaiting_event, rejected


def sanitize_raw_event(value: dict) -> dict:
    return redact_context(value, extra_blocked={"name", "raw_name"})


def oracle_payload(connector: Connector, zkt: ZKTDevice, row: AttendanceEvent, cnic: str) -> dict:
    capture_type = row.source
    if capture_type == "RECONCILE_15M":
        capture_type = "DUMP_RECONNECT"
    elif capture_type not in ORACLE_ALLOWED_CAPTURE_TYPES:
        capture_type = "MANUAL_REPROCESS"
    if row.clock_quality == "OK":
        trust_status = (
            "TRUSTED_LIVE"
            if capture_type in {"LIVE", "LIVE_POLL"}
            else "BACKFILL_ACCEPTED_CLOCK_OK"
        )
    else:
        trust_status = "SUSPECT_DEVICE_TIME"
    return {
        "event_uid": row.event_uid,
        "zone_id": connector.zone_id,
        "zone_name": connector.zone_name,
        "device_id": connector.device_id,
        "device_serial": zkt.serial or "unknown",
        "user_id": row.user_id,
        "employee_name": row.display_name,
        "cnic": cnic,
        "timestamp": ensure_utc(row.device_event_time).isoformat().replace("+00:00", "Z"),
        "status": row.status,
        "punch": row.punch,
        "raw_punch": "T" if row.raw_punch else "F",
        "capturetype": capture_type,
        "trust_status": trust_status,
        "clockdiff": row.clock_drift_seconds,
    }


def ingest_logs(session: Session, *, connector: Connector, logs: list) -> int:
    from zk_add.reconciliation import apply_reconciliation_device_fault

    accepted = 0
    for incoming in logs[:500]:
        if session.scalar(
            select(DeviceLog).where(
                DeviceLog.connector_id == connector.id,
                DeviceLog.boot_id == incoming.boot_id,
                DeviceLog.sequence == incoming.sequence,
            )
        ):
            continue
        context = redact_context(incoming.context)
        session.add(
            DeviceLog(
                connector_id=connector.id,
                boot_id=incoming.boot_id,
                sequence=incoming.sequence,
                level=incoming.level,
                subsystem=incoming.subsystem[:80],
                code=(incoming.code or "")[:120] or None,
                # Kept as the device wrote it: the device drawer shows this
                # line to a signed-in operator, who is no longer denied a CNIC.
                message=incoming.message[:4000],
                context=context,
                device_time=incoming.device_time,
            )
        )
        apply_reconciliation_device_fault(
            session,
            connector=connector,
            code=incoming.code,
        )
        accepted += 1
    return accepted


def redact_context(value: dict, *, extra_blocked: set[str] | None = None) -> dict:
    blocked = {
        "password",
        "token",
        "secret",
        "comm_key",
        "cnic",
        "authorization",
        "wifi_password",
        "ords_password",
        "zkt_comm_key",
        "bootstrap_secret",
        "device_token",
    } | (extra_blocked or set())

    def sensitive(key: str) -> bool:
        normalized = key.lower()
        return normalized in blocked or normalized.endswith(
            ("_password", "_secret", "_token", "_comm_key")
        )

    def redact(item: object, key: str = "") -> object:
        if sensitive(key):
            return "[REDACTED]"
        if isinstance(item, dict):
            return {str(child): redact(value, str(child)) for child, value in item.items()}
        if isinstance(item, list):
            return [redact(child) for child in item]
        return item

    return {str(key): redact(item, str(key)) for key, item in value.items()}


def user_refresh_timeout_seconds(connector: Connector) -> int:
    """Allow two serialized HIK inventory scans plus polling/transport overhead."""
    if connector.firmware_family != "hikvision":
        return 120
    count = connector.zkt_device.user_count if connector.zkt_device else 0
    pages = (max(0, count or 0) + 19) // 20
    return max(600, min(3600, pages * 2 * 15 + 120))


def create_command(
    session: Session,
    *,
    connector: Connector,
    command_type: str,
    payload: dict,
    expected_state: dict,
    desired_state: dict,
    idempotency_key: str,
    actor: str,
    expires_in_seconds: int | None = 300,
    owning_user_deletion_job_id: int | None = None,
    command_id: str | None = None,
) -> DeviceCommand:
    existing = session.scalar(
        select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.idempotency_key == idempotency_key,
        )
    )
    if existing:
        return existing
    # Removed boards take no requests; a -DUP backup never writes to the
    # terminal (409 NOT_IN_SERVICE / BACKUP_READ_ONLY / GROUPED_TERMINAL_KEY).
    from zk_add.redundancy import require_command_allowed

    require_command_allowed(connector, command_type, payload)
    if (
        command_type in MUTATING_COMMANDS
        and connector.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
    ):
        raise ValueError("This connector is quarantined because its ZKT serial is duplicated.")
    if command_type in MUTATING_COMMANDS:
        active_job = session.scalar(
            select(UserDeletionJob).where(
                UserDeletionJob.connector_id == connector.id,
                UserDeletionJob.status.in_(ACTIVE_USER_DELETION_JOB_STATES),
            )
        )
        if active_job and active_job.id != owning_user_deletion_job_id:
            raise ValueError(
                f"Device already has active user deletion job {active_job.job_id}."
            )
        active = session.scalar(
            select(DeviceCommand).where(
                DeviceCommand.connector_id == connector.id,
                DeviceCommand.command_type.in_(MUTATING_COMMANDS),
                DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
            )
        )
        if active:
            raise ValueError(f"Device already has active command {active.command_id}.")
    now = utc_now()
    zkt = connector.zkt_device
    if not connector.connected:
        initial_status = "WAITING_FOR_DEVICE"
    elif command_type != "APPLY_CONFIG" and command_type in MUTATING_COMMANDS and zkt and (
        not zkt.online or zkt.connection_state in {"FLAPPING", "RETRY_WAIT", "OFFLINE"}
    ):
        initial_status = "WAITING_FOR_ZKT"
    else:
        initial_status = "QUEUED"
    command = DeviceCommand(
        command_id=command_id or str(uuid4()),
        connector_id=connector.id,
        command_type=command_type,
        payload_encrypted=encrypt_json(payload),
        expected_state_encrypted=encrypt_json(expected_state),
        desired_state_encrypted=encrypt_json(desired_state),
        payload_summary=command_payload_summary(payload),
        idempotency_key=idempotency_key,
        actor=actor,
        status=initial_status,
        expires_at=None
        if expires_in_seconds is None
        else now + timedelta(seconds=expires_in_seconds),
    )
    session.add(command)
    session.flush()
    session.add(DeviceCommandEvent(command_id=command.id, status=initial_status, details={}))
    append_audit(
        session,
        actor=actor,
        action=f"COMMAND_{command_type}_QUEUED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome=initial_status,
        after={"command_id": command.command_id},
    )
    return command


# Kept on the dashboard with a user update, never sent to the device: the CNIC
# being replaced and what to do with its past attendance (docs/cnic-change.md).
DASHBOARD_ONLY_DESIRED_KEYS = frozenset({"previous_cnic", "past_attendance"})


def serialize_command(command: DeviceCommand) -> dict:
    if command.status == "CANCEL_REQUESTED":
        return {
            "schema_version": "2",
            "type": "command_cancel",
            "command_id": command.command_id,
        }
    return {
        "schema_version": "2",
        "type": "command",
        "command_id": command.command_id,
        "command_type": command.command_type,
        "payload": decrypt_json(command.payload_encrypted),
        "expected_state": decrypt_json(command.expected_state_encrypted),
        "desired_state": {
            key: value
            for key, value in decrypt_json(command.desired_state_encrypted).items()
            if key not in DASHBOARD_ONLY_DESIRED_KEYS
        },
        "created_at": ensure_utc(command.created_at).isoformat(),
        "expires_at": ensure_utc(command.expires_at).isoformat() if command.expires_at else None,
        "expires_epoch": int(ensure_utc(command.expires_at).timestamp()) if command.expires_at else 0,
    }


def command_payload_summary(payload: dict) -> dict:
    allowed = {"user_key", "uid", "user_id", "lease_id", "duration_seconds", "reason"}
    return {key: value for key, value in payload.items() if key in allowed}


def user_profile_is_writable(connector: Connector, zkt: ZKTDevice) -> bool:
    if connector.firmware_family == "hikvision" and zkt.certification_state == "PROFILE_EXCEPTION":
        from zk_add.hikvision_write_exception import active
        return active(connector, zkt)
    return zkt.certification_state == "CERTIFIED" or (
        connector.firmware_family == "hikvision" and zkt.certification_state == "PROFILE_PILOT"
    )


def require_writable_user_profile(connector: Connector, capability: str) -> ZKTDevice:
    from zk_add.redundancy import require_terminal_writer

    require_terminal_writer(connector)
    zkt = connector.zkt_device
    if zkt is None:
        raise ValueError("No assigned ZKT device.")
    if connector.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL":
        raise ValueError("This connector is quarantined because its ZKT serial is duplicated.")
    if not user_profile_is_writable(connector, zkt) or not zkt.capability_profile.get(
        capability, False
    ):
        reason = zkt.writes_disabled_reason or "DEVICE_NOT_WRITE_CERTIFIED"
        raise ValueError(f"This terminal is read-only ({reason}).")
    if not zkt.snapshot_complete:
        raise ValueError("A complete fresh user snapshot is required before user mutation.")
    return zkt


def ensure_no_active_user_operation(
    session: Session, *, zkt: ZKTDevice, user: DeviceUser | None = None
) -> None:
    lease_statement = select(TemporaryAdminLease).where(
        TemporaryAdminLease.zkt_device_id == zkt.id,
        TemporaryAdminLease.state.in_(
            ["REQUESTED", "GRANTING", "ACTIVE", "REVOKING", "OVERDUE"]
        ),
    )
    if user is not None:
        lease_statement = lease_statement.where(TemporaryAdminLease.device_user_id == user.id)
    if session.scalar(lease_statement):
        raise ValueError("An enrollment administrator lease is active for this user/device.")


def lock_zkt_user_registry(session: Session, *, zkt: ZKTDevice) -> None:
    """Serialize identity reservations for one terminal inside the transaction.

    PostgreSQL honors ``FOR UPDATE`` while SQLite safely ignores it in unit
    tests.  This closes the race where two concurrent ADD requests could both
    pass the CNIC/UID checks before either pending user became visible.
    """

    session.scalar(
        select(ZKTDevice.id).where(ZKTDevice.id == zkt.id).with_for_update()
    )


def find_terminal_cnic_claims(
    session: Session,
    *,
    zkt: ZKTDevice,
    lookup: str | None,
    exclude_user_id: int | None = None,
) -> list[DeviceUser]:
    if lookup is None:
        return []
    statement = select(DeviceUser).where(
        DeviceUser.zkt_device_id == zkt.id,
        DeviceUser.cnic_lookup_hash == lookup,
        DeviceUser.lifecycle_state.in_(["ACTIVE", "PENDING"]),
    )
    if exclude_user_id is not None:
        statement = statement.where(DeviceUser.id != exclude_user_id)
    return list(
        session.scalars(
            statement.order_by(DeviceUser.lifecycle_state.asc(), DeviceUser.user_id.asc())
        ).all()
    )


def duplicate_cnic_message(claims: list[DeviceUser]) -> str:
    """Return an actionable, non-PII explanation of an exact CNIC match."""

    active = [row for row in claims if row.lifecycle_state == "ACTIVE"]
    pending = [row for row in claims if row.lifecycle_state == "PENDING"]

    def users(rows: list[DeviceUser]) -> str:
        shown = ", ".join(row.user_id for row in rows[:5])
        more = f" (+{len(rows) - 5} more)" if len(rows) > 5 else ""
        return f"{'user' if len(rows) == 1 else 'users'} {shown}{more}"

    if active:
        message = f"This CNIC is already on {users(active)} on this machine."
        if pending:
            message += f" It is also being added for {users(pending)}."
        return message + " Check the number you typed, or correct the other user first."
    return (
        f"This CNIC is being added for {users(pending)} on this machine right now. "
        "Wait until that is finished, or cancel it, then try again."
    )


def terminal_fingerprint_preconditions(user: DeviceUser) -> dict[str, str]:
    """Return opaque raw-record checks when the connector supplied them.

    Old ZKT models can contain non-UTF-8 bytes in a user ID. Their JSON-safe
    representation is intentionally lossy, so using that representation as a
    terminal precondition would reject the correct UID. New Zone Lite firmware
    supplies keyed fingerprints over the exact raw identifier and state bytes.
    """

    identity = user.terminal_identity_fingerprint
    state = user.terminal_state_fingerprint
    if ("?" in user.user_id or "\ufffd" in user.user_id) and not (identity and state):
        raise ValueError(
            "This legacy terminal user ID contains malformed bytes. Refresh users with "
            "the current Zone Lite firmware before editing this record."
        )
    result: dict[str, str] = {}
    if identity:
        result["terminal_identity_fingerprint"] = identity
    if state:
        result["terminal_state_fingerprint"] = state
    return result


def apply_verified_terminal_fingerprints(user: DeviceUser, result: dict) -> None:
    mappings = {
        "verified_terminal_identity_fingerprint": "terminal_identity_fingerprint",
        "verified_terminal_state_fingerprint": "terminal_state_fingerprint",
    }
    for result_key, attribute in mappings.items():
        value = result.get(result_key)
        if isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value):
            setattr(user, attribute, value)


def allocate_device_identifiers(
    session: Session, *, zkt: ZKTDevice, user_id_override: str | None,
    reuse: DeviceUser | None = None,
) -> tuple[str, str]:
    rows = [row for row in session.scalars(
        select(DeviceUser).where(DeviceUser.zkt_device_id == zkt.id)
    ).all() if row is not reuse]
    if zkt.connector.firmware_family == "hikvision":
        # Hikvision has one string employee number, not a second 16-bit ZKT UID.
        # Include tombstones and failed reservations so identifiers are never
        # automatically reassigned to a different identity.
        used = {row.user_id for row in rows}
        if user_id_override is not None:
            employee = user_id_override
        else:
            employee = str(max((int(value) for value in used
                                if value.isascii() and value.isdigit()), default=0) + 1)
        if (not employee.isascii() or not employee.isdigit() or len(employee) > 32):
            raise ValueError("Hikvision employee numbers require 1–32 ASCII digits.")
        if employee in used:
            raise ValueError("That employee/user ID has already been used on this terminal.")
        if zkt.user_count is not None and zkt.user_count >= 3000:
            raise ValueError("The qualified Hikvision profile capacity has been reached.")
        return employee, employee
    if user_id_override is not None and len(user_id_override) > 24:
        raise ValueError("ZKT employee/user IDs cannot exceed 24 characters.")
    used_uids = {int(row.uid) for row in rows if row.uid.isdigit()}
    uid = max(used_uids, default=0) + 1
    if uid > 65535:
        raise ValueError("The terminal has no never-used 16-bit UID remaining.")
    used_user_ids = {row.user_id for row in rows}
    if user_id_override:
        if user_id_override in used_user_ids:
            raise ValueError("That employee/user ID has already been used on this terminal.")
        user_id = user_id_override
    else:
        numeric_ids = [int(value) for value in used_user_ids if value.isdigit()]
        user_id = str(max(numeric_ids, default=0) + 1)
        while user_id in used_user_ids:
            user_id = str(int(user_id) + 1)
    if zkt.user_count is not None and zkt.user_count >= 65535:
        raise ValueError("The terminal user capacity has been reached.")
    return str(uid), user_id


def find_user_by_key(session: Session, *, zkt: ZKTDevice, user_key: str) -> DeviceUser | None:
    return session.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_key == user_key,
        )
    )


def find_idempotent_user_command(
    session: Session,
    *,
    connector: Connector,
    idempotency_key: str,
    command_type: str,
) -> tuple[DeviceUser | None, DeviceCommand] | None:
    command = session.scalar(
        select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.idempotency_key == idempotency_key,
        )
    )
    if command is None:
        return None
    if command.command_type != command_type:
        raise ValueError("That idempotency key was already used for another operation.")
    payload = decrypt_json(command.payload_encrypted)
    user = session.scalar(
        select(DeviceUser).where(DeviceUser.user_key == payload.get("user_key"))
    )
    return user, command


def create_device_user_command(
    session: Session,
    *,
    connector: Connector,
    display_name: str,
    cnic: str,
    shift_worker: bool,
    user_id_override: str | None,
    idempotency_key: str,
    actor: str,
) -> tuple[DeviceUser, DeviceCommand]:
    replay = find_idempotent_user_command(
        session,
        connector=connector,
        idempotency_key=idempotency_key,
        command_type="CREATE_USER",
    )
    if replay is not None:
        user, existing = replay
        if user is None:
            raise ValueError("The idempotent create command no longer references a user.")
        return user, existing
    zkt = require_writable_user_profile(connector, "create_user")
    lock_zkt_user_registry(session, zkt=zkt)
    ensure_no_active_user_operation(session, zkt=zkt)
    normalized_cnic = normalize_cnic(cnic)
    if normalized_cnic is None:
        raise ValueError("CNIC must contain exactly 13 digits.")
    lookup = cnic_lookup(normalized_cnic)
    claims = find_terminal_cnic_claims(session, zkt=zkt, lookup=lookup)
    if claims:
        raise ValueError(duplicate_cnic_message(claims))
    # A typed number whose only entry is an add that failed may be used again,
    # in that same entry. The machine still checks that the number is free.
    same_number = session.scalars(select(DeviceUser).where(
        DeviceUser.zkt_device_id == zkt.id, DeviceUser.user_id == user_id_override
    )).all() if user_id_override else []
    failed_add = (same_number[0] if len(same_number) == 1
                  and same_number[0].lifecycle_state == "CREATE_FAILED" else None)
    uid, user_id = allocate_device_identifiers(
        session, zkt=zkt, user_id_override=user_id_override, reuse=failed_add
    )
    name_limit = int(zkt.capability_profile.get("name_bytes", 24))
    # The CNIC is stored once, as the name suffix; a CNIC-like suffix typed
    # into the name would otherwise be cut into the 24-byte terminal name.
    # A "-S" shift-worker marker inside that suffix is kept as the flag.
    suspect = suspect_cnic_name(display_name)
    shift_worker = bool(shift_worker or (suspect and suspect.shift_worker))
    display_name = clean_display_name(display_name) or display_name
    machine_name = build_machine_name(
        display_name=display_name,
        cnic=normalized_cnic,
        shift_worker=shift_worker,
        byte_limit=name_limit,
    )
    now = utc_now()
    values = dict(
        zkt_device_id=zkt.id,
        uid=uid,
        user_id=user_id,
        machine_name_encrypted=encrypt_text(machine_name),
        display_name=" ".join(display_name.strip().split()),
        cnic_encrypted=encrypt_cnic(normalized_cnic),
        cnic_lookup_hash=lookup,
        cnic_last4=normalized_cnic[-4:],
        shift_worker=shift_worker,
        privilege=0,
        present=False,
        lifecycle_state="PENDING",
        source="ADD_MANAGED",
        observed_at=now,
        created_at=now,  # an entry of a failed add starts again
        updated_at=now,
    )
    user = failed_add or DeviceUser()
    for key, value in values.items():
        setattr(user, key, value)
    session.add(user)
    session.flush()
    audit = append_audit(
        session,
        actor=actor,
        action="DEVICE_USER_CREATE_REQUESTED",
        target_type="device_user",
        target_id=user.user_key,
        outcome="PENDING",
        after={
            "display_name": user.display_name,
            "cnic": mask_cnic(normalized_cnic),
            "shift_worker": shift_worker,
            "privilege": 0,
            "uid": uid,
            "user_id": user_id,
        },
    )
    session.flush()
    user.create_audit_id = audit.id
    command = create_command(
        session,
        connector=connector,
        command_type="CREATE_USER",
        payload={
            "user_key": user.user_key,
            "uid": uid,
            "user_id": user_id,
            "name": machine_name,
            "privilege": 0,
        },
        expected_state={
            "serial": zkt.serial,
            "uid_absent": uid,
            "user_id_absent": user_id,
            "user_count": zkt.user_count,
        },
        desired_state={
            "user_key": user.user_key,
            "display_name": user.display_name,
            "cnic": normalized_cnic,
            "shift_worker": shift_worker,
            "privilege": 0,
            "machine_name": machine_name,
        },
        idempotency_key=idempotency_key,
        actor=actor,
        expires_in_seconds=settings.user_command_retry_seconds,
    )
    user.current_command_id = command.id
    return user, command


def update_device_user_command(
    session: Session,
    *,
    connector: Connector,
    user: DeviceUser,
    display_name: str | None,
    cnic: str | None,
    shift_worker: bool | None,
    privilege: int | None,
    expected_version: int,
    idempotency_key: str,
    actor: str,
    reason: str | None = None,
    past_attendance: str | None = None,
) -> DeviceCommand:
    replay = find_idempotent_user_command(
        session,
        connector=connector,
        idempotency_key=idempotency_key,
        command_type="UPDATE_USER",
    )
    if replay is not None:
        existing_user, existing_command = replay
        if existing_user is None or existing_user.id != user.id:
            raise ValueError("That idempotency key belongs to another user.")
        return existing_command
    zkt = require_writable_user_profile(connector, "user_write")
    lock_zkt_user_registry(session, zkt=zkt)
    session.refresh(user)
    if user.lifecycle_state != "ACTIVE" or not user.present:
        raise ValueError("Device user is not active.")
    if (zkt.capability_profile or {}).get("stable_fact_writes") and (user.privilege or 0) != 0:
        raise ValueError("This terminal only allows renaming regular users from ADD.")
    if user.row_version != expected_version:
        raise ValueError("User changed since it was loaded. Refresh and retry.")
    ensure_no_active_user_operation(session, zkt=zkt, user=user)
    current_cnic = decrypt_cnic(user.cnic_encrypted)
    identity_resolution = (
        valid_resolution_for_user(session, zkt=zkt, user=user)
        if user.identity_conflict_code
        else None
    )
    if user.identity_conflict_code and identity_resolution is None and cnic is None:
        raise ValueError("A replacement CNIC is required to resolve this identity conflict.")
    next_cnic = normalize_cnic(cnic) if cnic is not None else current_cnic
    if next_cnic is None:
        raise ValueError("CNIC cannot be cleared.")
    next_lookup = cnic_lookup(next_cnic)
    claims = find_terminal_cnic_claims(
        session,
        zkt=zkt,
        lookup=next_lookup,
        exclude_user_id=user.id,
    )
    approved_member_ids = set(
        identity_resolution.member_device_user_ids if identity_resolution is not None else []
    )
    claims_are_approved_aliases = bool(
        identity_resolution is not None
        and next_lookup == user.cnic_lookup_hash
        and all(claim.id in approved_member_ids for claim in claims)
    )
    if claims and not claims_are_approved_aliases:
        raise ValueError(duplicate_cnic_message(claims))
    next_display = " ".join((display_name or user.display_name).strip().split())
    next_shift = user.shift_worker if shift_worker is None else shift_worker
    if cnic is not None:
        # Setting a verified CNIC (e.g. for "A.Saleem-A4230111028815") must not
        # keep the unparsed CNIC text in the name: the 24-byte terminal name
        # would become "A.Saleem-A-<CNIC>". The unparsed name never set the
        # shift-worker flag, so a "-S" marker in it is kept as the flag rather
        # than silently dropped with the suffix.
        suspect = suspect_cnic_name(next_display) or (
            None if user.cnic_lookup_hash else suspect_cnic_name(decrypt_text(user.machine_name_encrypted))
        )
        next_display = clean_display_name(next_display) or next_display
        next_shift = bool(next_shift or (suspect and suspect.shift_worker))
    next_privilege = user.privilege if privilege is None else privilege
    if (connector.firmware_family == "hikvision" and next_privilege != user.privilege
            and not zkt.capability_profile.get("user_role_write")):
        raise ValueError("Hikvision role changes are not qualified on this connector.")
    fingerprint_preconditions = terminal_fingerprint_preconditions(user)
    machine_name = build_machine_name(
        display_name=next_display,
        cnic=next_cnic,
        shift_worker=next_shift,
        byte_limit=int(zkt.capability_profile.get("name_bytes", 24)),
    )
    desired = {
        "user_key": user.user_key,
        "display_name": next_display,
        "cnic": next_cnic,
        "shift_worker": next_shift,
        "privilege": next_privilege,
        "machine_name": machine_name,
    }
    if current_cnic and next_cnic != current_cnic:
        # A replacement CNIC: remember the one being replaced and the operator's
        # choice for past attendance (when none was made, the operator is asked).
        desired["previous_cnic"] = current_cnic
        if past_attendance in {"UPDATE", "KEEP"}:
            desired["past_attendance"] = past_attendance
    current_machine_name = decrypt_text(user.machine_name_encrypted) or ""
    audit = append_audit(
        session,
        actor=actor,
        action="DEVICE_USER_UPDATE_REQUESTED",
        target_type="device_user",
        target_id=user.user_key,
        outcome="PENDING",
        before={
            "display_name": user.display_name,
            "cnic": mask_cnic(current_cnic),
            "shift_worker": user.shift_worker,
            "privilege": user.privilege,
            "version": user.row_version,
        },
        after={
            "display_name": next_display,
            "cnic": mask_cnic(next_cnic),
            "shift_worker": next_shift,
            "privilege": next_privilege,
            **({"privilege_change_reason": reason} if reason else {}),
        },
    )
    session.flush()
    user.update_audit_id = audit.id
    command = create_command(
        session,
        connector=connector,
        command_type="UPDATE_USER",
        payload={
            "user_key": user.user_key,
            "uid": user.uid,
            "user_id": user.user_id,
            "name": machine_name,
            "privilege": next_privilege,
        },
        expected_state={
            "serial": zkt.serial,
            "uid": user.uid,
            "user_id": user.user_id,
            "row_version": user.row_version,
            "name": current_machine_name,
            "privilege": user.privilege,
            **fingerprint_preconditions,
        },
        desired_state=desired,
        idempotency_key=idempotency_key,
        actor=actor,
        expires_in_seconds=settings.user_command_retry_seconds,
    )
    user.current_command_id = command.id
    return command


def delete_device_user_command(
    session: Session,
    *,
    connector: Connector,
    user: DeviceUser,
    expected_version: int,
    typed_confirmation: str,
    idempotency_key: str,
    actor: str,
    owning_user_deletion_job_id: int | None = None,
    expires_in_seconds: int | None = None,
) -> DeviceCommand:
    replay = find_idempotent_user_command(
        session,
        connector=connector,
        idempotency_key=idempotency_key,
        command_type="DELETE_USER",
    )
    if replay is not None:
        existing_user, existing_command = replay
        if existing_user is None or existing_user.id != user.id:
            raise ValueError("That idempotency key belongs to another user.")
        return existing_command
    zkt = require_writable_user_profile(connector, "delete_user")
    lock_zkt_user_registry(session, zkt=zkt)
    session.refresh(user)
    if user.lifecycle_state != "ACTIVE" or not user.present:
        raise ValueError("Device user is not active.")
    if user.row_version != expected_version:
        raise ValueError("User changed since it was loaded. Refresh and retry.")
    typed = typed_confirmation.strip()
    # A person without a name on the terminal has an empty name: nothing typed is no confirmation.
    if not typed or typed not in {user.display_name, user.user_id}:
        raise ValueError("Typed confirmation must exactly match the user name or user ID.")
    if user.privilege == 14:
        raise ValueError("Demote this permanent administrator before deletion.")
    ensure_no_active_user_operation(session, zkt=zkt, user=user)
    fingerprint_preconditions = terminal_fingerprint_preconditions(user)
    persist_identity_tombstone(session, zkt=zkt, user=user)
    cnic = decrypt_cnic(user.cnic_encrypted)
    current_machine_name = decrypt_text(user.machine_name_encrypted) or ""
    audit = append_audit(
        session,
        actor=actor,
        action="DEVICE_USER_DELETE_REQUESTED",
        target_type="device_user",
        target_id=user.user_key,
        outcome="PENDING",
        before={
            "display_name": user.display_name,
            "cnic": mask_cnic(cnic),
            "uid": user.uid,
            "user_id": user.user_id,
            "version": user.row_version,
        },
        after={"present": False, "lifecycle_state": "DELETE_PENDING"},
    )
    session.flush()
    user.delete_audit_id = audit.id
    command = create_command(
        session,
        connector=connector,
        command_type="DELETE_USER",
        payload={
            "user_key": user.user_key,
            "uid": user.uid,
            "user_id": user.user_id,
            "tombstone": {
                "display_name": user.display_name,
                "cnic": cnic,
                "shift_worker": user.shift_worker,
            },
        },
        expected_state={
            "serial": zkt.serial,
            "uid": user.uid,
            "user_id": user.user_id,
            "row_version": user.row_version,
            "name": current_machine_name,
            "privilege": user.privilege,
            "attendance_count": zkt.attendance_count,
            **fingerprint_preconditions,
        },
        desired_state={"user_key": user.user_key, "present": False},
        idempotency_key=idempotency_key,
        actor=actor,
        expires_in_seconds=(
            settings.user_command_retry_seconds
            if expires_in_seconds is None
            else expires_in_seconds
        ),
        owning_user_deletion_job_id=owning_user_deletion_job_id,
    )
    user.current_command_id = command.id
    return command


def _bulk_delete_request_digest(*, targets: list[tuple[str, int]], reason: str) -> str:
    canonical = {
        "reason": reason.strip(),
        "targets": [
            {"user_key": user_key, "expected_version": expected_version}
            for user_key, expected_version in sorted(targets)
        ],
    }
    return hashlib.sha256(
        json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def create_user_deletion_job(
    session: Session,
    *,
    connector: Connector,
    targets: list[tuple[str, int]],
    reason: str,
    typed_confirmation: str,
    idempotency_key: str,
    actor: str,
) -> UserDeletionJob:
    digest = _bulk_delete_request_digest(targets=targets, reason=reason)
    existing = session.scalar(
        select(UserDeletionJob).where(
            UserDeletionJob.connector_id == connector.id,
            UserDeletionJob.idempotency_key == idempotency_key,
        )
    )
    if existing is not None:
        if existing.request_digest != digest:
            raise ValueError("That idempotency key belongs to a different deletion request.")
        return existing

    zkt = require_writable_user_profile(connector, "delete_user")
    lock_zkt_user_registry(session, zkt=zkt)
    ensure_no_active_user_operation(session, zkt=zkt)
    people = f"{len(targets)} {'USER' if len(targets) == 1 else 'USERS'}"
    expected_confirmation = f"DELETE {people} FROM {connector.display_name}"
    # Pages opened before this release and the preview still type the number of the machine.
    if typed_confirmation.strip() not in {
        expected_confirmation, f"DELETE {len(targets)} USERS FROM {connector.device_id}",
    }:
        raise ValueError(f'Typed confirmation must exactly match "{expected_confirmation}".')
    if session.scalar(
        select(UserDeletionJob).where(
            UserDeletionJob.connector_id == connector.id,
            UserDeletionJob.status.in_(ACTIVE_USER_DELETION_JOB_STATES),
        )
    ):
        raise ValueError("This device already has an active bulk user deletion job.")
    if session.scalar(
        select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.command_type.in_(MUTATING_COMMANDS),
            DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
        )
    ):
        raise ValueError("This device already has an active mutating command.")

    requested = {
        user_key: expected_version for user_key, expected_version in targets
    }
    users = list(
        session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.user_key.in_(requested),
            )
        ).all()
    )
    if len(users) != len(requested):
        found = {user.user_key for user in users}
        missing = sorted(set(requested) - found)
        raise ValueError(f"Selected terminal users no longer exist: {', '.join(missing[:5])}.")
    users_by_key = {user.user_key: user for user in users}
    for user_key, expected_version in targets:
        user = users_by_key[user_key]
        if user.lifecycle_state != "ACTIVE" or not user.present:
            raise ValueError(f"User {user.user_id} is no longer active.")
        if user.row_version != expected_version:
            raise ValueError(f"User {user.user_id} changed since it was selected.")
        if user.privilege == 14:
            raise ValueError(
                f"User {user.user_id} is a permanent administrator and cannot be deleted."
            )
        if user.current_command_id is not None:
            raise ValueError(f"User {user.user_id} already has an active command.")
        terminal_fingerprint_preconditions(user)

    now = utc_now()
    job = UserDeletionJob(
        connector_id=connector.id,
        zkt_device_id=zkt.id,
        actor=actor,
        reason=reason.strip(),
        idempotency_key=idempotency_key,
        request_digest=digest,
        status="QUEUED",
        requested_count=len(targets),
        expires_at=now + timedelta(hours=24),
        created_at=now,
        updated_at=now,
    )
    session.add(job)
    session.flush()
    for user_key, expected_version in targets:
        user = users_by_key[user_key]
        session.add(
            UserDeletionItem(
                job_id=job.id,
                device_user_id=user.id,
                user_key=user.user_key,
                uid=user.uid,
                user_id=user.user_id,
                display_name_encrypted=encrypt_text(user.display_name) or "",
                expected_row_version=expected_version,
                expected_identity_fingerprint=user.terminal_identity_fingerprint,
                expected_state_fingerprint=user.terminal_state_fingerprint,
                status="PENDING",
                result={},
                created_at=now,
                updated_at=now,
            )
        )
    append_audit(
        session,
        actor=actor,
        action="BULK_USER_DELETE_REQUESTED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome="PENDING",
        after={
            "job_id": job.job_id,
            "requested_count": job.requested_count,
            "reason": job.reason,
        },
    )
    return job


def _refresh_user_deletion_job_counts(
    session: Session, job: UserDeletionJob
) -> list[UserDeletionItem]:
    items = list(
        session.scalars(
            select(UserDeletionItem)
            .where(UserDeletionItem.job_id == job.id)
            .order_by(UserDeletionItem.id.asc())
        ).all()
    )
    job.succeeded_count = sum(item.status == "SUCCEEDED" for item in items)
    job.failed_count = sum(item.status == "FAILED" for item in items)
    job.canceled_count = sum(item.status == "CANCELED" for item in items)
    job.expired_count = sum(item.status == "EXPIRED" for item in items)
    job.updated_at = utc_now()
    return items


def _finalize_user_deletion_job(
    session: Session, *, job: UserDeletionJob, connector: Connector
) -> None:
    items = _refresh_user_deletion_job_counts(session, job)
    if any(item.status not in TERMINAL_USER_DELETION_ITEM_STATES for item in items):
        return
    if job.completed_at is not None:
        return
    if job.succeeded_count == job.requested_count:
        status = "SUCCEEDED"
    elif job.succeeded_count:
        status = "PARTIAL"
    elif job.failed_count:
        status = "FAILED"
    elif job.expired_count:
        status = "EXPIRED"
    else:
        status = "CANCELED"
    now = utc_now()
    job.status = status
    job.completed_at = now
    job.updated_at = now
    summary = {
        "job_id": job.job_id,
        "requested": job.requested_count,
        "succeeded": job.succeeded_count,
        "failed": job.failed_count,
        "canceled": job.canceled_count,
        "expired": job.expired_count,
    }
    append_audit(
        session,
        actor=job.actor,
        action="BULK_USER_DELETE_COMPLETED",
        target_type="connector",
        target_id=connector.connector_id,
        outcome=status,
        after=summary,
    )
    if status in {"PARTIAL", "FAILED", "EXPIRED"}:
        upsert_alert(
            session,
            connector,
            code="USER_DELETION_JOB_INCOMPLETE",
            severity="HIGH",
            message="A bulk user deletion job did not delete every selected user.",
            details=summary,
        )


def advance_user_deletion_jobs(session: Session) -> None:
    now = utc_now()
    jobs = list(
        session.scalars(
            select(UserDeletionJob)
            .where(UserDeletionJob.status.in_(ACTIVE_USER_DELETION_JOB_STATES))
            .order_by(UserDeletionJob.created_at.asc())
        ).all()
    )
    for job in jobs:
        connector = session.get(Connector, job.connector_id)
        if connector is None:
            continue
        items = _refresh_user_deletion_job_counts(session, job)

        for item in items:
            if item.status != "RUNNING" or item.current_command_id is None:
                continue
            command = session.get(DeviceCommand, item.current_command_id)
            if command is None or command.status in ACTIVE_COMMAND_STATES:
                continue
            item.result = command.result or {}
            item.error_code = command.error_code
            item.error_message = command.error_message
            item.completed_at = command.completed_at or now
            item.updated_at = now
            if command.status == "SUCCEEDED":
                item.status = "SUCCEEDED"
            elif command.status in {"CANCELLED", "CANCELED"}:
                item.status = "CANCELED"
            elif command.status == "EXPIRED":
                item.status = "EXPIRED"
            else:
                item.status = "FAILED"

        items = _refresh_user_deletion_job_counts(session, job)
        if job.expires_at <= now:
            for item in items:
                if item.status == "PENDING":
                    item.status = "EXPIRED"
                    item.error_code = "JOB_EXPIRED"
                    item.error_message = "The deletion job exceeded its 24-hour safety window."
                    item.completed_at = now
                    item.updated_at = now
            _finalize_user_deletion_job(session, job=job, connector=connector)
            continue

        if job.status == "CANCEL_REQUESTED":
            for item in items:
                if item.status == "PENDING":
                    item.status = "CANCELED"
                    item.error_code = "JOB_CANCELED"
                    item.error_message = "Cancelled before dispatch."
                    item.completed_at = now
                    item.updated_at = now
            _finalize_user_deletion_job(session, job=job, connector=connector)
            continue

        if any(item.status == "RUNNING" for item in items):
            continue
        pending = next((item for item in items if item.status == "PENDING"), None)
        if pending is None:
            _finalize_user_deletion_job(session, job=job, connector=connector)
            continue

        user = session.get(DeviceUser, pending.device_user_id)
        mismatch = None
        if user is None or user.user_key != pending.user_key:
            mismatch = "The selected user record no longer exists."
        elif user.lifecycle_state != "ACTIVE" or not user.present:
            mismatch = "The selected user is no longer active."
        elif user.uid != pending.uid or user.user_id != pending.user_id:
            mismatch = "The selected terminal identity changed."
        elif user.privilege == 14:
            mismatch = "The selected user is now a permanent administrator."
        elif (
            pending.expected_identity_fingerprint
            and user.terminal_identity_fingerprint
            != pending.expected_identity_fingerprint
        ):
            mismatch = "The selected terminal identity fingerprint changed."
        elif (
            pending.expected_state_fingerprint
            and user.terminal_state_fingerprint != pending.expected_state_fingerprint
        ):
            mismatch = "The selected terminal state fingerprint changed."
        if mismatch:
            pending.status = "FAILED"
            pending.error_code = "USER_PRECONDITION_CHANGED"
            pending.error_message = mismatch
            pending.completed_at = now
            pending.updated_at = now
            continue

        try:
            remaining_seconds = max(1, int((job.expires_at - now).total_seconds()))
            command = delete_device_user_command(
                session,
                connector=connector,
                user=user,
                expected_version=user.row_version,
                typed_confirmation=user.user_id,
                idempotency_key=f"bulk-delete:{job.job_id}:{pending.id}",
                actor=job.actor,
                owning_user_deletion_job_id=job.id,
                expires_in_seconds=remaining_seconds,
            )
        except ValueError as exc:
            pending.status = "FAILED"
            pending.error_code = "DELETE_DISPATCH_REJECTED"
            pending.error_message = str(exc)
            pending.completed_at = now
            pending.updated_at = now
            continue
        pending.status = "RUNNING"
        pending.current_command_id = command.id
        pending.updated_at = now
        job.status = "RUNNING"
        job.started_at = job.started_at or now
        job.updated_at = now


def cancel_user_deletion_job(
    session: Session, *, job: UserDeletionJob, actor: str
) -> UserDeletionJob:
    if job.status not in ACTIVE_USER_DELETION_JOB_STATES:
        return job
    job.status = "CANCEL_REQUESTED"
    job.updated_at = utc_now()
    append_audit(
        session,
        actor=actor,
        action="BULK_USER_DELETE_CANCEL_REQUESTED",
        target_type="user_deletion_job",
        target_id=job.job_id,
        outcome="PENDING",
    )
    return job


def serialize_user_deletion_job(session: Session, job: UserDeletionJob) -> dict:
    items = _refresh_user_deletion_job_counts(session, job)
    return {
        "job_id": job.job_id,
        "connector_id": session.get(Connector, job.connector_id).connector_id,
        "status": job.status,
        "reason": job.reason,
        "counts": {
            "requested": job.requested_count,
            "succeeded": job.succeeded_count,
            "failed": job.failed_count,
            "canceled": job.canceled_count,
            "expired": job.expired_count,
            "pending": sum(
                item.status not in TERMINAL_USER_DELETION_ITEM_STATES for item in items
            ),
        },
        "created_at": job.created_at,
        "expires_at": job.expires_at,
        "started_at": job.started_at,
        "completed_at": job.completed_at,
        "items": [
            {
                "user_key": item.user_key,
                "uid": item.uid,
                "user_id": item.user_id,
                "display_name": decrypt_text(item.display_name_encrypted) or "",
                "status": item.status,
                "error_code": item.error_code,
                "error_message": item.error_message,
                "result": item.result or {},
            }
            for item in items
        ],
    }


# Capability keys the slim list drops: top-level "hikvision" already carries them.
LIST_VIEW_DROPPED_CAPABILITIES = frozenset({"hikvision_health"})


def serialize_connector(
    connector: Connector, *, health: Health | None = None, view: str = "full"
) -> dict:
    """Runs at the end of every heartbeat, so it must never query.

    view="list" is the slim row of the device list and of heartbeat browser
    events: firmware_diagnostics is null (only the device page reads it) and
    zkt.capabilities leaves out what top-level "hikvision" repeats. Every
    other field is kept, and the row says "payload": "list" so a browser
    keeps the full fields it already has.
    """
    from zk_add import device_names, public_status
    from zk_add.redundancy import redundancy_summary

    zkt = connector.zkt_device
    now = utc_now()

    def iso(value: datetime | None) -> str | None:
        return ensure_utc(value).isoformat() if value is not None else None

    row = {
        "snapshot_at": now,
        "boot_id": connector.boot_id,
        "connector_id": connector.connector_id,
        "hardware_id": connector.hardware_id,
        "zone_id": connector.zone_id,
        "zone_name": connector.zone_name,
        "device_id": connector.device_id,
        "display_name": connector.display_name,
        "state": connector.lifecycle_state,
        "connected": connector.connected,
        "firmware_version": connector.firmware_version,
        "firmware_family": connector.firmware_family or "zkt",
        "terminal_vendor": connector.terminal_vendor or "zkt",
        "terminal_protocol": connector.terminal_protocol or "zkt_tcp",
        "hikvision": (zkt.capability_profile or {}).get("hikvision_health")
        if zkt and connector.firmware_family == "hikvision" else None,
        "firmware_diagnostics": connector.firmware_diagnostics,
        "firmware_diagnostics_at": connector.firmware_diagnostics_at,
        "ota_capable": connector.ota_capable,
        "ota_state": connector.ota_state,
        "ota_partition_layout": connector.ota_partition_layout,
        "ota_running_partition": connector.ota_running_partition,
        "ota_image_sha256": connector.ota_image_sha256,
        "ota_signing_key_id": connector.ota_signing_key_id,
        "comm_key_capable": connector.comm_key_capable,
        "comm_key_revision": connector.comm_key_revision,
        "onboarding_generation": connector.onboarding_generation,
        "last_onboarded_at": connector.last_onboarded_at,
        "last_seen_at": connector.last_seen_at,
        "current_activity": connector.current_activity,
        "last_error_code": connector.last_error_code,
        "last_error_message": connector.last_error_message,
        "is_spare": connector.is_spare,
        # "Remove from ADD" (zk_add.device_removal): null while in service.
        "removed_at": iso(connector.removed_at),
        "removed_by": connector.removed_by,
        "removed_reason": connector.removed_reason,
        "original_hardware_id": connector.original_hardware_id,
        # -DUP backups (zk_add.redundancy). Queries only for grouped or
        # DUP-named boards; a standalone board's block is built from the row.
        "redundancy": redundancy_summary(connector),
        "zkt": None
        if zkt is None
        else {
            "id": zkt.id,
            "serial": zkt.serial,
            "expected_serial": zkt.expected_serial,
            "confirmed_serial": zkt.confirmed_serial,
            "terminal_binding_state": zkt.terminal_binding_state,
            "serial_confirmed_by": zkt.serial_confirmed_by,
            "serial_confirmed_at": zkt.serial_confirmed_at,
            "ip_address": zkt.ip_address,
            "model": zkt.model,
            "platform": zkt.platform,
            "online": zkt.online,
            "connection_state": zkt.connection_state,
            "consecutive_failures": zkt.consecutive_failures,
            "consecutive_successes": zkt.consecutive_successes,
            "flap_count_15m": zkt.flap_count_15m,
            "last_transition_at": zkt.last_transition_at,
            "last_online_at": zkt.last_online_at,
            "offline_since": zkt.offline_since,
            "stability_since": zkt.stability_since,
            "backoff_until": zkt.backoff_until,
            "probe_latency_ms": zkt.probe_latency_ms,
            "certification_state": zkt.certification_state,
            "certification_observations": zkt.certification_observations,
            "capabilities": zkt.capability_profile,
            "snapshot_complete": zkt.snapshot_complete,
            "identity_snapshot_revision": zkt.identity_snapshot_revision,
            "identity_snapshot_state_hash": zkt.identity_snapshot_state_hash,
            "identity_snapshot_observed_at": zkt.identity_snapshot_observed_at,
            "identity_snapshot_received_at": zkt.identity_snapshot_received_at,
            "identity_snapshot_stable": zkt.identity_snapshot_stable,
            "last_identity_change_at": zkt.last_identity_change_at,
            "writes_disabled_reason": zkt.writes_disabled_reason,
            "user_count": zkt.user_count,
            "attendance_count": zkt.attendance_count,
            "device_time": zkt.sampled_device_time,
            "device_time_sampled_at": zkt.device_time_sampled_at,
            "drift_seconds": zkt.device_time_drift_seconds,
            "last_reconcile_at": zkt.last_reconcile_at,
            "next_restart_at": zkt.next_restart_at,
        },
        "terminal_link": terminal_link(connector, now),
        # Plain naming (device_names) and the /status answer for this device,
        # both read from memory.
        **device_names.naming_for(connector),
        "public_status": public_status.status_for(connector),
    }
    if health is not None:
        row["health"] = health_summary(health)
    if view == "list":
        row["payload"] = "list"
        row["firmware_diagnostics"] = None
        if row["zkt"] is not None and isinstance(row["zkt"]["capabilities"], dict):
            row["zkt"]["capabilities"] = {
                key: value for key, value in row["zkt"]["capabilities"].items()
                if key not in LIST_VIEW_DROPPED_CAPABILITIES
            }
    return row


# Operator acknowledgement annotates an active alert; refreshed evidence keeps it.
ACKNOWLEDGEMENT_DETAIL_KEYS = ("acknowledged_by", "acknowledgement_note")


def open_alert_row(session: Session, connector: Connector, code: str) -> DeviceAlert | None:
    """The connector's OPEN alert for a code, including one added but not yet flushed."""
    row = next(
        (
            candidate
            for candidate in session.new
            if isinstance(candidate, DeviceAlert)
            and candidate.connector_id == connector.id
            and candidate.code == code
            and candidate.state == "OPEN"
        ),
        None,
    )
    if row is None:
        row = session.scalar(
            select(DeviceAlert).where(
                DeviceAlert.connector_id == connector.id,
                DeviceAlert.code == code,
                DeviceAlert.state == "OPEN",
            )
        )
    return row


def upsert_alert(
    session: Session,
    connector: Connector,
    *,
    code: str,
    severity: str,
    message: str,
    details: dict | None = None,
) -> DeviceAlert:
    row = open_alert_row(session, connector, code)
    if row is None:
        row = DeviceAlert(
            connector_id=connector.id,
            code=code,
            severity=severity,
            state="OPEN",
            message=message,
            details=details or {},
        )
        session.add(row)
    else:
        row.last_seen_at = utc_now()
        row.message = message
        if details:
            previous = row.details or {}
            refreshed = dict(details)
            for key in ACKNOWLEDGEMENT_DETAIL_KEYS:
                if key in previous and key not in refreshed:
                    refreshed[key] = previous[key]
            row.details = refreshed
    return row


# Alerts acknowledged before 10 October still have the state ACKNOWLEDGED. They close with the same
# evidence as open ones. A storage fault does not: a person decides on that one (Stranded alert review).
LEGACY_REVIEW_CODES = frozenset({"ESP_DURABILITY_FAULT", "ESP_PRESERVATION_UNVERIFIED"})


def resolve_alert(
    session: Session,
    connector: Connector,
    *,
    code: str,
    resolution: dict | None = None,
    touch_last_seen: bool = True,
) -> int:
    """Resolve the active alert for a code, optionally recording why.

    Evidence-driven resolutions pass touch_last_seen=False so an old alert
    is not mistaken for one observed inside a later HIL evidence window.
    """
    now = utc_now()
    resolved = 0
    # Written into the question itself: a prepared question can then use the small indexes of active alerts.
    active = DeviceAlert.state == literal_column("'OPEN'")
    if code not in LEGACY_REVIEW_CODES:
        active = or_(active, DeviceAlert.state == literal_column("'ACKNOWLEDGED'"))
    for row in session.scalars(
        select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code == code,
            active,
        )
    ).all():
        legacy = row.state == "ACKNOWLEDGED"
        close_alert_row(row, resolution=resolution or ({"kind": "CONDITION_CLEARED"} if legacy else None),
                        touch_last_seen=touch_last_seen and not legacy, now=now)
        resolved += 1
    return resolved


def close_alert_row(row: DeviceAlert, *, resolution: dict | None = None, touch_last_seen: bool = True,
                    now: datetime | None = None) -> None:
    now = now or utc_now()
    row.state = "RESOLVED"
    row.resolved_at = now
    if touch_last_seen:
        row.last_seen_at = now
    if resolution is not None:
        row.details = {**(row.details or {}), "resolution": {**resolution, "at": now.isoformat()}}


REJECTION_CODES = ("DEVICE_MESSAGE_REJECTED", "ADD_MESSAGE_PROCESSING_FAILED")
MAX_REJECTION_TYPES = 16
# Refused queue_evidence copies ADD does not hold yet, per rejection entry.
MAX_PENDING_EVIDENCE = 16
MAX_EVIDENCE_RESOLUTIONS = 16
_COPY_KEY = ("queue", "queue_generation", "record_id", "claimed_digest", "received_digest")


def _evidence_resolution(refused: dict, held: dict, match: str, finding: str, now: datetime) -> dict:
    return {
        "queue": refused.get("queue"), "queue_generation": refused.get("queue_generation"),
        "record_id": refused.get("record_id"), "reason": refused.get("reason"),
        "refused_request_id": refused.get("request_id"), "refused_count": refused.get("count"),
        # Byte counts, never bytes: what arrived beside what ADD holds shows a
        # truncated copy apart from one corrupted in place.
        "received_bytes": refused.get("received_bytes"),
        "held_as": {"queue": held.get("queue"), "queue_generation": held.get("queue_generation"),
                    "record_id": held.get("record_id"), "receipt_id": held.get("receipt_id"),
                    "byte_count": held.get("byte_count")},
        "match": match, "finding": finding, "at": now.isoformat(),
    }


def _track_refused_evidence(session: Session, connector: Connector, entry: dict, evidence: dict | None, *,
                            reason: str, request_id: str, now: datetime) -> tuple[dict, dict | None]:
    """Add one refused queue_evidence copy to the copies ADD must still hold.

    Returns the entry's tracking fields and, when ADD already holds what this
    copy carried, the resolution recorded instead of a pending copy. Each
    distinct copy (identity and both digests) is tracked on its own, so a
    later refusal of the same record never replaces what an earlier one
    showed. A copy is pending until ADD holds it (resolve_message_rejection).
    A refusal whose identity ADD could not read, or one beyond the bound, is
    counted in untracked_refusals: nothing can show it was held later, so
    only an operator who verified the device can resolve it. Refusals
    recorded before identities were tracked stay legacy_refusals under the
    rule they were written with.
    """
    if "pending" in entry:
        pending = [dict(item) for item in entry.get("pending") or [] if isinstance(item, dict)]
        untracked = int(entry.get("untracked_refusals") or 0)
        legacy = int(entry.get("legacy_refusals") or 0)
    else:
        pending, untracked, legacy = [], 0, int(entry.get("count") or 0)
    tracked = {"pending": pending, "untracked_refusals": untracked, "legacy_refusals": legacy}
    identity = evidence_identity(evidence)
    if identity is None:
        return {**tracked, "untracked_refusals": untracked + 1}, None
    copy = {"queue": identity[0], "queue_generation": identity[1], "record_id": identity[2],
            "claimed_digest": evidence.get("claimed_digest"), "received_digest": evidence.get("received_digest"),
            "received_bytes": evidence.get("received_bytes"), "received_crc32": evidence.get("received_crc32"),
            "reason": reason, "request_id": request_id}
    previous = next((item for item in pending
                     if all(item.get(name) == copy[name] for name in _COPY_KEY)), None)
    copy.update({"count": int((previous or {}).get("count") or 0) + 1,
                 "first_at": (previous or {}).get("first_at") or now.isoformat(), "last_at": now.isoformat()})
    found = find_held_copy(session, connector, copy)
    if found is not None:
        if previous is not None:
            pending.remove(previous)
        held, (match, finding) = found
        return tracked, _evidence_resolution(copy, held, match, finding, now)
    if previous is None and len(pending) >= MAX_PENDING_EVIDENCE:
        return {**tracked, "untracked_refusals": untracked + 1}, None
    if previous is not None:
        pending.remove(previous)
    pending.append(copy)
    return tracked, None


def _settle_refused_evidence(entry: object, accepted: dict | None,
                             now: datetime) -> tuple[dict | None, list[dict], bool]:
    """Which refused copies an accepted queue_evidence holds.

    Returns the entry still outstanding (None once nothing is), what was
    held, and whether the entry changed. holds_refused_copy() decides each
    copy. Refusals recorded before identities were tracked keep the old rule:
    any accepted queue_evidence clears them. The first acceptance after a
    refusal also stamps LATER_ACCEPTANCE on what is left: that acceptance used
    to close the rejection, so from then on the copies ADD does not hold stay
    visible for an operator without holding HIL or factory work.
    """
    if not isinstance(entry, dict) or "pending" not in entry:
        return None, [], True
    pending = [item for item in entry.get("pending") or [] if isinstance(item, dict)]
    held, kept = [], []
    for item in pending:
        result = holds_refused_copy(item, accepted)
        if result is None:
            kept.append(item)
        else:
            held.append(_evidence_resolution(item, accepted, *result, now))
    legacy = int(entry.get("legacy_refusals") or 0)
    if not kept and not int(entry.get("untracked_refusals") or 0):
        return None, held, True
    stamped = isinstance(entry.get(LATER_ACCEPTANCE), str)
    outstanding = {**entry, "pending": kept, "legacy_refusals": 0,
                   LATER_ACCEPTANCE: entry[LATER_ACCEPTANCE] if stamped else now.isoformat()}
    return outstanding, held, bool(held) or legacy > 0 or not stamped


def _evidence_resolutions(details: dict, added: list[dict]) -> list[dict]:
    kept = [item for item in details.get("evidence_resolutions") or [] if isinstance(item, dict)]
    return (kept + added)[-MAX_EVIDENCE_RESOLUTIONS:]


def record_message_rejection(
    session: Session,
    connector: Connector,
    *,
    message_type: str,
    category: str,
    error_type: str,
    error_paths: list[str],
    request_id: str,
    boot_id: str | None,
    now: datetime | None = None,
    error_reason: str | None = None,
    error_site: str | None = None,
    error_types: list[str] | None = None,
    evidence: dict | None = None,
) -> DeviceAlert:
    """Track a rejected message per type, never a value from the message itself.

    Each entry keeps field paths, pydantic error types and bounded reason
    codes. A refused queue_evidence also keeps its custody identity and two
    SHA-256 digests (queue_evidence.refused_copy), never its bytes or
    provenance: the same kind of values ADD lists for every record it holds
    (GET /devices/{id}/queue-evidence), readable by the same admins.

    A device-side rejection (the message itself is invalid) is
    DEVICE_MESSAGE_REJECTED. A failure inside ADD is
    ADD_MESSAGE_PROCESSING_FAILED, so the device is not blamed for it.

    A refused queue_evidence copy that ADD already holds (a reconnect overlap)
    leaves nothing open for its type: the refusal is still recorded, on an
    alert closed at once as EVIDENCE_HELD unless other types keep it open.
    The returned alert's state says which.
    """
    now = now or utc_now()
    device_side = category in DEVICE_REJECTION_CATEGORIES
    code = "DEVICE_MESSAGE_REJECTED" if device_side else "ADD_MESSAGE_PROCESSING_FAILED"
    label = f"{category}: {error_reason}" if error_reason else category
    message = (f"{message_type} message was rejected ({label})." if device_side
               else f"ADD could not process a {message_type} message ({label}).")
    existing = open_alert_row(session, connector, code)
    previous = (existing.details or {}) if existing is not None else {}
    types = {name: dict(entry) for name, entry in (previous.get("types") or {}).items() if isinstance(entry, dict)}
    if existing is not None and not types and previous.get("message_type"):
        # A row written before per-type tracking holds one type at top level.
        types[previous["message_type"]] = {
            "category": previous.get("error_category"), "error_type": previous.get("error_type"), "count": 1,
            "first_at": ensure_utc(existing.first_seen_at).isoformat() if existing.first_seen_at else now.isoformat(),
            "last_at": ensure_utc(existing.last_seen_at).isoformat() if existing.last_seen_at else now.isoformat(),
            "request_id": previous.get("request_id")}
    entry = types.pop(message_type, None) or {"count": 0, "first_at": now.isoformat()}
    refreshed = {
        **entry, "category": category, "error_type": error_type, "error_paths": error_paths[:5],
        "count": int(entry.get("count") or 0) + 1, "last_at": now.isoformat(), "boot_id": boot_id,
        "firmware_version": connector.firmware_version, "request_id": request_id,
        # Why the latest one was refused, so an unknown rejection is diagnosable.
        "error_reason": error_reason, "error_site": error_site, "error_types": (error_types or [])[:5],
    }
    # A new refusal makes the entry live again, whatever was accepted before it.
    refreshed.pop(LATER_ACCEPTANCE, None)
    resolved = []
    held_at_once = False
    if message_type == "queue_evidence":
        tracked, resolution = _track_refused_evidence(
            session, connector, entry, evidence, reason=error_reason or category, request_id=request_id, now=now)
        refreshed.update(tracked)
        resolved = [resolution] if resolution is not None else []
        held_at_once = (resolution is not None and unheld_evidence(refreshed) == (0, 0)
                        and not int(refreshed.get("legacy_refusals") or 0))
    if not held_at_once:
        types[message_type] = refreshed
    while len(types) > MAX_REJECTION_TYPES:
        # An entry with refused copies ADD does not hold is never dropped to
        # make room: only holding them, or an operator, may close it.
        droppable = [name for name in types if unheld_evidence(types[name]) == (0, 0)]
        if not droppable:
            break
        types.pop(min(droppable, key=lambda name: str(types[name].get("last_at") or "")))
    details = {"message_type": message_type, "error_type": error_type, "request_id": request_id,
               "error_category": category, "error_reason": error_reason, "types": types}
    # upsert_alert replaces details, so what earlier acceptances showed is kept here.
    resolutions = _evidence_resolutions(previous, resolved)
    if resolutions:
        details["evidence_resolutions"] = resolutions
    if held_at_once and types and existing is not None:
        # Other rejected types keep the alert open; it still describes them.
        existing.details = {**previous, "types": types, "evidence_resolutions": resolutions}
        return existing
    row = upsert_alert(
        session, connector, code=code, severity="HIGH" if device_side else "WARNING", message=message,
        details=details,
    )
    if held_at_once:
        close_alert_row(row, resolution={"kind": "EVIDENCE_HELD", "message_type": message_type},
                        touch_last_seen=False, now=now)
    return row


def resolve_message_rejection(
    session: Session,
    connector: Connector,
    *,
    message_type: str,
    rederive: bool = True,
    evidence: dict | None = None,
) -> bool:
    """An accepted message clears only the rejection entry for its own type.

    A queue_evidence entry clears only once ADD holds every copy it refused
    (``evidence`` is the record just accepted: identity, digest and receipt)
    and no refusal is left unmatched. Until then the first acceptance after a
    refusal leaves it custody only: open, but no longer holding HIL or
    factory work, as when any acceptance closed it.
    """
    now = utc_now()
    changed = False
    resolved_codes = set()
    released_codes = set()
    for row in session.scalars(
        select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code.in_(REJECTION_CODES),
            DeviceAlert.state == "OPEN",
        )
    ).all():
        details = row.details or {}
        types = details.get("types") if isinstance(details.get("types"), dict) else {}
        held = []
        if types:
            if message_type not in types:
                continue
            remaining = {name: entry for name, entry in types.items() if name != message_type}
            if message_type == "queue_evidence":
                outstanding, held, entry_changed = _settle_refused_evidence(types[message_type], evidence, now)
                if not entry_changed:
                    continue  # this acceptance holds none of the refused copies
                if outstanding is not None:
                    remaining[message_type] = outstanding
        elif details.get("message_type") == message_type:
            remaining = {}
        else:
            continue
        changed = True
        if held:
            details = {**details, "evidence_resolutions": _evidence_resolutions(details, held)}
        if remaining:
            row.details = {**details, "types": remaining}
            if all(custody_only(entry) for entry in remaining.values()):
                released_codes.add(row.code)
        else:
            row.details = {**details, "types": {}}
            close_alert_row(row, resolution={"kind": "MESSAGE_ACCEPTED", "message_type": message_type},
                            touch_last_seen=False, now=now)
            resolved_codes.add(row.code)
    if settings.device_health_derived_enabled:
        if changed and rederive:
            apply_device_health(session, connector, source="MESSAGE_ACCEPTED", now=now)
    elif (resolved_codes | released_codes) and connector.last_error_code in resolved_codes | released_codes:
        connector.last_error_code = None
        connector.last_error_message = None
        if message_type != "heartbeat":  # the legacy heartbeat writers set its own lifecycle
            connector.lifecycle_state = "ONLINE"
    return changed


def fleet_counts(session: Session) -> dict:
    """Fleet totals for the overview.

    Only in-service boards count (a board removed from ADD is history). A -DUP
    backup is not a site of its own, so backups are left out of total, online
    and offline and reported as backups_total/backups_online, plus
    sites_on_backup: main devices offline while one of their backups is online.
    """
    from sqlalchemy.orm import aliased, selectinload

    now = utc_now()
    in_service = (Connector.active.is_(True), Connector.removed_at.is_(None))
    not_backup = Connector.redundancy_role != "BACKUP"
    terminal_attention = sum(
        terminal_link(connector, now)["state"] in {"DISCONNECTED", "FLAPPING", "ERROR"}
        for connector in session.scalars(
            select(Connector).options(selectinload(Connector.zkt_device))
            .where(*in_service, Connector.is_spare.is_(False), not_backup)
        ).all()
    )
    rows = session.execute(
        select(Connector.lifecycle_state, func.count(Connector.id))
        .where(*in_service, Connector.is_spare.is_(False), not_backup)
        .group_by(Connector.lifecycle_state)
    ).all()
    counts = {state.lower(): count for state, count in rows}
    counts["total"] = sum(counts.values())
    counts["terminal_attention"] = terminal_attention
    counts["spares"] = (
        session.scalar(
            select(func.count(Connector.id)).where(*in_service, Connector.is_spare.is_(True))
        ) or 0
    )
    backups = (*in_service, Connector.is_spare.is_(False), Connector.redundancy_role == "BACKUP")
    counts["backups_total"] = session.scalar(select(func.count(Connector.id)).where(*backups)) or 0
    counts["backups_online"] = session.scalar(
        select(func.count(Connector.id)).where(*backups, Connector.connected.is_(True))
    ) or 0
    backup = aliased(Connector)
    counts["sites_on_backup"] = session.scalar(
        select(func.count(func.distinct(Connector.id)))
        .join(backup, backup.primary_connector_id == Connector.id)
        .where(
            *in_service, Connector.is_spare.is_(False), Connector.redundancy_role == "PRIMARY",
            Connector.connected.is_(False),
            backup.redundancy_role == "BACKUP", backup.active.is_(True), backup.removed_at.is_(None),
            backup.connected.is_(True),
        )
    ) or 0
    counts["open_alerts"] = (
        session.scalar(
            select(func.count(DeviceAlert.id))
            .join(Connector, Connector.id == DeviceAlert.connector_id)
            .where(DeviceAlert.state == "OPEN", *in_service, Connector.is_spare.is_(False))
        )
        or 0
    )
    counts["open_unacknowledged_alerts"] = (
        session.scalar(
            select(func.count(DeviceAlert.id))
            .join(Connector, Connector.id == DeviceAlert.connector_id)
            .where(
                DeviceAlert.state == "OPEN",
                DeviceAlert.acknowledged_at.is_(None),
                *in_service,
                Connector.is_spare.is_(False),
                Connector.removed_at.is_(None),
            )
        )
        or 0
    )
    counts["active_leases"] = (
        session.scalar(
            select(func.count(TemporaryAdminLease.id))
            .join(ZKTDevice, ZKTDevice.id == TemporaryAdminLease.zkt_device_id)
            .join(Connector, Connector.id == ZKTDevice.connector_id)
            .where(
                *in_service,
                Connector.is_spare.is_(False),
                TemporaryAdminLease.state.in_(
                    ["REQUESTED", "GRANTING", "ACTIVE", "REVOKING", "OVERDUE"]
                )
            )
        )
        or 0
    )
    # Which machines: the Fleet tile names them, so nobody has to open every machine.
    counts["active_lease_devices"] = (
        list(
            session.scalars(
                select(Connector.display_name)
                .join(ZKTDevice, ZKTDevice.connector_id == Connector.id)
                .join(TemporaryAdminLease, TemporaryAdminLease.zkt_device_id == ZKTDevice.id)
                .where(
                    *in_service,
                    Connector.is_spare.is_(False),
                    TemporaryAdminLease.state.in_(
                        ["REQUESTED", "GRANTING", "ACTIVE", "REVOKING", "OVERDUE"]
                    ),
                )
                .distinct()
                .order_by(Connector.display_name)
                .limit(5)
            )
        )
        if counts["active_leases"]
        else []
    )
    return counts


def reconcile_admin_lease_command(
    session: Session,
    *,
    command: DeviceCommand,
    now: datetime | None = None,
) -> TemporaryAdminLease | None:
    """Project a terminal grant/revoke command onto its lease state.

    Lease state is intentionally durable and separate from command state.  All
    command completion paths (connector result, local cancellation, expiry, and
    the maintenance repair sweep) must therefore use the same projection.
    """

    observed_at = now or utc_now()
    lease: TemporaryAdminLease | None = None
    if command.command_type == "GRANT_TEMP_ADMIN":
        lease = session.scalar(
            select(TemporaryAdminLease).where(
                TemporaryAdminLease.grant_command_id == command.id
            )
        )
        if lease is None or lease.state not in {"REQUESTED", "GRANTING"}:
            return lease
        if command.status == "SUCCEEDED":
            result = command.result or {}
            expires_epoch = result.get("expires_epoch")
            try:
                expires_at = (
                    datetime.fromtimestamp(int(expires_epoch), tz=timezone.utc)
                    if expires_epoch
                    else observed_at + timedelta(seconds=600)
                )
            except (TypeError, ValueError, OverflowError):
                expires_at = observed_at + timedelta(seconds=600)
            lease.state = "ACTIVE"
            lease.granted_at = command.completed_at or observed_at
            lease.expires_at = expires_at
            lease.last_error = None
        elif command.status in TERMINAL_COMMAND_STATES:
            lease.state = "FAILED"
            lease.last_error = (
                command.error_message
                or command.error_code
                or f"Enrollment access grant command {command.status.lower()}."
            )
    elif command.command_type == "REVOKE_TEMP_ADMIN":
        lease = session.scalar(
            select(TemporaryAdminLease).where(
                TemporaryAdminLease.revoke_command_id == command.id
            )
        )
        if lease is None or lease.state not in {"REVOKING", "OVERDUE"}:
            return lease
        zkt = session.get(ZKTDevice, lease.zkt_device_id)
        connector = session.get(Connector, zkt.connector_id) if zkt else None
        if command.status == "SUCCEEDED":
            lease.state = "REVOKED"
            lease.revoked_at = command.completed_at or observed_at
            lease.last_error = None
            if connector:
                resolve_alert(session, connector, code="ADMIN_REVOKE_OVERDUE")
        elif command.status in TERMINAL_COMMAND_STATES:
            lease.state = "OVERDUE"
            lease.last_error = (
                command.error_message
                or command.error_code
                or f"Enrollment access revoke command {command.status.lower()}."
            )
            if connector:
                upsert_alert(
                    session,
                    connector,
                    code="ADMIN_REVOKE_OVERDUE",
                    severity="CRITICAL",
                    message="Temporary administrator could not be verified as revoked.",
                    details={"lease_id": lease.lease_id},
                )
    if lease is not None:
        lease.updated_at = observed_at
    return lease


def reconcile_admin_lease_states(session: Session) -> int:
    """Repair leases left active by an older command completion path."""

    repaired = 0
    leases = session.scalars(
        select(TemporaryAdminLease).where(
            TemporaryAdminLease.state.in_(
                ["REQUESTED", "GRANTING", "REVOKING", "OVERDUE"]
            )
        )
    ).all()
    for lease in leases:
        command_id = (
            lease.grant_command_id
            if lease.state in {"REQUESTED", "GRANTING"}
            else lease.revoke_command_id
        )
        command = session.get(DeviceCommand, command_id) if command_id else None
        if command is None or command.status not in TERMINAL_COMMAND_STATES:
            continue
        previous_state = lease.state
        reconcile_admin_lease_command(session, command=command)
        if lease.state != previous_state:
            repaired += 1
    return repaired


def _requeue_punches_of_confirmed_terminal(
    session: Session, *, connector: Connector, zkt: ZKTDevice, previous_list_at: datetime | None
) -> None:
    """Punches this very terminal made before it was confirmed were set aside only for that.

    The first complete list after the confirmation decides. A punch was matched
    with the list ADD had when it arrived, and after a swap that can still be
    the old machine's list. So a punch goes back to the queue only when the list
    of people has not changed since the punch, the punch carries the CNIC itself
    and the list names the same person for the number; the sender then checks it
    again in full. All others stay set aside for a person to decide.
    """
    if (
        zkt.terminal_binding_state != "CONFIRMED"
        or not zkt.confirmed_serial
        or zkt.serial != zkt.confirmed_serial
    ):
        return
    confirmed_at = session.scalar(
        select(func.max(DeviceCommand.completed_at)).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.command_type == "PIN_TERMINAL_SERIAL",
            DeviceCommand.status == "SUCCEEDED",
        )
    )
    if confirmed_at is None or (
        previous_list_at is not None and ensure_utc(previous_list_at) >= ensure_utc(confirmed_at)
    ):
        return
    rows = session.execute(
        select(AttendanceEvent, OrdsOutbox)
        .join(OrdsOutbox, OrdsOutbox.attendance_event_id == AttendanceEvent.id)
        .where(
            AttendanceEvent.zkt_device_id == zkt.id,
            AttendanceEvent.device_serial == zkt.confirmed_serial,
            AttendanceEvent.ords_status == "QUARANTINED_MISSING_TERMINAL_PROVENANCE",
            AttendanceEvent.oracle_confirmed_at.is_(None),
            OrdsOutbox.status == "QUARANTINED_MISSING_TERMINAL_PROVENANCE",
        )
        .with_for_update(skip_locked=True)
    ).all()
    if not rows:
        return
    people = {
        user.user_id: user
        for user in session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id, DeviceUser.lifecycle_state == "ACTIVE"
            )
        ).all()
    }
    unchanged_since = zkt.last_identity_change_at and ensure_utc(zkt.last_identity_change_at)
    named_since = unchanged_since
    if unchanged_since is not None and zkt.terminal_changed_at is not None:
        # The first list of another machine is no change of its people. As long as it stays the same, a
        # punch that carries the CNIC itself counts from the board's arrival there. Not from earlier: until
        # then the board can fill in names of the former machine by itself.
        first_list_at = session.scalar(
            select(func.min(DeviceUserSnapshot.observed_at)).where(
                DeviceUserSnapshot.zkt_device_id == zkt.id,
                DeviceUserSnapshot.received_at >= zkt.terminal_changed_at,
            )
        )
        if first_list_at is not None and ensure_utc(first_list_at) >= unchanged_since:
            named_since = min(unchanged_since, ensure_utc(zkt.terminal_changed_at))
    requeued = 0
    for event, outbox in rows:
        # Before the last change of the list the number may have been somebody else's, for example a
        # test finger while the machine was set up. The arrival counts too: a machine's clock can be wrong.
        made_at = min(ensure_utc(event.device_event_time), ensure_utc(event.received_at))
        since = named_since if event.captured_cnic_lookup_hash else unchanged_since
        if since is None or made_at < since:
            continue
        user = people.get(event.user_id)
        # A punch without a CNIC may go on: the sender holds it for its identity.
        if (event.cnic_lookup_hash or event.cnic_encrypted) and (
            event.captured_cnic_lookup_hash != event.cnic_lookup_hash
            or user is None
            or user.identity_conflict_code
            or user.cnic_lookup_hash != event.cnic_lookup_hash
        ):
            continue
        event.ords_status = outbox.status = "PENDING"
        outbox.next_attempt_at = outbox.last_error = None
        # The background lane: old punches never go ahead of anybody's live ones.
        outbox.delivery_type = "FULL_HISTORY"
        requeued += 1
    if requeued:
        session.flush()  # written before the shared audit row is locked
        append_audit(
            session,
            actor=f"connector:{connector.connector_id}",
            action="ATTENDANCE_REQUEUED_AFTER_TERMINAL_CONFIRMATION",
            target_type="zkt_device",
            target_id=str(zkt.id),
            outcome="SUCCEEDED",
            after={
                "requeued_events": requeued,
                "still_held_events": len(rows) - requeued,
                "serial": zkt.confirmed_serial,
            },
        )


def apply_command_update(
    session: Session,
    *,
    connector: Connector,
    command_id: str,
    status: str,
    result: dict,
    error_code: str | None,
    error_message: str | None,
    envelope_boot_id: str | None = None,
    envelope_sent_at: datetime | None = None,
) -> DeviceCommand:
    command = session.scalar(
        select(DeviceCommand).where(
            DeviceCommand.command_id == command_id,
            DeviceCommand.connector_id == connector.id,
        )
    )
    if command is None:
        raise ValueError("Unknown command ID.")
    if command.command_type == "ESP_REBOOT":
        from zk_add.hil_reboot import apply_reboot_update

        return apply_reboot_update(session, connector=connector, command=command, status=status,
            result=result, error_code=error_code, envelope_boot_id=envelope_boot_id,
            envelope_sent_at=envelope_sent_at)
    if command.status in TERMINAL_COMMAND_STATES:
        return command
    hik_profile = connector.firmware_family == "hikvision" and command.command_type in {
        "CREATE_USER", "UPDATE_USER", "DELETE_USER"
    }
    if status == "SUCCEEDED" and hik_profile:
        payload = decrypt_json(command.payload_encrypted)
        expected = decrypt_json(command.expected_state_encrypted)
        identity = hashlib.sha256(
            f"{expected.get('serial', '')}\n{payload.get('user_id', '')}".encode()
        ).hexdigest()
        state = result.get("verified_terminal_state_fingerprint")
        valid = result.get("verified") is True and result.get(
            "verified_terminal_identity_fingerprint"
        ) == identity
        if command.command_type == "DELETE_USER":
            valid = valid and result.get("user_absent") is True
        else:
            valid = valid and isinstance(state, str) and len(state) == 64 and all(
                char in "0123456789abcdef" for char in state
            )
        if not valid:
            status = "FAILED"
            error_code = "HIK_PROFILE_POSTCONDITION_FAILED"
            error_message = "Terminal profile verification did not satisfy command postconditions."
    if status == "SUCCEEDED" and command.command_type == "DELETE_USER" and not hik_profile:
        before_count = result.get("attendance_count_before")
        after_count = result.get("attendance_count_after")
        if result.get("user_absent") is not True or before_count != after_count:
            status = "FAILED"
            error_code = "DELETE_POSTCONDITION_FAILED"
            error_message = (
                "Delete verification did not prove user absence with unchanged attendance count."
            )
    if command.command_type == "APPLY_CONFIG":
        from zk_add.comm_keys import reconcile_comm_key_command, sanitize_comm_key_result

        result = sanitize_comm_key_result(result)
        status, error_code, safe_message = reconcile_comm_key_command(
            session,
            connector=connector,
            command=command,
            status=status,
            result=result,
            error_code=error_code,
        )
        if safe_message:
            error_message = safe_message
        elif status in TERMINAL_COMMAND_STATES and status != "SUCCEEDED":
            error_message = "COMM Key operation did not satisfy its verified postconditions."
    now = utc_now()
    # A repeated order is acknowledged again while the machine still works on it.
    if not (status == "ACKNOWLEDGED" and command.status == "RUNNING"):
        command.status = status
    if status == "ACKNOWLEDGED":
        command.acknowledged_at = command.acknowledged_at or now
    elif status == "RUNNING":
        command.started_at = command.started_at or now
    elif status in {"WAITING_FOR_DEVICE", "WAITING_FOR_ZKT", "RETRYING"}:
        command.error_code = error_code
        command.error_message = error_message
    elif status in TERMINAL_COMMAND_STATES:
        command.completed_at = now
        command.result = result
        command.error_code = error_code
        command.error_message = error_message
        if command.command_type == "PIN_TERMINAL_SERIAL":
            zkt = connector.zkt_device
            if zkt and status == "SUCCEEDED" and result.get("expected_serial") == zkt.serial:
                zkt.expected_serial = zkt.serial
                zkt.confirmed_serial = zkt.serial
                zkt.terminal_binding_state = "CONFIRMED"
                zkt.writes_disabled_reason = "STABILITY_CERTIFICATION_PENDING"
            elif zkt:
                zkt.terminal_binding_state = "SERIAL_CONFIRMATION_REQUIRED"
                zkt.certification_state = "READ_ONLY"
                zkt.writes_disabled_reason = "TERMINAL_SERIAL_PIN_FAILED"
    session.add(
        DeviceCommandEvent(
            command_id=command.id,
            status=status,
            details={"result": result, "error_code": error_code, "error_message": error_message},
        )
    )
    if (
        command.command_type in {"CREATE_USER", "UPDATE_USER", "DELETE_USER"}
        and status in TERMINAL_COMMAND_STATES
    ):
        apply_user_command_terminal_state(session, command=command, status=status)
    lease = reconcile_admin_lease_command(session, command=command, now=now)
    if lease is not None and status == "SUCCEEDED":
        lease_user = session.get(DeviceUser, lease.device_user_id)
        if lease_user is not None:
            apply_verified_terminal_fingerprints(lease_user, result)
    append_audit(
        session,
        actor=f"connector:{connector.connector_id}",
        action=f"COMMAND_{command.command_type}_{status}",
        target_type="command",
        target_id=command.command_id,
        outcome=status,
        after={"error_code": error_code, "result": redact_context(result)},
    )
    return command


def apply_user_command_terminal_state(
    session: Session, *, command: DeviceCommand, status: str
) -> None:
    payload = decrypt_json(command.payload_encrypted)
    desired = decrypt_json(command.desired_state_encrypted)
    user_key = payload.get("user_key") or desired.get("user_key")
    if not user_key:
        return
    user = session.scalar(select(DeviceUser).where(DeviceUser.user_key == user_key))
    if user is None:
        return
    user.current_command_id = None
    user.updated_at = utc_now()
    zkt = session.get(ZKTDevice, user.zkt_device_id)
    if command.command_type == "CREATE_USER" and zkt is not None:
        added_to = decrypt_json(command.expected_state_encrypted).get("serial")
        if added_to not in {None, zkt.serial, zkt.identity_snapshot_serial}:
            status = "FAILED"  # Added to the machine the board was on before, not to this one.
    if status != "SUCCEEDED":
        if command.command_type == "CREATE_USER" and user.lifecycle_state == "PENDING":
            user.lifecycle_state = "CREATE_FAILED"
        return
    edited_user_id = payload.get("user_id")
    if (
        command.command_type in {"CREATE_USER", "UPDATE_USER", "DELETE_USER"}
        and edited_user_id is not None
        and str(edited_user_id) != user.user_id
    ):
        # The machine's user list gave this place (UID) to another terminal
        # user ID while the command was on its way: the saved row is another
        # person's now. Nothing of the command is written onto it, neither
        # the edit's name, CNIC, role and fingerprints nor "deleted"; only
        # the finished command lets go of the row. (Also for CREATE_USER: the
        # user list makes an added person ACTIVE before the result arrives.)
        return
    if command.command_type == "CREATE_USER":
        user.present = True
        user.lifecycle_state = "ACTIVE"
        user.observed_at = utc_now()
        user.row_version += 1
    elif command.command_type == "UPDATE_USER":
        cnic_before = (user.cnic_encrypted, user.cnic_lookup_hash, user.cnic_last4)
        user.display_name = desired["display_name"]
        user.cnic_encrypted = encrypt_cnic(desired["cnic"])
        user.cnic_lookup_hash = cnic_lookup(desired["cnic"])
        user.cnic_last4 = desired["cnic"][-4:]
        user.shift_worker = bool(desired["shift_worker"])
        user.privilege = int(desired["privilege"])
        user.machine_name_encrypted = encrypt_text(desired["machine_name"])
        user.row_version += 1
    elif command.command_type == "DELETE_USER":
        user.present = False
        user.lifecycle_state = "DELETED"
        user.deleted_at = utc_now()
        user.deleted_by = command.actor
        user.row_version += 1
    if command.command_type in {"CREATE_USER", "UPDATE_USER"}:
        apply_verified_terminal_fingerprints(user, command.result or {})
    if zkt and command.command_type in {"CREATE_USER", "UPDATE_USER", "DELETE_USER"}:
        reconcile_device_user_identity_conflicts(
            session, connector=zkt.connector, zkt=zkt
        )
    if command.command_type == "UPDATE_USER":
        record_user_update_cnic_change(
            session, command=command, user=user, desired=desired, cnic_before=cnic_before,
            edited_user_id=edited_user_id,
        )


def record_user_update_cnic_change(
    session: Session,
    *,
    command: DeviceCommand,
    user: DeviceUser,
    desired: dict,
    cnic_before: tuple[str | None, str | None, str | None],
    edited_user_id: object = None,
) -> None:
    """Record the CNIC change of a successful user update (docs/cnic-change.md).

    The device sends its fresh user list before the result of the edit, so the
    user row may already hold the new CNIC here. The CNIC being replaced was
    saved with the request for that case.

    ``edited_user_id`` is the terminal user ID the edit was made for. When the
    row holds another user ID by now (its place on the machine was handed on),
    that is another person and no change is recorded.
    """
    from zk_add.cnic_change import record_change

    if edited_user_id is not None and str(edited_user_id) != user.user_id:
        return
    old_encrypted, old_hash, old_last4 = cnic_before
    try:
        if old_hash == user.cnic_lookup_hash:
            previous = normalize_cnic(desired.get("previous_cnic"))
            if previous is None:
                return
            old_encrypted, old_hash, old_last4 = (
                encrypt_cnic(previous), cnic_lookup(previous), previous[-4:]
            )
        decision = desired.get("past_attendance")
    except Exception:
        return  # Recording a CNIC change never fails the user update.
    record_change(
        session,
        user=user,
        old_cnic_encrypted=old_encrypted,
        old_cnic_lookup_hash=old_hash,
        old_cnic_last4=old_last4,
        source="OPERATOR_EDIT",
        actor=command.actor,
        # No choice came with the edit (a screen that does not ask for one):
        # nothing is moved, the operator is asked on the change's card.
        decision=decision if decision in {"UPDATE", "KEEP"} else "PENDING",
        command_id=command.id,
    )


def create_admin_lease(
    session: Session,
    *,
    connector: Connector,
    user: DeviceUser,
    idempotency_key: str,
    actor: str,
) -> tuple[TemporaryAdminLease, DeviceCommand]:
    if user.privilege != 0 or not user.present:
        raise ValueError("Only a present regular user can receive a temporary admin lease.")
    zkt = require_writable_user_profile(connector, "admin_lease")
    fingerprint_preconditions = terminal_fingerprint_preconditions(user)
    active = session.scalar(
        select(TemporaryAdminLease).where(
            TemporaryAdminLease.zkt_device_id == zkt.id,
            TemporaryAdminLease.state.in_(
                ["REQUESTED", "GRANTING", "ACTIVE", "REVOKING", "OVERDUE"]
            ),
        )
    )
    if active:
        raise ValueError(f"Device already has active lease {active.lease_id}.")
    lease_id = str(uuid4())
    command = create_command(
        session,
        connector=connector,
        command_type="GRANT_TEMP_ADMIN",
        payload={
            "lease_id": lease_id,
            "uid": user.uid,
            "user_id": user.user_id,
            "duration_seconds": 600,
        },
        expected_state={
            "serial": zkt.serial,
            "uid": user.uid,
            "user_id": user.user_id,
            "privilege": 0,
            "row_version": user.row_version,
            **fingerprint_preconditions,
        },
        desired_state={"privilege": 14},
        idempotency_key=idempotency_key,
        actor=actor,
        # The grant request may wait for the device for up to ten minutes. The
        # enrollment lease itself starts only after the terminal elevation has
        # been reread and verified by firmware.
        expires_in_seconds=600,
    )
    lease = TemporaryAdminLease(
        lease_id=lease_id,
        zkt_device_id=zkt.id,
        device_user_id=user.id,
        state="GRANTING",
        original_privilege=0,
        grant_command_id=command.id,
    )
    session.add(lease)
    session.flush()
    return lease, command


def queue_due_revokes(session: Session) -> list[DeviceCommand]:
    now = utc_now()
    commands: list[DeviceCommand] = []
    leases = session.scalars(
        select(TemporaryAdminLease).where(
            TemporaryAdminLease.state.in_(["ACTIVE", "OVERDUE"]),
            TemporaryAdminLease.expires_at != None,  # noqa: E711
            TemporaryAdminLease.expires_at <= now,
        )
    ).all()
    for lease in leases:
        if lease.revoke_command_id:
            existing = session.get(DeviceCommand, lease.revoke_command_id)
            if existing and existing.status not in {
                "FAILED",
                "EXPIRED",
                "CANCELED",
                "CANCELLED",
            }:
                continue
        zkt = session.get(ZKTDevice, lease.zkt_device_id)
        connector = session.get(Connector, zkt.connector_id) if zkt else None
        user = session.get(DeviceUser, lease.device_user_id)
        if connector is None or user is None:
            continue
        try:
            command = create_command(
                session,
                connector=connector,
                command_type="REVOKE_TEMP_ADMIN",
                payload={"lease_id": lease.lease_id, "uid": user.uid, "user_id": user.user_id},
                expected_state={
                    "serial": zkt.serial,
                    "uid": user.uid,
                    "user_id": user.user_id,
                    "privilege": 14,
                    **terminal_fingerprint_preconditions(user),
                },
                desired_state={"privilege": 0},
                idempotency_key=f"revoke:{lease.lease_id}:{lease.revoke_command_id or 0}",
                actor="system:lease-watchdog",
                expires_in_seconds=None,
            )
        except ValueError as exc:
            lease.state = "OVERDUE"
            lease.last_error = str(exc)
            lease.updated_at = now
            upsert_alert(
                session,
                connector,
                code="ADMIN_REVOKE_OVERDUE",
                severity="CRITICAL",
                message="Temporary administrator is overdue and the connector cannot accept a revoke command.",
                details={"lease_id": lease.lease_id},
            )
            continue
        lease.revoke_command_id = command.id
        lease.state = "REVOKING"
        lease.updated_at = now
        commands.append(command)
    return commands
