import asyncio
import hashlib
import json
import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.api import routes
from app.api.routes import _crypto
from app.core.auth import _hash_secret
from app.core.config import Settings, settings
from app.database import get_session
from app.main import app
from app.models import AdminCredential, ApiToken, ProviderConfig, UsageSnapshot
from app.providers.base import Metric, ProviderAdapter, ProviderUsage
from app.providers.registry import ADAPTERS
from db_fixtures import fixture_engine


@pytest_asyncio.fixture(autouse=True)
async def db_session(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "homepage_allowed_hosts_raw", "")
    monkeypatch.setattr(settings, "snapshot_retention_days", 90)
    async with fixture_engine(f"sqlite+aiosqlite:///{tmp_path / 'fixture.db'}") as engine:
        Session = async_sessionmaker(engine, expire_on_commit=False)
        async with Session() as session:
            session.add(
                AdminCredential(
                    password_hash="test-only",
                    session_tokens=[
                        {
                            "token_hash": _hash_secret("test-admin-session-token-123"),
                            "expires_at": "2999-01-01T00:00:00+00:00",
                        }
                    ],
                )
            )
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


class FakeAdapter(ProviderAdapter):
    id = "fake"
    name = "Fake"
    description = "Fake test provider"
    default_base_url = "https://fake.example"
    metric_names = ["remaining"]

    async def fetch_usage(self) -> ProviderUsage:
        await asyncio.sleep(float(self.extra.get("delay", 0)))
        if self.api_key == "bad-key":
            raise ValueError("invalid test key")
        return ProviderUsage(
            status="healthy",
            summary=f"{self.api_key} ok",
            metrics=[Metric(label="remaining", value=42, unit="credits", maximum=100)],
            raw={"ok": True},
        )


class ParallelProbeAdapter(FakeAdapter):
    """FakeAdapter that records how many fetch_usage calls overlap.

    The poll endpoint must fan provider fetches out concurrently. Tracking the
    peak number of simultaneously-active fetches proves that deterministically,
    without relying on wall-clock timing (which is flaky on loaded CI runners).
    """

    id = "parallel-probe"
    name = "Parallel probe"
    active = 0
    max_active = 0

    async def fetch_usage(self) -> ProviderUsage:
        type(self).active += 1
        type(self).max_active = max(type(self).max_active, type(self).active)
        try:
            await asyncio.sleep(float(self.extra.get("delay", 0)))
        finally:
            type(self).active -= 1
        return ProviderUsage(
            status="healthy",
            summary=f"{self.api_key} ok",
            metrics=[Metric(label="remaining", value=42, unit="credits", maximum=100)],
            raw={"ok": True},
        )


@pytest.mark.asyncio
async def test_config_crud_and_homepage():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        providers = await client.get("/api/v1/providers")
        assert providers.status_code == 200
        auth = {"Authorization": "Bearer test-admin-session-token-123"}
        created = await client.post(
            "/api/v1/configs",
            json={"provider": "deepseek", "label": "main", "api_key": "sk-test"},
            headers=auth,
        )
        assert created.status_code == 201, created.text
        payload = created.json()
        assert payload["api_key_masked"] == "••••••••"
        assert "api_key" not in payload
        configs = await client.get("/api/v1/configs", headers=auth)
        assert len(configs.json()) == 1
        homepage = await client.get("/api/v1/homepage", headers=auth)
        assert homepage.status_code == 200
        assert homepage.json()["configured_providers"] == 1
        deleted = await client.delete(f"/api/v1/configs/{payload['id']}", headers=auth)
        assert deleted.status_code == 204


@pytest.mark.asyncio
async def test_providers_include_icons():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/providers")
    assert response.status_code == 200
    by_id = {provider["id"]: provider for provider in response.json()}
    assert by_id["openai"]["icon"]["viewBox"] == "0 0 600 600"
    assert by_id["openai"]["icon"]["path"].startswith("M557 245.5")
    assert by_id["codex"]["icon"]["path"] == by_id["openai"]["icon"]["path"]
    assert by_id["anthropic"]["icon"]["viewBox"] == "0 0 600 600"
    assert by_id["deepseek"]["icon"]["viewBox"] == "0 0 600 600"
    assert by_id["openrouter"]["icon"]["viewBox"] == "0 0 24 24"
    assert by_id["firecrawl"]["icon"]["viewBox"] == "0 0 50 72"
    assert by_id["opencode-go"]["icon"]["viewBox"] == "0 0 240 300"
    assert by_id["opencode-go"]["icon"]["path"] == "M180 60H60V120H180V60ZM240 300H0V0H240V300Z"
    assert [name for name, item in by_id.items() if item["icon"] and item["icon"]["color"]] == ["claude_code"]
    assert by_id["minimax"]["icon"] is None
    assert by_id["custom_http"]["icon"] is None


@pytest.mark.asyncio
async def test_claude_code_serves_the_official_spark():
    svg = (Path(__file__).parents[2] / "docs/public/icons/claude-spark.svg").read_bytes()
    # Git blob ID of the press kit file, so neither copy can be redrawn or replaced.
    assert hashlib.sha1(b"blob %d\0" % len(svg) + svg).hexdigest() == "64fe70ca8f5df8a42f00ea080c8102540840aae7"
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/providers")
    icon = next(provider["icon"] for provider in response.json() if provider["id"] == "claude_code")
    assert icon == {
        "viewBox": "0 0 94 94",
        "path": re.search(r'<path d="([^"]+)"', svg.decode())[1],
        "color": "#D97757",
    }


@pytest.mark.asyncio
async def test_create_config_auto_fills_blank_labels():
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        first = await client.post(
            "/api/v1/configs",
            json={"provider": "deepseek", "label": "", "api_key": "sk-test"},
            headers=auth,
        )
        second = await client.post(
            "/api/v1/configs",
            json={"provider": "deepseek", "api_key": "sk-test-2"},
            headers=auth,
        )

    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    assert first.json()["label"] == "main"
    assert second.json()["label"] == "deepseek-2"


@pytest.mark.asyncio
async def test_poll_status_reports_auto_poll_schedule(monkeypatch):
    from app.api import routes

    monkeypatch.setattr(settings, "auto_poll_enabled", True)
    monkeypatch.setattr(settings, "auto_poll_interval_minutes", 15)
    monkeypatch.setattr(routes, "_last_auto_polled_at", datetime(2026, 8, 14, 12, 0, tzinfo=UTC))
    monkeypatch.setattr(routes, "_next_auto_poll_at", datetime(2026, 8, 14, 12, 15, tzinfo=UTC))

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/poll/status", headers=auth)

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["auto_poll_enabled"] is True
    assert payload["interval_seconds"] == 900
    assert payload["last_polled_at"] == "2026-08-14T12:00:00+00:00"
    assert payload["next_poll_at"] == "2026-08-14T12:15:00+00:00"


@pytest.mark.asyncio
async def test_patch_config_base_url_null_clears_override(db_session):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        auth = {"Authorization": "Bearer test-admin-session-token-123"}
        created = await client.post(
            "/api/v1/configs",
            json={
                "provider": "deepseek",
                "label": "main",
                "api_key": "sk-test",
                "base_url": "https://api.example.test",
            },
            headers=auth,
        )
        assert created.status_code == 201, created.text
        await routes.wait_initial_polls()
        config_id = created.json()["id"]

        updated = await client.patch(f"/api/v1/configs/{config_id}", json={"base_url": None}, headers=auth)
        assert updated.status_code == 200, updated.text
        assert updated.json()["base_url"] is None

    async with db_session() as session:
        db_base_url = await session.scalar(select(ProviderConfig.base_url).where(ProviderConfig.id == config_id))
    assert db_base_url is None


@pytest.mark.asyncio
async def test_patch_config_rotates_secret_without_exposing_token(db_session):
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/configs",
            json={"provider": "deepseek", "label": "main", "api_key": "old-secret-token"},
            headers=auth,
        )
        assert created.status_code == 201, created.text
        config_id = created.json()["id"]

        updated = await client.patch(
            f"/api/v1/configs/{config_id}",
            json={"api_key": "new-secret-token"},
            headers=auth,
        )
        assert updated.status_code == 200, updated.text
        payload = updated.json()
        assert payload["api_key_masked"] == "••••••••"
        assert "api_key" not in payload
        assert "old-secret-token" not in updated.text
        assert "new-secret-token" not in updated.text

        listed = await client.get("/api/v1/configs", headers=auth)
        assert listed.status_code == 200, listed.text
        assert "old-secret-token" not in listed.text
        assert "new-secret-token" not in listed.text

    async with db_session() as session:
        encrypted = await session.scalar(select(ProviderConfig.encrypted_api_key).where(ProviderConfig.id == config_id))
    from app.api import routes

    crypto = routes._crypto()
    assert crypto.decrypt(encrypted) == "new-secret-token"


def test_admin_token_env_is_ignored_by_settings():
    configured = Settings(ENCRYPTION_KEY="x" * 32, ADMIN_TOKEN="legacy-static-admin-token-123")
    assert not hasattr(configured, "admin_token")


