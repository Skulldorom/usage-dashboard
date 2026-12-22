import { sharesAgree } from './quotaPacing.js'

export const formatPercent = (value) => `${Math.round(value)}%`

export function quotaCapacity(usedInput, remainingInput) {
  const reportedUsed = Number.isFinite(usedInput) ? Math.max(0, usedInput) : null
  const reportedRemaining = Number.isFinite(remainingInput) ? remainingInput : null
  if (reportedUsed === null && reportedRemaining === null) return null
  const used = reportedUsed ?? Math.max(0, 100 - reportedRemaining)
  const remaining = used >= 100 ? 0 : Math.min(100, Math.max(0, reportedRemaining ?? 100 - used))
  const discrepancy = reportedUsed !== null && reportedRemaining !== null && !sharesAgree(reportedUsed, reportedRemaining)
    ? `Conflicting reading: reported ${formatPercent(reportedUsed)} used and ${formatPercent(reportedRemaining)} left`
    : null
  return { used, remaining, discrepancy, overage: Math.max(0, used - 100), bar: Math.min(100, remaining) }
}

export function quotaCapacityLabel({ remaining, overage, discrepancy }) {
  const left = `${formatPercent(remaining)} left`
  const excess = overage > 0 ? ` · ${formatPercent(overage)} over limit` : ''
  return left + excess + (discrepancy ? ` · ${discrepancy}` : '')
}
