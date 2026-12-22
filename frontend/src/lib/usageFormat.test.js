import { describe, it, expect } from 'vitest'
import {
  alertMessage,
  alertSeverity,
  codexLimitSections,
  codexRemainingValue,
  firecrawlSummary,
  formatAge,
  formatDateTime,
  formatMetricLabel,
  formatMetricRowLabel,
  formatMetricValue,
  formatRelativeReset,
  formatResetTime,
  formatThresholdRule,
  healthMeta,
  healthText,
  metricPercent,
  numericMetric,
  MINIMAX_LIMIT_METRIC_LABELS,
  metricBarPercent,
  minimaxLimitSections,
  OPENCODEGO_LIMIT_METRIC_LABELS,
  opencodeGoLimitSections,
  overallUsageGroups,
  PREFERRED_METRICS,
  providerErrorActionLabel,
  providerErrorSummary,
  providerNeedsAttention,
  selectHistoryMetric,
  stageLabel,
  visibleProviderAttentionCount,
} from './usageFormat.js'

describe('codexRemainingValue', () => {
  it('inverts a used_percent metric into remaining percent', () => {
    expect(codexRemainingValue({ label: 'session_used_percent', value: 21, unit: '%' })).toBe(79)
  })

  it('clamps the inverted value to [0, 100]', () => {
    expect(codexRemainingValue({ label: 'used_percent', value: 150, unit: '%' })).toBe(0)
    expect(codexRemainingValue({ label: 'used_percent', value: -5, unit: '%' })).toBe(100)
  })

  it('passes through non-used_percent values clamped to [0, 100]', () => {
    expect(codexRemainingValue({ label: 'session_remaining_percent', value: 54, unit: '%' })).toBe(54)
    expect(codexRemainingValue({ label: 'session_remaining_percent', value: 130, unit: '%' })).toBe(100)
  })
})

describe('metricPercent', () => {
  it('returns remaining percent for codex percent metrics', () => {
    expect(metricPercent({ label: 'used_percent', value: 21, unit: '%' }, 'codex')).toBe(79)
  })

  it('returns value/maximum for ordinary metrics', () => {
    expect(metricPercent({ label: 'remaining', value: 42, unit: 'credits', maximum: 100 }, 'fake')).toBe(42)
  })

  it('clamps to [0, 100]', () => {
    expect(metricPercent({ label: 'remaining', value: 150, maximum: 100 }, 'fake')).toBe(100)
    expect(metricPercent({ label: 'remaining', value: -5, maximum: 100 }, 'fake')).toBe(0)
  })

  it('returns null when maximum is missing or zero', () => {
    expect(metricPercent({ label: 'remaining', value: 42 }, 'fake')).toBeNull()
    expect(metricPercent({ label: 'remaining', value: 42, maximum: 0 }, 'fake')).toBeNull()
  })
})

describe('formatMetricLabel', () => {
  it('labels a used share shown as the share left as remaining', () => {
    expect(formatMetricRowLabel('five_hour_used_percent', 'minimax')).toBe('five hour remaining percent')
    expect(formatMetricLabel('five_hour_used_percent', 'minimax')).toBe('five hour used percent')
    expect(formatMetricRowLabel('used_percent', 'custom_http')).toBe('used percent')
  })

  it('replaces underscores with spaces', () => {
    expect(formatMetricLabel('credits_remaining', 'firecrawl')).toBe('credits remaining')
  })

  it('rewrites codex used_percent labels to remaining_percent', () => {
    expect(formatMetricRowLabel('session_used_percent', 'codex')).toBe('session remaining percent')
    // History plots the stored used share, so its label keeps the stored name.
    expect(formatMetricLabel('session_used_percent', 'codex')).toBe('session used percent')
  })
})

describe('formatMetricValue', () => {
  it('shows "X% left" for codex percent metrics', () => {
    expect(formatMetricValue({ label: 'used_percent', value: 21, unit: '%' }, 'codex', 79)).toBe('79% left')
  })

  it('shows value, unit, and percent for ordinary metrics', () => {
    expect(formatMetricValue({ label: 'remaining', value: 42, unit: 'credits', maximum: 100 }, 'fake', 42)).toBe('42 credits (42%)')
  })

  it('omits the percent suffix when percent is null', () => {
    expect(formatMetricValue({ label: 'remaining', value: 7, unit: 'requests' }, 'fake', null)).toBe('7 requests')
  })
})

