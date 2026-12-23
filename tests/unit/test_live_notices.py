"""A person's decision reaches the other open pages: ADD saves it first, then sends one notice."""
from __future__ import annotations

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from test_add_backend import CNIC, connector_fixture, db as db
from test_device_health import admin_client, open_alert
from zk_add import web as add_web
from zk_add.models import DeviceAlert, IdentityConflictResolution
from zk_add.schemas import UserSnapshotRequest, UserSnapshotRow
from zk_add.service import replace_user_snapshot, utc_now
from zk_add.web import app


@pytest.fixture
def notices(monkeypatch):
    """Every notice ADD sends to the open pages, in order."""
    sent = []

    async def publish(event_type, data):
        sent.append((event_type, data))

    monkeypatch.setattr(add_web.browser_events, "publish", publish)
    yield sent
    app.dependency_overrides.clear()


def test_acknowledge_sends_one_alert_notice_after_the_save(db: Session, notices, monkeypatch):
    row = open_alert(db, connector_fixture(db))
    client, headers = admin_client(db)
    saved_first = []
    real_commit = db.commit

    def commit():
        real_commit()
        saved_first.append(len(notices))

    monkeypatch.setattr(db, "commit", commit)
    response = client.post(f"/api/v1/alerts/{row.id}/acknowledge", json={}, headers=headers)
    assert response.status_code == 200, response.text
    assert [name for name, _data in notices] == ["alert"]
    assert notices[0][1]["id"] == row.id and notices[0][1]["acknowledged_at"] is not None
    assert saved_first and saved_first[0] == 0
    db.rollback()
    assert db.scalar(select(DeviceAlert.acknowledged_at).where(DeviceAlert.id == row.id)) is not None

    # Pressed again: nothing changed, so nobody is told anything.
    assert client.post(f"/api/v1/alerts/{row.id}/acknowledge", json={}, headers=headers).status_code == 200
    assert len(notices) == 1


def test_a_refused_acknowledge_sends_no_notice(db: Session, notices):
    row = open_alert(db, connector_fixture(db), state="RESOLVED", resolved_at=utc_now())
    client, headers = admin_client(db)
    assert client.post(f"/api/v1/alerts/{row.id}/acknowledge", json={}, headers=headers).status_code == 409
    assert notices == []


def test_deciding_and_revoking_an_identity_name_the_machine(db: Session, notices):
    connector = connector_fixture(db)
    replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
        snapshot_id="two-members", complete=True, observed_at=utc_now(),
        users=[UserSnapshotRow(uid="1", user_id="1001", name=f"Same Name-{CNIC}"),
               UserSnapshotRow(uid="2", user_id="1002", name=f"Same Name-{CNIC}")],
    ))
    client, headers = admin_client(db)
    base = f"/api/v2/devices/{connector.connector_id}/identity-conflicts"
    group = client.get(base).json()["groups"][0]
    notices.clear()
    resolved = client.post(f"{base}/resolve", headers=headers, json={
        "group_token": group["group_token"],
        "members": [{"user_key": member["user_key"], "expected_version": member["row_version"]}
                    for member in group["members"]],
        "reason": "Exact terminal names match; retain both terminal IDs.",
        "typed_confirmation": "SAME EMPLOYEE", "password": "correct-password",
        "idempotency_key": "resolve-notice-01",
    })
    assert resolved.status_code == 201, resolved.text
    expected = ("identity_conflict", {"connector_id": connector.connector_id})
    assert notices == [expected]
    resolution_id = db.scalar(select(IdentityConflictResolution.resolution_id))
    revoked = client.post(f"{base}/{resolution_id}/revoke", headers=headers, json={
        "reason": "Exercise the rollback path before production use.",
        "typed_confirmation": "REVOKE RESOLUTION", "password": "correct-password",
    })
    assert revoked.status_code == 200, revoked.text
    assert notices == [expected, expected]
