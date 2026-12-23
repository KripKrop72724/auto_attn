"""The Remove window warns about records that are still on the board."""
from __future__ import annotations

from datetime import timedelta

import pytest

from test_add_backend import db as db  # noqa: F401
from test_device_health import admin_client
from test_device_removal import OLD_MAC, board
from zk_add.time_utils import utc_now


def _warnings(db, connector) -> dict[str, str]:
    client, _headers = admin_client(db)
    rows = client.get(f"/api/v1/devices/{connector.connector_id}/removal-preview").json()["warnings"]
    return {row["code"]: row["message"] for row in rows}


@pytest.mark.parametrize("queues, warned", [
    ([{"name": "segmented_live", "count_known": True, "records": 3}], True),
    ([{"name": "live", "count_known": False, "records": 0}, {"name": "hikvision_source", "records": 1}], True),
    ([{"name": "segmented_receipts", "count_known": True, "records": 9}], False),
    ([{"name": "live", "count_known": False, "records": None}], False),
    (None, False),
])
def test_records_still_on_the_board_are_named(db, queues, warned):
    connector, _token = board(db, OLD_MAC)
    connector.firmware_diagnostics = None if queues is None else {"queues": queues}
    db.commit()
    warnings = _warnings(db, connector)
    assert ("UNSENT_ON_BOARD" in warnings) is warned
    assert not warned or "Punches can be among them." in warnings["UNSENT_ON_BOARD"]


@pytest.mark.parametrize("seconds, words", [
    (5, "talked to ADD less than a minute ago"),
    (70, "talked to ADD 1 minute ago"),
    (190, "talked to ADD 3 minutes ago"),
])
def test_last_contact_is_said_in_words_people_use(db, seconds, words):
    connector, _token = board(db, OLD_MAC)
    connector.last_seen_at = utc_now() - timedelta(seconds=seconds)
    db.commit()
    assert words in _warnings(db, connector)["SEEN_RECENTLY"]
