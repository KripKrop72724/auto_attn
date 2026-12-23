import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App, { healthReasonLine } from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import { FleetMap } from './features/FleetMap'
import type { Device, HealthPrimaryReason, Overview } from './types'

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const device = (overrides: Partial<Device>): Device => ({
  connector_id: 'connector-x', hardware_id: 'e0:72:a1:00:00:00', zone_id: 'ZONE-SWAT-01', zone_name: 'Swat', device_id: '1',
  display_name: 'Device', state: 'ONLINE', connected: true, firmware_version: '2.8.3', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: minutesAgo(1), current_activity: 'LIVE_CAPTURE', last_error_code: null, zkt: null,
  ...overrides,
})
const fault = (overrides: Partial<HealthPrimaryReason> = {}): HealthPrimaryReason => ({
  code: 'ESP_DURABILITY_FAULT', error_code: null, tier: 'DEGRADED', message: 'Attendance preservation needs recovery: storage FULL.',
  since: minutesAgo(90), plain_title: 'Link box cannot save attendance safely', plain_detail: 'Its memory has a problem.',
  next_step: 'Do not switch the link box off. Call IT.', ...overrides,
})
const health = (primary: HealthPrimaryReason | null) => ({
  mode: 'ENFORCED', tier: 'DEGRADED', derived_lifecycle: 'DEGRADED', last_error_code: null, primary, degraded_count: 1, warning_count: 0,
}) as Device['health']

const main = device({
  connector_id: 'connector-main', display_name: 'Peshawar 06', zone_name: 'Peshawar', state: 'OFFLINE', connected: false, last_seen_at: minutesAgo(312),
  health: health(fault()), public_status: { status: 'offline', since: minutesAgo(312), reason_code: 'no_internet' },
  redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['connector-dup'], group_state: 'OK', dup_name: false },
})
const dup = device({
  connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP', zone_name: 'Peshawar',
  public_status: { status: 'online', since: minutesAgo(600), reason_code: null },
  redundancy: { role: 'BACKUP', primary_connector_id: 'connector-main', primary_display_name: 'Peshawar 06', backup_connector_ids: [], group_state: 'OK', dup_name: true },
})
const swat = device({
  connector_id: 'connector-swat', display_name: 'Swat 01', state: 'DEGRADED', health: health(fault()),
  public_status: { status: 'online', since: minutesAgo(600), reason_code: null },
})
const mirpur = device({
  connector_id: 'connector-mirpur', display_name: 'Mirpur 01', zone_name: 'Mirpur', firmware_family: 'hikvision',
  public_status: { status: 'offline', since: minutesAgo(180), reason_code: 'attendance_off' },
})
const overview: Overview = { total: 3, online: 2, offline: 1, open_alerts: 0, active_leases: 0, backups_total: 1, backups_online: 1, sites_on_backup: 1 }
let fleet: Device[] = []

class EventSourceStub {
  onopen = null
  onmessage = null
  onerror = null
  addEventListener() {}
  close() {}
}

beforeEach(() => {
  fleet = [main, dup, swat, mirpur]
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('EventSource', EventSourceStub)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.includes('/api/v1/auth/session')) return json({ username: 'operator', csrf_token: 'csrf' })
    if (path === '/api/v1/overview') return json(overview)
    if (path === '/api/v1/devices') return json({ rows: fleet })
    return json({ rows: [] })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  queryClient.clear()
})

const openList = async () => {
  render(<App />)
  fireEvent.click(await screen.findByRole('button', { name: 'List' }))
}
const row = async (name: string) => (await screen.findByRole('button', { name: `Inspect ${name}` })).closest('article') as HTMLElement
const lineOf = (card: HTMLElement) => card.querySelector('.device-health-line') as HTMLElement

// The time stands in one piece: a line never ends between a number and its unit (\u00a0).
describe('the reason under a device in the Fleet list', () => {
  it('says why an offline device is offline and for how long, with the old fault under the mouse', async () => {
    await openList()
    const line = lineOf(await row('Peshawar 06'))
    expect(line.textContent).toBe('No internet. The device may be switched off, or the internet at this place is not working · 5\u00a0h\u00a012\u00a0min')
    expect(line.className).toContain('pattern-blocked')
    expect(line.title.split('\n')).toEqual([
      'ESP cannot save attendance safely', 'Its memory has a problem.', 'Do not switch the ESP off. Call IT.',
      'ESP_DURABILITY_FAULT: Attendance preservation needs recovery: storage FULL.',
    ])
    expect(lineOf(await row('Peshawar 06-DUP'))).toBeNull()
  })

  it('writes other faults in plain words', async () => {
    await openList()
    const line = lineOf(await row('Swat 01'))
    expect(line.textContent).toBe('Degraded: ESP cannot save attendance safely · 1\u00a0h\u00a030\u00a0min')
    expect(line.className).toContain('pattern-waiting')
  })

  it('says that the attendance of a connected machine is not switched on yet', async () => {
    await openList()
    expect(lineOf(await row('Mirpur 01')).textContent)
      .toBe('Attendance not switched on yet. The machine is connected, but its attendance is not taken in yet · 3\u00a0h')
  })

  it('shows the number of the status page in the first box, a backup counting for its place', async () => {
    render(<App />)
    const detail = await screen.findByText(/on status page/)
    expect(detail.textContent).toBe('2 of 3 online · 2 on status page · 1 backup, 1 online')
    expect(within(detail.closest('.metric-card') as HTMLElement).getByText('Fleet availability')).toBeTruthy()
    expect((detail.closest('.metric-card') as HTMLElement).title)
      .toBe('Fleet counts devices whose ESP works. The status page counts devices whose attendance reaches ADD.')
  })

  it('leaves the number out while the server sends no answer of the status page', async () => {
    fleet = [device({ connector_id: 'connector-swat', display_name: 'Swat 01' })]
    render(<App />)
    expect(await screen.findByText('2 of 3 online · 1 backup, 1 online')).toBeTruthy()
  })
})

describe('plain reason words elsewhere', () => {
  it('takes away the full stop before the time and keeps it without a time', () => {
    const reason = { code: 'X', tier: 'WARNING', message: 'Something stopped.', since: minutesAgo(37) }
    expect(healthReasonLine(reason)).toBe('Warning: Something stopped · 37\u00a0min')
    expect(healthReasonLine({ ...reason, since: null })).toBe('Warning: Something stopped.')
  })

  it('puts the reason on the map card', () => {
    render(<FleetMap devices={[main]} loading={false} onInspect={vi.fn()} onManageUsers={vi.fn()} formatRelativeTime={() => 'earlier'} />)
    fireEvent.click(screen.getAllByRole('button', { name: /Peshawar/ })[0])
    const card = screen.getByRole('button', { name: 'Inspect Peshawar 06' })
    expect(card.textContent).toContain('Awaiting terminal · No internet')
    expect(card.textContent).not.toContain('Live capture')
  })
})
