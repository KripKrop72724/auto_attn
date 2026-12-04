import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError } from '../api'
import { Dialog, idempotency } from '../App'
import { Icon } from '../Icon'
import {
  decideCnicChange, explainCnicChangeError, fetchCnicChange, fetchCnicChangeSummary, isMovingCnicChange,
  isUnfinishedCnicChange, listCnicChanges, listPastCnics, pauseCnicChange, resumeCnicChange, retryCnicChange,
  startManualCnicChange,
} from '../lib/cnicChangeApi'
import { useThrottledRunner } from '../lib/throttle'
import type {
  CnicChangeAttentionItem, CnicChangeJob, CnicChangeListState, CnicChangeSummary, PastAttendanceChoice,
  PastCnicGroup, PastCnicList,
} from '../types'
import { OracleNotReadyBanner } from './CnicChangePastAttendance'
import {
  attentionReason, checkedSoFar, countsInWords, countsSummary, formatCalendarDay, formatCount, formatDay,
  formatDayTime, formatWhen, hrNote, nextTryWords, outcomeWords, pakistanToday, punchCount, punchLabel,
  sourceLabel, statusLabel, statusLine, statusTone, type CnicChangeTone,
} from './cnicChangeText'
import './CnicChange.css'

/** Progress is read this often, and only while a change is being worked on. */
export const CNIC_CHANGE_POLL_MS = 3_000
/** A change that just finished stays on screen this long unless it is dismissed. */
export const CNIC_CHANGE_FINISHED_VISIBLE_MS = 60_000
// Live updates can arrive in bursts; a full re-read runs at most this often.
const LIVE_REFRESH_MS = 5_000
const BADGE_PAGE = 50
const LIST_PAGE = 20

type Toast = { notice: (text: string) => void; error: (text: string) => void }
type JobAction = 'pause' | 'resume' | 'retry'

const jobActions: Record<JobAction, (jobId: string, key: string) => Promise<CnicChangeJob | null>> = {
  pause: pauseCnicChange, resume: resumeCnicChange, retry: retryCnicChange,
}
const actionFailed: Record<JobAction, string> = {
  pause: 'The change could not be paused. Try again.',
  resume: 'The change could not be resumed. Try again.',
  retry: 'The dashboard could not try again just now.',
}

const toneClass = (tone: CnicChangeTone) => (tone === 'active' ? 'cnic-change-tone-active' : `pattern-${tone}`)
const personName = (job: CnicChangeJob) => job.user.display_name || (job.user.user_id ? `User ${job.user.user_id}` : 'This person')
const createdTime = (job: CnicChangeJob) => Date.parse(job.created_at || '') || 0
const replaceJob = (rows: CnicChangeJob[], job: CnicChangeJob) =>
  (rows.some((row) => row.job_id === job.job_id) ? rows.map((row) => (row.job_id === job.job_id ? job : row)) : [job, ...rows])
const withoutJob = (rows: CnicChangeJob[], jobId: string) =>
  (rows.some((row) => row.job_id === jobId) ? rows.filter((row) => row.job_id !== jobId) : rows)

/**
 * The CNIC changes of one machine: the unfinished ones (for the progress
 * cards), the one that just finished, how many need the operator, and the
 * actions on them. Everything is read from the dashboard's API, so it is the
 * same after a reload.
 *
 * It re-reads when the users live revision changes and after every action, and
 * polls every 3 s only while a change is being worked on. A failed read keeps
 * the last known state and says "Reconnecting…".
 */
