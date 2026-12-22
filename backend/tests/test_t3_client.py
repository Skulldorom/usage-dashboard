"""T3 Code client: what it sends, what it refuses and what it keeps."""

import asyncio
import json
import logging
import ssl
from datetime import UTC, datetime
from pathlib import Path

import pytest

from app.t3code import client
from app.t3code.client import (
    T3Error,
    T3Target,
    address_allowed,
    check_server,
    check_session,
    normalize_base_url,
    open_session,
    parse_accounts,
    validate_token,
)
from fake_t3 import SENTINELS, TOKEN, FakeT3, codex, provider, test_certificate as certificate_for, window


def account_hash(kind, value):
    return f"<{len(kind)}-{abs(hash((kind, value)))}>"


def target(server, **changes):
    return T3Target(**{"base_url": server.url, "token": TOKEN, "trusted_private": True} | changes)


async def first(server, **changes):
    async with open_session(target(server, **changes), account_hash) as t3:
        updates = t3.updates()
        try:
            return t3.server, await anext(updates)
        finally:
            await updates.aclose()


async def failure(server, **changes):
    with pytest.raises(T3Error) as caught:
        await first(server, **changes)
    return caught.value.code


@pytest.mark.asyncio
async def test_reading_sends_only_two_gets_and_one_subscription(caplog):
    caplog.set_level(logging.DEBUG)
    async with FakeT3() as server:
        info, accounts = await first(server)
        assert [path for path, _ in server.http] == ["/.well-known/t3/environment", "/api/auth/session", "/ws"]
        # The public endpoint is asked first and without the token.
        assert server.http[0][1] is None
        assert server.rpcs == [("subscribeServerConfig", {"omitKeybindings": True, "workspaceSnapshotsOnDemand": True})]
        assert server.upstream_requests == 0
    assert info.version == "0.1.17" and info.token_expires_at > datetime.now(UTC)
    assert [item.used for item in accounts[0].windows] == [40, 20]
    # Even with every library at DEBUG, neither the token nor T3's data is logged.
    logged = "\n".join(item.getMessage() for item in caplog.records if item.name != "websockets.server")
    assert "httpcore" in {item.name.split(".")[0] for item in caplog.records}
    assert not [secret for secret in SENTINELS if secret in logged or secret in repr(accounts)]


@pytest.mark.parametrize(
    "method", ["server.refreshProviders", "server.reportClientActivity", "server.getConfig", "orchestration.dispatch"]
)
def test_other_rpcs_cannot_be_built(method):
    with pytest.raises(ValueError):
        client._request_frame("1", method, {})


@pytest.mark.asyncio
async def test_updates_are_pushed_and_acknowledged():
    async with FakeT3() as server:
        async with open_session(target(server), account_hash) as t3:
            updates = t3.updates()
            await anext(updates)
            await server.push([codex(session=55)])
            assert (await anext(updates))[0].windows[0].used == 55
            await updates.aclose()
        assert server.acks == 1  # the second is confirmed only once it was consumed
        assert len(server.rpcs) == 1


@pytest.mark.asyncio
async def test_unrelated_events_and_heartbeats_are_skipped():
    frames = [
        '{"_tag":"Pong"}',
        json.dumps({"_tag": "Chunk", "requestId": "1", "values": [{"type": "settingsUpdated", "payload": {}}]}),
        json.dumps(
            {"_tag": "Chunk", "requestId": "1", "values": [{"type": "snapshot", "config": {"providers": [codex()]}}]}
        ),
    ]
    async with FakeT3() as server:
        server.frames = frames
        assert len((await first(server))[1]) == 1


@pytest.mark.parametrize(
    ("frame", "code"),
    [
        ("not json", "malformed_response"),
        ("[" * 100_000, "malformed_response"),
        ("[1]", "malformed_response"),
        (b"\x00\x01", "malformed_response"),
        ('{"_tag":"Chunk","requestId":"2","values":[]}', "malformed_response"),
        ('{"_tag":"Chunk","requestId":"1","values":[{"type":"snapshot"}]}', "malformed_response"),
        ('{"_tag":"Chunk","requestId":"1","values":["x"]}', "malformed_response"),
        ('{"_tag":"Request","id":"9","tag":"x"}', "malformed_response"),
        ('{"_tag":"Exit","requestId":"1","exit":{"cause":"SENTINEL"}}', "subscription_failed"),
        ('{"_tag":"Defect","defect":"SENTINEL"}', "subscription_failed"),
    ],
)
@pytest.mark.asyncio
async def test_bad_frames_end_the_session(frame, code):
    async with FakeT3() as server:
        server.frames = [frame]
        assert await failure(server) == code


