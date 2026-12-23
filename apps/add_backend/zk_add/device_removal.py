"""Remove from ADD (soft removal) and Restore.

Until now an ESP swap left both boards claiming one terminal serial, so both
were quarantined (QUARANTINED_DUPLICATE_SERIAL) and the old board had to be
detached by hand-written SQL. Removal replaces that SQL:

- The row is kept: 30+ foreign keys reference add_connectors, and attendance
  and Oracle history must keep naming the board that captured each punch.
- The terminal serials are KEPT on the removed board's terminal row. Oracle
  delivery needs confirmed_serial == serial on the owning terminal
  (attendance_recovery._terminal_provenance_verified); nulling them, as the
  manual SQL did, stranded undelivered punches. Every serial check ignores
  removed boards instead (zk_add.redundancy.serial_conflicts).
- hardware_id is renamed to "removed:<id>:<mac>" so the same board, set up
  again, onboards as a NEW connector, and the technician can reuse the same
  zone and device number for a replacement.
- Nothing blocks a removal (owner decision): every piece of work still running
  for the board is cancelled or expired with code CONNECTOR_REMOVED and listed
  in the preview, so the operator knows what stops.

A removed board that is still powered keeps reconnecting every ~30 s with its
old token; ADD refuses it (inactive connector, revoked credentials) and closes
any socket that was open. Restore gives it exactly that token back, because the
firmware never re-onboards by itself.
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta

from pydantic import BaseModel, Field
from sqlalchemy import delete, func, or_, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from zk_add import redundancy
from zk_add.audit import append_audit
from zk_add.models import (
    AttendanceEvent,
    AttendanceRepairJob,
    AuditEvent,
    CommKeyOperation,
    Connector,
    ConnectorCredential,
    DeviceAlert,
    DeviceCommand,
    DeviceCommandEvent,
    PublicDeviceStatus,
    ReconciliationJob,
    TemporaryAdminLease,
    UserDeletionItem,
    UserDeletionJob,
    ZKTDevice,
)
from zk_add.time_utils import ensure_utc, iso_utc, utc_now

logger = logging.getLogger(__name__)

REMOVED_CODE = "CONNECTOR_REMOVED"
REMOVED_LIFECYCLE = "REMOVED"
REMOVE_ACTION = "DEVICE_REMOVED_FROM_ADD"
RESTORE_ACTION = "DEVICE_RESTORED_TO_ADD"
REMOVED_ALERT_RESOLUTION = "DEVICE_REMOVED"
REASON_MIN_LENGTH = 5
RECENT_CONTACT = timedelta(minutes=10)
REMOVED_MESSAGE = "The device was removed from ADD before this finished."
# The close code device auth uses for a refused or revoked token.
AUTH_REVOKED_CLOSE_CODE = 4401

ACTIVE_ALERT_STATES = ("OPEN", "ACKNOWLEDGED")
ACTIVE_LEASE_STATES = ("REQUESTED", "GRANTING", "ACTIVE", "REVOKING", "OVERDUE")
# Firmware deployments that may still be cancelled; later states can only fail.
CANCELLABLE_DEPLOYMENT_STATES = ("PENDING", "OFFERED", "DOWNLOADING", "VERIFYING")


class DeviceRemoveRequest(BaseModel):
    """Typed device name plus a reason is the guard; no password (owner, Oct 2026)."""

    typed_confirmation: str = Field(max_length=300)
    reason: str = Field(max_length=500)
    idempotency_key: str = Field(min_length=8, max_length=120)


class DeviceRestoreRequest(BaseModel):
    """Restore is one click; a reason is recorded when the operator gives one."""

    reason: str | None = Field(default=None, max_length=500)
    idempotency_key: str = Field(min_length=8, max_length=120)


class RemovalError(Exception):
    """A refusal the API answers as {"detail": {"code", "message"}}."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class ConnectorNotInService(Exception):
    """A device message arrived for a connector that is removed or inactive."""


# ------------------------------------------------------------------ helpers


def removal_fields(connector: Connector) -> dict:
    """The four removal fields every device payload may carry (plus a plain flag)."""
    return {
        "removed": connector.removed_at is not None,
        "removed_at": iso_utc(ensure_utc(connector.removed_at)) if connector.removed_at else None,
        "removed_by": connector.removed_by,
        "removed_reason": connector.removed_reason,
        "original_hardware_id": connector.original_hardware_id,
    }


def _iso(value: datetime | None) -> str | None:
    return iso_utc(ensure_utc(value)) if value else None


def _name(connector: Connector) -> str:
    from zk_add import connector_naming

    try:
        return connector_naming.friendly_name(connector)
    except Exception:  # pragma: no cover - a name never fails a removal
        return connector.display_name


def _brief(connector: Connector | None) -> dict | None:
    if connector is None:
        return None
    return {
        "connector_id": connector.connector_id,
        "display_name": connector.display_name,
        "friendly_name": _name(connector),
    }


def _confirmation_matches(typed: str | None, connector: Connector) -> bool:
    return bool(typed) and (typed or "").strip().casefold() == (
        connector.display_name or "").strip().casefold()


def _active_commands(session: Session, connector: Connector) -> list[DeviceCommand]:
    from zk_add.service import ACTIVE_COMMAND_STATES

    return list(session.scalars(select(DeviceCommand).where(
        DeviceCommand.connector_id == connector.id,
        DeviceCommand.status.in_(ACTIVE_COMMAND_STATES),
    ).order_by(DeviceCommand.id)))


def _open_reconciliations(session: Session, connector: Connector) -> list[ReconciliationJob]:
    from zk_add.reconciliation import TERMINAL_JOB_STATES

    return list(session.scalars(select(ReconciliationJob).where(
        ReconciliationJob.connector_id == connector.id,
        ReconciliationJob.status.not_in(TERMINAL_JOB_STATES),
    ).order_by(ReconciliationJob.id)))


def _user_deletions(session: Session, connector: Connector) -> list[UserDeletionJob]:
    from zk_add.service import ACTIVE_USER_DELETION_JOB_STATES

    return list(session.scalars(select(UserDeletionJob).where(
        UserDeletionJob.connector_id == connector.id,
        UserDeletionJob.status.in_(ACTIVE_USER_DELETION_JOB_STATES),
    ).order_by(UserDeletionJob.id)))


