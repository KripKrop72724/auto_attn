import { useEffect, useId, useRef, useState } from 'react'
import { ApiError } from '../api'
import { withBase } from '../classic'
import { Icon } from '../Icon'
import { cnicDigitsOf, formatCnic } from '../lib/cnic'
import {
  explainCnicChangeError, fetchCnicChangeSummary, ORACLE_NOT_READY_TEXT, oracleNotReadyWords, previewCnicChange,
} from '../lib/cnicChangeApi'
import type { CnicChangeJob, CnicChangePreview, CnicChangeSummary, PastAttendanceChoice } from '../types'
import { elsewhereWords, formatCount, formatDay, punchCount, stillToCorrect } from './cnicChangeText'
import './CnicChange.css'

/** Typing pauses this long before the dashboard is asked about the new CNIC. */
export const PAST_ATTENDANCE_PREVIEW_DELAY_MS = 400
/**
 * The choice normally appears together with the punch count. When the count
 * takes longer than this, the choice shows anyway, so it is never kept back
 * while the operator could already save.
 */
export const PAST_ATTENDANCE_CHOICE_AFTER_MS = 2_000
/** How long the block takes to close (--motion-surface); its content stays for that long. */
export const PAST_ATTENDANCE_CLOSE_MS = 240

// What is known about one typed CNIC. An answer never shows for another CNIC.
type PreviewState =
  | { cnic: string; status: 'loading' }
  | { cnic: string; status: 'ready'; preview: CnicChangePreview }
  | { cnic: string; status: 'failed'; message: string }

/** Why past attendance is not being corrected right now: `text` is from `oracleNotReadyWords`. */
export function OracleNotReadyBanner({ text = ORACLE_NOT_READY_TEXT }: { text?: string }) {
  return (
    <div className="message pattern-notice cnic-change-oracle-note" role="note">
      <Icon name="info" />
      <span>{text}</span>
    </div>
  )
}

/** One CNIC of an earlier change, in full. */
function EarlierCnic({ value }: { value: string }) {
  return <code>{formatCnic(value) || 'not known'}</code>
}

/**
 * What saving a new CNIC does to this person's earlier, unfinished change
 * (zk_add/cnic_change.py decides it):
 * - `taken-over`: the operator had decided to correct it and it is under way.
 *   "Same person" for the new change also finishes it.
 * - `undecided`: it still waits for a decision. Nobody said its punches belong
 *   to this person, so the new change never moves them.
 * - `paused`: the operator stopped it. It is not finished behind their back.
 * In the last two cases the earlier change is closed and its punches stay
 * under the older CNIC.
 */
export type EarlierChangeFate = 'taken-over' | 'undecided' | 'paused'
export const earlierChangeFate = (job: Pick<CnicChangeJob, 'decision' | 'status'>): EarlierChangeFate => {
  if (job.decision !== 'UPDATE') return 'undecided'
  return job.status === 'PAUSED' ? 'paused' : 'taken-over'
}

const earlierTitle: Record<EarlierChangeFate, string> = {
  'taken-over': 'An earlier CNIC change for this person is not finished yet',
  undecided: 'An earlier CNIC change for this person still waits for a decision',
  paused: 'An earlier CNIC change for this person is paused',
}
const earlierOutcome: Record<EarlierChangeFate, string> = {
  'taken-over': 'Your choice below covers its punches too.',
  undecided: 'Saving a new CNIC closes that question. Its punches are not moved: they stay under the older CNIC.',
  paused: 'Saving a new CNIC replaces it. The punches it has not moved stay under the older CNIC.',
}

/** This person's earlier change that is not finished yet, and what saving a new CNIC does to it. */
function EarlierChange({ job }: { job: CnicChangeJob }) {
  const counts = stillToCorrect(job)
  const fate = earlierChangeFate(job)
  return (
    <div className="message pattern-waiting cnic-change-warning cnic-change-earlier" role="note">
      <Icon name="alert" />
      <span>
        <strong>{earlierTitle[fate]}</strong>
        {' '}(from <EarlierCnic value={job.old_cnic_masked} /> to <EarlierCnic value={job.new_cnic_masked} />).
        {counts && ` ${counts}`} {earlierOutcome[fate]}
      </span>
    </div>
  )
}

