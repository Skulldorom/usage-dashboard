"""T3 Code connections: settings, testing, manual sync and account imports.

Admin sessions only. A scoped API token can read imported usage like any other
provider's, including the connection's name, but never its address, its token
or the accounts found on it.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import asc, delete, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.claude_code import clear_collector_quota
from app.api.routes import _config_read, _lock_config_for_update, _unique_label, use_direct_source
from app.core.auth import require_admin_auth
from app.core.config import settings
from app.core.crypto import CryptoError, CryptoService
from app.database import get_session
from app.models import ClaudeCodeCollector, ProviderConfig, T3Binding, T3Connection
from app.providers.codex import CodexCredentials
from app.schemas import ProviderConfigRead
from app.t3code.client import (
    ERROR_MESSAGES,
    T3Account,
    T3Error,
    T3Server,
    T3Target,
    normalize_base_url,
    open_session,
    parse_base_url,
    validate_token,
)
from app.t3code.importer import (
    FAILED_PROBLEMS,
    NO_CREDENTIAL,
    SOURCE,
    SUPPORTED_DRIVERS,
    account_support,
    as_utc,
    binding_view,
    lock_connection,
    may_be_same_account,
)
from app.t3code.manager import manager, target_for

_IMPORT_LOCK = 0x7433_0001

router = APIRouter(prefix="/t3-connections", dependencies=[Depends(require_admin_auth)])

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]
Interval = Annotated[int, Field(ge=30, le=3600)]
StaleAfter = Annotated[int, Field(ge=5, le=1440)]


class _Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ConnectionProbe(_Input):
    base_url: str = Field(max_length=255)
    token: str = Field(max_length=4200)
    trusted_private: bool = False


class ConnectionCreate(ConnectionProbe):
    name: Name
    is_enabled: bool = False
    sync_interval_seconds: Interval = 60
    stale_after_minutes: StaleAfter = 15


class CandidateConnection(_Input):
    base_url: str | None = Field(default=None, max_length=255)
    token: str | None = Field(default=None, max_length=4200)
    trusted_private: bool | None = None
    revision: int | None = Field(default=None, ge=1)
    confirm_token_reuse: bool = False
    confirm_environment_change: bool = False
    environment_ref: str | None = Field(default=None, max_length=64)


class ConnectionUpdate(CandidateConnection):
    name: Name | None = None
    is_enabled: bool | None = None
    sync_interval_seconds: Interval | None = None
    stale_after_minutes: StaleAfter | None = None


class BindingCreate(_Input):
    instance_id: str = Field(max_length=64)
    # Proves the admin is confirming the account they were shown.
    account_ref: str = Field(max_length=140)
    # An existing provider to switch to T3 Code; otherwise one is created.
    config_id: int | None = Field(default=None, ge=1)
    label: str | None = Field(default=None, max_length=120)
    confirm_separate_account: bool = False


class BindingRead(BaseModel):
    config_id: int
    provider: str
    label: str
    instance_id: str
    state: str
    message: str | None
    observed_at: datetime | None
    imported_at: datetime | None
    # Other configs that may measure the same account.
    possible_duplicates: list[int] = []


class AccountRead(BaseModel):
    instance_id: str
    driver: str
    name: str | None
    plan: str | None
    hint: str | None
    account_ref: str | None
    provider: str | None
    windows: list[str]
    observed_at: datetime | None
    # Why it cannot be imported, or null when it can.
    unsupported_reason: str | None
    config_id: int | None


class ConnectionRead(BaseModel):
    id: int
    revision: int
    name: str
    base_url: str
    trusted_private: bool
    is_enabled: bool
    sync_interval_seconds: int
    stale_after_minutes: int
    token_masked: str = "••••••••"
    # disabled, connecting, connected or error
    status: str
    error: str | None
    error_message: str | None
    server_version: str | None
    token_expires_at: datetime | None
    last_attempt_at: datetime | None
    # The last sync in which every import was saved.
    last_success_at: datetime | None
    last_failure_at: datetime | None
    consecutive_failures: int
    # Imports whose latest reading could not be used although T3 is connected.
    failed_imports: int
    # Null until connected: accounts are kept in memory only.
    accounts: list[AccountRead] | None
    bindings: list[BindingRead]


class SyncRead(ConnectionRead):
    # complete, partial (some imports failed), failed (no connection) or
    # unconfirmed (no round ended in time, or it could not be saved)
    outcome: str


class ProbeResult(BaseModel):
    environment_changed: bool = False
    environment_ref: str | None = None
    revision: int | None = None
    server_version: str
    token_expires_at: datetime | None
    accounts: list[AccountRead]


def _crypto() -> CryptoService:
    return CryptoService(settings.encryption_key)


def _bad_request(exc: T3Error) -> HTTPException:
    return HTTPException(status_code=400, detail={"code": exc.code, "message": str(exc)})


def _conflict(code: str, message: str, config_ids: list[int] | None = None) -> HTTPException:
    return HTTPException(status_code=409, detail={"code": code, "message": message, "config_ids": config_ids or []})


def _account_read(account: T3Account, bound: dict[str, int]) -> AccountRead:
    support = SUPPORTED_DRIVERS.get(account.driver)
    return AccountRead(
        instance_id=account.instance_id,
        driver=account.driver,
        name=account.name,
        plan=account.plan,
        hint=account.hint,
        account_ref=account.account_key,
        provider=support.provider if support else None,
        windows=[window.kind for window in account.windows],
        observed_at=datetime.fromtimestamp(account.observed_at, UTC) if account.observed_at else None,
        unsupported_reason=account_support(account),
        config_id=bound.get(account.account_key or ""),
    )


async def _bound_accounts(session: AsyncSession) -> dict[str, int]:
    rows = await session.execute(select(T3Binding.account_key, T3Binding.provider_config_id))
    return {key: config_id for key, config_id in rows.all()}


async def _possible_duplicates(
    session: AsyncSession, provider: str, account_key: str, exclude: int | None = None
) -> list[int]:
    """Other configs of this provider not provably on another account.

    Of the direct integrations only Codex credentials say which account they
    belong to; for the others the honest answer is "might be the same".
    """
    workspace = account_key.partition(":")[2]
    imported = await session.execute(
        select(T3Binding.provider_config_id, T3Binding.account_key)
        .join(ProviderConfig, ProviderConfig.id == T3Binding.provider_config_id)
        .where(ProviderConfig.provider == provider)
        .order_by(T3Binding.provider_config_id)
    )
    result = [
        config_id
        for config_id, other in imported.all()
        if config_id != exclude and may_be_same_account(account_key, other)
    ]
    configs = (
        (
            await session.execute(
                select(ProviderConfig).where(ProviderConfig.provider == provider, ProviderConfig.source != SOURCE)
            )
        )
        .scalars()
        .all()
    )
    for config in configs:
        direct = _codex_workspace(config)
        if config.id != exclude and not (workspace and direct and direct != workspace):
            result.append(config.id)
    return result


def _codex_workspace(config: ProviderConfig) -> str | None:
    """The workspace of a stored direct Codex login, hashed like T3's, when it names one."""
    if config.provider != "codex":
        return None
    crypto = _crypto()
    try:
        account_id = CodexCredentials.from_secret_json(crypto.decrypt(config.encrypted_api_key)).account_id
    except (CryptoError, ValueError):
        return None
    return crypto.t3_account_hash("codex/workspace", account_id) if account_id else None


