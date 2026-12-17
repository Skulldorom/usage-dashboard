import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from "@mui/material";
import ContentCopyRoundedIcon from "@mui/icons-material/ContentCopyRounded";
import LaunchRoundedIcon from "@mui/icons-material/LaunchRounded";
import { api, dashboardBaseUrl } from "../api.js";
import {
  CLAUDE_CODE_DOCS_URL,
  claudeCodeStatusLines,
  collectorCommands,
  collectorNotice,
  collectorNeedsHttps,
  collectorStateMeta,
} from "../lib/claudeCodeCollector.js";

const REFRESH_MS = 5000;

// The actions sit further down the dialog than the confirmation.
const scrollIntoView = (element) =>
  element?.scrollIntoView?.({ block: "nearest" });

const CONFIRMATIONS = {
  rotate: {
    text: "Generate a new credential? The current one stops working immediately, and the collector must be configured again.",
    action: "Generate new credential",
  },
  revoke: {
    text: "Revoke the credential? The collector can no longer deliver data. The last known quota stays visible as disconnected.",
    action: "Revoke credential",
  },
  reset: {
    text: "Forget the current quota? Close every Claude Code session first. Sessions that are already open are ignored afterwards, so their old values cannot come back. Then run the sync command on each machine before you open Claude Code again. Earlier history is kept separately.",
    action: "Forget quota",
  },
};

function Commands({ children }) {
  return (
    <Box
      component="pre"
      className="one-time-token"
      tabIndex={0}
      sx={{ whiteSpace: "pre-wrap", my: 1 }}
    >
      {children}
    </Box>
  );
}

function Step({ number, title, children }) {
  return (
    <Box component="section">
      <Typography component="h3" variant="subtitle2">
        {number}. {title}
      </Typography>
      {children}
    </Box>
  );
}

