"""Turn T3 Code readings into normal provider usage, without improving on them.

T3 stamps a whole reading with one time, even when only one window moved, so
that time is an upper bound on freshness. It is stored as the observation time
and never replaced by the time of the import: copying a reading again does not
make it newer.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, update
from sqlalchemy.exc import InterfaceError, OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.quota_format import quota_left_text
from app.models import ProviderConfig, T3Binding, T3Connection, UsageSnapshot
from app.providers.base import Metric
from app.t3code.client import (
    CREDENTIAL_LOGIN,
    ERROR_MESSAGES,
    MAX_WINDOWS,
    PERMANENT_ERRORS,
    T3Account,
    T3Window,
)

SOURCE = "t3_code"
DIRECT = "direct"
# Stored in the NOT NULL credential column of providers that have none.
NO_CREDENTIAL = "t3-code-managed"

MAX_CLOCK_SKEW = timedelta(minutes=5)
# History gets a point when usage moves by a percent, a window restarts, or this
# much time has passed, instead of one per sync.
HISTORY_STEP_PERCENT = 1.0
HISTORY_INTERVAL = timedelta(minutes=60)
# Reset times closer than this describe the same window.
SAME_WINDOW_SECONDS = 60
# How long a window without a reset time is kept after T3 stops reporting it.
FORGET_AFTER = timedelta(hours=24)

# Problems with T3's answer or with saving it, as opposed to T3 having no answer.
FAILED_PROBLEMS = frozenset({"invalid_data", "clock_skew", "import_failed"})
# Problems that need the admin to import the account again.
_UNCONFIRMED_PROBLEMS = frozenset({"workspace_unconfirmed", "credential_changed"})

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class DriverSupport:
    provider: str
    # dashboard window -> title, in display order
    titles: dict[str, str]
    # Whether the provider's direct adapter also reports the used percentage.
    used_metric: bool
    # Whether T3 Code reports this driver's banked manual resets
    # (``usageLimits.resetCredits``); traced in both audited versions.
    reset_credits: bool = False


SUPPORTED_DRIVERS: dict[str, DriverSupport] = {
    "codex": DriverSupport(
        "codex",
        {"session": "session", "weekly": "weekly", "monthly": "monthly", "credit_limit": "monthly credit limit"},
        used_metric=False,
        reset_credits=True,
    ),
    "opencode": DriverSupport(
        "opencode-go", {"five_hour": "5-hour", "weekly": "weekly", "monthly": "monthly"}, used_metric=True
    ),
    "claudeAgent": DriverSupport(
        "claude_code", {"five_hour": "5-hour", "weekly": "weekly"}, used_metric=True, reset_credits=True
    ),
}

# Provider-specific restrictions may apply to otherwise supported accounts.
POLICY_BLOCKED: dict[str, str] = {}

_CLAUDE_MODEL_WINDOW = re.compile(r"seven_day_[a-z0-9_]*[a-z0-9][a-z0-9_]*")

_FIXED_WINDOWS = {
    "opencode": {"go_rolling": "five_hour", "go_weekly": "weekly", "go_monthly": "monthly"},
    "claudeAgent": {"five_hour": "five_hour", "seven_day": "weekly"},
}


def _has_damaged_window(account: T3Account) -> bool:
    """Whether a window the dashboard shows was sent with unusable values."""
    known = {"primary", "secondary", "individual"} if account.driver == "codex" else _FIXED_WINDOWS[account.driver]
    damaged = set(account.damaged)
    if account.driver == "claudeAgent":
        damaged.update(window.id for window in account.windows if map_window(account.driver, window) is None)
        return any(window_id in known or _CLAUDE_MODEL_WINDOW.fullmatch(window_id) for window_id in damaged)
    return any(window_id in known for window_id in damaged)


def map_window(driver: str, window: T3Window) -> str | None:
    """Dashboard name for a T3 window, or None when it has no counterpart."""
    if driver == "codex":
        if window.id == "individual":
            return "credit_limit"
        # primary/secondary are positions; what they measure is in ``kind``.
        if window.id in {"primary", "secondary"} and window.kind in {"session", "weekly", "monthly"}:
            return window.kind
        return None
    if driver == "claudeAgent":
        if window.kind == "weekly" and _CLAUDE_MODEL_WINDOW.fullmatch(window.id):
            return window.id
        if window.kind != {"five_hour": "session", "seven_day": "weekly"}.get(window.id):
            return None
    return _FIXED_WINDOWS.get(driver, {}).get(window.id)


def _claude_model_title(name: str) -> str:
    model = name.removeprefix("seven_day_").replace("_", " ").strip().title()
    return f"weekly ({model})"


def _window_titles(driver: str, windows: dict[str, dict]) -> dict[str, str]:
    titles = SUPPORTED_DRIVERS[driver].titles
    if driver != "claudeAgent":
        return titles
    return titles | {name: _claude_model_title(name) for name in windows if _CLAUDE_MODEL_WINDOW.fullmatch(name)}


def account_support(account: T3Account) -> str | None:
    """Why an account cannot be bound, or None when it can."""
    if account.driver not in SUPPORTED_DRIVERS:
        return "The dashboard has no matching provider for this account."
    if account.driver in POLICY_BLOCKED:
        return POLICY_BLOCKED[account.driver]
    if account.account_key is None:
        return "T3 Code does not report which account this is, so it cannot be bound safely."
    if not any(map_window(account.driver, window) for window in account.windows):
        return "T3 Code has no quota windows for this account yet."
    return None


def as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)


def _iso(value: float | None) -> str | None:
    return None if value is None else datetime.fromtimestamp(value, UTC).isoformat()


def may_be_same_account(one: str, other: str) -> bool:
    """Whether two account keys of one driver could describe the same account.

    Two workspaces, or two email addresses, are two accounts. Two credentials
    are not: one account can have several API keys.
    """
    login, _, workspace = one.partition(":")
    other_login, _, other_workspace = other.partition(":")
    if workspace and other_workspace and workspace != other_workspace:
        return False
    return login == other_login or CREDENTIAL_LOGIN in {login[:2], other_login[:2]}


def same_account(bound: str, seen: str | None) -> str | None:
    """Return a problem code unless ``seen`` is provably the bound account."""
    if seen is None:
        return "identity_unavailable"
    if bound == seen:
        return None
    login, _, workspace = bound.partition(":")
    seen_login, _, seen_workspace = seen.partition(":")
    if login != seen_login and may_be_same_account(bound, seen):
        return "credential_changed"
    if login == seen_login and workspace and not seen_workspace:
        # T3 can omit the workspace on some checks. That is not a switch, but it
        # is not proof of the right workspace either.
        return "identity_unavailable"
    if login == seen_login and seen_workspace and not workspace:
        # The same login, but nothing says this is the workspace that was bound.
        return "workspace_unconfirmed"
    return "account_changed"


def merge_windows(current: dict[str, dict], account: T3Account) -> dict[str, dict]:
    """Apply a newer reading window by window.

    A window missing from the reading keeps its old value *and its old time*, so
    it ages on its own instead of borrowing freshness from its siblings. It is
    forgotten once it can no longer say anything, for example after a plan change.
    """
    reported = {map_window(account.driver, window) for window in account.windows}
    merged = {
        name: window
        for name, window in current.items()
        if name in reported
        or (window["resets_at"] or window["observed_at"] + FORGET_AFTER.total_seconds()) > account.observed_at
    }
    seen: set[str] = set()
    for window in account.windows:
        name = map_window(account.driver, window)
        if name is None or name in seen:
            continue
        seen.add(name)
        old = merged.get(name)
        moved = old is None or old["used"] != window.used or old["resets_at"] != window.resets_at
        merged[name] = {
            "used": window.used,
            "resets_at": window.resets_at,
            "observed_at": account.observed_at,
            "changed_at": account.observed_at if moved else old["changed_at"],
            "recorded": old["recorded"] if old else None,
            # Optional, so readings stored before it existed stay comparable.
            **({"duration": window.duration} if window.duration else {}),
        }
    if account.driver == "claudeAgent":
        # Bound retained model buckets as well as each incoming snapshot.
        newest = sorted(
            merged,
            key=lambda name: (name in SUPPORTED_DRIVERS[account.driver].titles, merged[name]["observed_at"]),
            reverse=True,
        )
        return {name: merged[name] for name in newest[:MAX_WINDOWS]}
    return merged


def _new_window(recorded: list | None, window: dict) -> bool:
    if recorded is None:
        return True
    before, after = recorded[1], window["resets_at"]
    if before is None or after is None:
        return before is not after
    return abs(before - after) > SAME_WINDOW_SECONDS


def needs_history(windows: dict[str, dict], observed: float, recorded_at: datetime | None) -> bool:
    """Whether a reading adds something the history does not already show."""
    current = [window for window in windows.values() if window["observed_at"] == observed]
    if recorded_at is None or observed - as_utc(recorded_at).timestamp() >= HISTORY_INTERVAL.total_seconds():
        return bool(current)
    # Newly named model buckets join the next standard or hourly snapshot.
    # Identifier churn alone cannot trigger a fresh snapshot every sync.
    current = [
        window
        for name, window in windows.items()
        if window["observed_at"] == observed
        and (window["recorded"] is not None or not _CLAUDE_MODEL_WINDOW.fullmatch(name))
    ]
    return any(
        _new_window(window["recorded"], window)
        or abs(window["used"] - window["recorded"][0]) >= HISTORY_STEP_PERCENT
        or (window["used"] >= 100 > window["recorded"][0])
        for window in current
    )


def window_metrics(driver: str, windows: dict[str, dict], at: float) -> list[Metric]:
    """Metrics for windows still open at ``at``. A window that reset yields none."""
    support = SUPPORTED_DRIVERS[driver]
    metrics: list[Metric] = []
    for name in _window_titles(driver, windows):
        window = windows.get(name)
        if window is None or (window["resets_at"] is not None and window["resets_at"] <= at):
            continue
        metrics.append(Metric(f"{name}_remaining_percent", round(100 - window["used"], 4), "%", 100))
        if support.used_metric:
            metrics.append(Metric(f"{name}_used_percent", window["used"], "%", 100))
        if window["resets_at"] is not None:
            metrics.append(Metric(f"{name}_reset_at", _iso(window["resets_at"])))
    return metrics


def window_summary(driver: str, windows: dict[str, dict], at: float) -> str:
    return ", ".join(
        f"{round(100 - windows[name]['used'], 1):g}% of {title} allowance left"
        for name, title in _window_titles(driver, windows).items()
        if name in windows and (windows[name]["resets_at"] is None or windows[name]["resets_at"] > at)
    )


# The metric shared with the direct Codex adapter. A balance, not usage.
RESET_CREDITS_METRIC = "reset_credits_available"


def apply_credits(binding: T3Binding, account: T3Account) -> None:
    """Keep the reset credits of an accepted reading, and nothing older.

    Called only once the reading is known to be the bound account's and not
    older than the last one. A reading without credits (or with credits that
    could not be read) clears them: T3 leaves them out when it does not know,
    so an earlier count is not carried forward as if it still held.
    """
    credits = account.reset_credits if SUPPORTED_DRIVERS[binding.driver].reset_credits else None
    binding.reset_credits = (
        None
        if credits is None
        else {"available": credits.available, "expires_at": credits.expires_at, "observed_at": account.observed_at}
    )


def apply_reading(binding: T3Binding, account: T3Account | None, now: datetime) -> bool:
    """Update a binding from T3's current state. Returns whether to add history."""
    if account is None:
        binding.problem = "instance_missing"
        return False
    if account.driver != binding.driver:
        binding.problem = "account_changed"
        return False
    problem = same_account(binding.account_key, account.account_key)
    if problem == "identity_unavailable" and account.unavailable is not None:
        # Some drivers identify the account only together with its quota.
        problem = account.unavailable
    if problem is not None:
        binding.problem = problem
        return False
    if account.unavailable is not None:
        binding.problem = account.unavailable
        return False
    if account.observed_at is None:
        binding.problem = "invalid_data"
        return False
    if account.observed_at > (now + MAX_CLOCK_SKEW).timestamp():
        binding.problem = "clock_skew"
        return False
    if not any(map_window(account.driver, window) for window in account.windows):
        binding.problem = "invalid_data" if _has_damaged_window(account) else "no_data"
        return False
    # The intact windows are still used; the damaged one keeps its last value.
    binding.problem = "invalid_data" if _has_damaged_window(account) else None
    previous = as_utc(binding.observed_at)
    # Microsecond storage would otherwise make an equal time look newer.
    if previous is not None and account.observed_at < previous.timestamp() - 0.001:
        return False  # an older reading arriving late
    apply_credits(binding, account)
    windows = merge_windows(binding.windows or {}, account)
    if windows == binding.windows:
        return False
    # T3 can revise a reading under its old time. History is ordered by time, so
    # it takes the revised values with the next reading.
    newer = previous is None or account.observed_at > previous.timestamp() + 0.001
    record = newer and needs_history(windows, account.observed_at, binding.recorded_at)
    observed = datetime.fromtimestamp(account.observed_at, UTC)
    if record:
        for name, window in windows.items():
            if window["observed_at"] == account.observed_at:
                windows[name] = {**window, "recorded": [window["used"], window["resets_at"]]}
        binding.recorded_at = observed
    binding.windows = windows
    binding.observed_at = observed
    binding.imported_at = now
    return record


