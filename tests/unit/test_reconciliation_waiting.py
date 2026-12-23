"""One rule for "waiting": the box, the filter and the words on the job card."""
import asyncio

import pytest

from test_add_backend import connector_fixture, db as db  # noqa: F401
from test_reconciliation_read_filters import _client, _job
from zk_add.models import ReconciliationJob
from zk_add.reconciliation import _operator_status, reconciliation_scheduler_state
from zk_add.time_utils import utc_now

DEVICE_WAIT = "WAITING_FOR_DEVICE"


def _state(*, connected=True, **fields):
    return _operator_status(ReconciliationJob(**{"phase": "PREFLIGHT", **fields}), connected=connected)


@pytest.mark.parametrize("wait_reason, words", [
    (None, "Waiting for its turn."),
    ("WAITING_FOR_SCAN_SLOT", "Waiting for a free slot"),
    ("COMMAND_ACTIVE", "Waiting for another command"),
    ("LEASE_ACTIVE", "Waiting until the enrollment access"),
    ("IDENTITY_SNAPSHOT_UNSTABLE", "Waiting for the complete user list"),
    ("WAITING_FOR_ZKT", "Waiting for the attendance machine"),
    ("SOMETHING_NEW", "Waiting for its turn."),
])
def test_a_job_that_waits_for_its_turn_says_why(wait_reason, words):
    for status, phase in (("QUEUED", "PREFLIGHT"), ("QUEUED", "WAITING_FOR_SAFE_WINDOW"),
                          ("RUNNING", "WAITING_FOR_CAPACITY"), ("RUNNING", "WAITING_FOR_SAFE_WINDOW")):
        state, message = _state(status=status, phase=phase, wait_reason=wait_reason)
        assert state == "WAITING_FOR_ITS_TURN"
        assert message.startswith(words) and message.endswith("ADD continues by itself.")


@pytest.mark.parametrize("connected", [True, False])
def test_a_job_that_needs_its_box_no_more_never_waits_for_it(connected):
    done = utc_now()
    assert _state(connected=connected, status="COMPLETED", phase="COMPLETED", capture_certified_at=done)[0] == "COMPLETED"
    state, message = _state(connected=connected, status="INVALIDATED", phase="WAITING_FOR_SAFE_WINDOW",
                            wait_reason="ADD_SOURCE_COVERAGE_INVALIDATED", capture_certified_at=done)
    assert state == "INVALIDATED" and "no longer valid" in message
    assert _state(connected=connected, status="RUNNING", phase="DRAINING_ORDS",
                  capture_certified_at=done)[0] == "VERIFYING_ORACLE"
    assert _state(connected=connected, status="NEEDS_ATTENTION", phase="FINAL_ASSURANCE",
                  wait_reason="X", error_code="X")[0] == "REVIEW_REQUIRED"


def test_a_job_that_must_still_read_waits_for_its_box():
    assert _state(connected=False, status="RUNNING", phase="SCANNING_TERMINAL")[0] == DEVICE_WAIT
    assert _state(status="QUEUED", phase=DEVICE_WAIT, wait_reason=DEVICE_WAIT)[0] == DEVICE_WAIT
    assert _state(status="RUNNING", phase="SCANNING_TERMINAL")[0] == "CAPTURING_SOURCE"


