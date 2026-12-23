from __future__ import annotations

import asyncio
import base64
from contextlib import contextmanager, nullcontext
import hashlib
import json
import time
from datetime import datetime, timedelta, timezone

import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import create_engine, event as sqlalchemy_event, func, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

import zk_add.worker as worker
import zk_add.web as add_web
from zk_add.attendance_batches import (
    attendance_quarantine_summary,
    payload_digest,
    reveal_attendance_quarantine,
    review_attendance_quarantine,
    settle_attendance_batch,
)
from zk_add.attendance_recovery import (
    advance_attendance_recovery_jobs,
    build_recovery_preview,
    create_recovery_job,
)
from zk_add.crypto import (
    cnic_lookup,
    decrypt_cnic,
    decrypt_json,
    decrypt_text,
    encrypt_cnic,
    encrypt_text,
)
from zk_add.comm_keys import (
    create_comm_key_change,
    decrypt_managed_key,
    expire_staged_comm_key_operations,
    sanitize_comm_key_result,
    serialize_comm_key_state,
)
from zk_add.db import Base, SessionLocal
from zk_add.identity import build_machine_name
from zk_add.identity_conflicts import (
    build_identity_conflict_report,
    create_same_employee_resolution,
)
from zk_add.models import (
    AttendanceDeliverySweep,
    AttendanceRecoveryItem,
    AttendanceRecoveryJob,
    AttendanceBatchItem,
    AttendanceBatchReceipt,
    AttendanceEvent,
    AuditEvent,
    Connector,
    ConnectorCredential,
    ConnectorCommKeyState,
    CommKeyOperation,
    DeviceAlert,
    DeviceCommand,
    DeviceConnectionEvent,
    DeviceTelemetry,
    DeviceUser,
    HistoricalCurrentIdentityResolution,
    IdentityConflictResolution,
    IdentityTombstone,
    OnboardingNonce,
    OracleReceipt,
    OrdsOutbox,
    TemporaryAdminLease,
    TerminalRecordManifest,
    UserDeletionItem,
)
from zk_add.onboarding import derive_bootstrap_secret, verify_onboarding_signature
from zk_add.ota import (
    FirmwareCampaign,
    FirmwareDeployment,
    FirmwareEvent,
    FirmwareRelease,
    previous_firmware_return_evidence,
)
from zk_add.protocol import body_sha256, sign_request, signature_material
from zk_add.schemas import (
    AttendanceBatchRequest,
    AttendanceEventIn,
    AttendanceRecoveryFilter,
    Envelope,
    HeartbeatPayload,
    CommKeyChangeRequest,
    OracleReceiptBatchRequest,
    UserCreateRequest,
    UserSnapshotRequest,
    UserSnapshotRow,
    UserUpdateRequest,
)
from zk_add.security import (
    ADMIN_COOKIE,
    AdminContext,
    create_admin_session,
    hash_admin_password,
    require_step_up,
)
from zk_add.service import (
    advance_user_deletion_jobs,
    apply_command_update,
    build_historical_identity_report,
    cancel_user_deletion_job,
    create_admin_lease,
    create_command,
    create_device_user_command,
    create_historical_directory_identity,
    create_historical_event_group_identity,
    create_historical_identity_alias,
    create_user_deletion_job,
    delete_device_user_command,
    ingest_attendance,
    onboard_connector,
    oracle_payload,
    repair_verified_active_identity_backlog,
    repair_verified_tombstone_backlog,
    repair_attendance_delivery_backlog,
    replace_user_snapshot,
    resolve_message_rejection,
    record_oracle_receipts,
    reconcile_admin_lease_states,
    serialize_command,
    serialize_user_deletion_job,
    resolve_historical_event_group_to_current_identity,
    update_device_user_command,
    update_heartbeat,
    upsert_alert,
)
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now
from zk_add.web import app, get_db
from zk_add.worker import (
    ORDS_DELIVERY_BATCH_SIZE,
    ORDS_DELIVERY_CONCURRENCY,
    ORDS_FIRMWARE_AUDIT_BATCH_SIZE,
    apply_confirmed_membership_audit_failure,
    apply_confirmed_membership_missing,
    apply_firmware_receipt_audit_failure,
    apply_firmware_receipt_missing,
    apply_ords_confirmation,
    apply_ords_delivery_result,
    claim_confirmed_membership_audit_batch,
    claim_firmware_receipt_audit_batch,
    event_uid_is_valid,
    ords_delivery_metrics,
    ords_delivery_succeeded,
    ords_circuit_is_open,
    ords_circuit_retry_after_seconds,
    ords_failure_category,
    ords_failure_is_permanent,
    ords_membership_missing,
    reconcile_ords_delivery_alerts,
    record_ords_route_result,
)


MAC = "e0:72:a1:d6:f3:28"
SERIAL = "ADZV211860253"
CNIC = "3520212345671"


def test_ords_delivery_defaults_drain_retry_backlog_in_bounded_batches():
    assert ORDS_DELIVERY_BATCH_SIZE == 100
    assert 1 <= ORDS_DELIVERY_CONCURRENCY <= ORDS_DELIVERY_BATCH_SIZE
    assert ORDS_DELIVERY_BATCH_SIZE <= 500
    assert 1 <= ORDS_FIRMWARE_AUDIT_BATCH_SIZE <= 500


def test_historical_delivery_sweep_recreates_missing_outbox_idempotently(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector)
    accepted, duplicates = ingest_attendance(
        db, connector=connector, events=[event(event_uid="e" * 64)]
    )
    assert accepted == ["e" * 64] and duplicates == []
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "e" * 64))
    assert row is not None
    outbox = db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id))
    assert outbox is not None
    db.delete(outbox)
    db.flush()

    first = repair_attendance_delivery_backlog(db, limit=10)
    db.flush()
    restored = db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id))
    assert restored is not None
    assert restored.status == "PENDING"
    assert first["outbox_created"] == 1

    second = repair_attendance_delivery_backlog(db, limit=10)
    assert second["outbox_created"] == 0
    assert db.scalar(select(AttendanceDeliverySweep).where(AttendanceDeliverySweep.id == 1))


def test_historical_delivery_sweep_does_not_reset_ords_retry_backoff(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector)
    ingest_attendance(db, connector=connector, events=[event(event_uid="f" * 64)])
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "f" * 64))
    assert row is not None
    outbox = db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id))
    assert outbox is not None
    outbox.status = "FAILED_RETRYABLE"
    outbox.next_attempt_at = utc_now() + timedelta(minutes=5)
    outbox.last_error = "HTTP_503"
    db.flush()

    repair_attendance_delivery_backlog(db, limit=10)
    assert outbox.status == "FAILED_RETRYABLE"
    assert outbox.last_error == "HTTP_503"


def test_unchanged_identity_holds_wait_for_revision_or_bounded_audit(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    ingest_attendance(db, connector=connector, events=[event(event_uid="f1" * 32, user_id="unknown")])
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "f1" * 32))
    assert row.ords_status in {"BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT"}
    first = repair_attendance_delivery_backlog(db, limit=10)
    assert first["scanned"] == 1 and row.identity_retry_after > utc_now()
    for _ in range(3):
        assert repair_attendance_delivery_backlog(db, limit=10)["scanned"] == 0
    connector.zkt_device.identity_snapshot_revision += 1
    assert repair_attendance_delivery_backlog(db, limit=10)["scanned"] == 1
    repair_attendance_delivery_backlog(db, limit=10)  # Wrap the bounded cursor.
    row.identity_retry_after = utc_now() - timedelta(seconds=1)
    assert repair_attendance_delivery_backlog(db, limit=10)["scanned"] == 1
    assert row.cnic_lookup_hash is None


def test_ords_transport_circuit_uses_bounded_exponential_backoff(monkeypatch):
    monkeypatch.setattr(worker, "_ords_circuit_failures", 0)
    monkeypatch.setattr(worker, "_ords_circuit_open_until", 0.0)

    record_ords_route_result(
        status=None,
        transport_error="ConnectTimeout",
        now=100.0,
    )
    assert ords_circuit_is_open(now=100.0)
    assert ords_circuit_retry_after_seconds(now=100.0) == 15
    assert not ords_circuit_is_open(now=115.0)

    record_ords_route_result(
        status=None,
        transport_error="ConnectTimeout",
        now=115.0,
    )
    assert ords_circuit_retry_after_seconds(now=115.0) == 30

    for failure_index in range(2, 10):
        record_ords_route_result(
            status=None,
            transport_error="ConnectTimeout",
            now=115.0 + failure_index,
        )
    assert ords_circuit_retry_after_seconds(now=125.0) <= 300
    assert ords_circuit_retry_after_seconds(now=125.0) > 0


def test_any_http_response_closes_ords_transport_circuit(monkeypatch):
    monkeypatch.setattr(worker, "_ords_circuit_failures", 4)
    monkeypatch.setattr(worker, "_ords_circuit_open_until", 500.0)

    record_ords_route_result(
        status=503,
        transport_error=None,
        now=100.0,
    )

    assert not ords_circuit_is_open(now=100.0)
    assert ords_circuit_retry_after_seconds(now=100.0) == 0
    assert worker._ords_circuit_failures == 0


def test_ords_transport_failure_pauses_parallel_worker_paths(monkeypatch):
    monkeypatch.setattr(worker, "_ords_circuit_failures", 0)
    monkeypatch.setattr(worker, "_ords_circuit_open_until", 0.0)
    monkeypatch.setattr(worker, "_ords_request_lock", asyncio.Lock())
    monkeypatch.setattr(settings, "ords_base_url", "https://example.invalid/ords")
    monkeypatch.setattr(settings, "ords_username", "test-user")
    monkeypatch.setattr(settings, "ords_password", "test-password")

    claim_counts = {"firmware": 0, "confirmed": 0}
    request_count = 0

    def claim_firmware(_limit):
        claim_counts["firmware"] += 1
        return [(1, "a" * 64, 1)]

    def claim_confirmed(_limit):
        claim_counts["confirmed"] += 1
        return [(2, "b" * 64, 2)]

    async def fail_membership_check(_client, _url, _claims):
        nonlocal request_count
        request_count += 1
        await asyncio.sleep(0)
        return None, None, "ConnectTimeout", False

    monkeypatch.setattr(worker, "claim_firmware_receipt_audit_batch", claim_firmware)
    monkeypatch.setattr(worker, "claim_confirmed_membership_audit_batch", claim_confirmed)
    monkeypatch.setattr(worker, "post_ords_membership_check", fail_membership_check)
    monkeypatch.setattr(worker, "session_scope", lambda: nullcontext(object()))
    monkeypatch.setattr(
        worker,
        "apply_firmware_receipt_audit_failure",
        lambda *_args, **_kwargs: None,
    )
    monkeypatch.setattr(
        worker,
        "apply_confirmed_membership_audit_failure",
        lambda *_args, **_kwargs: None,
    )

    async def run_parallel_paths():
        await asyncio.gather(
            worker.audit_firmware_receipts_batch(limit=1),
            worker.audit_confirmed_membership_batch(limit=1),
        )

    asyncio.run(run_parallel_paths())

    assert request_count == 1
    assert sum(claim_counts.values()) == 1
    assert ords_circuit_is_open()


def test_ords_delivery_preflight_prevents_transport_failure_fanout(monkeypatch):
    monkeypatch.setattr(worker, "_ords_circuit_failures", 0)
    monkeypatch.setattr(worker, "_ords_circuit_open_until", 0.0)
    monkeypatch.setattr(worker, "_ords_request_lock", asyncio.Lock())
    monkeypatch.setattr(settings, "ords_base_url", "https://example.invalid/ords")
    monkeypatch.setattr(settings, "ords_username", "test-user")
    monkeypatch.setattr(settings, "ords_password", "test-password")

    claims = [
        (1, {"event_uid": "a" * 64}, 1, False),
        (2, {"event_uid": "b" * 64}, 2, True),
    ]
    membership_requests = 0
    delivery_requests = 0
    failed_claims: list[int] = []

    async def fail_membership_check(_client, _url, requested_claims):
        nonlocal membership_requests
        membership_requests += 1
        assert requested_claims == claims
        return None, None, "ConnectTimeout", False

    async def unexpected_delivery(*_args, **_kwargs):
        nonlocal delivery_requests
        delivery_requests += 1
        raise AssertionError("delivery must not fan out after the route probe fails")

    monkeypatch.setattr(worker, "claim_ords_batch", lambda _limit: claims)
    monkeypatch.setattr("zk_add.attendance_force_delivery.split_claims", lambda rows: (rows, []))
    monkeypatch.setattr("zk_add.zkt_oracle_delivery.split_claims", lambda rows: (rows, []))
    monkeypatch.setattr(worker, "post_ords_membership_check", fail_membership_check)
    monkeypatch.setattr(worker, "post_ords_claim", unexpected_delivery)
    monkeypatch.setattr(worker, "session_scope", lambda: nullcontext(object()))
    monkeypatch.setattr(
        worker,
        "apply_ords_membership_failure",
        lambda _session, *, claimed_id, **_kwargs: failed_claims.append(claimed_id),
    )

    asyncio.run(worker.deliver_ords_batch(limit=2, concurrency=2))

    assert membership_requests == 1
    assert delivery_requests == 0
    assert failed_claims == [1, 2]
    assert ords_circuit_is_open()


def test_ords_delivery_preflight_sends_only_proven_missing_events(monkeypatch):
    monkeypatch.setattr(worker, "_ords_circuit_failures", 0)
    monkeypatch.setattr(worker, "_ords_circuit_open_until", 0.0)
    monkeypatch.setattr(worker, "_ords_request_lock", asyncio.Lock())
    monkeypatch.setattr(settings, "ords_base_url", "https://example.invalid/ords")
    monkeypatch.setattr(settings, "ords_username", "test-user")
    monkeypatch.setattr(settings, "ords_password", "test-password")

    existing_uid = "a" * 64
    missing_uid = "b" * 64
    claims = [
        (1, {"event_uid": existing_uid}, 1, False),
        (2, {"event_uid": missing_uid}, 2, False),
    ]
    delivered_claims: list[int] = []
    confirmed_claims: list[int] = []
    applied_results: list[int] = []

    async def check_membership(_client, _url, requested_claims):
        assert requested_claims == claims
        return (
            200,
            {
                "success": True,
                "received_count": 2,
                "existing_count": 1,
                "missing_count": 1,
                "missing_event_uids": [missing_uid],
            },
            None,
            True,
        )

    async def deliver_missing(_client, _semaphore, _url, claim):
        delivered_claims.append(claim[0])
        return claim[0], claim[2], 201, {"success": True}, None, True

    monkeypatch.setattr(worker, "claim_ords_batch", lambda _limit: claims)
    monkeypatch.setattr("zk_add.attendance_force_delivery.split_claims", lambda rows: (rows, []))
    monkeypatch.setattr("zk_add.zkt_oracle_delivery.split_claims", lambda rows: (rows, []))
    monkeypatch.setattr(worker, "post_ords_membership_check", check_membership)
    monkeypatch.setattr(worker, "post_ords_claim", deliver_missing)
    monkeypatch.setattr(worker, "session_scope", lambda: nullcontext(object()))
    monkeypatch.setattr(
        worker,
        "apply_ords_confirmation",
        lambda _session, *, claimed_id, **_kwargs: confirmed_claims.append(claimed_id),
    )
    monkeypatch.setattr(
        worker,
        "apply_ords_delivery_result",
        lambda _session, *, claimed_id, **_kwargs: applied_results.append(claimed_id),
    )

    asyncio.run(worker.deliver_ords_batch(limit=2, concurrency=2))

    assert confirmed_claims == [1]
    assert delivered_claims == [2]
    assert applied_results == [2]
    assert not ords_circuit_is_open()


@pytest.fixture()
def db() -> Session:
    settings.pii_fernet_key = Fernet.generate_key().decode()
    settings.pii_lookup_key = "test-lookup-key-with-enough-entropy"
    settings.fleet_root_secret = "test-fleet-root-secret-with-enough-entropy"
    settings.admin_username = "StateHealthAdmin"
    settings.admin_password_hash = hash_admin_password("correct-password")
    settings.admin_cookie_secure = False
    settings.comm_key_management_enabled = True
    settings.comm_key_reveal_enabled = True
    settings.comm_key_secret_fernet_key = Fernet.generate_key().decode()
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        yield session
    app.dependency_overrides.clear()


def connector_fixture(
    db: Session,
    *,
    hardware_id: str = MAC,
    expected_serial: str | None = SERIAL,
) -> Connector:
    connector, _token, _created = onboard_connector(
        db,
        hardware_id=hardware_id,
        zone_id="ZONE-SLICTOWER-3FL",
        zone_name="ZONE-SLICTOWER-3FL",
        device_id="1",
        firmware_version="2.1.0",
        expected_serial=expected_serial,
        actor="test",
        ip_address="127.0.0.1",
    )
    db.commit()
    return connector


def make_writable(connector: Connector) -> None:
    connector.connected = True
    connector.lifecycle_state = "ONLINE"
    zkt = connector.zkt_device
    assert zkt is not None
    zkt.serial = SERIAL
    zkt.online = True
    zkt.connection_state = "ONLINE"
    zkt.certification_state = "CERTIFIED"
    zkt.snapshot_complete = True
    zkt.user_count = zkt.user_count or 0
    zkt.attendance_count = zkt.attendance_count or 0
    zkt.capability_profile = {
        "observed_user_record_bytes": 72,
        "read_users": True,
        "read_attendance": True,
        "user_write": True,
        "create_user": True,
        "delete_user": True,
        "admin_lease": True,
        "protocol_restart": True,
        "name_bytes": 24,
    }


def snapshot_user(
    db: Session,
    connector: Connector,
    *,
    uid: str = "7",
    user_id: str = "1007",
    name: str = f"Ayesha-{CNIC}",
    privilege: int = 0,
    terminal_identity_fingerprint: str | None = None,
    terminal_state_fingerprint: str | None = None,
) -> DeviceUser:
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id=f"snapshot-{uid}-{user_id}",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(
                    uid=uid,
                    user_id=user_id,
                    name=name,
                    privilege=privilege,
                    terminal_identity_fingerprint=terminal_identity_fingerprint,
                    terminal_state_fingerprint=terminal_state_fingerprint,
                )
            ],
        ),
    )
    db.flush()
    return db.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == connector.zkt_device.id,
            DeviceUser.uid == uid,
            DeviceUser.lifecycle_state == "ACTIVE",
        )
    )


def event(
    *,
    event_uid: str,
    user_id: str = "1007",
    raw_name: str | None = None,
    uid: str | None = "7",
):
    return AttendanceEventIn(
        event_uid=event_uid,
        uid=uid,
        user_id=user_id,
        raw_name=raw_name,
        device_event_time=utc_now(),
        captured_at=utc_now(),
        source="LIVE",
        punch=0,
        status=0,
        clock_quality="OK",
        raw_event={"raw_name": raw_name, "safe": "retained"},
    )


def test_historical_identity_alias_repairs_blocked_events_and_is_idempotent(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    target = snapshot_user(
        db,
        connector,
        uid="61",
        user_id="13",
        name=f"NoumanI-{CNIC}",
    )
    accepted, duplicates = ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="a" * 64,
                user_id="CL04209",
                raw_name=None,
            )
        ],
    )
    db.flush()
    assert accepted == ["a" * 64]
    assert duplicates == []
    blocked = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "a" * 64)
    )
    assert blocked is not None
    assert blocked.ords_status == "BLOCKED_IDENTITY"
    assert blocked.cnic_encrypted is None

    with pytest.raises(ValueError, match="does not match"):
        create_historical_identity_alias(
            db,
            connector=connector,
            source_user_id="CL04209",
            source_cnic="1111111111111",
            target_user=target,
            reason="Untrusted evidence must fail closed.",
            idempotency_key="alias-wrong-evidence",
            actor="StateHealthAdmin",
        )
    assert db.scalar(select(IdentityTombstone)) is None

    alias, repaired = create_historical_identity_alias(
        db,
        connector=connector,
        source_user_id="CL04209",
        source_cnic=CNIC,
        target_user=target,
        reason="Oracle retained one unique CNIC for this historical terminal identity.",
        idempotency_key="test-alias-key",
        actor="StateHealthAdmin",
    )
    db.flush()
    assert alias.user_id == "CL04209"
    assert alias.device_user_id == target.id
    assert repaired == 1
    assert blocked.device_user_id == target.id
    assert blocked.identity_resolution_status == "RESOLVED_HISTORICAL_ALIAS"
    assert blocked.identity_repair_reason == "VERIFIED_HISTORICAL_ALIAS"
    assert blocked.ords_status == "BLOCKED_IDENTITY"
    assert decrypt_cnic(blocked.cnic_encrypted) == CNIC
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == blocked.id)
    )
    assert outbox is not None
    assert outbox.status == "BLOCKED_IDENTITY"

    replay, replay_repaired = create_historical_identity_alias(
        db,
        connector=connector,
        source_user_id="CL04209",
        source_cnic=CNIC,
        target_user=target,
        reason="Idempotent operator retry.",
        idempotency_key="test-alias-key",
        actor="StateHealthAdmin",
    )
    assert replay.id == alias.id
    assert replay_repaired == 0



def test_historical_directory_identity_repairs_deleted_service_number_user(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    source = snapshot_user(
        db,
        connector,
        uid="7",
        user_id="03981",
        name="Hamza Nawab",
    )
    source.present = False
    source.lifecycle_state = "DELETED"
    source.deleted_at = utc_now()
    db.flush()
    accepted, duplicates = ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="d" * 64,
                user_id="03981",
                raw_name="Hamza Nawab",
            )
        ],
    )
    assert accepted == ["d" * 64]
    assert duplicates == []
    blocked = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "d" * 64)
    )
    assert blocked is not None
    assert blocked.ords_status == "BLOCKED_IDENTITY"

    with pytest.raises(ValueError, match="service number"):
        create_historical_directory_identity(
            db,
            connector=connector,
            source_user=source,
            source_cnic=CNIC,
            directory_employee_id="5294",
            directory_service_number="3982",
            directory_employee_name="Hamza Nawab",
            directory_zone_code="75",
            expected_version=source.row_version,
            reason="Reject mismatched directory evidence.",
            idempotency_key="directory-mismatch",
            actor="StateHealthAdmin",
        )

    tombstone, repaired = create_historical_directory_identity(
        db,
        connector=connector,
        source_user=source,
        source_cnic=CNIC,
        directory_employee_id="5294",
        directory_service_number="3981",
        directory_employee_name="Hamza Nawab",
        directory_zone_code="75",
        expected_version=source.row_version,
        reason="Exact HR service number and employee name verified.",
        idempotency_key="directory-verified",
        actor="StateHealthAdmin",
    )
    db.flush()
    assert repaired == 1
    assert tombstone.device_user_id == source.id
    assert decrypt_cnic(tombstone.cnic_encrypted) == CNIC
    assert decrypt_cnic(source.cnic_encrypted) == CNIC
    assert blocked.identity_resolution_status == "RESOLVED_DIRECTORY_EVIDENCE"
    assert blocked.identity_repair_reason == "VERIFIED_HR_DIRECTORY_EVIDENCE"
    assert blocked.ords_status == "BLOCKED_IDENTITY"
    assert decrypt_cnic(blocked.cnic_encrypted) == CNIC
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == blocked.id)
    )
    assert outbox is not None
    assert outbox.status == "BLOCKED_IDENTITY"

    replay, replay_repaired = create_historical_directory_identity(
        db,
        connector=connector,
        source_user=source,
        source_cnic=CNIC,
        directory_employee_id="5294",
        directory_service_number="03981",
        directory_employee_name="Hamza Nawab",
        directory_zone_code="75",
        expected_version=source.row_version,
        reason="Idempotent directory evidence retry.",
        idempotency_key="directory-verified",
        actor="StateHealthAdmin",
    )
    assert replay.id == tombstone.id
    assert replay_repaired == 0



def test_historical_identity_report_attributes_only_unambiguous_deleted_users(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    source = snapshot_user(
        db,
        connector,
        uid="34",
        user_id="CL04197",
        name="Dr M Sohail Khan",
    )
    source.present = False
    source.lifecycle_state = "DELETED"
    source.deleted_at = utc_now()
    db.flush()
    accepted, duplicates = ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="e" * 64,
                user_id="CL04197",
                raw_name="Dr M Sohail Khan",
                uid="34",
            ),
            event(
                event_uid="f" * 64,
                user_id="not-in-snapshot",
                raw_name=None,
            ),
        ],
    )
    assert accepted == ["e" * 64, "f" * 64]
    assert duplicates == []
    before = db.scalar(
        select(func.count()).select_from(AttendanceEvent)
    )

    report = build_historical_identity_report(
        db,
        zkt=connector.zkt_device,
    )

    assert report["totals"] == {
        "unresolved_events": 2,
        "blocked_identity": 2,
        "quarantined_identity_reuse": 0,
        "attributed_to_deleted_users": 1,
        "unassigned_events": 1,
        "actionable_event_groups": 1,
        "candidate_users": 1,
    }
    assert report["rows"][0]["source_user_key"] == source.user_key
    assert report["rows"][0]["user_id"] == "CL04197"
    assert report["rows"][0]["event_count"] == 1
    assert report["rows"][0]["resolution_path"] == "HR_DIRECTORY_EVIDENCE"
    assert report["rows"][0]["operator_actionable"] is True
    assert len(report["unassigned_groups"]) == 1
    assert report["unassigned_groups"][0]["user_id"] == "not-in-snapshot"
    assert report["unassigned_groups"][0]["uid"] == "7"
    assert report["unassigned_groups"][0]["resolution_path"] == (
        "HR_DIRECTORY_EVENT_GROUP"
    )
    assert report["unassigned_groups"][0]["operator_actionable"] is True
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == before


def test_historical_event_group_identity_repairs_exact_orphan_without_touching_live_user(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="2" * 64,
                user_id="CL04999",
                raw_name="Former Employee",
                uid="77",
            ),
            event(
                event_uid="3" * 64,
                user_id="CL04999",
                raw_name="Former Employee",
                uid="77",
            ),
        ],
    )
    report = build_historical_identity_report(db, zkt=connector.zkt_device)
    candidate = report["unassigned_groups"][0]
    assert candidate["event_count"] == 2
    assert candidate["operator_actionable"] is True

    with pytest.raises(ValueError, match="changed since it was selected"):
        create_historical_event_group_identity(
            db,
            connector=connector,
            group_token="0" * 64,
            source_user_id="CL04999",
            source_uid="77",
            source_cnic=CNIC,
            directory_employee_id="5294",
            directory_service_number="CL04999",
            directory_employee_name="Former Employee",
            directory_zone_code="75",
            reason="Reject a stale historical event group.",
            idempotency_key="event-group-stale",
            actor="StateHealthAdmin",
        )

    tombstone, repaired = create_historical_event_group_identity(
        db,
        connector=connector,
        group_token=candidate["group_token"],
        source_user_id="CL04999",
        source_uid="77",
        source_cnic=CNIC,
        directory_employee_id="5294",
        directory_service_number="cl04999",
        directory_employee_name="Former Employee",
        directory_zone_code="75",
        reason="Exact orphan cohort verified against the HR directory.",
        idempotency_key="event-group-verified",
        actor="StateHealthAdmin",
    )
    db.flush()

    assert repaired == 2
    assert tombstone.user_id == "CL04999"
    assert tombstone.uid == "77"
    source = db.get(DeviceUser, tombstone.device_user_id)
    assert source is not None
    assert source.lifecycle_state == "DELETED"
    assert source.present is False
    assert source.source == "HR_DIRECTORY_EVIDENCE"
    assert decrypt_cnic(source.cnic_encrypted) == CNIC
    rows = db.scalars(
        select(AttendanceEvent).where(
            AttendanceEvent.event_uid.in_(["2" * 64, "3" * 64])
        )
    ).all()
    assert len(rows) == 2
    assert all(row.device_user_id == source.id for row in rows)
    assert all(row.ords_status == "BLOCKED_IDENTITY" for row in rows)
    assert all(
        row.identity_resolution_status == "RESOLVED_DIRECTORY_EVENT_GROUP"
        for row in rows
    )
    assert all(decrypt_cnic(row.cnic_encrypted) == CNIC for row in rows)
    assert db.scalar(
        select(func.count())
        .select_from(OrdsOutbox)
        .where(OrdsOutbox.attendance_event_id.in_([row.id for row in rows]))
    ) == 2



