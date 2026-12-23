import { useEffect, useState, type ReactNode } from 'react'
import { Link, useInRouterContext, useLocation } from 'react-router-dom'
import { StatusBadge, dateTime, formatAlertDiagnostics, relativeTime, statusIcon, withPktTimes } from '../App'
import { Icon } from '../Icon'
import { plainWords } from '../lib/offlineReason'
import { zoneBeside } from '../lib/zoneText'
import { routePath } from '../routing'
import { alertStatePattern, humanizeStatus, normalizedStatus } from '../status'
import type { Alert, AlertPunch, HealthOperatorPolicy } from '../types'
import './DeviceHealth.css'
import { nextStep } from './problemWords'
import { withBase } from '../classic'

function RouterLink({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  const location = useLocation()
  // `from` lets the device drawer return to this page (with its filters) on close.
  return <Link to={to} className={className} state={{ from: `${location.pathname}${location.search}` }}>{children}</Link>
}

/**
 * An in-app link. Inside the router it navigates without reloading the app, so
 * the page keeps its filters, session and live connection. Outside a router
 * (isolated component tests) it is a plain link.
 */
export function AppLink({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  if (useInRouterContext()) return <RouterLink to={to} className={className}>{children}</RouterLink>
  return <a href={withBase(to)} className={className}>{children}</a>
}

const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null

// OPEN rows and legacy ACKNOWLEDGED rows are both active.
export const alertIsActive = (alert: Pick<Alert, 'state'>) =>
  ['OPEN', 'ACKNOWLEDGED'].includes(normalizedStatus(alert.state).toUpperCase())

export const alertIsAcknowledged = (alert: Pick<Alert, 'state' | 'acknowledged_at'>) =>
  normalizedStatus(alert.state).toUpperCase() === 'ACKNOWLEDGED' || Boolean(alert.acknowledged_at)

export const alertNeedsAction = (alert: Pick<Alert, 'state' | 'acknowledged_at'>) =>
  normalizedStatus(alert.state).toUpperCase() === 'OPEN' && !alert.acknowledged_at

// 'Acknowledged by X · time · note'
export function acknowledgementLine(alert: Alert) {
  const by = text(alert.acknowledged_by) || text(alert.details?.acknowledged_by)
  const note = text(alert.details?.acknowledgement_note)
  return [`Acknowledged${by ? ` by ${by}` : ''}`, alert.acknowledged_at ? dateTime(alert.acknowledged_at) : null, note]
    .filter(Boolean)
    .join(' · ')
}

// Reasons that people typed stay as they are; a bare code written by ADD reads as words.
const reasonWords = (reason: string) => reason === 'ROLE_CHANGED'
  ? 'the main and the backup device changed roles, so a new alert took its place'
  : /^[A-Z0-9]+(_[A-Z0-9]+)+$/.test(reason) ? humanizeStatus(reason).toLowerCase() : reason

// The resolution kind and actor are part of the diagnostics line; this line
// carries when it happened and the recorded reason.
export function resolutionLine(alert: Alert) {
  const details = alert.details?.resolution
  const resolution = alert.resolution || (details && typeof details === 'object' ? details as Record<string, unknown> : null)
  const at = alert.resolved_at || text(resolution?.at)
  const reason = text(resolution?.reason)
  return [at ? `Resolved ${dateTime(at)}` : 'Resolved', reason ? `Reason: ${reasonWords(reason)}` : null].filter(Boolean).join(' · ')
}

/**
 * When a saved card leaves, the cards below it move up under the mouse. For one
 * second no alert can be acknowledged, so a click that was meant for the old
 * card never hits an alert that nobody has read.
 */
export function useJustMoved() {
  const [moves, setMoves] = useState(0)
  useEffect(() => {
    if (!moves) return
    const timer = window.setTimeout(() => setMoves(0), 1_000)
    return () => window.clearTimeout(timer)
  }, [moves])
  return { justMoved: moves > 0, markMoved: () => setMoves((count) => count + 1) }
}

const PUNCHES_SHOWN = 5
const punchText = (row: AlertPunch) =>
  `${row.display_name || 'No name'}, user ID ${row.user_id}, ${dateTime(row.device_event_time)}, ${row.in_oracle ? 'already in Oracle' : 'not in Oracle yet'}`

// These alerts are settled on the Users page of the same device.
const SETTLED_ON_USERS = new Set(['DUPLICATE_USER_CNIC', 'HISTORY_BACKFILL_BLOCKED', 'USER_CNIC_FORMAT_SUSPECT'])

export function AlertCard({
  alert,
  device,
  headingLevel = 2,
  operator,
  busy = false,
  held = false,
  onAcknowledge,
  onResolve,
  children,
}: {
  alert: Alert
  device?: { connector_id: string; display_name: string; zone_id: string; removed?: boolean } | null
  headingLevel?: 2 | 3 | 4
  operator?: HealthOperatorPolicy | null
  busy?: boolean
  /** The list has just moved: Acknowledge waits a moment. */
  held?: boolean
  onAcknowledge?: (alert: Alert) => void
  onResolve?: (alert: Alert) => void
  children?: ReactNode
}) {
  const pattern = alertStatePattern(alert)
  const active = alertIsActive(alert)
  const acknowledged = active && alertIsAcknowledged(alert)
  const resolved = normalizedStatus(alert.state).toUpperCase() === 'RESOLVED'
  const refused = operator?.resolvable === false
  const diagnostics = formatAlertDiagnostics(alert.details || {}, alert)
  const plainTitle = plainWords(alert.plain_title)
  const step = active ? nextStep(alert) : null
  // ADD renews "last seen" rarely while a fault lasts (never for an offline device), so say that it is not over.
  // OPEN only: new reports of a fault go to the OPEN alert, never to an old ACKNOWLEDGED one.
  const notCleared = normalizedStatus(alert.state).toUpperCase() === 'OPEN' && operator?.refusal_code === 'ALERT_CONDITION_CURRENT'
  const deviceName = device && `${device.display_name}${zoneBeside(device.display_name, device.zone_id) && ` · ${device.zone_id}`}`
  const usersLink = active && device && !device.removed && SETTLED_ON_USERS.has(alert.code) && <> <AppLink to={routePath('users', device.connector_id)}>Open Users</AppLink></>
  const punches = alert.punches?.rows ?? []
  const punchTotal = alert.punches?.total ?? 0
  // Read aloud, every button says which alert of which device it is for.
  const spoken = device ? `${plainTitle || humanizeStatus(alert.code)} on ${device.display_name}` : ''
  const Heading = `h${headingLevel}` as 'h2' | 'h3' | 'h4'
  const titleId = `alert-${alert.id}-title`
  return (
    <article className={`alert-card pattern-${pattern}`} aria-labelledby={titleId}>
      <span className="alert-icon"><Icon name="alert" /></span>
      <div>
        <div className="alert-meta">
          <StatusBadge state={alert.severity} />
          {acknowledged && <span className="status-badge pattern-notice" data-pattern="notice"><Icon name={statusIcon.notice} /><span>Acknowledged</span></span>}
          {device && (device.removed
            ? <span className="alert-device-removed">{deviceName} (removed)</span>
            : <AppLink to={routePath('fleet', device.connector_id)}>{deviceName}</AppLink>)}
        </div>
        <Heading id={titleId}>{plainTitle || withPktTimes(alert.message)}</Heading>
        {step && <p className="alert-next"><strong>What to do:</strong> {step}{usersLink}</p>}
        <p>{plainTitle ? `${withPktTimes(alert.message)} · ` : ''}{alert.code} · First seen {dateTime(alert.first_seen_at)} · {notCleared ? 'Not cleared yet (last recorded ' : 'Last seen '}<time title={dateTime(alert.last_seen_at)}>{relativeTime(alert.last_seen_at)}</time>{notCleared ? ')' : ''}</p>
        {diagnostics && <p className="alert-diagnostics" aria-label="Safe alert diagnostics">{diagnostics}</p>}
        {punches.length > 0 && <p className="alert-annotation">{punchTotal === 1 ? 'Punch' : 'Punches'} to check: {punches.slice(0, PUNCHES_SHOWN).map(punchText).join(' · ')}</p>}
        {punches.length > PUNCHES_SHOWN && <details className="alert-annotation"><summary>and {(punchTotal - PUNCHES_SHOWN).toLocaleString()} more</summary>{punches.slice(PUNCHES_SHOWN).map(punchText).join(' · ')}{punchTotal > punches.length ? ` · ${punchTotal - punches.length} more ${punchTotal - punches.length === 1 ? 'is' : 'are'} not listed` : ''}</details>}
        {acknowledged && <p className="alert-annotation">{acknowledgementLine(alert)}</p>}
        {resolved && <p className="alert-annotation">{resolutionLine(alert)}</p>}
        {active && refused && operator?.refusal && <p className="alert-refusal" id={`alert-${alert.id}-refusal`}>{operator.refusal}{!step && usersLink}</p>}
      </div>
      <div className="alert-actions">
        {children}
        {alertNeedsAction(alert) && onAcknowledge && <button type="button" className={`button secondary${held ? ' is-held' : ''}`} disabled={busy} aria-label={spoken ? `${busy ? 'Acknowledging' : 'Acknowledge'} ${spoken}` : undefined} onClick={() => { if (!held) onAcknowledge(alert) }}><Icon name="check" /> {busy ? 'Acknowledging…' : 'Acknowledge'}</button>}
        {active && onResolve && <button
          type="button"
          className="button secondary"
          disabled={busy || refused}
          title={refused ? operator?.refusal ?? undefined : undefined}
          aria-label={spoken ? `Resolve ${spoken}` : undefined}
          aria-describedby={refused && operator?.refusal ? `alert-${alert.id}-refusal` : undefined}
          onClick={() => onResolve(alert)}
        ><Icon name="shield" /> Resolve…</button>}
        {!active && <StatusBadge state={alert.state} />}
      </div>
    </article>
  )
}
