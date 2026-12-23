import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device } from './types'

// The pages and the sign-in load on demand; a busy computer needs more than the usual second.
configure({ asyncUtilTimeout: 15_000 })
vi.setConfig({ testTimeout: 60_000 })
afterAll(() => { configure({ asyncUtilTimeout: 1000 }); vi.resetConfig() })

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const device = (id: string, name: string, extra: Partial<Device> = {}): Device => ({
  connector_id: id, hardware_id: `hw-${id}`, zone_id: name, zone_name: name, device_id: id, display_name: name,
  state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: new Date().toISOString(), current_activity: 'Live capture', last_error_code: null, zkt: null, ...extra,
})
const fleet = [
  device('connector-main', 'ZONE-TEST-01'),
  device('connector-dup', 'ZONE-TEST-01-DUP', {
    redundancy: { role: 'BACKUP', primary_connector_id: 'connector-main', primary_display_name: 'ZONE-TEST-01', backup_connector_ids: [], group_state: 'OK', dup_name: true },
  }),
  device('connector-other', 'ZONE-TEST-02'),
  device('connector-spare', 'ZONE-STORE-07', { is_spare: true }),
]
const alert = {
  id: 1, severity: 'WARNING', state: 'OPEN', code: 'TERMINAL_OFFLINE', message: 'Terminal is offline', opened_at: '2026-12-01T08:00:00Z',
  first_seen_at: '2026-12-01T08:00:00Z', last_seen_at: '2026-12-01T08:00:00Z', details: {}, device: fleet[2],
}
let openAlerts = 1
let signedIn = true
const asked: string[] = []
const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  const path = String(input)
  asked.push(path)
  if (path.includes('/api/v1/auth/session')) return signedIn ? json({ username: 'operator', csrf_token: 'csrf' }) : json({ detail: 'Not signed in' }, 401)
  if (path.includes('/api/v1/auth/')) return json({ username: 'operator', csrf_token: 'csrf' })
  if (path.startsWith('/api/v1/overview')) return json({ total: 3, online: 3, offline: 0, open_alerts: openAlerts, active_leases: 0 })
  if (path === '/api/v1/devices') return json({ rows: fleet })
  if (path.startsWith('/api/v1/alerts')) return json({ rows: [alert], next_cursor: null, queue_totals: { needs_action: 1, acknowledged: 0, resolved: 0, all: 1 } })
  if (path.startsWith('/api/v1/attendance-quarantine')) return json({ rows: [], next_cursor: null, filtered_total: 0, totals: { all: 0, open: 0 } })
  if (path.startsWith('/api/v1/reconciliations?')) return json({ enabled: true, rows: [], next_cursor: null, filtered_total: 0, totals: { all: 0, active: 0, queued_waiting: 0, paused: 0, attention: 0, completed: 0, cancelled: 0 } })
  if (path.startsWith('/api/v1/source-exceptions')) return json({ rows: [], next_cursor: null, filtered_total: 0, totals: { all: 0, open: 0, reviewed: 0, invalid_time: 0, malformed: 0, affected_terminals: 0 } })
  if (path.startsWith('/api/v1/firmware/releases')) return json({ enabled: false, rows: [], next_cursor: null, filtered_total: 0, totals: { all: 0, available: 0, hil_only: 0, revoked: 0 } })
  if (path.startsWith('/api/v1/firmware/campaigns')) return json({ enabled: false, rows: [], next_cursor: null, filtered_total: 0, totals: { campaigns: { all: 0 }, deployments: { all: 0 } } })
  const row = fleet.find((item) => path === `/api/v1/devices/${item.connector_id}`)
  if (row) return json(row)
  if (path.endsWith('/attendance-recovery/summary')) return json({ delivery: { safe_retryable: 0, identity_held: 0, permanent_review: 0 } })
  if (path.endsWith('/comm-key')) return json({ enabled: false, capabilities: {}, active_operation: null })
  return json({ rows: [] })
})
class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}

