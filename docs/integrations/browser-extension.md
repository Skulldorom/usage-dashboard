# Browser Extension

The Usage Dashboard browser extension is a Manifest V3 companion that puts
provider usage in your toolbar. It talks only to your own self-hosted instance.

- **Status**: [Chrome & Brave](/extension/chrome) are live in the Chrome Web
  Store. Firefox, Edge, Opera, and Safari builds are on the roadmap.
- **Getting started**: see the [extension guide](/extension/).
- **Privacy**: the extension stores data locally and sends it only to your own
  instance - see the [privacy policy](/extension-privacy).

## Connecting the extension

**Settings → Integrations → Browser extension** connects the extension with a
dedicated [API token](/configuration/api-tokens) that has only the scopes the
extension uses: `usage:read` and `poll:write`. The dashboard supports two
protocols and always prefers the secure one.

### Secure pairing (protocol v2)

Extension versions with secure pairing only accept a connection that you start
and confirm in the extension:

1. In the extension, open **Options → Pair from dashboard**, enter the dashboard
   URL shown in Settings (exactly, including any port) and choose **Enable
   pairing**. Keep that tab open.
2. Return to the dashboard within two minutes and choose **Connect extension**.
3. Switch to the extension's **Connect Usage Dashboard** tab and confirm. When it
   replaces an existing connection, the tab shows both addresses. The browser asks
   for access to the dashboard the first time.

The dashboard opens a messaging port bound to its own tab and asks the extension
for a single-use challenge. It creates the token only after it gets that
challenge, and sends it once, on the same port. The extension checks the token
with read-only `GET /api/v1/usage` and `GET /api/v1/poll/status` requests (no
provider poll) before saving it, then confirms the save.

### Legacy pairing (protocol v1)

Extension 1.4.2 and earlier have no **Pair from dashboard** option. With them,
first save the dashboard URL in the extension **Options** and allow access when
the browser asks. **Connect extension** then sends the token directly, without a
confirmation step in the extension. The dashboard
labels this **Legacy pairing**. Update the extension to use secure pairing.
Legacy pairing is used only when the extension explicitly identifies itself as a
v1 extension that supports it. An extension that supports secure pairing, or
gives an unclear answer, is never sent legacy setup messages. If the extension
is connected to another dashboard, the dashboard asks before replacing it. The
legacy extension refreshes usage immediately after saving the token, which may
poll providers when its automatic polling is on.

### Results and the new token

Each attempt creates one token named after the extension preset plus a unique
suffix, such as `Chrome / Brave extension · pairing K7Q2M9`, so you can recognize
it under **API tokens**.

