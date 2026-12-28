"""The punches a CNIC correction left behind: what really happened, played through.

Written from docs/cnic-change-leftovers.md alone, before the code, and only
through what others can use: the administrator routes, the worker's
``advance_once``, ``record_change`` and the one-click release. Each scenario is
modelled on a real case with invented people, CNICs and serial numbers.

After every scenario two things hold (``only_moved`` and ``again_moves_nothing``):
no punch of anybody else changed, in Oracle or in the dashboard, and running
the same correction once more moves nothing.

The Oracle side is in this process and answers like
deploy/add/oracle/20261204_cnic_change_api.sql. The scenarios that rest on what
only PostgreSQL has (its JSON operators, the delivery guards) run there too.
"""

from __future__ import annotations

import asyncio
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import json
import re
import time
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import event as sa_event
from sqlalchemy import insert, select, update
from sqlalchemy.orm import Session

from test_attendance_release_safety import start as send_request
from test_cnic_change import store as store  # noqa: F401  (a fixture)
from test_cnic_change import (
    A,
    ADMIN,
    B,
    C,
    D,
    OTHER_SERIAL,
    SERIAL,
    FakeOracle,
    make_connector,
    person,
    punch,
    record,
    snapshot,
    step,
    user_of,
)
from test_cnic_change_api import ROOT, act, job_count, refused, signed_in, start_by_hand, user_url
from test_cnic_change_postgres import pg as pg  # noqa: F401  (a fixture)
from zk_add import attendance_direct_ords as direct
from zk_add import cnic_change as cc
from zk_add import cnic_change_api
from zk_add.crypto import (
    cnic_lookup, decrypt_cnic, decrypt_json, encrypt_cnic, encrypt_json, encrypt_text, format_cnic,
)
from zk_add.models import (
    AttendanceEvent,
    AttendanceForceReleaseDecision as Decision,
    AttendanceIdentityHistory,
    AttendanceRecoveryItem,
    AttendanceRecoveryJob,
    AuditEvent,
    CnicChangeItem as Item,
    CnicChangeJob as Job,
    OrdsOutbox,
)
from zk_add.settings import settings
from zk_add.time_utils import utc_now


E = "3520255555555"
FORMER_SERIAL = "PGB0000000011"
THIRD_SERIAL = "PGB0000000077"
# The person every scenario is about, and the others around him.
HAMID, SARA, BILAL, KAMRAN = "Hamid Khan", "Sara Noor", "Bilal Tariq", "Kamran Azam"
FINISHED = {"COMPLETED", "COMPLETED_WITH_ATTENTION", "KEPT", "SUPERSEDED"}
# What a correction may write on a punch. Everything else on it stays.
CORRECTED_COLUMNS = {
    "cnic_encrypted", "cnic_lookup_hash", "cnic_last4", "identity_repaired_at", "identity_repair_reason",
}
GROUP_KEYS = {
    "cnic_masked", "total", "first_at", "last_at", "display_name", "other_name", "group_token",
    "kind", "machine", "user_id", "released", "asks_oracle", "oracle_rows", "blocked", "confirm",
    "also_change_there",
}
CORRECTED, MORE_LEFT = "Past attendance corrected", "Corrected, more left in Oracle"
NOTHING_YET = "Nothing corrected yet, more left in Oracle"


def left_text(rows: int) -> str:
    return (
        f"Oracle still has {rows} punches under the old CNIC that this correction did not cover. "
        "Open Past CNICs… to see which of them the dashboard knows. Ask HR about the others."
    )


# --------------------------------------------------------------------------
# Oracle, as the installed package answers
# --------------------------------------------------------------------------


class TrueOracle(FakeOracle):
    """The installed package: it also refuses a malformed request and counts biometric rows only."""

    def __init__(self):
        super().__init__()
        self.down = False
        self.moved: list[tuple[str, str, str]] = []  # Its log: (event UID, old CNIC, new CNIC).
        self.malformed: list[dict] = []
        self.lose_every = 0  # 2: every second answer to a change is lost on its way back.
        self.answered = None  # Called when a change is committed and its answer is on its way.
        self._changes = 0

    def add(self, cnic: str, count: int, *, serial: str | None = SERIAL, user_id: str | None = "1034",
            mobile: bool = False) -> list[str]:
        """Rows only Oracle knows."""
        uids = [new_uid() for _ in range(count)]
        for uid in uids:
            self.rows[uid] = {"cnic": cnic, "serial": serial, "user_id": user_id, "mobile": mobile}
        return uids

    def under(self, cnic: str) -> int:
        return sum(row["cnic"] == cnic and not row["mobile"] for row in self.rows.values())

    def __call__(self, request: httpx.Request) -> httpx.Response:
        name = request.url.path.rsplit("/", 1)[-1]
        if self.down:
            self.requests.append((request.method, f"{name}-unanswered", None, {}))
            raise httpx.ConnectError("no answer")
        body = json.loads(request.content) if request.content else None
        if name == "changes" and not self._well_formed(body):
            self.malformed.append(body)
            return httpx.Response(400, json={"success": False, "error_code": "INVALID_REQUEST"})
        if name == "changes":
            self._changes += 1
            if self.lose_every and self._changes % self.lose_every == 0:
                self.lose_next_answer = True
        answer = super().__call__(request)
        if name == "preview":
            return httpx.Response(200, json={
                **answer.json(), "old_cnic_rows": self.under(body["old_cnic"]),
            })
        if name == "changes" and answer.status_code == 200 and self.answered is not None:
            self.answered()
        return answer

    @staticmethod
    def _well_formed(body: dict) -> bool:
        items = body.get("items") or []
        uids = [item["event_uid"] for item in items]
        return bool(
            body.get("contract_version") == "1" and body.get("device_serial") and body.get("user_id")
            and body.get("requested_by") and re.fullmatch(r"\d{13}", body.get("new_cnic") or "")
            and re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", body.get("change_id") or "")
            and 1 <= len(items) <= 100 and len(set(uids)) == len(uids)
            and all(re.fullmatch(r"\d{13}", item["old_cnic"] or "") for item in items)
            and all(item["old_cnic"] != body["new_cnic"] for item in items)
        )

    def _move(self, body: dict, item: dict) -> dict:
        answer = super()._move(body, item)
        if answer["state"] == "UPDATED":
            self.moved.append((item["event_uid"], item["old_cnic"], body["new_cnic"]))
        return answer


# --------------------------------------------------------------------------
# The world of a scenario
# --------------------------------------------------------------------------


def _equipped(namespace, monkeypatch):
    namespace.oracle = TrueOracle()
    monkeypatch.setattr(cnic_change_api, "ORACLE_TRANSPORT", namespace.oracle.transport)
    return namespace


@pytest.fixture()
def api(store, monkeypatch):
    with signed_in(store, monkeypatch) as namespace:
        yield _equipped(namespace, monkeypatch)


@pytest.fixture(params=["sqlite", "postgresql"])
def both(request, monkeypatch):
    """The same scenario on SQLite and on PostgreSQL with production's delivery guards."""
    sessions = request.getfixturevalue("store" if request.param == "sqlite" else "pg")
    with signed_in(sessions, monkeypatch) as namespace:
        yield _equipped(namespace, monkeypatch)


def new_uid() -> str:
    return hashlib.sha256(uuid4().bytes).hexdigest()


