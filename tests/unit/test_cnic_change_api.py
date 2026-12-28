"""CNIC change: the administrator routes (docs/cnic-change.md, "API").

The Oracle side is the in-process ``FakeOracle`` of test_cnic_change.py. No
test can reach a real ORDS host, and every CNIC and password is synthetic.
"""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace

from fastapi.testclient import TestClient
import httpx
import pytest
from sqlalchemy import func, select

from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    D,
    GROUP_KEYS,
    JOB_KEYS,
    OTHER_SERIAL,
    PASSWORD,
    FakeOracle,
    drain,
    forget_other_tests,
    make_connector,
    person,
    punch,
    snapshot,
    start,
    step,
    user_of,
)
from test_device_health import admin_client
from zk_add import cnic_change as cc
from zk_add import cnic_change_api
from zk_add.crypto import cnic_lookup, decrypt_json, format_cnic, mask_cnic
from zk_add.models import AuditEvent, CnicChangeItem as Item, CnicChangeJob as Job, DeviceCommand
from zk_add.security import hash_admin_password
from zk_add.service import apply_command_update
from zk_add.settings import settings
from zk_add.time_utils import utc_now
from zk_add.web import app, get_db


ADMIN_PASSWORD = "synthetic-admin-password"
ROOT = "/api/v2/cnic-changes"
PREVIEW_KEYS = {
    "current_cnic_masked", "new_cnic_masked", "punches", "oracle_ready", "new_cnic_in_hr",
    "old_cnic_in_hr", "new_cnic_taken_by", "other_devices", "elsewhere", "active_job",
}


# --------------------------------------------------------------------------
# Fixtures and helpers
# --------------------------------------------------------------------------


@contextmanager
def signed_in(sessions, monkeypatch, *, on_request=None):
    """A signed-in administrator, the in-process Oracle and the browser events sent.

    ``sessions`` makes the database sessions (SQLite here, PostgreSQL in
    test_cnic_change_postgres.py). ``on_request`` is run on each request's
    session before the route.
    """
    monkeypatch.setattr(settings, "admin_username", ADMIN)
    monkeypatch.setattr(settings, "admin_password_hash", hash_admin_password(ADMIN_PASSWORD))
    monkeypatch.setattr(settings, "admin_cookie_secure", False)
    oracle = FakeOracle()
    monkeypatch.setattr(cnic_change_api, "ORACLE_TRANSPORT", oracle.transport)
    monkeypatch.setattr(cnic_change_api, "_oracle_gave_up_at", None)
    published: list[tuple[str, dict]] = []

    async def publish(kind, data):
        published.append((kind, data))

    monkeypatch.setattr(cnic_change_api.browser_events, "publish", publish)
    forget_other_tests()  # Start with nothing kept from another test.

    def request_session():
        # As in production: every request has its own session, committed at its end.
        session = sessions()
        try:
            if on_request is not None:
                on_request(session)
            yield session
            session.commit()
        except Exception:
            session.rollback()
            raise
        finally:
            session.close()

    try:
        with sessions() as db:
            client, headers = admin_client(db)
            app.dependency_overrides[get_db] = request_session
            yield SimpleNamespace(
                db=db, client=client, headers=headers, oracle=oracle, published=published,
                sessions=sessions,
            )
    finally:
        app.dependency_overrides.clear()
        forget_other_tests()


@pytest.fixture()
def api(store, monkeypatch):
    with signed_in(store, monkeypatch) as namespace:
        yield namespace


def user_url(connector, user) -> str:
    return f"/api/v2/devices/{connector.connector_id}/users/{user.user_key}"


def key(name: str) -> str:
    return f"api-test-{name}"


def act(api, job, route: str, name: str | None = None, **body):
    """POST one operator action (decision, pause, resume, retry) for a change."""
    return api.client.post(
        f"{ROOT}/{job.job_id}/{route}",
        json={"idempotency_key": key(name or route), **body},
        headers=api.headers,
    )


def saved(api, job) -> Job:
    """The change as the database has it now."""
    api.db.expire_all()
    return api.db.get(Job, job.id)


