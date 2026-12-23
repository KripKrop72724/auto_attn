import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device, Overview } from './types'

// Light stand-ins for two pages: these tests are about what the frame hands them, and how often.
const pages = vi.hoisted(() => ({ alertRevisions: [] as number[], alertDraws: 0, userRevisions: [] as number[], broken: '' }))
vi.mock('./features/Monitoring', () => ({
  AlertsView: ({ revision }: { revision: number }) => {
    if (pages.broken) throw new TypeError(pages.broken)
    pages.alertDraws += 1
    pages.alertRevisions.push(revision)
    return <h1>Alerts page</h1>
  },
}))
vi.mock('./features/UsersWorkspace', () => ({
  UsersView: ({ revision }: { revision: number }) => { pages.userRevisions.push(revision); return <h1>Users page</h1> },
}))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const badGateway = () => new Response('<html>502</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })

const device = {
  connector_id: 'connector-one', hardware_id: 'e0:72:a1:00:00:01', zone_id: 'ZONE-SWAT-01', zone_name: 'Swat', device_id: '1',
  display_name: 'Swat 01', state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: '2026-12-01T10:00:00Z', current_activity: null, last_error_code: null, zkt: null,
} as unknown as Device
const overview: Overview = { total: 4, online: 2, offline: 2, open_alerts: 3, open_unacknowledged_alerts: 3, active_leases: 0, ords_delivery: { backlog: 1200, pending: 1100 } } as unknown as Overview

type Answer = () => Response | Promise<Response>
let answers: Record<string, Answer>
const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
  const path = String(input)
  const answer = answers[path]
  return answer ? answer() : json({ rows: [] })
})
const calls = (path: string) => fetchMock.mock.calls.filter(([input]) => String(input) === path).length
const never = () => new Promise<Response>(() => undefined)

class Stream {
  static latest: Stream | null = null
  static CLOSED = 2
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  onerror: (() => void) | null = null
  listeners = new Map<string, Array<(event?: unknown) => void>>()
  constructor() { Stream.latest = this }
  addEventListener(name: string, listener: (event?: unknown) => void) { this.listeners.set(name, [...(this.listeners.get(name) || []), listener]) }
  close() {}
  emit(name: string, data?: unknown) { this.listeners.get(name)?.forEach((listener) => listener(data === undefined ? undefined : { data: JSON.stringify(data) })) }
}
const stream = () => Stream.latest as Stream
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const openAt = async (path: string, heading: string) => {
  window.history.replaceState({}, '', path)
  render(<App />)
  await screen.findByRole('heading', { name: heading, level: 1 })
  await waitFor(() => expect(Stream.latest).toBeTruthy())
  act(() => stream().onopen?.())
  await pass(200)
}
const signIn = async () => {
  fireEvent.change(await screen.findByLabelText('Password'), { target: { value: 'test-only-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
}
const ENDED = /Your sign-in has ended\. Sign in again to go on where you were\./

beforeEach(() => {
  answers = {
    '/api/v1/auth/session': () => json({ username: 'operator-one', csrf_token: 'csrf' }),
    '/api/v1/auth/login': () => json({ username: 'operator-one', csrf_token: 'csrf-2' }),
    '/api/v1/auth/logout': () => json({ ok: true }),
    '/api/v1/devices': () => json({ rows: [device] }),
    '/api/v1/overview': () => json(overview),
    '/api/v1/overview?sections=fleet': () => json({ detail: 'Not now' }, 503),
  }
  Object.assign(pages, { alertRevisions: [], alertDraws: 0, userRevisions: [], broken: '' })
  fetchMock.mockClear()
  deviceSnapshots.clear()
  queryClient.clear()
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', Stream)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  queryClient.clear()
  Stream.latest = null
})

describe('opening ADD', () => {
  it('waits for ADD instead of asking for a password when the first check fails', async () => {
    answers['/api/v1/auth/session'] = badGateway
    render(<App />)
    expect((await screen.findByText('ADD is not answering yet. Trying again…')).getAttribute('role')).toBe('status')
    expect(screen.queryByLabelText('Password')).toBeNull()
    answers['/api/v1/auth/session'] = () => json({ username: 'operator-one', csrf_token: 'csrf' })
    window.history.replaceState({}, '', '/fleet')
    await pass(3_100)
    expect(await screen.findByRole('heading', { name: 'Fleet', level: 1 })).toBeTruthy()
  })

  it('says that ADD is slow when no answer comes for ten seconds', async () => {
    answers['/api/v1/auth/session'] = never
    render(<App />)
    expect(screen.getByText('Opening Attendance Device Dashboard…')).toBeTruthy()
    await pass(10_100)
    expect(screen.getByText('Still opening. ADD is slow to answer…')).toBeTruthy()
  })

  it('shows the plain sign-in page at once to a person who is not signed in', async () => {
    answers['/api/v1/auth/session'] = () => json({ detail: 'Not signed in.' }, 401)
    render(<App />)
    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(screen.queryByText(ENDED)).toBeNull()
  })

  it('fills the Alerts number and the device tiles before the big figures arrive', async () => {
    answers['/api/v1/overview'] = () => json({ detail: 'Figures are not ready' }, 503)
    answers['/api/v1/overview?sections=fleet'] = () => json({ ...overview, open_unacknowledged_alerts: 2, ords_delivery: undefined })
    await openAt('/fleet', 'Fleet')
    expect(await screen.findByLabelText('2 alerts need action')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Fleet availability: 50%/ })).toBeTruthy()
    const queue = () => screen.getByText('ORDS delivery queue').closest('.metric-card') as HTMLElement
    expect(within(queue()).getByText('—')).toBeTruthy()
    // ADD asks three times before it gives up.
    await pass(4_000)
    // The numbers on show are new, so the yellow box does not call them old.
    expect(await screen.findByText('Some numbers could not be loaded.')).toBeTruthy()
    expect(screen.queryByText('Showing the last loaded numbers. The latest refresh failed.')).toBeNull()
    // Once the full figures have come, the short question is not asked again.
    answers['/api/v1/overview'] = () => json(overview)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByLabelText('3 alerts need action')).toBeTruthy()
    expect(within(queue()).getByText('1,200')).toBeTruthy()
    const short = calls('/api/v1/overview?sections=fleet')
    act(() => stream().emit('heartbeat'))
    await pass(16_000)
    expect(calls('/api/v1/overview?sections=fleet')).toBe(short)
  })
})

