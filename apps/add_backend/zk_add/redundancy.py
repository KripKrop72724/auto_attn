"""-DUP backup ESPs: the name rule, redundancy roles, and the serial-claim rule.

A zone may run a second ESP on the same terminal for redundancy. It is named
like its main device plus a DUP suffix ("LF-ZONE-SWAT-01-DUP"). ADD links it
to the main device (redundancy_role BACKUP, primary_connector_id), and the two
boards then stop counting as a duplicate-serial conflict.

Every check that asks "does another board claim this terminal serial?" must go
through serial_conflicts(), so removed boards and linked partners are ignored
the same way everywhere.
"""
from __future__ import annotations

import re

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from zk_add.models import Connector, ZKTDevice

ROLE_STANDALONE = "STANDALONE"
ROLE_PRIMARY = "PRIMARY"
ROLE_BACKUP = "BACKUP"
ROLES = (ROLE_STANDALONE, ROLE_PRIMARY, ROLE_BACKUP)
# redundancy_linked_by of a backup that became the only main device because its
# main device was removed (redundancy_linked_at stays None). Unlike an operator
# unlink, the name rule may link it again to a replacement main device.
HANDOVER_ACTOR = "system:handover"
# pg_advisory_xact_lock namespace for "one ingest at a time per linked group".
_GROUP_INGEST_LOCK_NAMESPACE = 0x0ADDDE0

# "<base>-DUP", "<base>_dup", "<base> DUP", "<base>-DUP2" (case-insensitive).
_DUP_SUFFIX = re.compile(r"^(?P<base>.*?\S)[ _-]+DUP(?P<number>\d{0,2})$", re.IGNORECASE)


def parse_dup(value: str | None) -> tuple[str, int] | None:
    """Return (base name, backup number) when the value carries a DUP suffix.

    "LF-ZONE-SWAT-01-DUP" -> ("LF-ZONE-SWAT-01", 1); "LF-ZONE-SWAT-01-DUP2" -> 2.
    Anything without the suffix (or a bare "DUP") returns None.
    """
    match = _DUP_SUFFIX.match((value or "").strip())
    if match is None:
        return None
    number = int(match.group("number") or 1)
    return match.group("base").strip(), max(number, 1)


def dup_base(connector: Connector) -> str | None:
    """The main device's name a -DUP board points at (zone_name first, then zone_id)."""
    for value in (connector.zone_name, connector.zone_id):
        parsed = parse_dup(value)
        if parsed is not None:
            return parsed[0]
    return None


def in_service(connector: Connector | None) -> bool:
    """True for a connector that is part of the fleet (not removed from ADD)."""
    return bool(connector is not None and connector.active and connector.removed_at is None)


def group_root_id(connector: Connector) -> int:
    """The id of the main device of the connector's redundancy group (itself when not a backup)."""
    if connector.redundancy_role == ROLE_BACKUP and connector.primary_connector_id:
        return connector.primary_connector_id
    return connector.id


def same_group(left: Connector, right: Connector) -> bool:
    """True when both connectors are linked into one main-plus-backups group."""
    if left.id == right.id:
        return True
    if ROLE_BACKUP not in (left.redundancy_role, right.redundancy_role):
        return False
    return group_root_id(left) == group_root_id(right)


def pair_supported(left: Connector, right: Connector) -> bool:
    """Backups are supported only for legacy ZKT capture.

    Both boards must compute the same event_uid for the same punch, which holds
    for the legacy ZKT path (terminal time + serial + punch + user). Hikvision
    ids carry a per-board source epoch and 2.7 custody ids a per-board journal
    epoch, so such pairs would deliver every punch twice and stay quarantined.
    """
    for connector in (left, right):
        if (connector.firmware_family or "zkt") != "zkt" or connector.zkt_custody_enabled:
            return False
    return True


def partners_exempt(left: Connector, right: Connector) -> bool:
    """True when two connectors may share a terminal serial without quarantine."""
    return same_group(left, right) and pair_supported(left, right)


def serial_conflicts(session: Session, zkt: ZKTDevice, serial: str | None = None) -> list[ZKTDevice]:
    """Other in-service terminal rows that claim this serial and are not linked partners.

    Removed (or otherwise inactive) connectors never conflict: their rows keep
    the serial so undelivered punches keep their terminal provenance.
    """
    value = serial if serial is not None else zkt.serial
    if not value:
        return []
    rows = session.scalars(
        select(ZKTDevice)
        .join(Connector, Connector.id == ZKTDevice.connector_id)
        .where(
            ZKTDevice.serial == value,
            ZKTDevice.id != zkt.id,
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
        )
        .order_by(ZKTDevice.id.asc())
    ).all()
    me = session.get(Connector, zkt.connector_id)
    if me is None:
        return list(rows)
    conflicts: list[ZKTDevice] = []
    for row in rows:
        other = session.get(Connector, row.connector_id)
        if other is not None and partners_exempt(me, other):
            continue
        conflicts.append(row)
    return conflicts


