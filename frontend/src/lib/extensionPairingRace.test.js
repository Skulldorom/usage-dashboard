import { afterEach, describe, expect, it, vi } from 'vitest'
import { LEASE_MS, createExtensionPairing } from './extensionPairing.js'
import { createRecoveryStore } from './extensionPairingRecovery.js'

// Plain HTTP has no Web Locks, so tabs pairing at the same moment race. These
// tests model Chromium's localStorage: each tab reads its own cached copy and
// writes reach other tabs only after a delay, so no read-then-write is atomic.
// Both tabs get a challenge here. The real v2 extension usually answers a second
// page with pairing-busy, so in practice two tokens are minted mostly with v1;
// the dashboard must stay safe either way.

const CHALLENGE = '123e4567-e89b-42d3-a456-426614174000'
const target = { key: 'chrome', id: 'chrome-id', transport: 'chromium' }
const challenge = (delayMs = 10) => ({ response: { ok: true, protocolVersion: 2, challenge: CHALLENGE, expiresInMs: 120000 }, delayMs })
const committed = (delayMs) => ({ response: { ok: true, protocolVersion: 2, configured: true }, delayMs })
const cancelled = (delayMs) => ({ response: { ok: false, protocolVersion: 2, code: 'pairing-cancelled' }, delayMs })
const lost = (delayMs) => ({ disconnected: true, delayMs })

function browserStorage(delayMs = 5) {
  const views = []
  const master = new Map() // the browser process's copy; new tabs start from it
  function view() {
    const data = new Map(master)
    const self = {
      data,
      get length() { return data.size },
      key: (i) => [...data.keys()][i] ?? null,
      getItem: (k) => (data.has(k) ? data.get(k) : null),
      setItem: (k, v) => { data.set(k, String(v)); propagate((d) => d.set(k, String(v))) },
      removeItem: (k) => { data.delete(k); propagate((d) => d.delete(k)) },
    }
    function propagate(change) {
      change(master)
      for (const other of views) if (other !== self) setTimeout(() => change(other.data), delayMs)
    }
    views.push(self)
    return self
  }
  return { view }
}

function port(replies) {
  const queue = []
  let waiter = null
  return {
    disconnected: false,
    post() {
      const reply = replies.shift()
      if (!reply) return true
      setTimeout(() => {
        if (waiter) { const w = waiter; waiter = null; w(reply) } else queue.push(reply)
      }, reply.delayMs ?? 0)
      return true
    },
    next() { return new Promise((resolve) => { if (queue.length) resolve(queue.shift()); else waiter = resolve }) },
    close() {},
  }
}

function tokenServer({ slow = {}, failCreate = {}, failRevoke = false } = {}) {
  const tokens = []
  let nextId = 7
  return {
    tokens,
    createApiToken: vi.fn(async (payload) => {
      const tab = payload.name.at(-1)
      if (slow[tab]) await new Promise((resolve) => setTimeout(resolve, slow[tab]))
      const row = { id: nextId++, name: payload.name, last_used_at: null }
      tokens.push(row) // committed, even when the response is then lost
      if (failCreate[tab]) throw Object.assign(new Error('bad gateway'), { status: 502 })
      return { ...row, token: 'udt_secret' }
    }),
    revokeApiToken: vi.fn(async (id) => {
      if (failRevoke) throw Object.assign(new Error('unavailable'), { status: 503 })
      const index = tokens.findIndex((t) => t.id === id)
      if (index < 0) throw Object.assign(new Error('gone'), { status: 404 })
      tokens.splice(index, 1)
    }),
    apiTokens: vi.fn(async () => tokens.map((t) => ({ ...t }))),
  }
}

function race({ a, b, server = tokenServer(), storage = browserStorage() }) {
  let open
  const gate = new Promise((resolve) => { open = resolve })
  const tab = (label, replies) => createExtensionPairing({
    bridge: { detect: async () => { await gate; return { status: 'available', protocol: 2, target } }, openPairingPort: () => port(replies) },
    api: server, locks: null, log: () => {}, settleMs: 0,
    store: createRecoveryStore(storage.view()), tokenName: () => `Extension · pairing ${label}`,
  })
  const tabs = { a: tab('A', a), b: tab('B', b) }
  const runs = [tabs.a.start({ tokenPayload: { name: 'Extension' } }), tabs.b.start({ tokenPayload: { name: 'Extension' } })]
  open()
  return { tabs, server, storage, done: Promise.all(runs).then(() => new Promise((resolve) => setTimeout(resolve, 20))) }
}

