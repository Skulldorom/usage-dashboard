"""Provider health derivation from snapshot history.

Health is derived from targeted snapshot queries rather than a dedicated table
or a bounded scan window. Every poll already persists a snapshot - success
(``status != "error"``) or failure (``status == "error"``) - so last-success,
last-failure, and consecutive-failure counts are recovered with cheap aggregate
queries and no arbitrary history window.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import UTC, datetime, timedelta

HEALTHY = "healthy"
STALE = "stale"
ERROR = "error"
NEVER_CONNECTED = "never_connected"

HEALTH_STATES = (HEALTHY, STALE, ERROR, NEVER_CONNECTED)

# Any snapshot whose status is not "error" represents a successful collection.
# Provider adapters emit "healthy" or "degraded" on success.
DEGRADED = "degraded"
_SUCCESS_STATUSES = frozenset({"healthy", DEGRADED})


def is_success(status: str | None) -> bool:
    """Whether a snapshot status represents a successful collection."""
    return status in _SUCCESS_STATUSES


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=UTC)


MIN_STALE_AGE = timedelta(minutes=5)


def default_max_stale_age(interval_minutes: int) -> timedelta:
    """Staleness threshold derived from the polling interval, not a hardcoded
    constant. A provider expected to refresh every ``interval_minutes`` becomes
    stale after missing roughly two expected refreshes. The floor leaves room for
    the poll itself, so very short intervals do not flicker between states."""
    return max(timedelta(minutes=interval_minutes * 2), MIN_STALE_AGE)


def _parse_time(value: object) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        return _as_utc(datetime.fromisoformat(value))
    except ValueError:
        return None


_WINDOW_SUFFIXES = ("remaining_percent", "used_percent", "remaining", "usage")
# Metrics of a billing period, whose end has its own name.
_BILLING_PERIOD_METRICS = frozenset({"usage_percent", "credits_used", "credits_remaining"})
# Metrics that describe an account, not how much of it is used.
_DESCRIPTIVE_METRICS = frozenset({"plan_type", "plan", "plan_credits", "billing_period_end"})


def reset_window_metrics(metrics: Iterable[dict] | None, observed_at: datetime | None, now: datetime) -> set[str]:
    """Labels of quota metrics whose window has reset since they were observed.

    ``<window>_reset_at`` names the end of ``<window>_*``. A reading taken before
    that moment says nothing about the window that follows it. A reset time that
    was already past when it was reported proves nothing and is ignored. Flags
    that summarize several windows are unknown once any of them has reset.
    """
    observed_at = _as_utc(observed_at)
    labels = {str(metric.get("label")): metric.get("value") for metric in metrics or []}
    prefixes = []
    for label, value in labels.items():
        ends_window = label.endswith("_reset_at") or label == "billing_period_end"
        reset_at = _parse_time(value) if ends_window else None
        if reset_at is not None and reset_at <= now and (observed_at is None or observed_at < reset_at):
            prefixes.append(label.removesuffix("reset_at"))
    outdated = {f"{prefix}{suffix}" for prefix in prefixes for suffix in _WINDOW_SUFFIXES}
    for prefix in prefixes:
        if prefix == "billing_period_end":
            outdated |= _BILLING_PERIOD_METRICS
        elif prefix.startswith("review_"):
            outdated.add("review_limit_reached")
        else:
            outdated |= {"exhausted", "limit_reached"}
    return outdated & labels.keys()


def missing_windows(metrics: Iterable[dict] | None) -> set[str]:
    """Quota windows the provider reported without saying how much is used.

    Adapters leave out a window that does not apply to the account. One that does
    apply but came without a usable value keeps its percentage label with a null
    value, or only its reset time.
    """
    labels = {str(metric.get("label")): metric.get("value") for metric in metrics or []}
    named = {label.removesuffix("reset_at") for label, value in labels.items() if label.endswith("_reset_at") and value}
    for suffix in ("remaining_percent", "used_percent"):
        named |= {label.removesuffix(suffix) for label in labels if label.endswith(f"_{suffix}")}
    return {
        prefix.removesuffix("_")
        for prefix in named
        if all(labels.get(f"{prefix}{suffix}") is None for suffix in _WINDOW_SUFFIXES)
    }


def is_partial_reading(status: str | None, metrics: Iterable[dict] | None, *, custom: bool = False) -> bool:
    """Whether a successful collection lacks part of what the provider should report.

    Adapters use ``degraded`` both for an incomplete answer and for an exhausted
    account. Only the first is a gap: an empty allowance is a complete reading.
    ``custom`` marks endpoints whose metrics were all chosen by the user, so none
    of their names has a fixed meaning.
    """
    if not is_success(status):
        return False
    metrics = list(metrics or [])
    if custom:
        return status == DEGRADED or all(metric.get("value") in (None, "") for metric in metrics)
    values = {str(metric.get("label")): metric.get("value") for metric in metrics}
    exhausted = values.get("exhausted") is True or values.get("available") is False
    has_usage = any(
        value not in (None, "")
        and not isinstance(value, bool)
        and not label.endswith("_reset_at")
        and label not in _DESCRIPTIVE_METRICS
        for label, value in values.items()
    )
    return (status == DEGRADED and not exhausted) or not has_usage or bool(missing_windows(metrics))


def is_current(
    health: dict,
    metrics: Iterable[dict] | None = None,
    observed_at: datetime | None = None,
    now: datetime | None = None,
) -> bool:
    """Whether a reading is complete and still describes the present.

    The one rule for "healthy" in summaries, matching a green status dot. How much
    of a quota is used never matters.
    """
    return (
        health.get("status") == HEALTHY
        and not health.get("is_partial")
        and not reset_window_metrics(metrics, observed_at, now or datetime.now(UTC))
    )


def derive_health(
    *,
    latest_status: str | None,
    last_attempt_at: datetime | None,
    last_success_at: datetime | None,
    last_failure_at: datetime | None,
    consecutive_failures: int = 0,
    latest_error: str | None = None,
    latest_error_details: dict | None = None,
    now: datetime | None = None,
    max_stale_age: timedelta | None = None,
    is_partial: bool = False,
) -> dict:
    """Derive a provider health record from its snapshot summary fields.

    The caller computes the inputs with targeted queries (latest snapshot,
    last success, last failure, and failure count) rather than a bounded scan,
    so a long run of failures can never hide an older successful snapshot.

    Naive datetimes are treated as UTC (SQLite returns naive timestamps).

    Returns a dict with keys: ``status``, ``last_attempt_at``,
    ``last_success_at``, ``last_failure_at``, ``consecutive_failures``,
    ``latest_error``, ``latest_error_details``, ``age_seconds``, ``is_stale``,
    ``fresh_until``, ``is_partial`` (see ``is_partial_reading``).

    A successful collection only proves the value it returned, so it is healthy
    until ``max_stale_age`` has passed and stale afterwards, whether or not any
    later attempt was made. ``fresh_until`` is when ``healthy`` ends unless newer
    data arrives; it is null in every other state.
    """
    current = _as_utc(now) or datetime.now(UTC)
    if max_stale_age is None:
        max_stale_age = default_max_stale_age(60)

    last_attempt_at = _as_utc(last_attempt_at)
    last_success_at = _as_utc(last_success_at)
    last_failure_at = _as_utc(last_failure_at)

    age_seconds: float | None = None
    if last_success_at is not None:
        age_seconds = (current - last_success_at).total_seconds()

    if last_attempt_at is None:
        status = NEVER_CONNECTED
        is_stale = False
    elif last_success_at is None:
        status = ERROR
        is_stale = False
    elif is_success(latest_status):
        is_stale = age_seconds > max_stale_age.total_seconds()
        status = STALE if is_stale else HEALTHY
    elif age_seconds is not None and age_seconds <= max_stale_age.total_seconds():
        status = STALE
        is_stale = True
    else:
        status = ERROR
        is_stale = False

    return {
        "status": status,
        "last_attempt_at": last_attempt_at,
        "last_success_at": last_success_at,
        "last_failure_at": last_failure_at,
        "consecutive_failures": consecutive_failures,
        "latest_error": latest_error,
        "latest_error_details": latest_error_details,
        "age_seconds": age_seconds,
        "is_stale": is_stale,
        "fresh_until": last_success_at + max_stale_age if status == HEALTHY else None,
        "is_partial": is_partial,
    }
