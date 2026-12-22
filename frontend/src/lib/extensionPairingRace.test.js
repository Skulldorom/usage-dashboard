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

describe('stale recovery actions and resumed attempts', () => {
  const recordFor = (id, tokenId, extra = {}) => ({ version: 1, id, kind: 'unused', tokenName: `Extension · pairing ${id}`, tokenId, protocol: 2, startedAt: `2026-12-22T10:00:0${id === 'A' ? 0 : 1}Z`, ...extra })

  // HTTPS: Web Locks, always available here.
  const webLocks = { request: async (name, options, work) => work({ name }), query: async () => ({ held: [] }) }

  function twoRecords({ locks = null } = {}) {
    const storage = browserStorage(0)
    const server = tokenServer()
    server.tokens.push({ id: 3, name: 'Extension · pairing A', last_used_at: null }, { id: 4, name: 'Extension · pairing B', last_used_at: null })
    const seed = createRecoveryStore(storage.view())
    seed.write(recordFor('A', 3))
    seed.write(recordFor('B', 4))
    const tab = () => createExtensionPairing({ bridge: {}, api: server, locks, log: () => {}, store: createRecoveryStore(storage.view()) })
    return { storage, server, tab }
  }

  for (const [action, locks] of ['revokeRecoveredToken', 'acknowledgeRecovery', 'checkRecovery'].flatMap((name) => [[name, null], [name, webLocks]])) {
    it(`${action} for the displayed token A never affects token B after another tab resolved A (${locks ? 'HTTPS' : 'plain HTTP'})`, async () => {
      const { storage, server, tab } = twoRecords({ locks })
      const x = tab()
      const displayed = x.getState().recovery
      expect(displayed.id).toBe('A')
      await tab().revokeRecoveredToken({ record: displayed }) // another tab resolves A first
      expect(server.revokeApiToken).toHaveBeenCalledTimes(1)
      // The deletion has reached tab X's storage, but X still shows A (not yet
      // re-rendered) when the user clicks.
      await new Promise((resolve) => setTimeout(resolve, 10))
      await x[action]({ record: displayed })
      expect(server.revokeApiToken).toHaveBeenCalledTimes(1)
      expect(server.tokens.map((t) => t.id)).toEqual([4])
      expect(createRecoveryStore(storage.view()).list()).toMatchObject([{ id: 'B', kind: 'unused', revokeFailed: false }])
      expect(x.getState()).toMatchObject({ recovery: { id: 'B' }, recoveryView: 'superseded' })
    })
  }

  it('refuses an action when the displayed record itself changed in another tab', async () => {
    const { storage, server, tab } = twoRecords()
    const x = tab()
    const displayed = x.getState().recovery
    const store = createRecoveryStore(storage.view())
    store.write({ ...store.get('A'), revokeFailed: true }) // another tab's failed revocation
    await new Promise((resolve) => setTimeout(resolve, 10))
    await x.acknowledgeRecovery({ record: displayed })
    expect(server.tokens.map((t) => t.id)).toEqual([3, 4])
    expect(createRecoveryStore(storage.view()).list().map((r) => r.id)).toEqual(['A', 'B'])
    expect(x.getState()).toMatchObject({ recovery: { id: 'A', revokeFailed: true }, recoveryView: 'changed', recoveryResult: null })
  })

  it('offers a third tab no actions while another tab\'s revocation is in flight', async () => {
    const { storage, server, tab } = twoRecords()
    let releaseRevoke
    const revoke = server.revokeApiToken
    server.revokeApiToken = vi.fn(async (id) => { await new Promise((resolve) => { releaseRevoke = resolve }); return revoke(id) })
    const x = tab()
    const revoking = x.revokeRecoveredToken({ record: x.getState().recovery })
    await vi.waitFor(() => expect(server.revokeApiToken).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 10))
    const third = tab()
    const shownA = createRecoveryStore(storage.view()).get('A')
    await third.acknowledgeRecovery({ record: shownA }) // "Keep token" on the claimed record
    expect(createRecoveryStore(storage.view()).get('A')).toMatchObject({ revoking: true })
    expect(third.getState().recoveryResult).toBeNull()
    releaseRevoke()
    await revoking
    expect(server.tokens.map((t) => t.id)).toEqual([4])
    expect(createRecoveryStore(storage.view()).list().map((r) => r.id)).toEqual(['B'])
  })

  it('does not claim a connection when another tab updated the sent record meanwhile', async () => {
    const storage = browserStorage(0)
    const server = tokenServer()
    const ownerPort = port([challenge(0), committed(400)])
    const owner = createExtensionPairing({
      bridge: { detect: async () => ({ status: 'available', protocol: 2, target }), openPairingPort: () => ownerPort },
      api: server, locks: null, log: () => {}, settleMs: 0, store: createRecoveryStore(storage.view()), tokenName: () => 'Extension · pairing A',
    })
    const running = owner.start({ tokenPayload: { name: 'Extension' } })
    const other = createRecoveryStore(storage.view())
    await vi.waitFor(() => expect(other.read()).toMatchObject({ kind: 'sent' }), { interval: 5 })
    other.write({ ...other.read(), baselineKnown: true, baselineUsedAt: null, baselineLate: true }) // a check after the lease lapsed
    await running
    expect(owner.getState()).toMatchObject({ outcome: 'unavailable', code: 'handled-elsewhere' })
    expect(server.tokens).toHaveLength(1)
    expect(createRecoveryStore(storage.view()).list()).toMatchObject([{ kind: 'sent', baselineLate: true }])
  })

  it('does not invalidate an action when only the lease of the displayed record changed', async () => {
    const { storage, server, tab } = twoRecords()
    const x = tab()
    const displayed = x.getState().recovery
    const store = createRecoveryStore(storage.view())
    store.write({ ...store.get('A'), active: false, updatedAt: new Date().toISOString() })
    await x.revokeRecoveredToken({ record: displayed })
    expect(server.tokens.map((t) => t.id)).toEqual([4])
    expect(x.getState()).toMatchObject({ recoveryResult: 'revoked', recovery: { id: 'B' } })
  })

  /** An owner tab whose token request is held, as when the tab is suspended mid-request. */
  function suspendedOwner({ revokeHeld = false } = {}) {
    const storage = browserStorage(0)
    const server = tokenServer()
    let resumeCreate
    const heldRevokes = []
    const create = server.createApiToken
    server.createApiToken = vi.fn(async (payload) => {
      const created = await create(payload) // committed on the server
      await new Promise((resolve) => { resumeCreate = resolve })
      return created
    })
    if (revokeHeld) {
      const revoke = server.revokeApiToken
      server.revokeApiToken = vi.fn(async (id) => {
        await new Promise((resolve) => heldRevokes.push(resolve))
        return revoke(id)
      })
    }
    const ownerPort = port([challenge(0), committed(0)])
    ownerPort.sent = []
    const post = ownerPort.post
    ownerPort.post = (message) => { ownerPort.sent.push(message.type); return post(message) }
    const owner = createExtensionPairing({
      bridge: { detect: async () => ({ status: 'available', protocol: 2, target }), openPairingPort: () => ownerPort },
      api: server, locks: null, log: () => {}, settleMs: 0, store: createRecoveryStore(storage.view()), tokenName: () => 'Extension · pairing A',
    })
    // Another tab, after the owner's lease has lapsed.
    const other = createExtensionPairing({ bridge: {}, api: server, locks: null, log: () => {}, now: () => Date.now() + 2 * LEASE_MS, store: createRecoveryStore(storage.view()) })
    return { storage, server, owner, other, ownerPort, resumeCreate: () => resumeCreate(), resumeRevoke: () => heldRevokes.splice(0).forEach((resolve) => resolve()), started: () => Boolean(resumeCreate) }
  }

  it('a resumed attempt never sends a token another tab revoked, and never revives its record', async () => {
    const s = suspendedOwner()
    const running = s.owner.start({ tokenPayload: { name: 'Extension' } })
    await vi.waitFor(() => expect(s.started()).toBe(true))
    // The other tab shows the lapsed record exactly as stored.
    await s.other.revokeRecoveredToken({ record: createRecoveryStore(s.storage.view()).read() })
    expect(s.server.tokens).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 10)) // storage propagates
    s.resumeCreate()
    await running
    expect(s.ownerPort.sent).not.toContain('usage-dashboard:configure')
    expect(s.owner.getState()).toMatchObject({ outcome: 'unavailable', code: 'resolved-elsewhere', tokenRevoked: true })
    expect(createRecoveryStore(s.storage.view()).list()).toEqual([])
  })

  it('a resumed attempt never sends while another tab\'s revocation is in flight', async () => {
    const s = suspendedOwner({ revokeHeld: true })
    const running = s.owner.start({ tokenPayload: { name: 'Extension' } })
    await vi.waitFor(() => expect(s.started()).toBe(true))
    const revoking = s.other.revokeRecoveredToken({ record: createRecoveryStore(s.storage.view()).read() })
    await vi.waitFor(() => expect(s.server.revokeApiToken).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 10)) // storage propagates
    s.resumeCreate() // the owner resumes between revalidation and revocation
    await new Promise((resolve) => setTimeout(resolve, 20))
    s.resumeRevoke()
    await vi.waitFor(() => expect(s.server.revokeApiToken).toHaveBeenCalledTimes(2))
    s.resumeRevoke()
    await Promise.all([running, revoking])
    expect(s.owner.getState()).toMatchObject({ outcome: 'unavailable', code: 'resolved-elsewhere' })
    expect(s.ownerPort.sent).not.toContain('usage-dashboard:configure')
    expect(s.server.tokens).toEqual([])
    expect(createRecoveryStore(s.storage.view()).list()).toEqual([])
  })
})
