import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Dialog, idempotency, relativeTime } from '../App'
import { useDevices } from '../deviceData'
import { Icon } from '../Icon'
import {
  explainLifecycleError, fetchRemovalPreview, removeDevice, warningText, type LifecycleFailure,
} from '../lib/deviceLifecycleApi'
import { isDeviceConnected } from '../lib/redundancy'
import { zoneBeside } from '../lib/zoneText'
import type { Device, RemovalPreview, RemoveDeviceResult } from '../types'
import { OperatorFailureMessage } from './AlertResolveDialog'

export const REMOVAL_REASON_MIN = 5

const cancelLabels: Record<string, [string, string]> = {
  commands: ['queued command', 'queued commands'],
  reconciliations: ['history check job', 'history check jobs'],
  user_deletions: ['user deletion job', 'user deletion jobs'],
  comm_key_operations: ['COMM Key change', 'COMM Key changes'],
  admin_leases: ['temporary admin access', 'temporary admin accesses'],
  firmware_updates: ['firmware update', 'firmware updates'],
  repairs: ['repair job', 'repair jobs'],
  force_release_checks: ['force release check', 'force release checks'],
}

type Claimant = NonNullable<RemovalPreview['serial_also_claimed_by']>[number]

/** What removing this board does to another board on the same terminal, from the backend's flags. */
export function claimantOutcome(row: Claimant, removedRole?: string | null, offline = false): string {
  if (row.quarantine_lifted_by_removal) return ' will stop being blocked as a duplicate.'
  if (row.linked_partner) {
    const ending = offline ? ', but it is offline now.' : ' and keeps working.'
    if (removedRole === 'BACKUP') return ` is its linked main device${ending}`
    if (removedRole === 'PRIMARY') return ` is its linked backup${ending}`
    return ` is its linked main device or backup${ending}`
  }
  if (row.quarantined) return ' stays blocked: another board still reads this terminal.'
  return ' also reads this terminal.'
}

// Server warnings that this window already says in its own words above.
const statedAbove = new Set(['UNDELIVERED_PUNCHES', 'IDENTITY_HELD_PUNCHES', 'WORK_CANCELLED', 'QUARANTINE_LIFTED', 'BACKUP_PROMOTED'])

const plural = (count: number, one: string, many: string) => `${count.toLocaleString()} ${count === 1 ? one : many}`

type DeviceSummary = Pick<Device, 'connector_id' | 'display_name'> & Partial<Pick<Device, 'connected' | 'zone_id' | 'hardware_id' | 'last_seen_at'>>

/**
 * Removes a device from ADD after a server preview, a typed device name and a
 * reason. Its own busy flag and one idempotency key per dialog.
 */
