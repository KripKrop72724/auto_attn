import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device, Overview } from './types'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})
const device = (overrides: Partial<Device>): Device => ({
  connector_id: 'connector-swat',
  hardware_id: 'e0:72:a1:00:00:01',
  zone_id: 'ZONE-SWAT-01',
  zone_name: 'ZONE-SWAT-01',
  device_id: '1',
  display_name: 'ZONE-SWAT-01',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.7.3',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: new Date().toISOString(),
  current_activity: 'Live capture',
  last_error_code: null,
  zkt: { model: 'MB460', ip_address: '192.0.2.7', serial: 'CKPG221260408', capabilities: {} } as unknown as Device['zkt'],
  ...overrides,
})
const overview = {
  total: 2, online: 2, offline: 0, open_alerts: 0, active_leases: 0,
  metrics_computed_at: '2026-12-03T05:00:00Z',
  ords_delivery: {
    backlog: 427517, pending: 140, retrying: 3, in_flight: 2, blocked_identity: 424957, quarantined: 2415,
    acknowledged: 0, acknowledged_add: 0, acknowledged_check: 0, acknowledged_firmware: 0, firmware_unverified: 0,
    membership_reverify: 0, oldest_backlog_at: '2026-11-01T05:00:00Z', last_attempt_at: null,
  },
  attendance_recovery: { delivery: { safe_retryable: 1174, identity_held: 424957, permanent_review: 2415 } },
} as unknown as Overview

let answers: Record<string, () => Response | Promise<Response>>
class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}

beforeEach(() => {
  answers = {
    '/api/v1/overview': () => json(overview),
    '/api/v1/devices': () => json({ rows: [device({}), device({ connector_id: 'connector-other', display_name: 'Branch 9', zone_id: 'ZONE-MULTAN-09' })] }),
  }
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('EventSource', EventSourceStub)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.includes('/api/v1/auth/session')) return json({ username: 'operator', csrf_token: 'csrf' })
    return answers[path]?.() ?? json({ rows: [] })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  queryClient.clear()
})

describe('Fleet before the number of devices is known', () => {
  it('shows a dash and "Loading devices…" instead of a zero', async () => {
    let release: (value: Response) => void = () => undefined
    const pending = new Promise<Response>((resolve) => { release = resolve })
    answers['/api/v1/devices'] = () => pending
    render(<App />)
    expect(await screen.findByText('Loading devices…')).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Active fleet —' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Spares —' })).toBeTruthy()
    expect(screen.queryByText(/^0 devices( ·|$)/)).toBeNull()
    expect(screen.queryByText(/0 operating locations/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Spares —' }))
    expect(document.querySelector('.spare-inventory-count strong')?.textContent).toBe('—')
    fireEvent.click(screen.getByRole('tab', { name: 'Active fleet —' }))
    release(json({ rows: [] }))
    // A system that really has no devices still says so.
    expect(await screen.findByRole('tab', { name: 'Active fleet 0 devices' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Spares 0' })).toBeTruthy()
  })

  it('keeps the dash after a failed first load', async () => {
    answers['/api/v1/devices'] = () => json({ detail: 'Device service unavailable' }, 503)
    render(<App />)
    expect(await screen.findByText('Not available · use Try again below', undefined, { timeout: 8_000 })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Active fleet —' })).toBeTruthy()
    expect(screen.queryByText(/^0 devices( ·|$)/)).toBeNull()
  })
})

describe('Fleet boxes and rows', () => {
  it('writes the small numbers with commas', async () => {
    render(<App />)
    expect(await screen.findByText('145 waiting, 3 retrying · 424,957 identity blocked · 2,415 quarantined')).toBeTruthy()
    expect(screen.getByText('waiting · 424,957 held for identity · 2,415 for review')).toBeTruthy()
  })

  it('prints the device name once and gives cut columns a mouse-over text', async () => {
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    const row = await screen.findByRole('button', { name: 'Inspect ZONE-SWAT-01' })
    expect(within(row).getAllByText(/ZONE-SWAT-01/)).toHaveLength(1)
    expect(within(row).getByText('e0:72:a1:00:00:01')).toBeTruthy()
    expect(within(row).getByTitle('MB460 · 192.0.2.7 · CKPG221260408')).toBeTruthy()
    const other = screen.getByRole('button', { name: 'Inspect Branch 9' })
    expect(within(other).getByText('ZONE-MULTAN-09 · e0:72:a1:00:00:01')).toBeTruthy()
    expect(row.querySelector('.device-activity')?.getAttribute('title')).toBe(row.querySelector('.device-activity strong')?.textContent)
  })

  it('keeps counting the whole fleet above the map while a search is typed', async () => {
    answers['/api/v1/devices'] = () => json({ rows: [device({}), device({ connector_id: 'nowhere', display_name: 'ZONE-XYZ-01', zone_id: 'ZONE-XYZ-01', zone_name: 'ZONE-XYZ-01', state: 'OFFLINE', connected: false })] })
    render(<App />)
    expect(await screen.findByRole('heading', { name: '1 operating location' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search active fleet'), { target: { value: 'swat' } })
    await waitFor(() => expect(screen.getByRole('heading', { name: '1 location shown' })).toBeTruthy())
    expect(screen.getByText('1 of 2 devices needs attention')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search active fleet'), { target: { value: 'xyz' } })
    expect(await screen.findByText('1 matching device is listed below the map.')).toBeTruthy()
  })
})
