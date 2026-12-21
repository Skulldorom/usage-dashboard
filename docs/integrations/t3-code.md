# T3 Code

If you run [T3 Code](https://github.com/pingdotgg/t3code), its server already
collects the quota of the accounts you use in it. Usage Dashboard can copy those
readings, so you need no second login or collector.

T3 Code is a **source**, not a provider. An imported account is an ordinary Codex
or OpenCode Go provider with the same card, history, alerts, analytics, Homepage
row and browser extension entry, marked **Via T3 Code**. Each provider has exactly
one source, so usage is never counted twice.

Everything runs in the existing backend. There is no extra container, and nothing
is contacted until you add and enable a connection.

::: warning Claude cannot be imported
T3 Code collects Claude quota partly by running the Claude CLI unattended to ask
for it, and its readings do not say which values came from that. No written
permission from Anthropic is known to cover this, so the dashboard lists Claude
accounts but refuses to import them. Use the
[Claude Code collector](/configuration/claude-code-collector) instead; it works
next to a T3 Code connection.
:::

## What can be imported

| Account in T3 Code | Dashboard provider | Quota windows |
| --- | --- | --- |
| Codex | [OpenAI Codex](/providers/codex) | Session, weekly, monthly, monthly credit limit |
| OpenCode | [OpenCode Go](/providers/opencode-go) | 5-hour, weekly, monthly |
| Claude | [Claude Code](/providers/claude-code) | Not importable, see above |
| Others, and accounts of linked T3 Hub servers | — | Not importable |

Only windows that T3 Code reports appear. Each has a used percentage and usually a
reset time. The Codex plan, reset credits, code review windows, and OpenCode
dollar amounts are not imported; use the direct integration if you need them.

## Set up

1. On the T3 Code machine, create a read-only token:

   ```bash
   t3 auth session issue --scope orchestration:read --ttl 90d --label usage-dashboard --token-only
   ```

   Keep `--scope`. Without it T3 Code issues a much more powerful token, which the
   dashboard refuses.
2. Open **Settings → T3 Code connections → Connect T3 Code**. Enter the server
   address and the token, then select **Test**.
3. Tick **Enable this connection** and save. Connections are off by default.
4. When the accounts appear, select **Import** next to each one you want. Create a
   new provider, or switch an existing one to T3 Code.

You choose per account. For example, you can keep the direct Codex integration and
import only OpenCode.

### Server address

Use the address only, such as `https://t3.example.com`, without a path. It must be
reachable **from the backend container**, where `localhost` means the container
itself.

| Address | What you need |
| --- | --- |
| Public, `https` | Nothing else |
| Private (LAN, VPN, Tailscale), `https` | **Trusted private network** |
| Private, `http` | **Trusted private network**. The token crosses that network unencrypted. |
| Public, `http` | Always refused |

Certificates are always verified. For a private certificate authority, mount its
certificates in the backend container and point `SSL_CERT_FILE` at them.

### Versions

| T3 Code | Status |
| --- | --- |
| 0.1.16, 0.1.17 | Supported |
| Any other, including nightly builds | Refused, before the token is sent |

Only versions whose source was checked to be read passively are used. T3 Code's
protocol number does not cover this: a later version could keep the protocol and
still start asking providers when the dashboard connects. That is why there is no
setting to allow other versions.

An update of T3 Code can therefore stop the import until the dashboard supports
the new version. The last values stay visible and turn stale, and the connection
says why. Providers with a direct integration can be switched back meanwhile.

## What the token can do

`orchestration:read` is the narrowest permission that works. T3 Code has no
usage-only permission, so **whoever holds the token can also**:

- read and search your threads, including their contents and diffs;
- read projects, linked pull requests and issues, and redacted settings;
- see running previews, devices, tools, and scheduled tasks;
- ask T3 Code to refresh its providers, or make it poll them more often.

It cannot start or answer threads, run terminal commands, browse arbitrary files,
or change settings.

The dashboard uses none of this. Its client can send one method,
`subscribeServerConfig`, plus two requests that check the server and the token.
The token is encrypted in the database, never returned by the API or logged, and
never sent to another host: redirects are refused, and changing the address
requires entering the token again. The remaining risk is someone who obtains both
your database and `ENCRYPTION_KEY`, or who controls the backend.

### Rotate or revoke

To rotate, issue a new token, then **Edit** the connection and paste it. A token is
always saved together with the address it was entered for. To revoke
on the T3 Code machine:

```bash
t3 auth session list
t3 auth session revoke <session-id>
```

Revoking takes effect at once. Removing a connection deletes the dashboard's copy
of the token but does not revoke it. The connection card warns before the token
expires.

## Synchronization

The dashboard keeps one connection open, over which T3 Code announces changes. The
sync interval (60 seconds by default, 30 to 3600) is how often the latest
announced values are saved. A sync sends nothing to T3 Code.

**Sync now** and the provider's **Refresh** save what T3 Code holds at that moment.
They cannot make it ask a provider for newer numbers.

The connection and its imports are reported apart. A connection can be **Connected**
while an import fails; the card then says how many failed, and **Last successful
sync** stays at the last one in which every import was saved.

T3 Code decides that itself: about every five minutes by default, but normally
**only while someone has a T3 Code window open and in use**, and when an agent run
reports new quota. While T3 Code is idle, readings therefore turn stale. That is
expected, not a fault. The dashboard never pretends to be an active user to change
it.

After a failure the dashboard retries with growing pauses from 30 seconds to 15
minutes. Problems that waiting cannot fix, such as a rejected token, are retried
every 15 minutes, or when you save the connection.

### Freshness

Two times are kept apart:

- **Updated by T3 Code**: when T3 Code stamped the reading. Staleness is based on it.
- **Imported**: when the dashboard copied it. Copying again never makes a reading
  look newer.

| State | Meaning |
| --- | --- |
| Stale | T3 Code has not updated the value for longer than the limit you set (15 minutes by default). The last value stays visible. |
| Reset | The window ended. No percentage is shown until a new reading arrives. |
| Offline | The connection is down. The last values stay visible. |
| No new reading | T3 Code is connected but has no usable quota for this account, for example because it is no longer listed, does not say who is signed in, or may not read the usage. The last values stay visible. |
| Import failed | T3 Code sent a reading that was invalid or from the future, or it could not be saved. The next sync tries again. |
| Account changed | T3 Code is signed in to another account. Nothing is imported until you confirm it. |
| Confirm account | T3 Code uses another API key, or now names a workspace. It may be the same account. Select **Import** to confirm. |

Only current windows count as healthy. In all other states the provider card, the
Homepage row, the analytics pages and the browser extension show that the value is
not current. If no window with a value is left, the provider is unavailable.

A missing window is never shown as 0%. If a newer reading omits a window, its
retained value is marked stale. Only current windows trigger threshold alerts.
The dashboard labels crossed thresholds from retained values as last known.

::: info
T3 Code puts one time on all windows of an account, even if only one was updated.
A window can therefore be older than its time suggests. It also forgets its
readings on restart, so there may be a short gap.
:::

## Accounts and duplicates

Each import is bound to one account in T3 Code, using a keyed hash of its identity.
Email addresses are not stored. The same account cannot be imported twice, also not
from two T3 Code servers.

Two accounts count as different only if their email addresses or workspaces differ.
T3 Code identifies OpenCode accounts by API key alone, and one account can have
several keys, so another key proves nothing. When it is unclear whether an existing
provider, imported or direct, measures the same account, the dashboard asks you to
switch that provider or confirm that they are separate.

A Codex provider whose stored direct login belongs to another workspace cannot be
switched to the account. Import the account as a new provider instead.

## Switch sources

- **To T3 Code**: import the account and choose the existing provider. Its own
  credential stays encrypted but unused.
- **Back**: select **Use direct source** on the connection card. A provider that
  was created by an import needs a credential first; add it with the key button.

Labels, billing, thresholds and history stay. Readings from the two sources are
kept in separate generations and never mixed in one trend. Subscription costs do
not change.

History gets a point when usage moves by at least one percentage point, when a new
window starts, and at least hourly while T3 Code keeps updating.

## Audit

The passive path was traced in the T3 Code source at
[v0.1.16](https://github.com/pingdotgg/t3code/tree/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff)
and [v0.1.17](https://github.com/pingdotgg/t3code/tree/7d83e0cad934e53da313b1e4e410695d9706669d):

- `subscribeServerConfig` (`apps/server/src/ws.ts`) reads provider status from
  memory (`ProviderRegistry.getProviders`) and then follows its changes. It does
  not refresh a provider, run a provider CLI, or start inference.
- **Opening** the subscription makes T3 Code look up its own editors and network
  addresses. That can start small helpers on its machine, such as
  `tailscale status`, `tailscale debug prefs`, or `xdg-mime`. They contact no
  provider. This is why the dashboard keeps one subscription open.
- `server.getConfig` is equally passive for providers but repeats that lookup on
  every call, so it is not used.
- `server.refreshProviders` queries providers, and `server.reportClientActivity`
  can make T3 Code poll more often. The client cannot send either.

T3 Code also sends its redacted settings on this subscription. The dashboard
discards them unread; of each account it keeps only the windows, times and hashed
identity.

### Supporting a new version

For maintainers. `AUDITED_VERSIONS` in `backend/app/t3code/client.py` maps each
version to the commit that was traced. Before adding one, compare it with the
newest entry in a T3 Code checkout:

```bash
git diff <audited commit> v<new version> -- apps/server/src/ws.ts apps/server/src/auth \
  apps/server/src/provider apps/server/src/usage apps/server/src/background apps/server/src/environment \
  packages/provider-core packages/provider-opencode packages/contracts/src packages/shared/src/usageLimits.ts
```

Then trace again, following every import that changed:

1. The descriptor, the token check and the socket upgrade.
2. `subscribeServerConfig`, both its first snapshot and its later events: no provider
   refresh, provider process, inference, or client activity report.
3. The permission the method needs, and what else that permission allows.
4. The provider fields read by `parse_accounts`: window names, percentages, reset
   times, `checkedAt`, and identity.
5. When a revoked or expired token closes the socket.

Add the version and commit to the list, to this page, and to the synthetic server in
`backend/tests/fake_t3.py` if the format changed.

## Limitations

- The interface is internal to T3 Code and can change in any release.
- The version is what the server says it is. A modified T3 Code build that reports a
  supported version is not detected.
- The backend must run as one process, as in the shipped deployments.
- Readings are only as recent as T3 Code's own. The direct Codex integration polls
  independently of whether T3 Code is in use.
