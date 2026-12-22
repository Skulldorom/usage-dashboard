import { describe, expect, it, vi } from 'vitest'
import { RECOVERY_KEY, createRecoveryStore, recoveryKey, isValidRecovery, newRecoveryId, pairingTokenName, usedAfter } from './extensionPairingRecovery.js'

function storage(initial) {
  const data = new Map(initial ? [[recoveryKey('a'), initial]] : [])
  return {
    data,
    get length() { return data.size },
    key: (i) => [...data.keys()][i] ?? null,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => data.set(k, v),
    removeItem: (k) => data.delete(k),
  }
}
const base = { version: 1, id: 'a', kind: 'sent', tokenName: 'n', tokenId: 3, protocol: 2, startedAt: '2026-12-22T10:00:00Z' }

describe('recovery store', () => {
  it('stores only recovery fields, never a token or challenge', () => {
    const s = storage()
    createRecoveryStore(s).write({ ...base, token: 'udt_secret', challenge: 'c', prefix: 'udt_s' })
    expect(s.data.get(recoveryKey('a'))).not.toMatch(/udt_|challenge|prefix/)
    expect(createRecoveryStore(s).read()).toMatchObject({ kind: 'sent', tokenId: 3 })
  })

  it('keeps each attempt in its own record and clears only that one', () => {
    const s = storage()
    const tabA = createRecoveryStore(s)
    const tabB = createRecoveryStore(s)
    tabA.write(base)
    tabB.write({ ...base, id: 'b', tokenId: 4, startedAt: '2026-12-22T10:00:01Z' })
    tabA.write({ ...base, kind: 'unused' })
    expect(createRecoveryStore(s).list().map((r) => [r.id, r.kind])).toEqual([['a', 'unused'], ['b', 'sent']])
    tabA.clear('a')
    expect(createRecoveryStore(s).list().map((r) => r.id)).toEqual(['b'])
  })

  it('ignores a record under another attempt\'s key, and the single key of unreleased builds', () => {
    const s = storage()
    s.setItem(recoveryKey('x'), JSON.stringify(base))
    s.setItem(RECOVERY_KEY, JSON.stringify(base))
    expect(createRecoveryStore(s).read()).toBeNull()
  })

  it('sees another tab resolve the record instead of a stale copy', () => {
    const s = storage()
    const tabA = createRecoveryStore(s)
    const tabB = createRecoveryStore(s)
    tabA.write(base)
    expect(tabB.clear('a')).toBe(true)
    expect(tabA.read()).toBeNull()
  })

  it('keeps the older, more cautious stored record when a newer write fails', () => {
    const s = storage()
    const store = createRecoveryStore(s)
    store.write({ ...base, kind: 'sent' })
    expect(store.durable('a')).toBe(true)
    s.setItem = () => { throw new Error('quota') }
    store.write({ ...base, kind: 'unused' })
    expect(store.durable('a')).toBe(false)
    expect(store.read()).toMatchObject({ kind: 'unused' })
    expect(createRecoveryStore(s).read()).toMatchObject({ kind: 'sent' })
  })

  it('is not durable when a write does not read back', () => {
    const s = storage()
    s.setItem = () => {}
    const store = createRecoveryStore(s)
    store.write(base)
    expect(store.durable('a')).toBe(false)
    expect(createRecoveryStore(null).durable('a')).toBe(true)
  })

  it('keeps a record whose baseline is unreadable, without the baseline', () => {
    const s = storage(JSON.stringify({ ...base, baselineKnown: true, baselineUsedAt: 'garbage' }))
    expect(createRecoveryStore(s).read()).toMatchObject({ id: 'a', baselineKnown: false, baselineUsedAt: null })
  })

  it('never clears another tab\'s stored record from a memory-only record', () => {
    const s = storage()
    const tabA = createRecoveryStore(s)
    const failing = s.setItem
    s.setItem = () => { throw new Error('quota') }
    tabA.write(base)
    s.setItem = failing
    createRecoveryStore(s).write({ ...base, id: 'b' })
    expect(tabA.clear('a')).toBe(true)
    expect(createRecoveryStore(s).read()).toMatchObject({ id: 'b' })
  })

  it('keeps the record in memory when storage fails', () => {
    const broken = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') }, removeItem: () => {} }
    const store = createRecoveryStore(broken)
    store.write(base)
    expect(store.read()).toMatchObject({ id: 'a' })
  })

  it('rejects malformed records', () => {
    expect(isValidRecovery({ ...base, tokenId: 'x' })).toBe(false)
    expect(isValidRecovery({ ...base, kind: 'minting' })).toBe(false)
    expect(isValidRecovery({ ...base, kind: 'minting', tokenId: null })).toBe(true)
    expect(createRecoveryStore(storage('{bad json')).read()).toBeNull()
  })
})

describe('newRecoveryId', () => {
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

  it('uses getRandomValues where randomUUID needs a secure context', () => {
    const getRandomValues = vi.fn((bytes) => bytes.fill(0xff))
    const id = newRecoveryId({ getRandomValues })
    expect(id).toMatch(UUID_V4)
    expect(id).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff')
    expect(getRandomValues).toHaveBeenCalledTimes(1)
  })

  it('prefers randomUUID and refuses without a secure random source', () => {
    expect(newRecoveryId({ randomUUID: () => 'u', getRandomValues: () => { throw new Error('unused') } })).toBe('u')
    expect(() => newRecoveryId({})).toThrow()
    expect(() => newRecoveryId(null)).toThrow()
    expect(newRecoveryId({ getRandomValues: (b) => globalThis.crypto.getRandomValues(b) })).toMatch(UUID_V4)
  })
})

it('names tokens uniquely within the server limit', () => {
  const name = pairingTokenName('x'.repeat(200), () => new Uint8Array([0, 1, 2, 3, 4, 5]))
  expect(name.length).toBeLessThanOrEqual(120)
  expect(name.endsWith(' · pairing ABCDEF')).toBe(true)
})

it('compares server times strictly', () => {
  expect(usedAfter(null, null)).toBe(false)
  expect(usedAfter('2026-12-22T10:00:01', null)).toBe(true)
  expect(usedAfter('2026-12-22T10:00:01', '2026-12-22T10:00:01')).toBe(false)
  expect(usedAfter('2026-12-22T10:00:02', '2026-12-22T10:00:01')).toBe(true)
})
