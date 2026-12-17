// Pure helpers for the Claude Code collector onboarding dialog and cards.
import { appVersion } from './appVersion.js'
import { formatDateTime, formatRelativeReset, formatResetTime } from './usageFormat.js'

export const CLAUDE_CODE_DOCS_URL = 'https://skulldorom.github.io/usage-dashboard/docs/configuration/claude-code-collector.html'
export const COLLECTOR_FILE = 'claude_code_collector.py'

const RAW_BASE = 'https://raw.githubusercontent.com/Skulldorom/usage-dashboard'

// Wording keeps "the collector is online" apart from "quota has been received".
export const COLLECTOR_STATES = {
  awaiting_collector: { severity: 'info', label: 'Waiting for the collector', detail: 'No collector has connected with the current credential yet.' },
  awaiting_data: { severity: 'info', label: 'Connected, waiting for first quota', detail: 'The collector is connected. Quota arrives after Claude Code next receives a response in your normal use.' },
  connected: { severity: 'success', label: 'Receiving quota', detail: 'A valid quota snapshot was received.' },
  last_known: { severity: 'success', label: 'Last known quota', detail: 'The collector is online. Quota has not changed recently, for example because Claude Code is idle.' },
  stale: { severity: 'warning', label: 'Stale quota', detail: 'The collector is online, but quota has not changed for several hours. Usage on other devices may be missing.' },
  expired: { severity: 'warning', label: 'Window reset, waiting for new quota', detail: 'The last reported window has reset. New values arrive with your next Claude Code response.' },
  collector_offline: { severity: 'warning', label: 'Collector offline', detail: 'The collector stopped reporting. Check its service on the Claude Code machine.' },
  invalid_data: { severity: 'error', label: 'Quota data not usable', detail: 'Claude Code reported quota in an unexpected format. Check for a collector update.' },
  disconnected: { severity: 'error', label: 'Disconnected', detail: 'The credential was revoked. Generate a new one to reconnect.' },
}

export function collectorStateMeta(view) {
  return COLLECTOR_STATES[view?.state] || COLLECTOR_STATES.awaiting_collector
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
    service: [
      `${script} service`,
      `systemctl --user daemon-reload && systemctl --user enable --now usage-dashboard-claude-collector`,
    ].join('\n'),
    pause: [`${script} disable`, `${script} enable`].join('\n'),
    uninstall: [
      `systemctl --user disable --now usage-dashboard-claude-collector`,
      `${script} uninstall --purge`,
    ].join('\n'),
  }
}

const CLAUDE_CODE_WINDOWS = [
  { prefix: 'five_hour', title: '5-hour usage limit', includeDate: false },
  { prefix: 'weekly', title: 'Weekly usage limit', includeDate: true },
]

export const CLAUDE_CODE_LIMIT_METRIC_LABELS = CLAUDE_CODE_WINDOWS.flatMap(({ prefix }) =>
  ['remaining_percent', 'used_percent', 'reset_at'].map((suffix) => `${prefix}_${suffix}`))

const WINDOW_NOTES = {
  unavailable: 'Not reported by Claude Code yet.',
  expired: 'This window has reset. Waiting for new data from Claude Code.',
  stale: 'Stale: no change reported for several hours.',
  last_known: 'Last known value.',
}

function trimPercent(value) {
  return `${Number(value.toFixed(1))}%`
}

// Both windows are always listed, so a missing or reset one is visibly
// unavailable instead of disappearing or looking like a full allowance.
export function claudeCodeLimitSections(snapshot, now = Date.now()) {
  const byLabel = new Map((snapshot?.metrics || []).map((metric) => [metric.label, metric.value]))
  const views = snapshot?.raw?.collector?.windows || {}
  return CLAUDE_CODE_WINDOWS.map(({ prefix, title, includeDate }) => {
    const view = views[prefix] || {}
    const used = byLabel.get(`${prefix}_used_percent`)
    const resetAt = byLabel.get(`${prefix}_reset_at`) || view.resets_at || null
    // The page can stay open past a reset, so re-check against the clock here.
    const expired = view.status === 'expired' || (resetAt !== null && new Date(resetAt).getTime() <= now)
    const open = !expired && typeof used === 'number'
    const status = expired ? 'expired' : open ? view.status : 'unavailable'
    return {
      key: prefix,
      title,
      status,
      remaining: open ? 100 - used : null,
      remainingLabel: open ? `${trimPercent(used)} used / ${trimPercent(100 - used)} remaining` : 'Unavailable',
      resetLabel: open ? formatResetTime(resetAt, { includeDate }) : null,
      relativeLabel: open ? formatRelativeReset(resetAt, now) : null,
      note: WINDOW_NOTES[status] || null,
    }
  })
}

export function claudeCodeStatusLines(view) {
  const when = (value) => (value ? formatDateTime(value) : 'Never')
  return [
    { label: 'Collector', value: collectorStateMeta(view).label },
    { label: 'Collector last seen', value: when(view?.last_heartbeat_at) },
    { label: 'Last Claude Code report', value: when(view?.last_payload_at) },
    { label: 'Quota last changed', value: when(view?.last_changed_at) },
  ]
}

export function subscriptionCommitment(config) {
  if (config?.pricing_model !== 'subscription' || config.subscription_amount === null || config.subscription_amount === undefined) return null
  const amount = Number(config.subscription_amount)
  if (!Number.isFinite(amount)) return null
  const period = config.billing_cadence === 'yearly' ? 'year' : 'month'
  return `${amount.toFixed(2)} ${config.subscription_currency || 'USD'} / ${period}`
}
