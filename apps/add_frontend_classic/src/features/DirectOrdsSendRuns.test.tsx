import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dateTime } from '../App'
import { PageMemory } from '../pageMemory'
import { DirectOrdsSend } from './DirectOrdsSend'

const ROOT = '/api/v2/attendance-direct-ords'
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const saved = (id: string, status: string, extra = {}) => ({ job_id: id, status, created_at: '2026-09-22T10:00:00Z', actor: 'operator-one', selected: 3, ready: 0, waiting: 0, confirmed: 0, skipped: 0, attention: 0, ...extra })
const open = saved('open', 'WAITING_ORACLE', { waiting: 3 })
const done = saved('done', 'COMPLETED', { confirmed: 3, created_at: '2026-09-21T08:30:00Z' })
const checkRow = (id: number) => ({
  event_id: id, zkt_device_id: 1, device_serial: 'TEST-3FL', user_id: '1', display_name: 'Sana Tariq', device_event_time: '2026-10-09T04:00:00Z',
  exclusion: null, exclusion_reason: null, cnic_source: null, punch_time_cnic: null, punch_time_cnic_masked: null, punch_time_display_name: null,
  other_cnics_masked: [], evidence_signals: [], current_cnic_masked: '35202-1234567-8', uid_matches_current: true, identity_conflict_code: null,
  punch_time_cnic_held_by_other: false, cnic_choice_required: false, cnic_choices: [], default_cnic_choice: null, decision_kind: null, decision_group: null,
  auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED', replaces_stopped_approval: false, evidence_digest: 'e'.repeat(64),
})
type State = { down?: boolean; listDown?: boolean; listDelay?: number; rows?: unknown[]; refuse?: boolean; runs?: Record<string, unknown> }
function server(state: State) {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input); calls.push(`${init?.method || 'GET'} ${path}`)
    if (state.down) throw new TypeError('Failed to fetch')
    if (path === `${ROOT}/preview`) { const ids = JSON.parse(String(init?.body)).event_ids as number[]; return json({ rows: ids.map(checkRow), missing_event_ids: [], counts: {} }) }
    if (path.endsWith('/recheck') || (path === ROOT && init?.method === 'POST')) return state.refuse ? json({ detail: 'Password confirmation failed.' }, 403) : json(saved('new', 'RUNNING', { ready: 3 }), 202)
    if (path.startsWith(`${ROOT}?`)) {
      if (state.listDelay) await new Promise((next) => setTimeout(next, state.listDelay))
      return state.listDown ? json({ detail: 'ADD is busy.' }, 503) : json({ rows: state.rows ?? [open, done] })
    }
    if (path.includes('/items')) return json({ rows: [], next_cursor: null })
    const run = (state.runs ?? { open, done })[path.slice(ROOT.length + 1)]
    return run ? json(run) : json({ detail: 'This saved run does not exist.' }, 404)
  }))
  return calls
}
const refresh = vi.fn(); const clearSelection = vi.fn(); const toast = { notice: vi.fn(), error: vi.fn() }
const show = (selectedIds?: number[]) => render(<DirectOrdsSend selected={[]} selectedIds={selectedIds} clearSelection={clearSelection} refresh={refresh} openRequest={0} toast={toast} />)
const address = (run?: string) => window.history.replaceState({ idx: 4 }, '', `/attendance?view=all-events${run ? `&direct_run=${run}` : ''}`)
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const history = () => document.querySelector('.attendance-direct-history') as HTMLDetailsElement
const openHistory = () => { history().open = true; fireEvent(history(), new Event('toggle')) }
const progress = () => document.querySelector('.attendance-direct-progress') as HTMLElement
const send = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Send 3 punches' })); await tick(50)
  fireEvent.change(screen.getByLabelText('Reason for sending'), { target: { value: 'Checked with HR' } })
  fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Approve and send 3 punches' })); await tick(50)
}
let scroll: ReturnType<typeof vi.fn>
const originalScroll = Element.prototype.scrollIntoView
beforeEach(() => { vi.useFakeTimers(); scroll = vi.fn(); Element.prototype.scrollIntoView = scroll as never; address() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); Element.prototype.scrollIntoView = originalScroll })

