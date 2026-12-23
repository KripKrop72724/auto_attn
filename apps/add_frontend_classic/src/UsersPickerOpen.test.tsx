import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device } from './types'

configure({ asyncUtilTimeout: 15_000 })
vi.setConfig({ testTimeout: 60_000 })
afterAll(() => { configure({ asyncUtilTimeout: 1000 }); vi.resetConfig() })

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const device = (id: string, name: string): Device => ({
  connector_id: id, hardware_id: `hw-${id}`, zone_id: name, zone_name: name, device_id: id, display_name: name,
  state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: new Date().toISOString(), current_activity: 'Live capture', last_error_code: null, zkt: null,
})
const fleet = [device('connector-a', 'ZONE-TEST-01'), device('connector-b', 'ZONE-TEST-02')]
class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}

describe('choosing a machine on Users with the keyboard', () => {
  beforeEach(() => {
    deviceSnapshots.clear()
    queryClient.clear()
    vi.stubGlobal('EventSource', EventSourceStub)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path.includes('/api/v1/auth/')) return json({ username: 'operator', csrf_token: 'csrf' })
      if (path === '/api/v1/overview') return json({ total: 2, online: 2, offline: 0, open_alerts: 0, active_leases: 0 })
      if (path === '/api/v1/devices') return json({ rows: fleet })
      const row = fleet.find((item) => path === `/api/v1/devices/${item.connector_id}`)
      if (row) return json(row)
      if (path.includes('/identity-conflicts')) return json({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
      return json({ rows: [], job: null })
    }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/fleet')
  })

  it('closes the list for good and leaves the keyboard on the machine button', async () => {
    window.history.replaceState(null, '', '/users')
    render(<App />)
    await screen.findAllByRole('option')
    let opened = 0
    const watcher = new MutationObserver((changes) => changes.forEach((change) => change.addedNodes.forEach((node) => {
      if (node instanceof Element && node.matches('.terminal-picker-layer')) opened += 1
    })))
    watcher.observe(document.body, { childList: true, subtree: true })
    const box = screen.getByPlaceholderText('Search terminal, zone, or serial')
    fireEvent.change(box, { target: { value: 'zone-test-02' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(window.location.pathname).toBe('/users/connector-b'))
    expect(await screen.findByText('Terminal directory')).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Change terminal'))
    watcher.disconnect()
    expect(opened).toBe(0)
  })
})
