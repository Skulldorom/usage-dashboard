// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api.js'
import { MAX_RETRIES, RECHECK_INTERVAL_MS, RENEW_INTERVAL_MS, RETRY_MIN_MS, createAuthSession } from './authSession.js'

const LEGACY_KEY = 'usage_dashboard_admin_session_token'
const STATUS = { is_configured: true, setup_required: false, app_version: 'v1.0.0' }

/** Stands in for the network: one browser's cookie and the backend's sessions. */
function createBackend() {
  const backend = {
    sessions: new Set(),
    cookie: null,
    keepsCookies: true,
    calls: [],
    /** Replaces the answer for a path: a function returning a Response or throwing. */
    override: {},
    count: (path) => backend.calls.filter((call) => call.path === path).length,
  }
  const json = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  })
  let issued = 0
  backend.answer = (path, headers) => {
    const valid = backend.sessions.has(backend.cookie)
    const invalid = () => json(401, { detail: { code: 'session_invalid', message: 'ended' } })
    if (path === '/auth/status') return json(200, { ...STATUS, authenticated: valid })
    if (path === '/auth/login') {
      const id = `session-${++issued}`
      backend.sessions.add(id)
      if (backend.keepsCookies) backend.cookie = id
      return json(200, { token_type: 'cookie' })
    }
    if (path === '/auth/session/migrate') {
      const token = headers.Authorization?.replace('Bearer ', '')
      if (!backend.sessions.has(token)) return invalid()
      if (backend.keepsCookies) backend.cookie = token
      return json(204)
    }
    if (path === '/auth/logout') {
      backend.sessions.delete(backend.cookie)
      backend.cookie = null
      return json(204)
    }
    if (!valid) return invalid()
    return path === '/auth/session/renew' ? json(204) : json(200, [])
  }
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const path = new URL(url, 'http://dashboard.test').pathname.replace('/api/v1', '')
    backend.calls.push({ path, method: options.method || 'GET', headers: options.headers })
    if (backend.override[path]) return backend.override[path](() => backend.answer(path, options.headers))
    return backend.answer(path, options.headers)
  }))
  return backend
}

/** Tabs of one browser: a message reaches every tab except its sender. */
function createChannels() {
  const open = new Set()
  return () => {
    const channel = {
      onmessage: null,
      postMessage: (data) => open.forEach((other) => { if (other !== channel) other.onmessage?.({ data }) }),
      close: () => open.delete(channel),
    }
    open.add(channel)
    return channel
  }
}

const flush = () => vi.advanceTimersByTimeAsync(0)

function held() {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  return { gate, release }
}

let backend, channel, stops, visibility

async function openTab(options = {}) {
  const session = createAuthSession({ channel, ...options })
  stops.push(session.start())
  await flush()
  return session
}

const phase = (session) => session.getState().phase

function setVisible(value) {
  visibility = value ? 'visible' : 'hidden'
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  backend = createBackend()
  channel = createChannels()
  stops = []
  visibility = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
})

afterEach(() => {
  stops.forEach((stop) => stop())
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

function givenSession(id = 'existing') {
  backend.sessions.add(id)
  backend.cookie = id
}

describe('startup', () => {
  it('asks the backend instead of trusting anything stored', async () => {
    localStorage.setItem(LEGACY_KEY, 'forged')
    const session = await openTab()
    expect(phase(session)).toBe('unauthenticated')
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
  })

  it('stays undecided while the backend is unreachable and recovers by itself', async () => {
    givenSession()
    const failures = [
      () => { throw new TypeError('Failed to fetch') },
      () => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
      () => new Response('proxy login', { status: 401 }),
      // The SPA fallback, and a backend without session support.
      () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      () => new Response(JSON.stringify(STATUS), { headers: { 'Content-Type': 'application/json' } }),
    ]
    backend.override['/auth/status'] = () => failures[0]()
    const session = await openTab()
    for (const failure of failures) {
      backend.override['/auth/status'] = failure
      await session.check()
      expect(phase(session)).toBe('unavailable')
    }
    backend.override = {}
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(phase(session)).toBe('authenticated')
  })

  it('spaces out its retries during an outage', async () => {
    backend.override['/auth/status'] = () => { throw new TypeError('Failed to fetch') }
    await openTab()
    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS)
    expect(backend.count('/auth/status')).toBe(2)
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(backend.count('/auth/status')).toBeLessThan(16)
  })

  it('gives up on a backend that never answers', async () => {
    fetch.mockImplementation((url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason))
    }))
    const session = await openTab()
    expect(phase(session)).toBe('checking')
    await vi.advanceTimersByTimeAsync(15000)
    expect(phase(session)).toBe('unavailable')
  })

  it('works without storage and without BroadcastChannel', async () => {
    givenSession()
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('denied', 'SecurityError') })
    vi.stubGlobal('BroadcastChannel', undefined)
    const session = createAuthSession()
    stops.push(session.start())
    await flush()
    expect(phase(session)).toBe('authenticated')
    await session.signOut()
    expect(phase(session)).toBe('unauthenticated')
  })
})

