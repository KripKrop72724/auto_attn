import type { Device } from '../types'
import { pickerDevices } from './devicePickers'

// Older payloads have no removed_at; newer ones mark a removed connector with
// it. Declared here because src/types.ts is shared with other screens.
type MaybeRemoved = { removed_at?: string | null }

/** A connector the server marked as removed (it no longer belongs to the fleet). */
export const isRemovedDevice = (device: Device) => Boolean((device as Device & MaybeRemoved).removed_at)

/**
 * The live fleet for pickers, bulk selections and fleet counts: no spare and
 * no removed devices. A device that is already chosen (`keepId`) stays listed
 * so the picker can still show it.
 */
export function liveDevices(devices: readonly Device[], keepId?: string | null): Device[] {
  return pickerDevices(
    devices.filter((device) => !isRemovedDevice(device) || (Boolean(keepId) && device.connector_id === keepId)),
    { keepId },
  )
}