export function CollectorSetup({
  info,
  token,
  dashboardUrl,
  version,
  busy = false,
  confirming = null,
  copied = false,
  onIssue,
  onCopy,
  onConfirm,
  onCancel,
  onAccept,
}) {
  const view = info?.collector;
  const state = collectorStateMeta(view);
  const commands = collectorCommands({ dashboardUrl, version });
  const hasCredential = Boolean(info?.token_prefix && !info?.token_revoked_at);

  return (
    <Stack spacing={2.5} sx={{ mt: 1 }}>
      <Alert severity="info">
        No Claude login or Anthropic key is needed here. Claude Code stays signed
        in as it is; a small local collector forwards only the quota percentages
        and reset times it already shows in its status line.
      </Alert>
      <Alert
        severity={view?.uncertain && state.severity === "success" ? "warning" : state.severity}
        role="status"
      >
        <strong>{state.label}.</strong> {state.detail}
        {collectorNotice(view) && <div>{collectorNotice(view)}</div>}
        {view && (
          <Box component="dl" sx={{ m: 0, mt: 1 }}>
            {claudeCodeStatusLines(view)
              .slice(1)
              .map((line) => (
                <Typography
                  key={line.label}
                  variant="caption"
                  component="div"
                >
                  {line.label}: {line.value}
                </Typography>
              ))}
          </Box>
        )}
      </Alert>
      {confirming && (
        <Alert
          ref={scrollIntoView}
          severity="warning"
          action={
            <Stack direction="row" spacing={1}>
              <Button color="inherit" size="small" onClick={onCancel}>
                Cancel
              </Button>
              <Button
                color="inherit"
                size="small"
                onClick={onAccept}
                disabled={busy}
              >
                {CONFIRMATIONS[confirming].action}
              </Button>
            </Stack>
          }
        >
          {CONFIRMATIONS[confirming].text}
        </Alert>
      )}
      <Box component="section">
        <Typography component="h3" variant="subtitle2">
          Before you start
        </Typography>
        <Typography
          variant="body2"
          color="text.secondary"
          component="ul"
          sx={{ pl: 2.5, my: 0 }}
        >
          <li>
            Supported: interactive Claude Code in a terminal, version 2.1.80 or
            later, signed in with a Pro, Max or Ultra plan.
          </li>
          <li>
            Not verified: T3 Code, non-interactive runs (claude -p) and sessions
            hosted by the Agent SDK. Do not rely on them to update quota.
          </li>
          <li>
            The machine needs Linux, Python 3.9 or later, and sh, bash, dash, zsh
            or ksh as login shell. The background service needs systemd.
          </li>
        </Typography>
      </Box>
      <Step number={1} title="Generate the collector credential">
        <Typography variant="body2" color="text.secondary">
          It can only deliver quota to this provider. It cannot read the
          dashboard.
        </Typography>
        {token ? (
          <Alert
            severity="success"
            sx={{ mt: 1 }}
            action={
              <Button
                color="inherit"
                size="small"
                onClick={onCopy}
                startIcon={<ContentCopyRoundedIcon />}
              >
                {copied ? "Copied" : "Copy"}
              </Button>
            }
          >
            Copy this credential now; it will not be shown again.
            <Box component="code" className="one-time-token">
              {token}
            </Box>
          </Alert>
        ) : (
          <Stack
            direction="row"
            spacing={1}
            sx={{ mt: 1, alignItems: "center", flexWrap: "wrap" }}
            useFlexGap
          >
            <Button
              variant={hasCredential ? "outlined" : "contained"}
              onClick={hasCredential ? () => onConfirm("rotate") : onIssue}
              disabled={busy || !info}
            >
              {hasCredential ? "Rotate credential" : "Generate credential"}
            </Button>
            {hasCredential && (
              <Typography variant="caption" color="text.secondary">
                Active credential {info.token_prefix}…
              </Typography>
            )}
          </Stack>
        )}
      </Step>
      <Step number={2} title="Connect the machine that runs Claude Code">
        <Typography variant="body2" color="text.secondary">
          Paste the credential when asked; the prompt hides it and it is stored
          in a private file.
        </Typography>
        {collectorNeedsHttps(dashboardUrl) && (
          <Alert severity="warning" sx={{ mt: 1 }}>
            The collector only delivers over HTTPS. Use your dashboard&apos;s
            https:// address below.
          </Alert>
        )}
        <Commands>{commands.connect}</Commands>
      </Step>
      <Step number={3} title="Add it to your status line">
        <Typography variant="body2" color="text.secondary">
          The first command only shows the change. The second asks before editing
          your Claude Code settings, and keeps an existing status line working.
        </Typography>
        <Commands>{commands.install}</Commands>
      </Step>
      <Step number={4} title="Start the background sender">
        <Typography variant="body2" color="text.secondary">
          Installs and starts a systemd service for your user.
        </Typography>
        <Commands>{commands.service}</Commands>
      </Step>
      <Step number={5} title="Use Claude Code as usual">
        <Typography variant="body2" color="text.secondary">
          Quota appears after the next normal response in an interactive terminal
          session. The collector never sends a prompt to fetch it.
        </Typography>
      </Step>
      <Box component="details" open={view?.uncertain || undefined}>
        <Typography component="summary" variant="subtitle2">
          Switch account or correct a wrong value
        </Typography>
        <Typography
          variant="body2"
          color="text.secondary"
          component="ol"
          sx={{ pl: 2.5 }}
        >
          <li>Close every Claude Code session on every connected machine.</li>
          <li>Select “Forget current quota” here.</li>
          <li>
            On every connected machine, run this and wait until it says
            “Synchronized”:
            <Commands>{commands.sync}</Commands>
          </li>
          <li>
            Open Claude Code. To switch account, sign in to it before you send a
            prompt.
          </li>
        </Typography>
        <Button
          size="small"
          variant="outlined"
          onClick={() => onConfirm("reset")}
          disabled={busy || !info}
        >
          Forget current quota
        </Button>
      </Box>
      <Box component="details">
        <Typography component="summary" variant="subtitle2">
          Pause, disconnect or uninstall
        </Typography>
        <Stack spacing={1} sx={{ mt: 1 }}>
          <Typography variant="body2" color="text.secondary">
            Pause and resume on the Claude Code machine:
          </Typography>
          <Commands>{commands.pause}</Commands>
          <Typography variant="body2" color="text.secondary">
            Uninstall: restores your previous status line, then stops the
            service and deletes the local credential and queue:
          </Typography>
          <Commands>{commands.uninstall}</Commands>
          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: "wrap" }}>
            <Button
              size="small"
              color="error"
              onClick={() => onConfirm("revoke")}
              disabled={busy || !hasCredential}
            >
              Revoke credential
            </Button>
          </Stack>
        </Stack>
      </Box>
      <Button
        component="a"
        href={CLAUDE_CODE_DOCS_URL}
        target="_blank"
        rel="noreferrer"
        size="small"
        endIcon={<LaunchRoundedIcon />}
        aria-label="Open the collector guide (opens in a new tab)"
        sx={{ alignSelf: "flex-start" }}
      >
        Open the collector guide
      </Button>
    </Stack>
  );
}

