import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExtensionBridge, extensionSupportsOneClickSetup, isSecurePingResponse } from './extensionBridge.js'

const SECURE_PING = { ok: true, protocolVersion: 2, capabilities: ['pairing-v2', 'extension-initiated', 'pairing-port'] }
const V1_REJECTS_V2 = { ok: false, protocolVersion: 1, code: 'unsupported-protocol-version' }
const LEGACY_PING = { ok: true, protocolVersion: 1, capabilities: ['authorize-origin'] }
// What the v2 extension answers to a legacy ping.
const V2_LEGACY_PING = { ok: true, protocolVersion: 1, capabilities: ['pairing-v2'] }

/** responses: per extension id, a list of replies, an Error (lastError) or 'no-callback'. */
function fakeRuntime(responses) {
  const calls = []
  const runtime = {
    lastError: null,
    sendMessage(extensionId, message, callback) {
      calls.push({ extensionId, message })
      const response = responses[extensionId]?.shift()
      if (response instanceof Error) {
        runtime.lastError = { message: response.message }
        callback(undefined)
        runtime.lastError = null
        return
      }
      if (response !== 'no-callback') callback(response)
    },
  }
  return { runtime, calls }
}

const chrome = { key: 'chrome', id: 'chrome-id', transport: 'chromium' }
const edge = { key: 'edge', id: 'edge-id', transport: 'chromium' }
const missing = () => new Error('Could not establish connection. Receiving end does not exist.')

afterEach(() => {
  vi.useRealTimers()
})

describe('extension detection', () => {
  it('reports unsupported-browser without a messaging runtime', async () => {
    await expect(createExtensionBridge({ runtime: null, targets: [chrome] }).detect()).resolves.toEqual({ status: 'unsupported-browser' })
  })

  it('prefers secure pairing and never sends a v1 message to a v2 extension', async () => {
    const { runtime, calls } = fakeRuntime({ 'chrome-id': [SECURE_PING] })
    runtime.connect = vi.fn()
    const result = await createExtensionBridge({ runtime, targets: [chrome] }).detect()
    expect(result).toMatchObject({ status: 'available', protocol: 2, target: chrome })
    expect(calls).toEqual([{ extensionId: 'chrome-id', message: { type: 'usage-dashboard:ping', protocolVersion: 2 } }])
  })

  it('selects legacy only after the exact v1 rejection and an explicit v1 success', async () => {
    const { runtime, calls } = fakeRuntime({ 'chrome-id': [V1_REJECTS_V2, LEGACY_PING] })
    const result = await createExtensionBridge({ runtime, targets: [chrome] }).detect()
    expect(result).toMatchObject({ status: 'available', protocol: 1, target: chrome })
    expect(calls.map((call) => call.message.protocolVersion)).toEqual([2, 1])
  })

  it.each([
    ['a v2 indication on the v1 ping', [V1_REJECTS_V2, V2_LEGACY_PING], 'incompatible'],
    ['a v1 success without authorize-origin', [V1_REJECTS_V2, { ok: true, protocolVersion: 1 }], 'legacy-unsupported'],
    ['a v2 ping missing capabilities', [{ ok: true, protocolVersion: 2, capabilities: ['pairing-v2'] }], 'incompatible'],
    ['a v2 pairing rejection', [{ ok: false, protocolVersion: 2, code: 'pairing-not-enabled' }], 'incompatible'],
    ['a malformed reply', [{ hello: 'world' }], 'incompatible'],
    ['a transport error', [new Error('The message port closed before a response was received.')], 'error'],
  ])('never downgrades after %s', async (_name, replies, status) => {
    const { runtime, calls } = fakeRuntime({ 'chrome-id': replies })
    await expect(createExtensionBridge({ runtime, targets: [chrome] }).detect()).resolves.toEqual({ status })
    expect(calls.filter((call) => call.message.protocolVersion === 1).length).toBeLessThanOrEqual(1)
    expect(calls.every((call) => call.message.type === 'usage-dashboard:ping')).toBe(true)
  })

  it('does not infer v1 from a timeout', async () => {
    vi.useFakeTimers()
    const { runtime, calls } = fakeRuntime({ 'chrome-id': ['no-callback'] })
    const pending = createExtensionBridge({ runtime, targets: [chrome], timeoutMs: 5 }).detect()
    await vi.advanceTimersByTimeAsync(5)
    await expect(pending).resolves.toEqual({ status: 'timeout' })
    expect(calls).toHaveLength(1)
  })

  it('does not pick a legacy target while another target is uncertain', async () => {
    const { runtime } = fakeRuntime({ 'chrome-id': [{ ok: true, protocolVersion: 3 }], 'edge-id': [V1_REJECTS_V2, LEGACY_PING] })
    await expect(createExtensionBridge({ runtime, targets: [chrome, edge] }).detect()).resolves.toEqual({ status: 'incompatible' })
  })

  it('skips missing targets and picks the secure one', async () => {
    const { runtime } = fakeRuntime({ 'chrome-id': [missing()], 'edge-id': [SECURE_PING] })
    runtime.connect = vi.fn()
    await expect(createExtensionBridge({ runtime, targets: [chrome, edge] }).detect()).resolves.toMatchObject({ protocol: 2, target: edge })
  })

  it('reports not-installed when nothing receives the ping', async () => {
    const { runtime } = fakeRuntime({ 'chrome-id': [missing()] })
    await expect(createExtensionBridge({ runtime, targets: [chrome] }).detect()).resolves.toEqual({ status: 'not-installed' })
  })

  it('recognizes capabilities strictly', () => {
    expect(isSecurePingResponse(SECURE_PING)).toBe(true)
    expect(isSecurePingResponse({ ...SECURE_PING, protocolVersion: 1 })).toBe(false)
    expect(extensionSupportsOneClickSetup(LEGACY_PING)).toBe(true)
    expect(extensionSupportsOneClickSetup(V2_LEGACY_PING)).toBe(false)
    expect(extensionSupportsOneClickSetup({ ...LEGACY_PING, capabilities: ['authorize-origin', 'pairing-v2'] })).toBe(false)
  })
})

