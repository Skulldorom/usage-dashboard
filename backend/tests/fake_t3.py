"""A synthetic T3 Code 0.1.17 server that records everything it is asked.

It speaks the real wire format (Effect RPC as JSON over ``/ws``) but reaches no
provider. ``upstream_requests`` counts what the real server would send to
Claude, Codex or OpenCode: only the methods in ``ACTIVE_RPCS`` cause any.
"""

import asyncio
import http
import json
from datetime import UTC, datetime, timedelta

from websockets.asyncio.server import serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Response

TOKEN = "synthetic-t3-token-0123456789"
EMAIL = "Synthetic.Person@example.com"
# Values the dashboard must never store, return or log.
SENTINELS = [
    TOKEN,
    "synthetic.person@example.com",
    EMAIL,
    "SENTINEL-WORKSPACE-ID",
    "SENTINEL-API-KEY",
    "/home/SENTINEL-HOME",
    "SENTINEL-TRANSCRIPT",
    "SENTINEL-SKILL",
    "SENTINEL-PROVIDER-MESSAGE",
]
ACTIVE_RPCS = {"server.refreshProviders", "server.refreshUsageRates", "server.reportClientActivity"}


def iso(value: datetime) -> str:
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def now() -> datetime:
    return datetime.now(UTC).replace(microsecond=0)


def window(id_, kind, used, resets_in=timedelta(hours=2), at=None):
    data = {"id": id_, "kind": kind, "label": kind.title(), "usedPercent": used, "windowDurationMins": 300}
    if resets_in is not None:
        data["resetsAt"] = iso((at or now()) + resets_in)
    return data


def provider(
    instance_id="codex", driver="codex", *, windows=None, checked=None, email=EMAIL, workspace="ws-1", **extra
):
    auth = {"status": "authenticated", "type": "chatgpt", "label": "ChatGPT Pro"}
    if email:
        auth["email"] = email
    if workspace:
        auth["workspaceId"] = workspace
    item = {
        "instanceId": instance_id,
        "driver": driver,
        "enabled": True,
        "installed": True,
        "status": "ready",
        "auth": auth,
        "checkedAt": iso(now()),
        "models": [],
        "skills": [{"name": "SENTINEL-SKILL"}],
        "message": "SENTINEL-PROVIDER-MESSAGE",
        **extra,
    }
    if windows is not None:
        item["usageLimits"] = {"checkedAt": iso(checked or now()), "windows": windows}
    return item


def codex(session=40, weekly=20, **kwargs):
    windows = [window("primary", "session", session), window("secondary", "weekly", weekly, timedelta(days=3))]
    return provider(windows=windows, **kwargs)


class FakeT3:
    def __init__(self, providers=None, *, ssl=None):
        self.ssl = ssl
        self.providers = providers if providers is not None else [codex()]
        self.version = "0.1.17"
        self.protocol = 2
        self.environment_id = "env-1"
        self.permissions = ["orchestration:read"]
        self.descriptor = None
        self.session_status = 200
        self.foreign_environment = False
        self.socket_status = None
        self.redirect = None
        self.first_event = None
        self.frames = None
        self.silent = False
        # What was asked of this server.
        self.http = []
        self.rpcs = []
        self.acks = 0
        self.upstream_requests = 0
        self.sockets = set()
        self.port = None

    @property
    def url(self):
        scheme = "https" if self.ssl else "http"
        return f"{scheme}://127.0.0.1:{self.port}"

    def config(self):
        return {
            "providers": self.providers,
            "cwd": "/home/SENTINEL-HOME/project",
            "homeDirectory": "/home/SENTINEL-HOME",
            "settings": {"environment": {"OPENAI_API_KEY": "SENTINEL-API-KEY"}},
            "issues": ["SENTINEL-TRANSCRIPT"],
        }

    def _http(self, connection, request):
        path = request.path.split("?")[0]
        token = request.headers.get("Authorization")
        self.http.append((path, token))

        def answer(status, body, headers=None):
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            values = Headers({"Content-Length": str(len(data)), "Connection": "close", **(headers or {})})
            return Response(int(status), http.HTTPStatus(status).phrase, values, data)

        if self.redirect == path:
            return answer(302, b"", {"Location": f"http://127.0.0.1:{self.port}/stolen"})
        if path == "/.well-known/t3/environment":
            descriptor = {
                "environmentId": self.environment_id,
                "label": "Synthetic",
                "serverVersion": self.version,
                "orchestrationProtocolVersion": self.protocol,
            }
            return answer(200, self.descriptor if self.descriptor is not None else descriptor)
        if path == "/api/auth/session" and token != f"Bearer {TOKEN}" and self.foreign_environment:
            return answer(200, {"authenticated": False})
        if token != f"Bearer {TOKEN}":
            return answer(401, {"error": "SENTINEL-PROVIDER-MESSAGE"})
        if path == "/api/auth/session":
            expires = iso(now() + timedelta(days=30))
            body = {"authenticated": True, "scopes": [], "permissions": self.permissions, "expiresAt": expires}
            return answer(self.session_status, body)
        if path != "/ws":
            return answer(404, {})
        if self.socket_status is not None:
            return answer(self.socket_status, {"error": "SENTINEL-PROVIDER-MESSAGE"})
        return None

    async def _handle(self, socket):
        self.sockets.add(socket)
        try:
            async for raw in socket:
                message = json.loads(raw)
                if message["_tag"] == "Ack":
                    self.acks += 1
                elif message["_tag"] == "Request":
                    self.rpcs.append((message["tag"], message["payload"]))
                    self.upstream_requests += message["tag"] in ACTIVE_RPCS
                    if self.silent:
                        continue
                    if self.frames is not None:
                        for frame in self.frames:
                            await socket.send(frame)
                        continue
                    event = self.first_event or {"version": 1, "type": "snapshot", "config": self.config()}
                    await self._chunk(socket, event)
        except ConnectionClosed:
            pass
        finally:
            self.sockets.discard(socket)

    @staticmethod
    async def _chunk(socket, event):
        await socket.send(json.dumps({"_tag": "Chunk", "requestId": "1", "values": [event]}))

    async def push(self, providers):
        """What T3 sends when a provider's state changes."""
        self.providers = providers
        for socket in list(self.sockets):
            await self._chunk(socket, {"version": 1, "type": "providerStatuses", "payload": {"providers": providers}})

    async def drop(self):
        for socket in list(self.sockets):
            await socket.close()

    async def __aenter__(self):
        self._server = await serve(self._handle, "127.0.0.1", 0, process_request=self._http, ssl=self.ssl)
        self.port = self._server.sockets[0].getsockname()[1]
        return self

    async def __aexit__(self, *_):
        self._server.close()
        await self._server.wait_closed()


async def eventually(check, timeout=5.0):
    """Wait for an async or plain condition and return its first truthy result."""
    async with asyncio.timeout(timeout):
        while True:
            result = check()
            if asyncio.iscoroutine(result):
                result = await result
            if result:
                return result
            await asyncio.sleep(0.02)


def test_certificate(name, ip=None):
    from ipaddress import ip_address

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.now(UTC)
    names = [x509.DNSName(name)]
    if ip:
        names.append(x509.IPAddress(ip_address(ip)))
    certificate = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName(names), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    pem = serialization.Encoding.PEM
    return certificate.public_bytes(pem), key.private_bytes(
        pem, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
