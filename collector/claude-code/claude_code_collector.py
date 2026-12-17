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
HEARTBEAT_INTERVAL = 60  # also bounds how long a dashboard reset goes unnoticed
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


# --------------------------------------------------------------------------
# Quota epoch: keeps readings from before a dashboard reset out of the new one
# --------------------------------------------------------------------------


def _boot_clock():
    """``(boot ID, seconds since boot)``: immune to wall-clock changes."""
    with open("/proc/sys/kernel/random/boot_id") as handle:
        return handle.read().strip(), time.clock_gettime(time.CLOCK_BOOTTIME)


def _process(pid):
    """``(name, parent PID, start in seconds since boot)`` of one process."""
    with open("/proc/%d/stat" % pid, "rb") as handle:
        head, _, tail = handle.read().rpartition(b")")
    fields = tail.split()
    return head.partition(b"(")[2], int(fields[1]), int(fields[19]) / os.sysconf("SC_CLK_TCK")


def _session_start(direct):
    """When the Claude Code process that runs this callback started, or None.

    The installed command is ``direct``: its shell execs into this process, so
    the parent is whatever Claude Code runs as. The nearest ancestor named
    ``claude`` is also consulted, and is the only evidence for a manual
    integration, where a short-lived shell sits in between. Only process names
    and start times are read.
    """
    _, pid, _ = _process(os.getpid())
    name, parent, start = _process(pid)
    for _ in range(8):
        if name == b"claude":
            return start
        if parent <= 0:
            break
        name, parent, ancestor = _process(parent)
        start = min(start, ancestor) if name == b"claude" else start
    return start if direct else None


def _epoch_path():
    return os.path.join(state_dir(), "epoch.json")


def read_epoch():
    """``(epoch, boundary)``; both None before the first dashboard contact."""
    state = read_json(_epoch_path()) or {}
    epoch, boundary = state.get("epoch"), state.get("boundary")
    return (epoch if isinstance(epoch, str) else None), (boundary if isinstance(boundary, dict) else None)


def _session_allowed(boundary, direct):
    """Whether the calling session started after the last reset.

    A session keeps showing its cached percentages, so one that was already open
    could report the previous account's quota at any later time. Unknown counts
    as too old.
    """
    if boundary is None:
        return True
    try:
        boot, _ = _boot_clock()
        return boot != boundary["boot_id"] or _session_start(direct) > boundary["at"]
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        return False


def adopt_epoch(epoch, reset_age, sent):
    """Switch to the dashboard's epoch, dropping everything from the old one.

    ``sent`` is the epoch the request carried. If another process switched in
    the meantime, this answer may be older than the one it followed.
    """
    boot, now = _boot_clock()
    _private_dir(spool_dir())
    lock = _lock(os.path.join(state_dir(), "callback.lock"), 5)
    if lock is None:
        raise OSError("state is locked")
    try:
        known, boundary = read_epoch()
        if known == epoch or known != sent:
            return
        # Measured after the response arrived, so at or after the actual reset.
        at = now - reset_age if reset_age is not None else now if known else None
        if at is not None and at > 0:
            if boundary and boundary.get("boot_id") == boot and isinstance(boundary.get("at"), (int, float)):
                at = max(at, boundary["at"])
            boundary = {"boot_id": boot, "at": at}
        # Written first: queued entries are checked against it when sent.
        write_json(_epoch_path(), {"epoch": epoch, "boundary": boundary}, durable=True)
        _remove_spooled(spool_files())
        write_json(os.path.join(state_dir(), "callback.json"), {}, tmp_name=".callback.tmp")
    finally:
        os.close(lock)


def _remove_spooled(names):
    for name in names:
        try:
            os.unlink(os.path.join(spool_dir(), name))
        except FileNotFoundError:
            pass  # delivered or pruned by the other process


