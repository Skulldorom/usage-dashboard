import base64
import hashlib
import hmac
import logging
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hmac import compare_digest

from fastapi import Depends, HTTPException, Request, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.admin_sessions import (
    add_session,
    delete_all_sessions,
    renew_sessions,
    revoke_sessions,
    usable_sessions,
)
from app.core.config import settings
from app.database import get_session
from app.models import AdminCredential, ApiToken

logger = logging.getLogger(__name__)
bearer_scheme = HTTPBearer(auto_error=False)

# Sent by the dashboard's own pages with every request; cookies count only together
# with it. Other origins cannot add it without a CORS preflight, which only
# BACKEND_CORS_ORIGINS pass, so it proves that no other site forged the request.
# Its value says whether the page reaches the API over HTTPS, which the backend
# cannot see behind a proxy.
CLIENT_HEADER = "X-Usage-Dashboard-Client"
CLIENT_HTTP = "web"
CLIENT_HTTPS = "web-secure"


@dataclass(frozen=True)
class AuthPrincipal:
    kind: str
    scopes: frozenset[str] = frozenset()
    api_token_id: int | None = None

    @property
    def is_admin(self) -> bool:
        return self.kind == "admin"


def _now() -> datetime:
    return datetime.now(UTC)


def _hash_secret(secret: str) -> str:
    digest = hashlib.sha256(secret.encode("utf-8")).hexdigest()
    return digest


def _password_hash(password: str, *, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 390_000)
    return f"pbkdf2_sha256$390000${salt}${base64.b64encode(key).decode('ascii')}"


def _verify_password(password: str, stored_hash: str) -> bool:
    try:
        algorithm, iterations, salt, expected = stored_hash.split("$", maxsplit=3)
    except ValueError:
        return False
    if algorithm != "pbkdf2_sha256":
        return False
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), int(iterations))
    candidate = base64.b64encode(key).decode("ascii")
    return compare_digest(candidate, expected)


def _code_expiry() -> datetime:
    return _now() + timedelta(minutes=settings.admin_recovery_code_expire_minutes)