export function useCnicChanges(connectorId: string, revision: number) {
  const [active, setActive] = useState<CnicChangeJob[]>([])
  const [awaiting, setAwaiting] = useState<{ rows: CnicChangeJob[]; more: boolean }>({ rows: [], more: false })
  const [attention, setAttention] = useState<{ ids: string[]; more: boolean }>({ ids: [], more: false })
  const [finished, setFinished] = useState<CnicChangeJob | null>(null)
  const [summary, setSummary] = useState<CnicChangeSummary | null>(null)
  const [reconnecting, setReconnecting] = useState(false)
  const [failures, setFailures] = useState(0)
  // Counts finished reads, so the poll timer starts again after each one.
  const [settled, setSettled] = useState(0)
  // Changes whenever the list of changes may differ; the section re-reads on it.
  const [version, setVersion] = useState(0)
  const [busy, setBusy] = useState('')
  const [failure, setFailure] = useState<{ jobId: string; text: string } | null>(null)
  const [focusToken, setFocusToken] = useState(0)
  const connectorRef = useRef(connectorId)
  connectorRef.current = connectorId
  // The next read also refreshes the badge counts and Oracle readiness.
  const wantFull = useRef(true)
  const keys = useRef(new Map<string, string>())

  const cards = useMemo(() => {
    const known = new Set(active.map((job) => job.job_id))
    return [...active, ...awaiting.rows.filter((job) => !known.has(job.job_id))]
      .sort((left, right) => createdTime(right) - createdTime(left))
  }, [active, awaiting.rows])
  const cardsRef = useRef(cards)
  cardsRef.current = cards

  const showFinished = useCallback(async (gone: CnicChangeJob[], connector: string) => {
    const read = await Promise.all(gone.slice(0, 3).map((job) =>
      fetchCnicChange(job.job_id).then((detail) => detail.job).catch(() => null)))
    if (connectorRef.current !== connector) return
    const done = read
      .filter((job): job is CnicChangeJob => Boolean(job) && !isUnfinishedCnicChange(job as CnicChangeJob))
      .sort((left, right) => (Date.parse(right.finished_at || right.updated_at || '') || 0) - (Date.parse(left.finished_at || left.updated_at || '') || 0))
    if (done[0]) setFinished(done[0])
  }, [])

  const load = useCallback(async () => {
    const connector = connectorRef.current
    if (!connector) return
    const full = wantFull.current
    wantFull.current = false
    const quiet = <T,>(request: Promise<T>) => request.catch(() => null)
    try {
      const [activeList, awaitingList, attentionList, summaryValue] = await Promise.all([
        listCnicChanges({ connectorId: connector, state: 'active', limit: BADGE_PAGE }),
        full ? quiet(listCnicChanges({ connectorId: connector, state: 'awaiting', limit: BADGE_PAGE })) : null,
        full ? quiet(listCnicChanges({ connectorId: connector, state: 'attention', limit: BADGE_PAGE })) : null,
        full ? quiet(fetchCnicChangeSummary()) : null,
      ])
      if (connectorRef.current !== connector) return
      const before = cardsRef.current
      const nextActive = activeList.rows.filter(isUnfinishedCnicChange)
      const nextAwaiting = awaitingList ? awaitingList.rows.filter((job) => job.status === 'AWAITING_DECISION') : null
      setActive(nextActive)
      if (awaitingList && nextAwaiting) setAwaiting({ rows: nextAwaiting, more: Boolean(awaitingList.next_cursor) })
      if (attentionList) setAttention({ ids: attentionList.rows.map((job) => job.job_id), more: Boolean(attentionList.next_cursor) })
      if (summaryValue) setSummary(summaryValue)
      setReconnecting(false)
      setFailures(0)
      const stillHere = new Set(nextActive.map((job) => job.job_id))
      // Without a fresh "awaiting" answer, a change that waits for a decision is still here.
      ;(nextAwaiting || before.filter((job) => job.status === 'AWAITING_DECISION')).forEach((job) => stillHere.add(job.job_id))
      const gone = before.filter((job) => !stillHere.has(job.job_id))
      const moved = nextActive.some((job) => {
        const old = before.find((row) => row.job_id === job.job_id)
        return !old || old.status !== job.status || old.counts.attention !== job.counts.attention
      })
      if (full || moved || gone.length) setVersion((value) => value + 1)
      if (gone.length) void showFinished(gone, connector)
    } catch {
      if (connectorRef.current !== connector) return
      if (full) {
        // Nothing was refreshed: the next read tries the whole set again.
        wantFull.current = true
        setVersion((value) => value + 1)
      }
      setReconnecting(true)
      setFailures((value) => value + 1)
    } finally {
      if (connectorRef.current === connector) setSettled((value) => value + 1)
    }
  }, [showFinished])

  const runner = useThrottledRunner(load, LIVE_REFRESH_MS)
  const refresh = useCallback(() => {
    wantFull.current = true
    return runner.runNow()
  }, [runner])

  // Another machine: forget everything and read again.
  useEffect(() => {
    runner.cancel()
    setActive([])
    setAwaiting({ rows: [], more: false })
    setAttention({ ids: [], more: false })
    setFinished(null)
    setReconnecting(false)
    setFailures(0)
    setFailure(null)
    setBusy('')
    keys.current.clear()
    wantFull.current = true
    if (connectorId) void runner.runNow()
  }, [connectorId, runner])

  const revisionRef = useRef(revision)
  useEffect(() => {
    if (revision === revisionRef.current) return
    revisionRef.current = revision
    wantFull.current = true
    runner.schedule()
  }, [revision, runner])

  const moving = cards.some(isMovingCnicChange)
  useEffect(() => {
    if (!connectorId || !moving) return
    // A failed read is tried again a little later each time, up to 15 s.
    const delay = failures ? Math.min(15_000, CNIC_CHANGE_POLL_MS * 2 ** Math.min(failures, 3)) : CNIC_CHANGE_POLL_MS
    const timer = window.setTimeout(() => { void runner.runNow() }, delay)
    return () => window.clearTimeout(timer)
  }, [connectorId, failures, moving, runner, settled])

  const finishedId = finished?.job_id
  useEffect(() => {
    if (!finishedId) return
    const timer = window.setTimeout(() => setFinished(null), CNIC_CHANGE_FINISHED_VISIBLE_MS)
    return () => window.clearTimeout(timer)
  }, [finishedId])

  /** Takes a job the server just answered with: it shows at once, before the next read. */
  const adopt = useCallback((job: CnicChangeJob) => {
    if (isUnfinishedCnicChange(job)) {
      setActive((rows) => replaceJob(rows, job))
      setAwaiting((current) => {
        const rows = job.status === 'AWAITING_DECISION' ? current.rows.map((row) => (row.job_id === job.job_id ? job : row)) : withoutJob(current.rows, job.job_id)
        return rows === current.rows ? current : { ...current, rows }
      })
      setFinished((current) => (current?.job_id === job.job_id ? null : current))
    } else {
      setActive((rows) => withoutJob(rows, job.job_id))
      setAwaiting((current) => {
        const rows = withoutJob(current.rows, job.job_id)
        return rows === current.rows ? current : { ...current, rows }
      })
      setFinished(job)
    }
    setVersion((value) => value + 1)
  }, [])

  const perform = useCallback(async (
    job: CnicChangeJob,
    slot: string,
    call: (key: string) => Promise<CnicChangeJob | null>,
    fallback: string,
  ) => {
    const name = `${job.job_id}:${slot}`
    if (!keys.current.has(name)) keys.current.set(name, idempotency(`cnic-change-${slot.split(':')[0]}`))
    setBusy(name)
    setFailure(null)
    try {
      const updated = await call(keys.current.get(name) as string)
      keys.current.delete(name)
      if (updated) adopt(updated)
      void refresh()
      return true
    } catch (error) {
      // A refusal ends this attempt. A lost connection keeps the key, so
      // pressing the button again cannot act twice.
      const refused = error instanceof ApiError && !error.retryable
      if (refused) {
        keys.current.delete(name)
        void refresh()
      }
      setFailure({ jobId: job.job_id, text: explainCnicChangeError(error, fallback) })
      return false
    } finally {
      setBusy('')
    }
  }, [adopt, refresh])

  const act = useCallback((job: CnicChangeJob, action: JobAction) =>
    perform(job, action, (key) => jobActions[action](job.job_id, key), actionFailed[action]), [perform])

  const decide = useCallback((job: CnicChangeJob, action: PastAttendanceChoice, fromDate: string | null) =>
    perform(
      job,
      `decision:${action}:${fromDate || ''}`,
      (key) => decideCnicChange(job.job_id, { action, from_date: action === 'UPDATE' ? fromDate : null, idempotency_key: key }),
      'The decision could not be saved. Try again.',
    ), [perform])

  const dismissFinished = useCallback(() => setFinished(null), [])
  const jumpToCards = useCallback(() => setFocusToken((value) => value + 1), [])
  const clearFailure = useCallback(() => setFailure(null), [])

  const needsYou = useMemo(() => {
    const ids = new Set(attention.ids)
    cards.forEach((job) => { if (job.status === 'AWAITING_DECISION') ids.add(job.job_id) })
    return { count: ids.size, more: attention.more || awaiting.more }
  }, [attention, awaiting.more, cards])

  return useMemo(() => ({
    cards, finished, reconnecting, summary, version, busy, failure, focusToken, needsYou,
    refresh, adopt, act, decide, dismissFinished, jumpToCards, clearFailure,
  }), [
    act, adopt, busy, cards, clearFailure, decide, dismissFinished, failure, finished, focusToken, jumpToCards,
    needsYou, reconnecting, refresh, summary, version,
  ])
}

