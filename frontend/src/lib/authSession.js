import { UNAUTHORIZED_EVENT, UNREACHABLE_EVENT, api as defaultApi, legacySessionToken } from '../api.js'

/**
 * Who is signed in, according to the backend. The session itself is an HttpOnly
 * cookie, so nothing here can see or store it.
 *
 * - Only a valid answer from `/auth/status` ends the signed-in state. A 401 is a
 *   reason to ask, never proof: it can come from a proxy, or be a late answer to
 *   a request that was sent with an earlier session.
 * - `generation` counts sign-ins and sign-outs. An answer to a question asked
 *   before the last of them is out of date and is dropped.
 * - Nobody is shown as signed in before the backend confirmed it. A question it
 *   did not answer is asked again, a limited number of times, and then when the
 *   user or the network comes back.
 * - Only a person using the page renews the session. Data requests never do.
 */

export const AUTH_CHANNEL = 'usage-dashboard:auth'
/** How often activity is reported at most. */
export const RENEW_INTERVAL_MS = 5 * 60 * 1000
/** Shortest time between checks on returning to the page, and after a failed renewal. */
export const RECHECK_INTERVAL_MS = 30 * 1000
export const RETRY_MIN_MS = 5 * 1000
export const RETRY_MAX_MS = 60 * 1000
/** Automatic retries in a row, about a quarter of an hour. */
export const MAX_RETRIES = 18

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel']

function openChannel() {
  try {
    return new BroadcastChannel(AUTH_CHANNEL)
  } catch {
    // Other tabs then notice a change when the user returns to them.
    return null
  }
}

