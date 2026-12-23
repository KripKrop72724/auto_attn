import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Dialog, idempotency, lastContact } from '../App'
import { Icon } from '../Icon'
import { changeRedundancy, explainLifecycleError, fetchRemovalPreview, type LifecycleFailure } from '../lib/deviceLifecycleApi'
import {
  backupsOf, groupProblem, isBackup, isDeviceConnected, isDeviceOnline, isPrimary, offlineLongerThan, primaryIdOf, primaryOf,
  runningOnBackup, stateWord,
} from '../lib/redundancy'
import { zoneBeside } from '../lib/zoneText'
import type { Device, DeviceRef, RedundancyAction } from '../types'
import { OperatorFailureMessage } from './AlertResolveDialog'

type Notify = { notice: (text: string) => void; error: (text: string) => void }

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
  // ADD accepts only a board on the same terminal, so the list says which ones are.
  const sameTerminal = candidates.length > 1 ? sameTerminalDevices(device, candidates) : []
  const [primaryId, setPrimaryId] = useState((candidates.length === 1 ? candidates : sameTerminal.length === 1 ? sameTerminal : [])[0]?.connector_id || '')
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
                  {[row.display_name, zoneBeside(row.display_name, row.zone_name || row.zone_id), stateWord(row), sameTerminal.includes(row) && 'same terminal'].filter(Boolean).join(' · ')}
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
  // Right after a swap the list still has the old role of the other board for a few seconds.
  const pairLoading = !backups.length && devices.some((row) => device.redundancy?.backup_connector_ids?.includes(row.connector_id))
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
  const selfOffline = !isDeviceConnected(device)
  const unlinked = groupState === 'NO_PRIMARY' || groupState === 'AMBIGUOUS_PRIMARY'
  return (
    <article className="detail-card wide redundancy-card" aria-labelledby={`redundancy-${device.connector_id}`}>
      <p className="eyebrow">BACKUP ESP</p>
      {isPrimary(device) && <>
        <h3 id={`redundancy-${device.connector_id}`}>This is the main device</h3>
        {backups.length ? <ul className="redundancy-list">
          {backups.map((backup) => <li key={backup.connector_id}>
            <span>Backup ESP: <strong>{backup.display_name}</strong> — {stateWord(backup)}{groupState === 'SERIAL_DIFFERS' ? '' : isDeviceConnected(backup) ? ', reading the same terminal' : ', set up for the same terminal'}{isDeviceOnline(backup) ? '' : ` · last contact ${lastContact(backup.last_seen_at)}`}.</span>
            <button type="button" className="text-button" onClick={() => onOpenDevice(backup.connector_id)}>Open {backup.display_name}</button>
          </li>)}
        </ul> : <p>{pairLoading ? 'Loading its backup…' : 'Its backup is not in the device list right now.'}</p>}
        {runningOnBackup(device, devices) && <p className="message pattern-waiting" role="note"><Icon name="alert" /> Running on backup: this device is offline, but its backup is still sending attendance.</p>}
      </>}
      {isBackup(device) && !unlinked && <>
        <h3 id={`redundancy-${device.connector_id}`}>Backup for {mainName}</h3>
        <p>It sends attendance only; user changes go through the main device.</p>
        {main && <p>Main device: <strong>{main.display_name}</strong> — {stateWord(main)}{isDeviceOnline(main) ? '' : ` · last contact ${lastContact(main.last_seen_at)}`}.</p>}
        {mainStale && <p className="message pattern-waiting" role="note"><Icon name="alert" /> The main device has been offline for more than 10 minutes. {selfOffline ? 'This backup is offline too, so making it the main device does not help now. First get one of the boards online again.' : 'If it is not coming back, make this backup the main device.'}</p>}
        <div className="redundancy-actions">
          {main && <button type="button" className="button secondary small" onClick={() => onOpenDevice(main.connector_id)}>Open {main.display_name}</button>}
          <button type="button" className={`button small ${mainStale && !selfOffline ? 'primary' : 'secondary'}`} onClick={() => setPending({ action: 'PROMOTE' })}>Make this the main device</button>
          <button type="button" className="button secondary small" onClick={() => setPending({ action: 'UNLINK' })}>Unlink</button>
        </div>
      </>}
      {!isPrimary(device) && unlinked && <>
        <h3 id={`redundancy-${device.connector_id}`}>{groupState === 'AMBIGUOUS_PRIMARY' ? 'Named as a backup, but ADD found more than one possible main device' : 'Named as a backup, but not linked to a main device'}</h3>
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
        explanation={`${device.display_name} becomes the main device for this terminal, and ${mainName} becomes its backup. User changes then go through ${device.display_name}.${selfOffline ? ` ${device.display_name} is offline now${device.last_seen_at ? ` (last contact ${lastContact(device.last_seen_at)})` : ''}. User changes cannot reach the terminal while it is offline.` : ''}`}
        confirmLabel="Make main device"
        onClose={() => setPending(null)}
        onDone={done}
      />}
      {pending?.action === 'UNLINK' && <RedundancyActionDialog
        device={device}
        action="UNLINK"
        title="Unlink this backup?"
        explanation={`${device.display_name} stops being the backup for ${mainName}.${groupState === 'SERIAL_DIFFERS' ? '' : ' Because both boards read the same terminal, ADD then blocks both of them as duplicates until one is removed or they are linked again. While blocked, user changes, restarts and reconciliation do not work on either board. Attendance is still received.'}`}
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

/** The other board carries the -DUP name and is free, this one does not: then the other board is the backup. */
const otherIsBackup = (device: Device, other: Device) => Boolean(other.redundancy?.dup_name)
  && !device.redundancy?.dup_name && !isBackup(device) && !isPrimary(other) && !primaryIdOf(other)

/** Why "Keep both" cannot be used with this other board, or null when it can. */
const linkBlockedReason = (device: Device, other: Device) => other.is_spare
  ? `${other.display_name} is a spare. Return it to the active fleet first.`
  : isBackup(other) && !otherIsBackup(device, other) ? `${other.display_name} is already a backup, so it cannot be a main device.` : null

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
          <p>Use this when {other.display_name || 'that board'} was taken off the terminal. Removing it ends the block on this board.</p>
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
        <p>Only if this board was taken off the terminal. A removed board cannot send attendance any more.</p>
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
  const [pair, setPair] = useState<{ backup: Device; main: Device } | null>(null)
  const others = sameTerminalDevices(device, devices)
  const done = async (message: string) => {
    setPair(null)
    toast.notice(message)
    await onChanged()
  }
  return (
    <article className="detail-card wide pattern-waiting quarantine-resolution" aria-labelledby={`quarantine-${device.connector_id}`}>
      <p className="eyebrow">BLOCKED AS A DUPLICATE</p>
      <h3 id={`quarantine-${device.connector_id}`}>Another device reads the same terminal{device.zkt?.serial ? ` (${device.zkt.serial})` : ''}</h3>
      {others.length === 0 && <UnlistedClaimants device={device} onOpenDevice={onOpenDevice} onRemoveDevice={onRemoveDevice} onChanged={onChanged} />}
      {others.map((other) => {
        const blockedReason = linkBlockedReason(device, other)
        const turned = otherIsBackup(device, other)
        const reasonId = `link-blocked-${device.connector_id}-${other.connector_id}`
        return <div className="quarantine-resolution-other" key={other.connector_id}>
        <p>
          <strong>{other.display_name}</strong>{other.is_spare ? ' (spare)' : ''} — {stateWord(other)}, last contact {lastContact(other.last_seen_at)}.{' '}
          <button type="button" className="text-button" onClick={() => onOpenDevice(other.connector_id)}>Open {other.display_name}</button>
        </p>
        <div className="quarantine-resolution-options">
          <section>
            <h4>Replace the old board</h4>
            <p>Use this when {other.display_name} was taken off the terminal. Removing it ends the block on this board.</p>
            <button type="button" className="button destructive-outline small" onClick={() => onRemoveDevice(other)}>Remove the old board from ADD</button>
          </section>
          <section>
            <h4>Keep both</h4>
            <p>Use this when both boards stay on the terminal. {turned ? `${other.display_name} becomes the backup for this board.` : `This board becomes the backup for ${other.display_name}.`}</p>
            <button type="button" className="button secondary small" disabled={Boolean(blockedReason)} aria-describedby={blockedReason ? reasonId : undefined} onClick={() => setPair(turned ? { backup: other, main: device } : { backup: device, main: other })}>Keep both: link as backup</button>
            {blockedReason && <p id={reasonId}>{blockedReason}</p>}
          </section>
        </div>
      </div>
      })}
      {pair && <RedundancyActionDialog
        device={pair.backup}
        action="LINK"
        title="Keep both boards?"
        explanation={`${pair.backup.display_name} becomes the backup for ${pair.main.display_name}. ADD still accepts attendance from both boards, and user changes go through ${pair.main.display_name}.`}
        confirmLabel="Link as backup"
        candidates={[pair.main]}
        onClose={() => setPair(null)}
        onDone={done}
      />}
    </article>
  )
}
