import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device, Overview } from './types'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const device = (overrides: Partial<Device>): Device => ({
  connector_id: 'connector-x',
  hardware_id: 'e0:72:a1:00:00:00',
  zone_id: 'ZONE-ISLAMABAD-01',
  zone_name: 'Islamabad',
  device_id: '1',
  display_name: 'Device',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.7.3',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: minutesAgo(1),
  current_activity: 'Live capture',
  last_error_code: null,
  zkt: null,
  ...overrides,
})

// The main device is offline, so its backup carries the site.
const main = device({
  connector_id: 'connector-main', display_name: 'Peshawar 06', zone_id: 'ZONE-PESHAWAR-06', zone_name: 'Peshawar',
  state: 'OFFLINE', connected: false, last_seen_at: minutesAgo(40),
  redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['connector-dup'], group_state: 'OK', dup_name: false },
})
const dup = device({
  connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP', zone_id: 'ZONE-PESHAWAR-06-DUP', zone_name: 'Peshawar',
  hardware_id: 'e0:72:a1:00:00:02', last_seen_at: minutesAgo(1),
  redundancy: { role: 'BACKUP', primary_connector_id: 'connector-main', primary_display_name: 'Peshawar 06', backup_connector_ids: [], group_state: 'OK', dup_name: true },
})
const swat = device({ connector_id: 'connector-swat', display_name: 'Swat 01', zone_id: 'ZONE-SWAT-01', zone_name: 'Swat', last_seen_at: minutesAgo(2) })

const overview: Overview = {
  total: 2, online: 1, offline: 1, open_alerts: 0, active_leases: 0,
  backups_total: 1, backups_online: 1, sites_on_backup: 1,
}

let fleet: Device[] = []
let fleetStatus = 200
let overviewStatus = 200
let liveCounts: Overview | null = null

const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input)
  if (path.includes('/api/v1/auth/session')) return json({ username: 'StateHealthAdmin', csrf_token: 'csrf' })
  if (path.includes('/api/v1/auth/login')) return json({ username: 'StateHealthAdmin', csrf_token: 'csrf-2' })
  if (path === '/api/v1/overview?sections=fleet') return liveCounts ? json(liveCounts) : json({ detail: 'Live counts unavailable' }, 503)
  if (path === '/api/v1/overview') return overviewStatus === 200 ? json(overview) : json({ detail: 'Overview service unavailable' }, overviewStatus)
  if (path === '/api/v1/devices') return fleetStatus === 200 ? json({ rows: fleet }) : json({ detail: 'Device service unavailable' }, fleetStatus)
  if (path.endsWith('/removal-preview')) {
    const id = path.split('/').at(-2)
    const row = fleet.find((item) => item.connector_id === id)
    return json({ confirmation_phrase: row?.display_name, connected: row?.connected, will_cancel: {} })
  }
  if (path.endsWith('/remove') && init?.method === 'POST') {
    const id = path.split('/').at(-2)
    fleet = fleet.filter((item) => item.connector_id !== id)
    return json({ device: null, promoted: null, cancelled: {}, cleared_quarantine: [] })
  }
  const detail = path.match(/^\/api\/v1\/devices\/([^/?]+)$/)?.[1]
  if (detail) {
    const row = fleet.find((item) => item.connector_id === detail)
    return row ? json(row) : json({ detail: 'Not found' }, 404)
  }
  if (path.endsWith('/comm-key')) return json({ enabled: false, capabilities: {}, active_operation: null })
  return json({ rows: [] })
})

class EventSourceStub {
  static latest: EventSourceStub | null = null
  static CLOSED = 2
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  onerror: (() => void) | null = null
  listeners = new Map<string, Array<() => void>>()
  constructor() { EventSourceStub.latest = this }
  addEventListener(name: string, listener: () => void) { this.listeners.set(name, [...(this.listeners.get(name) || []), listener]) }
  close() {}
  emit(name: string) { this.listeners.get(name)?.forEach((listener) => listener()) }
}

const showList = async () => {
  await screen.findByRole('heading', { name: 'Fleet', level: 1 })
  fireEvent.click(await screen.findByRole('button', { name: 'List' }))
  await screen.findByRole('button', { name: 'Inspect Swat 01' })
}

beforeEach(() => {
  fleet = [main, dup, swat]
  fleetStatus = 200
  overviewStatus = 200
  liveCounts = null
  fetchMock.mockClear()
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', EventSourceStub)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  queryClient.clear()
  EventSourceStub.latest = null
})

