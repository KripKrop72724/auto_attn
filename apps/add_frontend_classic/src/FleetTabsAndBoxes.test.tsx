import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import { autoReleaseQueryKey } from './features/unknownAutoRelease'
import type { Device, Overview } from './types'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const device = (name: string, overrides: Partial<Device> = {}): Device => ({
  connector_id: `id-${name}`,
  hardware_id: `mac-${name}`,
  zone_id: name,
  zone_name: name,
  device_id: '1',
  display_name: name,
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.8.2',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: minutesAgo(1),
  current_activity: 'LIVE_CAPTURE',
  last_error_code: null,
  zkt: null,
  ...overrides,
})
const offline: Partial<Device> = { state: 'OFFLINE', connected: false, last_seen_at: minutesAgo(40) }

// The main device is offline and its backup carries the site.
const main = device('ZONE-PESHAWAR-06', {
  ...offline,
  redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['id-ZONE-PESHAWAR-06-DUP'], group_state: 'OK', dup_name: true },
})
const dup = device('ZONE-PESHAWAR-06-DUP', {
  redundancy: { role: 'BACKUP', primary_connector_id: 'id-ZONE-PESHAWAR-06', primary_display_name: 'ZONE-PESHAWAR-06', backup_connector_ids: [], group_state: 'OK', dup_name: true },
})

let fleet: Device[] = []
let overview: Overview
let autoRelease: () => Response | Promise<Response>

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input)
  if (path.includes('/api/v1/auth/session')) return json({ username: 'operator', csrf_token: 'csrf' })
  if (path.startsWith('/api/v1/overview')) return json(overview)
  if (path === '/api/v1/devices') return json({ rows: fleet })
  if (path.startsWith('/api/v2/unknown-identity-auto-release')) return autoRelease()
  return json({ rows: [] })
})

class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  onerror: (() => void) | null = null
  addEventListener() {}
  close() {}
}

const order = () => screen.queryAllByRole('button', { name: /^Inspect / }).map((button) => button.getAttribute('aria-label')?.replace('Inspect ', ''))
const tab = (name: RegExp) => screen.getByRole('tab', { name })
const chosen = () => screen.getAllByRole('tab').find((item) => item.getAttribute('aria-selected') === 'true')
const search = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } })

const showFleet = async () => {
  render(<App />)
  await screen.findByRole('tab', { name: /Active fleet \d/ })
}
const showList = async () => {
  await showFleet()
  fireEvent.click(screen.getByRole('button', { name: 'List' }))
  await screen.findAllByRole('button', { name: /^Inspect / })
}

beforeEach(() => {
  fleet = []
  overview = { total: 1, online: 1, offline: 0, open_alerts: 0, active_leases: 0 }
  autoRelease = () => json({ detail: 'Not found' }, 404)
  fetchMock.mockClear()
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', EventSourceStub)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  queryClient.clear()
})

describe('Fleet search', () => {
  it('finds a device typed with a space, without dashes, or by its status page name', async () => {
    fleet = [device('LF-ZONE-BWP-01', { friendly_name: 'Bwp · Device 1' }), device('LF-ZONE-BWP-02', { friendly_name: 'Bwp · Device 2' })]
    await showList()
    for (const typed of ['bwp-02', 'bwp 02', 'bwp02', 'Bwp · Device 2']) {
      search(typed)
      expect(order()).toEqual(['LF-ZONE-BWP-02'])
    }
  })

  it('speaks of a state only where one can be chosen, and says when the device is in Spares', async () => {
    fleet = [device('ZONE-SWAT-01'), device('ZONE-MULTAN-01', { is_spare: true })]
    await showList()
    search('zzz')
    expect(screen.getByText('Try a different search or state.')).toBeTruthy()
    search('multan 01')
    expect(screen.getByText('1 matching device is in Spares.')).toBeTruthy()
    fireEvent.click(tab(/^Spares/))
    expect(order()).toEqual(['ZONE-MULTAN-01'])
    search('zzz')
    expect(screen.getByText('Try a different search.')).toBeTruthy()
  })
})

