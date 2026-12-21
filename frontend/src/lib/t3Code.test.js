import React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api.js'
import { ConnectionCard, ConnectionForm } from '../components/T3ConnectionsSection.jsx'
import { UsageCard } from '../pages/DashboardPage.jsx'
import { codexLimitSections } from './usageFormat.js'
import { connectionPayload, connectionProblem, connectionToForm, emptyConnectionForm, tokenExpiry, withT3Windows } from './t3Code.js'

const text = (html) => html.replaceAll('<!-- -->', '').replaceAll(/<[^>]+>/g, ' ').replaceAll(/\s+/g, ' ')
const render = (component, props) => renderToString(React.createElement(component, props))
const FUTURE = '2099-01-01T00:00:00+00:00'
const PAST = '2020-01-01T00:00:00+00:00'

const connection = (extra = {}) => ({
  id: 1, name: 'home', base_url: 'https://t3.example.com', trusted_private: false, allow_unaudited_version: false,
  is_enabled: true, sync_interval_seconds: 60, stale_after_minutes: 15, status: 'connected', error_message: null,
  server_version: '0.1.17', version_audited: true, token_expires_at: FUTURE, last_success_at: PAST, accounts: [], bindings: [], ...extra,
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

  it('asks for the token again when the address changes', () => {
    const saved = connection()
    expect(connectionProblem(connectionToForm(saved), saved)).toBeNull()
    expect(connectionProblem({ ...connectionToForm(saved), base_url: 'https://other.example.com' }, saved)).toContain('token again')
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
    expect(card({ accounts: [account()], bindings: [{ ...binding, state: 'account_changed' }] })).toContain('>Import<')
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
    latest: { status: 'healthy', summary: 'summary', metrics, raw: { t3_code: { message: null, connection_name: 'home', observed_at: PAST, imported_at: PAST, windows, ...extra } } },
    health: { status: 'healthy', is_stale: false }, alerts: [], alert_state: 'normal',
  })
  const metrics = [
    { label: 'session_remaining_percent', value: 60, unit: '%', maximum: 100 },
    { label: 'session_reset_at', value: FUTURE },
  ]

  it('names T3 Code as the source and separates both times', () => {
    const output = text(render(UsageCard, { item: item({ session: window('current') }, metrics) }))
    expect(output).toContain('Via T3 Code')
    expect(output).toContain('60% remaining')
    expect(output).toContain('Updated by T3 Code')
    expect(output).toContain('Imported')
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
    expect(output).toContain('60% remaining')
    expect(output).not.toContain('latest refresh failed')
  })

  it('never shows a reset window as a value, even when the page stayed open', () => {
    const view = { windows: { session: window('current', PAST), weekly: window('expired', PAST) } }
    const sections = withT3Windows(codexLimitSections(metrics), view)
    expect(sections.map((section) => [section.key, section.remaining, section.remainingLabel])).toEqual([
      ['session', null, 'Unavailable'],
      ['weekly', null, 'Unavailable'],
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
