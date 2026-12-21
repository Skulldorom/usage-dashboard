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
export function useNow(intervalMs = 15_000) {
  const [now, setNow] = useState(() => Date.now())
  useVisibleInterval(() => setNow(Date.now()), intervalMs)
  return now
}
