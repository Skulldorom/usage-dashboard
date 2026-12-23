"""Run ordinary database fixtures on SQLite or a disposable PostgreSQL schema."""

import os
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from app.core.auth import _hash_secret
from app.models import AdminCredential, AdminSession, Base

ADMIN_TOKEN = "test-admin-session-token-123"


def signed_in_admin() -> list:
    """A configured admin with one session, whose bearer token is ``ADMIN_TOKEN``."""
    now, end = datetime.now(UTC), datetime(2999, 1, 1, tzinfo=UTC)
    return [
        AdminCredential(password_hash="test-only"),
        AdminSession(
            token_hash=_hash_secret(ADMIN_TOKEN),
            created_at=now,
            last_active_at=now,
            expires_at=end,
            absolute_expires_at=end,
        ),
    ]


@asynccontextmanager
async def fixture_engine(sqlite_url: str):
    postgres_url = os.getenv("POSTGRES_FIXTURE_URL")
    if not postgres_url:
        engine = create_async_engine(sqlite_url)
        try:
            async with engine.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)
            yield engine
        finally:
            await engine.dispose()
        return

    url = make_url(postgres_url)
    if (
        url.drivername != "postgresql+asyncpg"
        or url.host not in {"127.0.0.1", "localhost", "::1"}
        or url.database != "usage_dashboard_test"
        or url.query
    ):
        raise ValueError("POSTGRES_FIXTURE_URL must point to a disposable local usage_dashboard_test database")

    schema = f"test_{uuid4().hex}"
    engine = create_async_engine(url, connect_args={"server_settings": {"search_path": schema}})
    try:
        async with engine.begin() as conn:
            await conn.execute(text(f"CREATE SCHEMA {schema}"))
            await conn.run_sync(Base.metadata.create_all)
        yield engine
    finally:
        try:
            async with engine.begin() as conn:
                await conn.execute(text(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))
        finally:
            await engine.dispose()
