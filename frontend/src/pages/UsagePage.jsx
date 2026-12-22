import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Collapse,
  FormControl,
  Grid,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material'
import InsightsRoundedIcon from '@mui/icons-material/InsightsRounded'
import { api } from '../api.js'
import ProviderIcon from '../components/ProviderIcon.jsx'
import ProviderAuditPanel from '../components/ProviderAuditPanel.jsx'
import { AttributionPanel, HermesBreakdownPanel } from '../components/HermesPanels.jsx'
import {
  DEFAULT_RANGE,
  RANGE_OPTIONS,
  activityChartScale,
  activityDimensions,
  activityShareRows,
  bucketWallClock,
  changeStatus,
  chartPoints,
  confidenceColor,
  displayUsageValue,
  formatCalendarDate,
  formatLocalTime,
  formatMetricValue,
  formatPercent,
  formatTrend,
  hermesActivityLabel,
  isDeltaMetric,
  overviewTotalCards,
  economicsSummaryCards,
  formatMoney,
  formatMultiplier,
  providerNameWithLabel,
  paceRatioLabel,
  paceStatus,
  peakLabel,
  pressureSummaryCards,
  primaryValue,
  providerLevelRows,
  qualityLabel,
  quotaImpactLabel,
  rangeToParams,
  riskRows,
  sortedCapacityProviders,
  unmeasurableProviders,
  usageAxisLabel,
  usageMetricLabel,
  utilizationChartScale,
  utilizationOverflowLabel,
  valueTrendPoints,
} from '../lib/analyticsFormat.js'

const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

function formatAxis(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date)
}

// Split a point list into contiguous segments on gaps so missing samples read
// as gaps rather than a false drop to zero.
function buildSegments(points) {
  const segments = []
  let current = []
  points.forEach((point, index) => {
    const hasValue = typeof point.value === 'number'
    if (!hasValue) {
      if (current.length) {
        segments.push(current)
        current = []
      }
      return
    }
    current.push({ index, value: point.value })
  })
  if (current.length) segments.push(current)
  return segments
}

function TimeSeriesChart({ points, metric, metricType, unit, overlayPoints = [], overlayUnit }) {
  const [hoverIndex, setHoverIndex] = useState(null)
  const width = 720
  const height = 220
  const pad = { top: 12, right: 12, bottom: 26, left: 8 }

  const values = points
    .map((point) => point.value)
    .filter((value) => typeof value === 'number')
  const hasOverlay = (overlayPoints || []).some((point) => typeof point.value === 'number')

  if (values.length === 0) {
    return (
      <Box className="usage-chart-empty">
        <Typography variant="body2" color="text.secondary">
          Not enough data to draw a chart yet.
        </Typography>
      </Box>
    )
  }

  const overlayValues = (overlayPoints || [])
    .map((point) => point.value)
    .filter((value) => typeof value === 'number')
  const min = Math.min(...values, ...overlayValues)
  const max = Math.max(...values, ...overlayValues)
  const span = max - min || 1
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom

  const x = (index) => pad.left + (points.length > 1 ? (index / (points.length - 1)) * innerW : innerW / 2)
  const y = (value) => pad.top + (1 - (value - min) / span) * innerH

  // Split the polylines into segments on gaps (missing samples read as gaps, not zero).
  const segments = buildSegments(points)
  const overlaySegments = buildSegments(overlayPoints || [])

  const ticks = points.length > 1 ? [0, Math.floor((points.length - 1) / 2), points.length - 1] : [0]
  const hoveredPoint = hoverIndex === null ? null : points[hoverIndex]
  const hoveredValue = hoveredPoint ? displayUsageValue(primaryValue(hoveredPoint.raw, metricType), { metric, metricType, unit }) : null
  const hoverX = hoverIndex === null ? null : x(hoverIndex)
  const hoverY = typeof hoveredValue === 'number' ? y(hoveredValue) : null
  const overlayHoveredValue =
    hasOverlay && hoverIndex !== null && typeof overlayPoints[hoverIndex]?.value === 'number'
      ? overlayPoints[hoverIndex].value
      : null

  function handlePointerMove(event) {
    const rect = event.currentTarget.getBoundingClientRect()
    const relativeX = ((event.clientX - rect.left) / rect.width) * width
    const clamped = Math.max(pad.left, Math.min(width - pad.right, relativeX))
    const index = points.length > 1 ? Math.round(((clamped - pad.left) / innerW) * (points.length - 1)) : 0
    setHoverIndex(Math.max(0, Math.min(points.length - 1, index)))
  }

  const hoverLabel = hoveredPoint && typeof hoveredValue === 'number'
    ? `${formatAxis(hoveredPoint.x)} · ${formatMetricValue(hoveredValue, unit)}${typeof overlayHoveredValue === 'number' ? ` · Hermes ${formatMetricValue(overlayHoveredValue, overlayUnit)}` : ''}`
    : ''

  return (
    <Box className="usage-chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="usage-chart"
        role="img"
        aria-label="Historical usage chart"
        preserveAspectRatio="none"
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverIndex(null)}
        onFocus={() => setHoverIndex(points.length - 1)}
        onBlur={() => setHoverIndex(null)}
        tabIndex={0}
      >
      <defs>
        <linearGradient id="usage-area" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#06c8ff" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#06c8ff" stopOpacity="0" />
        </linearGradient>
      </defs>
      {[0.25, 0.5, 0.75].map((fraction) => (
        <line key={fraction} x1={pad.left} x2={width - pad.right} y1={pad.top + innerH * fraction} y2={pad.top + innerH * fraction} stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
      ))}
      {segments.map((segment, segmentIndex) => {
        const first = segment[0]
        const last = segment[segment.length - 1]
        const areaPath = `M ${x(first.index)} ${y(first.value)} ` + segment.map((p) => `L ${x(p.index)} ${y(p.value)}`).join(' ') + ` L ${x(last.index)} ${height - pad.bottom} L ${x(first.index)} ${height - pad.bottom} Z`
        const linePath = segment.map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(p.index)} ${y(p.value)}`).join(' ')
        return (
          <g key={segmentIndex}>
            <path d={areaPath} fill="url(#usage-area)" />
            <path d={linePath} fill="none" stroke="#06c8ff" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          </g>
        )
      })}
      {overlaySegments.map((segment, segmentIndex) => {
        const linePath = segment.map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(p.index)} ${y(p.value)}`).join(' ')
        return (
          <path key={`hermes-${segmentIndex}`} d={linePath} fill="none" stroke="#8b5cf6" strokeWidth="2" strokeDasharray="6 5" strokeLinejoin="round" strokeLinecap="round" />
        )
      })}
      {ticks.map((index) => (
        <text key={index} x={x(index)} y={height - 6} textAnchor={index === 0 ? 'start' : index === points.length - 1 ? 'end' : 'middle'} className="usage-axis-label">
          {formatAxis(points[index]?.x)}
        </text>
      ))}
      <text x={pad.left} y={pad.top + 10} className="usage-axis-label">
        {usageAxisLabel({ metric, metricType, unit })}
      </text>
      {hoverX !== null && hoverY !== null && (
        <g className="usage-chart-hover">
          <line x1={hoverX} x2={hoverX} y1={pad.top} y2={height - pad.bottom} />
          <circle cx={hoverX} cy={hoverY} r="4" />
          {typeof overlayHoveredValue === 'number' && (
            <circle cx={hoverX} cy={y(overlayHoveredValue)} r="4" fill="#8b5cf6" stroke="rgba(255,255,255,0.9)" strokeWidth="1.5" />
          )}
          <rect x={Math.min(width - 174, Math.max(10, hoverX - 82))} y={Math.max(10, hoverY - 34)} width="164" height="24" rx="6" />
          <text x={Math.min(width - 92, Math.max(92, hoverX))} y={Math.max(27, hoverY - 17)} textAnchor="middle">{hoverLabel}</text>
        </g>
      )}
    </svg>
    {hasOverlay && (
      <Stack direction="row" spacing={2} sx={{ flexWrap: 'wrap', mt: 1 }}>
        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
          <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: '#06c8ff' }} />
          <Typography variant="caption" color="text.secondary">Provider usage</Typography>
        </Stack>
        <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
          <Box sx={{ width: 14, height: 0, borderTop: '2px dashed #8b5cf6' }} />
          <Typography variant="caption" color="text.secondary">Hermes observed usage</Typography>
        </Stack>
      </Stack>
    )}
    {hoverLabel && <div className="usage-chart-tooltip" aria-live="polite">{hoverLabel}</div>}
    </Box>
  )
}

