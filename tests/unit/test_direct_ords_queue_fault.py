"""One approved punch that fails while being queued must not stop every Direct ORDS send.

Before: ``advance_once`` queued a run's approved punches in one transaction and
always took the run with the oldest ``updated_at``. One punch whose queueing
raised rolled the step back, ``updated_at`` did not move, and the same run was
taken again on every step: every run stayed RUNNING, a person's own included.
"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from test_attendance_force_release import step_scope, store as store  # noqa: F401 - fixture
from test_attendance_repair import repair_store as repair_store  # noqa: F401 - fixture
from test_unknown_identity_auto_release import backend as backend, unknown_punches  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_unknown_auto_release as auto
from zk_add.attendance_hold_reasons import CHECK_FAILED
from zk_add.models import AttendanceRecoveryItem as Item, AttendanceRecoveryJob as Job


def _items(sessions) -> dict[int, tuple[str, str | None]]:
    with sessions() as db:
        return {
            item.attendance_event_id: (item.status, item.error_code)
            for item in db.scalars(select(Item)).all()
        }


def _setup(backend, monkeypatch, *, automatic: int):
    """``automatic`` punches approved by the releaser in one run, then one by a person."""
    sessions = backend
    ids = unknown_punches(sessions, automatic + 1)
    monkeypatch.setattr(auto, "session_scope", step_scope(sessions))
    monkeypatch.setattr(direct, "session_scope", step_scope(sessions))
    monkeypatch.setattr(auto.settings, "unknown_identity_auto_release_batch_size", automatic)
    assert auto.tick() == "BATCH"
    with sessions() as db:
        direct.quick_release(
            db, actor="StateHealthAdmin", event_ids=[ids[0]],
            idempotency_key="person-run-0001",  # gitleaks:allow -- test idempotency key, not a secret
        )
        db.commit()
    assert {status for status, _code in _items(sessions).values()} == {"READY"}
    return sessions, ids


def _raise_for(monkeypatch, bad: set[int]):
    real = direct._revalidate

    def revalidate(session, event, saved, users=None):
        if event.id in bad:
            raise ValueError("this punch cannot be checked again")
        return real(session, event, saved, users=users)

    monkeypatch.setattr(direct, "_revalidate", revalidate)
    return real


def test_one_punch_that_fails_to_queue_is_set_aside_and_the_rest_go(backend, monkeypatch):
    sessions, ids = _setup(backend, monkeypatch, automatic=3)
    bad = ids[2]
    _raise_for(monkeypatch, {bad})

    for _ in range(4):
        direct.tick()  # never raises

    items = _items(sessions)
    assert items[bad] == ("SKIPPED", CHECK_FAILED)
    assert {event_id: status for event_id, (status, _code) in items.items() if event_id != bad} == {
        event_id: "WAITING_ORACLE" for event_id in ids if event_id != bad
    }
    with sessions() as db:
        item = db.scalar(select(Item).where(Item.attendance_event_id == bad))
        assert "unexpected error" in item.result["reason"]
        # The person's own run went too.
        statuses = {job.actor: job.status for job in db.scalars(select(Job)).all()}
    assert statuses["StateHealthAdmin"] == "WAITING_ORACLE"


def test_a_fault_in_every_punch_of_a_run_stays_loud_and_lets_other_runs_go(backend, monkeypatch):
    size = direct.WHOLE_BATCH_FAULT_SIZE
    sessions, ids = _setup(backend, monkeypatch, automatic=size)
    automatic = set(ids[1:])
    real = _raise_for(monkeypatch, automatic)

    with pytest.raises(direct.QueueFault):
        direct.tick()
    # Nothing was saved: no approval was used up.
    assert {status for status, _code in _items(sessions).values()} == {"READY"}

    # The run went to the back of the line: the person's run is served next.
    direct.tick()
    items = _items(sessions)
    assert items[ids[0]][0] == "WAITING_ORACLE"
    assert {items[event_id] for event_id in automatic} == {("READY", None)}

    # Once the fault is gone, the waiting run goes as usual.
    monkeypatch.setattr(direct, "_revalidate", real)
    direct.tick()
    assert {_items(sessions)[event_id][0] for event_id in automatic} == {"WAITING_ORACLE"}
