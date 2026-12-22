import {
  EXTENSION_MESSAGE_TYPES,
  EXTENSION_PAIRING_PORT,
  EXTENSION_PROTOCOL_VERSION,
  EXTENSION_SECURE_PROTOCOL_VERSION,
  EXTENSION_V2_CAPABILITIES,
  getExtensionTargets,
} from './extensionTargets.js'

// A service worker may need to start before it answers.
const DEFAULT_TIMEOUT_MS = 3000
// Legacy authorize-origin waits for the user to answer a native permission prompt.
const DEFAULT_AUTHORIZE_TIMEOUT_MS = 60000
// Legacy configure also refreshes usage inside the extension before it answers.
const DEFAULT_CONFIGURE_TIMEOUT_MS = 30000

const V1 = EXTENSION_PROTOCOL_VERSION
const V2 = EXTENSION_SECURE_PROTOCOL_VERSION

// Legacy configure errors the v1 extension returns before it changes any setting.
// `configuration-failed` is excluded: v1 can raise it after saving the token.
const LEGACY_DEFINITIVE_CODES = new Set([
  'permission-denied',
  'replacement-confirmation-required',
  'invalid-message',
  'invalid-sender',
  'unsupported-protocol-version',
])

function defaultRuntime() {
  return globalThis.chrome?.runtime || null
}

function isRecord(value) {
  return typeof value === 'object' && value !== null
}

function capabilities(response) {
  return Array.isArray(response?.capabilities) ? response.capabilities : []
}

/** A v2 extension answers a v2 ping with every secure pairing capability. */
export function isSecurePingResponse(response) {
  const caps = capabilities(response)
  return isRecord(response) && response.ok === true && response.protocolVersion === V2 &&
    EXTENSION_V2_CAPABILITIES.every((cap) => caps.includes(cap))
}

/** The exact rejection a released v1 extension gives a v2 ping. */
function isLegacyVersionRejection(response) {
  return isRecord(response) && response.ok === false && response.protocolVersion === V1 &&
    response.code === 'unsupported-protocol-version'
}

/** v2 extensions answer every legacy request with this envelope and never act on it. */
function isSecureVersionRejection(response) {
  return isRecord(response) && response.ok === false && response.protocolVersion === V2 &&
    response.code === 'unsupported-protocol-version'
}

/** Legacy one-click setup needs an explicit v1 success with authorize-origin and no v2 indication. */
export function extensionSupportsOneClickSetup(response) {
  const caps = capabilities(response)
  return isRecord(response) && response.ok === true && response.protocolVersion === V1 &&
    caps.includes('authorize-origin') && !caps.includes('pairing-v2')
}

function sendRuntimeMessage({ runtime, target, message, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false
    const timeout = globalThis.setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ timedOut: true })
    }, timeoutMs)

    try {
      runtime.sendMessage(target.id, message, (response) => {
        if (settled) return
        settled = true
        globalThis.clearTimeout(timeout)
        const lastError = runtime.lastError
        if (lastError) resolve({ error: lastError.message || '' })
        else resolve({ response })
      })
    } catch (err) {
      if (settled) return
      settled = true
      globalThis.clearTimeout(timeout)
      resolve({ error: err instanceof Error ? err.message : '' })
    }
  })
}

// Chromium reports these when no listener received the message.
function notDelivered(message = '') {
  return /receiving end does not exist|could not establish connection/i.test(message)
}

async function probeTarget(runtime, target, timeoutMs) {
  const send = (protocolVersion) => sendRuntimeMessage({
    runtime, target, timeoutMs, message: { type: EXTENSION_MESSAGE_TYPES.ping, protocolVersion },
  })
  const secure = await send(V2)
  if (secure.timedOut) return { kind: 'timeout' }
  if (secure.error !== undefined) return { kind: notDelivered(secure.error) ? 'not-installed' : 'error' }
  if (isSecurePingResponse(secure.response)) return { kind: 'secure' }
  // Only the exact v1 rejection may lead to a legacy probe. Anything else could be
  // a v2-capable extension, and must never receive v1 messages.
  if (!isLegacyVersionRejection(secure.response)) return { kind: 'incompatible' }

  const legacy = await send(V1)
  if (legacy.timedOut) return { kind: 'timeout' }
  if (legacy.error !== undefined) return { kind: 'error' }
  if (extensionSupportsOneClickSetup(legacy.response)) return { kind: 'legacy' }
  const response = legacy.response
  if (isRecord(response) && response.ok === true && response.protocolVersion === V1 &&
      !capabilities(response).includes('pairing-v2')) return { kind: 'legacy-unsupported' }
  return { kind: 'incompatible' }
}

const UNAVAILABLE_PRIORITY = ['incompatible', 'timeout', 'error', 'legacy-unsupported', 'not-installed']

