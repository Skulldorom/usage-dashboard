import asyncio
import base64
import json
import math
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from typing import Any

import httpx

from app.analytics.capabilities import analytics_spec, metric_spec
from app.providers.base import Metric, ProviderAdapter, ProviderUsage
from app.providers.errors import (
    ACCOUNT_ACCESS,
    AUTHENTICATION,
    CONFIGURATION,
    INVALID_RESPONSE,
    ProviderError,
    SCHEMA_CHANGED,
    TIMEOUT,
    classify_exception,
    classify_http_status,
)

OPENAI_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
OPENAI_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token"
REFRESH_LEAD = timedelta(minutes=10)
REACTIVE_RECOVERY_COOLDOWN = timedelta(hours=6)
NONRETRYABLE_REFRESH_BACKOFF = timedelta(hours=24)
MAX_REFRESH_AGE = timedelta(days=8)
TOKEN_FIELDS = frozenset({"access_token", "refresh_token", "id_token"})
ACCOUNT_ERRORS = {
    "account_deactivated": "The ChatGPT account has been deactivated",
    "account_disabled": "The ChatGPT account has been disabled",
    "subscription_required": "The ChatGPT account needs a Codex subscription",
    "workspace_access_denied": "The ChatGPT workspace denied Codex access",
    "organization_deactivated": "The ChatGPT organization has been deactivated",
    "account_access_denied": "The ChatGPT account denied Codex access",
}
PERMANENT_REFRESH_ERRORS = frozenset(
    {
        "invalid_grant",
        "invalid_refresh_token",
        "refresh_token_reused",
        "refresh_token_expired",
        "refresh_token_revoked",
        "refresh_token_invalidated",
    }
)


def codex_public_extra(extra: Any) -> Any:
    if isinstance(extra, dict):
        return {key: codex_public_extra(value) for key, value in extra.items() if key.lower() not in TOKEN_FIELDS}
    if isinstance(extra, list):
        return [codex_public_extra(item) for item in extra]
    return extra


class CodexRefreshError(ProviderError):
    # The issuer may already have consumed the token, even if no result reached us.
    outcome_unknown = False
    terminal = False
    retry_delay = timedelta(minutes=1)


@dataclass(slots=True)
class CodexCredentials:
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    expires_at: datetime | None = None
    account_id: str | None = None
    workspace_id: str | None = None
    id_token: str | None = field(default=None, repr=False)
    last_refresh_at: datetime | None = None
    refresh_state: str | None = None
    retry_at: datetime | None = None
    recovery_not_before: datetime | None = None

    @property
    def refresh_blocked(self) -> bool:
        return self.refresh_state in {"pending", "uncertain", "rejected"}

    @classmethod
    def from_secret_json(cls, secret: str, extra: dict[str, Any] | None = None) -> "CodexCredentials":
        if extra and extra != codex_public_extra(extra):
            raise ValueError("Codex OAuth tokens must be stored encrypted, not in plaintext extra")
        try:
            payload = json.loads(secret)
        except json.JSONDecodeError as exc:
            raise ValueError("Codex api_key must be an encrypted JSON OAuth token bundle") from exc
        if not isinstance(payload, dict):
            raise ValueError("Codex api_key must be an encrypted JSON OAuth token bundle")
        access_token = _clean_string(payload.get("access_token"))
        refresh_token = _clean_string(payload.get("refresh_token"))
        if not access_token:
            raise ValueError("Codex OAuth token bundle is missing access_token")
        if not refresh_token:
            raise ValueError("Codex OAuth token bundle is missing refresh_token")
        return cls(
            access_token=access_token,
            refresh_token=refresh_token,
            expires_at=_parse_datetime(payload.get("expires_at")) or _jwt_expiry(access_token),
            account_id=_clean_string(
                payload.get("account_id") or payload.get("workspace_id") or payload.get("chatgpt_account_id")
            ),
            workspace_id=_clean_string(payload.get("workspace_id")),
            id_token=_clean_string(payload.get("id_token")),
            last_refresh_at=_parse_datetime(payload.get("last_refresh_at") or payload.get("last_refresh")),
            refresh_state=_clean_string(payload.get("refresh_state")),
            retry_at=_parse_datetime(payload.get("retry_at")),
            recovery_not_before=_parse_datetime(payload.get("recovery_not_before")),
        )

    def to_secret_json(self) -> str:
        payload = {
            "access_token": self.access_token,
            "refresh_token": self.refresh_token,
            "expires_at": self.expires_at.astimezone(UTC).isoformat() if self.expires_at else None,
            "account_id": self.account_id,
            "workspace_id": self.workspace_id,
            "id_token": self.id_token,
            "last_refresh_at": self.last_refresh_at.isoformat() if self.last_refresh_at else None,
            "refresh_state": self.refresh_state,
            "retry_at": self.retry_at.isoformat() if self.retry_at else None,
            "recovery_not_before": self.recovery_not_before.isoformat() if self.recovery_not_before else None,
        }
        return json.dumps(
            {key: value for key, value in payload.items() if value is not None}, separators=(",", ":"), sort_keys=True
        )

    def needs_refresh(self, now: datetime | None = None, lead: timedelta = REFRESH_LEAD) -> bool:
        now = now or datetime.now(UTC)
        if self.last_refresh_at and self.last_refresh_at <= now - MAX_REFRESH_AGE:
            return True
        if self.expires_at is None:
            # Legacy opaque tokens get one bootstrap refresh. A successful exchange
            # without expiry is then governed by age and 401s, not by each poll.
            return self.last_refresh_at is None
        if self.last_refresh_at:
            # Don't continuously rotate legitimate short-lived tokens.
            lead = min(lead, max(timedelta(0), (self.expires_at - self.last_refresh_at) / 2))
        return self.expires_at <= now + lead


