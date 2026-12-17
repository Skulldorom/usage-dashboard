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
EPOCH, NEXT_EPOCH = "a" * 32, "b" * 32
APP = "usage-dashboard-claude-collector"


def accept(epoch=EPOCH, reset_age=None):
    body = {"status": "ok", "epoch": epoch, "reset_age_seconds": reset_age}
    return 200, {}, json.dumps(body).encode()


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


# A process named "claude", like the real one (PR_SET_NAME is 15).
SESSION = (
    "import ctypes, subprocess, sys; ctypes.CDLL(None).prctl(15, b'claude'); "
    "sys.exit(subprocess.run(sys.argv[1:]).returncode)"
)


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
        self.env = {"SHELL": "/bin/bash", "HOME": str(self.home), "PATH": f"{self.bin}:/usr/bin:/bin", "MARK": "kept"}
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

    def callback(self, data=None, shell="/bin/bash", command=None, env=None, new_session=False):
        """Run the configured command the way Claude Code does.

        The parent process stands for the Claude Code session: this test run, or
        with ``new_session`` one that started just now.
        """
        command = command or self.read()["statusLine"]["command"]
        raw = data if isinstance(data, bytes) else json.dumps(status_input() if data is None else data).encode()
        prefix = [sys.executable, "-c", SESSION] if new_session else []
        return subprocess.run(
            [*prefix, shell, "-c", command], env={**self.env, **(env or {})}, input=raw, capture_output=True, timeout=30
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
    httpd.answer = accept()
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
    assert set(value) == {"captured_at", "epoch", "five_hour", "seven_day"}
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
        assert set(json.loads(entry.read_text())) == {"captured_at", "epoch", "five_hour", "seven_day"}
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
    assert "+ command: run the collector" in done.stdout and "statusLine" in done.stdout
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
    box.run("test")
    box.install()
    box.callback()
    box.run("send")
    path, headers, body = server.received[-1]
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
    box.run("test")
    box.install()
    box.callback()
    now = int(time.time())
    reading = {"used_percentage": 5, "resets_at": now + 100}
    files = {
        "1.json": "not json",
        "2.json": json.dumps({"captured_at": now - 49 * 3600, "epoch": EPOCH, "five_hour": reading}),
        "3.json": json.dumps(
            {"captured_at": now, "epoch": EPOCH, "five_hour": {**reading, "note": "SECRET"}, "cwd": "SECRET"}
        ),
        "4.json": json.dumps({"captured_at": now, "pad": "x" * 2000}),
    }
    for name, text in files.items():
        (box.state / "spool" / name).write_text(text)
    box.run("send")
    body = server.received[-1][2]
    assert b"SECRET" not in body
    assert len(json.loads(body)["snapshots"]) == 2
    assert box.spool == []


def test_prolonged_failure_backs_off_then_recovers(module, box, server, monkeypatch):
    """Hours of failure in virtual time: bounded attempts, bounded queue."""
    box.configure(server.url)
    module.deliver(module.load_config())
    clock = {"now": 1000.0}
    waits = []

    class Done(Exception):
        pass

    def pause(seconds):
        waits.append(seconds)
        clock["now"] += seconds
        if clock["now"] > 1000 + 6 * 3600 and server.answer[0] == 503:
            server.answer = accept()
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
    assert text.count('[path, "--version"]') == 1


# --- dashboard reset and account switch ---------------------------------------------


def test_reset_drops_the_queue_and_ignores_sessions_opened_before_it(box, server):
    box.write({"statusLine": {"type": "command", "command": "echo mine"}})
    box.configure(server.url)
    box.run("test")
    box.install()
    box.callback(status_input(five=80))
    assert len(box.spool) == 1

    server.answer = accept(NEXT_EPOCH, 0.0)
    assert "queue was cleared" in box.run("send").stdout
    assert json.loads(server.received[-1][2])["epoch"] == EPOCH
    assert box.spool == []

    # The old session re-reports its cache for as long as it stays open, also
    # after the resend interval and with a new capture time.
    for reading in (80, 81):
        seen = json.loads((box.state / "callback.json").read_text())
        (box.state / "callback.json").write_text(json.dumps({**seen, "seen": {}}))
        assert box.callback(status_input(five=reading)).stdout == b"mine\n"
    assert box.spool == []
    assert "opened before the last quota reset" in box.run("status").stdout

    assert box.callback(status_input(five=3), new_session=True).stdout == b"mine\n"
    (entry,) = box.spool
    assert json.loads(entry.read_text())["epoch"] == NEXT_EPOCH
    assert "opened before" not in box.run("status").stdout


def test_reset_learned_late_still_accepts_sessions_opened_after_it(module, box, server):
    """Offline collector: only the age of the reset counts, not when it is heard of."""
    box.configure(server.url)
    module.deliver(module.load_config())
    _, now = module._boot_clock()
    server.answer = accept(NEXT_EPOCH, now - module._session_start(True) + 60)  # reset 60 s before this session
    module.deliver(module.load_config())
    module.record(json.dumps(status_input()).encode())
    assert len(module.spool_files()) == 1


def test_sync_confirms_the_reset_before_claude_code_is_reopened(box, server):
    box.configure(server.url)
    box.install()
    assert "never reset" in box.run("sync").stdout
    box.callback(status_input(five=80))

    # Reset on the dashboard, but a session opens before this machine knows.
    server.answer = accept(NEXT_EPOCH, 0.0)
    box.callback(status_input(five=3), new_session=True)
    assert {json.loads(path.read_text())["epoch"] for path in box.spool} == {EPOCH}

    done = box.run("sync")
    assert "Synchronized" in done.stdout and "You can open Claude Code now" in done.stdout
    sent = [json.loads(request[2]) for request in server.received[-2:]]
    assert [item["epoch"] for item in sent] == [EPOCH, NEXT_EPOCH]  # switched, then confirmed
    assert [item["snapshots"] for item in sent] == [[], []]
    assert box.spool == []

    # The first reading of a session opened now counts, even with the same values.
    box.callback(status_input(five=3), new_session=True)
    (entry,) = box.spool
    assert json.loads(entry.read_text())["epoch"] == NEXT_EPOCH


def test_sync_never_claims_success_without_confirmation(module, box, server, monkeypatch):
    box.configure(server.url)
    box.run("test")
    server.answer = (503, {}, b"")
    failed = box.run("sync", check=1)
    assert "Do not open Claude Code yet" in failed.stderr
    assert "Synchronized" not in failed.stdout

    server.answer = accept(NEXT_EPOCH, 0.0)
    monkeypatch.setattr(module, "adopt_epoch", lambda *args: None)  # the switch does not stick
    with pytest.raises(module.CollectorError, match="Not synchronized"):
        module.sync(None)


def test_a_late_answer_cannot_undo_a_newer_switch(module, box, server):
    box.configure(server.url)
    module.deliver(module.load_config())
    module.adopt_epoch(NEXT_EPOCH, 0.0, EPOCH)
    module.adopt_epoch("c" * 32, 5.0, EPOCH)  # an answer to a request sent before the switch
    assert module.read_epoch()[0] == NEXT_EPOCH


def test_session_boundary_is_conservative(module, monkeypatch):
    boot, now = module._boot_clock()
    start = module._session_start(True)
    assert module._session_allowed(None, True)
    assert not module._session_allowed({"boot_id": boot, "at": start}, True)  # same tick
    assert module._session_allowed({"boot_id": boot, "at": start - 0.01}, True)
    assert module._session_allowed({"boot_id": "earlier boot", "at": now + 99}, True)
    assert not module._session_allowed({"boot_id": boot}, True)  # damaged state
    monkeypatch.setattr(module, "_process", lambda pid: (_ for _ in ()).throw(OSError()))
    assert not module._session_allowed({"boot_id": boot, "at": 0.0}, True)


def test_manual_integration_needs_a_named_session(module, monkeypatch):
    tree = {os.getpid(): (b"python3", 20, 500.0), 20: (b"sh", 10, 499.0), 10: (b"claude", 1, 100.0)}
    monkeypatch.setattr(module, "_process", lambda pid: tree.get(pid, (b"init", 0, 0.0)))
    assert module._session_start(False) == 100.0  # not the short-lived shell
    tree[10] = (b"something", 1, 100.0)
    assert module._session_start(False) is None
    assert module._session_start(True) == 499.0


def test_pointing_at_another_provider_starts_clean(module, box, server):
    box.configure(server.url)
    module.deliver(module.load_config())
    module.record(json.dumps(status_input()).encode())
    server.answer = accept(NEXT_EPOCH)  # a provider that was never reset
    assert module.deliver(module.load_config()) is True
    assert module.spool_files() == []
    _, boundary = module.read_epoch()
    assert not module._session_allowed(boundary, True)


def test_a_failed_switch_is_retried_without_leaking_old_readings(module, box, server, monkeypatch):
    box.configure(server.url)
    module.deliver(module.load_config())
    module.record(json.dumps(status_input()).encode())
    server.answer = accept(NEXT_EPOCH, 1.0)
    real = module._remove_spooled
    monkeypatch.setattr(module, "_remove_spooled", lambda names: (_ for _ in ()).throw(OSError("crash")))
    with pytest.raises(OSError):
        module.send_once(module.load_config())
    monkeypatch.setattr(module, "_remove_spooled", real)
    module.send_once(module.load_config(), heartbeat=True)
    last = json.loads(server.received[-1][2])
    assert (last["epoch"], last["snapshots"]) == (NEXT_EPOCH, [])


@pytest.mark.parametrize(
    "body",
    [{"status": "ok"}, {"status": "ok", "epoch": "x"}, {"status": "ok", "epoch": EPOCH, "reset_age_seconds": -1}],
)
def test_unexpected_answers_keep_the_queue(box, server, body):
    box.configure(server.url)
    box.install()
    box.callback()
    server.answer = (200, {}, json.dumps(body).encode())
    box.run("send", check=1)
    assert len(box.spool) == 1


# --- preview, wrapper failures, interruption ----------------------------------------


def test_preview_shows_no_settings_content(box):
    secret = "sk-synthetic-SECRET"
    settings = {
        "env": {"ANTHROPIC_API_KEY": secret, "DB_URL": f"postgres://u:{secret}@h/db"},
        "apiKeyHelper": f"echo {secret}",
        "statusLine": {"type": "command", "command": f"curl -H 'Authorization: {secret}' x", "refreshInterval": 5},
        "model": secret,
    }
    box.write(settings)
    outputs = [
        box.run("install", "--dry-run"),
        box.run("install", "--dry-run", "--refresh-interval", "300", check=1),
        box.run("install", "--dry-run", "--refresh-interval", "300", "--replace-refresh-interval"),
        box.install(),
        box.install(),
        box.run("status"),
        box.run("uninstall", "--yes"),
    ]
    for done in outputs:
        text = done.stdout + done.stderr
        assert "SECRET" not in text and "env" not in text.split() and "curl" not in text
    assert "refreshInterval: 300" in outputs[2].stdout
    assert box.read() == settings
    (backup,) = box.data.glob("settings-backup-*")
    assert secret in backup.read_text() and stat.S_IMODE(backup.stat().st_mode) == 0o600


@pytest.mark.parametrize("damage", ["", "{", "[]", "null", '{"state_dir": 5}', '{"state_dir": "relative"}', None])
def test_a_damaged_install_record_keeps_the_status_line(box, damage):
    box.write({"statusLine": {"type": "command", "command": "cat; exit 4"}})
    box.install()
    record = box.data / "install.json"
    record.unlink() if damage is None else record.write_text(damage)
    done = box.callback({"a": 1})
    assert (done.returncode, done.stdout, done.stderr) == (4, b'{"a": 1}', b"")


def test_a_damaged_install_record_is_never_acted_on(box):
    box.write({"statusLine": {"type": "command", "command": "echo mine"}})
    box.install()
    before = box.settings.read_text()
    for damage in ("{", json.dumps({"settings_path": str(box.settings)})):
        (box.data / "install.json").write_text(damage)
        for command in ("install", "uninstall", "rollback"):
            assert "damaged" in box.run(command, "--yes", check=1).stderr
    (box.data / "install.json").unlink()
    assert "record is missing" in box.run("uninstall", "--yes", check=1).stderr
    assert box.settings.read_text() == before


def test_the_status_line_survives_losing_the_collector(box):
    box.write({"statusLine": {"type": "command", "command": 'cat; echo "$0"; exit 5'}})
    box.install()
    (box.data / SCRIPT.name).unlink()
    for shell in ("/bin/sh", "/bin/bash"):
        done = box.callback({"a": 1}, shell=shell)
        assert (done.returncode, done.stdout, done.stderr) == (5, f'{{"a": 1}}{shell}\n'.encode(), b"")


@pytest.mark.parametrize("size", [10, 300_000, 3_000_000])
def test_no_anonymous_memory(size):
    """memfd_create blocked: a pipe, and for huge input a child process."""
    code = (
        "import importlib.util, os, sys\n"
        f"spec = importlib.util.spec_from_file_location('c', {str(SCRIPT)!r})\n"
        "c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)\n"
        "def blocked(*a): raise OSError('blocked')\n"
        "os.memfd_create = blocked\n"
        "sys.exit(c.hand_over('wc -c; exit 6', '/bin/bash', sys.stdin.buffer.read()))\n"
    )
    done = subprocess.run([sys.executable, "-c", code], input=b"x" * size, capture_output=True, timeout=30)
    assert (done.returncode, int(done.stdout), done.stderr) == (6, size, b"")


def test_unsupported_login_shell_is_refused(box):
    box.write({"statusLine": {"type": "command", "command": "echo mine"}})
    before = box.settings.read_text()
    box.env["SHELL"] = "/usr/bin/fish"
    assert "login shell is fish" in box.install(check=1).stderr
    assert box.settings.read_text() == before and not box.data.exists()


def test_preflight_stops_an_incompatible_machine(module, box, monkeypatch):
    box.write({"a": 1})
    monkeypatch.setenv("SHELL", "/bin/bash")
    monkeypatch.setattr(module, "callback_command", lambda original="": "echo broken")
    with pytest.raises(module.CollectorError, match="did not behave the same"):
        module.main(["install", "--yes", "--claude", str(box.bin / "claude")])
    assert box.read() == {"a": 1} and not Path(module.manifest_path()).exists()


@pytest.mark.parametrize("moment", ["_copy_self", "preflight", "save_settings"])
def test_interrupted_installation_can_be_repeated_and_undone(module, box, monkeypatch, moment):
    original = {"a": 1, "statusLine": {"type": "command", "command": "echo mine"}}
    box.write(original)
    monkeypatch.setenv("SHELL", "/bin/bash")
    before = box.settings.read_bytes()
    with monkeypatch.context() as patch:
        patch.setattr(module, moment, lambda *args: (_ for _ in ()).throw(KeyboardInterrupt()))
        with pytest.raises(KeyboardInterrupt):
            module.main(["install", "--yes", "--claude", str(box.bin / "claude")])
    assert box.settings.read_bytes() == before
    box.install()
    assert box.callback().stdout == b"mine\n"
    box.run("rollback", "--yes")
    assert box.settings.read_bytes() == before


# --- service lifecycle (fake systemctl; a real one is covered manually) -------------

FAKE_SYSTEMCTL = """#!/usr/bin/env python3
import json, os, signal, subprocess, sys, time
state = os.path.join(os.environ["FAKE_STATE"], "state.json")
data = json.load(open(state)) if os.path.exists(state) else {"log": [], "pid": None, "enabled": False}
args = [a for a in sys.argv[1:] if a not in ("--user", "--no-pager")]
assert "--user" in sys.argv
unit = os.path.join(os.environ["HOME"], ".config/systemd/user/usage-dashboard-claude-collector.service")
mode = os.environ.get("FAKE_MODE", "")
if mode == "no-bus":
    sys.exit("Failed to connect to bus")
if args[0] != "show":
    data["log"].append(args)
    assert args[0] in ("daemon-reload", "reset-failed") or args[-1] == os.path.basename(unit)
code = 0
if args[0] == "restart":
    if data["pid"]:
        os.kill(data["pid"], signal.SIGTERM)
        time.sleep(0.5)
    exec_line = [l for l in open(unit) if l.startswith("ExecStart=")][0][10:]
    import shlex
    child = subprocess.Popen(shlex.split(exec_line), stdin=-3, stdout=-3, stderr=-3, start_new_session=True)
    data["pid"] = child.pid
elif args[0] == "enable":
    data["enabled"] = True
elif args[0] in ("disable", "stop"):
    if mode == "stuck":
        code = 1
        print("Job failed")
    else:
        data["enabled"] = False
        if data["pid"]:
            try: os.kill(data["pid"], signal.SIGTERM)
            except ProcessLookupError: pass
            data["pid"] = None
elif "--property=ActiveState" in args:
    print("active" if data["pid"] else "inactive")
elif "--property=FragmentPath" in args:
    print(unit if os.path.exists(unit) else "")
json.dump(data, open(state, "w"))
sys.exit(code)
"""


@pytest.fixture
def systemd(box, tmp_path):
    fake = box.bin / "systemctl"
    fake.write_text(FAKE_SYSTEMCTL.replace("/usr/bin/env python3", sys.executable))
    fake.chmod(0o755)
    (tmp_path / "systemd").mkdir()
    box.env["FAKE_STATE"] = str(tmp_path / "systemd")
    box.unit = box.home / ".config/systemd/user" / f"{APP}.service"

    def state():
        return json.loads((tmp_path / "systemd/state.json").read_text())

    yield state
    box.env.pop("FAKE_MODE", None)
    subprocess.run([str(fake), "--user", "stop", f"{APP}.service"], env=box.env, capture_output=True)


def wait_for(condition):
    deadline = time.monotonic() + 10
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert condition()


def test_service_runs_and_purge_stops_it_first(box, server, systemd):
    box.configure(server.url)
    box.install()
    box.run("service")
    wait_for(lambda: server.received)
    assert systemd()["enabled"] and "already running" in box.run("run", check=1).stderr
    box.run("service")  # repeating replaces the running one
    command = box.read()["statusLine"]["command"]
    box.run("uninstall", "--yes", "--purge")
    steps = [step[0] for step in systemd()["log"]]
    assert steps[-3:] == ["disable", "daemon-reload", "reset-failed"]
    assert not box.unit.exists() and not box.state.exists()
    assert not (box.home / ".config" / APP / "config.json").exists()
    assert box.callback(command=command).returncode == 0  # a session with the old command
    assert not box.state.exists()
    box.run("uninstall", "--yes", "--purge")  # repeatable


def test_a_service_that_will_not_stop_blocks_the_purge(box, server, systemd):
    box.configure(server.url)
    box.install()
    box.run("service")
    box.env["FAKE_MODE"] = "stuck"
    assert "could not be stopped: Job failed" in box.run("uninstall", "--yes", "--purge", check=1).stderr
    assert (box.home / ".config" / APP / "config.json").exists() and box.unit.exists()
    box.env["FAKE_MODE"] = ""
    box.run("uninstall", "--yes", "--purge")
    assert not box.unit.exists() and not box.state.exists()


def test_removal_without_a_systemd_session(box, server, systemd):
    box.configure(server.url)
    box.install()
    box.run("service")
    wait_for(lambda: (box.state / "sender.lock").exists())
    box.env["FAKE_MODE"] = "no-bus"
    assert "cannot be reached" in box.run("uninstall", "--yes", "--purge", check=1).stderr
    assert box.unit.exists() and (box.home / ".config" / APP / "config.json").exists()
    os.kill(systemd()["pid"], signal.SIGKILL)
    box.run("uninstall", "--yes", "--purge")
    assert not box.unit.exists() and not box.state.exists()


def test_service_needs_systemd_and_leaves_foreign_units_alone(box, server, systemd):
    box.configure(server.url)
    box.install()
    box.env["FAKE_MODE"] = "no-bus"
    assert "no service was installed" in box.run("service", check=1).stderr
    assert not box.unit.exists()
    box.env["FAKE_MODE"] = ""
    box.unit.parent.mkdir(parents=True)
    box.unit.write_text("[Service]\nExecStart=/bin/true\n")
    assert "not written by this tool" in box.run("service", check=1).stderr
    assert "not written by this tool" in box.run("uninstall", "--yes", "--purge", check=1).stderr
    assert box.unit.read_text().startswith("[Service]")


def test_uninstall_without_systemctl(box, server):
    box.configure(server.url)
    box.install()
    tools = box.home.parent / "tools"
    tools.mkdir()
    (tools / "claude").symlink_to(box.bin / "claude")
    box.env["PATH"] = str(tools)
    box.run("uninstall", "--yes", "--purge")
    assert not box.state.exists()


def test_service_unit_is_valid_and_secret_free(box, server):
    box.configure(server.url)
    box.install()
    unit = box.run("service", "--print-only").stdout
    assert not (box.home / ".config/systemd").exists()
    assert f'"{box.data}/claude_code_collector.py" run' in unit
    assert TOKEN not in unit and server.url not in unit
