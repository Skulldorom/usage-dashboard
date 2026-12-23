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
import ProviderHealthDot from "../components/ProviderHealthDot.jsx";
import ProviderIcon from "../components/ProviderIcon.jsx";
import ResetCreditsIndicator from "../components/ResetCreditsIndicator.jsx";
import QuotaBar, { QuotaPaceDetails } from "../components/QuotaBar.jsx";
import { providerNameWithLabel } from "../lib/analyticsFormat.js";
import { DEFAULT_DISPLAY_OPTIONS as DEFAULT_DISPLAY, useDisplayOptions } from "../lib/displayPreferences.js";
import { providerAccent } from "../lib/providerTheme.js";
import { subscriptionCommitment } from "../lib/claudeCodeCollector.js";
import { currentAlerts, isResetCreditMetric, nextExpiry, providerHealth, quotaDisplay, resetCredits } from "../lib/providerHealth.js";
import { isT3Source } from "../lib/t3Code.js";
import { USAGE_READ_TIMEOUT_MS, USAGE_REFRESH_MS, useNow, useVisibleInterval } from "../lib/useClock.js";
import {
  PROVIDER_USAGE_URLS,
  alertMessage,
  alertSeverity,
  firecrawlSummary,
  metricBarPercent,
  formatDateTime,
  formatMetricLabel,
  formatMetricRowLabel,
  formatMetricValue,
  LAST_KNOWN_NOTE,
  inResetWindow,
  isLastKnownMetric,
  metricPercent,
  numericMetric,
  overallUsageGroups,
  selectHistoryMetric,
} from "../lib/usageFormat.js";

