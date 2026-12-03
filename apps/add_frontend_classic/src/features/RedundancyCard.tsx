import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Dialog, idempotency, relativeTime } from '../App'
import { Icon } from '../Icon'
import { changeRedundancy, explainLifecycleError, fetchRemovalPreview, type LifecycleFailure } from '../lib/deviceLifecycleApi'
import {
  backupsOf, groupProblem, isBackup, isDeviceOnline, isPrimary, offlineLongerThan, primaryOf,
} from '../lib/redundancy'
import type { Device, DeviceRef, RedundancyAction } from '../types'
import { OperatorFailureMessage } from './AlertResolveDialog'

type Notify = { notice: (text: string) => void; error: (text: string) => void }

const onlineWord = (device: Device) => isDeviceOnline(device) ? 'Online' : 'Offline'

/** One pairing change: link, unlink or promote, confirmed in a small dialog. */
function RedundancyActionDialog({
  device,
  action,
  title,
  explanation,
  confirmLabel,
  candidates = [],
  onClose,
  onDone,
}: {
  device: Device
  action: RedundancyAction
  title: string
  explanation: string
  confirmLabel: string
  candidates?: Device[]
  onClose: () => void
  onDone: (message: string) => void | Promise<void>
}) {
  const [primaryId, setPrimaryId] = useState(action === 'LINK' && candidates.length === 1 ? candidates[0].connector_id : '')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<LifecycleFailure | null>(null)
  const key = useRef(idempotency(`redundancy-${action.toLowerCase()}`))
  const needsPick = action === 'LINK'
  const canSubmit = !busy && (!needsPick || Boolean(primaryId))
  const titleId = `redundancy-${action.toLowerCase()}-${device.connector_id}`
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setFailure(null)
    try {
      await changeRedundancy(device.connector_id, {
        action,
        ...(needsPick ? { primary_connector_id: primaryId } : {}),
        idempotency_key: key.current,
      })
      setBusy(false)
      const main = candidates.find((row) => row.connector_id === primaryId)
      await onDone(action === 'LINK'
        ? `${device.display_name} is now the backup for ${main?.display_name || 'the main device'}.`
        : action === 'PROMOTE' ? `${device.display_name} is now the main device.` : `${device.display_name} is no longer paired.`)
      return
    } catch (error) {
      const explained = explainLifecycleError(error, 'The change could not be saved.')
      if (explained.code === 'IDEMPOTENCY_KEY_REUSED') key.current = idempotency(`redundancy-${action.toLowerCase()}`)
      setFailure(explained)
    }
    setBusy(false)
  }
  return (
    <Dialog titleId={titleId} title={title} description={device.display_name} onClose={() => { if (!busy) onClose() }} className="operator-action-dialog">
      <form className="dialog-body" onSubmit={(event) => void submit(event)}>
        <div className="info-copy"><Icon name="info" /><div><p>{explanation}</p></div></div>
        {needsPick && (candidates.length
          ? <label>
              Main device
              <select value={primaryId} onChange={(event) => setPrimaryId(event.target.value)}>
                <option value="">Choose the main device…</option>
                {candidates.map((row) => <option key={row.connector_id} value={row.connector_id}>
                  {row.display_name} · {row.zone_name || row.zone_id} · {onlineWord(row)}
                </option>)}
              </select>
            </label>
          : <p className="message pattern-waiting" role="note"><Icon name="alert" /> No device can be the main device right now. A main device must be in service, not a spare and not a backup.</p>)}
        {failure && <OperatorFailureMessage failure={failure} />}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={!canSubmit}>{busy ? 'Saving…' : confirmLabel}</button>
        </div>
      </form>
    </Dialog>
  )
}

/** In-service, non-backup, non-spare devices; the same zone first. */
export function mainDeviceCandidates(device: Device, devices: readonly Device[]) {
  return devices
    .filter((row) => row.connector_id !== device.connector_id && !row.is_spare && !isBackup(row) && !row.removed_at)
    .sort((left, right) => Number(right.zone_id === device.zone_id) - Number(left.zone_id === device.zone_id)
      || left.display_name.localeCompare(right.display_name))
}