class CodexAdapter(ProviderAdapter):
    id = "codex"
    name = "OpenAI Codex"
    description = (
        "ChatGPT OAuth Codex rate-limit windows from the wham usage endpoint. Store access + refresh tokens encrypted."
    )
    default_base_url = "https://chatgpt.com"
    metric_names = [
        "plan_type",
        "session_remaining_percent",
        "session_reset_at",
        "weekly_remaining_percent",
        "weekly_reset_at",
        "limit_reached",
        "reset_credits_available",
        "review_session_remaining_percent",
        "review_weekly_remaining_percent",
    ]
    alert_metrics = [
        {"metric": "session_remaining_percent", "label": "Session remaining", "unit": "%", "direction": "decreasing"},
        {"metric": "weekly_remaining_percent", "label": "Weekly remaining", "unit": "%", "direction": "decreasing"},
        {
            "metric": "monthly_remaining_percent",
            "label": "Monthly remaining (via T3 Code)",
            "unit": "%",
            "direction": "decreasing",
        },
        {
            "metric": "credit_limit_remaining_percent",
            "label": "Credit limit remaining (via T3 Code)",
            "unit": "%",
            "direction": "decreasing",
        },
        {
            "metric": "review_session_remaining_percent",
            "label": "Review session remaining",
            "unit": "%",
            "direction": "decreasing",
        },
        {
            "metric": "review_weekly_remaining_percent",
            "label": "Review weekly remaining",
            "unit": "%",
            "direction": "decreasing",
        },
        {
            "metric": "reset_credits_available",
            "label": "Reset credits available",
            "unit": "credits",
            "direction": "decreasing",
        },
    ]
    analytics = analytics_spec(
        supported=True,
        native_history=False,
        metrics={
            "session_remaining_percent": metric_spec(
                type_="remaining",
                unit="%",
                direction="decreasing",
                maximum=100,
                reset_metric="session_reset_at",
                window="session",
                utilization=True,
            ),
            "weekly_remaining_percent": metric_spec(
                type_="remaining",
                unit="%",
                direction="decreasing",
                maximum=100,
                reset_metric="weekly_reset_at",
                window="week",
                utilization=True,
                overview=True,
            ),
            "review_session_remaining_percent": metric_spec(
                type_="remaining",
                unit="%",
                direction="decreasing",
                maximum=100,
                reset_metric="review_session_reset_at",
                window="session",
            ),
            "review_weekly_remaining_percent": metric_spec(
                type_="remaining",
                unit="%",
                direction="decreasing",
                maximum=100,
                reset_metric="review_weekly_reset_at",
                window="week",
            ),
            # Reported through T3 Code for plans that have these windows.
            **{
                f"{name}_remaining_percent": metric_spec(
                    type_="remaining",
                    unit="%",
                    direction="decreasing",
                    maximum=100,
                    reset_metric=f"{name}_reset_at",
                    window="month",
                    utilization=True,
                )
                for name in ("monthly", "credit_limit")
            },
            "reset_credits_available": metric_spec(type_="balance", unit="credits", direction="decreasing"),
        },
    )

    def __init__(
        self,
        api_key: str,
        base_url: str | None = None,
        timeout: float = 20.0,
        extra: dict[str, Any] | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        super().__init__(api_key, base_url=base_url, timeout=timeout, extra=extra)
        self.credentials = CodexCredentials.from_secret_json(api_key, self.extra)
        self._transport = transport
        self.refresh_credentials: Callable[[CodexCredentials, bool], Awaitable[CodexCredentials]] | None = None
        self.record_usage_success: Callable[[CodexCredentials], Awaitable[None]] | None = None

    async def fetch_usage(self) -> ProviderUsage:
        refresher = self.refresh_credentials
        original = self.credentials
        refreshed = False
        if refresher:
            self.credentials = await refresher(original, False)
            refreshed = self.credentials.last_refresh_at != original.last_refresh_at
        used = self.credentials
        response = await self._usage_request()
        recovering = self.credentials.recovery_not_before
        cooling_down = recovering is not None and recovering > datetime.now(UTC)
        if (
            response.status_code == 401
            and not _account_error(response)
            and refresher
            and not refreshed
            and not cooling_down
        ):
            self.credentials = await refresher(self.credentials, True)
            refreshed = True
            response = await self._usage_request()
        if not response.is_success:
            raise _usage_error(response, refreshed=refreshed or cooling_down, managed=refresher is not None)
        data = _response_object(response)
        if data is None:
            raise _http_error(response, INVALID_RESPONSE, "Codex returned invalid JSON", "parse_response", False)
        if not _looks_like_usage_payload(data):
            raise ProviderError(
                category=SCHEMA_CHANGED,
                message="OpenAI returned Codex usage data in an unsupported format.",
                stage="parse_response",
                retryable=False,
            )
        usage = self.parse_usage(_scrub_usage(data, self.credentials, original, used))
        if self.record_usage_success and (
            self.credentials.recovery_not_before or self.credentials.refresh_state in {ACCOUNT_ACCESS, CONFIGURATION}
        ):
            await self.record_usage_success(self.credentials)
        return usage

    async def _usage_request(self) -> httpx.Response:
        headers = {
            "Authorization": f"Bearer {self.credentials.access_token}",
            "Accept": "application/json",
            "OpenAI-Beta": "codex-1",
            "originator": "codex_cli_rs",
        }
        if self.credentials.account_id:
            headers["ChatGPT-Account-ID"] = self.credentials.account_id
        async with httpx.AsyncClient(timeout=self.timeout, transport=self._transport) as client:
            try:
                return await client.get(f"{self.base_url}/backend-api/wham/usage", headers=headers)
            except httpx.TransportError as exc:
                raise classify_exception(exc, stage="fetch_usage") from None
            except (httpx.InvalidURL, UnicodeError, httpx.DecodingError):
                raise ProviderError(
                    category=CONFIGURATION, message="Invalid Codex usage request or response", stage="fetch_usage"
                ) from None

    async def exchange_credentials(self, credentials: CodexCredentials) -> CodexCredentials:
        payload = {
            "client_id": OPENAI_OAUTH_CLIENT_ID,
            "grant_type": "refresh_token",
            "refresh_token": credentials.refresh_token,
        }
        try:
            # HTTPX timeouts are per phase; also bound the entire exchange.
            async with asyncio.timeout(self.timeout):
                async with httpx.AsyncClient(timeout=self.timeout, transport=self._transport) as client:
                    response = await client.post(
                        OPENAI_OAUTH_TOKEN_URL, json=payload, headers={"Accept": "application/json"}
                    )
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout) as exc:
            error = classify_exception(exc, stage="oauth_refresh")
            raise CodexRefreshError(
                category=error.category, message=error.message, stage=error.stage, retryable=True
            ) from None
        except (TimeoutError, httpx.RequestError) as exc:
            category = (
                TIMEOUT if isinstance(exc, (TimeoutError, httpx.TimeoutException)) else classify_exception(exc).category
            )
            raise _uncertain_refresh(category) from None
        if not response.is_success:
            raise _refresh_error(response)
        data = _response_object(response)
        access_token = _clean_string(data.get("access_token")) if data else None
        if not access_token:
            raise _uncertain_refresh(INVALID_RESPONSE, response.status_code)
        return replace(
            credentials,
            access_token=access_token,
            refresh_token=_clean_string(data.get("refresh_token")) or credentials.refresh_token,
            expires_at=_expires_at_from_response(data) or _jwt_expiry(access_token),
            id_token=_clean_string(data.get("id_token")) or credentials.id_token,
            account_id=credentials.account_id
            or _clean_string(data.get("account_id") or data.get("chatgpt_account_id") or data.get("workspace_id")),
            workspace_id=credentials.workspace_id or _clean_string(data.get("workspace_id")),
            last_refresh_at=datetime.now(UTC),
            refresh_state=None,
            retry_at=None,
        )

    @staticmethod
    def parse_usage(data: dict[str, Any]) -> ProviderUsage:
        plan = _clean_string(data.get("plan_type") or _deep_get(data, "summary", "plan")) or "Codex"
        codex_limit = _find_limit(data, "codex") or data.get("rate_limit") or data.get("rate_limits") or {}
        review_limit = _find_limit(data, "code_review") or _find_review_limit(data) or {}
        session = _window(codex_limit, "primary_window")
        weekly = _window(codex_limit, "secondary_window")
        review_session = _window(review_limit, "primary_window")
        review_weekly = _window(review_limit, "secondary_window")
        metrics = [Metric("plan_type", plan)]
        if session["reported"]:
            metrics.append(Metric("session_remaining_percent", _remaining_percent(session["used_percent"]), "%", 100))
        if session["reset_at"]:
            metrics.append(Metric("session_reset_at", session["reset_at"]))
        if weekly["reported"]:
            metrics.append(Metric("weekly_remaining_percent", _remaining_percent(weekly["used_percent"]), "%", 100))
        if weekly["reset_at"]:
            metrics.append(Metric("weekly_reset_at", weekly["reset_at"]))
        metrics.append(Metric("limit_reached", bool(codex_limit.get("limit_reached"))))
        reset_credits = _reset_credits(data, codex_limit)
        if reset_credits is not None:
            metrics.append(Metric("reset_credits_available", reset_credits))
        if review_limit:
            metrics.append(Metric("review_limit_reached", bool(review_limit.get("limit_reached"))))
            if review_session["reported"]:
                metrics.append(
                    Metric(
                        "review_session_remaining_percent", _remaining_percent(review_session["used_percent"]), "%", 100
                    )
                )
            if review_session["reset_at"]:
                metrics.append(Metric("review_session_reset_at", review_session["reset_at"]))
            if review_weekly["reported"]:
                metrics.append(
                    Metric(
                        "review_weekly_remaining_percent", _remaining_percent(review_weekly["used_percent"]), "%", 100
                    )
                )
            if review_weekly["reset_at"]:
                metrics.append(Metric("review_weekly_reset_at", review_weekly["reset_at"]))
        summary_parts = []
        if session["used_percent"] is not None:
            summary_parts.append(f"{_format_number(_remaining_percent(session['used_percent']))}% session left")
        if weekly["used_percent"] is not None:
            summary_parts.append(f"{_format_number(_remaining_percent(weekly['used_percent']))}% weekly left")
        summary = f"{plan} - {', '.join(summary_parts)}" if summary_parts else f"{plan} Codex usage available"
        # Window lengths as Codex reports them, and any usage it sent outside
        # 0-100%, for dashboard pacing. Kept out of the metrics so that analytics,
        # health and alerts never see them.
        lengths = {
            name: {key: window[key] for key in ("window_seconds", "reported_used_percent") if window[key] is not None}
            for name, window in (
                ("session", session),
                ("weekly", weekly),
                ("review_session", review_session),
                ("review_weekly", review_weekly),
            )
            if (window["window_seconds"] is not None or window["reported_used_percent"] is not None)
            and (review_limit or not name.startswith("review_"))
        }
        # Always set, so a key of the same name from Codex itself is never read as ours.
        return ProviderUsage(status="healthy", summary=summary, metrics=metrics, raw={**data, "quota_windows": lengths})


