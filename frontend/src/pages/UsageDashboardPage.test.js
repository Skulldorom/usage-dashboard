import React from 'react'
import { renderToString } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ProviderCard } from './UsageDashboardPage.jsx'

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
