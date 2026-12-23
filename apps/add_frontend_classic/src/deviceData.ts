import { useSyncExternalStore } from 'react'
import type { Device } from './types'

// Fleet and drawer use the same immutable snapshots. The server capture time
// orders concurrent list/detail responses, independently of response arrival.
export class DeviceSnapshots {
  private rows = new Map<string, Device>()
  private fleetIds: string[] = []
  private list: Device[] = []
  private listeners = new Set<() => void>()
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  get = (id: string) => this.rows.get(id)
  all = () => this.list
  replaceFleet = (incoming: Device[]) => this.put(incoming, true)
  put = (incoming: Device[], replaceFleet = false) => {
    let changed = replaceFleet
    if (replaceFleet) this.fleetIds = incoming.map(row => row.connector_id)
    for (const row of incoming) {
      const prior = this.rows.get(row.connector_id)
      const revision = (value: Device) => Date.parse(value.snapshot_at || value.firmware_diagnostics_at || value.last_seen_at || '')
      if (prior && Number.isFinite(revision(prior)) && (!Number.isFinite(revision(row)) || revision(row) < revision(prior))) continue
      this.rows.set(row.connector_id, { ...prior, ...row, clock_skew_ms: Date.parse(row.snapshot_at || '') - Date.now() || 0 })
      changed = true
    }
    if (changed) this.notify()
  }
  // A removed device leaves the list and the drawer store at once, before the
  // next fleet refresh.
  remove = (id: string) => {
    const known = this.rows.delete(id)
    const listed = this.fleetIds.includes(id)
    if (listed) this.fleetIds = this.fleetIds.filter((value) => value !== id)
    if (known || listed) this.notify()
  }
  clear = () => { this.rows.clear(); this.fleetIds = []; this.notify() }
  private notify = () => {
    this.list = this.fleetIds.map(id => this.rows.get(id)!).filter(Boolean)
    this.listeners.forEach(listener => listener())
  }
}

export const deviceSnapshots = new DeviceSnapshots()
export const useDevices = () => useSyncExternalStore(deviceSnapshots.subscribe, deviceSnapshots.all)
export const useDevice = (seed: Device) => useSyncExternalStore(deviceSnapshots.subscribe, () => deviceSnapshots.get(seed.connector_id) || seed)

// Fields a list row and the detail row share. The open drawer reloads its
// heavy detail only when one of these changes for its own device, never for a
// heartbeat from another board.
export const deviceChangeKey = (device: Device | undefined) => device ? [
  device.state,
  device.connected,
  device.is_spare,
  device.firmware_version,
  device.last_error_code,
  device.active_command?.command_id,
  device.active_command?.status,
  device.health?.tier,
  device.health?.primary?.code,
  device.health?.degraded_count,
  device.health?.warning_count,
  device.terminal_link?.state,
  device.zkt?.serial,
  device.zkt?.connection_state,
  device.redundancy?.role,
  device.redundancy?.group_state,
  device.redundancy?.primary_connector_id,
  device.removed_at,
].map((value) => value ?? '').join('|') : ''