async def _read(session: AsyncSession, connection: T3Connection) -> ConnectionRead:
    accounts = manager.accounts(connection.id, connection.revision) if connection.is_enabled else None
    server = manager.server(connection.id) if accounts is not None else None
    if not connection.is_enabled:
        state = "disabled"
    elif accounts is not None:
        state = "connected"
    else:
        state = (
            "error"
            if connection.latest_error and not manager.is_connecting(connection.id, connection.revision)
            else "connecting"
        )
    rows = (
        await session.execute(
            select(T3Binding, ProviderConfig)
            .join(ProviderConfig, ProviderConfig.id == T3Binding.provider_config_id)
            .where(T3Binding.connection_id == connection.id)
            .order_by(asc(T3Binding.provider_config_id))
        )
    ).all()
    bindings = []
    for binding, config in rows:
        view = binding_view(binding, connection)
        bindings.append(
            BindingRead(
                config_id=config.id,
                provider=config.provider,
                label=config.label,
                instance_id=binding.instance_id,
                state=view["state"],
                message=view["message"],
                observed_at=view["observed_at"],
                imported_at=view["imported_at"],
                possible_duplicates=await _possible_duplicates(
                    session, config.provider, binding.account_key, config.id
                ),
            )
        )
    bound = await _bound_accounts(session)
    error = connection.latest_error if state == "error" else None
    version = server.version if server else connection.server_version
    return ConnectionRead(
        id=connection.id,
        revision=connection.revision,
        name=connection.name,
        base_url=connection.base_url,
        trusted_private=connection.trusted_private,
        is_enabled=connection.is_enabled,
        sync_interval_seconds=connection.sync_interval_seconds,
        stale_after_minutes=connection.stale_after_minutes,
        status=state,
        error=error,
        error_message=ERROR_MESSAGES.get(error) if error else None,
        server_version=version,
        token_expires_at=as_utc(connection.token_expires_at),
        last_attempt_at=as_utc(connection.last_attempt_at),
        last_success_at=as_utc(connection.last_success_at),
        last_failure_at=as_utc(connection.last_failure_at),
        consecutive_failures=connection.consecutive_failures,
        failed_imports=sum(config.is_enabled and binding.problem in FAILED_PROBLEMS for binding, config in rows),
        accounts=None if accounts is None else [_account_read(account, bound) for account in accounts],
        bindings=bindings,
    )


