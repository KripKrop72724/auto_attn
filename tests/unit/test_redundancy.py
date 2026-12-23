"""-DUP backup ESPs: name-rule linking, the single-writer rule and the operator actions.

A backup ESP reads the same terminal as its main device (zk_add.redundancy).
These tests pin what the release promises: the pair is not a duplicate-serial
conflict, the backup never writes, siblings' Oracle receipts are not alarms,
counts treat the pair as one site, and LINK/UNLINK/PROMOTE are audited.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import timedelta

import pytest
from sqlalchemy import select

from test_add_backend import CNIC, SERIAL, db as db, event, make_writable, snapshot_user  # noqa: F401
from test_device_health import admin_client
from zk_add import worker
from zk_add.comm_keys import create_comm_key_change
from zk_add.models import (
    AttendanceEvent,
    AuditEvent,
    Connector,
    DeviceAlert,
    DeviceCommand,
    TemporaryAdminLease,
)
from zk_add.redundancy import (
    RedundancyRefused,
    group_state,
    link_by_name,
    serial_conflicts,
)
from zk_add.schemas import OracleReceiptBatchRequest
from zk_add.service import (
    auto_certify_zkt,
    create_command,
    fleet_counts,
    ingest_attendance,
    onboard_connector,
    record_oracle_receipts,
    require_writable_user_profile,
    serialize_connector,
)
from zk_add.time_utils import utc_now

MAIN = "LF-ZONE-SWAT-01"


def board(db, number: int, name: str, *, serial: str | None = SERIAL, family: str = "zkt",
          zone_id: str | None = None) -> Connector:
    connector, _token, _created = onboard_connector(
        db, hardware_id=f"e0:72:a1:00:10:{number:02x}", zone_id=zone_id or name, zone_name=name,
        device_id=str(number), firmware_version="2.6.15", expected_serial=serial, actor="test",
        ip_address="127.0.0.1", firmware_family=family)
    db.commit()
    return connector


def command(db, connector, command_type, payload=None, key="redundancy-test-1"):
    return create_command(
        db, connector=connector, command_type=command_type, payload=payload or {}, expected_state={},
        desired_state={}, idempotency_key=key, actor="test")


def audits(db, action):
    return db.scalars(select(AuditEvent).where(AuditEvent.action == action)).all()


# --------------------------------------------------------------- name rule

def test_name_rule_links_a_dup_board_to_its_one_main_device(db):
    main = board(db, 1, MAIN)
    backup = board(db, 2, f"{MAIN}-DUP")
    assert (backup.redundancy_role, backup.primary_connector_id) == ("BACKUP", main.id)
    assert main.redundancy_role == "PRIMARY"
    assert backup.redundancy_linked_by == "system:name-rule"
    assert group_state(db, backup) == "OK" and group_state(db, main) == "OK"
    assert serial_conflicts(db, main.zkt_device) == []
    [row] = audits(db, "DEVICE_REDUNDANCY_LINKED")
    assert row.actor == "system:name-rule" and row.target_id == backup.connector_id
    assert row.after[backup.connector_id]["role"] == "BACKUP"


def test_name_rule_without_a_main_device_waits_and_links_at_a_later_heartbeat(db):
    backup = board(db, 2, f"{MAIN}-DUP")
    assert backup.redundancy_role == "BACKUP" and backup.primary_connector_id is None
    assert group_state(db, backup) == "NO_PRIMARY"
    main = board(db, 1, MAIN)
    assert link_by_name(db, backup) == "OK"
    assert backup.primary_connector_id == main.id and main.redundancy_role == "PRIMARY"


def test_name_rule_with_two_candidate_mains_is_ambiguous(db):
    board(db, 1, MAIN)
    board(db, 3, "Swat other", zone_id=MAIN, serial="OTHER")
    backup = board(db, 2, f"{MAIN}-DUP")
    assert backup.redundancy_role == "BACKUP" and backup.primary_connector_id is None
    assert group_state(db, backup) == "AMBIGUOUS_PRIMARY"
    assert audits(db, "DEVICE_REDUNDANCY_LINKED") == []


def test_name_rule_ignores_case_and_separators_and_links_dup2(db):
    main = board(db, 1, MAIN)
    first = board(db, 2, "lf-zone-swat-01_dup")
    second = board(db, 3, "LF-ZONE-SWAT-01 DUP2")
    assert first.primary_connector_id == main.id and second.primary_connector_id == main.id
    summary = serialize_connector(main)["redundancy"]
    assert summary["backup_connector_ids"] == [first.connector_id, second.connector_id]


def test_name_rule_never_changes_an_existing_link_or_an_operator_unlink(db):
    main = board(db, 1, MAIN)
    other = board(db, 3, "LF-ZONE-QUETTA-01")  # same terminal (LINK refuses SERIAL_DIFFERS)
    backup = board(db, 2, f"{MAIN}-DUP")
    client, headers = admin_client(db)
    response = client.post(f"/api/v1/devices/{backup.connector_id}/redundancy", headers=headers, json={
        "action": "LINK", "primary_connector_id": other.connector_id, "idempotency_key": "link-other-1"})
    assert response.status_code == 200, response.text
    assert link_by_name(db, backup) is None
    assert backup.primary_connector_id == other.id
    # The old main had only this backup, so it is standalone again.
    assert main.redundancy_role == "STANDALONE"

    response = client.post(f"/api/v1/devices/{backup.connector_id}/redundancy", headers=headers, json={
        "action": "UNLINK", "idempotency_key": "unlink-other-1"})
    assert response.status_code == 200, response.text
    db.refresh(backup)
    assert backup.redundancy_role == "STANDALONE"
    assert link_by_name(db, backup) is None  # the operator's decision sticks
    assert backup.redundancy_role == "STANDALONE"


def test_heartbeat_links_a_dup_board_set_up_before_its_main(db):
    from test_device_health import heartbeat

    backup = board(db, 2, f"{MAIN}-DUP")
    main = board(db, 1, MAIN)
    heartbeat(db, backup, 1)
    assert backup.primary_connector_id == main.id
    assert backup.lifecycle_state != "QUARANTINED_DUPLICATE_SERIAL"


# ---------------------------------------------------- serial-claim rule

def test_pair_is_exempt_but_a_third_claimant_is_still_quarantined(db):
    main = board(db, 1, MAIN)
    backup = board(db, 2, f"{MAIN}-DUP")
    stranger = board(db, 3, "LF-ZONE-QUETTA-01")
    for connector in (main, backup, stranger):
        connector.zkt_device.online = True
    auto_certify_zkt(db, stranger, stranger.zkt_device)
    assert stranger.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"
    # The pair's own link never counts: only the stranger conflicts.
    assert [row.id for row in serial_conflicts(db, main.zkt_device)] == [stranger.zkt_device.id]
    assert [row.id for row in serial_conflicts(db, backup.zkt_device)] == [stranger.zkt_device.id]
    assert [row.id for row in serial_conflicts(db, stranger.zkt_device)] == [
        main.zkt_device.id, backup.zkt_device.id]


@pytest.mark.parametrize("variant", ["hikvision", "custody"])
def test_hikvision_and_custody_pairs_stay_quarantined(db, variant):
    family = "hikvision" if variant == "hikvision" else "zkt"
    main = board(db, 1, MAIN, family=family)
    backup = board(db, 2, f"{MAIN}-DUP", family=family)
    if variant == "custody":
        main.zkt_custody_enabled = True  # after the link: an existing link is never changed
        assert backup.primary_connector_id == main.id
        assert group_state(db, backup) == "UNSUPPORTED_FAMILY"
    else:
        # The name rule never makes an unsupported board a backup: it stays a separate device.
        assert (backup.redundancy_role, backup.primary_connector_id) == ("STANDALONE", None)
        assert group_state(db, backup) == "OK"
    assert [row.id for row in serial_conflicts(db, main.zkt_device)] == [backup.zkt_device.id]
    main.zkt_device.online = True
    auto_certify_zkt(db, main, main.zkt_device)
    assert backup.lifecycle_state == "QUARANTINED_DUPLICATE_SERIAL"


# ------------------------------------------------------------ one writer

def linked_pair(db):
    main = board(db, 1, MAIN)
    backup = board(db, 2, f"{MAIN}-DUP")
    for connector in (main, backup):
        make_writable(connector)
        zkt = connector.zkt_device
        zkt.terminal_binding_state = "CONFIRMED"
        zkt.confirmed_serial = SERIAL
    db.commit()
    return main, backup


def test_backup_is_read_only_and_refuses_terminal_writes(db):
    main, backup = linked_pair(db)
    zkt = backup.zkt_device
    zkt.stability_since = utc_now() - timedelta(minutes=10)
    auto_certify_zkt(db, backup, zkt)
    assert (zkt.certification_state, zkt.writes_disabled_reason) == ("READ_ONLY", "REDUNDANT_BACKUP")
    assert not any(zkt.capability_profile[key] for key in ("user_write", "create_user", "delete_user",
                                                           "admin_lease", "protocol_restart"))
    for command_type, payload in (("RESTART_ZKT", {}), ("CREATE_USER", {}), ("GRANT_TEMP_ADMIN", {}),
                                  ("APPLY_CONFIG", {"mode": "ESP_AND_TERMINAL"})):
        with pytest.raises(RedundancyRefused) as refused:
            command(db, backup, command_type, payload)
        assert refused.value.code == "BACKUP_READ_ONLY" and refused.value.status_code == 409
        assert isinstance(refused.value, ValueError) and "Use the main device" in str(refused.value)
    with pytest.raises(RedundancyRefused, match="BACKUP_READ_ONLY"):
        require_writable_user_profile(backup, "create_user")
    for index, (command_type, payload) in enumerate((
            ("ESP_REBOOT", {}), ("REFRESH_USERS", {}), ("PIN_TERMINAL_SERIAL", {"serial": SERIAL}),
            ("APPLY_CONFIG", {"mode": "ESP_ONLY"}))):
        assert command(db, backup, command_type, payload, key=f"allowed-{index}-x").command_type == command_type
        db.rollback()
    # The main device keeps writing.
    assert require_writable_user_profile(main, "create_user") is main.zkt_device


def test_restart_route_answers_409_backup_read_only(db):
    _main, backup = linked_pair(db)
    client, headers = admin_client(db)
    response = client.post(f"/api/v1/devices/{backup.connector_id}/restart", headers=headers, json={
        "reason": "test restart", "idempotency_key": "restart-backup-1", "password": "correct-password"})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "BACKUP_READ_ONLY"


def test_commands_to_removed_connectors_are_refused(db):
    main = board(db, 1, MAIN)
    main.active = False
    main.removed_at = utc_now()
    db.commit()
    for command_type in ("REFRESH_USERS", "ESP_REBOOT"):
        with pytest.raises(RedundancyRefused) as refused:
            command(db, main, command_type)
        assert refused.value.code == "NOT_IN_SERVICE"


def test_worker_never_sends_a_queued_terminal_write_to_a_board_that_became_a_backup(db, monkeypatch):
    main, backup = linked_pair(db)
    client, headers = admin_client(db)
    queued = command(db, main, "RESTART_ZKT")
    db.commit()
    response = client.post(f"/api/v1/devices/{backup.connector_id}/redundancy", headers=headers,
                           json={"action": "PROMOTE", "idempotency_key": "promote-backup-1"})
    assert response.status_code == 200, response.text
    db.expire_all()
    assert main.redundancy_role == "BACKUP"

    @contextmanager
    def scope():
        yield db
        db.commit()

    monkeypatch.setattr(worker, "session_scope", scope)
    monkeypatch.setattr(worker, "mark_stale_connectors", lambda now: [])
    dispatch, *_rest = worker.prepare_maintenance_tick(utc_now())
    db.expire_all()
    assert (queued.status, queued.error_code) == ("EXPIRED", "BACKUP_READ_ONLY")
    assert all(payload.get("command_id") != queued.command_id for _target, payload in dispatch)


def test_comm_key_terminal_change_is_refused_on_a_grouped_terminal(db):
    main, backup = linked_pair(db)
    main.comm_key_capable = True
    db.commit()
    with pytest.raises(RedundancyRefused) as refused:
        create_comm_key_change(
            db, connector=main, new_key="123456", mode="ESP_AND_TERMINAL", expected_revision=0,
            expected_terminal_serial=SERIAL, reason="rotate the key", idempotency_key="comm-key-group-1",  # gitleaks:allow -- test idempotency key, not a secret
            typed_confirmation=f"CHANGE {main.connector_id} {SERIAL}", actor="test")
    assert refused.value.code == "GROUPED_TERMINAL_KEY"


# --------------------------------------------------- receipts and identity

def receipt_batch(uid):
    return OracleReceiptBatchRequest(confirmation_path="FIRMWARE_LIVE", oracle_observed_at=utc_now(),
                                     event_uids=[uid])


def test_sibling_receipt_is_a_duplicate_not_an_alarm(db):
    main, backup = linked_pair(db)
    stranger = board(db, 3, "LF-ZONE-QUETTA-01", serial="OTHER")
    uid = "9" * 64
    assert record_oracle_receipts(db, connector=backup, batch=receipt_batch(uid)) == (0, 1, 0)
    assert record_oracle_receipts(db, connector=main, batch=receipt_batch(uid)) == (0, 0, 0)
    assert db.scalar(select(DeviceAlert).where(DeviceAlert.code == "ORACLE_RECEIPT_CONNECTOR_MISMATCH")) is None

    # The owner's event arrives with the sibling's receipt on file: no alert.
    snapshot_user(db, main)
    ingest_attendance(db, connector=main, events=[event(event_uid=uid)])
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == uid))
    assert row.connector_id == main.id and row.ords_status == "PENDING"
    assert db.scalar(select(DeviceAlert).where(DeviceAlert.code == "ORACLE_RECEIPT_CONNECTOR_MISMATCH")) is None

    # The owner then confirms it: the receipt moves to the owner and applies.
    assert record_oracle_receipts(db, connector=main, batch=receipt_batch(uid)) == (1, 0, 0)
    # A board outside the group is still a HIGH mismatch.
    assert record_oracle_receipts(db, connector=stranger, batch=receipt_batch(uid)) == (0, 0, 1)
    alert = db.scalar(select(DeviceAlert).where(DeviceAlert.code == "ORACLE_RECEIPT_CONNECTOR_MISMATCH"))
    assert alert.connector_id == stranger.id and alert.severity == "HIGH"


def test_backup_falls_back_to_the_main_roster_for_identity(db):
    main, backup = linked_pair(db)
    snapshot_user(db, main)
    accepted, _duplicates = ingest_attendance(db, connector=backup, events=[event(event_uid="5" * 64)])
    assert accepted == ["5" * 64]
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "5" * 64))
    assert row.connector_id == backup.id
    assert row.ords_status == "PENDING" and row.cnic_last4
    # Provenance names the roster that resolved it: the main's terminal row and snapshot.
    assert row.raw_event["identity_roster_zkt_id"] == main.zkt_device.id
    assert row.identity_snapshot_id == main.zkt_device.identity_snapshot_id


def test_backup_does_not_borrow_a_main_roster_user_it_could_not_resolve(db):
    """A main-roster user with no CNIC would be held anyway: the held punch stays on the backup's roster."""
    main, backup = linked_pair(db)
    snapshot_user(db, main, name="Ayesha")
    ingest_attendance(db, connector=backup, events=[event(event_uid="4" * 64)])
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "4" * 64))
    assert row.connector_id == backup.id and row.ords_status == "BLOCKED_IDENTITY"
    assert row.device_user_id is None and row.identity_snapshot_id in (None, backup.zkt_device.identity_snapshot_id)
    assert "identity_roster_zkt_id" not in (row.raw_event or {})