async def lock_connection(session: AsyncSession, connection_id: int) -> T3Connection | None:
    """Load a connection so that nothing can change it before this transaction ends.

    Always taken before a provider config's lock.
    """
    if session.bind.dialect.name == "sqlite":
        # SQLite ignores FOR UPDATE; a write takes its database-wide lock.
        await session.execute(
            update(T3Connection).where(T3Connection.id == connection_id).values(updated_at=T3Connection.updated_at)
        )
    return await session.get(T3Connection, connection_id, with_for_update=True, populate_existing=True)


class Superseded(Exception):
    """The connection was changed, disabled or removed since its settings were read."""


async def import_accounts(
    session: AsyncSession, connection_id: int, revision: int, accounts: list[T3Account], now: datetime | None = None
) -> int:
    """Write the current readings of all bound accounts; return how many could not be used.

    Raises ``Superseded``, having written nothing more, when the settings changed.
    """
    now = now or datetime.now(UTC)
    by_instance = {account.instance_id: account for account in accounts}
    bound = (
        await session.execute(
            select(ProviderConfig.id, ProviderConfig.usage_revision)
            .join(T3Binding, T3Binding.provider_config_id == ProviderConfig.id)
            .where(T3Binding.connection_id == connection_id)
            .order_by(ProviderConfig.id)
        )
    ).all()
    await session.commit()
    failed = 0
    for config_id, usage_revision in bound:
        # Identifies the binding: replacing one always starts a new usage revision.
        key = (connection_id, revision, config_id, usage_revision)
        try:
            usable = await _import_one(session, key, by_instance, now)
        except (Superseded, OperationalError, InterfaceError):
            raise  # these concern every account
        except Exception as exc:  # noqa: BLE001 - one account must not hold back the others
            logger.error("T3 Code import for provider %s failed: type=%s", config_id, type(exc).__name__)
            await session.rollback()
            usable = await _mark_failed(session, key)
        failed += not usable
    return failed


