import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device } from './types'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

const swat: Device = {
  connector_id: 'connector-swat', hardware_id: 'e0:72:a1:00:00:00', zone_id: 'ZONE-SWAT-01', zone_name: 'Swat',
  device_id: '1', display_name: 'Swat 01', state: 'ONLINE', connected: true, firmware_version: '2.7.3',
  onboarding_generation: 1, last_onboarded_at: null, last_seen_at: '2026-11-04T09:15:42Z',
  current_activity: 'Live capture', last_error_code: null, zkt: null,
}

const quetta: Device = { ...swat, connector_id: 'connector-quetta', hardware_id: 'e0:72:a1:00:00:01', zone_id: 'ZONE-QUETTA-01', zone_name: 'Quetta', display_name: 'Quetta 01' }
let fleet = [swat]

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input)
  if (path.includes('/api/v1/auth/session')) return json({ username: 'operator', csrf_token: 'csrf' })
  if (path === '/api/v1/overview') return json({ total: 1, online: 1, offline: 0, open_alerts: 0, active_leases: 0 })
  if (path === '/api/v1/devices') return json({ rows: fleet })
  if (/^\/api\/v1\/devices\/connector-swat$/.test(path)) return json(swat)
  if (/^\/api\/v1\/devices\/connector-quetta$/.test(path)) return json(quetta)
  if (path.endsWith('/users/refresh')) return json({ command_id: 'command-1', type: 'REFRESH_USERS', status: 'QUEUED', created_at: new Date().toISOString() })
  if (path.endsWith('/comm-key')) return json({ enabled: false, capabilities: {}, active_operation: null })
  return json({ rows: [] })
})

class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}

let clock = 0
// The first opening of a part of the program can take a while on a busy computer.
const patient = { timeout: 8_000 }
const signedOut = () => fetchMock.mock.calls.some(([input]) => String(input).endsWith('/auth/logout'))

beforeEach(() => {
  clock = 0
  fleet = [swat]
  fetchMock.mockClear()
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', EventSourceStub)
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  queryClient.clear()
})

const openList = async () => {
  await screen.findByRole('heading', { name: 'Fleet', level: 1 }, patient)
  fireEvent.click(await screen.findByRole('button', { name: 'List' }))
  return screen.findByRole('button', { name: 'Inspect Swat 01' })
}

describe('double clicks around a window', { timeout: 20_000 }, () => {
  it('does not sign out or change the page with the second press on the X', async () => {
    window.history.replaceState({}, '', '/fleet/connector-swat')
    render(<App />)
    const drawer = await screen.findByRole('dialog', { name: 'Swat 01' }, patient)
    const real = performance.now.bind(performance)
    vi.spyOn(performance, 'now').mockImplementation(() => real() + clock)
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close dialog' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    fireEvent.click(screen.getByRole('button', { name: 'Alerts' }))
    expect(signedOut()).toBe(false)
    expect(window.location.pathname).toBe('/fleet')
    clock += 700
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    await screen.findByLabelText('Username', undefined, patient)
    expect(signedOut()).toBe(true)
  })

  it('lets a press somewhere else through at once after a window has closed', async () => {
    window.history.replaceState({}, '', '/fleet/connector-swat')
    render(<App />)
    const drawer = await screen.findByRole('dialog', { name: 'Swat 01' }, patient)
    const press = (target: HTMLElement, clientX: number, clientY: number) => {
      fireEvent(target, new MouseEvent('pointerdown', { bubbles: true, clientX, clientY }))
      fireEvent.click(target)
    }
    press(within(drawer).getByRole('button', { name: 'Close dialog' }), 1414, 14)
    // The second press of a double click: same spot, but now over "Sign out".
    press(await screen.findByRole('button', { name: 'Sign out' }), 1415, 13)
    expect(signedOut()).toBe(false)
    expect(window.location.pathname).toBe('/fleet')
    press(screen.getByRole('button', { name: 'Alerts' }), 90, 320)
    await waitFor(() => expect(window.location.pathname).toBe('/alerts'))
  })

  it('closes a device opened with a double click with one press on the X', async () => {
    render(<App />)
    const row = await openList()
    const index = (window.history.state as { idx?: number }).idx as number
    fireEvent.click(row)
    fireEvent.click(row)
    const drawer = await screen.findByRole('dialog', { name: 'Swat 01' }, patient)
    expect((window.history.state as { idx?: number }).idx).toBe(index + 1)
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect((window.history.state as { idx?: number }).idx).toBe(index)
  })

  it('adds one Back step when a busy computer brings both presses before the page is drawn again', async () => {
    render(<App />)
    const row = await openList()
    const index = (window.history.state as { idx?: number }).idx as number
    // Inside one act() nothing is drawn between the two presses.
    await act(async () => {
      row.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      row.click()
    })
    const drawer = await screen.findByRole('dialog', { name: 'Swat 01' }, patient)
    expect((window.history.state as { idx?: number }).idx).toBe(index + 1)
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
    expect((window.history.state as { idx?: number }).idx).toBe(index)
  })

  it('closes with one press when another device was pressed before the window of the first one was there', async () => {
    fleet = [swat, quetta]
    render(<App />)
    const row = await openList()
    const index = (window.history.state as { idx?: number }).idx as number
    await act(async () => {
      row.click()
      await new Promise((resolve) => setTimeout(resolve, 0))
      screen.getByRole('button', { name: 'Inspect Quetta 01', hidden: true }).click()
    })
    const drawer = await screen.findByRole('dialog', { name: 'Quetta 01' }, patient)
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect((window.history.state as { idx?: number }).idx).toBe(index)
  })

  it('stays in ADD when the device of a saved link is pressed again in the list before it is closed', async () => {
    window.history.replaceState({}, '', '/fleet/connector-swat')
    render(<App />)
    const drawer = await screen.findByRole('dialog', { name: 'Swat 01' }, patient)
    fireEvent.click(await screen.findByRole('button', { name: 'List', hidden: true }))
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect Swat 01', hidden: true }))
    const step = vi.spyOn(window.history, 'go')
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close dialog' }))
    await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
    expect(step).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('messages in the corner', { timeout: 20_000 }, () => {
  it('closes a success message with a press on its text, a moment after the press', async () => {
    window.history.replaceState({}, '', '/fleet/connector-swat')
    render(<App />)
    const drawer = await screen.findByRole('dialog', { name: 'Swat 01' }, patient)
    fireEvent.click(await within(drawer).findByRole('tab', { name: 'Controls' }))
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Request verified reread' }))
    const text = await screen.findByText('A complete terminal user reread was requested.')
    fireEvent.click(text)
    // Still there for the second press of a double click, but already fading.
    expect(text.closest('.toast')?.className).toContain('is-leaving')
    await waitFor(() => expect(screen.queryByText('A complete terminal user reread was requested.')).toBeNull())
  })

  it('keeps an error message until its X is pressed, so its words can be marked and copied', async () => {
    window.history.replaceState({}, '', '/fleet/connector-missing')
    render(<App />)
    const text = await screen.findByText('ADD has no device at that link. It may have been removed.', undefined, patient)
    fireEvent.click(text)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)) })
    expect(screen.getByText('ADD has no device at that link. It may have been removed.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    expect(screen.queryByText('ADD has no device at that link. It may have been removed.')).toBeNull()
  })
})