function GraphProgress({ value, title, valueText, accent, className = "", sx = {} }) {
  return (
    <LinearProgress
      className={`hoverable-graph ${className}`.trim()}
      variant="determinate"
      value={value}
      title={title}
      aria-label={title}
      aria-valuetext={valueText}
      sx={accent ? { "& .MuiLinearProgress-bar": { background: accent }, ...sx } : sx}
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
                  {formatMetricLabel(selected.label)}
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
                label={`${formatMetricLabel(selected.label)} history`}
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

function OverallUsagePanel({ groups, display = DEFAULT_DISPLAY }) {
  const accent = (provider) => providerAccent(provider, display.mode, { enabled: display.providerColors });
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
                    accent={accent(metric.provider)}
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
                      accent={accent(metric.provider)}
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

const messageKey = (message) => message.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ").toLowerCase();

// The backend joins its status message and the quota with " - ". The dot already
// explains the message, so the card keeps only the quota.
function withoutProblem(summary, problem) {
  if (!summary || !problem) return summary;
  const parts = summary.split(/\s+[-–—]\s+/);
  const key = messageKey(problem.replace(/\s+[-–—]\s+/g, " - "));
  for (let end = parts.length; end > 0; end -= 1) {
    if (messageKey(parts.slice(0, end).join(" - ")) === key) return parts.slice(end).join(" - ");
  }
  return summary;
}

function LastKnownNote() {
  return (
    <Typography className="last-known-note" variant="caption" sx={{ display: "block", mt: 0.75 }}>
      {LAST_KNOWN_NOTE}
    </Typography>
  );
}

function QuotaSection({ section, displayName, accent, showPacing, now }) {
  // A reset window's last known value is history: dimmed, with no pace or reset time.
  const pace = section.retained ? null : section.pace;
  return (
    <Box className={`metric-row${section.retained ? " metric-row-last-known" : ""}`}>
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
      {typeof section.bar === "number" && (
        <QuotaBar
          remaining={section.bar}
          pace={pace}
          showPacing={showPacing}
          accent={accent}
          now={now}
          label={`${displayName} · ${section.title}: ${section.remainingLabel}${section.retained ? ` (${LAST_KNOWN_NOTE})` : ""}`}
          details={{ used: section.usedPercent, overage: section.usedPercent > 100 ? section.usedPercent - 100 : 0 }}
          sx={{ mt: 1 }}
        />
      )}
      <QuotaPaceDetails
        // A window without a value has nothing to pace.
        pace={typeof section.bar === "number" ? pace : null}
        showPacing={showPacing}
        now={now}
        resetLabel={section.resetLabel}
        relativeLabel={section.relativeLabel}
      />
      {section.retained ? <LastKnownNote /> : section.note && (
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
  );
}

export function UsageCard({ item, icon, disambiguate, now = Date.now(), displayOptions = DEFAULT_DISPLAY }) {
  const { config, latest, last_good } = item;
  const health = providerHealth(item, now);
  const { alerts, state: alertState, historical } = currentAlerts(item, now);
  const display = last_good || latest;
  const displayName = providerNameWithLabel(config.provider, config.label, { disambiguate });
  const alertClass =
    alertState !== "normal" ? `provider-alert-${alertState}` : "";
  const providerUsageUrl = PROVIDER_USAGE_URLS[config.provider];
  const metrics = display?.metrics || [];
  const firecrawlComposite =
    config.provider === "firecrawl" ? firecrawlSummary(metrics) : null;
  const isT3 = isT3Source(config);
  const commitment = config.provider === "claude_code" ? subscriptionCommitment(config) : null;
  const { sections, metrics: quotaMetrics, resetPrefixes } = quotaDisplay(item, now);
  // Reset credits are shown in the header, never as a usage row.
  const credits = resetCredits(item, now);
  const listMetrics = quotaMetrics.filter(({ label }) => !isResetCreditMetric(config.provider, label));
  // Plain metrics of a reset window keep their last known value; the label is shown once.
  const firstLastKnown = listMetrics.find((metric) => isLastKnownMetric(metric, resetPrefixes))?.label;
  // Firecrawl's credits belong to its billing period, the only window it reports.
  const firecrawlLastKnown = Boolean(firecrawlComposite) && resetPrefixes.length > 0;
  // Keyed by the provider, not the source: the same account looks the same
  // whether it arrives directly, from the collector or from T3 Code.
  const accent = providerAccent(config.provider, displayOptions.mode, { enabled: displayOptions.providerColors });
  // Without a reading the card says why; the dot holds the details. A reset
  // window makes the stored summary wrong, and the sections already say so.
  const summary = health.level === "unavailable"
    ? (health.critical ? null : health.problem || health.summary)
    : resetPrefixes.length > 0
      ? null
      : withoutProblem(display?.summary, health.problem);

  return (
    <Card
      className={`provider-card glass-panel ${alertClass}`}
      variant="outlined"
      style={{ "--provider-accent": accent }}
      data-provider={config.provider}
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
            <Box className="provider-title">
              <div className="provider-name">{displayName}</div>
              <ProviderHealthDot
                health={health}
                name={displayName}
                shownMessage={health.critical}
              />
            </Box>
          </Stack>
          <div className="provider-actions">
            <ResetCreditsIndicator credits={credits} />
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
          </div>
        </Stack>
        {health.critical && (
          <Alert severity={health.level === "unavailable" ? "error" : "warning"} sx={{ mt: 1.5 }}>
            {health.critical}
          </Alert>
        )}
        {summary && (
          <Typography className="provider-summary" variant="body2">
            {summary}
          </Typography>
        )}
        {alertSeverity(alertState) && (
          <Alert severity={alertSeverity(alertState)} sx={{ mt: 1.5 }}>
            {alertMessage(alerts, alertState)}
          </Alert>
        )}
        {historical.map((alert, index) => (
          <Typography key={index} variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
            Last known · {alertMessage([alert], alert.alert_state)}
          </Typography>
        ))}
        <Stack>
          {firecrawlComposite ? (
            <Box className={`metric-row${firecrawlLastKnown ? " metric-row-last-known" : ""}`}>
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
                title={`${displayName} · ${firecrawlComposite.label}: ${firecrawlComposite.value}${firecrawlLastKnown ? ` (${LAST_KNOWN_NOTE})` : ""}`}
                accent={accent}
                sx={{ mt: 1 }}
              />
              {firecrawlLastKnown && <LastKnownNote />}
            </Box>
          ) : (
            <>
              {sections.map((section) => (
                <QuotaSection
                  key={section.key}
                  section={section}
                  displayName={displayName}
                  accent={accent}
                  showPacing={displayOptions.pacing}
                  now={now}
                />
              ))}
              {commitment && (
                <Box className="metric-row">
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ display: "block" }}
                  >
                    Subscription commitment: {commitment}
                  </Typography>
                </Box>
              )}
              {/* A breakdown, such as usage per model, is not a single value. */}
              {listMetrics.filter(({ value }) => value === null || typeof value !== "object").map((metric) => {
                const lastKnown = isLastKnownMetric(metric, resetPrefixes);
                const reset = inResetWindow(metric.label, resetPrefixes) && !lastKnown;
                const percent = reset ? null : metricPercent(metric, config.provider);
                const value = reset ? "Unavailable" : formatMetricValue(metric, config.provider, percent);
                const bar = reset ? null : metricBarPercent(metric, config.provider);
                return (
                  <Box className={`metric-row${lastKnown ? " metric-row-last-known" : ""}`} key={metric.label}>
                    <Stack
                      className="metric-header"
                      direction="row"
                      spacing={2}
                      sx={{ justifyContent: "space-between" }}
                    >
                      <Typography className="metric-label" variant="body2">
                        {formatMetricRowLabel(metric.label, config.provider)}
                      </Typography>
                      <Typography className="metric-value" variant="body2">
                        {value}
                      </Typography>
                    </Stack>
                    {bar !== null && (
                      <GraphProgress
                        value={bar}
                        title={`${displayName} · ${formatMetricRowLabel(metric.label, config.provider)}: ${value}${lastKnown ? ` (${LAST_KNOWN_NOTE})` : ""}`}
                        accent={accent}
                        sx={{ mt: 1 }}
                      />
                    )}
                    {metric.label === firstLastKnown && <LastKnownNote />}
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
  const readFailed = useRef(false);
  const now = useNow((time) => nextExpiry(items, time));
  const display = useDisplayOptions();

  // Reads what the server already holds; it never contacts a provider. A manual
  // load wins over it, and only one background read runs at a time.
  async function refreshUsage() {
    if (manualLoading.current || refreshInFlight.current) return false;
    refreshInFlight.current = true;
    const generation = refreshGeneration.current;
    try {
      const usage = await api.usage({ signal: AbortSignal.timeout(USAGE_READ_TIMEOUT_MS) });
      if (generation !== refreshGeneration.current) return false;
      setItems(usage);
      return true;
    } catch {
      // Keep the displayed data; its health ages until a read succeeds.
      return false;
    } finally {
      refreshInFlight.current = false;
    }
  }

  useVisibleInterval(async () => {
    // After a failed load, usage alone does not complete the page.
    if (await refreshUsage() && readFailed.current) load();
  }, USAGE_REFRESH_MS);

  async function load(poll = false) {
    const generation = ++refreshGeneration.current;
    manualLoading.current = true;
    setLoading(true);
    setError("");
    readFailed.current = false;
    let reading = false;
    try {
      if (poll) await api.pollAll();
      reading = true;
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
      if (generation === refreshGeneration.current) {
        setError(err.message);
        readFailed.current = reading;
      }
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
      await refreshUsage();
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
  const overallGroups = useMemo(() => overallUsageGroups(items, now), [items, now]);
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
              now={now}
              icon={providerIcons.get(item.config.provider)}
              disambiguate={(providerCounts[item.config.provider] || 0) > 1}
              displayOptions={display}
            />
          </Grid>
        ))}
      </Grid>
      {hermesData?.sources?.length > 0 && (
        <Box sx={{ mb: 3 }}>
          <HermesDataSourcesCards data={hermesData} compact />
        </Box>
      )}
      <OverallUsagePanel groups={overallGroups} display={display} />
    </>
  );
}