async def _lock_binding(
    session: AsyncSession, key: tuple[int, int, int, int]
) -> tuple[ProviderConfig, T3Binding] | None:
    """Lock and return a binding that may be written, or None when it was replaced or is off."""
    # Imported here because the routes module itself depends on this one.
    from app.api.routes import _lock_config_for_update

    connection_id, revision, config_id, usage_revision = key
    connection = await lock_connection(session, connection_id)
    if connection is None or connection.revision != revision or not connection.is_enabled:
        await session.rollback()
        raise Superseded
    config = await _lock_config_for_update(session, config_id)
    binding = await session.get(T3Binding, config_id, populate_existing=True)
    if (
        config is None
        or binding is None
        or binding.connection_id != connection_id
        or config.source != SOURCE
        or config.usage_revision != usage_revision
        or not config.is_enabled
        or binding.driver in POLICY_BLOCKED
    ):
        await session.rollback()
        return None
    return config, binding


async def _mark_failed(session: AsyncSession, key: tuple[int, int, int, int]) -> bool:
    """Record a failed import, unless the binding was replaced meanwhile."""
    locked = await _lock_binding(session, key)
    if locked is None:
        return True
    locked[1].problem = "import_failed"
    await session.commit()
    return False


async def _import_one(
    session: AsyncSession, key: tuple[int, int, int, int], by_instance: dict[str, T3Account], now: datetime
) -> bool:
    """Write one bound account. Returns False when its reading could not be used."""
    from app.api.routes import _ingest_observations

    locked = await _lock_binding(session, key)
    if locked is None:
        return True
    config, binding = locked
    account = by_instance.get(binding.instance_id)
    if not apply_reading(binding, account, now):
        usable = binding.problem not in FAILED_PROBLEMS
        await session.commit()
        return usable
    observed = account.observed_at
    fresh = {name: item for name, item in binding.windows.items() if item["observed_at"] == observed}
    snapshot = UsageSnapshot(
        provider_config_id=config.id,
        provider=config.provider,
        config_revision=config.usage_revision,
        status="healthy",
        summary=window_summary(binding.driver, fresh, observed)[:255] or "Quota window reset",
        metrics=[asdict(metric) for metric in window_metrics(binding.driver, fresh, observed)],
        raw={"source": SOURCE, "imported_at": now.isoformat()},
        checked_at=binding.observed_at,
    )
    if snapshot.metrics:
        session.add(snapshot)
        await session.flush()
        # Compare like with like: SQLite returns stored times without a zone.
        await session.refresh(snapshot)
        await _ingest_observations(session, config, snapshot, [])
    usable = binding.problem not in FAILED_PROBLEMS
    await session.commit()
    return usable


