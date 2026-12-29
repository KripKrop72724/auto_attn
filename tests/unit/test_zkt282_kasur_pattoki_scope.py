"""KASUR-01 and PATTOKI-01 on the published zone-lite-2.8.2 (29 December 2026).

Their MB40-VL/ID terminals return the 49-byte records 2.8.1 refuses. Only the
exact published 2.8.2 bytes may name them, as targets four and five after the
three LHRCENTRAL ESPs; every shorter LHRCENTRAL list keeps its own rule
(test_zkt282_lhrcentral_scope.py). No firmware is built or signed for this:
deploy/add/firmware-2-8-2-kasur-pattoki-hil-scope.ps1 extends the marker."""
import base64
import hashlib
import json
from pathlib import Path
import re
import secrets

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from zk_add import ota, zkt282_lhrcentral
from zk_add.firmware_campaigns import create_for_zones
from zk_add.models import Base, Connector, ZKTDevice
from zk_add.settings import settings
from zk_add.storage_contract import platform_baselines
from zk_add.zkt270_scope import TARGETS
from zk_add.zkt282_lhrcentral import (
    EXTENDED_TARGETS, PINS, PUBLISHED_IDENTITY, admits, exposure, extended_targets,
)
from zk_add.zkt283_fsdmain import PINS as FSDMAIN_PINS
from zk_add.zkt_bridge_contract import signed_hil_targets
from zk_add.zkt_ota_admission import pending_offer_hold

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "deploy/add/firmware-2-8-2-kasur-pattoki-hil-scope.ps1"
NAMES = ("LHRCENTRAL-01", "LHRCENTRAL-02", "LHRCENTRAL-03", "KASUR-01", "PATTOKI-01")
SCOPE = [
    {"connector_id": connector_id, "mac": mac, "terminal_serial": serial}
    for connector_id, mac, serial in (
        ("f95b7aba-b7e6-4d88-ba86-a13f629e61ca", "ac:27:6e:a3:44:68", "COVP232060159"),
        ("ab6a9ef6-537d-4658-9e3f-8b61ff9bba42", "14:c1:9f:46:97:d0", "COVP232060174"),
        ("932e1a4f-0151-45eb-bbd0-202df6dddc51", "a4:cb:8f:d4:55:28", "COVP232060177"),
        ("d3508961-85fb-45cd-b7d8-fcd8e53f9d47", "84:c7:bb:7a:11:3c", "COVP232060181"),
        ("c179819a-f264-4dec-94f5-8cfb7dc07d46", "cc:68:c7:83:c0:88", "COVP232060183"),
    )
]
IDENTITY = (
    "zone-lite-2.8.2", "2.8.2", "6bd7ab71befd0ce7582b479b51a2ce26e64f75b7",
    "cefd609f97bb5bd9fc3f58646dad3879a444e86dc8279d8927021624ee26651f",
    "c5e0ea1011ee4afe4e7b59726a11f4f5f2468c63551bb3c18769223238566f41",
)
APPLICATION_2_8_1 = "21238fa36df844642545e8c2f6bcfec03be37470890b776a600c39c0cdd1f5f0"
OTHER = {"connector_id": "0c1e0009-0000-4000-8000-000000000009", "mac": "00:11:22:33:44:55",
         "terminal_serial": "COVP232060999"}
HOLD = "NATIONWIDE_EXACT_TARGET_REQUIRED"


def dumped(targets):
    return [target.model_dump() for target in targets]


# --- The same five everywhere -------------------------------------------------


