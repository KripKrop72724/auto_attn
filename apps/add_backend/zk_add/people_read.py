"""Read-side helpers for the People pages: sorting, quick-view rules, totals and search.

Nothing here writes. CNIC lookup hashes are used only to match and are never
returned. A search row shows the person's CNIC in full; the totals carry none.
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Iterable

from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session, selectinload

from zk_add import device_names
from zk_add.models import (
    Connector,
    DeviceCommand,
    DeviceUser,
    DeviceUserSnapshot,
    TemporaryAdminLease,
    ZKTDevice,
)
from zk_add.redundancy import ROLE_BACKUP
from zk_add.time_utils import ensure_utc, utc_now

ADMIN_PRIVILEGE = 14
ACTIVE_LEASE_STATES = ("GRANTING", "ACTIVE", "REVOKING", "OVERDUE")
ADDED_RECENTLY_DAYS = 7
# A machine's first list read: everyone on it is "new" to the dashboard then,
# so only people who appeared a day after it count as added.
FIRST_READ_SETTLE = timedelta(hours=24)
SORTS = ("problems", "name", "employee_id", "newest")
SEARCH_LIMIT = 20
# The attendance search box shows a few people; this many are read to rank them.
SUGGEST_LIMIT = 8
SUGGEST_CANDIDATES = 80
_PRINTABLE_ID = re.compile(r"[\x21-\x7e]+")
_CNIC_TAIL = re.compile(r"[0-9]{4,12}")


def looks_damaged(user: DeviceUser, *, hikvision: bool) -> bool:
    """A ZKTeco entry that looks corrupted on the machine.

    User ID longer than 9 characters or with unprintable bytes, or a name that
    is just the user ID or "tt" (FSDMAIN 7 Nov, MB460 3 Nov). Removing such an
    entry from the dashboard can erase every fingerprint on the machine.
    """
    if hikvision:
        return False
    user_id = (user.user_id or "").strip()
    name = (user.display_name or "").strip()
    if len(user_id) > 9 or (user_id and not _PRINTABLE_ID.fullmatch(user_id)):
        return True
    return bool(name) and (name == user_id or name.casefold() == "tt")


def first_list_read_at(db: Session, zkt: ZKTDevice) -> datetime | None:
    """When the machine the board is on now was first read."""
    lists = select(func.min(DeviceUserSnapshot.received_at)).where(DeviceUserSnapshot.zkt_device_id == zkt.id)
    if zkt.terminal_changed_at is not None:
        lists = lists.where(DeviceUserSnapshot.received_at >= zkt.terminal_changed_at)
    value = db.scalar(lists)
    return ensure_utc(value) if value is not None else None


def added_since(first_read: datetime | None, days: int, now: datetime | None = None):
    """A predicate: was this user added to the machine in the last ``days``?"""
    if first_read is None:
        return lambda _user: False
    window = (now or utc_now()) - timedelta(days=days)
    settled = first_read + FIRST_READ_SETTLE

    def added(user: DeviceUser) -> bool:
        if user.created_at is None:
            return False
        created = ensure_utc(user.created_at)
        return created >= window and created > settled

    return added


def command_ids(db: Session, users: Iterable[DeviceUser]) -> dict[int, str]:
    """Public command ids of the users' running changes, in one query."""
    ids = {user.current_command_id for user in users if user.current_command_id}
    if not ids:
        return {}
    return dict(db.execute(select(DeviceCommand.id, DeviceCommand.command_id).where(DeviceCommand.id.in_(ids))).all())


def _natural(value: str | None) -> list:
    return device_names.natural(value or "")


def sort_users(rows: list[DeviceUser], sort: str, *, needs_fixing) -> list[DeviceUser]:
    if sort == "name":
        return sorted(rows, key=lambda row: ((row.display_name or "").casefold(), _natural(row.user_id), row.id))
    if sort == "employee_id":
        return sorted(rows, key=lambda row: (_natural(row.user_id), row.id))
    if sort == "newest":
        oldest = datetime.min.replace(tzinfo=timezone.utc)
        return sorted(rows, key=lambda row: (ensure_utc(row.created_at) if row.created_at else oldest, row.id),
                      reverse=True)
    return sorted(rows, key=lambda row: (0 if needs_fixing(row) else 1, (row.display_name or "").casefold(),
                                         _natural(row.user_id), row.id))