def refused(response, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    detail = response.json()["detail"]
    assert detail["code"] == code and detail["message"] and "_" not in detail["message"]
    return detail


def job_count(db) -> int:
    return db.scalar(select(func.count(Job.id)))


def audit_rows(db, action: str) -> list[AuditEvent]:
    return db.scalars(select(AuditEvent).where(AuditEvent.action == action).order_by(AuditEvent.id)).all()


def every_route(job_id: str = "no-such-change", connector_id: str = "no-device", user_key: str = "no-user"):
    """(method, URL, body) of every CNIC change route."""
    user = f"/api/v2/devices/{connector_id}/users/{user_key}"
    idempotent = {"idempotency_key": key("every-route")}
    return [
        ("POST", f"{user}/cnic-change-preview", {"cnic": B}),
        ("GET", ROOT, None),
        ("GET", f"{ROOT}/summary", None),
        ("GET", f"{ROOT}/{job_id}", None),
        ("POST", f"{ROOT}/{job_id}/decision", {"action": "UPDATE", "from_date": None, **idempotent}),
        ("POST", f"{ROOT}/{job_id}/pause", idempotent),
        ("POST", f"{ROOT}/{job_id}/resume", idempotent),
        ("POST", f"{ROOT}/{job_id}/retry", idempotent),
        ("GET", f"{user}/past-cnics", None),
        ("POST", f"{user}/past-cnics/lookup", {"cnic": A}),
        ("POST", f"{user}/cnic-changes", {"group_token": "1." + "0" * 64, "from_date": None, **idempotent}),
    ]


# --------------------------------------------------------------------------
# Sign-in and CSRF
# --------------------------------------------------------------------------


def test_the_routes_of_the_contract_are_the_routes_served():
    served = {
        (method, route.path)
        for route in app.routes
        if "cnic" in route.path
        for method in route.methods
    }
    assert served == {
        ("POST", "/api/v2/devices/{connector_id}/users/{user_key}/cnic-change-preview"),
        ("GET", "/api/v2/cnic-changes"),
        ("GET", "/api/v2/cnic-changes/summary"),
        ("GET", "/api/v2/cnic-changes/{job_id}"),
        ("POST", "/api/v2/cnic-changes/{job_id}/decision"),
        ("POST", "/api/v2/cnic-changes/{job_id}/pause"),
        ("POST", "/api/v2/cnic-changes/{job_id}/resume"),
        ("POST", "/api/v2/cnic-changes/{job_id}/retry"),
        ("GET", "/api/v2/devices/{connector_id}/users/{user_key}/past-cnics"),
        ("POST", "/api/v2/devices/{connector_id}/users/{user_key}/past-cnics/lookup"),
        ("POST", "/api/v2/devices/{connector_id}/users/{user_key}/cnic-changes"),
    }
    assert len(every_route()) == len(served)
    # A CNIC is never part of a URL: no route takes one as a path or query value.
    spec = app.openapi()["paths"]
    for _method, path in served:
        for operation in spec[path].values():
            assert not any("cnic" in row["name"].lower() for row in operation.get("parameters", []))


def test_every_route_needs_an_administrator_session(api):
    _connector, user, job, _events = start(api.db, decision="PENDING")
    connector = _connector
    stranger = TestClient(app)  # No session cookie.
    for method, url, body in every_route(job.job_id, connector.connector_id, user.user_key):
        response = stranger.request(method, url, json=body, headers=api.headers)
        assert response.status_code == 401, (method, url, response.text)
    api.db.expire_all()
    assert api.db.get(Job, job.id).status == "AWAITING_DECISION" and job_count(api.db) == 1
    assert not api.oracle.requests and not api.published


def test_every_post_needs_the_csrf_token(api):
    connector, user, job, _events = start(api.db, decision="PENDING")
    for method, url, body in every_route(job.job_id, connector.connector_id, user.user_key):
        if method == "GET":
            assert api.client.get(url).status_code == 200, url  # Reading needs no token.
            continue
        for headers in ({}, {"X-CSRF-Token": "not-the-token"}):
            response = api.client.post(url, json=body, headers=headers)
            assert response.status_code == 403, (url, response.text)
            assert response.json()["detail"] == "Invalid CSRF token."
    api.db.expire_all()
    assert api.db.get(Job, job.id).status == "AWAITING_DECISION" and job_count(api.db) == 1
    assert not api.oracle.calls("preview") and not api.published
    assert not audit_rows(api.db, "CNIC_CHANGE_DECIDED")


def test_every_action_needs_an_idempotency_key(api):
    connector, user, job, _events = start(api.db, decision="PENDING")
    for method, url, body in every_route(job.job_id, connector.connector_id, user.user_key):
        if method == "GET" or "idempotency_key" not in body:
            continue
        for bad in ({}, {"idempotency_key": "short"}):
            sent = {name: value for name, value in body.items() if name != "idempotency_key"} | bad
            assert api.client.post(url, json=sent, headers=api.headers).status_code == 422, url
    api.db.expire_all()
    assert api.db.get(Job, job.id).status == "AWAITING_DECISION"


# --------------------------------------------------------------------------
# The edit dialog preview
# --------------------------------------------------------------------------


def preview(api, connector, user, cnic: str = B):
    return api.client.post(
        f"{user_url(connector, user)}/cnic-change-preview", json={"cnic": cnic}, headers=api.headers
    )


def person_with_punches(api):
    """A person with CNIC A on two machines, and three punches on the first."""
    db = api.db
    connector = make_connector(db)
    other = make_connector(db, mac="e0:72:a1:00:00:61", zone="LF-ZONE-DIR-05", serial=OTHER_SERIAL)
    for board in (connector, other):
        snapshot(db, board, [person(A)])
    first = punch(db, connector, when=datetime(2026, 10, 1, 4, tzinfo=timezone.utc))
    punch(db, connector, when=datetime(2026, 11, 1, 4, tzinfo=timezone.utc))
    last = punch(db, connector, status="PENDING", when=datetime(2026, 12, 1, 4, tzinfo=timezone.utc))
    punch(db, connector, cnic=C)
    db.commit()
    return connector, other, user_of(db, connector), first, last


def test_the_preview_counts_the_punches_and_asks_oracle(api):
    connector, other, user, first, last = person_with_punches(api)
    api.oracle.hr.add(B)
    response = preview(api, connector, user, "35202-2222222-2")  # As typed, with dashes.
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == PREVIEW_KEYS
    # Both CNICs are shown in full, as written.
    assert body["current_cnic_masked"] == format_cnic(A) == "35202-1111111-1"
    assert body["new_cnic_masked"] == format_cnic(B)
    assert body["punches"] == {
        "total": 3, "in_oracle": 2,
        "first_at": "2026-10-01T04:00:00+00:00", "last_at": "2026-12-01T04:00:00+00:00",
    }
    assert body["oracle_ready"] is True
    assert body["new_cnic_in_hr"] is True and body["old_cnic_in_hr"] is False
    assert body["other_devices"] == [
        {"connector_id": other.connector_id, "device_name": "LF-ZONE-DIR-05"}
    ]
    assert body["active_job"] is None
    # The CNICs went to Oracle in a POST body, with the dashboard's own sign-in.
    method, _name, sent, headers = next(row for row in api.oracle.requests if row[1] == "preview")
    assert method == "POST" and sent == {"contract_version": "1", "old_cnic": A, "new_cnic": B}
    assert headers["x-api-password"] == PASSWORD
    # Nothing was changed, and nothing was told to the browsers.
    assert job_count(api.db) == 0 and not api.published
    # Never a lookup hash or the Oracle password.
    for secret in (cnic_lookup(A), cnic_lookup(B), PASSWORD):
        assert secret not in response.text


def test_the_preview_shows_the_change_that_is_still_under_way(api):
    connector, _user, job, _events = start(api.db, punches=2)
    user = user_of(api.db, connector)
    body = preview(api, connector, user, C).json()
    assert set(body["active_job"]) == JOB_KEYS and body["active_job"]["job_id"] == job.job_id
    assert body["current_cnic_masked"] == format_cnic(B)
    assert body["punches"]["total"] == 0  # The punches are still under the CNIC before this one.


def test_the_preview_refuses_what_cannot_be_a_change(api):
    connector, _other, user, _first, _last = person_with_punches(api)
    refused(preview(api, connector, user, A), 409, "CNIC_UNCHANGED")
    for bad in ("12345", "35202-2222222", "not a cnic", "1" * 14):
        refused(preview(api, connector, user, bad), 422, "CNIC_INVALID")
    assert preview(api, connector, user, "").status_code == 422
    too_long = preview(api, connector, user, "9" * 41)
    assert too_long.status_code == 422 and "9" * 13 not in too_long.text  # Not echoed back.
    missing = api.client.post(
        f"/api/v2/devices/{connector.connector_id}/users/no-such-user/cnic-change-preview",
        json={"cnic": B}, headers=api.headers,
    )
    refused(missing, 404, "CNIC_CHANGE_USER_NOT_FOUND")
    nowhere = api.client.post(
        f"/api/v2/devices/no-such-device/users/{user.user_key}/cnic-change-preview",
        json={"cnic": B}, headers=api.headers,
    )
    assert nowhere.status_code == 404
    assert not api.oracle.requests  # Oracle is not asked about a refused request.


def test_a_person_without_a_cnic_has_nothing_to_correct(api):
    connector = make_connector(api.db)
    snapshot(api.db, connector, [person(None)])
    api.db.commit()
    body = preview(api, connector, user_of(api.db, connector)).json()
    assert body["current_cnic_masked"] is None and body["punches"]["total"] == 0
    assert body["new_cnic_in_hr"] is None and body["old_cnic_in_hr"] is None
    assert not api.oracle.calls("preview")


@pytest.mark.parametrize("fault,ready", [
    ("not-installed", False),
    ("sign-in-refused", False),
    ("unreachable", False),
    ("preview-fails", True),
    ("preview-unreadable", True),
    ("switched-off", False),
    ("not-configured", False),
])
def test_the_preview_still_answers_when_oracle_cannot_be_asked(api, monkeypatch, fault, ready):
    connector, _other, user, _first, _last = person_with_punches(api)
    oracle = api.oracle
    if fault == "not-installed":
        oracle.capability_answer = httpx.Response(404)
    elif fault == "sign-in-refused":
        oracle.capability_answer = httpx.Response(401)
    elif fault == "unreachable":
        oracle.capability_answer = httpx.ConnectError(f"cannot reach {A}")
    elif fault in {"preview-fails", "preview-unreadable"}:
        answer = httpx.Response(500, text=f"ORA near {A}") if fault == "preview-fails" else httpx.Response(200, text="<html>")
        real = oracle.__class__.__call__

        def broken(self, request):
            if request.url.path.endswith("/preview"):
                self.requests.append((request.method, "preview", None, dict(request.headers)))
                return answer
            return real(self, request)

        monkeypatch.setattr(oracle.__class__, "__call__", broken)
    elif fault == "switched-off":
        monkeypatch.setattr(settings, "cnic_change_enabled", False)
    else:
        monkeypatch.setattr(settings, "attendance_repair_ords_password", None)
    response = preview(api, connector, user)
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == PREVIEW_KEYS and body["punches"]["total"] == 3
    assert body["new_cnic_in_hr"] is None and body["old_cnic_in_hr"] is None
    assert body["oracle_ready"] is ready
    # The dashboard's own CNICs are shown in full even when Oracle cannot be
    # asked; Oracle's error text (which names A in plain digits) is not passed on.
    assert body["current_cnic_masked"] == format_cnic(A)
    assert body["new_cnic_masked"] == format_cnic(B)
    assert A not in response.text
    if fault in {"switched-off", "not-configured"}:
        assert not oracle.requests


def test_the_preview_does_not_wait_long_for_an_oracle_that_never_answers(api, monkeypatch):
    connector, _other, user, _first, _last = person_with_punches(api)
    asked: list[str] = []

    async def silent(request: httpx.Request) -> httpx.Response:
        asked.append(request.url.path.rsplit("/", 1)[-1])
        await asyncio.sleep(60)
        return httpx.Response(200, json={})

    monkeypatch.setattr(cnic_change_api, "ORACLE_TRANSPORT", httpx.MockTransport(silent))
    monkeypatch.setattr(cnic_change_api, "ORACLE_ANSWER_SECONDS", 0.05)
    started = utc_now()
    body = preview(api, connector, user).json()
    assert utc_now() - started < timedelta(seconds=10)
    assert body["punches"]["total"] == 3 and body["oracle_ready"] is False
    assert body["new_cnic_in_hr"] is None and asked == ["capabilities"]
    # For a while Oracle is not asked again: the next answers come at once.
    assert preview(api, connector, user, C).json()["new_cnic_in_hr"] is None
    assert api.client.get(f"{ROOT}/summary").json()["oracle"]["ready"] is None
    assert asked == ["capabilities"]
    # The pause ends; Oracle answers again.
    monkeypatch.setattr(cnic_change_api, "ORACLE_PAUSE_SECONDS", 0.0)
    monkeypatch.setattr(cnic_change_api, "ORACLE_TRANSPORT", api.oracle.transport)
    assert preview(api, connector, user).json()["oracle_ready"] is True


# --------------------------------------------------------------------------
# PATCH user: the choice travels with the edit
# --------------------------------------------------------------------------


def patch_user(api, connector, user, name: str = "edit", **changes):
    return api.client.patch(
        user_url(connector, user),
        json={
            "expected_version": user.row_version, "idempotency_key": key(name),
            "password": ADMIN_PASSWORD, **changes,
        },
        headers=api.headers,
    )


def device_confirms(api, connector, response) -> DeviceCommand:
    """The terminal reports that the user update worked."""
    api.db.expire_all()  # The request saved the command in its own session.
    command = api.db.scalar(
        select(DeviceCommand).where(DeviceCommand.command_id == response.json()["command"]["command_id"])
    )
    apply_command_update(
        api.db, connector=connector, command_id=command.command_id, status="SUCCEEDED",
        result={"verified_privilege": 0}, error_code=None, error_message=None,
    )
    api.db.commit()
    return command


@pytest.mark.parametrize("choice,decision,status", [
    # No choice (a screen that does not ask for one): nothing is moved, the operator is asked.
    (None, "PENDING", "AWAITING_DECISION"),
    ("UPDATE", "UPDATE", "QUEUED"), ("KEEP", "KEEP", "KEPT"),
])
def test_an_edit_with_a_new_cnic_records_the_operators_choice(api, choice, decision, status):
    connector = make_connector(api.db)
    snapshot(api.db, connector, [person(A)])
    punch(api.db, connector)
    api.db.commit()
    user = user_of(api.db, connector)
    changes = {"cnic": B} | ({"past_attendance": choice} if choice else {})
    response = patch_user(api, connector, user, **changes)
    assert response.status_code == 202, response.text
    assert set(response.json()) == {"user", "command"}  # The answer is what it always was.
    command = api.db.scalar(select(DeviceCommand).where(DeviceCommand.command_type == "UPDATE_USER"))
    stored = decrypt_json(command.desired_state_encrypted)
    assert stored["previous_cnic"] == A and stored.get("past_attendance") == choice
    assert job_count(api.db) == 0  # Nothing until the terminal confirms.
    device_confirms(api, connector, response)
    job = api.db.scalars(select(Job)).one()
    assert (job.source, job.decision, job.status) == ("OPERATOR_EDIT", decision, status)
    assert job.command_id == command.id and job.created_by == ADMIN
    assert job.decided_by == (ADMIN if choice else None)
    assert job.old_cnic_lookup_hash == cnic_lookup(A) and job.new_cnic_lookup_hash == cnic_lookup(B)
    # The worker loop tells the browsers once the result has committed.
    assert cc.recorded_events() == [
        {"job_id": job.job_id, "status": status, "connector_id": connector.connector_id}
    ]
    listed = api.client.get(ROOT, params={"connector_id": connector.connector_id}).json()["rows"]
    assert [(row["job_id"], row["status"], row["decision"]) for row in listed] == [
        (job.job_id, status, decision)
    ]
    # The same request again is the same command: no second change.
    again = patch_user(api, connector, user, **changes)
    assert again.status_code == 202 and again.json()["command"]["command_id"] == command.command_id
    assert job_count(api.db) == 1


def test_the_choice_is_ignored_when_the_cnic_does_not_change(api):
    connector = make_connector(api.db)
    snapshot(api.db, connector, [person(A)])
    api.db.commit()
    user = user_of(api.db, connector)
    response = patch_user(api, connector, user, display_name="Hameed", past_attendance="KEEP")
    assert response.status_code == 202, response.text
    command = device_confirms(api, connector, response)
    stored = decrypt_json(command.desired_state_encrypted)
    assert "previous_cnic" not in stored and "past_attendance" not in stored
    assert job_count(api.db) == 0 and cc.recorded_events() == []
    wrong = patch_user(api, connector, user, "wrong-choice", cnic=B, past_attendance="MAYBE")
    assert wrong.status_code == 422 and B not in wrong.text
    # Without the password the edit is refused as before.
    no_password = api.client.patch(
        user_url(connector, user),
        json={"cnic": B, "expected_version": user.row_version, "idempotency_key": key("no-password"),
              "password": "wrong", "past_attendance": "UPDATE"},
        headers=api.headers,
    )
    assert no_password.status_code == 403


def test_the_edit_request_schema_offers_the_choice():
    spec = app.openapi()
    patch = spec["paths"]["/api/v2/devices/{connector_id}/users/{user_key}"]["patch"]
    schema = spec["components"]["schemas"][
        patch["requestBody"]["content"]["application/json"]["schema"]["$ref"].rsplit("/", 1)[-1]
    ]
    choice = schema["properties"]["past_attendance"]
    assert {"UPDATE", "KEEP"} == {value for option in choice["anyOf"] for value in option.get("enum", [])}
    assert "past_attendance" not in schema["required"]


# --------------------------------------------------------------------------
# A change found on the terminal: the decision
# --------------------------------------------------------------------------


def found_on_the_terminal(api, mac: str = "e0:72:a1:00:00:51", zone: str = "LF-ZONE-SWAT-01",
                          serial: str | None = None, punches: int = 2):
    """The terminal's own user list shows another CNIC: the change waits for the operator."""
    db = api.db
    connector = make_connector(db, mac=mac, zone=zone, **({"serial": serial} if serial else {}))
    snapshot(db, connector, [person(A)])
    events = [punch(db, connector) for _ in range(punches)]
    snapshot(db, connector, [person(B)])
    db.commit()
    job = db.scalars(select(Job).where(Job.connector_id == connector.id)).one()
    assert job.source == "TERMINAL" and job.status == "AWAITING_DECISION"
    return connector, job, events


def test_the_operator_decides_to_correct_past_attendance(api):
    connector, job, events = found_on_the_terminal(api)
    assert cc.recorded_events() == [
        {"job_id": job.job_id, "status": "AWAITING_DECISION", "connector_id": connector.connector_id}
    ]
    for event in events:
        api.oracle.hold(event, A)
    response = act(api, job, "decision", action="UPDATE", from_date="2026-01-01")
    assert response.status_code == 200, response.text
    shown = response.json()["job"]
    assert set(response.json()) == {"job"} and set(shown) == JOB_KEYS
    assert (shown["status"], shown["decision"], shown["decided_by"]) == ("QUEUED", "UPDATE", ADMIN)
    assert shown["from_date"] == "2026-01-01" and shown["can"]["decide"] is False
    assert shown["old_cnic_masked"] == format_cnic(A) and shown["new_cnic_masked"] == format_cnic(B)
    assert api.published == [
        ("cnic_change", {"job_id": job.job_id, "status": "QUEUED", "connector_id": connector.connector_id})
    ]
    audit = audit_rows(api.db, "CNIC_CHANGE_DECIDED")
    assert len(audit) == 1 and audit[0].actor == ADMIN and audit[0].request_id == key("decision")
    assert audit[0].ip_address and audit[0].after["decision"] == "UPDATE"
    # The audit row keeps the masked form: never the CNIC in digits or as written.
    assert audit[0].after["old_cnic"] == mask_cnic(A) and A not in json.dumps(audit[0].after)
    assert format_cnic(A) not in json.dumps(audit[0].after)
    # The same request again: the same answer, nothing done twice.
    again = act(api, job, "decision", action="UPDATE", from_date="2026-01-01")
    assert again.status_code == 200 and again.json()["job"]["status"] == "QUEUED"
    assert len(audit_rows(api.db, "CNIC_CHANGE_DECIDED")) == 1 and job_count(api.db) == 1
    # Another answer after the decision is refused; the same answer is a repeat.
    refused(act(api, job, "decision", "other-key", action="KEEP"), 409, "CNIC_CHANGE_NOT_AWAITING_DECISION")
    assert act(api, job, "decision", "third-key", action="UPDATE").json()["job"]["decision"] == "UPDATE"
    assert len(audit_rows(api.db, "CNIC_CHANGE_DECIDED")) == 1
    drain(api.oracle)
    done = api.client.get(f"{ROOT}/{job.job_id}").json()["job"]
    assert done["status"] == "COMPLETED" and done["counts"]["updated"] == 2
    # A late repeat of the first request changes nothing and still answers the job.
    late = act(api, job, "decision", action="UPDATE", from_date="2026-01-01")
    assert late.status_code == 200 and late.json()["job"]["status"] == "COMPLETED"


def test_the_operator_decides_to_leave_past_attendance(api):
    connector, job, events = found_on_the_terminal(api)
    response = act(api, job, "decision", action="KEEP", from_date="2026-01-01")
    shown = response.json()["job"]
    assert (shown["status"], shown["decision"], shown["from_date"]) == ("KEPT", "KEEP", None)
    assert shown["finished_at"] and shown["can"] == {"decide": False, "pause": False, "resume": False, "retry": False}
    assert not step(api.oracle).worked and not api.oracle.calls("changes")
    for action, code in (("pause", "CNIC_CHANGE_CANNOT_PAUSE"), ("resume", "CNIC_CHANGE_CANNOT_RESUME"),
                         ("retry", "CNIC_CHANGE_CANNOT_RETRY")):
        refused(act(api, job, action), 409, code)
    refused(act(api, job, "decision", "change-of-mind", action="UPDATE"), 409, "CNIC_CHANGE_NOT_AWAITING_DECISION")


def test_a_decision_that_cannot_be_taken_is_refused_with_its_reason(api):
    connector, job, _events = found_on_the_terminal(api)
    refused(act(api, job, "decision", action="UPDATE", from_date="2999-01-01"), 422, "CNIC_CHANGE_INVALID_DATE")
    assert act(api, job, "decision", action="MAYBE").status_code == 422
    assert act(api, job, "decision", action="UPDATE", from_date="yesterday").status_code == 422
    assert act(api, job, "decision").status_code == 422  # No action at all.
    for action in ("pause", "resume", "retry"):
        assert act(api, job, action).status_code == 409  # Not decided yet.
    missing = api.client.post(
        f"{ROOT}/no-such-change/decision",
        json={"action": "UPDATE", "idempotency_key": key("missing")}, headers=api.headers,
    )
    refused(missing, 404, "CNIC_CHANGE_NOT_FOUND")
    api.db.expire_all()
    assert api.db.get(Job, job.id).status == "AWAITING_DECISION" and not api.published
    # A key already used for one change is refused for another.
    _other, second, _more = found_on_the_terminal(
        api, mac="e0:72:a1:00:00:62", zone="LF-ZONE-DIR-06", serial=OTHER_SERIAL)
    assert act(api, job, "decision", "shared-key", action="KEEP").status_code == 200
    refused(act(api, second, "decision", "shared-key", action="KEEP"), 409, "IDEMPOTENCY_KEY_REUSED")
    refused(act(api, job, "pause", "shared-key"), 409, "IDEMPOTENCY_KEY_REUSED")
    api.db.expire_all()
    assert api.db.get(Job, second.id).status == "AWAITING_DECISION"


def test_the_same_key_with_another_answer_is_refused_not_answered(api):
    _connector, job, _events = found_on_the_terminal(api)
    assert act(api, job, "decision", action="KEEP").status_code == 200
    # The same key now says something else: refused, and the first answer stands.
    refused(act(api, job, "decision", action="UPDATE"), 409, "IDEMPOTENCY_KEY_REUSED")
    refused(
        act(api, job, "decision", action="UPDATE", from_date="2026-01-01"), 409, "IDEMPOTENCY_KEY_REUSED")
    assert act(api, job, "decision", action="KEEP").json()["job"]["status"] == "KEPT"
    assert saved(api, job).decision == "KEEP" and len(audit_rows(api.db, "CNIC_CHANGE_DECIDED")) == 1


@pytest.mark.parametrize("bad", ["0001-01-01", "1999-12-31"])
def test_a_start_date_from_long_ago_is_refused_and_never_reaches_the_worker(api, bad):
    connector, job, events = found_on_the_terminal(api)
    for event in events:
        api.oracle.hold(event, A)
    answer = refused(act(api, job, "decision", action="UPDATE", from_date=bad), 422, "CNIC_CHANGE_INVALID_DATE")
    assert answer["message"] == "Choose a start date from the year 2000 up to today."
    assert saved(api, job).status == "AWAITING_DECISION" and not api.published
    # The worker has nothing to choke on, and the change can still be decided.
    assert not step(api.oracle).worked
    assert act(api, job, "decision", "good-date", action="UPDATE", from_date="2000-01-01").status_code == 200
    drain(api.oracle)
    assert saved(api, job).status == "COMPLETED"


def test_a_key_the_database_cannot_store_is_refused_not_an_error(api):
    _connector, job, _events = found_on_the_terminal(api)
    for bad in ("key-with-\u0000-inside", "key-with-\u2028-inside", "tab\tin-the-key"):
        response = api.client.post(
            f"{ROOT}/{job.job_id}/decision", headers=api.headers,
            json={"action": "KEEP", "idempotency_key": bad},
        )
        assert response.status_code == 422, response.text
    assert saved(api, job).status == "AWAITING_DECISION"


def test_a_decision_for_a_cnic_the_person_no_longer_has_is_refused(api):
    connector, job, events = found_on_the_terminal(api)
    for event in events:
        api.oracle.hold(event, A)
    snapshot(api.db, connector, [person(None)])  # The CNIC was taken off on the machine.
    api.db.commit()
    answer = refused(act(api, job, "decision", action="UPDATE"), 409, "CNIC_CHANGED_AGAIN")
    assert answer["message"] == (
        "This person's CNIC on the machine is no longer the one this change corrects to."
    )
    assert saved(api, job).status == "AWAITING_DECISION" and not api.published
    assert not step(api.oracle).worked and not api.oracle.calls("changes")
    # Leaving past attendance as it is needs no CNIC.
    assert act(api, job, "decision", "leave-it", action="KEEP").json()["job"]["status"] == "KEPT"


def test_a_cnic_that_is_also_a_colleagues_cannot_be_decided(api):
    connector = make_connector(api.db)
    colleague = person(C, "Sara", "8", "2000")
    snapshot(api.db, connector, [person(A), colleague])
    punch(api.db, connector)
    snapshot(api.db, connector, [person(C), colleague])  # A typo that is a colleague's CNIC.
    api.db.commit()
    job = api.db.scalars(select(Job)).one()
    shown = api.client.get(f"{ROOT}/{job.job_id}").json()["job"]
    assert shown["status"] == "AWAITING_DECISION" and shown["can"]["decide"] is False
    assert "also on another person on this machine" in shown["detail_text"]
    refused(act(api, job, "decision", action="UPDATE"), 409, "CNIC_CHANGE_DUPLICATE_CNIC")
    assert saved(api, job).status == "AWAITING_DECISION"
    assert not step(api.oracle).worked and not api.oracle.calls("changes")


# --------------------------------------------------------------------------
# Pause, Resume, Try again now
# --------------------------------------------------------------------------


def test_pause_resume_and_try_again(api):
    connector, _user, job, events = start(api.db, punches=2, in_oracle=api.oracle)
    event = {"job_id": job.job_id, "connector_id": connector.connector_id}
    paused = act(api, job, "pause")
    assert paused.status_code == 200 and paused.json()["job"]["status"] == "PAUSED"
    assert paused.json()["job"]["can"] == {"decide": False, "pause": False, "resume": True, "retry": False}
    assert api.published == [("cnic_change", event | {"status": "PAUSED"})]
    assert act(api, job, "pause").json()["job"]["status"] == "PAUSED"  # The same request again.
    assert act(api, job, "pause", "another-click").json()["job"]["status"] == "PAUSED"
    assert len(audit_rows(api.db, "CNIC_CHANGE_PAUSED")) == 1
    refused(act(api, job, "retry"), 409, "CNIC_CHANGE_PAUSED")
    assert not step(api.oracle).worked  # A paused change is not worked on.
    resumed = act(api, job, "resume")
    assert resumed.json()["job"]["status"] == "QUEUED" and api.published[-1][1]["status"] == "QUEUED"
    assert act(api, job, "resume", "another-click").json()["job"]["status"] == "QUEUED"
    # A late repeat of the first Pause must not pause the change again.
    assert act(api, job, "pause").json()["job"]["status"] == "QUEUED"
    assert len(audit_rows(api.db, "CNIC_CHANGE_PAUSED")) == 1
    assert [row.request_id for row in audit_rows(api.db, "CNIC_CHANGE_RESUMED")] == [key("resume")]
    # Oracle does not answer: the change waits, and "Try again now" clears the wait.
    api.oracle.script.append(httpx.ConnectError("down"))
    step(api.oracle)
    waiting = api.client.get(f"{ROOT}/{job.job_id}").json()["job"]
    assert waiting["status"] == "WAITING_ORACLE" and waiting["waiting"]["code"] == "ORDS_UNAVAILABLE"
    assert waiting["can"]["retry"] is True
    retried = act(api, job, "retry")
    assert retried.status_code == 200, retried.text
    assert retried.json()["job"]["status"] == "RUNNING" and retried.json()["job"]["waiting"] is None
    assert len(audit_rows(api.db, "CNIC_CHANGE_RETRIED")) == 1
    drain(api.oracle)
    assert api.client.get(f"{ROOT}/{job.job_id}").json()["job"]["status"] == "COMPLETED"
    # Finished: a repeat of the old request answers the job; a new one is refused.
    assert act(api, job, "retry").json()["job"]["status"] == "COMPLETED"
    refused(act(api, job, "retry", "after-the-end"), 409, "CNIC_CHANGE_CANNOT_RETRY")
    refused(act(api, job, "pause", "after-the-end-2"), 409, "CNIC_CHANGE_CANNOT_PAUSE")
    refused(act(api, job, "resume", "after-the-end-3"), 409, "CNIC_CHANGE_CANNOT_RESUME")
    assert len(audit_rows(api.db, "CNIC_CHANGE_RETRIED")) == 1
    for action in ("pause", "resume", "retry"):
        missing = api.client.post(
            f"{ROOT}/no-such-change/{action}", json={"idempotency_key": key("missing")}, headers=api.headers)
        refused(missing, 404, "CNIC_CHANGE_NOT_FOUND")


def test_a_busy_database_is_a_plain_refusal_not_an_error(api, monkeypatch):
    from sqlalchemy.exc import OperationalError

    _connector, _user, job, _events = start(api.db)

    class Busy(Exception):
        sqlstate = "55P03"

    def locked(*_args, **_kwargs):
        raise OperationalError("SELECT ... FOR UPDATE", {}, Busy())

    monkeypatch.setattr(cc, "_locked", locked)
    for route in ("pause", "resume", "retry"):
        refused(act(api, job, route), 409, "CNIC_CHANGE_BUSY")
    assert saved(api, job).status == "QUEUED" and not api.published


# --------------------------------------------------------------------------
# Lists, the summary and one change
# --------------------------------------------------------------------------


def test_the_list_filters_and_pages_newest_first(api):
    db = api.db
    first = make_connector(db)
    second = make_connector(db, mac="e0:72:a1:00:00:63", zone="LF-ZONE-DIR-04", serial=OTHER_SERIAL)
    _c, _u, queued, _e = start(db, connector=first)
    _c, _u, waiting, _e = start(db, connector=second, decision="PENDING")
    attention = Job(
        connector_id=first.id, zkt_device_id=first.zkt_device.id, device_user_id=999, user_id="9",
        old_cnic_encrypted=queued.old_cnic_encrypted, old_cnic_lookup_hash=cnic_lookup(A), old_cnic_last4=A[-4:],
        new_cnic_encrypted=queued.new_cnic_encrypted, new_cnic_lookup_hash=cnic_lookup(B), new_cnic_last4=B[-4:],
        from_hashes=[cnic_lookup(A)], source="MANUAL", decision="UPDATE", created_by=ADMIN,
        status="COMPLETED_WITH_ATTENTION", needs_review=2, total_items=5,
    )
    kept = Job(
        connector_id=second.id, zkt_device_id=second.zkt_device.id, device_user_id=998, user_id="8",
        old_cnic_encrypted=queued.old_cnic_encrypted, old_cnic_lookup_hash=cnic_lookup(A), old_cnic_last4=A[-4:],
        new_cnic_encrypted=queued.new_cnic_encrypted, new_cnic_lookup_hash=cnic_lookup(B), new_cnic_last4=B[-4:],
        from_hashes=[cnic_lookup(A)], source="OPERATOR_EDIT", decision="KEEP", created_by=ADMIN, status="KEPT",
    )
    db.add_all([attention, kept])
    db.commit()

    def ids(**params) -> list[str]:
        response = api.client.get(ROOT, params=params)
        assert response.status_code == 200, response.text
        assert set(response.json()) == {"rows", "next_cursor"}
        return [row["job_id"] for row in response.json()["rows"]]

    everything = api.client.get(ROOT).json()
    assert [row["job_id"] for row in everything["rows"]] == [
        kept.job_id, attention.job_id, waiting.job_id, queued.job_id]
    assert everything["next_cursor"] is None and all(set(row) == JOB_KEYS for row in everything["rows"])
    assert ids(state="all") == ids()
    assert ids(state="active") == [waiting.job_id, queued.job_id]
    assert ids(state="awaiting") == [waiting.job_id]
    assert ids(state="attention") == [attention.job_id]
    assert ids(connector_id=first.connector_id) == [attention.job_id, queued.job_id]
    assert ids(connector_id=second.connector_id, state="active") == [waiting.job_id]
    assert ids(connector_id="no-such-device") == []
    # Pages of two, following the cursor.
    page = api.client.get(ROOT, params={"limit": 2}).json()
    assert [row["job_id"] for row in page["rows"]] == [kept.job_id, attention.job_id] and page["next_cursor"]
    rest = api.client.get(ROOT, params={"limit": 2, "cursor": page["next_cursor"]}).json()
    assert [row["job_id"] for row in rest["rows"]] == [waiting.job_id, queued.job_id]
    assert rest["next_cursor"] is None
    assert api.client.get(ROOT, params={"limit": 100}).status_code == 200
    for bad in ({"limit": 101}, {"limit": 0}, {"state": "finished"}):
        assert api.client.get(ROOT, params=bad).status_code == 422
    # A cursor that is not a page is refused in plain words, never a server error.
    for bad in ("not-a-page", "-1", "2147483648", "99999999999999999999"):
        answer = refused(api.client.get(ROOT, params={"cursor": bad}), 422, "CNIC_CHANGE_INVALID_CURSOR")
        assert answer["message"] == "This page is not available."
    assert api.client.get(ROOT, params={"cursor": "2147483647"}).status_code == 200
    text = api.client.get(ROOT).text
    # The list shows each change's CNICs in full; a lookup hash is never sent.
    assert format_cnic(A) in text and format_cnic(B) in text and "*****" not in text
    assert all(secret not in text for secret in (cnic_lookup(A), cnic_lookup(B)))


def test_the_summary_counts_and_says_whether_oracle_is_ready(api, monkeypatch):
    first = make_connector(api.db)
    second = make_connector(api.db, mac="e0:72:a1:00:00:64", zone="LF-ZONE-DIR-04", serial=OTHER_SERIAL)
    start(api.db, connector=first)
    start(api.db, connector=second, decision="PENDING")
    response = api.client.get(f"{ROOT}/summary")
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"enabled", "oracle", "awaiting_decision", "active", "attention", "counts"}
    assert (body["enabled"], body["awaiting_decision"], body["active"], body["attention"]) == (True, 1, 2, 0)
    assert body["counts"] == {"active": 2, "awaiting": 1, "attention": 0, "total": 2}
    assert set(body["oracle"]) == {"ready", "checked_at", "code", "text"}
    assert body["oracle"]["ready"] is True and body["oracle"]["checked_at"] and body["oracle"]["code"] is None
    only = api.client.get(f"{ROOT}/summary", params={"connector_id": second.connector_id}).json()
    assert (only["awaiting_decision"], only["active"]) == (1, 1)
    # The capability answer is remembered: Oracle was asked once for both calls.
    assert len(api.oracle.calls("capabilities")) == 1
    # The Oracle side is not installed: one plain reason, and the lists still work.
    cc.reset_oracle_state()
    api.oracle.capability_answer = httpx.Response(404)
    oracle = api.client.get(f"{ROOT}/summary").json()["oracle"]
    assert oracle["ready"] is False and oracle["code"] == "ORACLE_SIDE_NOT_INSTALLED"
    assert oracle["text"] == "The Oracle side of CNIC change is not installed yet."
    assert api.client.get(ROOT).status_code == 200
    # Switched off: Oracle is not asked at all.
    cc.reset_oracle_state()
    asked = len(api.oracle.requests)
    monkeypatch.setattr(settings, "cnic_change_enabled", False)
    off = api.client.get(f"{ROOT}/summary").json()
    assert off["enabled"] is False and off["oracle"]["ready"] is False
    assert off["oracle"]["code"] == "CNIC_CHANGE_DISABLED" and off["active"] == 2
    assert len(api.oracle.requests) == asked


