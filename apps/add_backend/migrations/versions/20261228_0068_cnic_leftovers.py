"""CNIC change: reach the punches a correction left behind.

Adds three nullable columns to add_cnic_change_jobs (a small table):

- punch_sources: the machine and user ID of another machine's punches, when a
  correction is about those;
- oracle_left_rows and oracle_left_checked_at: how many punches Oracle still
  has under the old CNIC after the correction, and when it was asked.

Builds one index on add_attendance_force_release_decisions: the CNIC (its
lookup hash) a direct release sent to Oracle. The punch itself does not carry
that CNIC, so this is how such punches are found by it. The index is built
CONCURRENTLY, never blocks a release and has a time limit. When it cannot be
built in time ADD runs without it: the same look-up is only slower. The log
then names the statement to run.

The upgrade changes no row. Downgrade pauses the unfinished corrections of
another machine's punches, then drops the index and the columns: the previous
release does not know punch_sources and would correct the punches of the
person's own machine instead. Do not resume those there. See
docs/cnic-change-leftovers.md.
"""

import logging

import sqlalchemy as sa
from alembic import op
from sqlalchemy.exc import DBAPIError

revision = "20261228_0068_cnic_leftovers"
down_revision = "20261224_0067_people_of_terminal"
branch_labels = None
depends_on = None

log = logging.getLogger("alembic.runtime.migration")

JOBS = "add_cnic_change_jobs"
DECISIONS = "add_attendance_force_release_decisions"
INDEX = "ix_add_force_decision_sent_cnic"
# Exactly the text of zk_add.models.SENT_CNIC_HASH_SQL: the index is only used
# for the same expression.
SENT_CNIC_HASH = (
    "COALESCE(proof ->> 'sent_cnic_hash', CASE WHEN (proof ->> 'cnic_source') = 'SYNCED_USER' "
    "THEN proof ->> 'current_cnic_hash' ELSE NULL END)"
)
CREATE = f"CREATE INDEX CONCURRENTLY IF NOT EXISTS {INDEX} ON {DECISIONS} (({SENT_CNIC_HASH}))"
DROP = f"DROP INDEX CONCURRENTLY IF EXISTS {INDEX}"
COLUMNS = (
    ("punch_sources", lambda: sa.Column("punch_sources", sa.JSON())),
    ("oracle_left_rows", lambda: sa.Column("oracle_left_rows", sa.Integer())),
    ("oracle_left_checked_at", lambda: sa.Column("oracle_left_checked_at", sa.DateTime(timezone=True))),
)


def _columns() -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(JOBS)}


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        # Never queue behind a long reader: the update fails cleanly instead.
        op.execute("SET LOCAL lock_timeout = '10s'")
    present = _columns()
    for name, column in COLUMNS:
        if name not in present:
            op.add_column(JOBS, column())
    if bind.dialect.name != "postgresql":
        op.execute(f"CREATE INDEX IF NOT EXISTS {INDEX} ON {DECISIONS} ({SENT_CNIC_HASH})")
        return
    with op.get_context().autocommit_block():
        conn = op.get_bind()
        try:
            conn.execute(sa.text("SET lock_timeout = '10s'"))
            conn.execute(sa.text("SET statement_timeout = '240s'"))
            conn.execute(sa.text(CREATE))
        except DBAPIError as error:
            log.warning(
                "Building %s did not finish during the update (%s); ADD runs without it. "
                "Run while ADD is up: %s; then %s", INDEX, type(error.orig).__name__, DROP, CREATE,
            )
            try:
                conn.execute(sa.text(DROP))
            except DBAPIError:
                log.warning("The unfinished index %s is still there; the statement above removes it.", INDEX)
        finally:
            conn.execute(sa.text("RESET statement_timeout"))
            conn.execute(sa.text("RESET lock_timeout"))


def downgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        with op.get_context().autocommit_block():
            op.get_bind().execute(sa.text(DROP))
    else:
        op.execute(f"DROP INDEX IF EXISTS {INDEX}")
    present = _columns()
    if "punch_sources" in present:
        paused = op.get_bind().execute(sa.text(
            f"UPDATE {JOBS} SET status = 'PAUSED', updated_at = CURRENT_TIMESTAMP, "
            "next_attempt_at = NULL, lease_owner = NULL, lease_expires_at = NULL, "
            "wait_code = NULL, wait_message = NULL, wait_since = NULL "
            "WHERE punch_sources IS NOT NULL AND status IN ('QUEUED', 'RUNNING', 'WAITING_ORACLE')"
        )).rowcount
        if paused:
            log.warning(
                "%s unfinished CNIC changes about another machine's punches were paused. "
                "Do not resume them in the previous release.", paused,
            )
    for name, _column in reversed(COLUMNS):
        if name in present:
            op.drop_column(JOBS, name)