async def _get(session: AsyncSession, connection_id: int, lock: bool = False) -> T3Connection:
    if lock:
        connection = await lock_connection(session, connection_id)
    else:
        connection = await session.get(T3Connection, connection_id, populate_existing=True)
    if connection is None:
        raise HTTPException(status_code=404, detail="T3 Code connection not found")
    return connection


async def _probe(session: AsyncSession, target: T3Target) -> tuple[ProbeResult, T3Server]:
    """Connect once, read the current state and disconnect."""
    # Do not hold a database connection while waiting for another server.
    bound = await _bound_accounts(session)
    await session.commit()
    try:
        async with open_session(target, _crypto().t3_account_hash) as t3:
            updates = t3.updates()
            try:
                accounts = await anext(updates)
            finally:
                await updates.aclose()
            result = ProbeResult(
                server_version=t3.server.version,
                token_expires_at=t3.server.token_expires_at,
                accounts=[_account_read(account, bound) for account in accounts],
            )
            return result, t3.server
    except T3Error as exc:
        raise _bad_request(exc) from None


def _checked_url(value: str, trusted_private: bool) -> str:
    url = normalize_base_url(value)
    if parse_base_url(url)[0] == "http" and not trusted_private:
        raise T3Error("insecure_transport")
    return url


@router.get("", response_model=list[ConnectionRead])
async def list_connections(session: AsyncSession = Depends(get_session)):
    rows = (await session.execute(select(T3Connection).order_by(asc(T3Connection.id)))).scalars().all()
    return [await _read(session, row) for row in rows]


@router.post("/test", response_model=ProbeResult)
async def test_connection(payload: ConnectionProbe, session: AsyncSession = Depends(get_session)):
    try:
        target = T3Target(
            base_url=_checked_url(payload.base_url, payload.trusted_private),
            token=validate_token(payload.token),
            trusted_private=payload.trusted_private,
        )
    except T3Error as exc:
        raise _bad_request(exc) from None
    result, _ = await _probe(session, target)
    return result


@router.post("", response_model=ConnectionRead, status_code=status.HTTP_201_CREATED)
async def create_connection(payload: ConnectionCreate, session: AsyncSession = Depends(get_session)):
    try:
        connection = T3Connection(
            name=payload.name,
            base_url=_checked_url(payload.base_url, payload.trusted_private),
            encrypted_token=_crypto().encrypt(validate_token(payload.token)),
            trusted_private=payload.trusted_private,
            is_enabled=payload.is_enabled,
            sync_interval_seconds=payload.sync_interval_seconds,
            stale_after_minutes=payload.stale_after_minutes,
        )
    except T3Error as exc:
        raise _bad_request(exc) from None
    session.add(connection)
    await _commit_connection(session)
    await manager.apply(connection.id)
    return await _read(session, await _get(session, connection.id))


async def _commit_connection(session: AsyncSession) -> None:
    try:
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise _conflict("name_in_use", "Another T3 Code connection already has this name.") from None


def _check_revision(connection: T3Connection, revision: int | None) -> None:
    if revision is not None and connection.revision != revision:
        raise _conflict("connection_changed", "The connection changed. Reopen the editor and try again.")


