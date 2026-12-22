import { api as defaultApi } from '../api.js'
import { extensionBridge } from './extensionBridge.js'
import {
  EXTENSION_MESSAGE_TYPES,
  EXTENSION_PROTOCOL_VERSION,
  EXTENSION_SECURE_PROTOCOL_VERSION,
} from './extensionTargets.js'
import { RECOVERY_KEY, createRecoveryStore, newRecoveryId, pairingTokenName, usedAfter } from './extensionPairingRecovery.js'

/**
 * One extension pairing attempt at a time, outside the React tree, so leaving
 * and returning to Settings neither orphans a port nor starts a second attempt.
 *
 * Token rules:
 * - A token is minted only after the extension has proved it will accept it
 *   (a v2 challenge, or a legacy authorize-origin success).
 * - A recovery record is written before minting and before sending, so a
 *   reload, another tab or a browser restart never loses an unresolved token.
 * - Only the attempt's own token is ever revoked, automatically only when it was
 *   never sent or the extension definitively rejected it.
 * - After sending, a timeout, disconnect, cancellation or unexpected reply is
 *   ambiguous: the extension may have saved the token, so it is kept until the
 *   user decides.
 * - While a recovery record exists, no new attempt can start. Attempts and
 *   recovery actions run under one cross-tab lock.
 */

export const PAIRING_LOCK = 'usage-dashboard:extension-pairing'
const V1 = EXTENSION_PROTOCOL_VERSION
const V2 = EXTENSION_SECURE_PROTOCOL_VERSION
export const CHALLENGE_TIMEOUT_MS = 5000
/**
 * Wait before taking the usage baseline after an unconfirmed outcome. Longer
 * than the extension's 8-second bound on candidate verification, so a check it
 * had already sent cannot count as later use.
 */
export const BASELINE_SETTLE_MS = 10000
/**
 * Without Web Locks (an insecure context), the tab running an attempt refreshes
 * its record's `updatedAt` this often, and other tabs treat a record refreshed
 * within the lease as belonging to a live attempt. The lease allows for timer
 * throttling in background tabs.
 */
export const HEARTBEAT_MS = 15 * 1000
export const LEASE_MS = 60 * 1000
/** Extra wait beyond the challenge deadline for the extension's storage commit and reply. */
export const CONFIRM_GRACE_MS = 10000
/** The extension arms pairing for at most two minutes; never wait on a longer claimed lifetime. */
export const MAX_CHALLENGE_MS = 120000
/** Do not send a token this close to the challenge deadline. */
export const SEND_MARGIN_MS = 1000

// Rejections the v2 extension sends before, or instead of, committing storage.
const SECURE_DEFINITIVE_CODES = new Set([
  'pairing-not-enabled',
  'pairing-busy',
  'invalid-challenge',
  'pairing-cancelled',
  'permission-denied',
  'candidate-verification-failed',
  'configuration-failed',
  'invalid-message',
  'invalid-sender',
  'unsupported-protocol-version',
])

const ACTIVE_PHASES = new Set(['detecting', 'challenge', 'minting', 'confirming', 'authorizing', 'configuring', 'settling'])

export const initialPairingState = Object.freeze({
  phase: 'idle',
  protocol: null,
  outcome: null,
  code: null,
  deadline: null,
  token: null,
  tokenRevoked: false,
  replacementRequired: false,
  cancellable: false,
  recovery: null,
  recoveryView: null,
  recoveryBusy: false,
  recoveryResult: null,
  recoveryResultName: null,
  /**
   * The record may belong to a live attempt in another tab: true while that tab
   * holds the pairing lock, 'possible' for a recent record without Web Locks.
   */
  recoveryElsewhere: false,
  /** False while the newest record exists only in this tab's memory. */
  recoveryDurable: true,
  /** Further unresolved records, shown after this one is resolved. */
  recoveryPending: 0,
})