@pytest.mark.asyncio
async def test_openrouter_account_config_persists_mode_rotates_credential_and_polls(db_session, monkeypatch):
    class OpenRouterProbe(ProviderAdapter):
        id = "openrouter"
        name = "OpenRouter"
        description = "test"
        default_base_url = "https://openrouter.ai/api/v1"
        metric_names = []
        observed = []

        async def fetch_usage(self) -> ProviderUsage:
            type(self).observed.append((self.api_key, self.extra.copy()))
            return ProviderUsage(
                status="healthy",
                summary="9 account credits available",
                metrics=[
                    Metric("account_credit_balance", 9, "credits"),
                    Metric("account_credits_used", 1, "credits"),
                    Metric("account_credits_purchased", 10, "credits"),
                ],
                raw={"credits": {"total_credits": 10, "total_usage": 1}},
            )

    monkeypatch.setitem(ADAPTERS, "openrouter", OpenRouterProbe)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/configs",
            json={
                "provider": "openrouter",
                "label": "account",
                "api_key": "management-secret",
                "extra": {"monitoring_mode": "account_wide"},
            },
            headers=auth,
        )
        assert created.status_code == 201, created.text
        await routes.wait_initial_polls()
        config_id = created.json()["id"]
        assert created.json()["extra"] == {"monitoring_mode": "account_wide"}

        reloaded = await client.get("/api/v1/configs", headers=auth)
        assert reloaded.status_code == 200, reloaded.text
        assert reloaded.json()[0]["extra"] == {"monitoring_mode": "account_wide"}

        edited = await client.patch(f"/api/v1/configs/{config_id}", json={"label": "account credits"}, headers=auth)
        assert edited.status_code == 200, edited.text
        assert edited.json()["extra"] == {"monitoring_mode": "account_wide"}

        polled = await client.post(f"/api/v1/configs/{config_id}/poll", headers=auth)
        assert polled.status_code == 200, polled.text
        assert OpenRouterProbe.observed == [
            (
                "management-secret",
                {"monitoring_mode": "account_wide", "_analytics_revision": 1, "_analytics_state": {}},
            ),
            (
                "management-secret",
                {"monitoring_mode": "account_wide", "_analytics_revision": 1, "_analytics_state": {}},
            ),
        ]
        assert polled.json()["metrics"][0]["label"] == "account_credit_balance"

        homepage = await client.get("/api/v1/homepage", headers=auth)
        assert homepage.status_code == 200, homepage.text
        assert homepage.json()["list"][0]["value"] == "9 credits left"

        invalid_switches = [
            {"extra": {"monitoring_mode": "individual_key"}},
            {"api_key": None, "extra": {"monitoring_mode": "individual_key"}},
            {"api_key": "", "extra": {"monitoring_mode": "individual_key"}},
            {"api_key": "   ", "extra": {"monitoring_mode": "individual_key"}},
            {"api_key": "management-secret", "extra": {"monitoring_mode": "individual_key"}},
            {
                "api_key": "management-secret",
                "base_url": "https://openrouter-proxy.example/api/v1",
                "extra": {"monitoring_mode": "individual_key"},
            },
        ]
        for invalid_switch in invalid_switches:
            rejected = await client.patch(f"/api/v1/configs/{config_id}", json=invalid_switch, headers=auth)
            assert rejected.status_code == 422
            async with db_session() as session:
                config = await session.get(ProviderConfig, config_id)
                assert config.extra == {"monitoring_mode": "account_wide"}
                assert config.base_url is None
                assert _crypto().decrypt(config.encrypted_api_key) == "management-secret"

        switched = await client.patch(
            f"/api/v1/configs/{config_id}",
            json={"api_key": "individual-secret", "extra": {"monitoring_mode": "individual_key"}},
            headers=auth,
        )
        assert switched.status_code == 200, switched.text
        assert switched.json()["extra"] == {"monitoring_mode": "individual_key"}

    async with db_session() as session:
        config = await session.get(ProviderConfig, config_id)
        assert _crypto().decrypt(config.encrypted_api_key) == "individual-secret"


@pytest.mark.asyncio
async def test_openrouter_legacy_config_defaults_to_individual_mode(db_session, monkeypatch):
    class OpenRouterProbe(ProviderAdapter):
        id = "openrouter"
        name = "OpenRouter"
        description = "test"
        default_base_url = "https://openrouter.ai/api/v1"
        metric_names = []
        observed = []

        async def fetch_usage(self) -> ProviderUsage:
            type(self).observed.append((self.api_key, self.extra.copy()))
            return ProviderUsage(status="healthy", summary="legacy", metrics=[], raw={})

    monkeypatch.setitem(ADAPTERS, "openrouter", OpenRouterProbe)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with db_session() as session:
        config = ProviderConfig(
            provider="openrouter",
            label="legacy",
            encrypted_api_key=_crypto().encrypt("legacy-secret"),
            extra={},
        )
        session.add(config)
        await session.commit()
        config_id = config.id

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        polled = await client.post(f"/api/v1/configs/{config_id}/poll", headers=auth)

    assert polled.status_code == 200, polled.text
    assert OpenRouterProbe.observed == [("legacy-secret", {})]


@pytest.mark.asyncio
async def test_protected_routes_require_admin_auth():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        unauthorized = await client.get("/api/v1/configs")
        assert unauthorized.status_code == 401

        bad_token = await client.get("/api/v1/usage", headers={"Authorization": "Bearer wrong-token"})
        assert bad_token.status_code == 401

        homepage_without_auth = await client.get("/api/v1/homepage")
        assert homepage_without_auth.status_code == 401

        authorized = await client.get(
            "/api/v1/homepage",
            headers={"Authorization": "Bearer test-admin-session-token-123"},
        )
        assert authorized.status_code == 200


@pytest.mark.asyncio
async def test_static_admin_token_is_not_accepted():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get(
            "/api/v1/configs",
            headers={"Authorization": "Bearer legacy-static-admin-token-123"},
        )

    assert response.status_code == 401


@pytest.mark.asyncio
async def test_homepage_allows_usage_read_api_token_from_untrusted_host():
    admin = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/api-tokens",
            json={"name": "Homepage", "scopes": ["usage:read"]},
            headers=admin,
        )
        assert created.status_code == 201, created.text
        scoped = {"Authorization": f"Bearer {created.json()['token']}"}

        response = await client.get("/api/v1/homepage", headers=scoped)

    assert response.status_code == 200, response.text


@pytest.mark.asyncio
async def test_homepage_rejects_api_token_without_usage_read_scope():
    admin = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/api-tokens",
            json={"name": "History", "scopes": ["history:read"]},
            headers=admin,
        )
        assert created.status_code == 201, created.text
        scoped = {"Authorization": f"Bearer {created.json()['token']}"}

        response = await client.get("/api/v1/homepage", headers=scoped)

    assert response.status_code == 403


@pytest.mark.asyncio
async def test_homepage_allows_configured_hosts_without_admin_auth(monkeypatch):
    monkeypatch.setattr(settings, "homepage_allowed_hosts_raw", "usage.example.com,status.local")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://usage.example.com") as client:
        whitelisted = await client.get("/api/v1/homepage")
        assert whitelisted.status_code == 200, whitelisted.text

        with_port = await client.get("/api/v1/homepage", headers={"host": "status.local:3000"})
        assert with_port.status_code == 200, with_port.text

        not_whitelisted = await client.get("/api/v1/homepage", headers={"host": "private.example.com"})
        assert not_whitelisted.status_code == 401

        configs = await client.get("/api/v1/configs", headers={"host": "usage.example.com"})
        assert configs.status_code == 401


@pytest.mark.asyncio
async def test_homepage_provider_list_has_enabled_rows_with_preferred_usage(db_session):
    now = datetime.now(UTC)
    async with db_session() as session:
        firecrawl = ProviderConfig(
            provider="firecrawl",
            label="main",
            encrypted_api_key="encrypted",
            is_enabled=True,
        )
        codex = ProviderConfig(
            provider="codex",
            label="cloud",
            encrypted_api_key="encrypted",
            is_enabled=True,
        )
        disabled = ProviderConfig(
            provider="deepseek",
            label="disabled",
            encrypted_api_key="encrypted",
            is_enabled=False,
        )
        no_snapshot = ProviderConfig(
            provider="fake",
            label="scratch",
            encrypted_api_key="encrypted",
            is_enabled=True,
        )
        session.add_all([firecrawl, codex, disabled, no_snapshot])
        await session.flush()
        session.add_all(
            [
                UsageSnapshot(
                    provider_config_id=firecrawl.id,
                    provider="firecrawl",
                    status="healthy",
                    summary="generic account summary",
                    metrics=[
                        {"label": "usage_percent", "value": 82, "unit": "%"},
                        {
                            "label": "credits_remaining",
                            "value": 1200,
                            "unit": "credits",
                        },
                    ],
                    raw={},
                    checked_at=now,
                ),
                UsageSnapshot(
                    provider_config_id=codex.id,
                    provider="codex",
                    status="healthy",
                    summary="Pro - 54% session left",
                    metrics=[
                        {
                            "label": "session_remaining_percent",
                            "value": 54,
                            "unit": "%",
                            "maximum": 100,
                        },
                        {
                            "label": "weekly_remaining_percent",
                            "value": 76,
                            "unit": "%",
                            "maximum": 100,
                        },
                    ],
                    raw={},
                    checked_at=now,
                ),
                UsageSnapshot(
                    provider_config_id=disabled.id,
                    provider="deepseek",
                    status="healthy",
                    summary="should not render",
                    metrics=[{"label": "credits_remaining", "value": 999, "unit": "credits"}],
                    raw={},
                    checked_at=now,
                ),
            ]
        )
        await session.commit()

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/homepage", headers=auth)

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["configured_providers"] == 4
    assert payload["summary"] == "3/4 providers healthy"
    assert payload["list"] == [
        {
            "provider": "firecrawl",
            "config_id": firecrawl.id,
            "label": "Firecrawl",
            "value": "18% left • 1.2k credits left",
            "status": "healthy",
        },
        {
            "provider": "codex",
            "config_id": codex.id,
            "label": "OpenAI Codex",
            "value": "Session 54% left • Weekly 76% left",
            "status": "healthy",
        },
        {
            "provider": "fake",
            "config_id": no_snapshot.id,
            "label": "Fake",
            "value": "No usage snapshot yet",
            "status": "never_connected",
        },
    ]


def test_homepage_usage_text_shows_all_opencode_go_quota_windows():
    from app.api.routes import _homepage_usage_text

    metrics = [
        {"label": "five_hour_remaining_percent", "value": 91, "unit": "%"},
        {"label": "weekly_remaining_percent", "value": 73.5, "unit": "%"},
        {"label": "monthly_remaining_percent", "value": 48, "unit": "%"},
    ]

    assert (
        _homepage_usage_text(metrics, "generic summary", "opencode-go")
        == "Session 91% left • Weekly 74% left • Monthly 48% left"
    )


