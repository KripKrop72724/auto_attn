"""The automatic release explains its skips, retries what fixes itself, and is not stalled by one punch.

11 Dec 2026. Three things the owner could not see or do before:

* a skipped punch waited 24 hours whatever the reason, with no way to ask for
  another check after fixing a user;
* the panel counted every skip of the last day, also punches sent since, and
  showed some reasons as a code with its underscores removed;
* one punch whose check raised would have failed every batch it landed in.

Runs on SQLite and, when ADD_SAFE_REPAIR_TEST_DATABASE_URL is set, on PostgreSQL.
"""

from __future__ import annotations

from datetime import timedelta
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_repair import CORRECT_CNIC, repair_store as repair_store  # noqa: F401 - fixture
from test_unknown_identity_auto_release import (
    backend as backend,  # noqa: F401 - fixture
    client_for,
    other_run,
    state,
    step,
    unknown_punches,
)
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_force_release as force_release
from zk_add import attendance_hold_reasons as hold_reasons
from zk_add import attendance_unknown_auto_release as auto
from zk_add.attendance_recovery import RecoveryError
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision as Decision,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Job,
    AuditEvent,
    UnknownIdentityAutoRelease as State,
)
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now
from zk_add.web import app

RETRY_URL = "/api/v2/unknown-identity-auto-release/retry-skipped"


class Release:
    """Stands in for quick_release: each punch ends as planned, or its check raises.

    ``plan`` maps a punch to ``(item status, error code)``; a punch not in it
    is approved (READY). A punch in ``broken`` makes any call that includes
    it raise, as a punch whose saved data cannot be checked would.
    """

    def __init__(self, monkeypatch, *, plan=None, broken=(), error=RuntimeError("cannot check this punch")):
        self.calls: list[list[int]] = []
        self.plan = dict(plan or {})
        self.broken = set(broken)
        self.error = error
        monkeypatch.setattr(direct, "quick_release", self)

    def __call__(self, session, *, actor, event_ids, idempotency_key):
        self.calls.append(list(event_ids))
        if self.broken & set(event_ids):
            raise self.error
        outcomes = [self.plan.get(event_id, ("READY", None)) for event_id in event_ids]
        now = utc_now()
        job = Job(
            action=direct.ACTION, actor=actor, reason="test", idempotency_key=idempotency_key,
            status="RUNNING" if any(status == "READY" for status, _code in outcomes) else "COMPLETED_WITH_REVIEW",
            scope={"selected_event_ids": sorted(event_ids), "approval": {"at": now.isoformat()}},
            candidate_digest="d" * 64, requested_count=len(event_ids),
        )
        session.add(job)
        session.flush()
        for event_id, (status, code) in zip(event_ids, outcomes):
            session.add(Item(
                job_id=job.id, source_kind="ATTENDANCE_EVENT", source_ref=str(event_id),
                attendance_event_id=event_id, expected_state_digest="e" * 64, lane="DIRECT_ORDS",
                status=status, error_code=code, result={},
            ))
        session.flush()
        return job, 0


def skipped(code):
    return ("SKIPPED", code)


def sent_by_hand(db, event_id, *, confirmed_at=None):
    """An administrator's own approval sent the punch; Oracle confirmed it if ``confirmed_at``.

    A held punch leaves its hold only under an approval on record
    (attendance_manual_guard), so the approval is saved with it.
    """
    job = Job(
        action=direct.ACTION, actor="StateHealthAdmin", reason="test", status="COMPLETED",
        idempotency_key=f"hand-{uuid4().hex}", scope={}, candidate_digest="c" * 64,
    )
    db.add(job)
    db.flush()
    item = Item(
        job_id=job.id, source_kind="ATTENDANCE_EVENT", source_ref=str(event_id),
        attendance_event_id=event_id, expected_state_digest="e" * 64, lane="DIRECT_ORDS",
        status="CONFIRMED" if confirmed_at else "WAITING_ORACLE", result={},
    )
    db.add(item)
    db.flush()
    db.add(Decision(
        item_id=item.id, attendance_event_id=event_id, job_id=job.id, actor="StateHealthAdmin",
        reason_encrypted="x", proof={}, prior_state_encrypted="x", payload_encrypted="x",
        payload_digest="p" * 64, operation_id=str(uuid4()),
    ))
    db.flush()
    event = db.get(AttendanceEvent, event_id)
    event.ords_status = "ACKED_CHECK" if confirmed_at else "PENDING"
    event.oracle_confirmed_at = confirmed_at


def count(sessions, now=None):
    """What the panel shows after the worker's next count."""
    with sessions() as db:
        auto.refresh_counts(db, now=now, force=True)
        db.commit()
        return auto.status(db, now=now)


def items_of(sessions, event_id):
    with sessions() as db:
        return [
            (item.status, item.error_code)
            for item in db.scalars(select(Item).where(Item.attendance_event_id == event_id).order_by(Item.id))
        ]


# Retry rules ----------------------------------------------------------------------------


def test_the_self_fixing_skips_are_exactly_the_wait_group():
    assert set(hold_reasons.RETRY_NEXT_PASS_CODES) == {
        "SOURCE_CHANGED", "CNIC_CHOICE_STALE", "AUTO_RELEASE_PENDING", "ALREADY_DELIVERING",
        "TERMINAL_NEWEST_RECORD_UNCONFIRMED", "PUNCH_TIME_CNIC_DIFFERS",
    }
    assert set(hold_reasons.RETRY_NEXT_PASS_CODES) == set(hold_reasons.codes_in(hold_reasons.WAIT))


@pytest.mark.parametrize("code", sorted(hold_reasons.RETRY_NEXT_PASS_CODES))
def test_a_skip_that_fixes_itself_is_checked_again_on_the_next_pass(backend, monkeypatch, code):
    sessions = backend
    waits, stays = unknown_punches(sessions, 2)
    release = Release(monkeypatch, plan={waits: skipped(code), stays: skipped("CNIC_CONFLICT")})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    rest = ensure_utc(state(sessions).scan_idle_until)
    # Not again while the pass that skipped it is resting: only at the next pass.
    assert step(sessions, now + timedelta(seconds=6)) == "IDLE"
    assert step(sessions, now + timedelta(seconds=60)) == "IDLE"
    assert len(release.calls) == 1
    release.plan = {}
    assert step(sessions, rest + timedelta(seconds=1)) == "BATCH"
    # The punch whose skip fixes itself is checked again; the other one waits its 24 hours.
    assert release.calls[-1] == [waits]
    assert items_of(sessions, waits) == [("SKIPPED", code), ("READY", None)]
    assert items_of(sessions, stays) == [("SKIPPED", "CNIC_CONFLICT")]


def test_a_self_fixing_skip_still_counts_within_its_own_pass(backend, monkeypatch):
    """A new punch is read at the top of every batch: it must not be checked every five seconds."""
    sessions = backend
    ids = unknown_punches(sessions, 4)
    monkeypatch.setattr(settings, "unknown_identity_auto_release_batch_size", 1)
    release = Release(monkeypatch)
    now = utc_now()
    assert step(sessions, now) == "BATCH"  # the pass starts with the newest punch
    with sessions() as db:
        first = db.get(AttendanceEvent, ids[0])
        columns = [c.key for c in AttendanceEvent.__table__.columns if c.key not in {"id", "event_uid"}]
        newcomer = AttendanceEvent(**{key: getattr(first, key) for key in columns})
        newcomer.event_uid = "a" * 64
        db.add(newcomer)
        db.commit()
        new_id = newcomer.id
    release.plan = {new_id: skipped("TERMINAL_NEWEST_RECORD_UNCONFIRMED")}
    assert step(sessions, now + timedelta(seconds=6)) == "BATCH"
    assert release.calls[-1] == [new_id]
    # The pass goes on below; the newcomer is not handed over again in this pass.
    assert step(sessions, now + timedelta(seconds=12)) == "BATCH"
    assert step(sessions, now + timedelta(seconds=18)) == "BATCH"
    assert step(sessions, now + timedelta(seconds=24)) == "BATCH"
    assert release.calls == [[ids[3]], [new_id], [ids[2]], [ids[1]], [ids[0]]]
    assert step(sessions, now + timedelta(seconds=30)) == "IDLE"
    assert len(release.calls) == 5