def test_removed_board_still_connected_keeps_its_punches_without_a_refresh_command(db):
    """The auto identity refresh is skipped for a removed board instead of failing the batch."""
    main = board(db, 1, MAIN)
    make_writable(main)
    snapshot_user(db, main, uid="7", user_id="03199", name=f"JawadHus-{CNIC}")
    main.zkt_device.confirmed_serial = main.zkt_device.serial
    main.active, main.removed_at = False, utc_now()
    db.commit()
    accepted, _duplicates = ingest_attendance(
        db, connector=main, events=[event(event_uid="3" * 64, user_id="03199", uid=None)])
    assert accepted == ["3" * 64]
    assert db.scalar(select(DeviceCommand).where(DeviceCommand.connector_id == main.id,
                                                 DeviceCommand.command_type == "REFRESH_USERS")) is None


def test_unlinked_board_does_not_borrow_another_roster(db):
    main = board(db, 1, MAIN)
    stranger = board(db, 3, "LF-ZONE-QUETTA-01", serial="OTHER")
    make_writable(main)
    snapshot_user(db, main)
    ingest_attendance(db, connector=stranger, events=[event(event_uid="6" * 64)])
    row = db.scalar(select(AttendanceEvent).where(AttendanceEvent.event_uid == "6" * 64))
    assert row.ords_status != "PENDING" and row.cnic_last4 is None


