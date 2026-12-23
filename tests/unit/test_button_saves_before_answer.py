"""A button saves in its own worker thread, before the answer, never after it on the event loop."""
import ast
import inspect
import pathlib

import pytest

from sqlalchemy import event as sa_event

from test_add_backend import connector_fixture, db as db  # noqa: F401
from test_device_health import admin_client, open_alert
from zk_add import web

# They only look something up; a POST keeps the typed name or CNIC out of the address.
READERS = {"search_people", "attendance_suggest", "validate_device_user_selection_v2"}
TREE = ast.parse(pathlib.Path(inspect.getfile(web)).read_text(encoding="utf-8"))


def _button_routes():
    """Every plain (threaded) route that changes something for a signed-in person."""
    for node in TREE.body:
        if not isinstance(node, ast.FunctionDef) or node.name in READERS:
            continue
        methods = {
            item.func.attr for item in node.decorator_list
            if isinstance(item, ast.Call) and isinstance(item.func, ast.Attribute)
            and getattr(item.func.value, "id", "") == "app"
        }
        if methods & {"post", "patch", "put", "delete"} and "require_admin_mutation" in ast.dump(node.args):
            yield node


def _calls(node, name):
    return [item for item in ast.walk(node) if isinstance(item, ast.Call)
            and isinstance(item.func, ast.Attribute) and item.func.attr == name]


@pytest.mark.parametrize("route", list(_button_routes()), ids=lambda node: node.name)
def test_every_button_route_saves_before_it_answers(route):
    retired = len(route.body) == 1 and isinstance(route.body[0], ast.Raise)
    commits = _calls(route, "commit")
    assert retired or commits, f"{route.name} leaves its save to get_db, which runs after the answer"
    if commits:
        last_flush = max((item.lineno for item in _calls(route, "flush")), default=0)
        assert max(item.lineno for item in commits) > last_flush


def test_both_forms_of_the_recovery_buttons_save():
    route = next(node for node in _button_routes() if node.name == "control_attendance_recovery_job")
    assert len(_calls(route, "commit")) == 2


def test_a_second_press_on_acknowledge_lets_go_of_the_locked_rows(db):  # noqa: F811
    row = open_alert(db, connector_fixture(db))
    client, headers = admin_client(db)
    saves = []
    sa_event.listen(db, "after_commit", lambda _session: saves.append(1))
    for press in (1, 2):
        answer = client.post(f"/api/v1/alerts/{row.id}/acknowledge", json={}, headers=headers)
        assert answer.status_code == 200 and answer.json()["acknowledged_at"]
        assert len(saves) == press  # before the answer, also when nothing had to change