def group_backups(session: Session, primary: Connector) -> list[Connector]:
    """In-service backups linked to this main device, oldest link first."""
    rows = session.scalars(
        select(Connector).where(
            Connector.primary_connector_id == primary.id,
            Connector.redundancy_role == ROLE_BACKUP,
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
        )
    ).all()
    return sorted(rows, key=lambda row: (row.redundancy_linked_at is None, row.redundancy_linked_at
                                         or row.created_at, row.id))


def detach_member(session: Session, connector: Connector, *, actor: str) -> Connector | None:
    """Take a connector out of its redundancy group (it is being removed or unlinked).

    - A backup is unlinked; a main device left without backups becomes STANDALONE.
    - A main device hands over to its oldest backup, which becomes the main
      device; any other backups are re-pointed to it.
    Returns the connector that became the main device, if any.
    """
    promoted: Connector | None = None
    if connector.redundancy_role == ROLE_BACKUP:
        primary = session.get(Connector, connector.primary_connector_id) if connector.primary_connector_id else None
        connector.redundancy_role = ROLE_STANDALONE
        connector.primary_connector_id = None
        connector.redundancy_linked_by = None
        connector.redundancy_linked_at = None
        session.flush()
        if primary is not None and primary.redundancy_role == ROLE_PRIMARY and not group_backups(session, primary):
            primary.redundancy_role = ROLE_STANDALONE
    elif connector.redundancy_role == ROLE_PRIMARY:
        from zk_add.time_utils import utc_now

        now = utc_now()
        backups = group_backups(session, connector)
        connector.redundancy_role = ROLE_STANDALONE
        if backups:
            promoted = backups[0]
            promoted.redundancy_role = ROLE_PRIMARY if len(backups) > 1 else ROLE_STANDALONE
            promoted.primary_connector_id = None
            if len(backups) > 1:
                promoted.redundancy_linked_by = actor
                promoted.redundancy_linked_at = now
            else:
                # Not an operator unlink: the name rule may link it to a
                # replacement main device (the actor is in the removal audit).
                promoted.redundancy_linked_by = HANDOVER_ACTOR
                promoted.redundancy_linked_at = None
            for other in backups[1:]:
                other.primary_connector_id = promoted.id
                other.redundancy_linked_by = actor
                other.redundancy_linked_at = now
    session.flush()
    return promoted


def reevaluate_serial(session: Session, serial: str | None) -> list[int]:
    """Lift the duplicate-serial quarantine from claimants that no longer conflict.

    Run after a board is removed from ADD or linked/unlinked as a backup. Today
    a quarantine only clears on the heartbeating board's own next heartbeat, so
    an offline or quiet claimant would otherwise stay quarantined. Returns the
    ids of the connectors that were cleared. Claimants that still conflict keep
    their quarantine; certification is fully recomputed at their next heartbeat.
    """
    if not serial:
        return []
    from zk_add.service import auto_certify_zkt, resolve_on_evidence

    cleared: list[int] = []
    rows = session.scalars(
        select(ZKTDevice)
        .join(Connector, Connector.id == ZKTDevice.connector_id)
        .where(ZKTDevice.serial == serial, Connector.active.is_(True), Connector.removed_at.is_(None))
        .order_by(ZKTDevice.id.asc())
    ).all()
    for zkt in rows:
        connector = session.get(Connector, zkt.connector_id)
        if connector is None or serial_conflicts(session, zkt):
            continue
        was_quarantined = (
            connector.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
            or zkt.certification_state == "QUARANTINED"
        )
        resolve_on_evidence(session, connector, code="QUARANTINED_DUPLICATE_SERIAL",
                            kind="SERIAL_NO_LONGER_DUPLICATED")
        if connector.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL":
            connector.lifecycle_state = "ONLINE" if connector.connected else "OFFLINE"
        if zkt.certification_state == "QUARANTINED" and zkt.writes_disabled_reason == "DUPLICATE_SERIAL":
            zkt.certification_state = "READ_ONLY"
            zkt.writes_disabled_reason = None
        if zkt.online:
            auto_certify_zkt(session, connector, zkt)
        if was_quarantined:
            cleared.append(connector.id)
    return cleared


def provenance_hardware_id(connector: Connector) -> str:
    """The board's real MAC for punch provenance, even after it was removed from ADD.

    Removal renames hardware_id to "removed:<id>:<mac>" so the MAC can onboard
    again, but approvals, force releases and repair checks prove a punch's
    source with the board's MAC. Comparing against the renamed value would
    block every approved punch the removed board still has to deliver, so
    those checks read the original MAC while the board is removed.
    """
    if connector.removed_at is not None and connector.original_hardware_id:
        return connector.original_hardware_id
    return connector.hardware_id


