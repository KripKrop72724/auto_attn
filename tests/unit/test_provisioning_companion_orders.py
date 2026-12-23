from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from zk_add.provisioning_api import CompanionHub
from zk_add.time_utils import utc_now


class JsonSocket:
    """Turns every order into JSON text, as a real connection does."""

    def __init__(self) -> None:
        self.received: list[dict[str, Any]] = []

    async def send_json(self, data: Any) -> None:
        self.received.append(json.loads(json.dumps(data)))


class ClosedSocket:
    async def send_json(self, data: Any) -> None:
        raise RuntimeError("connection closed")


@pytest.mark.parametrize("order", ["inspect", "resume", "flash"])
def test_order_with_a_date_reaches_the_companion(order: str) -> None:
    published_at = utc_now()

    async def run() -> tuple[bool, bool, list[dict[str, Any]]]:
        hub = CompanionHub()
        socket = JsonSocket()
        await hub.connect("companion-1", socket)
        sent = await hub.send(
            "companion-1",
            {"type": order, "bundle": {"version": "2.8.3", "published_at": published_at}},
        )
        return sent, await hub.online("companion-1"), socket.received

    sent, online, received = asyncio.run(run())
    assert sent is True
    assert online is True
    assert received == [
        {
            "type": order,
            "bundle": {"version": "2.8.3", "published_at": published_at.isoformat()},
        }
    ]


def test_lost_order_is_logged_without_its_content(caplog: pytest.LogCaptureFixture) -> None:
    async def run() -> tuple[bool, bool]:
        hub = CompanionHub()
        await hub.connect("companion-1", ClosedSocket())
        sent = await hub.send("companion-1", {"type": "flash", "wifi_password": "made-up-secret"})
        return sent, await hub.online("companion-1")

    assert asyncio.run(run()) == (False, False)
    assert "Companion order flash could not be delivered" in caplog.text
    assert "made-up-secret" not in caplog.text
