import { useCallback, useEffect, useRef, useState } from 'react'
import { api, passwordRejected, queryString } from '../api'
import { dateTime, Dialog, idempotency, Metric, pktInputToUtc, reasonGap, StillNeeded } from '../App'
import { Icon } from '../Icon'
import type { AttendanceEvent, Device } from '../types'
import './SafeAttendanceRepair.css'
import './ManualForceRelease.css'
import { withBase } from '../classic'
import { deviceNameMatches } from '../lib/deviceSearch'
import { holdInView } from './attendance/holdInView'
import { useShownRuns } from './attendance/shownRuns'

type Toast = { notice: (text: string) => void; error: (text: string) => void }
type Counts = { checked: number; ready: number; review: number; attention?: number; waiting: number; confirmed: number; stopped: number; skipped: number; already_confirmed: number; already_delivering: number; unavailable_devices: number }
export type ForceRun = {
  job_id: string; status: string; actor: string; counts: Counts; signature: string | null;
  execution_enabled: boolean; created_at: string; updated_at: string; expires_at: string | null; last_error: string | null;
  devices: Array<{ connector_id: string; name: string; serial: string; status: string; checked: number; ready: number; synced_at: string | null; error: string | null }>
}
type Item = { id: number; status: string; needs_attention?: boolean; reason: string; name: string | null; user_id: string; device_name: string; device_serial: string; time: string }
type Page = { rows: Item[]; next_cursor: number | null }
const punchCount = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'punch' : 'punches'}`
const deviceCount = (count: number) => `${count.toLocaleString()} ${count === 1 ? 'device' : 'devices'}`
const PAGE = 25
const root = '/api/v2/attendance-force-releases'
const finished = new Set(['COMPLETED', 'COMPLETED_WITH_REVIEW', 'STOPPED', 'EXPIRED'])
const label: Record<string, string> = {
  CHECKING: 'Checking punches', CHECKED: 'Ready to review', RUNNING: 'Preparing delivery', WAITING_ORACLE: 'Waiting for Oracle',
  PAUSED: 'Paused', STOPPING: 'Stopping — accounting for queued deliveries', STOPPED: 'Stopped', EXPIRED: 'Check expired',
  COMPLETED: 'Finished', COMPLETED_WITH_REVIEW: 'Finished — some punches need attention', BASELINE: 'Waiting',
  SYNC_PENDING: 'Waiting', SYNCING: 'Syncing', RELEASING: 'Preparing delivery', DONE: 'Prepared', UNAVAILABLE: 'Couldn’t sync',
  SKIPPED: 'Skipped after recheck', READY: 'Ready to release', NEEDS_REVIEW: 'Cannot release', CONFIRMED: 'Confirmed by Oracle', EXCLUDED: 'Excluded',
}
// A check can be approved for 15 minutes. ADD keeps its state after that, so the page says that it is over.
const stateOf = (row: ForceRun) => row.status === 'CHECKED' && row.expires_at && Date.parse(row.expires_at) <= Date.now() ? 'EXPIRED' : row.status
const message = (error: unknown) => error instanceof Error ? error.message : 'Could not reach ADD. Please try again.'

export function ManualForceRelease({ devices, toast, initialConnectorId }: { devices: Device[]; toast: Toast; initialConnectorId?: string | null }) {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [scope, setScope] = useState<'SELECTED' | 'ALL_PAKISTAN'>('SELECTED')
  const [selected, setSelected] = useState<string[]>(initialConnectorId ? [initialConnectorId] : [])
  const [deviceSearch, setDeviceSearch] = useState('')
  const [allDates, setAllDates] = useState(true)
  const [from, setFrom] = useState(''); const [to, setTo] = useState('')
  const [run, setRun] = useState<ForceRun | null>(null)
  const [history, setHistory] = useState<ForceRun[]>([])
  const [historyCursor, setHistoryCursor] = useState<number | null>(null)
  const [items, setItems] = useState<Page | null>(null)
  const [itemsFailed, setItemsFailed] = useState(false); const [again, setAgain] = useState(0)
  const [filter, setFilter] = useState(''); const [search, setSearch] = useState('')
  const [cursor, setCursor] = useState(0); const [back, setBack] = useState<number[]>([])
  const [loadingOlder, setLoadingOlder] = useState(false)
  // Which page the rows below belong to: Next stays grey until the page asked for is here.
  const [shownPage, setShownPage] = useState('')
  const wantedPage = [run?.job_id, filter, search, cursor].join('|')
  const pageLoading = shownPage !== wantedPage
  // The place of the first row below in the list, and whether that list is the whole check. Both change together with the rows.
  const [place, setPlace] = useState({ first: 1, whole: true })
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [disconnected, setDisconnected] = useState(false)
  const [confirm, setConfirm] = useState<'START' | 'PAUSE' | 'RESUME' | 'STOP' | null>(null)
  const [password, setPassword] = useState(''); const [reason, setReason] = useState('')
  const request = useRef<{ content: string; key: string } | null>(null)
  const approvalKey = useRef(idempotency('force-approval'))
  const active = useRef<string | null>(null)
  // A run opened from the address is far below the top of the page: bring it, or its message, into view once.
  const fromAddress = useRef(false)
  const checkButton = useRef<HTMLButtonElement>(null)
  const letGo = useRef<() => void>(() => undefined)
  // False once this panel has left the screen: a late answer must not write its run into the address of another page.
  const onScreen = useRef(true)
  useEffect(() => { onScreen.current = true; return () => { onScreen.current = false } }, [])
  const shownRuns = useShownRuns()
  const open = useCallback((value: ForceRun) => {
    if (!onScreen.current) return
    if (active.current !== value.job_id) { setItems(null); setError(''); setItemsFailed(false) }
    shownRuns.add(value.job_id)
    active.current = value.job_id; setRun(value); setCursor(0); setBack([])
    const url = new URL(window.location.href)
    url.searchParams.set('force_run', value.job_id); url.searchParams.set('view', 'needs-review')
    window.history.replaceState(window.history.state, '', url)
  }, [shownRuns])
  const loadHistory = useCallback(async (before?: number) => {
    const result = await api<{ enabled: boolean; rows: ForceRun[]; next_cursor: number | null }>(root + queryString({ before }))
    setEnabled(result.enabled); setHistory(old => before ? [...old, ...result.rows] : result.rows); setHistoryCursor(result.next_cursor)
  }, [])
  // The open run and its line in the list below always say the same.
  const keep = useCallback((value: ForceRun) => {
    setRun(value)
    setHistory(old => old.map(row => (row.job_id === value.job_id ? value : row)))
  }, [])
  const readHistory = useCallback(() => {
    setLoadFailed(false)
    void loadHistory().catch(() => setLoadFailed(true))
  }, [loadHistory])
  useEffect(() => {
    readHistory()
    const id = new URLSearchParams(window.location.search).get('force_run')
    if (id) {
      fromAddress.current = shownRuns.isNew(id)
      // Another run may have been opened before this answer arrives: then it comes too late.
      void api<ForceRun>(`${root}/${encodeURIComponent(id)}`)
        .then(value => { if (!active.current) open(value) })
        .catch(err => { shownRuns.add(id); if (!active.current) setError(message(err)) })
    }
  }, [readHistory, open, shownRuns])
  useEffect(() => {
    if (!fromAddress.current || (!run && !error)) return
    fromAddress.current = false
    letGo.current = holdInView(checkButton.current)
  }, [run, error])
  useEffect(() => () => letGo.current(), [])
  useEffect(() => {
    if (!run || finished.has(run.status)) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const value = await api<ForceRun>(`${root}/${run.job_id}`)
        if (!stopped && active.current === value.job_id) { keep(value); setDisconnected(false) }
      } catch { if (!stopped) setDisconnected(true) }
      if (!stopped) timer = setTimeout(poll, 3000)
    }
    timer = setTimeout(poll, 3000)
    return () => { stopped = true; clearTimeout(timer); setDisconnected(false) }
  }, [run?.job_id, run?.status])
  useEffect(() => {
    if (!run) return
    const abort = new AbortController()
    const timer = setTimeout(() => void api<Page>(`${root}/${run.job_id}/items` + queryString({ cursor, state: filter, search, limit: PAGE }), { signal: abort.signal })
      .then(page => { setItems(page); setShownPage(wantedPage); setPlace({ first: back.length * PAGE + 1, whole: !filter && !search }); setItemsFailed(false) }).catch(() => { if (!abort.signal.aborted) setItemsFailed(true) }), 250)
    return () => { clearTimeout(timer); abort.abort() }
  }, [run?.job_id, run?.updated_at, cursor, filter, search, again])

  // The message with Retry is above the punches, far from Next: after a failure Next asks for the same page again.
  const readItemsAgain = () => { setItemsFailed(false); setAgain(n => n + 1) }

  const check = async () => {
    setBusy(true); setError('')
    try {
      const content = JSON.stringify({ scope, connector_ids: scope === 'ALL_PAKISTAN' ? [] : selected,
        from_time: allDates ? null : pktInputToUtc(from) || null, to_time: allDates ? null : pktInputToUtc(to) || null })
      if (request.current?.content !== content) request.current = { content, key: idempotency('force-check') }
      const value = await api<ForceRun>(root, { method: 'POST', body: JSON.stringify({ ...JSON.parse(content), idempotency_key: request.current.key }) })
      open(value); request.current = null; void loadHistory().catch(() => undefined)
    } catch (err) { setError(err instanceof RangeError ? 'Check the dates: the year needs four digits.' : message(err)) } finally { setBusy(false) }
  }
  const approve = async (event: React.FormEvent) => {
    event.preventDefault(); if (!run || !confirm) return
    setBusy(true); setError('')
    try {
      const body = confirm === 'START'
        ? { signature: run.signature, reason, password, idempotency_key: approvalKey.current }
        : { action: confirm, password, idempotency_key: approvalKey.current }
      const value = await api<ForceRun>(`${root}/${run.job_id}/${confirm === 'START' ? 'start' : 'control'}`, { method: 'POST', body: JSON.stringify(body) })
      keep(value); setConfirm(null); setPassword(''); setReason(''); approvalKey.current = idempotency('force-approval')
      toast.notice(confirm === 'START' ? 'Approval saved. ADD is refreshing terminals before delivery.' : 'Your action is saved.')
    } catch (err) { if (passwordRejected(err)) setPassword(''); setError(message(err)) } finally { setBusy(false) }
  }
  const showConfirm = (action: typeof confirm) => { setConfirm(action); setError(''); setPassword(''); approvalKey.current = idempotency('force-approval') }
  // The new check takes the place of the run on the page. A window opened now would then approve or stop the wrong one.
  const savingCheck = busy && !confirm
  const readyDevices = run?.devices.filter(d => d.ready > 0) ?? []
  const syncInProgress = run?.devices.some(d => ['SYNCING', 'SYNC_PENDING'].includes(d.status))
  const groups = new Map<string, Item[]>()
  items?.rows.forEach(item => { const key = `${item.device_serial} · ${item.user_id}`; groups.set(key, [...(groups.get(key) || []), item]) })
  // Why “Sync and check” is grey. Said only after a good answer, so there is one text at a time.
  const checkNeeds = scope === 'SELECTED' && !selected.length ? 'Tick at least one device first.'
    : allDates ? ''
      : !from ? 'Choose the From date and time.'
        : !to ? 'Choose the Before date and time.'
          : from >= to ? 'Before must be later than From.' : ''
  const deviceWords = deviceSearch.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shownDevices = devices.filter(d => !d.is_spare && (deviceWords.every(word => `${d.display_name} ${d.zkt?.serial || ''}`.toLowerCase().includes(word)) || deviceNameMatches(d, deviceSearch)))
  const hiddenSelected = selected.filter(id => !shownDevices.some(d => d.connector_id === id)).length
  return <section className="panel safe-repair manual-force" aria-label="Force release attendance">
    <header className="safe-repair-header"><div><h2>Force release attendance</h2><p>Sync current terminal users, review matching punches, then approve their release.</p></div><span className="badge"><Icon name="shield" /> Manual approval only</span></header>
    <div className="safe-repair-body">
      <p>While the automatic release is on, ADD sends the held punches it is sure about by itself. Use this box to release matching punches by hand.</p>
      <h3>1. Select and sync</h3>
      <fieldset className="force-scope"><legend>Devices to check</legend><label><input type="radio" name="force-scope" checked={scope === 'SELECTED'} onChange={() => setScope('SELECTED')} /> Selected devices</label><label><input type="radio" name="force-scope" checked={scope === 'ALL_PAKISTAN'} onChange={() => setScope('ALL_PAKISTAN')} /> All Pakistan</label></fieldset>
      {scope === 'SELECTED' ? <><label className="force-device-search">Find a device<input type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={deviceSearch} onChange={e => setDeviceSearch(e.target.value)} placeholder="Name or terminal serial" /></label><div className="force-device-picker" role="group" aria-label="Select devices">{shownDevices.map(d => <label key={d.connector_id}><input type="checkbox" checked={selected.includes(d.connector_id)} onChange={e => setSelected(old => e.target.checked ? [...old, d.connector_id] : old.filter(id => id !== d.connector_id))} /><span><strong>{d.display_name}</strong><small>{d.zkt?.serial || 'Serial not reported'} · {d.hardware_id} · {d.connected ? 'Online' : 'Unavailable'}</small></span></label>)}{deviceWords.length > 0 && !shownDevices.length && <p role="status">No device matches this search.</p>}</div><p className="force-selection-count">{selected.length} {selected.length === 1 ? 'device' : 'devices'} selected{hiddenSelected ? ` (${hiddenSelected} not shown)` : ''}</p></> : <p>Checks all active devices across Pakistan. Spares are excluded. Unavailable devices will be listed separately.</p>}
      <label className="force-inline"><input type="checkbox" checked={allDates} onChange={e => setAllDates(e.target.checked)} /> All saved dates</label>
      {!allDates && <div className="safe-repair-scope"><label>From (PKT)<input type="datetime-local" max="9999-12-31T23:59" value={from} onChange={e => setFrom(e.target.value)} /></label><label>Before (PKT)<input type="datetime-local" max="9999-12-31T23:59" value={to} onChange={e => setTo(e.target.value)} /></label></div>}
      <button ref={checkButton} className="button primary" disabled={!enabled || busy || (scope === 'SELECTED' && !selected.length) || (!allDates && (!from || !to || from >= to))} onClick={() => void check()}>{savingCheck ? 'Saving check…' : 'Sync and check'}</button>
      {enabled === null && (loadFailed
        ? <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>Force release could not be loaded. Check the connection and try again.</span><button className="button secondary" type="button" onClick={readHistory}>Retry</button></div>
        : <p role="status">Loading…</p>)}
      {enabled && !busy && checkNeeds && <p>{checkNeeds}</p>}
      {enabled === false && <p role="status">Manual force release is awaiting production qualification.</p>}
      {disconnected && <p role="status" className="message pattern-waiting">Connection lost. Your run is saved and continues on ADD. Reconnecting…</p>}
      {error && !confirm && <p className="message pattern-blocked" role="alert">{error}</p>}
      {run && <div className="safe-repair-run">
        <div className="safe-repair-heading"><h3 aria-live="polite">{run.status === 'RUNNING' && syncInProgress ? 'Refreshing terminals' : label[stateOf(run)]}</h3><a href={withBase(`/attendance?view=needs-review&force_run=${run.job_id}`)} target="_blank" rel="noreferrer">Saved run link</a></div>
        <ol className="safe-repair-steps" aria-label="Release progress">{['Sync and check', 'Review', 'Refreshing terminals', 'Preparing delivery', 'Waiting for Oracle', 'Finished'].map((step, i) => <li key={step} aria-current={(run.status === 'CHECKING' ? 0 : run.status === 'CHECKED' ? 1 : run.status === 'RUNNING' ? syncInProgress ? 2 : 3 : run.status === 'WAITING_ORACLE' ? 4 : run.status.startsWith('COMPLETED') ? 5 : -1) === i ? 'step' : undefined}>{step}</li>)}</ol>
        <div className="safe-repair-counts"><Metric label="Ready to release" value={run.counts.ready} icon="shield" detail="Matching current user and CNIC" /><Metric label="Cannot release" value={run.counts.review} icon="alert" detail="Saved safely for review" tone={run.counts.review ? 'warning' : 'neutral'} /><Metric label="Already confirmed" value={run.counts.already_confirmed} icon="check" detail="Excluded from this release" /><Metric label="Devices unavailable" value={run.counts.unavailable_devices} icon="server" detail="Ready devices can proceed" /></div>
        {!['CHECKING', 'CHECKED'].includes(run.status) && <p role="status">{run.counts.confirmed.toLocaleString()} confirmed · {(run.counts.waiting - ((run.counts.attention ?? run.counts.review) - run.counts.review)).toLocaleString()} waiting · {run.counts.skipped.toLocaleString()} skipped · {run.counts.stopped.toLocaleString()} stopped · {(run.counts.attention ?? run.counts.review).toLocaleString()} {(run.counts.attention ?? run.counts.review) === 1 ? 'needs' : 'need'} attention</p>}
        {run.counts.already_delivering > 0 && <p>{punchCount(run.counts.already_delivering)} already {run.counts.already_delivering === 1 ? 'has' : 'have'} a delivery in progress and will not be sent again.</p>}
        <ul className="safe-repair-devices">{run.devices.map(d => <li key={d.connector_id}><strong>{d.name} · {d.serial || 'Serial not reported'}</strong><span>{d.status === 'CHECKED' ? 'Ready' : label[d.status]} · {d.checked.toLocaleString()} checked{d.synced_at ? ` · Last terminal sync ${dateTime(d.synced_at)}` : ''}</span>{d.error && <span>{d.error}</span>}</li>)}</ul>
        {run.status === 'CHECKED' && <div className="safe-repair-next"><h3>2. Review and approve</h3><p>Only the ready punches listed in this saved check can be released. Later punches need another manual run.</p><button className="button primary" disabled={savingCheck || !run.signature || !run.execution_enabled || !run.counts.ready} onClick={() => showConfirm('START')}>Force release {punchCount(run.counts.ready)}</button>{!run.signature && <p>This review expired or belongs to another administrator. Sync and check again.</p>}{!run.execution_enabled && run.counts.ready > 0 && <p>Release is not enabled for every ready device in this selection yet.</p>}<small>Review expires {dateTime(run.expires_at)}</small></div>}
        {run.last_error && <p role="status">{run.last_error}</p>}
        {['RUNNING', 'WAITING_ORACLE', 'PAUSED'].includes(run.status) && <div className="safe-repair-actions"><button className="button secondary" disabled={savingCheck} onClick={() => showConfirm(run.status === 'PAUSED' ? 'RESUME' : 'PAUSE')}>{run.status === 'PAUSED' ? 'Resume' : 'Pause'}</button><button className="button secondary" disabled={savingCheck} onClick={() => showConfirm('STOP')}>Stop</button><span>You can close this page. Your run is saved.</span></div>}
        <div className="safe-repair-filter"><label>Show punches<select value={filter} onChange={e => { setFilter(e.target.value); setCursor(0); setBack([]) }}><option value="">All results</option>{['READY', 'NEEDS_REVIEW', 'SKIPPED', 'EXCLUDED', 'WAITING_ORACLE', 'CONFIRMED', 'STOPPED'].map(s => <option key={s} value={s}>{label[s]}</option>)}</select></label><label>Find an employee<input type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={search} onChange={e => { setSearch(e.target.value); setCursor(0); setBack([]) }} placeholder="Name or user ID" /></label></div>
        {itemsFailed && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>The punches of this run could not be loaded.</span><button className="button secondary" type="button" onClick={readItemsAgain}>Retry</button></div>}
        {items?.rows.some(item => item.status === 'NEEDS_REVIEW' && !item.needs_attention) && <p>Force release cannot send the punches marked “Cannot release”. To see what to do, look the person up under All events.</p>}
        {[...groups].map(([key, rows]) => <div className="force-employee-group" key={key}><h4>{rows[0].device_name} · {rows[0].name || `User ${rows[0].user_id}`}</h4><small>{rows[0].device_serial} · User {rows[0].user_id}</small><ul className="safe-repair-items">{rows.map(item => <li key={item.id}><span>{dateTime(item.time)}</span><div><strong>{item.needs_attention ? 'Needs attention' : label[item.status] || item.status}</strong><span>{item.reason}</span></div></li>)}</ul></div>)}
        {!itemsFailed && (items === null ? <p role="status">Loading punches…</p> : !items.rows.length && <p>No punches in this view yet.</p>)}
        <div className="safe-repair-actions"><button className="button secondary" disabled={!back.length} onClick={() => { setCursor(back.at(-1) || 0); setBack(old => old.slice(0, -1)) }}>Previous</button><button className="button secondary" disabled={!items?.next_cursor} aria-disabled={pageLoading && !itemsFailed} onClick={() => { if (pageLoading) { if (itemsFailed) readItemsAgain(); return } setBack(old => [...old, cursor]); setCursor(items?.next_cursor || 0) }}>Next</button>{items && items.rows.length > 0 && (place.first > 1 || items.next_cursor) && <span>Punches {place.first.toLocaleString()} to {(place.first + items.rows.length - 1).toLocaleString()}{place.whole && run.status !== 'CHECKING' ? ` of ${run.counts.checked.toLocaleString()}` : ''}</span>}</div>
      </div>}
      <details><summary>Saved checks and release runs</summary><ul className="safe-repair-history">{history.map(row => <li key={row.job_id}><button className="button secondary" onClick={() => open(row)}>{dateTime(row.created_at)} · {label[stateOf(row)]} · {deviceCount(row.devices.length)}</button></li>)}</ul>{enabled === null ? !loadFailed && <p>Loading…</p> : !history.length && <p>No saved checks yet.</p>}{historyCursor && <button className="button secondary" aria-disabled={loadingOlder} onClick={() => { if (loadingOlder) return; setLoadingOlder(true); void loadHistory(historyCursor).catch(err => setError(message(err))).finally(() => setLoadingOlder(false)) }}>{loadingOlder ? 'Loading…' : 'Older runs'}</button>}</details>
    </div>
    {confirm && run && <Dialog titleId="force-approve-title" title={confirm === 'START' ? `Force release ${punchCount(run.counts.ready)}` : `${confirm[0]}${confirm.slice(1).toLowerCase()} this run`} description={confirm === 'START' ? `${readyDevices.length.toLocaleString()} ready ${readyDevices.length === 1 ? 'device' : 'devices'}. ${punchCount(run.counts.review)} cannot be released; ${deviceCount(run.counts.unavailable_devices)} ${run.counts.unavailable_devices === 1 ? 'is' : 'are'} unavailable.` : confirm === 'RESUME' ? 'ADD will refresh terminals before preparing the remaining approved punches.' : confirm === 'STOP' ? 'This ends the run for good. Unlike Pause, it cannot be resumed: the punches that are left need a new check and a new approval. Records already queued continue to be accounted for. Attendance is never deleted.' : 'New records will stop entering delivery. You can resume this run later. Records already queued continue to be accounted for. Attendance is never deleted.'} onClose={() => { if (!busy) { setConfirm(null); setPassword(''); setError('') } }}><form className="dialog-body" onSubmit={approve}>
      {confirm === 'START' && <><p>You approve using the current matching terminal user and CNIC for these older punches. This records your decision; it does not create historical identity proof. ADD will refresh terminals again and skip changed matches.</p><label>Reason for release<textarea required minLength={3} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label></>}
      <label>Administrator password<input type="password" required autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} /></label>{error && <p role="alert" className="message pattern-blocked">{error}</p>}
      <footer className="dialog-actions">{!busy && <StillNeeded list={[confirm === 'START' && reasonGap(reason, 3), !password && 'Type the administrator password.']} />}<button className="button secondary" type="button" disabled={busy} onClick={() => { setConfirm(null); setPassword(''); setError('') }}>Cancel</button><button className={confirm === 'STOP' ? 'button destructive' : 'button primary'} disabled={busy || !password || (confirm === 'START' && reason.trim().length < 3)}>{busy ? 'Saving…' : confirm === 'START' ? `Approve ${punchCount(run.counts.ready)}` : 'Confirm'}</button></footer></form></Dialog>}
  </section>
}

export function ForcedPill({ evidence }: { evidence: NonNullable<AttendanceEvent['force_release']> }) {
  const [open, setOpen] = useState(false)
  const direct = evidence.policy === 'manual-direct-ords-v1'
  const automatic = evidence.administrator === 'ADD automatic release'
  return <><button type="button" className="force-pill" onClick={() => setOpen(true)} aria-label={automatic ? 'Forced attendance — view how ADD released it' : 'Forced attendance — view administrator decision'}>Forced</button>{open && <Dialog titleId="forced-evidence-title" title={automatic ? 'Automatic release' : direct ? 'Administrator Oracle send' : 'Manual force release'} onClose={() => setOpen(false)}><div className="dialog-body"><p>{automatic ? 'Released by ADD by itself' : `Approved by ${evidence.administrator}`} · {dateTime(evidence.approved_at)}</p><p>{evidence.reason}</p>{!direct && <p>Terminal sync command {evidence.sync_command_id} · Saved user list {evidence.snapshot_id}</p>}<p>Audit {evidence.audit_id}</p><a href={withBase(direct ? `/attendance?view=all-events&direct_run=${evidence.run_id}` : `/attendance?view=needs-review&force_run=${evidence.run_id}`)} target="_blank" rel="noreferrer">Open saved run</a><p>{automatic ? 'ADD released this punch by itself. No person approved it.' : 'This label records the administrator’s decision.'} Oracle delivery status is shown separately.</p></div></Dialog>}</>
}