def test_homepage_usage_text_shows_minimax_session_and_weekly_quota():
    from app.api.routes import _homepage_usage_text

    metrics = [
        {"label": "five_hour_remaining_percent", "value": 63},
        {"label": "weekly_remaining_percent", "value": 96},
    ]

    assert _homepage_usage_text(metrics, "generic summary", "minimax") == "Session 63% left • Weekly 96% left"


def test_quota_left_text_matches_the_shared_dashboard_cases():
    import json
    from pathlib import Path

    from app.core.quota_format import quota_left_text

    path = Path(__file__).resolve().parents[2] / "frontend/src/lib/quotaCapacity.fixtures.json"
    for case in json.loads(path.read_text())["cases"]:
        used, remaining = case["used"], case["remaining"]
        # Homepage derives a share left from a used share when only that is reported.
        text = quota_left_text(100 - used if remaining is None else remaining, used)
        assert text == case["expected"], case["name"]


def test_homepage_usage_text_preserves_overage_and_conflicting_shares():
    from app.api.routes import _homepage_usage_text

    metrics = [
        {"label": "weekly_used_percent", "value": 105.5, "unit": "%"},
        {"label": "weekly_remaining_percent", "value": 15, "unit": "%"},
    ]
    assert _homepage_usage_text(metrics, None, "opencode-go") == (
        "Weekly 0% left · 6% over limit · Conflicting reading: reported 106% used and 15% left"
    )


def test_homepage_usage_text_omits_unavailable_quota_windows():
    from app.api.routes import _homepage_usage_text

    metrics = [
        {"label": "weekly_remaining_percent", "value": 64, "unit": "%"},
    ]

    assert _homepage_usage_text(metrics, "generic summary", "opencode-go") == "Weekly 64% left"


def test_homepage_usage_text_omits_unavailable_codex_session_window():
    from app.api.routes import _homepage_usage_text

    metrics = [
        {"label": "weekly_remaining_percent", "value": 64, "unit": "%"},
    ]

    assert _homepage_usage_text(metrics, "generic summary", "codex") == "Weekly 64% left"


@pytest.mark.asyncio
async def test_config_order_and_visibility_controls_dashboard_and_homepage(db_session):
    now = datetime.now(UTC)
    async with db_session() as session:
        first = ProviderConfig(
            provider="fake",
            label="first",
            encrypted_api_key="encrypted",
            is_enabled=True,
            is_visible=True,
            display_order=0,
        )
        second = ProviderConfig(
            provider="fake",
            label="second",
            encrypted_api_key="encrypted",
            is_enabled=True,
            is_visible=False,
            display_order=1,
        )
        third = ProviderConfig(
            provider="fake",
            label="third",
            encrypted_api_key="encrypted",
            is_enabled=False,
            is_visible=True,
            display_order=2,
        )
        session.add_all([first, second, third])
        await session.flush()
        session.add_all(
            [
                UsageSnapshot(
                    provider_config_id=first.id,
                    provider="fake",
                    status="healthy",
                    summary="first",
                    metrics=[{"label": "remaining", "value": 1}],
                    raw={},
                    checked_at=now,
                ),
                UsageSnapshot(
                    provider_config_id=second.id,
                    provider="fake",
                    status="healthy",
                    summary="second",
                    metrics=[{"label": "remaining", "value": 2}],
                    raw={},
                    checked_at=now,
                ),
                UsageSnapshot(
                    provider_config_id=third.id,
                    provider="fake",
                    status="healthy",
                    summary="third",
                    metrics=[{"label": "remaining", "value": 3}],
                    raw={},
                    checked_at=now,
                ),
            ]
        )
        await session.commit()
        ids = {"first": first.id, "second": second.id, "third": third.id}

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        reordered = await client.patch(
            "/api/v1/configs/order",
            json={"config_ids": [ids["third"], ids["first"], ids["second"]]},
            headers=auth,
        )
        assert reordered.status_code == 200, reordered.text
        assert [row["label"] for row in reordered.json()] == [
            "third",
            "first",
            "second",
        ]
        assert [row["display_order"] for row in reordered.json()] == [0, 1, 2]

        usage_response = await client.get("/api/v1/usage", headers=auth)
        assert usage_response.status_code == 200, usage_response.text
        usage_rows = usage_response.json()
        assert [row["config"]["label"] for row in usage_rows] == [
            "third",
            "first",
            "second",
        ]
        assert usage_rows[0]["config"]["is_visible"] is True
        assert usage_rows[2]["config"]["is_visible"] is False

        homepage_response = await client.get("/api/v1/homepage", headers=auth)
        assert homepage_response.status_code == 200, homepage_response.text
        homepage_rows = homepage_response.json()["list"]
        assert [row["label"] for row in homepage_rows] == [
            "Fake (first)",
            "Fake (second)",
        ]


@pytest.mark.asyncio
async def test_homepage_uses_canonical_name_without_repeating_single_config_label(
    db_session,
):
    async with db_session() as session:
        config = ProviderConfig(
            provider="fake",
            label="main",
            encrypted_api_key="encrypted",
            is_enabled=True,
            is_visible=True,
            display_order=0,
        )
        disabled = ProviderConfig(
            provider="fake",
            label="disabled",
            encrypted_api_key="encrypted",
            is_enabled=False,
            is_visible=True,
            display_order=1,
        )
        session.add_all([config, disabled])
        await session.flush()
        session.add(
            UsageSnapshot(
                provider_config_id=config.id,
                provider="fake",
                status="healthy",
                summary="42 credits",
                metrics=[{"label": "remaining", "value": 42, "unit": "credits"}],
                raw={},
                checked_at=datetime.now(UTC),
            )
        )
        await session.commit()

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/homepage", headers=auth)

    assert response.status_code == 200, response.text
    payload = response.json()
    assert [row["label"] for row in payload["list"]] == ["Fake"]
    assert "fake_main_remaining" in payload["metrics"]


@pytest.mark.asyncio
async def test_missing_auth_returns_401_but_whitelisted_homepage_still_loads(
    monkeypatch,
):
    monkeypatch.setattr(settings, "homepage_allowed_hosts_raw", "usage.example.com")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://usage.example.com") as client:
        homepage = await client.get("/api/v1/homepage")
        assert homepage.status_code == 200, homepage.text

        configs = await client.get("/api/v1/configs")
        assert configs.status_code == 401

        homepage_from_other_host = await client.get("/api/v1/homepage", headers={"host": "admin.example.com"})
        assert homepage_from_other_host.status_code == 401


@pytest.mark.asyncio
async def test_config_history_returns_recent_snapshots_in_ascending_order(db_session):
    now = datetime.now(UTC)
    async with db_session() as session:
        config = ProviderConfig(provider="firecrawl", label="main", encrypted_api_key="encrypted")
        session.add(config)
        await session.flush()
        snapshots = [
            UsageSnapshot(
                provider_config_id=config.id,
                provider="firecrawl",
                status="healthy",
                summary="old",
                metrics=[{"label": "remaining_tokens", "value": 900}],
                raw={},
                checked_at=now - timedelta(hours=8),
            ),
            UsageSnapshot(
                provider_config_id=config.id,
                provider="firecrawl",
                status="healthy",
                summary="new",
                metrics=[{"label": "remaining_tokens", "value": 700}],
                raw={},
                checked_at=now - timedelta(hours=1),
            ),
            UsageSnapshot(
                provider_config_id=config.id,
                provider="firecrawl",
                status="healthy",
                summary="outside",
                metrics=[{"label": "remaining_tokens", "value": 1000}],
                raw={},
                checked_at=now - timedelta(hours=48),
            ),
        ]
        session.add_all(snapshots)
        await session.commit()
        config_id = config.id

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get(
            f"/api/v1/configs/{config_id}/history",
            params={"hours": 24, "limit": 1},
            headers=auth,
        )
        assert response.status_code == 200, response.text
        payload = response.json()
        assert [snapshot["summary"] for snapshot in payload] == ["old"]

        response = await client.get(
            f"/api/v1/configs/{config_id}/history",
            params={"hours": 24, "limit": 10},
            headers=auth,
        )
        assert response.status_code == 200, response.text
        payload = response.json()
        assert [snapshot["summary"] for snapshot in payload] == ["old", "new"]
        assert all(snapshot["provider_config_id"] == config_id for snapshot in payload)


@pytest.mark.asyncio
async def test_config_history_requires_admin_auth():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        unauthorized = await client.get("/api/v1/configs/1/history")
        assert unauthorized.status_code == 401


@pytest.mark.asyncio
async def test_config_test_endpoint_returns_usage_without_persisting(monkeypatch):
    monkeypatch.setitem(ADAPTERS, FakeAdapter.id, FakeAdapter)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        tested = await client.post(
            "/api/v1/configs/test",
            json={"provider": "fake", "label": "scratch", "api_key": "good-key"},
            headers=auth,
        )
        assert tested.status_code == 200, tested.text
        assert tested.json()["summary"] == "good-key ok"
        assert tested.json()["metrics"][0]["value"] == 42

        failed = await client.post(
            "/api/v1/configs/test",
            json={"provider": "fake", "label": "scratch", "api_key": "bad-key"},
            headers=auth,
        )
        assert failed.status_code == 400
        assert "invalid test key" in failed.text

        configs = await client.get("/api/v1/configs", headers=auth)
        assert configs.json() == []


