"""Claude Code subscription quota, fed by the standalone status-line collector.

Nothing here talks to Anthropic. The collector pushes the two documented
``rate_limits`` windows from the official Claude Code status line; this module
validates and merges them and derives what may honestly be displayed *now*.

Claude Code does not say when Anthropic measured a percentage, so a repeated
value is never treated as a fresh reading: only a change is evidence of one.
"""

from __future__ import annotations

import math
from datetime import UTC, datetime, timedelta
from typing import Any

from app.analytics.capabilities import analytics_spec, metric_spec
from app.providers.base import Metric, ProviderAdapter, ProviderUsage
from app.providers.errors import CONFIGURATION, ProviderError

PROVIDER_ID = "claude_code"

# window key -> (short title, window length, tolerated reset overshoot)
WINDOWS: dict[str, tuple[str, timedelta, timedelta]] = {
    "five_hour": ("5-hour", timedelta(hours=5), timedelta(hours=1)),
    "weekly": ("weekly", timedelta(days=7), timedelta(days=1)),
}

# The collector sends a heartbeat every minute.
COLLECTOR_OFFLINE_AFTER = timedelta(minutes=15)
# Age of the last *change*, not of the last callback.
RECENT_FOR = timedelta(minutes=30)
STALE_AFTER = timedelta(hours=6)
# Reset timestamps closer than this describe the same window.
SAME_WINDOW_SECONDS = 60
# Sub-point movement updates the current value without adding a history row.
HISTORY_STEP_PERCENT = 1.0

AWAITING_COLLECTOR = "awaiting_collector"
AWAITING_DATA = "awaiting_data"
CONNECTED = "connected"
LAST_KNOWN = "last_known"
STALE = "stale"
PARTLY_STALE = "partly_stale"
EXPIRED = "expired"
COLLECTOR_OFFLINE = "collector_offline"
DISCONNECTED = "disconnected"
INVALID_DATA = "invalid_data"
# Window statuses that are not also states. "Recently changed" is all a reading
# can show: it is not proof that the value is current at Anthropic.
RECENTLY_CHANGED = "recently_changed"
UNAVAILABLE = "unavailable"

# view state -> (snapshot status, health status). "healthy" means the collector
# is online and no window is known to be old, not that Anthropic confirmed the
# value. Only "error" raises provider
# failure notifications in clients, and none of these is a polling failure.
_STATE_STATUS = {
    CONNECTED: ("healthy", "healthy"),
    LAST_KNOWN: ("healthy", "healthy"),
    STALE: ("stale", "stale"),
    PARTLY_STALE: ("partly stale", "stale"),
    EXPIRED: ("expired", "stale"),
    COLLECTOR_OFFLINE: ("offline", "stale"),
    INVALID_DATA: ("invalid data", "error"),
    DISCONNECTED: ("disconnected", "error"),
    AWAITING_DATA: ("waiting", "never_connected"),
    AWAITING_COLLECTOR: ("waiting", "never_connected"),
}

_STATE_MESSAGE = {
    CONNECTED: None,
    LAST_KNOWN: "Last known usage",
    STALE: "Stale: no quota change reported recently",
    PARTLY_STALE: None,  # names the affected window
    EXPIRED: "Quota window reset; waiting for new data from Claude Code",
    COLLECTOR_OFFLINE: "Collector offline",
    INVALID_DATA: "The collector reported quota data that could not be used",
    DISCONNECTED: "Collector disconnected; generate a new credential to reconnect",
    AWAITING_DATA: "Collector connected; waiting for the first Claude Code quota snapshot",
    AWAITING_COLLECTOR: "Waiting for the collector to connect",
}


_CONFLICT_MESSAGE = "Conflicting readings; showing the highest"
_REJECTED_MESSAGE = "The latest report from Claude Code could not be fully used"


def as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value.astimezone(UTC) if value.tzinfo else value.replace(tzinfo=UTC)


def _epoch(value: float | int | None) -> datetime | None:
    return None if value is None else datetime.fromtimestamp(value, UTC)