def test_historical_event_group_identity_accepts_named_legacy_cohort_without_uid(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="6" * 64,
                user_id="CL04888",
                raw_name="Legacy Employee",
                uid="",
            ),
            event(
                event_uid="a" * 64,
                user_id="CL04888",
                raw_name="LegacyEmployee",
                uid="",
            ),
        ],
    )
    report = build_historical_identity_report(db, zkt=connector.zkt_device)
    candidate = report["unassigned_groups"][0]
    assert candidate["uid"] == ""
    assert candidate["display_name"] == "Legacy Employee"
    assert candidate["operator_actionable"] is True

    tombstone, repaired = create_historical_event_group_identity(
        db,
        connector=connector,
        group_token=candidate["group_token"],
        source_user_id="CL04888",
        source_uid="",
        source_cnic=CNIC,
        directory_employee_id="5294",
        directory_service_number="cl04888",
        directory_employee_name="Legacy Employee",
        directory_zone_code="75",
        reason="Named legacy cohort verified against the HR directory.",
        idempotency_key="legacy-event-group-verified",
        actor="StateHealthAdmin",
    )

    assert repaired == 2
    assert tombstone.uid == ""
    assert all(
        row.ords_status == "BLOCKED_IDENTITY"
        for row in db.scalars(
            select(AttendanceEvent).where(
                AttendanceEvent.event_uid.in_(["6" * 64, "a" * 64])
            )
        ).all()
    )



def test_historical_event_group_resolves_to_exact_current_verified_identity(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="9" * 64,
                user_id="03752",
                raw_name="Ubaidullah",
                uid="",
            )
        ],
    )
    active = snapshot_user(
        db,
        connector,
        uid="11",
        user_id="03752",
        name="Ubaidullah",
    )
    active.cnic_encrypted = encrypt_cnic(CNIC)
    active.cnic_lookup_hash = cnic_lookup(CNIC)
    active.cnic_last4 = CNIC[-4:]
    db.flush()

    report = build_historical_identity_report(db, zkt=connector.zkt_device)
    candidate = report["unassigned_groups"][0]
    assert candidate["resolution_path"] == "CURRENT_IDENTITY_EVIDENCE"
    assert candidate["active_user_key"] == active.user_key
    assert candidate["active_user_row_version"] == active.row_version
    assert candidate["operator_actionable"] is True
    before = db.scalar(select(func.count()).select_from(AttendanceEvent))

    resolution, target, repaired = (
        resolve_historical_event_group_to_current_identity(
            db,
            connector=connector,
            group_token=candidate["group_token"],
            source_user_id="03752",
            source_uid="",
            target_user_key=active.user_key,
            expected_version=active.row_version,
            source_cnic=CNIC,
            verified_employee_name="Ubaidullah",
            reason="Oracle raw capture identity exactly matches the current user.",
            idempotency_key="current-identity-03752",
            actor="StateHealthAdmin",
        )
    )
    db.flush()

    assert target.id == active.id
    assert repaired == 1
    assert resolution.event_count == 1
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == before
    row = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "9" * 64)
    )
    assert row is not None
    assert row.device_user_id == active.id
    assert row.ords_status == "BLOCKED_IDENTITY"
    assert row.identity_resolution_status == "RESOLVED_CURRENT_IDENTITY_EVIDENCE"
    assert row.identity_repair_reason == "VERIFIED_CURRENT_IDENTITY_EVENT_GROUP"
    assert decrypt_cnic(row.cnic_encrypted) == CNIC
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id)
    )
    assert outbox is not None
    assert outbox.status == "BLOCKED_IDENTITY"
    audit = db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "HISTORICAL_CURRENT_IDENTITY_VERIFIED"
        )
    )
    assert audit is not None
    assert audit.request_id == "current-identity-03752"
    assert "".join(
        character
        for character in audit.after["verified_cnic"]
        if character.isdigit()
    ).endswith(CNIC[-4:])

    replay, replay_target, replayed = (
        resolve_historical_event_group_to_current_identity(
            db,
            connector=connector,
            group_token=candidate["group_token"],
            source_user_id="03752",
            source_uid="",
            target_user_key=active.user_key,
            expected_version=active.row_version,
            source_cnic=CNIC,
            verified_employee_name="Ubaidullah",
            reason="Idempotent retry of the exact Oracle evidence.",
            idempotency_key="current-identity-03752",
            actor="StateHealthAdmin",
        )
    )
    assert replay.id == resolution.id
    assert replay_target.id == active.id
    assert replayed == 0
    assert db.scalar(
        select(func.count()).select_from(HistoricalCurrentIdentityResolution)
    ) == 1



@pytest.mark.parametrize(
    ("override", "message"),
    [
        ({"group_token": "0" * 64}, "changed since it was selected"),
        ({"expected_version": 999}, "changed since it was selected"),
        ({"source_cnic": "1111111111111"}, "CNIC evidence does not match"),
        ({"verified_employee_name": "Different Employee"}, "name does not match"),
    ],
)
def test_historical_current_identity_resolution_rejects_stale_or_mismatched_evidence(
    db: Session,
    override: dict,
    message: str,
):
    connector = connector_fixture(db)
    make_writable(connector)
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="8" * 64,
                user_id="03752",
                raw_name="Ubaidullah",
                uid="",
            )
        ],
    )
    active = snapshot_user(
        db,
        connector,
        uid="11",
        user_id="03752",
        name="Ubaidullah",
    )
    active.cnic_encrypted = encrypt_cnic(CNIC)
    active.cnic_lookup_hash = cnic_lookup(CNIC)
    active.cnic_last4 = CNIC[-4:]
    db.flush()
    candidate = build_historical_identity_report(
        db,
        zkt=connector.zkt_device,
    )["unassigned_groups"][0]
    arguments = {
        "connector": connector,
        "group_token": candidate["group_token"],
        "source_user_id": "03752",
        "source_uid": "",
        "target_user_key": active.user_key,
        "expected_version": active.row_version,
        "source_cnic": CNIC,
        "verified_employee_name": "Ubaidullah",
        "reason": "Reject stale or mismatched current identity evidence.",
        "idempotency_key": f"reject-current-{message}",
        "actor": "StateHealthAdmin",
    }
    arguments.update(override)

    with pytest.raises(ValueError, match=message):
        resolve_historical_event_group_to_current_identity(db, **arguments)

    assert db.scalar(
        select(func.count()).select_from(HistoricalCurrentIdentityResolution)
    ) == 0
    row = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "8" * 64)
    )
    assert row is not None
    assert row.device_user_id is None
    assert row.ords_status == "BLOCKED_IDENTITY"


def test_historical_report_routes_linked_active_identity_to_certified_enrichment(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    active = snapshot_user(
        db,
        connector,
        uid="88",
        user_id="CL04666",
        name="Current Employee",
    )
    assert active.cnic_lookup_hash is None
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="b" * 64,
                user_id=active.user_id,
                raw_name="Current Employee",
                uid=active.uid,
            )
        ],
    )
    blocked = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "b" * 64)
    )
    assert blocked is not None
    assert blocked.device_user_id == active.id
    assert blocked.ords_status == "BLOCKED_IDENTITY"

    report = build_historical_identity_report(db, zkt=connector.zkt_device)
    candidate = report["unassigned_groups"][0]
    assert candidate["active_user_key"] == active.user_key
    assert candidate["resolution_path"] == "ACTIVE_USER_ENRICHMENT"
    assert candidate["operator_actionable"] is True
    assert report["totals"]["actionable_event_groups"] == 1


def test_historical_event_group_identity_rejects_unnamed_legacy_cohort_without_uid(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="0" * 64,
                user_id="CL04777",
                raw_name=None,
                uid="",
            )
        ],
    )
    report = build_historical_identity_report(db, zkt=connector.zkt_device)
    candidate = report["unassigned_groups"][0]
    assert candidate["operator_actionable"] is False

    with pytest.raises(ValueError, match="stable terminal name"):
        create_historical_event_group_identity(
            db,
            connector=connector,
            group_token=candidate["group_token"],
            source_user_id="CL04777",
            source_uid="",
            source_cnic=CNIC,
            directory_employee_id="5294",
            directory_service_number="CL04777",
            directory_employee_name="Legacy Employee",
            directory_zone_code="75",
            reason="Unnamed legacy cohort must remain blocked.",
            idempotency_key="legacy-event-group-unnamed",
            actor="StateHealthAdmin",
        )


def test_historical_directory_identity_accepts_exact_alphanumeric_service_number(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    source = snapshot_user(
        db,
        connector,
        uid="33",
        user_id="CL04196",
        name="Dr Mehtab",
    )
    source.present = False
    source.lifecycle_state = "DELETED"
    source.deleted_at = utc_now()
    db.flush()
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="1" * 64,
                user_id="CL04196",
                raw_name="Dr Mehtab",
                uid="33",
            )
        ],
    )
    blocked = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "1" * 64)
    )
    assert blocked is not None

    tombstone, repaired = create_historical_directory_identity(
        db,
        connector=connector,
        source_user=source,
        source_cnic=CNIC,
        directory_employee_id="5294",
        directory_service_number="cl04196",
        directory_employee_name="Dr Mehtab",
        directory_zone_code="75",
        expected_version=source.row_version,
        reason="Exact alphanumeric HR service number and employee name verified.",
        idempotency_key="directory-alphanumeric-service",
        actor="StateHealthAdmin",
    )

    assert tombstone.device_user_id == source.id
    assert repaired == 1
    assert blocked.ords_status == "BLOCKED_IDENTITY"
    assert blocked.identity_resolution_status == "RESOLVED_DIRECTORY_EVIDENCE"



def test_historical_directory_identity_rejects_name_only_match(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    source = snapshot_user(
        db,
        connector,
        uid="7",
        user_id="03981",
        name="Hamza Nawab",
    )
    source.present = False
    source.lifecycle_state = "DELETED"
    db.flush()

    with pytest.raises(ValueError, match="employee name"):
        create_historical_directory_identity(
            db,
            connector=connector,
            source_user=source,
            source_cnic=CNIC,
            directory_employee_id="5294",
            directory_service_number="3981",
            directory_employee_name="Another Employee",
            directory_zone_code="75",
            expected_version=source.row_version,
            reason="A service number alone must not override a name mismatch.",
            idempotency_key="directory-name-mismatch",
            actor="StateHealthAdmin",
        )


def test_verified_tombstone_requeues_existing_blocked_punches(
    db: Session, monkeypatch
):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector)
    accepted, duplicates = ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="7" * 64,
                user_id="unrecoverable",
                raw_name=None,
            ),
            event(event_uid="9" * 64, raw_name=None),
        ],
    )
    assert accepted == ["7" * 64, "9" * 64]
    assert duplicates == []
    blocked = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "9" * 64)
    )
    assert blocked is not None

    # Model a row that arrived while identity proof was unavailable, followed
    # by a verified user deletion that preserved the identity tombstone.
    blocked.cnic_encrypted = None
    blocked.cnic_lookup_hash = None
    blocked.cnic_last4 = None
    blocked.ords_status = "BLOCKED_IDENTITY"
    blocked.identity_resolution_status = "BLOCKED_IDENTITY"
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == blocked.id)
    )
    assert outbox is not None
    outbox.status = "BLOCKED_IDENTITY"
    from zk_add.service import persist_identity_tombstone

    tombstone = persist_identity_tombstone(
        db, zkt=connector.zkt_device, user=user
    )
    db.flush()

    assert repair_verified_tombstone_backlog(db, limit=1) == 0
    assert tombstone.cnic_lookup_hash
    assert blocked.cnic_encrypted is None
    assert blocked.ords_status == outbox.status == "BLOCKED_IDENTITY"
    monkeypatch.setattr(worker, "session_scope", lambda: nullcontext(db))
    assert worker.claim_ords_batch(1) == []



def test_verified_active_snapshot_repairs_only_safe_missing_uid_punches(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector)
    zkt = connector.zkt_device
    assert zkt is not None
    assert user is not None

    base = utc_now()
    zkt.last_identity_change_at = base - timedelta(minutes=30)
    zkt.identity_snapshot_observed_at = base
    punches = [
        event(event_uid="1" * 64, uid=None, raw_name="Ayesha").model_copy(
            update={
                "device_event_time": base - timedelta(minutes=5),
                "captured_at": base - timedelta(minutes=4),
            }
        ),
        event(event_uid="2" * 64, uid=None, raw_name="Ayesha").model_copy(
            update={
                "device_event_time": base - timedelta(minutes=40),
                "captured_at": base - timedelta(minutes=39),
            }
        ),
        event(event_uid="3" * 64, uid=None, raw_name="Different Person").model_copy(
            update={
                "device_event_time": base - timedelta(minutes=3),
                "captured_at": base - timedelta(minutes=2),
            }
        ),
        event(event_uid="4" * 64, uid="999", raw_name="Ayesha").model_copy(
            update={
                "device_event_time": base - timedelta(minutes=3),
                "captured_at": base - timedelta(minutes=2),
            }
        ),
        event(event_uid="5" * 64, uid=None, raw_name="Ayesha").model_copy(
            update={
                "device_event_time": base + timedelta(minutes=1),
                "captured_at": base + timedelta(minutes=1),
            }
        ),
    ]
    ingest_attendance(db, connector=connector, events=punches)
    rows = {
        row.event_uid: row
        for row in db.scalars(
            select(AttendanceEvent).where(
                AttendanceEvent.event_uid.in_([p.event_uid for p in punches])
            )
        ).all()
    }
    assert {row.event_uid: row.ords_status for row in rows.values()} == {
        "1" * 64: "PENDING",
        "2" * 64: "BLOCKED_IDENTITY",
        "3" * 64: "BLOCKED_IDENTITY",
        "4" * 64: "PENDING",
        "5" * 64: "BLOCKED_IDENTITY",
    }

    assert repair_verified_active_identity_backlog(db) == 0
    assert all(rows[str(number) * 64].cnic_encrypted is None for number in (2, 3, 5))
    assert all(decrypt_cnic(rows[str(number) * 64].cnic_encrypted) == CNIC for number in (1, 4))



def test_snapshot_history_recovers_backdated_punches_across_unchanged_catalog(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    continuity_start = utc_now() - timedelta(days=2)
    latest_observation = utc_now()
    user = UserSnapshotRow(uid="7", user_id="1007", name=f"Ayesha-{CNIC}")

    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="continuity-start",
            complete=True,
            stable=True,
            observed_at=continuity_start,
            users=[user],
        ),
    )
    # Simulate the production rows created before continuity initialization
    # was repaired. The next identical snapshot must recover the durable
    # history, not treat the latest observation as the beginning of identity.
    connector.zkt_device.last_identity_change_at = None
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="continuity-current",
            complete=True,
            stable=True,
            observed_at=latest_observation,
            users=[user],
        ),
    )

    assert ensure_utc(connector.zkt_device.last_identity_change_at) == ensure_utc(
        continuity_start
    )
    punch = event(
        event_uid="b" * 64,
        uid=None,
        raw_name="Ayesha",
    ).model_copy(
        update={
            "device_event_time": continuity_start + timedelta(days=1),
            "captured_at": latest_observation,
        }
    )
    ingest_attendance(db, connector=connector, events=[punch])

    assert repair_verified_active_identity_backlog(db) == 0
    repaired = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == punch.event_uid)
    )
    assert repaired is not None
    assert repaired.ords_status == "BLOCKED_IDENTITY"
    assert repaired.cnic_encrypted is None



def test_partial_snapshot_breaks_identity_continuity_for_backdated_repair(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    first_observation = utc_now() - timedelta(days=2)
    boundary_observation = utc_now() - timedelta(days=1)
    latest_observation = utc_now()
    user = UserSnapshotRow(uid="7", user_id="1007", name=f"Ayesha-{CNIC}")

    for snapshot_id, complete, stable, observed_at in (
        ("before-boundary", True, True, first_observation),
        ("evidence-boundary", False, False, boundary_observation),
        ("after-boundary", True, True, latest_observation),
    ):
        replace_user_snapshot(
            db,
            connector=connector,
            snapshot=UserSnapshotRequest(
                snapshot_id=snapshot_id,
                complete=complete,
                stable=stable,
                observed_at=observed_at,
                users=[user],
            ),
        )

    assert ensure_utc(connector.zkt_device.last_identity_change_at) == ensure_utc(
        latest_observation
    )


def test_verified_active_snapshot_repair_is_not_starved_by_newer_bad_names(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector)
    zkt = connector.zkt_device
    assert zkt is not None

    base = utc_now()
    zkt.last_identity_change_at = base - timedelta(hours=2)
    zkt.identity_snapshot_observed_at = base
    valid = event(event_uid=f"{1:064x}", uid=None, raw_name="Ayesha").model_copy(
        update={
            "device_event_time": base - timedelta(hours=1),
            "captured_at": base - timedelta(minutes=59),
        }
    )
    ingest_attendance(db, connector=connector, events=[valid])
    for index in range(2, 27):
        invalid = event(
            event_uid=f"{index:064x}",
            uid=None,
            raw_name=f"Wrong Employee {index}",
        ).model_copy(
            update={
                "device_event_time": base - timedelta(minutes=30),
                "captured_at": base - timedelta(minutes=29),
            }
        )
        ingest_attendance(db, connector=connector, events=[invalid])

    assert repair_verified_active_identity_backlog(db, limit=1) == 0
    repaired = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == valid.event_uid)
    )
    assert repaired is not None
    assert repaired.ords_status == "PENDING"
    assert decrypt_cnic(repaired.cnic_encrypted) == CNIC



def test_verified_active_snapshot_requires_duplicate_cnic_resolution(db: Session):
    connector = connector_fixture(db)
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="duplicate-current-users",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="1", user_id="1001", name=f"Same Name-{CNIC}"),
                UserSnapshotRow(uid="2", user_id="1002", name=f"Same Name-{CNIC}"),
            ],
        ),
    )
    zkt = connector.zkt_device
    assert zkt is not None
    base = utc_now()
    zkt.last_identity_change_at = base - timedelta(minutes=30)
    zkt.identity_snapshot_observed_at = base
    punch = event(
        event_uid="6" * 64,
        user_id="1001",
        uid=None,
        raw_name="Same Name",
    ).model_copy(
        update={
            "device_event_time": base - timedelta(minutes=2),
            "captured_at": base - timedelta(minutes=1),
        }
    )
    ingest_attendance(db, connector=connector, events=[punch])
    blocked = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == punch.event_uid)
    )
    assert blocked is not None
    assert blocked.ords_status == "BLOCKED_IDENTITY"
    assert repair_verified_active_identity_backlog(db) == 0

    group = build_identity_conflict_report(db, zkt=zkt)["groups"][0]
    resolution = create_same_employee_resolution(
        db,
        zkt=zkt,
        group_token=group["group_token"],
        members=[
            (member["user_key"], member["row_version"])
            for member in group["members"]
        ],
        reason="Exact current membership was independently reviewed.",
        idempotency_key="repair-current-snapshot-duplicate",
        actor="StateHealthAdmin",
    )
    assert repair_verified_active_identity_backlog(db) == 0
    assert resolution.id
    assert blocked.ords_status == "BLOCKED_IDENTITY"
    assert blocked.cnic_encrypted is None



def test_maintenance_resolves_delivery_alert_only_after_queue_drains(db: Session):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid="0" * 64)],
    )
    upsert_alert(
        db,
        connector,
        code="ORDS_DELIVERY_FAILED",
        severity="WARNING",
        message="A transient Oracle delivery attempt is retrying.",
        details={"failure_category": "TRANSPORT_READTIMEOUT"},
    )
    db.flush()
    alert = db.scalar(
        select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code == "ORDS_DELIVERY_FAILED",
        )
    )
    outbox = db.scalar(select(OrdsOutbox))
    assert alert is not None
    assert outbox is not None
    assert alert.state == "OPEN"
    assert reconcile_ords_delivery_alerts(db) == 0
    assert alert.state == "OPEN"

    outbox.status = "ACKED"
    assert reconcile_ords_delivery_alerts(db) == 1
    assert alert.state == "RESOLVED"
    assert alert.resolved_at is not None


def test_historical_alias_is_eligible_for_ords_delivery(
    db: Session, monkeypatch
):
    connector = connector_fixture(db)
    make_writable(connector)
    target = snapshot_user(
        db,
        connector,
        uid="61",
        user_id="13",
        name=f"NoumanI-{CNIC}",
    )
    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid="8" * 64, user_id="CL04209", raw_name=None)],
    )
    create_historical_identity_alias(
        db,
        connector=connector,
        source_user_id="CL04209",
        source_cnic=CNIC,
        target_user=target,
        reason="Approved Oracle history proves this terminal identity.",
        idempotency_key="claim-historical-alias",
        actor="StateHealthAdmin",
    )
    db.flush()

    monkeypatch.setattr(worker, "session_scope", lambda: nullcontext(db))
    claims = worker.claim_ords_batch(1)
    assert claims == []
    assert db.scalar(select(AttendanceEvent)).manual_release_required



def test_request_signing_fixed_compatibility_vector():
    body = b'{"hello":"world"}'
    digest = "93a23971a914e5eacbf0a8d25154cda309c3c1c72fbb9914d47c60f3cb681588"
    assert body_sha256(body) == digest
    assert signature_material(
        method="post",
        path="/device/v2/onboard",
        timestamp="2026-07-13T12:34:56Z",
        nonce="fixed-nonce-0001",
        body_hash=digest,
    ) == "\n".join(
        ["POST", "/device/v2/onboard", "2026-07-13T12:34:56Z", "fixed-nonce-0001", digest]
    )
    assert sign_request(
        token="fixed-test-token",
        method="post",
        path="/device/v2/onboard",
        timestamp="2026-07-13T12:34:56Z",
        nonce="fixed-nonce-0001",
        body_hash=digest,
    ) == "42ae3518fe8b10ca97ef881e407a16c0610d6d469d21d11dcaf7d168c3b36552"


def test_signed_onboarding_is_automatic_replay_safe_and_idempotent(db: Session):
    body_dict = {
        "hardware_id": MAC,
        "zone_id": "ZONE-SLICTOWER-3FL",
        "zone_name": "ZONE-SLICTOWER-3FL",
        "device_id": "1",
        "firmware_version": "2.1.0",
        "expected_serial": SERIAL,
    }
    body = json.dumps(body_dict, separators=(",", ":")).encode()
    timestamp = utc_now().isoformat().replace("+00:00", "Z")
    secret = derive_bootstrap_secret(MAC)

    def headers(nonce: str) -> dict[str, str]:
        digest = body_sha256(body)
        return {
            "Content-Type": "application/json",
            "X-Zone-MAC": MAC,
            "X-ADD-Timestamp": timestamp,
            "X-ADD-Nonce": nonce,
            "X-ADD-Body-SHA256": digest,
            "X-ADD-Signature": sign_request(
                token=secret,
                method="POST",
                path="/device/v2/onboard",
                timestamp=timestamp,
                nonce=nonce,
                body_hash=digest,
            ),
        }

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    first = client.post("/device/v2/onboard", content=body, headers=headers("nonce-one"))
    assert first.status_code == 200, first.text
    first_payload = first.json()
    assert first_payload["created"] is True
    assert first_payload["schema_version"] == "2"
    assert first_payload["device_token"]

    replay = client.post("/device/v2/onboard", content=body, headers=headers("nonce-one"))
    assert replay.status_code == 409

    second = client.post("/device/v2/onboard", content=body, headers=headers("nonce-two"))
    assert second.status_code == 200, second.text
    second_payload = second.json()
    assert second_payload["created"] is False
    assert second_payload["connector_id"] == first_payload["connector_id"]
    assert second_payload["device_token"] != first_payload["device_token"]
    assert db.scalar(select(func.count(Connector.id))) == 1
    assert db.scalar(select(func.count(OnboardingNonce.id))) == 2
    credentials = db.scalars(select(ConnectorCredential).order_by(ConnectorCredential.id)).all()
    assert len(credentials) == 2
    assert credentials[0].valid_until is not None


def test_onboarding_rejects_expired_or_modified_requests(db: Session):
    body = b"{}"
    digest = body_sha256(body)
    stale = (utc_now() - timedelta(hours=1)).isoformat().replace("+00:00", "Z")
    signature = sign_request(
        token=derive_bootstrap_secret(MAC),
        method="POST",
        path="/device/v2/onboard",
        timestamp=stale,
        nonce="stale-nonce",
        body_hash=digest,
    )
    assert not verify_onboarding_signature(
        mac=MAC,
        method="POST",
        path="/device/v2/onboard",
        timestamp=stale,
        nonce="stale-nonce",
        supplied_body_hash=digest,
        signature=signature,
        body=body,
    )
    assert not verify_onboarding_signature(
        mac=MAC,
        method="POST",
        path="/device/v2/onboard",
        timestamp=utc_now().isoformat(),
        nonce="fresh-nonce",
        supplied_body_hash=digest,
        signature=signature,
        body=b'{"changed":true}',
    )


def test_existing_connector_rebind_preserves_history_and_rotates_token(db: Session):
    connector = connector_fixture(db)
    original_id = connector.id
    db.add(
        DeviceAlert(
            connector_id=connector.id,
            code="HISTORY_MARKER",
            severity="HIGH",
            state="OPEN",
            message="keep me",
        )
    )
    db.commit()
    rebound, _token, created = onboard_connector(
        db,
        hardware_id=MAC,
        zone_id="ZONE-SLICTOWER-3FL",
        zone_name="Updated display name",
        device_id="1",
        firmware_version="2.1.0",
        expected_serial=SERIAL,
        actor="test-rebind",
        ip_address="127.0.0.1",
    )
    db.commit()
    assert not created
    assert rebound.id == original_id
    assert db.scalar(select(DeviceAlert).where(DeviceAlert.code == "HISTORY_MARKER"))


def test_duplicate_serial_claim_is_quarantined(db: Session):
    first = connector_fixture(db)
    first.zkt_device.serial = SERIAL
    first.zkt_device.online = True
    second = connector_fixture(
        db,
        hardware_id="e0:72:a1:d6:f3:29",
        expected_serial=SERIAL,
    )
    update_heartbeat(
        db,
        connector=second,
        boot_id="second-boot",
        sequence=1,
        payload=HeartbeatPayload(
            firmware_version="2.1.0",
            zkt={
                "online": True,
                "connection_state": "ONLINE",
                "serial": SERIAL,
                "user_record_size": 72,
                "stability_since": (utc_now() - timedelta(minutes=3)).isoformat(),
            },
        ),
    )
    assert second.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
    assert second.zkt_device.certification_state == "QUARANTINED"
    assert first.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
    assert first.zkt_device.certification_state == "QUARANTINED"
    assert first.zkt_device.capability_profile["user_write"] is False
    assert db.scalar(
        select(DeviceAlert).where(DeviceAlert.code == "QUARANTINED_DUPLICATE_SERIAL")
    )


def test_28_byte_terminal_auto_certifies_read_only(db: Session):
    connector = connector_fixture(db)
    connector.zkt_device.snapshot_complete = True
    stable = (utc_now() - timedelta(minutes=3)).isoformat()
    payload = HeartbeatPayload(
        firmware_version="2.1.0",
        zkt={
            "online": True,
            "connection_state": "ONLINE",
            "serial": SERIAL,
            "user_record_size": 28,
            "stability_since": stable,
        },
    )
    update_heartbeat(db, connector=connector, boot_id="boot", sequence=1, payload=payload)
    update_heartbeat(db, connector=connector, boot_id="boot", sequence=2, payload=payload)
    assert connector.zkt_device.certification_state == "READ_ONLY"
    assert connector.zkt_device.writes_disabled_reason == "LEGACY_28_BYTE_RECORD"
    assert connector.zkt_device.capability_profile["user_write"] is False


def test_partial_snapshot_never_deletes_unseen_users_and_disables_writes(db: Session):
    connector = connector_fixture(db)
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="complete",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="1", user_id="1001", name="One"),
                UserSnapshotRow(uid="2", user_id="1002", name="Two"),
            ],
        ),
    )
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="partial",
            complete=False,
            observed_at=utc_now(),
            users=[UserSnapshotRow(uid="1", user_id="1001", name="One updated")],
        ),
    )
    unseen = db.scalar(select(DeviceUser).where(DeviceUser.uid == "2"))
    assert unseen.present and unseen.lifecycle_state == "ACTIVE"
    assert connector.zkt_device.snapshot_complete is False
    assert connector.zkt_device.writes_disabled_reason == "USER_SNAPSHOT_TRUNCATED"
    assert db.scalar(select(DeviceAlert).where(DeviceAlert.code == "USER_SNAPSHOT_TRUNCATED"))


