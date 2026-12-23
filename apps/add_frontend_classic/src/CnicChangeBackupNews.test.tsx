import { act, cleanup, configure, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Device } from './types'

// The page loads on demand; a busy computer needs more than the usual second.
configure({ asyncUtilTimeout: 15_000 })
vi.setConfig({ testTimeout: 60_000 })
afterAll(() => { configure({ asyncUtilTimeout: 1000 }); vi.resetConfig() })

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const device = (id: string, name: string, redundancy: Partial<NonNullable<Device['redundancy']>> = {}): Device => ({
  connector_id: id, hardware_id: `hw-${id}`, zone_id: name, zone_name: name, device_id: id, display_name: name,
  state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: new Date().toISOString(), current_activity: 'Live capture', last_error_code: null, zkt: null,
  redundancy: { role: 'STANDALONE', primary_connector_id: null, primary_display_name: null, backup_connector_ids: [], group_state: 'OK', dup_name: false, ...redundancy },
})
const fleet = [
  device('main', 'ZONE-TEST-01', { role: 'PRIMARY', backup_connector_ids: ['backup'] }),
  device('backup', 'ZONE-TEST-01-DUP', { role: 'BACKUP', primary_connector_id: 'main', dup_name: true }),
  device('other', 'ZONE-TEST-02'),
]
const waiting = {
  job_id: 'job-1', connector_id: 'backup', device_name: 'ZONE-TEST-01-DUP', terminal_serial: 'TEST-1',
  user: { user_key: 'key-1', user_id: '7', display_name: 'Test Person' },
  old_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-9', source: 'TERMINAL', status: 'AWAITING_DECISION',
  status_text: 'Waiting for your decision', detail_text: 'The CNIC was changed on the machine.', decision: 'PENDING',
  counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 },
  can: { decide: true, pause: false, resume: false, retry: false }, created_at: '2026-12-04T05:00:00Z',
}
let changes: unknown[] = []
let changeReads = 0
class Stream extends EventTarget {
  static CLOSED = 2
  static latest: Stream
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor() { super(); Stream.latest = this }
  close() {}
}
const news = (connectorId: string) => act(async () => {
  Stream.latest.dispatchEvent(new MessageEvent('cnic_change', { data: JSON.stringify({ job_id: 'job-1', status: 'AWAITING_DECISION', connector_id: connectorId }) }))
})

beforeEach(() => {
  changes = []
  changeReads = 0
  deviceSnapshots.clear()
  queryClient.clear()
  vi.stubGlobal('EventSource', Stream)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.startsWith('/api/v1/auth/')) return json({ username: 'operator', csrf_token: 'csrf' })
    if (url.pathname === '/api/v1/overview') return json({ total: 2, online: 2, offline: 0, open_alerts: 0, active_leases: 0 })
    if (url.pathname === '/api/v1/devices') return json({ rows: fleet })
    const row = fleet.find((item) => url.pathname === `/api/v1/devices/${item.connector_id}`)
    if (row) return json(row)
    if (url.pathname === '/api/v2/cnic-changes') { changeReads += 1; return json({ rows: changes, next_cursor: null }) }
    if (url.pathname.endsWith('/summary')) return json({ enabled: true, oracle: { ready: true } })
    if (url.pathname.includes('/identity-conflicts')) return json({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (url.pathname.includes('/user-deletion-jobs/latest')) return json({ job: null })
    return json({ rows: [] })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/fleet')
})

it.each([['main', 'backup'], ['backup', 'main']])('the open page of the %s device shows a CNIC question at once when the news names the %s device', async (open, named) => {
  window.history.replaceState(null, '', `/users/${open}`)
  render(<App />)
  await waitFor(() => expect(changeReads).toBeGreaterThan(0))
  await screen.findByRole('tab', { name: /CNIC changes/ })
  await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 500)) })
  changes = [waiting]
  // News about a machine that has nothing to do with this page still loads nothing.
  const before = changeReads
  await news('other')
  await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 5_200)) })
  expect(changeReads).toBe(before)
  await news(named)
  await waitFor(() => expect(document.querySelectorAll('.cnic-change-card')).toHaveLength(1))
  expect(document.querySelector('.cnic-change-card')?.textContent).toContain('Test Person')
})