def active_users(zkt_ids: Iterable[int] | None = None):
    statement = select(DeviceUser).where(DeviceUser.lifecycle_state == "ACTIVE", DeviceUser.present.is_(True))
    if zkt_ids is not None:
        statement = statement.where(DeviceUser.zkt_device_id.in_(list(zkt_ids)))
    return statement


def lease_users(db: Session, leases: Iterable[TemporaryAdminLease]) -> dict[int, DeviceUser]:
    ids = {lease.device_user_id for lease in leases if lease is not None}
    if not ids:
        return {}
    return {user.id: user for user in db.scalars(select(DeviceUser).where(DeviceUser.id.in_(ids)))}


def people_summary(db: Session, integrity_for) -> dict:
    """Per device: totals for the People picker. Never contains a CNIC or a hash.

    ``integrity_for(db, zkt)`` is web.device_user_identity_integrity, so the
    numbers equal what each device's People list shows. Boards removed from
    ADD are left out: their terminal is gone or read by the replacement.
    A linked backup reads its main device's terminal, so its counts repeat
    the main device's: each row says ``redundancy_role`` and, for a backup,
    ``primary_connector_id`` so the picker can nest or hide it instead of
    counting one place's people twice.
    """
    connectors = db.scalars(
        select(Connector).where(Connector.active.is_(True), Connector.removed_at.is_(None))
        .options(selectinload(Connector.zkt_device)).order_by(Connector.id)
    ).all()
    zkts = {connector.zkt_device.id: connector for connector in connectors if connector.zkt_device is not None}
    leases = db.scalars(
        select(TemporaryAdminLease).where(
            TemporaryAdminLease.zkt_device_id.in_(list(zkts) or [-1]),
            TemporaryAdminLease.state.in_(ACTIVE_LEASE_STATES),
        ).order_by(TemporaryAdminLease.requested_at.desc())
    ).all()
    latest_lease: dict[int, TemporaryAdminLease] = {}
    for lease in leases:
        latest_lease.setdefault(lease.zkt_device_id, lease)
    holders = lease_users(db, latest_lease.values())
    admins = dict(db.execute(
        select(DeviceUser.zkt_device_id, func.count(DeviceUser.id)).where(
            DeviceUser.zkt_device_id.in_(list(zkts) or [-1]),
            DeviceUser.lifecycle_state == "ACTIVE",
            DeviceUser.present.is_(True),
            DeviceUser.privilege == ADMIN_PRIVILEGE,
        ).group_by(DeviceUser.zkt_device_id)
    ).all())
    public_ids = {connector.id: connector.connector_id for connector in connectors}
    rows = []
    for zkt_id, connector in zkts.items():
        zkt = connector.zkt_device
        integrity, _members, _resolutions = integrity_for(db, zkt=zkt)
        lease = latest_lease.get(zkt_id)
        holder = holders.get(lease.device_user_id) if lease is not None else None
        rows.append({
            "connector_id": connector.connector_id,
            "redundancy_role": connector.redundancy_role,
            "primary_connector_id": (
                public_ids.get(connector.primary_connector_id)
                if connector.redundancy_role == ROLE_BACKUP else None
            ),
            "people": integrity["total_users"],
            "with_cnic": integrity["with_cnic"],
            "needs_fixing": integrity["missing_cnic"] + integrity["unresolved_duplicate_users"],
            "no_cnic": integrity["missing_cnic"] - integrity["cnic_format_suspect_users"],
            "same_cnic_people": integrity["unresolved_duplicate_users"],
            "cnic_typed_wrongly": integrity["cnic_format_suspect_users"],
            "admins": int(admins.get(zkt_id, 0)),
            "list_read_at": zkt.identity_snapshot_received_at,
            "admin_access": None if lease is None else {
                "user_id": holder.user_id if holder else None,
                "user_display_name": holder.display_name if holder else None,
                "expires_at": lease.expires_at,
            },
        })
    return {"rows": rows, "computed_at": utc_now()}