def _iso(value: datetime | None) -> str | None:
    value = as_utc(value)
    return value.isoformat() if value else None


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def validate_window(name: str, window: dict[str, Any], captured_at: float) -> tuple[float, int] | None:
    """Return ``(used_percentage, resets_at)`` or None. Never coerces or clamps."""
    used, resets_at = window.get("used_percentage"), window.get("resets_at")
    if not _is_number(used) or not math.isfinite(used) or not 0 <= used <= 100:
        return None
    if isinstance(resets_at, bool) or not isinstance(resets_at, int):
        return None
    _, length, slack = WINDOWS[name]
    if not captured_at < resets_at <= captured_at + (length + slack).total_seconds():
        return None
    return used, resets_at


def merge_window(current: dict | None, used: float, resets_at: int, captured_at: float) -> tuple[dict | None, str]:
    """Merge one valid reading, returning ``(state, outcome)``.

    Concurrent CLI sessions each hold their own cached reading, so neither
    arrival nor capture order proves which value is right. A later reset is
    treated as a newer window; within one window the highest reading is kept.
    A lower or older reading captured *after* the kept one is either such a
    cache or a downward correction. That cannot be told apart, so it is stored
    as a conflict and shown as uncertainty instead of being accepted or hidden.
    """
    if current is not None:
        shift = resets_at - current["resets_at"]
        same_window = abs(shift) <= SAME_WINDOW_SECONDS
        if same_window and used == current["used"]:
            return current, "unchanged"
        if shift < -SAME_WINDOW_SECONDS or (same_window and used < current["used"]):
            if captured_at <= current["changed_at"]:
                return current, "older"
            conflict = {"used": used, "resets_at": resets_at, "reported_at": captured_at}
            return {**current, "conflict": conflict}, "conflict"
        changed_at = max(captured_at, current["changed_at"])
        if same_window:
            return {**current, "used": used, "changed_at": changed_at, "conflict": None}, "advanced"
        captured_at = changed_at
    return {
        "used": used,
        "resets_at": resets_at,
        "changed_at": captured_at,
        "recorded": None,
        "conflict": None,
    }, "new_window"


def merge_reading(
    windows: dict[str, dict], reading: dict[str, tuple[float, int]], captured_at: float
) -> tuple[dict[str, dict], dict[str, str], list[str]]:
    """Merge one status-line reading, each window strictly on its own.

    Returns ``(windows, outcomes, record)`` where ``record`` lists the windows
    whose movement is large enough to become a history point. Windows absent
    from ``reading`` are left untouched, and a change in one window says nothing
    about the age of the other: Claude Code does not document that both are
    refreshed together.
    """
    merged = dict(windows)
    outcomes: dict[str, str] = {}
    for name, (used, resets_at) in reading.items():
        merged[name], outcomes[name] = merge_window(merged.get(name), used, resets_at, captured_at)
    record = [
        name
        for name, outcome in outcomes.items()
        if outcome in {"new_window", "advanced"}
        and (
            merged[name]["recorded"] is None
            or merged[name]["used"] >= 100
            or merged[name]["used"] - merged[name]["recorded"] >= HISTORY_STEP_PERCENT
        )
    ]
    for name in record:
        merged[name] = {**merged[name], "recorded": merged[name]["used"]}
    return merged, outcomes, record


def window_metrics(windows: dict[str, dict], at: datetime) -> list[Metric]:
    """Metrics for windows still open at ``at``; a reset window yields nothing."""
    metrics: list[Metric] = []
    for name in WINDOWS:
        window = windows.get(name)
        if window is None or window["resets_at"] <= at.timestamp():
            continue
        used = window["used"]
        # Remaining leads: single-metric clients show the first entry.
        metrics += [
            Metric(f"{name}_remaining_percent", round(100 - used, 4), "%", 100),
            Metric(f"{name}_used_percent", used, "%", 100),
            Metric(f"{name}_reset_at", _iso(_epoch(window["resets_at"]))),
        ]
    return metrics


def window_summary(windows: dict[str, dict], at: datetime) -> str:
    parts = [
        f"{round(100 - windows[name]['used'], 1):g}% of {title} allowance left"
        for name, (title, _, _) in WINDOWS.items()
        if name in windows and windows[name]["resets_at"] > at.timestamp()
    ]
    return ", ".join(parts)


