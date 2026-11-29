"""Run ordinary database fixtures on SQLite or a disposable PostgreSQL schema."""

import os
from contextlib import asynccontextmanager
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from app.models import Base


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
