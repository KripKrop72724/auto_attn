import { useRef, useState, type FormEvent, type RefObject } from 'react'
import { api, ApiError } from '../api'
import { Dialog, dateTime, idempotency } from '../App'
import { withBase } from '../classic'
import { Icon } from '../Icon'
import { explainOperatorError, OperatorFailureMessage, type OperatorFailure } from './AlertResolveDialog'
import {
  HOLD_REVIEW_WORDS,
  hasHoldWords,
  holdGroupWords,
  holdWords,
  serverSentence,
  type HoldGroup,
  type HoldListTarget,
  type HoldWordOptions,
  type HoldWords,
} from './holdReasons'
import {
  AUTO_RELEASE_PATH,
  countedLongAgo,
  elsewhereText,
  etaText,
  formatAgo,
  heldSummary,
  normalizeAutoReleaseStatus,
  punchCount,
  recheckState,
  remainingOf,
  secondsSince,
  storeAutoReleaseStatus,
  useUnknownAutoReleaseStatus,
  type AutoReleaseSkip,
  type AutoReleaseStatus,
  type HeldSummary,
  type Recheck,
} from './unknownAutoRelease'
import './UnknownIdentityAutoRelease.css'

type Toast = { notice: (message: string) => void; error: (message: string) => void }

const REASON_MIN = 3
const REASON_MAX = 500

const errorText = (code: string, at: string, old: string | null) => {
  if (code === 'ADD_BUSY') return `ADD was busy ${at}; it tries again by itself.`
  if (code === 'COUNT_BUSY') return `ADD was too busy to count the punches ${at}, so ${old ?? 'the numbers here may be a little old'}; it counts again by itself.`
  if (code === 'BATCH_FAILED') return `ADD could not release one group of punches ${at}; it went on with the next ones and keeps going.`
  // Any other code is a technical one: say what happened, not its name.
  return `ADD met a technical problem ${at}; it went on with the next punches and keeps going.`
}

/** How far a new check of the skipped punches is, in one sentence. */
function recheckText(recheck: Exclude<Recheck, { kind: 'NONE' }>, status: AutoReleaseStatus) {
  if (recheck.kind === 'DONE') {
    return `ADD has looked at every skipped punch again since ${dateTime(recheck.since)}. What is listed here still needs the step on its card.`
  }
  const left = recheck.left === null ? null : `${punchCount(recheck.left)} ${recheck.left === 1 ? 'is' : 'are'} still to check`
  if (recheck.kind === 'CHECKING') {
    return left
      ? `ADD has been checking the skipped punches again since ${dateTime(recheck.since)}; ${left}. The numbers here change by themselves as it goes.`
      : 'ADD is starting to check the skipped punches again. The numbers here are from before; they change by themselves within a few minutes.'
  }
  const why = status.allowed ? 'automatic release is OFF' : 'automatic release is turned off for this ADD by IT'
  const next = status.allowed ? ' Turn it ON or press Release all now; the list here fills again as ADD goes.' : ''
  return `ADD has not checked every punch again${left ? ` (${left})` : ''} and is not checking now, because ${why}.${next}`
}

/**
 * The words on one reason card. A code this dashboard has no words for gets
 * the technical-check words, unless the server filed it under another group:
 * then that group's own words, so the card never contradicts its heading.
 */
function cardWords(item: AutoReleaseSkip, options?: HoldWordOptions): HoldWords {
  const words = holdWords(item.code, options)
  if (hasHoldWords(item.code) || item.group === 'TECH') return { ...words, group: item.group }
  const group = holdGroupWords(item.group, options)
  return { group: item.group, title: 'Other punches of this kind', why: group.summary, todo: group.todo, action: group.action }
}

const groupClass = (group: HoldGroup) => `held-group held-group-${group.toLowerCase()}`