describe('metricBarPercent', () => {
  it('fills bars by the remaining share', () => {
    expect(metricBarPercent({ label: 'five_hour_used_percent', value: 22, unit: '%', maximum: 100 }, 'claude_code')).toBe(78)
    expect(metricBarPercent({ label: 'weekly_used_percent', value: 53, unit: '%' }, 'minimax')).toBe(47)
    expect(metricBarPercent({ label: 'usage_percent', value: 104, unit: '%' }, 'firecrawl')).toBe(0)
    expect(metricBarPercent({ label: 'tokens_used', value: 30, unit: 'tokens', maximum: 120 }, 'custom')).toBe(75)
  })

  it('keeps remaining values and Codex percentages as they are', () => {
    expect(metricBarPercent({ label: 'session_remaining_percent', value: 2, unit: '%' }, 'codex')).toBe(2)
    expect(metricBarPercent({ label: 'weekly_remaining_percent', value: 53, unit: '%' }, 'codex')).toBe(53)
    expect(metricBarPercent({ label: 'limit_remaining', value: 25, unit: 'credits', maximum: 100 }, 'openrouter')).toBe(25)
  })

  it('has no bar for values without a share', () => {
    expect(metricBarPercent({ label: 'total_balance', value: 12, unit: 'USD' }, 'deepseek')).toBeNull()
  })
})

describe('firecrawlSummary', () => {
  it('composes usage percent and remaining credits', () => {
    expect(
      firecrawlSummary([
        { label: 'usage_percent', value: 82, unit: '%' },
        { label: 'credits_remaining', value: 1200, unit: 'credits' },
      ]),
    ).toEqual({ label: 'Firecrawl credits', value: '18% left • 1200 credits left', percent: 18 })
  })

  it('fills the bar by the credits left, clamped to [0, 100]', () => {
    const percent = (value) => firecrawlSummary([
      { label: 'usage_percent', value, unit: '%' },
      { label: 'credits_remaining', value: 10 },
    ]).percent
    expect(percent(150)).toBe(0)
    expect(percent(0)).toBe(100)
    expect(percent(-5)).toBe(100)
  })

  it('returns null when required metrics are missing', () => {
    expect(firecrawlSummary([{ label: 'usage_percent', value: 82, unit: '%' }])).toBeNull()
    expect(firecrawlSummary([{ label: 'credits_remaining', value: 10 }])).toBeNull()
    expect(firecrawlSummary([])).toBeNull()
  })
})


