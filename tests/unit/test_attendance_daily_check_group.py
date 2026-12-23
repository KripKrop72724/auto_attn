"""A confirmed punch keeps "Sent to Oracle" while the daily check asks Oracle again."""

from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from test_add_backend import _make_recovery_event, connector_fixture, db as db
from zk_add import attendance_groups
from zk_add.ords_states import ORDS_MEMBERSHIP_REVERIFY_STATUSES, ORDS_RECONCILIATION_PENDING_STATUSES
from zk_add.security import ADMIN_COOKIE, create_admin_session
from zk_add.web import app, get_db


def test_the_daily_check_counts_as_sent_and_the_delivery_sets_stay_as_they_are():
    assert ORDS_MEMBERSHIP_REVERIFY_STATUSES == {"MEMBERSHIP_REVERIFYING", "MEMBERSHIP_REVERIFY_RETRY"}
    for status in ORDS_MEMBERSHIP_REVERIFY_STATUSES:
        assert attendance_groups.delivery_group(status) == "sent"
        # Reconciliation still waits for the answer: only the label changed.
        assert status in ORDS_RECONCILIATION_PENDING_STATUSES
    totals = attendance_groups.totals_from_status_counts({"ACKED": 2, "MEMBERSHIP_REVERIFYING": 3, "PENDING": 1})
    assert (totals["sent"], totals["waiting"]) == (5, 1)


def test_the_list_and_its_status_filter_keep_such_a_punch_under_sent(db):
    connector = connector_fixture(db)
    checked = _make_recovery_event(db, connector, event_number=9401, ords_status="MEMBERSHIP_REVERIFYING")
    checked.oracle_confirmed_at = datetime.now(timezone.utc) - timedelta(hours=25)
    pending = _make_recovery_event(db, connector, event_number=9402, ords_status="PENDING")
    raw_session, _admin = create_admin_session(
        db, username="synthetic-admin", ip_address="127.0.0.1", user_agent="pytest",
    )
    db.commit()
    app.dependency_overrides[get_db] = lambda: db
    client = TestClient(app)
    client.cookies.set(ADMIN_COOKIE, raw_session)

    def groups(**params):
        response = client.get("/api/v1/attendance", params=params)
        assert response.status_code == 200, response.text
        return {row["id"]: row["delivery_group"] for row in response.json()["rows"]}

    assert groups() == {checked.id: "sent", pending.id: "waiting"}
    assert groups(delivery_group="sent") == {checked.id: "sent"}
    assert groups(delivery_group="waiting") == {pending.id: "waiting"}
