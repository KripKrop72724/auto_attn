"""“Only manual sends” lists what a person sent, never what ADD released by itself.

Every name and CNIC here is invented.
"""

from __future__ import annotations

from uuid import uuid4

from test_add_backend import db as db  # noqa: F401 - fixture
from test_attendance_list import JUNAID_CNIC, OTHER_CNIC, Ledger
from zk_add import attendance_unknown_auto_release as releaser
from zk_add.attendance_recovery import _digest
from zk_add.crypto import encrypt_json, encrypt_text
from zk_add.models import AttendanceForceReleaseDecision, AttendanceRecoveryItem as Item
from zk_add.web import app


def send(ledger: Ledger, event_id: int, *, actor: str, cnic: str) -> None:
    """One saved send decision: by a person, or by the automatic release."""
    job = ledger.attempt({event_id: ("CONFIRMED", None)}, actor=actor)
    item = ledger.db.query(Item).filter(Item.job_id == job.id).one()
    payload = {"cnic": cnic, "employee_name": "Demo Person"}
    ledger.db.add(AttendanceForceReleaseDecision(
        item_id=item.id, attendance_event_id=event_id, job_id=job.id, actor=actor,
        reason_encrypted=encrypt_text("test"), proof={"policy": "manual-direct-ords-v1"},
        prior_state_encrypted=encrypt_text("{}"), payload_encrypted=encrypt_json(payload),
        payload_digest=_digest(payload), operation_id=str(uuid4()),
    ))
    ledger.db.flush()


def test_the_automatic_release_is_not_a_manual_send(db):  # noqa: F811
    ledger = Ledger(db)
    machine = ledger.machine()
    by_hand, by_itself, untouched = (ledger.punch(machine, str(number)) for number in (1, 2, 3))
    send(ledger, by_hand, actor="StateHealthAdmin", cnic=JUNAID_CNIC)
    send(ledger, by_itself, actor=releaser.AUTO_ACTOR, cnic=OTHER_CNIC)
    client, _headers = ledger.client()
    try:
        def ids(**params):
            answer = client.get("/api/v1/attendance", params=params)
            assert answer.status_code == 200, answer.text
            return {row["id"] for row in answer.json()["rows"]}

        assert ids(manual="only") == {by_hand}
        assert ids(forced="true") == {by_hand}
        assert ids(manual="exclude") == {by_itself, untouched}
        assert ids() == {by_hand, by_itself, untouched}
        assert client.get("/api/v1/attendance/count", params={"manual": "only"}).json()["count"] == 1
    finally:
        app.dependency_overrides.clear()