@pytest.mark.asyncio
async def test_codex_provider_config_keeps_oauth_tokens_encrypted(db_session, monkeypatch):
    from app.core.crypto import CryptoService
    from app.providers.codex import CodexCredentials

    providers = await providers_payload()
    assert any(provider["id"] == "codex" for provider in providers)
    monkeypatch.setattr(routes, "_schedule_initial_poll", lambda _: None)

    secret = CodexCredentials(
        access_token="old-access-token",
        refresh_token="refresh-token",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        account_id="acct_123",
    ).to_secret_json()
    auth = {"Authorization": "Bearer test-admin-session-token-123"}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        leaked_extra = await client.post(
            "/api/v1/configs/test",
            json={
                "provider": "codex",
                "label": "codex",
                "api_key": secret,
                "extra": {"refresh_token": "plaintext"},
            },
            headers=auth,
        )
        assert leaked_extra.status_code == 400
        assert "plaintext extra" in leaked_extra.text

        created = await client.post(
            "/api/v1/configs",
            json={
                "provider": "codex",
                "label": "codex",
                "api_key": secret,
                "extra": {"note": "safe metadata"},
            },
            headers=auth,
        )
        assert created.status_code == 201, created.text
        payload = created.json()
        assert payload["api_key_masked"] == "••••••••"
        assert "api_key" not in payload
        assert payload["extra"] == {"note": "safe metadata"}

    async with db_session() as session:
        config = (await session.execute(select(ProviderConfig).where(ProviderConfig.id == payload["id"]))).scalar_one()
        stored_secret = CryptoService(settings.encryption_key).decrypt(config.encrypted_api_key)
        assert json.loads(stored_secret)["refresh_token"] == "refresh-token"
        assert config.extra == {"note": "safe metadata"}


@pytest.mark.asyncio
async def test_codex_api_test_is_nonrotating_until_saved_then_shares_poll_lifecycle(db_session, monkeypatch, caplog):
    from app.providers.codex import CodexAdapter, CodexCredentials

    requests = []

    async def handler(request):
        requests.append(request.method)
        if request.method == "POST":
            return httpx.Response(200, json={"access_token": "rotated-access", "refresh_token": "rotated-refresh"})
        if request.headers["authorization"] == "Bearer expired-access":
            return httpx.Response(401, json={"error": "invalid_token", "detail": "expired-access"})
        if requests.count("GET") == 2:
            return httpx.Response(503, text="rotated-refresh")
        return httpx.Response(200, json={"plan_type": "Plus", "echo": "rotated-access", "id_token": "other-secret"})

    class MockCodexAdapter(CodexAdapter):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs, transport=httpx.MockTransport(handler))

    monkeypatch.setitem(ADAPTERS, "codex", MockCodexAdapter)
    monkeypatch.setattr(routes, "_schedule_initial_poll", lambda _: None)
    secret = CodexCredentials("expired-access", "original-refresh").to_secret_json()
    payload = {"provider": "codex", "api_key": secret}
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        unsaved = await client.post("/api/v1/configs/test", json=payload, headers=auth)
        assert unsaved.status_code == 400 and "save the provider" in unsaved.text
        assert requests == ["GET"]
        schema_error = await client.post(
            "/api/v1/configs", json={**payload, "pricing_model": "subscription"}, headers=auth
        )
        assert schema_error.status_code == 422
        assert "original-refresh" not in schema_error.text
        leaked = await client.post(
            "/api/v1/configs", json={**payload, "extra": {"nested": {"refresh_token": "secret"}}}, headers=auth
        )
        assert leaked.status_code == 400
        created = await client.post("/api/v1/configs", json=payload, headers=auth)
        assert created.status_code == 201
        config_id = created.json()["id"]

        invalid = await client.patch(
            f"/api/v1/configs/{config_id}", json={"extra": {"id_token": "secret"}}, headers=auth
        )
        assert invalid.status_code == 400
        tested = await client.post(f"/api/v1/configs/{config_id}/test", headers=auth)
        assert tested.status_code == 400 and "OpenAI upstream error" in tested.text
        assert "rotated-refresh" not in tested.text + caplog.text
        async with db_session() as session:
            config = await session.get(ProviderConfig, config_id)
            stored = CodexCredentials.from_secret_json(_crypto().decrypt(config.encrypted_api_key))
            assert stored.refresh_token == "rotated-refresh"
            assert config.usage_revision == 1
            assert not await session.scalar(select(UsageSnapshot).where(UsageSnapshot.provider_config_id == config_id))

        result = await client.post(f"/api/v1/configs/{config_id}/poll", headers=auth)
        assert result.status_code == 200 and result.json()["status"] == "healthy"
        assert "rotated-access" not in result.text and "other-secret" not in result.text
        await routes._run_auto_poll_once()
        assert requests == ["GET", "POST", "GET", "GET", "GET"]

        # An explicit re-save of a bundle must not clear a crash fence.
        async with db_session() as session:
            config = await session.get(ProviderConfig, config_id)
            stored.refresh_state = "uncertain"
            config.encrypted_api_key = _crypto().encrypt(stored.to_secret_json())
            await session.commit()
        stored.refresh_state = None
        blocked = await client.patch(
            f"/api/v1/configs/{config_id}", json={"api_key": stored.to_secret_json()}, headers=auth
        )
        assert blocked.status_code == 409


@pytest.mark.asyncio
async def test_codex_device_oauth_flow_returns_only_public_code_then_saves_encrypted_provider(db_session, monkeypatch):
    from app.api import routes
    from app.core.crypto import CryptoService
    from app.providers.codex import CodexCredentials

    @dataclass(slots=True)
    class FakeDeviceStart:
        device_code: str = "server-only-device-code"
        user_code: str = "ABCD-1234"
        verification_uri: str = "https://auth.openai.com/codex/device"
        verification_uri_complete: str | None = "https://auth.openai.com/codex/device?user_code=ABCD-1234"
        expires_at: datetime = datetime.now(UTC) + timedelta(minutes=15)
        interval_seconds: int = 5

    async def fake_start_device_authorization(*, timeout: float):
        assert timeout == settings.request_timeout_seconds
        return FakeDeviceStart()

    async def fake_poll_device_authorization(device_code: str, *, timeout: float):
        assert device_code == "server-only-device-code"
        assert timeout == settings.request_timeout_seconds
        return {
            "status": "completed",
            "secret": CodexCredentials(
                access_token="device-access-token",
                refresh_token="device-refresh-token",
                expires_at=datetime.now(UTC) + timedelta(hours=1),
                account_id="acct_from_device",
            ).to_secret_json(),
        }

    monkeypatch.setattr(
        routes.codex_oauth,
        "start_device_authorization",
        fake_start_device_authorization,
    )
    monkeypatch.setattr(routes.codex_oauth, "poll_device_authorization", fake_poll_device_authorization)

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/device/start", headers=auth)
        assert started.status_code == 200, started.text
        start_payload = started.json()
        assert start_payload["flow_id"]
        assert start_payload["user_code"] == "ABCD-1234"
        assert start_payload["verification_uri"] == "https://auth.openai.com/codex/device"
        assert "device_code" not in started.text
        assert "access_token" not in started.text
        assert "refresh_token" not in started.text

        completed = await client.post(
            f"/api/v1/codex/oauth/device/{start_payload['flow_id']}/poll",
            json={"label": "codex-live"},
            headers=auth,
        )
        assert completed.status_code == 200, completed.text
        completed_payload = completed.json()
        assert completed_payload["status"] == "completed"
        assert completed_payload["config"]["provider"] == "codex"
        assert completed_payload["config"]["label"] == "codex-live"
        assert "access_token" not in completed.text
        assert "refresh_token" not in completed.text

    async with db_session() as session:
        config = (await session.execute(select(ProviderConfig).where(ProviderConfig.provider == "codex"))).scalar_one()
        stored_secret = CryptoService(settings.encryption_key).decrypt(config.encrypted_api_key)
        assert json.loads(stored_secret)["refresh_token"] == "device-refresh-token"
        assert config.extra == {"auth_method": "device_code"}


@pytest.mark.asyncio
async def test_codex_device_oauth_poll_hides_raw_oauth_errors(monkeypatch):
    from app.api import routes

    async def fake_start_device_authorization(*, timeout: float):
        return routes.codex_oauth.CodexDeviceStart(
            device_code="device-code",
            user_code="WXYZ-9876",
            verification_uri="https://auth.openai.com/codex/device",
            verification_uri_complete=None,
            expires_at=datetime.now(UTC) + timedelta(minutes=15),
            interval_seconds=5,
        )

    async def fake_poll_device_authorization(device_code: str, *, timeout: float):
        return {"status": "pending", "interval_seconds": 5}

    monkeypatch.setattr(
        routes.codex_oauth,
        "start_device_authorization",
        fake_start_device_authorization,
    )
    monkeypatch.setattr(routes.codex_oauth, "poll_device_authorization", fake_poll_device_authorization)

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/device/start", headers=auth)
        assert started.status_code == 200, started.text
        polled = await client.post(f"/api/v1/codex/oauth/device/{started.json()['flow_id']}/poll", headers=auth)

    assert polled.status_code == 200, polled.text
    assert polled.json() == {
        "status": "pending",
        "interval_seconds": 5,
        "error": None,
        "config": None,
    }
    assert "device-code" not in polled.text


@pytest.mark.asyncio
async def test_codex_browser_oauth_returns_only_authorization_url_then_saves_encrypted_provider(
    db_session, monkeypatch
):
    from app.api import routes
    from app.core.crypto import CryptoService
    from app.providers.codex import CodexCredentials

    async def fake_exchange(code: str, code_verifier: str, *, timeout: float):
        assert code == "browser-code"
        assert code_verifier
        assert timeout == settings.request_timeout_seconds
        return CodexCredentials(
            access_token="browser-access-token",
            refresh_token="browser-refresh-token",
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            account_id="acct_browser",
        ).to_secret_json()

    monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", fake_exchange)

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/browser/start", json={"label": "codex-browser"}, headers=auth)
        assert started.status_code == 200, started.text
        start_payload = started.json()
        assert start_payload["flow_id"]
        assert start_payload["authorization_url"].startswith("https://auth.openai.com/oauth/authorize?")
        assert "code_challenge=" in start_payload["authorization_url"]
        assert "code_verifier" not in started.text
        assert "browser-access-token" not in started.text
        flow = routes._codex_browser_flows[start_payload["flow_id"]]

        completed = await client.post(
            f"/api/v1/codex/oauth/browser/{start_payload['flow_id']}/complete",
            json={
                "label": "codex-browser",
                "callback": f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}",
            },
            headers=auth,
        )
        assert completed.status_code == 200, completed.text
        completed_payload = completed.json()
        assert completed_payload["status"] == "completed"
        assert completed_payload["config"]["provider"] == "codex"
        assert completed_payload["config"]["label"] == "codex-browser"
        assert "browser-access-token" not in completed.text
        assert "browser-refresh-token" not in completed.text

    async with db_session() as session:
        config = (await session.execute(select(ProviderConfig).where(ProviderConfig.provider == "codex"))).scalar_one()
        stored_secret = CryptoService(settings.encryption_key).decrypt(config.encrypted_api_key)
        assert json.loads(stored_secret)["refresh_token"] == "browser-refresh-token"
        assert config.extra == {"auth_method": "browser_pkce"}