const JOB_SEARCH = 'Search job, terminal, connector, device, or zone'
const menuEntry = (name: RegExp) => within(screen.getByRole('navigation', { name: 'Primary navigation' })).getByRole('link', { name })
const menu = (name: RegExp) => fireEvent.click(menuEntry(name))
const page = (name: string) => screen.findByRole('heading', { name, level: 1 })
const back = () => act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 30)) })
const step = () => (window.history.state as { idx?: number } | null)?.idx
const openAt = async (address: string, name?: string) => {
  window.history.replaceState(null, '', address)
  render(<App />)
  if (name) await page(name)
}

beforeEach(() => {
  openAlerts = 1
  signedIn = true
  asked.length = 0
  window.localStorage.clear()
  deviceSnapshots.clear()
  queryClient.clear()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', EventSourceStub)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  queryClient.clear()
  window.localStorage.clear()
  window.history.replaceState(null, '', '/fleet')
})

describe('Back brings search and filters back', () => {
  it('on Fleet, with the list and the chosen state; the menu opens it fresh', async () => {
    await openAt('/fleet', 'Fleet')
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    fireEvent.change(screen.getByLabelText('Search active fleet'), { target: { value: 'test-02' } })
    fireEvent.change(screen.getByLabelText('Filter by state'), { target: { value: 'ONLINE' } })
    menu(/^Alerts/)
    await page('Alerts')
    await back()
    await page('Fleet')
    expect((screen.getByLabelText('Search active fleet') as HTMLInputElement).value).toBe('test-02')
    expect((screen.getByLabelText('Filter by state') as HTMLSelectElement).value).toBe('ONLINE')
    expect(await screen.findByRole('button', { name: 'Inspect ZONE-TEST-02' })).toBeTruthy()

    menu(/^Alerts/)
    await page('Alerts')
    menu(/^Fleet/)
    await page('Fleet')
    expect((screen.getByLabelText('Search active fleet') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Filter by state') as HTMLSelectElement).value).toBe('ALL')
  })

  it('on Reconciliation, and still fills the box with history changes', async () => {
    await openAt('/reconciliation', 'Reconciliation')
    fireEvent.change(screen.getByPlaceholderText(JOB_SEARCH), { target: { value: 'test-02' } })
    menu(/^Alerts/)
    await page('Alerts')
    asked.length = 0
    await back()
    await page('Reconciliation')
    expect((screen.getByPlaceholderText(JOB_SEARCH) as HTMLInputElement).value).toBe('test-02')
    await waitFor(() => expect(asked.some((path) => path.startsWith('/api/v1/reconciliations?') && path.includes('q=test-02'))).toBe(true))
    expect(asked.some((path) => path.startsWith('/api/v1/reconciliations?') && !path.includes('q='))).toBe(true)
  })

  it('on Firmware also after Prepare device; the menu opens it fresh', async () => {
    await openAt('/firmware?tab=campaigns', 'Firmware')
    const box = () => screen.findByPlaceholderText('Search campaign, zone, release, or operator') as Promise<HTMLInputElement>
    fireEvent.change(await box(), { target: { value: 'zone-9' } })
    fireEvent.click(screen.getByRole('tab', { name: /Prepare device/ }))
    await waitFor(() => expect(window.location.search).toBe('?tab=prepare'))
    fireEvent.click(await screen.findByRole('tab', { name: /Campaigns/ }))
    expect((await box()).value).toBe('zone-9')

    menu(/^Fleet/)
    await page('Fleet')
    menu(/^Firmware/)
    fireEvent.click(await screen.findByRole('tab', { name: /Campaigns/ }))
    expect((await box()).value).toBe('')
  })
})

describe('a device opened from an alert', () => {
  it('closes back to Alerts with the chosen part', async () => {
    await openAt('/alerts', 'Alerts')
    const part = (name: RegExp) => within(screen.getByRole('group', { name: 'Alert queue' })).getByRole('button', { name })
    fireEvent.click(part(/^All/))
    const card = await screen.findByRole('link', { name: /^ZONE-TEST-02/ })
    fireEvent.click(card)
    const window_ = await screen.findByRole('dialog', { name: 'ZONE-TEST-02' })
    expect(window.location.pathname).toBe('/fleet/connector-other')
    fireEvent.click(within(window_).getByRole('button', { name: 'Close dialog' }))
    await page('Alerts')
    expect(window.location.pathname).toBe('/alerts')
    expect(part(/^All/).getAttribute('aria-pressed')).toBe('true')
  })
})

describe('the open tab of a device window', () => {
  const chosen = (name: RegExp) => screen.getByRole('tab', { name }).getAttribute('aria-selected')
  it('stands in the address, adds no Back step and does not change where the window closes', async () => {
    await openAt('/fleet', 'Fleet')
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    const fleetStep = step() ?? 0
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect ZONE-TEST-02' }))
    const dialog = await screen.findByRole('dialog', { name: 'ZONE-TEST-02' })
    fireEvent.click(within(dialog).getByRole('tab', { name: 'Controls' }))
    await waitFor(() => expect(window.location.search).toBe('?tab=control'))
    expect(step()).toBe(fleetStep + 1)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(window.location.pathname + window.location.search).toBe('/fleet'))
    expect(step()).toBe(fleetStep)
  })

  it('is open again after loading the page, also for the main device of a backup', async () => {
    await openAt('/fleet/connector-dup?tab=control')
    const backup = await screen.findByRole('dialog', { name: 'ZONE-TEST-01-DUP' })
    expect(chosen(/^Controls/)).toBe('true')
    fireEvent.click(within(backup).getAllByRole('button', { name: /Open main device/ })[0])
    await screen.findByRole('dialog', { name: 'ZONE-TEST-01' })
    expect(window.location.pathname + window.location.search).toBe('/fleet/connector-main?tab=control')
    expect(chosen(/^Controls/)).toBe('true')
  })

  it('is Overview for an unknown word in the address', async () => {
    await openAt('/fleet/connector-other?tab=nothing')
    await screen.findByRole('dialog', { name: 'ZONE-TEST-02' })
    expect(chosen(/^Overview/)).toBe('true')
  })
})

describe('the menu entry of the open page', () => {
  it('opens the first part of Attendance once and keeps Back useful', async () => {
    await openAt('/attendance?view=needs-review')
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Needs review' }).getAttribute('aria-selected')).toBe('true'))
    menuEntry(/^Attendance/).focus()
    menu(/^Attendance/)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'All events' }).getAttribute('aria-selected')).toBe('true'))
    expect(window.location.search).toBe('')
    expect(document.activeElement).toBe(document.querySelector('.app-workspace')) // Page Down scrolls at once
    const before = step()
    menu(/^Attendance/)
    menu(/^Attendance/)
    expect(step()).toBe(before)
    await back()
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Needs review' }).getAttribute('aria-selected')).toBe('true'))
    expect(window.location.search).toBe('?view=needs-review')
  })

  it('opens the first part of Reconciliation, and every tab is one counted Back step', async () => {
    await openAt('/reconciliation', 'Reconciliation')
    const start = step() ?? 0
    fireEvent.click(screen.getByRole('tab', { name: /Source exceptions/ }))
    await waitFor(() => expect(window.location.search).toBe('?tab=source-exceptions'))
    expect(step()).toBe(start + 1)
    menu(/^Reconciliation/)
    await waitFor(() => expect(screen.getByRole('tab', { name: /^Jobs/ }).getAttribute('aria-selected')).toBe('true'))
    expect(step()).toBe(start + 2)
    await back()
    await waitFor(() => expect(screen.getByRole('tab', { name: /Source exceptions/ }).getAttribute('aria-selected')).toBe('true'))
  })

  it('passes the notes of the open Back entry on when an Attendance tab is pressed', async () => {
    await openAt('/attendance')
    await screen.findByRole('tab', { name: 'Release history' })
    window.history.replaceState({ ...window.history.state, testMark: true }, '')
    const before = step() ?? 0
    fireEvent.click(screen.getByRole('tab', { name: 'Release history' }))
    await waitFor(() => expect(window.location.search).toBe('?view=release-history'))
    expect(window.history.state).toMatchObject({ testMark: true, idx: before + 1 })
  })
})

