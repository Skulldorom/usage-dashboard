// One status model for every provider card.
//
// The backend decides what a reading is worth when it is read. This module only
// combines that with the windows on the card and the clock, so a page that stays
// open can lose confidence in a reading but never regain it without a new one.
import {
  claudeCodeLimitSections,
  claudeCodeStatusLines,
  collectorStateMeta,
  conflictPercent,
} from './claudeCodeCollector.js'
import { bindingState, isT3Source, t3Attributed, t3StatusLines, withT3Windows } from './t3Code.js'
import { computeQuotaPace, parseTimestamp, resolveWindowDuration } from './quotaPacing.js'
import {
  CODEX_LIMIT_METRIC_LABELS,
  MINIMAX_LIMIT_METRIC_LABELS,
  OPENCODEGO_LIMIT_METRIC_LABELS,
  codexLimitSections,
  displaySnapshot,
  expiredWindow,
  formatAge,
  formatDateTime,
  inResetWindow,
  isLastKnownMetric,
  isWindowEnd,
  isAuthenticationError,
  minimaxLimitSections,
  mostSevereAlert,
  opencodeGoLimitSections,
  providerErrorActionLabel,
  providerErrorSummary,
  readingTime,
  resetWindowPrefixes,
} from './usageFormat.js'

const RESET_NOTE = 'This window has reset. Waiting for the next refresh.'
const MISSING_NOTE = 'The provider reported this window without its usage.'

// Metrics that describe the account or a window rather than report usage.
const DESCRIPTIVE_METRICS = new Set(['plan_type', 'plan', 'plan_credits', 'billing_period_end'])

// How recently Claude Code must have reported to count as in use.
const CLAUDE_CODE_ACTIVE_MS = 30 * 60_000

const SECTION_BUILDERS = {
  codex: { build: codexLimitSections, bar: 'remaining', labels: CODEX_LIMIT_METRIC_LABELS },
  'opencode-go': { build: opencodeGoLimitSections, bar: 'remainingPercent', labels: OPENCODEGO_LIMIT_METRIC_LABELS },
  minimax: { build: minimaxLimitSections, bar: 'remainingPercent', labels: MINIMAX_LIMIT_METRIC_LABELS },
}

const isCollector = (config) => config?.provider === 'claude_code' && !isT3Source(config)

// Whether a deadline from the server has passed. A missing or unreadable one has
// not: callers that need a deadline to trust a reading check for it themselves.
function passed(value, now) {
  const time = parseTimestamp(value)
  return time !== null && time <= now
}

// Whether a deadline from the server is still ahead. A missing or unreadable one is not.
function ahead(value, now) {
  const time = parseTimestamp(value)
  return time !== null && time > now
}

// How long ago a server time was, in seconds, or null when it cannot be read.
function secondsSince(value, now) {
  const time = parseTimestamp(value)
  return time === null ? null : (now - time) / 1000
}

// A window that reset keeps the value it had, dimmed and for display only.
function expireDirectSections(sections, resetPrefixes, barKey) {
  return sections.map((section) => (resetPrefixes.includes(`${section.key}_`)
    ? expiredWindow(section, section.remainingLabel && typeof section[barKey] === 'number'
      ? { bar: section[barKey], label: section.remainingLabel } : null, RESET_NOTE)
    // Adapters leave out windows the account does not have, so one that is
    // listed without a value is a gap in the reading.
    : section.remainingLabel ? { ...section, status: 'current' }
      : { ...section, status: 'missing', remainingLabel: 'Unavailable', note: MISSING_NOTE }))
}

// The same rule as ``missing_windows`` in the backend, for windows without a section.
function missingPrefixes(metrics) {
  const labels = new Map(metrics.map(({ label, value }) => [label, value]))
  const named = metrics.flatMap(({ label, value }) => {
    const match = /^(.+_)(remaining_percent|used_percent|reset_at)$/.exec(label || '')
    return match && (match[2] !== 'reset_at' || value) ? [match[1]] : []
  })
  return [...new Set(named)].filter((prefix) => ['remaining_percent', 'used_percent', 'remaining', 'usage']
    .every((suffix) => (labels.get(prefix + suffix) ?? null) === null))
}

const windowTitle = (prefix) => prefix.replaceAll('_', ' ').trim().replace(/^./, (letter) => letter.toUpperCase())

