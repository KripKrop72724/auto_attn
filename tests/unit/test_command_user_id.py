"""The Users page names the person of an order by the user ID, and nothing more."""

import json

from test_add_backend import CNIC, connector_fixture, db as db, make_writable  # noqa: F401
from zk_add.service import create_command, create_device_user_command
from zk_add.web import command_response


def test_order_for_a_person_carries_the_user_id_but_no_name_or_cnic(db):  # noqa: F811
    connector = connector_fixture(db)
    make_writable(connector)
    _user, order = create_device_user_command(
        db, connector=connector, display_name="Example Person", cnic=CNIC, shift_worker=False,
        user_id_override="7041", idempotency_key="order-user-id", actor="StateHealthAdmin",
    )
    answer = command_response(order)
    assert answer["user_id"] == "7041"
    text = json.dumps(answer, default=str)
    assert CNIC not in text and "Example Person" not in text


def test_order_without_a_person_has_no_user_id(db):  # noqa: F811
    connector = connector_fixture(db)
    order = create_command(
        db, connector=connector, command_type="REFRESH_USERS", payload={}, expected_state={},
        desired_state={}, idempotency_key="order-refresh", actor="StateHealthAdmin", expires_in_seconds=120,
    )
    assert command_response(order)["user_id"] is None
