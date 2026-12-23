"""What a firmware update says when nothing is left to do, when it waits, and when its device is gone."""
from __future__ import annotations

import pytest
from sqlalchemy import func, select

from test_firmware_one_click import (  # noqa: F401 - db and postgres_engine are fixtures
    admin_client, audits, campaign, db as db, plain_connector, plain_release, postgres_engine as postgres_engine,
    succeed,
)
from test_ota_interrupted_retry import beat, stalled, stuck
from zk_add import ota
from zk_add.device_removal import REMOVED_MESSAGE, remove, restore
from zk_add.firmware_campaigns import clear_history, create_for_zones
from zk_add.models import Connector
from zk_add.ota import (
    FirmwareCampaign, FirmwareDeployment, FirmwareRelease, campaign_detail, campaign_page, control_campaign,
    record_progress,
)
from zk_add.settings import settings

NOTHING_LEFT = ("Nothing is left to install here. To try again, press Update firmware and choose this zone, "
                "or Retry in Inspect deployments if it is offered.")


# --- Resume ------------------------------------------------------------------------------------------


@pytest.mark.parametrize("state, statuses, allowed", [
    ("AVAILABLE", ["FAILED"], False),
    ("AVAILABLE", ["ROLLED_BACK", "FAILED"], False),
    ("AVAILABLE", ["FAILED", "PENDING"], True),
    ("AVAILABLE", ["FAILED", "BOOTED_PENDING"], True),
    ("AVAILABLE", ["SUCCEEDED", "FAILED"], False),
    ("HIL_ONLY", ["SUCCEEDED", "FAILED"], True),
    ("HIL_ONLY", ["FAILED"], False),
])
def test_resume_is_refused_only_when_no_device_is_left_to_update(db, state, statuses, allowed):
    rel = plain_release(db)
    rel.state = state
    devices = [plain_connector(db, f"resume{index}") for index in range(len(statuses))]
    row, _ = campaign(db, rel, devices[0].zone_id, status="PAUSED", deployments=[
        (device, status, status != "PENDING", None) for device, status in zip(devices, statuses)])
    row.pause_reason = f"{devices[0].connector_id}: FAILED (BOOT_HEALTH_TIMEOUT)"
    db.commit()
    client, headers = admin_client(db)
    answer = client.post(f"/api/v1/firmware/campaigns/{row.campaign_id}/resume", headers=headers)
    db.expire_all()
    stored = db.get(FirmwareCampaign, row.id)
    if allowed:
        assert answer.status_code == 200, answer.text
        assert stored.status == "ACTIVE"
    else:
        assert (answer.status_code, answer.json()["detail"]) == (409, NOTHING_LEFT)
        # The update stays stopped and keeps its reason.
        assert stored.status == "PAUSED" and stored.pause_reason.endswith("FAILED (BOOT_HEALTH_TIMEOUT)")


@pytest.mark.parametrize("status, action, message", [
    ("ACTIVE", "resume", "An active firmware campaign cannot be resumed. It is already active."),
    ("PAUSED", "pause", "A paused firmware campaign cannot be paused. It is already paused."),
    ("CANCELLED", "cancel", "A cancelled firmware campaign cannot be cancelled. It is already cancelled."),
    ("COMPLETED", "pause", "A completed firmware campaign cannot be paused."),
])
def test_a_late_press_says_that_it_is_already_done(db, status, action, message):
    row, _ = campaign(db, plain_release(db), "ZONE-LATE", status=status)
    with pytest.raises(ValueError) as refused:
        control_campaign(db, campaign_public_id=row.campaign_id, action=action)
    assert str(refused.value) == message


# --- A device that already runs the version ----------------------------------------------------------


def hikvision(db, monkeypatch):
    monkeypatch.setattr(settings, "firmware_ota_enabled", True)
    rel = plain_release(db, "3.1.7")
    rel.manifest = {**rel.manifest, "firmware_family": "hikvision", "project_name": "zone_lite_hikvision"}

    def device(name, version, zone):
        row = plain_connector(db, name)
        row.zone_id, row.firmware_version, row.firmware_family = zone, version, "hikvision"
        row.ota_capable = row.ota_secure_boot = row.ota_rollback_enabled = True
        row.ota_partition_layout, row.ota_running_partition = ota.OTA_LAYOUT, "ota_0"
        row.ota_image_sha256, row.ota_state = "d" * 64, "OTA_READY"
        db.flush()
        return row
    return rel, device