describe('Back returns to the place in the list', () => {
  let height = 0
  beforeEach(() => {
    height = 0
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('app-workspace') ? height : 0 } })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get(this: HTMLElement) { return this.classList.contains('app-workspace') ? 600 : 0 } })
  })
  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
    Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
  })
  const workspace = () => document.querySelector<HTMLElement>('.app-workspace') as HTMLElement
  const scrollTo = (place: number) => { workspace().scrollTop = place; fireEvent.scroll(workspace()) }
  const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
  const leaveAndReturn = async () => {
    height = 9_000
    await openAt('/alerts', 'Alerts')
    scrollTo(5_200)
    menu(/^Fleet/)
    await page('Fleet')
    expect(workspace().scrollTop).toBe(0)
    // The list has not arrived yet when Back opens the page.
    height = 700
    await back()
    await page('Alerts')
    fireEvent.scroll(workspace())
  }

  it('also when the list arrives late', async () => {
    await leaveAndReturn()
    expect(workspace().scrollTop).toBe(100)
    height = 9_000
    await wait(700)
    expect(workspace().scrollTop).toBe(5_200)
  })

  it('also from another tab of the page, whose shorter list moves the page before the address changes', async () => {
    height = 9_000
    await openAt('/reconciliation', 'Reconciliation')
    scrollTo(5_200)
    const write = window.history.pushState.bind(window.history)
    const spy = vi.spyOn(window.history, 'pushState').mockImplementation((...step) => { write(...step); scrollTo(100) })
    fireEvent.click(screen.getByRole('tab', { name: /Source exceptions/ }))
    await waitFor(() => expect(window.location.search).toBe('?tab=source-exceptions'))
    spy.mockRestore()
    expect(workspace().scrollTop).toBe(0)
    await back()
    await waitFor(() => expect(workspace().scrollTop).toBe(5_200))
  })

  it('but the person wins as soon as they scroll', async () => {
    await leaveAndReturn()
    fireEvent.wheel(window, { deltaY: 40 })
    height = 9_000
    await wait(700)
    expect(workspace().scrollTop).toBe(100)
  })
})

