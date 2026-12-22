"""Claude Code provider: ingestion, merging, freshness and every read surface.

All payloads are synthetic. Nothing here reaches Anthropic.
"""

import asyncio
import json
import logging
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.api import claude_code as ingest_api
from app.api import routes
from app.core.auth import _hash_secret
from app.core.config import settings
from app.database import get_session
from app.main import app
from app.models import AdminCredential, ClaudeCodeCollector, ProviderConfig, UsageObservation, UsageSnapshot
from app.providers import claude_code
from app.providers.registry import ADAPTERS
from db_fixtures import fixture_engine

ADMIN = {"Authorization": "Bearer test-admin-session-token-123"}
INGEST = "/api/v1/ingest/claude-code"
HOUR = 3600


@pytest_asyncio.fixture(autouse=True)
async def db(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "homepage_allowed_hosts_raw", "")
    monkeypatch.setattr(settings, "snapshot_retention_days", 90)
    ingest_api._request_times.clear()
    async with fixture_engine(f"sqlite+aiosqlite:///{tmp_path / 'fixture.db'}") as engine:
        Session = async_sessionmaker(engine, expire_on_commit=False)
        async with Session() as session:
            token = {"token_hash": _hash_secret("test-admin-session-token-123"), "expires_at": "2999-01-01T00:00:00Z"}
            session.add(AdminCredential(password_hash="test-only", session_tokens=[token]))
            await session.commit()

        async def override_session():
            async with Session() as session:
                yield session

        app.dependency_overrides[get_session] = override_session
        monkeypatch.setattr(routes, "engine", engine)
        monkeypatch.setattr(routes, "_auto_poll_lock", asyncio.Lock())
        try:
            yield Session
        finally:
            await routes.wait_initial_polls()
            app.dependency_overrides.clear()


@pytest_asyncio.fixture
async def client():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", headers=ADMIN) as value:
        yield value


async def create(client, **fields):
    response = await client.post("/api/v1/configs", json={"provider": "claude_code", **fields})
    assert response.status_code == 201, response.text
    return response.json()["id"]


async def issue(client, config_id):
    response = await client.post(f"/api/v1/configs/{config_id}/collector/token")
    assert response.status_code == 201
    return response.json()["token"]


async def connect(client, **fields):
    config_id = await create(client, **fields)
    return config_id, await issue(client, config_id)


def window(used, resets_in=2 * HOUR, now=None):
    return {"used_percentage": used, "resets_at": int((now or time.time()) + resets_in)}


def snapshot(five=None, week=None, age=0):
    entry = {"captured_at": int(time.time() - age)}
    if five is not None:
        entry["five_hour"] = five
    if week is not None:
        entry["seven_day"] = week
    return entry


def payload(*snapshots, **fields):
    return {
        "protocol": 1,
        "collector_version": "1.0.0",
        "sent_at": int(time.time()),
        "snapshots": list(snapshots),
        **fields,
    }


async def current_epoch(token):
    async for session in app.dependency_overrides[get_session]():
        query = select(ClaudeCodeCollector.quota_epoch).where(ClaudeCodeCollector.token_hash == ingest_api._hash(token))
        return await session.scalar(query)


async def send(client, token, body):
    """Deliver like a collector that knows the current epoch, unless one is given."""
    if isinstance(body, dict) and "epoch" not in body:
        body = {**body, "epoch": await current_epoch(token)}
    content = body if isinstance(body, (bytes, str)) else json.dumps(body)
    return await client.post(INGEST, content=content, headers={"Authorization": f"Bearer {token}"})


async def usage(client, config_id):
    rows = (await client.get("/api/v1/usage")).json()
    return next(row for row in rows if row["config"]["id"] == config_id)


def metrics_of(row):
    return {metric["label"]: metric["value"] for metric in row["latest"]["metrics"]}


async def edit_collector(db, config_id, **values):
    async with db() as session:
        collector = await session.get(ClaudeCodeCollector, config_id)
        for key, value in values.items():
            setattr(collector, key, value)
        await session.commit()


async def count(db, model):
    async with db() as session:
        return await session.scalar(select(func.count()).select_from(model))


# --- registration and configuration -------------------------------------------------


def test_registration_and_metric_contract():
    adapter = ADAPTERS["claude_code"]
    assert adapter.name == "Claude Code"
    assert set(adapter.analytics["metrics"]) == {"five_hour_used_percent", "weekly_used_percent"}
    assert {item["metric"] for item in adapter.alert_metrics} <= set(adapter.metric_names)
    assert ADAPTERS["anthropic"].name != adapter.name
    for name, other in ADAPTERS.items():
        if name != "claude_code":
            specs = (getattr(other, "analytics", None) or {}).get("metrics", {})
            assert not any(spec.get("expires_at_reset") for spec in specs.values())


