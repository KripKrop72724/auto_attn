"""Device names in plain words, and the Life / Health division.

One rule for every screen: the public /status page, the installer and the
signed-in dashboard rows all name a device from its code here.

* "LF" followed by a space, "_" or "-" marks a State Life Life device; every
  other code is Health ("LFZONE-..." without a separator stays Health).
* "LF-ZONE-BLD9-03" reads "Building 9 · Device 3"; "ZONE-SLICTOWER-13FL" reads
  "SLIC Tower · 13th Floor". A device number is shown only where a place has
  several numbered devices among the listed (active, non-spare) devices, so a
  place with one device reads just "Swat".
* No two devices in use read alike. Where one code is on two boards, or two
  codes name one place, the later board takes the next free number (tell_apart).
* A spare adds " · Spare", which also tells apart a spare that shares its code
  with a device in use.
* A -DUP backup ESP reads its terminal for the same place, so it is named after
  its main device plus " · Backup" ("LF-ZONE-SWAT-01-DUP" reads "Swat · Backup",
  "-DUP2" reads "Swat · Backup 2"). Backups are never counted as numbered
  devices, so adding a backup does not turn "Swat" into "Swat · Device 1".

No database access here: the listed fleet is remembered in memory by whoever
already loads it (the /status refresh and the device list), and naming_for
only reads that memory, so it is safe at the end of every heartbeat.
"""
from __future__ import annotations

import re
import threading
from collections import Counter
from dataclasses import dataclass, replace
from itertools import count
from typing import Iterable, Literal, Mapping

from zk_add.redundancy import ROLE_BACKUP, ROLE_PRIMARY, parse_dup

ZONES = (("life", "Life"), ("health", "Health"))
# How a place is written when its code does not say it. Keys are the code in
# capitals without LF, ZONE, the device number, dashes and spaces. A new place
# that reads badly on /status needs one line here and in deviceNames.ts. Only
# confirmed names stand here: a wrong guess would name the wrong office.
LOCATIONS = {
    "SLICTOWER": "SLIC Tower",
    "BWP": "Bahawalpur",
    "DGK": "Dera Ghazi Khan",
    "FSDEAST": "Faisalabad East",
    "FSDMAIN": "Faisalabad Main",
    "ISBWEST": "Islamabad West",
    "KHIEAST": "Karachi East",
    "LHRACADEMY": "Lahore Academy",
    "LHRCENTRAL": "Lahore Central",
    "MLTADM": "Multan Admin",
    "MLTHR": "Multan HR",
    "NANKANASAHIB": "Nankana Sahib",
    "REGIONSOUTH": "South Region",
    "RWP": "Rawalpindi",
    "RYK": "Rahim Yar Khan",
    "RYK4THFLR": "Rahim Yar Khan · 4th Floor",
    "RYKGRFLR": "Rahim Yar Khan · Ground Floor",
}
# The city of a place that is not itself a city. Every other place is named
# after its city ("Lahore", "Swat").
CITY_BY_PLACE = {"SLIC Tower": "Islamabad"}
KARACHI_HEAD_OFFICE = re.compile(r"(Group & Pension )?Building \d+")

Division = Literal["life", "health"]


@dataclass(frozen=True)
class DeviceName:
    zone: str
    location: str
    unit: str | None  # "Device 3" or "13th Floor"
    number: int | None  # a numbered unit is named only when its location has several
    backup: int | None = None  # 1 for a "-DUP" backup ESP, 2 for "-DUP2"; None for a main device


def _ordinal(value: int) -> str:
    suffix = "th" if 10 <= value % 100 <= 20 else {1: "st", 2: "nd", 3: "rd"}.get(value % 10, "th")
    return f"{value}{suffix}"


def _location(code: str) -> str:
    compact = re.sub(r"[\s_-]+", "", code)
    if compact in LOCATIONS:
        return LOCATIONS[compact]
    building = re.fullmatch(r"(G&?P)?BLD(\d+)", compact)
    if building:
        name = f"Building {int(building.group(2))}"
        return f"Group & Pension {name}" if building.group(1) else name
    return " ".join(word.capitalize() for word in re.split(r"[\s_-]+", code) if word)


