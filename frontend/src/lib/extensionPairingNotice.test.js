import { describe, expect, it } from 'vitest'
import { initialPairingState } from './extensionPairing.js'
import { extensionPairingNotice } from './extensionPairingNotice.js'

const origin = 'https://usage.example:8443'
const state = (patch) => ({ ...initialPairingState, phase: 'done', ...patch })
const recovery = (patch) => ({ version: 1, id: 'r1', kind: 'sent', tokenName: 'Chrome / Brave extension · pairing ABC123', tokenId: 7, protocol: 2, ...patch })
const ids = (notice) => notice.actions.map((action) => action.id)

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
    expect(extensionPairingNotice(state({ protocol: 2, outcome: 'rejected', code: 'pairing-not-enabled' }), origin).text)
      .toContain('Options → Pair from dashboard')
  })

  it('does not treat a matching address as proof for an unconfirmed token', () => {
    const notice = extensionPairingNotice(state({
      outcome: 'ambiguous', code: 'disconnected', recovery: recovery(),
    }), origin)
    expect(notice.severity).toBe('warning')
    expect(notice.text).toContain('the connection to the extension closed')
    expect(notice.text).toContain('cannot tell you which token it holds')
    expect(notice.text).toContain('keep it')
    expect(ids(notice)).toEqual(['check', 'acknowledge', 'revoke'])
    expect(notice.text).not.toMatch(/udt_|\b7\b/)
  })

  it('shows recovery from another tab or after a reload without the original outcome', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, recovery: recovery(), recoveryView: 'not-used-since' }, origin)
    expect(notice.text).toContain('did not confirm it')
    expect(notice.notes[0]).toContain('has not been used since pairing ended')
  })

  it('offers retry or acknowledgement after a failed revocation', () => {
    const notice = extensionPairingNotice(state({
      outcome: 'rejected', code: 'pairing-cancelled', recovery: recovery({ kind: 'unused', revokeFailed: true }),
    }), origin)
    expect(notice.severity).toBe('error')
    expect(notice.notes[0]).toContain('Pairing was cancelled')
    expect(notice.actions[0]).toMatchObject({ id: 'revoke', label: 'Retry revocation' })
    expect(ids(notice)).toContain('acknowledge')
  })

  it('never claims nothing was created after an uncertain token request', () => {
    const notice = extensionPairingNotice(state({
      outcome: 'failed', code: 'mint-unknown', recovery: recovery({ kind: 'minting', tokenId: null }),
    }), origin)
    expect(notice.text).toContain('cannot tell whether it exists')
    expect(notice.text).not.toContain('No token was created')
    expect(ids(notice)).toEqual(['revoke', 'acknowledge'])
  })

  it('keeps the uncertainty after another tab resolves the record', () => {
    const text = extensionPairingNotice(state({ outcome: 'failed', code: 'mint-unknown' }), origin).text
    expect(text).toContain('cannot confirm whether a token was created')
    expect(text).not.toContain('No token was created')
  })

  it('uses fixed text for definitive token request failures', () => {
    const notice = extensionPairingNotice(state({ outcome: 'failed', code: 'mint-rejected', error: '<script>' }), origin)
    expect(notice.text).toContain('no token was created')
    expect(JSON.stringify(notice)).not.toContain('<script>')
  })

  it('reports recovery results by token name', () => {
    expect(extensionPairingNotice({ ...initialPairingState, recoveryResult: 'revoked', recoveryResultName: 'X' }, origin).text)
      .toBe('“X” was revoked.')
  })

  it('offers no recovery actions while another tab holds the pairing lock', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, recovery: recovery({ kind: 'unused' }), recoveryElsewhere: true }, origin)
    expect(notice).toMatchObject({ busy: true, actions: [], text: expect.stringContaining('running in another tab') })
  })

  it('treats later use as strong evidence, not proof, and keeps the token by default', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, recovery: recovery(), recoveryView: 'likely-in-use' }, origin)
    expect(notice.notes[0]).toContain('strongly suggests')
    expect(notice.notes[0]).toContain('delayed request')
    expect(notice.actions[0]).toMatchObject({ id: 'acknowledge', variant: 'contained' })
    expect(JSON.stringify(notice)).not.toMatch(/so it saved it/)
  })

  it('does not claim non-use from a baseline taken after pairing ended', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, recovery: recovery(), recoveryView: 'baseline-recorded' }, origin)
    expect(notice.notes[0]).toContain('earlier use does not count')
    expect(JSON.stringify(notice)).not.toContain('has not been used since')
    const later = extensionPairingNotice({ ...initialPairingState, recovery: recovery({ baselineKnown: true, baselineLate: true }), recoveryView: 'not-used-since' }, origin)
    expect(later.notes[0]).toContain('since the dashboard recorded its last use')
    expect(later.notes[0]).not.toContain('since pairing ended')
  })

  it('warns when the latest record exists only in this tab', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, recovery: recovery(), recoveryDurable: false }, origin)
    expect(notice.notes.join(' ')).toContain('only in this tab')
  })

  it('explains that pairing stopped before a token when recovery cannot be saved', () => {
    const text = extensionPairingNotice(state({ outcome: 'unavailable', code: 'recovery-unavailable' }), origin).text
    expect(text).toContain('could not save pairing recovery information')
    expect(text).toContain('manual setup')
  })

  it('shows this tab\'s own result while another tab\'s attempt is still running', () => {
    const notice = extensionPairingNotice(state({ protocol: 1, outcome: 'connected', recovery: recovery(), recoveryElsewhere: 'possible' }), origin)
    expect(notice).toMatchObject({ severity: 'success', text: expect.stringContaining('Extension connected') })
    expect(notice.notes).toContain('Extension pairing is also running in another tab of this dashboard.')
  })

  it('mentions further tracked records', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, recovery: recovery({ kind: 'unused' }), recoveryPending: 1 }, origin)
    expect(notice.notes.join(' ')).toContain('Another pairing attempt also has a token to track')
  })

  it('says recovery may still be running elsewhere without Web Locks', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, recovery: recovery(), recoveryElsewhere: 'possible' }, origin)
    expect(notice).toMatchObject({ actions: [], text: expect.stringContaining('may still be running') })
  })

  it('shows a neutral progress state while the unconfirmed outcome settles', () => {
    expect(extensionPairingNotice({ ...initialPairingState, phase: 'settling', protocol: 2 }, origin))
      .toMatchObject({ busy: true, text: expect.stringContaining('did not confirm') })
  })

  it('shows progress with the confirmation deadline', () => {
    const notice = extensionPairingNotice({ ...initialPairingState, phase: 'confirming', protocol: 2, deadline: Date.now() + 60000 }, origin)
    expect(notice).toMatchObject({ busy: true, severity: 'info' })
    expect(notice.text).toContain('Connect Usage Dashboard')
  })

  it('says a stale action did nothing and points at the record shown now', () => {
    const notice = extensionPairingNotice(state({ phase: 'idle', recovery: recovery({ id: 'r2' }), recoveryView: 'superseded' }), origin)
    expect(notice.notes).toContain('The token you acted on was resolved or changed in another tab, so nothing was done. Review the token shown now.')
  })

  it('reports a resumed attempt that another tab took over without claiming success', () => {
    const resolved = extensionPairingNotice(state({ outcome: 'unavailable', code: 'resolved-elsewhere', tokenRevoked: true }), origin)
    expect(resolved).toMatchObject({ severity: 'warning', text: expect.stringContaining('nothing was sent to the extension') })
    expect(resolved.notes).toContain('The unused token created for this attempt was revoked.')
    expect(extensionPairingNotice(state({ outcome: 'unavailable', code: 'resolved-elsewhere-leftover' }), origin).text).toContain('revoke it there')
    expect(extensionPairingNotice(state({ outcome: 'unavailable', code: 'handled-elsewhere' }), origin).text).toContain('after it had been sent to the extension')
  })

  it('falls back to a generic error for unknown codes', () => {
    expect(extensionPairingNotice(state({ outcome: 'failed', code: 'mystery' }), origin).text).toContain('Extension setup failed')
  })
})
