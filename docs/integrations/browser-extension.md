# Browser Extension

The Usage Dashboard browser extension is a Manifest V3 companion that puts
provider usage in your toolbar. It talks only to your own self-hosted instance.

- **Status**: [Chrome & Brave](/extension/chrome) are live in the Chrome Web
  Store. Firefox, Edge, Opera, and Safari builds are on the roadmap.
- **Getting started**: see the [extension guide](/extension/).
- **Privacy**: the extension stores data locally and sends it only to your own
  instance - see the [privacy policy](/extension-privacy).

## One-click setup

Before using one-click setup, copy the dashboard URL from **Settings →
Integrations → Browser extension** and paste it into the extension Options page.
That saved URL tells the extension which self-hosted instance may configure it.

A signed-in dashboard page can then hand off a connection to the extension through
a minimal, write-only external API:

- `usage-dashboard:ping` - check protocol compatibility before creating credentials.
- `usage-dashboard:configure` - send a bearer token for the page's own origin.

The extension derives the dashboard URL from the sending page's browser-provided
origin and never trusts a URL supplied in the message body.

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

- Every quota bar shows remaining capacity, as on the dashboard. Windows that
  have reset, are missing, or were not reported show no bar; stale values are
  marked as last known.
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

No new endpoint, field or permission is needed. For each quota window:

| Input | Source |
| --- | --- |
| used / remaining % | The window's `<key>_used_percent` and/or `<key>_remaining_percent` metric |
| reset | `<key>_reset_at`, or the collector/T3 window's `resets_at` |
| reported length | Direct Codex: `raw.quota_windows[<key>].window_seconds`. T3 Code: `raw.t3_code.windows[<key>].window_seconds`. Both optional; older servers send neither |
| freshness | The window's own state as derived for the health dot: `current` only when the window is current (`current`, collector `recently_changed` or `last_known`) and, for direct providers, `health.status` is `healthy` with a future `fresh_until` and no failure. Collectors that are offline or revoked are `stale` |
| conflict | The collector window's `conflict` |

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

`computeQuotaPace(input, now)` with `now` in milliseconds:

1. `unlimited` → unavailable. Freshness other than `current` → unavailable
   (`expired`, `missing`, `stale` or `malformed`). `conflict` → unavailable.
2. used = reported used, else 100 − remaining. remaining = 0 when used ≥ 100, else
   the reported remaining, else 100 − used. Non-numbers, negative used, remaining
   outside 0–100, or (with used ≤ 100) used + remaining off 100 by more than 1
   → unavailable. Used above 100 is kept as `overagePercent`.
3. A reset at or before `now` → `expired`. Otherwise used ≥ 100 → `limit_reached`,
   even when the reset is missing or unreadable. An explicit `inactive` window with
   0 used → `not_started`.
4. Unreadable reset → `invalid_reset`; no reset → `no_reset`; no length → `unknown_duration`.
   Time to reset beyond the length plus max(60 s, 1% of the length) →
   `inconsistent_window`.
5. elapsed% = 100 × clamp((length − time to reset) ÷ length, 0, 1);
   expectedRemaining% = 100 − elapsed%; delta = used − elapsed% (all rounded to 6 decimals).
6. delta < −5 → `under_pace`; −5 ≤ delta ≤ 5 → `on_pace`; 5 < delta ≤ 20 →
   `ahead_of_pace`; delta > 20 → `far_ahead_of_pace`.
7. headroom = max(0, elapsed% − used); sustainable %/hour = remaining ÷ hours to reset.
8. `estimate` (kind `linear_window_average`) only when used > 0 and at least
   max(10 min, 5% of the length) has passed: rate = used ÷ elapsed time;
   `exhaustsAt` = now + remaining ÷ rate when that is before the reset, otherwise
   null with `beforeReset: false`.

The result never contains NaN or infinities. Unavailable results carry a
`reason` and null figures; show the last known bar without a marker. ISO
date-times without a zone, with `T` or a space, are read as UTC.

### Display rules

The marker sits at `expectedRemainingPercent` from the left of a bar filled by
remaining capacity. Show it only for the four timed states. Show the reset
countdown whenever the reset is known, even with pacing off. Label estimates as
estimates. Recompute on the popup's own clock; never request a refresh to
update pace. Provider accents come from `frontend/src/lib/providerTheme.js`,
keyed by canonical provider, never by source, with light and dark values. The
two display preferences (provider colours, pacing) are independent.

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
