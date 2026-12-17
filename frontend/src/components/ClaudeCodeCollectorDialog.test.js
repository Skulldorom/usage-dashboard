import React from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { CollectorSetup } from './ClaudeCodeCollectorDialog.jsx'
import { UsageCard } from '../pages/DashboardPage.jsx'

const TOKEN = 'udc_synthetic-credential-value'
const text = (html) => html.replaceAll('<!-- -->', '').replaceAll(/<[^>]+>/g, ' ').replaceAll(/\s+/g, ' ')

const setup = (props) => renderToString(React.createElement(CollectorSetup, {
  dashboardUrl: 'https://usage.example.com',
  version: 'v2.1.0',
  ...props,
}))

const info = (state, extra = {}) => ({
  token_prefix: 'udc_abcd1234',
  token_revoked_at: null,
  collector: { state, windows: {}, last_heartbeat_at: '2030-01-01T00:00:00+00:00', ...extra },
})

describe('CollectorSetup', () => {
  it('explains that no Claude login is needed and offers a credential first', () => {
    const output = text(setup({ info: { token_prefix: null, collector: { state: 'awaiting_collector' } } }))
    expect(output).toContain('No Claude login or Anthropic key is needed')
    expect(output).toContain('Generate credential')
    expect(output).toContain('Waiting for the collector')
  })

  it('separates collector connectivity from a received quota', () => {
    expect(text(setup({ info: info('awaiting_data') }))).toContain('Connected, waiting for quota')
    expect(text(setup({ info: info('connected') }))).toContain('Quota changed recently')
    expect(text(setup({ info: info('collector_offline') }))).toContain('Collector offline')
  })

  it('shows the credential once and never inside a command', () => {
    const html = setup({ info: info('awaiting_collector'), token: TOKEN })
    expect(html.split(TOKEN)).toHaveLength(2)
    for (const [, command] of html.matchAll(/<pre[^>]*>([\s\S]*?)<\/pre>/g)) expect(command).not.toContain('udc_')
    expect(text(html)).toContain('will not be shown again')
  })

  it('explains how to switch accounts safely', () => {
    const output = text(setup({ info: info('connected'), confirming: 'reset' }))
    expect(output).toContain('Close every Claude Code session on every connected machine')
    expect(output).toContain('Sessions that are already open are ignored afterwards')
  })

  it('asks before rotating, revoking or forgetting', () => {
    for (const [confirming, label] of [['rotate', 'stops working immediately'], ['revoke', 'can no longer deliver'], ['reset', 'Forget the current quota']]) {
      expect(text(setup({ info: info('connected'), confirming }))).toContain(label)
    }
  })
})

const reset = new Date(Date.now() + 2 * 3600 * 1000).toISOString()

function card({ metrics = [], collector = {}, health = { status: 'healthy', is_stale: false }, config = {} }) {
  const item = {
    config: {
      id: 1, provider: 'claude_code', label: 'main', pricing_model: 'subscription',
      subscription_amount: 100, subscription_currency: 'USD', billing_cadence: 'monthly', ...config,
    },
    latest: { id: 0, summary: 'summary', metrics, raw: { collector }, checked_at: reset },
    last_good: null, health, alerts: [], alert_state: 'normal',
  }
  return text(renderToString(React.createElement(UsageCard, { item, icon: null })))
}

describe('Claude Code usage card', () => {
  it('shows quota, reset, collector status and the commitment', () => {
    const output = card({
      metrics: [
        { label: 'five_hour_used_percent', value: 23.5, unit: '%' },
        { label: 'five_hour_remaining_percent', value: 76.5, unit: '%' },
        { label: 'five_hour_reset_at', value: reset },
      ],
      collector: { state: 'connected', windows: { five_hour: { status: 'recently_changed' }, weekly: { status: 'unavailable' } } },
    })
    expect(output).toContain('23.5% used / 76.5% remaining')
    expect(output).toMatch(/Resets .* · in 2h/)
    expect(output).toContain('Weekly usage limit Unavailable')
    expect(output).toContain('Quota changed recently')
    expect(output).not.toContain('Healthy')
    expect(output).toContain('Subscription commitment: 100.00 USD / month')
    expect(output).not.toContain('0% used')
  })

  it('never claims a failed refresh for stale quota', () => {
    const output = card({
      collector: { state: 'stale', message: 'Stale: no quota change reported recently', windows: {} },
      health: { status: 'stale', is_stale: true },
    })
    expect(output).toContain('Stale: no quota change')
    expect(output).not.toContain('latest refresh failed')
  })
})