@pytest.mark.asyncio
async def test_oversized_frame_is_refused(monkeypatch):
    monkeypatch.setattr(client, "MAX_FRAME_BYTES", 2000)
    async with FakeT3() as server:
        server.frames = ["x" * 5000]
        assert await failure(server) == "response_too_large"


@pytest.mark.asyncio
async def test_oversized_http_answer_is_refused():
    async with FakeT3() as server:
        server.descriptor = {"environmentId": "x" * client.MAX_HTTP_BYTES}
        assert await failure(server) == "response_too_large"


@pytest.mark.asyncio
async def test_silent_server_times_out(monkeypatch):
    monkeypatch.setattr(client, "STEP_TIMEOUT_SECONDS", 0.3)
    async with FakeT3() as server:
        server.silent = True
        assert await failure(server) == "timeout"


@pytest.mark.asyncio
async def test_lost_connection_is_reported():
    async with FakeT3() as server:
        async with open_session(target(server), account_hash) as t3:
            updates = t3.updates()
            await anext(updates)
            await server.drop()
            with pytest.raises(T3Error) as caught:
                await anext(updates)
        assert caught.value.code == "connection_lost"


# --- Server and token checks -----------------------------------------------------


@pytest.mark.parametrize(
    ("changes", "code"),
    [
        *(
            ({"version": version}, "unaudited_version")
            for version in ("0.1.15", "0.1.16-nightly.1", "0.1.17+local", " 0.1.17", "0.1.18", "1.0.0", "banana")
        ),
        ({"version": 17}, "malformed_response"),
        ({"protocol": 3}, "unsupported_protocol"),
        ({"descriptor": ["x"]}, "malformed_response"),
        ({"descriptor": b"<html>"}, "malformed_response"),
    ],
)
@pytest.mark.asyncio
async def test_unsupported_server_never_sees_the_token(changes, code):
    async with FakeT3() as server:
        for name, value in changes.items():
            setattr(server, name, value)
        assert await failure(server) == code
        assert server.http == [("/.well-known/t3/environment", None)]


@pytest.mark.parametrize("version", ["0.1.16", "0.1.17"])
@pytest.mark.asyncio
async def test_audited_versions(version):
    async with FakeT3() as server:
        server.version = version
        assert (await first(server))[0].version == version


@pytest.mark.asyncio
async def test_replaced_server_never_sees_the_token():
    async with FakeT3() as server:
        assert await failure(server, environment_id="env-other") == "server_identity_changed"
        assert server.http == [("/.well-known/t3/environment", None)]


@pytest.mark.asyncio
async def test_rejected_token():
    async with FakeT3() as server:
        assert await failure(server, token="some-other-token-0123456789") == "auth_failed"
        assert not server.rpcs


@pytest.mark.asyncio
async def test_auth_errors_explain_environment_and_distinguish_socket_rejection():
    async with FakeT3() as server:
        server.foreign_environment = True
        foreign_token = "some-other-environment-token"
        with pytest.raises(T3Error) as caught:
            await first(server, token=foreign_token)
        assert caught.value.code == "auth_failed"
        assert "--base-dir" in str(caught.value)
        assert foreign_token not in str(caught.value)
        assert [path for path, _ in server.http] == ["/.well-known/t3/environment", "/api/auth/session"]

        server.socket_status = 403
        with pytest.raises(T3Error) as caught:
            await first(server)
        assert caught.value.code == "socket_auth_failed"
        assert "HTTP session check passed" in str(caught.value)
        assert TOKEN not in str(caught.value)
        assert "SENTINEL-PROVIDER-MESSAGE" not in str(caught.value)
        assert not server.rpcs
        assert server.upstream_requests == 0


@pytest.mark.parametrize(
    ("permissions", "code"),
    [
        ([], "missing_permission"),
        (["diagnostics:read"], "missing_permission"),
        (["orchestration:read", "orchestration:operate"], "excess_permissions"),
        ("orchestration:read", "malformed_response"),
    ],
)
@pytest.mark.asyncio
async def test_token_must_have_exactly_read_access(permissions, code):
    async with FakeT3() as server:
        server.permissions = permissions
        assert await failure(server) == code
        assert not server.rpcs


def test_broad_scope_is_seen_even_when_permissions_look_narrow():
    with pytest.raises(T3Error) as caught:
        check_session(
            {"authenticated": True, "permissions": ["orchestration:read"], "scopes": ["orchestration:operate"]}
        )
    assert caught.value.code == "excess_permissions"


