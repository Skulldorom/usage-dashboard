"""Lifetime, renewal, revocation and browser protection of admin sessions."""

import asyncio
import json
import os
import sqlite3
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core import admin_sessions, auth
from app.core.config import Settings, settings
from app.database import get_session
from app.main import app
from app.models import AdminCredential, AdminSession, ApiToken
from db_fixtures import fixture_engine

API = "/api/v1"
PASSWORD = "correct horse battery staple"
NEW_PASSWORD = "another correct password"
RESET_CODE = "reset-code-fixture"
PAGE = {"X-Usage-Dashboard-Client": "web", "Origin": "http://nas.lan:3000"}
HTTPS_PAGE = {"X-Usage-Dashboard-Client": "web-secure", "Origin": "https://usage.example.com"}
DAY = timedelta(days=1)


class Clock:
    def __init__(self):
        self.now = datetime(2026, 1, 1, 12, tzinfo=UTC)

    def __call__(self):
        return self.now

    def advance(self, **kwargs):
        self.now += timedelta(**kwargs)


@pytest.fixture
def clock(monkeypatch):
    clock = Clock()
    monkeypatch.setattr(auth, "_now", clock)
    return clock


@pytest_asyncio.fixture
async def db(tmp_path, monkeypatch, clock):
    monkeypatch.setattr(settings, "homepage_allowed_hosts_raw", "")
    for name in ("expire", "idle_timeout", "max_lifetime"):
        monkeypatch.setattr(settings, f"admin_session_{name}_hours", None)
    real_hash = auth._password_hash
    monkeypatch.setattr(auth, "_password_hash", lambda password: real_hash(password, salt="fixture"))
    async with fixture_engine(f"sqlite+aiosqlite:///{tmp_path / 'fixture.db'}") as engine:
        Session = async_sessionmaker(engine, expire_on_commit=False)
        async with Session.begin() as session:
            session.add(AdminCredential(password_hash=real_hash(PASSWORD)))

        async def override_session():
            async with Session() as session:
                yield session

        app.dependency_overrides[get_session] = override_session
        try:
            yield Session
        finally:
            app.dependency_overrides.clear()


def browser(headers=PAGE, base_url="http://nas.lan"):
    """A browser tab with its own cookie jar."""
    return AsyncClient(transport=ASGITransport(app=app), base_url=base_url, headers=headers)


async def sign_in(client, password=PASSWORD):
    response = await client.post(f"{API}/auth/login", json={"password": password})
    assert response.status_code == 200, response.text
    return response


async def is_signed_in(client):
    status = (await client.get(f"{API}/auth/status")).json()["authenticated"]
    # The status must agree with what a protected route decides.
    assert (await client.get(f"{API}/configs")).status_code == (200 if status else 401)
    return status


async def renew(client):
    return (await client.post(f"{API}/auth/session/renew")).status_code


async def arm_reset(Session, clock):
    async with Session.begin() as session:
        credential = await auth.get_admin_credential(session)
        credential.reset_code_hash = auth._hash_secret(RESET_CODE)
        credential.reset_code_expires_at = clock.now + timedelta(minutes=30)


async def count_sessions(Session):
    async with Session() as session:
        return await session.scalar(select(func.count()).select_from(AdminSession))


# --- lifetime ---


@pytest.mark.asyncio
async def test_session_survives_24_hours_and_ends_after_30_idle_days(db, clock):
    async with browser() as tab:
        await sign_in(tab)
        clock.advance(hours=25)
        assert await is_signed_in(tab)
        clock.now += 30 * DAY - timedelta(hours=25, microseconds=1)
        assert await is_signed_in(tab)
        clock.advance(microseconds=1)
        assert not await is_signed_in(tab)
        assert await renew(tab) == 401
        assert not await is_signed_in(tab)