describe('a device window', () => {
  it('is drawn once when it opens, not again when it closes, and asks ADD only once', async () => {
    await openAt('/fleet', 'Fleet')
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    const openDevice = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Inspect ZONE-TEST-02' }))
      await screen.findByRole('dialog', { name: 'ZONE-TEST-02' })
      await waitFor(() => expect(asked).toContain('/api/v1/devices/connector-other'))
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
    }
    const closeDevice = async () => {
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)) })
      expect(screen.queryByRole('dialog')).toBeNull()
    }
    // The first time only loads the page file of the window.
    await openDevice()
    await closeDevice()
    let drawn = 0
    const watch = new MutationObserver((changes) => changes.forEach((change) => change.addedNodes.forEach((node) => {
      if (node instanceof HTMLElement && node.querySelector('.device-drawer')) drawn += 1
    })))
    watch.observe(document.body, { childList: true, subtree: true })
    asked.length = 0
    await openDevice()
    await closeDevice()
    watch.disconnect()
    expect(drawn).toBe(1)
    expect(asked.filter((path) => path === '/api/v1/devices/connector-other')).toHaveLength(1)
    // It opens again after it was closed.
    await openDevice()
    expect(window.location.pathname).toBe('/fleet/connector-other')
  })

  it('stays open when a tab is pressed before the page has followed the new address, as with a double click', async () => {
    await openAt('/fleet', 'Fleet')
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    const row = () => screen.getByRole('button', { name: 'Inspect ZONE-TEST-02' })
    const tab = () => screen.queryByRole('tab', { name: 'Controls' })
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    // The first time only loads the page file of the window.
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect ZONE-TEST-02' }))
    await waitFor(() => expect(tab()).not.toBeNull())
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
    // ADD takes a press right after a window has closed for the second half of a double click.
    await act(async () => { await pause(700) })
    // From here React keeps its own order, as in the browser: the window first, the new address a moment later.
    const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    const press = (node: Element) => node.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    react.IS_REACT_ACT_ENVIRONMENT = false
    try {
      press(row())
      for (const end = Date.now() + 10_000; !tab() && Date.now() < end;) await pause(0)
      press(tab() as HTMLElement)
      expect(window.location.pathname).toBe('/fleet/connector-other')
      await pause(400)
    } finally { react.IS_REACT_ACT_ENVIRONMENT = true }
    expect(window.location.pathname).toBe('/fleet/connector-other')
    expect(screen.getByRole('dialog', { name: 'ZONE-TEST-02' })).toBeTruthy()
    expect(tab()?.getAttribute('aria-selected')).toBe('true')
  })
})