# ---------------------------------------------------------------------------
# Linking, group state and the single-writer rule (track E1).
# ---------------------------------------------------------------------------
from fastapi import HTTPException  # noqa: E402
from sqlalchemy import func, or_  # noqa: E402

NAME_RULE_ACTOR = "system:name-rule"

STATE_OK = "OK"
STATE_NO_PRIMARY = "NO_PRIMARY"
STATE_AMBIGUOUS_PRIMARY = "AMBIGUOUS_PRIMARY"
STATE_SERIAL_DIFFERS = "SERIAL_DIFFERS"
STATE_NAME_MISMATCH = "NAME_MISMATCH"
STATE_UNSUPPORTED_FAMILY = "UNSUPPORTED_FAMILY"
GROUP_STATES = (STATE_OK, STATE_NO_PRIMARY, STATE_AMBIGUOUS_PRIMARY, STATE_SERIAL_DIFFERS,
                STATE_NAME_MISMATCH, STATE_UNSUPPORTED_FAMILY)

# One writer per terminal: a backup still reads attendance and its own user
# list, but anything that changes the terminal goes through the main device,
# so two boards never race on users, admin leases, restarts or the COMM key.
BACKUP_BLOCKED_COMMANDS = frozenset({
    "CREATE_USER", "UPDATE_USER", "DELETE_USER", "GRANT_TEMP_ADMIN", "RESTART_ZKT",
})
TERMINAL_KEY_MODE = "ESP_AND_TERMINAL"
WRITES_OFF_BACKUP = "REDUNDANT_BACKUP"
_WRITE_CAPABILITIES = ("user_write", "create_user", "delete_user", "admin_lease",
                       "protocol_restart", "telnet_recovery")
_ACTIVE_LEASE_STATES = ("REQUESTED", "GRANTING", "ACTIVE", "REVOKING", "OVERDUE")
_ACTIVE_DELETION_STATES = ("QUEUED", "RUNNING", "CANCEL_REQUESTED")
_FINISHED_RECONCILIATION_STATES = ("COMPLETED", "CANCELLED", "FAILED", "INVALIDATED")


class RedundancyRefused(HTTPException, ValueError):
    """A refusal with a stable code that is safe on every path.

    It is an HTTPException, so a route that lets it through answers
    {"detail": {"code", "message"}} with its status; it is also a ValueError,
    so the many routes and worker loops that already turn a ValueError into a
    409 (or skip the item) keep working unchanged. str() is the plain message,
    which ends with the code so string-detail routes still carry it.
    """

    def __init__(self, code: str, message: str, *, status_code: int = 409) -> None:
        self.code = code
        self.message = f"{message} ({code})"
        HTTPException.__init__(self, status_code=status_code,
                               detail={"code": code, "message": self.message})

    def __str__(self) -> str:
        return self.message


def backup_read_only() -> RedundancyRefused:
    return RedundancyRefused(
        "BACKUP_READ_ONLY",
        "Use the main device. This backup ESP only reads attendance; user changes, admin access "
        "and machine restarts go through the main device")


def not_in_service() -> RedundancyRefused:
    return RedundancyRefused(
        "NOT_IN_SERVICE",
        "This device is removed from ADD or switched off, so it takes no requests")


def grouped_terminal_key() -> RedundancyRefused:
    return RedundancyRefused(
        "GROUPED_TERMINAL_KEY",
        "This machine is read by a main and a backup ESP. Changing the machine's key through one "
        "of them would lock the other out, so only an ESP-only key change is allowed")


def is_grouped(connector: Connector) -> bool:
    """True for a main device with backups or a backup (linked or still looking for its main)."""
    return connector.redundancy_role in (ROLE_PRIMARY, ROLE_BACKUP)


def handed_over(connector: Connector) -> bool:
    """A former backup now serving alone as the main device after its main device was removed."""
    return (connector.redundancy_role == ROLE_STANDALONE and connector.redundancy_linked_at is None
            and connector.redundancy_linked_by == HANDOVER_ACTOR)


def lock_group_ingest(session: Session, connector: Connector) -> None:
    """Make the boards of one linked group ingest one at a time (PostgreSQL only).

    A main device and its backup report the same punch (same event_uid) within
    milliseconds. Without a shared lock both see no row and the second insert
    fails on the unique index, rejecting its whole batch. Held until commit, so
    the second board sees the first board's rows and settles them as
    duplicates. Standalone boards take no lock and run no query.
    """
    if not is_grouped(connector):
        return
    if session.get_bind().dialect.name != "postgresql":
        return
    session.execute(text("SELECT pg_advisory_xact_lock(:ns, :gid)"),
                    {"ns": _GROUP_INGEST_LOCK_NAMESPACE, "gid": group_root_id(connector)})


