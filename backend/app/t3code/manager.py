"""Keeps one read subscription per enabled T3 Code connection.

T3 pushes changes over the subscription, so the periodic sync only writes what
is already in memory and sends nothing. Holding the subscription open matters:
opening one makes T3 look up its own editors and network addresses, which can
start small local helpers on that machine.

State lives in this process, like the provider poll lock: the shipped
deployment runs one worker.
"""

from __future__ import annotations

import asyncio
import logging
import random
import time
from collections.abc import Coroutine
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import or_, select, update
from sqlalchemy.exc import InterfaceError, OperationalError
from sqlalchemy.ext.asyncio import async_sessionmaker

from app.core.config import settings
from app.core.crypto import CryptoError, CryptoService
from app.database import engine
from app.models import T3Connection
from app.t3code.client import PERMANENT_ERRORS, T3Account, T3Error, T3Server, T3Target, open_session
from app.t3code.importer import Superseded, import_accounts

BACKOFF_MIN_SECONDS = 30.0
BACKOFF_MAX_SECONDS = 900.0
# A session has to last this long before a later failure counts as a first one.
STABLE_AFTER_SECONDS = 60.0
START_RETRY_SECONDS = 10.0
# Manual reconnects are allowed this often.
MANUAL_RECONNECT_SECONDS = 10.0
# Outlasts every step of a healthy connection attempt.
MANUAL_SYNC_TIMEOUT_SECONDS = 25.0

# How long stopping waits for a database operation to end by itself.
DATABASE_GRACE_SECONDS = 6.0

logger = logging.getLogger(__name__)


async def _whole[T](work: Coroutine[Any, Any, T]) -> T:
    """Await database work without letting a cancellation cut it in half.

    An interrupted SQLite operation can leave its connection closing for ever,
    which then keeps the process from exiting.
    """
    task = asyncio.create_task(work)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await asyncio.wait({task}, timeout=DATABASE_GRACE_SECONDS)
        if not task.done():
            task.cancel()
        elif not task.cancelled():
            task.exception()  # seen; the cancellation is what counts
        raise


def backoff_seconds(failures: int, code: str) -> float:
    """Delay before attempt ``failures + 1``, with jitter that never shortens it below the minimum."""
    if code in PERMANENT_ERRORS:
        return BACKOFF_MAX_SECONDS
    delay = min(BACKOFF_MIN_SECONDS * 2 ** min(max(failures, 1) - 1, 10), BACKOFF_MAX_SECONDS)
    return min(delay * random.uniform(1.0, 1.25), BACKOFF_MAX_SECONDS)


def target_for(connection: T3Connection, crypto: CryptoService) -> T3Target:
    try:
        token = crypto.decrypt(connection.encrypted_token)
    except CryptoError:
        raise T3Error("invalid_token") from None
    return T3Target(
        base_url=connection.base_url,
        token=token,
        trusted_private=connection.trusted_private,
        environment_id=connection.environment_id,
    )


@dataclass
class _Runtime:
    """One supervised connection. ``accounts`` is only set while it is live."""

    connection_id: int
    # Read from the database at the start of every session.
    revision: int = 0
    interval: float = 0.0
    accounts: list[T3Account] | None = None
    server: T3Server | None = None
    # Number of the last round (a sync or a connection attempt) that began, and
    # of the last one that finished. A manual sync waits for a later beginning:
    # a round already under way may have read its data before the request.
    started: int = 0
    finished: int = 0
    # Whether the last round reached the database.
    saved: bool = True
    last_attempt: float = 0.0
    wake: asyncio.Event = field(default_factory=asyncio.Event)
    changed: asyncio.Condition = field(default_factory=asyncio.Condition)
    task: asyncio.Task | None = None
    # Set once this manager has cancelled ``task``. Its ``cancelling()`` would not
    # do: libraries cancel their own host task for a moment while connecting.
    stopping: bool = False

    def cancel(self) -> None:
        if self.task is not None and not self.stopping:
            self.stopping = True
            self.task.cancel()


