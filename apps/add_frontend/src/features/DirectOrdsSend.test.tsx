// "Send by hand" when the server is busy (503 ADD_BUSY while the dashboard's own
// sender has the lock): the dialog sends the same request again by itself, with
// the same request key, and says only what is true. The wait between tries is
// held by the test, so nothing here depends on a clock.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { BrowserRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent, DirectOrdsPreviewRow } from '../types'
import { expectPlainText } from '../words/testing'
import { DirectOrdsSend } from './DirectOrdsSend'

const waiting = vi.hoisted(() => ({ release: [] as Array<() => void>, delays: [] as number[] }))
vi.mock('../lib/busyRetry', async (original) => ({
  ...(await original<typeof import('../lib/busyRetry')>()),
  pause: (milliseconds: number) => new Promise<void>((resolve) => { waiting.delays.push(milliseconds); waiting.release.push(resolve) }),
}))

const ROOT = '/api/v2/attendance-direct-ords'
const response = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', ...headers },
})
const busy = () => response({ detail: { code: 'ADD_BUSY', message: 'ADD is busy delivering earlier punches. Nothing was sent; try again in a few seconds.' } }, 503, { 'Retry-After': '5' })
const saved = () => response({
  job_id: 'saved-after-busy', status: 'RUNNING', created_at: '2026-12-11T05:00:00Z', actor: 'admin',
  selected: 1, ready: 1, waiting: 0, confirmed: 0, skipped: 0, attention: 0,
}, 202)

const row: DirectOrdsPreviewRow = {
  event_id: 9, zkt_device_id: 1, device_serial: 'KHI-3FL', user_id: '1009', display_name: 'Hina Baig',
  device_event_time: '2026-10-09T04:00:00Z', exclusion: null, exclusion_reason: null, cnic_source: 'SAVED_PUNCH',
  punch_time_cnic: null, punch_time_cnic_masked: null, punch_time_display_name: null, other_cnics_masked: [],
  evidence_signals: [], current_cnic_masked: '35202-1234609-2', uid_matches_current: true,
  identity_conflict_code: null, punch_time_cnic_held_by_other: false, cnic_choice_required: false,
  cnic_choices: [], default_cnic_choice: null, decision_kind: null, decision_group: null,
  auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED',
  replaces_stopped_approval: false, evidence_digest: 'e'.repeat(64),
}
const selected = [{
  id: 9, event_uid: 'event-nine', user_id: '1009', display_name: 'Hina Baig', device_event_time: '2026-10-09T04:00:00Z', ords_status: 'BLOCKED_IDENTITY',
}] as unknown as AttendanceEvent[]

/** Opens the dialog on one check-in; `answer` decides each send by its number (1, 2, …). */
async function openDialog(answer: (attempt: number) => Response, rows: DirectOrdsPreviewRow[] = [row], chosen: AttendanceEvent[] = selected) {
  const posts: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'https://add.test').pathname
    if (path === `${ROOT}/preview`) return response({ rows, missing_event_ids: [], counts: {} })
    if (path === ROOT && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)))
      return answer(posts.length)
    }
    return response({ rows: [], next_cursor: null })
  }))
  const cleared = vi.fn()
  const view = render(<DirectOrdsSend selected={chosen} clearSelection={cleared} refresh={() => undefined} openRequest={1} />, { wrapper: BrowserRouter })
  const dialog = await screen.findByRole('dialog')
  // The server's read-only checks come first; the button knows the count after them.
  await waitFor(() => expect(within(dialog).queryByText(/^Checking times/)).toBeNull())
  fireEvent.change(within(dialog).getByLabelText('Why?'), { target: { value: 'Checked with HR' } })
  fireEvent.change(within(dialog).getByLabelText('Your password'), { target: { value: 'test-password' } })
  const send = within(dialog).getByRole('button', { name: /^Send \d+ check-ins?$/ }) as HTMLButtonElement
  return { dialog, send, posts, cleared, view }
}
/** Ends the wait the dialog is in, once it is in one. */
async function endWait(number: number) {
  await waitFor(() => expect(waiting.release).toHaveLength(number))
  await act(async () => { waiting.release[number - 1]() })
}

