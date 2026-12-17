"""Standalone Claude Code collector, always in a temporary HOME.

The "claude" used here is a fake that only answers ``--version``; the dashboard
is a local HTTP server. Payloads are synthetic.
"""

import json
import os
import shlex
import signal
import stat
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

import pytest

from app.api.claude_code import _parse_payload

SCRIPT = Path(__file__).resolve().parents[2] / "collector/claude-code/claude_code_collector.py"
pytestmark = [
    pytest.mark.skipif(not SCRIPT.exists(), reason="collector sources are not part of the backend image"),
    pytest.mark.skipif(not sys.platform.startswith("linux"), reason="the collector supports Linux"),
]
TOKEN = "udc_" + "T" * 43
APP = "usage-dashboard-claude-collector"


def status_input(five=23.5, week=41.0, **extra):
    now = int(time.time())
    limits = {}
    if five is not None:
        limits["five_hour"] = {"used_percentage": five, "resets_at": now + 7200}
    if week is not None:
        limits["seven_day"] = {"used_percentage": week, "resets_at": now + 260000}
    return {
        "session_id": "SECRET-session",
        "transcript_path": "/SECRET/transcript.jsonl",
        "cwd": "/SECRET/project",
        "workspace": {"current_dir": "/SECRET/project"},
        "model": {"id": "SECRET-model"},
        "context_window": {"used_percentage": 12},
        "rate_limits": {**limits, "spend_limit": {"used": "SECRET"}},
        **extra,
    }


class Box:
    """One isolated home directory with a fake Claude Code."""

    def __init__(self, root):
        self.home = root / "home dir"  # the space proves quoting
        self.home.mkdir()
        self.claude_log = root / "claude.log"
        self.bin = root / "bin"
        self.bin.mkdir()
        self.set_version("2.1.351")
        self.project = root / "project"
        self.project.mkdir()
        self.env = {"HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "MARK": "kept"}
        self.settings = self.home / ".claude/settings.json"
        self.data = self.home / ".local/share" / APP
        self.state = self.home / ".local/state" / APP

    def set_version(self, version):
        fake = self.bin / "claude"
        fake.write_text(
            f'#!/bin/sh\necho "$@" >> {shlex.quote(str(self.claude_log))}\n'
            f'[ "$*" = "--version" ] && echo "{version} (Claude Code)"\n'
        )
        fake.chmod(0o755)

    def write(self, value):
        self.settings.parent.mkdir(exist_ok=True)
        self.settings.write_text(value if isinstance(value, str) else json.dumps(value, indent=2) + "\n")

    def read(self):
        return json.loads(self.settings.read_text())

    def run(self, *args, stdin="", check=0):
        done = subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            env=self.env,
            input=stdin,
            capture_output=True,
            text=True,
            timeout=30,
            cwd=self.project,
        )
        if check is not None:
            assert done.returncode == check, done.stdout + done.stderr
        return done

    def install(self, *args, check=0):
        return self.run("install", "--yes", *args, check=check)

    def callback(self, data=None, shell="/bin/bash", command=None, env=None):
        """Run the configured command the way Claude Code does."""
        command = command or self.read()["statusLine"]["command"]
        raw = data if isinstance(data, bytes) else json.dumps(status_input() if data is None else data).encode()
        return subprocess.run(
            [shell, "-c", command], env={**self.env, **(env or {})}, input=raw, capture_output=True, timeout=30
        )

    @property
    def spool(self):
        return sorted((self.state / "spool").glob("*.json"))

    def configure(self, url):
        self.run("configure", "--url", url, "--token-stdin", stdin=TOKEN + "\n")


@pytest.fixture
def box(tmp_path):
    return Box(tmp_path)


@pytest.fixture
def module(box, monkeypatch):
    for name in ("XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "CLAUDE_CONFIG_DIR"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HOME", str(box.home))
    spec = spec_from_file_location("collector_under_test", SCRIPT)
    value = module_from_spec(spec)
    spec.loader.exec_module(value)
    monkeypatch.setattr(value, "MANAGED_DIR", str(box.home.parent / "managed"))
    return value