def search_people(db: Session, *, q: str | None, cnic_hash: str | None,
                  connector_id: str | None = None) -> list[dict]:
    """At most 20 people across every device by name, Employee ID or CNIC (hash).

    Each row carries the person's CNIC in full (None when none is saved or it
    cannot be read).

    Removed boards are skipped. A backup ESP reads its main device's terminal,
    so its copy of a person the main device also lists (same user ID) is
    dropped, and its other people rank after the main devices' people.
    With ``connector_id`` only that device's own list is read, a backup's too;
    13 digits then also match a user ID of 13 digits.
    """
    statement = active_users().join(ZKTDevice, ZKTDevice.id == DeviceUser.zkt_device_id).join(
        Connector, Connector.id == ZKTDevice.connector_id).where(
        Connector.active.is_(True), Connector.removed_at.is_(None))
    if connector_id is not None:
        statement = statement.where(Connector.connector_id == connector_id)
    if cnic_hash is not None and connector_id is not None:
        statement = statement.where(or_(DeviceUser.cnic_lookup_hash == cnic_hash,
                                        DeviceUser.user_id == re.sub(r"[\s-]", "", q or "")))
    elif cnic_hash is not None:
        statement = statement.where(DeviceUser.cnic_lookup_hash == cnic_hash)
    else:
        text = (q or "").strip()
        like = f"%{text}%"
        statement = statement.where(or_(DeviceUser.display_name.ilike(like), DeviceUser.user_id.ilike(like)))
    backup_last = case((Connector.redundancy_role == ROLE_BACKUP, 1), else_=0)
    users = db.scalars(statement.order_by(Connector.is_spare.asc(), backup_last.asc(),
                                          DeviceUser.id.asc()).limit(200)).all()
    zkt_ids = {user.zkt_device_id for user in users}
    connectors = {
        zkt.id: zkt.connector for zkt in db.scalars(
            select(ZKTDevice).where(ZKTDevice.id.in_(list(zkt_ids) or [-1])).options(selectinload(ZKTDevice.connector))
        )
    }
    if connector_id is None:
        users = _without_backup_copies(db, users, connectors)
    text = (q or "").strip().casefold()

    def rank(user: DeviceUser) -> tuple:
        exact = (user.user_id or "").casefold() == text or (user.display_name or "").casefold() == text
        connector = connectors[user.zkt_device_id]
        return (0 if exact else 1, bool(connector.is_spare), _is_backup(connector),
                (user.display_name or "").casefold(), _natural(user.user_id), user.id)

    from zk_add.attendance_release_safety import safe_cnic
    from zk_add.identity import suspect_cnic_name
    from zk_add.crypto import decrypt_text, format_cnic

    result = []
    for user in sorted(users, key=rank)[:SEARCH_LIMIT]:
        connector = connectors[user.zkt_device_id]
        naming = device_names.naming_for(connector)
        needs = []
        if not user.cnic_lookup_hash:
            needs.append("cnic_typed_wrongly" if suspect_cnic_name(decrypt_text(user.machine_name_encrypted))
                         else "no_cnic")
        elif user.identity_conflict_code is not None:
            needs.append("same_cnic")
        result.append({
            "connector_id": connector.connector_id,
            "friendly_name": naming["friendly_name"],
            "division": naming["division"],
            "is_spare": bool(connector.is_spare),
            "user_id": user.user_id,
            "display_name": user.display_name,
            "cnic": format_cnic(safe_cnic(user.cnic_encrypted)),
            "needs": needs,
        })
    return result


def _like(word: str, *, where: str = "inside") -> str:
    """A LIKE pattern for text a person typed: ``%``, ``_`` and the backslash are literal."""
    escaped = word.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return {"inside": f"%{escaped}%", "start": f"{escaped}%", "whole": escaped}[where]


