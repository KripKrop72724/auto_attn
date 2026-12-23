import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'

// The tile about temporary administrator access names the machines.
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}

beforeEach(() => {
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('EventSource', EventSourceStub)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  queryClient.clear()
})

it.each([
  [undefined, 'Temporary administrator access'],
  [[], 'Temporary administrator access'],
  [['TEST-01'], 'Temporary access on TEST-01'],
  [['TEST-01', 'TEST-02', 'TEST-03'], 'Temporary access on TEST-01, TEST-02 and more'],
])('names the machines with temporary access (%s)', async (active_lease_devices, words) => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.includes('/api/v1/auth/session')) return json({ username: 'operator', csrf_token: 'csrf' })
    if (path === '/api/v1/overview') return json({ total: 3, online: 3, offline: 0, open_alerts: 0, active_leases: active_lease_devices?.length ?? 0, active_lease_devices })
    return json({ rows: [] })
  }))
  render(<App />)
  await waitFor(() => expect(screen.getByText('Enrollment leases').closest('article')?.textContent).toContain(words))
})
