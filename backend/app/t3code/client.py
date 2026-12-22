"""Read-only T3 Code client.

T3 Code already polls its providers and holds the result in memory. This client
subscribes to that state and does nothing else. The complete list of what it
may send is:

* ``GET /.well-known/t3/environment`` - version and server identity, no token;
* ``GET /api/auth/session`` - what the token is allowed to do;
* ``GET /ws`` with the single RPC in ``ALLOWED_RPCS``.

``server.refreshProviders`` (asks T3 to query providers) and
``server.reportClientActivity`` (raises T3's own polling rate) are deliberately
unreachable: ``_request_frame`` refuses any other method.

Everything T3 returns besides the fields in ``T3Account`` is dropped while
parsing. It includes settings, paths and account email addresses, so nothing
here logs a frame, a header or an upstream error message.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import re
import socket
import ssl
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

import certifi
import httpx
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, InvalidStatus, WebSocketException

PROTOCOL_VERSION = 2
# The only versions that are contacted, with the commit whose source was traced
# end to end. The protocol number says nothing about what a method does on the
# server, so there is no setting to get around this list. How to extend it:
# docs/integrations/t3-code.md#supporting-a-new-version.
AUDITED_VERSIONS = {
    "0.1.16": "64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff",
    "0.1.17": "7d83e0cad934e53da313b1e4e410695d9706669d",
}
REQUIRED_PERMISSIONS = frozenset({"orchestration:read"})
ALLOWED_RPCS = frozenset({"subscribeServerConfig"})
# Leaves out data that is not needed. T3 still sends its redacted settings,
# which are discarded unread.
_SUBSCRIBE_PAYLOAD = {"omitKeybindings": True, "workspaceSnapshotsOnDemand": True}

STEP_TIMEOUT_SECONDS = 10.0
MAX_HTTP_BYTES = 64 * 1024
MAX_FRAME_BYTES = 8 * 1024 * 1024
MAX_ACCOUNTS = 64
MAX_WINDOWS = 32
MAX_ADDRESSES = 4

_USER_AGENT = "usage-dashboard"
_TOKEN_RE = re.compile(r"[\x21-\x7e]{16,4096}")
_SLUG_RE = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,63}")
_WINDOW_ID_RE = re.compile(r"[\x20-\x7e]{1,64}")
_WINDOW_KINDS = frozenset({"session", "weekly", "monthly", "other"})

# websockets logs handshake headers and frame contents at DEBUG. Both are secret
# here, so its records go to a logger that is never enabled.
_wire_logger = logging.getLogger("app.t3code.wire")
_wire_logger.disabled = True

ERROR_MESSAGES = {
    "invalid_url": "Use an address such as https://t3.example.com, without a path, query or credentials.",
    "invalid_token": "The token is not in a usable format.",
    "insecure_transport": "Plain http is only accepted for a trusted private network connection.",
    "address_blocked": "The server address is not allowed. A private address needs the trusted private network setting.",
    "unresolvable": "The server name could not be resolved.",
    "unreachable": "The T3 Code server could not be reached.",
    "timeout": "The T3 Code server did not answer in time.",
    "tls_failed": "The server's TLS certificate could not be verified.",
    "redirect_refused": "The server answered with a redirect, which is never followed.",
    "http_error": "The server answered with an unexpected HTTP status.",
    "malformed_response": "The server's answer was not in the expected T3 Code format.",
    "response_too_large": "The server's answer was larger than the allowed limit.",
    "unsupported_protocol": "This T3 Code version uses a protocol that is not supported.",
    "unaudited_version": "This T3 Code version has not been checked to be read passively, so it is not used. "
    f"Supported: {', '.join(AUDITED_VERSIONS)}. Newer versions need a dashboard update.",
    "server_identity_changed": "A different T3 Code environment answered. Use a newly issued token and confirm the environment change.",
    "auth_failed": "T3 Code rejected the token. Check that it was copied in full and is still active. "
    "Issue a replacement as the server user with the running server’s --base-dir or T3CODE_HOME. "
    "If a proxy is in use, check that it forwards the Authorization header.",
    "socket_auth_failed": "The HTTP session check passed, but T3 Code rejected the WebSocket upgrade. "
    "Check that the proxy forwards WebSocket upgrades and the Authorization header to the same T3 Code environment. "
    "List sessions there to check whether the token expired or was revoked.",
    "missing_permission": "The token lacks the orchestration:read permission.",
    "excess_permissions": "The token can do more than read. Create one with only orchestration:read.",
    "subscription_failed": "T3 Code refused or ended the read subscription.",
    "connection_lost": "The connection to T3 Code was lost.",
    "internal_error": "The import failed unexpectedly.",
}
# Failures that waiting does not fix.
PERMANENT_ERRORS = frozenset(
    {
        "invalid_url",
        "invalid_token",
        "insecure_transport",
        "address_blocked",
        "tls_failed",
        "redirect_refused",
        "unsupported_protocol",
        "unaudited_version",
        "server_identity_changed",
        "auth_failed",
        "socket_auth_failed",
        "missing_permission",
        "excess_permissions",
    }
)


class T3Error(Exception):
    """Carries a code from ``ERROR_MESSAGES`` and never upstream text."""

    def __init__(self, code: str):
        super().__init__(ERROR_MESSAGES[code])
        self.code = code


@dataclass(frozen=True, slots=True)
class T3Window:
    id: str
    kind: str
    used: float
    resets_at: float | None
    # The window length T3 reports, in seconds. None when it is absent or unusable.
    duration: float | None = None


@dataclass(frozen=True, slots=True)
class T3ResetCredits:
    available: int
    # When the soonest of them expires, if T3 said. The count is unreliable after.
    expires_at: float | None = None


@dataclass(frozen=True, slots=True)
class T3Account:
    """The only data that leaves the parser."""

    instance_id: str
    driver: str
    name: str | None
    plan: str | None
    # Masked, for telling accounts apart on screen. Never stored.
    hint: str | None
    account_key: str | None
    observed_at: float | None
    unavailable: str | None
    windows: tuple[T3Window, ...] = ()
    # Ids of windows that were sent with an unusable percentage or reset time.
    damaged: tuple[str, ...] = ()
    # ``usageLimits.resetCredits``: banked manual resets the account can redeem.
    # None when T3 sent none, or sent them in a form that cannot be trusted.
    reset_credits: T3ResetCredits | None = None


@dataclass(frozen=True, slots=True)
class T3Target:
    base_url: str
    token: str = field(repr=False)
    trusted_private: bool = False
    environment_id: str | None = None
    environment_ref: str | None = None


@dataclass(frozen=True, slots=True)
class T3Server:
    environment_id: str
    version: str
    token_expires_at: datetime | None


@dataclass(frozen=True, slots=True)
class _Endpoint:
    scheme: str
    host: str
    port: int
    host_header: str
    addresses: tuple[str, ...]


# --- Address and transport policy -------------------------------------------

_CGNAT = ipaddress.ip_network("100.64.0.0/10")  # Tailscale and similar overlays
_PRIVATE = tuple(
    ipaddress.ip_network(item)
    for item in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "::1/128", "fc00::/7")
) + (_CGNAT,)
# Cloud metadata services outside link-local space.
_METADATA = frozenset(
    ipaddress.ip_address(item) for item in ("100.100.100.200", "168.63.129.16", "192.0.0.192", "fd00:ec2::254")
)
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


def address_allowed(value: str, trusted_private: bool) -> bool:
    """Whether an address may be contacted; private ranges need explicit trust."""
    try:
        ip = ipaddress.ip_address(value)
    except ValueError:  # includes scoped addresses such as fe80::1%eth0
        return False
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif ip.sixtofour is not None or ip.teredo is not None or ip in _NAT64:
            return False  # could smuggle a private IPv4 address
    if ip in _METADATA or ip.is_link_local or ip.is_multicast or ip.is_unspecified:
        return False
    if is_private(ip):
        return trusted_private
    return ip.is_global and not ip.is_reserved


def is_private(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return any(ip.version == network.version and ip in network for network in _PRIVATE)


def parse_base_url(value: str) -> tuple[str, str, int]:
    """Return ``(scheme, host, port)`` for a bare origin."""
    if len(value) > 255 or not value.isascii() or re.search(r"[\s\\\x00-\x1f\x7f]", value):
        raise T3Error("invalid_url")
    try:
        parts = urlsplit(value)
        host, port = parts.hostname, parts.port
    except ValueError:
        raise T3Error("invalid_url") from None
    if (
        parts.scheme not in {"http", "https"}
        or not host
        or "%" in host
        or "@" in parts.netloc
        or parts.path not in {"", "/"}
        or parts.query
        or parts.fragment
        or port == 0
    ):
        raise T3Error("invalid_url")
    return parts.scheme, host.rstrip("."), port or (443 if parts.scheme == "https" else 80)


def normalize_base_url(value: str) -> str:
    scheme, host, port = parse_base_url(value.strip())
    shown = f"[{host}]" if ":" in host else host
    default = 443 if scheme == "https" else 80
    return f"{scheme}://{shown}" + ("" if port == default else f":{port}")


def validate_token(token: str) -> str:
    token = token.strip()
    if not _TOKEN_RE.fullmatch(token):
        raise T3Error("invalid_token")
    return token


async def _resolve(target: T3Target) -> _Endpoint:
    """Resolve once. Every later connection uses these addresses, not the name."""
    scheme, host, port = parse_base_url(target.base_url)
    if scheme == "http" and not target.trusted_private:
        raise T3Error("insecure_transport")
    try:
        found = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except (OSError, UnicodeError):
        raise T3Error("unresolvable") from None
    addresses = tuple(dict.fromkeys(item[4][0] for item in found))
    # One bad answer condemns the name: a mixed reply is how rebinding starts.
    if not addresses or not all(address_allowed(item, target.trusted_private) for item in addresses):
        raise T3Error("address_blocked")
    if scheme == "http" and not all(_plaintext_allowed(item) for item in addresses):
        raise T3Error("insecure_transport")
    shown = f"[{host}]" if ":" in host else host
    default = 443 if scheme == "https" else 80
    return _Endpoint(scheme, host, port, shown if port == default else f"{shown}:{port}", addresses[:MAX_ADDRESSES])


def _plaintext_allowed(value: str) -> bool:
    ip = ipaddress.ip_address(value)
    return is_private(getattr(ip, "ipv4_mapped", None) or ip)


def _ssl_context() -> ssl.SSLContext:
    # The system store (including a private CA added there or through
    # SSL_CERT_FILE) plus the bundle the provider adapters already use.
    context = ssl.create_default_context()
    context.load_verify_locations(certifi.where())
    return context


def _transport_error(exc: BaseException) -> T3Error:
    cause: BaseException | None = exc
    while cause is not None:
        if isinstance(cause, ssl.SSLError):
            return T3Error("tls_failed")
        if isinstance(cause, (TimeoutError, httpx.TimeoutException)):
            return T3Error("timeout")
        cause = cause.__cause__ or cause.__context__
    return T3Error("unreachable")


async def _get_json(
    client: httpx.AsyncClient, endpoint: _Endpoint, address: str, path: str, token: str | None = None
) -> Any:
    headers = {"Host": endpoint.host_header, "Accept": "application/json", "Accept-Encoding": "identity"}
    if token is not None:
        headers["Authorization"] = f"Bearer {token}"
    url = httpx.URL(scheme=endpoint.scheme, host=address, port=endpoint.port, path=path)
    # Verifies the certificate against the configured name while dialling the
    # pinned address.
    extensions = {"sni_hostname": endpoint.host} if endpoint.scheme == "https" else {}
    body = bytearray()
    try:
        async with asyncio.timeout(STEP_TIMEOUT_SECONDS):
            async with client.stream("GET", url, headers=headers, extensions=extensions) as response:
                if 300 <= response.status_code < 400:
                    raise T3Error("redirect_refused")
                if response.status_code in {401, 403}:
                    raise T3Error("auth_failed")
                if response.status_code != 200:
                    raise T3Error("http_error")
                if response.headers.get("content-encoding", "identity") != "identity":
                    raise T3Error("malformed_response")
                async for chunk in response.aiter_raw():
                    body += chunk
                    if len(body) > MAX_HTTP_BYTES:
                        raise T3Error("response_too_large")
    except (httpx.HTTPError, OSError, TimeoutError) as exc:
        raise _transport_error(exc) from None
    return _load_json(bytes(body))


def _load_json(data: str | bytes) -> Any:
    try:
        return json.loads(data)
    except (ValueError, RecursionError):
        raise T3Error("malformed_response") from None


# --- Server and token checks --------------------------------------------------


def check_server(data: Any, target: T3Target) -> tuple[str, str]:
    """Validate the public descriptor. Runs before the token is sent anywhere."""
    if not isinstance(data, dict):
        raise T3Error("malformed_response")
    environment_id, version = data.get("environmentId"), data.get("serverVersion")
    if not isinstance(environment_id, str) or not re.fullmatch(r"[\x21-\x7e]{1,128}", environment_id):
        raise T3Error("malformed_response")
    if not isinstance(version, str):
        raise T3Error("malformed_response")
    if target.environment_id is not None and environment_id != target.environment_id:
        raise T3Error("server_identity_changed")
    if data.get("orchestrationProtocolVersion") != PROTOCOL_VERSION:
        raise T3Error("unsupported_protocol")
    if version not in AUDITED_VERSIONS:
        raise T3Error("unaudited_version")
    return environment_id, version


def check_session(data: Any) -> datetime | None:
    """Require exactly read access and return the token's expiry."""
    if not isinstance(data, dict):
        raise T3Error("malformed_response")
    if data.get("authenticated") is not True:
        raise T3Error("auth_failed")
    granted: set[str] = set()
    for key in ("permissions", "scopes"):
        value = data.get(key, [])
        if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
            raise T3Error("malformed_response")
        granted.update(value)
    if not REQUIRED_PERMISSIONS <= granted:
        raise T3Error("missing_permission")
    if granted - REQUIRED_PERMISSIONS:
        raise T3Error("excess_permissions")
    expires = _timestamp(data.get("expiresAt"))
    if expires is not None and expires <= datetime.now(UTC).timestamp():
        raise T3Error("auth_failed")
    return datetime.fromtimestamp(expires, UTC) if expires is not None else None