describe('Fleet order', () => {
  it('puts the worst state first and sorts names by number', async () => {
    fleet = [
      device('Zone 10'), device('Zone 2'), device('Warned', { state: 'ONLINE_WITH_WARNINGS' }), device('New', { state: 'ONBOARDING' }),
      device('Weak', { state: 'DEGRADED' }), device('Unheard', offline), device('Twice', { state: 'QUARANTINED_DUPLICATE_SERIAL' }),
    ]
    await showList()
    fireEvent.change(screen.getByLabelText('Sort fleet'), { target: { value: 'state' } })
    expect(order()).toEqual(['Twice', 'Unheard', 'Weak', 'New', 'Warned', 'Zone 2', 'Zone 10'])
  })
})

describe('Fleet tabs', () => {
  it('changes with the arrow keys, Home and End, and leaves Alt and Arrow to the browser', async () => {
    fleet = [device('ZONE-SWAT-01'), device('ZONE-MULTAN-01', { is_spare: true })]
    await showFleet()
    tab(/^Active fleet/).focus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft', altKey: true })
    expect(chosen()).toBe(tab(/^Active fleet/))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(chosen()).toBe(tab(/^Spares/))
    expect(document.activeElement).toBe(tab(/^Spares/))
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    expect(chosen()).toBe(tab(/^Removed/))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(chosen()).toBe(tab(/^Active fleet/))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' })
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    expect(chosen()).toBe(tab(/^Active fleet/))
    expect(document.activeElement).toBe(tab(/^Active fleet/))
  })

  it('has a short count for phones that a screen reader does not hear', async () => {
    fleet = [main, dup, device('ZONE-SWAT-01')]
    await showFleet()
    const active = screen.getByRole('tab', { name: 'Active fleet 2 devices · 1 backup' })
    expect(active.querySelector('.tab-count-short')?.textContent).toBe('2 + 1')
  })
})

describe('Fleet boxes', () => {
  it('opens only the sites that run on their backup', async () => {
    fleet = [main, dup, device('ZONE-SWAT-01', offline), device('ZONE-QUETTA-01')]
    overview = { total: 3, online: 1, offline: 2, open_alerts: 0, active_leases: 0, backups_total: 1, backups_online: 1, sites_on_backup: 1 }
    await showFleet()
    search('quetta')
    fireEvent.click(await screen.findByRole('button', { name: /^Sites running on backup: 1/ }))
    expect(order()).toEqual(['ZONE-PESHAWAR-06'])
    const states = screen.getByLabelText('Filter by state') as HTMLSelectElement
    expect(states.value).toBe('RUNNING_ON_BACKUP')
    expect(states.selectedOptions[0].textContent).toBe('Running on backup')
    fireEvent.click(screen.getByRole('button', { name: /^Fleet availability/ }))
    expect(states.value).toBe('ATTENTION')
    expect(order()).toEqual(expect.arrayContaining(['ZONE-PESHAWAR-06', 'ZONE-SWAT-01']))
  })

  it('counts only the sites that the opened list shows, also when the server counts a backup that is just connected', async () => {
    const swat = device('ZONE-SWAT-01', { ...offline, redundancy: { ...main.redundancy!, backup_connector_ids: ['id-ZONE-SWAT-01-DUP'] } })
    const swatDup = device('ZONE-SWAT-01-DUP', { state: 'DEGRADED', redundancy: { ...dup.redundancy!, primary_connector_id: 'id-ZONE-SWAT-01', primary_display_name: 'ZONE-SWAT-01' } })
    fleet = [main, dup, swat, swatDup]
    overview = { total: 2, online: 0, offline: 2, open_alerts: 0, active_leases: 0, backups_total: 2, backups_online: 2, sites_on_backup: 2 }
    await showFleet()
    fireEvent.click(await screen.findByRole('button', { name: /^Sites running on backup: 1/ }))
    expect(order()).toEqual(['ZONE-PESHAWAR-06'])
  })

  it('offers “Running on backup” only while a site needs it', async () => {
    fleet = [device('ZONE-SWAT-01')]
    await showFleet()
    expect(within(screen.getByLabelText('Filter by state')).queryByRole('option', { name: 'Running on backup' })).toBeNull()
  })

  it('keeps the place of “Automatic release” while its answer is on the way', async () => {
    fleet = [device('ZONE-SWAT-01')]
    let answer: (value: Response) => void = () => undefined
    autoRelease = () => new Promise<Response>((resolve) => { answer = resolve })
    await showFleet()
    const box = () => screen.getByText('Automatic release').closest('.metric-card') as HTMLElement
    expect(within(box()).getByText('—')).toBeTruthy()
    expect(within(box()).getByText('Loading…')).toBeTruthy()
    answer(json({ enabled: true, active: true, backlog: { count: 5 }, progress: {} }))
    expect(await screen.findByRole('button', { name: /^Automatic release/ })).toBeTruthy()
    expect(within(box()).queryByText('Loading…')).toBeNull()
  })

  it('takes the box away again for an account without this right', async () => {
    fleet = [device('ZONE-SWAT-01')]
    let answer: (value: Response) => void = () => undefined
    autoRelease = () => new Promise<Response>((resolve) => { answer = resolve })
    await showFleet()
    expect(screen.getByText('Automatic release')).toBeTruthy()
    answer(json({ detail: 'Not allowed' }, 403))
    await waitFor(() => expect(screen.queryByText('Automatic release')).toBeNull())
  })
})

