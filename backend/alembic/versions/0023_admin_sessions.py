"""Store admin sessions in their own table.

Revision ID: 0023_admin_sessions
Revises: 0022_t3_reset_credits
"""

import re
from datetime import UTC, datetime

import sqlalchemy as sa
from alembic import op

revision = "0023_admin_sessions"
down_revision = "0022_t3_reset_credits"
branch_labels = None
depends_on = None

MAX_SESSIONS = 100
credentials = sa.table("admin_credentials", sa.column("id", sa.Integer()), sa.column("session_tokens", sa.JSON()))


def _legacy_sessions(value: object, now: datetime) -> dict[str, datetime]:
    """Unexpired sessions of the old JSON list. Unreadable entries never worked and are skipped."""
    sessions = {}
    for item in value if isinstance(value, list) else []:
        if not isinstance(item, dict):
            continue
        token_hash, expires = item.get("token_hash"), item.get("expires_at")
        if not isinstance(token_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", token_hash):
            continue
        try:
            expires_at = datetime.fromisoformat(expires)
            expires_at = expires_at.astimezone(UTC) if expires_at.tzinfo else expires_at.replace(tzinfo=UTC)
        except TypeError, ValueError, OverflowError:
            continue
        if expires_at > now:
            sessions[token_hash] = expires_at
    return sessions


def upgrade() -> None:
    table = op.create_table(
        "admin_sessions",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("token_hash", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_active_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("absolute_expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_admin_sessions_token_hash", "admin_sessions", ["token_hash"], unique=True)

    connection = op.get_bind()
    now = datetime.now(UTC)
    # Only the credential with the lowest ID was ever used to sign in.
    row = connection.execute(sa.select(credentials).order_by(credentials.c.id).limit(1)).first()
    legacy = _legacy_sessions(row.session_tokens, now) if row else {}
    newest = sorted(legacy.items(), key=lambda entry: entry[1], reverse=True)[:MAX_SESSIONS]
    if newest:
        # The original expiry is also the absolute limit, so using the session never
        # extends it. When it was created is unknown; the migration time stands in.
        connection.execute(
            table.insert(),
            [
                {
                    "token_hash": token_hash,
                    "created_at": now,
                    "last_active_at": now,
                    "expires_at": expires_at,
                    "absolute_expires_at": expires_at,
                }
                for token_hash, expires_at in newest
            ],
        )
    # The old column stays but is no longer read. Emptied, so that returning to an
    # older release cannot revive a session that was revoked in the meantime.
    connection.execute(sa.update(credentials).values(session_tokens=[]))


def downgrade() -> None:
    # Everyone signs in again: older releases cannot use the cookie sessions.
    op.drop_index("ix_admin_sessions_token_hash", table_name="admin_sessions")
    op.drop_table("admin_sessions")