// The window length the reading itself reports: Codex through
// ``raw.quota_windows``, T3 Code on each of its windows.
function reportedWindowSeconds(item, key) {
  const raw = displaySnapshot(item)?.raw
  const window = isT3Source(item.config) ? raw?.t3_code?.windows?.[key] : raw?.quota_windows?.[key]
  return window?.window_seconds ?? null
}

// T3 binding states in which each window keeps its own status. In any other
// state (offline, paused, unconfirmed, account changed, failed, unavailable,
// disconnected) the backend already marks every window stale; this is the same
// rule as ``current_window_metrics``, kept here so pacing never relies on it alone.
const T3_LIVE_STATES = new Set(['current', 'partly_stale'])

// Whether a collector as a whole can still be believed. Its per-window statuses
// say which windows are old, so its overall "stale" health, which only sums them
// up, must not take a current window down with a stale or reset sibling.
function collectorSilent(item, now) {
  const collector = displaySnapshot(item)?.raw?.collector
  const health = item.health || {}
  // The deadline passing on an open page, before the next read says which part aged.
  const aged = health.status === 'healthy' && passed(health.fresh_until, now)
  return aged || collector?.connection === 'offline' || collector?.connection === 'revoked'
}

// Whether a window's value may be compared with the clock. Pacing needs a
// reading that is current now, not merely the last one that was good. Each
// window is judged on its own unless the whole source is in doubt.
function sectionFreshness(item, section, now) {
  if (section.status === 'expired') return 'expired'
  if (section.status === 'missing' || section.status === 'unavailable') return 'missing'
  if (section.status === 'stale') return 'stale'
  // No new reading arrives while collection is switched off.
  if (item.config.is_enabled === false) return 'stale'
  const { direct, failing, outdated } = readingState(item, now)
  if (direct) {
    const health = item.health || {}
    // Without a deadline nothing says how long the reading counts as current.
    const proven = health.status === 'healthy' && ahead(health.fresh_until, now)
    return failing || outdated || !proven ? 'stale' : 'current'
  }
  if (isCollector(item.config)) {
    // The newest report was rejected, so what is shown is older than it.
    if (collectorSilent(item, now) || displaySnapshot(item)?.raw?.collector?.incomplete) return 'stale'
  } else {
    const view = displaySnapshot(item)?.raw?.t3_code
    if (!view || !T3_LIVE_STATES.has(view.state)) return 'stale'
  }
  return ['current', 'recently_changed', 'last_known'].includes(section.status) ? 'current' : 'stale'
}

// Absent becomes null; the pacing rules judge every other value as it is.
const orNull = (value) => (value === undefined ? null : value)

// The window's shares exactly as reported, before any clamping, so that a value
// out of range or two values that disagree reach the pacing rules as they are.
// Direct Codex keeps a value it had to clamp in ``raw.quota_windows``.
function reportedShares(item, section) {
  const snapshot = displaySnapshot(item)
  const values = new Map((snapshot?.metrics || []).map(({ label, value }) => [label, value]))
  const used = orNull(values.get(`${section.key}_used_percent`))
  const remaining = orNull(values.get(`${section.key}_remaining_percent`))
  const clamped = isT3Source(item.config) ? undefined : snapshot?.raw?.quota_windows?.[section.key]?.reported_used_percent
  if (clamped !== undefined && clamped !== null) return { used: clamped, remaining }
  if (used === null && remaining === null) return { used: section.usedPercent ?? null, remaining: null }
  return { used, remaining }
}

// When the reading was measured: a T3 window's own time, the collector's last
// change (it does not say when Anthropic measured it), or the direct poll.
function observation(item, section) {
  if (isCollector(item.config)) return { at: section.observedAt || null, kind: 'last_change' }
  if (isT3Source(item.config)) return { at: section.observedAt || null, kind: 'reading' }
  return { at: readingTime(item), kind: 'reading' }
}