describe('Fleet boxes without an answer', () => {
  it('says that “Automatic release” is not available, also while ADD asks again', async () => {
    fleet = [device('ZONE-SWAT-01')]
    autoRelease = () => json({ detail: 'Not now' }, 500)
    await showFleet()
    const box = () => within(screen.getByText('Automatic release').closest('.metric-card') as HTMLElement)
    await waitFor(() => expect(box().getByText('Not available right now')).toBeTruthy(), { timeout: 8_000 })
    let answer: (value: Response) => void = () => undefined
    autoRelease = () => new Promise<Response>((resolve) => { answer = resolve })
    const asked = fetchMock.mock.calls.length
    void queryClient.refetchQueries({ queryKey: autoReleaseQueryKey })
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(asked))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(box().getByText('Not available right now')).toBeTruthy()
    answer(json({ enabled: true, active: true, backlog: { count: 5 }, progress: {} }))
    expect(await screen.findByRole('button', { name: /^Automatic release/ })).toBeTruthy()
  }, 15_000)
})

describe('Removed tab', () => {
  it('explains the removed boards once, at the top of the page', async () => {
    fleet = [device('ZONE-SWAT-01')]
    await showFleet()
    fireEvent.click(tab(/^Removed/))
    expect(await screen.findByText('Restore one to let ADD accept it again.')).toBeTruthy()
    expect(screen.getAllByText(/Boards taken out of ADD\./).map((text) => text.textContent)).toEqual(['Boards taken out of ADD. Their attendance and history are kept, and they can be restored.'])
  })
})

describe('Fleet rows', () => {
  it('writes the word under the people icon and keeps the full name of the button', async () => {
    fleet = [device('ZONE-SWAT-01')]
    await showList()
    expect(screen.getByRole('button', { name: 'Manage users on ZONE-SWAT-01' }).textContent).toBe('Users')
  })
})

describe('Fleet style rules', () => {
  // The test tool hands out style files empty, so this reads the file itself.
  const files: string = 'node:fs/promises'
  it('keeps the dots in the list still and shows the arrow of a box without the mouse', async () => {
    const { readFile } = await import(/* @vite-ignore */ files)
    const styles: string = await readFile(new URL(import.meta.url).pathname.replace('FleetTabsAndBoxes.test.tsx', 'styles.css'), 'utf8')
    expect(styles.match(/^\.status-badge > i \{[^}]*\}/m)?.[0]).not.toContain('animation')
    expect(styles.match(/^\.metric-link::after \{[^}]*\}/m)?.[0]).toContain('opacity: .7;')
  })
})