def _comm_key_operations(session: Session, connector: Connector) -> list[CommKeyOperation]:
    from zk_add.comm_keys import COMM_KEY_ACTIVE_OPERATION_STATES

    return list(session.scalars(select(CommKeyOperation).where(
        CommKeyOperation.connector_id == connector.id,
        CommKeyOperation.status.in_(COMM_KEY_ACTIVE_OPERATION_STATES),
    ).order_by(CommKeyOperation.id)))


def _admin_leases(session: Session, connector: Connector) -> list[TemporaryAdminLease]:
    zkt = connector.zkt_device
    if zkt is None:
        return []
    return list(session.scalars(select(TemporaryAdminLease).where(
        TemporaryAdminLease.zkt_device_id == zkt.id,
        TemporaryAdminLease.state.in_(ACTIVE_LEASE_STATES),
    ).order_by(TemporaryAdminLease.id)))


def _grant_reached_board(command: DeviceCommand | None) -> bool:
    """True once a GRANT_TEMP_ADMIN command may have run on the terminal."""
    if command is None:
        return False
    return bool(command.dispatched_at is not None or (command.attempt_count or 0) > 0
                or command.status in ("DISPATCHED", "ACKNOWLEDGED", "RUNNING", "CANCEL_REQUESTED",
                                      "SUCCEEDED"))


def _split_admin_leases(session: Session, connector: Connector
                        ) -> tuple[list[TemporaryAdminLease], list[TemporaryAdminLease]]:
    """(leases removal may cancel, leases that may have granted admin on the terminal).

    Only a lease whose grant never reached the board may be cancelled. Any
    other open lease may have left privilege 14 on the terminal, which stays in
    service, so removal keeps it open and revocable (_keep_admin_leases).
    """
    cancellable: list[TemporaryAdminLease] = []
    kept: list[TemporaryAdminLease] = []
    for lease in _admin_leases(session, connector):
        if lease.state == "REQUESTED" or (lease.state == "GRANTING" and not _grant_reached_board(
                session.get(DeviceCommand, lease.grant_command_id) if lease.grant_command_id else None)):
            cancellable.append(lease)
        else:
            kept.append(lease)
    return cancellable, kept


def _lease_heir(session: Session, connector: Connector) -> Connector | None:
    """The in-service board that will revoke this board's open admin leases on the same terminal.

    The backup detach_member promotes comes first; then any other in-service
    board reading the same terminal serial (non-spare, non-backup, oldest first).
    """
    group = _redundancy_info(session, connector)
    if group["promote_on_remove"]:
        promoted = session.scalar(select(Connector).where(
            Connector.connector_id == group["promote_on_remove"]["connector_id"]))
        if promoted is not None:
            return promoted
    zkt = connector.zkt_device
    if zkt is None or not zkt.serial:
        return None
    rows = session.scalars(
        select(Connector).join(ZKTDevice, ZKTDevice.connector_id == Connector.id).where(
            ZKTDevice.serial == zkt.serial,
            Connector.id != connector.id,
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
        ).order_by(Connector.id)).all()
    rows = sorted(rows, key=lambda row: (bool(row.is_spare),
                                         row.redundancy_role == redundancy.ROLE_BACKUP, row.id))
    return rows[0] if rows else None


def _lease_user_label(session: Session, lease: TemporaryAdminLease) -> str:
    from zk_add.models import DeviceUser

    user = session.get(DeviceUser, lease.device_user_id)
    return f"user ID {user.user_id}" if user is not None else "a user"


def _keep_admin_leases(session: Session, connector: Connector, leases: list[TemporaryAdminLease],
                       *, heir: Connector | None, now: datetime) -> dict[str, int]:
    """Keep leases that may have granted admin open and revocable (never silently cancelled).

    Runs before the board's commands are expired, so the expiry of a
    dispatched grant or a pending revoke projects onto the lease as kept here.
    - With a heir (promoted backup or another board on the same terminal), the
      lease moves to the heir's terminal row; the lease watchdog
      (service.queue_due_revokes) then sends REVOKE_TEMP_ADMIN through it.
    - Without one, the lease stays on the removed board as OVERDUE with its
      CRITICAL ADMIN_REVOKE_OVERDUE alert left open (remove() does not close
      it); restoring the board lets the watchdog revoke it.
    """
    from zk_add.models import DeviceUser
    from zk_add.service import upsert_alert

    handed_over = left_open = 0
    heir_zkt = heir.zkt_device if heir is not None else None
    for lease in leases:
        if lease.state == "GRANTING":
            # The grant may have been applied: treat it as granted and due now,
            # so the expiry of its command does not turn it into FAILED.
            lease.state = "ACTIVE"
            lease.expires_at = now
        elif lease.state == "REVOKING":
            # Its revoke command was sent through the removed board and is
            # expired with it; the watchdog queues a new one.
            lease.state = "OVERDUE"
        if lease.expires_at is None:
            lease.expires_at = now
        lease.updated_at = now
        if heir_zkt is not None:
            old_user = session.get(DeviceUser, lease.device_user_id)
            if old_user is not None:
                heir_user = session.scalar(select(DeviceUser).where(
                    DeviceUser.zkt_device_id == heir_zkt.id,
                    DeviceUser.uid == old_user.uid,
                    DeviceUser.user_id == old_user.user_id,
                    DeviceUser.lifecycle_state == "ACTIVE"))
                if heir_user is not None:
                    lease.device_user_id = heir_user.id
            lease.zkt_device_id = heir_zkt.id
            lease.last_error = (f"{REMOVED_CODE}: {_name(connector)} was removed from ADD; "
                                f"ADD revokes this access through {_name(heir)}.")
            if lease.state == "OVERDUE":
                upsert_alert(session, heir, code="ADMIN_REVOKE_OVERDUE", severity="CRITICAL",
                             message=("Temporary administrator given through a removed board "
                                      "is not verified as revoked yet."),
                             details={"lease_id": lease.lease_id})
            handed_over += 1
        else:
            lease.state = "OVERDUE"
            lease.last_error = (f"{REMOVED_CODE}: {_name(connector)} was removed from ADD and no "
                                "other board reads this terminal, so ADD cannot revoke this access. "
                                "Remove the administrator right at the terminal.")
            upsert_alert(session, connector, code="ADMIN_REVOKE_OVERDUE", severity="CRITICAL",
                         message=("Temporary administrator may still be on the terminal: the board "
                                  "was removed from ADD before the access was revoked."),
                         details={"lease_id": lease.lease_id})
            left_open += 1
    session.flush()
    return {"handed_over": handed_over, "left_open": left_open}


