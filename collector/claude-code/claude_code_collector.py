#!/usr/bin/env python3
"""Usage Dashboard collector for Claude Code subscription quota (Linux).

Claude Code runs a configured status-line command and hands it JSON on stdin.
Two separate processes use that:

``statusline``  Runs inside Claude Code. Copies the documented five-hour and
                weekly quota fields into a small local spool, then *becomes* the
                status-line command you already had. No network, no credential.
``run``         A background sender. Delivers the spool and a heartbeat to your
                own Usage Dashboard over HTTPS.

It never reads Claude credentials, contacts Anthropic, or sends a prompt.
Standard library only, Python 3.9+. Run with ``--help`` for the workflow.
"""

import json
import os
import sys
import time

VERSION = "1.0.0"
PROTOCOL = 1
APP = "usage-dashboard-claude-collector"
MIN_CLAUDE_VERSION = (2, 1, 80)  # first release with status-line rate_limits
MIN_REFRESH_VERSION = (2, 1, 97)  # first release with refreshInterval
WINDOWS = ("five_hour", "seven_day")

MAX_STDIN_PARSE = 1024 * 1024
SPOOL_LIMIT = 200
SPOOL_FILE_BYTES = 1024
SPOOL_MAX_AGE = 48 * 3600
RESEND_AFTER = 15 * 60
SEEN_LIMIT = 32
LOCK_WAIT = 0.05

SEND_BATCH = 20
HEARTBEAT_INTERVAL = 300
IDLE_INTERVAL = 5
BACKOFF_START = 5
BACKOFF_MAX = 900
HTTP_TIMEOUT = 10
TOKEN_PREFIX = "udc_"


class CollectorError(Exception):
    """An expected problem, shown to the operator without a traceback."""


# --------------------------------------------------------------------------
# Paths and small file helpers
# --------------------------------------------------------------------------


def _home():
    return os.path.expanduser("~")


def data_dir():
    base = os.environ.get("XDG_DATA_HOME") or os.path.join(_home(), ".local", "share")
    return os.path.join(base, APP)


_state_override = None


def state_dir():
    if _state_override:
        return _state_override
    base = os.environ.get("XDG_STATE_HOME") or os.path.join(_home(), ".local", "state")
    return os.path.join(base, APP)


def config_path():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(_home(), ".config")
    return os.path.join(base, APP, "config.json")


def manifest_path():
    return os.path.join(data_dir(), "install.json")


def spool_dir():
    return os.path.join(state_dir(), "spool")


def _private_dir(path):
    os.makedirs(path, mode=0o700, exist_ok=True)