def test_duplicate_cnic_snapshot_is_quarantined_then_recovers_without_data_loss(
    db: Session,
):
    connector = connector_fixture(db)
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="duplicate-cnic",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="1", user_id="1001", name=f"One-{CNIC}"),
                UserSnapshotRow(uid="2", user_id="1002", name=f"Two-{CNIC}"),
            ],
        ),
    )
    db.flush()
    users = db.scalars(
        select(DeviceUser).where(DeviceUser.lifecycle_state == "ACTIVE").order_by(DeviceUser.uid)
    ).all()
    assert len(users) == 2
    assert {row.identity_conflict_code for row in users} == {"DUPLICATE_CNIC"}
    assert {decrypt_cnic(row.cnic_encrypted) for row in users} == {CNIC}
    alert = db.scalar(select(DeviceAlert).where(DeviceAlert.code == "DUPLICATE_USER_CNIC"))
    assert alert and alert.state == "OPEN" and alert.details == {
        "affected_users": 2,
        "duplicate_groups": 1,
    }

    raw_session, _admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    complete = client.get(f"/api/v2/devices/{connector.connector_id}/users?identity=COMPLETE")
    conflicted = client.get(f"/api/v2/devices/{connector.connector_id}/users?identity=CONFLICT")
    missing = client.get(f"/api/v2/devices/{connector.connector_id}/users?identity=MISSING")
    assert complete.status_code == conflicted.status_code == missing.status_code == 200
    assert complete.json()["rows"] == []
    assert len(conflicted.json()["rows"]) == len(missing.json()["rows"]) == 2
    assert {row["identity_conflict_code"] for row in conflicted.json()["rows"]} == {
        "DUPLICATE_CNIC"
    }
    assert conflicted.json()["identity_integrity"] == {
        "source": "CURRENT_COMPLETE_ZKT_SNAPSHOT",
        "total_users": 2,
        "with_cnic": 2,
        "missing_cnic": 0,
        "cnic_format_suspect_users": 0,
        "duplicate_groups": 1,
        "duplicate_users": 2,
        "resolved_duplicate_groups": 0,
        "unresolved_duplicate_groups": 1,
        "unresolved_duplicate_users": 2,
        # People page quick views (PPL-2); the first list read is just now.
        "admins": 0,
        "added_recently": 0,
        "shift_workers": 0,
    }
    assert {
        tuple(member["user_id"] for member in row["identity_conflict_members"])
        for row in conflicted.json()["rows"]
    } == {("1001",), ("1002",)}
    # Each row shows the CNIC in full: as written, and as the 13 plain digits.
    assert {row["cnic_masked"] for row in conflicted.json()["rows"]} == {
        "35202-1234567-1"
    }
    assert {row["cnic"] for row in conflicted.json()["rows"]} == {CNIC}
    assert all(not row["identity_complete"] for row in conflicted.json()["rows"])
    assert "*****" not in json.dumps(conflicted.json())

    punch = event(
        event_uid="d" * 64,
        user_id="1001",
        uid="1",
        raw_name=f"One-{CNIC}",
    )
    ingest_attendance(db, connector=connector, events=[punch])
    attendance = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == punch.event_uid))
    assert attendance and attendance.ords_status == "BLOCKED_IDENTITY"
    assert attendance.cnic_encrypted is None
    assert db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == attendance.id)
    ) is None is None

    make_writable(connector)
    with pytest.raises(
        ValueError,
        match=r"already on users 1001, 1002 on this machine",
    ):
        create_device_user_command(
            db,
            connector=connector,
            display_name="A third identity",
            cnic=CNIC,
            shift_worker=False,
            user_id_override="1003",
            idempotency_key="conflict-create-rejected",
            actor="StateHealthAdmin",
        )
    with pytest.raises(ValueError, match="replacement CNIC"):
        update_device_user_command(
            db,
            connector=connector,
            user=users[1],
            display_name=None,
            cnic=None,
            shift_worker=None,
            privilege=None,
            expected_version=users[1].row_version,
            idempotency_key="conflict-missing-replacement",
            actor="StateHealthAdmin",
        )
    replacement_cnic = "6110112345671"
    update = update_device_user_command(
        db,
        connector=connector,
        user=users[1],
        display_name=None,
        cnic=replacement_cnic,
        shift_worker=None,
        privilege=None,
        expected_version=users[1].row_version,
        idempotency_key="conflict-replacement",
        actor="StateHealthAdmin",
    )
    apply_command_update(
        db,
        connector=connector,
        command_id=update.command_id,
        status="SUCCEEDED",
        result={"verified_uid": users[1].uid, "verified_user_id": users[1].user_id},
        error_code=None,
        error_message=None,
    )
    db.flush()
    users = db.scalars(
        select(DeviceUser).where(DeviceUser.lifecycle_state == "ACTIVE").order_by(DeviceUser.uid)
    ).all()
    assert [row.identity_conflict_code for row in users] == [None, None]
    assert {decrypt_cnic(row.cnic_encrypted) for row in users} == {CNIC, replacement_cnic}
    assert alert.state == "RESOLVED"
    assert attendance.ords_status == "BLOCKED_IDENTITY"
    assert attendance.manual_release_required
    assert db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == attendance.id)
    ) is None



def test_same_employee_resolution_is_audited_reversible_and_never_mutates_punches(
    db: Session,
):
    connector = connector_fixture(db)
    assert connector.zkt_device is not None
    connector.zkt_device.attendance_count = 49_537
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="same-employee-duplicates",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="1", user_id="1001", name=f"Same Name-{CNIC}"),
                UserSnapshotRow(uid="2", user_id="1002", name=f"Same Name-{CNIC}"),
            ],
        ),
    )
    old_punches = [
        event(
            event_uid="7" * 64,
            user_id="1001",
            uid="1",
            raw_name=f"Same Name-{CNIC}",
        ),
        event(
            event_uid="8" * 64,
            user_id="1002",
            uid="2",
            raw_name=f"Same Name-{CNIC}",
        ),
    ]
    ingest_attendance(db, connector=connector, events=old_punches)
    db.flush()
    immutable_before = [
        (
            row.event_uid,
            row.device_user_id,
            row.user_id,
            row.device_event_time,
            row.cnic_encrypted,
            row.ords_status,
            row.identity_resolution_id,
        )
        for row in db.scalars(
            select(AttendanceEvent)
            .where(AttendanceEvent.event_uid.in_([p.event_uid for p in old_punches]))
            .order_by(AttendanceEvent.event_uid)
        ).all()
    ]
    assert {row[5] for row in immutable_before} == {"BLOCKED_IDENTITY"}

    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    report_response = client.get(
        f"/api/v2/devices/{connector.connector_id}/identity-conflicts"
    )
    assert report_response.status_code == 200
    report = report_response.json()
    assert report["raw_duplicate_groups"] == report["unresolved_groups"] == 1
    assert report["resolved_groups"] == 0
    assert report["evidence_scope"] == {
        "snapshot_source": "CURRENT_COMPLETE_ZKT_SNAPSHOT",
        "terminal_attendance_count": 49_537,
        "add_attendance_count": 2,
        "attendance_coverage_percent": 0.0,
        "attendance_is_immutable": True,
        "terminal_users_are_unchanged": True,
    }
    assert report["groups"][0]["classification"] == "EXACT_NAME_MATCH"
    # The review card names the shared CNIC in full.
    assert report["groups"][0]["cnic_masked"] == "35202-1234567-1"

    group = report["groups"][0]
    resolve_response = client.post(
        f"/api/v2/devices/{connector.connector_id}/identity-conflicts/resolve",
        headers={"X-CSRF-Token": admin.csrf_token},
        json={
            "group_token": group["group_token"],
            "members": [
                {
                    "user_key": member["user_key"],
                    "expected_version": member["row_version"],
                }
                for member in group["members"]
            ],
            "reason": f"Exact terminal names for CNIC {CNIC} match; retain both terminal IDs.",
            "typed_confirmation": "SAME EMPLOYEE",
            "password": "correct-password",
            "idempotency_key": "resolve-01",
        },
    )
    assert resolve_response.status_code == 201, resolve_response.text
    # The reason is kept as typed: a CNIC written in it is not replaced.
    assert resolve_response.json()["resolution"]["reason"] == (
        f"Exact terminal names for CNIC {CNIC} match; retain both terminal IDs."
    )
    assert "REDACTED" not in resolve_response.text
    # The audit row never carried the reason, so it carries no CNIC either.
    resolve_audit = db.scalar(
        select(AuditEvent).where(AuditEvent.action == "IDENTITY_CONFLICT_RESOLVE_SAME_EMPLOYEE")
    )
    assert resolve_audit is not None
    assert CNIC not in json.dumps([resolve_audit.before, resolve_audit.after])
    resolution_id = resolve_response.json()["resolution"]["resolution_id"]
    resolution = db.scalar(
        select(IdentityConflictResolution).where(
            IdentityConflictResolution.resolution_id == resolution_id
        )
    )
    assert resolution and resolution.status == "ACTIVE"
    alert = db.scalar(select(DeviceAlert).where(DeviceAlert.code == "DUPLICATE_USER_CNIC"))
    assert alert and alert.state == "RESOLVED"

    immutable_after = [
        (
            row.event_uid,
            row.device_user_id,
            row.user_id,
            row.device_event_time,
            row.cnic_encrypted,
            row.ords_status,
            row.identity_resolution_id,
        )
        for row in db.scalars(
            select(AttendanceEvent)
            .where(AttendanceEvent.event_uid.in_([p.event_uid for p in old_punches]))
            .order_by(AttendanceEvent.event_uid)
        ).all()
    ]
    assert immutable_after == immutable_before

    make_writable(connector)
    resolved_user = db.scalar(
        select(DeviceUser).where(DeviceUser.user_id == "1001")
    )
    assert resolved_user is not None
    edit = update_device_user_command(
        db,
        connector=connector,
        user=resolved_user,
        display_name="Same Name Updated",
        cnic=None,
        shift_worker=None,
        privilege=None,
        expected_version=resolved_user.row_version,
        idempotency_key="edit-approved-alias-without-cnic-replacement",
        actor="StateHealthAdmin",
    )
    assert edit.command_type == "UPDATE_USER"

    resolved_punch = event(
        event_uid="9" * 64,
        user_id="1002",
        uid="2",
        raw_name=f"Same Name-{CNIC}",
    )
    ingest_attendance(db, connector=connector, events=[resolved_punch])
    db.flush()
    resolved_event = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == resolved_punch.event_uid)
    )
    assert resolved_event and resolved_event.ords_status == "PENDING"
    assert resolved_event.identity_resolution_id == resolution.id
    assert decrypt_cnic(resolved_event.cnic_encrypted) == CNIC
    assert db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == resolved_event.id)
    )

    revoke_response = client.post(
        f"/api/v2/devices/{connector.connector_id}/identity-conflicts/{resolution_id}/revoke",
        headers={"X-CSRF-Token": admin.csrf_token},
        json={
            "reason": "Exercise the rollback path for 35202-1234567-1 before production use.",
            "typed_confirmation": "REVOKE RESOLUTION",
            "password": "correct-password",
        },
    )
    assert revoke_response.status_code == 200, revoke_response.text
    assert resolution.status == "REVOKED"
    # The revoke reason is kept as typed too.
    assert revoke_response.json()["resolution"]["reason"].endswith(
        "Revoked: Exercise the rollback path for 35202-1234567-1 before production use."
    )
    revoked_punch = event(
        event_uid="a" * 64,
        user_id="1001",
        raw_name=f"Same Name-{CNIC}",
    )
    ingest_attendance(db, connector=connector, events=[revoked_punch])
    revoked_event = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == revoked_punch.event_uid)
    )
    assert revoked_event and revoked_event.ords_status == "BLOCKED_IDENTITY"
    assert revoked_event.identity_resolution_id is None


def test_same_employee_resolution_becomes_stale_when_terminal_membership_changes(
    db: Session,
):
    connector = connector_fixture(db)
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="two-members",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="1", user_id="1001", name=f"Same Name-{CNIC}"),
                UserSnapshotRow(uid="2", user_id="1002", name=f"Same Name-{CNIC}"),
            ],
        ),
    )
    report = build_identity_conflict_report(db, zkt=connector.zkt_device)
    group = report["groups"][0]
    resolution = create_same_employee_resolution(
        db,
        zkt=connector.zkt_device,
        group_token=group["group_token"],
        members=[
            (member["user_key"], member["row_version"]) for member in group["members"]
        ],
        reason="Exact current membership was independently reviewed.",
        idempotency_key="stale-membership-resolution",
        actor="StateHealthAdmin",
    )
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="three-members",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="1", user_id="1001", name=f"Same Name-{CNIC}"),
                UserSnapshotRow(uid="2", user_id="1002", name=f"Same Name-{CNIC}"),
                UserSnapshotRow(uid="3", user_id="1003", name=f"Same Name-{CNIC}"),
            ],
        ),
    )
    db.flush()
    assert resolution.status == "STALE"
    assert db.scalar(select(func.count(DeviceUser.id))) == 3
    alert = db.scalar(
        select(DeviceAlert)
        .where(DeviceAlert.code == "DUPLICATE_USER_CNIC", DeviceAlert.state == "OPEN")
        .order_by(DeviceAlert.id.desc())
    )
    assert alert and alert.details == {"affected_users": 3, "duplicate_groups": 1}
    punch = event(
        event_uid="b" * 64,
        user_id="1003",
        uid="3",
        raw_name=f"Same Name-{CNIC}",
    )
    ingest_attendance(db, connector=connector, events=[punch])
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == punch.event_uid))
    assert row and row.ords_status == "BLOCKED_IDENTITY"


def test_partial_snapshot_rejects_ambiguous_identity_replacement(db: Session):
    connector = connector_fixture(db)
    snapshot_user(db, connector, uid="1", user_id="1001", name="Original")
    with pytest.raises(ValueError, match="partial user snapshot"):
        replace_user_snapshot(
            db,
            connector=connector,
            snapshot=UserSnapshotRequest(
                snapshot_id="ambiguous-partial",
                complete=False,
                observed_at=utc_now(),
                users=[UserSnapshotRow(uid="9", user_id="1001", name="Replacement")],
            ),
        )
    original = db.scalar(select(DeviceUser).where(DeviceUser.uid == "1"))
    assert original.present and original.lifecycle_state == "ACTIVE"


def test_unique_full_cnic_is_accepted_even_when_mask_and_other_conflicts_match(
    db: Session,
):
    connector = connector_fixture(db)
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="existing-conflicts",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="1", user_id="1001", name=f"One-{CNIC}"),
                UserSnapshotRow(uid="2", user_id="1002", name=f"Two-{CNIC}"),
            ],
        ),
    )
    make_writable(connector)
    # Both values render with the same four-digit mask (***567-1), but the
    # reservation check is an HMAC of all 13 normalized digits.
    distinct_cnic_with_same_visible_suffix = "6110112345671"
    user, command = create_device_user_command(
        db,
        connector=connector,
        display_name="Unique full CNIC",
        cnic=distinct_cnic_with_same_visible_suffix,
        shift_worker=False,
        user_id_override="1003",
        idempotency_key="unique-despite-same-mask",
        actor="StateHealthAdmin",
    )
    assert user.lifecycle_state == "PENDING"
    assert command.command_type == "CREATE_USER"
    assert decrypt_cnic(user.cnic_encrypted) == distinct_cnic_with_same_visible_suffix
    assert user.cnic_lookup_hash not in {
        row.cnic_lookup_hash
        for row in db.scalars(
            select(DeviceUser).where(DeviceUser.lifecycle_state == "ACTIVE")
        )
    }


def test_malformed_legacy_user_id_uses_exact_terminal_fingerprints_for_safe_edit(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    legacy = snapshot_user(
        db,
        connector,
        uid="287",
        user_id="??",
        name="Jjkjjk",
    )
    with pytest.raises(ValueError, match="malformed bytes"):
        update_device_user_command(
            db,
            connector=connector,
            user=legacy,
            display_name="JunaidK",
            cnic="3450210835219",
            shift_worker=False,
            privilege=0,
            expected_version=legacy.row_version,
            idempotency_key="legacy-edit-before-fingerprint",
            actor="StateHealthAdmin",
        )

    identity_before = "a" * 64
    state_before = "b" * 64
    legacy = snapshot_user(
        db,
        connector,
        uid="287",
        user_id="??",
        name="Jjkjjk",
        terminal_identity_fingerprint=identity_before,
        terminal_state_fingerprint=state_before,
    )
    assert legacy.terminal_identity_fingerprint == identity_before
    assert legacy.terminal_state_fingerprint == state_before

    update = update_device_user_command(
        db,
        connector=connector,
        user=legacy,
        display_name="JunaidK",
        cnic="3450210835219",
        shift_worker=False,
        privilege=0,
        expected_version=legacy.row_version,
        idempotency_key="legacy-edit-with-fingerprint",
        actor="StateHealthAdmin",
    )
    wire = serialize_command(update)
    assert wire["payload"]["uid"] == "287"
    assert wire["payload"]["user_id"] == "??"
    assert wire["expected_state"]["terminal_identity_fingerprint"] == identity_before
    assert wire["expected_state"]["terminal_state_fingerprint"] == state_before
    assert wire["expected_state"]["name"] == "Jjkjjk"

    identity_after = "c" * 64
    state_after = "d" * 64
    attendance_before = db.scalar(select(func.count(AttendanceEvent.id)))
    apply_command_update(
        db,
        connector=connector,
        command_id=update.command_id,
        status="SUCCEEDED",
        result={
            "verified_privilege": 0,
            "verified_terminal_identity_fingerprint": identity_after,
            "verified_terminal_state_fingerprint": state_after,
        },
        error_code=None,
        error_message=None,
    )
    assert legacy.display_name == "JunaidK"
    assert decrypt_cnic(legacy.cnic_encrypted) == "3450210835219"
    assert decrypt_text(legacy.machine_name_encrypted) == "JunaidK-3450210835219"
    assert legacy.terminal_identity_fingerprint == identity_after
    assert legacy.terminal_state_fingerprint == state_after
    assert db.scalar(select(func.count(AttendanceEvent.id))) == attendance_before


def test_user_create_update_delete_is_idempotent_encrypted_and_immutable(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user, create = create_device_user_command(
        db,
        connector=connector,
        display_name="Ayesha Fatima with a deliberately long full name",
        cnic=CNIC,
        shift_worker=True,
        user_id_override="5001",
        idempotency_key="create-user-0001",
        actor="StateHealthAdmin",
    )
    same_user, same_create = create_device_user_command(
        db,
        connector=connector,
        display_name="ignored on replay",
        cnic="6110112345671",
        shift_worker=False,
        user_id_override=None,
        idempotency_key="create-user-0001",
        actor="StateHealthAdmin",
    )
    assert same_user.id == user.id and same_create.id == create.id
    assert user.cnic_encrypted and CNIC not in user.cnic_encrypted
    assert CNIC not in create.payload_summary.values()
    payload = serialize_command(create)["payload"]
    assert len(payload["name"].encode("utf-8")) <= 24
    assert payload["name"].endswith(f"-S-{CNIC}")
    apply_command_update(
        db,
        connector=connector,
        command_id=create.command_id,
        status="SUCCEEDED",
        result={"verified_uid": user.uid, "verified_user_id": user.user_id},
        error_code=None,
        error_message=None,
    )
    assert user.present and user.lifecycle_state == "ACTIVE"

    attendance = event(event_uid="a" * 64, user_id=user.user_id)
    ingest_attendance(db, connector=connector, events=[attendance])
    attendance_count = db.scalar(select(func.count(AttendanceEvent.id)))
    update = update_device_user_command(
        db,
        connector=connector,
        user=user,
        display_name="Ayesha Fatima",
        cnic="6110112345671",
        shift_worker=False,
        privilege=14,
        expected_version=user.row_version,
        idempotency_key="update-user-0001",
        actor="StateHealthAdmin",
    )
    assert update_device_user_command(
        db,
        connector=connector,
        user=user,
        display_name="ignored",
        cnic=None,
        shift_worker=None,
        privilege=None,
        expected_version=user.row_version,
        idempotency_key="update-user-0001",
        actor="StateHealthAdmin",
    ).id == update.id
    apply_command_update(
        db,
        connector=connector,
        command_id=update.command_id,
        status="SUCCEEDED",
        result={"verified_privilege": 14},
        error_code=None,
        error_message=None,
    )
    assert user.display_name == "Ayesha Fatima"
    assert decrypt_cnic(user.cnic_encrypted) == "6110112345671"
    assert user.privilege == 14
    with pytest.raises(ValueError, match="Demote"):
        delete_device_user_command(
            db,
            connector=connector,
            user=user,
            expected_version=user.row_version,
            typed_confirmation=user.display_name,
            idempotency_key="delete-user-blocked",
            actor="StateHealthAdmin",
        )

    demote = update_device_user_command(
        db,
        connector=connector,
        user=user,
        display_name=None,
        cnic=None,
        shift_worker=None,
        privilege=0,
        expected_version=user.row_version,
        idempotency_key="demote-user-0001",
        actor="StateHealthAdmin",
    )
    apply_command_update(
        db,
        connector=connector,
        command_id=demote.command_id,
        status="SUCCEEDED",
        result={"verified_privilege": 0},
        error_code=None,
        error_message=None,
    )
    connector.zkt_device.attendance_count = 42
    delete = delete_device_user_command(
        db,
        connector=connector,
        user=user,
        expected_version=user.row_version,
        typed_confirmation=user.display_name,
        idempotency_key="delete-user-0001",
        actor="StateHealthAdmin",
    )
    expected = decrypt_json(delete.expected_state_encrypted)
    payload = decrypt_json(delete.payload_encrypted)
    assert expected["attendance_count"] == 42
    assert expected["privilege"] == 0
    assert payload["tombstone"] == {
        "display_name": user.display_name,
        "cnic": "6110112345671",
        "shift_worker": False,
    }
    assert "tombstone" not in delete.payload_summary
    assert db.scalar(select(IdentityTombstone).where(IdentityTombstone.device_user_id == user.id))
    apply_command_update(
        db,
        connector=connector,
        command_id=delete.command_id,
        status="SUCCEEDED",
        result={
            "user_absent": True,
            "attendance_count_before": 42,
            "attendance_count_after": 42,
        },
        error_code=None,
        error_message=None,
    )
    assert not user.present and user.lifecycle_state == "DELETED"
    assert db.scalar(select(func.count(AttendanceEvent.id))) == attendance_count
    audit_rows = db.scalars(
        select(AuditEvent).where(AuditEvent.target_id == user.user_key)
    ).all()
    assert audit_rows
    assert all(CNIC not in json.dumps(row.before) + json.dumps(row.after) for row in audit_rows)


def test_delete_postcondition_failure_keeps_user_active(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector)
    connector.zkt_device.attendance_count = 10
    command = delete_device_user_command(
        db,
        connector=connector,
        user=user,
        expected_version=user.row_version,
        typed_confirmation=user.user_id,
        idempotency_key="delete-failure-0001",
        actor="StateHealthAdmin",
    )
    result = apply_command_update(
        db,
        connector=connector,
        command_id=command.command_id,
        status="SUCCEEDED",
        result={
            "user_absent": True,
            "attendance_count_before": 10,
            "attendance_count_after": 9,
        },
        error_code=None,
        error_message=None,
    )
    assert result.status == "FAILED"
    assert result.error_code == "DELETE_POSTCONDITION_FAILED"
    assert user.present and user.lifecycle_state == "ACTIVE"


def test_bulk_user_deletion_job_is_idempotent_sequential_and_preserves_attendance(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    connector.zkt_device.attendance_count = 73
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="bulk-delete-source",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="11", user_id="1011", name=f"First-{CNIC}"),
                UserSnapshotRow(uid="12", user_id="1012", name="Second-6110112345671"),
            ],
        ),
    )
    users = list(
        db.scalars(
            select(DeviceUser)
            .where(DeviceUser.zkt_device_id == connector.zkt_device.id)
            .order_by(DeviceUser.uid)
        ).all()
    )
    targets = [(user.user_key, user.row_version) for user in users]
    job = create_user_deletion_job(
        db,
        connector=connector,
        targets=targets,
        reason="Approved duplicate terminal cleanup",
        typed_confirmation="DELETE 2 USERS FROM 1",
        idempotency_key="bulk-delete-users-0001",
        actor="StateHealthAdmin",
    )
    replay = create_user_deletion_job(
        db,
        connector=connector,
        targets=targets,
        reason="Approved duplicate terminal cleanup",
        typed_confirmation="DELETE 2 USERS FROM 1",
        idempotency_key="bulk-delete-users-0001",
        actor="StateHealthAdmin",
    )
    assert replay.id == job.id

    advance_user_deletion_jobs(db)
    items = list(
        db.scalars(
            select(UserDeletionItem)
            .where(UserDeletionItem.job_id == job.id)
            .order_by(UserDeletionItem.id)
        ).all()
    )
    assert [item.status for item in items] == ["RUNNING", "PENDING"]
    first_command = items[0].current_command_id
    assert first_command is not None
    apply_command_update(
        db,
        connector=connector,
        command_id=db.get(DeviceCommand, first_command).command_id,
        status="SUCCEEDED",
        result={
            "user_absent": True,
            "attendance_count_before": 73,
            "attendance_count_after": 73,
        },
        error_code=None,
        error_message=None,
    )
    advance_user_deletion_jobs(db)
    assert [item.status for item in items] == ["SUCCEEDED", "RUNNING"]
    second_command = items[1].current_command_id
    assert second_command is not None and second_command != first_command
    apply_command_update(
        db,
        connector=connector,
        command_id=db.get(DeviceCommand, second_command).command_id,
        status="SUCCEEDED",
        result={
            "user_absent": True,
            "attendance_count_before": 73,
            "attendance_count_after": 73,
        },
        error_code=None,
        error_message=None,
    )
    advance_user_deletion_jobs(db)
    summary = serialize_user_deletion_job(db, job)
    assert job.status == "SUCCEEDED"
    assert summary["counts"] == {
        "requested": 2,
        "succeeded": 2,
        "failed": 0,
        "canceled": 0,
        "expired": 0,
        "pending": 0,
    }
    assert connector.zkt_device.attendance_count == 73
    assert all(not user.present and user.lifecycle_state == "DELETED" for user in users)


def test_bulk_user_deletion_cancels_only_untouched_items(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector)
    job = create_user_deletion_job(
        db,
        connector=connector,
        targets=[(user.user_key, user.row_version)],
        reason="Operator withdrew the cleanup request",
        typed_confirmation="DELETE 1 USERS FROM 1",
        idempotency_key="bulk-delete-users-cancel",
        actor="StateHealthAdmin",
    )
    cancel_user_deletion_job(db, job=job, actor="StateHealthAdmin")
    advance_user_deletion_jobs(db)
    item = db.scalar(select(UserDeletionItem).where(UserDeletionItem.job_id == job.id))
    assert job.status == "CANCELED"
    assert item.status == "CANCELED"
    assert item.error_message == "Cancelled before dispatch."
    assert user.present and user.lifecycle_state == "ACTIVE"


def test_active_enrollment_lease_blocks_user_mutation(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector)
    db.add(
        TemporaryAdminLease(
            lease_id="active-lease",
            zkt_device_id=connector.zkt_device.id,
            device_user_id=user.id,
            state="ACTIVE",
            original_privilege=0,
        )
    )
    db.flush()
    with pytest.raises(ValueError, match="lease is active"):
        update_device_user_command(
            db,
            connector=connector,
            user=user,
            display_name="Changed",
            cnic=None,
            shift_worker=None,
            privilege=None,
            expected_version=user.row_version,
            idempotency_key="blocked-by-lease",
            actor="StateHealthAdmin",
        )


def test_missing_identity_is_unblocked_but_acked_attendance_is_immutable(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, name="Identity Missing")
    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid="b" * 64, raw_name="Identity Missing")],
    )
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "b" * 64))
    assert row.ords_status == "BLOCKED_IDENTITY"
    command = update_device_user_command(
        db,
        connector=connector,
        user=user,
        display_name=None,
        cnic=CNIC,
        shift_worker=None,
        privilege=None,
        expected_version=user.row_version,
        idempotency_key="enrich-identity-0001",
        actor="StateHealthAdmin",
    )
    apply_command_update(
        db,
        connector=connector,
        command_id=command.command_id,
        status="SUCCEEDED",
        result={"verified_privilege": 0},
        error_code=None,
        error_message=None,
    )
    assert row.ords_status == "BLOCKED_IDENTITY"
    assert row.cnic_encrypted is None
    assert row.manual_release_required
    assert decrypt_cnic(user.cnic_encrypted) == CNIC



def test_deleted_identity_tombstone_attributes_later_punches(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector)
    from zk_add.service import persist_identity_tombstone

    persist_identity_tombstone(db, zkt=connector.zkt_device, user=user)
    user.present = False
    user.lifecycle_state = "DELETED"
    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid="c" * 64, raw_name="")],
    )
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "c" * 64))
    assert row.device_user_id == user.id
    assert row.display_name == user.display_name
    assert decrypt_cnic(row.cnic_encrypted) == CNIC


def test_reused_terminal_user_id_never_inherits_active_or_tombstoned_identity(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    active = snapshot_user(db, connector)
    from zk_add.service import persist_identity_tombstone

    persist_identity_tombstone(db, zkt=connector.zkt_device, user=active)
    ingest_attendance(
        db,
        connector=connector,
        events=[
            event(
                event_uid="4" * 64,
                user_id=active.user_id,
                uid="999",
                raw_name="Different Employee",
            )
        ],
    )
    row = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "4" * 64)
    )
    assert row is not None
    assert row.device_user_id is None
    assert row.cnic_encrypted is None
    assert row.ords_status == "BLOCKED_IDENTITY"
    assert row.identity_resolution_status == "BLOCKED_IDENTITY"