@pytest.mark.asyncio
async def test_activity_renews_until_the_absolute_limit(db, clock):
    async with browser() as tab:
        await sign_in(tab)
        for _ in range(4):
            clock.advance(days=20)
            assert await renew(tab) == 204
        clock.now += 10 * DAY - timedelta(microseconds=1)
        assert await renew(tab) == 204
        assert await is_signed_in(tab)
        clock.advance(microseconds=1)
        assert not await is_signed_in(tab)
        assert await renew(tab) == 401


@pytest.mark.asyncio
async def test_data_requests_do_not_renew(db, clock):
    async with browser() as tab:
        await sign_in(tab)
        for _ in range(30):
            assert await is_signed_in(tab)
            assert (await tab.get(f"{API}/usage")).status_code == 200
            assert (await tab.get(f"{API}/poll/status")).status_code == 200
            clock.advance(days=1)
        assert not await is_signed_in(tab)


@pytest.mark.asyncio
async def test_frequent_renewals_write_at_most_once_a_minute(db, clock):
    async def last_active():
        async with db() as session:
            value = await session.scalar(select(AdminSession.last_active_at))
            return value.replace(tzinfo=UTC)

    async with browser() as tab:
        await sign_in(tab)
        started = clock.now
        clock.advance(seconds=59)
        assert await renew(tab) == 204
        assert await last_active() == started
        clock.advance(seconds=1)
        assert await renew(tab) == 204
        assert await last_active() == clock.now


@pytest.mark.asyncio
async def test_explicit_legacy_setting_keeps_a_fixed_lifetime(db, clock, monkeypatch):
    monkeypatch.setattr(settings, "admin_session_expire_hours", 48)
    async with browser() as tab, browser({}) as script:
        await sign_in(tab)
        token = (await sign_in(script)).json()["access_token"]
        clock.advance(hours=47)
        assert await renew(tab) == 204
        clock.now += timedelta(hours=1, microseconds=-1)
        script.headers["Authorization"] = f"Bearer {token}"
        assert await is_signed_in(tab) and await is_signed_in(script)
        clock.advance(microseconds=1)
        assert not await is_signed_in(tab) and not await is_signed_in(script)


@pytest.mark.asyncio
async def test_sign_in_outside_the_browser_keeps_its_bearer_contract(db, clock, monkeypatch):
    async with browser({}) as script:
        response = await sign_in(script)
        assert "set-cookie" not in response.headers
        body = response.json()
        assert body["token_type"] == "bearer"
        assert datetime.fromisoformat(body["expires_at"]) == clock.now + DAY
        script.headers["Authorization"] = f"Bearer {body['access_token']}"
        clock.advance(hours=23)
        # An explicit renewal changes a bearer token's lifetime in neither direction.
        monkeypatch.setattr(settings, "admin_session_idle_timeout_hours", 1)
        assert await renew(script) == 204
        clock.now += timedelta(hours=1, microseconds=-1)
        assert await is_signed_in(script)
        clock.advance(microseconds=1)
        assert not await is_signed_in(script)


@pytest.mark.parametrize(
    ("env", "limits", "api_hours"),
    [
        ({}, (720, 2160), 24),
        # Compose passes unset variables as empty strings.
        ({"EXPIRE": "", "IDLE_TIMEOUT": "", "MAX_LIFETIME": ""}, (720, 2160), 24),
        ({"EXPIRE": "24"}, (24, 24), 24),
        ({"EXPIRE": "8760"}, (8760, 8760), 8760),
        ({"EXPIRE": "24", "IDLE_TIMEOUT": "168"}, (168, 2160), 24),
        ({"EXPIRE": "12", "MAX_LIFETIME": "240"}, (240, 240), 12),
        ({"IDLE_TIMEOUT": "100", "MAX_LIFETIME": "100"}, (100, 100), 24),
    ],
)
def test_configuration_precedence(monkeypatch, env, limits, api_hours):
    for name in ("EXPIRE", "IDLE_TIMEOUT", "MAX_LIFETIME"):
        monkeypatch.delenv(f"ADMIN_SESSION_{name}_HOURS", raising=False)
    for name, value in env.items():
        monkeypatch.setenv(f"ADMIN_SESSION_{name}_HOURS", value)
    configured = Settings(_env_file=None)
    assert configured.admin_session_limits == tuple(timedelta(hours=hours) for hours in limits)
    assert configured.admin_api_session_lifetime == timedelta(hours=api_hours)