class T3ConnectionManager:
    def __init__(self) -> None:
        self._runtimes: dict[int, _Runtime] = {}
        self._lock = asyncio.Lock()
        self._active = False
        self._starter: asyncio.Task | None = None

    @staticmethod
    def _sessions() -> async_sessionmaker:
        return async_sessionmaker(engine, expire_on_commit=False)

    def start(self) -> None:
        """Begin supervising enabled connections, without delaying app startup."""
        self._active = True
        self._starter = asyncio.create_task(self._start_enabled())

    async def _start_enabled(self) -> None:
        while True:
            try:
                for connection_id in await _whole(self._enabled_ids()):
                    if connection_id not in self._runtimes:
                        await self.apply(connection_id)
                return
            except Exception as exc:  # noqa: BLE001 - the database may come up later
                logger.error("T3 Code connections not started yet: type=%s", type(exc).__name__)
                await asyncio.sleep(START_RETRY_SECONDS)

    async def _enabled_ids(self) -> list[int]:
        async with self._sessions()() as session:
            query = select(T3Connection.id).where(T3Connection.is_enabled.is_(True))
            return list((await session.execute(query)).scalars())

    async def stop(self) -> None:
        self._active = False
        if self._starter is not None:
            self._starter.cancel()
            await asyncio.gather(self._starter, return_exceptions=True)
            self._starter = None
        async with self._lock:
            # All at once: each may wait for an unresponsive server to close.
            for runtime in self._runtimes.values():
                runtime.cancel()
            for connection_id in list(self._runtimes):
                await self._cancel(connection_id)

    async def _cancel(self, connection_id: int) -> None:
        runtime = self._runtimes.pop(connection_id, None)
        if runtime is None or runtime.task is None:
            return
        runtime.cancel()
        with suppress(asyncio.CancelledError):
            await runtime.task
        async with runtime.changed:
            runtime.started += 1
            runtime.finished = runtime.started
            runtime.changed.notify_all()

    async def apply(self, connection_id: int) -> None:
        """(Re)start a connection. Its task reads the settings, and ends when it is not wanted.

        Reading them there means that a database error is retried like any other.
        """
        async with self._lock:
            if not self._active:
                return
            await self._cancel(connection_id)
            runtime = self._runtimes[connection_id] = _Runtime(connection_id)
            runtime.task = asyncio.create_task(self._supervise(runtime), name=f"t3-connection-{connection_id}")

    def accounts(self, connection_id: int, revision: int | None = None) -> list[T3Account] | None:
        """Accounts on a live connection, or None when it is not connected.

        With ``revision``, also None when they were read under other settings.
        """
        runtime = self._runtimes.get(connection_id)
        if runtime is None or (revision is not None and runtime.revision != revision):
            return None
        return runtime.accounts

    def is_connecting(self, connection_id: int, revision: int) -> bool:
        """Whether the first attempt under the current settings has not ended yet."""
        runtime = self._runtimes.get(connection_id)
        return runtime is not None and (runtime.revision != revision or not runtime.finished)

    def server(self, connection_id: int) -> T3Server | None:
        runtime = self._runtimes.get(connection_id)
        return runtime.server if runtime and runtime.accounts is not None else None

    async def sync_now(self, connection_id: int) -> bool:
        """Run a sync round now and wait for it. Never makes T3 ask a provider.

        Callers that arrive together share one round. Returns whether a round
        ended and was saved; the connection's stored state says how it went.
        """
        runtime = self._runtimes.get(connection_id)
        if runtime is None:
            return False
        wanted = runtime.started + 1
        recent = time.monotonic() - runtime.last_attempt < MANUAL_RECONNECT_SECONDS
        if runtime.accounts is None and recent and runtime.finished:
            if runtime.finished >= runtime.started:
                return False  # just failed; do not hammer the server
            wanted = runtime.started  # an attempt is under way: only await it
        else:
            runtime.wake.set()
        try:
            async with asyncio.timeout(MANUAL_SYNC_TIMEOUT_SECONDS), runtime.changed:
                await runtime.changed.wait_for(lambda: runtime.finished >= wanted)
        except TimeoutError:
            return False
        return runtime.saved and self._runtimes.get(connection_id) is runtime

    async def _finish_round(self, runtime: _Runtime) -> None:
        async with runtime.changed:
            runtime.finished = runtime.started
            runtime.changed.notify_all()

    async def _supervise(self, runtime: _Runtime) -> None:
        failures = 0
        while True:
            began = runtime.last_attempt = time.monotonic()
            runtime.wake.clear()
            runtime.started += 1
            try:
                wanted = await self._run_session(runtime)
                runtime.accounts = None
                if wanted:
                    continue  # the settings changed
                if self._runtimes.get(runtime.connection_id) is runtime:
                    del self._runtimes[runtime.connection_id]
                await self._finish_round(runtime)
                return
            except asyncio.CancelledError:
                runtime.accounts = None
                raise
            except T3Error as exc:
                code = exc.code
            except Exception as exc:  # noqa: BLE001 - the text may contain upstream data
                logger.error("T3 Code connection %s failed: type=%s", runtime.connection_id, type(exc).__name__)
                code = "internal_error"
            runtime.accounts = None
            failures = 1 if time.monotonic() - began >= STABLE_AFTER_SECONDS else failures + 1
            logger.warning("T3 Code connection %s: %s", runtime.connection_id, code)
            try:
                await _whole(self._record_failure(runtime, code))
                runtime.saved = True
            except Exception as exc:  # noqa: BLE001 - keep retrying through a database outage
                runtime.saved = False
                logger.error("T3 Code connection %s: status not saved (%s)", runtime.connection_id, type(exc).__name__)
            await self._finish_round(runtime)
            with suppress(TimeoutError):
                await asyncio.wait_for(runtime.wake.wait(), backoff_seconds(failures, code))

    async def _load(self, connection_id: int) -> T3Connection | None:
        async with self._sessions()() as session:
            return await session.get(T3Connection, connection_id)

    async def _run_session(self, runtime: _Runtime) -> bool:
        """Follow T3 until the settings change (True) or the connection is not wanted (False)."""
        crypto = CryptoService(settings.encryption_key)
        connection = await _whole(self._load(runtime.connection_id))
        if connection is None or not connection.is_enabled:
            return False
        runtime.revision, runtime.interval = connection.revision, float(connection.sync_interval_seconds)
        async with open_session(target_for(connection, crypto), crypto.t3_account_hash) as t3:
            # Pin before exposing accounts or writing a reading. A successful
            # concurrent test may have established another identity.
            if connection.environment_id is None:
                async with self._sessions()() as session:
                    result = await session.execute(
                        update(T3Connection)
                        .where(
                            T3Connection.id == connection.id,
                            T3Connection.revision == runtime.revision,
                            or_(
                                T3Connection.environment_id.is_(None),
                                T3Connection.environment_id == t3.server.environment_id,
                            ),
                        )
                        .values(environment_id=t3.server.environment_id, updated_at=T3Connection.updated_at)
                    )
                    await session.commit()
                if result.rowcount != 1:
                    return True
            runtime.server = t3.server
            ready = asyncio.Event()

            async def read() -> None:
                async for accounts in t3.updates():
                    runtime.accounts = accounts
                    ready.set()

            reader = asyncio.create_task(read())
            helpers = [reader, asyncio.create_task(ready.wait())]
            try:
                await asyncio.wait(helpers, return_when=asyncio.FIRST_COMPLETED)
                while not reader.done():
                    runtime.wake.clear()
                    runtime.started += 1
                    try:
                        if not await _whole(self._sync(runtime, t3.server)):
                            return True
                        runtime.saved = True
                    except (OperationalError, InterfaceError) as exc:
                        # Not T3's fault, so keep the subscription; the next round tries again.
                        runtime.saved = False
                        logger.error("T3 Code connection %s not saved: %s", runtime.connection_id, type(exc).__name__)
                    await self._finish_round(runtime)
                    helpers.append(asyncio.create_task(runtime.wake.wait()))
                    await asyncio.wait(
                        {reader, helpers[-1]}, timeout=runtime.interval, return_when=asyncio.FIRST_COMPLETED
                    )
                    helpers.pop().cancel()
                await reader  # raises why the subscription ended
            finally:
                for task in helpers:
                    task.cancel()
                await asyncio.gather(*helpers, return_exceptions=True)
        raise T3Error("connection_lost")

    async def _sync(self, runtime: _Runtime, server: T3Server) -> bool:
        async with self._sessions()() as session:
            try:
                failed = await import_accounts(session, runtime.connection_id, runtime.revision, runtime.accounts or [])
            except Superseded:
                return False
            now = datetime.now(UTC)
            result = await session.execute(
                update(T3Connection)
                .where(T3Connection.id == runtime.connection_id, T3Connection.revision == runtime.revision)
                .values(
                    last_attempt_at=now,
                    # Success means that every reading was saved.
                    last_success_at=T3Connection.last_success_at if failed else now,
                    latest_error=None,
                    consecutive_failures=0,
                    environment_id=server.environment_id,
                    server_version=server.version,
                    token_expires_at=server.token_expires_at,
                    updated_at=T3Connection.updated_at,
                )
            )
            await session.commit()
        return result.rowcount == 1

    async def _record_failure(self, runtime: _Runtime, code: str) -> None:
        now = datetime.now(UTC)
        async with self._sessions()() as session:
            await session.execute(
                update(T3Connection)
                .where(T3Connection.id == runtime.connection_id, T3Connection.revision == runtime.revision)
                .values(
                    last_attempt_at=now,
                    last_failure_at=now,
                    latest_error=code,
                    consecutive_failures=T3Connection.consecutive_failures + 1,
                    updated_at=T3Connection.updated_at,
                )
            )
            await session.commit()


manager = T3ConnectionManager()