@pytest.mark.parametrize(
    "extra",
    [{"api_key": "sk-ant-fake"}, {"base_url": "https://api.example.com"}, {"extra": {"token": "x"}}],
)
@pytest.mark.asyncio
async def test_config_never_accepts_credentials_or_endpoints(client, db, extra):
    response = await client.post("/api/v1/configs", json={"provider": "claude_code", **extra})
    assert response.status_code == 422
    assert await count(db, ProviderConfig) == 0
    config_id = await create(client)
    assert (await client.patch(f"/api/v1/configs/{config_id}", json=extra)).status_code == 422


@pytest.mark.asyncio
async def test_other_providers_still_require_a_key(client):
    assert (await client.post("/api/v1/configs", json={"provider": "anthropic"})).status_code == 422


@pytest.mark.asyncio
async def test_connection_test_explains_the_collector_and_sends_nothing(client, monkeypatch):
    def no_network(*args, **kwargs):
        raise AssertionError("no outbound request is allowed")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", no_network)
    config_id = await create(client)
    response = await client.post("/api/v1/configs/test", json={"provider": "claude_code"})
    assert "collector" in response.text
    assert (await client.post(f"/api/v1/configs/{config_id}/poll")).status_code == 200
    assert (await client.post("/api/v1/poll")).status_code == 200


# --- ingestion ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_valid_delivery_reaches_every_surface(client, db):
    config_id, token = await connect(client)
    body = payload(snapshot(window(23.5), window(41, 3 * 24 * HOUR)), last_payload_at=int(time.time()))
    response = await send(client, token, body)
    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "changed": 2,
        "unchanged": 0,
        "ignored": 0,
        "rejected": 0,
        "conflicting": 0,
        "discarded": 0,
        "epoch": await current_epoch(token),
        "reset_age_seconds": None,
    }

    row = await usage(client, config_id)
    values = metrics_of(row)
    assert values["five_hour_used_percent"] == 23.5
    assert values["five_hour_remaining_percent"] == 76.5
    assert values["weekly_remaining_percent"] == 59
    assert row["latest"]["status"] == "healthy"
    assert row["health"]["status"] == "healthy"

    view = (await client.get(f"/api/v1/configs/{config_id}/collector")).json()["collector"]
    assert view["state"] == "connected"
    assert view["upstream_observed_at"] is None
    assert view["last_payload_at"] and view["last_delivery_at"] and view["last_heartbeat_at"]

    homepage = (await client.get("/api/v1/homepage")).json()
    (entry,) = homepage["list"]
    assert (entry["label"], entry["value"]) == (
        "Claude Code",
        "5-Hour Usage Limit 77% left • Weekly Usage Limit 59% left",
    )
    assert token not in json.dumps([row, homepage, view])


@pytest.mark.asyncio
async def test_genuine_zero_is_kept_and_missing_windows_are_not_zero(client):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(week=window(0, 24 * HOUR))))
    row = await usage(client, config_id)
    values = metrics_of(row)
    assert values["weekly_used_percent"] == 0
    assert not any(label.startswith("five_hour") for label in values)
    assert row["latest"]["raw"]["collector"]["windows"]["five_hour"]["status"] == "unavailable"

    await send(client, token, payload(snapshot(five=window(12))))
    values = metrics_of(await usage(client, config_id))
    assert (values["weekly_used_percent"], values["five_hour_used_percent"]) == (0, 12)


@pytest.mark.parametrize(
    "bad",
    [
        {"used_percentage": -1},
        {"used_percentage": 100.1},
        {"used_percentage": "20"},
        {"used_percentage": True},
        {"used_percentage": None},
        {"resets_at": "soon"},
        {"resets_at": None},
        {"resets_at": 1.5},
        {"resets_at": 1},
        {"resets_at": 4102444800},
    ],
)
@pytest.mark.asyncio
async def test_one_invalid_window_does_not_affect_its_sibling(client, bad):
    config_id, token = await connect(client)
    response = await send(client, token, payload(snapshot({**window(10), **bad}, window(30, 24 * HOUR))))
    assert response.json()["rejected"] == 1
    values = metrics_of(await usage(client, config_id))
    assert values["weekly_used_percent"] == 30
    assert "five_hour_used_percent" not in values


@pytest.mark.asyncio
async def test_only_invalid_data_is_reported_as_invalid(client):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(window(500))))
    row = await usage(client, config_id)
    assert row["latest"]["raw"]["collector"]["state"] == "invalid_data"
    assert row["latest"]["metrics"] == []


