// One reading of server timestamps for every quota path, in every time zone.
//
// The server writes UTC, sometimes without a zone (SQLite). Each case runs in
// UTC, Africa/Nairobi (+3), America/New_York (DST) and Asia/Kathmandu (+5:45),
// switched at runtime, and must give the same answer in all of them. Only
// display formatting may differ, and then only as the zone's own clock.
import process from 'node:process'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { claudeCodeLimitSections, conflictNote, conflictPercent } from './claudeCodeCollector.js'
import { currentAlerts, currentQuotaWindows, nextExpiry, providerHealth, quotaDisplay } from './providerHealth.js'
import { MAX_TIME_MS, computeQuotaPace, parseTimestamp } from './quotaPacing.js'
import { paceExplanation, paceSummary } from './quotaPacingFormat.js'
import { quotaConflictNote, quotaTooltipLabel } from './usageDashboardFormat.js'
import { formatRelativeReset, formatResetTime, resetWindowPrefixes, t3WindowStatus } from './usageFormat.js'
import { formatCalendarDate, formatLocalTime } from './analyticsFormat.js'

const ZONES = ['UTC', 'Africa/Nairobi', 'America/New_York', 'Asia/Kathmandu']
const NOW = Date.parse('2026-06-01T12:00:00Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const iso = (ms) => new Date(ms).toISOString()
// How SQLite-backed responses write UTC: no zone, "T" or a space.
const zoneless = (ms, separator = 'T') => iso(ms).replace('Z', '').replace('T', separator)
const metric = (label, value, unit = null) => ({ label, value, unit })

let originalZone
beforeAll(() => { originalZone = process.env.TZ })
afterAll(() => {
  if (originalZone === undefined) delete process.env.TZ
  else process.env.TZ = originalZone
})

// Runs `check` once per zone and returns the results, which must all be equal.
function inEveryZone(check) {
  return ZONES.map((zone) => {
    process.env.TZ = zone
    return check(zone)
  })
}
const same = (results) => expect(new Set(results.map((value) => JSON.stringify(value))).size).toBe(1)

describe('parseTimestamp', () => {
  it.each([
    ['2026-06-01T12:00:00Z', NOW],
    ['2026-06-01T12:00:00', NOW],
    ['2026-06-01 12:00:00', NOW],
    ['2026-06-01T12:00:00.000000', NOW],
    ['2026-06-01 12:00', NOW],
    ['2026-06-01t12:00:00z', NOW],
    ['  2026-06-01T12:00:00Z  ', NOW],
    ['2026-06-01T15:00:00+03:00', NOW],
    ['2026-06-01T17:45:00+05:45', NOW],
    ['2026-06-01T08:00:00-0400', NOW],
    ['2026-06-01T09:00:00-03', NOW],
    ['2026-06-01T12:00:00.250Z', NOW + 250],
    ['2026-06-01T12:00:00.123456789Z', NOW + 123],
    ['2026-06-01', Date.parse('2026-06-01T00:00:00Z')],
    ['2024-02-29T00:00:00Z', Date.parse('2024-02-29T00:00:00Z')],
    ['0050-01-01T00:00:00Z', -60589296000000],
    [NOW, NOW],
    [MAX_TIME_MS, MAX_TIME_MS],
    [-MAX_TIME_MS, -MAX_TIME_MS],
  ])('reads %j the same in every zone', (value, expected) => {
    same(inEveryZone(() => parseTimestamp(value)))
    expect(parseTimestamp(value)).toBe(expected)
  })

  it.each([
    null, undefined, '', ' ', 'garbage', '1', '12', 'Tuesday', '2026', '2026-06', '2026-6-1',
    '2026-02-30T00:00:00Z', '2025-02-29T00:00:00Z', '1900-02-29T00:00:00Z', '2026-13-01T00:00:00Z',
    '2026-06-01T24:00:00Z', '2026-06-01T12:60:00Z', '2026-06-01T12:00:60Z', '2026-06-01T12:00:00+24:00',
    '2026-06-01T12:00:00+05:60', '2026-06-01T12:00:00ZZ', '2026-06-01Z', '2026-06-01T12Z',
    'Mon, 01 Jun 2026 12:00:00 GMT', '+275760-09-14T00:00:00Z', '9999-12-31T23:59:59-23:59x',
    MAX_TIME_MS + 1, 1e300, Infinity, -Infinity, Number.NaN, true, false, {}, [], new Date(NOW),
  ])('rejects %j', (value) => {
    expect(parseTimestamp(value)).toBeNull()
  })
})

describe('reset and freshness boundaries in every zone', () => {
  const reset = NOW + 2 * HOUR

  it.each(['T', ' '])('ends a window exactly at its zoneless reset time (separator %j)', (separator) => {
    const metrics = [metric('session_remaining_percent', 40, '%'), metric('session_reset_at', zoneless(reset, separator))]
    same(inEveryZone(() => [
      resetWindowPrefixes(metrics, iso(NOW), reset - 1),
      resetWindowPrefixes(metrics, iso(NOW), reset),
      resetWindowPrefixes(metrics, zoneless(reset), reset + 1),
    ]))
    expect(resetWindowPrefixes(metrics, iso(NOW), reset - 1)).toEqual([])
    expect(resetWindowPrefixes(metrics, iso(NOW), reset)).toEqual(['session_'])
    // A reading taken at or after the reset describes the next window.
    expect(resetWindowPrefixes(metrics, zoneless(reset), reset + 1)).toEqual([])
  })

  it('ignores reset and reading times that cannot be read instead of treating them as zero', () => {
    for (const value of ['garbage', '2026-02-30T00:00:00', '+275760-09-14T00:00:00Z']) {
      expect(resetWindowPrefixes([metric('session_reset_at', value)], null, NOW)).toEqual([])
    }
    // A missing reading time is not "the epoch": a passed reset still counts.
    expect(resetWindowPrefixes([metric('session_reset_at', iso(NOW - 1))], null, NOW)).toEqual(['session_'])
    expect(resetWindowPrefixes([metric('session_reset_at', iso(NOW - 1))], 'garbage', NOW)).toEqual(['session_'])
  })

  it('ages a T3 window at its zoneless deadline and expires it at its reset', () => {
    const window = { status: 'current', resets_at: zoneless(reset), fresh_until: zoneless(NOW + 10 * MINUTE, ' ') }
    same(inEveryZone(() => [
      t3WindowStatus(window, NOW + 10 * MINUTE - 1),
      t3WindowStatus(window, NOW + 10 * MINUTE),
      t3WindowStatus(window, reset - 1),
      t3WindowStatus(window, reset),
    ]))
    expect(t3WindowStatus(window, NOW + 10 * MINUTE - 1)).toBe('current')
    expect(t3WindowStatus(window, NOW + 10 * MINUTE)).toBe('stale')
    expect(t3WindowStatus(window, reset - 1)).toBe('stale')
    expect(t3WindowStatus(window, reset)).toBe('expired')
  })

  it('keeps the server status when T3 times cannot be read or are missing', () => {
    for (const bad of [null, 'garbage', 1e16]) {
      expect(t3WindowStatus({ status: 'current', resets_at: bad, fresh_until: bad }, NOW)).toBe('current')
      expect(t3WindowStatus({ status: 'stale', resets_at: bad, fresh_until: bad }, NOW)).toBe('stale')
    }
    expect(t3WindowStatus(null, NOW)).toBeUndefined()
  })

  function direct(freshUntil) {
    return {
      config: { id: 1, provider: 'codex', source: 'direct', is_enabled: true, is_visible: true },
      latest: {
        status: 'healthy',
        metrics: [metric('session_remaining_percent', 60, '%'), metric('session_reset_at', zoneless(reset))],
        raw: { quota_windows: { session: { window_seconds: 18000 } } },
        checked_at: zoneless(NOW - 2 * HOUR, ' '),
      },
      health: { status: 'healthy', last_success_at: zoneless(NOW - 2 * HOUR), fresh_until: freshUntil, consecutive_failures: 0 },
    }
  }

  it('keeps a direct reading live until its zoneless freshness deadline, and not one moment longer', () => {
    const item = direct(zoneless(NOW))
    const results = inEveryZone(() => [providerHealth(item, NOW - 1).level, providerHealth(item, NOW).level, nextExpiry([item], NOW - 1)])
    same(results)
    expect(results[0]).toEqual(['live', 'degraded', NOW])
    expect(providerHealth(item, NOW).title).toBe('Stale')
  })

  it('never proves a direct reading current with a deadline it cannot read', () => {
    for (const freshUntil of [null, undefined, 'garbage', '2026-02-30T00:00:00', 1e16]) {
      const result = providerHealth(direct(freshUntil), NOW)
      expect(result.level).not.toBe('live')
      const [section] = quotaDisplay(direct(freshUntil), NOW).sections
      expect(section.pace.state).toBe('unavailable')
    }
  })

  it('ignores unreadable times when scheduling the next expiry', () => {
    const item = direct('garbage')
    item.latest.metrics.push(metric('weekly_reset_at', '+275760-09-14T00:00:00Z'))
    item.latest.raw.t3_code = { windows: { weekly: { resets_at: 'garbage', fresh_until: null }, broken: null } }
    expect(nextExpiry([item], NOW)).toBe(reset)
    expect(nextExpiry([direct(null)], reset)).toBeNull()
  })

  it('paces zoned and zoneless readings identically', () => {
    const input = (format) => ({ usedPercent: 30, resetAt: format(reset), observedAt: format(NOW - MINUTE), windowSeconds: 5 * 3600 })
    const results = inEveryZone(() => [computeQuotaPace(input(iso), NOW), computeQuotaPace(input(zoneless), NOW), computeQuotaPace(input((ms) => zoneless(ms, ' ')), NOW)])
    same(results)
    const [zoned, plain, spaced] = results[0]
    expect(plain).toEqual(zoned)
    expect(spaced).toEqual(zoned)
    expect(zoned).toMatchObject({ state: 'under_pace', resetAt: reset, timeRemainingMs: 2 * HOUR })
  })

  it('expires a pace exactly at the reset and refuses unrepresentable times', () => {
    const base = { usedPercent: 30, windowSeconds: 5 * 3600 }
    expect(computeQuotaPace({ ...base, resetAt: zoneless(reset) }, reset - 1).reason).not.toBe('expired')
    expect(computeQuotaPace({ ...base, resetAt: zoneless(reset) }, reset).reason).toBe('expired')
    expect(computeQuotaPace({ ...base, resetAt: 1e16 }, NOW).reason).toBe('invalid_reset')
    expect(computeQuotaPace({ ...base, resetAt: '+275760-09-14T00:00:00Z' }, NOW).reason).toBe('invalid_reset')
    expect(computeQuotaPace({ ...base, resetAt: reset, observedAt: 1e16 }, NOW).reason).toBe('malformed')
    // A full window keeps its fact without timing it.
    expect(computeQuotaPace({ ...base, usedPercent: 100, resetAt: 1e16 }, NOW)).toMatchObject({ state: 'limit_reached', resetAt: null })
  })
})

describe('local display of UTC instants', () => {
  // Local display is intended: the same instant in each zone's own clock.
  const local = (zone, ms, options) => new Intl.DateTimeFormat(undefined, { ...options, timeZone: zone }).format(new Date(ms))

  it('shows a zoneless reset as the local time of that UTC instant', () => {
    const reset = NOW + 2 * HOUR
    for (const zone of ZONES) {
      process.env.TZ = zone
      expect(formatResetTime(zoneless(reset), { includeDate: false })).toBe(local(zone, reset, { timeStyle: 'short' }))
      expect(formatResetTime(iso(reset))).toBe(local(zone, reset, { dateStyle: 'medium', timeStyle: 'short' }))
      expect(formatLocalTime(zoneless(reset, ' '))).toBe(new Date(reset).toLocaleString(undefined, { timeZone: zone }))
      expect(formatRelativeReset(zoneless(reset), NOW)).toBe('in 2h')
    }
  })

  it('counts down in real time across the New York DST change', () => {
    // 06:30 UTC is 01:30 EST; 07:30 UTC is 03:30 EDT. One hour passes, not two.
    const before = Date.parse('2026-03-08T06:30:00Z')
    const reset = '2026-03-08 07:30:00'
    const results = inEveryZone(() => formatRelativeReset(reset, before))
    same(results)
    expect(results[0]).toBe('in 1h')
    process.env.TZ = 'America/New_York'
    expect(formatResetTime(reset, { includeDate: false })).toBe(local('America/New_York', Date.parse('2026-03-08T07:30:00Z'), { timeStyle: 'short' }))
    // Fall back: 05:30 UTC is 01:30 EDT, 06:30 UTC is 01:30 EST again.
    expect(formatRelativeReset('2026-11-01T06:30:00', Date.parse('2026-11-01T05:30:00Z'))).toBe('in 1h')
  })

  it('shows a calendar date as that date in every zone', () => {
    for (const zone of ZONES) {
      process.env.TZ = zone
      expect(formatCalendarDate('2026-12-22')).toBe(new Date(Date.UTC(2026, 11, 22)).toLocaleDateString(undefined, { timeZone: 'UTC' }))
    }
  })

  it('shows nothing, rather than "Invalid Date" or a crash, for times that cannot be read', () => {
    for (const value of [null, 'garbage', '2026-02-30T00:00:00Z', 1e16, '+275760-09-14T00:00:00Z']) {
      expect(formatResetTime(value)).toBeNull()
      expect(formatRelativeReset(value, NOW)).toBeNull()
      expect(formatLocalTime(value)).toBeNull()
      expect(formatCalendarDate(value)).toBeNull()
    }
    expect(quotaTooltipLabel({ label: 'weekly', used_pct: 10, remaining_pct: 90, reset_at: 1e16 })).not.toMatch(/Resets|Invalid|NaN/)
  })
})

describe('pace wording with damaged estimates', () => {
  const timed = (estimate) => ({ ...computeQuotaPace({ usedPercent: 50, resetAt: NOW + HOUR, observedAt: NOW, windowSeconds: 5 * 3600 }, NOW), estimate })

  it.each([
    ['an exhaustion time a Date cannot hold', { beforeReset: true, exhaustsAt: 1e16, ratePercentPerHour: 12 }],
    ['an unreadable exhaustion time', { beforeReset: true, exhaustsAt: 'soon', ratePercentPerHour: 12 }],
    ['a rate that is not a number', { beforeReset: true, exhaustsAt: NOW + HOUR / 2, ratePercentPerHour: Number.NaN }],
    ['an infinite rate', { beforeReset: false, exhaustsAt: null, ratePercentPerHour: Infinity }],
  ])('offers no estimate for %s', (_name, estimate) => {
    const pace = timed(estimate)
    const summary = paceSummary(pace, NOW)
    expect(summary.estimate).toBeNull()
    expect(summary.estimateGap).toMatch(/^No estimate/)
    const text = paceExplanation(pace, { remaining: 50, used: 50 }, NOW).join(' ')
    expect(text).not.toMatch(/NaN|Infinity|Invalid/)
  })

  it('still words a valid estimate as before', () => {
    const summary = paceSummary(timed({ beforeReset: true, exhaustsAt: NOW + HOUR / 2, ratePercentPerHour: 12 }), NOW)
    expect(summary.estimate.short).toMatch(/^Est\. empty /)
    expect(summary.estimateGap).toBeNull()
  })

  it('leaves out the reset clock when the reset cannot be formatted', () => {
    const pace = { ...timed(null), resetAt: 1e16 }
    expect(() => paceExplanation(pace, { remaining: 50 }, NOW)).not.toThrow()
    expect(paceExplanation(pace, { remaining: 50 }, NOW).join(' ')).not.toMatch(/Resets in/)
  })
})

describe('malformed collector conflicts', () => {
  const at = (offset) => iso(NOW + offset)
  const window = (used, extra = {}) => ({ status: 'recently_changed', resets_at: at(3 * HOUR), last_used_percent: used, last_changed_at: at(-5 * MINUTE), fresh_until: at(25 * MINUTE), conflict: null, ...extra })
  function collector(fiveExtra, weeklyExtra = {}) {
    const five = window(40, fiveExtra)
    const weekly = window(20, { resets_at: at(2 * DAY), ...weeklyExtra })
    return {
      config: { id: 2, provider: 'claude_code', source: 'direct', is_enabled: true, is_visible: true },
      latest: {
        status: 'healthy',
        metrics: [
          metric('five_hour_used_percent', 40, '%'), metric('five_hour_reset_at', five.resets_at),
          metric('weekly_used_percent', 20, '%'), metric('weekly_reset_at', weekly.resets_at),
        ],
        raw: { collector: { state: 'connected', connection: 'connected', uncertain: true, last_heartbeat_at: at(-MINUTE), last_payload_at: at(-5 * MINUTE), windows: { five_hour: five, weekly } } },
        checked_at: at(-5 * MINUTE),
      },
      health: { status: 'healthy', last_success_at: at(-5 * MINUTE), fresh_until: at(20 * MINUTE), consecutive_failures: 0 },
      alerts: [{ metric: 'five_hour_used_percent', alert_state: 'warning', value: 40, unit: '%' }],
    }
  }

  it.each([
    [{}], [{ used_percent: null }], [{ used_percent: 'high' }], [{ used_percent: Number.NaN }],
    [{ used_percent: Infinity }], [{ used_percent: -5 }], [{ reported_at: 'yesterday' }], ['yes'], [1],
  ])('keeps %j uncertain without inventing a figure', (conflict) => {
    const item = collector({ conflict })
    const [five, weekly] = claudeCodeLimitSections(item.latest, NOW)
    expect(five.conflict).toBe('Uncertain: reports for this window disagree. The highest value is shown.')
    expect(conflictPercent(conflict)).toBeNull()

    const display = quotaDisplay(item, NOW)
    expect(display.sections[0].pace).toMatchObject({ state: 'unavailable', reason: 'conflict' })
    // The healthy sibling keeps its own reading and pace.
    expect(weekly).toMatchObject({ status: 'recently_changed', conflict: null, usedPercent: 20 })
    expect(display.sections[1].pace.state).not.toBe('unavailable')

    const health = providerHealth(item, NOW)
    expect(health.level).not.toBe('live')
    expect(health.windows).toEqual([{ title: '5-hour usage limit', note: 'Conflicting reports' }])
    expect(currentAlerts(item, NOW).state).toBe('warning')

    const [row] = currentQuotaWindows(item, [{ metric: 'five_hour_used_percent', label: '5h' }], NOW)
    expect(row).toMatchObject({ is_uncertain: true, conflicting_used_pct: null, used_pct: 40 })
    expect(quotaConflictNote(row)).toBe('Uncertain: reports for this window disagree. The highest value is shown.')
    expect(quotaTooltipLabel(row)).not.toMatch(/NaN/)
  })

  it('still quotes a usable conflicting figure', () => {
    const item = collector({ conflict: { used_percent: 55.56, reported_at: at(-MINUTE) } })
    expect(claudeCodeLimitSections(item.latest, NOW)[0].conflict).toBe('Uncertain: another report says 55.6% used. The highest value is shown.')
    const [row] = currentQuotaWindows(item, [{ metric: 'five_hour_used_percent', label: '5h' }], NOW)
    expect(row).toMatchObject({ is_uncertain: true, conflicting_used_pct: 55.56 })
    expect(conflictNote(null)).toBeNull()
  })

  it('reads a damaged window entry or reset time without failing its sibling', () => {
    const item = collector({ resets_at: '+275760-09-14T00:00:00Z' })
    item.latest.metrics[1] = metric('five_hour_reset_at', '+275760-09-14T00:00:00Z')
    const [five, weekly] = claudeCodeLimitSections(item.latest, NOW)
    expect(five).toMatchObject({ status: 'recently_changed', resetLabel: null, relativeLabel: null })
    expect(quotaDisplay(item, NOW).sections[0].pace.reason).toBe('invalid_reset')
    expect(weekly.resetLabel).toBeTruthy()

    item.latest.raw.collector.windows.five_hour = null
    expect(() => providerHealth(item, NOW)).not.toThrow()
    expect(claudeCodeLimitSections(item.latest, NOW)[1].status).toBe('recently_changed')
  })
})
