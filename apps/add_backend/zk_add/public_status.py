"""Public device status: is each device's attendance reaching ADD?

The /status page and its API are for management and other systems such as
APEX dashboards, with no sign-in. Each device is Online or Offline, with the
time that state began, and nothing else:

* Offline when ADD cannot receive the device's attendance: the ESP is not
  connected (health tier OFFLINE), or the ESP is up but cannot read its
  terminal (terminal link DISCONNECTED, which device_health reports only after
  terminal_disconnected_warning_seconds; ERROR; or no terminal bound), or the
  attendance of a Hikvision terminal is not switched on yet (its HikvisionPolicy
  is not enabled, so ADD stores its events but takes no attendance from them).
* Online otherwise. DEGRADED and ONLINE_WITH_WARNINGS devices are Online: their
  attendance still arrives.

An Offline device also says why, in plain words for people who know nothing
of the system (offline_reason and REASONS). The reason is the latest one seen
while the device looked offline, so a terminal whose state flickers keeps it.

An Offline device is dated from when its attendance stopped: its last contact,
when its terminal was lost, or for a failing Hikvision terminal (whose state
changes every few seconds) its last delivery. While it stays offline, better
evidence of when the outage began moves "since" earlier, but never before ADD
last saw the device online.

A change must hold for public_status_{offline,online}_grace_seconds before the
page shows it, so an ESP reconnect, a planned terminal restart or an ADD
restart never makes a device flicker or resets its "since". Pending changes
live in memory, so after a restart the grace starts again. A device seen for
the first time is saved only after offline_startup_grace_seconds of process
uptime, when the ESPs dropped by the restart have reconnected. Spare
connectors and boards removed from ADD are not listed.

One row per place: a -DUP backup ESP reads the same terminal as its main
device, so it is folded into the main device's row (same name and code, which
APEX's ADD_DEVICE_STATUS keys on and collapses with Offline winning). The row
is Online while any of its boards is Online, each after its own grace period,
and carries an optional "backup": {"status", "since"}. A backup whose main
device is not listed stands in for the place under the main device's code.

Names: "LF-" marks a State Life Life zone device and anything else is Health;
"LF-ZONE-BLD9-03" reads "Building 9 · Device 3".
"""
from __future__ import annotations

import asyncio
import logging
import threading
from datetime import datetime, timedelta
from typing import AsyncIterator

from sqlalchemy import delete, or_, select
from sqlalchemy.orm import Session, selectinload

from zk_add.db import session_scope
from zk_add import device_names
from zk_add.device_health import _epoch, evaluate_health_batch
from zk_add.device_names import (  # noqa: F401  (re-exported: /status names live in device_names)
    LOCATIONS,
    ZONES,
    DeviceName,
    device_name,
)
from zk_add.device_names import natural as _natural
from zk_add.hikvision_delivery import HikvisionPolicy
from zk_add.models import Connector, PublicDeviceStatus
from zk_add.redundancy import ROLE_BACKUP, parse_dup
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, iso_utc, utc_now

logger = logging.getLogger(__name__)

ONLINE, OFFLINE = "online", "offline"
TERMINAL_DOWN = frozenset({"DISCONNECTED", "ERROR"})
HEARTBEAT_SECONDS = 30

# Why a device is Offline: (heading, one plain sentence). The keys are the
# API's reason_code; the words are for people who know nothing of the system.
REASONS = {
    "no_internet": ("No internet",
                    "The device may be switched off, or the internet at this place is not working."),
    "machine_not_responding": ("Machine not responding",
                               "The attendance machine may be switched off or its cable unplugged."),
    "machine_records_changed": ("Machine records changed",
                                "The attendance machine's saved records have changed, for example "
                                "after a reset, so it needs to be checked."),
    "machine_settings_wrong": ("Wrong machine settings",
                               "The attendance machine's password or settings do not match, so its "
                               "attendance cannot be read."),
    "machine_problem": ("Machine problem",
                        "The attendance machine is not giving its attendance properly, so it needs "
                        "to be checked."),
    "not_set_up": ("Not set up yet", "No attendance machine has been linked to this device yet."),
    "attendance_off": ("Attendance not switched on yet",
                       "The machine is connected, but its attendance is not taken in yet."),
}
TERMINAL_ERROR_REASONS = {
    "HIK_SOURCE_CHANGED": "machine_records_changed",
    "HIK_AUTH": "machine_settings_wrong",
    "HIK_CONFIGURATION": "machine_settings_wrong",
}


