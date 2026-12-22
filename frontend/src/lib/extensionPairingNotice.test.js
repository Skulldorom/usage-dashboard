import { describe, expect, it } from 'vitest'
import { initialPairingState } from './extensionPairing.js'
import { extensionPairingNotice } from './extensionPairingNotice.js'

const origin = 'https://usage.example:8443'
const state = (patch) => ({ ...initialPairingState, phase: 'done', ...patch })

describe('extensionPairingNotice', () => {
  it('shows nothing when idle', () => {
    expect(extensionPairingNotice(initialPairingState, origin)).toBeNull()
  })

  it('labels secure and legacy results', () => {
    expect(extensionPairingNotice(state({ protocol: 2, outcome: 'connected' }), origin)).toMatchObject({
      severity: 'success', protocolLabel: 'Secure pairing',
    })
    expect(extensionPairingNotice(state({ protocol: 1, outcome: 'connected' }), origin)).toMatchObject({
      protocolLabel: 'Legacy pairing', text: expect.stringContaining('Update the extension'),
    })
  })

  it('explains how to arm pairing', () => {
    const notice = extensionPairingNotice(state({ protocol: 2, outcome: 'rejected', code: 'pairing-not-enabled' }), origin)
    expect(notice.text).toContain('Options → Pair from dashboard')
  })

  it('offers a keep-or-revoke decision for ambiguous outcomes without revealing secrets', () => {
    const notice = extensionPairingNotice(state({
      protocol: 2, outcome: 'ambiguous', code: 'disconnected', token: { id: 7, name: 'Chrome / Brave extension' },
    }), origin)
    expect(notice).toMatchObject({ severity: 'warning', decision: true })
    expect(notice.text).toContain('No token was revoked automatically')
    expect(notice.text).toContain(origin)
    expect(notice.text).not.toMatch(/udt_|\b7\b/)
  })

  it('reports cleanup results', () => {
    expect(extensionPairingNotice(state({ outcome: 'rejected', code: 'pairing-cancelled', tokenRevoked: true }), origin).notes)
      .toEqual(['The unused token created for this attempt was revoked.'])
    expect(extensionPairingNotice(state({ outcome: 'rejected', code: 'pairing-cancelled', revokeFailed: true, token: { name: 'X' } }), origin).notes[0])
      .toContain('Revoke “X” under API tokens')
  })

  it('shows progress with the confirmation deadline', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, phase: 'confirming', protocol: 2, deadline: Date.now() + 60000 }, origin)
    expect(notice).toMatchObject({ busy: true, severity: 'info' })
    expect(notice.text).toContain('Connect Usage Dashboard')
  })

  it('falls back to a generic error for unknown codes', () => {
    expect(extensionPairingNotice(state({ outcome: 'failed', code: 'mystery' }), origin).text).toContain('Extension setup failed')
  })
})