# ------------------------------------------------------- offline alerts

@pytest.fixture()
def sweep(db, monkeypatch):
    @contextmanager
    def scope():
        yield db
        db.commit()

    monkeypatch.setattr(worker, "session_scope", scope)
    monkeypatch.setattr(worker, "PROCESS_STARTED_AT", utc_now() - timedelta(hours=1))

    def run(seconds_from_now=0):
        worker.mark_stale_connectors(utc_now() + timedelta(seconds=seconds_from_now))
        db.expire_all()
    return run


def silent(db, *connectors, seconds=600):
    for connector in connectors:
        connector.connected, connector.lifecycle_state = True, "ONLINE"
        connector.last_seen_at = utc_now() - timedelta(seconds=seconds)
    db.commit()


def offline_alerts(db, connector):
    return {(row.code, row.severity, row.message) for row in db.scalars(select(DeviceAlert).where(
        DeviceAlert.connector_id == connector.id, DeviceAlert.state == "OPEN"))}


def test_offline_alert_severities_follow_the_backup(db, sweep):
    main, backup = linked_pair(db)
    silent(db, backup)
    main.connected, main.last_seen_at = True, utc_now()
    db.commit()
    sweep(30)
    assert offline_alerts(db, backup) == {(
        "BACKUP_OFFLINE", "WARNING",
        "Backup ESP heartbeat is stale; the main device still reads the terminal.")}

    # The backup reports again; the main goes silent: covered, so WARNING.
    backup.connected, backup.last_seen_at = True, utc_now() + timedelta(seconds=60)
    db.query(DeviceAlert).filter(DeviceAlert.connector_id == backup.id).delete()
    silent(db, main)
    sweep(30)
    assert offline_alerts(db, main) == {(
        "ESP_OFFLINE", "WARNING", "Main device offline; the backup is reading the terminal.")}

    # The backup goes silent too: the main's outage pages again.
    backup.connected = False
    db.commit()
    worker.refresh_main_offline_severity(db)
    assert offline_alerts(db, main) == {("ESP_OFFLINE", "HIGH", "ESP heartbeat is stale.")}