def record(raw, now=None, direct=True):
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
        epoch, boundary = read_epoch()
        held_back = bool(windows) and not _session_allowed(boundary, direct)
        # Several sessions can alternate between cached readings. Remembering
        # recent ones stops that from queueing endlessly; the occasional resend
        # lets a restored or reset dashboard recover.
        if windows and not held_back and not 0 <= now - seen.get(key, 0) < RESEND_AFTER:
            names = spool_files()
            _remove_spooled(names[: max(0, len(names) - SPOOL_LIMIT + 1)])
            name = "%020d-%s.json" % (int(now * 1e6), os.urandom(4).hex())
            entry = dict(windows, captured_at=int(now), epoch=epoch)
            write_atomic(os.path.join(spool_dir(), name), json.dumps(entry).encode(), tmp_name=".entry.tmp")
            seen[key] = now
        newest = sorted(seen.items(), key=lambda item: item[1])[-SEEN_LIMIT:]
        state = {"last_payload_at": int(now), "invalid": invalid, "held_back": held_back, "seen": dict(newest)}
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


def _replay(raw):
    """Put the consumed input back on stdin. Returns False when impossible."""
    import fcntl

    try:
        fd = os.memfd_create("statusline-input")
        view = memoryview(raw)
        while view:
            view = view[os.write(fd, view) :]
        os.lseek(fd, 0, os.SEEK_SET)
    except OSError:
        # No anonymous memory: a pipe works when it can hold the whole input.
        try:
            fd, writer = os.pipe()
            try:
                fcntl.fcntl(writer, 1031, max(len(raw), 1))  # F_SETPIPE_SZ
            except OSError:
                pass
            if fcntl.fcntl(writer, 1032) < len(raw):  # F_GETPIPE_SZ
                return False
            os.write(writer, raw)
            os.close(writer)
        except OSError:
            return False
    os.dup2(fd, 0)
    return True


SHELLS = ("sh", "bash", "dash", "zsh", "ksh")


def hand_over(command, shell, raw):
    """Replace this process with the original status-line command.

    exec keeps the process ID, stdout, stderr, exit status and cancellation
    behaviour native. The input is replayed from memory, never from disk.
    """
    import signal

    if os.path.basename(shell).lstrip("-") not in SHELLS:
        shell = "/bin/sh"
    environment = _original_environment()
    if not _replay(raw):
        import subprocess

        code = subprocess.run([shell, "-c", command], input=raw, env=environment).returncode
        return 128 - code if code < 0 else code
    # Python ignores these and an ignored signal would survive exec.
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
    try:
        os.execvpe(shell, [shell, "-c", command], environment)
    except OSError:
        os.execve("/bin/sh", ["/bin/sh", "-c", command], environment)


def statusline(shell, command=""):
    """Record quota, then run ``command``, which must work whatever happens here.

    The command arrives as an argument instead of from the install record, so a
    damaged, missing or removed record cannot cost anyone their status line.
    """
    global _state_override
    raw = b""
    try:
        raw = sys.stdin.buffer.read()
        # Located next to this file: Claude Code's environment may differ from
        # the shell that installed it. No record means collection is off.
        manifest = read_json(os.path.join(os.path.dirname(os.path.abspath(__file__)), "install.json"))
        if manifest is not None:
            override = manifest.get("state_dir")
            _state_override = override if isinstance(override, str) and os.path.isabs(override) else None
            if not os.path.exists(os.path.join(state_dir(), "disabled")):
                record(raw, direct="settings_path" in manifest)
    except Exception:  # noqa: BLE001 - monitoring must never break the status line
        pass
    return hand_over(command, shell, raw) if command.strip() else 0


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
        epoch, age = result.get("epoch"), result.get("reset_age_seconds")
        if not isinstance(epoch, str) or len(epoch) != 32 or not epoch.isalnum():
            raise ValueError
        if age is not None and (isinstance(age, bool) or not isinstance(age, (int, float)) or not 0 <= age < 2**40):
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


def deliver(config, entries=()):
    """Send one payload and follow a dashboard reset. Returns True after one."""
    epoch, _ = read_epoch()
    result = post(config, build_payload(time.time(), entries, epoch))
    if result["epoch"] == epoch:
        return False
    adopt_epoch(result["epoch"], result.get("reset_age_seconds"), epoch)
    return epoch is not None


