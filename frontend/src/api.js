const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api'
const V1 = `${API_BASE}/v1`

// The address other machines use to reach this API, without the /api suffix.
export const dashboardBaseUrl = () => new URL(API_BASE, window.location.origin).href.replace(/\/api\/?$/, '')

const LEGACY_TOKEN_KEY = 'usage_dashboard_admin_session_token'

/**
 * Admin session token that earlier releases kept in localStorage. It is moved to
 * an HttpOnly cookie once and then removed; nothing writes it anymore.
 */
export const legacySessionToken = {
  read() {
    try {
      return localStorage.getItem(LEGACY_TOKEN_KEY) || ''
    } catch {
      return ''
    }
  },
  clear() {
    try {
      localStorage.removeItem(LEGACY_TOKEN_KEY)
    } catch {
      // Storage is unavailable, so there is no token either.
    }
  },
}

// Some endpoints answer with ``{ code, message, … }`` so callers can react to the
// code. Keep that next to the readable message.
function toError(detail) {
  if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
    return Object.assign(new Error(detail.message), { code: detail.code, detail })
  }
  return new Error(detail)
}

async function parseErrorResponse(res) {
  const text = await res.text()
  const contentType = res.headers.get('content-type') || ''
  if (contentType.includes('application/json') && text) {
    try {
      const payload = JSON.parse(text)
      return payload.detail || payload.message || text
    } catch {
      return text
    }
  }
  return text || `${res.status} ${res.statusText}`
}

async function parseJsonResponse(res, path) {
  const text = await res.text()
  if (!text) return null

  const contentType = res.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    const looksLikeHtml = text.trimStart().startsWith('<')
    throw new Error(
      looksLikeHtml
        ? `API request for ${V1}${path} returned HTML instead of JSON. Check VITE_API_BASE_URL/nginx proxy routing; the frontend is probably hitting the SPA fallback.`
        : `API request for ${V1}${path} returned ${contentType || 'an unknown content type'} instead of JSON.`,
    )
  }

  try {
    return JSON.parse(text)
  } catch (err) {
    throw new Error(`API request for ${V1}${path} returned invalid JSON: ${err.message}`, { cause: err })
  }
}

/**
 * A request was answered with 401. That does not prove the session has ended: the
 * answer may come from a proxy or belong to an earlier session. Listeners check
 * with the backend (see lib/authSession.js).
 */
export const UNAUTHORIZED_EVENT = 'usage-dashboard:unauthorized'

/** A request got no answer from the backend: the network or a proxy failed. */
export const UNREACHABLE_EVENT = 'usage-dashboard:unreachable'
const GATEWAY_ERRORS = new Set([502, 503, 504])

/**
 * Proves to the backend that no other site forged the request, and tells it
 * whether the browser accepts a Secure cookie from the API.
 */
const clientHeader = () => (new URL(API_BASE, globalThis.location?.href ?? 'http://localhost').protocol === 'https:' ? 'web-secure' : 'web')

/** Signing in or moving a session answers 401 for its own reasons. */
const SIGN_IN_PATHS = new Set(['/auth/setup', '/auth/login', '/auth/reset/complete', '/auth/session/migrate'])
const SESSION_TIMEOUT_MS = 15000

async function request(path, options = {}) {
  const { headers: optionHeaders = {}, ...fetchOptions } = options
  const unreachable = () => window.dispatchEvent(new CustomEvent(UNREACHABLE_EVENT))
  const res = await fetch(`${V1}${path}`, {
    // Also sends the session cookie when VITE_API_BASE_URL is another origin.
    credentials: 'include',
    ...fetchOptions,
    headers: { 'Content-Type': 'application/json', 'X-Usage-Dashboard-Client': clientHeader(), ...optionHeaders },
  }).catch((err) => {
    // A request the page cancelled itself says nothing about the backend.
    if (err?.name !== 'AbortError') unreachable()
    throw err
  })
  if (GATEWAY_ERRORS.has(res.status)) unreachable()
  if (res.status === 401 && !SIGN_IN_PATHS.has(path)) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT))
  }
  if (!res.ok) {
    // ``status`` tells callers the server answered, as opposed to a lost response.
    const error = toError(await parseErrorResponse(res))
    error.status = res.status
    throw error
  }
  if (res.status === 204) return null
  return parseJsonResponse(res, path)
}

async function authRequest(path, payload) {
  return request(path, { method: 'POST', body: JSON.stringify(payload) })
}