export type CnicChanges = ReturnType<typeof useCnicChanges>

function CnicPair({ job }: { job: Pick<CnicChangeJob, 'old_cnic_masked' | 'new_cnic_masked'> }) {
  return (
    <span className="cnic-change-pair">
      <span className="sr-only">CNIC changed from </span>
      <code>{job.old_cnic_masked || 'not known'}</code>
      <span className="cnic-change-arrow" aria-hidden="true">→</span>
      <span className="sr-only"> to </span>
      <code>{job.new_cnic_masked || 'not known'}</code>
    </span>
  )
}

function CnicChangeBadge({ status }: { status: string }) {
  const tone = statusTone(status)
  const label = statusLabel(status)
  return (
    <span className={`status-badge ${toneClass(tone)}`} aria-label={`Status: ${label}`}>
      <Icon name={tone === 'confirmed' ? 'check' : tone === 'waiting' ? 'clock' : tone === 'active' ? 'refresh' : 'info'} />
      <span>{label}</span>
    </span>
  )
}

function ProgressBar({ job, label }: { job: CnicChangeJob; label: string }) {
  const percent = isUnfinishedCnicChange(job) ? job.progress_percent : 100
  const { total, remaining } = job.counts
  return (
    <div className="cnic-change-bar">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={total ? `${percent}%: ${formatCount(total - remaining)} of ${punchCount(total)} done` : `${percent}%`}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
      <span className="cnic-change-bar-value" aria-hidden="true">{percent}%</span>
    </div>
  )
}

function WaitingReason({ job, changes }: { job: CnicChangeJob; changes: CnicChanges }) {
  if (!job.waiting) return null
  const next = nextTryWords(job.waiting.next_try_at)
  const working = changes.busy.startsWith(`${job.job_id}:`)
  return (
    <div className="cnic-change-waiting">
      <Icon name="clock" />
      <span>
        {job.waiting.text || 'Waiting for Oracle.'}
        {next && <small> {next}</small>}
      </span>
      {job.can.retry && (
        <button className="button secondary small" type="button" disabled={working} onClick={() => void changes.act(job, 'retry')}>
          <Icon name="refresh" /> {changes.busy === `${job.job_id}:retry` ? 'Trying…' : 'Try again now'}
        </button>
      )}
    </div>
  )
}

function PauseResume({ job, changes }: { job: CnicChangeJob; changes: CnicChanges }) {
  const working = changes.busy.startsWith(`${job.job_id}:`)
  return <>
    {job.can.pause && (
      <button className="button secondary small" type="button" disabled={working} aria-label={`Pause the change for ${personName(job)}`} onClick={() => void changes.act(job, 'pause')}>
        <Icon name="pause" /> {changes.busy === `${job.job_id}:pause` ? 'Pausing…' : 'Pause'}
      </button>
    )}
    {job.can.resume && (
      <button className="button primary small" type="button" disabled={working} aria-label={`Resume the change for ${personName(job)}`} onClick={() => void changes.act(job, 'resume')}>
        <Icon name="refresh" /> {changes.busy === `${job.job_id}:resume` ? 'Resuming…' : 'Resume'}
      </button>
    )}
  </>
}

