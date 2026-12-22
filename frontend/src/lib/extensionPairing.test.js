import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CONFIRM_GRACE_MS, createExtensionPairing, hasUnresolvedToken } from './extensionPairing.js'
import { RECOVERY_KEY, createRecoveryStore, recoveryKey } from './extensionPairingRecovery.js'

const CHALLENGE = '123e4567-e89b-42d3-a456-426614174000'
const NAME = 'Chrome / Brave extension · pairing ABC123'
const target = { key: 'chrome', id: 'chrome-id', transport: 'chromium' }

/** A scripted pairing port: `replies` answer posts in order. */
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
      queueMicrotask(() => port.push(reply))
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

function memoryStorage() {
  const data = new Map()
  return {
    data,
    get length() { return data.size },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    /** All recovery records, concatenated (undefined when there are none). */
    raw: () => {
      const values = [...data].filter(([key]) => key.startsWith(RECOVERY_KEY)).map(([, value]) => value)
      return values.length ? values.join('\n') : undefined
    },
  }
}

/** Web Locks semantics for `ifAvailable`, shared between "tabs". */
function lockManager() {
  const held = new Set()
  const waiting = []
  return {
    async request(name, options, callback) {
      if (options?.mode === 'shared') {
        // Only used to wait for release; granted once no tab holds the lock.
        while (held.has(name)) await new Promise((resolve) => waiting.push(resolve))
        return callback({ name, mode: 'shared' })
      }
      if (held.has(name)) return callback(null)
      held.add(name)
      try {
        return await callback({ name })
      } finally {
        held.delete(name)
        waiting.splice(0).forEach((resolve) => resolve())
      }
    },
    async query() {
      return { held: [...held].map((name) => ({ name, mode: 'exclusive' })) }
    },
  }
}

/** A fake token API backed by a list, like the real one (revocation deletes). */
function fakeApi(overrides = {}) {
  const tokens = []
  let nextId = 7
  const api = {
    tokens,
    createApiToken: vi.fn(async (payload) => {
      const row = { id: nextId++, name: payload.name, scopes: payload.scopes, last_used_at: null }
      tokens.push(row)
      return { ...row, token: 'udt_new_secret', token_prefix: 'udt_new' }
    }),
    revokeApiToken: vi.fn(async (id) => {
      const index = tokens.findIndex((row) => row.id === id)
      if (index < 0) throw Object.assign(new Error('API token not found'), { status: 404 })
      tokens.splice(index, 1)
    }),
    apiTokens: vi.fn(async () => tokens.map((row) => ({ ...row }))),
    ...overrides,
  }
  return api
}

const challenge = { response: { ok: true, protocolVersion: 2, challenge: CHALLENGE, expiresInMs: 120000 } }
const rejection = (code) => ({ response: { ok: false, protocolVersion: 2, code } })
const committed = { response: { ok: true, protocolVersion: 2, configured: true } }

