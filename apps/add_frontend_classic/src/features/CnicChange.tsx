import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError } from '../api'
import { dateTime, Dialog, idempotency } from '../App'
import { Icon } from '../Icon'
import { cnicDigitsOf, cnicTooLong, formatCnic, typedCnicDigits } from '../lib/cnic'
import {
  decideCnicChange, explainCnicChangeError, fetchCnicChange, fetchCnicChangeSummary, isMovingCnicChange,
  isUnfinishedCnicChange, listCnicChanges, listPastCnics, lookUpPastCnic, oracleNotReadyWords, pauseCnicChange,
  resumeCnicChange, retryCnicChange, startManualCnicChange,
} from '../lib/cnicChangeApi'
import { primaryOf } from '../lib/redundancy'
import { useShownTab } from '../lib/shownTab'
import { useThrottledRunner } from '../lib/throttle'
import type {
  CnicChangeAttentionItem, CnicChangeJob, CnicChangeListState, CnicChangeSummary, Device,
  PastAttendanceChoice, PastCnicGroup, PastCnicList,
} from '../types'
import { OracleNotReadyBanner } from './CnicChangePastAttendance'
import {
  attentionReason, blockedWords, checkedSoFar, confirmReason, countsInWords, countsSummary, formatCalendarDay, formatCount, formatDay,
  formatWhen, hrNote, leftInOracle, nextTryWords, oracleRowsWords, outcomeDetail, outcomeWords, pakistanToday,
  punchCount, punchDays, punchLabel, punchNames, punchPlace, shownStatus, sourceLabel, statusIcon, statusLabel,
  statusLine, statusTone, type CnicChangeTone,
} from './cnicChangeText'
import './CnicChange.css'

/** Progress is read this often while punches are being corrected. */
export const CNIC_CHANGE_POLL_MS = 3_000
/** A change that only waits (for Oracle) is read this often at most. Live updates still arrive at once. */
export const CNIC_CHANGE_WAITING_POLL_MS = 30_000
/** A change that just finished stays on screen this long unless it is dismissed. */
export const CNIC_CHANGE_FINISHED_VISIBLE_MS = 60_000
/** ... and then until the mouse, a finger and the keyboard have rested this long. */
export const CNIC_CHANGE_FINISHED_QUIET_MS = 5_000
/** At most this many changes get a card above the directory; the rest are one click away in the section. */
export const CNIC_CHANGE_MAX_CARDS = 3
// More changes than this waiting for a decision share one card.
const MAX_DECISION_CARDS = 2
// Live updates can arrive in bursts; a full re-read runs at most this often.
const LIVE_REFRESH_MS = 5_000
const BADGE_PAGE = 50
// The newest changes are read too, to find one that finished before it was ever seen unfinished.
const RECENT_PAGE = 5
// The unfinished changes are read in pages until none is left, up to this many pages.
const UNFINISHED_PAGE = 100
const UNFINISHED_MAX_PAGES = 10
const LIST_PAGE = 20
// A next try this far in the past is no longer "due any moment".
const OVERDUE_MS = 10_000

type Toast = { notice: (text: string) => void; error: (text: string) => void }
type JobAction = 'pause' | 'resume' | 'retry'
type ActionResult = { ok: boolean; job: CnicChangeJob | null }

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
const awaitsDecision = (job: CnicChangeJob) => job.status === 'AWAITING_DECISION'
/** The punches of this change were gone through: only then is it "100% corrected". */
const wasCorrected = (job: CnicChangeJob) => job.status === 'COMPLETED' || job.status === 'COMPLETED_WITH_ATTENTION'
/** The punches are corrected, but HR still has to add the new CNIC or to correct days. */
const hrHasWork = (job: CnicChangeJob) => wasCorrected(job)
  && (job.oracle.new_cnic_in_hr === false || (job.oracle.old_cnic_in_hr === true && job.oracle.old_employee_days > 0))
/** The change reached its end within the last minute (by its own finish time). */
const finishedJustNow = (job: CnicChangeJob, now: number) => {
  const at = Date.parse(job.finished_at || '')
  return !Number.isNaN(at) && Math.abs(now - at) <= CNIC_CHANGE_FINISHED_VISIBLE_MS
}
const replaceJob = (rows: CnicChangeJob[], job: CnicChangeJob) =>
  (rows.some((row) => row.job_id === job.job_id) ? rows.map((row) => (row.job_id === job.job_id ? job : row)) : [job, ...rows])
const withoutJob = (rows: CnicChangeJob[], jobId: string) =>
  (rows.some((row) => row.job_id === jobId) ? rows.filter((row) => row.job_id !== jobId) : rows)

/**
 * Every unfinished change of one machine. The list is read page by page, so a
 * change that is being corrected is found even when many newer ones wait for
 * a decision. `more` says that even the last page read was not the end.
 */
async function readUnfinished(connectorId: string) {
  const found = new Map<string, CnicChangeJob>()
  let cursor: string | number | null = null
  for (let page = 1; ; page += 1) {
    const list = await listCnicChanges({ connectorId, state: 'active', limit: UNFINISHED_PAGE, cursor })
    list.rows.forEach((job) => { if (!found.has(job.job_id)) found.set(job.job_id, job) })
    cursor = list.next_cursor
    if (!cursor) return { rows: [...found.values()], more: false }
    if (page >= UNFINISHED_MAX_PAGES) return { rows: [...found.values()], more: true }
  }
}

/**
 * How long until the cards are read again, or null when nothing moves.
 * 3 s while punches are being corrected. A change that only waits for Oracle
 * is read when its next try is due, and never more often than every 3 s or
 * less often than every 30 s. A next try that is long overdue (the clocks of
 * the browser and the server differ, or the try did not happen) is not a
 * reason to read every 3 s for hours: it gets the slow rate too.
 */
export function cnicChangePollDelay(jobs: CnicChangeJob[], now = Date.now()): number | null {
  const moving = jobs.filter(isMovingCnicChange)
  if (!moving.length) return null
  if (moving.some((job) => job.status !== 'WAITING_ORACLE' && !job.waiting)) return CNIC_CHANGE_POLL_MS
  const tries = moving
    .map((job) => Date.parse(job.waiting?.next_try_at || ''))
    .filter((moment) => !Number.isNaN(moment))
  const due = tries.length ? Math.min(...tries) - now : Number.NaN
  if (Number.isNaN(due) || due < -OVERDUE_MS) return CNIC_CHANGE_WAITING_POLL_MS
  return Math.min(CNIC_CHANGE_WAITING_POLL_MS, Math.max(CNIC_CHANGE_POLL_MS, due + 1_000))
}

/**
 * Words for when a change turns out to run with another start date than the
 * one just asked for (a repeated request is answered with the change as it
 * already is). Empty when the two agree.
 */
export function startDateWarning(job: CnicChangeJob | null, asked: string | null) {
  if (!job || (job.from_date || null) === (asked || null)) return ''
  const name = personName(job)
  if (job.from_date) {
    const other = asked ? ` The date ${formatCalendarDay(asked)} was not used.` : ' Punches before that day are left alone.'
    return `The change for ${name} had already started with the start date ${formatCalendarDay(job.from_date)}.${other} Pause the change if that is wrong.`
  }
  return `The change for ${name} had already started for every punch, so the start date ${formatCalendarDay(asked)} was not used. Pause the change if punches before that day belong to someone else.`
}

/**
 * The CNIC changes of one machine: the unfinished ones (for the progress
 * cards), the one that just finished (also when it finished before it was
 * ever seen unfinished), how many need the operator, and the actions on
 * them. Everything is read from the dashboard's API, so it is the same after
 * a reload.
 *
 * It re-reads when the users live revision changes and after every action. It
 * polls every 3 s only while punches are being corrected, slower while a
 * change only waits for Oracle, and not at all while the page is hidden. A
 * failed read keeps the last known state and says "Reconnecting…".
 */