def punches(
    api, connector, count: int, *, saved: str | None = None, sent: str | None = None,
    oracle: str | None = "as sent", serial: str | None = "terminal", user_id: str = "1034",
    name: str | None = HAMID, on_its_way: bool = False, older_approval: bool = False,
    replaced_release: str | None = None, first: datetime = datetime(2026, 9, 1, 4, tzinfo=timezone.utc),
) -> list[str]:
    """Delivered punches, as the dashboard has them, and their Oracle rows. Answers the event UIDs.

    ``saved``: the CNIC on the punch. ``sent``: the punch was held without a
    CNIC and a direct release sent this one; the punch itself kept none.
    ``oracle``: the CNIC Oracle holds ("as sent": the one that was sent; None:
    Oracle does not have the punch). ``older_approval``: an approval saved
    before the CNIC sent was written down with it. ``replaced_release``: an
    earlier approval of the same punch named this other CNIC.
    """
    db = api.db
    zkt = connector.zkt_device
    serial = zkt.serial if serial == "terminal" else serial
    delivered = {"sent": "ACKED_CHECK", "saved": "ACKED"}["sent" if sent else "saved"]
    status = "IN_FLIGHT" if on_its_way else delivered
    uids = [new_uid() for _ in range(count)]
    times = [first + timedelta(minutes=37 * number) for number in range(count)]
    db.execute(insert(AttendanceEvent), [
        {
            "event_uid": uid, "connector_id": connector.id, "zkt_device_id": zkt.id,
            "device_serial": serial, "user_id": user_id, "display_name": name,
            "cnic_encrypted": encrypt_cnic(saved) if saved else None,
            "cnic_lookup_hash": cnic_lookup(saved) if saved else None,
            "captured_cnic_lookup_hash": cnic_lookup(saved) if saved else None,
            "cnic_last4": saved[-4:] if saved else None,
            "device_event_time": moment, "captured_at": moment, "source": "LIVE", "status": "0", "punch": "0",
            "clock_quality": "OK", "identity_resolution_status": "UNRESOLVED" if sent else "RESOLVED",
            "manual_release_required": bool(sent), "ords_status": status, "raw_event": {},
            "oracle_confirmed_at": None if on_its_way else moment + timedelta(minutes=1),
        }
        for uid, moment in zip(uids, times)
    ])
    ids = dict(db.execute(
        select(AttendanceEvent.event_uid, AttendanceEvent.id).where(AttendanceEvent.event_uid.in_(uids))
    ).all())
    for cnic in [value for value in (replaced_release, sent) if value]:
        _approvals(db, connector, [ids[uid] for uid in uids], cnic, older=older_approval)
    db.execute(insert(OrdsOutbox), [
        {
            "attendance_event_id": ids[uid], "delivery_type": "FULL_HISTORY" if sent else "LIVE",
            "status": status, "attempt_count": 1,
            "last_attempt_at": utc_now() if on_its_way else moment + timedelta(minutes=1),
            "acknowledged_at": None if on_its_way else moment + timedelta(minutes=1),
        }
        for uid, moment in zip(uids, times)
    ])
    db.commit()
    holds = (sent or saved) if oracle == "as sent" else oracle
    if holds and not on_its_way:
        # A direct release names a punch without a serial as "unknown"; the
        # ordinary delivery gives it the serial of the board's machine.
        stored = serial or ("unknown" if sent else zkt.serial)
        for uid in uids:
            api.oracle.rows[uid] = {"cnic": holds, "serial": stored, "user_id": user_id, "mobile": False}
    return uids


def _approvals(db, connector, event_ids: list[int], cnic: str, *, older: bool) -> None:
    """One direct release run whose approvals sent ``cnic`` for these punches."""
    run = AttendanceRecoveryJob(
        action=direct.ACTION, status="COMPLETED", actor=ADMIN, reason="Administrator-selected Oracle delivery",
        idempotency_key=uuid4().hex, scope={"policy": direct.POLICY}, candidate_digest="0" * 64,
    )
    db.add(run)
    db.flush()
    digest = "d" * 64
    db.execute(insert(AttendanceRecoveryItem), [
        {
            "job_id": run.id, "source_kind": "ATTENDANCE_EVENT", "source_ref": str(event_id),
            "connector_id": connector.id, "attendance_event_id": event_id, "expected_state_digest": "0" * 64,
            "lane": "DIRECT_ORDS", "status": "CONFIRMED",
            "result": {"oracle_verified_payload_digest": digest, "oracle_content_token": "c" * 64},
        }
        for event_id in event_ids
    ])
    items = dict(db.execute(
        select(AttendanceRecoveryItem.attendance_event_id, AttendanceRecoveryItem.id)
        .where(AttendanceRecoveryItem.job_id == run.id)
    ).all())
    proof = {
        "policy": direct.POLICY, "cnic_source": "SYNCED_USER", "current_user_key": "someone",
        "current_cnic_hash": cnic_lookup(cnic),
    }
    if not older:
        proof |= {"cnic_choice": "CURRENT", "sent_cnic_hash": cnic_lookup(cnic), "evidence_tokens": []}
    payload, secret = encrypt_json({"cnic": cnic}), encrypt_text("synthetic")
    db.execute(insert(Decision), [
        {
            "item_id": items[event_id], "attendance_event_id": event_id, "job_id": run.id, "actor": ADMIN,
            "reason_encrypted": secret, "proof": proof, "prior_state_encrypted": secret,
            "payload_encrypted": payload, "payload_digest": digest, "operation_id": str(uuid4()),
        }
        for event_id in event_ids
    ])


def a_place(api, *, cnic: str = B, others: bool = True):
    """The machine of a place: Hamid (user ID 1034) with ``cnic`` today, and other people's punches.

    Sara is on the same machine. On another machine Bilal has the very user ID
    of Hamid. Some rows in Oracle come from the phone app.
    """
    db = api.db
    connector = make_connector(db)
    snapshot(db, connector, [person(cnic, HAMID), person(D, SARA, "8", "2000")])
    db.commit()
    if others:
        elsewhere = make_connector(db, mac="e0:72:a1:00:00:61", zone="LF-ZONE-DIR-05", serial=OTHER_SERIAL)
        snapshot(db, elsewhere, [person(C, BILAL)])
        db.commit()
        for board, owner, user_id, name in ((connector, D, "2000", SARA), (elsewhere, C, "1034", BILAL)):
            punches(api, board, 3, saved=owner, user_id=user_id, name=name)
            punches(api, board, 3, sent=owner, user_id=user_id, name=name)
        api.oracle.add(A, 4, serial=None, user_id=None, mobile=True)
        api.oracle.add(A, 2, mobile=True)  # A phone punch that even names the machine.
        api.oracle.add(B, 1, serial=None, user_id=None, mobile=True)
    return connector, user_of(db, connector)


def another_machine(api, people=(), *, serial: str = THIRD_SERIAL):
    connector = make_connector(api.db, mac="e0:72:a1:00:00:81", zone="LF-ZONE-DIR-21", serial=serial)
    snapshot(api.db, connector, list(people))
    api.db.commit()
    return connector


def corrected(api, user, old: str = A, decision: str = "UPDATE") -> str:
    """The operator edited this person's CNIC (it was ``old``) and answered about past attendance."""
    job = record(api.db, user, old, decision=decision)
    api.db.commit()
    return job.job_id


# --------------------------------------------------------------------------
# Running it
# --------------------------------------------------------------------------


def card(api, job_id: str) -> dict:
    response = api.client.get(f"{ROOT}/{job_id}")
    assert response.status_code == 200, response.text
    return response.json()["job"]


def skip_the_waits(api) -> None:
    """As if the back-off of every change, its punches and its lease were over."""
    past = utc_now() - timedelta(hours=1)
    with api.sessions() as db:
        unfinished = select(Job.id).where(Job.status.not_in(FINISHED))
        db.execute(update(Item).where(Item.job_id.in_(unfinished), Item.settled_at.is_(None))
                   .values(updated_at=past).execution_options(synchronize_session=False))
        db.execute(update(Job).where(Job.next_attempt_at.is_not(None), Job.status.not_in(FINISHED))
                   .values(next_attempt_at=past).execution_options(synchronize_session=False))
        db.execute(update(Job).where(Job.lease_expires_at.is_not(None))
                   .values(lease_expires_at=past).execution_options(synchronize_session=False))
        db.commit()


def run(api, job_id: str, *, limit: int = 300) -> dict:
    """The worker until this change is finished. Every card on the way adds up."""
    api.db.commit()
    for _ in range(limit):
        shown = card(api, job_id)
        counts = shown["counts"]
        assert counts["total"] == sum(
            counts[key] for key in ("updated", "already", "not_sent_yet", "attention", "remaining")
        ), counts  # The punches it only asks about are in none of these.
        assert counts["checking"] >= 0
        if shown["status"] in FINISHED:
            assert counts["checking"] == counts["remaining"] == 0 and shown["progress_percent"] == 100
            assert shown["finished_at"]
            return shown
        if not step(api.oracle).worked:
            skip_the_waits(api)
    raise AssertionError(f"The change did not finish: {shown}")


def the_loop(api, enough, *, seconds: float) -> None:
    """The worker loop for a while: a step, and what is left when there was nothing to correct.

    Until ``enough`` says so. In real time: the worker asks at most every 2 seconds.
    """
    api.db.commit()

    async def turn() -> None:
        left_over = cc.LeftOverCheck(api.oracle.transport)
        until = time.monotonic() + seconds
        try:
            while not enough() and time.monotonic() < until:
                step = await cc.advance_once(transport=api.oracle.transport)
                if not step.worked:
                    await left_over.tick()
                    await asyncio.sleep(0.05)
        finally:
            await left_over.close()

    asyncio.run(turn())


