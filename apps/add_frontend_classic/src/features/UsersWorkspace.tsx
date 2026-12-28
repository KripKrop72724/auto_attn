import {
  useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import './UsersWorkspace.css'
import { api, ApiError, passwordRejected, queryString } from '../api'
import {
  CommandProgress, Dialog, Metric, PageHeader, StatusBadge, USER_CHANGES, dateTime,
  idempotency, identityConflictText, leaseEnded, leaseEndText, outOfTimeText, relativeTime, statusPattern, terminalCommandStates, useToast,
  type HistoricalIdentityDialogState, type IdentityResolutionDialogState, type UserDialogState,
} from '../App'
import { operatorInitials } from '../AppShell'
import { Icon } from '../Icon'
import { AnchoredLayer } from '../AnchoredLayer'
import { humanizeStatus, nextStepAfter, plural } from '../status'
import { formatCnic, typedCnicDigits } from '../lib/cnic'
import { isSpareDevice, pickerDevices, spareDeviceCount } from '../lib/devicePickers'
import { deviceNameMatches } from '../lib/deviceSearch'
import { usePrinting } from '../lib/printing'
import { useShownTab } from '../lib/shownTab'
import { useThrottledRunner } from '../lib/throttle'
import { zoneBeside } from '../lib/zoneText'
import { useRemembered } from '../pageMemory'
import type {
  Command, Device, DeviceUser, HistoricalIdentityCandidate, HistoricalIdentityReport, IdentityConflictReport,
  IdentityIntegrity, Lease, PeopleSearchResponse, PeopleSearchRow, UserDeletionJob,
} from '../types'
import {
  BulkDeletionDialog, BulkDeletionProgress, HistoricalIdentityResolutionDialog,
  IdentityResolutionDialog, UserOperationDialog,
} from './Users'
import {
  CnicChangeProgress, CnicChangesSection, PastCnicsDialog, useCnicChanges, type CnicChangeFocus, type PastCnicsPerson,
} from './CnicChange'
import { usePopoverFocus } from './attendance/popover'

type UsersSection = 'directory' | 'identity' | 'history' | 'cnic'
type UsersDirectoryResponse = {
  rows: DeviceUser[]
  next_cursor: number | null
  device?: Device
  identity_integrity?: IdentityIntegrity
}
type UserSelectionValidationResponse = {
  rows: DeviceUser[]
  missing_user_keys: string[]
}
type DiagnosticKey = 'device' | 'identity' | 'history' | 'deletion'

const userSections: Array<{ id: UsersSection; label: string; icon: 'users' | 'alert' | 'shield' | 'edit' }> = [
  { id: 'directory', label: 'Directory', icon: 'users' },
  { id: 'identity', label: 'Identity review', icon: 'alert' },
  { id: 'history', label: 'Historical backlog', icon: 'shield' },
  { id: 'cnic', label: 'CNIC changes', icon: 'edit' },
]

// The same words in the filter list and on its chip.
const identityFilters: Array<[string, string]> = [
  ['COMPLETE', 'CNIC complete'],
  ['MISSING', 'CNIC missing or unresolved'],
  ['CONFLICT', 'CNIC conflict'],
  ['RESOLVED_ALIAS', 'Verified aliases'],
]

const isBulkSelectionEligible = (user: DeviceUser) =>
  user.privilege !== 14 && !user.read_only && !user.current_command_state

/** How buttons and messages call a person: by name, or by user ID when the terminal holds no name. */
const calledName = (user: DeviceUser) => user.display_name || `user ${user.user_id}`

const requestError = (reason: unknown, fallback: string) =>
  reason instanceof Error ? reason.message : fallback

// How a finished request is told to the person who asked for it.
const wasCancelled = (status: string) => status.startsWith('CANCEL')
const commandResult = (row: Command) => {
  const name = `${humanizeStatus(row.type)}${row.user_id ? ` (User ${row.user_id})` : ''}`
  if (row.status === 'SUCCEEDED') return `${name} is done. The machine confirmed it.${nextStepAfter(row.type)}`
  if (wasCancelled(row.status)) return `${name} was cancelled. Nothing was changed on the machine.`
  // Not confirmed in time is not the same as failed: the machine may still have done it.
  if (row.error_code === 'COMMAND_EXPIRED') return `${name}: ${outOfTimeText(row)}`
  const reason = row.error_message?.trim()
  const next = row.type === 'REFRESH_USERS' ? 'Press Sync from terminal again.'
    : USER_CHANGES.has(row.type) ? 'Press Sync from terminal and check before you try again.'
      : 'Check the machine before you try again.'
  return [`${name} did not work.`, reason && (/[.!?]$/.test(reason) ? reason : `${reason}.`), next].filter(Boolean).join(' ')
}

const isAbort = (reason: unknown) => reason instanceof DOMException && reason.name === 'AbortError'

// The server takes at most 500 users per validation and per deletion job
// (schemas.py UserSelectionValidationRequest / BulkUserDeleteRequest).
const MAX_BULK_DELETE = 500
const bulkLimitText = `One deletion job can remove at most ${MAX_BULK_DELETE} users. Delete this batch first, then select the rest.`

// While one of these runs, the server refuses every further change on the machine
// (MUTATING_COMMANDS in service.py). A plain sync is not one of them.
const CHANGING_COMMANDS = new Set([
  'CREATE_USER', 'UPDATE_USER', 'DELETE_USER', 'GRANT_TEMP_ADMIN', 'REVOKE_TEMP_ADMIN',
  'RESTART_ZKT', 'ESP_REBOOT', 'APPLY_CONFIG', 'PIN_TERMINAL_SERIAL',
])

// What happens to the held punches on one backlog card. ADD sends them by itself when exactly one
// person with this user ID and a CNIC is on the machine. Punches that carry saved HR details or a
// confirmation are only sent by a person.
const backlogHelp = (candidate: HistoricalIdentityCandidate) => !candidate.operator_actionable
  ? 'Nothing to press here. ADD sends these punches by itself when it is sure whose they are.'
  : candidate.resolution_path === 'ACTIVE_USER_ENRICHMENT'
    ? 'This person has no CNIC yet. Add the CNIC; ADD then sends these punches by itself.'
    : candidate.resolution_path === 'CURRENT_IDENTITY_EVIDENCE'
      ? 'This person has a CNIC now, so ADD sends these punches by itself. If you confirm them here, they wait for your approval first.'
      : 'Only HR can say whose punches these are. After saving they stay held until you send them by hand on the Attendance page.'

// A finished box that was closed stays closed on this computer; a newer one shows again.
type ClosableBox = 'deletion' | 'change'
const closedBoxKey = (box: ClosableBox, connectorId: string) => `add-closed-${box}:${connectorId}`
const isClosedBox = (box: ClosableBox, connectorId: string, id: string) => {
  try { return window.localStorage.getItem(closedBoxKey(box, connectorId)) === id } catch { return false }
}
const rememberClosedBox = (box: ClosableBox, connectorId: string, id: string) => {
  try { window.localStorage.setItem(closedBoxKey(box, connectorId), id) } catch { /* it comes back at the next read */ }
}
// Live updates arrive every 30 s, on window focus and on any fleet command.
// A background directory refresh runs at most this often.
const BACKGROUND_REFRESH_MS = 10_000

const CNIC_SEARCH_INCOMPLETE = 'This CNIC is on many devices and the search may be incomplete. Search by name or user ID instead.'

/** Where a CNIC is when the open terminal does not have it. Reserve boards keep old lists and are left out. */
const cnicElsewhere = (rows: PeopleSearchRow[], devices: Device[]) => {
  const places = rows.filter((row) => !row.is_spare).map((row) =>
    `${devices.find((device) => device.connector_id === row.connector_id)?.display_name || row.friendly_name || 'another terminal'} (user ${row.user_id})`)
  return places.length
    ? `ADD did not find this CNIC on this terminal. It is on ${places.slice(0, 3).join(', ')}${places.length > 3 ? ' and other terminals' : ''}. Press Change terminal above to go there.`
    : ''
}

// A backup (-DUP) ESP reads the same terminal as its main device but may not
// write to it; the server refuses writes with BACKUP_READ_ONLY. The payload
// shape is still settling, so read every field name the designs use.
type RedundancyPartner = { connector_id?: string | null; name?: string | null; display_name?: string | null; role?: string | null }
type DeviceRedundancy = {
  role?: string | null
  primary?: RedundancyPartner | null
  primary_connector_id?: string | null
  primary_display_name?: string | null
  primary_name?: string | null
  partners?: RedundancyPartner[] | null
}

function backupMainDevice(device: Device | undefined, devices: Device[]) {
  const redundancy = (device as (Device & { redundancy?: DeviceRedundancy | null }) | undefined)?.redundancy
  if (!device || String(redundancy?.role || '').toUpperCase() !== 'BACKUP') return null
  const partner = redundancy?.primary
    || redundancy?.partners?.find((item) => String(item.role || '').toUpperCase() === 'PRIMARY')
    || null
  const connectorId = partner?.connector_id || redundancy?.primary_connector_id || null
  const known = connectorId ? devices.find((item) => item.connector_id === connectorId) : undefined
  const name = known?.display_name || partner?.display_name || partner?.name || redundancy?.primary_display_name || redundancy?.primary_name || ''
  return { connectorId, name }
}

function TerminalPicker({
  devices,
  selectedDeviceId,
  detail,
  loading = false,
  open,
  onOpenChange,
  onSelect,
}: {
  devices: Device[]
  selectedDeviceId: string
  detail?: Device
  loading?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (id: string) => void
}) {
  const [query, setQuery] = useState('')
  const [showSpares, setShowSpares] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const cardRef = useRef<HTMLElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const selected = detail || devices.find((device) => device.connector_id === selectedDeviceId)
  const terminalName = selected?.zkt?.model || (selected?.firmware_family === 'hikvision' ? 'Hikvision terminal' : 'ZKT terminal')
  const spareCount = spareDeviceCount(devices)
  const matchesQuery = (device: Device) =>
    `${device.display_name} ${device.zone_name} ${device.zone_id} ${device.zkt?.serial || ''}`
      .toLowerCase()
      .includes(query.trim().toLowerCase()) || deviceNameMatches(device, query)
  const shown = pickerDevices(devices, { includeSpares: showSpares, keepId: selectedDeviceId }).filter(matchesQuery)
  const shownIds = new Set(shown.map((device) => device.connector_id))
  const hiddenSpareMatches = showSpares
    ? 0
    : devices.filter((device) => isSpareDevice(device) && !shownIds.has(device.connector_id) && matchesQuery(device)).length

  const focusSearch = () => window.setTimeout(() => searchRef.current?.focus(), 0)
  useEffect(() => {
    if (!open) setQuery('')
    // The list also opens by itself when no terminal is chosen. On a phone only the button puts
    // the cursor in the box, so the keyboard does not cover a list nobody asked for.
    else if (!window.matchMedia?.('(pointer: coarse)').matches) focusSearch()
  }, [open])

  const closePicker = useCallback((restoreFocus = true) => {
    onOpenChange(false)
    if (restoreFocus) window.setTimeout(() => triggerRef.current?.focus(), 0)
  }, [onOpenChange])
  const choose = (connectorId: string) => {
    closePicker()
    onSelect(connectorId)
  }

  // Enter opens a terminal only when it is the only one left or its full name was typed.
  const handleSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    const typed = query.trim().toLowerCase()
    const enter = event.key === 'Enter' && typed !== ''
    const sameName = shown.filter((device) => device.display_name.toLowerCase() === typed)
    const only = shown.length === 1 ? shown[0] : sameName.length === 1 ? sameName[0] : null
    if (enter && only) {
      event.preventDefault()
      choose(only.connector_id)
    } else if (enter || event.key === 'ArrowDown') {
      event.preventDefault()
      resultsRef.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus()
    } else if (event.key === 'Escape') closePicker()
  }

  const moveOptionFocus = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const options = Array.from(resultsRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') || [])
    let target = index
    if (event.key === 'ArrowDown') target = Math.min(options.length - 1, index + 1)
    else if (event.key === 'ArrowUp') target = Math.max(0, index - 1)
    else if (event.key === 'Home') target = 0
    else if (event.key === 'End') target = options.length - 1
    else if (event.key === 'Escape') { event.preventDefault(); closePicker(); return }
    else return
    event.preventDefault()
    options[target]?.focus()
  }

  // The list stands after the card, not inside it: React knows the card only once everything
  // inside it is drawn, and a list that is not placed yet is hidden and cannot take the cursor.
  return (
    <>
    <section ref={cardRef} className={`terminal-picker panel ${open ? 'is-open' : ''}`} aria-label="Selected terminal">
      <div className="terminal-picker-current">
        <span className="terminal-picker-icon"><Icon name="server" /></span>
        <div>
          <strong title={selected?.display_name}>{selected?.display_name || (loading ? 'Loading the chosen terminal…' : 'Choose a terminal')}</strong>
          <span>{selected ? [zoneBeside(selected.display_name, selected.zone_name), selected.zkt?.serial || 'Serial pending', terminalName, selected.zkt?.ip_address].filter(Boolean).join(' · ') : loading ? 'Please wait a moment.' : 'Search the authorized national fleet by name, zone, or serial'}</span>
        </div>
        {selected && <dl className="terminal-picker-facts">
          <div><dt>Snapshot</dt><dd>{selected.zkt?.snapshot_complete ? 'Complete' : 'Pending'}</dd></div>
          <div><dt>Last contact</dt><dd>{relativeTime(selected.last_seen_at)}</dd></div>
        </dl>}
        {selected && <StatusBadge state={isSpareDevice(selected) ? 'SPARE' : selected.state} live={!isSpareDevice(selected) && selected.connected} />}
        <button ref={triggerRef} className={`button ${selected || loading ? 'secondary' : 'primary'}`} type="button" aria-expanded={open} aria-haspopup="listbox" aria-controls={open ? 'authorized-terminal-options' : undefined} onClick={() => { onOpenChange(!open); if (!open) focusSearch() }}><Icon name="search" /> {selected || loading ? 'Change terminal' : 'Select terminal'}</button>
      </div>
    </section>
      {open && (
        <AnchoredLayer
          anchorRef={cardRef}
          className="terminal-picker-layer"
          matchAnchor
          mobileSheet
          preferredWidth={560}
          onDismiss={(reason) => closePicker(reason === 'escape')}
        >
          <div className="terminal-picker-popover" aria-label="Choose an authorized terminal">
          <label className="search-field"><span className="sr-only">Search terminals</span><Icon name="search" /><input ref={searchRef} type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={handleSearchKey} placeholder="Search terminal, zone, or serial" /></label>
          {spareCount > 0 && <label className="check-row terminal-picker-spares"><input type="checkbox" checked={showSpares} onChange={(event) => setShowSpares(event.target.checked)} /> Show spare devices ({spareCount.toLocaleString()})</label>}
          <div id="authorized-terminal-options" ref={resultsRef} className="terminal-picker-results" role={shown.length ? 'listbox' : 'status'} aria-label="Authorized terminals">
            {shown.map((device, index) => (
              <button
                key={device.connector_id}
                type="button"
                role="option"
                aria-selected={device.connector_id === selectedDeviceId}
                onKeyDown={(event) => moveOptionFocus(event, index)}
                onClick={() => choose(device.connector_id)}
              >
                <span><strong title={device.display_name}>{device.display_name}</strong><small>{[zoneBeside(device.display_name, device.zone_name), device.zkt?.serial || 'Serial pending'].filter(Boolean).join(' · ')}</small></span>
                <span><StatusBadge state={isSpareDevice(device) ? 'SPARE' : device.state} /><small>{device.zkt?.user_count == null ? 'Users pending' : plural(device.zkt.user_count, 'user')} · {relativeTime(device.last_seen_at)}</small></span>
                {device.connector_id === selectedDeviceId ? <Icon name="check" /> : <Icon name="chevron" />}
              </button>
            ))}
            {!devices.length && <div className="empty-state compact is-loading"><Icon name="refresh" /><p>Loading terminals…</p></div>}
            {devices.length > 0 && !shown.length && <div className="empty-state compact"><Icon name="search" /><p>{hiddenSpareMatches
              ? `No active terminals match. ${hiddenSpareMatches.toLocaleString()} spare ${hiddenSpareMatches === 1 ? 'device matches' : 'devices match'}: tick Show spare devices to see ${hiddenSpareMatches === 1 ? 'it' : 'them'}.`
              : 'No authorized terminals match this search.'}</p></div>}
          </div>
          </div>
        </AnchoredLayer>
      )}
    </>
  )
}