def last_hikvision_delivery(connector: Connector, now: datetime) -> datetime | None:
    """A Hikvision terminal's last stream message or successful check.

    The epochs come from the ESP clock, so a time before the connector existed
    or after now is ignored.
    """
    zkt = connector.zkt_device
    profile = (zkt.capability_profile or {}) if zkt is not None else {}
    health = profile.get("hikvision_health") or {}
    earliest = ensure_utc(connector.created_at) if connector.created_at else None
    times = [_epoch(health.get(name))
             for name in ("last_stream_message_epoch", "last_successful_poll_epoch")]
    times = [time for time in times
             if time is not None and time <= now and (earliest is None or time >= earliest)]
    return max(times) if times else None


def observed_status(connector: Connector, health, now: datetime) -> tuple[str, datetime | None]:
    """Online or Offline now, and when the evidence says that condition began."""
    link = health.terminal_link
    if health.tier == "OFFLINE":
        return OFFLINE, connector.last_seen_at
    if link["state"] in TERMINAL_DOWN or link["reason"] == "NO_TERMINAL":
        since = ensure_utc(link["since"]) if link["since"] else None
        if (connector.firmware_family or "zkt") == "hikvision":
            delivered = last_hikvision_delivery(connector, now)
            if delivered is not None and (since is None or delivered < since):
                since = delivered
        return OFFLINE, since
    return ONLINE, link["since"] if link["state"] == "CONNECTED" else None


def offline_reason(health, connector: Connector | None = None) -> str:
    """Why an Offline device's attendance is not arriving: a key of REASONS."""
    link = health.terminal_link
    if connector is not None and connector.last_seen_at is None:
        return "not_set_up"  # registered, but this box has never connected to ADD
    if health.tier == "OFFLINE":
        return "no_internet"
    if link["reason"] == "NO_TERMINAL":
        return "not_set_up"
    if link["state"] == "ERROR":
        return TERMINAL_ERROR_REASONS.get(link["reason"], "machine_problem")
    return "machine_not_responding"


def _bounded(value: datetime | None, floor: datetime | None, now: datetime) -> datetime:
    value = ensure_utc(value) if value else now
    if floor is not None and value < ensure_utc(floor):
        value = ensure_utc(floor)
    return min(value, now)


