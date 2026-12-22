import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIRM_GRACE_MS, awaitsTokenDecision, createExtensionPairing } from './extensionPairing.js'

const CHALLENGE = '123e4567-e89b-42d3-a456-426614174000'
const target = { key: 'chrome', id: 'chrome-id', transport: 'chromium' }

/** A scripted pairing port: `replies` answer posts in order; a function reply runs lazily. */
function scriptedPort(replies) {
  const sent = []
  let waiter = null
  let closed = false
  const pending = []
  const port = {
    sent,
    disconnected: false,
    post(message) {
      if (port.disconnected || closed) return false
      sent.push(message)
      const reply = replies.shift()
      if (reply === undefined || reply === 'silent') return true
      queueMicrotask(() => port.push(typeof reply === 'function' ? reply(message) : reply))
      return true
    },
    push(result) {
      if (closed) return
      if (result.disconnected) port.disconnected = true
      if (waiter) {
        const resolve = waiter
        waiter = null
        resolve(result)
      } else pending.push(result)
    },
    next(timeoutMs) {
      return new Promise((resolve) => {
        if (pending.length) return resolve(pending.shift())
        if (closed) return resolve({ closed: true })
        const timer = setTimeout(() => {
          waiter = null
          resolve({ timedOut: true })
        }, timeoutMs)
        waiter = (result) => {
          clearTimeout(timer)
          resolve(result)
        }
      })
    },
    close: vi.fn(() => {
      if (closed) return
      closed = true
      const resolve = waiter
      waiter = null
      resolve?.({ closed: true })
    }),
  }
  return port
}

const challenge = { response: { ok: true, protocolVersion: 2, challenge: CHALLENGE, expiresInMs: 120000 } }
const rejection = (code) => ({ response: { ok: false, protocolVersion: 2, code } })