def test_check_again_now_checks_every_skipped_punch_at_once(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 3)
    release = Release(monkeypatch, plan={event_id: skipped("IDENTITY_CONFLICT_UNRESOLVED") for event_id in ids})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    assert step(sessions, now + timedelta(seconds=6)) == "IDLE"
    with sessions() as db:
        client, headers = client_for(db)
        body = {"idempotency_key": "retry-skipped-0001"}  # gitleaks:allow -- test idempotency key, not a secret
        assert client.post(RETRY_URL, json=body).status_code == 403  # no CSRF token
        assert client.post(RETRY_URL, json={"idempotency_key": "short"}, headers=headers).status_code == 422
        assert client.post(RETRY_URL, json={**body, "password": "x"}, headers=headers).status_code == 422
        db.rollback()
        assert db.get(State, 1).retry_from is None
        response = client.post(RETRY_URL, json=body, headers=headers)
        assert response.status_code == 202, response.text
        answer = response.json()
        assert answer["outcome"] == "STARTED" and answer["progress"]["retry_from"].endswith("Z")
        assert answer["resting_until"] is None
        db.commit()
        saved = db.get(State, 1)
        asked_at = ensure_utc(saved.retry_from)
        assert (saved.scan_head_id, saved.scan_cursor_id, saved.scan_idle_until, saved.idle_head_id) == (None,) * 4
        # The same request again (a lost answer): nothing changes, one audit row.
        replay = client.post(RETRY_URL, json=body, headers=headers)
        assert replay.status_code == 202 and replay.json()["outcome"] == "ALREADY_REQUESTED"
        db.commit()
        assert ensure_utc(db.get(State, 1).retry_from) == asked_at
        audits = db.scalars(select(AuditEvent).where(
            AuditEvent.action == "ATTENDANCE_UNKNOWN_RETRY_SKIPPED_REQUESTED")).all()
        assert [(row.actor, row.outcome, row.after["request_key"]) for row in audits] == [
            ("StateHealthAdmin", "STARTED", "retry-skipped-0001")]
        assert audits[0].before == {"retry_from": None}
    app.dependency_overrides.clear()
    # The user was fixed in the meantime: the same punches are checked again, now.
    release.plan = {}
    later = now + timedelta(seconds=12)
    assert asked_at < later
    assert step(sessions, later) == "BATCH"
    assert release.calls == [sorted(ids, reverse=True)] * 2
    # And only once: the new checks count as tried from here.
    assert step(sessions, later + timedelta(seconds=6)) == "IDLE"
    assert len(release.calls) == 2


def test_check_again_is_refused_when_the_deployment_disallows_the_release(backend, monkeypatch):
    sessions = backend
    monkeypatch.setattr(settings, "unknown_identity_auto_release_allowed", False)
    with sessions() as db:
        client, headers = client_for(db)
        response = client.post(RETRY_URL, json={"idempotency_key": "retry-skipped-0002"}, headers=headers)  # gitleaks:allow -- test idempotency key, not a secret
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "AUTO_RELEASE_NOT_ALLOWED"
    app.dependency_overrides.clear()


def test_check_again_during_a_pass_starts_the_pass_over(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 4)
    newest = sorted(ids, reverse=True)
    monkeypatch.setattr(settings, "unknown_identity_auto_release_batch_size", 1)
    release = Release(monkeypatch, plan={event_id: skipped("CNIC_MISSING") for event_id in ids})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    assert step(sessions, now + timedelta(seconds=6)) == "BATCH"
    assert release.calls == [[newest[0]], [newest[1]]]
    with sessions() as db:
        assert auto.request_retry(
            db, actor="owner", request=auto.AutoReleaseRetryRequest(idempotency_key="retry-mid-pass-1"),  # gitleaks:allow -- test idempotency key, not a secret
        ) == "STARTED"
        db.commit()
    later = now + timedelta(seconds=6)
    assert ensure_utc(state(sessions).retry_from) < later + timedelta(seconds=6)
    # The two punches the pass had already skipped are not left for the next pass.
    for number, event_id in enumerate(newest, start=1):
        assert step(sessions, later + timedelta(seconds=6 * number)) == "BATCH"
        assert release.calls[-1] == [event_id]
    assert step(sessions, later + timedelta(seconds=36)) == "IDLE"
    assert len(release.calls) == 6


def test_the_deploy_reset_makes_the_first_pass_check_every_held_punch(backend, monkeypatch):
    """Migration 0066 sets retry_from and clears the scan: earlier skips do not wait out their day."""
    sessions = backend
    ids = unknown_punches(sessions, 3)
    release = Release(monkeypatch, plan={event_id: skipped("CNIC_CHOICE_REQUIRED") for event_id in ids})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    assert step(sessions, now + timedelta(seconds=6)) == "IDLE"
    deployed = now + timedelta(minutes=1)
    with sessions() as db:
        row = db.get(State, 1)
        # What the migration does to the row.
        row.retry_from = deployed
        row.scan_head_id = row.scan_cursor_id = row.scan_idle_until = row.idle_head_id = None
        db.commit()
    release.plan = {}
    assert step(sessions, deployed + timedelta(seconds=1)) == "BATCH"
    assert release.calls[-1] == sorted(ids, reverse=True)
    with sessions() as db:
        assert auto.status(db, now=deployed + timedelta(seconds=1))["progress"]["retry_from"] is not None


def test_a_reset_still_resting_from_the_old_worker_is_not_waited_out(backend, monkeypatch):
    """The old worker may save a rest after the migration ran: the new one still starts at once."""
    sessions = backend
    ids = unknown_punches(sessions, 2)
    release = Release(monkeypatch, plan={event_id: skipped("CNIC_CONFLICT") for event_id in ids})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    rest = state(sessions).scan_idle_until
    assert rest is not None
    with sessions() as db:
        db.get(State, 1).retry_from = now + timedelta(seconds=30)  # scan fields left as the old worker saved them
        db.commit()
    assert step(sessions, now + timedelta(seconds=31)) == "BATCH"
    assert release.calls[-1] == sorted(ids, reverse=True)
    assert ensure_utc(state(sessions).scan_started_at) == now + timedelta(seconds=31)


def test_a_reset_ahead_of_this_clock_does_not_check_punches_in_a_loop(backend, monkeypatch):
    """The database clock set retry_from; this process may be a little behind it."""
    sessions = backend
    ids = unknown_punches(sessions, 2)
    release = Release(monkeypatch, plan={event_id: skipped("CNIC_CONFLICT") for event_id in ids})
    now = utc_now()
    reset = now + timedelta(minutes=5)
    with sessions() as db:
        auto._ensure(db).retry_from = reset
        db.commit()
    assert step(sessions, now) == "BATCH"
    for seconds in (6, 12, 18):
        assert step(sessions, now + timedelta(seconds=seconds)) == "IDLE"
    assert release.calls == [sorted(ids, reverse=True)]
    # Once this clock reaches the reset it applies, once.
    assert step(sessions, reset + timedelta(seconds=1)) == "BATCH"
    assert step(sessions, reset + timedelta(seconds=7)) == "IDLE"
    assert release.calls == [sorted(ids, reverse=True)] * 2