@pytest.mark.parametrize(
    "values",
    [
        {"admin_session_idle_timeout_hours": 48, "admin_session_max_lifetime_hours": 24},
        {"admin_session_idle_timeout_hours": 2161},
        {"admin_session_idle_timeout_hours": 0},
        {"admin_session_max_lifetime_hours": 9601},
    ],
)
def test_impossible_limits_are_rejected(values):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, **values)


@pytest.mark.asyncio
async def test_storage_stays_bounded_and_frequent_scripts_do_not_evict_a_browser(db, clock, monkeypatch):
    monkeypatch.setattr(admin_sessions, "MAX_SESSIONS", 5)
    async with browser() as tab, browser({}) as script:
        await sign_in(tab)
        for _ in range(8):
            clock.advance(minutes=1)
            newest = (await sign_in(script)).json()["access_token"]
        assert await count_sessions(db) == 5
        assert await is_signed_in(tab)
        script.headers["Authorization"] = f"Bearer {newest}"
        assert await is_signed_in(script)
        # The next sign-in removes everything that has expired.
        clock.advance(days=31)
        await sign_in(tab)
        assert await count_sessions(db) == 1


# --- revocation and concurrency ---


@pytest.mark.asyncio
async def test_logout_revokes_only_this_session_and_can_be_repeated(db, clock):
    async with browser() as tab, browser() as other:
        await sign_in(tab)
        await sign_in(other)
        cookies = dict(tab.cookies)
        for _ in range(2):
            assert (await tab.post(f"{API}/auth/logout")).status_code == 204
        assert not tab.cookies
        # A copy of the cookie is worthless, and activity cannot bring it back.
        tab.cookies.update(cookies)
        clock.advance(minutes=5)
        assert await renew(tab) == 401
        assert not await is_signed_in(tab)
        assert await is_signed_in(other)


@pytest.mark.asyncio
async def test_logout_keeps_the_cookie_when_revoking_failed(db, monkeypatch):
    async with browser() as tab:
        await sign_in(tab)

        async def fail(*args):
            raise RuntimeError("database unavailable")

        with monkeypatch.context() as broken:
            broken.setattr(auth, "revoke_sessions", fail)
            transport = ASGITransport(app=app, raise_app_exceptions=False)
            async with AsyncClient(transport=transport, base_url="http://nas.lan", headers=PAGE) as failing:
                failing.cookies.update(tab.cookies)
                response = await failing.post(f"{API}/auth/logout")
        assert response.status_code == 500 and "set-cookie" not in response.headers
        assert await is_signed_in(tab)


@pytest.mark.asyncio
async def test_password_reset_revokes_every_earlier_session(db, clock):
    async with browser() as tab, browser({}) as script, browser() as resetting:
        await sign_in(tab)
        script.headers["Authorization"] = f"Bearer {(await sign_in(script)).json()['access_token']}"
        await arm_reset(db, clock)
        payload = {"code": RESET_CODE, "password": NEW_PASSWORD}
        assert (await resetting.post(f"{API}/auth/reset/complete", json=payload)).status_code == 200
        clock.advance(minutes=5)
        assert await renew(tab) == 401
        assert not await is_signed_in(tab) and not await is_signed_in(script)
        assert await is_signed_in(resetting)
        # The code works once.
        assert (await resetting.post(f"{API}/auth/reset/complete", json=payload)).status_code == 400


