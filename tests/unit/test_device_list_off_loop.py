"""The device list is written out in the route's worker thread, not on the event loop."""
import asyncio

import pytest

from test_add_backend import connector_fixture, db as db  # noqa: F401
from test_device_health import admin_client
from zk_add import web


@pytest.mark.parametrize("query", ["", "?view=list", "?include_removed=true"])
def test_the_device_list_is_prepared_beside_the_event_loop(db, monkeypatch, query):  # noqa: F811
    connector_fixture(db)
    db.commit()
    real = web.jsonable_encoder
    loops = []

    def watched(*args, **kwargs):
        try:
            loops.append(asyncio.get_running_loop())
        except RuntimeError:
            loops.append(None)
        return real(*args, **kwargs)

    monkeypatch.setattr(web, "jsonable_encoder", watched)
    client, _headers = admin_client(db)
    response = client.get(f"/api/v1/devices{query}")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/json"
    assert len(response.json()["rows"]) == 1
    assert loops == [None]  # no running event loop: it ran in the thread pool
