"""CNIC change: recording, the punch selection, the worker and the operator actions.

Every Oracle call here goes to an in-process ``httpx.MockTransport`` that behaves
like the Oracle side of docs/cnic-change.md. No test can reach a real ORDS host,
and the CNICs and the password below are synthetic.
"""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import logging
from uuid import uuid4

from cryptography.fernet import Fernet
import httpx
import pytest
from sqlalchemy import create_engine, func, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from zk_add import cnic_change as cc
from zk_add import service
from zk_add.crypto import (
    cnic_lookup, decrypt_cnic, decrypt_json, encrypt_cnic, format_cnic, mask_cnic,
)
from zk_add.db import Base
from zk_add.models import (
    AttendanceEvent,
    AttendanceSafeRepairDecision,
    AuditEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    Connector,
    DeviceUser,
    OrdsOutbox,
    ZktOracleIntent,
)
from zk_add.realtime import BROWSER_TOPICS
from zk_add.schemas import UserSnapshotRequest, UserSnapshotRow
from zk_add.service import (
    apply_command_update,
    onboard_connector,
    replace_user_snapshot,
    serialize_command,
    update_device_user_command,
)
from zk_add.settings import settings
from zk_add.time_utils import ensure_utc, utc_now


A = "3520211111111"
B = "3520222222222"
C = "3520233333333"
D = "3520244444444"
PASSWORD = "synthetic-test-only-repair-password"
SERIAL = "PGB1261300035"
OTHER_SERIAL = "PGB1261300099"
ORDS = "https://ords.example.invalid/ords/slic_hrm/raw_attn_capture_event"
ADMIN = "StateHealthAdmin"
JOB_KEYS = {
    "job_id", "connector_id", "device_name", "terminal_serial", "user", "old_cnic_masked",
    "new_cnic_masked", "source", "status", "status_text", "detail_text", "decision",
    "decided_by", "decided_at", "from_date", "counts", "progress_percent", "oracle", "waiting",
    "created_at", "created_by", "started_at", "finished_at", "updated_at", "can",
}


# --------------------------------------------------------------------------
# Fixtures and helpers
# --------------------------------------------------------------------------


@pytest.fixture()
def store(monkeypatch):
    monkeypatch.setattr(settings, "pii_fernet_key", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "pii_lookup_key", "synthetic-cnic-change-lookup-key")
    monkeypatch.setattr(settings, "fleet_root_secret", "synthetic-cnic-change-fleet-root-secret")
    monkeypatch.setattr(settings, "ords_base_url", ORDS)
    monkeypatch.setattr(settings, "cnic_change_ords_base_url", None)
    monkeypatch.setattr(settings, "attendance_repair_ords_username", "synthetic-repair-user")
    monkeypatch.setattr(settings, "attendance_repair_ords_password", PASSWORD)
    monkeypatch.setattr(settings, "cnic_change_enabled", True)
    monkeypatch.setattr(settings, "cnic_change_batch_size", 100)
    engine = create_engine(
        "sqlite+pysqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    sessions = sessionmaker(bind=engine, expire_on_commit=False, autoflush=False, future=True)
    monkeypatch.setattr("zk_add.db.SessionLocal", sessions)
    forget_other_tests()
    yield sessions
    forget_other_tests()


def forget_other_tests() -> None:
    """What the engine keeps in memory between steps belongs to one test only."""
    cc.reset_oracle_state()
    cc.forget_kept()


def make_connector(db, mac: str = "e0:72:a1:00:00:51", zone: str = "LF-ZONE-SWAT-01",
                   serial: str | None = SERIAL) -> Connector:
    connector, _token, _created = onboard_connector(
        db, hardware_id=mac, zone_id=zone, zone_name=zone, device_id="1",
        firmware_version="2.8.2", expected_serial=serial, actor="test", ip_address="127.0.0.1",
    )
    connector.connected = True
    connector.lifecycle_state = "ONLINE"
    zkt = connector.zkt_device
    zkt.serial = serial
    zkt.online = True
    zkt.connection_state = "ONLINE"
    zkt.certification_state = "CERTIFIED"
    zkt.snapshot_complete = True
    zkt.capability_profile = {
        "read_users": True, "read_attendance": True, "user_write": True, "create_user": True,
        "delete_user": True, "admin_lease": True, "name_bytes": 24,
    }
    db.flush()
    return connector


def snapshot(db, connector, users, *, complete: bool = True, stable: bool = True) -> None:
    """Send a user list through the real snapshot function. users: (uid, user_id, name)."""
    replace_user_snapshot(
        db,
        connector=connector,
        snapshot=UserSnapshotRequest(
            snapshot_id=f"snap-{uuid4().hex}",
            complete=complete,
            stable=stable,
            observed_at=utc_now(),
            users=[UserSnapshotRow(uid=uid, user_id=user_id, name=name) for uid, user_id, name in users],
        ),
    )
    db.flush()


def person(cnic: str | None, name: str = "Hamid", uid: str = "7", user_id: str = "1034"):
    return (uid, user_id, f"{name}-{cnic}" if cnic else name)


def user_of(db, connector, user_id: str = "1034") -> DeviceUser:
    return db.scalar(
        select(DeviceUser).where(
            DeviceUser.zkt_device_id == connector.zkt_device.id,
            DeviceUser.user_id == user_id,
            DeviceUser.lifecycle_state == "ACTIVE",
        )
    )


def punch(db, connector, *, cnic: str | None = A, user_id: str = "1034", serial="terminal",
          when: datetime | None = None, status: str = "ACKED", outbox: str | None = "same",
          manual: bool = False, resolution: str = "RESOLVED") -> AttendanceEvent:
    moment = when or utc_now() - timedelta(hours=2)
    event = AttendanceEvent(
        event_uid=hashlib.sha256(uuid4().bytes).hexdigest(),
        connector_id=connector.id,
        zkt_device_id=connector.zkt_device.id,
        device_serial=connector.zkt_device.serial if serial == "terminal" else serial,
        user_id=user_id,
        display_name="Hamid Khan",
        cnic_encrypted=encrypt_cnic(cnic) if cnic else None,
        cnic_lookup_hash=cnic_lookup(cnic) if cnic else None,
        captured_cnic_lookup_hash=cnic_lookup(cnic) if cnic else None,
        cnic_last4=cnic[-4:] if cnic else None,
        device_event_time=moment,
        captured_at=moment,
        source="LIVE",
        status="0",
        punch="0",
        clock_quality="OK",
        identity_resolution_status=resolution,
        manual_release_required=manual,
        ords_status=status,
        raw_event={},
    )
    db.add(event)
    db.flush()
    if outbox is not None:
        db.add(OrdsOutbox(
            attendance_event_id=event.id, delivery_type="LIVE",
            status=status if outbox == "same" else outbox,
        ))
        db.flush()
    return event


def approve(db, event: AttendanceEvent) -> None:
    """An administrator approved this held punch, and it is queued for Oracle again."""
    db.add(AttendanceSafeRepairDecision(
        item_id=event.id, attendance_event_id=event.id, actor=ADMIN, proof={}, prior_state={},
    ))
    db.flush()
    event.ords_status = "PENDING"
    db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id)).status = "PENDING"
    db.flush()
    assert event.ords_status == "PENDING" and event.manual_release_required


class FakeOracle:
    """The Oracle side of the contract, in memory."""

    def __init__(self):
        self.rows: dict[str, dict] = {}
        self.hr: set[str] = set()
        self.requests: list[tuple[str, str, dict | None, dict]] = []
        self.script: list = []  # Answers (or exceptions) for the next "changes" calls.
        self.capability_answer = httpx.Response(
            200, json={"contract_version": "1", "add_only_auth": True, "batch_limit": 100, "ready": True}
        )
        self.lose_next_answer = False
        self.old_employee_days = 0

    def hold(self, event: AttendanceEvent, cnic: str = A, **changes) -> None:
        self.rows[event.event_uid] = {
            "cnic": cnic, "serial": event.device_serial, "user_id": event.user_id,
            "mobile": False, **changes,
        }

    def calls(self, path: str) -> list[dict | None]:
        return [body for _method, name, body, _headers in self.requests if name == path]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        name = request.url.path.rsplit("/", 1)[-1]
        body = json.loads(request.content) if request.content else None
        self.requests.append((request.method, name, body, dict(request.headers)))
        assert "/add_cnic_change/" in request.url.path
        assert "?" not in str(request.url)
        if name == "capabilities":
            answer = self.capability_answer
            if isinstance(answer, Exception):
                raise answer
            return answer
        if name == "preview":
            return httpx.Response(200, json={
                "success": True, "old_cnic_in_hr": body["old_cnic"] in self.hr,
                "new_cnic_in_hr": body["new_cnic"] in self.hr,
                "old_cnic_rows": sum(row["cnic"] == body["old_cnic"] for row in self.rows.values()),
                "old_cnic_unsynced_rows": 0,
            })
        assert name == "changes"
        if self.script:
            answer = self.script.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        results = [self._move(body, item) for item in body["items"]]
        if self.lose_next_answer:
            self.lose_next_answer = False
            raise httpx.ReadTimeout("the answer was lost")
        return httpx.Response(200, json={
            "success": True, "new_cnic_in_hr": body["new_cnic"] in self.hr,
            "old_cnic_in_hr": any(item["old_cnic"] in self.hr for item in body["items"]),
            "results": results, "old_employee_days": self.old_employee_days,
        })

    def _move(self, body: dict, item: dict) -> dict:
        uid = item["event_uid"]
        row = self.rows.get(uid)
        if row is None:
            return {"event_uid": uid, "state": "NOT_IN_ORACLE"}
        if row["mobile"]:
            return {"event_uid": uid, "state": "REVIEW", "code": "NOT_BIOMETRIC"}
        if row["serial"] != body["device_serial"] or row["user_id"] != body["user_id"]:
            return {"event_uid": uid, "state": "REVIEW", "code": "SOURCE_MISMATCH"}
        if row["cnic"] == body["new_cnic"]:
            return {"event_uid": uid, "state": "ALREADY"}
        if row["cnic"] == item["old_cnic"]:
            row["cnic"] = body["new_cnic"]
            return {"event_uid": uid, "state": "UPDATED"}
        return {"event_uid": uid, "state": "REVIEW", "code": "OTHER_CNIC"}

    @property
    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self)


def step(oracle: FakeOracle) -> cc.Step:
    return asyncio.run(cc.advance_once(transport=oracle.transport))


def drain(oracle: FakeOracle, limit: int = 40) -> list[cc.Step]:
    steps = []
    for _ in range(limit):
        current = step(oracle)
        steps.append(current)
        if not current.worked:
            break
    return steps


def start(db, *, old: str = A, new: str = B, punches: int = 0, in_oracle: FakeOracle | None = None,
          decision: str = "UPDATE", connector: Connector | None = None):
    """A user whose CNIC went old -> new, recorded as an operator edit."""
    connector = connector or make_connector(db)
    snapshot(db, connector, [person(new)])
    user = user_of(db, connector)
    events = [punch(db, connector, cnic=old) for _ in range(punches)]
    if in_oracle is not None:
        for event in events:
            in_oracle.hold(event, old)
    job = cc.record_change(
        db, user=user, old_cnic_encrypted=encrypt_cnic(old), old_cnic_lookup_hash=cnic_lookup(old),
        old_cnic_last4=old[-4:], source="OPERATOR_EDIT", actor=ADMIN, decision=decision,
    )
    db.commit()
    return connector, user, job, events


def record(db, user, old: str, *, source="OPERATOR_EDIT", decision="UPDATE", **more):
    return cc.record_change(
        db, user=user, old_cnic_encrypted=encrypt_cnic(old), old_cnic_lookup_hash=cnic_lookup(old),
        old_cnic_last4=old[-4:], source=source, actor=ADMIN, decision=decision, **more,
    )


def set_cnic(user: DeviceUser, cnic: str | None) -> None:
    user.cnic_encrypted = encrypt_cnic(cnic) if cnic else None
    user.cnic_lookup_hash = cnic_lookup(cnic) if cnic else None
    user.cnic_last4 = cnic[-4:] if cnic else None


def reload_job(sessions, job) -> Job:
    with sessions() as db:
        return db.get(Job, job.id)


