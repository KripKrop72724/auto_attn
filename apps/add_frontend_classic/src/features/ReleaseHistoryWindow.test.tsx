import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceRepairJob, Device } from '../types'
import { AttendanceReleaseHistory } from './AttendanceRelease'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const devices = [{ connector_id: 'c1', display_name: 'Tower 3', zkt: { serial: 'A1' } }] as unknown as Device[]
const release = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  job_id: id, status: 'PAUSED', release_state: 'Paused', phase: 'PAUSED', connector_id: 'c1', device_id: '1', actor: 'admin',
  created_at: '2026-08-12T09:00:00Z', targets: [{ display_name: name }], items: [], items_next_cursor: null, wait_reason: null,
  totals: { events: 1, selected: 1, safe: 1, excluded: 0, completed_events: 0, attention_events: 0 }, preparation_attempt_count: 0, ...extra,
}) as unknown as AttendanceRepairJob
const first = release('job-1', 'Ayesha Khan')
const second = release('job-2', 'Bilal Ahmed')
const toast = { notice: vi.fn(), error: vi.fn() }

type Answer = Response | Promise<Response>
let cursor: number | null
let details: Record<string, () => Answer>
let control: () => Answer
let lists: URLSearchParams[]
const held = () => {
  let give!: (value: Response) => void
  const answer = new Promise<Response>((resolve) => { give = resolve })
  return { answer, give: (value: Response) => act(async () => { give(value) }) }
}
const row = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) })
const detail = () => document.querySelector('.release-history-detail') as HTMLElement
const view = (revision = 0, initialJobId?: string) => <AttendanceReleaseHistory devices={devices} revision={revision} toast={toast} initialJobId={initialJobId} />
const openWindow = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }))
  await waitFor(() => expect(detail()?.querySelector('h2')?.textContent).toBe(name))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel uncommitted' }))
  const dialog = within(screen.getByRole('dialog'))
  return {
    dialog, node: screen.getByRole('dialog'),
    reason: dialog.getByLabelText('Reason') as HTMLTextAreaElement,
    password: dialog.getByLabelText('Current administrator password') as HTMLInputElement,
    send: dialog.getByRole('button', { name: 'Cancel uncommitted work' }) as HTMLButtonElement,
  }
}
const fill = (box: { reason: HTMLElement; password: HTMLElement }) => {
  fireEvent.change(box.reason, { target: { value: 'Approved by mistake' } })
  fireEvent.change(box.password, { target: { value: 'wrong' } })
}

beforeEach(() => {
  cursor = null
  lists = []
  details = { 'job-1': () => json(first), 'job-2': () => json(second) }
  control = () => json({ detail: 'Password confirmation failed.' }, 403)
  toast.notice.mockReset()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (init?.method === 'POST') return control()
    if (url.pathname === '/api/v2/attendance-releases') {
      lists.push(url.searchParams)
      return json({ rows: [first, second], next_cursor: cursor, totals: { all: 2, active: 0, attention: 0 }, worker: { heartbeat: { state: 'RUNNING' }, waiting_downstream_items: 1234 } })
    }
    return details[url.pathname.split('/').at(-1)!]()
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
})

