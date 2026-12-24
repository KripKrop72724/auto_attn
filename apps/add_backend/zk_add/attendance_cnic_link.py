"""Ledger classification for punches without a saved CNIC: is one known from the synced user?"""

from sqlalchemy import and_, func, literal, or_, select, union_all

from zk_add.models import AttendanceEvent, DeviceUser
from zk_add.terminal_change import of_board_awaiting_its_list


# Identity holds a one-click release may lift. QUARANTINED_IDENTITY_REUSE is
# a quarantine (the user ID changed hands), not a hold, so it stays out.
UNKNOWN_SYNCED_HELD_STATUSES = ("BLOCKED_IDENTITY", "WAITING_FOR_SNAPSHOT")


def _linkage():
    """(no CNIC saved with the punch, active user count, that user has a CNIC)."""
    matching_user = (
        DeviceUser.zkt_device_id == AttendanceEvent.zkt_device_id,
        DeviceUser.user_id == AttendanceEvent.user_id,
        DeviceUser.present.is_(True),
        DeviceUser.lifecycle_state == "ACTIVE",
    )
    user_count = (
        select(func.count(DeviceUser.id))
        .where(*matching_user)
        .correlate(AttendanceEvent)
        .scalar_subquery()
    )
    synced_cnic = (
        select(DeviceUser.id)
        .where(
            *matching_user,
            DeviceUser.cnic_lookup_hash.is_not(None),
            DeviceUser.cnic_lookup_hash != "",
            DeviceUser.cnic_encrypted.is_not(None),
            DeviceUser.cnic_encrypted != "",
        )
        .correlate(AttendanceEvent)
        .exists()
    )
    saved_cnic_missing = or_(
        AttendanceEvent.cnic_lookup_hash.is_(None),
        AttendanceEvent.cnic_lookup_hash == "",
        AttendanceEvent.cnic_encrypted.is_(None),
        AttendanceEvent.cnic_encrypted == "",
    )
    return saved_cnic_missing, user_count, synced_cnic


def cnic_not_linked_expression():
    """Classify before pagination using the same unique active-user lookup as delivery hints.

    This describes available CNIC linkage, not proof authorizing Oracle delivery.
    A synced CNIC may still need historical identity evidence before release.
    """
    saved_cnic_missing, user_count, synced_cnic = _linkage()
    return and_(saved_cnic_missing, or_(user_count != 1, ~synced_cnic))


def synced_cnic_available_expression():
    """Punches the ledger labels "CNIC on synced user", whatever their delivery status.

    No CNIC was saved with the punch and exactly one active terminal user holds
    this user ID with a CNIC. The exact complement of ``cnic_not_linked_expression``
    among punches without a saved CNIC.
    """
    saved_cnic_missing, user_count, synced_cnic = _linkage()
    return and_(saved_cnic_missing, user_count == 1, synced_cnic)


def held_synced_cnic_expression():
    """Held punches whose CNIC is known only from the synced terminal user.

    Oracle has not confirmed the punch, no CNIC was saved with it, and exactly
    one active terminal user holds this user ID with a CNIC. A name saved with
    the punch does not matter: a terminal user whose CNIC was added (or typed
    correctly) only later leaves named punches held, and they are released the
    same way as unnamed ones. Whether that CNIC may be sent is still decided
    per punch by the direct send checks, which compare the saved name with
    today's user.

    Without the punches of a board whose newer list ADD does not have yet:
    the synced user of the number may be the former one there. They must not
    be picked at all, or a batch full of them would hold up all other boards.
    """
    saved_cnic_missing, user_count, synced_cnic = _linkage()
    return and_(
        AttendanceEvent.ords_status.in_(UNKNOWN_SYNCED_HELD_STATUSES),
        AttendanceEvent.oracle_confirmed_at.is_(None),
        saved_cnic_missing,
        user_count == 1,
        synced_cnic,
        ~of_board_awaiting_its_list(),
    )


def held_synced_punches(*columns):
    """Subquery: every punch of ``held_synced_cnic_expression``, read one held status at a time.

    For figures over the whole table. The held-punch index
    (``ix_add_attendance_release_queue``) covers one of the two statuses, so a
    statement that names both cannot use it: PostgreSQL then reads every punch
    of every machine user who has a CNIC. The status is written into the SQL
    (not a parameter), so a prepared statement finds the index too.
    """
    return union_all(*[
        select(*columns).where(
            AttendanceEvent.ords_status == literal(status, literal_execute=True), held_synced_cnic_expression(),
        )
        for status in UNKNOWN_SYNCED_HELD_STATUSES
    ]).subquery()


# The name the list filter (``unknown_synced_cnic``), the one-click release and
# the automatic release were written against. Until 11 Dec 2026 it also
# required an empty saved name, which hid every named punch from all three.
unknown_synced_cnic_expression = held_synced_cnic_expression
