import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'

vi.mock('./features/Monitoring', () => ({
  AlertsView: () => { throw new TypeError('Failed to fetch dynamically imported module: /assets/Monitoring-old.js') },
}))

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
class Stream { static CLOSED = 2; readyState = 1; addEventListener() {} close() {} }
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

let page: () => Promise<Response>
let asked: number
const reload = vi.fn()

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  window.history.replaceState({}, '', '/alerts')
  // jsdom cannot reload: the same address, with a reload that only counts.
  const { href, origin, protocol, host, hostname, port, pathname, search, hash } = window.location
  vi.stubGlobal('location', { href, origin, protocol, host, hostname, port, pathname, search, hash, reload, assign: vi.fn(), replace: vi.fn() })
  asked = 0
  reload.mockClear()
  vi.stubGlobal('EventSource', Stream)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === href) { asked += 1; return page() }
    return String(input).includes('/auth/session') ? json({ username: 'admin', csrf_token: 'x' }) : json({ rows: [] })
  }))
})

afterEach(() => {
  cleanup()
  queryClient.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it('a page opened while ADD is away opens by itself when ADD is back, and is loaded once', async () => {
  page = () => Promise.reject(new TypeError('Failed to fetch'))
  render(<App />)
  expect(await screen.findByRole('heading', { name: 'This page could not be loaded' })).toBeTruthy()
  await pass(6000)
  expect(asked).toBe(2)
  page = async () => new Response('', { status: 502 })
  await pass(5000)
  expect(asked).toBe(3)
  expect(reload).not.toHaveBeenCalled()
  page = async () => new Response('<html></html>')
  await pass(5000)
  expect(reload).toHaveBeenCalledTimes(1)
  await pass(20000)
  expect(asked).toBe(4)
  expect(reload).toHaveBeenCalledTimes(1)
})

it('stops asking when the person leaves the page', async () => {
  page = async () => new Response('', { status: 502 })
  const { unmount } = render(<App />)
  expect(await screen.findByRole('heading', { name: 'This page could not be loaded' })).toBeTruthy()
  await pass(200)
  unmount()
  await pass(20000)
  expect(asked).toBe(1)
  expect(reload).not.toHaveBeenCalled()
})
