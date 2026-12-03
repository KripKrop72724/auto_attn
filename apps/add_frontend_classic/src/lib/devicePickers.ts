import type { Device } from '../types'

// Device pickers offer the active fleet. Spare devices are reserve inventory:
// they are hidden from picker options unless the operator asks for them, and
// then they come last and are marked as spares. Lookups (names for old
// punches, filter chips, selected-device details) must keep using the full
// device list so records from a device that is now a spare are still named.

export const isSpareDevice = (device: Pick<Device, 'is_spare'>) => device.is_spare === true

/** How many of these devices are spares. */
export const spareDeviceCount = (devices: readonly Device[]) => devices.filter(isSpareDevice).length

export type PickerDeviceOptions = {
  /** Also list spare devices (after the active ones). */
  includeSpares?: boolean
  /** A device that is already chosen stays listed even when it is a spare, so the picker can still show it. */
  keepId?: string | null
}

/** Devices to offer in a picker: active devices first in their given order, then spares only when asked for (or already chosen). */
export function pickerDevices(devices: readonly Device[], { includeSpares = false, keepId }: PickerDeviceOptions = {}): Device[] {
  const active: Device[] = []
  const spares: Device[] = []
  for (const device of devices) {
    if (!isSpareDevice(device)) active.push(device)
    else if (includeSpares || (keepId && device.connector_id === keepId)) spares.push(device)
  }
  return [...active, ...spares]
}

/** Text for a <select> option: spares are marked "(spare)". */
export function deviceOptionLabel(device: Device, label: string = device.display_name) {
  return isSpareDevice(device) ? `${label} (spare)` : label
}
