import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, passwordRejected, queryString } from '../api'
import { Metric, StatusBadge, dateTime, idempotency, pktInputToUtc, relativeTime, useToast } from '../App'
import { Icon } from '../Icon'
import { humanizeStatus } from '../status'
import { useThrottledRunner } from '../lib/throttle'
import { formatMetricsTime } from '../lib/metricsTime'
import { MachineTime, recordProblem } from '../lib/sourceRecord'
import type {
  AttendanceRecoveryAction,
  AttendanceRecoveryJob,
  AttendanceRecoveryPreview,
  AttendanceRecoverySummary,
  SourceCorrectionCandidate,
  SourceException,
  SourceExceptionList,
} from '../types'
import { AppLink } from './AlertCard'

type Toast = ReturnType<typeof useToast>

/** A datetime-local value typed in Pakistan time (UTC+5), whatever the browser's time zone. */
const pktToUtc = (value: string) => {
  if (!value) return undefined
  const typed = value.slice(0, 16)
  // A date that is not real goes to ADD as typed, and ADD refuses it: the limit is never dropped without a word.
  return Number.isNaN(Date.parse(`${typed}:00+05:00`)) ? value : pktInputToUtc(typed)
}

const actions: Array<{ value: AttendanceRecoveryAction; label: string; description: string }> = [
  { value: 'RETRY_DELIVERY', label: 'Retry safe delivery', description: 'Queue eligible events through the existing idempotent ORDS outbox.' },
  { value: 'REBUILD_OUTBOX', label: 'Rebuild missing outbox', description: 'Create only missing durable delivery rows.' },
  { value: 'RECOVER_STALE_IN_FLIGHT', label: 'Recover stale in-flight', description: 'Requeue deliveries whose worker lease has expired.' },
]

// Identity-held and review-quarantined punches get no Oracle work item until
// they are released, so they are named beside the missing count, never inside
// it. Review rows (non-identity quarantines and unknown states) are never
// called held. Only a real gap colours this tile: every review row is also
// counted by the Source review tile, which turns critical, and ZKT invalid-time
// quarantines never get an outbox, so colouring this tile for them would keep
// it amber for good and hide a new gap.
type RecoveryDelivery = AttendanceRecoverySummary['delivery']

export function withoutOutboxDetail(delivery?: RecoveryDelivery) {
  if (!delivery || (delivery.held_without_outbox === undefined && delivery.review_without_outbox === undefined)) {
    // An older backend counted held rows inside missing_outbox.
    return 'Durable rows to rebuild'
  }
  const parts = ['Deliverable rows to rebuild']
  if (delivery.held_without_outbox) parts.push(`${delivery.held_without_outbox.toLocaleString()} held`)
  if (delivery.review_without_outbox) parts.push(`${delivery.review_without_outbox.toLocaleString()} for review`)
  return parts.join(' · ')
}

export function withoutOutboxTone(delivery?: RecoveryDelivery): 'positive' | 'warning' {
  return delivery?.missing_outbox ? 'warning' : 'positive'
}

// The rule of the server: it corrects a wrong time only, and never the newest
// record that was read before the terminal had written it.
const unwritten = (row: SourceException) => row.source_condition === 'TERMINAL_NEWEST_RECORD_UNSETTLED'
const timeCorrectable = (row: SourceException) =>
  !unwritten(row) &&
  (row.disposition === 'INVALID_TIME' ||
    (row.disposition === 'MALFORMED' && (row.error_code || '').toUpperCase().includes('TIME')))
const noCorrection = (row: SourceException) =>
  timeCorrectable(row) ? '' : `${unwritten(row) ? 'Not a punch' : 'Not a time fault'}, cannot be corrected here · `

// Automatic (realtime) refreshes of the recovery summary and the source
// correction lists start at most this often and never overlap. The summary
// counts the whole attendance and ORDS backlog, which is heavy during a large
// release or reconcile.
export const RECOVERY_SUMMARY_REFRESH_MS = 15_000