@pytest.mark.asyncio
async def test_codex_browser_oauth_can_replace_existing_provider_secret(db_session, monkeypatch):
    from app.api import routes
    from app.core.crypto import CryptoService
    from app.providers.codex import CodexCredentials

    old_secret = CodexCredentials(
        access_token="old-browser-access-token",
        refresh_token="old-browser-refresh-token",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        account_id="acct_old",
    ).to_secret_json()
    new_secret = CodexCredentials(
        access_token="new-browser-access-token",
        refresh_token="new-browser-refresh-token",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
        account_id="acct_new",
    ).to_secret_json()

    async def fake_exchange(code: str, code_verifier: str, *, timeout: float):
        assert code == "browser-code"
        assert code_verifier
        assert timeout == settings.request_timeout_seconds
        return new_secret

    monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", fake_exchange)

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/configs",
            json={"provider": "codex", "label": "codex", "api_key": old_secret},
            headers=auth,
        )
        assert created.status_code == 201, created.text
        config_id = created.json()["id"]

        started = await client.post("/api/v1/codex/oauth/browser/start", json={"config_id": config_id}, headers=auth)
        assert started.status_code == 200, started.text
        start_payload = started.json()
        flow = routes._codex_browser_flows[start_payload["flow_id"]]

        completed = await client.post(
            f"/api/v1/codex/oauth/browser/{start_payload['flow_id']}/complete",
            json={
                "label": "ignored-new-label",
                "config_id": config_id,
                "callback": f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}",
            },
            headers=auth,
        )
        assert completed.status_code == 200, completed.text
        completed_payload = completed.json()
        assert completed_payload["status"] == "completed"
        assert completed_payload["config"]["id"] == config_id
        assert completed_payload["config"]["label"] == "codex"
        assert completed_payload["config"]["api_key_masked"] == "••••••••"
        assert "api_key" not in completed_payload["config"]
        assert "old-browser-refresh-token" not in completed.text
        assert "new-browser-refresh-token" not in completed.text

    async with db_session() as session:
        configs = (
            (await session.execute(select(ProviderConfig).where(ProviderConfig.provider == "codex"))).scalars().all()
        )
        assert len(configs) == 1
        stored_secret = CryptoService(settings.encryption_key).decrypt(configs[0].encrypted_api_key)
        assert json.loads(stored_secret)["refresh_token"] == "new-browser-refresh-token"
        assert configs[0].extra == {"auth_method": "browser_pkce"}


def test_codex_browser_oauth_rejects_state_mismatch():
    from app.providers import codex_oauth

    with pytest.raises(ValueError, match="state mismatch"):
        codex_oauth.authorization_code_from_callback(
            "http://localhost:1455/auth/callback?code=browser-code&state=wrong",
            expected_state="expected",
        )


@pytest.mark.asyncio
async def test_codex_device_oauth_start_403_explains_device_auth_setting(monkeypatch):
    from app.providers import codex_oauth

    original_async_client = httpx.AsyncClient

    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, text="Forbidden")

    monkeypatch.setattr(
        codex_oauth.httpx,
        "AsyncClient",
        lambda **kwargs: original_async_client(transport=httpx.MockTransport(handler), **kwargs),
    )

    with pytest.raises(ValueError, match="Enable device code authentication for Codex"):
        await codex_oauth.start_device_authorization(timeout=1)


@pytest.mark.asyncio
async def test_codex_device_oauth_poll_403_explains_device_auth_setting(monkeypatch):
    from app.providers import codex_oauth

    original_async_client = httpx.AsyncClient

    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, text="Forbidden")

    monkeypatch.setattr(
        codex_oauth.httpx,
        "AsyncClient",
        lambda **kwargs: original_async_client(transport=httpx.MockTransport(handler), **kwargs),
    )

    result = await codex_oauth.poll_device_authorization("server-only-device-code", timeout=1)

    assert result["status"] == "failed"
    assert "Enable device code authentication for Codex" in result["error"]
    assert "server-only-device-code" not in result["error"]


async def providers_payload():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/providers")
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.asyncio
async def test_poll_all_polls_enabled_configs_in_parallel(monkeypatch):
    monkeypatch.setitem(ADAPTERS, ParallelProbeAdapter.id, ParallelProbeAdapter)
    ParallelProbeAdapter.active = 0
    ParallelProbeAdapter.max_active = 0
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        for idx in range(3):
            created = await client.post(
                "/api/v1/configs",
                json={
                    "provider": "parallel-probe",
                    "label": f"provider-{idx}",
                    "api_key": f"key-{idx}",
                    "extra": {"delay": 0.05},
                },
                headers=auth,
            )
            assert created.status_code == 201, created.text

        polled = await client.post("/api/v1/poll", headers=auth)

        assert polled.status_code == 200, polled.text
        assert len(polled.json()) == 3

    # A serial poll would peak at one concurrent fetch; parallel polling must
    # overlap all three.
    assert ParallelProbeAdapter.max_active == 3


@pytest.mark.asyncio
async def test_snapshot_retention_prunes_old_rows_but_preserves_each_latest(
    monkeypatch,
    db_session,
):
    monkeypatch.setitem(ADAPTERS, FakeAdapter.id, FakeAdapter)
    monkeypatch.setattr(settings, "snapshot_retention_days", 0)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        first = await client.post(
            "/api/v1/configs",
            json={"provider": "fake", "label": "polled", "api_key": "good-key"},
            headers=auth,
        )
        second = await client.post(
            "/api/v1/configs",
            json={"provider": "fake", "label": "old-only", "api_key": "good-key", "is_enabled": False},
            headers=auth,
        )
        assert first.status_code == 201, first.text
        assert second.status_code == 201, second.text
        await routes.wait_initial_polls()
        first_id = first.json()["id"]
        second_id = second.json()["id"]

        old_time = datetime.now(UTC) - timedelta(days=30)
        async with db_session() as session:
            session.add_all(
                [
                    UsageSnapshot(
                        provider_config_id=first_id,
                        provider="fake",
                        status="healthy",
                        summary="old polled",
                        metrics=[],
                        raw={},
                        checked_at=old_time,
                    ),
                    UsageSnapshot(
                        provider_config_id=second_id,
                        provider="fake",
                        status="healthy",
                        summary="old only",
                        metrics=[],
                        raw={},
                        checked_at=old_time,
                    ),
                ]
            )
            await session.commit()

        polled = await client.post(f"/api/v1/configs/{first_id}/poll", headers=auth)
        assert polled.status_code == 200, polled.text

        async with db_session() as session:
            snapshot_count = await session.scalar(select(func.count()).select_from(UsageSnapshot))
        assert snapshot_count == 2

        usage = await client.get("/api/v1/usage", headers=auth)
        assert usage.status_code == 200, usage.text
        latest_by_label = {item["config"]["label"]: item["latest"] for item in usage.json()}
        assert latest_by_label["polled"]["summary"] == "good-key ok"
        assert latest_by_label["old-only"]["summary"] == "old only"


@pytest.mark.asyncio
async def test_api_tokens_are_hashed_scoped_revocable_and_one_time(db_session):
    admin = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/api-tokens",
            json={
                "name": "Chrome Extension",
                "scopes": ["usage:read", "poll:write", "configs:read"],
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        payload = created.json()
        token = payload["token"]
        assert token.startswith("udt_")
        assert payload["token_prefix"] == token[:12]
        assert payload["scopes"] == ["configs:read", "poll:write", "usage:read"]

        listed = await client.get("/api/v1/api-tokens", headers=admin)
        assert listed.status_code == 200, listed.text
        listed_payload = listed.json()
        assert listed_payload[0]["name"] == "Chrome Extension"
        assert "token" not in listed_payload[0]
        assert token not in listed.text

        async with db_session() as session:
            record = (await session.execute(select(ApiToken))).scalar_one()
            assert record.token_hash != token
            assert len(record.token_hash) == 64
            token_id = record.id

        scoped = {"Authorization": f"Bearer {token}"}
        configs = await client.get("/api/v1/configs", headers=scoped)
        assert configs.status_code == 200, configs.text

        usage = await client.get("/api/v1/usage", headers=scoped)
        assert usage.status_code == 200, usage.text

        denied_mutation = await client.post(
            "/api/v1/configs",
            json={"provider": "deepseek", "api_key": "sk-test"},
            headers=scoped,
        )
        assert denied_mutation.status_code == 403

        denied_history = await client.get("/api/v1/configs/1/history", headers=scoped)
        assert denied_history.status_code == 403

        revoked = await client.post(f"/api/v1/api-tokens/{token_id}/revoke", headers=admin)
        assert revoked.status_code == 204, revoked.text

        relisted = await client.get("/api/v1/api-tokens", headers=admin)
        assert relisted.status_code == 200, relisted.text
        assert relisted.json() == []

        async with db_session() as session:
            assert await session.get(ApiToken, token_id) is None

        after_revoke = await client.get("/api/v1/usage", headers=scoped)
        assert after_revoke.status_code == 401


@pytest.mark.asyncio
async def test_previously_revoked_api_tokens_can_be_deleted(db_session):
    admin = {"Authorization": "Bearer test-admin-session-token-123"}
    async with db_session() as session:
        token = ApiToken(
            name="Old revoked token",
            token_hash="a" * 64,
            token_prefix="udt_olddead",
            scopes=["usage:read"],
            revoked_at=datetime.now(UTC),
        )
        session.add(token)
        await session.commit()
        token_id = token.id

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        listed = await client.get("/api/v1/api-tokens", headers=admin)
        assert listed.status_code == 200, listed.text
        assert listed.json()[0]["revoked_at"] is not None

        deleted = await client.post(f"/api/v1/api-tokens/{token_id}/revoke", headers=admin)
        assert deleted.status_code == 204, deleted.text

        relisted = await client.get("/api/v1/api-tokens", headers=admin)
        assert relisted.status_code == 200, relisted.text
        assert relisted.json() == []

    async with db_session() as session:
        assert await session.get(ApiToken, token_id) is None


@pytest.mark.asyncio
async def test_api_token_scope_enforcement_and_admin_sessions(db_session):
    admin = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/api-tokens",
            json={"name": "History only", "scopes": ["history:read"]},
            headers=admin,
        )
        assert created.status_code == 201, created.text
        token = created.json()["token"]
        scoped = {"Authorization": f"Bearer {token}"}

        assert (await client.get("/api/v1/usage", headers=scoped)).status_code == 403
        assert (await client.post("/api/v1/poll", headers=scoped)).status_code == 403
        assert (await client.get("/api/v1/configs", headers=scoped)).status_code == 403
        assert (await client.get("/api/v1/configs/999/history", headers=scoped)).status_code == 404

        admin_usage = await client.get("/api/v1/usage", headers=admin)
        assert admin_usage.status_code == 200, admin_usage.text
        admin_create_config = await client.post(
            "/api/v1/configs",
            json={"provider": "deepseek", "api_key": "sk-test"},
            headers=admin,
        )
        assert admin_create_config.status_code == 201, admin_create_config.text