type Pending = { action: RedundancyAction; candidates?: Device[] } | null

/** Drawer card for main/backup pairs. Renders nothing for a standalone device. */
export function RedundancyCard({
  device,
  devices,
  toast,
  onOpenDevice,
  onChanged,
}: {
  device: Device
  devices: readonly Device[]
  toast: Notify
  onOpenDevice: (connectorId: string) => void
  onChanged: () => Promise<void>
}) {
  const [pending, setPending] = useState<Pending>(null)
  const backups = useMemo(() => backupsOf(device, devices), [device, devices])
  const main = useMemo(() => primaryOf(device, devices), [device, devices])
  const groupState = device.redundancy?.group_state
  const problem = groupProblem(groupState)
  if (!isBackup(device) && !isPrimary(device) && !problem) return null
  const done = async (message: string) => {
    setPending(null)
    toast.notice(message)
    await onChanged()
  }
  const mainName = main?.display_name || device.redundancy?.primary_display_name || 'its main device'
  const mainStale = offlineLongerThan(main, 10)
  const unlinked = groupState === 'NO_PRIMARY' || groupState === 'AMBIGUOUS_PRIMARY'
  return (
    <article className="detail-card wide redundancy-card" aria-labelledby={`redundancy-${device.connector_id}`}>
      <p className="eyebrow">BACKUP ESP</p>
      {isPrimary(device) && <>
        <h3 id={`redundancy-${device.connector_id}`}>This is the main device</h3>
        {backups.length ? <ul className="redundancy-list">
          {backups.map((backup) => <li key={backup.connector_id}>
            <span>Backup ESP: <strong>{backup.display_name}</strong> — {onlineWord(backup)}, reading the same terminal{isDeviceOnline(backup) ? '' : ` · last contact ${relativeTime(backup.last_seen_at)}`}.</span>
            <button type="button" className="text-button" onClick={() => onOpenDevice(backup.connector_id)}>Open {backup.display_name}</button>
          </li>)}
        </ul> : <p>Its backup is not in the device list right now.</p>}
        {!isDeviceOnline(device) && backups.some(isDeviceOnline) && <p className="message pattern-waiting" role="note"><Icon name="alert" /> Running on backup: this device is offline, but its backup is still sending attendance.</p>}
      </>}
      {isBackup(device) && !unlinked && <>
        <h3 id={`redundancy-${device.connector_id}`}>Backup for {mainName}</h3>
        <p>It sends attendance only; user changes go through the main device.</p>
        {main && <p>Main device: <strong>{main.display_name}</strong> — {onlineWord(main)}{isDeviceOnline(main) ? '' : ` · last contact ${relativeTime(main.last_seen_at)}`}.</p>}
        {mainStale && <p className="message pattern-waiting" role="note"><Icon name="alert" /> The main device has been offline for more than 10 minutes. If it is not coming back, make this backup the main device.</p>}
        <div className="redundancy-actions">
          {main && <button type="button" className="button secondary small" onClick={() => onOpenDevice(main.connector_id)}>Open {main.display_name}</button>}
          <button type="button" className={`button small ${mainStale ? 'primary' : 'secondary'}`} onClick={() => setPending({ action: 'PROMOTE' })}>Make this the main device</button>
          <button type="button" className="button secondary small" onClick={() => setPending({ action: 'UNLINK' })}>Unlink</button>
        </div>
      </>}
      {!isPrimary(device) && unlinked && <>
        <h3 id={`redundancy-${device.connector_id}`}>Named as a backup, but ADD can't find its main device</h3>
        <p>Link it to the main device that reads the same terminal. Until then ADD may block it as a duplicate.</p>
        <div className="redundancy-actions">
          <button type="button" className="button primary small" onClick={() => setPending({ action: 'LINK', candidates: mainDeviceCandidates(device, devices) })}>Link to main device…</button>
        </div>
      </>}
      {!isPrimary(device) && !isBackup(device) && !unlinked && problem && <h3 id={`redundancy-${device.connector_id}`}>Backup not in use</h3>}
      {problem && !unlinked && <p className="message pattern-waiting" role="note"><Icon name="alert" /> {problem}</p>}
      {pending?.action === 'PROMOTE' && <RedundancyActionDialog
        device={device}
        action="PROMOTE"
        title="Make this the main device?"
        explanation={`${device.display_name} becomes the main device for this terminal, and ${mainName} becomes its backup. User changes then go through ${device.display_name}.`}
        confirmLabel="Make main device"
        onClose={() => setPending(null)}
        onDone={done}
      />}
      {pending?.action === 'UNLINK' && <RedundancyActionDialog
        device={device}
        action="UNLINK"
        title="Unlink this backup?"
        explanation={`${device.display_name} stops being the backup for ${mainName}. Because both boards read the same terminal, ADD then blocks one of them as a duplicate until one is removed.`}
        confirmLabel="Unlink"
        onClose={() => setPending(null)}
        onDone={done}
      />}
      {pending?.action === 'LINK' && <RedundancyActionDialog
        device={device}
        action="LINK"
        title="Link to main device"
        explanation={`${device.display_name} becomes a backup. It keeps sending attendance, and user changes go through the main device you pick.`}
        confirmLabel="Link as backup"
        candidates={pending.candidates}
        onClose={() => setPending(null)}
        onDone={done}
      />}
    </article>
  )
}