/** The pace of one quota window on a card, by the canonical rules in quotaPacing.js. */
export function sectionPace(item, section, now = Date.now()) {
  const duration = resolveWindowDuration({
    provider: item.config.provider,
    key: section.key,
    reportedSeconds: reportedWindowSeconds(item, section.key),
  })
  // A window without a value on the card (reset, missing) is judged on that alone.
  const open = section.usedPercent !== null && section.usedPercent !== undefined
  const shares = open ? reportedShares(item, section) : { used: null, remaining: null }
  const observed = observation(item, section)
  const pace = computeQuotaPace({
    usedPercent: shares.used,
    remainingPercent: shares.remaining,
    resetAt: section.resetAt ?? null,
    windowSeconds: duration.seconds,
    observedAt: observed.at,
    freshness: sectionFreshness(item, section, now),
    conflict: Boolean(section.conflict),
  }, now)
  const disabled = item.config.is_enabled === false && pace.reason === 'stale' && section.status !== 'stale'
  // Without a measurement time the reading's age is unknown, so no rate either.
  const untimed = !observed.at && pace.estimate ? { estimate: null, estimateReason: 'unknown_observation' } : {}
  return {
    ...pace,
    ...untimed,
    reason: disabled ? 'disabled' : pace.reason === 'unknown_duration' && duration.reason ? duration.reason : pace.reason,
    // A length T3 Code passes on may be its own plan-based figure.
    durationSource: duration.source === 'reported' && isT3Source(item.config) ? 't3_code' : duration.source,
    observationKind: observed.kind,
  }
}

function withPace(item, sections, now) {
  return sections.map((section) => ({ ...section, pace: sectionPace(item, section, now) }))
}

// The quota windows of a card and the metrics left for its plain list. The dot
// and the card both use this, so they cannot disagree about a window.
export function quotaDisplay(item, now = Date.now()) {
  const { config } = item
  const display = displaySnapshot(item)
  const metrics = display?.metrics || []
  const resetPrefixes = resetWindowPrefixes(metrics, readingTime(item), now)
  if (config.provider === 'claude_code') {
    // Imported through T3 Code, only an attributed binding may show earlier values.
    const sections = claudeCodeLimitSections(display, now, { retain: !isT3Source(config) || t3Attributed(display?.raw?.t3_code) })
    const shown = new Set(sections.flatMap(({ key }) => ['remaining_percent', 'used_percent', 'reset_at'].map((suffix) => `${key}_${suffix}`)))
    return {
      sections: withPace(item, sections, now),
      metrics: metrics.filter((metric) => !shown.has(metric.label)),
      resetPrefixes,
    }
  }
  const builder = SECTION_BUILDERS[config.provider]
  if (!builder) return { sections: [], metrics, resetPrefixes }
  const built = builder.build(metrics, isT3Source(config) ? undefined : display?.raw?.quota_windows)
  const sections = isT3Source(config)
    ? withT3Windows(built, display?.raw?.t3_code, now)
    : expireDirectSections(built, resetPrefixes, builder.bar)
  return {
    // A reset window's bar, if any, is its last known value; it has no share.
    sections: withPace(item, sections.map((section) => ({ ...section, bar: section.status === 'expired' ? section.bar ?? null : section[builder.bar] })), now),
    metrics: metrics.filter((metric) => !builder.labels.includes(metric.label)),
    resetPrefixes,
  }
}

function hasUsageValue({ label, value }, provider) {
  if (value === null || value === undefined || value === '') return false
  // Every metric of a custom endpoint was chosen by the user as its reading.
  if (provider === 'custom_http') return true
  if (typeof value === 'boolean' || label.endsWith('_reset_at') || DESCRIPTIVE_METRICS.has(label)) return false
  return typeof value !== 'object' || Object.keys(value).length > 0
}

function windowNote(section, now) {
  const age = formatAge(secondsSince(section.observedAt, now))
  const notes = {
    stale: age ? `Out of date, last changed or reported ${age}` : 'Out of date',
    last_known: age ? `No recent change, last changed ${age}` : 'No recent change',
    missing: 'Expected, but its usage is missing',
    expired: section.retained ? 'Has reset; last known value shown until a new reading' : 'Has reset; waiting for a new reading',
    unavailable: 'Not reported',
  }
  return [notes[section.status], section.conflict ? 'Conflicting reports' : null].filter(Boolean).join('. ') || null
}

