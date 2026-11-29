"""Durable, per-config single flight for Codex's rotating refresh tokens."""

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker

from app.core.crypto import CryptoService
from app.models import ProviderConfig
from app.providers.codex import REFRESH_LEAD, CodexAdapter, CodexCredentials, CodexRefreshError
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

    async def _replace(self, expected: str, encrypted: str, *, claim: bool = False) -> bool:
        # CAS acquires the database's write lock on PostgreSQL and SQLite. It
        # matches the exact credential version (including a unique encrypted
        # claim), not a timestamp or a process-local lock.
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
        async with self.sessions.begin() as session:
            result = await session.execute(stmt)
        return result.rowcount == 1

    async def resolve(self, observed: CodexCredentials, force: bool) -> CodexCredentials:
        # Wait only for a live claimant. Expiry of the wait deadline NEVER
        # permits another exchange: a dead worker may have rotated the token.
        deadline = asyncio.get_running_loop().time() + self.adapter.timeout + 5
        while True:
            encrypted, latest = await self._load()
            now = datetime.now(UTC)
            changed = (latest.access_token, latest.last_refresh_at) != (observed.access_token, observed.last_refresh_at)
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
        claim = self.crypto.encrypt(pending.to_secret_json())
        if not await self._replace(encrypted, claim, claim=True):
            return None
        try:
            refreshed = await self.adapter.exchange_credentials(credentials)
        except CodexRefreshError as error:
            state = "rejected" if error.terminal else "uncertain" if error.outcome_unknown else error.category
            failed = replace(
                credentials,
                refresh_state=state,
                retry_at=datetime.now(UTC) + error.retry_delay
                if not (error.terminal or error.outcome_unknown)
                else None,
            )
            await self._replace(claim, self.crypto.encrypt(failed.to_secret_json()))
            raise
        # A replacement credential (PATCH or OAuth reauthorization) wins. A
        # metadata-only revision change doesn't discard an already rotated token.
        if not await self._replace(claim, self.crypto.encrypt(refreshed.to_secret_json())):
            return None
        return refreshed
