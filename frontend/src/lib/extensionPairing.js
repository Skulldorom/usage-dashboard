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
 * Without Web Locks (an insecure context), a record this recent may belong to a
 * live attempt in another tab: longer than any attempt (two-minute challenge,
 * confirmation grace, settle, legacy timeouts).
 */
export const UNLOCKED_ATTEMPT_MS = 4 * 60 * 1000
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
  let state = { ...initialPairingState, recovery: store.read() }
  let attempt = null
  const listeners = new Set()
  let watching = false

  function set(patch) {
    state = { ...state, ...patch }
    listeners.forEach((listener) => listener())
  }

  let waitingForOtherTab = false
  /** Records written by attempts in this tab (not persisted: a reload forgets them). */
  const ownRecords = new Set()
  let holdingLock = false

  function syncRecovery(patch = {}) {
    set({ recovery: store.read(), recoveryDurable: store.durable(), ...patch })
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
   * Without locks, tabs cannot see each other's attempts, so a recent record
   * that this tab did not write is treated as possibly live until it is old
   * enough that no attempt can still be running.
   */
  let unlockedTimer = null
  function checkUnlocked() {
    const record = state.recovery
    const started = Date.parse(record?.startedAt ?? '')
    const age = now() - started
    const live = !ownRecords.has(record.id) && Number.isFinite(started) && age >= -UNLOCKED_ATTEMPT_MS && age < UNLOCKED_ATTEMPT_MS
    const elsewhere = live ? 'possible' : false
    if (state.recoveryElsewhere !== elsewhere) set({ recoveryElsewhere: elsewhere })
    clearTimeout(unlockedTimer)
    if (live) unlockedTimer = setTimeout(() => syncRecovery(), UNLOCKED_ATTEMPT_MS - age + 1000)
  }

  function onStorage(event) {
    if (event.key === null || event.key === RECOVERY_KEY) syncRecovery({ recoveryView: null })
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

  function finish(current, patch) {
    if (attempt !== current) return
    syncRecovery({ ...patch, phase: 'done', cancellable: false })
    log({ protocol: state.protocol, outcome: state.outcome, code: state.code })
  }

  /** Writes the attempt's record. Returns whether it is durable (in storage). */
  function record(current, patch) {
    current.record = store.write({ ...current.record, ...patch })
    ownRecords.add(current.record.id)
    syncRecovery()
    return store.durable()
  }

  function forget(current) {
    if (current.record) store.clear(current.record.id)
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
    } catch {
      // Taken on the next check instead.
    }
    finish(current, { outcome: 'ambiguous', code })
  }

  function connected(current, outcome) {
    current.onTokensChanged?.()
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
      // Without locks, another tab's new record can be what failed the read-back.
      const other = store.read()
      const code = other && other.id !== id ? 'recovery-required' : 'recovery-unavailable'
      finish(current, { outcome: 'unavailable', code })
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
        record(current, { kind: 'unused', tokenId: created.id })
        await reject(current, 'failed', 'error')
      } else {
        finish(current, { outcome: 'failed', code: 'mint-unknown' })
      }
      return null
    }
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
    // Never sent unless that record is durable.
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
    } catch {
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
   * Runs a recovery action under the lock, against the record the caller saw.
   * Never acts while an attempt runs in this or another tab.
   */
  async function recover(expectedId, action) {
    if (state.recoveryBusy || isPairingActive(state)) return
    if (!locks?.request) {
      set({ recovery: store.read() })
      if (state.recovery) checkUnlocked()
    }
    if (state.recoveryElsewhere) return
    set({ recoveryBusy: true, recoveryResult: null, recoveryResultName: null })
    let view = null
    let result = null
    let name = null
    try {
      const ran = await withLock(async () => {
        const current = store.read()
        if (!current || current.id !== expectedId) return
        name = current.tokenName
        ;({ view = null, result = null } = await action(current))
      })
      if (!ran) view = 'other-tab'
    } catch {
      view = 'request-failed'
    } finally {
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

  /** Re-reads the token list. Never revokes; resolves records that need nothing more. */
  async function checkRecovery({ onTokensChanged } = {}) {
    const current = store.read()
    if (!current) {
      syncRecovery({ recoveryView: null })
      return
    }
    await recover(current.id, async (record) => {
      const { row, duplicates, mismatch } = await locate(record)
      if (duplicates) return { view: 'duplicate-names' }
      if (mismatch) return { view: 'name-mismatch' }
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
  async function revokeRecoveredToken({ onTokensChanged } = {}) {
    const current = store.read()
    if (!current) return
    await recover(current.id, async (record) => {
      const { row, duplicates, mismatch } = await locate(record)
      if (duplicates) return { view: 'duplicate-names' }
      if (mismatch) return { view: 'name-mismatch' }
      if (!row) {
        if (record.kind === 'minting') return { view: 'not-found' }
        store.clear(record.id)
        return { result: 'already-gone' }
      }
      if (await revokeId(row.id)) {
        store.clear(record.id)
        return { result: 'revoked' }
      }
      store.write({ ...record, kind: record.kind === 'minting' ? 'unused' : record.kind, tokenId: row.id, revokeFailed: true })
      return { view: 'revoke-failed' }
    })
    onTokensChanged?.()
  }

  /** The user keeps the token (in use) or leaves it under API tokens to handle there. */
  async function acknowledgeRecovery() {
    const current = store.read()
    if (!current) return
    await recover(current.id, async (record) => {
      store.clear(record.id)
      return { result: record.kind === 'sent' ? 'kept' : 'acknowledged' }
    })
  }

  function dismiss() {
    if (isPairingActive(state)) return
    attempt = null
    set({ ...initialPairingState, recovery: store.read(), recoveryDurable: store.durable(), recoveryElsewhere: state.recoveryElsewhere })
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