# --- Parsing ------------------------------------------------------------------


def _timestamp(value: Any) -> float | None:
    if not isinstance(value, str) or len(value) > 40:
        return None
    try:
        parsed = datetime.fromisoformat(value)
        # A time without a zone is ambiguous, so it is not a time.
        if parsed.tzinfo is None:
            return None
        value = parsed.timestamp()
        datetime.fromtimestamp(value, UTC)  # the edges of the range do not survive this
        return value
    except (ValueError, OverflowError, OSError):
        return None


def _text(value: Any, limit: int = 80) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = "".join(char for char in value if char.isprintable()).strip()
    return cleaned[:limit] or None


def _mask(email: str) -> str:
    name, _, domain = email.partition("@")
    return f"{name[:1]}•••@{domain[:1]}•••"


def _identifier(value: Any, limit: int) -> str | None:
    if not isinstance(value, str) or not 0 < len(value.strip()) <= limit:
        return None
    try:
        value.encode()
    except UnicodeEncodeError:  # half of a surrogate pair
        return None
    return value.strip()


def _window(data: Any) -> T3Window | str | None:
    """A window, the id of a damaged one, or None for something unknown."""
    if not isinstance(data, dict):
        return None
    window_id, kind, used = data.get("id"), data.get("kind"), data.get("usedPercent")
    if not isinstance(window_id, str) or not _WINDOW_ID_RE.fullmatch(window_id):
        return None
    if not isinstance(kind, str) or kind not in _WINDOW_KINDS:
        return window_id
    # Also refuses NaN, which compares false.
    if isinstance(used, bool) or not isinstance(used, (int, float)) or not 0 <= used <= 100:
        return window_id
    resets_at = None
    if data.get("resetsAt") is not None:
        resets_at = _timestamp(data["resetsAt"])
        if resets_at is None:
            return window_id  # a damaged reset time must not pass as "no reset"
    return T3Window(window_id, kind, float(used), resets_at, _duration(data.get("windowDurationMins")))


