// Pure helpers for T3 Code connections and the provider cards fed by them.
import { parseTimestamp } from './quotaPacing.js'
import { expiredWindow, formatDateTime, formatRelativeReset, lastKnownCapacity, t3WindowStatus } from './usageFormat.js'

export const T3_DOCS_URL = 'https://skulldorom.github.io/usage-dashboard/docs/integrations/t3-code.html'
export function t3SessionCommands(baseDir) {
  // POSIX shell argument. Keep the path literal, including spaces and apostrophes.
  const location = baseDir ? ` --base-dir '${baseDir.replaceAll("'", "'\"'\"'")}'` : ''
  return {
    issue: `t3 auth session issue${location} --scope orchestration:read --ttl 90d --label usage-dashboard --token-only`,
    list: `t3 auth session list${location}`,
    revoke: `t3 auth session revoke${location} SESSION_ID`,
  }
}
const EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000

export const isT3Source = (config) => config?.source === 't3_code'

// Providers an account may be imported as. One that another connection already
// feeds is left out, unless the backend named it as a possible duplicate.
export function importTargets(configs, account, connection, measured, named = []) {
  return configs.filter((config) => config.provider === account.provider && (
    !isT3Source(config)
    || !measured.has(config.id)
    || config.id === account.config_id
    || named.includes(config.id)
    || connection.bindings.some((binding) => binding.config_id === config.id && binding.instance_id === account.instance_id)
  ))
}

export const emptyConnectionForm = () => ({
  name: 'T3 Code',
  base_url: '',
  token: '',
  trusted_private: false,
  is_enabled: true,
  sync_interval_seconds: 60,
  stale_after_minutes: 15,
})

export const connectionToForm = (connection) => ({
  ...Object.fromEntries(Object.keys(emptyConnectionForm()).map((key) => [key, connection[key]])),
  token: '',
})

// A blank token means "keep the stored one", so it is left out, never sent.
export function candidatePayload(form, saved) {
  const token = form.token.trim()
  const payload = { base_url: form.base_url.trim(), trusted_private: form.trusted_private }
  if (token) payload.token = token
  if (saved) {
    payload.revision = saved.revision
    if (form.confirm_token_reuse && connectionMoved(form, saved)) payload.confirm_token_reuse = true
    if (form.confirm_environment_change && token) payload.confirm_environment_change = true
  }
  return payload
}

export function connectionPayload(form, saved) {
  return {
    ...candidatePayload(form, saved),
    name: form.name.trim(),
    is_enabled: form.is_enabled,
    sync_interval_seconds: Number(form.sync_interval_seconds),
    stale_after_minutes: Number(form.stale_after_minutes),
  }
}

export function connectionMoved(form, saved) {
  return Boolean(saved && form.base_url.trim().replace(/\/$/, '') !== saved.base_url)
}

export function connectionProblem(form, saved) {
  const within = (value, low, high) => Number.isInteger(Number(value)) && Number(value) >= low && Number(value) <= high
  if (!form.name.trim()) return 'Enter a name.'
  if (!form.base_url.trim()) return 'Enter the server address.'
  if (!saved && !form.token.trim()) return 'Enter a token.'
  if (connectionMoved(form, saved)) {
    const https = /^https:/i.test(form.base_url.trim())
    if (!https && saved.base_url.startsWith('https:')) return 'An existing HTTPS connection cannot move to HTTP.'
    if (!form.token.trim() && !https) return 'A stored token can only move to a new HTTPS address.'
    if (!form.token.trim() && !form.confirm_token_reuse) return 'Authorize using the stored token at this address.'
  }
  if (/^http:/i.test(form.base_url.trim()) && !form.trusted_private) return 'Plain http needs the trusted private network setting.'
  if (!within(form.sync_interval_seconds, 30, 3600)) return 'The sync interval must be 30 to 3600 seconds.'
  if (!within(form.stale_after_minutes, 5, 1440)) return 'The stale threshold must be 5 to 1440 minutes.'
  return null
}

const CONNECTION_STATUS = {
  connected: { color: 'success', label: 'Connected' },
  connecting: { color: 'info', label: 'Connecting' },
  disabled: { color: 'default', label: 'Disabled' },
  error: { color: 'error', label: 'Not connected' },
}
export const connectionStatus = (connection) => CONNECTION_STATUS[connection.status] || CONNECTION_STATUS.error

export function tokenExpiry(connection, now = Date.now()) {
  const expires = parseTimestamp(connection.token_expires_at)
  if (expires === null) return null
  const left = expires - now
  if (left <= 0) return { warning: true, text: 'The token has expired. Create a new one and edit the connection.' }
  const text = `Token expires ${formatDateTime(connection.token_expires_at)}`
  return { warning: left <= EXPIRY_WARNING_MS, text }
}

