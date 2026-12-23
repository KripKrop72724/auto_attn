"""No two devices in use stand under one name, and /status and the device rows agree."""
from __future__ import annotations

import random
from types import SimpleNamespace

import pytest

from zk_add import device_names
from zk_add.device_names import naming_for, remember_fleet
from zk_add.public_status import ONLINE, build_snapshot
from zk_add.time_utils import utc_now


def _board(number, code, device_id="1", **fields):
    return SimpleNamespace(**{
        "id": number, "display_name": code, "zone_name": code, "zone_id": code, "device_id": device_id,
        "active": True, "is_spare": False, "removed_at": None, "redundancy_role": None,
        "primary_connector_id": None, **fields})


def _names(boards):
    """The name of each board on its device row, checked against /status."""
    remember_fleet(boards)
    now = utc_now()
    snapshot = build_snapshot([(board, ONLINE, now, None) for board in boards], now)
    rows = [naming_for(board)["friendly_name"] for board in boards]
    mains = [name for board, name in zip(boards, rows) if device_names.backup_number(board) is None]
    assert sorted(device["name"] for device in snapshot["devices"]) == sorted(mains)
    return rows


def test_one_code_on_two_boards_is_numbered_by_the_device_number_typed_at_set_up():
    first, second = _board(9, "LF-ZONE-FSDEAST-01", "1"), _board(4, "LF-ZONE-FSDEAST-01", "2")
    assert _names([second, first]) == ["Faisalabad East · Device 2", "Faisalabad East · Device 1"]


def test_two_codes_for_one_place_are_counted_on(monkeypatch):
    monkeypatch.setitem(device_names.LOCATIONS, "LHRWEST", "Lahore West")
    boards = [_board(1, "LF-ZONE-LHR-WEST-01", "1"), _board(2, "LF-ZONE-LHR-WEST-02", "2"),
              _board(3, "LF-ZONE-LHRWEST-001", "1"), _board(4, "LF-ZONE-LHRWEST-02", "2")]
    assert _names(boards) == [f"Lahore West · Device {number}" for number in (1, 2, 3, 4)]


def test_a_place_without_a_number_takes_what_the_numbered_one_leaves_free():
    assert _names([_board(1, "ZONE-SWAT"), _board(2, "ZONE-SWAT-01")]) == ["Swat · Device 2", "Swat · Device 1"]


def test_one_floor_twice():
    boards = [_board(1, "ZONE-SLICTOWER-3FL", "1"), _board(2, "ZONE-SLICTOWER-3FL", "2"),
              _board(3, "ZONE-SLICTOWER-13FL")]
    assert _names(boards) == ["SLIC Tower · 3rd Floor · Device 1", "SLIC Tower · 3rd Floor · Device 2",
                              "SLIC Tower · 13th Floor"]


def test_two_codes_that_spell_one_floor_are_told_apart(monkeypatch):
    monkeypatch.setitem(device_names.LOCATIONS, "TOWER3RDFLOOR", "SLIC Tower · 3rd Floor")
    names = _names([_board(1, "ZONE-SLICTOWER-3FL"), _board(2, "ZONE-TOWER3RDFLOOR-001")])
    assert names == ["SLIC Tower · 3rd Floor · Device 2", "SLIC Tower · 3rd Floor"]


def test_a_backup_follows_its_renamed_main_device():
    boards = [_board(1, "ZONE-SWAT-01", "1"), _board(2, "ZONE-SWAT-01", "2", redundancy_role="PRIMARY"),
              _board(3, "ZONE-SWAT-01-DUP", "3", redundancy_role="BACKUP", primary_connector_id=2)]
    assert _names(boards) == ["Swat · Device 1", "Swat · Device 2", "Swat · Device 2 · Backup"]


def test_life_and_health_in_one_city_keep_their_own_numbers():
    assert _names([_board(1, "LF-ZONE-SWAT-01"), _board(2, "ZONE-SWAT-01")]) == ["Swat", "Swat"]


def test_codes_and_the_public_fields_stay_as_they_are():
    now = utc_now()
    rows = [(_board(number, "LF-ZONE-FSDEAST-01", str(number)), ONLINE, now, None) for number in (1, 2)]
    devices = build_snapshot(rows, now)["devices"]
    assert [device["code"] for device in devices] == ["LF-ZONE-FSDEAST-01"] * 2
    assert [device["unit"] for device in devices] == ["Device 1", "Device 2"]
    assert set(devices[0]) == {"name", "location", "unit", "zone", "code", "status", "since",
                               "reason_code", "reason", "reason_detail"}


@pytest.mark.parametrize("seed", range(20))
def test_no_two_main_devices_of_any_fleet_are_named_alike(seed):
    pick = random.Random(seed)
    codes = [f"{zone}{place}{unit}" for zone in ("LF-ZONE-", "ZONE-") for place in ("SWAT", "LHRCENTRAL", "SLICTOWER")
             for unit in ("", "-01", "-001", "-02", "-3FL")]
    for _round in range(25):
        boards = [_board(number, pick.choice(codes), str(pick.randint(1, 4))) for number in range(1, pick.randint(2, 14))]
        named = [(device_names.division(board.display_name), name) for board, name in zip(boards, _names(boards))]
        assert len(set(named)) == len(named), named