describe('legacy messages', () => {
  it('sends the token without a dashboard URL and maps success', async () => {
    const { runtime, calls } = fakeRuntime({ 'chrome-id': [{ ok: true, protocolVersion: 1, configured: true, reachable: false }] })
    const result = await createExtensionBridge({ runtime, targets: [chrome] }).legacyConfigure({ target: chrome, token: 'udt_secret', replaceExisting: true })
    expect(result).toEqual({ status: 'connected-degraded' })
    expect(calls[0].message).toEqual({ type: 'usage-dashboard:configure', protocolVersion: 1, token: 'udt_secret', replaceExisting: true })
  })

  it.each([
    [{ ok: false, protocolVersion: 1, code: 'replacement-confirmation-required' }, { status: 'replacement-confirmation-required', definitive: true }],
    [{ ok: false, protocolVersion: 1, code: 'permission-denied' }, { status: 'permission-denied', definitive: true }],
    [{ ok: false, protocolVersion: 2, code: 'unsupported-protocol-version' }, { status: 'protocol-changed', definitive: true }],
    [missing(), { status: 'not-installed', definitive: true }],
    // v1 can save the token and still report configuration-failed.
    [{ ok: false, protocolVersion: 1, code: 'configuration-failed' }, { status: 'unexpected-response', definitive: false }],
    [new Error('The message port closed before a response was received.'), { status: 'disconnected', definitive: false }],
    [{ ok: true, protocolVersion: 2, configured: true }, { status: 'unexpected-response', definitive: false }],
  ])('classifies configure reply %#', async (reply, expected) => {
    const { runtime } = fakeRuntime({ 'chrome-id': [reply] })
    await expect(createExtensionBridge({ runtime, targets: [chrome] }).legacyConfigure({ target: chrome, token: 't' })).resolves.toEqual(expected)
  })

  it('treats a configure timeout as ambiguous', async () => {
    vi.useFakeTimers()
    const { runtime } = fakeRuntime({ 'chrome-id': ['no-callback'] })
    const pending = createExtensionBridge({ runtime, targets: [chrome], configureTimeoutMs: 50 }).legacyConfigure({ target: chrome, token: 't' })
    await vi.advanceTimersByTimeAsync(50)
    await expect(pending).resolves.toEqual({ status: 'timeout', definitive: false })
  })

  it('asks for access in Options when the legacy extension cannot request it', async () => {
    const { runtime } = fakeRuntime({ 'chrome-id': [{ ok: false, protocolVersion: 1, code: 'configuration-failed', detail: 'This function must be called during a user gesture' }] })
    await expect(createExtensionBridge({ runtime, targets: [chrome] }).legacyAuthorize({ target: chrome })).resolves.toEqual({ status: 'legacy-access-required' })
  })

  it('maps authorize-origin results, including an extension upgraded mid-setup', async () => {
    const { runtime } = fakeRuntime({
      'chrome-id': [
        { ok: true, protocolVersion: 1, authorized: true },
        { ok: false, protocolVersion: 1, code: 'permission-denied' },
        { ok: false, protocolVersion: 2, code: 'unsupported-protocol-version' },
      ],
    })
    const bridge = createExtensionBridge({ runtime, targets: [chrome] })
    await expect(bridge.legacyAuthorize({ target: chrome })).resolves.toEqual({ status: 'authorized' })
    await expect(bridge.legacyAuthorize({ target: chrome })).resolves.toEqual({ status: 'legacy-access-required' })
    await expect(bridge.legacyAuthorize({ target: chrome })).resolves.toEqual({ status: 'protocol-changed' })
  })
})

