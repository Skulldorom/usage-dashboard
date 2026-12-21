"""Unit tests for provider health derivation (app.health)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from app.health import (
    is_current,
    is_partial_reading,
    missing_windows,
    default_max_stale_age,
    derive_health,
    is_success,
    reset_window_metrics,
)

NOW = datetime(2026, 8, 22, 12, 0, 0, tzinfo=UTC)
STALE = timedelta(hours=4)


def _health(**overrides):
    base = dict(
        latest_status="healthy",
        last_attempt_at=NOW - timedelta(minutes=2),
        last_success_at=NOW - timedelta(minutes=2),
        last_failure_at=None,
        consecutive_failures=0,
        latest_error=None,
        now=NOW,
        max_stale_age=STALE,
    )
    base.update(overrides)
    return derive_health(**base)


def test_healthy_single_snapshot():
    health = _health()
    assert health["status"] == "healthy"
    assert health["last_success_at"] == NOW - timedelta(minutes=2)
    assert health["consecutive_failures"] == 0
    assert health["is_stale"] is False
    assert health["age_seconds"] == pytest.approx(120)


def test_stale_latest_failed_recent_success():
    health = _health(
        latest_status="error",
        last_attempt_at=NOW - timedelta(minutes=5),
        last_success_at=NOW - timedelta(hours=2),
        last_failure_at=NOW - timedelta(minutes=5),
        consecutive_failures=1,
        latest_error="timeout",
    )
    assert health["status"] == "stale"
    assert health["is_stale"] is True
    assert health["last_success_at"] == NOW - timedelta(hours=2)
    assert health["last_failure_at"] == NOW - timedelta(minutes=5)
    assert health["consecutive_failures"] == 1
    assert health["latest_error"] == "timeout"


def test_error_when_last_success_too_old():
    health = _health(
        latest_status="error",
        last_attempt_at=NOW - timedelta(minutes=5),
        last_success_at=NOW - timedelta(hours=10),
        last_failure_at=NOW - timedelta(minutes=5),
        consecutive_failures=2,
        latest_error="down",
    )
    assert health["status"] == "error"
    assert health["is_stale"] is False


def test_error_when_no_success_ever():
    health = _health(
        latest_status="error",
        last_attempt_at=NOW - timedelta(minutes=5),
        last_success_at=None,
        last_failure_at=NOW - timedelta(minutes=5),
        consecutive_failures=3,
        latest_error="e3",
    )
    assert health["status"] == "error"
    assert health["last_success_at"] is None
    assert health["consecutive_failures"] == 3
    assert health["latest_error"] == "e3"


def test_never_connected_empty_history():
    health = _health(latest_status=None, last_attempt_at=None, last_success_at=None)
    assert health["status"] == "never_connected"
    assert health["last_attempt_at"] is None
    assert health["consecutive_failures"] == 0


def test_degraded_counts_as_success():
    health = _health(latest_status="degraded")
    assert health["status"] == "healthy"
    assert health["consecutive_failures"] == 0


def test_healthy_after_recovery():
    health = _health(
        latest_status="healthy",
        last_attempt_at=NOW - timedelta(minutes=5),
        last_success_at=NOW - timedelta(minutes=5),
        last_failure_at=NOW - timedelta(hours=2),
        consecutive_failures=0,
    )
    assert health["status"] == "healthy"


def test_consecutive_failures_pass_through():
    health = _health(
        latest_status="error",
        last_success_at=NOW - timedelta(hours=3),
        consecutive_failures=2,
    )
    assert health["consecutive_failures"] == 2
    assert health["status"] == "stale"


def test_naive_datetimes_treated_as_utc():
    naive = datetime(2026, 8, 22, 12, 0, 0)
    health = derive_health(
        latest_status="healthy",
        last_attempt_at=naive,
        last_success_at=naive,
        last_failure_at=None,
        now=NOW,
        max_stale_age=STALE,
    )
    assert health["status"] == "healthy"
    assert health["age_seconds"] == pytest.approx(0)


def test_default_max_stale_age_derives_from_interval():
    assert default_max_stale_age(60) == timedelta(minutes=120)
    assert default_max_stale_age(15) == timedelta(minutes=30)
    # Very short intervals still leave time for the poll itself.
    assert default_max_stale_age(1) == default_max_stale_age(0) == timedelta(minutes=5)


def test_is_success():
    assert is_success("healthy") is True
    assert is_success("degraded") is True
    assert is_success("error") is False
    assert is_success(None) is False


@pytest.mark.parametrize("latest_status", ["healthy", "degraded"])
def test_old_success_is_stale_even_without_a_failure(latest_status):
    old = NOW - STALE - timedelta(seconds=1)
    health = _health(latest_status=latest_status, last_attempt_at=old, last_success_at=old)
    assert (health["status"], health["is_stale"], health["fresh_until"]) == ("stale", True, None)
    assert health["last_success_at"] == old and health["latest_error"] is None


def test_fresh_until_is_when_healthy_ends():
    health = _health()
    deadline = health["fresh_until"]
    assert deadline == health["last_success_at"] + STALE
    assert _health(now=deadline)["status"] == "healthy"
    assert _health(now=deadline + timedelta(seconds=1))["status"] == "stale"
    assert _health(latest_status="error")["fresh_until"] is None


def test_reset_window_metrics_only_name_windows_that_ended_since_the_reading():
    metrics = [
        {"label": "session_remaining_percent", "value": 0},
        {"label": "session_reset_at", "value": (NOW - timedelta(minutes=1)).isoformat()},
        {"label": "weekly_remaining_percent", "value": 5},
        {"label": "weekly_reset_at", "value": (NOW + timedelta(days=1)).isoformat().replace("+00:00", "Z")},
        {"label": "monthly_used_percent", "value": 5},
        {"label": "monthly_reset_at", "value": "not a date"},
        {"label": "reset_credits_available", "value": 1},
    ]
    observed = NOW - timedelta(minutes=30)
    assert reset_window_metrics(metrics, observed, NOW) == {"session_remaining_percent"}
    assert reset_window_metrics(metrics, observed.replace(tzinfo=None), NOW) == {"session_remaining_percent"}
    # Reported as already reset: the reading may well be about the new window.
    assert reset_window_metrics(metrics, NOW, NOW) == set()
    assert reset_window_metrics(None, None, NOW) == set()


def test_reset_covers_billing_periods_and_combined_flags():
    past = (NOW - timedelta(minutes=1)).isoformat()
    observed = NOW - timedelta(minutes=30)
    names = ("usage_percent", "credits_used", "credits_remaining", "plan_credits")
    billing = [{"label": name, "value": 5} for name in names] + [{"label": "billing_period_end", "value": past}]
    assert reset_window_metrics(billing, observed, NOW) == {"usage_percent", "credits_used", "credits_remaining"}
    window = [{"label": "weekly_used_percent", "value": 100}, {"label": "exhausted", "value": True}]
    assert reset_window_metrics(window + [{"label": "weekly_reset_at", "value": past}], observed, NOW) == {
        "weekly_used_percent",
        "exhausted",
    }


def test_missing_windows_are_told_apart_from_windows_that_do_not_apply():
    later = (NOW + timedelta(hours=1)).isoformat()
    metrics = [
        {"label": "five_hour_reset_at", "value": later},
        {"label": "weekly_used_percent", "value": None},
        {"label": "weekly_remaining_percent", "value": None},
        {"label": "monthly_remaining", "value": 0},
        {"label": "monthly_reset_at", "value": later},
        {"label": "limit_remaining", "value": None},
        {"label": "usage_percent", "value": None},
    ]
    assert missing_windows(metrics) == {"five_hour", "weekly"}
    assert missing_windows([{"label": "weekly_used_percent", "value": 0}]) == set()
    assert missing_windows(None) == set()


@pytest.mark.parametrize(
    ("status", "metrics", "custom", "partial"),
    [
        ("healthy", {"weekly_used_percent": 0}, False, False),
        ("degraded", {"weekly_used_percent": 100, "exhausted": True}, False, False),
        ("degraded", {"available": False, "total_balance": 0}, False, False),
        ("degraded", {"credits_remaining": 5}, False, True),
        ("degraded", {"weekly_used_percent": None, "session_used_percent": 100, "exhausted": True}, False, True),
        ("healthy", {"plan_type": "plus", "limit_reached": False}, False, True),
        ("healthy", {"available": False}, True, False),
        ("healthy", {"note_reset_at": "tomorrow"}, True, False),
        ("degraded", {"balance": None}, True, True),
        ("error", {}, False, False),
    ],
)
def test_partial_reading(status, metrics, custom, partial):
    rows = [{"label": label, "value": value} for label, value in metrics.items()]
    assert is_partial_reading(status, rows, custom=custom) is partial


def test_is_current_needs_a_recent_complete_reading_of_the_present_window():
    metrics = [
        {"label": "weekly_used_percent", "value": 100},
        {"label": "weekly_reset_at", "value": (NOW + timedelta(minutes=5)).isoformat()},
    ]
    assert is_current(_health(), metrics, NOW, NOW) is True
    assert is_current(_health(), metrics, NOW, NOW + timedelta(minutes=5)) is False
    assert is_current(_health(is_partial=True), metrics, NOW, NOW) is False
    assert is_current(_health(latest_status="error"), metrics, NOW, NOW) is False
