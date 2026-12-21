import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  MenuItem,
  Paper,
  Stack,
  Switch,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import AddRoundedIcon from '@mui/icons-material/AddRounded'
import BoltRoundedIcon from '@mui/icons-material/BoltRounded'
import CloudSyncRoundedIcon from '@mui/icons-material/CloudSyncRounded'
import DeleteOutlineRoundedIcon from '@mui/icons-material/DeleteOutlineRounded'
import EditRoundedIcon from '@mui/icons-material/EditRounded'
import { api } from '../api.js'
import { providerDisplayName } from '../lib/analyticsFormat.js'
import { formatDateTime } from '../lib/usageFormat.js'
import {
  T3_DOCS_URL,
  t3SessionCommands,
  accountTitle,
  bindingState,
  candidatePayload,
  connectionMoved,
  connectionPayload,
  connectionProblem,
  connectionStatus,
  connectionToForm,
  emptyConnectionForm,
  importTargets,
  needsConfirmation,
  syncNotice,
  tokenExpiry,
} from '../lib/t3Code.js'

const CONNECTING_REFRESH_MS = 2000

function TestResult({ result }) {
  const importable = result.accounts.filter((account) => !account.unsupported_reason).length
  return (
    <Alert severity="success">
      Connected to T3 Code {result.server_version}. {importable} of {result.accounts.length} account(s) can be imported.
    </Alert>
  )
}

function TokenSetup({ rotating }) {
  const [baseDir, setBaseDir] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const commands = t3SessionCommands(baseDir)

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(commands.issue)
      setCopyStatus('Command copied.')
    } catch {
      setCopyStatus('Select the command text and copy it manually.')
    }
  }

  return (
    <Box component="details" open={!rotating} sx={{ minWidth: 0 }}>
      <Typography component="summary" variant="body2" sx={{ cursor: 'pointer' }}>
        {rotating ? 'Generate a replacement token' : 'Generate a read-only token'}
      </Typography>
      <Stack spacing={1.5} sx={{ mt: 1 }}>
        <Typography variant="body2">
          Use a private terminal in the same environment and as the same user that runs T3 Code.
        </Typography>
        <Typography variant="body2" component="div">
          <ul>
            <li>Standard install: leave the field empty if the server and your terminal both use the same default directory (usually the service user's .t3 directory).</li>
            <li>systemd: run <code>systemctl cat t3code.service</code> with your actual unit name. For a user service, add <code>--user</code>. Check the service user, <code>--base-dir</code>, and <code>T3CODE_HOME</code> (including environment files or the launch script).</li>
            <li>Container: check its launch arguments, <code>T3CODE_HOME</code>, and mounted data directory. Run the command inside the T3 Code container as its service user, using the path inside the container.</li>
          </ul>
        </Typography>
        <TextField
          label="T3 Code base directory"
          value={baseDir}
          fullWidth
          onChange={(event) => {
            setBaseDir(event.target.value)
            setCopyStatus('')
          }}
          helperText="Enter the server's resolved path for a custom install. This field only changes the POSIX shell commands here."
        />
        <Box component="pre" sx={{ m: 0, p: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12, bgcolor: 'action.hover', borderRadius: 1 }}>{commands.issue}</Box>
        <Box>
          <Button onClick={copyCommand}>Copy token command</Button>
          <Typography variant="caption" role="status">{copyStatus}</Typography>
        </Box>
        <Typography variant="body2">
          Paste the output into Token. To rotate, test and save the replacement before revoking the old session.
          List sessions in the same environment, identify the old session by label and creation time, then replace SESSION_ID with its ID.
        </Typography>
        <Box component="pre" sx={{ m: 0, p: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12, bgcolor: 'action.hover', borderRadius: 1 }}>{commands.list}{'\n'}{commands.revoke}</Box>
      </Stack>
    </Box>
  )
}

