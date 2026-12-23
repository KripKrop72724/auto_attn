import { memo } from 'react'
import { StatusBadge, dateTime, relativeTime, statusIcon } from '../../App'
import { operatorInitials } from '../../AppShell'
import { Icon } from '../../Icon'
import { humanizeStatus, type StatusPattern } from '../../status'
import type { AttendanceEvent } from '../../types'
import { CheckinNotifyPill } from '../CheckinNotification'
import { ForcedPill } from '../ManualForceRelease'
import { captureLabel, clockLabel, punchLabel } from './filters'
import { canSelectRow, isConfirmed, rowCnicLine, rowCnicNotLinked, rowCountedAs, rowDelivery, rowHold, rowNeedsLook, rowPerson, usersLink } from './rowModel'

type Toast = { notice: (message: string) => void; error: (message: string) => void }

const explainReleaseLock = (code: string) =>
  ({
    TARGET_CNIC_MISSING: 'Add a valid CNIC before release',
    TARGET_NOT_ACTIVE: 'Employee is not active',
    TARGET_SNAPSHOT_UNSTABLE: 'Terminal employee snapshot is unstable',
    IDENTITY_SNAPSHOT_UNSTABLE: 'Terminal employee snapshot is unstable',
    TARGET_DUPLICATE_CNIC_UNRESOLVED: 'Duplicate CNIC conflict must be resolved',
    CLOCK_NOT_OK: 'Invalid terminal time remains locked',
    QUARANTINED_INVALID_DEVICE_TIME: 'Invalid terminal time remains locked',
    QUARANTINED_INVALID_EVENT_UID: 'Invalid event UID remains locked',
    QUARANTINED_ORDS_REJECTED: 'Oracle-rejected punch remains locked',
    SOURCE_RECERTIFICATION_REQUIRED: 'Fresh terminal source certificate required',
    TERMINAL_RELEASE_IN_PROGRESS: 'Another release is active on this terminal',
  } as Record<string, string>)[code] || code.replaceAll('_', ' ').toLowerCase()

/**
 * Reasons that only say the old release review cannot be used here: it is switched
 * off, or the board was removed or is a backup. They do not lock the punch itself.
 */
const reviewOnlyLocks = new Set(['PREVIEW_DISABLED', 'CONNECTOR_REMOVED', 'BACKUP_READ_ONLY'])

const groupPattern: Record<string, StatusPattern> = {
  sent: 'confirmed', waiting: 'waiting', not_matched: 'blocked', set_aside: 'blocked', problem: 'blocked',
}

/**
 * Where the punch stands, in the words of the Status filter ("Held", "Sent to
 * Oracle"), so a row and the filter that lists it say the same thing. The
 * exact code stays one click away, under Details.
 */
function DeliveryBadge({ group, label }: { group: string; label: string }) {
  const pattern = groupPattern[group] || 'notice'
  return (
    <span className={`status-badge pattern-${pattern}`} data-pattern={pattern} aria-label={`Status: ${label}`} title={label}>
      <Icon name={statusIcon[pattern]} />
      <span>{label}</span>
    </span>
  )
}

export type AttendanceRowProps = {
  row: AttendanceEvent
  /** The name of the machine that holds this punch's serial today, when ADD knows it. */
  terminalName?: string
  /** The machine whose Users screen lists this person. */
  usersConnectorId?: string
  selected: boolean
  /** The selection is full: unticked rows cannot be added. */
  selectionFull: boolean
  /** Changes once a minute, so "received 3 minutes ago" keeps moving on a row nothing else changes. */
  minute: number
  onToggle: (row: AttendanceEvent) => void
  onSend: (row: AttendanceEvent) => void
  onReviewMachine: (row: AttendanceEvent) => void
  onNotifyChanged: () => void
  toast: Toast
  /** The punches whose details are open, kept by the page. */
  openedDetails: Set<string>
}

/**
 * One punch. Memoised: a list of a thousand rows re-renders only the rows
 * whose punch, tick or machine name changed, never all of them on a keystroke
 * or a fleet refresh. Every callback it is given must keep its identity.
 */