export function RemoveDeviceDialog({
  device,
  onClose,
  onRemoved,
}: {
  device: DeviceSummary
  onClose: () => void
  onRemoved: (result: RemoveDeviceResult) => void | Promise<void>
}) {
  const [preview, setPreview] = useState<RemovalPreview | null>(null)
  const [previewFailure, setPreviewFailure] = useState<LifecycleFailure | null>(null)
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const [typed, setTyped] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<LifecycleFailure | null>(null)
  const key = useRef(idempotency('device-remove'))
  const titleId = `remove-device-${device.connector_id}`
  const devices = useDevices()
  // The other board of the pair when the device list says it is silent. Not in the list = unknown = nothing is said about it.
  const silentBoard = (connectorId: string) => devices.find((row) => row.connector_id === connectorId && !isDeviceConnected(row))

  useEffect(() => {
    const controller = new AbortController()
    setPreviewFailure(null)
    fetchRemovalPreview(device.connector_id, controller.signal)
      .then((value) => { if (!controller.signal.aborted) setPreview(value) })
      .catch((error) => {
        if (controller.signal.aborted) return
        setPreviewFailure(explainLifecycleError(error, 'ADD could not check what removing this device affects.'))
      })
    return () => controller.abort()
  }, [device.connector_id, previewAttempt])

  const phrase = preview?.confirmation_phrase || ''
  const trimmedReason = reason.trim()
  const nameMatches = Boolean(phrase) && typed.trim().toLowerCase() === phrase.trim().toLowerCase()
  const reasonValid = trimmedReason.length >= REMOVAL_REASON_MIN
  const canSubmit = Boolean(preview) && nameMatches && reasonValid && !busy
  const online = Boolean(preview?.connected ?? device.connected)
  const lastSeen = preview?.last_seen_at ?? device.last_seen_at

  const close = useCallback(() => { if (!busy) onClose() }, [busy, onClose])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setFailure(null)
    try {
      const result = await removeDevice(device.connector_id, {
        typed_confirmation: typed.trim(),
        reason: trimmedReason,
        idempotency_key: key.current,
      })
      setBusy(false)
      await onRemoved(result || {})
      return
    } catch (error) {
      const explained = explainLifecycleError(error, 'The device could not be removed.')
      if (explained.code === 'IDEMPOTENCY_KEY_REUSED') key.current = idempotency('device-remove')
      if (explained.code === 'ALREADY_REMOVED') {
        setBusy(false)
        await onRemoved({})
        return
      }
      // A network failure keeps the key, so a retry cannot remove twice.
      setFailure(explained)
    }
    setBusy(false)
  }

  const cancelled = Object.entries(preview?.will_cancel || {})
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0)
  const claimants = preview?.serial_also_claimed_by || []
  const promoted = preview?.redundancy?.promote_on_remove || null
  const silentBackup = promoted ? silentBoard(promoted.connector_id) : undefined
  const orphanBackups = !promoted && preview?.redundancy?.role === 'PRIMARY' ? preview.redundancy.backups || [] : []
  const warnings = (preview?.warnings || [])
    .filter((row) => typeof row === 'string' || !(statedAbove.has(row.code || '') || (online && row.code === 'SEEN_RECENTLY')))
    .map(warningText).filter(Boolean)
  const undelivered = preview?.undelivered_punches || 0
  const held = preview?.identity_held_punches || 0
  const openAlerts = preview?.open_alerts || 0

  return (
    <Dialog
      titleId={titleId}
      title={`Remove ${device.display_name} from ADD?`}
      description={[zoneBeside(device.display_name, device.zone_id), device.hardware_id].filter(Boolean).join(' · ') || undefined}
      onClose={close}
      className="operator-action-dialog remove-device-dialog"
    >
      <form className="dialog-body" onSubmit={(event) => void submit(event)}>
        {!preview && !previewFailure && <p className="empty-state compact is-loading" role="status"><Icon name="refresh" /> Checking what removing this device affects…</p>}
        {previewFailure && <div className="remove-device-preview-error">
          <OperatorFailureMessage failure={previewFailure} />
          <button type="button" className="button secondary small" onClick={() => setPreviewAttempt((value) => value + 1)}><Icon name="refresh" /> Try again</button>
        </div>}
        {preview && <>
          {online && <div className="message pattern-waiting remove-device-online" role="note">
            <Icon name="alert" />
            <div>
              <strong>This board is online now{lastSeen ? ` (last contact ${relativeTime(lastSeen)})` : ''}.</strong>
              <p>It keeps running after you remove it, but it will stop sending attendance to ADD. Ask IT to take it away or to set it up again. Do not unplug it yourself.</p>
            </div>
          </div>}
          <section className="info-copy remove-device-section" aria-labelledby={`${titleId}-happens`}>
            <Icon name="info" />
            <div>
              <h3 id={`${titleId}-happens`}>What happens</h3>
              <ul className="remove-device-list">
                <li>ADD stops accepting this board.</li>
                <li>The attendance ADD already has, and its history, are kept.</li>
                <li>{undelivered ? `${plural(undelivered, 'punch', 'punches')} still waiting for Oracle will still be sent.` : 'Punches still waiting for Oracle will still be sent.'}</li>
                {held > 0 && <li>{plural(held, 'punch is', 'punches are')} held for a missing identity. {held === 1 ? 'It stays' : 'They stay'} held and can still be released in Attendance.</li>}
                <li>The terminal is freed, so a replacement board on the same terminal stops being blocked as a duplicate.</li>
                <li>Its MAC is freed, so the same board can be set up again with the installer.</li>
                <li>You can restore it later from Fleet › Removed.</li>
                {promoted && <li><strong>Its backup {promoted.display_name} becomes the main device.</strong>{silentBackup && ` It is offline now${silentBackup.last_seen_at ? ` (last contact ${relativeTime(silentBackup.last_seen_at)})` : ''}. It sends no attendance until it is back.`}</li>}
                {orphanBackups.length > 0 && <li>Its backup {orphanBackups.map((row) => row.display_name).join(', ')} will have no main device until you link it again.</li>}
              </ul>
            </div>
          </section>
          <section className="info-copy remove-device-section" aria-labelledby={`${titleId}-not`}>
            <Icon name="power" />
            <div>
              <h3 id={`${titleId}-not`}>What does not happen</h3>
              <p>The board keeps running until it is unplugged or set up again. Nothing on the terminal is deleted.</p>
            </div>
          </section>
          <section className="info-copy remove-device-section" aria-labelledby={`${titleId}-cancel`}>
            <Icon name="x" />
            <div>
              <h3 id={`${titleId}-cancel`}>What will be cancelled</h3>
              {cancelled.length
                ? <ul className="remove-device-list">{cancelled.map(([name, count]) => {
                    const [one, many] = cancelLabels[name] || [name.replaceAll('_', ' '), name.replaceAll('_', ' ')]
                    return <li key={name}>{plural(count, one, many)}</li>
                  })}</ul>
                : <p>Nothing in progress will be cancelled.</p>}
              {openAlerts > 0 && <p>{plural(openAlerts, 'open alert', 'open alerts')} on this device will stop counting.</p>}
            </div>
          </section>
          {claimants.length > 0 && <section className="info-copy remove-device-section" aria-labelledby={`${titleId}-shared`}>
            <Icon name="shield" />
            <div>
              <h3 id={`${titleId}-shared`}>Other devices on the same terminal</h3>
              <ul className="remove-device-list">{claimants.map((row) => <li key={row.connector_id}>
                {row.display_name}{claimantOutcome(row, preview.redundancy?.role, Boolean(silentBoard(row.connector_id)))}
              </li>)}</ul>
            </div>
          </section>}
          {warnings.length > 0 && <div className="message pattern-waiting" role="note">
            <Icon name="alert" />
            <ul className="remove-device-list">{warnings.map((line) => <li key={line}>{line}</li>)}</ul>
          </div>}
          <label>
            <span>Type the device name to confirm: <strong className="remove-device-phrase">{phrase}</strong></span>
            <input
              value={typed}
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="characters"
              autoCorrect="off"
              aria-invalid={typed.length > 0 && !nameMatches}
              aria-describedby={`${titleId}-name-hint`}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
          <p id={`${titleId}-name-hint`} className="operator-reason-count" aria-live="polite">
            {typed.length === 0 ? 'Type the name exactly as shown.' : nameMatches ? 'The name matches.' : 'The name does not match yet.'}
          </p>
          <label>
            Why are you removing it?
            <textarea
              value={reason}
              maxLength={500}
              placeholder="For example: board replaced on site"
              aria-describedby={`${titleId}-reason-count`}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <p id={`${titleId}-reason-count`} className="operator-reason-count">
            {reasonValid ? `${trimmedReason.length} characters` : `At least ${REMOVAL_REASON_MIN} characters · ${REMOVAL_REASON_MIN - trimmedReason.length} more needed`}
          </p>
        </>}
        {failure && <OperatorFailureMessage failure={failure} />}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="button destructive" disabled={!canSubmit}><Icon name="trash" /> {busy ? 'Removing…' : 'Remove from ADD'}</button>
        </div>
      </form>
    </Dialog>
  )
}