# The longest window length accepted from T3, in minutes.
MAX_WINDOW_MINUTES = 366 * 24 * 60
# More banked resets than any plan grants; a larger count is not believed.
MAX_RESET_CREDITS = 1000


def _reset_credits(data: Any) -> T3ResetCredits | None:
    """``usageLimits.resetCredits``, or None. Optional: a bad value never harms the windows.

    T3 Code (0.1.16 and 0.1.17) sends ``{availableCount: NonNegativeInt,
    nextExpiresAt?: IsoDateTime, nextCreditId?, options?}`` and leaves the object
    out when it has no answer (not eligible, no usage access, or a failed read).
    Only the count and its next expiry are kept; ``nextCreditId`` and ``options``
    exist for redemption, which the dashboard never does.
    """
    if not isinstance(data, dict):
        return None
    count = data.get("availableCount")
    # bool is an int in Python; 2.0 is not what the schema allows.
    if isinstance(count, bool) or not isinstance(count, int) or not 0 <= count <= MAX_RESET_CREDITS:
        return None
    expires_at = None
    if data.get("nextExpiresAt") is not None:
        expires_at = _timestamp(data["nextExpiresAt"])
        if expires_at is None:
            return None  # a damaged expiry must not pass as "never expires"
    return T3ResetCredits(count, expires_at)