def test_tombstone_lookup_fails_closed_when_exact_user_id_uid_is_ambiguous(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    first = snapshot_user(db, connector)
    from zk_add.service import persist_identity_tombstone

    persist_identity_tombstone(db, zkt=connector.zkt_device, user=first)
    first.present = False
    first.lifecycle_state = "DELETED"
    second = DeviceUser(
        zkt_device_id=connector.zkt_device.id,
        uid=first.uid,
        user_id=first.user_id,
        display_name=first.display_name,
        cnic_encrypted=first.cnic_encrypted,
        cnic_lookup_hash=first.cnic_lookup_hash,
        cnic_last4=first.cnic_last4,
        present=False,
        lifecycle_state="DELETED",
        source="HR_DIRECTORY_EVIDENCE",
        observed_at=utc_now(),
    )
    db.add(second)
    db.flush()
    persist_identity_tombstone(db, zkt=connector.zkt_device, user=second)

    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid="5" * 64, raw_name="")],
    )
    row = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "5" * 64)
    )
    assert row is not None
    assert row.device_user_id is None
    assert row.cnic_encrypted is None
    assert row.ords_status == "BLOCKED_IDENTITY"


@pytest.mark.parametrize("schema", [1, 2])
def test_boot_diagnostics_keep_current_image_separate_from_prior_capability(db: Session, schema):
    connector = connector_fixture(db)
    connector.ota_image_sha256 = "8" * 64
    sampled_at = utc_now()
    payload = HeartbeatPayload(firmware_version="zone-lite-2.6.17", uptime_seconds=1192,
        ota={"running_version": "2.6.17", "running_partition": "ota_1", "image_sha256": "f" * 64,
             "state": "UPDATING", "last_error": "BOOT_ROLLBACK_PREDECESSOR_UNQUALIFIED",
             "boot_health_checks": 899, "boot_health_last_ready": False},
        diagnostics={"schema_version": schema, "boot_id": "current", "sampled_uptime_ms": 1192000,
                     "ota_runtime": {"image_sha256": "9" * 64, "boot_health_last_ready": True}})
    update_heartbeat(db, connector=connector, boot_id="current", sequence=33,
                     payload=payload, device_sent_at=sampled_at)
    db.flush()
    db.expire(connector, ["firmware_diagnostics"])
    evidence = connector.firmware_diagnostics
    assert evidence["ota_runtime"] == payload.ota.model_dump(mode="json")
    assert evidence["boot_id"] == "current" and evidence["sample_sequence"] == 33
    assert evidence["sampled_at"] == sampled_at.isoformat()
    # Diagnostic evidence is not a replacement for capability/OTA admission.
    assert connector.ota_image_sha256 == "8" * 64
    update_heartbeat(db, connector=connector, boot_id="next-boot", sequence=1,
                     payload=HeartbeatPayload(diagnostics={"schema_version": 1}))
    assert connector.firmware_diagnostics["boot_id"] == "next-boot"
    assert connector.firmware_diagnostics["ota_runtime"]["image_sha256"] is None
    assert connector.firmware_diagnostics["ota_runtime"]["last_error"] == ""


def test_durability_fault_survives_connected_heartbeat_until_verified_recovery(db: Session):
    connector = connector_fixture(db)
    heartbeat = {"zkt": {"online": True, "connection_state": "ONLINE", "serial": SERIAL}}
    update_heartbeat(db, connector=connector, boot_id="reliability", sequence=1,
                     payload=HeartbeatPayload(**heartbeat, diagnostics={
                         "storage": {"durability": "DEGRADED", "write_failures": 1},
                     }))
    db.flush()
    assert connector.connected
    assert connector.lifecycle_state == "DEGRADED"
    assert connector.firmware_diagnostics["storage"]["used_bytes"] is None
    assert connector.firmware_diagnostics_at is not None
    # Older/missing diagnostics cannot manufacture a successful storage check.
    update_heartbeat(db, connector=connector, boot_id="reliability", sequence=2,
                     payload=HeartbeatPayload(**heartbeat))
    db.flush()
    assert connector.firmware_diagnostics is None
    assert connector.lifecycle_state == "DEGRADED"
    update_heartbeat(db, connector=connector, boot_id="reliability", sequence=3,
                     payload=HeartbeatPayload(**heartbeat, diagnostics={
                         "storage": {"durability": "HEALTHY"},
                     }))
    assert connector.lifecycle_state == "DEGRADED"
    update_heartbeat(db, connector=connector, boot_id="reliability", sequence=4,
                     payload=HeartbeatPayload(**heartbeat, diagnostics={
                         "storage": {"durability": "HEALTHY", "persistence_verified": True,
                                     "recovery_complete": True},
                     }))
    db.flush()
    assert connector.lifecycle_state == "ONLINE"
    fault = db.scalar(select(DeviceAlert).where(DeviceAlert.code == "ESP_DURABILITY_FAULT"))
    assert fault.state == "RESOLVED"


def test_worker_failure_is_independent_of_network_connectivity(db: Session):
    connector = connector_fixture(db)
    heartbeat = {"zkt": {"online": True, "connection_state": "ONLINE", "serial": SERIAL}}
    update_heartbeat(db, connector=connector, boot_id="worker", sequence=1,
                     payload=HeartbeatPayload(**heartbeat, diagnostics={"workers": [
                         {"name": "add_delivery", "state": "WAITING_RESOURCE"},
                         {"name": "ords_delivery", "state": "RUNNING"},
                     ]}))
    db.flush()
    assert connector.connected and connector.lifecycle_state == "DEGRADED"
    update_heartbeat(db, connector=connector, boot_id="worker", sequence=2,
                     payload=HeartbeatPayload(**heartbeat, uptime_seconds=100, diagnostics={"workers": [
                         {"name": "add_delivery", "state": "WAITING_NETWORK", "last_activity_uptime_ms": 90_000},
                         {"name": "ords_delivery", "state": "RUNNING", "last_activity_uptime_ms": 90_000},
                     ]}))
    assert connector.lifecycle_state == "ONLINE"


def test_heartbeat_tracks_flapping_and_waits_without_mutating(db: Session):
    connector = connector_fixture(db)
    payload = HeartbeatPayload(
        firmware_version="2.1.0",
        zkt={
            "online": False,
            "connection_state": "FLAPPING",
            "serial": SERIAL,
            "ip_address": "192.168.110.137",
            "model": "MB20/ID",
            "platform": "ZLM60_TFT",
            "consecutive_failures": 3,
            "flap_count_15m": 4,
            "user_record_size": 72,
            "backoff_until": (utc_now() + timedelta(minutes=2)).isoformat(),
        },
    )
    result = update_heartbeat(
        db, connector=connector, boot_id="boot-1", sequence=1, payload=payload
    )
    # Derived health: an unstable terminal link is a gating warning on a live ESP.
    assert result["state"] == "ONLINE_WITH_WARNINGS"
    assert result["terminal_link"]["state"] == "FLAPPING"
    assert connector.last_error_code == "ZKT_CONNECTION_FLAPPING"
    transition = db.scalar(select(DeviceConnectionEvent))
    assert transition and transition.to_state == "FLAPPING"
    alert = db.scalar(select(DeviceAlert).where(DeviceAlert.code == "ZKT_CONNECTION_FLAPPING"))
    assert alert and alert.severity == "WARNING"


def test_heartbeat_persists_244_recovery_capabilities(db: Session):
    connector = connector_fixture(db)
    payload = HeartbeatPayload(
        firmware_version="zone-lite-2.4.4",
        current_activity="LIVE_CAPTURE",
        zkt={
            "online": True,
            "connection_state": "ONLINE",
            "serial": SERIAL,
            "reconciliation_capabilities": {
                "history_stream_v1": True,
                "history_stream_v2": True,
                "partial_final_chunk_v1": True,
                "source_divergence_probe_v1": True,
                "source_tail_v1": True,
                "history_range_resume_verified": True,
                "max_chunk_records": 100,
                "max_credit_records": 400,
                "source_coverage_certified": True,
                "source_coverage_cursor": 5138,
            },
        },
    )
    update_heartbeat(
        db, connector=connector, boot_id="boot-244", sequence=1, payload=payload
    )
    capabilities = connector.zkt_device.capability_profile
    assert capabilities["partial_final_chunk_v1"] is True
    assert capabilities["source_divergence_probe_v1"] is True
    assert capabilities["source_coverage_cursor"] == 5138


def test_planned_truth_session_refresh_does_not_degrade_or_count_as_flapping(db: Session):
    connector = connector_fixture(db)
    connector.lifecycle_state = "ONLINE"
    connector.zkt_device.connection_state = "ONLINE"
    connector.zkt_device.online = True
    connector.zkt_device.flap_count_15m = 2
    db.flush()

    payload = HeartbeatPayload(
        firmware_version="2.2.40",
        current_activity="SESSION_REFRESH",
        zkt={
            "online": False,
            "connection_state": "SESSION_REFRESH",
            "serial": SERIAL,
            "ip_address": "192.168.110.137",
            "model": "MB20/ID",
            "platform": "ZLM60_TFT",
            "consecutive_failures": 0,
            "consecutive_successes": 3,
            "flap_count_15m": 2,
            "user_record_size": 72,
        },
    )

    result = update_heartbeat(
        db, connector=connector, boot_id="boot-refresh", sequence=1, payload=payload
    )

    assert result["state"] == "ONLINE"
    assert connector.lifecycle_state == "ONLINE"
    assert connector.zkt_device.connection_state == "SESSION_REFRESH"
    assert connector.zkt_device.online is False
    assert connector.zkt_device.flap_count_15m == 2
    assert connector.zkt_device.offline_since is None
    assert (
        db.scalar(select(DeviceAlert).where(DeviceAlert.code == "ZKT_CONNECTION_FLAPPING"))
        is None
    )


def test_heartbeat_surfaces_fail_closed_historical_backfill_state(db: Session):
    connector = connector_fixture(db)
    payload = HeartbeatPayload(
        firmware_version="2.2.12",
        zkt={
            "online": True,
            "connection_state": "ONLINE",
            "serial": SERIAL,
            "history_backfill": {
                "state": "BLOCKED",
                "coverage_start_month": "2023-04",
                "cursor_month": "2025-11",
                "failed_windows": 2,
            },
        },
    )

    result = update_heartbeat(
        db, connector=connector, boot_id="history-boot", sequence=1, payload=payload
    )

    capabilities = result["zkt"]["capabilities"]
    assert capabilities["history_backfill_state"] == "BLOCKED"
    assert capabilities["history_coverage_start_month"] == "2023-04"
    assert capabilities["history_cursor_month"] == "2025-11"
    assert capabilities["history_failed_windows"] == 2
    alert = db.scalar(select(DeviceAlert).where(DeviceAlert.code == "HISTORY_BACKFILL_BLOCKED"))
    assert alert and alert.severity == "HIGH"

    payload.zkt["history_backfill"] = {
        "state": "COMPLETE",
        "coverage_start_month": "2023-04",
        "cursor_month": "2026-07",
        "failed_windows": 0,
    }
    update_heartbeat(
        db, connector=connector, boot_id="history-boot", sequence=2, payload=payload
    )
    assert alert.state == "RESOLVED"


def test_heartbeat_surfaces_and_resolves_real_local_led_failure(db: Session):
    connector = connector_fixture(db)
    payload = HeartbeatPayload(
        firmware_version="2.2.40",
        led_state="LOCAL_FAILURE",
        zkt={
            "online": True,
            "connection_state": "ONLINE",
            "serial": SERIAL,
        },
    )

    result = update_heartbeat(
        db, connector=connector, boot_id="local-fault", sequence=1, payload=payload
    )
    assert result["state"] == "DEGRADED"
    assert connector.last_error_code == "ESP_LOCAL_FAILURE"
    alert = db.scalar(
        select(DeviceAlert).where(DeviceAlert.code == "ESP_LOCAL_FAILURE")
    )
    assert alert and alert.state == "OPEN" and alert.severity == "HIGH"

    payload.led_state = "HEALTHY"
    result = update_heartbeat(
        db, connector=connector, boot_id="local-fault", sequence=2, payload=payload
    )
    assert result["state"] == "ONLINE"
    assert connector.last_error_code is None
    assert alert.state == "RESOLVED"


def test_heartbeat_durably_fails_matching_legacy_ota_error(db: Session):
    connector = connector_fixture(db)
    connector.firmware_version = "zone-lite-2.4.12"
    connector.ota_capable = True
    connector.ota_secure_boot = True
    connector.ota_rollback_enabled = True
    connector.ota_partition_layout = "zone-lite-ota-v1"
    connector.ota_state = "UPDATING"
    release = FirmwareRelease(
        release_id="release-heartbeat-diagnostic",
        version="2.5.0",
        git_sha="a" * 40,
        image_sha256="b" * 64,
        image_size=1024,
        signing_key_id="production-key",
        partition_layout="zone-lite-ota-v1",
        minimum_bootstrap_version="2.2.0",
        storage_name="diagnostic/firmware.bin",
        manifest={"application_sha256": "c" * 64},
        manifest_signature="test-signature",
        state="HIL_ONLY",
    )
    db.add(release)
    db.flush()
    campaign = FirmwareCampaign(
        campaign_id="campaign-heartbeat-diagnostic",
        release_id=release.id,
        zone_id=connector.zone_id,
        status="PAUSED",
        actor="StateHealthAdmin",
        idempotency_key="test-key",
        reason="Diagnose a legacy local-only OTA failure",
        typed_confirmation="2.5.0",
        eligible_count=1,
        legacy_skipped_count=0,
    )
    db.add(campaign)
    db.flush()
    deployment = FirmwareDeployment(
        deployment_id="deployment-heartbeat-diagnostic",
        campaign_id=campaign.id,
        release_id=release.id,
        connector_id=connector.id,
        status="OFFERED",
        previous_version="zone-lite-2.4.12",
        target_version="2.5.0",
    )
    db.add(deployment)
    db.flush()

    update_heartbeat(
        db,
        connector=connector,
        boot_id="ota-diagnostic-boot",
        sequence=1,
        payload=HeartbeatPayload(
            firmware_version="zone-lite-2.4.12",
            ota={
                "capable": True,
                "secure_boot": True,
                "rollback_enabled": True,
                "partition_layout": "zone-lite-ota-v1",
                "state": "DOWNLOADING",
                "target_version": "2.5.0",
                "bytes_written": 0,
                "image_size": 1024,
                "last_error": "DOWNLOAD_BEGIN_FAILED",
            },
        ),
    )

    assert deployment.status == "FAILED"
    assert deployment.error_code == "DOWNLOAD_BEGIN_FAILED"
    assert campaign.status == "PAUSED"
    assert "DOWNLOAD_BEGIN_FAILED" in campaign.pause_reason
    assert connector.ota_state == "OTA_BLOCKED"
    assert connector.last_error_code == "OTA_DOWNLOAD_BEGIN_FAILED"
    alert = db.scalar(
        select(DeviceAlert).where(
            DeviceAlert.code == "OTA_DEVICE_REPORTED_FAILURE"
        )
    )
    assert alert and alert.state == "OPEN" and alert.severity == "HIGH"
    event = db.scalar(
        select(FirmwareEvent).where(FirmwareEvent.deployment_id == deployment.id)
    )
    assert event and event.state == "FAILED"


def test_heartbeat_ignores_stale_ota_error_for_different_target(db: Session):
    connector = connector_fixture(db)
    release = FirmwareRelease(
        release_id="release-heartbeat-stale",
        version="2.5.1",
        git_sha="d" * 40,
        image_sha256="e" * 64,
        image_size=2048,
        signing_key_id="production-key",
        partition_layout="zone-lite-ota-v1",
        minimum_bootstrap_version="2.2.0",
        storage_name="stale/firmware.bin",
        manifest={"application_sha256": "f" * 64},
        manifest_signature="test-signature",
        state="HIL_ONLY",
    )
    db.add(release)
    db.flush()
    campaign = FirmwareCampaign(
        campaign_id="campaign-heartbeat-stale",
        release_id=release.id,
        zone_id=connector.zone_id,
        status="ACTIVE",
        actor="StateHealthAdmin",
        idempotency_key="test-key",
        reason="Reject stale OTA diagnostics",
        typed_confirmation="2.5.1",
        eligible_count=1,
        legacy_skipped_count=0,
    )
    db.add(campaign)
    db.flush()
    deployment = FirmwareDeployment(
        deployment_id="deployment-heartbeat-stale",
        campaign_id=campaign.id,
        release_id=release.id,
        connector_id=connector.id,
        status="OFFERED",
        previous_version="zone-lite-2.4.12",
        target_version="2.5.1",
    )
    db.add(deployment)
    db.flush()

    update_heartbeat(
        db,
        connector=connector,
        boot_id="ota-stale-boot",
        sequence=1,
        payload=HeartbeatPayload(
            firmware_version="zone-lite-2.4.12",
            ota={
                "state": "DOWNLOADING",
                "target_version": "2.5.0",
                "last_error": "DOWNLOAD_BEGIN_FAILED",
            },
        ),
    )

    assert deployment.status == "OFFERED"
    assert campaign.status == "ACTIVE"
    assert connector.last_error_code is None


def test_heartbeat_ignores_stale_error_during_new_same_target_transfer(
    db: Session,
):
    connector = connector_fixture(db)
    release = FirmwareRelease(
        release_id="release-heartbeat-retry",
        version="2.5.0",
        git_sha="1" * 40,
        image_sha256="2" * 64,
        image_size=2048,
        signing_key_id="production-key",
        partition_layout="zone-lite-ota-v1",
        minimum_bootstrap_version="2.2.0",
        storage_name="retry/firmware.bin",
        manifest={"application_sha256": "3" * 64},
        manifest_signature="test-signature",
        state="HIL_ONLY",
    )
    db.add(release)
    db.flush()
    campaign = FirmwareCampaign(
        campaign_id="campaign-heartbeat-retry",
        release_id=release.id,
        zone_id=connector.zone_id,
        status="ACTIVE",
        actor="StateHealthAdmin",
        idempotency_key="retry-key",
        reason="Retry the exact signed HIL candidate safely",
        typed_confirmation="2.5.0",
        eligible_count=1,
        legacy_skipped_count=0,
    )
    db.add(campaign)
    db.flush()
    deployment = FirmwareDeployment(
        deployment_id="deployment-heartbeat-retry",
        campaign_id=campaign.id,
        release_id=release.id,
        connector_id=connector.id,
        status="OFFERED",
        previous_version="zone-lite-2.4.12",
        target_version="2.5.0",
    )
    db.add(deployment)
    db.flush()

    update_heartbeat(
        db,
        connector=connector,
        boot_id="ota-retry-boot",
        sequence=1,
        payload=HeartbeatPayload(
            firmware_version="zone-lite-2.4.12",
            ota={
                "state": "UPDATING",
                "target_version": "2.5.0",
                "bytes_written": 0,
                "image_size": 2048,
                "last_error": "DOWNLOAD_BEGIN_FAILED",
            },
        ),
    )

    assert deployment.status == "OFFERED"
    assert campaign.status == "ACTIVE"
    assert connector.ota_state == "UPDATING"
    assert connector.last_error_code is None


def test_previous_firmware_return_requires_two_fresh_same_boot_heartbeats(db: Session):
    connector = connector_fixture(db)
    now = utc_now()
    release = FirmwareRelease(
        release_id="release-two-heartbeats",
        version="2.5.4",
        git_sha="a" * 40,
        image_sha256="b" * 64,
        image_size=1024,
        signing_key_id="production-key",
        partition_layout="zone-lite-ota-v1",
        minimum_bootstrap_version="2.2.0",
        storage_name="two-heartbeats/firmware.bin",
        manifest={"application_sha256": "c" * 64},
        manifest_signature="test-signature",
        state="HIL_ONLY",
    )
    db.add(release)
    db.flush()
    campaign = FirmwareCampaign(
        campaign_id="campaign-two-heartbeats",
        release_id=release.id,
        zone_id=connector.zone_id,
        status="PAUSED",
        actor="StateHealthAdmin",
        idempotency_key="two-heartbeats-key",
        reason="Require fresh rollback evidence",
        typed_confirmation="2.5.4",
        eligible_count=1,
        legacy_skipped_count=0,
    )
    db.add(campaign)
    db.flush()
    deployment = FirmwareDeployment(
        deployment_id="deployment-two-heartbeats",
        campaign_id=campaign.id,
        release_id=release.id,
        connector_id=connector.id,
        status="BOOTED_PENDING",
        previous_version="zone-lite-2.4.12",
        target_version="2.5.4",
        bytes_written=1024,
    )
    db.add(deployment)
    db.flush()
    db.add(
        FirmwareEvent(
            deployment_id=deployment.id,
            state="BOOTED_PENDING",
            details={
                "running_version": "zone-lite-2.5.4",
                "running_partition": "ota_1",
                "image_sha256": "c" * 64,
            },
            created_at=now - timedelta(seconds=120),
        )
    )
    db.add(
        DeviceTelemetry(
            connector_id=connector.id,
            boot_id="new-boot",
            sequence=1,
            uptime_seconds=60,
            payload={
                "firmware_version": "zone-lite-2.4.12",
                "ota": {"state": "", "target_version": "2.5.4"},
                "uptime_seconds": 60,
            },
            created_at=now - timedelta(seconds=30),
        )
    )
    db.flush()
    connector.boot_id = "new-boot"
    connector.last_sequence = 2
    evidence = previous_firmware_return_evidence(
        db,
        connector=connector,
        deployment=deployment,
        payload=HeartbeatPayload(
            firmware_version="zone-lite-2.4.12",
            uptime_seconds=90,
        ),
    )
    assert evidence and evidence["reset_cause"] == "not_reported"


def test_admin_lease_result_is_durable(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, name=f"Ayesha-S-{CNIC}")
    lease, command = create_admin_lease(
        db,
        connector=connector,
        user=user,
        idempotency_key="lease-test-0001",
        actor="StateHealthAdmin",
    )
    apply_command_update(
        db,
        connector=connector,
        command_id=command.command_id,
        status="SUCCEEDED",
        result={"verified_privilege": 14, "expires_epoch": 1_900_000_000},
        error_code=None,
        error_message=None,
    )
    assert lease.state == "ACTIVE"
    expires_at = lease.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    assert int(expires_at.timestamp()) == 1_900_000_000


@pytest.mark.parametrize("status", ["FAILED", "CANCELLED", "CANCELED", "EXPIRED"])
def test_admin_lease_terminal_grant_does_not_remain_active(
    db: Session, status: str
):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, name=f"Ayesha-S-{CNIC}")
    lease, command = create_admin_lease(
        db,
        connector=connector,
        user=user,
        idempotency_key=f"lease-terminal-{status.lower()}",
        actor="StateHealthAdmin",
    )
    apply_command_update(
        db,
        connector=connector,
        command_id=command.command_id,
        status=status,
        result={},
        error_code="GRANT_NOT_COMPLETED",
        error_message=None,
    )
    assert lease.state == "FAILED"
    assert lease.last_error == "GRANT_NOT_COMPLETED"


def test_stale_granting_lease_is_repaired_from_terminal_command(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, name=f"Ayesha-S-{CNIC}")
    lease, command = create_admin_lease(
        db,
        connector=connector,
        user=user,
        idempotency_key="lease-stale-granting",
        actor="StateHealthAdmin",
    )
    command.status = "EXPIRED"
    command.completed_at = utc_now()
    db.flush()

    assert lease.state == "GRANTING"
    assert reconcile_admin_lease_states(db) == 1
    assert lease.state == "FAILED"
    assert "expired" in (lease.last_error or "")


def test_cancelled_revoke_is_retried_instead_of_sticking(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, name=f"Ayesha-S-{CNIC}")
    lease, grant = create_admin_lease(
        db,
        connector=connector,
        user=user,
        idempotency_key="lease-revoke-retry",
        actor="StateHealthAdmin",
    )
    apply_command_update(
        db,
        connector=connector,
        command_id=grant.command_id,
        status="SUCCEEDED",
        result={"verified_privilege": 14, "expires_epoch": 1},
        error_code=None,
        error_message=None,
    )
    first_revoke = worker.queue_due_revokes(db)[0]
    first_revoke.status = "CANCELLED"
    lease.state = "OVERDUE"
    db.flush()

    retries = worker.queue_due_revokes(db)
    assert len(retries) == 1
    assert retries[0].id != first_revoke.id
    assert lease.state == "REVOKING"


def test_step_up_authentication_rejects_wrong_password(db: Session):
    _raw, row = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    context = AdminContext(row.id, row.username, row.csrf_token, row.last_step_up_at)
    require_step_up("correct-password", db, context)
    assert not db.dirty  # a password action must not lock the sign-in row while it runs
    with pytest.raises(HTTPException) as exc:
        require_step_up("wrong-password", db, context)
    assert exc.value.status_code == 403


def test_cnic_validation_machine_projection_and_browser_secrecy():
    with pytest.raises(ValidationError):
        UserCreateRequest.model_validate(
            {
                "display_name": "User",
                "cnic": "123",
                "password": "x",
                "idempotency_key": "create-0001",
            }
        )
    with pytest.raises(ValidationError):
        UserUpdateRequest.model_validate(
            {
                "expected_version": 1,
                "password": "x",
                "idempotency_key": "update-0001",
            }
        )
    projected = build_machine_name(
        display_name="زارا State Life Employee",
        cnic=CNIC,
        shift_worker=True,
        byte_limit=24,
    )
    assert len(projected.encode("utf-8")) <= 24
    assert projected.endswith(f"-S-{CNIC}")


def test_attendance_ingestion_is_idempotent_sanitized_and_ords_is_ephemeral(db: Session):
    connector = connector_fixture(db)
    incoming = event(event_uid="e" * 64, raw_name=f"Ayesha-{CNIC}")
    incoming.raw_event["nested"] = {
        "cnic": CNIC,
        "wifi_password": "must-not-persist",
        "rows": [{"raw_name": f"Ayesha-{CNIC}"}],
    }
    accepted, duplicates = ingest_attendance(
        db, connector=connector, events=[incoming, incoming]
    )
    assert accepted == [incoming.event_uid]
    assert duplicates == [incoming.event_uid]
    row = db.scalar(select(AttendanceEvent))
    assert row.raw_event["raw_name"] == "[REDACTED]"
    assert row.raw_event["nested"] == {
        "cnic": "[REDACTED]",
        "wifi_password": "[REDACTED]",
        "rows": [{"raw_name": "[REDACTED]"}],
    }
    outbox = db.scalar(select(OrdsOutbox))
    assert outbox and not hasattr(outbox, "payload")
    payload = oracle_payload(connector, connector.zkt_device, row, CNIC)
    assert payload["cnic"] == CNIC
    assert payload["capturetype"] == "LIVE"


def test_impossible_device_time_is_preserved_but_never_queued_as_attendance(
    db: Session,
):
    connector = connector_fixture(db)
    incoming = event(event_uid="0" * 64, raw_name=f"Ayesha-{CNIC}")
    incoming.device_event_time = datetime(2001, 1, 1, tzinfo=timezone.utc)

    accepted, duplicates = ingest_attendance(
        db,
        connector=connector,
        events=[incoming],
    )
    db.flush()

    assert accepted == [incoming.event_uid]
    assert duplicates == []
    row = db.scalar(
        select(AttendanceEvent).where(
            AttendanceEvent.event_uid == incoming.event_uid
        )
    )
    assert row is not None
    assert row.ords_status == "QUARANTINED_INVALID_DEVICE_TIME"
    assert row.clock_quality == "INVALID"
    assert db.scalar(select(OrdsOutbox)) is None
    alert = db.scalar(
        select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code == "ATTENDANCE_TIMESTAMP_QUARANTINED",
        )
    )
    assert alert is not None


def test_attendance_batch_uses_bounded_flushes_and_duplicate_retry_uses_none(
    db: Session,
):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    incoming = [
        event(event_uid=f"{index:064x}")
        for index in range(1, 101)
    ]
    flush_count = 0

    def count_flush(*_args):
        nonlocal flush_count
        flush_count += 1

    sqlalchemy_event.listen(db, "before_flush", count_flush)
    try:
        accepted, duplicates = ingest_attendance(
            db,
            connector=connector,
            events=incoming,
        )
        first_flush_count = flush_count
        retry_accepted, retry_duplicates = ingest_attendance(
            db,
            connector=connector,
            events=incoming,
        )
    finally:
        sqlalchemy_event.remove(db, "before_flush", count_flush)

    assert len(accepted) == 100
    assert duplicates == []
    assert first_flush_count == 2
    assert retry_accepted == []
    assert retry_duplicates == [row.event_uid for row in incoming]
    assert flush_count == first_flush_count
    assert db.scalar(
        select(func.count()).select_from(AttendanceEvent)
    ) == 100
    assert db.scalar(
        select(func.count()).select_from(OrdsOutbox)
    ) == 100


def test_attendance_rejects_corrupt_event_uids_and_ords_conflicts_are_idempotent():
    assert event_uid_is_valid("a" * 64)
    assert not event_uid_is_valid("a" * 31 + "?" + "b" * 32)
    with pytest.raises(ValidationError):
        AttendanceBatchRequest.model_validate(
            {
                "batch_id": "corrupt-batch",
                "events": [
                    {
                        "event_uid": "a" * 31 + "?" + "b" * 32,
                        "user_id": "1",
                        "device_event_time": "2026-07-13T13:00:00Z",
                        "captured_at": "2026-07-13T13:00:01Z",
                        "source": "LIVE",
                    }
                ],
            }
        )
    assert ords_delivery_succeeded(409, {"message": "resource already exists"})
    assert ords_delivery_succeeded(201, {"success": True})
    assert not ords_delivery_succeeded(400, {"success": False})


