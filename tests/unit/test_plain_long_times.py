"""Long times in server sentences: hours and days, never hundreds of minutes or seconds."""
from __future__ import annotations

from datetime import timedelta
from types import SimpleNamespace

import pytest

from test_add_backend import connector_fixture, db as db  # noqa: F401
from test_device_health import alert_row, apply, journal_sample, live
from zk_add.device_health import _minutes, derived_reasons, terminal_link
from zk_add.problem_words import plain
from zk_add.time_utils import utc_now


@pytest.mark.parametrize(("seconds", "text"), [
    (60, "1 minute"), (1280, "21 minutes"), (3600, "1 hour"), (18000, "5 hours"), (41880, "11 h 38 min"),
    (172800, "2 days"), (270000, "3 days"),
])
def test_long_times_are_written_in_hours_and_days(seconds, text):
    assert _minutes(seconds) == text


def test_the_clock_title_says_how_wrong_and_in_which_direction():
    def title(seconds):
        return plain("ZKT_CLOCK_DRIFT", {"drift_seconds": seconds})["plain_title"]

    assert title(-18000) == "Machine clock is 5 hours slow"
    assert title(5400) == "Machine clock is 1 h 30 min fast"
    assert title(-180) == "Machine clock is 3 minutes slow"
    assert title(400000) == "Machine clock is 4 days fast"
    assert plain("HIK_CLOCK_DRIFT", {})["plain_title"] == "Machine clock is wrong"


@pytest.mark.parametrize("code", ["HEARTBEAT_STALE", "TERMINAL_DISCONNECTED", "TERMINAL_STABILIZING_STALLED"])
def test_plain_sentences_use_the_same_long_times(code):
    assert "11 h 38 min" in plain(code, minutes=698)["plain_detail"]


def _connector(now, *, state="ONLINE", changed=None, seen=None):
    zkt = SimpleNamespace(connection_state=state, last_transition_at=changed or now, offline_since=None,
                          last_seen_at=seen or now, capability_profile=None)
    return SimpleNamespace(zkt_device=zkt, connected=True, last_seen_at=now, last_disconnect_at=None,
                           firmware_family="zkt", firmware_diagnostics=None, firmware_diagnostics_at=None)


def test_engineer_sentences_use_them_too_and_do_not_double_a_word():
    now = utc_now()
    link = terminal_link(_connector(now, state="SESSION_REFRESH", changed=now - timedelta(minutes=698)), now)
    assert link["reason"] == "MAINTENANCE_OVERRAN"
    assert link["message"] == "A planned refresh or restart of the terminal session has lasted 11 h 38 min."
    connector = _connector(now, seen=now - timedelta(seconds=1280))
    stale = derived_reasons(connector, now=now, link=terminal_link(connector, now))
    assert [reason.message for reason in stale] == [
        "The ESP is connected, but ADD has not accepted a heartbeat for 21 minutes."]


def test_the_time_since_the_start_of_the_esp_is_not_written_in_seconds(db):  # noqa: F811
    connector = live(db, connector_fixture(db), firmware="2.7.1")
    apply(db, connector, journal_sample("UNKNOWN", uptime=4520), uptime=4520)
    assert alert_row(db, connector, "DELIVERY_AUTHORITY_UNKNOWN").message == (
        "Journal delivery authority is still UNKNOWN 1 h 15 min after boot; worker faults cannot clear until it is ADD.")


def test_an_alert_for_hr_does_not_claim_that_the_punch_is_set_aside():
    # Such a punch can already be in Oracle.
    for code in ("TERMINAL_NEWEST_RECORD_CHANGED", "TERMINAL_NEWEST_RECORD_CORRECTED"):
        assert "set aside" not in plain(code)["plain_detail"]
