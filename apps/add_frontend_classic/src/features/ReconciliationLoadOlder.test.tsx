import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ReconciliationView } from './Reconciliation'

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const scheduler = { policy: 'BOUNDED_PARALLEL_PER_DEVICE', device_concurrency: 6, active_scan_jobs: 0, waiting_scan_jobs: 0, available_scan_slots: 6, history_backlog: 0, history_backlog_limit: 1 }

let open = () => {}
beforeEach(() => {
  const gate = new Promise<void>((resolve) => { open = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    // Only the answers for a chosen filter are held back.
    if (url.searchParams.get('status_group') || url.searchParams.get('status') || url.searchParams.get('review_state')) await gate
    if (url.pathname === '/api/v1/reconciliations')
      return json({ enabled: true, scheduler, rows: [], next_cursor: 40, filtered_total: 45, totals: { all: 45, active: 0, queued_waiting: 0, paused: 0, attention: 0, completed: 45, cancelled: 0 } })
    if (url.pathname === '/api/v1/source-exceptions')
      return json({ rows: [], next_cursor: 40, filtered_total: 45, totals: { all: 45, open: 45, reviewed: 0, invalid_time: 45, malformed: 0, affected_terminals: 1 } })
    return json({ rows: [], totals: {}, worker: {} })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

it('greys "Load older jobs" while the list of a new filter is on its way', async () => {
  window.history.replaceState(null, '', '/reconciliation')
  render(<ReconciliationView devices={[]} revision={0} toast={toast} />)
  const older = (await screen.findByRole('button', { name: 'Load older jobs' })) as HTMLButtonElement
  await waitFor(() => expect(older.disabled).toBe(false))
  fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'CANCELLED' } })
  await waitFor(() => expect(older.disabled).toBe(true))
  open()
  await waitFor(() => expect(older.disabled).toBe(false))
})

it('greys "Load older exceptions" while the list of a new filter is on its way', async () => {
  window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
  render(<ReconciliationView devices={[]} revision={0} toast={toast} />)
  const older = (await screen.findByRole('button', { name: 'Load older exceptions' })) as HTMLButtonElement
  await waitFor(() => expect(older.disabled).toBe(false))
  fireEvent.change(screen.getByLabelText(/Review state/i), { target: { value: 'REVIEWED' } })
  fireEvent.submit(older.closest('section')!.querySelector('form')!)
  await waitFor(() => expect(older.disabled).toBe(true))
  open()
  await waitFor(() => expect(older.disabled).toBe(false))
})
