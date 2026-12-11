"""Automatic release: check every held punch again after this deploy.

Adds two nullable columns to the singleton table
add_unknown_identity_auto_release (one row) and updates that row:

- retry_from: checks the automatic release made before this moment no longer
  count as "tried", so a punch it skipped is checked again without waiting
  out the retry window. Set to now by this migration, because this release
  changes which punches may be sent (a name written shorter or with CNIC
  digits is the same person): every held punch is checked again at once.
- retry_key: the request key of the last "Check skipped punches again now".

The scan position and the rest after a finished pass are cleared, so the
first pass after the deploy starts from the newest held punch immediately.
No other table is altered, scanned or locked, and no index is built.

Downgrade drops the two columns; the previous release does not read them.
"""

import sqlalchemy as sa
from alembic import op

revision = "20261211_0066_auto_release_retry"
down_revision = "20261204_0065_cnic_change"
branch_labels = None
depends_on = None

TABLE = "add_unknown_identity_auto_release"
COLUMNS = (
    ("retry_from", lambda: sa.Column("retry_from", sa.DateTime(timezone=True))),
    ("retry_key", lambda: sa.Column("retry_key", sa.String(length=120))),
)


def _columns() -> set[str]:
    return {column["name"] for column in sa.inspect(op.get_bind()).get_columns(TABLE)}


def upgrade() -> None:
    # A retried deploy runs this again: only missing columns are added.
    present = _columns()
    for name, column in COLUMNS:
        if name not in present:
            op.add_column(TABLE, column())
    # Also on a retried deploy: the later moment is the one that counts.
    op.execute(sa.text(
        f"UPDATE {TABLE} SET retry_from = CURRENT_TIMESTAMP, scan_head_id = NULL, "
        "scan_cursor_id = NULL, scan_idle_until = NULL, idle_head_id = NULL WHERE id = 1"
    ))


def downgrade() -> None:
    present = _columns()
    with op.batch_alter_table(TABLE) as batch:
        for name, _column in COLUMNS:
            if name in present:
                batch.drop_column(name)