def _remaining_percent(used_percent: float | int | None) -> float | int | None:
    if used_percent is None:
        return None
    remaining = max(0, min(100, 100 - used_percent))
    if isinstance(used_percent, int) or remaining.is_integer():
        return int(remaining)
    return remaining


def _clean_string(value: Any) -> str | None:
    if isinstance(value, str):
        stripped = value.strip()
        return stripped or None
    return None


def _parse_datetime(value: Any) -> datetime | None:
    try:
        if isinstance(value, int | float) and not isinstance(value, bool):
            return datetime.fromtimestamp(value, UTC)
        if not isinstance(value, str) or not value.strip():
            return None
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        return parsed.astimezone(UTC) if parsed.tzinfo else parsed.replace(tzinfo=UTC)
    except (ValueError, OverflowError, OSError):
        return None


def _expires_at_from_response(data: dict[str, Any]) -> datetime | None:
    expires_at = _parse_datetime(data.get("expires_at"))
    if expires_at:
        return expires_at
    try:
        expires_in = float(data.get("expires_in"))
        if not isinstance(data.get("expires_in"), bool) and math.isfinite(expires_in) and expires_in > 0:
            return datetime.now(UTC) + timedelta(seconds=expires_in)
    except (TypeError, ValueError, OverflowError):
        pass
    return None