const ERROR_GUIDANCE = {
  authentication: 'Replace or reauthorize the credential under Settings → Connected providers, then select Retry there.',
  account_access: 'Give the credential the access it needs, then select Retry under Settings → Connected providers.',
  configuration: 'Correct the connection under Settings → Connected providers, then select Retry there.',
  rate_limit: 'Wait for the limit to clear. The next refresh tries again.',
  network: 'Check that the provider can be reached from the server. The next refresh tries again.',
  timeout: 'Check that the provider can be reached from the server. The next refresh tries again.',
  upstream_http: 'The provider may have an outage. The next refresh tries again.',
}
const DEFAULT_ERROR_GUIDANCE = 'Select Retry under Settings → Connected providers. If it keeps failing, check the server logs.'
const DISABLED_GUIDANCE = 'Collection is switched off. Turn on API for it under Settings → Connected providers.'

// Failures that waiting does not fix.
const ACTION_CATEGORIES = new Set(['authentication', 'account_access', 'configuration'])

const T3_GUIDANCE = {
  offline: 'Check the connection under Settings → T3 Code. It retries by itself unless the address or token is refused.',
  paused: 'Enable the connection under Settings → T3 Code.',
  account_changed: 'Sign in to the bound account in T3 Code, or import the new account under Settings → T3 Code.',
  unconfirmed: 'Import the account again under Settings → T3 Code to confirm it.',
  disconnected: 'Connect T3 Code again, or switch to the direct source, under Settings.',
}
const T3_DEFAULT_GUIDANCE = 'The dashboard imports a new reading as soon as T3 Code has one.'

function directHealth(item, { failing }) {
  const { config, health, latest } = item
  const error = failing ? providerErrorSummary(health) : null
  const problem = failing ? error?.message || health?.latest_error || latest?.error || 'The latest refresh failed.' : null
  const facts = [{ label: 'Source', value: 'Direct connection' }]
  facts.push({ label: 'Last successful update', at: health?.last_success_at })
  if (health?.last_attempt_at && health.last_attempt_at !== health.last_success_at) {
    facts.push({ label: 'Last attempt', at: health.last_attempt_at })
  }
  if (failing && health?.last_failure_at) {
    facts.push({ label: 'Last failure', at: health.last_failure_at, suffix: health.consecutive_failures > 1 ? `${health.consecutive_failures} in a row` : null })
  }
  if (error?.httpStatus != null) facts.push({ label: 'HTTP status', value: String(error.httpStatus) })
  const needsAction = failing && ACTION_CATEGORIES.has(error?.category)
  return {
    facts,
    problem,
    guidance: failing ? ERROR_GUIDANCE[error?.category] || DEFAULT_ERROR_GUIDANCE : null,
    critical: needsAction ? (isAuthenticationError(error) ? providerErrorActionLabel(error) : problem) : null,
    waiting: 'Poll the provider from the dashboard to fetch the first reading.',
    disabled: config.is_enabled === false,
    refreshing: !failing,
  }
}

function t3Health(item) {
  const view = displaySnapshot(item)?.raw?.t3_code
  const facts = view
    ? t3StatusLines(view).map((line) => (line.label === 'Updated by T3 Code' ? { label: line.label, at: view.observed_at } : line))
    : [{ label: 'Source', value: 'T3 Code' }]
  if (item.health?.last_attempt_at) facts.push({ label: 'Last connection attempt', at: item.health.last_attempt_at })
  if (item.health?.consecutive_failures && item.health.last_failure_at) facts.push({ label: 'Last failure', at: item.health.last_failure_at })
  return {
    facts,
    sourceLive: view?.state === 'current',
    title: view && view.state !== 'current' ? bindingState(view.state).label : null,
    problem: view?.message || item.health?.latest_error || null,
    guidance: view?.problem === 'needs_usage_access'
      ? 'Allow access to this account\'s usage in T3 Code.'
      : T3_GUIDANCE[view?.state] || T3_DEFAULT_GUIDANCE,
    critical: view?.needs_action ? view.message : null,
    waiting: 'Waiting for the first quota reading from T3 Code.',
    disabled: item.config.is_enabled === false,
    // Attributed, enabled, connected and without a problem: T3 Code passes on the next reading.
    refreshing: t3Attributed(view) && T3_REFRESHING_STATES.has(view.state) && !view.problem,
  }
}