def suggest_people(db: Session, text: str, *, limit: int = SUGGEST_LIMIT) -> list[dict]:
    """People for the attendance search box, from the machine user lists, best match first.

    Every word must match the name or the user ID (exact, or its start when 3+
    characters); a word of 4 to 12 digits also matches the end of the CNIC.
    13 digits (dashes or spaces allowed) match the CNIC exactly. Removed
    boards, spares and a backup's copy of a person its main device lists are
    left out, as in ``search_people``. Each row carries the CNIC in full.
    """
    from zk_add.attendance_release_safety import safe_cnic
    from zk_add.crypto import cnic_lookup, format_cnic

    words = text.casefold().split()
    if not words:
        return []
    statement = active_users().join(ZKTDevice, ZKTDevice.id == DeviceUser.zkt_device_id).join(
        Connector, Connector.id == ZKTDevice.connector_id).where(
        Connector.active.is_(True), Connector.removed_at.is_(None), Connector.is_spare.is_(False))
    digits = re.sub(r"[\s-]", "", text)
    cnic_typed = len(digits) == 13 and digits.isascii() and digits.isdigit()
    whole = " ".join(words)
    if cnic_typed:
        statement = statement.where(DeviceUser.cnic_lookup_hash == cnic_lookup(digits))
        best = DeviceUser.id
    else:
        for word in words:
            matches = [
                DeviceUser.display_name.ilike(_like(word), escape="\\"),
                DeviceUser.user_id.ilike(_like(word, where="start" if len(word) >= 3 else "whole"), escape="\\"),
            ]
            if _CNIC_TAIL.fullmatch(word):
                # Only the last four digits are stored readable; the rest is checked below.
                matches.append(DeviceUser.cnic_last4 == word[-4:])
            statement = statement.where(or_(*matches))
        # Exact, then starts with, then contains: decided here so the limit keeps the best.
        best = case(
            (or_(DeviceUser.display_name.ilike(_like(whole, where="whole"), escape="\\"),
                 DeviceUser.user_id.ilike(_like(whole, where="whole"), escape="\\")), 0),
            (or_(DeviceUser.display_name.ilike(_like(whole, where="start"), escape="\\"),
                 DeviceUser.user_id.ilike(_like(whole, where="start"), escape="\\")), 1),
            else_=2,
        )
    backup_last = case((Connector.redundancy_role == ROLE_BACKUP, 1), else_=0)
    users = db.scalars(
        statement.order_by(best, backup_last, DeviceUser.display_name, DeviceUser.id).limit(SUGGEST_CANDIDATES)
    ).all()
    connectors = {
        zkt.id: zkt.connector for zkt in db.scalars(
            select(ZKTDevice).where(ZKTDevice.id.in_(list({user.zkt_device_id for user in users}) or [-1]))
            .options(selectinload(ZKTDevice.connector))
        )
    }
    users = _without_backup_copies(db, users, connectors)

    def matched(user: DeviceUser, cnic: str | None) -> bool:
        if cnic_typed:
            return True
        name, user_id = (user.display_name or "").casefold(), (user.user_id or "").casefold()
        return all(
            word in name or user_id == word or (len(word) >= 3 and user_id.startswith(word))
            or bool(cnic and _CNIC_TAIL.fullmatch(word) and cnic.endswith(word))
            for word in words
        )

    def rank(user: DeviceUser) -> tuple:
        name, user_id = (user.display_name or "").casefold(), (user.user_id or "").casefold()
        closeness = 0 if whole in (name, user_id) else 1 if name.startswith(whole) or user_id.startswith(whole) else 2
        return (closeness, _is_backup(connectors[user.zkt_device_id]), name, _natural(user.user_id), user.id)

    result = []
    for user in sorted(users, key=rank):
        cnic = safe_cnic(user.cnic_encrypted)
        if not matched(user, cnic):
            continue
        connector = connectors[user.zkt_device_id]
        result.append({
            "connector_id": connector.connector_id,
            "device_name": connector.display_name,
            "zone_name": connector.zone_name,
            "friendly_name": device_names.naming_for(connector)["friendly_name"],
            "user_id": user.user_id,
            "display_name": user.display_name,
            "cnic": format_cnic(cnic),
        })
        if len(result) == limit:
            break
    return result


def _is_backup(connector: Connector) -> bool:
    return device_names.backup_number(connector) is not None


def _without_backup_copies(db: Session, users: list[DeviceUser],
                           connectors: dict[int, Connector]) -> list[DeviceUser]:
    """Drop a linked backup's users whose user ID its main device's terminal also lists.

    Both boards read one terminal, so the two rows are one person; the main
    device's row is the one people act on (user changes go through it).
    """
    primaries = {
        connector.primary_connector_id for connector in connectors.values()
        if connector.redundancy_role == ROLE_BACKUP and connector.primary_connector_id
    }
    if not primaries:
        return users
    main_zkt = dict(db.execute(
        select(ZKTDevice.connector_id, ZKTDevice.id).where(ZKTDevice.connector_id.in_(primaries))
    ).all())
    asked = {
        (main_zkt[connector.primary_connector_id], user.user_id)
        for user in users
        if (connector := connectors[user.zkt_device_id]).redundancy_role == ROLE_BACKUP
        and connector.primary_connector_id in main_zkt
    }
    if not asked:
        return users
    present = set(db.execute(
        active_users({zkt_id for zkt_id, _user_id in asked})
        .with_only_columns(DeviceUser.zkt_device_id, DeviceUser.user_id)
        .where(DeviceUser.user_id.in_({user_id for _zkt_id, user_id in asked}))
    ).all())
    kept = []
    for user in users:
        connector = connectors[user.zkt_device_id]
        main = main_zkt.get(connector.primary_connector_id) if connector.redundancy_role == ROLE_BACKUP else None
        if main is not None and (main, user.user_id) in present:
            continue
        kept.append(user)
    return kept
