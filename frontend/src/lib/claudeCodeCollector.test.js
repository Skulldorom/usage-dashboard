import { describe, expect, it } from 'vitest'
import {
  claudeCodeLimitSections,
  claudeCodeStatusLines,
  collectorCommands,
  collectorNotice,
  collectorDownloadUrl,
  collectorNeedsHttps,
  collectorStateMeta,
  subscriptionCommitment,
} from './claudeCodeCollector.js'

const now = Date.parse('2030-01-01T00:00:00Z')
const snapshot = (used, resetAt, status = 'recently_changed') => ({
  metrics: [
    { label: 'five_hour_used_percent', value: used },
    { label: 'five_hour_reset_at', value: resetAt },
  ],
  raw: { collector: { windows: { five_hour: { status, resets_at: resetAt } } } },
})

describe('claudeCodeLimitSections', () => {
  it('keeps a genuine zero and marks the missing window unavailable', () => {
    const [five, weekly] = claudeCodeLimitSections(snapshot(0, '2030-01-01T01:00:00Z'), now)
    expect(five).toMatchObject({ remaining: 100, remainingLabel: '100% left', relativeLabel: 'in 1h' })
    expect(weekly).toMatchObject({ status: 'unavailable', remaining: null, remainingLabel: 'Unavailable', resetLabel: null })
  })

  it('keeps only the last known value of a window that reset while the page was open', () => {
    const [five] = claudeCodeLimitSections(snapshot(95, '2029-12-31T23:59:00Z'), now)
    expect(five).toMatchObject({
      status: 'expired', retained: true, remaining: null, usedPercent: null, resetAt: null, resetLabel: null,
      remainingLabel: '5% left', bar: 5, note: 'Last known · Awaiting refresh',
    })
  })

  it.each([[0, '100% left', 100], [100, '0% left', 0]])('keeps a last known %s%% used from the server view once the metrics are gone', (used, label, bar) => {
    const expired = { metrics: [], raw: { collector: { windows: { five_hour: { status: 'expired', resets_at: '2029-12-31T23:00:00Z', last_used_percent: used } } } } }
    expect(claudeCodeLimitSections(expired, now)[0]).toMatchObject({ status: 'expired', retained: true, remainingLabel: label, bar })
  })

  it('says a reset window without any earlier value is unavailable', () => {
    const expired = { metrics: [], raw: { collector: { windows: { five_hour: { status: 'expired', resets_at: '2029-12-31T23:00:00Z', last_used_percent: null } } } } }
    const [five] = claudeCodeLimitSections(expired, now)
    expect(five).toMatchObject({ status: 'expired', retained: false, remainingLabel: 'Unavailable', bar: null })
    expect(five.note).toContain('has reset')
  })

  it.each(['account_changed', 'unconfirmed', 'disconnected'])('shows no last known value from T3 Code while the binding is %s', (state) => {
    const view = { state, windows: { five_hour: { status: 'expired', resets_at: '2029-12-31T23:00:00Z', last_used_percent: 40 } } }
    expect(claudeCodeLimitSections({ metrics: [], raw: { t3_code: view } }, now)[0]).toMatchObject({ retained: false, remainingLabel: 'Unavailable' })
    expect(claudeCodeLimitSections({ metrics: [], raw: { t3_code: { ...view, state: 'expired' } } }, now)[0]).toMatchObject({ retained: true, remainingLabel: '60% left' })
  })

  it('labels old values', () => {
    expect(claudeCodeLimitSections(snapshot(5, '2030-01-01T01:00:00Z', 'stale'), now)[0].note).toContain('Stale')
    expect(claudeCodeLimitSections(snapshot(5, '2030-01-01T01:00:00Z', 'last_known'), now)[0].note).toContain('Last known')
    expect(claudeCodeLimitSections(null, now).map((section) => section.status)).toEqual(['unavailable', 'unavailable'])
  })
})

describe('independent and uncertain windows', () => {
  const collector = {
    state: 'partly_stale',
    windows: {
      five_hour: { status: 'recently_changed', last_changed_at: '2030-01-01T00:00:00Z', conflict: { used_percent: 10 } },
      weekly: { status: 'stale', last_changed_at: '2029-12-30T00:00:00Z', conflict: null },
    },
  }
  const item = {
    metrics: ['five_hour', 'weekly'].flatMap((prefix) => [
      { label: `${prefix}_used_percent`, value: 80 },
      { label: `${prefix}_reset_at`, value: '2030-01-02T00:00:00Z' },
    ]),
    raw: { collector },
  }

  it('qualifies each window on its own', () => {
    const [five, weekly] = claudeCodeLimitSections(item, now)
    expect(five).toMatchObject({ note: null, remaining: 20 })
    expect(five.conflict).toContain('another report says 10% used')
    expect(weekly.note).toContain('Stale')
    expect(weekly.conflict).toBeNull()
    const lines = claudeCodeStatusLines(collector).filter((line) => line.label.endsWith('last changed'))
    expect(lines).toHaveLength(2)
    expect(lines[0].value).not.toBe(lines[1].value)
  })

  it('adds the server explanation only where it says more', () => {
    expect(collectorNotice({ state: 'partly_stale', message: 'Weekly quota has reset' })).toBe('Weekly quota has reset.')
    expect(collectorNotice({ state: 'awaiting_data', quota_reset_at: 'x', message: 'Quota was cleared' })).toBe('Quota was cleared.')
    expect(collectorNotice({ state: 'awaiting_data', message: 'Waiting' })).toBeNull()
  })

  it('stops calling a value recently changed once its time is up', () => {
    const now = Date.parse('2026-06-01T12:00:00Z')
    const item = {
      metrics: [{ label: 'five_hour_used_percent', value: 20 }],
      raw: { collector: { windows: { five_hour: { status: 'recently_changed', resets_at: '2026-06-01T15:00:00Z', fresh_until: '2026-06-01T12:10:00Z' } } } },
    }
    expect(claudeCodeLimitSections(item, now)[0].status).toBe('recently_changed')
    expect(claudeCodeLimitSections(item, now + 11 * 60_000)[0].status).toBe('last_known')
  })
})

describe('collector onboarding helpers', () => {
  it('pins the download to a release and falls back to main', () => {
    expect(collectorDownloadUrl('v2.1.0')).toContain('/v2.1.0/collector/claude-code/claude_code_collector.py')
    expect(collectorDownloadUrl('0.0.0-dev.abcdef1')).toContain('/main/')
    expect(collectorDownloadUrl(undefined)).toContain('/main/')
  })

  it('requires approval and a preview before installing', () => {
    const commands = collectorCommands({ dashboardUrl: 'https://usage.example.com', version: 'v2.1.0' })
    expect(commands.install.split('\n')[0]).toContain('--dry-run')
    expect(Object.values(commands).join('\n')).not.toMatch(/--yes|token|udc_/)
  })

  it('flags plain HTTP except for localhost', () => {
    expect(collectorNeedsHttps('http://192.168.1.2:8080')).toBe(true)
    expect(collectorNeedsHttps('http://localhost:8080')).toBe(false)
    expect(collectorNeedsHttps('https://usage.example.com')).toBe(false)
  })

  it('treats unknown states as waiting and hides a missing commitment', () => {
    expect(collectorStateMeta({ state: 'something-new' }).label).toBe('Waiting for the collector')
    expect(subscriptionCommitment({ pricing_model: 'payg', subscription_amount: 5 })).toBeNull()
    expect(subscriptionCommitment({ pricing_model: 'subscription', subscription_amount: null })).toBeNull()
  })
})
