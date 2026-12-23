"""Alerts acknowledged before acknowledgement became a note close with fresh evidence too."""

from datetime import timedelta

import pytest

from test_add_backend import connector_fixture, db as db
from test_device_health import open_alert
from zk_add.service import resolve_alert
from zk_add.time_utils import ensure_utc, utc_now


def test_an_old_acknowledged_alert_closes_and_keeps_its_last_seen_time(db):
    connector = connector_fixture(db)
    old = utc_now() - timedelta(days=60)
    row = open_alert(db, connector, "ESP_OFFLINE", state="ACKNOWLEDGED", seen=old, acknowledged_at=old,
                     details={"acknowledged_by": "operator"})
    assert resolve_alert(db, connector, code="ESP_OFFLINE") == 1
    db.commit()
    db.refresh(row)
    assert row.state == "RESOLVED" and row.resolved_at is not None
    assert ensure_utc(row.last_seen_at) == old
    assert row.details["acknowledged_by"] == "operator"
    assert row.details["resolution"]["kind"] == "CONDITION_CLEARED"


def test_an_old_and_an_open_row_of_one_code_both_close(db):
    connector = connector_fixture(db)
    legacy = open_alert(db, connector, "ESP_OFFLINE", state="ACKNOWLEDGED", acknowledged_at=utc_now())
    current = open_alert(db, connector, "ESP_OFFLINE")
    other = open_alert(db, connector, "ZKT_CLOCK_DRIFT", state="ACKNOWLEDGED", acknowledged_at=utc_now())
    assert resolve_alert(db, connector, code="ESP_OFFLINE") == 2
    db.commit()
    assert (legacy.state, current.state, other.state) == ("RESOLVED", "RESOLVED", "ACKNOWLEDGED")
    # An open row closes as before, without a note of its own.
    assert "resolution" not in (current.details or {})


@pytest.mark.parametrize("code", ["ESP_DURABILITY_FAULT", "ESP_PRESERVATION_UNVERIFIED"])
def test_an_old_storage_fault_waits_for_a_person(db, code):
    connector = connector_fixture(db)
    legacy = open_alert(db, connector, code, state="ACKNOWLEDGED", acknowledged_at=utc_now())
    current = open_alert(db, connector, code)
    assert resolve_alert(db, connector, code=code, resolution={"kind": "VERIFIED"}) == 1
    db.commit()
    assert (legacy.state, current.state) == ("ACKNOWLEDGED", "RESOLVED")