def test_attendance_batch_quarantines_one_poison_row_without_blocking_neighbors(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector)
    first = event(event_uid="1" * 64).model_dump(mode="json")
    poison = event(event_uid="2" * 64).model_dump(mode="json")
    poison["event_uid"] = "2" * 31 + "?" + "2" * 32
    last = event(event_uid="3" * 64).model_dump(mode="json")
    payload = {"batch_id": "mixed-valid-and-poison", "events": [first, poison, last]}

    settlement = settle_attendance_batch(db, connector=connector, payload=payload)
    db.flush()

    assert settlement.outcome == "COMMITTED_WITH_QUARANTINE"
    assert settlement.accepted_event_uids == ["1" * 64, "3" * 64]
    assert settlement.duplicate_event_uids == []
    assert settlement.quarantined_count == 1
    assert [row["index"] for row in settlement.rejected] == [1]
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 2
    assert db.scalar(select(func.count()).select_from(OrdsOutbox)) == 2

    receipt = db.scalar(select(AttendanceBatchReceipt))
    assert receipt is not None
    assert receipt.accepted_count == 2
    assert receipt.quarantined_count == 1
    items = db.scalars(
        select(AttendanceBatchItem).order_by(AttendanceBatchItem.item_index)
    ).all()
    assert [row.disposition for row in items] == ["ACCEPTED", "QUARANTINED", "ACCEPTED"]
    assert items[1].event_uid is None
    assert items[1].protected_payload
    assert decrypt_json(items[1].protected_payload)["event_uid"] == poison["event_uid"]
    alert = db.scalar(
        select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code == "ATTENDANCE_EVENT_QUARANTINED",
            DeviceAlert.state == "OPEN",
        )
    )
    assert alert is not None
    assert alert.severity == "MEDIUM"
    assert connector.lifecycle_state == "ONLINE"


@pytest.mark.parametrize(
    ("field", "invalid_value"),
    [
        ("uid", "u" * 41),
        ("uid", "unsafe\x00uid"),
        ("user_id", "u" * 101),
        ("user_id", "unsafe\x00user"),
        ("raw_name", "n" * 256),
        ("status", "s" * 41),
        ("status", 10**40),
        ("punch", "p" * 41),
        ("clock_quality", "q" * 41),
        ("boot_id", "b" * 101),
        ("sequence", 2**63),
        ("clock_drift_seconds", float("inf")),
        ("raw_event", {"nested": {"value": "unsafe\x00json"}}),
        ("raw_event", {"counter": 2**63}),
    ],
    ids=[
        "uid-length",
        "uid-null",
        "user-id-length",
        "user-id-null",
        "raw-name-length",
        "status-string-length",
        "status-integer-length",
        "punch-length",
        "clock-quality-length",
        "boot-id-length",
        "sequence-bigint-overflow",
        "clock-drift-non-finite",
        "raw-event-null",
        "raw-event-integer-overflow",
    ],
)
def test_attendance_batch_quarantines_database_unsafe_values_before_ingestion(
    db: Session,
    field: str,
    invalid_value: object,
):
    connector = connector_fixture(db)
    make_writable(connector)
    snapshot_user(db, connector)
    valid = event(event_uid="a" * 64).model_dump(mode="json")
    poison = event(event_uid="b" * 64).model_dump(mode="json")
    poison[field] = invalid_value

    settlement = settle_attendance_batch(
        db,
        connector=connector,
        payload={
            "batch_id": f"database-boundary-{field}",
            "events": [valid, poison],
        },
    )
    db.flush()

    assert settlement.outcome == "COMMITTED_WITH_QUARANTINE"
    assert settlement.accepted_event_uids == ["a" * 64]
    assert settlement.quarantined_count == 1
    assert settlement.rejected[0]["index"] == 1
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 1
    assert db.scalar(select(func.count()).select_from(OrdsOutbox)) == 1
    items = db.scalars(
        select(AttendanceBatchItem).order_by(AttendanceBatchItem.item_index)
    ).all()
    assert [row.disposition for row in items] == ["ACCEPTED", "QUARANTINED"]


def test_attendance_batch_quarantines_database_unsafe_batch_id(db: Session):
    connector = connector_fixture(db)
    settlement = settle_attendance_batch(
        db,
        connector=connector,
        payload={
            "batch_id": "unsafe\x00batch",
            "events": [event(event_uid="c" * 64).model_dump(mode="json")],
        },
    )
    db.flush()

    assert settlement.outcome == "QUARANTINED"
    assert settlement.accepted_count == 0
    assert settlement.quarantined_count == 1
    assert settlement.rejected[0]["code"] == "ATTENDANCE_BATCH_ID_INVALID"
    receipt = db.scalar(select(AttendanceBatchReceipt))
    assert receipt is not None
    assert receipt.batch_id.startswith("invalid-")
    assert "\x00" not in receipt.batch_id
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 0


def test_attendance_batch_retry_returns_same_receipt_without_reinserting(db: Session):
    connector = connector_fixture(db)
    incoming = event(event_uid="4" * 64).model_dump(mode="json")
    payload = {"batch_id": "stable-retry", "events": [incoming]}

    first = settle_attendance_batch(db, connector=connector, payload=payload)
    db.flush()
    replay = settle_attendance_batch(db, connector=connector, payload=payload)
    db.flush()

    assert replay.duplicate_batch is True
    assert replay.receipt_id == first.receipt_id
    assert replay.accepted_event_uids == first.accepted_event_uids
    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 1
    assert db.scalar(select(func.count()).select_from(AttendanceBatchItem)) == 1
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 1
    assert db.scalar(select(AttendanceBatchReceipt).limit(1)).observation_count == 2


@pytest.mark.parametrize("reported_value", ["f" * 64, "malformed-digest"])
def test_attendance_batch_retry_with_changed_reported_digest_is_quarantined(
    db: Session,
    reported_value: str,
):
    connector = connector_fixture(db)
    incoming = event(event_uid="d" * 64).model_dump(mode="json")
    digest = payload_digest([incoming])
    committed_payload = {
        "batch_id": "reported-digest-changed-on-retry",
        "payload_digest": digest,
        "events": [incoming],
    }
    changed_report_payload = {
        **committed_payload,
        "payload_digest": reported_value,
    }

    committed = settle_attendance_batch(
        db,
        connector=connector,
        payload=committed_payload,
    )
    db.flush()
    quarantined = settle_attendance_batch(
        db,
        connector=connector,
        payload=changed_report_payload,
    )
    db.flush()
    quarantined_replay = settle_attendance_batch(
        db,
        connector=connector,
        payload=changed_report_payload,
    )
    committed_replay = settle_attendance_batch(
        db,
        connector=connector,
        payload=committed_payload,
    )
    db.flush()

    assert committed.outcome == "COMMITTED"
    assert committed_replay.receipt_id == committed.receipt_id
    assert quarantined.outcome == "QUARANTINED"
    assert quarantined.accepted_count == 0
    assert quarantined.quarantined_count == 1
    assert quarantined.rejected[0]["code"] == "ATTENDANCE_BATCH_DIGEST_MISMATCH"
    assert quarantined_replay.duplicate_batch is True
    assert quarantined_replay.receipt_id == quarantined.receipt_id
    assert quarantined.receipt_id != committed.receipt_id
    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 2
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 1


def test_batch_level_failure_persists_one_quarantine_disposition_per_input(
    db: Session,
):
    connector = connector_fixture(db)
    events = [
        event(event_uid=character * 64).model_dump(mode="json")
        for character in ("1", "2", "3")
    ]
    settlement = settle_attendance_batch(
        db,
        connector=connector,
        payload={
            "batch_id": "multi-row-digest-mismatch",
            "payload_digest": "f" * 64,
            "events": events,
        },
    )
    db.flush()

    assert settlement.outcome == "QUARANTINED"
    assert settlement.quarantined_count == 3
    assert [row["index"] for row in settlement.rejected] == [0, 1, 2]
    receipt = db.scalar(select(AttendanceBatchReceipt))
    assert receipt is not None
    assert receipt.item_count == 3
    items = db.scalars(
        select(AttendanceBatchItem).order_by(AttendanceBatchItem.item_index)
    ).all()
    assert len(items) == 3
    assert [row.item_index for row in items] == [0, 1, 2]
    assert all(row.disposition == "QUARANTINED" for row in items)
    assert all(row.error_code == "ATTENDANCE_BATCH_DIGEST_MISMATCH" for row in items)
    assert all(
        decrypt_json(row.protected_payload)["__batch_context"]["batch_id"]
        == "multi-row-digest-mismatch"
        for row in items
    )


def test_attendance_batch_id_reuse_with_changed_payload_is_durably_quarantined(
    db: Session,
):
    connector = connector_fixture(db)
    first_payload = {
        "batch_id": "reused-batch-id",
        "events": [event(event_uid="5" * 64).model_dump(mode="json")],
    }
    changed_payload = {
        "batch_id": "reused-batch-id",
        "events": [event(event_uid="6" * 64).model_dump(mode="json")],
    }

    settle_attendance_batch(db, connector=connector, payload=first_payload)
    db.flush()
    conflict = settle_attendance_batch(db, connector=connector, payload=changed_payload)
    db.flush()

    assert conflict.outcome == "QUARANTINED"
    assert conflict.accepted_count == 0
    assert conflict.rejected[0]["code"] == "ATTENDANCE_BATCH_ID_CONFLICT"
    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 2
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 1


def test_attendance_quarantine_review_is_safe_audited_and_idempotent(db: Session):
    connector = connector_fixture(db)
    poison = event(event_uid="7" * 64, raw_name=f"Sensitive-{CNIC}").model_dump(
        mode="json"
    )
    poison["source"] = "UNSUPPORTED"
    settle_attendance_batch(
        db,
        connector=connector,
        payload={"batch_id": f"Sensitive-batch-{CNIC}", "events": [poison]},
    )
    db.flush()
    item = db.scalar(select(AttendanceBatchItem))
    assert item is not None

    summary = attendance_quarantine_summary(db, connector_id=connector.id)
    assert summary["totals"] == {"all": 1, "open": 1}
    assert summary["rows"][0]["error_path"] == "source"
    assert "batch_id" not in summary["rows"][0]
    assert CNIC not in json.dumps(summary, default=str)
    alert = db.scalar(
        select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code == "ATTENDANCE_EVENT_QUARANTINED",
        )
    )
    assert alert is not None
    assert CNIC not in json.dumps(alert.details, default=str)
    revealed = reveal_attendance_quarantine(
        db,
        item=item,
        actor="reviewer",
        reason="Investigating the rejected source value.",
        idempotency_key="reveal-attendance-0001",
    )
    reveal_attendance_quarantine(
        db,
        item=item,
        actor="reviewer",
        reason="Investigating the rejected source value.",
        idempotency_key="reveal-attendance-0001",
    )
    db.flush()
    assert revealed["payload"]["raw_name"] == f"Sensitive-{CNIC}"
    assert revealed["payload"]["__batch_context"]["batch_id"] == (
        f"Sensitive-batch-{CNIC}"
    )
    assert db.scalar(
        select(func.count(AuditEvent.id)).where(
            AuditEvent.action == "ATTENDANCE_QUARANTINE_EVIDENCE_REVEALED"
        )
    ) == 1

    review_attendance_quarantine(
        db,
        item=item,
        actor="reviewer",
        reason="Confirmed malformed terminal source; no replay required.",
        idempotency_key="review-attendance-0001",
    )
    review_attendance_quarantine(
        db,
        item=item,
        actor="reviewer",
        reason="Confirmed malformed terminal source; no replay required.",
        idempotency_key="review-attendance-0001",
    )
    db.flush()
    assert item.review_state == "REVIEWED"
    assert attendance_quarantine_summary(db, connector_id=connector.id)["totals"] == {
        "all": 1,
        "open": 0,
    }
    assert db.scalar(
        select(func.count(AuditEvent.id)).where(
            AuditEvent.action == "ATTENDANCE_QUARANTINE_REVIEWED"
        )
    ) == 1
    assert db.scalar(
        select(func.count(DeviceAlert.id)).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code == "ATTENDANCE_EVENT_QUARANTINED",
            DeviceAlert.state == "OPEN",
        )
    ) == 0


def test_attendance_quarantine_review_locks_connector_boundary(
    db: Session,
    monkeypatch,
):
    connector = connector_fixture(db)
    poison = event(event_uid="e" * 64).model_dump(mode="json")
    poison["source"] = "UNSUPPORTED"
    settle_attendance_batch(
        db,
        connector=connector,
        payload={"batch_id": "connector-review-lock", "events": [poison]},
    )
    db.flush()
    item = db.scalar(select(AttendanceBatchItem))
    assert item is not None
    original_scalar = db.scalar
    lock_observed = False

    def record_scalar(statement, *args, **kwargs):
        nonlocal lock_observed
        if getattr(statement, "_for_update_arg", None) is not None:
            lock_observed = True
        return original_scalar(statement, *args, **kwargs)

    monkeypatch.setattr(db, "scalar", record_scalar)
    review_attendance_quarantine(
        db,
        item=item,
        actor="reviewer",
        reason="Confirm connector-scoped review serialization.",
        idempotency_key="review-lock-boundary-0001",
    )
    db.flush()

    assert lock_observed is True
    assert item.review_state == "REVIEWED"


def test_attendance_batch_storage_failure_rolls_back_without_a_false_settlement(
    db: Session,
):
    connector = connector_fixture(db)
    payload = {
        "batch_id": "must-not-ack",
        "events": [event(event_uid="8" * 64).model_dump(mode="json")],
    }

    def fail_flush(*_args):
        raise RuntimeError("simulated durable storage failure")

    sqlalchemy_event.listen(db, "before_flush", fail_flush)
    try:
        with pytest.raises(RuntimeError, match="durable storage failure"):
            settle_attendance_batch(db, connector=connector, payload=payload)
    finally:
        sqlalchemy_event.remove(db, "before_flush", fail_flush)
        db.rollback()

    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 0
    assert db.scalar(select(func.count()).select_from(AttendanceBatchItem)) == 0
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 0


def test_websocket_attendance_ack_is_emitted_only_after_durable_commit(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    connector = connector_fixture(db)
    committed = False

    @contextmanager
    def tracked_scope():
        nonlocal committed
        try:
            yield db
            db.commit()
            committed = True
        except Exception:
            db.rollback()
            raise

    class FakeWebSocket:
        def __init__(self):
            self.messages: list[dict] = []

        async def send_json(self, message: dict):
            assert committed is True
            self.messages.append(message)

    monkeypatch.setattr(add_web, "session_scope", tracked_scope)
    websocket = FakeWebSocket()
    envelope = Envelope(
        schema_version="2",
        message_id="commit-before-ack-1",
        connector_id=connector.connector_id,
        boot_id="boot-commit-before-ack",
        seq=1,
        sent_at=utc_now(),
        type="attendance_batch",
        payload={
            "batch_id": "commit-before-ack",
            "events": [event(event_uid="9" * 64).model_dump(mode="json")],
        },
    )

    asyncio.run(add_web.handle_envelope(connector.id, envelope, websocket))

    assert websocket.messages[0]["type"] == "ack"
    assert websocket.messages[0]["outcome"] == "COMMITTED"
    assert websocket.messages[0]["accepted"] == 1
    assert websocket.messages[0]["quarantined"] == 0
    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 1


def test_websocket_attendance_storage_failure_never_emits_ack(
    db: Session,
    monkeypatch: pytest.MonkeyPatch,
):
    connector = connector_fixture(db)

    @contextmanager
    def tracked_scope():
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise

    class FakeWebSocket:
        def __init__(self):
            self.messages: list[dict] = []

        async def send_json(self, message: dict):
            self.messages.append(message)

    def fail_settlement(*_args, **_kwargs):
        raise RuntimeError("simulated database outage")

    monkeypatch.setattr(add_web, "session_scope", tracked_scope)
    monkeypatch.setattr(add_web, "settle_attendance_batch", fail_settlement)
    websocket = FakeWebSocket()
    envelope = Envelope(
        schema_version="2",
        message_id="no-false-ack-1",
        connector_id=connector.connector_id,
        boot_id="boot-no-false-ack",
        seq=1,
        sent_at=utc_now(),
        type="attendance_batch",
        payload={
            "batch_id": "no-false-ack",
            "events": [event(event_uid="a" * 64).model_dump(mode="json")],
        },
    )

    with pytest.raises(RuntimeError, match="database outage"):
        asyncio.run(add_web.handle_envelope(connector.id, envelope, websocket))

    assert websocket.messages == []
    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 0


def test_device_stream_end_to_end_bootstraps_then_acks_each_message_in_order(
    db: Session, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    connector, token, _created = onboard_connector(
        db, hardware_id=MAC, zone_id="ZONE-SLICTOWER-3FL", zone_name="ZONE-SLICTOWER-3FL",
        device_id="1", firmware_version="2.1.0", expected_serial=SERIAL, actor="test",
        ip_address="127.0.0.1",
    )
    db.commit()
    # The app's worker threads use this same Session while the stream is open,
    # so the test thread must not touch ORM state until the session has ended.
    connector_pk, connector_id = connector.id, connector.connector_id

    @contextmanager
    def shared_scope():
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise

    monkeypatch.setattr(add_web, "session_scope", shared_scope)

    def log_envelope(seq: int) -> str:
        return Envelope(
            schema_version="2", message_id=f"stream-log-{seq}", connector_id=connector_id,
            boot_id="stream-boot", seq=seq, sent_at=utc_now(), type="log",
            payload={"level": "INFO", "subsystem": "firmware", "code": "STREAM_TEST", "message": "ok"},
        ).model_dump_json()

    headers = {"Authorization": f"Bearer {token}", "X-ADD-Connector-Id": connector_id}
    with TestClient(app).websocket_connect("/device/v2/stream", headers=headers) as stream:
        bootstrap = [stream.receive_json(), stream.receive_json()]
        assert [message["type"] for message in bootstrap] == [
            "identity_catalog_begin", "identity_catalog_commit",
        ]
        coverage = stream.receive_json()
        assert coverage["type"] == "source_coverage"
        stream.send_text(log_envelope(1))
        stream.send_text("{not an envelope")
        stream.send_text(log_envelope(2))
        replies = [stream.receive_json() for _ in range(3)]
        # Leaving the block cancels the app at once; let the session end first.
        stream.close(1000)
        deadline = time.monotonic() + 5
        while not any(record.getMessage().startswith("ADD device session ended ")
                      for record in caplog.records):
            assert time.monotonic() < deadline, "the device session never ended"
            time.sleep(0.01)
    assert [(reply["type"], reply.get("seq", reply.get("code"))) for reply in replies] == [
        ("ack", 1), ("error", "INVALID_ENVELOPE"), ("ack", 2),
    ]
    stored = db.get(Connector, connector_pk)
    db.refresh(stored)
    assert (stored.boot_id, stored.last_sequence, stored.connected) == ("stream-boot", 2, False)
    [ended] = [record.getMessage() for record in caplog.records
               if record.getMessage().startswith("ADD device session ended ")]
    assert f"connector_id={connector_id} end=closed close_code=1000 " in ended
    assert " messages_in=3 " in ended and " processed=3 " in ended and " messages_out=6 " in ended
    assert token not in caplog.text


def test_successful_message_only_resolves_rejection_for_the_same_path(db: Session):
    connector = connector_fixture(db)
    connector.connected, connector.last_seen_at = True, utc_now()
    connector.lifecycle_state = "DEGRADED"
    connector.last_error_code = "DEVICE_MESSAGE_REJECTED"
    connector.last_error_message = "attendance_batch message was rejected."
    alert = upsert_alert(
        db,
        connector,
        code="DEVICE_MESSAGE_REJECTED",
        severity="HIGH",
        message="attendance_batch message was rejected.",
        details={"message_type": "attendance_batch", "error_type": "ValidationError"},
    )
    db.flush()

    assert not resolve_message_rejection(
        db, connector, message_type="user_snapshot"
    )
    assert alert.state == "OPEN"
    assert connector.lifecycle_state == "DEGRADED"
    assert resolve_message_rejection(
        db, connector, message_type="attendance_batch"
    )
    assert alert.state == "RESOLVED"
    assert connector.lifecycle_state == "ONLINE"
    assert connector.last_error_code is None


def test_oracle_receipts_are_durable_idempotent_and_order_independent(db: Session):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    observed_at = utc_now()
    before_event = OracleReceiptBatchRequest(
        confirmation_path="FIRMWARE_RECONCILE",
        oracle_observed_at=observed_at,
        event_uids=["7" * 64],
    )
    applied, awaiting, rejected = record_oracle_receipts(
        db,
        connector=connector,
        batch=before_event,
    )
    assert (applied, awaiting, rejected) == (0, 1, 0)
    receipt = db.scalar(
        select(OracleReceipt).where(OracleReceipt.event_uid == "7" * 64)
    )
    assert receipt and receipt.attendance_event_id is None

    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid="7" * 64)],
    )
    first = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "7" * 64)
    )
    first_outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == first.id)
    )
    assert first.ords_status == "FIRMWARE_RECEIPT_UNVERIFIED"
    assert first.oracle_confirmation_path is None
    assert first.oracle_confirmed_at is None
    assert first_outbox.status == "FIRMWARE_RECEIPT_UNVERIFIED"
    assert first_outbox.acknowledged_at is None
    assert receipt.attendance_event_id == first.id

    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid="8" * 64)],
    )
    second = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == "8" * 64)
    )
    assert second.ords_status == "PENDING"
    applied, awaiting, rejected = record_oracle_receipts(
        db,
        connector=connector,
        batch=OracleReceiptBatchRequest(
            confirmation_path="FIRMWARE_LIVE",
            oracle_observed_at=observed_at,
            event_uids=["8" * 64],
        ),
    )
    assert (applied, awaiting, rejected) == (1, 0, 0)
    assert second.ords_status == "FIRMWARE_RECEIPT_UNVERIFIED"
    assert second.oracle_confirmation_path is None
    assert second.oracle_confirmed_at is None

    record_oracle_receipts(
        db,
        connector=connector,
        batch=before_event,
    )
    assert receipt.observation_count == 2
    metrics = ords_delivery_metrics(db)
    assert metrics["backlog"] == 2
    assert metrics["acknowledged"] == 0
    assert metrics["acknowledged_firmware"] == 0
    assert metrics["firmware_unverified"] == 2


def test_firmware_receipts_require_oracle_proof_and_missing_events_are_requeued(
    db: Session,
):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    observed_at = utc_now()
    event_uids = ["a" * 64, "b" * 64]
    ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid=event_uid) for event_uid in event_uids],
    )
    record_oracle_receipts(
        db,
        connector=connector,
        batch=OracleReceiptBatchRequest(
            confirmation_path="FIRMWARE_RECONCILE",
            oracle_observed_at=observed_at,
            event_uids=event_uids,
        ),
    )
    rows = db.scalars(
        select(AttendanceEvent).order_by(AttendanceEvent.event_uid.asc())
    ).all()
    outboxes = db.scalars(
        select(OrdsOutbox).order_by(OrdsOutbox.id.asc())
    ).all()
    for row, outbox in zip(rows, outboxes, strict=True):
        row.ords_status = "FIRMWARE_RECEIPT_VERIFYING"
        outbox.status = "FIRMWARE_RECEIPT_VERIFYING"
        outbox.attempt_count = 1

    apply_firmware_receipt_missing(db, claimed_id=outboxes[0].id)
    apply_ords_confirmation(
        db,
        claimed_id=outboxes[1].id,
        path="FIRMWARE_RECEIPT_MEMBERSHIP_CHECK",
    )

    assert outboxes[0].status == "PENDING"
    assert outboxes[0].next_attempt_at is not None
    assert outboxes[0].last_error == "FIRMWARE_RECEIPT_NOT_IN_ORACLE"
    assert rows[0].ords_status == "PENDING"
    assert rows[0].oracle_confirmed_at is None
    assert rows[0].oracle_confirmation_path is None
    assert outboxes[1].status == "ACKED_CHECK"
    assert rows[1].ords_status == "ACKED_CHECK"
    assert rows[1].oracle_confirmation_path == (
        "FIRMWARE_RECEIPT_MEMBERSHIP_CHECK"
    )
    assert rows[1].oracle_confirmed_at is not None
    metrics = ords_delivery_metrics(db)
    assert metrics["backlog"] == 1
    assert metrics["acknowledged"] == 1
    assert metrics["firmware_unverified"] == 0


def test_legacy_firmware_ack_is_claimed_for_bounded_membership_audit(db: Session):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    event_uid = "d" * 64
    ingest_attendance(db, connector=connector, events=[event(event_uid=event_uid)])
    attendance = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == event_uid)
    )
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == attendance.id)
    )
    attendance.ords_status = "ACKED_FIRMWARE"
    outbox.status = "ACKED_FIRMWARE"
    outbox.acknowledged_at = utc_now()
    db.commit()

    previous_bind = SessionLocal.kw.get("bind")
    SessionLocal.configure(bind=db.get_bind())
    try:
        claims = claim_firmware_receipt_audit_batch(limit=1)
        assert claims == [(outbox.id, event_uid, connector.id)]
        with SessionLocal() as verification:
            claimed_outbox = verification.get(OrdsOutbox, outbox.id)
            claimed_event = verification.get(AttendanceEvent, attendance.id)
            assert claimed_outbox.status == "FIRMWARE_RECEIPT_VERIFYING"
            assert claimed_outbox.attempt_count == 1
            assert claimed_outbox.last_attempt_at is not None
            assert claimed_event.ords_status == "FIRMWARE_RECEIPT_VERIFYING"
    finally:
        SessionLocal.configure(bind=previous_bind)


def test_firmware_receipt_audit_failure_stays_unverified_and_late_receipt_cannot_downgrade_direct_proof(
    db: Session,
):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    event_uid = "c" * 64
    ingest_attendance(db, connector=connector, events=[event(event_uid=event_uid)])
    attendance = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == event_uid)
    )
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == attendance.id)
    )
    outbox.status = "FIRMWARE_RECEIPT_VERIFYING"
    outbox.attempt_count = 1
    attendance.ords_status = "FIRMWARE_RECEIPT_VERIFYING"
    apply_firmware_receipt_audit_failure(
        db,
        claimed_id=outbox.id,
        status=None,
        transport_error="ConnectTimeout",
        response_parsed=False,
    )
    assert outbox.status == "FIRMWARE_RECEIPT_UNVERIFIED"
    assert outbox.last_error == "FIRMWARE_CHECK_TRANSPORT_CONNECTTIMEOUT"
    assert outbox.next_attempt_at is not None
    assert attendance.ords_status == "FIRMWARE_RECEIPT_UNVERIFIED"

    apply_ords_delivery_result(
        db,
        claimed_id=outbox.id,
        status=201,
        body={"success": True},
        transport_error=None,
        response_parsed=True,
    )
    direct_confirmed_at = attendance.oracle_confirmed_at
    record_oracle_receipts(
        db,
        connector=connector,
        batch=OracleReceiptBatchRequest(
            confirmation_path="FIRMWARE_LIVE",
            oracle_observed_at=utc_now(),
            event_uids=[event_uid],
        ),
    )
    assert outbox.status == "ACKED"
    assert attendance.ords_status == "ACKED"
    assert attendance.oracle_confirmation_path == "ADD_DELIVERY"
    assert attendance.oracle_confirmed_at == direct_confirmed_at


def test_confirmed_events_are_periodically_reverified_and_requeued_if_missing(
    db: Session,
):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    event_uid = "e" * 64
    ingest_attendance(db, connector=connector, events=[event(event_uid=event_uid)])
    attendance = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == event_uid)
    )
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == attendance.id)
    )
    old_confirmation = utc_now() - timedelta(days=2)
    attendance.ords_status = "ACKED"
    attendance.oracle_confirmed_at = old_confirmation
    attendance.oracle_confirmation_path = "ADD_DELIVERY"
    outbox.status = "ACKED"
    outbox.acknowledged_at = old_confirmation
    outbox.last_attempt_at = old_confirmation
    db.commit()

    previous_bind = SessionLocal.kw.get("bind")
    previous_interval = settings.ords_membership_reverify_seconds
    SessionLocal.configure(bind=db.get_bind())
    settings.ords_membership_reverify_seconds = 60
    try:
        claims = claim_confirmed_membership_audit_batch(limit=1)
        assert claims == [(outbox.id, event_uid, connector.id)]
        with SessionLocal() as verification:
            claimed_outbox = verification.get(OrdsOutbox, outbox.id)
            claimed_event = verification.get(AttendanceEvent, attendance.id)
            assert claimed_outbox.status == "MEMBERSHIP_REVERIFYING"
            assert claimed_event.ords_status == "MEMBERSHIP_REVERIFYING"
            assert ensure_utc(claimed_event.oracle_confirmed_at) == ensure_utc(
                old_confirmation
            )
    finally:
        settings.ords_membership_reverify_seconds = previous_interval
        SessionLocal.configure(bind=previous_bind)

    db.expire_all()
    apply_confirmed_membership_missing(db, claimed_id=outbox.id)
    missing_outbox = db.get(OrdsOutbox, outbox.id)
    missing_event = db.get(AttendanceEvent, attendance.id)
    assert missing_outbox.status == "PENDING"
    assert missing_outbox.last_error == "CONFIRMED_EVENT_MISSING_FROM_ORACLE"
    assert missing_event.ords_status == "PENDING"
    assert missing_event.oracle_confirmed_at is None
    assert missing_event.oracle_confirmation_path is None


