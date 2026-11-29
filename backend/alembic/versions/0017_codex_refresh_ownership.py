"""Register Codex refresh ownership without replaying legacy duplicates.

Revision ID: 0017_codex_refresh_ownership
Revises: 0016_or_analytics_windows
"""

import sqlalchemy as sa
from alembic import op

from app.core.config import settings
from app.core.crypto import CryptoService
from app.providers.codex import CodexCredentials

revision = "0017_codex_refresh_ownership"
down_revision = "0016_or_analytics_windows"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Codex refresh ownership backfill requires an online migration")
    connection = op.get_bind()
    if connection.dialect.name == "postgresql":
        connection.execute(sa.text("LOCK TABLE provider_configs IN SHARE ROW EXCLUSIVE MODE"))
    ownership = op.create_table(
        "codex_refresh_ownership",
        sa.Column("fingerprint", sa.LargeBinary(32), primary_key=True),
        sa.Column("config_id", sa.Integer(), sa.ForeignKey("provider_configs.id", ondelete="SET NULL"), unique=True),
    )
    crypto = CryptoService(settings.encryption_key)
    owners: dict[bytes, int | None] = {}
    for config_id, encrypted in connection.execute(
        sa.text("SELECT id, encrypted_api_key FROM provider_configs WHERE provider = 'codex'")
    ):
        try:
            credentials = CodexCredentials.from_secret_json(crypto.decrypt(encrypted))
        except ValueError:
            # Preserve malformed/undecryptable configurations. The runtime will
            # not refresh unregistered credentials; the operator can replace them.
            continue
        fingerprint = crypto.codex_refresh_fingerprint(credentials.refresh_token)
        # No way to know which legacy copy is current. Quarantine all copies,
        # preserve history, and require a fresh credential to resume refresh.
        owners[fingerprint] = None if fingerprint in owners else config_id
    if owners:
        # PostgreSQL unique-violation diagnostics would otherwise show values.
        # These rows are deduplicated above and carry no plaintext credentials.
        connection.execute(
            ownership.insert(), [dict(fingerprint=key, config_id=value) for key, value in owners.items()]
        )


def downgrade() -> None:
    op.drop_table("codex_refresh_ownership")
