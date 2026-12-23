import { expect, it } from 'vitest'
import type { Device } from '../types'
import { deviceMatches, deviceNameMatches } from './deviceSearch'

const machine = (name: string, friendly_name: string) => ({
  display_name: name, zone_name: name, zone_id: name, friendly_name, hardware_id: '02:16:34:a7:0f:44', firmware_version: 'zone-lite-2.8.1', firmware_family: 'zkt',
  zkt: { serial: 'TEST10009304', ip_address: '192.0.2.21', model: 'uFace800/ID' },
}) as Device
const bwp1 = machine('LF-ZONE-BWP-01', 'Bwp · Device 1')
const bwp2 = machine('LF-ZONE-BWP-02', 'Bwp · Device 2')

it.each(['bwp-02', 'bwp 02', ' BWP 02 ', 'bwp02', 'bwp2', 'bwp 2', 'Bwp · Device 2', 'lf-zone-bwp-02'])('finds one machine by its name typed as "%s"', (typed) => {
  expect([bwp1, bwp2].filter((device) => deviceNameMatches(device, typed))).toEqual([bwp2])
  expect([bwp1, bwp2].filter((device) => deviceMatches(device, typed))).toEqual([bwp2])
})

it('looks at names only in the other lists, so a short number does not list every machine', () => {
  for (const typed of ['', '10', '192', '2.8', 'uface', 'bwp 03', 'nowhere']) expect(deviceNameMatches(bwp2, typed)).toBe(false)
})

it('finds a machine on Fleet also by MAC and serial number, but not by address, model or firmware', () => {
  for (const typed of ['', '  ', '02:16:34', '021634a70f44', 'test1000', 'device 2']) expect(deviceMatches(bwp2, typed)).toBe(true)
  for (const typed of ['nowhere', '192', '2.8.1', 'uface', 'bwp 03']) expect(deviceMatches(bwp2, typed)).toBe(false)
})
