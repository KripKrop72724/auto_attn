import { deviceActivity } from '../hikvisionHealth'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { api, ApiError, passwordRejected, queryString } from '../api'
import { deviceChangeKey, deviceSnapshots, useDevice, useDevices } from '../deviceData'
import {
  CommandProgress, Dialog, StatusBadge, TerminalLinkBadge, dateTime, drawerTabs, idempotency,
  relativeTime, terminalCommandStates, useToast, type DrawerTab,
} from '../App'
import { Icon } from '../Icon'
import { firmwareLabel, humanizeStatus, normalizedStatus } from '../status'
import { AlertCard, alertNeedsAction, useJustMoved } from './AlertCard'
import { AlertResolveDialog, DeviceErrorClearDialog, explainOperatorError } from './AlertResolveDialog'
import { DeviceHealthPanel, type HealthAlertTarget } from './DeviceHealthPanel'
import { FirmwareHealth } from './FirmwareHealth'
import { ZktCustodyStatus } from './ZktCustodyStatus'
import { RemoveDeviceDialog } from './RemoveDeviceDialog'
import { QuarantineResolution, RedundancyCard } from './RedundancyCard'
import { useThrottledRunner } from '../lib/throttle'
import { lifecycleErrorText } from '../lib/deviceLifecycleApi'
import { isBackup, primaryOf } from '../lib/redundancy'
import type {
  Alert, Command, CommKeyReveal, CommKeyState, ConnectionEvent, Device, DeviceHealth, DeviceLog, DeviceRef, HealthOperatorPolicy,
  RemoveDeviceResult,
} from '../types'

/** The open drawer reloads its detail at most this often. */
export const DRAWER_REFRESH_MS = 5_000

/** The parts of the drawer that load by themselves. */
type Part = 'open' | 'resolved' | 'history' | 'key' | 'logs'

const tabLabels: Record<DrawerTab, string> = { overview: 'Overview', logs: 'Live logs', alerts: 'Alerts', control: 'Controls' }
const isResolved = (alert: Alert) => normalizedStatus(alert.state).toUpperCase() === 'RESOLVED'
const logClock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const logTime = (value: string) => logClock.format(new Date(value)).replace(',', '')
const logLevelPattern = (level: string) => /ERR|FATAL|CRIT/i.test(level) ? 'blocked' : /WARN/i.test(level) ? 'waiting' : 'notice'

type RemoveTarget = DeviceRef & Partial<Device>
type Step = 'restart' | 'key' | 'reveal' | 'replace' | 'spare'

// A restart or reread that ran out of time. Its message and its box say the same.
const expiredText = (row: Command) => !row.dispatched_at
  ? 'The machine could not be reached in time. Nothing was done.'
  : row.type === 'RESTART_ZKT'
    ? 'The machine did not answer in time. Check the machine before you try again.'
    : 'The machine did not answer in time. The list can still arrive. Try again only if it has not come after some minutes.'
const outOfTime = (row: Command) => normalizedStatus(row.status) === 'EXPIRED' && row.error_code === 'COMMAND_EXPIRED'

// Moving a live device to spares changes what the fleet reports, so it is
// confirmed first. Returning a spare needs no confirmation.
function SpareConfirmDialog({ device, busy, refusal, onConfirm, onClose }: { device: Device; busy: boolean; refusal: ReactNode; onConfirm: () => void; onClose: () => void }) {
  return (
    <Dialog titleId="spare-confirm-title" title={`Move ${device.display_name} to spare inventory?`} description={`${device.zone_id} · ${device.hardware_id}`} onClose={() => { if (!busy) onClose() }} className="operator-action-dialog">
      <div className="dialog-body">
        {device.connected && <p className="message pattern-waiting" role="note"><Icon name="alert" /> This device is online and sending attendance now.</p>}
        <div className="info-copy">
          <Icon name="info" />
          <div>
            <h3>What changes</h3>
            <ul className="remove-device-list">
              <li>It leaves the active fleet list, fleet availability and the outage counts.</li>
              <li>Its alerts stop counting in the operations queue, and it is hidden from the public status page.</li>
              <li>It is not offered firmware updates.</li>
              <li>Punches it sends are still accepted.</li>
              <li>It does not free the terminal: a duplicate block stays until a board is removed from ADD.</li>
              <li>You can undo this from Fleet › Spares.</li>
            </ul>
          </div>
        </div>
        {refusal}
        <div className="dialog-actions">
          <button type="button" className="button secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="button primary" disabled={busy} onClick={onConfirm}>{busy ? 'Moving…' : 'Move to spare'}</button>
        </div>
      </div>
    </Dialog>
  )
}

