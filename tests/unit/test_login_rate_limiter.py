"""The sign-in pause after five wrong passwords: two minutes, then a fresh count."""
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from zk_add import security, web
from zk_add.db import Base, create_database_engine
from zk_add.models import AdminSession, AuditChainHead, AuditEvent
from zk_add.security import LoginRateLimiter
from zk_add.settings import settings

NAME = "synthetic-admin"


@pytest.fixture
def clock(monkeypatch):
    class Clock:
        now = 1_000.0

    monkeypatch.setattr(security.time, "monotonic", lambda: Clock.now)
    return Clock


def _five_wrong(limiter, key="k"):
    for _ in range(5):
        assert limiter.allow(key)
        limiter.fail(key)


def test_the_wait_is_the_whole_penalty(clock):
    limiter = LoginRateLimiter(lock_seconds=120)
    _five_wrong(limiter)
    assert limiter.allow("k") is False
    assert limiter.wait_minutes("k") == 2
    clock.now += 61
    assert limiter.allow("k") is False and limiter.wait_minutes("k") == 1
    clock.now += 60
    # The five old tries no longer count, although they are only two minutes old.
    assert limiter.allow("k") is True
    for _ in range(4):
        limiter.fail("k")
    assert limiter.allow("k") is True
    limiter.fail("k")
    assert limiter.allow("k") is False


def test_a_longer_lock_stays_as_long_as_it_was(clock):
    limiter = LoginRateLimiter(attempts=3, window_seconds=300, lock_seconds=900)
    for _ in range(3):
        limiter.fail("reveal")
    clock.now += 899
    assert limiter.allow("reveal") is False
    clock.now += 2
    assert limiter.allow("reveal") is True


@pytest.fixture
def sign_in(tmp_path, monkeypatch):
    """The real sign-in route on its own database, with a made-up name and password."""
    engine = create_database_engine(f"sqlite:///{tmp_path / 'auth.db'}")
    Base.metadata.create_all(engine, tables=[
        AdminSession.__table__, AuditEvent.__table__, AuditChainHead.__table__])
    sessions = sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)
    monkeypatch.setattr(web, "SessionLocal", sessions)
    monkeypatch.setattr(web, "login_rate_limiter", LoginRateLimiter(lock_seconds=security.login_rate_limiter.lock_seconds))
    monkeypatch.setattr(settings, "admin_username", NAME)
    monkeypatch.setattr(web, "verify_admin_password", lambda name, word: name == NAME and word == "right")
    previous = web.app.dependency_overrides.copy()
    web.app.dependency_overrides.clear()
    client = TestClient(web.app)

    def post(name, word):
        return client.post("/api/v1/auth/login", json={"username": name, "password": word})

    def history():
        with sessions() as db:
            return db.scalars(select(AuditEvent).order_by(AuditEvent.id)).all()

    yield post, history
    web.app.dependency_overrides.update(previous)
    engine.dispose()


def test_the_page_says_how_long_to_wait(sign_in, clock):
    post, history = sign_in
    assert [post(NAME, "wrong").status_code for _ in range(5)] == [401] * 5
    refused = post(NAME, "right")
    assert refused.status_code == 429
    assert refused.json()["detail"] == "Too many wrong passwords. Wait 2 minutes, then try again."
    clock.now += 70
    assert post(NAME, "right").json()["detail"] == "Too many wrong passwords. Wait 1 minute, then try again."
    clock.now += 51
    assert post(NAME, "right").status_code == 200
    # Each wrong password is in the history; the refused tries in between are not.
    assert [row.outcome for row in history()] == ["FAILED"] * 5 + ["SUCCESS"]


def test_a_wrong_password_is_kept_in_the_history_but_an_unknown_name_is_not(sign_in):
    post, history = sign_in
    assert post(NAME, "wrong").status_code == 401
    # Any other name may be a password typed into the wrong box: never stored.
    other = post("typed-into-the-wrong-box", "x")
    assert other.status_code == 401 and other.json()["detail"] == "Invalid username or password."
    assert post(NAME, "right").status_code == 200
    rows = history()
    assert [(row.action, row.outcome, row.actor) for row in rows] == [
        ("ADMIN_LOGIN", "FAILED", NAME), ("ADMIN_LOGIN", "SUCCESS", NAME)]
    assert rows[0].ip_address and rows[0].created_at
    # The chain that protects the history is unbroken.
    assert rows[0].previous_hash is None and rows[1].previous_hash == rows[0].row_hash