function HeldCard({ count, title, why, todo, note, action }: {
  count: number; title: string; why: string; todo: string; note?: string;
  action?: { label: string; quiet: boolean; onClick: () => void } | null
}) {
  return (
    <li className="held-card">
      <strong className="held-card-count">{count.toLocaleString()}</strong>
      <div className="held-card-text">
        <strong className="held-card-title">{title}</strong>
        <p><span>Why it is held:</span> {why}</p>
        <p><span>What to do now:</span> {todo}</p>
        {note && <p className="held-card-note"><span>ADD's note:</span> {note}</p>}
      </div>
      {action && (
        <button
          type="button"
          className={action.quiet ? 'text-button' : 'button primary small'}
          aria-label={`${action.label}: ${title}`}
          onClick={action.onClick}
        >{action.label}</button>
      )}
    </li>
  )
}

/**
 * Why punches are still held after ADD tried to release them, and what a
 * person can do about each reason. Always open: the owner's staff asked why
 * punches are held and what to do now, and a folded list of codes did not say.
 */
function HeldPunchesGuide({ status, summary, retrying, retryFailure, onRetry, onShowPunches }: {
  status: AutoReleaseStatus
  summary: HeldSummary
  retrying: boolean
  retryFailure: string
  onRetry: () => void
  onShowPunches?: (target: HoldListTarget) => void
}) {
  const { progress } = status
  const cards = summary.groups.filter((item) => item.group !== 'WAIT')
  const waiting = summary.groups.find((item) => item.group === 'WAIT')
  const recheck = recheckState(status)
  // Until a new check is through, a punch ADD has not looked at again is not listed: an empty list proves nothing.
  const unfinished = recheck.kind === 'CHECKING' || recheck.kind === 'STOPPED'
  // On an ADD without the "HR confirmed" release the cards must not promise that tick.
  const wordOptions: HoldWordOptions = { hrRelease: status.hr_release }
  // Asking again only makes sense while ADD releases; during a check it would start that check over.
  const retryHint = !status.allowed ? 'Automatic release is turned off for this ADD by IT.'
    : !status.active ? 'Turn automatic release ON or press Release all now first.'
      : recheck.kind === 'CHECKING' ? 'ADD is checking them again right now.'
        : `ADD also checks them again by itself every ${progress.skipped_window_hours} hours.`
  const show = (target: HoldListTarget) => (onShowPunches ? () => onShowPunches(target) : null)
  const button = (group: HoldGroup, label: string, target: HoldListTarget) => {
    const onClick = show(target)
    return onClick ? { label, quiet: group === 'TECH' || group === 'NEVER', onClick } : null
  }
  // Reasons that need nothing from a person are one quiet line each; codes with the same title are one line.
  const waitLines = new Map<string, number>()
  for (const item of waiting?.reasons ?? []) {
    const title = cardWords(item, wordOptions).title
    waitLines.set(title, (waitLines.get(title) ?? 0) + item.count)
  }

  const groupSection = ({ group, count, reasons }: HeldSummary['groups'][number]) => {
    const words = holdGroupWords(group, wordOptions)
    const key = group.toLowerCase()
    return (
      <section key={group} className={groupClass(group)} aria-label={`${words.title}: ${punchCount(count)}`}>
        <header className="held-group-head">
          <h5>{words.title} <span>{punchCount(count)}{group === 'DECIDE' && reasons.some((item) => item.code === 'PUNCH_TIME_CNIC_HELD_BY_OTHER') ? ' · ask HR first where a card says so' : ''}</span></h5>
          {group === 'DECIDE' && reasons.length > 1 && onShowPunches && (
            <button type="button" className="button secondary small" onClick={() => onShowPunches({ skip: key })}>
              Review and release all {count.toLocaleString()}
            </button>
          )}
          {group === 'FIX' && <a className="text-button" href={withBase('/users')} target="_blank" rel="noreferrer">Open the Users page</a>}
        </header>
        <ul className="held-cards">
          {reasons.map((item) => {
            const text = cardWords(item, wordOptions)
            return (
              <HeldCard
                key={item.code}
                count={item.count}
                title={text.title}
                why={text.why}
                todo={text.todo}
                note={serverSentence(item.code, item.reason)}
                action={words.action === 'NONE' ? null : button(group, words.actionLabel, { skip: item.code })}
              />
            )
          })}
          {/* The server counted the group but listed no reason for it: the group's own words. */}
          {!reasons.length && (
            <HeldCard
              count={count}
              title={words.title}
              why={words.summary}
              todo={words.todo}
              action={words.action === 'NONE' ? null : button(group, words.actionLabel, { skip: key })}
            />
          )}
        </ul>
      </section>
    )
  }
  const stoppedSection = summary.stopped > 0 && (
    <section key="stopped" className="held-group held-group-stopped" aria-label={`${HOLD_REVIEW_WORDS.title}: ${punchCount(summary.stopped)}`}>
      <ul className="held-cards">
        <HeldCard
          count={summary.stopped}
          title={HOLD_REVIEW_WORDS.title}
          why={HOLD_REVIEW_WORDS.why}
          todo={HOLD_REVIEW_WORDS.todo}
          action={onShowPunches ? { label: 'Show these punches', quiet: false, onClick: () => onShowPunches({ review: true }) } : null}
        />
      </ul>
    </section>
  )
  // What office staff can act on comes first; the stopped approvals sit with it, before what only IT can check.
  const office = cards.filter((item) => item.group !== 'TECH' && item.group !== 'NEVER')
  const rest = cards.filter((item) => item.group === 'TECH' || item.group === 'NEVER')

  return (
    <section className="held-guide" aria-labelledby="held-guide-title">
      <header className="held-guide-head">
        <div>
          <h4 id="held-guide-title">Punches ADD could not release by itself ({summary.total.toLocaleString()})</h4>
          <p>{summary.total > 0
            ? 'These punches are safe in ADD and nothing is lost. Each card below says why the punches are held and what to do now.'
            : unfinished
              ? 'Nothing is listed yet, because ADD has not checked every punch again. A punch ADD cannot release by itself shows here once ADD has looked at it.'
              : 'None right now: ADD has not had to leave any punch for a person.'}</p>
        </div>
        {summary.total > 0 && (
          <div className="held-guide-retry">
            <button
              type="button"
              className="button secondary"
              disabled={retrying || !status.active || recheck.kind === 'CHECKING'}
              aria-describedby="held-guide-retry-hint"
              onClick={onRetry}
            >
              <Icon name="refresh" /> {retrying ? 'Starting the check…' : 'Check skipped punches again now'}
            </button>
            <small id="held-guide-retry-hint">{retryHint}</small>
          </div>
        )}
      </header>
      {retryFailure && <p className="message pattern-blocked" role="alert">{retryFailure}</p>}
      {recheck.kind !== 'NONE' && (
        <p className="unknown-auto-release-note" role="status">
          <Icon name="refresh" />
          {recheckText(recheck, status)}
        </p>
      )}
      {office.map(groupSection)}
      {stoppedSection}
      {rest.map(groupSection)}
      {waiting && (
        <section className={groupClass('WAIT')} aria-label={`${holdGroupWords('WAIT').title}: ${punchCount(waiting.count)}`}>
          <p>
            <strong>{holdGroupWords('WAIT').title} for {punchCount(waiting.count)}.</strong> ADD checks them again by itself.
            {waitLines.size > 0 && ` ${[...waitLines].map(([title, count]) => `${count.toLocaleString()} · ${title}`).join('; ')}.`}
          </p>
        </section>
      )}
    </section>
  )
}

function stateBadge(status: AutoReleaseStatus) {
  if (!status.allowed) return { text: 'Turned off by IT', pattern: 'blocked' }
  if (status.enabled) return { text: status.backpressure ? 'ON · waiting for Oracle' : 'ON · releasing automatically', pattern: 'confirmed' }
  if (status.drain_active) return { text: 'OFF · Release all running', pattern: 'waiting' }
  return { text: 'OFF', pattern: 'waiting' }
}

function stateSentence(status: AutoReleaseStatus) {
  if (!status.allowed) return 'IT has turned automatic release off for this ADD, so the switch has no effect now.'
  const when = status.changed_at ? ` since ${dateTime(status.changed_at)}` : ''
  const who = status.changed_by ? ` · turned ${status.enabled ? 'on' : 'off'} by ${status.changed_by}` : ''
  if (status.enabled) {
    return status.changed_by
      ? `ON${when}${who}. ADD releases these punches to Oracle by itself, a few at a time; nothing to click.`
      : 'ON by default. ADD releases these punches to Oracle by itself, a few at a time; nothing to click.'
  }
  if (status.drain_active) {
    return `OFF${when}${who}. Release all now was started${status.drain_requested_by ? ` by ${status.drain_requested_by}` : ''}${status.drain_requested_at ? ` at ${dateTime(status.drain_requested_at)}` : ''}; it stops by itself once every such punch has been tried.`
  }
  return `OFF${when}${who}. New punches of this kind stay held until it is turned back ON or someone clicks Release all now.`
}

/**
 * The owner's switch for "Held · CNIC on synced user" punches and the
 * progress of their release. ON (the default) the worker releases them in
 * small paced batches through the same Direct ORDS checks as a quick release;
 * OFF stops new batches only. Changing the switch needs the administrator's
 * password and a reason; "Release all now" (while OFF) is one click.
 *
 * Below the numbers it says, in plain words, why punches are still held and
 * what to do now; each card's button asks the ledger to list those punches.
 */
export function UnknownIdentityAutoRelease({ toast, onChanged, onShowPunches }: {
  toast?: Toast
  onChanged?: () => void
  /** A card button asks the ledger to list the punches of one reason. Without it the cards have no buttons. */
  onShowPunches?: (target: HoldListTarget) => void
}) {
  const query = useUnknownAutoReleaseStatus(true)
  const status = query.data
  // What the dialog changes: the switch (ON/OFF) or stopping a running Release all while OFF.
  const [target, setTarget] = useState<boolean | null>(null)
  const [stopDrain, setStopDrain] = useState(false)
  const [starting, setStarting] = useState(false)
  const [failure, setFailure] = useState<OperatorFailure | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [retryFailure, setRetryFailure] = useState('')
  const switchRef = useRef<HTMLButtonElement>(null)
  const stopRef = useRef<HTMLButtonElement>(null)

  // An older ADD, or an account without this switch: nothing to show.
  if (status === null) return null
  if (!status) {
    // The frame keeps the place of the panel, so the list below does not jump when the answer arrives.
    return (
      <section className="unknown-auto-release is-waiting" aria-labelledby="unknown-auto-release-title">
        <div className="unknown-auto-release-title"><h3 id="unknown-auto-release-title">Automatic release to Oracle</h3></div>
        {query.isError
          ? <div className="message pattern-blocked" role="alert"><Icon name="alert" /><span>ADD could not load the automatic release status. It is retried every 10 seconds.</span></div>
          : <p className="unknown-auto-release-loading" role="status">Loading automatic release…</p>}
      </section>
    )
  }

  const releaseAll = async () => {
    if (starting) return
    setStarting(true)
    setFailure(null)
    try {
      const value = normalizeAutoReleaseStatus(await api<unknown>(`${AUTO_RELEASE_PATH}/release-all`, {
        method: 'POST', body: JSON.stringify({ idempotency_key: idempotency('unknown-release-all') }),
      }))
      storeAutoReleaseStatus(value)
      const outcome = value?.outcome
      toast?.notice(outcome === 'ALREADY_AUTOMATIC'
        ? 'Automatic release is ON, so ADD is already releasing these punches.'
        : outcome === 'ALREADY_RUNNING'
          ? 'Release all is already running.'
          : 'Release all started. ADD releases every such punch, a few at a time; progress shows here.')
      onChanged?.()
    } catch (error) {
      setFailure(explainOperatorError(error, 'ADD could not start Release all.'))
    } finally {
      setStarting(false)
    }
    void query.refetch()
  }

  // One click, no password: ADD forgets which punches it skipped lately and looks at all of them again.
  // Only while ADD releases: asked while it does not, the list would empty and nothing would fill it again.
  const retrySkipped = async () => {
    if (retrying || !status.active) return
    setRetrying(true)
    setRetryFailure('')
    try {
      const value = normalizeAutoReleaseStatus(await api<unknown>(`${AUTO_RELEASE_PATH}/retry-skipped`, {
        method: 'POST', body: JSON.stringify({ idempotency_key: idempotency('unknown-retry-skipped') }),
      }))
      storeAutoReleaseStatus(value)
      toast?.notice((value ?? status).active
        ? 'ADD is checking the skipped punches again. The numbers update by themselves.'
        : 'The new check is saved. ADD starts it once automatic release is ON or Release all now is pressed.')
      onChanged?.()
    } catch (error) {
      const message = error instanceof ApiError && error.status === 404
        ? 'This ADD cannot check skipped punches again on request yet. It still checks them by itself.'
        : explainOperatorError(error, 'ADD could not start the check. Please try again.').summary
      if (toast) toast.error(message)
      else setRetryFailure(message)
    } finally {
      setRetrying(false)
    }
    void query.refetch()
  }

  const badge = stateBadge(status)
  const { progress, backlog } = status
  const held = heldSummary(status)
  const recheck = recheckState(status)
  const remaining = remainingOf(status)
  const elsewhere = elsewhereText(status)
  const countedAgo = secondsSince(backlog.counted_at, status.server_time)
  const old = countedLongAgo(status)
  const done = progress.confirmed_total
  const share = remaining === null || done + remaining === 0 ? null : Math.floor((done * 100) / (done + remaining))
  const errorAt = status.last_error_at ? formatAgo(secondsSince(status.last_error_at, status.server_time)) : 'recently'
  const openSwitch = (next: boolean, stopping = false) => { setStopDrain(stopping); setTarget(next) }

  return (
    <section id="unknown-identity-auto-release" className="unknown-auto-release" aria-labelledby="unknown-auto-release-title" aria-busy={query.isFetching}>
      <header className="unknown-auto-release-head">
        <div className="unknown-auto-release-title">
          <h3 id="unknown-auto-release-title">Automatic release to Oracle</h3>
          <p id="unknown-auto-release-state">{stateSentence(status)}</p>
          {status.reason && <p className="unknown-auto-release-reason"><span>Reason:</span> {status.reason}</p>}
        </div>
        <div className="unknown-auto-release-controls">
          <span className={`status-badge pattern-${badge.pattern}`}>{badge.text}</span>
          <button
            ref={switchRef}
            type="button"
            role="switch"
            aria-checked={status.enabled}
            aria-describedby="unknown-auto-release-state"
            className="auto-release-switch"
            onClick={() => openSwitch(!status.enabled)}
          >
            <span className="auto-release-switch-track" aria-hidden="true"><span /></span>
            <span>Automatic release</span>
            <strong aria-hidden="true">{status.enabled ? 'ON' : 'OFF'}</strong>
          </button>
          {!status.enabled && status.allowed && !status.drain_active && (
            <button className="button primary" type="button" disabled={starting} onClick={() => void releaseAll()}>
              <Icon name="refresh" /> {starting ? 'Starting…' : 'Release all now'}
            </button>
          )}
          {!status.enabled && status.drain_active && (
            <button ref={stopRef} className="button secondary" type="button" onClick={() => openSwitch(false, true)}>
              <Icon name="pause" /> Stop Release all
            </button>
          )}
        </div>
      </header>

      {!status.allowed && (
        <div className="message pattern-blocked" role="note" title="For IT: the setting ADD_UNKNOWN_IDENTITY_AUTO_RELEASE_ALLOWED is false."><Icon name="alert" /><span>Automatic release is turned off for this ADD by IT. Nothing is released automatically, whatever the switch says.</span></div>
      )}
      {failure && <OperatorFailureMessage failure={failure} />}
      {query.isError && <p className="unknown-auto-release-note attention-copy" role="status">The last refresh failed; showing figures from {formatAgo(secondsSince(status.server_time, null))}.</p>}
      {status.backpressure && status.active && (
        <p className="unknown-auto-release-note" role="status"><Icon name="pause" /> Paused for Oracle: {punchCount(progress.in_flight)} are already waiting (limit {status.in_flight_limit.toLocaleString()}). ADD adds the next batch when Oracle catches up, so live punches keep priority.</p>
      )}
      {status.resting_until && status.active && !status.backpressure && (
        <p className="unknown-auto-release-note" role="status">Every such punch has been checked. ADD reads the older held ones again from {dateTime(status.resting_until)} (when skipped punches may be retried); new punches are still picked up every few seconds.</p>
      )}
      {status.last_error_code && <p className="unknown-auto-release-note attention-copy" role="status"><Icon name="alert" /> {errorText(status.last_error_code, errorAt, old && `${progress.old ? 'the numbers below were' : 'the number still to release was'} ${old}`)}</p>}

      {share !== null && (
        <div className="unknown-auto-release-bar">
          <div role="progressbar" aria-label="Confirmed in Oracle out of released and remaining punches" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share}>
            <span style={{ width: `${share}%` }} />
          </div>
          <small>{share}% confirmed in Oracle · {done.toLocaleString()} of {(done + (remaining ?? 0)).toLocaleString()}{old && ` · ${old}`}<span className="unknown-auto-release-uncounted"> · not counted: people not on the machine or without a CNIC (add it on the Users page)</span></small>
        </div>
      )}

      <dl className="unknown-auto-release-stats">
        <div>
          <dt>Still to release</dt>
          <dd><strong>{remaining === null ? '…' : remaining.toLocaleString()}</strong>
            <small>{backlog.counted_at ? `counted ${formatAgo(countedAgo)}` : 'counting · the first count arrives within a minute'}</small>
            <small>only people with a CNIC</small>
            {elsewhere && <small>{`+ ${elsewhere} (not counted above)`}</small>}</dd>
        </div>
        <div>
          <dt>Waiting for Oracle</dt>
          <dd><strong>{progress.in_flight.toLocaleString()}</strong>
            <small>{progress.ready.toLocaleString()} queued · {progress.waiting_oracle.toLocaleString()} sent, awaiting confirmation</small></dd>
        </div>
        <div>
          <dt>Confirmed in Oracle</dt>
          <dd><strong>{progress.confirmed_total.toLocaleString()}</strong>
            <small>{progress.old ? `last hour not known · ${old}` : `${progress.confirmed_last_hour.toLocaleString()} in the last hour`}</small></dd>
        </div>
        <div>
          <dt>Waiting for a person</dt>
          <dd><strong>{held.forPerson.toLocaleString()}</strong>
            <small>{held.canRelease > 0
              ? `${held.canRelease.toLocaleString()} you can release now · see below`
              : held.forPerson > 0 ? 'see below what to do'
                : recheck.kind === 'CHECKING' || recheck.kind === 'STOPPED' ? 'ADD has not checked every punch again yet · see below'
                  : 'nothing needs you now'}</small></dd>
        </div>
        <div>
          <dt>Speed</dt>
          <dd><strong>{status.rate_per_min === null ? '…' : `${status.rate_per_min.toLocaleString()}/min`}</strong>
            <small>{etaText(status)}</small></dd>
        </div>
      </dl>

      <HeldPunchesGuide
        status={status}
        summary={held}
        retrying={retrying}
        retryFailure={retryFailure}
        onRetry={() => void retrySkipped()}
        onShowPunches={onShowPunches}
      />

      <p className="unknown-auto-release-foot">
        {status.last_batch_at
          ? `Last batch ${formatAgo(secondsSince(status.last_batch_at, status.server_time))}: ${punchCount(status.last_batch_size)}. `
          : 'No batch yet. '}
        {status.batches_created.toLocaleString()} batches, {punchCount(status.punches_submitted)} checked so far.
        {' '}ADD sends up to {status.batch_size.toLocaleString()} punches every {status.min_interval_seconds.toLocaleString()} seconds and never keeps more than {status.in_flight_limit.toLocaleString()} waiting for Oracle. This panel updates every 10 seconds.
      </p>

      {target !== null && (
        <AutoReleaseSwitchDialog
          target={target}
          stopDrain={stopDrain}
          status={status}
          returnFocusRef={stopDrain ? stopRef : switchRef}
          onClose={() => setTarget(null)}
          onSaved={(value) => {
            storeAutoReleaseStatus(value)
            setTarget(null)
            toast?.notice(stopDrain
              ? 'Release all stopped; automatic release stays OFF. The change was audited.'
              : `Automatic release is now ${target ? 'ON' : 'OFF'}. The change was audited.`)
            onChanged?.()
            void query.refetch()
          }}
        />
      )}
    </section>
  )
}