describe('session of an earlier release', () => {
  beforeEach(() => {
    localStorage.setItem(LEGACY_KEY, 'legacy')
    backend.sessions.add('legacy')
  })

  it('moves into the cookie and leaves localStorage', async () => {
    const session = await openTab()
    expect(phase(session)).toBe('authenticated')
    expect(backend.cookie).toBe('legacy')
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
    await api.usage()
    expect(backend.calls.at(-1).headers.Authorization).toBeUndefined()
  })

  it('is kept until moving it succeeded', async () => {
    backend.override['/auth/session/migrate'] = () => new Response('', { status: 503 })
    const session = await openTab()
    expect(phase(session)).toBe('unavailable')
    expect(localStorage.getItem(LEGACY_KEY)).toBe('legacy')
    backend.override = {}
    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS)
    expect(phase(session)).toBe('authenticated')
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull()
  })

  it('is kept when the browser refuses the cookie', async () => {
    backend.keepsCookies = false
    expect(phase(await openTab())).toBe('unauthenticated')
    expect(localStorage.getItem(LEGACY_KEY)).toBe('legacy')
  })
})

describe('401 answers', () => {
  it('keeps the session when a proxy produced them', async () => {
    givenSession()
    const session = await openTab()
    backend.override['/usage'] = () => new Response('proxy login', { status: 401 })
    await expect(api.usage()).rejects.toMatchObject({ status: 401 })
    await flush()
    expect(phase(session)).toBe('authenticated')
  })

  it('keeps a newer session when an old answer arrives late', async () => {
    givenSession('old')
    const session = await openTab()
    const { gate, release } = held()
    backend.override['/usage'] = async (answer) => {
      const response = answer()
      await gate
      return response
    }
    backend.sessions.delete('old')
    const late = api.usage().catch((err) => err)
    await session.check()
    expect(phase(session)).toBe('unauthenticated')
    await session.signIn(() => api.login({ password: 'x' }))
    release()
    expect(await late).toMatchObject({ status: 401 })
    await flush()
    expect(phase(session)).toBe('authenticated')
  })

  it('ends the session once the backend confirms it, with one question for many answers', async () => {
    givenSession()
    const session = await openTab()
    backend.sessions.clear()
    const before = backend.count('/auth/status')
    await Promise.allSettled([api.usage(), api.configs(), api.pollStatus()])
    await flush()
    expect(phase(session)).toBe('unauthenticated')
    expect(session.getState().signedOut).toBe(false)
    expect(backend.count('/auth/status')).toBe(before + 1)
  })

  it('does not repeat a failed request', async () => {
    givenSession()
    await openTab()
    backend.sessions.clear()
    await expect(api.createApiToken({ name: 'x', scopes: [] })).rejects.toMatchObject({ status: 401 })
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(backend.count('/api-tokens')).toBe(1)
  })
})

describe('login and logout', () => {
  it('ignores a status answer from before the logout', async () => {
    givenSession()
    const session = await openTab()
    const { gate, release } = held()
    backend.override['/auth/status'] = async (answer) => {
      const response = answer()
      await gate
      return response
    }
    const late = session.check()
    await session.signOut()
    release()
    await late
    expect(session.getState()).toMatchObject({ phase: 'unauthenticated', signedOut: true })
  })

  it.each([
    ['the backend is unreachable', () => { throw new TypeError('Failed to fetch') }],
    ['the backend fails', () => new Response('', { status: 500 })],
    ['a proxy rejects it', () => new Response('', { status: 401 })],
  ])('does not claim a logout when %s', async (_, failure) => {
    givenSession()
    const session = await openTab()
    backend.override['/auth/logout'] = failure
    await expect(session.signOut()).rejects.toThrow()
    await flush()
    expect(phase(session)).toBe('authenticated')
    backend.override = {}
    await session.signOut()
    expect(phase(session)).toBe('unauthenticated')
    expect(backend.sessions.size).toBe(0)
  })

  it('explains a login whose cookie the browser did not keep', async () => {
    const session = await openTab()
    backend.keepsCookies = false
    await expect(session.signIn(() => api.login({ password: 'x' }))).rejects.toThrow(/cookie/)
    expect(phase(session)).toBe('unauthenticated')
  })

  it('is not signed in before the backend confirmed it, and recovers by itself', async () => {
    const [session, other] = [await openTab(), await openTab()]
    const unreachable = () => { throw new TypeError('Failed to fetch') }
    await session.signIn(async () => {
      await api.login({ password: 'x' })
      backend.override['/auth/status'] = unreachable
    })
    expect(phase(session)).toBe('unavailable')
    expect(phase(other)).not.toBe('authenticated')
    backend.override = {}
    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS)
    expect([phase(session), phase(other)]).toEqual(['authenticated', 'authenticated'])
  })

  it('stores nothing that scripts could read', async () => {
    const session = await openTab()
    await session.signIn(() => api.login({ password: 'x' }))
    expect(phase(session)).toBe('authenticated')
    expect(localStorage).toHaveLength(0)
    expect(sessionStorage).toHaveLength(0)
  })
})

