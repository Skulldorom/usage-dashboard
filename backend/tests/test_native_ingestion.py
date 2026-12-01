"""Regression tests for provider-native bucket identities and corrections."""

from datetime import UTC, datetime, timedelta, timezone

import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.analytics.native_ingestion import upsert_native_observations
from app.models import ProviderConfig, UsageObservation
from db_fixtures import fixture_engine

_BUCKET = datetime(2026, 11, 1, tzinfo=UTC)


def bucket(**overrides):
    return {"metric": "credits_used", "value": 12, "unit": "credits", "observed_at": _BUCKET, **overrides}


@pytest_asyncio.fixture
async def ingestion(tmp_path):
    async with fixture_engine(f"sqlite+aiosqlite:///{tmp_path / 'native.db'}") as engine:
        Session = async_sessionmaker(engine, expire_on_commit=False)
        async with Session() as session:
            config = ProviderConfig(provider="firecrawl", label="main", encrypted_api_key="test")
            session.add(config)
            await session.commit()
            yield session, config


@pytest.mark.asyncio
async def test_native_batch_identity_excludes_bounds_and_coalesces_dimensions(ingestion):
    session, config = ingestion
    start = _BUCKET - timedelta(hours=1)
    end = _BUCKET + timedelta(hours=1)
    await upsert_native_observations(
        session,
        config,
        [
            bucket(window_start=start, window_end=end),
            bucket(
                observed_at=_BUCKET.astimezone(timezone(timedelta(hours=-4))),
                model="",
                provider_mapping="",
                profile="",
                window_start=_BUCKET,
                window_end=end + timedelta(hours=1),
            ),
            bucket(observed_at=_BUCKET.replace(tzinfo=None), window_start=start, window_end=end),
        ],
    )
    await session.commit()
    row = (await session.scalars(select(UsageObservation))).one()
    assert row.observed_at.replace(tzinfo=UTC) == _BUCKET
    assert row.value == 12
    assert row.window_start is None and row.window_end is None


@pytest.mark.asyncio
@pytest.mark.parametrize("reverse", [False, True])
async def test_conflicting_native_batch_preserves_prior_fact_and_leaves_new_gap(ingestion, caplog, reverse):
    session, config = ingestion
    await upsert_native_observations(session, config, [bucket(value=5)])
    await session.commit()
    original_id = await session.scalar(select(UsageObservation.id))
    later = _BUCKET + timedelta(days=1)
    entries = [bucket(), bucket(value=9), bucket(observed_at=later), bucket(observed_at=later, unit="USD")]
    await upsert_native_observations(session, config, entries[::-1] if reverse else entries)
    await session.commit()
    row = (await session.scalars(select(UsageObservation))).one()
    assert (row.id, row.value, row.unit) == (original_id, 5, "credits")
    assert "Skipped 2 conflicting native observation identities" in caplog.text

    await upsert_native_observations(session, config, [bucket(value=0), bucket(observed_at=later)])
    await session.commit()
    values = (
        await session.execute(select(UsageObservation.id, UsageObservation.value).order_by(UsageObservation.id))
    ).all()
    assert values[0] == (original_id, 0)
    assert len(values) == 2 and values[1].value == 12


@pytest.mark.asyncio
async def test_native_identity_preserves_dimensions_sources_providers_and_revisions(ingestion):
    session, config = ingestion
    # A revision-1 poll must correct the legacy NULL revision row in place.
    legacy = UsageObservation(
        provider_config_id=config.id, provider=config.provider, source="native", kind="delta", **bucket(value=3)
    )
    hermes = UsageObservation(provider=config.provider, source="hermes", kind="delta", **bucket(value=99))
    other = ProviderConfig(provider="firecrawl", label="other", encrypted_api_key="test")
    session.add_all([legacy, hermes, other])
    await session.commit()
    legacy_id = legacy.id
    dataset = [
        bucket(value=10),
        bucket(model="model", value=20),
        bucket(profile="profile", value=30),
        bucket(provider_mapping="mapping", value=40),
        bucket(source="native_grouped", value=50),
    ]
    await upsert_native_observations(session, config, dataset)
    await upsert_native_observations(session, other, [bucket(value=60)])
    await session.commit()
    config.usage_revision = 2
    await upsert_native_observations(session, config, [bucket(value=70)])
    await session.commit()
    session.expire_all()
    rows = (await session.scalars(select(UsageObservation))).all()
    by_value = {row.value: row for row in rows}
    assert len(rows) == len(by_value) == 8
    assert (by_value[10].id, by_value[10].config_revision) == (legacy_id, None)
    assert by_value[20].model == "model"
    assert by_value[30].profile == "profile"
    assert by_value[40].provider_mapping == "mapping"
    assert by_value[50].source == "native_grouped"
    assert by_value[60].provider_config_id != by_value[10].provider_config_id
    assert by_value[70].config_revision == 2
    assert by_value[99].source == "hermes"
