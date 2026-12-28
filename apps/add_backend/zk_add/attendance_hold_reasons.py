"""Why a held punch was not released by itself, in groups an operator can act on.

One place decides which group a skip or review code belongs to. The automatic
release status, the attendance list filter and both dashboards use the same
grouping, so a count, a filter and a sentence can never disagree.

It also holds one plain sentence per code for the automatic release status:
why the punch is held and what to do now. The dashboards have their own words
per code; this sentence is what is shown when they have none, so it is never
a code with its underscores removed.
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

# The automatic release could not finish checking a punch (an unexpected
# error on that punch alone). Saved as a skip so the punch counts as tried and
# the releaser moves on to the next one.
CHECK_FAILED = "CHECK_FAILED"
# The automatic release checked a punch several times in a row and each time
# it was skipped for a reason that normally clears by itself (the WAIT group).
# Some never clear: a punch whose latest approval is a stopped force release
# answers "already delivering" for ever. Saved as a skip of its own so the
# punch waits the retry window like any other, and is shown as needing a
# technical check instead of "nothing to do".
STILL_WAITING = "STILL_WAITING"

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
    CHECK_FAILED: TECH,
    STILL_WAITING: TECH,
}

# Skips that fix themselves: the automatic release checks these punches again
# on its next pass instead of after the retry window.
RETRY_NEXT_PASS_CODES = tuple(sorted(code for code, group in GROUP_OF.items() if group == WAIT))

SENTENCES: dict[str, str] = {
    "CNIC_CHOICE_REQUIRED": (
        "ADD has no record that proves who had this user ID when the punch was made, or the CNIC "
        "was corrected since, so it did not pick a CNIC by itself. Open the punch, check the name, "
        "choose the CNIC and send it."
    ),
    "PUNCH_TIME_CNIC_HELD_BY_OTHER": (
        "The CNIC this user ID had when the punch was made belongs to another user on the "
        "machine today. Ask HR who punched, then open the punch, choose the CNIC and send it."
    ),
    "CNIC_CONFLICT": (
        "ADD's records show another CNIC or another person on this user ID around the time of "
        "the punch, so ADD cannot tell who punched. Ask HR who punched, then send the punch by "
        "hand and tick that HR confirmed it."
    ),
    "IDENTITY_CONFLICT_UNRESOLVED": (
        "Two users on the machine have the same CNIC, so ADD cannot tell whose punch this is. "
        "Correct the CNIC in Users, or confirm there that both are the same person; ADD then "
        "sends the punch by itself."
    ),
    "CNIC_MISSING": (
        "The user on the machine has no CNIC that ADD can read. Add the CNIC in Users; ADD "
        "then sends the punch by itself."
    ),
    "UNKNOWN_USER": (
        "This user ID is not on the machine any more, or two users have it. Add the person "
        "again on the machine itself with the same user ID, then sync the users; ADD then "
        "sends the punch by itself. If the person has left, save the details from HR in Users "
        "under Historical backlog, then send the punch by hand."
    ),
    "SOURCE_CHANGED": (
        "The punch or the user's details changed while ADD was getting ready to send it. "
        "Nothing to do: ADD checks the punch again by itself."
    ),
    "CNIC_CHOICE_STALE": (
        "ADD's records for this punch changed while it was being checked. Nothing to do: ADD "
        "checks the punch again by itself."
    ),
    "AUTO_RELEASE_PENDING": (
        "ADD's normal release is about to send this punch, after the next user list from the "
        "machine. Nothing to do."
    ),
    "ALREADY_DELIVERING": (
        "Another approval already has this punch: it is on its way to Oracle, or that approval "
        "has not finished yet. Nothing to do: ADD checks the punch again by itself."
    ),
    "TERMINAL_NEWEST_RECORD_UNCONFIRMED": (
        "This is the newest record on the machine and the machine has not confirmed it yet. "
        "Nothing to do: ADD sends the punch once a later read of the machine confirms it, "
        "unless an alert asks HR to check it."
    ),
    "PUNCH_TIME_CNIC_DIFFERS": (
        "After ADD decided to send this punch its records changed, so the send was stopped. "
        "Nothing to do: ADD checks the punch again by itself."
    ),
    "CLOCK_INVALID": (
        "The machine's clock was wrong when this punch was made, so its time cannot be "
        "trusted. It is never sent to Oracle; it is kept for the record."
    ),
    "TIME_IMPOSSIBLE": (
        "The time of this punch is impossible (before 2010, or later than the moment ADD "
        "received it). It is never sent to Oracle; it is kept for the record."
    ),
    "INVALID_EVENT_UID": (
        "This older punch has a punch number Oracle cannot accept. It is not sent; it is "
        "kept for the record until the number is repaired."
    ),
    "SUPERSEDED": "A later approval by an administrator took over this punch. Nothing to do.",
    "AUTO_RELEASED": "ADD's normal release sent this punch and Oracle confirmed it. Nothing to do.",
    "ALREADY_CONFIRMED": "Oracle already has this punch. Nothing to do.",
    "PREVIOUS_POST_UNCERTAIN": (
        "An earlier send of this punch may already have reached Oracle with another CNIC. Ask "
        "IT to check the Oracle record before anything else is sent."
    ),
    "PUNCH_TIME_RECORDS_TOO_MANY": (
        "ADD holds too many identity records for this user ID at the time of the punch to "
        "check them all. The punch stays saved; ask IT to look at it."
    ),
    "PUNCH_TIME_CNIC_UNREADABLE": (
        "The CNIC ADD kept for the time of the punch cannot be read. The punch stays saved; "
        "ask IT to look at it."
    ),
    "PUNCH_TIME_NAME_MISSING": (
        "ADD has no employee name for the CNIC it kept for the time of the punch. The punch "
        "stays saved; ask IT to look at it."
    ),
    "SOURCE_MISSING": (
        "ADD no longer has the machine or the saved record this punch came from. The punch "
        "stays saved; ask IT to look at it."
    ),
    CHECK_FAILED: (
        "ADD could not finish checking this punch because of an unexpected error. The punch "
        "stays saved; ADD tries it again later, and IT should look at it if it stays here."
    ),
    STILL_WAITING: (
        "ADD checked this punch several times and each time it was still waiting for something "
        "else: an earlier approval for the same punch, the machine confirming its newest record, "
        "or a change being saved. It has not cleared by itself. The punch stays saved; ADD tries "
        "it again later, and IT should look at it if it stays here."
    ),
}
# A punch refused as CNIC_CONFLICT while this ADD does not offer the "HR confirmed" release.
CNIC_CONFLICT_NOT_SENDABLE = (
    "ADD's records show another CNIC or another person on this user ID around the time of "
    "the punch, so ADD cannot tell who punched. It cannot be sent from ADD; ask HR who "
    "punched and give the answer to IT."
)
# A skip saved without a code, and a code this module does not know yet.
NO_REASON_SENTENCE = "This punch was skipped without a recorded reason. It stays saved; ask IT to look at it."
UNKNOWN_SENTENCE = (
    "This punch needs a technical check before it can be sent. It stays saved; ask IT to look at it."
)


def group_of(code: str | None) -> str:
    """The group of a skip or review code; an unknown or missing code needs a technical check."""
    return GROUP_OF.get(code or "", TECH)


def codes_in(group: str) -> tuple[str, ...]:
    """Every known code of a group, in a stable order."""
    return tuple(sorted(code for code, value in GROUP_OF.items() if value == group))


def sentence(code: str | None) -> str:
    """Why a punch with this skip or review code is held and what to do, in plain words."""
    if not code:
        return NO_REASON_SENTENCE
    return SENTENCES.get(code, UNKNOWN_SENTENCE)
