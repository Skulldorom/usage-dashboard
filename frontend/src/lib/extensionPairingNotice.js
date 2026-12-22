const ARM_STEPS = 'In the extension, open Options → Pair from dashboard, enter this dashboard URL exactly and choose Enable pairing. Keep that tab open, then choose Connect extension here within two minutes.'
const RETRY = 'Enable pairing again in the extension, then choose Connect extension.'

function time(value) {
  return new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function quoted(name) {
  return name ? `“${name}”` : 'the new extension token'
}

const PROGRESS = {
  detecting: () => 'Looking for the extension…',
  challenge: () => 'Asking the extension for a pairing challenge…',
  minting: (state) => state.protocol === 1
    ? 'Browser access granted. Creating a dedicated extension token…'
    : 'Pairing accepted. Creating a dedicated extension token…',
  confirming: (state, origin) => `Switch to the extension's “Connect Usage Dashboard” tab and confirm the connection to ${origin}. Waiting until ${time(state.deadline)}.`,
  authorizing: () => 'Asking the extension for access to this dashboard…',
  configuring: () => 'Sending the token to the extension…',
  settling: () => 'The extension did not confirm the connection. Checking the new token…',
}

// Fixed text only: server and extension error details are never shown.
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
  'legacy-access-required': ['warning', 'This extension version uses legacy pairing and needs access to this dashboard first. In the extension Options, save this dashboard URL and allow access when asked, then choose Connect extension again. Updating the extension enables secure pairing.'],
  'replacement-confirmation-required': ['warning', 'The extension is already connected to another dashboard. Confirm replacement to continue.'],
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
  'recovery-unavailable': ['error', 'This browser could not save pairing recovery information for this dashboard (site storage is blocked, full or unavailable), so the extension was not given a token (and none was created unless noted below). Allow site storage for this dashboard and try again, or use manual setup.'],
  'resolved-elsewhere': ['warning', 'Another tab of this dashboard took over this pairing attempt\'s token while this tab was waiting, so nothing was sent to the extension. Choose Connect extension again if needed.'],
  'resolved-elsewhere-leftover': ['warning', 'Another tab of this dashboard took over this pairing attempt\'s token while this tab was waiting, so nothing was sent to the extension. Its unused token could not be revoked from here; if it is still listed under API tokens, revoke it there.'],
  'handled-elsewhere': ['warning', 'Another tab of this dashboard took over this pairing attempt\'s token while this tab was waiting, after it had been sent to the extension, so this tab left it as recorded there. Review it under Browser extension or API tokens, and check the extension\'s connection.'],
  'recovery-required': ['warning', 'A token from an earlier pairing attempt needs a decision first.'],
  // Token creation: definitive rejections created nothing.
  'mint-unauthorized': ['error', 'Your dashboard session ended before the extension token was created. Sign in again, then retry. No token was created.'],
  'mint-forbidden': ['error', 'This session is not allowed to create API tokens. No token was created.'],
  'mint-unknown': ['error', 'The token request did not complete, so the dashboard cannot confirm whether a token was created. Nothing was sent to the extension.'],
  'mint-rejected': ['error', 'The dashboard rejected the extension token request, so no token was created. Check the token expiry in Manual setup, then retry.'],
}

const AMBIGUOUS_CAUSE = {
  timeout: 'no confirmation arrived in time',
  disconnected: 'the connection to the extension closed',
  'stopped-waiting': 'you stopped waiting',
  'unexpected-response': 'the extension sent an unexpected reply',
}

const capitalized = (text) => text.charAt(0).toUpperCase() + text.slice(1)

const RECOVERY_RESULTS = {
  kept: ['success', (name) => `${capitalized(name)} was kept.`],
  revoked: ['success', (name) => `${capitalized(name)} was revoked.`],
  'already-gone': ['info', (name) => `${capitalized(name)} no longer exists, so there is nothing left to resolve.`],
  acknowledged: ['info', (name) => `The dashboard stopped tracking ${name}. Manage it under API tokens.`],
}

const NOT_DURABLE = 'This browser could not save the latest state of this token, so it is shown accurately only in this tab. Resolve it here before closing or reloading this tab; other tabs and later visits may show an earlier, more cautious state.'

const RECOVERY_VIEWS = {
  'other-tab': 'Pairing is running in another tab of this dashboard. Try again when it has finished.',
  'request-failed': 'The token list could not be loaded. Try again.',
  changed: 'This token\'s record changed in another tab, so nothing was done. Review it again.',
  superseded: 'The token you acted on was resolved or changed in another tab, so nothing was done. Review the token shown now.',
  'revoke-failed': 'Revoking the token failed. Retry, or revoke it under API tokens.',
  'not-found': 'No token with that name exists. If one appears under API tokens later, revoke it there.',
  'duplicate-names': 'More than one token has this name, so the dashboard will not choose one. Review them under API tokens.',
  'name-mismatch': 'The recorded token no longer has the expected name, so the dashboard will not change it. Review it under API tokens.',
}

/**
 * Recovery guidance for a token an earlier (or this) attempt left behind. The
 * same record is shown in every tab and after reloads.
 */