def _duration(minutes: Any) -> float | None:
    """A window length in seconds. Optional: an unusable value only means "unknown".

    For Codex, T3 fills in a plan-based length when Codex omits it, so this is
    T3's figure, not necessarily the provider's.
    """
    if isinstance(minutes, bool) or not isinstance(minutes, int) or not 0 < minutes <= MAX_WINDOW_MINUTES:
        return None
    return float(minutes * 60)


# How the login in an account key was identified.
EMAIL_LOGIN = "e."
CREDENTIAL_LOGIN = "c."


def _account_key(driver: str, auth: dict, limits: dict, account_hash: Callable[[str, str], str]) -> str | None:
    """Identify the login behind a reading the way T3 itself does: by email, else by credential."""
    if email := _identifier(auth.get("email"), 320):
        login = EMAIL_LOGIN + account_hash(f"{driver}/email", email.lower())
    elif fingerprint := _identifier(limits.get("credentialFingerprint"), 256):
        login = CREDENTIAL_LOGIN + account_hash(f"{driver}/credential", fingerprint)
    else:
        return None
    workspace = _identifier(auth.get("workspaceId"), 256)
    return f"{login}:{account_hash(f'{driver}/workspace', workspace) if workspace else ''}"


def parse_accounts(providers: Any, account_hash: Callable[[str, str], str]) -> list[T3Account]:
    """Reduce T3's provider list to quota data. One bad entry never hides another."""
    if not isinstance(providers, list) or len(providers) > MAX_ACCOUNTS:
        raise T3Error("malformed_response")
    accounts: dict[str, T3Account] = {}
    for item in providers:
        if not isinstance(item, dict) or item.get("enabled") is False:
            continue
        instance_id, driver = item.get("instanceId"), item.get("driver")
        if not all(isinstance(value, str) and _SLUG_RE.fullmatch(value) for value in (instance_id, driver)):
            continue
        if instance_id in accounts:
            raise T3Error("malformed_response")  # ambiguous: could mix two accounts
        auth = item["auth"] if isinstance(item.get("auth"), dict) else {}
        limits = item["usageLimits"] if isinstance(item.get("usageLimits"), dict) else {}
        raw = limits.get("windows") if isinstance(limits.get("windows"), list) else []
        windows, damaged = {}, set()
        for entry in raw[:MAX_WINDOWS]:
            window = _window(entry)
            if window is None:
                continue
            window_id = window.id if isinstance(window, T3Window) else window
            if isinstance(window, str) or window_id in windows or window_id in damaged:
                windows.pop(window_id, None)
                damaged.add(window_id)
            else:
                windows[window_id] = window
        unavailable = None
        if not windows:
            state = limits.get("unavailable")
            reason = state.get("reason") if isinstance(state, dict) else None
            if limits.get("needsUsageAccess") is True:
                unavailable = "needs_usage_access"
            elif reason == "unsupported":
                unavailable = "unsupported"
            else:
                unavailable = "invalid_data" if raw else "no_data"
        email = _identifier(auth.get("email"), 320)
        accounts[instance_id] = T3Account(
            instance_id=instance_id,
            driver=driver,
            name=_text(item.get("displayName")),
            plan=_text(auth.get("label")),
            hint=_mask(email) if email and "@" in email else None,
            account_key=_account_key(driver, auth, limits, account_hash),
            observed_at=_timestamp(limits.get("checkedAt")),
            unavailable=unavailable,
            windows=tuple(windows.values()),
            damaged=tuple(sorted(damaged)),
            reset_credits=_reset_credits(limits.get("resetCredits")),
        )
    return list(accounts.values())


