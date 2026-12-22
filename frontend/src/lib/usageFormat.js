import { formatPercent, quotaCapacity, quotaCapacityLabel } from './quotaCapacity.js'
import { parseTimestamp } from './quotaPacing.js'
// Pure formatting/metric helpers extracted from DashboardPage so they can be
// unit-tested in isolation without rendering React components.
import { providerNameWithLabel } from './analyticsFormat.js'

export const PREFERRED_METRICS = {
  anthropic: ['input_tokens', 'output_tokens', 'num_requests'],
  claude_code: ['five_hour_remaining_percent', 'weekly_remaining_percent'],
  codex: ['session_remaining_percent', 'weekly_remaining_percent', 'monthly_remaining_percent', 'credit_limit_remaining_percent', 'review_session_remaining_percent', 'review_weekly_remaining_percent', 'reset_credits_available'],
  deepseek: ['total_balance', 'granted_balance', 'topped_up_balance'],
  firecrawl: ['credits_remaining', 'credits_used', 'usage_percent', 'plan_credits'],
  openai: ['cost_30d'],
  openrouter: ['account_credit_balance', 'account_credits_used', 'account_credits_purchased', 'limit_remaining', 'usage_monthly', 'usage_weekly'],
  'opencode-go': ['five_hour_used_percent', 'weekly_used_percent', 'monthly_used_percent', 'exhausted'],
  minimax: ['five_hour_used_percent', 'weekly_used_percent', 'exhausted'],
}

export const MINIMAX_LIMIT_METRIC_LABELS = [
  'five_hour_used_percent',
  'five_hour_remaining_percent',
  'five_hour_reset_at',
  'weekly_used_percent',
  'weekly_remaining_percent',
  'weekly_reset_at',
  'exhausted',
  'resource_groups',
]

// OpenCode Go metric labels consumed by the limit-window sections rather than
// the generic metric list. The 5-hour window is the provider's rolling session limit.
export const OPENCODEGO_LIMIT_METRIC_LABELS = [
  'five_hour_used_percent',
  'five_hour_remaining_percent',
  'five_hour_remaining',
  'five_hour_reset_at',
  'weekly_used_percent',
  'weekly_remaining_percent',
  'weekly_remaining',
  'weekly_reset_at',
  'monthly_used_percent',
  'monthly_remaining_percent',
  'monthly_remaining',
  'monthly_reset_at',
]

// Codex metric labels consumed by the usage-window limit sections rather than
// the generic metric list. The session window is the provider's 5-hour limit.
export const CODEX_LIMIT_METRIC_LABELS = [
  'session_remaining_percent',
  'session_reset_at',
  'weekly_remaining_percent',
  'weekly_reset_at',
  'monthly_remaining_percent',
  'monthly_reset_at',
  'credit_limit_remaining_percent',
  'credit_limit_reset_at',
]

const OPENCODEGO_LIMIT_WINDOWS = [
  { prefix: 'five_hour', title: '5-Hour Usage Limit', includeDate: false },
  { prefix: 'weekly', title: 'Weekly Usage Limit', includeDate: true },
  { prefix: 'monthly', title: 'Monthly Usage Limit', includeDate: true },
]

const CODEX_LIMIT_WINDOWS = [
  { prefix: 'session', title: '5-Hour Usage Limit', includeDate: false },
  { prefix: 'weekly', title: 'Weekly Usage Limit', includeDate: true },
  { prefix: 'monthly', title: 'Monthly Usage Limit', includeDate: true },
  { prefix: 'credit_limit', title: 'Monthly Credit Limit', includeDate: true },
]

export const PROVIDER_USAGE_URLS = {
  anthropic: 'https://console.anthropic.com/settings/usage',
  codex: 'https://chatgpt.com/codex/cloud/settings/analytics',
  deepseek: 'https://platform.deepseek.com/usage',
  firecrawl: 'https://www.firecrawl.dev/app',
  openai: 'https://platform.openai.com/settings/organization/usage',
  openrouter: 'https://openrouter.ai/settings/credits',
  'opencode-go': 'https://opencode.ai/auth',
  minimax: 'https://platform.minimax.io/subscribe/token-plan',
}