@pytest.mark.asyncio
async def test_login_that_overlaps_a_password_reset_does_not_survive_it(db, clock, monkeypatch):
    """The old password was verified before the reset, the session created after it."""
    await arm_reset(db, clock)
    original = auth._update_credential
    async with browser() as attacker, browser() as resetting:

        async def reset_first(session, credential, *conditions, **values):
            monkeypatch.setattr(auth, "_update_credential", original)
            # End the read transaction as PostgreSQL's READ COMMITTED would per statement.
            await session.commit()
            payload = {"code": RESET_CODE, "password": NEW_PASSWORD}
            assert (await resetting.post(f"{API}/auth/reset/complete", json=payload)).status_code == 200
            return await original(session, credential, *conditions, **values)

        monkeypatch.setattr(auth, "_update_credential", reset_first)
        response = await attacker.post(f"{API}/auth/login", json={"password": PASSWORD})
        assert response.status_code == 401
        assert await count_sessions(db) == 1
        assert await is_signed_in(resetting)


@pytest.mark.asyncio
async def test_concurrent_logins_renewals_and_logouts_do_not_affect_each_other(db, clock):
    tabs = [browser() for _ in range(8)]
    copies = [browser() for _ in range(4)]
    try:
        await asyncio.gather(*(sign_in(tab) for tab in tabs))
        assert await count_sessions(db) == 8
        clock.advance(minutes=5)
        leaving, staying = tabs[:4], tabs[4:]
        for copy, tab in zip(copies, leaving, strict=True):
            copy.cookies.update(tab.cookies)
        await asyncio.gather(
            *(tab.post(f"{API}/auth/logout") for tab in leaving),
            *(renew(tab) for tab in [*copies, *staying]),
        )
        assert [await is_signed_in(tab) for tab in staying] == [True] * 4
        assert [await is_signed_in(copy) for copy in copies] == [False] * 4
        assert await count_sessions(db) == 4
    finally:
        await asyncio.gather(*(tab.aclose() for tab in [*tabs, *copies]))


@pytest.mark.asyncio
async def test_concurrent_resets_use_the_code_once(db, clock):
    await arm_reset(db, clock)
    async with browser() as first, browser() as second:
        payload = {"code": RESET_CODE, "password": NEW_PASSWORD}
        responses = await asyncio.gather(
            *(tab.post(f"{API}/auth/reset/complete", json=payload) for tab in (first, second))
        )
    assert sorted(response.status_code for response in responses) == [200, 400]
    assert await count_sessions(db) == 1


# --- browser protection ---


@pytest.mark.asyncio
@pytest.mark.parametrize(("page", "secure"), [(PAGE, False), (HTTPS_PAGE, True)])
async def test_cookie_attributes_follow_the_scheme_of_the_page(db, page, secure):
    # A proxy may drop Origin, and what it says about the scheme is not trusted.
    client = {"X-Usage-Dashboard-Client": page["X-Usage-Dashboard-Client"]}
    async with browser({**client, "X-Forwarded-Proto": "http" if secure else "https"}) as tab:
        response = await sign_in(tab)
    assert "access_token" not in response.json()
    name, _, attributes = response.headers["set-cookie"].partition("=")
    token, *attributes = [part.strip().lower() for part in attributes.split(";")]
    assert token not in response.text.lower()
    assert name.startswith("__Host-") is secure
    assert ("secure" in attributes) is secure
    assert {"httponly", "samesite=strict", "path=/", f"max-age={90 * 24 * 3600}"} <= set(attributes)
    assert not any(attribute.startswith("domain") for attribute in attributes)
    assert response.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_https_session_works_end_to_end(db, clock):
    async with browser(HTTPS_PAGE, "https://usage.example.com") as tab:
        await sign_in(tab)
        clock.advance(days=20)
        # Setting the cookie again could replace the cookie of a newer session.
        renewed = await tab.post(f"{API}/auth/session/renew")
        assert renewed.status_code == 204 and "set-cookie" not in renewed.headers
        clock.advance(days=20)
        assert await is_signed_in(tab)
        assert (await tab.post(f"{API}/auth/logout")).status_code == 204
        assert not tab.cookies