def _as_aware(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _code_is_valid(code: str, code_hash: str | None, expires_at: datetime | None) -> bool:
    expires_at = _as_aware(expires_at)
    if not code_hash or not expires_at or expires_at <= _now():
        return False
    return compare_digest(_hash_secret(code), code_hash)


async def get_admin_credential(session: AsyncSession) -> AdminCredential | None:
    return (await session.execute(select(AdminCredential).order_by(AdminCredential.id).limit(1))).scalar_one_or_none()


async def ensure_setup_code(session: AsyncSession) -> AdminCredential | None:
    credential = await get_admin_credential(session)
    if credential and credential.password_hash:
        return credential
    code = secrets.token_urlsafe(18)
    expires_at = _code_expiry()
    if credential is None:
        credential = AdminCredential(
            password_hash="pending", setup_code_hash=_hash_secret(code), setup_code_expires_at=expires_at
        )
        session.add(credential)
    else:
        credential.setup_code_hash = _hash_secret(code)
        credential.setup_code_expires_at = expires_at
    await session.commit()
    logger.warning("Admin setup code: %s", code)
    return credential


async def auth_status(session: AsyncSession, tokens: list[str] | None = None) -> dict[str, bool]:
    credential = await ensure_setup_code(session)
    is_configured = bool(credential and credential.password_hash != "pending")
    authenticated = is_configured and await has_admin_session(tokens or [], session)
    return {"is_configured": is_configured, "setup_required": not is_configured, "authenticated": authenticated}


async def _update_credential(session: AsyncSession, credential: AdminCredential, *conditions, **values) -> bool:
    """Change the credential only while ``conditions`` still hold.

    The row stays locked until the commit. Sign-ins and password resets all pass
    through here, so a sign-in with the old password cannot survive a reset and a
    one-time code cannot be used twice.
    """
    result = await session.execute(
        update(AdminCredential)
        .where(AdminCredential.id == credential.id, *conditions)
        .values(updated_at=func.now(), **values)
        .execution_options(synchronize_session=False)
    )
    if result.rowcount == 1:
        return True
    await session.rollback()
    return False


async def _create_session(session: AsyncSession, *, browser: bool) -> tuple[str, datetime]:
    """Browser sessions renew with activity. A bearer token has one short, fixed lifetime."""
    token = secrets.token_urlsafe(32)
    if browser:
        idle, lifetime = settings.admin_session_limits
    else:
        idle = lifetime = settings.admin_api_session_lifetime
    expires_at = await add_session(session, _hash_secret(token), now=_now(), idle=idle, lifetime=lifetime)
    await session.commit()
    return token, expires_at


async def setup_admin_password(
    code: str, password: str, session: AsyncSession, *, browser: bool = False
) -> tuple[str, datetime]:
    already_configured = HTTPException(
        status_code=status.HTTP_409_CONFLICT, detail="Admin password is already configured"
    )
    credential = await get_admin_credential(session)
    if credential and credential.password_hash != "pending":
        raise already_configured
    if credential is None:
        credential = await ensure_setup_code(session)
    if not _code_is_valid(code, credential.setup_code_hash, credential.setup_code_expires_at):
        raise HTTPException(status_code=400, detail="Invalid or expired setup code")
    if not await _update_credential(
        session,
        credential,
        AdminCredential.password_hash == "pending",
        AdminCredential.setup_code_hash == credential.setup_code_hash,
        password_hash=_password_hash(password),
        setup_code_hash=None,
        setup_code_expires_at=None,
    ):
        raise already_configured
    await delete_all_sessions(session)
    return await _create_session(session, browser=browser)


async def login_admin(password: str, session: AsyncSession, *, browser: bool = False) -> tuple[str, datetime]:
    credential = await get_admin_credential(session)
    if (
        not credential
        or credential.password_hash == "pending"
        or not _verify_password(password, credential.password_hash)
        # The password may have been reset while it was being checked.
        or not await _update_credential(session, credential, AdminCredential.password_hash == credential.password_hash)
    ):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid password")
    return await _create_session(session, browser=browser)


async def request_password_reset(session: AsyncSession) -> None:
    credential = await get_admin_credential(session)
    if not credential or credential.password_hash == "pending":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Admin password is not configured")
    code = secrets.token_urlsafe(18)
    credential.reset_code_hash = _hash_secret(code)
    credential.reset_code_expires_at = _code_expiry()
    await session.commit()
    logger.warning("Admin password reset code: %s", code)


async def reset_admin_password(
    code: str, password: str, session: AsyncSession, *, browser: bool = False
) -> tuple[str, datetime]:
    invalid_code = HTTPException(status_code=400, detail="Invalid or expired reset code")
    credential = await get_admin_credential(session)
    if not credential or credential.password_hash == "pending":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Admin password is not configured")
    if not _code_is_valid(code, credential.reset_code_hash, credential.reset_code_expires_at):
        raise invalid_code
    if not await _update_credential(
        session,
        credential,
        AdminCredential.reset_code_hash == credential.reset_code_hash,
        password_hash=_password_hash(password),
        reset_code_hash=None,
        reset_code_expires_at=None,
    ):
        raise invalid_code
    await delete_all_sessions(session)
    return await _create_session(session, browser=browser)


def _api_token_plaintext() -> str:
    return f"udt_{secrets.token_urlsafe(32)}"


async def create_api_token_record(
    name: str, scopes: list[str], expires_at: datetime | None, session: AsyncSession
) -> tuple[ApiToken, str]:
    token = _api_token_plaintext()
    record = ApiToken(
        name=name,
        token_hash=_hash_secret(token),
        token_prefix=token[:12],
        scopes=sorted(set(scopes)),
        expires_at=expires_at,
    )
    session.add(record)
    await session.commit()
    await session.refresh(record)
    return record, token


async def revoke_api_token_record(token_id: int, session: AsyncSession) -> bool:
    result = await session.execute(delete(ApiToken).where(ApiToken.id == token_id))
    if result.rowcount == 0:
        return False
    await session.commit()
    return True


async def validate_api_token(token: str, session: AsyncSession) -> AuthPrincipal | None:
    token_hash = _hash_secret(token)
    record = (await session.execute(select(ApiToken).where(ApiToken.token_hash == token_hash))).scalar_one_or_none()
    if not record:
        return None
    current = _now()
    expires_at = _as_aware(record.expires_at)
    revoked_at = _as_aware(record.revoked_at)
    if revoked_at is not None or (expires_at is not None and expires_at <= current):
        return None
    record.last_used_at = current
    await session.commit()
    return AuthPrincipal(kind="api_token", scopes=frozenset(record.scopes or []), api_token_id=record.id)


async def has_admin_session(tokens: list[str], session: AsyncSession) -> bool:
    """Whether any of the tokens belongs to a usable session."""
    return bool(tokens and await usable_sessions(session, [_hash_secret(token) for token in tokens], now=_now()))


async def renew_admin_session(tokens: list[str], session: AsyncSession) -> None:
    idle, _ = settings.admin_session_limits
    await renew_sessions(session, [_hash_secret(token) for token in tokens], now=_now(), idle=idle)


def _cookie_prefix(*, secure: bool) -> str:
    """Start of the names of this installation's session cookies.

    Cookies are shared by all ports of a host, so the name differs per
    installation. HTTP and HTTPS keep separate cookies: a browser does not let an
    HTTP page replace a Secure cookie, and a cookie that may have crossed the
    network unencrypted is never accepted over HTTPS.
    """
    key = settings.encryption_key.encode("utf-8")
    instance = hmac.new(key, b"admin-session-cookie", hashlib.sha256).hexdigest()[:8]
    return f"{'__Host-' if secure else ''}usage_dashboard_session_{instance}_"


def _session_cookies(request: Request, *, secure: bool) -> dict[str, str]:
    prefix = _cookie_prefix(secure=secure)
    return {name: value for name, value in request.cookies.items() if name.startswith(prefix) and value}


def is_browser_request(request: Request) -> bool:
    return request.headers.get(CLIENT_HEADER) in {CLIENT_HTTP, CLIENT_HTTPS}


def _is_https_page(request: Request) -> bool:
    return request.headers.get(CLIENT_HEADER) == CLIENT_HTTPS


def reject_foreign_page(
    request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme)
) -> None:
    """Keep pages of other sites from signing in, signing out or requesting codes.

    Browsers send ``Origin`` with every such request, scripts do not. A request
    with its own bearer token cannot be forged.
    """
    if credentials is None and "origin" in request.headers and not is_browser_request(request):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This request did not come from the dashboard. Reload the page and try again.",
        )


