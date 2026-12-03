import { describe, expect, it } from 'vitest'
import type { Device, DeviceRedundancy } from '../types'
import {
  backupsOf, countDevicesAndBackups, devicesAndBackupsLabel, groupFor, groupProblem, isBackup, offlineLongerThan,
  orderWithBackups, primaryOf, runningOnBackup,
} from './redundancy'

const pair = (role: DeviceRedundancy['role'], extra: Partial<DeviceRedundancy> = {}): DeviceRedundancy => ({
  role, primary_connector_id: null, primary_display_name: null, backup_connector_ids: [], group_state: 'OK', dup_name: false, ...extra,
})
const row = (id: string, overrides: Partial<Device> = {}) => ({
  connector_id: id, display_name: id, state: 'ONLINE', last_seen_at: '2026-12-03T05:00:00Z', ...overrides,
}) as Device

const main = row('main', { state: 'OFFLINE', redundancy: pair('PRIMARY', { backup_connector_ids: ['dup'] }) })
const dup = row('dup', { redundancy: pair('BACKUP', { primary_connector_id: 'main' }) })
const other = row('other')

describe('redundancy helpers', () => {
  it('reads roles and links from the payload, and treats older payloads as standalone', () => {
    expect(isBackup(dup)).toBe(true)
    expect(isBackup(other)).toBe(false)
    expect(primaryOf(dup, [main, dup])).toBe(main)
    expect(backupsOf(main, [main, dup, other])).toEqual([dup])
    expect(groupFor(dup, [main, dup])).toEqual({ main, backups: [dup] })
    expect(runningOnBackup(main, [main, dup])).toBe(true)
    expect(runningOnBackup(main, [main, { ...dup, state: 'OFFLINE' }])).toBe(false)
    expect(runningOnBackup(other, [other])).toBe(false)
  })

  it('places each backup directly after its main device in any order', () => {
    expect(orderWithBackups([dup, other, main]).map((item) => item.connector_id)).toEqual(['other', 'main', 'dup'])
    expect(orderWithBackups([main, other, dup]).map((item) => item.connector_id)).toEqual(['main', 'dup', 'other'])
    // A backup whose main device is filtered out keeps its own place.
    expect(orderWithBackups([dup, other]).map((item) => item.connector_id)).toEqual(['dup', 'other'])
  })

  it('counts backups apart from devices and explains broken pairs', () => {
    expect(countDevicesAndBackups([main, dup, other])).toEqual({ devices: 2, backups: 1 })
    expect(devicesAndBackupsLabel(2, 1)).toBe('2 devices · 1 backup')
    expect(devicesAndBackupsLabel(1, 0)).toBe('1 device')
    expect(groupProblem('NO_PRIMARY')).toMatch(/can't find its main device/)
    expect(groupProblem('OK')).toBeNull()
    expect(offlineLongerThan(main, 10, Date.parse('2026-12-03T05:11:00Z'))).toBe(true)
    expect(offlineLongerThan(main, 10, Date.parse('2026-12-03T05:05:00Z'))).toBe(false)
  })
})