export function isCodexPercentMetric(provider, metric) {
  return provider === 'codex' && metric.unit === '%' && typeof metric.value === 'number'
}

export function codexRemainingValue(metric) {
  if (metric.label.includes('used_percent')) return Math.min(100, Math.max(0, 100 - metric.value))
  return Math.min(100, Math.max(0, metric.value))
}

export function metricPercent(metric, provider) {
  if (isCodexPercentMetric(provider, metric)) return codexRemainingValue(metric)
  return typeof metric.maximum === 'number' && metric.maximum > 0 && typeof metric.value === 'number'
    ? Math.min(100, Math.max(0, (metric.value / metric.maximum) * 100))
    : null
}

const USED_LABEL = /(^|_)(used|usage)(_|$)/

// How much of a progress bar to fill for a metric: the share of the allowance
// that is left, so a full bar always means plenty remaining. Text keeps the
// provider's own figure; only the bar is oriented. A ratio whose meaning is not
// known stays as it is.
export function metricBarPercent(metric, provider) {
  if (isCodexPercentMetric(provider, metric)) return codexRemainingValue(metric)
  const share = metricPercent(metric, provider) ??
    (metric.unit === '%' && typeof metric.value === 'number' ? Math.min(100, Math.max(0, metric.value)) : null)
  if (share === null) return null
  return USED_LABEL.test(metric.label) ? 100 - share : share
}

export { formatPercent } from './quotaCapacity.js'

// The metric's own name, for history, whose points are the stored values.
export function formatMetricLabel(label) {
  return label.replaceAll('_', ' ')
}

// The label for a metric shown with its value: a used share is shown as the
// share left (see formatMetricValue), so its label says so too.
export function formatMetricRowLabel(label, provider) {
  return formatMetricLabel(provider === 'custom_http' ? label : label.replace(/used_percent$/, 'remaining_percent'))
}

export function formatMetricValue(metric, provider, percent) {
  if (isPercentBasedMetric(metric) && Number.isFinite(metric.value) && provider !== 'custom_http') {
    const used = USED_LABEL.test(metric.label)
    if (used || isCodexPercentMetric(provider, metric) || metric.label.endsWith('_remaining_percent')) {
      return quotaCapacityLabel(quotaCapacity(used ? metric.value : null, used ? null : metric.value))
    }
  }
  return `${String(metric.value ?? '-')} ${metric.unit || ''}${percent !== null ? ` (${formatPercent(percent)})` : ''}`
}

export function isPercentBasedMetric(metric) {
  return metric?.unit === '%' && typeof metric.value === 'number'
}

// Server times go through parseTimestamp: a time without a zone is UTC, and
// one that cannot be read is no time. Only the display is local.
export function formatResetTime(value, { includeDate = true } = {}) {
  const time = parseTimestamp(value)
  if (time === null) return null
  const options = includeDate
    ? { dateStyle: 'medium', timeStyle: 'short' }
    : { timeStyle: 'short' }
  return new Intl.DateTimeFormat(undefined, options).format(new Date(time))
}

