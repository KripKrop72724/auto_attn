"""What the operator's answers about CNIC changes say about a punch still held.

"Same person" on a CNIC change means the old CNIC was a wrong one of the same
person. A held punch whose records name that old CNIC must not be sent under
it any more (docs/cnic-change-leftovers.md, rule 5). This module only reads
those answers; the changes themselves live in ``zk_add.cnic_change``.
"""

from __future__ import annotations

from datetime import date

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from zk_add.models import CnicChangeJob as Job, DeviceUser, ZKTDevice
from zk_add.time_utils import ensure_utc

USERS_PER_QUERY = 500


def corrected_cnics(session: Session, today: dict[int, str]) -> dict[int, dict[str, date | None]]:
    """The old CNICs an operator corrected to the CNIC each terminal user has today.

    ``today`` maps a terminal user's row ID to the lookup hash of today's
    CNIC. The answer maps the row ID to {old CNIC's lookup hash: first day
    the correction covers, None for every day}. One query for a page of
    punches, however many users it has (up to ``USERS_PER_QUERY``).

    For each old CNIC the newest answer that names it decides:

    * "same person" of this very terminal user (same row, same user ID), from
      that CNIC to today's: corrected. A change nobody answered says nothing,
      and one to a CNIC the person no longer has corrects nothing.
    * "a different person", also when it was answered on the other board of
      the same machine: not corrected, the old CNIC is somebody else's.

    A correction of another machine's punches (``punch_sources``) is no answer
    about the punches of this one.
    """
    from zk_add import cnic_change as changes

    answers: dict[int, list[Job]] = {}
    ids = sorted(today)
    for start in range(0, len(ids), USERS_PER_QUERY):
        for user_pk, change in session.execute(
            select(DeviceUser.id, Job)
            .select_from(Job)
            .join(DeviceUser, DeviceUser.user_id == Job.user_id)
            .join(ZKTDevice, ZKTDevice.id == DeviceUser.zkt_device_id)
            .where(
                DeviceUser.id.in_(ids[start:start + USERS_PER_QUERY]),
                Job.decision.in_(("UPDATE", "KEEP")),
                or_(Job.device_user_id == DeviceUser.id, Job.terminal_serial == ZKTDevice.serial),
            )
        ).all():
            if change.decision == "KEEP" or (change.device_user_id == user_pk and not change.punch_sources):
                answers.setdefault(user_pk, []).append(change)
    corrected: dict[int, dict[str, date | None]] = {}
    for user_pk, rows in answers.items():
        named: set[str] = set()
        for change in sorted(rows, key=changes._answered_at, reverse=True):
            moved = changes._coverage(change) if change.decision == "UPDATE" else {}
            if change.new_cnic_lookup_hash == today[user_pk]:
                for old, since in moved.items():
                    if old not in named:
                        corrected.setdefault(user_pk, {})[old] = since
            named.update((change.old_cnic_lookup_hash, change.new_cnic_lookup_hash, *moved))
    return corrected


def covers(corrected: dict[str, date | None], cnic_hash: str | None, when) -> bool:
    """Is ``cnic_hash`` corrected for a punch made at ``when``?

    A correction with a start date leaves the punches before it as they are
    (the user ID belonged to someone else then), so they are not covered.
    """
    from zk_add.cnic_change import _pakistan_day_start

    if not cnic_hash or cnic_hash not in corrected:
        return False
    since = corrected[cnic_hash]
    return since is None or (
        when is not None and ensure_utc(when) >= _pakistan_day_start(since)
    )
