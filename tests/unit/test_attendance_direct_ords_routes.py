"""Send to ORDS by hand: the run list without the releaser's runs, and a busy ADD.

11 Dec 2026: the automatic release saves a run every few seconds, so a
person's own sends were never among the ten newest runs; and a send whose
approval met the worker's delivery lock failed with a server error instead of
the "busy, try again" the one-click release already answers.
"""

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import select
from sqlalchemy.exc import OperationalError

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_release_safety import held_event
from test_attendance_repair import repair_store as repair_store  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_unknown_auto_release as auto
from zk_add.models import (
    AttendanceEvent,
    AttendanceRecoveryItem as Item,
    AttendanceRecoveryJob as Job,
)
from zk_add.security import ADMIN_COOKIE, create_admin_session, hash_admin_password
from zk_add.settings import settings
from zk_add.web import app, get_db

PASSWORD = "direct-ords-routes-test-password"
URL = "/api/v2/attendance-direct-ords"


@pytest.fixture()
def client(store, monkeypatch):
    sessions, _connector_id, _uid = store
    monkeypatch.setattr(settings, "admin_username", "StateHealthAdmin")
    monkeypatch.setattr(settings, "admin_password_hash", hash_admin_password(PASSWORD))
    monkeypatch.setattr(settings, "admin_cookie_secure", False)
    monkeypatch.setattr(settings, "unknown_identity_auto_release_allowed", True)
    db = sessions()
    raw_session, admin = create_admin_session(
        db, username="StateHealthAdmin", ip_address="127.0.0.1", user_agent="pytest",
    )
    db.commit()
    app.dependency_overrides[get_db] = lambda: db
    http = TestClient(app)
    http.cookies.set(ADMIN_COOKIE, raw_session)
    yield sessions, db, http, {"X-CSRF-Token": admin.csrf_token}
    app.dependency_overrides.clear()
    db.close()


def second_punch(sessions, event_id) -> int:
    with sessions() as db:
        first = db.get(AttendanceEvent, event_id)
        columns = [c.key for c in AttendanceEvent.__table__.columns if c.key not in {"id", "event_uid"}]
        copy = AttendanceEvent(**{key: getattr(first, key) for key in columns})
        copy.event_uid = "b" * 64
        db.add(copy)
        db.commit()
        return copy.id


def send_body(db, event_id, key):
    row = direct.preview(db, [event_id])["rows"][0]
    return {
        "event_ids": [event_id], "reason": "Checked with the branch", "password": PASSWORD,
        "idempotency_key": key,
        "cnic_choices": [{"event_id": event_id, "choice": "CURRENT", "evidence_digest": row["evidence_digest"]}],
        "send_now_event_ids": [event_id],
    }


def test_the_run_list_can_leave_out_the_automatic_releases_runs(client):
    sessions, db, http, headers = client
    by_hand = held_event(sessions)
    automatic = second_punch(sessions, by_hand)
    sent = http.post(URL, json=send_body(db, by_hand, "routes-by-hand-0001"), headers=headers)  # gitleaks:allow -- test idempotency key, not a secret
    assert sent.status_code == 202, sent.text
    db.commit()
    assert auto.tick() == "BATCH"
    with sessions() as other:
        jobs = other.scalars(select(Job).order_by(Job.id)).all()
        assert [job.actor for job in jobs] == ["StateHealthAdmin", auto.AUTO_ACTOR]
        assert other.scalar(select(Item).where(Item.job_id == jobs[1].id)).attendance_event_id == automatic
    every = http.get(URL).json()["rows"]
    assert [row["actor"] for row in every] == [auto.AUTO_ACTOR, "StateHealthAdmin"]  # newest first, as before
    assert [row["actor"] for row in http.get(URL, params={"exclude_automatic": "false"}).json()["rows"]] == [
        auto.AUTO_ACTOR, "StateHealthAdmin"]
    own = http.get(URL, params={"exclude_automatic": "true"}).json()["rows"]
    assert [row["job_id"] for row in own] == [sent.json()["job_id"]]
    # The limit applies to what is listed, so a person's run is not pushed out.
    assert [row["actor"] for row in http.get(URL, params={"limit": 1}).json()["rows"]] == [auto.AUTO_ACTOR]
    assert [row["actor"] for row in http.get(URL, params={"limit": 1, "exclude_automatic": "true"}).json()[
        "rows"]] == ["StateHealthAdmin"]
    assert http.get(URL, params={"exclude_automatic": "maybe"}).status_code == 422