def test_checks_older_than_the_window_or_the_reset_do_not_count(backend):
    sessions = backend
    now = utc_now()
    with sessions() as db:
        row = auto._ensure(db)
        db.commit()
        day_ago = now - timedelta(hours=24)
        assert auto.retry_cutoff(None, now) == day_ago and auto.retry_cutoff(row, now) == day_ago
        row.retry_from = now - timedelta(days=3)  # an old reset changes nothing
        assert auto.retry_cutoff(row, now) == day_ago
        row.retry_from = now - timedelta(hours=2)
        assert auto.retry_cutoff(row, now) == now - timedelta(hours=2)
        row.retry_from = now + timedelta(hours=2)  # not yet reached by this clock: not applied yet
        assert auto.retry_cutoff(row, now) == day_ago
        assert auto.retry_cutoff(row, now + timedelta(hours=3)) == now + timedelta(hours=2)
        row.retry_from = now - timedelta(minutes=5)
        db.commit()
        assert auto.retry_cutoff_now(db, now=now) == now - timedelta(minutes=5)


# A skip that never clears -----------------------------------------------------------------


def passes(sessions, count, now=None):
    """``count`` full passes, each started just after the rest of the one before. Returns the outcomes and the time."""
    now = now or utc_now()
    outcomes = []
    for _ in range(count):
        outcomes.append(step(sessions, now))
        now = ensure_utc(state(sessions).scan_idle_until) + timedelta(seconds=1)
    return outcomes, now


@pytest.mark.parametrize("code", ["ALREADY_DELIVERING", "TERMINAL_NEWEST_RECORD_UNCONFIRMED"])
def test_a_self_fixing_skip_that_never_clears_is_not_checked_on_every_pass_for_ever(backend, monkeypatch, code):
    """11 Dec 2026 review: such a punch got a new run and item on every pass, about 96 a day."""
    sessions = backend
    stuck, clears = unknown_punches(sessions, 2)
    release = Release(monkeypatch, plan={stuck: skipped(code), clears: skipped("SOURCE_CHANGED")})
    start = utc_now()
    outcomes, now = passes(sessions, 2, start)
    release.plan = {stuck: skipped(code)}  # the other punch clears on the third pass and is sent
    more, now = passes(sessions, 6, now)
    # Three early checks; the fourth time it comes up it is saved as still
    # waiting instead of being checked, and is then left alone like any other skip.
    assert outcomes + more == ["BATCH"] * 4 + ["NOTHING_LEFT"] * 4
    assert auto.NEXT_PASS_CHECK_LIMIT == 3
    assert [sorted(call) for call in release.calls] == [[stuck, clears]] * 3
    assert items_of(sessions, stuck) == [("SKIPPED", code)] * 3 + [("SKIPPED", "STILL_WAITING")]
    assert items_of(sessions, clears) == [("SKIPPED", "SOURCE_CHANGED")] * 2 + [("READY", None)]
    with sessions() as db:
        item = db.scalars(select(Item).where(Item.attendance_event_id == stuck).order_by(Item.id.desc())).first()
        assert item.result == {"reason": hold_reasons.SENTENCES["STILL_WAITING"], "waited_for": code}
        run = db.get(Job, item.job_id)
        assert run.actor == auto.AUTO_ACTOR and run.status == "COMPLETED_WITH_REVIEW"
        assert run.scope[auto.SCOPE_FLAG] is True and run.scope["check_waiting"] is True
        assert run.scope["selected_event_ids"] == [stuck] and run.completed_at is not None
        assert db.scalar(select(func.count(Job.id))) == 4  # three batches and this record, not eight
        row = db.get(State, 1)
        assert row.batches_created == 4 and row.punches_submitted == 7
        # The panel points at the last batch, not at the record of the punch that kept waiting.
        assert row.last_batch_job_id != run.job_id
    # The panel no longer says "nothing to do" for it: it needs a technical check.
    progress = count(sessions, now)["progress"]
    assert progress["skipped_by_reason"] == [{
        "code": "STILL_WAITING", "reason": hold_reasons.SENTENCES["STILL_WAITING"], "count": 1, "group": "TECH"}]
    assert progress["skipped_groups"] == [{"group": "TECH", "count": 1}]
    # "Check skipped punches again now" gives it its early checks again.
    with sessions() as db:
        row = db.get(State, 1)
        row.retry_from = now
        row.scan_head_id = row.scan_cursor_id = row.scan_idle_until = row.idle_head_id = None
        db.commit()
    calls = len(release.calls)
    assert step(sessions, now + timedelta(seconds=1)) == "BATCH"
    assert release.calls[calls:] == [[stuck]]


def test_a_self_fixing_skip_that_clears_in_time_leaves_no_record_of_waiting(backend, monkeypatch):
    sessions = backend
    (event_id,) = unknown_punches(sessions, 1)
    release = Release(monkeypatch, plan={event_id: skipped("CNIC_CHOICE_STALE")})
    _outcomes, now = passes(sessions, 2)
    release.plan = {}
    assert step(sessions, now) == "BATCH"
    assert items_of(sessions, event_id) == [("SKIPPED", "CNIC_CHOICE_STALE")] * 2 + [("READY", None)]
    with sessions() as db:
        assert db.scalar(select(func.count(Item.id)).where(Item.error_code == "STILL_WAITING")) == 0


def test_a_skip_made_when_the_approval_was_queued_counts_towards_the_limit_too(backend, monkeypatch):
    """The punch is approved in every batch and skipped later, when its approval is queued:
    the batch itself never sees the skip, the limit still does."""
    sessions = backend
    (event_id,) = unknown_punches(sessions, 1)
    release = Release(monkeypatch)
    now = utc_now()
    for _ in range(3):
        assert step(sessions, now) == "BATCH"
        with sessions() as db:
            item = db.scalars(select(Item).order_by(Item.id.desc())).first()
            assert item.status == "READY"
            # What attendance_direct_ords._queue does when its checks differ from the approval's.
            item.status, item.error_code = "SKIPPED", "PUNCH_TIME_CNIC_DIFFERS"
            db.get(Job, item.job_id).status = "COMPLETED_WITH_REVIEW"
            db.commit()
        now = ensure_utc(state(sessions).scan_idle_until) + timedelta(seconds=1)
    assert step(sessions, now) == "BATCH"
    assert len(release.calls) == 3  # not handed over a fourth time
    assert items_of(sessions, event_id) == [("SKIPPED", "PUNCH_TIME_CNIC_DIFFERS")] * 3 + [
        ("SKIPPED", "STILL_WAITING")]
    with sessions() as db:
        item = db.scalars(select(Item).order_by(Item.id.desc())).first()
        assert item.result["waited_for"] == "PUNCH_TIME_CNIC_DIFFERS"
    now = ensure_utc(state(sessions).scan_idle_until) + timedelta(seconds=1)
    assert step(sessions, now) == "NOTHING_LEFT"


