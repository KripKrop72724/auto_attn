"""A name as it stands on the card finds the card, and an offline Hikvision device is said to wait."""
from __future__ import annotations

import pytest

from test_firmware_one_click import (  # noqa: F401 - db and postgres_engine are fixtures
    admin_client, campaign, db as db, plain_connector, plain_release, postgres_engine as postgres_engine,
)
from test_firmware_update_states import hikvision
from test_reconciliation_read_filters import _job
from zk_add.firmware_campaigns import create_for_zones
from zk_add.models import ZKTDevice


@pytest.fixture
def cards(db):
    zkt, hik = plain_release(db, "2.8.2"), plain_release(db, "3.1.7")
    hik.release_id = "synthetic-hikvision-3.1.7"
    rows = {}
    for name, rel in (("LF-ZONE-BLD9-03", zkt), ("LF-ZONE-BLD9-002", zkt), ("ZONE-SWAT-01", hik)):
        device = plain_connector(db, name.lower())
        device.zone_id = device.display_name = device.zone_name = name
        rows[campaign(db, rel, name, deployments=[(device, "PENDING", False, None)])[0].campaign_id] = name
    db.commit()
    client, _headers = admin_client(db)

    def found(kind, text):
        answer = client.get(f"/api/v1/firmware/{kind}", params={"q": text})
        assert answer.status_code == 200, answer.text
        return sorted(row["version"] if kind == "releases" else rows[row["campaign_id"]] for row in answer.json()["rows"])
    return found


@pytest.mark.parametrize("text, releases, zones", [
    ("ZKT Zone Lite 2.8.2", ["2.8.2"], ["LF-ZONE-BLD9-002", "LF-ZONE-BLD9-03"]),
    ("Zone Lite 2.8.2", ["2.8.2"], ["LF-ZONE-BLD9-002", "LF-ZONE-BLD9-03"]),
    ("hik zone lite 3.1.7", ["3.1.7"], ["ZONE-SWAT-01"]),
    ("HIK Zone Lite 2.8.2", [], []),
    ("2.8.2", ["2.8.2"], ["LF-ZONE-BLD9-002", "LF-ZONE-BLD9-03"]),
    ("bld9 03", [], ["LF-ZONE-BLD9-03"]),
    ("bld9  03", [], ["LF-ZONE-BLD9-03"]),
    ("BLD9-03", [], ["LF-ZONE-BLD9-03"]),
    # The words must follow each other in one field, so no other machine slips in.
    ("bld9 01", [], []),
])
def test_the_name_on_the_card_finds_it(cards, text, releases, zones):
    assert cards("releases", text) == releases
    assert cards("campaigns", text) == zones


def test_reconciliation_search_takes_a_space_for_the_dash(db):
    jobs = {}
    for name in ("LF-ZONE-BLD9-03", "LF-ZONE-BLD9-002"):
        device = plain_connector(db, name.lower())
        device.zone_id = device.display_name = name
        device.zkt_device = ZKTDevice(serial=f"SERIAL-{name}", expected_serial=f"SERIAL-{name}")
        db.flush()
        jobs[_job(db, device, status="COMPLETED", serial=f"SERIAL-{name}", key=name).job_id] = name
    db.commit()
    client, _headers = admin_client(db)

    def found(text):
        return [jobs[row["job_id"]] for row in client.get("/api/v1/reconciliations", params={"q": text}).json()["rows"]]
    assert found("bld9 03") == ["LF-ZONE-BLD9-03"]
    assert found("BLD9-03") == ["LF-ZONE-BLD9-03"]
    assert found("bld9 01") == []


@pytest.mark.parametrize("connected, hold", [(False, "NATIONWIDE_TARGET_OFFLINE"), (True, None)])
def test_an_offline_hikvision_device_is_said_to_wait(db, monkeypatch, connected, hold):
    rel, device = hikvision(db, monkeypatch)
    device("hik", "zone-lite-3.1.4", "ZONE-HIK").connected = connected
    db.flush()
    [row] = create_for_zones(db, release_public_id=rel.release_id, zone_ids=["ZONE-HIK"], actor="operator",
                             idempotency_key="hik-wait-0001")["results"]
    assert (row["outcome"], row["fleet_hold"]) == ("CREATED", hold)
