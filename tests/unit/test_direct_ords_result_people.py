"""Each line of a hand send's results says whose punch it was."""

from sqlalchemy import select

from test_attendance_direct_ords import request, source_ready
from test_attendance_force_release import store as store
from test_attendance_repair import repair_store as repair_store
from zk_add import attendance_direct_ords as direct
from zk_add.models import AttendanceEvent, AttendanceRecoveryItem as Item, AttendanceRecoveryJob as Job, DeviceUser


def _sent(sessions):
    event_id = source_ready(sessions)
    with sessions() as db:
        direct.create(db, actor="operator", request=request(event_id))
        db.commit()
    return event_id


def _line(db):
    return direct.items_page(db, db.scalar(select(Job)))["rows"][0]


def test_a_result_names_the_person_machine_and_time(store):
    sessions, _connector_id, _uid = store
    event_id = _sent(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        line = _line(db)
        assert line["attendance_event_id"] == event_id
        assert line["display_name"] == "Captured employee"
        assert line["user_id"] == event.user_id
        assert line["device_serial"] == event.device_serial
        assert line["device_event_time"] == event.device_event_time


def test_a_punch_without_a_saved_name_shows_todays_person_unless_an_earlier_cnic_was_sent(store):
    sessions, _connector_id, _uid = store
    event_id = _sent(sessions)
    with sessions() as db:
        event = db.get(AttendanceEvent, event_id)
        event.display_name = None
        user = db.scalar(select(DeviceUser).where(DeviceUser.user_id == event.user_id, DeviceUser.present.is_(True)))
        user.display_name = "Today's employee"
        db.flush()
        assert _line(db)["display_name"] == "Today's employee"
        item = db.scalar(select(Item))
        item.result = {**item.result, "cnic_source": direct.PUNCH_TIME_SOURCE}
        db.flush()
        assert _line(db)["display_name"] is None


def test_a_line_stays_when_its_punch_can_no_longer_be_read(store, monkeypatch):
    sessions, _connector_id, _uid = store
    event_id = _sent(sessions)
    with sessions() as db:
        job = db.scalar(select(Job))
        item = db.scalar(select(Item))
        monkeypatch.setattr(db, "scalars", _without_punches(db.scalars))
        rows = direct.items_page(db, job)["rows"]
        assert [(row["item_id"], row["attendance_event_id"]) for row in rows] == [(item.item_id, event_id)]
        assert "user_id" not in rows[0]


def _without_punches(read):
    class Nothing:
        @staticmethod
        def all():
            return []

    def scalars(statement):
        asked = statement.column_descriptions[0]["entity"]
        return Nothing() if asked is AttendanceEvent else read(statement)
    return scalars