/** Session requests must not leave the page waiting for a backend that never answers. */
async function sessionRequest(path, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SESSION_TIMEOUT_MS)
  try {
    return await request(path, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

export const api = {
  authStatus: () => sessionRequest('/auth/status', { cache: 'no-store' }),
  renewSession: () => sessionRequest('/auth/session/renew', { method: 'POST' }),
  migrateSession: (token) => sessionRequest('/auth/session/migrate', { method: 'POST', headers: { Authorization: `Bearer ${token}` } }),
  setupAuth: (payload) => authRequest('/auth/setup', payload),
  login: (payload) => authRequest('/auth/login', payload),
  requestPasswordReset: () => request('/auth/reset/request', { method: 'POST' }),
  completePasswordReset: (payload) => authRequest('/auth/reset/complete', payload),
  logout: () => sessionRequest('/auth/logout', { method: 'POST' }),
  apiTokens: () => request('/api-tokens'),
  createApiToken: (payload) => request('/api-tokens', { method: 'POST', body: JSON.stringify(payload) }),
  revokeApiToken: (id) => request(`/api-tokens/${id}/revoke`, { method: 'POST' }),
  providers: () => request('/providers'),
  configs: () => request('/configs'),
  testConfig: (payload) => request('/configs/test', { method: 'POST', body: JSON.stringify(payload) }),
  startCodexBrowserOAuth: (payload = {}) => request('/codex/oauth/browser/start', { method: 'POST', body: JSON.stringify(payload) }),
  codexBrowserOAuthStatus: (flowId) => request(`/codex/oauth/browser/${encodeURIComponent(flowId)}/status`),
  completeCodexBrowserOAuth: (flowId, payload) => request(`/codex/oauth/browser/${encodeURIComponent(flowId)}/complete`, { method: 'POST', body: JSON.stringify(payload) }),
  createConfig: (payload) => request('/configs', { method: 'POST', body: JSON.stringify(payload) }),
  updateConfig: (id, payload) => request(`/configs/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  reorderConfigs: (configIds) => request('/configs/order', { method: 'PATCH', body: JSON.stringify({ config_ids: configIds }) }),
  deleteConfig: (id) => request(`/configs/${id}`, { method: 'DELETE' }),
  claudeCodeCollector: (id) => request(`/configs/${id}/collector`),
  issueClaudeCodeCollectorToken: (id) => request(`/configs/${id}/collector/token`, { method: 'POST' }),
  revokeClaudeCodeCollectorToken: (id) => request(`/configs/${id}/collector/token`, { method: 'DELETE' }),
  resetClaudeCodeCollector: (id) => request(`/configs/${id}/collector/reset`, { method: 'POST' }),
  usage: (options) => request('/usage', options),
  history: (id, params = {}) => request(`/configs/${id}/history?${new URLSearchParams(params)}`),
  pollAll: () => request('/poll', { method: 'POST' }),
  pollConfig: (id) => request(`/configs/${id}/poll`, { method: 'POST' }),
  pollStatus: () => request('/poll/status'),
  homepage: () => request('/homepage'),
  analyticsSummary: () => request('/analytics/summary'),
  analyticsOverview: (params = {}) => request(`/analytics/overview?${new URLSearchParams(params)}`),
  analyticsOpenRouter: (id, params = {}) => request(`/analytics/providers/${id}/openrouter?${new URLSearchParams(params)}`),
  analyticsEconomics: (params = {}) => request(`/analytics/economics?${new URLSearchParams(params)}`),
  analyticsProvider: (id) => request(`/analytics/providers/${id}`),
  analyticsTimeseries: (id, params = {}) => request(`/analytics/providers/${id}/timeseries?${new URLSearchParams(params)}`),
  analyticsDaily: (id, params = {}) => request(`/analytics/providers/${id}/daily?${new URLSearchParams(params)}`),
  analyticsHourly: (id, params = {}) => request(`/analytics/providers/${id}/hourly?${new URLSearchParams(params)}`),
  analyticsForecast: (id, params = {}) => request(`/analytics/providers/${id}/forecast?${new URLSearchParams(params)}`),
  analyticsComparison: (id, params = {}) => request(`/analytics/providers/${id}/comparison?${new URLSearchParams(params)}`),
  analyticsCapacity: (id, params = {}) => request(`/analytics/providers/${id}/capacity?${new URLSearchParams(params)}`),
  analyticsAttribution: (id, params = {}) => request(`/analytics/providers/${id}/attribution?${new URLSearchParams(params)}`),
  hermesBreakdown: (params = {}) => request(`/analytics/hermes?${new URLSearchParams(params)}`),
  t3Connections: () => request('/t3-connections'),
  createT3Connection: (payload) => request('/t3-connections', { method: 'POST', body: JSON.stringify(payload) }),
  updateT3Connection: (id, payload) => request(`/t3-connections/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteT3Connection: (id) => request(`/t3-connections/${id}`, { method: 'DELETE' }),
  testT3Connection: (payload) => request('/t3-connections/test', { method: 'POST', body: JSON.stringify(payload) }),
  testSavedT3Connection: (id, candidate) => request(`/t3-connections/${id}/test`, { method: 'POST', body: candidate === undefined ? undefined : JSON.stringify(candidate) }),
  syncT3Connection: (id) => request(`/t3-connections/${id}/sync`, { method: 'POST' }),
  importT3Account: (id, payload) => request(`/t3-connections/${id}/bindings`, { method: 'POST', body: JSON.stringify(payload) }),
  switchToDirectSource: (configId) => request(`/t3-connections/bindings/${configId}`, { method: 'DELETE' }),
  dataSourceCatalog: () => request('/datasources'),
  dataSourceConfigs: () => request('/datasources/configs'),
  createDataSourceConfig: (payload) => request('/datasources/configs', { method: 'POST', body: JSON.stringify(payload) }),
  updateDataSourceConfig: (id, payload) => request(`/datasources/configs/${id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
  deleteDataSourceConfig: (id) => request(`/datasources/configs/${id}`, { method: 'DELETE' }),
  testDataSource: (id) => request(`/datasources/configs/${id}/test`, { method: 'POST' }),
  syncDataSource: (id) => request(`/datasources/configs/${id}/sync`, { method: 'POST' }),
  inspectDataSource: (id, params = {}) => request(`/datasources/configs/${id}/observations?${new URLSearchParams(params)}`),
  dataSourceStatus: (id) => request(`/datasources/configs/${id}/status`),
  dataSourceProviderMappings: (id) => request(`/datasources/configs/${id}/provider-mappings`),
  updateDataSourceProviderMappings: (id, payload) => request(`/datasources/configs/${id}/provider-mappings`, { method: 'PUT', body: JSON.stringify(payload) }),
}
