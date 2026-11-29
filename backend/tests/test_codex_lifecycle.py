import asyncio
import base64
import json
from datetime import UTC, datetime, timedelta

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.core.config import settings
from app.core.crypto import CryptoService
from app.models import ProviderConfig
from app.providers.codex import CodexAdapter, CodexCredentials
from app.providers.codex_lifecycle import CodexLifecycle
from app.providers.codex_ownership import assign_codex_refresh
from app.providers.errors import ProviderError
from db_fixtures import fixture_engine


@pytest_asyncio.fixture
async def db(tmp_path):
    async with fixture_engine(f"sqlite+aiosqlite:///{tmp_path / 'codex.db'}") as engine:
        yield engine


class Connection:
    def __init__(self, engine, handler):
        self.engine = engine
        self.sessions = async_sessionmaker(engine, expire_on_commit=False)
        self.crypto = CryptoService(settings.encryption_key)
        self.handler = handler

    async def seed(self, *, expires_at=None, last_refresh_at=None):
        secret = CodexCredentials(
            "old-access", "old-refresh", expires_at, "account", "workspace", "old-id", last_refresh_at
        ).to_secret_json()
        async with self.sessions.begin() as s:
            config = ProviderConfig(provider="codex", label="codex", encrypted_api_key=self.crypto.encrypt(secret))
            s.add(config)
            await s.flush()
            await assign_codex_refresh(s, config.id, self.crypto.codex_refresh_fingerprint("old-refresh"))
        self.id = config.id
        return secret

    async def stored(self):
        async with self.sessions() as s:
            encrypted = await s.scalar(select(ProviderConfig.encrypted_api_key).where(ProviderConfig.id == self.id))
        assert "old-refresh" not in encrypted and "new-refresh" not in encrypted
        return CodexCredentials.from_secret_json(self.crypto.decrypt(encrypted))

    def adapter(self, secret, *, revision=1):
        adapter = CodexAdapter(secret, timeout=2, transport=httpx.MockTransport(self.handler))
        lifecycle = CodexLifecycle(self.engine, self.crypto, self.id, revision, adapter)
        adapter.refresh_credentials = lifecycle.resolve
        adapter.record_usage_success = lifecycle.record_usage_success
        return adapter


def oauth_response(*, metadata=True):
    payload = {"access_token": "new-access", "refresh_token": "new-refresh"}
    if metadata:
        payload["expires_in"] = 3600
    return httpx.Response(200, json=payload)


@pytest.mark.asyncio
async def test_rotation_commits_before_usage_and_survives_new_lifecycle(db):
    requests = []

    async def handler(request):
        requests.append(request.method)
        if request.method == "POST":
            assert json.loads(request.content)["refresh_token"] == "old-refresh"
            return oauth_response(metadata=False)
        assert request.headers["Authorization"] == "Bearer new-access"
        assert request.headers["ChatGPT-Account-ID"] == "account"
        assert (await connection.stored()).refresh_token == "new-refresh"
        return httpx.Response(503 if len(requests) == 2 else 200, json={"plan_type": "Plus"})

    connection = Connection(db, handler)
    secret = await connection.seed(expires_at=datetime.now(UTC) - timedelta(seconds=1))
    with pytest.raises(ProviderError, match="OpenAI upstream error"):
        await connection.adapter(secret).fetch_usage()
    stored = await connection.stored()
    assert stored.expires_at is None
    assert stored.last_refresh_at is not None
    assert (stored.account_id, stored.workspace_id, stored.id_token) == ("account", "workspace", "old-id")

    # A new session factory and lifecycle reload from the database, not memory.
    restarted = Connection(db, handler)
    restarted.id = connection.id
    assert (await restarted.adapter(stored.to_secret_json()).fetch_usage()).status == "healthy"
    assert requests == ["POST", "GET", "GET"]


