"""Read-only identity evaluation shared by checks, execution and final delivery.

A roster is an observation, not proof about all preceding time. Continuity starts
at the first retained observation and breaks on partial snapshots or replacement.
"""

import re
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from zk_add.crypto import cnic_lookup, decrypt_cnic, decrypt_text, encrypt_text
from zk_add.models import (
    AttendanceEvent,
    AttendanceIdentityHistory,
    Connector,
    DeviceUser,
    DeviceUserSnapshot,
)
from zk_add.settings import settings
from zk_add.terminal_change import not_closed_elsewhere
from zk_add.time_utils import ensure_utc
from zk_add.zkt_decode import TEXT_SOURCE_SIZES


@dataclass(frozen=True)
class IdentityEvidence:
    user_id: int
    encrypted_cnic: str
    cnic_hash: str
    display_name: str | None
    fingerprint: str | None
    proof: dict


def record_identity_observation(
    session: Session,
    connector: Connector,
    snapshot: DeviceUserSnapshot,
    *,
    card_transition_user_ids: set[int] | None = None,
) -> None:
    """Called in the snapshot transaction; rollback removes both observation and history."""
    zkt = connector.zkt_device
    if zkt is None:
        return
    previous = session.scalars(
        select(AttendanceIdentityHistory)
        .where(
            AttendanceIdentityHistory.zkt_device_id == zkt.id,
            AttendanceIdentityHistory.closed.is_(False),
        )
        .with_for_update()
    ).all()
    by_user = {row.device_user_id: row for row in previous}
    serial = zkt.confirmed_serial
    good_snapshot = snapshot.complete and snapshot.stable and serial and serial == zkt.serial
    users = (
        session.scalars(
            select(DeviceUser).where(
                DeviceUser.zkt_device_id == zkt.id,
                DeviceUser.present.is_(True),
                DeviceUser.lifecycle_state == "ACTIVE",
            )
        ).all()
        if good_snapshot
        else []
    )
    continued: set[int] = set()
    card_transition_user_ids = card_transition_user_ids or set()
    for user in users:
        old = by_user.get(user.id)
        if user.identity_conflict_code or not valid_cnic(
            user.cnic_encrypted, user.cnic_lookup_hash
        ):
            if old:
                old.revoked = True
            continue
        observed = ensure_utc(snapshot.observed_at)
        bridge_card_change = bool(
            old
            and user.id in card_transition_user_ids
            and not old.revoked
            and old.terminal_serial == serial
            and old.user_id == user.user_id
            and old.uid == user.uid
            and old.cnic_lookup_hash == user.cnic_lookup_hash
            and old.last_revision + 1 == snapshot.revision
            and observed >= ensure_utc(old.observed_until)
        )
        if (
            old
            and not old.revoked
            and (
                old.terminal_serial == serial
                and old.user_id == user.user_id
                and old.uid == user.uid
                and old.fingerprint == user.terminal_identity_fingerprint
                and old.cnic_lookup_hash == user.cnic_lookup_hash
                and old.last_revision + 1 == snapshot.revision
                and observed >= ensure_utc(old.observed_until)
            )
        ):
            old.last_snapshot_id = snapshot.id
            old.last_revision = snapshot.revision
            old.observed_until = observed
            continued.add(old.id)
        else:
            # Both V1 fingerprints can describe the brief policy write. Exact
            # event fingerprints disambiguate the overlap; events lacking one
            # remain held instead of being attributed by user ID alone.
            observed_from = observed
            if bridge_card_change:
                observed_from = ensure_utc(old.observed_until)
                old.observed_until = observed
            session.add(
                AttendanceIdentityHistory(
                    zkt_device_id=zkt.id,
                    device_user_id=user.id,
                    terminal_serial=serial,
                    user_id=user.user_id,
                    uid=user.uid,
                    fingerprint=user.terminal_identity_fingerprint,
                    cnic_encrypted=user.cnic_encrypted,
                    cnic_lookup_hash=user.cnic_lookup_hash,
                    display_name_encrypted=encrypt_text(user.display_name),
                    first_snapshot_id=snapshot.id,
                    last_snapshot_id=snapshot.id,
                    last_revision=snapshot.revision,
                    observed_from=observed_from,
                    observed_until=observed,
                )
            )
    for old in previous:
        if old.id not in continued:
            old.closed = True