def test_one_change_with_its_punches_that_need_a_look(api):
    connector, _user, job, events = start(api.db, punches=4)
    api.oracle.hold(events[0], A)
    for event in events[1:]:
        api.oracle.hold(event, D)  # Oracle holds another CNIC for these three.
    drain(api.oracle)
    response = api.client.get(f"{ROOT}/{job.job_id}")
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"job", "items", "next_cursor"} and set(body["job"]) == JOB_KEYS
    assert body["job"]["status"] == "COMPLETED_WITH_ATTENTION"
    assert body["job"]["counts"] == {
        "total": 4, "updated": 1, "already": 0, "not_sent_yet": 0, "attention": 3, "remaining": 0,
        "checking": 0}
    assert body["job"]["device_name"] == "LF-ZONE-SWAT-01" and body["job"]["connector_id"] == connector.connector_id
    assert len(body["items"]) == 3 and body["next_cursor"] is None
    for item in body["items"]:
        assert set(item) == {"event_time", "punch", "state", "code", "text"}
        assert (item["state"], item["code"]) == ("NEEDS_REVIEW", "OTHER_CNIC")
        assert item["text"] == "Oracle holds a different CNIC for this punch. Ask HR which CNIC is right." and item["event_time"]
    # Pages of the punches, oldest first.
    page = api.client.get(f"{ROOT}/{job.job_id}", params={"limit": 2}).json()
    assert len(page["items"]) == 2 and page["next_cursor"]
    rest = api.client.get(f"{ROOT}/{job.job_id}", params={"limit": 2, "cursor": page["next_cursor"]}).json()
    assert len(rest["items"]) == 1 and rest["next_cursor"] is None
    assert api.client.get(f"{ROOT}/{job.job_id}", params={"limit": 201}).status_code == 422
    for bad in ("x", "2147483648"):
        refused(
            api.client.get(f"{ROOT}/{job.job_id}", params={"cursor": bad}), 422,
            "CNIC_CHANGE_INVALID_CURSOR",
        )
    refused(api.client.get(f"{ROOT}/no-such-change"), 404, "CNIC_CHANGE_NOT_FOUND")
    # "Try again now" reopens it for the punches that may work now.
    for event in events[1:]:
        api.oracle.hold(event, A)
    assert body["job"]["can"]["retry"] is True
    reopened = act(api, job, "retry")
    assert reopened.json()["job"]["status"] == "RUNNING" and reopened.json()["job"]["counts"]["remaining"] == 3
    drain(api.oracle)
    assert api.client.get(f"{ROOT}/{job.job_id}").json()["job"]["status"] == "COMPLETED"
    # The card shows its CNICs in full; a lookup hash is never sent.
    assert body["job"]["old_cnic_masked"] == format_cnic(A)
    assert body["job"]["new_cnic_masked"] == format_cnic(B)
    for secret in (cnic_lookup(A), cnic_lookup(B)):
        assert secret not in response.text


