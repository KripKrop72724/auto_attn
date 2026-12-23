import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../api'
import { idempotency } from '../App'
import { UnknownIdentityAutoRelease } from './UnknownIdentityAutoRelease'
import { holdWords, type HoldListTarget, type HoldWordOptions } from './holdReasons'
import { useUnknownAutoReleaseStatus } from './unknownAutoRelease'

export type UnknownSyncedSummary = {
  count: number
  devices: Array<{ connector_id: string; display_name: string; zone_id: string; count: number }>
}
type QuickRun = {
  job_id: string; selected: number; ready: number; skipped: number;
  not_matching: number; skipped_by_reason: Record<string, number>;
}
type Outcome = { sent: number; skipped: number; notMatching: number; reasons: Record<string, number>; failed: string }

const root = '/api/v2/attendance-direct-ords'
// Each request is one audited run; ADD checks every punch before it is queued.
const CHUNK = 200
// While ADD's worker queues earlier runs it can answer ADD_BUSY (or a proxy a
// 502-504); the same key is sent again, and ADD returns a run it already saved.
const BUSY_RETRIES = 5
const BUSY_DELAY_MS = 3000
const retryable = (failure: unknown) => failure instanceof ApiError &&
  (failure.code === 'ADD_BUSY' || [502, 503, 504].includes(failure.status))
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds))
const punches = (value: number) => `${value.toLocaleString()} ${value === 1 ? 'punch' : 'punches'}`
/** Skipped punches by reason, in the same words as the panel; codes that read the same are one line. */
export function skippedLines(reasons: Record<string, number>, options?: HoldWordOptions) {
  const lines = new Map<string, { count: number; todo: string }>()
  for (const [code, value] of Object.entries(reasons)) {
    const words = holdWords(code, options)
    lines.set(words.title, { count: (lines.get(words.title)?.count ?? 0) + value, todo: words.todo })
  }
  return [...lines].map(([title, line]) => ({ title, ...line }))
}

/**
 * One click lists every "Held · CNIC on synced user" punch: held, no CNIC
 * saved with it, and the one synced user of its user ID has a CNIC today.
 * Releasing all of them is server-side (the automatic release switch, or its
 * one-shot "Release all now"); a manual selection is still sent from here. No
 * reason or password: ADD's direct send checks still run per punch, and
 * anything that needs a person stays held for the per-punch "Send to Oracle".
 *
 * The switch and its progress always show: they read only the worker's saved
 * counts. The heavy live filter (and its count) runs only when the operator
 * turns the filter on.
 */
