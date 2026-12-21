# Provider health & errors

## The status dot

Every provider card has one dot beside the provider's name. It says how far the
usage on the card can be trusted, not how much of a quota is used.

| Dot | Meaning |
| --- | --- |
| Green, pulsing | Every reported reading is current. |
| Yellow | A usable reading remains, but something is stale, partial, uncertain, or failing. |
| Red | No usable reading remains, or none has arrived yet. |

Hover over the dot, focus it with the keyboard, or tap it for the source, the last
successful update, failures, affected quota windows, and what to do. A tap or click
keeps the details open until you tap again, tap elsewhere, or press Escape. The dot
does not pulse when your system asks for reduced motion.

- A provider at 0% or 100% can be green. Usage limits have their own alerts.
- A successful import or a heartbeat is not a new reading. T3 Code readings age from
  the time T3 Code measured them, and Claude Code quota from when it last changed.
  Claude Code is therefore often yellow (**Last known quota**) while it is idle.
- A quota window that has reset loses its value until a new reading arrives, for
  every source. When all windows have reset, the dot is red. An alert for such a
  window is listed as last known.
- Problems that need you, such as a rejected credential or a changed account, also
  stay visible on the card.

An open page re-reads stored usage every minute while it is visible, and ages what it
shows in between. This never contacts a provider.

## Health states

The API and **Settings** describe the connection with a health state, derived from
collection attempts and the age of the last success.

| State | Meaning | Display behavior |
| --- | --- | --- |
| Healthy | The latest refresh succeeded recently. | Current data is shown. |
| Stale | The latest refresh failed, or no refresh has succeeded in the expected time. | The saved value remains visible and is marked stale. |
| Error | The provider cannot be queried and no sufficiently recent usable value exists. | Error guidance is shown; no zero is invented. |
| Never connected | No refresh has ever succeeded. | Setup/retry guidance is shown. |

Staleness follows the configured polling interval: approximately two missed
expected refreshes, and at least five minutes, rather than one universal duration. It also applies when
nothing failed, for example while polling is off. A failed refresh does
not create a zero analytics observation or erase successful history.

Claude Code is push-fed, so nothing is polled and nothing can fail to refresh.
Its state comes from the collector's heartbeat and from when quota last changed;
see [Claude Code status](/providers/claude-code#status).

## Error details and retry

**Settings → Connected providers** shows a warning below affected connections,
including a safe action, HTTP status and collection stage when available, last
attempt, and last successful sync. Use **Retry** to poll that connection again.
Authentication failures normally require replacing or reauthorizing the
credential; network and rate-limit failures may succeed after the cause clears.

Provider errors are sanitized before storage/API display. Credentials, request
headers, query secrets, response bodies, and credential-like text are redacted.

## Common cases

- **No usage:** confirm API is enabled, the credential has the required scope,
  then retry. Some providers expose balances or quotas rather than token usage.
- **Usage but no cost:** usage access does not imply historical billing access.
  Configure billing and inspect pricing coverage/Hermes mappings.
- **Stale data:** check provider reachability, rate limits, and polling status;
  the displayed reading is last-known-good.
- **Partial pricing:** map the provider/model correctly and inspect unknown
  models or missing token classes.
- **Hermes not attributed:** sync the source, widen the selected range, and fix
  unmapped aliases under **Settings → Data sources**.

See [Troubleshooting](/troubleshooting) for provider-specific checks.