@pytest.mark.parametrize(
    "change",
    [
        {"cwd": "/home/someone/secret-project"},
        {"session_id": "abc"},
        {"protocol": 2},
        {"collector_version": "<script>"},
        {"snapshots": [{"captured_at": 1, "five_hour": {"used_percentage": 1, "resets_at": 2, "email": "x"}}]},
        {"snapshots": [{"captured_at": 1}]},
        {"snapshots": [{"captured_at": 1, "five_hour": {}, "model": "opus"}]},
        {"snapshots": [{"captured_at": 1, "five_hour": {}}] * 21},
    ],
)
@pytest.mark.asyncio
async def test_unexpected_fields_are_refused_without_echo(client, db, change):
    _, token = await connect(client)
    response = await send(client, token, {**payload(), **change})
    assert response.status_code == 422
    assert response.json() == {"detail": "invalid_payload"}
    assert await count(db, UsageObservation) == 0


@pytest.mark.asyncio
async def test_malformed_and_oversized_bodies(client):
    _, token = await connect(client)
    for body in ("", "[]", "{", '{"protocol":1,"protocol":1}', json.dumps(payload())[:-1] + ',"x":NaN}', b"\xff\xfe"):
        assert (await send(client, token, body)).status_code == 422
    assert (await send(client, token, "[" * 15000)).status_code == 422
    assert (await send(client, token, "x" * 16385)).status_code == 413


@pytest.mark.asyncio
async def test_clock_skew_and_replay_are_bounded(client):
    config_id, token = await connect(client)
    for offset in (-400, 400):
        response = await send(client, token, payload(sent_at=int(time.time()) + offset))
        assert (response.status_code, response.json()["detail"]) == (422, "clock_skew")
    assert (await usage(client, config_id))["latest"]["metrics"] == []
    stale = snapshot(week=window(50, 5 * 24 * HOUR), age=49 * HOUR)
    future = snapshot(week=window(50, 5 * 24 * HOUR), age=-120)
    assert (await send(client, token, payload(stale, future))).json()["rejected"] == 2


@pytest.mark.asyncio
async def test_duplicates_and_out_of_order_never_roll_back(client, db):
    config_id, token = await connect(client)
    newer, older = window(40), window(20)
    await send(client, token, payload(snapshot(newer)))
    rows = await count(db, UsageObservation), await count(db, UsageSnapshot)
    again = await send(client, token, payload(snapshot(newer)))
    assert again.json()["unchanged"] == 1
    late = await send(client, token, payload(snapshot(older, age=5)))
    assert late.json()["ignored"] == 1
    previous_window = await send(client, token, payload(snapshot(window(99, 2 * HOUR - 5 * HOUR), age=4 * HOUR)))
    assert previous_window.json()["ignored"] == 1
    assert metrics_of(await usage(client, config_id))["five_hour_used_percent"] == 40
    assert (await count(db, UsageObservation), await count(db, UsageSnapshot)) == rows


@pytest.mark.asyncio
async def test_cached_repeats_do_not_look_fresh(client, db):
    config_id, token = await connect(client)
    reading = window(40, 4 * HOUR)
    old = snapshot(reading, age=HOUR)
    await send(client, token, payload(old))
    await send(client, token, payload(snapshot(reading)))
    row = await usage(client, config_id)
    view = row["latest"]["raw"]["collector"]
    assert view["state"] == "last_known"
    changed = datetime.fromisoformat(view["last_changed_at"]).timestamp()
    assert changed == old["captured_at"]


@pytest.mark.asyncio
async def test_concurrent_deliveries_converge(client, db):
    config_id, token = await connect(client)
    resets = window(0)["resets_at"]
    bodies = [payload(snapshot({"used_percentage": used, "resets_at": resets})) for used in range(1, 9)]
    responses = await asyncio.gather(*(send(client, token, body) for body in bodies))
    assert {response.status_code for response in responses} == {200}
    assert metrics_of(await usage(client, config_id))["five_hour_used_percent"] == 8


@pytest.mark.asyncio
async def test_new_window_resets_usage_and_history_is_not_duplicated(client, db):
    config_id, token = await connect(client)
    now = time.time()
    first = {"used_percentage": 80, "resets_at": int(now - HOUR)}
    second = {"used_percentage": 3, "resets_at": int(now + 4 * HOUR)}
    nudged = {**second, "used_percentage": 3.4}
    await send(client, token, payload(snapshot(first, age=2 * HOUR), snapshot(second, age=60), snapshot(nudged)))
    assert metrics_of(await usage(client, config_id))["five_hour_used_percent"] == 3.4
    for _ in range(3):
        await client.post("/api/v1/poll")
        await client.post(f"/api/v1/configs/{config_id}/poll")
    async with db() as session:
        query = select(UsageObservation).order_by(UsageObservation.observed_at)
        points = (await session.execute(query)).scalars().all()
    # The 0.4 point move updates the current value without adding history.
    assert [(point.value, point.kind, point.source) for point in points] == [
        (80, "point", "snapshot"),
        (3, "point", "snapshot"),
    ]
    assert await count(db, UsageSnapshot) == 2