def test_a_punch_behind_a_stopped_force_release_is_not_rechecked_for_ever(backend):
    """The real release: the punch's latest approval is a stopped force release, which a
    direct send never replaces, so every check answers ALREADY_DELIVERING."""
    sessions = backend
    (event_id,) = unknown_punches(sessions, 1)
    with sessions() as db:
        job = Job(action=force_release.ACTION, actor="StateHealthAdmin", reason="test", status="COMPLETED_WITH_REVIEW",
                  idempotency_key=f"force-{uuid4().hex}", scope={}, candidate_digest="c" * 64)
        db.add(job)
        db.flush()
        item = Item(job_id=job.id, source_kind="ATTENDANCE_EVENT", source_ref=str(event_id),
                    attendance_event_id=event_id, expected_state_digest="e" * 64, lane="FORCE",
                    status="NEEDS_REVIEW", error_code="BLOCKED_IDENTITY", result={})
        db.add(item)
        db.flush()
        db.add(Decision(item_id=item.id, attendance_event_id=event_id, job_id=job.id, actor="StateHealthAdmin",
                        reason_encrypted="x", proof={"policy": "manual-current-terminal-v1"},
                        prior_state_encrypted="x", payload_encrypted="x", payload_digest="p" * 64,
                        operation_id=str(uuid4())))
        db.commit()
    outcomes, now = passes(sessions, 8)
    assert outcomes == ["BATCH"] * 4 + ["NOTHING_LEFT"] * 4
    with sessions() as db:
        own = select(Item.status, Item.error_code).join(Job, Job.id == Item.job_id).where(
            Job.actor == auto.AUTO_ACTOR).order_by(Item.id)
        assert db.execute(own).all() == [("SKIPPED", "ALREADY_DELIVERING")] * 3 + [("SKIPPED", "STILL_WAITING")]
        assert db.scalar(select(func.count(Job.id)).where(Job.actor == auto.AUTO_ACTOR)) == 4
        assert db.get(AttendanceEvent, event_id).ords_status == "BLOCKED_IDENTITY"
    row = count(sessions, now)["progress"]["skipped_by_reason"][0]
    assert (row["code"], row["group"]) == ("STILL_WAITING", "TECH")
    assert "on its way" not in row["reason"] and "has not cleared by itself" in row["reason"]


def test_the_attendance_list_still_finds_this_releasers_skips_by_the_old_helper(backend, monkeypatch):
    """The list's "why held" filter (attendance_list._skipped_event_ids) calls ``_recent_skips``."""
    sessions = backend
    ids = unknown_punches(sessions, 4)
    skip, review, sent, by_hand = ids
    Release(monkeypatch, plan={skip: skipped("CNIC_CONFLICT"), review: ("NEEDS_REVIEW", "BLOCKED_IDENTITY")})
    now = utc_now()
    with sessions() as db:
        direct.quick_release(db, actor=auto.AUTO_ACTOR, event_ids=[skip, review, sent], idempotency_key="list-helper-1")  # gitleaks:allow -- test idempotency key, not a secret
        # An administrator's own skipped item is not this releaser's.
        direct.quick_release(db, actor="StateHealthAdmin", event_ids=[by_hand], idempotency_key="list-helper-2")  # gitleaks:allow -- test idempotency key, not a secret
        mine = db.scalars(select(Item).order_by(Item.id.desc())).first()
        mine.status, mine.error_code = "SKIPPED", "CNIC_CONFLICT"
        db.commit()

        def found(cutoff):
            return db.scalars(
                select(Item.attendance_event_id).join(Job, Job.id == Item.job_id)
                .where(auto._recent_skips(cutoff)).order_by(Item.attendance_event_id)
            ).all()

        assert found(now - timedelta(hours=24)) == [skip]
        assert found(now + timedelta(hours=1)) == []


# One bad punch ---------------------------------------------------------------------------


def test_one_bad_punch_does_not_stall_the_releaser(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 3)
    bad = ids[1]
    release = Release(monkeypatch, broken={bad})
    assert auto.tick() == "BATCH"
    # The batch failed as a whole; each punch was then checked on its own to
    # find the bad one, and the others were handed over together again.
    assert release.calls[0] == sorted(ids, reverse=True)
    assert sorted(call[0] for call in release.calls[1:4]) == sorted(ids)
    assert all(len(call) == 1 for call in release.calls[1:4])
    assert release.calls[4:] == [[ids[2], ids[0]]]
    assert items_of(sessions, ids[0]) == [("READY", None)] and items_of(sessions, ids[2]) == [("READY", None)]
    assert items_of(sessions, bad) == [("SKIPPED", "CHECK_FAILED")]
    with sessions() as db:
        jobs = db.scalars(select(Job).order_by(Job.id)).all()
        # One ordinary run for the good punches and the record of the failed check:
        # nothing of the one-by-one search was saved.
        assert len(jobs) == 2 and {job.actor for job in jobs} == {auto.AUTO_ACTOR}
        assert [job.requested_count for job in jobs] == [2, 1]
        assert all(job.scope[auto.SCOPE_FLAG] is True and job.scope["batch_number"] == 1 for job in jobs)
        failed = jobs[-1]
        assert failed.status == "COMPLETED_WITH_REVIEW" and failed.scope["check_failed"] is True
        assert failed.scope["selected_event_ids"] == [bad] and failed.completed_at is not None
        item = db.scalar(select(Item).where(Item.attendance_event_id == bad))
        assert item.result["reason"] == hold_reasons.SENTENCES["CHECK_FAILED"]
        row = db.get(State, 1)
        assert row.batches_created == 1 and row.punches_submitted == 3 and row.last_batch_size == 3
        assert row.last_error_code == "BATCH_FAILED"  # on record until the next clean step
        row.last_scan_at = row.last_batch_at = utc_now() - timedelta(seconds=10)
        db.commit()
    # It moves on: the bad punch is tried, not handed over again.
    assert auto.tick() == "IDLE"
    assert len(release.calls) == 5
    assert state(sessions).last_error_code is None
    body = count(sessions)
    assert body["progress"]["skipped_by_reason"] == [{
        "code": "CHECK_FAILED", "reason": hold_reasons.SENTENCES["CHECK_FAILED"], "count": 1, "group": "TECH"}]
    assert body["progress"]["ready"] == 2 and body["backlog"]["remaining_estimate"] == 2


def test_a_check_that_breaks_halfway_leaves_nothing_of_its_own_behind(backend, monkeypatch):
    """The real release, with one punch whose approval breaks after its run was already added."""
    sessions = backend
    ids = unknown_punches(sessions, 3)
    bad = ids[1]
    real_payload = direct._payload

    def payload(connector, terminal, event, resolution):
        if event.id == bad:
            raise ValueError("this saved punch cannot be turned into an Oracle row")
        return real_payload(connector, terminal, event, resolution)

    monkeypatch.setattr(direct, "_payload", payload)
    assert auto.tick() == "BATCH"
    with sessions() as db:
        jobs = db.scalars(select(Job).order_by(Job.id)).all()
        # One real run for the two good punches and the record of the failed
        # check: no half-saved run, and nothing left of the one-by-one search.
        assert [(job.status, job.requested_count) for job in jobs] == [
            ("RUNNING", 2), ("COMPLETED_WITH_REVIEW", 1)]
        for job in jobs:
            assert db.scalar(select(func.count(Item.id)).where(Item.job_id == job.id)) == job.requested_count
        approvals = db.scalars(select(AuditEvent).where(
            AuditEvent.action == "ATTENDANCE_DIRECT_ORDS_APPROVED")).all()
        assert [(row.after["selected"], row.after["ready"]) for row in approvals] == [(2, 2)]
    assert items_of(sessions, bad) == [("SKIPPED", "CHECK_FAILED")]
    for event_id in (ids[0], ids[2]):
        assert items_of(sessions, event_id) == [("READY", None)]
    # The good punches go on to Oracle as from any batch, in one step; the bad one stays held.
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        assert {db.get(AttendanceEvent, event_id).ords_status for event_id in (ids[0], ids[2])} == {"PENDING"}
        assert db.get(AttendanceEvent, bad).ords_status == "BLOCKED_IDENTITY"
        assert db.scalar(select(func.count(Decision.id))) == 2


