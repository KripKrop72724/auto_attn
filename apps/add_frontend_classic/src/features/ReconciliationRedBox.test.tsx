import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, ReconciliationJob, SourceException } from '../types'
import { AttendanceRecovery } from './AttendanceRecovery'
import { ReconciliationView } from './Reconciliation'

const device = {
  connector_id: 'one', hardware_id: 'one-hardware', zone_id: 'ZONE-TEST', zone_name: 'Test', device_id: '17',
  display_name: 'FIRST', state: 'ONLINE', connected: true, firmware_version: '2.8.2', zkt: { serial: 'SERIAL-one', snapshot_complete: true },
} as unknown as Device
const job = {
  job_id: 'a', mode: 'FULL_HISTORY_BASELINE', status: 'RUNNING', phase: 'SCANNING', wait_reason: null, error_code: null, error_message: null,
  operator_state: 'CAPTURING_SOURCE', operator_message: 'ADD is committing terminal source records.', review_required: false, source_exception_assurance: null,
  connector: { connector_id: 'one', device_id: '17', display_name: 'JOB ROW', zone_id: 'ZONE-TEST', connected: true },
  terminal: { serial: 'SERIAL-one', generation: 1, cutoff_count: 100, latest_count: 100, record_size: 40, source_total_bytes: 4000 },
  progress: {
    scanned: 10, remaining: 90, add_durable: 10, already_present: 0, terminal_duplicates: 0, blocked_identity: 0,
    quarantined: 0, oracle_target: 0, oracle_confirmed: 0, oracle_pending: 0, oracle_review_required: 0, retry_count: 0, auto_retry_count: 0,
  },
  checkpoint: { next_ordinal: 10, chain_digest: null, last_progress_at: null }, assignment: { assignment_id: null, heartbeat_at: null },
  eta: { low_seconds: null, high_seconds: null, confidence: 'WAITING', unavailable_reason: null }, recovery: { source_epoch: 1, divergence: null },
  capture_certificate: null, oracle_certificate: null, requested_at: '2026-12-20T08:00:00Z', started_at: null, capture_certified_at: null,
  oracle_certified_at: null, completed_at: null, updated_at: '2026-12-20T08:00:00Z', events: [],
} as unknown as ReconciliationJob
const exception = {
  id: 1842, connector_id: 'one', device_id: '17', display_name: 'LEDGER ROW', zone_id: 'ZONE-TEST', terminal_serial: 'SERIAL-one', terminal_generation: 1,
  ordinal: 11842, disposition: 'INVALID_TIME', error_code: 'IMPLAUSIBLE_TERMINAL_TIME', raw_timestamp: 0, observed_uid: '0', observed_user_id: null,
  raw_record_digest: 'c'.repeat(64), review_state: 'OPEN', reviewed_at: null, source_committed_cursor: 11843, cursor_advanced: true,
} as unknown as SourceException

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const good = (path: string) => {
  if (path === '/api/v1/reconciliations')
    return json({
      enabled: true, rows: [job], next_cursor: null, filtered_total: 1,
      scheduler: { policy: 'BOUNDED_PARALLEL_PER_DEVICE', device_concurrency: 6, active_scan_jobs: 0, waiting_scan_jobs: 0, available_scan_slots: 6 },
      totals: { all: 1, active: 1, queued_waiting: 0, paused: 0, attention: 0, completed: 0, cancelled: 0 },
    })
  if (path === '/api/v1/source-exceptions')
    return json({ totals: { all: 1, open: 1, reviewed: 0, invalid_time: 1, malformed: 0, affected_terminals: 1 }, rows: [exception], next_cursor: null, filtered_total: 1 })
  if (path === '/api/v2/attendance-recovery/summary')
    return json({ delivery: { safe_retryable: 4, identity_held: 2, permanent_review: 1 }, source: { zkt_invalid_time: 0 } })
  return json({ rows: [] })
}
/** The address that fails or waits, and how. */
let broken: { path: string; reply: () => Response | Promise<Response> } | null
let asked: string[]
const wait = (path: string) => {
  let open = () => {}
  const gate = new Promise<void>((resolve) => { open = resolve })
  broken = { path, reply: async () => { await gate; return good(path) } }
  asked = []
  return () => open()
}

function Page() {
  return <ReconciliationView devices={[device]} revision={0} toast={useToast()} />
}
/** Reads the open list again in the background, as every live update does. */
const readAgain = async () => fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }))

beforeEach(() => {
  window.history.replaceState(null, '', '/reconciliation')
  broken = null
  asked = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), 'https://add.test')
    asked.push(pathname)
    return broken?.path === pathname ? broken.reply() : good(pathname)
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the red box of a list on Reconciliation', () => {
  it.each([
    ['jobs', '/api/v1/reconciliations', '', 'JOB ROW'],
    ['source exceptions', '/api/v1/source-exceptions', '?tab=source-exceptions', 'LEDGER ROW'],
  ])('stays still on %s while ADD tries again, and goes with a good answer or a press on Retry', async (_name, path, tab, row) => {
    window.history.replaceState(null, '', `/reconciliation${tab}`)
    render(<Page />)
    await screen.findByText(row)
    broken = { path, reply: () => json({ detail: 'Server is busy' }, 502) }
    await readAgain()
    const box = await screen.findByRole('alert')
    expect(box.textContent).toContain('Server is busy')

    let open = wait(path)
    await readAgain()
    await waitFor(() => expect(asked).toContain(path))
    expect(screen.getByRole('alert')).toBe(box)
    open()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    broken = { path, reply: () => json({ detail: 'Server is busy' }, 502) }
    await readAgain()
    const again = await screen.findByRole('alert')
    open = wait(path)
    fireEvent.click(within(again).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    open()
  })

  it('does the same for the figures on Recovery', async () => {
    const path = '/api/v2/attendance-recovery/summary'
    const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
    broken = { path, reply: () => json({ detail: 'Server is busy' }, 502) }
    const view = render(<AttendanceRecovery revision={0} refreshToken={0} toast={toast} />)
    const box = await screen.findByRole('alert')
    let open = wait(path)
    view.rerender(<AttendanceRecovery revision={0} refreshToken={1} toast={toast} />)
    await waitFor(() => expect(asked).toContain(path))
    expect(screen.getByRole('alert')).toBe(box)
    open()
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())

    broken = { path, reply: () => json({ detail: 'Server is busy' }, 502) }
    view.rerender(<AttendanceRecovery revision={0} refreshToken={2} toast={toast} />)
    const again = await screen.findByRole('alert')
    open = wait(path)
    fireEvent.click(within(again).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    open()
  })
})

describe('the windows and boxes of Reconciliation', () => {
  it('says what is loading in both evidence windows', async () => {
    let open = wait('/api/v1/reconciliations/a')
    const { unmount } = render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: /^Inspect/ }))
    expect((await screen.findByText('Loading reconciliation evidence…')).closest('[role="status"]')).toBeTruthy()
    open()
    unmount()
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    open = wait('/api/v1/source-exceptions/1842')
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: /^Inspect/ }))
    expect((await screen.findByText('Loading this source exception…')).closest('[role="status"]')).toBeTruthy()
    open()
  })

  it('takes only as much text as the search can use', async () => {
    const { unmount } = render(<Page />)
    expect((screen.getByLabelText('Search reconciliation jobs') as HTMLInputElement).maxLength).toBe(120)
    unmount()
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    render(<Page />)
    const ordinal = screen.getByLabelText('Exact ordinal') as HTMLInputElement
    fireEvent.change(ordinal, { target: { value: '9999999999' } })
    expect(ordinal.value).toBe('999999999')
  })
})