describe('several tabs', () => {
  it('share logins, logouts and sessions that ended', async () => {
    const [first, second, third] = [await openTab(), await openTab(), await openTab()]
    const phases = () => [first, second, third].map(phase)
    await first.signIn(() => api.login({ password: 'x' }))
    await flush()
    expect(phases()).toEqual(Array(3).fill('authenticated'))
    await second.signOut()
    await flush()
    expect(phases()).toEqual(Array(3).fill('unauthenticated'))
    await third.signIn(() => api.login({ password: 'x' }))
    await flush()
    backend.sessions.clear()
    const before = backend.count('/auth/status')
    await first.check()
    await flush()
    expect(phases()).toEqual(Array(3).fill('unauthenticated'))
    // One question per tab, and none caused by the others' answers.
    expect(backend.count('/auth/status')).toBe(before + 3)
  })

  it('a suspended tab learns of a logout when the user returns to it', async () => {
    givenSession()
    const session = await openTab({ channel: () => null })
    setVisible(false)
    backend.sessions.clear()
    await vi.advanceTimersByTimeAsync(RECHECK_INTERVAL_MS)
    expect(phase(session)).toBe('authenticated')
    setVisible(true)
    await flush()
    expect(phase(session)).toBe('unauthenticated')
  })
})

describe('outages', () => {
  const statuses = () => backend.count('/auth/status')
  const outage = () => {
    for (const path of ['/auth/status', '/auth/session/renew', '/usage']) {
      backend.override[path] = () => new Response('', { status: 502 })
    }
  }

  it.each([true, false])('an open tab asks again once the backend is back (session valid: %s)', async (valid) => {
    givenSession()
    const session = await openTab()
    const renewals = backend.count('/auth/session/renew')
    outage()
    await api.usage().catch(() => {})
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(phase(session)).toBe('authenticated')
    if (!valid) backend.sessions.clear()
    backend.override = {}
    await vi.advanceTimersByTimeAsync(60 * 1000)
    expect(phase(session)).toBe(valid ? 'authenticated' : 'unauthenticated')
    // Then it is quiet, and none of this counted as activity.
    const before = statuses()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(statuses()).toBe(before)
    expect(backend.count('/auth/session/renew')).toBe(renewals)
  })

  it('stops asking after a while, until the user or the network returns', async () => {
    givenSession()
    const session = await openTab()
    outage()
    const before = statuses()
    await api.usage().catch(() => {})
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(statuses() - before).toBe(MAX_RETRIES)
    window.dispatchEvent(new Event('pointerdown'))
    await flush()
    expect(statuses() - before).toBe(MAX_RETRIES + 1)
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    backend.sessions.clear()
    backend.override = {}
    window.dispatchEvent(new Event('online'))
    await flush()
    expect(phase(session)).toBe('unauthenticated')
  })

  it('does not ask from a hidden tab, but as soon as it is shown', async () => {
    givenSession()
    const session = await openTab()
    outage()
    await api.usage().catch(() => {})
    setVisible(false)
    const before = statuses()
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
    expect(statuses()).toBe(before)
    backend.sessions.clear()
    backend.override = {}
    setVisible(true)
    await flush()
    expect(phase(session)).toBe('unauthenticated')
  })
})

describe('renewal', () => {
  const renewals = () => backend.count('/auth/session/renew')

  it('follows activity of the user, a few minutes apart, and never data requests', async () => {
    givenSession()
    await openTab()
    expect(renewals()).toBe(1)
    await vi.advanceTimersByTimeAsync(RENEW_INTERVAL_MS - 1)
    window.dispatchEvent(new Event('pointerdown'))
    await flush()
    expect(renewals()).toBe(1)
    for (let hour = 0; hour < 24; hour += 1) {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1000)
      await Promise.all([api.usage(), api.pollStatus(), api.pollAll()])
    }
    expect(renewals()).toBe(1)
    window.dispatchEvent(new Event('keydown'))
    window.dispatchEvent(new Event('wheel'))
    await flush()
    expect(renewals()).toBe(2)
  })

  it('counts returning to the page but not opening it in the background', async () => {
    givenSession()
    visibility = 'hidden'
    await openTab()
    expect(renewals()).toBe(0)
    setVisible(true)
    await flush()
    expect(renewals()).toBe(1)
  })

  it('keeps the session through a failed renewal and tries again soon', async () => {
    givenSession()
    const session = await openTab()
    await vi.advanceTimersByTimeAsync(RENEW_INTERVAL_MS)
    backend.override['/auth/session/renew'] = () => { throw new TypeError('Failed to fetch') }
    window.dispatchEvent(new Event('pointerdown'))
    window.dispatchEvent(new Event('pointerdown'))
    await flush()
    window.dispatchEvent(new Event('pointerdown'))
    await flush()
    expect(renewals()).toBe(2)
    expect(phase(session)).toBe('authenticated')
    await vi.advanceTimersByTimeAsync(RECHECK_INTERVAL_MS)
    window.dispatchEvent(new Event('pointerdown'))
    await flush()
    expect(renewals()).toBe(3)
  })
})