| Result | What happens to the new token |
| --- | --- |
| Connected | Kept. The extension confirmed that it saved the token. |
| Declined, cancelled, expired, verification failed, or not enabled | The extension did not save it, so the dashboard revokes it. If revoking fails, Settings keeps offering **Retry revocation** or **Leave it under API tokens**. |
| No confirmation (timeout, extension restart, connection closed, **Stop waiting**) | Kept, because the extension may have saved it. See [Unconfirmed tokens](#unconfirmed-tokens). |
| Token creation interrupted (server error, gateway timeout, lost response) | The dashboard cannot tell whether the token exists. It was never sent to the extension, so **Find and revoke** looks it up by its name and revokes it. |

Until an unconfirmed, unrevoked or interrupted token is resolved, Settings shows
it in every tab of the dashboard, including after a reload or a browser restart,
and **Connect extension** stays disabled. The browser keeps only the attempt's
token ID, its name, and a timestamp from the dashboard; never the token itself. The
dashboard acts on a recorded token only while it still has the attempt's name.

Pairing needs site storage (`localStorage`) for this record. If the browser
cannot save it, because storage is blocked, full or disabled, Settings stops before
creating a token; use **Manual setup** instead. The token is also never sent
unless the record saying so was saved. If a later update cannot be saved,
Settings warns that the latest state is shown only in that tab. Reloads and
other tabs then see the earlier, more cautious state of the same token.

The dashboard never revokes or changes any other token, including the one a
previous connection uses. Revoke an old token under **API tokens** when you no
longer need it. Pairing and recovery run one at a time across all tabs of the
dashboard. While another tab is pairing, the others show that it is running and
offer no recovery actions until it finishes. Browsers provide this coordination
(Web Locks) only on HTTPS or `localhost`.

On a plain-HTTP address, such as a LAN IP, pairing still works, but tabs cannot
reliably stop each other. If you choose **Connect extension** in two tabs at the
same moment, both may create a token. Each attempt keeps its own record, so
neither can overwrite or remove the other's, and every token that needs a
decision is shown in turn. While an attempt runs, its tab refreshes its record
every 15 seconds, and other tabs offer no actions for it. If that tab closes
or crashes mid-attempt, other tabs offer recovery about a minute later.

The same happens when the browser suspends the attempt's tab, for example a
background tab or a sleeping laptop. Before it saves anything or sends the token,
a resumed attempt checks whether another tab has since revoked, resolved or
updated its token's record. If so, it stops and leaves that record alone. A token
the extension does not hold (never sent, or rejected) is revoked, even if the
other tab chose to leave it under API tokens. One that was sent stays as the
other tab recorded it. Revoking from another tab marks the record first, so an
attempt that resumes while the revocation is in progress also stops, and other
tabs offer no actions on that token until the revocation finishes (or for about
a minute, if that tab closes meanwhile).

Tabs see each other's updates only after the browser shares them, usually within
milliseconds. An attempt that resumes in that moment can still send a token that
another tab is revoking. The dashboard then refuses the extension's requests until
you pair it again with **Connect extension**. Tokens that may already be with the
extension are revoked only when you choose to.

Every recovery action applies only to the token it was shown for. If another tab
resolved or changed that token first, the action does nothing and Settings
shows the current state.

HTTPS remains the recommended setup: plain HTTP sends the token and your admin
session unencrypted over the network. Diagnostics
never include token values, prefixes, challenges, server error details or raw
extension messages.

#### Unconfirmed tokens

The extension shows only the dashboard address, not which token it holds, so a
matching address does not prove that it uses the new token. This matters most
when the attempt replaced a connection to the same dashboard. To check, open the
extension popup, choose **Refresh**, wait for fresh data, then choose **Check
again** in Settings:

- If the token was used after pairing ended, that strongly suggests the extension
  saved it. Settings shows this and recommends **Keep token**. It is not proof: a
  request from the pairing attempt that was delayed in transit could also count.
  To reduce this, the dashboard notes the token's last use ten seconds after the
  attempt ends, longer than the extension allows for its own check of the token.
- If it has still not been used after the extension refreshed, the extension is
  probably not using it, and you can choose **Revoke token**.

When you are unsure, choose **Keep token**. Revoking a token the extension uses
disconnects the extension until you pair again.

**Manual setup** remains available for any extension version: create a token in
the dialog and paste it with the dashboard URL into the extension **Options**.

The protocol is defined by the extension's
[pairing protocol](https://github.com/Skulldorom/usage-dashboard-extension/blob/580294dbff56b27ebe8325a217845d8a62767e27/docs/pairing-protocol.md)
(pinned to the reviewed revision of extension PR #81; the extension repository
may require access, so this page summarizes the parts the dashboard relies on).
Its messages are `usage-dashboard:ping`, `usage-dashboard:authorize-origin` and
`usage-dashboard:configure`. The secure protocol sends them with
`protocolVersion: 2`, on a `usage-dashboard:pairing-v2` port. The extension
derives the dashboard address from the browser-reported sender. It never uses an
address supplied in a message.

## Claude Code

The extension needs no extra permission or token scope for
[Claude Code](/providers/claude-code). It receives the same `/usage` data as any
provider, including a status such as `stale`, `offline`, or `disconnected`.
Versions with Claude Code support show both windows, each with its own note when
it is stale, uncertain, reset, or not reported. Versions 1.2.5 and earlier show
only one metric: the 5-hour remaining percentage, or the weekly one when the
5-hour window is unavailable. The collector credential is never part of this data.

## What the popup shows

Versions after 1.2.6 interpret `/usage` the same way the dashboard does:

- Every quota bar shows remaining capacity, as on the dashboard. A window that
  has reset keeps its last known value and bar, dimmed and labelled **Last known ·
  Awaiting refresh**, and never counts toward alerts, the badge, sorting or pacing
  (versions with this change). Windows that are missing or were not reported, or
  reset without an earlier value, show no bar; stale values are marked as last known.
- Each provider has the dashboard's health dot (pulsing green live, steady green
  idle, yellow degraded, red unavailable) with the same status details, and a
  **Via T3 Code** badge for imported quota.
- Alerts follow the dashboard's current alerts: a window that resets or stops
  being current while the popup is open retires its alert, without a new request.
- Claude Code model allowances imported from T3 Code (`seven_day_*`) appear as
  separate windows.

The extension needs no new permissions for this and still reads only
`/usage`, `/poll/status`, and `/providers` with its existing token.

## Quota pacing contract

Version 1. The dashboard's pacing is defined by one dependency-free module,
`frontend/src/lib/quotaPacing.js`, and pinned by the shared cases in
`frontend/src/lib/quotaPacing.fixtures.json`. The extension can import the module
as-is from a dashboard checkout (as its parity suite does with
`providerHealth.js`) and must pass every fixture case. Wording lives separately
in `quotaPacingFormat.js`.

### Inputs from `/usage`

No new endpoint or permission is needed. The simplest way to get the inputs
right is to call `sectionPace` (or `quotaDisplay`) from
`frontend/src/lib/providerHealth.js`, which the parity suite already runs. For
each quota window:

| Input | Source |
| --- | --- |
| used / remaining % | The window's `<key>_used_percent` and `<key>_remaining_percent` metrics, both passed as reported, never clamped. Direct Codex only sends remaining, clamped to 0–100 for analytics. When it had to clamp, `raw.quota_windows[<key>].reported_used_percent` holds what Codex sent, and that is passed as used |
| reset | `<key>_reset_at`, or the collector/T3 window's `resets_at` |
| reported length | Direct Codex: `raw.quota_windows[<key>].window_seconds`. T3 Code: `raw.t3_code.windows[<key>].window_seconds`. Both optional; older servers send neither |
| observed | Direct: `health.last_success_at` (the poll). T3 Code: the window's `observed_at` (T3's `checkedAt`). Collector: the window's `last_changed_at`, because Claude Code does not say when Anthropic measured it |
| freshness | Each window on its own; see below |
| conflict | The collector window's `conflict`. Any non-null value is a conflict, even an incomplete one; its `used_percent` may be quoted only when it is a finite number of at least 0, and otherwise no figure is shown |