function savedPunchesSentence({ total, in_oracle: inOracle, first_at: firstAt }: CnicChangePreview) {
  const first = formatDay(firstAt)
  const saved = total === 1
    ? ` is saved under the current CNIC${first ? `, on ${first}` : ''}.`
    : ` are saved under the current CNIC${first ? `, the first on ${first}` : ''}.`
  const sent = inOracle >= total
    ? total === 1 ? 'It is already in Oracle.' : 'All of them are already in Oracle.'
    : inOracle === 0
      ? total === 1 ? 'It has not reached Oracle yet.' : 'None of them have reached Oracle yet.'
      : `${formatCount(inOracle)} ${inOracle === 1 ? 'is' : 'are'} already in Oracle.`
  return { saved, sent }
}

/** The other machines where this person still has the old CNIC. */
function OtherMachines({ devices }: { devices: CnicChangePreview['other_devices'] }) {
  if (!devices.length) return null
  return (
    <p className="cnic-change-fact">
      <Icon name="server" />
      <span>Also change it on: {devices.map((item, index) => (
        <span key={`${item.connector_id || ''}${item.device_name}`}>{index > 0 && ', '}<strong>{item.connector_id ? <a href={withBase(`/users/${encodeURIComponent(item.connector_id)}`)} target="_blank" rel="noreferrer">{item.device_name}</a> : item.device_name}</strong></span>
      ))}. Each machine keeps its own copy of the CNIC.</span>
    </p>
  )
}

/** The punches under the current CNIC that were made on other machines: this edit leaves them there. */
function PunchesElsewhere({ found, samePerson }: { found: CnicChangePreview['elsewhere']; samePerson: boolean }) {
  if (!found) return null
  return <p className="cnic-change-fact"><Icon name="info" /><span>{elsewhereWords(found, samePerson)}</span></p>
}

/** What HR knows about the CNIC typed now. `waiting` says which punches wait when HR does not have it. */
function NewCnicInHr({ known, takenBy, waiting }: { known: boolean | null; takenBy: CnicChangePreview['taken_by']; waiting: string }) {
  // Another person on this machine has it: the dashboard refuses to save it, whatever HR says.
  if (takenBy.length) {
    const people = takenBy.map((person) => `user ${person.user_id}${person.display_name ? ` (${person.display_name})` : ''}`).join(', ')
    return (
      <div className="message pattern-waiting cnic-change-warning" role="note">
        <Icon name="alert" />
        <span><strong>This CNIC is already on {people} on this machine.</strong> Check the number you typed. Saving will be refused.</span>
      </div>
    )
  }
  if (known === true) return <p className="cnic-change-fact is-good"><Icon name="check" /><span>HR already has the new CNIC.</span></p>
  if (known === false) {
    return (
      <div className="message pattern-waiting cnic-change-warning" role="note">
        <Icon name="alert" />
        <span><strong>HR does not have the new CNIC yet.</strong> {waiting} You can still save.</span>
      </div>
    )
  }
  return <p className="cnic-change-fact"><Icon name="info" /><span>Oracle could not be asked just now, so it is not known yet whether HR has the new CNIC. You can still save.</span></p>
}

/**
 * The "Past attendance" part of the edit form. It opens once a full
 * replacement CNIC is typed for a person who already has one, asks the
 * dashboard what the change would touch, and lets the operator choose whether
 * the punches saved under the old CNIC move to the new one.
 *
 * It never holds up typing. A new CNIC can be saved once the choice is on the
 * form: with the count, or without it when the count is slow or fails. The
 * choice then stays on its default.
 *
 * What is on screen is laid out so the choice does not move once it is there:
 * the facts about the current CNIC (the same whatever is typed) sit above it,
 * the facts about the CNIC typed now (they change with every CNIC) below it.
 */