def _apply(jar, response):
    """What a browser does with a response, whenever it arrives."""
    jar.update({name: value for name, value in response.cookies.items()})
    for header in response.headers.get_list("set-cookie"):
        if "max-age=0" in header.lower():
            jar.pop(header.partition("=")[0], None)


@pytest.mark.asyncio
@pytest.mark.parametrize("late", ["logout", "migration", "login"])
async def test_a_late_response_does_not_disturb_a_newer_session(db, clock, late):
    """Browsers apply cookies when a response arrives, so its place in time is not known."""
    jar = {}

    async def send(path, *, bearer=None, **kwargs):
        async with browser() as tab:
            tab.cookies.update(jar)
            headers = {"Authorization": f"Bearer {bearer}"} if bearer else {}
            response = await tab.post(f"{API}{path}", headers=headers, **kwargs)
            assert response.is_success, response.text
            return response

    async def login():
        return await send("/auth/login", json={"password": PASSWORD})

    if late == "logout":
        _apply(jar, await login())
        delayed = await send("/auth/logout")
    elif late == "migration":
        async with browser({}) as script:
            legacy = (await sign_in(script)).json()["access_token"]
        delayed = await send("/auth/session/migrate", bearer=legacy)
        await send("/auth/logout", bearer=legacy)
    else:
        delayed = await login()
        async with db.begin() as session:
            await auth.delete_all_sessions(session)

    _apply(jar, await login())
    _apply(jar, delayed)
    async with browser() as tab:
        tab.cookies.update(jar)
        assert await is_signed_in(tab)
    # Logging out ends all of it, and no response that is still on its way undoes that.
    _apply(jar, await send("/auth/logout"))
    _apply(jar, delayed)
    async with browser() as tab:
        tab.cookies.update(jar)
        assert not await is_signed_in(tab)
    assert await count_sessions(db) == 0


@pytest.mark.asyncio
async def test_login_removes_cookies_of_ended_sessions_only(db, clock):
    async with browser() as tab:
        first = await sign_in(tab)
        await sign_in(tab)
        assert len(tab.cookies) == 2
        # Both are live; one logout ends both.
        assert (await tab.post(f"{API}/auth/logout")).status_code == 204
        assert await count_sessions(db) == 0 and not tab.cookies
        name, value = next(iter(first.cookies.items()))
        tab.cookies.set(name, value, domain="nas.lan")
        await sign_in(tab)
        assert len(tab.cookies) == 1 and name not in tab.cookies
        assert await is_signed_in(tab)


@pytest.mark.asyncio
async def test_http_and_https_keep_separate_logins(db, clock):
    """One host reached both ways. Over HTTPS the browser sends the cookies of both."""
    async with browser(PAGE) as http, browser(HTTPS_PAGE, "https://nas.lan") as https:
        plain = await sign_in(http)
        https.cookies.update(plain.cookies)
        # Not accepted over HTTPS, whether or not there is a Secure cookie, live or expired.
        assert not await is_signed_in(https)
        await sign_in(https)
        assert await is_signed_in(https)
        clock.advance(days=20)
        assert await renew(http) == 204
        clock.advance(days=20)
        assert await is_signed_in(http) and not await is_signed_in(https)
        await sign_in(https)
        assert await is_signed_in(https) and await is_signed_in(http)
        # A logout ends every login that the browser presents.
        assert (await https.post(f"{API}/auth/logout")).status_code == 204
        assert not https.cookies and await count_sessions(db) == 0