function openPort(runtime, target) {
  let port
  try {
    port = runtime.connect(target.id, { name: EXTENSION_PAIRING_PORT })
  } catch {
    return null
  }
  const queue = []
  let waiter = null
  let disconnected = false
  let closed = false

  function deliver(result) {
    const resolve = waiter
    waiter = null
    resolve?.(result)
  }

  port.onMessage.addListener((message) => {
    if (closed) return
    if (waiter) deliver({ response: message })
    else queue.push(message)
  })
  port.onDisconnect.addListener(() => {
    // Reading lastError marks it handled; its text is never kept.
    void runtime.lastError
    disconnected = true
    deliver({ disconnected: true })
  })

  return {
    get disconnected() {
      return disconnected || closed
    },
    /** Returns false when the message certainly was not sent. */
    post(message) {
      if (disconnected || closed) return false
      try {
        port.postMessage(message)
        return true
      } catch {
        disconnected = true
        return false
      }
    },
    /** Resolves with the next response, or why none arrived. */
    next(timeoutMs) {
      return new Promise((resolve) => {
        if (queue.length) return resolve({ response: queue.shift() })
        if (closed) return resolve({ closed: true })
        if (disconnected) return resolve({ disconnected: true })
        const timer = globalThis.setTimeout(() => {
          if (waiter !== settle) return
          waiter = null
          resolve({ timedOut: true })
        }, Math.max(0, timeoutMs))
        function settle(result) {
          globalThis.clearTimeout(timer)
          resolve(result)
        }
        waiter = settle
      })
    },
    close() {
      if (closed) return
      closed = true
      queue.length = 0
      deliver({ closed: true })
      try {
        port.disconnect()
      } catch {
        // Already disconnected.
      }
    },
  }
}

export function createExtensionBridge({
  runtime = defaultRuntime(),
  targets,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  authorizeTimeoutMs = DEFAULT_AUTHORIZE_TIMEOUT_MS,
  configureTimeoutMs = DEFAULT_CONFIGURE_TIMEOUT_MS,
} = {}) {
  /**
   * Finds the extension and the protocol to use for one attempt. A secure (v2)
   * target always wins. Legacy (v1) is chosen only when a target proved it is v1
   * and no other target gave an answer that could come from a v2 extension.
   */
  async function detect() {
    // Resolved per attempt: the production bundle runs before /runtime-config.js.
    const candidates = targets ?? getExtensionTargets()
    if (!runtime?.sendMessage || !candidates.length) return { status: 'unsupported-browser' }
    const results = []
    for (const target of candidates) {
      if (target.transport !== 'chromium') continue
      const result = { target, ...(await probeTarget(runtime, target, timeoutMs)) }
      if (result.kind === 'secure') {
        if (!runtime.connect) return { status: 'unsupported-browser' }
        return { status: 'available', protocol: V2, target }
      }
      results.push(result)
    }
    if (!results.length) return { status: 'unsupported-browser' }
    const uncertain = results.some((result) => ['incompatible', 'timeout', 'error'].includes(result.kind))
    const legacy = results.find((result) => result.kind === 'legacy')
    if (legacy && !uncertain) return { status: 'available', protocol: V1, target: legacy.target }
    const status = UNAVAILABLE_PRIORITY.find((kind) => results.some((result) => result.kind === kind))
    return { status: status || 'not-installed' }
  }

  /** Opens the document-bound v2 pairing port. */
  function openPairingPort(target) {
    if (!runtime?.connect || !target) return null
    return openPort(runtime, target)
  }

  async function legacyAuthorize({ target }) {
    const result = await sendRuntimeMessage({
      runtime,
      target,
      timeoutMs: authorizeTimeoutMs,
      message: { type: EXTENSION_MESSAGE_TYPES.authorizeOrigin, protocolVersion: V1 },
    })
    if (result.timedOut) return { status: 'timeout' }
    if (result.error !== undefined) return { status: notDelivered(result.error) ? 'not-installed' : 'error' }
    const response = result.response
    if (isRecord(response) && response.ok === true && response.protocolVersion === V1) return { status: 'authorized' }
    if (isSecureVersionRejection(response)) return { status: 'protocol-changed' }
    // Released v1 extensions request host access from the message handler, which
    // Chromium rejects without a user gesture (reported as configuration-failed).
    // Access granted in the extension Options lets authorize-origin succeed.
    if (isRecord(response) && response.ok === false && response.protocolVersion === V1 &&
        (response.code === 'permission-denied' || response.code === 'configuration-failed')) {
      return { status: 'legacy-access-required' }
    }
    return { status: 'error' }
  }

  /**
   * Sends a legacy configure request. `definitive` means the extension certainly
   * did not keep the token; every other failure may have saved it.
   */
  async function legacyConfigure({ target, token, replaceExisting = false }) {
    const message = { type: EXTENSION_MESSAGE_TYPES.configure, protocolVersion: V1, token }
    if (replaceExisting) message.replaceExisting = true
    const result = await sendRuntimeMessage({ runtime, target, timeoutMs: configureTimeoutMs, message })
    if (result.timedOut) return { status: 'timeout', definitive: false }
    if (result.error !== undefined) {
      return notDelivered(result.error)
        ? { status: 'not-installed', definitive: true }
        : { status: 'disconnected', definitive: false }
    }
    const response = result.response
    if (isRecord(response) && response.ok === true && response.protocolVersion === V1 && response.configured === true) {
      return { status: response.reachable === false ? 'connected-degraded' : 'connected' }
    }
    // A v2 extension only answers legacy messages with detection results.
    if (isSecureVersionRejection(response)) return { status: 'protocol-changed', definitive: true }
    if (isRecord(response) && response.ok === false && response.protocolVersion === V1 &&
        LEGACY_DEFINITIVE_CODES.has(response.code)) {
      return { status: response.code, definitive: true }
    }
    return { status: 'unexpected-response', definitive: false }
  }

  return { detect, openPairingPort, legacyAuthorize, legacyConfigure }
}

export const extensionBridge = createExtensionBridge()
