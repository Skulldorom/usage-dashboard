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

## Requirements

| | |
| --- | --- |
| Plan | Claude Pro, Max, or Ultra, signed in through Claude Code. API-key, Bedrock, and Vertex sessions do not report these limits. |
| Claude Code | 2.1.80 or later. 2.1.243 or later is better: earlier releases could keep showing an idle percentage after its window had reset. |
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

## What you see

| Metric | Meaning |
| --- | --- |
| `five_hour_used_percent`, `weekly_used_percent` | Exactly what Claude Code reported |
| `five_hour_remaining_percent`, `weekly_remaining_percent` | 100 minus used |
| `five_hour_reset_at`, `weekly_reset_at` | When that window resets |

The two windows are independent. If Claude Code reports only one, the other is
shown as **Unavailable**, never as 0% or 100%. No plan name, model-specific
limit, token count, or monetary value is inferred.

## Status

| Status | Meaning | What to do |
| --- | --- | --- |
| Waiting for the collector | Nothing has connected with the current credential | Finish the collector setup |
| Connected, waiting for first quota | The collector works, but Claude Code has not reported quota | Use Claude Code interactively |
| Receiving quota | Quota changed within the last 30 minutes | — |
| Last known | No change for more than 30 minutes | Normal when idle |
| Stale | No change for more than 6 hours | Use elsewhere may be missing |
| Window reset | The last reported window is over | New values arrive with the next response |
| Collector offline | No heartbeat for 15 minutes | Check the sender service |
| Disconnected | The credential was revoked | Generate a new one |
| Quota data not usable | The CLI reported an unexpected format | Check for a collector update |

## Freshness

Claude Code does not say **when** a percentage was measured, and it can repeat a
cached value. The dashboard therefore keeps these times apart:

- **Collector last seen**: the background sender is alive. Says nothing about quota.
- **Last Claude Code report**: the status line ran. The values may be cached.
- **Quota last changed**: a number actually moved. Only this counts as fresh.

Several open sessions can each hold a different cached value. Within one window
usage only goes up, so a lower value is treated as an old cache and ignored. If
Anthropic lowers your usage within a window, the dashboard shows it from the next
window on. To start over at once, for example after switching account or plan, use
**Forget current quota** on the collector screen.

**Refresh** shows the latest delivered snapshot again. It does not contact
Anthropic, and there is no way to fetch a newer value without using Claude Code.

## History, alerts, and billing

- A history point is written when a new window starts, when usage moves by at
  least one percentage point, or when it reaches 100%. Polling, repeated
  callbacks, and heartbeats add none. Gaps stay gaps.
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