describe('Fleet backups (-DUP)', () => {
  it('keeps each backup directly after its main device and reports the site as running on backup', async () => {
    render(<App />)
    await showList()
    expect(screen.getByRole('tab', { name: /Active fleet 2 devices · 1 backup/ })).toBeTruthy()
    // Newest contact first would put the backup before its main device.
    const order = screen.getAllByRole('button', { name: /^Inspect / }).map((button) => button.getAttribute('aria-label'))
    // The pair sits where its main device sorts (40 min ago), backup right after.
    expect(order).toEqual(['Inspect Swat 01', 'Inspect Peshawar 06', 'Inspect Peshawar 06-DUP'])
    fireEvent.change(screen.getByLabelText('Sort fleet'), { target: { value: 'name' } })
    const byName = screen.getAllByRole('button', { name: /^Inspect / }).map((button) => button.getAttribute('aria-label'))
    expect(byName.indexOf('Inspect Peshawar 06-DUP')).toBe(byName.indexOf('Inspect Peshawar 06') + 1)

    const mainCard = screen.getByRole('button', { name: 'Inspect Peshawar 06' }).closest('article') as HTMLElement
    expect(within(mainCard).getByText('Backup: Peshawar 06-DUP · Online')).toBeTruthy()
    expect(within(mainCard).getByText('Running on backup')).toBeTruthy()
    expect(mainCard.className).toContain('pattern-waiting')
    expect(mainCard.className).not.toContain('pattern-blocked')
    const dupCard = screen.getByRole('button', { name: 'Inspect Peshawar 06-DUP' }).closest('article') as HTMLElement
    expect(within(dupCard).getByText('Backup')).toBeTruthy()
    expect(within(dupCard).queryByRole('button', { name: /Manage users/ })).toBeNull()

    expect(screen.getByText(/1 of 2 online · 1 backup, 1 online/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Sites running on backup: 1/ })).toBeTruthy()
  })
})

describe('Fleet loading and errors', () => {
  it('shows an error with a retry instead of fake zeros or an empty fleet', async () => {
    fleetStatus = 503
    overviewStatus = 503
    render(<App />)
    // The client retries twice before giving up.
    expect(await screen.findByText('Could not load devices', undefined, { timeout: 8_000 })).toBeTruthy()
    expect(screen.queryByText('Waiting for the first device')).toBeNull()
    expect(screen.queryByText('Network healthy')).toBeNull()
    const availability = screen.getByText('Fleet availability').closest('.metric-card') as HTMLElement
    expect(within(availability).getByText('—')).toBeTruthy()
    expect(within(availability).getByText(/Metrics unavailable/)).toBeTruthy()
    expect(screen.queryByText('0%')).toBeNull()

    fleetStatus = 200
    overviewStatus = 200
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: /Fleet availability: 50%/ }, { timeout: 8_000 })).toBeTruthy()
    expect(screen.queryByText('Could not load devices')).toBeNull()
  })

  it('shows a dash, not zero, while the overview is still loading', async () => {
    let release: (value: Response) => void = () => undefined
    const pending = new Promise<Response>((resolve) => { release = resolve })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/v1/overview' ? pending : fetchMock(input, init)))
    render(<App />)
    expect(await screen.findByText('Fleet availability')).toBeTruthy()
    expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0)
    expect(screen.queryByText('0%')).toBeNull()
    release(json(overview))
    expect(await screen.findByText('50%')).toBeTruthy()
  })
})