def _candidate_destination(connection: T3Connection, payload: CandidateConnection) -> tuple[str, bool]:
    _check_revision(connection, payload.revision)
    trusted = connection.trusted_private if payload.trusted_private is None else payload.trusted_private
    try:
        return _checked_url(connection.base_url if payload.base_url is None else payload.base_url, trusted), trusted
    except T3Error as exc:
        raise _bad_request(exc) from None


def _candidate(
    connection: T3Connection, payload: CandidateConnection, url: str, trusted: bool, *, preview: bool = False
) -> tuple[T3Target, bool]:
    """Authorize the proposed destination before exposing the token to the client."""
    try:
        token = validate_token(payload.token) if payload.token is not None else None
        try:
            stored = target_for(connection, _crypto()).token
        except T3Error:
            if token is None:
                raise
            stored = None
    except T3Error as exc:
        raise _bad_request(exc) from None

    moved = url != connection.base_url
    replacing = token is not None and token != stored
    https = parse_base_url(url)[0] == "https"
    if moved and parse_base_url(connection.base_url)[0] == "https" and not https:
        raise _conflict("https_downgrade", "An existing HTTPS connection cannot move to HTTP.")
    if replacing and payload.base_url is None:
        raise HTTPException(
            status_code=422,
            detail={"code": "address_required", "message": "Send the address the new token belongs to."},
        )
    if moved and not replacing:
        if not https:
            raise _conflict("reuse_requires_https", "A stored token can only move to a new HTTPS address.")
        if connection.environment_id is None:
            raise _conflict("environment_unverified", "Test the saved address first, or enter a newly issued token.")
        if not payload.confirm_token_reuse or payload.revision is None:
            raise _conflict("confirm_token_reuse", "Authorize sending the stored token to this HTTPS address.")
    allow_other_environment = (
        replacing
        and payload.confirm_environment_change
        and payload.revision is not None
        and (preview or payload.environment_ref is not None)
    )
    expected = None if allow_other_environment else connection.environment_id
    ref = payload.environment_ref if allow_other_environment and not preview else None
    return T3Target(url, token if replacing else stored, trusted, expected, ref), replacing


async def _confirm_bound_accounts(
    session: AsyncSession, connection_id: int, probe: ProbeResult, *, reset: bool
) -> None:
    accounts = {(account.instance_id, account.driver, account.account_ref) for account in probe.accounts}
    bindings = (
        await session.execute(
            select(
                ProviderConfig.id,
                ProviderConfig.usage_revision,
                T3Binding.instance_id,
                T3Binding.driver,
                T3Binding.account_key,
            )
            .join(T3Binding, T3Binding.provider_config_id == ProviderConfig.id)
            .where(T3Binding.connection_id == connection_id)
            .order_by(ProviderConfig.id)
        )
    ).all()
    if any((instance, driver, key) not in accounts for _, _, instance, driver, key in bindings):
        raise _conflict(
            "environment_accounts_changed",
            "This environment cannot verify every bound account. Add it as a separate connection and review its accounts.",
        )
    if reset:
        for config_id, revision, instance, driver, key in bindings:
            config = await _lock_config_for_update(session, config_id)
            binding = await session.get(T3Binding, config_id, populate_existing=True)
            if (
                config is None
                or config.source != SOURCE
                or config.usage_revision != revision
                or binding is None
                or (binding.connection_id, binding.instance_id, binding.driver, binding.account_key)
                != (connection_id, instance, driver, key)
            ):
                raise _conflict("connection_changed", "A provider binding changed during validation. Try again.")
            config.usage_revision += 1
            binding.windows = {}
            binding.reset_credits = None
            binding.observed_at = binding.imported_at = binding.recorded_at = None
            binding.problem = None


