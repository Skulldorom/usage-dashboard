import React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api.js'
import { ConnectionCard, ConnectionForm } from '../components/T3ConnectionsSection.jsx'
import { UsageCard } from '../pages/DashboardPage.jsx'
import { codexLimitSections } from './usageFormat.js'
import { connectionPayload, connectionProblem, connectionToForm, emptyConnectionForm, importTargets, syncNotice, tokenExpiry, withT3Windows } from './t3Code.js'

const text = (html) => html.replaceAll('<!-- -->', '').replaceAll(/<[^>]+>/g, ' ').replaceAll(/\s+/g, ' ')
const render = (component, props) => renderToString(React.createElement(component, props))
const FUTURE = '2099-01-01T00:00:00+00:00'
const PAST = '2020-01-01T00:00:00+00:00'

const connection = (extra = {}) => ({
  id: 1, revision: 7, name: 'home', base_url: 'https://t3.example.com', trusted_private: false,
  is_enabled: true, sync_interval_seconds: 60, stale_after_minutes: 15, status: 'connected', error_message: null,
  server_version: '0.1.17', failed_imports: 0, token_expires_at: FUTURE, last_success_at: PAST, accounts: [], bindings: [], ...extra,
})
const card = (extra) => render(ConnectionCard, { connection: connection(extra), configs: [{ id: 7, label: 'main' }] })

describe('connection form', () => {
  const valid = { ...emptyConnectionForm(), base_url: 'https://t3.example.com', token: ' secret ' }

  it('sends a token only when one was entered', () => {
    expect(connectionPayload(valid).token).toBe('secret')
    const form = connectionToForm(connection())
    expect(form.token).toBe('')
    expect(connectionPayload(form)).not.toHaveProperty('token')
    expect(connectionPayload(form)).not.toHaveProperty('status')
  })

  it('requires revision-bound consent to reuse the stored token at a new HTTPS origin', () => {
    const saved = connection()
    expect(connectionProblem(connectionToForm(saved), saved)).toBeNull()
    const moved = { ...connectionToForm(saved), base_url: 'https://other.example.com' }
    expect(connectionProblem(moved, saved)).toContain('Authorize')
    const confirmed = { ...moved, confirm_token_reuse: true }
    expect(connectionProblem(confirmed, saved)).toBeNull()
    expect(connectionPayload(confirmed, saved)).toMatchObject({
      base_url: moved.base_url, confirm_token_reuse: true, revision: 7,
    })
    expect(connectionPayload(confirmed, saved)).not.toHaveProperty('token')
    expect(connectionProblem({ ...confirmed, base_url: 'http://10.0.0.5', trusted_private: true }, saved)).toContain('cannot move to HTTP')
  })

  it('checks transport and limits before sending', () => {
    expect(connectionProblem(valid)).toBeNull()
    expect(connectionProblem({ ...valid, base_url: 'http://10.0.0.5:3773' })).toContain('trusted private')
    expect(connectionProblem({ ...valid, base_url: 'http://10.0.0.5:3773', trusted_private: true })).toBeNull()
    expect(connectionProblem({ ...valid, sync_interval_seconds: 5 })).toContain('30 to 3600')
    expect(connectionProblem({ ...valid, stale_after_minutes: '' })).toContain('5 to 1440')
  })

  it('states what the token can read', () => {
    const output = text(render(ConnectionForm, { form: valid, onChange: () => {} }))
    expect(output).toContain('can also read your threads')
    expect(output).toContain('--scope orchestration:read')
  })
})

