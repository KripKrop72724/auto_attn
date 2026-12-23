import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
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

/** What a screen reader says for a row after its name. */
const described = (name: string) => screen.getByRole('button', { name: `Inspect ${name}` }).getAttribute('aria-describedby')!.split(' ')
  .map((id) => {
    const part = document.getElementById(id)!
    return [...Array.from(part.querySelectorAll('[aria-label]')).map((label) => label.getAttribute('aria-label')), part.textContent].join(' ')
  }).join(' | ')

describe('What a screen reader hears for a row of the device list', () => {
  it('says the state, and the problem or the reason why it is offline', async () => {
    const health = { schema: 1, tier: 'ONLINE_WITH_WARNINGS', mode: 'ENFORCED', since: secondsAgo(2220), primary: { code: 'WARN_SERVICE', message: 'add_delivery STOPPED', plain_title: 'Sending has stopped', plain_detail: 'The box does not send.', tier: 'WARNING', since: secondsAgo(2220) } } as unknown as Device['health']
    fleet = [
      device('Quetta'),
      device('Multan', { terminal_link: linkDown }),
      device('Swat', { state: 'ONLINE_WITH_WARNINGS', health }),
      device('Lahore', { ...offline, public_status: { status: 'offline', reason_code: 'no_internet', since: secondsAgo(4000) } } as Partial<Device>),
    ]
    await showList()
    expect(described('Quetta')).toMatch(/^Status: ONLINE/)
    expect(described('Quetta')).not.toContain('|')
    expect(described('Multan')).toContain('Terminal link: Disconnected')
    expect(described('Swat')).toMatch(/Status: ONLINE WITH WARNINGS.* \| Warning: /)
    expect(described('Lahore')).toMatch(/Status: OFFLINE.* \| No internet\. The device may be switched off/)
  })

  it('opens a row in a new tab with Ctrl and here with a plain press', async () => {
    const openTab = vi.fn()
    vi.stubGlobal('open', openTab)
    fleet = [device('Quetta')]
    await showList()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Quetta' }), { ctrlKey: true })
    expect(openTab).toHaveBeenCalledWith('/fleet/id-Quetta', '_blank', 'noopener')
    expect(window.location.pathname).toBe('/fleet')
  })
})