@router.patch("/{connection_id}", response_model=ConnectionRead)
async def update_connection(
    connection_id: int, payload: ConnectionUpdate, session: AsyncSession = Depends(get_session)
):
    connection = await _get(session, connection_id, lock=True)
    url, trusted = _candidate_destination(connection, payload)
    if payload.token is not None or url != connection.base_url or trusted != connection.trusted_private:
        target, replacing = _candidate(connection, payload, url, trusted)
        prior_revision, prior_environment = connection.revision, connection.environment_id
        # The existing subscription can continue during the bounded network probe.
        probe, server = await _probe(session, target)
        connection = await _get(session, connection_id, lock=True)
        _check_revision(connection, prior_revision)
        if connection.environment_id not in {prior_environment, server.environment_id}:
            raise _conflict("connection_changed", "The connection identity changed during validation. Try again.")
        if prior_environment is not None and server.environment_id != prior_environment:
            await _confirm_bound_accounts(session, connection_id, probe, reset=True)
            connection.last_success_at = None
        connection.environment_id = server.environment_id
        connection.server_version = server.version
        connection.token_expires_at = server.token_expires_at
        if replacing:
            connection.encrypted_token = _crypto().encrypt(target.token)

    changes = payload.model_dump(
        include={"name", "is_enabled", "sync_interval_seconds", "stale_after_minutes"}, exclude_none=True
    )
    for name, value in changes.items():
        setattr(connection, name, value)
    connection.base_url = url
    connection.trusted_private = trusted
    connection.revision += 1
    await _commit_connection(session)
    await manager.apply(connection_id)
    return await _read(session, await _get(session, connection_id))


