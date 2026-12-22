import React from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import QuotaBar, { QuotaPaceDetails } from './QuotaBar.jsx'
import { computeQuotaPace } from '../lib/quotaPacing.js'
import { paceExplanation } from '../lib/quotaPacingFormat.js'

const NOW = Date.parse('2026-06-01T12:00:00Z')
const reset = '2026-06-01T14:30:00Z'
const pace = (usedPercent, extra = {}) => computeQuotaPace({ usedPercent, resetAt: reset, windowSeconds: 18000, ...extra }, NOW)
const render = (props) => renderToString(React.createElement(QuotaBar, { label: 'Codex · 5 hour usage limit', now: NOW, ...props }))
const markerLeft = (html) => /quota-bar-marker[^>]*left:\s*([\d.]+)%/.exec(html)?.[1] ?? null
const fillWidth = (html) => /quota-bar-fill[^>]*width:\s*([\d.]+)%/.exec(html)?.[1] ?? null

describe('QuotaBar', () => {
  it('fills by what remains and places the marker at the expected remaining share', () => {
    const html = render({ remaining: 38, pace: pace(62) })
    expect(fillWidth(html)).toBe('38')
    expect(markerLeft(html)).toBe('50')
    expect(html).toContain('aria-valuenow="38"')
    expect(html).toContain('aria-valuetext="38% remaining, Ahead of pace, 50% expected, resets in 2h 30m"')
    expect(html).toContain('role="progressbar"')
  })

  it('keeps the bar and drops the marker without a live pace or with pacing off', () => {
    expect(markerLeft(render({ remaining: 38, pace: pace(62, { freshness: 'stale' }) }))).toBeNull()
    expect(markerLeft(render({ remaining: 0, pace: pace(100) }))).toBeNull()
    const off = render({ remaining: 38, pace: pace(62), showPacing: false })
    expect(markerLeft(off)).toBeNull()
    expect(off).toContain('aria-valuetext="38% remaining"')
    expect(fillWidth(off)).toBe('38')
  })

  it('clamps an overage to an empty bar', () => {
    expect(fillWidth(render({ remaining: -4, pace: pace(104) }))).toBe('0')
  })

  it('uses the given accent', () => {
    expect(render({ remaining: 50, accent: '#e3825a' })).toContain('--quota-accent:#e3825a')
  })
})

describe('QuotaPaceDetails', () => {
  const details = (props) => renderToString(React.createElement(QuotaPaceDetails, { now: NOW, resetLabel: '2:30 PM', ...props })).replaceAll('<!-- -->', '')

  it('shows the countdown, the pace and labelled planning details', () => {
    const html = details({ pace: pace(60) })
    expect(html).toContain('Resets 2:30 PM · in 2h 30m')
    expect(html).toContain('Ahead of pace')
    expect(html).toContain('Even pace ≈16% per hour')
    expect(html).toContain('Est. empty')
  })

  it('offers headroom when under budget and says pace is unavailable when it is', () => {
    expect(details({ pace: pace(30) })).toContain('Budget headroom ≈20 pp')
    const html = details({ pace: computeQuotaPace({ usedPercent: 30, resetAt: reset }, NOW) })
    expect(html).toContain('Pace unavailable')
    expect(html).toContain('the provider does not report how long this window is')
    expect(html).toContain('in 2h 30m')
  })

  it('says when the budget pace rests on an old reading, and gives no estimate', () => {
    const old = { ...computeQuotaPace({ usedPercent: 50, resetAt: reset, windowSeconds: 18000, observedAt: NOW - 90 * 60_000 }, NOW), observationKind: 'last_change' }
    const html = details({ pace: old })
    expect(html).toContain('Last changed 1h 30m ago')
    expect(html).not.toContain('Est.')
    expect(render({ remaining: 50, pace: old })).toContain('aria-valuetext="50% remaining, On pace, 50% expected, resets in 2h 30m, last changed 1h 30m ago"')
    const lines = paceExplanation(old, { remaining: 50 }, NOW).join(' ')
    expect(lines).toContain('uses the value as it last changed, 1h 30m ago. Use since then is not known, so there is no estimate.')
    const polled = computeQuotaPace({ usedPercent: 50, resetAt: reset, windowSeconds: 18000, observedAt: NOW - 45 * 60_000 }, NOW)
    expect(details({ pace: polled })).toContain('Reading 45m old')
  })

  it('shows no age for a recent reading and words the estimate by its basis', () => {
    const recent = computeQuotaPace({ usedPercent: 60, resetAt: reset, windowSeconds: 18000, observedAt: NOW - 10 * 60_000 }, NOW)
    expect(details({ pace: recent })).not.toMatch(/Reading .* old|Last changed/)
    expect(paceExplanation(recent, { remaining: 40 }, NOW).join(' ')).toContain("at this window's average rate up to the latest reading")
  })

  it('explains why a projection that has already passed is not shown', () => {
    const passed = computeQuotaPace({ usedPercent: 90, resetAt: reset, windowSeconds: 18000, observedAt: NOW - 20 * 60_000 }, NOW)
    expect(passed.estimateReason).toBe('projection_passed')
    expect(paceExplanation(passed, { remaining: 10 }, NOW).join(' ')).toContain('the allowance would already be used up, so that rate no longer applies')
  })

  it('says when pacing stops because collection is off', () => {
    const off = { ...computeQuotaPace({ usedPercent: 30, resetAt: reset, windowSeconds: 18000, freshness: 'stale' }, NOW), reason: 'disabled' }
    expect(details({ pace: off })).toContain('collection is switched off, so no new reading arrives')
  })

  it('leaves out headroom that would round to nothing', () => {
    expect(details({ pace: pace(49.97) })).not.toContain('Budget headroom')
  })

  it('shows no pace chip for windows that are never paced', () => {
    const notPaced = { ...computeQuotaPace({ usedPercent: 30, resetAt: reset }, NOW), reason: 'not_paced' }
    const html = details({ pace: notPaced })
    expect(html).toContain('in 2h 30m')
    expect(html).not.toContain('quota-pace-chip')
    expect(render({ remaining: 70, pace: notPaced })).toContain('aria-valuetext="70% remaining, resets in 2h 30m"')
    expect(paceExplanation(notPaced, { remaining: 70 }, NOW).join(' ')).toContain('rolling or have no known start')
  })

  it('says when the window length came from T3 Code', () => {
    expect(paceExplanation({ ...pace(62), durationSource: 't3_code' }, { remaining: 38 }, NOW).join(' ')).toContain('The 5-hour window length comes from T3 Code, which may estimate it from the plan.')
  })

  it('keeps the reset and countdown but no pace with pacing off', () => {
    const html = details({ pace: pace(60), showPacing: false })
    expect(html).toContain('Resets 2:30 PM · in 2h 30m')
    expect(html).not.toContain('Ahead of pace')
    expect(html).not.toContain('Even pace')
  })

  it('falls back to the window relative label without timing', () => {
    expect(details({ pace: pace(60, { freshness: 'stale' }), relativeLabel: 'in 2h' })).toContain('Resets 2:30 PM · in 2h')
  })
})