@pytest.mark.asyncio
async def test_heartbeat_without_quota_is_waiting_not_healthy(client):
    config_id, token = await connect(client)
    assert (await usage(client, config_id))["latest"]["raw"]["collector"]["state"] == "awaiting_collector"
    await send(client, token, payload())
    row = await usage(client, config_id)
    assert row["latest"]["raw"]["collector"]["state"] == "awaiting_data"
    assert row["latest"]["metrics"] == []
    assert row["health"]["status"] == "never_connected"


# --- credential boundary ------------------------------------------------------------


@pytest.mark.asyncio
async def test_collector_credential_is_write_only(client):
    config_id, token = await connect(client)
    headers = {"Authorization": f"Bearer {token}"}
    reads = ("usage", "configs", "homepage", "api-tokens", f"configs/{config_id}/collector", "analytics/overview")
    for path in reads:
        assert (await client.get(f"/api/v1/{path}", headers=headers)).status_code in {401, 403}, path
    for method, path in (
        ("POST", "poll"),
        ("DELETE", f"configs/{config_id}"),
        ("PATCH", f"configs/{config_id}"),
        ("POST", f"configs/{config_id}/collector/token"),
        ("POST", f"configs/{config_id}/collector/reset"),
    ):
        response = await client.request(method, f"/api/v1/{path}", headers=headers, json={})
        assert response.status_code in {401, 403}, path


@pytest.mark.asyncio
async def test_ingestion_rejects_every_other_credential(client):
    created = await client.post("/api/v1/api-tokens", json={"name": "t", "scopes": ["usage:read", "poll:write"]})
    for bearer in ("test-admin-session-token-123", created.json()["token"], "udc_" + "x" * 43):
        assert (await send(client, bearer, payload())).status_code == 401
    assert (await client.post(INGEST, json=payload(), headers={"Authorization": ""})).status_code == 401


@pytest.mark.asyncio
async def test_scoped_tokens_cannot_manage_collectors(client):
    config_id = await create(client)
    created = await client.post("/api/v1/api-tokens", json={"name": "t", "scopes": ["usage:read", "configs:read"]})
    headers = {"Authorization": f"Bearer {created.json()['token']}"}
    base = f"/api/v1/configs/{config_id}/collector"
    assert (await client.get(base, headers=headers)).status_code in {401, 403}
    assert (await client.post(f"{base}/token", headers=headers)).status_code in {401, 403}


@pytest.mark.asyncio
async def test_rotation_revocation_disable_and_deletion_stop_ingestion(client, db):
    config_id, first = await connect(client)
    await send(client, first, payload(snapshot(window(10))))
    second = await issue(client, config_id)
    assert (await send(client, first, payload())).status_code == 401
    assert (await send(client, second, payload())).status_code == 200

    await client.patch(f"/api/v1/configs/{config_id}", json={"is_enabled": False})
    assert (await send(client, second, payload())).status_code == 403
    await client.patch(f"/api/v1/configs/{config_id}", json={"is_enabled": True})

    assert (await client.delete(f"/api/v1/configs/{config_id}/collector/token")).status_code == 204
    assert (await send(client, second, payload())).status_code == 401
    row = await usage(client, config_id)
    assert row["latest"]["raw"]["collector"]["state"] == "disconnected"
    assert metrics_of(row)["five_hour_used_percent"] == 10  # last known, labelled as disconnected

    third = await issue(client, config_id)
    assert (await client.delete(f"/api/v1/configs/{config_id}")).status_code == 204
    assert (await send(client, third, payload())).status_code == 401
    assert await count(db, ClaudeCodeCollector) == 0


@pytest.mark.asyncio
async def test_a_credential_writes_only_to_its_own_provider(client):
    one, token = await connect(client, label="one")
    two, _ = await connect(client, label="two")
    await send(client, token, payload(snapshot(window(10))))
    assert metrics_of(await usage(client, one))
    assert metrics_of(await usage(client, two)) == {}
    other = await client.post("/api/v1/configs", json={"provider": "deepseek", "api_key": "k", "is_enabled": False})
    path = f"/api/v1/configs/{other.json()['id']}/collector"
    assert (await client.get(path)).status_code == 404
    assert (await client.post(f"{path}/token")).status_code == 404


@pytest.mark.asyncio
async def test_credential_is_hashed_and_never_logged(client, db, caplog):
    caplog.set_level(logging.DEBUG)
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(window(1))))
    await send(client, token, {"cwd": "/private/path"})
    async with db() as session:
        collector = await session.get(ClaudeCodeCollector, config_id)
        stored = {column.name: getattr(collector, column.name) for column in collector.__table__.columns}
    assert token not in repr(stored)
    assert token not in caplog.text and "/private/path" not in caplog.text
    assert "/private/path" not in repr(stored)


