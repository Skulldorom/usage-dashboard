"""T3 Code import end to end, against an instrumented synthetic server."""

import asyncio
import json
import logging
import socket
import ssl
from contextlib import asynccontextmanager
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.api import claude_code as claude_ingest
from app.api import routes, t3_code
from app.core.auth import _hash_secret, create_api_token_record
from app.core.config import settings
from app.core.crypto import CryptoService
from app.database import get_session
from app.main import app
from app.models import (
    AdminCredential,
    ClaudeCodeCollector,
    ProviderConfig,
    T3Binding,
    T3Connection,
    UsageObservation,
    UsageSnapshot,
)
from app.t3code import client as t3_client, importer, manager as manager_module
from app.t3code.client import parse_accounts
from app.t3code.manager import BACKOFF_MAX_SECONDS, BACKOFF_MIN_SECONDS, T3ConnectionManager, backoff_seconds
from db_fixtures import fixture_engine
from fake_t3 import EMAIL, SENTINELS, TOKEN, FakeT3, codex, eventually, iso, now, provider, window
from fake_t3 import test_certificate as certificate_for

ADMIN = {"Authorization": "Bearer test-admin-session-token-123"}
BASE = "/api/v1/t3-connections"


@pytest_asyncio.fixture(autouse=True)
async def db(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "homepage_allowed_hosts_raw", "")
    monkeypatch.setattr(settings, "snapshot_retention_days", 90)
    monkeypatch.setattr(manager_module, "MANUAL_RECONNECT_SECONDS", 0.0)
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
        monkeypatch.setattr(manager_module, "engine", engine)
        manager = T3ConnectionManager()
        monkeypatch.setattr(t3_code, "manager", manager)
        manager.start()
        try:
            yield Session
        finally:
            await manager.stop()
            await routes.wait_initial_polls()
            app.dependency_overrides.clear()


@pytest_asyncio.fixture
async def api():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", headers=ADMIN) as client:
        yield client


@pytest_asyncio.fixture
async def t3():
    async with FakeT3() as server:
        yield server


async def connect(api, server, **changes):
    body = {"name": "home", "base_url": server.url, "token": TOKEN, "trusted_private": True, "is_enabled": True}
    response = await api.post(BASE, json=body | changes)
    assert response.status_code == 201, response.text
    data = response.json()
    if data["is_enabled"]:
        await eventually(lambda: t3_code.manager.accounts(data["id"]))
        data = (await api.get(BASE)).json()[-1]
    return data


async def bind(api, connection, index=0, status=201, **changes):
    account = connection["accounts"][index]
    body = {"instance_id": account["instance_id"], "account_ref": account["account_ref"]}
    response = await api.post(f"{BASE}/{connection['id']}/bindings", json=body | changes)
    assert response.status_code == status, response.text
    return response.json()


async def sync(api, connection):
    response = await api.post(f"{BASE}/{connection['id']}/sync")
    assert response.status_code == 200, response.text
    return response.json()


async def push(api, server, connection, providers):
    """Deliver a change and import it."""
    seen = t3_code.manager.accounts(connection["id"])
    await server.push(providers)
    await eventually(lambda: t3_code.manager.accounts(connection["id"]) is not seen)
    return await sync(api, connection)


async def usage(api, config_id):
    rows = (await api.get("/api/v1/usage")).json()
    return next(row for row in rows if row["config"]["id"] == config_id)


def metrics(row):
    return {item["label"]: item["value"] for item in row["latest"]["metrics"]}


async def rows(db, model):
    async with db() as session:
        return (await session.execute(select(model).order_by(model.id))).scalars().all()


async def backdate(db, config_id, **age):
    """Age a stored reading as if time had passed."""
    async with db() as session:
        binding = await session.get(T3Binding, config_id)
        delta = timedelta(**age)
        binding.observed_at = importer.as_utc(binding.observed_at) - delta
        binding.windows = {
            name: item | {"observed_at": item["observed_at"] - delta.total_seconds()}
            for name, item in binding.windows.items()
        }
        if binding.reset_credits:
            credits = binding.reset_credits
            binding.reset_credits = credits | {"observed_at": credits["observed_at"] - delta.total_seconds()}
        await session.commit()


async def direct_codex(db, account_id="ws-other", label="main"):
    secret = json.dumps(
        {"access_token": "direct-access", "refresh_token": f"refresh-{label}", "account_id": account_id}
    )
    async with db() as session:
        config = ProviderConfig(
            provider="codex", label=label, encrypted_api_key=CryptoService(settings.encryption_key).encrypt(secret)
        )
        session.add(config)
        await session.commit()
        return config.id


