// Canonical quota pacing (contract version 1).
//
// Compares how much of a quota window is used with how much of the window's
// time has passed. The browser extension runs this file as-is for parity, so it
// has no imports, no DOM access and no clock of its own: every input, including
// the current time, is passed in. The contract and its fixtures are described
// in docs/integrations/browser-extension.md#quota-pacing-contract and pinned by
// quotaPacing.fixtures.json.
//
// This is a linear budget, not a forecast: it says where usage would be if the
// allowance were spread evenly over the window. The analytics "pace ratio" is a
// historical rate comparison and is not used here.

export const PACE_CONTRACT_VERSION = 1

// Percentage points between used share and elapsed share.
export const PACE_THRESHOLDS = Object.freeze({ onPace: 5, farAhead: 20 })

export const PACE_STATES = Object.freeze([
  'under_pace',
  'on_pace',
  'ahead_of_pace',
  'far_ahead_of_pace',
  'limit_reached',
  'not_started',
  'unavailable',
])

// Window lengths that are fixed by the provider for every account, keyed by the
// canonical provider and the dashboard's window key. Claude's quota API names
// its windows by their length (`five_hour`, `seven_day`, `seven_day_<model>`),
// and the Claude Code adapter and T3 Code use the same fixed lengths. Nothing
// else is listed: Codex reports its lengths, which differ by plan, and the
// OpenCode Go and MiniMax 5-hour windows are rolling, so elapsed time has no
// meaning for them.
const HOUR = 3600
const DAY = 24 * HOUR
export const FIXED_WINDOW_SECONDS = Object.freeze({
  claude_code: Object.freeze({ five_hour: 5 * HOUR, weekly: 7 * DAY, 'seven_day_*': 7 * DAY }),
})

// Providers whose windows start with the first use and end at the reported
// reset, so that a reported length marks where the window began.
export const ANCHORED_WINDOW_PROVIDERS = Object.freeze(['claude_code', 'codex'])

// The longest window length accepted from anywhere: a little over a year.
export const MAX_WINDOW_SECONDS = 366 * DAY

// A reset may sit slightly further away than the window is long, because
// providers round their reset times. Beyond this the reading contradicts itself.
const resetTolerance = (durationMs) => Math.max(60_000, durationMs * 0.01)

// Used plus remaining may differ from 100 by rounding, not by more.
const SHARE_TOLERANCE = 1

// An estimate needs this much of the window behind its reading. A reading older
// than the larger of maxReadingAgeMs and maxReadingAgeShare of the window is
// "old": it still has a budget pace, labelled with its age, but no estimate,
// since nothing says how much was used after it.
export const ESTIMATE_LIMITS = Object.freeze({
  minElapsedMs: 10 * 60_000,
  minElapsedShare: 0.05,
  maxReadingAgeMs: 30 * 60_000,
  maxReadingAgeShare: 0.1,
})