def write_atomic(path, data, mode=0o600, durable=False, tmp_name=None):
    """Write via a same-directory temporary file so readers never see a part.

    Callers that hold a lock pass a fixed ``tmp_name``: Claude Code may kill the
    callback mid-write, and a reused name cannot pile up.
    """
    unique = ".%s.%d.%s.tmp" % (os.path.basename(path), os.getpid(), os.urandom(4).hex())
    tmp = os.path.join(os.path.dirname(path), tmp_name or unique)
    create = os.O_TRUNC if tmp_name else os.O_EXCL
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | create | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            if durable:
                os.fchmod(handle.fileno(), mode)
                os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json(path, limit=256 * 1024):
    """Return a JSON object from a regular file, or None when unusable."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as handle:
            data = handle.read(limit + 1)
        value = json.loads(data) if len(data) <= limit else None
    except (OSError, ValueError, RecursionError):
        return None
    return value if isinstance(value, dict) else None


def write_json(path, value, durable=False, tmp_name=None):
    write_atomic(path, (json.dumps(value, sort_keys=True) + "\n").encode(), durable=durable, tmp_name=tmp_name)


# --------------------------------------------------------------------------
# Status-line callback: local work only
# --------------------------------------------------------------------------


def extract_windows(payload, now):
    """Pick the allowlisted quota fields. Returns ``(windows, invalid)``.

    Absent and already reset windows are simply missing. A present window that
    does not match the documented schema is dropped and flagged, never repaired.
    """
    limits = payload.get("rate_limits")
    if limits is None:
        return {}, False
    if not isinstance(limits, dict):
        return {}, True
    windows, invalid = {}, False
    for name in WINDOWS:
        window = limits.get(name)
        if window is None:
            continue
        used = window.get("used_percentage") if isinstance(window, dict) else None
        resets_at = window.get("resets_at") if isinstance(window, dict) else None
        valid = (
            isinstance(used, (int, float))
            and not isinstance(used, bool)
            and 0 <= used <= 100  # also false for NaN and infinity
            and isinstance(resets_at, (int, float))
            and not isinstance(resets_at, bool)
            and 0 < resets_at < 2**40
            and resets_at == int(resets_at)
        )
        if not valid:
            invalid = True
        elif resets_at > now:
            windows[name] = {"used_percentage": used, "resets_at": int(resets_at)}
    return windows, invalid


def _lock(path, wait):
    import fcntl

    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    deadline = time.monotonic() + wait
    while True:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return fd
        except OSError:
            if time.monotonic() >= deadline:
                os.close(fd)
                return None
            time.sleep(0.005)


def spool_files():
    try:
        return sorted(name for name in os.listdir(spool_dir()) if name.endswith(".json") and name[0] != ".")
    except OSError:
        return []


def _remove_spooled(names):
    for name in names:
        try:
            os.unlink(os.path.join(spool_dir(), name))
        except FileNotFoundError:
            pass  # delivered or pruned by the other process


def record(raw, now=None):
    """Spool a changed quota reading. Bounded, atomic, safe across sessions."""
    now = time.time() if now is None else now
    if not raw or len(raw) > MAX_STDIN_PARSE:
        return
    payload = json.loads(raw)
    if not isinstance(payload, dict):
        return
    windows, invalid = extract_windows(payload, now)
    _private_dir(spool_dir())
    lock = _lock(os.path.join(state_dir(), "callback.lock"), LOCK_WAIT)
    if lock is None:
        return  # Another session is recording; the next callback catches up.
    try:
        seen_path = os.path.join(state_dir(), "callback.json")
        state = read_json(seen_path) or {}
        seen = state.get("seen")
        seen = {k: v for k, v in seen.items() if isinstance(v, (int, float))} if isinstance(seen, dict) else {}
        key = json.dumps(windows, sort_keys=True)
        # Several sessions can alternate between cached readings. Remembering
        # recent ones stops that from queueing endlessly; the occasional resend
        # lets a restored or reset dashboard recover.
        if windows and not 0 <= now - seen.get(key, 0) < RESEND_AFTER:
            names = spool_files()
            _remove_spooled(names[: max(0, len(names) - SPOOL_LIMIT + 1)])
            name = "%020d-%s.json" % (int(now * 1e6), os.urandom(4).hex())
            entry = dict(windows, captured_at=int(now))
            write_atomic(os.path.join(spool_dir(), name), json.dumps(entry).encode(), tmp_name=".entry.tmp")
            seen[key] = now
        newest = sorted(seen.items(), key=lambda item: item[1])[-SEEN_LIMIT:]
        state = {"last_payload_at": int(now), "invalid": invalid, "seen": dict(newest)}
        write_json(seen_path, state, tmp_name=".callback.tmp")
    finally:
        os.close(lock)


def _original_environment():
    """The environment Claude Code supplied, free of interpreter adjustments."""
    try:
        with open("/proc/self/environ", "rb") as handle:
            pairs = [item.split(b"=", 1) for item in handle.read().split(b"\0") if b"=" in item]
        return dict(pairs)
    except OSError:
        return dict(os.environb)


def hand_over(command, shell, raw):
    """Replace this process with the original status-line command.

    exec keeps the process ID, stdout, stderr, exit status and cancellation
    behaviour native. The input is replayed from anonymous memory, not disk.
    """
    import signal

    fd = os.memfd_create("statusline-input")
    view = memoryview(raw)
    while view:
        view = view[os.write(fd, view) :]
    os.lseek(fd, 0, os.SEEK_SET)
    os.dup2(fd, 0)
    # Python ignores these and an ignored signal would survive exec.
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
    known = os.path.basename(shell).lstrip("-") in {"sh", "bash", "dash", "zsh", "ksh"}
    if not known:
        shell = "/bin/sh"
    try:
        os.execvpe(shell, [shell, "-c", command], _original_environment())
    except OSError:
        os.execve("/bin/sh", ["/bin/sh", "-c", command], _original_environment())


def statusline(shell):
    global _state_override
    try:
        raw = sys.stdin.buffer.read()
    except OSError:
        raw = b""
    # Located next to this file: Claude Code's environment may differ from the
    # shell that installed it. The retired record serves sessions that have not
    # reloaded their settings since an uninstall.
    record_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "install.json")
    active = read_json(record_path)
    manifest = active or read_json(record_path + ".removed") or {}
    try:
        _state_override = manifest.get("state_dir")
        if active and not os.path.exists(os.path.join(state_dir(), "disabled")):
            record(raw)
    except Exception:  # noqa: BLE001 - monitoring must never break the status line
        pass
    command = manifest.get("original_command")
    if isinstance(command, str) and command.strip():
        hand_over(command, shell, raw)
    return 0


# --------------------------------------------------------------------------
# Sender configuration and transport
# --------------------------------------------------------------------------


def _is_loopback(host):
    return host in {"localhost", "127.0.0.1", "::1"}


def normalize_url(url):
    from urllib.parse import urlsplit

    try:
        parts = urlsplit(url.strip())
        host, _ = parts.hostname, parts.port
    except ValueError:
        raise CollectorError("The dashboard URL is not valid.") from None
    if not host or parts.username or parts.password or parts.query or parts.fragment:
        raise CollectorError("Use a plain dashboard URL without credentials, query or fragment.")
    if parts.scheme != "https" and not (parts.scheme == "http" and _is_loopback(host)):
        raise CollectorError("The dashboard URL must use https:// (http:// is accepted for localhost only).")
    return "%s://%s%s" % (parts.scheme, parts.netloc, parts.path.rstrip("/"))


def load_config():
    path = config_path()
    try:
        info = os.lstat(path)
    except OSError:
        raise CollectorError("Not configured yet. Run the configure command first.") from None
    if info.st_mode & 0o077 or info.st_uid != os.getuid():
        raise CollectorError("%s must be owned by you with mode 600." % path)
    config = read_json(path)
    if not config or not isinstance(config.get("token"), str) or not isinstance(config.get("url"), str):
        raise CollectorError("%s is damaged. Run the configure command again." % path)
    config["url"] = normalize_url(config["url"])
    return config


class DeliveryError(Exception):
    def __init__(self, reason, retry_after=None, drop=False):
        super().__init__(reason)
        self.reason, self.retry_after, self.drop = reason, retry_after, drop


def post(config, payload):
    """POST one payload. Certificates are always verified; redirects are refused."""
    import ssl
    import urllib.error
    import urllib.request
    from urllib.parse import urlsplit

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None  # never forward the credential elsewhere

    handlers = [NoRedirect()]
    try:
        handlers.append(
            urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=config.get("ca_file") or None))
        )
    except OSError:
        raise DeliveryError("the configured CA file cannot be read") from None
    if _is_loopback(urlsplit(config["url"]).hostname):
        handlers.append(urllib.request.ProxyHandler({}))
    request = urllib.request.Request(
        config["url"] + "/api/v1/ingest/claude-code",
        data=json.dumps(payload, allow_nan=False).encode(),
        headers={
            "Authorization": "Bearer " + config["token"],
            "Content-Type": "application/json",
            "User-Agent": "%s/%s" % (APP, VERSION),
        },
        method="POST",
    )
    try:
        with urllib.request.build_opener(*handlers).open(request, timeout=HTTP_TIMEOUT) as response:
            body = response.read(4096)
        result = json.loads(body)
        if not isinstance(result, dict) or result.get("status") != "ok":
            raise ValueError
        return result
    except urllib.error.HTTPError as exc:
        code = exc.code
        try:
            detail = str(json.loads(exc.read(4096)).get("detail"))
        except (OSError, ValueError, AttributeError):
            detail = ""
        exc.close()
        if code == 401:
            raise DeliveryError("the dashboard rejected the collector credential", BACKOFF_MAX) from None
        if code == 403:
            raise DeliveryError("the provider is disabled in the dashboard", BACKOFF_MAX) from None
        if code == 422 and detail == "clock_skew":
            raise DeliveryError("this machine's clock differs too much from the dashboard", BACKOFF_MAX) from None
        if code in (400, 413, 422):
            raise DeliveryError("the dashboard refused the payload (HTTP %d)" % code, drop=True) from None
        if code == 429:
            raise DeliveryError("the dashboard is rate limiting the collector", 60) from None
        raise DeliveryError("the dashboard answered HTTP %d" % code) from None
    except ssl.SSLError:
        raise DeliveryError("TLS certificate verification failed") from None
    except urllib.error.URLError as exc:
        tls = isinstance(exc.reason, ssl.SSLError)
        raise DeliveryError("TLS certificate verification failed" if tls else "the dashboard is unreachable") from None
    except (OSError, ValueError) as exc:
        # Exception text can quote the request; report only its type.
        raise DeliveryError("no usable response (%s)" % type(exc).__name__) from None
    except Exception as exc:  # noqa: BLE001 - http.client raises its own family
        raise DeliveryError("no usable response (%s)" % type(exc).__name__) from None


def _spool_entry(name, now):
    """Re-validate a spool file; return its allowlisted content or None."""
    entry = read_json(os.path.join(spool_dir(), name), SPOOL_FILE_BYTES)
    captured = entry.get("captured_at") if entry else None
    if isinstance(captured, bool) or not isinstance(captured, int) or not now - SPOOL_MAX_AGE < captured <= now:
        return None
    windows, invalid = extract_windows({"rate_limits": entry}, captured)
    return None if invalid or not windows else dict(windows, captured_at=captured)


def build_payload(now, entries=()):
    state = read_json(os.path.join(state_dir(), "callback.json")) or {}
    payload = {
        "protocol": PROTOCOL,
        "collector_version": VERSION,
        "sent_at": int(now),
        "snapshots": list(entries),
        "invalid": state.get("invalid") is True,
    }
    last = state.get("last_payload_at")
    if isinstance(last, int) and not isinstance(last, bool) and 0 < last <= now:
        payload["last_payload_at"] = last
    return payload


def send_once(config, heartbeat=False):
    """Deliver one batch. Returns True when anything was sent."""
    now = time.time()
    batch, entries = [], []
    for name in spool_files():
        if len(entries) == SEND_BATCH:
            break
        entry = _spool_entry(name, now)
        if entry is None:
            _remove_spooled([name])
        else:
            batch.append(name)
            entries.append(entry)
    if not entries and not heartbeat:
        return False
    try:
        post(config, build_payload(now, entries))
    except DeliveryError as exc:
        if exc.drop:
            _remove_spooled(batch)
        raise
    _remove_spooled(batch)
    return True


def _note(now, error=None):
    path = os.path.join(state_dir(), "sender.json")
    state = read_json(path) or {}
    state["last_attempt_at"] = int(now)
    state["last_error"] = error
    if error is None:
        state["last_success_at"] = int(now)
    write_json(path, state)


def _pause(seconds):
    """Sleep, but wake early when the operator saves a new configuration."""

    def stamp():
        try:
            return os.stat(config_path()).st_mtime_ns
        except OSError:
            return None

    before, deadline = stamp(), time.monotonic() + seconds
    while stamp() == before and time.monotonic() < deadline:
        time.sleep(min(IDLE_INTERVAL, max(0.0, deadline - time.monotonic())))


def run():
    import random

    _private_dir(state_dir())
    lock = _lock(os.path.join(state_dir(), "sender.lock"), 0)
    if lock is None:
        raise CollectorError("Another sender is already running.")
    load_config()  # fail early when misconfigured
    failures, next_heartbeat, last_error = 0, 0.0, None
    while True:
        delay = IDLE_INTERVAL
        if not os.path.exists(os.path.join(state_dir(), "disabled")):
            try:
                # Re-read so a rotated credential applies without a restart.
                if send_once(load_config(), heartbeat=time.monotonic() >= next_heartbeat):
                    next_heartbeat = time.monotonic() + HEARTBEAT_INTERVAL
                    _note(time.time())
                    if last_error:
                        print("Delivery recovered.", flush=True)
                failures, last_error = 0, None
            except (DeliveryError, CollectorError, OSError) as exc:
                reason = str(exc) if not isinstance(exc, OSError) else type(exc).__name__
                failures += 1
                backoff = min(BACKOFF_MAX, BACKOFF_START * 2 ** min(failures - 1, 10))
                delay = max(getattr(exc, "retry_after", None) or 0, backoff) * random.uniform(0.8, 1.2)
                if reason != last_error:
                    print("Delivery failed: %s. Retrying with backoff." % reason, file=sys.stderr, flush=True)
                last_error = reason
                try:
                    _note(time.time(), reason)
                except OSError:
                    pass
        _pause(delay)


# --------------------------------------------------------------------------
# Claude Code settings: narrow, byte-preserving edits
# --------------------------------------------------------------------------


def claude_dir():
    return os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(_home(), ".claude")


MANAGED_DIR = "/etc/claude-code"


def _unique(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("duplicate key")
    return value


def parse_settings(text, path):
    try:
        value = json.loads(text, object_pairs_hook=_unique)
    except (ValueError, RecursionError):
        raise CollectorError("%s is not plain JSON, so it was left untouched. Use manual integration." % path) from None
    if not isinstance(value, dict):
        raise CollectorError("%s does not contain a JSON object. Use manual integration." % path)
    return value


def read_settings(path):
    """Return ``(text, object)``; a missing file is ``(None, {})``."""
    try:
        with open(path, "rb") as handle:
            text = handle.read().decode("utf-8")
    except FileNotFoundError:
        return None, {}
    except (OSError, UnicodeDecodeError):
        raise CollectorError("%s could not be read as UTF-8 text." % path) from None
    return text, parse_settings(text, path)


def _members(text):
    """Spans of the top-level members of a valid JSON object."""
    decoder, spaces = json.JSONDecoder(), " \t\r\n"
    position, members = text.index("{") + 1, []

    def skip(index):
        while text[index] in spaces:
            index += 1
        return index

    position = skip(position)
    while text[position] != "}":
        start = position
        key, position = decoder.raw_decode(text, position)
        position = skip(skip(position) + 1)
        value_start = position
        _, position = decoder.raw_decode(text, position)
        members.append((key, start, value_start, position))
        position = skip(position)
        if text[position] == ",":
            position = skip(position + 1)
    return members


def _indent_of(text):
    members = _members(text) if text else []
    if members:
        line = text[text.rfind("\n", 0, members[0][1]) + 1 : members[0][1]]
        if line and not line.strip(" \t"):
            return line
    return "  "


def edit_status_line(text, raw_value):
    """Set (raw JSON text) or remove (None) top-level ``statusLine`` only."""
    if text is None or not text.strip():
        return None if raw_value is None else '{\n  "statusLine": %s\n}\n' % raw_value
    members = _members(text)
    for index, (key, start, value_start, end) in enumerate(members):
        if key != "statusLine":
            continue
        if raw_value is not None:
            return text[:value_start] + raw_value + text[end:]
        if index + 1 < len(members):
            return text[:start] + text[members[index + 1][1] :]
        if index:
            return text[: members[index - 1][3]] + text[end:]
        return text[: text.index("{") + 1] + text[end:].lstrip()
    if raw_value is None:
        return text
    indent = _indent_of(text)
    if members:
        end = members[-1][3]
        newline = "\n" + indent if "\n" in text else " "
        return text[:end] + "," + newline + '"statusLine": ' + raw_value + text[end:]
    brace = text.index("{") + 1
    return text[:brace] + "\n" + indent + '"statusLine": ' + raw_value + "\n" + text[brace:].lstrip()


def dump_value(value, text):
    indent = _indent_of(text)
    body = json.dumps(value, indent=indent, ensure_ascii=False)
    return body.replace("\n", "\n" + indent)


def raw_status_line(text):
    for key, _, value_start, end in _members(text) if text else []:
        if key == "statusLine":
            return text[value_start:end]
    return None


def save_settings(path, before, after, expected):
    """Replace settings atomically after proving only ``statusLine`` changed."""
    target = os.path.realpath(path)  # keep dotfile-manager symlinks intact
    if after is not None and parse_settings(after, path) != expected:
        raise CollectorError("Internal check failed; settings were not changed. Use manual integration.")
    current, _ = read_settings(path)
    if current != before:
        raise CollectorError("%s changed while this command was running. Nothing was modified; try again." % path)
    if after is None:
        if before is not None:
            os.unlink(target)
        return
    mode = 0o600
    if before is not None:
        info = os.stat(target)
        if info.st_uid != os.getuid():
            raise CollectorError("%s is not owned by you. Use manual integration." % target)
        mode = info.st_mode & 0o777
    os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
    try:
        write_atomic(target, after.encode("utf-8"), mode=mode, durable=True)
    except OSError as exc:
        raise CollectorError("%s could not be written (%s)." % (target, type(exc).__name__)) from None


def claude_version(binary=None):
    """Ask the installed CLI for its version. Nothing else is ever run."""
    import re
    import shutil
    import subprocess

    path = binary or shutil.which("claude")
    if not path:
        raise CollectorError("Claude Code was not found on PATH. Pass --claude /path/to/claude.")
    try:
        done = subprocess.run(
            [path, "--version"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=30,
            env=dict(os.environ, DISABLE_AUTOUPDATER="1"),
        )
        match = re.match(rb"\s*(\d+)\.(\d+)\.(\d+)", done.stdout)
    except (OSError, subprocess.SubprocessError):
        match = None
    if not match:
        raise CollectorError("The Claude Code version could not be determined.")
    return tuple(int(part) for part in match.groups())


def managed_settings():
    paths = [os.path.join(MANAGED_DIR, "managed-settings.json")]
    drop_in = os.path.join(MANAGED_DIR, "managed-settings.d")
    try:
        paths += [os.path.join(drop_in, name) for name in sorted(os.listdir(drop_in)) if name.endswith(".json")]
    except FileNotFoundError:
        pass
    except OSError:
        raise CollectorError("Managed settings exist but cannot be read, so policy is unknown.") from None
    return [(path, read_settings(path)[1]) for path in paths if os.path.lexists(path)]


def check_policy(settings, project):
    """Stop when Claude Code would not run a user status line; return notes."""
    for path, managed in managed_settings():
        for key in ("statusLine", "allowManagedHooksOnly", "disableAllHooks"):
            if managed.get(key):
                raise CollectorError(
                    "Your organization's managed settings (%s) control %s. "
                    "This integration does not override policy; ask your administrator." % (path, key)
                )
    if settings.get("disableAllHooks"):
        raise CollectorError(
            "disableAllHooks is on in your user settings, so Claude Code ignores any status line. "
            "Remove it yourself first if you want this integration."
        )
    notes = []
    for name in ("settings.local.json", "settings.json"):
        path = os.path.join(project, ".claude", name)
        if os.path.realpath(path) == os.path.realpath(os.path.join(claude_dir(), name)):
            continue
        try:
            scoped = read_settings(path)[1]
        except CollectorError:
            notes.append("%s could not be parsed; it may override your user settings." % path)
            continue
        if "statusLine" in scoped:
            notes.append("%s has its own statusLine, which overrides yours there: no data from that project." % path)
        if scoped.get("disableAllHooks"):
            notes.append("%s sets disableAllHooks: no data from that project." % path)
    return notes


def _quote(value):
    return "'" + value.replace("'", "'\\''") + "'"


def installed_script():
    return os.path.join(data_dir(), "claude_code_collector.py")


def callback_command():
    python = getattr(sys, "_base_executable", None) or sys.executable
    # "$0" is the shell Claude Code chose, so the original command keeps it.
    return 'exec %s -I -S %s statusline "$0"' % (_quote(python), _quote(installed_script()))


def is_ours(command):
    return isinstance(command, str) and _quote(installed_script()) in command and " statusline " in command


class Plan:
    def __init__(self, args):
        self.path = os.path.join(claude_dir(), "settings.json")
        self.text, self.settings = read_settings(self.path)
        self.manifest = read_json(manifest_path())
        self.notes = check_policy(self.settings, args.project)
        self.version = claude_version(args.claude)
        if self.version < MIN_CLAUDE_VERSION:
            raise CollectorError(
                "Claude Code %s is older than 2.1.80, the first release that reports quota to status lines. "
                "It was not changed; update it yourself if you want this integration." % _dotted(self.version)
            )
        current = self.settings.get("statusLine")
        if current is not None and (
            not isinstance(current, dict)
            or current.get("type") != "command"
            or not isinstance(current.get("command"), str)
            or not current["command"].strip()
        ):
            raise CollectorError("The existing statusLine is not a plain command. Use manual integration.")
        self.already = current is not None and is_ours(current["command"])
        if current is not None and not self.already and APP in current["command"]:
            raise CollectorError("The existing statusLine already wraps this collector. Use manual integration.")
        if self.already and (not self.manifest or self.manifest.get("settings_path") != self.path):
            raise CollectorError(
                "The collector is in your settings but its install record is missing. Fix it manually."
            )
        self.current = current
        self.installed = dict(current or {}, type="command", command=callback_command())
        if args.refresh_interval is not None:
            if self.version < MIN_REFRESH_VERSION:
                raise CollectorError("refreshInterval needs Claude Code 2.1.97 or later.")
            if args.refresh_interval < 60:
                raise CollectorError("Choose a refresh interval of at least 60 seconds.")
            existing = (current or {}).get("refreshInterval", args.refresh_interval)
            if existing != args.refresh_interval and not args.replace_refresh_interval:
                raise CollectorError(
                    "You already set refreshInterval to %r; it is kept. "
                    "Add --replace-refresh-interval to change it." % existing
                )
            self.installed["refreshInterval"] = args.refresh_interval
        self.after = edit_status_line(self.text, dump_value(self.installed, self.text))

    @property
    def changes(self):
        return not self.already or self.installed != self.current


def _dotted(version):
    return ".".join(str(part) for part in version)


def describe(plan):
    import difflib

    print("Claude Code %s detected (not modified)." % _dotted(plan.version))
    print("Settings file: %s" % plan.path)
    for note in plan.notes:
        print("Note: " + note)
    print("Note: policy delivered by a Claude admin console cannot be detected here.")
    if not plan.changes:
        print("Already installed; no settings change is needed.")
        return
    if plan.current:
        print("Your existing status-line command is preserved and keeps running with the same input.")
    before = (plan.text or "").splitlines(keepends=True)
    diff = difflib.unified_diff(before, plan.after.splitlines(keepends=True), "current", "proposed", n=2)
    print("\n" + "".join(line if line.endswith("\n") else line + "\n" for line in diff))


def approve(args, question):
    if args.yes:
        return True
    if not sys.stdin.isatty():
        raise CollectorError("Nothing was changed: approval is required. Re-run in a terminal or pass --yes.")
    return input(question + " Type 'yes' to continue: ").strip().lower() == "yes"


def install(args):
    plan = Plan(args)
    describe(plan)
    if args.dry_run:
        print("Dry run: nothing was written.")
        return 0
    if not plan.changes:
        _copy_self()
        return 0
    if not approve(args, "Apply this change to your Claude Code settings?"):
        print("Nothing was changed.")
        return 1
    _private_dir(data_dir())
    _copy_self()
    if plan.already:
        manifest = dict(plan.manifest)
        # Edits made since the first install are not in its backup, so a full
        # rollback must stay refused.
        rollback_safe = manifest.get("installed_digest") == _digest(plan.text)
    else:
        backup = os.path.join(data_dir(), "settings-backup-%d-%s.json" % (int(time.time()), os.urandom(3).hex()))
        if plan.text is not None:
            write_atomic(backup, plan.text.encode("utf-8"), durable=True)
        manifest = {
            "settings_path": plan.path,
            "backup": backup if plan.text is not None else None,
            "original": plan.current,
            "original_raw": raw_status_line(plan.text),
            "original_command": (plan.current or {}).get("command"),
            "state_dir": state_dir(),
        }
        rollback_safe = True
    manifest["installed"] = plan.installed
    manifest["installed_digest"] = _digest(plan.after) if rollback_safe else None
    # The manifest goes first: the callback needs it the moment settings reload.
    previous = read_json(manifest_path())
    write_json(manifest_path(), manifest, durable=True)
    try:
        save_settings(plan.path, plan.text, plan.after, dict(plan.settings, statusLine=plan.installed))
    except CollectorError:
        if previous is None:
            os.unlink(manifest_path())
        else:
            write_json(manifest_path(), previous, durable=True)
        raise
    print("Installed. Claude Code applies it to running sessions in trusted folders.")
    return 0


def _digest(text):
    import hashlib

    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def _copy_self():
    source = os.path.realpath(__file__)
    _private_dir(data_dir())
    if source != os.path.realpath(installed_script()):
        with open(source, "rb") as handle:
            write_atomic(installed_script(), handle.read(), mode=0o700, durable=True)


def _refuse_manual(manifest):
    if manifest and "settings_path" not in manifest:
        raise CollectorError("This is a manual integration. Undo your own change, then delete %s." % data_dir())


def uninstall(args):
    manifest = read_json(manifest_path())
    _refuse_manual(manifest)
    if not manifest:
        print("No installation record found; Claude Code settings were not touched.")
        return _purge() if args.purge else 0
    path = manifest["settings_path"]
    text, settings = read_settings(path)
    current = settings.get("statusLine")
    original, installed = manifest.get("original"), manifest["installed"]
    if not (isinstance(current, dict) and is_ours(current.get("command"))):
        if current is not None and current != original and not args.keep_settings:
            raise CollectorError(
                "Conflict: statusLine in %s was changed after installation and no longer runs the collector. "
                "Nothing was modified. If that is what you want, run uninstall --keep-settings." % path
            )
        print("The collector is no longer in your settings; nothing to restore there.")
    elif args.keep_settings:
        raise CollectorError("Your settings still run the collector. Run uninstall without --keep-settings.")
    else:
        if current == installed:
            raw = manifest.get("original_raw")
            expected = dict(settings, statusLine=original)
        elif original is None:
            raise CollectorError(
                "Conflict: other statusLine options in %s were changed after installation and there was no status "
                "line before it. Nothing was modified; remove statusLine yourself, then run uninstall again." % path
            )
        else:
            # Take back only what this tool set; keep the user's later edits.
            restored = dict(current, command=original["command"])
            if current.get("refreshInterval") == installed.get("refreshInterval"):
                restored.pop("refreshInterval", None)
                if "refreshInterval" in original:
                    restored["refreshInterval"] = original["refreshInterval"]
            raw, expected = dump_value(restored, text), dict(settings, statusLine=restored)
        if original is None:
            expected = {key: value for key, value in settings.items() if key != "statusLine"}
        after = edit_status_line(text, raw)
        if manifest.get("backup") is None and not expected:
            after = None  # this tool created the file
        if not approve(args, "Restore your previous status line in %s?" % path):
            print("Nothing was changed.")
            return 1
        save_settings(path, text, after, expected)
        print("Previous status-line configuration restored; other settings were left as they are.")
    _retire_manifest()
    return _purge() if args.purge else 0


def _retire_manifest():
    # Sessions may still hold the old command briefly; keep the passthrough data.
    os.replace(manifest_path(), manifest_path() + ".removed")


def rollback(args):
    """Restore the exact pre-install file, only if nothing changed since."""
    manifest = read_json(manifest_path())
    if not manifest:
        raise CollectorError("No installation record found; there is nothing to roll back.")
    _refuse_manual(manifest)
    path = manifest["settings_path"]
    text, _ = read_settings(path)
    if _digest(text) != manifest["installed_digest"]:
        raise CollectorError(
            "%s changed after installation, so a full rollback would lose those edits. "
            "Run uninstall instead; it restores only the status line." % path
        )
    before, expected = None, None
    if manifest.get("backup"):
        before, expected = read_settings(manifest["backup"])
        if before is None:
            raise CollectorError("The settings backup is missing. Run uninstall instead.")
    if not approve(args, "Restore %s exactly as it was before installation?" % path):
        print("Nothing was changed.")
        return 1
    save_settings(path, text, before, expected)
    _retire_manifest()
    print("Settings restored from the pre-install backup.")
    return 0


def unit_path():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(_home(), ".config")
    return os.path.join(base, "systemd", "user", APP + ".service")


def _purge():
    import shutil

    for path in (unit_path(), config_path()):
        try:
            os.unlink(path)
            print("Removed %s" % path)
        except FileNotFoundError:
            pass
    shutil.rmtree(state_dir(), ignore_errors=True)
    print("Local credential, queue and service file removed. Settings backups remain in %s." % data_dir())
    print("If the sender is running, stop it: systemctl --user disable --now %s" % APP)
    print("Also revoke the collector credential in Usage Dashboard.")
    return 0


# --------------------------------------------------------------------------
# Operator commands
# --------------------------------------------------------------------------


def configure(args):
    import getpass

    url = normalize_url(args.url)
    ca_file = os.path.abspath(args.ca_file) if args.ca_file else None
    if ca_file and not os.path.isfile(ca_file):
        raise CollectorError("The CA file does not exist.")
    if args.token_stdin:
        token = sys.stdin.readline().strip()
    else:
        if not sys.stdin.isatty():
            raise CollectorError("Run this in a terminal, or pipe the credential with --token-stdin.")
        token = getpass.getpass("Collector credential (hidden): ").strip()
    if not token.startswith(TOKEN_PREFIX) or not 40 <= len(token) <= 128 or not token.isascii() or " " in token:
        raise CollectorError("That is not a Usage Dashboard collector credential (they start with %s)." % TOKEN_PREFIX)
    _private_dir(os.path.dirname(config_path()))
    write_json(config_path(), {"url": url, "token": token, "ca_file": ca_file}, durable=True)
    print("Saved to %s (mode 600)." % config_path())
    return 0


def test_connection(args):
    now = time.time()
    _private_dir(state_dir())
    try:
        post(load_config(), build_payload(now))
    except DeliveryError as exc:
        _note(now, exc.reason)
        raise CollectorError("Connection failed: %s." % exc.reason) from None
    _note(now)
    print("Connected: the dashboard accepted the credential.")
    print("Quota appears after Claude Code next receives a response in normal use.")
    return 0


def _when(value):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(value)) if isinstance(value, int) else "never"


def status(args):
    manifest = read_json(manifest_path())
    wired = "not installed"
    if manifest and "settings_path" not in manifest:
        wired = "manual"
    elif manifest:
        try:
            current = read_settings(manifest["settings_path"])[1].get("statusLine")
            if isinstance(current, dict) and is_ours(current.get("command")):
                wired = "installed"
        except CollectorError:
            pass
    callback = read_json(os.path.join(state_dir(), "callback.json")) or {}
    sender = read_json(os.path.join(state_dir(), "sender.json")) or {}
    paused = os.path.exists(os.path.join(state_dir(), "disabled"))
    print("Collector %s%s" % (VERSION, " (disabled)" if paused else ""))
    print("Status line integration: %s" % wired)
    print("Credential configured:   %s" % ("yes" if os.path.exists(config_path()) else "no"))
    print("Last CLI payload:        %s" % _when(callback.get("last_payload_at")))
    if callback.get("invalid"):
        print("Warning: the latest CLI payload had quota fields in an unexpected format.")
    print("Queued readings:         %d" % len(spool_files()))
    print("Last delivery:           %s" % _when(sender.get("last_success_at")))
    if sender.get("last_error"):
        print("Last problem:            %s" % sender["last_error"])
    return 0


def disable(args):
    _private_dir(state_dir())
    write_atomic(os.path.join(state_dir(), "disabled"), b"")
    print("Collection and delivery are off. Your original status line keeps working.")
    return 0


def enable(args):
    try:
        os.unlink(os.path.join(state_dir(), "disabled"))
    except FileNotFoundError:
        pass
    print("Collection is on.")
    return 0


def service(args):
    if not os.path.exists(installed_script()):
        raise CollectorError("Run install first.")
    python = getattr(sys, "_base_executable", None) or sys.executable
    environment = "".join(
        'Environment="%s=%s"\n' % (name, os.environ[name].replace("%", "%%"))
        for name in ("XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME")
        if os.environ.get(name) and not set(os.environ[name]) & set('"\\\n')
    )
    unit = (
        "[Unit]\nDescription=Usage Dashboard collector for Claude Code quota\n\n"
        '[Service]\nExecStart="%s" -I "%s" run\n%sRestart=on-failure\nRestartSec=30\n'
        "NoNewPrivileges=yes\nUMask=0077\n\n[Install]\nWantedBy=default.target\n"
    ) % (python.replace("%", "%%"), installed_script().replace("%", "%%"), environment)
    if args.print_only:
        print(unit, end="")
        return 0
    os.makedirs(os.path.dirname(unit_path()), exist_ok=True)
    write_atomic(unit_path(), unit.encode(), mode=0o644)
    print("Wrote %s. Start it with:" % unit_path())
    print("  systemctl --user daemon-reload && systemctl --user enable --now %s" % APP)
    print("To keep it running while you are logged out: loginctl enable-linger")
    return 0


def send_command(args):
    _private_dir(state_dir())
    now = time.time()
    try:
        send_once(load_config(), heartbeat=True)
    except DeliveryError as exc:
        _note(now, exc.reason)
        raise CollectorError("Delivery failed: %s." % exc.reason) from None
    _note(now)
    return 0


def main(argv=None):
    import argparse

    parser = argparse.ArgumentParser(
        prog="claude_code_collector.py",
        description="Send Claude Code's own quota percentages to your Usage Dashboard. "
        "Typical order: configure, test, install --dry-run, install, service.",
    )
    parser.add_argument("--version", action="version", version=VERSION)
    commands = parser.add_subparsers(dest="action", required=True, metavar="command")

    def command(name, handler, text):
        sub = commands.add_parser(name, help=text, description=text)
        sub.set_defaults(handler=handler)
        return sub

    sub = command("configure", configure, "store the dashboard URL and collector credential")
    sub.add_argument("--url", required=True, help="dashboard address, for example https://usage.example.com")
    sub.add_argument("--ca-file", help="extra CA certificate for a private certificate authority")
    sub.add_argument("--token-stdin", action="store_true", help="read the credential from stdin instead of a prompt")
    command("test", test_connection, "check the URL, certificate and credential")
    sub = command("install", install, "add the collector to your Claude Code status line")
    sub.add_argument("--dry-run", action="store_true", help="show the exact change without writing anything")
    sub.add_argument("--yes", action="store_true", help="approve the change without a prompt")
    sub.add_argument("--claude", help="path to the claude executable")
    sub.add_argument("--project", default=os.getcwd(), help="project folder to check for overriding settings")
    sub.add_argument("--refresh-interval", type=int, help="also re-run the status line every N seconds (60 or more)")
    sub.add_argument("--replace-refresh-interval", action="store_true", help="allow changing an existing interval")
    sub = command("service", service, "write a systemd user service for the sender")
    sub.add_argument("--print-only", action="store_true", help="print the unit instead of writing it")
    command("run", lambda args: run(), "run the sender in the foreground")
    command("send", send_command, "deliver once and exit, for example from cron")
    command("status", status, "show local collector state")
    command("disable", disable, "pause collection without touching Claude Code settings")
    command("enable", enable, "resume collection")
    sub = command("uninstall", uninstall, "restore your previous status line")
    sub.add_argument("--yes", action="store_true", help="approve the change without a prompt")
    sub.add_argument("--keep-settings", action="store_true", help="accept a status line you changed since installing")
    sub.add_argument("--purge", action="store_true", help="also delete the credential, queue and service file")
    sub = command("rollback", rollback, "restore the whole settings file if it is unchanged since install")
    sub.add_argument("--yes", action="store_true", help="approve the change without a prompt")

    args = parser.parse_args(argv)
    if not sys.platform.startswith("linux"):
        raise CollectorError("Only Linux is supported at the moment.")
    return args.handler(args)


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "statusline":
        sys.exit(statusline(sys.argv[2] if len(sys.argv) > 2 else "/bin/sh"))
    try:
        sys.exit(main())
    except CollectorError as exc:
        print("Error: %s" % exc, file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
