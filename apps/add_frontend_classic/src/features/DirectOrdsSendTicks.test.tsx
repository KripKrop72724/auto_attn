import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectOrdsPreviewRow } from '../types'
import { DIRECT_SEND_CHUNK, DirectOrdsSend } from './DirectOrdsSend'

// What a person ticked in the send window stays, and a short message says how the send went.
const ROOT = '/api/v2/attendance-direct-ords'
const check = (id: number, name = `Person ${id}`, overrides: Partial<DirectOrdsPreviewRow> = {}): DirectOrdsPreviewRow => ({
  event_id: id, zkt_device_id: 1, device_serial: 'TEST-1', user_id: String(100 + id), display_name: name,
  device_event_time: '2026-10-09T04:00:00Z', exclusion: null, exclusion_reason: null, cnic_source: null,
  punch_time_cnic: 'NONE', punch_time_cnic_masked: null, punch_time_display_name: null, other_cnics_masked: [],
  evidence_signals: [], current_cnic_masked: '35202-5550001-1', uid_matches_current: true, record_position: 'NO_RECORDS',
  identity_conflict_code: null, punch_time_cnic_held_by_other: false, cnic_choice_required: true,
  cnic_choices: ['CURRENT'], default_cnic_choice: null, decision_kind: 'CONFIRM_TODAY', decision_group: `today|${id}`,
  auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED',
  replaces_stopped_approval: false, evidence_digest: id.toString(16).padStart(64, '0'), ...overrides,
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const savedRun = (job_id: string, selected: number, overrides: Record<string, unknown> = {}) => ({
  job_id, status: 'RUNNING', created_at: '2026-10-21T09:00:00Z', actor: 'operator',
  selected, ready: selected, waiting: 0, confirmed: 0, skipped: 0, attention: 0, ...overrides,
})
function stubAdd(options: { refuseCheck?: boolean; row?: (id: number) => DirectOrdsPreviewRow; approve?: (ids: number[], call: number) => Response; run?: () => Response; history?: () => Response } = {}) {
  const previews: number[][] = []
  let approvals = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const ids = init?.body ? (JSON.parse(String(init.body)).event_ids as number[]) : []
    if (path === `${ROOT}/preview`) { previews.push(ids); return options.refuseCheck ? json({ detail: 'ADD could not read the punches.' }, 400) : json({ rows: ids.map((id) => (options.row ?? check)(id)), missing_event_ids: [], counts: {} }) }
    if (path === ROOT && init?.method === 'POST') { approvals += 1; return options.approve?.(ids, approvals) ?? json(savedRun(`run-${approvals}`, ids.length), 202) }
    if (path.includes('/items')) return json({ rows: [], next_cursor: null })
    if (path.startsWith(`${ROOT}?`)) return options.history?.() ?? json({ rows: [] })
    return options.run?.() ?? json(savedRun(path.slice(ROOT.length + 1), 1))
  }))
  return { previews, options }
}

const dialog = () => screen.getByRole('dialog')
const confirmBox = () => within(dialog()).findByRole('region', { name: "Confirm today's CNIC" })
const send = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const escape = async () => { fireEvent.keyDown(document, { key: 'Escape' }); await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull()) }
const approve = () => {
  fireEvent.change(within(dialog()).getByLabelText('Reason for sending'), { target: { value: 'HR confirmed these punches' } })
  fireEvent.change(within(dialog()).getByLabelText('Administrator password'), { target: { value: 'test-password' } })
  fireEvent.click(within(dialog()).getByRole('button', { name: /^Approve and send/ }))
}
const page = () => ({ selected: [], clearSelection: vi.fn(), refresh: vi.fn(), openRequest: 0, toast: { notice: vi.fn(), error: vi.fn() } })

beforeEach(() => window.history.replaceState(null, '', '/attendance'))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/attendance')
})