describe('pairing port', () => {
  function fakePort() {
    const message = new Set()
    const disconnect = new Set()
    return {
      name: '',
      sent: [],
      onMessage: { addListener: (fn) => message.add(fn) },
      onDisconnect: { addListener: (fn) => disconnect.add(fn) },
      postMessage(value) {
        if (this.dead) throw new Error('Attempting to use a disconnected port object')
        this.sent.push(value)
      },
      disconnect: vi.fn(),
      reply: (value) => message.forEach((fn) => fn(value)),
      drop() {
        this.dead = true
        disconnect.forEach((fn) => fn())
      },
    }
  }

  it('connects with the v2 port name and queues replies', async () => {
    const port = fakePort()
    const runtime = { sendMessage: vi.fn(), connect: vi.fn(() => port) }
    const pairing = createExtensionBridge({ runtime, targets: [chrome] }).openPairingPort(chrome)
    expect(runtime.connect).toHaveBeenCalledWith('chrome-id', { name: 'usage-dashboard:pairing-v2' })
    expect(pairing.post({ a: 1 })).toBe(true)
    port.reply({ ok: true })
    await expect(pairing.next(10)).resolves.toEqual({ response: { ok: true } })
  })

  it('reports disconnects, failed posts and local close', async () => {
    const port = fakePort()
    const runtime = { sendMessage: vi.fn(), connect: () => port }
    const pairing = createExtensionBridge({ runtime, targets: [chrome] }).openPairingPort(chrome)
    const waiting = pairing.next(1000)
    port.drop()
    await expect(waiting).resolves.toEqual({ disconnected: true })
    expect(pairing.post({})).toBe(false)

    const second = fakePort()
    const closing = createExtensionBridge({ runtime: { sendMessage: vi.fn(), connect: () => second }, targets: [chrome] }).openPairingPort(chrome)
    const pending = closing.next(1000)
    closing.close()
    await expect(pending).resolves.toEqual({ closed: true })
    expect(second.disconnect).toHaveBeenCalled()
  })
})

it('resolves runtime-configured targets when detection runs, not at import', async () => {
  const previous = globalThis.__USAGE_DASHBOARD_CONFIG__
  const { runtime, calls } = fakeRuntime({ 'runtime-id': [SECURE_PING] })
  runtime.connect = vi.fn()
  const bridge = createExtensionBridge({ runtime })
  globalThis.__USAGE_DASHBOARD_CONFIG__ = { extensionTargets: { chrome: 'runtime-id' } }
  try {
    await expect(bridge.detect()).resolves.toMatchObject({ protocol: 2, target: { id: 'runtime-id' } })
    expect(calls[0].extensionId).toBe('runtime-id')
  } finally {
    globalThis.__USAGE_DASHBOARD_CONFIG__ = previous
  }
})