export function ConnectionForm({ form, saved, onChange }) {
  const set = (name) => (event) => onChange({ ...form, [name]: event.target.value })
  const check = (name) => (event) => onChange({ ...form, [name]: event.target.checked })
  const moved = connectionMoved(form, saved)
  return (
    <Stack spacing={2} sx={{ mt: 1 }}>
      <Typography variant="body2" color="text.secondary">
        Imports quota that T3 Code has already collected. Synchronizing never asks T3 Code to refresh and needs no Codex or Claude login.
      </Typography>
      <Alert severity="warning">
        A T3 Code read token is not limited to usage. Whoever holds it can also read your threads, projects and settings, and can ask
        T3 Code to refresh its providers. It is stored encrypted and sent only to the authorized address.{' '}
        <a href={T3_DOCS_URL} target="_blank" rel="noreferrer">What the token can do</a>
      </Alert>
      <TokenSetup rotating={Boolean(saved)} />
      <TextField label="Name" value={form.name} onChange={set('name')} required />
      <TextField label="Server address" value={form.base_url} onChange={set('base_url')} placeholder="https://t3.example.com" required />
      <TextField
        label="Token"
        type="password"
        autoComplete="off"
        value={form.token}
        onChange={set('token')}
        required={!saved}
        helperText={saved ? 'Leave blank to reuse the stored token for Test and Save.' : 'Tokens with more than orchestration:read are refused.'}
      />
      {moved && !form.token.trim() && (
        <Alert severity="warning">
          The HTTPS certificate verifies the destination hostname or IP. T3 Code’s public environment ID is only a consistency check.
          Confirm you control this destination, including any proxy that handles the token.
          <FormControlLabel
            control={<Checkbox checked={Boolean(form.confirm_token_reuse)} onChange={check('confirm_token_reuse')} />}
            label="Send the stored token to this address"
          />
        </Alert>
      )}
      {saved && form.token.trim() && (
        <FormControlLabel
          control={<Checkbox checked={Boolean(form.confirm_environment_change)} onChange={check('confirm_environment_change')} />}
          label="Test a different environment with the replacement token"
        />
      )}
      <FormControlLabel control={<Checkbox checked={form.trusted_private} onChange={check('trusted_private')} />} label="Trusted private network" />
      <Typography variant="caption" color="text.secondary" sx={{ mt: '-8px !important' }}>
        Allows private addresses and plain http. Over http, others on that network can read the token.
      </Typography>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
        <TextField label="Sync every (seconds)" type="number" value={form.sync_interval_seconds} onChange={set('sync_interval_seconds')} fullWidth />
        <TextField label="Stale after (minutes)" type="number" value={form.stale_after_minutes} onChange={set('stale_after_minutes')} fullWidth />
      </Stack>
      <FormControlLabel control={<Checkbox checked={form.is_enabled} onChange={check('is_enabled')} />} label="Enable this connection" />
    </Stack>
  )
}

function ConnectionDialog({ connection, onClose, onSaved }) {
  const [form, setForm] = useState(() => (connection ? connectionToForm(connection) : emptyConnectionForm()))
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)
  const [revision, setRevision] = useState(connection?.revision)
  const saved = connection && { ...connection, revision }
  const problem = connectionProblem(form, connection)

  function change(next) {
    setForm(next.base_url !== form.base_url || next.token !== form.token || next.trusted_private !== form.trusted_private
      ? { ...next, confirm_token_reuse: false, confirm_environment_change: false }
      : next)
    setResult(null)
    setError('')
  }

  async function run(kind, action) {
    setBusy(kind)
    setError('')
    setResult(null)
    try {
      await action()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy('')
    }
  }

  const test = () => run('test', async () => {
    const candidate = candidatePayload(form, saved)
    const tested = saved
      ? await api.testSavedT3Connection(saved.id, candidate)
      : await api.testT3Connection(candidate)
    if (tested.revision != null) setRevision(tested.revision)
    setResult(tested)
  })

  const save = () => run('save', async () => {
    const payload = connectionPayload(form, saved)
    if (result?.environment_changed) payload.environment_ref = result.environment_ref
    await (connection ? api.updateT3Connection(connection.id, payload) : api.createT3Connection(payload))
    await onSaved()
  })

  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>{connection ? `Edit ${connection.name}` : 'Connect T3 Code'}</DialogTitle>
      <DialogContent>
        <ConnectionForm form={form} saved={connection} onChange={change} />
        {error && <Alert severity="error" sx={{ mt: 2 }}>{error}</Alert>}
        {result && <Box sx={{ mt: 2 }}>
          <TestResult result={result} />
          {result.environment_changed && (
            <Alert severity="warning">
              The test verified all bound accounts on environment {result.environment_ref.slice(0, 12)}.
              Save to confirm this environment and start separate usage history.
            </Alert>
          )}
        </Box>}
        {problem && <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 2 }}>{problem}</Typography>}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 3 }}>
        <Button color="inherit" onClick={onClose} disabled={Boolean(busy)}>Cancel</Button>
        <Button onClick={test} disabled={Boolean(busy || problem)}>{busy === 'test' ? 'Testing…' : 'Test'}</Button>
        <Button variant="contained" onClick={save} disabled={Boolean(busy || problem || (form.confirm_environment_change && form.token.trim() && !result))}>{busy === 'save' ? 'Saving…' : 'Save'}</Button>
      </DialogActions>
    </Dialog>
  )
}