/** What the “…” button opens. It is drawn at the end of the page, so the keyboard is brought in and stays until it is closed. */
function UserActionPanel({ label, children }: { label: string; children: ReactNode }) {
  const panelRef = useRef<HTMLDivElement>(null)
  const firstRef = useRef<HTMLElement | null>(null)
  useEffect(() => { firstRef.current = panelRef.current?.querySelector<HTMLElement>('button:not([disabled])') || null }, [])
  usePopoverFocus(panelRef, firstRef)
  return <div ref={panelRef} className="user-action-menu-panel" role="group" aria-label={label} tabIndex={-1}>{children}</div>
}

function UserActionMenu({
  user,
  canEdit,
  canLease,
  canDelete,
  editReason,
  leaseReason,
  deleteReason,
  onEdit,
  onLease,
  onPastCnics,
  pastCnicsNote,
  onDelete,
}: {
  user: DeviceUser
  canEdit: boolean
  canLease: boolean
  canDelete: boolean
  editReason: string
  leaseReason: string
  deleteReason: string
  onEdit: () => void
  onLease: () => void
  /** Missing when it cannot be used here; the note then says why. */
  onPastCnics?: () => void
  pastCnicsNote: string
  onDelete: () => void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const runAction = (action: () => void) => {
    setOpen(false)
    triggerRef.current?.focus()
    action()
  }
  const name = calledName(user)
  // Said once: not again when another entry of the menu already gives the same reason.
  const shownReasons = [!canLease && leaseReason, !onPastCnics && pastCnicsNote, !canDelete && deleteReason]
  return (
    <div className="user-row-actions">
      <button className="button secondary small user-edit-action" type="button" aria-label={`Edit ${name}`} disabled={!canEdit} title={!canEdit ? editReason : undefined} onClick={onEdit}><Icon name="edit" /> Edit</button>
      <button ref={triggerRef} className="icon-button user-more-action" type="button" aria-label={`More actions for ${name}`} title="More actions" aria-expanded={open} onClick={() => setOpen((value) => !value)}><Icon name="more" /></button>
      {open && <AnchoredLayer anchorRef={triggerRef} className="user-action-layer" mobileSheet preferredWidth={290} onDismiss={(reason) => { setOpen(false); if (reason === 'escape') triggerRef.current?.focus() }}>
        <UserActionPanel label={`Actions for ${name}`}>
          <button type="button" aria-label={`Enrollment access for ${name}`} disabled={!canLease} onClick={() => runAction(onLease)}><Icon name="shield" /><span><strong>Enrollment access</strong><small>{canLease ? 'Makes this person administrator for 10 minutes' : leaseReason}</small></span></button>
          <button type="button" aria-label={`Past CNICs of ${name}`} disabled={!onPastCnics} onClick={() => { if (onPastCnics) runAction(onPastCnics) }}><Icon name="clock" /><span><strong>Past CNICs…</strong><small>{pastCnicsNote}</small></span></button>
          <button type="button" className="danger-action" aria-label={`Delete ${name}`} disabled={!canDelete} onClick={() => runAction(onDelete)}><Icon name="trash" /><span><strong>Delete user</strong><small>{canDelete ? 'Preserves attendance and identity history' : deleteReason}</small></span></button>
          {!canEdit && !shownReasons.includes(editReason) && <p className="user-action-note">Edit is off. {editReason}</p>}
        </UserActionPanel>
      </AnchoredLayer>}
    </div>
  )
}

/** “Hamza Awan (User 2)”, so nobody ends the wrong person's access. */
const leasePerson = (lease: Lease) =>
  [lease.user_display_name, lease.user_id && `(User ${lease.user_id})`].filter(Boolean).join(' ')

// The names only give a hint; HR decides whether it is one person.
const cnicGroupWords: Record<string, string> = {
  EXACT_NAME_MATCH: 'Same name',
  POSSIBLE_NAME_VARIANT: 'Names look alike. Check with HR',
  MIXED_NAMES_HIGH_RISK: 'Different names. Check with HR first',
  CONFIRM_SAME_EMPLOYEE: 'Probably one person added twice. If HR agrees, confirm it.',
  HR_IDENTITY_REVIEW: 'Ask HR whose CNIC this is, then correct the wrong one.',
}
const groupWords = (code: string) => cnicGroupWords[code] || code.replaceAll('_', ' ')

function LeaseRevokeDialog({
  device,
  onClose,
  onCommand,
  toast,
}: {
  device: Device
  onClose: () => void
  onCommand: (command: Command) => void
  toast: ReturnType<typeof useToast>
}) {
  const lease = device.active_lease
  const [confirmation, setConfirmation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  if (!lease) return null
  const revoke = async () => {
    setBusy(true)
    setError('')
    try {
      const response = await api<{ command: Command }>(`/api/v1/admin-leases/${lease.lease_id}/revoke`, { method: 'POST', body: '{}' })
      onCommand(response.command)
      toast.notice('Saved. The access ends when the machine confirms it.')
      onClose()
    } catch (reason) {
      setError(requestError(reason, 'Enrollment access could not be revoked.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog titleId="revoke-enrollment-access-title" title="Revoke enrollment access" description="End the temporary administrator access before its 10 minutes are over." onClose={() => { if (!busy) onClose() }}>
      <form className="dialog-body" onSubmit={(event) => { event.preventDefault(); void revoke() }}>
        <div className="destructive-copy pattern-blocked"><Icon name="shield" /><div><h3>{device.display_name}</h3><p>{leasePerson(lease) && <><strong>{leasePerson(lease)}</strong> · </>}Access {humanizeStatus(lease.state).toLowerCase()} · {leaseEndText(lease.expires_at, lease.state)}</p><p>The terminal will verify that the user returned to regular access.</p></div></div>
        <label>Type “REVOKE ACCESS”<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions"><button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button><button className="button destructive" type="submit" disabled={busy || confirmation.trim() !== 'REVOKE ACCESS'}>{busy ? 'Queuing revocation…' : 'Revoke access'}</button></footer>
      </form>
    </Dialog>
  )
}

function TerminalSerialConfirmationDialog({
  device,
  onClose,
  onAccepted,
  toast,
}: {
  device: Device
  onClose: () => void
  onAccepted: (device: Device, command: Command) => void
  toast: ReturnType<typeof useToast>
}) {
  const serial = device.zkt?.serial || ''
  const migratedBindingWithoutPin = device.zkt?.terminal_binding_state === 'CONFIRMED'
    && !device.zkt.expected_serial
    && device.zkt.confirmed_serial === serial
    && device.zkt.serial_confirmed_by === 'MIGRATED_PREEXISTING'
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const confirm = async () => {
    if (!serial || !password || busy) return
    setBusy(true)
    setError('')
    try {
      const response = await api<{ device: Device; command: Command }>(
        `/api/v1/devices/${device.connector_id}/terminal-binding/confirm`,
        {
          method: 'POST',
          body: JSON.stringify({
            observed_serial: serial,
            password,
            idempotency_key: idempotency('terminal-serial-confirmation'),
          }),
        },
      )
      onAccepted(response.device, response.command)
      toast.notice(device.connected
        ? 'Terminal serial confirmation is queued for authenticated device verification.'
        : 'Terminal serial confirmation is queued and will continue when the ADD device reconnects.')
      onClose()
    } catch (reason) {
      if (passwordRejected(reason)) setPassword('')
      setError(requestError(reason, 'Terminal serial confirmation could not be queued.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      titleId="confirm-terminal-serial-title"
      title={migratedBindingWithoutPin ? 'Verify migrated terminal binding' : 'Confirm physical terminal'}
      description="Authorize the observed terminal serial with your ADD administrator password."
      onClose={() => { if (!busy) onClose() }}
    >
      <form className="dialog-body terminal-confirmation-dialog" onSubmit={(event) => { event.preventDefault(); void confirm() }}>
        <div className="terminal-confirmation-evidence pattern-waiting">
          <span className="terminal-confirmation-symbol"><Icon name="shield" /></span>
          <div>
            <p className="eyebrow">AUTHENTICATED TERMINAL EVIDENCE</p>
            <h3>{device.display_name}</h3>
            <p>{device.zkt?.model || 'ZKT terminal'} · {device.zkt?.ip_address || 'IP not reported'}</p>
          </div>
          <StatusBadge state={device.connected ? 'CONNECTED' : 'OFFLINE · WILL QUEUE'} live={device.connected} />
        </div>
        <div className="terminal-serial-readout">
          <span><small>Observed ZKT serial</small><code>{serial}</code></span>
          <Icon name="check" />
        </div>
        <div className="terminal-confirmation-copy">
          <Icon name="alert" />
          <p>Confirm only if this serial belongs to the terminal at <strong>{device.zone_name}</strong>. The ESP must store and acknowledge the serial before the binding can be used for HIL. User editing resumes after the existing safety checks.</p>
        </div>
        {!device.connected && <div className="message pattern-waiting"><Icon name="refresh" /><span>The ADD device is offline. Keep it powered and connected; this authorization remains queued for up to 10 minutes.</span></div>}
        <label>ADD administrator password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions"><button className="button secondary" type="button" disabled={busy} onClick={onClose}>Cancel</button><button className="button primary" type="submit" disabled={!password || busy}>{busy ? 'Authorizing…' : 'Confirm terminal serial'}</button></footer>
      </form>
    </Dialog>
  )
}

export function UsersView({
  devices,
  selectedDeviceId,
  onSelectDevice,
  revision,
  toast,
  refreshFleet,
}: {
  devices: Device[]
  selectedDeviceId: string
  onSelectDevice: (id: string) => void
  revision: number
  toast: ReturnType<typeof useToast>
  refreshFleet: () => Promise<void>
}) {
  // The person an Attendance link asks for (/users/<terminal>?user_id=<id>). Kept here after the
  // address is cleaned on closing, so the list and its search stay as they are.
  const addressUserId = new URLSearchParams(window.location.search).get('user_id')?.trim() || ''
  const linkedUser = useRef({ device: selectedDeviceId, userId: addressUserId })
  if (addressUserId || linkedUser.current.device !== selectedDeviceId) {
    linkedUser.current = { device: selectedDeviceId, userId: addressUserId }
  }
  const requestedUserId = linkedUser.current.userId
  const selectedFromFleet = devices.find((device) => device.connector_id === selectedDeviceId)
  const [deviceDetail, setDeviceDetail] = useState<Device | null>(null)
  // The fleet list hears every contact; the full answer for one machine is read about once a minute.
  // Take the contact facts from the newer answer, so the card and the list below it always agree.
  const selected = useMemo(() => {
    if (deviceDetail?.connector_id !== selectedDeviceId) return selectedFromFleet
    if (!selectedFromFleet || !(Date.parse(selectedFromFleet.snapshot_at || '') > Date.parse(deviceDetail.snapshot_at || ''))) return deviceDetail
    const { state, connected, last_seen_at } = selectedFromFleet
    return { ...deviceDetail, state, connected, last_seen_at }
  }, [deviceDetail, selectedDeviceId, selectedFromFleet])
  const [section, setSection] = useState<UsersSection>('directory')
  const [pickerOpen, setPickerOpen] = useState(!selectedDeviceId)
  const [rows, setRows] = useState<DeviceUser[]>([])
  const [integrity, setIntegrity] = useState<IdentityIntegrity | null>(null)
  const [conflictReport, setConflictReport] = useState<IdentityConflictReport | null>(null)
  const [historicalReport, setHistoricalReport] = useState<HistoricalIdentityReport | null>(null)
  const [latestDeletionJob, setDeletionJob] = useState<UserDeletionJob | null>(null)
  // A late answer about another machine never shows on this machine's page.
  const deletionJob = latestDeletionJob?.connector_id === selectedDeviceId ? latestDeletionJob : null
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  // Back brings the search and the filters back. In memory only, like the CNIC in it.
  const [query, setQuery] = useRemembered('users.query', requestedUserId)
  const [cnicInput, setCnicInput] = useRemembered('users.cnic', '')
  const [cnicLeft, setCnicLeft] = useState(false)
  // Only a complete CNIC is a filter. While it is being typed the list, the other filters and live updates go on as usual.
  const cnicQuery = cnicInput.length === 13 ? cnicInput : ''
  const cnicUnfinished = Boolean(cnicInput) && !cnicQuery
  const [identity, setIdentity] = useRemembered('users.identity', 'ALL')
  const [role, setRole] = useRemembered('users.role', 'ALL')
  const openedFor = useRef(`${selectedDeviceId} ${requestedUserId}`)
  const [loadingDirectory, setLoadingDirectory] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false)
  // Only a press on the button sets these: live updates call the same functions and stay quiet.
  const [refreshingView, setRefreshingView] = useState(false)
  const [startingSync, setStartingSync] = useState(false)
  const [directoryError, setDirectoryError] = useState('')
  const [cnicNotice, setCnicNotice] = useState('')
  const [diagnosticErrors, setDiagnosticErrors] = useState<Partial<Record<DiagnosticKey, string>>>({})
  // A machine is chosen, but neither the device list nor the machine itself has arrived yet.
  const loadingSelected = Boolean(selectedDeviceId) && !selected && !devices.length && !diagnosticErrors.device
  const [dialog, setDialog] = useState<UserDialogState>(null)
  const [resolutionDialog, setResolutionDialog] = useState<IdentityResolutionDialogState>(null)
  const [historicalDialog, setHistoricalDialog] = useState<HistoricalIdentityDialogState>(null)
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false)
  const [validatingSelection, setValidatingSelection] = useState(false)
  const [revokeLeaseOpen, setRevokeLeaseOpen] = useState(false)
  const [serialConfirmationOpen, setSerialConfirmationOpen] = useState(false)
  const [command, setCommand] = useState<Command | null>(null)
  const [closedChange, setClosedChange] = useState('')
  // CNIC changes: past attendance being corrected after a person's CNIC changed.
  const cnicChanges = useCnicChanges(selectedDeviceId, revision)
  const refreshCnicChanges = cnicChanges.refresh
  // Kept here, also when a progress card asked for it: the card can go away while the window is in use.
  const [pastCnics, setPastCnics] = useState<PastCnicsPerson | null>(null)
  // What a progress card asked the CNIC changes section to show. The section
  // takes it over and it is forgotten here, so it is not applied again later.
  const [cnicChangeFocus, setCnicChangeFocus] = useState<CnicChangeFocus | null>(null)
  const cnicChangeFocusToken = useRef(0)
  const forgetCnicChangeFocus = useCallback(() => setCnicChangeFocus(null), [])
  const [selectedUserKeys, setSelectedUserKeys] = useState<Set<string>>(new Set())
  const [, setLeaseClock] = useState(0)
  const directoryRequest = useRef<AbortController | null>(null)
  const appendRequest = useRef<AbortController | null>(null)
  const backgroundRequest = useRef<AbortController | null>(null)
  const rowsRef = useRef<DeviceUser[]>([])
  rowsRef.current = rows
  // Read by findByCnic. As a dependency, every fleet update would load the list again.
  const devicesRef = useRef(devices)
  devicesRef.current = devices
  // A refresh asked for while a load is in flight runs once that load settles.
  const pendingRefresh = useRef<'full' | 'light' | null>(null)
  const nextCursorRef = useRef<number | null>(null)
  nextCursorRef.current = nextCursor
  const refreshInPlaceRef = useRef<(mode: 'full' | 'light') => Promise<void>>(async () => {})
  const [directoryReady, setDirectoryReady] = useState(false)
  const [enrichingKey, setEnrichingKey] = useState('')
  const [pollRetry, setPollRetry] = useState(0)
  const [deletionRetry, setDeletionRetry] = useState(0)
  const syncRequest = useRef<{ device: string; key: string } | null>(null)
  const diagnosticsRequest = useRef<AbortController | null>(null)
  const knownUsers = useRef<Map<string, DeviceUser>>(new Map())
  const activeTerminalId = useRef(selectedDeviceId)
  activeTerminalId.current = selectedDeviceId
  const [pageScrollbar, setPageScrollbar] = useState(0)
  const selectEligibleRowsRef = useRef<HTMLInputElement>(null)
  const revisionRef = useRef(revision)
  // Remembered too: Back to a page that an Attendance link opened must not open the person again.
  const [openedRequestedUser, setOpenedRequestedUser] = useRemembered('users.openedLink', '')
  const userTableRef = useRef<HTMLDivElement>(null)
  // A long list keeps only the rows near the screen in the page; paper gets every loaded row.
  const printing = usePrinting(userTableRef)
  const virtualRows = rows.length >= 200 && !printing
  const userVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => userTableRef.current,
    estimateSize: () => 92,
    overscan: 10,
    enabled: virtualRows,
  })

  // The filter the rows on screen belong to.
  const directoryFilter = JSON.stringify([selectedDeviceId, query, cnicQuery, identity, role])
  const rowsFilter = useRef('')
  // A CNIC typed or pasted in the main search box (with or without dashes) is
  // looked up like one in the CNIC box. A user ID from the address is not.
  const typedCnic = query.replace(/[\s-]/g, '')
  const queryIsCnic = /^\d{13}$/.test(typedCnic) && query !== requestedUserId
  const cnicLookup = cnicQuery || (queryIsCnic ? typedCnic : '')
  const twoCnics = queryIsCnic && Boolean(cnicQuery) && cnicQuery !== typedCnic

  // The directory's `device` is a slim fleet row. Only GET /devices/{id}
  // carries the running command, enrollment lease and health, so a directory
  // answer may refresh the basics but must never remove those.
  const mergeDirectoryDevice = useCallback((directoryDevice?: Device) => {
    if (!directoryDevice) return
    setDeviceDetail((current) => (current && current.connector_id === directoryDevice.connector_id
      ? {
          ...current,
          ...directoryDevice,
          active_command: current.active_command,
          active_lease: current.active_lease,
          health: current.health ?? directoryDevice.health,
        }
      : directoryDevice))
  }, [])

  const pruneSelection = useCallback((fresh: DeviceUser[]) => {
    fresh.forEach((row) => knownUsers.current.set(row.user_key, row))
    setSelectedUserKeys((current) => {
      const next = new Set(current)
      fresh.forEach((row) => {
        if (!isBulkSelectionEligible(row)) next.delete(row.user_key)
      })
      return next.size === current.size && [...next].every((key) => current.has(key)) ? current : next
    })
  }, [])

  const fetchUsersPage = useCallback((search: string, cursor: number | undefined, limit: number, signal: AbortSignal) =>
    api<UsersDirectoryResponse>(`/api/v2/devices/${selectedDeviceId}/users${queryString({
      q: search,
      identity: identity === 'ALL' ? undefined : identity,
      privilege: role === 'ALL' ? undefined : role,
      cursor,
      limit,
    })}`, { signal }), [identity, role, selectedDeviceId])

  // An exact CNIC never goes into a URL (URLs land in the proxy and API access
  // logs). The people search takes it in a POST body and returns the user IDs
  // on each device; the rows are then read by user ID.
  const findByCnic = useCallback(async (signal: AbortSignal): Promise<UsersDirectoryResponse & { notice: string }> => {
    const search = await api<PeopleSearchResponse>('/api/v2/people/search', {
      method: 'POST',
      body: JSON.stringify({ q: cnicLookup, connector_id: selectedDeviceId }),
      signal,
    })
    const searchRows = search.rows || []
    const userIds = [...new Set(searchRows
      .filter((row) => row.connector_id === selectedDeviceId)
      .map((row) => row.user_id))]
    // The people search is capped fleet-wide. A CNIC enrolled on many devices
    // may be cut off before this terminal: say so instead of "no match".
    const incomplete = !userIds.length && Boolean(search.limit) && searchRows.length >= Number(search.limit)
    const notice = incomplete ? CNIC_SEARCH_INCOMPLETE : cnicElsewhere(search.elsewhere || [], devicesRef.current)
    const text = queryIsCnic ? '' : query.trim().toLowerCase()
    const matchesQuery = (row: DeviceUser) => !text
      || `${row.display_name} ${row.user_id} ${row.uid}`.toLowerCase().includes(text)
    const found = new Map<string, DeviceUser>()
    let last: UsersDirectoryResponse | null = null
    for (const userId of userIds) {
      let cursor: number | undefined
      for (let page = 0; page < 10; page += 1) {
        const response = await fetchUsersPage(userId, cursor, 500, signal)
        last = response
        const matches = response.rows.filter((row) => row.user_id === userId)
        matches.filter(matchesQuery).forEach((row) => found.set(row.user_key, row))
        if (matches.length || !response.next_cursor) break
        cursor = response.next_cursor
      }
    }
    return { rows: [...found.values()], next_cursor: null, device: last?.device, identity_integrity: last?.identity_integrity, notice }
  }, [cnicLookup, fetchUsersPage, query, queryIsCnic, selectedDeviceId])

  // Explicit load: the first page for new filters (replace) or the next page (append).
  const loadDirectory = useCallback(async (cursor?: number, append = false) => {
    if (!selectedDeviceId) { setRows([]); setIntegrity(null); setNextCursor(null); return }
    backgroundRequest.current?.abort()
    backgroundRequest.current = null
    if (!append) {
      directoryRequest.current?.abort()
      if (appendRequest.current) {
        // The aborted "Load more" can no longer clear its own spinner.
        appendRequest.current.abort()
        appendRequest.current = null
        setLoadingMore(false)
      }
      setDirectoryReady(false)
      setCnicNotice('')
    } else if (directoryRequest.current) {
      return
    }
    const controller = new AbortController()
    const owner = append ? appendRequest : directoryRequest
    owner.current?.abort()
    owner.current = controller
    if (append) setLoadingMore(true)
    else setLoadingDirectory(true)
    setDirectoryError('')
    try {
      const response = cnicLookup && !append
        ? await findByCnic(controller.signal)
        : await fetchUsersPage(query, cursor, 200, controller.signal)
      if (controller.signal.aborted || owner.current !== controller) return
      pruneSelection(response.rows)
      // rowsRef is kept current here so a refresh that runs right after this
      // load (see finally) counts the rows just added.
      const current = rowsRef.current
      const known = new Set(current.map((row) => row.user_key))
      rowsRef.current = append ? [...current, ...response.rows.filter((row) => !known.has(row.user_key))] : response.rows
      setRows(rowsRef.current)
      if (!append) setCnicNotice('notice' in response ? String(response.notice) : '')
      setNextCursor(response.next_cursor ?? null)
      if (response.identity_integrity) setIntegrity(response.identity_integrity)
      mergeDirectoryDevice(response.device)
      if (!append) { rowsFilter.current = directoryFilter; setDirectoryReady(true) }
    } catch (reason) {
      if (isAbort(reason) || owner.current !== controller) return
      // The rows on screen answer the previous filter; do not leave them under the new one.
      if (!append && rowsFilter.current !== directoryFilter) { rowsRef.current = []; setRows([]); setNextCursor(null) }
      setDirectoryError(requestError(reason, 'The terminal directory could not be loaded.'))
    } finally {
      if (owner.current === controller) {
        owner.current = null
        if (append) setLoadingMore(false)
        else setLoadingDirectory(false)
        const pending = pendingRefresh.current
        if (pending && !directoryRequest.current && !appendRequest.current) {
          pendingRefresh.current = null
          void refreshInPlaceRef.current(pending)
        }
      }
    }
  }, [cnicLookup, directoryFilter, fetchUsersPage, findByCnic, mergeDirectoryDevice, pruneSelection, query, selectedDeviceId])

  // Background refresh: re-read the rows already on screen in place. Loaded
  // pages, scroll position and selection stay; only a filter or terminal
  // change resets. "full" (Refresh view, a finished command or job) re-reads
  // every loaded row. "light" (live updates) reads one page and merges it,
  // so a big loaded list does not cost a full directory scan per page.
  const refreshDirectoryInPlace = useCallback(async (mode: 'full' | 'light' = 'full') => {
    // A late answer to a change on the machine before must not put that machine's people here.
    if (!selectedDeviceId || activeTerminalId.current !== selectedDeviceId) return
    // A reset or "Load more" in flight is never cancelled: run this after it.
    if (directoryRequest.current || appendRequest.current) {
      if (pendingRefresh.current !== 'full') pendingRefresh.current = mode
      return
    }
    backgroundRequest.current?.abort()
    const controller = new AbortController()
    backgroundRequest.current = controller
    try {
      let collected: DeviceUser[] = []
      let next: number | null = null
      let last: UsersDirectoryResponse | null = null
      let notice = ''
      if (cnicLookup) {
        const found = await findByCnic(controller.signal)
        last = found
        collected = found.rows
        notice = found.notice
      } else if (mode === 'light') {
        const loaded = rowsRef.current
        const response = await fetchUsersPage(query, undefined, Math.min(500, Math.max(200, loaded.length)), controller.signal)
        last = response
        next = response.next_cursor ?? null
        if (next == null) {
          collected = response.rows
        } else {
          // Rows are in id order and the cursor is the last id read: the fresh
          // page replaces every loaded row up to that id; later rows stay.
          const covered = next
          const fresh = new Set(response.rows.map((row) => row.user_key))
          collected = [...response.rows, ...loaded.filter((row) => row.id > covered && !fresh.has(row.user_key))]
          const loadedTail = loaded.length ? loaded[loaded.length - 1].id : covered
          next = loadedTail > covered ? nextCursorRef.current : covered
        }
      } else {
        const target = Math.max(rowsRef.current.length, 1)
        const seen = new Set<string>()
        let cursor: number | undefined
        do {
          const response = await fetchUsersPage(query, cursor, Math.min(500, Math.max(200, target - collected.length)), controller.signal)
          if (controller.signal.aborted) return
          response.rows.forEach((row) => {
            if (seen.has(row.user_key)) return
            seen.add(row.user_key)
            collected.push(row)
          })
          last = response
          next = response.next_cursor ?? null
          cursor = next ?? undefined
        } while (next && collected.length < target)
      }
      if (controller.signal.aborted || backgroundRequest.current !== controller) return
      pruneSelection(collected)
      rowsRef.current = collected
      setRows(collected)
      rowsFilter.current = directoryFilter
      setNextCursor(next)
      setDirectoryError('')
      if (cnicLookup) setCnicNotice(notice)
      if (last?.identity_integrity) setIntegrity(last.identity_integrity)
      mergeDirectoryDevice(last?.device)
    } catch (reason) {
      if (isAbort(reason) || backgroundRequest.current !== controller) return
      // Keep the rows on screen; say that they may be out of date.
      setDirectoryError(requestError(reason, 'The terminal directory could not be refreshed.'))
    } finally {
      if (backgroundRequest.current === controller) backgroundRequest.current = null
    }
  }, [cnicLookup, directoryFilter, fetchUsersPage, findByCnic, mergeDirectoryDevice, pruneSelection, query, selectedDeviceId])
  refreshInPlaceRef.current = refreshDirectoryInPlace

  const loadDiagnostics = useCallback(async () => {
    if (!selectedDeviceId || activeTerminalId.current !== selectedDeviceId) return
    diagnosticsRequest.current?.abort()
    const controller = new AbortController()
    diagnosticsRequest.current = controller
    setLoadingDiagnostics(true)
    // A note stays until its own request has an answer: the page must not jump at every live update.
    const clearFailure = (key: DiagnosticKey) => setDiagnosticErrors((current) => (current[key] ? { ...current, [key]: undefined } : current))
    // ADD answers again. Every answer starts the wait for the next check anew, so a long wait would never end.
    const hurryDeletionCheck = () => setDeletionRetry((value) => Math.min(value, 1))
    const setFailure = (key: DiagnosticKey, reason: unknown, fallback: string) => {
      if (controller.signal.aborted) return
      setDiagnosticErrors((current) => ({ ...current, [key]: requestError(reason, fallback) }))
    }
    const tasks = [
      api<Device>(`/api/v1/devices/${selectedDeviceId}`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) { setDeviceDetail(value); clearFailure('device') } }).catch((reason) => setFailure('device', reason instanceof ApiError && reason.status === 404 ? new Error('ADD has no device at that link. Choose another terminal.') : reason, 'Terminal status is temporarily unavailable.')),
      api<IdentityConflictReport>(`/api/v2/devices/${selectedDeviceId}/identity-conflicts`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) { setConflictReport(value); clearFailure('identity') } }).catch((reason) => setFailure('identity', reason, 'Identity review could not be loaded.')),
      api<HistoricalIdentityReport>(`/api/v2/devices/${selectedDeviceId}/historical-identities`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) { setHistoricalReport(value?.totals ? value : null); clearFailure('history') } }).catch((reason) => setFailure('history', reason, 'Historical identity backlog could not be loaded.')),
      api<{ job: UserDeletionJob | null }>(`/api/v2/devices/${selectedDeviceId}/user-deletion-jobs/latest`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) { setDeletionJob(value.job && isClosedBox('deletion', value.job.connector_id, value.job.job_id) ? null : value.job); hurryDeletionCheck(); clearFailure('deletion') } }).catch((reason) => setFailure('deletion', reason, 'Deletion-job status could not be loaded.')),
    ]
    await Promise.allSettled(tasks)
    if (diagnosticsRequest.current === controller) setLoadingDiagnostics(false)
  }, [selectedDeviceId])

  // The Retry buttons take the note away at once, so the press is seen.
  const retryDiagnostics = () => { setDiagnosticErrors({}); void loadDiagnostics() }

  const refreshWorkspace = useCallback(async () => {
    // A late answer to a request on the machine before leaves this machine alone.
    if (activeTerminalId.current !== selectedDeviceId) return
    // A finished edit may have recorded a CNIC change: read those too, without waiting on them.
    void refreshCnicChanges()
    // Through the ref: the search may have been changed while the request was on its way.
    await Promise.all([refreshInPlaceRef.current('full'), loadDiagnostics()])
  }, [loadDiagnostics, refreshCnicChanges, selectedDeviceId])
  const liveRefreshWorkspace = useCallback(async () => {
    await Promise.all([refreshDirectoryInPlace('light'), loadDiagnostics()])
  }, [loadDiagnostics, refreshDirectoryInPlace])
  const liveRefresh = useThrottledRunner(liveRefreshWorkspace, BACKGROUND_REFRESH_MS)

  useEffect(() => {
    directoryRequest.current?.abort()
    directoryRequest.current = null
    appendRequest.current?.abort()
    appendRequest.current = null
    backgroundRequest.current?.abort()
    backgroundRequest.current = null
    diagnosticsRequest.current?.abort()
    liveRefresh.cancel()
    pendingRefresh.current = null
    setLoadingMore(false)
    setLoadingDirectory(false)
    setRefreshingView(false)
    setStartingSync(false)
    setCnicNotice('')
    setSection('directory')
    setPickerOpen(!selectedDeviceId)
    setRows([])
    setIntegrity(null)
    setConflictReport(null)
    setHistoricalReport(null)
    setDeletionJob(null)
    setDeletionRetry(0)
    setDeviceDetail(null)
    setNextCursor(null)
    // Another machine or another linked person starts empty; the first opening keeps what Back brought.
    const opened = `${selectedDeviceId} ${requestedUserId}`
    if (openedFor.current !== opened) {
      setQuery(requestedUserId)
      setCnicInput('')
      setIdentity('ALL')
      setRole('ALL')
      setOpenedRequestedUser('')
    }
    openedFor.current = opened
    setDirectoryError('')
    setDirectoryReady(false)
    setDiagnosticErrors({})
    knownUsers.current.clear()
    setSelectedUserKeys(new Set())
    setDialog(null)
    setResolutionDialog(null)
    setHistoricalDialog(null)
    setBulkDialogOpen(false)
    setValidatingSelection(false)
    setRevokeLeaseOpen(false)
    setSerialConfirmationOpen(false)
    setPastCnics(null)
    setCnicChangeFocus(null)
    setCommand(null)
    setEnrichingKey('')
  }, [liveRefresh, requestedUserId, selectedDeviceId, setCnicInput, setIdentity, setOpenedRequestedUser, setQuery, setRole])

  useEffect(() => {
    const timeout = window.setTimeout(() => void loadDirectory(), 250)
    return () => window.clearTimeout(timeout)
  }, [loadDirectory])

  useEffect(() => {
    void loadDiagnostics()
    return () => diagnosticsRequest.current?.abort()
  }, [loadDiagnostics])

  // Live updates refresh in place and are throttled; they never reset the list.
  useEffect(() => {
    if (revision === revisionRef.current) return
    revisionRef.current = revision
    liveRefresh.schedule()
  }, [liveRefresh, revision])

  useEffect(() => () => {
    directoryRequest.current?.abort()
    appendRequest.current?.abort()
    backgroundRequest.current?.abort()
  }, [])

  useEffect(() => {
    if (!selected?.active_lease) return
    const interval = window.setInterval(() => setLeaseClock((value) => value + 1), 1000)
    return () => window.clearInterval(interval)
  }, [selected?.active_lease])

  useEffect(() => {
    if (!deletionJob || !['QUEUED', 'RUNNING', 'CANCEL_REQUESTED'].includes(deletionJob.status)) return
    const timeout = window.setTimeout(async () => {
      try {
        const response = await api<{ job: UserDeletionJob }>(`/api/v2/user-deletion-jobs/${deletionJob.job_id}`)
        // Another machine was chosen meanwhile: leave its page, ticks and list alone.
        if (response.job.connector_id !== activeTerminalId.current) return
        setDeletionRetry(0)
        const finished = !['QUEUED', 'RUNNING', 'CANCEL_REQUESTED'].includes(response.job.status)
        setDeletionJob(response.job)
        if (finished) {
          setSelectedUserKeys(new Set())
          if (response.job.status === 'SUCCEEDED') toast.notice('Every selected user was deleted and verified; attendance was preserved.')
          else {
            const { requested, succeeded } = response.job.counts
            const text = requested === 1 && !succeeded ? 'The user was not deleted. The name is in the box at the top of this page.'
              : `${succeeded.toLocaleString()} of ${requested.toLocaleString()} users were deleted. The names of the others are in the box at the top of this page.`
            if (wasCancelled(response.job.status)) toast.notice(text)
            else toast.error(text)
          }
          await Promise.all([refreshWorkspace(), refreshFleet()])
        }
      } catch (reason) {
        if (deletionJob.connector_id !== activeTerminalId.current) return
        // Keep following the job: a failed check is asked again, only the first one is told.
        if (deletionRetry === 0) toast.error(requestError(reason, 'Unable to refresh deletion progress. Retrying.'))
        setDeletionRetry((value) => value + 1)
      }
    }, deletionRetry ? Math.min(15_000, 1600 * 2 ** Math.min(deletionRetry, 4)) : 1600)
    return () => window.clearTimeout(timeout)
  }, [deletionJob, deletionRetry, refreshFleet, refreshWorkspace, toast])

  // The command this page started wins while it runs. Once it ends, a newer
  // command the server reports for this terminal takes over.
  const detailCommand = selected?.active_command || null
  const trackedCommand = command && (!terminalCommandStates.has(command.status) || !detailCommand || detailCommand.command_id === command.command_id || terminalCommandStates.has(detailCommand.status))
    ? command
    : detailCommand || command
  // The list can arrive after the time limit of the order: then the sync is done, not failed.
  const listArrivedAt = selected?.zkt?.identity_snapshot_received_at || ''
  const lateSync = trackedCommand?.type === 'REFRESH_USERS' && trackedCommand.status === 'EXPIRED'
    && Boolean(selected?.zkt?.snapshot_complete)
    && Date.parse(listArrivedAt) > Date.parse(trackedCommand.created_at)
  // A change of a person that ended without success is told again after a reload, until it is closed here.
  const lastEndedChange = selected?.ended_user_command || null
  const endedChange = lastEndedChange && lastEndedChange.command_id !== closedChange
    && !isClosedBox('change', selectedDeviceId, lastEndedChange.command_id) ? lastEndedChange : null
  const shownCommand = trackedCommand && lateSync
    ? { ...trackedCommand, status: 'SUCCEEDED', completed_at: listArrivedAt, error_code: null, error_message: null }
    : trackedCommand || endedChange
  const closeCommand = (row: Command) => {
    if (USER_CHANGES.has(row.type)) {
      rememberClosedBox('change', selectedDeviceId, row.command_id)
      setClosedChange(row.command_id)
    }
    setCommand(null)
  }
  useEffect(() => {
    if (!trackedCommand || terminalCommandStates.has(trackedCommand.status)) return
    const timeout = window.setTimeout(async () => {
      try {
        const updated = await api<Command>(`/api/v2/commands/${trackedCommand.command_id}`)
        if (activeTerminalId.current !== selectedDeviceId) return
        setPollRetry(0)
        setCommand(updated)
        if (terminalCommandStates.has(updated.status)) {
          setDeviceDetail((current) => (current?.active_command?.command_id === updated.command_id ? { ...current, active_command: null } : current))
          if (updated.status === 'SUCCEEDED' || wasCancelled(updated.status)) toast.notice(commandResult(updated))
          else toast.error(commandResult(updated))
          await Promise.all([refreshWorkspace(), refreshFleet()])
        }
      } catch (reason) {
        // Keep following the command: a failed status check is retried.
        if (pollRetry === 0) toast.error(requestError(reason, 'Unable to refresh command state. Retrying.'))
        setPollRetry((value) => value + 1)
      }
    }, pollRetry ? Math.min(15_000, 1600 * 2 ** Math.min(pollRetry, 4)) : 1600)
    return () => window.clearTimeout(timeout)
  }, [pollRetry, refreshFleet, refreshWorkspace, selectedDeviceId, toast, trackedCommand])
  useEffect(() => { setPollRetry(0) }, [trackedCommand?.command_id, trackedCommand?.status])
  // The red message must not go on saying “did not answer” when the list has arrived and the box says Succeeded.
  useEffect(() => {
    if (lateSync && trackedCommand && shownCommand && toast.toast?.text === commandResult(trackedCommand)) toast.notice(commandResult(shownCommand))
  }, [lateSync, shownCommand, toast, trackedCommand])
  const addingUser = Boolean(trackedCommand && trackedCommand.type === 'CREATE_USER' && !terminalCommandStates.has(trackedCommand.status))

  const cancelCommand = async (row: Command) => {
    try {
      const updated = await api<Command>(`/api/v2/commands/${row.command_id}/cancel`, { method: 'POST', body: '{}' })
      // Another machine was chosen meanwhile: its page must not show this card.
      if (activeTerminalId.current !== selectedDeviceId) return
      setCommand(updated)
      await refreshWorkspace()
    } catch (reason) {
      toast.error(requestError(reason, 'Unable to cancel command.'))
    }
  }

  const syncFromTerminal = async () => {
    if (!selectedDeviceId) return
    if (syncRequest.current?.device !== selectedDeviceId) syncRequest.current = { device: selectedDeviceId, key: idempotency('terminal-refresh') }
    setStartingSync(true)
    try {
      const response = await api<Command>(`/api/v1/devices/${selectedDeviceId}/users/refresh`, { method: 'POST', body: JSON.stringify({ idempotency_key: syncRequest.current.key }) })
      syncRequest.current = null
      if (activeTerminalId.current !== selectedDeviceId) return
      setCommand(response)
      toast.notice('Asked the machine for its user list. This page updates by itself when the answer arrives.')
    } catch (reason) {
      toast.error(requestError(reason, 'The machine could not be asked for its user list. Try again.'))
    } finally {
      if (activeTerminalId.current === selectedDeviceId) setStartingSync(false)
    }
  }

  const cancelDeletionJob = async (password: string) => {
    if (!deletionJob) return
    // A refusal is shown in the card, beside the password.
    const response = await api<{ job: UserDeletionJob }>(`/api/v2/user-deletion-jobs/${deletionJob.job_id}/cancel`, { method: 'POST', body: JSON.stringify({ password }) })
    // Another machine was chosen meanwhile: its own box stays.
    if (response.job.connector_id === activeTerminalId.current) setDeletionJob(response.job)
    toast.notice('Cancellation recorded. A running user will finish verification; untouched users will be skipped.')
  }

  const backupOf = backupMainDevice(selected, devices)
  // Only the device's current role makes it a backup. A board promoted or unlinked
  // while offline can still carry REDUNDANT_BACKUP until its next status report;
  // the reason map below explains that without calling it a backup.
  const isBackup = Boolean(backupOf)
  const backupMainName = backupOf?.name || 'its main device'
  // Past punches are corrected from the main device only: a backup's people list can be
  // older, and there a CNIC that was already corrected would look like the older one.
  const openMainDevice = backupOf?.connectorId ? () => onSelectDevice(backupOf.connectorId!) : undefined
  // It can still be opened by an old link, but the server refuses every change on it.
  const isRemoved = Boolean(selected?.removed_at)
  const baseWritable = !isBackup && !isRemoved && Boolean(selected?.zkt?.snapshot_complete && (selected.zkt.certification_state === 'CERTIFIED' || (selected.firmware_family === 'hikvision' && ['PROFILE_PILOT', 'PROFILE_EXCEPTION'].includes(selected.zkt.certification_state))))
  const migratedBindingWithoutPin = Boolean(
    selected?.zkt?.serial
    && selected.zkt.terminal_binding_state === 'CONFIRMED'
    && !selected.zkt.expected_serial
    && selected.zkt.confirmed_serial === selected.zkt.serial
    && selected.zkt.serial_confirmed_by === 'MIGRATED_PREEXISTING',
  )
  // A confirmation request is still on its way.
  const confirmingTerminal = [command, detailCommand].some((item) => item?.type === 'PIN_TERMINAL_SERIAL' && !terminalCommandStates.has(item.status))
  // It was cancelled or ran out: nothing is on its way any more, so offer the button again.
  // null = details are loaded and nothing is active; undefined = not loaded yet.
  // The server accepts it only for the same serial number (nothing is confirmed yet after a replacement).
  const confirmationLost = selected?.zkt?.terminal_binding_state === 'PENDING_DEVICE_ACK'
    && selected.active_command === null
    && !(command?.type === 'PIN_TERMINAL_SERIAL' && command.status === 'SUCCEEDED')
    && selected.zkt.expected_serial === selected.zkt.serial
    && (!selected.zkt.confirmed_serial || selected.zkt.confirmed_serial === selected.zkt.serial)
  const terminalBindingNeedsAction = Boolean(
    selected?.zkt?.serial && !confirmingTerminal
    && (confirmationLost
      || selected.zkt.terminal_binding_state === 'SERIAL_CONFIRMATION_REQUIRED'
      || ['TERMINAL_SERIAL_CONFIRMATION_REQUIRED', 'TERMINAL_SERIAL_PIN_FAILED'].includes(selected.zkt.writes_disabled_reason || '')
      || migratedBindingWithoutPin),
  )
  const terminalBindingPending = Boolean(
    selected?.zkt?.terminal_binding_state === 'PENDING_DEVICE_ACK'
    || selected?.zkt?.writes_disabled_reason === 'TERMINAL_SERIAL_PENDING_DEVICE_ACK',
  )
  const capabilities = selected?.zkt?.capabilities || {}
  const writeException = selected?.zkt?.certification_state === 'PROFILE_EXCEPTION'
  const canCreate = baseWritable && capabilities.create_user === true
  const canEditProfile = baseWritable && capabilities.user_write === true
  const canGrantLease = baseWritable && capabilities.admin_lease === true && !selected?.active_lease
  const canDeleteProfile = baseWritable && capabilities.delete_user === true
  const activeDeletionJob = Boolean(deletionJob && ['QUEUED', 'RUNNING', 'CANCEL_REQUESTED'].includes(deletionJob.status))
  const changeRunning = Boolean(trackedCommand && CHANGING_COMMANDS.has(trackedCommand.type) && !terminalCommandStates.has(trackedCommand.status))
  const removedReason = 'This device was removed from ADD, so its users cannot be changed here. To change them, restore it first: Fleet, tab Removed, Restore.'
  // Why the server would refuse a change right now, said in the open window instead of after the password.
  const blockedReason = (user?: DeviceUser) => isRemoved ? removedReason : activeDeletionJob
    ? 'People are being deleted from this machine right now. You can press the button when that is finished.'
    : changeRunning
      ? 'This machine is still working on the last change. You can press the button when that is finished.'
      : selected?.active_lease && (!user || selected.active_lease.user_id === user.user_id)
        ? `${user ? 'This person' : 'Somebody'} has temporary administrator access on this machine. Revoke it or wait until it ends.`
        : ''
  const actionReasonCode = isRemoved ? 'DEVICE_REMOVED' : isBackup ? 'BACKUP_READ_ONLY' : selected?.zkt?.writes_disabled_reason || ''
  const actionReason = ({
    TERMINAL_SERIAL_CONFIRMATION_REQUIRED: 'Confirm the physical terminal before managing its users.',
    TERMINAL_SERIAL_PENDING_DEVICE_ACK: 'Waiting for the ESP to confirm the serial number of this machine.',
    TERMINAL_SERIAL_PIN_FAILED: 'The previous terminal confirmation was not verified. Review the serial and retry.',
    STABILITY_CERTIFICATION_PENDING: 'ADD is still checking this machine. User changes open by themselves when the check is done.',
    HIKVISION_WRITE_QUALIFICATION_PENDING: 'ADD cannot change people on this Hikvision machine yet. Write the name on the machine as Name-1234567890123 (CNIC without dashes), then press Sync from terminal.',
    FULL_USER_SNAPSHOT_REQUIRED: 'ADD has not read all users of this machine yet. Press Sync from terminal. If this text stays, tell IT.',
    USER_SNAPSHOT_TRUNCATED: 'The last user list was not complete. Press Sync from terminal. If this text stays, tell IT.',
    LEGACY_28_BYTE_RECORD: 'ADD cannot change users on this type of machine. Make the change on the machine itself.',
    SERIAL_MISMATCH: 'This machine has another serial number now. If it was replaced: Fleet, Controls, “Replace terminal binding”.',
    DUPLICATE_SERIAL: 'Another device in ADD already uses this serial number. Open this device in Fleet to see what to do.',
    BACKUP_READ_ONLY: `This is a backup ESP. Manage users on ${backupMainName}.`,
    DEVICE_REMOVED: removedReason,
    REDUNDANT_BACKUP: 'This device was a backup and is still read-only. User changes come back after its next status report.',
  } as Record<string, string>)[actionReasonCode]
    || 'ADD has not finished checking this machine yet. Try again in a few minutes. If this text stays, tell IT.'
  const createReason = !baseWritable ? actionReason : capabilities.create_user !== true ? 'ADD cannot add users on this machine. Add the person on the machine itself, then press Sync from terminal.' : ''
  const editCapabilityReason = !baseWritable ? actionReason : capabilities.user_write !== true ? 'ADD cannot change users on this machine. Make the change on the machine itself, then press Sync from terminal.' : ''
  // One rule for the Edit button, the Attendance "Add CNIC" link and backlog enrichment.
  const userEditReason = (user: DeviceUser) => isRemoved ? removedReason : user.current_command_state
    ? `Another change (${humanizeStatus(user.current_command_state).toLowerCase()}) is still running for this user. Wait for it to finish.`
    : !canEditProfile ? editCapabilityReason : user.read_only ? 'This record is read-only.' : ''
  const leaseCapabilityReason = !baseWritable ? actionReason : capabilities.admin_lease !== true ? 'ADD cannot give temporary administrator access on this machine.' : ''
  const deleteCapabilityReason = !baseWritable ? actionReason : capabilities.delete_user !== true ? 'ADD cannot delete users on this machine. Delete the person on the machine itself, then press Sync from terminal.' : ''
  const eligibleRows = rows.filter(isBulkSelectionEligible)
  const selectedVisibleUsers = eligibleRows.filter((user) => selectedUserKeys.has(user.user_key))
  const selectedUsers = [...selectedUserKeys]
    .map((key) => knownUsers.current.get(key))
    .filter((user): user is DeviceUser => Boolean(user && isBulkSelectionEligible(user)))
  const revalidateSelection = useCallback(async (users: DeviceUser[]) => {
    const connectorId = selectedDeviceId
    if (!connectorId || !users.length) return { users: [] as DeviceUser[], changed: users.length > 0 }
    const requestedKeys = users.map((user) => user.user_key)
    const response = await api<UserSelectionValidationResponse>(
      `/api/v2/devices/${connectorId}/users/validate-selection`,
      {
        method: 'POST',
        body: JSON.stringify({ user_keys: requestedKeys }),
      },
    )
    if (activeTerminalId.current !== connectorId) {
      throw new Error('The selected terminal changed while users were being validated.')
    }
    const freshByKey = new Map(response.rows.map((user) => [user.user_key, user]))
    const eligibleUsers = requestedKeys
      .map((key) => freshByKey.get(key))
      .filter((user): user is DeviceUser => Boolean(user && isBulkSelectionEligible(user)))
    const eligibleKeys = new Set(eligibleUsers.map((user) => user.user_key))
    const changed = users.length !== eligibleUsers.length || users.some((user) => {
      const fresh = freshByKey.get(user.user_key)
      return !fresh
        || !eligibleKeys.has(user.user_key)
        || fresh.row_version !== user.row_version
        || fresh.display_name !== user.display_name
        || fresh.user_id !== user.user_id
        || fresh.privilege !== user.privilege
        || fresh.read_only !== user.read_only
        || fresh.current_command_state !== user.current_command_state
    })
    response.rows.forEach((user) => knownUsers.current.set(user.user_key, user))
    setSelectedUserKeys((current) => {
      const next = new Set(current)
      requestedKeys.forEach((key) => next.delete(key))
      eligibleUsers.forEach((user) => next.add(user.user_key))
      return next
    })
    return { users: eligibleUsers, changed }
  }, [selectedDeviceId])
  const openBulkDeletionDialog = async () => {
    if (validatingSelection || !selectedUsers.length) return
    if (selectedUsers.length > MAX_BULK_DELETE) {
      toast.error(`${selectedUsers.length.toLocaleString()} users are selected. ${bulkLimitText}`)
      return
    }
    setValidatingSelection(true)
    try {
      const validation = await revalidateSelection(selectedUsers)
      if (!validation.users.length) {
        toast.error('None of the selected users remain eligible for deletion. The stale selection was cleared.')
        return
      }
      if (validation.changed) {
        const removed = selectedUsers.length - validation.users.length
        toast.notice(removed > 0
          ? `${removed} selected user${removed === 1 ? '' : 's'} can no longer be deleted and ${removed === 1 ? 'was' : 'were'} taken off the selection. Review the refreshed selection.`
          : 'Selected users changed on the terminal. Review the refreshed details before continuing.')
      }
      setBulkDialogOpen(true)
    } catch (reason) {
      toast.error(reason instanceof ApiError && reason.status === 422
        ? 'The selection could not be checked. Clear the selection, refresh the view and select the users again. Nothing was deleted.'
        : requestError(reason, 'Selected users could not be validated. Nothing was deleted.'))
    } finally {
      setValidatingSelection(false)
    }
  }
  // The black bar is fixed to the window, the list is not: on Windows the scroll bar stands beside the list.
  const barShown = selectedUsers.length > 0
  useEffect(() => {
    if (!barShown) return
    const measure = () => {
      const page = document.querySelector<HTMLElement>('.app-workspace')
      setPageScrollbar(page ? Math.max(0, page.offsetWidth - page.clientWidth) : 0)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [barShown])
  const allVisibleEligibleSelected = eligibleRows.length > 0
    && eligibleRows.every((user) => selectedUserKeys.has(user.user_key))
  const selectionSummary = `${selectedUsers.length === selectedVisibleUsers.length
    ? `${selectedVisibleUsers.length.toLocaleString()} selected of ${eligibleRows.length.toLocaleString()} eligible`
    : `${selectedVisibleUsers.length.toLocaleString()} selected of ${eligibleRows.length.toLocaleString()} eligible in view · ${selectedUsers.length.toLocaleString()} total`} · up to ${MAX_BULK_DELETE} per deletion job`
  // Nobody can be ticked at the moment: this stands in place of the count.
  const selectionOffReason = deleteCapabilityReason
    || (activeDeletionJob ? 'A deletion is running. People can be selected again when it ends.' : '')
  const overBulkLimit = selectedUsers.length > MAX_BULK_DELETE
  useEffect(() => {
    if (selectEligibleRowsRef.current) {
      selectEligibleRowsRef.current.indeterminate = selectedVisibleUsers.length > 0
        && selectedVisibleUsers.length < eligibleRows.length
    }
  }, [eligibleRows.length, selectedVisibleUsers.length])
  // with_cnic also counts unsolved doubles; the list filter 'CNIC complete' does not.
  const identityComplete = integrity
    ? Math.max(0, integrity.with_cnic - (integrity.unresolved_duplicate_users ?? 0))
    : rows.filter((row) => row.identity_complete).length
  const identityTotal = integrity?.total_users ?? selected?.zkt?.user_count ?? rows.length
  const completeness = identityTotal ? Math.floor(identityComplete * 100 / identityTotal) : 0
  const identitiesNeedingAttention = (integrity?.missing_cnic ?? 0) + (integrity?.unresolved_duplicate_users ?? 0)
  const historyCount = historicalReport?.totals.unresolved_events ?? 0
  const identityCount = conflictReport?.unresolved_groups ?? 0
  // A number that ADD does not know yet is a dash, never a 0.
  const countsReady = Boolean(integrity) || rows.length > 0
  const totalText = integrity || selected?.zkt?.user_count != null || rows.length ? identityTotal.toLocaleString() : '–'
  const historyText = historicalReport ? historyCount.toLocaleString() : '–'
  const identityText = conflictReport ? identityCount.toLocaleString() : '–'
  // On a phone a number that arrives late makes the row wider: the chosen tab stays in view.
  const tabsRef = useShownTab([section, ...[totalText, identityText, historyText, String(cnicChanges.needsYou.count)].map((text) => text.length)].join(' '))
  const notLoaded = (key: DiagnosticKey) => loadingDiagnostics && !diagnosticErrors[key] ? 'LOADING' : 'NOT LOADED'
  const activeFilters = [
    query && { key: 'query', label: `Search: ${query}` },
    cnicQuery && { key: 'cnic', label: `Exact CNIC: ${formatCnic(cnicQuery)}` },
    identity !== 'ALL' && { key: 'identity', label: `Identity: ${identityFilters.find(([value]) => value === identity)?.[1] || identity}` },
    role !== 'ALL' && { key: 'role', label: role === '14' ? 'Administrators' : 'Regular users' },
  ].filter(Boolean) as Array<{ key: string; label: string }>

  const clearFilter = (key: string) => {
    if (key === 'query') setQuery('')
    if (key === 'cnic') setCnicInput('')
    if (key === 'identity') setIdentity('ALL')
    if (key === 'role') setRole('ALL')
  }
  const clearFilters = () => { setQuery(''); setCnicInput(''); setIdentity('ALL'); setRole('ALL') }
  // “199 of 199” must not read as the whole machine while more people can be loaded.
  const moreToLoad = !nextCursor ? ''
    : activeFilters.length ? ' · more people are not loaded yet'
      : ` · only ${rows.length.toLocaleString()} of ${identityTotal.toLocaleString()} people are loaded`
  const toggleUser = (userKey: string, checked: boolean) => {
    if (checked && !selectedUserKeys.has(userKey) && selectedUserKeys.size >= MAX_BULK_DELETE) {
      toast.error(bulkLimitText)
      return
    }
    setSelectedUserKeys((current) => {
      const next = new Set(current)
      if (checked) next.add(userKey); else next.delete(userKey)
      return next
    })
  }
  const toggleEligibleRows = (checked: boolean) => {
    const next = new Set(selectedUserKeys)
    let skipped = 0
    eligibleRows.forEach((user) => {
      if (!checked) next.delete(user.user_key)
      else if (next.has(user.user_key)) return
      else if (next.size >= MAX_BULK_DELETE) skipped += 1
      else next.add(user.user_key)
    })
    setSelectedUserKeys(next)
    if (skipped) toast.error(`${skipped.toLocaleString()} more user${skipped === 1 ? ' was' : 's were'} not selected. ${bulkLimitText}`)
  }

  // Backlog enrichment edits the linked current user. That user may be past
  // the loaded pages or hidden by a filter, so read it from the server by key.
  const openEnrichment = async (candidate: { active_user_key?: string | null; display_name: string; user_id: string }) => {
    const userKey = candidate.active_user_key
    if (!userKey) {
      toast.error(`ADD has no current user linked to ${candidate.display_name} (user ${candidate.user_id}). Sync from terminal, then open the backlog again.`)
      return
    }
    const open = (user: DeviceUser) => {
      const reason = userEditReason(user)
      if (reason) toast.error(`${user.display_name || `User ${user.user_id}`} cannot be edited right now. ${reason}`)
      else setDialog({ mode: 'edit', user })
    }
    const connectorId = selectedDeviceId
    setEnrichingKey(userKey)
    try {
      const response = await api<UserSelectionValidationResponse>(`/api/v2/devices/${connectorId}/users/validate-selection`, {
        method: 'POST',
        body: JSON.stringify({ user_keys: [userKey] }),
      })
      if (activeTerminalId.current !== connectorId) return
      const fresh = response.rows.find((row) => row.user_key === userKey)
      if (!fresh) {
        toast.error(`${candidate.display_name} (user ${candidate.user_id}) is no longer on this terminal. Sync from terminal, then open the backlog again.`)
        return
      }
      knownUsers.current.set(fresh.user_key, fresh)
      open(fresh)
    } catch (reason) {
      if (activeTerminalId.current !== connectorId) return
      const loaded = rows.find((row) => row.user_key === userKey) || knownUsers.current.get(userKey)
      if (loaded) open(loaded)
      else toast.error(requestError(reason, `${candidate.display_name} could not be loaded. Try again.`))
    } finally {
      setEnrichingKey((current) => (current === userKey ? '' : current))
    }
  }

  // Attendance "Add CNIC" opens /users/<terminal>?user_id=<id>. Open the edit
  // form only when the user can be edited; otherwise say why.
  useEffect(() => {
    if (!requestedUserId || openedRequestedUser === requestedUserId || !selected) return
    if (!directoryReady || loadingDirectory) return
    setOpenedRequestedUser(requestedUserId)
    setSection('directory')
    if (isBackup && !isRemoved) {
      toast.error(`This is a backup ESP. Add the CNIC for user ${requestedUserId} on ${backupMainName}.`)
      return
    }
    const requested = rows.find((row) => row.user_id === requestedUserId)
    if (!requested) {
      toast.error(`User ${requestedUserId} is not on ${selected.display_name}. To send the held punches, add the person again on the machine itself with user ID ${requestedUserId}, then press Sync from terminal here. If the person has left, save the details from HR under Historical backlog, then send the punches by hand on the Attendance page. ADD does not give a used ID to a new person.`)
      return
    }
    // Bring the person into view, also inside the list when the search finds more people.
    const place = userTableRef.current?.querySelectorAll('.user-directory-row')[rows.indexOf(requested)] || userTableRef.current
    place?.scrollIntoView?.({ block: 'center' })
    const reason = userEditReason(requested)
    if (reason) toast.error(`The CNIC for ${calledName(requested)} cannot be added right now. ${reason}`)
    else setDialog({ mode: 'edit', user: requested })
  })
  // While a save is on its way, Back can open another machine or page. The late answer leaves that one alone.
  const addressPath = window.location.pathname
  const closeUserDialog = () => {
    if (activeTerminalId.current !== selectedDeviceId) return
    setDialog(null)
    // A reload must not open the linked person's window again. No extra Back step.
    if (addressUserId && window.location.pathname === addressPath) window.history.replaceState(window.history.state, '', addressPath)
  }
  const userCommandStarted = (next: Command) => {
    if (activeTerminalId.current !== selectedDeviceId) return
    setCommand(next)
    if (dialog?.mode !== 'edit' && dialog?.mode !== 'delete') return
    if (terminalCommandStates.has(next.status)) return
    // The server marks this row the same way; show it now, not at the next read of the list.
    const changed: DeviceUser = { ...dialog.user, current_command_state: 'PENDING' }
    pruneSelection([changed])
    setRows((current) => current.map((row) => (row.user_key === changed.user_key ? { ...row, current_command_state: 'PENDING' } : row)))
  }

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const tabs = Array.from(tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || [])
    const current = tabs.indexOf(event.currentTarget)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    tabs[next]?.focus()
    tabs[next]?.click()
  }

  const selectSection = (nextSection: UsersSection, bringTabsUp = false) => {
    setSection(nextSection)
    window.requestAnimationFrame(() => {
      const strip = tabsRef.current
      if (!strip) return
      // A click on a tab must not move the page under the mouse. The page moves only when a card
      // further up asks for it, or when the top of the new section would be hidden behind the tabs.
      const panel = strip.nextElementSibling
      const goTo = bringTabsUp ? strip
        : panel && panel.getBoundingClientRect().top < strip.getBoundingClientRect().bottom ? panel : null
      if (goTo && typeof goTo.scrollIntoView === 'function') goTo.scrollIntoView({ block: 'start' })
      // On a narrow screen the strip scrolls sideways and the chosen tab can be
      // off screen (for example when a card opens CNIC changes): bring it to the middle.
      const tab = document.getElementById(`users-tab-${nextSection}`)
      if (!tab) return
      const stripBox = strip.getBoundingClientRect()
      const tabBox = tab.getBoundingClientRect()
      strip.scrollLeft += tabBox.left - stripBox.left - (stripBox.width - tabBox.width) / 2
    })
  }

  // From a progress card: open the CNIC changes section on one change, or on one of its filters.
  const openCnicChanges = (wanted: Omit<CnicChangeFocus, 'token'>) => {
    cnicChangeFocusToken.current += 1
    setCnicChangeFocus({ ...wanted, token: cnicChangeFocusToken.current })
    selectSection('cnic', true)
  }

  const renderUserRow = (user: DeviceUser, style?: CSSProperties, virtualIndex?: number) => {
    const rowBusy = Boolean(user.current_command_state)
    const editReason = userEditReason(user)
    const leaseReason = isRemoved ? actionReason : selected?.active_lease ? 'Temporary administrator access is already running on this machine. Wait until it ends.' : user.privilege === 14 ? 'This user is already an administrator.' : rowBusy ? editReason : leaseCapabilityReason || (user.read_only ? 'This record is read-only.' : '')
    const deleteReason = isRemoved ? actionReason : user.privilege === 14 ? 'Permanent administrators cannot be deleted here.' : rowBusy ? editReason : deleteCapabilityReason || (activeDeletionJob ? 'Users are being deleted on this machine right now. Wait until that is done.' : user.read_only ? 'This record is read-only.' : '')
    const rowCanEdit = !editReason
    const rowCanLease = canGrantLease && user.privilege === 0 && !user.read_only && !rowBusy
    const rowCanDelete = canDeleteProfile && user.privilege !== 14 && !user.read_only && !rowBusy && !activeDeletionJob
    return (
      <article ref={virtualIndex == null ? undefined : userVirtualizer.measureElement} data-index={virtualIndex} style={style} key={user.user_key} className={`user-directory-row ${user.identity_conflict_resolved ? 'identity-resolved' : user.identity_conflict_code ? 'identity-conflict' : user.identity_complete ? '' : 'identity-missing'}`} aria-label={`${user.display_name || 'No name on the terminal'}, user ${user.user_id}`}>
        <div className="user-directory-cell user-person" data-label="Identity">
          <label className="user-select-hit" title={!rowCanDelete ? deleteReason : undefined}><input className="user-select" type="checkbox" aria-label={`Select ${calledName(user)} for bulk deletion`} checked={selectedUserKeys.has(user.user_key)} disabled={!rowCanDelete || validatingSelection} onChange={(event) => toggleUser(user.user_key, event.target.checked)} /><span className="sr-only">Select user</span></label>
          <span className="avatar">{operatorInitials(user.display_name)}</span>
          <span><strong title={user.display_name || undefined}>{user.display_name || 'No name on the terminal'}</strong><small>{user.identity_conflict_code ? identityConflictText(user) : formatCnic(user.cnic_masked) || (user.cnic_format_suspect ? 'CNIC typed in an unsupported format · confirm with HR, then edit' : 'CNIC missing · punches are held until you add it')}</small></span>
        </div>
        <div className="user-directory-cell" data-label="Terminal record"><strong>User {user.user_id}</strong><small>UID {user.uid} · version {user.row_version}</small><code>{user.machine_name_preview || 'No machine preview'}</code></div>
        <div className="user-directory-cell user-state-stack" data-label="Role and state">{user.privilege === 14 ? <StatusBadge state="ADMINISTRATOR" /> : <strong>Regular user</strong>}{user.current_command_state ? <StatusBadge state={user.current_command_state} /> : <small>{user.shift_worker ? 'Shift worker' : 'Standard worker'}</small>}</div>
        <div className="user-directory-cell" data-label="Last synchronized"><strong>{relativeTime(user.observed_at)}</strong><small>{dateTime(user.observed_at)}</small></div>
        <UserActionMenu user={user} canEdit={rowCanEdit} canLease={rowCanLease} canDelete={rowCanDelete} editReason={editReason} leaseReason={leaseReason} deleteReason={deleteReason} onEdit={() => setDialog({ mode: 'edit', user })} onLease={() => setDialog({ mode: 'lease', user })} onPastCnics={isBackup ? openMainDevice : user.cnic_available ? () => setPastCnics({ connectorId: selectedDeviceId, deviceName: selected?.display_name || '', user }) : undefined} pastCnicsNote={isBackup ? openMainDevice ? `Opens ${backupMainName}, where this is done.` : actionReason : user.cnic_available ? 'Correct punches saved under an older CNIC' : 'Add a CNIC for this person first.'} onDelete={() => setDialog({ mode: 'delete', user })} />
      </article>
    )
  }

  const directoryPanel = (
    <section className="panel user-directory-panel">
      <header className="panel-header"><div><h2>Terminal directory</h2><p id="directory-note">{rows.length.toLocaleString()} loaded · changes apply only to {selected?.display_name} · in the order they were added{!selected?.connected && ' · Sync is off: the terminal is not connected.'}</p></div><div className="directory-header-actions"><button className="button secondary" type="button" disabled={refreshingView} aria-busy={refreshingView || undefined} onClick={() => { setRefreshingView(true); void refreshWorkspace().finally(() => setRefreshingView(false)) }}><Icon name="refresh" /> {refreshingView ? 'Refreshing…' : 'Refresh view'}</button><button className="button secondary" type="button" disabled={startingSync || !selected?.connected || Boolean(trackedCommand && !terminalCommandStates.has(trackedCommand.status))} title={!selected?.connected ? 'The terminal must be connected to synchronize.' : trackedCommand && !terminalCommandStates.has(trackedCommand.status) ? 'This machine is still working. Wait until that is finished.' : undefined} aria-describedby={!selected?.connected ? 'directory-note' : undefined} onClick={() => void syncFromTerminal()}><Icon name="server" /> {startingSync ? 'Starting the sync…' : 'Sync from terminal'}</button></div></header>
      <div className="users-directory-toolbar">
        <label className="search-field"><span className="sr-only">Search user name, user ID, or UID</span><Icon name="search" /><input type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search name, user ID, or UID" /></label>
        <label className="users-cnic-field"><span className="sr-only">Exact CNIC search</span><input type="search" inputMode="numeric" autoComplete="off" value={cnicInput} onFocus={() => setCnicLeft(false)} onBlur={() => setCnicLeft(true)} onChange={(event) => setCnicInput(typedCnicDigits(event.target.value))} placeholder="Exact 13-digit CNIC" aria-invalid={cnicUnfinished && cnicLeft} aria-describedby={cnicUnfinished ? 'users-cnic-count' : undefined} />{cnicUnfinished && <small id="users-cnic-count" aria-hidden="true">{cnicInput.length} of 13 digits</small>}</label>
        <label><span className="sr-only">Identity completeness</span><select value={identity} onChange={(event) => setIdentity(event.target.value)}><option value="ALL">All identities</option>{identityFilters.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label><span className="sr-only">User role</span><select value={role} onChange={(event) => setRole(event.target.value)}><option value="ALL">All roles</option><option value="0">Regular users</option><option value="14">Administrators</option></select></label>
      </div>
      {activeFilters.length > 0 && <div className="active-filter-bar" aria-label="Active user filters"><span>{activeFilters.length} active</span>{activeFilters.map((filter) => <button type="button" key={filter.key} onClick={() => clearFilter(filter.key)}>{filter.label}<Icon name="x" /></button>)}<button className="text-button" type="button" onClick={clearFilters}>Clear all</button></div>}
      {twoCnics && <div className="message pattern-waiting" role="status"><Icon name="alert" /><span>Two different CNICs are typed. The list shows only {formatCnic(cnicQuery)}.</span></div>}
      {cnicNotice && <div className="message pattern-waiting" role="status"><Icon name="alert" /><span>{cnicNotice}</span></div>}
      {directoryError && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{directoryError}</span><button className="button secondary" type="button" onClick={() => void loadDirectory()}>Retry directory</button></div>}
      <div className="users-selection-row">
        <label title={selectionOffReason || undefined}><input ref={selectEligibleRowsRef} type="checkbox" checked={allVisibleEligibleSelected} disabled={!canDeleteProfile || activeDeletionJob || loadingDirectory || cnicUnfinished || validatingSelection || !eligibleRows.length} onChange={(event) => toggleEligibleRows(event.target.checked)} /><span>Select eligible users in this view</span></label>
        <small>{!selectedUsers.length && selectionOffReason ? selectionOffReason : <>{selectionSummary}{moreToLoad}</>}</small>
        <span>Administrators, read-only rows, and active operations are always excluded.</span>
      </div>
      <div ref={userTableRef} className={`user-directory-table ${virtualRows ? 'is-virtualized' : ''}`} aria-busy={loadingDirectory} aria-label="Selected terminal users">
        <div className="user-directory-head" aria-hidden="true"><span>Identity</span><span>Terminal record</span><span>Role & state</span><span>Last synchronized</span><span>Actions</span></div>
        {loadingDirectory && !rows.length && <div className="users-loading-list" role="status">{Array.from({ length: 5 }, (_, index) => <span key={index}><i /><i /><i /></span>)}<p>Loading users…</p></div>}
        {!virtualRows && rows.map((user) => renderUserRow(user))}
        {virtualRows && <div className="virtual-user-rows" style={{ height: userVirtualizer.getTotalSize() }}>{userVirtualizer.getVirtualItems().map((item) => renderUserRow(rows[item.index], { position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }, item.index))}</div>}
        {!loadingDirectory && !rows.length && !directoryError && <div className="empty-state"><Icon name="users" /><h3>No users match this directory view.</h3><p>{activeFilters.length ? 'Clear filters or search another identity.' : 'The selected terminal has no ADD-managed users.'}</p>{addingUser && <p>A person you just added appears here after the machine has confirmed.</p>}{activeFilters.length > 0 && <button className="button secondary" type="button" onClick={clearFilters}>Clear filters</button>}</div>}
      </div>
      {nextCursor && <div className="load-more"><button className="button secondary" type="button" disabled={loadingMore || loadingDirectory} onClick={() => void loadDirectory(nextCursor, true)}>{loadingMore ? 'Loading more users…' : 'Load more terminal users'}</button><small>{rows.length.toLocaleString()} users loaded · selection persists across searches and loaded pages</small></div>}
    </section>
  )

  const identityPanel = (
    <section className="panel users-review-panel">
      <header className="panel-header"><div><h2>Exact-CNIC identity review</h2><p>Review duplicate terminal identities without merging users, fingerprints, UIDs, or attendance.</p></div><StatusBadge state={!conflictReport ? notLoaded('identity') : identityCount ? 'REVIEW REQUIRED' : 'RESOLVED'} /></header>
      {diagnosticErrors.identity && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{diagnosticErrors.identity}</span><button className="button secondary" type="button" onClick={retryDiagnostics}>Retry review</button></div>}
      {loadingDiagnostics && !conflictReport && !diagnosticErrors.identity && <div className="empty-state compact is-loading"><Icon name="refresh" /><p>Loading identity evidence…</p></div>}
      {conflictReport?.groups.map((group) => <article key={group.group_token} className={`identity-review-card pattern-${group.status === 'UNRESOLVED' ? 'blocked' : 'confirmed'}`}><header><div><strong>{formatCnic(group.cnic_masked) || 'CNIC not readable'}</strong><small>{groupWords(group.classification)}</small></div><StatusBadge state={group.status} /></header><div className="identity-review-members">{group.members.map((member) => <div key={member.user_key}><span className="avatar">{operatorInitials(member.display_name)}</span><span><strong>{member.display_name}</strong><small>User {member.user_id} · UID {member.uid}</small></span><span><strong>{member.punch_evidence.captured_count.toLocaleString()} captured</strong><small>{member.punch_evidence.last_captured_at ? `Last ${dateTime(member.punch_evidence.last_captured_at)}` : 'No punches in ADD evidence'}</small></span></div>)}</div><footer><small>{group.status === 'UNRESOLVED' ? groupWords(group.recommended_action) : group.resolution_reason}</small><button className={`button ${group.status === 'UNRESOLVED' ? 'secondary' : 'text-button'}`} type="button" onClick={() => setResolutionDialog({ mode: group.status === 'UNRESOLVED' ? 'resolve' : 'revoke', group })}><Icon name={group.status === 'UNRESOLVED' ? 'shield' : 'alert'} />{group.status === 'UNRESOLVED' ? 'Review same-employee alias' : 'Revoke resolution'}</button></footer></article>)}
      {conflictReport && !diagnosticErrors.identity && !conflictReport.groups.length && <div className="empty-state"><Icon name="shield" /><h3>No exact-CNIC groups need review.</h3><p>The selected terminal’s current identity snapshot is clear.</p></div>}
    </section>
  )

  const historicalPanel = (
    <section className="panel users-review-panel">
      <header className="panel-header"><div><h2>Historical identity backlog</h2><p>{!historicalReport ? notLoaded('history') === 'LOADING' ? 'Counting the punches that wait…' : 'The number of waiting punches could not be loaded.' : historyCount === 1 ? '1 punch is held until it is clear whose it is.' : `${historyCount.toLocaleString()} punches are held until it is clear whose they are.`}</p></div><StatusBadge state={!historicalReport ? notLoaded('history') : historyCount ? 'PUNCHES HELD' : 'RESOLVED'} /></header>
      {diagnosticErrors.history && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{diagnosticErrors.history}</span><button className="button secondary" type="button" onClick={retryDiagnostics}>Retry backlog</button></div>}
      {loadingDiagnostics && !historicalReport && !diagnosticErrors.history && <div className="empty-state compact is-loading"><Icon name="refresh" /><p>Loading preserved attendance cohorts…</p></div>}
      <div className="historical-review-grid">{[...(historicalReport?.rows || []), ...(historicalReport?.unassigned_groups || [])].map((candidate) => <article key={candidate.source_user_key || candidate.group_token} className="historical-review-card pattern-blocked"><header><div><strong>{candidate.display_name}</strong><small>User {candidate.user_id} · UID {candidate.uid || 'missing'}{candidate.row_version == null ? ' · exact event cohort' : ` · version ${candidate.row_version}`}</small></div><StatusBadge state={candidate.resolution_path.replaceAll('_', ' ')} /></header><div className="historical-review-facts"><span><strong>{candidate.event_count.toLocaleString()}</strong><small>Preserved events</small></span><span><strong>{candidate.blocked_count.toLocaleString()}</strong><small>Identity blocked</small></span><span><strong>{candidate.quarantined_count.toLocaleString()}</strong><small>Quarantined</small></span></div><p>{backlogHelp(candidate)}</p><button className="button secondary" type="button" disabled={!candidate.operator_actionable || Boolean(enrichingKey && enrichingKey === candidate.active_user_key)} onClick={() => { if (candidate.resolution_path === 'ACTIVE_USER_ENRICHMENT') void openEnrichment(candidate); else setHistoricalDialog({ candidate }) }}><Icon name="shield" />{candidate.resolution_path === 'ACTIVE_USER_ENRICHMENT' ? enrichingKey && enrichingKey === candidate.active_user_key ? 'Opening current user…' : 'Enrich current user' : candidate.resolution_path === 'CURRENT_IDENTITY_EVIDENCE' ? 'Verify against current identity' : 'Enter verified HR evidence'}</button></article>)}</div>
      {historicalReport && !diagnosticErrors.history && !historyCount && <div className="empty-state"><Icon name="shield" /><h3>No preserved attendance awaits identity evidence.</h3><p>Historical identity delivery is clear for this terminal.</p></div>}
    </section>
  )

  // The server turns an ended access into REVOKING within seconds; this page hears about it a little later.
  const currentLease = selected?.active_lease
  const leaseState = currentLease?.state === 'ACTIVE' && leaseEnded(currentLease.expires_at) ? 'REVOKING' : currentLease?.state
  // After a failed revoke the person stays administrator until the end time: say that, not “Overdue”.
  const leaseTitle = leaseState === 'OVERDUE' && currentLease?.expires_at && !leaseEnded(currentLease.expires_at)
    ? 'Still active, the revoke did not work'
    : humanizeStatus(leaseState)

  return (
    <div className="users-workspace">
      <PageHeader title="Users" description="Terminal identities for one selected device. Every change is scoped to that terminal and audited." action={selected && <div className="page-action-stack"><button className="button primary" type="button" disabled={!canCreate} title={!canCreate ? createReason : undefined} aria-describedby={!canCreate ? 'create-user-disabled-reason' : undefined} onClick={() => setDialog({ mode: 'create' })}><Icon name="userPlus" /> Add user</button>{!canCreate && <small id="create-user-disabled-reason">{createReason}</small>}</div>} />
      <TerminalPicker devices={devices} selectedDeviceId={selectedDeviceId} detail={selected} loading={loadingSelected} open={pickerOpen} onOpenChange={setPickerOpen} onSelect={onSelectDevice} />
      {!selected ? !pickerOpen && (loadingSelected ? <section className="panel empty-state is-loading users-select-empty" role="status"><Icon name="refresh" /><h2>Loading this terminal…</h2></section> : <section className="panel empty-state users-select-empty"><Icon name="users" /><h2>Choose a terminal to manage its users</h2>{selectedDeviceId && diagnosticErrors.device && <p role="alert"><strong>{diagnosticErrors.device}</strong></p>}<p>Every change, enrollment access and identity review applies to exactly one authorized terminal.</p></section>) : <>
        {isBackup && <section className="capability-banner pattern-waiting" aria-label="Backup ESP" role="note"><Icon name="shield" /><div><strong>{backupOf?.name ? `This is a backup ESP. Manage users on its main device ${backupOf.name}.` : 'This is a backup ESP. Manage users on its main device.'}</strong><span>Both ESPs read the same terminal. Only the main device may change its users, so changes are switched off here.</span></div>{backupOf?.connectorId && <button className="button secondary" type="button" onClick={() => onSelectDevice(backupOf.connectorId!)}><Icon name="server" /> Open main device</button>}</section>}
        {writeException && <section className="capability-banner pattern-waiting" aria-label="Terminal write exception"><Icon name="shield" /><div><strong>{capabilities.write_exception_permanent ? 'Permanent device write exception' : capabilities.write_exception_pending_firmware ? 'Permanent write approval · firmware update pending' : 'Temporary write exception'}</strong><span>{capabilities.write_exception_permanent ? 'No automatic expiry. Applies only to this device and terminal.' : `Expires ${dateTime(String(capabilities.write_exception_expires_at))}.${capabilities.write_exception_pending_firmware ? ' Install BLD1 permanent firmware to remove this limit.' : ''}`} This model is not qualified. Administrator-role changes remain disabled.</span></div><StatusBadge state="PROFILE_EXCEPTION" /></section>}
        {selected.firmware_family === 'hikvision' && selected.zkt?.terminal_binding_state === 'CONFIRMED' && <section className="capability-banner pattern-confirmed" aria-label="Terminal identity verified"><Icon name="check" /><div><strong>Terminal identity verified</strong><span>Serial <code>{selected.zkt.serial}</code> is confirmed.</span></div><StatusBadge state="CONFIRMED" /></section>}
        {terminalBindingNeedsAction && !isRemoved ? <section className="terminal-confirmation-card pattern-waiting" aria-labelledby="terminal-confirmation-heading"><span className="terminal-confirmation-symbol"><Icon name="shield" /></span><div className="terminal-confirmation-card-copy"><p className="eyebrow">ONE-TIME TERMINAL SAFETY CHECK</p><h2 id="terminal-confirmation-heading">Confirm this physical terminal</h2><p>ADD has authenticated the device and observed ZKT serial <code>{selected.zkt?.serial}</code>. An administrator can bind it here with the normal ADD password—no provisioning session is required.</p><div className="terminal-confirmation-meta"><span><Icon name="server" />{selected.zkt?.model || (selected.firmware_family === 'hikvision' ? 'Hikvision terminal' : 'ZKT terminal')}</span><span><Icon name={selected.connected ? 'check' : 'alert'} />{selected.connected ? 'Ready for verification' : 'Offline · confirmation will queue'}</span></div></div><div className="terminal-confirmation-card-action"><StatusBadge state="ACTION REQUIRED" /><button className="button primary" type="button" onClick={() => setSerialConfirmationOpen(true)}><Icon name="shield" /> Confirm terminal serial</button><small>User writes stay read-only until device acknowledgement.</small></div></section>
          : terminalBindingPending && !isRemoved ? <section className="terminal-confirmation-card is-pending pattern-waiting" aria-label="Terminal serial confirmation pending"><span className="terminal-confirmation-symbol"><Icon name="refresh" /></span><div className="terminal-confirmation-card-copy"><p className="eyebrow">TERMINAL BINDING IN PROGRESS</p><h2>Waiting for device acknowledgement</h2><p>Authorization was accepted. ADD will unlock user writes only after the ESP stores serial <code>{selected.zkt?.serial}</code> and the terminal passes its stability checks.</p></div><div className="terminal-confirmation-card-action"><StatusBadge state={selected.connected ? 'VERIFYING' : 'WAITING FOR DEVICE'} live={selected.connected} /><small>{selected.connected ? 'Verification is being tracked below.' : 'Keep the ADD device powered and connected.'}</small></div></section>
            : !baseWritable && (isRemoved || !isBackup) && <div className="capability-banner pattern-waiting"><Icon name="shield" /><div><strong>Users of this machine cannot be changed from ADD right now.</strong><span>{actionReason}</span></div><StatusBadge state={isRemoved ? 'REMOVED' : selected.zkt?.certification_state || 'READ ONLY'} /></div>}
        {diagnosticErrors.device && <div className="capability-banner pattern-waiting"><Icon name="alert" /><div><strong>Live terminal status is temporarily unavailable.</strong><span>{diagnosticErrors.device}</span></div><button className="button secondary" type="button" onClick={retryDiagnostics}>Retry</button></div>}
        {diagnosticErrors.deletion && !diagnosticErrors.device && !deletionJob && <div className="capability-banner pattern-waiting"><Icon name="alert" /><div><strong>ADD could not check if people are being deleted from this machine.</strong><span>{diagnosticErrors.deletion}</span></div><button className="button secondary" type="button" onClick={retryDiagnostics}>Retry</button></div>}
        {selected.active_lease && <div className={`active-lease-banner pattern-${statusPattern(leaseState)}`}><span className="command-symbol"><Icon name="shield" /></span><div><p className="eyebrow">TEMPORARY ENROLLMENT ACCESS</p><h3>{leaseTitle}</h3><p>{leasePerson(selected.active_lease) && <><strong>{leasePerson(selected.active_lease)}</strong> · </>}{leaseEndText(selected.active_lease.expires_at, selected.active_lease.state)}{selected.active_lease.expires_at ? ` · ${dateTime(selected.active_lease.expires_at)}` : ''}{selected.active_lease.last_error ? ` · ${selected.active_lease.last_error}` : ''}</p></div><button className="button destructive" type="button" disabled={selected.active_lease.state === 'REVOKING'} onClick={() => setRevokeLeaseOpen(true)}>Revoke access</button></div>}
        {shownCommand && <CommandProgress command={shownCommand} onCancel={cancelCommand} onDismiss={() => closeCommand(shownCommand)} />}
        {deletionJob && <BulkDeletionProgress key={deletionJob.job_id} job={deletionJob} onCancel={cancelDeletionJob} onDismiss={() => { rememberClosedBox('deletion', deletionJob.connector_id, deletionJob.job_id); setDeletionJob(null) }} />}
        <CnicChangeProgress changes={cnicChanges} onOpenJob={(jobId) => openCnicChanges({ jobId })} onOpenList={(filter) => openCnicChanges({ filter })} onPastCnics={setPastCnics} />

        <section className="metric-grid users-metrics" aria-label="Selected terminal user indicators"><Metric label="Terminal users" value={totalText} detail={`${rows.length.toLocaleString()} loaded in this view`} icon="users" /><Metric label="CNIC complete" value={countsReady && identityTotal ? `${completeness}%` : '–'} detail={countsReady ? `${identityComplete.toLocaleString()} of ${identityTotal.toLocaleString()} identities` : 'Not loaded yet'} icon="check" tone={!countsReady || !identityTotal ? 'neutral' : completeness === 100 ? 'positive' : 'warning'} /><Metric label="Identity attention" value={countsReady ? identitiesNeedingAttention.toLocaleString() : '–'} detail="Missing CNIC or unresolved duplicate" icon="alert" tone={!countsReady ? 'neutral' : identitiesNeedingAttention ? 'warning' : 'positive'} /><Metric label="Preserved backlog" value={historyText} detail="Events awaiting identity evidence" icon="shield" tone={!historicalReport ? 'neutral' : historyCount ? 'warning' : 'positive'} /></section>

        <div ref={tabsRef} className="section-tabs users-section-tabs" role="tablist" aria-label="User workspace sections">{userSections.map((item) => {
          // CNIC changes shows a count only when something waits for the operator.
          const count = item.id === 'directory' ? totalText : item.id === 'identity' ? identityText : item.id === 'history' ? historyText : cnicChanges.needsYou.count ? `${cnicChanges.needsYou.count.toLocaleString()}${cnicChanges.needsYou.more ? '+' : ''}` : ''
          return <button key={item.id} id={`users-tab-${item.id}`} role="tab" type="button" aria-selected={section === item.id} aria-controls={`users-panel-${item.id}`} tabIndex={section === item.id ? 0 : -1} className={section === item.id ? 'active' : ''} onClick={() => selectSection(item.id)} onKeyDown={handleTabKey}><Icon name={item.icon} /><span className="tab-word" data-word={item.label}>{item.label}</span>{count && <strong title={item.id === 'cnic' ? 'Waiting for a decision or needing a look' : undefined}>{count}</strong>}</button>
        })}</div>
        <div id={`users-panel-${section}`} role="tabpanel" aria-labelledby={`users-tab-${section}`}>{section === 'directory' ? directoryPanel : section === 'identity' ? identityPanel : section === 'history' ? historicalPanel : <CnicChangesSection connectorId={selectedDeviceId} devices={devices} onSelectDevice={onSelectDevice} changes={cnicChanges} focus={cnicChangeFocus} onFocusApplied={forgetCnicChangeFocus} onPastCnics={setPastCnics} toast={toast} />}</div>

        {selectedUsers.length > 0 && <aside className="bulk-selection-bar" aria-live="polite" style={{ '--page-scrollbar': `${pageScrollbar}px` } as CSSProperties}><div><span className="bulk-selection-count">{selectedUsers.length}</span><span><strong>{selectedUsers.length} user{selectedUsers.length === 1 ? '' : 's'} selected</strong>{overBulkLimit ? <small id="bulk-delete-limit" role="alert">Too many users selected. {bulkLimitText}</small> : <small>Only eligible loaded regular users · up to {MAX_BULK_DELETE} per deletion job · attendance remains immutable</small>}</span></div><div><button className="button secondary" type="button" disabled={validatingSelection} onClick={() => {
          setSelectedUserKeys(new Set())
          // The bar goes away with this button: the keyboard goes back to the box that starts a selection.
          const box = selectEligibleRowsRef.current
          ;(box && !box.disabled ? box : document.getElementById(`users-tab-${section}`))?.focus({ preventScroll: true })
        }}>Clear selection</button><button className="button destructive" type="button" disabled={!canDeleteProfile || activeDeletionJob || validatingSelection || overBulkLimit} aria-describedby={overBulkLimit ? 'bulk-delete-limit' : undefined} onClick={() => void openBulkDeletionDialog()}><Icon name="trash" /> {validatingSelection ? 'Validating…' : 'Delete selected'}</button></div></aside>}
      </>}

      {dialog && selected && <UserOperationDialog state={dialog} device={selected} blockedReason={blockedReason(dialog.mode === 'edit' || dialog.mode === 'delete' ? dialog.user : undefined)} onClose={closeUserDialog} onCommand={userCommandStarted} onStale={() => void refreshDirectoryInPlace('full')} toast={toast} />}
      {bulkDialogOpen && selected && selectedUsers.length > 0 && <BulkDeletionDialog users={selectedUsers} device={selected} blockedReason={blockedReason()} onRevalidate={async () => {
        const validation = await revalidateSelection(selectedUsers)
        if (!validation.users.length) {
          setBulkDialogOpen(false)
          toast.error('None of the selected users remain eligible for deletion. Nothing was deleted.')
        }
        return validation
      }} onClose={() => setBulkDialogOpen(false)} onCreated={(job) => { if (job.connector_id === activeTerminalId.current) setDeletionJob(job); toast.notice('Durable bulk deletion job created. ADD will verify one user at a time.') }} />}
      {resolutionDialog && selected && <IdentityResolutionDialog state={resolutionDialog} device={selected} onClose={() => setResolutionDialog(null)} onComplete={(report) => { if (activeTerminalId.current === selectedDeviceId) { setConflictReport(report); void refreshWorkspace() } }} toast={toast} />}
      {historicalDialog && selected && <HistoricalIdentityResolutionDialog state={historicalDialog} device={selected} onClose={() => setHistoricalDialog(null)} onComplete={async () => { await Promise.all([refreshWorkspace(), refreshFleet()]) }} toast={toast} />}
      {pastCnics && selected && <PastCnicsDialog {...pastCnics} serial={selected.zkt?.serial} onClose={() => setPastCnics(null)} onStarted={(job, warning) => {
        setPastCnics(null)
        if (job && activeTerminalId.current === selectedDeviceId) cnicChanges.adopt(job)
        void cnicChanges.refresh()
        cnicChanges.jumpToCards()
        // The change may already have been running with another start date: never call that a success.
        if (warning) toast.error(warning)
        else toast.notice('Those punches will be corrected. Progress shows at the top of this page.')
      }} />}
      {revokeLeaseOpen && selected && <LeaseRevokeDialog device={selected} onClose={() => setRevokeLeaseOpen(false)} onCommand={(next) => { if (activeTerminalId.current === selectedDeviceId) setCommand(next) }} toast={toast} />}
      {serialConfirmationOpen && selected && <TerminalSerialConfirmationDialog device={selected} onClose={() => setSerialConfirmationOpen(false)} onAccepted={(updatedDevice, nextCommand) => { if (activeTerminalId.current === selectedDeviceId) { setDeviceDetail(updatedDevice); setCommand(nextCommand) } }} toast={toast} />}
    </div>
  )
}
