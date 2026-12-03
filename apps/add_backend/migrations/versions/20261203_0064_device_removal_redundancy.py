"""Remove a device from ADD, and -DUP backup ESPs.

Adds nullable bookkeeping columns to add_connectors (about 50 rows):

- removed_at / removed_by / removed_reason / original_hardware_id record a
  "Remove from ADD". The row is kept (attendance, Oracle receipts and the
  outbox still point at it); hardware_id is renamed so the same board can be
  set up again as a new device, and original_hardware_id keeps its MAC.
- redundancy_role (STANDALONE / PRIMARY / BACKUP) and primary_connector_id
  link a -DUP backup ESP to the main ESP that reads the same terminal.
  redundancy_linked_by / redundancy_linked_at say who or what linked them.

No data is rewritten: every existing connector starts STANDALONE and not
removed. Downgrade drops the columns; the previous release does not read them.
"""

import sqlalchemy as sa
from alembic import op

revision = "20261203_0064_remove_dup"
down_revision = "20261119_0063_hik_recheck"
branch_labels = None
depends_on = None

TABLE = "add_connectors"
ROLE_CHECK = "ck_add_connectors_redundancy_role"
SELF_CHECK = "ck_add_connectors_primary_not_self"
PRIMARY_FK = "fk_add_connectors_primary_connector_id"
INDEXED = ("removed_at", "original_hardware_id", "redundancy_role", "primary_connector_id")


def _inspector():
    return sa.inspect(op.get_bind())


def _columns() -> set[str]:
    return {column["name"] for column in _inspector().get_columns(TABLE)}


def _indexes() -> set[str]:
    return {index["name"] for index in _inspector().get_indexes(TABLE)}


def _checks() -> set[str]:
    return {check["name"] for check in _inspector().get_check_constraints(TABLE) if check.get("name")}


def _foreign_keys() -> set[str]:
    return {key["name"] for key in _inspector().get_foreign_keys(TABLE) if key.get("name")}


def upgrade() -> None:
    present = _columns()
    new_columns = (
        sa.Column("removed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("removed_by", sa.String(120), nullable=True),
        sa.Column("removed_reason", sa.Text(), nullable=True),
        sa.Column("original_hardware_id", sa.String(120), nullable=True),
        sa.Column(
            "redundancy_role", sa.String(16), nullable=False, server_default="STANDALONE"),
        sa.Column("primary_connector_id", sa.Integer(), nullable=True),
        sa.Column("redundancy_linked_by", sa.String(120), nullable=True),
        sa.Column("redundancy_linked_at", sa.DateTime(timezone=True), nullable=True),
    )
    for column in new_columns:
        if column.name not in present:
            op.add_column(TABLE, column)

    if op.get_bind().dialect.name != "sqlite":
        if PRIMARY_FK not in _foreign_keys():
            op.create_foreign_key(PRIMARY_FK, TABLE, TABLE, ["primary_connector_id"], ["id"])
        checks = _checks()
        if ROLE_CHECK not in checks:
            op.create_check_constraint(
                ROLE_CHECK, TABLE, "redundancy_role IN ('STANDALONE', 'PRIMARY', 'BACKUP')")
        if SELF_CHECK not in checks:
            op.create_check_constraint(
                SELF_CHECK, TABLE, "primary_connector_id IS NULL OR primary_connector_id <> id")

    indexes = _indexes()
    for name in INDEXED:
        index_name = f"ix_{TABLE}_{name}"
        if index_name not in indexes:
            op.create_index(index_name, TABLE, [name])


def downgrade() -> None:
    indexes = _indexes()
    for name in INDEXED:
        index_name = f"ix_{TABLE}_{name}"
        if index_name in indexes:
            op.drop_index(index_name, table_name=TABLE)
    if op.get_bind().dialect.name != "sqlite":
        checks = _checks()
        for name in (SELF_CHECK, ROLE_CHECK):
            if name in checks:
                op.drop_constraint(name, TABLE, type_="check")
        if PRIMARY_FK in _foreign_keys():
            op.drop_constraint(PRIMARY_FK, TABLE, type_="foreignkey")
    present = _columns()
    with op.batch_alter_table(TABLE) as batch:
        for name in (
            "redundancy_linked_at", "redundancy_linked_by", "primary_connector_id",
            "redundancy_role", "original_hardware_id", "removed_reason", "removed_by",
            "removed_at",
        ):
            if name in present:
                batch.drop_column(name)
