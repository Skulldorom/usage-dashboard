import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Collapse,
  Grid,
  LinearProgress,
  Stack,
  Typography,
} from "@mui/material";
import CloudSyncRoundedIcon from "@mui/icons-material/CloudSyncRounded";
import RefreshRoundedIcon from "@mui/icons-material/RefreshRounded";
import { api } from "../api.js";
import { HermesDataSourcesCards } from "../components/HermesPanels.jsx";
import ProviderIcon from "../components/ProviderIcon.jsx";
import { providerNameWithLabel } from "../lib/analyticsFormat.js";
import {
  CLAUDE_CODE_LIMIT_METRIC_LABELS,
  claudeCodeChip,
  claudeCodeLimitSections,
  claudeCodeStatusLines,
  subscriptionCommitment,
} from "../lib/claudeCodeCollector.js";
import { isT3Source, t3StatusLines, withT3Windows } from "../lib/t3Code.js";
import {
  CODEX_LIMIT_METRIC_LABELS,
  MINIMAX_LIMIT_METRIC_LABELS,
  OPENCODEGO_LIMIT_METRIC_LABELS,
  PROVIDER_USAGE_URLS,
  alertMessage,
  alertSeverity,
  codexLimitSections,
  firecrawlSummary,
  formatDateTime,
  formatMetricLabel,
  formatMetricValue,
  healthMeta,
  healthText,
  metricPercent,
  minimaxLimitSections,
  numericMetric,
  opencodeGoLimitSections,
  overallUsageGroups,
  selectHistoryMetric,
} from "../lib/usageFormat.js";

function GraphProgress({ value, title, className = "", sx = {} }) {
  return (
    <LinearProgress
      className={`hoverable-graph ${className}`.trim()}
      variant="determinate"
      value={value}
      title={title}
      aria-label={title}
      sx={sx}
    />
  );
}