describe('overallUsageGroups', () => {
  it('labels retained T3 quota separately from current windows', () => {
    const groups = overallUsageGroups([{
      config: { id: 1, provider: 'codex', source: 't3_code', is_visible: true },
      latest: {
        raw: { t3_code: { windows: { session: { status: 'stale' }, weekly: { status: 'current' } } } },
        metrics: [
          { label: 'session_remaining_percent', value: 60, unit: '%', maximum: 100 },
          { label: 'weekly_remaining_percent', value: 80, unit: '%', maximum: 100 },
        ],
      },
    }])
    expect(groups.percent.metrics.find((metric) => metric.numericValue === 60).label).toContain('(last known)')
    expect(groups.percent.metrics.find((metric) => metric.numericValue === 80).label).not.toContain('(last known)')
  })

  it('ages and drops windows by the clock, for every source', () => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    const at = (minutes) => new Date(now + minutes * 60_000).toISOString()
    const metrics = [
      { label: 'five_hour_used_percent', value: 60, unit: '%' },
      { label: 'five_hour_limit', value: 12, unit: 'USD' },
      { label: 'five_hour_reset_at', value: at(30) },
    ]
    const labels = (config, raw, time) => {
      const groups = overallUsageGroups([{ config: { id: 1, provider: 'opencode-go', is_visible: true, ...config }, health: { last_success_at: at(-5) }, latest: { metrics, raw } }], time)
      return [...groups.percent.metrics, ...groups.units.metrics].map((entry) => entry.label)
    }
    const raw = { t3_code: { windows: { five_hour: { status: 'current', resets_at: at(30), fresh_until: at(10) } } } }
    expect(labels({ source: 't3_code' }, raw, now + 11 * 60_000)[0]).toContain('(last known)')
    expect(labels({ source: 'direct' }, {}, now)).toEqual(['five hour remaining percent', 'five hour limit'])
    expect(labels({ source: 'direct' }, {}, now + 31 * 60_000)).toEqual(['five hour limit'])
  })

  const items = [
    {
      config: { id: 1, provider: 'codex', label: 'main', is_visible: true },
      latest: {
        metrics: [
          { label: 'session_used_percent', value: 25, unit: '%' },
          { label: 'reset_credits_available', value: 10, unit: 'credits', maximum: 20 },
        ],
      },
    },
    {
      config: { id: 2, provider: 'firecrawl', label: 'Firecrawl Prod', is_visible: true },
      latest: {
        metrics: [
          { label: 'usage_percent', value: 80, unit: '%' },
          { label: 'credits_remaining', value: 50, unit: 'credits', maximum: 100 },
          { label: 'pages', value: 4 },
        ],
      },
    },
    {
      config: { id: 3, provider: 'hidden', label: 'Hidden', is_visible: false },
      latest: { metrics: [{ label: 'usage_percent', value: 100, unit: '%' }] },
    },
  ]

  it('shows two shares of the same window once and retains a discrepancy', () => {
    const groups = overallUsageGroups([{
      config: { id: 1, provider: 'opencode-go', is_visible: true },
      latest: { metrics: [
        { label: 'weekly_used_percent', value: 28, unit: '%' },
        { label: 'weekly_remaining_percent', value: 64.5, unit: '%' },
      ] },
    }])
    expect(groups.percent.metrics).toMatchObject([{
      value: '65% left · Conflicting reading: reported 28% used and 65% left',
      percent: 64.5,
    }])
  })

  it('separates percentage metrics from unit metrics', () => {
    const groups = overallUsageGroups(items)
    expect(groups.percent.metrics.map((metric) => metric.label)).toEqual(['usage percent', 'session remaining percent'])
    expect(groups.units.metrics.map((metric) => metric.label)).toEqual(['credits remaining', 'reset credits available', 'pages'])
  })

  it('uses canonical provider display names and drops generic row labels', () => {
    const groups = overallUsageGroups(items)
    expect(groups.percent.metrics.find((metric) => metric.label === 'session remaining percent').providerLabel).toBe('OpenAI Codex')
    expect(groups.percent.metrics.find((metric) => metric.label === 'usage percent').providerLabel).toBe('Firecrawl')
  })

  it('adds labels only when multiple visible configs share a provider', () => {
    const groups = overallUsageGroups([
      ...items,
      {
        config: { id: 4, provider: 'codex', label: 'Work', is_visible: true },
        latest: { metrics: [{ label: 'session_used_percent', value: 40, unit: '%' }] },
      },
    ])
    expect(groups.percent.metrics.map((metric) => metric.providerLabel).filter((label) => label.startsWith('OpenAI Codex'))).toEqual([
      'OpenAI Codex - main',
      'OpenAI Codex - Work',
    ])
  })

  it('does not aggregate unit metrics across providers', () => {
    const groups = overallUsageGroups(items)
    const credits = groups.units.metrics.filter((metric) => metric.unit === 'credits')
    expect(credits).toHaveLength(2)
    expect(credits.map((metric) => metric.numericValue)).toEqual([50, 10])
    expect(credits.every((metric) => metric.percent !== null)).toBe(true)
  })
})

describe('formatDateTime', () => {
  it('returns "Not scheduled" for empty values', () => {
    expect(formatDateTime(null)).toBe('Not scheduled')
    expect(formatDateTime('')).toBe('Not scheduled')
    expect(formatDateTime(undefined)).toBe('Not scheduled')
  })

  it('returns the original value for invalid dates', () => {
    expect(formatDateTime('not-a-date')).toBe('not-a-date')
  })

  it('formats a valid date without throwing', () => {
    const result = formatDateTime('2026-08-14T12:00:00Z')
    expect(typeof result).toBe('string')
    expect(result).not.toBe('Not scheduled')
    expect(result.length).toBeGreaterThan(0)
  })
})