def _spool_entry(name, now, epoch):
    """Re-validate a spool file; return its allowlisted content or None."""
    entry = read_json(os.path.join(spool_dir(), name), SPOOL_FILE_BYTES)
    captured = entry.get("captured_at") if entry else None
    if entry is not None and entry.get("epoch") != epoch:
        return None  # captured before a dashboard reset
    if isinstance(captured, bool) or not isinstance(captured, int) or not now - SPOOL_MAX_AGE < captured <= now:
        return None
    windows, invalid = extract_windows({"rate_limits": entry}, captured)
    return None if invalid or not windows else dict(windows, captured_at=captured)


def build_payload(now, entries=(), epoch=None):
    state = read_json(os.path.join(state_dir(), "callback.json")) or {}
    payload = {
        "protocol": PROTOCOL,
        "collector_version": VERSION,
        "sent_at": int(now),
        "epoch": epoch,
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
    epoch, _ = read_epoch()
    batch, entries = [], []
    for name in spool_files():
        if len(entries) == SEND_BATCH:
            break
        entry = _spool_entry(name, now, epoch)
        if entry is None:
            _remove_spooled([name])
        else:
            batch.append(name)
            entries.append(entry)
    if not entries and not heartbeat:
        return False
    try:
        if deliver(config, entries):
            print("The dashboard's quota was reset. The local queue was cleared.", flush=True)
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


def callback_command(original=""):
    """The status-line command that records quota and then runs ``original``.

    The shell falls back to the original when Python or this file is gone, for
    example after a system upgrade. "$0" is the shell Claude Code chose.
    """
    python, script = _quote(getattr(sys, "_base_executable", None) or sys.executable), _quote(installed_script())
    return (
        '_udc_command=%s; if [ -x %s ] && [ -r %s ]; then exec %s -I -S %s statusline "$0" "$_udc_command"; fi; '
        'eval "$_udc_command"'
    ) % (_quote(original), python, script, python, script)


def is_ours(command):
    return isinstance(command, str) and _quote(installed_script()) in command and " statusline " in command


def check_shell():
    """Refuse when the status line may run in a shell this cannot support."""
    shell = os.environ.get("SHELL") or "/bin/sh"
    if os.path.basename(shell) not in SHELLS:
        raise CollectorError(
            "Your login shell is %s. Automatic installation supports %s only. Use manual integration."
            % (os.path.basename(shell), ", ".join(SHELLS))
        )
    return sorted({"/bin/sh", shell})


def preflight():
    """Prove on this machine that a wrapped command behaves like a plain one."""
    import subprocess

    probe = "cat; echo problem >&2; exit 7"
    given = b"not JSON, so nothing is recorded"
    for shell in check_shell():
        try:
            done = subprocess.run(
                [shell, "-c", callback_command(probe)],
                input=given,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=30,
            )
            works = (done.returncode, done.stdout, done.stderr) == (7, given, b"problem\n")
        except (OSError, subprocess.SubprocessError):
            works = False
        if not works:
            raise CollectorError(
                "A test command did not behave the same through the collector in %s. "
                "Your settings were not changed. Use manual integration." % shell
            )


class Plan:
    def __init__(self, args):
        self.path = os.path.join(claude_dir(), "settings.json")
        self.text, self.settings = read_settings(self.path)
        self.manifest = load_manifest(strict=False)
        check_shell()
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
        self.original_command = (
            self.manifest["original_command"] if self.already else (current or {}).get("command")
        ) or ""
        self.installed = dict(current or {}, type="command", command=callback_command(self.original_command))
        if args.refresh_interval is not None:
            if self.version < MIN_REFRESH_VERSION:
                raise CollectorError("refreshInterval needs Claude Code 2.1.97 or later.")
            if args.refresh_interval < 60:
                raise CollectorError("Choose a refresh interval of at least 60 seconds.")
            existing = (current or {}).get("refreshInterval", args.refresh_interval)
            if existing != args.refresh_interval and not args.replace_refresh_interval:
                raise CollectorError(
                    "You already set a different refreshInterval; it is kept. "
                    "Add --replace-refresh-interval to change it."
                )
            self.installed["refreshInterval"] = args.refresh_interval
        self.after = edit_status_line(self.text, dump_value(self.installed, self.text))

    @property
    def changes(self):
        return not self.already or self.installed != self.current


def _dotted(version):
    return ".".join(str(part) for part in version)


def describe(plan):
    """Summarize the change. Never prints file content or existing commands:
    settings and status-line arguments can hold credentials."""
    print("Claude Code %s detected (not modified)." % _dotted(plan.version))
    print("Settings file: %s" % plan.path)
    for note in plan.notes:
        print("Note: " + note)
    print("Note: policy delivered by a Claude admin console cannot be detected here.")
    if not plan.changes:
        print("Already installed; no settings change is needed.")
        return
    current = plan.current or {}
    print("\nOnly the statusLine entry changes:")
    if not plan.current:
        print("  + type: command")
    if current.get("command") != plan.installed["command"]:
        print(
            "  %s command: run the collector%s"
            % ("~" if plan.current else "+", ", then your command" if plan.original_command else "")
        )
    interval = plan.installed.get("refreshInterval")
    if interval != current.get("refreshInterval"):
        print("  %s refreshInterval: %d" % ("~" if "refreshInterval" in current else "+", interval))
    if plan.original_command:
        print("Your existing status-line command is kept and gets the same input. It is not shown here.")
    others = len(set(plan.settings) - {"statusLine"})
    print("Other settings left as they are: %d.\n" % others)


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
    preflight()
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
            "original_command": plan.original_command,
            "state_dir": state_dir(),
        }
        rollback_safe = True
    manifest["installed"] = plan.installed
    manifest["installed_digest"] = _digest(plan.after) if rollback_safe else None
    # The manifest goes first: the callback needs it the moment settings reload.
    previous = plan.manifest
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


