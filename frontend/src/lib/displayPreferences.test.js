// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DISPLAY_PREFERENCES, DISPLAY_PREFERENCES_KEY, normalizePreferences, readPreferences, resolveMode, writePreferences,
} from './displayPreferences.js'

afterEach(() => {
  vi.restoreAllMocks()
  // A successful write ends the in-memory fallback a failed one starts.
  writePreferences({})
  localStorage.clear()
})

describe('display preferences', () => {
  it('default to the dark dashboard with colours and pacing on', () => {
    expect(readPreferences()).toEqual({ appearance: 'dark', providerColors: true, pacing: true })
  })

  it('persist each setting independently', () => {
    writePreferences({ pacing: false })
    expect(JSON.parse(localStorage.getItem(DISPLAY_PREFERENCES_KEY))).toEqual({ ...DEFAULT_DISPLAY_PREFERENCES, pacing: false })
    writePreferences({ providerColors: false })
    expect(readPreferences()).toEqual({ appearance: 'dark', providerColors: false, pacing: false })
    writePreferences({ pacing: true, appearance: 'light' })
    expect(readPreferences()).toEqual({ appearance: 'light', providerColors: false, pacing: true })
  })

  it('return the same object while nothing changed', () => {
    expect(readPreferences()).toBe(readPreferences())
  })

  it('ignore damaged or unknown stored values', () => {
    localStorage.setItem(DISPLAY_PREFERENCES_KEY, '{not json')
    expect(readPreferences()).toEqual(DEFAULT_DISPLAY_PREFERENCES)
    localStorage.setItem(DISPLAY_PREFERENCES_KEY, JSON.stringify({ appearance: 'neon', pacing: 'yes', providerColors: false, extra: 1 }))
    expect(readPreferences()).toEqual({ appearance: 'dark', pacing: true, providerColors: false })
    expect(normalizePreferences([1, 2])).toEqual(DEFAULT_DISPLAY_PREFERENCES)
  })

  it('keep working in memory when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    expect(writePreferences({ pacing: false }).pacing).toBe(false)
    expect(readPreferences().pacing).toBe(false)
  })

  it('still change when storage reads but cannot be written', () => {
    writePreferences({ pacing: true })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(writePreferences({ pacing: false }).pacing).toBe(false)
    expect(readPreferences().pacing).toBe(false)
    expect(writePreferences({ providerColors: false })).toMatchObject({ pacing: false, providerColors: false })
    expect(readPreferences()).toMatchObject({ pacing: false, providerColors: false })
  })

  it('tell other parts of the page about a change', () => {
    const listener = vi.fn()
    window.addEventListener('usage-dashboard:display-preferences-change', listener)
    writePreferences({ appearance: 'system' })
    expect(listener).toHaveBeenCalledTimes(1)
    window.removeEventListener('usage-dashboard:display-preferences-change', listener)
  })

  it('resolve System from the device setting', () => {
    expect(resolveMode('system', true)).toBe('light')
    expect(resolveMode('system', false)).toBe('dark')
    expect(resolveMode('light', false)).toBe('light')
    expect(resolveMode('dark', true)).toBe('dark')
  })
})