@pytest.mark.asyncio
async def test_error_answers_do_not_repeat_secrets(db, clock):
    secret = "tiny-pass!"
    bodies = [
        ("/auth/login", {"json": {"password": secret}}),
        ("/auth/reset/complete", {"json": {"password": secret * 2}}),
        ("/auth/setup", {"json": {"password": secret, "code": secret * 20}}),
        ("/auth/login", {"content": f'{{"password": "{secret}'}),
        ("/auth/login", {"json": {"password": secret * 2}}),
        ("/auth/session/migrate", {"headers": {"Authorization": f"Bearer {secret}"}}),
        ("/auth/session/renew", {"headers": {"Authorization": f"Bearer {secret}"}}),
    ]
    async with browser() as tab:
        for path, request in bodies:
            response = await tab.post(f"{API}{path}", **request)
            assert response.status_code in {400, 401, 409, 422}, response.text
            assert secret not in response.text and secret not in str(response.headers)


@pytest.mark.asyncio
async def test_cookie_requests_of_other_sites_change_nothing(db):
    async with browser() as tab, browser({"Origin": "http://nas.lan:8080"}) as foreign:
        await sign_in(tab)
        # Another port of the same host is "same site", so the browser sends the cookie.
        foreign.cookies.update(tab.cookies)
        token = {"name": "forged", "scopes": ["usage:read"]}
        assert (await foreign.post(f"{API}/api-tokens", json=token)).status_code == 401
        assert (await foreign.post(f"{API}/auth/session/renew")).status_code == 401
        assert (await foreign.get(f"{API}/configs")).status_code == 401
        assert (await foreign.post(f"{API}/auth/logout")).status_code == 403
        assert (await foreign.post(f"{API}/auth/login", json={"password": PASSWORD})).status_code == 403
        assert (await foreign.post(f"{API}/auth/reset/request")).status_code == 403
        async with db() as session:
            assert await session.scalar(select(func.count()).select_from(ApiToken)) == 0
            assert (await auth.get_admin_credential(session)).reset_code_hash is None
        # Nor can it pass the preflight that the client header needs.
        preflight = await foreign.options(
            f"{API}/api-tokens",
            headers={
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "x-usage-dashboard-client",
            },
        )
        assert preflight.status_code == 400 and "access-control-allow-origin" not in preflight.headers
        assert (await tab.post(f"{API}/api-tokens", json=token)).status_code == 201


@pytest.mark.asyncio
async def test_bearer_token_wins_over_the_cookie(db):
    async with browser() as tab:
        await sign_in(tab)
        payload = {"name": "extension", "scopes": ["usage:read"]}
        scoped = (await tab.post(f"{API}/api-tokens", json=payload)).json()["token"]

        # An extension's request can carry the dashboard's cookie along with its own token.
        bearer = {"Authorization": f"Bearer {scoped}"}
        assert (await tab.get(f"{API}/usage", headers=bearer)).status_code == 200
        assert (await tab.get(f"{API}/configs", headers=bearer)).status_code == 403
        assert (await tab.get(f"{API}/api-tokens", headers=bearer)).status_code == 403
        assert (await tab.post(f"{API}/auth/session/renew", headers=bearer)).status_code == 403
        status = await tab.get(f"{API}/auth/status", headers=bearer)
        assert status.json()["authenticated"] is False
        for path in ("/usage", "/api-tokens"):
            assert (await tab.get(f"{API}{path}", headers={"Authorization": "Bearer udt_unknown"})).status_code == 401

        # Logging out with a scoped token revokes nothing.
        assert (await tab.post(f"{API}/auth/logout", headers=bearer)).status_code == 204
        assert await is_signed_in(tab)
        # Credentials of a proxy with basic authentication are not ours.
        assert (await tab.get(f"{API}/configs", headers={"Authorization": "Basic dTpw"})).status_code == 200
        # A scoped token does not become an admin session inside the cookie either.
        name = next(iter(tab.cookies))
    async with browser() as forged:
        forged.cookies.set(name, scoped)
        assert (await forged.get(f"{API}/usage")).status_code == 401