@pytest.fixture
def server():
    """A dashboard stand-in that records requests and answers as told."""
    received = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            received.append((self.path, dict(self.headers), body))
            code, headers, answer = httpd.answer
            self.send_response(code)
            for key, value in headers.items():
                self.send_header(key, value)
            self.end_headers()
            self.wfile.write(answer)

        def log_message(self, *args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    httpd.answer = (200, {}, b'{"status":"ok"}')
    httpd.received = received
    httpd.url = f"http://127.0.0.1:{httpd.server_port}"
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield httpd
    httpd.shutdown()
    httpd.server_close()


# --- callback: privacy and extraction -----------------------------------------------


def test_spool_holds_only_the_allowlisted_fields(box):
    box.install()
    done = box.callback(status_input(prompt="SECRET", effort={"level": "SECRET"}))
    assert (done.returncode, done.stdout, done.stderr) == (0, b"", b"")
    (entry,) = box.spool
    value = json.loads(entry.read_text())
    assert set(value) == {"captured_at", "five_hour", "seven_day"}
    assert value["five_hour"].keys() == {"used_percentage", "resets_at"}
    for path in box.state.rglob("*"):
        if path.is_file():
            assert "SECRET" not in path.read_text()
            assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_zero_missing_and_invalid_windows(module):
    now = 1000
    good = {"used_percentage": 0, "resets_at": 2000}
    assert module.extract_windows({"rate_limits": {"five_hour": good}}, now) == ({"five_hour": good}, False)
    assert module.extract_windows({}, now) == ({}, False)
    assert module.extract_windows({"rate_limits": {"five_hour": {**good, "resets_at": 900}}}, now) == ({}, False)
    bad = (
        {"used_percentage": 101},
        {"used_percentage": -1},
        {"used_percentage": "5"},
        {"used_percentage": True},
        {"used_percentage": float("nan")},
        {"used_percentage": None},
        {"resets_at": "later"},
        {"resets_at": float("inf")},
        {"resets_at": 1500.5},
    )
    for change in bad:
        limits = {"five_hour": {**good, **change}, "seven_day": good}
        assert module.extract_windows({"rate_limits": limits}, now) == ({"seven_day": good}, True), change


def test_repeated_and_alternating_callbacks_do_not_fill_the_queue(module):
    one = json.dumps(status_input(10)).encode()
    two = json.dumps(status_input(11)).encode()
    for step in range(50):
        module.record(one if step % 2 else two)
    assert len(module.spool_files()) == 2


def test_queue_is_bounded_and_keeps_the_newest(module):
    start = time.time()
    for step in range(230):
        reading = status_input(five=round(step / 10, 1), week=None)
        module.record(json.dumps(reading).encode(), now=start + step / 100)
    names = module.spool_files()
    assert len(names) == module.SPOOL_LIMIT
    newest = json.loads((Path(module.spool_dir()) / names[-1]).read_text())
    assert newest["five_hour"]["used_percentage"] == 22.9


def test_concurrent_sessions_leave_whole_files(box):
    box.install()
    readings = [status_input(five=value) for value in range(24)]
    with ThreadPoolExecutor(8) as pool:
        results = list(pool.map(box.callback, readings))
    assert all(done.returncode == 0 and done.stderr == b"" for done in results)
    assert box.spool
    for entry in box.spool:
        assert set(json.loads(entry.read_text())) == {"captured_at", "five_hour", "seven_day"}
    assert not list((box.state / "spool").glob(".entry*"))


@pytest.mark.parametrize("raw", [b"", b"not json", b"[]", b"null", b"[" * 100000, b'"' + b"x" * 1100000 + b'"'])
def test_garbage_input_never_breaks_the_status_line(box, raw):
    box.write({"statusLine": {"type": "command", "command": "wc -c"}})
    box.install()
    done = box.callback(raw)
    assert (done.returncode, done.stderr) == (0, b"")
    assert int(done.stdout) == len(raw)
    assert box.spool == []


# --- callback: existing status line -------------------------------------------------


@pytest.mark.parametrize("shell", ["/bin/sh", "/bin/bash"])
def test_existing_command_behaves_identically(box, shell):
    script = box.home / "my status.sh"
    script.write_text(
        '#!/bin/sh\ncat\nprintf "%s|%s|%s" "$1" "$COLUMNS" "$MARK"\nenv | LC_ALL=C sort | grep -v "^_="\n'
        "echo problem >&2\nexit 7\n"
    )
    script.chmod(0o755)
    command = f'{shlex.quote(str(script))} \'a "quoted" $HOME\'; code=$?; echo "$0"; exit $code'
    box.write({"statusLine": {"type": "command", "command": command, "padding": 2}})
    raw = json.dumps(status_input()).encode()
    env = {"COLUMNS": "97", "PYTHONHOME": "/nonexistent", "PYTHONPATH": "/nonexistent"}
    before = box.callback(raw, shell=shell, command=command, env=env)
    box.install()
    after = box.callback(raw, shell=shell, env=env)
    assert before.returncode == 7
    assert (after.returncode, after.stdout, after.stderr) == (before.returncode, before.stdout, before.stderr)
    assert len(box.spool) == 1
    assert box.read()["statusLine"]["padding"] == 2


def test_default_signals_reach_the_existing_command(box):
    command = "grep SigIgn /proc/self/status"
    box.write({"statusLine": {"type": "command", "command": command}})
    before = box.callback(command=command)
    box.install()
    assert box.callback().stdout == before.stdout


def test_cancellation_reaches_the_existing_command(box):
    box.write({"statusLine": {"type": "command", "command": "echo $$; exec sleep 60"}})
    box.install()
    command = box.read()["statusLine"]["command"]
    process = subprocess.Popen(["/bin/bash", "-c", command], env=box.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    process.stdin.write(b"{}")
    process.stdin.close()
    assert int(process.stdout.readline()) == process.pid
    process.terminate()
    assert process.wait(timeout=10) == -signal.SIGTERM
    process.stdout.close()


def test_existing_command_never_sees_the_credential(box, server):
    box.write({"statusLine": {"type": "command", "command": "env; cat /proc/$PPID/cmdline"}})
    box.configure(server.url)
    box.install()
    assert TOKEN.encode() not in box.callback().stdout
    assert TOKEN not in box.settings.read_text() + (box.data / "install.json").read_text()
    assert server.received == []  # the callback has no network access path


def test_callback_survives_an_unwritable_state_directory(box):
    box.write({"statusLine": {"type": "command", "command": "echo fine"}})
    box.install()
    box.state.parent.mkdir(parents=True, exist_ok=True)
    box.state.write_text("in the way")
    done = box.callback()
    assert (done.stdout, done.stderr, done.returncode) == (b"fine\n", b"", 0)


# --- installer ----------------------------------------------------------------------


def test_dry_run_and_missing_approval_write_nothing(box):
    box.write({"model": "x"})
    before = box.settings.read_bytes()
    done = box.run("install", "--dry-run")
    assert "+" in done.stdout and "statusLine" in done.stdout
    assert "approval" in box.run("install", check=1).stderr
    assert box.settings.read_bytes() == before
    assert not box.data.exists()
    assert set(box.claude_log.read_text().split()) == {"--version"}


def test_install_changes_only_the_status_line_and_is_idempotent(box):
    original = (
        '{\n    "model":  "opus",\n    "permissions": {"allow": ["Bash(ls:*)"]},\n'
        '    "statusLine": {"type": "command", "command": "echo hi", "refreshInterval": 5},\n'
        '    "note": "caf\\u00e9 ü"\n}'
    )
    box.write(original)
    box.settings.chmod(0o640)
    box.install()
    installed = box.settings.read_text()
    assert installed.startswith('{\n    "model":  "opus",\n    "permissions": {"allow": ["Bash(ls:*)"]},\n')
    assert installed.endswith(',\n    "note": "caf\\u00e9 ü"\n}')
    assert box.read()["statusLine"]["refreshInterval"] == 5
    assert stat.S_IMODE(box.settings.stat().st_mode) == 0o640
    assert "Already installed" in box.install().stdout
    assert box.settings.read_text() == installed
    assert len(list(box.data.glob("settings-backup-*"))) == 1
    box.run("uninstall", "--yes")
    assert box.settings.read_text() == original


@pytest.mark.parametrize("original", [None, "{}", '{"a": 1}', '{\n\t"a": {\n\t\t"b": 1\n\t}\n}\n'])
def test_round_trip_without_a_previous_status_line(box, original):
    if original is not None:
        box.write(original)
    box.install()
    assert box.read()["statusLine"]["type"] == "command"
    assert set(box.read()) - {"statusLine"} == set(json.loads(original or "{}"))
    box.run("uninstall", "--yes")
    if original is None:
        assert not box.settings.exists()
    else:
        assert json.loads(box.settings.read_text()) == json.loads(original)


def test_refresh_interval_needs_explicit_approval(box):
    box.write({"statusLine": {"type": "command", "command": "echo hi", "refreshInterval": 5}})
    assert "--replace-refresh-interval" in box.install("--refresh-interval", "300", check=1).stderr
    assert "60 seconds" in box.install("--refresh-interval", "10", check=1).stderr
    box.install("--refresh-interval", "300", "--replace-refresh-interval")
    assert box.read()["statusLine"]["refreshInterval"] == 300
    box.run("uninstall", "--yes")
    assert box.read()["statusLine"] == {"type": "command", "command": "echo hi", "refreshInterval": 5}


def test_old_versions_are_refused_not_upgraded(box):
    box.set_version("2.1.79")
    assert "2.1.80" in box.install(check=1).stderr
    box.set_version("2.1.96")
    assert "2.1.97" in box.install("--refresh-interval", "300", check=1).stderr
    box.set_version("garbage")
    box.install(check=1)
    assert not box.settings.exists()
    assert set(box.claude_log.read_text().split()) == {"--version"}


@pytest.mark.parametrize(
    "content",
    [
        "{ // comment\n}",
        '{"a": 1, "a": 2}',
        "[]",
        '{"statusLine": "echo"}',
        '{"statusLine": {"type": "other", "command": "x"}}',
        '{"disableAllHooks": true}',
        f'{{"statusLine": {{"type": "command", "command": "wrapper {APP}"}}}}',
    ],
)
def test_unsafe_settings_are_left_untouched(box, content):
    box.write(content)
    assert "Error:" in box.install(check=1).stderr
    assert box.settings.read_text() == content
    assert not box.data.exists()


@pytest.mark.parametrize("policy", [{"statusLine": {}}, {"allowManagedHooksOnly": True}, {"disableAllHooks": True}])
def test_managed_policy_stops_installation(module, box, policy):
    if policy == {"statusLine": {}}:
        policy = {"statusLine": {"type": "command", "command": "corp"}}
    directory = Path(module.MANAGED_DIR) / "managed-settings.d"
    directory.mkdir(parents=True)
    (directory / "10-corp.json").write_text(json.dumps(policy))
    with pytest.raises(module.CollectorError, match="managed settings"):
        module.main(["install", "--yes", "--claude", str(box.bin / "claude")])
    assert not box.settings.exists()


def test_project_overrides_are_reported(box):
    (box.project / ".claude").mkdir()
    (box.project / ".claude/settings.json").write_text('{"statusLine": {"type": "command", "command": "x"}}')
    assert "overrides yours" in box.run("install", "--dry-run").stdout


def test_custom_config_directory_and_symlinked_settings(box):
    dotfiles = box.home / "dotfiles"
    dotfiles.mkdir()
    (dotfiles / "claude.json").write_text('{"model": "x"}')
    custom = box.home / "custom"
    custom.mkdir()
    (custom / "settings.json").symlink_to(dotfiles / "claude.json")
    box.env["CLAUDE_CONFIG_DIR"] = str(custom)
    box.install()
    assert (custom / "settings.json").is_symlink()
    assert "statusLine" in json.loads((dotfiles / "claude.json").read_text())
    assert not box.settings.exists()


def test_a_concurrent_settings_edit_is_detected(module, box, monkeypatch):
    box.write({"a": 1})
    real = module._copy_self

    def edit_meanwhile():
        real()
        box.write({"a": 2})

    monkeypatch.setattr(module, "_copy_self", edit_meanwhile)
    with pytest.raises(module.CollectorError, match="changed while"):
        module.main(["install", "--yes", "--claude", str(box.bin / "claude")])
    assert box.read() == {"a": 2}
    assert not Path(module.manifest_path()).exists()


def test_failed_write_leaves_the_original(module, box, monkeypatch):
    box.write({"a": 1})

    def fail(source, target):
        if target == str(box.settings):
            raise OSError("disk")
        return real(source, target)

    real = os.replace
    monkeypatch.setattr(module.os, "replace", fail)
    with pytest.raises(module.CollectorError, match="could not be written"):
        module.main(["install", "--yes", "--claude", str(box.bin / "claude")])
    assert box.read() == {"a": 1}
    assert [path.name for path in box.settings.parent.iterdir()] == ["settings.json"]


def test_uninstall_keeps_later_edits_and_stops_on_conflict(box):
    box.write({"statusLine": {"type": "command", "command": "echo old"}})
    box.install("--refresh-interval", "300")
    value = box.read()
    value["model"] = "later"
    value["statusLine"]["padding"] = 3
    box.write(value)
    assert "changed after installation" in box.run("rollback", "--yes", check=1).stderr
    box.run("uninstall", "--yes")
    assert box.read() == {"statusLine": {"type": "command", "command": "echo old", "padding": 3}, "model": "later"}

    box.install()
    mine = {"statusLine": {"type": "command", "command": "echo mine"}}
    box.write(mine)
    assert "Conflict" in box.run("uninstall", "--yes", check=1).stderr
    assert box.read() == mine
    box.run("uninstall", "--yes", "--keep-settings")
    assert box.read() == mine


def test_rollback_restores_the_exact_file(box):
    original = '{ "statusLine" : {"command":"echo hi","type":"command"} }'
    box.write(original)
    box.install()
    box.run("rollback", "--yes")
    assert box.settings.read_text() == original
    assert "nothing to roll back" in box.run("rollback", "--yes", check=1).stderr


def test_rollback_stays_refused_after_reinstalling_over_other_edits(box):
    box.write({"a": 1})
    box.install()
    box.write({**box.read(), "b": 2})
    box.install("--refresh-interval", "300")
    box.run("rollback", "--yes", check=1)
    box.run("uninstall", "--yes")
    assert box.read() == {"a": 1, "b": 2}


def test_disable_and_uninstall_keep_the_original_status_line(box):
    box.write({"statusLine": {"type": "command", "command": "echo mine"}})
    box.install()
    command = box.read()["statusLine"]["command"]
    box.run("disable")
    assert box.callback().stdout == b"mine\n"
    assert box.spool == []
    box.run("enable")
    box.callback()
    assert len(box.spool) == 1
    box.run("uninstall", "--yes")
    # A session that has not reloaded its settings still runs the old command.
    assert box.callback(status_input(50), command=command).stdout == b"mine\n"
    assert len(box.spool) == 1


def test_purge_removes_the_credential(box, server):
    box.configure(server.url)
    box.install()
    box.run("uninstall", "--yes", "--purge")
    assert not (box.home / ".config" / APP / "config.json").exists()
    assert not box.state.exists()


def test_documented_manual_integration(box):
    box.data.mkdir(parents=True)
    (box.data / SCRIPT.name).write_bytes(SCRIPT.read_bytes())
    (box.data / "install.json").write_text('{"manual": true}')
    command = (
        "input=$(cat)\n"
        f"printf '%s' \"$input\" | python3 -I -S ~/.local/share/{APP}/{SCRIPT.name} statusline /bin/sh >/dev/null 2>&1\n"
        "printf '%s' \"$input\" | wc -c"
    )
    raw = json.dumps(status_input()).encode()
    assert int(box.callback(raw, command=command).stdout) == len(raw)
    assert len(box.spool) == 1
    assert "manual" in box.run("status").stdout
    assert "manual integration" in box.run("uninstall", "--yes", check=1).stderr


# --- sender -------------------------------------------------------------------------


def test_delivery_matches_the_ingestion_schema(box, server):
    box.configure(server.url)
    box.install()
    box.callback()
    box.run("send")
    ((path, headers, body),) = server.received
    assert path == "/api/v1/ingest/claude-code"
    assert headers["Authorization"] == f"Bearer {TOKEN}"
    assert b"SECRET" not in body
    parsed = _parse_payload(body)
    assert parsed is not None and len(parsed.snapshots) == 1 and parsed.last_payload_at
    assert box.spool == []


def test_configuration_is_private_and_refuses_unsafe_urls(box):
    for url in (
        "http://example.com",
        "https://user:pw@example.com",
        "https://example.com/?token=x",
        "ftp://example.com",
        "example.com",
    ):
        done = box.run("configure", "--url", url, "--token-stdin", stdin=TOKEN, check=1)
        assert TOKEN not in done.stdout + done.stderr
    assert (
        "credential"
        in box.run("configure", "--url", "https://example.com", "--token-stdin", stdin="sk-ant-x", check=1).stderr
    )
    box.configure("https://example.com/base/")
    path = box.home / ".config" / APP / "config.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert json.loads(path.read_text())["url"] == "https://example.com/base"
    path.chmod(0o644)
    assert "mode 600" in box.run("test", check=1).stderr


def test_redirects_never_forward_the_credential(box, server):
    box.configure(server.url)
    server.answer = (307, {"Location": server.url + "/elsewhere"}, b"")
    assert "HTTP 307" in box.run("test", check=1).stderr
    assert len(server.received) == 1


@pytest.mark.parametrize("code", [401, 403, 429, 500, 503])
def test_outages_keep_the_queue_and_reveal_nothing(box, server, code):
    box.configure(server.url)
    box.install()
    box.callback()
    server.answer = (code, {}, b'{"detail":"' + TOKEN.encode() + b'"}')
    done = box.run("send", check=1)
    assert TOKEN not in done.stdout + done.stderr + box.run("status").stdout
    assert len(box.spool) == 1


def test_refused_payloads_are_dropped_but_clock_skew_is_not(box, server):
    box.configure(server.url)
    box.install()
    box.callback()
    server.answer = (422, {}, b'{"detail":"clock_skew"}')
    assert "clock" in box.run("send", check=1).stderr
    assert len(box.spool) == 1
    server.answer = (422, {}, b'{"detail":"invalid_payload"}')
    box.run("send", check=1)
    assert box.spool == []


def test_tampered_and_outdated_queue_files_are_not_sent(box, server):
    box.configure(server.url)
    box.install()
    box.callback()
    now = int(time.time())
    reading = {"used_percentage": 5, "resets_at": now + 100}
    files = {
        "1.json": "not json",
        "2.json": json.dumps({"captured_at": now - 49 * 3600, "five_hour": reading}),
        "3.json": json.dumps({"captured_at": now, "five_hour": {**reading, "note": "SECRET"}, "cwd": "SECRET"}),
        "4.json": json.dumps({"captured_at": now, "pad": "x" * 2000}),
    }
    for name, text in files.items():
        (box.state / "spool" / name).write_text(text)
    box.run("send")
    body = server.received[0][2]
    assert b"SECRET" not in body
    assert len(json.loads(body)["snapshots"]) == 2
    assert box.spool == []


def test_prolonged_failure_backs_off_then_recovers(module, box, server, monkeypatch):
    """Hours of failure in virtual time: bounded attempts, bounded queue."""
    box.configure(server.url)
    clock = {"now": 1000.0}
    waits = []

    class Done(Exception):
        pass

    def pause(seconds):
        waits.append(seconds)
        clock["now"] += seconds
        if clock["now"] > 1000 + 6 * 3600 and server.answer[0] == 503:
            server.answer = (200, {}, b'{"status":"ok"}')
        if server.answer[0] == 200 and not module.spool_files():
            raise Done

    monkeypatch.setattr(module, "_pause", pause)
    monkeypatch.setattr(module.time, "monotonic", lambda: clock["now"])
    server.answer = (503, {}, b"")
    for step in range(30):
        module.record(json.dumps(status_input(five=step)).encode())
    queued = len(module.spool_files())
    with pytest.raises(Done):
        module.run()
    assert queued == 30
    failures = [wait for wait in waits if wait > module.IDLE_INTERVAL * 1.2]
    assert max(waits) <= module.BACKOFF_MAX * 1.2
    assert len(failures) < 45  # about 24 at the cap plus the ramp
    assert module.spool_files() == []


def test_only_one_sender_runs(box, server):
    box.configure(server.url)
    process = subprocess.Popen(
        [sys.executable, str(SCRIPT), "run"], env=box.env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    try:
        deadline = time.monotonic() + 10
        while not server.received and time.monotonic() < deadline:
            time.sleep(0.05)
        assert json.loads(server.received[0][2])["snapshots"] == []  # a heartbeat alone
        assert "already running" in box.run("run", check=1).stderr
    finally:
        process.terminate()
        process.wait(timeout=10)


def test_source_has_no_anthropic_or_credential_access():
    text = SCRIPT.read_text()
    for forbidden in ("anthropic.com", "claude.ai", ".credentials", "setup-token", "ANTHROPIC_", "CLAUDE_CODE_OAUTH"):
        assert forbidden not in text
    # The CLI is only ever asked for its version.
    assert text.count("subprocess.run(") == 1 and '[path, "--version"]' in text


def test_service_unit_is_valid_and_secret_free(box, server):
    box.configure(server.url)
    box.install()
    unit = box.run("service", "--print-only").stdout
    assert f'"{box.data}/claude_code_collector.py" run' in unit
    assert TOKEN not in unit and server.url not in unit