// T3 binding states set only by the windows, in which a new reading follows a reset.
const T3_REFRESHING_STATES = new Set(['current', 'partly_stale', 'stale', 'expired'])
// Collector states in which it is online and reporting usable quota.
const COLLECTOR_REFRESHING_STATES = new Set(['connected', 'last_known', 'partly_stale', 'stale', 'expired'])

function collectorHealth(item, now) {
  const view = displaySnapshot(item)?.raw?.collector
  const meta = collectorStateMeta(view)
  const reporting = ['connected', 'last_known'].includes(view?.state)
  const live = reporting && !view.uncertain && !view.incomplete
  return {
    facts: [{ label: 'Source', value: 'Claude Code collector' }, ...claudeCodeStatusLines(view)],
    sourceLive: live,
    title: !view || live ? null : reporting ? (view.uncertain ? 'Uncertain' : 'Incomplete') : meta.label,
    problem: view?.message || item.health?.latest_error || null,
    guidance: view?.uncertain
      ? 'Open Claude Code sessions reported different values. The highest is shown until it rises again or the window resets.'
      : reporting ? 'It may clear with the next Claude Code response. If it stays, check for a collector update.' : meta.detail,
    critical: ['disconnected', 'invalid_data'].includes(view?.state) ? view.message : null,
    waiting: view?.message || meta.detail,
    disabled: item.config.is_enabled === false,
    // A rejected newest report is a problem, not a wait.
    refreshing: COLLECTOR_REFRESHING_STATES.has(view?.state) && !view?.incomplete && !collectorSilent(item, now),
  }
}

// Claude Code only reports quota while it is used, and never says when it was
// measured. A pause is normal, so it is no warning, but it is not "live" either.
function collectorPause(item, sections, now) {
  const view = displaySnapshot(item)?.raw?.collector
  if (!sections.some((section) => section.status === 'last_known')) {
    return { title: 'Live', summary: 'Every reported window changed recently.', guidance: null, steady: false }
  }
  // A report time that cannot be read proves no recent activity.
  const reported = parseTimestamp(view?.last_payload_at)
  const active = reported !== null && now - reported < CLAUDE_CODE_ACTIVE_MS
  return {
    title: active ? 'Unchanged' : 'Idle',
    summary: active
      ? 'Claude Code reported recently, but not every quota value has changed since.'
      : 'The collector is connected, and Claude Code has not reported for a while. That is normal between sessions.',
    guidance: 'A connected collector does not prove that the quota is current. Use on other devices shows up after the next Claude Code response here.',
    steady: true,
  }
}

// Whether time alone, or a failed refresh, has cast doubt on a direct reading.
function readingState(item, now) {
  const { config, latest } = item
  const health = item.health || {}
  const direct = !isT3Source(config) && !isCollector(config)
  return {
    direct,
    failing: direct && Boolean(health.latest_error || health.latest_error_details || latest?.error || latest?.status === 'error'),
    outdated: health.status === 'stale' || (health.status === 'healthy' && passed(health.fresh_until, now)),
  }
}

export const RESET_CREDITS_METRIC = 'reset_credits_available'
// Sources that report banked manual resets: direct Codex, and Codex or Claude
// Code through T3 Code. The Claude Code collector never sees them.
const RESET_CREDIT_PROVIDERS = new Set(['codex', 'claude_code'])
const isCount = (value) => Number.isInteger(value) && value >= 0
// T3 states set only by the windows: attributed, enabled, connected and without a
// problem in the newest reading. Banked credits do not age with the windows.
const T3_CREDIT_STATES = new Set(['current', 'partly_stale', 'stale', 'expired', 'awaiting'])

// Whether a metric is the reset-credit count that cards show in their header.
export const isResetCreditMetric = (provider, label) => label === RESET_CREDITS_METRIC && RESET_CREDIT_PROVIDERS.has(provider)

/**
 * The reset credits to show on a card: `{ count, current }`, or null when the
 * source does not report them, did not in its newest reading, or sent a count
 * that is not a whole number of at least 0. `current` is false for a count that
 * is only the last known one: the reading is out of date, failed, or (for T3
 * Code) aged, expired or no longer tied to a live binding. Never a usage value.
 */