# --- upgrade and restart ---


@pytest.mark.asyncio
async def test_browser_session_of_an_older_release_moves_into_the_cookie(db, clock):
    ends = clock.now + timedelta(hours=10)
    async with db.begin() as session:
        fields = dict(created_at=clock.now, last_active_at=clock.now, expires_at=ends, absolute_expires_at=ends)
        session.add(AdminSession(token_hash=auth._hash_secret("legacy-token"), **fields))
    legacy = {"Authorization": "Bearer legacy-token"}
    async with browser() as tab, browser({}) as script:
        assert (await script.post(f"{API}/auth/session/migrate", headers=legacy)).status_code == 403
        # Repeating it is safe: the first response may have been lost.
        for _ in range(2):
            assert (await tab.post(f"{API}/auth/session/migrate", headers=legacy)).status_code == 204
        assert await is_signed_in(tab)
        clock.advance(hours=9)
        assert await renew(tab) == 204
        clock.advance(hours=1)
        assert not await is_signed_in(tab)
        gone = await tab.post(f"{API}/auth/session/migrate", headers=legacy)
        assert gone.status_code == 401 and gone.json()["detail"]["code"] == "session_invalid"


def _alembic(database: Path, *args: str) -> None:
    env = {**os.environ, "DATABASE_URL": f"sqlite+aiosqlite:///{database}"}
    subprocess.run(
        [sys.executable, "-m", "alembic", *args],
        cwd=Path(__file__).resolve().parents[1],
        env=env,
        check=True,
        capture_output=True,
        timeout=60,
    )


@pytest.mark.asyncio
async def test_migration_keeps_valid_sessions_and_survives_a_restart(tmp_path):
    path = tmp_path / "upgrade.db"
    _alembic(path, "upgrade", "0022_t3_reset_credits")
    now = datetime.now(UTC)
    soon = (now + timedelta(hours=5)).isoformat()
    legacy = [
        {"token_hash": auth._hash_secret("valid"), "expires_at": soon},
        {"token_hash": auth._hash_secret("valid"), "expires_at": soon},
        {"token_hash": auth._hash_secret("expired"), "expires_at": (now - timedelta(hours=1)).isoformat()},
        {"token_hash": auth._hash_secret("bad-date"), "expires_at": "tomorrow"},
        {"token_hash": auth._hash_secret("no-date")},
        {"token_hash": "short", "expires_at": soon},
        {"expires_at": soon},
        "garbage",
        None,
    ]
    with sqlite3.connect(path) as raw:
        raw.execute(
            "INSERT INTO admin_credentials (password_hash, session_tokens) VALUES ('test-only', ?)",
            (json.dumps(legacy),),
        )
    _alembic(path, "upgrade", "head")

    async def usable(token):
        # A new engine each time, as after a restart of the backend.
        engine = create_async_engine(f"sqlite+aiosqlite:///{path}")
        try:
            async with async_sessionmaker(engine)() as session:
                return await auth.has_admin_session([token], session)
        finally:
            await engine.dispose()

    assert [await usable(token) for token in ("valid", "expired", "bad-date", "no-date")] == [True] + [False] * 3
    with sqlite3.connect(path) as raw:
        assert raw.execute("SELECT session_tokens FROM admin_credentials").fetchall() == [("[]",)]
        rows = raw.execute("SELECT expires_at, absolute_expires_at FROM admin_sessions").fetchall()
        # The original end is final.
        assert len(rows) == 1 and rows[0][0] == rows[0][1]

    _alembic(path, "downgrade", "0022_t3_reset_credits")
    with sqlite3.connect(path) as raw:
        assert raw.execute("SELECT password_hash, session_tokens FROM admin_credentials").fetchall() == [
            ("test-only", "[]")
        ]
    _alembic(path, "upgrade", "head")
    assert not await usable("valid")
