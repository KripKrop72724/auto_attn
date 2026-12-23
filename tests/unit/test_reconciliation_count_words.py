"""Messages on the job cards use the right word for one and for many."""
from types import SimpleNamespace

import pytest

import zk_add.reconciliation as reconciliation
from test_hikvision_recent_tail import ANCHOR, db, drive, record, tail_job  # noqa: F401
from sqlalchemy import select
from test_hikvision_reconciliation import apply_page, assignment, device_reply, records, setup_job
from test_reconciliation import _certify_baseline_with_exceptions, _certify_one_record_baseline, reconciliation_db  # noqa: F401
from zk_add.hikvision_reconciliation import refresh_assurance, tail_operator_status
from zk_add.models import AttendanceEvent, ReconciliationJob


@pytest.mark.parametrize("state, field, one, many", [
    ("INTERPRETATION_REQUIRED", "raw_interpretation_open",
     "1 source record has committed raw custody but still requires qualified interpretation.",
     "2 source records have committed raw custody but still require qualified interpretation."),
    ("IDENTITY_EVIDENCE_REQUIRED", "identity_unresolved_open",
     "1 preserved source record lacks an independently supported user reference.",
     "2 preserved source records lack an independently supported user reference."),
    (reconciliation.newest_slot.PUNCH_PENDING_STATE, "newest_punch_unreceived",
     "1 terminal newest-record slot in this job's range holds a punch ADD has not received. "
     "A review cannot exclude it. Assurance resumes",
     "2 terminal newest-record slots in this job's range hold a punch ADD has not received. "
     "A review cannot exclude them. Assurance resumes"),
    ("REVIEW_REQUIRED", "open",
     "1 of 2 preserved invalid or malformed source records still requires administrator review.",
     "2 of 2 preserved invalid or malformed source records still require administrator review."),
])
def test_source_messages_count_one_as_one(reconciliation_db, monkeypatch, state, field, one, many):  # noqa: F811
    session, connector = reconciliation_db
    job, _ = _certify_baseline_with_exceptions(session, connector, ["INVALID_TIME", "EVENT"])
    known = reconciliation.source_exception_assurance(session, job)
    for count, words in ((1, one), (2, many)):
        monkeypatch.setattr(reconciliation, "source_exception_assurance", lambda *_args, count=count, **_kwargs: {
            **known, "state": state, "total": 2, field: count})
        reconciliation.refresh_reconciliation_assurance(session, job)
        assert words in job.error_message


@pytest.mark.parametrize("held, words", [
    (1, "1 changed terminal serial remains held for source review."),
    (2, "2 changed terminal serials remain held for source review."),
])
def test_tail_counts_one_held_serial_as_one(held, words):
    _, message = tail_operator_status(SimpleNamespace(status="COMPLETED"), {"fact_conflicts": held})
    assert message.endswith(words)


def test_tail_with_one_new_record_and_one_reused_serial(db):  # noqa: F811
    session, connector = db
    job = tail_job(session, connector)
    log = [record(serial) for serial in range(ANCHOR - 100, ANCHOR)]
    log.append(record(ANCHOR, employee="00222", time="2026-10-19T07:10:00+05:00"))
    log.append(record(ANCHOR + 1, employee="00222", time="2026-10-19T07:20:00+05:00"))
    drive(session, connector, job, log)
    assert job.error_message == (
        "1 terminal serial now carries different facts than the record ADD already held; "
        "both versions are preserved and held for source review."
    )


def test_refused_retry_and_oracle_review_count_one_as_one(reconciliation_db, monkeypatch):  # noqa: F811
    session, connector = reconciliation_db
    job, _ = _certify_baseline_with_exceptions(session, connector, ["INVALID_TIME", "INVALID_TIME"])
    known = reconciliation.source_exception_assurance(session, job)
    for count, words in ((1, "Review the 1 remaining source exception;"), (2, "Review the 2 remaining source exceptions;")):
        monkeypatch.setattr(reconciliation, "source_exception_assurance", lambda *_args, count=count, **_kwargs: {
            **known, "state": "REVIEW_REQUIRED", "open": count})
        with pytest.raises(ValueError, match=words):
            reconciliation.control_reconciliation_job(
                session, job=job, action="retry", actor="operator", idempotency_key=f"count-words-retry-{count}-0001")


def test_one_event_with_a_final_oracle_answer_is_one_event(reconciliation_db, monkeypatch):  # noqa: F811
    session, connector = reconciliation_db
    # The only record is an ordinary punch, not the unwritten newest one.
    monkeypatch.setattr(reconciliation.newest_slot, "baseline_newest_ordinal", lambda job: None)
    job = session.get(ReconciliationJob, _certify_one_record_baseline(session, connector).job_id)
    session.scalar(select(AttendanceEvent)).ords_status = "QUARANTINED_ORDS_REJECTED"
    reconciliation.refresh_reconciliation_assurance(session, job)
    assert job.error_message.startswith("1 preserved attendance event reached a terminal Oracle outcome")


def test_held_hikvision_events_count_one_as_one(db):  # noqa: F811
    session, connector = db
    job = setup_job(session, connector)
    for _ in range(7):
        apply_page(session, connector, device_reply(assignment(session, job, connector), records()))
    first, second, _third = session.scalars(select(AttendanceEvent).order_by(AttendanceEvent.id))
    first.ords_status = "BLOCKED_IDENTITY"
    refresh_assurance(session, job)
    assert job.error_message == "1 preserved Hikvision source event remains held for identity or review."
    second.ords_status = "BLOCKED_IDENTITY"
    refresh_assurance(session, job)
    assert job.error_message == "2 preserved Hikvision source events remain held for identity or review."
