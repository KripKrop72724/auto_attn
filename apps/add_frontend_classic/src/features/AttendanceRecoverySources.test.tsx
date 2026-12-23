import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttendanceRecovery } from './AttendanceRecovery'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const zktRows = (open: number) => json({
  rows: open ? [{ id: 1, display_name: 'Tower 3', terminal_serial: 'A1', ordinal: 7, error_code: 'INVALID_TIME', observed_uid: 4, raw_record_digest: 'a'.repeat(64) }] : [],
  totals: { open }, filtered_total: open, next_cursor: null,
})
const hikRows = (count: number) => json({ rows: Array.from({ length: count }, (_, id) => ({
  id, display_name: `Hik gate ${id}`, terminal_serial: 'H1', source_epoch: '1', eligible: true, disposition: 'OPEN', observation_sha256: 'b'.repeat(64),
})) })
let zkt: () => Response | Promise<Response>
let hik: () => Response | Promise<Response>
const panel = () => screen.getByRole('heading', { name: 'Correct eligible terminal timestamps' }).closest('section') as HTMLElement
const label = () => panel().querySelector('.status-badge')?.textContent?.trim().toLowerCase()

describe('time corrections on Recovery', () => {
  beforeEach(() => {
    zkt = () => zktRows(1)
    hik = () => hikRows(1)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'https://add.test').pathname
      if (path === '/api/v1/source-exceptions') return zkt()
      if (path === '/api/v2/source-corrections/candidates') return hik()
      return json({ delivery: { status_counts: {} }, source: { zkt_invalid_time: 0, zkt_malformed: 0, hikvision: {} } })
    }))
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('shows the list that did arrive and offers Retry for the other one', async () => {
    zkt = () => json({ detail: 'ADD is busy.' }, 503)
    render(<AttendanceRecovery revision={0} toast={toast} />)
    const alert = await within(panel()).findByRole('alert')
    expect(alert.textContent).toContain('ADD is busy.')
    expect(within(panel()).getByText(/Hik gate 0/)).toBeTruthy()
    expect(label()).toBe('not loaded')

    zkt = () => zktRows(1234)
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(label()).toBe('1,235 open'))
    expect(within(panel()).getByText(/Tower 3/)).toBeTruthy()
    expect(within(panel()).queryByRole('alert')).toBeNull()
  })

  it('never says 0 open, or that nothing is loaded, while one list is missing', async () => {
    zkt = () => zktRows(0)
    hik = () => json({ detail: 'ADD is busy.' }, 503)
    render(<AttendanceRecovery revision={0} toast={toast} />)
    await within(panel()).findByRole('alert')
    expect(label()).toBe('not loaded')
    expect(within(panel()).queryByText(/No open source evidence rows/)).toBeNull()
  })

  it('says that it is loading before the first answer', async () => {
    let give!: (value: Response) => void
    zkt = () => new Promise<Response>((resolve) => { give = resolve })
    render(<AttendanceRecovery revision={0} toast={toast} />)
    expect(label()).toBe('loading')
    await waitFor(() => expect(give).toBeTruthy())
    hik = () => hikRows(0)
    await act(async () => { give(zktRows(0)) })
    await waitFor(() => expect(label()).toBe('1 open'))
  })
})
