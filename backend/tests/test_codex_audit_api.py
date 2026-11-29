import asyncio
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from sqlalchemy import select

from app.api import routes
from app.main import app
from app.models import CodexRefreshOwnership, ProviderConfig
from app.providers.codex import CodexAdapter, CodexCredentials
from app.providers.registry import ADAPTERS

from test_api import db_session as api_db_fixture

# Reuse the API fixture without shadowing its imported name.
db_session = api_db_fixture


AUTH = {"Authorization": "Bearer test-admin-session-token-123"}


def client():
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test", headers=AUTH)


async def create(api, label, token, *, expiry=None):
    secret = CodexCredentials(f"{label}-access", token, expires_at=expiry).to_secret_json()
    return await api.post("/api/v1/configs", json={"provider": "codex", "label": label, "api_key": secret})


def mock_codex(monkeypatch, handler):
    class MockCodex(CodexAdapter):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs, transport=httpx.MockTransport(handler))

    monkeypatch.setitem(ADAPTERS, "codex", MockCodex)
    monkeypatch.setattr(routes, "_schedule_initial_poll", lambda _: None)


@pytest.mark.asyncio
async def test_codex_concurrent_imports_and_legacy_duplicate_cannot_exchange(db_session, monkeypatch, caplog):
    async def handler(request):
        pytest.fail("An unregistered duplicate must not reach upstream")

    mock_codex(monkeypatch, handler)
    token = "shared-refresh-fixture"
    async with client() as api:
        responses = await asyncio.gather(create(api, "first", token), create(api, "second", token))
        assert sorted(response.status_code for response in responses) == [201, 409]
        independent = await create(api, "independent", "different-refresh-fixture")
        assert independent.status_code == 201
        fingerprint = routes._crypto().codex_refresh_fingerprint(token)
        for response in [*responses, independent]:
            assert token not in response.text and fingerprint.hex() not in response.text
        async with db_session.begin() as session:
            config = ProviderConfig(
                provider="codex",
                label="unregistered duplicate",
                encrypted_api_key=routes._crypto().encrypt(CodexCredentials("old-access", token).to_secret_json()),
            )
            session.add(config)
            await session.flush()
            config_id = config.id
        poll = await api.post(f"/api/v1/configs/{config_id}/poll")
        assert poll.status_code == 200 and poll.json()["status"] == "error"
        assert "not uniquely owned" in poll.text
        assert token not in poll.text + caplog.text and fingerprint.hex() not in poll.text + caplog.text


@pytest.mark.asyncio
async def test_codex_poll_cooldown_rotation_and_reauthorization(db_session, monkeypatch):
    posts = 0
    usage_allowed = False

    async def handler(request):
        nonlocal posts
        if request.method == "POST":
            posts += 1
            return httpx.Response(
                200, json={"access_token": "new-access", "refresh_token": "rotated-refresh", "expires_in": 3600}
            )
        if usage_allowed:
            return httpx.Response(200, json={"plan_type": "Plus"})
        return httpx.Response(401, json={"error": "invalid_token"})

    mock_codex(monkeypatch, handler)
    async with client() as api:
        first = await create(api, "original", "original-refresh", expiry=datetime.now(UTC) + timedelta(hours=2))
        config_id = first.json()["id"]
        for _ in range(3):
            await routes._run_auto_poll_once()
        assert posts == 1
        crypto = routes._crypto()
        async with db_session() as session:
            cfg = await session.get(ProviderConfig, config_id)
            stored = CodexCredentials.from_secret_json(crypto.decrypt(cfg.encrypted_api_key))
            assert stored.recovery_not_before > datetime.now(UTC)
            assert (
                await session.get(CodexRefreshOwnership, crypto.codex_refresh_fingerprint("rotated-refresh"))
            ).config_id == config_id
            assert (
                await session.get(CodexRefreshOwnership, crypto.codex_refresh_fingerprint("original-refresh"))
            ).config_id is None
        assert (await create(api, "stale", "original-refresh")).status_code == 409
        assert (await create(api, "copy", "rotated-refresh")).status_code == 409
        usage_allowed = True
        assert (await api.post(f"/api/v1/configs/{config_id}/poll")).json()["status"] == "healthy"
        async with db_session() as session:
            cfg = await session.get(ProviderConfig, config_id)
            assert CodexCredentials.from_secret_json(crypto.decrypt(cfg.encrypted_api_key)).recovery_not_before is None

        async with db_session.begin() as session:
            cfg = await session.get(ProviderConfig, config_id)
            stored.refresh_state = "account_access"
            stored.retry_at = datetime.now(UTC) + timedelta(hours=24)
            cfg.encrypted_api_key = crypto.encrypt(stored.to_secret_json())

        async def exchange(*args, **kwargs):
            return CodexCredentials(
                "login-access", "login-refresh", expires_at=datetime.now(UTC) + timedelta(hours=2)
            ).to_secret_json()

        monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", exchange)
        started = await api.post("/api/v1/codex/oauth/browser/start", json={"config_id": config_id})
        flow_id = started.json()["flow_id"]
        completed = await api.post(f"/api/v1/codex/oauth/browser/{flow_id}/complete", json={"callback": "fixture-code"})
        assert completed.status_code == 200 and completed.json()["status"] == "completed"
        assert (await api.post(f"/api/v1/configs/{config_id}/poll")).json()["status"] == "healthy"
        assert posts == 1
        async with db_session() as session:
            cfg = await session.get(ProviderConfig, config_id)
            stored = CodexCredentials.from_secret_json(crypto.decrypt(cfg.encrypted_api_key))
            assert stored.refresh_state is None and stored.retry_at is None and stored.recovery_not_before is None
            assert cfg.usage_revision == 2
        assert (await create(api, "duplicate login", "login-refresh")).status_code == 409
        assert (await create(api, "retired rotation", "rotated-refresh")).status_code == 409
        owners = await api.get("/api/v1/configs")
        assert len(owners.json()) == 1
        assert all("fingerprint" not in config for config in owners.json())


@pytest.mark.asyncio
async def test_codex_rotated_token_conflict_keeps_existing_owner_and_fences_exchange(db_session, monkeypatch):
    posts = 0

    async def handler(request):
        nonlocal posts
        assert request.method == "POST"
        posts += 1
        return httpx.Response(200, json={"access_token": "new-access", "refresh_token": "occupied-refresh"})

    mock_codex(monkeypatch, handler)
    async with client() as api:
        source = await create(api, "source", "source-refresh")
        other = await create(api, "owner", "occupied-refresh")
        assert source.status_code == other.status_code == 201
        source_id, other_id = source.json()["id"], other.json()["id"]
        replacement = CodexCredentials("attempt-access", "occupied-refresh").to_secret_json()
        assert (await api.patch(f"/api/v1/configs/{source_id}", json={"api_key": replacement})).status_code == 409
        for _ in range(2):
            assert (await api.post(f"/api/v1/configs/{source_id}/poll")).json()["status"] == "error"
        assert posts == 1
        crypto = routes._crypto()
        async with db_session() as session:
            cfg = await session.get(ProviderConfig, source_id)
            assert CodexCredentials.from_secret_json(crypto.decrypt(cfg.encrypted_api_key)).refresh_state == "uncertain"
            assert (
                await session.get(CodexRefreshOwnership, crypto.codex_refresh_fingerprint("occupied-refresh"))
            ).config_id == other_id
            assert (
                await session.scalar(select(ProviderConfig.usage_revision).where(ProviderConfig.id == source_id))
            ) == 1
