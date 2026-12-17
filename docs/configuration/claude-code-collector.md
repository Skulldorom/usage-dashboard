# Claude Code collector

The collector feeds the [Claude Code provider](/providers/claude-code). It is one
Python file without dependencies:
[`collector/claude-code/claude_code_collector.py`](https://github.com/Skulldorom/usage-dashboard/blob/main/collector/claude-code/claude_code_collector.py).
Read it before you run it.

## How it works

```text
Claude Code ──status-line JSON──▶ callback ──▶ your existing status line
                                     │
                          local queue (percentages and resets only)
                                     │
                               background sender ──HTTPS──▶ Usage Dashboard
```

- The **callback** runs inside Claude Code. It copies the allowlisted fields to a
  local queue, then replaces itself with the status-line command you already had.
  It has no network access code path and never reads the collector credential.
- The **sender** is a separate process. It delivers the queue plus a heartbeat
  every minute to your dashboard only.

Neither part reads Claude credentials, contacts Anthropic, or sends a prompt.
The only Claude Code command ever run is `claude --version`.

## Exactly what is sent

```json
{
  "protocol": 1,
  "collector_version": "1.0.0",
  "sent_at": 1893456000,
  "last_payload_at": 1893455990,
  "invalid": false,
  "epoch": "5f0c2d6e8b1a4c7d9e3f5a7b9c1d3e5f",
  "snapshots": [
    {
      "captured_at": 1893455990,
      "five_hour": { "used_percentage": 23.5, "resets_at": 1893463200 },
      "seven_day": { "used_percentage": 41.2, "resets_at": 1893800000 }
    }
  ]
}
```

Everything else in the status-line input is discarded in memory: prompts,
responses, directories, project and repository names, transcript paths, session
IDs, account data, model and context data, and environment variables. The
dashboard rejects payloads that contain any other field.

`epoch` is a random number issued by the dashboard. It changes with **Forget
current quota**, and readings that carry an older one are refused. It says nothing
about your account.

To recognize sessions opened before such a reset, the callback reads the name and
start time of its parent processes from `/proc`. Both stay on the machine.

Claude Code can repeat a cached percentage, and the collector can only note when
it received it. An unchanged reading is sent again every 15 minutes, so a
delivery time is never proof that the percentage is new.

## Install

Run these on the machine where you use Claude Code, as your normal user. The
dashboard's collector screen shows the same commands with your address filled in.

1. Download the file and store the connection. The credential is asked for in a
   hidden prompt and saved to a file only you can read.

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/Skulldorom/usage-dashboard/main/collector/claude-code/claude_code_collector.py
   python3 claude_code_collector.py configure --url https://usage.example.com
   python3 claude_code_collector.py test
   ```

   For a private certificate authority add `--ca-file /path/to/ca.pem`.
   Certificate checks cannot be turned off. Plain `http://` is accepted for
   `localhost` only.

2. Preview the settings change, then apply it. `install` asks before writing. The
   preview never prints your settings or your existing status-line command, since
   either can hold credentials.

   ```bash
   python3 claude_code_collector.py install --dry-run
   python3 claude_code_collector.py install
   ```

3. Start the sender as a systemd user service.

   ```bash
   python3 claude_code_collector.py service
   ```

   This writes, enables, and starts `usage-dashboard-claude-collector.service`,
   then checks that it keeps running. `service --print-only` shows the unit
   instead. A unit of that name that the tool did not write is left alone.

   To keep it running while you are logged out, run `loginctl enable-linger`.
   Without systemd, keep `run` alive with your own supervisor, or call `send`
   from cron at least every 10 minutes.

`install` copies the file to `~/.local/share/usage-dashboard-claude-collector/`,
so the download can be deleted afterwards.

## Your existing status line

- The command keeps running in the same shell with the same input, arguments,
  environment, output, exit code, and cancellation. Other `statusLine` options
  stay as they are.
- Only the `statusLine` entry in `settings.json` is changed, and the rest of the
  file is kept byte for byte. A backup is made first, the write is atomic, and
  the change is abandoned if the file was edited in the meantime.
- Before the change, the installer runs the new command once with test data and
  your shell, without running your own command.
- The new command contains your original one. If Python, the collector, or its
  install record goes missing or is damaged, your command runs directly.
- If you had no status line, the collector prints nothing.

Installation stops without changes when:

- managed settings in `/etc/claude-code` control the status line or hooks, or
  `disableAllHooks` is on;
- Claude Code is too old or its version cannot be read;
- the settings file is not plain JSON, or the status line is not a plain command;
- your login shell is not `sh`, `bash`, `dash`, `zsh`, or `ksh`;
- the test run fails, or an earlier install record is damaged.

Policy that your organization delivers through the Claude admin console cannot be
detected locally. A project's own `statusLine` overrides yours in that project;
`install` reports it for the current folder. Claude Code also runs status lines
only in folders you have trusted.

### Optional: refresh interval

By default Claude Code runs the status line when something happens in a session.
`install --refresh-interval 300` also runs it every 300 seconds. That re-reads
the values Claude Code already holds; it does **not** fetch newer ones and uses
no tokens. An interval you already set is kept unless you add
`--replace-refresh-interval`. Requires Claude Code 2.1.97 or later.

### Manual integration

If the installer refuses, for example because a tool manages your status line,
have your own script keep its input and pass a copy to the installed callback:

```bash
input=$(cat)
printf '%s' "$input" | python3 -I -S ~/.local/share/usage-dashboard-claude-collector/claude_code_collector.py statusline /bin/sh >/dev/null 2>&1
printf '%s' "$input" | your-original-command
```

The callback records only while an `install.json` file exists next to it. Create
the folder and both files yourself:

```bash
mkdir -p ~/.local/share/usage-dashboard-claude-collector
cp claude_code_collector.py ~/.local/share/usage-dashboard-claude-collector/
echo '{"manual": true}' > ~/.local/share/usage-dashboard-claude-collector/install.json
```

After **Forget current quota**, the callback records again only when it finds a
newly started process named `claude` above it. If your script runs the callback
detached from Claude Code, readings stay ignored after a reset.

Undo this by restoring your script and deleting the folder. The `uninstall` and
`rollback` commands are only for installations made by `install`.

## Commands

| Command | Purpose |
| --- | --- |
| `configure` | Store the URL and credential. Run it again after rotating. |
| `test` | Check address, certificate, and credential |
| `install` | Add the callback to your status line; safe to repeat |
| `service` | Install, enable, and start the systemd user service; safe to repeat |
| `run`, `send` | Deliver continuously, or once |
| `sync` | Follow a quota reset now and confirm it. Run it after **Forget current quota**, before opening Claude Code. Safe while the service runs. |
| `status` | Show local state, queue length, and the last problem |
| `disable`, `enable` | Pause and resume without touching Claude Code settings |
| `uninstall` | Restore your previous status line and remove the service |
| `rollback` | Restore the whole settings file, if nothing else changed it |

## Credential

The collector credential starts with `udc_`. It is not an
[API token](/configuration/api-tokens): it can only add quota to one Claude Code
provider and cannot read anything. The dashboard stores only its hash.

- **Rotate**: generate a new one on the collector screen, then run `configure`
  again. The old one stops working immediately. A running sender picks up the new
  one within seconds.
- **Revoke**: also on the collector screen. Disabling or deleting the provider
  stops deliveries too.

Treat it as a secret. Someone who has it could submit false quota values for
that provider.

## Limits

| | |
| --- | --- |
| Local queue | 200 readings, 48 hours; the oldest are dropped first |
| Retries | 5 seconds, doubling up to 15 minutes |
| Delivery | 16 KB and 20 readings per request, 30 requests per minute |
| Clock difference | 5 minutes between the collector and the dashboard |

## Uninstall

```bash
python3 claude_code_collector.py uninstall --purge
```

This restores your earlier status line, keeps later edits to other settings, and
stops, disables, and deletes the service. It is safe to repeat. Sessions that are
still open keep their status line.

If you replaced the status line yourself after installing, it stops and reports a
conflict; add `--keep-settings` to keep yours.

`--purge` also deletes the stored credential, the queue, and the installed copy
of the collector, but only once the sender has stopped. If it cannot be stopped,
for example because the systemd user session cannot be reached, the command says
so and deletes none of them. Settings backups stay in
`~/.local/share/usage-dashboard-claude-collector/` until you delete them; they are
copies of your settings file, readable only by you. Then revoke the credential in
the dashboard.

If you deleted the download, use the installed copy in that folder.

## Troubleshooting

Start with `python3 claude_code_collector.py status`.

| Symptom | Likely cause |
| --- | --- |
| **Last CLI payload: never** | The status line has not run. Check that the folder is trusted and that no project or managed setting overrides it. |
| A payload time, but no quota | No response yet in this session, or the account is not on Pro, Max, or Ultra |
| **session opened before the last quota reset** | Close and reopen Claude Code |
| **systemd user session cannot be reached** | Run it in a normal login session, not through `sudo` or `su` |
| **rejected the collector credential** | It was rotated or revoked. Run `configure` again. |
| **provider is disabled** | Turn **API** on for the provider in Settings |
| **clock differs too much** | Synchronize the time on both machines |
| **TLS certificate verification failed** | Use `--ca-file` for a private authority |
| **HTTP 404** or **405** | The address is wrong, or the dashboard is older than this feature |
| Offline after logging out | `loginctl enable-linger` |