function ActionFailure({ job, changes }: { job: CnicChangeJob; changes: CnicChanges }) {
  if (changes.failure?.jobId !== job.job_id) return null
  return <p className="message pattern-blocked cnic-change-failure" role="alert"><Icon name="alert" /><span>{changes.failure.text}</span></p>
}

function CnicChangeCard({
  job,
  changes,
  onOpenJob,
}: {
  job: CnicChangeJob
  changes: CnicChanges
  onOpenJob: (jobId: string) => void
}) {
  const done = !isUnfinishedCnicChange(job)
  const awaiting = job.status === 'AWAITING_DECISION'
  const tone = statusTone(job.status)
  const name = personName(job)
  const outcome = outcomeWords(job)
  const headline = done ? outcome || statusLabel(job.status) : statusLine(job)
  const detail = done
    ? ''
    : job.detail_text || (awaiting
      ? 'Say whether this is still the same person, so the dashboard knows what to do with past attendance.'
      : checkedSoFar(job))
  const parts = done ? [] : countsInWords(job)
  const titleId = `cnic-change-card-${job.job_id}`
  return (
    <article className={`cnic-change-card ${toneClass(tone)}`} aria-labelledby={titleId}>
      <span className="command-symbol" aria-hidden="true">
        <Icon name={tone === 'confirmed' ? 'check' : job.status === 'PAUSED' ? 'pause' : tone === 'waiting' ? 'clock' : tone === 'active' ? 'refresh' : 'info'} />
      </span>
      <div className="cnic-change-card-main">
        <header className="cnic-change-card-head">
          <p className="eyebrow">{done ? 'CNIC change finished' : 'CNIC change'}</p>
          <h3 id={titleId}>{name}</h3>
          <CnicPair job={job} />
        </header>
        {!awaiting && (done || job.counts.total > 0) && <ProgressBar job={job} label={`Past attendance corrected for ${name}`} />}
        <p className="cnic-change-status">
          <strong>{headline}</strong>
          {detail && <span>{detail}</span>}
        </p>
        {parts.length > 0 && <ul className="cnic-change-counts">{parts.map((part) => <li key={part}>{part}</li>)}</ul>}
        {!done && <WaitingReason job={job} changes={changes} />}
        <ActionFailure job={job} changes={changes} />
        {/* Read out when the status changes, not on every count. */}
        <p className="sr-only" role="status" aria-live="polite">{`${name}: ${headline}`}</p>
      </div>
      <div className="cnic-change-card-actions">
        {awaiting && <button className="button primary small" type="button" onClick={() => onOpenJob(job.job_id)}>Review and decide</button>}
        {!done && <PauseResume job={job} changes={changes} />}
        {done && job.counts.attention > 0 && (
          <button className="button secondary small" type="button" onClick={() => onOpenJob(job.job_id)}>
            See the {job.counts.attention === 1 ? 'punch' : `${formatCount(job.counts.attention)} punches`}
          </button>
        )}
        {done && (
          <button className="icon-button" type="button" aria-label={`Dismiss the finished change for ${name}`} title="Dismiss" onClick={changes.dismissFinished}>
            <Icon name="x" />
          </button>
        )}
      </div>
    </article>
  )
}

/** The progress cards above the directory: every unfinished change, and the one that just finished. */
export function CnicChangeProgress({ changes, onOpenJob }: { changes: CnicChanges; onOpenJob: (jobId: string) => void }) {
  const region = useRef<HTMLElement>(null)
  const { focusToken } = changes
  useEffect(() => {
    const node = region.current
    if (!focusToken || !node) return
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
    node.focus({ preventScroll: true })
  }, [focusToken])
  const jobs = changes.finished && !changes.cards.some((job) => job.job_id === changes.finished?.job_id)
    ? [...changes.cards, changes.finished]
    : changes.cards
  if (!jobs.length) return null
  return (
    <section ref={region} tabIndex={-1} className="cnic-change-cards" aria-label="CNIC changes in progress">
      {changes.reconnecting && (
        <p className="cnic-change-reconnecting" role="status"><Icon name="refresh" /> Reconnecting… showing the last known progress.</p>
      )}
      {jobs.map((job) => <CnicChangeCard key={job.job_id} job={job} changes={changes} onOpenJob={onOpenJob} />)}
    </section>
  )
}

function FromDateField({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="cnic-change-from-date">
      <label htmlFor={id}>Only punches from <span>(optional)</span></label>
      <input id={id} type="date" value={value} max={pakistanToday()} aria-describedby={`${id}-hint`} onChange={(event) => onChange(event.target.value)} />
      <small id={`${id}-hint`}>Leave it empty to correct every punch. Pick a date when this user ID belonged to someone else before that day.</small>
    </div>
  )
}