# --------------------------------------------------------------------------
# Past CNICs and a change started by hand
# --------------------------------------------------------------------------


def person_with_older_cnics(api):
    """A person whose CNIC is C today, with punches still under A (three) and B (one)."""
    db = api.db
    connector = make_connector(db)
    snapshot(db, connector, [person(C), person(D, "Sara", "8", "2000")])
    old = [punch(db, connector, cnic=A, when=datetime(2026, 9, day, 4, tzinfo=timezone.utc)) for day in (1, 2, 3)]
    older = punch(db, connector, cnic=B, when=datetime(2026, 8, 1, 4, tzinfo=timezone.utc))
    punch(db, connector, cnic=C)
    punch(db, connector, cnic=A, user_id="2000")
    for event in old:
        api.oracle.hold(event, A)
    api.oracle.hold(older, B)
    db.commit()
    return connector, user_of(db, connector), user_of(db, connector, "2000"), old, older


def start_by_hand(api, connector, user, token: str, name: str = "manual", **more):
    return api.client.post(
        f"{user_url(connector, user)}/cnic-changes",
        json={"group_token": token, "from_date": None, "idempotency_key": key(name), **more},
        headers=api.headers,
    )


def test_past_cnics_and_a_change_started_by_hand(api):
    connector, user, _other_user, old, older = person_with_older_cnics(api)
    response = api.client.get(f"{user_url(connector, user)}/past-cnics")
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"current_cnic_masked", "rows"}
    assert body["current_cnic_masked"] == format_cnic(C)
    assert [(row["cnic_masked"], row["total"]) for row in body["rows"]] == [
        (format_cnic(A), 3), (format_cnic(B), 1),
    ]
    assert set(body["rows"][0]) == GROUP_KEYS
    assert not api.oracle.requests  # Only this machine's punches: nothing to ask Oracle.
    assert body["rows"][0]["first_at"] == "2026-09-01T04:00:00+00:00"
    # The CNICs are shown as written; a lookup hash is never sent.
    for secret in (cnic_lookup(A), cnic_lookup(B), cnic_lookup(C)):
        assert secret not in response.text
    token = body["rows"][0]["group_token"]
    started = start_by_hand(api, connector, user, token, from_date="2026-09-02")
    assert started.status_code == 200, started.text
    shown = started.json()["job"]
    assert set(started.json()) == {"job"} and set(shown) == JOB_KEYS
    assert (shown["source"], shown["status"], shown["decision"]) == ("MANUAL", "QUEUED", "UPDATE")
    assert shown["from_date"] == "2026-09-02" and shown["created_by"] == ADMIN
    assert shown["old_cnic_masked"] == format_cnic(A) and shown["new_cnic_masked"] == format_cnic(C)
    assert api.published == [
        ("cnic_change", {"job_id": shown["job_id"], "status": "QUEUED", "connector_id": connector.connector_id})
    ]
    assert [row.actor for row in audit_rows(api.db, "CNIC_CHANGE_RECORDED")] == [ADMIN]
    # The same request again, and another click for the same CNIC: still one change.
    again = start_by_hand(api, connector, user, token, from_date="2026-09-02")
    assert again.status_code == 200 and again.json()["job"]["job_id"] == shown["job_id"]
    other_click = start_by_hand(api, connector, user, token, "second-click")
    assert other_click.json()["job"]["job_id"] == shown["job_id"] and job_count(api.db) == 1
    drain(api.oracle)
    done = api.client.get(f"{ROOT}/{shown['job_id']}").json()["job"]
    assert done["status"] == "COMPLETED" and done["counts"]["updated"] == 2  # From 2 Sep (Pakistan) on.
    left = api.client.get(f"{user_url(connector, user)}/past-cnics").json()["rows"]
    assert [(row["cnic_masked"], row["user_id"], row["total"]) for row in left] == [
        (format_cnic(A), "1034", 1), (format_cnic(B), "1034", 1), (format_cnic(A), "2000", 1),
    ]
    # A is his older CNIC now: the punch under Sara's user ID is shown, and needs a tick.
    assert left[2]["blocked"] is None and "OTHER_USER_ID" in left[2]["confirm"]["reasons"]
    # A repeat of the first request after the end answers that same change.
    late = start_by_hand(api, connector, user, token, from_date="2026-09-02")
    assert late.json()["job"]["job_id"] == shown["job_id"] and job_count(api.db) == 1