def _jwt_expiry(access_token: str) -> datetime | None:
    # Unverified claims are a scheduling hint only, not authentication or identity.
    parts = access_token.split(".")
    if len(parts) != 3 or len(parts[1]) > 16_384:
        return None
    try:
        payload = parts[1] + "=" * (-len(parts[1]) % 4)
        data = json.loads(base64.urlsafe_b64decode(payload))
        exp = data.get("exp") if isinstance(data, dict) else None
        if isinstance(exp, int | float) and not isinstance(exp, bool):
            return datetime.fromtimestamp(exp, UTC)
    except (ValueError, OverflowError, OSError):
        pass
    return None


def _response_object(response: httpx.Response) -> dict | None:
    try:
        data = response.json()
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _error_codes(response: httpx.Response) -> set[str]:
    data = _response_object(response) or {}
    error = data.get("error")
    detail = data.get("detail")
    nested = [item.get("code") for item in (error, detail) if isinstance(item, dict)]
    return {
        value.strip().lower()
        for value in [error, detail, data.get("code"), data.get("error_code"), *nested]
        if isinstance(value, str) and len(value) <= 80
    }


def _account_error(response: httpx.Response) -> str | None:
    codes = _error_codes(response)
    return next((message for code, message in ACCOUNT_ERRORS.items() if code in codes), None)