export function isPairingActive(state) {
  return ACTIVE_PHASES.has(state.phase)
}

/** A token from an earlier attempt still needs a decision; no new attempt may start. */
export function hasUnresolvedToken(state) {
  return Boolean(state.recovery)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null
}

function secureRejectionCode(response) {
  if (isRecord(response) && response.ok === false && response.protocolVersion === V2 &&
      SECURE_DEFINITIVE_CODES.has(response.code)) return response.code
  return null
}

/**
 * Whether a failed token request certainly created nothing. Auth and validation
 * errors are answered before the handler runs. A 5xx can follow the commit (the
 * row is committed before it is re-read), and a proxy may time out while the
 * backend still finishes, so those and lost responses are uncertain.
 */
function mintFailure(err) {
  const status = err?.status
  if (Number.isInteger(status) && status >= 400 && status < 500 && status !== 408) {
    if (status === 401) return 'mint-unauthorized'
    if (status === 403) return 'mint-forbidden'
    return 'mint-rejected'
  }
  return null
}

function defaultLog(outcome) {
  // Fixed vocabulary only: never tokens, prefixes, names, challenges or raw messages.
  const write = outcome.outcome === 'connected' ? console.info : console.warn
  write('[Usage Dashboard] extension pairing', outcome)
}

export function createExtensionPairing({
  bridge = extensionBridge,
  api = defaultApi,
  locks = globalThis.navigator?.locks,
  store = createRecoveryStore(),
  now = () => Date.now(),
  log = defaultLog,
  tokenName = pairingTokenName,
  settleMs = BASELINE_SETTLE_MS,
} = {}) {
  /** Records written by attempts in this tab (not persisted: a reload forgets them). */
  const ownRecords = new Set()
  let state = { ...initialPairingState, ...selectRecovery() }
  let heartbeat = null
  let attempt = null
  const listeners = new Set()
  let watching = false

  function set(patch) {
    state = { ...state, ...patch }
    listeners.forEach((listener) => listener())
  }

  let waitingForOtherTab = false
  let holdingLock = false

  /** A record without its liveness lease: a heartbeat alone changes nothing the user sees. */
  const content = (record) => record && JSON.stringify({ ...record, active: null, updatedAt: null })

  /** Thrown when another tab resolved or claimed this attempt's record. */
  const TAKEN_OVER = Symbol('taken-over')

  /** Without locks: whether a record belongs to a live attempt in another tab. */
  function liveElsewhere(record) {
    if (!record?.active || ownRecords.has(record.id)) return false
    // Client clocks: a jump of the system clock can shorten the lease by up to
    // one heartbeat, after which the owner's next refresh restores it.
    const at = Date.parse(record.updatedAt ?? record.startedAt ?? '')
    const age = now() - at
    return Number.isFinite(at) && age > -LEASE_MS && age < LEASE_MS
  }

  /**
   * The record to show: the oldest one that can be acted on here, otherwise the
   * oldest one. Others wait their turn (`recoveryPending`).
   */
  function selectRecovery() {
    const records = store.list()
    const shown = (!locks?.request && records.find((record) => !liveElsewhere(record))) || records[0] || null
    return {
      recovery: shown,
      recoveryDurable: shown ? store.durable(shown.id) : true,
      recoveryPending: Math.max(0, records.length - 1),
    }
  }

  function syncRecovery(patch = {}) {
    set({ ...selectRecovery(), ...patch })
    checkOtherTab()
  }

  /**
   * While another tab holds the pairing lock, its record may describe a live
   * attempt rather than an abandoned token, so recovery actions stay hidden
   * here until that tab releases the lock.
   */
  async function checkOtherTab() {
    if (state.recovery && !locks?.request && !isPairingActive(state) && !state.recoveryBusy) return checkUnlocked()
    if (!state.recovery || holdingLock || isPairingActive(state) || state.recoveryBusy || !locks?.query) {
      if (state.recoveryElsewhere) set({ recoveryElsewhere: false })
      return
    }
    const held = await locks.query().then(
      (snapshot) => (snapshot?.held || []).some((lock) => lock?.name === PAIRING_LOCK),
      () => false,
    )
    if (held && (holdingLock || isPairingActive(state) || state.recoveryBusy)) return
    if (state.recoveryElsewhere !== held) set({ recoveryElsewhere: held })
    if (!held || waitingForOtherTab) return
    waitingForOtherTab = true
    try {
      // Granted once the other tab releases the lock; released immediately.
      await locks.request(PAIRING_LOCK, { mode: 'shared' }, async () => {})
    } catch {
      // Ignore: the next storage event or reload checks again.
    } finally {
      waitingForOtherTab = false
    }
    syncRecovery({ recoveryElsewhere: false, recoveryView: state.recoveryView === 'other-tab' ? null : state.recoveryView })
  }

  /**
   * Without locks, tabs cannot see each other's attempts. A record another tab
   * refreshed within the lease is treated as a live attempt (no actions) until
   * its lease lapses.
   */
  let unlockedTimer = null
  function checkUnlocked() {
    const live = liveElsewhere(state.recovery)
    const elsewhere = live ? 'possible' : false
    if (state.recoveryElsewhere !== elsewhere) set({ recoveryElsewhere: elsewhere })
    clearTimeout(unlockedTimer)
    if (live) {
      const at = Date.parse(state.recovery.updatedAt ?? state.recovery.startedAt)
      unlockedTimer = setTimeout(() => syncRecovery(), Math.max(1000, at + LEASE_MS - now() + 1000))
    }
  }

  function onStorage(event) {
    if (event.key !== null && !event.key?.startsWith(`${RECOVERY_KEY}:`)) return
    const next = selectRecovery()
    // A heartbeat (only the lease changed) must not clear what this tab shows;
    // any other change to the shown record does.
    syncRecovery(content(next.recovery) === content(state.recovery) ? {} : { recoveryView: null })
  }

  /** Runs work under the cross-tab pairing lock. Resolves false when another tab holds it. */
  async function withLock(work) {
    if (!locks?.request) {
      await work()
      return true
    }
    return locks.request(PAIRING_LOCK, { ifAvailable: true }, async (lock) => {
      if (!lock) return false
      holdingLock = true
      try {
        await work()
      } finally {
        holdingLock = false
      }
      return true
    })
  }

  /**
   * Whether the attempt's record is still exactly as the attempt last wrote it.
   * Without locks, a tab that saw the lease lapse (for example while this tab
   * was suspended) may have revoked, cleared, claimed or updated it; from then
   * on the record is that tab's and this attempt never writes it again.
   */
  function owned(current) {
    return Boolean(current.record) && JSON.stringify(store.get(current.record.id)) === JSON.stringify(current.record)
  }

  function finish(current, patch) {
    if (attempt !== current) return
    stopHeartbeat()
    // The attempt has ended: its record no longer belongs to a live attempt.
    if (owned(current)) current.record = store.write({ ...current.record, active: false, updatedAt: new Date(now()).toISOString() })
    else current.record = null
    syncRecovery({ ...patch, phase: 'done', cancellable: false })
    log({ protocol: state.protocol, outcome: state.outcome, code: state.code })
  }

  /** Writes the attempt's own record. Returns whether it is durable (in storage). */
  function record(current, patch) {
    if (current.record && !owned(current)) {
      current.record = null
      current.takenOver = true
      throw TAKEN_OVER
    }
    current.record = store.write({ ...current.record, ...patch, active: true, updatedAt: new Date(now()).toISOString() })
    ownRecords.add(current.record.id)
    syncRecovery()
    if (!heartbeat && !locks?.request) {
      heartbeat = setInterval(() => {
        if (attempt !== current || !owned(current) || !isPairingActive(state)) return stopHeartbeat()
        current.record = store.write({ ...current.record, updatedAt: new Date(now()).toISOString() })
      }, HEARTBEAT_MS)
    }
    return store.durable(current.record.id)
  }

  function stopHeartbeat() {
    clearInterval(heartbeat)
    heartbeat = null
  }

  function forget(current) {
    if (owned(current)) store.clear(current.record.id)
    current.record = null
  }

  /** Revocation deletes the token; a 404 means it is already gone. */
  async function revokeId(id) {
    try {
      await api.revokeApiToken(id)
      return true
    } catch (err) {
      return err?.status === 404
    }
  }

  /**
   * Revokes the attempt's own unused token. Clears the recovery record on success;
   * on failure keeps it (revokeFailed) so the user can retry or acknowledge.
   */
  async function revokeOwn(current) {
    const revoked = await revokeId(current.record.tokenId)
    current.onTokensChanged?.()
    if (revoked) forget(current)
    else record(current, { revokeFailed: true })
    return revoked
  }

  /** Ends the attempt with a definitive failure: the extension does not hold the token. */
  async function reject(current, outcome, code, extra = {}) {
    // Definitive: the extension does not hold the token, even if it was sent.
    current.rejected = true
    let tokenRevoked = false
    if (current.record?.tokenId) {
      record(current, { kind: 'unused', code })
      tokenRevoked = await revokeOwn(current)
    }
    finish(current, { outcome, code, tokenRevoked, ...extra })
  }

  /** Ends the attempt keeping the token, which may be in use by the extension. */
  async function ambiguous(current, code) {
    current.onTokensChanged?.()
    set({ phase: 'settling', cancellable: false })
    record(current, { code })
    // Let any request the extension had already sent (for example a verification
    // aborted by the disconnect) reach the server before the baseline is taken.
    if (settleMs > 0) await new Promise((resolve) => setTimeout(resolve, settleMs))
    // A server-time baseline lets later checks see whether the extension used the
    // token after this attempt ended. Without it, absence of use proves nothing.
    try {
      const rows = await api.apiTokens()
      const row = Array.isArray(rows) ? rows.find((entry) => entry?.id === current.record.tokenId) : null
      if (row) record(current, { baselineKnown: true, baselineUsedAt: row.last_used_at ?? null })
    } catch (err) {
      if (err === TAKEN_OVER) throw err
      // Taken on the next check instead.
    }
    finish(current, { outcome: 'ambiguous', code })
  }

  function connected(current, outcome) {
    current.onTokensChanged?.()
    // Another tab may have revoked the token meanwhile: never claim a connection then.
    if (!owned(current)) return finish(current, { outcome: 'unavailable', code: 'handled-elsewhere' })
    forget(current)
    finish(current, { outcome, code: outcome })
  }

  async function mint(current) {
    // Without locks another tab may have started since this attempt's check.
    if (store.read()) {
      finish(current, { outcome: 'unavailable', code: 'recovery-required' })
      return null
    }
    const name = tokenName(current.tokenPayload?.name)
    let id = null
    try {
      id = newRecoveryId()
    } catch {
      // Handled below: no attempt without a recoverable record.
    }
    const durable = id !== null && record(current, {
      version: 1,
      id,
      kind: 'minting',
      tokenName: name,
      tokenId: null,
      protocol: state.protocol,
      startedAt: new Date(now()).toISOString(),
    })
    if (!durable) {
      // Without a durable record a lost response or reload could orphan the
      // token, so nothing is created.
      forget(current)
      syncRecovery()
      finish(current, { outcome: 'unavailable', code: 'recovery-unavailable' })
      return null
    }
    // Without locks, another tab may have started at the same moment. Each
    // attempt checks after writing its own record, so at least the later one
    // usually sees the other and stops before creating a token. If neither sees
    // the other in time, both continue, each with its own record.
    const others = store.list().filter((entry) => entry.id !== id)
    if (others.length) {
      forget(current)
      syncRecovery()
      finish(current, { outcome: 'unavailable', code: others.some(liveElsewhere) ? 'other-tab' : 'recovery-required' })
      return null
    }
    let created
    try {
      created = await api.createApiToken({ ...current.tokenPayload, name })
    } catch (err) {
      current.onTokensChanged?.()
      const definitive = mintFailure(err)
      if (definitive) {
        forget(current)
        finish(current, { outcome: 'failed', code: definitive })
      } else {
        // The token may exist. It was never sent; recovery finds it by its name.
        finish(current, { outcome: 'failed', code: 'mint-unknown' })
      }
      return null
    }
    const hasId = isRecord(created) && Number.isSafeInteger(created.id) && created.id > 0
    if (!hasId || typeof created.token !== 'string' || !created.token) {
      current.onTokensChanged?.()
      if (hasId) {
        current.mintedId = created.id
        record(current, { kind: 'unused', tokenId: created.id })
        await reject(current, 'failed', 'error')
      } else {
        finish(current, { outcome: 'failed', code: 'mint-unknown' })
      }
      return null
    }
    current.mintedId = created.id
    record(current, { kind: 'unused', tokenId: created.id })
    current.token = { id: created.id, name }
    set({ token: current.token })
    return created.token
  }

  async function runSecure(current, target) {
    set({ protocol: V2, phase: 'challenge', cancellable: true })
    const port = bridge.openPairingPort(target)
    if (!port) return finish(current, { outcome: 'unavailable', code: 'not-installed' })
    current.port = port

    if (!port.post({ type: EXTENSION_MESSAGE_TYPES.authorizeOrigin, protocolVersion: V2 })) {
      return finish(current, { outcome: 'failed', code: 'pairing-ended' })
    }
    const challengeResult = await port.next(CHALLENGE_TIMEOUT_MS)
    if (current.cancelled) return finish(current, { outcome: 'cancelled', code: 'cancelled' })
    if (challengeResult.timedOut) return finish(current, { outcome: 'unavailable', code: 'timeout' })
    if (!challengeResult.response) return finish(current, { outcome: 'failed', code: 'pairing-ended' })
    const response = challengeResult.response
    const rejection = secureRejectionCode(response)
    if (rejection) return finish(current, { outcome: 'rejected', code: rejection })
    if (!isRecord(response) || response.ok !== true || response.protocolVersion !== V2 ||
        typeof response.challenge !== 'string' || !response.challenge ||
        !Number.isFinite(response.expiresInMs) || response.expiresInMs <= 0) {
      return finish(current, { outcome: 'failed', code: 'unexpected-response' })
    }
    const challenge = response.challenge
    const deadline = now() + Math.min(response.expiresInMs, MAX_CHALLENGE_MS)
    set({ phase: 'minting', deadline })

    const token = await mint(current)
    if (token === null) return undefined
    if (current.cancelled) return reject(current, 'cancelled', 'cancelled')
    if (port.disconnected) return reject(current, 'failed', 'pairing-ended')
    if (now() >= deadline - SEND_MARGIN_MS) return reject(current, 'rejected', 'expired')

    set({ phase: 'confirming' })
    // Recorded before sending: from here on the extension may hold the token.
    // Never sent unless that record is durable and still this attempt's (the
    // check and the post run synchronously, with nothing awaited in between).
    if (!record(current, { kind: 'sent' })) return reject(current, 'failed', 'recovery-unavailable')
    if (!port.post({ type: EXTENSION_MESSAGE_TYPES.configure, protocolVersion: V2, challenge, token })) {
      return reject(current, 'failed', 'pairing-ended')
    }
    current.sent = true

    const result = await port.next(deadline - now() + CONFIRM_GRACE_MS)
    if (result.response) {
      const reply = result.response
      if (isRecord(reply) && reply.ok === true && reply.protocolVersion === V2 && reply.configured === true) {
        return connected(current, 'connected')
      }
      const code = secureRejectionCode(reply)
      if (code) return reject(current, 'rejected', code)
      return ambiguous(current, 'unexpected-response')
    }
    if (result.closed) return ambiguous(current, 'stopped-waiting')
    if (result.timedOut) return ambiguous(current, 'timeout')
    return ambiguous(current, 'disconnected')
  }

  async function runLegacy(current, target, replaceExisting) {
    set({ protocol: V1, phase: 'authorizing', cancellable: false })
    const authorized = await bridge.legacyAuthorize({ target })
    if (authorized.status !== 'authorized') {
      const outcome = authorized.status === 'legacy-access-required' ? 'rejected' : 'failed'
      return finish(current, { outcome, code: authorized.status })
    }

    set({ phase: 'minting' })
    const token = await mint(current)
    if (token === null) return undefined

    set({ phase: 'configuring' })
    if (!record(current, { kind: 'sent' })) return reject(current, 'failed', 'recovery-unavailable')
    current.sent = true
    const result = await bridge.legacyConfigure({ target, token, replaceExisting })
    if (result.status === 'connected' || result.status === 'connected-degraded') {
      return connected(current, result.status)
    }
    if (result.definitive) {
      return reject(current, 'rejected', result.status, {
        replacementRequired: result.status === 'replacement-confirmation-required',
      })
    }
    return ambiguous(current, result.status)
  }

  async function run(current, { replaceExisting }) {
    const detected = await bridge.detect()
    if (current.cancelled) return finish(current, { outcome: 'cancelled', code: 'cancelled' })
    if (detected.status !== 'available') return finish(current, { outcome: 'unavailable', code: detected.status })
    // The detected protocol is pinned for the rest of this attempt.
    if (detected.protocol === V2) return runSecure(current, detected.target)
    if (detected.protocol === V1) return runLegacy(current, detected.target, replaceExisting)
    return finish(current, { outcome: 'unavailable', code: 'incompatible' })
  }

  /**
   * Starts an attempt unless one is already running in this tab or another
   * dashboard tab, or a token from an earlier attempt is unresolved.
   */
  async function start({ tokenPayload, replaceExisting = false, onTokensChanged } = {}) {
    if ((attempt && isPairingActive(state)) || state.recoveryBusy) return
    if (store.read()) {
      syncRecovery()
      return
    }
    const current = { tokenPayload, onTokensChanged, cancelled: false, sent: false, token: null, port: null, record: null }
    attempt = current
    set({ ...initialPairingState, phase: 'detecting', cancellable: true })
    try {
      const ran = await withLock(async () => {
        // Another tab may have left a token behind since this tab last looked.
        if (store.read()) return finish(current, { outcome: 'unavailable', code: 'recovery-required' })
        return run(current, { replaceExisting })
      })
      if (!ran) finish(current, { outcome: 'unavailable', code: 'other-tab' })
    } catch (err) {
      if (err === TAKEN_OVER || current.takenOver) {
        // Another tab resolved, claimed or updated this attempt's record while
        // it was suspended. A token the extension does not hold (never sent, or
        // definitively rejected) is revoked without touching the record (a 404
        // means that tab already did); one it may hold is left to the record.
        if (current.sent && !current.rejected) return finish(current, { outcome: 'unavailable', code: 'handled-elsewhere' })
        const tokenRevoked = current.mintedId ? await revokeId(current.mintedId) : false
        if (current.mintedId) current.onTokensChanged?.()
        const code = current.mintedId && !tokenRevoked ? 'resolved-elsewhere-leftover' : 'resolved-elsewhere'
        return finish(current, { outcome: 'unavailable', code, tokenRevoked })
      }
      // Unexpected failure. A token that was never sent is revoked; any other
      // stays in the recovery record for review.
      if (current.record?.kind === 'unused') await reject(current, 'failed', 'error').catch(() => {})
      else finish(current, { outcome: 'failed', code: 'error' })
    } finally {
      current.port?.close()
      if (attempt === current && isPairingActive(state)) finish(current, { outcome: 'failed', code: 'error' })
    }
  }

  /** Stops the current attempt. After the token was sent the outcome is ambiguous. */
  function cancel() {
    const current = attempt
    if (!current || !state.cancellable || current.cancelled) return
    current.cancelled = true
    set({ cancellable: false })
    current.port?.close()
  }

  /**
   * Runs a recovery action under the lock, against exactly the record the user
   * acted on. If that record has gone or changed (other than its lease) since
   * it was shown, nothing is done and the view is refreshed. Never acts while
   * an attempt runs in this or another tab.
   */
  async function recover(expected, action) {
    if (state.recoveryBusy || isPairingActive(state)) return
    const stale = () => {
      const latest = store.get(expected.id)
      if (latest && content(latest) === content(expected)) return false
      syncRecovery({ recoveryView: latest && selectRecovery().recovery?.id === expected.id ? 'changed' : 'superseded', recoveryResult: null, recoveryResultName: null })
      return true
    }
    if (stale()) return
    if (!locks?.request) {
      // Re-read now: never act on a record another tab's live attempt owns.
      if (liveElsewhere(store.get(expected.id))) {
        syncRecovery()
        return
      }
    } else if (state.recoveryElsewhere) return
    set({ recoveryBusy: true, recoveryResult: null, recoveryResultName: null })
    let view = null
    let result = null
    let name = null
    let superseded = false
    const expectedId = expected.id
    try {
      const ran = await withLock(async () => {
        const current = store.get(expectedId)
        if (!current || content(current) !== content(expected)) {
          superseded = true
          return
        }
        name = current.tokenName
        ;({ view = null, result = null } = await action(current))
      })
      if (!ran) view = 'other-tab'
    } catch {
      view = 'request-failed'
    } finally {
      // A note belongs to the record it was about; another record may be shown now.
      const sameRecord = selectRecovery().recovery?.id === expectedId
      if (superseded) view = sameRecord ? 'changed' : 'superseded'
      else if (!sameRecord) view = null
      syncRecovery({ recoveryBusy: false, recoveryView: view, recoveryResult: result, recoveryResultName: result ? name : null })
    }
  }

  /**
   * Finds the recorded token, only while it still carries the attempt's unique
   * name, so a recorded ID can never point recovery at an unrelated token.
   */
  async function locate(current) {
    const rows = await api.apiTokens()
    const list = Array.isArray(rows) ? rows : []
    if (current.kind === 'minting') {
      const matches = list.filter((row) => row?.name === current.tokenName)
      return { row: matches.length === 1 ? matches[0] : null, duplicates: matches.length > 1 }
    }
    const row = list.find((entry) => entry?.id === current.tokenId) ?? null
    if (row && row.name !== current.tokenName) return { row: null, mismatch: true }
    return { row }
  }

  /**
   * The record an action is for: the one the user was shown (passed by the
   * caller), otherwise the one this tab shows. Never reselected from storage,
   * so an action cannot move to another attempt's token.
   */
  function targetRecord(shown) {
    return shown ?? state.recovery
  }

  /**
   * After a network call: true only while the record is exactly as recovery
   * read it. Without locks another tab may have cleared or rewritten it
   * meanwhile, and acting then could revive a resolved record or touch a token
   * a resumed attempt is using.
   */
  function unchanged(record) {
    const latest = store.get(record.id)
    // A lease-only change is the owner finishing; a live owner fails the lease check.
    // With Web Locks this tab holds the lock, so no live attempt elsewhere can own it.
    return Boolean(latest) && content(latest) === content(record) && (Boolean(locks?.request) || !liveElsewhere(latest))
  }

  /** Re-reads the token list. Never revokes; resolves records that need nothing more. */
  async function checkRecovery({ record: shown, onTokensChanged } = {}) {
    // Without a record this is the automatic check of whatever is shown now.
    if (!shown && !state.recoveryBusy && !isPairingActive(state)) syncRecovery()
    const current = targetRecord(shown)
    if (!current) {
      syncRecovery({ recoveryView: null })
      return
    }
    await recover(current, async (record) => {
      const { row, duplicates, mismatch } = await locate(record)
      if (duplicates) return { view: 'duplicate-names' }
      if (mismatch) return { view: 'name-mismatch' }
      if (!unchanged(record)) return { view: 'changed' }
      if (record.kind === 'minting') {
        if (!row) return { view: 'not-found' }
        store.write({ ...record, kind: 'unused', tokenId: row.id })
        return {}
      }
      if (!row) {
        store.clear(record.id)
        onTokensChanged?.()
        return { result: 'already-gone' }
      }
      if (record.kind !== 'sent') return {}
      if (!record.baselineKnown) {
        // Taken now, not when pairing ended: earlier use is absorbed, so it
        // cannot support "not used since pairing ended".
        store.write({ ...record, baselineKnown: true, baselineUsedAt: row.last_used_at ?? null, baselineLate: true })
        return { view: 'baseline-recorded' }
      }
      if (usedAfter(row.last_used_at, record.baselineUsedAt)) {
        // Strong evidence, not proof: a request delayed in transit could also
        // land after the baseline. The record stays until the user decides.
        return { view: 'likely-in-use' }
      }
      return { view: 'not-used-since' }
    })
  }

  /** Revokes the recorded token when the user chooses to, or retries a failed revocation. */
  async function revokeRecoveredToken({ record: shown, onTokensChanged } = {}) {
    const current = targetRecord(shown)
    if (!current) return
    await recover(current, async (record) => {
      const { row, duplicates, mismatch } = await locate(record)
      if (duplicates) return { view: 'duplicate-names' }
      if (mismatch) return { view: 'name-mismatch' }
      if (!unchanged(record)) return { view: 'changed' }
      if (!row) {
        if (record.kind === 'minting') return { view: 'not-found' }
        store.clear(record.id)
        return { result: 'already-gone' }
      }
      // Claimed before the request: an attempt resuming in another tab sees the
      // change and stops before sending the token. Without locks the claim is
      // also a fresh lease, so other tabs offer no actions on the record (such
      // as Keep token) while the revocation runs, or for a minute if this tab
      // closes meanwhile.
      const claim = store.write({ ...store.get(record.id), revoking: true, active: !locks?.request, updatedAt: new Date(now()).toISOString() })
      if (await revokeId(row.id)) {
        store.clear(record.id)
        return { result: 'revoked' }
      }
      if (content(store.get(record.id)) === content(claim)) {
        store.write({ ...claim, kind: record.kind === 'minting' ? 'unused' : record.kind, tokenId: row.id, revokeFailed: true, revoking: false, active: false })
      }
      return { view: 'revoke-failed' }
    })
    onTokensChanged?.()
  }

  /** The user keeps the token (in use) or leaves it under API tokens to handle there. */
  async function acknowledgeRecovery({ record: shown } = {}) {
    const current = targetRecord(shown)
    if (!current) return
    await recover(current, async (record) => {
      store.clear(record.id)
      return { result: record.kind === 'sent' ? 'kept' : 'acknowledged' }
    })
  }

  function dismiss() {
    if (isPairingActive(state)) return
    attempt = null
    set({ ...initialPairingState, ...selectRecovery(), recoveryElsewhere: state.recoveryElsewhere })
  }

  return {
    start,
    cancel,
    checkRecovery,
    revokeRecoveredToken,
    acknowledgeRecovery,
    dismiss,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      if (!watching && typeof window !== 'undefined') {
        watching = true
        window.addEventListener('storage', onStorage)
        checkOtherTab()
      }
      return () => listeners.delete(listener)
    },
  }
}

export const extensionPairing = createExtensionPairing()
