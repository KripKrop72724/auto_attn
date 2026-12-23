"""A Hikvision machine with an open job is not "Ready"; the job itself is never blocked by it."""
import pytest

from test_hikvision_recent_tail import (  # noqa: F401
    ANCHOR, db as db, drive, expire_follow_interval, tail_job, terminal_log,
)
from zk_add.reconciliation import (
    assignment_rows, create_reconciliation_job, preflight_reconciliation,
    reconciliation_scheduler_state, serialize_job,
)
from zk_add.settings import settings
from zk_add.time_utils import utc_now


def test_an_open_job_refuses_a_new_one_before_the_button_is_pressed(db, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "reconciliation_enabled", True)
    session, connector = db
    connector.connected = True
    job = tail_job(session, connector)
    before = preflight_reconciliation(session, connector, include_active_job=False)
    assert before["hard_blockers"] == [] and before["eligible"]  # the scheduler's own question

    shown = preflight_reconciliation(session, connector)
    assert not shown["eligible"] and not shown["ready_now"]
    assert [row["code"] for row in shown["hard_blockers"]] == ["RECONCILIATION_ACTIVE"]
    assert shown["hard_blockers"][0]["job_id"] == job.job_id
    with pytest.raises(ValueError, match="already has active reconciliation"):
        create_reconciliation_job(session, connector=connector, actor="test", idempotency_key="second-0001")

    job.status, job.error_code = "NEEDS_ATTENTION", "SOURCE_COVERAGE_REVIEW"
    session.flush()
    held = preflight_reconciliation(session, connector)["hard_blockers"]
    assert [row["code"] for row in held] == ["RECONCILIATION_HELD"]

    job.status = "CANCELLED"
    session.flush()
    assert preflight_reconciliation(session, connector)["hard_blockers"] == []


def test_a_caught_up_tail_says_when_it_waits(db):  # noqa: F811
    session, connector = db
    connector.connected = True
    job = tail_job(session, connector)
    drive(session, connector, job, terminal_log(ANCHOR + 5))
    assert serialize_job(session, job)["operator_state"] == "FOLLOWING_TERMINAL_TAIL"
    job.phase = job.wait_reason = "WAITING_FOR_DEVICE"
    assert serialize_job(session, job)["operator_state"] == "WAITING_FOR_DEVICE"
    job.phase, job.wait_reason = "WAITING_FOR_CAPACITY", "WAITING_FOR_SCAN_SLOT"
    assert serialize_job(session, job)["operator_state"] == "WAITING_FOR_ITS_TURN"


def test_a_job_whose_page_is_on_its_way_is_at_work(db, monkeypatch):  # noqa: F811
    monkeypatch.setattr(settings, "reconciliation_enabled", True)
    session, connector = db
    connector.connected = connector.active = connector.zkt_device.online = True
    connector.zkt_device.last_seen_at = utc_now()
    job = tail_job(session, connector)

    def shown():
        return serialize_job(session, job)["operator_state"], reconciliation_scheduler_state(session)["waiting_scan_jobs"]

    # The scheduler comes round every second; the machine answers some seconds later.
    assert len(assignment_rows(session)) == 1
    assert assignment_rows(session) == []
    assert shown() == ("CAPTURING_SOURCE", 0)
    job.next_retry_at = None
    drive(session, connector, job, terminal_log(ANCHOR + 5))
    expire_follow_interval(session, job)
    assert len(assignment_rows(session)) == 1
    assert assignment_rows(session) == []
    assert shown() == ("FOLLOWING_TERMINAL_TAIL", 0)

    # A job that comes back from a wait still waits until the page is asked again.
    connector.connected = False
    assignment_rows(session)
    assert shown() == ("WAITING_FOR_DEVICE", 1)
    connector.connected = True
    assignment_rows(session)
    assert shown()[1] == 1 and shown()[0] == "WAITING_FOR_DEVICE"
