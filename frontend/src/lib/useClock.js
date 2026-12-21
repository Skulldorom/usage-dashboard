import { useEffect, useRef, useState } from 'react'

// How often an open page re-reads the stored usage, and how long it waits.
export const USAGE_REFRESH_MS = 60_000
export const USAGE_READ_TIMEOUT_MS = 30_000

const isVisible = () => document.visibilityState !== 'hidden'

// Runs a callback at an interval while the page is visible, and at once when the
// page is shown again, because browsers slow down or stop timers of hidden tabs.
export function useVisibleInterval(callback, intervalMs) {
  const latest = useRef(callback)
  useEffect(() => { latest.current = callback })
  useEffect(() => {
    const run = () => { if (isVisible()) latest.current() }
    const timer = window.setInterval(run, intervalMs)
    document.addEventListener('visibilitychange', run)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', run)
    }
  }, [intervalMs])
}

// The current time for ages and expiry. Ticking costs a render, not a request.
// ``nextChange(now)`` may name the next moment something on the page expires, so
// that it expires then and not at the following tick.
export function useNow(nextChange, intervalMs = 15_000) {
  const [now, setNow] = useState(() => Date.now())
  useVisibleInterval(() => setNow(Date.now()), intervalMs)
  const next = nextChange?.(now)
  useEffect(() => {
    // Anything later is covered by a tick, which runs this again.
    const wait = next - Date.now()
    if (!(wait <= intervalMs)) return undefined
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, wait))
    return () => window.clearTimeout(timer)
  }, [next, now, intervalMs])
  return now
}
