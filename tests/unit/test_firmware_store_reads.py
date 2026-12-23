"""A published firmware image is read once, not again for every list."""
from __future__ import annotations

import base64
import hashlib
import json
import os
from pathlib import Path

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from test_hil_scope import hil_session as hil_session  # noqa: F401
from test_zkt_hil_schedule import fleet as fleet  # noqa: F401
from zk_add import zkt_ota_admission
from zk_add.models import Base, Connector
from zk_add.ota import (
    FirmwareRelease, _permitted_hil_targets, _serialize_release, preview_campaign_scope, sync_release_store,
)
from zk_add.settings import settings
from zk_add.zkt_hil_schedule import schedule


@pytest.fixture
def store(tmp_path, monkeypatch):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    public = key.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo)
    monkeypatch.setattr(settings, "firmware_signing_public_key_pem_b64", base64.b64encode(public).decode())
    monkeypatch.setattr(settings, "firmware_ota_enabled", True)
    monkeypatch.setattr(settings, "firmware_store_path", str(tmp_path))
    images = {}
    for version in ("2.5.0", "2.5.1", "2.5.2"):
        folder = tmp_path / version
        folder.mkdir()
        image = images[version] = folder / "firmware.bin"
        image.write_bytes(f"application {version}".encode())
        manifest = {"release_id": f"synthetic-{version}", "version": version, "git_sha": "a" * 40,
                    "application_sha256": "c" * 64, "image_name": image.name,
                    "image_sha256": hashlib.sha256(image.read_bytes()).hexdigest(),
                    "image_size": image.stat().st_size, "partition_layout": "zone-lite-ota-v1",
                    "minimum_bootstrap_version": "2.2.0", "signing_key_id": "key", "schema_version": 2}
        canonical = json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()
        (folder / "manifest.json").write_bytes(canonical)
        signature = key.sign(canonical, padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32),
                             hashes.SHA256())
        (folder / "manifest.sig").write_text(base64.b64encode(signature).decode())
    read = []
    original = Path.read_bytes

    def counted(path):
        if path.suffix == ".bin":
            read.append(path.parent.name)
        return original(path)

    monkeypatch.setattr(Path, "read_bytes", counted)
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        yield session, images, read
    engine.dispose()


def test_a_second_list_does_not_read_the_images_again(store):
    session, _images, read = store
    sync_release_store(session)
    assert sorted(read) == ["2.5.0", "2.5.1", "2.5.2"]
    read.clear()
    sync_release_store(session)
    assert read == []
    assert len(session.scalars(select(FirmwareRelease)).all()) == 3


def test_a_changed_image_is_still_refused(store):
    session, images, _read = store
    sync_release_store(session)
    size, modified = images["2.5.1"].stat().st_size, images["2.5.1"].stat().st_mtime_ns
    images["2.5.1"].write_bytes(b"x" * size)
    os.utime(images["2.5.1"], ns=(modified + 1_000_000, modified + 1_000_000))
    for _ in range(2):  # A refused image is never remembered as good.
        with pytest.raises(RuntimeError, match="failed immutable artifact verification"):
            sync_release_store(session)


def test_starting_an_update_reads_only_its_own_image_again(store):
    session, images, read = store
    session.add(Connector(connector_id="connector-one", hardware_id="02:00:00:00:00:01", zone_id="ZONE-ONE",
                          zone_name="One", device_id="1", display_name="One", firmware_version="zone-lite-2.4.12"))
    sync_release_store(session)
    session.flush()
    read.clear()
    preview_campaign_scope(session, release_public_id="synthetic-2.5.2", zone_id="ZONE-ONE")
    assert read == ["2.5.2"]
    # Damage that kept size and time is found at the start of an update, not in a list.
    status = images["2.5.2"].stat()
    images["2.5.2"].write_bytes(b"x" * status.st_size)
    os.utime(images["2.5.2"], ns=(status.st_atime_ns, status.st_mtime_ns))
    sync_release_store(session)
    with pytest.raises(RuntimeError, match="failed immutable artifact verification"):
        preview_campaign_scope(session, release_public_id="synthetic-2.5.2", zone_id="ZONE-ONE")


def test_one_release_scans_the_fleet_reservations_once(fleet, monkeypatch):  # noqa: F811
    session, release, _devices = fleet
    expected = schedule(session, release), _permitted_hil_targets(session, release)
    scans = []
    original = zkt_ota_admission.reservation_snapshot
    monkeypatch.setattr(zkt_ota_admission, "reservation_snapshot",
                        lambda current: scans.append(1) or original(current))
    row = _serialize_release(release, session)
    assert len(scans) == 1
    # The answer is the one the separate calls give.
    assert row["hil_schedule"] == expected[0]
    assert row["hil_allowed_targets"] == [target.model_dump() for target in expected[1]]