function UsageHeatmap({ buckets, metric, metricType, unit }) {
  const [hover, setHover] = useState(null)
  // Aggregate hourly buckets into day-of-week x hour intensity.
  const grid = Array.from({ length: 7 }, () => Array(24).fill(0))
  let max = 0
  for (const bucket of buckets || []) {
    const value = displayUsageValue(isDeltaMetric(metricType) ? bucket.total : bucket.value, { metric, metricType, unit })
    if (typeof value !== 'number') continue
    const { hour, weekday } = bucketWallClock(bucket.start)
    grid[weekday][hour] += value
    if (grid[weekday][hour] > max) max = grid[weekday][hour]
  }
  const hasData = max > 0

  if (!hasData) return <Typography variant="body2" color="text.secondary">Insufficient data for a heatmap.</Typography>

  const dayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
  const cellW = 20
  const cellH = 14
  const gap = 2
  const hourLabelW = 26
  const width = hourLabelW + 24 * (cellW + gap)
  const height = 7 * (cellH + gap) + 4

  const hoverLabel = hover
    ? `${dayLabels[hover.day]} ${String(hover.hour).padStart(2, '0')}:00 · ${formatMetricValue(grid[hover.day][hover.hour], unit)}`
    : ''

  return (
    <Box className="usage-chart-wrap">
      <svg viewBox={`0 0 ${width} ${height + 16}`} className="usage-heatmap" role="img" aria-label="Time-of-day usage heatmap" onMouseLeave={() => setHover(null)}>
        {dayLabels.map((label, day) => (
          <text key={label} x={0} y={day * (cellH + gap) + cellH / 2 + 4} className="usage-axis-label">
            {label}
          </text>
        ))}
        {grid.map((row, day) =>
          row.map((value, hour) => (
            <rect
              key={`${day}-${hour}`}
              x={hourLabelW + hour * (cellW + gap)}
              y={day * (cellH + gap)}
              width={cellW}
              height={cellH}
              rx={2}
              fill="#06c8ff"
              fillOpacity={max ? 0.08 + 0.85 * (value / max) : 0.08}
              onMouseEnter={() => setHover({ day, hour })}
              stroke={hover && hover.day === day && hover.hour === hour ? '#ffffff' : 'none'}
              strokeOpacity={0.7}
            />
          ))
        )}
        {[0, 6, 12, 18, 23].map((hour) => (
          <text key={hour} x={hourLabelW + hour * (cellW + gap)} y={height + 14} className="usage-axis-label" textAnchor={hour === 0 ? 'start' : hour === 23 ? 'end' : 'middle'}>
            {String(hour).padStart(2, '0')}
          </text>
        ))}
      </svg>
      {hoverLabel && <div className="usage-chart-tooltip" aria-live="polite">{hoverLabel}</div>}
    </Box>
  )
}

function ForecastPanel({ forecast, unit }) {
  if (!forecast) return null
  const { confidence, rates, metric_type: metricType } = forecast

  const rows = []
  if (metricType === 'rate_limit' || metricType === 'remaining') {
    if (forecast.remaining !== undefined) rows.push({ label: 'Remaining', value: formatMetricValue(forecast.remaining, unit) })
    if (forecast.projected_at_reset !== undefined) rows.push({ label: 'Projected at reset', value: formatMetricValue(forecast.projected_at_reset, unit) })
    if (forecast.projected_at_reset_pct !== undefined) rows.push({ label: 'Projected %', value: formatMetricValue(forecast.projected_at_reset_pct * 100, '%') })
    if (formatLocalTime(forecast.exhaustion_at)) rows.push({ label: 'Est. exhaustion', value: formatLocalTime(forecast.exhaustion_at) })
    if (forecast.sustainable_per_day !== undefined) rows.push({ label: 'Sustainable / day', value: formatMetricValue(forecast.sustainable_per_day, unit) })
  }
  if (metricType === 'balance') {
    if (forecast.balance !== undefined) rows.push({ label: 'Balance', value: formatMetricValue(forecast.balance, unit) })
    if (forecast.estimated_remaining_days !== undefined) rows.push({ label: 'Est. remaining', value: `${forecast.estimated_remaining_days} days` })
    if (formatCalendarDate(forecast.exhaustion_date)) rows.push({ label: 'Exhaustion date', value: formatCalendarDate(forecast.exhaustion_date) })
  }
  if (metricType === 'counter') {
    if (forecast.spent_this_window !== undefined) rows.push({ label: 'Spent this window', value: formatMetricValue(forecast.spent_this_window, unit) })
    if (forecast.projected_window_end !== undefined) rows.push({ label: 'Projected window end', value: formatMetricValue(forecast.projected_window_end, unit) })
  }
  if (metricType === 'rolling_total') {
    if (forecast.value !== undefined) rows.push({ label: 'Current', value: formatMetricValue(forecast.value, unit) })
  }

  if (rates?.avg_7d !== null && rates?.avg_7d !== undefined) rows.push({ label: '7-day rate', value: formatMetricValue(rates.avg_7d, unit) + '/day' })
  if (rates?.current_24h !== null && rates?.current_24h !== undefined) rows.push({ label: '24h rate', value: formatMetricValue(rates.current_24h, unit) + '/day' })
  if (forecast.pace_ratio !== null && forecast.pace_ratio !== undefined) {
    rows.push({ label: 'Pace', value: paceRatioLabel(forecast.pace_ratio), status: paceStatus(forecast.pace_ratio) })
  }

  return (
    <Card variant="outlined" className="glass-panel">
      <CardContent>
        <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
          <Typography variant="overline" color="primary.main">Forecast</Typography>
          {confidence && <Chip size="small" color={confidenceColor(confidence.level)} label={`${confidence.level} confidence`} />}
        </Stack>
        {rows.length === 0 ? (
          <Typography variant="body2" color="text.secondary">Not enough data to forecast this metric.</Typography>
        ) : (
          <Stack spacing={1}>
            {rows.map((row) => (
              <Box key={row.label} className="usage-stat-row">
                <Typography variant="body2" color="text.secondary">{row.label}</Typography>
                <Typography variant="body2" color={row.status === 'warning' ? 'warning.main' : undefined}>{row.value}</Typography>
              </Box>
            ))}
          </Stack>
        )}
        {confidence?.reason && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>{confidence.reason}</Typography>}
      </CardContent>
    </Card>
  )
}

function CapacityHistoryChart({ buckets }) {
  const [hoverIndex, setHoverIndex] = useState(null)
  const points = (buckets || []).map((bucket, index) => ({ index, value: bucket.value })).filter((point) => typeof point.value === 'number')
  if (points.length < 2) {
    return <Typography variant="body2" color="text.secondary">Not enough history to chart capacity yet.</Typography>
  }
  const width = 720
  const height = 160
  const pad = { top: 10, right: 12, bottom: 22, left: 34 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom
  const yMax = utilizationChartScale([{ buckets }])
  const x = (index) => pad.left + (points.length > 1 ? (index / (points.length - 1)) * innerW : innerW / 2)
  const y = (value) => pad.top + (1 - Math.max(0, Math.min(yMax, Number(value))) / yMax) * innerH
  const d = points.map((point, i) => `${i === 0 ? 'M' : 'L'} ${x(point.index)} ${y(point.value)}`).join(' ')
  const ticks = Array.from({ length: Math.floor(yMax / 50) + 1 }, (_, index) => index * 50)

  function handlePointerMove(event) {
    const rect = event.currentTarget.getBoundingClientRect()
    const relativeX = ((event.clientX - rect.left) / rect.width) * width
    const clamped = Math.max(pad.left, Math.min(width - pad.right, relativeX))
    const index = points.length > 1 ? Math.round(((clamped - pad.left) / innerW) * (points.length - 1)) : 0
    setHoverIndex(Math.max(0, Math.min(points.length - 1, index)))
  }

  const hovered = hoverIndex === null ? null : points[hoverIndex]
  const hoverX = hovered === null ? null : x(hovered.index)
  const hoverY = hovered === null ? null : y(hovered.value)

  return (
    <Box className="usage-chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="usage-chart"
        role="img"
        aria-label="Capacity history"
        preserveAspectRatio="none"
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverIndex(null)}
        tabIndex={0}
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke={tick === 100 ? 'rgba(255,255,255,0.32)' : 'rgba(255,255,255,0.06)'} strokeWidth={tick === 100 ? '1.5' : '1'} />
            <text x={pad.left - 6} y={y(tick) + 3} textAnchor="end" className="usage-axis-label">{tick}%</text>
          </g>
        ))}
        <path d={d} fill="none" stroke="#06c8ff" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        {hovered !== null && (
          <g className="usage-chart-hover">
            <line x1={hoverX} x2={hoverX} y1={pad.top} y2={height - pad.bottom} />
            <circle cx={hoverX} cy={hoverY} r="4" />
          </g>
        )}
      </svg>
      {hovered !== null && (
        <div className="usage-chart-tooltip" aria-live="polite">
          {formatAxis(new Date(hovered.value && buckets[hovered.index]?.start))} · {formatPercent(hovered.value)}
        </div>
      )}
    </Box>
  )
}