export function resetCredits(item, now = Date.now()) {
  const config = item?.config
  if (!RESET_CREDIT_PROVIDERS.has(config?.provider) || isCollector(config)) return null
  const snapshot = displaySnapshot(item)
  if (isT3Source(config)) {
    const view = snapshot?.raw?.t3_code
    const credits = view?.reset_credits
    if (!credits || !isCount(credits.available)) return null
    // Once the soonest credit expires, the count no longer says what is left.
    const unexpired = (credits.expires_at ?? null) === null || ahead(credits.expires_at, now)
    const current = config.is_enabled !== false && credits.status === 'current' && T3_CREDIT_STATES.has(view.state)
      && ahead(credits.fresh_until, now) && unexpired
    return { count: credits.available, current }
  }
  const metric = (snapshot?.metrics || []).find((entry) => entry?.label === RESET_CREDITS_METRIC)
  if (!metric || !isCount(metric.value)) return null
  const { failing, outdated } = readingState(item, now)
  const current = config.is_enabled !== false && !failing && !outdated
    && item.health?.status === 'healthy' && ahead(item.health.fresh_until, now)
  return { count: metric.value, current }
}

export function resetCreditsLabel(credits) {
  return credits ? `Reset credits available: ${credits.count}${credits.current ? '' : ' (last known)'}` : null
}

// The next moment a window, reading or connection on these cards expires.
export function nextExpiry(items, now) {
  const times = (items || []).flatMap((item) => {
    const { metrics = [], raw } = displaySnapshot(item) || {}
    const windows = Object.values({ ...raw?.t3_code?.windows, ...raw?.collector?.windows })
    const credits = raw?.t3_code?.reset_credits
    return [
      item.health?.fresh_until,
      credits?.fresh_until,
      credits?.expires_at,
      ...(metrics || []).filter(({ label }) => isWindowEnd(label)).map(({ value }) => value),
      ...windows.flatMap((window) => [window?.resets_at, window?.fresh_until]),
    ].map(parseTimestamp)
  }).filter((time) => time !== null && time > now)
  return times.length ? Math.min(...times) : null
}

/**
 * Splits threshold alerts into those that still describe a quota window and those
 * that no longer do, by the same rule as the backend, but at the page's own time.
 * Only a new reading can raise an alert again.
 */
export function currentAlerts(item, now = Date.now()) {
  const { sections, resetPrefixes } = quotaDisplay(item, now)
  const status = new Map(sections.map((section) => [section.key, section.status]))
  const isOutdated = ({ metric }) => {
    if (inResetWindow(metric, resetPrefixes)) return true
    // Imported credits belong to the account, not a window: current only while the count is.
    if (isT3Source(item.config) && metric === RESET_CREDITS_METRIC) return !resetCredits(item, now)?.current
    const windowStatus = status.get(/^(.+)_(remaining|used)_percent$/.exec(metric)?.[1])
    return isT3Source(item.config) ? windowStatus !== 'current' : windowStatus === 'expired'
  }
  const alerts = (item.alerts || []).filter((alert) => !isOutdated(alert))
  const ended = (item.alerts || []).filter((alert) => isOutdated(alert) && alert.alert_state !== 'normal')
  return { alerts, state: mostSevereAlert(alerts), historical: [...(item.historical_alerts || []), ...ended] }
}

const windowKey = (metric) => metric.replace(/_(remaining_percent|used_percent|remaining|usage)$/, '')

// Share of a quota used, from whichever of its metrics the provider reports.
function usedPercent(metrics, names) {
  const values = new Map(metrics.map((entry) => [entry.label, entry]))
  for (const name of names) {
    const { value, unit, maximum } = values.get(name) || {}
    if (typeof value !== 'number') continue
    const left = /(^|_)remaining(_|$)/.test(name)
    if (unit === '%' || name.endsWith('_percent')) return left ? 100 - value : value
    const limit = maximum ?? values.get(name.replace(/_remaining$/, '_limit'))?.value ?? values.get('limit')?.value
    if (left && limit > 0) return ((limit - value) / limit) * 100
  }
  return null
}

/**
 * The quota windows of a provider as the latest stored reading has them, in the
 * shape of the analytics overview. ``rows`` are the overview's own windows: they
 * give the order and names, but their values are as old as the page's last load.
 */