export const AttendanceRow = memo(function AttendanceRow({
  row, terminalName, usersConnectorId, selected, selectionFull, onToggle, onSend, onReviewMachine, onNotifyChanged, toast, openedDetails,
}: AttendanceRowProps) {
  const person = rowPerson(row)
  const confirmed = isConfirmed(row)
  const selectable = canSelectRow(row)
  const hold = rowHold(row)
  const delivery = rowDelivery(row)
  const attention = rowNeedsLook(row, person) || rowCountedAs(row) === 'held' || row.release_state === 'LOCKED'
  const when = dateTime(row.device_event_time)
  const reviewOnly = row.release_state === 'LOCKED' && reviewOnlyLocks.has(row.release_lock_reason || '')
  return (
    <article className={`attendance-event ${attention ? 'attendance-event-attention' : ''} ${selected ? 'is-selected' : ''}`} aria-label={`${person.name || 'Unknown identity'}, ${punchLabel(row.punch)}, ${when}`}>
      <label className="attendance-row-select" title={selectable || selected ? undefined : confirmed ? 'Already in Oracle' : hold ? 'Cannot be sent from here: see “Why held” under this punch' : undefined}><input type="checkbox" aria-label={`Select punch for user ${row.user_id} at ${when}`} checked={selected} disabled={!selected && (!selectable || selectionFull)} onChange={() => onToggle(row)} /></label>
      <div className="attendance-event-cell attendance-person" data-label="Employee">
        <span className="avatar">{operatorInitials(person.name)}</span>
        <span>
          <strong>{person.name || 'Unknown identity'}</strong>
          {person.source === 'MACHINE_USER' && <small className="attendance-name-source">from the machine user list</small>}
          {person.cnic
            ? <small><span>{person.cnic}</span><span className="attendance-user-id"> · User {row.user_id}</span></small>
            : <small>{rowCnicLine(row).split(/(\d{5}-\d{7}-\d)/).map((part, index) => (index % 2 ? <span key={index} className="attendance-cnic">{part}</span> : part))}</small>}
        </span>
      </div>
      <div className="attendance-event-cell" data-label="Event"><strong>{punchLabel(row.punch)}</strong><small>{when}<span className="attendance-received"> · received {relativeTime(row.received_at)}</span></small>{(row.clock_quality === 'DRIFTED' || row.clock_quality === 'INVALID') && <small className="attendance-clock-note attention-copy">{clockLabel(row.clock_quality)}</small>}</div>
      <div className="attendance-event-cell" data-label="Machine">
        <strong>{terminalName || row.device_serial || (row.source_connector ? `ADD device: ${row.source_connector.display_name}` : 'Machine not known')}</strong>
        {!row.device_serial && row.source_connector && <small>Zone today: {row.source_connector.zone_name || row.source_connector.zone_id}</small>}
        <small className={row.device_serial ? undefined : 'attention-copy'} title={terminalName ? undefined : row.terminal_provenance?.explanation}>{!row.device_serial ? 'Machine serial not saved with this punch' : terminalName ? row.device_serial : row.source_connector ? `ADD device: ${row.source_connector.display_name}` : 'ADD device not known'}</small>
      </div>
      <div className="attendance-event-cell attendance-status-stack" data-label="Capture"><StatusBadge state={captureLabel(row.source)} /><small title={row.clock_quality === 'UNKNOWN' ? 'ADD has no clock reading from this machine for that time.' : undefined} className={row.clock_quality === 'OK' ? '' : 'attention-copy'}>{clockLabel(row.clock_quality)}</small></div>
      <div className="attendance-event-cell attendance-status-stack" data-label="Oracle delivery">
        {row.force_release?.needs_attention
          ? <StatusBadge state="Needs attention" />
          : row.force_release && ['PENDING', 'IN_FLIGHT', 'FAILED_RETRYABLE'].includes(row.ords_status)
            ? <StatusBadge state="Waiting for Oracle" />
            : delivery
              ? <DeliveryBadge group={delivery.group} label={delivery.label} />
              : <StatusBadge state={row.ords_status} />}
        {rowCnicNotLinked(row, person) && <StatusBadge state="CNIC_NOT_LINKED" />}
        {row.force_release && <ForcedPill evidence={row.force_release} />}
        <CheckinNotifyPill row={row} toast={toast} onChanged={onNotifyChanged} />
        {row.release_state && row.release_state !== 'NOT_APPLICABLE' && !reviewOnly && <StatusBadge state={row.release_state_label || row.release_state} />}
        <small>{row.release_state === 'RELEASED' && row.effective_identity_downstream_confirmed_at ? `Oracle and downstream verified ${relativeTime(row.effective_identity_downstream_confirmed_at)}` : row.oracle_confirmed_at ? `${row.release_state && row.release_state !== 'NOT_APPLICABLE' ? 'Original disposition confirmed' : row.oracle_confirmation_path === 'PERIODIC_MEMBERSHIP_REVERIFY' ? 'Checked again' : 'Confirmed'} ${relativeTime(row.oracle_confirmed_at)}` : row.release_lock_reason && !reviewOnly ? explainReleaseLock(row.release_lock_reason) : delivery?.group === 'not_matched' ? 'Held by ADD' : delivery?.group === 'set_aside' ? 'Not sent' : 'Not confirmed yet'}</small>
        {row.release_state === 'ELIGIBLE' && row.release_connector_id && <button className="text-button" type="button" onClick={() => onReviewMachine(row)}>Review this machine's held punches</button>}
        {selectable && <button className="text-button" type="button" onClick={() => onSend(row)}>Send to Oracle</button>}
      </div>
      <details className="attendance-event-details" open={openedDetails.has(row.event_uid)} onToggle={(event) => { if (event.currentTarget.open) openedDetails.add(row.event_uid); else openedDetails.delete(row.event_uid) }}><summary aria-label={`View event details for ${person.name || `user ${row.user_id}`} at ${when}`} title="Event details"><Icon name="chevron" /><span>Details</span></summary><div><span><small>Terminal IDs</small><strong>UID {row.uid || '—'} · User {row.user_id}</strong></span><span><small>Captured / received</small><strong>{dateTime(row.captured_at)} / {dateTime(row.received_at)}</strong></span><span><small>Clock</small><strong>{clockLabel(row.clock_quality)}{row.clock_drift_seconds == null ? '' : ` · ${Math.round(row.clock_drift_seconds)} s difference`}</strong></span><span><small>Event UID</small><code>{row.event_uid}</code></span><span><small>Technical status</small><strong>{humanizeStatus(row.ords_status)}</strong></span><span><small>Release</small><strong>{(!reviewOnly && row.release_state_label) || 'Not released'}{row.latest_release_job_id ? ` · job ${row.latest_release_job_id}` : ''}</strong></span></div></details>
      {hold && !confirmed && (
        <p className={`attendance-hold attendance-hold-${hold.words.group.toLowerCase()}`}>
          <Icon name="info" />
          <span><strong>Why held:</strong> <span>{hold.why}</span> <strong>What to do:</strong> <span>{hold.todo}</span></span>
          {hold.words.group === 'FIX' && usersConnectorId && <a className="text-button" href={usersLink(usersConnectorId, row.user_id)} target="_blank" rel="noreferrer">Open this person in Users</a>}
        </p>
      )}
    </article>
  )
})