def command_refusal(connector: Connector, command_type: str,
                    payload: dict | None = None) -> RedundancyRefused | None:
    """Why ADD must not send this command to this board, or None.

    Shared by command creation and the worker's dispatch loop, so a command
    queued before a board became a backup (or was removed) is not sent either.
    """
    if not in_service(connector):
        return not_in_service()
    terminal_key = command_type == "APPLY_CONFIG" and (payload or {}).get("mode") == TERMINAL_KEY_MODE
    if connector.redundancy_role == ROLE_BACKUP and (command_type in BACKUP_BLOCKED_COMMANDS or terminal_key):
        return backup_read_only()
    if terminal_key and is_grouped(connector):
        return grouped_terminal_key()
    return None


def require_command_allowed(connector: Connector, command_type: str, payload: dict | None = None) -> None:
    refusal = command_refusal(connector, command_type, payload)
    if refusal is not None:
        raise refusal


def require_terminal_writer(connector: Connector) -> None:
    """User writes and admin leases: only an in-service board that is not a backup."""
    if not in_service(connector):
        raise not_in_service()
    if connector.redundancy_role == ROLE_BACKUP:
        raise backup_read_only()


def make_backup_read_only(zkt: ZKTDevice) -> None:
    """The certification a backup gets: it reads, it never writes."""
    zkt.certification_state = "READ_ONLY"
    zkt.writes_disabled_reason = WRITES_OFF_BACKUP
    zkt.capability_profile = {
        **(zkt.capability_profile or {}),
        **{capability: False for capability in _WRITE_CAPABILITIES},
    }


def primary_candidates(session: Session, connector: Connector) -> list[Connector]:
    """In-service, non-spare, non-backup boards of the same family named like the DUP's base."""
    base = dup_base(connector)
    if base is None:
        return []
    key = base.upper()
    rows = session.scalars(
        select(Connector).where(
            Connector.id != connector.id,
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
            Connector.is_spare.is_(False),
            Connector.redundancy_role != ROLE_BACKUP,
            or_(func.upper(Connector.zone_name) == key, func.upper(Connector.zone_id) == key),
        ).order_by(Connector.id.asc())
    ).all()
    family = connector.firmware_family or "zkt"
    return [row for row in rows
            if (row.firmware_family or "zkt") == family and pair_supported(connector, row)]


def _serials(*connectors: Connector) -> list[str]:
    values: list[str] = []
    for connector in connectors:
        zkt = connector.zkt_device
        if zkt is not None and zkt.serial and zkt.serial not in values:
            values.append(zkt.serial)
    return values


def _link(backup: Connector, primary: Connector, *, actor: str) -> None:
    from zk_add.time_utils import utc_now

    now = utc_now()
    backup.redundancy_role = ROLE_BACKUP
    backup.primary_connector_id = primary.id
    backup.redundancy_linked_by = actor
    backup.redundancy_linked_at = now
    if primary.redundancy_role != ROLE_PRIMARY:
        primary.redundancy_role = ROLE_PRIMARY
        primary.primary_connector_id = None
        primary.redundancy_linked_by = actor
        primary.redundancy_linked_at = now


def role_snapshot(*connectors: Connector) -> dict:
    """Before/after evidence for audit rows: role, main device and serial per board."""
    return {
        connector.connector_id: {
            "role": connector.redundancy_role,
            "primary_connector_id": connector.primary_connector_id,
            "serial": connector.zkt_device.serial if connector.zkt_device else None,
        }
        for connector in connectors
    }


def link_by_name(session: Session, connector: Connector, *, actor: str = NAME_RULE_ACTOR,
                 ip_address: str | None = None, respect_operator_unlink: bool = True) -> str | None:
    """Apply the -DUP name rule to one board. Returns its group state, or None when not named DUP.

    Only links: an existing link, a main device and a board an operator
    unlinked by hand (STANDALONE with redundancy_linked_at set) are never
    changed automatically. Exactly one candidate main links; none leaves the
    board a BACKUP with NO_PRIMARY; several leave it AMBIGUOUS_PRIMARY for the
    operator.
    """
    if dup_base(connector) is None or not in_service(connector) or connector.is_spare:
        return None
    if connector.redundancy_role == ROLE_PRIMARY:
        return None
    if connector.redundancy_role == ROLE_BACKUP and connector.primary_connector_id:
        return None
    if (respect_operator_unlink and connector.redundancy_role == ROLE_STANDALONE
            and connector.redundancy_linked_at is not None):
        return None
    if connector.redundancy_role == ROLE_STANDALONE and not pair_supported(connector, connector):
        return None  # Hikvision / 2.7 custody: never a backup, it stays a separate device
    candidates = primary_candidates(session, connector)
    if handed_over(connector) and len(candidates) != 1:
        return None  # serving alone as the main device: never demoted to a waiting backup
    if len(candidates) != 1:
        connector.redundancy_role = ROLE_BACKUP
        session.flush()
        expire_refused_commands(session, connector)
        return STATE_AMBIGUOUS_PRIMARY if candidates else STATE_NO_PRIMARY
    primary = candidates[0]
    if len(_serials(connector, primary)) > 1:
        # Both boards already report a terminal and they differ, so they do not
        # read the same terminal: never auto-link them (LINK refuses SERIAL_DIFFERS).
        return None
    before = role_snapshot(connector, primary)
    _link(connector, primary, actor=actor)
    session.flush()
    expire_refused_commands(session, connector)
    from zk_add.audit import append_audit

    append_audit(
        session, actor=actor, action="DEVICE_REDUNDANCY_LINKED", target_type="connector",
        target_id=connector.connector_id, outcome="SUCCESS", ip_address=ip_address,
        before=before,
        after={**role_snapshot(connector, primary), "rule": "DUP_NAME",
               "primary": primary.connector_id},
    )
    for serial in _serials(connector, primary):
        reevaluate_serial(session, serial)
    return STATE_OK