export function ImportDialog({ connection, account, configs, measured = new Set(), onClose, onImported }) {
  const [named, setNamed] = useState([])
  const candidates = importTargets(configs, account, connection, measured, named)
  const [target, setTarget] = useState(account.config_id || connection.bindings.find((binding) => binding.instance_id === account.instance_id)?.config_id || '')
  const [confirmation, setConfirmation] = useState(null)
  const [separate, setSeparate] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit() {
    setBusy(true)
    setError('')
    try {
      await api.importT3Account(connection.id, {
        instance_id: account.instance_id,
        account_ref: account.account_ref,
        ...(target ? { config_id: target } : {}),
        ...(separate ? { confirm_separate_account: true } : {}),
      })
      await onImported()
    } catch (err) {
      setConfirmation(['possible_duplicate', 'confirm_account_switch'].includes(err.code) ? err.code : null)
      setNamed(err.detail?.config_ids || [])
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} fullWidth maxWidth="sm">
      <DialogTitle>Import {accountTitle(account)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ mt: 1 }}>
          <TextField select label="Import as" value={target} onChange={(event) => { setTarget(event.target.value); setConfirmation(null); setSeparate(false); setError('') }}>
            <MenuItem value="">New {providerDisplayName(account.provider)} provider</MenuItem>
            {candidates.map((config) => (
              <MenuItem key={config.id} value={config.id}>Switch “{config.label}” to T3 Code</MenuItem>
            ))}
          </TextField>
          {target && (
            <Alert severity="info">
              This provider will use T3 Code and keep earlier history separate.
              {account.provider === 'claude_code'
                ? ' You can switch back to the standalone collector. It will need a new quota report.'
                : ' A stored direct credential stays encrypted so you can switch back.'}
            </Alert>
          )}
          {error && <Alert severity={confirmation ? 'warning' : 'error'}>{error}</Alert>}
          {confirmation && (
            <FormControlLabel
              control={<Checkbox checked={separate} onChange={(event) => setSeparate(event.target.checked)} />}
              label={confirmation === 'confirm_account_switch' ? 'Switch this provider to the selected account' : 'This is a separate account'}
            />
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 3 }}>
        <Button color="inherit" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="contained" onClick={submit} disabled={busy || (confirmation && !separate)}>{busy ? 'Importing…' : 'Import'}</Button>
      </DialogActions>
    </Dialog>
  )
}