const BINDING_STATE = {
  current: { color: 'success', label: 'Current' },
  stale: { color: 'warning', label: 'Stale' },
  partly_stale: { color: 'warning', label: 'Partly out of date' },
  expired: { color: 'warning', label: 'Window reset' },
  offline: { color: 'warning', label: 'Offline' },
  paused: { color: 'default', label: 'Paused' },
  awaiting: { color: 'info', label: 'Waiting' },
  unavailable: { color: 'warning', label: 'No new reading' },
  failed: { color: 'error', label: 'Import failed' },
  account_changed: { color: 'error', label: 'Account changed' },
  unconfirmed: { color: 'error', label: 'Confirm account' },
  disconnected: { color: 'error', label: 'Disconnected' },
}
export const bindingState = (state) => BINDING_STATE[state] || BINDING_STATE.disconnected
export const needsConfirmation = (binding) => ['account_changed', 'unconfirmed'].includes(binding.state)

export function syncNotice(result) {
  switch (result.outcome) {
    case 'complete':
      return { severity: 'success', text: 'Imported what T3 Code currently holds.' }
    case 'partial':
      return { severity: 'warning', text: `${result.failed_imports} of ${result.bindings.length} import(s) failed. The others are up to date with T3 Code.` }
    case 'unconfirmed':
      return { severity: 'warning', text: 'The sync did not finish in time or could not be saved. It is tried again automatically.' }
    default:
      return { severity: 'error', text: result.error_message || 'T3 Code is not connected yet.' }
  }
}

// Tells apart when T3 last updated the reading and when it was copied here.
export function t3StatusLines(view) {
  if (!view) return []
  const when = (value) => (value ? formatDateTime(value) : 'Never')
  return [
    { label: 'Source', value: view.connection_name ? `T3 Code (${view.connection_name})` : 'T3 Code (connection removed)' },
    { label: 'Updated by T3 Code', value: when(view.observed_at) },
    { label: 'Imported', value: when(view.imported_at) },
  ]
}

const NOTES = {
  stale: 'Stale: last known value.',
  expired: 'This window has reset. Waiting for a new reading from T3 Code.',
  missing: 'The provider reported this window without its usage.',
}

// Binding states in which the backend's ``binding_view`` has established that the
// stored reading is the bound account's: every state but ``account_changed``,
// ``unconfirmed`` and ``disconnected`` (its ``_UNATTRIBUTED_STATES``). Offline,
// paused or failed bindings keep their account. An absent, unknown or malformed
// state proves nothing, so a reset window shows no last known value then.
const ATTRIBUTED_STATES = new Set(['current', 'partly_stale', 'stale', 'expired', 'offline', 'paused', 'awaiting', 'unavailable', 'failed'])

// The value a reset T3 Code window may still show, or null. Only the bound
// account's own last reading counts; the server clears it when the binding,
// account or environment changes.
export const t3Attributed = (view) => Boolean(view) && typeof view === 'object' && ATTRIBUTED_STATES.has(view.state)

export function t3LastKnown(view, window) {
  return t3Attributed(view) ? lastKnownCapacity(window?.last_used_percent, null) : null
}

// Adds each window's own state to the provider's sections. A window that reset
// while the page was open keeps only its last known value, dimmed, never as current.
// A window T3 Code lists without a value is missing: never live, zero or reset (#317).
// Only T3's own reset time or status says a window reset.
export function withT3Windows(sections, view, now = Date.now()) {
  if (!view) return sections
  const titles = { session: '5-Hour Usage Limit', five_hour: '5-Hour Usage Limit', weekly: 'Weekly Usage Limit', monthly: 'Monthly Usage Limit', credit_limit: 'Monthly Credit Limit' }
  const byKey = new Map(sections.map((section) => [section.key, section]))
  // A window entry that is not an object says nothing about the window.
  return Object.entries(view.windows || {}).filter(([, window]) => window && typeof window === 'object').map(([key, window]) => {
    const status = t3WindowStatus(window, now)
    const expired = status === 'expired'
    const section = byKey.get(key)
    const title = section?.title || titles[key] || key
    if (expired) return expiredWindow({ key, title }, t3LastKnown(view, window), NOTES.expired)
    if (!section?.remainingLabel) {
      return {
        ...section, key, title, status: 'missing', observedAt: window.observed_at,
        remaining: null, remainingPercent: null, percent: null, usedPercent: null,
        remainingLabel: 'Unavailable', resetLabel: section?.resetLabel ?? null, relativeLabel: null, note: NOTES.missing,
      }
    }
    return { ...section, status, observedAt: window.observed_at, relativeLabel: formatRelativeReset(window.resets_at, now), note: NOTES[status] || null }
  })
}

export function accountTitle(account) {
  return [account.name || account.instance_id, account.plan, account.hint].filter(Boolean).join(' · ')
}