def test_a_forged_expired_or_borrowed_token_starts_nothing(api):
    connector, user, other_user, _old, _older = person_with_older_cnics(api)
    rows = api.client.get(f"{user_url(connector, user)}/past-cnics").json()["rows"]
    token = rows[0]["group_token"]
    expires, signature = token.split(".")
    borrowed = api.client.get(f"{user_url(connector, other_user)}/past-cnics").json()["rows"][0]["group_token"]
    expired = cc.past_cnics(api.db, user, now=utc_now() - timedelta(hours=1))[0]["group_token"]
    forged = [
        "not-a-token",
        f"{expires}.{'0' * 64}",  # Another signature.
        f"{int(expires) + 3600}.{signature}",  # A later expiry under the old signature.
        f"{expires}.{signature[:-1]}{'0' if signature[-1] != '0' else '1'}",
        borrowed,  # Signed for another person.
        cnic_lookup(A),  # A lookup hash is not a token.
    ]
    for number, bad in enumerate(forged):
        refused(start_by_hand(api, connector, user, bad, f"forged-{number}"), 409, "CNIC_CHANGE_TOKEN_INVALID")
    refused(start_by_hand(api, connector, user, expired, "expired"), 409, "CNIC_CHANGE_TOKEN_EXPIRED")
    refused(start_by_hand(api, connector, user, token, "future", from_date="2999-01-01"), 422, "CNIC_CHANGE_INVALID_DATE")
    assert start_by_hand(api, connector, user, "", "empty").status_code == 422
    assert start_by_hand(api, connector, user, "x" * 201, "too-long").status_code == 422
    missing = api.client.post(
        f"/api/v2/devices/{connector.connector_id}/users/no-such-user/cnic-changes",
        json={"group_token": token, "idempotency_key": key("nobody")}, headers=api.headers,
    )
    refused(missing, 404, "CNIC_CHANGE_USER_NOT_FOUND")
    assert job_count(api.db) == 0 and not api.published
    assert not audit_rows(api.db, "CNIC_CHANGE_RECORDED") and not api.oracle.calls("changes")
    # The real token works, and its key cannot start a change for someone else.
    assert start_by_hand(api, connector, user, token, "real").status_code == 200
    refused(start_by_hand(api, connector, other_user, borrowed, "real"), 409, "IDEMPOTENCY_KEY_REUSED")
    assert job_count(api.db) == 1
    # A person who left the machine, or has no CNIC today, cannot get a change.
    other_user.lifecycle_state = "DELETED"
    api.db.commit()
    refused(start_by_hand(api, connector, other_user, borrowed, "gone"), 409, "CNIC_CHANGE_USER_NOT_ACTIVE")


