import { api as defaultApi } from '../api.js'
import { extensionBridge } from './extensionBridge.js'
import {
  EXTENSION_MESSAGE_TYPES,
  EXTENSION_PROTOCOL_VERSION,
  EXTENSION_SECURE_PROTOCOL_VERSION,
} from './extensionTargets.js'

/**
 * One extension pairing attempt at a time, outside the React tree, so leaving
 * and returning to Settings neither orphans a port nor starts a second attempt.
 *
 * Token rules:
 * - A token is minted only after the extension has proved it will accept it
 *   (a v2 challenge, or a legacy authorize-origin success).
 * - Only this attempt's token is ever revoked, and only when it was never sent
 *   or the extension definitively rejected it.
 * - After sending, a timeout, disconnect, cancellation or unexpected reply is
 *   ambiguous: the extension may have saved the token, so it is kept.
 */

export const PAIRING_LOCK = 'usage-dashboard:extension-pairing'
const V1 = EXTENSION_PROTOCOL_VERSION
const V2 = EXTENSION_SECURE_PROTOCOL_VERSION
export const CHALLENGE_TIMEOUT_MS = 5000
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

const ACTIVE_PHASES = new Set(['detecting', 'challenge', 'minting', 'confirming', 'authorizing', 'configuring'])

export const initialPairingState = Object.freeze({
  phase: 'idle',
  protocol: null,
  outcome: null,
  code: null,
  deadline: null,
  token: null,
  tokenRevoked: false,
  revokeFailed: false,
  replacementRequired: false,
  cancellable: false,
  error: '',
})

export function isPairingActive(state) {
  return ACTIVE_PHASES.has(state.phase)
}

/**
 * An ambiguous attempt left a token the extension may be using. The user keeps
 * or revokes it before another token can be minted, so retries cannot pile up
 * unaccounted tokens.
 */
export function awaitsTokenDecision(state) {
  return state.phase === 'done' && state.outcome === 'ambiguous' && Boolean(state.token) && !state.tokenRevoked
}

function isRecord(value) {
  return typeof value === 'object' && value !== null
}

function secureRejectionCode(response) {
  if (isRecord(response) && response.ok === false && response.protocolVersion === V2 &&
      SECURE_DEFINITIVE_CODES.has(response.code)) return response.code
  return null
}

function defaultLog(outcome) {
  // Fixed vocabulary only: never tokens, prefixes, challenges or raw messages.
  const write = outcome.outcome === 'connected' ? console.info : console.warn
  write('[Usage Dashboard] extension pairing', outcome)
}

export function createExtensionPairing({
  bridge = extensionBridge,
  api = defaultApi,
  locks = globalThis.navigator?.locks,
  now = () => Date.now(),
  log = defaultLog,
} = {}) {
  let state = initialPairingState
  let attempt = null
  const listeners = new Set()

  function set(patch) {
    state = { ...state, ...patch }
    listeners.forEach((listener) => listener())
  }

  function finish(current, patch) {
    if (attempt !== current) return
    set({ ...patch, phase: 'done', cancellable: false })
    log({ protocol: state.protocol, outcome: state.outcome, code: state.code })
  }

  async function revoke(current) {
    const token = current.token
    if (!token?.id) return {}
    try {
      await api.revokeApiToken(token.id)
      return { tokenRevoked: true }
    } catch (err) {
      // Revocation deletes the token; 404 means it is already gone.
      return err?.status === 404 ? { tokenRevoked: true } : { revokeFailed: true }
    } finally {
      current.onTokensChanged?.()
    }
  }

  /** Ends the attempt with a definitive failure, revoking its unused token. */
  async function reject(current, outcome, code, extra = {}) {
    const cleanup = await revoke(current)
    finish(current, { outcome, code, ...cleanup, ...extra })
  }

  /** Ends the attempt keeping the token, which may be in use by the extension. */
  function ambiguous(current, code) {
    current.onTokensChanged?.()
    finish(current, { outcome: 'ambiguous', code })
  }

  async function mint(current) {
    try {
      const created = await api.createApiToken(current.tokenPayload)
      if (!isRecord(created) || !created.id || typeof created.token !== 'string' || !created.token) {
        current.token = created?.id ? { id: created.id, name: created.name } : null
        await reject(current, 'failed', 'mint-failed')
        return null
      }
      current.token = { id: created.id, name: created.name }
      set({ token: current.token })
      return created.token
    } catch (err) {
      // An HTTP error means the server answered and created nothing. Without an
      // answer a token may exist, but its ID is unknown: it was never sent, and
      // Settings asks the user to find and revoke it.
      current.onTokensChanged?.()
      if (err?.status) finish(current, { outcome: 'failed', code: 'mint-failed', error: err.message || '' })
      else finish(current, { outcome: 'failed', code: 'mint-unknown' })
      return null
    }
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
    if (!port.post({ type: EXTENSION_MESSAGE_TYPES.configure, protocolVersion: V2, challenge, token })) {
      return reject(current, 'failed', 'pairing-ended')
    }
    current.sent = true

    const result = await port.next(deadline - now() + CONFIRM_GRACE_MS)
    if (result.response) {
      const reply = result.response
      if (isRecord(reply) && reply.ok === true && reply.protocolVersion === V2 && reply.configured === true) {
        current.onTokensChanged?.()
        return finish(current, { outcome: 'connected', code: 'connected' })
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
    current.sent = true
    const result = await bridge.legacyConfigure({ target, token, replaceExisting })
    if (result.status === 'connected' || result.status === 'connected-degraded') {
      current.onTokensChanged?.()
      return finish(current, { outcome: result.status, code: result.status })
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
   * dashboard tab. Resolves when the attempt has ended.
   */
  async function start({ tokenPayload, replaceExisting = false, onTokensChanged } = {}) {
    if (attempt && (isPairingActive(state) || awaitsTokenDecision(state))) return
    const current = { tokenPayload, onTokensChanged, cancelled: false, sent: false, token: null, port: null }
    attempt = current
    set({ ...initialPairingState, phase: 'detecting', cancellable: true })
    try {
      if (locks?.request) {
        const ran = await locks.request(PAIRING_LOCK, { ifAvailable: true }, async (lock) => {
          if (!lock) return false
          await run(current, { replaceExisting })
          return true
        })
        if (!ran) finish(current, { outcome: 'unavailable', code: 'other-tab' })
      } else {
        await run(current, { replaceExisting })
      }
    } catch {
      // Unexpected failure: keep a token that might have been sent.
      if (current.sent) ambiguous(current, 'unexpected-response')
      else if (current.token) await reject(current, 'failed', 'error')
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

  /** Revokes the kept token after the user confirmed the extension does not use it. */
  async function revokeUnconfirmedToken() {
    const current = attempt
    if (!current || state.phase !== 'done' || state.outcome !== 'ambiguous' || state.tokenRevoked) return
    const cleanup = await revoke(current)
    if (attempt === current) set(cleanup)
  }

  function dismiss() {
    if (isPairingActive(state)) return
    attempt = null
    set(initialPairingState)
  }

  return {
    start,
    cancel,
    revokeUnconfirmedToken,
    dismiss,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export const extensionPairing = createExtensionPairing()