def valid_cnic(encrypted: str | None, digest: str | None) -> bool:
    try:
        value = decrypt_cnic(encrypted)
        return bool(value and digest and cnic_lookup(value) == digest)
    except Exception:
        return False


def plausible_reconcile_receipt(event: AttendanceEvent) -> bool:
    if not event.received_at:
        return False
    receipt_lag = ensure_utc(event.received_at) - ensure_utc(event.captured_at)
    return -timedelta(seconds=30) <= receipt_lag <= timedelta(minutes=10)


def near_live_reconcile_capture(event: AttendanceEvent) -> bool:
    if event.source != "CURRENT_RECONCILE":
        return False
    event_age = ensure_utc(event.captured_at) - ensure_utc(event.device_event_time)
    return bool(
        event.clock_quality == "OK"
        and timedelta(0) <= event_age <= timedelta(minutes=10)
        and plausible_reconcile_receipt(event)
    )


# Punches read back from the terminal's own attendance log, each with a saved
# terminal record. They differ only in what prompted the read.
TERMINAL_RECONCILE_SOURCES = frozenset({
    "CURRENT_RECONCILE", "DUMP_RECONNECT", "DUMP_STARTUP", "RECONCILE_15M", "FULL_HISTORY",
})
# Legacy (pre source-coverage) firmware reads the whole attendance log after a
# reconnect or restart and uploads it in its authenticated attendance batch,
# usually before the next roster snapshot.
DUMP_RECONCILE_SOURCES = frozenset({"DUMP_RECONNECT", "DUMP_STARTUP"})
_HEX64 = re.compile(r"[0-9a-f]{64}")


def manifest_identity_matches_event(manifest, event: AttendanceEvent) -> bool:
    if manifest.observed_user_id and manifest.observed_user_id != event.user_id:
        return False
    if not manifest.observed_uid or not event.uid or manifest.observed_uid == event.uid:
        return True
    # On some 40- and 49-byte ZKT records the first two bytes identify the
    # attendance record, not the enrolled person. The firmware retains both
    # namespaces.
    # Outside the near-live window, source_evidence requires a retained,
    # fingerprint-bound identity interval at punch time for every such record.
    return bool(
        manifest.record_size in TEXT_SOURCE_SIZES
        and (event.raw_event or {}).get("attendance_record_uid") == manifest.observed_uid
        and event.identity_terminal_fingerprint
        and (
            near_live_reconcile_capture(event)
            or (
                event.source in TERMINAL_RECONCILE_SOURCES
                and manifest.observed_user_id is not None
                and manifest.observed_user_id == event.user_id
                and plausible_reconcile_receipt(event)
            )
        )
    )


def owner_source_manifest(session: Session, event: AttendanceEvent):
    """The newest source record the event's own connector and terminal binding linked.

    A terminal that moved to another connector replays punches its previous
    connector still owns. That later baseline links its own manifest to the
    retained row only after the user, time, serial and punch all matched, so
    it neither adds to nor revokes the owner's source evidence.
    """
    from zk_add.models import TerminalRecordManifest

    return session.scalar(
        select(TerminalRecordManifest)
        .where(
            TerminalRecordManifest.attendance_event_id == event.id,
            TerminalRecordManifest.connector_id == event.connector_id,
            TerminalRecordManifest.zkt_device_id == event.zkt_device_id,
        )
        .order_by(TerminalRecordManifest.canonical_source.desc(), TerminalRecordManifest.id.desc())
        .limit(1)
    )