function Sparkline({ points, label = "Usage history trend" }) {
  const canvasRef = useRef(null);
  const [hoverPoint, setHoverPoint] = useState(null);

  const getPlotPoint = useCallback(
    (point, index, width, height, min, span) => ({
      ...point,
      x: points.length > 1 ? (index / (points.length - 1)) * width : width / 2,
      y: height - 18 - ((point.value - min) / span) * (height - 36),
    }),
    [points.length],
  );

  const draw = useCallback(
    (activePoint = null) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const width = canvas.clientWidth || 320;
      const height = 120;
      const ratio = window.devicePixelRatio || 1;
      canvas.width = width * ratio;
      canvas.height = height * ratio;
      const ctx = canvas.getContext("2d");
      ctx.scale(ratio, ratio);
      ctx.clearRect(0, 0, width, height);
      ctx.strokeStyle = "rgba(168, 85, 247, 0.16)";
      ctx.lineWidth = 1;
      for (let index = 0; index < 4; index += 1) {
        const y = 16 + index * 28;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }
      if (points.length < 2) return;
      const values = points.map((point) => point.value);
      const min = Math.min(...values);
      const max = Math.max(...values);
      const span = max - min || 1;
      ctx.strokeStyle = "#06c8ff";
      ctx.shadowColor = "rgba(6, 200, 255, .45)";
      ctx.shadowBlur = 8;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      points.forEach((point, index) => {
        const { x, y } = getPlotPoint(point, index, width, height, min, span);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      if (activePoint) {
        ctx.shadowBlur = 0;
        ctx.strokeStyle = "rgba(255,255,255,.3)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(activePoint.x, 10);
        ctx.lineTo(activePoint.x, height - 10);
        ctx.stroke();
        ctx.fillStyle = "#06c8ff";
        ctx.beginPath();
        ctx.arc(activePoint.x, activePoint.y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "rgba(255,255,255,.88)";
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    },
    [getPlotPoint, points],
  );

  useEffect(() => {
    draw(hoverPoint);
  }, [draw, hoverPoint]);

  function showNearestPoint(pointerX) {
    if (points.length < 2) return;
    const canvas = canvasRef.current;
    const width = canvas?.clientWidth || 320;
    const height = 120;
    const values = points.map((point) => point.value);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const plotted = points.map((point, index) =>
      getPlotPoint(point, index, width, height, min, span),
    );
    setHoverPoint(
      plotted.reduce((closest, point) =>
        Math.abs(point.x - pointerX) < Math.abs(closest.x - pointerX)
          ? point
          : closest,
      ),
    );
  }

  function handlePointerMove(event) {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    showNearestPoint(event.clientX - rect.left);
  }

  const first = points[0]?.value;
  const last = points[points.length - 1]?.value;
  const graphTitle = `${label} with ${points.length} points${points.length ? `, from ${first} to ${last}` : ""}. Hover for snapshot values.`;
  return (
    <Box
      className="sparkline-wrap"
      tabIndex={points.length > 1 ? 0 : -1}
      title={graphTitle}
      onFocus={() => showNearestPoint(canvasRef.current?.clientWidth || 320)}
      onBlur={() => setHoverPoint(null)}
      onPointerMove={handlePointerMove}
      onPointerLeave={() => setHoverPoint(null)}
    >
      <canvas
        ref={canvasRef}
        className="sparkline-canvas"
        role="img"
        aria-label={graphTitle}
      />
      {hoverPoint && (
        <Box
          className="sparkline-tooltip"
          sx={{
            left: `${Math.min(92, Math.max(8, (hoverPoint.x / (canvasRef.current?.clientWidth || 320)) * 100))}%`,
          }}
        >
          <strong>{String(hoverPoint.value)}</strong>
          <span>{formatDateTime(hoverPoint.checked_at)}</span>
        </Box>
      )}
    </Box>
  );
}

function UsageHistory({ config, latest }) {
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // Push-fed providers return a transient snapshot without a row ID.
  const latestKey = latest?.id || latest?.checked_at;

  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    async function loadHistory() {
      setLoading(true);
      setError("");
      try {
        const rows = await api.history(config.id, { hours: 168, limit: 500 });
        if (!cancelled) setHistory(rows);
      } catch (err) {
        if (!cancelled) setError(err.message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    loadHistory();
    return () => {
      cancelled = true;
    };
  }, [config.id, expanded, latestKey]);

  const selected = useMemo(
    () => selectHistoryMetric(config.provider, history),
    [config.provider, history],
  );
  const points = useMemo(
    () =>
      selected
        ? history
            .map((snapshot) => ({
              checked_at: snapshot.checked_at,
              value: numericMetric(snapshot.metrics || [], selected.label)
                ?.value,
            }))
            .filter((point) => typeof point.value === "number")
        : [],
    [history, selected],
  );
  const first = points[0];
  const last = points[points.length - 1];

  return (
    <Box sx={{ mt: 2 }}>
      <Button
        size="small"
        variant="outlined"
        onClick={() => setExpanded((value) => !value)}
      >
        {expanded ? "Hide history" : "View 7-day history"}
      </Button>
      <Collapse in={expanded}>
        <Box className="history-panel">
          {loading && <CircularProgress size={20} />}
          {error && <Alert severity="error">{error}</Alert>}
          {!loading && !error && !selected && (
            <Typography variant="body2" color="text.secondary">
              Two numeric snapshots are required before the graph develops
              opinions.
            </Typography>
          )}
          {selected && (
            <Stack spacing={1}>
              <Stack
                className="metric-header"
                direction="row"
                spacing={1}
                sx={{ justifyContent: "space-between" }}
              >
                <Typography
                  variant="body2"
                  sx={{ textTransform: "capitalize" }}
                >
                  {formatMetricLabel(selected.label, config.provider)}
                </Typography>
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{ flex: "0 0 auto" }}
                >
                  {points.length} snapshots
                </Typography>
              </Stack>
              <Sparkline
                points={points}
                label={`${formatMetricLabel(selected.label, config.provider)} history`}
              />
              {first && last && (
                <Typography variant="caption" color="text.secondary">
                  {String(first.value)} to {String(last.value)}
                </Typography>
              )}
            </Stack>
          )}
        </Box>
      </Collapse>
    </Box>
  );
}

function OverallUsagePanel({ groups }) {
  const hasPercentMetrics = groups.percent.metrics.length > 0;
  const hasUnitMetrics = groups.units.metrics.length > 0;
  if (!hasPercentMetrics && !hasUnitMetrics) return null;

  return (
    <Box className="overall-usage-panel glass-panel">
      <Stack
        className="overall-usage-heading"
        direction={{ xs: "column", md: "row" }}
        spacing={1.5}
        sx={{ justifyContent: "space-between" }}
      >
        <Box>
          <Typography variant="overline" color="primary.main">
            Overall usage
          </Typography>
          <Typography variant="h5">Across all visible providers</Typography>
        </Box>
        <Typography variant="body2" color="text.secondary">
          Percentage and unit metrics are shown separately.
        </Typography>
      </Stack>
      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 6 }}>
          <Box className="overall-metric-group">
            <Stack
              direction="row"
              spacing={2}
              sx={{
                justifyContent: "space-between",
                alignItems: "baseline",
              }}
            >
              <Typography variant="subtitle1">% based</Typography>
              <Typography variant="caption" color="text.secondary">
                {hasPercentMetrics
                  ? `${groups.percent.metrics.length} metrics`
                  : "No percent metrics"}
              </Typography>
            </Stack>
            <Stack spacing={1.2} className="overall-metric-list">
              {groups.percent.metrics.map((metric) => (
                <Box
                  className="overall-metric-row"
                  key={metric.id}
                  title={metric.tooltip}
                >
                  <Stack
                    direction="row"
                    spacing={2}
                    sx={{ justifyContent: "space-between" }}
                    className="metric-header"
                  >
                    <Typography className="metric-label" variant="body2">
                      {metric.providerLabel} · {metric.label}
                    </Typography>
                    <Typography className="metric-value" variant="body2">
                      {metric.value}
                    </Typography>
                  </Stack>
                  <GraphProgress
                    value={metric.percent}
                    title={metric.tooltip}
                    sx={{ mt: 0.75 }}
                  />
                </Box>
              ))}
              {!hasPercentMetrics && (
                <Typography variant="body2" color="text.secondary">
                  No percentage-based metrics in the visible provider snapshots.
                </Typography>
              )}
            </Stack>
          </Box>
        </Grid>
        <Grid size={{ xs: 12, lg: 6 }}>
          <Box className="overall-metric-group">
            <Stack
              direction="row"
              spacing={2}
              sx={{
                justifyContent: "space-between",
                alignItems: "baseline",
              }}
            >
              <Typography variant="subtitle1">Unit based</Typography>
              <Typography variant="caption" color="text.secondary">
                {hasUnitMetrics
                  ? `${groups.units.metrics.length} metrics`
                  : "No unit metrics"}
              </Typography>
            </Stack>
            <Stack spacing={1.2} className="overall-metric-list">
              {groups.units.metrics.map((metric) => (
                <Box
                  className="overall-metric-row"
                  key={metric.id}
                  title={metric.tooltip}
                >
                  <Stack
                    direction="row"
                    spacing={2}
                    sx={{ justifyContent: "space-between" }}
                    className="metric-header"
                  >
                    <Typography className="metric-label" variant="body2">
                      {metric.providerLabel} · {metric.label}
                    </Typography>
                    <Typography className="metric-value" variant="body2">
                      {metric.value}
                    </Typography>
                  </Stack>
                  {metric.percent !== null && (
                    <GraphProgress
                      value={metric.percent}
                      title={metric.tooltip}
                      sx={{ mt: 0.75 }}
                    />
                  )}
                </Box>
              ))}
              {!hasUnitMetrics && (
                <Typography variant="body2" color="text.secondary">
                  No unit-based metrics in the visible provider snapshots.
                </Typography>
              )}
            </Stack>
          </Box>
        </Grid>
      </Grid>
    </Box>
  );
}

function warningKey(message) {
  return message?.trim().replace(/[.!?]+$/, "").replace(/\s+[-–—]\s+/g, " - ").replace(/\s+/g, " ").toLowerCase();
}

function includesWarningDetail(message, warning) {
  const key = warningKey(message);
  const base = warningKey(warning);
  return Boolean(base && (key?.startsWith(`${base}: `) || key?.startsWith(`${base} - `)));
}

function withoutWarningPrefix(summary, warnings) {
  if (!summary) return summary;
  const parts = summary.split(/\s+[-–—]\s+/);
  const keys = warnings.map(warningKey).filter(Boolean);
  for (let end = parts.length; end > 0; end -= 1) {
    if (keys.includes(warningKey(parts.slice(0, end).join(" - ")))) {
      return parts.slice(end).join(" - ");
    }
  }
  return summary;
}

export function UsageCard({ item, icon, disambiguate }) {
  const { config, latest, last_good, health, alerts, alert_state, historical_alerts } = item;
  const healthState = healthMeta(health);
  const display = last_good || latest;
  const displayName = providerNameWithLabel(config.provider, config.label, { disambiguate });
  const alertClass =
    alert_state && alert_state !== "normal"
      ? `provider-alert-${alert_state}`
      : "";
  const providerUsageUrl = PROVIDER_USAGE_URLS[config.provider];
  const metrics = display?.metrics || [];
  const firecrawlComposite =
    config.provider === "firecrawl" ? firecrawlSummary(metrics) : null;
  const isCodex = config.provider === "codex";
  const isOpenCodeGo = config.provider === "opencode-go";
  const isMiniMax = config.provider === "minimax";
  const isT3 = isT3Source(config);
  const t3View = isT3 ? display?.raw?.t3_code : null;
  const isClaudeCode = config.provider === "claude_code";
  const isCollector = isClaudeCode && !isT3;
  const collector = isCollector ? display?.raw?.collector : null;
  const chip = (isCollector && claudeCodeChip(collector)) || {
    color: healthState.severity,
    label: healthState.label,
    status: healthState.status,
  };
  const healthError = health?.latest_error_details?.message || health?.latest_error || latest?.error;
  const showHealthWarning = chip.status !== "healthy" || healthState.status !== "healthy" ||
    health?.is_stale || Boolean(latest?.error);
  const healthMessage = isCollector
    ? collector?.message || (showHealthWarning ? healthText(health) : "Quota changed recently")
    : t3View?.message || healthText(health);
  const healthSeverity = [chip.color, healthState.severity].includes("error") ||
    (latest?.error && !health?.is_stale) ? "error" : "warning";
  const summary = showHealthWarning
    ? withoutWarningPrefix(display?.summary, [healthMessage, healthError])
    : display?.summary;
  const detailedWarning = includesWarningDetail(healthError, healthMessage);
  const separateError = healthError && warningKey(healthError) !== warningKey(healthMessage) &&
    !includesWarningDetail(healthMessage, healthError) && !detailedWarning;
  const commitment = isClaudeCode ? subscriptionCommitment(config) : null;
  const sessionLimitSections = isCodex
    ? withT3Windows(codexLimitSections(metrics), t3View)
    : isClaudeCode
      ? withT3Windows(claudeCodeLimitSections(display), t3View)
      : [];
  const opencodeGoSections = isOpenCodeGo
    ? withT3Windows(opencodeGoLimitSections(metrics), t3View)
    : [];
  const minimaxSections = isMiniMax ? minimaxLimitSections(metrics) : [];
  const sectionLabels = new Set(
    isClaudeCode
      ? [...CLAUDE_CODE_LIMIT_METRIC_LABELS, ...sessionLimitSections.filter(({ key }) => key.startsWith("seven_day_"))
        .flatMap(({ key }) => ["used_percent", "remaining_percent", "reset_at"].map((suffix) => `${key}_${suffix}`))]
      : isMiniMax
      ? MINIMAX_LIMIT_METRIC_LABELS
      : isOpenCodeGo ? OPENCODEGO_LIMIT_METRIC_LABELS : CODEX_LIMIT_METRIC_LABELS,
  );
  const listMetrics = isCodex || isClaudeCode || isOpenCodeGo || isMiniMax
    ? metrics.filter((metric) => !sectionLabels.has(metric.label))
    : metrics;

  return (
    <Card
      className={`provider-card glass-panel ${alertClass}`}
      variant="outlined"
    >
      <CardContent>
        <Stack
          className="provider-header"
          direction="row"
          spacing={2}
          sx={{ justifyContent: "space-between", alignItems: "flex-start" }}
        >
          <Stack
            direction="row"
            spacing={1.5}
            sx={{ alignItems: "center", minWidth: 0 }}
          >
            <div className="provider-logo" aria-hidden="true">
              <ProviderIcon icon={icon} />
            </div>
            <Box sx={{ minWidth: 0 }}>
              <div className="provider-name">{displayName}</div>
            </Box>
          </Stack>
          <div className="provider-actions">
            {providerUsageUrl && (
              <a
                className="provider-usage-link"
                href={providerUsageUrl}
                target="_blank"
                rel="noreferrer"
                aria-label={`Open ${displayName} usage page`}
              >
                Usage <span aria-hidden="true">↗</span>
              </a>
            )}
            {isT3 && <Chip label="Via T3 Code" size="small" variant="outlined" />}
            <Chip
              className={`provider-status health-${chip.status}`}
              color={chip.color}
              label={chip.label}
              size="small"
            />
          </div>
        </Stack>
        {showHealthWarning ? (
          <Alert severity={healthSeverity} sx={{ mt: 1.5 }}>
            {detailedWarning ? healthError : healthMessage}
            {separateError && (
              <Typography variant="body2">{healthError}</Typography>
            )}
          </Alert>
        ) : (
          <Stack
            className="health-line"
            direction="row"
            spacing={1}
            sx={{ alignItems: "center" }}
          >
            <span
              className={`health-dot health-dot-${chip.status}`}
              aria-hidden="true"
            />
            <Typography variant="caption" color="text.secondary">
              {healthMessage}
            </Typography>
          </Stack>
        )}
        {(summary || !showHealthWarning) && (
          <Typography className="provider-summary" variant="body2">
            {summary || "No usage snapshot yet. Poll the provider to invite some data in."}
          </Typography>
        )}
        {alertSeverity(alert_state) && (
          <Alert severity={alertSeverity(alert_state)} sx={{ mt: 1.5 }}>
            {alertMessage(alerts, alert_state)}
          </Alert>
        )}
        {historical_alerts?.map((alert, index) => (
          <Typography key={index} variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
            Last known · {alertMessage([alert], alert.alert_state)}
          </Typography>
        ))}
        <Stack>
          {firecrawlComposite ? (
            <Box className="metric-row">
              <Stack
                className="metric-header"
                direction="row"
                spacing={2}
                sx={{ justifyContent: "space-between" }}
              >
                <Typography className="metric-label" variant="body2">
                  {firecrawlComposite.label}
                </Typography>
                <Typography className="metric-value" variant="body2">
                  {firecrawlComposite.value}
                </Typography>
              </Stack>
              <GraphProgress
                value={firecrawlComposite.percent}
                title={`${displayName} · ${firecrawlComposite.label}: ${firecrawlComposite.value}`}
                sx={{ mt: 1 }}
              />
            </Box>
          ) : (
            <>
              {sessionLimitSections.map((section) => (
                <Box className="metric-row codex-limit-section" key={section.key}>
                  <Stack
                    className="metric-header"
                    direction="row"
                    spacing={2}
                    sx={{ justifyContent: "space-between" }}
                  >
                    <Typography className="metric-label" variant="body2">
                      {section.title}
                    </Typography>
                    {section.remainingLabel && (
                      <Typography className="metric-value" variant="body2">
                        {section.remainingLabel}
                      </Typography>
                    )}
                  </Stack>
                  {section.remaining !== null && (
                    <GraphProgress
                      value={section.remaining}
                      title={`${displayName} · ${section.title}: ${section.remainingLabel}`}
                      sx={{ mt: 1 }}
                    />
                  )}
                  {section.resetLabel && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block", mt: 0.75 }}
                    >
                      Resets {section.resetLabel}
                      {section.relativeLabel ? ` · ${section.relativeLabel}` : ""}
                    </Typography>
                  )}
                  {section.note && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block", mt: 0.75 }}
                    >
                      {section.note}
                    </Typography>
                  )}
                  {section.conflict && (
                    <Typography
                      variant="caption"
                      color="warning.main"
                      sx={{ display: "block", mt: 0.75 }}
                    >
                      {section.conflict}
                    </Typography>
                  )}
                </Box>
              ))}
              {t3View && (
                <Box className="metric-row">
                  {t3StatusLines(t3View).map((line) => (
                    <Typography
                      key={line.label}
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block" }}
                    >
                      {line.label}: {line.value}
                    </Typography>
                  ))}
                </Box>
              )}
              {isClaudeCode && (
                <Box className="metric-row">
                  {isCollector && claudeCodeStatusLines(collector).map((line) => (
                    <Typography
                      key={line.label}
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block" }}
                    >
                      {line.label}: {line.value}
                    </Typography>
                  ))}
                  {commitment && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block" }}
                    >
                      Subscription commitment: {commitment}
                    </Typography>
                  )}
                </Box>
              )}
              {minimaxSections.map((section) => (
                <Box className="metric-row minimax-limit-section" key={section.key}>
                  <Stack
                    className="metric-header"
                    direction="row"
                    spacing={2}
                    sx={{ justifyContent: "space-between" }}
                  >
                    <Typography className="metric-label" variant="body2">
                      {section.title}
                    </Typography>
                    {section.remainingLabel && (
                      <Typography className="metric-value" variant="body2">
                        {section.remainingLabel}
                      </Typography>
                    )}
                  </Stack>
                  {section.percent !== null && (
                    <GraphProgress
                      value={section.percent}
                      title={`${displayName} · ${section.title}: ${section.remainingLabel}`}
                      sx={{ mt: 1 }}
                    />
                  )}
                  {section.resetLabel && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block", mt: 0.75 }}
                    >
                      Resets {section.resetLabel}
                      {section.relativeLabel ? ` · ${section.relativeLabel}` : ""}
                    </Typography>
                  )}
                </Box>
              ))}
              {opencodeGoSections.map((section) => (
                <Box className="metric-row opencode-go-limit-section" key={section.key}>
                  <Stack
                    className="metric-header"
                    direction="row"
                    spacing={2}
                    sx={{ justifyContent: "space-between" }}
                  >
                    <Typography className="metric-label" variant="body2">
                      {section.title}
                    </Typography>
                    {section.remainingLabel && (
                      <Typography className="metric-value" variant="body2">
                        {section.remainingLabel}
                      </Typography>
                    )}
                  </Stack>
                  {section.percent !== null && (
                    <GraphProgress
                      value={section.percent}
                      title={`${displayName} · ${section.title}: ${section.remainingLabel}`}
                      sx={{ mt: 1 }}
                    />
                  )}
                  {section.resetLabel && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block", mt: 0.75 }}
                    >
                      Resets {section.resetLabel}
                      {section.relativeLabel ? ` · ${section.relativeLabel}` : ""}
                    </Typography>
                  )}
                  {section.note && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block", mt: 0.75 }}
                    >
                      {section.note}
                    </Typography>
                  )}
                </Box>
              ))}
              {listMetrics.map((metric) => {
                const percent = metricPercent(metric, config.provider);
                return (
                  <Box className="metric-row" key={metric.label}>
                    <Stack
                      className="metric-header"
                      direction="row"
                      spacing={2}
                      sx={{ justifyContent: "space-between" }}
                    >
                      <Typography className="metric-label" variant="body2">
                        {formatMetricLabel(metric.label, config.provider)}
                      </Typography>
                      <Typography className="metric-value" variant="body2">
                        {formatMetricValue(metric, config.provider, percent)}
                      </Typography>
                    </Stack>
                    {percent !== null && (
                      <GraphProgress
                        value={percent}
                        title={`${displayName} · ${formatMetricLabel(metric.label, config.provider)}: ${formatMetricValue(metric, config.provider, percent)}`}
                        sx={{ mt: 1 }}
                      />
                    )}
                  </Box>
                );
              })}
            </>
          )}
        </Stack>
        <UsageHistory config={config} latest={latest} />
      </CardContent>
    </Card>
  );
}