def test_an_older_cnic_cannot_be_corrected_by_hand_while_a_change_waits_for_a_decision(api):
    connector, job, _events = found_on_the_terminal(api)  # A -> B, waiting.
    punch(api.db, connector, cnic=D, when=utc_now() - timedelta(days=60))
    api.db.commit()
    user = user_of(api.db, connector)
    rows = api.client.get(f"{user_url(connector, user)}/past-cnics").json()["rows"]
    tokens = {row["cnic_masked"]: row["group_token"] for row in rows}
    answer = refused(
        start_by_hand(api, connector, user, tokens[format_cnic(D)], "other-cnic"), 409,
        "CNIC_CHANGE_DECIDE_FIRST",
    )
    assert answer["message"] == (
        "A CNIC change for this person is waiting for your decision. Decide that one first."
    )
    assert job_count(api.db) == 1 and saved(api, job).status == "AWAITING_DECISION"
    # The CNIC of the waiting change itself is its decision, as before.
    assert start_by_hand(api, connector, user, tokens[format_cnic(A)], "same-cnic").status_code == 200
    assert job_count(api.db) == 1 and saved(api, job).status == "QUEUED"
    # A start date from long ago is refused in plain words.
    refused(
        start_by_hand(api, connector, user, tokens[format_cnic(D)], "long-ago", from_date="0001-01-01"),
        422, "CNIC_CHANGE_INVALID_DATE",
    )