def load_manifest(strict=True):
    """Return the install record, None without one, and refuse a damaged one."""
    if not os.path.lexists(manifest_path()):
        return None
    manifest = read_json(manifest_path())
    if manifest is not None and "settings_path" not in manifest:
        if strict:
            raise CollectorError("This is a manual integration. Undo your own change, then delete %s." % data_dir())
        return None
    original = manifest.get("original") if manifest else None
    valid = (
        manifest is not None
        and isinstance(manifest["settings_path"], str)
        and isinstance(manifest.get("installed"), dict)
        and isinstance(manifest.get("original_command"), str)
        and (original is None or (isinstance(original, dict) and isinstance(manifest.get("original_raw"), str)))
        and isinstance(manifest.get("backup"), (str, type(None)))
    )
    if not valid:
        raise CollectorError(
            "The install record %s is damaged. Nothing was changed. Your status line keeps working. To recover, set "
            "statusLine in your settings back to the value in the newest settings-backup file in that folder, "
            "delete the record, and try again." % manifest_path()
        )
    return manifest


def uninstall(args):
    manifest = load_manifest()
    if not manifest:
        current = read_settings(os.path.join(claude_dir(), "settings.json"))[1].get("statusLine")
        if isinstance(current, dict) and is_ours(current.get("command")):
            raise CollectorError(
                "Your settings still run the collector, but its install record is missing. Set statusLine back "
                "yourself (a settings-backup file may be in %s), then run this again." % data_dir()
            )
        print("No installation record found; Claude Code settings were not touched.")
        return _finish_uninstall(args, state_dir())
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
    # Without the record the callback stops collecting. Sessions that still hold
    # the old command keep running the original, which that command contains.
    os.unlink(manifest_path())
    recorded = manifest.get("state_dir")
    return _finish_uninstall(args, recorded if isinstance(recorded, str) else state_dir())


def _finish_uninstall(args, state):
    remove_service(state, required=args.purge)
    if args.purge:
        _purge(state)
    else:
        print("The credential and queue are kept. Add --purge to delete them.")
    return 0


def rollback(args):
    """Restore the exact pre-install file, only if nothing changed since."""
    manifest = load_manifest()
    if not manifest:
        raise CollectorError("No installation record found; there is nothing to roll back.")
    path = manifest["settings_path"]
    text, _ = read_settings(path)
    if _digest(text) != manifest.get("installed_digest"):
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
    os.unlink(manifest_path())
    print("Settings restored from the pre-install backup.")
    print("The sender, credential and queue are still there. Run uninstall to remove them.")
    return 0