function setup({ detect = { status: 'available', protocol: 2, target }, port, legacy = {}, api = fakeApi(), storage = memoryStorage(), locks = lockManager(), settleMs = 0 } = {}) {
  const bridge = {
    detect: vi.fn(async () => detect),
    openPairingPort: vi.fn(() => port),
    legacyAuthorize: vi.fn(async () => legacy.authorize ?? { status: 'authorized' }),
    legacyConfigure: vi.fn(async () => legacy.configure ?? { status: 'connected' }),
  }
  const log = vi.fn()
  const make = () => createExtensionPairing({
    bridge, api, locks, log, settleMs, store: createRecoveryStore(storage), tokenName: () => NAME,
  })
  const pairing = make()
  const onTokensChanged = vi.fn()
  const start = (options = {}) => pairing.start({ tokenPayload: { name: 'Chrome / Brave extension', scopes: ['usage:read', 'poll:write'] }, onTokensChanged, ...options })
  return { api, bridge, pairing, start, log, onTokensChanged, storage, locks, make }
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
  it('mints a uniquely named token after the challenge, sends once and clears recovery on commit', async () => {
    const port = scriptedPort([challenge, committed])
    const { api, pairing, start, storage } = setup({ port })
    await start()
    expect(port.sent).toEqual([
      { type: 'usage-dashboard:authorize-origin', protocolVersion: 2 },
      { type: 'usage-dashboard:configure', protocolVersion: 2, challenge: CHALLENGE, token: 'udt_new_secret' },
    ])
    expect(api.createApiToken).toHaveBeenCalledWith({ name: NAME, scopes: ['usage:read', 'poll:write'] })
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ phase: 'done', protocol: 2, outcome: 'connected', recovery: null })
    expect(storage.raw()).toBeUndefined()
  })

  it('records recovery before minting and before sending, without secrets', async () => {
    const snapshots = []
    const storage = memoryStorage()
    const setItem = storage.setItem
    storage.setItem = (key, value) => {
      snapshots.push(JSON.parse(value).kind)
      setItem(key, value)
    }
    const port = scriptedPort([challenge, { disconnected: true }])
    const { start } = setup({ port, storage })
    await start()
    expect(snapshots.slice(0, 3)).toEqual(['minting', 'unused', 'sent'])
    expect(storage.raw()).not.toMatch(/udt_|123e4567|token_prefix/)
  })

  it.each(['pairing-not-enabled', 'pairing-busy', 'invalid-sender'])('stops before minting on %s', async (code) => {
    const port = scriptedPort([rejection(code)])
    const { api, pairing, start } = setup({ port })
    await start()
    expect(api.createApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', code, recovery: null })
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
    const api = fakeApi()
    api.tokens.push({ id: 1, name: 'Previous extension token', last_used_at: null })
    const port = scriptedPort([challenge, rejection(code)])
    const { pairing, start } = setup({ port, api })
    await start()
    expect(api.revokeApiToken.mock.calls).toEqual([[7]])
    expect(api.tokens.map((row) => row.id)).toEqual([1])
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', code, tokenRevoked: true, recovery: null })
  })

  it.each([
    ['a disconnect after sending (lost acknowledgement)', { disconnected: true }, 'disconnected'],
    ['an unexpected reply', { response: { ok: true, protocolVersion: 2 } }, 'unexpected-response'],
    ['an unknown rejection code', rejection('something-new'), 'unexpected-response'],
  ])('keeps the token after %s and blocks new attempts', async (_name, reply, code) => {
    const port = scriptedPort([challenge, reply])
    const { api, bridge, pairing, start } = setup({ port })
    await start()
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'ambiguous', code, recovery: { kind: 'sent', tokenId: 7, baselineKnown: true } })
    expect(hasUnresolvedToken(pairing.getState())).toBe(true)
    await start()
    expect(bridge.detect).toHaveBeenCalledTimes(1)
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
    const api = fakeApi()
    const create = api.createApiToken
    api.createApiToken = vi.fn(async (payload) => {
      clock += 1500
      return create(payload)
    })
    const storage = memoryStorage()
    const pairing = createExtensionPairing({
      bridge: { detect: async () => ({ status: 'available', protocol: 2, target }), openPairingPort: () => port },
      api, locks: null, now: () => clock, log: vi.fn(), store: createRecoveryStore(storage), tokenName: () => NAME,
    })
    await pairing.start({ tokenPayload: {} })
    expect(port.sent).toHaveLength(1)
    expect(api.revokeApiToken).toHaveBeenCalledWith(7)
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', code: 'expired', tokenRevoked: true, recovery: null })
  })

  it('does not send and revokes when the user cancels while minting', async () => {
    const port = scriptedPort([challenge])
    const api = fakeApi()
    const create = api.createApiToken
    let pairingRef
    api.createApiToken = vi.fn(async (payload) => {
      pairingRef.cancel()
      return create(payload)
    })
    const { pairing, start } = setup({ port, api })
    pairingRef = pairing
    await start()
    expect(port.sent).toHaveLength(1)
    expect(api.revokeApiToken).toHaveBeenCalledWith(7)
    expect(pairing.getState()).toMatchObject({ outcome: 'cancelled', recovery: null })
  })

  it('logs only fixed outcome fields', async () => {
    const port = scriptedPort([challenge, committed])
    const { start, log } = setup({ port })
    await start()
    expect(log).toHaveBeenCalledWith({ protocol: 2, outcome: 'connected', code: 'connected' })
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/udt_|123e4567|pairing ABC/)
  })
})

