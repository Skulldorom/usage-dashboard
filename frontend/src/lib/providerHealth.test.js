import { describe, expect, it } from 'vitest'
import { providerHealth, quotaDisplay } from './providerHealth.js'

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
    expect(providerHealth(item, NOW + 114 * MINUTE).level).toBe(metrics.some((entry) => entry.value === at(HOUR)) ? 'unavailable' : 'live')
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
    const item = direct('firecrawl', READINGS.firecrawl)
    item.latest.status = 'degraded'
    expect(providerHealth(item, NOW)).toMatchObject({ level: 'degraded', title: 'Incomplete' })
  })

  it('accepts whatever a custom endpoint was configured to report', () => {
    expect(providerHealth(direct('custom_http', [metric('available', false)]), NOW).level).toBe('live')
  })

  it('has nothing usable when a successful response held no usage', () => {
    const custom = direct('custom_http', [metric('Balance', null)])
    custom.latest.status = 'degraded'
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
    const result = providerHealth(item, later)
    expect(result).toMatchObject({ level: 'degraded', title: 'Partly out of date' })
    expect(result.windows).toEqual([{ title: '5 hour usage limit', note: 'Has reset; waiting for a new reading' }])
  })

  it('has nothing left once every window reset', () => {
    const item = codex()
    item.latest.metrics.push(metric('resource_groups', [{ model: 'general' }]), metric('reset_credits_available', 0))
    expect(providerHealth(item, NOW + 49 * HOUR).level).toBe('unavailable')
  })

  it('covers windows that have no section of their own', () => {
    const item = codex()
    item.latest.metrics.push(metric('review_session_remaining_percent', 10, '%'), metric('review_session_reset_at', at(MINUTE)))
    expect(providerHealth(item, NOW + 2 * MINUTE).windows).toEqual([{ title: 'Review session', note: 'Has reset; waiting for a new reading' }])
  })

  it('ignores a reset time that was already past when it was reported', () => {
    const item = codex()
    item.latest.metrics[1].value = at(-HOUR)
    expect(providerHealth(item, NOW).level).toBe('live')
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
    expect(result.windows.map(({ title }) => title)).toEqual(['Weekly usage limit', 'Monthly usage limit'])
  })

  it('is unavailable when every window expired, and recovers with a new reading', () => {
    const past = { resets_at: at(-HOUR) }
    expect(providerHealth(t3({ session: window('expired', past) }, { state: 'expired', message: 'Reset' }, health('stale')), NOW).level).toBe('unavailable')
    expect(providerHealth(t3({ session: window('current') }), NOW).level).toBe('live')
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
    expect(result.windows).toEqual([{ title: 'Weekly usage limit', note: 'Not reported' }])
  })

  it('does not take a heartbeat for fresh quota', () => {
    const item = claude('last_known', { five_hour: window('recently_changed'), weekly: window('last_known') })
    expect(providerHealth(item, NOW)).toMatchObject({ level: 'degraded', title: 'Last known quota' })
    const aging = claude('connected', { five_hour: window('recently_changed') })
    aging.health.fresh_until = at(2 * HOUR)
    expect(providerHealth(aging, NOW + 21 * MINUTE)).toMatchObject({ level: 'degraded', title: 'Last known' })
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
