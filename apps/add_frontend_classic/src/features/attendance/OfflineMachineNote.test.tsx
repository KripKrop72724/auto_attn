import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dateTime } from '../../App'
import type { Device } from '../../types'
import { AttendanceView } from '../Attendance'

const since = '2026-12-01T08:42:30Z'
const offline = { status: 'offline', since, reason_code: 'no_internet' }
const online = { status: 'online', since, reason_code: null }
const device = (connector_id: string, display_name: string, overrides: Partial<Device> = {}) => ({
  connector_id, hardware_id: `hw-${connector_id}`, zone_id: display_name, zone_name: display_name, device_id: connector_id, display_name,
  state: 'ONLINE', connected: true, firmware_version: '2.8.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: since, current_activity: null, last_error_code: null, zkt: { serial: `SN-${connector_id}` }, ...overrides,
}) as Device
const pair = (mainStatus: Device['public_status'], backupStatus: Device['public_status']) => [
  device('main', 'ZONE-LAHORE-01', { public_status: mainStatus, redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['dup'], group_state: 'OK', dup_name: false } }),
  device('dup', 'ZONE-LAHORE-01-DUP', { public_status: backupStatus, redundancy: { role: 'BACKUP', primary_connector_id: 'main', primary_display_name: 'ZONE-LAHORE-01', backup_connector_ids: [], group_state: 'OK', dup_name: true } }),
]

const emptyList = async (devices: Device[], search: string) => {
  window.history.replaceState(null, '', `/attendance?${search}`)
  render(<AttendanceView devices={devices} revision={0} realtimeState="live" realtimeLastSyncAt={null} />)
  const heading = await screen.findByText('No punches match these filters')
  return [...(heading.closest('.empty-state') as HTMLElement).querySelectorAll(':scope > p')].map((line) => line.textContent)
}

beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ enabled: true, rows: [], next_cursor: null, count: 0, capped: false }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the empty list of a machine that is offline', () => {
  it('says that the chosen machine is offline and since when, before the sentence of today', async () => {
    expect(await emptyList([device('one', 'ZONE-SWAT-01', { public_status: offline })], 'dev=one&range=today')).toEqual([
      `ZONE-SWAT-01 is offline since ${dateTime(since)}, so ADD has no newer punches from it yet.`,
      'Remove a filter to see more punches.',
    ])
  })

  it('names several machines, at most three of them', async () => {
    const five = ['1', '2', '3', '4', '5'].map((id) => device(id, `ZONE-SWAT-0${id}`, { public_status: offline }))
    const lines = await emptyList(five, `${five.map((row) => `dev=${row.connector_id}`).join('&')}&range=today`)
    expect(lines[0]).toBe('ZONE-SWAT-01, ZONE-SWAT-02, ZONE-SWAT-03 and 2 more are offline, so ADD has no newer punches from them yet.')
  })

  it('takes the start time from the boards in use, not from a backup that was never set up', async () => {
    const lines = await emptyList(pair(offline, { status: 'offline', since: '2026-12-20T05:00:00Z', reason_code: 'not_set_up' }), 'dev=main&range=today')
    expect(lines[0]).toBe(`ZONE-LAHORE-01 is offline since ${dateTime(since)}, so ADD has no newer punches from it yet.`)
  })

  it.each([
    ['its backup is online', pair(offline, online), 'dev=main&range=today'],
    ['it is a backup whose main device is online', pair(online, offline), 'dev=dup&range=today'],
    ['the time range ended before it went offline', [device('one', 'ZONE-SWAT-01', { public_status: offline })], 'dev=one&from=2026-11-01T00:00&to=2026-11-02T00:00'],
    ['the server sends no answer of the status page', [device('one', 'ZONE-SWAT-01')], 'dev=one&range=today'],
    ['the machine is not chosen', [device('one', 'ZONE-SWAT-01', { public_status: offline })], 'range=today'],
  ])('stays silent when %s', async (_name, devices, search) => {
    const lines = await emptyList(devices, search)
    expect(lines).toEqual(['Remove a filter to see more punches.'])
  })

  it('uses the sentence of the status page for a machine that is not in use yet', async () => {
    const lines = await emptyList([
      device('one', 'ZONE-SWAT-01', { public_status: { status: 'offline', since, reason_code: 'attendance_off' } }),
      device('two', 'ZONE-SWAT-02', { public_status: { status: 'offline', since, reason_code: 'not_set_up' } }),
    ], 'dev=one&dev=two&range=today')
    expect(lines.slice(0, 2)).toEqual([
      'ZONE-SWAT-01: The machine is connected, but its attendance is not taken in yet.',
      'ZONE-SWAT-02: No attendance machine has been linked to this device yet.',
    ])
  })
})