class _LockTimeout(Exception):
    sqlstate = "55P03"


class _Broken(Exception):
    sqlstate = "42703"


def test_a_busy_add_answers_503_and_the_same_request_goes_through_later(client, monkeypatch):
    sessions, db, http, headers = client
    event_id = held_event(sessions)
    body = send_body(db, event_id, "routes-busy-0001")  # gitleaks:allow -- test idempotency key, not a secret
    real = direct.create

    def busy(*_args, **_kwargs):
        # The worker's release tick held the delivery lock past the wait.
        raise OperationalError("SELECT ... FOR UPDATE", {}, _LockTimeout("canceling statement due to lock timeout"))

    monkeypatch.setattr(direct, "create", busy)
    response = http.post(URL, json=body, headers=headers)
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "ADD_BUSY"
    assert "try again" in response.json()["detail"]["message"]
    assert response.headers["Retry-After"] == "5"
    db.rollback()
    assert db.scalar(select(Job)) is None and db.scalar(select(Item)) is None
    monkeypatch.setattr(direct, "create", real)
    retry = http.post(URL, json=body, headers=headers)
    assert retry.status_code == 202, retry.text
    assert retry.json()["ready"] == 1
    db.commit()
    # A lost answer: the same key returns the saved run, nothing is approved twice.
    again = http.post(URL, json=body, headers=headers)
    assert again.status_code == 202 and again.json()["job_id"] == retry.json()["job_id"]
    assert len(db.scalars(select(Job)).all()) == 1


def test_a_broken_database_is_not_reported_as_busy(client, monkeypatch):
    sessions, db, http, headers = client
    event_id = held_event(sessions)
    body = send_body(db, event_id, "routes-broken-0001")  # gitleaks:allow -- test idempotency key, not a secret

    def broken(*_args, **_kwargs):
        raise OperationalError("SELECT missing_column", {}, _Broken("column does not exist"))

    monkeypatch.setattr(direct, "create", broken)
    with pytest.raises(OperationalError):
        http.post(URL, json=body, headers=headers)


def test_the_password_is_checked_before_a_busy_add_is_reported(client, monkeypatch):
    sessions, db, http, headers = client
    event_id = held_event(sessions)
    body = send_body(db, event_id, "routes-busy-0002")  # gitleaks:allow -- test idempotency key, not a secret

    def busy(*_args, **_kwargs):
        raise OperationalError("SELECT ... FOR UPDATE", {}, _LockTimeout("lock timeout"))

    monkeypatch.setattr(direct, "create", busy)
    assert http.post(URL, json={**body, "password": "wrong"}, headers=headers).status_code == 403
    assert http.post(URL, json=body).status_code == 403  # no CSRF token


def test_preview_rows_say_how_the_saved_name_compares(client):
    sessions, db, http, _headers = client
    event_id = held_event(sessions)
    expected = {None: None, "Correct Name": "SAME", "correctname": "SAME", "Correct Na": "SHORTER",
                "Someone Else": "DIFFERENT"}
    for saved, answer in expected.items():
        with sessions() as other:
            other.get(AttendanceEvent, event_id).display_name = saved
            other.commit()
        db.expire_all()
        row = http.post(f"{URL}/preview", json={"event_ids": [event_id]}).json()["rows"][0]
        assert row["name_check"] == answer
        assert ("NAME_DIFFERS" in row["evidence_signals"]) is (answer == "DIFFERENT")
        hint = http.get("/api/v1/attendance").json()["rows"][0]["direct_ords_identity"]
        assert hint["current_name"] == "Correct Name" and hint["hr_confirmation_required"] is False
