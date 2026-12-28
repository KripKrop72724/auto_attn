from __future__ import annotations

from datetime import date, datetime
from uuid import uuid4

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from zk_add.db import Base
from zk_add.time_utils import utc_now


def utc_column() -> Mapped[datetime]:
    return mapped_column(DateTime(timezone=True), default=utc_now, nullable=False)


class Site(Base):
    __tablename__ = "add_sites"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    site_id: Mapped[str] = mapped_column(String(100), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(255))
    province: Mapped[str | None] = mapped_column(String(100), index=True)
    timezone: Mapped[str] = mapped_column(String(80), default="Asia/Karachi")
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class Connector(Base):
    __tablename__ = "add_connectors"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[str] = mapped_column(String(100), unique=True, index=True)
    hardware_id: Mapped[str] = mapped_column(String(120), unique=True, index=True)
    site_id: Mapped[int | None] = mapped_column(ForeignKey("add_sites.id"), index=True)
    zone_id: Mapped[str] = mapped_column(String(100), index=True)
    zone_name: Mapped[str] = mapped_column(String(255))
    device_id: Mapped[str] = mapped_column(String(120), index=True)
    display_name: Mapped[str] = mapped_column(String(255))
    firmware_version: Mapped[str | None] = mapped_column(String(80))
    firmware_family: Mapped[str] = mapped_column(String(16), default="zkt", server_default="zkt")
    terminal_vendor: Mapped[str] = mapped_column(String(16), default="zkt", server_default="zkt")
    terminal_protocol: Mapped[str] = mapped_column(String(24), default="zkt_tcp", server_default="zkt_tcp")
    zkt_custody_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    firmware_diagnostics: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    firmware_diagnostics_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # ZKT 2.7.7 (design 14.1 item 3): the redo-area OTA floor, latched
    # when any heartbeat or progress report shows the device's redo area or
    # reclaim journal holds anything, or a confirmed storage exception. The
    # latest heartbeat alone evaporates when the device rolls back to an
    # image that reports no floor; this never does.
    ota_floor_latched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    ota_capable: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    ota_secure_boot: Mapped[bool] = mapped_column(Boolean, default=False)
    ota_rollback_enabled: Mapped[bool] = mapped_column(Boolean, default=False)
    ota_partition_layout: Mapped[str | None] = mapped_column(String(80))
    ota_state: Mapped[str] = mapped_column(String(40), default="LEGACY_MANUAL_UPDATE", index=True)
    ota_running_partition: Mapped[str | None] = mapped_column(String(40))
    ota_image_sha256: Mapped[str | None] = mapped_column(String(64))
    ota_signing_key_id: Mapped[str | None] = mapped_column(String(80))
    config_version: Mapped[int] = mapped_column(Integer, default=1)
    comm_key_capable: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    comm_key_revision: Mapped[int] = mapped_column(Integer, default=0)
    lifecycle_state: Mapped[str] = mapped_column(String(40), default="ONBOARDING", index=True)
    connected: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    boot_id: Mapped[str | None] = mapped_column(String(100), index=True)
    last_sequence: Mapped[int] = mapped_column(BigInteger, default=0)
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    last_disconnect_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    current_activity: Mapped[str | None] = mapped_column(String(80))
    last_error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    last_error_message: Mapped[str | None] = mapped_column(Text)
    onboarding_generation: Mapped[int] = mapped_column(Integer, default=0)
    last_onboarded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    active: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    is_spare: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False, index=True)
    # "Remove from ADD" (zk_add.device_removal). The row stays for history; a
    # removed connector is never active, and hardware_id is renamed so the same
    # board can be set up again as a new device. original_hardware_id keeps the MAC.
    removed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    removed_by: Mapped[str | None] = mapped_column(String(120))
    removed_reason: Mapped[str | None] = mapped_column(Text)
    original_hardware_id: Mapped[str | None] = mapped_column(String(120), index=True)
    # -DUP backup ESPs (zk_add.redundancy): a BACKUP reads the same terminal as
    # its PRIMARY. STANDALONE is every ordinary connector.
    redundancy_role: Mapped[str] = mapped_column(
        String(16), default="STANDALONE", server_default="STANDALONE", nullable=False, index=True)
    primary_connector_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_connectors.id", name="fk_add_connectors_primary_connector_id"), index=True)
    redundancy_linked_by: Mapped[str | None] = mapped_column(String(120))
    redundancy_linked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()

    __table_args__ = (
        CheckConstraint(
            "redundancy_role IN ('STANDALONE', 'PRIMARY', 'BACKUP')",
            name="ck_add_connectors_redundancy_role",
        ),
        CheckConstraint(
            "primary_connector_id IS NULL OR primary_connector_id <> id",
            name="ck_add_connectors_primary_not_self",
        ),
    )

    site: Mapped[Site | None] = relationship()
    zkt_device: Mapped["ZKTDevice | None"] = relationship(back_populates="connector", uselist=False)


