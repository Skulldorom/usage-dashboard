"""Durable, per-config single flight for Codex's rotating refresh tokens."""

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker

from app.core.crypto import CryptoService
from app.models import CodexRefreshOwnership, ProviderConfig
from app.providers.codex import (
    NONRETRYABLE_REFRESH_BACKOFF,
    REACTIVE_RECOVERY_COOLDOWN,
    REFRESH_LEAD,
    CodexAdapter,
    CodexCredentials,
    CodexRefreshError,
)
from app.providers.codex_ownership import CodexOwnershipConflict, assign_codex_refresh
from app.providers.errors import ACCOUNT_ACCESS, AUTHENTICATION, CONFIGURATION, ProviderError, TIMEOUT, UPSTREAM_HTTP


class CodexLifecycle:
    def __init__(
        self,
        engine: AsyncEngine,
        crypto: CryptoService,
        config_id: int,
        revision: int,
        adapter: CodexAdapter,
        lead: timedelta = REFRESH_LEAD,
        *,
        allow_disabled: bool = False,
    ):
        self.sessions = async_sessionmaker(engine)
        self.crypto = crypto
        self.config_id = config_id
        self.revision = revision
        self.adapter = adapter
        self.lead = lead
        self.allow_disabled = allow_disabled

    async def _load(self) -> tuple[str, CodexCredentials]:
        async with self.sessions() as session:
            stmt = select(ProviderConfig.encrypted_api_key, ProviderConfig.extra).where(
                ProviderConfig.id == self.config_id,
                ProviderConfig.provider == "codex",
                ProviderConfig.usage_revision == self.revision,
            )
            if not self.allow_disabled:
                stmt = stmt.where(ProviderConfig.is_enabled.is_(True))
            row = (await session.execute(stmt)).one_or_none()
        if row is None:
            raise ProviderError(
                category=CONFIGURATION, message="Codex configuration changed; retry", stage="oauth_refresh"
            )
        return row[0], CodexCredentials.from_secret_json(self.crypto.decrypt(row[0]), row[1])

    async def _replace(
        self, expected: str, credentials: CodexCredentials, *, claim: bool = False, rotate: bool = False
    ) -> str | None:
        # CAS acquires the database's write lock on PostgreSQL and SQLite. It
        # matches the exact credential version (including a unique encrypted
        # claim), not a timestamp or a process-local lock.
        encrypted = self.crypto.encrypt(credentials.to_secret_json())
        stmt = (
            update(ProviderConfig)
            .where(
                ProviderConfig.id == self.config_id,
                ProviderConfig.provider == "codex",
                ProviderConfig.encrypted_api_key == expected,
            )
            .values(encrypted_api_key=encrypted)
        )
        if claim:
            stmt = stmt.where(ProviderConfig.usage_revision == self.revision)
            if not self.allow_disabled:
                stmt = stmt.where(ProviderConfig.is_enabled.is_(True))
        fingerprint = self.crypto.codex_refresh_fingerprint(credentials.refresh_token)
        try:
            async with self.sessions.begin() as session:
                result = await session.execute(stmt)
                if result.rowcount != 1:
                    return None
                if claim:
                    # The CAS has locked the config. Missing or quarantined
                    # ownership must never authorize an OAuth exchange.
                    owner = await session.get(CodexRefreshOwnership, fingerprint)
                    if owner is None or owner.config_id != self.config_id:
                        raise CodexOwnershipConflict
                if rotate:
                    await assign_codex_refresh(session, self.config_id, fingerprint)
        except SQLAlchemyError:
            raise ProviderError(
                category=UPSTREAM_HTTP, message="Could not store Codex credentials", stage="oauth_refresh"
            ) from None
        return encrypted

    async def record_usage_success(self, used: CodexCredentials) -> None:
        try:
            encrypted, latest = await self._load()
            if latest != used or latest.refresh_blocked:
                return
            await self._replace(encrypted, replace(latest, recovery_not_before=None, refresh_state=None, retry_at=None))
        except (ProviderError, SQLAlchemyError):
            # A concurrent edit or DB failure must not discard valid usage.
            pass

    async def resolve(self, observed: CodexCredentials, force: bool) -> CodexCredentials:
        # Wait only for a live claimant. Expiry of the wait deadline NEVER
        # permits another exchange: a dead worker may have rotated the token.
        deadline = asyncio.get_running_loop().time() + self.adapter.timeout + 5
        while True:
            encrypted, latest = await self._load()
            now = datetime.now(UTC)
            changed = (latest.access_token, latest.last_refresh_at) != (observed.access_token, observed.last_refresh_at)
            expired = (
                latest.expires_at is not None
                and latest.expires_at <= now
                and (latest.last_refresh_at is None or latest.expires_at > latest.last_refresh_at)
            )
            cooling_down = latest.recovery_not_before is not None and latest.recovery_not_before > now
            if cooling_down and not expired:
                return latest
            due = (force and not changed) or (not force and latest.needs_refresh(now, self.lead))
            if not due:
                return latest
            if latest.refresh_state == "pending" and latest.retry_at and now < latest.retry_at:
                if asyncio.get_running_loop().time() >= deadline:
                    raise ProviderError(
                        category=TIMEOUT,
                        message="Codex OAuth refresh is still in progress",
                        stage="oauth_refresh",
                        retryable=True,
                    )
                await asyncio.sleep(0.1)
                continue
            if latest.refresh_blocked:
                rejected = latest.refresh_state == "rejected"
                raise ProviderError(
                    category=AUTHENTICATION if rejected else UPSTREAM_HTTP,
                    message=(
                        "Codex refresh token rejected; reconnect the provider"
                        if rejected
                        else "Codex OAuth refresh outcome is unknown; reconnect before attempting another refresh"
                    ),
                    stage="oauth_refresh",
                    retryable=False,
                )
            if latest.retry_at and now < latest.retry_at:
                if not force and not expired and latest.refresh_state in {ACCOUNT_ACCESS, CONFIGURATION}:
                    # A still-valid access token can prove recovery without
                    # making another exchange during the pause.
                    return latest
                raise ProviderError(
                    category=latest.refresh_state or UPSTREAM_HTTP,
                    message="Codex OAuth refresh is temporarily paused after an upstream failure",
                    stage="oauth_refresh",
                    retryable=latest.refresh_state not in {ACCOUNT_ACCESS, CONFIGURATION},
                )

            # Shield the claim, exchange and final commit as a unit. If the
            # process dies instead, the committed pending marker prevents reuse.
            task = asyncio.create_task(self._claim_and_exchange(encrypted, latest))
            try:
                refreshed = await asyncio.shield(task)
            except asyncio.CancelledError:
                try:
                    await task
                except Exception:
                    pass
                raise
            if refreshed is not None:
                return refreshed
            if asyncio.get_running_loop().time() >= deadline:
                raise ProviderError(
                    category=TIMEOUT,
                    message="Codex configuration is busy; retry",
                    stage="oauth_refresh",
                    retryable=True,
                )

    async def _claim_and_exchange(self, encrypted: str, credentials: CodexCredentials) -> CodexCredentials | None:
        pending = replace(
            credentials,
            refresh_state="pending",
            retry_at=datetime.now(UTC) + timedelta(seconds=self.adapter.timeout + 5),
        )
        try:
            claim = await self._replace(encrypted, pending, claim=True)
        except CodexOwnershipConflict:
            raise ProviderError(
                category=CONFIGURATION,
                message="Codex refresh credential is not uniquely owned; reconnect with a new OAuth credential",
                stage="oauth_refresh",
                retryable=False,
            ) from None
        if claim is None:
            return None
        try:
            refreshed = await self.adapter.exchange_credentials(credentials)
        except CodexRefreshError as error:
            state = "rejected" if error.terminal else "uncertain" if error.outcome_unknown else error.category
            failed = replace(
                credentials,
                refresh_state=state,
                retry_at=datetime.now(UTC) + (error.retry_delay if error.retryable else NONRETRYABLE_REFRESH_BACKOFF)
                if not (error.terminal or error.outcome_unknown)
                else None,
            )
            await self._replace(claim, failed)
            raise
        # A replacement credential (PATCH or OAuth reauthorization) wins. A
        # metadata-only revision change doesn't discard an already rotated token.
        refreshed = replace(refreshed, recovery_not_before=datetime.now(UTC) + REACTIVE_RECOVERY_COOLDOWN)
        try:
            if not await self._replace(claim, refreshed, rotate=True):
                return None
        except CodexOwnershipConflict:
            # The old token may already have been consumed. Do not adopt another
            # config's credential or remove the durable replay fence.
            await self._replace(claim, replace(credentials, refresh_state="uncertain", retry_at=None))
            raise ProviderError(
                category=CONFIGURATION,
                message="Codex refresh returned an unavailable credential; reconnect the provider",
                stage="oauth_refresh",
                retryable=False,
            ) from None
        return refreshed