A window is `current` only when all of these hold:

- its own status is current: `current`, or collector `recently_changed` or `last_known`;
- the provider config is enabled (`config.is_enabled`), since no new reading arrives otherwise;
- for direct providers, `health.status` is `healthy` with a future `fresh_until`
  and no failure, because one poll covers every window;
- for T3 Code, the binding (`raw.t3_code.state`) is `current` or `partly_stale`.
  In every other state (offline, paused, unconfirmed, account changed, failed,
  unavailable, awaiting, disconnected) the server already marks each window
  stale, and a client must not rely on that alone;
- for the collector, it is not offline or revoked, its newest report was not
  rejected (`incomplete`), and its healthy `fresh_until` has not passed on an open
  page. Its overall `stale` health only sums up its windows. A window that reset
  or aged must not take a current sibling down with it.

`resolveWindowDuration({ provider, key, reportedSeconds })` gives the length:
fixed lengths are used for `claude_code` (`five_hour` 18000 s, `weekly` and
`seven_day_*` 604800 s); a reported length is used only for anchored providers
(`claude_code`, `codex`), between 1 s and 366 days, and must agree with a fixed one
within 60 s (otherwise `conflicting_duration`). An anchored window without a
usable length is `unknown_duration`. Every other provider's windows are
`not_paced`: show no pace status for them at all. Window names alone never give a
length. When a T3 Code connection supplied the length, the dashboard labels it
`durationSource: "t3_code"`, since T3 Code may have estimated it from the plan.

### Calculation

`computeQuotaPace(input, now)` with `now` in milliseconds; a `now` that is not a
finite time within ±8.64e15 ms gives `malformed`. Times may be
milliseconds or ISO 8601, read by the exported `parseTimestamp`:

- A date-time without a zone is UTC, with a `T` or a space between date and
  time; an explicit `Z` or `±hh:mm`, `±hhmm` or `±hh` offset is honoured. A date
  alone is midnight UTC. The result never depends on the viewer's time zone.
- Anything else is unreadable (`null`): other date formats, calendar dates that
  do not exist (30 February), hours past 23, and any time outside a JavaScript
  Date's range (±8.64e15 ms), numbers included. An unreadable reset is
  `invalid_reset`, an unreadable observation `malformed`; neither is ever taken
  as the epoch, as zero or as "now". A full window keeps `limit_reached` with
  `resetAt: null`.
- A window expires at its reset: at `now === resetAt` it is `expired`.

Use the same function wherever the extension compares a server time with the
clock (resets, `fresh_until`, countdowns), and format only the parsed value, so
that a time the browser cannot represent never reaches `Intl.DateTimeFormat`.
Local display stays local.


1. `unlimited` → unavailable. Freshness other than `current` → unavailable
   (`expired`, `missing`, `stale` or `malformed`). `conflict` → unavailable.
2. The shares are checked as reported, before any clamping. Non-numbers, used
   below 0 or remaining above 100 → `malformed`. Both given and disagreeing →
   `conflict`. They agree when used + remaining is within 1 of 100. Over the
   limit, remaining may also be written as 0. used = reported used, else
   100 − remaining, so a negative remaining alone is usage over the limit.
   remaining = 0 when used ≥ 100, else the reported remaining (at least 0), else
   100 − used. Used above 100 is kept as `overagePercent`. An unreadable
   `observedAt` → `malformed`; one slightly in the future is clock skew and
   counts as `now`. Omitted, the reading counts as observed at `now`.