def test_add_the_target_file_and_the_extension_script_pin_the_same_five():
    assert PUBLISHED_IDENTITY == IDENTITY
    assert extended_targets() == dumped(EXTENDED_TARGETS) == SCOPE
    assert json.loads((ROOT / "deploy/add/hil-targets-2.8.2-kasur-pattoki.json").read_text()) == SCOPE
    raw = SCRIPT.read_bytes()
    script = raw.decode("ascii")  # Windows PowerShell 5.1 reads it without a byte-order mark.
    pins = re.findall(r"@\{ connector_id = '([^']+)'; mac = '([^']+)'; terminal_serial = '([^']+)' \}", script)
    assert [dict(zip(("connector_id", "mac", "terminal_serial"), pin)) for pin in pins] == SCOPE
    for name, digest in zip(("GitSha", "ImageSha256", "ApplicationSha256"), IDENTITY[2:]):
        assert f"{name} = '{digest}'" in script and script.count(digest) == 1
    # The published three stay first; nothing is shared with the 17 or FSDMAIN.
    assert [(row["mac"], row["terminal_serial"]) for row in SCOPE[:3]] == [
        (pin.mac, pin.terminal_serial) for pin in PINS]
    assert len(PINS) == 3 and len(TARGETS) == len(signed_hil_targets()) == 17
    values = {value for row in SCOPE for value in row.values()}
    assert len(values) == 15
    assert not values & {value for row in signed_hil_targets() for value in row.values()}
    assert not values & {value for pin in FSDMAIN_PINS for value in pin}


def test_only_the_extension_workflow_knows_the_five():
    workflow = (ROOT / ".github/workflows/firmware-extend-2-6-0-hil.yml").read_text()
    options = re.search(r"options: \[(.+)\]", workflow).group(1)
    for scope, confirmation in (("2.8.2-kasur-pattoki-preview", "PREVIEW-2.8.2-KASUR-PATTOKI-HIL"),
                                ("2.8.2-kasur-pattoki", "EXTEND-2.8.2-KASUR-PATTOKI-HIL")):
        assert f"'{scope}'" in options
        assert f"            {scope}) test \"$CONFIRMATION\" = '{confirmation}' ;;\n" in workflow
    assert "$mode = if ($env:RELEASE_SCOPE -ceq '2.8.2-kasur-pattoki') { 'apply' } else { 'preview' }\n" in workflow
    # The runbook tells the operator that each run waits for this approval.
    assert "    environment: firmware-production\n" in workflow
    ci = (ROOT / ".github/workflows/add-ci.yml").read_text()
    assert ci.count("./tests/firmware/test_kasur_pattoki_hil_extension.ps1\n") == 2
    # A build, a signature or a publication never carries more than the three pins.
    for path in ("deploy/add/publish-firmware.ps1", "deploy/add/sign-firmware-release.ps1",
                 ".github/workflows/firmware-hil-candidate.yml"):
        assert "kasur" not in (ROOT / path).read_text().lower()
    assert json.loads((ROOT / "deploy/add/hil-pins-2.8.2-lhrcentral.json").read_text()) == [
        pin._asdict() for pin in PINS]


def test_the_runbook_follows_the_real_screen_and_the_firmware():
    runbook = " ".join((ROOT / "docs/zone-lite-2.8.2-release.md").read_text().split())
    kasur = runbook[runbook.index("4. **Campaign KASUR-01.**"):runbook.index("6. **Campaign PATTOKI-01**")]
    # One press starts the update: the window has no preview to check first.
    screen = (ROOT / "apps/add_frontend_classic/src/features/Firmware.tsx").read_text()
    assert "/campaigns/bulk'" in screen and "preflight" not in screen
    for label in ("Update firmware", "Select all eligible", "HIL only"):
        assert label in screen and label in kasur
    assert "there is no preview" in kasur
    # The ESP reports SUCCEEDED only once the reconcile is certified
    # (test_ota_completion_host.py), so the held reconcile comes before it.
    order = [kasur.index(words) for words in (
        "`RECONCILING`", "live punches", "`SOURCE_RANGE_LAYOUT_INVALID`", "`SUCCEEDED`")]
    assert order == sorted(order)
    # How long an unconfirmed image may take to return.
    limits = (ROOT / "firmware/zone_lite/main/boot_confirm.h").read_text()
    assert "BOOT_CONFIRM_ACTIVE_SECONDS 900U\n" in limits and "about 15 minutes" in runbook
    assert "BOOT_CONFIRM_MAX_SECONDS (4U * 60U * 60U)\n" in limits and "at most 4 hours" in runbook


# --- The release parser -------------------------------------------------------


