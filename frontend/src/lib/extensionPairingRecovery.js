/**
 * Recovery record for a pairing attempt that left a token behind.
 *
 * It survives reloads, tabs and browser restarts, so an unresolved token is never
 * forgotten. It holds identifiers only: never the token value, a challenge, or
 * extension messages.
 *
 * Kinds:
 * - `minting`: token creation started and its result is unknown. Any token it
 *   created was never sent to the extension. It is found again by its unique name.
 * - `unused`: the token exists and the extension certainly does not hold it
 *   (never sent, or definitively rejected). It is safe to revoke.
 * - `sent`: the token was sent and the extension may use it. Only the user decides.
 */
export const RECOVERY_KEY = 'usage-dashboard:extension-pairing-recovery'
export const RECOVERY_KINDS = ['minting', 'unused', 'sent']

const NAME_SUFFIX = ' · pairing '
const NAME_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'
const MAX_NAME = 120

function isTimestamp(value) {
  return typeof value === 'string' && value.length <= 64 && !Number.isNaN(Date.parse(value))
}

function isRecordObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validBaseline(value) {
  return value === null || value === undefined || isTimestamp(value)
}

export function isValidRecovery(record) {
  if (!isRecordObject(record) || record.version !== 1) return false
  if (typeof record.id !== 'string' || !record.id || record.id.length > 64) return false
  if (!RECOVERY_KINDS.includes(record.kind)) return false
  if (typeof record.tokenName !== 'string' || !record.tokenName || record.tokenName.length > MAX_NAME) return false
  if (record.protocol !== 1 && record.protocol !== 2) return false
  const hasId = Number.isSafeInteger(record.tokenId) && record.tokenId > 0
  if (record.kind === 'minting' ? record.tokenId !== null : !hasId) return false
  if (!validBaseline(record.baselineUsedAt)) return false
  return true
}

/** The fields that may be stored. Anything else (such as a token value) is dropped. */
function sanitize(record) {
  return {
    version: 1,
    id: record.id,
    kind: record.kind,
    tokenName: record.tokenName,
    tokenId: record.tokenId ?? null,
    protocol: record.protocol,
    startedAt: isTimestamp(record.startedAt) ? record.startedAt : null,
    code: typeof record.code === 'string' ? record.code.slice(0, 64) : null,
    revokeFailed: Boolean(record.revokeFailed),
    // A tab is revoking the token: the attempt that created it must not send it.
    revoking: Boolean(record.revoking),
    baselineKnown: Boolean(record.baselineKnown),
    baselineUsedAt: record.baselineUsedAt ?? null,
    // The baseline was taken at a later check, not when pairing ended.
    baselineLate: Boolean(record.baselineLate),
    // Set while the owning tab's attempt runs; `updatedAt` is its liveness lease.
    active: record.active === true,
    updatedAt: isTimestamp(record.updatedAt) ? record.updatedAt : null,
  }
}

/** The key of one attempt's record. Each attempt writes and clears only its own key. */
export function recoveryKey(id) {
  return `${RECOVERY_KEY}:${id}`
}

function parseRecord(raw) {
  if (raw === null || raw === undefined) return null
  const parsed = JSON.parse(raw)
  // An unreadable baseline only loses evidence; the record itself must survive.
  if (isRecordObject(parsed) && !validBaseline(parsed.baselineUsedAt)) {
    parsed.baselineKnown = false
    parsed.baselineUsedAt = null
  }
  return isValidRecovery(parsed) ? sanitize(parsed) : null
}

/**
 * A localStorage-backed store of independent per-attempt records, so concurrent
 * attempts in different tabs can never overwrite or remove each other's record
 * (localStorage offers no atomic cross-tab update). When a write cannot be
 * persisted, that attempt's newest record is kept in this tab's memory and
 * `durable(id)` reports false.
 */
export function createRecoveryStore(storage = defaultStorage()) {
  /** id -> newest record that storage could not persist (this tab only). */
  const memory = new Map()

  function storedKeys() {
    const keys = []
    try {
      for (let i = 0; i < (storage?.length ?? 0); i++) {
        const key = storage.key(i)
        if (key?.startsWith(`${RECOVERY_KEY}:`)) keys.push(key)
      }
    } catch {
      // Storage unavailable: only memory records remain.
    }
    return keys
  }

  /** All unresolved records, oldest first. */
  function list() {
    const records = new Map()
    for (const key of storedKeys()) {
      try {
        const record = parseRecord(storage.getItem(key))
        // A key must hold its own attempt's record.
        if (record && key === recoveryKey(record.id)) records.set(record.id, record)
      } catch {
        // Unreadable: ignored.
      }
    }
    for (const [id, record] of memory) records.set(id, record)
    return [...records.values()].sort((a, b) =>
      String(a.startedAt ?? '').localeCompare(String(b.startedAt ?? '')) || a.id.localeCompare(b.id))
  }

  function read() {
    return list()[0] ?? null
  }

  function get(id) {
    return list().find((record) => record.id === id) ?? null
  }

  function write(record) {
    const value = sanitize(record)
    const json = JSON.stringify(value)
    const key = recoveryKey(value.id)
    try {
      if (!storage) throw new Error('no storage')
      storage.setItem(key, json)
      // Durable only if it reads back: some browsers drop writes silently.
      if (storage.getItem(key) !== json) throw new Error('not persisted')
      memory.delete(value.id)
    } catch {
      // Keep the newest record for this tab only. Any older stored copy of the
      // same attempt is left in place: callers never send a token unless the
      // record saying so is durable, so an older copy is at least as cautious.
      memory.set(value.id, value)
    }
    return value
  }

  /** Clears one attempt's record. Other attempts' records are never touched. */
  function clear(id) {
    memory.delete(id)
    try {
      storage?.removeItem(recoveryKey(id))
    } catch {
      // Left in place; nothing else to do.
    }
    return true
  }

  /** Whether this attempt's record is in storage, not only in this tab's memory. */
  function durable(id) {
    return !memory.has(id)
  }

  return { list, read, get, write, clear, durable }
}

function defaultStorage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

/**
 * A random attempt ID. `crypto.randomUUID` needs a secure context, so plain-HTTP
 * dashboards use an RFC 4122 version 4 UUID from `crypto.getRandomValues`.
 * Throws when no secure random source exists.
 */
export function newRecoveryId(cryptoApi = globalThis.crypto) {
  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID()
  if (typeof cryptoApi?.getRandomValues !== 'function') throw new Error('No secure random source.')
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A recognizable, unique token name, so an attempt's token can be found without its ID. */
export function pairingTokenName(base, random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  const bytes = random(6)
  const suffix = Array.from(bytes, (byte) => NAME_ALPHABET[byte % NAME_ALPHABET.length]).join('')
  const head = (base || 'Browser extension').trim().slice(0, MAX_NAME - NAME_SUFFIX.length - suffix.length)
  return `${head}${NAME_SUFFIX}${suffix}`
}

/** True when the token was used strictly after the server-time baseline. */
export function usedAfter(lastUsedAt, baselineUsedAt) {
  if (!isTimestamp(lastUsedAt)) return false
  if (!baselineUsedAt) return true
  return Date.parse(lastUsedAt) > Date.parse(baselineUsedAt)
}
