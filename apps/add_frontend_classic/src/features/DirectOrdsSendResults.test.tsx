import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dateTime } from '../App'
import type { DirectOrdsPreviewRow } from '../types'
import { DirectOrdsSend } from './DirectOrdsSend'

const ROOT = '/api/v2/attendance-direct-ords'
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const saved = (extra = {}) => ({ job_id: 'done', status: 'COMPLETED', created_at: '2026-09-21T08:30:00Z', actor: 'operator-one', selected: 3, ready: 0, waiting: 0, confirmed: 3, skipped: 0, attention: 0, ...extra })
const AT = '2026-10-09T04:00:00Z'
// One preview row as ADD answers it. Names and CNICs here are invented.
const check = (event_id: number, extra: Partial<DirectOrdsPreviewRow> = {}) => ({
  event_id, zkt_device_id: 1, device_serial: 'TEST-3FL', user_id: '101', display_name: 'Sana Tariq', device_event_time: AT,
  exclusion: null, exclusion_reason: null, cnic_source: null, punch_time_cnic: null, punch_time_cnic_masked: null, punch_time_display_name: null,
  other_cnics_masked: [], evidence_signals: [], current_cnic_masked: '35202-1234567-8', uid_matches_current: true, identity_conflict_code: null,
  punch_time_cnic_held_by_other: false, cnic_choice_required: false, cnic_choices: [], default_cnic_choice: null, decision_kind: null, decision_group: null,
  auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED', replaces_stopped_approval: false, evidence_digest: 'e'.repeat(64), ...extra,
}) as DirectOrdsPreviewRow
const today = (id: number, extra: Partial<DirectOrdsPreviewRow> = {}) => check(id, {
  punch_time_cnic: 'NONE', record_position: 'BEFORE_FIRST_RECORD', cnic_choice_required: true, cnic_choices: ['CURRENT'], decision_kind: 'CONFIRM_TODAY', decision_group: `today|${id}`, ...extra,
})
const hr = (id: number, extra: Partial<DirectOrdsPreviewRow> = {}) => check(id, {
  punch_time_cnic: 'CONFLICT', evidence_signals: ['PREVIOUS_HOLDER_DELETED'], cnic_choice_required: true, cnic_choices: ['HR_CONFIRMED_CURRENT'], decision_kind: 'CONFIRM_HR', decision_group: `row|${id}`, hr_confirmation_required: true, ...extra,
})

type State = { run?: unknown; items?: Record<string, unknown>[]; next?: number | null; itemsDown?: boolean; runDelay?: number; preview?: DirectOrdsPreviewRow[]; previewDelay?: number }
function server(state: State) {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input); calls.push(path)
    if (path === `${ROOT}/preview`) { await new Promise((next) => setTimeout(next, state.previewDelay ?? 0)); return json({ rows: state.preview ?? [], missing_event_ids: [], counts: {} }) }
    if (path.startsWith(`${ROOT}?`)) return json({ rows: [state.run ?? saved()] })
    if (path.includes('/items')) return state.itemsDown ? json({ detail: 'Internal Server Error' }, 500) : json({ rows: state.items ?? [{ item_id: 'a', attendance_event_id: 18455, status: 'CONFIRMED', reason: null, error_code: null }], next_cursor: state.next ?? null })
    if (state.runDelay) await new Promise((next) => setTimeout(next, state.runDelay))
    return json(state.run ?? saved())
  }))
  return calls
}
const refresh = vi.fn(); const clearSelection = vi.fn(); const toast = { notice: vi.fn(), error: vi.fn() }
const show = (selectedIds?: number[]) => render(<DirectOrdsSend selected={[]} selectedIds={selectedIds} clearSelection={clearSelection} refresh={refresh} openRequest={0} toast={toast} />)
const address = (run?: string) => window.history.replaceState({ idx: 4 }, '', `/attendance?view=all-events${run ? `&direct_run=${run}` : ''}`)
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const box = () => document.querySelector('.attendance-direct-progress') as HTMLElement
const history = () => document.querySelector('.attendance-direct-history') as HTMLDetailsElement
const openHistory = () => { history().open = true; fireEvent(history(), new Event('toggle')) }
const openSend = async (preview: DirectOrdsPreviewRow[], state: State = {}) => {
  server({ preview, ...state }); show(preview.map((row) => row.event_id)); await tick(20)
  fireEvent.click(screen.getByRole('button', { name: `Send ${preview.length} ${preview.length === 1 ? 'punch' : 'punches'}` })); await tick(20)
  return screen.getByRole('dialog')
}
const fields = () => [screen.getByLabelText('Reason for sending'), screen.getByLabelText('Administrator password')] as Array<HTMLInputElement>
beforeEach(() => { vi.useFakeTimers(); address('done') })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks() })