def test_offline_alerts_follow_a_role_swap_while_both_boards_are_silent(db, sweep):
    main, backup = linked_pair(db)
    silent(db, main, backup)
    sweep(30)
    assert {code for code, *_ in offline_alerts(db, main)} == {"ESP_OFFLINE"}
    assert {code for code, *_ in offline_alerts(db, backup)} == {"BACKUP_OFFLINE"}
    client, headers = admin_client(db)
    response = post(client, headers, backup, action="PROMOTE", idempotency_key="promote-silent-1")
    assert response.status_code == 200, response.text
    db.expire_all()
    # The silent new main pages HIGH (nothing covers the site); the old main is now a backup.
    assert offline_alerts(db, backup) == {("ESP_OFFLINE", "HIGH", "ESP heartbeat is stale.")}
    assert offline_alerts(db, main) == {(
        "BACKUP_OFFLINE", "WARNING",
        "Backup ESP heartbeat is stale; the main device still reads the terminal.")}
    replaced = db.scalar(select(DeviceAlert).where(DeviceAlert.connector_id == backup.id,
                                                   DeviceAlert.code == "BACKUP_OFFLINE"))
    assert replaced.state == "RESOLVED"
    assert replaced.details["resolution"]["reason"] == "ROLE_CHANGED"
    current = db.scalar(select(DeviceAlert).where(DeviceAlert.connector_id == backup.id,
                                                  DeviceAlert.code == "ESP_OFFLINE", DeviceAlert.state == "OPEN"))
    assert "resolution" not in (current.details or {})


