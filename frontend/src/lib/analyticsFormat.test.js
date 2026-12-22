import { describe, it, expect } from 'vitest'
import {
  activityChartScale,
  activityDimensions,
  activityShareRows,
  bucketWallClock,
  changeStatus,
  chartPoints,
  compactNumber,
  confidenceColor,
  displayUsageValue,
  formatMetricValue,
  formatPercent,
  formatTrend,
  hermesActivityLabel,
  isDeltaMetric,
  overviewTotalCards,
  paceRatioLabel,
  paceStatus,
  peakLabel,
  pressureSummaryCards,
  primaryValue,
  providerLevelRows,
  providerNameWithLabel,
  qualityLabel,
  quotaImpactLabel,
  rangeToParams,
  riskRows,
  sortedCapacityProviders,
  shouldDisplayPercentUsed,
  unitLabel,
  unmeasurableProviders,
  usageAxisLabel,
  usageMetricLabel,
  utilizationChartScale,
  currentCapacity,
  currentCapacityLabel,
  valueTrendPoints,
} from './analyticsFormat.js'

describe('providerNameWithLabel', () => {
  it('keeps canonical provider name primary for a single config', () => {
    expect(providerNameWithLabel('codex', 'Work')).toBe('OpenAI Codex')
    expect(providerNameWithLabel('opencode-go', 'main')).toBe('OpenCode Go')
    expect(providerNameWithLabel('minimax', 'main')).toBe('MiniMax')
  })

  it('uses labels only as secondary disambiguation for duplicate provider configs', () => {
    expect(providerNameWithLabel('codex', 'Work', { disambiguate: true })).toBe('OpenAI Codex - Work')
    expect(providerNameWithLabel('codex', 'Personal', { disambiguate: true })).toBe('OpenAI Codex - Personal')
    expect(providerNameWithLabel('codex', 'main', { disambiguate: true })).toBe('OpenAI Codex - main')
    expect(providerNameWithLabel('codex', 'codex', { disambiguate: true })).toBe('OpenAI Codex - codex')
    expect(providerNameWithLabel('codex', 'OpenAI Codex', { disambiguate: true })).toBe('OpenAI Codex - OpenAI Codex')
  })
})

describe('compactNumber', () => {
  it('formats integers, thousands, and millions', () => {
    expect(compactNumber(42)).toBe('42')
    expect(compactNumber(1234)).toBe('1.2k')
    expect(compactNumber(2_500_000)).toBe('2.5M')
  })
  it('returns null for non-finite values', () => {
    expect(compactNumber(null)).toBeNull()
    expect(compactNumber(undefined)).toBeNull()
    expect(compactNumber(NaN)).toBeNull()
  })
})

describe('formatMetricValue', () => {
  it('formats percent and unit suffixes', () => {
    expect(formatMetricValue(63, '%')).toBe('63%')
    expect(formatMetricValue(382_000, 'tokens')).toBe('382k tokens')
  })
  it('renders an em-dash for missing values', () => {
    expect(formatMetricValue(null, 'credits')).toBe('-')
  })
})

describe('hermesActivityLabel', () => {
  it('summarizes mapped Hermes activity without implying provider totals', () => {
    expect(hermesActivityLabel({ input_tokens: 900, requests: 7 })).toBe('Hermes observed: 900 input tokens · 7 requests')
  })

  it('returns null when no positive activity exists', () => {
    expect(hermesActivityLabel({ input_tokens: 0 })).toBeNull()
    expect(hermesActivityLabel(null)).toBeNull()
  })
})

describe('isDeltaMetric', () => {
  it('treats counters and rate limits as delta metrics', () => {
    expect(isDeltaMetric('counter')).toBe(true)
    expect(isDeltaMetric('rate_limit')).toBe(true)
    expect(isDeltaMetric('remaining')).toBe(false)
    expect(isDeltaMetric('balance')).toBe(false)
    expect(isDeltaMetric('gauge')).toBe(false)
    expect(isDeltaMetric('rolling_total')).toBe(false)
  })
})

describe('primaryValue', () => {
  it('uses total for delta metrics and value for point metrics', () => {
    expect(primaryValue({ total: 10, value: 5 }, 'counter')).toBe(10)
    expect(primaryValue({ total: 10, value: 5 }, 'remaining')).toBe(5)
  })
  it('returns null for missing buckets', () => {
    expect(primaryValue(null, 'counter')).toBeNull()
  })
})