describe('ticks in the send window', () => {
  it('keeps the punches and the ticks of the open window when one of them leaves the selection', async () => {
    const add = stubAdd()
    const shared = page()
    const view = render(<DirectOrdsSend {...shared} selectedIds={[1, 2, 3]} />)
    send('Send 3 punches')
    fireEvent.click(within(await confirmBox()).getByLabelText(/^Select all/))
    expect((await confirmBox()).textContent).toMatch(/3 of 3 ticked/)

    view.rerender(<DirectOrdsSend {...shared} selectedIds={[2, 3]} />)
    expect((await confirmBox()).textContent).toMatch(/3 of 3 ticked/)
    expect(within(dialog()).getByRole('heading', { name: 'Send 3 punches to Oracle' })).toBeTruthy()
    expect(within(dialog()).getByRole('button', { name: 'Approve and send 3 punches' })).toBeTruthy()
    expect(add.previews).toEqual([[1, 2, 3]])

    // The page itself keeps the true number, and the next opening uses it.
    await escape()
    send('Send 2 punches')
    expect((await confirmBox()).textContent).toMatch(/0 of 2 ticked/)
    expect(add.previews).toEqual([[1, 2, 3], [2, 3]])
  })

  it('has the ticks again after Escape, for the same punches with the same answer from ADD', async () => {
    const add = stubAdd()
    render(<DirectOrdsSend {...page()} selectedIds={[1, 2]} />)
    send('Send 2 punches')
    fireEvent.click(within(await confirmBox()).getByLabelText(/for Person 1 /))
    await escape()
    send('Send 2 punches')
    const box = await confirmBox()
    expect(box.textContent).toMatch(/1 of 2 ticked/)
    expect((within(box).getByLabelText(/for Person 1 /) as HTMLInputElement).checked).toBe(true)
    // ADD was asked again: a kept tick rests on its fresh answer. The password must be typed again.
    expect(add.previews).toHaveLength(2)
    expect((within(dialog()).getByLabelText('Administrator password') as HTMLInputElement).value).toBe('')
  })

  it.each([
    ['another name', (id: number) => check(id, 'Somebody Else')],
    ['a changed record', (id: number) => check(id, undefined, { evidence_digest: 'f'.repeat(64) })],
  ])('starts without a tick when ADD answers with %s', async (_what, second) => {
    const add = stubAdd()
    render(<DirectOrdsSend {...page()} selectedIds={[1, 2]} />)
    send('Send 2 punches')
    fireEvent.click(within(await confirmBox()).getByLabelText(/^Select all/))
    await escape()
    add.options.row = second
    send('Send 2 punches')
    expect((await confirmBox()).textContent).toMatch(/0 of 2 ticked/)
  })

  it('has the ticks again after "Check again" too, but not for changed records', async () => {
    const add = stubAdd({ refuseCheck: true })
    render(<DirectOrdsSend {...page()} selectedIds={[1, 2]} />)
    send('Send 2 punches')
    const again = await within(dialog()).findByRole('button', { name: 'Check again' })
    add.options.refuseCheck = false
    fireEvent.click(again)
    fireEvent.click(within(await confirmBox()).getByLabelText(/for Person 1 /))
    await escape()
    send('Send 2 punches')
    expect((await confirmBox()).textContent).toMatch(/1 of 2 ticked/)
    await escape()
    add.options.row = (id) => check(id, undefined, { evidence_digest: 'f'.repeat(64) })
    send('Send 2 punches')
    expect((await confirmBox()).textContent).toMatch(/0 of 2 ticked/)
  })

  it('starts without a tick after a saved send', async () => {
    stubAdd()
    render(<DirectOrdsSend {...page()} selectedIds={[1, 2]} />)
    send('Send 2 punches')
    fireEvent.click(within(await confirmBox()).getByLabelText(/^Select all/))
    approve()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    send('Send 2 punches')
    expect((await confirmBox()).textContent).toMatch(/0 of 2 ticked/)
  })
})

describe('short messages about a send', () => {
  it('says once that the punches were accepted, also when the list of saved runs cannot be read, and once that Oracle is done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const shared = page()
    stubAdd({
      history: () => json({ detail: 'ADD is restarting.' }, 503),
      run: () => json(savedRun('run-1', 3, { status: 'COMPLETED_WITH_REVIEW', ready: 0, confirmed: 2, skipped: 1 })),
    })
    render(<DirectOrdsSend {...shared} selectedIds={[1, 2, 3]} />)
    send('Send 3 punches')
    fireEvent.click(within(await confirmBox()).getByLabelText(/^Select all/))
    approve()
    await waitFor(() => expect(shared.toast.notice.mock.calls).toEqual([['3 punches accepted for sending. Progress is shown above the list.']]))
    await waitFor(() => expect(shared.refresh).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()

    await vi.advanceTimersByTimeAsync(2600)
    await waitFor(() => expect(shared.toast.notice).toHaveBeenCalledTimes(2))
    expect(shared.toast.notice).toHaveBeenLastCalledWith('Sending finished: 2 confirmed, 1 skipped, 0 need attention.')
    await vi.advanceTimersByTimeAsync(6000)
    expect(shared.toast.notice).toHaveBeenCalledTimes(2)
    expect(shared.toast.error).not.toHaveBeenCalled()
  })

  it('does not say "accepted" when a part of a large send was refused', async () => {
    const shared = page()
    const ids = Array.from({ length: DIRECT_SEND_CHUNK + 1 }, (_, index) => index + 1)
    stubAdd({
      row: (id) => check(id, undefined, { cnic_choice_required: false, decision_kind: null, decision_group: null }),
      approve: (asked, call) => (call === 2 ? json({ detail: 'Refused.' }, 400) : json(savedRun('run-1', asked.length), 202)),
    })
    render(<DirectOrdsSend {...shared} selectedIds={ids} />)
    send(`Send ${ids.length} punches`)
    await within(dialog()).findByText(/will be sent ·/)
    approve()
    expect(await within(dialog()).findByText(/was not saved/)).toBeTruthy()
    expect(shared.toast.notice).not.toHaveBeenCalled()
  })

  it('says in the send bar why nothing can be ticked', () => {
    stubAdd()
    render(<DirectOrdsSend {...page()} selectedIds={[]} emptyHint="These punches are already in Oracle." />)
    expect(screen.getByText('These punches are already in Oracle.')).toBeTruthy()
    expect(screen.queryByText(/Tick the punches to send/)).toBeNull()
  })
})
