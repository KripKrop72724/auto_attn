import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { CheckinNotificationOverview } from '../types'
import { CheckinNotifySummary } from './CheckinNotification'
import { SafeAttendanceRepair } from './SafeAttendanceRepair'
import { UnknownSyncedRelease } from './UnknownSyncedRelease'

vi.mock('./UnknownIdentityAutoRelease', () => ({ UnknownIdentityAutoRelease: () => null }))
vi.mock('./unknownAutoRelease', () => ({ useUnknownAutoReleaseStatus: () => ({ data: null }) }))

const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('writes the numbers of an old repair with a comma, and one as one', async () => {
  const row = { job_id: 'old', status: 'COMPLETED', actor: 'admin', counts: { checked: 1, ready: 0, waiting: 1890, confirmed: 1100, review: 1, stopped: 0 }, check_complete: true, created_at: '2026-09-22T10:00:00Z', updated_at: '2026-09-22T10:00:00Z', expires_at: null, signature: null, last_error: null, execution_enabled: false, eligible_at_check: 0, devices: [] }
  vi.stubGlobal('fetch', vi.fn(async (path: string) => json({ rows: path.includes('/items') ? [] : [row], next_cursor: null })))
  render(<SafeAttendanceRepair devices={[]} toast={{ notice: vi.fn(), error: vi.fn() }} />)
  fireEvent.click(await screen.findByRole('button', { name: /1,100 confirmed$/ }))
  expect(await screen.findByText('1,100 confirmed · 1,890 waiting · 1 needs review')).toBeTruthy()
})

it('writes one zone and one employee as one in the box of the phone notifications', () => {
  const pilot = (zones: number, employees: number) => ({
    state: 'OK', configured: true, mode: 'PILOT', punch_policy: 'ALL_PUNCHES', pilot_zone_count: zones, pilot_cnic_count: employees,
    last_success_at: null, last_failure_at: null, last_failure_category: null, consecutive_failures: 0, preferred_host: 'PRIMARY',
    primary_reprobe_at: null, paused_until: null, oldest_pending_at: null, oldest_pending_age_seconds: 0, started_at: null,
    last_24h: { notified: 0, pending: 0, retrying: 0, failed: 0, not_sent: 0, not_sent_reasons: {}, window_hours: 24 },
  }) as unknown as CheckinNotificationOverview
  const box = (zones: number, employees: number) => <CheckinNotifySummary summary={pilot(zones, employees)} toast={{ notice: vi.fn(), error: vi.fn() }} onChanged={vi.fn()} />
  const view = render(box(1, 1))
  expect(screen.getByText('Mode: Pilot (1 zone, 1 employee)')).toBeTruthy()
  view.rerender(box(2, 1200))
  expect(screen.getByText('Mode: Pilot (2 zones, 1,200 employees)')).toBeTruthy()
})

it('writes one more device as one under the held punches', async () => {
  const devices = Array.from({ length: 9 }, (_, index) => ({ connector_id: String(index), display_name: `Tower ${index}`, count: 2 }))
  vi.stubGlobal('fetch', vi.fn(async () => json({ count: 18, devices })))
  render(<UnknownSyncedRelease active onToggle={vi.fn()} selectedIds={[]} clearSelection={vi.fn()} refresh={vi.fn()} />)
  expect(await screen.findByText(/ · and 1 more device$/)).toBeTruthy()
})