/** Other devices that read the same terminal, from the device list. */
export function sameTerminalDevices(device: Device, devices: readonly Device[]) {
  const serial = device.zkt?.serial
  if (!serial) return []
  return devices.filter((row) => row.connector_id !== device.connector_id && row.zkt?.serial === serial)
}

/** Why "Keep both" cannot be used with this other board, or null when it can. */
const linkBlockedReason = (other: Device) => other.is_spare
  ? `${other.display_name} is a spare. Return it to the active fleet first.`
  : isBackup(other) ? `${other.display_name} is already a backup, so it cannot be a main device.` : null

/**
 * The other board is not in the device list (for example it was hidden, or the
 * list is still loading). Asks the server which device claims the terminal.
 */
function UnlistedClaimants({
  device,
  onOpenDevice,
  onRemoveDevice,
  onChanged,
}: {
  device: Device
  onOpenDevice: (connectorId: string) => void
  onRemoveDevice: (target: DeviceRef & Partial<Device>) => void
  onChanged: () => Promise<void>
}) {
  const [claimants, setClaimants] = useState<DeviceRef[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setClaimants(null)
    setFailed(false)
    fetchRemovalPreview(device.connector_id, controller.signal)
      .then((preview) => {
        if (controller.signal.aborted) return
        setClaimants((preview?.serial_also_claimed_by || []).filter((row) => row?.connector_id && row.connector_id !== device.connector_id))
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [device.connector_id, attempt])
  const refresh = async () => {
    setRefreshing(true)
    try { await onChanged() } finally { setRefreshing(false) }
    setAttempt((value) => value + 1)
  }
  const refreshButton = <button type="button" className="button secondary small" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? 'Checking…' : 'Check again'}</button>
  if (!claimants && !failed) return <p role="status">Finding the other device…</p>
  if (claimants && claimants.length > 0) {
    return <>{claimants.map((other) => <div className="quarantine-resolution-other" key={other.connector_id}>
      <p>
        <strong>{other.display_name || other.connector_id}</strong> reads the same terminal.{' '}
        <button type="button" className="text-button" onClick={() => onOpenDevice(other.connector_id)}>Open {other.display_name || 'that device'}</button>
      </p>
      <div className="quarantine-resolution-options">
        <section>
          <h4>Replace the old board</h4>
          <p>Use this when {other.display_name || 'that board'} was taken off the terminal. Removing it lets this board send attendance.</p>
          <button type="button" className="button destructive-outline small" onClick={() => onRemoveDevice({ ...other, display_name: other.display_name || other.connector_id })}>Remove the old board from ADD</button>
        </section>
        <section>
          <h4>Keep both</h4>
          <p>To keep both boards on the terminal, open {other.display_name || 'that device'} and check it is in the active fleet, then link this board as its backup.</p>
          {refreshButton}
        </section>
      </div>
    </div>)}</>
  }
  return <>
    <p>{failed
      ? 'ADD could not check which other device reads this terminal. Check again in a moment.'
      : 'ADD could not find the other device that reads this terminal. It may have just been removed. Check again to reload the fleet.'}</p>
    <div className="quarantine-resolution-options">
      <section>
        <h4>Check again</h4>
        <p>Reload the fleet. If the other board was removed, this board is no longer blocked.</p>
        {refreshButton}
      </section>
      <section>
        <h4>This board is not used any more</h4>
        <p>Only if this board was taken off the terminal. Removing it does not get attendance flowing.</p>
        <button type="button" className="button destructive-outline small" onClick={() => onRemoveDevice(device)}>Remove this board from ADD</button>
      </section>
    </div>
  </>
}

/**
 * A board blocked because another device reads the same terminal. Offers the
 * two real fixes side by side: remove the old board, or keep both as a pair.
 */
export function QuarantineResolution({
  device,
  devices,
  toast,
  onOpenDevice,
  onRemoveDevice,
  onChanged,
}: {
  device: Device
  devices: readonly Device[]
  toast: Notify
  onOpenDevice: (connectorId: string) => void
  onRemoveDevice: (target: DeviceRef & Partial<Device>) => void
  onChanged: () => Promise<void>
}) {
  const [linkTarget, setLinkTarget] = useState<Device | null>(null)
  const others = sameTerminalDevices(device, devices)
  const done = async (message: string) => {
    setLinkTarget(null)
    toast.notice(message)
    await onChanged()
  }
  return (
    <article className="detail-card wide pattern-waiting quarantine-resolution" aria-labelledby={`quarantine-${device.connector_id}`}>
      <p className="eyebrow">BLOCKED AS A DUPLICATE</p>
      <h3 id={`quarantine-${device.connector_id}`}>Another device reads the same terminal{device.zkt?.serial ? ` (${device.zkt.serial})` : ''}</h3>
      {others.length === 0 && <UnlistedClaimants device={device} onOpenDevice={onOpenDevice} onRemoveDevice={onRemoveDevice} onChanged={onChanged} />}
      {others.map((other) => {
        const blockedReason = linkBlockedReason(other)
        const reasonId = `link-blocked-${device.connector_id}-${other.connector_id}`
        return <div className="quarantine-resolution-other" key={other.connector_id}>
        <p>
          <strong>{other.display_name}</strong>{other.is_spare ? ' (spare)' : ''} — {onlineWord(other)}, last contact {relativeTime(other.last_seen_at)}.{' '}
          <button type="button" className="text-button" onClick={() => onOpenDevice(other.connector_id)}>Open {other.display_name}</button>
        </p>
        <div className="quarantine-resolution-options">
          <section>
            <h4>Replace the old board</h4>
            <p>Use this when {other.display_name} was taken off the terminal. Removing it lets this board send attendance.</p>
            <button type="button" className="button destructive-outline small" onClick={() => onRemoveDevice(other)}>Remove the old board from ADD</button>
          </section>
          <section>
            <h4>Keep both</h4>
            <p>Use this when both boards stay on the terminal. This board becomes the backup for {other.display_name}.</p>
            <button type="button" className="button secondary small" disabled={Boolean(blockedReason)} aria-describedby={blockedReason ? reasonId : undefined} onClick={() => setLinkTarget(other)}>Keep both: link as backup</button>
            {blockedReason && <p id={reasonId}>{blockedReason}</p>}
          </section>
        </div>
      </div>
      })}
      {linkTarget && <RedundancyActionDialog
        device={device}
        action="LINK"
        title="Keep both boards?"
        explanation={`${device.display_name} becomes the backup for ${linkTarget.display_name}. It keeps sending attendance, and user changes go through ${linkTarget.display_name}.`}
        confirmLabel="Link as backup"
        candidates={[linkTarget]}
        onClose={() => setLinkTarget(null)}
        onDone={done}
      />}
    </article>
  )
}