@pytest.mark.asyncio
async def test_rate_limit_is_per_credential(client):
    _, one = await connect(client, label="one")
    _, two = await connect(client, label="two")
    codes = [(await send(client, one, payload())).status_code for _ in range(31)]
    assert codes == [200] * 30 + [429]
    assert (await send(client, two, payload())).status_code == 200


# --- freshness, history, alerts -----------------------------------------------------


@pytest.mark.asyncio
async def test_offline_collector_keeps_last_known_values(client, db):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(window(10))))
    await edit_collector(db, config_id, last_heartbeat_at=datetime.now(UTC) - timedelta(minutes=20))
    row = await usage(client, config_id)
    assert row["latest"]["status"] == "offline"
    assert row["health"]["status"] == "stale"
    assert metrics_of(row)["five_hour_used_percent"] == 10
    assert "collector offline" in (await client.get("/api/v1/homepage")).text


@pytest.mark.asyncio
async def test_expired_window_is_withdrawn_everywhere_not_shown_as_full(client, db):
    rules = [{"metric": "five_hour_used_percent", "warning": 75, "critical": 90}]
    config_id, token = await connect(client, alert_thresholds=rules)
    await send(client, token, payload(snapshot(window(95), window(20, 24 * HOUR))))
    assert (await usage(client, config_id))["alert_state"] == "critical"

    async with db() as session:
        collector = await session.get(ClaudeCodeCollector, config_id)
        windows = json.loads(json.dumps(collector.windows))
        windows["five_hour"]["resets_at"] = int(time.time()) - 5
        collector.windows = windows
        for point in (await session.execute(select(UsageObservation))).scalars():
            if point.metric == "five_hour_used_percent":
                point.reset_at = datetime.now(UTC) - timedelta(seconds=5)
        await session.commit()

    row = await usage(client, config_id)
    assert not any(label.startswith("five_hour") for label in metrics_of(row))
    assert metrics_of(row)["weekly_used_percent"] == 20
    assert row["latest"]["raw"]["collector"]["windows"]["five_hour"]["status"] == "expired"
    assert row["alert_state"] == "normal"
    overview = (await client.get("/api/v1/analytics/overview")).json()
    entry = next(item for item in overview["providers"] if item["config_id"] == config_id)
    expired = next(item for item in entry["quota_windows"] if item["metric"] == "five_hour_used_percent")
    assert expired["is_expired"] is True
    assert (expired["used_pct"], expired["remaining_pct"], expired["reset_at"]) == (None, None, None)
    assert "5-Hour Usage Limit reset • Weekly Usage Limit 80% left" in (await client.get("/api/v1/homepage")).text


@pytest.mark.asyncio
async def test_alerts_rearm_in_the_next_window(client):
    rules = [{"metric": "weekly_remaining_percent", "direction": "decreasing", "warning": 25}]
    config_id, token = await connect(client, alert_thresholds=rules)
    now = time.time()
    before = {"used_percentage": 80, "resets_at": int(now + HOUR)}
    await send(client, token, payload(snapshot(week=before)))
    await send(client, token, payload(snapshot(week=before)))
    assert (await usage(client, config_id))["alert_state"] == "warning"
    after = {"used_percentage": 1, "resets_at": int(now + 7 * 24 * HOUR)}
    await send(client, token, payload(snapshot(week=after)))
    assert (await usage(client, config_id))["alert_state"] == "normal"
    await send(client, token, payload(snapshot(week={**after, "used_percentage": 76})))
    assert (await usage(client, config_id))["alert_state"] == "warning"


@pytest.mark.asyncio
async def test_reset_forgets_quota_but_keeps_history(client, db):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(window(90))))
    assert (await client.post(f"/api/v1/configs/{config_id}/collector/reset")).status_code == 200
    assert metrics_of(await usage(client, config_id)) == {}
    await send(client, token, payload(snapshot(window(5))))
    assert metrics_of(await usage(client, config_id))["five_hour_used_percent"] == 5
    async with db() as session:
        points = (await session.execute(select(UsageObservation))).scalars().all()
    assert {point.value: point.config_revision for point in points} == {90: 1, 5: 2}


@pytest.mark.asyncio
async def test_retention_prunes_history_without_touching_current_quota(client, db):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(window(10)), snapshot(window(20))))
    async with db() as session:
        for row in (await session.execute(select(UsageSnapshot))).scalars():
            row.checked_at = datetime.now(UTC) - timedelta(days=200)
        await session.commit()
    await client.post("/api/v1/poll")
    assert await count(db, UsageSnapshot) == 1  # the newest row is always kept
    assert metrics_of(await usage(client, config_id))["five_hour_used_percent"] == 20