def test_only_the_exact_published_bytes_expose_the_five():
    assert dumped(ota._parse_release_hil_targets(IDENTITY, SCOPE)) == SCOPE
    assert exposure(IDENTITY, SCOPE) == list(EXTENDED_TARGETS)
    # Each part of the identity on its own, and every other platform release.
    changed = [(*IDENTITY[:index], value, *IDENTITY[index + 1:]) for index, value in enumerate(
        ("zone-lite-2.8.2-lhr", "2.8.1", "0" * 40, "0" * 64, "0" * 64))]
    changed += [(*IDENTITY[:4], None), IDENTITY[:2]]
    changed += [(f"zone-lite-{version}", version, *IDENTITY[2:])
                for version in ("2.6.9", "2.7.4", "2.7.8", "2.8.0", "2.8.1", "2.8.3")]
    for identity in changed:
        with pytest.raises(ValueError):
            ota._parse_release_hil_targets(identity, SCOPE)


def test_no_other_list_is_the_five():
    kasur, pattoki = SCOPE[3:]
    refused = {
        "four": SCOPE[:4], "pattoki without kasur": [*SCOPE[:3], pattoki], "six": [*SCOPE, OTHER],
        "swapped": [*SCOPE[:3], pattoki, kasur], "new ones first": [kasur, pattoki, *SCOPE[:3]],
        "lhrcentral order": [SCOPE[1], SCOPE[0], *SCOPE[2:]], "new ones only": [kasur, pattoki],
        "kasur only": [kasur], "after two": [*SCOPE[:2], kasur, pattoki],
        "repeated": [*SCOPE[:4], kasur], "repeated pattoki": [*SCOPE, pattoki],
        "after the 17": [*signed_hil_targets(), kasur, pattoki], "text": json.dumps(SCOPE),
        "lhrcentral connector": [{**SCOPE[0], "connector_id": OTHER["connector_id"]}, *SCOPE[1:]],
        "extra field": [*SCOPE[:4], {**pattoki, "zone_id": "LF-ZONE-PATTOKI-01"}],
        "missing field": [*SCOPE[:4], {key: pattoki[key] for key in ("mac", "terminal_serial")}],
        "upper-case mac": [*SCOPE[:4], {**pattoki, "mac": pattoki["mac"].upper()}],
    }
    for index in (3, 4):
        for field, value in OTHER.items():
            refused[f"{NAMES[index]} {field}"] = [
                {**row, field: value} if position == index else row for position, row in enumerate(SCOPE)]
    for name, scope in refused.items():
        with pytest.raises(ValueError):
            pytest.fail(f"accepted: {name}: {ota._parse_release_hil_targets(IDENTITY, scope)}")


def test_the_original_prefixes_still_parse_for_any_2_8_2_bytes():
    for identity in (IDENTITY, (*IDENTITY[:2], "a" * 40, "b" * 64, "e" * 64)):
        for count in (1, 2, 3):
            assert dumped(ota._parse_release_hil_targets(identity, SCOPE[:count])) == SCOPE[:count]
        assert (dumped(ota._parse_release_hil_targets(identity, signed_hil_targets()))
                == signed_hil_targets())


# --- Offers and campaigns -----------------------------------------------------


