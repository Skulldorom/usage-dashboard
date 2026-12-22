import { describe, expect, it } from 'vitest'
import { currentAlerts, currentQuotaWindows, nextExpiry, providerHealth, quotaDisplay } from './providerHealth.js'
import { overallUsageGroups } from './usageFormat.js'

const NOW = Date.parse('2026-06-01T12:00:00Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const at = (offset) => new Date(NOW + offset).toISOString()

function health(status = 'healthy', extra = {}) {
  return {
    status,
    last_attempt_at: at(-5 * MINUTE),
    last_success_at: at(-5 * MINUTE),
    last_failure_at: null,
    consecutive_failures: 0,
    latest_error: null,
    latest_error_details: null,
    is_stale: status === 'stale',
    fresh_until: status === 'healthy' ? at(115 * MINUTE) : null,
    ...extra,
  }
}

function direct(provider, metrics, extra = {}) {
  return {
    config: { id: 1, provider, source: 'direct', is_enabled: true, is_visible: true },
    latest: { status: 'healthy', metrics, raw: {}, error: null, checked_at: at(-5 * MINUTE) },
    last_good: null,
    health: health(),
    ...extra,
  }
}

const metric = (label, value, unit = null) => ({ label, value, unit })
const fact = (result, label) => result.facts.find((item) => item.label === label)?.value

const READINGS = {
  anthropic: [metric('input_tokens', 0, 'tokens')],
  codex: [metric('session_remaining_percent', 0, '%'), metric('session_reset_at', at(HOUR))],
  custom_http: [metric('Build state', 'passing')],
  deepseek: [metric('available', true), metric('total_balance', 4.2, 'USD')],
  firecrawl: [metric('credits_remaining', 0, 'credits'), metric('usage_percent', 100, '%')],
  minimax: [metric('weekly_used_percent', 100, '%'), metric('weekly_reset_at', at(HOUR))],
  openai: [metric('cost_30d', 0, 'USD')],
  openrouter: [metric('limit_remaining', null, 'credits'), metric('usage_monthly', 1.5, 'credits')],
  'opencode-go': [metric('five_hour_used_percent', 100, '%'), metric('five_hour_reset_at', at(HOUR))],
}

describe('directly polled providers', () => {
  it.each(Object.entries(READINGS))('%s is live with a current reading, also at 0% or 100%', (provider, metrics) => {
    const result = providerHealth(direct(provider, metrics), NOW)
    expect(result).toMatchObject({ level: 'live', title: 'Live', problem: null, guidance: null, critical: null, windows: [] })
    expect(fact(result, 'Source')).toBe('Direct connection')
    expect(fact(result, 'Last successful update')).toContain('5 minutes ago')
  })

  it.each(Object.entries(READINGS))('%s does not stay live after its deadline, without any new response', (provider, metrics) => {
    const item = direct(provider, metrics)
    // A reset window keeps its last known value, so the card awaits a refresh instead of failing.
    expect(providerHealth(item, NOW + 114 * MINUTE).level).toBe(metrics.some((entry) => entry.value === at(HOUR)) ? 'degraded' : 'live')
    expect(providerHealth(item, NOW + 116 * MINUTE).level).not.toBe('live')
  })

  it.each(Object.entries(READINGS))('%s keeps a last-good reading usable while refreshes fail', (provider, metrics) => {
    const item = direct(provider, [], {
      last_good: { status: 'healthy', metrics, raw: {}, checked_at: at(-5 * MINUTE) },
      health: health('stale', {
        latest_error: 'Provider request timed out', last_attempt_at: at(-MINUTE), last_failure_at: at(-MINUTE), consecutive_failures: 2,
        latest_error_details: { category: 'timeout', message: 'Provider request timed out', http_status: 504 },
      }),
    })
    item.latest = { status: 'error', metrics: [], raw: {}, error: 'Provider request timed out' }
    const result = providerHealth(item, NOW)
    expect(result).toMatchObject({ level: 'degraded', title: 'Refresh failed', problem: 'Provider request timed out', critical: null })
    expect(result.guidance).toContain('The next refresh tries again')
    expect(fact(result, 'Last failure')).toContain('2 in a row')
    expect(fact(result, 'Last attempt')).toBeTruthy()
    expect(fact(result, 'HTTP status')).toBe('504')
  })

  it.each(['deepseek', 'minimax', 'opencode-go'])('%s stays live when "degraded" only means exhausted', (provider) => {
    const item = direct(provider, [...READINGS[provider].filter(({ label }) => label !== 'available'), provider === 'deepseek' ? metric('available', false) : metric('exhausted', true)])
    item.latest.status = 'degraded'
    expect(providerHealth(item, NOW).level).toBe('live')
  })

  it('reports a partial answer as incomplete', () => {
    const item = direct('firecrawl', READINGS.firecrawl, { health: health('healthy', { is_partial: true }) })
    expect(providerHealth(item, NOW)).toMatchObject({ level: 'degraded', title: 'Incomplete' })
  })

  it('accepts whatever a custom endpoint was configured to report', () => {
    expect(providerHealth(direct('custom_http', [metric('available', false)]), NOW).level).toBe('live')
  })

  it('has nothing usable when a successful response held no usage', () => {
    const custom = direct('custom_http', [metric('Balance', null)], { health: health('healthy', { is_partial: true }) })
    expect(providerHealth(custom, NOW)).toMatchObject({ level: 'unavailable' })
    expect(providerHealth(custom, NOW).guidance).toContain('Check the connection')
    expect(providerHealth(direct('codex', [metric('plan_type', 'plus'), metric('limit_reached', false)]), NOW).level).toBe('unavailable')
  })

  it('is unavailable before the first reading and after a failure without one', () => {
    const never = direct('openai', [], { latest: null, health: health('never_connected', { last_success_at: null, last_attempt_at: null }) })
    expect(providerHealth(never, NOW)).toMatchObject({ level: 'unavailable', title: 'Not connected', problem: null })
    expect(fact(providerHealth(never, NOW), 'Last successful update')).toBe('Never')

    const failed = direct('openai', [], {
      latest: { status: 'error', metrics: [], raw: {}, error: 'Unauthorized' },
      health: health('error', { last_success_at: null, latest_error: 'Unauthorized', latest_error_details: { category: 'authentication', message: 'Unauthorized', http_status: 401 } }),
    })
    expect(providerHealth(failed, NOW)).toMatchObject({
      level: 'unavailable', title: 'No usable data', problem: 'Unauthorized', critical: 'Authentication rejected - reconnect provider.',
    })
  })

  it('tells a paused provider apart from a broken schedule', () => {
    const item = direct('openai', READINGS.openai, { health: health('stale') })
    expect(providerHealth(item, NOW).guidance).toContain('automatic polling')
    item.config.is_enabled = false
    expect(providerHealth(item, NOW).guidance).toContain('switched off')
  })

  it('treats missing or unknown health as uncertain, never as live', () => {
    for (const value of [null, {}, { status: 'something-new' }, health('healthy', { fresh_until: null })]) {
      expect(providerHealth(direct('openai', READINGS.openai, { health: value }), NOW)).toMatchObject({ level: 'degraded', title: 'Uncertain' })
      expect(providerHealth(direct('openai', [], { health: value }), NOW).level).toBe('unavailable')
    }
  })
})

describe('direct quota windows', () => {
  const codex = () => direct('codex', [
    metric('session_remaining_percent', 40, '%'), metric('session_reset_at', at(10 * MINUTE)),
    metric('weekly_remaining_percent', 70, '%'), metric('weekly_reset_at', at(48 * HOUR)),
  ])

  it('drops only the window that reset while the page stayed open', () => {
    const item = codex()
    expect(providerHealth(item, NOW).level).toBe('live')
    const later = NOW + 11 * MINUTE
    const { sections } = quotaDisplay(item, later)
    expect(sections.map(({ key, status, remaining }) => [key, status, remaining])).toEqual([['session', 'expired', null], ['weekly', 'current', 70]])
    // The reset window shows its last known value, for display only.
    expect(sections[0]).toMatchObject({ retained: true, remainingLabel: '40% left', bar: 40, usedPercent: null, resetLabel: null, note: 'Last known · Awaiting refresh' })
    const result = providerHealth(item, later)
    expect(result).toMatchObject({ level: 'degraded', title: 'Partly out of date' })
    expect(result.windows).toEqual([{ title: '5-Hour Usage Limit', note: 'Has reset; last known value shown until a new reading' }])
  })

  it('awaits a refresh with only last known values once every window reset', () => {
    const item = codex()
    item.latest.metrics.push(metric('resource_groups', [{ model: 'general' }]), metric('reset_credits_available', 0))
    item.health.fresh_until = at(50 * HOUR)
    expect(providerHealth(item, NOW + 49 * HOUR)).toMatchObject({ level: 'degraded', title: 'Awaiting refresh', critical: null })
    expect(quotaDisplay(item, NOW + 49 * HOUR).sections.every((section) => section.retained && section.status === 'expired')).toBe(true)
    // An overdue reading is a polling problem, which old values must not hide.
    expect(providerHealth(item, NOW + 51 * HOUR).level).toBe('unavailable')
  })

  it('covers windows that have no section of their own', () => {
    const item = codex()
    item.latest.metrics.push(metric('review_session_remaining_percent', 10, '%'), metric('review_session_reset_at', at(MINUTE)))
    expect(providerHealth(item, NOW + 2 * MINUTE).windows).toEqual([{ title: 'Review session', note: 'Has reset; last known value shown until a new reading' }])
  })

  it('ignores a reset time that was already past when it was reported', () => {
    const item = codex()
    item.latest.metrics[1].value = at(-HOUR)
    expect(providerHealth(item, NOW).level).toBe('live')
  })
})

describe('missing quota windows', () => {
  const session = [metric('session_remaining_percent', 40, '%'), metric('session_reset_at', at(HOUR))]
  const partial = { health: health('healthy', { is_partial: true }) }

  it.each([
    ['a null percentage', [metric('weekly_remaining_percent', null, '%')]],
    ['only a reset time', [metric('weekly_reset_at', at(48 * HOUR))]],
  ])('is not live when a reported window has %s', (_, weekly) => {
    const item = direct('codex', [...session, ...weekly], partial)
    const result = providerHealth(item, NOW)
    expect(result).toMatchObject({ level: 'degraded', title: 'Incomplete' })
    expect(result.windows).toEqual([{ title: 'Weekly Usage Limit', note: 'Expected, but its usage is missing' }])
    expect(quotaDisplay(item, NOW).sections[1]).toMatchObject({ status: 'missing', remaining: null, remainingLabel: 'Unavailable' })
  })

  it('does not warn about a window the account does not have', () => {
    expect(providerHealth(direct('codex', session), NOW)).toMatchObject({ level: 'live', windows: [] })
  })

  it.each([['opencode-go'], ['minimax']])('covers %s', (provider) => {
    const metrics = [metric('five_hour_used_percent', 10, '%'), metric('weekly_used_percent', null, '%')]
    expect(providerHealth(direct(provider, metrics, partial), NOW)).toMatchObject({ level: 'degraded', title: 'Incomplete' })
  })

  it('covers windows without a section, and has nothing usable when all are missing', () => {
    const review = direct('codex', [...session, metric('review_weekly_remaining_percent', null, '%')], partial)
    expect(providerHealth(review, NOW).windows).toEqual([{ title: 'Review weekly', note: 'Expected, but its usage is missing' }])
    expect(providerHealth(direct('codex', [metric('weekly_remaining_percent', null, '%')], partial), NOW).level).toBe('unavailable')
  })
})

it('accepts usage per model as a reading when an account reports nothing else', () => {
  expect(providerHealth(direct('opencode-go', [metric('models_used', [{ model: 'a', used: 1 }]), metric('exhausted', false)]), NOW).level).toBe('live')
})

describe('what expires between two reads', () => {
  const metrics = [
    metric('session_remaining_percent', 0, '%'), metric('session_reset_at', at(10 * MINUTE)),
    metric('weekly_remaining_percent', 20, '%'), metric('weekly_reset_at', at(48 * HOUR)),
  ]
  const alert = (name, state) => ({ metric: name, value: 1, unit: '%', alert_state: state })
  const alerts = [alert('session_remaining_percent', 'exhausted'), alert('weekly_remaining_percent', 'warning')]

  it('lowers the severity when the window behind an alert resets', () => {
    const item = direct('codex', metrics, { alerts, historical_alerts: [], alert_state: 'exhausted' })
    expect(currentAlerts(item, NOW)).toEqual({ alerts, state: 'exhausted', historical: [] })
    expect(currentAlerts(item, NOW + 10 * MINUTE)).toEqual({ alerts: [alerts[1]], state: 'warning', historical: [alerts[0]] })
    expect(currentAlerts(item, NOW + 49 * HOUR).state).toBe('normal')
  })

  it('never lists a normal state as history', () => {
    const item = direct('codex', metrics, { alerts: [alert('session_remaining_percent', 'normal')] })
    expect(currentAlerts(item, NOW + 10 * MINUTE)).toEqual({ alerts: [], state: 'normal', historical: [] })
  })

  it('ends billing alerts with the billing period', () => {
    const item = direct('firecrawl', [metric('usage_percent', 99, '%'), metric('plan_credits', 500), metric('billing_period_end', at(MINUTE))], { alerts: [alert('usage_percent', 'critical')] })
    expect(currentAlerts(item, NOW).state).toBe('critical')
    expect(currentAlerts(item, NOW + MINUTE).state).toBe('normal')
    expect(providerHealth(item, NOW + MINUTE)).toMatchObject({ level: 'degraded', title: 'Awaiting refresh' })
  })

  it('follows each source: T3 Code readings also age, Claude Code quota only resets', () => {
    const windows = { session: { status: 'current', resets_at: at(HOUR), observed_at: at(-MINUTE), fresh_until: at(5 * MINUTE) } }
    const t3 = direct('codex', metrics.slice(0, 2), { alerts: alerts.slice(0, 1) })
    t3.config.source = 't3_code'
    t3.latest.raw = { t3_code: { state: 'current', windows } }
    expect(currentAlerts(t3, NOW).state).toBe('exhausted')
    expect(currentAlerts(t3, NOW + 5 * MINUTE)).toMatchObject({ state: 'normal', historical: [alerts[0]] })

    const five = { status: 'recently_changed', resets_at: at(HOUR), last_changed_at: at(-MINUTE), fresh_until: at(20 * MINUTE) }
    const claude = direct('claude_code', [metric('five_hour_used_percent', 95, '%'), metric('five_hour_reset_at', at(HOUR))], { alerts: [alert('five_hour_used_percent', 'critical')] })
    claude.latest.raw = { collector: { state: 'connected', windows: { five_hour: five } } }
    expect(currentAlerts(claude, NOW + 30 * MINUTE).state).toBe('critical')
    expect(currentAlerts(claude, NOW + HOUR).state).toBe('normal')
  })

  it('knows the next moment something expires', () => {
    expect(nextExpiry([direct('codex', metrics)], NOW)).toBe(NOW + 10 * MINUTE)
    expect(nextExpiry([direct('codex', metrics)], NOW + 10 * MINUTE)).toBe(NOW + 115 * MINUTE)
    expect(nextExpiry([{ config: {}, latest: null }], NOW)).toBeNull()
    expect(nextExpiry(undefined, NOW)).toBeNull()
  })
})

describe('current quota windows for the usage page', () => {
  const rows = [
    { metric: 'session_remaining_percent', label: 'session', used_pct: 10, source: 'snapshot', reset_at: at(-HOUR) },
    { metric: 'weekly_remaining_percent', label: 'weekly', used_pct: 20, source: 'snapshot' },
  ]
  const metrics = [
    metric('session_remaining_percent', 40, '%'), metric('session_reset_at', at(10 * MINUTE)),
    metric('weekly_remaining_percent', 0, '%'), metric('weekly_reset_at', at(48 * HOUR)),
  ]

  it('takes values, resets and freshness from the latest reading', () => {
    const item = direct('codex', metrics)
    const [session, weekly] = currentQuotaWindows(item, rows, NOW)
    expect(session).toMatchObject({ label: '5-Hour Usage Limit', source: 'snapshot', used_pct: 60, remaining_pct: 40, reset_at: at(10 * MINUTE), is_expired: false, is_stale: false })
    expect(weekly).toMatchObject({ used_pct: 100, remaining_pct: 0 })
    expect(currentQuotaWindows(item, rows, NOW + 11 * MINUTE)[0]).toMatchObject({ used_pct: null, reset_at: null, is_expired: true, is_stale: false })
    expect(currentQuotaWindows(item, rows, NOW + 116 * MINUTE)[1]).toMatchObject({ used_pct: 100, is_stale: true })
  })

  it('shows a window that appeared since, and no old value for one that is gone', () => {
    const windows = currentQuotaWindows(direct('codex', metrics.slice(2)), rows.slice(0, 1), NOW)
    expect(windows.map(({ label, used_pct }) => [label, used_pct])).toEqual([['session', null], ['Weekly Usage Limit', 100]])
  })

  it('reads windows that have no section, and quotas in money or credits', () => {
    const one = (provider, metrics, name) => currentQuotaWindows(direct(provider, metrics), [{ metric: name, label: 'x' }], NOW)[0].used_pct
    expect(one('firecrawl', [metric('usage_percent', 12.5, '%')], 'usage_percent')).toBe(12.5)
    expect(one('openrouter', [metric('limit_remaining', 5, 'credits'), metric('limit', 20, 'credits')], 'limit_remaining')).toBe(75)
    expect(one('openrouter', [metric('limit_remaining', null, 'credits')], 'limit_remaining')).toBeNull()
    expect(one('opencode-go', [{ ...metric('weekly_remaining', 15, 'USD'), maximum: 60 }], 'weekly_remaining')).toBe(75)
  })

  it('keeps the loaded windows when the provider is not in the stored state', () => {
    expect(currentQuotaWindows(undefined, rows, NOW)).toBe(rows)
  })

  it('keeps conflicts, idle values and an offline collector apart', () => {
    const window = { status: 'last_known', resets_at: at(3 * HOUR), last_changed_at: at(-HOUR), fresh_until: at(-MINUTE), conflict: { used_percent: 20 } }
    const claude = (view, healthy) => {
      const item = direct('claude_code', [metric('five_hour_used_percent', 30, '%'), metric('five_hour_reset_at', at(3 * HOUR))], { health: healthy })
      item.latest.raw = { collector: { state: 'last_known', connection: 'connected', uncertain: true, windows: { five_hour: window }, ...view } }
      return currentQuotaWindows(item, [], NOW)
    }
    expect(claude({}, health())).toEqual([expect.objectContaining({ label: '5-Hour Usage Limit', used_pct: 30, is_stale: false, is_uncertain: true, conflicting_used_pct: 20 })])
    expect(claude({ state: 'collector_offline', connection: 'offline' }, health('stale'))[0].is_stale).toBe(true)
  })
})

describe('T3 Code', () => {
  const window = (status, extra = {}) => ({ status, last_used_percent: 40, resets_at: at(3 * HOUR), observed_at: at(-10 * MINUTE), fresh_until: at(5 * MINUTE), ...extra })
  function t3(windows, view = {}, healthExtra = health('healthy', { fresh_until: at(5 * MINUTE) })) {
    const metrics = Object.entries(windows).filter(([, entry]) => entry.status !== 'expired')
      .flatMap(([name, entry]) => [metric(`${name}_remaining_percent`, 60, '%'), metric(`${name}_reset_at`, entry.resets_at)])
    return {
      config: { id: 2, provider: 'codex', source: 't3_code', is_enabled: true },
      latest: { status: 'healthy', metrics, raw: { t3_code: { state: 'current', message: null, connection_name: 'home', observed_at: at(-10 * MINUTE), imported_at: at(-MINUTE), windows, needs_action: false, ...view } } },
      health: healthExtra,
    }
  }

  it('is live only while the reading itself is fresh, however recent the import', () => {
    const item = t3({ session: window('current'), weekly: window('current') })
    const live = providerHealth(item, NOW)
    expect(live.level).toBe('live')
    expect(fact(live, 'Source')).toBe('T3 Code (home)')
    expect(fact(live, 'Updated by T3 Code')).toContain('10 minutes ago')
    expect(fact(live, 'Imported')).toBeTruthy()
    const aged = providerHealth(item, NOW + 6 * MINUTE)
    expect(aged).toMatchObject({ level: 'degraded', title: 'Stale' })
    expect(aged.windows).toHaveLength(2)
  })

  it('names the affected windows of a mixed reading', () => {
    const item = t3({ session: window('current'), weekly: window('stale'), monthly: window('expired', { resets_at: at(-HOUR) }) }, { state: 'partly_stale', message: 'Some quota windows have reset or are out of date' }, health('stale'))
    const result = providerHealth(item, NOW)
    expect(result).toMatchObject({ level: 'degraded', title: 'Partly out of date', critical: null })
    expect(result.windows.map(({ title }) => title)).toEqual(['Weekly Usage Limit', 'Monthly Usage Limit'])
  })

  it('awaits a refresh when every window expired, and recovers with a new reading', () => {
    const past = { resets_at: at(-HOUR) }
    const reset = t3({ session: window('expired', past) }, { state: 'expired', message: 'Reset' }, health('stale'))
    expect(providerHealth(reset, NOW)).toMatchObject({ level: 'degraded', title: 'Awaiting refresh', critical: null })
    expect(quotaDisplay(reset, NOW).sections[0]).toMatchObject({ status: 'expired', retained: true, remainingLabel: '60% left', bar: 60 })
    const fresh = providerHealth(t3({ session: window('current') }), NOW)
    expect(fresh.level).toBe('live')
    // Without a last known value nothing is left to show.
    const empty = t3({ session: window('expired', { ...past, last_used_percent: null }) }, { state: 'expired', message: 'Reset' }, health('stale'))
    expect(providerHealth(empty, NOW).level).toBe('unavailable')
    expect(quotaDisplay(empty, NOW).sections[0]).toMatchObject({ retained: false, remainingLabel: 'Unavailable', bar: null })
  })

  it.each([['disconnected', 'error'], ['account_changed', 'error'], ['unconfirmed', 'error'], ['offline', 'stale']])('keeps the action for %s visible, with or without a reading', (state, status) => {
    const view = { state, message: 'Do something', needs_action: true }
    expect(providerHealth(t3({ session: window('stale') }, view, health(status)), NOW)).toMatchObject({ level: 'degraded', critical: 'Do something' })
    expect(providerHealth(t3({}, view, health(status)), NOW)).toMatchObject({ level: 'unavailable', critical: 'Do something' })
  })

  it('does not raise a warning for an outage that repairs itself', () => {
    const result = providerHealth(t3({ session: window('stale') }, { state: 'offline', message: 'Not connected' }, health('stale')), NOW)
    expect(result).toMatchObject({ level: 'degraded', title: 'Offline', problem: 'Not connected', critical: null })
  })

  it('covers Claude quota imported from T3 Code, with its model windows', () => {
    const item = t3({ five_hour: window('current'), weekly: window('current'), seven_day_opus: window('current', { fresh_until: at(2 * MINUTE) }) })
    item.config.provider = 'claude_code'
    item.latest.metrics = ['five_hour', 'weekly', 'seven_day_opus'].flatMap((name) => [metric(`${name}_used_percent`, 40, '%'), metric(`${name}_reset_at`, at(3 * HOUR))])
    item.alerts = [{ metric: 'seven_day_opus_used_percent', alert_state: 'warning' }]
    expect(providerHealth(item, NOW)).toMatchObject({ level: 'live', steady: false, title: 'Live', windows: [] })
    expect(quotaDisplay(item, NOW).metrics).toEqual([])
    expect(currentAlerts(item, NOW).state).toBe('warning')
    expect(currentQuotaWindows(item, [], NOW).map(({ label, used_pct }) => [label, used_pct])).toEqual([['5-Hour Usage Limit', 40], ['Weekly Usage Limit', 40], ['Weekly Usage Limit · Opus', 40]])

    const later = NOW + 3 * MINUTE
    const result = providerHealth(item, later)
    expect(result).toMatchObject({ level: 'degraded', title: 'Partly out of date' })
    expect(result.windows).toEqual([{ title: 'Weekly Usage Limit · Opus', note: 'Out of date, last changed or reported 13 minutes ago' }])
    expect(currentAlerts(item, later).state).toBe('normal')
    expect(providerHealth(item, NOW + 3 * HOUR)).toMatchObject({ level: 'degraded', title: 'Awaiting refresh' })
    expect(currentQuotaWindows(item, [], NOW + 3 * HOUR).map(({ used_pct, pace }) => [used_pct, pace])).toEqual([[null, null], [null, null], [null, null]])
  })

  // Skulldorom/usage-dashboard#317: a window listed without a value is missing.
  it.each([['current', 'degraded'], ['stale', 'unavailable']])('never shows a %s window without a value as live or reset', (status) => {
    const item = t3({ session: window(status) })
    item.latest.metrics = [metric('session_remaining_percent', null, '%'), metric('session_reset_at', at(3 * HOUR))]
    const [section] = quotaDisplay(item, NOW).sections
    expect(section).toMatchObject({ status: 'missing', remainingLabel: 'Unavailable', usedPercent: null })
    expect(section.retained).toBeFalsy()
    const result = providerHealth(item, NOW)
    expect(result.level).not.toBe('live')
    expect(result).toMatchObject({ level: 'unavailable', title: 'No usable data' })
  })

  it('calls a listed window without metrics missing, not reset, until T3 Code says it reset', () => {
    const item = t3({ session: window('current'), weekly: window('current') })
    item.latest.metrics = item.latest.metrics.filter(({ label }) => !label.startsWith('weekly_'))
    expect(quotaDisplay(item, NOW).sections.map(({ key, status }) => [key, status])).toEqual([['session', 'current'], ['weekly', 'missing']])
    expect(providerHealth(item, NOW)).toMatchObject({ level: 'degraded', title: 'Incomplete' })
  })

  it('calls a Claude window listed without a value missing, so the card is not live', () => {
    const item = t3({ five_hour: window('current'), weekly: window('current') })
    item.config.provider = 'claude_code'
    item.latest.metrics = [metric('five_hour_used_percent', 40, '%'), metric('five_hour_reset_at', at(3 * HOUR))]
    expect(quotaDisplay(item, NOW).sections.map(({ status }) => status)).toEqual(['current', 'missing'])
    expect(providerHealth(item, NOW).level).toBe('degraded')
  })

  it('is not live without the source details', () => {
    const item = t3({ session: window('current') })
    item.latest.raw = {}
    expect(providerHealth(item, NOW).level).not.toBe('live')
  })
})

describe('Claude Code collector', () => {
  const window = (status, extra = {}) => ({ status, resets_at: at(3 * HOUR), last_changed_at: at(-10 * MINUTE), fresh_until: at(20 * MINUTE), conflict: null, ...extra })
  const missing = { status: 'unavailable', resets_at: null, last_changed_at: null, fresh_until: null, conflict: null }
  function claude(state, windows, { view = {}, status = 'healthy' } = {}) {
    const metrics = Object.entries(windows).filter(([, entry]) => !['expired', 'unavailable'].includes(entry.status))
      .flatMap(([name, entry]) => [metric(`${name}_used_percent`, 100, '%'), metric(`${name}_reset_at`, entry.resets_at)])
    return {
      config: { id: 3, provider: 'claude_code', source: 'direct', is_enabled: true },
      latest: { status: 'healthy', metrics, raw: { collector: { state, message: null, uncertain: false, windows, last_heartbeat_at: at(-MINUTE), last_payload_at: at(-9 * MINUTE), ...view } } },
      health: health(status, status === 'healthy' ? { fresh_until: at(14 * MINUTE) } : {}),
    }
  }

  it('is live while every reported window changed recently', () => {
    const result = providerHealth(claude('connected', { five_hour: window('recently_changed'), weekly: missing }), NOW)
    expect(result.level).toBe('live')
    expect(fact(result, 'Collector last seen')).toBeTruthy()
    expect(fact(result, 'Last Claude Code report')).toBeTruthy()
    expect(fact(result, 'Weekly quota last changed')).toBe('Never')
    expect(result.windows).toEqual([{ title: 'Weekly Usage Limit', note: 'Not reported' }])
  })

  it('neither warns about a normal pause nor takes a heartbeat for fresh quota', () => {
    const item = claude('last_known', { five_hour: window('recently_changed'), weekly: window('last_known') }, { view: { connection: 'connected' } })
    const active = providerHealth(item, NOW)
    expect(active).toMatchObject({ level: 'live', steady: true, title: 'Unchanged', problem: null })
    item.latest.raw.collector.last_payload_at = at(-2 * HOUR)
    const idle = providerHealth(item, NOW)
    expect(idle).toMatchObject({ level: 'live', steady: true, title: 'Idle', problem: null })
    expect(idle.guidance).toContain('does not prove that the quota is current')
    expect(fact(idle, 'Collector')).toBe('Connected')
    expect(fact(idle, 'Last Claude Code report')).not.toBe(fact(idle, 'Weekly quota last changed'))
    expect(idle.windows).toEqual([{ title: 'Weekly Usage Limit', note: 'No recent change, last changed 10 minutes ago' }])
  })

  it('goes from live to idle to stale on an open page, and back with a new value', () => {
    const item = claude('connected', { five_hour: window('recently_changed', { resets_at: at(20 * HOUR) }) })
    item.health.fresh_until = at(350 * MINUTE)
    expect(providerHealth(item, NOW)).toMatchObject({ level: 'live', steady: false, title: 'Live' })
    expect(providerHealth(item, NOW + 21 * MINUTE)).toMatchObject({ level: 'live', steady: true, title: 'Idle' })
    expect(providerHealth(item, NOW + 351 * MINUTE)).toMatchObject({ level: 'degraded', steady: false, title: 'Stale' })
    expect(providerHealth(claude('connected', { five_hour: window('recently_changed') }), NOW).steady).toBe(false)
  })

  it('warns when the newest report could not be fully used', () => {
    const item = claude('connected', { five_hour: window('recently_changed') }, { view: { incomplete: true, message: 'Not fully used' } })
    expect(providerHealth(item, NOW)).toMatchObject({ level: 'degraded', title: 'Incomplete', problem: 'Not fully used' })
  })

  it('stops being live when the collector goes silent on an open page', () => {
    const item = claude('connected', { five_hour: window('recently_changed') })
    expect(providerHealth(item, NOW + 13 * MINUTE).level).toBe('live')
    expect(providerHealth(item, NOW + 15 * MINUTE).level).toBe('degraded')
  })

  it('is never live with conflicting readings', () => {
    const conflict = { used_percent: 20, reported_at: at(-MINUTE) }
    const result = providerHealth(claude('connected', { five_hour: window('recently_changed', { conflict }) }, { view: { uncertain: true, message: 'Conflicting readings; showing the highest' } }), NOW)
    expect(result).toMatchObject({ level: 'degraded', title: 'Uncertain' })
    expect(result.windows[0].note).toContain('Conflicting reports')
  })

  it.each([
    ['collector_offline', 'stale', null], ['partly_stale', 'stale', null], ['stale', 'stale', null],
    ['disconnected', 'error', 'Explained'], ['invalid_data', 'error', 'Explained'],
  ])('keeps an open window usable in state %s', (state, status, critical) => {
    expect(providerHealth(claude(state, { five_hour: window('stale') }, { status, view: { message: 'Explained' } }), NOW)).toMatchObject({ level: 'degraded', problem: 'Explained', critical })
  })

  it.each([['awaiting_collector', 'never_connected'], ['awaiting_data', 'never_connected'], ['expired', 'stale']])('has no usable reading in state %s', (state, status) => {
    const windows = { five_hour: state === 'expired' ? window('expired', { resets_at: at(-MINUTE) }) : missing, weekly: missing }
    expect(providerHealth(claude(state, windows, { status, view: { message: 'Explained' } }), NOW)).toMatchObject({ level: 'unavailable', problem: 'Explained', critical: null })
  })
})

describe('quota bars show remaining capacity', () => {
  const bars = (provider, metrics) => quotaDisplay(direct(provider, metrics), NOW).sections.map((section) => section.bar ?? null)

  it('fills Claude Code by the remaining share', () => {
    expect(bars('claude_code', [metric('five_hour_used_percent', 22, '%'), metric('weekly_used_percent', 53, '%')])).toEqual([78, 47])
  })

  it('keeps Codex on its remaining values', () => {
    expect(bars('codex', [metric('session_remaining_percent', 2, '%'), metric('weekly_remaining_percent', 53, '%')])).toEqual([2, 53])
  })

  it('fills OpenCode Go and MiniMax by the remaining share, empty when over the limit', () => {
    expect(bars('opencode-go', [metric('five_hour_used_percent', 40, '%'), metric('weekly_used_percent', 75, '%'), metric('monthly_used_percent', 104, '%')])).toEqual([60, 25, 0])
    expect(bars('minimax', [metric('five_hour_used_percent', 10, '%'), metric('weekly_used_percent', 0, '%')])).toEqual([90, 100])
  })

  it('fills the OpenCode Go USD fallback by the share of the limit left', () => {
    expect(bars('opencode-go', [metric('monthly_remaining', 15, 'USD'), metric('monthly_limit', 60, 'USD')])).toEqual([25])
  })
})

describe('last known values of reset windows', () => {
  const alert = (name, state) => ({ metric: name, value: 3, unit: '%', alert_state: state })
  const reset = at(MINUTE)
  const later = NOW + 2 * MINUTE
  const codexAt = (remaining, extra = {}) => direct('codex', [
    metric('session_remaining_percent', remaining, '%'), metric('session_reset_at', reset),
    metric('weekly_remaining_percent', 70, '%'), metric('weekly_reset_at', at(48 * HOUR)),
  ], extra)

  it.each([
    ['codex', [metric('session_remaining_percent', 0, '%'), metric('session_reset_at', reset)], '0% left', 0],
    ['codex', [metric('session_remaining_percent', 100, '%'), metric('session_reset_at', reset)], '100% left', 100],
    ['minimax', [metric('five_hour_used_percent', 0, '%'), metric('five_hour_reset_at', reset)], '100% left', 100],
    ['opencode-go', [metric('five_hour_used_percent', 100, '%'), metric('five_hour_reset_at', reset)], '0% left', 0],
  ])('keeps a valid %s reading at either end as a value', (provider, metrics, label, bar) => {
    const [section] = quotaDisplay(direct(provider, metrics), later).sections
    expect(section).toMatchObject({ status: 'expired', retained: true, remainingLabel: label, bar, usedPercent: null, remaining: null, resetAt: null, pace: expect.objectContaining({ reason: 'expired' }) })
  })

  it('says unavailable for a reset window that had no value', () => {
    const item = direct('codex', [metric('session_remaining_percent', null, '%'), metric('session_reset_at', reset)])
    expect(quotaDisplay(item, later).sections[0]).toMatchObject({ status: 'expired', retained: false, remainingLabel: 'Unavailable', bar: null })
    expect(providerHealth(item, later).level).toBe('unavailable')
  })

  it('keeps each window on its own: a current sibling stays live and paced', () => {
    const { sections } = quotaDisplay(codexAt(40), later)
    expect(sections.map(({ key, status, retained, remainingLabel }) => [key, status, Boolean(retained), remainingLabel]))
      .toEqual([['session', 'expired', true, '40% left'], ['weekly', 'current', false, '70% left']])
    expect(sections[1].pace.reason).not.toBe('expired')
  })

  it('never alerts, paces or counts in summaries with a last known value', () => {
    const item = codexAt(3, { alerts: [alert('session_remaining_percent', 'critical')] })
    expect(currentAlerts(item, NOW).state).toBe('critical')
    expect(currentAlerts(item, later)).toMatchObject({ state: 'normal', historical: [expect.objectContaining({ metric: 'session_remaining_percent' })] })
    const [session] = currentQuotaWindows(item, [], later)
    expect(session).toMatchObject({ used_pct: null, remaining_pct: null, pace: null, reset_at: null, is_expired: true, last_known: { bar: 3, label: '3% left' } })
    expect(overallUsageGroups([item], later).percent.metrics.map(({ label }) => label)).not.toContain('session remaining percent')
  })

  it('is replaced by a fresh reading at once', () => {
    const fresh = codexAt(90)
    fresh.latest.metrics[1].value = at(5 * HOUR)
    fresh.latest.checked_at = at(2 * MINUTE)
    expect(quotaDisplay(fresh, later).sections[0]).toMatchObject({ status: 'current', remainingLabel: '90% left', usedPercent: 10 })
    expect(quotaDisplay(fresh, later).sections[0].retained).toBeUndefined()
  })

  describe('health precedence', () => {
    const allReset = (extra) => direct('codex', [metric('session_remaining_percent', 40, '%'), metric('session_reset_at', reset)], extra)

    it('is yellow while simply awaiting the reading after a reset', () => {
      expect(providerHealth(allReset(), later)).toMatchObject({ level: 'degraded', title: 'Awaiting refresh', critical: null, problem: null })
    })

    it('stays red for a failing refresh, a credential problem or a disabled provider', () => {
      const failing = allReset({ health: health('stale', { latest_error: 'Provider request timed out', latest_error_details: { category: 'timeout' } }) })
      expect(providerHealth(failing, later).level).toBe('unavailable')
      const auth = allReset({ health: health('stale', { latest_error: 'Unauthorized', latest_error_details: { category: 'authentication', message: 'Unauthorized' } }) })
      expect(providerHealth(auth, later)).toMatchObject({ level: 'unavailable', critical: expect.any(String) })
      const disabled = allReset()
      disabled.config.is_enabled = false
      expect(providerHealth(disabled, later).level).toBe('unavailable')
      const expiredHealth = allReset({ health: health('error') })
      expect(providerHealth(expiredHealth, later).level).toBe('unavailable')
    })

    const t3Item = (state, extra = {}) => ({
      config: { id: 4, provider: 'codex', source: 't3_code', is_enabled: true },
      latest: { status: 'expired', metrics: [], raw: { t3_code: { state, message: 'Reset', windows: { session: { status: 'expired', last_used_percent: 25, resets_at: at(-HOUR), observed_at: at(-2 * HOUR) } }, ...extra } } },
      health: health('stale'),
    })

    it.each(['expired', 'stale', 'partly_stale'])('is yellow for T3 Code in the %s state', (state) => {
      expect(providerHealth(t3Item(state), NOW)).toMatchObject({ level: 'degraded', title: 'Awaiting refresh' })
      expect(quotaDisplay(t3Item(state), NOW).sections[0]).toMatchObject({ retained: true, remainingLabel: '75% left' })
    })

    it.each(['offline', 'paused', 'failed', 'unavailable'])('stays red for T3 Code when it is %s, with the value still shown', (state) => {
      expect(providerHealth(t3Item(state), NOW).level).toBe('unavailable')
      expect(quotaDisplay(t3Item(state), NOW).sections[0].retained).toBe(true)
    })

    it.each(['account_changed', 'unconfirmed', 'disconnected'])('shows no last known value from another or unconfirmed T3 Code account (%s)', (state) => {
      const item = t3Item(state, { needs_action: true })
      expect(quotaDisplay(item, NOW).sections[0]).toMatchObject({ retained: false, remainingLabel: 'Unavailable', bar: null })
      expect(providerHealth(item, NOW).level).toBe('unavailable')
    })

    it('never lets a last known value hide a missing window, a partial answer or a rejected report', () => {
      const mixed = direct('codex', [metric('session_remaining_percent', 40, '%'), metric('session_reset_at', reset), metric('weekly_remaining_percent', null, '%'), metric('weekly_reset_at', at(48 * HOUR))])
      expect(quotaDisplay(mixed, later).sections.map(({ status }) => status)).toEqual(['expired', 'missing'])
      expect(providerHealth(mixed, later)).toMatchObject({ level: 'unavailable', title: 'No usable data' })
      const partial = allReset({ health: health('healthy', { is_partial: true }) })
      expect(providerHealth(partial, later).level).toBe('unavailable')
      const rejected = direct('claude_code', [], { health: health('stale') })
      rejected.latest.raw = { collector: { state: 'expired', connection: 'connected', incomplete: true, windows: { five_hour: { status: 'expired', resets_at: at(-HOUR), last_used_percent: 10 } } } }
      expect(providerHealth(rejected, NOW).level).toBe('unavailable')
    })

    it.each([[undefined], ['not_a_state'], [42]])('shows no last known value from T3 Code without an established binding state (%s)', (state) => {
      const item = t3Item('expired')
      item.latest.raw.t3_code.state = state
      expect(quotaDisplay(item, NOW).sections[0]).toMatchObject({ retained: false, remainingLabel: 'Unavailable' })
      expect(providerHealth(item, NOW).level).toBe('unavailable')
    })

    it('shows no last known Claude value for a T3 Code source without its binding view', () => {
      const item = direct('claude_code', [metric('five_hour_used_percent', 30, '%'), metric('five_hour_reset_at', reset)])
      item.config.source = 't3_code'
      expect(quotaDisplay(item, later).sections[0]).toMatchObject({ status: 'expired', retained: false, remainingLabel: 'Unavailable' })
      item.config.source = 'direct'
      expect(quotaDisplay(item, later).sections[0]).toMatchObject({ retained: true, remainingLabel: '70% left' })
    })

    it('stays red for a collector that went offline', () => {
      const item = direct('claude_code', [], { health: health('stale') })
      item.latest.raw = { collector: { state: 'collector_offline', connection: 'offline', windows: { five_hour: { status: 'expired', resets_at: at(-HOUR), last_used_percent: 10 } } } }
      expect(quotaDisplay(item, NOW).sections[0]).toMatchObject({ retained: true, remainingLabel: '90% left' })
      expect(providerHealth(item, NOW).level).toBe('unavailable')
      item.latest.raw.collector = { state: 'expired', connection: 'connected', windows: item.latest.raw.collector.windows }
      expect(providerHealth(item, NOW)).toMatchObject({ level: 'degraded', title: 'Awaiting refresh' })
    })
  })
})