def test_the_search_for_the_bad_punch_gives_its_locks_back_after_each_punch(backend, monkeypatch):
    """11 Dec 2026 review: the second try kept the delivery lock and every punch it had
    checked locked until the whole batch was through, with other writers waiting at most 5 s."""
    sessions = backend
    with sessions() as db:
        if db.get_bind().dialect.name != "postgresql":
            pytest.skip("SQLite has no row locks to hold or give back")
        force_release._lock_scheduler(db)  # the delivery scheduler row exists, as in production
        db.commit()
    ids = unknown_punches(sessions, 4)
    bad = ids[0]
    real_payload, real_release = direct._payload, direct.quick_release

    def payload(connector, terminal, event, resolution):
        if event.id == bad:
            raise ValueError("this saved punch cannot be turned into an Oracle row")
        return real_payload(connector, terminal, event, resolution)

    checked: list[int] = []
    free: list[bool] = []

    def release(session, *, actor, event_ids, idempotency_key):
        if len(event_ids) == 1:
            if checked:
                # Another writer (a snapshot release, an audited admin action) right now:
                # the scheduler and the punch checked just before must not be locked.
                with sessions() as other:
                    other.execute(select(force_release.Scheduler).where(
                        force_release.Scheduler.id == 1).with_for_update(nowait=True))
                    other.execute(select(AttendanceEvent.id).where(
                        AttendanceEvent.id == checked[-1]).with_for_update(nowait=True))
                    other.rollback()
                    free.append(True)
            checked.append(event_ids[0])
        return real_release(session, actor=actor, event_ids=event_ids, idempotency_key=idempotency_key)

    monkeypatch.setattr(direct, "_payload", payload)
    monkeypatch.setattr(direct, "quick_release", release)
    assert auto.tick() == "BATCH"
    assert checked == sorted(ids, reverse=True) and free == [True] * 3
    assert items_of(sessions, bad) == [("SKIPPED", "CHECK_FAILED")]
    with sessions() as db:
        # One run for the three good punches: one Direct ORDS step queues them all.
        assert db.scalar(select(func.count(Job.id)).where(Job.status.in_(direct.ACTIVE))) == 1
        direct.advance_once(db)
        db.commit()
        assert db.scalar(select(func.count(Item.id)).where(Item.status == "WAITING_ORACLE")) == 3


def test_the_run_saved_for_a_bad_punch_reads_like_any_other_run(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 2)
    Release(monkeypatch, broken=set(ids))
    assert auto.tick() == "BATCH"
    with sessions() as db:
        client, _headers = client_for(db)
        rows = client.get("/api/v2/attendance-direct-ords").json()["rows"]
        assert len(rows) == 1
        run = rows[0]
        assert run["actor"] == auto.AUTO_ACTOR and run["status"] == "COMPLETED_WITH_REVIEW"
        assert (run["selected"], run["skipped"], run["ready"], run["attention"]) == (2, 2, 0, 0)
        items = client.get(f"/api/v2/attendance-direct-ords/{run['job_id']}/items").json()["rows"]
        assert [(item["attendance_event_id"], item["status"], item["error_code"]) for item in items] == [
            (event_id, "SKIPPED", "CHECK_FAILED") for event_id in sorted(ids)]
        assert all(item["reason"] == hold_reasons.SENTENCES["CHECK_FAILED"] for item in items)
        # A person's own runs can be listed without the releaser's.
        assert client.get("/api/v2/attendance-direct-ords", params={"exclude_automatic": "true"}).json() == {
            "rows": []}
    app.dependency_overrides.clear()
    # The worker's next Direct ORDS step has nothing to do with it.
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
        assert db.scalar(select(Job)).status == "COMPLETED_WITH_REVIEW"


def test_a_fault_that_fails_every_check_of_a_batch_is_raised_and_marks_no_punch(backend, monkeypatch):
    """11 Dec 2026 review: a fault that is not about one punch used up every punch's retry window."""
    sessions = backend
    ids = unknown_punches(sessions, 12)
    monkeypatch.setattr(settings, "unknown_identity_auto_release_batch_size", auto.WHOLE_BATCH_FAULT_SIZE)
    real_preview = direct.preview

    def broken(*_args, **_kwargs):
        raise KeyError("a fault in the checks themselves, the same for every punch")

    monkeypatch.setattr(direct, "preview", broken)
    for _ in range(3):
        with pytest.raises(KeyError):
            auto.tick()  # the worker loop reports it, as it did before the second try existed
        with sessions() as db:
            assert db.scalar(select(func.count(Job.id))) == 0 and db.scalar(select(func.count(Item.id))) == 0
            row = db.get(State, 1)
            assert row.last_error_code == "BATCH_FAILED" and row.batches_created == 0
            # Nothing was saved, the pause included: the next step meets the same batch.
            assert row.last_scan_at is None and row.scan_cursor_id is None
    body = count(sessions)
    assert body["backlog"]["remaining_estimate"] == len(ids) and body["progress"]["skipped_total"] == 0
    # Once the fault is fixed the same punches are released; none had been marked as tried.
    monkeypatch.setattr(direct, "preview", real_preview)
    assert auto.tick() == "BATCH"
    with sessions() as db:
        assert db.scalar(select(func.count(Item.id)).where(Item.status == "READY")) == auto.WHOLE_BATCH_FAULT_SIZE
        assert db.get(State, 1).last_error_code is None


def test_a_few_bad_punches_at_the_end_of_the_backlog_are_still_only_skipped(backend, monkeypatch):
    """Below the size of a whole-batch fault every failing punch is its own case."""
    sessions = backend
    ids = unknown_punches(sessions, auto.WHOLE_BATCH_FAULT_SIZE - 1)
    Release(monkeypatch, broken=set(ids))
    assert auto.tick() == "BATCH"
    for event_id in ids:
        assert items_of(sessions, event_id) == [("SKIPPED", "CHECK_FAILED")]


def test_a_punch_that_left_the_filter_during_the_second_try_is_not_marked_tried(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 2)
    gone, bad = ids

    class LeftTheFilter(Release):
        def __call__(self, session, *, actor, event_ids, idempotency_key):
            if event_ids == [gone]:
                self.calls.append(list(event_ids))
                raise RecoveryError("gone", "NOTHING_TO_RELEASE")
            return super().__call__(session, actor=actor, event_ids=event_ids, idempotency_key=idempotency_key)

    LeftTheFilter(monkeypatch, broken={bad})
    assert auto.tick() == "BATCH"
    assert items_of(sessions, gone) == [] and items_of(sessions, bad) == [("SKIPPED", "CHECK_FAILED")]


def test_a_busy_database_during_the_second_try_saves_nothing(backend, monkeypatch):
    from sqlalchemy.exc import OperationalError

    class LockTimeout(Exception):
        sqlstate = "55P03"

    sessions = backend
    ids = unknown_punches(sessions, 2)
    calls = []

    def release(session, *, actor, event_ids, idempotency_key):
        calls.append(list(event_ids))
        if len(event_ids) > 1:
            raise RuntimeError("cannot check this batch")
        raise OperationalError("SELECT ... FOR UPDATE", {}, LockTimeout("lock timeout"))

    monkeypatch.setattr(direct, "quick_release", release)
    assert auto.tick() == "ADD_BUSY"
    assert calls == [sorted(ids, reverse=True), [max(ids)]]
    with sessions() as db:
        assert db.scalar(select(func.count(Job.id))) == 0 and db.scalar(select(func.count(Item.id))) == 0
        row = db.get(State, 1)
        assert row.last_error_code == "ADD_BUSY" and row.batches_created == 0


