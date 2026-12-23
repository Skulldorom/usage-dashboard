# Claude Code

Shows how much of your Claude subscription's **5-hour** and **weekly** allowance
is left, as reported by your own Claude Code installation.

A small [collector](/configuration/claude-code-collector) on the machine where
you use Claude Code reads two percentages and two reset times from the
documented status line and delivers them to your dashboard. Usage Dashboard
never receives a Claude login, token, or Anthropic key, and refuses to store one.

::: warning What this is not
The values are **snapshots reported by the Claude Code CLI**, not an
independently authenticated Claude usage API. They change only when you use
Claude Code. This integration is not made, reviewed, or endorsed by Anthropic.
:::

It is separate from the [Anthropic / Claude](/providers/anthropic) provider,
which reads organization API usage and cost with an Admin key. Neither adds to
the other.

[T3 Code](/integrations/t3-code) can also supply existing quota readings for this
provider, including model-specific weekly allowances and
[reset credits](/integrations/t3-code#reset-credits) when available. The
requirements below apply to the standalone collector.

## Requirements

| | |
| --- | --- |
| Plan | Claude Pro, Max, or Ultra, signed in through Claude Code. API-key, Bedrock, and Vertex sessions do not report these limits. |
| Claude Code | 2.1.80 or later. 2.1.243 or later is better: earlier releases could keep showing an idle percentage after its window had reset. |
| Sessions | Interactive Claude Code in a terminal. T3 Code, `claude -p`, and sessions hosted by the Agent SDK are **not verified**; do not rely on them to update quota. |
| Collector machine | Linux with Python 3.9 or later. No root access. |
| Dashboard | Reachable from that machine over HTTPS. |

## Set up

1. Open **Settings → Add provider** and choose **Claude Code**. There is no key
   field.
2. Keep **Subscription** billing and enter what you pay. The price is your own
   figure; it is never detected.
3. Save. The collector screen opens.
4. Select **Generate credential** and copy it. It is shown once.
5. Follow the commands on that screen on your Claude Code machine. Details are in
   the [collector guide](/configuration/claude-code-collector).
6. Use Claude Code normally. Quota appears after the next response.

Reopen the screen at any time with the key button on the provider row. Use one
provider entry per Claude account: two accounts feeding the same entry would mix.
If you change account, follow [switch account](#switch-account-or-start-over).

## What you see

| Metric | Meaning |
| --- | --- |
| `five_hour_used_percent`, `weekly_used_percent` | Exactly what Claude Code reported |
| `five_hour_remaining_percent`, `weekly_remaining_percent` | 100 minus used |
| `five_hour_reset_at`, `weekly_reset_at` | When that window resets |

The two windows are independent. If Claude Code reports only one, the other is
shown as **Unavailable**, never as 0% or 100%. No plan name, model-specific
limit, token count, or monetary value is inferred.
The status line carries no reset credits, so the collector never shows them.

## Status

| Status | Meaning | What to do |
| --- | --- | --- |
| Waiting for the collector | Nothing has connected with the current credential | Finish the collector setup |
| Connected, waiting for quota | The collector works, but there is no quota yet | Use Claude Code; after **Forget current quota**, open a new session |
| Quota changed recently | Every reported window changed within 30 minutes | — |
| No recent quota change | At least one window has not changed for 30 minutes | Nothing; this is normal when idle and does not turn the dot yellow |
| One window is out of date | One window is stale or has reset, the other is not | Read the note under each window |
| Stale | No change for more than 6 hours | Use elsewhere may be missing |
| Window reset | The last reported windows are over; their last known values stay visible, dimmed | New values arrive with the next response |
| Incomplete | The newest report contained a value that could not be used; the older value is shown | Check for a collector update if it stays |
| Uncertain | Claude Code reported conflicting values | See [conflicting readings](#conflicting-readings) |
| Collector offline | No heartbeat for 15 minutes | Check the sender service |
| Disconnected | The credential was revoked | Generate a new one |
| Quota data not usable | The CLI reported an unexpected format | Check for a collector update |

## Freshness

Claude Code does not say **when** a percentage was measured, and it can repeat a
cached value. The dashboard therefore keeps these times apart:

- **Collector last seen**: the background sender is alive. Says nothing about quota.
- **Last Claude Code report**: the status line ran. The values may be cached.
- **Quota last changed**, per window: that number actually moved. Only this
  counts towards a window's age.

Each window ages on its own. A moving 5-hour value does not make an unchanged
weekly value look current, and a repeated identical value never renews either.
A recently changed value is still a report from the CLI, not proof of the value
Anthropic holds now.

The status dot follows these times. It pulses while every window changed within 30
minutes. After that it stays green without pulsing: **Idle** when Claude Code has not
reported for 30 minutes, **Unchanged** when it has. Neither is a warning, and neither
claims that the value is current: use on other devices only shows up after the next
Claude Code response here. After 6 hours without a change that becomes likely enough
to turn the dot yellow.

**Refresh** shows the latest delivered snapshot again. It does not contact
Anthropic, and there is no way to fetch a newer value without using Claude Code.

## Conflicting readings

Several open sessions can each hold a different cached value, and the order in
which they report proves nothing. Within one window:

- The **highest** reading is shown.
- A lower reading captured later is stored as a conflict. It may be an old cache
  or a real downward correction by Anthropic; the two cannot be told apart. The
  window is marked **Uncertain** and the card names the other value.
- A lower reading captured earlier or in the same second is ignored.
- Percentages, alerts, and history do not change, so a conflict can neither
  report a recovery nor repeat an alert.

The mark clears when a higher value arrives, when the next window starts, or when
you start over as described below. Because the collector does not repeat every
identical reading at once, a correction can take up to 15 minutes to show up as a
conflict.

## Switch account or start over

Use this after switching Claude account or plan, or to accept a lower value.
Follow the order:

1. Close **every** Claude Code session on **every** machine connected to this
   provider.
2. On the collector screen, select **Forget current quota**.
3. On **every** connected machine, run `python3 claude_code_collector.py sync`.
   Wait until it says **Synchronized** and shows the time of this reset.
4. Open Claude Code. If you are switching account, sign in to it before you send
   a prompt.

The dashboard starts a new usage generation in step 2. Readings from before it,
including queued and delayed ones, are refused. In step 3 each collector clears
its queue, and from then on it records only Claude Code processes started after
the reset.

The background sender also notices a reset by itself, normally within a minute
but later if it is offline. If you open Claude Code before that, its first
readings are refused and quota appears only after a later response; a session
opened in the same moment can be ignored until you reopen it. If `sync` reports an
error, do not open Claude Code yet.

::: warning Signing in to another account inside an open session is not enough
Usage Dashboard does not look at which account is signed in, so it cannot detect
a switch by itself. A session that was already open may still hold the previous
account's values and is ignored after a reset until you close it. If you reset
first and the new session still uses the old account, that account's values are
recorded; repeat the steps.
:::

Earlier history stays, in its own generation. Generating or revoking a credential
does not start a new generation.

## History, alerts, and billing

- A history point is written when a new window starts, when usage moves by at
  least one percentage point, or when it reaches 100%. Polling, repeated
  callbacks, heartbeats, and conflicting readings add none. A point covers only
  the window that moved. Gaps stay gaps.
- [Alert thresholds](/configuration/connected-providers) are available for used
  and remaining percentages of both windows. Windows that are missing or have
  reset do not trigger alerts; the rule applies again in the next window.
- Your subscription price feeds [cost and value](/using/cost-and-value) like any
  other subscription. Percentages are never converted to money.

## Why a status line

Anthropic's [legal and compliance page](https://code.claude.com/docs/en/legal-and-compliance)
does not permit third-party developers to offer Claude.ai login, or to collect,
store, or intermediate Claude.ai credentials. The
[status line](https://code.claude.com/docs/en/statusline) is a documented local
extension point that already receives `rate_limits`, so no credential has to
leave Claude Code. This is the project's reading of public documents, not an
approval from Anthropic. Check the current terms for your own situation.

## Known limitations

- Linux only for now.
- The documentation describes the status line for interactive sessions. Whether it
  runs for `claude -p` or Agent SDK sessions is not documented, so do not rely on
  them to update quota.
- Usage on claude.ai, mobile, or another machine becomes visible only after the
  next response in a monitored Claude Code session.
- `spend_limit` data from an organization's gateway is not collected.
