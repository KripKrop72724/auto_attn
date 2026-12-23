import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { api, passwordRejected, queryString } from '../api'
import {
  Dialog, PageHeader, StatusBadge, StillNeeded, WorkspaceLoading, dateTime, idempotency,
  reasonGap, relativeTime, useToast,
} from '../App'
import { Icon } from '../Icon'
import { deviceOptionLabel, pickerDevices } from '../lib/devicePickers'
import type {
  Alert, AlertQueueResponse, AlertQueueTotals, AttendanceQuarantineItem,
  AttendanceQuarantineResponse, AttendanceQuarantineReveal, Device, HealthOperatorPolicy,
} from '../types'
import { AlertCard, AppLink, alertNeedsAction, useJustMoved } from './AlertCard'
import { zoneBeside } from '../lib/zoneText'
import { keepPlaces, mergeWindow, windowLimit } from '../lib/pagedWindow'
import { useThrottledRunner } from '../lib/throttle'
import { useRemembered } from '../pageMemory'
import { AlertResolveDialog, explainOperatorError } from './AlertResolveDialog'

// Opened on demand; keeps the review tooling out of the Alerts route chunk.
const HealthCleanupDialog = lazy(() => import('./HealthCleanupDialog').then((module) => ({ default: module.HealthCleanupDialog })))

type AlertQueueView = 'NEEDS_ACTION' | 'ACKNOWLEDGED' | 'RESOLVED' | 'ALL'
const queueTabs: Array<{ id: AlertQueueView; label: string; total: keyof AlertQueueTotals }> = [
  { id: 'NEEDS_ACTION', label: 'Needs action', total: 'needs_action' },
  { id: 'ACKNOWLEDGED', label: 'Acknowledged', total: 'acknowledged' },
  { id: 'RESOLVED', label: 'Resolved', total: 'resolved' },
  { id: 'ALL', label: 'All', total: 'all' },
]
type QueueRow = AlertQueueResponse['rows'][number]

// Plain words for a refused punch. The code itself stays on the screen behind them.
const quarantineFields: Record<string, string> = {
  user_id: 'user ID', uid: 'UID', raw_name: 'name', event_uid: 'record number', terminal_serial: 'terminal serial number',
  device_event_time: 'punch time', captured_at: 'reading time', punch: 'punch type', status: 'punch type', source: 'kind of record',
}
const wholeBatchRefused = (code: string | null) => (code || '').startsWith('ATTENDANCE_BATCH_')
const quarantineWords = (row: Pick<AttendanceQuarantineItem, 'error_code' | 'error_path'>) => {
  const code = row.error_code || ''
  if (wholeBatchRefused(code)) return 'The whole batch of records was refused'
  const field = (row.error_path || '').split('.')[0]
  const name = field ? quarantineFields[field] : 'record'
  const what = code.endsWith('_TOO_LONG') ? 'is too long'
    : code.endsWith('_TOO_SHORT') ? 'is too short'
      : code.endsWith('_MISSING') ? 'is missing'
        : /(PATTERN_MISMATCH|VALUE_ERROR|LITERAL_ERROR)$/.test(code) ? 'is not allowed' : 'could not be read'
  return `${name ? `The ${name}` : 'A value'} ${what}`
}
// The server counts the punches of a batch from 0 and sends -1 when it has no single punches.
// The words above already say when the whole batch was refused.
const batchItem = (row: Pick<AttendanceQuarantineItem, 'error_code' | 'item_index'>) =>
  row.item_index >= 0 ? `Batch item ${row.item_index + 1}` : wholeBatchRefused(row.error_code) ? '' : 'Whole batch'

