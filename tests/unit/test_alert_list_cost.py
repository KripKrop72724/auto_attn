"""One load of the alert list asks the database a few questions, however many devices it shows."""
from sqlalchemy import event as sa_event

from test_add_backend import connector_fixture, db as db  # noqa: F401
from test_device_health import admin_client, open_alert
from zk_add.time_utils import utc_now


def test_the_alert_list_asks_few_questions_for_many_devices(db):  # noqa: F811
    for index in range(8):
        connector = connector_fixture(
            db, hardware_id=f"aa:bb:cc:dd:ee:4{index}", expected_serial=f"ALERT-COST-{index}")
        db.commit()
        open_alert(db, connector, "NEEDS")
        open_alert(db, connector, "SEEN", acknowledged_at=utc_now())
        open_alert(db, connector, "LEGACY", state="ACKNOWLEDGED", acknowledged_at=utc_now())
        open_alert(db, connector, "DONE", state="RESOLVED", resolved_at=utc_now())
    client, _headers = admin_client(db)
    db.expire_all()
    db.expunge_all()
    questions = []

    def count(_connection, _cursor, statement, *_rest):
        if statement.lstrip().upper().startswith("SELECT"):
            questions.append(statement)

    engine = db.get_bind()
    sa_event.listen(engine, "before_cursor_execute", count)
    try:
        body = client.get("/api/v1/alerts").json()
    finally:
        sa_event.remove(engine, "before_cursor_execute", count)
    assert len(body["rows"]) == 32
    assert body["totals"] == {"all": 32, "open": 16, "acknowledged": 8, "resolved": 8}
    assert body["queue_totals"] == {"needs_action": 8, "acknowledged": 16, "resolved": 8, "all": 32}
    assert len(questions) <= 12, questions
