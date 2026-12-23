import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError } from '../api'
import { Dialog, dateTime, idempotency, lastContact, relativeTime, type useToast } from '../App'
import { Icon } from '../Icon'
import {
  explainLifecycleError, listRemovedDevices, restoreDevice, type LifecycleFailure,
} from '../lib/deviceLifecycleApi'
import { zoneBeside } from '../lib/zoneText'
import type { RemovedDevice } from '../types'
import { OperatorFailureMessage } from './AlertResolveDialog'
import { REMOVAL_REASON_MIN } from './RemoveDeviceDialog'

type Toast = Pick<ReturnType<typeof useToast>, 'notice' | 'error'>

export function RestoreDeviceDialog({
  device,
  onClose,
  onRestored,
}: {
  device: RemovedDevice
  onClose: () => void
  onRestored: (blocked: boolean) => void | Promise<void>
}) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<LifecycleFailure | null>(null)
  const key = useRef(idempotency('device-restore'))
  const trimmed = reason.trim()
  const canSubmit = trimmed.length >= REMOVAL_REASON_MIN && !busy && failure?.code !== 'MAC_REUSED'
  const titleId = `restore-device-${device.connector_id}`
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSubmit) return
    setBusy(true)
    setFailure(null)
    try {
      const answer = await restoreDevice(device.connector_id, { reason: trimmed, idempotency_key: key.current })
      setBusy(false)
      await onRestored(answer?.duplicate_serial_quarantine === true)
      return
    } catch (error) {
      const explained = explainLifecycleError(error, 'The device could not be restored.')
      if (error instanceof ApiError && explained.code === 'IDEMPOTENCY_KEY_REUSED') key.current = idempotency('device-restore')
      setFailure(explained)
    }
    setBusy(false)
  }
  return (
    <Dialog titleId={titleId} title={`Restore ${device.display_name}?`} description={zoneBeside(device.display_name, device.zone_name) || undefined} onClose={() => { if (!busy) onClose() }} className="operator-action-dialog">
      <form className="dialog-body" onSubmit={(event) => void submit(event)}>
        <div className="info-copy">
          <Icon name="info" />
          <div>
            <h3>What happens</h3>
            <p>ADD accepts this board again with its old name and history. It comes back as soon as it connects.</p>
            <p>If another board has taken over the same terminal since, ADD blocks both of them as duplicates until one is removed or they are linked as a pair. Its own backup (-DUP) is linked again by itself.</p>
          </div>
        </div>
        <label>
          Why are you restoring it?
          <textarea value={reason} maxLength={500} placeholder="For example: removed by mistake" aria-describedby={`${titleId}-reason-count`} onChange={(event) => setReason(event.target.value)} />
        </label>
        <p id={`${titleId}-reason-count`} className="operator-reason-count">
          {trimmed.length >= REMOVAL_REASON_MIN ? `${trimmed.length} characters` : `At least ${REMOVAL_REASON_MIN} characters · ${REMOVAL_REASON_MIN - trimmed.length} more needed`}
        </p>
        {failure && <OperatorFailureMessage failure={failure} />}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="button primary" disabled={!canSubmit}><Icon name="refresh" /> {busy ? 'Restoring…' : 'Restore device'}</button>
        </div>
      </form>
    </Dialog>
  )
}

/** Fleet › Removed: devices taken out of ADD, with a way back. */
export function RemovedDevices({ toast, onRestored, fleetSize }: { toast: Toast; onRestored: () => Promise<void>; fleetSize?: number }) {
  const [rows, setRows] = useState<RemovedDevice[] | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [target, setTarget] = useState<RemovedDevice | null>(null)
  const [loading, setLoading] = useState(false)
  const request = useRef(0)
  const load = useCallback(async () => {
    const current = ++request.current
    setFailure(null)
    setLoading(true)
    try {
      const value = await listRemovedDevices()
      if (current === request.current) setRows(value)
    } catch (error) {
      if (current === request.current) setFailure(explainLifecycleError(error, 'Removed devices could not be loaded.').summary)
    } finally {
      if (current === request.current) setLoading(false)
    }
  }, [])
  // A device that leaves or joins the fleet changes this list too, also when a colleague did it.
  useEffect(() => {
    void load()
    return () => { ++request.current }
  }, [load, fleetSize])

  const restored = async (blocked: boolean) => {
    const name = target?.display_name || 'The device'
    setTarget(null)
    if (blocked) toast.error(`${name} is back, but another board reads the same terminal. User changes and restarts are now blocked on both until one is removed or they are linked as a pair. Open ${name} to choose.`)
    else toast.notice(`${name} is back in ADD.`)
    await Promise.all([load(), onRestored()])
  }

  return (
    <section className="panel removed-devices" aria-labelledby="removed-devices-title">
      <header className="panel-header">
        <div>
          <h2 id="removed-devices-title">Removed devices</h2>
          <p>Restore one to let ADD accept it again.</p>
        </div>
        <button type="button" className="button secondary small" aria-disabled={loading || undefined} aria-busy={loading || undefined} onClick={() => { if (!loading) void load() }}><Icon name="refresh" /> {loading ? 'Refreshing…' : 'Refresh'}</button>
      </header>
      {failure && !rows && <div className="empty-state" role="alert">
        <Icon name="alert" />
        <h3>Removed devices could not be loaded</h3>
        <p>{failure}</p>
        <button type="button" className="button secondary small" onClick={() => void load()}>Try again</button>
      </div>}
      {failure && rows && <p className="message pattern-waiting" role="alert"><Icon name="alert" /> Showing the last loaded list. {failure}</p>}
      {!rows && !failure && <div className="empty-state is-loading" role="status"><Icon name="refresh" /><h3>Loading removed devices…</h3></div>}
      {rows && !rows.length && <div className="empty-state"><Icon name="server" /><h3>No removed devices</h3><p>Devices you remove from ADD appear here.</p></div>}
      {rows && rows.length > 0 && <ul className="removed-device-list">
        {rows.map((row) => <li key={row.connector_id} className="removed-device-row">
          <div className="removed-device-identity">
            <strong>{row.display_name}</strong>
            <small>{[zoneBeside(row.display_name, row.zone_name), row.original_hardware_id && `MAC ${row.original_hardware_id}`, row.terminal_serial && `Terminal ${row.terminal_serial}`].filter(Boolean).join(' · ') || 'No board details'}</small>
          </div>
          <div className="removed-device-meta">
            <span>Removed {row.removed_at ? <time dateTime={row.removed_at} title={dateTime(row.removed_at)}>{relativeTime(row.removed_at)}</time> : 'at an unknown time'}{row.removed_by ? ` by ${row.removed_by}` : ''}</span>
            {row.removed_reason && <small>Why: {row.removed_reason}</small>}
            <small>Last contact {lastContact(row.last_seen_at)}</small>
          </div>
          <button type="button" className="button secondary small" onClick={() => setTarget(row)} aria-label={`Restore ${row.display_name}`}>Restore</button>
        </li>)}
      </ul>}
      {target && <RestoreDeviceDialog device={target} onClose={() => setTarget(null)} onRestored={restored} />}
    </section>
  )
}
