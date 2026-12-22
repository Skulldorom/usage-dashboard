const ARM_STEPS = 'In the extension, open Options → Pair from dashboard, enter this dashboard URL exactly and choose Enable pairing. Keep that tab open, then choose Connect extension here within two minutes.'
const RETRY = 'Enable pairing again in the extension, then choose Connect extension.'

function time(deadline) {
  return new Date(deadline).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

const PROGRESS = {
  detecting: () => 'Looking for the extension…',
  challenge: () => 'Asking the extension for a pairing challenge…',
  minting: (state) => state.protocol === 1
    ? 'Browser access granted. Creating a dedicated extension token…'
    : 'Pairing accepted. Creating a dedicated extension token…',
  confirming: (state, origin) => `Switch to the extension's “Connect Usage Dashboard” tab and confirm the connection to ${origin}. Waiting until ${time(state.deadline)}.`,
  authorizing: () => 'Allow access to this dashboard in the browser permission prompt…',
  configuring: () => 'Sending the token to the extension…',
}

const OUTCOMES = {
  // Secure (v2) results
  'pairing-not-enabled': ['warning', `Secure pairing is not enabled for this dashboard. ${ARM_STEPS}`],
  'pairing-busy': ['warning', 'Another page at this dashboard address is already pairing with the extension. Cancel pairing in the extension tab, enable it again, and retry from this tab.'],
  'invalid-challenge': ['warning', `The pairing challenge was no longer valid. ${RETRY}`],
  'pairing-cancelled': ['warning', `Pairing was cancelled in the extension, or its two-minute window ended. ${RETRY}`],
  'permission-denied': ['warning', 'Browser access to this dashboard was declined, so the extension did not connect. Try again and allow access when asked.'],
  'candidate-verification-failed': ['error', 'The extension could not verify the new token against this dashboard and kept its existing connection. Check that the extension can reach this address, then retry.'],
  'configuration-failed': ['error', 'The extension could not save the connection and kept its existing settings. Try again.'],
  'invalid-sender': ['warning', 'The extension only pairs with the dashboard open in a normal browser tab. Open this page in its own tab and retry.'],
  'invalid-message': ['error', 'The extension rejected the pairing request. Update the extension and this dashboard to compatible versions.'],
  'unsupported-protocol-version': ['error', 'The extension rejected this setup protocol. Update the extension and this dashboard to compatible versions.'],
  expired: ['warning', `The pairing window ended before the token was ready, so nothing was sent. ${RETRY}`],
  'pairing-ended': ['warning', `The extension ended pairing before the token was sent (pairing was cancelled, its tab closed, or the extension restarted). ${RETRY}`],
  cancelled: ['info', 'Pairing cancelled. No token was sent to the extension.'],
  // Legacy (v1) results
  'replacement-confirmation-required': ['warning', 'The extension is already connected to another dashboard. Confirm replacement to continue.'],
  'legacy-access-required': ['warning', 'This extension version uses legacy pairing and needs access to this dashboard first. In the extension Options, save this dashboard URL and allow access when asked, then choose Connect extension again. Updating the extension enables secure pairing.'],
  'protocol-changed': ['warning', 'The extension was updated during setup. Choose Connect extension again to use secure pairing.'],
  // Detection and availability
  'not-installed': ['warning', 'No Usage Dashboard extension responded. Install or enable it, or use manual setup.'],
  timeout: ['warning', 'The extension did not respond in time. Make sure it is enabled and try again, or use manual setup.'],
  error: ['error', 'Extension setup failed. Try again, or use manual setup.'],
  incompatible: ['warning', 'The installed extension reported a setup protocol this dashboard does not support. Update the extension and this dashboard, or use manual setup.'],
  'unexpected-response': ['error', 'The extension sent an unexpected reply. Update the extension and this dashboard, or use manual setup.'],
  'legacy-unsupported': ['warning', 'This extension version cannot be set up from the dashboard. Update the extension, or use manual setup.'],
  'unsupported-browser': ['warning', 'This browser does not let the dashboard talk to extensions. Use manual setup.'],
  'other-tab': ['warning', 'Extension pairing is already running in another tab of this dashboard. Finish or close it, then try again.'],
  'mint-failed': ['error', 'The extension token could not be created, so nothing was sent to the extension.'],
}

const AMBIGUOUS_CAUSE = {
  timeout: 'no confirmation arrived in time',
  disconnected: 'the connection to the extension closed',
  'stopped-waiting': 'you stopped waiting',
  'unexpected-response': 'the extension sent an unexpected reply',
  'configuration-failed': 'the legacy extension reported an error after receiving the token',
}

/**
 * Turns pairing state into the Settings notice: severity, text, protocol label
 * and token notes. Never includes token values, prefixes or raw extension text.
 */
export function extensionPairingNotice(state, origin) {
  if (!state || state.phase === 'idle') return null
  const protocolLabel = state.protocol === 2 ? 'Secure pairing' : state.protocol === 1 ? 'Legacy pairing' : null
  const tokenName = state.token?.name ? `“${state.token.name}”` : 'the new extension token'
  const notes = []
  if (state.tokenRevoked) notes.push('The unused token created for this attempt was revoked.')
  if (state.revokeFailed) notes.push(`The unused token created for this attempt could not be revoked automatically. Revoke ${tokenName} under API tokens.`)

  const progress = PROGRESS[state.phase]
  if (progress) return { severity: 'info', busy: true, protocolLabel, text: progress(state, origin), notes }

  if (state.outcome === 'connected') {
    const text = state.protocol === 2
      ? `Extension connected with secure pairing. The extension confirmed and saved its connection to ${origin}.`
      : 'Extension connected using legacy pairing. Update the extension to use secure pairing next time.'
    return { severity: 'success', protocolLabel, text, notes }
  }
  if (state.outcome === 'connected-degraded') {
    return {
      severity: 'warning',
      protocolLabel,
      text: 'Extension connected using legacy pairing, but it could not reach the dashboard yet. Retry from the extension.',
      notes,
    }
  }
  if (state.outcome === 'ambiguous') {
    const cause = AMBIGUOUS_CAUSE[state.code] || 'the result could not be confirmed'
    const text = `The extension may have saved the new connection, but ${cause}. Open the extension popup: if it shows ${origin} connected, keep ${tokenName}. If it does not, revoke that token. No token was revoked automatically.`
    return { severity: 'warning', protocolLabel, text, notes, decision: !state.tokenRevoked }
  }
  if (state.code === 'mint-unknown') {
    return {
      severity: 'warning',
      protocolLabel,
      text: 'The dashboard did not get a reply while creating the extension token, so one may have been created. Nothing was sent to the extension. Check API tokens for a new extension token and revoke it.',
      notes,
    }
  }
  const [severity, text] = OUTCOMES[state.code] || OUTCOMES.error
  const detail = state.code === 'mint-failed' && state.error ? state.error : ''
  return { severity, protocolLabel, text, notes, detail }
}
