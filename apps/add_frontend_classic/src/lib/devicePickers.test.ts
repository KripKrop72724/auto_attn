import { describe, expect, it } from 'vitest'
import type { Device } from '../types'
import { deviceOptionLabel, isSpareDevice, pickerDevices, spareDeviceCount } from './devicePickers'

const device = (connector_id: string, is_spare?: boolean) => ({ connector_id, display_name: connector_id.toUpperCase(), is_spare }) as Device

const fleet = [device('spare-a', true), device('lahore'), device('spare-b', true), device('karachi', false)]
const ids = (devices: Device[]) => devices.map((item) => item.connector_id)

describe('device pickers', () => {
  it('offers only active devices by default, in their given order', () => {
    expect(ids(pickerDevices(fleet))).toEqual(['lahore', 'karachi'])
  })

  it('lists spares after the active devices when asked for', () => {
    expect(ids(pickerDevices(fleet, { includeSpares: true }))).toEqual(['lahore', 'karachi', 'spare-a', 'spare-b'])
  })

  it('keeps an already chosen spare so the picker can still show it', () => {
    expect(ids(pickerDevices(fleet, { keepId: 'spare-b' }))).toEqual(['lahore', 'karachi', 'spare-b'])
    expect(ids(pickerDevices(fleet, { keepId: '' }))).toEqual(['lahore', 'karachi'])
    expect(ids(pickerDevices(fleet, { keepId: null }))).toEqual(['lahore', 'karachi'])
  })

  it('never changes the list it was given', () => {
    const before = ids(fleet)
    pickerDevices(fleet, { includeSpares: true })
    expect(ids(fleet)).toEqual(before)
  })

  it('counts and labels spares', () => {
    expect(spareDeviceCount(fleet)).toBe(2)
    expect(spareDeviceCount([])).toBe(0)
    expect(isSpareDevice(fleet[0])).toBe(true)
    expect(isSpareDevice(fleet[1])).toBe(false)
    expect(isSpareDevice(fleet[3])).toBe(false)
    expect(deviceOptionLabel(fleet[0])).toBe('SPARE-A (spare)')
    expect(deviceOptionLabel(fleet[1])).toBe('LAHORE')
    expect(deviceOptionLabel(fleet[2], 'Spare B · Zone 9')).toBe('Spare B · Zone 9 (spare)')
  })
})
