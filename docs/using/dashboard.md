# Dashboard

The Dashboard is the current-state view. Each card represents one configured
provider connection and shows its latest successful reading.

## Reading a provider card

A card can contain a balance, usage total, one or more quota windows, and a summary.
The dot beside the name shows whether the reading is live; hover over it or tap it for
the last update and other details. See [the status dot](./provider-health.md#the-status-dot). Providers expose different metrics, so cards are not
expected to look identical.

Quota-based providers show each independent window separately. For example,
OpenAI Codex can show **Session** and **Weekly**, while OpenCode Go can show
**Session**, **Weekly**, and **Monthly**. A missing window is omitted; it is not
shown as 0%.

Each quota window has a bar filled by what remains, in the provider's colour, with
the used part striped. Where the window length and reset are known, a marker shows
where the bar would end if usage were spread evenly, with the pace, reset countdown
and planning details below it. See [Pacing](./quotas.md#pacing). Colours follow
the provider, not how its usage arrives: Claude Code looks the same from the
collector, a direct connection or T3 Code. Health dots, alert borders and warning
colours are unchanged. **Settings → Display** turns provider colours and pacing
off separately and switches between light, dark and system appearance.

Provider cards use the canonical provider name, such as **OpenAI Codex**. A
configuration label is added when multiple connections of the same provider
must be distinguished, such as **OpenAI Codex - work** and
**OpenAI Codex - personal**.

## Visibility and ordering

The Dashboard follows the order and **UI** visibility configured under
**Settings → Connected providers**. UI visibility only controls the main
Dashboard. The separate **API** switch controls polling and API/Homepage output.

## Warnings

A warning on a card means that a configured threshold was crossed or that a
connection needs you to change something. Problems that may clear by themselves only
change the status dot. A failed refresh does not overwrite the last successful reading with
zero. See [Provider health & errors](./provider-health.md) to distinguish stale
last-known-good data from a provider with no usable result.

For historical analysis, open [Usage & analytics](./usage-and-analytics.md).