const round = (value, places = 6) => {
  const factor = 10 ** places
  // Past about 1e302 the scaled value overflows; such a double is whole already.
  if (!Number.isFinite(value * factor)) return value
  const rounded = Math.round(value * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value)

function fixedSeconds(provider, key) {
  const table = FIXED_WINDOW_SECONDS[provider]
  if (!table || typeof key !== 'string') return null
  if (Object.hasOwn(table, key)) return table[key]
  const pattern = Object.keys(table).find((name) => name.endsWith('*') && key.startsWith(name.slice(0, -1)) && key.length > name.length - 1)
  return pattern ? table[pattern] : null
}

function validSeconds(value) {
  return isNumber(value) && value > 0 && value <= MAX_WINDOW_SECONDS ? value : null
}

/**
 * The length of a quota window, and where it comes from.
 *
 * `reportedSeconds` is what the reading itself says (Codex `limit_window_seconds`,
 * T3 Code `windowDurationMins`). It is used only for anchored providers. When a
 * fixed length is also known, both must agree.
 *
 * Returns `{ seconds, source: 'reported' | 'fixed' | null, reason }`. The reason
 * is `not_paced` for providers whose windows are never paced, `unknown_duration`
 * when an anchored window's length is not known, and `conflicting_duration`.
 */
export function resolveWindowDuration({ provider, key, reportedSeconds = null } = {}) {
  const fixed = fixedSeconds(provider, key)
  const anchored = ANCHORED_WINDOW_PROVIDERS.includes(provider)
  const reported = anchored ? validSeconds(reportedSeconds) : null
  if (fixed !== null && reported !== null && Math.abs(fixed - reported) > 60) {
    return { seconds: null, source: null, reason: 'conflicting_duration' }
  }
  if (fixed !== null) return { seconds: fixed, source: 'fixed', reason: null }
  if (reported !== null) return { seconds: reported, source: 'reported', reason: null }
  // Other providers' windows are rolling or have no known start: never paced.
  return { seconds: null, source: null, reason: anchored ? 'unknown_duration' : 'not_paced' }
}

// The furthest a JavaScript Date reaches either side of the epoch.
export const MAX_TIME_MS = 8.64e15

const ISO_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?([zZ]|[+-]\d{2}(?::?\d{2})?)?)?$/
function daysIn(year, month) {
  const date = new Date(0)
  date.setUTCFullYear(year, month, 0)
  return date.getUTCDate()
}

/**
 * Milliseconds since the epoch for a timestamp, or null when it is not one.
 *
 * Accepts milliseconds and ISO 8601 dates and date-times. A date-time without a
 * zone is UTC, whether it uses "T" or a space, because that is what the server
 * means by it; an explicit offset is honoured. A date alone is midnight UTC.
 * Anything else, a calendar date that does not exist (30 February), or a time a
 * JavaScript Date cannot hold is null, never a guess. Parsed by hand so that
 * every browser agrees.
 */
export function parseTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) && Math.abs(value) <= MAX_TIME_MS ? value : null
  if (typeof value !== 'string') return null
  const match = ISO_TIMESTAMP.exec(value.trim())
  if (!match) return null
  const [, year, month, day, hour = '0', minute = '0', second = '0', fraction = '', zone = 'Z'] = match
  const [y, mo, d, h, mi, s] = [year, month, day, hour, minute, second].map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo) || h > 23 || mi > 59 || s > 59) return null
  let offset = 0
  if (!/^z$/i.test(zone)) {
    const [, sign, zh, zm = '0'] = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone)
    if (Number(zh) > 23 || Number(zm) > 59) return null
    offset = (sign === '-' ? -1 : 1) * (Number(zh) * 60 + Number(zm)) * 60_000
  }
  // setUTCFullYear keeps years 0-99 as written, which Date.UTC would not.
  const date = new Date(0)
  date.setUTCFullYear(y, mo - 1, d)
  date.setUTCHours(h, mi, s, Number(fraction.slice(0, 3).padEnd(3, '0')))
  const time = date.getTime() - offset
  return Number.isFinite(time) && Math.abs(time) <= MAX_TIME_MS ? time : null
}

// Whether a reported remaining share agrees with a reported used share. Over
// the limit, remaining may be written as 100 - used (negative) or as 0.
export function sharesAgree(used, remaining) {
  if (Math.abs(used + remaining - 100) <= SHARE_TOLERANCE) return true
  return used >= 100 && Math.abs(remaining) <= SHARE_TOLERANCE
}

// The used and remaining shares of a reading, or why there are none. The
// values are checked as reported, before anything is clamped: used below 0 or
// remaining above 100 is no reading, and two shares that disagree are a conflict.
// A negative remaining share is usage over the limit.
function shares(usedInput, remainingInput) {
  const hasUsed = usedInput !== null && usedInput !== undefined
  const hasRemaining = remainingInput !== null && remainingInput !== undefined
  if (!hasUsed && !hasRemaining) return { reason: 'missing' }
  if ((hasUsed && !isNumber(usedInput)) || (hasRemaining && !isNumber(remainingInput))) return { reason: 'malformed' }
  if ((hasUsed && usedInput < 0) || (hasRemaining && remainingInput > 100)) return { reason: 'malformed' }
  if (hasUsed && hasRemaining && !sharesAgree(usedInput, remainingInput)) return { reason: 'conflict' }
  const used = hasUsed ? usedInput : 100 - remainingInput
  const remaining = used >= 100 ? 0 : Math.max(0, hasRemaining ? remainingInput : 100 - used)
  return { used: round(used), remaining: round(remaining), overage: round(Math.max(0, used - 100)) }
}