def test_past_cnics_of_someone_unknown_is_not_found(api):
    connector = make_connector(api.db)
    api.db.commit()
    refused(
        api.client.get(f"/api/v2/devices/{connector.connector_id}/users/no-such-user/past-cnics"),
        404, "CNIC_CHANGE_USER_NOT_FOUND",
    )
    # An unknown device is refused in the same shape, on all three routes of a person.
    nobody = "/api/v2/devices/no-such-device/users/no-such-user"
    for response in (
        api.client.get(f"{nobody}/past-cnics"),
        api.client.post(f"{nobody}/cnic-change-preview", json={"cnic": B}, headers=api.headers),
        api.client.post(
            f"{nobody}/cnic-changes", headers=api.headers,
            json={"group_token": "0.0", "idempotency_key": key("no-device")},
        ),
    ):
        assert refused(response, 404, "CNIC_CHANGE_DEVICE_NOT_FOUND")["message"] == "This device was not found."
    api.db.delete(connector.zkt_device)
    api.db.commit()
    refused(
        api.client.get(f"/api/v2/devices/{connector.connector_id}/users/no-such-user/past-cnics"),
        409, "CNIC_CHANGE_NO_MACHINE",
    )


# --------------------------------------------------------------------------
# Telling the browsers about changes recorded by a device message
# --------------------------------------------------------------------------