describe('connection card', () => {
  const account = (extra) => ({ instance_id: 'codex', name: 'Codex', plan: 'Pro', hint: 'a•••@e•••', provider: 'codex', windows: ['session'], unsupported_reason: null, config_id: null, ...extra })

  it('explains why an account cannot be imported', () => {
    const html = card({ accounts: [account({ unsupported_reason: 'Not importable: policy' })] })
    expect(text(html)).toContain('Not importable: policy')
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Import/)
    expect(card({ accounts: [account()] })).not.toMatch(/<button[^>]*disabled[^>]*>Import/)
  })

  it('offers a bound account again only after an account change', () => {
    const binding = { config_id: 7, provider: 'codex', label: 'main', instance_id: 'codex', state: 'current', message: null, observed_at: PAST, possible_duplicates: [7] }
    const html = card({ accounts: [account()], bindings: [binding] })
    expect(html).not.toContain('>Import<')
    expect(text(html)).toContain('May be the same account as main')
    for (const state of ['account_changed', 'unconfirmed']) {
      expect(card({ accounts: [account()], bindings: [{ ...binding, state }] })).toContain('>Import<')
    }
  })

  it('reports a sync by its outcome instead of always as success', () => {
    const notice = (outcome, extra) => syncNotice({ outcome, failed_imports: 1, bindings: [{}, {}], error_message: null, ...extra })
    expect(notice('complete').severity).toBe('success')
    expect(notice('partial')).toEqual({ severity: 'warning', text: expect.stringContaining('1 of 2') })
    expect(notice('unconfirmed').severity).toBe('warning')
    expect(notice('failed', { error_message: 'Rejected.' })).toEqual({ severity: 'error', text: 'Rejected.' })
    expect(notice('failed').text).toBeTruthy()
  })

  it('offers every provider the backend may ask to switch', () => {
    const configs = [
      { id: 1, provider: 'opencode-go', source: 'direct' },
      { id: 2, provider: 'opencode-go', source: 't3_code' }, // its connection was removed
      { id: 3, provider: 'opencode-go', source: 't3_code' }, // fed by another connection
      { id: 4, provider: 'codex', source: 'direct' },
    ]
    const target = { instance_id: 'opencode', provider: 'opencode-go', config_id: null }
    const ids = (named) => importTargets(configs, target, connection(), new Set([3]), named).map((config) => config.id)
    expect(ids()).toEqual([1, 2])
    expect(ids([3])).toEqual([1, 2, 3])
  })

  it('separates a working connection from failed imports', () => {
    expect(text(card({ failed_imports: 1 }))).toContain('1 import(s) failed')
    expect(text(card())).not.toContain('import(s) failed')
  })

  it('has no way around the list of checked versions', () => {
    expect(text(render(ConnectionForm, { form: emptyConnectionForm(), onChange: () => {} }))).not.toMatch(/unaudited/i)
    expect(Object.keys(emptyConnectionForm())).not.toContain('allow_unaudited_version')
  })

  it('shows errors and an expiring token', () => {
    expect(text(card({ status: 'error', error_message: 'T3 Code rejected the token.' }))).toContain('T3 Code rejected the token.')
    const now = Date.parse('2030-01-01T00:00:00Z')
    expect(tokenExpiry({ token_expires_at: '2030-01-03T00:00:00Z' }, now).warning).toBe(true)
    expect(tokenExpiry({ token_expires_at: '2030-03-01T00:00:00Z' }, now).warning).toBe(false)
    expect(tokenExpiry({ token_expires_at: '2029-01-03T00:00:00Z' }, now).text).toContain('expired')
    expect(tokenExpiry({ token_expires_at: null })).toBeNull()
  })
})