def test_switching_off_during_the_second_try_discards_it(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 3)
    with sessions() as db:
        auto._ensure(db)
        db.commit()
        postgres = db.get_bind().dialect.name == "postgresql"

    class SwitchedOff(Release):
        def __call__(self, session, *, actor, event_ids, idempotency_key):
            if len(self.calls) == 4:  # after the search: the good punches are handed over together
                assert sorted(event_ids) == sorted(ids)[:2]
                if postgres:
                    with sessions() as other:
                        auto.control(other, actor="owner", request=auto.AutoReleaseControlRequest(
                            enabled=False, reason="Oracle maintenance", password="unused-here",
                            idempotency_key="switch-off-race-2"))  # gitleaks:allow -- test idempotency key, not a secret
                        other.commit()
                else:
                    session.execute(auto.update(State).where(State.id == 1).values(enabled=False))
            return super().__call__(session, actor=actor, event_ids=event_ids, idempotency_key=idempotency_key)

    SwitchedOff(monkeypatch, broken={max(ids)})
    assert auto.tick() == "OFF"
    with sessions() as db:
        assert db.scalar(select(func.count(Job.id))) == 0 and db.scalar(select(func.count(Item.id))) == 0
        assert db.get(State, 1).batches_created == 0


def test_an_error_outside_the_batch_is_still_raised(backend, monkeypatch):
    """Only a batch is retried punch by punch; a releaser that cannot even read is reported as before."""
    sessions = backend
    unknown_punches(sessions, 1)

    def cannot_read(*_args, **_kwargs):
        raise RuntimeError("cannot read held punches")

    monkeypatch.setattr(auto, "_pick", cannot_read)
    with pytest.raises(RuntimeError):
        auto.tick()
    assert state(sessions).last_error_code == "BATCH_FAILED"


# Named punches --------------------------------------------------------------------------


def test_named_punches_are_released_when_the_name_is_the_same_person(backend):
    """The owner's case end to end, with the real one-click release behind the releaser."""
    sessions = backend
    same, digits, shorter, other = unknown_punches(sessions, 4)
    with sessions() as db:
        db.get(AttendanceEvent, same).display_name = "CORRECT NAME"
        db.get(AttendanceEvent, digits).display_name = f"Correct Name-{CORRECT_CNIC[:12]}"
        db.get(AttendanceEvent, shorter).display_name = "Correct Na"
        db.get(AttendanceEvent, other).display_name = "Kamran Azam"
        db.commit()
    assert auto.tick() == "BATCH"
    for event_id in (same, digits, shorter):
        assert items_of(sessions, event_id) == [("READY", None)]
    assert items_of(sessions, other) == [("SKIPPED", "CNIC_CHOICE_REQUIRED")]
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
        assert {db.get(AttendanceEvent, event_id).ords_status for event_id in (same, digits, shorter)} == {"PENDING"}
        assert db.get(AttendanceEvent, other).ords_status == "BLOCKED_IDENTITY"
    body = count(sessions)
    assert body["backlog"]["count"] == 1 and body["progress"]["waiting_oracle"] == 3
    assert [(row["code"], row["group"], row["count"]) for row in body["progress"]["skipped_by_reason"]] == [
        ("CNIC_CHOICE_REQUIRED", "DECIDE", 1)]
    assert body["progress"]["skipped_groups"] == [{"group": "DECIDE", "count": 1}]
    assert body["backlog"]["remaining_estimate"] == 3  # the three on their way; the fourth waits for a person


def test_the_automatic_release_leaves_a_cut_common_name_to_a_person(backend):
    """Today's roster name is ADD's own cut of a common name: it matches every such name."""
    from zk_add.models import DeviceUser

    sessions = backend
    other_holder, own, distinct = unknown_punches(sessions, 3)
    with sessions() as db:
        db.scalar(select(DeviceUser)).display_name = "Muhammad A"  # "Muhammad Aslam" cut to 10 bytes
        db.get(AttendanceEvent, other_holder).display_name = "Muhammad Asif"
        db.get(AttendanceEvent, own).display_name = "Muhammad Aslam"
        db.get(AttendanceEvent, distinct).display_name = "MUHAMMAD A"
        db.commit()
    assert auto.tick() == "BATCH"
    assert items_of(sessions, other_holder) == [("SKIPPED", "CNIC_CHOICE_REQUIRED")]
    assert items_of(sessions, own) == [("SKIPPED", "CNIC_CHOICE_REQUIRED")]
    assert items_of(sessions, distinct) == [("READY", None)]  # the very same name is still released
    body = count(sessions)
    # They are in the group a person can release at once: open them, check the name, send.
    assert body["progress"]["skipped_groups"] == [{"group": "DECIDE", "count": 2}]


# 11 Dec 2026 safety check. (today's roster name, the earlier holder's saved name, a punch of
# today's holder.) Run together, "Sheikh Ali" is "shei" + "khali", the start of "Sheikh Khalid";
# ADD's cut "Haji Sha" (a shift worker "Haji Shahid") is "haj" + "isha" of "Haji Ishaq"; "Abdul
# Atif" is "abdu" + "latif". Each piece ran across a space of the shorter name.
SHARED_FIRST_WORD = [
    ("Sheikh Ali", "Sheikh Khalid", f"Sheikh Ali-{CORRECT_CNIC[:12]}"),
    ("Haji Sha", "Haji Ishaq", "HAJI SHA"),
    ("Abdul Atif", "Abdul Latif", "Abdul Atif Qureshi"),
]


@pytest.mark.parametrize("roster, earlier, own", SHARED_FIRST_WORD, ids=[row[1].replace(" ", "_") for row in SHARED_FIRST_WORD])
def test_the_automatic_release_leaves_another_name_with_the_same_first_word_to_a_person(backend, roster, earlier, own):
    from zk_add.models import DeviceUser

    sessions = backend
    other_holder, own_punch = unknown_punches(sessions, 2)
    with sessions() as db:
        db.scalar(select(DeviceUser)).display_name = roster
        db.get(AttendanceEvent, other_holder).display_name = earlier
        db.get(AttendanceEvent, own_punch).display_name = own
        db.commit()
    assert auto.tick() == "BATCH"
    assert items_of(sessions, other_holder) == [("SKIPPED", "CNIC_CHOICE_REQUIRED")]
    assert items_of(sessions, own_punch) == [("READY", None)]
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
        assert db.get(AttendanceEvent, other_holder).ords_status == "BLOCKED_IDENTITY"
        assert db.get(AttendanceEvent, own_punch).ords_status == "PENDING"


# Status ------------------------------------------------------------------------------------


PLAN = {
    # position in the batch: (item status, code)
    0: skipped("CNIC_CHOICE_REQUIRED"),
    1: skipped("CNIC_CHOICE_REQUIRED"),
    2: skipped("PUNCH_TIME_CNIC_HELD_BY_OTHER"),
    3: skipped("CNIC_CONFLICT"),
    4: skipped("IDENTITY_CONFLICT_UNRESOLVED"),
    5: skipped("UNKNOWN_USER"),
    6: skipped("SOURCE_CHANGED"),
    7: skipped("CLOCK_INVALID"),
    8: skipped("PREVIOUS_POST_UNCERTAIN"),
    9: skipped("SOMETHING_NEW_AND_UNKNOWN"),
    10: skipped(None),
    11: skipped("SUPERSEDED"),
    12: skipped("ALREADY_CONFIRMED"),
    13: ("READY", None),
}