def device_name(code: str) -> DeviceName:
    dup = parse_dup(code)
    if dup is not None:
        # The backup reads the main device's terminal: same place and unit.
        return replace(device_name(dup[0]), backup=dup[1])
    value = (code or "").strip().upper()
    life = re.match(r"LF[\s_-]+", value)
    zone = "life" if life else "health"
    rest = re.sub(r"^ZONE[\s_-]+", "", value[life.end():] if life else value)
    floor = re.fullmatch(r"(.+?)[\s_-]+(\d{1,3})\s*FL", rest)
    if floor:
        return DeviceName(zone, _location(floor.group(1)), f"{_ordinal(int(floor.group(2)))} Floor", None)
    numbered = re.fullmatch(r"(.+?)[\s_-]+(\d{1,3})", rest)
    if numbered:
        number = int(numbered.group(2))
        return DeviceName(zone, _location(numbered.group(1)), f"Device {number}", number)
    return DeviceName(zone, _location(rest) or (code or "").strip(), None, None)


def natural(text: str) -> list:
    """A sort key that puts "Device 2" before "Device 10"."""
    return [int(part) if part.isdigit() else part.lower() for part in re.split(r"(\d+)", text)]


def device_code(connector) -> str:
    """The code a device is named from: its display name, else its zone id."""
    return connector.display_name or connector.zone_id or ""


_NAME_FIELDS = ("display_name", "zone_name", "zone_id")


def _names(connector) -> set[str]:
    return {str(value).strip().upper() for field in _NAME_FIELDS
            if (value := getattr(connector, field, None)) and str(value).strip()}


def backup_number(connector, mains: frozenset[str] | None = None) -> int | None:
    """1, 2, ... when the connector is a backup ESP; None for a main or standalone device.

    The stored role wins over the name: a linked BACKUP is a backup whatever it
    is called, and a board promoted to PRIMARY is the main device even while
    it still carries its "-DUP" name. An unlinked board named "-DUP" is a
    backup only while a listed main device carries its base name (``mains``,
    by default the remembered fleet's main-device names): when its main device
    is removed, the surviving board is the place's only device, so it is
    named, numbered and ranked as the main device. Before any fleet is
    remembered the name decides, so it never takes its main device's number.
    """
    role = getattr(connector, "redundancy_role", None)
    if role == ROLE_PRIMARY:
        return None
    parsed = [dup for field in _NAME_FIELDS
              if (dup := parse_dup(getattr(connector, field, None))) is not None]
    if role == ROLE_BACKUP:
        return parsed[0][1] if parsed else 1
    if not parsed:
        return None
    if mains is None:
        fleet = _fleet
        mains = fleet[2] if fleet is not None else None
    if mains is not None and not any(base.strip().upper() in mains for base, _number in parsed):
        return None
    return parsed[0][1]


def connector_name(connector) -> DeviceName:
    """The device's name with its backup number taken from backup_number()."""
    return _connector_name(connector, None)


def _connector_name(connector, mains: frozenset[str] | None) -> DeviceName:
    name = device_name(device_code(connector))
    number = backup_number(connector, mains)
    return name if name.backup == number else replace(name, backup=number)


def division(code: str) -> Division:
    return device_name(code).zone  # type: ignore[return-value]


def set_up_order(connector) -> tuple[int, int]:
    """The device number typed at set-up (ADD refuses the same one twice in a zone), then age."""
    typed = str(getattr(connector, "device_id", None) or "")
    return int(typed) if typed.isdecimal() else 0, getattr(connector, "id", None) or 0


def tell_apart(devices: Iterable[tuple[DeviceName, tuple[int, int]]]) -> list[DeviceName]:
    """The names of the listed main devices, no two alike; ``devices`` are (name, set_up_order).

    One code can be on two boards (device numbers 1 and 2 of one zone) and two
    codes can name one place. The board that comes first keeps its number; each
    later one takes the next number nobody else has there. Codes never change.
    """
    rows = list(devices)
    names = [name for name, _order in rows]

    def place(name: DeviceName) -> tuple[str, str]:
        # A floor is its own place. Compared as it is printed, so two codes
        # that spell the same floor differently are one place.
        floor = f" · {name.unit}" if name.number is None and name.unit else ""
        return name.zone, f"{name.location}{floor}"

    sharing = Counter(map(place, names))
    claimed = {(place(name), name.number) for name in names}
    used: set[tuple[tuple[str, str], int]] = set()
    # Numbered boards first: a board without a number takes what they leave free.
    for index in sorted(range(len(rows)), key=lambda at: (names[at].number is None, rows[at][1])):
        name = names[index]
        key, number = place(name), name.number
        if number is None:
            if sharing[key] == 1:
                continue
            number = 1
        if (key, number) in used:
            number = next(n for n in count(2) if (key, n) not in used and (key, n) not in claimed)
        used.add((key, number))
        if number != name.number:
            floor = f"{name.unit} · " if name.number is None and name.unit else ""
            names[index] = replace(name, unit=f"{floor}Device {number}", number=None if floor else number)
    return names