@pytest.mark.asyncio
async def test_percentages_never_become_money(client):
    anchor = (datetime.now(UTC) - timedelta(days=3)).isoformat()
    config_id, token = await connect(
        client,
        pricing_model="subscription",
        subscription_amount=100,
        subscription_currency="USD",
        billing_cadence="monthly",
        billing_anchor=anchor,
    )
    await send(client, token, payload(snapshot(window(50), window(50, 24 * HOUR))))
    economics = (await client.get("/api/v1/analytics/economics")).json()
    row = next(item for item in economics["providers"] if item["config_id"] == config_id)
    assert row["actual_spend"] is None, row
    assert row["cost_basis"]["kind"] != "actual_spend"
    assert float(row["audit"]["subscription"]["amount"]) == 100
    metrics = (await usage(client, config_id))["latest"]["metrics"]
    assert all(metric["unit"] in {"%", None} for metric in metrics)
    overview = (await client.get("/api/v1/analytics/overview")).json()
    assert overview["totals"] == {}


# --- pure merge rules ---------------------------------------------------------------


def test_windows_never_vouch_for_each_other():
    both = {"five_hour": (10, 5000), "weekly": (20, 90000)}
    windows, _, _ = claude_code.merge_reading({}, both, 1000)
    repeated, _, record = claude_code.merge_reading(windows, both, 1500)
    assert repeated == windows and record == []
    for moving, still, change in (("five_hour", "weekly", (11, 5000)), ("weekly", "five_hour", (21, 90000))):
        moved, outcomes, record = claude_code.merge_reading(windows, {**both, moving: change}, 1600)
        assert outcomes == {moving: "advanced", still: "unchanged"}
        assert record == [moving]
        assert moved[moving]["changed_at"] == 1600
        assert moved[still] == windows[still]


def test_lower_and_older_readings_are_conflicts_only_when_captured_later():
    start, _ = claude_code.merge_window(None, 40, 90000, 1000)
    for used, resets_at in ((30, 90000), (99, 80000)):
        for captured in (999, 1000):  # same second: order unknown, nothing is claimed
            assert claude_code.merge_window(start, used, resets_at, captured) == (start, "older")
        state, outcome = claude_code.merge_window(start, used, resets_at, 1001)
        assert outcome == "conflict"
        assert (state["used"], state["changed_at"], state["conflict"]["used"]) == (40, 1000, used)
    same, outcome = claude_code.merge_window(state, 40, 90000, 1100)
    assert outcome == "unchanged" and same["conflict"]  # repeating the maximum settles nothing
    assert claude_code.merge_window(state, 41, 90000, 1200)[0]["conflict"] is None
    assert claude_code.merge_window(state, 1, 190000, 1200)[0]["conflict"] is None


def view_of(now, **windows):
    """Windows given as ``name=(hours since change, hours until reset)``."""
    state = {
        name: {
            "used": 5,
            "resets_at": now.timestamp() + resets_in * HOUR,
            "changed_at": (now - timedelta(hours=age)).timestamp(),
        }
        for name, (age, resets_in) in windows.items()
    }
    return claude_code.collector_view(SimpleNamespace(token_hash="x", last_heartbeat_at=now, windows=state), now)


def test_freshness_states_by_age():
    now = datetime(2030, 1, 1, tzinfo=UTC)
    states = [view_of(now, weekly=value)["state"] for value in ((0.1, 1), (1, 1), (7, 1), (7, -1))]
    assert states == ["connected", "last_known", "stale", "expired"]


def test_a_fresh_window_does_not_hide_an_old_one():
    now = datetime(2030, 1, 1, tzinfo=UTC)
    view = view_of(now, five_hour=(0.1, 3), weekly=(8, 90))
    assert view["state"] == "partly_stale"
    assert view["message"] == "Weekly quota has not changed for hours"
    assert [window["status"] for window in view["windows"].values()] == ["recently_changed", "stale"]
    assert claude_code.health_for_view(view, now)["status"] == "stale"

    view = view_of(now, five_hour=(5, -1), weekly=(0.1, 90))
    assert (view["state"], view["message"]) == ("partly_stale", "5-hour quota has reset")
    assert view_of(now, five_hour=(0.1, 3), weekly=(1, 90))["state"] == "last_known"


# --- audit: quota epoch, independent windows, conflicts -----------------------------