def _firmware_deployments(session: Session, connector: Connector) -> list:
    from zk_add.ota import TERMINAL_DEPLOYMENT_STATES, FirmwareDeployment

    return list(session.scalars(select(FirmwareDeployment).where(
        FirmwareDeployment.connector_id == connector.id,
        FirmwareDeployment.status.not_in(TERMINAL_DEPLOYMENT_STATES),
    ).order_by(FirmwareDeployment.id)))


def _repairs(session: Session, connector: Connector) -> list[AttendanceRepairJob]:
    from zk_add.attendance_repair import JOB_TERMINAL_STATES

    return list(session.scalars(select(AttendanceRepairJob).where(
        AttendanceRepairJob.connector_id == connector.id,
        AttendanceRepairJob.status.not_in(JOB_TERMINAL_STATES),
    ).order_by(AttendanceRepairJob.id)))


def _force_release_work(session: Session, connector: Connector) -> tuple[list, list, set[int]]:
    """Force-release work for this board in unfinished checks: (tasks, READY punches, job ids).

    A force release needs a fresh terminal sync from the live board, so it
    cannot finish once the board is removed. Its unreleased punches would also
    make approving the rest of a checked job fail (the board is inactive), so
    removal stops both. Punches already approved keep their decision and are
    still sent.
    """
    from zk_add.attendance_force_release import ACTION as FORCE_ACTION
    from zk_add.attendance_force_release import TERMINAL as FORCE_TERMINAL
    from zk_add.models import (
        AttendanceForceReleaseTask,
        AttendanceRecoveryItem,
        AttendanceRecoveryJob,
    )

    open_jobs = select(AttendanceRecoveryJob.id).where(
        AttendanceRecoveryJob.action == FORCE_ACTION,
        AttendanceRecoveryJob.status.not_in(tuple(FORCE_TERMINAL)))
    tasks = list(session.scalars(select(AttendanceForceReleaseTask).where(
        AttendanceForceReleaseTask.connector_id == connector.id,
        AttendanceForceReleaseTask.status.not_in(("DONE", "UNAVAILABLE")),
        AttendanceForceReleaseTask.job_id.in_(open_jobs),
    ).order_by(AttendanceForceReleaseTask.id)))
    items = list(session.scalars(select(AttendanceRecoveryItem).where(
        AttendanceRecoveryItem.connector_id == connector.id,
        AttendanceRecoveryItem.status == "READY",
        AttendanceRecoveryItem.job_id.in_(open_jobs),
    ).order_by(AttendanceRecoveryItem.id)))
    return tasks, items, {row.job_id for row in tasks} | {row.job_id for row in items}


def _safe_repair_checks(session: Session, connector: Connector) -> int:
    """Safe-repair checks for this board: they work from saved data and keep running."""
    from zk_add.attendance_safe_repair import ACTIVE as SAFE_ACTIVE
    from zk_add.models import AttendanceRecoveryJob, AttendanceSafeRepairTask

    return int(session.scalar(
        select(func.count(func.distinct(AttendanceSafeRepairTask.job_id)))
        .join(AttendanceRecoveryJob, AttendanceRecoveryJob.id == AttendanceSafeRepairTask.job_id)
        .where(AttendanceSafeRepairTask.connector_id == connector.id,
               AttendanceRecoveryJob.status.in_(("CHECKING", *SAFE_ACTIVE)))) or 0)


def _count_events(session: Session, connector: Connector, statuses) -> int:
    return int(session.scalar(select(func.count(AttendanceEvent.id)).where(
        AttendanceEvent.connector_id == connector.id,
        AttendanceEvent.ords_status.in_(sorted(statuses)),
    )) or 0)


def _quarantined(connector: Connector) -> bool:
    zkt = connector.zkt_device
    return connector.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL" or bool(
        zkt is not None and zkt.certification_state == "QUARANTINED"
        and zkt.writes_disabled_reason == "DUPLICATE_SERIAL")


def _serial_claimants(session: Session, connector: Connector) -> list[dict]:
    """Other in-service boards on the same terminal serial, and what removal does to them."""
    zkt = connector.zkt_device
    if zkt is None or not zkt.serial:
        return []
    rows = session.scalars(
        select(ZKTDevice).join(Connector, Connector.id == ZKTDevice.connector_id).where(
            ZKTDevice.serial == zkt.serial,
            ZKTDevice.id != zkt.id,
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
        ).order_by(ZKTDevice.id)
    ).all()
    claimants = []
    for row in rows:
        other = session.get(Connector, row.connector_id)
        if other is None:
            continue
        remaining = [item for item in redundancy.serial_conflicts(session, row)
                     if item.connector_id != connector.id]
        quarantined = _quarantined(other)
        claimants.append({
            **_brief(other),
            "linked_partner": redundancy.partners_exempt(connector, other),
            "quarantined": quarantined,
            "quarantine_lifted_by_removal": quarantined and not remaining,
        })
    return claimants


def _restore_relinks_to(session: Session, connector: Connector) -> Connector | None:
    """The main device the -DUP name rule links a removed board to on restore (as link_by_name)."""
    if redundancy.dup_base(connector) is None or connector.is_spare:
        return None
    role = connector.redundancy_role or redundancy.ROLE_STANDALONE
    if role == redundancy.ROLE_PRIMARY or (role == redundancy.ROLE_BACKUP and connector.primary_connector_id):
        return None
    if role == redundancy.ROLE_STANDALONE and connector.redundancy_linked_at is not None:
        return None  # unlinked by an operator: the name rule leaves it alone
    candidates = redundancy.primary_candidates(session, connector)
    if len(candidates) != 1 or not redundancy.pair_supported(connector, candidates[0]):
        return None
    return candidates[0]


def _redundancy_info(session: Session, connector: Connector) -> dict:
    role = connector.redundancy_role or redundancy.ROLE_STANDALONE
    backups = (redundancy.group_backups(session, connector)
               if role == redundancy.ROLE_PRIMARY else [])
    primary = (session.get(Connector, connector.primary_connector_id)
               if role == redundancy.ROLE_BACKUP and connector.primary_connector_id else None)
    return {
        "role": role,
        "primary": _brief(primary),
        "backups": [_brief(row) for row in backups],
        # detach_member hands a main device over to its oldest linked backup.
        "promote_on_remove": _brief(backups[0]) if backups else None,
    }


