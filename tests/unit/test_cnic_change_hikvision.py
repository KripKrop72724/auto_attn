"""CNIC change and a Hikvision terminal's own record of a corrected punch.

A Hikvision event names the person as the terminal knew them when they
punched. The same punch can be read a second time in another form (the live
stream first, the history later). After a CNIC change corrected the punch,
that second reading still names the old CNIC. It must stay what it was before
this feature: one more sighting of a known punch, not an identity conflict
that holds an acknowledged punch.
"""

from sqlalchemy import select

from test_hikvision_delivery import db as db  # noqa: F401  (a fixture)
from test_hikvision_delivery import payload, policy
from zk_add import cnic_change as cc
from zk_add.crypto import cnic_lookup, decrypt_cnic, encrypt_cnic
from zk_add.hikvision_evidence import HikvisionEvidence, preserve_observation
from zk_add.models import (
    AttendanceEvent,
    CnicChangeItem as Item,
    DeviceUser,
    OrdsOutbox,
)
from zk_add.time_utils import utc_now

A = "3520211111111"
B = "3520222222222"
C = "3520233333333"


def seen_again(session, connector, name: str, serial: int = 123) -> str:
    """The terminal's record of the punch, read again in another form."""
    message = payload(serial=serial, name=name)
    preserve_observation(session, connector, message)
    session.flush()
    return session.scalar(
        select(HikvisionEvidence.disposition).where(
            HikvisionEvidence.observation_sha256 == message.observation_sha256
        )
    )


def acknowledged_punch(session, connector, serial: int = 123) -> AttendanceEvent:
    preserve_observation(session, connector, payload(serial=serial, name=f"Hamid-{A}"))
    event = session.scalar(select(AttendanceEvent).where(AttendanceEvent.sequence == serial))
    outbox = session.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id))
    event.ords_status = outbox.status = "ACKED"
    event.oracle_confirmed_at = outbox.acknowledged_at = utc_now()
    session.flush()
    return event


def state_of(session, event) -> tuple[str, str, str, str]:
    outbox = session.scalar(select(OrdsOutbox).where(OrdsOutbox.attendance_event_id == event.id))
    return (
        event.ords_status, outbox.status, event.identity_resolution_status,
        decrypt_cnic(event.cnic_encrypted),
    )


def correct(session, connector, old: str, new: str) -> None:
    """A CNIC change of terminal user 00111 that Oracle answered UPDATED for every punch."""
    user = session.scalar(select(DeviceUser).where(DeviceUser.user_id == "00111"))
    if user is None:
        user = DeviceUser(
            zkt_device_id=connector.zkt_device.id, uid="00111", user_id="00111",
            display_name="Hamid", lifecycle_state="ACTIVE", present=True,
        )
        session.add(user)
    user.cnic_encrypted, user.cnic_lookup_hash, user.cnic_last4 = (
        encrypt_cnic(new), cnic_lookup(new), new[-4:])
    session.flush()
    job = cc.record_change(
        session, user=user, old_cnic_encrypted=encrypt_cnic(old),
        old_cnic_lookup_hash=cnic_lookup(old), old_cnic_last4=old[-4:],
        source="OPERATOR_EDIT", actor="StateHealthAdmin", decision="UPDATE",
    )
    cc.freeze(session, job)
    for item in session.scalars(select(Item).where(Item.job_id == job.id)).all():
        cc._apply_item(session, job, item, "UPDATED", None, utc_now())
    job.status = "COMPLETED"
    session.flush()


def test_a_corrected_punch_read_again_with_its_old_cnic_is_not_held(db):  # noqa: F811
    session, connector = db
    policy(session, connector)
    event = acknowledged_punch(session, connector)
    untouched = acknowledged_punch(session, connector, serial=124)
    delivered = ("ACKED", "ACKED", "RESOLVED_HIKVISION_NAME")
    # As it always was: the same punch in another form is one more sighting.
    assert seen_again(session, connector, f"Hamid K-{A}") == "DUPLICATE_OBSERVATION"
    assert state_of(session, event) == (*delivered, A)

    correct(session, connector, A, B)
    assert state_of(session, event) == (*delivered, B)
    # The terminal still names the CNIC the person had when punching.
    assert seen_again(session, connector, f"Hamid Khan-{A}") == "DUPLICATE_OBSERVATION"
    assert state_of(session, event) == (*delivered, B)
    assert event.captured_cnic_lookup_hash == cnic_lookup(A)  # Never rewritten.

    # Corrected a second time: both older CNICs are explained.
    correct(session, connector, B, C)
    assert seen_again(session, connector, f"H Khan-{A}") == "DUPLICATE_OBSERVATION"
    assert state_of(session, event) == (*delivered, C)
    assert state_of(session, untouched) == (*delivered, C)
    session.commit()


def test_a_cnic_no_change_explains_is_still_a_conflict(db):  # noqa: F811
    session, connector = db
    policy(session, connector)
    event = acknowledged_punch(session, connector)
    correct(session, connector, A, B)
    # A reading that names a third CNIC has nothing to do with the change.
    assert seen_again(session, connector, f"Hamid-{C}") == "IDENTITY_FACT_CONFLICT"
    assert event.ords_status == "QUARANTINED_IDENTITY_CONFLICT"
    assert decrypt_cnic(event.cnic_encrypted) == B


def test_a_punch_no_change_touched_is_judged_as_before(db):  # noqa: F811
    session, connector = db
    policy(session, connector)
    event = acknowledged_punch(session, connector)
    assert cc.explains_older_cnic(session, event, cnic_lookup(B)) is False
    # Another tool gave the punch another CNIC: the terminal's old reading conflicts, as today.
    event.cnic_encrypted, event.cnic_lookup_hash = encrypt_cnic(B), cnic_lookup(B)
    session.flush()
    assert seen_again(session, connector, f"Hamid K-{A}") == "IDENTITY_FACT_CONFLICT"
    assert event.ords_status == "QUARANTINED_IDENTITY_CONFLICT"
    assert event.identity_resolution_status == "BLOCKED_SOURCE_CONFLICT"
