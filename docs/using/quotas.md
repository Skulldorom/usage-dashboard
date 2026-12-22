# Understanding quotas

A quota window is an allowance measured over a provider-defined period. Several
windows may apply to the same request at once, so Usage Dashboard displays them
independently and never adds their percentages.

| Provider | Windows shown when reported |
| --- | --- |
| OpenAI Codex | Session (5-hour) and weekly; code-review session/weekly metrics may also be present |
| Claude Code | 5-hour and weekly; each can be unavailable on its own |
| MiniMax Token Plan | 5-hour and weekly |
| OpenCode Go | Session/5-hour, weekly, and monthly |
| Firecrawl | Billing-period credits and utilization |
| OpenRouter | Credit remaining plus daily, weekly, and monthly usage |

## Remaining and consumed

Providers may report either side of the same quota:

- **Remaining %** is capacity still available.
- **Consumed %** or **capacity used %** is the portion already used.

The dashboard normalizes supported remaining metrics to consumed capacity for
comparison. A provider value of 64% remaining corresponds to 36% consumed. It
does not rewrite the provider's raw metric.

Quota progress bars always show **remaining** capacity, whichever side the
provider reports: a full bar means the whole allowance is left and an empty bar
means none is. 22% used fills 78% of the bar; 2% remaining fills 2%. Usage over
the limit is an empty bar. The dashboard, Homepage dynamic list, and browser
extension show whole percentages as **X% left**, with overage and conflicting
readings called out when reported. Alert thresholds and historical consumption
charts still use the underlying usage figures.

## Reset times and overlapping windows

Each window has its own reset time. Using the session allowance does not imply
that the weekly allowance resets. When a reset timestamp is unavailable, the
window remains useful but no reset is invented. A detected rollover is treated
as a reset rather than negative consumption.

## Capacity, overage, and pace

- **Capacity %** is the normalized percent consumed in one window.
- **Overage** is the amount above 100% when a provider permits or reports usage
  beyond the nominal allowance.
- **Pacing** (below) compares the share used with the share of the window that has
  passed. It is a linear budget, worked out in the browser from the latest reading.
- **Pace ratio** in the analytics API compares the historical burn rate with the
  rate the remaining quota can sustain. It is a different, history-based measure
  and is not what the dashboard's pacing indicators show.
- **Burn/forecast** is available through the analytics API and projects from
  observed history to the window reset. It is unavailable when there is
  insufficient history or no meaningful reset window; the active Usage page
  does not currently render this advanced forecast.

## Pacing

On quota windows with a known length and reset time, the bar carries a vertical
**marker** at the share that would remain now if the allowance were used evenly
across the window. The filled part of the bar is what actually remains and the
striped part is what is used. A fill that ends to the right of the marker is
under budget; one that ends to the left is ahead of it.

For each window, separately:

- used = 100 − remaining
- elapsed = 100 × time since the window started ÷ window length
- expected remaining (the marker) = 100 × time until reset ÷ window length
- difference = used − elapsed, in percentage points (pp)

| Status | When |
| --- | --- |
| Under pace | More than 5 pp below budget |
| On pace | Within 5 pp of budget, both ends included |
| Ahead of pace | More than 5 pp and up to 20 pp above budget |
| Far ahead of pace | More than 20 pp above budget |
| Limit reached | Nothing remains in a current window. This takes precedence |
| Not started | The provider says the window has not begun. No supported provider reports this yet |
| Pace unavailable | Not enough reliable data, as listed below |

Below the bar the card shows the reset countdown and the status, plus:

- **Budget headroom**: about how many pp can be used now while staying on budget.
- **Even pace**: about the rate (per hour, or per day when the reset is more than
  two days away) that uses the rest evenly until the reset.

- **Est. empty** / **Est. lasts to reset**: an *estimate* from this window's own
  average rate from its start up to the latest reading. It is labelled as an
  estimate everywhere, and it is neither a provider reading nor the analytics
  forecast.

Budget headroom and even pace are calculated from the clock and the reading, not
reported by the provider, so they are shown with "≈".

The budget pace is clock-based: it compares the latest reading with the time
passed now. The estimate is a rate, and it is measured at the reading, not at the
page's clock, so a reading that is not renewed never looks like slower use. There
is no estimate:

- until at least 10 minutes and 5% of the window had passed at the reading;
- when nothing has been used;
- when the reading is older than 30 minutes or 10% of the window, whichever is
  longer. The budget pace stays, labelled **Reading 45m old**, or for the Claude
  Code collector **Last changed 1h 30m ago**. The collector only reports when a
  value changes, and use on other devices shows up after the next report;
- when, at that rate, the allowance would already be gone, which shows the rate
  has changed;
- when the source does not say when the reading was measured.

The hover or focus tooltip on each bar explains the marker and every figure.

### When there is no pace

Pacing never guesses. A window shows **Pace unavailable** (and keeps its bar and
last-known value) when:

- the reading is stale, the last refresh failed, the provider's freshness deadline
  has passed, or a T3 Code or collector window is out of date;
- the provider is disabled, so no new reading arrives;
- the T3 Code connection or binding is offline, paused, unconfirmed, failed or
  bound to a changed account, or the collector is offline, revoked or its newest
  report was rejected;
- the reported usage is out of range, for example below 0% (Codex values the
  dashboard clamps for its metrics are checked as Codex sent them);
- the window has reset, is missing, or was not reported;
- reports conflict (collector sessions disagree, or used and remaining do not add
  up to 100% within one point, or within one point of 0% remaining when over the
  limit);
- the reset time is missing or unreadable, or lies further away than the window is long;
- the window length is unknown.

Each window is judged on its own: a window that has reset or gone stale does
not stop a current sibling from being paced.

Windows of providers that are never paced (see the table below) show their bar and
countdown with no pace status at all.

Window lengths come only from:

| Provider | Length |
| --- | --- |
| Claude Code (collector, T3 Code) | Fixed by Anthropic's API: `five_hour` 5 hours, `seven_day` and `seven_day_<model>` 7 days |
| OpenAI Codex, direct | `limit_window_seconds` reported by Codex for each window. Plans differ, so it is never assumed |
| OpenAI Codex via T3 Code | `windowDurationMins` reported by T3 Code. T3 Code fills this in from the plan when Codex omits it, and the tooltip says the length comes from T3 Code |
| OpenCode Go, MiniMax | None: their 5-hour limits are rolling windows, and no length is reported for the others |

Balances, pay-as-you-go spend, unlimited plans and other plain metrics have no
time-based pace. Countdowns, markers and statuses update on the page's own clock
while it is open. They make no extra request to the server or any provider.

Turn provider colours or pacing indicators off, and choose light, dark or system
appearance, under **Settings → Display**. These preferences are stored in the
browser.

## Missing windows

Providers and plans do not always return every possible window. Missing means
not observed, not zero. The Dashboard homepage summary includes only the windows
present in the latest provider response.
