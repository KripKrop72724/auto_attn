"""The short sentence beside a grey "Resolve…" button says when the alert closes."""
from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from zk_add.device_health import (
    CURRENT, DIAGNOSTICS_CODES, HELD, PREVIOUS_BOOT, WORKFLOW_OWNED_CODES, operator_policy,
)

RESOLVE_DIALOG = Path(__file__).parents[2] / "apps/add_frontend_classic/src/features/AlertResolveDialog.tsx"
ENGINEER_WORDS = re.compile(r"evidence|assert|workflow|preservation|connector|serial|boot|firmware that", re.I)


def reason(code, currency=PREVIOUS_BOOT):
    return SimpleNamespace(alert=object(), code=code, currency=currency)


@pytest.mark.parametrize("code", sorted(WORKFLOW_OWNED_CODES))
def test_alerts_with_their_own_task_say_that_they_close_by_themselves(code):
    policy = operator_policy(reason(code, CURRENT))
    assert policy == {"resolvable": False, "refusal_code": "ALERT_WORKFLOW_OWNED",
                      "refusal": "Closes by itself when it is over. If it stays, tell IT."}


@pytest.mark.parametrize("item, text", [
    (reason("ZKT_SERIAL_MISMATCH", CURRENT), "Not over yet. ADD closes it by itself when it is over."),
    (reason("ESP_PRESERVATION_UNVERIFIED"),
     "Closes by itself after a firmware update that lets the device check its storage."),
    (reason("QUARANTINED_DUPLICATE_SERIAL"),
     "Another device may still be using this same terminal. Settle that first."),
    *[(reason(code, HELD), "Closes by itself when the device confirms that the problem is over.")
      for code in DIAGNOSTICS_CODES],
])
def test_other_refusals_use_simple_words(item, text):
    policy = operator_policy(item)
    assert policy == {"resolvable": False, "refusal_code": "ALERT_CONDITION_CURRENT", "refusal": text}
    assert not ENGINEER_WORDS.search(policy["refusal"])


def test_which_alerts_can_be_closed_by_hand_did_not_change():
    allowed = {"resolvable": True, "refusal_code": None, "refusal": None}
    assert operator_policy(reason("ESP_DELIVERY_WORKER_FAULT")) == allowed
    assert operator_policy(reason("QUARANTINED_DUPLICATE_SERIAL"), duplicate_claimed=False) == allowed


def test_the_resolve_window_knows_the_two_general_sentences():
    """It leaves them out, because its own first sentence already says the same."""
    source = RESOLVE_DIALOG.read_text(encoding="utf-8")
    listed = source.split("const generalReasons = new Set([", 1)[1].split("])", 1)[0]
    for item in (reason("ORDS_DELIVERY_FAILED"), reason("ZKT_SERIAL_MISMATCH", CURRENT)):
        assert operator_policy(item)["refusal"] in listed
