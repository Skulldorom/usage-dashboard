// Reset credits beside a card's links: which sources have them, and when a count
// is only the last known one.
import { describe, expect, it } from 'vitest'
import { currentAlerts, isResetCreditMetric, nextExpiry, resetCredits, resetCreditsLabel } from './providerHealth.js'
import { overallUsageGroups } from './usageFormat.js'

const NOW = Date.parse('2026-06-01T12:00:00Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const at = (offset) => new Date(NOW + offset).toISOString()
const metric = (label, value, unit = null) => ({ label, value, unit })
const healthy = (extra = {}) => ({ status: 'healthy', last_success_at: at(-5 * MINUTE), fresh_until: at(HOUR), consecutive_failures: 0, ...extra })

function direct(count, { health = healthy(), latest = {}, provider = 'codex' } = {}) {
  return {
    config: { id: 1, provider, source: 'direct', is_enabled: true, is_visible: true, label: '' },
    latest: {
      status: 'healthy',
      metrics: [metric('session_remaining_percent', 60, '%'), metric('session_reset_at', at(2 * HOUR)), ...(count === undefined ? [] : [metric('reset_credits_available', count)])],
      raw: {},
      checked_at: at(-5 * MINUTE),
      ...latest,
    },
    health,
  }
}

function imported(credits, { provider = 'codex', state = 'current' } = {}) {
  return {
    config: { id: 2, provider, source: 't3_code', is_enabled: true, is_visible: true, label: '' },
    latest: {
      status: 'healthy',
      metrics: credits ? [metric('reset_credits_available', credits.available, 'credits')] : [],
      raw: { t3_code: { state, windows: {}, reset_credits: credits } },
    },
    health: healthy(),
  }
}
const t3Credits = (available, extra = {}) => ({ available, status: 'current', observed_at: at(-MINUTE), fresh_until: at(14 * MINUTE), expires_at: null, ...extra })

describe('direct Codex', () => {
  it('shows a confirmed count, zero included, as current while the reading is', () => {
    expect(resetCredits(direct(2), NOW)).toEqual({ count: 2, current: true })
    expect(resetCredits(direct(0), NOW)).toEqual({ count: 0, current: true })
    expect(resetCreditsLabel({ count: 2, current: true })).toBe('Reset credits available: 2')
  })

  it('keeps the last known count of a failed, stale or switched-off reading, labelled as such', () => {
    const failing = direct(2, { health: healthy({ latest_error: 'Timed out', latest_error_details: { category: 'timeout' } }) })
    const stale = direct(2, { health: { status: 'stale', last_success_at: at(-3 * HOUR) } })
    const aged = direct(2, { health: healthy({ fresh_until: at(-1) }) })
    const off = { ...direct(2), config: { ...direct(2).config, is_enabled: false } }
    for (const item of [failing, stale, aged, off]) expect(resetCredits(item, NOW)).toEqual({ count: 2, current: false })
    expect(resetCreditsLabel(resetCredits(stale, NOW))).toBe('Reset credits available: 2 (last known)')
  })

  it.each([[undefined], [null], [-1], [1.5], [true], ['2'], [Number.NaN]])('shows nothing for %j', (value) => {
    expect(resetCredits(direct(value), NOW)).toBeNull()
  })
})

describe('T3 Code', () => {
  it.each(['codex', 'claude_code'])('shows the %s count of a live binding as current', (provider) => {
    expect(resetCredits(imported(t3Credits(3), { provider }), NOW)).toEqual({ count: 3, current: true })
    expect(resetCredits(imported(t3Credits(0), { provider }), NOW)).toEqual({ count: 0, current: true })
    // Ended or aged windows do not age the account's banked credits.
    expect(resetCredits(imported(t3Credits(3), { provider, state: 'expired' }), NOW)).toEqual({ count: 3, current: true })
  })

  it('demotes a count that the server, the clock or an expiry has made old', () => {
    expect(resetCredits(imported(t3Credits(3, { status: 'stale' })), NOW).current).toBe(false)
    expect(resetCredits(imported(t3Credits(3)), NOW + 14 * MINUTE).current).toBe(false)
    expect(resetCredits(imported(t3Credits(3, { expires_at: at(MINUTE) })), NOW + MINUTE).current).toBe(false)
    expect(resetCredits(imported(t3Credits(3, { expires_at: 'soon' })), NOW).current).toBe(false)
    expect(resetCredits(imported(t3Credits(3, { fresh_until: null })), NOW).current).toBe(false)
    for (const state of ['offline', 'paused', 'failed', 'unavailable']) {
      expect(resetCredits(imported(t3Credits(3), { state }), NOW)).toEqual({ count: 3, current: false })
    }
    expect(nextExpiry([imported(t3Credits(3, { fresh_until: at(20 * MINUTE), expires_at: at(5 * MINUTE) }))], NOW)).toBe(NOW + 5 * MINUTE)
  })

  it('shows nothing without a count the server could attribute', () => {
    expect(resetCredits(imported(null), NOW)).toBeNull()
    expect(resetCredits(imported(t3Credits(-1)), NOW)).toBeNull()
    expect(resetCredits(imported(t3Credits(2.5)), NOW)).toBeNull()
    // A direct-style metric on an imported card is not enough on its own.
    const item = imported(null)
    item.latest.metrics.push(metric('reset_credits_available', 4))
    expect(resetCredits(item, NOW)).toBeNull()
  })
})

describe('sources without reset credits', () => {
  it('never shows them for the collector or other providers', () => {
    const collector = direct(2, { provider: 'claude_code' })
    expect(resetCredits(collector, NOW)).toBeNull()
    expect(resetCredits(direct(2, { provider: 'custom_http' }), NOW)).toBeNull()
    expect(isResetCreditMetric('custom_http', 'reset_credits_available')).toBe(false)
    expect(isResetCreditMetric('codex', 'reset_credits_available')).toBe(true)
  })
})

describe('overview', () => {
  const entry = (item, now = NOW) => overallUsageGroups([item], now).units.metrics.find((row) => row.id.endsWith(':reset_credits_available'))

  it('labels an imported count that is no longer current as last known', () => {
    expect(entry(imported(t3Credits(3))).label).toBe('reset credits available')
    expect(entry(imported(t3Credits(3)), NOW + 15 * MINUTE).label).toBe('reset credits available (last known)')
    expect(entry(imported(t3Credits(3, { status: 'stale' }))).label).toBe('reset credits available (last known)')
    // A grant that expires while the page is open is last known, like on the card.
    const expiring = imported(t3Credits(3, { expires_at: at(MINUTE) }))
    expect(entry(expiring).label).toBe('reset credits available')
    expect(entry(expiring, NOW + MINUTE).label).toBe('reset credits available (last known)')
  })

  it('leaves out an imported count the server did not attribute, and keeps direct Codex as before', () => {
    const item = imported(null)
    item.latest.metrics.push(metric('reset_credits_available', 4))
    expect(entry(item)).toBeUndefined()
    expect(entry(direct(2))).toMatchObject({ label: 'reset credits available', numericValue: 2 })
  })
})

describe('alerts', () => {
  const alert = { metric: 'reset_credits_available', alert_state: 'warning' }
  const withAlert = (item) => ({ ...item, alerts: [alert] })

  it('keeps a threshold on a current imported count live, as the API does', () => {
    const { alerts, historical } = currentAlerts(withAlert(imported(t3Credits(2))), NOW)
    expect(alerts).toEqual([alert])
    expect(historical).toEqual([])
  })

  it('moves it to history once the imported count is only last known', () => {
    for (const [item, now] of [[imported(t3Credits(2, { status: 'stale' })), NOW], [imported(t3Credits(2)), NOW + 15 * MINUTE], [imported(t3Credits(2, { expires_at: at(MINUTE) })), NOW + MINUTE]]) {
      const { alerts, historical } = currentAlerts(withAlert(item), now)
      expect(alerts).toEqual([])
      expect(historical).toEqual([alert])
    }
  })
})