export function formatRelativeReset(value, now = Date.now()) {
  const time = parseTimestamp(value)
  if (time === null || !Number.isFinite(now)) return null
  const diffMs = time - now
  if (diffMs <= 0) return null
  const totalMinutes = Math.round(diffMs / 60000)
  if (totalMinutes < 60) return `in ${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 24) return minutes ? `in ${hours}h ${minutes}m` : `in ${hours}h`
  const days = Math.floor(hours / 24)
  return `in ${days}d ${hours % 24}h`
}

// Build the Codex 5-hour/session and weekly usage-window sections from a
// snapshot metric list. Returns sections only for windows that have a remaining
// percent or a reset timestamp; reset times are never fabricated.
export function codexLimitSections(metrics, rawWindows) {
  const byLabel = new Map((metrics || []).map((metric) => [metric.label, metric]))
  return CODEX_LIMIT_WINDOWS.map(({ prefix, title, includeDate }) => {
    const remaining = byLabel.get(`${prefix}_remaining_percent`)
    const resetAt = byLabel.get(`${prefix}_reset_at`)
    const reportedUsed = rawWindows?.[prefix]?.reported_used_percent
    const capacity = quotaCapacity(reportedUsed > 100 ? reportedUsed : null, remaining?.value)
    const remainingValue = capacity?.bar ?? null
    const resetValue =
      typeof resetAt?.value === 'string' && resetAt.value ? resetAt.value : null
    // A null percentage means "reported without a value", which is not the same
    // as a window the account does not have.
    if (!remaining && resetValue === null) return null
    return {
      key: prefix,
      title,
      remaining: remainingValue,
      usedPercent: capacity?.used ?? null,
      remainingLabel: capacity ? quotaCapacityLabel(capacity) : null,
      resetAt: resetValue,
      resetLabel: resetValue ? formatResetTime(resetValue, { includeDate }) : null,
      relativeLabel: resetValue ? formatRelativeReset(resetValue) : null,
    }
  }).filter(Boolean)
}

// Build the OpenCode Go 5-hour, weekly, and monthly usage-window sections from
// a snapshot metric list. Current snapshots use provider-supplied used
// percentages; older USD remaining/limit snapshots are still tolerated. Reset
// times are never fabricated.
export function opencodeGoLimitSections(metrics) {
  const byLabel = new Map((metrics || []).map((metric) => [metric.label, metric]))
  return OPENCODEGO_LIMIT_WINDOWS.map(({ prefix, title, includeDate }) => {
    const usedPercent = byLabel.get(`${prefix}_used_percent`)
    const remainingPercent = byLabel.get(`${prefix}_remaining_percent`)
    const remainingUsd = byLabel.get(`${prefix}_remaining`)
    const limit = byLabel.get(`${prefix}_limit`)
    const resetAt = byLabel.get(`${prefix}_reset_at`)
    const capacity = quotaCapacity(usedPercent?.value, remainingPercent?.value)
    const usdRemainingValue =
      typeof remainingUsd?.value === 'number'
        ? Math.max(0, remainingUsd.value)
        : null
    const limitValue =
      typeof limit?.value === 'number' && limit.value > 0 ? limit.value : null
    const resetValue =
      typeof resetAt?.value === 'string' && resetAt.value ? resetAt.value : null
    if (!usedPercent && !remainingPercent && usdRemainingValue === null && limitValue === null && resetValue === null) return null
    const fallbackPercent =
      usdRemainingValue !== null && limitValue !== null && limitValue > 0
        ? Math.min(100, Math.max(0, (usdRemainingValue / limitValue) * 100))
        : null
    const usageLabel = capacity ? quotaCapacityLabel(capacity)
      : usdRemainingValue === null ? null : `$${usdRemainingValue.toFixed(2)} remaining`
    return {
      key: prefix,
      title,
      remaining: capacity?.remaining ?? usdRemainingValue,
      limit: limitValue,
      remainingLabel: usageLabel,
      usageLabel,
      percent: capacity?.used ?? fallbackPercent,
      // The used share for pacing; a USD fallback is not a share of a quota.
      usedPercent: capacity?.used ?? null,
      // The bar shows what is left, whichever figure the provider reports.
      remainingPercent: capacity?.bar ?? fallbackPercent,
      resetAt: resetValue,
      resetLabel: resetValue ? formatResetTime(resetValue, { includeDate }) : null,
      relativeLabel: resetValue ? formatRelativeReset(resetValue) : null,
    }
  }).filter(Boolean)
}

export function minimaxLimitSections(metrics) {
  const byLabel = new Map((metrics || []).map((metric) => [metric.label, metric]))
  return [
    { prefix: 'five_hour', title: '5-Hour Usage Limit', includeDate: false },
    { prefix: 'weekly', title: 'Weekly Usage Limit', includeDate: true },
  ].map(({ prefix, title, includeDate }) => {
    const used = byLabel.get(`${prefix}_used_percent`)
    const remaining = byLabel.get(`${prefix}_remaining_percent`)
    const resetAt = byLabel.get(`${prefix}_reset_at`)
    const capacity = quotaCapacity(used?.value, remaining?.value)
    const resetValue = typeof resetAt?.value === 'string' && resetAt.value ? resetAt.value : null
    if (!used && !remaining && resetValue === null) return null
    const usageLabel = capacity ? quotaCapacityLabel(capacity) : null
    return {
      key: prefix,
      title,
      remaining: capacity?.remaining ?? null,
      remainingLabel: usageLabel,
      usageLabel,
      percent: capacity?.used ?? null,
      usedPercent: capacity?.used ?? null,
      remainingPercent: capacity?.bar ?? null,
      resetAt: resetValue,
      resetLabel: resetValue ? formatResetTime(resetValue, { includeDate }) : null,
      relativeLabel: resetValue ? formatRelativeReset(resetValue) : null,
    }
  }).filter(Boolean)
}


const BILLING_PERIOD_END = 'billing_period_end'
export const isWindowEnd = (label) => Boolean(label?.endsWith('_reset_at')) || label === BILLING_PERIOD_END

// Quota windows (by metric prefix) that reset after the reading was taken. Such
// a reading says nothing about the window that followed. A reset time already
// past when it was reported proves nothing, so it is ignored.
export function resetWindowPrefixes(metrics, observedAt, now = Date.now()) {
  const observed = parseTimestamp(observedAt)
  return (metrics || []).filter(({ label, value }) => {
    if (!isWindowEnd(label) || typeof value !== 'string') return false
    // An unreadable reset time says nothing, so the window is not taken as reset.
    const resetAt = parseTimestamp(value)
    return resetAt !== null && resetAt <= now && !(observed !== null && observed >= resetAt)
  }).map(({ label }) => (label === BILLING_PERIOD_END ? 'billing_period_' : label.slice(0, -'reset_at'.length)))
}

// The same labels as ``reset_window_metrics`` in the backend, which decides
// whether their alerts are current. A fixed limit outlives its window.
const WINDOW_VALUE_SUFFIXES = ['remaining_percent', 'used_percent', 'remaining', 'usage']
const BILLING_PERIOD_METRICS = ['usage_percent', 'credits_used', 'credits_remaining']
export const inResetWindow = (label, prefixes) => prefixes.some((prefix) => {
  if (WINDOW_VALUE_SUFFIXES.some((suffix) => label === prefix + suffix)) return true
  if (prefix === 'billing_period_') return BILLING_PERIOD_METRICS.includes(label)
  // Flags that summarize several windows are unknown once one of them reset.
  return prefix.startsWith('review_') ? label === 'review_limit_reached' : ['exhausted', 'limit_reached'].includes(label)
})

// A T3 Code window can reset or grow old while the page stays open.
// A reset or deadline that cannot be read is no reset and no deadline; the
// server's own status stands for it.
export function t3WindowStatus(window, now = Date.now()) {
  const resetsAt = parseTimestamp(window?.resets_at)
  const freshUntil = parseTimestamp(window?.fresh_until)
  if (window?.status === 'expired' || (resetsAt !== null && resetsAt <= now)) return 'expired'
  if (window?.status === 'current' && freshUntil !== null && freshUntil <= now) return 'stale'
  return window?.status
}

// The one label of a window shown with its value from before a reset.
export const LAST_KNOWN_NOTE = 'Last known · Awaiting refresh'

// What a reset window may still show: its last known capacity as `{ bar, label }`,
// from a used and/or remaining share. 0% and 100% are values; only no share is none.
export function lastKnownCapacity(used, remaining) {
  const capacity = quotaCapacity(used, remaining)
  return capacity ? { bar: capacity.bar, label: quotaCapacityLabel(capacity) } : null
}

// A window that reset before a newer reading arrived. Its last known value, when
// there is one, stays on the card for display only: the section keeps no used or
// remaining share, reset time or conflict, so alerts, pacing, live summaries and
// health treat it exactly as a reset window. The old reset time is not the next.
export function expiredWindow(section, lastKnown, note) {
  return {
    ...section,
    status: 'expired',
    retained: Boolean(lastKnown),
    remaining: null,
    remainingPercent: null,
    percent: null,
    usedPercent: null,
    bar: lastKnown ? lastKnown.bar : null,
    remainingLabel: lastKnown ? lastKnown.label : 'Unavailable',
    resetAt: null,
    resetLabel: null,
    relativeLabel: null,
    conflict: null,
    note: lastKnown ? LAST_KNOWN_NOTE : note,
  }
}

// Whether a plain metric of a reset window still has a last known value to show.
// Flags that summarize several windows (``exhausted``) are not values.
export const isLastKnownMetric = (metric, prefixes) => typeof metric?.value === 'number'
  && Number.isFinite(metric.value) && inResetWindow(metric.label, prefixes)

// The health contract carries an explicit zone; SQLite snapshot times do not.
export function readingTime(item) {
  return item?.health?.last_success_at || displaySnapshot(item)?.checked_at || null
}

export function displaySnapshot(item) {
  return item?.last_good || item?.latest || null
}

function displayProviderLabel(item, providerCounts = {}) {
  const provider = item?.config?.provider
  return providerNameWithLabel(provider, item?.config?.label, { disambiguate: (providerCounts[provider] || 0) > 1 })
}

function metricTooltip({ providerLabel, metricLabel, value }) {
  return `${providerLabel} · ${metricLabel}: ${value}`
}

export function overallUsageGroups(items, now = Date.now()) {
  const percentMetrics = []
  const unitMetrics = []

  const visibleItems = items.filter((item) => item?.config?.is_visible)
  const providerCounts = visibleItems.reduce((counts, item) => {
    const provider = item.config.provider
    counts[provider] = (counts[provider] || 0) + 1
    return counts
  }, {})

  visibleItems
    .forEach((item) => {
      const snapshot = displaySnapshot(item)
      const provider = item.config.provider
      const providerLabel = displayProviderLabel(item, providerCounts)
      const resetPrefixes = resetWindowPrefixes(snapshot?.metrics, readingTime(item), now)

      const metrics = snapshot?.metrics || []
      const percentages = new Map(metrics.filter((metric) => metric.unit === '%' && Number.isFinite(metric.value))
        .map(({ label, value }) => [label, value]))
      metrics.forEach((metric) => {
        if (typeof metric.value !== 'number' || inResetWindow(metric.label, resetPrefixes)) return

        const windowName = metric.label.replace(/_(remaining|used)_percent$/, '')
        const t3 = item.config.source === 't3_code' ? snapshot.raw?.t3_code : null
        // Imported reset credits age like a window that has no reset; a passed grant expiry is last known.
        const credits = metric.label === 'reset_credits_available' && t3 ? t3.reset_credits : undefined
        const expiresAt = parseTimestamp(credits?.expires_at)
        const window = credits !== undefined
          ? credits && { status: expiresAt !== null && expiresAt <= now ? 'stale' : credits.status, fresh_until: credits.fresh_until }
          : t3?.windows?.[windowName]
        if (metric.label === 'reset_credits_available' && t3 && !window) return
        const windowStatus = window ? t3WindowStatus(window, now) : null
        if (windowStatus === 'expired') return
        const quotaPair = provider !== 'custom_http' && percentages.has(`${windowName}_used_percent`)
          && percentages.has(`${windowName}_remaining_percent`)
        if (quotaPair && metric.label === `${windowName}_used_percent`) return
        const capacity = quotaPair && metric.label === `${windowName}_remaining_percent`
          ? quotaCapacity(percentages.get(`${windowName}_used_percent`), metric.value)
          : null
        const metricLabel = formatMetricRowLabel(metric.label, provider)
        const label = windowStatus === 'stale' ? `${metricLabel} (last known)` : metricLabel
        const percent = metricPercent(metric, provider)
        const value = capacity ? quotaCapacityLabel(capacity) : formatMetricValue(metric, provider, percent)
        const bar = capacity?.bar ?? metricBarPercent(metric, provider)
        const entry = {
          id: `${item.config.id}:${metric.label}`,
          provider,
          providerLabel,
          label,
          value,
          numericValue: metric.value,
          unit: metric.unit || 'units',
          percent: bar,
          tooltip: metricTooltip({ providerLabel, metricLabel: label, value }),
        }

        if (isPercentBasedMetric(metric)) {
          percentMetrics.push({ ...entry, percent: bar ?? Math.min(100, Math.max(0, metric.value)) })
        } else {
          unitMetrics.push(entry)
        }
      })
    })

  const byProviderThenLabel = (a, b) => a.providerLabel.localeCompare(b.providerLabel) || a.label.localeCompare(b.label)
  const byUnitThenLabel = (a, b) => a.unit.localeCompare(b.unit) || a.providerLabel.localeCompare(b.providerLabel) || a.label.localeCompare(b.label)

  return {
    percent: {
      label: 'Percentage metrics',
      metrics: percentMetrics.sort(byProviderThenLabel),
    },
    units: {
      label: 'Unit metrics',
      metrics: unitMetrics.sort(byUnitThenLabel),
    },
  }
}

export function formatDateTime(value) {
  if (!value) return 'Not scheduled'
  const time = parseTimestamp(value)
  if (time === null) return typeof value === 'string' ? value : 'Unknown time'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(time))
}

export function numericMetric(metrics, label) {
  const metric = metrics.find((item) => item.label === label)
  return typeof metric?.value === 'number' ? metric : null
}

export function selectHistoryMetric(provider, snapshots) {
  const preferred = PREFERRED_METRICS[provider] || []
  const labels = [...preferred, ...new Set(snapshots.flatMap((snapshot) => (snapshot.metrics || []).map((metric) => metric.label)))]
  return labels
    .map((label) => ({ label, values: snapshots.map((snapshot) => numericMetric(snapshot.metrics || [], label)?.value).filter((value) => typeof value === 'number') }))
    .find((candidate) => candidate.values.length > 1) || null
}

export function firecrawlSummary(metrics) {
  const usagePercent = metrics.find((metric) => metric.label === 'usage_percent' && typeof metric.value === 'number')
  const creditsRemaining = metrics.find((metric) => metric.label === 'credits_remaining' && metric.value !== null && metric.value !== undefined)
  if (!Number.isFinite(usagePercent?.value) || !creditsRemaining) return null

  const capacity = quotaCapacity(usagePercent.value, null)
  return {
    label: 'Firecrawl credits',
    value: `${quotaCapacityLabel(capacity)} • ${creditsRemaining.value} credits left`,
    // The bar shows the share of credits left.
    percent: capacity.bar,
  }
}

export const ALERT_SEVERITY = {
  warning: 'warning',
  critical: 'error',
  exhausted: 'error',
}

const ALERT_ORDER = ['normal', 'warning', 'critical', 'exhausted']

export function mostSevereAlert(alerts) {
  return (alerts || []).reduce((worst, { alert_state: state }) => (
    ALERT_ORDER.indexOf(state) > ALERT_ORDER.indexOf(worst) ? state : worst), 'normal')
}

export function alertSeverity(alertState) {
  return ALERT_SEVERITY[alertState] || null
}

export function alertMessage(alerts, alertState) {
  if (!alerts || alerts.length === 0 || alertState === 'normal') return null
  const verb = alertState === 'exhausted' ? 'exhausted' : alertState
  const detail = alerts
    .filter((alert) => alert.alert_state !== 'normal')
    .map((alert) => {
      const value = alert.value ?? '-'
      const unit = alert.unit ? ` ${alert.unit}` : ''
      return `${alert.metric.replaceAll('_', ' ')} at ${value}${unit}`
    })
    .join(', ')
  return `Threshold ${verb}: ${detail}`
}

export function formatThresholdRule(rule) {
  if (!rule) return ''
  const levels = [rule.warning, rule.critical, rule.exhausted].filter((value) => value !== null && value !== undefined)
  const operator = rule.direction === 'decreasing' ? '≤' : '≥'
  return `${rule.metric.replaceAll('_', ' ')} ${operator} ${levels.join(' / ')}`
}

export const HEALTH_STATES = {
  healthy: { severity: 'success', label: 'Healthy' },
  stale: { severity: 'warning', label: 'Stale' },
  error: { severity: 'error', label: 'Unavailable' },
  never_connected: { severity: 'default', label: 'Not connected' },
}

export function healthMeta(health) {
  const raw = health?.status
  const status = HEALTH_STATES[raw] ? raw : 'never_connected'
  const meta = HEALTH_STATES[status]
  return { status, severity: meta.severity, label: meta.label }
}

export function providerNeedsAttention(health) {
  return healthMeta(health).status !== 'healthy'
}

export function visibleProviderAttentionCount(items) {
  return (items || [])
    .filter((item) => item?.config?.is_visible)
    .filter((item) => providerNeedsAttention(item?.health))
    .length
}

export function formatAge(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(Number(seconds))) return null
  const total = Math.max(0, Math.floor(Number(seconds)))
  if (total < 60) return 'just now'
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    const remainder = minutes % 60
    return remainder ? `${hours}h ${remainder}m ago` : `${hours}h ago`
  }
  const days = Math.floor(hours / 24)
  return days === 1 ? '1 day ago' : `${days} days ago`
}

export function healthText(health) {
  const { status } = healthMeta(health)
  const age = formatAge(health?.age_seconds)
  if (status === 'healthy') return age ? `Updated ${age}` : 'Healthy'
  if (status === 'stale') return `Last successful update ${age || 'unknown'} · using last-known data`
  if (status === 'error') return health?.last_success_at ? `Unavailable · last successful update ${age || 'unknown'}` : 'Provider unavailable'
  return 'No successful connection yet'
}

export function stageLabel(stage) {
  if (!stage) return null
  return {
    fetch_usage: 'Fetch usage',
    oauth_refresh: 'OAuth refresh',
    config_test: 'Test connection',
    parse_response: 'Parse response',
  }[stage] || String(stage).replaceAll('_', ' ')
}

export function providerErrorSummary(health) {
  // Normalized, sanitized error info from the /usage health payload. Returns
  // null for healthy/unknown providers so callers never render stale errors.
  const details = health?.latest_error_details
  if (!details) return null
  return {
    category: details.category ?? null,
    message: details.message || health?.latest_error || null,
    httpStatus: details.http_status ?? null,
    stage: details.stage ?? null,
    retryable: details.retryable ?? null,
    occurredAt: details.occurred_at ?? null,
  }
}

export function isAuthenticationError(errorSummary) {
  return errorSummary?.category === 'authentication'
}

export function providerErrorActionLabel(errorSummary) {
  // Actionable wording for authentication failures (reconnect) vs schema/upstream.
  if (isAuthenticationError(errorSummary)) return 'Authentication rejected - reconnect provider.'
  if (errorSummary?.category === 'schema_changed' || errorSummary?.category === 'parse_error') {
    return 'Provider returned an unsupported response. Check server logs for diagnostic details.'
  }
  return errorSummary?.message || 'Provider request failed'
}
