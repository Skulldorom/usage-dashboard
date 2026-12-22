import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { quotaCapacity, quotaCapacityLabel } from './quotaCapacity.js'

// The same cases are checked against the backend Homepage text and the extension.
const fixtures = JSON.parse(readFileSync(new URL('./quotaCapacity.fixtures.json', import.meta.url), 'utf8'))

describe('quotaCapacityLabel', () => {
  for (const { name, used, remaining, expected } of fixtures.cases) {
    it(name, () => {
      const capacity = quotaCapacity(used, remaining)
      expect(quotaCapacityLabel(capacity)).toBe(expected)
      // The bar always shows the share left, never past the allowance.
      expect(capacity.bar).toBe(capacity.remaining)
      expect(capacity.bar).toBeGreaterThanOrEqual(0)
      expect(capacity.bar).toBeLessThanOrEqual(100)
    })
  }

  it('leaves an unreported window unknown', () => {
    expect(quotaCapacity(null, undefined)).toBeNull()
  })
})