describe('end of a sign-in', () => {
  it('says why the sign-in page came, also after a wrong password, until the person is in again', async () => {
    await openAt('/fleet', 'Fleet')
    act(() => { window.dispatchEvent(new Event('add:session-expired')) })
    expect(await screen.findByText(ENDED)).toBeTruthy()
    answers['/api/v1/auth/login'] = () => json({ detail: 'Invalid username or password.' }, 401)
    await signIn()
    expect(await screen.findByText('Invalid username or password.')).toBeTruthy()
    expect(screen.getByText(ENDED)).toBeTruthy()
    answers['/api/v1/auth/login'] = () => json({ username: 'operator-one', csrf_token: 'csrf-2' })
    // The big figures are held back: the old ones must not stand in for them.
    answers['/api/v1/overview'] = never
    await signIn()
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    expect(screen.getAllByText('Loading…').length).toBeGreaterThan(0)
    expect(screen.queryByText('50%')).toBeNull()
    expect(screen.queryByLabelText('3 alerts need action')).toBeNull()
    // Signing out on purpose needs no note.
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(screen.queryByText(ENDED)).toBeNull()
  })

  it('stays on the page and says so when Sign out did not work', async () => {
    await openAt('/fleet', 'Fleet')
    answers['/api/v1/auth/logout'] = badGateway
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await screen.findByText('Sign out did not work. You are still signed in. Try again.')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Fleet', level: 1 })).toBeTruthy()
    expect(screen.getByText('50%')).toBeTruthy()
    // Still signed in, so a sign-in that ends later is explained again.
    act(() => { window.dispatchEvent(new Event('add:session-expired')) })
    expect(await screen.findByText(ENDED)).toBeTruthy()
  })

  it('sends one request while Sign out works, and an ended session also leads to the sign-in page', async () => {
    await openAt('/fleet', 'Fleet')
    let answer: (value: Response) => void = () => undefined
    answers['/api/v1/auth/logout'] = () => new Promise<Response>((resolve) => { answer = resolve })
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    const busy = await screen.findByRole('button', { name: 'Signing out' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    fireEvent.click(busy)
    expect(calls('/api/v1/auth/logout')).toBe(1)
    await act(async () => { answer(json({ detail: 'Not signed in.' }, 401)) })
    expect(await screen.findByLabelText('Password')).toBeTruthy()
    expect(screen.queryByText(ENDED)).toBeNull()
  })
})

describe('while ADD does not answer', () => {
  it('tells it once, marks the top bar and the box, and the button shows that it works', async () => {
    await openAt('/fleet', 'Fleet')
    expect(screen.getByText('Live transport').closest('.live-sync')?.getAttribute('title')).toMatch(/^Last news from ADD at .+ PKT\.$/)
    expect(await screen.findByText('50%')).toBeTruthy()
    answers['/api/v1/devices'] = badGateway
    act(() => stream().emit('heartbeat'))
    const sentence = 'ADD is not answering right now. Try again in a minute.'
    const toast = () => document.querySelector('.toast')
    await waitFor(() => expect(toast()?.textContent).toContain(sentence), { timeout: 9_000 })
    const sign = screen.getByText('Updates delayed')
    expect(sign.closest('.live-sync')?.className).toContain('connection-stale')
    expect(sign.closest('.live-sync')?.getAttribute('title')).toBe('New numbers arrive late at the moment. ADD keeps asking for them by itself.')
    expect(screen.queryByText('Live transport')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }))
    const before = calls('/api/v1/devices')
    act(() => stream().emit('heartbeat'))
    await pass(9_000)
    expect(calls('/api/v1/devices')).toBeGreaterThan(before)
    expect(toast()).toBeNull()

    let answer: (value: Response) => void = () => undefined
    answers['/api/v1/devices'] = () => new Promise<Response>((resolve) => { answer = resolve })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect((await screen.findByRole('button', { name: 'Trying…' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { answer(json({ rows: [device] })) })
    expect(await screen.findByText('Live transport')).toBeTruthy()
    expect(screen.queryByText('Updates delayed')).toBeNull()

    // A new outage is told again.
    answers['/api/v1/devices'] = badGateway
    act(() => stream().emit('heartbeat'))
    await waitFor(() => expect(toast()?.textContent).toContain(sentence), { timeout: 9_000 })
  }, 40_000)

  it('does not call numbers missing that are still on the screen', async () => {
    await openAt('/fleet', 'Fleet')
    expect(await screen.findByText('50%')).toBeTruthy()
    answers['/api/v1/overview'] = badGateway
    act(() => stream().emit('heartbeat'))
    await pass(20_000)
    expect(await screen.findByText('Showing the last loaded numbers. The latest refresh failed.')).toBeTruthy()
    expect(screen.getByText('50%')).toBeTruthy()
    expect(screen.queryByText('Fleet metrics could not be loaded.')).toBeNull()
  })

  it('asks again by itself when one answer got lost', async () => {
    let first = true
    const lost = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/v1/devices' && first) {
        first = false
        void fetchMock(input, init)
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))
      }
      return fetchMock(input, init)
    })
    vi.stubGlobal('fetch', lost)
    await openAt('/fleet', 'Fleet')
    for (let turn = 0; turn < 8; turn += 1) { act(() => stream().emit('heartbeat')); await pass(10_000) }
    expect(calls('/api/v1/devices')).toBe(1)
    for (let turn = 0; turn < 2; turn += 1) { act(() => stream().emit('heartbeat')); await pass(10_000) }
    expect(calls('/api/v1/devices')).toBeGreaterThan(1)
    expect(screen.getByRole('tab', { name: /Active fleet 1 device/ })).toBeTruthy()
  }, 20_000)
})

