from datetime import timedelta
from functools import lru_cache
from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_SESSION_IDLE_HOURS = 30 * 24
DEFAULT_SESSION_LIFETIME_HOURS = 90 * 24
DEFAULT_API_SESSION_HOURS = 24
# Browsers keep a cookie for at most 400 days.
MAX_SESSION_HOURS = 400 * 24


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")
    app_name: str = "Usage Dashboard"
    app_version: str = Field(default="unknown", alias="APP_VERSION")
    api_v1_prefix: str = "/api/v1"
    database_url: str = "sqlite+aiosqlite:///./usage-dashboard.db"
    encryption_key: str = Field(..., min_length=32)
    # Fixed session lifetime of earlier releases. Still honored when set.
    admin_session_expire_hours: int | None = Field(default=None, ge=1)
    admin_session_idle_timeout_hours: int | None = Field(default=None, ge=1, le=MAX_SESSION_HOURS)
    admin_session_max_lifetime_hours: int | None = Field(default=None, ge=1, le=MAX_SESSION_HOURS)
    admin_recovery_code_expire_minutes: int = Field(default=30, ge=1)
    backend_cors_origins: str = "http://localhost:3000,http://127.0.0.1:3000"
    request_timeout_seconds: float = 20.0
    snapshot_retention_days: int = 180
    analytics_hourly_retention_days: int = 365
    auto_poll_enabled: bool = True
    auto_poll_interval_minutes: int = Field(default=60, ge=1)
    custom_http_allowed_hosts_raw: str = Field(default="", alias="CUSTOM_HTTP_ALLOWED_HOSTS")
    homepage_allowed_hosts_raw: str = Field(default="", alias="HOMEPAGE_ALLOWED_HOSTS")
    codex_browser_oauth_auto_capture_enabled: bool = Field(
        default=False, alias="CODEX_BROWSER_OAUTH_AUTO_CAPTURE_ENABLED"
    )

    @field_validator(
        "admin_session_expire_hours",
        "admin_session_idle_timeout_hours",
        "admin_session_max_lifetime_hours",
        mode="before",
    )
    @classmethod
    def _blank_is_unset(cls, value):
        # Compose passes variables that are not set as empty strings.
        return None if isinstance(value, str) and not value.strip() else value

    @model_validator(mode="after")
    def _check_session_limits(self):
        idle, lifetime = self.admin_session_limits
        if idle > lifetime:
            raise ValueError("ADMIN_SESSION_IDLE_TIMEOUT_HOURS must not exceed ADMIN_SESSION_MAX_LIFETIME_HOURS")
        return self

    @property
    def admin_session_is_fixed(self) -> bool:
        """Only the old setting is present: sessions end a fixed time after sign-in."""
        return (
            self.admin_session_expire_hours is not None
            and self.admin_session_idle_timeout_hours is None
            and self.admin_session_max_lifetime_hours is None
        )

    @property
    def admin_session_limits(self) -> tuple[timedelta, timedelta]:
        """Inactivity timeout and absolute lifetime of browser sessions."""
        if self.admin_session_is_fixed:
            fixed = timedelta(hours=self.admin_session_expire_hours)
            return fixed, fixed
        lifetime = self.admin_session_max_lifetime_hours or DEFAULT_SESSION_LIFETIME_HOURS
        idle = self.admin_session_idle_timeout_hours or min(DEFAULT_SESSION_IDLE_HOURS, lifetime)
        return timedelta(hours=idle), timedelta(hours=lifetime)

    @property
    def admin_api_session_lifetime(self) -> timedelta:
        """Fixed lifetime of the bearer token that a sign-in outside the browser returns."""
        return timedelta(hours=self.admin_session_expire_hours or DEFAULT_API_SESSION_HOURS)

    @staticmethod
    def _parse_hosts(value: str) -> set[str]:
        return {host.strip().rstrip(".").lower() for host in value.split(",") if host.strip()}

    @property
    def custom_http_allowed_hosts(self) -> set[str]:
        return self._parse_hosts(self.custom_http_allowed_hosts_raw)

    @property
    def homepage_allowed_hosts(self) -> set[str]:
        return self._parse_hosts(self.homepage_allowed_hosts_raw)

    @property
    def cors_origins(self) -> list[str]:
        return [o.strip() for o in self.backend_cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()