def unit_path():
    base = os.environ.get("XDG_CONFIG_HOME") or os.path.join(_home(), ".config")
    return os.path.join(base, "systemd", "user", APP + ".service")


UNIT = APP + ".service"
UNIT_MARKER = "# Written by %s; removed by its uninstall command.\n" % APP


def _systemctl(*args):
    """Run ``systemctl --user``. Returns ``(exit code, output)``."""
    import subprocess

    try:
        done = subprocess.run(
            ["systemctl", "--user", "--no-pager"] + list(args),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=120,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, type(exc).__name__
    return done.returncode, done.stdout.decode("utf-8", "replace").strip()


def _systemd_available():
    return _systemctl("show", "--property=Version")[0] == 0


def _unit_property(name):
    return _systemctl("show", "--property=" + name, "--value", UNIT)[1]


def _unit_is_ours():
    try:
        with open(unit_path(), encoding="utf-8") as handle:
            return handle.readline() == UNIT_MARKER
    except (OSError, UnicodeDecodeError):
        return False


def _sender_running(state, wait=0.0):
    path = os.path.join(state, "sender.lock")
    if not os.path.exists(path):
        return False
    lock = _lock(path, wait)
    if lock is None:
        return True
    os.close(lock)
    return False


def remove_service(state, required):
    """Stop, disable and delete our unit. Safe to repeat; touches no other unit.

    ``required`` makes a sender that cannot be stopped an error, so its files
    are never deleted underneath it.
    """
    path = unit_path()
    present = os.path.lexists(path)
    if present and not _unit_is_ours():
        raise CollectorError("%s was not written by this tool, so it was left alone. Remove it yourself." % path)
    managed = _systemd_available()
    if managed and (present or _unit_property("FragmentPath") == path):
        code, output = _systemctl("disable", "--now", UNIT)
        if code and _unit_property("ActiveState") in ("active", "activating", "reloading"):
            raise CollectorError("The service could not be stopped: %s" % output)
        # Covers a unit whose file was deleted while it kept running.
        if _unit_property("ActiveState") in ("active", "activating", "reloading", "deactivating"):
            code, output = _systemctl("stop", UNIT)
            if code:
                raise CollectorError("The service could not be stopped: %s" % output)
    if _sender_running(state, wait=5.0 if managed else 0.5):
        message = "A sender is still running%s. Stop it, then run uninstall%s again." % (
            "" if managed else " and the systemd user session cannot be reached",
            " --purge" if required else "",
        )
        if required:
            raise CollectorError(message + " Its credential and queue were not deleted.")
        print("Warning: " + message)
        return
    if present:
        link = os.path.join(os.path.dirname(path), "default.target.wants", UNIT)
        if os.path.islink(link) and os.path.realpath(link) == os.path.realpath(path):
            os.unlink(link)  # left behind when systemd could not be reached
        os.unlink(path)
        if managed:
            code, output = _systemctl("daemon-reload")
            if code:
                print("Warning: systemd could not reload its units: %s" % output)
            _systemctl("reset-failed", UNIT)
        print("The background service was stopped and removed.")


def _purge(state):
    import shutil

    for path in (config_path(), installed_script()):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
    shutil.rmtree(state, ignore_errors=True)
    if os.path.exists(state):
        raise CollectorError("The queue in %s could not be deleted completely." % state)
    print("Credential and queue deleted. Settings backups, if any, remain in %s." % data_dir())
    print("Also revoke the collector credential in Usage Dashboard.")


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
        deliver(load_config())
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
    if manifest is None and os.path.lexists(manifest_path()):
        wired = "install record damaged; collection is off"
    elif manifest and "settings_path" not in manifest:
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
    if callback.get("held_back"):
        print("Note: the latest report came from a session opened before the last quota reset and was ignored.")
        print("      Close and reopen Claude Code to report quota again.")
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

    def escape(value):
        return value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$")

    unit = UNIT_MARKER + (
        "[Unit]\nDescription=Usage Dashboard collector for Claude Code quota\n\n"
        '[Service]\nExecStart="%s" -I "%s" run\n%sRestart=on-failure\nRestartSec=30\n'
        "NoNewPrivileges=yes\nUMask=0077\n\n[Install]\nWantedBy=default.target\n"
    ) % (escape(python), escape(installed_script()), environment)
    if args.print_only:
        print(unit, end="")
        return 0
    load_config()
    if os.path.lexists(unit_path()) and not _unit_is_ours():
        raise CollectorError("%s exists and was not written by this tool. It was left alone." % unit_path())
    if not _systemd_available():
        raise CollectorError(
            "The systemd user session cannot be reached, so no service was installed. "
            "Keep the run command alive another way, or call send from cron."
        )
    os.makedirs(os.path.dirname(unit_path()), exist_ok=True)
    write_atomic(unit_path(), unit.encode(), mode=0o644)
    for step in (("daemon-reload",), ("enable", UNIT), ("restart", UNIT)):
        code, output = _systemctl(*step)
        if code:
            raise CollectorError("systemctl --user %s failed: %s" % (" ".join(step), output))
    time.sleep(1)
    if _unit_property("ActiveState") != "active":
        raise CollectorError("The service did not stay running. See: journalctl --user -u %s" % APP)
    print("The background service is running and starts with your session.")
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


def sync(args):
    """Follow a dashboard reset now, and confirm it.

    Until this machine knows the new epoch, sessions record under the old one,
    and those readings are refused. Only an answer that matches the local epoch
    proves that the switch is complete. Queued readings are not sent.
    """
    _private_dir(state_dir())
    for _ in range(5):
        now = time.time()
        epoch, _ = read_epoch()
        try:
            config = load_config()
            result = post(config, build_payload(now, (), epoch))
            if result["epoch"] != epoch:
                adopt_epoch(result["epoch"], result.get("reset_age_seconds"), epoch)
                continue  # ask again: the answer must confirm what is stored
        except (DeliveryError, OSError) as exc:
            reason = exc.reason if isinstance(exc, DeliveryError) else "local state could not be updated"
            _note(now, reason)
            raise CollectorError("Not synchronized: %s. Do not open Claude Code yet." % reason) from None
        _note(now)
        age = result.get("reset_age_seconds")
        print("Synchronized with the dashboard.")
        if age is None:
            print("Quota was never reset there. If you expected a reset, select Forget current quota first.")
        else:
            print("Last quota reset: %s. Check that this is the reset you just made." % _when(int(now - age)))
        if os.path.exists(os.path.join(state_dir(), "disabled")):
            print("Collection is paused. Run enable to record quota again.")
        else:
            print("You can open Claude Code now.")
        return 0
    raise CollectorError("Not synchronized: the quota was reset again meanwhile. Run sync again.")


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
    sub = command("service", service, "install and start a systemd user service for the sender")
    sub.add_argument("--print-only", action="store_true", help="print the unit instead of installing it")
    command("run", lambda args: run(), "run the sender in the foreground")
    command("send", send_command, "deliver once and exit, for example from cron")
    command("sync", sync, "confirm that this machine follows the last quota reset")
    command("status", status, "show local collector state")
    command("disable", disable, "pause collection without touching Claude Code settings")
    command("enable", enable, "resume collection")
    sub = command("uninstall", uninstall, "restore your previous status line and remove the service")
    sub.add_argument("--yes", action="store_true", help="approve the change without a prompt")
    sub.add_argument("--keep-settings", action="store_true", help="accept a status line you changed since installing")
    sub.add_argument("--purge", action="store_true", help="also delete the credential and queue")
    sub = command("rollback", rollback, "restore the whole settings file if it is unchanged since install")
    sub.add_argument("--yes", action="store_true", help="approve the change without a prompt")

    args = parser.parse_args(argv)
    if not sys.platform.startswith("linux"):
        raise CollectorError("Only Linux is supported at the moment.")
    return args.handler(args)


if __name__ == "__main__":
    if len(sys.argv) >= 2 and sys.argv[1] == "statusline":
        sys.exit(statusline(*(sys.argv[2:4] or ["/bin/sh"])))
    try:
        sys.exit(main())
    except CollectorError as exc:
        print("Error: %s" % exc, file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
