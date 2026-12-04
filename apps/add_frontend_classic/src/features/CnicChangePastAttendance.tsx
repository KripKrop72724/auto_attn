import { useEffect, useId, useRef, useState } from 'react'
import { Icon } from '../Icon'
import {
  explainCnicChangeError, fetchCnicChangeSummary, ORACLE_NOT_READY_TEXT, previewCnicChange,
} from '../lib/cnicChangeApi'
import type { CnicChangePreview, PastAttendanceChoice } from '../types'
import { formatCount, formatDay, punchCount } from './cnicChangeText'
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

export function OracleNotReadyBanner() {
  return (
    <div className="message pattern-notice cnic-change-oracle-note" role="note">
      <Icon name="info" />
      <span>{ORACLE_NOT_READY_TEXT}</span>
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
        <span key={`${item.connector_id || ''}${item.device_name}`}>{index > 0 && ', '}<strong>{item.device_name}</strong></span>
      ))}. Each machine keeps its own copy of the CNIC.</span>
    </p>
  )
}

/** What HR knows about the CNIC typed now. `waiting` says which punches wait when HR does not have it. */
function NewCnicInHr({ known, waiting, quietWhenUnknown = false }: { known: boolean | null; waiting: string; quietWhenUnknown?: boolean }) {
  if (known === true) return <p className="cnic-change-fact is-good"><Icon name="check" /><span>HR already has the new CNIC.</span></p>
  if (known === false) {
    return (
      <div className="message pattern-waiting cnic-change-warning" role="note">
        <Icon name="alert" />
        <span><strong>HR does not have the new CNIC yet.</strong> {waiting} You can still save.</span>
      </div>
    )
  }
  if (quietWhenUnknown) return null
  return <p className="cnic-change-fact"><Icon name="info" /><span>Oracle could not be asked just now, so it is not known yet whether HR has the new CNIC. You can still save.</span></p>
}

/**
 * The "Past attendance" part of the edit form. It opens once a full
 * replacement CNIC is typed for a person who already has one, asks the
 * dashboard what the change would touch, and lets the operator choose whether
 * the punches saved under the old CNIC move to the new one.
 *
 * It never holds the form up: typing and saving work while it loads and after
 * it fails, and the choice then stays on its default.
 *
 * What is on screen is laid out so the choice does not move once it is there:
 * the facts about the current CNIC (the same whatever is typed) sit above it,
 * the facts about the CNIC typed now (they change with every CNIC) below it.
 */
export function PastAttendanceBlock({
  connectorId,
  userKey,
  cnic,
  savedCnicMasked,
  value,
  onChange,
}: {
  connectorId: string
  userKey: string
  /** What is typed in the replacement CNIC field. */
  cnic: string
  savedCnicMasked?: string | null
  value: PastAttendanceChoice
  onChange: (value: PastAttendanceChoice) => void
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
  // kept: it is only true for the CNIC it was asked for (the dashboard also
  // answers that way when the CNIC already saved is typed again).
  const [known, setKnown] = useState<CnicChangePreview | null>(null)
  // The choice has been on screen. From then on it stays while another CNIC is checked.
  const [revealed, setRevealed] = useState(false)
  const [oracleReady, setOracleReady] = useState<boolean | null>(null)
  const summaryAsked = useRef(false)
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
          if (preview.total > 0) {
            // Whether the current CNIC is another employee in HR does not depend
            // on the CNIC typed: keep it when Oracle could not be asked this time.
            setKnown((before) => ({ ...preview, old_cnic_in_hr: preview.old_cnic_in_hr ?? before?.old_cnic_in_hr ?? null }))
            setRevealed(true)
          }
          setAnswer({ cnic, status: 'ready', preview })
        })
        .catch((error) => {
          if (controller.signal.aborted) return
          window.clearTimeout(slow)
          // A failed count never hides the choice.
          setRevealed(true)
          setAnswer({ cnic, status: 'failed', message: explainCnicChangeError(error, 'The past punches could not be counted right now.') })
        })
      if (summaryAsked.current) return
      summaryAsked.current = true
      fetchCnicChangeSummary(controller.signal)
        .then((summary) => { if (!controller.signal.aborted) setOracleReady(summary.oracle_ready) })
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
  // "Nothing to correct" is said only by the answer for the CNIC typed now.
  const nothingSaved = preview !== null && preview.total === 0
  const facts = nothingSaved ? null : known
  const oracleNotReady = oracleReady === false || (preview ?? known)?.oracle_ready === false
  const savedTail = (savedCnicMasked || '').replace(/\D/g, '').slice(-4)
  const sameTail = savedTail.length === 4 && typed.endsWith(savedTail)
  // The typed CNIC may be the one already saved, unless the dashboard said it is not.
  const maybeSame = sameTail && preview?.same_cnic !== false
  const sameCnic = preview?.same_cnic === true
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
                : maybeSame
                  ? 'There is no past attendance to correct: either this is the CNIC already saved (its last four digits match), or no punches are saved under the current CNIC.'
                  : 'No punches are saved under the current CNIC, so there is no past attendance to correct.'}</span>
            </p>
            {/* Still said without past punches: a CNIC that HR does not know is often a typing mistake. */}
            {!sameCnic && <>
              <NewCnicInHr known={preview.new_cnic_in_hr} waiting="New punches will wait in Oracle until HR adds this CNIC." quietWhenUnknown={maybeSame} />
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
              {facts && <OtherMachines devices={facts.other_devices} />}
            </div>

            {revealed && <>
              {/* Beside the choice, because it is the strongest sign that "Same person" may be wrong. */}
              {facts?.old_cnic_in_hr === true && (
                <div className="message pattern-waiting cnic-change-warning" role="note">
                  <Icon name="alert" />
                  <span>
                    <strong>The current CNIC belongs to another employee in HR.</strong> If that employee used this user ID before, choose “A different person now uses this ID”. If the old CNIC was simply typed wrong, keep “Same person”; HR then has to correct that employee’s days (HR calls this a punch resync).
                  </span>
                </div>
              )}

              <fieldset className="cnic-change-choices">
                <legend>Is this still the same person?</legend>
                {choice(
                  'UPDATE',
                  'Same person.',
                  'Also correct past attendance',
                  facts
                    ? `${facts.total === 1 ? 'The 1 punch moves' : `The ${formatCount(facts.total)} punches move`} to the new CNIC, in the dashboard and in Oracle.`
                    : 'The punches saved under the current CNIC move to the new one, in the dashboard and in Oracle.',
                )}
                {choice(
                  'KEEP',
                  'A different person now uses this ID.',
                  'Leave past attendance as it is',
                  'The old punches stay with the previous person. Only new punches use the new CNIC.',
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
                {preview && <NewCnicInHr known={preview.new_cnic_in_hr} waiting="The punches will wait in Oracle until HR adds this CNIC." />}
                {maybeSame && (
                  <p className="cnic-change-fact"><Icon name="info" /><span>The last four digits match the CNIC already saved. If you typed the same CNIC again, nothing changes.</span></p>
                )}
              </div>

              {oracleNotReady && <OracleNotReadyBanner />}
            </>}
          </section>
        )}
      </div>
    </div>
  )
}
