import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent } from '../../types'
import { AttendanceView } from '../Attendance'

vi.mock('../DirectOrdsSend', () => ({ DirectOrdsSend: () => null }))
vi.mock('../UnknownSyncedRelease', () => ({ UnknownSyncedRelease: () => null }))

const punch = (id: number, overrides: Partial<AttendanceEvent>): AttendanceEvent => ({
  id, event_uid: `punch-${id}`, device_serial: 'SN-1', uid: String(id), user_id: String(1000 + id), display_name: `Person ${id}`,
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', device_event_time: '2026-08-12T08:00:00Z',
  captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z', source: 'LIVE', status: 'CAPTURED', punch: '0',
  clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING', oracle_confirmed_at: null, oracle_confirmation_path: null,
  identity_resolution_id: null, ...overrides,
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const list = (answer: () => Response) => vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
  new URL(String(input), 'https://add.test').pathname === '/api/v1/attendance' ? answer() : json({ rows: [], next_cursor: null })))
const props = { devices: [], revision: 0, realtimeState: 'live' as const, realtimeLastSyncAt: null }
const numbers = () => screen.getByLabelText('Loaded attendance results').textContent

describe('the numbers above the attendance list', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/attendance')
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return [] } })
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('agree with the labels when Oracle is slow and ADD tries again by itself', async () => {
    list(() => json({
      rows: [
        punch(1, { ords_status: 'FAILED_RETRYABLE', delivery_group: 'waiting' }),
        punch(2, { ords_status: 'FAILED_RETRYABLE', delivery_group: 'waiting', clock_quality: 'UNKNOWN' }),
        punch(3, { ords_status: 'MEMBERSHIP_REVERIFYING', delivery_group: 'sent', oracle_confirmed_at: '2026-08-12T08:05:00Z' }),
        punch(4, { ords_status: 'BLOCKED_IDENTITY', delivery_group: 'not_matched' }),
      ],
      next_cursor: null,
    }))
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1,/ })
    expect(numbers()).toContain('4 on screen1 confirmed by Oracle2 on the way1 held or set aside0 need a look')
  })

  it('show a dash, not a zero, while the punches are unknown', async () => {
    list(() => json({ detail: 'away' }, 503))
    render(<AttendanceView {...props} />)
    expect(numbers()).toContain('— on screen')
    await screen.findByRole('alert')
    expect(numbers()).toContain('— on screen')
    cleanup()
    // Read, and really empty: that is a fact.
    list(() => json({ rows: [], next_cursor: null }))
    render(<AttendanceView {...props} />)
    await waitFor(() => expect(numbers()).toContain('0 on screen'))
  })
})