@router.delete("/{connection_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_connection(connection_id: int, session: AsyncSession = Depends(get_session)):
    """Forget the server and its token. Imported providers and history remain."""
    result = await session.execute(delete(T3Connection).where(T3Connection.id == connection_id))
    if result.rowcount == 0:
        raise HTTPException(status_code=404, detail="T3 Code connection not found")
    # SQLite deployments may not enable FK actions.
    await session.execute(update(T3Binding).where(T3Binding.connection_id == connection_id).values(connection_id=None))
    await session.commit()
    await manager.apply(connection_id)


@router.post("/{connection_id}/test", response_model=ProbeResult)
async def test_saved_connection(
    connection_id: int, payload: CandidateConnection | None = None, session: AsyncSession = Depends(get_session)
):
    payload = payload or CandidateConnection()
    connection = await _get(session, connection_id)
    url, trusted = _candidate_destination(connection, payload)
    target, replacing = _candidate(connection, payload, url, trusted, preview=True)
    revision, environment = connection.revision, connection.environment_id
    saved_target = (
        not replacing
        and target.base_url == connection.base_url
        and target.trusted_private == connection.trusted_private
    )
    probe, server = await _probe(session, target)
    connection = await _get(session, connection_id, lock=True)
    _check_revision(connection, revision)
    if connection.environment_id not in {environment, server.environment_id}:
        raise _conflict("connection_changed", "The connection identity changed during validation. Try again.")
    if environment is not None and environment != server.environment_id:
        await _confirm_bound_accounts(session, connection_id, probe, reset=False)
        probe.environment_changed = True
        probe.environment_ref = _crypto().t3_account_hash("environment", server.environment_id)
    if saved_target and connection.environment_id is None:
        # Establish identity for a saved connection that has never connected,
        # without importing any quota. Fence a concurrent first subscription.
        connection.environment_id = server.environment_id
        connection.server_version = server.version
        connection.token_expires_at = server.token_expires_at
        connection.revision += 1
        await session.commit()
        await manager.apply(connection_id)
    probe.revision = connection.revision
    return probe


@router.post("/{connection_id}/sync", response_model=SyncRead)
async def sync_connection(connection_id: int, session: AsyncSession = Depends(get_session)):
    """Import what T3 Code holds right now. This does not make T3 refresh it."""
    connection = await _get(session, connection_id)
    if not connection.is_enabled:
        raise _conflict("connection_disabled", "Enable the connection before synchronizing.")
    await session.commit()
    confirmed = await manager.sync_now(connection_id)
    result = await _read(session, await _get(session, connection_id))
    if result.status != "connected":
        outcome = "failed"
    elif not confirmed:
        outcome = "unconfirmed"
    else:
        outcome = "partial" if result.failed_imports else "complete"
    return SyncRead(**result.model_dump(), outcome=outcome)


@router.post("/{connection_id}/bindings", response_model=ProviderConfigRead, status_code=status.HTTP_201_CREATED)
async def bind_account(connection_id: int, payload: BindingCreate, session: AsyncSession = Depends(get_session)):
    """Import an account as a new provider, or switch an existing one to it."""
    if session.bind.dialect.name == "postgresql":
        # One at a time, or two imports could each miss that the other is a
        # possible duplicate. The connection lock below does this on SQLite.
        await session.execute(select(func.pg_advisory_xact_lock(_IMPORT_LOCK)))
    connection = await _get(session, connection_id, lock=True)
    accounts = manager.accounts(connection_id, connection.revision)
    if accounts is None:
        raise _conflict("not_connected", "Enable the connection and wait until it is connected.")
    account = next((item for item in accounts if item.instance_id == payload.instance_id), None)
    if account is None:
        raise HTTPException(status_code=404, detail="T3 Code does not list this account")
    reason = account_support(account)
    if reason is not None:
        raise HTTPException(status_code=422, detail={"code": "unsupported_account", "message": reason})
    if account.account_key != payload.account_ref:
        raise _conflict("account_changed", "The account changed since it was shown. Review it and try again.")

    provider = SUPPORTED_DRIVERS[account.driver].provider
    owner = await session.scalar(
        select(T3Binding.provider_config_id).where(T3Binding.account_key == account.account_key)
    )
    if owner is not None and owner != payload.config_id:
        raise _conflict("already_imported", "This account is already imported as another provider.", [owner])
    if payload.config_id is not None:
        config = await _lock_config_for_update(session, payload.config_id)
        if config is None or config.provider != provider:
            raise HTTPException(status_code=404, detail="No matching provider config found")
        workspace = account.account_key.partition(":")[2]
        stored = _codex_workspace(config)
        if workspace and stored and stored != workspace:
            raise _conflict(
                "different_account",
                "This provider has a direct login for another workspace. Import the account as a new provider.",
            )
        existing = await session.get(T3Binding, config.id, populate_existing=True)
        if (
            existing is not None
            and existing.account_key != account.account_key
            and not payload.confirm_separate_account
        ):
            raise _conflict(
                "confirm_account_switch",
                "Confirm the account change for this provider. Earlier usage history will remain separate.",
            )
    if not payload.confirm_separate_account:
        others = await _possible_duplicates(session, provider, account.account_key, payload.config_id)
        if others:
            raise _conflict(
                "possible_duplicate",
                "This may be the same account as an existing provider. Switch that provider to T3 Code, "
                "or confirm that this is a separate account.",
                others,
            )

    if payload.config_id is not None:
        # The direct credential stays encrypted and unused, for switching back.
        config.source = SOURCE
        config.usage_revision = (config.usage_revision or 1) + 1
        await session.execute(delete(T3Binding).where(T3Binding.provider_config_id == config.id))
    else:
        last = await session.scalar(select(func.max(ProviderConfig.display_order)))
        config = ProviderConfig(
            provider=provider,
            label=await _unique_label(session, provider, (payload.label or "").strip() or "T3 Code"),
            encrypted_api_key=_crypto().encrypt(NO_CREDENTIAL),
            extra={},
            source=SOURCE,
            display_order=0 if last is None else last + 1,
        )
        session.add(config)
    try:
        await session.flush()
        session.add(
            T3Binding(
                provider_config_id=config.id,
                connection_id=connection_id,
                instance_id=account.instance_id,
                driver=account.driver,
                account_key=account.account_key,
                windows={},
            )
        )
        await session.commit()
    except IntegrityError:
        await session.rollback()
        raise _conflict("already_imported", "This account or T3 Code instance is already imported.") from None
    await manager.sync_now(connection_id)
    await session.refresh(config)
    return _config_read(config)


@router.delete("/bindings/{config_id}", response_model=ProviderConfigRead)
async def switch_to_direct(config_id: int, session: AsyncSession = Depends(get_session)):
    """Return a provider to its own integration, keeping earlier history apart."""
    config = await _lock_config_for_update(session, config_id)
    if config is None or config.source != SOURCE:
        raise HTTPException(status_code=404, detail="This provider does not use T3 Code")
    try:
        has_credential = _crypto().decrypt(config.encrypted_api_key) != NO_CREDENTIAL
    except CryptoError:
        has_credential = False
    if not has_credential and config.provider != "claude_code":
        raise _conflict(
            "no_direct_credential",
            "This provider has no direct credential. Connect one to switch, or delete the provider.",
        )
    if config.provider == "claude_code":
        collector = await session.get(ClaudeCodeCollector, config.id, populate_existing=True)
        if collector is not None:
            clear_collector_quota(collector)
    await use_direct_source(session, config)
    await session.commit()
    await session.refresh(config)
    return _config_read(config)
