import { describe, expect, it } from 'vitest'
import {
  claudeCodeLimitSections,
  collectorCommands,
  collectorDownloadUrl,
  collectorNeedsHttps,
  collectorStateMeta,
  subscriptionCommitment,
} from './claudeCodeCollector.js'

const now = Date.parse('2030-01-01T00:00:00Z')
const snapshot = (used, resetAt, status = 'recent') => ({
  metrics: [
    { label: 'five_hour_used_percent', value: used },
    { label: 'five_hour_reset_at', value: resetAt },
  ],
  raw: { collector: { windows: { five_hour: { status, resets_at: resetAt } } } },
})

describe('claudeCodeLimitSections', () => {
  it('keeps a genuine zero and marks the missing window unavailable', () => {
    const [five, weekly] = claudeCodeLimitSections(snapshot(0, '2030-01-01T01:00:00Z'), now)
    expect(five).toMatchObject({ remaining: 100, remainingLabel: '0% used / 100% remaining', relativeLabel: 'in 1h' })
    expect(weekly).toMatchObject({ status: 'unavailable', remaining: null, remainingLabel: 'Unavailable', resetLabel: null })
  })

  it('withdraws a window that reset while the page was open', () => {
    const [five] = claudeCodeLimitSections(snapshot(95, '2029-12-31T23:59:00Z'), now)
    expect(five).toMatchObject({ status: 'expired', remaining: null, remainingLabel: 'Unavailable' })
    expect(five.note).toContain('has reset')
  })

  it('labels old values', () => {
    expect(claudeCodeLimitSections(snapshot(5, '2030-01-01T01:00:00Z', 'stale'), now)[0].note).toContain('Stale')
    expect(claudeCodeLimitSections(snapshot(5, '2030-01-01T01:00:00Z', 'last_known'), now)[0].note).toContain('Last known')
    expect(claudeCodeLimitSections(null, now).map((section) => section.status)).toEqual(['unavailable', 'unavailable'])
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
