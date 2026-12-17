"""Store Claude Code collector credentials and the merged quota state.

Revision ID: 0018_claude_code_collectors
Revises: 0017_codex_refresh_ownership
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0018_claude_code_collectors"
down_revision = "0017_codex_refresh_ownership"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "claude_code_collectors",
        sa.Column(
            "provider_config_id",
            sa.Integer(),
            sa.ForeignKey("provider_configs.id", ondelete="CASCADE"),
            primary_key=True,
            autoincrement=False,
        ),
        sa.Column("token_hash", sa.String(length=64), nullable=True),
        sa.Column("token_prefix", sa.String(length=16), nullable=True),
        sa.Column("token_created_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("token_revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("collector_version", sa.String(length=32), nullable=True),
        sa.Column("last_heartbeat_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_delivery_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_payload_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_changed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_error", sa.String(length=64), nullable=True),
        sa.Column("last_error_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column(
            "windows",
            sa.JSON().with_variant(postgresql.JSONB(), "postgresql"),
            nullable=False,
            server_default="{}",
        ),
    )
    op.create_index("ix_claude_code_collectors_token_hash", "claude_code_collectors", ["token_hash"], unique=True)


def downgrade() -> None:
    op.drop_index("ix_claude_code_collectors_token_hash", table_name="claude_code_collectors")
    op.drop_table("claude_code_collectors")