export function AutoReleaseSwitchDialog({
  target,
  stopDrain = false,
  status,
  onClose,
  onSaved,
  returnFocusRef,
}: {
  target: boolean
  /** Switch stays OFF; only the running Release all now stops (sent as enabled=false). */
  stopDrain?: boolean
  status: AutoReleaseStatus
  onClose: () => void
  onSaved: (status: AutoReleaseStatus | null) => void
  returnFocusRef?: RefObject<HTMLElement | null>
}) {
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<OperatorFailure | null>(null)
  const key = useRef(idempotency('unknown-auto-release-switch'))
  const trimmed = reason.trim()
  const canSubmit = trimmed.length >= REASON_MIN && Boolean(password) && !busy
  const titleId = 'unknown-auto-release-switch-title'

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    const secret = password
    setPassword('')
    setBusy(true)
    setFailure(null)
    try {
      const value = await api<unknown>(`${AUTO_RELEASE_PATH}/control`, {
        method: 'POST',
        body: JSON.stringify({ enabled: target, reason: trimmed, password: secret, idempotency_key: key.current }),
      })
      onSaved(normalizeAutoReleaseStatus(value))
    } catch (error) {
      if (error instanceof ApiError && error.code === 'IDEMPOTENCY_CONFLICT') key.current = idempotency('unknown-auto-release-switch')
      setFailure(explainOperatorError(error, 'The switch could not be changed.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      titleId={titleId}
      title={target ? 'Turn automatic release ON' : stopDrain ? 'Stop Release all now' : 'Turn automatic release OFF'}
      description="Needs your administrator password and a written reason. The change is audited."
      onClose={() => { if (!busy) onClose() }}
      className="operator-action-dialog"
      returnFocusRef={returnFocusRef}
    >
      <form className="dialog-body unknown-auto-release-dialog" onSubmit={(event) => void submit(event)}>
        {target ? (
          <div className="info-copy" role="note">
            <Icon name="info" />
            <div>
              <p>ADD releases every “Held · CNIC on synced user” punch to Oracle by itself: up to {status.batch_size.toLocaleString()} at a time, at most every {status.min_interval_seconds.toLocaleString()} seconds, and it pauses while {status.in_flight_limit.toLocaleString()} are waiting for Oracle.</p>
              <p>ADD still checks every punch before it goes to Oracle. Anything that needs a person stays held.</p>
            </div>
          </div>
        ) : (
          <div className="message pattern-waiting" role="note">
            <Icon name="alert" />
            <div>
              <p><strong>ADD stops creating new release batches straight away.</strong> A batch being prepared at this moment is discarded.</p>
              <p>Punches already queued{status.progress.in_flight ? ` (${punchCount(status.progress.in_flight)} now)` : ''} still go to Oracle and are confirmed there. They cannot be unsent.</p>
              {stopDrain
                ? <p>This stops the Release all now that is running. Automatic release stays OFF; the rest of these punches stay held until it is turned ON or Release all is started again.</p>
                : <p>New punches of this kind stay held until this is turned back ON or someone clicks Release all now.</p>}
            </div>
          </div>
        )}
        <label>
          Audited reason
          <textarea
            value={reason}
            maxLength={REASON_MAX}
            required
            placeholder={`At least ${REASON_MIN} characters`}
            aria-describedby={`${titleId}-reason-count`}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        <p id={`${titleId}-reason-count`} className="operator-reason-count">
          {trimmed.length} / {REASON_MAX} characters{trimmed.length < REASON_MIN ? ` · ${REASON_MIN - trimmed.length} more needed` : ''}
        </p>
        <label>
          Administrator password
          <input type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
        </label>
        {failure && <OperatorFailureMessage failure={failure} />}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={!canSubmit}>
            <Icon name="shield" /> {busy ? 'Saving…' : target ? 'Turn ON' : stopDrain ? 'Stop Release all' : 'Turn OFF'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
