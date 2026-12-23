"""The Fleet box turns red by the age of a live punch that waits, never by held or old ones."""
from datetime import timedelta

import pytest
from sqlalchemy import select

from test_add_backend import connector_fixture, db as db, event, snapshot_user  # noqa: F401
from zk_add.models import AttendanceEvent, OrdsOutbox
from zk_add.service import ingest_attendance
from zk_add.time_utils import ensure_utc, utc_now
from zk_add.worker import ords_delivery_metrics


def _waiting(db):  # noqa: F811
    connector = connector_fixture(db)
    snapshot_user(db, connector)
    ingest_attendance(db, connector=connector, events=[event(event_uid="1" * 64)])
    db.flush()
    outbox = db.scalar(select(OrdsOutbox))
    punch = db.get(AttendanceEvent, outbox.attendance_event_id)
    long_ago = utc_now() - timedelta(hours=3)
    outbox.created_at = long_ago
    punch.identity_resolved_at = None
    outbox.status, outbox.delivery_type = "PENDING", "LIVE"
    db.flush()
    return outbox, punch, long_ago


def test_the_oldest_waiting_live_punch_is_named(db):  # noqa: F811
    outbox, punch, long_ago = _waiting(db)
    for status in ("PENDING", "FAILED_RETRYABLE", "IN_FLIGHT"):
        outbox.status = status
        db.flush()
        assert ensure_utc(ords_delivery_metrics(db)["oldest_live_waiting_at"]) == long_ago
    # A punch that was held first waits only since ADD knows whose it is.
    known = utc_now() - timedelta(minutes=2)
    punch.identity_resolved_at = known
    db.flush()
    assert ensure_utc(ords_delivery_metrics(db)["oldest_live_waiting_at"]) == known


@pytest.mark.parametrize("status, delivery_type", [
    ("PENDING", "FULL_HISTORY"),
    ("BLOCKED_IDENTITY", "LIVE"),
    ("MEMBERSHIP_REVERIFYING", "LIVE"),
    ("ACKED", "LIVE"),
])
def test_held_old_and_sent_punches_do_not_count(db, status, delivery_type):  # noqa: F811
    outbox, _punch, _long_ago = _waiting(db)
    outbox.status, outbox.delivery_type = status, delivery_type
    db.flush()
    assert ords_delivery_metrics(db)["oldest_live_waiting_at"] is None