# --- RPC ------------------------------------------------------------------------


def _request_frame(request_id: str, method: str, payload: dict) -> str:
    if method not in ALLOWED_RPCS:
        raise ValueError(f"RPC method is not allowed: {method}")
    return json.dumps({"_tag": "Request", "id": request_id, "tag": method, "payload": payload, "headers": []})


class _PinnedConnect(connect):
    """``connect`` that never follows a redirect; the token stays with one host."""

    def process_redirect(self, exc: Exception) -> Exception | str:
        return exc


class T3Session:
    """An open read subscription."""

    def __init__(self, socket_, server: T3Server, account_hash: Callable[[str, str], str]):
        self._socket = socket_
        self._hash = account_hash
        self.server = server

    async def updates(self) -> AsyncIterator[list[T3Account]]:
        """Yield T3's state now and after each change. Only ends by raising."""
        request_id = "1"
        first = True
        loop = asyncio.get_running_loop()
        expiry = self.server.token_expires_at
        expires_at = loop.time() + (expiry - datetime.now(UTC)).total_seconds() if expiry else float("inf")
        if loop.time() >= expires_at:
            raise T3Error("auth_failed")
        try:
            await self._socket.send(_request_frame(request_id, "subscribeServerConfig", _SUBSCRIBE_PAYLOAD))
            deadline = loop.time() + STEP_TIMEOUT_SECONDS
            while True:
                async with asyncio.timeout_at(min(deadline, expires_at) if first else expires_at):
                    frame = await self._socket.recv()
                updates, chunks = self._decode(frame, request_id)
                for accounts in updates:
                    first = False
                    yield accounts
                for _ in range(chunks):
                    # T3 holds the next chunk back until this one is confirmed.
                    await self._socket.send(json.dumps({"_tag": "Ack", "requestId": request_id}))
        except TimeoutError:
            raise T3Error("auth_failed" if loop.time() >= expires_at else "timeout") from None
        except (WebSocketException, OSError) as exc:
            # 1009 is what this side sends when a frame exceeds the limit.
            sent = exc.sent if isinstance(exc, ConnectionClosed) else None
            oversized = sent is not None and sent.code == 1009
            raise T3Error("response_too_large" if oversized else "connection_lost") from None

    def _decode(self, frame: str | bytes, request_id: str) -> tuple[list[list[T3Account]], int]:
        if not isinstance(frame, str):
            raise T3Error("malformed_response")
        message = _load_json(frame)
        result: list[list[T3Account]] = []
        chunks = 0
        for item in message if isinstance(message, list) else [message]:
            tag = item.get("_tag") if isinstance(item, dict) else None
            if tag == "Pong":
                continue
            if tag in {"Exit", "Defect", "ClientProtocolError"}:
                raise T3Error("subscription_failed")
            if tag != "Chunk" or str(item.get("requestId")) != request_id or not isinstance(item.get("values"), list):
                raise T3Error("malformed_response")
            chunks += 1
            for event in item["values"]:
                providers = _providers_in(event)
                if providers is not None:
                    result.append(parse_accounts(providers, self._hash))
        return result, chunks