def _http_error(response, category, message, stage, retryable, *, error_cls=ProviderError):
    # Never attach upstream body, headers, URL, or error text to diagnostics.
    return error_cls(
        category=category, message=message, http_status=response.status_code, stage=stage, retryable=retryable
    )


def _usage_error(response: httpx.Response, *, refreshed: bool, managed: bool) -> ProviderError:
    status = response.status_code
    category, retryable = classify_http_status(status)
    account_error = _account_error(response) if status in (401, 403) else None
    message = "Codex request failed"
    if account_error or status == 403 or (status == 401 and refreshed):
        category = ACCOUNT_ACCESS
        message = account_error or "Codex usage access denied by ChatGPT"
    elif status == 401:
        message = "Codex access token rejected"
        if not managed:
            message += "; save the provider to enable automatic recovery"
    elif status == 429:
        message = "Codex rate limited"
    elif status == 404:
        message = "Codex usage endpoint not found or changed"
    elif status >= 500:
        message = "OpenAI upstream error"
    return _http_error(response, category, message, "fetch_usage", retryable)


def _uncertain_refresh(category: str, status: int | None = None) -> CodexRefreshError:
    error = CodexRefreshError(
        category=category,
        message="Codex OAuth refresh outcome is unknown; reconnect before attempting another refresh",
        http_status=status,
        stage="oauth_refresh",
        retryable=False,
    )
    error.outcome_unknown = True
    return error