export function DeviceDrawer({
  seed,
  revision,
  custodyRevision = 0,
  onClose,
  onManageUsers,
  onInventoryChanged,
  onRemoved,
  onOpenDevice,
  logRevision = 0,
  toast,
}: {
  seed: Device
  /** Bumps on events that may concern any device (alerts, resync); throttled. */
  revision: number
  custodyRevision?: number
  /** Bumps on log events; read only while the Live logs tab is open. */
  logRevision?: number
  onClose: () => void
  onManageUsers: (device: Device) => void
  onInventoryChanged: () => Promise<void>
  /** Called after this device was removed from ADD. */
  onRemoved?: (device: Device, result: RemoveDeviceResult) => void | Promise<void>
  /** Opens another device's drawer (its backup, main device or twin). */
  onOpenDevice?: (connectorId: string) => void
  toast: ReturnType<typeof useToast>
}) {
  const device = useDevice(seed)
  const devices = useDevices()
  const setDevice = (value: Device) => deviceSnapshots.put([value])
  const requestNumber = useRef(0)
  const mounted = useRef(true)
  const onInventoryChangedRef = useRef(onInventoryChanged)
  onInventoryChangedRef.current = onInventoryChanged
  const [tab, setTab] = useState<DrawerTab>('overview')
  const tabRef = useRef(tab)
  tabRef.current = tab
  const [logs, setLogs] = useState<DeviceLog[]>([])
  const [connections, setConnections] = useState<ConnectionEvent[]>([])
  const [password, setPassword] = useState('')
  const [reason, setReason] = useState('Operator-requested terminal health refresh')
  const [commKeyState, setCommKeyState] = useState<CommKeyState | null>(null)
  const [commKeyMode, setCommKeyMode] = useState<'ESP_ONLY' | 'ESP_AND_TERMINAL'>('ESP_ONLY')
  const [newCommKey, setNewCommKey] = useState('')
  const [commKeySerial, setCommKeySerial] = useState(seed.zkt?.confirmed_serial || seed.zkt?.expected_serial || seed.zkt?.serial || '')
  const [commKeyReason, setCommKeyReason] = useState('Recover remote connector communication access')
  const [commKeyConfirmation, setCommKeyConfirmation] = useState('')
  const [commKeyPassword, setCommKeyPassword] = useState('')
  const [replacementReason, setReplacementReason] = useState('Replace the connector binding with the authenticated physical terminal')
  const [replacementConfirmation, setReplacementConfirmation] = useState('')
  const [replacementPassword, setReplacementPassword] = useState('')
  const [revealReason, setRevealReason] = useState('Authorized operational recovery inspection')
  const [revealConfirmation, setRevealConfirmation] = useState('')
  const [revealPassword, setRevealPassword] = useState('')
  const [revealedKey, setRevealedKey] = useState<CommKeyReveal | null>(null)
  const [busy, setBusy] = useState(false)
  // ADD's last refusal stays beside the button it belongs to; the corner message is gone after a few seconds.
  const [refusal, setRefusal] = useState<{ step: Step; text: string } | null>(null)
  const refusalRef = useRef<HTMLDivElement>(null)
  const refuse = (step: Step, text: string) => { setRefusal({ step, text }); toast.error(text) }
  const refusalBox = (step: Step) => refusal?.step === step && <div ref={refusalRef} className="message pattern-blocked" role="alert"><Icon name="alert" />{refusal.text}</div>
  useEffect(() => { refusalRef.current?.scrollIntoView?.({ block: 'nearest' }) }, [refusal])
  const [rereadBusy, setRereadBusy] = useState(false)
  const [logsBusy, setLogsBusy] = useState(false)
  const [spareBusy, setSpareBusy] = useState(false)
  const [spareConfirmOpen, setSpareConfirmOpen] = useState(false)
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null)
  // The full health object comes only from the detail response; list refreshes
  // carry the summary, so the panel keeps its own copy.
  const [health, setHealth] = useState<DeviceHealth | null>(null)
  const [activeAlerts, setActiveAlerts] = useState<Alert[]>([])
  const [resolvedAlerts, setResolvedAlerts] = useState<Alert[]>([])
  // Nothing here: still loading. A failed reload keeps the rows of the last good one.
  const [parts, setParts] = useState<Partial<Record<Part, 'ok' | 'failed'>>>({})
  const settle = (part: Part, ok: boolean) => setParts((now) => ({ ...now, [part]: ok || (part !== 'logs' && now[part] === 'ok') ? 'ok' : 'failed' }))
  // The restart or reread that was started in this window.
  const [tracked, setTracked] = useState<Command | null>(null)
  const [resolveTarget, setResolveTarget] = useState<HealthAlertTarget | null>(null)
  const [clearErrorOpen, setClearErrorOpen] = useState(false)
  const [savingAlerts, setSavingAlerts] = useState<number[]>([])
  const { justMoved, markMoved } = useJustMoved()
  // One failed refresh is normal; from the second in a row the window says how old its details are (same rule as the Alerts page).
  const failedLoads = useRef(0)
  const lastLoad = useRef<string | null>(null)
  const [detailsFrom, setDetailsFrom] = useState<string | null>(null)
  const load = useCallback(async () => {
    const request = ++requestNumber.current
    const alerts = (queue: 'ACTIVE' | 'RESOLVED', limit: number) =>
      api<{ rows: Alert[] }>(`/api/v1/devices/${seed.connector_id}/alerts${queryString({ queue, limit })}`)
    const [detail, history, keyState, active, resolved] = await Promise.allSettled([
      api<Device>(`/api/v1/devices/${seed.connector_id}`),
      api<{ rows: ConnectionEvent[] }>(`/api/v1/devices/${seed.connector_id}/connectivity?limit=40`),
      seed.firmware_family === 'hikvision' ? Promise.resolve(null) : api<CommKeyState>(`/api/v1/devices/${seed.connector_id}/comm-key`),
      alerts('ACTIVE', 200),
      alerts('RESOLVED', 20),
    ])
    if (request !== requestNumber.current) return
    if (detail.status === 'fulfilled') {
      deviceSnapshots.put([detail.value])
      setHealth(detail.value.health ?? null)
      setCommKeySerial((current) => current || detail.value.zkt?.confirmed_serial || detail.value.zkt?.expected_serial || detail.value.zkt?.serial || '')
    } else if (detail.reason instanceof ApiError && detail.reason.status === 404) {
      // Removed elsewhere: refresh the list, and the app closes this drawer.
      void onInventoryChangedRef.current()
    }
    if (history.status === 'fulfilled') setConnections(history.value.rows)
    if (keyState.status === 'fulfilled') setCommKeyState(keyState.value)
    // Backends without queue filters return every row; split by state here too.
    if (active.status === 'fulfilled') setActiveAlerts(active.value.rows.filter((row) => !isResolved(row)))
    if (resolved.status === 'fulfilled') setResolvedAlerts(resolved.value.rows.filter(isResolved).slice(0, 20))
    settle('history', history.status === 'fulfilled')
    settle('key', keyState.status === 'fulfilled')
    settle('open', active.status === 'fulfilled')
    settle('resolved', resolved.status === 'fulfilled')
    if (detail.status === 'fulfilled' && active.status === 'fulfilled') {
      failedLoads.current = 0
      lastLoad.current = new Date().toISOString()
      setDetailsFrom(null)
    } else if (++failedLoads.current >= 2) setDetailsFrom(lastLoad.current)
  }, [seed.connector_id, seed.firmware_family])
  const loadLogs = useCallback(async () => {
    try {
      const result = await api<{ rows: DeviceLog[] }>(`/api/v1/devices/${seed.connector_id}/logs?limit=250`)
      if (mounted.current) { setLogs(result.rows); settle('logs', true) }
    } catch {
      // The log view keeps its last rows; the Refresh button retries.
      if (mounted.current) settle('logs', false)
    }
  }, [seed.connector_id])
  // One non-overlapping runner: realtime changes schedule a reload at most every
  // DRAWER_REFRESH_MS; operator actions reload at once. A reload in flight is
  // never discarded by a newer event, so the drawer cannot stay empty.
  const refresh = useThrottledRunner(load, DRAWER_REFRESH_MS)
  const logRefresh = useThrottledRunner(loadLogs, DRAWER_REFRESH_MS * 2)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; ++requestNumber.current }
  }, [])
  useEffect(() => { void refresh.runNow() }, [refresh])
  // Only this device's own changes (its list row) or a broad revision bump
  // schedule a reload. Heartbeats from other devices change neither.
  const changeKey = deviceChangeKey(device)
  const firstChange = useRef(true)
  useEffect(() => {
    if (firstChange.current) { firstChange.current = false; return }
    refresh.schedule()
  }, [refresh, revision, changeKey])
  useEffect(() => { if (tab === 'logs') void logRefresh.runNow() }, [logRefresh, tab])
  const firstLogRevision = useRef(true)
  useEffect(() => {
    if (firstLogRevision.current) { firstLogRevision.current = false; return }
    if (tabRef.current === 'logs') logRefresh.schedule()
  }, [logRefresh, logRevision])
  // Install hiding handlers before the revealed value can be painted.
  useLayoutEffect(() => {
    if (!revealedKey) return
    const hide = () => setRevealedKey(null)
    const hideWhenBackgrounded = () => { if (document.visibilityState !== 'visible') hide() }
    const timer = window.setTimeout(hide, 15_000)
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', hideWhenBackgrounded)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', hideWhenBackgrounded)
    }
  }, [revealedKey])
  // Follows the restart or reread that was started here until it ends.
  useEffect(() => {
    if (!tracked || terminalCommandStates.has(normalizedStatus(tracked.status))) return
    // An answer that was on its way while the command was cancelled is older than the cancellation.
    let current = true
    const timer = window.setTimeout(async () => {
      const next = await api<Command>(`/api/v2/commands/${tracked.command_id}`).catch(() => null)
      if (!current) return
      setTracked(next ?? { ...tracked })
      const status = normalizedStatus(next?.status)
      if (!next || !terminalCommandStates.has(status)) return
      const name = humanizeStatus(next.type)
      if (status === 'SUCCEEDED') toast.notice(`${name} is done. The machine confirmed it.`)
      else if (status === 'CANCELLED') toast.notice(`${name} was cancelled. Nothing was changed on the machine.`)
      else if (outOfTime(next)) toast.error(`${name}: ${expiredText(next)}`)
      else toast.error(`${name} did not work: ${next.error_message || humanizeStatus(next.error_code)}`)
      void refresh.runNow()
    }, Date.now() - Date.parse(tracked.created_at) > 120_000 ? 15_000 : 3_000)
    return () => { current = false; window.clearTimeout(timer) }
  }, [tracked, refresh, toast.notice, toast.error])
  // The end state stays until another command starts; it must not come back after that one.
  const activeCommandId = device.active_command?.command_id
  useEffect(() => {
    if (activeCommandId) setTracked((now) => now && now.command_id !== activeCommandId && terminalCommandStates.has(normalizedStatus(now.status)) ? null : now)
  }, [activeCommandId])
  const restart = async () => {
    if (!password) return toast.error('Confirm the administrator password before restart.')
    setBusy(true)
    setRefusal(null)
    try {
      setTracked(await api<Command>(`/api/v1/devices/${device.connector_id}/restart`, { method: 'POST', body: JSON.stringify({ reason, password, idempotency_key: idempotency('restart') }) }))
      toast.notice('Authenticated ZKT restart is queued.')
      setPassword('')
      await refresh.runNow()
    } catch (error) {
      if (passwordRejected(error)) setPassword('')
      refuse('restart', lifecycleErrorText(error, 'Restart could not be queued.'))
    } finally {
      setBusy(false)
    }
  }
  // The button says what it wants. Working it out here would undo what a colleague did a moment earlier.
  const updateSpareState = async (spare: boolean) => {
    setRefusal(null)
    setSpareBusy(true)
    try {
      const updated = await api<Device>(`/api/v1/devices/${device.connector_id}/spare`, {
        method: 'PATCH',
        body: JSON.stringify({ spare }),
      })
      setDevice(updated)
      toast.notice(spare
        ? 'Device moved to spare inventory and removed from fleet health reporting.'
        : 'Device returned to the active fleet and health reporting.')
      setSpareConfirmOpen(false)
      await onInventoryChanged()
    } catch (error) {
      refuse('spare', lifecycleErrorText(error, 'Device inventory assignment could not be updated.'))
    } finally {
      setSpareBusy(false)
    }
  }
  const refreshUsers = async () => {
    setRereadBusy(true)
    try {
      setTracked(await api<Command>(`/api/v1/devices/${device.connector_id}/users/refresh`, { method: 'POST', body: '{}' }))
      toast.notice('A complete terminal user reread was requested.')
    } catch (error) {
      toast.error(lifecycleErrorText(error, 'Refresh could not be queued.'))
    } finally {
      setRereadBusy(false)
    }
  }
  const cancelCommand = async (command: Command) => {
    try {
      const cancelled = await api<Command>(`/api/v2/commands/${command.command_id}/cancel`, { method: 'POST', body: '{}' })
      setTracked((now) => now?.command_id === cancelled.command_id ? cancelled : now)
      toast.notice('Command cancellation was recorded before execution.')
      await refresh.runNow()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Command could not be cancelled.')
    }
  }
  const changeCommKey = async () => {
    if (!commKeyState) return
    if (!/^[1-9][0-9]{0,9}$/.test(newCommKey) || Number(newCommKey) > 4_294_967_295) {
      return toast.error('Enter a non-zero decimal COMM Key without leading zeros.')
    }
    if (!commKeyPassword) return toast.error('Confirm the administrator password for this key change.')
    setBusy(true)
    setRefusal(null)
    try {
      await api(`/api/v1/devices/${device.connector_id}/comm-key/changes`, {
        method: 'POST',
        body: JSON.stringify({
          new_key: newCommKey,
          mode: commKeyMode,
          expected_revision: commKeyState.applied_revision,
          expected_terminal_serial: commKeySerial,
          reason: commKeyReason,
          typed_confirmation: commKeyConfirmation,
          password: commKeyPassword,
          idempotency_key: idempotency('comm-key'),
        }),
      })
      toast.notice(commKeyState.capabilities.esp_only ? 'COMM Key recovery was securely queued.' : 'COMM Key recovery was staged for COMM Key-capable firmware.')
      setNewCommKey('')
      setCommKeyPassword('')
      setCommKeyConfirmation('')
      await refresh.runNow()
    } catch (error) {
      if (passwordRejected(error)) setCommKeyPassword('')
      refuse('key', lifecycleErrorText(error, 'COMM Key change could not be queued.'))
    } finally {
      setBusy(false)
    }
  }
  const revealCommKey = async () => {
    if (!revealPassword) return toast.error('Confirm the administrator password before reveal.')
    setBusy(true)
    setRefusal(null)
    try {
      const revealed = await api<CommKeyReveal>(`/api/v1/devices/${device.connector_id}/comm-key/reveal`, {
        method: 'POST',
        body: JSON.stringify({ password: revealPassword, reason: revealReason, typed_confirmation: revealConfirmation }),
      })
      setRevealedKey(revealed)
      setRevealPassword('')
      setRevealConfirmation('')
    } catch (error) {
      if (passwordRejected(error)) setRevealPassword('')
      refuse('reveal', error instanceof Error ? error.message : 'COMM Key could not be revealed.')
    } finally {
      setBusy(false)
    }
  }
  const cancelCommKeyOperation = async () => {
    if (!commKeyState?.active_operation) return
    try {
      await api(`/api/v1/comm-key-operations/${commKeyState.active_operation.operation_id}/cancel`, { method: 'POST', body: '{}' })
      toast.notice('COMM Key operation was cancelled before mutation.')
      await refresh.runNow()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'COMM Key operation could not be cancelled.')
    }
  }
  const replaceTerminalBinding = async () => {
    const currentSerial = device.zkt?.confirmed_serial || device.zkt?.expected_serial
    const observedSerial = device.zkt?.serial
    if (!currentSerial || !observedSerial || currentSerial === observedSerial) return
    if (!replacementPassword) return toast.error('Confirm the administrator password for this terminal replacement.')
    setBusy(true)
    setRefusal(null)
    try {
      await api(`/api/v1/devices/${device.connector_id}/terminal-binding/replace`, {
        method: 'POST',
        body: JSON.stringify({
          current_serial: currentSerial,
          observed_serial: observedSerial,
          reason: replacementReason,
          typed_confirmation: replacementConfirmation,
          password: replacementPassword,
          idempotency_key: idempotency('terminal-replacement'),
        }),
      })
      toast.notice('Terminal replacement was authorized and sent for device acknowledgement.')
      setReplacementPassword('')
      setReplacementConfirmation('')
      await refresh.runNow()
    } catch (error) {
      if (passwordRejected(error)) setReplacementPassword('')
      refuse('replace', error instanceof Error ? error.message : 'Terminal replacement could not be authorized.')
    } finally {
      setBusy(false)
    }
  }
  const acknowledgeAlert = async (alertId: number) => {
    setSavingAlerts((ids) => [...ids, alertId])
    try {
      const saved = await api<Alert>(`/api/v1/alerts/${alertId}/acknowledge`, { method: 'POST', body: '{}' })
      toast.notice(`${device.display_name}: alert acknowledged. It stays active until its condition clears.`)
      setActiveAlerts((rows) => rows.map((row) => row.id === saved.id ? { ...row, ...saved } : row))
      markMoved()
      // A refresh that began before this answer would bring the old card back.
      requestNumber.current += 1
      void onInventoryChanged()
      await refresh.runNow()
    } catch (error) {
      toast.error(explainOperatorError(error, 'Unable to acknowledge alert.').summary)
    } finally {
      setSavingAlerts((ids) => ids.filter((id) => id !== alertId))
    }
  }
  const afterOperatorAction = async () => {
    await Promise.all([refresh.runNow(), onInventoryChanged()])
  }
  const afterRemoval = async (target: RemoveTarget, result: RemoveDeviceResult) => {
    setRemoveTarget(null)
    if (target.connector_id === device.connector_id) {
      await onRemoved?.(device, result)
      return
    }
    deviceSnapshots.remove(target.connector_id)
    toast.notice(`${target.display_name} was removed from ADD.`)
    await afterOperatorAction()
  }
  const openDevice = (connectorId: string) => onOpenDevice?.(connectorId)
  const handleTabKey = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % drawerTabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + drawerTabs.length) % drawerTabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = drawerTabs.length - 1
    else return
    event.preventDefault()
    setTab(drawerTabs[next])
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]
      ?.focus()
  }
  const currentBindingSerial = device.zkt?.confirmed_serial || device.zkt?.expected_serial || ''
  const observedTerminalSerial = device.zkt?.serial || ''
  const terminalReplacementNeeded = Boolean(
    currentBindingSerial && observedTerminalSerial && currentBindingSerial !== observedTerminalSerial,
  )
  const terminalLink = device.terminal_link ?? health?.terminal_link
  const backup = isBackup(device)
  const mainDevice = backup ? primaryOf(device, devices) : null
  const quarantined = !device.is_spare && device.state === 'QUARANTINED_DUPLICATE_SERIAL'
  // Operator eligibility for alerts that drive (or sit beside) the health tier.
  const operatorByAlert = new Map<number, HealthOperatorPolicy>()
  ;[...(health?.reasons || []), ...(health?.other_active_alerts || [])].forEach((reason) => {
    if (reason.alert_id != null && reason.operator) operatorByAlert.set(reason.alert_id, reason.operator)
  })
  const offline = normalizedStatus(device.state).toUpperCase() === 'OFFLINE'
  const running = device.active_command && device.active_command.command_id !== tracked?.command_id ? device.active_command : tracked
  const withEnd = (row: Command | null) => row && outOfTime(row) ? { ...row, error_code: null, error_message: expiredText(row) } : row
  const shownCommand = withEnd(running)
  // An older request can still wait here (a reread waits for hours). The one started after it gets its own box below.
  const laterCommand = running && tracked && Date.parse(tracked.created_at) > Date.parse(running.created_at) ? withEnd(tracked) : null
  const retry = (part: Part) => {
    setParts((now) => ({ ...now, [part]: undefined }))
    void (part === 'logs' ? logRefresh : refresh).runNow()
  }
  // What an empty part of the drawer says: still loading, failed, or really empty.
  const emptyPart = (part: Part, empty: string) => parts[part] === 'ok' ? empty
    : parts[part] === 'failed' ? <>Could not load this. <button type="button" className="text-button try-again" onClick={() => retry(part)}>Try again</button></> : 'Loading…'
  const needsAction = activeAlerts.filter(alertNeedsAction)
  const acknowledgedAlerts = activeAlerts.filter((row) => !alertNeedsAction(row))
  const resolveAlert = (row: Alert) => setResolveTarget({ id: row.id, code: row.code, message: row.message, plain_title: row.plain_title, plain_detail: row.plain_detail })
  const alertList = (rows: Alert[], part: Part, empty: string) => rows.length
    ? rows.map((row) => <AlertCard key={row.id} alert={row} headingLevel={4} operator={row.operator ?? operatorByAlert.get(row.id)} busy={savingAlerts.includes(row.id)} held={justMoved} onAcknowledge={(item) => void acknowledgeAlert(item.id)} onResolve={resolveAlert} />)
    : <p className="device-alerts-empty">{emptyPart(part, empty)}</p>
  return (
    <Dialog titleId="device-drawer-title" title={device.display_name} description={`${device.zone_id} · ${device.hardware_id}`} onClose={onClose} className="device-drawer">
      <div className={`drawer-status device-status-line ${device.is_spare ? 'spare-drawer-status' : ''}`}><StatusBadge state={device.is_spare ? 'SPARE' : device.state} live={!device.is_spare && device.connected} />{!device.is_spare && terminalLink && <TerminalLinkBadge link={terminalLink} />}<span>{device.is_spare ? 'Reserve inventory · Excluded from fleet health and alerts' : `${deviceActivity(device)} · Last contact ${relativeTime(device.last_seen_at)}`}</span>{detailsFrom && <span className="status-badge pattern-waiting" role="status"><Icon name="alert" /><span>Details are from {relativeTime(detailsFrom)}</span></span>}</div>
      <div className="tabs" role="tablist" aria-label="Device details">
        {drawerTabs.map((item, index) => (
          <button
            id={`device-tab-${item}`}
            key={item}
            role="tab"
            aria-controls="device-tabpanel"
            aria-selected={tab === item}
            tabIndex={tab === item ? 0 : -1}
            className={tab === item ? 'active' : ''}
            onClick={() => setTab(item)}
            onKeyDown={(event) => handleTabKey(event, index)}
          >
            {tabLabels[item]}
            {item === 'alerts' && needsAction.length > 0 && <span className="tab-count">{needsAction.length}</span>}
          </button>
        ))}
      </div>
      <div
        key={tab}
        id="device-tabpanel"
        className="drawer-content"
        role="tabpanel"
        aria-labelledby={`device-tab-${tab}`}
      >
        {tab === 'overview' && <div className="overview-grid">
          {!device.is_spare && <DeviceHealthPanel
            device={device}
            health={health ?? device.health}
            busy={savingAlerts.length > 0}
            onAcknowledge={(alertId) => void acknowledgeAlert(alertId)}
            onResolve={setResolveTarget}
            onClearError={() => setClearErrorOpen(true)}
          />}
          {quarantined && <QuarantineResolution device={device} devices={devices} toast={toast} onOpenDevice={openDevice} onRemoveDevice={setRemoveTarget} onChanged={afterOperatorAction} />}
          <RedundancyCard device={device} devices={devices} toast={toast} onOpenDevice={openDevice} onChanged={afterOperatorAction} />
          <article className="detail-card"><p className="eyebrow">ESP CONNECTOR</p><h3>{!device.connected ? 'Not currently connected' : normalizedStatus(device.state).toUpperCase() === 'OFFLINE' ? 'Reconnecting to ADD' : 'Connected to ADD'}</h3><dl><div><dt>Firmware</dt><dd>{firmwareLabel(device.firmware_version)}</dd></div><div><dt>Wi-Fi MAC</dt><dd>{device.hardware_id}</dd></div><div><dt>Onboarding generation</dt><dd>{device.onboarding_generation}</dd></div><div><dt>Last onboarding</dt><dd>{dateTime(device.last_onboarded_at)}</dd></div></dl></article>
          <article className="detail-card"><p className="eyebrow">{device.firmware_family === 'hikvision' ? 'HIKVISION TERMINAL' : 'ZKT TERMINAL'}</p><h3>{device.zkt?.model || (device.firmware_family === 'hikvision' ? 'Hikvision terminal' : 'Awaiting terminal')}</h3><dl><div><dt>Serial</dt><dd>{device.zkt?.serial || '—'}</dd></div><div><dt>Address</dt><dd>{device.zkt?.ip_address || '—'}</dd></div><div><dt>Certification</dt><dd><StatusBadge state={device.zkt?.certification_state || 'UNKNOWN'} /></dd></div><div><dt>Snapshot</dt><dd>{device.zkt?.snapshot_complete ? 'Complete' : 'Incomplete'}</dd></div><div><dt>Terminal clock</dt><dd>{device.zkt?.device_time ? dateTime(device.zkt.device_time) : 'No live sample'}</dd></div><div><dt>Clock drift</dt><dd>{device.zkt?.device_time_sampled_at ? `${device.zkt.drift_seconds == null ? 'Unknown' : `${Math.round(device.zkt.drift_seconds)} s`} · sampled ${relativeTime(device.zkt.device_time_sampled_at)}` : 'Not sampled yet'}</dd></div></dl></article>
          {device.firmware_family === 'hikvision' ? <article className="detail-card">
            <p className="eyebrow">HIKVISION CAPTURE HEALTH</p>
            <p>{deviceActivity(device)}</p>
            <h3>{device.hikvision?.capture_mode ? `${device.connected ? '' : 'Last reported: '}${device.hikvision.capture_mode === 'stream' ? 'Live event stream' : `${device.hikvision.poll_interval_seconds ?? 'Unknown'}-second polling`}` : 'Awaiting capture telemetry'}</h3>
            <dl>
              <div><dt>Last successful check</dt><dd>{device.hikvision?.last_successful_poll_epoch ? relativeTime(new Date(device.hikvision.last_successful_poll_epoch * 1000).toISOString()) : 'Not reported'}</dd></div>
              <div><dt>Queued source records</dt><dd>{device.hikvision?.source_queue_depth ?? 'Not reported'}</dd></div>
              <div><dt>Saved event serial</dt><dd>{device.hikvision?.durable_poll_cursor ?? 'Not reported'}</dd></div>
              <div><dt>Last polling interval</dt><dd>{device.hikvision?.last_poll_interval_ms ? `${(device.hikvision.last_poll_interval_ms / 1000).toFixed(1)} seconds` : 'Not reported'}</dd></div>
              {device.hikvision?.poll_stage && <div><dt>Last request stage</dt><dd>{device.hikvision.poll_stage.replaceAll('_', ' ')} · HTTP {device.hikvision.poll_http_status || 'no response'}</dd></div>}
              {device.hikvision?.consecutive_poll_failures != null && <div><dt>Consecutive failed checks</dt><dd>{device.hikvision.consecutive_poll_failures}</dd></div>}
              <div><dt>Polling status</dt><dd>{deviceActivity(device)}</dd></div>
            </dl>
            {device.hikvision?.light_reconcile && <dl aria-label="Automatic light reconciliation">
              <div><dt>Light history audit</dt><dd>{device.hikvision.light_reconcile.state.replaceAll('_', ' ').toLowerCase()}</dd></div>
              <div><dt>Records preserved this sweep</dt><dd>{device.hikvision.light_reconcile.scanned}</dd></div>
              <div><dt>Last completed sweep</dt><dd>{device.hikvision.light_reconcile.last_completed_epoch ? dateTime(new Date(device.hikvision.light_reconcile.last_completed_epoch * 1000).toISOString()) : 'Not yet completed'}</dd></div>
              <div><dt>Audit policy</dt><dd>20 records per page, at most one page every 30 seconds. Repeats six hours after completion.</dd></div>
            </dl>}
            <p>Live polling continues during reconciliation. Slow terminal responses can extend the target interval. Full history and Oracle assurance are reported in Reconciliation.</p>
          </article> : <article className="detail-card">
            <p className="eyebrow">CAPTURE HEALTH{offline && device.last_seen_at ? ` · AS OF ${relativeTime(device.last_seen_at).toUpperCase()}` : ''}</p>
            <h3>{device.zkt?.attendance_count == null ? 'Punch count pending' : `${device.zkt.attendance_count.toLocaleString()} terminal punches`}</h3>
            <p>{device.zkt?.user_count == null ? 'User count pending' : `${device.zkt.user_count.toLocaleString()} users`}{device.zkt?.capabilities.source_coverage_certified ? ' · Append-tail assurance' : device.zkt?.last_reconcile_at ? ` · Last full reconciliation ${relativeTime(device.zkt.last_reconcile_at)}` : ' · No full reconciliation yet'}</p>
            {device.zkt?.capabilities.source_coverage_certified ? <dl>
              <div><dt>Source assurance</dt><dd>Certified source with append-tail verification</dd></div>
              <div><dt>Committed source cursor</dt><dd>{device.firmware_diagnostics?.committed_source_cursor ?? device.zkt?.capabilities.source_coverage_cursor ?? 'Not reported'}</dd></div>
            </dl> : <dl>
              <div>
                <dt>Historical truth</dt>
                <dd><StatusBadge state={String(device.zkt?.capabilities.history_backfill_state || 'NOT_STARTED')} /></dd>
              </div>
              <div>
                <dt>Terminal coverage starts</dt>
                <dd>{String(device.zkt?.capabilities.history_coverage_start_month || 'Not discovered')}</dd>
              </div>
              <div>
                <dt>Current cursor</dt>
                <dd>{String(device.zkt?.capabilities.history_cursor_month || '—')}</dd>
              </div>
              <div>
                <dt>Blocked windows</dt>
                <dd>{Number(device.zkt?.capabilities.history_failed_windows || 0)}</dd>
              </div>
            </dl>}
          </article>}
          <FirmwareHealth diagnostics={device.firmware_diagnostics} observedAt={device.firmware_diagnostics_at} bootId={device.boot_id} imageDigest={device.ota_image_sha256} clockSkew={device.clock_skew_ms} />
          {device.firmware_family !== 'hikvision' && <ZktCustodyStatus connectorId={device.connector_id} revision={custodyRevision} />}
          <article className="detail-card wide"><div className="detail-title"><div><p className="eyebrow">INTERMITTENT CONNECTIVITY HISTORY</p><h3>Bounded reconnect and anti-flap state</h3></div>{offline && terminalLink ? <TerminalLinkBadge link={terminalLink} /> : <StatusBadge state={(!offline && device.zkt?.connection_state) || 'UNKNOWN'} />}</div><div className="connection-list">{connections.slice(0, 12).map((row) => <div key={row.id}><time>{dateTime(row.observed_at)}</time><StatusBadge state={row.from_state || 'START'} /><Icon name="chevron" /><StatusBadge state={row.to_state} /><span>{row.reason || 'State observation'} · failures {row.consecutive_failures} · flaps {row.flap_count_15m}</span></div>)}{!connections.length && <p>{emptyPart('history', 'No connectivity transitions recorded yet.')}</p>}</div></article>
          <article className={`detail-card wide inventory-assignment-card ${device.is_spare ? 'is-spare' : ''}`}>
            <span className="inventory-assignment-icon"><Icon name={device.is_spare ? 'server' : 'grid'} /></span>
            <div><p className="eyebrow">INVENTORY ASSIGNMENT</p><h3>{device.is_spare ? 'Spare device' : 'Active fleet device'}</h3><p>{device.is_spare ? 'Telemetry remains available, but this device is excluded from active fleet availability, outage counts, and the operations queue.' : 'This device contributes to active fleet health, availability, and operational alert reporting.'}</p>{quarantined && <p>Moving to spare does not free the terminal. To clear the duplicate block, use the options in “Blocked as a duplicate” above.</p>}</div>
            <div className="inventory-assignment-actions">
              <button className="button secondary" disabled={spareBusy} onClick={() => { setRefusal(null); if (device.is_spare) void updateSpareState(false); else setSpareConfirmOpen(true) }}>{spareBusy ? 'Updating…' : device.is_spare ? 'Return to active fleet' : 'Move to spare inventory'}</button>
              {device.is_spare && <button className="button destructive-outline" onClick={() => setRemoveTarget(device)}>Remove from ADD</button>}
            </div>
          </article>
        </div>}
        {tab === 'alerts' && <div className="device-alerts">
          <section aria-labelledby="device-alerts-needs-action">
            <h3 id="device-alerts-needs-action">Needs action <span className="tab-count">{parts.open === 'ok' ? needsAction.length : '—'}</span></h3>
            {alertList(needsAction, 'open', 'Nothing on this device needs action.')}
          </section>
          <section aria-labelledby="device-alerts-acknowledged">
            <h3 id="device-alerts-acknowledged">Acknowledged <span className="tab-count">{parts.open === 'ok' ? acknowledgedAlerts.length : '—'}</span></h3>
            {alertList(acknowledgedAlerts, 'open', 'No acknowledged alerts are active. Acknowledged alerts stay here until their condition clears.')}
          </section>
          <section aria-labelledby="device-alerts-resolved">
            <h3 id="device-alerts-resolved">Recently resolved</h3>
            {alertList(resolvedAlerts, 'resolved', 'No resolved alerts yet.')}
          </section>
        </div>}
        {tab === 'logs' && <section className="terminal-view" aria-label="Live ESP serial monitor"><header><span><i /><i /><i /></span><strong>{device.hardware_id} · live operations log</strong><button className="text-button" disabled={logsBusy} onClick={() => { setLogsBusy(true); void logRefresh.runNow().finally(() => setLogsBusy(false)) }}><Icon name="refresh" /> {logsBusy ? 'Refreshing…' : 'Refresh'}</button></header><div>{parts.logs === 'failed' && logs.length > 0 && <div className="terminal-end">The newest lines could not be loaded. Press “Refresh” to try again.</div>}{logs.map((row) => <p key={row.id} className={`log-pattern-${logLevelPattern(row.level)}`}><time dateTime={row.device_time || row.received_at} title={dateTime(row.device_time || row.received_at)}>{logTime(row.device_time || row.received_at)}</time><strong>{row.level}</strong><em>{row.subsystem}</em><span>{row.code ? `[${row.code}] ` : ''}{row.message}</span></p>)}{!logs.length && <div className="terminal-empty">{parts.logs === 'ok' ? 'No logs are stored for this device yet.' : parts.logs === 'failed' ? 'The logs could not be loaded. Press “Refresh” to try again.' : 'Loading…'}</div>}</div></section>}
        {tab === 'control' && <div className="control-stack">
          {backup
            ? <article className="control-card"><span><Icon name="users" /></span><div><h3>Selected-terminal users</h3><p>This is a backup device. It sends attendance only. Use the main device{mainDevice ? `, ${mainDevice.display_name},` : ''} for user changes, temporary admin and restarts.</p></div>{mainDevice ? <button className="button primary" onClick={() => openDevice(mainDevice.connector_id)}>Open main device</button> : <button className="button secondary" disabled>Use the main device</button>}</article>
            : <article className="control-card"><span><Icon name="users" /></span><div><h3>Selected-terminal users</h3><p>{device.firmware_family === 'hikvision' ? 'Manage employee profiles and ADD identity mappings. Biometric enrollment takes place on the terminal.' : 'Create, edit, delete, or grant a 10-minute enrollment lease. Every write requires current certification and a full snapshot.'}</p></div><button className="button primary" onClick={() => onManageUsers(device)}>Open Users workspace</button></article>}
          <article className="control-card"><span><Icon name="refresh" /></span><div><h3>Refresh terminal users</h3><p>Request two matching terminal reads. Current verified revision: {device.zkt?.identity_snapshot_revision || 'none'} · {device.zkt?.identity_snapshot_stable ? 'stable' : 'awaiting verification'}{device.zkt?.identity_snapshot_observed_at ? ` · ${relativeTime(device.zkt.identity_snapshot_observed_at)}` : ''}.</p></div><button className="button secondary" disabled={rereadBusy} aria-busy={rereadBusy} onClick={() => void refreshUsers()}>Request verified reread</button></article>
          {terminalReplacementNeeded && <article className="control-card pattern-blocked"><span><Icon name="shield" /></span><div>
            <h3>Replace terminal binding</h3>
            <p>The authenticated physical terminal reports serial <strong>{observedTerminalSerial}</strong>, while this connector remains bound to <strong>{currentBindingSerial}</strong>. User and attendance writes remain blocked until the ESP persists the replacement serial.</p>
            <label>Operational reason<input value={replacementReason} onChange={(event) => setReplacementReason(event.target.value)} /></label>
            <label>Type <strong>REPLACE {device.connector_id} {currentBindingSerial} {observedTerminalSerial}</strong><input value={replacementConfirmation} onChange={(event) => setReplacementConfirmation(event.target.value)} /></label>
            <label>Confirm administrator password<input type="password" autoComplete="current-password" value={replacementPassword} onChange={(event) => setReplacementPassword(event.target.value)} /></label>
            {refusalBox('replace')}
          </div><button className="button destructive" disabled={busy} onClick={() => void replaceTerminalBinding()}>{busy ? 'Authorizing…' : 'Replace binding'}</button></article>}
          {device.firmware_family !== 'hikvision' && <article className="control-card comm-key-card"><span><Icon name="shield" /></span><div>
            <h3>COMM Key recovery</h3>
            <p>
              {commKeyState || parts.key !== 'failed' ? <>State <strong>{commKeyState?.management_state || 'LOADING'}</strong> · applied revision {commKeyState?.applied_revision ?? '—'} · desired revision {commKeyState?.desired_revision ?? '—'}</> : emptyPart('key', '')}
              {commKeyState?.last_verified_at ? ` · verified ${relativeTime(commKeyState.last_verified_at)}` : ''}{(commKeyState || parts.key !== 'failed') && '.'}
              {commKeyState?.capabilities.recovery_staging ? ' This operation will remain staged until COMM Key-capable Zone Lite firmware connects.' : ''}
              {commKeyState && !commKeyState.enabled ? ' Management is currently disabled by the production feature gate.' : ''}
            </p>
            {commKeyState?.last_error_code && <p className="pattern-blocked">Last failure: {commKeyState.last_error_code.replaceAll('_', ' ')}</p>}
            {commKeyState?.active_operation ? <div className="comm-key-operation">
              <StatusBadge state={commKeyState.active_operation.status} />
              <span>Revision {commKeyState.active_operation.requested_revision} · {commKeyState.active_operation.mode} · expires {dateTime(commKeyState.active_operation.expires_at)}</span>
              <button className="button secondary" disabled={busy || ['RUNNING', 'ACKNOWLEDGED'].includes(commKeyState.active_operation.status)} onClick={() => void cancelCommKeyOperation()}>Cancel safely</button>
            </div> : <div className="comm-key-controls">
              <label>Recovery mode<select value={commKeyMode} onChange={(event) => setCommKeyMode(event.target.value as 'ESP_ONLY' | 'ESP_AND_TERMINAL')}>
                <option value="ESP_ONLY">ESP connector only</option>
                <option value="ESP_AND_TERMINAL" disabled={!commKeyState?.capabilities.esp_and_terminal}>ESP and certified ZKT terminal</option>
              </select></label>
              {!commKeyState?.capabilities.esp_and_terminal && <p>{commKeyState ? `Remote terminal rotation unavailable: ${(commKeyState.capabilities.esp_and_terminal_block_reason || 'CAPABILITY_NOT_AVAILABLE').replaceAll('_', ' ').toLowerCase()}.` : 'Remote terminal rotation: not known yet.'}</p>}
              <label>New COMM Key<input type="password" inputMode="numeric" autoComplete="new-password" value={newCommKey} onChange={(event) => setNewCommKey(event.target.value)} /></label>
              <label>Expected ZKT serial<input value={commKeySerial} onChange={(event) => setCommKeySerial(event.target.value.trim())} /></label>
              {!device.zkt?.serial && <p>The entered serial will be recorded as a provisional, read-only recovery expectation. Firmware must authenticate to the ZKT and prove this exact serial before applying the key.</p>}
              <label>Operational reason<input value={commKeyReason} onChange={(event) => setCommKeyReason(event.target.value)} /></label>
              <label>Type <strong>CHANGE {device.connector_id} {commKeySerial || '<serial>'}</strong><input value={commKeyConfirmation} onChange={(event) => setCommKeyConfirmation(event.target.value)} /></label>
              <label>Confirm administrator password<input type="password" autoComplete="current-password" value={commKeyPassword} onChange={(event) => setCommKeyPassword(event.target.value)} /></label>
              {refusalBox('key')}
              <button className="button destructive" disabled={busy || !commKeyState?.enabled} onClick={() => void changeCommKey()}>{commKeyState?.capabilities.recovery_staging ? 'Stage secure recovery' : 'Queue secure recovery'}</button>
            </div>}
            {commKeyState?.managed && commKeyState.reveal_enabled && <div className="comm-key-reveal">
              <h4>Break-glass reveal</h4>
              <p>Requires fresh authentication and is audited. The value hides after 15 seconds, on window blur, or when this drawer closes.</p>
              {revealedKey ? <output aria-live="assertive">COMM Key: <strong>{revealedKey.comm_key}</strong></output> : <>
                <label>Reveal reason<input value={revealReason} onChange={(event) => setRevealReason(event.target.value)} /></label>
                <label>Type <strong>REVEAL {device.connector_id}</strong><input value={revealConfirmation} onChange={(event) => setRevealConfirmation(event.target.value)} /></label>
                <label>Confirm administrator password<input type="password" autoComplete="current-password" value={revealPassword} onChange={(event) => setRevealPassword(event.target.value)} /></label>
                {refusalBox('reveal')}
                <button className="button secondary" disabled={busy} onClick={() => void revealCommKey()}>Reveal for 15 seconds</button>
              </>}
            </div>}
          </div></article>}
          {device.firmware_family !== 'hikvision' && !backup && <article className="control-card pattern-blocked"><span><Icon name="power" /></span><div><h3>Restart ZKT terminal</h3><p>Issues an authenticated protocol restart. Active enrollment leases block this operation.</p><label>Reason<input value={reason} onChange={(event) => setReason(event.target.value)} /></label><label>Confirm administrator password<input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>{refusalBox('restart')}</div><button className="button destructive" disabled={busy} onClick={() => void restart()}>{busy ? 'Queuing…' : 'Restart terminal'}</button>{offline && <p className="restart-offline-note">This ESP is offline: the restart is dropped if it does not come back within 2 minutes.</p>}</article>}
          {shownCommand && <CommandProgress command={shownCommand} onCancel={cancelCommand} />}
          {laterCommand && <CommandProgress command={laterCommand} onCancel={cancelCommand} />}
          <article className="control-card pattern-blocked remove-device-card" aria-labelledby="remove-device-card-title">
            <span><Icon name="trash" /></span>
            <div>
              <h3 id="remove-device-card-title">Remove from ADD</h3>
              <p>Use this when the board is replaced or taken away for good. ADD stops accepting it, keeps its attendance and history, and frees its terminal and MAC. You can restore it from Fleet › Removed.</p>
            </div>
            <button className="button destructive" onClick={() => setRemoveTarget(device)}>Remove from ADD</button>
          </article>
        </div>}
      </div>
      {resolveTarget && <AlertResolveDialog
        alert={resolveTarget}
        deviceName={device.display_name}
        toast={toast}
        onClose={() => setResolveTarget(null)}
        onResolved={afterOperatorAction}
      />}
      {spareConfirmOpen && <SpareConfirmDialog device={device} busy={spareBusy} refusal={refusalBox('spare')} onConfirm={() => void updateSpareState(true)} onClose={() => setSpareConfirmOpen(false)} />}
      {removeTarget && <RemoveDeviceDialog device={removeTarget} onClose={() => setRemoveTarget(null)} onRemoved={(result) => afterRemoval(removeTarget, result)} />}
      {clearErrorOpen && health?.device_error?.code && <DeviceErrorClearDialog
        connectorId={device.connector_id}
        deviceName={device.display_name}
        deviceError={health.device_error}
        toast={toast}
        onClose={() => setClearErrorOpen(false)}
        onCleared={afterOperatorAction}
      />}
    </Dialog>
  )
}