export function AttendanceRecovery({
  revision,
  toast,
  refreshToken = 0,
  onSummary,
  onRefreshed,
}: {
  revision: number
  toast: Toast
  /** Changes when the operator presses the page Refresh button. */
  refreshToken?: number
  onSummary?: (summary: AttendanceRecoverySummary) => void
  /** Both reads of the newest explicit Refresh are finished. */
  onRefreshed?: () => void
}) {
  const [summary, setSummary] = useState<AttendanceRecoverySummary | null>(null)
  const [summaryError, setSummaryError] = useState('')
  const [action, setAction] = useState<AttendanceRecoveryAction>('RETRY_DELIVERY')
  const [zone, setZone] = useState('')
  const [terminal, setTerminal] = useState('')
  const [family, setFamily] = useState('')
  const [status, setStatus] = useState('')
  const [sourceEpoch, setSourceEpoch] = useState('')
  const [fromAt, setFromAt] = useState('')
  const [toAt, setToAt] = useState('')
  const [staleOnly, setStaleOnly] = useState(false)
  const [errorCategory, setErrorCategory] = useState('')
  const [provenance, setProvenance] = useState('')
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [preview, setPreview] = useState<AttendanceRecoveryPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [job, setJob] = useState<AttendanceRecoveryJob | null>(null)
  const [jobOffline, setJobOffline] = useState(false)
  const [sourceExceptions, setSourceExceptions] = useState<SourceExceptionList | null>(null)
  const [hikvisionCandidates, setHikvisionCandidates] = useState<SourceCorrectionCandidate[]>([])
  // Before both lists have answered once, how many are open is not known.
  const [hikvisionKnown, setHikvisionKnown] = useState(false)
  const [sourceError, setSourceError] = useState('')
  const [selectedExceptions, setSelectedExceptions] = useState<Set<number>>(new Set())
  const [selectedHikvision, setSelectedHikvision] = useState<Set<number>>(new Set())
  const [correctionTimes, setCorrectionTimes] = useState<Record<number, string>>({})
  const [hikvisionCorrectionTimes, setHikvisionCorrectionTimes] = useState<Record<number, string>>({})
  const [correctionPreview, setCorrectionPreview] = useState<any>(null)
  const [controlBusy, setControlBusy] = useState(false)
  const [controlConfirmation, setControlConfirmation] = useState('')
  // Each answer is shown beside the button that asked for it.
  const [correctionError, setCorrectionError] = useState('')
  const [controlError, setControlError] = useState('')

  const onSummaryRef = useRef(onSummary)
  onSummaryRef.current = onSummary
  const onRefreshedRef = useRef(onRefreshed)
  onRefreshedRef.current = onRefreshed
  const refreshPressRef = useRef(0)
  const loadSummary = useCallback(async () => {
    try {
      const result = await api<AttendanceRecoverySummary>('/api/v2/attendance-recovery/summary')
      setSummary(result)
      setSummaryError('')
      onSummaryRef.current?.(result)
    } catch (error) {
      setSummaryError(error instanceof Error ? error.message : 'Recovery summary could not be loaded.')
    }
  }, [])

  const loadSourceExceptions = useCallback(async () => {
    // Each list keeps its own answer: one that fails must not hide the other.
    const [zkt, hik] = await Promise.allSettled([
      api<SourceExceptionList>('/api/v1/source-exceptions' + queryString({ review_state: 'OPEN', limit: 50 })),
      api<{ rows: SourceCorrectionCandidate[] }>('/api/v2/source-corrections/candidates?limit=50'),
    ])
    if (zkt.status === 'fulfilled') setSourceExceptions(zkt.value)
    if (hik.status === 'fulfilled') { setHikvisionCandidates(hik.value.rows); setHikvisionKnown(true) }
    const failed = zkt.status === 'rejected' ? zkt : hik.status === 'rejected' ? hik : null
    setSourceError(!failed ? '' : failed.reason instanceof Error ? failed.reason.message : 'Source corrections could not be loaded.')
  }, [])

  const summaryRefresh = useThrottledRunner(loadSummary, RECOVERY_SUMMARY_REFRESH_MS)
  const sourceRefresh = useThrottledRunner(loadSourceExceptions, RECOVERY_SUMMARY_REFRESH_MS)
  const refreshNow = useCallback(() => {
    const press = ++refreshPressRef.current
    void Promise.all([summaryRefresh.runNow(), sourceRefresh.runNow()])
      .then(() => { if (press === refreshPressRef.current) onRefreshedRef.current?.() })
  }, [sourceRefresh, summaryRefresh])

  // First load and every explicit Refresh run at once (after any request in
  // flight); realtime revisions are throttled.
  useEffect(() => {
    refreshNow()
  }, [refreshNow, refreshToken])
  const revisionRef = useRef(revision)
  useEffect(() => {
    if (revisionRef.current === revision) return
    revisionRef.current = revision
    summaryRefresh.schedule()
    sourceRefresh.schedule()
  }, [revision, sourceRefresh, summaryRefresh])

  useEffect(() => {
    if (!job || ['COMPLETED', 'COMPLETED_WITH_ATTENTION', 'CANCELLED', 'FAILED'].includes(job.status)) return
    let stopped = false
    const timer = window.setInterval(() => {
      void api<AttendanceRecoveryJob>(`/api/v2/attendance-recovery/jobs/${job.job_id}`)
        .then((value) => { if (!stopped) { setJob(value); setJobOffline(false) } })
        .catch(() => { if (!stopped) setJobOffline(true) })
    }, 2500)
    return () => { stopped = true; window.clearInterval(timer) }
  }, [job])

  const filters = useMemo(() => ({
    zone_id: zone || undefined,
    terminal_serial: terminal || undefined,
    firmware_family: family || undefined,
    lane: 'SAFE_DELIVERY',
    statuses: status ? [status] : [],
    source_epoch: sourceEpoch || undefined,
    from_at: pktToUtc(fromAt),
    to_at: pktToUtc(toAt),
    stale_only: staleOnly,
    ords_error_category: errorCategory || undefined,
    provenance: provenance || undefined,
  }), [errorCategory, family, fromAt, provenance, sourceEpoch, staleOnly, status, terminal, toAt, zone])

  const runPreview = async () => {
    setBusy(true)
    try {
      const result = await api<AttendanceRecoveryPreview>('/api/v2/attendance-recovery/preview', {
        method: 'POST',
        body: JSON.stringify({ action, filters, reason: reason.trim() || 'Preview safe attendance delivery recovery.' }),
      })
      setPreview(result)
      setConfirmation(result.confirmation)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'The recovery preview could not be generated.')
    } finally {
      setBusy(false)
    }
  }

  const createJob = async () => {
    if (!preview) return
    setBusy(true)
    try {
      const result = await api<AttendanceRecoveryJob>('/api/v2/attendance-recovery/jobs', {
        method: 'POST',
        body: JSON.stringify({ action, filters, reason, password, typed_confirmation: confirmation, candidate_digest: preview.candidate_digest, preview_expires_at: preview.preview_expires_at, preview_signature: preview.preview_signature, idempotency_key: idempotency('attendance-recovery') }),
      })
      setJob(result)
      toast.notice('Recovery batch queued. No source rows were changed.')
    } catch (error) {
      if (passwordRejected(error)) setPassword('')
      toast.error(error instanceof Error ? error.message : 'The recovery batch could not be queued.')
    } finally {
      setBusy(false)
    }
  }

  const correctionInputs = [...selectedExceptions]
    .filter((id) => correctionTimes[id])
    .map((id) => ({
      source_kind: 'ZKT_MANIFEST',
      source_ref: String(id),
      corrected_device_time: pktToUtc(correctionTimes[id]),
    }))
    .concat(
      [...selectedHikvision]
        .filter((id) => hikvisionCorrectionTimes[id])
        .map((id) => ({
          source_kind: 'HIKVISION_EVIDENCE',
          source_ref: String(id),
          corrected_device_time: pktToUtc(hikvisionCorrectionTimes[id]),
        })),
    )

  const previewCorrections = async () => {
    if (!correctionInputs.length) return
    setBusy(true)
    setCorrectionError('')
    try {
      const result = await api<any>('/api/v2/source-corrections/preview', {
        method: 'POST',
        body: JSON.stringify({ corrections: correctionInputs, reason: reason.trim() || 'Preview timestamp correction.' }),
      })
      setCorrectionPreview(result)
      setConfirmation(result.confirmation)
    } catch (error) {
      setCorrectionError(error instanceof Error ? error.message : 'The correction preview could not be generated.')
    } finally {
      setBusy(false)
    }
  }

  const createCorrections = async () => {
    if (!correctionPreview) return
    setBusy(true)
    setCorrectionError('')
    try {
      const result = await api<AttendanceRecoveryJob>('/api/v2/source-corrections/jobs', {
        method: 'POST',
        body: JSON.stringify({ corrections: correctionInputs, reason, password, typed_confirmation: confirmation, candidate_digest: correctionPreview.candidate_digest, preview_expires_at: correctionPreview.preview_expires_at, preview_signature: correctionPreview.preview_signature, idempotency_key: idempotency('attendance-source-correction') }),
      })
      setJob(result)
      setControlError('')
      toast.notice('Timestamp correction batch queued. Original source evidence remains immutable.')
    } catch (error) {
      if (passwordRejected(error)) setPassword('')
      setCorrectionError(error instanceof Error ? error.message : 'The correction batch could not be queued.')
    } finally {
      setBusy(false)
    }
  }

  const toggleException = (id: number) => setSelectedExceptions((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const toggleHikvision = (id: number) => setSelectedHikvision((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })

  const controlJob = async (control: 'pause' | 'resume' | 'cancel' | 'retry') => {
    if (!job) return
    if (!password || reason.trim().length < 10) {
      setControlError('First fill in “Audit reason” (at least 10 letters) and “Administrator password” higher up on this page.')
      return
    }
    const expectedConfirmation = `${control.toUpperCase()} ${job.job_id}`
    if (controlConfirmation.trim() !== expectedConfirmation) {
      setControlError(`Type ${expectedConfirmation} to confirm this job control action.`)
      return
    }
    setControlBusy(true)
    setControlError('')
    try {
      const updated = await api<AttendanceRecoveryJob>(`/api/v2/attendance-recovery/jobs/${job.job_id}/control`, {
        method: 'POST',
        body: JSON.stringify({ action: control, reason, password, candidate_digest: job.candidate_digest, typed_confirmation: controlConfirmation.trim(), idempotency_key: idempotency(`attendance-recovery-${control}`) }),
      })
      setJob(updated)
      setControlConfirmation('')
      toast.notice(`Recovery job ${control} request accepted.`)
    } catch (error) {
      if (passwordRejected(error)) setPassword('')
      setControlError(error instanceof Error ? error.message : 'The recovery job control request failed.')
    } finally {
      setControlBusy(false)
    }
  }

  const delivery = summary?.delivery
  const summaryAsOf = formatMetricsTime(summary?.metrics_computed_at)
  // A dash until the first good answer: 0 would read as "nothing is waiting".
  const figure = (value?: number) => (delivery ? (value ?? 0).toLocaleString() : '—')
  const calm = delivery ? 'positive' : 'neutral'
  return (
    <div className="reconciliation-recovery">
      <section className="metric-grid reconciliation-metrics" aria-label="Recovery health">
        <Metric label="Safe delivery" value={figure(delivery?.safe_retryable)} detail="Sent again automatically" icon="refresh" tone={delivery?.safe_retryable ? 'warning' : calm} />
        <Metric label="Missing outbox" value={figure(delivery?.missing_outbox)} detail={withoutOutboxDetail(delivery)} icon="server" tone={delivery ? withoutOutboxTone(delivery) : 'neutral'} />
        <Metric label="Active in-flight" value={figure(delivery?.active_in_flight)} detail="Owned by a live worker lease" icon="pulse" tone="neutral" />
        <Metric label="Identity held" value={figure(delivery?.identity_held)} detail="Read-only evidence lane" icon="shield" tone={delivery?.identity_held ? 'warning' : calm} />
        <Metric label="Source review" value={figure(delivery?.permanent_review)} detail={`Punches to check. Invalid ZKT times so far: ${summary?.source.zkt_invalid_time.toLocaleString() ?? '—'}`} icon="alert" tone={delivery?.permanent_review ? 'critical' : calm} />
      </section>
      {(summaryAsOf || (!summary && !summaryError)) && <p className="fleet-toolbar-note recovery-metrics-note" title="Time the server computed these recovery figures" style={summaryAsOf ? undefined : { visibility: 'hidden' }}><Icon name="clock" /> {summaryAsOf ? `Figures as of ${summaryAsOf}` : '\u00a0'}</p>}
      {summaryError && <div className="inline-retry pattern-blocked" role="alert"><Icon name="alert" /><span>{summaryError}</span><button className="button secondary" onClick={() => { setSummaryError(''); void summaryRefresh.runNow() }}>Retry</button></div>}
      <section className="panel recovery-action-panel">
        <div className="panel-header"><div><p className="eyebrow">SAFE DELIVERY LANE</p><h2>Recover preserved attendance in bulk</h2><p>This form is retired and cannot send anything. ADD sends these punches again by itself, and the held punches it is sure about when the person has a CNIC on the machine. The others are listed on the Attendance page: <AppLink to="/attendance?view=needs-review">Force release attendance</AppLink>. The reason and password boxes below are still used for time corrections.</p></div><StatusBadge state="RETIRED" /></div>
        <div className="recovery-filters">
          <label className="recovery-action-field"><span>Action</span><select value={action} onChange={(event) => { setAction(event.target.value as AttendanceRecoveryAction); setPreview(null) }}>{actions.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
          <label><span>Vendor</span><select value={family} onChange={(event) => setFamily(event.target.value)}><option value="">ZKT and HIK</option><option value="zkt">ZKT</option><option value="hikvision">Hikvision</option></select></label>
          <label><span>Zone</span><input value={zone} onChange={(event) => setZone(event.target.value)} placeholder="Optional zone ID" /></label>
          <label><span>Terminal serial</span><input value={terminal} onChange={(event) => setTerminal(event.target.value)} placeholder="Optional exact serial" /></label>
          <label><span>Status</span><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="">All active statuses</option><option value="PENDING">Pending</option><option value="FAILED_RETRYABLE">Retryable failure</option><option value="BLOCKED_IDENTITY">Identity-held</option><option value="IN_FLIGHT">In-flight</option></select></label>
          <label><span>Source epoch</span><input value={sourceEpoch} onChange={(event) => setSourceEpoch(event.target.value)} placeholder="Optional epoch" /></label>
          <label><span>ORDS error</span><input value={errorCategory} onChange={(event) => setErrorCategory(event.target.value)} placeholder="Optional category" /></label>
          <label><span>From (Pakistan time)</span><input type="datetime-local" max="9999-12-31T23:59" value={fromAt} onChange={(event) => setFromAt(event.target.value)} /></label>
          <label><span>To (Pakistan time)</span><input type="datetime-local" max="9999-12-31T23:59" value={toAt} onChange={(event) => setToAt(event.target.value)} /></label>
          <label><span>Provenance</span><select value={provenance} onChange={(event) => setProvenance(event.target.value)}><option value="">All</option><option value="VERIFIED">Verified</option><option value="MISSING">Missing</option></select></label>
          <label className="recovery-inline-check"><input type="checkbox" checked={staleOnly} onChange={(event) => setStaleOnly(event.target.checked)} /><span>Only expired in-flight</span></label>
        </div>
        <p className="recovery-action-description">{actions.find((item) => item.value === action)?.description}</p>
        <div className="recovery-confirm-fields"><label><span>Audit reason</span><textarea value={reason} onChange={(event) => setReason(event.target.value)} minLength={10} placeholder="Why is this recovery batch being run?" /></label><label><span>Administrator password</span><input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" /></label></div>
        <div className="dialog-actions"><small className="recovery-disabled-reason">Retired. Nothing can be sent from here.</small><button className="button primary" disabled onClick={() => void runPreview()}><Icon name="search" /> {busy ? 'Preparing…' : 'Preview filtered rows'}</button></div>
        {preview && <div className="recovery-preview" aria-live="polite"><div className="recovery-preview-counts"><strong>{preview.counts.eligible.toLocaleString()} eligible</strong><span>{preview.counts.excluded.toLocaleString()} excluded</span><span>{preview.counts.identity_held.toLocaleString()} identity-held</span><span>{preview.counts.permanent_review.toLocaleString()} review-only</span></div><p>Candidate digest <code>{preview.candidate_digest.slice(0, 16)}…</code> · expires {relativeTime(preview.preview_expires_at, true)}</p><label><span>Type confirmation: <strong>{preview.confirmation}</strong></span><input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" /></label><button className="button primary" disabled={busy || !password || confirmation !== preview.confirmation || !summary?.execution_enabled} onClick={() => void createJob()}>Approve and queue batch</button><div className="recovery-candidate-table">{preview.rows.slice(0, 25).map((row) => <div className="recovery-candidate-row" key={row.source_ref}><StatusBadge state={row.event_status || 'PENDING'} /><span>{row.display_name} · {row.zone_id}</span><small>{row.terminal_serial || 'Terminal provenance pending'} · {dateTime(row.device_event_time)}</small></div>)}{preview.counts.eligible > 25 && <small>Showing first 25 rows; the approved digest covers all matching eligible rows.</small>}</div></div>}
      </section>
      <section className="panel recovery-identity-panel"><div className="panel-header"><div><p className="eyebrow">HELD PUNCHES</p><h2>Identity-held events stay protected</h2><p>When the person has a CNIC on the user list of the machine, ADD sends the punches it is sure about by itself while the automatic release is on. The other punches are listed on the Attendance page with the reason and what to do. A Force release still needs a password and a reason.</p></div><StatusBadge state="READ ONLY" /></div><div className="info-copy pattern-waiting"><Icon name="shield" /><span>{figure(delivery?.identity_held)} identity-held event{delivery?.identity_held === 1 ? ' remains' : 's remain'} saved for review.</span></div><div className="dialog-actions"><AppLink className="button secondary" to="/attendance?view=needs-review"><Icon name="users" /> Open force release</AppLink></div></section>
      <section className="panel recovery-correction-panel"><div className="panel-header"><div><p className="eyebrow">SOURCE CORRECTION LANE</p><h2>Correct eligible terminal timestamps</h2><p>Only parseable identity plus timestamp-only errors may be corrected. Original source bytes remain immutable.</p></div><StatusBadge state={sourceExceptions && hikvisionKnown ? `${(sourceExceptions.totals.open + hikvisionCandidates.length).toLocaleString()} OPEN` : sourceError ? 'NOT LOADED' : 'LOADING'} /></div>{sourceError && <div className="inline-retry pattern-blocked" role="alert"><Icon name="alert" /><span>{sourceError}</span><button className="button secondary" type="button" onClick={() => { setSourceError(''); void sourceRefresh.runNow() }}>Retry</button></div>}<p className="recovery-correction-heading">ZKT source manifests</p>{sourceExceptions?.rows.map((row) => <div className="recovery-correction-row" key={`zkt-${row.id}`}><label className="recovery-checkbox"><input type="checkbox" disabled={!timeCorrectable(row)} checked={selectedExceptions.has(row.id)} onChange={() => toggleException(row.id)} /><span>{row.display_name || row.terminal_serial} · ordinal {row.ordinal}</span></label><small>{recordProblem(row.error_code || row.disposition)} · <MachineTime raw={row.raw_timestamp} /> · {noCorrection(row)}UID {row.observed_uid || 'unparsed'} · source {row.raw_record_digest.slice(0, 12)}…</small><input type="datetime-local" max="9999-12-31T23:59" aria-label={`Corrected time for ordinal ${row.ordinal} (Pakistan time)`} disabled={!selectedExceptions.has(row.id)} value={correctionTimes[row.id] || ''} onChange={(event) => setCorrectionTimes((current) => ({ ...current, [row.id]: event.target.value }))} /></div>)}{sourceExceptions?.next_cursor != null && <div className="load-more"><small>Only the newest {sourceExceptions.rows.length} of {sourceExceptions.filtered_total.toLocaleString()} open records are listed here. All of them are in the tab “Source exceptions”.</small></div>}<p className="recovery-correction-heading">Hikvision evidence</p>{hikvisionCandidates.map((row) => <div className="recovery-correction-row" key={`hik-${row.id}`}><label className="recovery-checkbox"><input type="checkbox" disabled={!row.eligible} checked={selectedHikvision.has(row.id)} onChange={() => toggleHikvision(row.id)} /><span>{row.display_name} · {row.terminal_serial} · epoch {row.source_epoch.length > 32 ? `${row.source_epoch.slice(0, 12)}…` : row.source_epoch}</span></label><small>{row.eligible ? 'Identity verified; timestamp-only correction is eligible' : `${humanizeStatus(row.disposition)} · cannot be corrected here`}{row.source_event_id && ` · record ${row.source_event_id}`} · digest {row.observation_sha256.slice(0, 12)}…</small><input type="datetime-local" max="9999-12-31T23:59" aria-label={`Corrected time for ${row.display_name} (Pakistan time)`} disabled={!row.eligible || !selectedHikvision.has(row.id)} value={hikvisionCorrectionTimes[row.id] || ''} onChange={(event) => setHikvisionCorrectionTimes((current) => ({ ...current, [row.id]: event.target.value }))} /></div>)}{hikvisionCandidates.length >= 50 && <div className="load-more"><small>Only the oldest 50 Hikvision records are listed here. There can be more.</small></div>}{!sourceError && sourceExceptions && !sourceExceptions.rows.length && !hikvisionCandidates.length && <div className="empty-state compact"><Icon name="check" /><p>No open source evidence rows are loaded for correction or review.</p></div>}<div className="dialog-actions">{correctionError && <p className="field-error" role="alert">{correctionError}</p>}<button className="button secondary" disabled={busy || !correctionInputs.length} onClick={() => void previewCorrections()}><Icon name="search" /> Preview timestamp corrections</button></div>{correctionPreview && <div className="recovery-preview"><div className="recovery-preview-counts"><strong>{correctionPreview.counts.eligible} eligible</strong><span>{correctionPreview.counts.rejected} rejected</span></div><p>Type confirmation: <strong>{correctionPreview.confirmation}</strong></p><input aria-label="Type the confirmation text" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} /><button className="button primary" disabled={busy || !password || confirmation !== correctionPreview.confirmation || !summary?.execution_enabled || !summary?.correction_enabled} onClick={() => void createCorrections()}>Approve timestamp corrections</button>{!summary?.correction_enabled && <small className="recovery-disabled-reason">Timestamp correction remains disabled until the canary proves its lineage.</small>}{summary?.correction_enabled && (!password || reason.trim().length < 10) && <small className="recovery-disabled-reason">First fill in “Audit reason” (at least 10 letters) and “Administrator password” higher up on this page.</small>}{correctionPreview.rejected?.map((item: { source_ref: string; reason: string }) => <p className="recovery-rejected" key={item.source_ref}>{item.source_ref}: {item.reason}</p>)}</div>}</section>
      {job && <section className="panel recovery-job-panel"><div className="panel-header"><div><p className="eyebrow">DURABLE RECOVERY JOB</p><h2>{humanizeStatus(job.action)}</h2><p>{job.job_id} · updated {relativeTime(job.updated_at)}</p></div><StatusBadge state={job.status} live={job.status === 'RUNNING'} /></div><div className="recovery-progress"><strong>{job.progress.succeeded.toLocaleString()} succeeded</strong><span>{job.progress.failed.toLocaleString()} failed</span><span>{job.progress.skipped.toLocaleString()} skipped</span><span>{job.progress.requested.toLocaleString()} requested</span></div>{jobOffline && !['COMPLETED', 'COMPLETED_WITH_ATTENTION', 'CANCELLED', 'FAILED'].includes(job.status) && <p className="message pattern-waiting" role="status">Connection lost. Your job is saved and continues on ADD. Reconnecting…</p>}<div className="recovery-control-confirm"><label><span>Type the exact phrase for the control action you choose</span><input value={controlConfirmation} onChange={(event) => setControlConfirmation(event.target.value)} placeholder={`${job.status === 'PAUSED' ? 'RESUME' : 'PAUSE'} ${job.job_id}`} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label><small>Use the action word followed by the full job ID.</small></div><div className="dialog-actions recovery-job-controls">{controlError && <p className="field-error" role="alert">{controlError}</p>}{['QUEUED', 'RUNNING', 'PAUSE_REQUESTED'].includes(job.status) && <button className="button secondary" disabled={controlBusy || controlConfirmation.trim() !== `PAUSE ${job.job_id}`} onClick={() => void controlJob('pause')}>Pause</button>}{job.status === 'PAUSED' && <button className="button secondary" disabled={controlBusy || controlConfirmation.trim() !== `RESUME ${job.job_id}`} onClick={() => void controlJob('resume')}>Resume</button>}{job.status === 'COMPLETED_WITH_ATTENTION' && <button className="button secondary" disabled={controlBusy || controlConfirmation.trim() !== `RETRY ${job.job_id}`} onClick={() => void controlJob('retry')}>Retry failed safe items</button>}{!['COMPLETED', 'CANCELLED'].includes(job.status) && <button className="button destructive" disabled={controlBusy || controlConfirmation.trim() !== `CANCEL ${job.job_id}`} onClick={() => void controlJob('cancel')}>Cancel pending items</button>}</div>{job.items && job.items.filter((item) => item.status !== 'SUCCEEDED').slice(0, 50).map((item) => <div className="recovery-candidate-row" key={item.item_id}><StatusBadge state={item.status} /><span>{item.source_ref} · {item.outcome || 'pending'}</span><small>{item.error_code || 'Awaiting worker'} {item.error_message || ''}</small></div>)}</section>}
    </div>
  )
}