export function ConnectionCard({ connection, configs, busy, onToggle, onTest, onSync, onEdit, onRemove, onImport, onSwitchBack }) {
  const status = connectionStatus(connection)
  const expiry = tokenExpiry(connection)
  const label = (id) => configs.find((config) => config.id === id)?.label || `#${id}`
  const bound = new Set(connection.bindings.map((binding) => binding.instance_id))
  const available = (connection.accounts || []).filter(
    (account) => !bound.has(account.instance_id)
      || connection.bindings.some((binding) => binding.instance_id === account.instance_id && needsConfirmation(binding)),
  )
  const actions = [
    ['Test connection', 'Test', onTest, <BoltRoundedIcon key="t" fontSize="small" />],
    ['Sync now (does not refresh T3 Code)', 'Sync', onSync, <CloudSyncRoundedIcon key="s" fontSize="small" />, !connection.is_enabled],
    ['Edit connection', 'Edit', onEdit, <EditRoundedIcon key="e" fontSize="small" />],
    ['Remove connection', 'Remove', onRemove, <DeleteOutlineRoundedIcon key="r" fontSize="small" />],
  ]
  return (
    <Box className="integration-card">
      {/* Wraps, so that the actions stay reachable on a narrow screen. */}
      <div className="integration-card-header" style={{ flexWrap: 'wrap' }}>
        <Box sx={{ flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' }}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <Typography component="h3" variant="subtitle1">{connection.name}</Typography>
            <Chip size="small" color={status.color} label={status.label} />
          </Stack>
          <Typography variant="body2" color="text.secondary">
            {connection.base_url}
            {connection.server_version ? ` · T3 Code ${connection.server_version}` : ''}
            {` · syncs every ${connection.sync_interval_seconds} s`}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
            Last successful sync: {connection.last_success_at ? formatDateTime(connection.last_success_at) : 'Never'}
          </Typography>
          {connection.status === 'connected' && connection.failed_imports > 0 && (
            <Typography variant="caption" color="warning.main" sx={{ display: 'block' }}>
              Connected, but {connection.failed_imports} import(s) failed in the last sync. They are tried again with the next one.
            </Typography>
          )}
          {expiry && <Typography variant="caption" color={expiry.warning ? 'warning.main' : 'text.secondary'} sx={{ display: 'block' }}>{expiry.text}</Typography>}
          {connection.error_message && <Typography variant="caption" color="error.main" sx={{ display: 'block' }}>{connection.error_message}</Typography>}
        </Box>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Switch checked={connection.is_enabled} disabled={busy} onChange={onToggle} slotProps={{ input: { 'aria-label': `Enable ${connection.name}` } }} />
          {actions.map(([title, verb, action, icon, off]) => (
            <Tooltip title={title} key={verb}>
              <span><IconButton size="small" color={verb === 'Remove' ? 'error' : 'default'} disabled={busy || Boolean(off)} onClick={action} aria-label={`${verb} ${connection.name}`}>{icon}</IconButton></span>
            </Tooltip>
          ))}
        </Stack>
      </div>
      <Stack spacing={1} sx={{ px: 2.5, py: 2 }}>
        {connection.bindings.map((binding) => {
          const state = bindingState(binding.state)
          return (
            <Stack key={binding.config_id} direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }} useFlexGap>
              <Box>
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                  <Typography variant="body2">{providerDisplayName(binding.provider)} ({binding.label})</Typography>
                  <Chip size="small" color={state.color} label={state.label} />
                </Stack>
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                  {binding.message || (binding.observed_at ? `Updated by T3 Code ${formatDateTime(binding.observed_at)}` : 'No reading yet')}
                </Typography>
                {binding.possible_duplicates.length > 0 && (
                  <Typography variant="caption" color="warning.main" sx={{ display: 'block' }}>
                    May be the same account as {binding.possible_duplicates.map(label).join(', ')}
                  </Typography>
                )}
              </Box>
              <Button size="small" disabled={busy} onClick={() => onSwitchBack(binding)}>Use direct source</Button>
            </Stack>
          )
        })}
        {available.map((account) => (
          <Stack key={account.instance_id} direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
            <Box>
              <Typography variant="body2">{accountTitle(account)}</Typography>
              <Typography variant="caption" color="text.secondary">
                {account.unsupported_reason || `${providerDisplayName(account.provider)} · ${account.windows.length} quota window(s)`}
              </Typography>
            </Box>
            <Button size="small" variant="outlined" disabled={busy || Boolean(account.unsupported_reason)} onClick={() => onImport(account)}>Import</Button>
          </Stack>
        ))}
        {connection.status === 'connected' && connection.accounts?.length === 0 && (
          <Typography variant="body2" color="text.secondary">T3 Code lists no provider accounts.</Typography>
        )}
      </Stack>
    </Box>
  )
}