@pytest.mark.asyncio
async def test_expired_api_token_is_rejected():
    admin = {"Authorization": "Bearer test-admin-session-token-123"}
    expired_at = (datetime.now(UTC) - timedelta(minutes=1)).isoformat()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/api-tokens",
            json={
                "name": "Expired",
                "scopes": ["usage:read"],
                "expires_at": expired_at,
            },
            headers=admin,
        )
        assert created.status_code == 201, created.text
        token = created.json()["token"]

        response = await client.get("/api/v1/usage", headers={"Authorization": f"Bearer {token}"})
        assert response.status_code == 401


@pytest.mark.asyncio
async def test_api_token_management_rejects_non_admin_tokens():
    admin = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/api-tokens",
            json={"name": "Usage only", "scopes": ["usage:read"]},
            headers=admin,
        )
        token = created.json()["token"]
        scoped = {"Authorization": f"Bearer {token}"}

        list_attempt = await client.get("/api/v1/api-tokens", headers=scoped)
        assert list_attempt.status_code == 403
        create_attempt = await client.post(
            "/api/v1/api-tokens",
            json={"name": "Nope", "scopes": ["usage:read"]},
            headers=scoped,
        )
        assert create_attempt.status_code == 403


@pytest.mark.asyncio
async def test_usage_includes_alert_state_from_thresholds(db_session):
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    now = datetime.now(UTC)
    async with db_session() as session:
        config = ProviderConfig(
            provider="firecrawl",
            label="main",
            encrypted_api_key="encrypted",
            alert_thresholds=[
                {
                    "metric": "usage_percent",
                    "direction": "increasing",
                    "warning": 75,
                    "critical": 90,
                },
            ],
        )
        session.add(config)
        await session.flush()
        session.add(
            UsageSnapshot(
                provider_config_id=config.id,
                provider="firecrawl",
                status="healthy",
                summary="test",
                metrics=[{"label": "usage_percent", "value": 92, "unit": "%"}],
                raw={},
                checked_at=now,
            )
        )
        await session.commit()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/usage", headers=auth)

    assert response.status_code == 200, response.text
    row = response.json()[0]
    assert row["alert_state"] == "critical"
    assert row["alerts"] == [
        {
            "metric": "usage_percent",
            "metric_type": "usage_percent",
            "value": 92,
            "unit": "%",
            "direction": "increasing",
            "alert_state": "critical",
            "thresholds": {"warning": 75, "critical": 90},
        }
    ]


@pytest.mark.asyncio
async def test_usage_without_thresholds_stays_normal(db_session):
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    now = datetime.now(UTC)
    async with db_session() as session:
        config = ProviderConfig(provider="deepseek", label="main", encrypted_api_key="encrypted")
        session.add(config)
        await session.flush()
        session.add(
            UsageSnapshot(
                provider_config_id=config.id,
                provider="deepseek",
                status="healthy",
                summary="test",
                metrics=[{"label": "total_balance", "value": 12.5, "unit": "USD"}],
                raw={},
                checked_at=now,
            )
        )
        await session.commit()

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/usage", headers=auth)

    assert response.status_code == 200, response.text
    row = response.json()[0]
    assert row["alert_state"] == "normal"
    assert row["alerts"] == []


@pytest.mark.asyncio
async def test_create_and_update_config_persist_thresholds(db_session):
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/configs",
            json={
                "provider": "firecrawl",
                "label": "main",
                "api_key": "sk-test",
                "alert_thresholds": [
                    {
                        "metric": "usage_percent",
                        "direction": "increasing",
                        "warning": 75,
                        "critical": 90,
                    },
                ],
            },
            headers=auth,
        )
        assert created.status_code == 201, created.text
        config_id = created.json()["id"]
        assert created.json()["alert_thresholds"][0]["warning"] == 75

        updated = await client.patch(
            f"/api/v1/configs/{config_id}",
            json={
                "alert_thresholds": [
                    {
                        "metric": "credits_remaining",
                        "direction": "decreasing",
                        "warning": 10,
                        "exhausted": 0,
                    }
                ]
            },
            headers=auth,
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["alert_thresholds"][0]["metric"] == "credits_remaining"
        assert updated.json()["alert_thresholds"][0]["exhausted"] == 0


@pytest.mark.asyncio
async def test_threshold_rule_requires_at_least_one_value():
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        created = await client.post(
            "/api/v1/configs",
            json={
                "provider": "firecrawl",
                "label": "main",
                "api_key": "sk-test",
                "alert_thresholds": [{"metric": "usage_percent", "direction": "increasing"}],
            },
            headers=auth,
        )
        assert created.status_code == 422


@pytest.mark.asyncio
async def test_providers_endpoint_exposes_alert_metrics_catalog():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/providers")

    assert response.status_code == 200, response.text
    by_id = {provider["id"]: provider for provider in response.json()}

    minimax = by_id["minimax"]
    assert {metric["metric"] for metric in minimax["alert_metrics"]} == {
        "five_hour_used_percent",
        "weekly_used_percent",
    }

    codex = by_id["codex"]["alert_metrics"]
    assert any(
        m["metric"] == "session_remaining_percent" and m["direction"] == "decreasing" and m["unit"] == "%"
        for m in codex
    )

    deepseek = by_id["deepseek"]["alert_metrics"]
    assert any(
        m["metric"] == "total_balance" and m["direction"] == "decreasing" and m["unit"] == "USD" for m in deepseek
    )

    firecrawl = by_id["firecrawl"]["alert_metrics"]
    assert any(m["metric"] == "usage_percent" and m["direction"] == "increasing" for m in firecrawl)

    # Custom HTTP has no static metric catalog - the frontend falls back to free-text entry.
    assert by_id["custom_http"]["alert_metrics"] == []


@pytest.mark.asyncio
async def test_usage_health_stale_preserves_last_good(db_session):
    now = datetime.now(UTC)
    async with db_session() as session:
        config = ProviderConfig(provider="fake", label="main", encrypted_api_key="encrypted", is_enabled=True)
        session.add(config)
        await session.flush()
        session.add_all(
            [
                UsageSnapshot(
                    provider_config_id=config.id,
                    provider="fake",
                    status="healthy",
                    summary="42 credits",
                    metrics=[{"label": "remaining", "value": 42, "unit": "credits"}],
                    raw={},
                    checked_at=now - timedelta(hours=1),
                ),
                UsageSnapshot(
                    provider_config_id=config.id,
                    provider="fake",
                    status="error",
                    summary="",
                    metrics=[],
                    raw={},
                    error="timeout",
                    checked_at=now - timedelta(minutes=5),
                ),
            ]
        )
        await session.commit()

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/usage", headers=auth)

    assert response.status_code == 200, response.text
    item = response.json()[0]
    assert item["health"]["status"] == "stale"
    assert item["health"]["is_stale"] is True
    assert item["health"]["consecutive_failures"] == 1
    assert item["health"]["latest_error"] == "timeout"
    assert item["health"]["last_success_at"] is not None
    # Latest is the failed attempt; last_good carries the retained values.
    assert item["latest"]["status"] == "error"
    assert item["last_good"]["status"] == "healthy"
    assert item["last_good"]["metrics"][0]["value"] == 42


@pytest.mark.asyncio
async def test_usage_health_healthy_omits_last_good(db_session):
    now = datetime.now(UTC)
    async with db_session() as session:
        config = ProviderConfig(provider="fake", label="main", encrypted_api_key="encrypted", is_enabled=True)
        session.add(config)
        await session.flush()
        session.add(
            UsageSnapshot(
                provider_config_id=config.id,
                provider="fake",
                status="healthy",
                summary="ok",
                metrics=[{"label": "remaining", "value": 7}],
                raw={},
                checked_at=now - timedelta(minutes=2),
            )
        )
        await session.commit()

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/usage", headers=auth)

    item = response.json()[0]
    assert item["health"]["status"] == "healthy"
    assert item["health"]["is_stale"] is False
    assert item["latest"]["status"] == "healthy"
    assert item["last_good"] is None


@pytest.mark.asyncio
async def test_usage_health_never_connected_and_error_states(db_session):
    now = datetime.now(UTC)
    async with db_session() as session:
        empty = ProviderConfig(provider="fake", label="empty", encrypted_api_key="encrypted", is_enabled=True)
        failing = ProviderConfig(provider="fake", label="failing", encrypted_api_key="encrypted", is_enabled=True)
        session.add_all([empty, failing])
        await session.flush()
        session.add(
            UsageSnapshot(
                provider_config_id=failing.id,
                provider="fake",
                status="error",
                summary="",
                metrics=[],
                raw={},
                error="boom",
                checked_at=now - timedelta(minutes=3),
            )
        )
        await session.commit()

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/usage", headers=auth)

    by_label = {item["config"]["label"]: item for item in response.json()}
    assert by_label["empty"]["health"]["status"] == "never_connected"
    assert by_label["failing"]["health"]["status"] == "error"
    assert by_label["failing"]["health"]["consecutive_failures"] == 1
    assert by_label["failing"]["health"]["latest_error"] == "boom"
    assert by_label["failing"]["last_good"] is None


@pytest.mark.asyncio
async def test_usage_health_is_not_bounded_by_history_window(db_session):
    """A long failure run must not hide an older successful snapshot.

    Health is derived from targeted queries (last success, last failure, failure
    count), not a bounded scan, so >200 consecutive failures still correctly
    report ``stale`` with the retained last-known-good snapshot.
    """
    now = datetime.now(UTC)
    async with db_session() as session:
        config = ProviderConfig(provider="fake", label="main", encrypted_api_key="encrypted", is_enabled=True)
        session.add(config)
        await session.flush()
        snapshots = [
            UsageSnapshot(
                provider_config_id=config.id,
                provider="fake",
                status="healthy",
                summary="42 credits",
                metrics=[{"label": "remaining", "value": 42, "unit": "credits"}],
                raw={},
                checked_at=now - timedelta(hours=1),
            )
        ]
        for i in range(250):
            snapshots.append(
                UsageSnapshot(
                    provider_config_id=config.id,
                    provider="fake",
                    status="error",
                    summary="",
                    metrics=[],
                    raw={},
                    error="timeout",
                    checked_at=now - timedelta(minutes=59) + timedelta(seconds=i),
                )
            )
        session.add_all(snapshots)
        await session.commit()

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/v1/usage", headers=auth)

    assert response.status_code == 200, response.text
    item = response.json()[0]
    assert item["health"]["status"] == "stale"
    assert item["health"]["consecutive_failures"] == 250
    assert item["last_good"] is not None
    assert item["last_good"]["metrics"][0]["value"] == 42


@pytest.mark.asyncio
async def test_codex_browser_oauth_status_callback_completion_and_replay(db_session, monkeypatch):
    from app.api import routes
    from app.providers.codex import CodexCredentials

    async def fake_exchange(code: str, code_verifier: str, *, timeout: float):
        assert code == "browser-code"
        assert code_verifier
        return CodexCredentials(
            access_token="auto-access-token",
            refresh_token="auto-refresh-token",
            expires_at=datetime.now(UTC) + timedelta(hours=1),
            account_id="acct_auto",
        ).to_secret_json()

    monkeypatch.setattr(settings, "codex_browser_oauth_auto_capture_enabled", True)
    monkeypatch.setattr(routes, "_start_codex_browser_listener", lambda loop: (True, None))
    monkeypatch.setattr(routes, "engine", db_session.kw["bind"])
    monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", fake_exchange)

    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post(
            "/api/v1/codex/oauth/browser/start",
            json={"label": "codex-auto"},
            headers=auth,
        )
        assert started.status_code == 200, started.text
        payload = started.json()
        assert payload["callback_available"] is True
        flow = routes._codex_browser_flows[payload["flow_id"]]
        assert "code_verifier" not in started.text

        pending = await client.get(f"/api/v1/codex/oauth/browser/{payload['flow_id']}/status", headers=auth)
        assert pending.json() == {"status": "pending", "error": None, "config_id": None, "label": None}

        ok, message = await routes._complete_codex_browser_callback(
            flow.state,
            f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}",
        )
        assert ok is True, message
        assert "Codex connected" in message

        completed = await client.get(f"/api/v1/codex/oauth/browser/{payload['flow_id']}/status", headers=auth)
        assert completed.status_code == 200, completed.text
        completed_payload = completed.json()
        assert completed_payload["status"] == "completed"
        assert completed_payload["label"] == "codex-auto"
        assert "auto-access-token" not in completed.text
        assert "auto-refresh-token" not in completed.text
        assert "code_verifier" not in completed.text

        replay_ok, replay_message = await routes._complete_codex_browser_callback(
            flow.state,
            f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}",
        )
        assert replay_ok is False
        assert "has finished" in replay_message