describe('keys and the page', () => {
  it('hands the keyboard to the page after opening ADD and after the menu, never out of a field', async () => {
    await openAt('/fleet', 'Fleet')
    const workspace = document.querySelector('.app-workspace')
    await waitFor(() => expect(document.activeElement).toBe(workspace))
    const search = screen.getByLabelText('Search active fleet')
    search.focus()
    fireEvent.change(search, { target: { value: 'test' } })
    expect(document.activeElement).toBe(search)
    const entry = menuEntry(/^Alerts/)
    entry.focus()
    fireEvent.click(entry)
    await page('Alerts')
    await waitFor(() => expect(document.activeElement).toBe(workspace))
    // Also when the page of the entry is already open on its first part.
    const before = step()
    menuEntry(/^Alerts/).focus()
    menu(/^Alerts/)
    expect(document.activeElement).toBe(workspace)
    expect(step()).toBe(before)
  })
})

describe('a new browser tab', () => {
  // The test browser cannot open one: stop it after the page had its chance.
  const pressed = (element: Element, init: MouseEventInit) => {
    let taken = true
    const last = (event: Event) => { taken = event.defaultPrevented; event.preventDefault() }
    window.addEventListener('click', last, { once: true })
    fireEvent.click(element, init)
    return taken
  }
  it('is left to the browser for the menu and the logo', async () => {
    await openAt('/fleet', 'Fleet')
    expect(menuEntry(/^Alerts/).getAttribute('href')).toBe('/alerts')
    expect(pressed(menuEntry(/^Alerts/), { ctrlKey: true })).toBe(false)
    expect(pressed(screen.getByRole('link', { name: /State Life Insurance Corporation/ }), { metaKey: true })).toBe(false)
    expect(window.location.pathname).toBe('/fleet')
    expect(pressed(menuEntry(/^Alerts/), {})).toBe(true)
    await page('Alerts')
  })

  it('opens for a device row, and this tab stays as it is', async () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    await openAt('/fleet', 'Fleet')
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    const row = await screen.findByRole('button', { name: 'Inspect ZONE-TEST-02' })
    fireEvent.click(row, { ctrlKey: true })
    fireEvent(row, new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(open.mock.calls).toEqual([['/fleet/connector-other', '_blank', 'noopener'], ['/fleet/connector-other', '_blank', 'noopener']])
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(row)
    expect(await screen.findByRole('dialog', { name: 'ZONE-TEST-02' })).toBeTruthy()
  })
})