# --- What may honestly be shown now -------------------------------------------

CURRENT = "current"
STALE = "stale"
EXPIRED = "expired"
UNAVAILABLE = "unavailable"

# state -> (snapshot status, health status)
_STATE_STATUS = {
    CURRENT: ("healthy", "healthy"),
    STALE: ("stale", "stale"),
    "partly_stale": ("partly stale", "stale"),
    EXPIRED: ("expired", "stale"),
    "offline": ("offline", "stale"),
    "paused": ("paused", "stale"),
    "awaiting": ("waiting", "never_connected"),
    # The last reading is kept while its windows last; see ``health_for_view``.
    "unavailable": ("unavailable", "stale"),
    "failed": ("import failed", "stale"),
    "account_changed": ("account changed", "error"),
    "unconfirmed": ("account unconfirmed", "error"),
    "disconnected": ("disconnected", "error"),
}
_STATE_MESSAGE = {
    CURRENT: None,
    STALE: "Stale: T3 Code has not updated this quota recently",
    "partly_stale": "Some quota windows have reset or are out of date",
    EXPIRED: "Quota window reset; waiting for a new reading from T3 Code",
    "paused": "The T3 Code connection is disabled; showing the last known usage",
    "awaiting": "Waiting for the first quota reading from T3 Code",
    "account_changed": "This T3 Code instance is now signed in to another account; nothing is imported",
    "disconnected": "The T3 Code connection was removed; connect this provider again or use its direct integration",
}
_PROBLEM_MESSAGE = {
    "instance_missing": "T3 Code no longer lists this account",
    "credential_changed": "T3 Code now uses another credential for this account; import it again to confirm it",
    "workspace_unconfirmed": "T3 Code now reports a workspace for this account; import it again to confirm it",
    "identity_unavailable": "T3 Code did not say which account is signed in",
    "needs_usage_access": "T3 Code is not allowed to read this account's usage; allow it in T3 Code",
    "unsupported": "T3 Code reports no quota for this account",
    "no_data": "T3 Code has no quota for this account at the moment",
    "invalid_data": "T3 Code sent quota data that could not be used",
    "clock_skew": "T3 Code's clock is ahead of this server; its reading was ignored",
    "import_failed": "The latest reading could not be saved; showing the last known usage",
}