describe('how often the frame asks', () => {
  it('loads the device list every 15 seconds on other pages, and at once when Fleet opens', async () => {
    await openAt('/alerts', 'Alerts page')
    await waitFor(() => expect(calls('/api/v1/devices')).toBe(1))
    for (let second = 0; second < 13; second += 1) { act(() => stream().emit('heartbeat')); await pass(1_000) }
    expect(calls('/api/v1/devices')).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Fleet' }))
    await pass(100)
    expect(calls('/api/v1/devices')).toBe(2)
    act(() => stream().emit('heartbeat'))
    await pass(3_200)
    expect(calls('/api/v1/devices')).toBe(3)
  })

  it('does not draw the open page again for a message about a device alone', async () => {
    await openAt('/alerts', 'Alerts page')
    await waitFor(() => expect(calls('/api/v1/devices')).toBe(1))
    await pass(500)
    const draws = pages.alertDraws
    for (let message = 0; message < 6; message += 1) { act(() => stream().emit('heartbeat')); await pass(300) }
    expect(pages.alertDraws).toBe(draws)
    act(() => stream().emit('log'))
    await pass(300)
    expect(pages.alertDraws).toBeGreaterThan(draws)
  })

  it('reads the people again only for the machine that is open', async () => {
    await openAt('/users/connector-one', 'Users page')
    await pass(300)
    const revision = pages.userRevisions.at(-1)
    act(() => { stream().emit('users', { connector_id: 'connector-two' }); stream().emit('identity_conflict', { connector_id: 'connector-two' }) })
    await pass(300)
    expect(pages.userRevisions.at(-1)).toBe(revision)
    act(() => stream().emit('identity_conflict', { connector_id: 'connector-one' }))
    await pass(300)
    expect(pages.userRevisions.at(-1)).toBe((revision ?? 0) + 1)
  })
})

