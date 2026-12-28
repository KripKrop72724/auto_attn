"""A user ID given to the next person by changing only the name (rule 5 of docs/cnic-change-leftovers.md).

The user lists go through the real snapshot function. ADD's record of a CNIC
keeps the name it began with, so nothing in it shows the next person; "same
person" on the later CNIC correction is then true, but not of the punches
before. ADD cannot tell this from one person all along, so it never sends
today's CNIC by itself.
"""

import hashlib
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from sqlalchemy import select

from test_attendance_force_release import store as store  # noqa: F401 - fixture
from test_attendance_release_safety import approved, clone_event
from test_attendance_repair import repair_store as repair_store  # noqa: F401 - fixture
from test_cnic_change import A, B, make_connector, user_of
from test_unknown_identity_auto_release import backend as backend  # noqa: F401 - fixture
from zk_add import attendance_direct_ords as direct
from zk_add import attendance_unknown_auto_release as auto
from zk_add import cnic_change as cc
from zk_add.models import AttendanceEvent, AttendanceForceReleaseDecision as Decision, CnicChangeJob as Job
from zk_add.schemas import UserSnapshotRequest, UserSnapshotRow
from zk_add.service import replace_user_snapshot

START = datetime(2026, 11, 2, 4, tzinfo=timezone.utc)
SERIAL = "PGB0000000099"
FIRST, NEXT = "Bilal Aslam", "Hamid Khan"
# What the ZKT firmware makes it of: record size, UID, user ID and card. Not the name.
FINGERPRINT = hashlib.sha256(b"72|7|1034|0").hexdigest()


def board(db, mac, zone):
    connector = make_connector(db, mac=mac, zone=zone, serial=SERIAL)
    connector.zkt_device.confirmed_serial = SERIAL
    return connector


def lists(db, connector, name, cnic, first_hour, last_hour, *, fingerprint=FINGERPRINT):
    """The machine's user list as the board sends it, every six hours."""
    for hour in range(first_hour, last_hour, 6):
        replace_user_snapshot(db, connector=connector, snapshot=UserSnapshotRequest(
            snapshot_id=f"snap-{uuid4().hex}", complete=True, stable=True, observed_at=START + timedelta(hours=hour),
            users=[UserSnapshotRow(
                uid="7", user_id="1034", name=f"{name}-{cnic}", terminal_identity_fingerprint=fingerprint,
            )],
        ))
        db.flush()


def held_punch(db, connector, saved, hour=20):
    at = START + timedelta(hours=hour)
    return clone_event(
        db, db.scalar(select(AttendanceEvent)), connector_id=connector.id, zkt_device_id=connector.zkt_device.id,
        device_serial=SERIAL, uid="7", user_id="1034", device_user_id=user_of(db, connector).id,
        device_event_time=at, captured_at=at, received_at=at, display_name=saved, cnic_encrypted=None,
        cnic_lookup_hash=None, cnic_last4=None, captured_cnic_lookup_hash=None, ords_status="BLOCKED_IDENTITY",
        identity_resolution_status="UNRESOLVED", identity_snapshot_id=None,
    )


def same_person(db, connector):
    job = db.scalar(select(Job).where(Job.connector_id == connector.id))
    cc.decide(db, job, "UPDATE", None, "operator")
    job.status, job.total_items = "COMPLETED", 5


def shown_name(sessions, event_id):
    with sessions() as db:
        row = direct.preview(db, [event_id])["rows"][0]
        assert row["punch_time_cnic_corrected"] is True
        return row["punch_display_name"]


def sent_by_itself(sessions, event_id):
    auto.tick()
    with sessions() as db:
        direct.advance_once(db)
        db.commit()
    with sessions() as db:
        return approved(db, event_id)["cnic"] if db.scalar(select(Decision)) is not None else None


@pytest.mark.parametrize("fingerprint", [FINGERPRINT, None])
@pytest.mark.parametrize("saved", [FIRST, None])
@pytest.mark.parametrize("then", [NEXT, FIRST])
@pytest.mark.parametrize("given_back", [False, True])
def test_the_former_holders_punch_is_not_sent_with_the_next_persons_cnic(
    backend, saved, fingerprint, then, given_back,
):
    with backend() as db:
        connector = board(db, "e0:72:a1:00:00:77", "LF-ZONE-SAMPLE-07")
        lists(db, connector, FIRST, A, 0, 48, fingerprint=fingerprint)
        event_id = held_punch(db, connector, saved).id
        lists(db, connector, then, A, 48, 96, fingerprint=fingerprint)
        lists(db, connector, then, B, 98, 120, fingerprint=fingerprint)
        same_person(db, connector)
        if given_back:  # by the name only, once more
            lists(db, connector, FIRST, B, 122, 140, fingerprint=fingerprint)
        db.commit()
    assert shown_name(backend, event_id) == saved
    assert sent_by_itself(backend, event_id) is None


@pytest.mark.parametrize("saved", [FIRST, None])
def test_the_other_board_saw_the_next_person(backend, saved):
    """The answer was given on the backup board, and the first one is back since."""
    with backend() as db:
        first = board(db, "e0:72:a1:00:00:77", "LF-ZONE-SAMPLE-07")
        lists(db, first, FIRST, A, 0, 48)
        event_id = held_punch(db, first, saved).id
        first.zkt_device.serial = None
        db.flush()
        backup = board(db, "e0:72:a1:00:00:78", "LF-ZONE-SAMPLE-07-DUP")
        lists(db, backup, NEXT, A, 60, 96)
        lists(db, backup, NEXT, B, 98, 120)
        same_person(db, backup)
        backup.zkt_device.serial = None
        db.flush()
        first.zkt_device.serial = SERIAL
        lists(db, first, NEXT, B, 130, 150)
        db.commit()
    assert sent_by_itself(backend, event_id) is None