def test_a_recorded_change_is_told_to_the_browsers_only_after_it_is_saved(api, monkeypatch):
    db = api.db
    connector = make_connector(db)
    snapshot(db, connector, [person(A)])
    db.commit()
    snapshot(db, connector, [person(B)])
    assert cc.recorded_events() == []  # Not saved yet.
    db.rollback()
    db.commit()
    assert job_count(db) == 0
    snapshot(db, connector, [person(B)])
    db.commit()
    job = db.scalars(select(Job)).one()
    monkeypatch.setattr(settings, "cnic_change_idle_seconds", 0.01)
    told: list[tuple[str, dict]] = []

    async def run():
        stop = asyncio.Event()

        async def publish(kind, data):
            told.append((kind, data))
            stop.set()

        await asyncio.wait_for(cc.cnic_change_loop(stop, publish=publish), timeout=20)

    asyncio.run(run())
    assert told == [("cnic_change", {
        "job_id": job.job_id, "status": "AWAITING_DECISION", "connector_id": connector.connector_id})]
    assert cc.recorded_events() == []  # Each is told once.


# --------------------------------------------------------------------------
# Privacy
# --------------------------------------------------------------------------


def test_every_answer_shows_cnics_in_full_and_audit_rows_and_events_do_not(api):
    connector, user, _other_user, _old, _older = person_with_older_cnics(api)
    api.oracle.hr.update({A, C})
    texts = [preview(api, connector, user, D).text]
    past = api.client.get(f"{user_url(connector, user)}/past-cnics")
    texts.append(past.text)
    started = start_by_hand(api, connector, user, past.json()["rows"][0]["group_token"])
    job_id = started.json()["job"]["job_id"]
    texts.append(started.text)
    job = api.db.scalar(select(Job).where(Job.job_id == job_id))
    for action in ("pause", "resume"):
        texts.append(act(api, job, action).text)
    drain(api.oracle)
    texts += [
        api.client.get(ROOT).text, api.client.get(f"{ROOT}/summary").text,
        api.client.get(f"{ROOT}/{job_id}").text, preview(api, connector, user, C).text,
        preview(api, connector, user, "123").text, json.dumps(api.published),
    ]
    assert api.db.scalar(select(func.count(Item.id))) == 3
    everything = "\n".join(texts)
    # Never the Oracle password or a lookup hash.
    for secret in (PASSWORD, cnic_lookup(A), cnic_lookup(B), cnic_lookup(C), cnic_lookup(D)):
        assert secret not in everything
    # The answers an operator reads show every CNIC in full, as written.
    answers = "\n".join(texts[:-1])
    for cnic in (A, B, C, D):
        assert format_cnic(cnic) in answers
    assert "*****" not in answers
    # The browser events name the change only: no CNIC in any form.
    events = texts[-1]
    for cnic in (A, B, C, D):
        assert cnic not in events and format_cnic(cnic) not in events
        assert mask_cnic(cnic) not in events
    # Audit rows keep the masked form.
    audit_text = json.dumps([
        [row.actor, row.action, row.target_id, row.request_id, row.before, row.after]
        for row in api.db.scalars(select(AuditEvent))
    ], default=str)
    for secret in (A, B, C, D, PASSWORD):
        assert secret not in audit_text
    for cnic in (A, B, C, D):
        assert format_cnic(cnic) not in audit_text
    assert mask_cnic(A) in audit_text and mask_cnic(C) in audit_text
