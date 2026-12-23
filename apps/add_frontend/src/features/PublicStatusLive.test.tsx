import { act, cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublicStatusSnapshot } from '../publicStatus'
import PublicStatus from './PublicStatus'

class Stream extends EventTarget {
  static CLOSED = 2
  static opened: Stream[] = []
  readyState = 1
  close = vi.fn(() => { this.readyState = 2 })
  constructor(readonly url: string) {
    super()
    Stream.opened.push(this)
  }
}

const NOW = new Date('2026-10-24T11:30:00Z') // 4:30 PM in Pakistan

const snapshot = (updatedAt: Date, offline = 1): PublicStatusSnapshot => ({
  updated_at: updatedAt.toISOString(),
  total: 2,
  online: 2 - offline,
  offline,
  zones: [
    { zone: 'life', name: 'Life', total: 2, online: 2 - offline, offline },
    { zone: 'health', name: 'Health', total: 0, online: 0, offline: 0 },
  ],
  devices: [
    { name: 'Building 9 · Device 1', location: 'Building 9', unit: 'Device 1', zone: 'life', code: 'LF-ZONE-BLD9-01', status: 'online', since: '2026-10-22T04:00:00Z', reason_code: null, reason: null, reason_detail: null },
    { name: 'Building 9 · Device 3', location: 'Building 9', unit: 'Device 3', zone: 'life', code: 'LF-ZONE-BLD9-03', status: offline ? 'offline' : 'online', since: '2026-10-23T04:00:00Z', reason_code: null, reason: null, reason_detail: null },
  ],
})

const label = () => screen.getByRole('status').textContent
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const send = (body: PublicStatusSnapshot) => act(() => {
  Stream.opened.at(-1)!.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(body) }))
})
const show = async (answer: () => Response | Promise<Response>) => {
  const fetchMock = vi.fn(async () => answer())
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', Stream)
  render(<PublicStatus />)
  await pass(0)
  return fetchMock
}