@pytest.mark.asyncio
@pytest.mark.parametrize("reactive", [False, True])
async def test_concurrent_connections_only_rotate_once(db, reactive):
    entered, release, both_old_requests = asyncio.Event(), asyncio.Event(), asyncio.Event()
    refreshes = old_requests = new_requests = 0

    async def handler(request):
        nonlocal refreshes, old_requests, new_requests
        if request.method == "POST":
            refreshes += 1
            entered.set()
            await release.wait()
            return oauth_response()
        if request.headers["authorization"] == "Bearer old-access":
            old_requests += 1
            if old_requests == 2:
                both_old_requests.set()
            await both_old_requests.wait()
            return httpx.Response(401, json={"error": "invalid_token"})
        new_requests += 1
        return httpx.Response(200, json={"plan_type": "Plus"})

    connection = Connection(db, handler)
    expires = datetime.now(UTC) + timedelta(hours=2) if reactive else None
    secret = await connection.seed(expires_at=expires)
    tasks = [asyncio.create_task(connection.adapter(secret).fetch_usage()) for _ in range(2)]
    try:
        await asyncio.wait_for(entered.wait(), timeout=3)
        if reactive:
            assert old_requests == 2
    finally:
        release.set()
        results = await asyncio.gather(*tasks)
    assert [result.status for result in results] == ["healthy", "healthy"]
    assert refreshes == 1 and new_requests == 2
    assert (await connection.stored()).refresh_token == "new-refresh"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "response_code,error_code,expected,refreshes",
    [
        (401, "account_deactivated", "account_access", 0),
        (403, "workspace_access_denied", "account_access", 0),
        (401, "invalid_token", "account_access", 1),
        (429, "too_many_requests", "rate_limit", 0),
    ],
)
async def test_usage_rejection_categories_and_retry_limit(db, response_code, error_code, expected, refreshes):
    requests = []

    async def handler(request):
        requests.append(request.method)
        if request.method == "POST":
            return oauth_response()
        return httpx.Response(response_code, json={"error": {"code": error_code, "message": "secret-new-refresh"}})

    connection = Connection(db, handler)
    secret = await connection.seed(expires_at=datetime.now(UTC) + timedelta(hours=2))
    with pytest.raises(ProviderError) as raised:
        await connection.adapter(secret).fetch_usage()
    assert raised.value.category == expected
    if error_code == "account_deactivated":
        assert "deactivated" in raised.value.message
    assert raised.value.response_body is None
    assert requests == (["GET", "POST", "GET"] if refreshes else ["GET"])
    assert (await connection.stored()).refresh_token == ("new-refresh" if refreshes else "old-refresh")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "outcome,category,state,retryable",
    [
        ("rejected", "authentication", "rejected", False),
        ("429", "rate_limit", "rate_limit", True),
        ("403", "account_access", "account_access", False),
        ("connect", "network", "network", True),
        ("timeout", "timeout", "uncertain", False),
        ("malformed", "invalid_response", "uncertain", False),
        ("503", "upstream_http", "uncertain", False),
        ("oauth-unavailable", "upstream_http", "upstream_http", True),
    ],
)
async def test_exchange_errors_persist_state_without_reusing_token(db, caplog, outcome, category, state, retryable):
    refreshes = 0

    async def handler(request):
        nonlocal refreshes
        if request.method == "GET":
            return httpx.Response(401, json={"error": "invalid_token"})
        refreshes += 1
        if outcome == "rejected":
            return httpx.Response(401, json={"error": {"code": "refresh_token_reused", "message": "old-refresh"}})
        if outcome == "429":
            return httpx.Response(429, headers={"retry-after": "180"}, text="old-refresh")
        if outcome == "oauth-unavailable":
            return httpx.Response(503, json={"error": "temporarily_unavailable", "error_description": "old-refresh"})
        if outcome == "connect":
            raise httpx.ConnectError("old-refresh", request=request)
        if outcome == "timeout":
            raise httpx.ReadTimeout("old-refresh", request=request)
        if outcome == "malformed":
            return httpx.Response(200, json=["old-refresh"])
        return httpx.Response(int(outcome), text="old-refresh")

    connection = Connection(db, handler)
    secret = await connection.seed()
    with pytest.raises(ProviderError) as raised:
        await connection.adapter(secret).fetch_usage()
    error = raised.value
    assert (error.category, error.stage, error.retryable) == (category, "oauth_refresh", retryable)
    assert "old-refresh" not in str(error.to_log_fields()) + str(error.to_dict()) + caplog.text
    stored = await connection.stored()
    assert stored.refresh_state == state
    if outcome == "429":
        assert stored.retry_at > datetime.now(UTC) + timedelta(seconds=170)
    with pytest.raises(ProviderError):
        await connection.adapter(stored.to_secret_json()).fetch_usage()
    assert refreshes == 1


