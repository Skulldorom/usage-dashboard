# Data sources & provenance

Every number has both a value and a source. The source tells you how directly it
was observed; confidence and coverage tell you how complete it is.

| Label | Meaning |
| --- | --- |
| Provider native | Dated buckets returned by a provider usage/billing API. Usually authoritative. |
| Provider reported | A provider measurement collected in a snapshot. |
| Snapshot-derived | A delta or history derived from successive saved provider readings. |
| Hermes observed | Workload seen by Hermes. Authoritative for what passed through Hermes, not necessarily for the whole account. |
| Estimated | Computed from observations, such as token pricing or a forecast. |
| Billing history | Provider-native monetary buckets for dated periods. |
| Corroborating | A compatible secondary observation used to check the authoritative value. |
| Partial | Some relevant workload was observed or priced, but not all. |
| Unavailable | No safe value can be produced. |

Quota copied [from T3 Code](/integrations/t3-code) counts as provider reported,
because T3 Code read it from the provider. It keeps the time T3 Code gave it, and
it replaces the direct integration rather than adding to it.

For reconciled analytics, source priority is provider-native, then
snapshot-derived, Hermes-observed, and estimated. A lower-priority source is not
blindly added to a higher-priority description of the same activity.

Repeated native buckets are stored once per configuration revision, source,
metric, timestamp, and reporting dimensions. Later unambiguous reports can
correct stored values without dropping buckets outside the provider's rolling
window. When copies in one response disagree on the value, unit, kind, or reset
time and the provider supplies no correction order, ingestion logs a warning
and preserves the prior native observation, if any. Otherwise the native bucket
remains missing. If copies agree on the measurement but disagree on a window
bound, that bound is left unknown on new rows; existing bounds are preserved.

Material disagreement is surfaced when corroborating capacity differs by more
than 15 percentage points or activity differs by more than 50% relatively. A
corroborating source more than six hours fresher can flag the authoritative
reading as stale. Disagreement and staleness lower confidence.

Use **Data sources & quality** on the active Usage page to inspect source health,
observation freshness, pricing coverage, unresolved mappings, and diagnostics.

More detailed reconciliation, confidence, corroboration, and source-priority
information is available through the analytics API. See
[Analytics configuration and behavior](../configuration/analytics.md) and the
[API reference](../reference/api.md).