/** Every token that exists and was not confirmed as connected must have a record (by ID, or by name before its ID is known). */
function untracked({ server, storage, tabs }) {
  const records = createRecoveryStore(storage.view()).list()
  const connected = Object.values(tabs).filter((t) => t.getState().outcome === 'connected').map((t) => t.getState().token?.id)
  return server.tokens
    .filter((t) => !connected.includes(t.id))
    .filter((t) => !records.some((r) => r.tokenId === t.id || (r.tokenId === null && r.tokenName === t.name)))
    .map((t) => t.id)
}

afterEach(() => {
  vi.useRealTimers()
})

describe('concurrent attempts without Web Locks', () => {
  // A finishes first; B's slower token request makes B write after A's last write.
  const outcomes = {
    connected: (d) => [challenge(), committed(d)],
    unconfirmed: (d) => [challenge(), lost(d)],
    rejected: (d) => [challenge(), cancelled(d)],
  }

  for (const [aName, aReplies] of Object.entries(outcomes)) {
    for (const [bName, bReplies] of Object.entries(outcomes)) {
      it(`keeps every possibly active token recoverable (A ${aName}, B ${bName})`, async () => {
        const run = race({ a: aReplies(0), b: bReplies(30), server: tokenServer({ slow: { B: 20 } }) })
        await run.done
        expect(run.server.createApiToken).toHaveBeenCalledTimes(2) // the race really happened
        expect(untracked(run)).toEqual([])
        // Reloaded tabs see every unresolved record, and new attempts stay blocked.
        const reloaded = createExtensionPairing({ bridge: {}, api: run.server, locks: null, store: createRecoveryStore(run.storage.view()) })
        const expected = [aName, bName].filter((name) => name === 'unconfirmed').length
        expect(createRecoveryStore(run.storage.view()).list()).toHaveLength(expected)
        expect(Boolean(reloaded.getState().recovery)).toBe(expected > 0)
      })
    }
  }

  it('tracks interrupted token creation in one tab while the other connects', async () => {
    const run = race({ a: [challenge()], b: [challenge(), committed(30)], server: tokenServer({ slow: { B: 20 }, failCreate: { A: true } }) })
    await run.done
    expect(run.tabs.a.getState().code).toBe('mint-unknown')
    expect(untracked(run)).toEqual([])
    expect(createRecoveryStore(run.storage.view()).list()).toMatchObject([{ kind: 'minting', tokenName: 'Extension · pairing A' }])
  })

  it('keeps both failed revocations, one after the other, and never touches the other attempt\'s token', async () => {
    const run = race({ a: [challenge(), cancelled(0)], b: [challenge(), cancelled(30)], server: tokenServer({ slow: { B: 20 }, failRevoke: true }) })
    await run.done
    expect(untracked(run)).toEqual([])
    const records = createRecoveryStore(run.storage.view()).list()
    // Both start in the same millisecond, so either may be shown first.
    expect(records.map((r) => [r.tokenName.at(-1), r.kind, r.revokeFailed]).sort()).toEqual([['A', 'unused', true], ['B', 'unused', true]])
    const reloaded = createExtensionPairing({ bridge: {}, api: run.server, locks: null, store: createRecoveryStore(run.storage.view()), now: () => Date.now() + LEASE_MS })
    expect(reloaded.getState()).toMatchObject({ recovery: { id: records[0].id, revokeFailed: true }, recoveryPending: 1 })
  })

  it('never lets another tab act on a live attempt\'s record, and allows it once the lease lapses', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const storage = browserStorage(1)
    const server = tokenServer()
    const owner = createExtensionPairing({
      bridge: { detect: async () => ({ status: 'available', protocol: 2, target }), openPairingPort: () => port([challenge(0), committed(10 * 60 * 1000)]) },
      api: server, locks: null, log: () => {}, settleMs: 0, store: createRecoveryStore(storage.view()), tokenName: () => 'Extension · pairing A',
    })
    const running = owner.start({ tokenPayload: { name: 'Extension' } })
    await vi.advanceTimersByTimeAsync(100)
    expect(owner.getState().phase).toBe('confirming')
    const other = createExtensionPairing({ bridge: {}, api: server, locks: null, log: () => {}, store: createRecoveryStore(storage.view()) })
    expect(other.getState().recovery).toMatchObject({ kind: 'sent' })
    // Waiting for approval for longer than the lease: the heartbeat keeps the record live.
    await vi.advanceTimersByTimeAsync(LEASE_MS * 2)
    await other.revokeRecoveredToken()
    await other.acknowledgeRecovery()
    expect(server.revokeApiToken).not.toHaveBeenCalled()
    expect(other.getState()).toMatchObject({ recovery: { kind: 'sent' }, recoveryElsewhere: 'possible' })
    // The owning tab dies: no more heartbeats, so the lease lapses.
    const store = createRecoveryStore(storage.view())
    const stale = store.read()
    store.write({ ...stale, updatedAt: new Date(Date.now() - LEASE_MS - 1).toISOString() })
    await vi.advanceTimersByTimeAsync(10)
    const later = createExtensionPairing({ bridge: {}, api: server, locks: null, log: () => {}, store: createRecoveryStore(storage.view()) })
    await later.checkRecovery()
    expect(later.getState()).toMatchObject({ recoveryElsewhere: false, recoveryView: 'baseline-recorded' })
    void running
  })
})

