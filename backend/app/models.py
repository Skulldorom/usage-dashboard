from datetime import datetime
from sqlalchemy import (
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.mutable import MutableDict, MutableList
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship
from sqlalchemy.types import JSON


def json_type():
    return JSON().with_variant(JSONB, "postgresql")


class Base(DeclarativeBase):
    pass


class AdminCredential(Base):
    __tablename__ = "admin_credentials"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    password_hash: Mapped[str] = mapped_column(Text)
    # Unused since sessions moved to ``AdminSession``; kept empty for older releases.
    session_tokens: Mapped[list] = mapped_column(MutableList.as_mutable(json_type()), default=list)
    setup_code_hash: Mapped[str | None] = mapped_column(Text, nullable=True)
    setup_code_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    reset_code_hash: Mapped[str | None] = mapped_column(Text, nullable=True)
    reset_code_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class AdminSession(Base):
    """One signed-in browser or API client. Only the hash of its token is stored.

    ``expires_at`` is the inactivity deadline and moves with activity, but never
    past ``absolute_expires_at``, which is fixed at sign-in. Revoked sessions are
    deleted.
    """

    __tablename__ = "admin_sessions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_active_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    absolute_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class ApiToken(Base):
    __tablename__ = "api_tokens"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    token_prefix: Mapped[str] = mapped_column(String(16))
    scopes: Mapped[list] = mapped_column(MutableList.as_mutable(json_type()), default=list)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class ProviderConfig(Base):
    __tablename__ = "provider_configs"
    __table_args__ = (UniqueConstraint("provider", "label", name="uq_provider_label"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    provider: Mapped[str] = mapped_column(String(32), index=True)
    label: Mapped[str] = mapped_column(String(120))
    encrypted_api_key: Mapped[str] = mapped_column(Text)
    base_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    extra: Mapped[dict] = mapped_column(MutableDict.as_mutable(json_type()), default=dict)
    # Incremented only when credentials or usage scope changes. Snapshots and
    # observations from older revisions remain available as separate history.
    usage_revision: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    alert_thresholds: Mapped[list] = mapped_column(MutableList.as_mutable(json_type()), default=list)
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    is_visible: Mapped[bool] = mapped_column(Boolean, default=True)
    display_order: Mapped[int] = mapped_column(Integer, default=0)
    # Where measurements come from: "direct" (this provider's own adapter or
    # collector) or "t3_code" (see T3Binding). Changing it starts a new revision.
    source: Mapped[str] = mapped_column(String(16), default="direct", server_default="direct", nullable=False)
    pricing_model: Mapped[str] = mapped_column(String(16), default="payg", server_default="payg")
    subscription_amount: Mapped[float | None] = mapped_column(Numeric(12, 4), nullable=True)
    subscription_currency: Mapped[str] = mapped_column(String(3), default="USD", server_default="USD")
    billing_cadence: Mapped[str | None] = mapped_column(String(16), nullable=True)
    billing_anchor: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    snapshots: Mapped[list["UsageSnapshot"]] = relationship(back_populates="config", cascade="all, delete-orphan")


class CodexRefreshOwnership(Base):
    __tablename__ = "codex_refresh_ownership"
    fingerprint: Mapped[bytes] = mapped_column(LargeBinary(32), primary_key=True)
    # NULL denotes a retired or quarantined token. Keep the tombstone after
    # rotation, replacement or deletion so stale bundles cannot be imported.
    config_id: Mapped[int | None] = mapped_column(ForeignKey("provider_configs.id", ondelete="SET NULL"), unique=True)


class ClaudeCodeCollector(Base):
    """Collector credential and merged quota state for one Claude Code provider.

    Holds no Anthropic credential. ``token_hash`` is the hash of a Usage
    Dashboard ingestion token; NULL means never issued or revoked.
    """

    __tablename__ = "claude_code_collectors"
    provider_config_id: Mapped[int] = mapped_column(
        ForeignKey("provider_configs.id", ondelete="CASCADE"), primary_key=True, autoincrement=False
    )
    token_hash: Mapped[str | None] = mapped_column(String(64), unique=True, index=True, nullable=True)
    token_prefix: Mapped[str | None] = mapped_column(String(16), nullable=True)
    token_created_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    token_revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    collector_version: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # These deliberately stay separate: a live collector, a delivered snapshot,
    # a CLI callback and a changed quota are four different facts.
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_delivery_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_payload_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_error: Mapped[str | None] = mapped_column(String(64), nullable=True)
    last_error_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Readings are accepted only when captured under this epoch. A reset issues a
    # new one, which holds regardless of either machine's clock.
    quota_epoch: Mapped[str | None] = mapped_column(String(32), nullable=True)
    quota_reset_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Per-window merged state; see app.providers.claude_code.merge_window.
    windows: Mapped[dict] = mapped_column(json_type(), default=dict, server_default="{}")


class T3Connection(Base):
    """A T3 Code server whose already collected quota snapshots may be imported.

    A connection source, not a provider: accounts found on it are bound to
    ordinary provider configs through ``T3Binding``.
    """

    __tablename__ = "t3_connections"
    # A removed connection's id is never given to another one, whose settings a
    # session that is still ending could then write to.
    __table_args__ = {"sqlite_autoincrement": True}
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(120), unique=True)
    base_url: Mapped[str] = mapped_column(String(255))
    encrypted_token: Mapped[str] = mapped_column(Text)
    trusted_private: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    allow_unaudited_version: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    sync_interval_seconds: Mapped[int] = mapped_column(Integer, default=60, server_default="60")
    stale_after_minutes: Mapped[int] = mapped_column(Integer, default=15, server_default="15")
    # Incremented on every settings change so a sync that started under the old
    # settings can never write its result.
    revision: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    # Pinned on first contact and checked before the token is ever sent.
    environment_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    server_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    token_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_failure_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    # A code from app.t3code.client.ERROR_MESSAGES, never upstream text.
    latest_error: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class T3Binding(Base):
    """Ties one provider config to one account on one T3 Code provider instance."""

    __tablename__ = "t3_bindings"
    __table_args__ = (UniqueConstraint("connection_id", "instance_id", name="uq_t3_binding_instance"),)
    provider_config_id: Mapped[int] = mapped_column(
        ForeignKey("provider_configs.id", ondelete="CASCADE"), primary_key=True, autoincrement=False
    )
    # NULL after the connection was removed: history stays, nothing is imported.
    connection_id: Mapped[int | None] = mapped_column(ForeignKey("t3_connections.id", ondelete="SET NULL"))
    instance_id: Mapped[str] = mapped_column(String(64))
    driver: Mapped[str] = mapped_column(String(64))
    # Keyed hashes "<login>:<workspace>"; the email address itself is never stored.
    account_key: Mapped[str] = mapped_column(String(140), unique=True)
    # Per-window last known state; see app.t3code.importer.merge_windows.
    windows: Mapped[dict] = mapped_column(json_type(), default=dict, server_default="{}")
    # T3's own timestamp for the reading, kept apart from when it was imported.
    observed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    imported_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    recorded_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    problem: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # Reset credits from the newest accepted reading, or None when it had none;
    # see app.t3code.importer.apply_credits. Never carried over from an older reading.
    reset_credits: Mapped[dict | None] = mapped_column(json_type(), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class UsageSnapshot(Base):
    __tablename__ = "usage_snapshots"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    provider_config_id: Mapped[int] = mapped_column(ForeignKey("provider_configs.id", ondelete="CASCADE"))
    provider: Mapped[str] = mapped_column(String(32), index=True)
    # Null denotes a legacy snapshot created before revision isolation.
    config_revision: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(32))
    summary: Mapped[str] = mapped_column(String(255))
    metrics: Mapped[list] = mapped_column(MutableList.as_mutable(json_type()), default=list)
    raw: Mapped[dict] = mapped_column(MutableDict.as_mutable(json_type()), default=dict)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Normalized, sanitized error diagnostics (category, message, http_status,
    # stage, retryable, occurred_at) for the Settings/health UI. Never holds raw
    # upstream payloads or credentials.
    error_details: Mapped[dict | None] = mapped_column(MutableDict.as_mutable(json_type()), nullable=True)
    checked_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    config: Mapped[ProviderConfig] = relationship(back_populates="snapshots")


# Keep this inference target aligned with Alembic 0014. Literal expressions
# and predicate are required for both dialects to match the partial index.
_NATIVE_OBSERVATION_PREDICATE = text("source IN ('native', 'native_grouped')")
NATIVE_OBSERVATION_IDENTITY_INDEX = Index(
    "ux_usage_observations_native_identity",
    "provider_config_id",
    text("coalesce(config_revision, 1)"),
    "source",
    "metric",
    "observed_at",
    text("coalesce(model, '')"),
    text("coalesce(provider_mapping, '')"),
    text("coalesce(profile, '')"),
    unique=True,
    sqlite_where=_NATIVE_OBSERVATION_PREDICATE,
    postgresql_where=_NATIVE_OBSERVATION_PREDICATE,
)


class UsageObservation(Base):
    """Normalized analytics observation derived from snapshots, native history,
    or an external data source (e.g. Hermes telemetry)."""

    __tablename__ = "usage_observations"
    __table_args__ = (
        # A provider may refresh the same completed daily bucket concurrently.
        # Group dimensions are part of identity; NULL dimensions are normalized
        # so account rows and each independent breakdown remain distinct.
        NATIVE_OBSERVATION_IDENTITY_INDEX,
        # Idempotency guard for data-source telemetry: within a single data
        # source, each source event ID is unique. Provider observations leave
        # data_source_id/source_event_id NULL, so the partial predicate keeps
        # them (and provider-only rows) untouched. Scoped to data_source_id so
        # two Hermes instances may legitimately reuse the same event ID.
        Index(
            "ux_usage_observations_source_event",
            "data_source_id",
            "source_event_id",
            unique=True,
            sqlite_where=text("data_source_id IS NOT NULL AND source_event_id IS NOT NULL"),
            postgresql_where=text("data_source_id IS NOT NULL AND source_event_id IS NOT NULL"),
        ),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    # Provider-backed observations link to a provider config; data-source
    # observations (source="hermes") link to a data source instead and leave
    # provider_config_id null.
    provider_config_id: Mapped[int | None] = mapped_column(
        ForeignKey("provider_configs.id", ondelete="CASCADE"), index=True, nullable=True
    )
    data_source_id: Mapped[int | None] = mapped_column(
        ForeignKey("data_source_configs.id", ondelete="CASCADE"), index=True, nullable=True
    )
    provider: Mapped[str] = mapped_column(String(32), index=True)
    # Null denotes observations created before revision-aware native history.
    config_revision: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    metric: Mapped[str] = mapped_column(String(120), index=True)
    value: Mapped[float] = mapped_column(Float)
    unit: Mapped[str | None] = mapped_column(String(32), nullable=True)
    kind: Mapped[str] = mapped_column(String(16))
    source: Mapped[str] = mapped_column(String(16))
    observed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    window_start: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    window_end: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    reset_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Telemetry provenance (Hermes and future data sources).
    model: Mapped[str | None] = mapped_column(String(128), nullable=True)
    profile: Mapped[str | None] = mapped_column(String(64), nullable=True)
    session_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    cost_type: Mapped[str | None] = mapped_column(String(16), nullable=True)
    provider_mapping: Mapped[str | None] = mapped_column(String(32), nullable=True)
    source_event_id: Mapped[str | None] = mapped_column(Text, nullable=True)


class OpenRouterAnalyticsWindow(Base):
    """A verified, completed UTC query window.  Rows are immutable coverage evidence."""

    __tablename__ = "openrouter_analytics_windows"
    __table_args__ = (
        UniqueConstraint(
            "provider_config_id",
            "config_revision",
            "scope",
            "workspace_id",
            "grouping",
            "window_start",
            "window_end",
            name="uq_openrouter_analytics_window_identity",
        ),
        Index(
            "ix_openrouter_analytics_windows_lookup",
            "provider_config_id",
            "config_revision",
            "scope",
            "workspace_id",
            "grouping",
            "window_start",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    provider_config_id: Mapped[int] = mapped_column(
        ForeignKey("provider_configs.id", ondelete="CASCADE"), nullable=False
    )
    config_revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    scope: Mapped[str] = mapped_column(String(16), nullable=False)
    workspace_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    grouping: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    window_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    window_end: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    valid_empty: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    completed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, server_default=func.now())


class OpenRouterAnalyticsState(Base):
    """Persisted OpenRouter query evidence, scoped to a credential revision."""

    __tablename__ = "openrouter_analytics_states"
    __table_args__ = (
        UniqueConstraint(
            "provider_config_id",
            "config_revision",
            "scope",
            "workspace_id",
            "grouping",
            name="uq_openrouter_analytics_state_scope",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    provider_config_id: Mapped[int] = mapped_column(ForeignKey("provider_configs.id", ondelete="CASCADE"), index=True)
    config_revision: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    scope: Mapped[str] = mapped_column(String(16), nullable=False)
    workspace_id: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    grouping: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    requested_start: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    requested_end: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_start: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_end: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_failure_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    error_category: Mapped[str | None] = mapped_column(String(64), nullable=True)
    status: Mapped[str] = mapped_column(String(32), nullable=False, default="pending")
    backfill_cursor: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    backfill_complete: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)


class DataSourceConfig(Base):
    """Configuration for an external usage telemetry source (e.g. Hermes Agent).

    Data sources are kept separate from providers: providers are the accounts
    whose usage is being measured, while data sources supply observed telemetry
    about usage flowing through them.
    """

    __tablename__ = "data_source_configs"
    __table_args__ = (UniqueConstraint("kind", "name", name="uq_data_source_kind_name"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    kind: Mapped[str] = mapped_column(String(32), index=True)
    name: Mapped[str] = mapped_column(String(120))
    base_url: Mapped[str | None] = mapped_column(String(255), nullable=True)
    encrypted_token: Mapped[str | None] = mapped_column(Text, nullable=True)
    extra: Mapped[dict] = mapped_column(MutableDict.as_mutable(json_type()), default=dict)
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    poll_interval_minutes: Mapped[int] = mapped_column(Integer, default=60)
    last_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_failure_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0)
    latest_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