def test_standalone_offline_alert_is_unchanged(db, sweep):
    main = board(db, 1, MAIN)
    silent(db, main)
    sweep(30)
    assert offline_alerts(db, main) == {("ESP_OFFLINE", "HIGH", "ESP heartbeat is stale.")}


# ------------------------------------------------------------- counts

def test_fleet_counts_leave_out_backups_and_removed_boards(db):
    main, backup = linked_pair(db)
    other = board(db, 3, "LF-ZONE-QUETTA-01", serial="OTHER")
    removed = board(db, 4, "LF-ZONE-OLD-01", serial="OLD")
    removed.active, removed.removed_at = False, utc_now()
    main.connected, main.lifecycle_state = False, "OFFLINE"
    backup.connected, backup.lifecycle_state = True, "ONLINE"
    other.lifecycle_state = "ONLINE"
    db.commit()
    counts = fleet_counts(db)
    assert counts["total"] == 2
    assert counts.get("offline") == 1 and counts.get("online") == 1
    assert (counts["backups_total"], counts["backups_online"], counts["sites_on_backup"]) == (1, 1, 1)


# --------------------------------------------------------- operator API

def post(client, headers, connector, **body):
    return client.post(f"/api/v1/devices/{connector.connector_id}/redundancy", headers=headers,
                       json={"idempotency_key": "redundancy-key-1", **body})


