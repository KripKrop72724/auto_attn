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

/**
 * The "Past attendance" part of the edit form. It opens once a full
 * replacement CNIC is typed for a person who already has one, asks the
 * dashboard what the change would touch, and lets the operator choose whether
 * the punches saved under the old CNIC move to the new one.
 *
 * It never holds the form up: typing and saving work while it loads and after
 * it fails, and the choice then stays on its default.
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
  const [answer, setAnswer] = useState<PreviewState>({ cnic: '', status: 'loading' })
  // The last answer. Its punch counts belong to the current CNIC, so they stay
  // on screen while a newly typed CNIC is being checked.
  const [known, setKnown] = useState<CnicChangePreview | null>(null)
  const [oracleReady, setOracleReady] = useState<boolean | null>(null)
  const summaryAsked = useRef(false)
  const baseId = useId()

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      previewCnicChange(connectorId, userKey, cnic, controller.signal)
        .then((preview) => {
          if (controller.signal.aborted) return
          setKnown(preview)
          setAnswer({ cnic, status: 'ready', preview })
        })
        .catch((error) => {
          if (controller.signal.aborted) return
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
      controller.abort()
    }
  }, [cnic, connectorId, open, userKey])

  const state: PreviewState = answer.cnic === cnic ? answer : { cnic, status: 'loading' }
  const preview = state.status === 'ready' ? state.preview : null
  const counted = preview || known
  const nothingSaved = counted !== null && counted.total === 0
  const oracleNotReady = oracleReady === false || counted?.oracle_ready === false
  const savedTail = (savedCnicMasked || '').replace(/\D/g, '').slice(-4)
  const sameTail = savedTail.length === 4 && cnic.endsWith(savedTail)
  const sentence = counted && !nothingSaved ? savedPunchesSentence(counted) : null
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
      <div className="cnic-change-block-inner">
        {open && nothingSaved && (
          <p className="cnic-change-quiet" role="status">
            <Icon name="check" /> No punches are saved under the current CNIC, so there is no past attendance to correct.
          </p>
        )}
        {open && !nothingSaved && (
          <section className="cnic-change-past" aria-labelledby={`${baseId}-title`}>
            <header className="cnic-change-past-head">
              <span className="cnic-change-symbol" aria-hidden="true"><Icon name="clock" /></span>
              <div>
                <h3 id={`${baseId}-title`}>Past attendance</h3>
                <p>The punches already saved under the current CNIC.</p>
              </div>
            </header>

            <div className="cnic-change-past-facts" aria-live="polite" aria-busy={state.status === 'loading'}>
              {state.status === 'loading' && !counted && (
                <p className="cnic-change-skeleton"><span className="sr-only">Counting the punches saved under the current CNIC…</span><i /><i /><i /></p>
              )}
              {state.status === 'failed' && (
                <p className="cnic-change-fact"><Icon name="info" /><span>{state.message} You can still save. Past attendance is corrected unless you choose otherwise below.</span></p>
              )}
              {counted && sentence && (
                <p className="cnic-change-past-count"><strong>{punchCount(counted.total)}</strong>{sentence.saved} {sentence.sent}</p>
              )}
              {state.status === 'loading' && counted && (
                <p className="cnic-change-fact is-pending"><Icon name="refresh" /><span>Checking the new CNIC…</span></p>
              )}
              {preview && <>
                {preview.new_cnic_in_hr === true && (
                  <p className="cnic-change-fact is-good"><Icon name="check" /><span>HR already has the new CNIC.</span></p>
                )}
                {preview.new_cnic_in_hr === false && (
                  <div className="message pattern-waiting cnic-change-warning" role="note">
                    <Icon name="alert" />
                    <span><strong>HR does not have the new CNIC yet.</strong> The punches will wait in Oracle until HR adds this CNIC. You can still save.</span>
                  </div>
                )}
                {preview.new_cnic_in_hr === null && (
                  <p className="cnic-change-fact"><Icon name="info" /><span>Oracle could not be asked just now, so it is not known yet whether HR has the new CNIC. You can still save.</span></p>
                )}
                {preview.old_cnic_in_hr === true && (
                  <p className="cnic-change-fact"><Icon name="info" /><span>The current CNIC belongs to another employee in HR. HR will need to re-check that employee’s days.</span></p>
                )}
                {preview.other_devices.length > 0 && (
                  <p className="cnic-change-fact">
                    <Icon name="server" />
                    <span>Also change it on: {preview.other_devices.map((item, index) => (
                      <span key={`${item.connector_id || ''}${item.device_name}`}>{index > 0 && ', '}<strong>{item.device_name}</strong></span>
                    ))}. Each machine keeps its own copy of the CNIC.</span>
                  </p>
                )}
              </>}
              {sameTail && (
                <p className="cnic-change-fact"><Icon name="info" /><span>The last four digits match the CNIC already saved. If you typed the same CNIC again, nothing changes.</span></p>
              )}
            </div>

            {oracleNotReady && <OracleNotReadyBanner />}

            <fieldset className="cnic-change-choices">
              <legend>Is this still the same person?</legend>
              {choice(
                'UPDATE',
                'Same person.',
                'Also correct past attendance',
                counted
                  ? `${counted.total === 1 ? 'The 1 punch moves' : `The ${formatCount(counted.total)} punches move`} to the new CNIC, in the dashboard and in Oracle.`
                  : 'The punches saved under the current CNIC move to the new one, in the dashboard and in Oracle.',
              )}
              {choice(
                'KEEP',
                'A different person now uses this ID.',
                'Leave past attendance as it is',
                'The old punches stay with the previous person. Only new punches use the new CNIC.',
              )}
            </fieldset>
          </section>
        )}
      </div>
    </div>
  )
}
