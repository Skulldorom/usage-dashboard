"""PostgreSQL-only migration regressions run after Alembic reaches head."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import delete, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.analytics.native_ingestion import upsert_native_observations
from app.api.routes import _ingest_observations
from app.core.config import settings
from app.core.crypto import CryptoService
from app.models import ProviderConfig, UsageObservation, UsageSnapshot
from app.providers.codex import CodexCredentials

pytestmark = pytest.mark.skipif(
    os.getenv("POSTGRES_MIGRATION_TEST") != "1",
    reason="requires a PostgreSQL database migrated to head",
)


@pytest.mark.asyncio
async def test_concurrent_native_ingestion_on_migrated_index():
    engine = create_async_engine(os.environ["DATABASE_URL"])
    Session = async_sessionmaker(engine, expire_on_commit=False)
    label = f"native-concurrency-{uuid4().hex}"
    batch = [{"metric": "credits_used", "value": 12, "observed_at": datetime(2026, 11, 1, tzinfo=UTC)}]
    try:
        async with Session.begin() as setup:
            setup.add(ProviderConfig(provider="firecrawl", label=label, encrypted_api_key="test"))

        async with Session() as first, Session() as second, engine.connect() as observer:
            first_config = await first.scalar(select(ProviderConfig).where(ProviderConfig.label == label))
            second_config = await second.get(ProviderConfig, first_config.id)
            first_pid = await first.scalar(text("SELECT pg_backend_pid()"))
            second_pid = await second.scalar(text("SELECT pg_backend_pid()"))
            assert first_pid != second_pid
            await upsert_native_observations(first, first_config, batch * 2)
            snapshot = UsageSnapshot(status="healthy", metrics=[], raw={})
            # Start the second worker while the first insert is still uncommitted.
            async with asyncio.timeout(10), asyncio.TaskGroup() as tasks:
                tasks.create_task(_ingest_observations(second, second_config, snapshot, batch * 2))
                while not await observer.scalar(
                    text("SELECT :first = ANY(pg_blocking_pids(:second))"), {"first": first_pid, "second": second_pid}
                ):
                    await asyncio.sleep(0.01)
                await first.commit()

            rows = (
                await observer.execute(
                    select(UsageObservation.source, UsageObservation.value).where(
                        UsageObservation.provider_config_id == first_config.id
                    )
                )
            ).all()
            assert rows == [("native", 12)]
    finally:
        try:
            async with Session.begin() as cleanup:
                await cleanup.execute(delete(ProviderConfig).where(ProviderConfig.label == label))
        finally:
            await engine.dispose()


@pytest.mark.asyncio
async def test_session_id_text_round_trip_after_migration():
    session_id = "hermes:company:" + "x" * 140
    engine = create_async_engine(os.environ["DATABASE_URL"])
    try:
        async with engine.begin() as connection:
            column_type = await connection.scalar(
                text(
                    "SELECT data_type FROM information_schema.columns WHERE table_name = 'usage_observations' AND column_name = 'session_id'"
                )
            )
            stored_session_id = await connection.scalar(
                text(
                    """
                    INSERT INTO usage_observations
                        (provider, metric, value, kind, source, observed_at, session_id)
                    VALUES
                        ('anthropic', 'input_tokens', 1, 'delta', 'hermes', now(), :session_id)
                    RETURNING session_id
                    """
                ),
                {"session_id": session_id},
            )
    finally:
        await engine.dispose()

    assert column_type == "text"
    assert stored_session_id == session_id
    assert len(stored_session_id) > 128


@pytest.mark.asyncio
async def test_migrated_snapshot_fk_and_rollback():
    engine = create_async_engine(os.environ["DATABASE_URL"])
    try:
        async with engine.connect() as connection:
            transaction = await connection.begin()
            config_id = await connection.scalar(
                text(
                    "INSERT INTO provider_configs (provider, label, encrypted_api_key, extra, "
                    "alert_thresholds, is_enabled, is_visible, display_order) VALUES "
                    "('firecrawl', 'migration-transaction-test', 'synthetic', '{}', '[]', true, true, 0) RETURNING id"
                )
            )
            with pytest.raises(IntegrityError) as exc:
                async with connection.begin_nested():
                    await connection.execute(
                        text(
                            "INSERT INTO usage_snapshots (provider_config_id, provider, status, summary, metrics, raw) "
                            "VALUES (-1, 'firecrawl', 'healthy', 'synthetic', '[]', '{}')"
                        )
                    )
            assert exc.value.orig.sqlstate == "23503"
            await transaction.rollback()
            assert (
                await connection.scalar(text("SELECT id FROM provider_configs WHERE id = :id"), {"id": config_id})
                is None
            )
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_codex_legacy_ownership_quarantines_duplicates_without_rewriting_configs():
    path = Path(__file__).resolve().parents[1] / "alembic/versions/0017_codex_refresh_ownership.py"
    spec = importlib.util.spec_from_file_location("codex_ownership_migration", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    crypto = CryptoService(settings.encryption_key)
    engine = create_async_engine(os.environ["DATABASE_URL"], hide_parameters=True)
    try:
        async with engine.connect() as connection:
            tx = await connection.begin()

            # Exercise the real backfill on legacy rows. Roll back DDL and rows
            # together so the shared migration test database stays at head.
            def run(sync_connection, operation):
                with Operations.context(MigrationContext.configure(sync_connection)):
                    operation()

            await connection.run_sync(run, migration.downgrade)
            encrypted_before = {}
            for idx, token in enumerate(("duplicate-fixture", "duplicate-fixture", "unique-fixture", None)):
                encrypted = (
                    crypto.encrypt(CodexCredentials("access-fixture", token).to_secret_json()) if token else "invalid"
                )
                config_id = await connection.scalar(
                    text(
                        "INSERT INTO provider_configs (provider, label, encrypted_api_key, extra, alert_thresholds, "
                        "is_enabled, is_visible, display_order) VALUES "
                        "('codex', :label, :encrypted, '{}', '[]', true, true, 0) RETURNING id"
                    ),
                    {"label": f"migration-codex-{idx}", "encrypted": encrypted},
                )
                encrypted_before[config_id] = encrypted
            await connection.run_sync(run, migration.upgrade)
            owners = dict(
                (await connection.execute(text("SELECT fingerprint, config_id FROM codex_refresh_ownership"))).all()
            )
            assert owners[crypto.codex_refresh_fingerprint("duplicate-fixture")] is None
            assert owners[crypto.codex_refresh_fingerprint("unique-fixture")] == list(encrypted_before)[2]
            after = await connection.execute(
                text("SELECT id, encrypted_api_key FROM provider_configs WHERE label LIKE 'migration-codex-%'")
            )
            assert dict(after.all()) == encrypted_before
            await tx.rollback()
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_legacy_admin_sessions_move_to_their_table():
    path = Path(__file__).resolve().parents[1] / "alembic/versions/0023_admin_sessions.py"
    spec = importlib.util.spec_from_file_location("admin_sessions_migration", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = create_async_engine(os.environ["DATABASE_URL"], hide_parameters=True)
    try:
        async with engine.connect() as connection:
            tx = await connection.begin()

            def run(sync_connection, operation):
                with Operations.context(MigrationContext.configure(sync_connection)):
                    operation()

            await connection.run_sync(run, migration.downgrade)
            await connection.execute(text("DELETE FROM admin_credentials"))
            ends = datetime(2999, 1, 1, 10, tzinfo=UTC)
            legacy = [
                {"token_hash": "a" * 64, "expires_at": ends.isoformat()},
                {"token_hash": "b" * 64, "expires_at": "2020-01-01T00:00:00+00:00"},
                {"token_hash": "c" * 64, "expires_at": "never"},
            ]
            await connection.execute(
                text("INSERT INTO admin_credentials (password_hash, session_tokens) VALUES ('test-only', :tokens)"),
                {"tokens": json.dumps(legacy)},
            )
            await connection.run_sync(run, migration.upgrade)
            rows = await connection.execute(
                text("SELECT token_hash, expires_at, absolute_expires_at FROM admin_sessions")
            )
            assert rows.all() == [("a" * 64, ends, ends)]
            assert await connection.scalar(text("SELECT session_tokens::text FROM admin_credentials")) == "[]"
            await tx.rollback()
    finally:
        await engine.dispose()