def test_link_unlink_and_promote_are_audited_and_published(db, monkeypatch):
    published = []

    async def publish(kind, data):
        published.append((kind, data))

    monkeypatch.setattr("zk_add.web.browser_events.publish", publish)
    main = board(db, 1, MAIN)
    spare_dup = board(db, 2, "LF-ZONE-SWAT-01-BACKUP")  # no DUP suffix: standalone
    client, headers = admin_client(db)

    response = post(client, headers, spare_dup, action="LINK", primary_connector_id=main.connector_id)
    assert response.status_code == 200, response.text
    body = response.json()["redundancy"]
    assert body["role"] == "BACKUP" and body["primary_connector_id"] == main.connector_id
    assert body["group_state"] == "NAME_MISMATCH" and body["dup_name"] is False
    assert {data["connector_id"] for _kind, data in published} == {main.connector_id, spare_dup.connector_id}
    [linked] = audits(db, "DEVICE_REDUNDANCY_LINKED")
    assert linked.actor == "StateHealthAdmin"
    assert linked.before[spare_dup.connector_id]["role"] == "STANDALONE"
    assert linked.after[spare_dup.connector_id]["role"] == "BACKUP"

    # A repeat changes nothing and writes no second audit row.
    assert post(client, headers, spare_dup, action="LINK",
                primary_connector_id=main.connector_id).status_code == 200
    assert len(audits(db, "DEVICE_REDUNDANCY_LINKED")) == 1

    response = post(client, headers, spare_dup, action="PROMOTE")
    assert response.status_code == 200, response.text
    db.expire_all()
    assert (spare_dup.redundancy_role, main.redundancy_role) == ("PRIMARY", "BACKUP")
    assert main.primary_connector_id == spare_dup.id
    [promoted] = audits(db, "DEVICE_PROMOTED_TO_MAIN")
    assert promoted.after[main.connector_id]["role"] == "BACKUP"

    response = post(client, headers, main, action="UNLINK")
    assert response.status_code == 200, response.text
    db.expire_all()
    assert (spare_dup.redundancy_role, main.redundancy_role) == ("STANDALONE", "STANDALONE")
    assert len(audits(db, "DEVICE_REDUNDANCY_UNLINKED")) == 1


@pytest.mark.parametrize("case,code", [
    ("self", "SELF_LINK"), ("chain", "BACKUP_CHAIN"), ("family", "FAMILY_MISMATCH"),
    ("spare", "IS_SPARE"), ("removed", "NOT_IN_SERVICE"),
])
def test_link_refusals(db, case, code):
    main = board(db, 1, MAIN)
    backup = board(db, 2, f"{MAIN}-DUP")
    target = board(db, 3, "LF-ZONE-QUETTA-01", serial="OTHER",
                   family="hikvision" if case == "family" else "zkt")
    primary = {"self": target, "chain": backup}.get(case, main)
    if case == "spare":
        target.is_spare = True
    if case == "removed":
        main.active, main.removed_at = False, utc_now()
    db.commit()
    client, headers = admin_client(db)
    response = post(client, headers, target, action="LINK", primary_connector_id=primary.connector_id)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == code