export function UnknownSyncedRelease({ active, onlyThese = true, onToggle, selectedIds, clearSelection, refresh, toast, onShowPunches }: {
  active: boolean;
  /** False while another Identity choice is ticked too: the list then shows more than these punches. */
  onlyThese?: boolean;
  onToggle: () => void; selectedIds: number[]; clearSelection: () => void; refresh: () => void;
  toast?: { notice: (message: string) => void; error: (message: string) => void };
  /** A panel button asks the ledger to list the punches of one reason. */
  onShowPunches?: (target: HoldListTarget) => void;
}) {
  const [summary, setSummary] = useState<UnknownSyncedSummary | null>(null)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [error, setError] = useState('')
  // The panel below reads the same status; here it only says whether this ADD offers the "HR confirmed" release.
  const status = useUnknownAutoReleaseStatus(true).data
  const hrRelease = status?.hr_release ?? true
  const countedAt = status?.backlog.counted_at ?? ''
  // Counts can overlap: a slow older answer never replaces a newer one.
  const asked = useRef(0)
  const answered = useRef(0)
  const load = useCallback(async () => {
    const turn = ++asked.current
    const isNewest = () => { if (turn < answered.current) return false; answered.current = turn; return true }
    try {
      const value = await api<UnknownSyncedSummary>(`${root}/unknown-synced`)
      if (!isNewest()) return
      setSummary({ count: typeof value.count === 'number' ? value.count : 0, devices: Array.isArray(value.devices) ? value.devices : [] })
      setError('')
    } catch (failure) { if (isNewest()) setError(failure instanceof Error ? failure.message : 'ADD could not count these punches.') }
  }, [])
  // Counted when the operator asks: the count is too heavy for every ledger view.
  useEffect(() => { setError(''); if (active) void load() }, [active, load])
  // ADD counts these punches again about every minute for the panel below: count here again when that number is new.
  const seenCount = useRef('')
  useEffect(() => {
    const before = seenCount.current
    seenCount.current = countedAt
    if (active && before && countedAt !== before) void load()
  }, [active, countedAt, load])

  const release = async (ids: number[]) => {
    if (!ids.length || progress) return
    const result: Outcome = { sent: 0, skipped: 0, notMatching: 0, reasons: {}, failed: '' }
    setOutcome(null); setError(''); setProgress({ done: 0, total: ids.length })
    for (let start = 0; start < ids.length; start += CHUNK) {
      const chunk = ids.slice(start, start + CHUNK)
      const key = idempotency('quick-release')
      const send = async (attempt: number): Promise<QuickRun> => {
        try {
          return await api<QuickRun>(`${root}/quick-release`, {
            method: 'POST', body: JSON.stringify({ event_ids: chunk, idempotency_key: key }),
          })
        } catch (failure) {
          if (attempt >= BUSY_RETRIES || !retryable(failure)) throw failure
          await pause(BUSY_DELAY_MS)
          return send(attempt + 1)
        }
      }
      try {
        const run = await send(1)
        result.sent += run.ready
        result.skipped += run.skipped
        result.notMatching += run.not_matching
        Object.entries(run.skipped_by_reason || {}).forEach(([code, count]) => { result.reasons[code] = (result.reasons[code] || 0) + count })
      } catch (failure) {
        // A chunk whose punches were all released meanwhile is not a failure.
        if (failure instanceof ApiError && failure.code === 'NOTHING_TO_RELEASE') result.notMatching += chunk.length
        else { result.failed = failure instanceof Error ? failure.message : 'ADD could not save this release.'; break }
      }
      setProgress({ done: Math.min(ids.length, start + chunk.length), total: ids.length })
    }
    const left = result.skipped + result.notMatching
    if (result.failed) toast?.error(`Stopped: ${result.failed.replace(/\.?$/, '.')} ${punches(result.sent)} sent before this stay queued.`)
    else toast?.notice(`${punches(result.sent)} queued for Oracle${left ? `, ${left.toLocaleString()} not sent` : ''}. Details are below “Automatic release to Oracle”.`)
    setProgress(null); setOutcome(result); clearSelection(); refresh(); void load()
  }

  const count = summary?.count ?? 0
  return <section className={`attendance-unknown-synced ${active ? 'is-active' : ''}`} aria-label="Held punches with a CNIC on the synced user">
    <div className="attendance-unknown-synced-bar">
      <button className={`button ${active ? 'primary' : 'secondary'}`} type="button" aria-pressed={active} title={active ? 'Includes punches that wait for a person. The panel below counts those separately.' : undefined} onClick={onToggle}>
        Held · CNIC on synced user{active && <span className="attendance-unknown-synced-count">{summary ? count.toLocaleString() : error ? 'not counted' : '…'}</span>}
      </button>
      {active && onlyThese && !selectedIds.length && !progress && <span className="attendance-unknown-synced-list">The list below now shows only these punches.</span>}
      {active && (selectedIds.length > 0 || progress) && <div className="attendance-direct-actions">
        <button className="button secondary" type="button" disabled={Boolean(progress)} onClick={() => void release(selectedIds)}>{progress ? `Releasing ${progress.done.toLocaleString()} of ${progress.total.toLocaleString()}…` : `Release ${punches(selectedIds.length)} selected`}</button>
      </div>}
    </div>
    {active && error && <p className="message pattern-blocked" role="alert">{error}</p>}
    {active && summary && summary.devices.length > 0 && <p className="attendance-unknown-synced-devices">{summary.devices.slice(0, 8).map((device) => `${device.display_name}: ${device.count.toLocaleString()}`).join(' · ')}{summary.devices.length > 8 ? ` · and ${summary.devices.length - 8} more ${summary.devices.length === 9 ? 'device' : 'devices'}` : ''}</p>}
    <UnknownIdentityAutoRelease toast={toast} onChanged={refresh} onShowPunches={onShowPunches} />
    {outcome && <div className="attendance-direct-progress" role="status" aria-live="polite">
      <div className="attendance-direct-counts"><span><strong>{outcome.sent.toLocaleString()}</strong> queued for Oracle</span><span><strong>{outcome.skipped.toLocaleString()}</strong> skipped</span>{outcome.notMatching > 0 && <span><strong>{outcome.notMatching.toLocaleString()}</strong> left out: already released, or no longer held this way</span>}</div>
      {outcome.skipped > 0 && <>
        <p>Skipped punches are safe in ADD and nothing is lost. Why, and what to do now:</p>
        <ul>{skippedLines(outcome.reasons, { hrRelease }).map((line) => <li key={line.title}><strong>{punches(line.count)} · {line.title}.</strong> {line.todo}</li>)}</ul>
      </>}
      {outcome.failed && <p className="attention-copy">Stopped: {outcome.failed.replace(/\.?$/, '.')} Punches sent before this stay queued.</p>}
    </div>}
  </section>
}
