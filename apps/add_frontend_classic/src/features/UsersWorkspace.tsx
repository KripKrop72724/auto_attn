import {
  useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import './UsersWorkspace.css'
import { api, ApiError, queryString } from '../api'
import {
  CommandProgress, Dialog, Metric, PageHeader, StatusBadge, dateTime,
  idempotency, identityConflictText, relativeTime, statusPattern, terminalCommandStates, useToast,
  type HistoricalIdentityDialogState, type IdentityResolutionDialogState, type UserDialogState,
} from '../App'
import { Icon } from '../Icon'
import { AnchoredLayer } from '../AnchoredLayer'
import { humanizeStatus } from '../status'
import { isSpareDevice, pickerDevices, spareDeviceCount } from '../lib/devicePickers'
import { useThrottledRunner } from '../lib/throttle'
import type {
  Command, Device, DeviceUser, HistoricalIdentityReport, IdentityConflictReport,
  IdentityIntegrity, UserDeletionJob,
} from '../types'
import {
  BulkDeletionDialog, BulkDeletionProgress, HistoricalIdentityResolutionDialog,
  IdentityResolutionDialog, UserOperationDialog,
} from './Users'
import {
  CnicChangeProgress, CnicChangesSection, PastCnicsDialog, useCnicChanges, type CnicChangeFocus,
} from './CnicChange'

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

const isBulkSelectionEligible = (user: DeviceUser) =>
  user.privilege !== 14 && !user.read_only && !user.current_command_state

const requestError = (reason: unknown, fallback: string) =>
  reason instanceof Error ? reason.message : fallback

const isAbort = (reason: unknown) => reason instanceof DOMException && reason.name === 'AbortError'

// The server takes at most 500 users per validation and per deletion job
// (schemas.py UserSelectionValidationRequest / BulkUserDeleteRequest).
const MAX_BULK_DELETE = 500
const bulkLimitText = `One deletion job can remove at most ${MAX_BULK_DELETE} users. Delete this batch first, then select the rest.`

// Live updates arrive every 30 s, on window focus and on any fleet command.
// A background directory refresh runs at most this often.
const BACKGROUND_REFRESH_MS = 10_000

type PeopleSearchResponse = { rows: Array<{ connector_id: string; user_id: string }>; limit?: number | null }
const CNIC_SEARCH_INCOMPLETE = 'This CNIC is on many devices and the search may be incomplete. Search by name or user ID instead.'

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
  open,
  onOpenChange,
  onSelect,
}: {
  devices: Device[]
  selectedDeviceId: string
  detail?: Device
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
      .includes(query.trim().toLowerCase())
  const shown = pickerDevices(devices, { includeSpares: showSpares, keepId: selectedDeviceId }).filter(matchesQuery)
  const shownIds = new Set(shown.map((device) => device.connector_id))
  const hiddenSpareMatches = showSpares
    ? 0
    : devices.filter((device) => isSpareDevice(device) && !shownIds.has(device.connector_id) && matchesQuery(device)).length

  useEffect(() => {
    if (open) window.setTimeout(() => searchRef.current?.focus(), 0)
    else setQuery('')
  }, [open])

  const closePicker = useCallback((restoreFocus = true) => {
    onOpenChange(false)
    if (restoreFocus) window.setTimeout(() => triggerRef.current?.focus(), 0)
  }, [onOpenChange])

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

  return (
    <section ref={cardRef} className={`terminal-picker panel ${open ? 'is-open' : ''}`} aria-label="Selected terminal">
      <div className="terminal-picker-current">
        <span className="terminal-picker-icon"><Icon name="server" /></span>
        <div>
          <strong>{selected?.display_name || 'Choose a terminal'}</strong>
          <span>{selected ? [selected.zone_name, selected.zkt?.serial || 'Serial pending', terminalName, selected.zkt?.ip_address].filter(Boolean).join(' · ') : 'Search the authorized national fleet by name, zone, or serial'}</span>
        </div>
        {selected && <dl className="terminal-picker-facts">
          <div><dt>Snapshot</dt><dd>{selected.zkt?.snapshot_complete ? 'Complete' : 'Pending'}</dd></div>
          <div><dt>Last contact</dt><dd>{relativeTime(selected.last_seen_at)}</dd></div>
        </dl>}
        {selected && <StatusBadge state={isSpareDevice(selected) ? 'SPARE' : selected.state} live={!isSpareDevice(selected) && selected.connected} />}
        <button ref={triggerRef} className={`button ${selected ? 'secondary' : 'primary'}`} type="button" aria-expanded={open} aria-haspopup="listbox" aria-controls={open ? 'authorized-terminal-options' : undefined} onClick={() => onOpenChange(!open)}><Icon name="search" /> {selected ? 'Change terminal' : 'Select terminal'}</button>
      </div>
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
          <label className="search-field"><span className="sr-only">Search terminals</span><Icon name="search" /><input ref={searchRef} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'ArrowDown') { event.preventDefault(); resultsRef.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus() } else if (event.key === 'Escape') closePicker() }} placeholder="Search terminal, zone, or serial" /></label>
          {spareCount > 0 && <label className="check-row terminal-picker-spares"><input type="checkbox" checked={showSpares} onChange={(event) => setShowSpares(event.target.checked)} /> Show spare devices ({spareCount.toLocaleString()})</label>}
          <div id="authorized-terminal-options" ref={resultsRef} className="terminal-picker-results" role="listbox" aria-label="Authorized terminals">
            {shown.map((device, index) => (
              <button
                key={device.connector_id}
                type="button"
                role="option"
                aria-selected={device.connector_id === selectedDeviceId}
                onKeyDown={(event) => moveOptionFocus(event, index)}
                onClick={() => { closePicker(false); onSelect(device.connector_id) }}
              >
                <span><strong>{device.display_name}</strong><small>{device.zone_name} · {device.zkt?.serial || 'Serial pending'}</small></span>
                <span><StatusBadge state={isSpareDevice(device) ? 'SPARE' : device.state} /><small>{device.zkt?.user_count == null ? 'Users pending' : `${device.zkt.user_count.toLocaleString()} users`} · {relativeTime(device.last_seen_at)}</small></span>
                {device.connector_id === selectedDeviceId ? <Icon name="check" /> : <Icon name="chevron" />}
              </button>
            ))}
            {!shown.length && <div className="empty-state compact"><Icon name="search" /><p>{hiddenSpareMatches
              ? `No active terminals match. ${hiddenSpareMatches.toLocaleString()} spare ${hiddenSpareMatches === 1 ? 'device matches' : 'devices match'}: tick Show spare devices to see ${hiddenSpareMatches === 1 ? 'it' : 'them'}.`
              : 'No authorized terminals match this search.'}</p></div>}
          </div>
          </div>
        </AnchoredLayer>
      )}
    </section>
  )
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
  onPastCnics: () => void
  onDelete: () => void
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const runAction = (action: () => void) => {
    setOpen(false)
    triggerRef.current?.focus()
    action()
  }
  return (
    <div className="user-row-actions">
      <button className="button secondary small user-edit-action" type="button" aria-label={`Edit ${user.display_name}`} disabled={!canEdit} title={!canEdit ? editReason : undefined} onClick={onEdit}><Icon name="edit" /> Edit</button>
      <button ref={triggerRef} className="icon-button user-more-action" type="button" aria-label={`More actions for ${user.display_name}`} title="More actions" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((value) => !value)}><Icon name="more" /></button>
      {open && <AnchoredLayer anchorRef={triggerRef} className="user-action-layer" mobileSheet preferredWidth={290} onDismiss={(reason) => { setOpen(false); if (reason === 'escape') triggerRef.current?.focus() }}>
        <div className="user-action-menu-panel" role="group" aria-label={`Actions for ${user.display_name}`}>
          <button type="button" aria-label={`Enrollment access for ${user.display_name}`} disabled={!canLease} onClick={() => runAction(onLease)}><Icon name="shield" /><span><strong>Enrollment access</strong><small>{canLease ? 'Grant a 10-minute administrator lease' : leaseReason}</small></span></button>
          <button type="button" aria-label={`Past CNICs of ${user.display_name}`} disabled={!user.cnic_available} onClick={() => runAction(onPastCnics)}><Icon name="clock" /><span><strong>Past CNICs…</strong><small>{user.cnic_available ? 'Correct punches saved under an older CNIC' : 'Add a CNIC for this person first.'}</small></span></button>
          <button type="button" className="danger-action" aria-label={`Delete ${user.display_name}`} disabled={!canDelete} onClick={() => runAction(onDelete)}><Icon name="trash" /><span><strong>Delete user</strong><small>{canDelete ? 'Preserves attendance and identity history' : deleteReason}</small></span></button>
        </div>
      </AnchoredLayer>}
    </div>
  )
}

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
      toast.notice('Enrollment access revocation is queued and will be verified on the terminal.')
      onClose()
    } catch (reason) {
      setError(requestError(reason, 'Enrollment access could not be revoked.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog titleId="revoke-enrollment-access-title" title="Revoke enrollment access" description="End the temporary administrator lease before its automatic expiry." onClose={onClose}>
      <div className="dialog-body">
        <div className="destructive-copy pattern-blocked"><Icon name="shield" /><div><h3>{device.display_name}</h3><p>Lease state {lease.state.replaceAll('_', ' ')} · expires {relativeTime(lease.expires_at)}</p><p>The terminal will verify that the user returned to regular access.</p></div></div>
        <label>Type “REVOKE ACCESS”<input value={confirmation} onChange={(event) => setConfirmation(event.target.value)} autoComplete="off" /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions"><button className="button secondary" type="button" onClick={onClose}>Cancel</button><button className="button destructive" type="button" disabled={busy || confirmation !== 'REVOKE ACCESS'} onClick={() => void revoke()}>{busy ? 'Queuing revocation…' : 'Revoke access'}</button></footer>
      </div>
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
      onClose={onClose}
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
        <label>ADD administrator password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" autoFocus /></label>
        {error && <div className="message pattern-blocked" role="alert"><Icon name="alert" />{error}</div>}
        <footer className="dialog-actions"><button className="button secondary" type="button" onClick={onClose}>Cancel</button><button className="button primary" type="submit" disabled={!password || busy}>{busy ? 'Authorizing…' : 'Confirm terminal serial'}</button></footer>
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
  const requestedUserId = new URLSearchParams(window.location.search).get('user_id')?.trim() || ''
  const selectedFromFleet = devices.find((device) => device.connector_id === selectedDeviceId)
  const [deviceDetail, setDeviceDetail] = useState<Device | null>(null)
  const selected = deviceDetail?.connector_id === selectedDeviceId ? deviceDetail : selectedFromFleet
  const [section, setSection] = useState<UsersSection>('directory')
  const [pickerOpen, setPickerOpen] = useState(!selectedDeviceId)
  const [rows, setRows] = useState<DeviceUser[]>([])
  const [integrity, setIntegrity] = useState<IdentityIntegrity | null>(null)
  const [conflictReport, setConflictReport] = useState<IdentityConflictReport | null>(null)
  const [historicalReport, setHistoricalReport] = useState<HistoricalIdentityReport | null>(null)
  const [deletionJob, setDeletionJob] = useState<UserDeletionJob | null>(null)
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  const [query, setQuery] = useState(requestedUserId)
  const [cnicQuery, setCnicQuery] = useState('')
  const [identity, setIdentity] = useState('ALL')
  const [role, setRole] = useState('ALL')
  const [loadingDirectory, setLoadingDirectory] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false)
  const [directoryError, setDirectoryError] = useState('')
  const [cnicNotice, setCnicNotice] = useState('')
  const [diagnosticErrors, setDiagnosticErrors] = useState<Partial<Record<DiagnosticKey, string>>>({})
  const [dialog, setDialog] = useState<UserDialogState>(null)
  const [resolutionDialog, setResolutionDialog] = useState<IdentityResolutionDialogState>(null)
  const [historicalDialog, setHistoricalDialog] = useState<HistoricalIdentityDialogState>(null)
  const [bulkDialogOpen, setBulkDialogOpen] = useState(false)
  const [validatingSelection, setValidatingSelection] = useState(false)
  const [revokeLeaseOpen, setRevokeLeaseOpen] = useState(false)
  const [serialConfirmationOpen, setSerialConfirmationOpen] = useState(false)
  const [command, setCommand] = useState<Command | null>(null)
  // CNIC changes: past attendance being corrected after a person's CNIC changed.
  const cnicChanges = useCnicChanges(selectedDeviceId, revision)
  const refreshCnicChanges = cnicChanges.refresh
  const [pastCnicsUser, setPastCnicsUser] = useState<DeviceUser | null>(null)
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
  // A refresh asked for while a load is in flight runs once that load settles.
  const pendingRefresh = useRef<'full' | 'light' | null>(null)
  const nextCursorRef = useRef<number | null>(null)
  nextCursorRef.current = nextCursor
  const refreshInPlaceRef = useRef<(mode: 'full' | 'light') => Promise<void>>(async () => {})
  const [directoryReady, setDirectoryReady] = useState(false)
  const [enrichingKey, setEnrichingKey] = useState('')
  const [pollRetry, setPollRetry] = useState(0)
  const syncRequest = useRef<{ device: string; key: string } | null>(null)
  const diagnosticsRequest = useRef<AbortController | null>(null)
  const knownUsers = useRef<Map<string, DeviceUser>>(new Map())
  const activeTerminalId = useRef(selectedDeviceId)
  activeTerminalId.current = selectedDeviceId
  const selectEligibleRowsRef = useRef<HTMLInputElement>(null)
  const revisionRef = useRef(revision)
  const openedRequestedUser = useRef('')
  const tabsRef = useRef<HTMLDivElement>(null)
  const userTableRef = useRef<HTMLDivElement>(null)
  const userVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => userTableRef.current,
    estimateSize: () => 92,
    overscan: 10,
    enabled: rows.length >= 200,
  })

  const cnicError = cnicQuery && !/^\d{13}$/.test(cnicQuery) ? 'Exact CNIC must contain 13 digits.' : ''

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
  const findByCnic = useCallback(async (signal: AbortSignal): Promise<UsersDirectoryResponse & { incomplete: boolean }> => {
    const search = await api<PeopleSearchResponse>('/api/v2/people/search', {
      method: 'POST',
      body: JSON.stringify({ q: cnicQuery }),
      signal,
    })
    const searchRows = search.rows || []
    const userIds = [...new Set(searchRows
      .filter((row) => row.connector_id === selectedDeviceId)
      .map((row) => row.user_id))]
    // The people search is capped fleet-wide. A CNIC enrolled on many devices
    // may be cut off before this terminal: say so instead of "no match".
    const incomplete = !userIds.length && Boolean(search.limit) && searchRows.length >= Number(search.limit)
    const text = query.trim().toLowerCase()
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
    return { rows: [...found.values()], next_cursor: null, device: last?.device, identity_integrity: last?.identity_integrity, incomplete }
  }, [cnicQuery, fetchUsersPage, query, selectedDeviceId])

  // Explicit load: the first page for new filters (replace) or the next page (append).
  const loadDirectory = useCallback(async (cursor?: number, append = false) => {
    if (!selectedDeviceId || cnicError) {
      if (!selectedDeviceId) { setRows([]); setIntegrity(null); setNextCursor(null) }
      if (cnicError) setDirectoryError(cnicError)
      return
    }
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
      const response = cnicQuery && !append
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
      if (!append) setCnicNotice('incomplete' in response && response.incomplete ? CNIC_SEARCH_INCOMPLETE : '')
      setNextCursor(response.next_cursor ?? null)
      if (response.identity_integrity) setIntegrity(response.identity_integrity)
      mergeDirectoryDevice(response.device)
      if (!append) setDirectoryReady(true)
    } catch (reason) {
      if (isAbort(reason) || owner.current !== controller) return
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
  }, [cnicError, cnicQuery, fetchUsersPage, findByCnic, mergeDirectoryDevice, pruneSelection, query, selectedDeviceId])

  // Background refresh: re-read the rows already on screen in place. Loaded
  // pages, scroll position and selection stay; only a filter or terminal
  // change resets. "full" (Refresh view, a finished command or job) re-reads
  // every loaded row. "light" (live updates) reads one page and merges it,
  // so a big loaded list does not cost a full directory scan per page.
  const refreshDirectoryInPlace = useCallback(async (mode: 'full' | 'light' = 'full') => {
    if (!selectedDeviceId || cnicError) return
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
      let incomplete = false
      if (cnicQuery) {
        const found = await findByCnic(controller.signal)
        last = found
        collected = found.rows
        incomplete = found.incomplete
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
      setNextCursor(next)
      setDirectoryError('')
      if (cnicQuery) setCnicNotice(incomplete ? CNIC_SEARCH_INCOMPLETE : '')
      if (last?.identity_integrity) setIntegrity(last.identity_integrity)
      mergeDirectoryDevice(last?.device)
    } catch (reason) {
      if (isAbort(reason) || backgroundRequest.current !== controller) return
      // Keep the rows on screen; say that they may be out of date.
      setDirectoryError(requestError(reason, 'The terminal directory could not be refreshed.'))
    } finally {
      if (backgroundRequest.current === controller) backgroundRequest.current = null
    }
  }, [cnicError, cnicQuery, fetchUsersPage, findByCnic, mergeDirectoryDevice, pruneSelection, query, selectedDeviceId])
  refreshInPlaceRef.current = refreshDirectoryInPlace

  const loadDiagnostics = useCallback(async () => {
    if (!selectedDeviceId) return
    diagnosticsRequest.current?.abort()
    const controller = new AbortController()
    diagnosticsRequest.current = controller
    setLoadingDiagnostics(true)
    setDiagnosticErrors({})
    const setFailure = (key: DiagnosticKey, reason: unknown, fallback: string) => {
      if (controller.signal.aborted) return
      setDiagnosticErrors((current) => ({ ...current, [key]: requestError(reason, fallback) }))
    }
    const tasks = [
      api<Device>(`/api/v1/devices/${selectedDeviceId}`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) setDeviceDetail(value) }).catch((reason) => setFailure('device', reason, 'Terminal status is temporarily unavailable.')),
      api<IdentityConflictReport>(`/api/v2/devices/${selectedDeviceId}/identity-conflicts`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) setConflictReport(value) }).catch((reason) => setFailure('identity', reason, 'Identity review could not be loaded.')),
      api<HistoricalIdentityReport>(`/api/v2/devices/${selectedDeviceId}/historical-identities`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) setHistoricalReport(value?.totals ? value : null) }).catch((reason) => setFailure('history', reason, 'Historical identity backlog could not be loaded.')),
      api<{ job: UserDeletionJob | null }>(`/api/v2/devices/${selectedDeviceId}/user-deletion-jobs/latest`, { signal: controller.signal }).then((value) => { if (!controller.signal.aborted) setDeletionJob(value.job) }).catch((reason) => setFailure('deletion', reason, 'Deletion-job status could not be loaded.')),
    ]
    await Promise.allSettled(tasks)
    if (diagnosticsRequest.current === controller) setLoadingDiagnostics(false)
  }, [selectedDeviceId])

  const refreshWorkspace = useCallback(async () => {
    // A finished edit may have recorded a CNIC change: read those too, without waiting on them.
    void refreshCnicChanges()
    await Promise.all([refreshDirectoryInPlace('full'), loadDiagnostics()])
  }, [loadDiagnostics, refreshCnicChanges, refreshDirectoryInPlace])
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
    setCnicNotice('')
    setSection('directory')
    setPickerOpen(!selectedDeviceId)
    setRows([])
    setIntegrity(null)
    setConflictReport(null)
    setHistoricalReport(null)
    setDeletionJob(null)
    setDeviceDetail(null)
    setNextCursor(null)
    setQuery(requestedUserId)
    setCnicQuery('')
    setIdentity('ALL')
    setRole('ALL')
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
    setPastCnicsUser(null)
    setCnicChangeFocus(null)
    setCommand(null)
    setEnrichingKey('')
    openedRequestedUser.current = ''
  }, [liveRefresh, requestedUserId, selectedDeviceId])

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
        const finished = !['QUEUED', 'RUNNING', 'CANCEL_REQUESTED'].includes(response.job.status)
        setDeletionJob(response.job)
        if (finished) {
          setSelectedUserKeys(new Set())
          await Promise.all([refreshWorkspace(), refreshFleet()])
          if (response.job.status === 'SUCCEEDED') toast.notice('Every selected user was deleted and verified; attendance was preserved.')
          else toast.error(`Bulk deletion ended as ${response.job.status}. Review the per-user result.`)
        }
      } catch (reason) {
        toast.error(requestError(reason, 'Unable to refresh deletion progress.'))
      }
    }, 1600)
    return () => window.clearTimeout(timeout)
  }, [deletionJob, refreshFleet, refreshWorkspace, toast])

  // The command this page started wins while it runs. Once it ends, a newer
  // command the server reports for this terminal takes over.
  const detailCommand = selected?.active_command || null
  const trackedCommand = command && (!terminalCommandStates.has(command.status) || !detailCommand || detailCommand.command_id === command.command_id || terminalCommandStates.has(detailCommand.status))
    ? command
    : detailCommand || command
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
          await Promise.all([refreshWorkspace(), refreshFleet()])
          if (updated.status === 'SUCCEEDED') toast.notice(`${updated.type.replaceAll('_', ' ')} completed and was verified.`)
          else toast.error(updated.error_message || `${updated.type.replaceAll('_', ' ')} ended as ${updated.status}.`)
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

  const cancelCommand = async (row: Command) => {
    try {
      setCommand(await api<Command>(`/api/v2/commands/${row.command_id}/cancel`, { method: 'POST', body: '{}' }))
      await refreshWorkspace()
    } catch (reason) {
      toast.error(requestError(reason, 'Unable to cancel command.'))
    }
  }

  const syncFromTerminal = async () => {
    if (!selectedDeviceId) return
    if (syncRequest.current?.device !== selectedDeviceId) syncRequest.current = { device: selectedDeviceId, key: idempotency('terminal-refresh') }
    try {
      const response = await api<Command>(`/api/v1/devices/${selectedDeviceId}/users/refresh`, { method: 'POST', body: JSON.stringify({ idempotency_key: syncRequest.current.key }) })
      syncRequest.current = null
      setCommand(response)
      toast.notice('Terminal user synchronization is queued and durably tracked.')
    } catch (reason) {
      toast.error(requestError(reason, 'Terminal user synchronization could not be queued.'))
    }
  }

  const cancelDeletionJob = async (password: string) => {
    if (!deletionJob) return
    try {
      const response = await api<{ job: UserDeletionJob }>(`/api/v2/user-deletion-jobs/${deletionJob.job_id}/cancel`, { method: 'POST', body: JSON.stringify({ password }) })
      setDeletionJob(response.job)
      toast.notice('Cancellation recorded. A running user will finish verification; untouched users will be skipped.')
    } catch (reason) {
      toast.error(requestError(reason, 'Unable to cancel deletion job.'))
      throw reason
    }
  }

  const backupOf = backupMainDevice(selected, devices)
  // Only the device's current role makes it a backup. A board promoted or unlinked
  // while offline can still carry REDUNDANT_BACKUP until its next status report;
  // the reason map below explains that without calling it a backup.
  const isBackup = Boolean(backupOf)
  const backupMainName = backupOf?.name || 'its main device'
  const baseWritable = !isBackup && Boolean(selected?.zkt?.snapshot_complete && (selected.zkt.certification_state === 'CERTIFIED' || (selected.firmware_family === 'hikvision' && ['PROFILE_PILOT', 'PROFILE_EXCEPTION'].includes(selected.zkt.certification_state))))
  const migratedBindingWithoutPin = Boolean(
    selected?.zkt?.serial
    && selected.zkt.terminal_binding_state === 'CONFIRMED'
    && !selected.zkt.expected_serial
    && selected.zkt.confirmed_serial === selected.zkt.serial
    && selected.zkt.serial_confirmed_by === 'MIGRATED_PREEXISTING',
  )
  const terminalBindingNeedsAction = Boolean(
    selected?.zkt?.serial
    && (selected.zkt.terminal_binding_state === 'SERIAL_CONFIRMATION_REQUIRED'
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
  const actionReasonCode = isBackup ? 'BACKUP_READ_ONLY' : selected?.zkt?.writes_disabled_reason || ''
  const actionReason = ({
    TERMINAL_SERIAL_CONFIRMATION_REQUIRED: 'Confirm the physical terminal before managing its users.',
    TERMINAL_SERIAL_PENDING_DEVICE_ACK: 'Terminal binding is waiting for verified device acknowledgement.',
    TERMINAL_SERIAL_PIN_FAILED: 'The previous terminal confirmation was not verified. Review the serial and retry.',
    STABILITY_CERTIFICATION_PENDING: 'Terminal binding succeeded; safety observations are still in progress.',
    HIKVISION_WRITE_QUALIFICATION_PENDING: 'Terminal identity is verified. Hikvision profile controls are awaiting firmware support and device qualification; repeating serial verification will not enable them.',
    FULL_USER_SNAPSHOT_REQUIRED: 'A complete terminal user snapshot is required before user writes can begin.',
    USER_SNAPSHOT_TRUNCATED: 'The latest terminal user snapshot was incomplete. Synchronize the terminal and retry.',
    LEGACY_28_BYTE_RECORD: 'This terminal record format does not support certified user editing.',
    SERIAL_MISMATCH: 'The reported terminal serial does not match the confirmed terminal binding.',
    DUPLICATE_SERIAL: 'This terminal serial is already claimed by another authenticated device.',
    BACKUP_READ_ONLY: `This is a backup ESP. Manage users on ${backupMainName}.`,
    REDUNDANT_BACKUP: 'This device was a backup and is still read-only. User changes come back after its next status report.',
  } as Record<string, string>)[actionReasonCode]
    || 'This terminal capability is not certified or its complete snapshot is pending.'
  const createReason = !baseWritable ? actionReason : capabilities.create_user !== true ? 'This terminal does not advertise the certified create-user capability.' : ''
  const editCapabilityReason = !baseWritable ? actionReason : capabilities.user_write !== true ? 'This terminal does not advertise the certified user-write capability.' : ''
  // One rule for the Edit button, the Attendance "Add CNIC" link and backlog enrichment.
  const userEditReason = (user: DeviceUser) => user.current_command_state
    ? `Another change (${humanizeStatus(user.current_command_state).toLowerCase()}) is still running for this user. Wait for it to finish.`
    : user.read_only ? 'This record is read-only.' : !canEditProfile ? editCapabilityReason : ''
  const leaseCapabilityReason = !baseWritable ? actionReason : capabilities.admin_lease !== true ? 'This terminal does not advertise certified temporary enrollment access.' : ''
  const deleteCapabilityReason = !baseWritable ? actionReason : capabilities.delete_user !== true ? 'This terminal does not advertise the certified delete-user capability.' : ''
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
          ? `${removed} selected user${removed === 1 ? '' : 's'} no longer eligible and was removed. Review the refreshed selection.`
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
  const allVisibleEligibleSelected = eligibleRows.length > 0
    && eligibleRows.every((user) => selectedUserKeys.has(user.user_key))
  const selectionSummary = `${selectedUsers.length === selectedVisibleUsers.length
    ? `${selectedVisibleUsers.length} selected of ${eligibleRows.length} eligible`
    : `${selectedVisibleUsers.length} selected of ${eligibleRows.length} eligible in view · ${selectedUsers.length} total`} · up to ${MAX_BULK_DELETE} per deletion job`
  const overBulkLimit = selectedUsers.length > MAX_BULK_DELETE
  useEffect(() => {
    if (selectEligibleRowsRef.current) {
      selectEligibleRowsRef.current.indeterminate = selectedVisibleUsers.length > 0
        && selectedVisibleUsers.length < eligibleRows.length
    }
  }, [eligibleRows.length, selectedVisibleUsers.length])
  const identityComplete = integrity?.with_cnic ?? rows.filter((row) => row.identity_complete).length
  const identityTotal = integrity?.total_users ?? selected?.zkt?.user_count ?? rows.length
  const completeness = identityTotal ? Math.round(identityComplete * 100 / identityTotal) : 0
  const identitiesNeedingAttention = (integrity?.missing_cnic ?? 0) + (integrity?.unresolved_duplicate_users ?? 0)
  const historyCount = historicalReport?.totals.unresolved_events ?? 0
  const identityCount = conflictReport?.unresolved_groups ?? 0
  const activeFilters = [
    query && { key: 'query', label: `Search: ${query}` },
    cnicQuery && { key: 'cnic', label: `Exact CNIC: ${cnicQuery}` },
    identity !== 'ALL' && { key: 'identity', label: `Identity: ${identity.replaceAll('_', ' ').toLowerCase()}` },
    role !== 'ALL' && { key: 'role', label: role === '14' ? 'Administrators' : 'Regular users' },
  ].filter(Boolean) as Array<{ key: string; label: string }>

  const clearFilter = (key: string) => {
    if (key === 'query') setQuery('')
    if (key === 'cnic') setCnicQuery('')
    if (key === 'identity') setIdentity('ALL')
    if (key === 'role') setRole('ALL')
  }
  const clearFilters = () => { setQuery(''); setCnicQuery(''); setIdentity('ALL'); setRole('ALL') }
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
      if (reason) toast.error(`${user.display_name} cannot be edited right now. ${reason}`)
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
    if (!requestedUserId || openedRequestedUser.current === requestedUserId || !selected) return
    if (!directoryReady || loadingDirectory) return
    openedRequestedUser.current = requestedUserId
    setSection('directory')
    if (isBackup) {
      toast.error(`This is a backup ESP. Add the CNIC for user ${requestedUserId} on ${backupMainName}.`)
      return
    }
    const requested = rows.find((row) => row.user_id === requestedUserId)
    if (!requested) {
      toast.error(`User ${requestedUserId} is not on ${selected.display_name}. The user may have been deleted or may use a different user ID. Sync from terminal, or search for the employee by name.`)
      return
    }
    const reason = userEditReason(requested)
    if (reason) toast.error(`The CNIC for ${requested.display_name} cannot be added right now. ${reason}`)
    else setDialog({ mode: 'edit', user: requested })
  })

  const handleTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const tabs = Array.from(tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]') || [])
    const current = tabs.indexOf(event.currentTarget)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    tabs[next]?.focus()
    tabs[next]?.click()
  }

  const selectSection = (nextSection: UsersSection) => {
    setSection(nextSection)
    window.requestAnimationFrame(() => {
      const strip = tabsRef.current
      if (!strip) return
      if (typeof strip.scrollIntoView === 'function') strip.scrollIntoView({ block: 'start' })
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
    selectSection('cnic')
  }

  const renderUserRow = (user: DeviceUser, style?: CSSProperties, virtualIndex?: number) => {
    const rowBusy = Boolean(user.current_command_state)
    const editReason = userEditReason(user)
    const leaseReason = selected?.active_lease ? 'Another enrollment lease is already active on this terminal.' : user.privilege === 14 ? 'This user is already an administrator.' : rowBusy ? `Operation ${user.current_command_state} is already active.` : user.read_only ? 'This record is read-only.' : leaseCapabilityReason
    const deleteReason = user.privilege === 14 ? 'Permanent administrators cannot be deleted here.' : rowBusy ? `Operation ${user.current_command_state} is already active.` : user.read_only ? 'This record is read-only.' : activeDeletionJob ? 'A durable deletion job is already active for this terminal.' : deleteCapabilityReason
    const rowCanEdit = !editReason
    const rowCanLease = canGrantLease && user.privilege === 0 && !user.read_only && !rowBusy
    const rowCanDelete = canDeleteProfile && user.privilege !== 14 && !user.read_only && !rowBusy && !activeDeletionJob
    return (
      <article ref={virtualIndex == null ? undefined : userVirtualizer.measureElement} data-index={virtualIndex} style={style} key={user.user_key} className={`user-directory-row ${user.identity_conflict_resolved ? 'identity-resolved' : user.identity_conflict_code ? 'identity-conflict' : user.identity_complete ? '' : 'identity-missing'}`} aria-label={`${user.display_name}, user ${user.user_id}`}>
        <div className="user-directory-cell user-person" data-label="Identity">
          <label className="user-select-hit"><input className="user-select" type="checkbox" aria-label={`Select ${user.display_name} for bulk deletion`} checked={selectedUserKeys.has(user.user_key)} disabled={!rowCanDelete || validatingSelection} onChange={(event) => toggleUser(user.user_key, event.target.checked)} /><span className="sr-only">Select user</span></label>
          <span className="avatar">{user.display_name.slice(0, 2).toUpperCase()}</span>
          <span><strong>{user.display_name}</strong><small>{user.identity_conflict_code ? identityConflictText(user) : user.cnic_masked || (user.cnic_format_suspect ? 'CNIC typed in an unsupported format · confirm with HR, then edit' : 'CNIC missing · punches blocked until enriched')}</small></span>
        </div>
        <div className="user-directory-cell" data-label="Terminal record"><strong>User {user.user_id}</strong><small>UID {user.uid} · version {user.row_version}</small><code>{user.machine_name_preview || 'No machine preview'}</code></div>
        <div className="user-directory-cell user-state-stack" data-label="Role and state">{user.privilege === 14 ? <StatusBadge state="ADMINISTRATOR" /> : <strong>Regular user</strong>}{user.current_command_state ? <StatusBadge state={user.current_command_state} /> : <small>{user.shift_worker ? 'Shift worker' : 'Standard worker'}</small>}</div>
        <div className="user-directory-cell" data-label="Last synchronized"><strong>{relativeTime(user.observed_at)}</strong><small>{dateTime(user.observed_at)}</small></div>
        <UserActionMenu user={user} canEdit={rowCanEdit} canLease={rowCanLease} canDelete={rowCanDelete} editReason={editReason} leaseReason={leaseReason} deleteReason={deleteReason} onEdit={() => setDialog({ mode: 'edit', user })} onLease={() => setDialog({ mode: 'lease', user })} onPastCnics={() => setPastCnicsUser(user)} onDelete={() => setDialog({ mode: 'delete', user })} />
      </article>
    )
  }

  const directoryPanel = (
    <section className="panel user-directory-panel">
      <header className="panel-header"><div><h2>Terminal directory</h2><p>{rows.length.toLocaleString()} loaded · changes apply only to {selected?.display_name}</p></div><div className="directory-header-actions"><button className="button secondary" type="button" onClick={() => void refreshWorkspace()}><Icon name="refresh" /> Refresh view</button><button className="button secondary" type="button" disabled={!selected?.connected || Boolean(trackedCommand && !terminalCommandStates.has(trackedCommand.status))} title={!selected?.connected ? 'The terminal must be connected to synchronize.' : undefined} onClick={() => void syncFromTerminal()}><Icon name="server" /> Sync from terminal</button></div></header>
      <div className="users-directory-toolbar">
        <label className="search-field"><span className="sr-only">Search user name, user ID, or UID</span><Icon name="search" /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search name, user ID, or UID" /></label>
        <label><span className="sr-only">Exact CNIC search</span><input inputMode="numeric" autoComplete="off" value={cnicQuery} onChange={(event) => setCnicQuery(event.target.value.replace(/\D/g, '').slice(0, 13))} placeholder="Exact 13-digit CNIC" aria-invalid={Boolean(cnicError)} /></label>
        <label><span className="sr-only">Identity completeness</span><select value={identity} onChange={(event) => setIdentity(event.target.value)}><option value="ALL">All identities</option><option value="COMPLETE">CNIC complete</option><option value="MISSING">CNIC missing or unresolved</option><option value="CONFLICT">CNIC conflict</option><option value="RESOLVED_ALIAS">Verified aliases</option></select></label>
        <label><span className="sr-only">User role</span><select value={role} onChange={(event) => setRole(event.target.value)}><option value="ALL">All roles</option><option value="0">Regular users</option><option value="14">Administrators</option></select></label>
      </div>
      {activeFilters.length > 0 && <div className="active-filter-bar" aria-label="Active user filters"><span>{activeFilters.length} active</span>{activeFilters.map((filter) => <button type="button" key={filter.key} onClick={() => clearFilter(filter.key)}>{filter.label}<Icon name="x" /></button>)}<button className="text-button" type="button" onClick={clearFilters}>Clear all</button></div>}
      {cnicNotice && <div className="message pattern-waiting" role="status"><Icon name="alert" /><span>{cnicNotice}</span></div>}
      {directoryError && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{directoryError}</span><button className="button secondary" type="button" onClick={() => void loadDirectory()}>Retry directory</button></div>}
      <div className="users-selection-row">
        <label><input ref={selectEligibleRowsRef} type="checkbox" checked={allVisibleEligibleSelected} disabled={!canDeleteProfile || activeDeletionJob || validatingSelection || !eligibleRows.length} onChange={(event) => toggleEligibleRows(event.target.checked)} /><span>Select eligible users in this view</span></label>
        <small>{selectionSummary}</small>
        <span>Administrators, read-only rows, and active operations are always excluded.</span>
      </div>
      <div ref={userTableRef} className={`user-directory-table ${rows.length >= 200 ? 'is-virtualized' : ''}`} aria-busy={loadingDirectory} aria-label="Selected terminal users">
        <div className="user-directory-head" aria-hidden="true"><span>Identity</span><span>Terminal record</span><span>Role & state</span><span>Last synchronized</span><span>Actions</span></div>
        {loadingDirectory && !rows.length && <div className="users-loading-list" role="status">{Array.from({ length: 5 }, (_, index) => <span key={index}><i /><i /><i /></span>)}</div>}
        {rows.length < 200 && rows.map((user) => renderUserRow(user))}
        {rows.length >= 200 && <div className="virtual-user-rows" style={{ height: userVirtualizer.getTotalSize() }}>{userVirtualizer.getVirtualItems().map((item) => renderUserRow(rows[item.index], { position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }, item.index))}</div>}
        {!loadingDirectory && !rows.length && !directoryError && <div className="empty-state"><Icon name="users" /><h3>No users match this directory view.</h3><p>{activeFilters.length ? 'Clear filters or search another identity.' : 'The selected terminal has no ADD-managed users.'}</p>{activeFilters.length > 0 && <button className="button secondary" type="button" onClick={clearFilters}>Clear filters</button>}</div>}
      </div>
      {nextCursor && <div className="load-more"><button className="button secondary" type="button" disabled={loadingMore} onClick={() => void loadDirectory(nextCursor, true)}>{loadingMore ? 'Loading more users…' : 'Load more terminal users'}</button><small>{rows.length.toLocaleString()} users loaded · selection persists across searches and loaded pages</small></div>}
    </section>
  )

  const identityPanel = (
    <section className="panel users-review-panel">
      <header className="panel-header"><div><h2>Exact-CNIC identity review</h2><p>Review duplicate terminal identities without merging users, fingerprints, UIDs, or attendance.</p></div><StatusBadge state={identityCount ? 'REVIEW REQUIRED' : 'RESOLVED'} /></header>
      {diagnosticErrors.identity && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{diagnosticErrors.identity}</span><button className="button secondary" type="button" onClick={() => void loadDiagnostics()}>Retry review</button></div>}
      {loadingDiagnostics && !conflictReport && <div className="empty-state compact"><Icon name="refresh" /><p>Loading identity evidence…</p></div>}
      {conflictReport?.groups.map((group) => <article key={group.group_token} className={`identity-review-card pattern-${group.status === 'UNRESOLVED' ? 'blocked' : 'confirmed'}`}><header><div><strong>{group.cnic_masked || 'Masked CNIC'}</strong><small>{group.classification.replaceAll('_', ' ')}</small></div><StatusBadge state={group.status} /></header><div className="identity-review-members">{group.members.map((member) => <div key={member.user_key}><span className="avatar">{member.display_name.slice(0, 2).toUpperCase()}</span><span><strong>{member.display_name}</strong><small>User {member.user_id} · UID {member.uid}</small></span><span><strong>{member.punch_evidence.captured_count.toLocaleString()} captured</strong><small>{member.punch_evidence.last_captured_at ? `Last ${dateTime(member.punch_evidence.last_captured_at)}` : 'No punches in ADD evidence'}</small></span></div>)}</div><footer><small>{group.status === 'UNRESOLVED' ? group.recommended_action.replaceAll('_', ' ') : group.resolution_reason}</small><button className={`button ${group.status === 'UNRESOLVED' ? 'secondary' : 'text-button'}`} type="button" onClick={() => setResolutionDialog({ mode: group.status === 'UNRESOLVED' ? 'resolve' : 'revoke', group })}><Icon name={group.status === 'UNRESOLVED' ? 'shield' : 'alert'} />{group.status === 'UNRESOLVED' ? 'Review same-employee alias' : 'Revoke resolution'}</button></footer></article>)}
      {!loadingDiagnostics && !diagnosticErrors.identity && !conflictReport?.groups.length && <div className="empty-state"><Icon name="shield" /><h3>No exact-CNIC groups need review.</h3><p>The selected terminal’s current identity snapshot is clear.</p></div>}
    </section>
  )

  const historicalPanel = (
    <section className="panel users-review-panel">
      <header className="panel-header"><div><h2>Historical identity backlog</h2><p>{historyCount.toLocaleString()} events remain fail-closed until exact authoritative evidence is supplied.</p></div><StatusBadge state={historyCount ? 'HR EVIDENCE REQUIRED' : 'RESOLVED'} /></header>
      {diagnosticErrors.history && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{diagnosticErrors.history}</span><button className="button secondary" type="button" onClick={() => void loadDiagnostics()}>Retry backlog</button></div>}
      {loadingDiagnostics && !historicalReport && <div className="empty-state compact"><Icon name="refresh" /><p>Loading preserved attendance cohorts…</p></div>}
      <div className="historical-review-grid">{[...(historicalReport?.rows || []), ...(historicalReport?.unassigned_groups || [])].map((candidate) => <article key={candidate.source_user_key || candidate.group_token} className="historical-review-card pattern-blocked"><header><div><strong>{candidate.display_name}</strong><small>User {candidate.user_id} · UID {candidate.uid || 'missing'}{candidate.row_version == null ? ' · exact event cohort' : ` · version ${candidate.row_version}`}</small></div><StatusBadge state={candidate.resolution_path.replaceAll('_', ' ')} /></header><div className="historical-review-facts"><span><strong>{candidate.event_count.toLocaleString()}</strong><small>Preserved events</small></span><span><strong>{candidate.blocked_count.toLocaleString()}</strong><small>Identity blocked</small></span><span><strong>{candidate.quarantined_count.toLocaleString()}</strong><small>Quarantined</small></span></div><p>{candidate.operator_actionable ? 'Identity evidence can be reviewed here. Held punches still require manual approval in Force release attendance.' : 'This cohort remains fail-closed until its identity conflict or reuse review is resolved.'}</p><button className="button secondary" type="button" disabled={!candidate.operator_actionable || Boolean(enrichingKey && enrichingKey === candidate.active_user_key)} onClick={() => { if (candidate.resolution_path === 'ACTIVE_USER_ENRICHMENT') void openEnrichment(candidate); else setHistoricalDialog({ candidate }) }}><Icon name="shield" />{candidate.resolution_path === 'ACTIVE_USER_ENRICHMENT' ? enrichingKey && enrichingKey === candidate.active_user_key ? 'Opening current user…' : 'Enrich current user' : candidate.resolution_path === 'CURRENT_IDENTITY_EVIDENCE' ? 'Verify against current identity' : 'Enter verified HR evidence'}</button></article>)}</div>
      {!loadingDiagnostics && !diagnosticErrors.history && !historyCount && <div className="empty-state"><Icon name="shield" /><h3>No preserved attendance awaits identity evidence.</h3><p>Historical identity delivery is clear for this terminal.</p></div>}
    </section>
  )

  return (
    <div className="users-workspace">
      <PageHeader title="Users" description="Terminal identities for one selected device. Every change is scoped to that terminal and audited." action={selected && <div className="page-action-stack"><button className="button primary" type="button" disabled={!canCreate} title={!canCreate ? createReason : undefined} aria-describedby={!canCreate ? 'create-user-disabled-reason' : undefined} onClick={() => setDialog({ mode: 'create' })}><Icon name="userPlus" /> Add user</button>{!canCreate && <small id="create-user-disabled-reason">{createReason}</small>}</div>} />
      <TerminalPicker devices={devices} selectedDeviceId={selectedDeviceId} detail={selected} open={pickerOpen} onOpenChange={setPickerOpen} onSelect={onSelectDevice} />
      {!selected ? !pickerOpen && <section className="panel empty-state users-select-empty"><Icon name="users" /><h2>Choose a terminal to manage its users</h2><p>Every change, lease, and identity review applies to exactly one authorized terminal.</p></section> : <>
        {isBackup && <section className="capability-banner pattern-waiting" aria-label="Backup ESP" role="note"><Icon name="shield" /><div><strong>{backupOf?.name ? `This is a backup ESP. Manage users on its main device ${backupOf.name}.` : 'This is a backup ESP. Manage users on its main device.'}</strong><span>Both ESPs read the same terminal. Only the main device may change its users, so changes are switched off here.</span></div>{backupOf?.connectorId && <button className="button secondary" type="button" onClick={() => onSelectDevice(backupOf.connectorId!)}><Icon name="server" /> Open main device</button>}</section>}
        {writeException && <section className="capability-banner pattern-waiting" aria-label="Terminal write exception"><Icon name="shield" /><div><strong>{capabilities.write_exception_permanent ? 'Permanent device write exception' : capabilities.write_exception_pending_firmware ? 'Permanent write approval · firmware update pending' : 'Temporary write exception'}</strong><span>{capabilities.write_exception_permanent ? 'No automatic expiry. Applies only to this device and terminal.' : `Expires ${dateTime(String(capabilities.write_exception_expires_at))}.${capabilities.write_exception_pending_firmware ? ' Install BLD1 permanent firmware to remove this limit.' : ''}`} This model is not qualified. Administrator-role changes remain disabled.</span></div><StatusBadge state="PROFILE_EXCEPTION" /></section>}
        {selected.firmware_family === 'hikvision' && selected.zkt?.terminal_binding_state === 'CONFIRMED' && <section className="capability-banner pattern-confirmed" aria-label="Terminal identity verified"><Icon name="check" /><div><strong>Terminal identity verified</strong><span>Serial <code>{selected.zkt.serial}</code> is bound to this ESP. No further terminal confirmation is required.</span></div><StatusBadge state="CONFIRMED" /></section>}
        {terminalBindingNeedsAction ? <section className="terminal-confirmation-card pattern-waiting" aria-labelledby="terminal-confirmation-heading"><span className="terminal-confirmation-symbol"><Icon name="shield" /></span><div className="terminal-confirmation-card-copy"><p className="eyebrow">ONE-TIME TERMINAL SAFETY CHECK</p><h2 id="terminal-confirmation-heading">Confirm this physical terminal</h2><p>ADD has authenticated the device and observed ZKT serial <code>{selected.zkt?.serial}</code>. An administrator can bind it here with the normal ADD password—no provisioning session is required.</p><div className="terminal-confirmation-meta"><span><Icon name="server" />{selected.zkt?.model || (selected.firmware_family === 'hikvision' ? 'Hikvision terminal' : 'ZKT terminal')}</span><span><Icon name={selected.connected ? 'check' : 'alert'} />{selected.connected ? 'Ready for verification' : 'Offline · confirmation will queue'}</span></div></div><div className="terminal-confirmation-card-action"><StatusBadge state="ACTION REQUIRED" /><button className="button primary" type="button" onClick={() => setSerialConfirmationOpen(true)}><Icon name="shield" /> Confirm terminal serial</button><small>User writes stay read-only until device acknowledgement.</small></div></section>
          : terminalBindingPending ? <section className="terminal-confirmation-card is-pending pattern-waiting" aria-label="Terminal serial confirmation pending"><span className="terminal-confirmation-symbol"><Icon name="refresh" /></span><div className="terminal-confirmation-card-copy"><p className="eyebrow">TERMINAL BINDING IN PROGRESS</p><h2>Waiting for device acknowledgement</h2><p>Authorization was accepted. ADD will unlock user writes only after the ESP stores serial <code>{selected.zkt?.serial}</code> and the terminal passes its stability checks.</p></div><div className="terminal-confirmation-card-action"><StatusBadge state={selected.connected ? 'VERIFYING' : 'WAITING FOR DEVICE'} live={selected.connected} /><small>{selected.connected ? 'Verification is being tracked below.' : 'Keep the ADD device powered and connected.'}</small></div></section>
            : !baseWritable && !isBackup && <div className="capability-banner pattern-waiting"><Icon name="shield" /><div><strong>User writes are unavailable.</strong><span>{actionReason}</span></div><StatusBadge state={selected.zkt?.certification_state || 'READ ONLY'} /></div>}
        {diagnosticErrors.device && <div className="capability-banner pattern-waiting"><Icon name="alert" /><div><strong>Live terminal status is temporarily unavailable.</strong><span>{diagnosticErrors.device}</span></div><button className="button secondary" type="button" onClick={() => void loadDiagnostics()}>Retry</button></div>}
        {selected.active_lease && <div className={`active-lease-banner pattern-${statusPattern(selected.active_lease.state)}`}><span className="command-symbol"><Icon name="shield" /></span><div><p className="eyebrow">TEMPORARY ENROLLMENT ACCESS</p><h3>{humanizeStatus(selected.active_lease.state)}</h3><p>{selected.active_lease.expires_at ? `Expires ${relativeTime(selected.active_lease.expires_at)} · ${dateTime(selected.active_lease.expires_at)}` : 'Waiting for a verified terminal expiry.'}{selected.active_lease.last_error ? ` · ${selected.active_lease.last_error}` : ''}</p></div><button className="button destructive" type="button" disabled={selected.active_lease.state === 'REVOKING'} onClick={() => setRevokeLeaseOpen(true)}>Revoke access</button></div>}
        {trackedCommand && <CommandProgress command={trackedCommand} onCancel={cancelCommand} />}
        {deletionJob && <BulkDeletionProgress job={deletionJob} onCancel={cancelDeletionJob} />}
        <CnicChangeProgress changes={cnicChanges} onOpenJob={(jobId) => openCnicChanges({ jobId })} onOpenList={(filter) => openCnicChanges({ filter })} />

        <section className="metric-grid users-metrics" aria-label="Selected terminal user indicators"><Metric label="Terminal users" value={identityTotal.toLocaleString()} detail={`${rows.length.toLocaleString()} loaded in this view`} icon="users" /><Metric label="CNIC complete" value={`${completeness}%`} detail={`${identityComplete.toLocaleString()} of ${identityTotal.toLocaleString()} identities`} icon="check" tone={completeness === 100 ? 'positive' : 'warning'} /><Metric label="Identity attention" value={identitiesNeedingAttention.toLocaleString()} detail="Missing CNIC or unresolved duplicate" icon="alert" tone={identitiesNeedingAttention ? 'warning' : 'positive'} /><Metric label="Preserved backlog" value={historyCount.toLocaleString()} detail="Events awaiting identity evidence" icon="shield" tone={historyCount ? 'warning' : 'positive'} /></section>

        <div ref={tabsRef} className="section-tabs users-section-tabs" role="tablist" aria-label="User workspace sections">{userSections.map((item) => {
          // CNIC changes shows a count only when something waits for the operator.
          const count = item.id === 'directory' ? identityTotal.toLocaleString() : item.id === 'identity' ? identityCount.toLocaleString() : item.id === 'history' ? historyCount.toLocaleString() : cnicChanges.needsYou.count ? `${cnicChanges.needsYou.count.toLocaleString()}${cnicChanges.needsYou.more ? '+' : ''}` : ''
          return <button key={item.id} id={`users-tab-${item.id}`} role="tab" type="button" aria-selected={section === item.id} aria-controls={`users-panel-${item.id}`} tabIndex={section === item.id ? 0 : -1} className={section === item.id ? 'active' : ''} onClick={() => selectSection(item.id)} onKeyDown={handleTabKey}><Icon name={item.icon} /><span>{item.label}</span>{count && <strong title={item.id === 'cnic' ? 'Waiting for a decision or needing a look' : undefined}>{count}</strong>}</button>
        })}</div>
        <div id={`users-panel-${section}`} role="tabpanel" aria-labelledby={`users-tab-${section}`}>{section === 'directory' ? directoryPanel : section === 'identity' ? identityPanel : section === 'history' ? historicalPanel : <CnicChangesSection connectorId={selectedDeviceId} changes={cnicChanges} focus={cnicChangeFocus} onFocusApplied={forgetCnicChangeFocus} toast={toast} />}</div>

        {selectedUsers.length > 0 && <aside className="bulk-selection-bar" aria-live="polite"><div><span className="bulk-selection-count">{selectedUsers.length}</span><span><strong>{selectedUsers.length} user{selectedUsers.length === 1 ? '' : 's'} selected</strong>{overBulkLimit ? <small id="bulk-delete-limit" role="alert">Too many users selected. {bulkLimitText}</small> : <small>Only eligible loaded regular users · up to {MAX_BULK_DELETE} per deletion job · attendance remains immutable</small>}</span></div><div><button className="button secondary" type="button" disabled={validatingSelection} onClick={() => setSelectedUserKeys(new Set())}>Clear selection</button><button className="button destructive" type="button" disabled={!canDeleteProfile || activeDeletionJob || validatingSelection || overBulkLimit} aria-describedby={overBulkLimit ? 'bulk-delete-limit' : undefined} onClick={() => void openBulkDeletionDialog()}><Icon name="trash" /> {validatingSelection ? 'Validating…' : 'Delete selected'}</button></div></aside>}
      </>}

      {dialog && selected && <UserOperationDialog state={dialog} device={selected} onClose={() => setDialog(null)} onCommand={setCommand} toast={toast} />}
      {bulkDialogOpen && selected && selectedUsers.length > 0 && <BulkDeletionDialog users={selectedUsers} device={selected} onRevalidate={async () => {
        const validation = await revalidateSelection(selectedUsers)
        if (!validation.users.length) {
          setBulkDialogOpen(false)
          toast.error('None of the selected users remain eligible for deletion. Nothing was deleted.')
        }
        return validation
      }} onClose={() => setBulkDialogOpen(false)} onCreated={(job) => { setDeletionJob(job); toast.notice('Durable bulk deletion job created. ADD will verify one user at a time.') }} />}
      {resolutionDialog && selected && <IdentityResolutionDialog state={resolutionDialog} device={selected} onClose={() => setResolutionDialog(null)} onComplete={(report) => { setConflictReport(report); void refreshWorkspace() }} toast={toast} />}
      {historicalDialog && selected && <HistoricalIdentityResolutionDialog state={historicalDialog} device={selected} onClose={() => setHistoricalDialog(null)} onComplete={async () => { await Promise.all([refreshWorkspace(), refreshFleet()]) }} toast={toast} />}
      {pastCnicsUser && selected && <PastCnicsDialog connectorId={selected.connector_id} deviceName={selected.display_name} user={pastCnicsUser} onClose={() => setPastCnicsUser(null)} onStarted={(job, warning) => {
        setPastCnicsUser(null)
        if (job) cnicChanges.adopt(job)
        void cnicChanges.refresh()
        cnicChanges.jumpToCards()
        // The change may already have been running with another start date: never call that a success.
        if (warning) toast.error(warning)
        else toast.notice('Correcting those punches has started. Progress shows at the top of this page.')
      }} />}
      {revokeLeaseOpen && selected && <LeaseRevokeDialog device={selected} onClose={() => setRevokeLeaseOpen(false)} onCommand={setCommand} toast={toast} />}
      {serialConfirmationOpen && selected && <TerminalSerialConfirmationDialog device={selected} onClose={() => setSerialConfirmationOpen(false)} onAccepted={(updatedDevice, nextCommand) => { setDeviceDetail(updatedDevice); setCommand(nextCommand) }} toast={toast} />}
    </div>
  )
}
