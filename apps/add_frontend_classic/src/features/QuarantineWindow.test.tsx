import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import type { AttendanceQuarantineItem } from '../types'
import { AlertsView } from './Monitoring'

const item = (id: number): AttendanceQuarantineItem => ({
  id,
  receipt_id: `receipt-${id}`,
  connector_id: 'connector-one',
  device_id: '1',
  display_name: 'First device',
  zone_id: 'ZONE-ONE',
  item_index: id,
  error_code: 'VALIDATION_ERROR',
  error_path: null,
  payload_digest: 'a'.repeat(64),
  review_state: 'OPEN',
  reviewed_by: null,
  review_reason: null,
  reviewed_at: null,
  observed_at: '2026-10-10T08:00:00Z',
  evidence_available: true,
  handling: 'QUARANTINED_NON_BLOCKING',
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
let quarantine: { totals: { all: number; open: number }; rows: AttendanceQuarantineItem[] }
let answers: Array<Response | Promise<Response>>

const openPage = async () => {
  const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
  render(<AlertsView devices={[]} toast={toast} revision={0} />)
  return screen.findByRole('region', { name: 'Attendance quarantine' })
}
const openWindow = async () => {
  const panel = await openPage()
  fireEvent.click((await within(panel).findAllByRole('button', { name: 'Review' }))[0])
  return screen.findByRole('dialog', { name: 'Review quarantined attendance' })
}
const fill = (dialog: HTMLElement) => {
  const reason = within(dialog).getByLabelText('Audited reason') as HTMLTextAreaElement
  const password = within(dialog).getByLabelText('Administrator password') as HTMLInputElement
  fireEvent.change(reason, { target: { value: 'Broken row, checked with IT.' } })
  fireEvent.change(password, { target: { value: 'local-step-up' } })
  return { reason, password }
}
const button = (dialog: HTMLElement, name: string) => within(dialog).getByRole('button', { name }) as HTMLButtonElement

describe('Attendance quarantine', () => {
  beforeEach(() => {
    quarantine = { totals: { all: 3, open: 2 }, rows: [item(91), item(92)] }
    answers = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/v1/alerts') return json({ rows: [], next_cursor: null, totals: { all: 0, open: 0, acknowledged: 0, resolved: 0 } })
      if (url.pathname === '/api/v1/attendance-quarantine') return json({ ...quarantine, filtered_total: quarantine.totals.open, next_cursor: null })
      if (init?.method === 'POST' && /\/(reveal|review)$/.test(url.pathname)) {
        return answers.shift() || json({ id: 91, payload_digest: 'a'.repeat(64), error_code: null, error_path: null, payload: { note: 'kept row' } })
      }
      throw new Error(`Unexpected request: ${url.pathname}`)
    }))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('keeps the reason after the evidence is shown and asks for the password again', async () => {
    const dialog = await openWindow()
    const { reason, password } = fill(dialog)
    fireEvent.click(button(dialog, 'Reveal evidence'))
    expect(await within(dialog).findByText(/kept row/)).toBeTruthy()
    expect(reason.value).toBe('Broken row, checked with IT.')
    expect(password.value).toBe('')
    expect(button(dialog, 'Mark reviewed').disabled).toBe(true)
  })

  it('empties the password only when it was wrong', async () => {
    answers = [
      json({ detail: 'The service is busy.' }, 503),
      json({ detail: 'Password confirmation failed.' }, 403),
    ]
    const dialog = await openWindow()
    const { reason, password } = fill(dialog)
    fireEvent.click(button(dialog, 'Mark reviewed'))
    expect((await within(dialog).findByRole('alert')).textContent).toBe('The service is busy.')
    expect(password.value).toBe('local-step-up')
    fireEvent.click(button(dialog, 'Mark reviewed'))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('Password confirmation failed.'))
    expect(password.value).toBe('')
    expect(reason.value).toBe('Broken row, checked with IT.')
  })

  it('shows only the pressed button as working and stays open until ADD has answered', async () => {
    for (const [pressed, working, other] of [['Reveal evidence', 'Verifying…', 'Mark reviewed'], ['Mark reviewed', 'Recording…', 'Reveal evidence']]) {
      let answer: (value: Response) => void = () => undefined
      answers = [new Promise<Response>((resolve) => { answer = resolve })]
      const dialog = await openWindow()
      fill(dialog)
      fireEvent.click(button(dialog, pressed))
      expect(button(dialog, working).disabled).toBe(true)
      expect(button(dialog, other).disabled).toBe(true)
      expect(button(dialog, 'Close').disabled).toBe(true)
      fireEvent.keyDown(document, { key: 'Escape' })
      fireEvent.click(button(dialog, 'Close dialog'))
      fireEvent.mouseDown(dialog.parentElement as HTMLElement)
      expect(screen.queryByRole('dialog', { name: 'Review quarantined attendance' })).toBeTruthy()
      answer(json({ detail: 'Not possible now.' }, 409))
      expect((await within(dialog).findByRole('alert')).textContent).toBe('Not possible now.')
      expect(button(dialog, pressed).disabled).toBe(false)
      fireEvent.click(button(dialog, 'Close'))
      expect(screen.queryByRole('dialog', { name: 'Review quarantined attendance' })).toBeNull()
      cleanup()
    }
  })

  it('closes as soon as the review is saved, also while the lists are still being read again', async () => {
    const dialog = await openWindow()
    fill(dialog)
    const answered = vi.mocked(fetch).getMockImplementation()
    const later = vi.fn()
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (init?.method === 'POST') return answered!(input, init)
      later()
      return new Promise<Response>(() => undefined)
    })
    fireEvent.click(button(dialog, 'Mark reviewed'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review quarantined attendance' })).toBeNull())
    await waitFor(() => expect(later).toHaveBeenCalledTimes(2))
    // The reviewed row does not wait for the list either, so nobody reviews it a second time.
    const panel = screen.getByRole('region', { name: 'Attendance quarantine' })
    expect(within(panel).getAllByRole('button', { name: 'Review' })).toHaveLength(1)
    expect(within(panel).queryByText(/Batch item 91$/)).toBeNull()
    expect(within(panel).getByText('1 open')).toBeTruthy()
  })

  it('lists up to 100 rows and says when more are open', async () => {
    quarantine = { totals: { all: 130, open: 120 }, rows: Array.from({ length: 100 }, (_row, index) => item(index + 1)) }
    const panel = await openPage()
    expect(await within(panel).findByText('130 retained in total · showing the newest 100 of 120 open')).toBeTruthy()
    expect(within(panel).getByText('120 open')).toBeTruthy()
    const request = vi.mocked(fetch).mock.calls.map(([input]) => String(input)).find((path) => path.includes('/attendance-quarantine'))
    expect(new URL(request || '', 'http://localhost').searchParams.get('limit')).toBe('100')
  })

  it('adds no words when every open row is listed', async () => {
    const panel = await openPage()
    expect(await within(panel).findByText('3 retained in total')).toBeTruthy()
  })
})
