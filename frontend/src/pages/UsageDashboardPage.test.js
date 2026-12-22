import React from 'react'
import { renderToString } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ProviderCard, QuotaWindow } from './UsageDashboardPage.jsx'

const row = {
  displayName: 'OpenAI Codex', billing: 'Subscription', quality: 'stale', cost: { value: null }, tokens: null, requests: null, pricingModel: 'subscription',
  quotaWindows: [{ metric: 'weekly_used_percent', label: 'weekly', used_pct: 100 }],
}
const health = { level: 'live', title: 'Live', facts: [], windows: [] }
const render = (props) => renderToString(React.createElement(ProviderCard, { row, icon: null, ...props }))

it('keeps connection health, range quality and quota apart', () => {
  const html = render({ health })
  expect(html).toContain('aria-label="OpenAI Codex status: Live"')
  expect(html).toContain('health-dot-live')
  expect(html).toContain('Range data incomplete')
  expect(html).toContain('100% used')
})

it('claims nothing about a connection it knows nothing about', () => {
  expect(render({ health: undefined })).not.toContain('health-dot')
})

it('fills quota bars by the share left', () => {
  const bar = (window) => {
    const html = renderToString(React.createElement(QuotaWindow, { window: { label: 'weekly', ...window } }))
    return /aria-valuenow="([^"]*)"/.exec(html)?.[1] ?? null
  }
  expect(bar({ used_pct: 22 })).toBe('78')
  expect(bar({ used_pct: 53, remaining_pct: 47 })).toBe('47')
  expect(bar({ used_pct: 100 })).toBe('0')
  expect(bar({ used_pct: 0 })).toBe('100')
  expect(bar({ used_pct: null })).toBeNull()
})

it('renders remaining-only readings and preserves overage in visible and accessible text', () => {
  const renderWindow = (window) => renderToString(React.createElement(QuotaWindow, { window: { label: 'weekly', ...window } }))
  const remainingOnly = renderWindow({ remaining_pct: 47 })
  expect(remainingOnly).toContain('aria-valuenow="47"')
  expect(remainingOnly).toContain('aria-valuetext="47% remaining"')
  expect(remainingOnly).toContain('53% used / 47% remaining')
  const overage = renderWindow({ used_pct: 104, remaining_pct: 0 })
  expect(overage).toContain('104% used / 0% remaining / 4% over limit')
  expect(overage).toContain('aria-valuenow="0"')
  expect(overage).toContain('aria-valuetext="0% remaining"')
})

it('hides retained quota values and the bar after the reset deadline', () => {
  const html = renderToString(React.createElement(QuotaWindow, {
    window: { label: 'weekly', used_pct: 53, remaining_pct: 47, reset_at: '2020-01-01T00:00:00Z' },
  }))
  expect(html).toContain('Unavailable')
  expect(html).not.toContain('role="progressbar"')
  expect(html).not.toContain('53% used')
})