function CapacityPanel({ capacity }) {
  if (!capacity) return null
  const { capacity_used_pct: used, capacity_remaining_pct: remaining, overage_pct: overage, reset_at: resetAt, pace_ratio: paceRatio } = capacity
  if (used === null || used === undefined) {
    return (
      <Card variant="outlined" className="glass-panel">
        <CardContent>
          <Typography variant="overline" color="primary.main">Capacity</Typography>
          <Typography variant="body2" color="text.secondary">This provider does not expose a normalizable quota/capacity metric.</Typography>
        </CardContent>
      </Card>
    )
  }
  return (
    <Card variant="outlined" className="glass-panel">
      <CardContent>
        <Typography variant="overline" color="primary.main">Capacity</Typography>
        <Stack spacing={1} sx={{ mt: 1 }}>
          <Box className="usage-stat-row">
            <Typography variant="body2" color="text.secondary">Used</Typography>
            <Typography variant="body2">{utilizationOverflowLabel({ utilization_pct: used, overage_pct: overage })}</Typography>
          </Box>
          {remaining !== null && remaining !== undefined && (
            <Box className="usage-stat-row">
              <Typography variant="body2" color="text.secondary">Remaining</Typography>
              <Typography variant="body2">{formatPercent(remaining)}</Typography>
            </Box>
          )}
          {capacity.is_stale && (
            <Typography variant="caption" color="warning.main">Stale: this value has not changed for hours.</Typography>
          )}
          {formatLocalTime(resetAt) && (
            <Box className="usage-stat-row">
              <Typography variant="body2" color="text.secondary">Resets</Typography>
              <Typography variant="body2">{formatLocalTime(resetAt)}</Typography>
            </Box>
          )}
          {paceRatio !== null && paceRatio !== undefined && (
            <Box className="usage-stat-row">
              <Typography variant="body2" color="text.secondary">Pace</Typography>
              <Typography variant="body2" color={paceStatus(paceRatio) === 'warning' ? 'warning.main' : undefined}>{paceRatioLabel(paceRatio)}</Typography>
            </Box>
          )}
          {quotaImpactLabel(capacity.quota_impact) && (
            <Box className="usage-stat-row">
              <Typography variant="body2" color="text.secondary">Quota impact</Typography>
              <Typography variant="body2">{quotaImpactLabel(capacity.quota_impact)}</Typography>
            </Box>
          )}
        </Stack>
        <Box sx={{ mt: 2 }}>
          <Typography variant="overline" color="primary.main" sx={{ display: 'block', mb: 1 }}>Capacity history</Typography>
          <CapacityHistoryChart buckets={capacity.buckets} />
        </Box>
      </CardContent>
    </Card>
  )
}

function ComparisonPanel({ comparison, unit }) {
  if (!comparison || (comparison.current === null && comparison.previous === null)) return null
  return (
    <Card variant="outlined" className="glass-panel">
      <CardContent>
        <Typography variant="overline" color="primary.main">Previous period</Typography>
        <Stack spacing={1} sx={{ mt: 1 }}>
          <Box className="usage-stat-row">
            <Typography variant="body2" color="text.secondary">Current</Typography>
            <Typography variant="body2">{formatMetricValue(comparison.current, unit)}</Typography>
          </Box>
          <Box className="usage-stat-row">
            <Typography variant="body2" color="text.secondary">Previous</Typography>
            <Typography variant="body2">{formatMetricValue(comparison.previous, unit)}</Typography>
          </Box>
          <Box className="usage-stat-row">
            <Typography variant="body2" color="text.secondary">Change</Typography>
            <Typography variant="body2" color={comparison.change_pct >= 0 ? 'error' : 'success'}>
              {comparison.change_pct === null || comparison.change_pct === undefined ? '-' : `${comparison.change_pct > 0 ? '+' : ''}${comparison.change_pct}%`}
            </Typography>
          </Box>
        </Stack>
      </CardContent>
    </Card>
  )
}

function DailyTable({ rows, metricType, unit }) {
  if (!rows || rows.length === 0) {
    return <Typography variant="body2" color="text.secondary">No daily breakdown available.</Typography>
  }
  return (
    <Box className="usage-table" component="table">
      <thead>
        <tr>
          <th>Date</th>
          <th>Usage</th>
          <th>Peak hour</th>
          <th>Change</th>
          <th>Status</th>
        </tr>
      </thead>
      <tbody>
        {rows.slice().reverse().map((row) => {
          const primary = isDeltaMetric(metricType) ? row.usage : row.value
          return (
            <tr key={row.date}>
              <td>{row.date}</td>
              <td>{formatMetricValue(primary, unit)}</td>
              <td>{peakLabel(row.peak_hour)}</td>
              <td>{row.change_pct === null || row.change_pct === undefined ? '-' : `${row.change_pct > 0 ? '+' : ''}${row.change_pct}%`}</td>
              <td><Chip size="small" label={changeStatus(row.change_pct)} /></td>
            </tr>
          )
        })}
      </tbody>
    </Box>
  )
}

function OverviewTotalsCards({ totals }) {
  const cards = overviewTotalCards(totals)
  if (cards.length === 0) return null
  return (
    <Grid container spacing={2}>
      {cards.map((card) => (
        <Grid size={{ xs: 6, md: 3 }} key={card.unit}>
          <Box className="summary-card glass-panel">
            <div className="summary-label">{card.label}</div>
            <div className="summary-value">{formatMetricValue(card.value, card.unit)}</div>
          </Box>
        </Grid>
      ))}
    </Grid>
  )
}

function OverviewSummaryCards({ overview }) {
  const cards = pressureSummaryCards(overview)
  return (
    <Grid container spacing={2}>
      {cards.map((card) => (
        <Grid size={{ xs: 12, sm: 6, lg: 3 }} key={card.key}>
          <Box className="summary-card glass-panel">
            <div className="summary-label">{card.label}</div>
            <div className="summary-value">{card.value}</div>
            <Typography variant="caption" color="text.secondary">{card.detail}</Typography>
          </Box>
        </Grid>
      ))}
    </Grid>
  )
}

function CapacityBars({ providers }) {
  const measurable = sortedCapacityProviders(providers)
  const unavailable = unmeasurableProviders(providers)
  return (
    <Stack spacing={1.5}>
      {measurable.length === 0 && <Typography variant="body2" color="text.secondary">No providers expose normalizable quota data yet.</Typography>}
      {measurable.map((row) => (
        <Box key={row.config_id}>
          <Stack direction="row" sx={{ justifyContent: 'space-between', gap: 2, mb: 0.5 }}>
            <Typography variant="body2">{providerNameWithLabel(row.provider, row.label, { disambiguate: row.disambiguate })}</Typography>
            <Typography variant="body2" color="text.secondary">{utilizationOverflowLabel(row)}</Typography>
          </Stack>
          <Box className={`capacity-bar capacity-bar-${row.utilization_pct >= 85 ? 'critical' : row.utilization_pct >= 70 ? 'warning' : 'normal'}`}>
            <Box sx={{ width: `${Math.max(0, Math.min(100, row.utilization_pct))}%` }} />
          </Box>
          <Typography variant="caption" color="text.secondary">
            {formatPercent(row.remaining_pct)} remaining{row.overage_pct ? ` · ${formatPercent(row.overage_pct)} over allowance` : ''}{formatLocalTime(row.reset_at) ? ` · resets ${formatLocalTime(row.reset_at)}` : ''}
          </Typography>
        </Box>
      ))}
      {unavailable.length > 0 && (
        <Stack direction="row" spacing={1} sx={{ flexWrap: 'wrap', pt: 1 }}>
          {unavailable.map((row) => (
            <Chip key={row.config_id} size="small" variant="outlined" label={`${row.provider}: ${row.exclusion_reason || 'No quota available'}`} />
          ))}
        </Stack>
      )}
    </Stack>
  )
}