export default function ClaudeCodeCollectorDialog({ config, onClose, onChanged }) {
  const [info, setInfo] = useState(null);
  const [token, setToken] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(null);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const configId = config.id;

  const refresh = useCallback(async () => {
    const started = generation.current;
    try {
      const next = await api.claudeCodeCollector(configId);
      // A response that started before a credential change is outdated.
      if (started === generation.current) {
        setInfo(next);
        setError("");
      }
    } catch (err) {
      if (started === generation.current) setError(err.message);
    }
  }, [configId]);

  useEffect(() => {
    let timer;
    let stopped = false;
    // Waits for each answer before scheduling the next, so none can overlap.
    const tick = async () => {
      if (document.visibilityState === "visible") await refresh();
      if (!stopped) timer = setTimeout(tick, REFRESH_MS);
    };
    timer = setTimeout(tick, 0);
    return () => {
      stopped = true;
      generation.current += 1;
      clearTimeout(timer);
    };
  }, [refresh]);

  async function change(action) {
    generation.current += 1;
    setBusy(true);
    setError("");
    try {
      await action();
      setConfirming(null);
    } catch (err) {
      setError(err.message);
    } finally {
      generation.current += 1;
      setBusy(false);
      refresh();
      onChanged?.();
    }
  }

  const issue = () =>
    change(async () => {
      const created = await api.issueClaudeCodeCollectorToken(configId);
      setCopied(false);
      setToken(created.token);
    });

  const accept = () => {
    if (confirming === "rotate") return issue();
    return change(async () => {
      if (confirming === "revoke") {
        await api.revokeClaudeCodeCollectorToken(configId);
        setToken("");
      } else {
        await api.resetClaudeCodeCollector(configId);
      }
    });
  };

  async function copy() {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      window.prompt("Copy the collector credential", token);
    }
  }

  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle>
        <Typography
          component="span"
          sx={{ display: "block" }}
          variant="overline"
          color="primary.main"
        >
          Claude Code collector
        </Typography>
        <Typography component="span" sx={{ display: "block" }} variant="h5">
          {config.label}
        </Typography>
      </DialogTitle>
      <DialogContent>
        {error && <Alert severity="error">{error}</Alert>}
        {!info && !error ? (
          <CircularProgress size={22} aria-label="Loading collector status" />
        ) : (
          <CollectorSetup
            info={info}
            token={token}
            dashboardUrl={dashboardBaseUrl()}
            version={import.meta.env.VITE_APP_VERSION}
            busy={busy}
            confirming={confirming}
            copied={copied}
            onIssue={issue}
            onCopy={copy}
            onConfirm={setConfirming}
            onCancel={() => setConfirming(null)}
            onAccept={accept}
          />
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 3 }}>
        <Button variant="contained" onClick={onClose} disabled={busy}>
          Done
        </Button>
      </DialogActions>
    </Dialog>
  );
}
