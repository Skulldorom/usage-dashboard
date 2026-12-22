import { describe, expect, it } from 'vitest'
import { RECOVERY_KEY, createRecoveryStore, isValidRecovery, pairingTokenName, usedAfter } from './extensionPairingRecovery.js'

function storage(initial) {
  const data = new Map(initial ? [[RECOVERY_KEY, initial]] : [])
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) }
}
const base = { version: 1, id: 'a', kind: 'sent', tokenName: 'n', tokenId: 3, protocol: 2, startedAt: '2026-12-22T10:00:00Z' }

describe('recovery store', () => {
  it('stores only recovery fields, never a token or challenge', () => {
    const s = storage()
    createRecoveryStore(s).write({ ...base, token: 'udt_secret', challenge: 'c', prefix: 'udt_s' })
    expect(s.data.get(RECOVERY_KEY)).not.toMatch(/udt_|challenge|prefix/)
    expect(createRecoveryStore(s).read()).toMatchObject({ kind: 'sent', tokenId: 3 })
  })

  it('clears only the record it acted on', () => {
    const s = storage()
    const store = createRecoveryStore(s)
    store.write(base)
    expect(store.clear('other')).toBe(false)
    expect(store.read()).not.toBeNull()
    expect(store.clear('a')).toBe(true)
    expect(store.read()).toBeNull()
  })

  it('sees another tab resolve the record instead of a stale copy', () => {
    const s = storage()
    const tabA = createRecoveryStore(s)
    const tabB = createRecoveryStore(s)
    tabA.write(base)
    expect(tabB.clear('a')).toBe(true)
    expect(tabA.read()).toBeNull()
  })

  it('never leaves an older record behind when a newer write fails', () => {
    const s = storage()
    const store = createRecoveryStore(s)
    store.write({ ...base, kind: 'unused' })
    s.setItem = () => { throw new Error('quota') }
    store.write({ ...base, kind: 'sent' })
    expect(store.read()).toMatchObject({ kind: 'sent' })
    expect(s.data.has(RECOVERY_KEY)).toBe(false)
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
