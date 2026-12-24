# T3 Code

If you run [T3 Code](https://github.com/pingdotgg/t3code), its server already
collects the quota of the accounts you use in it. Usage Dashboard can copy those
readings, so you need no second login or collector.

T3 Code is a **source**, not a provider. An imported account is an ordinary Codex,
OpenCode Go, or Claude Code provider with the same card, history, alerts, analytics, Homepage
row and browser extension entry, marked **Via T3 Code**. Each provider has exactly
one source, so usage is never counted twice.

Everything runs in the existing backend. There is no extra container, and nothing
is contacted until you add and enable a connection.

### Claude quota provenance

Receiving T3 Code's in-memory snapshot does not itself access Anthropic, run a
Claude command, or cause a quota poll. In both supported releases, however,
T3 Code's `ClaudeProvider` starts a Claude SDK query to obtain quota through
the experimental usage control request ([0.1.16 source](https://github.com/pingdotgg/t3code/blob/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/apps/server/src/provider/ClaudeProvider.ts#L641),
[0.1.17 source](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/apps/server/src/provider/ClaudeProvider.ts#L645)). The live Claude adapter also learns
quota from `rate_limit_event` messages during normal runs. The exported
windows do not identify which path produced them. T3 Code publishes one
`checkedAt` for the whole snapshot. When T3 Code carries an unchanged window
forward alongside an update, the older window can share the newer timestamp.
If T3 Code omits a window, Usage Dashboard keeps its last observation time
and marks a retained value stale.

Anthropic's [Consumer Terms](https://www.anthropic.com/legal/consumer-terms)
restrict automated access to its services outside API-key access or explicit
permission. The [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)
requires prior approval for offering Claude login or rate limits in a third-party
product. Usage Dashboard displays observations of an existing allowance and
provides no Claude login, access to inference, or subscription capacity. The
published guidance does not expressly address cached quota reporting or establish
that T3 Code's upstream collection is authorized. The permission decision for
[unattended polling (#287)](https://github.com/Skulldorom/usage-dashboard/issues/287)
remains separate and blocked. The [standalone collector](/configuration/claude-code-collector)
is an alternative based on the documented status line.

The dashboard shows the Claude spark from Anthropic's press kit next to the
provider name, whether the quota comes from T3 Code or the collector. The logo
only identifies the provider and implies no endorsement. Anthropic publishes
separate approval requirements for logos in its
[Trademark Guidelines](https://www.anthropic.com/legal/trademark-guidelines).

## What can be imported

| Account in T3 Code | Dashboard provider | Quota windows |
| --- | --- | --- |
| Codex | [OpenAI Codex](/providers/codex) | Session, weekly, monthly, monthly credit limit |
| OpenCode | [OpenCode Go](/providers/opencode-go) | 5-hour, weekly, monthly |
| Claude | [Claude Code](/providers/claude-code) | 5-hour, weekly, and model-specific weekly windows when reported |
| Others, and accounts of linked T3 Hub servers | — | Not importable |

Only windows that T3 Code reports appear. Each has a used percentage and usually a
reset time. Claude model windows are separate allowances and do not contribute
to the general weekly total. Homepage shows the two standard Claude windows.
Retained model windows can appear as stale when omitted from a newer snapshot.
The dashboard bounds retained model windows and hides discarded names from
current analytics selectors. Their historical observations follow the ordinary
analytics retention period.
Claude extra usage spend, Codex plan and code review allowances, and OpenCode
dollar amounts are outside the import.

The import also keeps the window length T3 Code reports (`windowDurationMins`), as
`window_seconds` on each window, for [pacing](/using/quotas#pacing). For Codex,
T3 Code fills this in from the plan type when Codex omits it, so it is T3 Code's
figure. Claude windows use Anthropic's fixed lengths, and a reported length that
contradicts them disables pacing for that window. OpenCode Go windows are rolling
and are never paced.

## Set up

1. Open **Settings → T3 Code connections → Connect T3 Code**.
2. Follow **Generate a read-only token**. Find the running environment first,
   then copy the command and run it in a private terminal as the server user.
3. Enter the server address and paste the token. Select **Test**, then enable
   the connection and save.
4. When the accounts appear, select **Import**. Create a provider or switch an
   existing provider to T3 Code.

You choose per account. For example, you can keep the direct Codex integration and
import only OpenCode.

### Find the running environment

A valid token belongs to the environment that issued it. If the CLI opens a
different data directory, the running server reports `authenticated: false`
even though the session exists in the CLI's environment. Usage Dashboard cannot
discover a remote filesystem path from the server address.

| Installation | Where to look |
| --- | --- |
| Standard or interactive | Check the server launch flags and `T3CODE_HOME`. If neither overrides the directory, use the default `.t3` under the server user's home. Run the command as that user. |
| systemd | Run `systemctl cat t3code.service` with the actual unit name. For a user unit, use `systemctl --user cat t3code.service`. Check `User=`, `ExecStart=`, environment files, and any launch script for `--base-dir` or `T3CODE_HOME`. |
| Container | Check the container's command, `T3CODE_HOME`, execution user, and data volume mount. Run the command in the T3 Code container as that user. Use the in-container path. |

For a custom environment, enter the resolved path in the dialog. For example,
if the running service uses `--base-dir /opt/t3code`, run:

```bash
t3 auth session issue --base-dir /opt/t3code --scope orchestration:read --ttl 90d --label usage-dashboard --token-only
```

Omit `--base-dir` only when the CLI resolves the same directory as the server.
Keep `--scope orchestration:read`. Omitting it grants broader access, which the
dashboard refuses. Paste the token directly into the password field. Keep it
out of shell arguments, logs, screenshots, and support requests.

Both supported releases expose local scoped session issuance through the CLI.
The T3 Code graphical connection flow creates pairing links or manages device
access. The HTTP auth interface can exchange pairing or bootstrap credentials
and inspect or revoke sessions. It exposes no direct equivalent of
`t3 auth session issue --scope orchestration:read` targeting an arbitrary server
URL. Run the local command in the server's environment. The dialog generates
POSIX shell commands. If using a different shell, quote the base-directory
argument using that shell's syntax.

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
The token is encrypted in the database and never returned by the API or logged.
The backend refuses redirects and pins requests for each session to a validated
DNS answer. A permitted destination can read the token, including a reverse
proxy that terminates TLS. Someone who controls the backend or obtains both the
database and `ENCRYPTION_KEY` can also recover it.

### Move a connection

In **Edit**, change the server address. Leave **Token** blank to use the stored
token, then select **Send the stored token to this address**. Use **Test** to
check the candidate while the existing connection keeps running. **Save** checks
the candidate again before committing the change. You can also test the
unchanged saved address with a blank token.

A stored token can move only to an HTTPS address with a trusted certificate for
that hostname or IP. For private HTTPS, also enable **Trusted private network**.
The public descriptor must report the connection's established environment ID.
The ID is a consistency check and can be copied. Only authorize a destination
and TLS proxy you control. A failed check leaves the saved address, token, and
subscription intact. An HTTPS connection cannot be changed to HTTP. Moving
between plaintext private addresses requires a newly issued token and an
explicitly trusted private network.

If the saved connection has never established its environment ID, test the
unchanged saved connection first, or use a newly issued token. For a different
environment, enter a token issued there and explicitly allow the environment
change in **Test**. The test checks all existing bindings and shows a reference
for the candidate. **Save** confirms that specific environment and rechecks the
descriptor before sending the replacement token.
If any bound account differs or is absent, add a separate connection and review
its accounts before switching providers. An accepted environment change starts
new usage revisions. Moving the same environment preserves current bindings
and usage revisions.

### Rotate or revoke

Open **Edit** and expand **Generate a replacement token**. Issue it in the same
environment, paste it, select **Test**, and save. Once the replacement connects,
list the sessions and revoke the previous ID. Use the server's actual base directory
in both commands, or omit the flag for a matching default environment:

```bash
t3 auth session list --base-dir /opt/t3code
t3 auth session revoke --base-dir /opt/t3code SESSION_ID
```

The list shows IDs and labels without bearer tokens. Use the creation time to
distinguish sessions with the same label. Removing a dashboard connection only
deletes its stored copy. The connection card warns before expiry.

### Authentication troubleshooting

- If the HTTP session check rejects the token, check the server address and
  execution user, then list sessions in the running environment. Check expiry,
  revocation, and whether the full token was pasted. Check that a reverse proxy
  forwards `Authorization`.
- If the HTTP check passes but the WebSocket rejects the upgrade, check whether
  the token expired or was revoked between requests. Verify the proxy forwards
  the upgrade and bearer header to the same instance as the HTTP session route.
- For an independent HTTP check over HTTPS, run this in Bash with tracing disabled.
  The token is read silently and sent to curl over stdin, and output contains
  only authentication status, permissions and expiry. Enter the server origin
  in place of the example.

  ```bash
  set +x
  read -rs -p 'T3 Code token: ' t3_token
  printf '\n'
  printf 'Authorization: Bearer %s\n' "$t3_token" |
    curl -q --silent --show-error --header @- https://t3.example.com/api/auth/session |
    jq '{authenticated, permissions, expiresAt}'
  unset t3_token
  ```

### Reset credits

For Codex and Claude, T3 Code may also report how many rate-limit reset credits
the account holds. The dashboard copies that count from the same passive
snapshot and shows it in a pill with a reset arrow and text such as **2 resets**
beside the provider's **Usage** link. The pill displays the reported balance.

Evidence, identical at both supported releases
([0.1.16](https://github.com/pingdotgg/t3code/blob/64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff/packages/contracts/src/providerUsageLimits.ts),
[0.1.17](https://github.com/pingdotgg/t3code/blob/7d83e0cad934e53da313b1e4e410695d9706669d/packages/contracts/src/providerUsageLimits.ts)):

- The count is `providers[].usageLimits.resetCredits.availableCount`, a
  non-negative integer, with an optional `nextExpiresAt`. The field itself is
  optional. Grant IDs and option labels are not imported.
- Codex: T3 Code takes it from the reset-credit summary of its own Codex rate-limit
  read (`codexUsageLimits.ts`). No summary means no field.
- Claude: T3 Code requests it from Anthropic itself, during its own provider and
  usage checks, only when it may read the account's usage with a saved login
  (`claudeResetCredits.ts`). An account that is not eligible, or a failed
  request, gives no field. An eligible account without a grant reports 0.

How the dashboard treats it:

| Reading | Shown |
| --- | --- |
| A current count, including 0 | The pill. Zero uses neutral styling. A positive count uses the purple accent. |
| No `resetCredits`, or a value that is not a whole number from 0 to 1000 | Nothing. Missing is never shown as 0, and a bad count never affects the windows. |
| A newer reading without `resetCredits` | Nothing. The earlier count is dropped, not retained. |
| Older than the stale limit, past `nextExpiresAt`, or the connection is paused, offline, or its newest reading had a problem | The last count, with a dashed neutral border and **last known** in the tooltip |
| Account changed, account unconfirmed, or disconnected | Nothing |

The count is a balance at one moment. It is not usage, is never added to a
total, is not stored in history, and belongs to the account, not to a window:
windows that have reset or aged do not make it older.
A threshold on `reset_credits_available` alerts only while the count is current;
a last known count is listed with historical alerts. Switching the provider to
another source or environment discards it.

::: info
T3 Code carries the last count forward when a later update changes only a window,
while `checkedAt` moves on. The time shown is therefore the newest moment the
count can be from; it may be older.
:::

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
| Reset | The window ended. Its last known percentage stays visible, dimmed and labelled **Last known · Awaiting refresh**, until a new reading arrives. It is history only: no alert, pace or reset time. Nothing is shown while the account is changed, unconfirmed or disconnected. |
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
  was created by an import may need a direct credential first; add it with the key
  button. For Claude Code, open the collector setup after switching back.
  An existing collector credential still works, and new quota comes from the
  next status-line report captured after the switch.

Switching preserves labels, billing settings, thresholds, and history. Each
source has a separate usage revision. For a newly imported Claude provider,
set your subscription amount and cadence in Settings to include the commitment
in billing analytics.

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
