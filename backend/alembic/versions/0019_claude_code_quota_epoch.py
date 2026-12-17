"""Add a quota epoch so pre-reset Claude Code readings cannot enter a new revision.

Revision ID: 0019_claude_code_quota_epoch
Revises: 0018_claude_code_collectors
"""

import sqlalchemy as sa
from alembic import op

revision = "0019_claude_code_quota_epoch"
down_revision = "0018_claude_code_collectors"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("claude_code_collectors", sa.Column("quota_epoch", sa.String(length=32), nullable=True))
    op.add_column("claude_code_collectors", sa.Column("quota_reset_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("claude_code_collectors") as batch:
        batch.drop_column("quota_reset_at")
        batch.drop_column("quota_epoch")