def numbered_places(codes: Iterable[str]) -> dict[tuple[str, str], int]:
    """How many numbered devices each (division, place) has among these codes."""
    numbered: dict[tuple[str, str], int] = {}
    for code in codes:
        name = code if isinstance(code, DeviceName) else device_name(code)
        if name.number is not None and name.backup is None:
            key = (name.zone, name.location)
            numbered[key] = numbered.get(key, 0) + 1
    return numbered


def unit_shown(name: DeviceName, numbered: Mapping[tuple[str, str], int] | None, *,
               listed: bool = True) -> bool:
    """Whether the name includes the unit.

    A floor is always shown. A device number is shown where its place has
    several numbered devices; a device that is not among the counted ones
    (listed=False) counts itself. With no fleet known yet (numbered is None,
    just after a restart) the number is shown: the safe direction.
    """
    if not name.unit:
        return False
    if name.number is None or numbered is None:
        return True
    return numbered.get((name.zone, name.location), 0) + (0 if listed else 1) > 1


def friendly_name(name: DeviceName, numbered: Mapping[tuple[str, str], int] | None, *,
                  spare: bool = False, listed: bool = True) -> str:
    # A spare is never counted and never counts itself: "Building 1 · Spare".
    # A backup is named exactly like its main device, which is the one counted.
    shown = unit_shown(name, numbered, listed=listed or spare or name.backup is not None)
    text = f"{name.location} · {name.unit}" if shown else name.location
    if name.backup is not None:
        text = f"{text} · Backup" + (f" {name.backup}" if name.backup > 1 else "")
    return f"{text} · Spare" if spare else text


def city(name: DeviceName) -> str:
    if name.location in CITY_BY_PLACE:
        return CITY_BY_PLACE[name.location]
    if KARACHI_HEAD_OFFICE.fullmatch(name.location):
        return "Karachi"
    return name.location


# The listed fleet (active, non-spare connectors, the /status set), kept in
# memory: (numbered places, listed connector primary keys, names of listed
# main devices, the names tell_apart() changed). None until first seen.
_fleet: tuple[dict[tuple[str, str], int], frozenset[int], frozenset[str], dict[int, DeviceName]] | None = None
_fleet_lock = threading.Lock()


def remember_fleet(connectors: Iterable) -> None:
    """Remember the listed fleet from connectors the caller already loaded.

    Inactive, removed, spare and backup connectors in the iterable are skipped,
    so a caller can pass every row it has.
    """
    global _fleet
    candidates = [row for row in connectors
                  if row.active and not row.is_spare and getattr(row, "removed_at", None) is None]
    # Main devices by role or by a name without DUP; their names decide
    # whether an unlinked "-DUP" board is still a backup (see backup_number).
    mains = frozenset().union(*(
        _names(row) for row in candidates
        if getattr(row, "redundancy_role", None) == ROLE_PRIMARY
        or (getattr(row, "redundancy_role", None) != ROLE_BACKUP
            and not any(parse_dup(getattr(row, field, None)) for field in _NAME_FIELDS))
    ))
    listed = [row for row in candidates if backup_number(row, mains) is None]
    plain = [_connector_name(row, mains) for row in listed]
    names = tell_apart(zip(plain, map(set_up_order, listed)))
    value = (numbered_places(names), frozenset(row.id for row in listed), mains,
             {row.id: name for row, before, name in zip(listed, plain, names) if name != before})
    with _fleet_lock:
        _fleet = value


def forget_fleet() -> None:
    """Drop the remembered fleet (tests, and a process that has not loaded it yet)."""
    global _fleet
    with _fleet_lock:
        _fleet = None


def listed_name(connector) -> DeviceName:
    """connector_name() with the number tell_apart() gave it; a backup follows its main device."""
    name = connector_name(connector)
    changed = _fleet[3] if _fleet is not None else {}
    lead = changed.get(connector.id if name.backup is None else getattr(connector, "primary_connector_id", None))
    return name if lead is None else replace(lead, backup=name.backup)


def naming_for(connector) -> dict:
    """The plain naming fields of one device row. Never queries."""
    fleet = _fleet
    name = listed_name(connector)
    spare = bool(connector.is_spare)
    if fleet is None:
        numbered, listed = None, True
    else:
        numbered, members, _mains, _changed = fleet
        listed = connector.id in members
    return {
        "division": name.zone,
        "friendly_name": friendly_name(name, numbered, spare=spare, listed=listed),
        "place": name.location,
        "unit": name.unit,
        "city": city(name),
    }