function setup({ detect = { status: 'available', protocol: 2, target }, port, legacy = {}, api: apiOverrides = {} } = {}) {
  const api = {
    createApiToken: vi.fn(async () => ({ id: 7, name: 'Chrome / Brave extension', token: 'udt_new_secret', token_prefix: 'udt_new' })),
    revokeApiToken: vi.fn(async () => null),
    ...apiOverrides,
  }
  const bridge = {
    detect: vi.fn(async () => detect),
    openPairingPort: vi.fn(() => port),
    legacyAuthorize: vi.fn(async () => legacy.authorize ?? { status: 'authorized' }),
    legacyConfigure: vi.fn(async () => legacy.configure ?? { status: 'connected' }),
  }
  const log = vi.fn()
  const pairing = createExtensionPairing({ bridge, api, locks: null, log })
  const onTokensChanged = vi.fn()
  const start = (options = {}) => pairing.start({ tokenPayload: { name: 'Chrome / Brave extension' }, onTokensChanged, ...options })
  return { api, bridge, pairing, start, log, onTokensChanged }
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('secure pairing', () => {
  it('mints after the challenge, sends configure once and keeps the token on commit', async () => {
    const port = scriptedPort([challenge, { response: { ok: true, protocolVersion: 2, configured: true } }])
    const { api, pairing, start, onTokensChanged } = setup({ port })
    await start()
    expect(port.sent).toEqual([
      { type: 'usage-dashboard:authorize-origin', protocolVersion: 2 },
      { type: 'usage-dashboard:configure', protocolVersion: 2, challenge: CHALLENGE, token: 'udt_new_secret' },
    ])
    expect(port.sent[1]).not.toHaveProperty('replaceExisting')
    expect(api.createApiToken).toHaveBeenCalledTimes(1)
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(onTokensChanged).toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ phase: 'done', protocol: 2, outcome: 'connected', token: { id: 7 } })
    expect(port.close).toHaveBeenCalled()
  })

  it.each(['pairing-not-enabled', 'pairing-busy', 'invalid-sender'])('stops before minting on %s', async (code) => {
    const port = scriptedPort([rejection(code)])
    const { api, pairing, start } = setup({ port })
    await start()
    expect(api.createApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', code })
  })

  it('stops before minting when the port closes before a challenge (service worker restart)', async () => {
    const port = scriptedPort([{ disconnected: true }])
    const { api, pairing, start } = setup({ port })
    await start()
    expect(api.createApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'failed', code: 'pairing-ended' })
  })

  it.each([
    'pairing-cancelled', 'permission-denied', 'candidate-verification-failed',
    'configuration-failed', 'invalid-challenge', 'pairing-not-enabled',
  ])('revokes only the new token after a definitive %s', async (code) => {
    const port = scriptedPort([challenge, rejection(code)])
    const { api, pairing, start } = setup({ port })
    await start()
    expect(api.revokeApiToken).toHaveBeenCalledTimes(1)
    expect(api.revokeApiToken).toHaveBeenCalledWith(7)
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', code, tokenRevoked: true })
  })

  it('treats an already deleted token as revoked', async () => {
    const port = scriptedPort([challenge, rejection('candidate-verification-failed')])
    const { pairing, start } = setup({ port, api: { revokeApiToken: vi.fn(async () => { throw Object.assign(new Error('API token not found'), { status: 404 }) }) } })
    await start()
    expect(pairing.getState()).toMatchObject({ tokenRevoked: true, revokeFailed: false })
  })

  it('reports a failed cleanup separately', async () => {
    const port = scriptedPort([challenge, rejection('pairing-cancelled')])
    const { pairing, start } = setup({ port, api: { revokeApiToken: vi.fn(async () => { throw new Error('offline') }) } })
    await start()
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', tokenRevoked: false, revokeFailed: true })
  })

  it.each([
    ['a disconnect after sending (lost acknowledgement)', { disconnected: true }, 'disconnected'],
    ['an unexpected reply', { response: { ok: true, protocolVersion: 2 } }, 'unexpected-response'],
    ['an unknown rejection code', rejection('something-new'), 'unexpected-response'],
  ])('keeps the token after %s', async (_name, reply, code) => {
    const port = scriptedPort([challenge, reply])
    const { api, pairing, start } = setup({ port })
    await start()
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'ambiguous', code })
    expect(awaitsTokenDecision(pairing.getState())).toBe(true)
  })

  it('waits for the challenge lifetime plus grace, then keeps the token', async () => {
    vi.useFakeTimers()
    const port = scriptedPort([{ response: { ...challenge.response, expiresInMs: 30000 } }, 'silent'])
    const { api, pairing, start } = setup({ port })
    const running = start()
    await vi.advanceTimersByTimeAsync(30000)
    expect(pairing.getState().phase).toBe('confirming')
    await vi.advanceTimersByTimeAsync(CONFIRM_GRACE_MS)
    await running
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'ambiguous', code: 'timeout' })
  })

  it('never waits longer than the two-minute pairing window plus grace', async () => {
    vi.useFakeTimers()
    const port = scriptedPort([{ response: { ...challenge.response, expiresInMs: 86_400_000 } }, 'silent'])
    const { pairing, start } = setup({ port })
    const running = start()
    await vi.advanceTimersByTimeAsync(120000 + CONFIRM_GRACE_MS)
    await running
    expect(pairing.getState()).toMatchObject({ outcome: 'ambiguous', code: 'timeout' })
  })

  it('treats stopping the wait after sending as ambiguous', async () => {
    const port = scriptedPort([challenge, 'silent'])
    const { api, pairing, start } = setup({ port })
    const running = start()
    await vi.waitFor(() => expect(pairing.getState().phase).toBe('confirming'))
    pairing.cancel()
    await running
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'ambiguous', code: 'stopped-waiting' })
  })

  it('does not send and revokes when the challenge expires while minting', async () => {
    let clock = 0
    const port = scriptedPort([{ response: { ...challenge.response, expiresInMs: 2000 } }])
    const { api, bridge, pairing, log } = setup({ port })
    const slowMint = vi.fn(async () => {
      clock += 1500
      return { id: 9, name: 'n', token: 'udt_x' }
    })
    const controller = createExtensionPairing({ bridge, api: { ...api, createApiToken: slowMint }, locks: null, now: () => clock, log })
    await controller.start({ tokenPayload: {} })
    expect(port.sent).toHaveLength(1)
    expect(api.revokeApiToken).toHaveBeenCalledWith(9)
    expect(controller.getState()).toMatchObject({ outcome: 'rejected', code: 'expired', tokenRevoked: true })
    expect(pairing.getState().phase).toBe('idle')
  })

  it('does not send and revokes when the port closes while minting', async () => {
    const port = scriptedPort([challenge])
    const { api, pairing, start } = setup({
      port,
      api: { createApiToken: vi.fn(async () => { port.disconnected = true; return { id: 3, name: 'n', token: 'udt_x' } }) },
    })
    await start()
    expect(port.sent).toHaveLength(1)
    expect(api.revokeApiToken).toHaveBeenCalledWith(3)
    expect(pairing.getState()).toMatchObject({ outcome: 'failed', code: 'pairing-ended' })
  })

  it('does not send and revokes when the user cancels while minting', async () => {
    const port = scriptedPort([challenge])
    let pairingRef
    const { api, pairing, start } = setup({
      port,
      api: { createApiToken: vi.fn(async () => { pairingRef.cancel(); return { id: 4, name: 'n', token: 'udt_x' } }) },
    })
    pairingRef = pairing
    await start()
    expect(port.sent).toHaveLength(1)
    expect(api.revokeApiToken).toHaveBeenCalledWith(4)
    expect(pairing.getState()).toMatchObject({ outcome: 'cancelled' })
  })

  it('distinguishes a definitive mint failure from a lost mint response', async () => {
    const definitive = setup({ port: scriptedPort([challenge]), api: { createApiToken: vi.fn(async () => { throw Object.assign(new Error('Admin privileges are required'), { status: 403 }) }) } })
    await definitive.start()
    expect(definitive.pairing.getState()).toMatchObject({ outcome: 'failed', code: 'mint-failed', error: 'Admin privileges are required' })

    const lost = setup({ port: scriptedPort([challenge]), api: { createApiToken: vi.fn(async () => { throw new TypeError('Failed to fetch') }) } })
    await lost.start()
    expect(lost.pairing.getState()).toMatchObject({ outcome: 'failed', code: 'mint-unknown' })
    expect(lost.onTokensChanged).toHaveBeenCalled()
  })

  it('allows one attempt at a time and needs a token decision before retrying', async () => {
    const port = scriptedPort([challenge, { disconnected: true }])
    const { api, bridge, pairing, start } = setup({ port })
    const first = start()
    await start()
    await first
    expect(bridge.detect).toHaveBeenCalledTimes(1)
    expect(pairing.getState().outcome).toBe('ambiguous')

    await start()
    expect(bridge.detect).toHaveBeenCalledTimes(1)

    await pairing.revokeUnconfirmedToken()
    expect(api.revokeApiToken).toHaveBeenCalledWith(7)
    expect(awaitsTokenDecision(pairing.getState())).toBe(false)
  })

  it('refuses to start while another tab holds the pairing lock', async () => {
    const locks = { request: vi.fn(async (_name, _options, callback) => callback(null)) }
    const { bridge, api } = setup()
    const pairing = createExtensionPairing({ bridge, api, locks, log: vi.fn() })
    await pairing.start({ tokenPayload: {} })
    expect(bridge.detect).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'unavailable', code: 'other-tab' })
  })

  it('logs only fixed outcome fields', async () => {
    const port = scriptedPort([challenge, { response: { ok: true, protocolVersion: 2, configured: true } }])
    const { start, log } = setup({ port })
    await start()
    expect(log).toHaveBeenCalledWith({ protocol: 2, outcome: 'connected', code: 'connected' })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/udt_|123e4567/)
  })
})

