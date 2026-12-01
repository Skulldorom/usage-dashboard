"""Persist provider-native buckets using the native observation identity index."""

import logging
from dataclasses import replace
from datetime import UTC, datetime

from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.analytics.normalizer import normalize_native
from app.models import NATIVE_OBSERVATION_IDENTITY_INDEX, ProviderConfig, UsageObservation

_logger = logging.getLogger(__name__)
_CORRECTION_FIELDS = ("value", "unit", "kind", "reset_at")
_BATCH_SIZE = 50  # Keep multi-row inserts below SQLite's historical 999-parameter limit.


def _utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value.astimezone(UTC) if value.tzinfo is not None else value.replace(tzinfo=UTC)


def _observation_key(row: dict) -> tuple:
    """Match the index's column order and COALESCE expressions, not window bounds."""
    revision = row["config_revision"]
    return (
        row["provider_config_id"],
        1 if revision is None else revision,
        row["source"],
        row["metric"],
        row["observed_at"],
        row["model"] or "",
        row["provider_mapping"] or "",
        row["profile"] or "",
    )


async def upsert_native_observations(session: AsyncSession, config: ProviderConfig, native: list[dict]) -> None:
    by_key = {}
    ambiguous = set()
    for obs in normalize_native(native):
        if obs.source not in ("native", "native_grouped"):
            raise ValueError("Provider history must use a native observation source")
        row = replace(
            obs,
            observed_at=_utc(obs.observed_at),
            reset_at=_utc(obs.reset_at),
            window_start=_utc(obs.window_start),
            window_end=_utc(obs.window_end),
            model=obs.model or None,
            provider_mapping=obs.provider_mapping or None,
            profile=obs.profile or None,
        ).to_dict()
        row.update(provider_config_id=config.id, provider=config.provider, config_revision=config.usage_revision)
        key = _observation_key(row)
        first = by_key.setdefault(key, row)
        if any(first[field] != row[field] for field in _CORRECTION_FIELDS):
            # Adapters do not expose per-bucket correction priority. Preserve a
            # prior fact (or leave a gap) rather than guessing which copy is true.
            ambiguous.add(key)
        for field in ("window_start", "window_end"):
            if first[field] != row[field]:
                # The value agrees, but this batch cannot establish this bound.
                first[field] = None

    if ambiguous:
        _logger.warning(
            "Skipped %d conflicting native observation identities for provider config %d revision %d",
            len(ambiguous),
            config.id,
            config.usage_revision,
        )
    # Lock overlapping rows in the same order across sessions, regardless of
    # provider response order. PostgreSQL also requires one row per key per insert.
    rows = [by_key[key] for key in sorted(by_key.keys() - ambiguous)]
    if not rows:
        return
    dialect = session.get_bind().dialect.name
    insert = {"postgresql": pg_insert, "sqlite": sqlite_insert}[dialect]
    index = NATIVE_OBSERVATION_IDENTITY_INDEX
    for offset in range(0, len(rows), _BATCH_SIZE):
        statement = insert(UsageObservation.__table__).values(rows[offset : offset + _BATCH_SIZE])
        await session.execute(
            statement.on_conflict_do_update(
                index_elements=index.expressions,
                index_where=index.dialect_options[dialect]["where"],
                set_={field: statement.excluded[field] for field in _CORRECTION_FIELDS},
            )
        )