def group_primary(session: Session, connector: Connector) -> Connector | None:
    if connector.redundancy_role == ROLE_BACKUP and connector.primary_connector_id:
        return session.get(Connector, connector.primary_connector_id)
    if connector.redundancy_role == ROLE_PRIMARY:
        return connector
    return None


def group_members(session: Session, connector: Connector) -> list[Connector]:
    """The main device first, then its in-service backups (just the board itself when standalone)."""
    primary = group_primary(session, connector)
    if primary is None:
        return [connector]
    members = [primary, *group_backups(session, primary)]
    if connector not in members:
        members.append(connector)
    return members


def partner_ids(session: Session, connector: Connector) -> set[int]:
    """Ids of the other in-service boards that may share this board's punches (no query when standalone)."""
    if not is_grouped(connector):
        return set()
    return {
        member.id for member in group_members(session, connector)
        if member.id != connector.id and in_service(member) and partners_exempt(connector, member)
    }


def former_terminal_siblings(session: Session, connector: Connector, owner_ids: set[int]) -> set[int]:
    """Owners (of punches or Oracle receipts) that once shared this board's terminal.

    A removed board, or one an operator unlinked, may own punches this board
    also read from the same terminal. Its receipt or event is a sibling
    duplicate, not a foreign one. Queries only when there are owners to check.
    """
    zkt = connector.zkt_device
    serials = {value for value in ((zkt.serial, zkt.confirmed_serial) if zkt else ()) if value}
    owner_ids = {owner_id for owner_id in owner_ids if owner_id is not None and owner_id != connector.id}
    if not serials or not owner_ids:
        return set()
    rows = session.execute(
        select(Connector, ZKTDevice)
        .join(ZKTDevice, ZKTDevice.connector_id == Connector.id)
        .where(Connector.id.in_(owner_ids),
               or_(ZKTDevice.serial.in_(serials), ZKTDevice.confirmed_serial.in_(serials)))
    ).all()
    return {
        owner.id for owner, _zkt in rows
        if pair_supported(connector, owner) and (not in_service(owner) or not same_group(connector, owner))
    }


def group_state(session: Session, connector: Connector) -> str:
    """OK, NO_PRIMARY, AMBIGUOUS_PRIMARY, SERIAL_DIFFERS, NAME_MISMATCH or UNSUPPORTED_FAMILY."""
    named = dup_base(connector) is not None
    role = connector.redundancy_role
    unlinked_dup = role == ROLE_BACKUP and not connector.primary_connector_id
    if role == ROLE_STANDALONE:
        if (not named or connector.redundancy_linked_at is not None or handed_over(connector)
                or not pair_supported(connector, connector)):
            return STATE_OK
        unlinked_dup = True  # named as a backup, not linked yet
    if unlinked_dup:
        return STATE_AMBIGUOUS_PRIMARY if len(primary_candidates(session, connector)) > 1 \
            else STATE_NO_PRIMARY
    primary = group_primary(session, connector)
    if primary is None or not in_service(primary):
        return STATE_NO_PRIMARY
    members = group_members(session, connector)
    if any(not pair_supported(primary, member) for member in members):
        return STATE_UNSUPPORTED_FAMILY
    if len(_serials(*members)) > 1:
        return STATE_SERIAL_DIFFERS
    backups = [member for member in members if member.redundancy_role == ROLE_BACKUP]
    if any(dup_base(member) is None for member in backups):
        return STATE_NAME_MISMATCH
    return STATE_OK


