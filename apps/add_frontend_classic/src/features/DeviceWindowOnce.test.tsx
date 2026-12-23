import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from '../App'
import { queryClient } from '../data'
import { deviceSnapshots } from '../deviceData'
import type { Device } from '../types'

// The device window loads on demand; a busy computer needs more than the usual second.
configure({ asyncUtilTimeout: 15_000 })
vi.setConfig({ testTimeout: 60_000 })
afterAll(() => { configure({ asyncUtilTimeout: 1000 }); vi.resetConfig() })

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const device = (id: string, name: string, redundancy?: unknown) => ({
  connector_id: id, hardware_id: `hw-${id}`, zone_id: name, zone_name: name, device_id: id, display_name: name,
  state: 'ONLINE', connected: true, firmware_version: '2.8.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: new Date().toISOString(), current_activity: 'Live capture', last_error_code: null, zkt: null, redundancy,
}) as unknown as Device
const fleet = [
  device('connector-main', 'ZONE-TEST-01', { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['connector-dup'], group_state: 'OK', dup_name: false }),
  device('connector-dup', 'ZONE-TEST-01-DUP', { role: 'BACKUP', primary_connector_id: 'connector-main', primary_display_name: 'ZONE-TEST-01', backup_connector_ids: [], group_state: 'OK', dup_name: true }),
]
const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const path = String(input)
  if (path.includes('/api/v1/auth/')) return json({ username: 'operator', csrf_token: 'csrf' })
  if (path === '/api/v1/overview') return json({ total: 2, online: 2, offline: 0, open_alerts: 0, active_leases: 0 })
  if (path === '/api/v1/devices') return json({ rows: fleet })
  const row = fleet.find((item) => path === `/api/v1/devices/${item.connector_id}`)
  if (row) return json(row)
  return json({ rows: [] })
})
class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}

// Every time a device window is put on the page.
let drawn: string[] = []
const observer = new MutationObserver((changes) => changes.forEach((change) => change.addedNodes.forEach((node) => {
  const found = node instanceof HTMLElement && (node.matches('.device-drawer') ? node : node.querySelector('.device-drawer'))
  if (found) drawn.push(found.querySelector('#device-drawer-title')?.textContent || '')
})))

beforeEach(() => {
  drawn = []
  deviceSnapshots.clear()
  queryClient.clear()
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', EventSourceStub)
  window.history.replaceState(null, '', '/fleet')
  observer.observe(document.body, { childList: true, subtree: true })
})
afterEach(() => {
  observer.disconnect()
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/fleet')
})

const settled = () => new Promise((resolve) => setTimeout(resolve, 100))

it('draws the device window once for each opening, also after it was closed or changed to the main device', async () => {
  render(<App />)
  fireEvent.click(await screen.findByRole('button', { name: 'List' }))
  const row = await screen.findByRole('button', { name: 'Inspect ZONE-TEST-01-DUP' })
  fireEvent.click(row)
  await screen.findByRole('dialog', { name: 'ZONE-TEST-01-DUP' })
  await settled()
  expect(drawn).toEqual(['ZONE-TEST-01-DUP'])

  // Loaded already now, so nothing hides a second drawing. A double click opens it once and adds one Back step.
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
  await waitFor(() => expect(window.location.pathname).toBe('/fleet'))
  await settled()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(drawn).toHaveLength(1)
  const step = () => (window.history.state as { idx?: number }).idx ?? 0
  const before = step()
  fireEvent.click(screen.getByRole('button', { name: 'Inspect ZONE-TEST-01-DUP' }))
  fireEvent.click(screen.getByRole('button', { name: 'Inspect ZONE-TEST-01-DUP', hidden: true }))
  const backup = await screen.findByRole('dialog', { name: 'ZONE-TEST-01-DUP' })
  await settled()
  expect(drawn).toHaveLength(2)
  expect(step()).toBe(before + 1)

  fireEvent.click(within(backup).getByRole('button', { name: 'Open ZONE-TEST-01' }))
  await screen.findByRole('dialog', { name: 'ZONE-TEST-01' })
  await settled()
  expect(drawn).toEqual(['ZONE-TEST-01-DUP', 'ZONE-TEST-01-DUP', 'ZONE-TEST-01'])

  window.history.back()
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  // Forward opens it again: only the moment of closing keeps it shut.
  window.history.forward()
  await screen.findByRole('dialog', { name: 'ZONE-TEST-01' })
})