def test_periodic_membership_transport_failure_preserves_last_known_proof(
    db: Session,
):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    event_uid = "f" * 64
    ingest_attendance(db, connector=connector, events=[event(event_uid=event_uid)])
    attendance = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == event_uid)
    )
    outbox = db.scalar(
        select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == attendance.id)
    )
    confirmed_at = utc_now() - timedelta(days=1)
    attendance.ords_status = "MEMBERSHIP_REVERIFYING"
    attendance.oracle_confirmed_at = confirmed_at
    attendance.oracle_confirmation_path = "ADD_DELIVERY"
    outbox.status = "MEMBERSHIP_REVERIFYING"
    outbox.attempt_count = 2

    apply_confirmed_membership_audit_failure(
        db,
        claimed_id=outbox.id,
        status=None,
        transport_error="ConnectTimeout",
        response_parsed=False,
    )

    assert outbox.status == "MEMBERSHIP_REVERIFY_RETRY"
    assert outbox.last_error == "REVERIFY_TRANSPORT_CONNECTTIMEOUT"
    assert outbox.next_attempt_at is not None
    assert attendance.ords_status == "MEMBERSHIP_REVERIFY_RETRY"
    assert ensure_utc(attendance.oracle_confirmed_at) == ensure_utc(confirmed_at)
    assert attendance.oracle_confirmation_path == "ADD_DELIVERY"
    metrics = ords_delivery_metrics(db)
    assert metrics["backlog"] == 1
    assert metrics["membership_reverify"] == 1
    assert metrics["acknowledged"] == 0


def test_oracle_receipt_batch_uses_one_flush_for_one_hundred_events(db: Session):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    event_uids = [f"{index:064x}" for index in range(1, 101)]
    accepted, duplicates = ingest_attendance(
        db,
        connector=connector,
        events=[event(event_uid=event_uid) for event_uid in event_uids],
    )
    assert len(accepted) == 100
    assert duplicates == []
    db.flush()

    flush_count = 0

    def count_flush(*_args):
        nonlocal flush_count
        flush_count += 1

    sqlalchemy_event.listen(db, "before_flush", count_flush)
    try:
        result = record_oracle_receipts(
            db,
            connector=connector,
            batch=OracleReceiptBatchRequest(
                confirmation_path="FIRMWARE_RECONCILE",
                oracle_observed_at=utc_now(),
                event_uids=event_uids,
            ),
        )
    finally:
        sqlalchemy_event.remove(db, "before_flush", count_flush)

    assert result == (100, 0, 0)
    assert flush_count == 1
    assert db.scalar(
        select(func.count()).select_from(OracleReceipt)
    ) == 100
    assert db.scalar(
        select(func.count())
        .select_from(AttendanceEvent)
        .where(AttendanceEvent.ords_status == "FIRMWARE_RECEIPT_UNVERIFIED")
    ) == 100


def test_oracle_receipt_batch_cannot_poison_another_connectors_event(db: Session):
    owner = connector_fixture(db)
    snapshot_user(db, owner)
    event_uid = "9" * 64
    ingest_attendance(db, connector=owner, events=[event(event_uid=event_uid)])
    reporter = connector_fixture(
        db,
        hardware_id="e0:72:a1:d6:f3:29",
        expected_serial="PESHAWAR-OTHER-TERMINAL",
    )
    db.flush()

    result = record_oracle_receipts(
        db,
        connector=reporter,
        batch=OracleReceiptBatchRequest(
            confirmation_path="FIRMWARE_RECONCILE",
            oracle_observed_at=utc_now(),
            event_uids=[event_uid],
        ),
    )

    assert result == (0, 0, 1)
    assert db.scalar(
        select(OracleReceipt).where(OracleReceipt.event_uid == event_uid)
    ) is None
    attendance = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == event_uid)
    )
    assert attendance.ords_status == "PENDING"
    assert db.scalar(
        select(DeviceAlert).where(
            DeviceAlert.connector_id == reporter.id,
            DeviceAlert.code == "ORACLE_RECEIPT_CONNECTOR_MISMATCH",
            DeviceAlert.state == "OPEN",
        )
    )


def test_rejected_oracle_receipt_never_acknowledges_source_retirement(db: Session, monkeypatch):
    owner = connector_fixture(db)
    snapshot_user(db, owner)
    uid = "9" * 64
    ingest_attendance(db, connector=owner, events=[event(event_uid=uid)])
    reporter = connector_fixture(db, hardware_id="e0:72:a1:d6:f3:29", expected_serial="OTHER")
    db.flush()
    committed = False

    @contextmanager
    def tracked_scope():
        nonlocal committed
        yield db
        db.commit()
        committed = True

    class Socket:
        messages = []

        async def send_json(self, message):
            assert committed
            self.messages.append(message)

    monkeypatch.setattr(add_web, "session_scope", tracked_scope)
    socket = Socket()
    asyncio.run(add_web.handle_envelope(reporter.id, Envelope(
        message_id="rejected-receipt", connector_id=reporter.connector_id, boot_id="receipt-test",
        seq=1, sent_at=utc_now(), type="oracle_receipt_batch", payload={
            "confirmation_path": "FIRMWARE_LIVE", "oracle_observed_at": utc_now().isoformat(),
            "event_uids": [uid],
        },
    ), socket))
    assert socket.messages[0]["type"] == "error"
    assert socket.messages[0]["code"] == "ORACLE_RECEIPT_REJECTED"
    assert not any(message["type"] == "ack" for message in socket.messages)


def test_ords_membership_response_is_fail_closed():
    requested = {"a" * 64, "b" * 64}
    assert ords_membership_missing(
        200,
        {
            "success": True,
            "received_count": 2,
            "existing_count": 1,
            "missing_count": 1,
            "missing_event_uids": ["b" * 64],
        },
        requested,
    ) == {"b" * 64}
    assert (
        ords_membership_missing(
            200,
            {
                "success": True,
                "received_count": 2,
                "missing_count": 1,
                "missing_event_uids": ["c" * 64],
            },
            requested,
        )
        is None
    )
    assert (
        ords_membership_missing(
            200,
            {
                "success": True,
                "received_count": 2,
                "existing_count": 2,
                "missing_count": 1,
                "missing_event_uids": ["b" * 64],
            },
            requested,
        )
        is None
    )
    assert ords_membership_missing(503, {"success": False}, requested) is None


def test_ords_delivery_quarantines_poison_rows_and_redacts_failures(db: Session):
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    pending_alert = upsert_alert(
        db,
        connector,
        code="SAME_TRANSACTION_DEDUP_TEST",
        severity="WARNING",
        message="First observation",
    )
    repeated_alert = upsert_alert(
        db,
        connector,
        code="SAME_TRANSACTION_DEDUP_TEST",
        severity="WARNING",
        message="Second observation",
    )
    assert repeated_alert is pending_alert
    first = event(event_uid="1" * 64)
    second = event(event_uid="2" * 64)
    third = event(event_uid="3" * 64)
    fourth = event(event_uid="4" * 64)
    ingest_attendance(db, connector=connector, events=[first, second, third, fourth])
    db.flush()
    outboxes = db.scalars(select(OrdsOutbox).order_by(OrdsOutbox.id.asc())).all()
    assert len(outboxes) == 4
    for outbox in outboxes:
        outbox.status = "IN_FLIGHT"
        outbox.attempt_count = 1

    apply_ords_delivery_result(
        db,
        claimed_id=outboxes[0].id,
        status=400,
        body={"success": False, "message": f"Rejected {CNIC}"},
        transport_error=None,
        response_parsed=True,
    )
    assert outboxes[0].status == "QUARANTINED_ORDS_REJECTED"
    assert outboxes[0].last_error == "HTTP_400"
    assert CNIC not in outboxes[0].last_error
    assert db.scalar(
        select(DeviceAlert).where(DeviceAlert.code == "ORDS_EVENT_REJECTED")
    )

    apply_ords_delivery_result(
        db,
        claimed_id=outboxes[1].id,
        status=503,
        body={"success": False, "message": f"Retry {CNIC}"},
        transport_error=None,
        response_parsed=True,
    )
    assert outboxes[1].status == "FAILED_RETRYABLE"
    assert outboxes[1].last_error == "HTTP_503"
    assert CNIC not in outboxes[1].last_error
    apply_ords_delivery_result(
        db,
        claimed_id=outboxes[3].id,
        status=503,
        body={"success": False, "message": f"Retry another {CNIC}"},
        transport_error=None,
        response_parsed=True,
    )
    retry_alerts = db.scalars(
        select(DeviceAlert).where(DeviceAlert.code == "ORDS_DELIVERY_FAILED")
    ).all()
    assert len(retry_alerts) == 1

    blocked_event = db.get(AttendanceEvent, outboxes[2].attendance_event_id)
    assert blocked_event
    blocked_event.ords_status = "BLOCKED_IDENTITY"
    db.delete(outboxes[2])
    db.flush()

    metrics = ords_delivery_metrics(db)
    assert metrics["backlog"] == 3
    assert metrics["retrying"] == 2
    assert metrics["blocked_identity"] == 1
    assert metrics["quarantined"] == 1
    assert ords_failure_is_permanent(400)
    assert ords_failure_is_permanent(422)
    assert not ords_failure_is_permanent(401)
    assert ords_failure_category(
        None, transport_error="Read Timeout: secret", response_parsed=False
    ) == "TRANSPORT_ERROR"


def test_raw_machine_name_is_encrypted_at_rest(db: Session):
    connector = connector_fixture(db)
    user = snapshot_user(db, connector, name=f"Ayesha-{CNIC}")
    assert user.machine_name_encrypted
    assert CNIC not in user.machine_name_encrypted
    assert decrypt_text(user.machine_name_encrypted) == f"Ayesha-{CNIC}"


def test_live_punch_uses_synced_cnic_when_terminal_uid_differs(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, uid="7", user_id="03199", name=f"JawadHus-{CNIC}")
    connector.zkt_device.confirmed_serial = connector.zkt_device.serial
    incoming = event(event_uid="a" * 64, user_id="03199", uid="99", raw_name=f"JawadHus-{CNIC}")
    ingest_attendance(db, connector=connector, events=[incoming])
    db.flush()
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == incoming.event_uid))
    assert row.device_user_id == user.id
    assert decrypt_cnic(row.cnic_encrypted) == CNIC
    assert row.ords_status == "PENDING"
    assert not row.manual_release_required


def test_unknown_live_punch_is_released_after_fresh_matching_sync(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, uid="7", user_id="03199", name=f"JawadHus-{CNIC}")
    zkt = connector.zkt_device
    zkt.confirmed_serial = zkt.serial
    incoming = event(event_uid="c" * 64, user_id="03199", uid=None, raw_name=None)
    ingest_attendance(db, connector=connector, events=[incoming])
    db.flush()
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == incoming.event_uid))
    assert row.ords_status == "BLOCKED_IDENTITY"
    assert row.manual_release_required
    assert db.scalar(select(DeviceCommand).where(
        DeviceCommand.connector_id == connector.id,
        DeviceCommand.command_type == "REFRESH_USERS",
        DeviceCommand.actor == "system:attendance-identity",
    )) is not None

    replace_user_snapshot(
        db, connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="jawad-fresh-after-punch", observed_at=utc_now(),
            users=[UserSnapshotRow(uid=user.uid, user_id=user.user_id, name=f"JawadHus-{CNIC}")],
        ),
    )
    db.flush()
    assert row.ords_status == "PENDING"
    assert row.device_user_id == user.id
    assert decrypt_cnic(row.cnic_encrypted) == CNIC
    assert not row.manual_release_required


def test_synced_cnic_releases_held_punch_without_manual_approval(db: Session):
    from zk_add.service import release_synced_cnic_attendance
    from zk_add.attendance_safe_repair import delivery_proof_valid

    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, uid="7", user_id="03199", name=f"JawadHus-{CNIC}")
    zkt = connector.zkt_device
    zkt.confirmed_serial = zkt.serial
    incoming = event(event_uid="b" * 64, user_id="03199", uid="99", raw_name=None)
    ingest_attendance(db, connector=connector, events=[incoming])
    db.flush()
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == incoming.event_uid))
    row.ords_status = "BLOCKED_IDENTITY"
    row.identity_resolution_status = "BLOCKED_IDENTITY"
    row.cnic_encrypted = row.cnic_lookup_hash = row.cnic_last4 = None
    row.device_user_id = None
    row.manual_release_required = True
    row.captured_cnic_lookup_hash = cnic_lookup(CNIC)
    db.flush()

    assert release_synced_cnic_attendance(db, zkt=zkt, user=user) == 1
    db.flush()
    assert row.ords_status == "PENDING"
    assert row.identity_resolution_status == "RESOLVED_SYNCED_CNIC"
    assert not row.manual_release_required
    assert decrypt_cnic(row.cnic_encrypted) == CNIC
    outbox = db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == row.id))
    assert outbox.status == "PENDING"
    assert delivery_proof_valid(db, row, connector)
    user.cnic_lookup_hash = cnic_lookup("6110112345671")
    assert not delivery_proof_valid(db, row, connector)
    assert release_synced_cnic_attendance(db, zkt=zkt, user=user) == 0


def test_synced_cnic_repair_keeps_bad_clock_and_conflicting_cnic_held(db: Session):
    from zk_add.service import release_synced_cnic_attendance

    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, uid="7", user_id="03199", name=f"JawadHus-{CNIC}")
    zkt = connector.zkt_device
    zkt.confirmed_serial = zkt.serial
    for index, captured_hash, clock in (
        (1, cnic_lookup(CNIC), "INVALID"),
        (2, cnic_lookup("6110112345671"), "OK"),
        (3, None, "OK"),
    ):
        row = AttendanceEvent(
            event_uid=f"{index:064x}", connector_id=connector.id,
            zkt_device_id=zkt.id, user_id="03199", uid="99",
            device_serial=zkt.serial, device_event_time=utc_now() - timedelta(minutes=10),
            captured_at=utc_now() - timedelta(minutes=9), source="FULL_HISTORY",
            clock_quality=clock, captured_cnic_lookup_hash=captured_hash,
            ords_status="BLOCKED_IDENTITY", manual_release_required=True,
            identity_resolution_status="BLOCKED_IDENTITY", raw_event={},
        )
        db.add(row)
    db.flush()
    assert release_synced_cnic_attendance(db, zkt=zkt, user=user) == 0
    assert all(row.ords_status == "BLOCKED_IDENTITY" for row in db.scalars(select(AttendanceEvent)).all())


def test_stable_snapshot_clears_removed_cnic_and_repairs_only_verified_pending_rows(
    db: Session,
):
    connector = connector_fixture(db)
    user = snapshot_user(db, connector, name=f"Asadisb-{CNIC}")
    punch = event(event_uid="d" * 64, user_id=user.user_id)
    ingest_attendance(db, connector=connector, events=[punch])
    db.flush()
    attendance = db.scalar(
        select(AttendanceEvent).where(AttendanceEvent.event_uid == punch.event_uid)
    )
    assert attendance and decrypt_cnic(attendance.cnic_encrypted) == CNIC

    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="asad-cnic-removed",
            observed_at=utc_now(),
            users=[UserSnapshotRow(uid=user.uid, user_id=user.user_id, name="Asadisb")],
        ),
    )
    db.flush()
    assert user.cnic_encrypted is None
    assert attendance.cnic_encrypted is None
    assert attendance.ords_status == "BLOCKED_IDENTITY"
    assert attendance.identity_resolution_status == "BLOCKED_MALFORMED_IDENTITY"

    replacement = "6110112009989"
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="asad-cnic-restored",
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(
                    uid=user.uid,
                    user_id=user.user_id,
                    name=f"Asadisb-{replacement}",
                )
            ],
        ),
    )
    db.flush()
    assert attendance.cnic_encrypted is None
    assert attendance.ords_status == "BLOCKED_IDENTITY"
    assert attendance.manual_release_required



def test_snapshot_revision_detects_same_count_valid_to_valid_identity_change(db: Session):
    connector = connector_fixture(db)
    user = snapshot_user(db, connector, name=f"Drbilalmeh-{CNIC}")
    first_revision = connector.zkt_device.identity_snapshot_revision
    replacement = "1560703548395"
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="same-count-valid-change",
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(
                    uid=user.uid,
                    user_id=user.user_id,
                    name=f"Drbilalmeh-{replacement}",
                )
            ],
        ),
    )
    assert connector.zkt_device.user_count == 1
    assert connector.zkt_device.identity_snapshot_revision == first_revision + 1
    assert connector.zkt_device.identity_snapshot_stable is True
    assert decrypt_cnic(user.cnic_encrypted) == replacement


def test_identical_terminal_reread_does_not_invalidate_selected_user_version(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    identity_fingerprint = "a" * 64
    state_fingerprint = "b" * 64
    user = snapshot_user(
        db,
        connector,
        name=f"Stable User-{CNIC}",
        terminal_identity_fingerprint=identity_fingerprint,
        terminal_state_fingerprint=state_fingerprint,
    )
    selected_version = user.row_version

    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="harmless-reread",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(
                    uid=user.uid,
                    user_id=user.user_id,
                    name=f"Stable User-{CNIC}",
                    privilege=0,
                    terminal_identity_fingerprint=identity_fingerprint,
                    terminal_state_fingerprint=state_fingerprint,
                )
            ],
        ),
    )
    assert user.row_version == selected_version

    job = create_user_deletion_job(
        db,
        connector=connector,
        targets=[(user.user_key, selected_version)],
        reason="Remove a confirmed obsolete terminal account",
        typed_confirmation="DELETE 1 USERS FROM 1",
        idempotency_key="stable-selection-after-reread",
        actor="StateHealthAdmin",
    )
    assert job.status == "QUEUED"


def test_real_terminal_user_change_invalidates_selected_version(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, name=f"Original User-{CNIC}")
    selected_version = user.row_version

    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="actual-terminal-change",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(
                    uid=user.uid,
                    user_id=user.user_id,
                    name=f"Renamed User-{CNIC}",
                )
            ],
        ),
    )
    assert user.row_version == selected_version + 1
    with pytest.raises(ValueError, match="changed since it was selected"):
        create_user_deletion_job(
            db,
            connector=connector,
            targets=[(user.user_key, selected_version)],
            reason="Remove a confirmed obsolete terminal account",
            typed_confirmation="DELETE 1 USERS FROM 1",
            idempotency_key="stale-selection-after-change",
            actor="StateHealthAdmin",
        )


def test_exact_user_selection_validation_returns_current_rows_and_fails_closed(
    db: Session,
):
    connector = connector_fixture(db)
    make_writable(connector)
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id="selection-validation",
            complete=True,
            observed_at=utc_now(),
            users=[
                UserSnapshotRow(uid="7", user_id="1007", name=f"Ayesha-{CNIC}"),
                UserSnapshotRow(
                    uid="8",
                    user_id="1008",
                    name=f"Permanent Admin-{CNIC}",
                    privilege=14,
                ),
            ],
        ),
    )
    db.flush()
    users = {
        row.user_id: row
        for row in db.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == connector.zkt_device.id,
                DeviceUser.lifecycle_state == "ACTIVE",
            )
        ).all()
    }
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    path = f"/api/v2/devices/{connector.connector_id}/users/validate-selection"
    body = {
        "user_keys": [
            users["1008"].user_key,
            "missing-user",
            users["1007"].user_key,
        ]
    }

    assert client.post(path, json=body).status_code == 403
    validated = client.post(
        path,
        json=body,
        headers={"X-CSRF-Token": admin.csrf_token},
    )
    assert validated.status_code == 200
    assert [row["user_key"] for row in validated.json()["rows"]] == [
        users["1008"].user_key,
        users["1007"].user_key,
    ]
    assert validated.json()["rows"][0]["privilege"] == 14
    assert validated.json()["missing_user_keys"] == ["missing-user"]

    duplicate = client.post(
        path,
        json={"user_keys": [users["1007"].user_key, users["1007"].user_key]},
        headers={"X-CSRF-Token": admin.csrf_token},
    )
    assert duplicate.status_code == 422


def test_no_registration_routes_remain():
    paths = {route.path for route in app.routes}
    assert "/api/v1/connectors" not in paths
    assert "/device/v1/activate" not in paths
    assert "/device/v2/onboard" in paths
    assert "/api/v2/devices/{connector_id}/users" in paths


def test_command_cancellation_is_local_before_dispatch_and_a_handshake_after(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    queued = create_command(
        db,
        connector=connector,
        command_type="REFRESH_USERS",
        payload={},
        expected_state={},
        desired_state={},
        idempotency_key="cancel-local-0001",
        actor="StateHealthAdmin",
    )
    dispatched = create_command(
        db,
        connector=connector,
        command_type="REFRESH_USERS",
        payload={},
        expected_state={},
        desired_state={},
        idempotency_key="cancel-handshake-0001",
        actor="StateHealthAdmin",
    )
    dispatched.status = "DISPATCHED"
    dispatched.attempt_count = 1
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    headers = {"X-CSRF-Token": admin.csrf_token}

    local_response = client.post(
        f"/api/v2/commands/{queued.command_id}/cancel", json={}, headers=headers
    )
    assert local_response.status_code == 200
    assert local_response.json()["status"] == "CANCELLED"

    handshake_response = client.post(
        f"/api/v2/commands/{dispatched.command_id}/cancel", json={}, headers=headers
    )
    assert handshake_response.status_code == 200
    assert handshake_response.json()["status"] == "CANCEL_REQUESTED"
    cancel_envelope = serialize_command(dispatched)
    assert cancel_envelope["type"] == "command_cancel"
    assert cancel_envelope["command_id"] == dispatched.command_id


def test_invalid_attendance_cnic_filter_is_rejected(db: Session):
    raw_session, _admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.get("/api/v1/attendance?cnic=not-a-cnic")
    assert response.status_code == 422
    assert "13 digits" in response.json()["detail"]


def test_attendance_filters_combine_multiple_ords_states_and_cnic_presence(db: Session):
    connector = connector_fixture(db)
    matching = _make_recovery_event(
        db, connector, event_number=7001, ords_status="BLOCKED_IDENTITY",
    )
    _make_recovery_event(
        db, connector, event_number=7002, ords_status="FAILED_RETRYABLE",
    )
    _make_recovery_event(
        db, connector, event_number=7003, ords_status="BLOCKED_IDENTITY",
        cnic_lookup_hash=None,
    )
    _make_recovery_event(db, connector, event_number=7004, ords_status="ACKED")
    raw_session, _admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest"
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    selected = client.get(
        "/api/v1/attendance",
        params=[
            ("device_id", connector.connector_id),
            ("ords_status", "BLOCKED_IDENTITY"),
            ("ords_status", "FAILED_RETRYABLE"),
            ("cnic_present", "true"),
            ("limit", "1"),
        ],
    )
    assert selected.status_code == 200
    assert selected.json()["rows"][0]["id"] != matching.id
    assert selected.json()["next_cursor"] is not None
    older = client.get(
        "/api/v1/attendance",
        params=[
            ("device_id", connector.connector_id),
            ("ords_status", "BLOCKED_IDENTITY"),
            ("ords_status", "FAILED_RETRYABLE"),
            ("cnic_present", "true"),
            ("limit", "1"),
            ("cursor", str(selected.json()["next_cursor"])),
        ],
    )
    assert [row["id"] for row in older.json()["rows"]] == [matching.id]
    assert older.json()["next_cursor"] is None
    assert {"BLOCKED_IDENTITY", "FAILED_RETRYABLE", "ACKED"}.issubset(
        set(selected.json()["status_options"])
    )
    missing = client.get(
        "/api/v1/attendance",
        params={"cnic_present": "false", "ords_status": "BLOCKED_IDENTITY"},
    )
    assert [row["user_id"] for row in missing.json()["rows"]] == ["user-7003"]


def test_global_alert_queue_is_priority_ordered_and_cursor_safe(db: Session):
    connector = connector_fixture(db)
    now = utc_now()
    db.add_all([
        DeviceAlert(connector_id=connector.id, code="HIGH_ALERT", severity="HIGH", state="OPEN", message="High", details={}, first_seen_at=now, last_seen_at=now),
        DeviceAlert(connector_id=connector.id, code="CRITICAL_ALERT", severity="CRITICAL", state="OPEN", message="Critical", details={}, first_seen_at=now, last_seen_at=now),
        DeviceAlert(connector_id=connector.id, code="WARNING_ALERT", severity="WARNING", state="RESOLVED", message="Warning", details={}, first_seen_at=now, last_seen_at=now, resolved_at=now),
    ])
    raw_session, _admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest"
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    first = client.get("/api/v1/alerts?limit=1")
    assert first.status_code == 200
    assert first.json()["rows"][0]["code"] == "CRITICAL_ALERT"
    assert first.json()["rows"][0]["device"]["connector_id"] == connector.connector_id
    assert first.json()["totals"] == {"all": 3, "open": 2, "acknowledged": 0, "resolved": 1}
    second = client.get("/api/v1/alerts", params={"limit": 1, "cursor": first.json()["next_cursor"]})
    assert second.status_code == 200, second.text
    assert second.json()["rows"][0]["code"] == "HIGH_ALERT"
    assert client.get("/api/v1/alerts?cursor=not-a-cursor").status_code == 422


def test_spare_device_assignment_is_audited_and_excluded_from_fleet_health(db: Session):
    connector = connector_fixture(db)
    connector.lifecycle_state = "OFFLINE"
    now = utc_now()
    db.add(
        DeviceAlert(
            connector_id=connector.id,
            code="DEVICE_OFFLINE",
            severity="WARNING",
            state="OPEN",
            message="Device is offline.",
            details={},
            first_seen_at=now,
            last_seen_at=now,
        )
    )
    raw_session, admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest"
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    headers = {"X-CSRF-Token": admin.csrf_token}

    before = client.get("/api/v1/overview")
    assert before.status_code == 200
    assert before.json()["total"] == 1
    assert before.json()["offline"] == 1
    assert before.json()["open_alerts"] == 1
    assert before.json()["spares"] == 0

    marked = client.patch(
        f"/api/v1/devices/{connector.connector_id}/spare",
        json={"spare": True},
        headers=headers,
    )
    assert marked.status_code == 200
    assert marked.json()["is_spare"] is True

    devices = client.get("/api/v1/devices").json()["rows"]
    assert devices[0]["is_spare"] is True
    overview = client.get("/api/v1/overview").json()
    assert overview["total"] == 0
    assert overview["open_alerts"] == 0
    assert overview["spares"] == 1
    alerts = client.get("/api/v1/alerts").json()
    assert alerts["rows"] == []
    assert alerts["totals"] == {"all": 0, "open": 0, "acknowledged": 0, "resolved": 0}

    marked_audit = db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "DEVICE_MARKED_SPARE",
            AuditEvent.target_id == connector.connector_id,
        )
    )
    assert marked_audit is not None
    assert marked_audit.before == {"is_spare": False}
    assert marked_audit.after == {"is_spare": True}

    restored = client.patch(
        f"/api/v1/devices/{connector.connector_id}/spare",
        json={"spare": False},
        headers=headers,
    )
    assert restored.status_code == 200
    assert restored.json()["is_spare"] is False
    assert client.get("/api/v1/overview").json()["open_alerts"] == 1
    assert client.get("/api/v1/alerts").json()["totals"]["open"] == 1
    assert db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "DEVICE_RETURNED_TO_FLEET",
            AuditEvent.target_id == connector.connector_id,
        )
    ) is not None