describe('numericMetric', () => {
  const metrics = [{ label: 'remaining', value: 42 }, { label: 'status', value: 'healthy' }]

  it('returns the metric with a numeric value', () => {
    expect(numericMetric(metrics, 'remaining')).toEqual({ label: 'remaining', value: 42 })
  })

  it('returns null for non-numeric or missing metrics', () => {
    expect(numericMetric(metrics, 'status')).toBeNull()
    expect(numericMetric(metrics, 'missing')).toBeNull()
  })
})

describe('selectHistoryMetric', () => {
  const snapshots = [
    { metrics: [{ label: 'total_balance', value: 100 }, { label: 'one_off', value: 5 }] },
    { metrics: [{ label: 'total_balance', value: 90 }] },
    { metrics: [{ label: 'total_balance', value: 80 }] },
  ]

  it('picks a preferred metric with more than one numeric value', () => {
    const selected = selectHistoryMetric('deepseek', snapshots)
    expect(selected.label).toBe('total_balance')
    expect(selected.values).toEqual([100, 90, 80])
  })

  it('returns null when no metric has more than one value', () => {
    expect(selectHistoryMetric('deepseek', [{ metrics: [{ label: 'total_balance', value: 100 }] }])).toBeNull()
  })

  it('prefers OpenCode Go used-percent metrics for history', () => {
    const snapshots = [
      { metrics: [{ label: 'five_hour_used_percent', value: 33 }, { label: 'weekly_remaining', value: 20 }] },
      { metrics: [{ label: 'five_hour_used_percent', value: 44 }, { label: 'weekly_remaining', value: 19 }] },
    ]

    expect(PREFERRED_METRICS['opencode-go'].slice(0, 3)).toEqual([
      'five_hour_used_percent',
      'weekly_used_percent',
      'monthly_used_percent',
    ])
    expect(selectHistoryMetric('opencode-go', snapshots).label).toBe('five_hour_used_percent')
  })
})

describe('alertSeverity', () => {
  it('maps alert states to MUI severities', () => {
    expect(alertSeverity('normal')).toBeNull()
    expect(alertSeverity('warning')).toBe('warning')
    expect(alertSeverity('critical')).toBe('error')
    expect(alertSeverity('exhausted')).toBe('error')
    expect(alertSeverity(undefined)).toBeNull()
  })
})

describe('alertMessage', () => {
  it('summarizes crossed thresholds', () => {
    const alerts = [
      { metric: 'usage_percent', value: 92, unit: '%', alert_state: 'critical' },
    ]
    expect(alertMessage(alerts, 'critical')).toContain('usage percent at 92 %')
  })

  it('uses "exhausted" wording for the exhausted state', () => {
    const alerts = [{ metric: 'credits_remaining', value: 0, unit: 'USD', alert_state: 'exhausted' }]
    expect(alertMessage(alerts, 'exhausted')).toContain('Threshold exhausted')
  })

  it('returns null when nothing crossed', () => {
    expect(alertMessage([], 'normal')).toBeNull()
    expect(alertMessage([{ metric: 'x', alert_state: 'normal' }], 'normal')).toBeNull()
    expect(alertMessage(null, 'critical')).toBeNull()
  })
})

describe('formatThresholdRule', () => {
  it('formats an increasing threshold with all levels', () => {
    expect(formatThresholdRule({ metric: 'usage_percent', direction: 'increasing', warning: 80, critical: 90, exhausted: 100 })).toBe('usage percent ≥ 80 / 90 / 100')
  })

  it('uses ≤ for decreasing thresholds', () => {
    expect(formatThresholdRule({ metric: 'credits_remaining', direction: 'decreasing', warning: 500, critical: 100 })).toBe('credits remaining ≤ 500 / 100')
  })

  it('omits unset levels and returns empty for missing rules', () => {
    expect(formatThresholdRule({ metric: 'cost_30d', direction: 'increasing', warning: 10 })).toBe('cost 30d ≥ 10')
    expect(formatThresholdRule(null)).toBe('')
    expect(formatThresholdRule(undefined)).toBe('')
  })
})