function AttendanceQuarantineDialog({
  row,
  onClose,
  onChanged,
  toast,
}: {
  row: AttendanceQuarantineItem
  onClose: () => void
  onChanged: () => Promise<void>
  toast: ReturnType<typeof useToast>
}) {
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [revealed, setRevealed] = useState<AttendanceQuarantineReveal | null>(null)
  const [busy, setBusy] = useState<'review' | 'reveal' | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!revealed) return
    const hide = () => setRevealed(null)
    const timeout = window.setTimeout(hide, 60_000)
    const hideOnBackground = () => {
      if (document.hidden) hide()
    }
    document.addEventListener('visibilitychange', hideOnBackground)
    return () => {
      window.clearTimeout(timeout)
      document.removeEventListener('visibilitychange', hideOnBackground)
    }
  }, [revealed])
  useEffect(() => () => setRevealed(null), [])
  const act = async (action: 'review' | 'reveal') => {
    setBusy(action)
    setError('')
    try {
      const body = JSON.stringify({
        reason: reason.trim(),
        password,
        idempotency_key: idempotency(`attendance-quarantine-${action}`),
      })
      if (action === 'review') {
        await api(`/api/v1/attendance-quarantine/${row.id}/review`, {
          method: 'POST',
          body,
        })
        setPassword('')
        setReason('')
        setRevealed(null)
        toast.notice('Attendance quarantine review recorded with an audit entry.')
        // It is saved: the window closes at once and does not wait for the list to be read again.
        onClose()
        void onChanged()
      } else {
        setRevealed(await api<AttendanceQuarantineReveal>(
          `/api/v1/attendance-quarantine/${row.id}/reveal`,
          { method: 'POST', body },
        ))
        setPassword('')
        toast.notice('Protected attendance evidence revealed with an audit entry.')
      }
    } catch (reason) {
      if (passwordRejected(reason)) setPassword('')
      setError(reason instanceof Error ? reason.message : 'Attendance quarantine action failed.')
    } finally {
      setBusy(null)
    }
  }
  const canAct = reason.trim().length >= 10 && Boolean(password) && !busy
  return (
    <Dialog
      titleId="attendance-quarantine-review-title"
      title="Review quarantined attendance"
      description={[row.display_name, batchItem(row).toLowerCase(), quarantineWords(row)].filter(Boolean).join(' · ')}
      onClose={() => { if (!busy) onClose() }}
      className="device-drawer attendance-quarantine-drawer"
    >
      <div className="drawer-status">
        <StatusBadge state="QUARANTINED" />
        <span>Valid and newer punches were settled independently.</span>
      </div>
      <div className="drawer-content quarantine-review-content">
        <article className="info-copy pattern-waiting">
          <Icon name="shield" />
          <div>
            <h3>Review does not create or replay attendance.</h3>
            <p>It records an audited disposition for retained evidence. Protected payload data is shown only after a separate step-up action and hides automatically.</p>
          </div>
        </article>
        <dl className="reconciliation-detail-facts">
          <div><dt>Validation code</dt><dd>{row.error_code || 'VALIDATION_ERROR'}</dd></div>
          <div><dt>Field path</dt><dd>{row.error_path || 'Batch-level'}</dd></div>
          <div><dt>Receipt</dt><dd>{row.receipt_id}</dd></div>
          <div><dt>Evidence digest</dt><dd className="mono-value">{row.payload_digest}</dd></div>
        </dl>
        <label>
          Audited reason
          <textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={500} placeholder="At least 10 characters" />
        </label>
        <label>
          Administrator password
          <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        {revealed && (
          <article className="protected-evidence" aria-label="Protected attendance evidence">
            <div><strong>Protected evidence</strong><button className="button secondary" onClick={() => setRevealed(null)}>Hide now</button></div>
            <p>Automatically hidden after 60 seconds or when this tab moves to the background.</p>
            <pre>{JSON.stringify(revealed.payload, null, 2)}</pre>
          </article>
        )}
        <div className="dialog-actions">
          {busy === null && <StillNeeded list={[reasonGap(reason), !password && 'Type the administrator password.']} />}
          <button className="button secondary" disabled={busy !== null} onClick={onClose}>Close</button>
          <button className="button secondary" disabled={!canAct || !row.evidence_available} onClick={() => void act('reveal')}><Icon name="search" /> {busy === 'reveal' ? 'Verifying…' : 'Reveal evidence'}</button>
          <button className="button primary" disabled={!canAct} onClick={() => void act('review')}><Icon name="check" /> {busy === 'review' ? 'Recording…' : 'Mark reviewed'}</button>
        </div>
      </div>
    </Dialog>
  )
}

