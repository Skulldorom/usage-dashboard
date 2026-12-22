import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  MAX_TIME_MS,
  PACE_CONTRACT_VERSION,
  PACE_STATES,
  PACE_THRESHOLDS,
  classifyDelta,
  computeQuotaPace,
  resolveWindowDuration,
} from './quotaPacing.js'

const fixtures = JSON.parse(readFileSync(new URL('./quotaPacing.fixtures.json', import.meta.url), 'utf8'))

// Times in the fixtures are ISO strings; the contract returns milliseconds.
const time = (value) => (typeof value === 'string' ? Date.parse(value) : value)
function comparable(key, value) {
  if ((key === 'resetAt' || key === 'observedAt') && typeof value === 'string') return Date.parse(value)
  if (key === 'estimate' && value) {
    return { ...value, exhaustsAt: time(value.exhaustsAt), ...('observedAt' in value ? { observedAt: time(value.observedAt) } : {}) }
  }
  return value
}

describe('pacing contract fixtures', () => {
  it('match the published thresholds and version', () => {
    expect(fixtures.version).toBe(PACE_CONTRACT_VERSION)
    expect(fixtures.thresholds).toEqual(PACE_THRESHOLDS)
  })

  it.each(fixtures.duration.map((entry) => [entry.name, entry]))('duration: %s', (_name, { input, expected }) => {
    expect(resolveWindowDuration(input)).toEqual(expected)
  })

  it.each(fixtures.pace.map((entry) => [entry.name, entry]))('pace: %s', (_name, { now, input, expected }) => {
    const pace = computeQuotaPace(input, Date.parse(now))
    expect(PACE_STATES).toContain(pace.state)
    expect(pace.version).toBe(PACE_CONTRACT_VERSION)
    for (const [key, value] of Object.entries(expected)) {
      const want = comparable(key, value)
      if (typeof want === 'number') expect(pace[key], key).toBeCloseTo(want, 6)
      else expect(pace[key], key).toEqual(want)
    }
  })
})

describe('computeQuotaPace', () => {
  const NOW = Date.parse('2026-06-01T12:00:00Z')
  const reset = '2026-06-01T14:30:00Z'

  it('never returns NaN or Infinity, whatever it is given', () => {
    const inputs = [
      undefined, null, {}, { usedPercent: Number.NaN }, { usedPercent: Infinity, resetAt: reset, windowSeconds: 18000 },
      { usedPercent: 10, resetAt: reset, windowSeconds: Number.NaN }, { usedPercent: 10, resetAt: reset, windowSeconds: -1 },
      { usedPercent: 10, resetAt: {}, windowSeconds: 18000 }, { usedPercent: 10, resetAt: '', windowSeconds: 18000 },
      { usedPercent: 0, resetAt: NOW + 1, windowSeconds: 18000 }, { usedPercent: 99.999, resetAt: NOW + 1, windowSeconds: 1 },
      { usedPercent: Number.MAX_VALUE, resetAt: reset, windowSeconds: 18000 }, { remainingPercent: -1e305, resetAt: reset, windowSeconds: 18000 },
    ]
    for (const input of inputs) {
      const pace = computeQuotaPace(input, NOW)
      for (const value of Object.values(pace)) {
        if (typeof value === 'number') expect(Number.isFinite(value)).toBe(true)
      }
    }
    expect(computeQuotaPace({ usedPercent: 10 }, Number.NaN).reason).toBe('malformed')
    // A finite clock outside the Date range is no time to compare a reading with.
    for (const clock of [1e300, -1e300, MAX_TIME_MS + 1]) {
      expect(computeQuotaPace({ usedPercent: 40, resetAt: reset, windowSeconds: 18000 }, clock)).toMatchObject({ state: 'unavailable', reason: 'malformed' })
    }
  })

  it('places the marker by the time left, so it moves left as the window runs', () => {
    const at = (minutes) => computeQuotaPace({ usedPercent: 10, resetAt: reset, windowSeconds: 18000 }, NOW + minutes * 60_000)
    expect(at(0).expectedRemainingPercent).toBe(50)
    expect(at(30).expectedRemainingPercent).toBe(40)
    expect(at(149).expectedRemainingPercent).toBeCloseTo(100 / 300, 6)
    // Remaining (the filled bar) beyond the marker means under pace.
    expect(at(0).remainingPercent).toBeGreaterThan(at(0).expectedRemainingPercent)
    expect(at(0).state).toBe('under_pace')
  })

  it('treats session and weekly windows independently', () => {
    const session = computeQuotaPace({ usedPercent: 90, resetAt: reset, windowSeconds: 18000 }, NOW)
    const weekly = computeQuotaPace({ usedPercent: 10, resetAt: '2026-06-05T00:00:00Z', windowSeconds: 604800 }, NOW)
    expect([session.state, weekly.state]).toEqual(['far_ahead_of_pace', 'under_pace'])
  })

  it('rolls over to expired at the reset instant, without a new reading', () => {
    const input = { usedPercent: 30, resetAt: reset, windowSeconds: 18000 }
    expect(computeQuotaPace(input, Date.parse(reset) - 1).state).toBe('under_pace')
    expect(computeQuotaPace(input, Date.parse(reset)).reason).toBe('expired')
  })

  it('classifies deltas at the exact boundaries despite floating point noise', () => {
    expect(classifyDelta(-5.000000000001)).toBe('on_pace')
    expect(classifyDelta(5.0000000000001)).toBe('on_pace')
    expect(classifyDelta(20.0000000000001)).toBe('ahead_of_pace')
    expect(classifyDelta(0.1 + 0.2 - 0.3 + 20)).toBe('ahead_of_pace')
    expect(classifyDelta(null)).toBe('unavailable')
  })

  it('accepts millisecond reset times', () => {
    expect(computeQuotaPace({ usedPercent: 50, resetAt: Date.parse(reset), windowSeconds: 18000 }, NOW).elapsedPercent).toBe(50)
  })
})