describe('healthMeta', () => {
  it('maps each health status to a severity and label', () => {
    expect(healthMeta({ status: 'healthy' })).toEqual({ status: 'healthy', severity: 'success', label: 'Healthy' })
    expect(healthMeta({ status: 'stale' })).toEqual({ status: 'stale', severity: 'warning', label: 'Stale' })
    expect(healthMeta({ status: 'error' })).toEqual({ status: 'error', severity: 'error', label: 'Unavailable' })
    expect(healthMeta({ status: 'never_connected' })).toEqual({ status: 'never_connected', severity: 'default', label: 'Not connected' })
  })

  it('defaults to never_connected for missing/unknown status', () => {
    expect(healthMeta(null).status).toBe('never_connected')
    expect(healthMeta({}).status).toBe('never_connected')
    expect(healthMeta({ status: 'bogus' }).status).toBe('never_connected')
  })
})

describe('provider attention helpers', () => {
  const visibleProvider = (health, overrides = {}) => ({
    config: { id: Math.random().toString(36), is_visible: true, provider: 'openrouter', ...overrides.config },
    latest: overrides.latest,
    last_good: overrides.last_good,
    health,
  })

  it('does not count five visible providers that render Healthy', () => {
    const providers = Array.from({ length: 5 }, (_, index) => visibleProvider(
      { status: 'healthy', age_seconds: index * 60 },
      { latest: index === 0 ? null : { status: 'unknown' } },
    ))

    expect(providers.map((provider) => healthMeta(provider.health).label)).toEqual([
      'Healthy',
      'Healthy',
      'Healthy',
      'Healthy',
      'Healthy',
    ])
    expect(visibleProviderAttentionCount(providers)).toBe(0)
  })

  it('counts one genuinely unavailable visible provider among five', () => {
    const providers = [
      visibleProvider({ status: 'healthy' }),
      visibleProvider({ status: 'healthy' }),
      visibleProvider({ status: 'error', latest_error: 'upstream exploded' }),
      visibleProvider({ status: 'healthy' }),
      visibleProvider({ status: 'healthy' }),
    ]

    expect(healthMeta(providers[2].health)).toEqual({ status: 'error', severity: 'error', label: 'Unavailable' })
    expect(providerNeedsAttention(providers[2].health)).toBe(true)
    expect(visibleProviderAttentionCount(providers)).toBe(1)
  })

  it('ignores hidden degraded providers', () => {
    const providers = [
      visibleProvider({ status: 'healthy' }),
      visibleProvider({ status: 'error' }, { config: { is_visible: false } }),
      visibleProvider({ status: 'healthy' }),
    ]

    expect(visibleProviderAttentionCount(providers)).toBe(0)
  })

  it('matches card health for missing/no-snapshot providers', () => {
    const missingSnapshot = visibleProvider(null, { latest: null, last_good: null })

    expect(healthMeta(missingSnapshot.health)).toEqual({
      status: 'never_connected',
      severity: 'default',
      label: 'Not connected',
    })
    expect(providerNeedsAttention(missingSnapshot.health)).toBe(true)
    expect(visibleProviderAttentionCount([missingSnapshot])).toBe(1)
  })

  it('matches card health for stale last-known-good providers after a failed refresh', () => {
    const staleProvider = visibleProvider(
      { status: 'stale', is_stale: true, age_seconds: 8040, latest_error: 'refresh failed' },
      {
        latest: { status: 'error', summary: 'Refresh failed' },
        last_good: { status: 'healthy', summary: 'Previous balance' },
      },
    )

    expect(healthMeta(staleProvider.health)).toEqual({ status: 'stale', severity: 'warning', label: 'Stale' })
    expect(healthText(staleProvider.health)).toBe('Last successful update 2h 14m ago · using last-known data')
    expect(providerNeedsAttention(staleProvider.health)).toBe(true)
    expect(visibleProviderAttentionCount([staleProvider])).toBe(1)
  })
})

describe('formatAge', () => {
  it('formats sub-minute and minute durations', () => {
    expect(formatAge(30)).toBe('just now')
    expect(formatAge(60)).toBe('1 minute ago')
    expect(formatAge(90)).toBe('1 minute ago')
    expect(formatAge(5 * 60)).toBe('5 minutes ago')
  })

  it('formats hours and days', () => {
    expect(formatAge(3600)).toBe('1h ago')
    expect(formatAge(2 * 3600 + 14 * 60)).toBe('2h 14m ago')
    expect(formatAge(3 * 86400)).toBe('3 days ago')
  })

  it('handles null/undefined/NaN', () => {
    expect(formatAge(null)).toBe(null)
    expect(formatAge(undefined)).toBe(null)
    expect(formatAge(Number.NaN)).toBe(null)
  })
})