def test_the_box_the_filter_and_the_cards_agree(db):  # noqa: F811
    rows = {
        "queued": dict(status="QUEUED", phase="PREFLIGHT"),
        "slot": dict(status="RUNNING", phase="WAITING_FOR_CAPACITY", wait_reason="WAITING_FOR_SCAN_SLOT"),
        "retry": dict(status="RUNNING", phase="RECOVERING_AFTER_INTERRUPTION", wait_reason="TRANSIENT_STEP_RETRY"),
        "probe": dict(status="RUNNING", phase="VERIFYING_SOURCE_CHANGE", wait_reason="SOURCE_DIVERGENCE_PROBE_PENDING"),
        "history": dict(status="RUNNING", phase="WAITING_FOR_SAFE_WINDOW", wait_reason="HISTORY_BACKLOG_BACKPRESSURE"),
        "reading": dict(status="RUNNING", phase="SCANNING_TERMINAL"),
        "following": dict(status="RUNNING", phase="FOLLOWING_TERMINAL_TAIL"),
        "oracle": dict(status="RUNNING", phase="DRAINING_ORDS", capture_certified_at=utc_now()),
        "done": dict(status="COMPLETED", phase="COMPLETED"),
        "paused": dict(status="PAUSED", phase="WAITING_FOR_SAFE_WINDOW", wait_reason="Paused by a person"),
    }
    ids = {}
    for index, (name, fields) in enumerate(rows.items()):
        connector = connector_fixture(
            db, hardware_id=f"aa:bb:cc:dd:ee:5{index}", expected_serial=f"WAITING-{index}")
        connector.connected = True
        job = _job(db, connector, status=fields["status"], serial=f"WAITING-{index}", key=f"waiting-{index}")
        for field, value in fields.items():
            setattr(job, field, value)
        ids[job.job_id] = name
    db.commit()
    client = _client(db)

    def listed(group):
        body = client.get("/api/v1/reconciliations", params={"status_group": group}).json()
        assert body["filtered_total"] == len(body["rows"])
        return {ids[row["job_id"]]: row for row in body["rows"]}, body

    waiting, body = listed("QUEUED_WAITING")
    active, _body = listed("ACTIVE")
    assert set(waiting) == {"queued", "slot", "retry", "probe", "history"}
    assert set(active) == {"reading", "following", "oracle"}
    scheduler = body["scheduler"]
    assert scheduler == {**scheduler, **reconciliation_scheduler_state(db)}
    assert scheduler["waiting_scan_jobs"] == body["totals"]["queued_waiting"] == 5
    assert scheduler["active_scan_jobs"] == 1
    assert body["totals"]["active"] == 3
    # Every job the box counts says on its card that it waits; no other open job does.
    assert all("Waiting" in row["operator_message"] or "paused while" in row["operator_message"]
               for row in waiting.values())
    assert not any("Waiting" in row["operator_message"] for row in active.values())


@pytest.mark.parametrize("button, body, function", [
    ("pause", {"idempotency_key": "off-loop-0001"}, "control_reconciliation_job"),
    ("cancel", {"idempotency_key": "off-loop-0002"}, "control_reconciliation_job"),
    ("cancel-and-archive", {}, "cancel_and_archive_reconciliation_job"),
    ("archive", {}, "archive_reconciliation_job"),
])
def test_job_buttons_wait_beside_the_event_loop(db, monkeypatch, button, body, function):  # noqa: F811
    from zk_add import web

    connector = connector_fixture(db)
    job = _job(db, connector, status="CANCELLED" if button == "archive" else "QUEUED", serial="S", key="off-loop")
    db.commit()
    client = _client(db)
    from sqlalchemy import select

    from zk_add.models import AdminSession
    headers = {"X-CSRF-Token": db.scalar(select(AdminSession)).csrf_token}
    real, loops = getattr(web, function), []

    def watched(*args, **kwargs):
        try:
            loops.append(asyncio.get_running_loop())
        except RuntimeError:
            loops.append(None)
        return real(*args, **kwargs)

    monkeypatch.setattr(web, function, watched)
    missing = client.post(f"/api/v1/reconciliations/not-a-job/{button}", json=body, headers=headers)
    assert missing.status_code == 404 and loops == []
    answer = client.post(f"/api/v1/reconciliations/{job.job_id}/{button}", json=body, headers=headers)
    assert answer.status_code == 200, answer.text
    assert loops == [None]  # no running event loop: it ran in the thread pool
    assert answer.json()["status"] == ("PAUSED" if button == "pause" else "CANCELLED")
    if button == "cancel":  # a refusal still answers in words
        again = client.post(f"/api/v1/reconciliations/{job.job_id}/pause",
                            json={"idempotency_key": "off-loop-0003"}, headers=headers)
        assert again.status_code == 409 and "already cancelled" in again.json()["detail"]