class StatusTracker:
    """Applies the grace periods and keeps each device's "since" in the database."""

    def __init__(self, started_at: datetime | None = None) -> None:
        self.started_at = started_at or utc_now()
        # connector pk -> (status, first observed at, evidence since)
        self._pending: dict[int, tuple[str, datetime, datetime | None]] = {}
        # connector pk -> when this process last saw it Online
        self._online_seen: dict[int, datetime] = {}
        # connector pk -> the latest offline_reason seen
        self._reason: dict[int, str] = {}
        # place key -> (status, since) of a folded main-plus-backup row
        self._sites: dict = {}
        self._lock = threading.Lock()

    def refresh(self, now: datetime | None = None) -> dict:
        with self._lock, session_scope() as session:
            return self.refresh_in(session, now or utc_now())

    def refresh_in(self, session: Session, now: datetime) -> dict:
        connectors = session.scalars(
            select(Connector)
            .where(Connector.active.is_(True), Connector.is_spare.is_(False),
                   Connector.removed_at.is_(None))
            .options(selectinload(Connector.zkt_device))
            .order_by(Connector.id)
        ).all()
        device_names.remember_fleet(connectors)
        healths = evaluate_health_batch(session, connectors, now=now)
        stored = {row.connector_id: row for row in session.scalars(select(PublicDeviceStatus))}
        grace = {OFFLINE: timedelta(seconds=settings.public_status_offline_grace_seconds),
                 ONLINE: timedelta(seconds=settings.public_status_online_grace_seconds)}
        # ADD takes no attendance from a Hikvision machine until its policy is
        # enabled (hikvision_delivery.deliver_observation), however well it answers.
        switched_on = set(session.scalars(
            select(HikvisionPolicy.connector_id).where(HikvisionPolicy.enabled.is_(True))))
        warming = now < self.started_at + timedelta(seconds=settings.offline_startup_grace_seconds)
        rows = []
        for connector in connectors:
            health = healths[connector.id]
            status, evidence = observed_status(connector, health, now)
            reason_now = offline_reason(health, connector) if status == OFFLINE else None
            if status == ONLINE and connector.firmware_family == "hikvision" and connector.id not in switched_on:
                status, evidence, reason_now = OFFLINE, None, "attendance_off"
            if status == ONLINE:
                self._online_seen[connector.id] = now
            else:
                self._reason[connector.id] = reason_now
            row = stored.get(connector.id)
            if row is None:
                row = PublicDeviceStatus(connector_id=connector.id, status=status,
                                         since=_bounded(evidence, None, now), updated_at=now)
                if not warming:
                    session.add(row)
            elif row.status == status:
                self._pending.pop(connector.id, None)
                began = ensure_utc(evidence) if status == OFFLINE and evidence else None
                seen = self._online_seen.get(connector.id)
                if began is not None and began < ensure_utc(row.since) and (seen is None or began >= seen):
                    row.since, row.updated_at = began, now
            else:
                pending = self._pending.get(connector.id)
                if pending is None or pending[0] != status:
                    pending = self._pending[connector.id] = (status, now, evidence)
                if now - pending[1] >= grace[status]:
                    # Offline since the last contact, terminal loss or delivery,
                    # but never before ADD last saw it Online (a Hikvision
                    # terminal can be Online between punches); Online since ADD
                    # first saw attendance could flow again.
                    floor = ensure_utc(row.since)
                    if status == OFFLINE:
                        since = pending[2]
                        floor = max(floor, self._online_seen.get(connector.id, floor))
                    else:
                        since = pending[1]
                    row.status, row.since, row.updated_at = status, _bounded(since, floor, now), now
                    self._pending.pop(connector.id, None)
            reason = self._reason.get(connector.id) if row.status == OFFLINE else None
            rows.append((connector, row.status, ensure_utc(row.since), reason))
        current = {connector.id for connector in connectors}
        for tracked in (self._pending, self._online_seen, self._reason):
            for connector_id in set(tracked) - current:
                # pop: forget_connector may have dropped it in the meantime.
                tracked.pop(connector_id, None)
        _drop_removed_rows(session, set(stored) - current)
        remember_statuses(rows)
        return build_snapshot(rows, now, memo=self._sites)


def _drop_removed_rows(session: Session, unlisted: set[int]) -> None:
    """Delete the stored status of boards removed from ADD.

    A removed board must never come back with an old "since" if it is restored
    later, and the table should hold only devices that can appear. Spares keep
    their row (unchanged behaviour): they are still in use as inventory.
    """
    if not unlisted:
        return
    removed = session.scalars(select(Connector.id).where(
        Connector.id.in_(unlisted),
        or_(Connector.removed_at.is_not(None), Connector.active.is_(False)),
    )).all()
    if removed:
        session.execute(delete(PublicDeviceStatus).where(PublicDeviceStatus.connector_id.in_(removed)))


# The latest /status answer per listed connector (primary key), so signed-in
# device rows read exactly the Online/Offline, "since" and reason the public
# page shows, without a query. Spares and unlisted connectors have none.
_latest: dict[int, dict] = {}


def remember_statuses(rows) -> None:
    global _latest
    _latest = {
        connector.id: {
            "status": status,
            "since": iso_utc(since),
            "reason_code": reason if reason in REASONS else None,
        }
        for connector, status, since, reason in rows
    }


def status_for(connector) -> dict | None:
    """The device's /status Online/Offline, since and reason_code; None when not listed.

    A backup keeps its own answer here (its device row shows its own board);
    only the public page folds it into the main device's row.
    """
    if connector.is_spare or not connector.active or getattr(connector, "removed_at", None) is not None:
        return None
    value = _latest.get(connector.id)
    return dict(value) if value is not None else None