function empty(reason, extra = {}) {
  return {
    version: PACE_CONTRACT_VERSION,
    state: 'unavailable',
    reason,
    usedPercent: null,
    remainingPercent: null,
    overagePercent: null,
    elapsedPercent: null,
    expectedRemainingPercent: null,
    deltaPp: null,
    headroomPp: null,
    sustainablePercentPerHour: null,
    timeRemainingMs: null,
    windowSeconds: null,
    resetAt: null,
    estimate: null,
    estimateReason: null,
    observedAt: null,
    observationAgeMs: null,
    observationOld: null,
    ...extra,
  }
}

export function classifyDelta(deltaPp) {
  if (!isNumber(deltaPp)) return 'unavailable'
  const delta = round(deltaPp)
  if (delta < -PACE_THRESHOLDS.onPace) return 'under_pace'
  if (delta <= PACE_THRESHOLDS.onPace) return 'on_pace'
  if (delta <= PACE_THRESHOLDS.farAhead) return 'ahead_of_pace'
  return 'far_ahead_of_pace'
}

/**
 * Pace of one quota window at `now` (milliseconds since the epoch).
 *
 * Input:
 * - `usedPercent`, `remainingPercent`: either or both, as the provider reports them.
 * - `resetAt`: when the window ends (ISO 8601 or milliseconds).
 * - `windowSeconds`: the window length from `resolveWindowDuration`.
 * - `observedAt`: when the reading was measured (ISO 8601 or milliseconds).
 *   Omitted, the reading counts as measured at `now`. The budget pace always
 *   compares the reading with the clock; the estimate uses the rate up to the
 *   reading, so a reading that is not renewed never looks like slower use.
 * - `freshness`: 'current', 'stale', 'expired', 'missing' or 'unavailable'. Only
 *   a current reading gets live pacing.
 * - `conflict`: the sources disagree about this window.
 * - `inactive`: the provider explicitly says the window has not started.
 * - `unlimited`: no allowance applies (unlimited plans, pay-as-you-go balances).
 *
 * Never throws and never returns NaN: an unusable input gives
 * `state: 'unavailable'` with a `reason`.
 */