def redundancy_summary(connector: Connector) -> dict:
    """The "redundancy" block of a device row. Never queries for a standalone board."""
    from sqlalchemy.orm import object_session

    named = dup_base(connector) is not None
    summary = {
        "role": connector.redundancy_role or ROLE_STANDALONE,
        "primary_connector_id": None,
        "primary_display_name": None,
        "backup_connector_ids": [],
        "group_state": STATE_OK,
        "dup_name": named,
    }
    if summary["role"] == ROLE_STANDALONE and (
            not named or connector.redundancy_linked_at is not None or handed_over(connector)):
        return summary
    session = object_session(connector)
    if session is None:
        return summary
    primary = group_primary(session, connector)
    if primary is not None and primary.id != connector.id:
        from zk_add.device_names import naming_for

        summary["primary_connector_id"] = primary.connector_id
        summary["primary_display_name"] = naming_for(primary).get("friendly_name") or primary.display_name
    if connector.redundancy_role == ROLE_PRIMARY:
        summary["backup_connector_ids"] = [row.connector_id for row in group_backups(session, connector)]
    summary["group_state"] = group_state(session, connector)
    return summary


def _connector_by_uuid(session: Session, connector_id: str | None) -> Connector | None:
    if not connector_id:
        return None
    return session.scalar(select(Connector).where(Connector.connector_id == connector_id))


def _group_busy(session: Session, members: list[Connector]) -> RedundancyRefused | None:
    """A role swap mid-operation would leave the old writer's work stranded, so it waits."""
    from zk_add.models import ReconciliationJob, TemporaryAdminLease, UserDeletionJob

    ids = [member.id for member in members]
    zkt_ids = [member.zkt_device.id for member in members if member.zkt_device is not None]
    if zkt_ids and session.scalar(select(TemporaryAdminLease.id).where(
            TemporaryAdminLease.zkt_device_id.in_(zkt_ids),
            TemporaryAdminLease.state.in_(_ACTIVE_LEASE_STATES)).limit(1)) is not None:
        return RedundancyRefused(
            "ADMIN_LEASE_ACTIVE",
            "Temporary admin access is active on this machine. Wait for it to end first")
    if session.scalar(select(UserDeletionJob.id).where(
            UserDeletionJob.connector_id.in_(ids),
            UserDeletionJob.status.in_(_ACTIVE_DELETION_STATES)).limit(1)) is not None:
        return RedundancyRefused(
            "USER_DELETION_RUNNING", "People are being removed from this machine. Wait for it to finish")
    if session.scalar(select(ReconciliationJob.id).where(
            ReconciliationJob.connector_id.in_(ids),
            ReconciliationJob.status.not_in(_FINISHED_RECONCILIATION_STATES)).limit(1)) is not None:
        return RedundancyRefused(
            "RECONCILIATION_RUNNING", "A recover-attendance job is running here. Wait for it to finish")
    return None


def link_members(session: Session, backup: Connector, primary: Connector, *, actor: str) -> list[Connector]:
    """Operator LINK: make `backup` a backup of `primary`. Returns every board whose row changed."""
    if primary.id == backup.id:
        raise RedundancyRefused("SELF_LINK", "A device cannot be its own backup")
    if not in_service(backup) or not in_service(primary):
        raise not_in_service()
    if backup.is_spare or primary.is_spare:
        raise RedundancyRefused("IS_SPARE", "Spare devices cannot be linked. Return it to the fleet first")
    if primary.redundancy_role == ROLE_BACKUP:
        raise RedundancyRefused(
            "BACKUP_CHAIN", "That device is itself a backup. Link to its main device instead")
    if (backup.firmware_family or "zkt") != (primary.firmware_family or "zkt"):
        raise RedundancyRefused(
            "FAMILY_MISMATCH", "Both devices must read the same kind of machine (ZKTeco or Hikvision)")
    if not pair_supported(backup, primary):
        raise RedundancyRefused(
            "UNSUPPORTED_PAIR",
            "Backups work only for ZKT boards without ADD custody (2.6.x / legacy capture). "
            "Remove the old board instead")
    if len(_serials(backup, primary)) > 1:
        raise RedundancyRefused(
            "SERIAL_DIFFERS",
            "These devices read different terminals. A backup must be wired to the same terminal "
            "as its main device")
    if backup.redundancy_role == ROLE_PRIMARY and group_backups(session, backup):
        raise RedundancyRefused(
            "UNLINK_FIRST", "This device is the main device for other backups. Unlink them first")
    changed: list[Connector] = [backup, primary]
    if backup.redundancy_role == ROLE_BACKUP and backup.primary_connector_id not in (None, primary.id):
        previous = session.get(Connector, backup.primary_connector_id)
        detach_member(session, backup, actor=actor)
        if previous is not None:
            changed.append(previous)
    _link(backup, primary, actor=actor)
    session.flush()
    return changed


def unlink_member(session: Session, connector: Connector, *, actor: str) -> list[Connector]:
    """Operator UNLINK through detach_member; the decision is remembered so the name rule does not relink."""
    from zk_add.time_utils import utc_now

    members = group_members(session, connector)
    detach_member(session, connector, actor=actor)
    # STANDALONE with redundancy_linked_at set = "an operator unlinked this board".
    connector.redundancy_linked_by = actor
    connector.redundancy_linked_at = utc_now()
    session.flush()
    return members