def authenticated_reconcile_batch(
    session: Session, event: AttendanceEvent, connector: Connector
) -> dict | None:
    """Source proof for a legacy dump punch that has no saved terminal record.

    The connector's authenticated batch carried the terminal's user ID, its
    enrolled UID and the 64-character identity fingerprint, all read from the
    terminal within ten minutes of ADD receiving them. This proves only what
    the terminal reported. It always requires a retained, fingerprint-bound
    CNIC interval for that exact user at punch time; whole-roster continuity
    never qualifies. Any saved terminal record, from any connector, takes
    precedence, so this applies only when none exists.
    """
    from zk_add.models import TerminalRecordManifest

    zkt = connector.zkt_device
    if not (
        zkt is not None
        and connector.firmware_family != "hikvision"
        and event.source in DUMP_RECONCILE_SOURCES
        and event.connector_id == connector.id
        and event.zkt_device_id == zkt.id
        and event.device_serial
        and event.device_serial == zkt.confirmed_serial == zkt.serial
        and event.clock_quality == "OK"
        and event.uid
        and _HEX64.fullmatch(event.event_uid or "")
        and _HEX64.fullmatch(event.identity_terminal_fingerprint or "")
        and plausible_reconcile_receipt(event)
    ):
        return None
    if event.id is None or session.scalar(
        select(TerminalRecordManifest.id)
        .where(TerminalRecordManifest.attendance_event_id == event.id)
        .limit(1)
    ) is not None:
        return None
    return {
        "kind": "AUTHENTICATED_RECONCILE_BATCH",
        "serial": event.device_serial,
        "requires_retained_identity": True,
    }


def source_evidence(
    session: Session,
    event: AttendanceEvent,
    connector: Connector,
    *,
    allow_reconcile_batch: bool = False,
) -> dict | None:
    """The authenticated source of a punch, or None.

    allow_reconcile_batch admits AUTHENTICATED_RECONCILE_BATCH. Only the
    automatic synced-CNIC release (which applies its own rollout window), the
    owner's backlog release and their pre-delivery recheck pass it.
    """
    from zk_add.models import TerminalSourceEpoch

    if event.source in {"LIVE", "LIVE_POLL"}:
        return {"kind": "CAPTURE_BINDING", "serial": event.device_serial}
    # Earlier firmware delivered current reconciliation punches in its normal
    # authenticated attendance batch. This proof belongs to that original
    # capture, even if a later terminal scan also attached a manifest.
    near_live = None
    if near_live_reconcile_capture(event) and connector.zkt_device:
        zkt = connector.zkt_device
        if (
            event.connector_id == connector.id
            and event.zkt_device_id == zkt.id
            and event.device_serial == zkt.confirmed_serial == zkt.serial
        ):
            near_live = {"kind": "NEAR_LIVE_RECONCILE", "serial": event.device_serial}
    manifest = owner_source_manifest(session, event)
    if manifest:
        if not (
            manifest.connector_id == connector.id
            and manifest.zkt_device_id == event.zkt_device_id
            and manifest.terminal_serial == event.device_serial
            and manifest_identity_matches_event(manifest, event)
        ):
            return None
        epoch = (
            session.get(TerminalSourceEpoch, manifest.source_epoch_id)
            if manifest.source_epoch_id
            else None
        )
        if (
            manifest.canonical_source
            and manifest.disposition in {"EVENT", "BLOCKED_IDENTITY"}
            and (
                not manifest.source_epoch_id
                or (
                    epoch and epoch.state == "ACTIVE"
                    and epoch.zkt_device_id == event.zkt_device_id
                    and epoch.terminal_generation == manifest.generation
                )
            )
        ):
            return {
                "kind": "SAVED_TERMINAL_RECORD",
                "manifest_id": manifest.id,
                "digest": manifest.raw_record_digest,
                "generation": manifest.generation,
                "epoch_id": manifest.source_epoch_id,
                # A delayed 40- or 49-byte record carries a record UID rather
                # than the enrolled UID. Its exact user ID must also be backed
                # by a retained, fingerprint-bound identity interval.
                "requires_retained_identity": bool(
                    manifest.record_size in TEXT_SOURCE_SIZES
                    and manifest.observed_uid != event.uid
                    and not near_live_reconcile_capture(event)
                ),
            }
        # A later duplicate or superseded source epoch does not revoke the
        # original near-live capture. An explicitly conflicting identity or
        # malformed/invalid-time source still prevents this fallback.
        if manifest.disposition not in {"EVENT", "BLOCKED_IDENTITY", "TERMINAL_DUPLICATE"}:
            return None
        return near_live
    if near_live:
        return near_live
    if (event.raw_event or {}).get("reconciliation_source") == "VERIFIED_TERMINAL_SOURCE":
        return {"kind": "VERIFIED_TERMINAL_SOURCE", "serial": event.device_serial}
    if allow_reconcile_batch:
        return authenticated_reconcile_batch(session, event, connector)
    return None