it('says Loading until the saved runs are here, and only then that there are none', async () => {
  server({ listDelay: 1000, rows: [] }); show(); openHistory(); await tick(100)
  expect(within(history()).getByText('Loading…')).toBeTruthy()
  expect(screen.queryByText('No saved runs yet.')).toBeNull()
  await tick(1500)
  expect(within(history()).queryByText('Loading…')).toBeNull()
  expect(screen.getByText('No saved runs yet.')).toBeTruthy()
})

it('offers Retry when the saved runs could not be loaded', async () => {
  const state: State = { listDown: true }; server(state); show(); openHistory(); await tick(50)
  expect(screen.getAllByRole('alert')).toHaveLength(1)
  expect(screen.getByRole('alert').textContent).toContain('The saved runs could not be loaded.')
  expect(screen.queryByText('No saved runs yet.')).toBeNull()
  state.listDown = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await tick(50)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(within(history()).getAllByRole('listitem')).toHaveLength(2)
})

it('says that only the newest 30 runs are shown when the list is full', async () => {
  const state: State = { rows: Array.from({ length: 30 }, (_, index) => saved(`run-${index}`, 'COMPLETED')) }
  const calls = server(state); const view = show(); openHistory(); await tick(50)
  expect(calls.some((call) => call.endsWith('limit=30'))).toBe(true)
  expect(screen.getByText('The newest 30 runs are shown.')).toBeTruthy()
  view.unmount(); state.rows = [open, done]
  show(); openHistory(); await tick(50)
  expect(within(history()).getAllByRole('listitem')).toHaveLength(2)
  expect(screen.queryByText(/newest 30/)).toBeNull()
})

it('says which saved run is open: when, by whom and how many punches', async () => {
  server({}); show(); openHistory(); await tick(50)
  const line = within(history()).getByRole('button', { name: /3 confirmed/ })
  expect(line.getAttribute('aria-current')).toBeNull()
  fireEvent.click(line); await tick(50)
  expect(within(progress()).getByText(`${dateTime(done.created_at)} · operator-one · 3 punches`)).toBeTruthy()
  expect(line.getAttribute('aria-current')).toBe('true')
  expect(within(history()).getByRole('button', { name: /0 confirmed/ }).getAttribute('aria-current')).toBeNull()
})