def promote_member(session: Session, connector: Connector, *, actor: str) -> list[Connector]:
    """Operator PROMOTE: this backup becomes the main device; the old main and other backups follow it."""
    from zk_add.time_utils import utc_now

    if connector.redundancy_role != ROLE_BACKUP or not connector.primary_connector_id:
        raise RedundancyRefused("NOT_A_BACKUP", "Only a linked backup can become the main device")
    if not in_service(connector):
        raise not_in_service()
    old_primary = session.get(Connector, connector.primary_connector_id)
    members = group_members(session, connector)
    busy = _group_busy(session, members) or writes_in_flight(session, members)
    if busy is not None:
        raise busy
    now = utc_now()
    connector.redundancy_role = ROLE_PRIMARY
    connector.primary_connector_id = None
    connector.redundancy_linked_by = actor
    connector.redundancy_linked_at = now
    for member in members:
        if member.id == connector.id or not in_service(member):
            continue
        member.redundancy_role = ROLE_BACKUP
        member.primary_connector_id = connector.id
        member.redundancy_linked_by = actor
        member.redundancy_linked_at = now
    if old_primary is not None and old_primary not in members:
        members.append(old_primary)
    session.flush()
    return members


def apply_redundancy_action(session: Session, connector: Connector, *, action: str,
                            primary_connector_id: str | None, actor: str,
                            ip_address: str | None = None,
                            idempotency_key: str | None = None) -> tuple[bool, list[Connector]]:
    """LINK, UNLINK or PROMOTE one board. Returns (changed, every board to republish).

    Idempotent by state: repeating an action that already holds changes
    nothing and writes no audit row. After a change the shared serial is
    re-evaluated (lifting or keeping the duplicate quarantine) and online
    members are re-certified, so the new writer and backups take effect now.
    """
    from zk_add.audit import append_audit
    from zk_add.service import auto_certify_zkt

    if action == "LINK":
        primary = _connector_by_uuid(session, primary_connector_id)
        if primary is None:
            raise RedundancyRefused("PRIMARY_NOT_FOUND", "Choose the main device to link to",
                                    status_code=404 if primary_connector_id else 422)
        if connector.redundancy_role == ROLE_BACKUP and connector.primary_connector_id == primary.id:
            return False, [connector, primary]
        busy = writes_in_flight(session, [connector])
        if busy is not None:
            raise busy
        before = role_snapshot(connector, primary)
        members = link_members(session, connector, primary, actor=actor)
        audit_action = "DEVICE_REDUNDANCY_LINKED"
    elif action == "UNLINK":
        if connector.redundancy_role == ROLE_STANDALONE:
            return False, [connector]
        members = group_members(session, connector)
        before = role_snapshot(*members)
        members = unlink_member(session, connector, actor=actor)
        audit_action = "DEVICE_REDUNDANCY_UNLINKED"
    elif action == "PROMOTE":
        if connector.redundancy_role == ROLE_PRIMARY:
            return False, group_members(session, connector)
        members = group_members(session, connector)
        before = role_snapshot(*members)
        members = promote_member(session, connector, actor=actor)
        audit_action = "DEVICE_PROMOTED_TO_MAIN"
    else:
        raise RedundancyRefused("UNKNOWN_ACTION", "Unknown action", status_code=422)
    append_audit(
        session, actor=actor, action=audit_action, target_type="connector",
        target_id=connector.connector_id, outcome="SUCCESS", ip_address=ip_address,
        before=before,
        after={**role_snapshot(*members), "idempotency_key": idempotency_key},
    )
    for member in members:
        if member.redundancy_role == ROLE_BACKUP:
            expire_refused_commands(session, member)
    for serial in _serials(*members):
        reevaluate_serial(session, serial)
    for member in members:
        zkt = member.zkt_device
        if zkt is not None and zkt.online and in_service(member):
            auto_certify_zkt(session, member, zkt)
    session.flush()
    # A silent board that changed role gets the right offline alert now
    # (an offline backup promoted to main pages HIGH if nothing covers it).
    from zk_add.worker import refresh_main_offline_severity

    refresh_main_offline_severity(session)
    session.flush()
    return True, members


