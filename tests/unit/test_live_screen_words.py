"""The live screens' words stay in step with the server's plain words and the status page."""
from __future__ import annotations

import re
from pathlib import Path

from zk_add.activity_words_data import WORDS as ACTIVITY
from zk_add.problem_words import HIK_REASONS, WORDS

LIVE = Path(__file__).resolve().parents[2] / "apps" / "add_frontend_classic" / "src"
WORD_LIST = (LIVE / "lib" / "offlineReason.ts").read_text(encoding="utf-8")
NEXT_STEP = (LIVE / "features" / "problemWords.ts").read_text(encoding="utf-8")
TEXTS = [text for words in WORDS.values() for text in words[1:]] + [
    text for words in HIK_REASONS.values() for text in words]


def _live_names() -> list[tuple[str, str]]:
    block = re.search(r"const LIVE_NAMES: \[string, string\]\[\] = \[\n(.*?)\n\]", WORD_LIST, re.S).group(1)
    pairs = [(match[1], match[3]) for match in re.findall(r"^  \[((['\"])(.*?)\2), ((['\"])(.*?)\5)\],$", block, re.M)
             for match in [(None, match[2], None, match[5])]]
    assert len(pairs) == sum(line.startswith("  [") for line in block.splitlines()) > 15
    return pairs


def _live(text: str) -> str:
    for name, live in _live_names():
        text = text.replace(name, live)
    text = re.sub(r"\blink boxes\b", "ESPs", text, flags=re.I)
    text = re.sub(r"\blink box\b", "ESP", text, flags=re.I)
    text = re.sub(r"\bthe dashboard\b", "ADD", text, flags=re.I)
    text = re.sub(r"\bcheck-in", "punch", re.sub(r"\bcheck-ins\b", "punches", text))
    return re.sub(r"\bCheck-in", "Punch", re.sub(r"\bCheck-ins\b", "Punches", text))


def test_offline_words_match_the_status_page():
    from zk_add.public_status import REASONS

    found = {match[0]: (match[2], match[4]) for match in re.findall(
        r"^  (\w+): \{ heading: (['\"])(.*?)\2, sentence: (['\"])(.*?)\4 \},$", WORD_LIST, re.M)}
    assert found == REASONS


def test_every_preview_name_in_the_list_is_still_used_by_the_server():
    for name, _live_text in _live_names():
        assert any(name in text for text in TEXTS), f"problem_words.py no longer says: {name}"


def test_no_preview_name_or_link_box_is_left_on_the_live_screens():
    for text in TEXTS:
        shown = _live(text)
        assert not re.search(r"Recover attendance|Software updates|Tools ›|See the records|Check them|\bPeople (for|and|›)"
                             r"|\bin People|Refresh people|Problem filter|Activity|link box", shown), shown


def test_the_live_screens_say_punch_and_add_and_use_curly_quotes():
    for text in TEXTS:
        shown = _live(text)
        assert not re.search(r"check-in|dashboard|\"", shown, re.I), shown


def test_nobody_is_told_to_unplug_the_esp():
    guarded = set(re.findall(r"'([A-Z_]{6,})'", re.search(r"CALL_IT_FIRST = \[(.*?)\]", NEXT_STEP, re.S).group(1)))
    assert guarded <= set(WORDS)
    for code, (_group, _title, _detail, step) in WORDS.items():
        assert not re.search(r"(?<!not )unplug|another socket", _live(step)), (code, step)
        if code in guarded:
            assert _live(step) == "Call IT. Do not unplug the ESP."


def test_no_line_of_the_activity_asks_people_to_unplug_or_restart_the_link_box():
    for code, entry in ACTIVITY.items():
        for step in (entry.get("action"), *entry.get("action_by_level", {}).values()):
            assert not re.search(r"(?<!not )unplug|restart the (small )?link box", step or "", re.I), (code, step)
    # The preview screens say the same in both of their lists.
    assert ACTIVITY["ZKT_SECURE_KEY_FAILED"]["action"] == WORDS["ESP_FATAL"][3]
