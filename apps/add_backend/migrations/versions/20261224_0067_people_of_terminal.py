"""Remember which machine the people of a board were read from.

Adds three nullable columns to add_zkt_devices (one row per board):

- identity_snapshot_serial: the serial number of the machine today's people
  were read from;
- terminal_changed_at: when ADD last saw the board on another machine;
- list_wanted_since: since when ADD wants a list that it can place.

The first one is filled here, so that no board that stayed on its machine has
to read its people again. The history of the people in today's list names the
machine. Where there is none, it is the serial number ADD has for the board,
unless the board was set up again after that list. Where neither tells, it
stays empty and the next heartbeat asks for the list anew.

When a board was put on another machine, the records of the people removed by
that machine's first list got the serial number of the new machine. They get
the one of their own machine: the history names the machine that the last list
with the person was read from.

A board that was put on another machine before this update gets the time of the
first list after the last one that the history gives to another machine. Punches
that name no machine and are older were made there.

The history only knows people with a CNIC, from complete lists of machines whose
serial number was confirmed. Without it both stay as they were.

No index is built, no other table is altered, and no people or punches change.

Downgrade drops the three columns; the previous release does not read them.
The corrected serial numbers of removed people stay: they are the right ones.
"""

import sqlalchemy as sa
from alembic import op

revision = "20261224_0067_people_of_terminal"
down_revision = "20261211_0066_auto_release_retry"
branch_labels = None
depends_on = None

TABLE = "add_zkt_devices"
COLUMNS = (
    ("identity_snapshot_serial", lambda: sa.Column("identity_snapshot_serial", sa.String(length=120))),
    ("terminal_changed_at", lambda: sa.Column("terminal_changed_at", sa.DateTime(timezone=True))),
    ("list_wanted_since", lambda: sa.Column("list_wanted_since", sa.DateTime(timezone=True))),
)
# Only where nothing was noted yet, so that a second run changes nothing.
MACHINE_OF_TODAYS_PEOPLE = f"""
UPDATE {TABLE} SET identity_snapshot_serial = COALESCE(
    (SELECT CASE WHEN COUNT(DISTINCT h.terminal_serial) = 1 THEN MIN(h.terminal_serial) END
     FROM add_attendance_identity_history h
     WHERE h.zkt_device_id = {TABLE}.id AND h.last_snapshot_id = {TABLE}.identity_snapshot_id
       AND NOT h.revoked),
    CASE WHEN TRIM(serial) <> '' AND LOWER(TRIM(serial)) <> 'unknown' AND NOT EXISTS (
        SELECT 1 FROM add_connectors c WHERE c.id = {TABLE}.connector_id
          AND c.last_onboarded_at > {TABLE}.identity_snapshot_received_at
    ) THEN serial END
)
WHERE identity_snapshot_serial IS NULL AND terminal_changed_at IS NULL
  AND identity_snapshot_received_at IS NOT NULL
"""
# Without a record of another machine the inner query gives nothing, and the column stays empty.
ARRIVAL_ON_TODAYS_MACHINE = f"""
UPDATE {TABLE} SET terminal_changed_at = (
    SELECT MIN(arrived.received_at) FROM add_device_user_snapshots arrived
    WHERE arrived.zkt_device_id = {TABLE}.id AND arrived.revision > (
        SELECT MAX(other.last_revision) FROM add_attendance_identity_history other
        WHERE other.zkt_device_id = {TABLE}.id AND other.terminal_serial <> {TABLE}.identity_snapshot_serial
    )
)
WHERE terminal_changed_at IS NULL
"""
# An entry can have been given to somebody else later: only the record of the person's last list counts.
MACHINE_OF_REMOVED_PEOPLE = """
UPDATE add_identity_tombstones SET device_serial = known.serial
FROM (
    SELECT person.id AS device_user_id, person.user_id AS user_id, MIN(last.terminal_serial) AS serial
    FROM add_device_users person
    JOIN add_attendance_identity_history last ON last.device_user_id = person.id
      AND last.user_id = person.user_id AND last.last_revision = person.snapshot_revision
    WHERE person.lifecycle_state = 'DELETED'
    GROUP BY person.id, person.user_id HAVING COUNT(DISTINCT last.terminal_serial) = 1
) AS known
WHERE known.device_user_id = add_identity_tombstones.device_user_id
  AND known.user_id = add_identity_tombstones.user_id
  AND COALESCE(add_identity_tombstones.device_serial, '') <> known.serial
"""


def _columns() -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(TABLE)}


def upgrade() -> None:
    # A retried deploy runs this again: only missing columns are added.
    present = _columns()
    for name, column in COLUMNS:
        if name not in present:
            op.add_column(TABLE, column())
    for statement in (MACHINE_OF_TODAYS_PEOPLE, ARRIVAL_ON_TODAYS_MACHINE, MACHINE_OF_REMOVED_PEOPLE):
        op.execute(sa.text(statement))


def downgrade() -> None:
    present = _columns()
    with op.batch_alter_table(TABLE) as batch:
        for name, _column in COLUMNS:
            if name in present:
                batch.drop_column(name)
