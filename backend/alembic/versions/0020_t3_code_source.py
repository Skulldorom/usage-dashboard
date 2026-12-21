"""Add T3 Code connections, account bindings and the provider measurement source.

Revision ID: 0020_t3_code_source
Revises: 0019_claude_code_quota_epoch
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0020_t3_code_source"
down_revision = "0019_claude_code_quota_epoch"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "provider_configs", sa.Column("source", sa.String(length=16), nullable=False, server_default="direct")
    )
    op.create_table(
        "t3_connections",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("name", sa.String(length=120), nullable=False, unique=True),
        sa.Column("base_url", sa.String(length=255), nullable=False),
        sa.Column("encrypted_token", sa.Text(), nullable=False),
        sa.Column("trusted_private", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("allow_unaudited_version", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("is_enabled", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("sync_interval_seconds", sa.Integer(), nullable=False, server_default="60"),
        sa.Column("stale_after_minutes", sa.Integer(), nullable=False, server_default="15"),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("environment_id", sa.String(length=128), nullable=True),
        sa.Column("server_version", sa.String(length=64), nullable=True),
        sa.Column("token_expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_attempt_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_success_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_failure_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("consecutive_failures", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("latest_error", sa.String(length=64), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_table(
        "t3_bindings",
        sa.Column(
            "provider_config_id",
            sa.Integer(),
            sa.ForeignKey("provider_configs.id", ondelete="CASCADE"),
            primary_key=True,
            autoincrement=False,
        ),
        sa.Column("connection_id", sa.Integer(), sa.ForeignKey("t3_connections.id", ondelete="SET NULL")),
        sa.Column("instance_id", sa.String(length=64), nullable=False),
        sa.Column("driver", sa.String(length=64), nullable=False),
        sa.Column("account_key", sa.String(length=140), nullable=False, unique=True),
        sa.Column(
            "windows",
            sa.JSON().with_variant(postgresql.JSONB(), "postgresql"),
            nullable=False,
            server_default="{}",
        ),
        sa.Column("observed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("imported_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("recorded_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("problem", sa.String(length=32), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.UniqueConstraint("connection_id", "instance_id", name="uq_t3_binding_instance"),
    )


def downgrade() -> None:
    # Without ``source`` these would be polled directly: some with a placeholder
    # credential, and all into the history of the imported readings.
    op.execute(
        "UPDATE provider_configs SET is_enabled = false, usage_revision = usage_revision + 1 WHERE source = 't3_code'"
    )
    op.drop_table("t3_bindings")
    op.drop_table("t3_connections")
    with op.batch_alter_table("provider_configs") as batch:
        batch.drop_column("source")
