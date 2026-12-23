import { humanizeStatus, isOnlineState, normalizedStatus } from '../status'
import type { Device, RedundancyGroupState } from '../types'

// Main/backup (-DUP) pairs. The server decides the roles; these helpers only
// read the device payload, so an older backend without the field shows every
// device as standalone.

export const redundancyRole = (device: Device) => device.redundancy?.role || 'STANDALONE'
export const isBackup = (device: Device) => redundancyRole(device) === 'BACKUP'
export const isPrimary = (device: Device) => redundancyRole(device) === 'PRIMARY'

/** Online in the sense the fleet uses: the ESP is delivering attendance. */
export const isDeviceOnline = (device: Device) => isOnlineState(device.state)

/** The ESP is talking to ADD now, also when ADD reports a problem with it (Degraded, Quarantined). */
export const isDeviceConnected = (device: Device) => isDeviceOnline(device)
  || (Boolean(device.connected) && !['OFFLINE', 'ONBOARDING'].includes(normalizedStatus(device.state).toUpperCase()))

/** The word for a board named on another device's card: the same word its own badge shows. */
export const stateWord = (device: Device) => isDeviceOnline(device) ? 'Online' : humanizeStatus(device.state)

/** The main device of a backup, when the server could resolve one. */
export const primaryIdOf = (device: Device) =>
  isBackup(device) ? device.redundancy?.primary_connector_id || null : null

export function primaryOf(device: Device, devices: readonly Device[]) {
  const id = primaryIdOf(device)
  return id ? devices.find((row) => row.connector_id === id) || null : null
}

/** Backups linked to a main device, in server order; ids not in the list are skipped. */
export function backupsOf(device: Device, devices: readonly Device[]) {
  const ids = new Set(device.redundancy?.backup_connector_ids || [])
  for (const row of devices) {
    if (row.connector_id !== device.connector_id && primaryIdOf(row) === device.connector_id) ids.add(row.connector_id)
  }
  ids.delete(device.connector_id)
  return devices.filter((row) => ids.has(row.connector_id) && isBackup(row))
}

/** Main device and its backups; a standalone device is a group of one. */
export function groupFor(device: Device, devices: readonly Device[]) {
  const main = isBackup(device) ? primaryOf(device, devices) : device
  if (!main) return { main: null, backups: [device] }
  return { main, backups: backupsOf(main, devices) }
}

/** The main device is down, but one of its backups is still sending attendance. */
export function runningOnBackup(device: Device, devices: readonly Device[]) {
  if (isBackup(device) || isDeviceConnected(device)) return false
  return backupsOf(device, devices).some(isDeviceOnline)
}

/** The map's colour rule: the main device has a problem, but a backup is online, so it is a warning and not an outage. */
export const coveredByBackup = (device: Device, devices: readonly Device[]) =>
  !isBackup(device) && !isDeviceOnline(device) && backupsOf(device, devices).some(isDeviceOnline)

/**
 * Keeps each backup directly after its main device, whatever the sort order.
 * Backups whose main device is not in `rows` keep their own position.
 */
export function orderWithBackups(rows: readonly Device[]) {
  const shownIds = new Set(rows.map((row) => row.connector_id))
  const attached = new Map<string, Device[]>()
  for (const row of rows) {
    const main = primaryIdOf(row)
    if (main && shownIds.has(main) && main !== row.connector_id) {
      attached.set(main, [...(attached.get(main) || []), row])
    }
  }
  const placed = new Set<string>()
  const output: Device[] = []
  for (const row of rows) {
    if (placed.has(row.connector_id)) continue
    const main = primaryIdOf(row)
    if (main && shownIds.has(main) && main !== row.connector_id) continue
    output.push(row)
    placed.add(row.connector_id)
    for (const backup of attached.get(row.connector_id) || []) {
      if (placed.has(backup.connector_id)) continue
      output.push(backup)
      placed.add(backup.connector_id)
    }
  }
  return output
}

/** Device counts the way the fleet reports them: backups are not devices. */
export function countDevicesAndBackups(devices: readonly Device[]) {
  const backups = devices.filter(isBackup).length
  return { devices: devices.length - backups, backups }
}

export const devicesAndBackupsLabel = (devices: number, backups: number) =>
  `${devices} device${devices === 1 ? '' : 's'}${backups ? ` · ${backups} backup${backups === 1 ? '' : 's'}` : ''}`

/** Plain words for a pairing the server could not complete. Null when it is fine. */
export function groupProblem(state: RedundancyGroupState | undefined | null): string | null {
  switch (state) {
    case 'NO_PRIMARY':
    case 'AMBIGUOUS_PRIMARY':
      return "Named as a backup, but ADD can't find its main device."
    case 'SERIAL_DIFFERS':
      return 'This backup reads a different terminal from its main device. A backup must be wired to the same terminal.'
    case 'UNSUPPORTED_FAMILY':
      return 'Backups work only with ZKT terminals. This board stays a separate device.'
    case 'NAME_MISMATCH':
      return 'The name of the backup does not end in -DUP. This is only a name: the pair works as normal and nothing needs to be done.'
    default:
      return null
  }
}

/** True while the main device has been offline longer than `minutes`. */
export function offlineLongerThan(device: Device | null, minutes: number, now = Date.now()) {
  if (!device || isDeviceOnline(device)) return false
  const seen = device.last_seen_at ? Date.parse(device.last_seen_at) : NaN
  return !Number.isFinite(seen) || now - seen > minutes * 60_000
}