def build_snapshot(rows, now: datetime, *, memo: dict | None = None) -> dict:
    """The /status answer: one row per place, backups folded into their main device.

    ``memo`` keeps each folded row's (status, since) between refreshes, so a
    failover from the main device to its backup does not move "since".
    """
    sites = fold_sites(rows, now, {} if memo is None else memo)
    names = device_names.tell_apart((device_name(site["name_code"]), site["order"]) for site in sites)
    named = list(zip(names, sites))
    numbered = device_names.numbered_places(name for name, _site in named)
    zone_rank = {key: rank for rank, (key, _title) in enumerate(ZONES)}
    devices = []
    for name, site in sorted(named, key=lambda item: (
            zone_rank[item[0].zone], _natural(item[0].location), _natural(item[0].unit or ""),
            item[1]["code"] or "")):
        reason = site["reason"]
        heading, detail = REASONS.get(reason, (None, None))
        shown = device_names.unit_shown(name, numbered)
        device = {
            "name": device_names.friendly_name(name, numbered),
            "location": name.location,
            "unit": name.unit if shown else None,
            "zone": name.zone,
            "code": site["code"],
            "status": site["status"],
            "since": iso_utc(site["since"]),
            "reason_code": reason if heading else None,
            "reason": heading,
            "reason_detail": detail,
        }
        if site["backup"] is not None:
            device["backup"] = site["backup"]
        devices.append(device)
    return _summarize(devices, iso_utc(now))


def _base(code: str | None) -> str | None:
    parsed = parse_dup(code)
    return parsed[0] if parsed is not None else code


def _site_code(connector) -> str | None:
    """The code a place is shown and keyed under: the main device's code, without any DUP suffix."""
    return _base(connector.display_name)


def fold_sites(rows, now: datetime, memo: dict) -> list[dict]:
    """Group listed boards into places: each main device with its linked backups.

    A backup is folded into the main device it is linked to; failing that (not
    linked yet, or its main device is not listed) into the listed main device
    whose code is its name without the DUP suffix; failing that it stands in
    for the place itself under that base code, so the place is never missing.
    """
    def key_of(connector) -> tuple:
        value = getattr(connector, "id", None)
        return ("main", value if value is not None else id(connector))

    mains = {key_of(row[0]): row for row in rows if device_names.backup_number(row[0]) is None}
    main_by_code: dict[str, tuple] = {}
    for key, row in mains.items():
        main_by_code.setdefault((_site_code(row[0]) or "").upper(), key)
    groups: dict[tuple, list] = {key: [row] for key, row in mains.items()}
    for row in rows:
        connector = row[0]
        if device_names.backup_number(connector) is None:
            continue
        linked = ("main", getattr(connector, "primary_connector_id", None))
        if getattr(connector, "redundancy_role", None) == ROLE_BACKUP and linked in mains:
            key = linked
        else:
            code = (_site_code(connector) or "").upper()
            key = main_by_code.get(code, ("place", code))
        groups.setdefault(key, []).append(row)

    sites = []
    used = {}
    for key, members in groups.items():
        main = members[0] if key[0] == "main" else None
        backups = sorted((row for row in members if row is not main), key=lambda row: (
            device_names.backup_number(row[0]) or 0, getattr(row[0], "id", 0) or 0))
        lead = main if main is not None else backups[0]
        if not backups:
            status, since, reason = lead[1], lead[2], lead[3]
        else:
            status, since = _combined(members, memo.get(key), now)
            offline = [row for row in ([main] if main else []) + backups if row[1] == OFFLINE]
            reason = offline[0][3] if status == OFFLINE and offline else None
        used[key] = (status, since)
        backup = None
        if backups:
            backup_status, backup_since = _combined(backups, None, now)
            backup = {"status": backup_status, "since": iso_utc(backup_since)}
        sites.append({"code": _site_code(lead[0]),
                      "name_code": _base(lead[0].display_name or lead[0].zone_id) or "",
                      "order": device_names.set_up_order(lead[0]),
                      "status": status, "since": since, "reason": reason, "backup": backup})
    memo.clear()
    memo.update(used)
    return sites