export default function T3ConnectionsSection({ configs, onProvidersChanged }) {
  const [connections, setConnections] = useState(null)
  const [notice, setNotice] = useState(null)
  const [busyId, setBusyId] = useState(null)
  const [dialog, setDialog] = useState(null)
  const generation = useRef(0)

  const load = useCallback(async () => {
    const current = ++generation.current
    try {
      const rows = await api.t3Connections()
      // A slow, older answer must not replace a newer one.
      if (current === generation.current) setConnections(rows)
    } catch (err) {
      if (current === generation.current) {
        setConnections((rows) => rows || [])
        setNotice({ severity: 'error', text: err.message })
      }
    }
  }, [])

  useEffect(() => {
    load()
    return () => { generation.current += 1 }
  }, [load])

  const connecting = connections?.some((connection) => connection.status === 'connecting')
  useEffect(() => {
    if (!connecting) return undefined
    const timer = setTimeout(load, CONNECTING_REFRESH_MS)
    return () => clearTimeout(timer)
  }, [connecting, connections, load])

  // ``text`` is the success message, or a function from the result to a notice.
  async function act(id, action, text) {
    setBusyId(id)
    setNotice(null)
    try {
      const result = await action()
      if (text) setNotice(typeof text === 'function' ? text(result) : { severity: 'success', text })
      await load()
      return true
    } catch (err) {
      setNotice({ severity: 'error', text: err.message })
      return false
    } finally {
      setBusyId(null)
    }
  }

  const finishDialog = async (providersChanged) => {
    setDialog(null)
    await load()
    if (providersChanged) await onProvidersChanged()
  }

  return (
    <Paper id="t3-code" className="settings-panel glass-panel" variant="outlined">
      <div className="settings-panel-header">
        <Box>
          <Typography variant="h6">T3 Code connections</Typography>
          <Typography variant="body2" color="text.secondary">
            Use quota that a T3 Code server already collects as the source for ordinary providers.
          </Typography>
        </Box>
        <Button variant="outlined" size="small" startIcon={<AddRoundedIcon />} onClick={() => setDialog({ kind: 'edit' })}>Connect T3 Code</Button>
      </div>
      <Box sx={{ p: 2 }}>
        {notice && <Alert severity={notice.severity} sx={{ mb: 2 }} onClose={() => setNotice(null)}>{notice.text}</Alert>}
        {connections === null ? (
          <Box className="loading-state"><CircularProgress size={22} /></Box>
        ) : connections.length === 0 ? (
          <Typography color="text.secondary">No T3 Code server connected. Existing providers keep their own sources.</Typography>
        ) : (
          <Stack spacing={1.5}>
            {connections.map((connection) => (
              <ConnectionCard
                key={connection.id}
                connection={connection}
                configs={configs}
                busy={busyId === connection.id}
                onToggle={() => act(connection.id, () => api.updateT3Connection(connection.id, { is_enabled: !connection.is_enabled }))}
                onTest={() => act(connection.id, () => api.testSavedT3Connection(connection.id), (result) => ({ severity: 'success', text: `Connected to T3 Code ${result.server_version}.` }))}
                onSync={() => act(connection.id, async () => {
                  const result = await api.syncT3Connection(connection.id)
                  await onProvidersChanged()
                  return result
                }, syncNotice)}
                onEdit={() => setDialog({ kind: 'edit', connection })}
                onRemove={() => setDialog({ kind: 'remove', connection })}
                onImport={(account) => setDialog({ kind: 'import', connection, account })}
                onSwitchBack={async (binding) => {
                  if (await act(connection.id, () => api.switchToDirectSource(binding.config_id), `${binding.label} uses its direct source again.`)) await onProvidersChanged()
                }}
              />
            ))}
          </Stack>
        )}
      </Box>
      {dialog?.kind === 'edit' && (
        <ConnectionDialog connection={dialog.connection} onClose={() => setDialog(null)} onSaved={() => finishDialog(false)} />
      )}
      {dialog?.kind === 'import' && (
        <ImportDialog
          connection={dialog.connection}
          account={dialog.account}
          configs={configs}
          measured={new Set(connections.flatMap((connection) => connection.bindings.map((binding) => binding.config_id)))}
          onClose={() => setDialog(null)}
          onImported={() => finishDialog(true)}
        />
      )}
      {dialog?.kind === 'remove' && (
        <Dialog open onClose={() => setDialog(null)}>
          <DialogTitle>Remove {dialog.connection.name}?</DialogTitle>
          <DialogContent>
            <Typography>
              The stored token is deleted. Imported providers and their history stay, but receive no new readings. Also revoke the token in
              T3 Code with <code>t3 auth session revoke</code>.
            </Typography>
          </DialogContent>
          <DialogActions sx={{ px: 3, pb: 3 }}>
            <Button color="inherit" onClick={() => setDialog(null)}>Cancel</Button>
            <Button
              color="error"
              variant="contained"
              onClick={async () => {
                const { id } = dialog.connection
                setDialog(null)
                if (await act(id, () => api.deleteT3Connection(id))) await onProvidersChanged()
              }}
            >
              Remove
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </Paper>
  )
}
