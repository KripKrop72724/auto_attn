"""A database that is only busy is answered in words, not with a bare 500."""
from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from zk_add import provisioning_api, web

READ = "ADD is busy at the moment. Try again in a few seconds."
ACTION = "ADD was busy and did not finish this. Look at the page, then press again in a few seconds."


class Fault(Exception):
    def __init__(self, sqlstate: str) -> None:
        super().__init__('canceling statement due to lock timeout\nCONTEXT:  while locking a row of "add_audit_events"')
        self.sqlstate = sqlstate


def _broken(sqlstate: str):
    def broken():
        raise OperationalError("UPDATE people SET cnic=%(cnic)s", {"cnic": "SECRET-VALUE"}, Fault(sqlstate))
    return broken


@pytest.fixture
def client(monkeypatch):
    before = dict(web.app.dependency_overrides)
    yield TestClient(web.app, raise_server_exceptions=False)
    web.app.dependency_overrides.clear()
    web.app.dependency_overrides.update(before)


def _ask(client, method: str, path: str, sqlstate: str):
    web.app.dependency_overrides[web.get_db] = _broken(sqlstate)
    return client.request(method, path, json=None if method == "GET" else {})


def test_a_page_that_could_not_be_read_says_that_add_is_busy(client, caplog):
    with caplog.at_level(logging.WARNING, logger="zk_add.web"):
        answer = _ask(client, "GET", "/api/v1/devices", "55P03")
    assert (answer.status_code, answer.json()) == (503, {"detail": READ})
    assert answer.headers["retry-after"] == "5"
    assert answer.headers["cache-control"] == "no-store" and answer.headers["x-request-id"]
    line = next(record.getMessage() for record in caplog.records if "ADD busy" in record.getMessage())
    assert "path=/api/v1/devices" in line and "add_audit_events" in line and "\n" not in line
    assert not any(secret in caplog.text for secret in ("SECRET-VALUE", "UPDATE people"))


@pytest.mark.parametrize("sqlstate", ["55P03", "57014"])
def test_an_action_says_that_it_was_not_finished(client, sqlstate):
    answer = _ask(client, "POST", "/api/v1/reconciliations/x/pause", sqlstate)
    assert (answer.status_code, answer.json()) == (503, {"detail": ACTION})


@pytest.mark.parametrize(("path", "sqlstate"), [
    ("/api/v1/devices", "08006"),      # the database is gone, not busy
    ("/device/v1/commands", "55P03"),  # the link boxes keep today's answer
    ("/health/ready", "55P03"),
])
def test_everything_else_stays_an_error(client, path, sqlstate):
    assert _ask(client, "GET", path, sqlstate).status_code == 500


def test_the_installer_app_keeps_its_error_and_the_setup_page_gets_the_words(client, monkeypatch):
    monkeypatch.setattr(provisioning_api, "SessionLocal", _broken("55P03"))
    client.cookies.set("x", "y")
    assert client.get("/api/v1/installer/bundles").status_code == 500
    answer = client.get("/api/v1/provisioning/sessions")
    assert (answer.status_code, answer.json()) == (503, {"detail": READ})


def test_the_installer_app_keeps_its_error_when_it_signs_in(client):
    web.app.dependency_overrides[web.get_db] = _broken("55P03")
    name = {"User-Agent": "StateLifeDeviceInstaller/1.2.0"}
    assert client.get("/api/v1/auth/session", headers=name).status_code == 500
    assert client.get("/api/v1/auth/session").status_code == 503
