"""Keep the reset credits of the newest T3 Code reading with its binding.

Revision ID: 0022_t3_reset_credits
Revises: 0021_t3_connection_ids
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0022_t3_reset_credits"
down_revision = "0021_t3_connection_ids"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Nullable: existing bindings simply have no count until T3 sends one.
    with op.batch_alter_table("t3_bindings") as batch_op:
        batch_op.add_column(
            sa.Column("reset_credits", sa.JSON().with_variant(postgresql.JSONB(), "postgresql"), nullable=True)
        )


def downgrade() -> None:
    # Only the latest count is lost; T3 Code sends it again with its next reading.
    with op.batch_alter_table("t3_bindings") as batch_op:
        batch_op.drop_column("reset_credits")