describe('chartPoints', () => {
  it('maps buckets to chart points using the metric type', () => {
    const buckets = [
      { start: '2026-08-20', total: 10, value: 5 },
      { start: '2026-08-21', total: 20, value: 8 },
    ]
    const points = chartPoints(buckets, 'counter')
    expect(points.map((p) => p.value)).toEqual([10, 20])
    expect(points.map((p) => p.x)).toEqual(['2026-08-20', '2026-08-21'])
  })

  it('converts percent-remaining metrics into percent-used chart values', () => {
    const buckets = [
      { start: '2026-08-20', value: 90 },
      { start: '2026-08-21', value: 80 },
    ]
    const points = chartPoints(buckets, 'remaining', { metric: 'session_remaining_percent', unit: '%' })
    expect(points.map((p) => p.value)).toEqual([10, 20])
  })
})

describe('percent-used display helpers', () => {
  it('detects remaining percent metrics and clamps converted values', () => {
    expect(shouldDisplayPercentUsed('session_remaining_percent', 'remaining', '%')).toBe(true)
    expect(shouldDisplayPercentUsed('usage_percent', 'gauge', '%')).toBe(false)
    expect(displayUsageValue(120, { metric: 'session_remaining_percent', metricType: 'remaining', unit: '%' })).toBe(0)
    expect(displayUsageValue(-28, { metric: 'session_remaining_percent', metricType: 'remaining', unit: '%' })).toBe(128)
  })

  it('labels converted metrics as used', () => {
    expect(usageAxisLabel({ metric: 'weekly_remaining_percent', metricType: 'remaining', unit: '%' })).toBe('used (%)')
    expect(usageMetricLabel('session_remaining_percent', 'remaining', '%')).toBe('session used percent')
  })
})

describe('confidenceColor', () => {
  it('maps levels to MUI color tokens', () => {
    expect(confidenceColor('high')).toBe('success')
    expect(confidenceColor('medium')).toBe('warning')
    expect(confidenceColor('low')).toBe('error')
  })
})

describe('changeStatus', () => {
  it('classifies period-over-period change', () => {
    expect(changeStatus(25)).toBe('High')
    expect(changeStatus(-25)).toBe('Low')
    expect(changeStatus(5)).toBe('Normal')
    expect(changeStatus(null)).toBe('Normal')
  })
})

describe('peakLabel', () => {
  it('formats hour of day with leading zero', () => {
    expect(peakLabel(14)).toBe('14:00')
    expect(peakLabel(5)).toBe('05:00')
    expect(peakLabel(null)).toBe('-')
  })
})

describe('rangeToParams', () => {
  it('produces from/to ISO params for a range', () => {
    const now = new Date('2026-08-21T12:00:00Z')
    const params = rangeToParams('7d', now)
    expect(params.to).toBe('2026-08-21T12:00:00.000Z')
    expect(params.from).toBe('2026-08-14T12:00:00.000Z')
  })
  it('defaults to 30 days for unknown ranges', () => {
    const now = new Date('2026-08-21T12:00:00Z')
    const params = rangeToParams('nope', now)
    expect(params.from).toBe('2026-07-22T12:00:00.000Z')
  })
})

describe('bucketWallClock', () => {
  it('derives hour and Monday-first weekday from the bucket offset', () => {
    // 2026-08-20 is a Thursday; Monday-first indexing => Thursday = 3.
    expect(bucketWallClock('2026-08-20T14:00:00-04:00')).toEqual({ hour: 14, weekday: 3 })
    // 2026-08-24 is a Monday => 0.
    expect(bucketWallClock('2026-08-24T00:00:00+00:00')).toEqual({ hour: 0, weekday: 0 })
  })
  it('falls back to hour 0 / Monday for empty input', () => {
    expect(bucketWallClock(null)).toEqual({ hour: 0, weekday: 0 })
    expect(bucketWallClock(undefined)).toEqual({ hour: 0, weekday: 0 })
  })
})

describe('unitLabel', () => {
  it('maps known units to friendly labels', () => {
    expect(unitLabel('tokens')).toBe('Tokens')
    expect(unitLabel('requests')).toBe('Requests')
    expect(unitLabel('credits')).toBe('Credits')
    expect(unitLabel('%')).toBe('Quota used')
    expect(unitLabel('USD')).toBe('Cost (USD)')
    expect(unitLabel('')).toBe('')
  })
})

