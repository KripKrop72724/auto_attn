"""A second Resume must not take a job that already continues back to the waiting line."""
from __future__ import annotations

import pytest
from cryptography.fernet import Fernet
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

import zk_add.hikvision_reconciliation  # noqa: F401  (registers its tables for create_all)
from zk_add.db import Base
from zk_add.reconciliation import control_reconciliation_job, create_reconciliation_job
from zk_add.service import onboard_connector
from zk_add.settings import settings


@pytest.fixture
def paused(monkeypatch):
    monkeypatch.setattr(settings, "pii_fernet_key", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "pii_lookup_key", "test-lookup-key-with-enough-entropy")
    monkeypatch.setattr(settings, "fleet_root_secret", "test-fleet-root-secret-with-enough-entropy")
    monkeypatch.setattr(settings, "reconciliation_enabled", True)
    monkeypatch.setattr(settings, "identity_snapshot_gate_enabled", False)
    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False},
                           poolclass=StaticPool)
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        connector, _token, _created = onboard_connector(
            session, hardware_id="aa:bb:cc:dd:ee:01", zone_id="ZONE-ONE", zone_name="ZONE-ONE", device_id="1",
            firmware_version="2.3.0", expected_serial="SERIAL-ONE", actor="test", ip_address="127.0.0.1",
        )
        connector.connected = True
        connector.lifecycle_state = "ONLINE"
        zkt = connector.zkt_device
        zkt.serial = zkt.confirmed_serial = "SERIAL-ONE"
        zkt.online = True
        zkt.connection_state = "ONLINE"
        zkt.certification_state = "CERTIFIED"
        zkt.snapshot_complete = True
        zkt.identity_snapshot_stable = True
        zkt.capability_profile = {"history_stream_v1": True, "history_range_resume_verified": True}
        session.flush()
        job = create_reconciliation_job(session, connector=connector, actor="test", idempotency_key="create-0001")
        control_reconciliation_job(session, job=job, action="pause", actor="first", idempotency_key="pause-0001")
        assert job.status == "PAUSED"
        yield session, job
    engine.dispose()


def _resume(session, job, key):
    return control_reconciliation_job(session, job=job, action="resume", actor="ops", idempotency_key=key)


@pytest.mark.parametrize(("status", "phase"), [("RUNNING", "SCANNING"), ("RUNNING", "DRAINING_ORDS")])
def test_second_resume_leaves_a_running_job_alone(paused, status, phase):
    session, job = paused
    _resume(session, job, "resume-0001")
    job.status, job.phase, job.wait_reason = status, phase, None
    session.flush()
    with pytest.raises(ValueError, match="already running or waiting for its turn"):
        _resume(session, job, "resume-0002")
    assert (job.status, job.phase, job.wait_reason) == (status, phase, None)


def test_second_resume_leaves_a_waiting_job_alone_and_the_same_press_still_answers(paused):
    session, job = paused
    first = _resume(session, job, "resume-0001")
    before = (job.status, job.phase, job.wait_reason)
    assert _resume(session, job, "resume-0001").id == first.id
    if job.status == "QUEUED":
        with pytest.raises(ValueError, match="already running or waiting for its turn"):
            _resume(session, job, "resume-0002")
    assert (job.status, job.phase, job.wait_reason) == before
    assert before[0] == "QUEUED"
