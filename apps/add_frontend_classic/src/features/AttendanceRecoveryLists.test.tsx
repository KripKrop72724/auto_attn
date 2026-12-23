import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AttendanceRecovery } from './AttendanceRecovery'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const zktRow = { id: 1, display_name: 'Tower 3', terminal_serial: 'A1', ordinal: 7, error_code: 'INVALID_TIME', observed_uid: 4, raw_record_digest: 'a'.repeat(64) }
const hikRow = (id: number) => ({ id, display_name: `Hik gate ${id}`, terminal_serial: 'H1', source_epoch: '1', eligible: true, disposition: 'OPEN', observation_sha256: 'b'.repeat(64) })
const job = {
  job_id: 'job-1', action: 'CORRECT_TIME', status: 'RUNNING', updated_at: '2026-10-21T10:00:00Z', candidate_digest: 'c', items: [],
  progress: { succeeded: 1, failed: 0, skipped: 0, requested: 3 },
}
let cursor: number | null
let hikCount: number
let progress: () => Response
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
beforeEach(() => {
  vi.useFakeTimers()
  cursor = null; hikCount = 1; progress = () => json(job)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://add.test').pathname
    if (path === '/api/v1/source-exceptions') return json({ rows: [zktRow], totals: { open: 1665 }, filtered_total: 1665, next_cursor: cursor })
    if (path === '/api/v2/source-corrections/candidates') return json({ rows: Array.from({ length: hikCount }, (_, id) => hikRow(id)) })
    if (path === '/api/v2/source-corrections/preview') return json({ counts: { eligible: 1, rejected: 0 }, confirmation: 'CORRECT 1', candidate_digest: 'c', preview_expires_at: 'x', preview_signature: 's', rejected: [] })
    if (path === '/api/v2/source-corrections/jobs') return json(job)
    if (path === '/api/v2/attendance-recovery/jobs/job-1') return progress()
    return json({ execution_enabled: true, correction_enabled: true, delivery: { status_counts: {} }, source: { zkt_invalid_time: 0, zkt_malformed: 0, hikvision: {} } })
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })
const show = async () => { render(<AttendanceRecovery revision={0} toast={toast} />); await tick() }

it('says under each list that only a part is shown, and where the rest is', async () => {
  cursor = 77; hikCount = 50
  await show()
  const zkt = screen.getByText('Only the newest 1 of 1,665 open records are listed here. All of them are in the tab “Source exceptions”.')
  // It stands at the end of the first list, before the heading of the second one.
  expect(zkt.parentElement?.nextElementSibling?.textContent).toBe('Hikvision evidence')
  expect(screen.getByText('Only the oldest 50 Hikvision records are listed here. There can be more.')).toBeTruthy()
})

it('says nothing of the kind when both lists are complete', async () => {
  hikCount = 49
  await show()
  expect(screen.getByText(/Hik gate 48/)).toBeTruthy()
  expect(screen.queryByText(/Only the (newest|oldest)/)).toBeNull()
})

it('says that the connection is lost while a job runs, until ADD answers again', async () => {
  await show()
  fireEvent.click(screen.getByRole('checkbox', { name: /Tower 3/ }))
  fireEvent.change(screen.getByLabelText(/Corrected time for ordinal 7/), { target: { value: '2026-10-21T09:00' } })
  fireEvent.click(screen.getByRole('button', { name: /Preview timestamp corrections/ })); await tick()
  fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'secret' } })
  fireEvent.click(screen.getByRole('button', { name: 'Approve timestamp corrections' })); await tick()
  expect(screen.getByText('DURABLE RECOVERY JOB')).toBeTruthy()
  progress = () => json({ detail: 'down' }, 502)
  await tick(2500)
  expect(screen.getByText('Connection lost. Your job is saved and continues on ADD. Reconnecting…')).toBeTruthy()
  progress = () => json(job)
  await tick(2500)
  expect(screen.queryByText(/Connection lost/)).toBeNull()
})
