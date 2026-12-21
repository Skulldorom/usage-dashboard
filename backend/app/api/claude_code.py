"""Claude Code collector: credential management and write-only ingestion.

The ingestion credential is not an API token or admin session. It is accepted by
``POST /ingest/claude-code`` only, and the provider it writes to is derived from
the credential itself, so it can neither read anything nor reach another provider.
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections import OrderedDict, deque
from dataclasses import asdict
from datetime import UTC, datetime
from secrets import token_hex, token_urlsafe
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes import _lock_config_for_update
from app.core.auth import bearer_scheme, require_admin_auth
from app.database import get_session
from app.models import ClaudeCodeCollector, ProviderConfig, UsageObservation, UsageSnapshot
from app.providers.claude_code import (
    PROVIDER_ID,
    as_utc,
    collector_view,
    merge_reading,
    validate_window,
    window_metrics,
    window_summary,
)
from app.t3code.importer import DIRECT

router = APIRouter()

TOKEN_PREFIX = "udc_"
MAX_BODY_BYTES = 16 * 1024
MAX_SNAPSHOTS = 20
MAX_CLOCK_SKEW_SECONDS = 300
MAX_SNAPSHOT_AGE_SECONDS = 48 * 3600
RATE_LIMIT_REQUESTS = 30
RATE_LIMIT_WINDOW_SECONDS = 60
_RATE_LIMIT_KEYS = 1024
# In-process, like the poll lock: the shipped deployment runs one worker.
_request_times: OrderedDict[str, deque[float]] = OrderedDict()

_WINDOW_FIELDS = {"five_hour": "five_hour", "seven_day": "weekly"}
Epoch = Annotated[int, Field(gt=0, lt=2**40)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Window(_Strict):
    # Values stay loose so one bad window is rejected without its sibling;
    # ``validate_window`` enforces type, range and reset. Unknown keys fail here.
    used_percentage: Any = None
    resets_at: Any = None


class _Snapshot(_Strict):
    captured_at: Epoch
    five_hour: _Window | None = None
    seven_day: _Window | None = None

    @model_validator(mode="after")
    def _has_window(self):
        if self.five_hour is None and self.seven_day is None:
            raise ValueError("a snapshot needs at least one window")
        return self


class _Payload(_Strict):
    protocol: Literal[1]
    collector_version: str = Field(pattern=r"^[0-9]{1,4}(\.[0-9]{1,4}){1,3}$")
    sent_at: Epoch
    # Quota epoch all snapshots were captured under; null before first contact.
    epoch: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    last_payload_at: Epoch | None = None
    # True while the newest CLI payload carried quota fields the collector
    # could not validate, so schema drift is visible without sending raw input.
    invalid: bool = False
    snapshots: list[_Snapshot] = Field(default_factory=list, max_length=MAX_SNAPSHOTS)


class IngestResult(BaseModel):
    status: Literal["ok"] = "ok"
    changed: int = 0
    unchanged: int = 0
    ignored: int = 0
    rejected: int = 0
    conflicting: int = 0
    discarded: int = 0
    # The collector labels new readings with ``epoch``. The age, not a time,
    # tells it when the last reset was, so the two clocks are never compared.
    epoch: str
    reset_age_seconds: float | None = None


class CollectorRead(BaseModel):
    config_id: int
    token_prefix: str | None = None
    token_created_at: datetime | None = None
    token_revoked_at: datetime | None = None
    collector: dict


class CollectorTokenCreated(CollectorRead):
    token: str


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _rate_limited(key: str) -> bool:
    now = time.monotonic()
    times = _request_times.setdefault(key, deque())
    _request_times.move_to_end(key)
    while len(_request_times) > _RATE_LIMIT_KEYS:
        _request_times.popitem(last=False)
    while times and times[0] <= now - RATE_LIMIT_WINDOW_SECONDS:
        times.popleft()
    if len(times) >= RATE_LIMIT_REQUESTS:
        return True
    times.append(now)
    return False


async def _read_body(request: Request) -> bytes:
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_BODY_BYTES:
            raise HTTPException(status_code=413, detail="payload_too_large")
    return bytes(body)


def _unique_object(pairs: list[tuple[str, Any]]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate key")
    return result


def _reject_constant(value: str):
    raise ValueError("non-finite number")


def _finite(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("non-finite number")
    return number


def _parse_payload(body: bytes) -> _Payload | None:
    try:
        data = json.loads(body, object_pairs_hook=_unique_object, parse_constant=_reject_constant, parse_float=_finite)
        return _Payload.model_validate(data)
    except (ValidationError, ValueError, RecursionError):
        # Never echo input: it came from a client machine.
        return None


def _unauthorized() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid collector credential",
        headers={"WWW-Authenticate": "Bearer"},
    )


async def _locked_collector(session: AsyncSession, token_hash: str) -> tuple[ProviderConfig, ClaudeCodeCollector]:
    config_id = await session.scalar(
        select(ClaudeCodeCollector.provider_config_id).where(ClaudeCodeCollector.token_hash == token_hash)
    )
    if config_id is None:
        raise _unauthorized()
    # The config row lock serializes deliveries, rotation, revocation and
    # deletion, so re-read the credential after acquiring it.
    config = await _lock_config_for_update(session, config_id)
    collector = await session.get(ClaudeCodeCollector, config_id, populate_existing=True)
    if config is None or config.provider != PROVIDER_ID or collector is None or collector.token_hash != token_hash:
        raise _unauthorized()
    if not config.is_enabled:
        raise HTTPException(status_code=403, detail="provider_disabled")
    if config.source != DIRECT:
        raise HTTPException(status_code=403, detail="other_source_active")
    return config, collector


def _start_epoch(collector: ClaudeCodeCollector) -> None:
    collector.quota_epoch = token_hex(16)


def clear_collector_quota(collector: ClaudeCodeCollector) -> None:
    """Discard quota and invalidate queued readings under the provider lock."""
    _start_epoch(collector)
    collector.quota_reset_at = datetime.now(UTC)
    collector.windows = {}
    collector.last_changed_at = collector.last_delivery_at = None
    collector.last_error = collector.last_error_at = None


def _latest(current: datetime | None, candidate: float | None) -> datetime | None:
    current = as_utc(current)
    if candidate is None:
        return current
    value = datetime.fromtimestamp(candidate, UTC)
    return value if current is None else max(current, value)


def _record_history(session: AsyncSession, config: ProviderConfig, windows: dict[str, dict], record: list[str]) -> None:
    # Only windows that moved: adding the other would date it as freshly seen.
    moved = {name: windows[name] for name in record}
    observed = datetime.fromtimestamp(max(window["changed_at"] for window in moved.values()), UTC)
    metrics = [asdict(metric) for metric in window_metrics(moved, observed)]
    session.add(
        UsageSnapshot(
            provider_config_id=config.id,
            provider=config.provider,
            config_revision=config.usage_revision,
            status="healthy",
            summary=window_summary(moved, observed),
            metrics=metrics,
            raw={},
            checked_at=observed,
        )
    )
    for name in record:
        session.add(
            UsageObservation(
                provider_config_id=config.id,
                provider=config.provider,
                config_revision=config.usage_revision,
                metric=f"{name}_used_percent",
                value=moved[name]["used"],
                unit="%",
                kind="point",
                source="snapshot",
                observed_at=datetime.fromtimestamp(moved[name]["changed_at"], UTC),
                reset_at=datetime.fromtimestamp(moved[name]["resets_at"], UTC),
            )
        )


@router.post("/ingest/claude-code", response_model=IngestResult)
async def ingest_claude_code(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    session: AsyncSession = Depends(get_session),
):
    if credentials is None or not credentials.credentials.startswith(TOKEN_PREFIX):
        raise _unauthorized()
    token_hash = _hash(credentials.credentials)
    if _rate_limited(token_hash):
        raise HTTPException(
            status_code=429, detail="rate_limited", headers={"Retry-After": str(RATE_LIMIT_WINDOW_SECONDS)}
        )
    body = await _read_body(request)
    payload = _parse_payload(body)
    now = datetime.now(UTC)
    config, collector = await _locked_collector(session, token_hash)

    problem = None
    if payload is None:
        problem = "invalid_payload"
    elif abs(payload.sent_at - now.timestamp()) > MAX_CLOCK_SKEW_SECONDS:
        # Also bounds how long a captured request could be replayed.
        problem = "clock_skew"
    if problem:
        collector.last_error, collector.last_error_at = problem, now
        await session.commit()
        raise HTTPException(status_code=422, detail=problem)

    if collector.quota_epoch is None:
        _start_epoch(collector)
    reset_at = as_utc(collector.quota_reset_at)
    result = IngestResult(
        epoch=collector.quota_epoch,
        reset_age_seconds=max((now - reset_at).total_seconds(), 0.0) if reset_at else None,
    )
    collector.collector_version = payload.collector_version
    collector.last_heartbeat_at = now
    if payload.epoch != collector.quota_epoch:
        # Captured before the last reset, or by a collector that has not heard of
        # it yet. Nothing in this request describes the current quota.
        result.discarded = len(payload.snapshots)
        await session.commit()
        return result

    windows = dict(collector.windows or {})
    invalid = False
    usable = False
    for snapshot in sorted(payload.snapshots, key=lambda item: item.captured_at):
        captured = snapshot.captured_at
        if not payload.sent_at - MAX_SNAPSHOT_AGE_SECONDS <= captured <= payload.sent_at + 1:
            result.rejected += 1
            continue
        reading = {}
        for field, name in _WINDOW_FIELDS.items():
            window = getattr(snapshot, field)
            if window is None:
                continue
            value = validate_window(name, window.model_dump(), captured)
            if value is None:
                invalid = True
                result.rejected += 1
            else:
                reading[name] = value
        if not reading:
            continue
        usable = True
        windows, outcomes, record = merge_reading(windows, reading, captured)
        for outcome in outcomes.values():
            if outcome in {"new_window", "advanced"}:
                result.changed += 1
                collector.last_changed_at = _latest(collector.last_changed_at, captured)
            elif outcome == "unchanged":
                result.unchanged += 1
            elif outcome == "conflict":
                result.conflicting += 1
            else:
                result.ignored += 1
        if record:
            _record_history(session, config, windows, record)

    collector.windows = windows
    if payload.last_payload_at is not None:
        collector.last_payload_at = _latest(collector.last_payload_at, min(payload.last_payload_at, now.timestamp()))
    if usable:
        collector.last_delivery_at = now
    if invalid or payload.invalid:
        collector.last_error, collector.last_error_at = "invalid_quota_data", now
    elif usable or collector.last_error != "invalid_quota_data":
        collector.last_error = collector.last_error_at = None
    await session.commit()
    return result


async def _claude_config(session: AsyncSession, config_id: int) -> tuple[ProviderConfig, ClaudeCodeCollector | None]:
    config = await _lock_config_for_update(session, config_id)
    if config is None or config.provider != PROVIDER_ID:
        raise HTTPException(status_code=404, detail="Claude Code provider config not found")
    return config, await session.get(ClaudeCodeCollector, config_id, populate_existing=True)


def _read(config_id: int, collector: ClaudeCodeCollector | None) -> dict:
    return {
        "config_id": config_id,
        "token_prefix": collector.token_prefix if collector else None,
        "token_created_at": as_utc(collector.token_created_at) if collector else None,
        "token_revoked_at": as_utc(collector.token_revoked_at) if collector else None,
        "collector": collector_view(collector),
    }


@router.get("/configs/{config_id}/collector", response_model=CollectorRead, dependencies=[Depends(require_admin_auth)])
async def read_collector(config_id: int, session: AsyncSession = Depends(get_session)):
    config = await session.get(ProviderConfig, config_id)
    if config is None or config.provider != PROVIDER_ID:
        raise HTTPException(status_code=404, detail="Claude Code provider config not found")
    return _read(config_id, await session.get(ClaudeCodeCollector, config_id))


@router.post(
    "/configs/{config_id}/collector/token",
    response_model=CollectorTokenCreated,
    status_code=status.HTTP_201_CREATED,
    dependencies=[Depends(require_admin_auth)],
)
async def issue_collector_token(config_id: int, response: Response, session: AsyncSession = Depends(get_session)):
    """Issue or rotate the credential. A previous one stops working immediately."""
    _, collector = await _claude_config(session, config_id)
    if collector is None:
        collector = ClaudeCodeCollector(provider_config_id=config_id, windows={})
        _start_epoch(collector)
        session.add(collector)
    token = f"{TOKEN_PREFIX}{token_urlsafe(32)}"
    collector.token_hash = _hash(token)
    collector.token_prefix = token[:12]
    collector.token_created_at = datetime.now(UTC)
    collector.token_revoked_at = None
    # Connectivity must be proven again with the new credential.
    collector.last_heartbeat_at = None
    collector.last_error = collector.last_error_at = None
    await session.commit()
    response.headers["Cache-Control"] = "no-store"
    return {**_read(config_id, collector), "token": token}


@router.delete(
    "/configs/{config_id}/collector/token",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_admin_auth)],
)
async def revoke_collector_token(config_id: int, session: AsyncSession = Depends(get_session)):
    _, collector = await _claude_config(session, config_id)
    if collector is not None and collector.token_hash is not None:
        collector.token_hash = None
        collector.token_revoked_at = datetime.now(UTC)
    await session.commit()


@router.post(
    "/configs/{config_id}/collector/reset",
    response_model=CollectorRead,
    dependencies=[Depends(require_admin_auth)],
)
async def reset_collector_state(config_id: int, session: AsyncSession = Depends(get_session)):
    """Forget the merged quota, for example after switching Claude account or plan.

    The config row lock orders this against deliveries: one that commits first
    is cleared here and stays in the old revision; one that comes later carries
    the old epoch and is discarded. Earlier history keeps its usage revision.
    """
    config, collector = await _claude_config(session, config_id)
    if collector is not None:
        clear_collector_quota(collector)
    config.usage_revision = (config.usage_revision or 1) + 1
    await session.commit()
    return _read(config_id, collector)
