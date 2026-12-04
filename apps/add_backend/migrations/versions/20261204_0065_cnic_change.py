"""CNIC change: correct past attendance in Oracle.

Creates two new tables and nothing else:

- add_cnic_change_jobs: one row per CNIC change of a terminal user (old and
  new CNIC, the operator's decision, progress and the reason it is waiting).
- add_cnic_change_items: one row per punch the change covers.

No existing table is altered, scanned or locked. The new tables reference
connectors, terminals, users and punches by plain indexed integer columns
instead of foreign keys, so creating them never takes a lock on those busy
tables. Only items -> jobs is a real foreign key.

Downgrade drops both tables; the previous release does not read them. See
docs/cnic-change.md.
"""

import sqlalchemy as sa
from alembic import op

revision = "20261204_0065_cnic_change"
down_revision = "20261203_0064_remove_dup"
branch_labels = None
depends_on = None

JOBS = "add_cnic_change_jobs"
ITEMS = "add_cnic_change_items"
UNFINISHED = "status IN ('AWAITING_DECISION','QUEUED','RUNNING','WAITING_ORACLE','PAUSED')"


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _indexes(table: str) -> set[str]:
    return {index["name"] for index in sa.inspect(op.get_bind()).get_indexes(table)}


def _index(name: str, table: str, columns: list[str], **kwargs) -> None:
    if name not in _indexes(table):
        op.create_index(name, table, columns, **kwargs)


def upgrade() -> None:
    if JOBS not in _tables():
        op.create_table(
            JOBS,
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("job_id", sa.String(length=36), nullable=False),
            sa.Column("connector_id", sa.Integer(), nullable=False),
            sa.Column("zkt_device_id", sa.Integer(), nullable=False),
            sa.Column("device_user_id", sa.Integer(), nullable=False),
            sa.Column("user_id", sa.String(length=100), nullable=False),
            sa.Column("terminal_serial", sa.String(length=120)),
            sa.Column("display_name", sa.String(length=255), nullable=False, server_default=""),
            sa.Column("old_cnic_encrypted", sa.Text(), nullable=False),
            sa.Column("old_cnic_lookup_hash", sa.String(length=64), nullable=False),
            sa.Column("old_cnic_last4", sa.String(length=4), nullable=False),
            sa.Column("new_cnic_encrypted", sa.Text(), nullable=False),
            sa.Column("new_cnic_lookup_hash", sa.String(length=64), nullable=False),
            sa.Column("new_cnic_last4", sa.String(length=4), nullable=False),
            sa.Column("from_hashes", sa.JSON(), nullable=False, server_default=sa.text("'[]'")),
            sa.Column("source", sa.String(length=20), nullable=False),
            sa.Column("decision", sa.String(length=12), nullable=False, server_default="PENDING"),
            sa.Column("decided_by", sa.String(length=120)),
            sa.Column("decided_at", sa.DateTime(timezone=True)),
            sa.Column("status", sa.String(length=30), nullable=False),
            sa.Column("from_date", sa.Date()),
            sa.Column("total_items", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("oracle_updated", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("oracle_already", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("local_updated", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("needs_review", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("remaining", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("new_cnic_in_hr", sa.Boolean()),
            sa.Column("old_cnic_in_hr", sa.Boolean()),
            sa.Column("old_employee_days", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("wait_code", sa.String(length=60)),
            sa.Column("wait_message", sa.Text()),
            sa.Column("wait_since", sa.DateTime(timezone=True)),
            sa.Column("next_attempt_at", sa.DateTime(timezone=True)),
            sa.Column("attempt_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("lease_owner", sa.String(length=64)),
            sa.Column("lease_expires_at", sa.DateTime(timezone=True)),
            sa.Column("command_id", sa.Integer()),
            sa.Column("superseded_by_id", sa.Integer()),
            sa.Column("idempotency_key", sa.String(length=160)),
            sa.Column("created_by", sa.String(length=120), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("frozen_at", sa.DateTime(timezone=True)),
            sa.Column("started_at", sa.DateTime(timezone=True)),
            sa.Column("finished_at", sa.DateTime(timezone=True)),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.UniqueConstraint("job_id", name="uq_add_cnic_change_job_id"),
            sa.UniqueConstraint("idempotency_key", name="uq_add_cnic_change_idempotency"),
        )
    _index("ix_add_cnic_change_connector", JOBS, ["connector_id", "id"])
    _index("ix_add_cnic_change_status", JOBS, ["status", "next_attempt_at"])
    _index("ix_add_cnic_change_user", JOBS, ["device_user_id", "id"])
    # One unfinished change per terminal user: a newer one supersedes it.
    _index(
        "uq_add_cnic_change_unfinished_user", JOBS, ["device_user_id"], unique=True,
        postgresql_where=sa.text(UNFINISHED), sqlite_where=sa.text(UNFINISHED),
    )

    if ITEMS not in _tables():
        op.create_table(
            ITEMS,
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("job_id", sa.Integer(), sa.ForeignKey(f"{JOBS}.id"), nullable=False),
            sa.Column("attendance_event_id", sa.Integer(), nullable=False),
            sa.Column("event_uid", sa.String(length=128), nullable=False),
            sa.Column("device_event_time", sa.DateTime(timezone=True)),
            sa.Column("before_cnic_encrypted", sa.Text(), nullable=False),
            sa.Column("before_cnic_lookup_hash", sa.String(length=64), nullable=False),
            sa.Column("state", sa.String(length=24), nullable=False, server_default="PENDING"),
            sa.Column("result_code", sa.String(length=60)),
            sa.Column("attempt_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("settled_at", sa.DateTime(timezone=True)),
            sa.UniqueConstraint("job_id", "attendance_event_id", name="uq_add_cnic_change_item_event"),
        )
    _index("ix_add_cnic_change_item_state", ITEMS, ["job_id", "state", "id"])
    _index("ix_add_cnic_change_item_event", ITEMS, ["attendance_event_id"])


def downgrade() -> None:
    op.drop_table(ITEMS)
    op.drop_table(JOBS)
