import { quotaCapacity, quotaCapacityLabel } from './quotaCapacity.js'
// Pure helpers for the Claude Code collector onboarding dialog and cards.
import { appVersion } from './appVersion.js'
import { parseTimestamp } from './quotaPacing.js'
import { expiredWindow, formatDateTime, formatRelativeReset, formatResetTime, lastKnownCapacity, t3WindowStatus } from './usageFormat.js'
import { t3Attributed } from './t3Code.js'

export const CLAUDE_CODE_DOCS_URL = 'https://skulldorom.github.io/usage-dashboard/docs/configuration/claude-code-collector.html'
export const COLLECTOR_FILE = 'claude_code_collector.py'

const RAW_BASE = 'https://raw.githubusercontent.com/Skulldorom/usage-dashboard'

// Wording keeps "the collector is online" apart from "quota has been received".
export const COLLECTOR_STATES = {
  awaiting_collector: { severity: 'info', label: 'Waiting for the collector', detail: 'No collector has connected with the current credential yet.' },
  awaiting_data: { severity: 'info', label: 'Connected, waiting for quota', detail: 'The collector is connected. Quota arrives after Claude Code next receives a response in your normal use.' },
  connected: { severity: 'success', label: 'Quota changed recently', detail: 'Every reported window changed recently. Claude Code does not say when Anthropic measured it.' },
  last_known: { severity: 'success', label: 'No recent quota change', detail: 'The collector is online and no window is out of date. A percentage stays the same while Claude Code is idle.' },
  partly_stale: { severity: 'warning', label: 'One window is out of date', detail: 'The collector is online, but one of the two windows has reset or has not changed for several hours. New values arrive with your next Claude Code response.' },
  stale: { severity: 'warning', label: 'Stale quota', detail: 'The collector is online, but quota has not changed for several hours. Usage on other devices may be missing.' },
  expired: { severity: 'warning', label: 'Window reset, waiting for new quota', detail: 'The last reported window has reset. New values arrive with your next Claude Code response.' },
  collector_offline: { severity: 'warning', label: 'Collector offline', detail: 'The collector stopped reporting. Check its service on the Claude Code machine.' },
  invalid_data: { severity: 'error', label: 'Quota data not usable', detail: 'Claude Code reported quota in an unexpected format. Check for a collector update.' },
  disconnected: { severity: 'error', label: 'Disconnected', detail: 'The credential was revoked. Generate a new one to reconnect.' },
}

export function collectorStateMeta(view) {
  return COLLECTOR_STATES[view?.state] || COLLECTOR_STATES.awaiting_collector
}

// The server explains these cases better than the fixed text can.
export function collectorNotice(view) {
  const useful = view?.state === 'partly_stale' || view?.uncertain || (view?.state === 'awaiting_data' && view.quota_reset_at)
  return useful && view.message ? `${view.message}.` : null
}

// Pins the download to the installed release when this is a release build.
export function collectorDownloadUrl(version) {
  const installed = appVersion(version || 'unknown')
  return `${RAW_BASE}/${installed.kind === 'stable' ? installed.label : 'main'}/collector/claude-code/${COLLECTOR_FILE}`
}

export function collectorNeedsHttps(dashboardUrl) {
  try {
    const url = new URL(dashboardUrl)
    return url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return true
  }
}

// Commands never contain the credential: configure asks for it in a hidden prompt.
export function collectorCommands({ dashboardUrl, version }) {
  const script = `python3 ${COLLECTOR_FILE}`
  return {
    connect: [
      `curl -fsSLO ${collectorDownloadUrl(version)}`,
      `${script} configure --url ${dashboardUrl}`,
      `${script} test`,
    ].join('\n'),
    install: [`${script} install --dry-run`, `${script} install`].join('\n'),
    service: `${script} service`,
    sync: `${script} sync`,
    pause: [`${script} disable`, `${script} enable`].join('\n'),
    uninstall: `${script} uninstall --purge`,
  }
}

const CLAUDE_CODE_WINDOWS = [
  { prefix: 'five_hour', name: '5-hour', title: '5-Hour Usage Limit', includeDate: false },
  { prefix: 'weekly', name: 'Weekly', title: 'Weekly Usage Limit', includeDate: true },
]

// Whether the collector reports says nothing about the age of the quota.
const CONNECTIONS = {
  connected: 'Connected',
  offline: 'Offline',
  awaiting: 'Waiting for the first connection',
  not_configured: 'Not set up',
  revoked: 'Credential revoked',
}

const WINDOW_NOTES = {
  unavailable: 'Not reported by Claude Code yet.',
  expired: 'This window has reset. Waiting for new data from Claude Code.',
  missing: 'The provider reported this window without its usage.',
  stale: 'Stale: no change reported for several hours.',
  last_known: 'Last known value: no recent change.',
}

/**
 * The share another report gave for a window the sources disagree about, or null.
 * Any conflict leaves the window uncertain; only a usable share is ever quoted.
 */