function AttentionRisks({ overview }) {
  const rows = riskRows(overview)
  if (rows.length === 0) {
    return <Typography variant="body2" color="text.secondary">No provider currently crosses the attention threshold.</Typography>
  }
  return (
    <Grid container spacing={2}>
      {rows.map((row) => (
        <Grid size={{ xs: 12, md: 6 }} key={row.config_id}>
          <Box className={`risk-card risk-card-${row.state || 'warning'}`}>
            <Stack direction="row" sx={{ justifyContent: 'space-between', gap: 1 }}>
              <Typography variant="subtitle2">{providerNameWithLabel(row.provider, row.label, { disambiguate: row.disambiguate })}</Typography>
              <Chip size="small" color={(row.state === 'critical' || row.state === 'exhausted') ? 'error' : 'warning'} label={row.state || 'warning'} />
            </Stack>
            <Typography variant="body2" sx={{ mt: 0.75 }}>{utilizationOverflowLabel(row)}</Typography>
            <Typography variant="caption" color="text.secondary">
              {row.reason || `${formatPercent(row.remaining_pct)} remaining`}{row.forecast_pct ? ` · projected ${formatPercent(row.forecast_pct)}` : ''}
            </Typography>
          </Box>
        </Grid>
      ))}
    </Grid>
  )
}

function ProviderComparisonTable({ providers }) {
  if (!providers || providers.length === 0) {
    return <Typography variant="body2" color="text.secondary">No provider data to compare yet.</Typography>
  }
  return (
    <Box className="usage-table" component="table">
      <thead>
        <tr>
          <th>Provider</th>
          <th>Current usage</th>
          <th>Capacity</th>
          <th>Burn/Trend</th>
          <th>Forecast/Reset</th>
          <th>Data</th>
        </tr>
      </thead>
      <tbody>
        {providers.map((row) => (
          <tr key={row.config_id}>
            <td>{providerNameWithLabel(row.provider, row.label, { disambiguate: row.disambiguate })}</td>
            <td>
              <Stack spacing={0.5}>
                <span>{formatMetricValue(row.value, row.unit)}{row.share_pct !== null && row.share_pct !== undefined ? ` · ${row.share_pct}% of ${row.unit}` : ''}</span>
                {hermesActivityLabel(row.hermes_activity) && (
                  <Typography variant="caption" color="text.secondary">{hermesActivityLabel(row.hermes_activity)}</Typography>
                )}
                {row.estimated_cost !== null && row.estimated_cost !== undefined && (
                  <Tooltip title={row.estimated_cost_source || 'Estimated from model + token pricing'} arrow>
                    <Typography variant="caption" color="text.secondary" component="span">Estimated cost {formatMetricValue(row.estimated_cost, 'USD')}</Typography>
                  </Tooltip>
                )}
              </Stack>
            </td>
            <td>{row.utilization_pct === null || row.utilization_pct === undefined ? (row.exclusion_reason || 'No quota available') : utilizationOverflowLabel(row)}</td>
            <td>{row.utilization_trend_pct !== null && row.utilization_trend_pct !== undefined ? formatTrend(row.utilization_trend_pct, ' pts') : formatTrend(row.trend_pct)}</td>
            <td>{row.forecast_pct ? `Projected ${formatPercent(row.forecast_pct)}` : formatLocalTime(row.reset_at) || '-'}</td>
            <td><Stack direction="row" spacing={0.5} sx={{ flexWrap: 'wrap', alignItems: 'center' }}><Chip size="small" variant="outlined" label={qualityLabel(row.quality)} />{row.authoritative_source && <Chip size="small" variant="outlined" label={row.corroborating_sources?.length ? `${row.authoritative_source} + ${row.corroborating_sources.length}` : row.authoritative_source} />}<ProviderAuditPanel provider={row} /></Stack></td>
          </tr>
        ))}
      </tbody>
    </Box>
  )
}

const SERIES_COLORS = ['#06c8ff', '#8b5cf6', '#38e6a1', '#ffbf69', '#ff6685', '#a78bfa', '#63e3ff', '#f0abfc']

function UtilizationChart({ comparison }) {
  const [hoverIndex, setHoverIndex] = useState(null)
  if (!comparison || comparison.length === 0) {
    return <Typography variant="body2" color="text.secondary">No quota-tracking providers to overlay.</Typography>
  }
  const width = 720
  const height = 220
  const pad = { top: 12, right: 12, bottom: 26, left: 34 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom
  const maxLen = Math.max(...comparison.map((series) => (series.buckets || []).length))
  const yMax = utilizationChartScale(comparison)
  const ticks = Array.from({ length: Math.floor(yMax / 25) + 1 }, (_, index) => index * 25)
  const x = (index) => pad.left + (maxLen > 1 ? (index / (maxLen - 1)) * innerW : innerW / 2)
  const y = (value) => pad.top + (1 - Math.max(0, Math.min(yMax, Number(value))) / yMax) * innerH

  function handlePointerMove(event) {
    const rect = event.currentTarget.getBoundingClientRect()
    const relativeX = ((event.clientX - rect.left) / rect.width) * width
    const clamped = Math.max(pad.left, Math.min(width - pad.right, relativeX))
    const index = maxLen > 1 ? Math.round(((clamped - pad.left) / innerW) * (maxLen - 1)) : 0
    setHoverIndex(Math.max(0, Math.min(maxLen - 1, index)))
  }

  const hoverX = hoverIndex === null ? null : x(hoverIndex)
  const hoverRows = hoverIndex === null
    ? []
    : comparison
      .map((series) => {
        const value = (series.buckets || [])[hoverIndex]?.value
        const baseName = providerNameWithLabel(series.provider, series.label, { disambiguate: series.disambiguate })
        return { id: `${series.config_id}:${series.metric}`, displayName: series.window ? `${baseName} · ${series.window}` : baseName, value: typeof value === 'number' ? value : null }
      })
      .filter((row) => row.value !== null)

  return (
    <Box className="usage-chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="usage-chart"
        role="img"
        aria-label="Provider utilization overlay"
        preserveAspectRatio="none"
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverIndex(null)}
        onFocus={() => setHoverIndex(maxLen - 1)}
        onBlur={() => setHoverIndex(null)}
        tabIndex={0}
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke={tick === 100 ? 'rgba(255,255,255,0.32)' : 'rgba(255,255,255,0.06)'} strokeWidth={tick === 100 ? '1.5' : '1'} />
            <text x={pad.left - 6} y={y(tick) + 3} textAnchor="end" className="usage-axis-label">{tick}%</text>
          </g>
        ))}
        {comparison.map((series, seriesIndex) => {
          const color = SERIES_COLORS[seriesIndex % SERIES_COLORS.length]
          const points = (series.buckets || []).map((bucket, index) => ({ index, value: bucket.value })).filter((point) => typeof point.value === 'number')
          if (points.length < 2) return null
          const d = points.map((point, i) => `${i === 0 ? 'M' : 'L'} ${x(point.index)} ${y(point.value)}`).join(' ')
          const hoveredValue = hoverIndex === null ? null : (series.buckets || [])[hoverIndex]?.value
          const showHoverDot = hoveredValue !== undefined && typeof hoveredValue === 'number' && points.some((point) => point.index === hoverIndex)
          return (
            <g key={`${series.config_id}:${series.metric}`}>
              <path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              {showHoverDot && (
                <circle cx={x(hoverIndex)} cy={y(hoveredValue)} r="4" fill={color} stroke="rgba(255,255,255,0.9)" strokeWidth="1.5" />
              )}
            </g>
          )
        })}
        {hoverX !== null && (
          <g className="usage-chart-hover">
            <line x1={hoverX} x2={hoverX} y1={pad.top} y2={height - pad.bottom} />
          </g>
        )}
      </svg>
      {hoverRows.length > 0 && (
        <div className="usage-chart-tooltip usage-chart-tooltip--multi" aria-live="polite">
          {hoverRows.map((row) => (
            <div key={row.id}>{row.displayName}: {formatPercent(row.value)}</div>
          ))}
        </div>
      )}
      <Stack direction="row" spacing={2} sx={{ flexWrap: 'wrap', mt: 1 }}>
        {comparison.map((series, seriesIndex) => (
          <Stack key={`${series.config_id}:${series.metric}`} direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: SERIES_COLORS[seriesIndex % SERIES_COLORS.length] }} />
            <Typography variant="caption" color="text.secondary">{series.window ? `${providerNameWithLabel(series.provider, series.label, { disambiguate: series.disambiguate })} · ${series.window}` : providerNameWithLabel(series.provider, series.label, { disambiguate: series.disambiguate })}</Typography>
          </Stack>
        ))}
      </Stack>
    </Box>
  )
}

