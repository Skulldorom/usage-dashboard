"""T3 Code import end to end, against an instrumented synthetic server."""

import asyncio
import json
import logging
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.api import claude_code as claude_ingest
from app.api import routes, t3_code
from app.core.auth import _hash_secret, create_api_token_record
from app.core.config import settings
from app.core.crypto import CryptoService
from app.database import get_session
from app.main import app
from app.models import AdminCredential, ProviderConfig, T3Binding, T3Connection, UsageObservation, UsageSnapshot
from app.t3code import importer, manager as manager_module
from app.t3code.client import parse_accounts
from app.t3code.manager import BACKOFF_MAX_SECONDS, BACKOFF_MIN_SECONDS, T3ConnectionManager, backoff_seconds
from db_fixtures import fixture_engine
from fake_t3 import EMAIL, SENTINELS, TOKEN, FakeT3, codex, eventually, now, provider, window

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
async def test_repeated_sync_sends_nothing_to_t3(api, t3):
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
async def test_no_process_is_started(api, t3, monkeypatch):
    def refuse(*_, **__):
        raise AssertionError("a sync must not start a process")

    monkeypatch.setattr("subprocess.Popen.__init__", refuse)
    monkeypatch.setattr("os.posix_spawn", refuse)
    connection = await connect(api, t3)
    await bind(api, connection)
    await sync(api, connection)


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
    assert (await api.get("/api/v1/homepage")).json()["list"][0]["value"] == "Session 60% • Weekly 80%"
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
async def test_claude_is_listed_but_not_importable(api, t3, db):
    t3.providers = [provider("claude", "claudeAgent", windows=CLAUDE), codex(), provider("cursor", "cursor")]
    connection = await connect(api, t3)
    claude, _, cursor = connection["accounts"]
    assert "Anthropic" in claude["unsupported_reason"] and cursor["unsupported_reason"]
    assert (await bind(api, connection, 0, 422))["detail"]["code"] == "unsupported_account"
    await bind(api, connection, 1)  # the block does not affect other providers
    assert [item.provider for item in await rows(db, ProviderConfig)] == ["codex"]


@pytest.mark.asyncio
async def test_policy_block_also_stops_an_existing_binding(api, t3, monkeypatch):
    """The Claude path is complete, and closing the gate later stops it again."""
    t3.providers = [provider("claude", "claudeAgent", windows=CLAUDE)]
    blocked = dict(importer.POLICY_BLOCKED)
    monkeypatch.setattr(importer, "POLICY_BLOCKED", {})
    connection = await connect(api, t3)
    config = await bind(api, connection)
    row = await usage(api, config["id"])
    assert config["provider"] == "claude_code" and "collector" not in row["latest"]["raw"]
    assert metrics(row)["five_hour_remaining_percent"] == 75
    assert (await api.get("/api/v1/homepage")).json()["list"][0]["value"] == "Session/5h 75% • Weekly 50%"
    monkeypatch.setattr(importer, "POLICY_BLOCKED", blocked)
    t3.providers[0]["usageLimits"]["windows"][0]["usedPercent"] = 90
    await push(api, t3, connection, t3.providers)
    assert metrics(await usage(api, config["id"]))["five_hour_remaining_percent"] == 75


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
    assert len(await rows(db, UsageSnapshot)) == 1


@pytest.mark.asyncio
async def test_old_reading_is_stale_from_the_start(api, t3):
    t3.providers = [codex(checked=now() - timedelta(minutes=20))]
    config = await bind(api, await connect(api, t3))
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "stale" and row["health"]["is_stale"]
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
    assert (await api.get("/api/v1/homepage")).json()["list"][0]["value"] == "Session reset • Weekly 80%"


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
    return T3Binding(**{"driver": "codex", "account_key": "a:b", "instance_id": "codex", "windows": {}} | changes)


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
    connection = await connect(api, t3)
    config = await bind(api, connection)
    connection = await push(api, t3, connection, [codex(session=99, email="other@example.com")])
    row = await usage(api, config["id"])
    assert row["health"]["status"] == "error" and "another account" in row["latest"]["summary"]
    assert metrics(row)["session_remaining_percent"] == 60
    rebound = await bind(api, connection, 0, config_id=config["id"])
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
    updated = await api.patch(f"{BASE}/{connection['id']}", json={"token": "rotated-t3-token-0123456789"})
    assert updated.status_code == 200
    await eventually(lambda: t3_code.manager.accounts(connection["id"]))
    assert (await sync(api, connection))["error"] is None


@pytest.mark.asyncio
async def test_token_never_follows_an_edited_address(api, t3, db):
    connection = await connect(api, t3)
    async with FakeT3() as thief:
        refused = await api.patch(f"{BASE}/{connection['id']}", json={"base_url": thief.url})
        assert (refused.status_code, refused.json()["detail"]["code"]) == (422, "token_required")
        assert thief.http == []
    (stored,) = await rows(db, T3Connection)
    assert stored.base_url == t3.url


@pytest.mark.asyncio
async def test_replaced_server_is_refused_until_a_token_is_entered(api, t3):
    connection = await connect(api, t3)
    await sync(api, connection)
    t3.environment_id = "env-2"
    t3.http.clear()
    await t3.drop()

    async def refused():
        return (await sync(api, connection))["error"] == "server_identity_changed"

    await eventually(refused)
    assert not [token for _, token in t3.http if token]
    await api.patch(f"{BASE}/{connection['id']}", json={"token": TOKEN})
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
        assert await importer.import_accounts(session, connection["id"], revision, accounts) is False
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
    await bind(api, connection, 0, config_id=config["id"])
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
