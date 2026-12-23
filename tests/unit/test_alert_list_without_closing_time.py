"""The Resolved tab counts every resolved alert, so its list must show every one."""

from datetime import timedelta

from test_add_backend import connector_fixture, db as db
from test_device_health import admin_client, open_alert
from zk_add.time_utils import utc_now


def test_a_resolved_alert_without_a_closing_time_stays_in_the_resolved_list(db):
    connector, now = connector_fixture(db), utc_now()
    open_alert(db, connector, "CLOSED_FIRST", state="RESOLVED", seen=now - timedelta(days=4),
               resolved_at=now - timedelta(days=3))
    open_alert(db, connector, "NO_TIME", state="RESOLVED", seen=now - timedelta(days=2))
    open_alert(db, connector, "CLOSED_LAST", state="RESOLVED", seen=now - timedelta(days=5),
               resolved_at=now - timedelta(hours=1))
    open_alert(db, connector, "STILL_OPEN", seen=now)
    client, _headers = admin_client(db)
    seen, params = [], {"queue": "RESOLVED", "order": "fixed_newest", "limit": 1}
    for _ in range(6):
        page = client.get("/api/v1/alerts", params=params).json()
        seen += [row["code"] for row in page["rows"]]
        if not page["next_cursor"]:
            break
        params["cursor"] = page["next_cursor"]
    assert seen == ["CLOSED_LAST", "NO_TIME", "CLOSED_FIRST"]
    assert len(seen) == page["queue_totals"]["resolved"]
    # Without a tab the order still leaves out alerts that are open.
    everywhere = client.get("/api/v1/alerts", params={"order": "fixed_newest"}).json()
    assert [row["code"] for row in everywhere["rows"]] == seen