3. A reset at or before `now` → `expired`. Otherwise used ≥ 100 → `limit_reached`,
   even when the reset is missing or unreadable. An explicit `inactive` window with
   0 used → `not_started`.
4. Unreadable reset → `invalid_reset`; no reset → `no_reset`; no length → `unknown_duration`.
   Time to reset beyond the length plus max(60 s, 1% of the length), or a
   reading observed before the window began (with the same tolerance) →
   `inconsistent_window`.
5. elapsed% = 100 × clamp((length − time to reset) ÷ length, 0, 1);
   expectedRemaining% = 100 − elapsed%; delta = used − elapsed% (all rounded to 6 decimals;
   a value too large to scale for rounding, above about 1e302, is kept as is).
6. delta < −5 → `under_pace`; −5 ≤ delta ≤ 5 → `on_pace`; 5 < delta ≤ 20 →
   `ahead_of_pace`; delta > 20 → `far_ahead_of_pace`.
7. headroom = max(0, elapsed% − used); sustainable %/hour = remaining ÷ hours to reset.
8. The budget pace (steps 5–7) compares the latest reading with the clock now.
   The `estimate` (kind `linear_window_average`, basis `reading`) is a rate, and
   is measured at the reading, so time passing without a new reading never lowers
   it. With elapsed-at-reading = length − (reset − observed):
   - used = 0 → none, `estimateReason: "no_usage"`;
   - elapsed-at-reading below max(10 min, 5% of the length) → none, `too_early`;
   - a reading older than max(30 min, 10% of the length) → none, `old_reading`,
     and `observationOld: true`. The budget pace stays, labelled with the age;
   - otherwise rate = used ÷ elapsed-at-reading, exhaustion = observed +
     remaining ÷ rate. If that is not after `now`, the rate has evidently changed:
     none, `projection_passed`. Otherwise `exhaustsAt` is that time when it is
     before the reset, else null with `beforeReset: false`.

   The dashboard also drops the estimate (`unknown_observation`) when a source
   gives no measurement time.

Besides the figures, a result carries `observedAt`, `observationAgeMs`,
`observationOld` (null when untimed), `estimate` and `estimateReason`.

The result never contains NaN or infinities. Unavailable results carry a
`reason` and null figures; show the last known bar without a marker. ISO
date-times without a zone, with `T` or a space, are read as UTC.

### Display rules

The marker sits at `expectedRemainingPercent` from the left of a bar filled by
remaining capacity. Show it only for the four timed states. Show the reset
countdown whenever the reset is known, even with pacing off. Label estimates as
estimates, and say how old the reading is when `observationOld` is true
("Reading 45m old", or for the collector "Last changed 1h 30m ago"). Recompute on the popup's own clock; never request a refresh to
update pace. Provider accents come from `frontend/src/lib/providerTheme.js`,
keyed by canonical provider, never by source, with light and dark values. The
two display preferences (provider colours, pacing) are independent.

### Reset credits

Reset credits are separate from the pacing contract. Both applications read
the count from `/usage`:

- T3 Code source (`raw.t3_code.reset_credits`): show `available` when present.
  `status: "stale"` means last known. Treat it as last known also once
  `fresh_until` or a non-null `expires_at` has passed.
- Direct Codex: the metric `reset_credits_available`, current only while the
  snapshot is healthy and fresh.
- Absent means unknown: show nothing, never 0. The collector never reports it.

Both provider headers show a pill with a reset arrow and text such as
`1 reset` or `0 resets`. Current positive counts use the purple accent, while
zero and last-known counts use neutral styling. Hovering the pill or reaching
it with Tab shows `Reset credits available: N` and adds `(last known)` for
stale readings. Escape dismisses the tooltip.

## Overriding extension IDs (dev/testing)

The frontend resolves browser extension IDs at runtime through
`/runtime-config.js`, so you can test unpacked/dev builds without rebuilding the
GHCR image. Set the matching variable in `.env` and restart the frontend:

```bash
EXTENSION_TARGET_CHROME_ID=<dev-extension-id>
```

Available variables: `EXTENSION_TARGET_CHROME_ID`, `EXTENSION_TARGET_EDGE_ID`,
`EXTENSION_TARGET_OPERA_ID`, `EXTENSION_TARGET_FIREFOX_ID`, and
`EXTENSION_TARGET_SAFARI_ID`. See
[environment variables](/configuration/environment).