def left_in_oracle(api, expected: dict[str, int], *, seconds: float = 15) -> dict[str, dict]:
    """The worker until each finished card says how many punches Oracle still has."""
    cards: dict[str, dict] = {}

    def told() -> dict[str, int | None]:
        cards.update({job_id: card(api, job_id) for job_id in expected})
        return {job_id: shown["oracle"]["left_rows"] for job_id, shown in cards.items()}

    the_loop(api, lambda: told() == expected, seconds=seconds)
    assert told() == expected, f"the cards say {told()}, not {expected}"
    assert all(shown["oracle"]["left_checked_at"] for shown in cards.values())
    return cards


def groups(response) -> list[dict]:
    assert response.status_code == 200, response.text
    body = response.json()
    assert set(body) == {"current_cnic_masked", "rows"}
    for row in body["rows"]:
        assert GROUP_KEYS <= set(row), GROUP_KEYS - set(row)
        assert row["kind"] in {"THIS_MACHINE", "OTHER_MACHINE"}
        assert set(row["machine"]) == {"serial", "device_name", "connector_id"}
        assert row["blocked"] is None or set(row["blocked"]) == {"code", "text"}
        assert row["confirm"] is None or set(row["confirm"]) == {"reasons", "text"}
        for told in (row["blocked"], row["confirm"]):
            assert told is None or (told["text"] and "_" not in told["text"])
        assert 0 <= row["released"] <= row["total"]
    return body["rows"]


def past(api, connector, user) -> list[dict]:
    api.db.commit()
    return groups(api.client.get(f"{user_url(connector, user)}/past-cnics"))


def ask_lookup(api, connector, user, cnic: str):
    api.db.commit()
    return api.client.post(
        f"{user_url(connector, user)}/past-cnics/lookup", json={"cnic": cnic}, headers=api.headers
    )


def lookup(api, connector, user, cnic: str) -> list[dict]:
    rows = groups(ask_lookup(api, connector, user, cnic))
    assert {row["cnic_masked"] for row in rows} == {format_cnic(cnic)}
    return rows


def elsewhere_group(rows: list[dict], cnic: str = A) -> dict:
    """The one group of this CNIC that was made on another machine."""
    found = [row for row in rows if row["kind"] == "OTHER_MACHINE"]
    assert [row["cnic_masked"] for row in found] == [format_cnic(cnic)], found
    return found[0]


def own_group(rows: list[dict]) -> dict:
    found = [row for row in rows if row["kind"] == "THIS_MACHINE"]
    assert len(found) == 1, found
    return found[0]


def begin(api, connector, user, group: dict | str, name: str | None = None, **more):
    api.db.commit()
    token = group if isinstance(group, str) else group["group_token"]
    return start_by_hand(api, connector, user, token, name or uuid4().hex, **more)


def begun(response) -> str:
    assert response.status_code == 200, response.text
    job = response.json()["job"]
    assert (job["source"], job["decision"], job["status"]) == ("MANUAL", "UPDATE", "QUEUED")
    return job["job_id"]


# --------------------------------------------------------------------------
# What must hold after every scenario
# --------------------------------------------------------------------------


def everything(api) -> SimpleNamespace:
    """Every row of Oracle and every punch and delivery row of the dashboard."""
    with api.sessions() as db:
        punch_rows = {row["event_uid"]: dict(row) for row in db.execute(select(AttendanceEvent.__table__)).mappings()}
        delivery = {
            row.attendance_event_id: (row.status, row.acknowledged_at)
            for row in db.execute(select(
                OrdsOutbox.attendance_event_id, OrdsOutbox.status, OrdsOutbox.acknowledged_at))
        }
    return SimpleNamespace(oracle=deepcopy(api.oracle.rows), punches=punch_rows, delivery=delivery)


def only_moved(api, before: SimpleNamespace, moved, new: str = B, *, may_learn=()) -> None:
    """Exactly ``moved`` went to ``new``, in Oracle and in the dashboard. Nothing else changed.

    ``may_learn``: punches Oracle already had under ``new`` whose empty CNIC in
    the dashboard may be filled in (Oracle answered a repeated request).
    """
    after, moved, may_learn = everything(api), set(moved), set(may_learn)
    assert after.oracle.keys() == before.oracle.keys() and after.punches.keys() == before.punches.keys()
    assert {uid for uid, row in after.oracle.items() if row != before.oracle[uid]} == moved
    assert all(after.oracle[uid] == {**before.oracle[uid], "cnic": new} for uid in moved)
    assert after.delivery == before.delivery  # Nothing is sent again, and nothing stopped being sent.
    for uid, row in after.punches.items():
        changed = {column for column, value in row.items() if value != before.punches[uid][column]}
        if uid in moved or (uid in may_learn and changed):
            assert decrypt_cnic(row["cnic_encrypted"]) == new
            assert (row["cnic_lookup_hash"], row["cnic_last4"]) == (cnic_lookup(new), new[-4:])
            assert changed <= CORRECTED_COLUMNS, changed
        else:
            assert not changed, (uid, changed)
    requests_are_honest(api, after, new)


def requests_are_honest(api, now: SimpleNamespace, new: str) -> None:
    """Every request was well formed and named each punch by its own machine and user ID."""
    assert not api.oracle.malformed
    for body in api.oracle.calls("changes"):
        assert body["new_cnic"] == new
        for item in body["items"]:
            row = now.punches[item["event_uid"]]
            assert row["user_id"] == body["user_id"]
            assert row["device_serial"] in {body["device_serial"], None}


def again_moves_nothing(api, connector, user, old: str = A, new: str = B, *, may_learn=()) -> None:
    """The same correction once more, as an edit and by hand: nothing is left for it to move."""
    before, moved = everything(api), len(api.oracle.moved)
    run(api, corrected(api, user, old))
    own = own_group(lookup(api, connector, user, old))
    if own["blocked"] is None:
        run(api, begun(begin(api, connector, user, own, confirmed_same_person=True)))
    assert len(api.oracle.moved) == moved
    only_moved(api, before, (), new, may_learn=may_learn)


# --------------------------------------------------------------------------
# (a) An edited CNIC whose punches a direct release had sent
# --------------------------------------------------------------------------


def test_a_every_punch_oracle_has_under_the_old_cnic_moves_whoever_sent_it(both):
    api = both
    connector, user = a_place(api)
    old = punches(api, connector, 20, saved=A)
    old += punches(api, connector, 400, sent=A)
    old += punches(api, connector, 70, sent=A, older_approval=True)
    sent_new = punches(api, connector, 1000, sent=B) + punches(api, connector, 400, saved=B)
    assert len(old) == 490 and len(sent_new) == 1400 and api.oracle.under(A) == 490
    before = everything(api)
    job_id = corrected(api, user)
    checked, asked_for = [], []
    for _ in range(100):  # The card on the way: only the saved punches count until Oracle answers.
        shown = card(api, job_id)
        if shown["status"] in FINISHED:
            break
        checked.append(shown["counts"]["checking"])
        asked_for.append(shown["counts"]["remaining"])
        step(api.oracle)
    assert max(checked) > 400 and max(asked_for) <= 20
    shown = run(api, job_id)
    assert shown["status"] == "COMPLETED" and shown["waiting"] is None
    assert shown["counts"] == {
        "total": 490, "updated": 490, "already": 0, "not_sent_yet": 0, "attention": 0, "remaining": 0,
        "checking": 0,
    }
    only_moved(api, before, old)
    assert api.oracle.under(A) == 0 and {uid for uid, _old, _new in api.oracle.moved} == set(old)
    assert api.client.get(f"{ROOT}/{job_id}").json()["items"] == []
    # The card is true: Oracle is asked how many are left, and there are none.
    done = left_in_oracle(api, {job_id: 0})[job_id]
    assert done["status_text"] == CORRECTED and done["detail_text"] == "490 punches corrected in Oracle."
    assert done["oracle"]["old_cnic_in_hr"] is False
    names = [name for _method, name, _body, _headers in api.oracle.requests]
    # What is left is asked last: never before a punch was moved, and once for this change.
    assert names.count("preview") == 1 and names[-1] == "preview"
    again_moves_nothing(api, connector, user)