def test_source_exception_endpoints_require_step_up_audit_and_never_cache_raw(
    db: Session,
):
    connector = connector_fixture(db)
    raw = b"\xff\xff\xff\xff\x00\x00\x00\x00"
    exception = TerminalRecordManifest(
        job_id=None,
        chunk_id=None,
        connector_id=connector.id,
        zkt_device_id=connector.zkt_device.id,
        terminal_serial=SERIAL,
        generation=1,
        ordinal=5043,
        source_kind="TAIL",
        canonical_source=True,
        record_size=8,
        raw_record_digest=hashlib.sha256(raw).hexdigest(),
        terminal_record_key=hashlib.sha256(b"exception-5043").hexdigest(),
        occurrence_index=1,
        attendance_event_id=None,
        disposition="INVALID_TIME",
        protected_raw_record=encrypt_text(base64.b64encode(raw).decode()),
        error_code="ZKT_TIMESTAMP_OUT_OF_RANGE",
        raw_timestamp=0xFFFFFFFF,
        observed_uid="7",
        observed_user_id="1007",
    )
    db.add(exception)
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    headers = {"X-CSRF-Token": admin.csrf_token}

    listing = client.get("/api/v1/source-exceptions")
    assert listing.status_code == 200
    listed = listing.json()["rows"][0]
    assert listed["id"] == exception.id
    assert listed["evidence_available"] is True
    assert "protected_raw_record" not in listed
    assert "raw_record_b64" not in listed

    denied = client.post(
        f"/api/v1/source-exceptions/{exception.id}/review",
        json={
            "reason": "Audit the immutable poison record evidence.",
            "password": "wrong-password",
            "idempotency_key": "source-review-api-0001",
        },
        headers=headers,
    )
    assert denied.status_code == 403

    reviewed = client.post(
        f"/api/v1/source-exceptions/{exception.id}/review",
        json={
            "reason": "Audit the immutable poison record evidence.",
            "password": "correct-password",
            "idempotency_key": "source-review-api-0001",
        },
        headers=headers,
    )
    assert reviewed.status_code == 200
    assert reviewed.json()["review_state"] == "REVIEWED"

    revealed = client.post(
        f"/api/v1/source-exceptions/{exception.id}/reveal",
        json={
            "reason": "Inspect the original raw terminal timestamp bytes.",
            "password": "correct-password",
            "idempotency_key": "source-reveal-api-0001",
        },
        headers=headers,
    )
    assert revealed.status_code == 200
    assert revealed.headers["cache-control"] == "no-store, max-age=0"
    assert revealed.headers["pragma"] == "no-cache"
    assert base64.b64decode(revealed.json()["raw_record_b64"]) == raw
    repeated_reveal = client.post(
        f"/api/v1/source-exceptions/{exception.id}/reveal",
        json={
            "reason": "Inspect the original raw terminal timestamp bytes.",
            "password": "correct-password",
            "idempotency_key": "source-reveal-api-0001",
        },
        headers=headers,
    )
    assert repeated_reveal.status_code == 200
    actions = db.scalars(
        select(AuditEvent.action).where(AuditEvent.target_id == str(exception.id))
    ).all()
    assert len(actions) == 2
    actions = set(actions)
    assert actions == {
        "TERMINAL_SOURCE_EXCEPTION_REVIEWED",
        "TERMINAL_SOURCE_EXCEPTION_REVEALED",
    }


def test_firmware_control_reason_is_rejected_before_database_overflow(db: Session):
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.post(
        "/api/v1/firmware/campaigns/not-reached/cancel",
        json={"reason": "x" * 201, "password": "correct-password"},
        headers={"X-CSRF-Token": admin.csrf_token},
    )

    assert response.status_code == 422
    assert response.json()["detail"][0]["type"] == "string_too_long"


def test_device_detail_exposes_admin_command_status_not_device_wire_envelope(
    db: Session,
):
    connector = connector_fixture(db)
    command = create_command(
        db,
        connector=connector,
        command_type="RESTART_ZKT",
        payload={"reason": "Regression test", "mode": "protocol"},
        expected_state={"serial": SERIAL},
        desired_state={"restart": True},
        idempotency_key="restart-device-detail-contract",
        actor="StateHealthAdmin",
        expires_in_seconds=120,
    )
    raw_session, _admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.get(f"/api/v1/devices/{connector.connector_id}")

    assert response.status_code == 200
    active = response.json()["active_command"]
    assert active["command_id"] == command.command_id
    assert active["type"] == "RESTART_ZKT"
    assert active["status"] == command.status
    assert active["status"]
    assert "payload" not in active
    assert "expected_state" not in active
    assert "desired_state" not in active


def test_admin_can_confirm_initial_terminal_serial_without_provisioning_session(
    db: Session,
):
    connector = connector_fixture(db, expected_serial=None)
    zkt = connector.zkt_device
    assert zkt is not None
    zkt.serial = SERIAL
    zkt.online = True
    zkt.connection_state = "ONLINE"
    zkt.writes_disabled_reason = "TERMINAL_SERIAL_CONFIRMATION_REQUIRED"
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    headers = {"X-CSRF-Token": admin.csrf_token}
    body = {
        "observed_serial": SERIAL,
        "password": "correct-password",
        "idempotency_key": "direct-terminal-confirmation-0001",
    }

    wrong_password = client.post(
        f"/api/v1/devices/{connector.connector_id}/terminal-binding/confirm",
        json={**body, "password": "wrong-password"},
        headers=headers,
    )
    assert wrong_password.status_code == 403
    assert zkt.terminal_binding_state == "SERIAL_CONFIRMATION_REQUIRED"

    confirmed = client.post(
        f"/api/v1/devices/{connector.connector_id}/terminal-binding/confirm",
        json=body,
        headers=headers,
    )

    assert confirmed.status_code == 202, confirmed.text
    payload = confirmed.json()
    assert payload["command"]["type"] == "PIN_TERMINAL_SERIAL"
    assert payload["command"]["status"] == "WAITING_FOR_DEVICE"
    assert payload["device"]["zkt"]["terminal_binding_state"] == "PENDING_DEVICE_ACK"
    assert payload["device"]["zkt"]["confirmed_serial"] == SERIAL
    command = db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.command_id == payload["command"]["command_id"]
        )
    )
    assert command is not None
    assert decrypt_json(command.payload_encrypted) == {"serial": SERIAL}
    assert zkt.serial_confirmed_by == "StateHealthAdmin"
    audit = db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "TERMINAL_SERIAL_CONFIRMATION_REQUESTED",
            AuditEvent.target_id == connector.connector_id,
        )
    )
    assert audit is not None
    assert audit.outcome == "WAITING_FOR_DEVICE"


@pytest.mark.parametrize(
    ("confirmed_by", "confirmed_serial", "expected_status"),
    [
        ("MIGRATED_PREEXISTING", SERIAL, 202),
        ("OTHER_CONFIRMATION", SERIAL, 409),
        ("MIGRATED_PREEXISTING", "DIFFERENT_TERMINAL", 409),
    ],
)
def test_admin_can_repin_only_matching_migrated_terminal_binding(
    db: Session, confirmed_by: str, confirmed_serial: str, expected_status: int,
):
    connector = connector_fixture(db, expected_serial=None)
    zkt = connector.zkt_device
    assert zkt is not None
    zkt.serial = SERIAL
    zkt.confirmed_serial = confirmed_serial
    zkt.terminal_binding_state = "CONFIRMED"
    zkt.serial_confirmed_by = confirmed_by
    zkt.certification_state = "CERTIFIED"
    raw_session, admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.post(
        f"/api/v1/devices/{connector.connector_id}/terminal-binding/confirm",
        json={"observed_serial": SERIAL, "password": "correct-password",
              "idempotency_key": "migrated-terminal-repin-0001"},
        headers={"X-CSRF-Token": admin.csrf_token},
    )
    assert response.status_code == expected_status, response.text
    if expected_status == 202:
        assert response.json()["command"]["type"] == "PIN_TERMINAL_SERIAL"
        assert zkt.expected_serial == SERIAL
        assert zkt.terminal_binding_state == "PENDING_DEVICE_ACK"
        assert zkt.certification_state == "READ_ONLY"
    else:
        assert zkt.expected_serial is None
        assert zkt.terminal_binding_state == "CONFIRMED"


@pytest.mark.parametrize("changed,expected_status", [
    (None, 202), ("cancelled", 202), ("active", 409), ("successful", 409),
    ("expected_serial", 409), ("confirmed_serial", 409), ("prior_serial", 409),
])
def test_expired_terminal_pin_can_retry_only_the_same_confirmed_identity(
    db: Session, changed: str | None, expected_status: int,
):
    connector = connector_fixture(db)
    zkt = connector.zkt_device
    zkt.terminal_binding_state = "PENDING_DEVICE_ACK"
    zkt.confirmed_serial = zkt.expected_serial = zkt.serial = SERIAL
    pin = create_command(
        db, connector=connector, command_type="PIN_TERMINAL_SERIAL",
        payload={"serial": SERIAL}, expected_state={"serial": SERIAL},
        desired_state={"expected_serial": "replacement" if changed == "prior_serial" else SERIAL},
        idempotency_key="old-pin", actor="StateHealthAdmin", expires_in_seconds=600,
    )
    pin.status = "WAITING_FOR_DEVICE" if changed == "active" else "SUCCEEDED" if changed == "successful" else "CANCELLED" if changed == "cancelled" else "EXPIRED"
    if changed in {"expected_serial", "confirmed_serial"}:
        setattr(zkt, changed, "replacement")
    raw_session, admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.post(
        f"/api/v1/devices/{connector.connector_id}/terminal-binding/confirm",
        json={"observed_serial": SERIAL, "password": "correct-password",
              "idempotency_key": "expired-pin-retry"},
        headers={"X-CSRF-Token": admin.csrf_token},
    )
    assert response.status_code == expected_status, response.text
    assert zkt.terminal_binding_state == "PENDING_DEVICE_ACK"
    if expected_status == 202:
        assert response.json()["command"]["command_id"] != pin.command_id
        assert response.json()["command"]["type"] == "PIN_TERMINAL_SERIAL"
        assert zkt.certification_state == "READ_ONLY"


def test_comm_key_recovery_stages_for_250_then_applies_without_secret_leakage(
    db: Session,
):
    connector = connector_fixture(db)
    operation, command = create_comm_key_change(
        db,
        connector=connector,
        new_key="1979",
        mode="ESP_ONLY",
        expected_revision=0,
        expected_terminal_serial=SERIAL,
        reason="Recover the remotely deployed Quetta connector",
        typed_confirmation=f"CHANGE {connector.connector_id} {SERIAL}",
        idempotency_key="comm-key-recovery-quetta-0001",
        actor="StateHealthAdmin",
    )
    db.flush()

    assert command is None
    assert operation.status == "PENDING_CAPABILITY"
    state = db.scalar(
        select(ConnectorCommKeyState).where(
            ConnectorCommKeyState.connector_id == connector.id
        )
    )
    assert state is not None
    assert state.pending_secret_encrypted != "1979"
    assert decrypt_managed_key(state.pending_secret_encrypted) == "1979"
    assert "1979" not in json.dumps(serialize_comm_key_state(db, connector), default=str)
    assert "1979" not in json.dumps(
        [row.after for row in db.scalars(select(AuditEvent)).all()]
    )

    connector.connected = True
    update_heartbeat(
        db,
        connector=connector,
        boot_id="zone-lite-250-boot",
        sequence=1,
        payload=HeartbeatPayload(
            firmware_version="zone-lite-2.5.0",
            comm_key_management=True,
            comm_key_revision=0,
            zkt={"serial": SERIAL, "online": False, "connection_state": "OFFLINE"},
        ),
    )
    db.flush()

    operation = db.scalar(
        select(CommKeyOperation).where(CommKeyOperation.id == operation.id)
    )
    assert operation is not None and operation.command_id is not None
    command = db.get(DeviceCommand, operation.command_id)
    assert command is not None and command.command_type == "APPLY_CONFIG"
    command_payload = decrypt_json(command.payload_encrypted)
    assert command_payload["sealed_value"]["algorithm"] == "HKDF-SHA256-AES-256-GCM"
    assert "1979" not in json.dumps(command_payload)
    assert "1979" not in json.dumps(serialize_command(command))

    apply_command_update(
        db,
        connector=connector,
        command_id=command.command_id,
        status="SUCCEEDED",
        result={
            "config_field": "zkt_comm_key",
            "applied_revision": 1,
            "verified_serial": SERIAL,
            "authentication_verified": True,
            "comm_key": "must-not-be-retained",
        },
        error_code=None,
        error_message=None,
    )
    db.commit()

    assert state.status == "APPLIED"
    assert state.applied_revision == 1
    assert state.pending_secret_encrypted is None
    assert connector.comm_key_revision == 1
    assert command.result == {
        "config_field": "zkt_comm_key",
        "applied_revision": 1,
        "verified_serial": SERIAL,
        "authentication_verified": True,
    }
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    revealed = client.post(
        f"/api/v1/devices/{connector.connector_id}/comm-key/reveal",
        json={
            "password": "correct-password",
            "reason": "Verify the Quetta recovery credential in break-glass mode",
            "typed_confirmation": f"REVEAL {connector.connector_id}",
        },
        headers={"X-CSRF-Token": admin.csrf_token},
    )
    assert revealed.status_code == 200, revealed.text
    assert revealed.json()["comm_key"] == "1979"
    assert revealed.headers["cache-control"] == "no-store, max-age=0"
    reveal_audit = db.scalar(
        select(AuditEvent)
        .where(AuditEvent.action == "COMM_KEY_REVEALED")
        .order_by(AuditEvent.id.desc())
    )
    assert reveal_audit is not None
    assert reveal_audit.after["reason"].startswith("Verify the Quetta")
    assert "1979" not in json.dumps(reveal_audit.after)

    update_heartbeat(
        db,
        connector=connector,
        boot_id="rolled-back-firmware",
        sequence=2,
        payload=HeartbeatPayload(
            firmware_version="zone-lite-2.5.0",
            comm_key_management=True,
            comm_key_revision=0,
            zkt={"serial": SERIAL, "online": False, "connection_state": "OFFLINE"},
        ),
    )
    assert state.status == "RECONCILIATION_REQUIRED"
    assert state.last_error_code == "COMM_KEY_REVISION_DRIFT"


def test_authenticated_terminal_replacement_requires_exact_old_and_new_serials(
    db: Session,
):
    connector = connector_fixture(db)
    zkt = connector.zkt_device
    assert zkt is not None
    replacement_serial = "CKPG221260408"
    connector.connected = True
    zkt.serial = replacement_serial
    zkt.connection_state = "ONLINE"
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    headers = {"X-CSRF-Token": admin.csrf_token}
    body = {
        "current_serial": SERIAL,
        "observed_serial": replacement_serial,
        "reason": "Replace the Lahore connector binding with the authenticated terminal",
        "typed_confirmation": (
            f"REPLACE {connector.connector_id} {SERIAL} {replacement_serial}"
        ),
        "password": "correct-password",
        "idempotency_key": "terminal-replacement-lahore-0001",
    }

    rejected = client.post(
        f"/api/v1/devices/{connector.connector_id}/terminal-binding/replace",
        json={**body, "typed_confirmation": "REPLACE wrong evidence"},
        headers=headers,
    )
    assert rejected.status_code == 409
    assert zkt.expected_serial == SERIAL
    assert zkt.confirmed_serial == SERIAL

    replaced = client.post(
        f"/api/v1/devices/{connector.connector_id}/terminal-binding/replace",
        json=body,
        headers=headers,
    )
    assert replaced.status_code == 202, replaced.text
    payload = replaced.json()
    assert payload["command"]["type"] == "PIN_TERMINAL_SERIAL"
    assert payload["device"]["zkt"]["expected_serial"] == replacement_serial
    assert payload["device"]["zkt"]["confirmed_serial"] is None
    assert zkt.terminal_binding_state == "PENDING_DEVICE_ACK"
    command = db.scalar(
        select(DeviceCommand).where(
            DeviceCommand.command_id == payload["command"]["command_id"]
        )
    )
    assert command is not None
    assert decrypt_json(command.payload_encrypted) == {"serial": replacement_serial}
    audit = db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "TERMINAL_BINDING_REPLACEMENT_REQUESTED",
            AuditEvent.target_id == connector.connector_id,
        )
    )
    assert audit is not None
    assert audit.before == {"terminal_serial": SERIAL}
    assert audit.after["terminal_serial"] == replacement_serial

    apply_command_update(
        db,
        connector=connector,
        command_id=command.command_id,
        status="SUCCEEDED",
        result={"expected_serial": replacement_serial, "persisted": True},
        error_code=None,
        error_message=None,
    )
    assert zkt.expected_serial == replacement_serial
    assert zkt.confirmed_serial == replacement_serial
    assert zkt.terminal_binding_state == "CONFIRMED"


def test_comm_key_diagnostic_evidence_is_allowlisted_without_secret_or_address():
    sanitized = sanitize_comm_key_result(
        {
            "diagnostic_only": True,
            "configuration_committed": False,
            "probe_started": True,
            "probe_stage": "AUTH_REJECTED",
            "hosts_attempted": "254",
            "tcp_reachable": 1,
            "local_scan_prefix": 24,
            "connect_response_received": True,
            "connect_response_code": "2005",
            "auth_challenge_received": True,
            "auth_response_received": True,
            "auth_response_code": "2001",
            "serial_read": False,
            "serial_match": False,
            "comm_key": "must-never-survive",
            "ip_address": "192.0.2.10",
        }
    )

    assert sanitized == {
        "diagnostic_only": True,
        "configuration_committed": False,
        "probe_started": True,
        "probe_stage": "AUTH_REJECTED",
        "hosts_attempted": 254,
        "tcp_reachable": 1,
        "local_scan_prefix": 24,
        "connect_response_received": True,
        "connect_response_code": 2005,
        "auth_challenge_received": True,
        "auth_response_received": True,
        "auth_response_code": 2001,
        "serial_read": False,
        "serial_match": False,
    }


def test_comm_key_recovery_attests_unobserved_serial_without_confirming_it(db: Session):
    connector = connector_fixture(db, expected_serial=None)
    zkt = connector.zkt_device
    assert zkt is not None

    operation, command = create_comm_key_change(
        db,
        connector=connector,
        new_key=f"{246_810:d}",
        mode="ESP_ONLY",
        expected_revision=0,
        expected_terminal_serial=SERIAL,
        reason="Recover a remote connector whose terminal cannot authenticate yet",
        typed_confirmation=f"CHANGE {connector.connector_id} {SERIAL}",
        idempotency_key="test-key",
        actor="StateHealthAdmin",
    )
    db.flush()

    assert command is None
    assert operation.status == "PENDING_CAPABILITY"
    assert operation.expected_terminal_serial == SERIAL
    assert zkt.serial is None
    assert zkt.expected_serial == SERIAL
    assert zkt.confirmed_serial is None
    assert zkt.serial_confirmed_by is None
    assert zkt.serial_confirmed_at is None
    assert zkt.terminal_binding_state == "RECOVERY_EXPECTED_SERIAL"
    assert zkt.certification_state == "READ_ONLY"
    assert zkt.writes_disabled_reason == "RECOVERY_SERIAL_PENDING_PROOF"
    audit = db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "COMM_KEY_RECOVERY_SERIAL_ATTESTED",
            AuditEvent.target_id == connector.connector_id,
        )
    )
    assert audit is not None
    assert audit.outcome == "PENDING_FIRMWARE_PROOF"
    assert audit.after["expected_terminal_serial"] == SERIAL
    assert audit.after["operation_id"] == operation.operation_id
    assert f"{246_810:d}" not in json.dumps(audit.after)


def test_comm_key_recovery_does_not_attest_serial_after_failed_confirmation(db: Session):
    connector = connector_fixture(db, expected_serial=None)
    zkt = connector.zkt_device
    assert zkt is not None

    with pytest.raises(ValueError, match="Type 'CHANGE"):
        create_comm_key_change(
            db,
            connector=connector,
            new_key=f"{246_810:d}",
            mode="ESP_ONLY",
            expected_revision=0,
            expected_terminal_serial=SERIAL,
            reason="Recover a remote connector whose terminal cannot authenticate yet",
            typed_confirmation="CHANGE the wrong connector and serial",
            idempotency_key="test-key",
            actor="StateHealthAdmin",
        )

    assert zkt.expected_serial is None
    assert zkt.confirmed_serial is None
    assert zkt.terminal_binding_state == "SERIAL_CONFIRMATION_REQUIRED"


def test_comm_key_recovery_endpoint_stages_unobserved_serial_with_step_up_audit(
    db: Session,
):
    connector = connector_fixture(db, expected_serial=None)
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.post(
        f"/api/v1/devices/{connector.connector_id}/comm-key/changes",
        json={
            "new_key": f"{246_810:d}",
            "mode": "ESP_ONLY",
            "expected_revision": 0,
            "expected_terminal_serial": SERIAL,
            "reason": "Recover a remote connector whose terminal cannot authenticate yet",
            "typed_confirmation": f"CHANGE {connector.connector_id} {SERIAL}",
            "password": "correct-password",
            "idempotency_key": "test-key",
        },
        headers={"X-CSRF-Token": admin.csrf_token},
    )

    assert response.status_code == 202, response.text
    payload = response.json()
    assert payload["operation"]["status"] == "PENDING_CAPABILITY"
    assert payload["command"] is None
    assert payload["state"]["management_state"] == "PENDING_CAPABILITY"
    audit = db.scalar(
        select(AuditEvent).where(
            AuditEvent.action == "COMM_KEY_CHANGE_STEP_UP_CONFIRMED",
            AuditEvent.target_id == connector.connector_id,
        )
    )
    assert audit is not None
    assert audit.after["provisional_serial_attestation"] is True
    assert audit.after["expected_terminal_serial"] == SERIAL
    assert audit.after["reason"].startswith("Recover a remote connector")
    assert f"{246_810:d}" not in json.dumps(audit.after)


@pytest.mark.parametrize("value", ["0", "000000", "01979", "4294967296", "12x34"])
def test_comm_key_schema_rejects_noncanonical_or_out_of_range_values(value: str):
    with pytest.raises(ValidationError):
        CommKeyChangeRequest(
            new_key=value,
            mode="ESP_ONLY",
            expected_revision=0,
            expected_terminal_serial=SERIAL,
            reason="Recover the connector communication credential",
            typed_confirmation="CHANGE connector serial",
            password="correct-password",
            idempotency_key="test-key",
        )


def test_comm_key_terminal_rotation_is_fail_closed_without_certified_adapter(db: Session):
    connector = connector_fixture(db)
    make_writable(connector)
    connector.comm_key_capable = True
    with pytest.raises(ValueError, match="not certified for remote key writes"):
        create_comm_key_change(
            db,
            connector=connector,
            new_key="1979",
            mode="ESP_AND_TERMINAL",
            expected_revision=0,
            expected_terminal_serial=SERIAL,
            reason="Rotate both authenticated communication endpoints",
            typed_confirmation=f"CHANGE {connector.connector_id} {SERIAL}",
            idempotency_key="comm-key-terminal-rotation-0001",
            actor="StateHealthAdmin",
        )


def test_staged_comm_key_secret_is_destroyed_when_capability_window_expires(db: Session):
    connector = connector_fixture(db)
    operation, _command = create_comm_key_change(
        db,
        connector=connector,
        new_key="1979",
        mode="ESP_ONLY",
        expected_revision=0,
        expected_terminal_serial=SERIAL,
        reason="Stage a bounded recovery credential for the connector",
        typed_confirmation=f"CHANGE {connector.connector_id} {SERIAL}",
        idempotency_key="test-key",
        actor="StateHealthAdmin",
    )
    operation.expires_at = utc_now() - timedelta(seconds=1)
    db.flush()

    assert expire_staged_comm_key_operations(db) == 1
    state = db.scalar(
        select(ConnectorCommKeyState).where(
            ConnectorCommKeyState.connector_id == connector.id
        )
    )
    assert operation.status == "EXPIRED"
    assert state is not None and state.pending_secret_encrypted is None
    assert state.desired_revision == state.applied_revision == 0


def queue_evidence_payload(connector, raw=b'original damaged bytes\x00'):
    return {
        "schema_version": 1, "connector_id": connector.connector_id,
        "queue": "blocked", "queue_generation": "generation-1", "record_id": "segment:1:16",
        "payload_digest": hashlib.sha256(raw).hexdigest(),
        "raw_b64": base64.b64encode(raw).decode(),
        "provenance": {"terminal_serial": "OLD-TERMINAL", "reason": "IDENTITY_UNRESOLVED",
                       "encoding": "LEGACY_ROW", "source_offset": 16},
    }


def test_queue_evidence_is_encrypted_idempotent_and_not_identity_resolution(db):
    from zk_add.models import QueueEvidence
    from zk_add.queue_evidence import QueueEvidenceRequest, preserve_queue_evidence
    connector = connector_fixture(db)
    request = QueueEvidenceRequest.model_validate(queue_evidence_payload(connector))
    row = preserve_queue_evidence(db, connector, request)
    db.commit()
    retry = preserve_queue_evidence(db, connector, request)
    assert retry.receipt_id == row.receipt_id
    assert db.scalar(select(func.count()).select_from(QueueEvidence)) == 1
    assert request.raw_b64 not in row.protected_evidence
    assert decrypt_json(row.protected_evidence)["raw_b64"] == request.raw_b64
    assert row.disposition == "PRESERVED_UNRESOLVED"
    assert db.scalar(select(func.count()).select_from(AttendanceEvent)) == 0
    changed = QueueEvidenceRequest.model_validate(queue_evidence_payload(connector, b'changed bytes'))
    with pytest.raises(ValueError, match="reused"):
        preserve_queue_evidence(db, connector, changed)
    changed = request.model_copy(update={"provenance": request.provenance.model_copy(update={"terminal_serial": "NEW"})})
    with pytest.raises(ValueError, match="reused"):
        preserve_queue_evidence(db, connector, changed)


def test_queue_evidence_rejects_wrong_owner_digest_and_oversized_record(db):
    from zk_add.queue_evidence import QueueEvidenceRequest, preserve_queue_evidence
    connector = connector_fixture(db)
    payload = queue_evidence_payload(connector)
    for invalid in ({**payload, "payload_digest": "0" * 64},
                    {**payload, "raw_b64": "!!!!"},
                    queue_evidence_payload(connector, b'x' * 8193)):
        with pytest.raises(ValueError):
            QueueEvidenceRequest.model_validate(invalid)
    request = QueueEvidenceRequest.model_validate({**payload, "connector_id": "different"})
    with pytest.raises(ValueError, match="ownership"):
        preserve_queue_evidence(db, connector, request)


def test_queue_evidence_ack_follows_commit_and_failure_never_acknowledges(db, monkeypatch):
    connector = connector_fixture(db)
    committed = False
    fail = False

    @contextmanager
    def tracked_scope():
        nonlocal committed
        try:
            yield db
            if fail:
                raise RuntimeError("injected commit failure")
            db.commit()
            committed = True
        except Exception:
            db.rollback()
            raise

    class Socket:
        def __init__(self):
            self.messages = []

        async def send_json(self, message):
            assert committed
            self.messages.append(message)

    monkeypatch.setattr(add_web, "session_scope", tracked_scope)
    envelope = Envelope(message_id="custody", connector_id=connector.connector_id, boot_id="evidence-test",
                        seq=1, sent_at=utc_now(), type="queue_evidence", payload=queue_evidence_payload(connector))
    socket = Socket()
    asyncio.run(add_web.handle_envelope(connector.id, envelope, socket))
    assert socket.messages[0]["type"] == "queue_evidence_ack"
    assert socket.messages[0]["disposition"] == "PRESERVED_UNRESOLVED"
    assert socket.messages[0]["payload_digest"] == envelope.payload["payload_digest"]
    socket = Socket()
    committed = False
    fail = True
    with pytest.raises(RuntimeError, match="commit failure"):
        asyncio.run(add_web.handle_envelope(connector.id, envelope.model_copy(update={"seq": 2}), socket))
    assert socket.messages == []


