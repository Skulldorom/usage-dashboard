// Display preferences of this browser: colour mode, provider accents and pacing.
// They change how the dashboard looks, never what it fetches. Stored like the
// other browser-only settings, under a `usage-dashboard:` key in localStorage,
// and shared live between tabs. Storage can be missing or blocked, so every
// access falls back to the defaults in memory.
import { useMemo, useSyncExternalStore } from 'react'

export const DISPLAY_PREFERENCES_KEY = 'usage-dashboard:display-preferences'
const CHANGE_EVENT = 'usage-dashboard:display-preferences-change'

export const APPEARANCES = ['system', 'light', 'dark']

// Dark stays the default, as the dashboard has always been.
export const DEFAULT_DISPLAY_PREFERENCES = Object.freeze({
  appearance: 'dark',
  providerColors: true,
  pacing: true,
})

let memory = null
let writeFailed = false
let cached = null
let cachedRaw

function storage() {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

/** Keeps known keys with valid values; anything else becomes the default. */
export function normalizePreferences(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    appearance: APPEARANCES.includes(input.appearance) ? input.appearance : DEFAULT_DISPLAY_PREFERENCES.appearance,
    providerColors: typeof input.providerColors === 'boolean' ? input.providerColors : DEFAULT_DISPLAY_PREFERENCES.providerColors,
    pacing: typeof input.pacing === 'boolean' ? input.pacing : DEFAULT_DISPLAY_PREFERENCES.pacing,
  }
}

function readRaw() {
  const store = storage()
  if (!store || writeFailed) return memory
  try {
    return store.getItem(DISPLAY_PREFERENCES_KEY)
  } catch {
    return memory
  }
}

export function readPreferences() {
  const raw = readRaw()
  // The same object while nothing changed, as useSyncExternalStore requires.
  if (cached && raw === cachedRaw) return cached
  let parsed
  try {
    parsed = raw ? JSON.parse(raw) : null
  } catch {
    parsed = null
  }
  cachedRaw = raw
  cached = normalizePreferences(parsed)
  return cached
}

export function writePreferences(patch) {
  const next = normalizePreferences({ ...readPreferences(), ...patch })
  const raw = JSON.stringify(next)
  memory = raw
  const store = storage()
  try {
    store?.setItem(DISPLAY_PREFERENCES_KEY, raw)
    writeFailed = false
  } catch {
    // Kept in memory for this page, which now reads it from there.
    writeFailed = true
  }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT))
  return next
}

function subscribe(callback) {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event) => { if (event.key === null || event.key === DISPLAY_PREFERENCES_KEY) callback() }
  window.addEventListener('storage', onStorage)
  window.addEventListener(CHANGE_EVENT, callback)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(CHANGE_EVENT, callback)
  }
}

const serverSnapshot = () => DEFAULT_DISPLAY_PREFERENCES

export function useDisplayPreferences() {
  const preferences = useSyncExternalStore(subscribe, readPreferences, serverSnapshot)
  return [preferences, writePreferences]
}

const LIGHT_QUERY = '(prefers-color-scheme: light)'

function systemPrefersLight() {
  try {
    return typeof window !== 'undefined' && Boolean(window.matchMedia?.(LIGHT_QUERY).matches)
  } catch {
    return false
  }
}

function subscribeSystem(callback) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {}
  const query = window.matchMedia(LIGHT_QUERY)
  query.addEventListener?.('change', callback)
  return () => query.removeEventListener?.('change', callback)
}

export function resolveMode(appearance, prefersLight) {
  if (appearance === 'light' || appearance === 'dark') return appearance
  return prefersLight ? 'light' : 'dark'
}

/** 'light' or 'dark', following the system setting when the appearance is 'system'. */
export function useColorMode() {
  const [{ appearance }] = useDisplayPreferences()
  const prefersLight = useSyncExternalStore(subscribeSystem, systemPrefersLight, () => false)
  return resolveMode(appearance, prefersLight)
}

/** What the cards need: the resolved colour mode and the two toggles. */
export const DEFAULT_DISPLAY_OPTIONS = Object.freeze({ mode: 'dark', providerColors: true, pacing: true })

export function useDisplayOptions() {
  const [{ providerColors, pacing }] = useDisplayPreferences()
  const mode = useColorMode()
  return useMemo(() => ({ mode, providerColors, pacing }), [mode, providerColors, pacing])
}