export function currentQuotaWindows(item, rows = [], now = Date.now()) {
  if (!item) return rows
  const { sections, resetPrefixes } = quotaDisplay(item, now)
  const metrics = displaySnapshot(item)?.metrics || []
  const { direct, failing, outdated } = readingState(item, now)
  const byKey = new Map(sections.map((section) => [section.key, section]))
  const names = new Map(rows.map((row) => [windowKey(row.metric), row]))
  for (const { key, status, title } of sections) {
    // A window that was never reported has nothing to show here.
    if (!names.has(key) && status !== 'unavailable') names.set(key, { metric: `${key}_used_percent`, label: title })
  }
  const collector = displaySnapshot(item)?.raw?.collector
  // Each collector window has its own status; only the whole collector going
  // quiet makes every one of them stale.
  const silent = isCollector(item.config) && collectorSilent(item, now)
  return [...names].map(([key, row]) => {
    const section = byKey.get(key)
    const expired = section ? section.status === 'expired' : inResetWindow(row.metric, resetPrefixes)
    const used = expired ? null : section?.usedPercent ?? usedPercent(metrics, [`${key}_used_percent`, `${key}_remaining_percent`, row.metric])
    const reportedRemaining = metrics.find(({ label }) => label === `${key}_remaining_percent`)?.value
    const known = used !== null
    const conflict = known ? collector?.windows?.[key]?.conflict : null
    const resetAt = metrics.find(({ label }) => label === (row.metric === 'usage_percent' ? 'billing_period_end' : `${key}_reset_at`))?.value
    return {
      metric: row.metric,
      label: section?.title ?? row.label,
      source: row.source,
      used_pct: used,
      remaining_pct: known ? (Number.isFinite(reportedRemaining) ? reportedRemaining : Math.max(0, 100 - used)) : null,
      overage_pct: known ? Math.max(0, used - 100) : null,
      reset_at: (!expired && resetAt) || null,
      observed_at: section?.observedAt || readingTime(item),
      is_expired: expired,
      // A reset window's last known value, for display only: never a share or a pace.
      last_known: expired && section?.retained ? { bar: section.bar, label: section.remainingLabel } : null,
      is_stale: known && (section?.status === 'stale' || silent || (direct && (failing || outdated))),
      is_uncertain: Boolean(conflict),
      // Only a usable share is quoted; an incomplete conflict stays uncertain.
      conflicting_used_pct: conflict ? conflictPercent(conflict) : null,
      // Only windows on the card have a pace; an overview row alone has no timing.
      pace: (!expired && section?.pace) || null,
    }
  })
}

/**
 * Returns `{ level, steady, title, summary, problem, guidance, critical, facts, windows }`.
 *
 * - `live`: every reported reading is current and trustworthy. `steady` means that
 *   nothing is wrong, but no new reading is arriving either.
 * - `degraded`: something is stale, partial or uncertain, but a reading remains.
 * - `unavailable`: no usable reading remains.
 *
 * Usage itself never matters: 0% and 100% are both valid readings.
 */