describe('healthText', () => {
  it('describes healthy with age', () => {
    expect(healthText({ status: 'healthy', age_seconds: 120 })).toBe('Updated 2 minutes ago')
  })

  it('describes stale with last-known-good age', () => {
    expect(healthText({ status: 'stale', age_seconds: 8040 })).toBe('Last successful update 2h 14m ago · using last-known data')
  })

  it('describes error with and without a last success', () => {
    expect(healthText({ status: 'error', age_seconds: null })).toBe('Provider unavailable')
    expect(healthText({ status: 'error', last_success_at: 'x', age_seconds: 172800 })).toBe('Unavailable · last successful update 2 days ago')
  })

  it('describes never_connected', () => {
    expect(healthText({ status: 'never_connected' })).toBe('No successful connection yet')
  })
})

describe('formatResetTime', () => {
  it('returns null for empty or invalid values', () => {
    expect(formatResetTime(null)).toBeNull()
    expect(formatResetTime('')).toBeNull()
    expect(formatResetTime('not-a-date')).toBeNull()
  })

  it('includes the date for weekly windows', () => {
    expect(formatResetTime('2026-08-20T00:00:00Z', { includeDate: true })).toContain('2026')
  })

  it('omits the date for same-day session windows', () => {
    expect(formatResetTime('2026-08-14T12:30:00Z', { includeDate: false })).not.toContain('2026')
  })
})

describe('formatRelativeReset', () => {
  const NOW = Date.parse('2026-08-14T09:46:00Z')

  it('returns null for empty, invalid, or past values', () => {
    expect(formatRelativeReset(null, NOW)).toBeNull()
    expect(formatRelativeReset('not-a-date', NOW)).toBeNull()
    expect(formatRelativeReset('2026-08-14T08:00:00Z', NOW)).toBeNull()
  })

  it('formats sub-hour, hour, and day spans', () => {
    expect(formatRelativeReset('2026-08-14T09:46:00Z', NOW)).toBeNull() // now, not future
    expect(formatRelativeReset('2026-08-14T10:31:00Z', NOW)).toBe('in 45m')
    expect(formatRelativeReset('2026-08-14T12:00:00Z', NOW)).toBe('in 2h 14m')
    expect(formatRelativeReset('2026-08-15T12:00:00Z', NOW)).toBe('in 1d 2h')
  })
})

describe('codexLimitSections', () => {
  it('builds session and weekly sections with titles and reset times', () => {
    const sections = codexLimitSections([
      { label: 'session_remaining_percent', value: 42.4, unit: '%', maximum: 100 },
      { label: 'session_reset_at', value: '2026-08-14T12:30:00Z' },
      { label: 'weekly_remaining_percent', value: 12, unit: '%', maximum: 100 },
      { label: 'weekly_reset_at', value: '2026-08-20T00:00:00Z' },
    ])

    expect(sections.map((section) => section.key)).toEqual(['session', 'weekly'])
    expect(sections.map((section) => section.title)).toEqual(['5-Hour Usage Limit', 'Weekly Usage Limit'])
    expect(sections[0].remaining).toBe(42.4)
    expect(sections[0].remainingLabel).toBe('42% left')
    expect(sections[0].resetAt).toBe('2026-08-14T12:30:00Z')
    expect(typeof sections[0].resetLabel).toBe('string')
    expect(sections[1].remaining).toBe(12)
    expect(sections[1].resetLabel).toContain('2026')
  })

  it('clamps remaining percent to [0, 100]', () => {
    const sections = codexLimitSections([
      { label: 'session_remaining_percent', value: 150, unit: '%' },
      { label: 'weekly_remaining_percent', value: -5, unit: '%' },
    ])
    expect(sections[0].remaining).toBe(100)
    expect(sections[1].remaining).toBe(0)
  })

  it('omits a window that has neither percent nor reset timestamp', () => {
    const sections = codexLimitSections([
      { label: 'session_remaining_percent', value: 88, unit: '%' },
    ])
    expect(sections.map((section) => section.key)).toEqual(['session'])
  })

  it('keeps a window that has a reset timestamp but no percent', () => {
    const sections = codexLimitSections([
      { label: 'weekly_reset_at', value: '2026-08-20T00:00:00Z' },
    ])
    expect(sections).toHaveLength(1)
    expect(sections[0].key).toBe('weekly')
    expect(sections[0].remaining).toBeNull()
    expect(sections[0].remainingLabel).toBeNull()
    expect(typeof sections[0].resetLabel).toBe('string')
  })

  it('does not fabricate a reset time when the provider omits it', () => {
    const sections = codexLimitSections([
      { label: 'session_remaining_percent', value: 88, unit: '%' },
      { label: 'weekly_remaining_percent', value: 12, unit: '%' },
      { label: 'weekly_reset_at', value: '' },
    ])
    expect(sections[0].resetLabel).toBeNull()
    expect(sections[0].relativeLabel).toBeNull()
    expect(sections[1].resetAt).toBeNull()
    expect(sections[1].resetLabel).toBeNull()
  })

  it('returns an empty list for empty or missing metrics', () => {
    expect(codexLimitSections([])).toEqual([])
    expect(codexLimitSections(undefined)).toEqual([])
  })
})

