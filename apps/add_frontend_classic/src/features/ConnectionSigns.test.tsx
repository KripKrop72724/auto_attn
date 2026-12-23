import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttendanceView } from './Attendance'
import FirmwareProvisioning from './FirmwareProvisioning'
import { AlertsView } from './Monitoring'
import { UnknownSyncedRelease } from './UnknownSyncedRelease'
import { queryClient } from '../data'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const badGateway = () => new Response('<html>502</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })

beforeEach(() => { queryClient.clear() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Attendance: the light and the line of the list', () => {
  const punch = {
    id: 1, event_uid: 'event-one', device_serial: 'SERIAL-1', uid: '7', user_id: '1007', display_name: 'Ayesha Khan',
    cnic_masked: null, cnic: null, device_event_time: '2026-08-12T08:00:00Z', captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z',
    source: 'LIVE', status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 2, ords_status: 'PENDING',
    oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null,
  }
  const props = { devices: [], revision: 0, realtimeLastSyncAt: null }
  const light = (words: string) => screen.getByText(words).closest('.attendance-live-state')?.className

  it('is green only while the connection is live', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ rows: [punch], next_cursor: null })))
    const view = render(<AttendanceView {...props} realtimeState="live" />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect(light('Realtime connected')).toBe('attendance-live-state is-live')
    view.rerender(<AttendanceView {...props} realtimeState="reconnecting" />)
    expect(light('Reconnecting')).toBe('attendance-live-state is-waiting')
    view.rerender(<AttendanceView {...props} realtimeState="stale" />)
    expect(light('Updates delayed')).toBe('attendance-live-state is-waiting')
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(light('Updates paused')).toBe('attendance-live-state is-paused')
  })

  it('says under the heading that the punches could not be read, until they can', async () => {
    let fails = false
    vi.stubGlobal('fetch', vi.fn(async () => fails ? badGateway() : json({ rows: [punch], next_cursor: null })))
    render(<AttendanceView {...props} realtimeState="live" />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    const line = () => screen.getByRole('heading', { name: 'Live attendance' }).closest('header')?.querySelector('p')?.textContent
    expect(line()).toContain('Latest received first')
    fails = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(line()).toMatch(/^ADD could not read the punches just now · last updated .+ PKT\.$/))
    expect(light('Realtime connected')).toBe('attendance-live-state is-live')
    fails = false
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(line()).toContain('Latest received first'))
  })
})

describe('Prepare device: a reload in the background', () => {
  it('shows its yellow note without a message; a pressed Refresh still gives the message', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    let fails = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/v1/provisioning/capabilities') {
        return json({ enabled: true, supported_platforms: ['macos-arm64'], hardware_profile: 'esp32s3-n16r8', companion_min_version: '1.0.0', latest_bundle: null, can_start: false })
      }
      if (path === '/api/v1/provisioning/sessions') return fails ? badGateway() : json({ rows: [], next_cursor: null, filtered_total: 0 })
      if (path === '/api/v1/provisioning/companion-releases/latest') return json({ detail: 'Not found' }, 404)
      return json({ rows: [] })
    }))
    const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
    const NOTE = 'Live ADD updates are temporarily unavailable'
    let setRevision: (value: number) => void = () => undefined
    const Page = () => {
      const [revision, set] = useState(0)
      setRevision = set
      return <FirmwareProvisioning revision={revision} toast={toast} username="admin" onSection={() => undefined} />
    }
    render(<RouterProvider router={createMemoryRouter([{ path: '/', element: <Page /> }])} />)
    const refresh = await screen.findByRole('button', { name: 'Refresh' }) as HTMLButtonElement
    await screen.findByText('Enabled for guarded physical work')
    fails = true
    act(() => setRevision(1))
    expect(await screen.findByText(NOTE)).toBeTruthy()
    expect(toast.error).not.toHaveBeenCalled()
    fireEvent.click(refresh)
    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('ADD is not answering right now. Try again in a minute.'))
    fails = false
    act(() => setRevision(2))
    await waitFor(() => expect(screen.queryByText(NOTE)).toBeNull())
    expect(toast.error).toHaveBeenCalledTimes(1)
  })
})

describe('A release that broke off', () => {
  it.each(['ADD refused these punches', 'ADD refused these punches.'])('ends the reason with one full stop (%s)', async (detail) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/quick-release')) return json({ detail }, 409)
      if (String(input).endsWith('/unknown-synced')) return json({ count: 1, devices: [] })
      return json({ detail: 'Not allowed' }, 403)
    }))
    render(<QueryClientProvider client={queryClient}><UnknownSyncedRelease active onToggle={vi.fn()} selectedIds={[1]} clearSelection={vi.fn()} refresh={vi.fn()} /></QueryClientProvider>)
    fireEvent.click(await screen.findByRole('button', { name: 'Release 1 punch selected' }))
    expect(await screen.findByText('Stopped: ADD refused these punches. Punches sent before this stay queued.')).toBeTruthy()
  })
})

describe('A decision on a held punch', () => {
  it('reads the held punches, the open alert list and the red number again', async () => {
    const held = {
      id: 5, receipt_id: 'receipt-0001', connector_id: 'connector-one', device_id: '1', display_name: 'Swat 01', zone_id: 'ZONE-SWAT-01',
      item_index: 3, error_code: 'BAD_TIME', error_path: null, payload_digest: 'digest', review_state: 'OPEN', reviewed_by: null, review_reason: null,
      reviewed_at: null, observed_at: '2026-12-01T10:00:00Z', evidence_available: false, handling: 'QUARANTINED_NON_BLOCKING',
    }
    let open = [held]
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path.endsWith('/5/review')) { open = []; return json({ ok: true }) }
      if (path === '/api/v1/attendance-quarantine') return json({ totals: { all: 1, open: open.length }, filtered_total: open.length, rows: open, next_cursor: null })
      return json({ rows: [], next_cursor: null, totals: { all: 0, open: 0, acknowledged: 0, resolved: 0 }, queue_totals: { needs_action: 0, acknowledged: 0, resolved: 0, all: 0 } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const lists = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/v1/alerts')).length
    const changed = vi.fn()
    window.addEventListener('add:alerts-changed', changed)
    try {
      const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
      render(<AlertsView devices={[]} toast={toast} revision={0} />)
      fireEvent.click(await screen.findByRole('button', { name: 'Review' }))
      const before = lists()
      fireEvent.change(screen.getByLabelText('Audited reason'), { target: { value: 'Checked with the zone office.' } })
      fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-only-password' } })
      fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }))
      expect(await screen.findByText('No attendance rows are waiting for review in this scope.')).toBeTruthy()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(lists()).toBe(before + 1)
      expect(changed).toHaveBeenCalledOnce()
    } finally {
      window.removeEventListener('add:alerts-changed', changed)
    }
  })
})