describe('provider card', () => {
  const window = (status, resets_at = FUTURE) => ({ status, resets_at, last_used_percent: 40 })
  const item = (windows, metrics, extra = {}) => ({
    config: { id: 7, provider: 'codex', label: 'main', source: 't3_code' },
    latest: { status: 'healthy', summary: 'summary', metrics, raw: { t3_code: { state: 'current', message: null, connection_name: 'home', observed_at: PAST, imported_at: PAST, windows, ...extra } } },
    health: { status: 'healthy', is_stale: false }, alerts: [], alert_state: 'normal',
  })
  const metrics = [
    { label: 'session_remaining_percent', value: 60, unit: '%', maximum: 100 },
    { label: 'session_reset_at', value: FUTURE },
  ]

  it('names T3 Code as the source and keeps its times for the status details', () => {
    const output = text(render(UsageCard, { item: item({ session: window('current') }, metrics) }))
    expect(output).toContain('Via T3 Code')
    expect(output).toContain('60% left')
    expect(output).not.toContain('Imported')
  })

  it('renders standard and model-specific Claude quota without collector status', () => {
    const claude = item({
      five_hour: window('stale'),
      weekly: window('expired', PAST),
      seven_day_opus: window('current'),
    }, [
      { label: 'five_hour_used_percent', value: 25 },
      { label: 'five_hour_reset_at', value: FUTURE },
      { label: 'weekly_used_percent', value: 42 },
      { label: 'seven_day_opus_used_percent', value: 30 },
      { label: 'seven_day_opus_reset_at', value: FUTURE },
    ])
    Object.assign(claude.config, { provider: 'claude_code', pricing_model: 'subscription', subscription_amount: 100, billing_cadence: 'monthly' })
    const output = text(render(UsageCard, { item: claude }))
    expect(output).toContain('Claude Code')
    expect(output).toContain('75% left')
    expect(output).toContain('Stale: last known value.')
    // The reset weekly window keeps its last known 42% used, dimmed and labelled once.
    expect(output).toContain('Weekly Usage Limit 58% left Last known · Awaiting refresh')
    expect(output.match(/Last known · Awaiting refresh/g)).toHaveLength(1)
    expect(output).toContain('Weekly Usage Limit · Opus')
    expect(output).toContain('70% left')
    expect(output).toContain('Subscription commitment: 100.00 USD / month')
    expect(output).not.toContain('42%')
    expect(output).not.toContain('Waiting for the collector')
  })

  it('shows an absent Claude window as unavailable and renders each quota section once', () => {
    const claude = item({ five_hour: window('current') }, [{ label: 'five_hour_used_percent', value: 25 }])
    claude.config.provider = 'claude_code'
    const output = text(render(UsageCard, { item: claude }))
    expect(output).toContain('Weekly Usage Limit Unavailable')
    expect(output).toContain('T3 Code has no quota reading for this window yet.')
    expect(output.match(/75% left/g)).toHaveLength(1)
    expect(output).not.toContain('100% left')
  })

  it('leaves direct providers unlabelled', () => {
    const direct = item({}, metrics)
    direct.config.source = 'direct'
    direct.latest.raw = {}
    expect(text(render(UsageCard, { item: direct }))).not.toContain('T3 Code')
  })

  it('shows a stale value as stale without blaming a failed refresh', () => {
    const stale = item({ session: window('stale') }, metrics, { message: 'Stale: not updated recently' })
    stale.health = { status: 'stale', is_stale: true }
    const output = text(render(UsageCard, { item: stale }))
    expect(output).toContain('Stale: last known value.')
    expect(output).toContain('60% left')
    expect(output).not.toContain('latest refresh failed')
  })

  it('never shows a reset window as a current value, even when the page stayed open', () => {
    const view = { state: 'current', windows: { session: window('current', PAST), weekly: window('expired', PAST) } }
    const sections = withT3Windows(codexLimitSections(metrics), view)
    // Only the last known value is kept, with no share, reset time or pace input.
    expect(sections.map((section) => [section.key, section.status, section.retained, section.remaining, section.usedPercent, section.resetAt, section.remainingLabel])).toEqual([
      ['session', 'expired', true, null, null, null, '60% left'],
      ['weekly', 'expired', true, null, null, null, '60% left'],
    ])
    expect(text(render(UsageCard, { item: item(view.windows, metrics) }))).not.toMatch(/\d+% remaining/)
  })
})

describe('structured API errors', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('keeps the code next to a readable message', async () => {
    vi.stubGlobal('localStorage', { getItem: () => null })
    const body = JSON.stringify({ detail: { code: 'possible_duplicate', message: 'Same account?', config_ids: [3] } })
    vi.stubGlobal('fetch', async () => new Response(body, { status: 409, headers: { 'content-type': 'application/json' } }))
    await expect(api.importT3Account(1, {})).rejects.toMatchObject({ message: 'Same account?', code: 'possible_duplicate' })
  })
})