describe('Device drawer routing', () => {
  it('closes by stepping back to the fleet entry, so one Back then leaves the fleet', async () => {
    render(<App />)
    await showList()
    const fleetIndex = (window.history.state as { idx?: number } | null)?.idx
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Swat 01' }))
    expect(await screen.findByRole('dialog', { name: 'Swat 01' })).toBeTruthy()
    expect(window.location.pathname).toBe('/fleet/connector-swat')
    expect((window.history.state as { idx?: number }).idx).toBe((fleetIndex ?? 0) + 1)
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Swat 01' })).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
    // Back to the original /fleet entry: no second /fleet entry was added and
    // the drawer entry is now ahead of us, so Back cannot reopen it.
    expect((window.history.state as { idx?: number }).idx).toBe(fleetIndex)
  })

  it('closes a deep-linked drawer with replace navigation', async () => {
    window.history.replaceState({}, '', '/fleet/connector-swat')
    render(<App />)
    expect(await screen.findByRole('dialog', { name: 'Swat 01' })).toBeTruthy()
    const before = window.history.length
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Swat 01' })).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(window.location.pathname).toBe('/fleet')
    expect(window.history.length).toBe(before)
  })

  it('explains a deep link to a device ADD does not have', async () => {
    window.history.replaceState({}, '', '/fleet/connector-missing')
    render(<App />)
    expect(await screen.findByText('ADD has no device at that link. It may have been removed.')).toBeTruthy()
    await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  const signInAgain = async () => {
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'StateHealthAdmin' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'test-only-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  }

  it('keeps a deep-linked drawer when the session expires (classic-integration-4)', async () => {
    window.history.replaceState({}, '', '/fleet/connector-swat')
    render(<App />)
    expect(await screen.findByRole('dialog', { name: 'Swat 01' })).toBeTruthy()
    act(() => { window.dispatchEvent(new Event('add:session-expired')) })
    await screen.findByLabelText('Username')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(window.location.pathname).toBe('/fleet/connector-swat')
    await signInAgain()
    expect(await screen.findByRole('dialog', { name: 'Swat 01' })).toBeTruthy()
    expect(window.location.pathname).toBe('/fleet/connector-swat')
    expect(screen.queryByText('ADD has no device at that link. It may have been removed.')).toBeNull()
    expect(screen.queryByText('This device was removed from ADD.')).toBeNull()
  })

  it('does not call an open device removed after sign out and sign in (classic-integration-4)', async () => {
    window.history.replaceState({}, '', '/fleet/connector-swat')
    render(<App />)
    expect(await screen.findByRole('dialog', { name: 'Swat 01' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await screen.findByLabelText('Username')
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(window.location.pathname).toBe('/fleet/connector-swat')
    await signInAgain()
    expect(await screen.findByRole('dialog', { name: 'Swat 01' })).toBeTruthy()
    expect(screen.queryByText('This device was removed from ADD.')).toBeNull()
    expect(screen.queryByText('ADD has no device at that link. It may have been removed.')).toBeNull()
  })

  it('removes a device: the row leaves the list, the drawer closes and the fleet refreshes', async () => {
    render(<App />)
    await showList()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Swat 01' }))
    const drawer = await screen.findByRole('dialog', { name: 'Swat 01' })
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Controls' }))
    const card = within(drawer).getByRole('heading', { name: 'Remove from ADD' }).closest('article') as HTMLElement
    fireEvent.click(within(card).getByRole('button', { name: 'Remove from ADD' }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove Swat 01 from ADD?' })
    await within(dialog).findByText('ADD stops accepting this board.')
    fireEvent.change(within(dialog).getByLabelText(/Type the device name to confirm/), { target: { value: 'Swat 01' } })
    fireEvent.change(within(dialog).getByLabelText('Why are you removing it?'), { target: { value: 'Board replaced' } })
    const listReads = fetchMock.mock.calls.filter(([input]) => String(input) === '/api/v1/devices').length
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove from ADD' }))
    expect(await screen.findByText('Swat 01 was removed from ADD.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(window.location.pathname).toBe('/fleet')
    expect(screen.queryByRole('button', { name: 'Inspect Swat 01' })).toBeNull()
    await waitFor(() => expect(fetchMock.mock.calls.filter(([input]) => String(input) === '/api/v1/devices').length).toBeGreaterThan(listReads))
    expect(screen.queryByText('This device was removed from ADD.')).toBeNull()
  })

  it('closes the drawer when a refresh no longer contains its device', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(<App />)
    await showList()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Swat 01' }))
    expect(await screen.findByRole('dialog', { name: 'Swat 01' })).toBeTruthy()
    const stream = await waitFor(() => EventSourceStub.latest as EventSourceStub)
    fleet = [main, dup]
    act(() => stream.emit('device'))
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(await screen.findByText('This device was removed from ADD.')).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(window.location.pathname).toBe('/fleet')
  })

  it('does not reload the open drawer for heartbeats from other devices', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(<App />)
    await showList()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Swat 01' }))
    await screen.findByRole('dialog', { name: 'Swat 01' })
    const detailReads = () => fetchMock.mock.calls.filter(([input]) => String(input) === '/api/v1/devices/connector-swat').length
    await waitFor(() => expect(detailReads()).toBeGreaterThan(0))
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    const baseline = detailReads()
    const stream = await waitFor(() => EventSourceStub.latest as EventSourceStub)
    for (let index = 0; index < 20; index += 1) {
      fleet = [main, { ...dup, last_seen_at: new Date().toISOString() }, swat]
      act(() => { stream.emit('heartbeat'); stream.emit('log') })
      await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
    expect(detailReads()).toBe(baseline)
  })

  it('reloads the open drawer for command and alert events, at most once per interval', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    render(<App />)
    await showList()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Swat 01' }))
    await screen.findByRole('dialog', { name: 'Swat 01' })
    const detailReads = () => fetchMock.mock.calls.filter(([input]) => String(input) === '/api/v1/devices/connector-swat').length
    await waitFor(() => expect(detailReads()).toBeGreaterThan(0))
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    const baseline = detailReads()
    const stream = await waitFor(() => EventSourceStub.latest as EventSourceStub)
    // A restart moves through QUEUED -> SENT -> DONE: the drawer must follow it.
    act(() => stream.emit('command_update'))
    await act(async () => { await vi.advanceTimersByTimeAsync(5_500) })
    expect(detailReads()).toBe(baseline + 1)
    // A burst of command and alert events is coalesced, not one reload each.
    for (let index = 0; index < 10; index += 1) {
      act(() => { stream.emit('command_update'); stream.emit('alert'); stream.emit('heartbeat') })
      await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
    expect(detailReads()).toBeGreaterThan(baseline + 1)
    expect(detailReads()).toBeLessThanOrEqual(baseline + 3)
  })
})