def test_promote_waits_for_an_active_admin_lease(db):
    main, backup = linked_pair(db)
    db.add(TemporaryAdminLease(lease_id="lease-redundancy-1", zkt_device_id=main.zkt_device.id,
                               device_user_id=1, state="ACTIVE"))
    db.commit()
    client, headers = admin_client(db)
    response = post(client, headers, backup, action="PROMOTE")
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "ADMIN_LEASE_ACTIVE"
    assert backup.redundancy_role == "BACKUP"


def test_spare_toggle_on_a_grouped_board_says_unlink_first(db):
    _main, backup = linked_pair(db)
    client, headers = admin_client(db)
    response = client.patch(f"/api/v1/devices/{backup.connector_id}/spare", headers=headers,
                            json={"spare": True})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "UNLINK_FIRST"


def test_redundancy_route_needs_csrf(db):
    _main, backup = linked_pair(db)
    client, _headers = admin_client(db)
    assert post(client, {}, backup, action="UNLINK").status_code == 403


# ------------------------------------------------------------- payload

def test_serialize_connector_carries_redundancy_and_removal_fields(db):
    main, backup = linked_pair(db)
    row = serialize_connector(backup)
    assert row["redundancy"] == {
        "role": "BACKUP", "primary_connector_id": main.connector_id,
        "primary_display_name": row["redundancy"]["primary_display_name"],
        "backup_connector_ids": [], "group_state": "OK", "dup_name": True,
    }
    assert row["redundancy"]["primary_display_name"]
    assert serialize_connector(main)["redundancy"]["backup_connector_ids"] == [backup.connector_id]
    for key in ("removed_at", "removed_by", "removed_reason", "original_hardware_id"):
        assert row[key] is None
    removed_at = utc_now()
    main.removed_at, main.removed_by, main.removed_reason = removed_at, "StateHealthAdmin", "Replaced"
    main.original_hardware_id = main.hardware_id
    assert serialize_connector(main)["removed_at"] == removed_at.isoformat()


def test_standalone_payload_never_queries(db):
    from sqlalchemy import event as sa_event

    main = board(db, 1, MAIN)
    db.refresh(main)
    _ = main.zkt_device
    statements = []
    engine = db.get_bind()

    def record(_conn, _cursor, statement, *_args):
        statements.append(statement)

    sa_event.listen(engine, "before_cursor_execute", record)
    try:
        summary = serialize_connector(main)["redundancy"]
    finally:
        sa_event.remove(engine, "before_cursor_execute", record)
    assert summary["role"] == "STANDALONE" and summary["group_state"] == "OK"
    assert statements == []


def flushed_commands(db, monkeypatch, connector):
    """What the WebSocket flush (on connect and after each heartbeat) would send this board."""
    from zk_add import web

    @contextmanager
    def scope():
        yield db
        db.commit()

    monkeypatch.setattr(web, "session_scope", scope)
    return [payload.get("command_type") for payload in web.pending_command_payloads(connector.connector_id)]


def test_websocket_flush_never_sends_terminal_writes_to_a_backup(db, monkeypatch):
    main = board(db, 1, MAIN)
    other = board(db, 2, "LF-ZONE-SWAT-01-SPAREBOARD", serial="OTHER")
    make_writable(other)
    db.commit()
    restart = command(db, other, "RESTART_ZKT", key="flush-restart-1")
    command(db, other, "REFRESH_USERS", key="flush-refresh-1")
    db.commit()
    assert sorted(flushed_commands(db, monkeypatch, other)) == ["REFRESH_USERS", "RESTART_ZKT"]
    # Became a backup without going through LINK's clean-up: the send gate alone holds.
    other.redundancy_role, other.primary_connector_id = "BACKUP", main.id
    db.commit()
    assert flushed_commands(db, monkeypatch, other) == ["REFRESH_USERS"]
    # Through LINK the queued write also ends now, with the reason.
    other.redundancy_role, other.primary_connector_id = "STANDALONE", None
    db.commit()
    client, headers = admin_client(db)
    response = post(client, headers, other, action="LINK", primary_connector_id=main.connector_id,
                    idempotency_key="flush-link-1")
    assert response.status_code == 200, response.text
    db.expire_all()
    assert (restart.status, restart.error_code) == ("EXPIRED", "BACKUP_READ_ONLY")
    assert flushed_commands(db, monkeypatch, other) == ["REFRESH_USERS"]
    # A removed board gets nothing at all.
    other.active, other.removed_at = False, utc_now()
    db.commit()
    assert flushed_commands(db, monkeypatch, other) == []


