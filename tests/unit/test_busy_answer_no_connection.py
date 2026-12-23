"""When every database connection is in use, ADD says that it is busy, not a bare 500."""
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import QueuePool

from test_busy_answer import ACTION, READ
from zk_add import provisioning_api, web


@pytest.fixture
def client(monkeypatch):
    """The one connection there is stays in use, as when many pages ask at the same moment."""
    engine = create_engine("sqlite://", poolclass=QueuePool, pool_size=1, max_overflow=0, pool_timeout=0.05)

    def no_connection_left():
        with Session(engine) as session:
            session.connection()
            yield session

    before = dict(web.app.dependency_overrides)
    web.app.dependency_overrides[web.get_db] = no_connection_left
    monkeypatch.setattr(provisioning_api, "SessionLocal", sessionmaker(bind=engine))
    with engine.connect():
        yield TestClient(web.app, raise_server_exceptions=False, cookies={web.ADMIN_COOKIE: "x"})
    web.app.dependency_overrides.clear()
    web.app.dependency_overrides.update(before)
    engine.dispose()


@pytest.mark.parametrize(("method", "path", "words"), [
    ("GET", "/api/v1/devices", READ),
    ("POST", "/api/v1/reconciliations/x/pause", ACTION),
])
def test_a_page_gets_the_words(client, method, path, words):
    answer = client.request(method, path, json=None if method == "GET" else {})
    assert (answer.status_code, answer.json()) == (503, {"detail": words})
    assert answer.headers["retry-after"] == "5"


@pytest.mark.parametrize("path", ["/device/v1/commands", "/api/v1/installer/bundles"])
def test_the_boards_and_the_installer_app_keep_their_error(client, path):
    assert client.get(path).status_code == 500