def test_skips_are_grouped_for_punches_that_are_still_held(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, len(PLAN))
    Release(monkeypatch, plan={ids[index]: outcome for index, outcome in PLAN.items()})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    body = count(sessions, now)
    progress = body["progress"]
    assert [(row["code"], row["count"], row["group"]) for row in progress["skipped_by_reason"]] == [
        ("CNIC_CHOICE_REQUIRED", 2, "DECIDE"),
        ("CLOCK_INVALID", 1, "NEVER"),
        ("CNIC_CONFLICT", 1, "HR"),
        ("IDENTITY_CONFLICT_UNRESOLVED", 1, "FIX"),
        ("PREVIOUS_POST_UNCERTAIN", 1, "TECH"),
        ("PUNCH_TIME_CNIC_HELD_BY_OTHER", 1, "DECIDE"),
        ("SOMETHING_NEW_AND_UNKNOWN", 1, "TECH"),
        ("SOURCE_CHANGED", 1, "WAIT"),
        ("UNKNOWN", 1, "TECH"),
        ("UNKNOWN_USER", 1, "FIX"),
    ]
    # What a person can act on comes first; what was handled another way is not a skip.
    assert progress["skipped_groups"] == [
        {"group": "DECIDE", "count": 3}, {"group": "HR", "count": 1}, {"group": "FIX", "count": 2},
        {"group": "TECH", "count": 3}, {"group": "NEVER", "count": 1}, {"group": "WAIT", "count": 1},
    ]
    assert progress["skipped_total"] == 11 and progress["ready"] == 1
    for row in progress["skipped_by_reason"]:
        reason = row["reason"]
        assert reason.endswith(".") and "_" not in reason and len(reason.split()) > 6
        assert reason != row["code"].replace("_", " ").title()
    assert body["backlog"]["count"] == len(PLAN)
    # Checked and not sent (13, handled ones included) or queued (1): nothing is left to try.
    assert body["backlog"]["remaining_estimate"] == 1

    # A person releases one by hand, HR's answer sends another, ADD's own proof a third.
    with sessions() as db:
        for index in (0, 3, 6):
            sent_by_hand(db, ids[index], confirmed_at=now)
        sent_by_hand(db, ids[2])  # approved by hand, on its way
        db.commit()
    body = count(sessions, now)
    progress = body["progress"]
    assert {row["code"]: row["count"] for row in progress["skipped_by_reason"]} == {
        "CNIC_CHOICE_REQUIRED": 1, "CLOCK_INVALID": 1, "IDENTITY_CONFLICT_UNRESOLVED": 1,
        "PREVIOUS_POST_UNCERTAIN": 1, "SOMETHING_NEW_AND_UNKNOWN": 1, "UNKNOWN": 1, "UNKNOWN_USER": 1,
    }
    assert progress["skipped_groups"] == [
        {"group": "DECIDE", "count": 1}, {"group": "FIX", "count": 2}, {"group": "TECH", "count": 3},
        {"group": "NEVER", "count": 1},
    ]
    assert progress["skipped_total"] == 7
    # "Still to release" follows: ten punches are still held, nine of them checked and not sent.
    assert body["backlog"]["count"] == len(PLAN) - 4
    assert body["backlog"]["remaining_estimate"] == 1
    # The rows behind the counts: what a list of "the punches skipped for this reason" shows.
    with sessions() as db:
        cutoff = auto.retry_cutoff_now(db, now=now)
        rows = db.execute(auto.not_sent_checks(
            cutoff, AttendanceEvent.id, Item.status, Item.error_code,
        ).order_by(AttendanceEvent.id)).all()
    still_held = [index for index in range(13) if index not in (0, 2, 3, 6)]
    assert rows == [(ids[index], "SKIPPED", PLAN[index][1]) for index in still_held]


def test_only_the_latest_check_of_a_punch_is_counted(backend, monkeypatch):
    sessions = backend
    (event_id,) = unknown_punches(sessions, 1)
    release = Release(monkeypatch, plan={event_id: skipped("SOURCE_CHANGED")})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    rest = ensure_utc(state(sessions).scan_idle_until)
    release.plan = {event_id: skipped("CNIC_CONFLICT")}
    assert step(sessions, rest + timedelta(seconds=1)) == "BATCH"
    progress = count(sessions, rest + timedelta(seconds=1))["progress"]
    assert [(row["code"], row["count"]) for row in progress["skipped_by_reason"]] == [("CNIC_CONFLICT", 1)]
    assert progress["skipped_total"] == 1


def test_a_punch_checked_before_the_reset_is_not_counted_as_skipped(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 2)
    Release(monkeypatch, plan={event_id: skipped("CNIC_CONFLICT") for event_id in ids})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    assert count(sessions, now)["backlog"]["remaining_estimate"] == 0
    with sessions() as db:
        db.get(State, 1).retry_from = now + timedelta(seconds=5)
        db.commit()
    body = count(sessions, now + timedelta(seconds=10))
    # They are to be checked again, so they are "still to release", not skipped.
    assert body["progress"]["skipped_total"] == 0 and body["progress"]["skipped_by_reason"] == []
    assert body["backlog"]["remaining_estimate"] == 2


def test_needs_review_counts_open_punches_only(backend, monkeypatch):
    sessions = backend
    ids = unknown_punches(sessions, 5)
    stopped, confirmed, rechecked, held_again, fine = ids
    release = Release(monkeypatch, plan={
        stopped: ("NEEDS_REVIEW", "ORACLE_REJECTED"),
        confirmed: ("NEEDS_REVIEW", "EVIDENCE_CHANGED"),
        rechecked: ("NEEDS_REVIEW", "BLOCKED_IDENTITY"),
        held_again: ("NEEDS_REVIEW", "BLOCKED_IDENTITY"),
    })
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    with sessions() as db:
        # Oracle refused one (a quarantine, not a hold any more); a person got another confirmed.
        db.get(AttendanceEvent, stopped).ords_status = "QUARANTINED_ORDS_REJECTED"
        sent_by_hand(db, confirmed, confirmed_at=now)
        # A day later the releaser checked one of them again and skipped it.
        release(db, actor=auto.AUTO_ACTOR, event_ids=[rechecked], idempotency_key="later-check-0001")  # gitleaks:allow -- test idempotency key, not a secret
        later = db.scalars(select(Item).order_by(Item.id.desc())).first()
        later.status, later.error_code = "SKIPPED", "PREVIOUS_POST_UNCERTAIN"
        db.commit()
        # And one approval stopped twice for the same punch: one punch, not two.
        release(db, actor=auto.AUTO_ACTOR, event_ids=[held_again], idempotency_key="later-check-0002")  # gitleaks:allow -- test idempotency key, not a secret
        again = db.scalars(select(Item).order_by(Item.id.desc())).first()
        again.status, again.error_code = "NEEDS_REVIEW", "BLOCKED_IDENTITY"
        db.commit()
    body = count(sessions, now)
    progress = body["progress"]
    # Every punch with a stopped automatic approval that Oracle has not
    # confirmed: the contract's meaning, and what the list's filter shows.
    assert progress["needs_review"] == 3  # stopped, rechecked and held_again
    with sessions() as db:
        listed = db.scalars(auto.needs_review_checks(AttendanceEvent.id).order_by(AttendanceEvent.id)).all()
    assert sorted(set(listed)) == sorted([stopped, rechecked, held_again])
    assert [(row["code"], row["count"]) for row in progress["skipped_by_reason"]] == [("PREVIOUS_POST_UNCERTAIN", 1)]
    # Of the four still in the backlog: two were checked and not sent, one is queued.
    assert body["backlog"]["count"] == 3
    assert body["backlog"]["remaining_estimate"] == 1

    with sessions() as db:
        # An administrator's own stopped approval is not the releaser's to count.
        job = Job(action=direct.ACTION, actor="StateHealthAdmin", reason="test", status="COMPLETED_WITH_REVIEW",
                  idempotency_key="admin-run-0001", scope={}, candidate_digest="c" * 64)  # gitleaks:allow -- test idempotency key, not a secret
        db.add(job)
        db.flush()
        db.add(Item(job_id=job.id, source_kind="ATTENDANCE_EVENT", source_ref=str(fine),
                    attendance_event_id=fine, expected_state_digest="e" * 64, lane="DIRECT_ORDS",
                    status="NEEDS_REVIEW", error_code="ORACLE_REJECTED", result={}))
        db.commit()
    assert count(sessions, now)["progress"]["needs_review"] == 3