def _window_view(window: dict | None, now: datetime) -> dict[str, Any]:
    if window is None:
        return {
            "status": UNAVAILABLE,
            "resets_at": None,
            "last_used_percent": None,
            "last_changed_at": None,
            "fresh_until": None,
            "conflict": None,
        }
    age = now.timestamp() - window["changed_at"]
    conflict = window.get("conflict")
    if window["resets_at"] <= now.timestamp():
        status, conflict = EXPIRED, None
    elif age > STALE_AFTER.total_seconds():
        status = STALE
    elif age > RECENT_FOR.total_seconds():
        status = LAST_KNOWN
    else:
        status = RECENTLY_CHANGED
    return {
        "status": status,
        "resets_at": _iso(_epoch(window["resets_at"])),
        "last_used_percent": window["used"],
        "last_changed_at": _iso(_epoch(window["changed_at"])),
        # When "recently changed" ends unless the value moves again.
        "fresh_until": _iso(_epoch(window["changed_at"]) + RECENT_FOR),
        "conflict": {"used_percent": conflict["used"], "reported_at": _iso(_epoch(conflict["reported_at"]))}
        if conflict
        else None,
    }


_WINDOW_PHRASE = {STALE: "has not changed for hours", EXPIRED: "has reset"}


def _quota_message(state: str, views: dict[str, dict], reset_at: datetime | None) -> str | None:
    message = _STATE_MESSAGE[state]
    if state == PARTLY_STALE:
        parts = [
            f"{WINDOWS[name][0]} quota {_WINDOW_PHRASE[view['status']]}"
            for name, view in views.items()
            if view["status"] in _WINDOW_PHRASE
        ]
        message = "; ".join(parts)
        message = message[0].upper() + message[1:]
    elif state == AWAITING_DATA and reset_at is not None:
        message = "Quota was cleared; start a new Claude Code session to report it again"
    if any(view["conflict"] for view in views.values()):
        message = f"{message}. {_CONFLICT_MESSAGE}" if message else _CONFLICT_MESSAGE
    return message


def collector_view(collector: Any | None, now: datetime | None = None) -> dict[str, Any]:
    """Derive display state. Contains timestamps and statuses only, no secrets."""
    now = now or datetime.now(UTC)
    windows = dict(getattr(collector, "windows", None) or {})
    heartbeat = as_utc(getattr(collector, "last_heartbeat_at", None))
    reset_at = as_utc(getattr(collector, "quota_reset_at", None))
    has_token = bool(getattr(collector, "token_hash", None))

    if not has_token:
        connection = "revoked" if getattr(collector, "token_revoked_at", None) else "not_configured"
    elif heartbeat is None:
        connection = "awaiting"
    elif now - heartbeat > COLLECTOR_OFFLINE_AFTER:
        connection = "offline"
    else:
        connection = "connected"

    window_views = {name: _window_view(windows.get(name), now) for name in WINDOWS}
    known = {view["status"] for view in window_views.values()} - {UNAVAILABLE}
    error = getattr(collector, "last_error", None)

    if not known:
        quota = "invalid" if error else "awaiting"
    elif len(known) == 1:
        (quota,) = known
    elif known & {STALE, EXPIRED}:
        # One window must not make the other look better or worse than it is.
        quota = PARTLY_STALE
    else:
        quota = LAST_KNOWN

    if connection == "revoked":
        state = DISCONNECTED
    elif connection in {"not_configured", "awaiting"}:
        state = AWAITING_COLLECTOR
    elif connection == "offline":
        state = COLLECTOR_OFFLINE
    else:
        state = {"invalid": INVALID_DATA, "awaiting": AWAITING_DATA, RECENTLY_CHANGED: CONNECTED}.get(quota, quota)

    # The values shown are older than the report that was rejected.
    incomplete = bool(known and error)
    message = _quota_message(state, window_views, reset_at)
    if incomplete and connection == "connected":
        message = f"{message}. {_REJECTED_MESSAGE}" if message else _REJECTED_MESSAGE

    return {
        "state": state,
        "message": message,
        "connection": connection,
        "quota": quota,
        "uncertain": any(view["conflict"] for view in window_views.values()),
        "incomplete": incomplete,
        "windows": window_views,
        "last_heartbeat_at": _iso(heartbeat),
        "last_delivery_at": _iso(getattr(collector, "last_delivery_at", None)),
        "last_payload_at": _iso(getattr(collector, "last_payload_at", None)),
        "last_changed_at": _iso(getattr(collector, "last_changed_at", None)),
        "quota_reset_at": _iso(reset_at),
        # Claude Code does not supply when Anthropic measured the value.
        "upstream_observed_at": None,
        "last_error": error,
        "last_error_at": _iso(getattr(collector, "last_error_at", None)),
        "collector_version": getattr(collector, "collector_version", None),
    }