def items_of(sessions, job) -> list[Item]:
    with sessions() as db:
        return db.scalars(select(Item).where(Item.job_id == job.id).order_by(Item.id)).all()


def event_cnic(sessions, event) -> str | None:
    with sessions() as db:
        return decrypt_cnic(db.get(AttendanceEvent, event.id).cnic_encrypted)


def make_due(sessions, job, *, age_items: bool = True) -> None:
    """Move the job's (and its pending punches') wait into the past."""
    with sessions() as db:
        row = db.get(Job, job.id)
        if row.next_attempt_at is not None:
            row.next_attempt_at = utc_now() - timedelta(seconds=1)
        if age_items:
            for item in db.scalars(select(Item).where(Item.job_id == job.id, Item.state == "PENDING")):
                item.updated_at = utc_now() - timedelta(hours=1)
        db.commit()


def assert_counters(sessions, job) -> Job:
    """The job's counters always equal what its items say (pending check items count nowhere)."""
    with sessions() as db:
        row = db.get(Job, job.id)
        states = dict(db.execute(
            select(Item.state, func.count(Item.id))
            .where(Item.job_id == job.id, ~cc._pending_check())
            .group_by(Item.state)
        ).all())
        assert row.total_items == sum(states.values())
        assert row.oracle_updated == states.get("ORACLE_UPDATED", 0)
        assert row.oracle_already == states.get("ORACLE_ALREADY", 0)
        assert row.local_updated == states.get("LOCAL_UPDATED", 0)
        assert row.needs_review == states.get("NEEDS_REVIEW", 0)
        assert row.remaining == states.get("PENDING", 0)
        return row


def audits(sessions, action: str | None = None) -> list[AuditEvent]:
    with sessions() as db:
        statement = select(AuditEvent).order_by(AuditEvent.id)
        if action:
            statement = statement.where(AuditEvent.action == action)
        return db.scalars(statement).all()


# --------------------------------------------------------------------------
# Recording a change
# --------------------------------------------------------------------------