describe('overviewTotalCards', () => {
  it('excludes percent and sorts by value descending', () => {
    const cards = overviewTotalCards({ tokens: 100, USD: 42, '%': 80, credits: 10 })
    expect(cards.map((c) => c.unit)).toEqual(['tokens', 'USD', 'credits'])
    expect(cards[0].label).toBe('Tokens')
  })
  it('returns an empty list for empty totals', () => {
    expect(overviewTotalCards(null)).toEqual([])
    expect(overviewTotalCards({})).toEqual([])
  })
})

describe('overview pressure helpers', () => {
  const overview = {
    provider_pressure_pct: 62.5,
    pressure: { trend_pct: 7.5 },
    coverage: {
      measurable_provider_count: 2,
      total_provider_count: 3,
      providers_with_history: 1,
      providers_with_forecasts: 2,
      stale_or_unavailable_provider_count: 0,
    },
    highest_utilization: { provider: 'openrouter', label: 'main', utilization_pct: 75 },
    providers: [
      { config_id: 1, provider: 'codex', utilization_pct: 50, quality: 'partial' },
      { config_id: 2, provider: 'openrouter', utilization_pct: 75, quality: 'partial' },
      { config_id: 3, provider: 'deepseek', utilization_pct: null, exclusion_reason: 'No normalizable quota/capacity metric' },
    ],
    risks: [{ config_id: 2, provider: 'openrouter', utilization_pct: 75, state: 'warning' }],
  }

  it('formats percent/trend summaries', () => {
    expect(formatPercent(62.5)).toBe('62.5%')
    expect(formatTrend(7.5, ' pts')).toBe('+7.5 pts')
    expect(formatTrend(null)).toBe('No comparable data')
  })

  it('builds top-level pressure cards with coverage', () => {
    const cards = pressureSummaryCards(overview)
    expect(cards[0]).toMatchObject({ label: 'Provider Pressure', value: '62.5%', detail: '2 of 3 providers measurable' })
    expect(cards[1].detail).toContain('75% used')
    expect(cards[3].value).toBe('1 history · 2 forecasts')
  })

  it('sorts measurable providers and separates unmeasurable providers', () => {
    expect(sortedCapacityProviders(overview.providers).map((p) => p.provider)).toEqual(['openrouter', 'codex'])
    expect(unmeasurableProviders(overview.providers).map((p) => p.provider)).toEqual(['deepseek'])
  })

  it('uses backend risks and labels quality states', () => {
    expect(riskRows(overview)).toEqual(overview.risks)
    expect(qualityLabel('partial')).toBe('Partial')
    expect(qualityLabel('wat')).toBe('Limited')
  })

  it('labels current capacity as the share left, and its bar alike', () => {
    expect(currentCapacityLabel({ utilization_pct: 128, overage_pct: 28 })).toBe('0% left · 28% over limit')
    expect(currentCapacityLabel({ utilization_pct: 75 })).toBe('25% left')
    expect(currentCapacityLabel({ utilization_pct: 30.5, remaining_pct: 69.5 })).toBe('70% left')
    expect(currentCapacityLabel({ utilization_pct: 0, remaining_pct: 100 })).toBe('100% left')
    expect(currentCapacity({ utilization_pct: 75 }).bar).toBe(25)
    expect(currentCapacity({ utilization_pct: 128 }).bar).toBe(0)
    // Nothing known stays unknown.
    expect(currentCapacity({ utilization_pct: null, remaining_pct: null })).toBeNull()
    expect(currentCapacityLabel({})).toBe('')
  })

  it('extends utilization chart scale above the quota line', () => {
    expect(utilizationChartScale([{ buckets: [{ value: 40 }, { value: 128 }] }])).toBe(150)
    expect(utilizationChartScale([{ buckets: [{ value: 40 }, { value: 80 }] }])).toBe(100)
  })

  it('maps activity dimensions and labels units', () => {
    const overviewActivity = {
      activity: [
        { dimension: 'tokens', unit: 'tokens', total: 150, providers: [] },
        { dimension: 'credits', unit: 'credits', total: 50, providers: [] },
      ],
    }
    const dims = activityDimensions(overviewActivity)
    expect(dims.map((d) => d.dimension)).toEqual(['tokens', 'credits'])
    expect(dims[0].label).toBe('Tokens')
    expect(dims[1].label).toBe('Credits')
  })

  it('computes activity share fractions within a dimension', () => {
    const dimension = {
      dimension: 'credits',
      unit: 'credits',
      total: 50,
      providers: [
        { config_id: 1, provider: 'firecrawl', value: 40, share_pct: 80 },
        { config_id: 2, provider: 'openrouter', value: 10, share_pct: 20 },
      ],
    }
    const rows = activityShareRows(dimension)
    // Sorted desc by value.
    expect(rows.map((r) => r.provider)).toEqual(['firecrawl', 'openrouter'])
    expect(rows[0].shareFraction).toBe(0.8)
    expect(rows[1].shareFraction).toBe(0.2)
  })

  it('returns no share rows for an empty dimension', () => {
    expect(activityShareRows(null)).toEqual([])
    expect(activityShareRows({ providers: [] })).toEqual([])
  })

  it('scales the activity chart to a nice maximum', () => {
    const dimension = {
      providers: [{ buckets: [{ total: 100 }, { total: 800 }] }],
    }
    expect(activityChartScale(dimension)).toBe(800)
    expect(activityChartScale({ providers: [{ buckets: [{ total: 0 }] }] })).toBe(100)
    expect(activityChartScale({ providers: [] })).toBe(100)
  })

  it('labels pace ratio as over, under, or on-pace', () => {
    expect(paceRatioLabel(1.46)).toBe('1.46× sustainable pace')
    expect(paceRatioLabel(0.5)).toBe('0.50× sustainable pace')
    expect(paceRatioLabel(1.0)).toBe('on sustainable pace')
    expect(paceRatioLabel(null)).toBe(null)
    expect(paceRatioLabel(undefined)).toBe(null)
    expect(paceRatioLabel('nope')).toBe(null)
  })

  it('flags over-pace for warning coloring', () => {
    expect(paceStatus(1.46)).toBe('warning')
    expect(paceStatus(0.8)).toBe('normal')
    expect(paceStatus(1.0)).toBe('normal')
    expect(paceStatus(null)).toBe('normal')
  })

  it('summarizes a quota-impact estimate', () => {
    const impact = { estimated_impact_per_token: 0.01, sample_size: 4, confidence: 'high', unattributed_pct: 0.0 }
    expect(quotaImpactLabel(impact)).toContain('~0.010000 quota pts/token')
    expect(quotaImpactLabel(impact)).toContain('estimated from 4 reset windows')
    expect(quotaImpactLabel(impact)).toContain('0% unexplained')
    expect(quotaImpactLabel(null)).toBe(null)
    expect(quotaImpactLabel({})).toBe(null)
  })
})