describe('Alerts list and its red number', () => {
  it('reads the number at once when somebody acts on an alert', async () => {
    await openAt('/alerts', 'Alerts page')
    expect(await screen.findByLabelText('3 alerts need action')).toBeTruthy()
    const before = calls('/api/v1/overview')
    const revision = pages.alertRevisions.at(-1) ?? 0
    answers['/api/v1/overview'] = () => json({ ...overview, open_unacknowledged_alerts: 2 })
    act(() => stream().emit('alert', { id: 7 }))
    await pass(300)
    expect(calls('/api/v1/overview')).toBe(before + 1)
    expect(await screen.findByLabelText('2 alerts need action')).toBeTruthy()
    expect(pages.alertRevisions.at(-1)).toBeGreaterThan(revision)
  })

  it('reads the list again when the number changed for another reason', async () => {
    await openAt('/alerts', 'Alerts page')
    expect(await screen.findByLabelText('3 alerts need action')).toBeTruthy()
    const revision = pages.alertRevisions.at(-1) ?? 0
    answers['/api/v1/overview'] = () => json({ ...overview, open_unacknowledged_alerts: 2 })
    act(() => stream().emit('heartbeat'))
    // Shorter than a minute since the list opened: no safety refresh takes part.
    await act(async () => { window.dispatchEvent(new Event('add:alerts-changed')) })
    expect(await screen.findByLabelText('2 alerts need action')).toBeTruthy()
    expect(pages.alertRevisions.at(-1)).toBe(revision + 1)
    // The same number again: the list stays as it is.
    await act(async () => { window.dispatchEvent(new Event('add:alerts-changed')) })
    await pass(300)
    expect(pages.alertRevisions.at(-1)).toBe(revision + 1)
  })
})

describe('a page file that is gone after an ADD update', () => {
  const openBroken = async (message: string) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const reload = vi.fn()
    // jsdom cannot reload: the same address, with a reload that only counts.
    const { href, origin, protocol, host, hostname, port, pathname, search, hash } = window.location
    vi.stubGlobal('location', { href, origin, protocol, host, hostname, port, pathname, search, hash, reload, assign: vi.fn(), replace: vi.fn() })
    pages.broken = message
    render(<App />)
    return reload
  }
  const GONE = 'Failed to fetch dynamically imported module: /assets/Monitoring-old.js'

  it('loads the same address again, once', async () => {
    window.history.replaceState({}, '', '/alerts')
    const reload = await openBroken(GONE)
    expect(await screen.findByRole('heading', { name: 'This page could not be loaded' })).toBeTruthy()
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    expect(window.history.state).toMatchObject({ addReloadedOnce: true })
    cleanup()
    // The file is still missing after the reload: no second try, a sentence and the way back.
    const again = await openBroken(GONE)
    expect(await screen.findByText('ADD may have been updated. Press “Return to Fleet” to go on.')).toBeTruthy()
    await pass(500)
    expect(again).not.toHaveBeenCalled()
    expect(screen.getByRole('link', { name: 'Return to Fleet' }).className).toBe('button primary')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('does not reload while ADD gives no answer', async () => {
    window.history.replaceState({}, '', '/alerts')
    const here = window.location.href
    answers[here] = badGateway
    const reload = await openBroken(GONE)
    expect(await screen.findByRole('heading', { name: 'This page could not be loaded' })).toBeTruthy()
    await pass(500)
    expect(calls(here)).toBe(1)
    expect(reload).not.toHaveBeenCalled()
  })

  it('shows any other fault as before', async () => {
    window.history.replaceState({}, '', '/alerts')
    const reload = await openBroken('Something else')
    expect(await screen.findByRole('heading', { name: 'This workspace could not be opened' })).toBeTruthy()
    expect(screen.getByText('Something else')).toBeTruthy()
    await pass(300)
    expect(reload).not.toHaveBeenCalled()
  })
})