def _providers_in(event: Any) -> Any | None:
    """The provider list in a config event, or None for events about other things."""
    if not isinstance(event, dict):
        raise T3Error("malformed_response")
    key = {"snapshot": "config", "providerStatuses": "payload"}.get(event.get("type"))
    if key is None:
        return None
    body = event.get(key)
    if not isinstance(body, dict) or "providers" not in body:
        raise T3Error("malformed_response")
    return body["providers"]


@asynccontextmanager
async def open_session(target: T3Target, account_hash: Callable[[str, str], str]) -> AsyncIterator[T3Session]:
    """Check the server, then the token, then open the subscription socket."""
    try:
        async with asyncio.timeout(STEP_TIMEOUT_SECONDS):
            endpoint = await _resolve(target)
    except TimeoutError:
        raise T3Error("timeout") from None
    context = _ssl_context() if endpoint.scheme == "https" else None
    async with httpx.AsyncClient(
        verify=context or True,
        trust_env=False,
        follow_redirects=False,
        timeout=STEP_TIMEOUT_SECONDS,
        headers={"User-Agent": _USER_AGENT},
    ) as client:
        address, descriptor = await _first_answer(client, endpoint)
        environment_id, version = check_server(descriptor, target)
        if target.environment_ref is not None and account_hash("environment", environment_id) != target.environment_ref:
            raise T3Error("server_identity_changed")
        session = await _get_json(client, endpoint, address, "/api/auth/session", target.token)
    server = T3Server(environment_id, version, check_session(session))

    options: dict[str, Any] = {"host": address, "port": endpoint.port}
    if context is not None:
        options |= {"ssl": context, "server_hostname": endpoint.host}
    scheme = "wss" if endpoint.scheme == "https" else "ws"
    try:
        socket_ = await _PinnedConnect(
            f"{scheme}://{endpoint.host_header}/ws?orchestrationProtocol={PROTOCOL_VERSION}",
            additional_headers={"Authorization": f"Bearer {target.token}"},
            user_agent_header=_USER_AGENT,
            compression=None,  # no decompression bombs
            proxy=None,
            open_timeout=STEP_TIMEOUT_SECONDS,
            close_timeout=2,
            max_size=MAX_FRAME_BYTES,
            max_queue=2,
            logger=_wire_logger,
            **options,
        )
    except InvalidStatus as exc:
        status = exc.response.status_code
        if 300 <= status < 400:
            raise T3Error("redirect_refused") from None
        raise T3Error(
            {401: "socket_auth_failed", 403: "socket_auth_failed", 426: "unsupported_protocol"}.get(
                status, "http_error"
            )
        ) from None
    except (WebSocketException, OSError, TimeoutError) as exc:
        if isinstance(exc, WebSocketException):
            raise T3Error("malformed_response") from None
        raise _transport_error(exc) from None
    try:
        yield T3Session(socket_, server, account_hash)
    finally:
        await socket_.close()


async def _first_answer(client: httpx.AsyncClient, endpoint: _Endpoint) -> tuple[str, Any]:
    """Use the first resolved address that is reachable, for this whole session."""
    for index, address in enumerate(endpoint.addresses, start=1):
        try:
            return address, await _get_json(client, endpoint, address, "/.well-known/t3/environment")
        except T3Error as exc:
            if exc.code not in {"unreachable", "timeout"} or index == len(endpoint.addresses):
                raise
    raise T3Error("unreachable")