# --- Passive ------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("driver", ["codex", "claudeAgent"])
async def test_repeated_sync_sends_nothing_to_t3(api, t3, driver):
    if driver == "claudeAgent":
        t3.providers = [provider("claude", driver, windows=CLAUDE)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    http, rpcs = list(t3.http), list(t3.rpcs)
    assert len(http) == 3 and [name for name, _ in rpcs] == ["subscribeServerConfig"]
    for _ in range(5):
        assert (await sync(api, connection))["status"] == "connected"
    await api.post("/api/v1/poll")
    await api.post(f"/api/v1/configs/{config['id']}/poll")
    await api.get("/api/v1/usage")
    assert (t3.http, t3.rpcs) == (http, rpcs)
    assert t3.upstream_requests == 0


@pytest.mark.asyncio
async def test_periodic_sync_reuses_the_open_subscription(api, t3, db):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    async with db() as session:  # below the API minimum, to keep the test short
        await session.execute(update(T3Connection).values(sync_interval_seconds=0.05))
        await session.commit()
    await t3_code.manager.apply(connection["id"])
    await eventually(lambda: t3_code.manager.accounts(connection["id"]))
    opened = len(t3.rpcs)
    await t3.push([codex(session=61)])

    async def imported():
        return metrics(await usage(api, config["id"])).get("session_remaining_percent") == 39

    await eventually(imported)
    assert len(t3.rpcs) == opened and t3.upstream_requests == 0


@pytest.mark.asyncio
async def test_claude_sync_only_connects_to_t3_and_starts_no_process(api, t3, db, monkeypatch):
    def refuse(*_, **__):
        raise AssertionError("a sync must not start a process")

    connect_socket = socket.socket.connect
    resolve = socket.getaddrinfo
    attempted = []
    destinations = {("127.0.0.1", t3.port)}
    database_url = db.kw["bind"].url
    if database_url.drivername == "postgresql+asyncpg":
        destinations.add((database_url.host, database_url.port or 5432))

    def only_t3_socket(sock, destination):
        if isinstance(destination, tuple) and destination not in destinations:
            attempted.append(destination)
            raise AssertionError("unexpected network destination")
        return connect_socket(sock, destination)

    def only_t3_host(host, *args, **kwargs):
        if host not in {address for address, _ in destinations}:
            attempted.append(host)
            raise AssertionError("unexpected DNS lookup")
        return resolve(host, *args, **kwargs)

    monkeypatch.setattr(socket.socket, "connect", only_t3_socket)
    monkeypatch.setattr(socket, "getaddrinfo", only_t3_host)
    monkeypatch.setattr("subprocess.Popen.__init__", refuse)
    monkeypatch.setattr("os.posix_spawn", refuse)
    t3.providers = [provider("claude", "claudeAgent", windows=CLAUDE)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    assert (await sync(api, connection))["outcome"] == "complete"
    assert (await api.post("/api/v1/poll")).status_code == 200
    assert (await api.post(f"/api/v1/configs/{config['id']}/poll")).status_code == 200
    assert [name for name, _ in t3.rpcs] == ["subscribeServerConfig"]
    assert (await api.post(f"{BASE}/{connection['id']}/test")).status_code == 200
    assert [name for name, _ in t3.rpcs] == ["subscribeServerConfig", "subscribeServerConfig"]
    assert t3.upstream_requests == 0 and attempted == []


@pytest.mark.asyncio
async def test_disabled_by_default_and_silent(api, t3):
    created = await api.post(BASE, json={"name": "home", "base_url": t3.url, "token": TOKEN, "trusted_private": True})
    assert created.json()["is_enabled"] is False and created.json()["status"] == "disabled"
    assert (await api.post(f"{BASE}/{created.json()['id']}/sync")).status_code == 409
    await asyncio.sleep(0.05)
    assert t3.http == []


# --- Import ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_codex_import_reaches_every_surface(api, t3, db):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    assert (config["source"], config["provider"], config["pricing_model"]) == ("t3_code", "codex", "payg")
    row = await usage(api, config["id"])
    values = metrics(row)
    assert (values["session_remaining_percent"], values["weekly_remaining_percent"]) == (60, 80)
    assert datetime.fromisoformat(values["session_reset_at"]) > datetime.now(UTC)
    assert row["health"]["status"] == "healthy"
    assert row["latest"]["raw"]["t3_code"]["connection_name"] == "home"
    assert (await api.get("/api/v1/homepage")).json()["list"][0][
        "value"
    ] == "5-Hour Usage Limit 60% left • Weekly Usage Limit 80% left"
    capacity = await api.get(f"/api/v1/analytics/providers/{config['id']}/capacity")
    assert capacity.status_code == 200, capacity.text
    stored = {(item.metric, item.value) for item in await rows(db, UsageObservation)}
    assert {("session_remaining_percent", 60.0), ("weekly_remaining_percent", 80.0)} <= stored
    (snapshot,) = await rows(db, UsageSnapshot)
    assert snapshot.raw["source"] == "t3_code"


@pytest.mark.asyncio
async def test_alerts_use_imported_values(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    rule = {"metric": "session_remaining_percent", "direction": "decreasing", "warning": 70, "critical": 10}
    response = await api.patch(f"/api/v1/configs/{config['id']}", json={"alert_thresholds": [rule]})
    assert response.status_code == 200, response.text
    assert (await usage(api, config["id"]))["alert_state"] == "warning"


@pytest.mark.asyncio
async def test_alerts_distinguish_current_and_last_known_windows(api, t3, db):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    rules = [
        {"metric": "session_remaining_percent", "direction": "decreasing", "critical": 65},
        {"metric": "weekly_remaining_percent", "direction": "decreasing", "warning": 85},
    ]
    response = await api.patch(f"/api/v1/configs/{config['id']}", json={"alert_thresholds": rules})
    assert response.status_code == 200, response.text
    assert (await usage(api, config["id"]))["alert_state"] == "critical"

    await push(
        api,
        t3,
        connection,
        [provider(checked=now() + timedelta(seconds=1), windows=[window("secondary", "weekly", 25)])],
    )
    row = await usage(api, config["id"])
    assert row["alert_state"] == "warning"
    assert [alert["metric"] for alert in row["alerts"]] == ["weekly_remaining_percent"]
    assert [(alert["metric"], alert["value"]) for alert in row["historical_alerts"]] == [
        ("session_remaining_percent", 60)
    ]
    assert metrics(row)["session_remaining_percent"] == 60
    assert (await api.get("/api/v1/homepage")).json()["list"][0][
        "value"
    ] == "5-Hour Usage Limit 60% left (stale) • Weekly Usage Limit 75% left"
    async with db() as session:
        _, token = await create_api_token_record("extension", ["usage:read"], None, session)
    scoped = await api.get("/api/v1/usage", headers={"Authorization": f"Bearer {token}"})
    assert scoped.status_code == 200
    assert scoped.json()[0]["alerts"] == row["alerts"]

    await backdate(db, config["id"], minutes=20)
    row = await usage(api, config["id"])
    assert row["alert_state"] == "normal" and not row["alerts"]
    assert len(row["historical_alerts"]) == 2

    await push(api, t3, connection, [codex(checked=now() + timedelta(seconds=2))])
    assert (await usage(api, config["id"]))["alert_state"] == "critical"
    await push(api, t3, connection, [provider()])
    row = await usage(api, config["id"])
    assert row["alert_state"] == "normal" and not row["alerts"]
    assert len(row["historical_alerts"]) == 2


@pytest.mark.parametrize(
    ("driver", "windows", "expected"),
    [
        (  # Free and Go plans have one monthly window in the primary position.
            "codex",
            [window("primary", "monthly", 30, timedelta(days=9)), window("individual", "monthly", 5, None)],
            {"monthly_remaining_percent": 70, "credit_limit_remaining_percent": 95},
        ),
        (
            "opencode",
            [
                window("go_rolling", "session", 10),
                window("go_weekly", "weekly", 20),
                window("go_monthly", "monthly", 30),
            ],
            {"five_hour_used_percent": 10, "weekly_used_percent": 20, "monthly_remaining_percent": 70},
        ),
    ],
)
@pytest.mark.asyncio
async def test_window_mapping(api, t3, driver, windows, expected):
    t3.providers = [provider("one", driver, windows=windows)]
    config = await bind(api, await connect(api, t3))
    values = metrics(await usage(api, config["id"]))
    assert expected.items() <= values.items()
    assert "credit_limit_reset_at" not in values


@pytest.mark.asyncio
async def test_partial_windows_never_become_zero(api, t3):
    t3.providers = [provider(windows=[window("secondary", "weekly", 20)])]
    config = await bind(api, await connect(api, t3))
    values = metrics(await usage(api, config["id"]))
    assert "weekly_remaining_percent" in values and not [name for name in values if "session" in name]


@pytest.mark.asyncio
async def test_real_zero_is_kept(api, t3):
    t3.providers = [codex(session=0, weekly=100)]
    config = await bind(api, await connect(api, t3))
    values = metrics(await usage(api, config["id"]))
    assert (values["session_remaining_percent"], values["weekly_remaining_percent"]) == (100, 0)


# --- Policy ---------------------------------------------------------------------------


CLAUDE = [window("five_hour", "session", 25), window("seven_day", "weekly", 50, timedelta(days=2))]


@pytest.mark.asyncio
async def test_unsupported_driver_cannot_be_imported(api, t3):
    t3.providers = [provider("cursor", "cursor")]
    connection = await connect(api, t3)
    assert connection["accounts"][0]["unsupported_reason"]
    assert (await bind(api, connection, 0, 422))["detail"]["code"] == "unsupported_account"


@pytest.mark.asyncio
async def test_policy_block_also_stops_an_existing_binding(api, t3, monkeypatch):
    t3.providers = [provider("claude", "claudeAgent", windows=CLAUDE)]
    blocked = {"claudeAgent": "Test restriction"}
    connection = await connect(api, t3)
    config = await bind(api, connection)
    row = await usage(api, config["id"])
    assert config["provider"] == "claude_code" and "collector" not in row["latest"]["raw"]
    assert metrics(row)["five_hour_remaining_percent"] == 75
    assert (await api.get("/api/v1/homepage")).json()["list"][0][
        "value"
    ] == "5-Hour Usage Limit 75% left • Weekly Usage Limit 50% left"
    monkeypatch.setattr(importer, "POLICY_BLOCKED", blocked)
    assert (await bind(api, connection, 0, 422))["detail"]["code"] == "unsupported_account"
    t3.providers[0]["usageLimits"]["windows"] = [window("five_hour", "session", 90)]
    await push(api, t3, connection, t3.providers)
    assert metrics(await usage(api, config["id"]))["five_hour_remaining_percent"] == 75


@pytest.mark.parametrize("plan", ["Pro", "Max"])
@pytest.mark.asyncio
async def test_claude_import_and_partial_reset(api, t3, db, plan):
    checked = now()
    scoped_window = window("seven_day_opus", "weekly", 30, at=checked)
    account = provider("claude", "claudeAgent", windows=[*CLAUDE, scoped_window], checked=checked)
    account["auth"].update(type=plan.lower(), label=plan)
    t3.providers = [account]
    connection = await connect(api, t3)
    assert connection["accounts"][0]["unsupported_reason"] is None
    config = await bind(api, connection)
    assert (await bind(api, connection, 0, 409))["detail"]["code"] == "already_imported"
    row = await usage(api, config["id"])
    values = metrics(row)
    assert values["five_hour_used_percent"] == 25
    assert values["weekly_used_percent"] == 50
    assert values["seven_day_opus_used_percent"] == 30
    assert datetime.fromisoformat(values["five_hour_reset_at"]) > checked
    assert datetime.fromisoformat(values["weekly_reset_at"]) > checked
    assert (await api.get("/api/v1/homepage")).json()["list"][0][
        "value"
    ] == "5-Hour Usage Limit 75% left • Weekly Usage Limit 50% left"
    capacity = await api.get(f"/api/v1/analytics/providers/{config['id']}/capacity")
    assert capacity.status_code == 200 and capacity.json()["capacity_used_pct"] == 50
    recorded = next(obs for obs in await rows(db, UsageObservation) if obs.metric == "seven_day_opus_used_percent")
    assert recorded.value == 30 and recorded.reset_at is not None
    info = (await api.get(f"/api/v1/analytics/providers/{config['id']}")).json()
    assert "seven_day_opus_used_percent" in {metric["label"] for metric in info["metrics"]}

    rule = {"metric": "five_hour_remaining_percent", "direction": "decreasing", "warning": 80}
    assert (await api.patch(f"/api/v1/configs/{config['id']}", json={"alert_thresholds": [rule]})).status_code == 200
    assert (await usage(api, config["id"]))["alert_state"] == "warning"
    async with db() as session:
        _, token = await create_api_token_record("extension", ["usage:read"], None, session)
    scoped = await api.get("/api/v1/usage", headers={"Authorization": f"Bearer {token}"})
    assert scoped.status_code == 200
    assert metrics(scoped.json()[0]) == values

    account["usageLimits"] = {
        "checkedAt": iso(checked + timedelta(seconds=1)),
        "windows": [window("seven_day", "weekly", 60)],
    }
    await push(api, t3, connection, [account])
    row = await usage(api, config["id"])
    assert row["latest"]["raw"]["t3_code"]["windows"]["five_hour"]["status"] == "stale"
    assert row["alert_state"] == "normal"
    account["usageLimits"] = {
        "checkedAt": iso(checked + timedelta(seconds=2)),
        "windows": [window("five_hour", "session", 0), window("seven_day_opus", "weekly", 30, -timedelta(minutes=1))],
    }
    await push(api, t3, connection, [account])
    values = metrics(await usage(api, config["id"]))
    assert values["five_hour_used_percent"] == 0
    assert "seven_day_opus_used_percent" not in values


@pytest.mark.asyncio
async def test_claude_retained_model_quota_is_stale_then_leaves_current_analytics(api, t3, db):
    checked = now()
    standard = window("five_hour", "session", 25, at=checked)
    model = window("seven_day_opus", "weekly", 85, at=checked)
    t3.providers = [provider("claude", "claudeAgent", windows=[standard, model], checked=checked)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    config_id = config["id"]
    rule = {"metric": "seven_day_opus_used_percent", "direction": "increasing", "warning": 80}
    assert (await api.patch(f"/api/v1/configs/{config_id}", json={"alert_thresholds": [rule]})).status_code == 200
    assert (await usage(api, config_id))["alert_state"] == "warning"

    await push(
        api,
        t3,
        connection,
        [provider("claude", "claudeAgent", windows=[standard], checked=checked + timedelta(seconds=1))],
    )
    row = await usage(api, config_id)
    assert row["latest"]["raw"]["t3_code"]["windows"]["seven_day_opus"]["status"] == "stale"
    assert row["alert_state"] == "normal"
    assert row["historical_alerts"][0]["metric"] == "seven_day_opus_used_percent"

    damaged = model | {"resetsAt": "invalid"}
    await push(
        api,
        t3,
        connection,
        [provider("claude", "claudeAgent", windows=[standard, damaged], checked=checked + timedelta(seconds=2))],
    )
    row = await usage(api, config_id)
    assert row["health"]["status"] != "healthy"
    assert metrics(row)["seven_day_opus_used_percent"] == 85
    assert row["alert_state"] == "normal"

    models = [
        window(f"seven_day_model_{index}", "weekly", 10, at=checked) for index in range(t3_client.MAX_WINDOWS - 1)
    ]
    await push(
        api,
        t3,
        connection,
        [provider("claude", "claudeAgent", windows=[standard, *models], checked=checked + timedelta(seconds=3))],
    )
    row = await usage(api, config_id)
    latest = row["latest"]["raw"]["t3_code"]["windows"]
    assert len(latest) == t3_client.MAX_WINDOWS and "seven_day_opus" not in latest
    assert len(await rows(db, UsageSnapshot)) == 1
    catalog = (await api.get(f"/api/v1/analytics/providers/{config_id}")).json()["metrics"]
    assert "seven_day_opus_used_percent" not in {metric["label"] for metric in catalog}
    result = await api.get(f"/api/v1/analytics/providers/{config_id}/timeseries?metric=seven_day_opus_used_percent")
    assert result.status_code == 200
    obs = [row for row in await rows(db, UsageObservation) if row.metric == "seven_day_opus_used_percent"]
    assert len(obs) == 1 and obs[0].reset_at is not None


@pytest.mark.parametrize("bad_kind", [None, "session", "unrecognized"])
@pytest.mark.asyncio
async def test_claude_rejects_ambiguous_or_malformed_model_windows(api, t3, bad_kind):
    standard = window("five_hour", "session", 25)
    model = window("seven_day_opus", "weekly", 20)
    t3.providers = [provider("claude", "claudeAgent", windows=[standard, model])]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    corrupt = model | {"usedPercent": 95}
    windows = [standard, model, corrupt] if bad_kind is None else [standard, corrupt | {"kind": bad_kind}]
    latest = provider("claude", "claudeAgent", windows=windows, checked=now() + timedelta(seconds=1))
    await push(api, t3, connection, [latest])
    row = await usage(api, config["id"])
    assert row["health"]["status"] != "healthy"
    assert metrics(row)["seven_day_opus_used_percent"] == 20


@pytest.mark.asyncio
async def test_claude_switch_sources_and_accounts(api, t3, db):
    payload = {
        "provider": "claude_code",
        "label": "My subscription",
        "pricing_model": "subscription",
        "subscription_amount": 100,
        "billing_cadence": "monthly",
    }
    response = await api.post("/api/v1/configs", json=payload)
    assert response.status_code == 201, response.text
    config_id = response.json()["id"]
    token_result = await api.post(f"/api/v1/configs/{config_id}/collector/token")
    assert token_result.status_code == 201
    headers = {"Authorization": f"Bearer {token_result.json()['token']}"}
    async with db() as session:
        old_epoch = (await session.get(ClaudeCodeCollector, config_id)).quota_epoch
    stamp = int(now().timestamp())
    body = {
        "protocol": 1,
        "collector_version": "1.0.0",
        "sent_at": stamp,
        "epoch": old_epoch,
        "snapshots": [
            {
                "captured_at": stamp,
                "five_hour": {"used_percentage": 12, "resets_at": stamp + 3600},
            }
        ],
    }
    claude_ingest._request_times.clear()
    ingest = "/api/v1/ingest/claude-code"
    assert (await api.post(ingest, json=body, headers=headers)).status_code == 200
    assert metrics(await usage(api, config_id))["five_hour_used_percent"] == 12

    t3.providers = [provider("claude", "claudeAgent", windows=CLAUDE, workspace=None)]
    connection = await connect(api, t3)
    assert (await bind(api, connection, 0, 409))["detail"]["code"] == "possible_duplicate"
    await bind(api, connection, config_id=config_id)
    changed = provider("claude", "claudeAgent", windows=CLAUDE, email="other@example.com", workspace=None)
    connection = await push(api, t3, connection, [changed])
    assert (await usage(api, config_id))["health"]["status"] == "error"
    assert (await bind(api, connection, 0, 409, config_id=config_id))["detail"]["code"] == "confirm_account_switch"
    await bind(api, connection, config_id=config_id, confirm_separate_account=True)
    back = await api.delete(f"{BASE}/bindings/{config_id}")
    assert back.status_code == 200, back.text
    assert back.json()["source"] == "direct"
    assert back.json()["label"] == payload["label"]
    assert float(back.json()["subscription_amount"]) == 100
    assert [item.config_revision for item in await rows(db, UsageSnapshot)] == [1, 2, 3]
    assert metrics(await usage(api, config_id)) == {}
    queued = await api.post(ingest, json=body, headers=headers)
    assert queued.status_code == 200 and queued.json()["discarded"] == 1
    assert queued.json()["epoch"] != old_epoch
    assert metrics(await usage(api, config_id)) == {}
    resumed = await api.post(ingest, json=body | {"epoch": queued.json()["epoch"]}, headers=headers)
    assert resumed.status_code == 200
    assert metrics(await usage(api, config_id))["five_hour_used_percent"] == 12


@pytest.mark.asyncio
async def test_collector_cannot_write_to_a_t3_provider(api, db):
    created = await api.post("/api/v1/configs", json={"provider": "claude_code"})
    token = (await api.post(f"/api/v1/configs/{created.json()['id']}/collector/token")).json()["token"]
    async with db() as session:
        await session.execute(update(ProviderConfig).values(source="t3_code"))
        await session.commit()
    claude_ingest._request_times.clear()
    body = {"protocol": 1, "collector_version": "1.0.0", "sent_at": int(datetime.now(UTC).timestamp())}
    response = await api.post("/api/v1/ingest/claude-code", json=body, headers={"Authorization": f"Bearer {token}"})
    assert (response.status_code, response.json()["detail"]) == (403, "other_source_active")


# --- Freshness and history ---------------------------------------------------------------


@pytest.mark.asyncio
async def test_copying_again_does_not_make_a_reading_fresh(api, t3, db):
    checked = now() - timedelta(minutes=10)
    t3.providers = [codex(checked=checked)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    before = await usage(api, config["id"])
    for _ in range(3):
        await sync(api, connection)
    after = await usage(api, config["id"])
    view = after["latest"]["raw"]["t3_code"]
    assert datetime.fromisoformat(view["observed_at"]) == checked
    assert view["imported_at"] == before["latest"]["raw"]["t3_code"]["imported_at"]
    assert datetime.fromisoformat(after["latest"]["checked_at"]) == checked
    assert after["health"]["age_seconds"] >= 600
    # Neither does importing it again extend how long it counts as fresh.
    assert datetime.fromisoformat(after["health"]["fresh_until"]) == checked + timedelta(minutes=15)
    assert datetime.fromisoformat(view["windows"]["session"]["fresh_until"]) == checked + timedelta(minutes=15)
    assert len(await rows(db, UsageSnapshot)) == 1


@pytest.mark.asyncio
async def test_old_reading_is_stale_from_the_start(api, t3):
    t3.providers = [codex(checked=now() - timedelta(minutes=20))]
    config = await bind(api, await connect(api, t3))
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "stale" and row["health"]["is_stale"]
    assert row["health"]["fresh_until"] is None
    assert metrics(row)["session_remaining_percent"] == 60  # last known, not zero
    assert "(stale)" in (await api.get("/api/v1/homepage")).json()["list"][0]["value"]


@pytest.mark.asyncio
async def test_reset_window_has_no_value(api, t3, db):
    checked = now() - timedelta(minutes=2)
    windows = [window("primary", "session", 90, timedelta(seconds=-30)), window("secondary", "weekly", 20)]
    t3.providers = [provider(windows=windows, checked=checked)]
    config = await bind(api, await connect(api, t3))
    row = await usage(api, config["id"])
    assert "session_remaining_percent" not in metrics(row) and metrics(row)["weekly_remaining_percent"] == 80
    assert row["health"]["status"] == "stale"
    assert (await api.get("/api/v1/homepage")).json()["list"][0][
        "value"
    ] == "5-Hour Usage Limit reset • Weekly Usage Limit 80% left"


@pytest.mark.asyncio
async def test_late_and_duplicate_readings(api, t3, db):
    start = now() - timedelta(minutes=5)
    t3.providers = [codex(session=50, checked=start)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    await push(api, t3, connection, [codex(session=30, checked=start - timedelta(minutes=1))])
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 50
    await push(api, t3, connection, [codex(session=52, checked=start + timedelta(minutes=1))])
    await push(api, t3, connection, [codex(session=52, checked=start + timedelta(minutes=1))])
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 48
    assert len(await rows(db, UsageSnapshot)) == 2


@pytest.mark.asyncio
async def test_future_reading_is_refused(api, t3):
    t3.providers = [codex(checked=now() + timedelta(hours=1))]
    config = await bind(api, await connect(api, t3))
    row = await usage(api, config["id"])
    assert row["latest"]["metrics"] == [] and "clock" in row["latest"]["summary"]


def _binding(**changes):
    return T3Binding(**{"driver": "codex", "account_key": "e.a:b", "instance_id": "codex", "windows": {}} | changes)


def _account(**kwargs):
    (account,) = parse_accounts([codex(**kwargs)], lambda kind, value: "b" if "workspace" in kind else "a")
    return account


def test_history_is_bounded_but_keeps_movement():
    start = now()
    binding = _binding()

    def read(minutes, used, at=start):
        account = _account(session=used, checked=start + timedelta(minutes=minutes))
        reset = at + timedelta(hours=2)
        windows = tuple(
            type(item)(item.id, item.kind, item.used, reset.timestamp()) if item.id == "primary" else item
            for item in account.windows
        )
        weekly = tuple(type(item)(item.id, item.kind, item.used, 4e9) for item in windows if item.id == "secondary")
        account = type(account)(
            **{name: getattr(account, name) for name in account.__slots__ if name != "windows"},
            windows=windows[:1] + weekly,
        )
        return importer.apply_reading(binding, account, start + timedelta(minutes=minutes))

    assert read(0, 40) is True
    assert read(5, 40) is False  # nothing moved
    assert read(10, 40.5) is False  # less than a percent
    assert read(15, 41) is True
    assert read(20, 41, at=start + timedelta(hours=5)) is True  # a new window
    assert read(75, 41, at=start + timedelta(hours=5)) is False
    assert read(85, 41, at=start + timedelta(hours=5)) is True  # hourly point


def test_missing_window_ages_alone_and_is_forgotten_after_its_reset():
    start = now()
    binding = _binding()
    importer.apply_reading(binding, _account(checked=start), start)
    later = start + timedelta(minutes=30)
    (weekly,) = [item for item in _account().windows if item.id == "secondary"]
    account = _account(checked=later)
    only_weekly = type(account)(
        **{name: getattr(account, name) for name in account.__slots__ if name != "windows"}, windows=(weekly,)
    )
    importer.apply_reading(binding, only_weekly, later)
    assert binding.windows["session"]["observed_at"] == start.timestamp()
    assert binding.windows["weekly"]["observed_at"] == later.timestamp()
    connection = T3Connection(id=1, name="x", is_enabled=True, stale_after_minutes=15)
    view = importer.binding_view(binding, connection, later)
    assert (view["windows"]["session"]["status"], view["windows"]["weekly"]["status"]) == ("stale", "current")

    much_later = start + timedelta(hours=3)
    account = type(only_weekly)(
        **{name: getattr(only_weekly, name) for name in only_weekly.__slots__ if name != "observed_at"},
        observed_at=much_later.timestamp(),
    )
    importer.apply_reading(binding, account, much_later)
    assert set(binding.windows) == {"weekly"}


@pytest.mark.asyncio
async def test_t3_restart_keeps_the_last_known_value(api, t3, db):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    await push(api, t3, connection, [provider()])  # no usage limits until T3 polled again
    row = await usage(api, config["id"])
    assert metrics(row)["session_remaining_percent"] == 60
    assert row["latest"]["raw"]["t3_code"]["problem"] == "no_data"
    await backdate(db, config["id"], minutes=20)
    assert (await usage(api, config["id"]))["health"]["status"] == "stale"
    assert len(await rows(db, UsageSnapshot)) == 1


# --- Accounts -------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_two_accounts_stay_apart(api, t3):
    t3.providers = [
        codex(instance_id="work", workspace="ws-1"),
        codex(session=70, instance_id="home", workspace="ws-2"),
    ]
    connection = await connect(api, t3)
    first, second = await bind(api, connection, 0), await bind(api, connection, 1)
    assert first["label"] != second["label"]
    # The list order says nothing about which account is which.
    t3.providers.reverse()
    await push(api, t3, connection, t3.providers)
    assert metrics(await usage(api, first["id"]))["session_remaining_percent"] == 60
    assert metrics(await usage(api, second["id"]))["session_remaining_percent"] == 30


@pytest.mark.asyncio
async def test_failure_of_one_account_does_not_stop_the_other(api, t3, monkeypatch):
    t3.providers = [codex(instance_id="work", workspace="ws-1"), codex(instance_id="home", workspace="ws-2")]
    connection = await connect(api, t3)
    broken, healthy = await bind(api, connection, 0), await bind(api, connection, 1)
    ingest = routes._ingest_observations

    async def fail(session, config, *args):
        if config.id == broken["id"]:
            raise ValueError("private detail")
        await ingest(session, config, *args)

    monkeypatch.setattr(routes, "_ingest_observations", fail)
    later = now() + timedelta(seconds=1)
    readings = [
        codex(session=70, instance_id="work", workspace="ws-1", checked=later),
        codex(session=70, instance_id="home", workspace="ws-2", checked=later),
    ]
    assert (await push(api, t3, connection, readings))["status"] == "connected"
    assert metrics(await usage(api, healthy["id"]))["session_remaining_percent"] == 30
    row = await usage(api, broken["id"])
    assert metrics(row)["session_remaining_percent"] == 60
    assert "could not be saved" in row["latest"]["summary"] and "private detail" not in str(row)
    # The reading was not marked as imported, so the next sync tries it again.
    monkeypatch.setattr(routes, "_ingest_observations", ingest)
    await sync(api, connection)
    assert metrics(await usage(api, broken["id"]))["session_remaining_percent"] == 30


@pytest.mark.asyncio
async def test_account_switch_stops_the_import_until_confirmed(api, t3, db):
    t3.providers = [codex(workspace=None)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    connection = await push(api, t3, connection, [codex(session=99, email="other@example.com", workspace=None)])
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "error" and "another account" in row["latest"]["summary"]
    assert metrics(row)["session_remaining_percent"] == 60
    refused = await bind(api, connection, 0, 409, config_id=config["id"])
    assert refused["detail"]["code"] == "confirm_account_switch"
    assert [item.config_revision for item in await rows(db, UsageSnapshot)] == [1]
    rebound = await bind(api, connection, 0, config_id=config["id"], confirm_separate_account=True)
    assert rebound["id"] == config["id"]
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 1
    assert [item.config_revision for item in await rows(db, UsageSnapshot)] == [1, 2]


@pytest.mark.asyncio
async def test_missing_identity_pauses_without_claiming_a_switch(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    for providers in ([codex(session=99, workspace=None)], [codex(session=99, email=None)]):
        await push(api, t3, connection, providers)
        row = await usage(api, config["id"])
        assert row["latest"]["raw"]["t3_code"]["problem"] == "identity_unavailable"
        assert metrics(row)["session_remaining_percent"] == 60


@pytest.mark.asyncio
async def test_unidentified_account_cannot_be_bound(api, t3):
    t3.providers = [codex(email=None)]
    connection = await connect(api, t3)
    assert (await bind(api, connection, 0, 422, account_ref="x"))["detail"]["code"] == "unsupported_account"


@pytest.mark.asyncio
async def test_account_is_imported_once(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    assert (await bind(api, connection, 0, 409))["detail"] == {
        "code": "already_imported",
        "message": "This account is already imported as another provider.",
        "config_ids": [config["id"]],
    }
    async with FakeT3([codex(instance_id="same-login-elsewhere")]) as second:
        other = await connect(api, second, name="laptop")
        assert (await bind(api, other, 0, 409))["detail"]["code"] == "already_imported"


@pytest.mark.asyncio
async def test_outdated_confirmation_is_refused(api, t3):
    connection = await connect(api, t3)
    result = await bind(api, connection, 0, 409, account_ref="0" * 64 + ":")
    assert result["detail"]["code"] == "account_changed"


@pytest.mark.asyncio
async def test_same_direct_account_is_not_silently_duplicated(api, t3, db):
    same = await direct_codex(db, "ws-1", "same")
    await direct_codex(db, "ws-9", "different")
    connection = await connect(api, t3)
    result = await bind(api, connection, 0, 409)
    assert (result["detail"]["code"], result["detail"]["config_ids"]) == ("possible_duplicate", [same])
    await bind(api, connection, 0, confirm_separate_account=True)
    (listed,) = (await api.get(BASE)).json()
    assert listed["bindings"][0]["possible_duplicates"] == [same]


@pytest.mark.asyncio
async def test_different_direct_account_needs_no_confirmation(api, t3, db):
    await direct_codex(db, "ws-9")
    await bind(api, await connect(api, t3))


# --- Switching ----------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_switch_there_and_back_keeps_history_apart(api, t3, db, monkeypatch):
    config_id = await direct_codex(db, "ws-1")
    async with db() as session:
        old = UsageSnapshot(
            provider_config_id=config_id, provider="codex", config_revision=1, status="healthy", summary="direct"
        )
        session.add(old)
        await session.commit()
    connection = await connect(api, t3)
    switched = await bind(api, connection, 0, config_id=config_id)
    assert (switched["id"], switched["source"]) == (config_id, "t3_code")

    polled = []

    async def snapshot(config, *_):
        polled.append(config.id)
        raise AssertionError("must not poll")

    monkeypatch.setattr(routes, "_snapshot_for_config", snapshot)
    assert (await api.post("/api/v1/poll")).status_code == 200
    assert (await api.post(f"/api/v1/configs/{config_id}/poll")).status_code == 200
    assert (await api.post(f"/api/v1/configs/{config_id}/test")).status_code == 404
    assert polled == []

    back = await api.delete(f"{BASE}/bindings/{config_id}")
    assert (back.status_code, back.json()["source"]) == (200, "direct")
    assert [(item.config_revision, item.summary == "direct") for item in await rows(db, UsageSnapshot)] == [
        (1, True),
        (2, False),
    ]
    async with db() as session:
        config = await session.get(ProviderConfig, config_id)
        assert config.usage_revision == 3 and await session.get(T3Binding, config_id) is None
        assert "direct-access" in CryptoService(settings.encryption_key).decrypt(config.encrypted_api_key)


@pytest.mark.asyncio
async def test_switching_back_needs_a_credential_and_supplying_one_switches(api, t3, db):
    config = await bind(api, await connect(api, t3))
    refused = await api.delete(f"{BASE}/bindings/{config['id']}")
    assert refused.json()["detail"]["code"] == "no_direct_credential"
    secret = json.dumps({"access_token": "new-access", "refresh_token": "new-refresh", "account_id": "ws-1"})
    updated = await api.patch(f"/api/v1/configs/{config['id']}", json={"api_key": secret})
    assert updated.status_code == 200, updated.text
    assert updated.json()["source"] == "direct"
    async with db() as session:
        assert await session.get(T3Binding, config["id"]) is None


@pytest.mark.asyncio
async def test_deleting_a_provider_frees_the_account(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    assert (await api.delete(f"/api/v1/configs/{config['id']}")).status_code == 204
    await bind(api, connection)


@pytest.mark.asyncio
async def test_deleting_the_connection_keeps_history(api, t3, db):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    assert (await api.delete(f"{BASE}/{connection['id']}")).status_code == 204
    await eventually(lambda: not t3.sockets)
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "error" and "removed" in row["latest"]["summary"]
    assert row["latest"]["raw"]["t3_code"]["needs_action"] is True
    assert metrics(row)["session_remaining_percent"] == 60
    assert len(await rows(db, UsageSnapshot)) == 1
    # The same account can be picked up again by the provider that has its history.
    again = await connect(api, t3)
    assert again["accounts"][0]["config_id"] == config["id"]
    await bind(api, again, 0, config_id=config["id"])
    assert (await usage(api, config["id"]))["health"]["status"] == "healthy"


@pytest.mark.asyncio
async def test_disabled_provider_is_not_updated(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    await api.patch(f"/api/v1/configs/{config['id']}", json={"is_enabled": False})
    await push(api, t3, connection, [codex(session=90)])
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 60


# --- Connection lifecycle ----------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_disabling_closes_the_connection(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    result = await api.patch(f"{BASE}/{connection['id']}", json={"is_enabled": False})
    assert (result.json()["status"], result.json()["accounts"]) == ("disabled", None)
    await eventually(lambda: not t3.sockets)
    row = await usage(api, config["id"])
    assert "disabled" in row["latest"]["summary"] and row["health"]["status"] == "stale"


@pytest.mark.asyncio
async def test_lost_connection_shows_last_known_and_recovers(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    await t3.drop()

    async def failed():
        return (await api.get(BASE)).json()[0]["error"] == "connection_lost"

    await eventually(failed)
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "stale" and metrics(row)["session_remaining_percent"] == 60
    assert (await sync(api, connection))["status"] == "connected"
    assert (await usage(api, config["id"]))["health"]["status"] == "healthy"


@pytest.mark.asyncio
async def test_revoked_token_is_reported_and_rotation_repairs_it(api, t3, monkeypatch):
    connection = await connect(api, t3)
    monkeypatch.setattr("fake_t3.TOKEN", "rotated-t3-token-0123456789")
    await t3.drop()

    async def failed():
        return (await api.get(BASE)).json()[0]["error"]

    await eventually(failed)
    result = await sync(api, connection)
    assert (result["status"], result["error"]) == ("error", "auth_failed")
    updated = await api.patch(
        f"{BASE}/{connection['id']}", json={"token": "rotated-t3-token-0123456789", "base_url": t3.url}
    )
    assert updated.status_code == 200
    await eventually(lambda: t3_code.manager.accounts(connection["id"]))
    assert (await sync(api, connection))["error"] is None


@pytest_asyncio.fixture
async def secure_t3(tmp_path, monkeypatch):
    cert, key = certificate_for("t3.test", "127.0.0.1")
    (tmp_path / "cert").write_bytes(cert)
    (tmp_path / "key").write_bytes(key)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(tmp_path / "cert", tmp_path / "key")
    real_context, resolve = t3_client._ssl_context, socket.getaddrinfo

    def trust_test_ca():
        context = real_context()
        context.load_verify_locations(cadata=cert.decode())
        return context

    def resolve_test_names(host, *args, **kwargs):
        if host in {"t3.test", "wrong.test"}:
            host = "127.0.0.1"
        return resolve(host, *args, **kwargs)

    monkeypatch.setattr(t3_client, "_ssl_context", trust_test_ca)
    monkeypatch.setattr(socket, "getaddrinfo", resolve_test_names)
    async with FakeT3(ssl=tls) as server:
        yield server


@pytest.mark.asyncio
async def test_saved_probe_pins_identity_and_migration_preserves_binding(api, t3, secure_t3, db):
    connection = await connect(api, t3, is_enabled=False)
    path = f"{BASE}/{connection['id']}"
    candidate = f"https://t3.test:{secure_t3.port}"
    moved = {"base_url": candidate, "revision": connection["revision"], "confirm_token_reuse": True}
    assert (await api.patch(path, json=moved)).json()["detail"]["code"] == "environment_unverified"
    tested = await api.post(f"{path}/test")
    assert tested.status_code == 200 and TOKEN not in tested.text
    assert [name for name, _ in t3.rpcs] == ["subscribeServerConfig"]
    connection = (await api.patch(path, json={"is_enabled": True})).json()
    await eventually(lambda: t3_code.manager.accounts(connection["id"]))
    connection = (await api.get(BASE)).json()[0]
    config = await bind(api, connection)
    assert len(await rows(db, UsageSnapshot)) == 1
    (original,) = await rows(db, T3Connection)
    secure_t3.providers = t3.providers

    moved["revision"] = connection["revision"]
    assert (await api.post(f"{path}/test", json=moved)).status_code == 200
    assert (await rows(db, T3Connection))[0].base_url == t3.url
    assert (await api.patch(path, json=moved | {"confirm_token_reuse": False})).json()["detail"][
        "code"
    ] == "confirm_token_reuse"
    changed = await api.patch(path, json=moved)
    assert changed.status_code == 200 and TOKEN not in changed.text
    assert changed.json()["base_url"] == candidate
    assert (await rows(db, T3Connection))[0].encrypted_token == original.encrypted_token
    await eventually(lambda: len(secure_t3.sockets) == 1 and not t3.sockets)
    assert [snapshot.config_revision for snapshot in await rows(db, UsageSnapshot)] == [1]
    async with db() as session:
        assert (await session.get(T3Binding, config["id"])).connection_id == connection["id"]
    assert secure_t3.upstream_requests == t3.upstream_requests == 0
    assert {name for name, _ in secure_t3.rpcs} == {"subscribeServerConfig"}

    moved.update(base_url=secure_t3.url, revision=changed.json()["revision"])
    assert (await api.patch(path, json=moved)).status_code == 200
    assert (await api.patch(path, json={"base_url": t3.url, "token": "new-private-token-123456789"})).json()["detail"][
        "code"
    ] == "https_downgrade"


@pytest.mark.asyncio
async def test_stored_token_candidate_failures_leave_the_working_origin(api, t3, secure_t3, db, monkeypatch):
    connection = await connect(api, t3)
    path = f"{BASE}/{connection['id']}"
    moved = {"base_url": secure_t3.url, "revision": connection["revision"], "confirm_token_reuse": True}
    secure_t3.environment_id = "different-env"
    for method, url in [(api.patch, path), (api.post, f"{path}/test")]:
        response = await method(url, json=moved)
        assert response.json()["detail"]["code"] == "server_identity_changed"
    assert all(token is None for _, token in secure_t3.http)

    # A copied descriptor cannot make a certificate for a different hostname valid.
    secure_t3.environment_id = t3.environment_id
    secure_t3.http.clear()
    refused = await api.patch(path, json=moved | {"base_url": f"https://wrong.test:{secure_t3.port}"})
    assert refused.json()["detail"]["code"] == "tls_failed"
    assert secure_t3.http == []

    # A second lookup would point at a blocked address. The probe must finish
    # against the one TLS endpoint selected for the descriptor.
    answers = []
    resolve = socket.getaddrinfo

    def attempt_rebind(host, port, *args, **kwargs):
        if host == "t3.test":
            answers.append(host)
            host = "127.0.0.1" if len(answers) == 1 else "169.254.169.254"
        return resolve(host, port, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(socket, "getaddrinfo", attempt_rebind)
        candidate = moved | {"base_url": f"https://t3.test:{secure_t3.port}"}
        assert (await api.post(f"{path}/test", json=candidate)).status_code == 200
    assert answers == ["t3.test"]
    secure_t3.http.clear()
    refused = await api.patch(path, json=moved | {"trusted_private": False})
    assert refused.json()["detail"]["code"] == "address_blocked"
    secure_t3.redirect = "/.well-known/t3/environment"
    assert (await api.patch(path, json=moved)).json()["detail"]["code"] == "redirect_refused"
    assert all(token is None for _, token in secure_t3.http)
    secure_t3.redirect = None
    secure_t3.session_status = 401
    assert (await api.patch(path, json=moved)).json()["detail"]["code"] == "auth_failed"
    (saved,) = await rows(db, T3Connection)
    assert (saved.base_url, saved.revision, saved.environment_id) == (t3.url, connection["revision"], t3.environment_id)
    assert (await api.get(BASE)).json()[0]["status"] == "connected"


@pytest.mark.asyncio
async def test_new_address_and_token_require_environment_and_account_confirmation(api, t3, secure_t3, db, monkeypatch):
    t3.providers = [with_credits(codex(), {"availableCount": 2})]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    path = f"{BASE}/{connection['id']}"
    secure_t3.environment_id = "different-env"
    replacement = "replacement-t3-token-123456789"
    monkeypatch.setattr("fake_t3.TOKEN", replacement)
    payload = {"base_url": secure_t3.url, "revision": connection["revision"], "token": replacement}
    assert (await api.patch(path, json=payload)).json()["detail"]["code"] == "server_identity_changed"
    assert all(token is None for _, token in secure_t3.http)
    payload["confirm_environment_change"] = True
    secure_t3.providers = [codex(email="different@example.com")]
    assert (await api.post(f"{path}/test", json=payload)).json()["detail"]["code"] == "environment_accounts_changed"
    secure_t3.providers = [codex()]
    tested = await api.post(f"{path}/test", json=payload)
    assert tested.status_code == 200 and tested.json()["environment_changed"]
    payload["environment_ref"] = tested.json()["environment_ref"]
    secure_t3.environment_id = "another-candidate"
    secure_t3.http.clear()
    assert (await api.patch(path, json=payload)).json()["detail"]["code"] == "server_identity_changed"
    assert all(token is None for _, token in secure_t3.http)
    secure_t3.environment_id = "different-env"
    changed = await api.patch(path, json=payload)
    assert changed.status_code == 200, changed.text
    assert (await usage(api, config["id"]))["config"]["source"] == "t3_code"
    assert (await rows(db, ProviderConfig))[0].usage_revision == 2
    assert (await rows(db, T3Connection))[0].environment_id == "different-env"
    # Credits of the earlier environment never carry over to the new one.
    async with db() as session:
        assert (await session.get(T3Binding, config["id"])).reset_credits is None
    assert "reset_credits_available" not in metrics(await usage(api, config["id"]))


@pytest.mark.asyncio
async def test_token_never_follows_an_edited_address(api, t3, db):
    connection = await connect(api, t3)
    async with FakeT3() as thief:
        refused = await api.patch(f"{BASE}/{connection['id']}", json={"base_url": thief.url})
        assert (refused.status_code, refused.json()["detail"]["code"]) == (409, "reuse_requires_https")
        assert thief.http == []
    (stored,) = await rows(db, T3Connection)
    assert stored.base_url == t3.url


@pytest.mark.asyncio
async def test_replaced_server_is_refused_until_a_token_is_entered(api, t3, monkeypatch):
    connection = await connect(api, t3)
    await sync(api, connection)
    t3.environment_id = "env-2"
    t3.http.clear()
    await t3.drop()

    async def refused():
        return (await sync(api, connection))["error"] == "server_identity_changed"

    await eventually(refused)
    assert not [token for _, token in t3.http if token]
    replacement = "new-environment-token-123456789"
    monkeypatch.setattr("fake_t3.TOKEN", replacement)
    path = f"{BASE}/{connection['id']}"
    proposal = {
        "token": replacement,
        "base_url": t3.url,
        "revision": connection["revision"],
        "confirm_environment_change": True,
    }
    tested = await api.post(f"{path}/test", json=proposal)
    assert tested.status_code == 200, tested.text
    updated = await api.patch(path, json=proposal | {"environment_ref": tested.json()["environment_ref"]})
    assert updated.status_code == 200, updated.text
    await eventually(lambda: t3_code.manager.accounts(connection["id"]))


@pytest.mark.asyncio
async def test_result_of_an_outdated_sync_is_discarded(api, t3, db):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    accounts = parse_accounts([codex(session=99)], CryptoService(settings.encryption_key).t3_account_hash)
    async with db() as session:
        revision = (await session.get(T3Connection, connection["id"])).revision
    await api.patch(f"{BASE}/{connection['id']}", json={"stale_after_minutes": 30})
    async with db() as session:
        with pytest.raises(importer.Superseded):
            await importer.import_accounts(session, connection["id"], revision, accounts)
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 60


@pytest.mark.asyncio
async def test_concurrent_manual_syncs_share_one_connection(api, t3, db):
    connection = await connect(api, t3)
    await bind(api, connection)
    await push(api, t3, connection, [codex(session=70, checked=now() + timedelta(seconds=1))])
    results = await asyncio.gather(*(sync(api, connection) for _ in range(8)))
    assert {item["status"] for item in results} == {"connected"}
    assert len(t3.rpcs) == 1 and len(await rows(db, UsageSnapshot)) == 2


@pytest.mark.asyncio
async def test_restart_resumes_enabled_connections(api, t3, monkeypatch):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    await t3_code.manager.stop()
    await eventually(lambda: not t3.sockets)
    fresh = T3ConnectionManager()
    monkeypatch.setattr(t3_code, "manager", fresh)
    fresh.start()
    await eventually(lambda: fresh.accounts(connection["id"]))
    await sync(api, connection)
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 60


def test_backoff_is_bounded():
    delays = [backoff_seconds(count, "unreachable") for count in range(1, 40)]
    assert min(delays) >= BACKOFF_MIN_SECONDS and max(delays) == BACKOFF_MAX_SECONDS
    assert delays[0] < delays[2] < delays[4]
    assert backoff_seconds(1, "auth_failed") == BACKOFF_MAX_SECONDS


# --- Exposure -------------------------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_nothing_private_is_stored_returned_or_logged(api, t3, db, caplog):
    caplog.set_level(logging.DEBUG)
    connection = await connect(api, t3)
    config = await bind(api, connection)
    seen = [json.dumps(connection), json.dumps(config)]
    for path in (BASE, "/api/v1/usage", "/api/v1/configs", "/api/v1/homepage"):
        seen.append((await api.get(path)).text)
    seen.append((await api.post(f"{BASE}/{connection['id']}/test")).text)
    async with db() as session:
        for table in ("t3_connections", "t3_bindings", "provider_configs", "usage_snapshots", "usage_observations"):
            seen.append(str((await session.execute(text(f"SELECT * FROM {table}"))).all()))
    own = [item for item in caplog.records if item.name not in {"websockets.server", "aiosqlite"}]
    seen += [item.getMessage() for item in own]
    text_seen = "\n".join(seen)
    assert "S•••@e•••" in text_seen  # the masked hint is only shown to the admin
    assert not [secret for secret in SENTINELS if secret in text_seen]
    assert EMAIL.lower() not in text_seen.lower()


@pytest.mark.parametrize("scopes", [["usage:read", "configs:read"], ["poll:write", "datasources:read"]])
@pytest.mark.asyncio
async def test_connections_are_admin_only(api, t3, db, scopes):
    connection = await connect(api, t3)
    async with db() as session:
        _, token = await create_api_token_record("scoped", scopes, None, session)
    one = f"{BASE}/{connection['id']}"
    body = {"instance_id": "codex", "account_ref": "x"}
    calls = [
        ("GET", BASE, None),
        ("POST", BASE, {}),
        ("POST", f"{BASE}/test", {}),
        ("PATCH", one, {"is_enabled": False}),
        ("DELETE", one, None),
        ("POST", f"{one}/test", None),
        ("POST", f"{one}/sync", None),
        ("POST", f"{one}/bindings", body),
        ("DELETE", f"{BASE}/bindings/1", None),
    ]
    for headers in ({"Authorization": f"Bearer {token}"}, {"Authorization": ""}):
        for method, path, data in calls:
            response = await api.request(method, path, json=data, headers=headers)
            assert response.status_code in {401, 403}, (method, path, response.status_code)


@pytest.mark.asyncio
async def test_rejected_input_is_not_echoed(api):
    response = await api.post(BASE, json={"name": "x", "base_url": "https://a.example", "token": 5, "leak": "secret-v"})
    assert response.status_code == 422 and "secret-v" not in response.text
    response = await api.post(BASE, json={"name": "x", "base_url": "https://u:secret-v@a.example", "token": TOKEN})
    assert response.status_code == 400 and "secret-v" not in response.text


@pytest.mark.asyncio
async def test_connection_test_reports_problems_and_changes_nothing(api, t3, db):
    body = {"base_url": t3.url, "token": TOKEN, "trusted_private": True}
    good = await api.post(f"{BASE}/test", json=body)
    assert good.status_code == 200 and good.json()["server_version"] == "0.1.17"
    assert (await api.post(f"{BASE}/test", json=body | {"trusted_private": False})).json()["detail"]["code"] == (
        "insecure_transport"
    )
    t3.permissions = ["orchestration:read", "terminal:operate"]
    assert (await api.post(f"{BASE}/test", json=body)).json()["detail"]["code"] == "excess_permissions"
    assert await rows(db, T3Connection) == [] and t3.upstream_requests == 0
    async with db() as session:
        assert await session.scalar(select(func.count()).select_from(ProviderConfig)) == 0


@pytest.mark.asyncio
async def test_duplicate_connection_name(api, t3):
    await connect(api, t3)
    response = await api.post(BASE, json={"name": "home", "base_url": t3.url, "token": TOKEN, "trusted_private": True})
    assert (response.status_code, response.json()["detail"]["code"]) == (409, "name_in_use")


# --- Found by the independent audit ------------------------------------------------------------


@pytest.mark.asyncio
async def test_homepage_handles_direct_and_imported_providers_together(api, t3, db):
    direct = await direct_codex(db)
    async with db() as session:
        session.add(
            UsageSnapshot(
                provider_config_id=direct,
                provider="codex",
                config_revision=1,
                status="healthy",
                summary="ok",
                metrics=[],
                raw={},
                checked_at=now(),
            )
        )
        await session.commit()
    await bind(api, await connect(api, t3))
    payload = (await api.get("/api/v1/homepage", headers=ADMIN)).json()
    assert payload["configured_providers"] == 2 and payload["latest_check"].endswith("+00:00")


@pytest.mark.asyncio
async def test_missing_workspace_does_not_hide_a_duplicate(api, t3):
    t3.providers = [codex(instance_id="one"), codex(instance_id="two", workspace=None)]
    connection = await connect(api, t3)
    first = await bind(api, connection, 0)
    detail = await bind(api, connection, 1, status=409)
    assert detail["detail"]["code"] == "possible_duplicate" and detail["detail"]["config_ids"] == [first["id"]]
    await bind(api, connection, 1, confirm_separate_account=True)


@pytest.mark.asyncio
async def test_workspace_appearing_later_needs_confirmation_but_is_no_switch(api, t3):
    t3.providers = [codex(workspace=None)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    connection = await push(api, t3, connection, [codex(session=70)])
    row = await usage(api, config["id"])
    assert "reports a workspace" in row["latest"]["summary"] and "another account" not in row["latest"]["summary"]
    assert metrics(row)["session_remaining_percent"] == 60
    await bind(api, connection, 0, config_id=config["id"], confirm_separate_account=True)
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 30


@pytest.mark.asyncio
async def test_revised_reading_with_an_old_time_adds_no_second_point(api, t3, db):
    at = now() - timedelta(minutes=2)
    t3.providers = [codex(session=40, checked=at)]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    await push(api, t3, connection, [codex(session=60, checked=at)])
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 40
    assert len(await rows(db, UsageSnapshot)) == 1
    await push(api, t3, connection, [codex(session=60, checked=at + timedelta(minutes=1))])
    history = [item.metrics[0]["value"] for item in await rows(db, UsageSnapshot)]
    assert history == [60, 40]
    points = [
        item
        for item in await rows(db, UsageObservation)
        if item.metric == "session_remaining_percent" and item.kind == "point"
    ]
    assert sorted(item.value for item in points) == [40, 60]


@pytest.mark.asyncio
async def test_unused_fields_do_not_cut_off_history(api, t3):
    config = await bind(api, await connect(api, t3))
    response = await api.patch(f"/api/v1/configs/{config['id']}", json={"extra": {"note": "x"}})
    assert response.status_code == 200, response.text
    assert len((await api.get(f"/api/v1/configs/{config['id']}/history")).json()) == 1


def test_unavailable_quota_is_explained_even_without_an_identity():
    binding = _binding()
    account = replace(_account(), account_key=None, unavailable="no_data", windows=())
    assert importer.apply_reading(binding, account, now()) is False
    assert binding.problem == "no_data"


@pytest.mark.asyncio
async def test_manual_sync_waits_for_a_round_that_began_after_it(api, t3, monkeypatch):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    manager = t3_code.manager
    original, entered, release = manager._sync, asyncio.Event(), asyncio.Event()

    async def slow(runtime, server):
        result = await original(runtime, server)
        if not release.is_set():
            entered.set()
            await release.wait()
        return result

    monkeypatch.setattr(manager, "_sync", slow)
    first = asyncio.create_task(manager.sync_now(connection["id"]))
    await entered.wait()
    # This round has already read its data.
    await t3.push([codex(session=90)])
    await eventually(lambda: manager.accounts(connection["id"])[0].windows[0].used == 90)
    second = asyncio.create_task(manager.sync_now(connection["id"]))
    await asyncio.sleep(0)
    release.set()
    await asyncio.gather(first, second)
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 10


@pytest.mark.asyncio
async def test_database_error_while_applying_settings_is_retried(api, t3, monkeypatch):
    connection = await connect(api, t3)
    manager = t3_code.manager
    sessions, failures = manager._sessions, []

    def flaky():
        if not failures:
            failures.append(1)
            raise RuntimeError("database down")
        return sessions()

    monkeypatch.setattr(manager_module, "backoff_seconds", lambda *_: 0.01)
    monkeypatch.setattr(manager, "_sessions", flaky)
    await manager.apply(connection["id"])
    await eventually(lambda: manager.accounts(connection["id"]))
    assert failures


@pytest.mark.asyncio
async def test_settings_changed_without_apply_are_picked_up(api, t3, db):
    connection = await connect(api, t3)
    manager = t3_code.manager
    async with db() as session:
        await session.execute(update(T3Connection).values(revision=T3Connection.revision + 1, is_enabled=False))
        await session.commit()
    await manager.sync_now(connection["id"])
    await eventually(lambda: connection["id"] not in manager._runtimes)
    await eventually(lambda: not t3.sockets)
    await manager.stop()
    await manager.apply(connection["id"])
    assert not manager._runtimes


# --- Second audit: health, races, identity and sync results --------------------------------------


def go(instance_id="opencode", fingerprint="key-1", used=40, **kwargs):
    """An OpenCode account, which T3 identifies only by its API key."""
    item = provider(
        instance_id, "opencode", email=None, workspace=None, windows=[window("go_rolling", "session", used)], **kwargs
    )
    item["usageLimits"]["credentialFingerprint"] = fingerprint
    return item


def _unusable(name):
    limits = {"checkedAt": iso(now())}
    return {
        "instance_missing": [],
        "identity_unavailable": [codex(email=None)],
        "needs_usage_access": [provider(usageLimits=limits | {"needsUsageAccess": True, "windows": []})],
        "unsupported": [provider(usageLimits=limits | {"unavailable": {"reason": "unsupported"}, "windows": []})],
        "no_data": [provider()],
        "invalid_data": [codex(session=140, weekly=-1)],
        "clock_skew": [codex(checked=now() + timedelta(hours=1))],
    }[name]


@pytest.mark.parametrize(
    ("problem", "state"),
    [
        ("instance_missing", "unavailable"),
        ("identity_unavailable", "unavailable"),
        ("needs_usage_access", "unavailable"),
        ("unsupported", "unavailable"),
        ("no_data", "unavailable"),
        ("invalid_data", "failed"),
        ("clock_skew", "failed"),
    ],
)
@pytest.mark.asyncio
async def test_a_problem_is_never_reported_as_healthy(api, t3, db, problem, state):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    capacity = f"/api/v1/analytics/providers/{config['id']}/capacity"
    assert (await usage(api, config["id"]))["health"]["status"] == "healthy"
    assert (await api.get(capacity)).json()["is_stale"] is False

    result = await push(api, t3, connection, _unusable(problem))
    row = await usage(api, config["id"])
    view = row["latest"]["raw"]["t3_code"]
    # The reading itself is seconds old: only the problem makes the difference.
    assert view["windows"]["session"]["status"] == "stale"
    assert (view["problem"], view["state"]) == (problem, state)
    assert view["needs_action"] is (problem == "needs_usage_access")
    assert row["latest"]["status"] != "healthy" and metrics(row)["session_remaining_percent"] == 60
    assert (row["health"]["status"], row["health"]["is_stale"]) == ("stale", True)
    assert row["health"]["latest_error"] == view["message"]

    page = (await api.get("/api/v1/homepage")).json()
    assert (page["healthy_providers"], page["degraded_providers"], page["list"][0]["status"]) == (0, 1, "stale")
    assert "5-Hour Usage Limit 60% left" in page["list"][0]["value"] and page["list"][0]["value"].endswith(")")
    assert (await api.get(capacity)).json()["is_stale"] is True
    overview = (await api.get("/api/v1/analytics/overview")).json()
    windows = [item for item in overview["providers"][0]["quota_windows"]]
    assert windows and all(item["is_stale"] for item in windows)

    # T3 itself is fine; whether the import is, is said separately.
    assert (result["status"], result["bindings"][0]["state"]) == ("connected", state)
    assert result["outcome"] == ("partial" if state == "failed" else "complete")

    # Once no window is left, nothing remains to fall back on.
    async with db() as session:
        binding = await session.get(T3Binding, config["id"])
        binding.windows = {name: item | {"resets_at": 1.0} for name, item in binding.windows.items()}
        await session.commit()
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "error" and row["latest"]["metrics"] == []

    await push(api, t3, connection, [codex(session=50, checked=now() + timedelta(seconds=1))])
    assert (await usage(api, config["id"]))["health"]["status"] == "healthy"


@pytest.mark.asyncio
async def test_analytics_follows_the_reading_not_the_sparse_history(api, t3, db):
    config = await bind(api, await connect(api, t3))
    await backdate(db, config["id"], minutes=20)
    capacity = (await api.get(f"/api/v1/analytics/providers/{config['id']}/capacity")).json()
    assert capacity["is_stale"] is True and capacity["capacity_used_pct"] == 20


async def _still_waiting(task):
    done, _ = await asyncio.wait({task}, timeout=0.3)
    return not done


@pytest.mark.parametrize("competing", ["rotation", "address", "delete"])
@pytest.mark.asyncio
async def test_candidate_cannot_overwrite_a_concurrent_change(api, t3, secure_t3, db, monkeypatch, competing):
    connection = await connect(api, t3)
    path = f"{BASE}/{connection['id']}"
    original = t3_code._probe
    entered, resume = asyncio.Event(), asyncio.Event()
    hostname = f"https://t3.test:{secure_t3.port}"

    async def blocked_probe(session, target):
        reply = await original(session, target)
        if target.base_url == hostname:
            entered.set()
            await resume.wait()
        return reply

    monkeypatch.setattr(t3_code, "_probe", blocked_probe)
    proposed = {"base_url": hostname, "confirm_token_reuse": True, "revision": connection["revision"]}
    migration = asyncio.create_task(api.patch(path, json=proposed))
    await asyncio.wait_for(entered.wait(), 5)
    try:
        if competing == "delete":
            assert (await api.delete(path)).status_code == 204
        elif competing == "address":
            assert (await api.patch(path, json=proposed | {"base_url": secure_t3.url})).status_code == 200
        else:
            replacement = "replacement-t3-token-123456789"
            monkeypatch.setattr("fake_t3.TOKEN", replacement)
            assert (await api.patch(path, json={"base_url": t3.url, "token": replacement})).status_code == 200
    finally:
        resume.set()
    result = await migration
    assert result.status_code == (404 if competing == "delete" else 409), result.text
    stored = await rows(db, T3Connection)
    assert not stored or stored[0].base_url == (secure_t3.url if competing == "address" else t3.url)
    if competing == "rotation":
        assert CryptoService(settings.encryption_key).decrypt(stored[0].encrypted_token) == replacement


@pytest.mark.asyncio
async def test_connection_can_be_disabled_if_stored_token_cannot_be_decrypted(api, t3, db):
    connection = await connect(api, t3)
    async with db() as session:
        await session.execute(update(T3Connection).values(encrypted_token="unusable"))
        await session.commit()
    result = await api.patch(f"{BASE}/{connection['id']}", json={"is_enabled": False, "base_url": t3.url})
    assert result.status_code == 200 and result.json()["is_enabled"] is False


@pytest.mark.asyncio
async def test_token_must_come_with_its_address(api, t3, db):
    connection = await connect(api, t3)
    refused = await api.patch(f"{BASE}/{connection['id']}", json={"token": "a-token-for-some-server"})
    assert (refused.status_code, refused.json()["detail"]["code"]) == (422, "address_required")
    (stored,) = await rows(db, T3Connection)
    assert CryptoService(settings.encryption_key).decrypt(stored.encrypted_token) == TOKEN


@pytest.mark.asyncio
async def test_edit_waiting_for_a_deletion_finds_nothing(api, t3, db):
    connection = await connect(api, t3, is_enabled=False)
    async with db() as session:
        await importer.lock_connection(session, connection["id"])
        edit = asyncio.create_task(api.patch(f"{BASE}/{connection['id']}", json={"is_enabled": True}))
        assert await _still_waiting(edit)
        await session.execute(delete(T3Connection))
        await session.commit()
    assert (await edit).status_code == 404
    assert t3.http == [] and t3_code.manager.accounts(connection["id"]) is None


@pytest.mark.parametrize("change", ["edit", "disable", "delete"])
@pytest.mark.asyncio
async def test_a_change_waits_for_an_import_and_then_ends_it(api, t3, db, monkeypatch, change):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    async with db() as session:
        revision = (await session.get(T3Connection, connection["id"])).revision
    ingest, entered, release = routes._ingest_observations, asyncio.Event(), asyncio.Event()

    async def paused(*args):
        entered.set()
        await release.wait()
        await ingest(*args)

    monkeypatch.setattr(routes, "_ingest_observations", paused)
    path = f"{BASE}/{connection['id']}"
    account_hash = CryptoService(settings.encryption_key).t3_account_hash

    def reading(used, seconds):
        return parse_accounts([codex(session=used, checked=now() + timedelta(seconds=seconds))], account_hash)

    async with db() as session:
        running = asyncio.create_task(importer.import_accounts(session, connection["id"], revision, reading(70, 1)))
        await entered.wait()
        changing = asyncio.create_task(
            api.delete(path)
            if change == "delete"
            else api.patch(path, json={"is_enabled": False} if change == "disable" else {"stale_after_minutes": 30})
        )
        # The settings cannot change between the revision check and the write.
        assert await _still_waiting(changing)
        release.set()
        assert await running == 0
        assert (await changing).status_code in {200, 204}
        with pytest.raises(importer.Superseded):
            await importer.import_accounts(session, connection["id"], revision, reading(90, 2))
            # A removed connection has no bindings left to visit.
            assert change == "delete"
            raise importer.Superseded
    assert metrics(await usage(api, config["id"]))["session_remaining_percent"] == 30


@pytest.mark.asyncio
async def test_failed_import_does_not_mark_the_binding_that_replaced_it(api, t3, db, monkeypatch):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    async with db() as session:
        revision = (await session.get(T3Connection, connection["id"])).revision

    async def fail(*_):
        raise ValueError

    mark = importer._mark_failed

    async def replaced_first(session, key):
        async with db() as other:
            row = await other.get(ProviderConfig, config["id"])
            row.usage_revision += 1
            old = await other.get(T3Binding, config["id"])
            values = {name: getattr(old, name) for name in ("connection_id", "instance_id", "driver", "account_key")}
            await other.delete(old)
            await other.flush()
            other.add(T3Binding(provider_config_id=config["id"], windows={}, **values))
            await other.commit()
        return await mark(session, key)

    monkeypatch.setattr(routes, "_ingest_observations", fail)
    monkeypatch.setattr(importer, "_mark_failed", replaced_first)
    accounts = parse_accounts([codex(session=99, checked=now() + timedelta(seconds=1))], _hash())
    async with db() as session:
        await importer.import_accounts(session, connection["id"], revision, accounts)
    async with db() as session:
        binding = await session.get(T3Binding, config["id"])
        assert (binding.problem, binding.windows) == (None, {})


def _hash():
    return CryptoService(settings.encryption_key).t3_account_hash


@pytest.mark.asyncio
async def test_accounts_read_under_old_settings_cannot_be_bound(api, t3, db):
    connection = await connect(api, t3)
    async with db() as session:
        # Changed, but the manager has not been told yet.
        await session.execute(update(T3Connection).values(revision=T3Connection.revision + 1))
        await session.commit()
    assert (await bind(api, connection, 0, 409))["detail"]["code"] == "not_connected"


@pytest.mark.asyncio
async def test_simultaneous_imports_see_each_other(api, t3, monkeypatch):
    first = await connect(api, t3)
    async with FakeT3([codex(workspace=None)]) as elsewhere:
        second = await connect(api, elsewhere, name="laptop")
        check, inside, most = t3_code._possible_duplicates, 0, 0

        async def slow(session, provider_id, key, exclude=None):
            nonlocal inside, most
            if exclude is not None:  # only reading for display
                return await check(session, provider_id, key, exclude)
            inside += 1
            most = max(most, inside)
            result = await check(session, provider_id, key, exclude)
            await asyncio.sleep(0.2)
            inside -= 1
            return result

        monkeypatch.setattr(t3_code, "_possible_duplicates", slow)

        def request(connection):
            account = connection["accounts"][0]
            body = {"instance_id": account["instance_id"], "account_ref": account["account_ref"]}
            return api.post(f"{BASE}/{connection['id']}/bindings", json=body)

        answers = await asyncio.gather(request(first), request(second))
    assert most == 1 and sorted(item.status_code for item in answers) == [201, 409]
    (refused,) = [item.json()["detail"]["code"] for item in answers if item.status_code == 409]
    assert refused == "possible_duplicate"


@pytest.mark.asyncio
async def test_another_credential_does_not_prove_another_account(api, t3):
    t3.providers = [go()]
    first = await bind(api, await connect(api, t3))
    async with FakeT3([go(fingerprint="key-2")]) as elsewhere:
        other = await connect(api, elsewhere, name="laptop")
        refused = await bind(api, other, 0, 409)
        assert (refused["detail"]["code"], refused["detail"]["config_ids"]) == ("possible_duplicate", [first["id"]])
        separate = await bind(api, other, 0, confirm_separate_account=True)
        listed = {row["config_id"]: row for item in (await api.get(BASE)).json() for row in item["bindings"]}
        assert listed[separate["id"]]["possible_duplicates"] == [first["id"]]
    async with FakeT3([go()]) as third:
        same = await connect(api, third, name="desktop")
        assert (await bind(api, same, 0, 409, confirm_separate_account=True))["detail"]["code"] == "already_imported"


@pytest.mark.asyncio
async def test_rotated_credential_pauses_until_confirmed(api, t3, db):
    t3.providers = [go()]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    connection = await push(api, t3, connection, [go(fingerprint="key-2", used=90)])
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "error" and "another credential" in row["latest"]["summary"]
    assert "another account" not in row["latest"]["summary"]
    assert metrics(row)["five_hour_remaining_percent"] == 60
    assert connection["bindings"][0]["state"] == "unconfirmed"
    await bind(api, connection, 0, config_id=config["id"], confirm_separate_account=True)
    assert metrics(await usage(api, config["id"]))["five_hour_remaining_percent"] == 10
    assert [item.config_revision for item in await rows(db, UsageSnapshot)] == [1, 2]


@pytest.mark.parametrize(
    ("one", "other", "possible"),
    [
        ("e.1:w", "e.2:w", False),
        ("e.1:w", "e.1:x", False),
        ("e.1:w", "e.1:", True),
        ("e.1:", "e.2:", False),
        ("c.1:", "c.2:", True),
        ("c.1:w", "c.2:x", False),
        ("c.1:", "e.1:w", True),
    ],
)
def test_only_proof_separates_accounts(one, other, possible):
    assert importer.may_be_same_account(one, other) is possible
    assert importer.may_be_same_account(other, one) is possible


@pytest.mark.asyncio
async def test_provider_cannot_be_switched_to_a_provably_different_account(api, t3, db):
    other = await direct_codex(db, "ws-9")
    connection = await connect(api, t3)
    refused = await bind(api, connection, 0, 409, config_id=other)
    assert refused["detail"]["code"] == "different_account"
    assert (await usage(api, other))["config"]["source"] == "direct"


@pytest.mark.asyncio
async def test_partial_sync_is_not_a_success(api, t3, monkeypatch):
    t3.providers = [codex(instance_id="work", workspace="ws-1"), codex(instance_id="home", workspace="ws-2")]
    connection = await connect(api, t3)
    broken = await bind(api, connection, 0)
    await bind(api, connection, 1)
    before = await sync(api, connection)
    assert (before["outcome"], before["failed_imports"]) == ("complete", 0)
    ingest = routes._ingest_observations

    async def fail(session, config, *args):
        if config.id == broken["id"]:
            raise ValueError
        await ingest(session, config, *args)

    monkeypatch.setattr(routes, "_ingest_observations", fail)
    later = now() + timedelta(seconds=1)
    readings = [
        codex(session=70, instance_id=name, workspace=workspace, checked=later)
        for name, workspace in (("work", "ws-1"), ("home", "ws-2"))
    ]
    result = await push(api, t3, connection, readings)
    assert (result["status"], result["error"]) == ("connected", None)
    assert (result["outcome"], result["failed_imports"]) == ("partial", 1)
    assert result["last_success_at"] == before["last_success_at"]
    assert result["last_attempt_at"] > before["last_attempt_at"]
    assert [item["state"] for item in result["bindings"]] == ["failed", "current"]
    row = await usage(api, broken["id"])
    assert row["health"]["status"] == "stale" and row["latest"]["status"] == "import failed"
    monkeypatch.setattr(routes, "_ingest_observations", ingest)
    result = await sync(api, connection)
    assert result["outcome"] == "complete" and result["last_success_at"] > before["last_success_at"]


@pytest.mark.asyncio
async def test_database_outage_keeps_the_subscription_and_is_not_a_success(api, t3, monkeypatch):
    connection = await connect(api, t3)
    await bind(api, connection)

    async def locked(*_):
        raise OperationalError("private", {}, Exception("database is locked"))

    monkeypatch.setattr(manager_module, "import_accounts", locked)
    result = await sync(api, connection)
    assert (result["status"], result["outcome"]) == ("connected", "unconfirmed")
    monkeypatch.setattr(manager_module, "import_accounts", importer.import_accounts)
    assert (await sync(api, connection))["outcome"] == "complete"
    assert len(t3.rpcs) == 1  # reopening would make T3 look up its editors again


@pytest.mark.asyncio
async def test_manual_sync_that_times_out_says_so(api, t3, monkeypatch):
    connection = await connect(api, t3)
    release = asyncio.Event()

    async def stuck(*_):
        await release.wait()
        return 0

    monkeypatch.setattr(manager_module, "import_accounts", stuck)
    monkeypatch.setattr(manager_module, "MANUAL_SYNC_TIMEOUT_SECONDS", 0.05)
    assert (await sync(api, connection))["outcome"] == "unconfirmed"
    release.set()


@pytest.mark.asyncio
async def test_failed_connection_is_a_failed_sync(api, t3):
    connection = await connect(api, t3)
    t3.version = "0.1.18"
    await t3.drop()

    async def refused():
        return (await sync(api, connection))["error"] == "unaudited_version"

    await eventually(refused)
    t3.http.clear()
    result = await sync(api, connection)
    assert (result["outcome"], result["status"]) == ("failed", "error")
    # An updated T3 Code gets neither the token nor a subscription.
    assert {token for _, token in t3.http} <= {None} and len(t3.rpcs) == 1


@pytest.mark.asyncio
async def test_manual_sync_awaits_a_reconnect_that_is_under_way(api, t3, monkeypatch):
    connection = await connect(api, t3)
    manager = t3_code.manager
    runtime = manager._runtimes[connection["id"]]
    entered, release, opened = asyncio.Event(), asyncio.Event(), manager_module.open_session

    def slow(*args):
        context = opened(*args)

        class Wrapped:
            async def __aenter__(self):
                entered.set()
                await release.wait()
                return await context.__aenter__()

            async def __aexit__(self, *error):
                return await context.__aexit__(*error)

        return Wrapped()

    monkeypatch.setattr(manager_module, "open_session", slow)
    monkeypatch.setattr(manager_module, "MANUAL_RECONNECT_SECONDS", 60.0)
    monkeypatch.setattr(manager_module, "backoff_seconds", lambda *_: 0.01)
    await t3.drop()
    await entered.wait()
    assert runtime.finished
    waiting = asyncio.create_task(manager.sync_now(connection["id"]))
    assert await _still_waiting(waiting)
    release.set()
    assert await waiting is True and manager.accounts(connection["id"])


@pytest.mark.asyncio
async def test_shutdown_does_not_wait_for_servers_one_by_one():
    manager = T3ConnectionManager()
    closing = asyncio.Barrier(3)
    started = asyncio.Barrier(4)

    async def unresponsive():
        try:
            await started.wait()
            await asyncio.Event().wait()
        finally:
            await closing.wait()  # only passes when all are closing together

    for number in range(3):
        runtime = manager._runtimes[number] = manager_module._Runtime(number)
        runtime.task = asyncio.create_task(unresponsive())
    await started.wait()
    async with asyncio.timeout(2):
        await manager.stop()
    assert not manager._runtimes


@pytest.mark.asyncio
async def test_stopping_lets_database_work_finish(api, t3, monkeypatch):
    """Cancelled half-way, a SQLite operation can keep the process from exiting."""
    connection = await connect(api, t3)
    entered, release, finished = asyncio.Event(), asyncio.Event(), []

    async def slow(*_):
        entered.set()
        await release.wait()
        finished.append(True)
        return 0

    monkeypatch.setattr(manager_module, "import_accounts", slow)
    t3_code.manager._runtimes[connection["id"]].wake.set()
    await entered.wait()
    stopping = asyncio.create_task(t3_code.manager.stop())
    assert await _still_waiting(stopping) and not finished
    release.set()
    await stopping
    assert finished


# --- Found by the review of these fixes ----------------------------------------------------------


@pytest.mark.asyncio
async def test_a_task_that_a_library_is_cancelling_is_still_stopped():
    """httpx cancels its host task for a moment while connecting; that is not our cancellation."""
    manager = T3ConnectionManager()
    runtime = manager._runtimes[1] = manager_module._Runtime(1)
    inside, ended = asyncio.Event(), asyncio.Event()

    async def connecting():
        asyncio.current_task().cancel()
        try:
            await asyncio.sleep(0)
        except asyncio.CancelledError:
            inside.set()
            try:
                await asyncio.Event().wait()  # cancelling() is 1 all along
            finally:
                ended.set()

    runtime.task = asyncio.create_task(connecting())
    await inside.wait()
    assert runtime.task.cancelling() == 1
    async with asyncio.timeout(2):
        await manager._cancel(1)
    assert ended.is_set()


@pytest.mark.asyncio
async def test_saving_during_an_outage_does_not_look_like_a_recovery(api, t3, monkeypatch):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    monkeypatch.setattr(manager_module, "backoff_seconds", lambda *_: 60.0)
    await t3.drop()

    async def failed():
        return (await api.get(BASE)).json()[0]["error"]

    await eventually(failed)
    release = asyncio.Event()

    @asynccontextmanager
    async def hanging(*_):
        await release.wait()
        raise manager_module.T3Error("unreachable")
        yield

    monkeypatch.setattr(manager_module, "open_session", hanging)
    saved = (await api.patch(f"{BASE}/{connection['id']}", json={"name": "renamed"})).json()
    assert (saved["status"], saved["error"]) == ("connecting", None)
    assert (await usage(api, config["id"]))["health"]["status"] == "stale"
    assert (await api.get("/api/v1/homepage")).json()["healthy_providers"] == 0
    release.set()
    assert await eventually(failed) == "unreachable"


@pytest.mark.asyncio
async def test_overview_derives_nothing_from_a_value_that_is_not_current(api, t3):
    t3.providers = [codex(session=96, weekly=96)]
    connection = await connect(api, t3)
    await bind(api, connection)

    async def overview():
        return (await api.get("/api/v1/analytics/overview")).json()

    now_ = await overview()
    assert (now_["provider_pressure_pct"], now_["risks"][0]["state"]) == (96, "exhausted")
    await push(api, t3, connection, [codex(session=5, email="other@example.com")])
    then = await overview()
    assert (then["provider_pressure_pct"], then["risks"], then["highest_utilization"]) == (None, [], None)
    assert then["coverage"]["stale_or_unavailable_provider_count"] == 1
    assert then["providers"][0]["quality"] == "stale" and then["providers"][0]["utilization_pct"] == 96


@pytest.mark.asyncio
async def test_a_damaged_window_is_reported_and_its_sibling_used(api, t3):
    connection = await connect(api, t3)
    config = await bind(api, connection)
    result = await push(api, t3, connection, [codex(session=140, weekly=30, checked=now() + timedelta(seconds=1))])
    assert (result["outcome"], result["failed_imports"]) == ("partial", 1)
    row = await usage(api, config["id"])
    assert (row["health"]["status"], row["latest"]["raw"]["t3_code"]["problem"]) == ("stale", "invalid_data")
    assert metrics(row)["session_remaining_percent"] == 60 and metrics(row)["weekly_remaining_percent"] == 70


@pytest.mark.asyncio
async def test_a_removed_connection_id_is_not_reused(api, t3):
    first = await connect(api, t3, is_enabled=False)
    await api.delete(f"{BASE}/{first['id']}")
    assert (await connect(api, t3, is_enabled=False))["id"] > first["id"]


@pytest.mark.asyncio
async def test_connection_read_hides_superseded_session(api, t3, monkeypatch):
    connection = await connect(api, t3)
    entered, release = asyncio.Event(), asyncio.Event()
    apply = t3_code.manager.apply

    async def pause(connection_id):
        entered.set()
        await release.wait()
        await apply(connection_id)

    monkeypatch.setattr(t3_code.manager, "apply", pause)
    edit = asyncio.create_task(api.patch(f"{BASE}/{connection['id']}", json={"name": "renamed"}))
    try:
        async with asyncio.timeout(3):
            await entered.wait()
            row = (await api.get(BASE)).json()[-1]
            assert row["name"] == "renamed"
            assert row["status"] == "connecting"
            assert row["accounts"] is None
    finally:
        release.set()
        assert (await edit).status_code == 200


@pytest.mark.parametrize(("error", "needs_action"), [("auth_failed", True), ("unreachable", False), (None, False)])
def test_only_lasting_connection_errors_need_action(error, needs_action):
    seen = now()
    window_state = {"used": 40, "resets_at": None, "observed_at": seen.timestamp(), "changed_at": seen.timestamp()}
    binding = T3Binding(driver="codex", observed_at=seen, imported_at=seen, windows={"session": window_state})
    connection = T3Connection(name="home", is_enabled=True, stale_after_minutes=15, latest_error=error)
    view = importer.binding_view(binding, connection, seen)
    assert (view["state"], view["needs_action"]) == ("offline" if error else "current", needs_action)


def test_the_first_window_to_end_decides_how_long_a_reading_is_healthy():
    seen = now()
    base = {"used": 40, "observed_at": seen.timestamp(), "changed_at": seen.timestamp()}
    reset = seen + timedelta(minutes=5)
    windows = {"session": base | {"resets_at": reset.timestamp()}, "weekly": base | {"resets_at": None}}
    binding = T3Binding(driver="codex", observed_at=seen, imported_at=seen, windows=windows)
    connection = T3Connection(name="home", is_enabled=True, stale_after_minutes=15)
    health = importer.health_for_view(importer.binding_view(binding, connection, seen), connection, seen)
    assert (health["status"], health["fresh_until"]) == ("healthy", reset)
    later = reset + timedelta(seconds=1)
    assert importer.health_for_view(importer.binding_view(binding, connection, later), connection, later) == health | {
        "status": "stale",
        "is_stale": True,
        "fresh_until": None,
        "latest_error": "Some quota windows have reset or are out of date",
        "age_seconds": pytest.approx(301),
    }


def test_window_length_reaches_the_view_only_when_t3_reported_it():
    start = now()
    binding = _binding()
    account = _account(checked=start)
    windows = tuple(
        type(item)(item.id, item.kind, item.used, item.resets_at, 18_000.0 if item.id == "primary" else None)
        for item in account.windows
    )
    importer.apply_reading(
        binding,
        type(account)(
            **{name: getattr(account, name) for name in account.__slots__ if name != "windows"}, windows=windows
        ),
        start,
    )
    assert binding.windows["session"]["duration"] == 18_000.0
    assert "duration" not in binding.windows["weekly"]
    connection = T3Connection(id=1, name="x", is_enabled=True, stale_after_minutes=15)
    view = importer.binding_view(binding, connection, start)
    assert view["windows"]["session"]["window_seconds"] == 18_000.0
    assert view["windows"]["weekly"]["window_seconds"] is None
    # Windows stored before lengths were imported have none.
    binding.windows = {
        name: {k: v for k, v in window.items() if k != "duration"} for name, window in binding.windows.items()
    }
    assert importer.binding_view(binding, connection, start)["windows"]["session"]["window_seconds"] is None


# --- Reset credits ---------------------------------------------------------------

CREDIT_FIXTURES = json.loads((Path(__file__).parent / "fixtures" / "t3_reset_credits.json").read_text())


def with_credits(item, credits):
    item["usageLimits"]["resetCredits"] = credits
    return item


def credits_view(row):
    return row["latest"]["raw"]["t3_code"]["reset_credits"]


@pytest.mark.parametrize(("driver", "fixture", "count"), [("codex", "codex", 2), ("claudeAgent", "claudeAgent", 3)])
@pytest.mark.asyncio
async def test_reset_credits_are_imported_passively_and_never_become_history(api, t3, db, driver, fixture, count):
    checked = now()
    item = codex(checked=checked) if driver == "codex" else provider("claude", driver, windows=CLAUDE, checked=checked)
    t3.providers = [with_credits(item, CREDIT_FIXTURES[fixture])]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    for _ in range(3):
        await sync(api, connection)
    row = await usage(api, config["id"])
    assert metrics(row)["reset_credits_available"] == count
    view = credits_view(row)
    assert view["available"] == count and view["status"] == "current"
    # Freshness is T3's own reading time, never the time of the import.
    assert datetime.fromisoformat(view["observed_at"]) == checked
    assert datetime.fromisoformat(view["fresh_until"]) == checked + timedelta(minutes=15)
    assert view["expires_at"].startswith("2099-")
    # A balance shown with the card: no history, no observation, no usage total.
    for snapshot in await rows(db, UsageSnapshot):
        assert "reset_credits_available" not in {metric["label"] for metric in snapshot.metrics}
    assert "reset_credits_available" not in {obs.metric for obs in await rows(db, UsageObservation)}
    # Only the one subscription was ever sent, and nothing reached a provider.
    assert {method for method, _ in t3.rpcs} == {"subscribeServerConfig"}
    assert t3.upstream_requests == 0


@pytest.mark.asyncio
async def test_confirmed_zero_missing_and_malformed_reset_credits(api, t3):
    t3.providers = [with_credits(codex(), CREDIT_FIXTURES["codexNoneLeft"])]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    row = await usage(api, config["id"])
    assert metrics(row)["reset_credits_available"] == 0
    assert credits_view(row)["available"] == 0

    # T3 leaves them out when it does not know: the last count is not carried on.
    await push(api, t3, connection, [codex(session=50, checked=now() + timedelta(seconds=1))])
    row = await usage(api, config["id"])
    assert "reset_credits_available" not in metrics(row)
    assert credits_view(row) is None

    await push(api, t3, connection, [with_credits(codex(checked=now() + timedelta(seconds=2)), {"availableCount": 4})])
    assert metrics(await usage(api, config["id"]))["reset_credits_available"] == 4
    for step, bad in enumerate([{"availableCount": -1}, {"availableCount": 1.5}, {"availableCount": True}], start=3):
        damaged = with_credits(codex(session=10 * step, checked=now() + timedelta(seconds=step)), bad)
        await push(api, t3, connection, [damaged])
        row = await usage(api, config["id"])
        assert "reset_credits_available" not in metrics(row)
        # The windows of the same reading are still imported, and nothing is marked damaged.
        assert metrics(row)["session_remaining_percent"] == 100 - 10 * step
        assert row["latest"]["raw"]["t3_code"]["problem"] is None


@pytest.mark.asyncio
async def test_reset_credits_age_expire_and_are_not_current_for_alerts(api, t3, db):
    t3.providers = [with_credits(codex(), {"availableCount": 2})]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    rule = {"metric": "reset_credits_available", "direction": "decreasing", "warning": 3}
    response = await api.patch(f"/api/v1/configs/{config['id']}", json={"alert_thresholds": [rule]})
    assert response.status_code == 200, response.text
    assert (await usage(api, config["id"]))["alert_state"] == "warning"

    await backdate(db, config["id"], minutes=20)
    row = await usage(api, config["id"])
    assert credits_view(row)["status"] == "stale"
    assert metrics(row)["reset_credits_available"] == 2
    assert row["alert_state"] == "normal"
    assert [alert["metric"] for alert in row["historical_alerts"]] == ["reset_credits_available"]

    # A count whose soonest credit has expired is no longer known to be current.
    expired = {"availableCount": 2, "nextExpiresAt": iso(now() - timedelta(seconds=1))}
    await push(api, t3, connection, [with_credits(codex(checked=now() + timedelta(seconds=1)), expired)])
    assert credits_view(await usage(api, config["id"]))["status"] == "stale"

    # Banked credits belong to the account: windows that have ended do not age them.
    checked = now() + timedelta(seconds=2)
    ended = [
        window("primary", "session", 40, -timedelta(minutes=1), checked),
        window("secondary", "weekly", 20, -timedelta(minutes=1), checked),
    ]
    await push(api, t3, connection, [with_credits(provider(windows=ended, checked=checked), {"availableCount": 2})])
    row = await usage(api, config["id"])
    assert row["latest"]["raw"]["t3_code"]["state"] == "expired"
    assert credits_view(row)["status"] == "current"
    assert row["alert_state"] == "warning" and row["historical_alerts"] == []
    # T3 revising only the count under the same time is kept, not mistaken for a late reading.
    await push(api, t3, connection, [with_credits(provider(windows=ended, checked=checked), {"availableCount": 4})])
    assert credits_view(await usage(api, config["id"]))["available"] == 4


@pytest.mark.asyncio
async def test_reset_credits_follow_only_the_bound_account(api, t3, db):
    t3.providers = [with_credits(codex(workspace=None), {"availableCount": 5})]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    # Another account signs in to the same T3 instance.
    other = with_credits(codex(session=99, email="other@example.com", workspace=None), {"availableCount": 9})
    connection = await push(api, t3, connection, [other])
    row = await usage(api, config["id"])
    assert row["latest"]["raw"]["t3_code"]["state"] == "account_changed"
    assert credits_view(row) is None and "reset_credits_available" not in metrics(row)
    # A late, older reading of the bound account changes nothing either.
    async with db() as session:
        binding = await session.get(T3Binding, config["id"])
        stored = dict(binding.reset_credits)
        older = parse_accounts(
            [with_credits(codex(workspace=None, checked=now() - timedelta(hours=1)), {"availableCount": 1})],
            CryptoService(settings.encryption_key).t3_account_hash,
        )
        assert importer.apply_reading(binding, older[0], datetime.now(UTC)) is False
        assert binding.reset_credits == stored

    rebound = await bind(api, connection, 0, config_id=config["id"], confirm_separate_account=True)
    row = await usage(api, rebound["id"])
    assert metrics(row)["reset_credits_available"] == 9
    assert (await rows(db, ProviderConfig))[0].usage_revision == 2


@pytest.mark.asyncio
async def test_switching_back_to_the_direct_source_drops_imported_reset_credits(api, t3):
    t3.providers = [with_credits(provider("claude", "claudeAgent", windows=CLAUDE), CREDIT_FIXTURES["claudeAgent"])]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    assert metrics(await usage(api, config["id"]))["reset_credits_available"] == 3
    back = await api.delete(f"{BASE}/bindings/{config['id']}")
    assert back.status_code == 200, back.text
    row = await usage(api, config["id"])
    assert row["config"]["source"] == "direct"
    assert "reset_credits_available" not in metrics(row)


@pytest.mark.asyncio
async def test_drivers_without_reset_credit_support_ignore_them(api, t3):
    opencode = provider("go", "opencode", windows=[window("go_rolling", "session", 10)], workspace=None)
    t3.providers = [with_credits(opencode, {"availableCount": 3})]
    connection = await connect(api, t3)
    config = await bind(api, connection)
    row = await usage(api, config["id"])
    assert "reset_credits_available" not in metrics(row)
    assert credits_view(row) is None