def _work_counts(session: Session, connector: Connector) -> dict[str, int]:
    return {
        "commands": len(_active_commands(session, connector)),
        "reconciliations": len(_open_reconciliations(session, connector)),
        "user_deletions": len(_user_deletions(session, connector)),
        "comm_key_operations": len(_comm_key_operations(session, connector)),
        "admin_leases": len(_split_admin_leases(session, connector)[0]),
        "firmware_updates": len(_firmware_deployments(session, connector)),
        "repairs": len(_repairs(session, connector)),
        "force_release_checks": len(_force_release_work(session, connector)[2]),
    }


_WORK_WORDS = {
    "commands": "device command",
    "reconciliations": "reconciliation",
    "user_deletions": "user deletion job",
    "comm_key_operations": "communication key change",
    # Only requests whose grant never reached the board: granted access is
    # kept open and revoked (see _keep_admin_leases and the ADMIN_ACCESS_KEPT warning).
    "admin_leases": "unsent temporary administrator access request",
    "firmware_updates": "firmware update",
    "repairs": "attendance repair",
    "force_release_checks": "force release check",
}


def _plural(count: int, words: str) -> str:
    if count == 1:
        return f"1 {words}"
    return f"{count} {words}s"


# ------------------------------------------------------------------ preview


# Queues with attendance on its way to ADD. The other queues hold Oracle
# deliveries and receipts, which ADD does not wait for.
_UNSENT_ATTENDANCE_QUEUES = frozenset(
    {"live", "bulk", "segmented_live", "segmented_bulk", "hikvision_source"})


def _holds_unsent_attendance(connector: Connector) -> bool:
    """The board's last heartbeat still reported attendance it had not sent to ADD."""
    queues = (connector.firmware_diagnostics or {}).get("queues") or []
    return any(queue.get("name") in _UNSENT_ATTENDANCE_QUEUES and (queue.get("records") or 0) > 0
               for queue in queues)