it('names the person, the machine, the time and the punch number in each result', async () => {
  server({ items: [
    { item_id: 'a', attendance_event_id: 18455, status: 'CONFIRMED', reason: null, error_code: null, display_name: 'Sana Tariq', user_id: '101', device_serial: 'TEST-3FL', device_event_time: AT },
    { item_id: 'b', attendance_event_id: 18470, status: 'SKIPPED', reason: 'Kept by ADD.', error_code: null, display_name: null, user_id: '102', device_serial: null, device_event_time: AT },
    { item_id: 'c', attendance_event_id: 18482, status: 'CONFIRMED', reason: null, error_code: null },
  ] }); show(); await tick(50)
  const results = screen.getByText('See punch results').closest('details') as HTMLElement
  expect(within(results).getAllByRole('listitem').map((line) => line.textContent)).toEqual([
    `Sana Tariq · user 101 · TEST-3FL · ${dateTime(AT)} · punch 18455: Confirmed`,
    `User 102 · user 102 · ${dateTime(AT)} · punch 18470: Skipped · Kept by ADD.`,
    'Punch 18482: Confirmed',
  ])
})

it('says that the punch results could not be loaded, and loads them with Try again', async () => {
  const state: State = { itemsDown: true }; server(state); show(); await tick(50)
  expect(within(box()).getByText(/The punch results could not be loaded\./)).toBeTruthy()
  expect(screen.queryByText('See punch results')).toBeNull()
  state.itemsDown = false
  fireEvent.click(within(box()).getByRole('button', { name: 'Try again' })); await tick(50)
  expect(screen.getByText('See punch results')).toBeTruthy()
  expect(screen.queryByText(/could not be loaded/)).toBeNull()
})

it('keeps the results when the open run is pressed again in the list', async () => {
  server({}); show(); openHistory(); await tick(50)
  fireEvent.click(within(history()).getByRole('button', { name: /3 confirmed/ })); await tick(50)
  expect(screen.getByText('See punch results')).toBeTruthy()
})

it('says in one short text that skipped punches are safe and where the reasons are', async () => {
  const state: State = { run: saved({ confirmed: 1, skipped: 2 }) }; server(state); const view = show(); await tick(50)
  expect(within(box()).getByText('Skipped punches stay safe in ADD. Open “See punch results” below for the reason of each one.')).toBeTruthy()
  expect(screen.queryByText(/Unknown users, missing CNICs/)).toBeNull()
  view.unmount(); state.itemsDown = true; show(); await tick(50)
  expect(within(box()).getByText('Skipped punches stay safe in ADD.')).toBeTruthy()
})

it('puts a finished run away with Hide, and never one that still works', async () => {
  const state: State = {}; server(state); const view = show(); await tick(50)
  expect(within(box()).getByRole('link', { name: 'Saved run link' })).toBeTruthy()
  fireEvent.click(within(box()).getByRole('button', { name: 'Hide' })); await tick(50)
  expect(box()).toBeNull()
  expect(window.location.search).toBe('?view=all-events')
  expect(window.history.state).toEqual({ idx: 4 })
  expect(document.activeElement).toBe(history().querySelector('summary'))
  // It stays in the list, and opens again from there.
  openHistory(); await tick(50)
  fireEvent.click(within(history()).getByRole('button', { name: /3 confirmed/ })); await tick(50)
  expect(within(box()).getByText('Finished')).toBeTruthy()
  expect(screen.getByText('See punch results')).toBeTruthy()
  view.unmount(); address('done'); state.run = saved({ status: 'WAITING_ORACLE', confirmed: 0, waiting: 3 }); show(); await tick(50)
  expect(within(box()).getByText('Waiting for Oracle')).toBeTruthy()
  expect(within(box()).queryByRole('button', { name: 'Hide' })).toBeNull()
})