export default function DashboardPage() {
  const [items, setItems] = useState([]);
  const [homepage, setHomepage] = useState(null);
  const [pollStatus, setPollStatus] = useState(null);
  const [hermesData, setHermesData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [providerIcons, setProviderIcons] = useState(() => new Map());
  const refreshInFlight = useRef(false);
  const refreshGeneration = useRef(0);
  const refreshTimer = useRef(null);
  const refreshDeadline = useRef(null);
  const refreshPendingBatch = useRef(null);
  const refreshExpiredBatch = useRef(null);
  const manualLoading = useRef(false);

  async function load(poll = false) {
    const generation = ++refreshGeneration.current;
    manualLoading.current = true;
    setLoading(true);
    setError("");
    try {
      if (poll) await api.pollAll();
      const [usage, hp, status, providerRows, hermes] = await Promise.all([
        api.usage(),
        api.homepage(),
        api.pollStatus(),
        api.providers().catch(() => []),
        api.hermesBreakdown().catch(() => null),
      ]);
      if (generation !== refreshGeneration.current) return;
      setItems(usage);
      setHomepage(hp);
      setPollStatus(status);
      setHermesData(hermes);
      setProviderIcons(
        new Map(providerRows.map((provider) => [provider.id, provider.icon])),
      );
    } catch (err) {
      if (generation === refreshGeneration.current) setError(err.message);
    } finally {
      if (generation === refreshGeneration.current) {
        setLoading(false);
        manualLoading.current = false;
      }
    }
  }

  useEffect(() => {
    const pendingIds = items
      .filter((item) => item.config.is_enabled && item.latest == null)
      .map((item) => item.config.id)
      .sort();
    const pendingBatch = pendingIds.join(",");
    if (!pendingBatch) {
      if (refreshTimer.current !== null) window.clearInterval(refreshTimer.current);
      refreshTimer.current = null;
      refreshDeadline.current = null;
      refreshPendingBatch.current = null;
      refreshExpiredBatch.current = null;
      return undefined;
    }
    if (refreshPendingBatch.current !== pendingBatch) {
      if (refreshTimer.current !== null) window.clearInterval(refreshTimer.current);
      refreshTimer.current = null;
      refreshPendingBatch.current = pendingBatch;
      refreshExpiredBatch.current = null;
      refreshDeadline.current = null;
    }
    if (refreshExpiredBatch.current === pendingBatch || refreshTimer.current !== null) return undefined;
    refreshDeadline.current = Date.now() + 30000;
    refreshTimer.current = window.setInterval(async () => {
      if (Date.now() >= refreshDeadline.current) {
        window.clearInterval(refreshTimer.current);
        refreshTimer.current = null;
        refreshDeadline.current = null;
        refreshExpiredBatch.current = pendingBatch;
        return;
      }
      if (manualLoading.current || refreshInFlight.current) return;
      refreshInFlight.current = true;
      const generation = refreshGeneration.current;
      try {
        const usage = await api.usage();
        if (generation === refreshGeneration.current) setItems(usage);
      } catch {
        // Keep the displayed data and retry on the next tick.
      } finally {
        refreshInFlight.current = false;
      }
    }, 1000);
    return undefined;
  }, [items]);

  useEffect(() => () => {
    if (refreshTimer.current !== null) window.clearInterval(refreshTimer.current);
    refreshTimer.current = null;
    refreshDeadline.current = null;
    refreshPendingBatch.current = null;
    refreshExpiredBatch.current = null;
    refreshGeneration.current += 1;
  }, []);

  useEffect(() => {
    load();
  }, []);

  const visibleItems = items.filter((item) => item.config.is_visible);
  const overallGroups = useMemo(() => overallUsageGroups(items), [items]);
  const providerCounts = useMemo(() => {
    const counts = {};
    items.forEach((item) => {
      const provider = item.config.provider;
      counts[provider] = (counts[provider] || 0) + 1;
    });
    return counts;
  }, [items]);

  return (
    <>
      <header className="page-heading">
        <Box>
          <div className="page-kicker">Provider telemetry</div>
          <Typography component="h1" variant="h2">
            Command center
          </Typography>
          <Typography component="p">
            Balances, usage left, and provider health -- one sharp view, no
            spreadsheet séance required.
          </Typography>
        </Box>
        <Button
          variant="contained"
          startIcon={
            loading ? (
              <CircularProgress size={17} color="inherit" />
            ) : (
              <RefreshRoundedIcon />
            )
          }
          onClick={() => load(true)}
          disabled={loading}
        >
          {loading ? "Polling…" : "Poll providers"}
        </Button>
      </header>
      {pollStatus && (
        <Box className="poll-status glass-panel">
          <Stack
            direction={{ xs: "column", sm: "row" }}
            spacing={1.5}
            sx={{ justifyContent: "space-between" }}
          >
            <Box>
              <Typography variant="overline" color="primary.main">
                Automatic polling
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {pollStatus.auto_poll_enabled
                  ? `Next auto poll: ${formatDateTime(pollStatus.next_poll_at)}`
                  : "Auto polling disabled"}
              </Typography>
            </Box>
            <Typography variant="body2" color="text.secondary">
              {pollStatus.is_polling
                ? "Polling now…"
                : pollStatus.last_polled_at
                  ? `Last auto poll: ${formatDateTime(pollStatus.last_polled_at)}`
                  : "No automatic poll has run yet"}
            </Typography>
          </Stack>
        </Box>
      )}
      {error && (
        <Alert severity="error" sx={{ mb: 3 }}>
          {error}
        </Alert>
      )}
      {loading && !homepage && (
        <Box className="loading-state">
          <Stack spacing={2} sx={{ alignItems: "center" }}>
            <CircularProgress />
            <Typography color="text.secondary">
              Contacting the provider fleet…
            </Typography>
          </Stack>
        </Box>
      )}
      {!loading && items.length === 0 && (
        <Box className="empty-state">
          <div className="empty-state-icon">
            <CloudSyncRoundedIcon />
          </div>
          <Typography variant="h6">No providers connected</Typography>
          <Typography color="text.secondary" sx={{ mt: 1 }}>
            Head to Settings and connect your first API provider.
          </Typography>
        </Box>
      )}
      {!loading && items.length > 0 && visibleItems.length === 0 && (
        <Box className="empty-state">
          <div className="empty-state-icon">
            <CloudSyncRoundedIcon />
          </div>
          <Typography variant="h6">All providers are hidden</Typography>
          <Typography color="text.secondary" sx={{ mt: 1 }}>
            Use Settings to show a provider on the main dashboard.
          </Typography>
        </Box>
      )}
      <Grid container spacing={2.5} sx={{ mb: 3 }}>
        {visibleItems.map((item) => (
          <Grid size={{ xs: 12, md: 6, xl: 4 }} key={item.config.id}>
            <UsageCard
              item={item}
              icon={providerIcons.get(item.config.provider)}
              disambiguate={(providerCounts[item.config.provider] || 0) > 1}
            />
          </Grid>
        ))}
      </Grid>
      {hermesData?.sources?.length > 0 && (
        <Box sx={{ mb: 3 }}>
          <HermesDataSourcesCards data={hermesData} compact />
        </Box>
      )}
      <OverallUsagePanel groups={overallGroups} />
    </>
  );
}