def test_a_device_on_the_chosen_version_is_skipped(db, monkeypatch):
    rel, device = hikvision(db, monkeypatch)
    device("same", "zone-lite-3.1.7", "ZONE-SAME")
    device("mixed-new", "zone-lite-3.1.7", "ZONE-MIXED")
    older = device("mixed-old", "zone-lite-3.1.4", "ZONE-MIXED")
    device("old", "zone-lite-3.1.4", "ZONE-OLD")
    result = create_for_zones(db, release_public_id=rel.release_id, actor="operator",
                              zone_ids=["ZONE-SAME", "ZONE-MIXED", "ZONE-OLD"], idempotency_key="same-version-1")
    same, mixed, old = result["results"]
    assert (same["outcome"], same["message"]) == ("BLOCKED", "Nothing to update: this zone already runs 3.1.7.")
    assert db.scalar(select(func.count(FirmwareCampaign.id)).where(FirmwareCampaign.zone_id == "ZONE-SAME")) == 0
    assert (mixed["outcome"], mixed["eligible"]) == ("CREATED", 1)
    assert list(db.scalars(select(FirmwareDeployment.connector_id).join(FirmwareCampaign).where(
        FirmwareCampaign.zone_id == "ZONE-MIXED"))) == [older.id]
    assert (old["outcome"], old["eligible"]) == ("CREATED", 1)


# --- A retry that worked -----------------------------------------------------------------------------


@pytest.mark.parametrize("first_try", ["ROLLED_BACK", "FAILED"])
def test_a_retry_that_succeeds_completes_the_campaign(db, first_try):
    device = plain_connector(db, "retried")
    row, (first, retry) = campaign(db, plain_release(db), device.zone_id, deployments=[
        (device, first_try, True, None), (device, "OFFERED", True, None)])
    succeed(db, device, retry)
    assert (first.status, retry.status) == (first_try, "SUCCEEDED")
    assert db.get(FirmwareCampaign, row.id).status == "COMPLETED"


def test_a_success_followed_by_a_failed_retry_or_another_failed_device_stays_open(db):
    rel = plain_release(db)
    device, other = plain_connector(db, "one"), plain_connector(db, "two")
    later_failure, _ = campaign(db, rel, "ZONE-LATER", deployments=[
        (device, "SUCCEEDED", True, None), (device, "FAILED", True, None)])
    two_devices, _ = campaign(db, rel, "ZONE-TWO", deployments=[
        (device, "FAILED", True, None), (device, "SUCCEEDED", True, None), (other, "FAILED", True, None)])
    assert not ota.complete_if_succeeded(db, later_failure)
    assert not ota.complete_if_succeeded(db, two_devices)


def test_clear_history_records_a_worked_retry_as_completed(db):
    device = plain_connector(db, "stuck")
    row, _ = campaign(db, plain_release(db), device.zone_id, deployments=[
        (device, "FAILED", True, None), (device, "SUCCEEDED", True, None)])
    db.commit()
    clear_history(db, actor="operator")
    assert [item.target_id for item in audits(db, "FIRMWARE_CAMPAIGN_COMPLETED")] == [row.campaign_id]
    assert audits(db, "FIRMWARE_CAMPAIGN_CANCEL") == []


# --- Waiting for an offline device -------------------------------------------------------------------


@pytest.mark.parametrize("connected, code", [(False, "NATIONWIDE_TARGET_OFFLINE"), (True, None)])
def test_a_queued_offline_device_is_shown_as_waiting(db, connected, code):
    device = plain_connector(db, "queued")
    device.connected = connected
    row, _ = campaign(db, plain_release(db), device.zone_id, deployments=[(device, "PENDING", False, None)])
    detail = campaign_detail(db, row.campaign_id)
    [summary] = campaign_page(db, limit=10)["rows"]
    for shown in (detail, summary):
        assert (shown["waiting"] or {}).get("code") == code
    assert detail["deployments"][0]["error_code"] == code
    assert db.scalar(select(FirmwareDeployment.error_code)) is None  # shown only, nothing stored


@pytest.mark.parametrize("campaign_status, status", [("PAUSED", "PENDING"), ("ACTIVE", "DOWNLOADING"),
                                                     ("COMPLETED", "SUCCEEDED")])