describe('opencodeGoLimitSections', () => {
  it('builds 5-hour, weekly, and monthly used-percent sections', () => {
    const sections = opencodeGoLimitSections([
      { label: 'five_hour_used_percent', value: 33, unit: '%', maximum: 100 },
      { label: 'five_hour_remaining_percent', value: 67, unit: '%', maximum: 100 },
      { label: 'five_hour_reset_at', value: '2026-09-01T16:06:10.272Z' },
      { label: 'weekly_used_percent', value: 13, unit: '%', maximum: 100 },
      { label: 'weekly_remaining_percent', value: 87, unit: '%', maximum: 100 },
      { label: 'weekly_reset_at', value: '2026-09-07T00:00:00.272Z' },
      { label: 'monthly_used_percent', value: 6, unit: '%', maximum: 100 },
      { label: 'monthly_remaining_percent', value: 94, unit: '%', maximum: 100 },
      { label: 'monthly_reset_at', value: '2026-10-01T11:00:59.272Z' },
    ])

    expect(sections.map((section) => section.key)).toEqual(['five_hour', 'weekly', 'monthly'])
    expect(sections.map((section) => section.title)).toEqual(['5-Hour Usage Limit', 'Weekly Usage Limit', 'Monthly Usage Limit'])
    expect(sections.map((section) => section.percent)).toEqual([33, 13, 6])
    expect(sections.map((section) => section.usageLabel)).toEqual([
      '67% left',
      '87% left',
      '94% left',
    ])
    expect(sections[0].resetAt).toBe('2026-09-01T16:06:10.272Z')
    expect(typeof sections[0].resetLabel).toBe('string')
    expect(sections[1].resetLabel).toContain('2026')
  })

  it('preserves overage and clamps the remaining bar', () => {
    const sections = opencodeGoLimitSections([
      { label: 'five_hour_used_percent', value: 104, unit: '%' },
      { label: 'five_hour_remaining_percent', value: -12, unit: '%' },
    ])

    expect(sections[0].percent).toBe(104)
    expect(sections[0].remaining).toBe(0)
    expect(sections[0].usageLabel).toBe('0% left · 4% over limit · Conflicting reading: reported 104% used and -12% left')
  })

  it('filters dedicated window metrics out of generic rows', () => {
    expect(OPENCODEGO_LIMIT_METRIC_LABELS).toEqual(
      expect.arrayContaining([
        'five_hour_used_percent',
        'five_hour_remaining_percent',
        'five_hour_reset_at',
        'weekly_used_percent',
        'weekly_remaining_percent',
        'weekly_reset_at',
        'monthly_used_percent',
        'monthly_remaining_percent',
        'monthly_reset_at',
      ]),
    )

    const genericRows = [
      { label: 'five_hour_used_percent', value: 33 },
      { label: 'balance_fallback_enabled', value: false },
      { label: 'exhausted', value: false },
    ].filter((metric) => !OPENCODEGO_LIMIT_METRIC_LABELS.includes(metric.label))

    expect(genericRows.map((metric) => metric.label)).toEqual(['balance_fallback_enabled', 'exhausted'])
  })
})