def _refresh_error(response: httpx.Response) -> CodexRefreshError:
    status = response.status_code
    category, retryable = classify_http_status(status)
    codes = _error_codes(response)
    stage = "oauth_refresh"
    if status in (400, 401, 403) and codes & PERMANENT_REFRESH_ERRORS:
        error = _http_error(
            response,
            AUTHENTICATION,
            "Codex refresh token rejected; reconnect the provider",
            stage,
            False,
            error_cls=CodexRefreshError,
        )
        error.terminal = True
        return error
    if status >= 500 and codes & {"temporarily_unavailable", "server_error"}:
        # A structured OAuth error explicitly rejects the grant. A generic
        # server/gateway failure may instead have lost a successful response.
        return _http_error(
            response, category, "Codex OAuth is temporarily unavailable", stage, True, error_cls=CodexRefreshError
        )
    if status >= 500 or status == 408:
        return _uncertain_refresh(category, status)
    if status == 429:
        error = _http_error(response, category, "Codex OAuth rate limited", stage, True, error_cls=CodexRefreshError)
        retry_after = response.headers.get("retry-after", "")
        try:
            if retry_after.isascii() and retry_after.isdecimal():
                delay = timedelta(seconds=min(int(retry_after), 86_400))
            else:
                delay = parsedate_to_datetime(retry_after).astimezone(UTC) - datetime.now(UTC)
            error.retry_delay = max(error.retry_delay, min(delay, timedelta(days=1)))
        except (ValueError, OverflowError):
            pass
        return error
    account_error = _account_error(response)
    if account_error or status == 403:
        return _http_error(
            response,
            ACCOUNT_ACCESS,
            account_error or "Codex OAuth access denied by OpenAI",
            stage,
            False,
            error_cls=CodexRefreshError,
        )
    return _http_error(
        response,
        CONFIGURATION if status in (400, 401) else category,
        "OpenAI rejected the Codex refresh request",
        stage,
        retryable,
        error_cls=CodexRefreshError,
    )


def _scrub_usage(data: dict, *bundles: CodexCredentials) -> dict:
    secrets = sorted(
        {
            token
            for bundle in bundles
            for token in (bundle.access_token, bundle.refresh_token, bundle.id_token)
            if token
        },
        key=len,
        reverse=True,
    )

    def scrub(value):
        if isinstance(value, dict):
            return {key: scrub(item) for key, item in value.items() if key.lower() not in TOKEN_FIELDS}
        if isinstance(value, list):
            return [scrub(item) for item in value]
        if isinstance(value, str):
            for token in secrets:
                if token in value:
                    return "[REDACTED]"
        return value

    return scrub(data)


def _deep_get(data: dict[str, Any], *keys: str) -> Any:
    value: Any = data
    for key in keys:
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    return value


def _looks_like_usage_payload(data: Any) -> bool:
    """Whether a response has any recognizable Codex usage structure.

    A totally unexpected shape (HTML, an unrelated JSON envelope, or an empty
    non-dict) is treated as an unsupported schema so the caller can report a
    user-safe message instead of silently producing an empty snapshot.
    """
    if not isinstance(data, dict):
        return False
    recognized = {
        "plan_type",
        "rate_limit",
        "rate_limits",
        "rate_limits_by_limit_id",
        "rate_limit_reset_credits",
        "additional_rate_limits",
        "code_review_rate_limit",
        "summary",
    }
    return any(key in data for key in recognized)


def _find_limit(data: dict[str, Any], limit_id: str) -> dict[str, Any] | None:
    by_id = data.get("rate_limits_by_limit_id")
    if isinstance(by_id, dict) and isinstance(by_id.get(limit_id), dict):
        return by_id[limit_id]
    return None


def _find_review_limit(data: dict[str, Any]) -> dict[str, Any] | None:
    direct = data.get("code_review_rate_limit")
    if isinstance(direct, dict):
        return direct
    for item in data.get("additional_rate_limits") or []:
        if not isinstance(item, dict):
            continue
        haystack = " ".join(
            str(item.get(key, "")) for key in ("id", "name", "label", "quotaFamily", "quota_family")
        ).lower()
        if "review" in haystack:
            return item
    return None


def _raw_percent(value: Any) -> float | int | None:
    """A finite percentage as Codex sent it, before any clamping, or None."""
    if isinstance(value, str):
        cleaned = value.strip().removesuffix("%").strip()
        try:
            value = float(cleaned)
        except ValueError:
            return None
    if not isinstance(value, int | float) or isinstance(value, bool):
        return None
    # NaN and infinities are no reading. Clamped, NaN would pass as 100% used.
    if not math.isfinite(value):
        return None
    return value


def _coerce_percent(value: Any) -> float | int | None:
    value = _raw_percent(value)
    if value is None:
        return None
    value = max(0, min(100, value))
    if isinstance(value, int) or float(value).is_integer():
        return int(value)
    return float(value)