def preview(session: Session, connector: Connector, *, now: datetime | None = None) -> dict:
    """Everything the operator should know before removing (or restoring) a board.

    Read-only. Nothing here blocks a removal: it only says what will stop.
    """
    from zk_add.ords_states import ORDS_IDENTITY_HELD_STATUSES, ORDS_RECONCILIATION_PENDING_STATUSES

    now = now or utc_now()
    zkt = connector.zkt_device
    last_seen = ensure_utc(connector.last_seen_at) if connector.last_seen_at else None
    seen_recently = bool(last_seen and now - last_seen <= RECENT_CONTACT)
    will_cancel = _work_counts(session, connector)
    undelivered = _count_events(session, connector, ORDS_RECONCILIATION_PENDING_STATUSES)
    held = _count_events(session, connector, ORDS_IDENTITY_HELD_STATUSES)
    safe_repairs = _safe_repair_checks(session, connector)
    open_alerts = int(session.scalar(select(func.count(DeviceAlert.id)).where(
        DeviceAlert.connector_id == connector.id, DeviceAlert.state.in_(ACTIVE_ALERT_STATES))) or 0)
    claimants = _serial_claimants(session, connector)
    group = _redundancy_info(session, connector)
    warnings: list[dict] = []
    if connector.removed_at is None and (seen_recently or connector.connected):
        minutes = max(0, int((now - last_seen).total_seconds() // 60)) if last_seen else 0
        ago = "less than a minute" if minutes < 1 else f"{minutes} minute{'s' if minutes != 1 else ''}"
        warnings.append({"code": "SEEN_RECENTLY", "message": (
            f"This board talked to ADD {ago} ago, so it is "
            "probably still powered. Removing it stops ADD accepting its data, but the board "
            "keeps reading the terminal until someone unplugs it or sets it up again.")})
    if connector.removed_at is None and _holds_unsent_attendance(connector):
        warnings.append({"code": "UNSENT_ON_BOARD", "message": (
            "At its last contact this board still held records that had not reached ADD. "
            "Check-ins can be among them. ADD cannot receive them after you remove the board. "
            "Wait until it has sent them, or read the full history again from the terminal "
            "with the new board (Reconciliation).")})
    if undelivered:
        warnings.append({"code": "UNDELIVERED_PUNCHES", "message": (
            f"{undelivered} punch{'es' if undelivered != 1 else ''} from this board "
            f"{'are' if undelivered != 1 else 'is'} still waiting for Oracle. "
            f"{'They' if undelivered != 1 else 'It'} will still be sent.")})
    if held:
        warnings.append({"code": "IDENTITY_HELD_PUNCHES", "message": (
            f"{held} punch{'es' if held != 1 else ''} from this board "
            f"{'are' if held != 1 else 'is'} held for an identity check. "
            "They stay held; release them from Attendance as usual.")})
    if safe_repairs and connector.removed_at is None:
        warnings.append({"code": "SAFE_REPAIR_CONTINUES", "message": (
            f"{_plural(safe_repairs, 'safe repair check')} for this board "
            f"{'keep' if safe_repairs != 1 else 'keeps'} running from saved data; "
            "approved punches are still sent.")})
    stopping = [_plural(count, _WORK_WORDS[key]) for key, count in will_cancel.items() if count]
    if stopping and connector.removed_at is None:
        warnings.append({"code": "WORK_CANCELLED", "message": (
            "These will be stopped (code CONNECTOR_REMOVED): " + ", ".join(stopping) + ".")})
    kept_leases = _split_admin_leases(session, connector)[1]
    if kept_leases:
        people = ", ".join(_lease_user_label(session, lease) for lease in kept_leases)
        terminal = f"terminal S/N {zkt.serial}" if zkt is not None and zkt.serial else "the terminal"
        if connector.removed_at is not None:
            message = (f"Temporary administrator access ({people}) may still be on {terminal} and "
                       "was never revoked. Restoring this board lets ADD revoke it; otherwise "
                       "remove the administrator right at the terminal.")
        else:
            heir = _lease_heir(session, connector)
            message = (f"Temporary administrator access ({people}) may still be on {terminal}. "
                       "It is not cancelled: " + (
                           f"ADD will revoke it through {_name(heir)}." if heir is not None else
                           "no other board reads this terminal, so ADD cannot revoke it after "
                           "removal. Remove the administrator right at the terminal; it stays "
                           "open as overdue until then."))
        warnings.append({"code": "ADMIN_ACCESS_KEPT", "message": message})
    lifted = [row for row in claimants if row["quarantine_lifted_by_removal"]]
    if lifted and connector.removed_at is None:
        warnings.append({"code": "QUARANTINE_LIFTED", "message": (
            "Removing it frees the terminal: " + ", ".join(row["friendly_name"] for row in lifted)
            + " will no longer be quarantined for a duplicate serial.")})
    if group["promote_on_remove"] and connector.removed_at is None:
        warnings.append({"code": "BACKUP_PROMOTED", "message": (
            f"Its backup {group['promote_on_remove']['friendly_name']} will become the main device.")})
    if connector.removed_at is not None:
        relinks = _restore_relinks_to(session, connector)
        conflicting = [row for row in claimants if not row["linked_partner"]
                       and not (relinks is not None and row["connector_id"] == relinks.connector_id)]
        if conflicting:
            warnings.append({"code": "RESTORE_QUARANTINES", "message": (
                "Another board now reads the same terminal ("
                + ", ".join(row["friendly_name"] for row in conflicting)
                + "). If you restore this board, both will be quarantined for a duplicate serial "
                "until one is removed again.")})
    mac_in_use = None
    if connector.removed_at is not None and connector.original_hardware_id:
        mac_in_use = session.scalar(select(Connector).where(
            Connector.hardware_id == connector.original_hardware_id, Connector.id != connector.id))
        if mac_in_use is not None:
            warnings.append({"code": "MAC_REUSED", "message": (
                f"This board has been set up again as {_name(mac_in_use)}, so it cannot be "
                "restored. Remove that device first if you want this one back.")})
    return {
        "connector_id": connector.connector_id,
        "display_name": connector.display_name,
        "friendly_name": _name(connector),
        "confirmation_phrase": connector.display_name,
        "connected": bool(connector.connected),
        "last_seen_at": _iso(connector.last_seen_at),
        "seen_recently": seen_recently,
        "terminal_serial": zkt.serial if zkt else None,
        "will_cancel": will_cancel,
        "undelivered_punches": undelivered,
        "identity_held_punches": held,
        "safe_repair_checks_continuing": safe_repairs,
        "open_alerts": open_alerts,
        "serial_also_claimed_by": claimants,
        "redundancy": group,
        "warnings": warnings,
        **removal_fields(connector),
        "restorable": connector.removed_at is not None and mac_in_use is None,
    }


# ------------------------------------------------------------------ remove


def _replay(session: Session, action: str, connector: Connector, idempotency_key: str) -> dict | None:
    row = session.scalar(select(AuditEvent).where(
        AuditEvent.action == action,
        AuditEvent.target_type == "connector",
        AuditEvent.target_id == connector.connector_id,
        AuditEvent.request_id == idempotency_key,
    ).order_by(AuditEvent.id.desc()).limit(1))
    if row is None:
        return None
    result = (row.after or {}).get("result")
    return {**result, "replayed": True} if isinstance(result, dict) else None


_BUSY_MESSAGE = (
    "ADD is busy with this device right now (it is sending data or another change is "
    "running). Try again in a few seconds."
)


@contextmanager
def _busy_guard(session: Session):
    """Answer 409 DEVICE_BUSY when any statement of a removal waits too long for a lock.

    Not only the first SELECT ... FOR NO KEY UPDATE: renaming hardware_id (a
    unique column) upgrades the row lock at its UPDATE and can wait on the
    KEY SHARE locks of a concurrent insert, and a heartbeat of the other
    serial claimant can deadlock with us. All are retryable, never a 500.
    """
    from zk_add.db import database_busy

    try:
        yield
    except OperationalError as exc:
        code = getattr(getattr(exc, "orig", None), "sqlstate", None) or getattr(
            getattr(exc, "orig", None), "pgcode", None)
        if not (database_busy(exc) or code == "40P01"):
            raise
        session.rollback()
        raise RemovalError(409, "DEVICE_BUSY", _BUSY_MESSAGE) from exc


def _lock_group(session: Session, connector: Connector) -> list[Connector]:
    """Lock the board, its redundancy group and every other claimant of its serial, in id order.

    The other claimants are locked too so a concurrent heartbeat of the
    replacement board (whose duplicate-serial check writes both rows) runs
    either wholly before the removal or after it commits; otherwise it could
    re-quarantine the removed board and raise an alert nothing resolves.
    """
    root = redundancy.group_root_id(connector)
    ids = {connector.id, root}
    members = set(session.scalars(select(Connector.id).where(or_(
        Connector.id.in_(ids), Connector.primary_connector_id.in_(ids)))))
    zkt = connector.zkt_device
    if zkt is not None and zkt.serial:
        members |= set(session.scalars(select(ZKTDevice.connector_id).where(
            ZKTDevice.serial == zkt.serial, ZKTDevice.connector_id.is_not(None))))
    return list(session.scalars(
        select(Connector).where(Connector.id.in_(sorted(members | ids)))
        # FOR NO KEY UPDATE, like every connector lock (child-table inserts
        # take KEY SHARE). Renaming hardware_id upgrades it at the UPDATE.
        .order_by(Connector.id).with_for_update(key_share=True)
        .execution_options(populate_existing=True)))


def _snapshot(connector: Connector) -> dict:
    zkt = connector.zkt_device
    return {
        "hardware_id": connector.hardware_id,
        "original_hardware_id": connector.original_hardware_id,
        "active": bool(connector.active),
        "lifecycle_state": connector.lifecycle_state,
        "redundancy_role": connector.redundancy_role,
        "primary_connector_id": connector.primary_connector_id,
        "serial": zkt.serial if zkt else None,
        "expected_serial": zkt.expected_serial if zkt else None,
        "confirmed_serial": zkt.confirmed_serial if zkt else None,
        "removed_at": _iso(connector.removed_at),
    }


def _expire_command(session: Session, connector: Connector, command: DeviceCommand,
                    now: datetime) -> None:
    """The worker's command-expiry path (worker.py), with code CONNECTOR_REMOVED."""
    from zk_add.service import apply_user_command_terminal_state, reconcile_admin_lease_command

    command.status = "EXPIRED"
    command.completed_at = now
    command.error_code = REMOVED_CODE
    command.error_message = REMOVED_MESSAGE
    session.add(DeviceCommandEvent(command_id=command.id, status="EXPIRED",
                                   details={"code": REMOVED_CODE}))
    if command.command_type == "APPLY_CONFIG":
        from zk_add.comm_keys import reconcile_comm_key_command

        reconcile_comm_key_command(session, connector=connector, command=command, status="EXPIRED",
                                   result={}, error_code=REMOVED_CODE)
    apply_user_command_terminal_state(session, command=command, status="EXPIRED")
    reconcile_admin_lease_command(session, command=command, now=now)


def _cancel_work(session: Session, connector: Connector, *, now: datetime, actor: str,
                 idempotency_key: str, heir: Connector | None = None,
                 kept_leases: dict[str, int] | None = None) -> dict[str, int]:
    """Stop everything still running for the board, with code CONNECTOR_REMOVED.

    Admin leases that may have granted admin are kept first (handed to heir,
    or left OVERDUE); then commands, so user, lease and comm-key state follow
    the same projection the worker's expiry uses; then the jobs that would
    otherwise queue new ones. kept_leases, when given, receives the lease counts.
    """
    from zk_add.attendance_repair import RepairError, control_repair_job
    from zk_add.ota import FirmwareCampaign, FirmwareDeployment, FirmwareDownloadGrant, FirmwareEvent
    from zk_add.reconciliation import control_reconciliation_job
    from zk_add.service import TERMINAL_USER_DELETION_ITEM_STATES, _finalize_user_deletion_job

    counts = dict.fromkeys(_WORK_WORDS, 0)
    reason = f"{REMOVED_CODE}: the device was removed from ADD"

    cancellable_leases, granted_leases = _split_admin_leases(session, connector)
    kept = _keep_admin_leases(session, connector, granted_leases, heir=heir, now=now)
    if kept_leases is not None:
        kept_leases.update(kept)

    for command in _active_commands(session, connector):
        _expire_command(session, connector, command, now)
        counts["commands"] += 1

    for job in _user_deletions(session, connector):
        for item in session.scalars(select(UserDeletionItem).where(UserDeletionItem.job_id == job.id)):
            if item.status in TERMINAL_USER_DELETION_ITEM_STATES:
                continue
            item.status = "CANCELED"
            item.error_code = REMOVED_CODE
            item.error_message = REMOVED_MESSAGE
            item.completed_at = now
            item.updated_at = now
        _finalize_user_deletion_job(session, job=job, connector=connector)
        counts["user_deletions"] += 1

    for operation in _comm_key_operations(session, connector):
        # Operations with a command were already expired with it.
        operation.status = "EXPIRED"
        operation.error_code = REMOVED_CODE
        operation.completed_at = now
        operation.updated_at = now
        counts["comm_key_operations"] += 1

    for lease in cancellable_leases:
        # The grant never reached the board (or failed with its command just
        # now): nothing to revoke, and CANCELLED leaves every lease sweep.
        if lease.state not in ("REQUESTED", "GRANTING", "FAILED"):
            continue
        lease.state = "CANCELLED"
        lease.last_error = f"{REMOVED_CODE}: {REMOVED_MESSAGE}"
        lease.updated_at = now
        counts["admin_leases"] += 1

    for job in _open_reconciliations(session, connector):
        try:
            job = control_reconciliation_job(
                session, job=job, action="cancel", actor=actor, reason=reason,
                idempotency_key=f"remove:{job.id}:{idempotency_key}"[:120])
        except ValueError:
            job.status = "CANCELLED"
            job.wait_reason = reason
            job.completed_at = now
        job.error_code = REMOVED_CODE
        counts["reconciliations"] += 1

    for deployment in _firmware_deployments(session, connector):
        state = "CANCELLED" if deployment.status in CANCELLABLE_DEPLOYMENT_STATES else "FAILED"
        deployment.status = state
        deployment.error_code = REMOVED_CODE
        deployment.error_message = REMOVED_MESSAGE
        deployment.completed_at = now
        deployment.updated_at = now
        session.add(FirmwareEvent(deployment_id=deployment.id, state=state,
                                  details={"code": REMOVED_CODE, "actor": actor}))
        counts["firmware_updates"] += 1
    for grant in session.scalars(select(FirmwareDownloadGrant).where(
            FirmwareDownloadGrant.connector_id == connector.id,
            FirmwareDownloadGrant.expires_at > now)):
        grant.expires_at = now
    session.flush()
    # An update that was only for this board can never finish: close it. One that another
    # device in ADD still needs (its retry included), or that succeeded once, stays as it is.
    still_needed = select(FirmwareDeployment.campaign_id).join(
        Connector, Connector.id == FirmwareDeployment.connector_id).where(or_(
            FirmwareDeployment.status == "SUCCEEDED",
            (Connector.id != connector.id) & Connector.removed_at.is_(None)))
    for campaign in session.scalars(select(FirmwareCampaign).where(
            FirmwareCampaign.status.in_(("ACTIVE", "PAUSED")),
            FirmwareCampaign.id.in_(select(FirmwareDeployment.campaign_id).where(
                FirmwareDeployment.connector_id == connector.id)),
            FirmwareCampaign.id.not_in(still_needed))
            .order_by(FirmwareCampaign.id).with_for_update().execution_options(populate_existing=True)):
        campaign.status = "CANCELLED"
        campaign.pause_reason = REMOVED_MESSAGE
        campaign.updated_at = now
    session.flush()

    from zk_add.attendance_force_release import explain as force_explain

    tasks, items, force_jobs = _force_release_work(session, connector)
    for task in tasks:
        task.status, task.error_code, task.updated_at = "UNAVAILABLE", REMOVED_CODE, now
    for item in items:
        # The job's own STOP transition for a punch that was never released.
        item.status, item.error_code = "STOPPED", "STOPPED"
        item.result = {**(item.result or {}), "reason": force_explain("STOPPED")}
        item.updated_at = now
    counts["force_release_checks"] = len(force_jobs)

    for job in _repairs(session, connector):
        try:
            control_repair_job(session, job=job, action="cancel", actor=actor, reason=reason,
                               idempotency_key=f"remove:{job.id}:{idempotency_key}"[:120])
        except RepairError as exc:
            logger.warning("Removal could not cancel repair job_id=%s code=%s", job.job_id, exc.code)
            continue
        counts["repairs"] += 1
    session.flush()
    return counts


def remove(session: Session, connector: Connector, *, typed_confirmation: str | None,
           reason: str | None, actor: str, idempotency_key: str,
           ip_address: str | None = None) -> dict:
    """Remove a board from ADD in one transaction; the caller commits.

    Returns the result recorded in the audit row, so a repeat with the same
    idempotency key answers exactly the same.
    """
    replay = _replay(session, REMOVE_ACTION, connector, idempotency_key)
    if replay is not None:
        return replay
    if connector.removed_at is not None:
        raise RemovalError(409, "ALREADY_REMOVED", "This device has already been removed from ADD.")
    if not _confirmation_matches(typed_confirmation, connector):
        raise RemovalError(409, "CONFIRMATION_MISMATCH", (
            f'Type the device name "{connector.display_name}" exactly to confirm.'))
    reason = (reason or "").strip()
    if len(reason) < REASON_MIN_LENGTH:
        raise RemovalError(422, "REASON_REQUIRED", (
            f"Say why you are removing this device (at least {REASON_MIN_LENGTH} characters)."))

    with _busy_guard(session):
        return _remove_locked(session, connector, reason=reason, actor=actor,
                              idempotency_key=idempotency_key, ip_address=ip_address)


def _remove_locked(session: Session, connector: Connector, *, reason: str, actor: str,
                   idempotency_key: str, ip_address: str | None) -> dict:
    """The removal once its inputs are valid. Every statement runs under _busy_guard."""
    _lock_group(session, connector)
    # A double-click or client retry can wait on our lock behind its twin:
    # once the twin committed, answer its result rather than ALREADY_REMOVED.
    replay = _replay(session, REMOVE_ACTION, connector, idempotency_key)
    if replay is not None:
        return replay
    if connector.removed_at is not None:
        raise RemovalError(409, "ALREADY_REMOVED", "This device has already been removed from ADD.")
    now = utc_now()
    zkt = connector.zkt_device
    before = _snapshot(connector)
    preview_before = preview(session, connector, now=now)

    heir = _lease_heir(session, connector)
    kept_leases: dict[str, int] = {}
    cancelled = _cancel_work(session, connector, now=now, actor=actor,
                             idempotency_key=idempotency_key, heir=heir, kept_leases=kept_leases)

    revoked: list[int] = []
    for credential in session.scalars(select(ConnectorCredential).where(
            ConnectorCredential.connector_id == connector.id,
            ConnectorCredential.active.is_(True),
            ConnectorCredential.revoked_at.is_(None)).order_by(ConnectorCredential.id)):
        # revoked_at == removed_at marks exactly the tokens Restore gives back.
        credential.active = False
        credential.revoked_at = now
        revoked.append(credential.id)

    original = connector.hardware_id
    connector.active = False
    connector.connected = False
    connector.lifecycle_state = REMOVED_LIFECYCLE
    connector.removed_at = now
    connector.removed_by = actor
    connector.removed_reason = reason
    connector.original_hardware_id = original
    connector.hardware_id = f"removed:{connector.id}:{original}"[:120]
    connector.updated_at = now
    session.flush()

    from zk_add.service import close_alert_row

    resolved_alerts = 0
    for alert in session.scalars(select(DeviceAlert).where(
            DeviceAlert.connector_id == connector.id,
            DeviceAlert.state.in_(ACTIVE_ALERT_STATES))):
        if alert.code == "ADMIN_REVOKE_OVERDUE" and kept_leases.get("left_open"):
            # Admin may still be on the terminal and nothing can revoke it:
            # this alert is the signal, so removal never resolves it.
            continue
        close_alert_row(alert, resolution={"kind": REMOVED_ALERT_RESOLUTION, "actor": actor},
                        touch_last_seen=False, now=now)
        resolved_alerts += 1
    # The /status page and the APEX mirror drop the board; the row is
    # recreated with a fresh "since" if the board is ever restored.
    session.execute(delete(PublicDeviceStatus).where(PublicDeviceStatus.connector_id == connector.id))

    promoted = redundancy.detach_member(session, connector, actor=actor)
    cleared_ids = redundancy.reevaluate_serial(session, zkt.serial) if zkt is not None else []
    session.flush()
    cleared = [session.get(Connector, pk) for pk in cleared_ids]

    result = {
        "connector_id": connector.connector_id,
        "display_name": connector.display_name,
        "friendly_name": preview_before["friendly_name"],
        **removal_fields(connector),
        "terminal_serial": zkt.serial if zkt else None,
        "cancelled": cancelled,
        "revoked_credentials": len(revoked),
        "resolved_alerts": resolved_alerts,
        "undelivered_punches": preview_before["undelivered_punches"],
        "identity_held_punches": preview_before["identity_held_punches"],
        "promoted": _brief(promoted),
        "cleared_quarantine": [_brief(row) for row in cleared if row is not None],
        "admin_leases_handed_over": kept_leases.get("handed_over", 0),
        "admin_leases_left_open": kept_leases.get("left_open", 0),
        "admin_leases_revoked_by": _brief(heir) if kept_leases.get("handed_over") else None,
        "replayed": False,
    }
    append_audit(
        session,
        actor=actor,
        action=REMOVE_ACTION,
        target_type="connector",
        target_id=connector.connector_id,
        outcome="SUCCESS",
        ip_address=ip_address,
        request_id=idempotency_key,
        before={**before, "reason": reason},
        after={**_snapshot(connector), "revoked_credential_ids": revoked,
               "cleared_quarantine_connector_ids": cleared_ids, "result": result},
    )
    return result


# ------------------------------------------------------------------ restore


def restore(session: Session, connector: Connector, *, reason: str | None, actor: str,
            idempotency_key: str, ip_address: str | None = None) -> dict:
    """Put a removed board back with its old token; the caller commits.

    The firmware never re-onboards by itself, so the board needs exactly the
    credentials it held. A restored board that now shares its terminal with an
    unlinked board is quarantined again by the normal rule: that is the honest
    state, and the preview warns about it.
    """
    replay = _replay(session, RESTORE_ACTION, connector, idempotency_key)
    if replay is not None:
        return replay
    if connector.removed_at is None:
        raise RemovalError(409, "NOT_REMOVED", "This device is not removed from ADD.")
    with _busy_guard(session):
        return _restore_locked(session, connector, reason=reason, actor=actor,
                               idempotency_key=idempotency_key, ip_address=ip_address)


def _restore_locked(session: Session, connector: Connector, *, reason: str | None, actor: str,
                    idempotency_key: str, ip_address: str | None) -> dict:
    """The restore itself. Every statement runs under _busy_guard."""
    from zk_add.service import auto_certify_zkt

    _lock_group(session, connector)
    replay = _replay(session, RESTORE_ACTION, connector, idempotency_key)
    if replay is not None:
        return replay
    if connector.removed_at is None:
        raise RemovalError(409, "NOT_REMOVED", "This device is not removed from ADD.")
    original = connector.original_hardware_id
    if not original and connector.hardware_id.startswith("removed:"):
        original = connector.hardware_id.split(":", 2)[2]  # "removed:<id>:<mac>"
    original = original or connector.hardware_id
    holder = session.scalar(select(Connector).where(
        Connector.hardware_id == original, Connector.id != connector.id))
    if holder is not None:
        raise RemovalError(409, "MAC_REUSED", (
            f"This board has been set up again as {_name(holder)}. Remove that device first "
            "if you want this one back."))
    now = utc_now()
    reason = (reason or "").strip() or "One-click restore by operator"
    before = _snapshot(connector)
    removed_at = ensure_utc(connector.removed_at)
    restored: list[int] = []
    for credential in session.scalars(select(ConnectorCredential).where(
            ConnectorCredential.connector_id == connector.id,
            ConnectorCredential.revoked_at.is_not(None)).order_by(ConnectorCredential.id)):
        if ensure_utc(credential.revoked_at) == removed_at:
            credential.active = True
            credential.revoked_at = None
            restored.append(credential.id)
    connector.hardware_id = original
    connector.active = True
    connector.connected = False
    connector.lifecycle_state = "OFFLINE"
    connector.removed_at = None
    connector.removed_by = None
    connector.removed_reason = None
    connector.original_hardware_id = None
    connector.updated_at = now
    session.flush()
    # Removal unlinked a -DUP backup (detach_member). Re-run the name rule
    # first, so the restored backup rejoins its main device instead of the
    # check below quarantining that healthy main for a duplicate serial.
    if redundancy.dup_base(connector) is not None:
        redundancy.link_by_name(session, connector, actor=actor, ip_address=ip_address)
        session.flush()

    zkt = connector.zkt_device
    # The -DUP board that took over when this main device was removed becomes
    # its backup again now. The same name rule would do it at that board's next
    # report, but a silent backup would leave the restored main device blocked.
    if zkt is not None:
        for row in redundancy.serial_conflicts(session, zkt):
            other = session.get(Connector, row.connector_id)
            if other is not None and redundancy.dup_base(other) is not None:
                redundancy.link_by_name(session, other, actor=actor, ip_address=ip_address)
        session.flush()
    requarantined: list[int] = []
    cleared_ids: list[int] = []
    conflicts: list[ZKTDevice] = []
    if zkt is not None and zkt.serial:
        cleared_ids = redundancy.reevaluate_serial(session, zkt.serial)
        # An online claimant re-runs the duplicate check now, so a conflict
        # shows at once instead of at that board's next heartbeat.
        conflicts = redundancy.serial_conflicts(session, zkt)
        for row in conflicts:
            other = session.get(Connector, row.connector_id)
            if other is not None and row.online:
                auto_certify_zkt(session, other, row)
                requarantined.append(other.id)
        session.flush()

    result = {
        "connector_id": connector.connector_id,
        "display_name": connector.display_name,
        "friendly_name": _name(connector),
        **removal_fields(connector),
        "hardware_id": connector.hardware_id,
        "restored_credentials": len(restored),
        # Also true when the other board is silent: then both are quarantined
        # at the next heartbeat of the restored board.
        "duplicate_serial_quarantine": bool(conflicts),
        "cleared_quarantine": [_brief(session.get(Connector, pk)) for pk in cleared_ids],
        "replayed": False,
    }
    append_audit(
        session,
        actor=actor,
        action=RESTORE_ACTION,
        target_type="connector",
        target_id=connector.connector_id,
        outcome="SUCCESS",
        ip_address=ip_address,
        request_id=idempotency_key,
        before=before,
        after={**_snapshot(connector), "reason": reason, "restored_credential_ids": restored,
               "requarantined_connector_ids": requarantined, "result": result},
    )
    return result


# ------------------------------------------------------------------ listing


def removed_devices(session: Session) -> list[dict]:
    """Removed connectors, newest removal first (Fleet > Removed)."""
    rows = session.scalars(select(Connector).where(Connector.removed_at.is_not(None))
                           .order_by(Connector.removed_at.desc(), Connector.id.desc())).all()
    out = []
    for row in rows:
        zkt = row.zkt_device
        out.append({
            "connector_id": row.connector_id,
            "display_name": row.display_name,
            "friendly_name": _name(row),
            "zone_id": row.zone_id,
            "zone_name": row.zone_name,
            "device_id": row.device_id,
            "terminal_serial": zkt.serial if zkt else None,
            "last_seen_at": _iso(row.last_seen_at),
            **removal_fields(row),
        })
    return out


# ------------------------------------------------------------------ live session


async def close_live_session(connector_id: str) -> bool:
    """Close the removed board's open device socket with the auth-revoked code.

    Sockets held by another uvicorn worker are refused at their next message
    (web.persist_envelope raises ConnectorNotInService).
    """
    from zk_add.realtime import connector_hub

    websocket = connector_hub.current(connector_id)
    if websocket is None:
        return False
    try:
        await asyncio.wait_for(
            websocket.close(code=AUTH_REVOKED_CLOSE_CODE, reason="Removed from ADD"), timeout=3)
        return True
    except Exception:
        return False


_refusal_log_lock = threading.Lock()
_refusal_logged: dict[str, float] = {}
REFUSAL_LOG_INTERVAL_SECONDS = 300.0


def log_refused_message(connector_id: str) -> None:
    """One log line per removed board per five minutes; a powered board retries forever."""
    now = time.monotonic()
    with _refusal_log_lock:
        last = _refusal_logged.get(connector_id)
        if last is not None and now - last < REFUSAL_LOG_INTERVAL_SECONDS:
            return
        _refusal_logged[connector_id] = now
        if len(_refusal_logged) > 1000:
            _refusal_logged.clear()
    logger.info("ADD refused a message from a removed device connector_id=%s", connector_id)
