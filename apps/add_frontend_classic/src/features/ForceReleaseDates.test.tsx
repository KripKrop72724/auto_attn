import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { AttendanceRecovery } from './AttendanceRecovery'
import { ForcedPill, ManualForceRelease } from './ManualForceRelease'

const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
/** A browser that ignores the year limit: the box hands over whatever was typed. */
const typed = (input: HTMLElement, value: string) => {
  Object.defineProperty(input, 'value', { configurable: true, get: () => value, set: () => undefined })
  fireEvent(input, new Event('input', { bubbles: true }))
}
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('Needs review: a date that is not real is explained, frees the button and sends nothing', async () => {
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) => response({ enabled: true, rows: [], next_cursor: null }))
  vi.stubGlobal('fetch', fetch)
  render(<ManualForceRelease devices={[]} toast={toast} />)
  fireEvent.click(screen.getByLabelText('All Pakistan'))
  fireEvent.click(screen.getByLabelText('All saved dates'))
  const from = screen.getByLabelText('From (PKT)') as HTMLInputElement
  const before = screen.getByLabelText('Before (PKT)') as HTMLInputElement
  expect([from.max, before.max]).toEqual(['9999-12-31T23:59', '9999-12-31T23:59'])
  typed(from, '2026-12-01T00:00')
  typed(before, '202609-12-23T15:00')
  const button = () => screen.getByRole('button', { name: 'Sync and check' }) as HTMLButtonElement
  await waitFor(() => expect(button().disabled).toBe(false))
  fireEvent.click(button())
  expect((await screen.findByRole('alert')).textContent).toBe('Check the dates: the year needs four digits.')
  expect(button().disabled).toBe(false)
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
})

it('Recovery: a date that is not real goes to ADD as typed, so it is refused there and the page stays', async () => {
  const bodies: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (init?.method === 'POST') { bodies.push(String(init.body)); return response({ detail: 'Choose a valid date.' }, 422) }
    if (path.includes('/source-exceptions')) return response({
      rows: [{ id: 5, display_name: 'ZONE-LAHORE-01', terminal_serial: 'SN-1', ordinal: 7, error_code: 'INVALID_TIME', observed_uid: '3', raw_record_digest: 'a'.repeat(64) }],
      totals: { open: 1 }, next_cursor: null,
    })
    if (path.includes('/source-corrections')) return response({ rows: [] })
    return response({
      schema_version: '1', preview_enabled: true, execution_enabled: false,
      delivery: { safe_retryable: 4, missing_outbox: 0, stale_in_flight: 0, identity_held: 0, permanent_review: 0, status_counts: {} },
      source: { zkt_invalid_time: 0, zkt_malformed: 0, hikvision: {} },
    })
  }))
  render(<AttendanceRecovery revision={0} toast={toast} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: /ordinal 7/ }))
  const boxes = ['From (Pakistan time)', 'To (Pakistan time)', 'Corrected time for ordinal 7 (Pakistan time)'].map((name) => screen.getByLabelText(name) as HTMLInputElement)
  expect(boxes.map((box) => box.max)).toEqual(Array(3).fill('9999-12-31T23:59'))
  boxes.forEach((box) => typed(box, '202609-12-23T15:00'))
  const preview = screen.getByRole('button', { name: 'Preview timestamp corrections' }) as HTMLButtonElement
  await waitFor(() => expect(preview.disabled).toBe(false))
  fireEvent.click(preview)
  await waitFor(() => expect(bodies).toHaveLength(1))
  expect(JSON.parse(bodies[0]).corrections[0].corrected_device_time).toBe('202609-12-23T15:00')
  expect(screen.getByLabelText('To (Pakistan time)')).toBeTruthy()
})

const evidence = {
  run_id: 'run-one', administrator: 'ADD automatic release', reason: 'Current synced user', policy: 'manual-direct-ords-v1',
  approved_at: '2026-09-23T10:00:00Z', audit_id: 12, snapshot_id: 5, sync_command_id: 9,
} as Parameters<typeof ForcedPill>[0]['evidence']

it('Forced: the window of an automatic release says that ADD did it by itself', () => {
  render(<ForcedPill evidence={evidence} />)
  fireEvent.click(screen.getByRole('button', { name: 'Forced attendance — view how ADD released it' }))
  const dialog = screen.getByRole('dialog', { name: 'Automatic release' })
  expect(dialog.textContent).toContain('Released by ADD by itself · ')
  expect(dialog.textContent).toContain('ADD released this punch by itself. No person approved it. Oracle delivery status is shown separately.')
  expect(dialog.textContent).not.toMatch(/Approved by|administrator’s decision/)
})

it('Forced: a send that a person approved keeps its words', () => {
  render(<ForcedPill evidence={{ ...evidence, administrator: 'admin' }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Forced attendance — view administrator decision' }))
  const dialog = screen.getByRole('dialog', { name: 'Administrator Oracle send' })
  expect(dialog.textContent).toContain('Approved by admin · ')
  expect(dialog.textContent).toContain('This label records the administrator’s decision. Oracle delivery status is shown separately.')
})