def binding_conflicts(session: Session, zkt: ZKTDevice, serial: str,
                      columns: tuple[str, ...] = ("serial", "expected_serial", "confirmed_serial"),
                      ) -> list[ZKTDevice]:
    """Like serial_conflicts, but over the chosen binding columns (expected/confirmed too).

    Used by binding confirmation, terminal replacement, provisioning and COMM
    key checks, so a backup can hold its own confirmed binding to the
    terminal it shares with its main device, and a removed board never
    blocks the board that replaced it.
    """
    if not serial:
        return []
    rows = session.scalars(
        select(ZKTDevice)
        .join(Connector, Connector.id == ZKTDevice.connector_id)
        .where(
            or_(*[getattr(ZKTDevice, column) == serial for column in columns]),
            ZKTDevice.id != zkt.id,
            Connector.active.is_(True),
            Connector.removed_at.is_(None),
        )
        .order_by(ZKTDevice.id.asc())
    ).all()
    me = session.get(Connector, zkt.connector_id)
    conflicts: list[ZKTDevice] = []
    for row in rows:
        other = session.get(Connector, row.connector_id)
        if me is not None and other is not None and partners_exempt(me, other):
            continue
        conflicts.append(row)
    return conflicts


def roster_partner_zkt(session: Session, connector: Connector) -> ZKTDevice | None:
    """For a backup: its main device's terminal row, when both read the same terminal serial."""
    if connector.redundancy_role != ROLE_BACKUP or not connector.primary_connector_id:
        return None
    primary = session.get(Connector, connector.primary_connector_id)
    if primary is None or not in_service(primary) or not partners_exempt(connector, primary):
        return None
    mine, theirs = connector.zkt_device, primary.zkt_device
    if mine is None or theirs is None or not mine.serial or mine.serial != theirs.serial:
        return None
    if theirs.identity_snapshot_serial not in {None, mine.serial}:
        return None  # The main device's people were read from another terminal.
    return theirs


# ---------------------------------------------------------------------------
# One writer per terminal at send time, not only at creation time.
# ---------------------------------------------------------------------------
UNSENT_COMMAND_STATES = ("QUEUED", "WAITING_FOR_DEVICE", "WAITING_FOR_ZKT")
_SENT_COMMAND_STATES = ("RETRYING", "DISPATCHED", "ACKNOWLEDGED", "RUNNING", "CANCEL_REQUESTED")


def _command_payload(command) -> dict | None:
    if command.command_type != "APPLY_CONFIG":
        return None
    from zk_add.crypto import decrypt_json

    return decrypt_json(command.payload_encrypted)


def dispatch_refusal(connector: Connector, command) -> RedundancyRefused | None:
    """Why ADD must not (re)send this stored command to this board now, or None.

    Every send path uses it (the worker's dispatch loop and the WebSocket
    flush after connect and after each heartbeat), so a terminal write queued
    before the board became a backup, or before it was removed, is never sent.
    A cancel is always allowed: it only stops work and never writes.
    """
    if command.status == "CANCEL_REQUESTED":
        return None
    return command_refusal(connector, command.command_type, _command_payload(command))


def _is_terminal_write(command) -> bool:
    if command.command_type in BACKUP_BLOCKED_COMMANDS:
        return True
    return (_command_payload(command) or {}).get("mode") == TERMINAL_KEY_MODE


def writes_in_flight(session: Session, members: list[Connector]) -> RedundancyRefused | None:
    """Refuse a role change while a board is already writing the terminal.

    A sent user change, admin grant, machine restart or machine-key change
    cannot be recalled. Changing which board is the writer under it would
    let the new main start a second write on the same terminal.
    """
    from zk_add.models import DeviceCommand

    ids = [member.id for member in members]
    if not ids:
        return None
    rows = session.scalars(select(DeviceCommand).where(
        DeviceCommand.connector_id.in_(ids),
        DeviceCommand.status.in_(_SENT_COMMAND_STATES),
        DeviceCommand.command_type.in_(BACKUP_BLOCKED_COMMANDS | {"APPLY_CONFIG"}),
    )).all()
    if any(_is_terminal_write(row) for row in rows):
        return RedundancyRefused(
            "WRITE_IN_PROGRESS",
            "A change is being written to this machine right now. Wait for it to finish, "
            "then try again")
    return None


def expire_refused_commands(session: Session, connector: Connector) -> list[str]:
    """End this board's unsent commands it may no longer receive. Returns their command ids.

    Run right after a board becomes a backup, so the operator sees the
    queued write end now (code BACKUP_READ_ONLY) instead of on the next
    worker tick; the send paths skip them in the meantime either way.
    """
    from zk_add.models import DeviceCommand
    from zk_add.time_utils import utc_now
    from zk_add.worker import _end_command

    ended: list[str] = []
    now = utc_now()
    for command in session.scalars(select(DeviceCommand).where(
            DeviceCommand.connector_id == connector.id,
            DeviceCommand.status.in_(UNSENT_COMMAND_STATES),
    ).order_by(DeviceCommand.created_at.asc())).all():
        refusal = dispatch_refusal(connector, command)
        if refusal is None:
            continue
        _end_command(session, command, connector, now=now, code=refusal.code,
                     message=refusal.message)
        ended.append(command.command_id)
    return ended