@pytest.mark.asyncio
async def test_definitive_transient_failure_can_recover_after_backoff(db):
    exchanges = 0

    async def handler(request):
        nonlocal exchanges
        if request.method == "POST":
            exchanges += 1
            if exchanges == 1:
                raise httpx.ConnectTimeout("fixture", request=request)
            return httpx.Response(200, json={"access_token": "new-access", "expires_in": 3600})
        return httpx.Response(200, json={"plan_type": "Plus"})

    connection = Connection(db, handler)
    secret = await connection.seed()
    with pytest.raises(ProviderError) as error:
        await connection.adapter(secret).fetch_usage()
    assert error.value.retryable is True
    stored = await connection.stored()
    stored.retry_at = datetime.now(UTC) - timedelta(seconds=1)
    async with connection.sessions.begin() as s:
        config = await s.get(ProviderConfig, connection.id)
        config.encrypted_api_key = connection.crypto.encrypt(stored.to_secret_json())
    assert (await connection.adapter(stored.to_secret_json()).fetch_usage()).status == "healthy"
    stored = await connection.stored()
    assert stored.refresh_token == "old-refresh"  # OpenAI may omit rotation.
    assert stored.refresh_state is None and stored.retry_at is None
    assert exchanges == 2


@pytest.mark.asyncio
async def test_expired_crash_marker_never_allows_replay(db):
    async def handler(request):
        pytest.fail("A prior process could have consumed the token")

    connection = Connection(db, handler)
    await connection.seed()
    pending = CodexCredentials(
        "old-access", "old-refresh", refresh_state="pending", retry_at=datetime.now(UTC) - timedelta(seconds=1)
    )
    async with connection.sessions.begin() as s:
        config = await s.get(ProviderConfig, connection.id)
        config.encrypted_api_key = connection.crypto.encrypt(pending.to_secret_json())
    with pytest.raises(ProviderError, match="outcome is unknown"):
        await connection.adapter(pending.to_secret_json()).fetch_usage()


@pytest.mark.asyncio
@pytest.mark.parametrize("replace_credentials", [True, False])
async def test_edit_during_exchange_does_not_overwrite_replacement_or_lose_rotation(db, replace_credentials):
    async def handler(request):
        assert request.method == "POST"
        async with connection.sessions.begin() as s:
            config = await s.get(ProviderConfig, connection.id)
            config.usage_revision += 1
            config.extra = {"note": "new config revision"}
            if replace_credentials:
                replacement = CodexCredentials("replacement-access", "replacement-refresh")
                config.encrypted_api_key = connection.crypto.encrypt(replacement.to_secret_json())
                await s.flush()
                await assign_codex_refresh(
                    s, config.id, connection.crypto.codex_refresh_fingerprint("replacement-refresh")
                )
        return oauth_response()

    connection = Connection(db, handler)
    secret = await connection.seed()
    adapter = connection.adapter(secret)
    if replace_credentials:
        with pytest.raises(ProviderError, match="configuration changed"):
            await adapter.refresh_credentials(adapter.credentials, False)
    else:
        await adapter.refresh_credentials(adapter.credentials, False)
    assert (await connection.stored()).refresh_token == (
        "replacement-refresh" if replace_credentials else "new-refresh"
    )