export function computeQuotaPace(input = {}, now) {
  const {
    usedPercent = null,
    remainingPercent = null,
    resetAt = null,
    windowSeconds = null,
    observedAt = null,
    freshness = 'current',
    conflict = false,
    inactive = false,
    unlimited = false,
  } = input || {}
  // The clock must be a representable time, like every timestamp it is compared with.
  if (!isNumber(now) || Math.abs(now) > MAX_TIME_MS) return empty('malformed')
  if (unlimited) return empty('unlimited')
  if (freshness === 'expired') return empty('expired')
  if (freshness === 'missing' || freshness === 'unavailable') return empty('missing')
  if (freshness === 'stale') return empty('stale')
  if (freshness !== 'current') return empty('malformed')
  if (conflict) return empty('conflict')

  const share = shares(usedPercent, remainingPercent)
  if (share.reason) return empty(share.reason)
  const observedInput = observedAt === null || observedAt === undefined ? now : parseTimestamp(observedAt)
  if (observedInput === null) return empty('malformed')
  // A reading from a little in the future is clock skew, not a later reading.
  const observedMs = Math.min(observedInput, now)
  const { used, remaining, overage } = share
  const reading = {
    usedPercent: used,
    remainingPercent: remaining,
    overagePercent: overage,
    observedAt: observedMs,
    observationAgeMs: now - observedMs,
  }

  const resetMs = resetAt === null || resetAt === undefined ? null : parseTimestamp(resetAt)
  const resetUnreadable = resetAt !== null && resetAt !== undefined && resetMs === null
  if (resetMs !== null && resetMs <= now) return empty('expired')
  const timeRemainingMs = resetMs === null ? null : resetMs - now
  const timing = { timeRemainingMs, resetAt: resetMs }

  // Exhaustion is a fact of the reading, not of its timing.
  if (used >= 100) {
    return { ...empty(null, { ...reading, ...timing }), state: 'limit_reached', sustainablePercentPerHour: 0, headroomPp: 0 }
  }
  if (resetUnreadable) return empty('invalid_reset', reading)
  if (inactive) {
    return used === 0 ? { ...empty(null, reading), state: 'not_started' } : empty('inconsistent_window', reading)
  }
  if (resetMs === null) return empty('no_reset', reading)
  const seconds = validSeconds(windowSeconds)
  if (seconds === null) return empty('unknown_duration', { ...reading, ...timing })
  const durationMs = seconds * 1000
  const tolerance = resetTolerance(durationMs)
  // A reset further away than the window is long, or a reading from before the
  // window began, contradicts the window.
  if (timeRemainingMs > durationMs + tolerance || observedMs < resetMs - durationMs - tolerance) {
    return empty('inconsistent_window', { ...reading, ...timing, windowSeconds: seconds })
  }

  const elapsedMs = Math.max(0, durationMs - timeRemainingMs)
  const elapsedShare = Math.min(1, elapsedMs / durationMs)
  const elapsedPercent = round(elapsedShare * 100)
  const expectedRemainingPercent = round(100 - elapsedPercent)
  const deltaPp = round(used - elapsedPercent)
  const hoursLeft = timeRemainingMs / 3_600_000

  // Linear projection from this window's own average rate up to its reading.
  // Only the current window counts: it starts at 0% used when it opens. The
  // rate is measured at the reading, never at the page's clock, so time passing
  // without a new reading cannot lower it.
  const elapsedAtReadingMs = Math.max(0, durationMs - (resetMs - observedMs))
  const observationOld = now - observedMs > Math.max(ESTIMATE_LIMITS.maxReadingAgeMs, durationMs * ESTIMATE_LIMITS.maxReadingAgeShare)
  let estimate = null
  let estimateReason = null
  if (used <= 0) {
    estimateReason = 'no_usage'
  } else if (elapsedAtReadingMs < Math.max(ESTIMATE_LIMITS.minElapsedMs, durationMs * ESTIMATE_LIMITS.minElapsedShare)) {
    estimateReason = 'too_early'
  } else if (observationOld) {
    estimateReason = 'old_reading'
  } else {
    const ratePerMs = used / elapsedAtReadingMs
    const exhaustsAt = Math.round(observedMs + remaining / ratePerMs)
    if (exhaustsAt <= now) {
      // At that rate the allowance would be gone already, which the reading does
      // not show: the rate has changed, so it says nothing about the future.
      estimateReason = 'projection_passed'
    } else {
      estimate = {
        kind: 'linear_window_average',
        basis: 'reading',
        observedAt: observedMs,
        ratePercentPerHour: round(ratePerMs * 3_600_000),
        exhaustsAt: exhaustsAt < resetMs ? exhaustsAt : null,
        beforeReset: exhaustsAt < resetMs,
      }
    }
  }

  return {
    version: PACE_CONTRACT_VERSION,
    state: classifyDelta(deltaPp),
    reason: null,
    ...reading,
    elapsedPercent,
    expectedRemainingPercent,
    deltaPp,
    headroomPp: round(Math.max(0, elapsedPercent - used)),
    sustainablePercentPerHour: hoursLeft > 0 ? round(remaining / hoursLeft) : null,
    timeRemainingMs,
    windowSeconds: seconds,
    resetAt: resetMs,
    estimate,
    estimateReason,
    observationOld,
  }
}

// Whether a pace is a live comparison with the clock.
export const isTimedPace = (pace) => ['under_pace', 'on_pace', 'ahead_of_pace', 'far_ahead_of_pace'].includes(pace?.state)
