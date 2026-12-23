import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PAST_ATTENDANCE_PREVIEW_DELAY_MS, PastAttendanceBlock } from './CnicChangePastAttendance'

// The "Past attendance" part of the edit form: whose CNIC the typed one is.

const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const answer = (overrides: Record<string, unknown> = {}) => ({
  punches: { total: 212, in_oracle: 208, first_at: '2026-03-03T04:10:00Z', last_at: '2026-12-01T04:00:00Z' },
  oracle_ready: true, new_cnic_in_hr: true, old_cnic_in_hr: false, other_devices: [], active_job: null, ...overrides,
})
const realTimeout = globalThis.setTimeout
const show = async (preview: unknown) => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    response(String(input).endsWith('/cnic-change-preview') ? preview : { oracle_ready: true })))
  render(<PastAttendanceBlock connectorId="connector-one" userKey="user-one" cnic="3520212345671" savedCnic="3520212345678" value="UPDATE" onChange={() => {}} />)
  await act(async () => {
    await vi.advanceTimersByTimeAsync(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => realTimeout(resolve, 0))
  })
}
const TICK = 'HR already has the new CNIC.'

describe('a CNIC that is typed in the edit form', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([
    ['with past punches', {}],
    ['without past punches', { punches: { total: 0, in_oracle: 0, first_at: null, last_at: null } }],
  ])('names the person on this machine who has it, in the place of the tick: %s', async (_case, overrides) => {
    await show(answer({ new_cnic_taken_by: [{ user_id: '3', display_name: 'Sana Gul' }, { user_id: '9', display_name: null }], ...overrides }))
    const note = screen.getByText(/^This CNIC is already on/).closest('[role="note"]') as HTMLElement
    expect(note.textContent).toBe('This CNIC is already on user 3 (Sana Gul), user 9 on this machine. Check the number you typed. Saving will be refused.')
    expect(note.className).toContain('pattern-waiting')
    expect(screen.queryByText(TICK)).toBeNull()
  })

  it.each([['empty', { new_cnic_taken_by: [] }], ['missing', {}]])('keeps the tick when the list of people is %s', async (_case, overrides) => {
    await show(answer(overrides))
    expect(screen.getByText(TICK)).toBeTruthy()
    expect(screen.queryByText(/^This CNIC is already on/)).toBeNull()
  })

  it.each([false, null])('does not speak of another employee while HR is not known to have both CNICs (%s)', async (inHr) => {
    await show(answer({ old_cnic_in_hr: true, new_cnic_in_hr: inHr }))
    const note = screen.getByText('HR has an employee with the current CNIC.').closest('[role="note"]') as HTMLElement
    expect(note.textContent).toBe('HR has an employee with the current CNIC. If that is this same person, check the new CNIC for a typing mistake. If that employee used this user ID before, choose “A different person now uses this ID”. If the old CNIC was simply typed wrong, keep “Same person”.')
    expect(document.body.textContent).not.toContain('another employee')
  })
})