function ActivityChart({ dimension, unit }) {
  const [hoverIndex, setHoverIndex] = useState(null)
  const providers = dimension?.providers || []
  if (providers.length === 0) {
    return <Typography variant="body2" color="text.secondary">No providers expose this activity dimension.</Typography>
  }
  const width = 720
  const height = 220
  const pad = { top: 12, right: 12, bottom: 26, left: 40 }
  const innerW = width - pad.left - pad.right
  const innerH = height - pad.top - pad.bottom
  const maxLen = Math.max(...providers.map((provider) => (provider.buckets || []).length))
  const yMax = activityChartScale(dimension)
  const x = (index) => pad.left + (maxLen > 1 ? (index / (maxLen - 1)) * innerW : innerW / 2)
  const y = (value) => pad.top + (1 - Math.max(0, Math.min(yMax, Number(value))) / yMax) * innerH
  const ticks = [0, 0.5, 1].map((f) => Math.round(yMax * f))

  function handlePointerMove(event) {
    const rect = event.currentTarget.getBoundingClientRect()
    const relativeX = ((event.clientX - rect.left) / rect.width) * width
    const clamped = Math.max(pad.left, Math.min(width - pad.right, relativeX))
    const index = maxLen > 1 ? Math.round(((clamped - pad.left) / innerW) * (maxLen - 1)) : 0
    setHoverIndex(Math.max(0, Math.min(maxLen - 1, index)))
  }

  const hoverX = hoverIndex === null ? null : x(hoverIndex)
  const hoverRows = hoverIndex === null
    ? []
    : providers
      .map((provider) => {
        const value = (provider.buckets || [])[hoverIndex]?.total
        return { provider: provider.provider, label: provider.label, disambiguate: provider.disambiguate, value: typeof value === 'number' ? value : null }
      })
      .filter((row) => row.value !== null)

  return (
    <Box className="usage-chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="usage-chart"
        role="img"
        aria-label={`Provider ${unit || 'activity'} over time`}
        preserveAspectRatio="none"
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoverIndex(null)}
        onFocus={() => setHoverIndex(maxLen - 1)}
        onBlur={() => setHoverIndex(null)}
        tabIndex={0}
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
            <text x={pad.left - 6} y={y(tick) + 3} textAnchor="end" className="usage-axis-label">{formatMetricValue(tick, unit)}</text>
          </g>
        ))}
        {providers.map((provider, seriesIndex) => {
          const color = SERIES_COLORS[seriesIndex % SERIES_COLORS.length]
          const points = (provider.buckets || []).map((bucket, index) => ({ index, value: bucket.total })).filter((point) => typeof point.value === 'number')
          if (points.length < 2) return null
          const d = points.map((point, i) => `${i === 0 ? 'M' : 'L'} ${x(point.index)} ${y(point.value)}`).join(' ')
          const hoveredValue = hoverIndex === null ? null : (provider.buckets || [])[hoverIndex]?.total
          const showHoverDot = hoveredValue !== undefined && typeof hoveredValue === 'number' && points.some((point) => point.index === hoverIndex)
          return (
            <g key={provider.config_id}>
              <path d={d} fill="none" stroke={color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              {showHoverDot && (
                <circle cx={x(hoverIndex)} cy={y(hoveredValue)} r="4" fill={color} stroke="rgba(255,255,255,0.9)" strokeWidth="1.5" />
              )}
            </g>
          )
        })}
        {hoverX !== null && (
          <g className="usage-chart-hover">
            <line x1={hoverX} x2={hoverX} y1={pad.top} y2={height - pad.bottom} />
          </g>
        )}
      </svg>
      {hoverRows.length > 0 && (
        <div className="usage-chart-tooltip usage-chart-tooltip--multi" aria-live="polite">
          {hoverRows.map((row) => (
            <div key={`${row.provider}:${row.label}`}>{providerNameWithLabel(row.provider, row.label, { disambiguate: row.disambiguate })}: {formatMetricValue(row.value, unit)}</div>
          ))}
        </div>
      )}
      <Stack direction="row" spacing={2} sx={{ flexWrap: 'wrap', mt: 1 }}>
        {providers.map((provider, seriesIndex) => (
          <Stack key={provider.config_id} direction="row" spacing={0.75} sx={{ alignItems: 'center' }}>
            <Box sx={{ width: 10, height: 10, borderRadius: '50%', backgroundColor: SERIES_COLORS[seriesIndex % SERIES_COLORS.length] }} />
            <Typography variant="caption" color="text.secondary">{providerNameWithLabel(provider.provider, provider.label, { disambiguate: provider.disambiguate })}</Typography>
          </Stack>
        ))}
      </Stack>
    </Box>
  )
}

function ActivityShare({ dimension }) {
  const rows = activityShareRows(dimension)
  if (rows.length === 0) {
    return <Typography variant="body2" color="text.secondary">No providers expose this activity dimension.</Typography>
  }
  return (
    <Stack spacing={1.5}>
      {rows.map((row) => (
        <Box key={row.config_id}>
          <Stack direction="row" sx={{ justifyContent: 'space-between', gap: 2, mb: 0.5 }}>
            <Typography variant="body2">{providerNameWithLabel(row.provider, row.label, { disambiguate: row.disambiguate })}</Typography>
            <Typography variant="body2" color="text.secondary">
              {formatMetricValue(row.value, row.unit)} · {formatPercent(row.share_pct)} of {row.unit}
            </Typography>
          </Stack>
          <Box className="capacity-bar capacity-bar-normal">
            <Box sx={{ width: `${Math.max(0, Math.min(100, row.shareFraction * 100))}%` }} />
          </Box>
        </Box>
      ))}
    </Stack>
  )
}

export function openRouterAnalyticsState(data, requestedGroupBy = null) {
  const allowedStates = new Set(['ready', 'empty', 'partial', 'stale', 'unavailable', 'unsupported', 'unauthorized'])
  const state = allowedStates.has(data?.state) ? data.state : 'unavailable'
  const available = state === 'ready' || state === 'partial' || state === 'stale'
  const rows = available ? (data?.groups || []).filter((row) => !requestedGroupBy || row.dimension === requestedGroupBy) : []
  return { state, rows, scope: available ? data?.scope || null : null, workspace: available ? data?.workspace_id || data?.workspace || null : null, grouping: available ? requestedGroupBy || null : null, totals: available ? data?.totals || {} : {}, coverage: available ? data?.coverage : undefined, lastSuccessAt: available ? data?.last_success_at : undefined }
}