beforeEach(() => {
  Stream.opened = []
  vi.useFakeTimers({ now: NOW })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('public status page: keeping itself up to date', () => {
  it('opens a new line and stays Live after ADD restarted', async () => {
    const fetchMock = await show(() => new Response(JSON.stringify(snapshot(new Date()))))
    send(snapshot(new Date()))
    expect(label()).toBe('Live')
    expect(Stream.opened).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    Stream.opened[0].readyState = Stream.CLOSED // an error answer such as 502 ends the line for good
    await pass(60_000)
    expect(Stream.opened).toHaveLength(2)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(label()).toBe('Live')
    send(snapshot(new Date(), 0))
    within(screen.getByRole('region', { name: 'Life' })).getByText('All online')
  })

  it('asks by itself when an open line goes silent, and replaces the line after a while', async () => {
    const fetchMock = await show(() => new Response(JSON.stringify(snapshot(new Date()))))
    send(snapshot(new Date()))
    await pass(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(Stream.opened).toHaveLength(1)
    await pass(60_000)
    expect(Stream.opened).toHaveLength(2)
    expect(Stream.opened[0].close).toHaveBeenCalled()
    expect(label()).toBe('Live')
  })

  it('leaves a line that keeps talking alone', async () => {
    const fetchMock = await show(() => new Response(JSON.stringify(snapshot(new Date()))))
    for (let i = 0; i < 6; i += 1) {
      send(snapshot(new Date()))
      await pass(30_000)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(Stream.opened).toHaveLength(1)
  })

  it('closes the line and stops asking when the page is left', async () => {
    const fetchMock = await show(() => new Response(JSON.stringify(snapshot(new Date()))))
    cleanup()
    await pass(300_000)
    expect(Stream.opened[0].close).toHaveBeenCalled()
    expect(Stream.opened).toHaveLength(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('public status page: old figures', () => {
  it('names the day, warns above the numbers and stops the running times', async () => {
    await show(() => new Response(JSON.stringify(snapshot(new Date(+NOW - 26 * 3_600_000)))))
    expect(label()).toBe('Updates delayed')
    screen.getByText('Updated yesterday, 2:30 PM')
    expect(screen.getByRole('alert').textContent)
      .toBe('No new information since yesterday, 2:30 PM. The figures below may be out of date.')
    // The day stays in the row; only the length of time stands still at the last news.
    const row = screen.getByText('Building 9 · Device 3').closest('li')!
    expect(row.textContent).toContain('Since yesterday, 9:00 AM · 5 h 30 min')
  })

  it('shows no warning while the figures are fresh, and takes it away when news arrives', async () => {
    let updatedAt = +NOW - 10 * 60_000
    await show(() => new Response(JSON.stringify(snapshot(new Date(updatedAt)))))
    screen.getByRole('alert')
    updatedAt = +NOW
    send(snapshot(NOW))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(label()).toBe('Live')
    screen.getByText('Updated 4:30 PM')
  })
})

describe('public status page: a wrong computer clock', () => {
  const answerFrom = (server: () => number) => () => new Response(
    JSON.stringify(snapshot(new Date(server()))), { headers: { Date: new Date(server()).toUTCString() } })

  it('stays Live with the right lengths of time when the computer is 10 minutes fast', async () => {
    await show(answerFrom(() => Date.now() - 10 * 60_000))
    expect(label()).toBe('Live')
    expect(screen.queryByRole('alert')).toBeNull()
    // 1 day 7 h 20 min by ADD's clock.
    expect(screen.getByText('Building 9 · Device 3').closest('li')!.textContent).toContain('1 day 7 h')
  })

  it('still notices old figures when the computer is 10 minutes slow', async () => {
    const server = +NOW + 10 * 60_000
    await show(() => new Response(JSON.stringify(snapshot(new Date(server - 5 * 60_000))), { headers: { Date: new Date(server).toUTCString() } }))
    expect(label()).toBe('Updates delayed')
  })

  it.each([
    ['slow', -10],
    ['fast', 10],
  ])('judges the figures rightly after a clock that was 10 minutes %s is corrected', async (_name, minutes) => {
    let server = +NOW
    let answering = true
    vi.setSystemTime(server + minutes * 60_000)
    await show(() => answering ? answerFrom(() => server)() : new Response('', { status: 502 }))
    expect(label()).toBe('Live')

    server += 30_000
    vi.setSystemTime(server) // the computer gets the right time while the page is open
    send(snapshot(new Date(server)))
    await pass(15_000)
    expect(label()).toBe('Live')
    expect(screen.queryByRole('alert')).toBeNull()

    answering = false // ADD goes away: the warning comes after two minutes, not after twelve
    await pass(150_000)
    expect(label()).toBe('Updates delayed')
  })

  it('still asks by itself when the clock is set back while the line is dead', async () => {
    const fetchMock = await show(() => new Response(JSON.stringify(snapshot(new Date()))))
    send(snapshot(new Date()))
    vi.setSystemTime(+NOW - 10 * 60_000)
    await pass(60_000)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1)
  })
})

describe('public status page: read aloud', () => {
  it('announces Live and the number of offline devices, never the time', async () => {
    await show(() => new Response(JSON.stringify(snapshot(new Date()))))
    expect(screen.getByText(/^Updated /).closest('[aria-live], [role="status"]')).toBeNull()
    const spoken = screen.getByText('1 of 2 devices are offline.')
    expect(spoken.getAttribute('aria-live')).toBe('polite')
    send(snapshot(new Date(), 0))
    expect(spoken.textContent).toBe('0 of 2 devices are offline.')
  })

  it('explains the time and the reason of an offline device', async () => {
    await show(() => new Response(JSON.stringify(snapshot(new Date()))))
    screen.getByText(/the time is when its attendance stopped and the reason is the latest one found\./)
  })
})
