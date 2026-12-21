# Providers

Usage Dashboard ships with ten provider adapters. Provider support differs:
some expose historical usage/cost, while others expose only a current balance
or quota. Hermes can supplement workload detail but does not change what the
provider API authoritatively reports.

| Provider | Native usage/quota source | Native monetary history | Recommended billing | Hermes pricing fallback / limitation |
| --- | --- | --- | --- | --- |
| [OpenAI](/providers/openai) | Organization daily cost buckets | Yes | PAYG | Requires an organization admin key; provider cost is authoritative. |
| [Anthropic / Claude](/providers/anthropic) | Hourly Usage Admin API | Yes, best-effort Cost Admin API | PAYG | Admin key required; token usage remains available if cost enrichment fails. Priority Tier cost is not included by the provider cost endpoint. |
| [DeepSeek](/providers/deepseek) | Current account balance | No | PAYG | Price model/token telemetry when coverage is sufficient; balance is not historical spend. |
| [OpenRouter](/providers/openrouter) | Individual-key limits or account-wide credit balance | No arbitrary-range account billing history; account daily/weekly/monthly usage unavailable | PAYG or actual plan | Hermes estimate needs a known model and token-class coverage; account credit state is not automatically USD spend. |
| [Firecrawl](/providers/firecrawl) | Team credit state and historical credit periods | Credit history, not monetary billing | Match actual plan | Credits are not assumed to equal currency; token pricing does not apply. |
| [OpenAI Codex](/providers/codex) | ChatGPT OAuth session/weekly quotas | No | Subscription | Hermes can price attributed model/token workload as API-equivalent value. |
| [Claude Code](/providers/claude-code) | 5-hour and weekly quota through a local collector or T3 Code | No | Subscription | Separate from Anthropic API billing. No Claude credential is stored. See the source documentation for freshness and provenance. |
| [OpenCode Go](/providers/opencode-go) | Subscription 5h/weekly/monthly windows and model usage | No | Subscription | Allowance values are not PAYG spend; Hermes pricing depends on model coverage. |
| [MiniMax Token Plan](/providers/minimax) | Token Plan `general` 5-hour and weekly percentage quota | No | Subscription | Requires a Token Plan Subscription Key, not PAYG; monthly marketing allowances are not live quota telemetry. |
| [Custom HTTP](/providers/custom-http) | Operator-defined JSON metrics | Only when compatible monetary deltas are returned | Match upstream | Generic point history; advanced semantics are limited. |

OpenAI Codex, OpenCode Go, and Claude Code can also be read
[through a T3 Code server](/integrations/t3-code) without a credential of their own.

Credentials are encrypted at rest with Fernet before being written to the
database.

## Adding a provider

1. Open **Settings** in the dashboard.
2. Choose the provider, add its credential, label, and billing model, then test
   and save.
3. The backend polls the provider on the configured interval; you can also poll
   immediately from the dashboard.

See [Connected providers](/configuration/connected-providers) for labels,
visibility, ordering, health, and credential replacement.
