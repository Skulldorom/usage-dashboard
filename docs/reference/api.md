# API reference

All paths below are relative to `/api/v1`. Admin sessions are allowed; API token
requests need the scope noted by each group. The browser's session cookie only counts in
requests with the header `X-Usage-Dashboard-Client`: `web` for the cookie of plain HTTP,
`web-secure` for the one of HTTPS. See [Authentication](/configuration/authentication) for
sessions and scripted logins.

## Application metadata

`GET /auth/status` returns the existing setup/configuration flags plus `app_version`,
the actual running backend `APP_VERSION` (default `unknown`), and `authenticated`, which
tells whether the request has a valid admin session. It performs no external
release lookup. It remains public and does not change authentication behavior.
The browser uses this metadata to verify compatibility with its embedded build.
The former `GET /updates` route has been removed; release checks go directly to
GitHub from the browser. See [update notifications](/getting-started/updating#update-notifications).

## Current usage and providers

| Endpoint | Purpose | Scope |
| --- | --- | --- |
| `GET /providers` | Supported provider catalogue and capabilities | Public |
| `GET /configs` | Connection metadata | `configs:read` |
| `GET /configs/{id}/history` | Saved provider snapshots | `history:read` |
| `POST /configs/{id}/poll` | Poll one connection | `poll:write` |
| `POST /poll` | Poll all enabled connections | `poll:write` |
| `GET /poll/status` | Poll scheduler status | `poll:write` |
| `GET /usage` | Latest state, health, and last-known-good data | `usage:read` |
| `GET /homepage` | Flat Homepage Dashboard payload | allowed host or `usage:read` |

Configuration creation, update, ordering, deletion, credential testing, Codex
OAuth, and API-token management require an admin session.

## Claude Code collector

| Endpoint | Purpose | Access |
| --- | --- | --- |
| `GET /configs/{id}/collector` | Connection and freshness state | Admin |
| `POST /configs/{id}/collector/token` | Issue or rotate the credential; returned once | Admin |
| `DELETE /configs/{id}/collector/token` | Revoke the credential | Admin |
| `POST /configs/{id}/collector/reset` | Forget the current quota | Admin |
| `POST /ingest/claude-code` | Deliver quota snapshots | Collector credential (`udc_`) only |

The [payload](/configuration/claude-code-collector#exactly-what-is-sent) is
strict: unknown fields are rejected. The response counts `changed`, `unchanged`,
`ignored` (older than what is stored), `conflicting` (lower than what is stored,
but captured later), `discarded` (from before the last reset), and `rejected`
(invalid) windows. It also returns the current `epoch` and `reset_age_seconds`.
Readings without the current `epoch` are discarded; the heartbeat still counts.
Send an empty `snapshots` list first to learn it. Errors
are `401`, `403` (provider disabled), `413`, `422` (`invalid_payload` or
`clock_skew`), and `429`.

In `GET /usage`, `health.fresh_until` is when a `healthy` state ends unless newer data
arrives. It is null in every other state. For directly polled providers it is two polling
intervals, and at least five minutes, after the last success. `health.is_partial` is true
when the reading lacks something the provider should have reported, or when Claude Code
reports conflict or could not be used. An exhausted quota is not partial. A quota
percentage that is `null` was expected but not reported; a window that does not apply has
no metric. Thresholds crossed by a value whose quota window has
reset since the reading are listed in `historical_alerts`, not in `alerts`.

For `claude_code`, `GET /usage` returns a snapshot derived at read time: its `id`
is `0`, its `status` is one of `healthy`, `uncertain`, `partly stale`, `stale`,
`expired`, `offline`, `disconnected`, `waiting`, or `invalid data`, and
`raw.collector.windows` holds each window's own `status` (`recently_changed`,
`last_known`, `stale`, `expired`, or `unavailable`), `last_changed_at`, `fresh_until`
(when `recently_changed` ends), and `conflict`. `healthy` means that the collector is online and no window is known to
be old, not that Anthropic confirmed the value. A window that is missing or has
reset has no metrics.
`raw.collector.incomplete` is true when the newest report could not be fully used.
`POST /configs/{id}/poll` returns the same snapshot without contacting Anthropic.

## T3 Code connections

Admin sessions only. See [T3 Code](/integrations/t3-code).

| Endpoint | Purpose |
| --- | --- |
| `GET /t3-connections` | Connections with status, accounts, and imports. Never the token. |
| `POST /t3-connections` | Create; disabled unless `is_enabled` is set |
| `PATCH /t3-connections/{id}` | Update. `base_url` and `token` go together: a new address needs a token, and a token needs its address. |
| `DELETE /t3-connections/{id}` | Remove the connection and its token; providers stay |
| `POST /t3-connections/test` | Test unsaved settings |
| `POST /t3-connections/{id}/test` | Test saved settings |
| `POST /t3-connections/{id}/sync` | Save what T3 Code holds now. `outcome` is `complete`, `partial` (some imports failed), `failed` (not connected), or `unconfirmed` (not finished in time, or not saved). |
| `POST /t3-connections/{id}/bindings` | Import an account, or switch a provider to it |
| `DELETE /t3-connections/bindings/{config_id}` | Return a provider to its direct source |

Errors that concern the connection or an account carry `detail.code`,
`detail.message`, and sometimes `detail.config_ids`. `possible_duplicate` (409)
can be confirmed with `confirm_separate_account`.

Provider configurations report `source`: `direct` or `t3_code`. For `t3_code`,
`GET /usage` returns a snapshot derived at read time: its `id` is `0`, its `status`
is one of `healthy`, `partly stale`, `stale`, `expired`, `offline`, `paused`,
`waiting`, `unavailable`, `import failed`, `account changed`, `account unconfirmed`, or `disconnected`, and `raw.t3_code` holds
`observed_at` (from T3 Code), `imported_at`, `needs_action` (waiting does not fix the
problem), and each window's own `status` and `fresh_until`. For Codex and Claude it may hold
`reset_credits`: `available` (a whole number, 0 included), `status` (`current` or
`stale`), `observed_at`, `fresh_until`, and `expires_at` (or `null`). It is absent
when T3 Code reported no count or the account is not attributed. The count also
appears as the metric `reset_credits_available` (unit `credits`); as for window
metrics, `status` says whether it is current. It is never part of history. A
window that has reset has no metrics. Only current T3 Code windows contribute to
`alerts` and `alert_state`. Crossed thresholds on retained, outdated values are
listed in `historical_alerts`. Polling such a provider returns the same
snapshot. The Claude Code ingest route answers `403` for it.

## Analytics

All analytics endpoints require `analytics:read`.

| Endpoint | Important parameters |
| --- | --- |
| `GET /analytics/summary` | — |
| `GET /analytics/overview` | `from`, `to`, `interval=hour|day|week`, `timezone` |
| `GET /analytics/economics` | `from`, `to`, `provider`, `config_id` |
| `GET /analytics/providers/{id}` | — |
| `GET /analytics/providers/{id}/openrouter` | `from`, `to`, `group_by=workspace|model|provider`; authoritative account totals with separate complete grouped rows |
| `GET /analytics/providers/{id}/capacity` | `metric`, `timezone` |
| `GET /analytics/providers/{id}/timeseries` | `metric`, `interval`, `from`, `to`, `timezone` |
| `GET /analytics/providers/{id}/daily` | `metric`, `from`, `to`, `timezone` |
| `GET /analytics/providers/{id}/hourly` | `metric`, `date`, `timezone` |
| `GET /analytics/providers/{id}/forecast` | `metric`, `timezone` |
| `GET /analytics/providers/{id}/comparison` | `metric`, `window=day|week|month`, `timezone` |
| `GET /analytics/providers/{id}/attribution` | `from`, `to` |
| `GET /analytics/hermes` | `from`, `to`, `provider` |

`from` and `to` are ISO-8601 datetimes. `timezone` is an IANA timezone name;
the frontend sends the browser's local timezone for calendar grouping.

## Data sources

`GET /datasources/configs`, observations, and status require
`datasources:read`. Create, update, delete, test, sync, and provider-mapping
operations require an admin session.

| Endpoint | Purpose |
| --- | --- |
| `GET /datasources/configs/{id}/observations` | Inspect recent ingested records and aliases |
| `GET /datasources/configs/{id}/status` | Sync health and diagnostics |
| `GET /datasources/configs/{id}/provider-mappings` | Inspect Hermes provider mappings (admin) |
| `PUT /datasources/configs/{id}/provider-mappings` | Replace/update Hermes provider mappings (admin) |
| `POST /datasources/configs/{id}/test` | Test without saving observations (admin) |
| `POST /datasources/configs/{id}/sync` | Sync immediately (admin) |

Use the generated OpenAPI document exposed by the running backend for complete
request and response schemas. API consumers should preserve `null` as missing;
do not coerce it to zero.