@pytest.fixture
def fleet(monkeypatch, tmp_path):
    """The extended 2.8.2 beside the AVAILABLE 2.8.1, as in production: LHRCENTRAL-01 and
    -02 on 2.8.2, LHRCENTRAL-03 offline on 2.7.8, KASUR-01 and PATTOKI-01 on 2.8.1 in ota_0,
    and the powered-off backup ESP of the Pattoki terminal beside PATTOKI-01."""
    monkeypatch.setattr(settings, "fleet_root_secret", secrets.token_hex(32))
    monkeypatch.setattr(settings, "firmware_hil_enabled", True)
    monkeypatch.setattr(settings, "firmware_store_path", str(tmp_path))
    monkeypatch.setattr(ota, "sync_release_store", lambda _session: None)
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)

    def release(version, state, git_sha, image_sha256, application, **manifest):
        row = ota.FirmwareRelease(
            release_id=f"zone-lite-{version}", version=version, git_sha=git_sha, image_sha256=image_sha256,
            image_size=1024, signing_key_id="production-key", partition_layout=ota.OTA_LAYOUT,
            minimum_bootstrap_version="2.4.12", storage_name=f"{version}.bin",
            manifest_signature="test-signature", state=state,
            manifest={"application_sha256": application, "firmware_family": "zkt", "version": version,
                      "minimum_bootstrap_version": "2.4.12", **manifest})
        (tmp_path / row.storage_name).write_bytes(b"test artifact")
        session.add(row)
        return row

    def device(row, name, version, application, **fields):
        fields = {"connected": True, "zone_id": f"LF-ZONE-{name}", **fields}
        connector = Connector(
            connector_id=row["connector_id"], hardware_id=row["mac"], zone_name=f"LF-ZONE-{name}", device_id="1",
            display_name=name, firmware_family="zkt", firmware_version=f"zone-lite-{version}", active=True,
            is_spare=False, ota_capable=True, ota_secure_boot=True, ota_rollback_enabled=True,
            ota_partition_layout=ota.OTA_LAYOUT, ota_running_partition="ota_0", ota_image_sha256=application, **fields)
        serial = row["terminal_serial"]
        connector.zkt_device = ZKTDevice(
            serial=serial, expected_serial=serial, confirmed_serial=serial, terminal_binding_state="CONFIRMED",
            serial_confirmed_by="test-admin", model="MB40-VL/ID", platform="ZAM180_TFT")
        session.add(connector)
        return connector

    with Session(engine) as session:
        release("2.8.1", "AVAILABLE", "d" * 40, "d" * 64, APPLICATION_2_8_1)
        # A registered journal release activates the fleet offer guard, as in production.
        release("2.7.0", "REVOKED", "f" * 40, "f" * 64, "f" * 64)
        baselines, images = platform_baselines("2.8.2")
        candidate = release(
            "2.8.2", "HIL_ONLY", *IDENTITY[2:], _publication_mode="HIL_ONLY", _hil_target_mac=None,
            _hil_targets=[dict(row) for row in SCOPE],
            queue_storage={"schema_version": 2, "read_format": 2, "reader_mask": 63, "write_format": 1,
                           "allowed_bootstrap_versions": list(baselines), "allowed_bootstrap_images": dict(images)})
        devices = {
            "LHRCENTRAL-01": device(SCOPE[0], "LHRCENTRAL-01", "2.8.2", IDENTITY[4]),
            "LHRCENTRAL-02": device(SCOPE[1], "LHRCENTRAL-02", "2.8.2", IDENTITY[4]),
            "LHRCENTRAL-03": device(SCOPE[2], "LHRCENTRAL-03", "2.7.8", "0" * 64, connected=False),
            "KASUR-01": device(SCOPE[3], "KASUR-01", "2.8.1", APPLICATION_2_8_1),
            "PATTOKI-01": device(SCOPE[4], "PATTOKI-01", "2.8.1", APPLICATION_2_8_1, redundancy_role="PRIMARY"),
        }
        session.flush()
        devices["PATTOKI-01-DUP"] = device(
            {**OTHER, "terminal_serial": SCOPE[4]["terminal_serial"]}, "PATTOKI-01-DUP", "2.8.1", APPLICATION_2_8_1,
            connected=False, zone_id="LF-ZONE-PATTOKI-01", redundancy_role="BACKUP",
            primary_connector_id=devices["PATTOKI-01"].id)
        session.flush()
        yield session, candidate, devices
    engine.dispose()


def start(session, release, zone):
    scope = ota.preview_campaign_scope(session, release_public_id=release.release_id, zone_id=zone)
    ota.create_campaign(session, release_public_id=release.release_id, zone_id=zone,
                        reason="2.8.2 for 49-byte records", typed_confirmation=release.version, actor="test-admin",
                        scope_token=scope["scope_token"], idempotency_key=f"kasur-pattoki-{zone}")
    return scope


