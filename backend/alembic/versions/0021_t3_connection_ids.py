"""Prevent reuse of deleted T3 connection IDs on SQLite."""

from alembic import op

revision = "0021_t3_connection_ids"
down_revision = "0020_t3_code_source"
branch_labels = None
depends_on = None


def _set_autoincrement(enabled: bool) -> None:
    if op.get_context().dialect.name != "sqlite":
        return
    # Rebuilding the parent can activate ON DELETE SET NULL when SQLite
    # foreign keys are enabled. Restore the original links after the copy.
    op.execute("CREATE TEMP TABLE t3_migration_links AS SELECT provider_config_id, connection_id FROM t3_bindings")
    with op.batch_alter_table("t3_connections", recreate="always", table_kwargs={"sqlite_autoincrement": enabled}):
        pass
    op.execute(
        "UPDATE t3_bindings SET connection_id = "
        "(SELECT connection_id FROM t3_migration_links "
        "WHERE t3_migration_links.provider_config_id = t3_bindings.provider_config_id)"
    )
    op.execute("DROP TABLE t3_migration_links")


def upgrade() -> None:
    _set_autoincrement(True)


def downgrade() -> None:
    _set_autoincrement(False)