def binding_view(binding: T3Binding | None, connection: T3Connection | None, now: datetime | None = None) -> dict:
    """Display state. Holds timestamps, percentages and statuses only."""
    now = now or datetime.now(UTC)
    stale_after = timedelta(minutes=connection.stale_after_minutes if connection else 15)
    stored = dict(binding.windows or {}) if binding else {}
    titles = _window_titles(binding.driver, stored) if binding else {}
    observed_at = as_utc(binding.observed_at) if binding else None
    windows = {}
    for name in titles:
        window = stored.get(name)
        if window is None:
            continue
        if window["resets_at"] is not None and window["resets_at"] <= now.timestamp():
            status = EXPIRED
        elif now.timestamp() - window["observed_at"] > stale_after.total_seconds() or (
            observed_at is not None and observed_at.timestamp() - window["observed_at"] > 0.001
        ):
            status = STALE
        else:
            status = CURRENT
        windows[name] = {
            "status": status,
            "last_used_percent": window["used"],
            "resets_at": _iso(window["resets_at"]),
            "observed_at": _iso(window["observed_at"]),
            "last_changed_at": _iso(window["changed_at"]),
            "fresh_until": _iso(window["observed_at"] + stale_after.total_seconds()),
            # T3's own window length, for pacing. None when T3 did not report one.
            "window_seconds": window.get("duration"),
        }
    statuses = {window["status"] for window in windows.values()}
    problem = binding.problem if binding else None

    if binding is None or connection is None:
        state = "disconnected"
    elif problem == "account_changed":
        state = "account_changed"
    elif problem in _UNCONFIRMED_PROBLEMS:
        state = "unconfirmed"
    elif not connection.is_enabled:
        state = "paused"
    elif connection.latest_error:
        state = "offline"
    elif problem is not None:
        # The newest attempt gave no value, so an older one is not "current".
        state = "failed" if problem in FAILED_PROBLEMS else "unavailable"
    elif not statuses:
        state = "awaiting"
    elif len(statuses) == 1:
        (state,) = statuses
    else:
        state = "partly_stale"

    if state not in {CURRENT, "partly_stale"}:
        for window in windows.values():
            if window["status"] == CURRENT:
                window["status"] = STALE
    credits = _credits_view(binding, state, stale_after, now)

    if state == "offline":
        message = f"T3 Code is not connected. {ERROR_MESSAGES.get(connection.latest_error, '')}".strip()
    elif problem in _PROBLEM_MESSAGE and state not in {"disconnected", "paused"}:
        message = _PROBLEM_MESSAGE[problem]
    else:
        message = _STATE_MESSAGE[state]
    observed_at, imported_at = (
        as_utc(getattr(binding, name, None)) if binding else None for name in ("observed_at", "imported_at")
    )
    return {
        "state": state,
        "message": message,
        "problem": problem,
        # Waiting does not fix these; the admin has to change something.
        "needs_action": state in {"disconnected", "account_changed", "unconfirmed"}
        or (state == "offline" and connection.latest_error in PERMANENT_ERRORS)
        or (state == "unavailable" and problem == "needs_usage_access"),
        "connection_name": connection.name if connection else None,
        "windows": windows,
        "reset_credits": credits,
        # When T3 last updated its reading, and when the dashboard copied it.
        "observed_at": observed_at.isoformat() if observed_at else None,
        "imported_at": imported_at.isoformat() if imported_at else None,
        "stale_after_minutes": int(stale_after.total_seconds() // 60),
    }


# States in which nothing says the stored reading belongs to the provider's account.
_UNATTRIBUTED_STATES = frozenset({"account_changed", "unconfirmed", "disconnected"})
# States set only by the windows: the binding is attributed, enabled and connected,
# and its newest reading had no problem. Banked credits belong to the account, so a
# window that ended or aged does not make them any older.
_WINDOW_STATES = frozenset({CURRENT, "partly_stale", STALE, EXPIRED, "awaiting"})


def _credits_view(binding: T3Binding | None, state: str, stale_after: timedelta, now: datetime) -> dict | None:
    """The reset credits of the newest reading, with how far they can be trusted.

    ``observed_at`` is T3's ``checkedAt`` for the reading that carried them. T3
    keeps the count from its last full check while later window updates move
    ``checkedAt`` on, so the count may be older than that; it is never newer.
    """
    stored = binding.reset_credits if binding else None
    if not isinstance(stored, dict) or state in _UNATTRIBUTED_STATES:
        return None
    available, observed = stored.get("available"), stored.get("observed_at")
    expires = stored.get("expires_at")
    if isinstance(available, bool) or not isinstance(available, int) or available < 0:
        return None
    if not isinstance(observed, (int, float)):
        return None
    fresh_until = observed + stale_after.total_seconds()
    current = (
        state in _WINDOW_STATES and now.timestamp() < fresh_until and (expires is None or now.timestamp() < expires)
    )
    return {
        "available": available,
        # "current" or "stale"; a stale count is the last known one, not what is available now.
        "status": CURRENT if current else STALE,
        "observed_at": _iso(observed),
        "fresh_until": _iso(fresh_until),
        "expires_at": _iso(expires) if isinstance(expires, (int, float)) else None,
    }


def health_for_view(view: dict, connection: T3Connection | None = None, now: datetime | None = None) -> dict:
    """Map the view onto the shared provider-health contract."""
    now = now or datetime.now(UTC)
    status = _STATE_STATUS[view["state"]][1]
    if view["problem"] and all(window["status"] == EXPIRED for window in view["windows"].values()):
        status = "error"  # nothing left to fall back on
    observed = datetime.fromisoformat(view["observed_at"]) if view["observed_at"] else None
    deadlines = [
        datetime.fromisoformat(value)
        for window in view["windows"].values()
        for value in (window["fresh_until"], window["resets_at"])
        if value
    ]
    return {
        "status": status,
        "last_attempt_at": as_utc(connection.last_attempt_at) if connection else None,
        # Success means "a reading from then", so repeated syncs do not renew it.
        "last_success_at": observed,
        "last_failure_at": as_utc(connection.last_failure_at) if connection else None,
        "consecutive_failures": connection.consecutive_failures or 0 if connection else 0,
        "latest_error": view["message"] if status in {"error", "stale"} else None,
        "latest_error_details": None,
        "age_seconds": max((now - observed).total_seconds(), 0.0) if observed else None,
        "is_stale": status == "stale",
        "fresh_until": min(deadlines) if status == "healthy" and deadlines else None,
        "is_partial": False,
    }


async def _load_view(
    session: AsyncSession, config_id: int, now: datetime
) -> tuple[T3Binding | None, T3Connection | None, dict]:
    binding = await session.get(T3Binding, config_id, populate_existing=True)
    connection = None
    if binding is not None and binding.connection_id is not None:
        connection = await session.get(T3Connection, binding.connection_id, populate_existing=True)
    return binding, connection, binding_view(binding, connection, now)


async def current_metrics(session: AsyncSession, config: ProviderConfig, now: datetime) -> set[str]:
    """Quota metrics whose last reading may be presented as the present value."""
    _, _, view = await _load_view(session, config.id, now)
    return current_window_metrics(view)


def current_window_metrics(view: dict) -> set[str]:
    """Metric labels for current windows in an already-derived view."""
    credits = view.get("reset_credits")
    # Credits carry their own status, which does not follow the windows'.
    current = {RESET_CREDITS_METRIC} if credits and credits["status"] == CURRENT else set()
    if view["state"] not in {CURRENT, "partly_stale"}:
        return current
    return current | {
        f"{name}_{kind}_percent"
        for name, window in view["windows"].items()
        if window["status"] == CURRENT
        for kind in ("remaining", "used")
    }


async def current_usage(
    session: AsyncSession, config: ProviderConfig, now: datetime | None = None
) -> tuple[UsageSnapshot, dict]:
    """Derive ``(current snapshot, health)`` from stored state, with no network I/O."""
    now = now or datetime.now(UTC)
    binding, connection, view = await _load_view(session, config.id, now)
    windows = dict(binding.windows or {}) if binding else {}
    metrics = window_metrics(binding.driver, windows, now.timestamp()) if binding else []
    if view["reset_credits"] is not None:
        # Whether it is current is in ``raw.t3_code.reset_credits``, as for windows.
        metrics.append(Metric(RESET_CREDITS_METRIC, view["reset_credits"]["available"], "credits"))
    summary = window_summary(binding.driver, windows, now.timestamp()) if binding else ""
    snapshot = UsageSnapshot(
        id=0,
        provider_config_id=config.id,
        provider=config.provider,
        config_revision=config.usage_revision,
        status=_STATE_STATUS[view["state"]][0],
        summary=" - ".join(part for part in (view["message"], summary) if part)[:255] or "Quota received",
        metrics=[asdict(metric) for metric in metrics],
        raw={"t3_code": view},
        error=None,
        error_details=None,
        checked_at=as_utc(binding.observed_at if binding and binding.observed_at else config.created_at),
    )
    return snapshot, health_for_view(view, connection, now)


def capabilities(base: dict, labels: Iterable[str] = ()) -> dict:
    """A provider's analytics contract, adjusted for readings nobody re-polls.

    A window that reset must not be presented as the present value. Whether an
    open one is outdated is decided by ``current_metrics``.
    """
    metrics = {
        name: {**spec, "expires_at_reset": True} if spec.get("utilization") else spec
        for name, spec in (base.get("metrics") or {}).items()
    }
    weekly = metrics.get("weekly_used_percent")
    if weekly is not None:
        for label in sorted(set(labels)):
            name = label.removesuffix("_used_percent")
            if label != name and _CLAUDE_MODEL_WINDOW.fullmatch(name):
                metrics[label] = {
                    **weekly,
                    "overview": False,
                    "window": _claude_model_title(name),
                    "reset_metric": f"{name}_reset_at",
                }
    return {**base, "metrics": metrics}


_HOMEPAGE_TITLES = {
    "session": "5-Hour Usage Limit",
    "five_hour": "5-Hour Usage Limit",
    "weekly": "Weekly Usage Limit",
    "monthly": "Monthly Usage Limit",
    "credit_limit": "Monthly Credit Limit",
}
_HOMEPAGE_NOTES = {
    "offline": "T3 Code offline",
    "paused": "paused",
    "unavailable": "no new reading",
    "failed": "import failed",
    "account_changed": "account changed",
    "unconfirmed": "account unconfirmed",
    "disconnected": "disconnected",
}


def homepage_text(snapshot: UsageSnapshot) -> str:
    """Quota text in which every old or reset window says so."""
    view = snapshot.raw["t3_code"]
    parts = []
    for name, window in view["windows"].items():
        title = _HOMEPAGE_TITLES.get(name)
        if title is None:
            continue
        if window["status"] == EXPIRED:
            parts.append(f"{title} reset")
            continue
        note = " (stale)" if window["status"] == STALE else ""
        parts.append(f"{title} {quota_left_text(100 - window['last_used_percent'])}{note}")
    if not parts:
        return snapshot.summary
    note = _HOMEPAGE_NOTES.get(view["state"])
    return " • ".join(parts) + (f" ({note})" if note else "")
