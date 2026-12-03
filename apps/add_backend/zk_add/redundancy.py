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

from sqlalchemy import select
from sqlalchemy.orm import Session

from zk_add.models import Connector, ZKTDevice

ROLE_STANDALONE = "STANDALONE"
ROLE_PRIMARY = "PRIMARY"
ROLE_BACKUP = "BACKUP"
ROLES = (ROLE_STANDALONE, ROLE_PRIMARY, ROLE_BACKUP)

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
            promoted.redundancy_linked_by = actor
            promoted.redundancy_linked_at = now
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
