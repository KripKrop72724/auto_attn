import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App, { StatusBadge } from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device, Overview } from './types'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})

const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()

const device = (name: string, overrides: Partial<Device> = {}): Device => ({
  connector_id: `id-${name}`,
  hardware_id: `mac-${name}`,
  zone_id: 'ZONE-ISLAMABAD-01',
  zone_name: 'Islamabad',
  device_id: '1',
  display_name: name,
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.8.2',
  ota_capable: true,
  ota_state: 'OTA_READY',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: secondsAgo(5),
  current_activity: 'LIVE_CAPTURE',
  last_error_code: null,
  zkt: null,
  ...overrides,
})

const offline: Partial<Device> = { state: 'OFFLINE', connected: false, last_seen_at: secondsAgo(4000) }
const linkDown = { state: 'DISCONNECTED', raw_state: 'RETRY_WAIT', since: secondsAgo(600), reason: 'RETRY_WAIT', message: 'No answer.' }

let fleet: Device[] = []
let overview: Overview
let devicesAnswer: (() => Promise<Response>) | null = null

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input)
  if (path.includes('/api/v1/auth/session')) return json({ username: 'operator', csrf_token: 'csrf' })
  if (path.startsWith('/api/v1/overview')) return json(overview)
  if (path === '/api/v1/devices') return devicesAnswer ? devicesAnswer() : json({ rows: fleet })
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

const order = () => screen.getAllByRole('button', { name: /^Inspect / }).map((button) => button.getAttribute('aria-label')?.replace('Inspect ', ''))
const row = (name: string) => within(screen.getByRole('button', { name: `Inspect ${name}` }))
const chooseState = (value: string) => fireEvent.change(screen.getByLabelText('Filter by state'), { target: { value } })

const showList = async () => {
  render(<App />)
  await screen.findByRole('heading', { name: 'Fleet', level: 1 })
  await screen.findByRole('tab', { name: /Active fleet \d/ })
  fireEvent.click(screen.getByRole('button', { name: 'List' }))
  await screen.findAllByRole('button', { name: /^Inspect / })
}