@pytest.mark.parametrize("name", ["KASUR-01", "PATTOKI-01"])
def test_kasur_and_pattoki_take_2_8_2_straight_from_2_8_1(fleet, name):
    session, release, devices = fleet
    device = devices[name]
    # LHRCENTRAL-03 is offline and never took 2.8.2; the targets are independent.
    assert not devices["LHRCENTRAL-03"].connected
    assert dumped(ota._permitted_hil_targets(session, release)) == SCOPE
    assert admits(device, release) and pending_offer_hold(session, device, release) is None
    scope = start(session, release, f"LF-ZONE-{name}")
    assert [row["connector_id"] for row in scope["eligible"]] == [device.connector_id]
    # The backup ESP of the Pattoki terminal is in the same zone and stays out.
    assert [(row["display_name"], row["reason"]) for row in scope["excluded"]] == (
        [("PATTOKI-01-DUP", "HIL_EXACT_IDENTITY_MISMATCH")] if name == "PATTOKI-01" else [])
    assignment = ota.assignment_for_connector(session, connector=device, public_base="https://test.invalid")
    assert (assignment["version"], assignment["image_sha256"], assignment["artifact_sha256"]) == (
        "2.8.2", IDENTITY[4], IDENTITY[3])
    session.flush()
    served, _image = ota.resolve_download(session, assignment["download_url"].rsplit("/", 1)[1])
    assert served is release


def test_one_press_queues_exactly_the_ticked_zone_and_add_enforces_no_order(fleet):
    session, release, devices = fleet

    def press(key, *names):
        rows = create_for_zones(session, release_public_id=release.release_id, actor="test-admin",
                                zone_ids=[f"LF-ZONE-{name}" for name in names], idempotency_key=key)["results"]
        return [(row["outcome"], row["eligible"], row["fleet_hold"]) for row in rows]

    def queued():
        return list(session.scalars(select(ota.FirmwareDeployment.connector_id).order_by(ota.FirmwareDeployment.id)))

    assert press("kasur-only", "KASUR-01") == [("CREATED", 1, None)]
    assert queued() == [devices["KASUR-01"].id]
    # Kasur has not even started, and Pattoki is accepted: the order is the operator's.
    assert press("both-zones", "KASUR-01", "PATTOKI-01") == [("BUSY", 0, None), ("CREATED", 1, None)]
    assert queued() == [devices["KASUR-01"].id, devices["PATTOKI-01"].id]


@pytest.mark.parametrize("name", ["KASUR-01", "PATTOKI-01"])
def test_a_restored_list_stops_a_download_but_not_an_update_that_waits_for_its_reconcile(fleet, name):
    session, release, devices = fleet
    device = devices[name]
    start(session, release, f"LF-ZONE-{name}")
    assignment = ota.assignment_for_connector(session, connector=device, public_base="https://test.invalid")
    session.flush()
    deployment = session.scalar(select(ota.FirmwareDeployment))

    def report(state, written=release.image_size, **running):
        ota.record_progress(session, connector=device, deployment_public_id=deployment.deployment_id, state=state,
                            bytes_written=written, **running)
        session.flush()

    def restore(count):
        release.manifest = {**release.manifest, "_hil_targets": [dict(row) for row in SCOPE[:count]]}
        session.flush()

    report("DOWNLOADING", 512)
    restore(3)
    assert ota.assignment_for_connector(session, connector=device, public_base="https://test.invalid") is None
    with pytest.raises(ValueError, match="exact target mismatch"):
        ota.resolve_download(session, assignment["download_url"].rsplit("/", 1)[1])
    restore(5)
    report("VERIFYING")
    report("READY_TO_BOOT")
    running = {"running_version": "zone-lite-2.8.2", "running_partition": "ota_1", "image_sha256": IDENTITY[4]}
    report("BOOTED_PENDING", **running)
    report("RECONCILING", **running)
    restore(3)
    # The zone stays busy until the reconcile is complete; then the ESP itself ends the update.
    again = create_for_zones(session, release_public_id=release.release_id, zone_ids=[f"LF-ZONE-{name}"],
                             actor="test-admin", idempotency_key="while-reconciling")["results"]
    assert [row["outcome"] for row in again] == ["BUSY"]
    report("SUCCEEDED", **running)
    assert deployment.status == "SUCCEEDED"