def test_a_punch_another_approval_holds_is_subtracted_once_when_stopped_here(backend, monkeypatch):
    """Checked here and stopped for review, then held READY by an administrator's run."""
    sessions = backend
    ids = unknown_punches(sessions, 4)
    Release(monkeypatch, plan={ids[0]: ("NEEDS_REVIEW", "BLOCKED_IDENTITY"), ids[1]: skipped("CNIC_CONFLICT")})
    monkeypatch.setattr(settings, "unknown_identity_auto_release_batch_size", 2)
    now = utc_now()
    with sessions() as db:
        # Oldest first for this test: hand over the first two only.
        auto.direct.quick_release(db, actor=auto.AUTO_ACTOR, event_ids=ids[:2], idempotency_key="first-two-0001")  # gitleaks:allow -- test idempotency key, not a secret
        db.commit()
    other_run(sessions, ids[:3], action=force_release.ACTION, status="PAUSED")
    body = count(sessions, now)
    assert body["backlog"]["count"] == 4
    # ids[0] and ids[1] are counted as checked here; only ids[2] is "held elsewhere".
    assert body["backlog"]["held_by_other_approval"] == 1
    assert body["backlog"]["remaining_estimate"] == 1


def test_counts_saved_before_this_release_are_read_until_the_next_count(backend):
    sessions = backend
    now = utc_now()
    with sessions() as db:
        row = auto._ensure(db)
        row.backlog_count, row.backlog_counted_at, row.stats_counted_at = 100, now, now
        row.stats = {
            "items_by_status": {"CONFIRMED": 40, "SKIPPED": 30, "NEEDS_REVIEW": 5},
            "confirmed_last_hour": 12, "skipped_recent": 30,
            "skipped_by_reason": {"CNIC_CONFLICT": 20, "SOURCE_CHANGED": 6, "AUTO_RELEASED": 4},
            "held_by_other_approval": 0, "held_until": None,
        }
        db.commit()
        body = auto.status(db, now=now)
    progress = body["progress"]
    assert [(row["code"], row["group"]) for row in progress["skipped_by_reason"]] == [
        ("CNIC_CONFLICT", "HR"), ("SOURCE_CHANGED", "WAIT")]
    assert progress["skipped_total"] == 26 and progress["needs_review"] == 5
    assert body["backlog"]["remaining_estimate"] == 70
    assert not any(row["reason"] == "Source Changed" for row in progress["skipped_by_reason"])


def test_the_conflict_sentence_follows_the_hr_setting(backend, monkeypatch):
    sessions = backend
    (event_id,) = unknown_punches(sessions, 1)
    Release(monkeypatch, plan={event_id: skipped("CNIC_CONFLICT")})
    now = utc_now()
    assert step(sessions, now) == "BATCH"
    row = count(sessions, now)["progress"]["skipped_by_reason"][0]
    assert row["group"] == "HR" and "tick that HR confirmed" in row["reason"]
    with sessions() as db:
        assert auto.status(db, now=now)["hr_confirmed_release_allowed"] is True
    monkeypatch.setattr(settings, "direct_ords_hr_confirmed_release_allowed", False)
    with sessions() as db:
        body = auto.status(db, now=now)
        row = body["progress"]["skipped_by_reason"][0]
    assert row["group"] == "HR" and row["reason"] == hold_reasons.CNIC_CONFLICT_NOT_SENDABLE
    assert "cannot be sent from ADD" in row["reason"]
    # The screens are told, so they do not send the operator to a tick that is not offered.
    assert body["hr_confirmed_release_allowed"] is False


# Groups and sentences ----------------------------------------------------------------------


CONTRACT_GROUPS = {
    "DECIDE": {"CNIC_CHOICE_REQUIRED", "PUNCH_TIME_CNIC_HELD_BY_OTHER"},
    "HR": {"CNIC_CONFLICT"},
    "FIX": {"IDENTITY_CONFLICT_UNRESOLVED", "CNIC_MISSING", "UNKNOWN_USER"},
    "WAIT": {
        "SOURCE_CHANGED", "CNIC_CHOICE_STALE", "AUTO_RELEASE_PENDING", "ALREADY_DELIVERING",
        "TERMINAL_NEWEST_RECORD_UNCONFIRMED", "PUNCH_TIME_CNIC_DIFFERS",
    },
    "NEVER": {"CLOCK_INVALID", "TIME_IMPOSSIBLE", "INVALID_EVENT_UID"},
    "DONE": {"SUPERSEDED", "AUTO_RELEASED", "ALREADY_CONFIRMED"},
}


def test_every_code_belongs_to_the_group_the_contract_gives_it():
    for group, codes in CONTRACT_GROUPS.items():
        assert set(hold_reasons.codes_in(group)) == codes
        assert {hold_reasons.group_of(code) for code in codes} == {group}
    named = set().union(*CONTRACT_GROUPS.values())
    # Everything else needs a technical check, known to this module or not.
    assert {hold_reasons.GROUP_OF[code] for code in set(hold_reasons.GROUP_OF) - named} == {"TECH"}
    for code in ("PREVIOUS_POST_UNCERTAIN", "PUNCH_TIME_RECORDS_TOO_MANY", "PUNCH_TIME_CNIC_UNREADABLE",
                 "PUNCH_TIME_NAME_MISSING", "SOURCE_MISSING", "CHECK_FAILED", "STILL_WAITING", "ORACLE_REJECTED",
                 "A_CODE_FROM_NEXT_YEAR", "", None):
        assert hold_reasons.group_of(code) == "TECH"
    assert hold_reasons.GROUP_ORDER == ("DECIDE", "HR", "FIX", "TECH", "NEVER", "WAIT")


def test_every_code_the_send_checks_can_give_has_a_plain_sentence():
    known = set(hold_reasons.GROUP_OF) | set(direct.REASONS) | {
        "INVALID_EVENT_UID", "SOURCE_CHANGED", "SOURCE_MISSING", "ALREADY_CONFIRMED", "ALREADY_DELIVERING",
        "UNKNOWN_USER", "CNIC_MISSING", "TERMINAL_NEWEST_RECORD_UNCONFIRMED",
    }
    assert known == set(hold_reasons.SENTENCES) == set(hold_reasons.GROUP_OF)
    sentences = [hold_reasons.sentence(code) for code in sorted(known)] + [
        hold_reasons.sentence(None), hold_reasons.sentence(""), hold_reasons.sentence("A_CODE_FROM_NEXT_YEAR"),
        hold_reasons.CNIC_CONFLICT_NOT_SENDABLE,
    ]
    for code, text in zip(sorted(known), sentences):
        assert text != code.replace("_", " ").title()
    for text in sentences:
        # A sentence for an office user: no code, no programmer's words.
        assert text.endswith(".") and "_" not in text and text[0].isupper()
        assert not any(word in text for word in ("UID", "terminal", "snapshot", "evidence", "digest", "quarantin"))
    assert hold_reasons.sentence("A_CODE_FROM_NEXT_YEAR") == hold_reasons.UNKNOWN_SENTENCE
    assert hold_reasons.sentence(None) == hold_reasons.NO_REASON_SENTENCE
    # The stored text of a run item is a separate thing and stays as it was.
    assert direct._reason("SOURCE_CHANGED") == "Source Changed"