function recoveryNotice(state, origin) {
  const recovery = state.recovery
  const name = quoted(recovery.tokenName)
  const view = RECOVERY_VIEWS[state.recoveryView]
  const notes = view ? [view] : []
  if (state.recoveryDurable === false) notes.push(NOT_DURABLE)
  if (state.recoveryPending > 0) {
    notes.push(state.recoveryPending === 1
      ? 'Another pairing attempt also has a token to track; it is shown after this one.'
      : `${state.recoveryPending} other pairing attempts also have tokens to track; they are shown after this one.`)
  }
  const protocolLabel = recovery.protocol === 2 ? 'Secure pairing' : 'Legacy pairing'
  const busy = state.recoveryBusy

  if (state.recoveryElsewhere) {
    return {
      severity: 'info', protocolLabel, busy: true, notes: [], actions: [],
      text: state.recoveryElsewhere === 'possible'
        ? 'Extension pairing may still be running in another tab of this dashboard. Recovery options appear here when it finishes, or about a minute after its tab closes.'
        : 'Extension pairing is running in another tab of this dashboard. This tab updates when it finishes.',
    }
  }

  if (recovery.kind === 'sent') {
    const cause = state.phase === 'done' && state.outcome === 'ambiguous' && AMBIGUOUS_CAUSE[state.code]
      ? `, but ${AMBIGUOUS_CAUSE[state.code]}`
      : ', but the pairing attempt did not confirm it'
    const text = `The extension may have saved ${name}${cause}. The extension shows only the dashboard address, so it cannot tell you which token it holds, especially when this replaced a connection to ${origin}. To check, open the extension popup, choose Refresh, wait for fresh data, then choose Check again here. Use after pairing ended strongly suggests the extension holds it. Until you are sure it is unused, keep it.`
    if (state.recoveryView === 'baseline-recorded') notes.unshift(`The dashboard has now recorded when ${name} was last used. It could not do so when pairing ended, so earlier use does not count either way. Refresh the extension, then choose Check again.`)
    if (state.recoveryView === 'not-used-since') {
      const since = recovery.baselineLate ? 'the dashboard recorded its last use' : 'pairing ended'
      notes.unshift(`${name} has not been used since ${since}. If it is still unused after the extension refreshes, the extension is probably not using it.`)
    }
    if (state.recoveryView === 'likely-in-use') {
      notes.unshift(`${name} was used after pairing ended. This strongly suggests the extension saved it, although a delayed request from the pairing attempt could also cause it. Keep the token unless the extension shows it is not connected.`)
      return {
        severity: 'info', protocolLabel, text, notes, busy,
        actions: [
          { id: 'acknowledge', label: 'Keep token', variant: 'contained' },
          { id: 'check', label: 'Check again', variant: 'outlined' },
          { id: 'revoke', label: 'Revoke token', variant: 'outlined', color: 'warning' },
        ],
      }
    }
    return {
      severity: 'warning', protocolLabel, text, notes, busy,
      actions: [
        { id: 'check', label: 'Check again', variant: 'contained' },
        { id: 'acknowledge', label: 'Keep token', variant: 'outlined' },
        { id: 'revoke', label: 'Revoke token', variant: 'outlined', color: 'warning' },
      ],
    }
  }
  if (recovery.kind === 'unused') {
    const text = recovery.revokeFailed
      ? `The extension did not keep ${name}, but the dashboard could not revoke it.`
      : `A pairing attempt stopped before the extension accepted ${name}, so the token is unused and can be revoked safely.`
    return {
      severity: recovery.revokeFailed ? 'error' : 'warning', protocolLabel, text, notes, busy,
      actions: [
        { id: 'revoke', label: recovery.revokeFailed ? 'Retry revocation' : 'Revoke unused token', variant: 'contained' },
        { id: 'acknowledge', label: 'Leave it under API tokens', variant: 'outlined' },
      ],
    }
  }
  return {
    severity: 'warning', protocolLabel, busy, notes,
    text: `Creating ${name} was interrupted, so the dashboard cannot tell whether it exists. It was never sent to the extension, so it is safe to revoke.`,
    actions: [
      { id: 'revoke', label: 'Find and revoke', variant: 'contained' },
      { id: 'acknowledge', label: 'Stop tracking', variant: 'outlined' },
    ],
  }
}

/**
 * Turns pairing state into the Settings notice: severity, text, protocol label,
 * notes and recovery actions. Never includes token values, prefixes, challenges,
 * or raw server or extension text.
 */
export function extensionPairingNotice(state, origin) {
  if (!state) return null
  const protocolLabel = state.protocol === 2 ? 'Secure pairing' : state.protocol === 1 ? 'Legacy pairing' : null

  const progress = PROGRESS[state.phase]
  if (progress) return { severity: 'info', busy: true, protocolLabel, text: progress(state, origin), notes: [] }

  // Another tab's attempt is still running: show this tab's own result first.
  const elsewhere = state.recovery && state.recoveryElsewhere && state.phase === 'done' && state.outcome !== 'ambiguous'
  if (state.recovery && !elsewhere) {
    const notice = recoveryNotice(state, origin)
    // Keep the failure that led here visible above the recovery guidance.
    if (state.phase === 'done' && state.outcome !== 'ambiguous' && OUTCOMES[state.code] && state.code !== 'recovery-required') {
      notice.notes.unshift(OUTCOMES[state.code][1])
    }
    return notice
  }

  if (state.recoveryResult && RECOVERY_RESULTS[state.recoveryResult]) {
    const [severity, text] = RECOVERY_RESULTS[state.recoveryResult]
    return { severity, protocolLabel: null, text: text(quoted(state.recoveryResultName)), notes: [] }
  }

  if (state.phase === 'idle') return null
  const notes = state.tokenRevoked ? ['The unused token created for this attempt was revoked.'] : []
  if (elsewhere && state.code !== 'other-tab') notes.push('Extension pairing is also running in another tab of this dashboard.')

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
  const [severity, text] = OUTCOMES[state.code] || OUTCOMES.error
  return { severity, protocolLabel, text, notes }
}