@pytest.mark.asyncio
async def test_cancellation_after_claim_still_commits_rotation(db):
    entered, release = asyncio.Event(), asyncio.Event()

    async def handler(request):
        assert request.method == "POST"
        entered.set()
        await release.wait()
        return oauth_response()

    connection = Connection(db, handler)
    secret = await connection.seed()
    task = asyncio.create_task(connection.adapter(secret).fetch_usage())
    await asyncio.wait_for(entered.wait(), timeout=3)
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert (await connection.stored()).refresh_token == "new-refresh"


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [400, 403])
async def test_nonretryable_refresh_backoff_survives_poll_and_expires(db, status):
    exchanges = 0

    async def handler(request):
        nonlocal exchanges
        if request.method == "GET":
            return httpx.Response(200, json={"plan_type": "Plus"})
        exchanges += 1
        if exchanges == 1:
            return httpx.Response(status, json={"error": "invalid_client" if status == 400 else "access_denied"})
        return oauth_response()

    connection = Connection(db, handler)
    expired = datetime.now(UTC) - timedelta(minutes=2)
    secret = await connection.seed(expires_at=expired)
    with pytest.raises(ProviderError) as first:
        await connection.adapter(secret).fetch_usage()
    assert first.value.retryable is False
    stored = await connection.stored()
    assert stored.retry_at > datetime.now(UTC) + timedelta(hours=23)
    for _ in range(2):
        with pytest.raises(ProviderError) as later:
            await connection.adapter(stored.to_secret_json()).fetch_usage()
        assert later.value.retryable is False
    assert exchanges == 1
    stored.retry_at = datetime.now(UTC) - timedelta(seconds=1)
    async with connection.sessions.begin() as session:
        config = await session.get(ProviderConfig, connection.id)
        config.encrypted_api_key = connection.crypto.encrypt(stored.to_secret_json())
    assert (await connection.adapter(stored.to_secret_json()).fetch_usage()).status == "healthy"
    assert (await connection.stored()).refresh_state is None
    assert exchanges == 2


@pytest.mark.asyncio
async def test_confirmed_expiry_bypasses_recovery_cooldown(db):
    exchanges = 0

    async def handler(request):
        nonlocal exchanges
        if request.method == "POST":
            exchanges += 1
            return oauth_response()
        return httpx.Response(200, json={"plan_type": "Plus"})

    connection = Connection(db, handler)
    now = datetime.now(UTC)
    await connection.seed(expires_at=now - timedelta(minutes=1), last_refresh_at=now - timedelta(hours=1))
    stored = await connection.stored()
    stored.recovery_not_before = now + timedelta(hours=1)
    async with connection.sessions.begin() as session:
        config = await session.get(ProviderConfig, connection.id)
        config.encrypted_api_key = connection.crypto.encrypt(stored.to_secret_json())
    assert (await connection.adapter(stored.to_secret_json()).fetch_usage()).status == "healthy"
    assert exchanges == 1
    assert (await connection.stored()).recovery_not_before is None


def test_missing_expiry_uses_jwt_hint_or_bootstrap_and_refresh_age():
    now = datetime.now(UTC)
    expiry = int((now + timedelta(hours=2)).timestamp())
    jwt = base64.urlsafe_b64encode(json.dumps({"exp": expiry}).encode()).decode().rstrip("=")
    creds = CodexCredentials.from_secret_json(json.dumps({"access_token": f"eyJ9.{jwt}.sig", "refresh_token": "rt"}))
    assert creds.expires_at == datetime.fromtimestamp(expiry, UTC)
    assert not creds.needs_refresh(now)
    assert creds.needs_refresh(now + timedelta(hours=2))
    assert CodexCredentials("opaque", "rt").needs_refresh(now)
    assert not CodexCredentials("opaque", "rt", last_refresh_at=now).needs_refresh(now)
    assert CodexCredentials("opaque", "rt", last_refresh_at=now - timedelta(days=8)).needs_refresh(now)
