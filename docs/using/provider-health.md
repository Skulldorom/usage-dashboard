# Provider health & errors

## The status dot

Every provider card has one dot beside the provider's name. It says how far the
usage on the card can be trusted, not how much of a quota is used.

| Dot | Meaning |
| --- | --- |
| Green, pulsing | Every reported reading is current. |
| Green, still | Nothing is wrong, but no new reading is arriving. Only the Claude Code collector, for example while it is idle. |
| Yellow | A usable reading remains, but something is stale, partial, uncertain, or failing; or every window has reset and only its last known value is shown (**Awaiting refresh**). |
| Red | No usable reading remains, or none has arrived yet, or a source problem prevents a new one. |

Hover over the dot, focus it with the keyboard, or tap it for the source, the last
successful update, failures, affected quota windows, and what to do. A tap or click
keeps the details open until you tap again, tap elsewhere, or press Escape. The dot
does not pulse when your system asks for reduced motion.

- A provider at 0% or 100% can be green. Usage limits have their own alerts.
- A successful import or a heartbeat is not a new reading. T3 Code readings age from
  the time T3 Code measured them, and Claude Code quota from when it last changed.
- With the collector, an idle Claude Code is normal, so its dot stays green but stops pulsing (**Idle**, or
  **Unchanged** when Claude Code did report). The details list the collector, the last
  Claude Code report, and the last quota change separately. It turns yellow when
  quota has not changed for 6 hours, a window resets, or the collector goes offline.
- A window that the provider reports without its usage is missing, and makes the dot
  yellow (**Incomplete**). This includes a window that T3 Code, or the collector,
  lists without a value; only a reported reset time or status makes a window reset. A window that the provider does not report at all is taken as
  not part of your plan, because nothing tells the two apart.
- A quota window that has reset keeps its last known percentage and bar until a new
  reading arrives, for every source. They are dimmed and labelled **Last known ·
  Awaiting refresh**, with no reset time or pace, because they describe the window
  that ended: they never raise alerts, count in summaries, feed pacing, or make the
  card live. A window with no earlier value reads **Unavailable**; a 0% or 100%
  reading is a value. When every reported window has reset and a new reading is
  simply due, the dot is yellow (**Awaiting refresh**). It stays red when a window
  is missing, the answer was partial, a direct reading is overdue, the refresh is
  failing, the source is offline, paused or disabled, or something needs you. A T3
  Code binding shows a last known value only while its state establishes the bound
  account (not when it changed, is unconfirmed, disconnected, or reports no known state). An
  alert for such a window is listed as last known and no longer highlights the card.
- Problems that need you, such as a rejected credential or a changed account, also
  stay visible on the card.

An open page re-reads stored usage every minute while it is visible, and ages what it
shows in between: a window, its alert, and the dot change at the moment it resets. This
never contacts a provider. On **Usage**, quota windows follow the same readings; the
other figures keep the state they had when the range was loaded.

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