@pytest.mark.asyncio
async def test_queued_pre_reset_readings_never_enter_the_new_revision(client, db):
    config_id, token = await connect(client)
    old_epoch = await current_epoch(token)
    await send(client, token, payload(snapshot(window(90))))
    assert (await client.post(f"/api/v1/configs/{config_id}/collector/reset")).status_code == 200

    # Delayed, same-second, and "future" captures: no clock can make them pass.
    for age in (3600, 0, -1):
        response = await send(client, token, {**payload(snapshot(window(91), age=age)), "epoch": old_epoch})
        result = response.json()
        assert (response.status_code, result["discarded"], result["changed"]) == (200, 1, 0)
        assert result["epoch"] != old_epoch and result["reset_age_seconds"] >= 0
    unaware = await send(client, token, {**payload(snapshot(window(91))), "epoch": None})
    assert unaware.json()["discarded"] == 1

    row = await usage(client, config_id)
    assert metrics_of(row) == {}
    assert "start a new Claude Code session" in row["latest"]["summary"]
    async with db() as session:
        points = (await session.execute(select(UsageObservation))).scalars().all()
    assert [(point.value, point.config_revision) for point in points] == [(90, 1)]


@pytest.mark.asyncio
async def test_epoch_is_persistent_and_changes_only_on_reset(client, db):
    config_id, token = await connect(client)
    first = await current_epoch(token)
    token = await issue(client, config_id)  # rotation keeps the same account's queue valid
    await client.delete(f"/api/v1/configs/{config_id}/collector/token")
    token = await issue(client, config_id)
    assert await current_epoch(token) == first
    await client.post(f"/api/v1/configs/{config_id}/collector/reset")
    second = await current_epoch(token)
    await client.post(f"/api/v1/configs/{config_id}/collector/reset")
    assert len({first, second, await current_epoch(token)}) == 3
    async with db() as session:  # a fresh session stands for a restarted backend
        assert (await session.get(ClaudeCodeCollector, config_id)).quota_reset_at is not None


@pytest.mark.asyncio
async def test_concurrent_reset_and_ingestion_keep_revisions_apart(client, db):
    config_id, token = await connect(client)
    old_epoch = await current_epoch(token)
    resets = window(0)["resets_at"]

    async def deliver(used):
        reading = snapshot({"used_percentage": used, "resets_at": resets})
        return await send(client, token, {**payload(reading), "epoch": old_epoch})

    async def reset():
        return await client.post(f"/api/v1/configs/{config_id}/collector/reset")

    results = await asyncio.gather(
        *(deliver(used) for used in range(1, 8)), reset(), *(deliver(u) for u in range(8, 15))
    )
    assert {response.status_code for response in results} == {200}
    # Whatever the order was, nothing from the old epoch survived the reset.
    assert metrics_of(await usage(client, config_id)) == {}
    async with db() as session:
        revisions = set((await session.execute(select(UsageObservation.config_revision))).scalars())
        assert (await session.get(ProviderConfig, config_id)).usage_revision == 2
    assert revisions <= {1}


@pytest.mark.asyncio
async def test_stale_weekly_quota_is_visible_on_every_surface(client, db):
    rules = [{"metric": "weekly_used_percent", "warning": 75}]
    config_id, token = await connect(client, alert_thresholds=rules)
    weekly = window(80, 90 * HOUR)
    await send(client, token, payload(snapshot(week=weekly, age=8 * HOUR)))
    await send(client, token, payload(snapshot(window(12), weekly)))

    row = await usage(client, config_id)
    assert row["latest"]["status"] == "partly stale"
    assert row["health"]["status"] == "stale"
    assert "Weekly quota has not changed for hours" in row["latest"]["summary"]
    assert row["alert_state"] == "warning"  # old but still open: neither cleared nor hidden
    (entry,) = (await client.get("/api/v1/homepage")).json()["list"]
    assert entry["value"] == "5-Hour Usage Limit 88% left • Weekly Usage Limit 20% left (stale)"

    overview = (await client.get("/api/v1/analytics/overview")).json()
    windows = {item["metric"]: item for item in overview["providers"][0]["quota_windows"]}
    assert windows["weekly_used_percent"]["is_stale"] is True
    assert "is_stale" not in windows["five_hour_used_percent"]
    async with db() as session:
        history = (await session.execute(select(UsageSnapshot).order_by(UsageSnapshot.id))).scalars().all()
    # Each history row holds only the window that moved at that time.
    assert [{metric["label"].rsplit("_", 2)[0] for metric in item.metrics} for item in history] == [
        {"weekly"},
        {"five_hour"},
    ]