@pytest.mark.parametrize("name", ["KASUR-01", "PATTOKI-01"])
@pytest.mark.parametrize("change", ["inactive", "removed", "spare", "unconfirmed", "awaiting-ack", "connector", "mac",
                                    "serial", "confirmed-serial", "expected-serial"])
def test_each_new_target_needs_its_exact_confirmed_identity(fleet, name, change):
    session, release, devices = fleet
    device = devices[name]
    if change == "inactive":
        device.active = False
    elif change == "removed":
        device.removed_at = ota.utc_now()
    elif change == "spare":
        device.is_spare = True
    elif change in {"unconfirmed", "awaiting-ack"}:
        device.zkt_device.terminal_binding_state = (
            "SERIAL_CONFIRMATION_REQUIRED" if change == "unconfirmed" else "PENDING_DEVICE_ACK")
    elif change == "connector":
        device.connector_id = "0c1e0008-0000-4000-8000-000000000008"
    elif change == "mac":
        device.hardware_id = "00:11:22:33:44:66"
    else:
        field = {"serial": "serial", "confirmed-serial": "confirmed_serial", "expected-serial": "expected_serial"}[change]
        setattr(device.zkt_device, field, "COVP232060999")
    session.flush()
    assert not admits(device, release)
    assert pending_offer_hold(session, device, release) == HOLD
    with pytest.raises(ValueError, match="exactly one eligible connector"):
        ota.preview_campaign_scope(session, release_public_id=release.release_id, zone_id=device.zone_id)


@pytest.mark.parametrize("name", ["KASUR-01", "PATTOKI-01"])
def test_an_offline_target_waits_and_is_not_refused(fleet, name):
    session, release, devices = fleet
    devices[name].connected = False
    assert admits(devices[name], release)
    assert pending_offer_hold(session, devices[name], release) == "NATIONWIDE_TARGET_OFFLINE"


def test_no_other_esp_enters_with_them(fleet):
    session, release, devices = fleet
    backup = devices["PATTOKI-01-DUP"]
    # Even powered on, in its own zone and no longer a backup: another connector and MAC.
    backup.connected, backup.redundancy_role, backup.zone_id = True, "STANDALONE", "LF-ZONE-PATTOKI-01-DUP"
    nationwide = TARGETS[1].identity
    outsider = devices["LHRCENTRAL-03"]
    for connector_id, mac, serial in ((OTHER["connector_id"][:-1] + "7", "00:11:22:33:44:77", "COVP232060777"),
                                      (nationwide.connector_id, nationwide.mac, nationwide.terminal_serial)):
        outsider.connected, outsider.connector_id, outsider.hardware_id = True, connector_id, mac
        outsider.zkt_device.serial = outsider.zkt_device.expected_serial = serial
        outsider.zkt_device.confirmed_serial = serial
        session.flush()
        for device in (outsider, backup):
            assert not admits(device, release)
            with pytest.raises(ValueError, match="exactly one eligible connector"):
                ota.preview_campaign_scope(session, release_public_id=release.release_id, zone_id=device.zone_id)
        assert pending_offer_hold(session, backup, release) == HOLD
        # One of the 17 passes the fleet guard as before, but it is not a target of this marker.
        assert pending_offer_hold(session, outsider, release) == (
            None if connector_id == nationwide.connector_id else HOLD)