@pytest.mark.parametrize("action", ["LINK", "PROMOTE"])
def test_role_change_waits_for_a_terminal_write_already_sent(db, action):
    main, backup = linked_pair(db)
    if action == "LINK":
        writer = board(db, 3, "LF-ZONE-SWAT-01-SPAREBOARD", serial="OTHER")
        make_writable(writer)
        target, body = writer, {"primary_connector_id": main.connector_id}
    else:
        writer, target, body = main, backup, {}
    db.commit()
    sent = command(db, writer, "RESTART_ZKT", key=f"in-flight-{action}")
    sent.status = "DISPATCHED"
    db.commit()
    client, headers = admin_client(db)
    response = post(client, headers, target, action=action, idempotency_key=f"busy-{action}-1", **body)
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "WRITE_IN_PROGRESS"


def test_removed_board_is_dropped_from_its_command_queue(db, monkeypatch):
    """A queued command for a board removed from ADD ends as NOT_IN_SERVICE at the next tick."""
    main = board(db, 1, MAIN)
    queued = command(db, main, "REFRESH_USERS")
    main.active, main.removed_at = False, utc_now()
    db.commit()
    for row in db.scalars(select(DeviceCommand).where(DeviceCommand.id == queued.id)):
        refusal = worker.dispatch_refusal(main, row)
        worker._end_command(db, row, main, now=utc_now(), code=refusal.code, message=refusal.message)
    assert (queued.status, queued.error_code) == ("EXPIRED", "NOT_IN_SERVICE")


# ------------------------------------------------------------ PostgreSQL

@pytest.fixture()
def postgres_session():
    import os
    from uuid import uuid4

    from sqlalchemy import MetaData, create_engine, text
    from sqlalchemy.orm import Session

    from zk_add.db import Base

    url = os.environ.get("ADD_SAFE_REPAIR_TEST_DATABASE_URL")
    if not url and os.environ.get("CI"):
        url = os.environ.get("ADD_DATABASE_URL")
    if not url or not url.startswith("postgresql"):
        pytest.skip("Set ADD_SAFE_REPAIR_TEST_DATABASE_URL for PostgreSQL qualification")
    schema = "redundancy_test_" + uuid4().hex
    admin = create_engine(url)
    with admin.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    engine = create_engine(url, connect_args={"options": f"-csearch_path={schema} -cstatement_timeout=30000"})
    try:
        metadata = MetaData()
        for table in Base.metadata.tables.values():
            table.to_metadata(metadata)
        metadata.create_all(engine)
        with Session(engine) as session:
            yield session
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
        admin.dispose()


def test_linking_counts_and_promotion_on_postgres(postgres_session, db):  # db sets the test keys
    from zk_add.redundancy import apply_redundancy_action

    session = postgres_session
    main = board(session, 1, MAIN)
    backup = board(session, 2, "lf-zone-swat-01-dup")
    assert backup.primary_connector_id == main.id and main.redundancy_role == "PRIMARY"
    assert serial_conflicts(session, main.zkt_device) == []
    main.connected, backup.connected = False, True
    session.commit()
    counts = fleet_counts(session)
    assert (counts["total"], counts["backups_total"], counts["sites_on_backup"]) == (1, 1, 1)
    changed, members = apply_redundancy_action(session, backup, action="PROMOTE", primary_connector_id=None,
                                               actor="test")
    session.commit()
    assert changed and {member.id for member in members} == {main.id, backup.id}
    assert (backup.redundancy_role, main.redundancy_role, main.primary_connector_id) == (
        "PRIMARY", "BACKUP", backup.id)
    assert serialize_connector(backup)["redundancy"]["backup_connector_ids"] == [main.connector_id]
