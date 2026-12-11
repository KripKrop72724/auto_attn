import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AttendanceReleaseCandidates, AttendanceReleaseQueueResponse, AttendanceReleaseQueueRow, Device,
} from '../types'
import { AttendanceReleaseReview } from './AttendanceRelease'

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad',
  device_id: '1', display_name: 'SLICTOWER · 3rd Floor', state: 'ONLINE', connected: true,
} as unknown as Device

const queueRow = (overrides: Partial<AttendanceReleaseQueueRow> = {}): AttendanceReleaseQueueRow => ({
  connector_id: device.connector_id, device_id: device.device_id, device_name: device.display_name,
  user_key: '11111111-1111-4111-8111-111111111111', row_version: 3, display_name: 'Dr Farzana',
  user_id: '1007', uid: '7', cnic_masked: '90000-1234567-1', eligible: true, lock_reason: null, lock_reasons: [],
  source_current: true, active_release_job_id: null,
  counts: { ordinary_blocked: 1, identity_reuse: 0, eligible: 1, locked: 0, in_progress: 0 },
  first_event_at: '2026-08-12T08:00:00Z', last_event_at: '2026-08-12T09:00:00Z', ...overrides,
})

const candidates = (cnic: string | null): AttendanceReleaseCandidates => ({
  candidate_set_token: 'candidate-set-token', expires_at: '2026-08-12T10:15:00Z', source_current: true,
  source_certificate: { certificate_digest: 'c'.repeat(64) },
  target: {
    user_key: '11111111-1111-4111-8111-111111111111', row_version: 3, display_name: 'Dr Farzana',
    user_id: '1007', uid: '7', cnic_masked: cnic, eligible: true, lock_reason: null,
  },
  filters: { date_from: null, date_to: null, hold_statuses: ['BLOCKED_IDENTITY', 'QUARANTINED_IDENTITY_REUSE'], punch: null, source: null },
  totals: { all: 0, eligible: 0, locked: 0, ordinary_blocked: 0, identity_reuse: 0 },
  rows: [], next_cursor: null,
})

const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

function stubQueue(rows: AttendanceReleaseQueueRow[], targetCnic: string | null) {
  const queue: AttendanceReleaseQueueResponse = {
    preview_enabled: true, execution_enabled: true,
    totals: { employees: rows.length, events: rows.length, eligible: rows.filter((row) => row.eligible).length, locked: rows.filter((row) => !row.eligible).length },
    rows, next_cursor: null,
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname === '/api/v2/attendance-release-queue') return response(queue)
    if (url.pathname.endsWith('/attendance-release-candidates/query')) return response(candidates(targetCnic))
    throw new Error(`Unexpected request ${url.pathname}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const view = () => render(
  <AttendanceReleaseReview devices={[device]} revision={0} toast={{ notice: vi.fn(), error: vi.fn() }} onOpenHistory={() => {}} />,
)

describe('Attendance release review', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('shows each employee\'s CNIC in full in the queue and in the review header', async () => {
    const fetchMock = stubQueue([
      queueRow(),
      // 13 plain digits are shown the same way.
      queueRow({ user_key: '22222222-2222-4222-8222-222222222222', user_id: '1008', uid: '8', display_name: 'Plain Digits', cnic_masked: '9000012345682' }),
      // An older dashboard still sends stars: they are shown as they came.
      queueRow({ user_key: '33333333-3333-4333-8333-333333333333', user_id: '1009', uid: '9', display_name: 'Older Server', cnic_masked: '*****-****254-1' }),
    ], '9000012345671')
    view()
    const first = (await screen.findByText('Dr Farzana')).closest('article') as HTMLElement
    expect(within(first).getByText('User 1007 · UID 7 · 90000-1234567-1')).toBeTruthy()
    expect(screen.getByText('User 1008 · UID 8 · 90000-1234568-2')).toBeTruthy()
    expect(screen.getByText('User 1009 · UID 9 · *****-****254-1')).toBeTruthy()

    fireEvent.click(within(first).getByRole('button', { name: 'Review punches' }))
    expect(await screen.findByText('User 1007 · UID 7 · 90000-1234567-1 · SLICTOWER · 3rd Floor')).toBeTruthy()
    // The CNIC is on screen only: it is not put into an address.
    expect(fetchMock.mock.calls.some(([input]) => /9000012345671|90000-1234567-1/.test(String(input)))).toBe(false)
  })

  it('says a CNIC is missing, or cannot be read, in plain words', async () => {
    stubQueue([
      queueRow({ cnic_masked: null, eligible: false, lock_reason: 'TARGET_CNIC_MISSING', lock_reasons: ['TARGET_CNIC_MISSING'] }),
      queueRow({
        user_key: '22222222-2222-4222-8222-222222222222', user_id: '1008', uid: null, display_name: 'Unreadable Record',
        cnic_masked: null, eligible: false, lock_reason: 'TARGET_CNIC_UNREADABLE', lock_reasons: ['TARGET_CNIC_UNREADABLE'],
      }),
    ], null)
    view()
    expect(await screen.findByText('User 1007 · UID 7 · CNIC missing')).toBeTruthy()
    expect(screen.getByText('Add a valid CNIC before releasing punches.')).toBeTruthy()
    expect(screen.getByText('User 1008 · UID — · CNIC missing')).toBeTruthy()
    expect(screen.getByText('The saved CNIC cannot be read.')).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/protected CNIC/i)
  })
})