def identity_evidence(
    session: Session,
    event: AttendanceEvent,
    connector: Connector,
    *,
    allow_reconcile_batch: bool = False,
) -> IdentityEvidence | None:
    """No writes, guesses from names, tolerance before the first observation, or cross-terminal joins."""
    zkt = connector.zkt_device
    if (
        zkt is None
        or not event.device_serial
        or event.device_serial != zkt.confirmed_serial
        or zkt.serial != zkt.confirmed_serial
    ):
        return None
    if event.ords_status == "QUARANTINED_IDENTITY_REUSE" or event.identity_resolution_status in {
        "QUARANTINED_REUSE",
        "BLOCKED_SOURCE_CONFLICT",
    }:
        return None
    source = source_evidence(
        session, event, connector, allow_reconcile_batch=allow_reconcile_batch
    )
    if source is None:
        return None
    when = ensure_utc(event.device_event_time)
    tolerance = timedelta(seconds=settings.identity_snapshot_capture_tolerance_seconds)
    covers_punch = AttendanceIdentityHistory.observed_until >= when
    if source["kind"] != "AUTHENTICATED_RECONCILE_BATCH":
        # A punch seconds after the latest observation of an open interval.
        # A dump row has no capture-time evidence of its own, so it waits
        # until a later snapshot observes the same identity again.
        covers_punch = covers_punch | (
            AttendanceIdentityHistory.closed.is_(False)
            & (AttendanceIdentityHistory.observed_until >= when - tolerance)
        )
    history_query = select(AttendanceIdentityHistory).where(
        AttendanceIdentityHistory.zkt_device_id == zkt.id,
        AttendanceIdentityHistory.terminal_serial == event.device_serial,
        AttendanceIdentityHistory.user_id == event.user_id,
        AttendanceIdentityHistory.revoked.is_(False),
        AttendanceIdentityHistory.observed_from <= when,
        covers_punch,
    )
    if event.uid:
        history_query = history_query.where(AttendanceIdentityHistory.uid == event.uid)
    if event.device_user_id:
        history_query = history_query.where(
            AttendanceIdentityHistory.device_user_id == event.device_user_id
        )
    if event.identity_terminal_fingerprint:
        history_query = history_query.where(
            AttendanceIdentityHistory.fingerprint == event.identity_terminal_fingerprint
        )
    histories = session.scalars(
        history_query.order_by(AttendanceIdentityHistory.id.desc()).limit(101)
    ).all()
    # Duplicate observation intervals can overlap after snapshot backfills.
    # They prove one identity only when every interval has the same person,
    # fingerprint and CNIC. An authenticated saved record carries the same
    # retained punch-time proof when its capture was delayed; a transition or
    # unbounded overlap stays held.
    equivalent_overlap = bool(
        1 < len(histories) <= 100
        and event.identity_terminal_fingerprint
        and (
            near_live_reconcile_capture(event)
            or source["kind"] in {"SAVED_TERMINAL_RECORD", "AUTHENTICATED_RECONCILE_BATCH"}
        )
        and all(
            (
                h.device_user_id, h.terminal_serial, h.user_id, h.uid,
                 h.fingerprint, h.cnic_lookup_hash)
            == (
                histories[0].device_user_id, histories[0].terminal_serial,
                histories[0].user_id, histories[0].uid, histories[0].fingerprint,
                histories[0].cnic_lookup_hash)
            and valid_cnic(h.cnic_encrypted, h.cnic_lookup_hash)
            for h in histories
        )
    )
    if len(histories) == 1 or equivalent_overlap:
        h = histories[0]
        user = session.get(DeviceUser, h.device_user_id)
        if (
            user
            and not user.identity_conflict_code
            and (
                not event.identity_terminal_fingerprint
                or event.identity_terminal_fingerprint == h.fingerprint
            )
            and valid_cnic(h.cnic_encrypted, h.cnic_lookup_hash)
        ):
            return IdentityEvidence(
                h.device_user_id,
                h.cnic_encrypted,
                h.cnic_lookup_hash,
                decrypt_text(h.display_name_encrypted),
                h.fingerprint,
                {
                    "kind": (
                        "RETAINED_EQUIVALENT_INTERVALS" if equivalent_overlap
                        else "RETAINED_INTERVAL"
                    ),
                    "source": source,
                    "history_id": h.id,
                    **({"history_ids": [row.id for row in histories]} if equivalent_overlap else {}),
                    "terminal": h.terminal_serial,
                    "user_id": h.user_id,
                    "uid": h.uid,
                    "cnic_hash": h.cnic_lookup_hash,
                },
            )
        return None
    if histories:
        return None
    if source.get("requires_retained_identity"):
        return None
    # Legacy observations can prove only their existing global continuity window.
    # A changed snapshot id alone does not invalidate an unchanged employee.
    if not (
        zkt.snapshot_complete
        and zkt.identity_snapshot_stable
        and zkt.identity_snapshot_id
        and zkt.last_identity_change_at
        and zkt.identity_snapshot_observed_at
        and ensure_utc(zkt.last_identity_change_at)
        <= when
        <= ensure_utc(zkt.identity_snapshot_observed_at) + tolerance
    ):
        return None
    users = session.scalars(
        select(DeviceUser)
        .where(
            DeviceUser.zkt_device_id == zkt.id,
            DeviceUser.user_id == event.user_id,
            not_closed_elsewhere(zkt),
        )
        .limit(2)
    ).all()
    if len(users) != 1:
        return None
    user = users[0]
    if not (
        user.present
        and user.lifecycle_state == "ACTIVE"
        and not user.identity_conflict_code
        and user.snapshot_revision == zkt.identity_snapshot_revision
        and (not event.uid or user.uid == event.uid)
        and (not event.device_user_id or user.id == event.device_user_id)
        and (
            not event.identity_terminal_fingerprint
            or event.identity_terminal_fingerprint == user.terminal_identity_fingerprint
        )
        and valid_cnic(user.cnic_encrypted, user.cnic_lookup_hash)
    ):
        return None
    return IdentityEvidence(
        user.id,
        user.cnic_encrypted,
        user.cnic_lookup_hash,
        user.display_name,
        user.terminal_identity_fingerprint,
        {
            "kind": "LEGACY_CONTINUITY",
            "source": source,
            "user_key": user.id,
            "terminal": event.device_serial,
            "user_id": user.user_id,
            "uid": user.uid,
            "cnic_hash": user.cnic_lookup_hash,
            "from": ensure_utc(zkt.last_identity_change_at).isoformat(),
        },
    )