def test_queue_evidence_admin_reveal_requires_csrf_and_step_up(db):
    from zk_add.queue_evidence import QueueEvidenceRequest, preserve_queue_evidence
    connector = connector_fixture(db)
    payload = queue_evidence_payload(connector)
    row = preserve_queue_evidence(db, connector, QueueEvidenceRequest.model_validate(payload))
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    listing = f"/api/v1/devices/{connector.connector_id}/queue-evidence"
    path = f"/api/v1/queue-evidence/{row.receipt_id}/reveal"
    assert client.get(listing).status_code == 401
    raw_session, admin = create_admin_session(db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest")
    db.commit()
    client.cookies.set(ADMIN_COOKIE, raw_session)
    metadata = client.get(listing)
    assert metadata.status_code == 200
    assert payload["raw_b64"] not in metadata.text
    body = {"reason": "Inspect preserved original bytes", "password": "wrong-password", "idempotency_key": "evidence-inspection"}
    assert client.post(path, json=body).status_code == 403
    assert client.post(path, json=body, headers={"X-CSRF-Token": admin.csrf_token}).status_code == 403
    body["password"] = "correct-password"
    result = client.post(path, json=body, headers={"X-CSRF-Token": admin.csrf_token})
    assert result.status_code == 200
    assert result.headers["cache-control"] == "no-store, max-age=0"
    assert result.json()["raw_b64"] == payload["raw_b64"]
    assert result.json()["disposition"] == "PRESERVED_UNRESOLVED"
    assert db.scalar(select(AuditEvent).where(AuditEvent.action == "QUEUE_EVIDENCE_REVEALED")) is not None


@pytest.mark.parametrize("kind", ["source", "queue", "divergence", "hikvision"])
@pytest.mark.parametrize("commit_fails", [False, True])
def test_protected_evidence_response_requires_committed_audit(db, monkeypatch, kind, commit_fails):
    from zk_add.models import ReconciliationDivergence, ReconciliationJob
    from zk_add.queue_evidence import QueueEvidenceRequest, preserve_queue_evidence

    connector = connector_fixture(db)
    raw = b"SYNTHETIC-PRIVATE-RAW".ljust(40, b"\0")
    encoded = base64.b64encode(raw).decode()
    digest = hashlib.sha256(raw).hexdigest()
    expected_value = encoded
    if kind == "queue":
        row = preserve_queue_evidence(db, connector, QueueEvidenceRequest.model_validate(
            queue_evidence_payload(connector, raw),
        ))
        path = f"/api/v1/queue-evidence/{row.receipt_id}/reveal"
        action, field = "QUEUE_EVIDENCE_REVEALED", "raw_b64"
    elif kind == "source":
        row = TerminalRecordManifest(connector_id=connector.id, zkt_device_id=connector.zkt_device.id,
            terminal_serial=SERIAL, generation=1, ordinal=1, source_kind="TAIL", record_size=len(raw),
            canonical_source=True, raw_record_digest=digest, terminal_record_key=digest,
            disposition="INVALID_TIME", protected_raw_record=encrypt_text(encoded),
            error_code="ZKT_TIMESTAMP_OUT_OF_RANGE")
        db.add(row)
        db.flush()
        path = f"/api/v1/source-exceptions/{row.id}/reveal"
        action, field = "TERMINAL_SOURCE_EXCEPTION_REVEALED", "raw_record_b64"
    elif kind == "hikvision":
        from zk_add.hikvision_evidence import HikvisionEvidence

        connector.firmware_family = "hikvision"
        expected_value = '{"synthetic":"PRIVATE_HIK_TEST"}'
        row = HikvisionEvidence(connector_id=connector.id, terminal_serial=SERIAL,
            source_epoch="synthetic-epoch", channel="HISTORY", disposition="INVALID_TIME",
            observation_sha256=hashlib.sha256(expected_value.encode()).hexdigest(),
            raw_encrypted=encrypt_text(expected_value), captured_epoch=1790000000)
        db.add(row)
        db.flush()
        path = f"/api/v2/source-corrections/evidence/{row.id}/reveal"
        action, field = "HIKVISION_SOURCE_EVIDENCE_REVEALED", "raw"
    else:
        job = ReconciliationJob(connector_id=connector.id, zkt_device_id=connector.zkt_device.id,
            actor="test", reason="Synthetic audit test", idempotency_key="audit-test", request_digest=digest)
        db.add(job)
        db.flush()
        row = ReconciliationDivergence(job_id=job.id, ordinal=1, old_raw_digest="a"*64,
            new_raw_digest=digest, protected_new_raw_record=encrypt_text(encoded))
        db.add(row)
        db.flush()
        path = f"/api/v1/reconciliation-divergences/{row.divergence_id}/reveal"
        action, field = "RECONCILIATION_DIVERGENCE_EVIDENCE_REVEALED", "raw_record_b64"
    raw_session, admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address=None, user_agent="test",
    )
    db.commit()
    csrf = admin.csrf_token
    state_before = (row.disposition if kind != "divergence" else row.state)
    committed = []
    original_commit = db.commit

    def checked_commit():
        if commit_fails:
            raise RuntimeError("injected evidence audit commit failure")
        original_commit()
        committed.append(True)

    def override_db():
        try:
            yield db
        except Exception:
            db.rollback()
            raise

    monkeypatch.setattr(db, "commit", checked_commit)
    app.dependency_overrides[get_db] = override_db
    client = TestClient(app, raise_server_exceptions=False)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.post(path, headers={"X-CSRF-Token": csrf}, json={
        "password": "correct-password", "reason": "Inspect synthetic protected evidence",
        "idempotency_key": "audit-response-order",
    })
    if commit_fails:
        assert response.status_code == 500
        assert encoded not in response.text and raw.hex() not in response.text and "PRIVATE_HIK_TEST" not in response.text
        assert committed == []
    else:
        assert response.status_code == 200 and committed == [True]
        assert response.json()[field] == expected_value
        assert response.headers["cache-control"] == "no-store, max-age=0"
    assert db.scalar(select(func.count()).select_from(AuditEvent).where(AuditEvent.action == action)) == (
        0 if commit_fails else 1
    )
    assert (row.disposition if kind != "divergence" else row.state) == state_before


def test_factory_boot_heartbeat_is_accepted_without_relaxing_partition_names(db: Session):
    connector = connector_fixture(db)
    payload = HeartbeatPayload(
        firmware_version="zone-lite-3.0.2",
        ota={"running_partition": "factory", "running_version": "3.0.2",
             "secure_boot": True, "rollback_enabled": True},
    )
    update_heartbeat(db, connector=connector, boot_id="factory-bootstrap", sequence=1,
                     payload=payload)
    db.flush()
    assert connector.connected
    assert payload.ota.running_partition == "factory"
    assert connector.firmware_version == "zone-lite-3.0.2"
    with pytest.raises(ValueError):
        HeartbeatPayload(ota={"running_partition": "nvs"})


@pytest.mark.parametrize("family,source_worker,other_worker", [
    ("hikvision", "hikvision_source", "ords_delivery"),
    ("zkt", "ords_delivery", "hikvision_source"),
])
def test_worker_recovery_requires_fresh_workers_for_the_device_family(db, family, source_worker, other_worker):
    from zk_add.service import apply_firmware_diagnostics
    connector = connector_fixture(db)
    connector.firmware_family = family
    def apply(workers):
        apply_firmware_diagnostics(db, connector=connector, payload=HeartbeatPayload(
            uptime_seconds=100, diagnostics={"workers": workers}))
        db.flush()
    def worker(name, state="RUNNING", at=99000):
        return {"name": name, "state": state, "last_activity_uptime_ms": at}
    def alert():
        return db.scalar(select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.code == "ESP_DELIVERY_WORKER_FAULT"))
    apply([worker(source_worker, "STOPPED")])
    assert alert().state == "OPEN"
    apply([worker("add_delivery"), worker(other_worker)])
    assert alert().state == "OPEN"
    apply([worker("add_delivery"), worker(source_worker, at=1000)])
    assert alert().state == "OPEN"
    apply([worker("add_delivery"), worker(source_worker, at=110000)])
    assert alert().state == "OPEN"
    apply([worker("add_delivery", at=105001), worker(source_worker)])
    assert alert().state == "OPEN"
    apply([worker("add_delivery", at=102500), worker(source_worker, at=104999)])
    assert alert().state == "RESOLVED"


def test_capture_latency_survives_heartbeat_storage_without_claiming_live_latency(db):
    from zk_add.service import apply_firmware_diagnostics
    connector = connector_fixture(db)
    timing = {"schema_version": 1, "samples": 100, "max_ms": 900, "saturated": False,
              "buckets": [0, 0, 0, 95, 0, 0, 0, 0, 4, 1, 0, 0, 0]}
    apply_firmware_diagnostics(db, connector=connector, payload=HeartbeatPayload(uptime_seconds=100,
        diagnostics={"schema_version": 2, "workers": [{"name": "capture", "state": "RUNNING",
            "last_activity_uptime_ms": 99000, "completed_operations": 100, "failures": 3,
            "packet_commit_latency_ms": timing}]}))
    db.flush()
    db.expire(connector, ["firmware_diagnostics"])
    stored = connector.firmware_diagnostics
    assert stored["workers"][0]["packet_commit_latency_ms"] == timing
    assert stored["workers"][0]["failures"] == 3
    assert not stored.get("storage") or stored["storage"].get("live_commit_p99_ms") is None


def test_unknown_journal_authority_is_preserved_without_clearing_faults(db):
    from zk_add.service import apply_firmware_diagnostics
    connector = connector_fixture(db)
    def report(authority, owner, workers):
        apply_firmware_diagnostics(db, connector=connector, payload=HeartbeatPayload(uptime_seconds=100,
            diagnostics={"schema_version": 2, "runtime_profile": "ZKT_JOURNAL_V1", "journal_format": 1,
                "delivery_authority": authority, "journal_storage": owner,
                "storage": {"durability": "HEALTHY", "persistence_verified": True, "recovery_complete": True},
                "workers": workers}))
        db.flush()
    owner = {"observed": True, "fresh": True, "ready": True, "durability": "HEALTHY",
        "checkpoint_recovery_pending": False, "mailbox_capacity": 8, "mailbox_high_watermark": 4,
        "pending_appends": 0, "sampled_uptime_ms": 99000, "last_append_result": "FULL"}
    workers = [{"name": name, "state": "RUNNING", "last_activity_uptime_ms": 99000}
               for name in ("storage_owner", "add_delivery", "legacy_add_delivery", "legacy_ords_delivery")]
    workers.append({"name": "capture", "state": "STOPPED", "execution_model": "ON_DEMAND",
                    "sampled_uptime_ms": 99000, "last_activity_uptime_ms": 0, "pending_requests": 0})
    report("ADD", owner, workers)
    def state(code):
        return db.scalar(select(DeviceAlert).where(DeviceAlert.connector_id == connector.id, DeviceAlert.code == code)).state
    assert state("ESP_DURABILITY_FAULT") == state("ESP_DELIVERY_WORKER_FAULT") == "OPEN"
    report("UNKNOWN", {**owner, "fresh": False}, workers)
    assert connector.firmware_diagnostics["delivery_authority"] == "UNKNOWN"
    assert state("ESP_DURABILITY_FAULT") == state("ESP_DELIVERY_WORKER_FAULT") == "OPEN"
    workers[-1]["state"] = "RUNNING"
    report("ADD", {**owner, "last_append_result": "OK", "last_filesystem_error": 5}, workers)
    assert state("ESP_DURABILITY_FAULT") == state("ESP_DELIVERY_WORKER_FAULT") == "RESOLVED"


def _make_recovery_event(
    db: Session,
    connector: Connector,
    *,
    event_number: int,
    ords_status: str = "PENDING",
    identity_resolution_status: str = "RESOLVED",
    device_user_id: int | None = None,
    cnic_lookup_hash: str | None = "verified-test-hash",
    device_event_time: datetime | None = None,
    received_at: datetime | None = None,
) -> AttendanceEvent:
    captured_at = received_at or datetime.now(timezone.utc)
    event = AttendanceEvent(
        event_uid=f"{event_number:064x}",
        connector_id=connector.id,
        zkt_device_id=connector.zkt_device.id,
        device_user_id=device_user_id,
        identity_resolution_status=identity_resolution_status,
        device_serial=SERIAL,
        uid=str(event_number),
        user_id=f"user-{event_number}",
        display_name=f"Employee {event_number}",
        cnic_lookup_hash=cnic_lookup_hash,
        cnic_encrypted=encrypt_cnic(CNIC) if cnic_lookup_hash else None,
        cnic_last4="1234" if cnic_lookup_hash else None,
        device_event_time=device_event_time or captured_at - timedelta(minutes=1),
        captured_at=captured_at,
        source="FULL_HISTORY",
        status="0",
        punch="0",
        clock_quality="OK",
        raw_event={},
        ords_status=ords_status,
    )
    db.add(event)
    db.flush()
    return event


def test_recovery_preview_separates_safe_identity_and_unknown_lanes(db, monkeypatch):
    from zk_add.attendance_recovery import REVIEW_LANE

    monkeypatch.setattr(settings, "attendance_recovery_preview_enabled", True)
    connector = connector_fixture(db)
    safe = _make_recovery_event(db, connector, event_number=901)
    held = _make_recovery_event(
        db,
        connector,
        event_number=902,
        ords_status="BLOCKED_IDENTITY",
        identity_resolution_status="BLOCKED_MALFORMED_IDENTITY",
    )
    unknown = _make_recovery_event(
        db,
        connector,
        event_number=903,
        ords_status="FUTURE_STATE",
    )

    preview = build_recovery_preview(
        db,
        action="REBUILD_OUTBOX",
        filters=AttendanceRecoveryFilter(lane="SAFE_DELIVERY", zone_id=connector.zone_id),
    )

    assert preview["counts"]["matching"] == 1
    assert preview["counts"]["eligible"] == 1
    assert preview["rows"][0]["attendance_event_id"] == safe.id
    assert held.id != safe.id and unknown.id != safe.id
    assert all(row["lane"] != REVIEW_LANE for row in preview["rows"])


def test_recovery_job_revalidates_state_and_creates_one_outbox(db, monkeypatch):
    monkeypatch.setattr(settings, "attendance_recovery_preview_enabled", True)
    monkeypatch.setattr(settings, "attendance_recovery_execution_enabled", True)
    connector = connector_fixture(db)
    event = _make_recovery_event(db, connector, event_number=904)
    filters = AttendanceRecoveryFilter(zone_id=connector.zone_id)
    preview = build_recovery_preview(db, action="REBUILD_OUTBOX", filters=filters)
    job = create_recovery_job(
        db,
        action="REBUILD_OUTBOX",
        filters=filters,
        candidate_digest=preview["candidate_digest"],
        actor="test-admin",
        reason="Drain the preserved event through the durable outbox.",
        idempotency_key="recovery-job-904",
    )
    db.commit()

    assert advance_attendance_recovery_jobs(db, owner="test-worker") == 1
    outbox = db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id))
    assert outbox is not None
    assert outbox.status == "PENDING"
    assert db.scalar(select(func.count(OrdsOutbox.id)).where(OrdsOutbox.attendance_event_id == event.id)) == 1
    assert db.get(AttendanceRecoveryJob, job.id).status == "COMPLETED"
    assert advance_attendance_recovery_jobs(db, owner="test-worker") == 0


def test_recovery_reclassifies_exact_zkt_identity_and_projects_cnic_before_delivery(db, monkeypatch):
    monkeypatch.setattr(settings, "attendance_recovery_preview_enabled", True)
    monkeypatch.setattr(settings, "attendance_recovery_execution_enabled", True)
    connector = connector_fixture(db)
    make_writable(connector)
    user = snapshot_user(db, connector, uid="77", user_id="1077", name=f"Verified-{CNIC}")
    held = _make_recovery_event(
        db,
        connector,
        event_number=907,
        ords_status="BLOCKED_IDENTITY",
        identity_resolution_status="BLOCKED_PROVENANCE",
        device_user_id=user.id,
        cnic_lookup_hash=None,
        device_event_time=utc_now(),
    )
    held.user_id = user.user_id
    held.uid = user.uid
    held.identity_snapshot_id = connector.zkt_device.identity_snapshot_id
    db.flush()
    from zk_add.attendance_recovery import _verified_device_user
    assert _verified_device_user(db, held, connector) is user

    filters = AttendanceRecoveryFilter(zone_id=connector.zone_id)
    preview = build_recovery_preview(db, action="REBUILD_OUTBOX", filters=filters)
    assert preview["counts"]["eligible"] == 1
    assert preview["rows"][0]["attendance_event_id"] == held.id

    job = create_recovery_job(
        db,
        action="REBUILD_OUTBOX",
        filters=filters,
        candidate_digest=preview["candidate_digest"],
        actor="test-admin",
        reason="Release an exact current terminal identity with authoritative CNIC evidence.",
        idempotency_key="recovery-job-907",
    )
    db.commit()
    assert advance_attendance_recovery_jobs(db, owner="test-worker") == 1
    db.refresh(held)
    assert held.ords_status == "BLOCKED_IDENTITY"
    assert held.cnic_encrypted is None
    outbox = db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == held.id))
    assert outbox is None or outbox.status == "BLOCKED_IDENTITY"
    item = db.scalar(select(AttendanceRecoveryItem).where(AttendanceRecoveryItem.job_id == job.id))
    assert item.status == "SKIPPED"
    assert item.error_code == "MANUAL_APPROVAL_REQUIRED"



def test_recovery_job_skips_preview_drift_without_mutating_event(db, monkeypatch):
    monkeypatch.setattr(settings, "attendance_recovery_preview_enabled", True)
    monkeypatch.setattr(settings, "attendance_recovery_execution_enabled", True)
    connector = connector_fixture(db)
    event = _make_recovery_event(db, connector, event_number=905)
    filters = AttendanceRecoveryFilter(zone_id=connector.zone_id)
    preview = build_recovery_preview(db, action="REBUILD_OUTBOX", filters=filters)
    job = create_recovery_job(
        db,
        action="REBUILD_OUTBOX",
        filters=filters,
        candidate_digest=preview["candidate_digest"],
        actor="test-admin",
        reason="Verify state drift is held before any delivery change.",
        idempotency_key="recovery-job-905",
    )
    event.ords_status = "FAILED_RETRYABLE"
    db.commit()

    assert advance_attendance_recovery_jobs(db, owner="test-worker") == 1
    item = db.scalar(select(AttendanceRecoveryItem).where(AttendanceRecoveryItem.job_id == job.id))
    assert item.status == "SKIPPED"
    assert item.outcome == "STATE_DRIFT"
    assert db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id)) is None


def test_stale_in_flight_preview_only_requeues_expired_delivery(db, monkeypatch):
    monkeypatch.setattr(settings, "attendance_recovery_preview_enabled", True)
    connector = connector_fixture(db)
    event = _make_recovery_event(db, connector, event_number=906)
    db.add(
        OrdsOutbox(
            attendance_event_id=event.id,
            status="IN_FLIGHT",
            last_attempt_at=datetime.now(timezone.utc) - timedelta(minutes=10),
        )
    )
    db.flush()
    preview = build_recovery_preview(
        db,
        action="RECOVER_STALE_IN_FLIGHT",
        filters=AttendanceRecoveryFilter(stale_only=True),
    )
    assert preview["counts"]["eligible"] == 1
    assert preview["rows"][0]["stale_in_flight"] is True


def test_recovery_control_endpoint_freezes_job_and_requires_typed_confirmation(
    db: Session, monkeypatch
):
    monkeypatch.setattr(settings, "attendance_recovery_preview_enabled", True)
    monkeypatch.setattr(settings, "attendance_recovery_execution_enabled", True)
    connector = connector_fixture(db)
    _make_recovery_event(db, connector, event_number=908)
    filters = AttendanceRecoveryFilter(zone_id=connector.zone_id)
    preview = build_recovery_preview(db, action="RETRY_DELIVERY", filters=filters)
    job = create_recovery_job(
        db,
        action="RETRY_DELIVERY",
        filters=filters,
        candidate_digest=preview["candidate_digest"],
        actor="StateHealthAdmin",
        reason="Pause this recovery batch while reviewing the canary.",
        idempotency_key="recovery-control-908",
    )
    raw_session, admin = create_admin_session(
        db,
        username="StateHealthAdmin",
        ip_address="127.0.0.1",
        user_agent="pytest",
    )
    db.commit()

    def override_db():
        yield db

    app.dependency_overrides[get_db] = override_db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)
    response = client.post(
        f"/api/v2/attendance-recovery/jobs/{job.job_id}/control",
        json={
            "action": "pause",
            "reason": "Pause this recovery batch while reviewing the canary.",
            "password": "correct-password",
            "idempotency_key": "recovery-control-pause-908",
            "candidate_digest": job.candidate_digest,
            "typed_confirmation": f"PAUSE {job.job_id}",
        },
        headers={"X-CSRF-Token": admin.csrf_token},
    )
    assert response.status_code == 200, response.text
    assert response.json()["status"] == "PAUSED"


@pytest.mark.parametrize("transport", ["websocket", "http"])
def test_slow_attendance_transaction_does_not_block_health_or_ack_early(db, monkeypatch, transport):
    import threading
    import httpx

    connector = connector_fixture(db)
    connector_pk = connector.id
    connector_id = connector.connector_id
    entered = threading.Event()
    release = threading.Event()
    committed = False
    main_thread = threading.get_ident()
    original_settle = add_web.settle_attendance_batch

    @sqlalchemy_event.listens_for(db, "after_commit")
    def record_commit(_session):
        nonlocal committed
        committed = True

    def slow_settle(*args, **kwargs):
        assert threading.get_ident() != main_thread
        entered.set()
        assert release.wait(3), "The event loop never released the database worker"
        return original_settle(*args, **kwargs)

    @contextmanager
    def tracked_scope():
        nonlocal committed
        try:
            yield db
            db.commit()
            committed = True
        except Exception:
            db.rollback()
            raise

    messages = []

    class Socket:
        async def send_json(self, message):
            assert committed
            messages.append(message)

    async def publish(*args):
        assert committed

    monkeypatch.setattr(add_web, "session_scope", tracked_scope)
    monkeypatch.setattr(add_web, "settle_attendance_batch", slow_settle)
    monkeypatch.setattr(add_web.browser_events, "publish", publish)
    payload = {"batch_id": "slow-durable-batch", "events": [event(event_uid="7" * 64).model_dump(mode="json")]}
    envelope = Envelope(
        schema_version="2", message_id="slow-durable", connector_id=connector_id,
        boot_id="slow-boot", seq=1, sent_at=utc_now(), type="attendance_batch", payload=payload,
    )

    async def scenario():
        if transport == "websocket":
            pending = asyncio.create_task(add_web.handle_envelope(connector_pk, envelope, Socket()))
        else:
            pending = asyncio.create_task(add_web.device_attendance(payload, (db, connector)))
        try:
            async def started():
                while not entered.is_set():
                    await asyncio.sleep(0.001)
            await asyncio.wait_for(started(), 1)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=add_web.app), base_url="http://test") as client:
                for path in ("/health/live", "/health/serve"):
                    response = await asyncio.wait_for(client.get(path), 1)
                    assert response.status_code == 200
            assert not pending.done()
            assert messages == []
        finally:
            release.set()
            await pending

    asyncio.run(scenario())
    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 1
    if transport == "websocket":
        assert messages[0]["outcome"] == "COMMITTED"


def test_websocket_commit_failure_emits_neither_ack_nor_browser_success(db, monkeypatch):
    connector = connector_fixture(db)
    connector_pk = connector.id
    connector_id = connector.connector_id
    messages = []

    @contextmanager
    def failed_commit():
        try:
            yield db
            raise RuntimeError("injected commit failure")
        finally:
            db.rollback()

    class Socket:
        async def send_json(self, message):
            messages.append(message)

    async def publish(*args):
        messages.append(args)

    monkeypatch.setattr(add_web, "session_scope", failed_commit)
    monkeypatch.setattr(add_web.browser_events, "publish", publish)
    envelope = Envelope(
        schema_version="2", message_id="failed-commit", connector_id=connector_id,
        boot_id="failed-commit-boot", seq=1, sent_at=utc_now(), type="attendance_batch",
        payload={"batch_id": "failed-commit", "events": [event(event_uid="8" * 64).model_dump(mode="json")]},
    )
    with pytest.raises(RuntimeError, match="injected commit failure"):
        asyncio.run(add_web.handle_envelope(connector_pk, envelope, Socket()))
    assert messages == []
    assert db.scalar(select(func.count()).select_from(AttendanceBatchReceipt)) == 0
    assert db.get(Connector, connector_pk).last_sequence == 0


@pytest.mark.parametrize("mode", ["valid", "missing_cookie", "commit_failure"])
def test_browser_stream_finishes_auth_transaction_before_first_event(db, monkeypatch, mode):
    from zk_add.models import AdminSession
    from zk_add.realtime import LiveEvent

    token, row = create_admin_session(
        db, username="StateHealthAdmin", ip_address=None, user_agent="test",
    )
    # The time is saved at most once a minute, and then at once.
    previous_seen = utc_now() - timedelta(seconds=120 if mode == "valid" else 30)
    row.last_seen_at = previous_seen
    db.commit()
    row_id = row.id
    engine = db.get_bind()
    db.rollback()
    stages = []

    @contextmanager
    def auth_scope():
        with Session(engine) as auth_db:
            try:
                yield auth_db
                if mode == "commit_failure":
                    raise RuntimeError("injected auth commit failure")
                auth_db.commit()
                stages.append("committed")
            except Exception:
                auth_db.rollback()
                stages.append("rolled_back")
                raise
        stages.append("closed")

    subscriptions = []

    async def subscribe(last_event_id):
        # The stream is still open here. Its authentication transaction and
        # connection must already be released, before it waits for live events.
        assert stages == ["committed", "closed"]
        subscriptions.append(last_event_id)
        yield LiveEvent(13, "test", {"ok": True}, utc_now())

    monkeypatch.setattr(add_web, "session_scope", auth_scope)
    monkeypatch.setattr(add_web.browser_events, "subscribe", subscribe)
    app.dependency_overrides[get_db] = lambda: db
    client = TestClient(app, raise_server_exceptions=False)
    if mode != "missing_cookie":
        client.cookies.set(ADMIN_COOKIE, token)
    response = client.get("/events/v1/stream", headers={"Last-Event-ID": "12"})
    assert response.status_code == {"valid": 200, "missing_cookie": 401, "commit_failure": 500}[mode]
    db.expire_all()
    if mode == "valid":
        assert subscriptions == [12]
        assert "id: 13" in response.text
        assert ensure_utc(db.get(AdminSession, row_id).last_seen_at) > previous_seen
    else:
        assert subscriptions == []
        assert ensure_utc(db.get(AdminSession, row_id).last_seen_at) == previous_seen


def _connector_lock_sites():
    """Every row lock taken on add_connectors in the backend, as (place, kwargs)."""
    import ast
    from pathlib import Path

    import zk_add

    def root_select(node):
        while True:
            if isinstance(node, ast.Call):
                if isinstance(node.func, ast.Name) and node.func.id in {"select", "_select"}:
                    return node
                node = node.func
            elif isinstance(node, ast.Attribute):
                node = node.value
            else:
                return None

    def model(select_call):
        if not select_call.args:
            return None
        arg = select_call.args[0]
        while isinstance(arg, ast.Attribute):
            arg = arg.value
        return arg.id if isinstance(arg, ast.Name) else None

    sites = []
    for path in sorted(Path(zk_add.__file__).parent.rglob("*.py")):
        tree = ast.parse(path.read_text())
        # Statements built in a variable and locked later: the model is the one
        # of the nearest earlier select() assigned to that name.
        assigns = sorted(
            (node.lineno, target.id, node.value)
            for node in ast.walk(tree)
            if isinstance(node, ast.Assign)
            for target in node.targets
            if isinstance(target, ast.Name)
        )

        def variable_model(name, line):
            for lineno, target, value in reversed(assigns):
                if target == name and lineno < line and (call := root_select(value)):
                    return model(call)
            return None
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
                continue
            place = f"{path.name}:{node.lineno}"
            if node.func.attr == "with_for_update":
                receiver = node.func.value
                call = root_select(receiver)
                base = receiver
                while isinstance(base, (ast.Call, ast.Attribute)):
                    base = base.func if isinstance(base, ast.Call) else base.value
                if (call is not None and model(call) == "Connector") or (
                    call is None
                    and isinstance(base, ast.Name)
                    and variable_model(base.id, node.lineno) == "Connector"
                ):
                    sites.append((place, {k.arg: ast.unparse(k.value) for k in node.keywords}))
            elif node.func.attr in {"refresh", "get"} and node.args:
                target = ast.unparse(node.args[0])
                for keyword in node.keywords:
                    if keyword.arg == "with_for_update" and target in {"connector", "Connector"}:
                        sites.append((place, {"refresh": ast.unparse(keyword.value)}))
    return sites


def test_every_connector_row_lock_is_for_no_key_update():
    """Connector locks must not block foreign-key checks (KEY SHARE).

    Production 5 Nov 2026: a plain FOR UPDATE on add_connectors conflicted with
    the KEY SHARE lock every insert into its ~30 child tables takes, so bulk
    releases and device messages hit lock_timeout. No code changes a connector
    key column, so FOR NO KEY UPDATE gives the same mutual exclusion between
    lockers. Mixing modes would let a nested plain lock upgrade the row inside
    a device-message transaction, so every site uses the same one.
    """
    sites = _connector_lock_sites()
    assert len(sites) >= 35, sites  # the scan still finds the known lock sites
    plain = [
        place for place, kwargs in sites
        if kwargs.get("key_share") != "True" and kwargs.get("refresh") != "{'key_share': True}"
    ]
    assert plain == []


def test_device_message_transactions_lock_the_connector_for_no_key_update(db, monkeypatch):
    from sqlalchemy.dialects import postgresql

    connector = connector_fixture(db)
    pk, public_id = connector.id, connector.connector_id
    locks = []

    @sqlalchemy_event.listens_for(db, "do_orm_execute")
    def capture(state):
        arg = getattr(state.statement, "_for_update_arg", None)
        if arg is not None and "add_connectors" in str(state.statement):
            locks.append(str(state.statement.compile(dialect=postgresql.dialect())))

    @contextmanager
    def shared_scope():
        try:
            yield db
            db.commit()
        except Exception:
            db.rollback()
            raise

    monkeypatch.setattr(add_web, "session_scope", shared_scope)

    def envelope(seq):
        return Envelope(
            schema_version="2", message_id=f"lock-mode-{seq}", connector_id=public_id,
            boot_id="lock-mode-boot", seq=seq, sent_at=utc_now(), type="log",
            payload={"level": "INFO", "subsystem": "firmware", "message": "ok"},
        )

    assert add_web.persist_envelope(pk, envelope(1)).ack["type"] == "ack"
    add_web.record_envelope_rejection(pk, envelope(2), ValueError("bad"))
    assert len(locks) >= 2
    for sql in locks:
        assert "FOR NO KEY UPDATE" in sql, sql