export function OpenRouterAnalyticsPanel({ data, groupBy, onGroupBy, workspaceId, onWorkspaceId, error = '', loading = false }) {
  const result = openRouterAnalyticsState(data, groupBy)
  const labels = {
    empty: 'No completed OpenRouter UTC days are available in this range.',
    partial: 'OpenRouter Analytics data is partial for this range; totals may be incomplete.',
    stale: 'OpenRouter Analytics data is stale; the last successful result is shown.',
    unavailable: 'OpenRouter Analytics Query is unavailable for this credential or range.',
    unsupported: 'OpenRouter Analytics is unsupported for this credential.',
    unauthorized: 'OpenRouter Analytics is unauthorized for this credential.'
  }
  if (loading) return <Alert severity="info">Loading OpenRouter Analytics…</Alert>
  if (error) return <Alert severity="error">OpenRouter Analytics request failed: {error}</Alert>
  if (!['ready', 'partial', 'stale'].includes(result.state)) return <Alert severity={['unavailable', 'unsupported', 'unauthorized'].includes(result.state) ? 'warning' : 'info'}>{labels[result.state]}</Alert>
  const totals = result.totals
  const groupLabel = result.grouping || groupBy
  const metric = (key, unit) => totals[key] == null ? '—' : formatMetricValue(totals[key], unit)
  return <Card variant="outlined" className="glass-panel" component="section" aria-label="OpenRouter account analytics">
    <CardContent>
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={1} sx={{ justifyContent: 'space-between', mb: 1 }}>
        <Box><Typography variant="overline" color="primary.main">OpenRouter Analytics Query</Typography><Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>Authoritative account totals are separate from grouped results. Completed UTC days only.</Typography><Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>Scope: {result.scope || '—'}{result.workspace ? ` · Workspace: ${result.workspace}` : ''} · Grouping: {groupLabel || 'none'}</Typography></Box>
        <Stack direction="row" spacing={1}><FormControl size="small" sx={{ minWidth: 150 }}><InputLabel>Breakdown</InputLabel><Select value={groupBy} label="Breakdown" onChange={(event) => onGroupBy(event.target.value)}><MenuItem value="workspace">Workspaces</MenuItem><MenuItem value="model">Models</MenuItem><MenuItem value="provider">Upstream providers</MenuItem></Select></FormControl>{data?.capabilities?.account_scope && groupBy === 'workspace' && result.rows.length > 0 && <FormControl size="small" sx={{ minWidth: 160 }}><InputLabel>Scope</InputLabel><Select value={workspaceId || ''} label="Scope" onChange={(event) => onWorkspaceId(event.target.value || null)}><MenuItem value="">Account</MenuItem>{result.rows.map((row) => <MenuItem key={row.value} value={row.value}>{row.value}</MenuItem>)}</Select></FormControl>}</Stack>
      </Stack>
      {result.state !== 'ready' && <Alert severity={result.state === 'stale' ? 'warning' : 'info'} sx={{ mb: 1 }}>{labels[result.state]} Coverage: {Math.round((result.coverage?.coverage || 0) * 100)}%.</Alert>}
      <Grid container spacing={1.5} sx={{ mb: 2 }}>
        {[["Spend", metric('openrouter_account_spend', 'USD')], ["Requests", metric('openrouter_account_requests', 'requests')], ["Prompt tokens", metric('openrouter_account_prompt_tokens', 'tokens')], ["Completion tokens", metric('openrouter_account_completion_tokens', 'tokens')]].map(([label, amount]) => <Grid key={label} size={{ xs: 6, md: 3 }}><Box className="overview-stat-card"><Typography variant="caption" color="text.secondary">{label}</Typography><Typography variant="h6">{amount}</Typography></Box></Grid>)}
      </Grid>
      {result.rows.length ? <Stack spacing={0.75}>{result.rows.map((row) => <Stack key={row.value} direction="row" sx={{ justifyContent: 'space-between', gap: 2 }}><Typography variant="body2">{row.value}</Typography><Typography variant="body2" color="text.secondary">{formatMetricValue(row.totals.openrouter_account_spend, 'USD')} · {formatMetricValue(row.totals.openrouter_account_requests, 'requests')}</Typography></Stack>)}</Stack> : <Typography variant="body2" color="text.secondary">No complete {groupLabel} breakdown is available. This does not change the account total.</Typography>}
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>Scope: {result.scope}. Last completed day: {result.lastSuccessAt ? String(result.lastSuccessAt).slice(0, 10) : '—'}.</Typography>
    </CardContent>
  </Card>
}

function EconomicsPanel({ economics }) {
  const [expanded, setExpanded] = useState({})
  if (!economics) return null
  const providers = economics.providers || []
  const cards = economicsSummaryCards(economics)
  const providerLevel = providerLevelRows(economics)
  const maxAmount = Math.max(1, ...providers.flatMap((row) => [row.cost_basis?.amount || 0, row.api_equivalent?.value || 0]))
  return (
    <Card variant="outlined" className="glass-panel">
      <CardContent>
        <Typography variant="overline" color="primary.main">Value / Cost Efficiency</Typography>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 2 }}>
          API-equivalent value estimates what the observed model/token workload would cost at list API pricing. It is consumption economics, not business ROI.
        </Typography>
        <Grid container spacing={2} sx={{ mb: 2 }}>
          {cards.map((card) => (
            <Grid key={card.key} size={{ xs: 12, sm: 6, lg: 3 }}>
              <Box className="overview-stat-card">
                <Typography variant="caption" color="text.secondary">{card.label}</Typography>
                <Typography variant="h6">{card.value}</Typography>
                <Typography variant="caption" color="text.secondary">{card.detail}</Typography>
              </Box>
            </Grid>
          ))}
        </Grid>
        {providers.length === 0 ? (
          <Typography variant="body2" color="text.secondary">No provider billing data is configured yet.</Typography>
        ) : (
          <Stack spacing={2}>
            {providers.map((row) => {
              const cost = row.cost_basis?.amount
              const value = row.api_equivalent?.value
              const trend = valueTrendPoints(row)
              const isExpanded = Boolean(expanded[row.config_id])
              return (
                <Box key={row.config_id}>
                  <Stack direction={{ xs: 'column', md: 'row' }} spacing={1} sx={{ justifyContent: 'space-between', mb: 0.75 }}>
                    <Typography variant="body2">{providerNameWithLabel(row.provider, row.label, { disambiguate: row.disambiguate })}</Typography>
                    <Typography variant="body2" color="text.secondary">
                      {row.pricing_model} · cost {formatMoney(cost, row.cost_basis?.currency)} · API-equivalent {formatMoney(value, row.api_equivalent?.currency)} · {formatMultiplier(row.economics?.value_multiplier)}
                    </Typography>
                  </Stack>
                  <Stack spacing={0.5}>
                    <Box className="capacity-bar capacity-bar-normal" title="Cost basis">
                      <Box sx={{ width: `${Math.max(0, Math.min(100, ((cost || 0) / maxAmount) * 100))}%` }} />
                    </Box>
                    <Box className="capacity-bar capacity-bar-warning" title="API-equivalent value">
                      <Box sx={{ width: `${Math.max(0, Math.min(100, ((value || 0) / maxAmount) * 100))}%` }} />
                    </Box>
                  </Stack>
                  <Typography variant="caption" color="text.secondary">
                    Pricing coverage {row.observed?.pricing_coverage?.priced_token_pct ?? row.observed?.priced_token_pct ?? '-'}% ({row.observed?.pricing_coverage?.level || 'insufficient'}) · Attribution {row.observed?.attribution_confidence?.level || row.confidence || 'insufficient'} · {row.comparison_eligible ? 'eligible for comparison' : row.exclusion_reason}
                  </Typography>
                  {trend.length > 0 && (
                    <Box sx={{ mt: 1 }}>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 0.5 }}>
                        Value multiplier by billing period
                      </Typography>
                      <Stack spacing={0.25}>
                        {trend.map((point, index) => (
                          <Typography key={`${point.periodStart}-${index}`} variant="caption" color="text.secondary">
                            {point.periodStart ? formatAxis(point.periodStart) : 'Period'} → {formatMultiplier(point.multiplier)} · cost {formatMoney(point.allocatedCost, point.allocatedCurrency)} · API-equivalent {formatMoney(point.apiValue, point.allocatedCurrency)}
                          </Typography>
                        ))}
                      </Stack>
                    </Box>
                  )}
                  <Box sx={{ mt: 0.5 }}>
                    <Button size="small" variant="text" onClick={() => setExpanded((current) => ({ ...current, [row.config_id]: !current[row.config_id] }))}>
                      {isExpanded ? 'Hide' : 'Why this number?'}
                    </Button>
                    <Collapse in={isExpanded}>
                      <Stack spacing={0.25} sx={{ mt: 0.5 }}>
                        {(row.explanation || []).map((line, index) => (
                          <Typography key={index} variant="caption" color="text.secondary">{line}</Typography>
                        ))}
                      </Stack>
                    </Collapse>
                  </Box>
                </Box>
              )
            })}
            <Box className="usage-table" component="table">
              <thead><tr><th>Provider</th><th>Type</th><th>Cost basis</th><th>Tokens</th><th>API-equivalent</th><th>Multiplier</th><th>Effective $/1M</th><th>Pricing coverage</th><th>Attribution</th></tr></thead>
              <tbody>
                {providers.map((row) => (
                  <tr key={row.config_id}>
                    <td>{providerNameWithLabel(row.provider, row.label, { disambiguate: row.disambiguate })}</td>
                    <td>{row.pricing_model}</td>
                    <td>{formatMoney(row.cost_basis?.amount, row.cost_basis?.currency)}</td>
                    <td>{formatMetricValue(row.observed?.tokens, 'tokens')}</td>
                    <td>{formatMoney(row.api_equivalent?.value, row.api_equivalent?.currency)}</td>
                    <td>{formatMultiplier(row.economics?.value_multiplier)}</td>
                    <td>{formatMoney(row.economics?.effective_cost_per_1m_tokens, row.cost_basis?.currency)}</td>
                    <td>{row.observed?.pricing_coverage?.priced_token_pct ?? row.observed?.priced_token_pct ?? '-'}% · {row.observed?.pricing_coverage?.level || 'insufficient'}</td>
                    <td>{row.observed?.attribution_confidence?.level || row.confidence || 'insufficient'}</td>
                  </tr>
                ))}
              </tbody>
            </Box>
          </Stack>
        )}
        {providerLevel.length > 0 && (
          <Box sx={{ mt: 2 }}>
            <Typography variant="overline" color="primary.main">Shared provider workload</Typography>
            <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
              Workload attributed at the provider level (not to a single config) because multiple configs share this provider. It is reported once and never mixed into per-config cost or multiplier.
            </Typography>
            <Stack spacing={1}>
              {providerLevel.map((entry) => (
                <Box key={entry.provider} className="glass-panel" sx={{ p: 1.5 }}>
                  <Stack direction={{ xs: 'column', md: 'row' }} spacing={1} sx={{ justifyContent: 'space-between' }}>
                    <Typography variant="body2">{entry.displayName} - shared across {entry.configCount} config{entry.configCount === 1 ? '' : 's'}</Typography>
                    <Typography variant="body2" color="text.secondary">
                      {formatMetricValue(entry.tokens, 'tokens')} · API-equivalent {formatMoney(entry.apiValue, entry.apiCurrency)}
                    </Typography>
                  </Stack>
                  <Typography variant="caption" color="text.secondary">
                    Pricing coverage {entry.pricedPct != null ? `${entry.pricedPct}%` : '-'} ({entry.coverageLevel || 'insufficient'}) · Attribution {entry.attributionState || 'insufficient'}
                  </Typography>
                  {entry.note && (
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>{entry.note}</Typography>
                  )}
                </Box>
              ))}
            </Stack>
          </Box>
        )}
      </CardContent>
    </Card>
  )
}