export function PastAttendanceBlock({
  connectorId,
  userKey,
  cnic,
  savedCnic,
  value,
  onChange,
  onUnchanged,
  onAsked,
}: {
  connectorId: string
  userKey: string
  /** What is typed in the replacement CNIC field. */
  cnic: string
  /** The CNIC this person has now, in full. */
  savedCnic?: string | null
  value: PastAttendanceChoice
  onChange: (value: PastAttendanceChoice) => void
  /** The dashboard said this typed CNIC is the one already saved: there is no past attendance to choose about. */
  onUnchanged?: (cnic: string) => void
  /** The choice, or the line that there is nothing to correct, is on the form. */
  onAsked?: (asked: boolean) => void
}) {
  const open = /^\d{13}$/.test(cnic)
  // The last full CNIC typed. The content stays for it while the block closes.
  const [typed, setTyped] = useState('')
  if (open && typed !== cnic) setTyped(cnic)
  const [rendered, setRendered] = useState(open)
  if (open && !rendered) setRendered(true)
  const [answer, setAnswer] = useState<PreviewState>({ cnic: '', status: 'loading' })
  // The last answer that counted punches. It is about the current CNIC, so it
  // holds for whatever new CNIC is typed. An answer of "no punches" is never
  // kept: it is only true for the CNIC it was asked for (it is also the answer
  // when the CNIC already saved is typed again).
  const [known, setKnown] = useState<CnicChangePreview | null>(null)
  // This person's earlier change that is not finished, from the last answer
  // that said. It is about the person, so it also holds for whatever is typed.
  const [earlier, setEarlier] = useState<CnicChangeJob | null>(null)
  // The choice has been on screen. From then on it stays while another CNIC is checked.
  const [revealed, setRevealed] = useState(false)
  const [summary, setSummary] = useState<CnicChangeSummary | null>(null)
  const summaryAsked = useRef(false)
  const unchangedRef = useRef(onUnchanged)
  unchangedRef.current = onUnchanged
  const baseId = useId()

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    let slow = 0
    const timer = window.setTimeout(() => {
      slow = window.setTimeout(() => setRevealed(true), PAST_ATTENDANCE_CHOICE_AFTER_MS)
      previewCnicChange(connectorId, userKey, cnic, controller.signal)
        .then((preview) => {
          if (controller.signal.aborted) return
          window.clearTimeout(slow)
          if (preview.same_cnic === true) {
            // Nothing is being changed: the form must not send a choice for it.
            unchangedRef.current?.(cnic)
          } else {
            setEarlier(preview.active_job)
          }
          if (preview.total > 0) {
            // Whether the current CNIC is another employee in HR does not depend
            // on the CNIC typed: keep it when Oracle could not be asked this time.
            setKnown((before) => ({ ...preview, old_cnic_in_hr: preview.old_cnic_in_hr ?? before?.old_cnic_in_hr ?? null }))
          }
          // An unfinished earlier change is taken over by this one with its
          // punches, or closed by it: the choice is shown even when no punch
          // is counted here, beside the note that says which.
          if (preview.total > 0 || preview.active_job) setRevealed(true)
          setAnswer({ cnic, status: 'ready', preview })
        })
        .catch((error) => {
          if (controller.signal.aborted) return
          window.clearTimeout(slow)
          // A failed count never hides the choice.
          setRevealed(true)
          // Never "try again" here: there is nothing to press, and the form can be saved as it is.
          const failed = 'The new CNIC could not be checked right now.'
          setAnswer({ cnic, status: 'failed', message: error instanceof ApiError && !error.retryable ? explainCnicChangeError(error, failed) : failed })
        })
      if (summaryAsked.current) return
      summaryAsked.current = true
      fetchCnicChangeSummary(controller.signal)
        .then((value) => { if (!controller.signal.aborted) setSummary(value) })
        .catch(() => { summaryAsked.current = false })
    }, PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      window.clearTimeout(slow)
      controller.abort()
    }
  }, [cnic, connectorId, open, userKey])

  // Closed: the content stays for the closing animation, then goes.
  useEffect(() => {
    if (open || !rendered) return
    const timer = window.setTimeout(() => setRendered(false), PAST_ATTENDANCE_CLOSE_MS)
    return () => window.clearTimeout(timer)
  }, [open, rendered])

  const state: PreviewState = answer.cnic === typed ? answer : { cnic: typed, status: 'loading' }
  const preview = state.status === 'ready' ? state.preview : null
  const sameCnic = preview?.same_cnic === true
  // The answer for the CNIC typed now says whether an earlier change is
  // unfinished; while that CNIC is still being checked, the last answer does.
  const earlierJob = sameCnic ? null : preview ? preview.active_job : earlier
  // "Same person" moves the earlier change's punches too only when the new
  // change takes it over. Otherwise they stay where they are.
  const takesOver = earlierJob ? earlierChangeFate(earlierJob) === 'taken-over' : false
  // Past CNICs moves the earlier change's punches to this person. Nobody may
  // have said they are this person's (a change nobody answered, or the ID
  // went back to someone who had it before): only that case is named.
  const earlierStays = ' The punches of the earlier change stay where they are. Only if they are this person’s, open Past CNICs… from this person’s row in the Directory afterwards to correct them.'
  // The answer for the CNIC typed now counted no punches under the current CNIC.
  const noneCounted = preview !== null && preview.total === 0
  // "Nothing to correct" is said only by the answer for the CNIC typed now,
  // and never while an earlier change still has punches to move.
  const nothingSaved = noneCounted && !earlierJob
  const asked = revealed || nothingSaved
  useEffect(() => { onAsked?.(asked) }, [asked, onAsked])
  const facts = noneCounted ? null : known
  const machines = facts ? facts.other_devices : preview ? preview.other_devices : []
  const oracleWords = oracleNotReadyWords(summary, (preview ?? known)?.oracle_ready === false)
  // Every answer says whether the typed CNIC is the one already saved (the
  // dashboard refuses that one). Only when the dashboard could not be asked is
  // it worked out here, by comparing with the saved CNIC itself.
  const isSaved = state.status === 'failed' && typed === cnicDigitsOf(savedCnic)
  const sentence = facts ? savedPunchesSentence(facts) : null
  const choiceName = `${baseId}-choice`

  // Each card reads: who it is, what happens to past attendance, and what that means.
  const choice = (option: PastAttendanceChoice, who: string, action: string, detail: string) => (
    <label className={`cnic-change-choice ${value === option ? 'is-selected' : ''}`}>
      <input
        type="radio"
        name={choiceName}
        value={option}
        checked={value === option}
        aria-labelledby={`${baseId}-${option}-who ${baseId}-${option}-action`}
        aria-describedby={`${baseId}-${option}-detail`}
        onChange={() => onChange(option)}
      />
      <span>
        <strong id={`${baseId}-${option}-who`}>{who}</strong>
        <span id={`${baseId}-${option}-action`}>{action}</span>
        <small id={`${baseId}-${option}-detail`}>{detail}</small>
      </span>
    </label>
  )

  return (
    <div className={`cnic-change-block ${open ? 'is-open' : ''}`}>
      <div className="cnic-change-block-inner" inert={!open} aria-hidden={!open || undefined}>
        {rendered && nothingSaved && preview && (
          <div className="cnic-change-nothing">
            <p className="cnic-change-quiet" role="status">
              <Icon name="check" />
              <span>{sameCnic
                ? 'This is the CNIC already saved for this person, so there is no past attendance to correct.'
                : 'No punches are saved under the current CNIC, so there is no past attendance to correct.'}</span>
            </p>
            {/* Still said without past punches: a CNIC that HR does not know is often a typing mistake. */}
            {!sameCnic && <>
              <PunchesElsewhere found={preview.elsewhere} samePerson={value === 'UPDATE'} />
              <NewCnicInHr known={preview.new_cnic_in_hr} takenBy={preview.taken_by} waiting="New punches will wait in Oracle until HR adds this CNIC." />
              <OtherMachines devices={preview.other_devices} />
            </>}
          </div>
        )}
        {rendered && !nothingSaved && (
          <section className="cnic-change-past" aria-labelledby={`${baseId}-title`}>
            <header className="cnic-change-past-head">
              <span className="cnic-change-symbol" aria-hidden="true"><Icon name="clock" /></span>
              <div>
                <h3 id={`${baseId}-title`}>Past attendance</h3>
                <p>The punches already saved under the current CNIC.</p>
              </div>
            </header>

            {/* About the current CNIC: the same whatever new CNIC is typed. */}
            <div className="cnic-change-past-facts" aria-live="polite" aria-busy={!facts && state.status === 'loading'}>
              {!facts && state.status === 'loading' && (
                <p className="cnic-change-skeleton"><span className="sr-only">Counting the punches saved under the current CNIC…</span><i /><i /><i /></p>
              )}
              {facts && sentence && (
                <p className="cnic-change-past-count"><strong>{punchCount(facts.total)}</strong>{sentence.saved} {sentence.sent}</p>
              )}
              {!facts && noneCounted && <p className="cnic-change-past-count">No punches are saved under the current CNIC.</p>}
              <PunchesElsewhere found={(facts ?? preview)?.elsewhere ?? null} samePerson={value === 'UPDATE'} />
              <OtherMachines devices={machines} />
            </div>

            {revealed && <>
              {/* Beside the choice, because it is the strongest sign that "Same person" may be wrong. */}
              {facts?.old_cnic_in_hr === true && (
                <div className="message pattern-waiting cnic-change-warning" role="note">
                  <Icon name="alert" />
                  {/* HR only says that it has a CNIC, not whose it is. Two employees are certain only when it has both. */}
                  {(preview ?? known)?.new_cnic_in_hr === true ? (
                    <span>
                      <strong>The current CNIC belongs to another employee in HR.</strong> If that employee used this user ID before, choose “A different person now uses this ID”. If the old CNIC was simply typed wrong, keep “Same person”; HR then has to correct that employee’s days (HR calls this a punch resync).
                    </span>
                  ) : (
                    <span>
                      <strong>HR has an employee with the current CNIC.</strong> If that is this same person, check the new CNIC for a typing mistake. If that employee used this user ID before, choose “A different person now uses this ID”. If the old CNIC was simply typed wrong, keep “Same person”.
                    </span>
                  )}
                </div>
              )}

              {/* Beside the choice too: it changes which punches the choice is about. */}
              {earlierJob && <EarlierChange job={earlierJob} />}

              <fieldset className="cnic-change-choices">
                <legend>Is this still the same person?</legend>
                {choice(
                  'UPDATE',
                  'Same person.',
                  'Also correct past attendance',
                  takesOver
                    ? noneCounted
                      ? 'The punches the earlier change has not moved yet move to the new CNIC, in the dashboard and in Oracle.'
                      : 'The punches saved under the current CNIC, and the ones the earlier change has not moved yet, move to the new CNIC, in the dashboard and in Oracle.'
                    : `${noneCounted
                      ? 'No punches are saved under the current CNIC, so nothing moves now.'
                      : facts
                        ? `${facts.total === 1 ? 'The 1 punch moves' : `The ${formatCount(facts.total)} punches move`} to the new CNIC, in the dashboard and in Oracle.`
                        : 'The punches saved under the current CNIC move to the new one, in the dashboard and in Oracle.'}${earlierJob ? earlierStays : ''}`,
                )}
                {choice(
                  'KEEP',
                  'A different person now uses this ID.',
                  'Leave past attendance as it is',
                  takesOver
                    ? 'The old punches stay as they are, and the earlier change stops. Only new punches use the new CNIC.'
                    : 'The old punches stay with the previous person. Only new punches use the new CNIC.',
                )}
              </fieldset>

              {/* About the CNIC typed now. It changes with every CNIC, so it sits below the choice. */}
              <div className="cnic-change-new-facts" aria-live="polite" aria-busy={state.status === 'loading'}>
                {state.status === 'loading' && (
                  <p className="cnic-change-fact is-pending"><Icon name="refresh" /><span>Checking the new CNIC…</span></p>
                )}
                {state.status === 'failed' && (
                  <p className="cnic-change-fact"><Icon name="info" /><span>{state.message} You can still save. Past attendance is corrected unless you choose otherwise above.</span></p>
                )}
                {preview && <NewCnicInHr known={preview.new_cnic_in_hr} takenBy={preview.taken_by} waiting="The punches will wait in Oracle until HR adds this CNIC." />}
                {isSaved && (
                  <p className="cnic-change-fact"><Icon name="info" /><span>This is the CNIC already saved for this person, so nothing changes.</span></p>
                )}
              </div>

              {oracleWords && <OracleNotReadyBanner text={oracleWords} />}
            </>}
          </section>
        )}
      </div>
    </div>
  )
}