@pytest.mark.asyncio
async def test_codex_browser_callback_rejects_mismatched_flow_state(db_session, monkeypatch):
    from app.api import routes

    monkeypatch.setattr(settings, "codex_browser_oauth_auto_capture_enabled", True)
    monkeypatch.setattr(routes, "_start_codex_browser_listener", lambda loop: (True, None))
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        first = await client.post("/api/v1/codex/oauth/browser/start", headers=auth)
        second = await client.post("/api/v1/codex/oauth/browser/start", headers=auth)
        assert first.status_code == 200
        assert second.status_code == 200
        first_flow = routes._codex_browser_flows[first.json()["flow_id"]]
        second_flow = routes._codex_browser_flows[second.json()["flow_id"]]

        ok, message = await routes._complete_codex_browser_callback(
            first_flow.state,
            f"http://localhost:1455/auth/callback?code=browser-code&state={second_flow.state}",
        )
        assert ok is False
        assert "authorization failed" in message


@pytest.mark.asyncio
async def test_codex_browser_listener_startup_failure_keeps_manual_fallback(monkeypatch):
    from app.api import routes

    monkeypatch.setattr(settings, "codex_browser_oauth_auto_capture_enabled", True)
    monkeypatch.setattr(routes, "_start_codex_browser_listener", lambda loop: (False, "port_busy"))
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/browser/start", headers=auth)
        assert started.status_code == 200, started.text
        payload = started.json()
        assert payload["callback_available"] is False
        assert payload["fallback_reason"] == "port_busy"
        assert payload["authorization_url"].startswith("https://auth.openai.com/oauth/authorize?")
        assert "code_verifier" not in started.text


@pytest.mark.asyncio
async def test_codex_browser_default_disables_auto_capture_for_unknown_topology(monkeypatch):
    from app.api import routes

    called = False

    def fake_listener(loop):
        nonlocal called
        called = True
        return True, None

    monkeypatch.setattr(settings, "codex_browser_oauth_auto_capture_enabled", False)
    monkeypatch.setattr(routes, "_start_codex_browser_listener", fake_listener)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/browser/start", headers=auth)
    assert started.status_code == 200
    assert started.json()["callback_available"] is False
    assert started.json()["fallback_reason"] == "auto_capture_not_enabled"
    assert called is False


@pytest.mark.asyncio
async def test_codex_browser_duplicate_callbacks_only_exchange_once(db_session, monkeypatch):
    from app.api import routes
    from app.providers.codex import CodexCredentials

    calls = 0
    release = asyncio.Event()

    async def fake_exchange(code: str, code_verifier: str, *, timeout: float):
        nonlocal calls
        calls += 1
        await release.wait()
        return CodexCredentials(access_token="race-access", refresh_token="race-refresh").to_secret_json()

    monkeypatch.setattr(settings, "codex_browser_oauth_auto_capture_enabled", True)
    monkeypatch.setattr(routes, "_start_codex_browser_listener", lambda loop: (True, None))
    monkeypatch.setattr(routes, "engine", db_session.kw["bind"])
    monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", fake_exchange)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/browser/start", json={"label": "race"}, headers=auth)
        flow = routes._codex_browser_flows[started.json()["flow_id"]]
        callback = f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}"
        first = asyncio.create_task(routes._complete_codex_browser_callback(flow.state, callback))
        await asyncio.sleep(0)
        second = await routes._complete_codex_browser_callback(flow.state, callback)
        release.set()
        first_result = await first
        assert first_result[0] is True
        assert second[0] is False
        assert calls == 1


@pytest.mark.asyncio
async def test_codex_browser_manual_cannot_retarget_flow(db_session, monkeypatch):
    from app.api import routes
    from app.core.crypto import CryptoService
    from app.providers.codex import CodexCredentials

    async def fake_exchange(code: str, code_verifier: str, *, timeout: float):
        return CodexCredentials(access_token="target-access", refresh_token="target-refresh").to_secret_json()

    monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", fake_exchange)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        a = await client.post(
            "/api/v1/configs",
            json={
                "provider": "codex",
                "label": "a",
                "api_key": CodexCredentials(access_token="a", refresh_token="a").to_secret_json(),
            },
            headers=auth,
        )
        b = await client.post(
            "/api/v1/configs",
            json={
                "provider": "codex",
                "label": "b",
                "api_key": CodexCredentials(access_token="b", refresh_token="b").to_secret_json(),
            },
            headers=auth,
        )
        flow_start = await client.post(
            "/api/v1/codex/oauth/browser/start", json={"config_id": a.json()["id"]}, headers=auth
        )
        flow = routes._codex_browser_flows[flow_start.json()["flow_id"]]
        completed = await client.post(
            f"/api/v1/codex/oauth/browser/{flow_start.json()['flow_id']}/complete",
            json={
                "config_id": b.json()["id"],
                "callback": f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}",
            },
            headers=auth,
        )
        assert completed.status_code == 200
        assert completed.json()["config"]["id"] == a.json()["id"]
    async with db_session() as session:
        rows = (await session.execute(select(ProviderConfig).order_by(ProviderConfig.id))).scalars().all()
        secrets = [
            json.loads(CryptoService(settings.encryption_key).decrypt(row.encrypted_api_key))["refresh_token"]
            for row in rows
        ]
        assert secrets == ["target-refresh", "b"]


