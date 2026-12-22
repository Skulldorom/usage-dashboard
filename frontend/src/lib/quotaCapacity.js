export function quotaCapacity(usedInput, remainingInput) {
  const reportedUsed = Number.isFinite(usedInput) ? Math.max(0, usedInput) : null
  const reportedRemaining = Number.isFinite(remainingInput) ? remainingInput : null
  if (reportedUsed === null && reportedRemaining === null) return null
  const used = reportedUsed ?? Math.max(0, 100 - reportedRemaining)
  const remaining = used >= 100 ? 0 : Math.max(0, reportedRemaining ?? 100 - used)
  return { used, remaining, overage: Math.max(0, used - 100), bar: Math.min(100, remaining) }
}

export function quotaCapacityLabel({ used, remaining, overage }) {
  const excess = overage > 0 ? ` / ${Math.round(overage)}% over limit` : ''
  return `${Math.round(used)}% used / ${Math.round(remaining)}% remaining${excess}`
}