def health_for_view(view: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
    """Map the collector view onto the shared provider-health contract."""
    now = now or datetime.now(UTC)
    status = _STATE_STATUS[view["state"]][1]
    changed = datetime.fromisoformat(view["last_changed_at"]) if view["last_changed_at"] else None
    heartbeat = datetime.fromisoformat(view["last_heartbeat_at"]) if view["last_heartbeat_at"] else None
    fresh_until = None
    if status == "healthy":
        # The collector going silent, or any window resetting or growing old.
        deadlines = [heartbeat + COLLECTOR_OFFLINE_AFTER]
        for window in view["windows"].values():
            if window["status"] != UNAVAILABLE:
                deadlines.append(datetime.fromisoformat(window["resets_at"]))
                deadlines.append(datetime.fromisoformat(window["last_changed_at"]) + STALE_AFTER)
        fresh_until = min(deadlines)
    return {
        "status": status,
        "last_attempt_at": heartbeat,
        "last_success_at": changed,
        "last_failure_at": None,
        "consecutive_failures": 0,
        "latest_error": view["message"] if status in {"error", "stale"} else None,
        "latest_error_details": None,
        "age_seconds": max((now - changed).total_seconds(), 0.0) if changed else None,
        "is_stale": status == "stale",
        "fresh_until": fresh_until,
        # Conflicting reports, or a newest report that was not fully usable, leave
        # doubt about values that are otherwise recent enough.
        "is_partial": view["uncertain"] or view["incomplete"],
    }


class ClaudeCodeAdapter(ProviderAdapter):
    """Reads the latest accepted collector snapshot; performs no network I/O."""

    id = PROVIDER_ID
    name = "Claude Code"
    description = (
        "Claude Pro, Max, or Ultra 5-hour and weekly allowance reported by your own Claude Code status line. "
        "Uses a standalone collector; no Claude login or Anthropic credential is needed here."
    )
    default_base_url = ""
    metric_names = [
        "five_hour_remaining_percent",
        "five_hour_used_percent",
        "five_hour_reset_at",
        "weekly_remaining_percent",
        "weekly_used_percent",
        "weekly_reset_at",
    ]
    alert_metrics = [
        {"metric": "five_hour_used_percent", "label": "5-hour used", "unit": "%", "direction": "increasing"},
        {"metric": "weekly_used_percent", "label": "Weekly used", "unit": "%", "direction": "increasing"},
        {"metric": "five_hour_remaining_percent", "label": "5-hour remaining", "unit": "%", "direction": "decreasing"},
        {"metric": "weekly_remaining_percent", "label": "Weekly remaining", "unit": "%", "direction": "decreasing"},
    ]
    analytics = analytics_spec(
        supported=True,
        native_history=False,
        metrics={
            f"{name}_used_percent": metric_spec(
                type_="gauge",
                unit="%",
                direction="increasing",
                maximum=100,
                reset_metric=f"{name}_reset_at",
                window=window,
                utilization=True,
                overview=name == "weekly",
                deltas=False,
                expires_at_reset=True,
                stale_after_hours=STALE_AFTER.total_seconds() / 3600,
            )
            for name, window in (("five_hour", "5h"), ("weekly", "week"))
        },
    )

    async def fetch_usage(self) -> ProviderUsage:
        if "_collector" not in self.extra:
            raise ProviderError(
                category=CONFIGURATION,
                message="Claude Code usage is delivered by its collector. Save the provider, then connect the collector.",
                stage="config_test",
                retryable=False,
            )
        return self.usage_from_collector(self.extra["_collector"])

    @staticmethod
    def usage_from_collector(collector: Any | None, now: datetime | None = None) -> ProviderUsage:
        now = now or datetime.now(UTC)
        view = collector_view(collector, now)
        windows = dict(getattr(collector, "windows", None) or {})
        status = _STATE_STATUS[view["state"]][0]
        summary = " - ".join(part for part in (view["message"], window_summary(windows, now)) if part)
        return ProviderUsage(
            # A conflict never changes the numbers, so it cannot clear an alert.
            status="uncertain" if view["uncertain"] and status == "healthy" else status,
            summary=summary or "Claude Code quota received",
            metrics=window_metrics(windows, now),
            raw={"collector": view},
        )