describe('valueTrendPoints', () => {
  it('maps billing-period trend entries to flat points', () => {
    const row = {
      trend: [
        {
          period_start: '2026-01-31T00:00:00Z',
          period_end: '2026-02-28T00:00:00Z',
          allocated_cost: { amount: 31, currency: 'USD' },
          api_equivalent_value: 48,
          value_multiplier: 1.5484,
        },
      ],
    }
    const points = valueTrendPoints(row)
    expect(points).toHaveLength(1)
    expect(points[0].periodStart).toBe('2026-01-31T00:00:00Z')
    expect(points[0].allocatedCost).toBe(31)
    expect(points[0].apiValue).toBe(48)
    expect(points[0].multiplier).toBe(1.5484)
  })

  it('returns an empty list when there is no trend', () => {
    expect(valueTrendPoints(null)).toEqual([])
    expect(valueTrendPoints({})).toEqual([])
    expect(valueTrendPoints({ trend: [] })).toEqual([])
  })
})

describe('providerLevelRows', () => {
  it('maps provider-level rollups to display rows', () => {
    const economics = {
      provider_level: [
        {
          provider: 'anthropic',
          config_count: 2,
          attribution: 'provider_level',
          observed: {
            tokens: 30_000_000,
            priced_tokens: 30_000_000,
            pricing_coverage: { priced_token_pct: 100, level: 'high' },
            attribution_state: 'high',
          },
          api_equivalent: { value: 90, currency: 'USD' },
          note: 'shared workload',
        },
      ],
    }
    const rows = providerLevelRows(economics)
    expect(rows).toHaveLength(1)
    expect(rows[0].displayName).toBe('Anthropic')
    expect(rows[0].configCount).toBe(2)
    expect(rows[0].tokens).toBe(30_000_000)
    expect(rows[0].apiValue).toBe(90)
    expect(rows[0].coverageLevel).toBe('high')
    expect(rows[0].attributionState).toBe('high')
  })

  it('returns an empty list when there is no provider_level', () => {
    expect(providerLevelRows(null)).toEqual([])
    expect(providerLevelRows({})).toEqual([])
    expect(providerLevelRows({ provider_level: [] })).toEqual([])
  })
})