describe('token creation outcomes', () => {
  it.each([
    [401, 'mint-unauthorized'],
    [403, 'mint-forbidden'],
    [422, 'mint-rejected'],
  ])('treats HTTP %i as definitive and clears recovery', async (status, code) => {
    const api = fakeApi({ createApiToken: vi.fn(async () => { throw Object.assign(new Error('server detail <b>x</b>'), { status }) }) })
    const { pairing, start } = setup({ port: scriptedPort([challenge]), api })
    await start()
    expect(pairing.getState()).toMatchObject({ outcome: 'failed', code, recovery: null })
    expect(JSON.stringify(pairing.getState())).not.toContain('server detail')
  })

  it.each([
    ['HTTP 500 after the commit', 500],
    ['a gateway timeout', 504],
    ['HTTP 408', 408],
    ['a lost response', undefined],
  ])('keeps a find-by-name recovery after %s', async (_name, status) => {
    const api = fakeApi()
    const create = api.createApiToken
    api.createApiToken = vi.fn(async (payload) => {
      await create(payload) // the server committed the token
      throw status ? Object.assign(new Error('Bad gateway'), { status }) : new TypeError('Failed to fetch')
    })
    const port = scriptedPort([challenge])
    const { pairing, start } = setup({ port, api })
    await start()
    expect(port.sent).toHaveLength(1)
    expect(pairing.getState()).toMatchObject({ outcome: 'failed', code: 'mint-unknown', recovery: { kind: 'minting', tokenId: null, tokenName: NAME } })

    await pairing.checkRecovery()
    expect(pairing.getState().recovery).toMatchObject({ kind: 'unused', tokenId: 7 })
    await pairing.revokeRecoveredToken()
    expect(api.tokens).toEqual([])
    expect(pairing.getState()).toMatchObject({ recovery: null, recoveryResult: 'revoked', recoveryResultName: NAME })
  })

  it('reports when an interrupted creation left no token, without guessing', async () => {
    const api = fakeApi({ createApiToken: vi.fn(async () => { throw Object.assign(new Error('x'), { status: 502 }) }) })
    const { pairing, start } = setup({ port: scriptedPort([challenge]), api })
    await start()
    await pairing.revokeRecoveredToken()
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ recovery: { kind: 'minting' }, recoveryView: 'not-found' })
    await pairing.acknowledgeRecovery()
    expect(pairing.getState().recovery).toBeNull()
  })

  it('revokes a token from a malformed success response without sending it', async () => {
    const api = fakeApi()
    const create = api.createApiToken
    api.createApiToken = vi.fn(async (payload) => ({ id: (await create(payload)).id }))
    const port = scriptedPort([challenge])
    const { pairing, start } = setup({ port, api })
    await start()
    expect(port.sent).toHaveLength(1)
    expect(api.tokens).toEqual([])
    expect(pairing.getState()).toMatchObject({ code: 'error', tokenRevoked: true, recovery: null })
  })
})