describe('recovery racing a resumed attempt', () => {
  it('does not revive or act on a record its owner rewrote or cleared during the check', async () => {
    const storage = browserStorage(0)
    const server = tokenServer()
    server.tokens.push({ id: 3, name: 'Extension · pairing A', last_used_at: null })
    const ownerStore = createRecoveryStore(storage.view())
    const stale = { version: 1, id: 'a', kind: 'minting', tokenName: 'Extension · pairing A', tokenId: null, protocol: 2, startedAt: '2026-12-22T10:00:00Z', active: true, updatedAt: '2026-12-22T10:00:00Z' }
    ownerStore.write(stale) // the owner's tab was frozen, so its lease looks expired
    const other = createExtensionPairing({ bridge: {}, api: server, locks: null, log: () => {}, store: createRecoveryStore(storage.view()) })
    const list = server.apiTokens
    // While the other tab looks the token up, the owner resumes, connects and clears its record.
    server.apiTokens = vi.fn(async () => { ownerStore.clear('a'); await new Promise((r) => setTimeout(r, 5)); return list() })
    await other.checkRecovery()
    expect(createRecoveryStore(storage.view()).list()).toEqual([])
    // The same for revocation: the owner rewrote its record (now sent) during the lookup.
    ownerStore.write(stale)
    server.apiTokens = vi.fn(async () => { ownerStore.write({ ...stale, kind: 'sent', tokenId: 3, updatedAt: new Date().toISOString() }); await new Promise((r) => setTimeout(r, 5)); return list() })
    const again = createExtensionPairing({ bridge: {}, api: server, locks: null, log: () => {}, store: createRecoveryStore(storage.view()) })
    await again.revokeRecoveredToken()
    expect(server.revokeApiToken).not.toHaveBeenCalled()
    expect(again.getState().recoveryView).toBe('changed')
  })

  it('does not attach a note about one record to another record shown afterwards', async () => {
    const storage = browserStorage(0)
    const server = tokenServer()
    server.tokens.push({ id: 3, name: 'Extension · pairing A', last_used_at: null })
    const ownerStore = createRecoveryStore(storage.view())
    const recordA = { version: 1, id: 'a', kind: 'minting', tokenName: 'Extension · pairing A', tokenId: null, protocol: 2, startedAt: '2026-12-22T10:00:00Z' }
    ownerStore.write(recordA)
    ownerStore.write({ ...recordA, id: 'b', tokenName: 'Extension · pairing B', startedAt: '2026-12-22T10:00:01Z' })
    const other = createExtensionPairing({ bridge: {}, api: server, locks: null, log: () => {}, store: createRecoveryStore(storage.view()) })
    expect(other.getState().recovery.id).toBe('a')
    const list = server.apiTokens
    server.apiTokens = vi.fn(async () => { ownerStore.clear('a'); await new Promise((r) => setTimeout(r, 5)); return list() })
    await other.checkRecovery()
    expect(other.getState()).toMatchObject({ recovery: { id: 'b' }, recoveryView: null })
  })
})
