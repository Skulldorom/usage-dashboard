import { formatPercent, quotaCapacityLabel } from "../lib/quotaCapacity.js";
import { Box, Tooltip, Typography } from "@mui/material";
import { isTimedPace } from "../lib/quotaPacing.js";
import { formatDuration, paceExplanation, paceSummary } from "../lib/quotaPacingFormat.js";

const clamp = (value) => Math.min(100, Math.max(0, value));

/**
 * A quota bar. The filled part is what remains, in the provider's accent; the
 * striped part is what is used. With pacing on, a marker shows how much would
 * remain now if usage were spread evenly over the window: a fill that ends
 * left of the marker is ahead of pace.
 *
 * `details` holds `{ used, remaining, overage }` for the explanation. Nothing
 * here fetches or schedules anything; the page's clock re-renders it.
 */
export default function QuotaBar({ remaining, pace, showPacing = true, accent, label, details, now, sx }) {
  const timed = showPacing && isTimedPace(pace);
  const marker = timed ? clamp(pace.expectedRemainingPercent) : null;
  const shownPace = showPacing ? pace : null;
  const capacityLabel = quotaCapacityLabel({ remaining, overage: details?.overage });
  const lines = [
    `${capacityLabel}. The filled part of the bar is what remains; the striped part is used.`,
    ...paceExplanation(shownPace, {}, now),
  ];
  const summary = shownPace ? paceSummary(shownPace, now) : null;
  const valueText = [
    capacityLabel,
    summary ? summary.label : null,
    timed ? `${formatPercent(pace.expectedRemainingPercent)} expected` : null,
    summary?.countdown ? `resets in ${summary.countdown}` : null,
    summary?.readingAge ? summary.readingAge.short.toLowerCase() : null,
  ].filter(Boolean).join(", ");
  return (
    <Tooltip
      arrow
      enterDelay={100}
      describeChild
      // The same surface as the health details, in both colour modes.
      slotProps={{ tooltip: { className: "health-tooltip" } }}
      title={
        <Box component="span" className="quota-tooltip">
          {lines.map((line) => (
            <Box component="span" key={line} sx={{ display: "block" }}>{line}</Box>
          ))}
        </Box>
      }
    >
      <Box
        className={`quota-bar hoverable-graph${timed ? " quota-bar-paced" : ""}`}
        role="progressbar"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(clamp(remaining))}
        aria-valuetext={valueText}
        style={accent ? { "--quota-accent": accent } : undefined}
        sx={sx}
      >
        <span className="quota-bar-fill" style={{ width: `${clamp(remaining)}%` }} />
        {marker !== null && (
          <span className="quota-bar-marker" data-testid="quota-marker" style={{ left: `${marker}%` }} aria-hidden="true" />
        )}
      </Box>
    </Tooltip>
  );
}

/**
 * The line under a quota bar: when it resets, its pace, and how to plan the
 * rest. Estimates are labelled as such. The countdown runs on the page clock;
 * without a live pace it falls back to the window's own relative label.
 */
export function QuotaPaceDetails({ pace, showPacing = true, now, resetLabel, relativeLabel }) {
  const summary = showPacing && pace ? paceSummary(pace, now) : null;
  const countdown = formatDuration(pace?.timeRemainingMs);
  const when = countdown ? `in ${countdown}` : relativeLabel;
  const reset = resetLabel || when ? ["Resets", resetLabel, resetLabel && when ? "·" : null, when].filter(Boolean).join(" ") : null;
  if (!summary && !reset) return null;
  return (
    <Box className="quota-pace-details">
      <Box className="quota-pace-row">
        {reset && (
          <Typography variant="caption" color="text.secondary" className="quota-reset">
            {reset}
          </Typography>
        )}
        {summary?.label && (
          <span className={`quota-pace-chip quota-pace-${summary.tone}`} title={summary.reason ? `Pace unavailable: ${summary.reason}` : undefined}>
            {summary.label}
          </span>
        )}
      </Box>
      {summary?.timed && (summary.planning.length > 0 || summary.estimate || summary.readingAge) && (
        <Typography variant="caption" color="text.secondary" className="quota-planning" component="p">
          {summary.readingAge && (
            <span className="quota-reading-age" title={summary.readingAge.long}>
              {summary.readingAge.short}
            </span>
          )}
          {summary.planning.map((item) => (
            <span key={item.key}>{item.label} {item.value}</span>
          ))}
          {summary.estimate && (
            <span className="quota-estimate" title={summary.estimate.long}>
              {summary.estimate.short}
            </span>
          )}
        </Typography>
      )}
    </Box>
  );
}