describe('the name of the browser tab', () => {
  it('follows the page, the open device and the sign-in', async () => {
    await openAt('/fleet', 'Fleet')
    await waitFor(() => expect(document.title).toBe('Fleet · State Life Attendance'))
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect ZONE-TEST-02' }))
    await waitFor(() => expect(document.title).toBe('ZONE-TEST-02 · Fleet · State Life Attendance'))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(document.title).toBe('Fleet · State Life Attendance'))
    // ADD takes a press right after a window has closed for the second half of a double click.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)) })
    menu(/^Alerts/)
    await waitFor(() => expect(document.title).toBe('Alerts · State Life Attendance'))
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    await screen.findByLabelText('Password')
    expect(document.title).toBe('State Life · Attendance Device Dashboard')
  })
})

describe('a wrong address', () => {
  it('opens Fleet and says so', async () => {
    await openAt('/firmwares')
    expect(await screen.findByText('ADD has no page at that address. Fleet is shown.')).toBeTruthy()
    expect(window.location.pathname).toBe('/fleet')
  })

  it('says so also when the person must sign in first', async () => {
    signedIn = false
    await openAt('/firmwares')
    fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'operator' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'test-only-password' } })
    signedIn = true
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('ADD has no page at that address. Fleet is shown.')).toBeTruthy()
  })
})

describe('a device that was moved to Spares', () => {
  it('is named in the empty search on the map and in the list, and found on Spares at once', async () => {
    await openAt('/fleet', 'Fleet')
    await screen.findByRole('region', { name: 'Pakistan device network map' })
    fireEvent.change(screen.getByLabelText('Search active fleet'), { target: { value: 'store-07' } })
    expect(await screen.findByText('No devices match these filters. 1 matching device is in Spares.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    expect(await screen.findByText('1 matching device is in Spares.')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /^Spares/ }))
    expect(await screen.findByRole('button', { name: 'Inspect ZONE-STORE-07' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search spare devices'), { target: { value: 'zzz' } })
    expect(await screen.findByText('Try a different search.')).toBeTruthy()
  })

  it('is not mentioned when no spare matches', async () => {
    await openAt('/fleet', 'Fleet')
    fireEvent.click(await screen.findByRole('button', { name: 'List' }))
    fireEvent.change(screen.getByLabelText('Search active fleet'), { target: { value: 'zzz' } })
    expect(await screen.findByText('Try a different search or state.')).toBeTruthy()
  })
})

describe('the top and the menu', () => {
  it.each([[103, '103'], [1000, '999+']])('shows %i open alerts as %s', async (count, shown) => {
    openAlerts = count
    await openAt('/fleet', 'Fleet')
    expect((await screen.findByLabelText(`${count} alerts need action`)).textContent).toBe(shown)
  })

  it('closes the More menu when Back changes the page behind it, and names the time zone there', async () => {
    await openAt('/fleet', 'Fleet')
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(within(await screen.findByRole('dialog', { name: 'More operations' })).getByText('All times are shown in PKT.')).toBeTruthy()
    fireEvent(window, new PopStateEvent('popstate', { state: window.history.state }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'More operations' })).toBeNull())
  })

  it('closes the More menu when the phone is turned and the window becomes wider', async () => {
    const listeners = new Set<() => void>()
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query,
      addEventListener: (_: string, listener: () => void) => { if (query === '(min-width: 761px)') listeners.add(listener) },
      removeEventListener: (_: string, listener: () => void) => { listeners.delete(listener) },
    }))
    await openAt('/fleet', 'Fleet')
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    await screen.findByRole('dialog', { name: 'More operations' })
    act(() => listeners.forEach((listener) => listener()))
    expect(screen.queryByRole('dialog', { name: 'More operations' })).toBeNull()
    expect(listeners.size).toBe(0)
  })
})