@pytest.mark.asyncio
async def test_codex_browser_raw_exception_is_sanitized(db_session, monkeypatch):
    from app.api import routes

    async def fake_exchange(code: str, code_verifier: str, *, timeout: float):
        raise ValueError("boom code=SECRET_CODE access_token=SECRET_TOKEN")

    monkeypatch.setattr(settings, "codex_browser_oauth_auto_capture_enabled", True)
    monkeypatch.setattr(routes, "_start_codex_browser_listener", lambda loop: (True, None))
    monkeypatch.setattr(routes, "engine", db_session.kw["bind"])
    monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", fake_exchange)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/browser/start", headers=auth)
        flow = routes._codex_browser_flows[started.json()["flow_id"]]
        ok, message = await routes._complete_codex_browser_callback(
            flow.state, f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}"
        )
        assert ok is False
        status_response = await client.get(
            f"/api/v1/codex/oauth/browser/{started.json()['flow_id']}/status", headers=auth
        )
    html_page = routes._codex_browser_result_page(False, message)
    combined = message + status_response.text + html_page
    assert "SECRET_CODE" not in combined
    assert "SECRET_TOKEN" not in combined
    assert "Unable to exchange" in combined


@pytest.mark.asyncio
async def test_codex_browser_manual_retry_after_automatic_exchange_failure(db_session, monkeypatch):
    from app.api import routes
    from app.providers.codex import CodexCredentials

    calls = 0

    async def fake_exchange(code: str, code_verifier: str, *, timeout: float):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise ValueError("temporary exchange failure code=SECRET_CODE access_token=SECRET_TOKEN")
        return CodexCredentials(access_token="retry-access", refresh_token="retry-refresh").to_secret_json()

    monkeypatch.setattr(settings, "codex_browser_oauth_auto_capture_enabled", True)
    monkeypatch.setattr(routes, "_start_codex_browser_listener", lambda loop: (True, None))
    monkeypatch.setattr(routes, "engine", db_session.kw["bind"])
    monkeypatch.setattr(routes.codex_oauth, "exchange_browser_authorization_code", fake_exchange)
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        started = await client.post("/api/v1/codex/oauth/browser/start", json={"label": "retry"}, headers=auth)
        flow = routes._codex_browser_flows[started.json()["flow_id"]]
        callback = f"http://localhost:1455/auth/callback?code=browser-code&state={flow.state}"

        automatic_ok, automatic_message = await routes._complete_codex_browser_callback(flow.state, callback)
        assert automatic_ok is False
        assert automatic_message == "Unable to exchange the Codex authorization code."

        manual = await client.post(
            f"/api/v1/codex/oauth/browser/{started.json()['flow_id']}/complete",
            json={"callback": callback},
            headers=auth,
        )
        assert manual.status_code == 200, manual.text
        assert manual.json()["status"] == "completed"
        assert manual.json()["config"]["label"] == "retry"
        assert calls == 2


async def _health_fixture(db_session, *, age: timedelta, metrics: list[dict], thresholds: list[dict] | None = None):
    async with db_session() as session:
        config = ProviderConfig(
            provider="codex", label="main", encrypted_api_key="encrypted", alert_thresholds=thresholds or []
        )
        session.add(config)
        await session.flush()
        session.add(
            UsageSnapshot(
                provider_config_id=config.id,
                provider="codex",
                status="healthy",
                summary="ok",
                metrics=metrics,
                raw={},
                checked_at=datetime.now(UTC) - age,
            )
        )
        await session.commit()
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", headers=auth) as client:
        (row,) = (await client.get("/api/v1/usage")).json()
        return row, (await client.get("/api/v1/homepage")).json()


@pytest.mark.asyncio
async def test_old_successful_collection_does_not_stay_healthy(db_session):
    metrics = [{"label": "weekly_remaining_percent", "value": 42, "unit": "%"}]
    age = timedelta(minutes=2 * settings.auto_poll_interval_minutes + 1)
    row, page = await _health_fixture(db_session, age=age, metrics=metrics)
    assert (row["health"]["status"], row["health"]["is_stale"], row["health"]["fresh_until"]) == ("stale", True, None)
    # The reading itself is kept.
    assert row["last_good"]["metrics"][0]["value"] == 42
    assert (page["healthy_providers"], page["degraded_providers"], page["list"][0]["status"]) == (0, 1, "stale")

    # Pausing it is a choice, not a fault.
    async with db_session() as session:
        (await session.execute(select(ProviderConfig))).scalar_one().is_enabled = False
        await session.commit()
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", headers=auth) as client:
        assert (await client.get("/api/v1/homepage")).json()["healthy_providers"] == 1


@pytest.mark.asyncio
async def test_recent_collection_reports_its_deadline(db_session):
    row, page = await _health_fixture(
        db_session, age=timedelta(minutes=1), metrics=[{"label": "weekly_remaining_percent", "value": 0, "unit": "%"}]
    )
    assert row["health"]["status"] == "healthy"
    left = datetime.fromisoformat(row["health"]["fresh_until"]) - datetime.now(UTC)
    assert timedelta(0) < left < timedelta(minutes=2 * settings.auto_poll_interval_minutes)
    assert page["healthy_providers"] == 1


@pytest.mark.asyncio
async def test_alert_of_a_reset_direct_window_becomes_historical(db_session):
    now = datetime.now(UTC)
    rule = {"direction": "decreasing", "critical": 10}
    row, _ = await _health_fixture(
        db_session,
        age=timedelta(minutes=10),
        metrics=[
            {"label": "session_remaining_percent", "value": 0, "unit": "%"},
            {"label": "session_reset_at", "value": (now - timedelta(minutes=5)).isoformat()},
            {"label": "weekly_remaining_percent", "value": 5, "unit": "%"},
            {"label": "weekly_reset_at", "value": (now + timedelta(days=1)).isoformat()},
        ],
        thresholds=[{"metric": f"{name}_remaining_percent", **rule} for name in ("session", "weekly")],
    )
    assert row["alert_state"] == "critical" and row["health"]["status"] == "healthy"
    assert [alert["metric"] for alert in row["alerts"]] == ["weekly_remaining_percent"]
    assert [alert["metric"] for alert in row["historical_alerts"]] == ["session_remaining_percent"]


async def _homepage_fixture(db_session, provider, metrics, *, status="healthy", age=timedelta(minutes=10), error=None):
    async with db_session() as session:
        config = ProviderConfig(provider=provider, label="main", encrypted_api_key="encrypted")
        session.add(config)
        await session.flush()
        checked_at = datetime.now(UTC) - age
        rows = [(status, metrics, None, checked_at)]
        if error:
            rows.append(("error", {}, error, checked_at + timedelta(minutes=1)))
        for state, values, message, when in rows:
            session.add(
                UsageSnapshot(
                    provider_config_id=config.id,
                    provider=provider,
                    status=state,
                    summary="42% session left",
                    metrics=[{"label": label, "value": value} for label, value in values.items()],
                    raw={},
                    error=message,
                    checked_at=when,
                )
            )
        await session.commit()
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", headers=auth) as client:
        response = await client.get("/api/v1/homepage")
        assert response.status_code == 200, response.text
        return response.json()


def _soon(minutes):
    return (datetime.now(UTC) + timedelta(minutes=minutes)).isoformat()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [None, "Provider request timed out"])
async def test_homepage_drops_a_percentage_when_its_window_resets(db_session, error):
    metrics = {
        "session_remaining_percent": 42,
        "session_reset_at": _soon(-5),
        "weekly_remaining_percent": 80,
        "weekly_reset_at": _soon(600),
    }
    page = await _homepage_fixture(db_session, "codex", metrics, error=error)
    (row,) = page["list"]
    assert row["value"] == "Session reset • Weekly 80% left"
    assert row["status"] == ("stale" if error else "degraded")
    assert (page["healthy_providers"], page["degraded_providers"]) == (0, 1)
    assert "codex_main_session_remaining_percent" not in page["metrics"]
    if not error:
        assert page["metrics"]["codex_main_weekly_remaining_percent"] == 80
    assert "42" not in row["value"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("provider", "metrics", "value"),
    [
        ("codex", {"session_remaining_percent": 42, "session_reset_at": -5}, "Session reset"),
        (
            "firecrawl",
            {"credits_remaining": 42, "usage_percent": 42, "plan_credits": 100, "billing_period_end": -5},
            "Quota reset; waiting for a new reading",
        ),
        (
            "codex",
            {"review_weekly_remaining_percent": 42, "review_weekly_reset_at": -5},
            "Quota reset; waiting for a new reading",
        ),
    ],
)
async def test_homepage_never_falls_back_to_a_summary_from_before_a_reset(db_session, provider, metrics, value):
    metrics = {key: _soon(entry) if entry == -5 else entry for key, entry in metrics.items()}
    page = await _homepage_fixture(db_session, provider, metrics)
    assert page["list"][0]["value"] == value
    assert 42 not in page["metrics"].values()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("provider", "status", "metrics", "healthy"),
    [
        ("opencode-go", "degraded", {"five_hour_used_percent": 100, "exhausted": True}, 1),
        ("minimax", "degraded", {"weekly_used_percent": 100, "exhausted": True}, 1),
        ("deepseek", "degraded", {"available": False, "total_balance": 0}, 1),
        ("firecrawl", "degraded", {"credits_remaining": 5}, 0),
        ("codex", "healthy", {"session_remaining_percent": 50, "weekly_remaining_percent": None}, 0),
        ("codex", "healthy", {"weekly_remaining_percent": 0}, 1),
    ],
)
async def test_homepage_counts_follow_the_reading_not_the_usage(db_session, provider, status, metrics, healthy):
    page = await _homepage_fixture(db_session, provider, metrics, status=status)
    assert (page["healthy_providers"], page["degraded_providers"]) == (healthy, 1 - healthy)
    assert page["list"][0]["status"] == ("healthy" if healthy else "degraded")
    assert "None" not in page["list"][0]["value"]


@pytest.mark.asyncio
async def test_homepage_leaves_nested_provider_details_out_of_flat_metrics(db_session):
    groups = [{"model": "general", "weekly_used_percent": 42}]
    page = await _homepage_fixture(db_session, "minimax", {"resource_groups": groups, "weekly_used_percent": 42})
    auth = {"Authorization": "Bearer test-admin-session-token-123"}
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test", headers=auth) as client:
        response = await client.get("/api/v1/usage")
    assert response.status_code == 200
    assert response.json()[0]["latest"]["metrics"][0]["value"] == groups
    assert page["metrics"] == {"minimax_main_weekly_used_percent": 42}