export function useCnicChanges(connectorId: string, revision: number) {
  const [active, setActive] = useState<CnicChangeJob[]>([])
  // True when there are more unfinished changes than were read.
  const [activeMore, setActiveMore] = useState(false)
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
  const [hidden, setHidden] = useState(() => document.hidden)
  const connectorRef = useRef(connectorId)
  connectorRef.current = connectorId
  // The next read also refreshes the badge counts and Oracle readiness.
  const wantFull = useRef(true)
  // Oracle readiness is read on its own, never with the cards: one request at
  // a time, and once more afterwards when it was asked for meanwhile.
  const summaryRead = useRef({ busy: false, again: false })
  // The changes that have had their "finished" card: each gets it once.
  const announced = useRef(new Set<string>())
  // The changes whose "finished" card the operator closed. Unlike `announced`
  // this is kept when another machine is picked (a change belongs to one
  // machine only), so a closed card does not come back on returning to it.
  const dismissed = useRef(new Set<string>())
  // The newest changes as of the last full read, and when that was (by this
  // browser's clock): a change that is not among them appeared since.
  const newest = useRef<{ ids: Set<string>; at: number } | null>(null)
  const announce = useCallback((job: CnicChangeJob) => {
    announced.current.add(job.job_id)
    setFinished(job)
  }, [])
  // One idempotency key per button of a change, kept only while that press is
  // being retried after a lost answer.
  const keys = useRef(new Map<string, string>())
  const dropKeys = useCallback((jobId: string) => {
    for (const name of [...keys.current.keys()]) {
      if (name.startsWith(`${jobId}:`)) keys.current.delete(name)
    }
  }, [])

  const cards = useMemo(() => {
    const known = new Set(active.map((job) => job.job_id))
    return [...active, ...awaiting.rows.filter((job) => !known.has(job.job_id))]
      .sort((left, right) => createdTime(right) - createdTime(left))
  }, [active, awaiting.rows])
  const cardsRef = useRef(cards)
  cardsRef.current = cards

  /**
   * `gone` left the unfinished list; `fresh` finished without ever being seen
   * in it. The latest one gets the card. A replaced change gives way to any
   * other: the change that replaced it ends at the very same moment when the
   * operator chose to leave past attendance as it is, and that is the one to
   * show. A replaced change gets the card only when it is alone (the change
   * that took over is still unfinished and has a card of its own).
   */
  const showFinished = useCallback(async (gone: CnicChangeJob[], connector: string, fresh: CnicChangeJob | null) => {
    const read = await Promise.all(gone.slice(0, 3).map((job) =>
      fetchCnicChange(job.job_id).then((detail) => detail.job).catch(() => null)))
    if (connectorRef.current !== connector) return
    // Now the finished card takes the place of the card that was kept (see load).
    // A list read just before a change was started or tried again does not have it yet:
    // that change has not ended, and its card stays.
    const ended = new Set(gone.map((job) => job.job_id))
    read.forEach((job) => { if (job && isUnfinishedCnicChange(job)) ended.delete(job.job_id) })
    setActive((rows) => rows.filter((row) => !ended.has(row.job_id)))
    const done = [...read, fresh]
      .filter((job): job is CnicChangeJob => Boolean(job) && !isUnfinishedCnicChange(job as CnicChangeJob))
    // There is one card: the others are not brought up later in its place.
    done.forEach((job) => announced.current.add(job.job_id))
    const outcomes = done.filter((job) => job.status !== 'SUPERSEDED')
    const [latest] = (outcomes.length ? outcomes : done)
      .sort((left, right) => (Date.parse(right.finished_at || right.updated_at || '') || 0) - (Date.parse(left.finished_at || left.updated_at || '') || 0))
    if (latest) announce(latest)
  }, [announce])

  // Oracle readiness (the same for every machine). The dashboard may wait
  // several seconds for Oracle before it answers, so the cards never wait for
  // this: it is read on its own.
  const readSummary = useCallback(() => {
    const state = summaryRead.current
    if (state.busy) {
      state.again = true
      return
    }
    const read = () => {
      state.busy = true
      state.again = false
      fetchCnicChangeSummary()
        .then(setSummary)
        .catch(() => undefined)
        .finally(() => {
          state.busy = false
          if (state.again) read()
        })
    }
    read()
  }, [])

  const load = useCallback(async () => {
    const connector = connectorRef.current
    if (!connector) return
    const full = wantFull.current
    wantFull.current = false
    const quiet = <T,>(request: Promise<T>) => request.catch(() => null)
    if (full) readSummary()
    try {
      const [activeList, awaitingList, attentionList, recentList] = await Promise.all([
        readUnfinished(connector),
        full ? quiet(listCnicChanges({ connectorId: connector, state: 'awaiting', limit: BADGE_PAGE })) : null,
        full ? quiet(listCnicChanges({ connectorId: connector, state: 'attention', limit: BADGE_PAGE })) : null,
        full ? quiet(listCnicChanges({ connectorId: connector, state: 'all', limit: RECENT_PAGE })) : null,
      ])
      if (connectorRef.current !== connector) return
      const before = cardsRef.current
      const nextActive = activeList.rows.filter(isUnfinishedCnicChange)
      const nextAwaiting = awaitingList ? awaitingList.rows.filter(awaitsDecision) : null
      setActiveMore(activeList.more)
      if (awaitingList && nextAwaiting) setAwaiting({ rows: nextAwaiting, more: Boolean(awaitingList.next_cursor) })
      if (attentionList) setAttention({ ids: attentionList.rows.map((job) => job.job_id), more: Boolean(attentionList.next_cursor) })
      setReconnecting(false)
      setFailures(0)
      const statusNow = new Map<string, string>()
      // Without a fresh "awaiting" answer, a change that waits for a decision is still here.
      ;(nextAwaiting || before.filter(awaitsDecision)).forEach((job) => statusNow.set(job.job_id, job.status))
      nextActive.forEach((job) => statusNow.set(job.job_id, job.status))
      // A finished change can be tried again, also in another window. Then it is at
      // work again: the old "finished" card goes, and its next end gets a new one.
      nextActive.forEach((job) => announced.current.delete(job.job_id))
      setFinished((current) => {
        if (!current || nextActive.some((job) => job.job_id === current.job_id)) return null
        // What is left in Oracle is counted only after the change finished: the card says it when it is known.
        return recentList?.rows.find((job) => job.job_id === current.job_id && !isUnfinishedCnicChange(job)) || current
      })
      const gone = before.filter((job) => !statusNow.has(job.job_id) && !announced.current.has(job.job_id))
      // What just ended keeps its card until showFinished has read how it ended.
      setActive(gone.length ? [...nextActive, ...gone] : nextActive)
      const moved = nextActive.some((job) => {
        const old = before.find((row) => row.job_id === job.job_id)
        return !old || old.status !== job.status || old.counts.attention !== job.counts.attention
      })
      // A change that moved on has used up the keys kept for its buttons: the
      // next press of the same button is a new request.
      before.forEach((job) => { if (statusNow.get(job.job_id) !== job.status) dropKeys(job.job_id) })
      if (full || moved || gone.length) setVersion((value) => value + 1)
      // A small change can finish between two reads, before it was ever seen
      // unfinished. It still gets its card, once: the newest change that
      // finished within the last minute and has not had one. "Within the last
      // minute" is told by its finish time, or, in case the clocks of this
      // browser and the dashboard differ, by its not having been there at the
      // last full read less than a minute ago. (A replaced change gets no
      // card: the change that replaced it has its own. A card the operator
      // closed stays closed.)
      let fresh: CnicChangeJob | null = null
      if (recentList) {
        const now = Date.now()
        const last = newest.current
        const sinceLastRead = last && Math.abs(now - last.at) <= CNIC_CHANGE_FINISHED_VISIBLE_MS ? last.ids : null
        const found = recentList.rows.filter((job) => !isUnfinishedCnicChange(job) && job.status !== 'SUPERSEDED'
          && !statusNow.has(job.job_id) && !announced.current.has(job.job_id) && !dismissed.current.has(job.job_id)
          && (finishedJustNow(job, now) || Boolean(sinceLastRead && !sinceLastRead.has(job.job_id))))
        // There is one card, for the newest of them: the others are not brought up later in its place.
        found.forEach((job) => announced.current.add(job.job_id))
        fresh = found[0] || null
        newest.current = { ids: new Set(recentList.rows.map((job) => job.job_id)), at: now }
      }
      if (gone.length) await showFinished(gone, connector, fresh)
      else if (fresh) announce(fresh)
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
  }, [announce, dropKeys, readSummary, showFinished])

  const runner = useThrottledRunner(load, LIVE_REFRESH_MS)
  const refresh = useCallback(() => {
    wantFull.current = true
    return runner.runNow()
  }, [runner])

  // Another machine: forget everything and read again. (Not the cards the
  // operator closed: those stay closed when this machine is picked again.)
  useEffect(() => {
    runner.cancel()
    setActive([])
    setActiveMore(false)
    setAwaiting({ rows: [], more: false })
    setAttention({ ids: [], more: false })
    setFinished(null)
    setReconnecting(false)
    setFailures(0)
    setFailure(null)
    setBusy('')
    keys.current.clear()
    announced.current.clear()
    newest.current = null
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

  // A hidden page does not poll. Coming back reads once; the timer takes over after that.
  useEffect(() => {
    const onVisibility = () => {
      setHidden(document.hidden)
      if (document.hidden || !connectorRef.current) return
      wantFull.current = true
      void runner.runNow()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [runner])

  useEffect(() => {
    if (!connectorId || hidden) return
    // After a failed read there is always a next one, also when no change is moving.
    const wait = cnicChangePollDelay(cards) ?? (failures ? CNIC_CHANGE_POLL_MS : null)
    if (wait === null) return
    // A failed read is tried again a little later each time, up to 15 s.
    const delay = failures ? Math.max(wait, Math.min(15_000, CNIC_CHANGE_POLL_MS * 2 ** Math.min(failures, 3))) : wait
    const timer = window.setTimeout(() => { void runner.runNow() }, delay)
    return () => window.clearTimeout(timer)
  }, [cards, connectorId, failures, hidden, runner, settled])

  const finishedId = finished?.job_id
  // A card that says what HR, or the operator, still has to do stays until it is closed.
  const finishedStays = Boolean(finished && (hrHasWork(finished) || leftInOracle(finished)))
  useEffect(() => {
    if (!finishedId || finishedStays) return
    // Everything below the card moves up when it leaves. So it waits while the
    // page is in use: a press must never land on something else.
    let used = 0
    const use = () => { used = Date.now() }
    const signs = ['pointermove', 'pointerdown', 'wheel', 'scroll', 'keydown']
    signs.forEach((sign) => window.addEventListener(sign, use, { capture: true, passive: true }))
    let timer = 0
    const leave = () => {
      const wait = used + CNIC_CHANGE_FINISHED_QUIET_MS - Date.now()
      if (wait > 0) timer = window.setTimeout(leave, wait)
      else setFinished(null)
    }
    timer = window.setTimeout(leave, CNIC_CHANGE_FINISHED_VISIBLE_MS)
    return () => {
      window.clearTimeout(timer)
      signs.forEach((sign) => window.removeEventListener(sign, use, { capture: true }))
    }
  }, [finishedId, finishedStays])

  /** Takes a job the server just answered with: it shows at once, before the next read. */
  const adopt = useCallback((job: CnicChangeJob) => {
    if (isUnfinishedCnicChange(job)) {
      setActive((rows) => replaceJob(rows, job))
      setAwaiting((current) => {
        const rows = awaitsDecision(job) ? current.rows.map((row) => (row.job_id === job.job_id ? job : row)) : withoutJob(current.rows, job.job_id)
        return rows === current.rows ? current : { ...current, rows }
      })
      setFinished((current) => (current?.job_id === job.job_id ? null : current))
      announced.current.delete(job.job_id)
    } else {
      setActive((rows) => withoutJob(rows, job.job_id))
      setAwaiting((current) => {
        const rows = withoutJob(current.rows, job.job_id)
        return rows === current.rows ? current : { ...current, rows }
      })
      announce(job)
    }
    setVersion((value) => value + 1)
  }, [announce])

  const perform = useCallback(async (
    job: CnicChangeJob,
    slot: string,
    call: (key: string) => Promise<CnicChangeJob | null>,
    fallback: string,
  ): Promise<ActionResult> => {
    const name = `${job.job_id}:${slot}`
    if (!keys.current.has(name)) keys.current.set(name, idempotency(`cnic-change-${slot.split(':')[0]}`))
    const connector = connectorRef.current
    setBusy(name)
    setFailure(null)
    try {
      const updated = await call(keys.current.get(name) as string)
      // It went through: every key kept for this change is spent.
      dropKeys(job.job_id)
      // Another machine may be open by now: its page never shows this change.
      if (updated && connectorRef.current === connector) adopt(updated)
      void refresh()
      return { ok: true, job: updated }
    } catch (error) {
      // A refusal ends this attempt. A lost connection keeps the key, so
      // pressing the button again cannot act twice.
      const refused = error instanceof ApiError && !error.retryable
      if (refused) {
        keys.current.delete(name)
        void refresh()
      }
      setFailure({ jobId: job.job_id, text: explainCnicChangeError(error, fallback) })
      return { ok: false, job: null }
    } finally {
      setBusy('')
    }
  }, [adopt, dropKeys, refresh])

  const act = useCallback(async (job: CnicChangeJob, action: JobAction) =>
    (await perform(job, action, (key) => jobActions[action](job.job_id, key), actionFailed[action])).ok, [perform])

  /** The answer carries the change as the server now has it; compare it with what was asked. */
  const decide = useCallback((job: CnicChangeJob, action: PastAttendanceChoice, fromDate: string | null) =>
    perform(
      job,
      // A key per choice and start date: a changed date is a new request.
      `decision:${action}:${fromDate || ''}`,
      (key) => decideCnicChange(job.job_id, { action, from_date: action === 'UPDATE' ? fromDate : null, idempotency_key: key }),
      'The decision could not be saved. Try again.',
    ), [perform])

  const finishedRef = useRef(finished)
  finishedRef.current = finished
  /** Closes the "finished" card for good: it is not shown again, on this machine or after coming back to it. */
  const dismissFinished = useCallback(() => {
    if (finishedRef.current) dismissed.current.add(finishedRef.current.job_id)
    setFinished(null)
  }, [])
  const jumpToCards = useCallback(() => setFocusToken((value) => value + 1), [])
  const clearFailure = useCallback(() => setFailure(null), [])

  const decisionCount = useMemo(() => cards.filter(awaitsDecision).length, [cards])
  // The exact number is not known when a list was cut short.
  const decisionMore = activeMore || (awaiting.more && decisionCount <= awaiting.rows.length)
  const needsYou = useMemo(() => {
    const ids = new Set(attention.ids)
    cards.forEach((job) => { if (awaitsDecision(job)) ids.add(job.job_id) })
    return { count: ids.size, more: attention.more || decisionMore }
  }, [attention, cards, decisionMore])

  return useMemo(() => ({
    cards, cardsMore: activeMore, decisionMore, finished, reconnecting, summary, version, busy, failure, focusToken,
    needsYou, refresh, adopt, act, decide, dismissFinished, jumpToCards, clearFailure,
  }), [
    act, activeMore, adopt, busy, cards, clearFailure, decide, decisionMore, dismissFinished, failure, finished,
    focusToken, jumpToCards, needsYou, reconnecting, refresh, summary, version,
  ])
}

export type CnicChanges = ReturnType<typeof useCnicChanges>

/**
 * One CNIC, in full. `spoken` is read out before it where the number stands
 * alone on screen; `unknown` is shown when the dashboard sent no CNIC.
 */
function Cnic({ value, spoken = '', unknown }: { value: string | null; spoken?: string; unknown: string }) {
  const cnic = formatCnic(value)
  if (!cnic) return <code>{unknown}</code>
  return <>{spoken && <span className="sr-only">{`${spoken} `}</span>}<code>{cnic}</code></>
}

function CnicPair({ job }: { job: Pick<CnicChangeJob, 'old_cnic_masked' | 'new_cnic_masked'> }) {
  const oldCnic = formatCnic(job.old_cnic_masked)
  const newCnic = formatCnic(job.new_cnic_masked)
  return (
    <span className="cnic-change-pair">
      {/* Read out as one sentence, so the arrow is not read as a symbol. */}
      <span className="sr-only">{`CNIC changed from ${oldCnic || 'one that is not known'} to ${newCnic || 'one that is not known'}`}</span>
      <code aria-hidden="true">{oldCnic || 'not known'}</code>
      <span className="cnic-change-arrow" aria-hidden="true">→</span>
      <code aria-hidden="true">{newCnic || 'not known'}</code>
    </span>
  )
}

/** The badge of a change. `status` is the state it is shown in (`shownStatus`), so it agrees with the headline. */
function CnicChangeBadge({ status }: { status: string }) {
  const label = statusLabel(status)
  return (
    <span className={`status-badge ${toneClass(statusTone(status))}`} aria-label={`Status: ${label}`}>
      <Icon name={statusIcon(status)} />
      <span>{label}</span>
    </span>
  )
}

function ProgressBar({ job, label }: { job: CnicChangeJob; label: string }) {
  const percent = wasCorrected(job) ? 100 : job.progress_percent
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

/**
 * Keeps the keyboard where the operator is. An action can remove the button
 * that was pressed (a decision closes its box, "Try again" clears the wait);
 * focus would then fall to the page. `mark()` is called when a button of this
 * card or row is pressed; once the action is over and nothing holds the
 * focus, it goes to `fallback`.
 */
function useFocusAfterAction(fallback: () => HTMLElement | null | undefined, working: boolean) {
  const mine = useRef(false)
  useEffect(() => {
    if (!mine.current || working) return
    mine.current = false
    const current = document.activeElement
    if (!current || current === document.body) fallback()?.focus({ preventScroll: true })
  })
  return useCallback(() => { mine.current = true }, [])
}

type RunAction = (action: JobAction) => void

// Buttons stay focusable while a request runs (aria-disabled, not disabled),
// so the keyboard focus is never dropped; a second press is ignored instead.

function RetryButton({ job, changes, run }: { job: CnicChangeJob; changes: CnicChanges; run: RunAction }) {
  const working = changes.busy.startsWith(`${job.job_id}:`)
  const finished = !isUnfinishedCnicChange(job)
  return (
    <button className="button secondary small" type="button" aria-disabled={working || undefined} onClick={() => run('retry')}>
      <Icon name="refresh" /> {changes.busy === `${job.job_id}:retry` ? 'Trying…' : finished ? 'Try these punches again' : 'Try again now'}
    </button>
  )
}

function WaitingReason({ job, changes, run }: { job: CnicChangeJob; changes: CnicChanges; run: RunAction }) {
  if (!job.waiting) return null
  const next = nextTryWords(job.waiting.next_try_at)
  // The reason is not said twice: a change on hold already opens its detail line with it.
  const said = Boolean(job.waiting.text && (job.detail_text || '').startsWith(job.waiting.text))
  const reason = said ? '' : job.waiting.text || 'Waiting for Oracle.'
  if (!reason && !next && !job.can.retry) return null
  return (
    <div className="cnic-change-waiting">
      <Icon name="clock" />
      <span>
        {reason}
        {next && <small>{reason ? ' ' : ''}{next}</small>}
      </span>
      {job.can.retry && <RetryButton job={job} changes={changes} run={run} />}
    </div>
  )
}

/** One button that turns from Pause into Resume and back, so the same button keeps the keyboard focus. */
function PauseResume({ job, changes, run }: { job: CnicChangeJob; changes: CnicChanges; run: RunAction }) {
  const action: JobAction | null = job.can.resume ? 'resume' : job.can.pause ? 'pause' : null
  if (!action) return null
  const working = changes.busy.startsWith(`${job.job_id}:`)
  const sending = changes.busy === `${job.job_id}:${action}`
  const resume = action === 'resume'
  return (
    <button
      className={`button ${resume ? 'primary' : 'secondary'} small`}
      type="button"
      aria-disabled={working || undefined}
      aria-label={`${resume ? 'Resume' : 'Pause'} the change for ${personName(job)}`}
      onClick={() => run(action)}
    >
      <Icon name={resume ? 'refresh' : 'pause'} /> {resume ? (sending ? 'Resuming…' : 'Resume') : sending ? 'Pausing…' : 'Pause'}
    </button>
  )
}

/** "Try again" outside the waiting box: for a change that can be tried again without one (for example a finished change whose punches may now work). */
const offersRetry = (job: CnicChangeJob) => job.can.retry && !(isUnfinishedCnicChange(job) && job.waiting)

function ActionFailure({ job, changes }: { job: CnicChangeJob; changes: CnicChanges }) {
  if (changes.failure?.jobId !== job.job_id) return null
  return <p className="message pattern-blocked cnic-change-failure" role="alert"><Icon name="alert" /><span>{changes.failure.text}</span></p>
}

/** Whose Past CNICs window is open. */
export type PastCnicsPerson = {
  connectorId: string
  deviceName: string
  user: { user_key: string; user_id: string; display_name: string; cnic_masked: string | null }
}

/**
 * Asks for Past CNICs of the person of a finished change after which Oracle
 * still has punches under the old CNIC. The page keeps the window: this card
 * can be replaced by a newer one while somebody types in it.
 */
function PastCnicsButton({ job, onPastCnics }: { job: CnicChangeJob; onPastCnics: (person: PastCnicsPerson) => void }) {
  if (!leftInOracle(job) || !job.connector_id || !job.user.user_key) return null
  const name = personName(job)
  return (
    <button
      className="button secondary small"
      type="button"
      aria-label={`Past CNICs of ${name}`}
      onClick={() => onPastCnics({ connectorId: job.connector_id, deviceName: job.device_name, user: { ...job.user, display_name: name, cnic_masked: job.new_cnic_masked } })}
    >
      Past CNICs…
    </button>
  )
}

/** What HR still has to do. HR is asked while the change runs, so a finished change names the day of the answer. */
function HrNotes({ job }: { job: CnicChangeJob }) {
  const note = hrNote(job)
  return (
    <>
      {note && <div className="message pattern-waiting cnic-change-note" role="note"><Icon name="alert" /><span>{note}</span></div>}
      {job.oracle.new_cnic_in_hr === false && (
        <div className="message pattern-waiting cnic-change-note" role="note">
          <Icon name="alert" />
          <span>{job.finished_at && !isUnfinishedCnicChange(job)
            ? `On ${formatDay(job.finished_at)} HR did not have the new CNIC. The corrected punches wait in Oracle until HR adds it.`
            : 'HR does not have the new CNIC yet. The corrected punches wait in Oracle until HR adds this CNIC.'}</span>
        </div>
      )}
    </>
  )
}

function CnicChangeCard({
  job,
  changes,
  onOpenJob,
  onPastCnics,
  onDismiss,
}: {
  job: CnicChangeJob
  changes: CnicChanges
  onOpenJob: (jobId: string) => void
  onPastCnics: (person: PastCnicsPerson) => void
  onDismiss: () => void
}) {
  const card = useRef<HTMLElement>(null)
  const done = !isUnfinishedCnicChange(job)
  const awaiting = awaitsDecision(job)
  const name = personName(job)
  const outcome = outcomeWords(job)
  const headline = done ? outcome || statusLabel(job.status) : statusLine(job)
  // A replaced change says what became of its punches, in the dashboard's own words.
  const detail = done
    ? outcomeDetail(job)
    : job.detail_text || (awaiting
      ? 'Say whether this is still the same person, so the dashboard knows what to do with past attendance.'
      : checkedSoFar(job))
  const parts = done ? [] : countsInWords(job)
  const titleId = `cnic-change-card-${job.job_id}`
  const working = changes.busy.startsWith(`${job.job_id}:`)
  const mark = useFocusAfterAction(() => card.current, working)
  const run: RunAction = (action) => {
    if (working) return
    mark()
    void changes.act(job, action)
  }
  // A bar only where punches are, or were, really gone through: never on a
  // change that was left as it is, replaced, or had nothing to correct.
  const showBar = !awaiting && job.counts.total > 0 && (!done || wasCorrected(job))
  // The colour and icon say what the headline says: "Waiting for Oracle" while the change waits.
  const shown = shownStatus(job)
  return (
    <article ref={card} tabIndex={-1} className={`cnic-change-card ${toneClass(statusTone(shown))}`} aria-labelledby={titleId}>
      <span className="command-symbol" aria-hidden="true"><Icon name={statusIcon(shown)} /></span>
      <div className="cnic-change-card-main">
        <header className="cnic-change-card-head">
          <p className="eyebrow">{done ? 'CNIC change finished' : 'CNIC change'}</p>
          <h3 id={titleId}>{name}</h3>
          <CnicPair job={job} />
          {job.from_date && <small className="cnic-change-card-from">Only punches from {formatCalendarDay(job.from_date)}</small>}
        </header>
        {showBar && <ProgressBar job={job} label={`Past attendance corrected for ${name}`} />}
        <p className="cnic-change-status">
          <strong>{headline}</strong>
          {detail && <>{' '}<span>{detail}</span></>}
        </p>
        {parts.length > 0 && <ul className="cnic-change-counts">{parts.map((part) => <li key={part}>{part}</li>)}</ul>}
        {!done && <WaitingReason job={job} changes={changes} run={run} />}
        {hrHasWork(job) && <HrNotes job={job} />}
        <ActionFailure job={job} changes={changes} />
        {/* Read out when the status changes, not on every count. */}
        <p className="sr-only" role="status" aria-live="polite">{`${name}: ${headline}`}</p>
      </div>
      <div className="cnic-change-card-actions">
        {awaiting && <button className="button primary small" type="button" onClick={() => onOpenJob(job.job_id)}>Review and decide</button>}
        {!done && <PauseResume job={job} changes={changes} run={run} />}
        {done && job.counts.attention > 0 && (
          <button className="button secondary small" type="button" onClick={() => onOpenJob(job.job_id)}>
            See the {job.counts.attention === 1 ? 'punch' : `${formatCount(job.counts.attention)} punches`}
          </button>
        )}
        {offersRetry(job) && <RetryButton job={job} changes={changes} run={run} />}
        <PastCnicsButton job={job} onPastCnics={onPastCnics} />
        {done && (
          <button className="icon-button" type="button" aria-label={`Dismiss the finished change for ${name}`} title="Dismiss" onClick={onDismiss}>
            <Icon name="x" />
          </button>
        )}
      </div>
    </article>
  )
}

// Which changes get their own card when there are more than fit: the ones
// being corrected or held up first, then the ones waiting to start.
const cardRank = (job: CnicChangeJob) => (job.status === 'QUEUED' ? 1 : 0)

/**
 * The cards above the directory, kept short so the directory stays in reach:
 * a card for each change that is being worked on (up to three in all), one
 * shared card when more than two changes wait for a decision, and the change
 * that just finished. What does not fit is one click away in the section.
 */
export function CnicChangeProgress({
  changes,
  onOpenJob,
  onOpenList,
  onPastCnics,
}: {
  changes: CnicChanges
  onOpenJob: (jobId: string) => void
  /** Opens the CNIC changes section on one of its filters. */
  onOpenList: (filter: CnicChangeListState) => void
  /** Opens Past CNICs for this person. */
  onPastCnics: (person: PastCnicsPerson) => void
}) {
  const region = useRef<HTMLElement>(null)
  const { cards, cardsMore, decisionMore, finished, focusToken } = changes
  useEffect(() => {
    const node = region.current
    if (!focusToken || !node) return
    if (typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
    node.focus({ preventScroll: true })
  }, [focusToken])

  const stack = useMemo(() => {
    const decisions = cards.filter(awaitsDecision)
    const working = cards.filter((job) => !awaitsDecision(job))
    const folded = decisions.length > MAX_DECISION_CARDS
    const room = Math.max(0, CNIC_CHANGE_MAX_CARDS - (folded ? 1 : decisions.length))
    const picked = new Set([...working]
      .sort((left, right) => cardRank(left) - cardRank(right) || createdTime(right) - createdTime(left))
      .slice(0, room)
      .map((job) => job.job_id))
    return {
      decisions: folded ? [] : decisions,
      foldedCount: folded ? decisions.length : 0,
      // Shown newest first, whatever their state, so a card does not move when it is paused.
      working: working.filter((job) => picked.has(job.job_id)),
      hidden: working.length - picked.size,
    }
  }, [cards])
  const justFinished = finished && !cards.some((job) => job.job_id === finished.job_id) ? finished : null
  if (!cards.length && !justFinished) return null
  // The dismissed card goes away: the keyboard stays with the cards that remain.
  const dismiss = () => {
    region.current?.focus({ preventScroll: true })
    changes.dismissFinished()
  }

  return (
    <section ref={region} tabIndex={-1} className="cnic-change-cards" aria-label="CNIC changes in progress">
      {changes.reconnecting && (
        <p className="cnic-change-reconnecting" role="status"><Icon name="refresh" /><span>Reconnecting… last known progress shown.</span></p>
      )}
      {stack.foldedCount > 0 && (
        <article className="cnic-change-card pattern-waiting" aria-labelledby="cnic-change-card-decisions">
          <span className="command-symbol" aria-hidden="true"><Icon name="alert" /></span>
          <div className="cnic-change-card-main">
            <header className="cnic-change-card-head">
              <p className="eyebrow">CNIC changes</p>
              <h3 id="cnic-change-card-decisions">
                {decisionMore ? 'More than ' : ''}{formatCount(stack.foldedCount)} CNIC changes on this machine need your decision
              </h3>
            </header>
            <p className="cnic-change-status">
              <span>These CNICs were changed on the machine, or in the dashboard without a choice for past attendance. For each one, say whether it is still the same person. Past attendance stays as it is until you decide.</span>
            </p>
          </div>
          <div className="cnic-change-card-actions">
            <button className="button primary small" type="button" onClick={() => onOpenList('awaiting')}>Review and decide</button>
          </div>
        </article>
      )}
      {[...stack.decisions, ...stack.working, ...(justFinished ? [justFinished] : [])].map((job) => (
        <CnicChangeCard key={job.job_id} job={job} changes={changes} onOpenJob={onOpenJob} onPastCnics={onPastCnics} onDismiss={dismiss} />
      ))}
      {stack.hidden > 0 && (
        <p className="cnic-change-more">
          <span>
            {`And ${cardsMore ? 'more than ' : ''}${formatCount(stack.hidden)} more ${stack.hidden === 1 && !cardsMore ? 'change is' : 'changes are'} not finished.`}
          </span>
          <button className="button secondary small" type="button" onClick={() => onOpenList('active')}>See all in CNIC changes</button>
        </p>
      )}
    </section>
  )
}

/** The first start date the dashboard takes (zk_add/cnic_change.py, EARLIEST_FROM_DATE). */
const EARLIEST_START_DATE = '2000-01-01'

function FromDateField({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  return (
    <div className="cnic-change-from-date">
      <label htmlFor={id}>Only punches from <span>(optional)</span></label>
      <input id={id} type="date" value={value} min={EARLIEST_START_DATE} max={pakistanToday()} aria-describedby={`${id}-hint`} onChange={(event) => onChange(event.target.value)} />
      <small id={`${id}-hint`}>Leave it empty to correct every punch. If this user ID belonged to someone else before, pick the first day this person used it. Older punches are left alone.</small>
    </div>
  )
}

/** What the decision is about: how many punches are saved under the old CNIC, from when to when, and the name on them. */
function OldCnicPunches({ job }: { job: CnicChangeJob }) {
  const { connector_id: connectorId, old_cnic_masked: oldCnic } = job
  const { user_key: userKey, display_name: name } = job.user
  const [found, setFound] = useState<PastCnicGroup | 'counting' | 'none' | 'failed'>(connectorId && userKey ? 'counting' : 'failed')
  useEffect(() => {
    if (!connectorId || !userKey) return
    const controller = new AbortController()
    listPastCnics(connectorId, userKey, controller.signal)
      .then((past) => {
        if (controller.signal.aborted) return
        // The decision is about the punches of this machine only.
        const rows = past.rows.filter((row) => row.kind === 'THIS_MACHINE')
        // A CNIC that could not be read comes with stars: then "none" would not be certain.
        const readable = [oldCnic, ...rows.map((row) => row.cnic_masked)].every((cnic) => cnicDigitsOf(cnic).length === 13)
        setFound(rows.find((row) => row.cnic_masked === oldCnic) || (readable ? 'none' : 'failed'))
      })
      .catch(() => { if (!controller.signal.aborted) setFound('failed') })
    return () => controller.abort()
  }, [connectorId, oldCnic, userKey])
  const group = typeof found === 'object' ? found : null
  const these = group?.count === 1 ? 'this punch' : 'these punches'
  return (
    <p className="cnic-change-decision-count" aria-live="polite">
      {found === 'counting' && 'Counting the punches saved under the old CNIC…'}
      {found === 'failed' && 'The punches saved under the old CNIC could not be counted just now.'}
      {found === 'none' && 'No punches are saved under the old CNIC.'}
      {group && <>
        <strong>{punchCount(group.count)}</strong> {group.count === 1 ? 'is' : 'are'} saved under the old CNIC, <span>{punchDays(group)}</span>.{' '}
        {group.other_name
          ? <>These punches carry more than one name: <strong>{group.other_name}</strong> and <strong>{group.display_name}</strong>.</>
          : !group.display_name
            ? `No name on ${these}.`
            : !name || group.display_name === name
              ? `Name on ${these}: ${group.display_name}.`
              : <>The name on {these} is <strong>{group.display_name}</strong>, not {name}.</>}
      </>}
    </p>
  )
}

function CnicChangeRow({
  job,
  open,
  onToggle,
  changes,
  onPastCnics,
  toast,
}: {
  job: CnicChangeJob
  open: boolean
  onToggle: () => void
  changes: CnicChanges
  onPastCnics: (person: PastCnicsPerson) => void
  toast: Toast
}) {
  const [items, setItems] = useState<CnicChangeAttentionItem[] | null>(null)
  const [nextItems, setNextItems] = useState<string | number | null>(null)
  const [itemsError, setItemsError] = useState('')
  // Said beside "Show more punches", not above the table.
  const [moreItemsError, setMoreItemsError] = useState('')
  const [loadingItems, setLoadingItems] = useState(false)
  const [fromDate, setFromDate] = useState('')
  const head = useRef<HTMLButtonElement>(null)
  const name = personName(job)
  const working = changes.busy.startsWith(`${job.job_id}:`)
  const unfinished = isUnfinishedCnicChange(job)
  const detailId = `cnic-change-detail-${job.job_id}`
  const { attention } = job.counts
  // Read the punches again when the change moves on or another one needs a look.
  const stamp = `${job.status}:${attention}`
  // After a decision its box closes: the keyboard goes back to the row's own button.
  const mark = useFocusAfterAction(() => head.current, working)
  const run: RunAction = (action) => {
    if (working) return
    mark()
    void changes.act(job, action)
  }

  useEffect(() => {
    if (!open || !attention) return
    setItemsError('')
    let stopped = false
    fetchCnicChange(job.job_id)
      .then((detail) => {
        if (stopped) return
        setItems(detail.items)
        setNextItems(detail.next_cursor)
        setItemsError('')
        setMoreItemsError('')
      })
      .catch((error) => {
        // Closing and opening the row reads the punches again: there is no other button for it.
        if (!stopped) setItemsError(error instanceof ApiError && !error.retryable ? explainCnicChangeError(error, 'The punches that need a look could not be loaded.') : 'The punches that need a look could not be loaded. Close this change and open it again.')
      })
    return () => { stopped = true }
  }, [attention, job.job_id, open, stamp])

  const moreItems = async () => {
    if (!nextItems || loadingItems) return
    setLoadingItems(true)
    setMoreItemsError('')
    try {
      const detail = await fetchCnicChange(job.job_id, { cursor: nextItems })
      setItems((current) => [...(current || []), ...detail.items])
      setNextItems(detail.next_cursor)
    } catch (error) {
      setMoreItemsError(explainCnicChangeError(error, 'More punches could not be loaded.'))
    } finally {
      setLoadingItems(false)
    }
  }

  const decide = async (action: PastAttendanceChoice) => {
    if (working) return
    // A date typed without its year reads as empty, and empty means every punch: let the browser point at it.
    const startDate = document.getElementById(`cnic-change-from-${job.job_id}`) as HTMLInputElement | null
    if (action === 'UPDATE' && startDate && !startDate.validity.valid) {
      startDate.reportValidity()
      return
    }
    mark()
    const asked = action === 'UPDATE' ? fromDate || null : null
    const result = await changes.decide(job, action, asked)
    if (!result.ok) return
    // A repeated request is answered with the change as it already is. Say so
    // when that is not what was just asked for; never call it a success.
    const decided = result.job?.decision
    if (action === 'KEEP' && decided === 'UPDATE') {
      toast.error(`Past attendance for ${name} is already being corrected: this change was decided before. Pause the change if that is wrong.`)
      return
    }
    if (action === 'UPDATE' && decided === 'KEEP') {
      toast.error(`Past attendance for ${name} was already left as it is. If it is the same person, open Past CNICs… from this person’s row in the Directory.`)
      return
    }
    const warning = action === 'UPDATE' ? startDateWarning(result.job, asked) : ''
    if (warning) {
      toast.error(warning)
      return
    }
    toast.notice(action === 'UPDATE'
      ? `Past attendance for ${name} will be corrected. Progress shows at the top of this page.`
      : `Past attendance for ${name} is left as it is. The old punches stay with the person who had this ID before.`)
  }

  const who = job.source === 'TERMINAL' ? '' : job.created_by || ''
  // The badge and the colour say what the status line says: "Waiting for Oracle" while the change waits.
  const shown = shownStatus(job)
  const tone = statusTone(shown)
  const stats: Array<[string, number]> = [
    ['Punches', job.counts.total],
    ['Changed in Oracle', job.counts.updated],
    ['Already correct', job.counts.already],
    ['Fixed before sending', job.counts.not_sent_yet],
    ['Need a look', attention],
    // "Still to do", never "left": "left" also means "left as it is" here.
    [unfinished ? 'Still to do' : 'Not corrected', job.counts.remaining],
  ]
  // A change made in the dashboard is decided by the person who made it: say it once.
  const decidedBy = job.decided_by && job.decided_by !== who ? job.decided_by : ''
  // Times are written as on the Attendance page, seconds included.
  const facts = [
    job.created_at && `Recorded ${dateTime(job.created_at)}${who ? ` by ${who}` : ''}`,
    decidedBy && `Decided by ${decidedBy}${job.decided_at ? ` on ${formatDay(job.decided_at)}` : ''}`,
    job.from_date && `Only punches from ${formatCalendarDay(job.from_date)}`,
    job.finished_at && `Finished ${dateTime(job.finished_at)}`,
  ].filter(Boolean) as string[]

  return (
    <li id={`cnic-change-row-${job.job_id}`} className={`cnic-change-row ${open ? 'is-open' : ''}`}>
      <button ref={head} type="button" className="cnic-change-row-head" aria-expanded={open} aria-controls={detailId} onClick={onToggle}>
        <Icon name="chevron" />
        <span className="cnic-change-row-person">
          <strong>{name}</strong>
          <small>{job.user.user_id ? `User ${job.user.user_id}` : 'User ID not known'}</small>
        </span>
        <span className="cnic-change-row-cnics"><CnicPair job={job} /></span>
        <span className="cnic-change-row-origin">
          <span>{sourceLabel(job.source)}</span>
          <small>{formatWhen(job.created_at) || 'Time not known'}</small>
          {who && <small>{who}</small>}
        </span>
        <span className="cnic-change-row-state">
          <CnicChangeBadge status={shown} />
          <small>{countsSummary(job)}</small>
        </span>
      </button>
      {open && (
        <div id={detailId} className="cnic-change-row-detail" role="region" aria-label={`Details of the CNIC change for ${name}`}>
          {job.can.decide && (
            <div className="cnic-change-decision">
              <div>
                <h4>Is this still the same person?</h4>
                {/* The dashboard's own words where it sent them: they also say when "Same person"
                    finishes an earlier correction, or that an earlier one is not part of this decision. */}
                <p>{job.detail_text || `The CNIC of ${name} was changed on the machine.`} Past attendance stays as it is until you decide.</p>
                {job.user.user_key && <OldCnicPunches job={job} />}
              </div>
              <FromDateField id={`cnic-change-from-${job.job_id}`} value={fromDate} onChange={setFromDate} />
              <div className="cnic-change-decision-actions">
                <button className="button primary" type="button" aria-disabled={working || undefined} onClick={() => void decide('UPDATE')}>
                  {changes.busy.startsWith(`${job.job_id}:decision:UPDATE`) ? 'Saving…' : 'Same person: correct past attendance'}
                </button>
                <button className="button secondary" type="button" aria-disabled={working || undefined} onClick={() => void decide('KEEP')}>
                  {changes.busy.startsWith(`${job.job_id}:decision:KEEP`) ? 'Saving…' : 'Different person: leave as is'}
                </button>
              </div>
            </div>
          )}

          {!job.can.decide && (
            <div className={`cnic-change-row-progress ${toneClass(tone)}`}>
              <p className="cnic-change-status">
                <strong>{unfinished ? statusLine(job) : outcomeWords(job) || statusLabel(job.status)}</strong>
                {unfinished && <>{' '}<span>{job.detail_text || checkedSoFar(job)}</span></>}
                {!unfinished && outcomeDetail(job) && <>{' '}<span>{outcomeDetail(job)}</span></>}
              </p>
              {unfinished && !awaitsDecision(job) && job.counts.total > 0 && (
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

          {unfinished && <WaitingReason job={job} changes={changes} run={run} />}
          <ActionFailure job={job} changes={changes} />

          <HrNotes job={job} />

          {attention > 0 && (
            <div className="cnic-change-attention">
              {itemsError && <p className="message pattern-blocked cnic-change-failure" role="alert"><Icon name="alert" /><span>{itemsError}</span></p>}
              {!items && !itemsError && <p className="cnic-change-loading" role="status"><Icon name="refresh" /> Loading the punches that need a look…</p>}
              {items && items.length > 0 && (
                <div className="cnic-change-table-wrap">
                  {/* The roles are spelled out because a narrow screen lays the rows
                      out as a grid, which would otherwise drop the table meaning. */}
                  <table className="cnic-change-table" role="table" aria-labelledby={`${detailId}-punches`}>
                    <caption id={`${detailId}-punches`}>Punches that need a look.</caption>
                    <thead role="rowgroup">
                      <tr role="row"><th role="columnheader" scope="col">When</th><th role="columnheader" scope="col">Punch</th><th role="columnheader" scope="col">What happened</th></tr>
                    </thead>
                    <tbody role="rowgroup">
                      {items.map((item, index) => (
                        <tr role="row" key={`${item.event_time || ''}-${index}`}>
                          <td role="cell">{item.event_time ? dateTime(item.event_time) : 'Time not known'}</td>
                          <td role="cell">{punchLabel(item.punch)}</td>
                          <td role="cell">{attentionReason(item)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {items && !items.length && !itemsError && <p className="cnic-change-loading">The punches that needed a look are no longer listed.</p>}
              {moreItemsError && <p className="message pattern-blocked cnic-change-failure" role="alert"><Icon name="alert" /><span>{moreItemsError}</span></p>}
              {nextItems && <button className="button secondary small" type="button" disabled={loadingItems} onClick={() => void moreItems()}>{loadingItems ? 'Loading…' : 'Show more punches'}</button>}
            </div>
          )}

          <footer className="cnic-change-row-foot">
            {/* The numbers in the head are part of a button and cannot be copied; here they can. */}
            <p>Old CNIC <Cnic value={job.old_cnic_masked} unknown="not known" /> · New CNIC <Cnic value={job.new_cnic_masked} unknown="not known" />{facts.map((fact) => ` · ${fact}`)}</p>
            <div className="cnic-change-row-actions">
              <PauseResume job={job} changes={changes} run={run} />
              {offersRetry(job) && <RetryButton job={job} changes={changes} run={run} />}
              <PastCnicsButton job={job} onPastCnics={onPastCnics} />
            </div>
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
  // Everything that has not reached its end: also waiting for a decision, or paused.
  { id: 'active', label: 'Not finished' },
]
const emptyWords: Record<CnicChangeListState, string> = {
  all: 'When a person’s CNIC is changed on this machine, the correction of their past attendance shows here.',
  awaiting: 'No change is waiting for your decision.',
  attention: 'No change has punches that need a look.',
  active: 'Every change on this machine is finished.',
}

/** What a progress card asks the section to show: one change, or one of its filters. */
export type CnicChangeFocus = { jobId?: string; filter?: CnicChangeListState; token: number }

// At most this many other machines are named in one line.
const ELSEWHERE_MAX = 6

/** The other machines where a change waits for a decision. The list of this section is about one machine only. */
function WaitingElsewhere({ connectorId, devices, waiting, onSelectDevice }: {
  connectorId: string
  devices: Device[]
  /** Changes that wait for a decision on all machines, this one included. */
  waiting: number
  onSelectDevice: (connectorId: string) => void
}) {
  const [found, setFound] = useState<{ jobs: CnicChangeJob[]; more: boolean }>({ jobs: [], more: false })
  useEffect(() => {
    if (!waiting) return
    const controller = new AbortController()
    listCnicChanges({ state: 'awaiting', limit: 100, signal: controller.signal })
      .then((list) => setFound({ jobs: list.rows, more: Boolean(list.next_cursor) }))
      // Only a pointer to other machines: the list of this machine does not need it.
      .catch(() => undefined)
    return () => controller.abort()
  }, [waiting])
  // Both ESPs of a machine show the same changes, so each change counts for the main device.
  // Only machines that can be opened here: a removed machine is not in `devices`.
  const mainIds = new Map(devices.map((device) => [device.connector_id, primaryOf(device, devices)?.connector_id || device.connector_id]))
  const here = mainIds.get(connectorId) || connectorId
  const machines = devices
    .filter((device) => device.connector_id !== here)
    .map((device) => ({ device, count: found.jobs.filter((job) => mainIds.get(job.connector_id) === device.connector_id).length }))
    .filter((item) => item.count > 0)
    .sort((left, right) => right.count - left.count)
  if (!waiting || !machines.length) return null
  return (
    <p className="cnic-change-elsewhere">
      <Icon name="server" />
      <span>Waiting for a decision on other machines: {machines.slice(0, ELSEWHERE_MAX).map(({ device, count }, index) => (
        <span key={device.connector_id}>{index > 0 && ', '}<button className="text-button" type="button" onClick={() => onSelectDevice(device.connector_id)}>{device.display_name || device.zone_id} ({formatCount(count)})</button></span>
      ))}{machines.length > ELSEWHERE_MAX || found.more ? ' and more' : ''}.</span>
    </p>
  )
}

/** The "CNIC changes" section: every change on this machine, newest first. */
export function CnicChangesSection({
  connectorId,
  devices,
  onSelectDevice,
  changes,
  focus,
  onFocusApplied,
  onPastCnics,
  toast,
}: {
  connectorId: string
  /** The machines that can be opened here, for the line about the other machines. */
  devices?: Device[]
  onSelectDevice?: (connectorId: string) => void
  changes: CnicChanges
  /** A change to open and scroll to, or a filter to show (from a progress card). */
  focus: CnicChangeFocus | null
  /** The section has taken the request over; the caller forgets it, so it is not applied a second time. */
  onFocusApplied?: () => void
  /** Opens Past CNICs for this person. */
  onPastCnics: (person: PastCnicsPerson) => void
  toast: Toast
}) {
  const [filter, setFilter] = useState<CnicChangeListState>(() => (focus && !focus.jobId && focus.filter) || 'all')
  const [rows, setRows] = useState<CnicChangeJob[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string | number | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  // Said beside "Load older changes", not at the top of the list.
  const [moreError, setMoreError] = useState('')
  // "Refresh" was pressed and the list has not been read again yet.
  const [refreshing, setRefreshing] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(focus?.jobId ? [focus.jobId] : []))
  const [pinned, setPinned] = useState<CnicChangeJob | null>(null)
  // The change a card pointed to, until its row is on screen and has the keyboard focus.
  const [target, setTarget] = useState<string | null>(null)
  const request = useRef(0)
  const moreRequest = useRef(0)
  const loaded = useRef(0)
  const applied = useRef(0)
  const filterRef = useRef(filter)
  filterRef.current = filter
  const { version } = changes
  const versionRef = useRef(version)
  versionRef.current = version
  // The list version the pinned change was last read at.
  const pinnedVersion = useRef(version)

  useEffect(() => {
    const current = ++request.current
    const read = async () => {
      const list = await listCnicChanges({ connectorId, state: filter, limit: Math.min(100, Math.max(LIST_PAGE, loaded.current)) })
      // One answer holds at most 100 changes: read on until the list is as long as it was.
      while (list.next_cursor && list.rows.length < loaded.current && current === request.current) {
        const older = await listCnicChanges({ connectorId, state: filter, limit: Math.min(100, loaded.current - list.rows.length), cursor: list.next_cursor })
        list.rows.push(...older.rows)
        list.next_cursor = older.next_cursor
      }
      return list
    }
    read()
      .then((list) => {
        if (current !== request.current) return
        loaded.current = list.rows.length
        setRows(list.rows)
        setNextCursor(list.next_cursor)
        setError('')
        setMoreError('')
      })
      .catch((reason) => {
        if (current === request.current) setError(explainCnicChangeError(reason, 'The CNIC changes could not be loaded.'))
      })
      .finally(() => { if (current === request.current) setRefreshing(false) })
    return () => { ++request.current }
  }, [connectorId, filter, version])

  const showFilter = useCallback((next: CnicChangeListState) => {
    if (next === filterRef.current) return
    loaded.current = 0
    moreRequest.current += 1
    setRows(null)
    setNextCursor(null)
    setLoadingMore(false)
    setError('')
    setMoreError('')
    setFilter(next)
  }, [])
  const pickFilter = (next: CnicChangeListState) => {
    // The operator chose a list: stop looking for the change a card pointed to.
    setTarget(null)
    showFilter(next)
  }

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return
    // The answer belongs to the list as it is now. If the filter, the machine
    // or the first page changes before it arrives, it is dropped.
    const current = request.current
    const mine = ++moreRequest.current
    // A refresh that comes in between then reads these older changes too.
    loaded.current = (rows?.length || 0) + LIST_PAGE
    setLoadingMore(true)
    setMoreError('')
    try {
      const list = await listCnicChanges({ connectorId, state: filter, limit: LIST_PAGE, cursor: nextCursor })
      if (current !== request.current) return
      setRows((existing) => {
        const known = new Set((existing || []).map((job) => job.job_id))
        const merged = [...(existing || []), ...list.rows.filter((job) => !known.has(job.job_id))]
        loaded.current = merged.length
        return merged
      })
      setNextCursor(list.next_cursor)
    } catch (reason) {
      if (current === request.current) setMoreError(explainCnicChangeError(reason, 'More changes could not be loaded.'))
    } finally {
      if (mine === moreRequest.current) setLoadingMore(false)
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

  // From a progress card: show the wanted list, and for one change open its row.
  const focusToken = focus?.token || 0
  const focusJobId = focus?.jobId
  const focusFilter = focus?.filter
  useEffect(() => {
    if (!focusToken || applied.current === focusToken) return
    applied.current = focusToken
    if (focusJobId) {
      setExpanded((current) => new Set(current).add(focusJobId))
      setTarget(focusJobId)
    } else {
      setTarget(null)
    }
    showFilter(focusJobId ? 'all' : focusFilter || 'all')
    onFocusApplied?.()
  }, [focusFilter, focusJobId, focusToken, onFocusApplied, showFilter])

  // A change older than the loaded page is read by itself and shown first.
  useEffect(() => {
    if (!target || !rows || filter !== 'all') return
    if (rows.some((job) => job.job_id === target) || pinned?.job_id === target) return
    const known = live.get(target)
    if (known) {
      pinnedVersion.current = versionRef.current
      setPinned(known)
      return
    }
    let stopped = false
    fetchCnicChange(target)
      .then((detail) => {
        if (stopped) return
        pinnedVersion.current = versionRef.current
        setPinned(detail.job)
      })
      .catch(() => { if (!stopped) setTarget(null) })
    return () => { stopped = true }
  }, [filter, live, pinned, rows, target])

  // The pinned change is kept as fresh as the rest: it takes the copy the
  // cards hold while they have one, and is read again when the list moves on.
  const pinnedId = pinned?.job_id
  const pinnedLive = pinnedId ? live.get(pinnedId) : undefined
  useEffect(() => {
    if (!pinnedLive) return
    pinnedVersion.current = versionRef.current
    setPinned((current) => (current && current.job_id === pinnedLive.job_id && current !== pinnedLive ? pinnedLive : current))
  }, [pinnedLive])
  useEffect(() => {
    if (!pinnedId || pinnedLive || pinnedVersion.current === version) return
    let stopped = false
    fetchCnicChange(pinnedId)
      .then((detail) => {
        if (stopped) return
        pinnedVersion.current = version
        setPinned((current) => (current?.job_id === pinnedId ? detail.job : current))
      })
      .catch(() => undefined)
    return () => { stopped = true }
  }, [pinnedId, pinnedLive, version])

  // Once the row is there it gets the keyboard focus, one time.
  useEffect(() => {
    if (!target) return
    const row = document.getElementById(`cnic-change-row-${target}`)
    if (!row) return
    if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
    row.querySelector<HTMLButtonElement>('.cnic-change-row-head')?.focus({ preventScroll: true })
    setTarget(null)
  }, [shown, target])

  // An answered change can leave the list with the keyboard on it. The row that
  // took its place gets the keyboard, or the heading when the list is empty.
  const heading = useRef<HTMLHeadingElement>(null)
  const focusedRow = useRef(-1)
  useEffect(() => {
    const at = focusedRow.current
    if (at < 0 || (document.activeElement && document.activeElement !== document.body)) return
    focusedRow.current = -1
    const heads = document.querySelectorAll<HTMLElement>('.cnic-change-list .cnic-change-row-head')
    ;(heads[Math.min(at, heads.length - 1)] || heading.current)?.focus({ preventScroll: true })
  }, [shown])

  // The dashboard's own reason when it gave one; "switched off" when that is why.
  const oracleWords = oracleNotReadyWords(changes.summary)

  // It ends when the list itself was read again: that read starts after the one for the cards.
  const refresh = () => {
    setRefreshing(true)
    void changes.refresh()
  }
  // On a phone the four filters are wider than the screen: the chosen one is brought into view.
  const filters = useShownTab(filter)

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
          <h2 ref={heading} tabIndex={-1}>CNIC changes</h2>
          <p>When a person’s CNIC is changed, the punches saved under the old CNIC are corrected in the dashboard and in Oracle.</p>
        </div>
        <button className="button secondary" type="button" aria-busy={refreshing || undefined} onClick={refresh}><Icon name="refresh" /> Refresh</button>
      </header>
      {oracleWords && <OracleNotReadyBanner text={oracleWords} />}
      <div className="cnic-change-section-tools">
        <div ref={filters} className="segmented-control" role="group" aria-label="Show changes">
          {listFilters.map((item) => (
            <button key={item.id} type="button" aria-pressed={filter === item.id} className={filter === item.id ? 'active' : ''} onClick={() => pickFilter(item.id)}>{item.label}</button>
          ))}
        </div>
        {rows && <small aria-live="polite">{!shown.length ? '' : refreshing ? 'Refreshing…' : `${formatCount(shown.length)} shown, newest first`}</small>}
      </div>
      {devices && onSelectDevice && <WaitingElsewhere connectorId={connectorId} devices={devices} waiting={changes.summary?.counts.awaiting ?? 0} onSelectDevice={onSelectDevice} />}
      {error && (
        <div className="message pattern-blocked operational-error" role="alert">
          <Icon name="alert" /><span>{rows ? `Showing the last loaded list. ${error}` : error}</span>
          <button className="button secondary" type="button" onClick={refresh}>Try again</button>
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
        <ul
          className="cnic-change-list"
          onFocus={(event) => { focusedRow.current = [...event.currentTarget.children].findIndex((row) => row.contains(event.target)) }}
          onBlur={() => { focusedRow.current = -1 }}
        >
          {shown.map((job) => (
            <CnicChangeRow key={job.job_id} job={job} open={expanded.has(job.job_id)} onToggle={() => toggle(job.job_id)} changes={changes} onPastCnics={onPastCnics} toast={toast} />
          ))}
        </ul>
      )}
      {nextCursor && rows && (
        <div className="load-more">
          {moreError && <p className="message pattern-blocked cnic-change-failure" role="alert"><Icon name="alert" /><span>{moreError}</span></p>}
          <button className="button secondary" type="button" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? 'Loading more…' : 'Load older changes'}</button>
        </div>
      )}
    </section>
  )
}

const alsoChangeThere = (group: PastCnicGroup, onThisMachine: boolean) =>
  `Also change the CNIC ${onThisMachine ? `of user ID ${group.user_id} on this machine` : 'on that machine'}, or new punches there will use the old one.`

/** The groups of a list: this machine's first, then those of the other machines (and of other user IDs here) under their own title. */
function PastCnicGroups({ groups, onThisMachine, choose, buttons }: {
  groups: PastCnicGroup[]
  /** True for punches made on this machine under another user ID. */
  onThisMachine: (group: PastCnicGroup) => boolean
  choose: (group: PastCnicGroup) => void
  /** The button of each group, so the keyboard can go back to it. */
  buttons: Map<string, HTMLButtonElement>
}) {
  const list = (rows: PastCnicGroup[], label: string) => (
    <ul className="cnic-change-past-list" aria-label={label}>
      {rows.map((group, index) => {
        const cnic = formatCnic(group.cnic_masked)
        const place = punchPlace(group)
        // Neither the dashboard nor Oracle has a punch under this CNIC.
        const nothing = !group.count && group.oracle_rows === 0
        const action = group.count ? 'Correct these punches' : 'Check in Oracle'
        return (
          <li key={group.group_token || index} className="cnic-change-past-item">
            <div>
              <Cnic value={group.cnic_masked} spoken="CNIC" unknown="CNIC not known" />
              <strong>{group.count ? punchCount(group.count) : 'No punches known in the dashboard'}</strong>
              {group.released > 0 && <small>{formatCount(group.released)} of them {group.released === 1 ? 'was' : 'were'} held first and released later</small>}
              {group.count > 0 && <small>{punchDays(group)}</small>}
              {place && <small>{place}</small>}
              {group.count > 0 && <small>{punchNames(group)}</small>}
              {/* Never beside a reason that stops it: the CNIC there may be somebody else's. */}
              {group.also_change_there && !group.blocked && <p className="cnic-change-fact"><Icon name="info" /><span>{alsoChangeThere(group, onThisMachine(group))}</span></p>}
              {group.blocked && <p className="cnic-change-fact"><Icon name="alert" /><span>{blockedWords(group.blocked)}</span></p>}
            </div>
            {!group.blocked && !nothing && (
              <button
                ref={(node) => {
                  if (node) buttons.set(group.group_token, node)
                  else buttons.delete(group.group_token)
                }}
                className="button secondary small"
                type="button"
                aria-label={`${action}: ${group.count ? `${punchCount(group.count)} ` : ''}under ${cnic ? `CNIC ${cnic}` : 'an older CNIC'}${group.kind === 'OTHER_MACHINE' && place ? `, ${place}` : ''}`}
                onClick={() => choose(group)}
              >
                {action}
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
  const here = groups.filter((group) => group.kind === 'THIS_MACHINE')
  const others = groups.filter((group) => group.kind === 'OTHER_MACHINE')
  const title = others.some(onThisMachine) ? 'Other user IDs and machines' : 'Other machines'
  return (
    <>
      {here.length > 0 && list(here, 'This machine')}
      {others.length > 0 && <>
        <h3 className="cnic-change-past-title">{title}</h3>
        {list(others, title)}
      </>}
    </>
  )
}

/**
 * Older CNICs that are still on a person's punches, on this machine and on
 * others, and a search for one that is not listed. Picking a group, then
 * confirming, starts a change by hand that moves those punches to the
 * person's current CNIC.
 */
export function PastCnicsDialog({
  connectorId,
  deviceName,
  serial,
  user,
  onClose,
  onStarted,
}: PastCnicsPerson & {
  /** The serial of this machine, for a list that has no row of its own for it. */
  serial?: string | null
  onClose: () => void
  /**
   * The change was started; `job` is null when the answer did not carry it.
   * `warning` is set when the change runs with another start date than the
   * one asked for: show it in place of the usual success words.
   */
  onStarted: (job: CnicChangeJob | null, warning: string) => void
}) {
  const [list, setList] = useState<PastCnicList | null>(null)
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [chosen, setChosen] = useState<PastCnicGroup | null>(null)
  const [fromDate, setFromDate] = useState('')
  // "I checked: this is the same person" is ticked for the chosen group.
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [typed, setTyped] = useState('')
  // What is known about the typed CNIC. Typing on forgets it: an answer never shows for another CNIC.
  const [lookup, setLookup] = useState<{ busy: boolean; list: PastCnicList | null; error: string } | null>(null)
  const lookupRequest = useRef<AbortController | null>(null)
  useEffect(() => () => lookupRequest.current?.abort(), [])
  // The answer appears at the end of the window, often behind its button bar: bring it into view.
  const lookupAnswer = useRef<HTMLDivElement>(null)
  const lookupList = lookup?.list
  useEffect(() => { if (lookupList) lookupAnswer.current?.scrollIntoView?.({ block: 'center' }) }, [lookupList])
  const key = useRef(idempotency('cnic-change-manual'))
  const groupButtons = useRef(new Map<string, HTMLButtonElement>())
  const cameFrom = useRef<string | null>(null)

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

  // Each step puts the keyboard where the operator goes on: on the start date
  // of the confirm step, and back on the button that was pressed after "Back".
  useEffect(() => {
    if (chosen) {
      cameFrom.current = chosen.group_token
      document.getElementById('past-cnics-from')?.focus()
    } else if (cameFrom.current) {
      groupButtons.current.get(cameFrom.current)?.focus()
      cameFrom.current = null
    }
  }, [chosen])

  const currentCnic = list?.current_cnic_masked || user.cnic_masked || ''
  const choose = (group: PastCnicGroup | null) => {
    setChosen(group)
    setFromDate('')
    setChecked(false)
    setError('')
    // Another group, or another look at the same one, is a new request.
    key.current = idempotency('cnic-change-manual')
  }
  const changeDate = (value: string) => {
    setFromDate(value)
    // Another start date is another request too. With the old key, a retry
    // after a lost answer would be taken for the earlier request and its date.
    key.current = idempotency('cnic-change-manual')
  }

  const type = (value: string) => {
    lookupRequest.current?.abort()
    setTyped(typedCnicDigits(value))
    setLookup(null)
  }
  const look = (event: FormEvent) => {
    event.preventDefault()
    if (lookup?.busy) return
    if (typed.length !== 13) {
      setLookup({ busy: false, list: null, error: cnicTooLong(typed) || 'Type all 13 digits of the CNIC.' })
      document.getElementById('past-cnics-lookup')?.focus()
      return
    }
    const controller = new AbortController()
    lookupRequest.current = controller
    setLookup({ busy: true, list: null, error: '' })
    lookUpPastCnic(connectorId, user.user_key, typed, controller.signal)
      .then((found) => { if (!controller.signal.aborted) setLookup({ busy: false, list: found, error: '' }) })
      .catch((reason) => {
        if (!controller.signal.aborted) setLookup({ busy: false, list: null, error: explainCnicChangeError(reason, 'This CNIC could not be looked for. Try again.') })
      })
  }

  const unconfirmed = Boolean(chosen?.confirm && !checked)
  const start = async (event: FormEvent) => {
    event.preventDefault()
    if (!chosen || busy || unconfirmed) return
    const asked = fromDate || null
    setBusy(true)
    setError('')
    try {
      const job = await startManualCnicChange(connectorId, user.user_key, {
        group_token: chosen.group_token, from_date: asked, idempotency_key: key.current,
        ...(chosen.confirm && { confirmed_same_person: true }),
      })
      setBusy(false)
      onStarted(job, startDateWarning(job, asked))
      return
    } catch (reason) {
      // A lost connection keeps the key, so trying again cannot start two changes.
      if (reason instanceof ApiError && !reason.retryable) key.current = idempotency('cnic-change-manual')
      setError(explainCnicChangeError(reason, 'The change could not be started. Try again.'))
    }
    setBusy(false)
  }

  // With a start date the number of punches is not known here, so the date is named instead.
  const fromDay = formatCalendarDay(fromDate)
  const what = !chosen ? '' : fromDay ? `punches from ${fromDay}` : chosen.count ? punchCount(chosen.count) : 'the punches in Oracle'
  const thisSerial = [...(list?.rows || []), ...(lookupList?.rows || [])].find((group) => group.kind === 'THIS_MACHINE')?.machine?.serial || serial
  const onThisMachine = (group: PastCnicGroup) => group.kind === 'OTHER_MACHINE' && Boolean(thisSerial) && group.machine?.serial === thisSerial
  const chosenMachine = chosen?.kind !== 'OTHER_MACHINE' ? 'this machine'
    : onThisMachine(chosen) ? `this machine under user ID ${chosen.user_id}` : 'that machine'
  const single = Boolean(chosen && chosen.count === 1 && !fromDay)
  const title = chosen ? `Correct ${what}?` : `Past CNICs of ${user.display_name}`

  return (
    <Dialog
      titleId="past-cnics-title"
      title={title}
      description={chosen
        ? `${user.display_name} · User ${user.user_id} on ${deviceName}`
        : 'Older CNICs that are still on this person’s punches.'}
      onClose={() => { if (!busy) onClose() }}
      className="cnic-change-dialog"
    >
      {/* Says the step out loud when the dialog turns into the confirm question. */}
      <p className="sr-only" role="status" aria-live="polite">{chosen ? title : ''}</p>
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
              <p>The dashboard knows no punch of this person under an older CNIC. If there is one, look for it below.</p>
            </div>
          )}
          {list && list.rows.length > 0 && <PastCnicGroups groups={list.rows} onThisMachine={onThisMachine} choose={choose} buttons={groupButtons.current} />}
          {/* Below the list, and only once that is there, so the field does not move under the hand. */}
          {list && (
            <form className="cnic-change-lookup" noValidate onSubmit={look}>
              <label htmlFor="past-cnics-lookup">Look for another CNIC</label>
              <div>
                <input id="past-cnics-lookup" inputMode="numeric" autoComplete="off" placeholder="13 digits" value={typed} aria-invalid={Boolean(cnicTooLong(typed)) || undefined} aria-describedby="past-cnics-lookup-hint" onChange={(event) => type(event.target.value)} />
                <button className="button secondary" type="submit" aria-disabled={lookup?.busy || undefined}>{lookup?.busy ? 'Looking…' : 'Look'}</button>
              </div>
              <small id="past-cnics-lookup-hint">{cnicTooLong(typed) || 'An older CNIC of this person that is not listed above. The dashboard looks on every machine and in Oracle.'}</small>
            </form>
          )}
          {lookup?.error && <div className="message pattern-blocked cnic-change-failure" role="alert"><Icon name="alert" /><span>{lookup.error}</span></div>}
          <div ref={lookupAnswer} className="cnic-change-lookup-answer" aria-live="polite">
            {lookupList && <p className="cnic-change-past-count">{oracleRowsWords(lookupList.rows.find((row) => row.oracle_rows !== null)?.oracle_rows ?? null)}{!lookupList.rows.length && ' The dashboard knows no punch under it.'}</p>}
          </div>
          {lookupList && <PastCnicGroups groups={lookupList.rows} onThisMachine={onThisMachine} choose={choose} buttons={groupButtons.current} />}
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
                <li>
                  {chosen.count ? <>{fromDay ? `The punches from ${fromDay}` : `The ${punchCount(chosen.count)}`} saved under</> : <>Oracle is asked about every punch of this person on {chosenMachine}{fromDay && ` from ${fromDay}`}. The ones it has under</>} {formatCnic(chosen.cnic_masked) && 'CNIC '}<Cnic value={chosen.cnic_masked} unknown="the older CNIC" /> {single ? 'moves' : 'move'} to this person’s current CNIC{currentCnic && <>{' '}<Cnic value={currentCnic} unknown="" /></>}, in the dashboard and in Oracle.{fromDay ? ' Older punches are left alone.' : ''}
                </li>
                {chosen.kind === 'OTHER_MACHINE' && punchPlace(chosen) && <li>They were made on {onThisMachine(chosen) ? `this machine under user ID ${chosen.user_id}` : `another machine: ${punchPlace(chosen)}`}. {punchNames(chosen)}.</li>}
                {chosen.asks_oracle && chosen.count > 0 && <li>Oracle is also asked about this person’s other punches on {chosenMachine}. The ones it still has under the old CNIC are corrected too.</li>}
                <li>{single
                  ? 'HR’s attendance then picks it up for the current CNIC, like a punch that arrived late.'
                  : 'HR’s attendance then picks them up for the current CNIC, like punches that arrived late.'}</li>
                <li>No punch is deleted, and no punch time is changed.</li>
              </ul>
            </div>
          </div>
          {/* The dashboard's own reason says more than the name alone. */}
          {chosen.confirm && <div className="message pattern-waiting" role="note"><Icon name="alert" /><span>{confirmReason(chosen.confirm)}</span></div>}
          {!chosen.confirm && (chosen.other_name || (chosen.display_name && chosen.display_name !== user.display_name)) && (
            <div className="message pattern-waiting" role="note">
              <Icon name="alert" />
              <span>{chosen.other_name
                ? <>These punches carry more than one name: <strong>{chosen.other_name}</strong> and <strong>{chosen.display_name}</strong>. Go on only if it is the same person, or pick a start date below.</>
                : <>The name on {chosen.count === 1 ? 'this punch' : 'these punches'} is <strong>{chosen.display_name}</strong>, not {user.display_name}. Go on only if it is the same person.</>}</span>
            </div>
          )}
          {chosen.also_change_there && <div className="message pattern-notice" role="note"><Icon name="info" /><span>{alsoChangeThere(chosen, onThisMachine(chosen))}</span></div>}
          <FromDateField id="past-cnics-from" value={fromDate} onChange={changeDate} />
          {chosen.confirm && <label className="check-field"><input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} /> I checked: this is the same person</label>}
          {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" /><span>{error}</span></div>}
          <footer className="dialog-actions">
            <button className="button secondary" type="button" disabled={busy} onClick={() => choose(null)}>Back</button>
            <button className="button primary" type="submit" disabled={busy || unconfirmed}>{busy ? 'Starting…' : `Correct ${what}`}</button>
          </footer>
        </form>
      )}
    </Dialog>
  )
}