def test_only_a_valid_to_different_valid_cnic_of_an_active_user_is_recorded(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        # Missing -> valid: those punches were never sent under a CNIC.
        assert cc.record_change(
            db, user=user, old_cnic_encrypted=None, old_cnic_lookup_hash=None, old_cnic_last4=None,
            source="TERMINAL", actor="connector:x", decision="PENDING",
        ) is None
        assert record(db, user, B) is None  # The same CNIC.
        set_cnic(user, None)
        assert record(db, user, A) is None  # Valid -> missing.
        set_cnic(user, B)
        user.lifecycle_state = "DELETED"
        assert record(db, user, A) is None  # Not on the terminal any more.
        user.lifecycle_state = "ACTIVE"
        job = record(db, user, A)
        db.commit()
        assert job.status == "QUEUED" and job.decision == "UPDATE" and job.source == "OPERATOR_EDIT"
        assert job.device_user_id == user.id and job.user_id == "1034"
        assert job.connector_id == connector.id and job.zkt_device_id == connector.zkt_device.id
        assert job.terminal_serial == SERIAL and job.display_name == "Hamid"
        assert job.old_cnic_lookup_hash == cnic_lookup(A) and job.old_cnic_last4 == A[-4:]
        assert job.new_cnic_lookup_hash == cnic_lookup(B) and job.new_cnic_last4 == B[-4:]
        assert decrypt_cnic(job.old_cnic_encrypted) == A and decrypt_cnic(job.new_cnic_encrypted) == B
        assert A not in job.old_cnic_encrypted and B not in job.new_cnic_encrypted
        assert job.from_hashes == [cnic_lookup(A)]
        assert job.decided_by == ADMIN and job.decided_at is not None and job.created_by == ADMIN
        assert db.scalar(select(func.count(Job.id))) == 1


@pytest.mark.parametrize("decision,status,decided,finished", [
    ("UPDATE", "QUEUED", True, False),
    ("KEEP", "KEPT", True, True),
    ("PENDING", "AWAITING_DECISION", False, False),
])
def test_the_decision_sets_the_first_state(store, decision, status, decided, finished):
    with store() as db:
        _connector, _user, job, _events = start(db, decision=decision)
        assert job.status == status and job.decision == decision
        assert (job.decided_by is not None) is decided
        assert (job.finished_at is not None) is finished
    recorded = audits(store, "CNIC_CHANGE_RECORDED")
    assert len(recorded) == 1
    assert recorded[0].target_type == "cnic_change" and recorded[0].target_id == job.job_id
    assert recorded[0].after["old_cnic"] == mask_cnic(A) and recorded[0].after["new_cnic"] == mask_cnic(B)


def test_a_newer_change_supersedes_the_unfinished_one_and_covers_its_cnics(store):
    with store() as db:
        _connector, user, first, _events = start(db)  # A -> B
        set_cnic(user, C)
        second = record(db, user, B)  # B -> C
        db.commit()
        assert first.status == "SUPERSEDED" and first.superseded_by_id == second.id
        assert first.finished_at is not None and first.next_attempt_at is None
        assert second.status == "QUEUED"
        assert second.from_hashes == [cnic_lookup(B), cnic_lookup(A)]
        # Changed back to A: A is simply the new target and leaves the list.
        set_cnic(user, A)
        third = record(db, user, C)
        db.commit()
        assert second.status == "SUPERSEDED" and second.superseded_by_id == third.id
        assert third.from_hashes == [cnic_lookup(C), cnic_lookup(B)]
        assert third.new_cnic_lookup_hash == cnic_lookup(A)
        assert db.scalar(select(func.count(Job.id)).where(Job.status.in_(cc.UNFINISHED))) == 1
    superseded = audits(store, "CNIC_CHANGE_SUPERSEDED")
    assert [row.target_id for row in superseded] == [first.job_id, second.job_id]
    assert superseded[0].after["superseded_by"] == second.job_id


def test_a_finished_change_is_not_superseded_and_its_cnics_are_not_carried_over(store):
    with store() as db:
        _connector, user, first, _events = start(db, decision="KEEP")  # A -> B, kept
        set_cnic(user, C)
        second = record(db, user, B)
        db.commit()
        assert first.status == "KEPT" and first.superseded_by_id is None
        assert second.from_hashes == [cnic_lookup(B)]


def test_recording_is_idempotent_on_the_command_and_on_the_key(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        first = record(db, user, A, command_id=41)
        assert record(db, user, A, command_id=41).id == first.id
        keyed = record(db, user, A, idempotency_key="manual-key-0001")
        assert keyed.id == first.id  # The very correction already under way.
        set_cnic(user, C)
        other = record(db, user, B, idempotency_key="manual-key-0002")
        assert record(db, user, B, idempotency_key="manual-key-0002").id == other.id
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 2


def test_a_failure_while_recording_never_fails_the_user_update(store, monkeypatch, caplog):
    def broken(*_args, **_kwargs):
        raise RuntimeError(f"database said no about {A}")

    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        monkeypatch.setattr(cc, "_record", broken)
        user.display_name = "Hamid Khan"  # The surrounding update.
        with caplog.at_level(logging.DEBUG):
            assert record(db, user, A) is None
        db.commit()
        assert db.get(DeviceUser, user.id).display_name == "Hamid Khan"
        assert db.scalar(select(func.count(Job.id))) == 0
    failed = audits(store, "CNIC_CHANGE_RECORD_FAILED")
    assert len(failed) == 1 and failed[0].after == {"source": "OPERATOR_EDIT", "error": "RuntimeError"}
    assert "could not be recorded" in caplog.text and A not in caplog.text


def test_an_unknown_source_or_decision_is_refused_without_raising(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        assert record(db, user, A, source="SOMETHING") is None
        assert record(db, user, A, decision="MAYBE") is None
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 0


def test_the_operator_edit_decides_the_change_the_terminal_showed_first(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(B)])
        user = user_of(db, connector)
        shown = record(db, user, A, source="TERMINAL", decision="PENDING")
        assert shown.status == "AWAITING_DECISION"
        decided = record(db, user, A, decision="KEEP", command_id=7)
        db.commit()
        assert decided.id == shown.id and db.scalar(select(func.count(Job.id))) == 1
        assert decided.status == "KEPT" and decided.source == "OPERATOR_EDIT"
        assert decided.command_id == 7 and decided.decided_by == ADMIN


def test_a_backup_board_does_not_record_the_same_terminal_change_twice(store):
    with store() as db:
        main = make_connector(db)
        backup = make_connector(db, mac="e0:72:a1:00:00:52", zone="LF-ZONE-SWAT-01-DUP")
        main.redundancy_role, backup.redundancy_role = "PRIMARY", "BACKUP"
        backup.primary_connector_id = main.id
        db.flush()
        snapshot(db, main, [person(A)])
        snapshot(db, backup, [person(A)])
        snapshot(db, backup, [person(B)])  # The backup board sees the change first.
        waiting = db.scalars(select(Job)).one()
        assert waiting.connector_id == backup.id and waiting.status == "AWAITING_DECISION"
        snapshot(db, main, [person(B)])  # The main board sees the same change: not a second one.
        assert db.scalar(select(func.count(Job.id))) == 1
        # An operator edit on the main board replaces the backup's waiting change.
        # Nobody decided that one, so its CNIC is not moved along.
        set_cnic(user_of(db, main), C)
        edit = record(db, user_of(db, main), B)
        db.commit()
        assert waiting.status == "SUPERSEDED" and waiting.superseded_by_id == edit.id
        assert edit.from_hashes == [cnic_lookup(B)]
        snapshot(db, backup, [person(C)])  # The backup board now reads the edit: nothing new.
        assert db.scalar(select(func.count(Job.id))) == 2


# --------------------------------------------------------------------------
# The two hooks, through the real service functions
# --------------------------------------------------------------------------


def test_a_stable_complete_snapshot_with_a_different_cnic_waits_for_the_operator(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(None)])
        snapshot(db, connector, [person(A)])  # Missing -> valid is not a change.
        assert db.scalar(select(func.count(Job.id))) == 0
        snapshot(db, connector, [person(B)], stable=False)  # Not stable: no decision asked.
        assert db.scalar(select(func.count(Job.id))) == 0
        snapshot(db, connector, [person(A)], stable=False)
        snapshot(db, connector, [person(B), person(C, "Sara", "8", "2000")])
        db.commit()
        job = db.scalars(select(Job)).one()
        assert job.source == "TERMINAL" and job.status == "AWAITING_DECISION"
        assert job.decision == "PENDING" and job.decided_by is None
        assert job.created_by == f"connector:{connector.connector_id}"
        assert job.old_cnic_lookup_hash == cnic_lookup(A) and job.new_cnic_lookup_hash == cnic_lookup(B)
        assert decrypt_cnic(job.old_cnic_encrypted) == A
        # The same list again shows no difference.
        snapshot(db, connector, [person(B), person(C, "Sara", "8", "2000")])
        # Valid -> missing is not a change.
        snapshot(db, connector, [person(B), person(None, "Sara", "8", "2000")])
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 1


def test_a_partial_snapshot_never_records_a_change(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        snapshot(db, connector, [person(B)], complete=False)
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 0


def test_a_uid_given_to_another_user_id_is_not_a_cnic_change(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        snapshot(db, connector, [person(B, "Sara", "7", "2000")])  # UID 7 is now user 2000.
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 0


def test_the_hikvision_user_path_records_the_change_the_same_way(store):
    with store() as db:
        connector = make_connector(db)
        connector.firmware_family = "hikvision"
        users = [UserSnapshotRow(uid="1034", user_id="1034", name=f"Hamid-{A}")]
        for name in (f"Hamid-{A}", f"Hamid-{B}"):
            users[0] = UserSnapshotRow(uid="1034", user_id="1034", name=name)
            service._replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
                snapshot_id=uuid4().hex, complete=True, stable=True,
                reason="HIKVISION_MATCHING_PROFILE_SCANS", observed_at=utc_now(), users=users,
            ))
        db.commit()
        job = db.scalars(select(Job)).one()
        assert job.source == "TERMINAL" and job.status == "AWAITING_DECISION"


def edit(db, connector, user, *, cnic=B, key="edit-0001", **more):
    return update_device_user_command(
        db, connector=connector, user=user, display_name=None, cnic=cnic, shift_worker=None,
        privilege=None, expected_version=user.row_version, idempotency_key=key, actor=ADMIN, **more,
    )


def succeed(db, connector, command, status="SUCCEEDED"):
    apply_command_update(
        db, connector=connector, command_id=command.command_id, status=status,
        result={"verified_privilege": 0}, error_code=None if status == "SUCCEEDED" else "ZKT_USER_WRITE_FAILED",
        error_message=None,
    )


@pytest.mark.parametrize("choice,decision,status", [
    # No choice came with the edit: nothing is moved before the operator is asked.
    (None, "PENDING", "AWAITING_DECISION"),
    ("UPDATE", "UPDATE", "QUEUED"), ("KEEP", "KEEP", "KEPT"),
])
def test_a_successful_operator_edit_records_the_change_with_its_decision(store, choice, decision, status):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        user = user_of(db, connector)
        more = {"past_attendance": choice} if choice else {}
        command = edit(db, connector, user, **more)
        stored = decrypt_json(command.desired_state_encrypted)
        assert stored["previous_cnic"] == A and stored.get("past_attendance") == choice
        # Neither key is ever sent to the device.
        wire = serialize_command(command)["desired_state"]
        assert set(wire) == {"user_key", "display_name", "cnic", "shift_worker", "privilege", "machine_name"}
        assert db.scalar(select(func.count(Job.id))) == 0  # Nothing until the terminal confirms.
        succeed(db, connector, command)
        db.commit()
        job = db.scalars(select(Job)).one()
        assert job.source == "OPERATOR_EDIT" and job.decision == decision and job.status == status
        assert job.command_id == command.id and job.created_by == ADMIN
        assert job.decided_by == (ADMIN if choice else None)
        assert job.old_cnic_lookup_hash == cnic_lookup(A) and job.new_cnic_lookup_hash == cnic_lookup(B)
        # The result arriving again changes nothing, and the next snapshot sees no difference.
        succeed(db, connector, command)
        snapshot(db, connector, [person(B)])
        db.commit()
        assert db.scalar(select(func.count(Job.id))) == 1


def test_the_device_sends_its_user_list_before_the_result_and_it_is_still_one_change(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        user = user_of(db, connector)
        command = edit(db, connector, user, past_attendance="UPDATE")
        snapshot(db, connector, [person(B)])  # Firmware order: the fresh list first.
        waiting = db.scalars(select(Job)).one()
        assert waiting.source == "TERMINAL" and waiting.status == "AWAITING_DECISION"
        succeed(db, connector, command)
        db.commit()
        job = db.scalars(select(Job)).one()
        assert job.id == waiting.id and job.source == "OPERATOR_EDIT" and job.status == "QUEUED"
        assert job.decision == "UPDATE" and job.decided_by == ADMIN and job.command_id == command.id
        assert [row.action for row in db.scalars(
            select(AuditEvent).where(AuditEvent.target_type == "cnic_change").order_by(AuditEvent.id)
        )] == ["CNIC_CHANGE_RECORDED", "CNIC_CHANGE_DECIDED"]


def test_a_failed_edit_or_an_edit_that_keeps_the_cnic_records_nothing(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        user = user_of(db, connector)
        failed = edit(db, connector, user, key="edit-fails")
        succeed(db, connector, failed, status="FAILED")
        assert decrypt_cnic(user.cnic_encrypted) == A
        renamed = update_device_user_command(
            db, connector=connector, user=user, display_name="Hameed", cnic=None, shift_worker=None,
            privilege=None, expected_version=user.row_version, idempotency_key="rename-only",
            actor=ADMIN, past_attendance="UPDATE",
        )
        assert "previous_cnic" not in decrypt_json(renamed.desired_state_encrypted)
        assert "past_attendance" not in decrypt_json(renamed.desired_state_encrypted)
        succeed(db, connector, renamed)
        db.commit()
        assert user.display_name == "Hameed" and db.scalar(select(func.count(Job.id))) == 0


def test_a_first_cnic_given_by_an_operator_is_not_a_change(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(None)])
        user = user_of(db, connector)
        command = edit(db, connector, user, cnic=A)
        assert "previous_cnic" not in decrypt_json(command.desired_state_encrypted)
        succeed(db, connector, command)
        db.commit()
        assert decrypt_cnic(user.cnic_encrypted) == A and db.scalar(select(func.count(Job.id))) == 0


# --------------------------------------------------------------------------
# Which punches
# --------------------------------------------------------------------------


def test_freeze_selects_exactly_the_terminal_users_punches_under_the_old_cnic(store):
    boundary = datetime(2026, 11, 19, 19, 0, tzinfo=timezone.utc)  # 20 Nov 00:00 in Pakistan.
    with store() as db:
        connector = make_connector(db)
        other = make_connector(db, mac="e0:72:a1:00:00:53", zone="LF-ZONE-DIR-01", serial=OTHER_SERIAL)
        replaced = make_connector(db, mac="e0:72:a1:00:00:54", zone="LF-ZONE-SWAT-OLD", serial=SERIAL)
        _c, user, job, _e = start(db, connector=connector)
        after = boundary + timedelta(days=3)
        expected = {
            "same terminal": punch(db, connector, when=after),
            "replaced board, same serial": punch(db, replaced, when=after),
            "no serial, this board": punch(db, connector, serial=None, when=after),
            "at the first second of the day": punch(db, connector, when=boundary),
        }
        # Delivered, and the dashboard cannot say which CNIC Oracle has: Oracle is asked.
        checked = {
            "already the new CNIC": punch(db, connector, cnic=B, when=after),
            "no CNIC": punch(db, connector, cnic=None, when=after),
        }
        left_out = {
            "another CNIC": punch(db, connector, cnic=C, when=after),
            "another terminal user": punch(db, connector, user_id="2000", when=after),
            "another terminal": punch(db, other, when=after),
            "no serial, another board": punch(db, other, serial=None, when=after),
            "before the start date": punch(db, connector, when=boundary - timedelta(seconds=1)),
        }
        job.from_date = date(2026, 11, 20)
        assert cc.freeze(db, job) == len(expected)
        db.commit()
        every = db.scalars(select(Item).where(Item.job_id == job.id)).all()
        checks = [row for row in every if row.result_code == "CHECK"]
        assert {row.attendance_event_id for row in checks} == {event.id for event in checked.values()}
        rows = [row for row in every if row not in checks]
        assert {row.attendance_event_id for row in rows} == {event.id for event in expected.values()}
        assert not {row.attendance_event_id for row in rows} & {event.id for event in left_out.values()}
        for row in rows:
            event = db.get(AttendanceEvent, row.attendance_event_id)
            assert row.state == "PENDING" and row.event_uid == event.event_uid
            assert row.before_cnic_lookup_hash == cnic_lookup(A)
            assert decrypt_cnic(row.before_cnic_encrypted) == A
            assert ensure_utc(row.device_event_time) == ensure_utc(event.device_event_time)
        assert job.frozen_at is not None and job.total_items == job.remaining == len(expected)
        # A repeat is harmless, and without a start date the older punch is covered too.
        assert cc.freeze(db, job) == len(expected)
        job.from_date = None
        assert cc.freeze(db, job) == len(expected) + 1
        db.commit()
    assert_counters(store, job)


def test_freeze_covers_every_cnic_the_superseded_change_had_not_moved(store):
    with store() as db:
        connector, user, _first, _e = start(db)  # A -> B
        under_a, under_b = punch(db, connector, cnic=A), punch(db, connector, cnic=B)
        under_c = punch(db, connector, cnic=C)
        set_cnic(user, C)
        second = record(db, user, B)  # B -> C, also covering A
        cc.freeze(db, second)
        db.commit()
        rows = {row.attendance_event_id: row for row in db.scalars(select(Item).where(Item.job_id == second.id))}
        # The punch with the new CNIC already is only checked in Oracle.
        assert rows.pop(under_c.id).result_code == "CHECK" and second.total_items == 2
        assert set(rows) == {under_a.id, under_b.id}
        assert decrypt_cnic(rows[under_a.id].before_cnic_encrypted) == A
        assert decrypt_cnic(rows[under_b.id].before_cnic_encrypted) == B


def test_a_terminal_without_a_serial_covers_only_its_own_board(store):
    with store() as db:
        connector = make_connector(db, serial=None)
        other = make_connector(db, mac="e0:72:a1:00:00:55", zone="LF-ZONE-DIR-02", serial=None)
        _c, _user, job, _e = start(db, connector=connector)
        own = punch(db, connector, serial=None)
        punch(db, other, serial=None)
        punch(db, other, serial=SERIAL)
        assert job.terminal_serial is None and cc.freeze(db, job) == 1
        db.commit()
        assert db.scalars(select(Item.attendance_event_id)).all() == [own.id]


# --------------------------------------------------------------------------
# The worker
# --------------------------------------------------------------------------


def test_a_full_run_corrects_oracle_and_the_dashboard_and_nothing_else(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 2)
    oracle = FakeOracle()
    oracle.hr.add(B)
    with store() as db:
        connector, _user, job, events = start(db, punches=5, in_oracle=oracle)
        before = {
            event.id: (event.event_uid, ensure_utc(event.device_event_time), event.punch,
                       event.user_id, event.device_serial, event.captured_cnic_lookup_hash,
                       event.display_name, event.ords_status)
            for event in events
        }
        public_connector_id = connector.connector_id
    steps = drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.finished_at is not None and done.started_at is not None
    assert (done.total_items, done.oracle_updated, done.remaining) == (5, 5, 0)
    assert done.new_cnic_in_hr is True and done.old_cnic_in_hr is False
    assert done.wait_code is None and done.lease_owner is None and done.next_attempt_at is None
    # Three requests of at most two punches; one capability check for the whole run.
    changes = oracle.calls("changes")
    assert [len(body["items"]) for body in changes] == [2, 2, 1]
    assert len(oracle.calls("capabilities")) == 1
    first = changes[0]
    assert set(first) == {"contract_version", "change_id", "requested_by", "device_serial",
                          "user_id", "new_cnic", "items"}
    assert first["contract_version"] == "1" and first["change_id"] == job.job_id
    assert first["requested_by"] == ADMIN and first["device_serial"] == SERIAL
    assert first["user_id"] == "1034" and first["new_cnic"] == B
    assert all(set(item) == {"event_uid", "old_cnic"} and item["old_cnic"] == A for item in first["items"])
    method, _name, _body, headers = oracle.requests[-1]
    assert method == "POST" and headers["x-api-username"] == "synthetic-repair-user"
    assert headers["x-api-password"] == PASSWORD
    assert all(row["cnic"] == B for row in oracle.rows.values())
    with store() as db:
        for event_id, unchanged in before.items():
            event = db.get(AttendanceEvent, event_id)
            assert decrypt_cnic(event.cnic_encrypted) == B
            assert event.cnic_lookup_hash == cnic_lookup(B) and event.cnic_last4 == B[-4:]
            assert event.identity_repair_reason == "CNIC_CHANGE" and event.identity_repaired_at is not None
            assert (event.event_uid, ensure_utc(event.device_event_time), event.punch,
                    event.user_id, event.device_serial, event.captured_cnic_lookup_hash,
                    event.display_name, event.ords_status) == unchanged
        assert {row.state for row in db.scalars(select(Item))} == {"ORACLE_UPDATED"}
    # Every step that changed the job told the browser, on the users topic.
    published = [event for current in steps for event in current.events]
    assert published and published[-1] == {
        "job_id": job.job_id, "status": "COMPLETED", "connector_id": public_connector_id}
    assert BROWSER_TOPICS["cnic_change"] == "users"
    actions = [row.action for row in audits(store) if row.target_type == "cnic_change"]
    assert actions == ["CNIC_CHANGE_RECORDED", "CNIC_CHANGE_STARTED", "CNIC_CHANGE_COMPLETED"]
    completed = audits(store, "CNIC_CHANGE_COMPLETED")[0]
    assert completed.after["counts"]["updated"] == 5 and completed.outcome == "COMPLETED"
    assert not step(oracle).worked and len(oracle.calls("changes")) == 3


def test_a_change_without_past_punches_completes_without_asking_oracle_to_change_anything(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db)
    assert step(oracle).status == "COMPLETED"
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.total_items == 0 and not oracle.calls("changes")
    with store() as db:
        shown = cc.serialize(db.get(Job, job.id), db)
    assert shown["detail_text"] == "No past punches needed correcting."
    assert shown["progress_percent"] == 100


def test_every_oracle_answer_settles_its_punch(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        updated, already = punch(db, connector), punch(db, connector)
        not_sent, queued = punch(db, connector, status="PENDING", outbox=None), punch(db, connector, status="PENDING")
        other, mismatch, mobile = punch(db, connector), punch(db, connector), punch(db, connector)
        oracle.hold(updated, A)
        oracle.hold(already, B)
        oracle.hold(other, C)
        oracle.hold(mismatch, A, serial=OTHER_SERIAL)
        oracle.hold(mobile, A, mobile=True)
        db.commit()
    oracle.old_employee_days = 3
    oracle.hr.add(A)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION"
    assert (done.oracle_updated, done.oracle_already, done.local_updated, done.needs_review) == (1, 1, 2, 3)
    assert done.old_cnic_in_hr is True and done.new_cnic_in_hr is False and done.old_employee_days == 3
    states = {row.attendance_event_id: (row.state, row.result_code) for row in items_of(store, job)}
    assert states[updated.id] == ("ORACLE_UPDATED", None)
    assert states[already.id] == ("ORACLE_ALREADY", None)
    assert states[not_sent.id] == states[queued.id] == ("LOCAL_UPDATED", None)
    assert states[other.id] == ("NEEDS_REVIEW", "OTHER_CNIC")
    assert states[mismatch.id] == ("NEEDS_REVIEW", "SOURCE_MISMATCH")
    assert states[mobile.id] == ("NEEDS_REVIEW", "NOT_BIOMETRIC")
    assert all(row.settled_at is not None for row in items_of(store, job))
    # Corrected and not-yet-sent punches carry the new CNIC; a punch to look at is left alone.
    for event in (updated, already, not_sent, queued):
        assert event_cnic(store, event) == B
    for event in (other, mismatch, mobile):
        assert event_cnic(store, event) == A
    with store() as db:
        # Only a punch Oracle holds is marked as repaired.
        assert db.get(AttendanceEvent, updated.id).identity_repair_reason == "CNIC_CHANGE"
        assert db.get(AttendanceEvent, already.id).identity_repair_reason == "CNIC_CHANGE"
        assert db.get(AttendanceEvent, queued.id).identity_repair_reason is None
        assert db.get(AttendanceEvent, queued.id).identity_repaired_at is None
        assert db.get(AttendanceEvent, queued.id).ords_status == "PENDING"
        detail = cc.job_detail(db, db.get(Job, job.id))
    assert [row["code"] for row in detail["items"]] == ["OTHER_CNIC", "SOURCE_MISMATCH", "NOT_BIOMETRIC"]
    assert detail["items"][0] == {
        "event_time": detail["items"][0]["event_time"], "punch": "0", "state": "NEEDS_REVIEW",
        "code": "OTHER_CNIC", "text": "Oracle holds a different CNIC for this punch. Ask HR which CNIC is right.",
    }
    assert detail["job"]["detail_text"] == "2 of 7 punches corrected in Oracle. 3 punches need a look."
    assert audits(store, "CNIC_CHANGE_COMPLETED")[0].outcome == "COMPLETED_WITH_ATTENTION"


def test_a_lost_answer_just_repeats_the_batch(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=3, in_oracle=oracle)
    oracle.lose_next_answer = True  # Oracle moved the punches; the answer never arrived.
    lost = step(oracle)
    assert not lost.worked and lost.reason == "ORDS_UNAVAILABLE"
    waiting = assert_counters(store, job)
    assert waiting.status == "WAITING_ORACLE" and waiting.wait_code == "ORDS_UNAVAILABLE"
    assert waiting.remaining == 3 and all(row["cnic"] == B for row in oracle.rows.values())
    assert all(event_cnic(store, event) == A for event in events)  # Nothing saved yet.
    assert not step(oracle).worked and len(oracle.calls("changes")) == 1  # Not due yet.
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.oracle_already == 3 and done.wait_code is None
    assert all(event_cnic(store, event) == B for event in events)
    assert oracle.calls("changes")[0] == oracle.calls("changes")[1]


def test_a_crash_after_the_oracle_answer_and_before_the_commit_repeats_the_batch(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
    real = cc._apply_answer

    def crash(*_args):
        raise SystemError("the process died here")

    monkeypatch.setattr(cc, "_apply_answer", crash)
    with pytest.raises(SystemError):
        step(oracle)
    crashed = assert_counters(store, job)
    assert crashed.status == "RUNNING" and crashed.remaining == 2 and crashed.lease_owner == cc.WORKER_ID
    assert all(event_cnic(store, event) == A for event in events)
    monkeypatch.setattr(cc, "_apply_answer", real)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.oracle_already == 2
    assert all(event_cnic(store, event) == B for event in events)


def test_a_lease_of_another_worker_is_respected_until_it_expires(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
        job = db.get(Job, job.id)
        job.lease_owner, job.lease_expires_at = "another-worker", utc_now() + timedelta(seconds=60)
        db.commit()
    assert not step(oracle).worked and not oracle.calls("changes")
    with store() as db:
        db.get(Job, job.id).lease_expires_at = utc_now() - timedelta(seconds=1)
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED"


@pytest.mark.parametrize("failure,code", [
    (httpx.ConnectError("no route"), "ORDS_UNAVAILABLE"),
    (httpx.ReadTimeout("slow"), "ORDS_UNAVAILABLE"),
    (httpx.Response(408), "ORDS_BUSY"),
    (httpx.Response(429), "ORDS_BUSY"),
    (httpx.Response(503, text="<html>down</html>"), "ORDS_SERVER_ERROR"),
])
def test_a_passing_failure_waits_with_backoff_and_recovers(store, monkeypatch, failure, code):
    monkeypatch.setattr(settings, "cnic_change_retry_max_seconds", 30)
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
    delays = []
    for _attempt in range(5):
        oracle.script.append(failure)
        make_due(store, job)
        failed = step(oracle)
        assert not failed.worked and failed.reason == code
        waiting = assert_counters(store, job)
        assert waiting.status == "WAITING_ORACLE" and waiting.wait_code == code
        assert waiting.wait_message and waiting.wait_since is not None and waiting.lease_owner is None
        # Measured from the moment the failure was saved (the same clock
        # reading sets both), so a slow step on a busy machine cannot shift it.
        delays.append(round(
            (ensure_utc(waiting.next_attempt_at) - ensure_utc(waiting.updated_at)).total_seconds()))
    assert delays == [5, 10, 20, 30, 30]  # 5 s doubling, capped.
    assert reload_job(store, job).attempt_count == 5 and all(event_cnic(store, e) == A for e in events)
    since = reload_job(store, job).wait_since
    assert failed.events[-1]["status"] == "WAITING_ORACLE"
    with store() as db:
        shown = cc.serialize(db.get(Job, job.id), db)
    assert shown["waiting"]["code"] == code and shown["waiting"]["since"] == ensure_utc(since).isoformat()
    assert shown["waiting"]["next_try_at"] is not None and shown["can"]["retry"] is True
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.wait_code is None and done.wait_since is None
    assert done.attempt_count == 0 and all(event_cnic(store, event) == B for event in events)


def test_an_oracle_500_shows_only_its_numbers(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
    oracle.script.append(httpx.Response(500, json={
        "success": False, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": -1400,
        "failure_line": 212, "detail": f"ORA-01400 near {A}",
    }))
    assert step(oracle).reason == "ORDS_SERVER_ERROR"
    waiting = reload_job(store, job)
    assert waiting.wait_message == "Oracle reported a problem (code -1400, line 212)."
    assert A not in waiting.wait_message


@pytest.mark.parametrize("answer,code", [
    (httpx.Response(401, json={"error_code": "ADD_ONLY_AUTH_REQUIRED"}), "ORDS_AUTHENTICATION_FAILED"),
    (httpx.Response(403), "ORDS_AUTHENTICATION_FAILED"),
    (httpx.Response(404, text="Not Found"), "ORACLE_SIDE_NOT_INSTALLED"),
    (httpx.Response(200, json={"contract_version": "1", "add_only_auth": True, "batch_limit": 100,
                               "ready": False}), "ORACLE_SIDE_NOT_READY"),
    (httpx.Response(200, json={"contract_version": "2", "add_only_auth": True, "batch_limit": 100,
                               "ready": True}), "ORACLE_SIDE_NOT_READY"),
    (httpx.Response(200, json={"contract_version": "1", "add_only_auth": True, "batch_limit": 0,
                               "ready": True}), "ORACLE_SIDE_NOT_READY"),
    (httpx.ConnectError("no route"), "ORDS_UNAVAILABLE"),
])
def test_a_failed_capability_check_leaves_every_job_untouched(store, answer, code):
    oracle = FakeOracle()
    oracle.capability_answer = answer
    with store() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
        untouched = (job.status, ensure_utc(job.updated_at), ensure_utc(job.next_attempt_at))
    for _ in range(3):
        stopped = step(oracle)
        assert not stopped.worked and stopped.reason == code and not stopped.events
    # Asked once and remembered; no job, punch or Oracle row was touched.
    assert len(oracle.calls("capabilities")) == 1 and not oracle.calls("changes")
    same = reload_job(store, job)
    assert (same.status, ensure_utc(same.updated_at), ensure_utc(same.next_attempt_at)) == untouched
    assert same.frozen_at is None and same.lease_owner is None and not items_of(store, job)
    status = cc.oracle_status()
    assert status["ready"] is False and status["code"] == code and status["text"]
    assert status["since"] and status["next_check_at"]
    with store() as db:
        shown = cc.serialize(db.get(Job, job.id), db)
        assert cc.summary(db)["oracle_ready"] is False
    assert shown["status"] == "QUEUED" and shown["status_text"] == "Waiting for Oracle"
    assert shown["waiting"]["code"] == code and shown["can"]["retry"] is True
    # Asked again after the wait; once Oracle is ready the job runs.
    oracle.capability_answer = FakeOracle().capability_answer
    cc._expire_capabilities()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED"
    assert cc.oracle_status()["ready"] is True and cc.oracle_status()["code"] is None
    assert all(event_cnic(store, event) == B for event in events)


@pytest.mark.parametrize("answer,code", [
    (httpx.Response(401), "ORDS_AUTHENTICATION_FAILED"),
    (httpx.Response(404), "ORACLE_SIDE_NOT_INSTALLED"),
    (httpx.Response(409, json={"success": False, "error_code": "NOT_READY"}), "ORACLE_SIDE_NOT_READY"),
])
def test_a_refused_sign_in_or_a_missing_oracle_side_stops_cleanly(store, answer, code):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
    oracle.script.append(answer)
    stopped = step(oracle)
    assert not stopped.worked and stopped.reason == code
    same = assert_counters(store, job)
    # The job is not marked as failed or waiting: there is one shared reason.
    assert same.status == "RUNNING" and same.wait_code is None and same.lease_owner is None
    assert same.remaining == 2 and all(event_cnic(store, event) == A for event in events)
    assert cc.oracle_status()["code"] == code
    assert not step(oracle).worked and len(oracle.calls("changes")) == 1  # No hammering.
    cc._expire_capabilities()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED"


@pytest.mark.parametrize("answer,shown", [
    (httpx.Response(400, json={"success": False, "error_code": "INVALID_ITEM"}), "Oracle refused this request (INVALID_ITEM)."),
    (httpx.Response(409, json={"success": False, "error_code": f"cnic {A}"}), "Oracle refused this request."),
])
def test_a_request_oracle_refuses_waits_for_the_operator(store, answer, shown):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=1, in_oracle=oracle)
    oracle.script.append(answer)
    assert step(oracle).reason == "ORACLE_REJECTED"
    waiting = assert_counters(store, job)
    assert waiting.status == "WAITING_ORACLE" and waiting.wait_code == "ORACLE_REJECTED"
    assert waiting.wait_message == shown and waiting.next_attempt_at is None
    # Never tried again by itself.
    for _ in range(3):
        assert not step(oracle).worked
    assert len(oracle.calls("changes")) == 1
    with store() as db:
        row = db.get(Job, job.id)
        assert cc.serialize(row, db)["waiting"]["next_try_at"] is None
        assert "Press Try again now" in cc.serialize(row, db)["detail_text"]
        cc.retry(db, row, ADMIN)
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED" and event_cnic(store, events[0]) == B


def malformed_answers(uids: list[str]) -> list[httpx.Response]:
    good = [{"event_uid": uid, "state": "UPDATED"} for uid in uids]
    return [
        httpx.Response(200, text="<html>proxy</html>"),
        httpx.Response(200, json=["not", "an", "object"]),
        httpx.Response(200, json={"success": False, "results": good}),
        httpx.Response(200, json={"success": True, "results": good[:1]}),  # One punch unanswered.
        httpx.Response(200, json={"success": True, "results": good + good[:1]}),
        httpx.Response(200, json={"success": True, "results": good[:1] + [{"event_uid": "f" * 64, "state": "UPDATED"}]}),
        httpx.Response(200, json={"success": True, "results": good[:1] + [{"event_uid": uids[1], "state": "MOVED"}]}),
        httpx.Response(200, json={"success": True, "results": good[:1] + [{"event_uid": uids[1], "state": "REVIEW"}]}),
        httpx.Response(200, json={"success": True, "results": "UPDATED"}),
        httpx.Response(204),
    ]


def test_a_malformed_or_incomplete_answer_applies_nothing(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
    answers = malformed_answers([event.event_uid for event in events])
    for answer in answers:
        oracle.script.append(answer)
        make_due(store, job)
        assert step(oracle).reason == "ORDS_MALFORMED_RESPONSE"
        waiting = assert_counters(store, job)
        assert waiting.status == "WAITING_ORACLE" and waiting.wait_code == "ORDS_MALFORMED_RESPONSE"
        assert waiting.remaining == 2 and waiting.next_attempt_at is not None
        assert all(event_cnic(store, event) == A for event in events)
        assert all(row.state == "PENDING" for row in items_of(store, job))
    assert len(oracle.calls("changes")) == len(answers)
    make_due(store, job)
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED"


def test_a_punch_being_sent_is_not_rewritten_and_is_corrected_in_oracle_later(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        flying = punch(db, connector, status="IN_FLIGHT")
        settled = punch(db, connector)
        oracle.hold(settled, A)
        db.commit()
    first = step(oracle)
    assert first.worked
    # The punch on its way is not even asked about, and nothing on it changes.
    assert [item["event_uid"] for item in oracle.calls("changes")[0]["items"]] == [settled.event_uid]
    running = assert_counters(store, job)
    assert running.status == "RUNNING" and running.remaining == 1 and running.oracle_updated == 1
    assert event_cnic(store, flying) == A and event_cnic(store, settled) == B
    left = [row for row in items_of(store, job) if row.attendance_event_id == flying.id][0]
    assert left.state == "PENDING" and left.attempt_count == 1
    # Not asked again on every tick: the job is not due until the punch's own wait is over.
    assert ensure_utc(running.next_attempt_at) > utc_now()
    for _ in range(3):
        assert not step(oracle).worked
    assert len(oracle.calls("changes")) == 1
    # The delivery arrives in Oracle with the old CNIC and is acknowledged.
    with store() as db:
        event = db.get(AttendanceEvent, flying.id)
        event.ords_status = "ACKED"
        db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == flying.id)).status = "ACKED"
        oracle.hold(event, A)
        db.commit()
    make_due(store, job)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.oracle_updated == 2
    assert event_cnic(store, flying) == B and oracle.rows[flying.event_uid]["cnic"] == B


def test_a_punch_claimed_for_delivery_during_the_oracle_call_is_left_pending(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        queued = punch(db, connector, status="PENDING")
        db.commit()
    real = oracle._move

    def claimed_meanwhile(body, item):
        with store() as db:  # The delivery worker claims the punch while Oracle is asked.
            db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == queued.id)).status = "IN_FLIGHT"
            db.commit()
        return real(body, item)

    monkeypatch.setattr(oracle, "_move", claimed_meanwhile)
    step(oracle)
    assert event_cnic(store, queued) == A
    waiting = assert_counters(store, job)
    assert waiting.status == "RUNNING" and waiting.remaining == 1 and waiting.local_updated == 0


def test_a_punch_whose_delivery_rests_on_an_approval_is_sent_as_approved_first(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        approved = punch(db, connector, status="BLOCKED_IDENTITY", manual=True)
        approve(db, approved)
        retained = punch(db, connector, status="FAILED_RETRYABLE", resolution="RESOLVED_RETAINED_IDENTITY")
        prepared = punch(db, connector, status="PENDING")
        db.add(ZktOracleIntent(
            outbox_id=db.scalar(select(OrdsOutbox.id).where(OrdsOutbox.attendance_event_id == prepared.id)),
            attendance_event_id=prepared.id, occurrence_alias_id=1, connector_id=connector.id,
            payload_digest="a" * 64,
        ))
        plain = punch(db, connector, status="PENDING")
        held = punch(db, connector, status="BLOCKED_IDENTITY", manual=True)
        db.commit()
    step(oracle)
    # Only the plain queued punch and the held one get the new CNIC now.
    assert [event_cnic(store, event) for event in (approved, retained, prepared)] == [A, A, A]
    assert event_cnic(store, plain) == B and event_cnic(store, held) == B
    # The three on their way are not even asked about until they have arrived.
    assert [{item["event_uid"] for item in body["items"]} for body in oracle.calls("changes")] == [
        {plain.event_uid, held.event_uid}]
    waiting = assert_counters(store, job)
    assert waiting.remaining == 3 and waiting.local_updated == 2
    with store() as db:
        assert db.get(AttendanceEvent, held.id).ords_status == "BLOCKED_IDENTITY"
        assert db.get(AttendanceEvent, approved.id).ords_status == "PENDING"


def test_a_punch_that_never_arrives_is_shown_to_the_operator_after_a_bounded_wait(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        stuck = punch(db, connector, status="IN_FLIGHT")
        db.commit()
    for _ in range(cc.DEFER_LIMIT + 2):
        step(oracle)
        make_due(store, job)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and not oracle.calls("changes")
    row = items_of(store, job)[0]
    assert (row.state, row.result_code) == ("NEEDS_REVIEW", "STILL_BEING_SENT")
    assert event_cnic(store, stuck) == A
    # "Try again now" asks again once the delivery has settled.
    with store() as db:
        db.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == stuck.id)).status = "FAILED_RETRYABLE"
        shown = cc.serialize(db.get(Job, job.id), db)
        assert shown["can"]["retry"] is True
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.local_updated == 1 and event_cnic(store, stuck) == B


def test_a_punch_given_another_cnic_meanwhile_is_not_overwritten(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        early, late, same = punch(db, connector), punch(db, connector), punch(db, connector)
        for event in (early, late, same):
            oracle.hold(event, A)
        job = db.get(Job, job.id)
        cc.freeze(db, job)  # The punches are chosen; the changes below come after that.
        job.status = "RUNNING"
        # Before the request: another tool gave this punch a third CNIC.
        early.cnic_encrypted, early.cnic_lookup_hash = encrypt_cnic(C), cnic_lookup(C)
        # And this one already carries the new CNIC.
        same.cnic_encrypted, same.cnic_lookup_hash = encrypt_cnic(B), cnic_lookup(B)
        db.commit()
    real = oracle._move

    def changed_meanwhile(body, item):
        if item["event_uid"] == late.event_uid:
            with store() as db:  # During the request: the same for a second punch.
                event = db.get(AttendanceEvent, late.id)
                event.cnic_encrypted, event.cnic_lookup_hash = encrypt_cnic(D), cnic_lookup(D)
                db.commit()
        return real(body, item)

    monkeypatch.setattr(oracle, "_move", changed_meanwhile)
    drain(oracle)
    done = assert_counters(store, job)
    states = {row.attendance_event_id: (row.state, row.result_code) for row in items_of(store, job)}
    assert states[early.id] == ("NEEDS_REVIEW", "LOCAL_CNIC_CHANGED")
    assert states[late.id] == ("NEEDS_REVIEW", "LOCAL_CNIC_CHANGED")
    assert states[same.id] == ("ORACLE_UPDATED", None)
    assert event_cnic(store, early) == C and event_cnic(store, late) == D and event_cnic(store, same) == B
    # A punch the dashboard no longer counts under the old CNIC is not sent to Oracle.
    asked = {item["event_uid"] for body in oracle.calls("changes") for item in body["items"]}
    assert asked == {late.event_uid, same.event_uid} and done.status == "COMPLETED_WITH_ATTENTION"
    with store() as db:  # The punch that already had the new CNIC was not touched.
        assert db.get(AttendanceEvent, same.id).identity_repair_reason is None


def test_a_punch_with_an_id_oracle_never_takes_is_corrected_on_the_dashboard_only(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        odd = punch(db, connector, status="QUARANTINED_INVALID_EVENT_UID", outbox=None)
        odd.event_uid = "NOT-A-DIGEST"
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.local_updated == 1 and not oracle.calls("changes")
    assert event_cnic(store, odd) == B


def test_one_punch_the_database_refuses_does_not_stop_the_others(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=3, in_oracle=oracle)
    real = cc._apply_item

    def refuse_one(session, job_row, item, state, code, now, **more):
        if item.attendance_event_id == events[1].id:
            raise RuntimeError("the database refused this row")
        return real(session, job_row, item, state, code, now, **more)

    monkeypatch.setattr(cc, "_apply_item", refuse_one)
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and done.oracle_updated == 2 and done.needs_review == 1
    states = {row.attendance_event_id: (row.state, row.result_code) for row in items_of(store, job)}
    assert states[events[1].id] == ("NEEDS_REVIEW", "LOCAL_UPDATE_FAILED")
    assert event_cnic(store, events[0]) == B and event_cnic(store, events[1]) == A
    # Oracle already holds the new CNIC, so trying again settles it as ALREADY.
    monkeypatch.setattr(cc, "_apply_item", real)
    with store() as db:
        cc.retry(db, db.get(Job, job.id), ADMIN)
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and (done.oracle_updated, done.oracle_already) == (2, 1)
    assert event_cnic(store, events[1]) == B


def test_a_worker_audit_row_that_cannot_be_written_never_undoes_the_work(store, monkeypatch, caplog):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=1, in_oracle=oracle)

    def refuse(*_args, **_kwargs):
        raise RuntimeError("the audit chain is busy")

    monkeypatch.setattr(cc, "append_audit", refuse)
    with caplog.at_level(logging.ERROR):
        drain(oracle)
    # The worker writes its audit rows after its commit, on their own.
    assert assert_counters(store, job).status == "COMPLETED" and event_cnic(store, events[0]) == B
    assert "audit row could not be written" in caplog.text
    assert not audits(store, "CNIC_CHANGE_COMPLETED")


def test_switched_off_leaves_jobs_untouched_and_says_why(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
    monkeypatch.setattr(settings, "cnic_change_enabled", False)
    stopped = step(oracle)
    assert not stopped.worked and stopped.reason == "CNIC_CHANGE_DISABLED" and not oracle.requests
    assert reload_job(store, job).status == "QUEUED"
    status = cc.oracle_status()
    assert status["enabled"] is False and status["ready"] is False
    assert status["text"] == "Correcting past attendance is switched off."
    with store() as db:
        shown = cc.serialize(db.get(Job, job.id), db)
    assert shown["waiting"]["code"] == "CNIC_CHANGE_DISABLED" and shown["can"]["retry"] is False


def test_no_oracle_address_or_sign_in_is_one_shared_reason(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
    monkeypatch.setattr(settings, "attendance_repair_ords_password", None)
    assert step(oracle).reason == "ORDS_NOT_CONFIGURED" and not oracle.requests
    assert reload_job(store, job).status == "QUEUED"


def test_the_oracle_address_replaces_the_last_path_segment(store, monkeypatch):
    assert cc.oracle_base_url() == "https://ords.example.invalid/ords/slic_hrm/add_cnic_change"
    monkeypatch.setattr(settings, "ords_base_url", ORDS + "/")
    assert cc.oracle_base_url() == "https://ords.example.invalid/ords/slic_hrm/add_cnic_change"
    monkeypatch.setattr(settings, "cnic_change_ords_base_url", "https://other.example.invalid/ords/x/add_cnic_change/")
    assert cc.oracle_base_url() == "https://other.example.invalid/ords/x/add_cnic_change"
    monkeypatch.setattr(settings, "cnic_change_ords_base_url", "ords.example.invalid/no/scheme")
    assert cc.oracle_base_url() is None
    monkeypatch.setattr(settings, "cnic_change_ords_base_url", None)
    for unusable in (None, "", "https://ords.example.invalid", "not an address"):
        monkeypatch.setattr(settings, "ords_base_url", unusable)
        assert cc.oracle_base_url() is None
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=oracle)
    assert step(oracle).reason == "ORDS_NOT_CONFIGURED" and not oracle.requests
    assert reload_job(store, job).status == "QUEUED"


def test_a_change_whose_new_cnic_cannot_be_read_waits_for_the_operator(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=1, in_oracle=oracle)
        db.get(Job, job.id).new_cnic_encrypted = "not-a-saved-cnic"
        db.commit()
    step(oracle)
    waiting = assert_counters(store, job)
    assert waiting.status == "WAITING_ORACLE" and waiting.wait_code == "CNIC_UNREADABLE"
    assert waiting.next_attempt_at is None and waiting.lease_owner is None
    assert not oracle.calls("changes") and event_cnic(store, events[0]) == A
    assert not step(oracle).worked  # Not tried again by itself.


def test_a_punch_the_dashboard_no_longer_has_is_shown_not_guessed(store):
    oracle = FakeOracle()
    with store() as db:
        connector, _user, job, _events = start(db)
        gone, kept = punch(db, connector, outbox=None), punch(db, connector)
        oracle.hold(kept, A)
        job = db.get(Job, job.id)
        cc.freeze(db, job)
        job.status = "RUNNING"
        db.delete(gone)
        db.commit()
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and done.oracle_updated == 1
    assert [row.result_code for row in items_of(store, job) if row.state == "NEEDS_REVIEW"] == ["PUNCH_MISSING"]


def test_oracles_batch_limit_caps_the_request(store):
    oracle = FakeOracle()
    oracle.capability_answer = httpx.Response(
        200, json={"contract_version": "1", "add_only_auth": True, "batch_limit": 2, "ready": True})
    with store() as db:
        _connector, _user, job, _events = start(db, punches=5, in_oracle=oracle)
    drain(oracle)
    assert [len(body["items"]) for body in oracle.calls("changes")] == [2, 2, 1]
    assert assert_counters(store, job).status == "COMPLETED"


def test_the_loop_publishes_progress_and_survives_an_error(store, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_idle_seconds", 0.01)
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, _events = start(db, punches=2, in_oracle=oracle)
    real = cc.advance_once
    calls = {"count": 0}
    published: list[tuple[str, dict]] = []

    async def flaky(**_kwargs):
        calls["count"] += 1
        if calls["count"] == 1:
            raise RuntimeError(f"unexpected {A}")
        return await real(transport=oracle.transport)

    async def run():
        stop = asyncio.Event()

        async def publish(kind, data):
            published.append((kind, data))
            if data.get("status") == "COMPLETED":
                stop.set()

        monkeypatch.setattr(cc, "advance_once", flaky)
        await asyncio.wait_for(cc.cnic_change_loop(stop, publish=publish), timeout=20)

    asyncio.run(run())
    # First the change recorded before the loop started, then the failed step.
    assert published[0] == ("cnic_change", {
        "job_id": job.job_id, "status": "QUEUED", "connector_id": published[0][1]["connector_id"]})
    assert published[1][0] == "backend_error" and published[1][1]["code"] == "CNIC_CHANGE_WORKER_ERROR"
    assert A not in json.dumps(published)
    assert published[-1] == ("cnic_change", {
        "job_id": job.job_id, "status": "COMPLETED", "connector_id": published[-1][1]["connector_id"]})
    assert reload_job(store, job).status == "COMPLETED"


def test_the_worker_loop_is_registered_next_to_the_other_workers():
    import inspect

    from zk_add import worker

    source = inspect.getsource(worker.maintenance_loop)
    assert "cnic_change_loop(stop, publish=browser_events.publish)" in source


# --------------------------------------------------------------------------
# Operator actions
# --------------------------------------------------------------------------


def test_the_operator_decides_a_change_found_on_the_terminal(store):
    with store() as db:
        _connector, _user, job, _events = start(db, decision="PENDING")
        with pytest.raises(cc.CnicChangeError) as wrong:
            cc.decide(db, job, "MAYBE", None, ADMIN)
        assert wrong.value.code == "CNIC_CHANGE_INVALID_ACTION"
        with pytest.raises(cc.CnicChangeError) as future:
            cc.decide(db, job, "UPDATE", date(2999, 1, 1), ADMIN)
        assert future.value.code == "CNIC_CHANGE_INVALID_DATE"
        for action in ("pause", "resume", "retry"):
            with pytest.raises(cc.CnicChangeError):
                getattr(cc, action)(db, job, ADMIN)
        decided = cc.decide(db, job, "UPDATE", date(2026, 11, 20), ADMIN)
        db.commit()
        assert decided.status == "QUEUED" and decided.decision == "UPDATE"
        assert decided.from_date == date(2026, 11, 20) and decided.decided_by == ADMIN
        assert cc.decide(db, job, "UPDATE", None, ADMIN).from_date == date(2026, 11, 20)  # Again.
        with pytest.raises(cc.CnicChangeError) as late:
            cc.decide(db, job, "KEEP", None, ADMIN)
        assert late.value.code == "CNIC_CHANGE_NOT_AWAITING_DECISION" and late.value.message
    with store() as db:
        _connector, user, kept, _events = start(db, decision="PENDING", connector=make_connector(
            db, mac="e0:72:a1:00:00:56", zone="LF-ZONE-DIR-03", serial=OTHER_SERIAL))
        cc.decide(db, kept, "KEEP", date(2026, 11, 20), ADMIN)
        db.commit()
        assert kept.status == "KEPT" and kept.finished_at is not None and kept.from_date is None
    assert [row.after["decision"] for row in audits(store, "CNIC_CHANGE_DECIDED")] == ["UPDATE", "KEEP"]


def test_pause_resume_and_try_again(store):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=2, in_oracle=oracle)
        cc.pause(db, job, ADMIN)
        assert cc.pause(db, job, ADMIN).status == "PAUSED"  # Again: nothing changes.
        db.commit()
        assert job.status == "PAUSED" and job.next_attempt_at is None
        with pytest.raises(cc.CnicChangeError) as paused:
            cc.retry(db, job, ADMIN)
        assert paused.value.code == "CNIC_CHANGE_PAUSED"
    assert not step(oracle).worked and not oracle.requests  # A paused change is not worked on.
    with store() as db:
        shown = cc.serialize(db.get(Job, job.id), db)
        assert shown["can"] == {"decide": False, "pause": False, "resume": True, "retry": False}
        assert shown["detail_text"] == "It had not started yet."
        resumed = cc.resume(db, db.get(Job, job.id), ADMIN)
        assert resumed.status == "QUEUED" and cc.resume(db, resumed, ADMIN).status == "QUEUED"
        db.commit()
    oracle.script.append(httpx.ConnectError("down"))
    step(oracle)
    with store() as db:
        waiting = db.get(Job, job.id)
        assert waiting.status == "WAITING_ORACLE"
        paused = cc.pause(db, waiting, ADMIN)
        assert paused.status == "PAUSED" and paused.wait_code is None
        assert cc.resume(db, paused, ADMIN).status == "RUNNING"  # Its punches are already chosen.
        cc.pause(db, paused, ADMIN)
        db.commit()
        assert cc.serialize(paused, db)["detail_text"] == "0 of 2 punches corrected in Oracle."
        cc.resume(db, paused, ADMIN)
        db.commit()
    oracle.script.append(httpx.ConnectError("down"))
    step(oracle)
    with store() as db:
        waiting = db.get(Job, job.id)
        assert waiting.status == "WAITING_ORACLE" and ensure_utc(waiting.next_attempt_at) > utc_now()
        again = cc.retry(db, waiting, ADMIN)
        db.commit()
        assert again.status == "RUNNING" and again.wait_code is None and again.attempt_count == 0
        assert ensure_utc(again.next_attempt_at) <= utc_now()
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and all(event_cnic(store, event) == B for event in events)
    with store() as db:
        finished = db.get(Job, job.id)
        for action, code in (("pause", "CNIC_CHANGE_CANNOT_PAUSE"), ("resume", "CNIC_CHANGE_CANNOT_RESUME"),
                             ("retry", "CNIC_CHANGE_CANNOT_RETRY")):
            with pytest.raises(cc.CnicChangeError) as refused:
                getattr(cc, action)(db, finished, ADMIN)
            assert refused.value.code == code
    actions = [row.action for row in audits(store) if row.target_type == "cnic_change"]
    assert actions.count("CNIC_CHANGE_PAUSED") == 3 and actions.count("CNIC_CHANGE_RESUMED") == 3
    assert actions.count("CNIC_CHANGE_RETRIED") == 1 and actions[-1] == "CNIC_CHANGE_COMPLETED"


def test_a_change_paused_during_the_oracle_call_keeps_its_answers_and_stays_paused(store, monkeypatch):
    oracle = FakeOracle()
    with store() as db:
        _connector, _user, job, events = start(db, punches=1, in_oracle=oracle)
    real = oracle._move

    def paused_meanwhile(body, item):
        with store() as db:
            cc.pause(db, db.get(Job, job.id), ADMIN)
            db.commit()
        return real(body, item)

    monkeypatch.setattr(oracle, "_move", paused_meanwhile)
    step(oracle)
    paused = assert_counters(store, job)
    # Oracle moved the punch, so the dashboard's copy follows; the change stays paused.
    assert paused.status == "PAUSED" and paused.oracle_updated == 1 and event_cnic(store, events[0]) == B
    with store() as db:
        cc.resume(db, db.get(Job, job.id), ADMIN)
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED"


def test_a_finished_change_is_reopened_only_for_punches_that_may_now_work(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, job, _events = start(db)
        other, mobile = punch(db, connector), punch(db, connector)
        oracle.hold(other, C)
        oracle.hold(mobile, A, mobile=True)
        db.commit()
    drain(oracle)
    assert assert_counters(store, job).status == "COMPLETED_WITH_ATTENTION"
    oracle.rows[other.event_uid]["cnic"] = A  # HR put the old CNIC back on that row.
    with store() as db:
        row = db.get(Job, job.id)
        assert cc.serialize(row, db)["can"]["retry"] is True
        cc.retry(db, row, ADMIN)
        db.commit()
        assert row.status == "RUNNING" and row.finished_at is None and row.remaining == 1
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED_WITH_ATTENTION" and done.oracle_updated == 1 and done.needs_review == 1
    assert event_cnic(store, other) == B
    with store() as db:
        row = db.get(Job, job.id)
        assert cc.serialize(row, db)["can"]["retry"] is False  # A phone app punch stays as it is.
        with pytest.raises(cc.CnicChangeError) as nothing:
            cc.retry(db, row, ADMIN)
        assert nothing.value.code == "CNIC_CHANGE_NOTHING_TO_RETRY"
        # A later change of the same person makes the older one final.
        db.scalar(select(Item).where(Item.job_id == job.id, Item.state == "NEEDS_REVIEW")).result_code = "OTHER_CNIC"
        set_cnic(db.get(DeviceUser, user.id), C)
        record(db, db.get(DeviceUser, user.id), B)
        db.commit()
        with pytest.raises(cc.CnicChangeError) as newer:
            cc.retry(db, row, ADMIN)
        assert newer.value.code == "CNIC_CHANGE_NEWER_CHANGE"
        assert cc.serialize(row, db)["can"]["retry"] is False


# --------------------------------------------------------------------------
# Read models
# --------------------------------------------------------------------------


def test_the_job_json_matches_the_contract(store):
    oracle = FakeOracle()
    with store() as db:
        connector, user, job, _events = start(db, punches=2, in_oracle=oracle)
        job_pk = job.id
        shown = cc.serialize(job)
        assert set(shown) == JOB_KEYS
        assert set(shown["user"]) == {"user_key", "user_id", "display_name"}
        assert set(shown["counts"]) == {
            "total", "updated", "already", "not_sent_yet", "attention", "remaining", "checking"}
        assert set(shown["oracle"]) == {
            "new_cnic_in_hr", "old_cnic_in_hr", "old_employee_days", "left_rows", "left_checked_at"}
        assert set(shown["can"]) == {"decide", "pause", "resume", "retry"}
        assert shown["job_id"] == job.job_id and shown["connector_id"] == connector.connector_id
        assert shown["device_name"] == "LF-ZONE-SWAT-01" and shown["terminal_serial"] == SERIAL
        assert shown["user"] == {"user_key": user.user_key, "user_id": "1034", "display_name": "Hamid"}
        # Both CNICs in full, as written; the field names are older than that rule.
        assert shown["old_cnic_masked"] == format_cnic(A) == "35202-1111111-1"
        assert shown["new_cnic_masked"] == format_cnic(B)
        assert shown["source"] == "OPERATOR_EDIT" and shown["status"] == "QUEUED"
        assert shown["status_text"] == "Waiting to start" and shown["decision"] == "UPDATE"
        assert shown["decided_by"] == ADMIN and shown["from_date"] is None and shown["waiting"] is None
        assert shown["oracle"] == {
            "new_cnic_in_hr": None, "old_cnic_in_hr": None, "old_employee_days": 0,
            "left_rows": None, "left_checked_at": None}
        assert shown["can"] == {"decide": False, "pause": True, "resume": False, "retry": False}
        assert shown["progress_percent"] == 0 and shown["started_at"] is None and shown["finished_at"] is None
        for key in ("created_at", "updated_at", "decided_at"):
            assert datetime.fromisoformat(shown[key]).tzinfo is not None
        json.dumps(shown)  # Plain JSON, nothing left to convert.
        # The numbers of the contract's example.
        job.status = "RUNNING"
        job.total_items, job.oracle_updated, job.oracle_already = 212, 118, 2
        job.local_updated, job.needs_review, job.remaining = 3, 1, 88
        example = cc.serialize(job)
        assert example["status_text"] == "Correcting past attendance"
        assert example["detail_text"] == "120 of 212 punches corrected in Oracle."
        assert example["counts"] == {"total": 212, "updated": 118, "already": 2, "not_sent_yet": 3,
                                     "attention": 1, "remaining": 88, "checking": 0}
        assert example["progress_percent"] == 58
        db.rollback()
    drain(oracle)
    with store() as db:
        done = cc.serialize(db.get(Job, job_pk), db)
    assert set(done) == JOB_KEYS and done["status_text"] == "Past attendance corrected"
    assert done["detail_text"] == "2 punches corrected in Oracle." and done["progress_percent"] == 100
    assert done["can"] == {"decide": False, "pause": False, "resume": False, "retry": False}
    assert done["oracle"]["new_cnic_in_hr"] is False


def test_every_state_has_plain_words(store):
    with store() as db:
        _connector, _user, job, _events = start(db, decision="PENDING")
        for status in ("AWAITING_DECISION", "QUEUED", "RUNNING", "WAITING_ORACLE", "PAUSED",
                       "COMPLETED", "COMPLETED_WITH_ATTENTION", "KEPT", "SUPERSEDED"):
            job.status = status
            shown = cc.serialize(job)
            assert shown["status_text"] and shown["detail_text"]
            assert shown["status_text"] != status and "_" not in shown["status_text"] + shown["detail_text"]
            assert shown["can"]["decide"] is (status == "AWAITING_DECISION")
        db.rollback()
    for state in ("PENDING", "ORACLE_UPDATED", "ORACLE_ALREADY", "LOCAL_UPDATED"):
        shown = cc.serialize_item(Item(state=state, device_event_time=utc_now()), "1")
        assert set(shown) == {"event_time", "punch", "state", "code", "text"}
        assert shown["code"] is None and shown["text"] and shown["punch"] == "1"
    for code in ("OTHER_CNIC", "SOURCE_MISMATCH", "NOT_BIOMETRIC", "LOCAL_CNIC_CHANGED",
                 "STILL_BEING_SENT", "LOCAL_UPDATE_FAILED", "CNIC_UNREADABLE", "PUNCH_MISSING", "NEW_CODE"):
        shown = cc.serialize_item(Item(state="NEEDS_REVIEW", result_code=code))
        assert shown["code"] == code and shown["text"] and "_" not in shown["text"]
    for words in (cc.STATUS_TEXT, cc.WAIT_TEXT, cc.ITEM_TEXT, cc.REVIEW_TEXT, cc.ERROR_TEXT):
        assert all("ADD" not in text.split() and "ORDS" not in text for text in words.values())


def test_lists_and_the_summary(store):
    with store() as db:
        first = make_connector(db)
        second = make_connector(db, mac="e0:72:a1:00:00:57", zone="LF-ZONE-DIR-04", serial=OTHER_SERIAL)
        _c, _u, queued, _e = start(db, connector=first)
        _c, _u, waiting, _e = start(db, connector=second, decision="PENDING")
        attention = Job(
            connector_id=first.id, zkt_device_id=first.zkt_device.id, device_user_id=999, user_id="9",
            old_cnic_encrypted=encrypt_cnic(A), old_cnic_lookup_hash=cnic_lookup(A), old_cnic_last4=A[-4:],
            new_cnic_encrypted=encrypt_cnic(B), new_cnic_lookup_hash=cnic_lookup(B), new_cnic_last4=B[-4:],
            from_hashes=[cnic_lookup(A)], source="MANUAL", decision="UPDATE", created_by=ADMIN,
            status="COMPLETED_WITH_ATTENTION", needs_review=2, total_items=5,
        )
        db.add(attention)
        db.commit()
        everything = cc.list_jobs(db)
        assert [row["job_id"] for row in everything["items"]] == [attention.job_id, waiting.job_id, queued.job_id]
        assert everything["next_cursor"] is None and all(set(row) == JOB_KEYS for row in everything["items"])
        assert [row["job_id"] for row in cc.list_jobs(db, state="active")["items"]] == [waiting.job_id, queued.job_id]
        assert [row["job_id"] for row in cc.list_jobs(db, state="awaiting")["items"]] == [waiting.job_id]
        assert [row["job_id"] for row in cc.list_jobs(db, state="attention")["items"]] == [attention.job_id]
        mine = cc.list_jobs(db, connector_id=first.connector_id)
        assert [row["job_id"] for row in mine["items"]] == [attention.job_id, queued.job_id]
        assert cc.list_jobs(db, connector_id="no-such-device") == {"items": [], "next_cursor": None}
        page = cc.list_jobs(db, limit=2)
        assert len(page["items"]) == 2 and page["next_cursor"]
        rest = cc.list_jobs(db, limit=2, cursor=page["next_cursor"])
        assert [row["job_id"] for row in rest["items"]] == [queued.job_id] and rest["next_cursor"] is None
        assert cc.find_job(db, queued.job_id).id == queued.id and cc.find_job(db, "missing") is None
        counts = cc.summary(db)
        assert counts["counts"] == {"active": 2, "awaiting": 1, "attention": 1, "total": 3}
        assert counts["oracle"]["ready"] is None and counts["oracle_ready"] is False
        assert cc.summary(db, connector_id=second.connector_id)["counts"]["total"] == 1
        assert cc.browser_event(queued, db) == {
            "job_id": queued.job_id, "status": "QUEUED", "connector_id": first.connector_id}


def test_the_edit_dialog_preview_counts_from_the_dashboards_own_records(store):
    oracle = FakeOracle()
    oracle.hr.add(B)
    with store() as db:
        connector = make_connector(db)
        other = make_connector(db, mac="e0:72:a1:00:00:58", zone="LF-ZONE-DIR-05", serial=OTHER_SERIAL)
        gone = make_connector(db, mac="e0:72:a1:00:00:59", zone="LF-ZONE-OLD-01", serial="OLDSERIAL")
        gone.active = False
        for board in (connector, other, gone):
            snapshot(db, board, [person(A), person(C, "Sara", "8", "2000")])
        user = user_of(db, connector)
        first = punch(db, connector, when=datetime(2026, 10, 1, 4, tzinfo=timezone.utc))
        last = punch(db, connector, status="PENDING", when=datetime(2026, 12, 1, 4, tzinfo=timezone.utc))
        punch(db, connector, cnic=C)
        punch(db, connector, user_id="2000")
        punch(db, other)
        db.commit()
        preview = cc.user_preview(db, user, B)
        assert set(preview) == {"total", "in_oracle", "first_at", "last_at", "new_cnic_in_hr",
                                "old_cnic_in_hr", "other_devices", "elsewhere", "oracle_ready"}
        assert preview["elsewhere"] == {"punches": 1, "machines": 1}  # The edit does not move it.
        assert (preview["total"], preview["in_oracle"]) == (2, 1)
        assert preview["first_at"] == ensure_utc(first.device_event_time).isoformat()
        assert preview["last_at"] == ensure_utc(last.device_event_time).isoformat()
        # The other machine by name; a removed device is left out.
        assert preview["other_devices"] == [
            {"connector_id": other.connector_id, "device_name": "LF-ZONE-DIR-05"}
        ]
        assert preview["new_cnic_in_hr"] is None and preview["old_cnic_in_hr"] is None
        assert preview["oracle_ready"] is False  # Oracle was not asked yet.
        assert cc.user_preview(db, user, A)["total"] == 0  # The same CNIC: nothing to correct.
        with pytest.raises(cc.CnicChangeError) as invalid:
            cc.user_preview(db, user, "12345")
        assert invalid.value.code == "CNIC_INVALID"
        encrypted = user.cnic_encrypted
    asked = asyncio.run(cc.preview_oracle(encrypted, B, transport=oracle.transport))
    assert asked == {
        "new_cnic_in_hr": True, "old_cnic_in_hr": False, "old_cnic_rows": 0, "oracle_ready": True}
    assert oracle.calls("preview") == [{"contract_version": "1", "old_cnic": A, "new_cnic": B}]
    oracle.capability_answer = httpx.Response(404)
    cc.reset_oracle_state()
    assert asyncio.run(cc.preview_oracle(encrypted, B, transport=oracle.transport)) == {
        "new_cnic_in_hr": None, "old_cnic_in_hr": None, "old_cnic_rows": None, "oracle_ready": False}


def test_a_cnic_that_cannot_be_read_falls_back_to_its_last_four_digits(store):
    """One damaged row never fails a list: it shows the old mask instead of the full CNIC."""
    assert cc.shown_cnic(encrypt_cnic(A), A[-4:], cnic_lookup(A)) == "35202-1111111-1"
    assert cc.shown_cnic(encrypt_cnic(A), A[-4:]) == format_cnic(A)
    assert cc.shown_cnic("damaged-protected-value", A[-4:], cnic_lookup(A)) == mask_cnic(A)
    # A ciphertext that is not the CNIC its lookup hash names is not shown.
    assert cc.shown_cnic(encrypt_cnic(B), A[-4:], cnic_lookup(A)) == mask_cnic(A)
    assert cc.shown_cnic(None, None) is None and cc.shown_cnic("damaged", None) is None
    with store() as db:
        _connector, _user, job, _events = start(db, punches=1, in_oracle=FakeOracle())
        job.old_cnic_encrypted = "damaged-protected-value"
        shown = cc.serialize(job)
        assert shown["old_cnic_masked"] == mask_cnic(A)
        assert shown["new_cnic_masked"] == format_cnic(B)


GROUP_KEYS = {
    "kind", "machine", "user_id", "cnic_masked", "total", "released", "first_at", "last_at",
    "display_name", "other_name", "asks_oracle", "oracle_rows", "also_change_there", "blocked", "confirm",
    "group_token",
}


def test_past_cnics_and_a_manual_change(store):
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(C), person(D, "Sara", "8", "2000")])
        user, other_user = user_of(db, connector), user_of(db, connector, "2000")
        old = [punch(db, connector, cnic=A, when=datetime(2026, 9, day, 4, tzinfo=timezone.utc)) for day in (1, 2, 3)]
        older = punch(db, connector, cnic=B, when=datetime(2026, 8, 1, 4, tzinfo=timezone.utc))
        punch(db, connector, cnic=C)
        punch(db, connector, cnic=A, user_id="2000")
        for event in (*old, older):
            oracle.hold(event, A if event is not older else B)
        db.commit()
        groups = cc.past_cnics(db, user)
        assert [(group["cnic_masked"], group["total"]) for group in groups] == [
            (format_cnic(A), 3), (format_cnic(B), 1),
        ]
        assert set(groups[0]) == GROUP_KEYS
        assert all(group["kind"] == "THIS_MACHINE" and not group["blocked"] for group in groups)
        assert groups[0]["first_at"] == "2026-09-01T04:00:00+00:00" and groups[0]["display_name"] == "Hamid Khan"
        token = groups[0]["group_token"]
        # The token names no CNIC and no lookup hash, and is bound to this user and its expiry.
        assert A not in token and cnic_lookup(A) not in token
        expires, signature = token.split(".")
        for bad, code in (
            ("", "CNIC_CHANGE_TOKEN_INVALID"),
            (f"{expires}.{'0' * 64}", "CNIC_CHANGE_TOKEN_INVALID"),
            (f"{int(expires) + 60}.{signature}", "CNIC_CHANGE_TOKEN_INVALID"),
            (cc.past_cnics(db, other_user)[0]["group_token"], "CNIC_CHANGE_TOKEN_INVALID"),
            (cc.past_cnics(db, user, now=utc_now() - timedelta(hours=1))[0]["group_token"],
             "CNIC_CHANGE_TOKEN_EXPIRED"),
        ):
            with pytest.raises(cc.CnicChangeError) as refused:
                cc.start_manual(db, user, bad, None, ADMIN)
            assert refused.value.code == code
        with pytest.raises(cc.CnicChangeError) as future:
            cc.start_manual(db, user, token, date(2999, 1, 1), ADMIN)
        assert future.value.code == "CNIC_CHANGE_INVALID_DATE"
        assert db.scalar(select(func.count(Job.id))) == 0
        job = cc.start_manual(db, user, token, date(2026, 9, 2), ADMIN, idempotency_key="manual-0001")
        db.commit()
        assert job.source == "MANUAL" and job.status == "QUEUED" and job.decision == "UPDATE"
        assert job.from_date == date(2026, 9, 2) and job.from_hashes == [cnic_lookup(A)]
        assert decrypt_cnic(job.old_cnic_encrypted) == A and job.new_cnic_lookup_hash == cnic_lookup(C)
        # The same request again starts nothing new; the same key for another request is refused.
        again = cc.start_manual(db, user, token, date(2026, 9, 2), ADMIN, idempotency_key="manual-0001")
        assert again.id == job.id
        with pytest.raises(cc.CnicChangeError) as reused:
            cc.start_manual(db, user, token, None, ADMIN, idempotency_key="manual-0001")
        assert reused.value.code == "IDEMPOTENCY_KEY_REUSED"
        with pytest.raises(cc.CnicChangeError) as reused:
            cc.pause(db, job, ADMIN, request_id="manual-0001")
        assert reused.value.code == "IDEMPOTENCY_KEY_REUSED"
        assert cc.start_manual(db, user, token, None, ADMIN).id == job.id  # Already under way.
    drain(oracle)
    done = assert_counters(store, job)
    assert done.status == "COMPLETED" and done.oracle_updated == 2  # From 2 Sep (Pakistan) on.
    assert [event_cnic(store, event) for event in old] == [A, C, C] and event_cnic(store, older) == B
    with store() as db:
        user = db.get(DeviceUser, user.id)
        *own, sara = cc.past_cnics(db, user)
        assert [(group["kind"], group["total"]) for group in own] == [("THIS_MACHINE", 1)] * 2
        # A is Hamid's older CNIC now, so Sara's punch under it is shown as well, and kept from him.
        assert (sara["kind"], sara["user_id"], sara["total"]) == ("OTHER_MACHINE", "2000", 1)
        assert sara["blocked"]["code"] == "ORACLE_NOT_ASKED"
        set_cnic(user, None)
        with pytest.raises(cc.CnicChangeError) as no_cnic:
            cc.start_manual(db, user, token, None, ADMIN)
        assert no_cnic.value.code == "CNIC_CHANGE_NO_CNIC"
        user.lifecycle_state = "DELETED"
        with pytest.raises(cc.CnicChangeError) as inactive:
            cc.start_manual(db, user, token, None, ADMIN)
        assert inactive.value.code == "CNIC_CHANGE_USER_NOT_ACTIVE"


def test_correct_these_punches_decides_a_change_still_waiting_on_the_terminal(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        punch(db, connector)
        snapshot(db, connector, [person(B)])
        waiting = db.scalars(select(Job)).one()
        assert waiting.status == "AWAITING_DECISION"
        user = user_of(db, connector)
        token = cc.past_cnics(db, user)[0]["group_token"]
        job = cc.start_manual(db, user, token, date(2026, 1, 1), ADMIN)
        db.commit()
        assert job.id == waiting.id and job.status == "QUEUED" and job.decision == "UPDATE"
        assert job.source == "TERMINAL" and job.decided_by == ADMIN
        assert job.from_date == date(2026, 1, 1) and db.scalar(select(func.count(Job.id))) == 1


def test_the_preview_says_nothing_about_hr_while_the_feature_is_off(store, monkeypatch):
    oracle = FakeOracle()
    monkeypatch.setattr(settings, "cnic_change_enabled", False)
    assert asyncio.run(cc.preview_oracle(encrypt_cnic(A), B, transport=oracle.transport)) == {
        "new_cnic_in_hr": None, "old_cnic_in_hr": None, "old_cnic_rows": None, "oracle_ready": False}
    assert not oracle.requests


# --------------------------------------------------------------------------
# The operator's idempotency key, and telling the browsers
# --------------------------------------------------------------------------


def test_an_action_with_the_same_key_is_done_once(store):
    with store() as db:
        _connector, _user, job, _events = start(db)
        cc.pause(db, job, ADMIN, request_id="key-pause-1", ip_address="10.0.0.9")
        db.commit()
        [row] = audits(store, "CNIC_CHANGE_PAUSED")
        assert row.request_id == "key-pause-1" and row.ip_address == "10.0.0.9"
        cc.resume(db, job, ADMIN, request_id="key-resume-1")
        db.commit()
        # A late repeat of the first Pause: the change keeps running.
        assert cc.pause(db, job, ADMIN, request_id="key-pause-1").status == "QUEUED"
        assert cc.resume(db, job, ADMIN, request_id="key-resume-1").status == "QUEUED"
        db.commit()
        assert len(audits(store, "CNIC_CHANGE_PAUSED")) == 1 and len(audits(store, "CNIC_CHANGE_RESUMED")) == 1
        # The key of one action is refused for another action or another change.
        for action in (cc.resume, cc.retry):
            with pytest.raises(cc.CnicChangeError) as reused:
                action(db, job, ADMIN, request_id="key-pause-1")
            assert reused.value.code == "IDEMPOTENCY_KEY_REUSED" and reused.value.message
        with pytest.raises(cc.CnicChangeError) as reused:
            cc.decide(db, job, "KEEP", None, ADMIN, request_id="key-pause-1")
        assert reused.value.code == "IDEMPOTENCY_KEY_REUSED"
        _other, _user2, second, _e = start(db, decision="PENDING", connector=make_connector(
            db, mac="e0:72:a1:00:00:5a", zone="LF-ZONE-DIR-07", serial=OTHER_SERIAL))
        with pytest.raises(cc.CnicChangeError) as reused:
            cc.pause(db, second, ADMIN, request_id="key-pause-1")
        assert reused.value.code == "IDEMPOTENCY_KEY_REUSED"
        decided = cc.decide(db, second, "UPDATE", None, ADMIN, request_id="key-decide-1")
        db.commit()
        assert decided.status == "QUEUED"
        # The same request again changes nothing. The same key with another answer is refused.
        assert cc.decide(db, second, "UPDATE", None, ADMIN, request_id="key-decide-1").decision == "UPDATE"
        for action, since in (("KEEP", None), ("UPDATE", date(2026, 1, 1))):
            with pytest.raises(cc.CnicChangeError) as reused:
                cc.decide(db, second, action, since, ADMIN, request_id="key-decide-1")
            assert reused.value.code == "IDEMPOTENCY_KEY_REUSED"
        assert db.get(Job, second.id).decision == "UPDATE" and db.get(Job, second.id).from_date is None
        assert [row.request_id for row in audits(store, "CNIC_CHANGE_DECIDED")] == ["key-decide-1"]
        # The key of a decision cannot start a change by hand either.
        with pytest.raises(cc.CnicChangeError) as reused:
            cc.start_manual(db, _user2, "0.0", None, ADMIN, idempotency_key="key-decide-1")
        assert reused.value.code == "IDEMPOTENCY_KEY_REUSED"
        # Without a key the actions work as before.
        assert cc.pause(db, second, ADMIN).status == "PAUSED"


def test_a_recorded_change_is_kept_for_the_browsers_from_its_commit(store):
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        db.commit()
        assert cc.recorded_events() == []
        snapshot(db, connector, [person(B)])
        assert cc.recorded_events() == []  # Not saved yet.
        db.rollback()
        db.commit()
        assert cc.recorded_events() == []  # A rolled-back change is never announced.
        snapshot(db, connector, [person(B)])
        db.commit()
        job = db.scalars(select(Job)).one()
        assert cc.recorded_events() == [
            {"job_id": job.job_id, "status": "AWAITING_DECISION", "connector_id": connector.connector_id}]
        assert cc.recorded_events() == []  # Each is given once.
        # The device's next user list shows the same CNIC: nothing new to tell.
        snapshot(db, connector, [person(B)])
        db.commit()
        assert cc.recorded_events() == []


# --------------------------------------------------------------------------
# Privacy
# --------------------------------------------------------------------------


def test_logs_and_audit_rows_carry_no_full_cnic_and_the_api_shows_cnics(store, caplog):
    caplog.set_level(logging.DEBUG)
    oracle = FakeOracle()
    with store() as db:
        connector = make_connector(db)
        snapshot(db, connector, [person(A)])
        user = user_of(db, connector)
        events = [punch(db, connector) for _ in range(3)]
        for event in events[:2]:
            oracle.hold(event, A)
        oracle.hold(events[2], C)
        command = edit(db, connector, user, past_attendance="UPDATE")
        snapshot(db, connector, [person(B)])
        succeed(db, connector, command)
        db.commit()
        job = db.scalars(select(Job)).one()
    for failure in (httpx.ConnectError(f"cannot reach {A}"), httpx.Response(500, text=f"ORA near {A} {PASSWORD}"),
                    httpx.Response(400, json={"error_code": "INVALID_ITEM", "detail": B}),
                    httpx.Response(200, text=f"{A} {B}")):
        oracle.script.append(failure)
        step(oracle)
        with store() as db:
            row = db.get(Job, job.id)
            if row.wait_code == "ORACLE_REJECTED":
                cc.retry(db, row, ADMIN)
                db.commit()
        make_due(store, job)
    drain(oracle)
    with store() as db:
        row = db.get(Job, job.id)
        assert row.status == "COMPLETED_WITH_ATTENTION"
        user = db.get(DeviceUser, user.id)
        output = json.dumps([
            cc.serialize(row, db), cc.list_jobs(db), cc.job_detail(db, row), cc.summary(db),
            cc.past_cnics(db, user), cc.user_preview(db, user, D), cc.oracle_status(),
            cc.browser_event(row, db),
        ], default=str)
        audit_text = json.dumps([
            [entry.actor, entry.action, entry.target_id, entry.outcome, entry.before, entry.after]
            for entry in db.scalars(select(AuditEvent))
        ], default=str)
        stored = json.dumps([
            [entry.wait_message, entry.wait_code, entry.from_hashes, entry.display_name]
            for entry in db.scalars(select(Job))
        ] + [[entry.result_code, entry.before_cnic_encrypted] for entry in db.scalars(select(Item))])
    secrets = [A, B, C, D, PASSWORD, cnic_lookup(A), cnic_lookup(B)]
    for secret in secrets[:5]:
        assert secret not in caplog.text
        assert secret not in audit_text
        assert secret not in stored
    # Logs and audit rows never carry a CNIC as written either; audit rows keep the mask.
    for cnic in (A, B, C, D):
        assert format_cnic(cnic) not in caplog.text and format_cnic(cnic) not in audit_text
    assert mask_cnic(A) in audit_text
    # The answers an operator reads show the CNICs in full, as written. The
    # plain 13 digits here could only come from Oracle's own error text, which
    # is never passed on; neither is the password or a lookup hash.
    for secret in secrets:
        assert secret not in output
    assert format_cnic(A) in output and format_cnic(B) in output
    assert "*****" not in output
    assert "CNIC change" in caplog.text