describe('legacy pairing', () => {
  const legacyDetect = { status: 'available', protocol: 1, target }

  it('authorizes before minting and keeps the token on success', async () => {
    const { api, bridge, pairing, start } = setup({ detect: legacyDetect })
    await start({ replaceExisting: true })
    expect(bridge.openPairingPort).not.toHaveBeenCalled()
    expect(bridge.legacyAuthorize.mock.invocationCallOrder[0]).toBeLessThan(api.createApiToken.mock.invocationCallOrder[0])
    expect(bridge.legacyConfigure).toHaveBeenCalledWith({ target, token: 'udt_new_secret', replaceExisting: true })
    expect(pairing.getState()).toMatchObject({ protocol: 1, outcome: 'connected' })
  })

  it('does not mint when authorization is denied', async () => {
    const { api, pairing, start } = setup({ detect: legacyDetect, legacy: { authorize: { status: 'legacy-access-required' } } })
    await start()
    expect(api.createApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', code: 'legacy-access-required' })
  })

  it('revokes after a definitive replacement rejection and asks for confirmation', async () => {
    const { api, pairing, start } = setup({
      detect: legacyDetect,
      legacy: { configure: { status: 'replacement-confirmation-required', definitive: true } },
    })
    await start()
    expect(api.revokeApiToken).toHaveBeenCalledWith(7)
    expect(pairing.getState()).toMatchObject({ replacementRequired: true, tokenRevoked: true })
  })

  it('keeps the token after a legacy timeout', async () => {
    const { api, pairing, start } = setup({ detect: legacyDetect, legacy: { configure: { status: 'timeout', definitive: false } } })
    await start()
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'ambiguous', code: 'timeout' })
  })
})

it('reports detection failures without creating tokens', async () => {
  const { api, pairing, start } = setup({ detect: { status: 'incompatible' } })
  await start()
  expect(api.createApiToken).not.toHaveBeenCalled()
  expect(pairing.getState()).toMatchObject({ outcome: 'unavailable', code: 'incompatible' })
})