def test_only_a_running_update_with_a_queued_device_waits(db, campaign_status, status):
    device = plain_connector(db, "quiet")
    device.connected = False
    row, _ = campaign(db, plain_release(db), device.zone_id, status=campaign_status,
                      deployments=[(device, status, status != "PENDING", None)])
    detail = campaign_detail(db, row.campaign_id)
    assert detail["waiting"] is None and detail["deployments"][0]["error_code"] is None


# --- "Updating" ends with the update -----------------------------------------------------------------


def downloading(db):
    _rel, device, run, deployment = stalled(db)
    record_progress(db, connector=device, deployment_public_id=deployment.deployment_id, state="DOWNLOADING",
                    bytes_written=deployment.bytes_written)
    db.commit()
    assert device.ota_state == "UPDATING"
    return device, run, deployment


def test_a_failure_the_device_reports_ends_updating(db):
    device, _run, deployment = downloading(db)
    record_progress(db, connector=device, deployment_public_id=deployment.deployment_id, state="FAILED",
                    bytes_written=deployment.bytes_written, error_code="IMAGE_HASH_MISMATCH")
    db.commit()
    assert device.ota_state == "OTA_BLOCKED"
    beat(db, device, stuck(state="FAILED", error="IMAGE_HASH_MISMATCH"))
    assert db.get(Connector, device.id).ota_state == "OTA_BLOCKED"


@pytest.mark.parametrize("state, action, mark", [
    ("DOWNLOADING", "cancel", "OTA_READY"),
    ("READY_TO_BOOT", "cancel", "UPDATING"),  # The board already installs: it goes on.
    ("DOWNLOADING", "pause", "UPDATING"),
])
def test_cancel_ends_updating_only_while_the_device_downloads(db, state, action, mark):
    device, run, deployment = downloading(db)
    if state == "READY_TO_BOOT":
        record_progress(db, connector=device, deployment_public_id=deployment.deployment_id, state=state,
                        bytes_written=db.get(FirmwareRelease, deployment.release_id).image_size)
        db.commit()
    control_campaign(db, campaign_public_id=run.campaign_id, action=action)
    db.commit()
    db.expire_all()
    assert db.get(Connector, device.id).ota_state == mark


# --- The device is removed from ADD ------------------------------------------------------------------


def take_out(db, device, key):
    remove(db, device, typed_confirmation=device.display_name, reason="The device was replaced after a fault",
           actor="operator", idempotency_key=key)
    db.commit()
    db.expire_all()


@pytest.mark.parametrize("status, before", [("PENDING", "ACTIVE"), ("BOOTED_PENDING", "ACTIVE"),
                                            ("FAILED", "PAUSED")])
def test_removing_the_only_device_closes_its_update(db, status, before):
    rel = plain_release(db)
    device = plain_connector(db, "leaving")
    row, _ = campaign(db, rel, device.zone_id, status=before,
                      deployments=[(device, status, status != "PENDING", None)])
    unrelated, _ = campaign(db, rel, "ZONE-STAYS", deployments=[
        (plain_connector(db, "stays"), "PENDING", False, None)])
    db.commit()
    take_out(db, device, "remove-only-device-1")
    stored = db.get(FirmwareCampaign, row.id)
    assert (stored.status, stored.pause_reason) == ("CANCELLED", REMOVED_MESSAGE)
    assert db.get(FirmwareCampaign, unrelated.id).status == "ACTIVE"
    restore(db, device, reason="The device came back from repair", actor="operator",
            idempotency_key="restore-only-device-1")
    db.commit()
    db.expire_all()
    assert db.get(FirmwareCampaign, row.id).status == "CANCELLED"


@pytest.mark.parametrize("other_status, before", [("FAILED", "PAUSED"), ("PENDING", "ACTIVE"),
                                                  ("SUCCEEDED", "ACTIVE")])
def test_an_update_another_device_needs_goes_on(db, other_status, before):
    device, other = plain_connector(db, "leaving"), plain_connector(db, "other")
    other.zone_id = device.zone_id
    row, _ = campaign(db, plain_release(db), device.zone_id, status=before, deployments=[
        (device, "PENDING", False, None), (other, other_status, other_status != "PENDING", None)])
    db.commit()
    take_out(db, device, "remove-one-of-two-1")
    assert db.get(FirmwareCampaign, row.id).status == before
    take_out(db, other, "remove-second-of-two-1")
    # One that worked somewhere can be the proof for a test release: it stays, also with nobody left.
    assert db.get(FirmwareCampaign, row.id).status == (before if other_status == "SUCCEEDED" else "CANCELLED")