def test_descriptor_without_protocol_is_unsupported():
    with pytest.raises(T3Error) as caught:
        check_server({"environmentId": "a", "serverVersion": "0.1.17"}, T3Target("https://t3.example", TOKEN))
    assert caught.value.code == "unsupported_protocol"


# --- Transport ------------------------------------------------------------------------


@pytest.mark.parametrize("path", ["/.well-known/t3/environment", "/api/auth/session", "/ws"])
@pytest.mark.asyncio
async def test_redirects_are_never_followed(path):
    async with FakeT3() as server:
        server.redirect = path
        assert await failure(server) == "redirect_refused"
        assert "/stolen" not in [item for item, _ in server.http]


@pytest.mark.asyncio
async def test_proxy_environment_is_ignored(monkeypatch):
    for name in ("HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.setenv(name, "http://127.0.0.1:1")
    async with FakeT3() as server:
        assert (await first(server))[1]


@pytest.mark.parametrize(
    ("address", "public", "trusted"),
    [
        ("93.184.216.34", True, True),
        ("2606:4700::1111", True, True),
        ("10.0.0.5", False, True),
        ("192.168.1.5", False, True),
        ("172.16.0.5", False, True),
        ("100.64.0.9", False, True),
        ("127.0.0.1", False, True),
        ("::1", False, True),
        ("fd12::1", False, True),
        ("::ffff:10.0.0.5", False, True),
        # Never allowed, trusted or not.
        ("169.254.169.254", False, False),
        ("::ffff:169.254.169.254", False, False),
        ("fe80::1", False, False),
        ("fe80::1%eth0", False, False),
        ("fd00:ec2::254", False, False),
        ("100.100.100.200", False, False),
        ("168.63.129.16", False, False),
        ("0.0.0.0", False, False),
        ("::", False, False),
        ("224.0.0.1", False, False),
        ("240.0.0.1", False, False),
        ("255.255.255.255", False, False),
        ("192.0.2.1", False, False),
        ("64:ff9b::a00:5", False, False),
        ("2002:a00:5::", False, False),
    ],
)
def test_address_policy(address, public, trusted):
    assert address_allowed(address, False) is public
    assert address_allowed(address, True) is trusted


def _resolver(monkeypatch, *answers):
    calls = []

    async def getaddrinfo(self, host, port, **_):
        calls.append(host)
        answer = answers[min(len(calls), len(answers)) - 1]
        return [(2, 1, 6, "", (item, port)) for item in answer]

    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", getaddrinfo)
    return calls


@pytest.mark.asyncio
async def test_one_blocked_address_condemns_the_name(monkeypatch):
    _resolver(monkeypatch, ["93.184.216.34", "169.254.169.254"])
    with pytest.raises(T3Error) as caught:
        await client._resolve(T3Target("https://t3.example.com", TOKEN, trusted_private=True))
    assert caught.value.code == "address_blocked"


@pytest.mark.asyncio
async def test_private_address_and_plain_http_need_trust(monkeypatch):
    _resolver(monkeypatch, ["10.0.0.5"])
    for url, code in (("https://t3.example.com", "address_blocked"), ("http://t3.example.com", "insecure_transport")):
        with pytest.raises(T3Error) as caught:
            await client._resolve(T3Target(url, TOKEN))
        assert caught.value.code == code


@pytest.mark.asyncio
async def test_trust_does_not_allow_plain_http_to_the_internet(monkeypatch):
    _resolver(monkeypatch, ["93.184.216.34"])
    with pytest.raises(T3Error) as caught:
        await client._resolve(T3Target("http://t3.example.com", TOKEN, trusted_private=True))
    assert caught.value.code == "insecure_transport"


@pytest.mark.asyncio
async def test_name_is_resolved_once_so_dns_cannot_rebind(monkeypatch):
    async with FakeT3() as server:
        # Any later lookup would hand out the metadata service.
        calls = _resolver(monkeypatch, ["127.0.0.1"], ["169.254.169.254"])
        _, accounts = await first(server, base_url=f"http://t3.example.com:{server.port}")
        assert accounts
        # Connecting to a literal address may still pass through the resolver.
        assert calls.count("t3.example.com") == 1


@pytest.mark.asyncio
async def test_tls_name_is_checked_against_the_configured_host(monkeypatch, tmp_path):
    certificate, key = certificate_for("t3.example.com")
    (tmp_path / "cert.pem").write_bytes(certificate)
    (tmp_path / "key.pem").write_bytes(key)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(tmp_path / "cert.pem", tmp_path / "key.pem")

    async with FakeT3() as inner:
        # The recorder again, this time behind TLS.
        from websockets.asyncio.server import serve

        async with serve(inner._handle, "127.0.0.1", 0, process_request=inner._http, ssl=context) as secure:
            port = secure.sockets[0].getsockname()[1]
            _resolver(monkeypatch, ["127.0.0.1"])
            good = {"base_url": f"https://t3.example.com:{port}"}
            assert await failure(inner, **good) == "tls_failed"
            assert inner.http == []

            real = client._ssl_context

            def trusting():
                result = real()
                result.load_verify_locations(cadata=certificate.decode())
                return result

            monkeypatch.setattr(client, "_ssl_context", trusting)
            assert (await first(inner, **good))[1]
            inner.http.clear()
            assert await failure(inner, base_url=f"https://other.example.com:{port}") == "tls_failed"
            assert inner.http == []


@pytest.mark.parametrize(
    "url",
    [
        "ftp://t3.example.com",
        "https://",
        "https://user:pass@t3.example.com",
        "https://t3.example.com/path",
        "https://t3.example.com?token=x",
        "https://t3.example.com#x",
        "https://t3.example.com:99999",
        "https://t3.example.com\r\nHost: x",
        "https://t3.example.com\\@evil.example",
        "https://t3.exämple.com",
        "https://" + "a" * 260,
    ],
)
def test_unusable_urls(url):
    with pytest.raises(T3Error) as caught:
        normalize_base_url(url)
    assert caught.value.code == "invalid_url"


def test_url_is_reduced_to_an_origin():
    assert normalize_base_url(" HTTPS://T3.Example.com:443/ ") == "https://t3.example.com"
    assert normalize_base_url("http://[::1]:3773") == "http://[::1]:3773"


@pytest.mark.parametrize("token", ["", "short", "has space in the middle", "line\r\nX-Evil: 1-aaaaaaaa", "ü" * 20])
def test_unusable_tokens(token):
    with pytest.raises(T3Error):
        validate_token(token)


def test_token_is_not_in_the_target_repr():
    assert TOKEN not in repr(T3Target("https://t3.example.com", TOKEN))


# --- Parsing ---------------------------------------------------------------------------


@pytest.mark.parametrize("used", [None, "5", True, -1, 100.5, float("nan"), float("inf"), []])
def test_unusable_percentages_are_dropped_without_their_siblings(used):
    bad = {**window("primary", "session", 1), "usedPercent": used}
    (account,) = parse_accounts([provider(windows=[bad, window("secondary", "weekly", 7)])], account_hash)
    assert [(item.id, item.used) for item in account.windows] == [("secondary", 7)]


@pytest.mark.parametrize("reset", ["soon", 5, "2026-13-01T00:00:00Z", "2026-12-21T10:00:00"])
def test_damaged_reset_time_is_not_read_as_no_reset(reset):
    (account,) = parse_accounts(
        [provider(windows=[{**window("primary", "session", 1), "resetsAt": reset}])], account_hash
    )
    assert account.windows == () and account.unavailable == "invalid_data"


@pytest.mark.parametrize(
    ("limits", "reason"),
    [
        (None, "no_data"),
        ({"windows": []}, "no_data"),
        ({"windows": [], "unavailable": {"reason": "probeFailed", "message": "SENTINEL"}}, "no_data"),
        ({"windows": [], "unavailable": {"reason": "unsupported"}}, "unsupported"),
        ({"windows": [], "needsUsageAccess": True}, "needs_usage_access"),
        ({"windows": "x"}, "no_data"),
    ],
)
def test_missing_quota_has_a_reason_and_no_value(limits, reason):
    (account,) = parse_accounts([provider(usageLimits=limits)], account_hash)
    assert account.unavailable == reason and account.windows == ()


def test_damaged_entries_do_not_hide_others():
    entries = [None, {"instanceId": "x y", "driver": "codex"}, provider(enabled=False), codex(instance_id="good")]
    assert [item.instance_id for item in parse_accounts(entries, account_hash)] == ["good"]


@pytest.mark.parametrize("providers", [None, {}, [codex()] * 65, [codex(), codex()]])
def test_ambiguous_provider_lists_are_refused(providers):
    with pytest.raises(T3Error):
        parse_accounts(providers, account_hash)


def test_account_identity():
    def key(**kwargs):
        return parse_accounts([codex(**kwargs)], account_hash)[0].account_key

    assert key() == key(email="synthetic.person@EXAMPLE.com ")
    assert len({key(), key(workspace="ws-2"), key(workspace=None), key(email="b@example.com")}) == 4
    assert key(email=None) is None
    # Like T3, by email when there is one: a credential can be replaced.
    limits = {"checkedAt": "2026-12-01T00:00:00Z", "windows": []}

    def credential_key(fingerprint, **kwargs):
        item = provider(usageLimits=limits | {"credentialFingerprint": fingerprint}, **kwargs)
        return parse_accounts([item], account_hash)[0].account_key

    assert credential_key("f1") == credential_key("f2") == key()
    assert len({credential_key("f1", email=None), credential_key("f2", email=None), None}) == 3
    assert parse_accounts([codex()], account_hash)[0].hint == "S•••@e•••"


@pytest.mark.parametrize(
    "broken",
    [
        {"usageLimits": {"checkedAt": "9999-12-31T23:59:59-01:00", "windows": []}},
        {"usageLimits": {"windows": [{"id": "primary", "kind": "session", "usedPercent": 10**400}]}},
        {"auth": {"email": "\ud800@example.com", "workspaceId": "\udfff"}},
    ],
)
def test_extreme_values_do_not_hide_other_accounts(broken):
    bad, good = parse_accounts([provider("bad") | broken, codex()], account_hash)
    assert bad.windows == () and bad.observed_at is None and good.windows
    assert bad.hint is None or bad.hint.encode()


def test_already_expired_token_is_rejected():
    with pytest.raises(T3Error) as caught:
        check_session(
            {"authenticated": True, "permissions": ["orchestration:read"], "expiresAt": "2000-01-01T00:00:00Z"}
        )
    assert caught.value.code == "auth_failed"


@pytest.mark.parametrize(
    ("minutes", "seconds"),
    [
        (300, 18_000.0),
        (10_080, 604_800.0),
        (None, None),
        (0, None),
        (-5, None),
        (2.5, None),
        ("300", None),
        (True, None),
        (366 * 24 * 60 + 1, None),
    ],
)
def test_window_length_is_optional_and_never_guessed(minutes, seconds):
    data = {**window("primary", "session", 10), "windowDurationMins": minutes}
    if minutes is None:
        del data["windowDurationMins"]
    (account,) = parse_accounts([provider(windows=[data])], account_hash)
    # An unusable length only means "unknown"; the window itself stays usable.
    assert [(item.id, item.used, item.duration) for item in account.windows] == [("primary", 10, seconds)]


# --- Reset credits ---------------------------------------------------------------

CREDITS = json.loads((Path(__file__).parent / "fixtures" / "t3_reset_credits.json").read_text())


def _with_credits(item, credits):
    item["usageLimits"]["resetCredits"] = credits
    return item


@pytest.mark.parametrize(
    ("driver", "fixture", "expected"),
    [
        ("claudeAgent", "claudeAgent", (3, "2099-01-08T00:00:00+00:00")),
        ("claudeAgent", "claudeAgentEligibleWithoutGrant", (0, None)),
        ("codex", "codex", (2, "2099-02-01T00:00:00+00:00")),
        ("codex", "codexNoneLeft", (0, None)),
    ],
)
def test_reset_credits_are_read_from_usage_limits(driver, fixture, expected):
    item = _with_credits(provider("one", driver, windows=[window("five_hour", "session", 10)]), CREDITS[fixture])
    (account,) = parse_accounts([item], account_hash)
    count, expires = expected
    assert account.reset_credits.available == count
    assert account.reset_credits.expires_at == (datetime.fromisoformat(expires).timestamp() if expires else None)
    # Redemption details are never kept.
    assert "grant_sanitized" not in repr(account)


@pytest.mark.parametrize(
    "credits",
    [
        None,
        "3",
        [],
        {},
        {"availableCount": None},
        {"availableCount": -1},
        {"availableCount": 1.5},
        {"availableCount": 2.0},
        {"availableCount": True},
        {"availableCount": "2"},
        {"availableCount": 1001},
        {"availableCount": 2, "nextExpiresAt": "soon"},
        {"availableCount": 2, "nextExpiresAt": "2099-01-08T00:00:00"},
    ],
)
def test_unusable_reset_credits_are_no_credits_and_harm_no_window(credits):
    item = codex()
    if credits is not None:
        _with_credits(item, credits)
    (account,) = parse_accounts([item], account_hash)
    assert account.reset_credits is None
    assert [window.id for window in account.windows] == ["primary", "secondary"]
    assert account.damaged == () and account.unavailable is None
