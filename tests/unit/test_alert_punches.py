"""The two alerts that ask HR to check punches say which punches they mean."""

from datetime import timedelta
from uuid import uuid4

from test_add_backend import connector_fixture, db as db
from test_device_health import admin_client, open_alert
from zk_add.models import AttendanceEvent, AttendanceSourceCorrection
from zk_add.time_utils import utc_now


def punch(db, connector, name, user_id, minutes, *, in_oracle=False):
    now = utc_now()
    row = AttendanceEvent(
        event_uid=str(uuid4()), connector_id=connector.id, zkt_device_id=connector.zkt_device.id, user_id=user_id,
        display_name=name, device_event_time=now - timedelta(minutes=minutes), captured_at=now,
        source="live", oracle_confirmed_at=now if in_oracle else None,
    )
    db.add(row)
    db.commit()
    return row


def correction(db, connector, event):
    row = AttendanceSourceCorrection(
        source_kind="ZKT_MANIFEST", source_ref=f"ZKT_MANIFEST:{event.id}", connector_id=connector.id,
        original_digest="a" * 64, corrected_device_time=event.device_event_time,
        derived_attendance_event_id=event.id, actor="operator", reason="Wrong clock on the machine",
        idempotency_key=str(uuid4()),
    )
    db.add(row)
    db.commit()
    return row


def alerts(client, connector):
    listed = {row["code"]: row for row in client.get("/api/v1/alerts").json()["rows"]}
    device = {row["code"]: row for row in client.get(f"/api/v1/devices/{connector.connector_id}/alerts").json()["rows"]}
    return listed, device


def test_both_hr_alerts_name_the_person_the_user_id_the_time_and_oracle(db):
    connector = connector_fixture(db)
    changed = punch(db, connector, "Test Person One", "711", 30)
    sent = punch(db, connector, "Test Person Two", "712", 20, in_oracle=True)
    fixed = correction(db, connector, sent)
    open_alert(db, connector, "TERMINAL_NEWEST_RECORD_CHANGED", severity="CRITICAL",
               details={"attendance_event_ids": [changed.id], "manifest_ids": [4]})
    open_alert(db, connector, "TERMINAL_NEWEST_RECORD_CORRECTED", severity="CRITICAL",
               details={"correction_ids": [fixed.correction_id]})
    open_alert(db, connector, "ESP_OFFLINE", details={"attendance_event_ids": [changed.id]})
    client, _headers = admin_client(db)
    for rows in alerts(client, connector):
        first = rows["TERMINAL_NEWEST_RECORD_CHANGED"]["punches"]
        assert first["total"] == 1
        assert [(row["event_id"], row["display_name"], row["user_id"], row["in_oracle"]) for row in first["rows"]] == [
            (changed.id, "Test Person One", "711", False)]
        assert first["rows"][0]["device_event_time"]
        second = rows["TERMINAL_NEWEST_RECORD_CORRECTED"]["punches"]
        assert [(row["display_name"], row["in_oracle"]) for row in second["rows"]] == [("Test Person Two", True)]
        assert "punches" not in rows["ESP_OFFLINE"]


def test_punches_come_oldest_first_and_odd_entries_do_not_break_the_list(db):
    connector = connector_fixture(db)
    events = [punch(db, connector, f"Test Person {index}", str(700 + index), index) for index in range(1, 14)]
    ids = sorted((event.id for event in events), key=str)
    open_alert(db, connector, "TERMINAL_NEWEST_RECORD_CHANGED", severity="CRITICAL",
               details={"attendance_event_ids": [None, "x", *ids, ids[0]], "correction_ids": [None, 5, {"id": 1}, "gone"]})
    open_alert(db, connector, "TERMINAL_NEWEST_RECORD_CORRECTED", severity="CRITICAL", details={})
    client, _headers = admin_client(db)
    listed, _device = alerts(client, connector)
    body = listed["TERMINAL_NEWEST_RECORD_CHANGED"]["punches"]
    assert body["total"] == 13
    assert [row["user_id"] for row in body["rows"]] == [str(700 + index) for index in range(13, 0, -1)]
    assert "punches" not in listed["TERMINAL_NEWEST_RECORD_CORRECTED"]


def test_no_punch_is_read_when_no_such_alert_is_on_the_page(db, monkeypatch):
    from zk_add import alert_list

    connector = connector_fixture(db)
    row = open_alert(db, connector, "ESP_OFFLINE", details={"attendance_event_ids": [1]})

    class NoReads:
        def execute(self, *_args):
            raise AssertionError("no read is needed")

    assert alert_list.punches_for_page(NoReads(), [row]) == {}


def test_the_held_punch_sentence_mentions_the_hr_check():
    from zk_add.attendance_hold_reasons import sentence

    assert "unless an alert asks HR to check it" in sentence("TERMINAL_NEWEST_RECORD_UNCONFIRMED")
