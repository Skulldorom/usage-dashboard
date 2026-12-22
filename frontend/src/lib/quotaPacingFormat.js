// Words for a pace from quotaPacing.js. Kept apart from the calculation so the
// browser extension can share the numbers and word them itself.
import { isTimedPace, parseTimestamp } from './quotaPacing.js'

export const PACE_LABELS = {
  under_pace: 'Under pace',
  on_pace: 'On pace',
  ahead_of_pace: 'Ahead of pace',
  far_ahead_of_pace: 'Far ahead of pace',
  limit_reached: 'Limit reached',
  not_started: 'Not started',
  unavailable: 'Pace unavailable',
}

// Colours of the pace label. Under pace is fine, not a success to celebrate.
export const PACE_TONES = {
  under_pace: 'info',
  on_pace: 'success',
  ahead_of_pace: 'warning',
  far_ahead_of_pace: 'error',
  limit_reached: 'error',
  not_started: 'neutral',
  unavailable: 'neutral',
}

const REASONS = {
  stale: 'the reading is out of date',
  expired: 'the window has reset',
  missing: 'the window has no current reading',
  conflict: 'reports for this window disagree',
  no_reset: 'the provider did not say when the window resets',
  invalid_reset: 'the reset time could not be read',
  unknown_duration: 'the provider does not report how long this window is',
  not_paced: 'this provider\'s windows are rolling or have no known start, so they are not paced',
  conflicting_duration: 'reports of the window length disagree',
  inconsistent_window: 'the reset time does not fit the window length',
  malformed: 'the reading could not be used',
  unlimited: 'no limit applies',
  disabled: 'collection is switched off, so no new reading arrives',
}

export const paceReason = (pace) => (pace?.reason ? REASONS[pace.reason] || 'there is not enough reliable data' : null)

const pct = (value) => `${Math.round(value)}%`

function trimmed(value) {
  if (value >= 10) return String(Math.round(value))
  return String(Number(value.toFixed(value >= 1 ? 1 : 2)))
}

// "2h 14m", "3d 4h", "45m", "under a minute". Rounded to the minute, like the
// dashboard's other reset times.
export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return 'under a minute'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`
}

export function formatWindowLength(seconds) {
  if (!seconds) return null
  if (seconds % 86_400 === 0) return seconds === 86_400 ? '1-day' : `${seconds / 86_400}-day`
  if (seconds % 3600 === 0) return `${seconds / 3600}-hour`
  return `${formatDuration(seconds * 1000)}`
}

// Per hour for short spans, per day once the reset is days away.
export function formatSustainable(perHour, timeRemainingMs) {
  if (typeof perHour !== 'number' || !Number.isFinite(perHour)) return null
  if (timeRemainingMs > 48 * 3_600_000) return `${trimmed(perHour * 24)}% per day`
  return `${trimmed(perHour)}% per hour`
}

// A local clock time, or null for a time a Date cannot hold, which Intl would
// refuse with a RangeError.
function formatClock(ms, now) {
  const time = parseTimestamp(ms)
  if (time === null) return null
  const date = new Date(time)
  const today = parseTimestamp(now)
  const sameDay = today !== null && new Date(today).toDateString() === date.toDateString()
  return new Intl.DateTimeFormat(undefined, sameDay ? { timeStyle: 'short' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(date)
}

const deltaText = (delta) => {
  const size = Math.abs(Math.round(delta))
  if (size === 0) return 'exactly on budget'
  return `${size} pp ${delta > 0 ? 'more' : 'less'} used than budget`
}

// How old the reading behind a budget pace is, once that is worth saying. The
// budget compares an old reading with the clock now; use since then is unknown.
function readingAge(pace) {
  if (!pace.observationOld) return null
  const ago = formatDuration(pace.observationAgeMs)
  return pace.observationKind === 'last_change'
    ? { short: `Last changed ${ago} ago`, long: `This budget pace uses the value as it last changed, ${ago} ago. Use since then is not known, so there is no estimate.` }
    : { short: `Reading ${ago} old`, long: `This budget pace uses a reading from ${ago} ago. Use since then is not known, so there is no estimate.` }
}

const ESTIMATE_GAPS = {
  projection_passed: 'No estimate: at the rate up to the latest reading the allowance would already be used up, so that rate no longer applies.',
  too_early: 'No estimate yet: too little of the window had passed at the latest reading.',
  unknown_observation: 'No estimate: the source did not say when this reading was measured.',
  invalid: 'No estimate: the projection could not be calculated from this reading.',
}

/**
 * Everything the card shows about a pace. Fields are null when they do not apply.
 * `estimate` is labelled as an estimate wherever it appears. `readingAge` says
 * when the budget pace rests on an old reading.
 */
export function paceSummary(pace, now) {
  if (!pace) return null
  const timed = isTimedPace(pace)
  const countdown = formatDuration(pace.timeRemainingMs)
  const planning = []
  // Budget figures are calculated from the clock, not read from the provider.
  if (timed && pace.headroomPp >= 0.1) planning.push({ key: 'headroom', label: 'Budget headroom', value: `≈${trimmed(pace.headroomPp)} pp` })
  if (timed && pace.sustainablePercentPerHour !== null) {
    planning.push({ key: 'sustainable', label: 'Even pace', value: `≈${formatSustainable(pace.sustainablePercentPerHour, pace.timeRemainingMs)}` })
  }
  let estimate = null
  const rateValue = pace.estimate?.ratePercentPerHour
  // An estimate whose numbers cannot be shown is no estimate at all.
  if (timed && pace.estimate && typeof rateValue === 'number' && Number.isFinite(rateValue)) {
    // The rate is the window's average up to its latest reading, not a forecast
    // of how use will change.
    const rate = `at this window's average rate up to the latest reading (${trimmed(rateValue)}% per hour)`
    const empty = pace.estimate.beforeReset ? formatClock(pace.estimate.exhaustsAt, now) : null
    if (!pace.estimate.beforeReset) {
      estimate = { short: 'Est. lasts to reset', long: `Estimate: ${rate}, the allowance lasts until it resets.` }
    } else if (empty) {
      estimate = { short: `Est. empty ${empty}`, long: `Estimate: ${rate}, the allowance runs out around ${empty}, before it resets.` }
    }
  }
  return {
    state: pace.state,
    // Windows that are never paced get no pace label at all.
    label: pace.reason === 'not_paced' ? null : PACE_LABELS[pace.state],
    tone: PACE_TONES[pace.state],
    timed,
    countdown,
    planning,
    estimate,
    estimateGap: timed && !estimate ? ESTIMATE_GAPS[pace.estimate ? 'invalid' : pace.estimateReason] || null : null,
    readingAge: timed ? readingAge(pace) : null,
    reason: paceReason(pace),
  }
}

