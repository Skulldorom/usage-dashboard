// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../api.js'
import UsageDashboardPage from './UsageDashboardPage.jsx'

const HOUR = 3_600_000
const from = (ms) => new Date(Date.now() + ms).toISOString()
let container
let root

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.spyOn(api, 'providers').mockResolvedValue([])
  vi.spyOn(api, 'analyticsOverview').mockResolvedValue({
    providers: [{ config_id: 1, provider: 'codex', label: 'main', quality: 'healthy', quota_windows: [{ metric: 'session_remaining_percent', label: 'session', used_pct: 60, source: 'snapshot' }] }],
  })
  vi.spyOn(api, 'analyticsEconomics').mockResolvedValue({ providers: [] })
  vi.spyOn(api, 'hermesBreakdown').mockResolvedValue(null)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const codex = (remaining, resetsIn) => [{
  config: { id: 1, provider: 'codex', label: 'main', source: 'direct', is_visible: true, is_enabled: true },
  health: { status: 'healthy', last_success_at: from(-1000), last_attempt_at: from(-1000), fresh_until: from(2 * HOUR) },
  latest: { status: 'healthy', raw: {}, metrics: [{ label: 'session_remaining_percent', value: remaining, unit: '%' }, { label: 'session_reset_at', value: from(resetsIn) }] },
}]
const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const quota = () => container.querySelector('.usage-quota-window').textContent
const dot = () => container.querySelector('.health-dot').className

it('keeps quota values and the dot on the same reading, without reloading analytics', async () => {
  const usage = vi.spyOn(api, 'usage').mockResolvedValue(codex(40, 90_000))
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(UsageDashboardPage))))
  expect(quota()).toContain('40% left')
  expect(dot()).toContain('live')

  usage.mockResolvedValue(codex(25, 75_000))
  await advance(60_000)
  expect(quota()).toContain('25% left')
  expect(quota()).toContain('warning')

  usage.mockRejectedValue(new Error('offline'))
  await advance(31_000)
  // The reset window keeps its last known value, dimmed, and the card waits for a refresh.
  expect(quota()).toContain('25% left')
  expect(quota()).toContain('Last known · Awaiting refresh')
  expect(quota()).not.toContain('warning')
  expect(container.querySelector('.usage-quota-window').className).toContain('metric-row-last-known')
  expect(dot()).toContain('degraded')
  expect(container.textContent).toContain('1 provider not current')

  usage.mockResolvedValue(codex(98, HOUR))
  await advance(60_000)
  expect(quota()).toContain('98% left')
  expect(quota()).not.toContain('Last known')
  expect(dot()).toContain('live')
  expect(container.textContent).toContain('provider readings current')
  for (const load of [api.analyticsOverview, api.analyticsEconomics, api.hermesBreakdown]) expect(load).toHaveBeenCalledTimes(1)
})