def _window_candidates(limit: dict[str, Any], key: str) -> list[Any]:
    if key == "primary_window":
        aliases = ("primary_window", "session_window", "current_window", "primary", "session")
        tokens = ("primary", "session", "current")
    else:
        aliases = ("secondary_window", "weekly_window", "week_window", "weekly", "week", "secondary")
        tokens = ("secondary", "weekly", "week")
    candidates = [limit.get(alias) for alias in aliases]
    for collection_key in ("windows", "rate_limit_windows", "rateLimitWindows"):
        windows = limit.get(collection_key)
        if not isinstance(windows, list):
            continue
        for item in windows:
            if not isinstance(item, dict):
                continue
            haystack = " ".join(
                str(item.get(name, ""))
                for name in ("id", "key", "name", "label", "type", "window", "window_type", "windowType")
            ).lower()
            if any(token in haystack for token in tokens):
                candidates.append(item)
    return [candidate for candidate in candidates if isinstance(candidate, dict)]


def _normalize_reset_at(value: Any) -> str | None:
    """Normalize a provider reset timestamp to a UTC ISO-8601 string.

    Preserves provider-supplied ISO strings verbatim, converts numeric Unix
    timestamps (seconds since epoch) to a UTC ISO-8601 string, and returns
    ``None`` for anything unusable (missing, boolean, or non-finite/out-of-range
    numbers) so callers never fabricate a reset time.
    """
    if isinstance(value, str):
        return value.strip() or None
    if isinstance(value, bool):
        return None
    if isinstance(value, int | float):
        try:
            timestamp = float(value)
        except (TypeError, ValueError):
            return None
        if not math.isfinite(timestamp):
            return None
        try:
            return datetime.fromtimestamp(timestamp, tz=UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (OverflowError, OSError, ValueError):
            return None
    return None


def _window(limit: Any, key: str) -> dict[str, Any]:
    if not isinstance(limit, dict):
        return {
            "used_percent": None,
            "reset_at": None,
            "reported": False,
            "window_seconds": None,
            "reported_used_percent": None,
        }
    candidates = _window_candidates(limit, key)
    for window in candidates:
        used = raw_used = None
        for used_key in ("used_percent", "percent_used", "usage_percent", "used_pct", "usedPct", "usagePct"):
            used = _coerce_percent(window.get(used_key))
            if used is not None:
                raw_used = _raw_percent(window.get(used_key))
                break
        if used is None:
            for remaining_key in ("remaining_percent", "percent_remaining", "remaining_pct", "remainingPct"):
                remaining = _coerce_percent(window.get(remaining_key))
                if remaining is not None:
                    used = 100 - remaining
                    raw_used = 100 - _raw_percent(window.get(remaining_key))
                    break
        reset_at = _normalize_reset_at(
            window.get("reset_at") or window.get("resets_at") or window.get("resetAt") or window.get("reset_time")
        )
        if used is not None or reset_at is not None:
            return {
                "used_percent": used,
                "reset_at": reset_at,
                "reported": True,
                "window_seconds": _window_seconds(window.get("limit_window_seconds")),
                # The metrics hold the value clamped to 0-100. What Codex sent is
                # kept only when clamping changed it, so pacing can reject it.
                "reported_used_percent": raw_used if raw_used is not None and raw_used != used else None,
            }
    # Null or absent means the plan has no such window; an object without usable
    # fields means the window applies but its usage is missing.
    return {
        "used_percent": None,
        "reset_at": None,
        "reported": any(candidates),
        "window_seconds": None,
        "reported_used_percent": None,
    }


# The longest window length accepted from Codex: a little over a year.
MAX_WINDOW_SECONDS = 366 * 86_400


def _window_seconds(value: Any) -> int | None:
    """The window length Codex reports, or None. Never guessed from the window's position."""
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        return None
    if not float(value).is_integer() or not 0 < value <= MAX_WINDOW_SECONDS:
        return None
    return int(value)


def _reset_credits(data: dict[str, Any], codex_limit: Any) -> int | None:
    """Banked rate-limit resets, or None when Codex did not report a usable count.

    A boolean, negative or fractional count is no count: it is left out rather
    than shown as a confirmed number.
    """
    for source in (codex_limit, data):
        if not isinstance(source, dict):
            continue
        credits = source.get("rate_limit_reset_credits")
        count = credits.get("available_count") if isinstance(credits, dict) else None
        if isinstance(count, int) and not isinstance(count, bool) and count >= 0:
            return count
    return None


def _format_number(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return f"{value:g}" if isinstance(value, int | float) else str(value)
