import { describe, expect, it } from 'vitest'
import type { Device } from '../types'
import { isRemovedDevice, liveDevices } from './opsFleet'

const device = (connector_id: string, extra: Record<string, unknown> = {}) => ({ connector_id, display_name: connector_id, ...extra }) as unknown as Device
const fleet = [
  device('lahore'),
  device('spare', { is_spare: true }),
  device('removed', { removed_at: '2026-11-27T10:00:00Z' }),
  device('karachi', { removed_at: null }),
]
const ids = (devices: Device[]) => devices.map((item) => item.connector_id)

describe('live fleet', () => {
  it('leaves out spare and removed devices', () => {
    expect(ids(liveDevices(fleet))).toEqual(['lahore', 'karachi'])
    expect(isRemovedDevice(fleet[2])).toBe(true)
    expect(isRemovedDevice(fleet[3])).toBe(false)
  })

  it('keeps a device that is already chosen', () => {
    expect(ids(liveDevices(fleet, 'spare'))).toEqual(['lahore', 'karachi', 'spare'])
    expect(ids(liveDevices(fleet, 'removed'))).toEqual(['lahore', 'removed', 'karachi'])
  })
})