def _combined(members, previous: tuple[str, datetime] | None, now: datetime) -> tuple[str, datetime]:
    """Online while any member is Online; "since" kept from the previous refresh while unchanged.

    Online since the earliest Online member's "since" (it has been delivering
    without a break since then); Offline since the last member went Offline.
    """
    online = [ensure_utc(row[2]) for row in members if row[1] == ONLINE and row[2] is not None]
    if any(row[1] == ONLINE for row in members):
        status, since = ONLINE, min(online) if online else now
    else:
        times = [ensure_utc(row[2]) for row in members if row[2] is not None]
        status, since = OFFLINE, max(times) if times else now
    if previous is not None:
        if previous[0] == status:
            since = min(since, ensure_utc(previous[1]))
        else:
            since = max(since, ensure_utc(previous[1]))
    return status, min(since, now)


def _summarize(devices: list[dict], updated_at: str) -> dict:
    zones = []
    for key, title in ZONES:
        members = [device for device in devices if device["zone"] == key]
        online = sum(device["status"] == ONLINE for device in members)
        zones.append({"zone": key, "name": title, "total": len(members), "online": online,
                      "offline": len(members) - online})
    online = sum(device["status"] == ONLINE for device in devices)
    return {"updated_at": updated_at, "total": len(devices), "online": online,
            "offline": len(devices) - online, "zones": zones, "devices": devices}


def for_zone(snapshot: dict, zone: str | None) -> dict:
    if zone is None:
        return snapshot
    result = _summarize([device for device in snapshot["devices"] if device["zone"] == zone],
                        snapshot["updated_at"])
    result["zones"] = [row for row in result["zones"] if row["zone"] == zone]
    return result


class StatusHub:
    """The latest snapshot, pushed to live page and API subscribers when it changes."""

    def __init__(self) -> None:
        self.snapshot: dict | None = None
        self._subscribers: set[asyncio.Queue[dict]] = set()

    def publish(self, snapshot: dict) -> None:
        previous, self.snapshot = self.snapshot, snapshot
        if previous is not None and _content(previous) == _content(snapshot):
            return
        for queue in list(self._subscribers):
            if queue.full():
                queue.get_nowait()  # only the newest snapshot matters
            queue.put_nowait(snapshot)

    async def current(self) -> dict:
        if self.snapshot is None:
            self.publish(await asyncio.to_thread(tracker.refresh))
        return self.snapshot

    def full(self) -> bool:
        return len(self._subscribers) >= settings.public_status_max_streams

    async def updates(self) -> AsyncIterator[dict]:
        """The current snapshot, then each change; unchanged, it is resent as a heartbeat.

        A subscriber exists only while the generator runs, so a response that
        never starts streaming holds no slot.
        """
        queue: asyncio.Queue[dict] = asyncio.Queue(maxsize=1)
        self._subscribers.add(queue)
        try:
            yield await self.current()
            while True:
                try:
                    yield await asyncio.wait_for(queue.get(), timeout=HEARTBEAT_SECONDS)
                except asyncio.TimeoutError:
                    yield self.snapshot
        finally:
            self._subscribers.discard(queue)


def _content(snapshot: dict) -> dict:
    return {key: value for key, value in snapshot.items() if key != "updated_at"}


async def public_status_loop(stop: asyncio.Event) -> None:
    while not stop.is_set():
        try:
            hub.publish(await asyncio.to_thread(tracker.refresh))
        except Exception:
            logger.exception("Public status refresh failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=settings.public_status_refresh_seconds)
        except asyncio.TimeoutError:
            pass


tracker = StatusTracker()
hub = StatusHub()


def forget_connector(session: Session, connector_id: int) -> None:
    """Forget a board removed from ADD in this process's memory, so it leaves /status at once.

    Called by "Remove from ADD" inside the removal transaction. It changes
    memory only, on purpose:
    - it takes no tracker lock: a refresh holds that lock while it waits on
      database rows the removal transaction may hold, so locking here could
      deadlock the two;
    - it does not delete the stored status row: a refresh running at that
      moment may already have loaded the row and would fail to update a row
      deleted under it. The next refresh deletes it (_drop_removed_rows),
      because a removed board is no longer listed.
    ``session`` is accepted so callers pass the removal transaction, and so a
    later version can do database work without changing the call.
    """
    del session  # memory only, see above
    for tracked in (tracker._pending, tracker._online_seen, tracker._reason):
        tracked.pop(connector_id, None)
    _latest.pop(connector_id, None)