class ConnectorCredential(Base):
    __tablename__ = "add_connector_credentials"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    token_last4: Mapped[str] = mapped_column(String(8))
    active: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    issued_at: Mapped[datetime] = utc_column()
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    valid_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class OnboardingNonce(Base):
    __tablename__ = "add_onboarding_nonces"
    __table_args__ = (UniqueConstraint("hardware_id", "nonce", name="uq_add_onboard_nonce"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    hardware_id: Mapped[str] = mapped_column(String(120), index=True)
    nonce: Mapped[str] = mapped_column(String(120))
    request_timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()


class ConnectorNonce(Base):
    __tablename__ = "add_connector_nonces"
    __table_args__ = (UniqueConstraint("connector_id", "nonce", name="uq_add_connector_nonce"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    nonce: Mapped[str] = mapped_column(String(120))
    request_timestamp: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()


class ZKTDevice(Base):
    __tablename__ = "add_zkt_devices"
    __table_args__ = (UniqueConstraint("connector_id", name="uq_add_zkt_connector"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    serial: Mapped[str | None] = mapped_column(String(120), index=True)
    expected_serial: Mapped[str | None] = mapped_column(String(120), index=True)
    terminal_binding_state: Mapped[str] = mapped_column(
        String(40), default="SERIAL_CONFIRMATION_REQUIRED", index=True
    )
    confirmed_serial: Mapped[str | None] = mapped_column(String(120), index=True)
    serial_confirmed_by: Mapped[str | None] = mapped_column(String(120))
    serial_confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    ip_address: Mapped[str | None] = mapped_column(String(64))
    mac_address: Mapped[str | None] = mapped_column(String(32))
    port: Mapped[int] = mapped_column(Integer, default=4370)
    model: Mapped[str | None] = mapped_column(String(120), index=True)
    platform: Mapped[str | None] = mapped_column(String(120), index=True)
    firmware_version: Mapped[str | None] = mapped_column(String(120))
    transport: Mapped[str] = mapped_column(String(16), default="TCP")
    capability_profile: Mapped[dict] = mapped_column(JSON, default=dict)
    certification_state: Mapped[str] = mapped_column(String(40), default="READ_ONLY", index=True)
    certification_fingerprint: Mapped[str | None] = mapped_column(String(255), index=True)
    certification_observations: Mapped[int] = mapped_column(Integer, default=0)
    snapshot_complete: Mapped[bool] = mapped_column(Boolean, default=False)
    identity_snapshot_revision: Mapped[int] = mapped_column(Integer, default=0)
    identity_snapshot_id: Mapped[int | None] = mapped_column(
        ForeignKey(
            "add_device_user_snapshots.id",
            name="fk_add_zkt_identity_snapshot",
            use_alter=True,
        ),
        index=True,
    )
    identity_snapshot_state_hash: Mapped[str | None] = mapped_column(String(64), index=True)
    identity_snapshot_observed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    identity_snapshot_received_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    identity_snapshot_stable: Mapped[bool] = mapped_column(Boolean, default=False)
    last_identity_change_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # zk_add.terminal_change: the machine today's people were read from, when
    # the board came to it from another machine, and since when ADD wants a list.
    identity_snapshot_serial: Mapped[str | None] = mapped_column(String(120))
    terminal_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    list_wanted_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    writes_disabled_reason: Mapped[str | None] = mapped_column(String(160), index=True)
    online: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    connection_state: Mapped[str] = mapped_column(String(40), default="UNKNOWN", index=True)
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0)
    consecutive_successes: Mapped[int] = mapped_column(Integer, default=0)
    flap_count_15m: Mapped[int] = mapped_column(Integer, default=0)
    last_transition_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_online_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    offline_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    stability_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    backoff_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    probe_latency_ms: Mapped[int | None] = mapped_column(Integer)
    user_count: Mapped[int | None] = mapped_column(Integer)
    attendance_count: Mapped[int | None] = mapped_column(Integer)
    sampled_device_time: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    device_time_sampled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    device_time_drift_seconds: Mapped[float | None] = mapped_column(Float)
    last_reconcile_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_reconcile_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_restart_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_restart_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()

    connector: Mapped[Connector] = relationship(back_populates="zkt_device")


class ConnectorSession(Base):
    __tablename__ = "add_connector_sessions"
    __table_args__ = (UniqueConstraint("connector_id", "boot_id", name="uq_add_session_boot"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    boot_id: Mapped[str] = mapped_column(String(100), index=True)
    connected_at: Mapped[datetime] = utc_column()
    disconnected_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    disconnect_reason: Mapped[str | None] = mapped_column(Text)
    remote_address: Mapped[str | None] = mapped_column(String(100))
    last_sequence: Mapped[int] = mapped_column(BigInteger, default=0)


class DeviceUser(Base):
    __tablename__ = "add_device_users"
    __table_args__ = (
        Index(
            "uq_add_user_device_uid_active",
            "zkt_device_id",
            "uid",
            unique=True,
            postgresql_where=text("lifecycle_state = 'ACTIVE'"),
            sqlite_where=text("lifecycle_state = 'ACTIVE'"),
        ),
        Index(
            "uq_add_user_device_user_id_active",
            "zkt_device_id",
            "user_id",
            unique=True,
            postgresql_where=text("lifecycle_state = 'ACTIVE'"),
            sqlite_where=text("lifecycle_state = 'ACTIVE'"),
        ),
        Index(
            "uq_add_user_device_cnic_active",
            "zkt_device_id",
            "cnic_lookup_hash",
            unique=True,
            postgresql_where=text(
                "lifecycle_state = 'ACTIVE' AND cnic_lookup_hash IS NOT NULL "
                "AND identity_conflict_code IS NULL"
            ),
            sqlite_where=text(
                "lifecycle_state = 'ACTIVE' AND cnic_lookup_hash IS NOT NULL "
                "AND identity_conflict_code IS NULL"
            ),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_key: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    uid: Mapped[str] = mapped_column(String(40), index=True)
    user_id: Mapped[str] = mapped_column(String(100), index=True)
    machine_name_encrypted: Mapped[str | None] = mapped_column(Text)
    terminal_identity_fingerprint: Mapped[str | None] = mapped_column(String(64))
    terminal_state_fingerprint: Mapped[str | None] = mapped_column(String(64))
    display_name: Mapped[str] = mapped_column(String(255), index=True)
    cnic_encrypted: Mapped[str | None] = mapped_column(Text)
    cnic_lookup_hash: Mapped[str | None] = mapped_column(String(64), index=True)
    cnic_last4: Mapped[str | None] = mapped_column(String(4))
    identity_conflict_code: Mapped[str | None] = mapped_column(String(50), index=True)
    shift_worker: Mapped[bool] = mapped_column(Boolean, default=False)
    privilege: Mapped[int] = mapped_column(Integer, default=0, index=True)
    card: Mapped[int | None] = mapped_column(BigInteger)
    present: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    lifecycle_state: Mapped[str] = mapped_column(String(30), default="ACTIVE", index=True)
    source: Mapped[str] = mapped_column(String(40), default="DEVICE_SNAPSHOT", index=True)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    deleted_by: Mapped[str | None] = mapped_column(String(120))
    create_audit_id: Mapped[int | None] = mapped_column(ForeignKey("add_audit_events.id"))
    update_audit_id: Mapped[int | None] = mapped_column(ForeignKey("add_audit_events.id"))
    delete_audit_id: Mapped[int | None] = mapped_column(ForeignKey("add_audit_events.id"))
    current_command_id: Mapped[int | None] = mapped_column(ForeignKey("add_device_commands.id"))
    row_version: Mapped[int] = mapped_column(Integer, default=1)
    snapshot_id: Mapped[str | None] = mapped_column(String(100), index=True)
    snapshot_revision: Mapped[int | None] = mapped_column(Integer, index=True)
    observed_at: Mapped[datetime] = utc_column()
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class DeviceUserSnapshot(Base):
    __tablename__ = "add_device_user_snapshots"
    __table_args__ = (
        UniqueConstraint("zkt_device_id", "revision", name="uq_add_user_snapshot_revision"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    snapshot_id: Mapped[str] = mapped_column(String(100), index=True)
    revision: Mapped[int] = mapped_column(Integer)
    state_hash: Mapped[str] = mapped_column(String(64), index=True)
    complete: Mapped[bool] = mapped_column(Boolean, default=True)
    stable: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    reason: Mapped[str] = mapped_column(String(80), default="PERIODIC")
    user_count: Mapped[int] = mapped_column(Integer)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    observed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    received_at: Mapped[datetime] = utc_column()
    connector_boot_id: Mapped[str | None] = mapped_column(String(100))


class IdentityConflictResolution(Base):
    """Audited approval for one exact-CNIC terminal group.

    The terminal records remain independent.  This row only records that an
    administrator verified that the current, exact set of records belongs to
    one employee.  A deterministic group token makes the approval stale as
    soon as the ZKT membership changes.
    """

    __tablename__ = "add_identity_conflict_resolutions"
    __table_args__ = (
        Index(
            "uq_add_active_identity_resolution",
            "zkt_device_id",
            "cnic_lookup_hash",
            unique=True,
            postgresql_where=text("status = 'ACTIVE'"),
            sqlite_where=text("status = 'ACTIVE'"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    resolution_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    cnic_lookup_hash: Mapped[str] = mapped_column(String(64), index=True)
    group_token: Mapped[str] = mapped_column(String(64), index=True)
    member_device_user_ids: Mapped[list[int]] = mapped_column(JSON, default=list)
    resolution_type: Mapped[str] = mapped_column(String(80), index=True)
    classification: Mapped[str] = mapped_column(String(80), index=True)
    status: Mapped[str] = mapped_column(String(30), default="ACTIVE", index=True)
    reason: Mapped[str] = mapped_column(Text)
    idempotency_key: Mapped[str] = mapped_column(String(120), unique=True, index=True)
    created_by: Mapped[str] = mapped_column(String(120), index=True)
    revoked_by: Mapped[str | None] = mapped_column(String(120), index=True)
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()
    last_validated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)


class AttendanceEvent(Base):
    __tablename__ = "add_attendance_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    event_uid: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    device_user_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_device_users.id"), index=True
    )
    identity_resolution_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_identity_conflict_resolutions.id"), index=True
    )
    identity_snapshot_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_device_user_snapshots.id"), index=True
    )
    identity_terminal_fingerprint: Mapped[str | None] = mapped_column(String(64), index=True)
    identity_resolution_status: Mapped[str] = mapped_column(
        String(50), default="WAITING_FOR_SNAPSHOT", index=True
    )
    identity_resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    identity_repaired_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    identity_repair_reason: Mapped[str | None] = mapped_column(String(120))
    identity_checked_revision: Mapped[int | None] = mapped_column(Integer)
    identity_retry_after: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    manual_release_required: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", nullable=False, index=True
    )
    # Preserve capture-time CNIC evidence independently of later identity enrichment.
    captured_cnic_lookup_hash: Mapped[str | None] = mapped_column(String(64))
    device_serial: Mapped[str | None] = mapped_column(String(120), index=True)
    uid: Mapped[str | None] = mapped_column(String(40), index=True)
    user_id: Mapped[str] = mapped_column(String(100), index=True)
    display_name: Mapped[str | None] = mapped_column(String(255), index=True)
    cnic_encrypted: Mapped[str | None] = mapped_column(Text)
    cnic_lookup_hash: Mapped[str | None] = mapped_column(String(64), index=True)
    cnic_last4: Mapped[str | None] = mapped_column(String(4))
    device_event_time: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    captured_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    received_at: Mapped[datetime] = utc_column()
    source: Mapped[str] = mapped_column(String(40), index=True)
    status: Mapped[str | None] = mapped_column(String(40), index=True)
    punch: Mapped[str | None] = mapped_column(String(40), index=True)
    raw_punch: Mapped[bool] = mapped_column(Boolean, default=False)
    clock_drift_seconds: Mapped[float | None] = mapped_column(Float)
    clock_quality: Mapped[str] = mapped_column(String(40), default="UNKNOWN", index=True)
    boot_id: Mapped[str | None] = mapped_column(String(100), index=True)
    sequence: Mapped[int | None] = mapped_column(BigInteger)
    raw_event: Mapped[dict] = mapped_column(JSON, default=dict)
    # active_history: the check-in notification hook compares the prior value
    # to tell a first Oracle confirmation from a re-verification.
    ords_status: Mapped[str] = mapped_column(
        String(40), default="PENDING", index=True, active_history=True
    )
    oracle_confirmed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    oracle_confirmation_path: Mapped[str | None] = mapped_column(String(40), index=True)
    # ORDS status proves UID membership only.  These fields separately prove
    # the effective identity content and its downstream projection.
    effective_identity_revision_id: Mapped[int | None] = mapped_column(
        ForeignKey(
            "add_attendance_identity_revisions.id",
            name="fk_add_attendance_effective_identity_revision",
            use_alter=True,
        ),
        index=True,
    )
    identity_content_status: Mapped[str] = mapped_column(
        String(40), default="NOT_CHECKED", index=True
    )
    identity_content_confirmed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    identity_downstream_confirmed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )


Index(
    "ix_add_attendance_device_time_id",
    AttendanceEvent.zkt_device_id,
    AttendanceEvent.device_event_time,
    AttendanceEvent.id,
)
Index(
    "ix_add_attendance_release_queue",
    AttendanceEvent.zkt_device_id,
    AttendanceEvent.ords_status,
    AttendanceEvent.user_id,
    AttendanceEvent.device_event_time,
    AttendanceEvent.id,
    postgresql_where=text(
        "ords_status in ('BLOCKED_IDENTITY','QUARANTINED_IDENTITY_REUSE')"
    ),
    sqlite_where=text(
        "ords_status in ('BLOCKED_IDENTITY','QUARANTINED_IDENTITY_REUSE')"
    ),
)
Index(
    "ix_add_attendance_release_queue_status_date",
    AttendanceEvent.ords_status,
    AttendanceEvent.device_event_time,
    AttendanceEvent.id,
    postgresql_where=text(
        "ords_status in ('BLOCKED_IDENTITY','QUARANTINED_IDENTITY_REUSE')"
    ),
    sqlite_where=text(
        "ords_status in ('BLOCKED_IDENTITY','QUARANTINED_IDENTITY_REUSE')"
    ),
)
# Dashboard backlog reads (migration 20261105_0061_dashboard_indexes).
Index(
    "ix_add_attendance_held_received",
    AttendanceEvent.received_at,
    postgresql_include=["ords_status", "identity_content_status"],
    postgresql_where=text("ords_status IN ('BLOCKED_IDENTITY','QUARANTINED_IDENTITY_REUSE')"),
    sqlite_where=text("ords_status IN ('BLOCKED_IDENTITY','QUARANTINED_IDENTITY_REUSE')"),
)
Index(
    "ix_add_attendance_unacked_id",
    AttendanceEvent.id,
    postgresql_include=["ords_status"],
    postgresql_where=text("ords_status NOT IN ('ACKED','ACKED_CHECK')"),
    sqlite_where=text("ords_status NOT IN ('ACKED','ACKED_CHECK')"),
)


class ZktObservationReceipt(Base):
    """Immutable custody, independent of parsing, identity and Oracle success."""
    __tablename__ = "add_zkt_observation_receipts"
    __table_args__ = (
        UniqueConstraint("connector_id", "observation_id", "payload_digest",
                         name="uq_add_zkt_observation_receipt"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt_id: Mapped[str] = mapped_column(String(36), unique=True, default=lambda: str(uuid4()))
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    observation_id: Mapped[str] = mapped_column(String(64), index=True)
    payload_digest: Mapped[str] = mapped_column(String(64))
    raw_digest: Mapped[str | None] = mapped_column(String(64), index=True)
    terminal_serial: Mapped[str | None] = mapped_column(String(120))
    capture_epoch: Mapped[str | None] = mapped_column(String(32))
    capture_sequence: Mapped[int | None] = mapped_column(BigInteger)
    decoder_profile: Mapped[str | None] = mapped_column(String(80))
    decoder_version: Mapped[str | None] = mapped_column(String(40))
    protected_observation: Mapped[str] = mapped_column(Text)
    disposition: Mapped[str] = mapped_column(String(40))
    error_code: Mapped[str | None] = mapped_column(String(80))
    committed_at: Mapped[datetime] = utc_column()


class ZktCustodyWork(Base):
    """Derived processing obligation; never changes an immutable receipt."""
    __tablename__ = "add_zkt_custody_work"
    __table_args__ = (UniqueConstraint("source_manifest_id", name="uq_add_zkt_work_source_manifest"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    work_key: Mapped[str] = mapped_column(String(64), unique=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    source_manifest_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_record_manifest.id", name="fk_add_zkt_work_source_manifest")
    )
    kind: Mapped[str] = mapped_column(String(40))
    terminal_serial: Mapped[str | None] = mapped_column(String(120))
    capture_epoch: Mapped[str | None] = mapped_column(String(32))
    decoder_profile: Mapped[str | None] = mapped_column(String(80))
    decoder_version: Mapped[str | None] = mapped_column(String(40))
    expected_bytes: Mapped[int | None] = mapped_column(Integer)
    expected_digest: Mapped[str | None] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(40))
    reason_code: Mapped[str] = mapped_column(String(80))
    owner: Mapped[str] = mapped_column(String(60))
    evidence_revision: Mapped[int] = mapped_column(Integer, default=1)
    processed_revision: Mapped[int] = mapped_column(Integer, default=0)
    interpretation_version: Mapped[str | None] = mapped_column(String(80))
    attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    assembled_digest: Mapped[str | None] = mapped_column(String(64))
    assembled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


Index("ix_add_zkt_work_due", ZktCustodyWork.connector_id, ZktCustodyWork.next_attempt_at,
      ZktCustodyWork.id, postgresql_where=text("next_attempt_at is not null"),
      sqlite_where=text("next_attempt_at is not null"))
Index("ix_add_zkt_work_interpretation", ZktCustodyWork.connector_id,
      ZktCustodyWork.interpretation_version, ZktCustodyWork.id)
Index("ix_add_zkt_work_recent_live", ZktCustodyWork.connector_id,
      ZktCustodyWork.created_at, ZktCustodyWork.id,
      postgresql_where=text("next_attempt_at is not null and kind in ('LIVE_PACKET','LIVE_FRAME','PACKET_FRAGMENT')"),
      sqlite_where=text("next_attempt_at is not null and kind in ('LIVE_PACKET','LIVE_FRAME','PACKET_FRAGMENT')"))
Index("ix_add_zkt_work_revision_hold", ZktCustodyWork.connector_id,
      ZktCustodyWork.interpretation_version, ZktCustodyWork.created_at, ZktCustodyWork.id,
      postgresql_where=text("next_attempt_at is null and state != 'HELD_EXCEPTION' and "
                            "kind in ('LIVE_PACKET','LIVE_FRAME','PACKET_FRAGMENT','SOURCE_LEDGER','SOURCE_RECORD')"),
      sqlite_where=text("next_attempt_at is null and state != 'HELD_EXCEPTION' and "
                        "kind in ('LIVE_PACKET','LIVE_FRAME','PACKET_FRAGMENT','SOURCE_LEDGER','SOURCE_RECORD')"))


class ZktCustodySchedule(Base):
    """Committed fairness state, serialized by the connector row lock."""
    __tablename__ = "add_zkt_custody_schedule"
    __table_args__ = (CheckConstraint("priority_burst >= 0 and priority_burst <= 8",
                                     name="ck_add_zkt_custody_priority_burst"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), unique=True)
    priority_burst: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    updated_at: Mapped[datetime] = utc_column()


class ZktDerivedEvidence(Base):
    """Append-only decoder steps. No step constitutes profile or identity proof."""
    __tablename__ = "add_zkt_derived_evidence"
    __table_args__ = (
        UniqueConstraint("work_id", "interpretation_version", "input_fingerprint", "step_index",
                         name="uq_add_zkt_derived_step"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    work_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_custody_work.id"))
    interpretation_version: Mapped[str] = mapped_column(String(80))
    input_fingerprint: Mapped[str] = mapped_column(String(64))
    step_index: Mapped[int] = mapped_column(Integer)
    result: Mapped[str] = mapped_column(String(40))
    record_count: Mapped[int] = mapped_column(Integer)
    error_count: Mapped[int] = mapped_column(Integer)
    previous_digest: Mapped[str | None] = mapped_column(String(64))
    evidence_digest: Mapped[str] = mapped_column(String(64))
    protected_evidence: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = utc_column()


class ZktCustodyWorkReceipt(Base):
    """All received extents, including conflicting ones, retain their receipt."""
    __tablename__ = "add_zkt_custody_work_receipts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    work_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_custody_work.id"), index=True)
    receipt_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_observation_receipts.id"), unique=True)
    packet_offset: Mapped[int | None] = mapped_column(Integer)
    data_length: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[datetime] = utc_column()


class ZktOccurrenceAlias(Base):
    """Verified source coordinates; identical bytes at two ordinals stay distinct."""
    __tablename__ = "add_zkt_occurrence_aliases"
    __table_args__ = (
        UniqueConstraint("zkt_device_id", "source_epoch_id", "ordinal",
                         name="uq_add_zkt_occurrence_coordinates"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    occurrence_id: Mapped[str] = mapped_column(String(64), unique=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"))
    source_epoch_id: Mapped[int] = mapped_column(ForeignKey("add_terminal_source_epochs.id"))
    ordinal: Mapped[int] = mapped_column(Integer)
    manifest_id: Mapped[int] = mapped_column(ForeignKey("add_terminal_record_manifest.id"), unique=True)
    raw_digest: Mapped[str] = mapped_column(String(64))
    # This link preserves an existing event UID and Oracle key, if present.
    attendance_event_id: Mapped[int | None] = mapped_column(ForeignKey("add_attendance_events.id"))
    created_at: Mapped[datetime] = utc_column()


class ZktObservationLink(Base):
    """One observation may be bound to at most one proved source occurrence."""
    __tablename__ = "add_zkt_observation_links"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_observation_receipts.id"), unique=True)
    occurrence_alias_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_occurrence_aliases.id"), index=True)
    proof_kind: Mapped[str] = mapped_column(String(40))
    created_at: Mapped[datetime] = utc_column()


class ZktSourceCutover(Base):
    """Committed handoff boundary; never inferred from a firmware version."""
    __tablename__ = "add_zkt_source_cutovers"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), unique=True)
    source_epoch_id: Mapped[int] = mapped_column(ForeignKey("add_terminal_source_epochs.id"), index=True)
    first_new_ordinal: Mapped[int] = mapped_column(Integer)
    terminal_serial: Mapped[str] = mapped_column(String(120))
    model: Mapped[str] = mapped_column(String(120))
    record_size: Mapped[int] = mapped_column(Integer)
    authority_digest: Mapped[str] = mapped_column(String(64))
    protected_authority: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = utc_column()


class ZktLegacyHandoff(Base):
    """Receipt of a checked local legacy absence proof, separate from Oracle."""
    __tablename__ = "add_zkt_legacy_handoffs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), unique=True)
    cutover_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_source_cutovers.id"), unique=True)
    receipt_id: Mapped[str] = mapped_column(String(100), unique=True)
    evidence_digest: Mapped[str] = mapped_column(String(64))
    protected_evidence: Mapped[str] = mapped_column(Text)
    actor: Mapped[str] = mapped_column(String(120))
    idempotency_key: Mapped[str] = mapped_column(String(120))
    wake_cursor: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    wake_through: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    created_at: Mapped[datetime] = utc_column()


class ZktSourceAttendance(Base):
    """Derived attendance binding; original custody and aliases stay immutable."""
    __tablename__ = "add_zkt_source_attendance"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    occurrence_alias_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_occurrence_aliases.id"), unique=True)
    canonical_alias_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_occurrence_aliases.id"), index=True)
    cutover_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_source_cutovers.id"), index=True)
    work_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_custody_work.id"), unique=True)
    evidence_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_derived_evidence.id"), index=True)
    evidence_digest: Mapped[str] = mapped_column(String(64))
    attendance_event_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_events.id"), index=True)
    facts_digest: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = utc_column()


class AttendanceBatchReceipt(Base):
    """Durable acknowledgement boundary for one connector attendance batch.

    An ACK is sent only after this receipt, all item dispositions, attendance
    rows, and their Oracle outbox rows have committed in one transaction.
    """

    __tablename__ = "add_attendance_batch_receipts"
    __table_args__ = (
        UniqueConstraint(
            "connector_id",
            "batch_id",
            "payload_digest",
            "reported_digest_key",
            name="uq_add_attendance_batch_receipt_identity",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    batch_id: Mapped[str] = mapped_column(String(120), index=True)
    payload_digest: Mapped[str] = mapped_column(String(64), index=True)
    reported_payload_digest: Mapped[str | None] = mapped_column(String(128))
    reported_digest_key: Mapped[str] = mapped_column(String(64))
    outcome: Mapped[str] = mapped_column(String(50), index=True)
    item_count: Mapped[int] = mapped_column(Integer)
    accepted_count: Mapped[int] = mapped_column(Integer, default=0)
    duplicate_count: Mapped[int] = mapped_column(Integer, default=0)
    quarantined_count: Mapped[int] = mapped_column(Integer, default=0)
    observation_count: Mapped[int] = mapped_column(Integer, default=1)
    first_seen_at: Mapped[datetime] = utc_column()
    last_seen_at: Mapped[datetime] = utc_column()
    committed_at: Mapped[datetime] = utc_column()
    # Digest of the batch's events without the firmware's per-send
    # ``captured_at`` (attendance_batches.replay_content_digest). It is NULL on
    # receipts committed before it existed until a replay derives it from the
    # receipt's own preserved evidence, or "UNAVAILABLE" once that evidence
    # was read and could not be rebuilt exactly.
    content_digest: Mapped[str | None] = mapped_column(String(64))


class AttendanceBatchItem(Base):
    """Immutable per-input settlement, including encrypted poison evidence."""

    __tablename__ = "add_attendance_batch_items"
    __table_args__ = (
        UniqueConstraint("receipt_id", "item_index", name="uq_add_attendance_batch_item_index"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_batch_receipts.id"), index=True
    )
    item_index: Mapped[int] = mapped_column(Integer)
    disposition: Mapped[str] = mapped_column(String(30), index=True)
    event_uid: Mapped[str | None] = mapped_column(String(128), index=True)
    attendance_event_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_attendance_events.id"), index=True
    )
    payload_digest: Mapped[str] = mapped_column(String(64), index=True)
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    error_path: Mapped[str | None] = mapped_column(String(255))
    validation_summary: Mapped[list] = mapped_column(JSON, default=list)
    protected_payload: Mapped[str | None] = mapped_column(Text)
    review_state: Mapped[str] = mapped_column(String(30), default="NOT_REQUIRED", index=True)
    reviewed_by: Mapped[str | None] = mapped_column(String(120), index=True)
    review_reason: Mapped[str | None] = mapped_column(Text)
    review_idempotency_key: Mapped[str | None] = mapped_column(String(120), unique=True, index=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()


class HistoricalCurrentIdentityResolution(Base):
    __tablename__ = "add_historical_current_identity_resolutions"
    __table_args__ = (
        UniqueConstraint(
            "zkt_device_id",
            "group_token",
            name="uq_add_historical_current_identity_group",
        ),
        UniqueConstraint(
            "zkt_device_id",
            "idempotency_key",
            name="uq_add_historical_current_identity_idempotency",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    resolution_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    device_user_id: Mapped[int] = mapped_column(ForeignKey("add_device_users.id"), index=True)
    group_token: Mapped[str] = mapped_column(String(64), index=True)
    source_user_id: Mapped[str] = mapped_column(String(100), index=True)
    source_uid: Mapped[str] = mapped_column(String(40), default="")
    source_cnic_lookup_hash: Mapped[str] = mapped_column(String(64))
    verified_employee_name: Mapped[str] = mapped_column(String(255))
    event_count: Mapped[int] = mapped_column(Integer)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    reason: Mapped[str] = mapped_column(Text)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = utc_column()


class DeviceCommand(Base):
    __tablename__ = "add_device_commands"
    __table_args__ = (
        UniqueConstraint("connector_id", "idempotency_key", name="uq_add_command_idempotency"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    command_id: Mapped[str] = mapped_column(String(100), unique=True, index=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    command_type: Mapped[str] = mapped_column(String(80), index=True)
    payload_encrypted: Mapped[str] = mapped_column(Text)
    expected_state_encrypted: Mapped[str] = mapped_column(Text)
    desired_state_encrypted: Mapped[str] = mapped_column(Text)
    payload_summary: Mapped[dict] = mapped_column(JSON, default=dict)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    status: Mapped[str] = mapped_column(String(40), default="QUEUED", index=True)
    actor: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = utc_column()
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    dispatched_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    acknowledged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    result: Mapped[dict] = mapped_column(JSON, default=dict)
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    error_message: Mapped[str | None] = mapped_column(Text)


class DeviceCommandEvent(Base):
    __tablename__ = "add_device_command_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    command_id: Mapped[int] = mapped_column(ForeignKey("add_device_commands.id"), index=True)
    status: Mapped[str] = mapped_column(String(40), index=True)
    details: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = utc_column()


class ConnectorCommKeyState(Base):
    __tablename__ = "add_connector_comm_key_states"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(
        ForeignKey("add_connectors.id"), unique=True, index=True
    )
    applied_secret_encrypted: Mapped[str | None] = mapped_column(Text)
    pending_secret_encrypted: Mapped[str | None] = mapped_column(Text)
    applied_revision: Mapped[int] = mapped_column(Integer, default=0)
    desired_revision: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(String(40), default="UNKNOWN", index=True)
    mode: Mapped[str | None] = mapped_column(String(40))
    expected_terminal_serial: Mapped[str | None] = mapped_column(String(120))
    last_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    updated_by: Mapped[str | None] = mapped_column(String(120))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class CommKeyOperation(Base):
    __tablename__ = "add_comm_key_operations"
    __table_args__ = (
        UniqueConstraint(
            "connector_id", "idempotency_key", name="uq_add_comm_key_operation_idempotency"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    operation_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    command_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_device_commands.id"), unique=True, index=True
    )
    mode: Mapped[str] = mapped_column(String(40), index=True)
    requested_revision: Mapped[int] = mapped_column(Integer)
    expected_terminal_serial: Mapped[str] = mapped_column(String(120))
    status: Mapped[str] = mapped_column(String(40), default="QUEUED", index=True)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    reason: Mapped[str] = mapped_column(Text)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class UserDeletionJob(Base):
    __tablename__ = "add_user_deletion_jobs"
    __table_args__ = (
        UniqueConstraint(
            "connector_id",
            "idempotency_key",
            name="uq_add_user_deletion_job_idempotency",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    reason: Mapped[str] = mapped_column(Text)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    request_digest: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(40), default="QUEUED", index=True)
    requested_count: Mapped[int] = mapped_column(Integer)
    succeeded_count: Mapped[int] = mapped_column(Integer, default=0)
    failed_count: Mapped[int] = mapped_column(Integer, default=0)
    canceled_count: Mapped[int] = mapped_column(Integer, default=0)
    expired_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = utc_column()
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


class UserDeletionItem(Base):
    __tablename__ = "add_user_deletion_items"
    __table_args__ = (
        UniqueConstraint("job_id", "user_key", name="uq_add_user_deletion_item_user"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_user_deletion_jobs.id"), index=True)
    device_user_id: Mapped[int] = mapped_column(ForeignKey("add_device_users.id"), index=True)
    user_key: Mapped[str] = mapped_column(String(36))
    uid: Mapped[str] = mapped_column(String(40))
    user_id: Mapped[str] = mapped_column(String(100))
    display_name_encrypted: Mapped[str] = mapped_column(Text)
    expected_row_version: Mapped[int] = mapped_column(Integer)
    expected_identity_fingerprint: Mapped[str | None] = mapped_column(String(64))
    expected_state_fingerprint: Mapped[str | None] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(40), default="PENDING", index=True)
    current_command_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_device_commands.id"), index=True
    )
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    error_message: Mapped[str | None] = mapped_column(Text)
    result: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = utc_column()
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


class TemporaryAdminLease(Base):
    __tablename__ = "add_temporary_admin_leases"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    lease_id: Mapped[str] = mapped_column(String(100), unique=True, index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    device_user_id: Mapped[int] = mapped_column(ForeignKey("add_device_users.id"), index=True)
    state: Mapped[str] = mapped_column(String(40), index=True)
    original_privilege: Mapped[int] = mapped_column(Integer, default=0)
    grant_command_id: Mapped[int | None] = mapped_column(ForeignKey("add_device_commands.id"))
    revoke_command_id: Mapped[int | None] = mapped_column(ForeignKey("add_device_commands.id"))
    requested_at: Mapped[datetime] = utc_column()
    granted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error: Mapped[str | None] = mapped_column(Text)
    updated_at: Mapped[datetime] = utc_column()


class DeviceTelemetry(Base):
    __tablename__ = "add_device_telemetry"
    # Time-window reads for one ESP (reset history, rollback evidence, peer
    # resets) without scanning its whole 30-day retention.
    __table_args__ = (
        Index("ix_add_device_telemetry_connector_created", "connector_id", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    boot_id: Mapped[str | None] = mapped_column(String(100), index=True)
    sequence: Mapped[int | None] = mapped_column(BigInteger)
    rssi: Mapped[int | None] = mapped_column(Integer)
    free_heap: Mapped[int | None] = mapped_column(Integer)
    uptime_seconds: Mapped[int | None] = mapped_column(BigInteger)
    outbox_depth: Mapped[int] = mapped_column(Integer, default=0)
    current_activity: Mapped[str | None] = mapped_column(String(80))
    led_state: Mapped[str | None] = mapped_column(String(80))
    payload: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = utc_column()


class DeviceLog(Base):
    __tablename__ = "add_device_logs"
    __table_args__ = (
        UniqueConstraint("connector_id", "boot_id", "sequence", name="uq_add_log_sequence"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    boot_id: Mapped[str] = mapped_column(String(100), index=True)
    sequence: Mapped[int] = mapped_column(BigInteger)
    level: Mapped[str] = mapped_column(String(20), index=True)
    subsystem: Mapped[str] = mapped_column(String(80), index=True)
    code: Mapped[str | None] = mapped_column(String(120), index=True)
    message: Mapped[str] = mapped_column(Text)
    context: Mapped[dict] = mapped_column(JSON, default=dict)
    device_time: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    received_at: Mapped[datetime] = utc_column()


class DeviceAlert(Base):
    __tablename__ = "add_device_alerts"
    __table_args__ = (
        Index(
            "uq_add_open_alert_connector_code",
            "connector_id",
            "code",
            unique=True,
            postgresql_where=text("state = 'OPEN'"),
            sqlite_where=text("state = 'OPEN'"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    code: Mapped[str] = mapped_column(String(120), index=True)
    severity: Mapped[str] = mapped_column(String(20), index=True)
    state: Mapped[str] = mapped_column(String(30), default="OPEN", index=True)
    message: Mapped[str] = mapped_column(Text)
    details: Mapped[dict] = mapped_column(JSON, default=dict)
    first_seen_at: Mapped[datetime] = utc_column()
    last_seen_at: Mapped[datetime] = utc_column()
    acknowledged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class DeviceConnectionEvent(Base):
    __tablename__ = "add_device_connection_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int | None] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    from_state: Mapped[str | None] = mapped_column(String(40), index=True)
    to_state: Mapped[str] = mapped_column(String(40), index=True)
    reason: Mapped[str | None] = mapped_column(String(160))
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0)
    consecutive_successes: Mapped[int] = mapped_column(Integer, default=0)
    flap_count_15m: Mapped[int] = mapped_column(Integer, default=0)
    observed_at: Mapped[datetime] = utc_column()


class AdminSession(Base):
    __tablename__ = "add_admin_sessions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    username: Mapped[str] = mapped_column(String(120), index=True)
    csrf_token: Mapped[str] = mapped_column(String(120))
    ip_address: Mapped[str | None] = mapped_column(String(100))
    user_agent: Mapped[str | None] = mapped_column(String(500))
    created_at: Mapped[datetime] = utc_column()
    last_seen_at: Mapped[datetime] = utc_column()
    absolute_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    last_step_up_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)


class AuditEvent(Base):
    __tablename__ = "add_audit_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    action: Mapped[str] = mapped_column(String(120), index=True)
    target_type: Mapped[str] = mapped_column(String(80), index=True)
    target_id: Mapped[str | None] = mapped_column(String(120), index=True)
    request_id: Mapped[str | None] = mapped_column(String(120), index=True)
    ip_address: Mapped[str | None] = mapped_column(String(100))
    before: Mapped[dict] = mapped_column(JSON, default=dict)
    after: Mapped[dict] = mapped_column(JSON, default=dict)
    outcome: Mapped[str] = mapped_column(String(40), index=True)
    previous_hash: Mapped[str | None] = mapped_column(String(64))
    row_hash: Mapped[str] = mapped_column(String(64), index=True)
    created_at: Mapped[datetime] = utc_column()


class AuditChainHead(Base):
    """Singleton row locked before every shared audit-chain append."""

    __tablename__ = "add_audit_chain_head"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    last_audit_event_id: Mapped[int | None] = mapped_column(ForeignKey("add_audit_events.id"))
    last_hash: Mapped[str | None] = mapped_column(String(64))
    updated_at: Mapped[datetime] = utc_column()


class OrdsOutbox(Base):
    __tablename__ = "add_ords_outbox"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    attendance_event_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_attendance_events.id"), unique=True, index=True
    )
    delivery_type: Mapped[str] = mapped_column(String(30), default="LIVE", index=True)
    status: Mapped[str] = mapped_column(String(40), default="PENDING", index=True)
    payload_hash: Mapped[str | None] = mapped_column(String(64))
    attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    acknowledged_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_http_status: Mapped[int | None] = mapped_column(Integer)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class ZktOracleIntent(Base):
    """Sticky ADD-owned route for a new canonical journal occurrence."""
    __tablename__ = "add_zkt_oracle_intents"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    outbox_id: Mapped[int] = mapped_column(ForeignKey("add_ords_outbox.id"), unique=True)
    attendance_event_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_events.id"), unique=True)
    occurrence_alias_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_occurrence_aliases.id"), unique=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    verification_scope: Mapped[str] = mapped_column(String(80), nullable=False,
        default="ORACLE_RAW_DAY_TIMES_V2", server_default="ORACLE_RAW_DAY_TIMES_V2")
    payload_digest: Mapped[str | None] = mapped_column(String(64))
    protected_payload: Mapped[str | None] = mapped_column(Text)
    protected_check: Mapped[str | None] = mapped_column(Text)
    prepared_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    post_attempts: Mapped[int] = mapped_column(Integer, default=0)
    last_post_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()


class ZktOracleContentReceipt(Base):
    """Retained, explicitly scoped Oracle proof, separate from device UID claims."""
    __tablename__ = "add_zkt_oracle_content_receipts"
    __table_args__ = (
        UniqueConstraint("intent_id", "payload_digest", "content_token", name="uq_add_zkt_oracle_content"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt_id: Mapped[str] = mapped_column(String(36), unique=True, default=lambda: str(uuid4()))
    intent_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_oracle_intents.id"), index=True)
    event_uid: Mapped[str] = mapped_column(String(64), index=True)
    payload_digest: Mapped[str] = mapped_column(String(64))
    request_digest: Mapped[str] = mapped_column(String(64))
    verification_scope: Mapped[str] = mapped_column(String(80))
    content_token: Mapped[str] = mapped_column(String(64))
    claim_attempt: Mapped[int] = mapped_column(Integer)
    verified_at: Mapped[datetime] = utc_column()


class ZktOracleMembershipReceipt(Base):
    """Experimental UID membership only; never raw content or day-time proof."""
    __tablename__ = "add_zkt_oracle_membership_receipts"
    __table_args__ = (UniqueConstraint("intent_id", "payload_digest", name="uq_add_zkt_oracle_membership"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt_id: Mapped[str] = mapped_column(String(36), unique=True, default=lambda: str(uuid4()))
    intent_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_oracle_intents.id"))
    event_uid: Mapped[str] = mapped_column(String(64), index=True)
    payload_digest: Mapped[str] = mapped_column(String(64))
    request_digest: Mapped[str] = mapped_column(String(64))
    response_digest: Mapped[str] = mapped_column(String(64))
    verification_scope: Mapped[str] = mapped_column(String(80))
    claim_attempt: Mapped[int] = mapped_column(Integer)
    verified_at: Mapped[datetime] = utc_column()


class AttendanceDeliverySweep(Base):
    """Durable progress and health record for the historical ORDS drain.

    The sweep is intentionally a singleton.  Its cursor is advisory telemetry;
    unresolved rows are always selected by event id so a row that becomes
    provable after a later identity snapshot cannot be skipped.
    """

    __tablename__ = "add_attendance_delivery_sweeps"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    state: Mapped[str] = mapped_column(String(30), default="IDLE", index=True)
    lease_owner: Mapped[str | None] = mapped_column(String(120), index=True)
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    last_event_id: Mapped[int | None] = mapped_column(Integer, index=True)
    pages: Mapped[int] = mapped_column(Integer, default=0)
    scanned_count: Mapped[int] = mapped_column(Integer, default=0)
    repaired_count: Mapped[int] = mapped_column(Integer, default=0)
    outbox_created_count: Mapped[int] = mapped_column(Integer, default=0)
    unresolved_count: Mapped[int] = mapped_column(Integer, default=0)
    quarantined_count: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str | None] = mapped_column(Text)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


class AttendanceRecoveryJob(Base):
    """Durable, auditable operator recovery batch.

    Recovery jobs never rewrite source evidence.  They freeze a candidate
    digest, then revalidate each item immediately before the requested action
    so a long-running batch cannot act on stale attendance state.
    """

    __tablename__ = "add_attendance_recovery_jobs"
    __table_args__ = (
        UniqueConstraint(
            "idempotency_key", name="uq_add_attendance_recovery_job_idempotency"
        ),
        Index(
            "ix_add_attendance_recovery_jobs_status_updated",
            "status",
            "updated_at",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    action: Mapped[str] = mapped_column(String(50), index=True)
    status: Mapped[str] = mapped_column(String(40), default="QUEUED", index=True)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    reason: Mapped[str] = mapped_column(Text)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    scope: Mapped[dict] = mapped_column(JSON, default=dict)
    candidate_digest: Mapped[str] = mapped_column(String(64), index=True)
    preview_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    lease_owner: Mapped[str | None] = mapped_column(String(120), index=True)
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    cursor: Mapped[int] = mapped_column(Integer, default=0)
    requested_count: Mapped[int] = mapped_column(Integer, default=0)
    eligible_count: Mapped[int] = mapped_column(Integer, default=0)
    excluded_count: Mapped[int] = mapped_column(Integer, default=0)
    identity_held_count: Mapped[int] = mapped_column(Integer, default=0)
    review_count: Mapped[int] = mapped_column(Integer, default=0)
    succeeded_count: Mapped[int] = mapped_column(Integer, default=0)
    failed_count: Mapped[int] = mapped_column(Integer, default=0)
    skipped_count: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = utc_column()
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


class AttendanceRecoveryItem(Base):
    """One frozen recovery candidate and its immutable outcome."""

    __tablename__ = "add_attendance_recovery_items"
    __table_args__ = (
        UniqueConstraint(
            "job_id",
            "source_kind",
            "source_ref",
            name="uq_add_attendance_recovery_item_source",
        ),
        Index(
            "ix_add_attendance_recovery_items_job_status",
            "job_id",
            "status",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    item_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    job_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_recovery_jobs.id"), index=True
    )
    source_kind: Mapped[str] = mapped_column(String(40), index=True)
    source_ref: Mapped[str] = mapped_column(String(160), index=True)
    connector_id: Mapped[int | None] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    attendance_event_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_attendance_events.id"), index=True
    )
    manifest_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_record_manifest.id"), index=True
    )
    hikvision_evidence_id: Mapped[int | None] = mapped_column(index=True)
    expected_state_digest: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(40), default="PENDING", index=True)
    lane: Mapped[str] = mapped_column(String(40), index=True)
    outcome: Mapped[str | None] = mapped_column(String(80), index=True)
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    error_message: Mapped[str | None] = mapped_column(Text)
    attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    corrected_device_time: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    result: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = utc_column()
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


class AttendanceSourceCorrection(Base):
    """Append-only timestamp correction lineage for a source exception."""

    __tablename__ = "add_attendance_source_corrections"
    __table_args__ = (
        UniqueConstraint(
            "source_kind",
            "source_ref",
            "correction_version",
            name="uq_add_attendance_source_correction_version",
        ),
        UniqueConstraint(
            "idempotency_key", name="uq_add_attendance_source_correction_idempotency"
        ),
        Index(
            "ix_add_att_src_corr_derived_event",
            "derived_attendance_event_id",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    correction_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    source_kind: Mapped[str] = mapped_column(String(40), index=True)
    source_ref: Mapped[str] = mapped_column(String(160), index=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    manifest_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_record_manifest.id"), index=True
    )
    hikvision_evidence_id: Mapped[int | None] = mapped_column(index=True)
    original_digest: Mapped[str] = mapped_column(String(64), index=True)
    correction_version: Mapped[int] = mapped_column(Integer, default=1)
    corrected_device_time: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(String(40), default="CREATED", index=True)
    derived_event_uid: Mapped[str | None] = mapped_column(String(128), index=True)
    derived_attendance_event_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_attendance_events.id")
    )
    actor: Mapped[str] = mapped_column(String(120), index=True)
    reason: Mapped[str] = mapped_column(Text)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class OracleReceipt(Base):
    __tablename__ = "add_oracle_receipts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    event_uid: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    attendance_event_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_attendance_events.id"), unique=True, index=True
    )
    confirmation_path: Mapped[str] = mapped_column(String(40), index=True)
    oracle_observed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    first_received_at: Mapped[datetime] = utc_column()
    last_received_at: Mapped[datetime] = utc_column()
    observation_count: Mapped[int] = mapped_column(Integer, default=1)


class ReconciliationJob(Base):
    __tablename__ = "add_reconciliation_jobs"
    __table_args__ = (
        UniqueConstraint(
            "connector_id",
            "idempotency_key",
            name="uq_add_reconciliation_job_idempotency",
        ),
        Index(
            "uq_add_reconciliation_active_connector",
            "connector_id",
            unique=True,
            postgresql_where=text("status not in ('COMPLETED','CANCELLED','FAILED','INVALIDATED')"),
            sqlite_where=text("status not in ('COMPLETED','CANCELLED','FAILED','INVALIDATED')"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    mode: Mapped[str] = mapped_column(String(40), default="FULL_HISTORY_BASELINE", index=True)
    status: Mapped[str] = mapped_column(String(40), default="QUEUED", index=True)
    phase: Mapped[str] = mapped_column(String(50), default="PREFLIGHT", index=True)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    reason: Mapped[str] = mapped_column(Text)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    request_digest: Mapped[str] = mapped_column(String(64))
    operation_id: Mapped[str | None] = mapped_column(String(36), index=True)
    recovery_parent_job_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_reconciliation_jobs.id"), index=True
    )
    source_epoch_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_source_epochs.id"), index=True
    )
    terminal_serial: Mapped[str | None] = mapped_column(String(120), index=True)
    terminal_generation: Mapped[int] = mapped_column(Integer, default=1)
    firmware_version: Mapped[str | None] = mapped_column(String(80))
    identity_snapshot_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_device_user_snapshots.id"), index=True
    )
    cutoff_count: Mapped[int | None] = mapped_column(Integer)
    latest_terminal_count: Mapped[int | None] = mapped_column(Integer)
    record_size: Mapped[int | None] = mapped_column(Integer)
    source_total_bytes: Mapped[int | None] = mapped_column(BigInteger)
    committed_next_ordinal: Mapped[int] = mapped_column(Integer, default=0)
    scanned_count: Mapped[int] = mapped_column(Integer, default=0)
    add_durable_count: Mapped[int] = mapped_column(Integer, default=0)
    already_present_count: Mapped[int] = mapped_column(Integer, default=0)
    terminal_duplicate_count: Mapped[int] = mapped_column(Integer, default=0)
    blocked_identity_count: Mapped[int] = mapped_column(Integer, default=0)
    quarantined_count: Mapped[int] = mapped_column(Integer, default=0)
    raw_preserved_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    ords_target_count: Mapped[int] = mapped_column(Integer, default=0)
    ords_confirmed_count: Mapped[int] = mapped_column(Integer, default=0)
    ords_pending_count: Mapped[int] = mapped_column(Integer, default=0)
    ords_review_count: Mapped[int] = mapped_column(Integer, default=0)
    retry_count: Mapped[int] = mapped_column(Integer, default=0)
    auto_retry_count: Mapped[int] = mapped_column(Integer, default=0)
    completion_outcome: Mapped[str | None] = mapped_column(String(80), index=True)
    review_required: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    first_anchor_digest: Mapped[str | None] = mapped_column(String(64))
    last_chain_digest: Mapped[str | None] = mapped_column(String(64))
    wait_reason: Mapped[str | None] = mapped_column(String(160), index=True)
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    error_message: Mapped[str | None] = mapped_column(Text)
    capture_certificate: Mapped[dict] = mapped_column(JSON, default=dict)
    oracle_certificate: Mapped[dict] = mapped_column(JSON, default=dict)
    requested_at: Mapped[datetime] = utc_column()
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    capture_certified_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    oracle_certified_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_progress_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    next_retry_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    active_assignment_id: Mapped[str | None] = mapped_column(String(36), index=True)
    credit_start_ordinal: Mapped[int | None] = mapped_column(Integer)
    credit_end_ordinal: Mapped[int | None] = mapped_column(Integer)
    credit_committed_through: Mapped[int | None] = mapped_column(Integer)
    assignment_granted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    assignment_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    assignment_accepted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    assignment_heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()
    # Hidden from the dashboards; the job's evidence stays readable by every check.
    archived_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    archived_by: Mapped[str | None] = mapped_column(String(120))


class TerminalSourceEpoch(Base):
    """An immutable interpretation of one terminal's ordinal source history."""

    __tablename__ = "add_terminal_source_epochs"
    __table_args__ = (
        UniqueConstraint(
            "zkt_device_id",
            "terminal_generation",
            "sequence",
            name="uq_add_terminal_source_epoch_sequence",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    epoch_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    terminal_generation: Mapped[int] = mapped_column(Integer, index=True)
    sequence: Mapped[int] = mapped_column(Integer)
    state: Mapped[str] = mapped_column(String(40), default="ACTIVE", index=True)
    parent_epoch_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_source_epochs.id"), index=True
    )
    activated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    superseded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class ReconciliationDivergence(Base):
    """Encrypted, immutable evidence for a source ordinal that changed."""

    __tablename__ = "add_reconciliation_divergences"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    divergence_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    job_id: Mapped[int] = mapped_column(ForeignKey("add_reconciliation_jobs.id"), index=True)
    source_epoch_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_source_epochs.id"), index=True
    )
    ordinal: Mapped[int] = mapped_column(Integer, index=True)
    state: Mapped[str] = mapped_column(String(40), default="OBSERVED", index=True)
    old_raw_digest: Mapped[str] = mapped_column(String(64), index=True)
    new_raw_digest: Mapped[str] = mapped_column(String(64), index=True)
    old_disposition: Mapped[str | None] = mapped_column(String(50))
    new_disposition: Mapped[str | None] = mapped_column(String(50))
    protected_new_raw_record: Mapped[str | None] = mapped_column(Text)
    observations: Mapped[list] = mapped_column(JSON, default=list)
    next_probe_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class ReconciliationChunk(Base):
    __tablename__ = "add_reconciliation_chunks"
    __table_args__ = (
        UniqueConstraint(
            "job_id", "generation", "sequence", name="uq_add_reconcile_chunk_sequence"
        ),
        UniqueConstraint(
            "job_id",
            "generation",
            "start_ordinal",
            name="uq_add_reconcile_chunk_start",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_reconciliation_jobs.id"), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    sequence: Mapped[int] = mapped_column(Integer)
    start_ordinal: Mapped[int] = mapped_column(Integer)
    end_ordinal: Mapped[int] = mapped_column(Integer)
    record_count: Mapped[int] = mapped_column(Integer)
    chunk_digest: Mapped[str] = mapped_column(String(64), index=True)
    previous_chain_digest: Mapped[str | None] = mapped_column(String(64))
    resulting_chain_digest: Mapped[str] = mapped_column(String(64), index=True)
    accepted_count: Mapped[int] = mapped_column(Integer, default=0)
    already_present_count: Mapped[int] = mapped_column(Integer, default=0)
    blocked_identity_count: Mapped[int] = mapped_column(Integer, default=0)
    quarantined_count: Mapped[int] = mapped_column(Integer, default=0)
    raw_preserved_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    committed_at: Mapped[datetime] = utc_column()


class TerminalRecordManifest(Base):
    __tablename__ = "add_terminal_record_manifest"
    __table_args__ = (
        UniqueConstraint("job_id", "generation", "ordinal", name="uq_add_terminal_record_ordinal"),
        Index(
            "uq_add_terminal_source_ordinal",
            "zkt_device_id",
            "generation",
            "source_epoch_id",
            "ordinal",
            unique=True,
            postgresql_where=text("canonical_source = true"),
            sqlite_where=text("canonical_source = 1"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int | None] = mapped_column(ForeignKey("add_reconciliation_jobs.id"), index=True)
    chunk_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_reconciliation_chunks.id"), index=True
    )
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    terminal_serial: Mapped[str] = mapped_column(String(120), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    source_epoch_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_source_epochs.id"), index=True
    )
    ordinal: Mapped[int] = mapped_column(Integer)
    source_kind: Mapped[str] = mapped_column(String(30), default="BASELINE", index=True)
    canonical_source: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    record_size: Mapped[int | None] = mapped_column(Integer)
    raw_record_digest: Mapped[str] = mapped_column(String(64), index=True)
    terminal_record_key: Mapped[str] = mapped_column(String(64), index=True)
    occurrence_index: Mapped[int] = mapped_column(Integer, default=1)
    attendance_event_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_attendance_events.id"), index=True
    )
    disposition: Mapped[str] = mapped_column(String(50), index=True)
    protected_raw_record: Mapped[str | None] = mapped_column(Text)
    declared_disposition: Mapped[str | None] = mapped_column(String(50))
    interpretation_version: Mapped[str | None] = mapped_column(String(80))
    protected_source_claim: Mapped[str | None] = mapped_column(Text)
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    raw_timestamp: Mapped[int | None] = mapped_column(BigInteger)
    observed_uid: Mapped[str | None] = mapped_column(String(40), index=True)
    observed_user_id: Mapped[str | None] = mapped_column(String(100), index=True)
    created_at: Mapped[datetime] = utc_column()


class SourceTailChunk(Base):
    __tablename__ = "add_source_tail_chunks"
    __table_args__ = (
        UniqueConstraint(
            "coverage_id", "generation", "start_ordinal", name="uq_add_source_tail_start"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    coverage_id: Mapped[int] = mapped_column(
        ForeignKey("add_reconciliation_coverage.id"), index=True
    )
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    start_ordinal: Mapped[int] = mapped_column(Integer)
    end_ordinal: Mapped[int] = mapped_column(Integer)
    latest_terminal_count: Mapped[int] = mapped_column(Integer)
    record_count: Mapped[int] = mapped_column(Integer)
    chunk_digest: Mapped[str] = mapped_column(String(64), index=True)
    previous_chain_digest: Mapped[str] = mapped_column(String(64))
    resulting_chain_digest: Mapped[str] = mapped_column(String(64), index=True)
    event_count: Mapped[int] = mapped_column(Integer, default=0)
    blocked_identity_count: Mapped[int] = mapped_column(Integer, default=0)
    exception_count: Mapped[int] = mapped_column(Integer, default=0)
    raw_preserved_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    committed_at: Mapped[datetime] = utc_column()


class TerminalRecordReview(Base):
    __tablename__ = "add_terminal_record_reviews"
    __table_args__ = (
        UniqueConstraint(
            "manifest_id", "idempotency_key", name="uq_add_terminal_record_review_request"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    review_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    manifest_id: Mapped[int] = mapped_column(
        ForeignKey("add_terminal_record_manifest.id"), index=True
    )
    state: Mapped[str] = mapped_column(String(30), default="REVIEWED", index=True)
    reason: Mapped[str] = mapped_column(Text)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = utc_column()


class ReconciliationCoverage(Base):
    __tablename__ = "add_reconciliation_coverage"
    __table_args__ = (
        Index(
            "uq_add_reconciliation_active_coverage",
            "zkt_device_id",
            unique=True,
            postgresql_where=text("active = true"),
            sqlite_where=text("active = 1"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    coverage_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_reconciliation_jobs.id"), index=True)
    source_epoch_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_terminal_source_epochs.id"), index=True
    )
    terminal_serial: Mapped[str] = mapped_column(String(120), index=True)
    terminal_generation: Mapped[int] = mapped_column(Integer)
    certified_source_cursor: Mapped[int] = mapped_column(Integer)
    source_chain_digest: Mapped[str] = mapped_column(String(64))
    source_committed_cursor: Mapped[int] = mapped_column(Integer, default=0)
    source_committed_chain_digest: Mapped[str] = mapped_column(String(64), default="0" * 64)
    tail_exception_count: Mapped[int] = mapped_column(Integer, default=0)
    raw_preserved_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    tail_last_committed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    capture_state: Mapped[str] = mapped_column(String(50), index=True)
    oracle_state: Mapped[str] = mapped_column(String(50), index=True)
    capture_evidence: Mapped[dict] = mapped_column(JSON, default=dict)
    oracle_evidence: Mapped[dict] = mapped_column(JSON, default=dict)
    active: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    invalidated_reason: Mapped[str | None] = mapped_column(String(160))
    captured_at: Mapped[datetime] = utc_column()
    oracle_certified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    invalidated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


class ReconciliationEvent(Base):
    __tablename__ = "add_reconciliation_events"
    __table_args__ = (
        UniqueConstraint(
            "job_id",
            "idempotency_key",
            name="uq_add_reconciliation_event_idempotency",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_reconciliation_jobs.id"), index=True)
    state: Mapped[str] = mapped_column(String(50), index=True)
    idempotency_key: Mapped[str | None] = mapped_column(String(120), index=True)
    details: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = utc_column()


class IdentityTombstone(Base):
    __tablename__ = "add_identity_tombstones"
    __table_args__ = (
        UniqueConstraint(
            "zkt_device_id", "user_id", "device_user_id", name="uq_add_identity_tombstone"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    device_user_id: Mapped[int] = mapped_column(ForeignKey("add_device_users.id"), index=True)
    device_serial: Mapped[str | None] = mapped_column(String(120), index=True)
    uid: Mapped[str] = mapped_column(String(40), index=True)
    user_id: Mapped[str] = mapped_column(String(100), index=True)
    display_name_encrypted: Mapped[str] = mapped_column(Text)
    cnic_encrypted: Mapped[str | None] = mapped_column(Text)
    cnic_lookup_hash: Mapped[str | None] = mapped_column(String(64), index=True)
    cnic_last4: Mapped[str | None] = mapped_column(String(4))
    shift_worker: Mapped[bool] = mapped_column(Boolean, default=False)
    privilege: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = utc_column()


class AttendanceRepairJob(Base):
    """Durable terminal-scoped employee attendance repair workflow."""

    __tablename__ = "add_attendance_repair_jobs"
    __table_args__ = (
        UniqueConstraint(
            "connector_id",
            "idempotency_key",
            name="uq_add_attendance_repair_job_idempotency",
        ),
        Index(
            "uq_add_attendance_repair_active_connector",
            "connector_id",
            unique=True,
            postgresql_where=text(
                "status not in ('COMPLETED','COMPLETED_WITH_ATTENTION','CANCELLED')"
            ),
            sqlite_where=text("status not in ('COMPLETED','COMPLETED_WITH_ATTENTION','CANCELLED')"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"), index=True)
    actor: Mapped[str] = mapped_column(String(120), index=True)
    reason: Mapped[str | None] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(40), default="PREPARING_SOURCE", index=True)
    phase: Mapped[str] = mapped_column(String(50), default="SOURCE_PREFLIGHT", index=True)
    idempotency_key: Mapped[str] = mapped_column(String(120))
    request_digest: Mapped[str] = mapped_column(String(64), index=True)
    workflow_version: Mapped[str] = mapped_column(
        String(30), default="LEGACY_COHORT_V1", index=True
    )
    selection_mode: Mapped[str] = mapped_column(String(30), default="COHORT", index=True)
    selection_manifest_digest: Mapped[str | None] = mapped_column(String(64), index=True)
    selection_filters: Mapped[dict | None] = mapped_column(JSON)
    selection_exclusion_manifest_digest: Mapped[str | None] = mapped_column(String(64))
    candidate_membership_digest: Mapped[str | None] = mapped_column(String(64))
    candidate_source_certificate_digest: Mapped[str | None] = mapped_column(String(64))
    release_target_user_id: Mapped[str | None] = mapped_column(String(100), index=True)
    preview_digest: Mapped[str | None] = mapped_column(String(64), index=True)
    cohort_digest: Mapped[str | None] = mapped_column(String(64), index=True)
    source_certificate_digest: Mapped[str | None] = mapped_column(String(64))
    source_reconciliation_job_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_reconciliation_jobs.id"), index=True
    )
    date_start_utc: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    date_end_utc: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    target_count: Mapped[int] = mapped_column(Integer, default=0)
    event_count: Mapped[int] = mapped_column(Integer, default=0)
    selected_blocked_count: Mapped[int] = mapped_column(Integer, default=0)
    selected_reuse_count: Mapped[int] = mapped_column(Integer, default=0)
    operator_excluded_count: Mapped[int] = mapped_column(Integer, default=0)
    safe_reuse_count: Mapped[int] = mapped_column(Integer, default=0)
    excluded_count: Mapped[int] = mapped_column(Integer, default=0)
    completed_target_count: Mapped[int] = mapped_column(Integer, default=0)
    completed_event_count: Mapped[int] = mapped_column(Integer, default=0)
    attention_event_count: Mapped[int] = mapped_column(Integer, default=0)
    preparation_attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    cancellation_requested: Mapped[bool] = mapped_column(Boolean, default=False)
    preview_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    approved_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    first_oracle_mutation_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    wait_reason: Mapped[str | None] = mapped_column(String(160), index=True)
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    error_message: Mapped[str | None] = mapped_column(Text)
    evidence_digest: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class AttendanceRepairTarget(Base):
    __tablename__ = "add_attendance_repair_targets"
    __table_args__ = (
        UniqueConstraint("job_id", "device_user_id", name="uq_add_attendance_repair_target"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_repair_jobs.id"), index=True)
    device_user_id: Mapped[int] = mapped_column(ForeignKey("add_device_users.id"), index=True)
    user_key: Mapped[str] = mapped_column(String(36), index=True)
    expected_row_version: Mapped[int] = mapped_column(Integer)
    all_provable_history: Mapped[bool] = mapped_column(Boolean, default=True)
    selected_alias_tokens: Mapped[list[str]] = mapped_column(JSON, default=list)
    identity_snapshot_id: Mapped[int] = mapped_column(
        ForeignKey("add_device_user_snapshots.id"), index=True
    )
    terminal_identity_fingerprint: Mapped[str | None] = mapped_column(String(64))
    desired_display_name_encrypted: Mapped[str] = mapped_column(Text)
    desired_cnic_encrypted: Mapped[str] = mapped_column(Text)
    desired_cnic_lookup_hash: Mapped[str] = mapped_column(String(64), index=True)
    desired_cnic_last4: Mapped[str] = mapped_column(String(4))
    desired_identity_digest: Mapped[str] = mapped_column(String(64), index=True)
    status: Mapped[str] = mapped_column(String(40), default="FROZEN", index=True)
    event_count: Mapped[int] = mapped_column(Integer, default=0)
    completed_event_count: Mapped[int] = mapped_column(Integer, default=0)
    attention_event_count: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = utc_column()
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AttendanceRepairSelection(Base):
    """Exact operator-selected event membership captured before source recertification."""

    __tablename__ = "add_attendance_repair_selections"
    __table_args__ = (
        UniqueConstraint(
            "job_id",
            "attendance_event_id",
            name="uq_add_attendance_repair_selection_event",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_repair_jobs.id"), index=True)
    target_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_repair_targets.id"), index=True
    )
    attendance_event_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_events.id"), index=True
    )
    event_uid: Mapped[str] = mapped_column(String(128), index=True)
    immutable_facts_digest: Mapped[str] = mapped_column(String(64))
    source_ownership_digest: Mapped[str] = mapped_column(String(64))
    before_identity_digest: Mapped[str] = mapped_column(String(64))
    source_ords_status: Mapped[str] = mapped_column(String(40), index=True)
    risk_class: Mapped[str] = mapped_column(String(40), index=True)
    selection_origin: Mapped[str] = mapped_column(String(30), index=True)
    created_at: Mapped[datetime] = utc_column()


class AttendanceRepairReuseAttestation(Base):
    """PII-free proof that an admin approved exact identity-reuse event membership."""

    __tablename__ = "add_attendance_repair_reuse_attestations"
    __table_args__ = (
        UniqueConstraint("job_id", name="uq_add_attendance_repair_reuse_job"),
        Index("ix_add_repair_reuse_target_digest", "target_identity_digest"),
        Index("ix_add_repair_reuse_event_digest", "event_membership_digest"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    attestation_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_repair_jobs.id"), index=True)
    target_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_repair_targets.id"), index=True
    )
    target_identity_digest: Mapped[str] = mapped_column(String(64))
    target_row_version: Mapped[int] = mapped_column(Integer)
    event_membership_digest: Mapped[str] = mapped_column(String(64))
    event_count: Mapped[int] = mapped_column(Integer)
    evidence_type: Mapped[str] = mapped_column(String(60), index=True)
    verified_name_digest: Mapped[str] = mapped_column(String(64))
    reason_digest: Mapped[str] = mapped_column(String(64))
    confirmation_digest: Mapped[str] = mapped_column(String(64))
    actor: Mapped[str] = mapped_column(String(120), index=True)
    created_at: Mapped[datetime] = utc_column()


class AttendanceRepairCohort(Base):
    __tablename__ = "add_attendance_repair_cohorts"
    __table_args__ = (
        UniqueConstraint("target_id", "cohort_token", name="uq_add_attendance_repair_cohort_token"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    target_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_repair_targets.id"), index=True
    )
    cohort_token: Mapped[str] = mapped_column(String(64), index=True)
    evidence_classification: Mapped[str] = mapped_column(String(60), index=True)
    source_device_user_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_device_users.id"), index=True
    )
    source_uid_digest: Mapped[str | None] = mapped_column(String(64))
    source_user_id_digest: Mapped[str] = mapped_column(String(64))
    membership_digest: Mapped[str] = mapped_column(String(64), index=True)
    first_event_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_event_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    event_count: Mapped[int] = mapped_column(Integer)
    selected_event_count: Mapped[int] = mapped_column(Integer, default=0)
    selected: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = utc_column()


class AttendanceRepairItem(Base):
    __tablename__ = "add_attendance_repair_items"
    __table_args__ = (
        UniqueConstraint(
            "job_id", "attendance_event_id", name="uq_add_attendance_repair_job_event"
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_repair_jobs.id"), index=True)
    target_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_repair_targets.id"), index=True
    )
    cohort_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_repair_cohorts.id"), index=True
    )
    attendance_event_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_events.id"), index=True
    )
    reuse_attestation_id: Mapped[int | None] = mapped_column(
        ForeignKey(
            "add_attendance_repair_reuse_attestations.id",
            name="fk_add_attendance_repair_item_reuse_attestation",
        ),
        index=True,
    )
    event_uid: Mapped[str] = mapped_column(String(128), index=True)
    immutable_facts_digest: Mapped[str] = mapped_column(String(64))
    source_ownership_digest: Mapped[str] = mapped_column(String(64))
    before_device_user_id: Mapped[int | None] = mapped_column(Integer)
    before_display_name_encrypted: Mapped[str | None] = mapped_column(Text)
    before_cnic_encrypted: Mapped[str | None] = mapped_column(Text)
    before_cnic_lookup_hash: Mapped[str | None] = mapped_column(String(64))
    before_cnic_last4: Mapped[str | None] = mapped_column(String(4))
    before_identity_digest: Mapped[str] = mapped_column(String(64))
    desired_display_name_encrypted: Mapped[str] = mapped_column(Text)
    desired_cnic_encrypted: Mapped[str] = mapped_column(Text)
    desired_cnic_lookup_hash: Mapped[str] = mapped_column(String(64))
    desired_cnic_last4: Mapped[str] = mapped_column(String(4))
    desired_identity_digest: Mapped[str] = mapped_column(String(64))
    source_ords_status: Mapped[str | None] = mapped_column(String(40), index=True)
    risk_class: Mapped[str] = mapped_column(String(40), default="LEGACY", index=True)
    selection_origin: Mapped[str] = mapped_column(String(30), default="COHORT", index=True)
    oracle_classification: Mapped[str] = mapped_column(
        String(40), default="NOT_CHECKED", index=True
    )
    expected_oracle_token_encrypted: Mapped[str | None] = mapped_column(Text)
    operation_id: Mapped[str] = mapped_column(
        String(36), unique=True, index=True, default=lambda: str(uuid4())
    )
    operation_payload_digest: Mapped[str | None] = mapped_column(String(64))
    state: Mapped[str] = mapped_column(String(40), default="FROZEN", index=True)
    outcome: Mapped[str | None] = mapped_column(String(60), index=True)
    lease_owner: Mapped[str | None] = mapped_column(String(120), index=True)
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    oracle_attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    downstream_attempt_count: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    last_http_status: Mapped[int | None] = mapped_column(Integer)
    error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    error_message: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class AttendanceIdentityRevision(Base):
    __tablename__ = "add_attendance_identity_revisions"
    __table_args__ = (
        UniqueConstraint(
            "attendance_event_id",
            "sequence",
            name="uq_add_attendance_identity_revision_sequence",
        ),
        Index(
            "uq_add_attendance_identity_active_revision",
            "attendance_event_id",
            unique=True,
            postgresql_where=text("state = 'ACTIVE'"),
            sqlite_where=text("state = 'ACTIVE'"),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    attendance_event_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_events.id"), index=True
    )
    repair_item_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_repair_items.id"), unique=True, index=True
    )
    sequence: Mapped[int] = mapped_column(Integer)
    effective_device_user_id: Mapped[int] = mapped_column(
        ForeignKey("add_device_users.id"), index=True
    )
    display_name_encrypted: Mapped[str] = mapped_column(Text)
    cnic_encrypted: Mapped[str] = mapped_column(Text)
    cnic_lookup_hash: Mapped[str] = mapped_column(String(64), index=True)
    cnic_last4: Mapped[str] = mapped_column(String(4))
    identity_digest: Mapped[str] = mapped_column(String(64), index=True)
    state: Mapped[str] = mapped_column(String(30), default="PENDING", index=True)
    created_at: Mapped[datetime] = utc_column()
    activated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    superseded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class OracleIdentityRepairReceipt(Base):
    __tablename__ = "add_oracle_identity_repair_receipts"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    repair_item_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_repair_items.id"), unique=True, index=True
    )
    operation_id: Mapped[str] = mapped_column(String(36), unique=True, index=True)
    payload_digest: Mapped[str] = mapped_column(String(64), index=True)
    action: Mapped[str] = mapped_column(String(30), index=True)
    oracle_receipt_id: Mapped[str] = mapped_column(String(120), unique=True, index=True)
    current_content_token_encrypted: Mapped[str] = mapped_column(Text)
    verified_identity_digest: Mapped[str] = mapped_column(String(64), index=True)
    raw_content_verified_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    downstream_status: Mapped[str] = mapped_column(String(40), default="PENDING", index=True)
    downstream_verified_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), index=True
    )
    observation_count: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class AttendanceRepairEvent(Base):
    """Hash-chained, PII-free state transition ledger for evidence export."""

    __tablename__ = "add_attendance_repair_events"
    __table_args__ = (
        UniqueConstraint("job_id", "sequence", name="uq_add_attendance_repair_event_sequence"),
        UniqueConstraint(
            "job_id",
            "idempotency_key",
            name="uq_add_attendance_repair_event_idempotency",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_repair_jobs.id"), index=True)
    sequence: Mapped[int] = mapped_column(Integer)
    state: Mapped[str] = mapped_column(String(50), index=True)
    item_id: Mapped[int | None] = mapped_column(
        ForeignKey("add_attendance_repair_items.id"), index=True
    )
    idempotency_key: Mapped[str] = mapped_column(String(120))
    details: Mapped[dict] = mapped_column(JSON, default=dict)
    previous_hash: Mapped[str | None] = mapped_column(String(64))
    row_hash: Mapped[str] = mapped_column(String(64), index=True)
    created_at: Mapped[datetime] = utc_column()


class AttendanceRepairOracleSlot(Base):
    """Database-global correction request semaphore (exactly two rows)."""

    __tablename__ = "add_attendance_repair_oracle_slots"
    __table_args__ = (
        CheckConstraint("id in (1, 2)", name="ck_add_attendance_repair_oracle_slot_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    lease_owner: Mapped[str | None] = mapped_column(String(120), index=True)
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), index=True)
    updated_at: Mapped[datetime] = utc_column()


class AttendanceRepairWorkerHeartbeat(Base):
    """Durable health signal for repair workers across process restarts."""

    __tablename__ = "add_attendance_repair_worker_heartbeat"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    worker_id: Mapped[str] = mapped_column(String(120), unique=True, index=True)
    state: Mapped[str] = mapped_column(String(30), index=True)
    last_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_error_code: Mapped[str | None] = mapped_column(String(120), index=True)
    updated_at: Mapped[datetime] = utc_column()


# Import additive OTA tables after Connector is defined so Alembic and schema
# drift checks always see the complete production metadata.
from zk_add import ota as _ota_models  # noqa: E402,F401
from zk_add import provisioning as _provisioning_models  # noqa: E402,F401


class QueueEvidence(Base):
    __tablename__ = "add_queue_evidence"
    __table_args__ = (
        UniqueConstraint("connector_id", "queue", "queue_generation", "record_id",
                         name="uq_add_queue_evidence_identity"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt_id: Mapped[str] = mapped_column(String(36), unique=True, index=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    queue: Mapped[str] = mapped_column(String(40))
    queue_generation: Mapped[str] = mapped_column(String(80))
    record_id: Mapped[str] = mapped_column(String(120))
    payload_digest: Mapped[str] = mapped_column(String(64))
    provenance_digest: Mapped[str] = mapped_column(String(64))
    byte_count: Mapped[int] = mapped_column(Integer)
    protected_evidence: Mapped[str] = mapped_column(Text)
    disposition: Mapped[str] = mapped_column(String(40), default="PRESERVED_UNRESOLVED")
    created_at: Mapped[datetime] = utc_column()


class AttendanceIdentityHistory(Base):
    """Observed per-person continuity; never backfilled from a current roster."""

    __tablename__ = "add_attendance_identity_history"
    __table_args__ = (
        Index("ix_add_identity_history_match", "zkt_device_id", "terminal_serial", "user_id", "uid"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    zkt_device_id: Mapped[int] = mapped_column(ForeignKey("add_zkt_devices.id"))
    device_user_id: Mapped[int] = mapped_column(ForeignKey("add_device_users.id"))
    terminal_serial: Mapped[str] = mapped_column(String(120))
    user_id: Mapped[str] = mapped_column(String(100))
    uid: Mapped[str] = mapped_column(String(40))
    fingerprint: Mapped[str | None] = mapped_column(String(64))
    cnic_encrypted: Mapped[str] = mapped_column(Text)
    cnic_lookup_hash: Mapped[str] = mapped_column(String(64))
    display_name_encrypted: Mapped[str | None] = mapped_column(Text)
    first_snapshot_id: Mapped[int] = mapped_column(ForeignKey("add_device_user_snapshots.id"))
    last_snapshot_id: Mapped[int] = mapped_column(ForeignKey("add_device_user_snapshots.id"))
    last_revision: Mapped[int] = mapped_column(Integer)
    observed_from: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    observed_until: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    closed: Mapped[bool] = mapped_column(Boolean, default=False)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = utc_column()


class AttendanceSafeRepairTask(Base):
    """A frozen device scope and bounded scan cursor for a repair check."""

    __tablename__ = "add_attendance_safe_repair_tasks"
    __table_args__ = (
        UniqueConstraint("job_id", "connector_id", name="uq_add_safe_repair_task_device"),
        Index("ix_add_safe_repair_task_schedule", "status", "updated_at"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_recovery_jobs.id"), index=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    terminal_serial: Mapped[str | None] = mapped_column(String(120))
    hardware_id: Mapped[str] = mapped_column(String(120))
    high_water_id: Mapped[int] = mapped_column(Integer)
    cursor: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(String(30), default="CHECKING")
    checked_count: Mapped[int] = mapped_column(Integer, default=0)
    evidence_digest: Mapped[str] = mapped_column(String(64), default="0" * 64)
    updated_at: Mapped[datetime] = utc_column()


class AttendanceSafeRepairDecision(Base):
    """Durable, append-only identity decision committed together with the outbox."""

    __tablename__ = "add_attendance_safe_repair_decisions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    item_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_recovery_items.id"), unique=True)
    attendance_event_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_events.id"), index=True)
    actor: Mapped[str] = mapped_column(String(120))
    proof: Mapped[dict] = mapped_column(JSON)
    prior_state: Mapped[dict] = mapped_column(JSON)
    created_at: Mapped[datetime] = utc_column()


class AttendanceDeliverySchedule(Base):
    """One short transaction serializes the 4:1 service budget, including batch size one."""
    __tablename__ = "add_attendance_delivery_schedule"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    priority_served: Mapped[int] = mapped_column(Integer, default=0)
    last_connector_id: Mapped[int] = mapped_column(Integer, default=0)


class AttendanceForceReleaseTask(Base):
    """An exact terminal scope, fresh-sync barrier and bounded attendance cursor."""

    __tablename__ = "add_attendance_force_release_tasks"
    __table_args__ = (
        UniqueConstraint("job_id", "connector_id", name="uq_add_force_task_device"),
        Index("ix_add_force_task_schedule", "status", "updated_at"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_recovery_jobs.id"), index=True)
    connector_id: Mapped[int] = mapped_column(ForeignKey("add_connectors.id"), index=True)
    terminal_serial: Mapped[str | None] = mapped_column(String(120))
    hardware_id: Mapped[str] = mapped_column(String(120))
    high_water_id: Mapped[int] = mapped_column(Integer, default=0)
    cursor: Mapped[int] = mapped_column(Integer, default=0)
    user_cursor: Mapped[int] = mapped_column(Integer, default=0)
    baseline_revision: Mapped[int] = mapped_column(Integer, default=0)
    sync_revision: Mapped[int] = mapped_column(Integer, default=0)
    sync_round: Mapped[int] = mapped_column(Integer, default=0)
    sync_command_id: Mapped[int | None] = mapped_column(ForeignKey("add_device_commands.id"))
    sync_boot_id: Mapped[str | None] = mapped_column(String(100))
    sync_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    sync_deadline: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    snapshot_id: Mapped[int | None] = mapped_column(ForeignKey("add_device_user_snapshots.id"))
    synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(String(30), default="BASELINE")
    checked_count: Mapped[int] = mapped_column(Integer, default=0)
    evidence_digest: Mapped[str] = mapped_column(String(64), default="0" * 64)
    error_code: Mapped[str | None] = mapped_column(String(80))
    updated_at: Mapped[datetime] = utc_column()


class AttendanceForceReleaseUser(Base):
    """Pre-sync identity values prevent a refresh concealing an identity change."""

    __tablename__ = "add_attendance_force_release_users"
    __table_args__ = (
        UniqueConstraint("task_id", "device_user_id", name="uq_add_force_baseline_user"),
        Index("ix_add_force_baseline_identity", "task_id", "user_id", "uid"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    task_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_force_release_tasks.id"))
    device_user_id: Mapped[int] = mapped_column(ForeignKey("add_device_users.id"))
    user_id: Mapped[str] = mapped_column(String(100))
    uid: Mapped[str] = mapped_column(String(40))
    cnic_hash: Mapped[str | None] = mapped_column(String(64))
    identity_fingerprint: Mapped[str | None] = mapped_column(String(64))


# The lookup hash of the CNIC a direct release sent to Oracle. The punch itself
# does not keep that CNIC. The index is only used for exactly this expression
# (migration 20261228_0068 has the same text); approvals saved before
# sent_cnic_hash existed sent today's CNIC when their source was the synced user.
# The index is written as PostgreSQL gives it back, line breaks too: "alembic
# check" compares the two as text and would report a changed index otherwise.
# Queries use the same expression on one line (a line break ends up in the name
# of a bound value, and SQLAlchemy then cannot fill in a list).
_SENT_CNIC_HASH_INDEX = (
    "COALESCE(proof ->> 'sent_cnic_hash',\nCASE\n"
    "    WHEN (proof ->> 'cnic_source') = 'SYNCED_USER' THEN proof ->> 'current_cnic_hash'\n"
    "    ELSE NULL\nEND)"
)
SENT_CNIC_HASH_SQL = " ".join(_SENT_CNIC_HASH_INDEX.split())


class AttendanceForceReleaseDecision(Base):
    """Append-only approval and protected frozen payload; no source fact is rewritten."""

    __tablename__ = "add_attendance_force_release_decisions"
    __table_args__ = (Index("ix_add_force_decision_sent_cnic", text(f"({_SENT_CNIC_HASH_INDEX})")),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    item_id: Mapped[int] = mapped_column(
        ForeignKey("add_attendance_recovery_items.id"), unique=True, index=True
    )
    attendance_event_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_events.id"), index=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_recovery_jobs.id"), index=True)
    actor: Mapped[str] = mapped_column(String(120))
    reason_encrypted: Mapped[str] = mapped_column(Text)
    proof: Mapped[dict] = mapped_column(JSON)
    prior_state_encrypted: Mapped[str] = mapped_column(Text)
    payload_encrypted: Mapped[str] = mapped_column(Text)
    payload_digest: Mapped[str] = mapped_column(String(64))
    operation_id: Mapped[str] = mapped_column(String(36), unique=True)
    audit_id: Mapped[int | None] = mapped_column(ForeignKey("add_audit_events.id"))
    created_at: Mapped[datetime] = utc_column()


class AttendanceForceReleaseScheduler(Base):
    """One short transaction serializes admission, keeping at most two syncs active."""

    __tablename__ = "add_attendance_force_release_scheduler"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)


class AttendanceForceReleaseControl(Base):
    __tablename__ = "add_attendance_force_release_controls"
    __table_args__ = (UniqueConstraint("job_id", "request_key", name="uq_add_force_control_request"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_attendance_recovery_jobs.id"))
    request_key: Mapped[str] = mapped_column(String(120))
    actor: Mapped[str] = mapped_column(String(120))
    action: Mapped[str] = mapped_column(String(20))
    created_at: Mapped[datetime] = utc_column()


class AttendanceCheckinNotification(Base):
    """Durable phone-notification outbox: at most one row per attendance punch.

    The row is written in the same transaction that records Oracle's
    confirmation of the punch (see zk_add.checkin_notify). Absence of a row for
    an older punch means "not sent" (the punch predates this feature); old
    attendance rows are never backfilled. There are deliberately no foreign
    keys: creating one would lock the large attendance table during the live
    migration, and attendance rows are an append-only ledger.
    """

    __tablename__ = "add_attendance_checkin_notifications"
    __table_args__ = (
        UniqueConstraint("attendance_event_id", name="uq_add_checkin_notify_event"),
        Index("ix_add_checkin_notify_due", "status", "next_attempt_at"),
        Index("ix_add_checkin_notify_cnic_time", "cnic_lookup_hash", "punch_time"),
        Index("ix_add_checkin_notify_connector", "connector_id", "status"),
        Index("ix_add_checkin_notify_created", "created_at"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    attendance_event_id: Mapped[int] = mapped_column(Integer, nullable=False)
    connector_id: Mapped[int] = mapped_column(Integer, nullable=False)
    punch_time: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    confirmed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    confirmation_path: Mapped[str | None] = mapped_column(String(40))
    # The CNIC Oracle received for this punch, protected like every saved CNIC.
    cnic_encrypted: Mapped[str | None] = mapped_column(Text)
    cnic_lookup_hash: Mapped[str | None] = mapped_column(String(64))
    cnic_last4: Mapped[str | None] = mapped_column(String(4))
    # PENDING, SENDING (leased), RETRYING, SENT, FAILED or SKIPPED.
    status: Mapped[str] = mapped_column(String(20), nullable=False, default="PENDING")
    reason: Mapped[str | None] = mapped_column(String(60))
    detail: Mapped[str | None] = mapped_column(String(200))
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    attempt_base: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_http_status: Mapped[int | None] = mapped_column(Integer)
    # PRIMARY or FALLBACK: the host that answered (or was last tried).
    host_used: Mapped[str | None] = mapped_column(String(20))
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    grouped_into_id: Mapped[int | None] = mapped_column(Integer)
    manual_retry: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    retry_deadline_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class CheckinNotifyControl(Base):
    """Singleton runtime switch and shared circuit state for check-in notifications."""

    __tablename__ = "add_checkin_notify_control"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, default=1)
    mode: Mapped[str] = mapped_column(String(10), nullable=False)
    punch_policy: Mapped[str] = mapped_column(String(20), nullable=False)
    pilot_zone_ids: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    # [{"hash": keyed CNIC lookup hash, "masked": "*****-****123-4",
    #   "encrypted": Fernet ciphertext of the CNIC}]. "encrypted" is absent on
    # entries saved before the settings screen showed CNICs in full.
    pilot_cnics: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    updated_by: Mapped[str | None] = mapped_column(String(120))
    update_reason: Mapped[str | None] = mapped_column(String(300))
    consecutive_failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    paused_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_failure_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_failure_category: Mapped[str | None] = mapped_column(String(60))
    # Sticky host: the one that last answered; the primary is re-probed.
    preferred_host: Mapped[str] = mapped_column(String(20), nullable=False, default="PRIMARY")
    primary_reprobe_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # The first time this feature ran: punches before it were never notified.
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()


class PublicDeviceStatus(Base):
    """The Online/Offline state the public status page shows, and since when.

    No foreign key, so creating the table never locks add_connectors.
    """

    __tablename__ = "add_public_device_status"

    connector_id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    status: Mapped[str] = mapped_column(String(10), nullable=False)
    since: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    updated_at: Mapped[datetime] = utc_column()


class UnknownIdentityAutoRelease(Base):
    """The owner's switch for releasing "Held · CNIC on synced user" punches automatically.

    A singleton (id 1). A missing row means ON. See
    zk_add/attendance_unknown_auto_release.py; migrations 20261105_0062 and
    20261211_0066.
    """

    __tablename__ = "add_unknown_identity_auto_release"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False, default=1)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default=text("true"))
    changed_by: Mapped[str | None] = mapped_column(String(120))
    changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    reason_encrypted: Mapped[str | None] = mapped_column(Text)
    control_key: Mapped[str | None] = mapped_column(String(120))
    # One-shot "Release all now" while the switch is OFF.
    drain_requested_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    drain_requested_by: Mapped[str | None] = mapped_column(String(120))
    drain_key: Mapped[str | None] = mapped_column(String(120))
    drain_completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Scan position of the current pass (newest first).
    scan_head_id: Mapped[int | None] = mapped_column(Integer)
    scan_cursor_id: Mapped[int | None] = mapped_column(Integer)
    scan_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    scan_idle_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # While resting after an empty pass: only punches above this ID are read.
    idle_head_id: Mapped[int | None] = mapped_column(Integer)
    # "Check skipped punches again now" (and each deploy that changes the
    # rules): checks made before this moment no longer count as tried.
    retry_from: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    retry_key: Mapped[str | None] = mapped_column(String(120))
    # Any read of held punches (batch or not); paces scans like batches.
    last_scan_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Computed by the worker at most every count interval, never per request.
    backlog_count: Mapped[int | None] = mapped_column(Integer)
    backlog_counted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Last count started (successful or not) and failures in a row: the gate and its back-off.
    count_attempted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    count_failures: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    stats: Mapped[dict] = mapped_column(JSON, nullable=False, default=dict, server_default=text("'{}'"))
    stats_counted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_batch_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_batch_size: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    last_batch_job_id: Mapped[str | None] = mapped_column(String(36))
    batches_created: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    punches_submitted: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    last_error_code: Mapped[str | None] = mapped_column(String(80))
    last_error_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


CNIC_CHANGE_UNFINISHED = (
    "status IN ('AWAITING_DECISION','QUEUED','RUNNING','WAITING_ORACLE','PAUSED')"
)


class CnicChangeJob(Base):
    """One CNIC change of a terminal user, and the correction of its past punches.

    See zk_add/cnic_change.py and docs/cnic-change.md; migration 20261204_0065.
    Connectors, terminals, users and commands are referenced by plain integer
    columns (no foreign key), so creating the table never locked those tables.
    """

    __tablename__ = "add_cnic_change_jobs"
    __table_args__ = (
        Index("ix_add_cnic_change_connector", "connector_id", "id"),
        Index("ix_add_cnic_change_status", "status", "next_attempt_at"),
        Index("ix_add_cnic_change_user", "device_user_id", "id"),
        Index(
            "uq_add_cnic_change_unfinished_user",
            "device_user_id",
            unique=True,
            postgresql_where=text(CNIC_CHANGE_UNFINISHED),
            sqlite_where=text(CNIC_CHANGE_UNFINISHED),
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[str] = mapped_column(
        String(36), unique=True, default=lambda: str(uuid4()), nullable=False
    )
    connector_id: Mapped[int] = mapped_column(Integer, nullable=False)
    zkt_device_id: Mapped[int] = mapped_column(Integer, nullable=False)
    device_user_id: Mapped[int] = mapped_column(Integer, nullable=False)
    # The terminal's own user ID and serial: they select the punches.
    user_id: Mapped[str] = mapped_column(String(100), nullable=False)
    terminal_serial: Mapped[str | None] = mapped_column(String(120))
    display_name: Mapped[str] = mapped_column(String(255), nullable=False, default="", server_default="")
    old_cnic_encrypted: Mapped[str] = mapped_column(Text, nullable=False)
    old_cnic_lookup_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    old_cnic_last4: Mapped[str] = mapped_column(String(4), nullable=False)
    new_cnic_encrypted: Mapped[str] = mapped_column(Text, nullable=False)
    new_cnic_lookup_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    new_cnic_last4: Mapped[str] = mapped_column(String(4), nullable=False)
    # Every CNIC this job moves away from: the lookup hash of its own old CNIC,
    # plus those of an older, decided change it carries on. A carried-on CNIC
    # with its own first day is {"hash": ..., "from_date": "YYYY-MM-DD"}
    # (zk_add.cnic_change._coverage reads the list).
    from_hashes: Mapped[list] = mapped_column(
        JSON, nullable=False, default=list, server_default=text("'[]'")
    )
    source: Mapped[str] = mapped_column(String(20), nullable=False)  # OPERATOR_EDIT / TERMINAL / MANUAL
    decision: Mapped[str] = mapped_column(String(12), nullable=False, default="PENDING", server_default="PENDING")
    decided_by: Mapped[str | None] = mapped_column(String(120))
    decided_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    status: Mapped[str] = mapped_column(String(30), nullable=False)
    # Pakistan date: punches before it stay as they are.
    from_date: Mapped[date | None] = mapped_column(Date)
    total_items: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    oracle_updated: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    oracle_already: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    local_updated: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    needs_review: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    remaining: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    # What Oracle said about the two CNICs; None until it was asked.
    new_cnic_in_hr: Mapped[bool | None] = mapped_column(Boolean)
    old_cnic_in_hr: Mapped[bool | None] = mapped_column(Boolean)
    old_employee_days: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    # Another machine's punches this change is about instead of its own:
    # [{"serial": ..., "user_id": ...}] (docs/cnic-change-leftovers.md). None: its own.
    punch_sources: Mapped[list | None] = mapped_column(JSON(none_as_null=True))
    # Punches Oracle still had under the old CNIC when it was last asked.
    oracle_left_rows: Mapped[int | None] = mapped_column(Integer)
    oracle_left_checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    wait_code: Mapped[str | None] = mapped_column(String(60))
    wait_message: Mapped[str | None] = mapped_column(Text)
    wait_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    lease_owner: Mapped[str | None] = mapped_column(String(64))
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    command_id: Mapped[int | None] = mapped_column(Integer)
    superseded_by_id: Mapped[int | None] = mapped_column(Integer)
    idempotency_key: Mapped[str | None] = mapped_column(String(160), unique=True)
    created_by: Mapped[str] = mapped_column(String(120), nullable=False)
    created_at: Mapped[datetime] = utc_column()
    frozen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    updated_at: Mapped[datetime] = utc_column()


class CnicChangeItem(Base):
    """One punch covered by a CNIC change."""

    __tablename__ = "add_cnic_change_items"
    __table_args__ = (
        UniqueConstraint("job_id", "attendance_event_id", name="uq_add_cnic_change_item_event"),
        Index("ix_add_cnic_change_item_state", "job_id", "state", "id"),
        Index("ix_add_cnic_change_item_event", "attendance_event_id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    job_id: Mapped[int] = mapped_column(ForeignKey("add_cnic_change_jobs.id"), nullable=False)
    attendance_event_id: Mapped[int] = mapped_column(Integer, nullable=False)
    event_uid: Mapped[str] = mapped_column(String(128), nullable=False)
    device_event_time: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # The CNIC the punch carried when the job froze it (what Oracle should hold).
    before_cnic_encrypted: Mapped[str] = mapped_column(Text, nullable=False)
    before_cnic_lookup_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    # PENDING / ORACLE_UPDATED / ORACLE_ALREADY / LOCAL_UPDATED / NEEDS_REVIEW
    state: Mapped[str] = mapped_column(String(24), nullable=False, default="PENDING", server_default="PENDING")
    result_code: Mapped[str | None] = mapped_column(String(60))
    attempt_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")
    created_at: Mapped[datetime] = utc_column()
    updated_at: Mapped[datetime] = utc_column()
    settled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


from zk_add import attendance_manual_guard as _attendance_manual_guard  # noqa: E402,F401
from zk_add import checkin_notify as _checkin_notify  # noqa: E402,F401