export function conflictPercent(conflict) {
  const value = conflict && typeof conflict === 'object' ? conflict.used_percent : null
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export function conflictNote(conflict) {
  if (!conflict) return null
  const value = conflictPercent(conflict)
  return value === null
    ? 'Uncertain: reports for this window disagree. The highest value is shown.'
    : `Uncertain: another report says ${Number(value.toFixed(1))}% used. The highest value is shown.`
}

// Both windows are always listed, so a missing or reset one is visibly
// unavailable instead of disappearing or looking like a full allowance.
// ``retain: false`` keeps no last known value of a reset window, for a source
// that has not established whose reading it is.
export function claudeCodeLimitSections(snapshot, now = Date.now(), { retain = true } = {}) {
  const byLabel = new Map((snapshot?.metrics || []).map((metric) => [metric.label, metric.value]))
  const t3 = snapshot?.raw?.t3_code
  const views = t3?.windows || snapshot?.raw?.collector?.windows || {}
  const notes = t3 ? {
    unavailable: 'T3 Code has no quota reading for this window yet.',
    expired: 'This window has reset. Waiting for a new reading from T3 Code.',
    missing: 'The provider reported this window without its usage.',
    stale: 'Stale: last known value.',
  } : WINDOW_NOTES
  const modelWindows = Object.keys(t3?.windows || {})
    .filter((key) => key.startsWith('seven_day_'))
    .map((prefix) => ({
      prefix,
      title: `Weekly Usage Limit · ${prefix.slice('seven_day_'.length).split('_').filter(Boolean)
        .map((word) => word[0].toUpperCase() + word.slice(1)).join(' ')}`,
      includeDate: true,
    }))
  return [...CLAUDE_CODE_WINDOWS, ...modelWindows].map(({ prefix, title, includeDate }) => {
    const view = views[prefix] && typeof views[prefix] === 'object' ? views[prefix] : {}
    const used = byLabel.get(`${prefix}_used_percent`)
    const resetAt = byLabel.get(`${prefix}_reset_at`) || view.resets_at || null
    // The page can stay open past a reset, so re-check against the clock here.
    // A reset time that cannot be read is not a reset.
    const resetMs = parseTimestamp(resetAt)
    const expired = view.status === 'expired' || (resetMs !== null && resetMs <= now)
    const capacity = quotaCapacity(used, byLabel.get(`${prefix}_remaining_percent`))
    const open = !expired && capacity !== null
    const freshUntil = parseTimestamp(view.fresh_until)
    const aged = view.status === 'recently_changed' && freshUntil !== null && freshUntil <= now
    // T3 Code readings age from when they were measured, the collector's from
    // when they last changed.
    const known = t3 ? t3WindowStatus(view, now) : aged ? 'last_known' : view.status
    // A window the source lists with a status but sends no value for is a gap in
    // the reading, not one that was never reported.
    const listed = typeof view.status === 'string' && view.status !== 'unavailable'
    const status = expired ? 'expired' : !open ? (listed ? 'missing' : 'unavailable') : known
    if (expired) {
      // The value from before the reset, as reported (T3 Code) or last changed (collector).
      // A window that reset while the page was open still has its metrics.
      const lastKnown = !retain || (t3 && !t3Attributed(t3)) ? null
        : lastKnownCapacity(used, byLabel.get(`${prefix}_remaining_percent`)) ?? lastKnownCapacity(view.last_used_percent, null)
      return expiredWindow({ key: prefix, title, observedAt: (t3 ? view.observed_at : view.last_changed_at) || null }, lastKnown, notes.expired || null)
    }
    return {
      key: prefix,
      title,
      status,
      observedAt: (t3 ? view.observed_at : view.last_changed_at) || null,
      remaining: open ? capacity.remaining : null,
      usedPercent: open ? capacity.used : null,
      // Passed on as sent, so that pacing can say the reset time is unreadable.
      resetAt: open ? resetAt : null,
      bar: open ? capacity.bar : null,
      remainingLabel: open ? quotaCapacityLabel(capacity) : 'Unavailable',
      resetLabel: open ? formatResetTime(resetAt, { includeDate }) : null,
      relativeLabel: open ? formatRelativeReset(resetAt, now) : null,
      note: notes[status] || null,
      conflict: open ? conflictNote(view.conflict) : null,
    }
  })
}

export function claudeCodeStatusLines(view) {
  const when = (value) => (value ? formatDateTime(value) : 'Never')
  return [
    { label: 'Collector', value: CONNECTIONS[view?.connection] || collectorStateMeta(view).label },
    { label: 'Collector last seen', value: when(view?.last_heartbeat_at) },
    { label: 'Last Claude Code report', value: when(view?.last_payload_at) },
    ...CLAUDE_CODE_WINDOWS.map(({ prefix, name }) => ({
      label: `${name} quota last changed`,
      value: when(view?.windows?.[prefix]?.last_changed_at),
    })),
  ]
}

export function subscriptionCommitment(config) {
  if (config?.pricing_model !== 'subscription' || config.subscription_amount === null || config.subscription_amount === undefined) return null
  const amount = Number(config.subscription_amount)
  if (!Number.isFinite(amount)) return null
  const period = config.billing_cadence === 'yearly' ? 'year' : 'month'
  return `${amount.toFixed(2)} ${config.subscription_currency || 'USD'} / ${period}`
}