@pytest.mark.asyncio
async def test_downward_correction_is_shown_as_uncertain(client, db):
    rules = [{"metric": "five_hour_used_percent", "warning": 75}]
    config_id, token = await connect(client, alert_thresholds=rules)
    high = window(80)
    low = {**high, "used_percentage": 10}
    await send(client, token, payload(snapshot(high, age=60)))
    history = await count(db, UsageObservation)
    for _ in range(2):
        assert (await send(client, token, payload(snapshot(low)))).json()["conflicting"] == 1

    row = await usage(client, config_id)
    view = row["latest"]["raw"]["collector"]
    assert metrics_of(row)["five_hour_used_percent"] == 80
    assert (row["latest"]["status"], view["uncertain"]) == ("uncertain", True)
    assert view["windows"]["five_hour"]["conflict"]["used_percent"] == 10
    assert "Conflicting readings" in row["latest"]["summary"]
    assert row["alert_state"] == "warning"  # no false recovery, and no new history to alert on
    assert await count(db, UsageObservation) == history
    assert "(uncertain)" in (await client.get("/api/v1/homepage")).text
    (window_row,) = (await client.get("/api/v1/analytics/overview")).json()["providers"][0]["quota_windows"]
    assert (window_row["used_pct"], window_row["is_uncertain"], window_row["conflicting_used_pct"]) == (80, True, 10)

    # Manual resynchronization accepts the lower value from a new session.
    await client.post(f"/api/v1/configs/{config_id}/collector/reset")
    await send(client, token, payload(snapshot(low)))
    row = await usage(client, config_id)
    assert metrics_of(row)["five_hour_used_percent"] == 10
    assert (row["latest"]["status"], row["alert_state"]) == ("healthy", "normal")
    (window_row,) = (await client.get("/api/v1/analytics/overview")).json()["providers"][0]["quota_windows"]
    assert window_row["used_pct"] == 10 and "is_uncertain" not in window_row


@pytest.mark.asyncio
async def test_health_deadline_follows_heartbeat_windows_and_resets(client, db):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(window(10), window(20, 24 * HOUR))))

    async def deadline(**fields):
        await edit_collector(db, config_id, **fields)
        health = (await usage(client, config_id))["health"]
        assert health["status"] == ("healthy" if health["fresh_until"] else "stale")
        return health["fresh_until"] and datetime.fromisoformat(health["fresh_until"])

    heartbeat = datetime.now(UTC)
    assert await deadline(last_heartbeat_at=heartbeat) == heartbeat + timedelta(minutes=15)

    # A new heartbeat does not extend a window that resets or grows old sooner.
    reset = int(time.time()) + 60
    changed = time.time()
    state = {"used": 10, "resets_at": reset, "changed_at": changed, "recorded": 10, "conflict": None}
    assert await deadline(windows={"five_hour": state}) == datetime.fromtimestamp(reset, UTC)
    changed -= 6 * HOUR - 120
    state |= {"changed_at": changed, "resets_at": reset + HOUR}
    aged = await deadline(windows={"weekly": state})
    assert aged == pytest.approx(datetime.fromtimestamp(changed + 6 * HOUR, UTC), abs=timedelta(seconds=1))
    assert await deadline(last_heartbeat_at=heartbeat - timedelta(minutes=16)) is None

    view = (await usage(client, config_id))["latest"]["raw"]["collector"]["windows"]
    assert view["weekly"]["fresh_until"] and view["five_hour"]["fresh_until"] is None


@pytest.mark.asyncio
async def test_a_partly_unusable_report_is_not_healthy_until_a_usable_one(client):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(five=window(30), week=window(120, 90 * HOUR))))
    row = await usage(client, config_id)
    assert row["latest"]["raw"]["collector"]["state"] == "connected"
    assert (row["health"]["status"], row["health"]["is_partial"]) == ("healthy", True)
    assert "could not be fully used" in row["latest"]["raw"]["collector"]["message"]
    page = (await client.get("/api/v1/homepage")).json()
    assert (page["healthy_providers"], page["list"][0]["status"]) == (0, "degraded")

    # A window that was simply not part of the report is no gap.
    await send(client, token, payload(snapshot(five=window(31))))
    assert (await usage(client, config_id))["health"]["is_partial"] is False
    assert (await client.get("/api/v1/homepage")).json()["healthy_providers"] == 1


@pytest.mark.asyncio
async def test_idle_quota_is_healthy_until_it_is_stale(client, db):
    config_id, token = await connect(client)
    await send(client, token, payload(snapshot(five=window(30, 4 * HOUR))))
    for hours, expected in ((2, ("last_known", "healthy", 1)), (7, ("stale", "stale", 0))):
        async with db() as session:
            collector = await session.get(ClaudeCodeCollector, config_id)
            windows = json.loads(json.dumps(collector.windows))
            windows["five_hour"]["changed_at"] = time.time() - hours * HOUR
            collector.windows = windows
            await session.commit()
        row = await usage(client, config_id)
        page = (await client.get("/api/v1/homepage")).json()
        assert (
            row["latest"]["raw"]["collector"]["state"],
            row["health"]["status"],
            page["healthy_providers"],
        ) == expected