beforeEach(() => {
  fleet = []
  overview = { total: 1, online: 1, offline: 0, open_alerts: 0, active_leases: 0 }
  devicesAnswer = null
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

describe('Order of the device list', () => {
  it('keeps live devices in place from A to Z, whoever reported last', async () => {
    fleet = [
      device('Zone 10', { last_seen_at: secondsAgo(1) }),
      device('Zone 2', { last_seen_at: secondsAgo(100) }),
      device('Zone 1', { last_seen_at: secondsAgo(30) }),
      device('Zone 0', offline),
    ]
    await showList()
    expect(order()).toEqual(['Zone 1', 'Zone 2', 'Zone 10', 'Zone 0'])
    fireEvent.change(screen.getByLabelText('Sort fleet'), { target: { value: 'name' } })
    expect(order()).toEqual(['Zone 0', 'Zone 1', 'Zone 2', 'Zone 10'])
  })

  it('does not move a row when the next refresh brings new contact times', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fleet = [device('Quetta', { last_seen_at: secondsAgo(2) }), device('Lahore', { last_seen_at: secondsAgo(9) })]
    await showList()
    expect(order()).toEqual(['Lahore', 'Quetta'])
    fleet = [device('Quetta', { last_seen_at: secondsAgo(20) }), device('Lahore', { last_seen_at: secondsAgo(0) }), device('Multan', { last_seen_at: secondsAgo(0) })]
    act(() => EventSourceStub.latest?.emit('device'))
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(order()).toEqual(['Lahore', 'Multan', 'Quetta'])
  })
})

describe('Words of a device row', () => {
  it('does not promise live capture or a ready update for an offline device', async () => {
    fleet = [
      device('Gone', offline),
      device('Failed update', { ...offline, ota_state: 'OTA_BLOCKED' }),
      device('Rolled back', { ota_state: 'ROLLBACK_REQUIRED' }),
      device('Silent terminal', { terminal_link: linkDown }),
      device('Healthy'),
    ]
    await showList()
    expect(row('Gone').getByText('Not connected')).toBeTruthy()
    expect(row('Gone').getByText('Last known version')).toBeTruthy()
    expect(row('Failed update').getByText('Last update failed')).toBeTruthy()
    expect(row('Rolled back').getByText('Last update failed')).toBeTruthy()
    expect(row('Silent terminal').getByText('No live capture')).toBeTruthy()
    expect(row('Healthy').getByText('Live capture')).toBeTruthy()
    expect(row('Healthy').getByText('OTA ready')).toBeTruthy()
  })

  it('shows the live dot only for a device that is not offline', () => {
    const { container, rerender } = render(<StatusBadge state="OFFLINE" live />)
    expect(container.querySelector('.status-badge i')).toBeNull()
    rerender(<StatusBadge state="ONLINE" live />)
    expect(container.querySelector('.status-badge i')).toBeTruthy()
  })
})

describe('Numbers above the device list', () => {
  it('counts devices and backups apart', async () => {
    const pair = { group_state: 'OK', primary_display_name: null } as const
    fleet = [
      device('Main', { ...offline, redundancy: { ...pair, role: 'PRIMARY', primary_connector_id: null, backup_connector_ids: ['id-Main-DUP'], dup_name: false } }),
      device('Main-DUP', { ...offline, redundancy: { ...pair, role: 'BACKUP', primary_connector_id: 'id-Main', backup_connector_ids: [], dup_name: true } }),
      device('Other'),
    ]
    await showList()
    chooseState('ATTENTION')
    expect(screen.getByText('1 of 2 devices · 1 backup shown')).toBeTruthy()
  })

  it('says how many more devices are online with warnings while “Online” is chosen', async () => {
    fleet = [
      device('Healthy'),
      device('Warned first', { state: 'ONLINE_WITH_WARNINGS' }),
      device('Warned two', { state: 'ONLINE_WITH_WARNINGS' }),
      device('Gone', offline),
    ]
    await showList()
    chooseState('ONLINE')
    // The choice itself stays as it was: only devices without a warning.
    expect(order()).toEqual(['Healthy'])
    expect(screen.getByText('1 of 4 devices shown · 2 more are online with warnings')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search active fleet'), { target: { value: 'warned first' } })
    expect(screen.getByText('0 of 4 devices shown · 1 more is online with warnings')).toBeTruthy()
    chooseState('OFFLINE')
    expect(screen.queryByText(/online with warnings$/)).toBeNull()
  })

  it('never says 0 devices while the list is on its way', async () => {
    let release: (value: Response) => void = () => undefined
    const pending = new Promise<Response>((resolve) => { release = resolve })
    devicesAnswer = () => pending
    render(<App />)
    expect(await screen.findByText('Loading devices…')).toBeTruthy()
    expect(screen.queryByText(/open a device for live logs/)).toBeNull()
    release(json({ rows: [device('Healthy')] }))
    expect(await screen.findByText('1 device · open a device for live logs and controls')).toBeTruthy()
  })
})

describe('Boxes at the top', () => {
  it('says what the big numbers count, and counts no device twice', async () => {
    fleet = [
      device('Weak', { state: 'DEGRADED', terminal_link: linkDown }),
      device('Silent terminal', { terminal_link: linkDown }),
      device('Silent terminal two', { state: 'ONLINE_WITH_WARNINGS', terminal_link: linkDown }),
    ]
    overview = {
      ...overview, total: 3, online: 1, online_with_warnings: 1, degraded: 1, terminal_attention: 3, open_alerts: 9, open_unacknowledged_alerts: 7,
      ords_delivery: { backlog: 0 } as unknown as Overview['ords_delivery'],
      attendance_recovery: { delivery: { safe_retryable: 1174, identity_held: 424957, permanent_review: 2415 } } as unknown as Overview['attendance_recovery'],
    }
    await showList()
    expect(screen.getByRole('button', { name: 'Operations queue: 7. alerts · 1 device degraded or offline · 2 more links down' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Attendance recovery: 1,?174\. waiting · 424,957 held for identity · 2,415 for review$/ })).toBeTruthy()
  })

  it('shows a dash in “Attendance recovery” until the delivery figures are there', async () => {
    fleet = [device('Healthy')]
    await showList()
    expect(screen.getByRole('button', { name: 'Attendance recovery: —. Loading…' })).toBeTruthy()
  })

  const fleetWithProblem = async () => {
    fleet = [device('Healthy'), device('Gone', offline)]
    overview = { ...overview, total: 2, online: 1, offline: 1 }
    render(<App />)
    await screen.findByRole('tab', { name: /Active fleet \d/ })
    fireEvent.change(screen.getByLabelText('Search active fleet'), { target: { value: 'an old search word' } })
  }

  it('empties an old search when “Fleet availability” is pressed', async () => {
    await fleetWithProblem()
    fireEvent.click(await screen.findByRole('button', { name: /^Fleet availability/ }))
    expect((screen.getByLabelText('Search active fleet') as HTMLInputElement).value).toBe('')
    expect(order()).toEqual(['Gone'])
    expect(screen.getByText('1 of 2 devices shown')).toBeTruthy()
  })

  it('brings the list into view only when it opens below the visible part', async () => {
    const scroll = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scroll
    const box = vi.spyOn(Element.prototype, 'getBoundingClientRect')
    try {
      await fleetWithProblem()
      const tile = await screen.findByRole('button', { name: /^Fleet availability/ })
      const nextFrame = () => act(async () => { await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined))) })
      box.mockReturnValue({ top: 300 } as DOMRect)
      fireEvent.click(tile)
      await nextFrame()
      expect(scroll).not.toHaveBeenCalled()
      box.mockReturnValue({ top: window.innerHeight + 200 } as DOMRect)
      fireEvent.click(tile)
      await nextFrame()
      expect(scroll).toHaveBeenCalledWith({ block: 'start' })
      expect((scroll.mock.contexts[0] as Element).querySelector('h2')?.textContent).toBe('Devices')
    } finally {
      box.mockRestore()
      Element.prototype.scrollIntoView = original
    }
  })
})