it('leaves the address alone when a saved link is answered after its page was left', async () => {
  server({ runDelay: 2000 }); const view = show(); await tick(100)
  view.unmount(); window.history.replaceState({ idx: 5 }, '', '/attendance?view=needs-review'); await tick(4000)
  expect(window.location.search).toBe('?view=needs-review')
  expect(window.history.state).toEqual({ idx: 5 })
})

it('writes big numbers with a comma and one as one', async () => {
  server({ run: saved({ status: 'COMPLETED_WITH_REVIEW', selected: 4601, confirmed: 3456, skipped: 1144, attention: 1 }) }); show(); openHistory(); await tick(50)
  expect(document.querySelector('.attendance-direct-counts')?.textContent).toBe('0 preparing0 waiting3,456 confirmed1,144 skipped1 needs attention')
  expect(within(history()).getByRole('button').textContent).toMatch(/4,601 punches · 3,456 confirmed$/)
})

it('shows the saved name once, on its own line under the name of today', async () => {
  address(); const dialog = await openSend([
    today(1, { punch_display_name: 'Someone Else', evidence_signals: ['NAME_DIFFERS', 'PUNCH_BEFORE_FIRST_OBSERVATION', 'UID_DIFFERS'] }),
    today(2, { user_id: '102', display_name: 'Imran Yousaf', punch_display_name: 'Imran', name_check: 'SHORTER' }),
    today(3, { user_id: '103', display_name: 'Nadia Farooq' }), today(4, { user_id: '103', display_name: 'Nadia Farooq', decision_group: 'today|3' }),
  ])
  const cards = [...within(dialog).getByRole('region', { name: "Confirm today's CNIC" }).querySelectorAll('.direct-send-list .check-field')]
  const lines = cards.map((card) => [...card.querySelectorAll('strong')].map((line) => line.textContent))
  expect(lines.map((line) => line[1])).toEqual(["Name saved with the punch: Someone Else (not today's name)", "Name saved with the punch: Imran (a shorter way of writing today's name)", undefined])
  expect(cards[0].textContent?.match(/Someone Else/g)).toHaveLength(1)
  expect(cards[0].textContent?.match(/older than ADD's first record/g)).toHaveLength(1)
  // A note that is said nowhere else stays.
  expect(cards[0].querySelector('small')?.textContent).toMatch(/^This punch is older than .* What ADD's records show: the punch has a different internal number on the machine than today's person\.$/)
  expect(cards[1].querySelector('small')?.textContent).not.toMatch(/name saved/)
  expect(cards[2].querySelector('small')?.textContent).toMatch(/^These punches are older/)
})

it('tells the quick way for one person only when HR must confirm more than one', async () => {
  const way = / If HR has answered for one person only, close this window, search for that person and send only those punches\.$/
  address(); let dialog = await openSend([hr(1), hr(2, { user_id: '102', display_name: 'Imran Yousaf' })])
  const note = (view: HTMLElement) => within(view).getByRole('region', { name: 'HR must confirm who punched' }).querySelector(':scope > small')?.textContent
  expect(note(dialog)).toMatch(way)
  cleanup()
  dialog = await openSend([hr(1), hr(2)])
  expect(note(dialog)).toMatch(/Unticked punches are skipped and stay held\.$/)
})

it('uses the right words for one punch in the send window', async () => {
  address(); let dialog = await openSend([today(1)])
  expect(within(dialog).getByText("Use today's CNIC for 1 punch of 1 person in this list.")).toBeTruthy()
  expect(within(dialog).getByText('The punch in this send')).toBeTruthy()
  cleanup()
  dialog = await openSend([hr(1)])
  expect(within(dialog).getByText('Only when HR checked this punch.')).toBeTruthy()
})

it('greys the reason and the password when nothing can be sent, and only after ADD has answered', async () => {
  const refused = check(1, { exclusion: 'TIME_IMPOSSIBLE', exclusion_reason: 'The punch time is impossible.' })
  address(); const dialog = await openSend([refused], { previewDelay: 1000 })
  expect(fields().map((field) => field.disabled)).toEqual([false, false])
  await tick(1500)
  expect(within(dialog).getByText(/^0 punches will be sent/)).toBeTruthy()
  expect(fields().map((field) => field.disabled)).toEqual([true, true])
  cleanup()
  // While a tick could still send something, both stay open.
  await openSend([refused, today(2)])
  expect(fields().map((field) => field.disabled)).toEqual([false, false])
})