@pytest.mark.parametrize("name", ["KASUR-01", "PATTOKI-01"])
def test_no_other_release_state_or_bytes_admit_them(fleet, name):
    session, release, devices = fleet
    device = devices[name]
    original = {field: getattr(release, field) for field in ("release_id", "version", "git_sha", "image_sha256",
                                                             "manifest", "state")}
    assert not admits(device, None)
    session.autoflush = False  # The catalog already holds the real 2.8.1.
    for changes in ({"release_id": "zone-lite-2.8.1", "version": "2.8.1"},
                    {"release_id": "zone-lite-2.8.3", "version": "2.8.3"},
                    {"release_id": "zone-lite-2.8.2-lhr"}, {"version": "2.8.1"},
                    {"git_sha": "0" * 40}, {"image_sha256": "0" * 64},
                    {"manifest": {**original["manifest"], "application_sha256": "0" * 64}},
                    {"manifest": {**original["manifest"], "_hil_targets": SCOPE[:3]}},
                    {"manifest": {**original["manifest"], "_hil_targets": SCOPE[:4]}},
                    {"state": "REVOKED"}):
        for field, value in {**original, **changes}.items():
            setattr(release, field, value)
        assert not admits(device, release), changes
        assert pending_offer_hold(session, device, release) == HOLD, changes
    # Promoted to AVAILABLE: no longer this scope, but any later ESP's ordinary production rule.
    for field, value in {**original, "state": "AVAILABLE"}.items():
        setattr(release, field, value)
    assert not admits(device, release)
    assert pending_offer_hold(session, device, release) is None
    # The original three keep their offers under the five-target marker.
    release.state = "HIL_ONLY"
    assert all(admits(devices[lhr], release) for lhr in NAMES[:3])


# --- The marker on disk -------------------------------------------------------


def test_the_catalog_follows_the_marker_to_five_and_back(tmp_path, monkeypatch):
    """What apply does to ADD, and why a rollback restores the marker first: one marker an
    ADD cannot parse fails the catalog read of every release."""
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
    monkeypatch.setattr(settings, "firmware_signing_public_key_pem_b64", base64.b64encode(public).decode())
    monkeypatch.setattr(settings, "firmware_hil_enabled", True)
    monkeypatch.setattr(settings, "firmware_store_path", str(tmp_path))
    folder = tmp_path / "2.8.2"
    folder.mkdir()
    image = b"synthetic 2.8.2 image"
    baselines, images = platform_baselines("2.8.2")
    manifest = {
        "release_id": "zone-lite-2.8.2", "version": "2.8.2", "firmware_family": "zkt", "git_sha": "a" * 40,
        "application_sha256": "c" * 64, "image_name": "zone-lite-2.8.2.bin", "image_size": len(image),
        "image_sha256": hashlib.sha256(image).hexdigest(), "partition_layout": ota.OTA_LAYOUT,
        "minimum_bootstrap_version": "2.4.12", "signing_key_id": "key", "schema_version": 2,
        "queue_storage": {"schema_version": 2, "read_format": 2, "reader_mask": 63, "write_format": 1,
                          "allowed_bootstrap_versions": list(baselines), "allowed_bootstrap_images": dict(images)}}
    canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
    signature = key.sign(canonical, padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32), hashes.SHA256())
    (folder / "zone-lite-2.8.2.bin").write_bytes(image)
    (folder / "manifest.json").write_bytes(canonical)
    (folder / "manifest.sig").write_text(base64.b64encode(signature).decode())

    def mark(targets):
        (folder / ".hil-only.json").write_text(json.dumps({
            "schema_version": 2, "targets": targets,
            **{field: manifest[field] for field in ("version", "git_sha", "image_sha256", "application_sha256")}}))

    engine = create_engine("sqlite+pysqlite:///:memory:")
    ota.FirmwareRelease.__table__.create(engine)
    with Session(engine) as session:
        def stored():
            ota.sync_release_store(session)
            row = session.scalar(select(ota.FirmwareRelease))
            return row.state, row.manifest["_hil_targets"]

        mark(SCOPE[:3])
        assert stored() == ("HIL_ONLY", SCOPE[:3])
        # These synthetic bytes are not the published ones, as for an ADD without this scope.
        mark(SCOPE)
        with pytest.raises(ValueError):
            stored()
        monkeypatch.setattr(zkt282_lhrcentral, "PUBLISHED_IDENTITY", (
            *IDENTITY[:2], manifest["git_sha"], manifest["image_sha256"], manifest["application_sha256"]))
        assert stored() == ("HIL_ONLY", SCOPE)
        mark(SCOPE[:4])
        with pytest.raises(ValueError):
            stored()
        # The exact backup marker brings the catalog back to the published three.
        mark(SCOPE[:3])
        assert stored() == ("HIL_ONLY", SCOPE[:3])
    engine.dispose()