beforeEach(() => {
  waiting.release.length = 0
  waiting.delays.length = 0
  window.history.replaceState(null, '', '/attendance')
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Send by hand while the dashboard is busy', () => {

  it('sends the same request again by itself, with the same key, and opens the task', async () => {
    const { dialog, send, posts, cleared, view } = await openDialog((attempt) => (attempt === 1 ? busy() : saved()))
    fireEvent.click(send)
    await waitFor(() => expect(waiting.release).toHaveLength(1))
    // While it waits: one request so far, no failure shown, and nothing to press twice.
    expect(posts).toHaveLength(1)
    expect(within(dialog).getByText('The dashboard is busy. Trying again by itself…')).toBeTruthy()
    expect(within(dialog).queryByRole('alert')).toBeNull()
    expect(send.disabled).toBe(true)
    expect(send.textContent).toBe('Sending…')
    expect((within(dialog).getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    expectPlainText(view.baseElement)
    expect(waiting.delays).toEqual([3000])

    await endWait(1)
    expect(await screen.findByText('Getting ready')).toBeTruthy()
    expect(posts).toHaveLength(2)
    // Exactly the same request: the server answers with the one task it saved for this key.
    expect(posts[1]).toEqual(posts[0])
    expect(posts[0].idempotency_key).toMatch(/^direct-ords:/)
    expect(posts[0].event_ids).toEqual([9])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(cleared).toHaveBeenCalledTimes(1)
    expect(window.location.search).toContain('direct_run=saved-after-busy')
  })

  it('stops after five tries and says plainly that Send must be pressed again', async () => {
    const { dialog, send, posts, cleared, view } = await openDialog((attempt) => (attempt <= 5 ? busy() : saved()))
    fireEvent.click(send)
    for (const wait of [1, 2, 3, 4]) await endWait(wait)
    const alert = await within(dialog).findByRole('alert')
    expect(alert.textContent).toBe('The dashboard is busy. Nothing was sent. Press Send again in a few seconds.')
    // Nothing promises another try now, and none happens.
    expect(dialog.textContent).not.toMatch(/Trying again/i)
    expect(posts).toHaveLength(5)
    expect(waiting.release).toHaveLength(4)
    expect(new Set(posts.map((post) => post.idempotency_key)).size).toBe(1)
    expect(cleared).not.toHaveBeenCalled()
    expectPlainText(view.baseElement)
    // The reason and password are still there: one press sends it again, same key.
    await waitFor(() => expect(send.disabled).toBe(false))
    expect(send.textContent).toBe('Send 1 check-in')
    fireEvent.click(send)
    expect(await screen.findByText('Getting ready')).toBeTruthy()
    expect(posts).toHaveLength(6)
    expect(posts[5]).toEqual(posts[0])
  })

  it('also tries again when a proxy answers for a server that is restarting', async () => {
    const { send, posts } = await openDialog((attempt) => (attempt === 1 ? new Response('<html>Bad Gateway</html>', { status: 502 }) : saved()))
    fireEvent.click(send)
    await endWait(1)
    expect(await screen.findByText('Getting ready')).toBeTruthy()
    expect(posts).toHaveLength(2)
    expect(posts[1].idempotency_key).toBe(posts[0].idempotency_key)
  })

  it('does not try again after a refusal', async () => {
    const { dialog, send, posts } = await openDialog(() => response({ detail: 'Password confirmation failed' }, 403))
    fireEvent.click(send)
    expect((await within(dialog).findByRole('alert')).textContent).toBe("That password isn't right.")
    expect(posts).toHaveLength(1)
    expect(waiting.release).toHaveLength(0)
    expect(dialog.textContent).not.toMatch(/Trying again/i)
  })

  it('sends nothing more once the admin has left the page', async () => {
    const { send, posts, view } = await openDialog(() => busy())
    fireEvent.click(send)
    await waitFor(() => expect(waiting.release).toHaveLength(1))
    view.unmount()
    await act(async () => { waiting.release[0]() })
    await act(async () => { await Promise.resolve() })
    expect(posts).toHaveLength(1)
    expect(waiting.release).toHaveLength(1)
  })
})

describe('Send by hand: what the dialog says about someone else on the Employee ID', () => {
  const conflict: Partial<DirectOrdsPreviewRow> = { punch_time_cnic: 'CONFLICT', cnic_source: 'SYNCED_USER', other_cnics_masked: ['35202-1234777-1'], evidence_signals: ['OTHER_UID_RECORD'] }

  it('never says such a check-in is never sent by hand next to the HR tick', async () => {
    const hr: DirectOrdsPreviewRow = { ...row, ...conflict, cnic_choice_required: true, cnic_choices: ['HR_CONFIRMED_CURRENT'], hr_confirmation_required: true, decision_kind: 'CONFIRM_HR', decision_group: 'row|9' }
    const { dialog, view } = await openDialog(() => saved(), [hr])
    expect(within(dialog).getByRole('region', { name: 'HR must confirm who checked in' })).toBeTruthy()
    expect(within(dialog).getByText('Where the records show someone else on the Employee ID, a check-in is sent only after HR confirmed who checked in.')).toBeTruthy()
    expect(dialog.textContent).toMatch(/is sent only when you tick that HR confirmed who checked in, where the dialog offers that tick/)
    expect(dialog.textContent).not.toMatch(/never sent by hand|someone else's Employee ID, are never sent/)
    expectPlainText(view.baseElement)
  })

  it('names the other people on record with no CNIC, and dates the records without saying whose they are', async () => {
    const hr: DirectOrdsPreviewRow = {
      ...row, ...conflict, display_name: 'Ali Raza', current_cnic_masked: '90000-1234567-1',
      cnic_choice_required: true, cnic_choices: ['HR_CONFIRMED_CURRENT'], hr_confirmation_required: true, decision_kind: 'CONFIRM_HR', decision_group: 'row|9',
      unknown_holder_names: ['Sara Khan', ' Usman Tariq ', ''],
      record_before_ended_at: '2026-10-08T09:00:00Z', record_after_started_at: '2026-10-10T09:00:00Z',
    }
    const { dialog, view } = await openDialog(() => saved(), [hr])
    const region = within(dialog).getByRole('region', { name: 'HR must confirm who checked in' })
    expect(region.textContent).toContain('other people on this Employee ID around the check-in time, with no CNIC on the dashboard: Sara Khan, Usman Tariq')
    expect(region.textContent).toContain('other CNIC on record: 35202-1234777-1')
    // The record after the check-in may have another CNIC: the dates name the records, never whose they are.
    expect(region.textContent).toMatch(/the record before the check-in ended [^;.]+; the next record after it started /)
    expect(region.textContent).not.toMatch(/today's CNIC was first recorded|the old CNIC's record/)
    expectPlainText(view.baseElement)
  })

  it('names one other person on record in the singular, and only where the server sends names', async () => {
    const hr: DirectOrdsPreviewRow = {
      ...row, ...conflict, cnic_choice_required: true, cnic_choices: ['HR_CONFIRMED_CURRENT'], hr_confirmation_required: true,
      decision_kind: 'CONFIRM_HR', decision_group: 'row|9', unknown_holder_names: ['Sara Khan'],
    }
    const { dialog } = await openDialog(() => saved(), [hr, { ...hr, event_id: 10, unknown_holder_names: undefined }])
    const notes = within(within(dialog).getByRole('region', { name: 'HR must confirm who checked in' })).getAllByText(/^Sent with today's CNIC/)
    expect(notes[0].textContent).toContain('another person on this Employee ID around the check-in time, with no CNIC on the dashboard: Sara Khan.')
    expect(notes[1].textContent).not.toMatch(/with no CNIC on the dashboard/)
  })

  it('tells the admin where to take the answer when the server offers no HR tick', async () => {
    // An older server, or the HR tick switched off: the check-in is refused outright.
    const refused: DirectOrdsPreviewRow = { ...row, ...conflict, exclusion: 'CNIC_CONFLICT', exclusion_reason: "ADD's records show another CNIC.", unknown_holder_names: ['Sara Khan'] }
    const { dialog, view } = await openDialog(() => saved(), [refused])
    const list = within(dialog).getByRole('region', { name: "Check-ins that can't be sent" })
    expect(list.textContent).toContain("Another CNIC or person used this Employee ID around that time. It can't be sent from here; ask HR who checked in and give HR's answer to IT. (")
    expect(list.textContent).toContain('other CNIC on record: 35202-1234777-1')
    // The names to ask HR about are there too.
    expect(list.textContent).toContain('another person on this Employee ID around the check-in time, with no CNIC on the dashboard: Sara Khan)')
    expect(within(dialog).queryByRole('region', { name: 'HR must confirm who checked in' })).toBeNull()
    // The fixed lines are still true here: nothing says a tick is offered.
    expect(within(dialog).getByText(/a check-in is sent only after HR confirmed who checked in\./)).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Send 0 check-ins' }) as HTMLButtonElement).disabled).toBe(true)
    expectPlainText(view.baseElement)
  })
})

describe('People who are no longer on the machine', () => {
  const decide = (id: number, extra: Partial<DirectOrdsPreviewRow>): DirectOrdsPreviewRow => ({
    ...row, event_id: id, cnic_source: null, cnic_choice_required: true, cnic_choices: ['CURRENT'],
    decision_kind: 'CONFIRM_TODAY', decision_group: `today|${id}`, ...extra,
  })

  it('stand in a list of their own that "Select all" never ticks', async () => {
    const { dialog, send, posts, view } = await openDialog(() => saved(), [
      decide(9, { user_id: '1009' }), decide(10, { user_id: '1010', display_name: 'Omar Khan' }),
      decide(11, { user_id: '1011', display_name: 'Nida Ali', person_left: true, decision_group: 'left|one' }),
    ], [9, 10, 11].map((id) => ({ ...selected[0], id })))
    const left = within(dialog).getByRole('region', { name: 'People who have left' })
    const tick = within(left).getByRole('checkbox') as HTMLInputElement
    fireEvent.click(tick)
    // Ticking and unticking everybody else leaves this tick alone, in both directions.
    const all = within(dialog).getByRole('checkbox', { name: /^Select all/ }) as HTMLInputElement
    fireEvent.click(all); fireEvent.click(all)
    expect(tick.checked).toBe(true)
    fireEvent.click(tick); fireEvent.click(all)
    expect(tick.checked).toBe(false)
    expectPlainText(view.baseElement)

    fireEvent.click(send)
    await waitFor(() => expect(posts).toHaveLength(1))
    expect((posts[0].cnic_choices as Array<{ event_id: number }>).map((item) => item.event_id)).toEqual([9, 10])
  })
})