it('opens the saved run link in a new tab', async () => {
  address('done'); server({}); show(); await tick(50)
  const link = screen.getByRole('link', { name: 'Saved run link' })
  expect([link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['_blank', 'noreferrer'])
})

it('goes once to a run named in the address, or to the message that it does not exist, and never otherwise', async () => {
  address('open'); server({}); let view = show(); await tick(8000)
  expect(scroll).toHaveBeenCalledTimes(1)
  expect(scroll.mock.contexts[0]).toBe(screen.getByRole('region', { name: 'Send selected punches to Oracle' }))
  view.unmount(); scroll.mockClear()
  address('gone'); view = show(); await tick(50)
  expect(screen.getByRole('alert').textContent).toBe('This saved run does not exist.')
  expect(scroll).toHaveBeenCalledTimes(1)
  view.unmount(); scroll.mockClear()
  address(); show(); openHistory(); await tick(50)
  fireEvent.click(within(history()).getByRole('button', { name: /3 confirmed/ })); await tick(50)
  expect(scroll).not.toHaveBeenCalled()
})

it('opens the run of an earlier address after Back without moving the page', async () => {
  server({}); show(); await tick(50)
  address('done'); act(() => { window.dispatchEvent(new PopStateEvent('popstate')) }); await tick(50)
  expect(within(progress()).getByText('Finished')).toBeTruthy()
  expect(scroll).not.toHaveBeenCalled()
})

it('keeps the place on the page when Back shows a run again that this page has already shown', async () => {
  const memory = new Map<string, unknown>()
  const page = () => render(<PageMemory.Provider value={memory}><DirectOrdsSend selected={[]} clearSelection={clearSelection} refresh={refresh} openRequest={0} toast={toast} /></PageMemory.Provider>)
  address('open'); server({}); let view = page(); await tick(50)
  expect(scroll).toHaveBeenCalledTimes(1)
  view.unmount(); scroll.mockClear(); view = page(); await tick(50)
  expect(within(progress()).getByText('Waiting for Oracle')).toBeTruthy()
  openHistory(); await tick(50); fireEvent.click(within(history()).getByRole('button', { name: /3 confirmed/ })); await tick(50)
  view.unmount(); page(); await tick(50)
  expect(within(progress()).getByText('Finished')).toBeTruthy()
  expect(scroll).not.toHaveBeenCalled()
})

it('keeps the place after Back when the menu was pressed on this page before the run was opened, and for an earlier run', async () => {
  const before = new Map<string, unknown>(); const after = new Map<string, unknown>()
  const page = (memory: Map<string, unknown>) => <PageMemory.Provider value={memory}><DirectOrdsSend selected={[]} clearSelection={clearSelection} refresh={refresh} openRequest={0} toast={toast} /></PageMemory.Provider>
  server({}); let view = render(page(before)); await tick(50); view.rerender(page(after))
  openHistory(); await tick(50)
  fireEvent.click(within(history()).getByRole('button', { name: /0 confirmed/ })); await tick(50)
  fireEvent.click(within(history()).getByRole('button', { name: /3 confirmed/ })); await tick(50)
  for (const run of ['done', 'open']) {
    view.unmount(); address(run); view = render(page(after)); await tick(50)
    expect(progress()).toBeTruthy()
  }
  expect(scroll).not.toHaveBeenCalled()
})

it('stays at the top when the page is loaded again with a run in the address', async () => {
  const entries = vi.fn(() => [{ type: 'reload' }]); const original = performance.getEntriesByType
  Object.defineProperty(performance, 'getEntriesByType', { configurable: true, writable: true, value: entries })
  try {
    address('done'); server({}); show(); await tick(50)
    expect(within(progress()).getByText('Finished')).toBeTruthy()
    expect(scroll).not.toHaveBeenCalled()
  } finally { Object.defineProperty(performance, 'getEntriesByType', { configurable: true, writable: true, value: original }) }
})

it('takes the connection line away when a finished run is opened, and keeps it while an open run cannot be read', async () => {
  const state: State = {}; server(state); address('open'); show(); openHistory(); await tick(50)
  state.down = true; await tick(3000)
  expect(screen.getByText(/Connection lost/)).toBeTruthy()
  await tick(6000); expect(screen.getByText(/Connection lost/)).toBeTruthy()
  fireEvent.click(within(history()).getByRole('button', { name: /3 confirmed/ })); state.down = false; await tick(6000)
  expect(screen.getByText('Finished')).toBeTruthy()
  expect(screen.queryByText(/Connection lost/)).toBeNull()
})

it('shows no error after a good send when only the list of saved runs cannot be read', async () => {
  server({ listDown: true }); show([1, 2, 3]); await send()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(within(progress()).getByText('Preparing delivery')).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(toast.notice.mock.calls).toEqual([['3 punches accepted for sending. Progress is shown above the list.']])
})

it('says once when a send has finished', async () => {
  const runs: Record<string, unknown> = { open }; server({ runs }); address('open'); show(); await tick(3000)
  expect(toast.notice).not.toHaveBeenCalled()
  runs.open = saved('open', 'COMPLETED', { confirmed: 2, skipped: 1 }); for (let i = 0; i < 4; i++) await tick(2600)
  expect(toast.notice.mock.calls).toEqual([['Sending finished: 2 confirmed, 1 skipped, 0 need attention.']])
})

it('empties the password box after a wrong password and keeps the reason', async () => {
  server({ refuse: true }); show([1, 2, 3]); await send()
  expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toBe('Password confirmation failed.')
  expect((screen.getByLabelText('Administrator password') as HTMLInputElement).value).toBe('')
  expect((screen.getByLabelText('Reason for sending') as HTMLTextAreaElement).value).toBe('Checked with HR')
})

it('empties the password box of the Oracle check after a wrong password', async () => {
  vi.useRealTimers()
  server({ refuse: true, runs: { old: saved('old', 'COMPLETED', { legacy_recheckable: 2 }) } }); address('old'); show()
  fireEvent.click(await screen.findByRole('button', { name: 'Check 2 punches already in Oracle' }))
  const box = screen.getByLabelText('Administrator password') as HTMLInputElement
  fireEvent.change(box, { target: { value: 'not-the-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Check Oracle records' }))
  await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('alert')).toBeTruthy())
  expect(box.value).toBe('')
})