def test_a_the_start_date_keeps_the_released_punches_before_it_out(api):
    connector, user = a_place(api)
    early = datetime(2026, 7, 1, 4, tzinfo=timezone.utc)
    punches(api, connector, 3, saved=A, first=early)
    punches(api, connector, 4, sent=A, first=early)
    late = punches(api, connector, 2, saved=A) + punches(api, connector, 5, sent=A)
    before = everything(api)
    job = record(api.db, user, A, source="TERMINAL", decision="PENDING")
    api.db.commit()
    assert not step(api.oracle).worked and not api.oracle.calls("changes")  # Nobody answered yet.
    assert act(api, job, "decision", action="UPDATE", from_date="2026-08-15").status_code == 200
    shown = run(api, job.job_id)
    assert (shown["counts"]["total"], shown["counts"]["updated"]) == (7, 7)
    only_moved(api, before, late)
    # Those 7 are the earlier holder's of this user ID and stay on purpose: the card must not
    # send the operator to Past CNICs, which would move them to Hamid.
    the_loop(api, lambda: card(api, job.job_id)["oracle"]["left_checked_at"], seconds=15)
    done = card(api, job.job_id)
    with api.sessions() as db:
        assert db.scalar(select(Job.oracle_left_rows).where(Job.job_id == job.job_id)) == 7
    assert done["oracle"]["left_checked_at"] and done["oracle"]["left_rows"] is None
    assert done["status_text"] == CORRECTED and done["detail_text"] == "7 punches corrected in Oracle."


def test_a_a_punch_saved_without_a_serial_is_found_under_both_names_oracle_may_have(api):
    connector, user = a_place(api)
    moved = punches(api, connector, 2, saved=A, serial=None)  # Oracle: the serial of the machine.
    moved += punches(api, connector, 3, sent=A, serial=None)  # Oracle: "unknown".
    moved += punches(api, connector, 1, saved=A)
    assert {api.oracle.rows[uid]["serial"] for uid in moved} == {SERIAL, "unknown"}
    before = everything(api)
    shown = run(api, corrected(api, user))
    assert shown["status"] == "COMPLETED" and shown["counts"]["updated"] == 6
    only_moved(api, before, moved)
    again_moves_nothing(api, connector, user)