describe('providerErrorSummary', () => {
  it('returns null for a healthy provider with no error details', () => {
    expect(providerErrorSummary({ status: 'healthy' })).toBeNull()
    expect(providerErrorSummary({ status: 'healthy', latest_error_details: null })).toBeNull()
  })

  it('surfaces normalized error fields from health', () => {
    const summary = providerErrorSummary({
      latest_error_details: {
        category: 'rate_limit',
        message: 'Too Many Requests',
        http_status: 429,
        stage: 'fetch_usage',
        retryable: true,
        occurred_at: '2026-09-03T15:03:00Z',
      },
    })
    expect(summary.category).toBe('rate_limit')
    expect(summary.httpStatus).toBe(429)
    expect(summary.stage).toBe('fetch_usage')
    expect(summary.retryable).toBe(true)
    expect(summary.occurredAt).toBe('2026-09-03T15:03:00Z')
  })

  it('falls back to latest_error for the message', () => {
    const summary = providerErrorSummary({
      latest_error_details: { category: 'authentication', message: null, http_status: 401, stage: 'fetch_usage', retryable: false, occurred_at: '2026-09-03T15:03:00Z' },
      latest_error: 'Authentication rejected',
    })
    expect(summary.message).toBe('Authentication rejected')
  })
})

describe('providerErrorActionLabel', () => {
  it('gives actionable reconnect wording for authentication failures', () => {
    expect(providerErrorActionLabel({ category: 'authentication' })).toBe('Authentication rejected - reconnect provider.')
  })

  it('gives schema/upstream wording for schema_changed', () => {
    expect(providerErrorActionLabel({ category: 'schema_changed' })).toBe('Provider returned an unsupported response. Check server logs for diagnostic details.')
  })

  it('falls back to the message otherwise', () => {
    expect(providerErrorActionLabel({ category: 'rate_limit', message: 'Too Many Requests' })).toBe('Too Many Requests')
  })
})

describe('stageLabel', () => {
  it('humanizes known stages', () => {
    expect(stageLabel('fetch_usage')).toBe('Fetch usage')
    expect(stageLabel('oauth_refresh')).toBe('OAuth refresh')
  })

  it('falls back to spaced raw stage', () => {
    expect(stageLabel('custom_stage')).toBe('custom stage')
  })

  it('returns null for missing stage', () => {
    expect(stageLabel(null)).toBeNull()
    expect(stageLabel(undefined)).toBeNull()
  })
})


describe('minimaxLimitSections', () => {
  it('formats consumed 5-hour and weekly quota percentages without a monthly row', () => {
    expect(minimaxLimitSections([
      { label: 'five_hour_used_percent', value: 37, unit: '%' },
      { label: 'five_hour_remaining_percent', value: 63, unit: '%' },
      { label: 'five_hour_reset_at', value: '2026-06-25T15:00:00+00:00' },
      { label: 'weekly_used_percent', value: 4, unit: '%' },
      { label: 'weekly_remaining_percent', value: 96, unit: '%' },
    ])).toMatchObject([
      { key: 'five_hour', title: '5-Hour Usage Limit', percent: 37, remaining: 63, remainingLabel: '63% left' },
      { key: 'weekly', title: 'Weekly Usage Limit', percent: 4, remaining: 96, remainingLabel: '96% left' },
    ])
  })

  it('uses only dedicated MiniMax metric labels', () => {
    expect(MINIMAX_LIMIT_METRIC_LABELS).toEqual([
      'five_hour_used_percent', 'five_hour_remaining_percent', 'five_hour_reset_at',
      'weekly_used_percent', 'weekly_remaining_percent', 'weekly_reset_at',
      'exhausted', 'resource_groups',
    ])
  })
})

describe('OpenRouter account metric ordering', () => {
  it('prioritizes account balance over key limits', () => {
    expect(PREFERRED_METRICS.openrouter.slice(0, 3)).toEqual([
      'account_credit_balance',
      'account_credits_used',
      'account_credits_purchased',
    ])
  })
})
