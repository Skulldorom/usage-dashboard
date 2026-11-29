"""Database registry for active and retired Codex refresh tokens."""

from sqlalchemy import update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import CodexRefreshOwnership


class CodexOwnershipConflict(Exception):
    """Do not include the conflicting credential, fingerprint or owner ID."""


async def retire_codex_refresh(session: AsyncSession, config_id: int) -> None:
    await session.execute(
        update(CodexRefreshOwnership).where(CodexRefreshOwnership.config_id == config_id).values(config_id=None)
    )


async def assign_codex_refresh(session: AsyncSession, config_id: int, fingerprint: bytes) -> None:
    # Call in the same transaction that inserts/locks/CAS-updates the config.
    # The unique fingerprint is the arbiter, even for concurrent imports.
    owner = await session.get(CodexRefreshOwnership, fingerprint)
    if owner is not None:
        if owner.config_id == config_id:
            return
        raise CodexOwnershipConflict
    await retire_codex_refresh(session, config_id)
    insert = sqlite_insert if session.bind.dialect.name == "sqlite" else pg_insert
    result = await session.execute(
        insert(CodexRefreshOwnership).values(fingerprint=fingerprint, config_id=config_id).on_conflict_do_nothing()
    )
    if result.rowcount != 1:
        raise CodexOwnershipConflict
