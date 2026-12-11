"""Why a held punch was not released by itself, in groups an operator can act on.

One place decides which group a skip or review code belongs to. The automatic
release status, the attendance list filter and both dashboards use the same
grouping, so a count, a filter and a sentence can never disagree.
"""

from __future__ import annotations

# You can release these now: open them, select all, send.
DECIDE = "DECIDE"
# Ask HR who punched, then release by hand with the "HR confirmed" tick.
HR = "HR"
# Fix the person in Users first, then ADD sends them by itself.
FIX = "FIX"
# Nothing to do: ADD tries again by itself.
WAIT = "WAIT"
# Can never be sent; kept for the record.
NEVER = "NEVER"
# Already handled another way: not counted as skipped.
DONE = "DONE"
# Needs a technical check. Every unknown code lands here.
TECH = "TECH"

# The order groups are shown in: what a person can act on first.
GROUP_ORDER = (DECIDE, HR, FIX, TECH, NEVER, WAIT)

GROUP_OF: dict[str, str] = {
    "CNIC_CHOICE_REQUIRED": DECIDE,
    "PUNCH_TIME_CNIC_HELD_BY_OTHER": DECIDE,
    "CNIC_CONFLICT": HR,
    "IDENTITY_CONFLICT_UNRESOLVED": FIX,
    "CNIC_MISSING": FIX,
    "UNKNOWN_USER": FIX,
    "SOURCE_CHANGED": WAIT,
    "CNIC_CHOICE_STALE": WAIT,
    "AUTO_RELEASE_PENDING": WAIT,
    "ALREADY_DELIVERING": WAIT,
    "TERMINAL_NEWEST_RECORD_UNCONFIRMED": WAIT,
    "PUNCH_TIME_CNIC_DIFFERS": WAIT,
    "CLOCK_INVALID": NEVER,
    "TIME_IMPOSSIBLE": NEVER,
    "INVALID_EVENT_UID": NEVER,
    "SUPERSEDED": DONE,
    "AUTO_RELEASED": DONE,
    "ALREADY_CONFIRMED": DONE,
    "PREVIOUS_POST_UNCERTAIN": TECH,
    "PUNCH_TIME_RECORDS_TOO_MANY": TECH,
    "PUNCH_TIME_CNIC_UNREADABLE": TECH,
    "PUNCH_TIME_NAME_MISSING": TECH,
    "SOURCE_MISSING": TECH,
}


def group_of(code: str | None) -> str:
    """The group of a skip or review code; an unknown or missing code needs a technical check."""
    return GROUP_OF.get(code or "", TECH)


def codes_in(group: str) -> tuple[str, ...]:
    """Every known code of a group, in a stable order."""
    return tuple(sorted(code for code, value in GROUP_OF.items() if value == group))
