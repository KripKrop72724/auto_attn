"""The job list reuses the figures of records to review for at most one minute."""
import pytest

from test_add_backend import connector_fixture, db as db  # noqa: F401
from test_reconciliation_read_filters import _client, _job
from zk_add import reconciliation, web


@pytest.fixture
def worked_out(db, monkeypatch):  # noqa: F811
    """How often the slow figures were worked out, and a clock moved by hand."""
    class State:
        calls = 0
        now = 500.0

    real = reconciliation.source_exception_assurance

    def counted(session, job):
        State.calls += 1
        return real(session, job)

    monkeypatch.setattr(reconciliation, "source_exception_assurance", counted)
    monkeypatch.setattr(reconciliation.time, "monotonic", lambda: State.now)
    reconciliation._list_assurance.clear()
    yield State
    reconciliation._list_assurance.clear()


@pytest.fixture
def job(db):  # noqa: F811
    row = _job(db, connector_fixture(db), status="NEEDS_ATTENTION", serial="S", key="figures")
    db.commit()
    return row


def test_a_second_list_within_a_minute_does_not_work_them_out_again(db, worked_out, job):  # noqa: F811
    def listed():
        return reconciliation.serialize_job(db, job, reuse_assurance=True)["source_exception_assurance"]

    first = listed()
    worked_out.now += 59
    assert listed() == first and worked_out.calls == 1
    worked_out.now += 2
    assert listed() == first and worked_out.calls == 2  # a minute is over
    job.quarantined_count = 1
    listed()
    assert worked_out.calls == 3  # the count changed
    job.status = "PAUSED"
    listed()
    assert worked_out.calls == 4  # the state changed

    class Record:  # one reviewed record; no open job covers it
        zkt_device_id, generation, source_epoch_id, ordinal = -1, 1, None, 0

    reconciliation.refresh_reconciliations_for_source_exception(db, Record())
    listed()
    assert worked_out.calls == 5  # a review was saved


def test_every_other_reader_works_them_out_live(db, worked_out, job):  # noqa: F811
    reconciliation.serialize_job(db, job, reuse_assurance=True)
    reconciliation.serialize_job(db, job)
    reconciliation.serialize_job(db, job, include_events=True)
    assert worked_out.calls == 3


def test_the_list_takes_what_the_background_pass_has_just_worked_out(db, worked_out, job):  # noqa: F811
    # One record is still open, so the job stays in the background pass.
    job.status, job.capture_certified_at, job.quarantined_count = "RUNNING", reconciliation.utc_now(), 1
    db.flush()
    for _ in range(2):  # the first pass may still change the state of the job
        job = reconciliation.refresh_reconciliation_assurance(db, job)
    assert job.status not in reconciliation.TERMINAL_JOB_STATES and worked_out.calls == 2
    reconciliation.serialize_job(db, job, reuse_assurance=True)
    assert worked_out.calls == 2


@pytest.mark.parametrize("shared", [True, False])
def test_only_the_live_list_route_reuses_them(db, worked_out, job, monkeypatch, shared):  # noqa: F811
    monkeypatch.setattr(web, "_dashboard_cache_applies", lambda _db: shared)
    client = _client(db)
    answers = [client.get("/api/v1/reconciliations").json()["rows"] for _ in range(2)]
    assert answers[0][0]["source_exception_assurance"] == answers[1][0]["source_exception_assurance"]
    assert worked_out.calls == (1 if shared else 2)