export default function UsagePage() {
  const [configs, setConfigs] = useState([])
  const [overview, setOverview] = useState(null)
  const [economics, setEconomics] = useState(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedId = searchParams.get('provider') || 'all'
  const [providerInfo, setProviderInfo] = useState(null)
  const [metric, setMetric] = useState('')
  const [interval, setInterval] = useState('day')
  const [range, setRange] = useState(DEFAULT_RANGE)
  const [timeseries, setTimeseries] = useState(null)
  const [hourly, setHourly] = useState(null)
  const [daily, setDaily] = useState(null)
  const [comparison, setComparison] = useState(null)
  const [forecast, setForecast] = useState(null)
  const [capacity, setCapacity] = useState(null)
  const [openRouterAnalytics, setOpenRouterAnalytics] = useState(null)
  const [openRouterAnalyticsError, setOpenRouterAnalyticsError] = useState('')
  const [openRouterAnalyticsLoading, setOpenRouterAnalyticsLoading] = useState(false)
  const [openRouterGroupBy, setOpenRouterGroupBy] = useState('workspace')
  const [openRouterWorkspaceId, setOpenRouterWorkspaceId] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [overviewMode, setOverviewMode] = useState('capacity')
  const providerCounts = useMemo(() => configs.reduce((counts, item) => {
    const provider = item?.config?.provider
    if (provider) counts[provider] = (counts[provider] || 0) + 1
    return counts
  }, {}), [configs])

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      setError('')
      try {
        const usage = await api.usage()
        if (cancelled) return
        setConfigs(usage)
      } catch (err) {
        if (!cancelled) setError(err.message)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (selectedId !== 'all') return
    let cancelled = false
    const { from, to } = rangeToParams(range)
    async function loadOverview() {
      setError('')
      try {
        const [data, economicsData] = await Promise.all([
          api.analyticsOverview({ interval, timezone: TIMEZONE, from, to }),
          api.analyticsEconomics({ from, to }),
        ])
        if (!cancelled) {
          setOverview(data)
          setEconomics(economicsData)
        }
      } catch (err) {
        if (!cancelled) setError(err.message)
      }
    }
    loadOverview()
    return () => { cancelled = true }
  }, [selectedId, interval, range])

  useEffect(() => {
    if (!selectedId || selectedId === 'all') return
    let cancelled = false
    async function loadProvider() {
      setError('')
      setProviderInfo(null)
      setMetric('')
      setTimeseries(null)
      setHourly(null)
      setDaily(null)
      setComparison(null)
      setForecast(null)
      setCapacity(null)
      setOpenRouterAnalytics(null)
      setOpenRouterAnalyticsError('')
      setOpenRouterAnalyticsLoading(false)
      try {
        const info = await api.analyticsProvider(selectedId)
        if (cancelled) return
        setProviderInfo(info)
        setMetric(info.preferred_metric || info.metrics[0]?.label || '')
        const capacityData = await api.analyticsCapacity(selectedId, { timezone: TIMEZONE }).catch(() => null)
        if (cancelled) return
        setCapacity(capacityData)
      } catch (err) {
        if (!cancelled) setError(err.message)
      }
    }
    loadProvider()
    return () => { cancelled = true }
  }, [selectedId])

  useEffect(() => {
    if (!selectedId || selectedId === 'all' || !metric) return
    let cancelled = false
    const { from, to } = rangeToParams(range)
    async function loadData() {
      setError('')
      try {
        const comparisonWindow = range === '24h' ? 'day' : range === '7d' ? 'week' : 'month'
        const [ts, hourlyData, dailyData, comparisonData, forecastData, economicsData] = await Promise.all([
          api.analyticsTimeseries(selectedId, { metric, interval, timezone: TIMEZONE, from, to }),
          api.analyticsTimeseries(selectedId, { metric, interval: 'hour', timezone: TIMEZONE, from, to }),
          api.analyticsDaily(selectedId, { metric, timezone: TIMEZONE, from, to }),
          api.analyticsComparison(selectedId, { metric, timezone: TIMEZONE, window: comparisonWindow }),
          api.analyticsForecast(selectedId, { metric, timezone: TIMEZONE }),
          api.analyticsEconomics({ from, to, config_id: selectedId }),
        ])
        if (cancelled) return
        setTimeseries(ts)
        setHourly(hourlyData)
        setDaily(dailyData)
        setComparison(comparisonData)
        setForecast(forecastData)
        setEconomics(economicsData)
        const selectedConfig = configs.find((item) => String(item.config.id) === String(selectedId))
        if (selectedConfig?.config?.provider === 'openrouter') {
          setOpenRouterAnalyticsLoading(true)
          setOpenRouterAnalyticsError('')
          try {
            const analytics = await api.analyticsOpenRouter(selectedId, { from, to, group_by: openRouterGroupBy, ...(openRouterWorkspaceId ? { workspace_id: openRouterWorkspaceId } : {}) })
            if (!cancelled) setOpenRouterAnalytics(analytics)
          } catch (err) {
            if (!cancelled) { setOpenRouterAnalytics(null); setOpenRouterAnalyticsError(err.message || 'Unknown error') }
          } finally {
            if (!cancelled) setOpenRouterAnalyticsLoading(false)
          }
        }
      } catch (err) {
        if (!cancelled) setError(err.message)
      }
    }
    loadData()
    return () => { cancelled = true }
  }, [selectedId, metric, interval, range, openRouterGroupBy, openRouterWorkspaceId, configs])

  const metricType = useMemo(() => {
    if (!providerInfo) return 'gauge'
    const selected = providerInfo.metrics.find((m) => m.label === metric)
    return selected?.type || 'gauge'
  }, [providerInfo, metric])
  const unit = useMemo(() => {
    if (!providerInfo) return null
    const selected = providerInfo.metrics.find((m) => m.label === metric)
    return selected?.unit || null
  }, [providerInfo, metric])

  const points = useMemo(() => chartPoints(timeseries?.buckets, metricType, { metric, unit }), [timeseries, metricType, metric, unit])

  const overlay = timeseries?.hermes_overlay
  const overlayPoints = useMemo(
    () => (overlay?.compatible ? chartPoints(overlay.buckets, 'counter', { metric: overlay.metric, unit: overlay.unit }) : []),
    [overlay],
  )

  const dimensions = useMemo(() => activityDimensions(overview), [overview])
  const selectedDimension = useMemo(
    () => dimensions.find((dimension) => dimension.dimension === overviewMode) || null,
    [dimensions, overviewMode],
  )

  return (
    <>
      <header className="page-heading">
        <Box>
          <div className="page-kicker">Usage analytics</div>
          <Typography component="h1" variant="h2">Usage</Typography>
          <Typography component="p">Historical trends, peak-usage windows, and pace-based forecasts derived from your provider snapshots.</Typography>
        </Box>
      </header>

      {error && <Alert severity="error" sx={{ mb: 3 }}>{error}</Alert>}
      {loading && <Box className="loading-state"><Stack spacing={2} sx={{ alignItems: 'center' }}><CircularProgress /><Typography color="text.secondary">Loading usage analytics…</Typography></Stack></Box>}

      {!loading && configs.length === 0 && (
        <Box className="empty-state">
          <div className="empty-state-icon"><InsightsRoundedIcon /></div>
          <Typography variant="h6">No providers connected</Typography>
          <Typography color="text.secondary" sx={{ mt: 1 }}>Connect a provider in Settings to begin collecting usage history.</Typography>
        </Box>
      )}

      {!loading && configs.length > 0 && (
        <Stack spacing={3}>
          <Card id="usage-filters" variant="outlined" className="glass-panel">
            <CardContent>
              <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} sx={{ flexWrap: 'wrap' }}>
                <FormControl size="small" sx={{ minWidth: 200 }}>
                  <InputLabel>Provider</InputLabel>
                  <Select value={selectedId} label="Provider" onChange={(event) => setSearchParams(event.target.value === 'all' ? {} : { provider: event.target.value })}>
                    <MenuItem value="all">All providers</MenuItem>
                    {configs.map((item) => (
                      <MenuItem key={item.config.id} value={String(item.config.id)}>{providerNameWithLabel(item.config.provider, item.config.label, { disambiguate: (providerCounts[item.config.provider] || 0) > 1 })}</MenuItem>
                    ))}
                  </Select>
                </FormControl>
                {providerInfo && (
                  <FormControl size="small" sx={{ minWidth: 200 }}>
                    <InputLabel>Metric</InputLabel>
                    <Select value={metric} label="Metric" onChange={(event) => setMetric(event.target.value)}>
                      {providerInfo.metrics.map((m) => (
                        <MenuItem key={m.label} value={m.label}>{usageMetricLabel(m.label, m.type, m.unit)}</MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                )}
                <FormControl size="small" sx={{ minWidth: 140 }}>
                  <InputLabel>Range</InputLabel>
                  <Select value={range} label="Range" onChange={(event) => setRange(event.target.value)}>
                    {RANGE_OPTIONS.map((option) => (
                      <MenuItem key={option.value} value={option.value}>{option.label}</MenuItem>
                    ))}
                  </Select>
                </FormControl>
                <FormControl size="small" sx={{ minWidth: 130 }}>
                  <InputLabel>Aggregation</InputLabel>
                  <Select value={interval} label="Aggregation" onChange={(event) => setInterval(event.target.value)}>
                    <MenuItem value="hour">Hourly</MenuItem>
                    <MenuItem value="day">Daily</MenuItem>
                    <MenuItem value="week">Weekly</MenuItem>
                    <MenuItem value="month">Calendar month</MenuItem>
                  </Select>
                </FormControl>
              </Stack>
            </CardContent>
          </Card>

          {selectedId === 'all' && overview && (
            <Stack id="usage-overview" spacing={2.5}>
              <OverviewSummaryCards overview={overview} />
              <EconomicsPanel economics={economics} />
              <Card variant="outlined" className="glass-panel">
                <CardContent>
                  <Typography variant="overline" color="primary.main">Current capacity across providers</Typography>
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>Sorted by normalized quota utilization. Providers without a known quota are excluded rather than treated as 0%.</Typography>
                  <CapacityBars providers={overview.providers} />
                </CardContent>
              </Card>
              <Card variant="outlined" className="glass-panel">
                <CardContent>
                  <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5} sx={{ justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                    <Box>
                      <Typography variant="overline" color="primary.main">Overview by metric</Typography>
                      <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                        {overviewMode === 'capacity'
                          ? 'Historical utilization overlay with a fixed 100% quota reference. Values can extend above 100%; gaps remain missing data, not zero.'
                          : 'Activity consumption across providers with compatible units. Unlike units are never placed on the same scale.'}
                      </Typography>
                    </Box>
                    <FormControl size="small" sx={{ minWidth: 150 }}>
                      <InputLabel>Metric mode</InputLabel>
                      <Select value={overviewMode} label="Metric mode" onChange={(event) => setOverviewMode(event.target.value)}>
                        <MenuItem value="capacity">Capacity %</MenuItem>
                        <MenuItem value="tokens">Tokens</MenuItem>
                        <MenuItem value="requests">Requests</MenuItem>
                        <MenuItem value="cost">Cost</MenuItem>
                        <MenuItem value="credits">Credits</MenuItem>
                      </Select>
                    </FormControl>
                  </Stack>
                  {overviewMode === 'capacity'
                    ? <UtilizationChart comparison={overview.comparison} />
                    : <ActivityChart dimension={selectedDimension} unit={selectedDimension?.unit} />}
                </CardContent>
              </Card>
              {overviewMode !== 'capacity' && selectedDimension && (
                <Card variant="outlined" className="glass-panel">
                  <CardContent>
                    <Typography variant="overline" color="primary.main">Activity share - {selectedDimension.label}</Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>
                      Share of total {selectedDimension.unit} within this dimension. Shares are always calculated within a single compatible dimension.
                    </Typography>
                    <ActivityShare dimension={selectedDimension} />
                  </CardContent>
                </Card>
              )}
              <Card variant="outlined" className="glass-panel">
                <CardContent>
                  <Typography variant="overline" color="primary.main">Attention / Risks</Typography>
                  <Box sx={{ mt: 1 }}><AttentionRisks overview={overview} /></Box>
                </CardContent>
              </Card>
              <Box>
                <Typography variant="overline" color="primary.main">Native totals</Typography>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>Measured usage grouped by compatible unit. Unlike units are never added together.</Typography>
                <OverviewTotalsCards totals={overview.totals} />
              </Box>
              <Card variant="outlined" className="glass-panel">
                <CardContent>
                  <Typography variant="overline" color="primary.main">Provider comparison</Typography>
                  <Box sx={{ mt: 1 }}><ProviderComparisonTable providers={overview.providers} /></Box>
                </CardContent>
              </Card>
              <HermesBreakdownPanel range={range} />
            </Stack>
          )}

          {providerInfo && !providerInfo.supported && (
            <Alert severity="info">This provider exposes generic point history only - advanced analytics (forecasts, pacing) are unavailable.</Alert>
          )}

          {providerInfo?.provider === 'openrouter' && <OpenRouterAnalyticsPanel data={openRouterAnalytics} groupBy={openRouterGroupBy} onGroupBy={setOpenRouterGroupBy} workspaceId={openRouterWorkspaceId} onWorkspaceId={setOpenRouterWorkspaceId} error={openRouterAnalyticsError} loading={openRouterAnalyticsLoading} />}

          {providerInfo && economics && <EconomicsPanel economics={economics} />}

          {providerInfo && capacity && (
            <Box id="usage-provider-capacity">
              <CapacityPanel capacity={capacity} />
            </Box>
          )}

          {providerInfo && (
            <Grid id="usage-provider-trends" container spacing={2.5}>
              <Grid size={{ xs: 12, lg: 8 }}>
                <Card variant="outlined" className="glass-panel">
                  <CardContent>
                    <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
                      <Typography variant="overline" color="primary.main">Historical usage</Typography>
                      {providerInfo.native_history && <Chip size="small" label="native history" color="primary" variant="outlined" />}
                    </Stack>
                    <TimeSeriesChart points={points} metric={metric} metricType={metricType} unit={unit} overlayPoints={overlayPoints} overlayUnit={overlay?.unit} />
                  </CardContent>
                </Card>
              </Grid>
              <Grid size={{ xs: 12, lg: 4 }}>
                <Stack spacing={2.5}>
                  <ForecastPanel forecast={forecast} unit={unit} />
                  <ComparisonPanel comparison={comparison} unit={unit} />
                </Stack>
              </Grid>
            </Grid>
          )}

          {providerInfo && (
            <Grid id="usage-breakdowns" container spacing={2.5}>
              <Grid size={{ xs: 12, md: 6 }}>
                <Card variant="outlined" className="glass-panel">
                  <CardContent>
                    <Typography variant="overline" color="primary.main">Daily breakdown</Typography>
                    <Box sx={{ mt: 1 }}><DailyTable rows={daily} metricType={metricType} unit={unit} /></Box>
                  </CardContent>
                </Card>
              </Grid>
              <Grid size={{ xs: 12, md: 6 }}>
                <Card variant="outlined" className="glass-panel">
                  <CardContent>
                    <Typography variant="overline" color="primary.main">Time-of-day heatmap</Typography>
                    <Box sx={{ mt: 1 }} className="usage-heatmap-wrap"><UsageHeatmap buckets={hourly?.buckets} metric={metric} metricType={metricType} unit={unit} /></Box>
                  </CardContent>
                </Card>
              </Grid>
            </Grid>
          )}

          {providerInfo && (
            <Box id="usage-attribution">
              <AttributionPanel configId={selectedId} />
            </Box>
          )}
        </Stack>
      )}
    </>
  )
}