export function createAuthSession({
  api = defaultApi,
  legacy = legacySessionToken,
  channel = openChannel,
  now = () => Date.now(),
} = {}) {
  /**
   * phase: 'checking' | 'authenticated' | 'unauthenticated' | 'unavailable'.
   * signedOut: the user logged out in this tab, as opposed to a session that ended.
   */
  let state = { phase: 'checking', status: null, signedOut: false }
  const listeners = new Set()
  let running = false
  let generation = 0
  let pending = null
  let renewing = false
  let renewAfter = 0
  let checkedAt = -Infinity
  let retryTimer = null
  let retries = 0
  /** The backend still owes an answer about the session. */
  let unanswered = false
  /** A sign-in succeeded, but the backend has not confirmed the cookie yet. */
  let unconfirmed = false
  let tabs = null

  function set(patch) {
    state = { ...state, signedOut: false, ...patch }
    listeners.forEach((listener) => listener())
  }

  function announce() {
    try {
      tabs?.postMessage('changed')
    } catch {
      // The channel is closed; see openChannel.
    }
  }

  /** The backend's answer, after moving a session of an older release into the cookie. */
  async function askBackend() {
    const status = await api.authStatus()
    if (typeof status?.authenticated !== 'boolean') throw new Error('The backend sent an unexpected answer.')
    const token = legacy.read()
    if (!token) return status
    if (status.authenticated) {
      legacy.clear()
      return status
    }
    try {
      await api.migrateSession(token)
    } catch (err) {
      if (err.code === 'session_invalid') legacy.clear()
      // Lost requests and server errors say nothing about the session: ask again later.
      else if (!(err.status >= 400 && err.status < 500)) throw err
      return status
    }
    const migrated = await api.authStatus()
    // Removed only once the browser is known to hold the cookie.
    if (migrated?.authenticated !== true) return status
    legacy.clear()
    return migrated
  }

  function scheduleRetry() {
    unanswered = true
    if (!running || retryTimer !== null || retries >= MAX_RETRIES) return
    const delay = Math.min(RETRY_MIN_MS * 2 ** retries, RETRY_MAX_MS)
    retries += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      // A hidden page asks when the user returns to it.
      if (document.visibilityState === 'visible') check()
    }, delay)
  }

  function cancelRetry() {
    clearTimeout(retryTimer)
    retryTimer = null
  }

  /** Something happened that makes a new series of retries worthwhile. */
  function askAgain() {
    retries = 0
    return check()
  }

  /** Asks the backend whether the session is valid. Concurrent callers share one request. */
  function check({ quiet = false } = {}) {
    if (pending?.generation === generation) return pending.promise
    cancelRetry()
    const asked = generation
    checkedAt = now()
    const promise = askBackend()
      .then((status) => {
        if (asked !== generation) return
        cancelRetry()
        retries = 0
        unanswered = false
        unconfirmed = false
        const lost = state.phase === 'authenticated' && !status.authenticated
        set({ phase: status.authenticated ? 'authenticated' : 'unauthenticated', status })
        if (lost && !quiet) announce()
      })
      .catch(() => {
        if (asked !== generation) return
        // A known state is kept, unless a sign-in has just made it out of date.
        if (state.phase === 'checking' || (state.phase === 'unauthenticated' && unconfirmed)) set({ phase: 'unavailable' })
        scheduleRetry()
      })
      .finally(() => {
        if (pending?.promise === promise) pending = null
      })
    pending = { generation: asked, promise }
    return promise
  }

  /** Reports that a person is using the page. Resolves false when nothing was sent. */
  async function renew() {
    if (state.phase !== 'authenticated' || renewing || now() < renewAfter) return false
    renewing = true
    renewAfter = now() + RENEW_INTERVAL_MS
    try {
      await api.renewSession()
    } catch {
      // A 401 has already caused a check. Anything else is tried again later.
      renewAfter = now() + RECHECK_INTERVAL_MS
    } finally {
      renewing = false
    }
    return true
  }

  /** The page became visible again, possibly after hours in a suspended tab. */
  async function returned() {
    if (!unanswered && await renew()) return
    if (unanswered ? retryTimer === null : now() - checkedAt >= RECHECK_INTERVAL_MS) await askAgain()
  }

  /**
   * Runs a request that signs in, then asks the backend whether the browser holds
   * the cookie. Rejects when the request fails or the browser refused the cookie.
   * Without an answer the phase becomes 'unavailable' until there is one.
   */
  async function signIn(submit) {
    await submit()
    // The cookie applies to every tab, so each of them asks for itself.
    generation += 1
    unconfirmed = true
    renewAfter = now() + RENEW_INTERVAL_MS
    announce()
    const confirming = generation
    await askAgain()
    if (confirming === generation && state.phase === 'unauthenticated') {
      throw new Error('The password was accepted, but this browser did not keep the session cookie. Allow cookies for this address and try again.')
    }
  }

  /**
   * Ends the session. Rejects when the backend did not confirm it: the session
   * would still be valid, so the page must not claim otherwise.
   */
  async function signOut() {
    await api.logout()
    generation += 1
    cancelRetry()
    unanswered = false
    unconfirmed = false
    legacy.clear()
    set({ phase: 'unauthenticated', signedOut: true })
    announce()
  }

  /** Watches the page and other tabs until the returned function is called. */
  function start() {
    const onUnauthorized = () => {
      if (state.phase === 'authenticated') check()
    }
    const onUnreachable = () => {
      if (state.phase === 'authenticated') scheduleRetry()
    }
    const onOnline = () => {
      if (unanswered) askAgain()
    }
    const onActivity = () => {
      if (!unanswered) renew()
      else if (retryTimer === null && now() - checkedAt >= RECHECK_INTERVAL_MS) askAgain()
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') returned()
    }
    const onPageShow = (event) => {
      if (event.persisted) returned()
    }
    const options = { capture: true, passive: true }
    running = true
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    window.addEventListener(UNREACHABLE_EVENT, onUnreachable)
    window.addEventListener('online', onOnline)
    ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, onActivity, options))
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('pageshow', onPageShow)
    tabs = channel()
    if (tabs) {
      tabs.onmessage = () => {
        generation += 1
        check({ quiet: true })
      }
    }
    // Opening the dashboard counts as returning to it.
    check().then(() => {
      if (running && document.visibilityState === 'visible') renew()
    })
    return () => {
      running = false
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
      window.removeEventListener(UNREACHABLE_EVENT, onUnreachable)
      window.removeEventListener('online', onOnline)
      ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, onActivity, options))
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('pageshow', onPageShow)
      tabs?.close()
      tabs = null
      cancelRetry()
    }
  }

  return {
    start,
    check: askAgain,
    signIn,
    signOut,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