describe('recovery', () => {
  async function ambiguousAttempt(options = {}) {
    const ctx = setup({ port: scriptedPort([challenge, { disconnected: true }]), ...options })
    await ctx.start()
    return ctx
  }

  it('takes the baseline after in-flight extension requests settle, so they are not evidence', async () => {
    const api = fakeApi()
    const ctx = setup({ port: scriptedPort([challenge, { disconnected: true }]), api, settleMs: 200 })
    const running = ctx.start()
    await vi.waitFor(() => expect(ctx.storage.raw()).toContain('"code":"disconnected"'), { interval: 1 })
    // An aborted verification request reaches the server just after the disconnect.
    api.tokens[0].last_used_at = '2026-01-01T00:00:05Z'
    await running
    await ctx.pairing.checkRecovery()
    expect(ctx.pairing.getState()).toMatchObject({ recovery: { kind: 'sent' }, recoveryView: 'not-used-since' })
  })

  it('without Web Locks, holds back a running attempt\'s record in other tabs but not a finished one', async () => {
    let clock = Date.parse('2026-12-22T10:00:00Z')
    const storage = memoryStorage()
    const api = fakeApi()
    const port = scriptedPort([challenge, 'silent'])
    const tabA = createExtensionPairing({
      bridge: { detect: vi.fn(async () => ({ status: 'available', protocol: 2, target })), openPairingPort: () => port },
      api, locks: null, log: vi.fn(), settleMs: 0, now: () => clock,
      store: createRecoveryStore(storage), tokenName: () => NAME,
    })
    const running = tabA.start({ tokenPayload: { name: 'x', scopes: [] } })
    await vi.waitFor(() => expect(tabA.getState().phase).toBe('confirming'))
    const tabB = createExtensionPairing({ bridge: {}, api, locks: null, log: vi.fn(), now: () => clock, store: createRecoveryStore(storage) })
    await tabB.revokeRecoveredToken()
    expect(tabB.getState()).toMatchObject({ recovery: { kind: 'sent', active: true }, recoveryElsewhere: 'possible' })
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    tabA.cancel() // ends unconfirmed: the record stays, no longer active
    await running
    expect(tabA.getState()).toMatchObject({ recovery: { kind: 'sent', active: false }, recoveryElsewhere: false })
    await tabB.checkRecovery()
    expect(tabB.getState()).toMatchObject({ recoveryElsewhere: false, recoveryView: 'not-used-since' })
  })

  it('without Web Locks, stops before minting when another tab recorded an attempt meanwhile', async () => {
    const storage = memoryStorage()
    const ctx = setup({ port: scriptedPort([challenge]), storage, locks: null })
    ctx.bridge.detect.mockImplementation(async () => {
      createRecoveryStore(storage).write({ version: 1, id: 'other', kind: 'minting', tokenName: NAME, tokenId: null, protocol: 2 })
      return { status: 'available', protocol: 2, target }
    })
    await ctx.start()
    expect(ctx.api.createApiToken).not.toHaveBeenCalled()
    expect(ctx.pairing.getState()).toMatchObject({ code: 'recovery-required', recovery: { id: 'other' } })
  })

  it('with Web Locks, recovers right away after a reload mid-attempt (record still marked active)', async () => {
    const storage = memoryStorage()
    const api = fakeApi()
    api.tokens.push({ id: 7, name: NAME, last_used_at: null })
    // The page died while sending: its record still says active, with a fresh lease.
    createRecoveryStore(storage).write({ version: 1, id: 'r', kind: 'sent', tokenName: NAME, tokenId: 7, protocol: 2, startedAt: new Date().toISOString(), active: true, updatedAt: new Date().toISOString() })
    const { make } = setup({ storage, api })
    const reloaded = make()
    await reloaded.checkRecovery()
    expect(reloaded.getState()).toMatchObject({ recoveryElsewhere: false, recoveryView: 'baseline-recorded' })
    await reloaded.revokeRecoveredToken()
    expect(reloaded.getState()).toMatchObject({ recovery: null, recoveryResult: 'revoked' })
  })

  it('survives a page reload and blocks a new attempt until resolved', async () => {
    const { make, api, bridge } = await ambiguousAttempt()
    const reloaded = make()
    expect(reloaded.getState().recovery).toMatchObject({ kind: 'sent', tokenId: 7, tokenName: NAME })
    await reloaded.start({ tokenPayload: {} })
    expect(bridge.detect).toHaveBeenCalledTimes(1)
    await reloaded.acknowledgeRecovery()
    expect(reloaded.getState()).toMatchObject({ recovery: null, recoveryResult: 'kept' })
    expect(api.tokens.map((row) => row.id)).toEqual([7])
  })

  it('resolves in another tab under the shared lock', async () => {
    const { make, api, storage } = await ambiguousAttempt()
    const otherTab = make()
    await otherTab.revokeRecoveredToken()
    expect(api.tokens).toEqual([])
    expect(storage.raw()).toBeUndefined()
  })

  it('reports later use as likely in use, keeping the record and the token until the user decides', async () => {
    const { make, api } = await ambiguousAttempt()
    api.tokens[0].last_used_at = '2099-01-01T00:00:00'
    const tab = make()
    await tab.checkRecovery()
    expect(tab.getState()).toMatchObject({ recovery: { kind: 'sent' }, recoveryView: 'likely-in-use' })
    await tab.acknowledgeRecovery()
    expect(tab.getState()).toMatchObject({ recovery: null, recoveryResult: 'kept' })
    expect(api.revokeApiToken).not.toHaveBeenCalled()
  })

  it('does not claim "unused since pairing ended" from a baseline taken later', async () => {
    const api = fakeApi()
    const list = api.apiTokens
    api.apiTokens = vi.fn(async () => { throw new Error('offline') })
    const { pairing } = await ambiguousAttempt({ api })
    expect(pairing.getState().recovery.baselineKnown).toBe(false)
    api.apiTokens = list
    api.tokens[0].last_used_at = '2026-12-22T10:05:00'
    await pairing.checkRecovery()
    expect(pairing.getState()).toMatchObject({ recovery: { kind: 'sent', baselineKnown: true, baselineLate: true }, recoveryView: 'baseline-recorded' })
    await pairing.checkRecovery()
    expect(pairing.getState()).toMatchObject({ recovery: { baselineLate: true }, recoveryView: 'not-used-since' })
    api.tokens[0].last_used_at = '2026-12-22T10:06:00'
    await pairing.checkRecovery()
    expect(pairing.getState().recoveryView).toBe('likely-in-use')
  })

  it('stops before creating a token when another attempt\'s record appears, without touching it', async () => {
    const storage = memoryStorage()
    const setItem = storage.setItem
    const other = { version: 1, id: 'other', kind: 'minting', tokenName: 'Other · pairing ZZZZZZ', tokenId: null, protocol: 2, startedAt: '2026-12-22T09:59:59Z', active: true, updatedAt: new Date().toISOString() }
    // Another tab writes its record at the same moment this one writes its own.
    storage.setItem = (key, value) => {
      setItem(key, value)
      setItem(recoveryKey('other'), JSON.stringify(other))
    }
    const { api, pairing, start } = setup({ port: scriptedPort([challenge]), storage, locks: null })
    await start()
    expect(api.createApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ code: 'other-tab', recovery: { id: 'other' }, recoveryElsewhere: 'possible' })
    expect(createRecoveryStore(storage).list().map((r) => r.id)).toEqual(['other'])
  })

  it('creates no token when the recovery record cannot be stored', async () => {
    const storage = memoryStorage()
    storage.setItem = () => { throw new Error('blocked') }
    const port = scriptedPort([challenge])
    const { api, pairing, start } = setup({ port, storage })
    await start()
    expect(api.createApiToken).not.toHaveBeenCalled()
    expect(port.sent).toHaveLength(1)
    expect(pairing.getState()).toMatchObject({ code: 'recovery-unavailable', recovery: null })
  })

  it('never sends a token whose sent record is not durable, and revokes it', async () => {
    const storage = memoryStorage()
    const setItem = storage.setItem
    storage.setItem = (key, value) => {
      if (JSON.parse(value).kind === 'sent') throw new Error('quota')
      setItem(key, value)
    }
    const port = scriptedPort([challenge])
    const { api, pairing, start } = setup({ port, storage })
    await start()
    expect(port.sent.map((message) => message.type)).not.toContain('usage-dashboard:configure')
    expect(api.tokens).toEqual([])
    expect(pairing.getState()).toMatchObject({ code: 'recovery-unavailable', tokenRevoked: true, recovery: null })
  })

  it('keeps the most cautious stored state and warns when a later write fails', async () => {
    const storage = memoryStorage()
    const setItem = storage.setItem
    const api = fakeApi({ revokeApiToken: vi.fn(async () => { throw Object.assign(new Error('down'), { status: 503 }) }) })
    // The record says "sent"; after a definitive rejection the "unused" update cannot be stored.
    storage.setItem = (key, value) => {
      if (JSON.parse(value).kind === 'unused' && storage.raw()?.includes('"sent"')) throw new Error('quota')
      setItem(key, value)
    }
    const { pairing, start, make } = setup({ port: scriptedPort([challenge, rejection('pairing-cancelled')]), api, storage })
    await start()
    expect(pairing.getState()).toMatchObject({ recovery: { kind: 'unused', revokeFailed: true }, recoveryDurable: false })
    // A reload or another tab still sees the token, in its more cautious "sent" state.
    expect(make().getState().recovery).toMatchObject({ kind: 'sent', tokenId: 7 })
  })

  it('pairs on plain HTTP, where randomUUID is unavailable', async () => {
    const real = globalThis.crypto
    vi.stubGlobal('crypto', { getRandomValues: (bytes) => real.getRandomValues(bytes) })
    try {
      const { pairing, start, storage } = setup({ port: scriptedPort([challenge, committed]) })
      const writes = []
      const setItem = storage.setItem
      storage.setItem = (key, value) => { writes.push(JSON.parse(value).id); setItem(key, value) }
      await start()
      expect(pairing.getState()).toMatchObject({ outcome: 'connected', recovery: null })
      expect(writes[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('handles same-origin replacement with a lost acknowledgement: verification use is not evidence', async () => {
    // The extension verified the candidate (using it) before the acknowledgement was lost.
    const api = fakeApi()
    const create = api.createApiToken
    api.createApiToken = vi.fn(async (payload) => {
      const created = await create(payload)
      api.tokens.at(-1).last_used_at = '2026-12-22T10:00:01'
      return created
    })
    api.tokens.push({ id: 1, name: 'Previous extension token', last_used_at: '2026-12-22T09:59:00' })
    const { pairing } = await ambiguousAttempt({ api })
    expect(pairing.getState().recovery).toMatchObject({ baselineKnown: true, baselineUsedAt: '2026-12-22T10:00:01' })
    await pairing.checkRecovery()
    expect(pairing.getState()).toMatchObject({ recovery: { kind: 'sent' }, recoveryView: 'not-used-since' })
    expect(api.revokeApiToken).not.toHaveBeenCalled()
  })

  it('keeps a failed revocation recoverable and retries it', async () => {
    const api = fakeApi()
    const revoke = api.revokeApiToken
    api.revokeApiToken = vi.fn(async () => { throw Object.assign(new Error('offline'), { status: 503 }) })
    const { pairing, start, bridge } = setup({ port: scriptedPort([challenge, rejection('pairing-cancelled')]), api })
    await start()
    expect(pairing.getState()).toMatchObject({ outcome: 'rejected', tokenRevoked: false, recovery: { kind: 'unused', tokenId: 7, revokeFailed: true } })
    await start()
    expect(bridge.detect).toHaveBeenCalledTimes(1)

    await pairing.revokeRecoveredToken()
    expect(pairing.getState()).toMatchObject({ recovery: { revokeFailed: true }, recoveryView: 'revoke-failed' })
    api.revokeApiToken = revoke
    await pairing.revokeRecoveredToken()
    expect(pairing.getState()).toMatchObject({ recovery: null, recoveryResult: 'revoked' })
    expect(api.tokens).toEqual([])
  })

  it('never revokes a recorded ID that now names a different token', async () => {
    const { make, api } = await ambiguousAttempt()
    api.tokens[0].name = 'Somebody else'
    const tab = make()
    await tab.revokeRecoveredToken()
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(tab.getState()).toMatchObject({ recoveryView: 'name-mismatch', recovery: { kind: 'sent' } })
  })

  it('refuses recovery actions while another tab is pairing, and pairing while recovering', async () => {
    const storage = memoryStorage()
    const locks = lockManager()
    const tabA = setup({ port: scriptedPort([challenge, 'silent']), storage, locks })
    const running = tabA.start()
    await vi.waitFor(() => expect(tabA.pairing.getState().phase).toBe('confirming'))
    const tabB = tabA.make()
    expect(tabB.getState().recovery).toMatchObject({ kind: 'sent' })
    await tabB.revokeRecoveredToken()
    expect(tabA.api.revokeApiToken).not.toHaveBeenCalled()
    expect(tabB.getState().recoveryView).toBe('other-tab')
    // Tab B recognizes the live attempt and hides recovery actions until tab A
    // releases the lock.
    await vi.waitFor(() => expect(tabB.getState().recoveryElsewhere).toBe(true))
    tabA.pairing.cancel()
    await running
    await vi.waitFor(() => expect(tabB.getState().recoveryElsewhere).toBe(false))
    expect(tabB.getState()).toMatchObject({ recovery: { kind: 'sent' }, recoveryView: null })
    await tabB.revokeRecoveredToken()
    expect(tabB.getState()).toMatchObject({ recovery: null, recoveryResult: 'revoked' })

    // A new unresolved record (from some other attempt) is being recovered in tab B.
    createRecoveryStore(storage).write({ version: 1, id: 'r2', kind: 'minting', tokenName: NAME, tokenId: null, protocol: 2 })
    let release
    const held = new Promise((resolve) => { release = resolve })
    const api = tabA.api
    api.apiTokens = vi.fn(async () => { await held; return api.tokens.map((row) => ({ ...row })) })
    const recovering = tabB.checkRecovery()
    await tabA.pairing.start({ tokenPayload: {} })
    expect(tabA.bridge.detect).toHaveBeenCalledTimes(1)
    release()
    await recovering
  })

  it('clears a record whose token was already revoked elsewhere', async () => {
    const { pairing, api } = await ambiguousAttempt()
    api.tokens.length = 0
    await pairing.checkRecovery()
    expect(pairing.getState()).toMatchObject({ recovery: null, recoveryResult: 'already-gone' })
  })
})

describe('legacy pairing', () => {
  const legacyDetect = { status: 'available', protocol: 1, target }

  it('authorizes before minting and clears recovery on success', async () => {
    const { api, bridge, pairing, start } = setup({ detect: legacyDetect })
    await start({ replaceExisting: true })
    expect(bridge.openPairingPort).not.toHaveBeenCalled()
    expect(bridge.legacyAuthorize.mock.invocationCallOrder[0]).toBeLessThan(api.createApiToken.mock.invocationCallOrder[0])
    expect(bridge.legacyConfigure).toHaveBeenCalledWith({ target, token: 'udt_new_secret', replaceExisting: true })
    expect(pairing.getState()).toMatchObject({ protocol: 1, outcome: 'connected', recovery: null })
  })

  it('does not mint without access', async () => {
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
    expect(pairing.getState()).toMatchObject({ replacementRequired: true, tokenRevoked: true, recovery: null })
  })

  it('keeps the token after a legacy timeout', async () => {
    const { api, pairing, start } = setup({ detect: legacyDetect, legacy: { configure: { status: 'timeout', definitive: false } } })
    await start()
    expect(api.revokeApiToken).not.toHaveBeenCalled()
    expect(pairing.getState()).toMatchObject({ outcome: 'ambiguous', code: 'timeout', recovery: { kind: 'sent', protocol: 1 } })
  })
})

it('refuses to start while another tab holds the pairing lock', async () => {
  const locks = { request: vi.fn(async (_name, _options, callback) => callback(null)) }
  const { bridge, api } = setup()
  const pairing = createExtensionPairing({ bridge, api, locks, log: vi.fn(), store: createRecoveryStore(memoryStorage()) })
  await pairing.start({ tokenPayload: {} })
  expect(bridge.detect).not.toHaveBeenCalled()
  expect(pairing.getState()).toMatchObject({ outcome: 'unavailable', code: 'other-tab' })
})

it('reports detection failures without creating tokens', async () => {
  const { api, pairing, start } = setup({ detect: { status: 'incompatible' } })
  await start()
  expect(api.createApiToken).not.toHaveBeenCalled()
  expect(pairing.getState()).toMatchObject({ outcome: 'unavailable', code: 'incompatible' })
})