describe('window for Pause, Resume and Cancel in Release history', () => {
  it('shows a refusal inside the window, also after the list was read again', async () => {
    const page = render(view())
    const box = await openWindow('Ayesha Khan')
    fill(box)
    fireEvent.click(box.send)
    const refusal = await box.dialog.findByRole('alert')
    expect(refusal.textContent).toBe('Password confirmation failed.')
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    // The list behind it is read again: the message stays and nothing says "Saving…".
    const before = lists.length
    page.rerender(view(1))
    await waitFor(() => expect(lists.length).toBeGreaterThan(before), { timeout: 5000 })
    expect(box.dialog.getByRole('alert').textContent).toBe('Password confirmation failed.')
    expect(box.dialog.queryByText('Saving…')).toBeNull()
    fireEvent.change(box.password, { target: { value: 'right' } })
    expect(box.send.disabled).toBe(false)
  }, 15000)

  it('opens empty for the next release after it was closed', async () => {
    render(view())
    const box = await openWindow('Ayesha Khan')
    fill(box)
    fireEvent.click(box.send)
    await box.dialog.findByRole('alert')
    fill(box)
    fireEvent.click(box.dialog.getByRole('button', { name: 'Keep current state' }))
    expect(screen.queryByRole('dialog')).toBeNull()

    const next = await openWindow('Bilal Ahmed')
    expect([next.reason.value, next.password.value, next.send.disabled]).toEqual(['', '', true])
    expect(next.dialog.queryByRole('alert')).toBeNull()
    fill(next)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel uncommitted' }))
    expect((within(screen.getByRole('dialog')).getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('')
  })

  it('stays open while it saves', async () => {
    const slow = held()
    control = () => slow.answer
    render(view())
    const box = await openWindow('Ayesha Khan')
    fill(box)
    fireEvent.click(box.send)
    expect(box.send.textContent).toBe('Saving…')
    expect((box.dialog.getByRole('button', { name: 'Keep current state' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    await slow.give(json({ ...first, status: 'CANCELLED', release_state: 'Cancelled' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(toast.notice).toHaveBeenCalledTimes(1)
  })

  it('writes the warning as a heading with a sentence under it', async () => {
    render(view())
    const box = await openWindow('Ayesha Khan')
    expect(box.dialog.getByRole('heading', { name: 'Oracle-confirmed punches are never reversed' }).nextElementSibling?.textContent)
      .toBe('Cancellation stops only work that has not committed.')
  })
})

describe('list of old releases', () => {
  it('marks the clicked release at once and says that it is opening', async () => {
    const slow = held()
    details['job-2'] = () => slow.answer
    render(view())
    fireEvent.click(await screen.findByRole('button', { name: /^Bilal Ahmed/ }))
    expect(row('Bilal Ahmed').className).toContain('is-selected')
    expect(row('Bilal Ahmed').textContent).toContain('Opening…')
    expect(row('Ayesha Khan').textContent).not.toContain('Opening…')
    await slow.give(json(second))
    expect(row('Bilal Ahmed').className).toContain('is-selected')
    expect(row('Bilal Ahmed').textContent).not.toContain('Opening…')
  })

  it('gives the mark back when the release cannot be opened', async () => {
    details['job-2'] = () => json({ detail: 'ADD is busy.' }, 503)
    render(view())
    fireEvent.click(await screen.findByRole('button', { name: /^Bilal Ahmed/ }))
    expect((await screen.findByRole('alert')).textContent).toBe('ADD is busy.')
    expect(row('Bilal Ahmed').className).not.toContain('is-selected')
  })

  it('keeps the message about a release that cannot be opened when the list arrives', async () => {
    details.unknown = () => json({ detail: 'Attendance repair job not found.' }, 404)
    render(view(0, 'unknown'))
    expect((await screen.findByRole('alert')).textContent).toBe('Attendance repair job not found.')
    await screen.findByRole('button', { name: /^Ayesha Khan/ })
    expect(screen.getByRole('alert').textContent).toBe('Attendance repair job not found.')
    fireEvent.click(row('Ayesha Khan'))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it('offers the three missing states at the end of the choice', async () => {
    render(view())
    const states = screen.getByRole('combobox', { name: 'Filter release history by status' }) as HTMLSelectElement
    expect([...states.options].slice(-4).map((option) => option.text)).toEqual(['Cancelled', 'Waiting for Oracle', 'Waiting downstream', 'Needs attention'])
    fireEvent.change(states, { target: { value: 'NEEDS_ATTENTION' } })
    await waitFor(() => expect(lists.at(-1)?.get('status')).toBe('NEEDS_ATTENTION'))
  })

  it('says that older releases exist only when there are more', async () => {
    cursor = 41
    render(view())
    expect(await screen.findByText('Only the newest 2 are shown. Search, or choose a terminal or a state above, to find older ones.')).toBeTruthy()
    cleanup()
    cursor = null
    render(view())
    await screen.findByRole('button', { name: /^Ayesha Khan/ })
    expect(screen.queryByText(/Only the newest/)).toBeNull()
  })

  it('goes to the heading of an opened release and back to its row when it is closed', async () => {
    const jumps: Element[] = []
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { jumps.push(this) }
    render(view())
    fireEvent.click(await screen.findByRole('button', { name: /^Bilal Ahmed/ }))
    await waitFor(() => expect(detail()).toBeTruthy())
    expect(jumps).toEqual([detail().querySelector('.panel-header')])
    fireEvent.click(screen.getByRole('button', { name: 'Close release details' }))
    expect(jumps).toHaveLength(2)
    expect(jumps[1]).toBe(row('Bilal Ahmed'))
  })
})

describe('opened old release', () => {
  const item = {
    event_uid: 'e'.repeat(64), punch: '0', event_time: '2026-08-12T08:00:00Z', capture_source: 'LIVE', oracle_classification: 'NEW', risk_class: 'LOW',
    state: 'CANCELLED', outcome: null, error_code: null, error_message: null, oracle_receipt_id: null, downstream_status: null, downstream_verified_at: null,
    attempt_count: 5, oracle_attempt_count: 1, downstream_attempt_count: 3,
  }
  const words = () => document.querySelector('.release-detail-state small')?.textContent
  const open = async (extra: Record<string, unknown>) => {
    details['job-1'] = () => json({ ...first, ...extra })
    render(view())
    fireEvent.click(await screen.findByRole('button', { name: /^Ayesha Khan/ }))
    await waitFor(() => expect(detail()).toBeTruthy())
  }

  it.each([
    ['it can only be cancelled', { status: 'AWAITING_APPROVAL' }, 'From the old review. It can no longer be approved, only cancelled.'],
    ['some punches stayed behind', { status: 'COMPLETED_WITH_ATTENTION', totals: { ...first.totals, attention_events: 2 } }, 'Some punches were not released. The list below says why.'],
    ['nothing is left to do', { status: 'COMPLETED' }, 'Nothing to do here.'],
    ['ADD waits for something', { status: 'QUEUED', wait_reason: 'LIVE_ORDS_BACKLOG_HIGH' }, 'Live Oracle delivery must catch up before new releases.'],
  ])('says in plain words when %s', async (_name, extra, text) => {
    await open(extra)
    expect(words()).toBe(text)
  })

  it('names every value for phones and counts only real repeats', async () => {
    await open({ items: [item] })
    const cells = [...document.querySelectorAll('.release-outcome-row > span')]
    expect(cells.map((cell) => cell.getAttribute('data-label'))).toEqual([...document.querySelectorAll('.release-outcome-head > span')].map((cell) => cell.textContent))
    expect(cells[3].textContent).toBe('No receiptNo downstream proof')
    expect(cells[4].textContent).toBe('2Oracle 0 · downstream 2')
  })

  it('says what the worker does, and shows a download arrow on the evidence button', async () => {
    await open({ reuse_attestation: { event_count: 1, attestation_id: 'att-1' } })
    const totals = within(screen.getByRole('region', { name: 'Release history totals' }))
    expect(totals.getByText('Working')).toBeTruthy()
    expect(totals.getByText('1,234 waiting downstream')).toBeTruthy()
    const link = screen.getByRole('link', { name: 'Download evidence JSON' })
    expect(link.querySelector('path')?.getAttribute('d')).toBe('M12 4v11M7 10l5 5 5-5')
    expect(screen.getByRole('heading', { name: 'Identity-reuse attestation verified' }).nextElementSibling?.textContent).toBe('1 exact safe reuse punch · att-1')
  })
})