// Alerts per page and the server's cap on one request.
const ALERT_PAGE = 100
const ALERT_LIMIT_CAP = 500
// Realtime alert events and the resync refresh the queue at most this often.
const ALERT_REFRESH_MS = 5_000
// The shell's Alerts badge listens for this after an alert action.
export const ALERTS_CHANGED_EVENT = 'add:alerts-changed'
const announceAlertsChanged = () => {
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(ALERTS_CHANGED_EVENT))
}
// The list rows carry the server's answer to "can an operator resolve this?".
// Declared here because src/types.ts is shared with other screens.
type QueueRowWithPolicy = QueueRow & { operator?: HealthOperatorPolicy | null }

export function AlertsView({ devices, toast, revision }: { devices: Device[]; toast: ReturnType<typeof useToast>; revision: number }) {
  const [rows, setRows] = useState<AlertQueueResponse['rows']>([])
  const [queue, setQueue] = useRemembered<AlertQueueView>('alerts.queue', 'NEEDS_ACTION')
  const [severity, setSeverity] = useRemembered('alerts.severity', 'ALL')
  const [deviceId, setDeviceId] = useRemembered('alerts.device', 'ALL')
  const [totals, setTotals] = useState<AlertQueueTotals | null>(null)
  const [resolving, setResolving] = useState<QueueRow | null>(null)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [savingAlerts, setSavingAlerts] = useState<number[]>([])
  const { justMoved, markMoved } = useJustMoved()
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  // Which queue and filters the rows on screen belong to. After a tab or
  // filter switch the old rows are hidden until the new ones arrive.
  const viewKey = `${queue}|${severity}|${deviceId}`
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const [quarantine, setQuarantine] = useState<AttendanceQuarantineResponse | null>(null)
  const [quarantineError, setQuarantineError] = useState('')
  const [selectedQuarantine, setSelectedQuarantine] = useState<AttendanceQuarantineItem | null>(null)
  const requestRef = useRef<AbortController | null>(null)
  const quarantineRequestRef = useRef<AbortController | null>(null)
  // The loaded rows in the server's order: paging and merging need it. `rows` is the order on screen.
  const windowRef = useRef({ key: '', rows: [] as AlertQueueResponse['rows'], cursor: null as string | null })
  // Every load gets a number; only the newest one may update the list.
  const generationRef = useRef(0)
  const foregroundRef = useRef(false)
  // A live refresh that arrived during a foreground load runs once that load
  // settles, so the change it announced is never dropped.
  const deferredRefreshRef = useRef(false)
  const runDeferredRefreshRef = useRef<() => void>(() => {})
  // Answers of actions: a list that was asked for before one of them may still hold the old card.
  const savedRef = useRef<Alert[]>([])
  // A ref: `load` must not change when a message opens or closes, or page 1 is read again.
  const toastErrorRef = useRef(toast.error)
  toastErrorRef.current = toast.error
  // One failed automatic refresh is normal; from the second in a row the page says how old its list is.
  const failedRefreshesRef = useRef(0)
  const lastReadRef = useRef<string | null>(null)
  const fetchQueue = useCallback((cursor: string | undefined, limit: number, signal: AbortSignal) => api<AlertQueueResponse>(`/api/v1/alerts${queryString({
    queue,
    order: queue === 'RESOLVED' ? 'fixed_newest' : undefined,
    severity: severity === 'ALL' ? undefined : severity,
    connector_id: deviceId === 'ALL' ? undefined : deviceId,
    cursor,
    limit,
  })}`, { signal }), [deviceId, queue, severity])
  const applyTotals = (response: AlertQueueResponse) => {
    // Older backends report only state totals, where OPEN still meant unacknowledged.
    setTotals(response.queue_totals ?? {
      needs_action: response.totals.open,
      acknowledged: response.totals.acknowledged,
      resolved: response.totals.resolved,
      all: response.totals.all,
    })
  }
  /**
   * Loads the queue. A first load (or a filter change) reads page 1. `append`
   * adds the next page. `keepWindow` re-reads the rows already loaded in place,
   * so pages added with "Load more" stay; `background` does that without a
   * loading state and gives way to anything the operator started. Rows keep
   * their places on screen during a re-read, unless `resort` asks for the
   * server's order.
   */
  const load = useCallback(async ({ cursor, append = false, keepWindow = false, background = false, resort = false }: { cursor?: string; append?: boolean; keepWindow?: boolean; background?: boolean; resort?: boolean } = {}) => {
    if (background && foregroundRef.current) {
      deferredRefreshRef.current = true
      return
    }
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    const generation = ++generationRef.current
    const key = viewKey
    const current = windowRef.current.key === key ? windowRef.current : { key, rows: [], cursor: null }
    const inPlace = (keepWindow || background) && current.rows.length > 0
    const savedBefore = savedRef.current.length
    const read = async (from: string | undefined, limit: number) => {
      const response = await fetchQueue(from, limit, controller.signal)
      const late = new Map(savedRef.current.slice(savedBefore).map((saved) => [saved.id, saved]))
      return late.size ? { ...response, rows: response.rows.map((row) => ({ ...row, ...late.get(row.id) })) } : response
    }
    if (!background) {
      foregroundRef.current = true
      setLoading(true)
      // "Load more" does not renew the list: a box that says the list is old stays until the list is read again.
      if (!append) setError('')
    }
    try {
      if (append) {
        const response = await read(cursor, ALERT_PAGE)
        if (generation !== generationRef.current) return
        const next = [...new Map([...windowRef.current.rows, ...response.rows].map((row) => [row.id, row])).values()]
        // The window ref moves now, so a refresh that waited for this page
        // re-reads it too, before React re-renders.
        windowRef.current = { key, rows: next, cursor: response.next_cursor }
        setRows((shown) => [...new Map([...shown, ...response.rows].map((row) => [row.id, row])).values()])
        applyTotals(response)
        setNextCursor(response.next_cursor)
      } else {
        const limit = inPlace ? windowLimit(current.rows.length, ALERT_PAGE, ALERT_LIMIT_CAP) : ALERT_PAGE
        const response = await read(undefined, limit)
        if (generation !== generationRef.current) return
        const merged = inPlace
          ? mergeWindow(current.rows, response.rows, response.next_cursor != null, (row) => row.id)
          : { rows: response.rows, keptTail: false }
        const cursorAfter = merged.keptTail ? current.cursor : response.next_cursor
        windowRef.current = { key, rows: merged.rows, cursor: cursorAfter }
        setRows((shown) => inPlace && !resort ? keepPlaces(shown, merged.rows, (row) => row.id, (row) => queue === 'RESOLVED' ? '' : row.severity) : merged.rows)
        applyTotals(response)
        setNextCursor(cursorAfter)
        setLoadedKey(key)
        failedRefreshesRef.current = 0
        lastReadRef.current = new Date().toISOString()
      }
      if (background) setError('')
      return true
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      if (generation !== generationRef.current) return
      // A failed automatic refresh keeps the rows on screen; the next one tries again.
      if (append) toastErrorRef.current('More alerts could not be loaded. Try again.')
      else if (!background) setError(reason instanceof Error ? reason.message : 'Unable to load the alert queue.')
      else if (windowRef.current.key === key && ++failedRefreshesRef.current >= 2) setError(`The list could not be updated. Showing alerts from ${dateTime(lastReadRef.current)}.`)
    } finally {
      if (generation === generationRef.current) {
        foregroundRef.current = false
        setLoading(false)
        if (deferredRefreshRef.current) {
          deferredRefreshRef.current = false
          runDeferredRefreshRef.current()
        }
      }
    }
  }, [fetchQueue, queue, viewKey])
  const loadQuarantine = useCallback(async () => {
    quarantineRequestRef.current?.abort()
    const controller = new AbortController()
    quarantineRequestRef.current = controller
    // The panel keeps its last answer on screen while it reloads.
    try {
      const response = await api<AttendanceQuarantineResponse>(`/api/v1/attendance-quarantine${queryString({
        device_id: deviceId === 'ALL' ? undefined : deviceId,
        review_state: 'OPEN',
        limit: 100,
      })}`, { signal: controller.signal })
      if (!response?.totals || !Array.isArray(response.rows)) {
        throw new Error('Attendance quarantine diagnostics returned an invalid response.')
      }
      setQuarantine(response)
      setQuarantineError('')
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      setQuarantineError(reason instanceof Error ? reason.message : 'Unable to load attendance quarantine diagnostics.')
    }
  }, [deviceId])
  // A queue or filter change reads page 1 of the new view.
  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => () => requestRef.current?.abort(), [])
  // A device change shows that device's quarantine, never the previous one's.
  useEffect(() => {
    setQuarantine(null)
    setQuarantineError('')
    void loadQuarantine()
  }, [loadQuarantine])
  useEffect(() => () => quarantineRequestRef.current?.abort(), [])
  // Realtime events and the resync refresh what is already loaded, in place
  // and at most every few seconds.
  const latest = useRef({ load, loadQuarantine })
  latest.current = { load, loadQuarantine }
  const backgroundRefresh = useThrottledRunner(
    () => Promise.all([latest.current.load({ background: true }), latest.current.loadQuarantine()]),
    ALERT_REFRESH_MS,
  )
  runDeferredRefreshRef.current = () => void backgroundRefresh.runNow()
  const seenRevision = useRef(revision)
  useEffect(() => {
    if (seenRevision.current === revision) return
    seenRevision.current = revision
    backgroundRefresh.schedule()
  }, [backgroundRefresh, revision])
  useEffect(() => setSelectedQuarantine(null), [deviceId])
  // The numbers belong to the chosen severity and device (not to the tab): never show the old ones after a change.
  useEffect(() => setTotals(null), [severity, deviceId])
  // Puts the answer of an action on its card at once, then re-reads the view that is open now.
  const refreshAfterAction = async (saved?: Alert) => {
    if (saved) {
      const { id } = saved
      savedRef.current.push(saved)
      const apply = (list: AlertQueueResponse['rows']) => list.map((row) => row.id === id ? { ...row, ...saved } : row)
      windowRef.current = { ...windowRef.current, rows: apply(windowRef.current.rows) }
      setRows(apply)
      if (queue === 'NEEDS_ACTION') markMoved()
      // An automatic refresh that began before this answer would bring the old card back.
      if (!foregroundRef.current) {
        requestRef.current?.abort()
        generationRef.current += 1
      }
    }
    announceAlertsChanged()
    await backgroundRefresh.runNow()
  }
  // Only the Refresh button says that it worked. A failed load shows the red box.
  const refreshNow = async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      const [done] = await Promise.all([load({ keepWindow: true, resort: true }), loadQuarantine()])
      // After a change of the tab or a filter another list is on its way: the message would be about the old one.
      if (done && latest.current.load === load) toast.notice('The alert list is up to date.')
    } finally {
      setRefreshing(false)
    }
  }
  // The window is closed already: the reviewed row leaves the list at once, not after the next answer.
  const quarantineReviewed = (id: number) => {
    // An answer that is on its way may still hold the row.
    quarantineRequestRef.current?.abort()
    setQuarantine((shown) => shown?.rows.some((row) => row.id === id)
      ? { ...shown, totals: { ...shown.totals, open: Math.max(0, shown.totals.open - 1) }, rows: shown.rows.filter((row) => row.id !== id) }
      : shown)
    return refreshAfterAction()
  }
  const acknowledge = async (row: QueueRow) => {
    setSavingAlerts((ids) => [...ids, row.id])
    try {
      const saved = await api<Alert>(`/api/v1/alerts/${row.id}/acknowledge`, { method: 'POST', body: '{}' })
      toast.notice(`${row.device.display_name}: alert acknowledged. It stays active until its condition clears.`)
      void refreshAfterAction(saved)
    } catch (reason) {
      toast.error(explainOperatorError(reason, 'Unable to acknowledge alert.').summary)
    } finally {
      setSavingAlerts((ids) => ids.filter((id) => id !== row.id))
    }
  }
  const showingView = loadedKey === viewKey
  const shownRows: QueueRowWithPolicy[] = showingView ? (queue === 'NEEDS_ACTION' ? rows.filter(alertNeedsAction) : rows) : []
  const switching = !showingView && !error
  const queueTotal = totals?.[queueTabs.find((item) => item.id === queue)!.total]
  const unfiltered = severity === 'ALL' && deviceId === 'ALL'
  return (
    <>
      <PageHeader
        title="Alerts"
        description="Alerts that need action first. Acknowledged alerts stay active until their condition clears."
        action={<div className="page-actions">
          <button className="button secondary" onClick={() => setCleanupOpen(true)}><Icon name="shield" /> Stranded alert review</button>
          <button className="button secondary" aria-busy={refreshing || undefined} onClick={() => void refreshNow()}><Icon name="refresh" /> Refresh</button>
        </div>}
      />
      <section className="queue-toolbar" aria-label="Alert filters">
        <div className="segmented-control" role="group" aria-label="Alert queue">
          {queueTabs.map((item) => <button key={item.id} type="button" className={queue === item.id ? 'active' : ''} aria-pressed={queue === item.id} onClick={() => setQueue(item.id)}>{item.label} <span style={{ minWidth: item.total === 'resolved' || item.total === 'all' ? '5ch' : '3ch' }}>{totals ? totals[item.total].toLocaleString() : '—'}</span></button>)}
        </div>
        <div className="queue-selects"><label><span>Severity</span><select value={severity} onChange={(event) => setSeverity(event.target.value)}><option value="ALL">All severities</option><option value="CRITICAL">Critical</option><option value="HIGH">High</option><option value="WARNING">Warning</option><option value="MEDIUM">Medium</option><option value="INFO">Info</option></select></label><label><span>Device</span><select value={deviceId} onChange={(event) => setDeviceId(event.target.value)}><option value="ALL">All devices</option>{pickerDevices(devices, { keepId: deviceId }).map((device) => <option key={device.connector_id} value={device.connector_id}>{deviceOptionLabel(device)}</option>)}</select></label></div>
      </section>
      <section className="alert-list" aria-busy={loading || switching}>
        {error && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{error}</span><button className="button secondary" onClick={() => void load({ keepWindow: true })}>Retry queue</button></div>}
        {(loading || switching) && !shownRows.length && !error && <div className="panel empty-state is-loading" role="status"><Icon name="refresh" /><h2>Loading alerts…</h2></div>}
        {shownRows.map((row) => {
          const inspectorPath = typeof row.details.inspector_path === 'string' && /^\/reconciliation\?tab=source-exceptions&device_id=[A-Za-z0-9-]{1,100}$/.test(row.details.inspector_path) ? row.details.inspector_path : null
          return <AlertCard key={`${row.device.connector_id}-${row.id}`} alert={row} device={row.device} operator={row.operator ?? null} busy={savingAlerts.includes(row.id)} held={justMoved} onAcknowledge={() => void acknowledge(row)} onResolve={() => setResolving(row)}>
            {inspectorPath && <AppLink className="button primary" to={inspectorPath}><Icon name="search" /> Inspect source rows</AppLink>}
          </AlertCard>
        })}
        {!loading && !switching && !error && !shownRows.length && <div className="panel empty-state"><Icon name={queue === 'NEEDS_ACTION' && unfiltered ? 'check' : 'search'} /><h2>{queue === 'NEEDS_ACTION' && unfiltered ? 'No alerts need action' : 'No alerts in this view'}</h2><p>{queue === 'NEEDS_ACTION' && unfiltered ? 'New device conditions appear here as telemetry arrives. Acknowledged alerts stay in the Acknowledged queue until their condition clears.' : 'Change the queue or filters to see other alerts.'}</p></div>}
        {showingView && nextCursor && <div className="load-more"><button className="button secondary" disabled={loading} onClick={() => void load({ cursor: nextCursor, append: true })}>{loading ? 'Loading…' : 'Load more alerts'}</button><small>{rows.length.toLocaleString()}{queueTotal != null && queueTotal >= rows.length ? ` of ${queueTotal.toLocaleString()}` : ''} alerts loaded</small></div>}
      </section>
      <section className="panel attendance-quarantine-panel" aria-labelledby="attendance-quarantine-title">
        <div className="panel-header">
          <div><h2 id="attendance-quarantine-title">Attendance quarantine</h2><p>Malformed rows are preserved for review after a durable receipt; valid and newer punches continue through the delivery pipeline.</p></div>
          {quarantine && <StatusBadge state={quarantine.totals.open ? 'WARNING' : 'HEALTHY'} />}
        </div>
        {quarantineError && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{quarantineError}</span></div>}
        {quarantine && <div className="quarantine-summary"><strong>{quarantine.totals.open.toLocaleString()} open</strong><span>{quarantine.totals.all.toLocaleString()} retained in total{quarantine.rows.length < quarantine.totals.open ? ` · showing the newest ${quarantine.rows.length.toLocaleString()} of ${quarantine.totals.open.toLocaleString()} open` : ''}</span></div>}
        {quarantine?.rows.map((row) => <article className="quarantine-row" key={row.id}><div><strong>{row.display_name}{zoneBeside(row.display_name, row.zone_id) && ` · ${row.zone_id}`}</strong><p>{quarantineWords(row)} · {row.error_code || 'VALIDATION_ERROR'}{row.error_path ? ` · ${row.error_path}` : ''}{batchItem(row) && ` · ${batchItem(row)}`}</p></div><div className="quarantine-row-actions"><StatusBadge state="QUARANTINED" /><small>{relativeTime(row.observed_at)} · Receipt {row.receipt_id.slice(0, 8)}</small><button className="button secondary" onClick={() => setSelectedQuarantine(row)}><Icon name="search" /> Review</button></div></article>)}
        {quarantine && !quarantine.rows.length && !quarantineError && <p className="quarantine-clear">No attendance rows are waiting for review in this scope.</p>}
      </section>
      {selectedQuarantine && <AttendanceQuarantineDialog row={selectedQuarantine} toast={toast} onClose={() => setSelectedQuarantine(null)} onChanged={() => quarantineReviewed(selectedQuarantine.id)} />}
      {resolving && <AlertResolveDialog alert={resolving} deviceName={resolving.device.display_name} toast={toast} onClose={() => setResolving(null)} onResolved={(response) => refreshAfterAction(response.alert)} />}
      {cleanupOpen && <Suspense fallback={<WorkspaceLoading floating label="Opening alert review" />}><HealthCleanupDialog devices={devices} toast={toast} onClose={() => setCleanupOpen(false)} onApplied={() => refreshAfterAction()} /></Suspense>}
    </>
  )
}