def _delete_cookie(response: Response, name: str) -> None:
    secure = name.startswith("__Host-")
    response.delete_cookie(name, path="/", secure=secure, httponly=True, samesite="strict")


async def set_session_cookie(
    request: Request, response: Response, token: str, expires_at: datetime, session: AsyncSession
) -> None:
    """Hand the session to the browser, out of reach of scripts.

    Browsers apply cookies in the order in which responses arrive, not in which
    requests were made. Every session therefore has a cookie name of its own, so a
    late response can neither replace nor remove the cookie of another session.
    Cookies of sessions that have ended are removed here.
    """
    secure = _is_https_page(request)
    presented = {name: _hash_secret(value) for name, value in _session_cookies(request, secure=secure).items()}
    if presented:
        usable = await usable_sessions(session, list(presented.values()), now=_now())
        for name, token_hash in presented.items():
            if token_hash not in usable:
                _delete_cookie(response, name)
    response.set_cookie(
        _cookie_prefix(secure=secure) + _hash_secret(token)[:16],
        token,
        max_age=max(0, int((expires_at - _now()).total_seconds())),
        path="/",
        secure=secure,
        httponly=True,
        samesite="strict",
    )


def session_tokens(
    request: Request, credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme)
) -> list[str]:
    """The tokens of the request. A bearer token always wins, even when it is not valid."""
    if credentials is not None:
        return [credentials.credentials]
    if not is_browser_request(request):
        return []
    return list(_session_cookies(request, secure=_is_https_page(request)).values())


def session_invalid() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail={"code": "session_invalid", "message": "Your session has ended. Log in again."},
    )


async def migrate_admin_session(
    request: Request, response: Response, credentials: HTTPAuthorizationCredentials | None, session: AsyncSession
) -> None:
    """Move a session that an older frontend kept in localStorage into a cookie.

    The token and its end stay the same, so repeating a request whose response was
    lost works, and the session gains no time.
    """
    if not is_browser_request(request):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Only the dashboard can move a session.")
    if credentials is None:
        raise session_invalid()
    token = credentials.credentials
    usable = await usable_sessions(session, [_hash_secret(token)], now=_now())
    if not usable:
        raise session_invalid()
    await set_session_cookie(request, response, token, _as_aware(usable[_hash_secret(token)]), session)


async def logout_admin(
    request: Request, response: Response, credentials: HTTPAuthorizationCredentials | None, session: AsyncSession
) -> None:
    """Revoke every session the request presents. Cookies are only cleared once that succeeded."""
    if credentials is not None:
        await revoke_sessions(session, [_hash_secret(credentials.credentials)])
        return
    if not is_browser_request(request):
        return
    cookies = _session_cookies(request, secure=True) | _session_cookies(request, secure=False)
    await revoke_sessions(session, [_hash_secret(token) for token in cookies.values()])
    for name in cookies:
        _delete_cookie(response, name)


def _request_host(request: Request) -> str:
    """Return a normalized Host header value without any port suffix."""
    host = request.headers.get("host", "").split(":", maxsplit=1)[0]
    return host.strip().rstrip(".").lower()


async def authenticate(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    session: AsyncSession = Depends(get_session),
) -> AuthPrincipal:
    """Authenticate a bearer token or the session cookie without logging or returning it."""
    tokens = session_tokens(request, credentials)
    if not tokens:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if await has_admin_session(tokens, session):
        return AuthPrincipal(kind="admin")
    if credentials is None:
        raise session_invalid()
    api_principal = await validate_api_token(credentials.credentials, session)
    if api_principal is not None:
        return api_principal
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid bearer token",
        headers={"WWW-Authenticate": "Bearer"},
    )


async def require_admin_auth(principal: AuthPrincipal = Depends(authenticate)) -> AuthPrincipal:
    """Require an admin session for sensitive API routes."""
    if principal.is_admin:
        return principal
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin privileges are required")


def require_scope(required_scope: str):
    async def dependency(principal: AuthPrincipal = Depends(authenticate)) -> AuthPrincipal:
        if principal.is_admin or required_scope in principal.scopes:
            return principal
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail=f"API token is missing required scope: {required_scope}"
        )

    return dependency


async def homepage_auth(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    session: AsyncSession = Depends(get_session),
) -> None:
    """Allow configured hosts to read the homepage payload without admin auth."""
    if _request_host(request) in settings.homepage_allowed_hosts:
        return
    principal = await authenticate(request, credentials, session)
    if principal.is_admin or "usage:read" in principal.scopes:
        return
    raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="API token is missing required scope: usage:read")
