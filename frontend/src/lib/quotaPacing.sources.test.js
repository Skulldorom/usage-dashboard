// The same pacing rules for every way quota reaches the dashboard: direct
// polling, the Claude Code collector and T3 Code imports.
import { describe, expect, it } from 'vitest'
import { currentQuotaWindows, providerHealth, quotaDisplay } from './providerHealth.js'

const NOW = Date.parse('2026-06-01T12:00:00Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const at = (offset) => new Date(NOW + offset).toISOString()
const metric = (label, value, unit = null) => ({ label, value, unit })

const healthy = (extra = {}) => ({ status: 'healthy', last_success_at: at(-5 * MINUTE), last_attempt_at: at(-5 * MINUTE), fresh_until: at(HOUR), consecutive_failures: 0, ...extra })

function codexDirect({ lengths = { session: { window_seconds: 18000 }, weekly: { window_seconds: 604800 } }, health = healthy(), latest = {}, ...extra } = {}) {
  return {
    config: { id: 1, provider: 'codex', source: 'direct', is_enabled: true, is_visible: true },
    latest: {
      status: 'healthy',
      metrics: [
        metric('session_remaining_percent', 38, '%'), metric('session_reset_at', at(2 * HOUR)),
        metric('weekly_remaining_percent', 71, '%'), metric('weekly_reset_at', at(4 * DAY)),
      ],
      raw: { quota_windows: lengths },
      error: null,
      checked_at: at(-5 * MINUTE),
      ...latest,
    },
    last_good: null,
    health,
    ...extra,
  }
}

const collectorWindow = (used, resetsIn, extra = {}) => ({ status: 'recently_changed', resets_at: at(resetsIn), last_used_percent: used, last_changed_at: at(-5 * MINUTE), fresh_until: at(25 * MINUTE), conflict: null, ...extra })

function claudeCollector({ five = collectorWindow(78, 3 * HOUR), weekly = collectorWindow(35, 2 * DAY), view = {}, health = healthy() } = {}) {
  return {
    config: { id: 2, provider: 'claude_code', source: 'direct', is_enabled: true, is_visible: true },
    latest: {
      status: 'healthy',
      metrics: [
        metric('five_hour_used_percent', five.last_used_percent, '%'), metric('five_hour_reset_at', five.resets_at),
        metric('weekly_used_percent', weekly.last_used_percent, '%'), metric('weekly_reset_at', weekly.resets_at),
      ],
      raw: { collector: { state: 'connected', connection: 'connected', uncertain: false, last_heartbeat_at: at(-MINUTE), last_payload_at: at(-5 * MINUTE), windows: { five_hour: five, weekly }, ...view } },
      error: null,
      checked_at: at(-5 * MINUTE),
    },
    last_good: null,
    health,
  }
}

const t3Window = (used, resetsIn, seconds, extra = {}) => ({ status: 'current', last_used_percent: used, resets_at: at(resetsIn), observed_at: at(-MINUTE), last_changed_at: at(-MINUTE), fresh_until: at(14 * MINUTE), window_seconds: seconds, ...extra })

function t3(provider, windows, view = {}) {
  const metrics = Object.entries(windows).flatMap(([name, window]) => [
    metric(`${name}_remaining_percent`, 100 - window.last_used_percent, '%'),
    ...(provider === 'claude_code' ? [metric(`${name}_used_percent`, window.last_used_percent, '%')] : []),
    metric(`${name}_reset_at`, window.resets_at),
  ])
  return {
    config: { id: 3, provider, source: 't3_code', is_enabled: true, is_visible: true },
    latest: { status: 'healthy', metrics, raw: { t3_code: { state: 'current', connection_name: 'home', observed_at: at(-MINUTE), imported_at: at(-MINUTE), windows, ...view } }, error: null, checked_at: at(-MINUTE) },
    last_good: null,
    health: healthy({ fresh_until: at(14 * MINUTE) }),
  }
}

const paces = (item, now = NOW) => Object.fromEntries(quotaDisplay(item, now).sections.map((section) => [section.key, section.pace]))

describe('direct Codex', () => {
  it('paces session and weekly windows independently with reported lengths', () => {
    const { session, weekly } = paces(codexDirect())
    expect(session).toMatchObject({ state: 'on_pace', elapsedPercent: 60, expectedRemainingPercent: 40, deltaPp: 2, durationSource: 'reported' })
    expect(weekly.state).toBe('under_pace')
    expect(weekly.expectedRemainingPercent).toBeCloseTo(400 / 7, 6)
  })

  it('does not guess a length from the window name', () => {
    const { session, weekly } = paces(codexDirect({ lengths: {} }))
    expect([session.state, session.reason, weekly.reason]).toEqual(['unavailable', 'unknown_duration', 'unknown_duration'])
    // The countdown is still known.
    expect(session.timeRemainingMs).toBe(2 * HOUR)
  })

  it('gives no live pace once the reading is stale, failed or unproven, but keeps the value', () => {
    for (const health of [healthy({ status: 'stale' }), healthy({ fresh_until: at(-MINUTE) }), healthy({ fresh_until: null }), healthy({ latest_error: 'boom' })]) {
      const item = codexDirect({ health })
      const { session } = paces(item)
      expect(session.reason).toBe('stale')
      expect(quotaDisplay(item, NOW).sections[0].bar).toBe(38)
    }
  })

  it('stops pacing an expired window at the reset, without a new reading', () => {
    const later = NOW + 2 * HOUR
    const { session, weekly } = paces(codexDirect({ health: healthy({ fresh_until: at(3 * HOUR) }) }), later)
    expect(session.reason).toBe('expired')
    expect(weekly.state).not.toBe('unavailable')
  })

  it('reaches its limit at 0% remaining', () => {
    const item = codexDirect({ latest: { metrics: [metric('session_remaining_percent', 0, '%'), metric('session_reset_at', at(30 * MINUTE))] } })
    expect(paces(item).session).toMatchObject({ state: 'limit_reached', timeRemainingMs: 30 * MINUTE })
  })

  it('uses the last good reading and its own lengths when the newest attempt failed', () => {
    const good = codexDirect().latest
    const item = codexDirect({ latest: { status: 'error', metrics: [], raw: {}, error: 'boom' }, last_good: good, health: healthy({ latest_error: 'boom' }) })
    // A failing provider shows the last good value but no live pace.
    expect(paces(item).session.reason).toBe('stale')
    expect(quotaDisplay(item, NOW).sections[0].bar).toBe(38)
  })
})

describe('Claude Code collector', () => {
  it('paces with the fixed 5-hour and weekly lengths', () => {
    const { five_hour: five, weekly } = paces(claudeCollector())
    expect(five).toMatchObject({ state: 'far_ahead_of_pace', elapsedPercent: 40, deltaPp: 38, durationSource: 'fixed' })
    expect(five.estimate).toMatchObject({ kind: 'linear_window_average', beforeReset: true })
    expect(weekly.state).toBe('under_pace')
  })

  it('keeps pacing an unchanged but connected reading', () => {
    expect(paces(claudeCollector({ five: collectorWindow(78, 3 * HOUR, { status: 'last_known' }) })).five_hour.state).toBe('far_ahead_of_pace')
  })

  it('does not pace conflicting, stale or offline readings', () => {
    expect(paces(claudeCollector({ five: collectorWindow(78, 3 * HOUR, { conflict: { used_percent: 70, reported_at: at(-MINUTE) } }) })).five_hour.reason).toBe('conflict')
    expect(paces(claudeCollector({ five: collectorWindow(78, 3 * HOUR, { status: 'stale' }) })).five_hour.reason).toBe('stale')
    expect(paces(claudeCollector({ view: { connection: 'offline' } })).five_hour.reason).toBe('stale')
  })

  it('has no pace for a window that was never reported', () => {
    const item = claudeCollector({ weekly: { status: 'unavailable', resets_at: null, last_used_percent: null, last_changed_at: null, fresh_until: null, conflict: null } })
    item.latest.metrics = item.latest.metrics.filter(({ label }) => !label.startsWith('weekly'))
    expect(paces(item).weekly.reason).toBe('missing')
  })
})

describe('T3 Code imports', () => {
  it('pace Claude Code exactly like the collector, keyed by provider, not source', () => {
    const imported = paces(t3('claude_code', { five_hour: t3Window(78, 3 * HOUR, 18000), weekly: t3Window(35, 2 * DAY, 604800) }))
    const collected = paces(claudeCollector())
    for (const key of ['five_hour', 'weekly']) {
      expect(imported[key].state).toBe(collected[key].state)
      expect(imported[key].deltaPp).toBeCloseTo(collected[key].deltaPp, 6)
    }
  })

  it('pace per-model weekly windows with the fixed weekly length', () => {
    const { seven_day_opus: opus } = paces(t3('claude_code', { five_hour: t3Window(10, 3 * HOUR, 18000), seven_day_opus: t3Window(90, 3 * DAY, null) }))
    expect(opus).toMatchObject({ state: 'far_ahead_of_pace', durationSource: 'fixed' })
  })

  it('pace Codex with the length T3 reports, and only that', () => {
    expect(paces(t3('codex', { session: t3Window(62, 2 * HOUR, 18000) })).session).toMatchObject({ state: 'on_pace', durationSource: 't3_code' })
    expect(paces(t3('codex', { session: t3Window(62, 2 * HOUR, null) })).session.reason).toBe('unknown_duration')
  })

  it('refuse a T3 length that contradicts the fixed Claude length', () => {
    expect(paces(t3('claude_code', { five_hour: t3Window(10, 3 * HOUR, 3600) })).five_hour.reason).toBe('conflicting_duration')
  })

  it('stop at stale windows and when the newest reading has a problem', () => {
    expect(paces(t3('codex', { session: t3Window(62, 2 * HOUR, 18000, { status: 'stale' }) })).session.reason).toBe('stale')
    // fresh_until passes while the page stays open.
    expect(paces(t3('codex', { session: t3Window(62, 2 * HOUR, 18000) }), NOW + 15 * MINUTE).session.reason).toBe('stale')
  })

  it('never pace OpenCode Go rolling windows', () => {
    const item = t3('opencode-go', { five_hour: t3Window(40, 3 * HOUR, 18000) })
    item.latest.metrics = [metric('five_hour_used_percent', 40, '%'), metric('five_hour_reset_at', at(3 * HOUR))]
    expect(paces(item).five_hour.reason).toBe('not_paced')
  })
})

describe('what pacing leaves alone', () => {
  it('has no pace for balances and plain metrics', () => {
    const item = { ...codexDirect(), config: { id: 9, provider: 'deepseek', source: 'direct', is_enabled: true }, latest: { status: 'healthy', metrics: [metric('total_balance', 12, 'USD')], raw: {}, checked_at: at(-MINUTE) } }
    expect(quotaDisplay(item, NOW).sections).toEqual([])
  })

  it('does not change health or alerts', () => {
    const plain = claudeCollector()
    const before = providerHealth(plain, NOW)
    expect(before.level).toBe('live')
    // Far ahead of pace is not a health problem.
    expect(paces(plain).five_hour.state).toBe('far_ahead_of_pace')
  })

  it('carries the card pace to the Usage page windows', () => {
    const rows = currentQuotaWindows(codexDirect(), [{ metric: 'session_remaining_percent', label: 'session' }], NOW)
    expect(rows.find((row) => row.metric === 'session_remaining_percent').pace).toMatchObject({ state: 'on_pace' })
    expect(currentQuotaWindows(codexDirect(), [], NOW + 2 * HOUR).find((row) => row.metric.startsWith('session')).pace).toBeNull()
  })
})

describe('the freshness contract behind live pacing', () => {
  const T3_UNRELIABLE = ['offline', 'paused', 'unconfirmed', 'account_changed', 'failed', 'unavailable', 'disconnected', 'awaiting', 'stale']

  it.each(T3_UNRELIABLE)('gives no live pace for a T3 binding that is %s', (state) => {
    // As the backend sends it: every window demoted to stale.
    const demoted = t3('claude_code', { five_hour: t3Window(78, 3 * HOUR, 18000, { status: 'stale' }) }, { state })
    expect(paces(demoted).five_hour.reason).toBe('stale')
    // And even if a window still said "current", the binding state decides.
    const undemoted = t3('claude_code', { five_hour: t3Window(78, 3 * HOUR, 18000) }, { state })
    expect(paces(undemoted).five_hour).toMatchObject({ state: 'unavailable', reason: 'stale' })
    expect(paces(t3('codex', { session: t3Window(62, 2 * HOUR, 18000) }, { state })).session.reason).toBe('stale')
  })

  it('keeps a current T3 window paced beside a stale or reset sibling', () => {
    const item = t3('claude_code', {
      five_hour: t3Window(78, 3 * HOUR, 18000),
      weekly: t3Window(35, 2 * DAY, 604800, { status: 'stale' }),
    }, { state: 'partly_stale' })
    item.health = { ...item.health, status: 'stale', fresh_until: null }
    expect(paces(item).five_hour.state).toBe('far_ahead_of_pace')
    expect(paces(item).weekly.reason).toBe('stale')
  })

  it('keeps a current collector window paced when its sibling has reset or aged', () => {
    for (const sibling of [
      collectorWindow(90, -10 * MINUTE, { status: 'expired' }),
      collectorWindow(90, 3 * HOUR, { status: 'stale', last_changed_at: at(-7 * HOUR) }),
    ]) {
      const item = claudeCollector({ five: sibling, view: { state: 'partly_stale', quota: 'partly_stale' }, health: healthy({ status: 'stale', fresh_until: null }) })
      if (sibling.status === 'expired') item.latest.metrics = item.latest.metrics.filter(({ label }) => !label.startsWith('five_hour'))
      const { five_hour: five, weekly } = paces(item)
      expect(five.state).toBe('unavailable')
      expect(weekly.state).toBe('under_pace')
      const rows = currentQuotaWindows(item, [], NOW)
      expect(rows.find((row) => row.metric.startsWith('weekly'))).toMatchObject({ is_stale: false, pace: { state: 'under_pace' } })
    }
  })

  it('stops pacing every collector window once its deadline passes on an open page', () => {
    const item = claudeCollector({ health: healthy({ fresh_until: at(10 * MINUTE) }) })
    const later = paces(item, NOW + 11 * MINUTE)
    expect([later.five_hour.reason, later.weekly.reason]).toEqual(['stale', 'stale'])
  })

  it('gives no live pace when the newest collector report was rejected', () => {
    expect(paces(claudeCollector({ view: { incomplete: true } })).five_hour.reason).toBe('stale')
  })

  it('gives no live pace while collection is switched off, for every source', () => {
    for (const item of [codexDirect(), claudeCollector(), t3('claude_code', { five_hour: t3Window(78, 3 * HOUR, 18000) })]) {
      item.config.is_enabled = false
      const pace = Object.values(paces(item))[0]
      expect(pace).toMatchObject({ state: 'unavailable', reason: 'disabled' })
    }
  })
})

describe('reported shares', () => {
  const withMetrics = (item, extra) => {
    item.latest.metrics = [...item.latest.metrics, ...extra]
    return item
  }

  it('reject used and remaining shares that disagree, without changing the bar', () => {
    const item = withMetrics(claudeCollector(), [metric('five_hour_remaining_percent', 60, '%')])
    const [five] = quotaDisplay(item, NOW).sections
    expect(five.bar).toBe(60)
    expect(five.pace).toMatchObject({ state: 'unavailable', reason: 'conflict' })
  })

  it('accept shares that agree within rounding', () => {
    const item = withMetrics(claudeCollector(), [metric('five_hour_remaining_percent', 22.4, '%')])
    expect(paces(item).five_hour.state).toBe('far_ahead_of_pace')
  })

  it('check values before they are clamped', () => {
    expect(paces(claudeCollector({ five: collectorWindow(-5, 3 * HOUR) })).five_hour.reason).toBe('malformed')
    const raw = codexDirect({ latest: { metrics: [metric('session_remaining_percent', 150, '%'), metric('session_reset_at', at(2 * HOUR))] } })
    expect(paces(raw).session.reason).toBe('malformed')
  })

  it('use what Codex sent when the adapter had to clamp it', () => {
    const negative = codexDirect({ lengths: { session: { window_seconds: 18000, reported_used_percent: -5 } } })
    negative.latest.metrics[0] = metric('session_remaining_percent', 100, '%')
    expect(paces(negative).session.reason).toBe('malformed')
    const over = codexDirect({ lengths: { session: { window_seconds: 18000, reported_used_percent: 150 } } })
    over.latest.metrics[0] = metric('session_remaining_percent', 0, '%')
    expect(paces(over).session).toMatchObject({ state: 'limit_reached', usedPercent: 150, overagePercent: 50 })
  })

  it('keep overage written as a negative remaining share', () => {
    expect(paces(t3('claude_code', { five_hour: t3Window(120, 3 * HOUR, 18000) })).five_hour).toMatchObject({ state: 'limit_reached', overagePercent: 20 })
  })
})

describe('observation age', () => {
  it('measures the estimate at the reading, so a reading that is not renewed never looks like slower use', () => {
    const item = claudeCollector({ five: collectorWindow(78, 3 * HOUR, { last_changed_at: at(-10 * MINUTE) }) })
    const first = paces(item).five_hour
    const later = paces(item, NOW + 20 * MINUTE).five_hour
    expect(first.estimate).not.toBeNull()
    expect(later.estimate).toEqual(first.estimate)
    expect(first).toMatchObject({ observedAt: NOW - 10 * MINUTE, observationKind: 'last_change' })
  })

  it('keeps the budget pace of an unchanged collector reading but drops its estimate', () => {
    const item = claudeCollector({ five: collectorWindow(50, 3 * HOUR, { status: 'last_known', last_changed_at: at(-90 * MINUTE) }) })
    expect(paces(item).five_hour).toMatchObject({
      state: 'ahead_of_pace',
      observationAgeMs: 90 * MINUTE,
      observationOld: true,
      estimate: null,
      estimateReason: 'old_reading',
    })
  })

  it('gives no estimate when the source has no measurement time, but keeps the budget pace', () => {
    const item = claudeCollector({ five: collectorWindow(78, 3 * HOUR, { last_changed_at: null }) })
    expect(paces(item).five_hour).toMatchObject({ state: 'far_ahead_of_pace', estimate: null, estimateReason: 'unknown_observation' })
  })

  it('times direct readings by their poll and T3 Code readings by T3', () => {
    expect(paces(codexDirect()).session).toMatchObject({ observedAt: NOW - 5 * MINUTE, observationKind: 'reading' })
    const t3Codex = t3('codex', { session: t3Window(62, 2 * HOUR, 18000, { observed_at: at(-3 * MINUTE) }) })
    expect(paces(t3Codex).session.observedAt).toBe(NOW - 3 * MINUTE)
  })
})