def test_a_the_edit_dialog_counts_what_a_release_sent_and_what_is_on_other_machines(api):
    connector, user = a_place(api, cnic=A)
    punches(api, connector, 5, saved=A)
    punches(api, connector, 7, sent=A)
    third = another_machine(api)
    punches(api, third, 2, saved=A)
    punches(api, third, 4, sent=A)
    before = everything(api)
    response = api.client.post(
        f"{user_url(connector, user)}/cnic-change-preview", json={"cnic": B}, headers=api.headers
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["punches"]["total"] == 12 and body["elsewhere"] == {"punches": 6, "machines": 1}
    assert job_count(api.db) == 0
    only_moved(api, before, ())


# --------------------------------------------------------------------------
# (b) The machine at the place was replaced
# --------------------------------------------------------------------------


def test_b_punches_of_the_former_machine_move_only_when_the_operator_says_so(both):
    api = both
    connector, user = a_place(api)
    here = punches(api, connector, 6, saved=A) + punches(api, connector, 4, sent=A)
    # The same board, when it was on the machine that stood here before.
    former = punches(api, connector, 119, saved=A, serial=FORMER_SERIAL)
    released = punches(api, connector, 22, sent=A, serial=FORMER_SERIAL)
    punches(api, connector, 5, saved=D, serial=FORMER_SERIAL, user_id="2000", name=SARA)
    punches(api, connector, 5, sent=D, serial=FORMER_SERIAL, user_id="2000", name=SARA)
    # A release that named the old CNIC was replaced by one that sent the new one.
    punches(api, connector, 3, sent=B, replaced_release=A, serial=FORMER_SERIAL)
    # The same punches read a second time, and punches the dashboard never had.
    api.oracle.add(A, 40, serial=FORMER_SERIAL)
    api.oracle.add(A, 50, serial=FORMER_SERIAL)
    before = everything(api)

    first = corrected(api, user)
    shown = run(api, first)
    assert shown["counts"]["total"] == shown["counts"]["updated"] == 10
    only_moved(api, before, here)
    # The card does not say "corrected" while Oracle still has 231 of them.
    done = left_in_oracle(api, {first: 231})[first]
    assert done["status"] == "COMPLETED" and done["status_text"] == MORE_LEFT
    assert left_text(231) in done["detail_text"]

    group = elsewhere_group(past(api, connector, user))
    assert (group["total"], group["released"], group["user_id"]) == (141, 22, "1034")
    assert group["machine"] == {
        "serial": FORMER_SERIAL, "device_name": "LF-ZONE-SWAT-01", "connector_id": connector.connector_id}
    assert group["blocked"] is None and group["confirm"] is None and group["display_name"] == HAMID
    assert group["first_at"] == "2026-09-01T04:00:00+00:00" and group["last_at"] > group["first_at"]
    # Listing it moves nothing, and neither does the worker by itself.
    for _ in range(3):
        step(api.oracle)
    only_moved(api, before, here)

    second = begun(begin(api, connector, user, group))
    shown = run(api, second)
    assert shown["counts"]["total"] == shown["counts"]["updated"] == 141
    assert shown["connector_id"] == connector.connector_id and shown["user"]["user_key"] == user.user_key
    only_moved(api, before, here + former + released)
    # The duplicates and the rows only Oracle knows stay, and both cards say how many.
    assert api.oracle.under(A) == 90
    for done in left_in_oracle(api, {first: 90, second: 90}).values():
        assert done["status_text"] == MORE_LEFT and left_text(90) in done["detail_text"]
    assert [row for row in past(api, connector, user) if row["cnic_masked"] == format_cnic(A)] == []
    assert own_group(lookup(api, connector, user, A))["oracle_rows"] == 90
    again_moves_nothing(api, connector, user)


def test_b_a_correction_of_another_machines_punches_leaves_this_machines_alone(both):
    """The operator started only the group of the former machine: nobody was asked about these here."""
    api = both
    connector, user = a_place(api)
    here = punches(api, connector, 3, saved=A) + punches(api, connector, 2, sent=A)
    here += punches(api, connector, 2, saved=B, oracle=A)
    former = punches(api, connector, 4, saved=A, serial=FORMER_SERIAL)
    former += punches(api, connector, 3, sent=A, serial=FORMER_SERIAL)
    before = everything(api)
    rows = lookup(api, connector, user, A)
    assert own_group(rows)["total"] == 5 and elsewhere_group(rows)["total"] == 7
    shown = run(api, begun(begin(api, connector, user, elsewhere_group(rows))))
    assert shown["counts"]["total"] == shown["counts"]["updated"] == 7
    only_moved(api, before, former)
    assert {api.oracle.rows[uid]["cnic"] for uid in here} == {A}


def test_b_a_correction_answered_on_another_machine_tells_which_older_cnic_to_look_for(api):
    """Hamid's CNIC was corrected on the third machine. Here he had the new one from the start."""
    connector, user = a_place(api)
    third = another_machine(api, [person(B, HAMID)])
    run(api, corrected(api, user_of(api.db, third)))
    former = punches(api, connector, 4, saved=A, serial=FORMER_SERIAL)
    before = everything(api)
    group = elsewhere_group(past(api, connector, user))
    assert (group["total"], group["machine"]["serial"]) == (4, FORMER_SERIAL)
    assert group["blocked"] is None and group["confirm"] is None
    run(api, begun(begin(api, connector, user, group)))
    only_moved(api, before, former)
    again_moves_nothing(api, connector, user)


def test_b_what_is_left_may_be_an_hr_employees_own_and_then_nothing_is_said(api):
    connector, user = a_place(api)
    here = punches(api, connector, 4, saved=A)
    api.oracle.add(A, 9, serial=THIRD_SERIAL, user_id="77")
    api.oracle.hr.update({A, B})
    before = everything(api)
    job_id = corrected(api, user)
    run(api, job_id)
    only_moved(api, before, here)
    done = left_in_oracle(api, {job_id: 9})[job_id]
    assert done["oracle"]["old_cnic_in_hr"] is True and done["status_text"] == CORRECTED
    assert "still has" not in done["detail_text"]


def test_b_changes_finished_before_this_release_are_looked_at_once(api):
    """Four older changes. Nothing was ever asked about the first, the second is due again."""
    connector, user = a_place(api)
    api.oracle.add(A, 6, serial=FORMER_SERIAL)
    api.oracle.add(E, 8, serial=FORMER_SERIAL)
    now, before = utc_now(), everything(api)
    asked_yesterday = {"oracle_left_rows": 9, "oracle_left_checked_at": now - timedelta(hours=25)}
    jobs = {}
    for old, finished, state in (
        (A, now - timedelta(days=60), {}),
        (E, now - timedelta(days=5), asked_yesterday),
        ("3520277777777", now - timedelta(days=60), asked_yesterday),  # Its 30 days are over.
        ("3520266666666", now - timedelta(days=5), {"decision": "KEEP", "status": "KEPT"}),
    ):
        job = record(api.db, user, old)
        api.db.flush()
        for column, value in {
            "status": "COMPLETED", "finished_at": finished, "frozen_at": finished, "next_attempt_at": None,
            **state,
        }.items():
            setattr(job, column, value)
        api.db.commit()
        jobs[old] = job.job_id
    cards = left_in_oracle(api, {jobs[A]: 6, jobs[E]: 8})
    assert cards[jobs[A]]["status_text"] == NOTHING_YET and left_text(6) in cards[jobs[A]]["detail_text"]
    the_loop(api, lambda: False, seconds=2.5)
    asked = [body["old_cnic"] for body in api.oracle.calls("preview")]
    assert sorted(asked) == sorted([A, E])
    assert card(api, jobs["3520277777777"])["oracle"]["left_rows"] == 9
    assert card(api, jobs["3520266666666"])["oracle"]["left_rows"] is None
    only_moved(api, before, ())


# --------------------------------------------------------------------------
# (c) The dashboard shows the new CNIC, Oracle has the old one
# --------------------------------------------------------------------------


def test_c_a_typed_cnic_finds_punches_only_oracle_has_under_it(both):
    api = both
    connector, user = a_place(api)
    wrong = punches(api, connector, 30, saved=B, oracle=A)  # Changed before corrections existed.
    punches(api, connector, 12, saved=B)
    before = everything(api)
    # The dashboard knows no punch under the older CNIC, and no other machine: Oracle is not asked.
    assert past(api, connector, user) == [] and not api.oracle.requests
    rows = lookup(api, connector, user, A)
    assert len(rows) == 1
    own = own_group(rows)
    assert (own["total"], own["released"], own["oracle_rows"]) == (0, 0, 30)
    assert own["first_at"] is own["last_at"] is own["display_name"] is None
    # No punch, so perhaps no board that captured one; never another machine's.
    assert own["machine"]["serial"] == SERIAL
    assert own["machine"]["connector_id"] in {connector.connector_id, None}
    assert own["user_id"] == "1034" and own["blocked"] is None
    assert own["confirm"]["reasons"] == ["NAME_UNKNOWN"]
    refused(begin(api, connector, user, own), 409, "CNIC_CHANGE_CONFIRM_REQUIRED")
    assert job_count(api.db) == 0
    job_id = begun(begin(api, connector, user, own, confirmed_same_person=True))
    shown = run(api, job_id)
    assert shown["status"] == "COMPLETED" and shown["counts"]["updated"] == shown["counts"]["total"] == 30
    assert (shown["old_cnic_masked"], shown["new_cnic_masked"]) == (format_cnic(A), format_cnic(B))
    only_moved(api, before, wrong)
    assert left_in_oracle(api, {job_id: 0})[job_id]["status_text"] == CORRECTED
    again_moves_nothing(api, connector, user)
    # The typed CNIC is in no audit row.
    with api.sessions() as db:
        audited = json.dumps([[row.before, row.after] for row in db.scalars(select(AuditEvent))], default=str)
    assert A not in audited and format_cnic(A) not in audited and cnic_lookup(A) not in audited


def test_c_a_typed_cnic_that_cannot_be_an_older_one_is_refused(api):
    connector, user = a_place(api)
    refused(ask_lookup(api, connector, user, B), 409, "CNIC_UNCHANGED")
    refused(ask_lookup(api, connector, user, "35202-111"), 422, "CNIC_INVALID")
    no_token = api.client.post(f"{user_url(connector, user)}/past-cnics/lookup", json={"cnic": A})
    assert no_token.status_code == 403
    assert not api.oracle.calls("changes") and job_count(api.db) == 0


@pytest.mark.parametrize("situation,code", [
    ("the CNIC of someone else on this machine", "OLD_CNIC_IN_USE"),
    ("the CNIC of an HR employee", "OLD_CNIC_IN_HR"),
    ("a different person answered", "DIFFERENT_PERSON"),
    ("Oracle is down", "ORACLE_NOT_ASKED"),
])
def test_c_a_typed_cnic_of_someone_else_starts_nothing_on_this_machine(api, situation, code):
    connector, user = a_place(api)
    punches(api, connector, 4, saved=B, oracle=A)
    typed = D if code == "OLD_CNIC_IN_USE" else A
    ready = own_group(lookup(api, connector, user, typed))
    if code == "OLD_CNIC_IN_HR":
        api.oracle.hr.add(A)
    elif code == "DIFFERENT_PERSON":
        corrected(api, user, A, decision="KEEP")
    elif code == "ORACLE_NOT_ASKED":
        api.oracle.down = True
    before, jobs = everything(api), job_count(api.db)
    own = own_group(lookup(api, connector, user, typed))
    assert own["blocked"]["code"] == code
    for group in (ready, own):
        if group["group_token"]:
            for confirmed in (False, True):
                refused(begin(api, connector, user, group, confirmed_same_person=confirmed), 409, code)
    assert job_count(api.db) == jobs
    only_moved(api, before, ())


# --------------------------------------------------------------------------
# (d) A user ID another person had before, or has now
# --------------------------------------------------------------------------


def test_d_released_punches_of_the_person_who_had_the_user_id_before_stay_his(both):
    api = both
    connector, user = a_place(api)
    # The user ID was Kamran's. "A different person" was the answer when Hamid got it.
    theirs = punches(api, connector, 6, saved=E, name=KAMRAN)
    theirs += punches(api, connector, 8, sent=E, name=KAMRAN) + punches(api, connector, 3, sent=E, name=None)
    his = punches(api, connector, 5, saved=A) + punches(api, connector, 7, sent=A)
    api.db.add(kept := _kept_change(api, connector, user, old=E, new=A))
    api.db.commit()
    before = everything(api)
    job_id = corrected(api, user)
    shown = run(api, job_id)
    assert shown["status"] == "COMPLETED" and shown["counts"]["updated"] == shown["counts"]["total"] == 12
    only_moved(api, before, his)
    assert api.oracle.under(E) == len(theirs) == 17
    # Oracle was never even told that these punches could be under another CNIC than the old one.
    named = {item["old_cnic"] for body in api.oracle.calls("changes") for item in body["items"]}
    assert named == {A}
    assert card(api, kept.job_id)["status"] == "KEPT"
    again_moves_nothing(api, connector, user)


def _kept_change(api, connector, user, *, old: str, new: str) -> Job:
    """The user ID went from the person with ``old`` to the person with ``new``, some time ago."""
    then = utc_now() - timedelta(days=200)
    return Job(
        connector_id=connector.id, zkt_device_id=connector.zkt_device.id, device_user_id=user.id,
        user_id=user.user_id, terminal_serial=connector.zkt_device.serial, display_name=user.display_name,
        old_cnic_encrypted=encrypt_cnic(old), old_cnic_lookup_hash=cnic_lookup(old), old_cnic_last4=old[-4:],
        new_cnic_encrypted=encrypt_cnic(new), new_cnic_lookup_hash=cnic_lookup(new), new_cnic_last4=new[-4:],
        from_hashes=[cnic_lookup(old)], source="TERMINAL", decision="KEEP", decided_by=ADMIN, decided_at=then,
        status="KEPT", created_by=ADMIN, created_at=then, updated_at=then, finished_at=then,
    )


def test_d_a_correction_of_the_person_who_has_the_user_id_now_leaves_the_former_ones_punches(api):
    """The user ID went from Hamid (A) to Bilal (C). Then a typing mistake in Bilal's CNIC is corrected (to B)."""
    connector, user = a_place(api, others=False)
    snapshot(api.db, connector, [person(B, BILAL), person(D, SARA, "8", "2000")])
    punches(api, connector, 4, saved=A)
    punches(api, connector, 9, sent=A)
    today = punches(api, connector, 2, saved=C, name=BILAL) + punches(api, connector, 6, sent=C, name=BILAL)
    api.db.add(_kept_change(api, connector, user, old=A, new=C))
    api.db.commit()
    before = everything(api)
    shown = run(api, corrected(api, user, C))
    assert shown["status"] == "COMPLETED" and shown["counts"]["updated"] == shown["counts"]["total"] == 8
    only_moved(api, before, today)
    assert api.oracle.under(A) == 13
    # Typing the former person's CNIC does not start it either. "A different person" was the
    # last answer about that CNIC, though not the last answer for the user ID: blocked is the
    # safe reading, asking for the operator's word (another name) the least there must be.
    own = own_group(lookup(api, connector, user, A))
    assert own["total"] == 13 and (own["blocked"] or own["confirm"])
    if own["blocked"]:
        assert own["blocked"]["code"] == "DIFFERENT_PERSON"
    else:
        assert "NAME_DIFFERS" in own["confirm"]["reasons"]
    if own["group_token"]:
        refused(begin(api, connector, user, own), 409,
                "DIFFERENT_PERSON" if own["blocked"] else "CNIC_CHANGE_CONFIRM_REQUIRED")
    again_moves_nothing(api, connector, user, C)
    only_moved(api, before, today)


# --------------------------------------------------------------------------
# (e) Another machine's punches: ready, to be confirmed, or blocked
# --------------------------------------------------------------------------


def corrected_here(api):
    """Hamid's own machine is done (A to B). Answers him, his machine and a third machine."""
    connector, user = a_place(api)
    punches(api, connector, 3, saved=A)
    run(api, corrected(api, user))
    return connector, user, another_machine(api)


def test_e_his_own_punches_of_another_machine_are_ready(both):
    api = both
    # He is enrolled there too, still with the old CNIC: the same name, so nothing is in the way.
    connector, user, third = corrected_here(api)
    snapshot(api.db, third, [person(A, HAMID), person(E, KAMRAN, "9", "3001")])
    api.db.commit()
    his = punches(api, third, 4, saved=A) + punches(api, third, 3, sent=A)
    punches(api, third, 5, saved=E, user_id="3001", name=KAMRAN)
    punches(api, third, 5, sent=E, user_id="3001", name=KAMRAN)
    before = everything(api)
    group = elsewhere_group(past(api, connector, user))
    assert (group["total"], group["released"]) == (7, 3)
    assert group["machine"] == {
        "serial": THIRD_SERIAL, "device_name": "LF-ZONE-DIR-21", "connector_id": third.connector_id}
    assert group["blocked"] is None and group["confirm"] is None
    asked = len(api.oracle.calls("changes"))
    job_id = begun(begin(api, connector, user, group))
    shown = run(api, job_id)
    # It is about that machine only: the card stays with the person the operator opened.
    assert shown["connector_id"] == connector.connector_id and shown["counts"]["updated"] == 7
    assert {(body["device_serial"], body["user_id"]) for body in api.oracle.calls("changes")[asked:]} == {
        (THIRD_SERIAL, "1034")}
    only_moved(api, before, his)
    again_moves_nothing(api, connector, user)


@pytest.mark.parametrize("names,user_id,reasons", [
    ([KAMRAN], "1034", ["NAME_DIFFERS"]),
    # The first and the last name of the alphabet are his. The one between them is not.
    (["Hamid", "Hamid Iqbal", HAMID], "1034", ["NAME_DIFFERS"]),
    ([None], "1034", ["NAME_UNKNOWN"]),
    ([HAMID], "5077", ["OTHER_USER_ID"]),
    ([KAMRAN], "5077", ["NAME_DIFFERS", "OTHER_USER_ID"]),
], ids=["another-name", "one-other-name-among-his", "no-name", "another-user-id", "both"])
def test_e_a_doubtful_group_needs_the_operators_word(api, names, user_id, reasons):
    connector, user, third = corrected_here(api)
    theirs = []
    for name in names:
        theirs += punches(api, third, 2, saved=A, user_id=user_id, name=name)
        theirs += punches(api, third, 1, sent=A, user_id=user_id, name=name)
    before, jobs = everything(api), job_count(api.db)
    group = elsewhere_group(past(api, connector, user))
    assert group["blocked"] is None and sorted(group["confirm"]["reasons"]) == sorted(reasons)
    assert (group["user_id"], group["total"]) == (user_id, len(theirs))
    refused(begin(api, connector, user, group), 409, "CNIC_CHANGE_CONFIRM_REQUIRED")
    refused(begin(api, connector, user, group, confirmed_same_person=False), 409, "CNIC_CHANGE_CONFIRM_REQUIRED")
    assert job_count(api.db) == jobs
    only_moved(api, before, ())
    shown = run(api, begun(begin(api, connector, user, group, confirmed_same_person=True)))
    assert shown["status"] == "COMPLETED" and shown["counts"]["updated"] == len(theirs)
    only_moved(api, before, theirs)
    again_moves_nothing(api, connector, user)


def _hr_gets_the_employee(api, third) -> None:
    api.oracle.hr.add(A)


def _someone_else_gets_the_cnic(api, third) -> None:
    fourth = make_connector(api.db, mac="e0:72:a1:00:00:91", zone="LF-ZONE-DIR-31", serial="PGB0000000088")
    snapshot(api.db, fourth, [person(A, KAMRAN, "9", "3001")])
    api.db.commit()


def _a_different_person_is_answered_there(api, third) -> None:
    snapshot(api.db, third, [person(E, SARA)])
    api.db.commit()
    corrected(api, user_of(api.db, third), A, decision="KEEP")


def _oracle_goes_down(api, third) -> None:
    api.oracle.down = True


@pytest.mark.parametrize("happens,code", [
    (_hr_gets_the_employee, "OLD_CNIC_IN_HR"),
    (_someone_else_gets_the_cnic, "OLD_CNIC_IN_USE"),
    (_a_different_person_is_answered_there, "DIFFERENT_PERSON"),
    (_oracle_goes_down, "ORACLE_NOT_ASKED"),
], ids=["hr-employee", "active-holder", "different-person", "oracle-down"])
def test_e_a_blocked_group_never_starts_not_with_an_older_list_and_not_confirmed(both, happens, code):
    api = both
    connector, user, third = corrected_here(api)
    his = punches(api, third, 4, saved=A) + punches(api, third, 3, sent=A)
    ready = elsewhere_group(past(api, connector, user))
    assert ready["blocked"] is None and ready["confirm"] is None
    happens(api, third)
    before, jobs = everything(api), job_count(api.db)
    # The list the operator still has open is from before.
    for confirmed in (False, True):
        refused(begin(api, connector, user, ready, confirmed_same_person=confirmed), 409, code)
    now = elsewhere_group(past(api, connector, user))
    assert now["blocked"]["code"] == code
    if now["group_token"]:
        for confirmed in (False, True):
            refused(begin(api, connector, user, now, confirmed_same_person=confirmed), 409, code)
    assert job_count(api.db) == jobs
    for _ in range(3):
        step(api.oracle)
    only_moved(api, before, ())
    if code == "ORACLE_NOT_ASKED":  # Oracle is back: the same group starts.
        api.oracle.down = False
        cc.reset_oracle_state()
        run(api, begun(begin(api, connector, user, elsewhere_group(past(api, connector, user)))))
        only_moved(api, before, his)


def test_e_an_older_list_does_not_pass_a_name_that_arrived_since(api):
    connector, user, third = corrected_here(api)
    punches(api, third, 4, saved=A)
    ready = elsewhere_group(past(api, connector, user))
    assert ready["confirm"] is None
    punches(api, third, 1, sent=A, name=KAMRAN)
    before, jobs = everything(api), job_count(api.db)
    refused(begin(api, connector, user, ready), 409, "CNIC_CHANGE_CONFIRM_REQUIRED")
    assert job_count(api.db) == jobs
    only_moved(api, before, ())


def test_e_a_token_is_good_for_one_person_and_one_new_cnic_only(api):
    connector, user, third = corrected_here(api)
    punches(api, third, 4, saved=A)
    token = elsewhere_group(past(api, connector, user))["group_token"]
    before, jobs = everything(api), job_count(api.db)
    sara = user_of(api.db, connector, "2000")
    refused(begin(api, connector, sara, token, confirmed_same_person=True), 409, "CNIC_CHANGE_TOKEN_INVALID")
    # His CNIC changes again: the list from before would move the punches to the wrong one.
    snapshot(api.db, connector, [person(E, HAMID), person(D, SARA, "8", "2000")])
    api.db.commit()
    late = begin(api, connector, user, token, confirmed_same_person=True)
    assert late.status_code == 409, late.text
    assert late.json()["detail"]["code"] in {"CNIC_CHANGE_TOKEN_INVALID", "CNIC_CHANGE_DECIDE_FIRST"}
    assert job_count(api.db) == jobs + 1  # The change the machine's list showed, waiting for an answer.
    for _ in range(3):
        step(api.oracle)
    only_moved(api, before, ())


# --------------------------------------------------------------------------
# (f) Things that go wrong on the way
# --------------------------------------------------------------------------


class Crash(BaseException):
    """The dashboard stopped here: nothing after this point was saved."""


@contextmanager
def crash_after_oracles_next_answer(api):
    """The process dies between Oracle's commit and the dashboard's own."""
    dead = []

    def stop(_session) -> None:
        if dead:
            raise Crash

    api.oracle.answered = lambda: dead.append(True)
    sa_event.listen(Session, "before_commit", stop)
    try:
        yield
    finally:
        sa_event.remove(Session, "before_commit", stop)
        api.oracle.answered = None


def started_again(monkeypatch) -> None:
    """A new process: another worker, and nothing in memory."""
    monkeypatch.setattr(cc, "WORKER_ID", uuid4().hex, raising=False)
    cc.reset_oracle_state()
    cc.forget_kept()


def mixed_punches(api, connector):
    """(under the old CNIC in Oracle, already under the new one without the dashboard knowing it)."""
    old = punches(api, connector, 5, saved=A) + punches(api, connector, 7, sent=A)
    return old, punches(api, connector, 3, sent=B)


def test_f_a_crash_after_oracles_answer_loses_nothing(both, monkeypatch):
    api = both
    monkeypatch.setattr(settings, "cnic_change_batch_size", 6)
    connector, user = a_place(api)
    old, new = mixed_punches(api, connector)
    before = everything(api)
    job_id = corrected(api, user)
    for crash in range(1, 4):
        moved = len(api.oracle.moved)
        with crash_after_oracles_next_answer(api):
            with pytest.raises(Crash):
                for _ in range(10):
                    step(api.oracle)
                    skip_the_waits(api)
        assert crash > 1 or len(api.oracle.moved) > moved  # Oracle had moved some of them.
        started_again(monkeypatch)
        skip_the_waits(api)
    shown = run(api, job_id)
    assert shown["status"] == "COMPLETED" and shown["counts"]["attention"] == 0
    assert shown["counts"]["updated"] + shown["counts"]["already"] >= 12
    # Every punch Oracle moved has its new CNIC in the dashboard, also those that had none saved.
    only_moved(api, before, old, may_learn=new)
    assert len(api.oracle.moved) == 12
    again_moves_nothing(api, connector, user, may_learn=new)


def test_f_answers_that_never_arrive_lose_nothing(both, monkeypatch):
    api = both
    monkeypatch.setattr(settings, "cnic_change_batch_size", 4)
    connector, user = a_place(api)
    old, new = mixed_punches(api, connector)
    api.oracle.lose_every = 2
    before = everything(api)
    shown = run(api, corrected(api, user))
    assert shown["status"] == "COMPLETED" and shown["counts"]["attention"] == 0
    only_moved(api, before, old, may_learn=new)
    assert len(api.oracle.moved) == 12  # Each once.
    api.oracle.lose_every = 0
    again_moves_nothing(api, connector, user, may_learn=new)


def test_f_oracle_down_or_busy_for_a_while_only_costs_time(api, monkeypatch):
    monkeypatch.setattr(settings, "cnic_change_batch_size", 5)
    connector, user = a_place(api)
    old, new = mixed_punches(api, connector)
    before = everything(api)
    job_id = corrected(api, user)
    step(api.oracle)
    api.oracle.down = True
    for _ in range(8):
        skip_the_waits(api)
        step(api.oracle)
        shown = card(api, job_id)
        assert shown["status"] in {"RUNNING", "WAITING_ORACLE"} and shown["counts"]["attention"] == 0
        assert shown["counts"]["remaining"] + shown["counts"]["checking"] > 0
    api.oracle.down = False
    cc.reset_oracle_state()
    busy = {"success": False, "error_code": "CNIC_CHANGE_FAILED", "oracle_sqlcode": -20953, "failure_line": 1}
    api.oracle.script = [httpx.Response(500, json=busy) for _ in range(5)]  # HR's own job is running.
    shown = run(api, job_id)
    assert not api.oracle.script and shown["status"] == "COMPLETED"
    assert shown["counts"]["attention"] == 0 and shown["waiting"] is None
    only_moved(api, before, old, may_learn=new)
    # What is left is asked when Oracle answers again, and that never held the correction up.
    api.oracle.down = True
    the_loop(api, lambda: False, seconds=0.5)
    assert card(api, job_id)["status"] == "COMPLETED"
    assert card(api, job_id)["oracle"]["left_rows"] is None
    api.oracle.down = False
    cc.reset_oracle_state()
    left_in_oracle(api, {job_id: 0})
    again_moves_nothing(api, connector, user, may_learn=new)


def arrives(api, uids: list[str], cnic: str) -> None:
    """The delivery on its way reaches Oracle, and the dashboard saves the confirmation."""
    now = utc_now()
    with api.sessions() as db:
        rows = dict(db.execute(select(AttendanceEvent.event_uid, AttendanceEvent).where(
            AttendanceEvent.event_uid.in_(uids))).all())
        for uid, row in rows.items():
            api.oracle.rows[uid] = {
                "cnic": cnic, "serial": row.device_serial, "user_id": row.user_id, "mobile": False}
        ids = [row.id for row in rows.values()]
        db.execute(update(AttendanceEvent).where(AttendanceEvent.id.in_(ids)).values(
            ords_status="ACKED_CHECK", oracle_confirmed_at=now).execution_options(synchronize_session=False))
        db.execute(update(OrdsOutbox).where(OrdsOutbox.attendance_event_id.in_(ids)).values(
            status="ACKED_CHECK", acknowledged_at=now).execution_options(synchronize_session=False))
        for approval in db.scalars(select(Decision).where(Decision.attendance_event_id.in_(ids))).all():
            item = db.get(AttendanceRecoveryItem, approval.item_id)  # The content check the guard asks for.
            item.status = "CONFIRMED"
            item.result = {
                **item.result, "oracle_verified_payload_digest": approval.payload_digest,
                "oracle_content_token": "c" * 64,
            }
        db.commit()


def test_f_a_punch_on_its_way_with_the_old_cnic_is_waited_for(both):
    api = both
    connector, user = a_place(api)
    here = punches(api, connector, 2, saved=A) + punches(api, connector, 3, sent=A)
    flying = punches(api, connector, 2, sent=A, on_its_way=True)
    flying += punches(api, connector, 1, saved=A, on_its_way=True)
    job_id = corrected(api, user)
    for _ in range(4):
        if not step(api.oracle).worked:  # As in the loop: it waits only when nothing was left to do.
            skip_the_waits(api)
    shown = card(api, job_id)
    assert shown["status"] == "RUNNING" and shown["finished_at"] is None
    assert (shown["counts"]["checking"], shown["counts"]["remaining"]) == (2, 1)
    assert shown["counts"]["updated"] == 5
    with api.sessions() as db:  # Nothing was written on them while they were being sent.
        assert {row.ords_status for row in db.scalars(select(AttendanceEvent).where(
            AttendanceEvent.event_uid.in_(flying)))} == {"IN_FLIGHT"}
        assert db.scalars(select(AttendanceEvent.cnic_lookup_hash).where(
            AttendanceEvent.event_uid.in_(flying[:2]))).all() == [None, None]
    arrives(api, flying, A)
    shown = run(api, job_id)
    assert shown["status"] == "COMPLETED" and shown["counts"]["updated"] == 8
    after = everything(api)
    assert {uid: after.oracle[uid]["cnic"] for uid in here + flying} == dict.fromkeys(here + flying, B)
    assert {after.punches[uid]["cnic_lookup_hash"] for uid in here + flying} == {cnic_lookup(B)}
    assert {uid for uid, _old, _new in api.oracle.moved} == set(here + flying)
    requests_are_honest(api, after, B)
    again_moves_nothing(api, connector, user)


def test_f_a_release_that_came_to_nothing_does_not_keep_the_correction_open(api):
    connector, user = a_place(api)
    here = punches(api, connector, 2, saved=A)
    flying = punches(api, connector, 1, sent=A, on_its_way=True)
    job_id = corrected(api, user)
    for _ in range(3):
        step(api.oracle)
        skip_the_waits(api)
    assert card(api, job_id)["status"] == "RUNNING"
    with api.sessions() as db:  # The release stopped before anything was sent: the punch is held again.
        held_id = db.scalar(select(AttendanceEvent.id).where(AttendanceEvent.event_uid == flying[0]))
        for model, column in ((AttendanceEvent, AttendanceEvent.id), (OrdsOutbox, OrdsOutbox.attendance_event_id)):
            status = "ords_status" if model is AttendanceEvent else "status"
            db.execute(update(model).where(column == held_id).values(**{status: "BLOCKED_IDENTITY"})
                       .execution_options(synchronize_session=False))
        db.commit()
    before = everything(api)
    shown = run(api, job_id)
    assert shown["status"] == "COMPLETED" and shown["counts"]["total"] == shown["counts"]["updated"] == 2
    only_moved(api, before, ())  # The two were moved before; the held punch is left for its own release.
    assert {uid for uid, _old, _new in api.oracle.moved} == set(here) and flying[0] not in api.oracle.rows


# --------------------------------------------------------------------------
# (g) A held punch released after a correction
# --------------------------------------------------------------------------

MINUTE, DAY = timedelta(minutes=1), timedelta(days=1)


def held_punch(api, connector, records, *, owner=None):
    """A held punch of five days ago without a CNIC, and what the machine's lists showed around it.

    ``records``: (CNIC, first seen, last seen), each counted from the punch.
    ``owner``: another person's row on the machine these records belong to.
    """
    db = api.db
    user, zkt = user_of(db, connector), connector.zkt_device
    when = utc_now() - 5 * DAY
    event = punch(db, connector, cnic=None, status="BLOCKED_IDENTITY", resolution="UNRESOLVED", when=when)
    for cnic, since, until in records:
        db.add(AttendanceIdentityHistory(
            zkt_device_id=zkt.id, device_user_id=(owner or user).id, terminal_serial=zkt.serial,
            user_id=user.user_id, uid=user.uid, fingerprint="f" * 64,
            cnic_encrypted=encrypt_cnic(cnic), cnic_lookup_hash=cnic_lookup(cnic),
            display_name_encrypted=encrypt_text(HAMID), first_snapshot_id=zkt.identity_snapshot_id,
            last_snapshot_id=zkt.identity_snapshot_id, last_revision=zkt.identity_snapshot_revision,
            observed_from=when + since, observed_until=when + until, closed=True, revoked=False,
        ))
    db.commit()
    return event


def one_click(api, event) -> str | None:
    """Release this held punch with one click. Answers the CNIC that goes to Oracle, or None: still held."""
    return released(api, event, lambda db: direct.quick_release(
        db, actor=ADMIN, event_ids=[event.id], idempotency_key=f"one-click-{uuid4().hex}")[0])


def choose(api, event, choice: str) -> str | None:
    """The same when a person chooses the CNIC in the send dialog."""
    return released(api, event, lambda db: direct.create(
        db, actor=ADMIN, request=send_request(db, event.id, key=f"by-hand-{uuid4().hex}", choice=choice)))


def released(api, event, approve) -> str | None:
    with api.sessions() as db:
        run_ = approve(db)
        db.commit()
        eligible = run_.eligible_count
    with api.sessions() as db:
        direct.advance_once(db)
        db.commit()
    with api.sessions() as db:
        approval = db.scalar(select(Decision).where(Decision.attendance_event_id == event.id))
        status = db.get(AttendanceEvent, event.id).ords_status
        assert (approval is not None) == bool(eligible) == (status == "PENDING")
        assert approval is not None or status == "BLOCKED_IDENTITY"
        return decrypt_json(approval.payload_encrypted)["cnic"] if approval is not None else None


def send_dialog(api, event) -> dict:
    with api.sessions() as db:
        return direct.preview(db, [event.id])["rows"][0]


COVERED = [(A, -20 * DAY, 4 * DAY)]
CHANGED_AROUND_IT = [(A, -20 * DAY, -10 * MINUTE), (B, 10 * MINUTE, 4 * DAY)]
CHANGED_LONG_AFTER = [(A, -20 * DAY, -10 * MINUTE), (B, 6 * 60 * MINUTE, 4 * DAY)]


@pytest.mark.parametrize("records", [COVERED, CHANGED_AROUND_IT], ids=["old-cnic-then", "changed-around-it"])
def test_g_a_held_punch_waits_for_a_person_after_the_correction(both, records):
    """ADD sends neither CNIC by itself. The one a person chooses arrives, and nothing is left to correct."""
    api = both
    connector, user = a_place(api)
    old = punches(api, connector, 2, saved=A)
    before = everything(api)
    run(api, corrected(api, user))
    only_moved(api, before, old)
    event = held_punch(api, connector, records)
    row = send_dialog(api, event)
    assert row["punch_time_cnic_corrected"] is True and "CURRENT" in row["cnic_choices"]
    assert row["default_cnic_choice"] is None and one_click(api, event) is None
    assert choose(api, event, "CURRENT") == B
    arrives(api, [event.event_uid], B)
    assert api.oracle.under(A) == 0
    again_moves_nothing(api, connector, user, may_learn=[event.event_uid])


@pytest.mark.parametrize("records,somebody_elses", [(CHANGED_LONG_AFTER, False), (COVERED, True)],
                         ids=["todays-cnic-too-late", "another-persons-row"])
def test_g_a_held_punch_stays_held_when_todays_cnic_is_not_on_offer(api, records, somebody_elses):
    connector, user = a_place(api)
    run(api, corrected(api, user))
    owner = user_of(api.db, connector, "2000") if somebody_elses else None
    event = held_punch(api, connector, records, owner=owner)
    row = send_dialog(api, event)
    assert row["cnic_choices"] == ["PUNCH_TIME"] and row["punch_time_cnic_corrected"] is True
    assert row["default_cnic_choice"] is None
    assert one_click(api, event) is None


@pytest.mark.parametrize("answers", [[], ["KEEP"], ["UPDATE", "KEEP"]],
                         ids=["no-correction", "a-different-person", "a-different-person-later"])
def test_g_without_a_standing_same_person_answer_the_release_is_as_before(api, answers):
    connector, user = a_place(api)
    for decision in answers:
        job_id = corrected(api, user, decision=decision)
        if decision == "UPDATE":
            run(api, job_id)
    event = held_punch(api, connector, COVERED)
    row = send_dialog(api, event)
    assert row["punch_time_cnic_corrected"] is False and row["default_cnic_choice"] == "PUNCH_TIME"
    assert one_click(api, event) == A


# --------------------------------------------------------------------------
# (h) Two corrections of the same person at once
# --------------------------------------------------------------------------


def test_h_a_second_correction_waits_until_the_first_has_finished(both):
    api = both
    connector, user = a_place(api)
    first = punches(api, connector, 3, saved=A)
    second = punches(api, connector, 4, saved=E, first=datetime(2026, 8, 1, 4, tzinfo=timezone.utc))
    former = punches(api, connector, 5, saved=A, serial=FORMER_SERIAL)
    before = everything(api)
    tokens = {row["cnic_masked"]: row for row in past(api, connector, user) if row["kind"] == "THIS_MACHINE"}
    job_id = begun(begin(api, connector, user, tokens[format_cnic(A)]))
    elsewhere = elsewhere_group(past(api, connector, user))

    def not_now(said: str) -> None:
        for group in (tokens[format_cnic(E)], elsewhere):
            answer = refused(begin(api, connector, user, group, confirmed_same_person=True), 409, "CNIC_CHANGE_RUNNING")
            assert answer["message"] == f"Another correction of this person is {said}"
        assert job_count(api.db) == 1

    not_now("still running. Wait until it has finished.")
    job = api.db.scalar(select(Job).where(Job.job_id == job_id))
    api.db.commit()
    # A paused one is not finished either.
    assert act(api, job, "pause").status_code == 200
    not_now("paused. Resume it first.")
    assert card(api, job_id)["status"] == "PAUSED"
    assert act(api, job, "resume").status_code == 200
    # The first is not disturbed by any of this.
    assert run(api, job_id)["counts"]["updated"] == 3
    only_moved(api, before, first)
    other = begun(begin(api, connector, user, tokens[format_cnic(E)]))
    run(api, other)
    only_moved(api, before, first + second)
    run(api, begun(begin(api, connector, user, elsewhere)))
    only_moved(api, before, first + second + former)
    assert card(api, job_id)["status"] == card(api, other)["status"] == "COMPLETED"
    again_moves_nothing(api, connector, user)
    again_moves_nothing(api, connector, user, E)


def test_h_an_edit_still_being_corrected_is_not_replaced_by_hand(api):
    connector, user = a_place(api)
    mine = punches(api, connector, 3, sent=A)
    punches(api, connector, 2, saved=E)
    before = everything(api)
    job_id = corrected(api, user)
    older = next(row for row in past(api, connector, user) if row["cnic_masked"] == format_cnic(E))
    refused(begin(api, connector, user, older), 409, "CNIC_CHANGE_RUNNING")
    assert job_count(api.db) == 1 and card(api, job_id)["status"] == "QUEUED"
    run(api, job_id)
    only_moved(api, before, mine)
