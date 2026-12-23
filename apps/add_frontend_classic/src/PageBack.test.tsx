import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
const device = (id: string, name: string): Device => ({
  connector_id: id, hardware_id: `hw-${id}`, zone_id: name, zone_name: name, device_id: id, display_name: name,
  state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: new Date().toISOString(), current_activity: 'Live capture', last_error_code: null, zkt: null,
})
const fleet = [device('connector-a', 'ZONE-TEST-01'), device('connector-b', 'ZONE-TEST-02')]
const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  const path = String(input)
  if (path.includes('/api/v1/auth/session')) return json({ username: 'operator', csrf_token: 'csrf' })
  if (path.includes('/api/v1/auth/')) return json({ username: 'operator', csrf_token: 'csrf' })
  if (path === '/api/v1/overview') return json({ total: 2, online: 2, offline: 0, open_alerts: 0, active_leases: 0 })
  if (path === '/api/v1/devices') return json({ rows: fleet })
  const row = fleet.find((item) => path === `/api/v1/devices/${item.connector_id}`)
  if (row) return json(row)
  if (path.includes('/identity-conflicts')) return json({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
  if (path.includes('/user-deletion-jobs/latest')) return json({ job: null })
  return json({ rows: [] })
})
class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}

const menu = (name: RegExp) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Primary navigation' })).getByRole('link', { name }))
const back = () => window.history.back()
const usersSearch = () => screen.findByLabelText(/Search user name, user ID, or UID/) as Promise<HTMLInputElement>
const historySearch = () => screen.findByLabelText('Search release history') as Promise<HTMLInputElement>
const type = async (box: Promise<HTMLInputElement>, value: string) => fireEvent.change(await box, { target: { value } })

describe('Back brings the search back', () => {
  beforeEach(() => {
    deviceSnapshots.clear()
    queryClient.clear()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal('EventSource', EventSourceStub)
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/fleet')
  })

  it('on Users, also when another machine was open in between', async () => {
    window.history.replaceState(null, '', '/users/connector-a')
    render(<App />)
    await type(usersSearch(), 'Dar')
    fireEvent.change(screen.getByLabelText('Identity completeness'), { target: { value: 'COMPLETE' } })
    menu(/^Alerts/)
    await screen.findByRole('heading', { name: 'Alerts', level: 1 })
    menu(/^Users/)
    await waitFor(() => expect(window.location.pathname).toBe('/users'))
    const choice = await waitFor(() => {
      const found = [...document.querySelectorAll<HTMLButtonElement>('.terminal-picker-results [role="option"]')].find((item) => item.textContent?.includes('ZONE-TEST-02'))
      expect(found).toBeTruthy()
      return found as HTMLButtonElement
    })
    fireEvent.click(choice)
    await waitFor(() => expect(window.location.pathname).toBe('/users/connector-b'))
    expect((await usersSearch()).value).toBe('')
    menu(/^Alerts/)
    await screen.findByRole('heading', { name: 'Alerts', level: 1 })

    // Back over machine B, the empty Users page and Alerts to machine A.
    fetchMock.mockClear()
    window.history.go(-4)
    await waitFor(() => expect(window.location.pathname).toBe('/users/connector-a'))
    // The list is asked for a moment after opening: by then a page that began with machine B would have emptied the boxes.
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => /connector-a\/users\?/.test(String(input)))).toBe(true))
    const asked = fetchMock.mock.calls.map(([input]) => String(input)).find((path) => /connector-a\/users\?/.test(path))
    expect(asked).toContain('q=Dar')
    expect((await usersSearch()).value).toBe('Dar')
    expect((screen.getByLabelText('Identity completeness') as HTMLSelectElement).value).toBe('COMPLETE')
    // Only the name that signed in is kept in the browser.
    expect([...Object.keys(window.localStorage), ...Object.keys(window.sessionStorage)]).toEqual(['add:last-username'])
  })

  it('in Release history, after another tab and after another page; the menu opens it fresh', async () => {
    // Not the first page of the visit: a Back step without a mark would share its memory with that one.
    window.history.replaceState(null, '', '/alerts')
    render(<App />)
    await screen.findByRole('heading', { name: 'Alerts', level: 1 })
    menu(/^Attendance/)
    fireEvent.click(await screen.findByRole('tab', { name: 'Release history' }))
    await type(historySearch(), 'Khan')
    fireEvent.click(screen.getByRole('tab', { name: 'All events' }))
    await waitFor(() => expect(screen.queryByLabelText('Search release history')).toBeNull())
    fireEvent.click(screen.getByRole('tab', { name: 'Release history' }))
    expect((await historySearch()).value).toBe('Khan')

    menu(/^Alerts/)
    await screen.findByRole('heading', { name: 'Alerts', level: 1 })
    back()
    expect((await historySearch()).value).toBe('Khan')

    menu(/^Alerts/)
    await screen.findByRole('heading', { name: 'Alerts', level: 1 })
    menu(/^Attendance/)
    fireEvent.click(await screen.findByRole('tab', { name: 'Release history' }))
    expect((await historySearch()).value).toBe('')
  })

  it('but not after signing out', async () => {
    window.history.replaceState(null, '', '/users/connector-a')
    render(<App />)
    await type(usersSearch(), 'Dar')
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    const password = await screen.findByLabelText(/^Password/)
    fireEvent.change(screen.getByLabelText(/^Username/), { target: { value: 'operator' } })
    fireEvent.change(password, { target: { value: 'made-up' } })
    fireEvent.submit(password.closest('form') as HTMLFormElement)
    expect((await usersSearch()).value).toBe('')
  })
})