describe('Spares', () => {
  it('says that a spare is online now, and how to put it back into the fleet', async () => {
    fleet = [
      device('Healthy'),
      device('Spare at work', { is_spare: true }),
      device('Spare reconnecting', { is_spare: true, connected: false }),
      device('Spare on the shelf', { ...offline, is_spare: true }),
    ]
    render(<App />)
    fireEvent.click(await screen.findByRole('tab', { name: /spares 3/i }))
    expect(row('Spare at work').getByText('Online now')).toBeTruthy()
    // The connection mark drops for some seconds at every short reconnect; the word must not jump.
    expect(row('Spare reconnecting').getByText('Online now')).toBeTruthy()
    expect(row('Spare on the shelf').getByText('Reserve inventory')).toBeTruthy()
    expect(screen.getByText(/^When a spare is in use at a zone, open it and press “Return to active fleet”/)).toBeTruthy()
    // The hint stays while somebody searches the spares.
    fireEvent.change(screen.getByLabelText('Search spare devices'), { target: { value: 'at work' } })
    expect(screen.getByText(/^1 of 3 devices shown · When a spare is in use at a zone/)).toBeTruthy()
  })
})

describe('Removed', () => {
  it('reads the list again when a colleague removes a device', async () => {
    let gone: Array<{ connector_id: string; display_name: string }> = []
    const base = fetchMock.getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/api/v1/removed-devices' ? json({ rows: gone }) : base(input)))
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fleet = [device('Healthy'), device('Broken')]
    render(<App />)
    await screen.findByRole('tab', { name: /Active fleet 2 devices/ })
    fireEvent.click(screen.getByRole('tab', { name: /Removed/ }))
    expect(await screen.findByText('No removed devices')).toBeTruthy()
    fleet = [device('Healthy')]
    gone = [{ connector_id: 'id-Broken', display_name: 'Broken' }]
    act(() => EventSourceStub.latest?.emit('device'))
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Restore Broken' })).toBeTruthy())
  })
})