function CnicChangeRow({
  job,
  open,
  onToggle,
  changes,
  toast,
}: {
  job: CnicChangeJob
  open: boolean
  onToggle: () => void
  changes: CnicChanges
  toast: Toast
}) {
  const [items, setItems] = useState<CnicChangeAttentionItem[] | null>(null)
  const [nextItems, setNextItems] = useState<string | number | null>(null)
  const [itemsError, setItemsError] = useState('')
  const [loadingItems, setLoadingItems] = useState(false)
  const [fromDate, setFromDate] = useState('')
  const name = personName(job)
  const working = changes.busy.startsWith(`${job.job_id}:`)
  const unfinished = isUnfinishedCnicChange(job)
  const detailId = `cnic-change-detail-${job.job_id}`
  const { attention } = job.counts
  // Read the punches again when the change moves on or another one needs a look.
  const stamp = `${job.status}:${attention}`

  useEffect(() => {
    if (!open || !attention) return
    let stopped = false
    fetchCnicChange(job.job_id)
      .then((detail) => {
        if (stopped) return
        setItems(detail.items)
        setNextItems(detail.next_cursor)
        setItemsError('')
      })
      .catch((error) => {
        if (!stopped) setItemsError(explainCnicChangeError(error, 'The punches that need a look could not be loaded.'))
      })
    return () => { stopped = true }
  }, [attention, job.job_id, open, stamp])

  const moreItems = async () => {
    if (!nextItems || loadingItems) return
    setLoadingItems(true)
    try {
      const detail = await fetchCnicChange(job.job_id, { cursor: nextItems })
      setItems((current) => [...(current || []), ...detail.items])
      setNextItems(detail.next_cursor)
      setItemsError('')
    } catch (error) {
      setItemsError(explainCnicChangeError(error, 'More punches could not be loaded.'))
    } finally {
      setLoadingItems(false)
    }
  }

  const decide = async (action: PastAttendanceChoice) => {
    const saved = await changes.decide(job, action, fromDate || null)
    if (!saved) return
    toast.notice(action === 'UPDATE'
      ? `Past attendance for ${name} will be corrected. Progress shows above the directory.`
      : `Past attendance for ${name} is left as it is.`)
  }

  const who = job.source === 'TERMINAL' ? '' : job.created_by || ''
  const tone = statusTone(job.status)
  const note = hrNote(job)
  const stats: Array<[string, number]> = [
    ['Punches', job.counts.total],
    ['Changed in Oracle', job.counts.updated],
    ['Already correct', job.counts.already],
    ['Fixed before sending', job.counts.not_sent_yet],
    ['Need a look', attention],
    ['Left', job.counts.remaining],
  ]
  // A change made in the dashboard is decided by the person who made it: say it once.
  const decidedBy = job.decided_by && job.decided_by !== who ? job.decided_by : ''
  const facts = [
    job.created_at && `Recorded ${formatDayTime(job.created_at)}${who ? ` by ${who}` : ''}`,
    decidedBy && `Decided by ${decidedBy}${job.decided_at ? ` on ${formatDay(job.decided_at)}` : ''}`,
    job.from_date && `Only punches from ${formatCalendarDay(job.from_date)}`,
    job.finished_at && `Finished ${formatDayTime(job.finished_at)}`,
  ].filter(Boolean) as string[]

  return (
    <li id={`cnic-change-row-${job.job_id}`} className={`cnic-change-row ${open ? 'is-open' : ''}`}>
      <button type="button" className="cnic-change-row-head" aria-expanded={open} aria-controls={detailId} onClick={onToggle}>
        <Icon name="chevron" />
        <span className="cnic-change-row-person">
          <strong>{name}</strong>
          <small>{job.user.user_id ? `User ${job.user.user_id}` : 'User ID not known'}</small>
        </span>
        <span className="cnic-change-row-cnics"><CnicPair job={job} /></span>
        <span className="cnic-change-row-origin">
          <span>{sourceLabel(job.source)}</span>
          <small>{[formatWhen(job.created_at), who].filter(Boolean).join(' · ') || 'Time not known'}</small>
        </span>
        <span className="cnic-change-row-state">
          <CnicChangeBadge status={job.status} />
          <small>{countsSummary(job)}</small>
        </span>
      </button>
      {open && (
        <div id={detailId} className="cnic-change-row-detail" role="region" aria-label={`Details of the CNIC change for ${name}`}>
          {job.can.decide && (
            <div className="cnic-change-decision">
              <div>
                <h4>Is this still the same person?</h4>
                <p>The CNIC of {name} was changed on the machine. Past attendance stays as it is until you decide.</p>
              </div>
              <FromDateField id={`cnic-change-from-${job.job_id}`} value={fromDate} onChange={setFromDate} />
              <div className="cnic-change-decision-actions">
                <button className="button primary" type="button" disabled={working} onClick={() => void decide('UPDATE')}>
                  {changes.busy.startsWith(`${job.job_id}:decision:UPDATE`) ? 'Saving…' : 'Same person: correct past attendance'}
                </button>
                <button className="button secondary" type="button" disabled={working} onClick={() => void decide('KEEP')}>
                  {changes.busy.startsWith(`${job.job_id}:decision:KEEP`) ? 'Saving…' : 'Different person: leave as is'}
                </button>
              </div>
            </div>
          )}

          {!job.can.decide && (
            <div className={`cnic-change-row-progress ${toneClass(tone)}`}>
              <p className="cnic-change-status">
                <strong>{unfinished ? statusLine(job) : outcomeWords(job) || statusLabel(job.status)}</strong>
                {unfinished && <span>{job.detail_text || checkedSoFar(job)}</span>}
              </p>
              {unfinished && job.status !== 'AWAITING_DECISION' && job.counts.total > 0 && (
                <ProgressBar job={job} label={`Past attendance corrected for ${name}`} />
              )}
            </div>
          )}

          {job.counts.total > 0 && (
            <dl className="cnic-change-stats">
              {stats.filter(([label, value]) => label === 'Punches' || value > 0).map(([label, value]) => (
                <div key={label}><dt>{label}</dt><dd>{formatCount(value)}</dd></div>
              ))}
            </dl>
          )}

          {unfinished && <WaitingReason job={job} changes={changes} />}
          <ActionFailure job={job} changes={changes} />

          {note && <div className="message pattern-waiting cnic-change-note" role="note"><Icon name="alert" /><span>{note}</span></div>}
          {job.oracle.new_cnic_in_hr === false && (
            <div className="message pattern-waiting cnic-change-note" role="note">
              <Icon name="alert" />
              <span>HR does not have the new CNIC yet. The corrected punches wait in Oracle until HR adds this CNIC.</span>
            </div>
          )}

          {attention > 0 && (
            <div className="cnic-change-attention">
              {itemsError && <p className="message pattern-blocked cnic-change-failure" role="alert"><Icon name="alert" /><span>{itemsError}</span></p>}
              {!items && !itemsError && <p className="cnic-change-loading" role="status"><Icon name="refresh" /> Loading the punches that need a look…</p>}
              {items && items.length > 0 && (
                <div className="cnic-change-table-wrap">
                  <table className="cnic-change-table">
                    <caption>Punches that need a look. Nothing was changed for them.</caption>
                    <thead><tr><th scope="col">When</th><th scope="col">Punch</th><th scope="col">What happened</th></tr></thead>
                    <tbody>
                      {items.map((item, index) => (
                        <tr key={`${item.event_time || ''}-${index}`}>
                          <td>{formatDayTime(item.event_time) || 'Time not known'}</td>
                          <td>{punchLabel(item.punch)}</td>
                          <td>{attentionReason(item)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {items && !items.length && !itemsError && <p className="cnic-change-loading">The punches that needed a look are no longer listed.</p>}
              {nextItems && <button className="button secondary small" type="button" disabled={loadingItems} onClick={() => void moreItems()}>{loadingItems ? 'Loading…' : 'Show more punches'}</button>}
            </div>
          )}

          <footer className="cnic-change-row-foot">
            <p>{facts.join(' · ')}</p>
            <div className="cnic-change-row-actions"><PauseResume job={job} changes={changes} /></div>
          </footer>
        </div>
      )}
    </li>
  )
}

const listFilters: Array<{ id: CnicChangeListState; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'awaiting', label: 'Needs a decision' },
  { id: 'attention', label: 'Needs a look' },
  { id: 'active', label: 'In progress' },
]
const emptyWords: Record<CnicChangeListState, string> = {
  all: 'When a person’s CNIC is changed on this machine, the correction of their past attendance shows here.',
  awaiting: 'No change is waiting for your decision.',
  attention: 'No change has punches that need a look.',
  active: 'No change is being worked on right now.',
}

/** The "CNIC changes" section: every change on this machine, newest first. */
export function CnicChangesSection({
  connectorId,
  changes,
  focus,
  toast,
}: {
  connectorId: string
  changes: CnicChanges
  /** A change to open and scroll to (from a progress card). */
  focus: { jobId: string; token: number } | null
  toast: Toast
}) {
  const [filter, setFilter] = useState<CnicChangeListState>('all')
  const [rows, setRows] = useState<CnicChangeJob[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string | number | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(focus ? [focus.jobId] : []))
  const [pinned, setPinned] = useState<CnicChangeJob | null>(null)
  const request = useRef(0)
  const loaded = useRef(0)
  const applied = useRef(0)
  const focused = useRef(0)
  const filterRef = useRef(filter)
  filterRef.current = filter
  const { version } = changes

  useEffect(() => {
    const current = ++request.current
    listCnicChanges({ connectorId, state: filter, limit: Math.min(100, Math.max(LIST_PAGE, loaded.current)) })
      .then((list) => {
        if (current !== request.current) return
        loaded.current = list.rows.length
        setRows(list.rows)
        setNextCursor(list.next_cursor)
        setError('')
      })
      .catch((reason) => {
        if (current === request.current) setError(explainCnicChangeError(reason, 'The CNIC changes could not be loaded.'))
      })
    return () => { ++request.current }
  }, [connectorId, filter, version])

  const pickFilter = (next: CnicChangeListState) => {
    if (next === filter) return
    loaded.current = 0
    setRows(null)
    setNextCursor(null)
    setError('')
    setFilter(next)
  }

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return
    const wanted = filter
    setLoadingMore(true)
    try {
      const list = await listCnicChanges({ connectorId, state: wanted, limit: LIST_PAGE, cursor: nextCursor })
      setRows((current) => {
        const known = new Set((current || []).map((job) => job.job_id))
        const merged = [...(current || []), ...list.rows.filter((job) => !known.has(job.job_id))]
        loaded.current = merged.length
        return merged
      })
      setNextCursor(list.next_cursor)
      setError('')
    } catch (reason) {
      setError(explainCnicChangeError(reason, 'More changes could not be loaded.'))
    } finally {
      setLoadingMore(false)
    }
  }

  // The freshest copy of a change is the one the progress cards poll.
  const live = useMemo(() => {
    const map = new Map(changes.cards.map((job) => [job.job_id, job]))
    if (changes.finished) map.set(changes.finished.job_id, changes.finished)
    return map
  }, [changes.cards, changes.finished])
  const shown = useMemo(() => {
    const list = (rows || []).map((job) => live.get(job.job_id) || job)
    if (!pinned || filter !== 'all' || list.some((job) => job.job_id === pinned.job_id)) return list
    return [live.get(pinned.job_id) || pinned, ...list]
  }, [filter, live, pinned, rows])

  // A change opened from a progress card: show all, open its row, bring it into view.
  const focusJobId = focus?.jobId
  const focusToken = focus?.token || 0
  useEffect(() => {
    if (!focusJobId || !focusToken || applied.current === focusToken) return
    applied.current = focusToken
    setExpanded((current) => new Set(current).add(focusJobId))
    if (filterRef.current === 'all') return
    loaded.current = 0
    setRows(null)
    setNextCursor(null)
    setFilter('all')
  }, [focusJobId, focusToken])
  useEffect(() => {
    if (!focusJobId || !rows || filter !== 'all') return
    if (rows.some((job) => job.job_id === focusJobId) || pinned?.job_id === focusJobId) return
    // Older than the loaded page: read it by itself and show it first.
    let stopped = false
    const known = live.get(focusJobId)
    if (known) setPinned(known)
    else fetchCnicChange(focusJobId).then((detail) => { if (!stopped) setPinned(detail.job) }).catch(() => undefined)
    return () => { stopped = true }
  }, [filter, focusJobId, live, pinned, rows])
  useEffect(() => {
    if (!focusJobId || focused.current === focusToken) return
    const row = document.getElementById(`cnic-change-row-${focusJobId}`)
    if (!row) return
    focused.current = focusToken
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
    row.querySelector<HTMLButtonElement>('.cnic-change-row-head')?.focus({ preventScroll: true })
  }, [focusJobId, focusToken, shown])

  const toggle = (jobId: string) => {
    changes.clearFailure()
    setExpanded((current) => {
      const next = new Set(current)
      if (next.has(jobId)) next.delete(jobId)
      else next.add(jobId)
      return next
    })
  }

  return (
    <section className="panel cnic-change-section">
      <header className="panel-header">
        <div>
          <h2>CNIC changes</h2>
          <p>When a person’s CNIC is changed, the punches saved under the old CNIC are corrected in the dashboard and in Oracle.</p>
        </div>
        <button className="button secondary" type="button" onClick={() => void changes.refresh()}><Icon name="refresh" /> Refresh</button>
      </header>
      {changes.summary?.oracle_ready === false && <OracleNotReadyBanner />}
      <div className="cnic-change-section-tools">
        <div className="segmented-control" role="group" aria-label="Show changes">
          {listFilters.map((item) => (
            <button key={item.id} type="button" aria-pressed={filter === item.id} className={filter === item.id ? 'active' : ''} onClick={() => pickFilter(item.id)}>{item.label}</button>
          ))}
        </div>
        {rows && <small aria-live="polite">{shown.length ? `${formatCount(shown.length)} shown, newest first` : ''}</small>}
      </div>
      {error && (
        <div className="message pattern-blocked operational-error" role="alert">
          <Icon name="alert" /><span>{rows ? `Showing the last loaded list. ${error}` : error}</span>
          <button className="button secondary" type="button" onClick={() => void changes.refresh()}>Try again</button>
        </div>
      )}
      {!rows && !error && <div className="empty-state compact is-loading" role="status"><Icon name="refresh" /><p>Loading CNIC changes…</p></div>}
      {rows && !shown.length && (
        <div className="empty-state">
          <Icon name="edit" />
          <h3>{filter === 'all' ? 'No CNIC changes yet' : 'Nothing here'}</h3>
          <p>{emptyWords[filter]}</p>
        </div>
      )}
      {shown.length > 0 && (
        <ul className="cnic-change-list">
          {shown.map((job) => (
            <CnicChangeRow key={job.job_id} job={job} open={expanded.has(job.job_id)} onToggle={() => toggle(job.job_id)} changes={changes} toast={toast} />
          ))}
        </ul>
      )}
      {nextCursor && rows && (
        <div className="load-more">
          <button className="button secondary" type="button" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading more…' : 'Load older changes'}</button>
        </div>
      )}
    </section>
  )
}

/**
 * Older CNICs that are still on a person's punches. Picking one, then
 * confirming, starts a change by hand that moves those punches to the
 * person's current CNIC.
 */
export function PastCnicsDialog({
  connectorId,
  deviceName,
  user,
  onClose,
  onStarted,
}: {
  connectorId: string
  deviceName: string
  user: { user_key: string; user_id: string; display_name: string; cnic_masked: string | null }
  onClose: () => void
  /** The change was started; `job` is null when the answer did not carry it. */
  onStarted: (job: CnicChangeJob | null) => void
}) {
  const [list, setList] = useState<PastCnicList | null>(null)
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [chosen, setChosen] = useState<PastCnicGroup | null>(null)
  const [fromDate, setFromDate] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const key = useRef(idempotency('cnic-change-manual'))

  useEffect(() => {
    const controller = new AbortController()
    setLoadError('')
    listPastCnics(connectorId, user.user_key, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setList(value) })
      .catch((reason) => {
        if (!controller.signal.aborted) setLoadError(explainCnicChangeError(reason, 'The older CNICs could not be loaded.'))
      })
    return () => controller.abort()
  }, [attempt, connectorId, user.user_key])

  const currentCnic = list?.current_cnic_masked || user.cnic_masked || 'the current CNIC'
  const choose = (group: PastCnicGroup | null) => {
    setChosen(group)
    setFromDate('')
    setError('')
    // Another group, or another look at the same one, is a new request.
    key.current = idempotency('cnic-change-manual')
  }

  const start = async (event: FormEvent) => {
    event.preventDefault()
    if (!chosen || busy) return
    setBusy(true)
    setError('')
    try {
      const job = await startManualCnicChange(connectorId, user.user_key, {
        group_token: chosen.group_token, from_date: fromDate || null, idempotency_key: key.current,
      })
      setBusy(false)
      onStarted(job)
      return
    } catch (reason) {
      // A lost connection keeps the key, so trying again cannot start two changes.
      if (reason instanceof ApiError && !reason.retryable) key.current = idempotency('cnic-change-manual')
      setError(explainCnicChangeError(reason, 'The change could not be started. Try again.'))
    }
    setBusy(false)
  }

  const range = (group: PastCnicGroup) => {
    const first = formatDay(group.first_at)
    const last = formatDay(group.last_at)
    return first && last && first !== last ? `${first} to ${last}` : first || last || 'Dates not known'
  }

  return (
    <Dialog
      titleId="past-cnics-title"
      title={chosen ? `Correct ${punchCount(chosen.count)}?` : `Past CNICs of ${user.display_name}`}
      description={chosen
        ? `User ${user.user_id} on ${deviceName}`
        : `Older CNICs that are still on this person’s punches on ${deviceName}.`}
      onClose={() => { if (!busy) onClose() }}
      className="cnic-change-dialog"
    >
      {!chosen && (
        <div className="dialog-body">
          <div className="info-copy" role="note">
            <Icon name="info" />
            <div><p>A CNIC listed here may belong to someone who used this user ID before. Leave those punches as they are.</p></div>
          </div>
          {!list && !loadError && <p className="empty-state compact is-loading" role="status"><Icon name="refresh" /> Looking for older CNICs on this person’s punches…</p>}
          {loadError && (
            <div className="message pattern-blocked operational-error" role="alert">
              <Icon name="alert" /><span>{loadError}</span>
              <button className="button secondary small" type="button" onClick={() => setAttempt((value) => value + 1)}>Try again</button>
            </div>
          )}
          {list && !list.rows.length && (
            <div className="empty-state compact">
              <Icon name="check" />
              <h3>No older CNICs</h3>
              <p>Every punch of this person on this machine carries the current CNIC.</p>
            </div>
          )}
          {list && list.rows.length > 0 && (
            <ul className="cnic-change-past-list">
              {list.rows.map((group) => (
                <li key={group.group_token} className="cnic-change-past-item">
                  <div>
                    <code>{group.cnic_masked || 'CNIC not known'}</code>
                    <strong>{punchCount(group.count)}</strong>
                    <small>{range(group)}</small>
                    <small>{group.display_name ? `Name on these punches: ${group.display_name}` : 'No name on these punches'}</small>
                  </div>
                  <button
                    className="button secondary small"
                    type="button"
                    aria-label={`Correct these punches: ${punchCount(group.count)} under ${group.cnic_masked || 'an older CNIC'}`}
                    onClick={() => choose(group)}
                  >
                    Correct these punches
                  </button>
                </li>
              ))}
            </ul>
          )}
          <footer className="dialog-actions">
            <button className="button secondary" type="button" onClick={onClose}>Close</button>
          </footer>
        </div>
      )}
      {chosen && (
        <form className="dialog-body" onSubmit={(event) => void start(event)}>
          <div className="info-copy">
            <Icon name="info" />
            <div>
              <h3>What happens</h3>
              <ul className="cnic-change-plain-list">
                <li>The {punchCount(chosen.count)} saved under <code>{chosen.cnic_masked || 'the older CNIC'}</code> {chosen.count === 1 ? 'moves' : 'move'} to this person’s current CNIC <code>{currentCnic}</code>, in the dashboard and in Oracle.</li>
                <li>HR’s attendance then picks them up for the current CNIC, like punches that arrived late.</li>
                <li>No punch is deleted, and no punch time is changed.</li>
              </ul>
            </div>
          </div>
          {chosen.display_name && chosen.display_name !== user.display_name && (
            <div className="message pattern-waiting" role="note">
              <Icon name="alert" />
              <span>The name on these punches is <strong>{chosen.display_name}</strong>, not {user.display_name}. Go on only if it is the same person.</span>
            </div>
          )}
          <FromDateField id="past-cnics-from" value={fromDate} onChange={setFromDate} />
          {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" /><span>{error}</span></div>}
          <footer className="dialog-actions">
            <button className="button secondary" type="button" disabled={busy} onClick={() => choose(null)}>Back</button>
            <button className="button primary" type="submit" disabled={busy}>{busy ? 'Starting…' : `Correct ${punchCount(chosen.count)}`}</button>
          </footer>
        </form>
      )}
    </Dialog>
  )
}
