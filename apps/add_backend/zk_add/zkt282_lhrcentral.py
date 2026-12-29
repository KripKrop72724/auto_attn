"""The reviewed HIL scopes of zone-lite-2.8.2 outside the nationwide 17.

LHRCENTRAL (4 November 2026).
LF-ZONE-LHRCENTRAL-01, -02 and -03 cannot run a full reconcile: their ZKTeco
MB40-VL/ID terminals (platform ZAM180_TFT) return 49-byte attendance records,
which 2.8.1 and earlier refuse as SOURCE_RANGE_LAYOUT_INVALID. 2.8.2 reads
them. None of the three ESPs is one of the nationwide 17, so the 17's prefix
rule cannot reach them; the 17, their order and every signed list stay
unchanged, and 2.8.2 keeps that rule for any other list.

2.8.2 may instead be published HIL_ONLY to an exact ordered prefix of these
three ESPs. Each is pinned by its ESP hardware ID and its owner-confirmed
terminal serial. Its connector ID is the one ADD shows for that ESP when the
release is dispatched: onboarding keys a connector by hardware ID and never
rebinds it. ADD's exact target match still needs that connector, active, not
a spare, with its terminal binding CONFIRMED to the same serial.

KASUR-01 and PATTOKI-01 (29 December 2026).
Their MB40-VL/ID terminals return the same 49-byte records. Only the exact
published 2.8.2 bytes may also expose them, as targets four and five after the
three LHRCENTRAL ESPs, and only as that whole five-target list. A new build or
publication never carries it: the published quarantine marker is extended
(deploy/add/firmware-2-8-2-kasur-pattoki-hil-scope.ps1). The powered-off backup
ESP of the Pattoki terminal (LF-ZONE-PATTOKI-01-DUP) is not a target: it has
the same terminal serial, and a scope never repeats a serial.
See docs/zone-lite-2.8.2-release.md.
"""
from __future__ import annotations

import re
from typing import Any, NamedTuple

from zk_add.hil_scope import HilTarget, target_matches

RELEASE_ID = "zone-lite-2.8.2"
VERSION = "2.8.2"


class Pin(NamedTuple):
    name: str
    mac: str
    terminal_serial: str


# In zone order.
PINS = (
    Pin("LHRCENTRAL-01", "ac:27:6e:a3:44:68", "COVP232060159"),
    Pin("LHRCENTRAL-02", "14:c1:9f:46:97:d0", "COVP232060174"),
    Pin("LHRCENTRAL-03", "a4:cb:8f:d4:55:28", "COVP232060177"),
)
# ADD's connector IDs are lowercase UUIDs.
CONNECTOR_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
# (release ID, version, source SHA, signed artifact SHA, application SHA).
PUBLISHED_IDENTITY = (
    RELEASE_ID, VERSION, "6bd7ab71befd0ce7582b479b51a2ce26e64f75b7",
    "cefd609f97bb5bd9fc3f58646dad3879a444e86dc8279d8927021624ee26651f",
    "c5e0ea1011ee4afe4e7b59726a11f4f5f2468c63551bb3c18769223238566f41",
)
# LHRCENTRAL-01, -02 and -03 as published, then KASUR-01 and PATTOKI-01; the
# same list as deploy/add/hil-targets-2.8.2-kasur-pattoki.json.
EXTENDED_TARGETS = tuple(
    HilTarget(connector_id=connector_id, mac=mac, terminal_serial=serial)
    for connector_id, mac, serial in (
        ("f95b7aba-b7e6-4d88-ba86-a13f629e61ca", "ac:27:6e:a3:44:68", "COVP232060159"),
        ("ab6a9ef6-537d-4658-9e3f-8b61ff9bba42", "14:c1:9f:46:97:d0", "COVP232060174"),
        ("932e1a4f-0151-45eb-bbd0-202df6dddc51", "a4:cb:8f:d4:55:28", "COVP232060177"),
        ("d3508961-85fb-45cd-b7d8-fcd8e53f9d47", "84:c7:bb:7a:11:3c", "COVP232060181"),
        ("c179819a-f264-4dec-94f5-8cfb7dc07d46", "cc:68:c7:83:c0:88", "COVP232060183"),
    )
)


def extended_targets() -> list[dict]:
    return [target.model_dump() for target in EXTENDED_TARGETS]


def exposure(identity: tuple, raw: Any) -> list[HilTarget] | None:
    """The exposed LHRCENTRAL targets, only for zone-lite-2.8.2.

    None when the list is not this scope (it does not start with LHRCENTRAL-01);
    the nationwide prefix rule then decides. A list that starts with it must be
    an exact ordered prefix of the three pins, or the exact five targets of the
    published bytes, or it is refused.
    """
    if raw == extended_targets():
        # Refused here for any other identity: the general parser would take
        # five targets for a release ID or version it does not know.
        if tuple(identity) != PUBLISHED_IDENTITY:
            raise ValueError("The five-target 2.8.2 HIL scope requires the exact published release identity.")
        return list(EXTENDED_TARGETS)
    if (tuple(identity[:2]) != (RELEASE_ID, VERSION) or not isinstance(raw, list) or not raw
            or not isinstance(raw[0], dict) or raw[0].get("mac") != PINS[0].mac):
        return None
    if len(raw) > len(PINS):
        raise ValueError("The 2.8.2 LHRCENTRAL scope has at most three targets, or its exact reviewed five.")
    targets = [HilTarget.model_validate(row) for row in raw]
    if (raw != [target.model_dump() for target in targets]
            or len({target.connector_id for target in targets}) != len(targets)
            or any((target.mac, target.terminal_serial) != (pin.mac, pin.terminal_serial)
                   or not CONNECTOR_ID.fullmatch(target.connector_id)
                   for target, pin in zip(targets, PINS))):
        raise ValueError("The 2.8.2 HIL scope must be an exact ordered prefix of the LHRCENTRAL ESPs.")
    return targets


def admits(connector: Any, release: Any) -> bool:
    """An exact target of this scope of the HIL_ONLY zone-lite-2.8.2.

    The fleet offer guard keeps every other HIL_ONLY image to the nationwide 17.
    """
    from zk_add.ota import _application_sha256

    if (release is None or release.state != "HIL_ONLY"
            or (release.release_id, release.version) != (RELEASE_ID, VERSION)):
        return False
    try:
        targets = exposure((release.release_id, release.version, release.git_sha, release.image_sha256,
                            _application_sha256(release)), (release.manifest or {}).get("_hil_targets"))
    except ValueError:
        return False
    return bool(targets) and any(target_matches(target, connector) for target in targets)