export function providerHealth(item, now = Date.now()) {
  const { config } = item
  const health = item.health || {}
  const { sections, metrics: listed, resetPrefixes } = quotaDisplay(item, now)
  const { direct, failing, outdated } = readingState(item, now)

  // Windows a provider reports but the card does not group into a section.
  const sectionKeys = sections.map((section) => `${section.key}_`)
  const extraReset = resetPrefixes.filter((prefix) => !sectionKeys.includes(prefix))
  const extraMissing = config.provider === 'custom_http' ? [] : missingPrefixes(listed).filter((prefix) => !sectionKeys.includes(prefix) && !extraReset.includes(prefix))
  const windows = [
    ...sections,
    ...extraReset.map((prefix) => ({
      key: prefix,
      title: windowTitle(prefix),
      status: 'expired',
      retained: listed.some((metric) => isLastKnownMetric(metric, [prefix]) && hasUsageValue(metric, config.provider)),
    })),
    ...extraMissing.map((prefix) => ({ key: prefix, title: windowTitle(prefix), status: 'missing' })),
  ]
  const isUsable = (section) => !['expired', 'unavailable', 'missing'].includes(section.status)
  const usable = sections.some(isUsable) || listed.some((metric) => hasUsageValue(metric, config.provider)
    && !inResetWindow(metric.label, resetPrefixes)
    // Beside quota windows, only another window's percentage is a quota reading.
    && (sections.length === 0 || /_(remaining|used)_percent$/.test(metric.label)))

  const source = direct ? directHealth(item, { failing }) : isT3Source(config) ? t3Health(item) : collectorHealth(item, now)

  const affected = windows.filter((section) => ['stale', 'expired', 'missing'].includes(section.status) || section.conflict)
  // Without a deadline nothing says how long the reading may count as current.
  const unproven = health.status === 'healthy' ? parseTimestamp(health.fresh_until) === null : !['stale', 'error', 'never_connected'].includes(health.status)
  // The backend decides this, because only it knows what an adapter should report.
  const partial = direct && !failing && health.is_partial === true
  // Waiting for the reading after a reset is no failure, but only when that is all
  // there is: every reported window has reset (a missing one, a partial answer or
  // an overdue direct reading is a problem), one keeps a last known value, and the
  // source passes on new readings by itself. Old values never make a card live.
  const reported = windows.filter((section) => section.status !== 'unavailable')
  const awaiting = !usable && !partial && !(direct && outdated)
    && reported.length > 0 && reported.every((section) => section.status === 'expired')
    && reported.some((section) => section.retained)
    && source.refreshing && !source.critical && !source.disabled && health.status !== 'error'
  const live = usable && health.status === 'healthy' && !outdated && !unproven && !failing && !partial
    && affected.length === 0 && (direct || source.sourceLive)

  let level = 'degraded'
  let steady = false
  let title
  let summary
  let { guidance } = source
  if (live) {
    level = 'live'
    title = 'Live'
    summary = 'Every reported reading is current.'
    guidance = null
    if (isCollector(config)) ({ title, summary, guidance, steady } = collectorPause(item, sections, now))
  } else if (awaiting) {
    title = 'Awaiting refresh'
    summary = 'A quota window has reset. Its last known usage is shown until a new reading arrives.'
    if (direct) guidance = outdated ? 'Poll the provider from the dashboard, and check that automatic polling is running.' : 'A new reading arrives with the next refresh.'
  } else if (!usable) {
    level = 'unavailable'
    const waiting = !failing && health.status === 'never_connected'
    title = source.title || (waiting ? 'Not connected' : 'No usable data')
    summary = waiting && !source.problem && !source.disabled ? source.waiting : 'No usable reading is available.'
    if (partial) guidance = 'The provider answered without usable values. Check the connection under Settings → Connected providers.'
    else if (!guidance && !waiting) guidance = 'A new reading arrives with the next refresh.'
  } else if (source.title) {
    title = source.title
    summary = source.problem ? null : 'The last known usage is shown.'
  } else if (failing) {
    title = 'Refresh failed'
    summary = 'The last known usage is shown.'
  } else if (affected.length > 0) {
    const allOld = affected.length === windows.filter((section) => section.status !== 'unavailable').length
    const missing = affected.every((section) => section.status === 'missing')
    title = missing ? 'Incomplete' : allOld ? 'Stale' : 'Partly out of date'
    summary = missing ? 'The usage of a quota window is missing from the latest reading.' : 'Some quota windows are not current.'
    if (direct) guidance = 'A new reading arrives with the next refresh.'
  } else if (outdated) {
    title = 'Stale'
    summary = 'No newer reading has arrived in the expected time.'
    if (direct) guidance = 'Poll the provider from the dashboard, and check that automatic polling is running.'
  } else if (partial) {
    title = 'Incomplete'
    summary = 'The provider answered, but reported a problem with part of its data.'
    guidance = 'Compare the values with the provider\'s own usage page.'
  } else {
    title = 'Uncertain'
    summary = 'There is not enough information to tell whether this reading is current.'
    guidance = 'Refresh the page. If this stays, check the connection under Settings.'
  }
  if (source.disabled && !live && !source.critical) guidance = DISABLED_GUIDANCE

  return {
    level,
    steady,
    title,
    summary,
    problem: live ? null : source.problem,
    guidance,
    critical: live ? null : source.critical,
    facts: source.facts.map(({ label, value, at, suffix }) => ({
      label,
      value: value ?? (at ? [formatDateTime(at), formatAge(secondsSince(at, now)), suffix].filter(Boolean).join(' · ') : 'Never'),
    })),
    windows: windows.map((section) => ({ title: section.title, note: windowNote(section, now) })).filter((section) => section.note),
  }
}