/** Lines for the tooltip and screen readers that explain a quota bar. */
export function paceExplanation(pace, { remaining, used, overage } = {}, now) {
  const lines = []
  if (typeof remaining === 'number') {
    lines.push(`${pct(remaining)} of the allowance remains${typeof used === 'number' ? ` (${pct(used)} used${overage > 0 ? `, ${pct(overage)} over the limit` : ''})` : ''}. The filled part of the bar is what remains; the striped part is used.`)
  }
  if (!pace) return lines
  const summary = paceSummary(pace, now)
  const resetClock = pace.resetAt ? formatClock(pace.resetAt, now) : null
  if (resetClock && summary.countdown) lines.push(`Resets in ${summary.countdown}, at ${resetClock}.`)
  if (isTimedPace(pace)) {
    lines.push(`Marker: ${pct(pace.expectedRemainingPercent)} would remain now if usage were spread evenly over the ${formatWindowLength(pace.windowSeconds)} window (${pct(pace.elapsedPercent)} of it has passed).`)
    lines.push(`${summary.label}: ${deltaText(pace.deltaPp)}. Within 5 pp is on pace; more than 20 pp over is far ahead.`)
    for (const item of summary.planning) {
      lines.push(item.key === 'headroom'
        ? `Budget headroom (calculated, not a reading): ${item.value} more could be used now and still be on budget.`
        : `Even pace (calculated, not a reading): ${item.value} until the reset would use the rest evenly.`)
    }
    if (pace.durationSource === 't3_code') {
      lines.push(`The ${formatWindowLength(pace.windowSeconds)} window length comes from T3 Code, which may estimate it from the plan.`)
    }
    if (summary.readingAge) lines.push(summary.readingAge.long)
    if (summary.estimate) lines.push(summary.estimate.long)
    else if (summary.estimateGap) lines.push(summary.estimateGap)
  } else if (pace.state === 'limit_reached') {
    lines.push('Limit reached: nothing remains until the window resets.')
  } else if (pace.state === 'not_started') {
    lines.push('Not started: the provider reports that this window has not begun.')
  } else if (summary.reason) {
    lines.push(`Pace unavailable: ${summary.reason}.`)
  }
  return lines
}
