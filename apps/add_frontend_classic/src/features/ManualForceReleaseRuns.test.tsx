import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PageMemory } from '../pageMemory'
import { ForcedPill, ManualForceRelease, type ForceRun } from './ManualForceRelease'

const toast = { notice: vi.fn(), error: vi.fn() }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const force = (id: string, status: string, minute: number, extra: Partial<ForceRun> = {}): ForceRun => ({
  job_id: id, status, actor: 'admin', signature: null, execution_enabled: true, created_at: `2026-09-23T10:${minute}:00Z`, updated_at: `2026-09-23T10:${minute}:00Z`,
  expires_at: null, last_error: null, devices: [],
  counts: { checked: 60, ready: 0, review: 0, waiting: 0, confirmed: 20, stopped: 40, skipped: 0, already_confirmed: 0, already_delivering: 0, unavailable_devices: 0 }, ...extra,
})
const checkedRun = (extra: Partial<ForceRun> = {}) => force('checked', 'CHECKED', 40, {
  signature: 'a'.repeat(64), expires_at: '2099-09-23T10:55:00Z', counts: { ...force('x', 'CHECKED', 10).counts, ready: 10 }, ...extra,
})
const item = (id: number) => ({ id, status: 'STOPPED', reason: 'Stopped before delivery.', name: `Person ${id}`, user_id: String(id), device_name: 'Tower 3', device_serial: 'DEMO', time: '2026-09-23T10:00:00Z' })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const settle = async () => { for (let i = 0; i < 6; i++) await tick(400) }
const sleep = (ms = 0) => new Promise((done) => setTimeout(done, ms))

type State = {
  down?: boolean; listDown?: boolean; enabled?: boolean; empty?: boolean; listDelay?: number; olderDelay?: number; itemsDelay?: number
  refuse?: boolean; runs?: ForceRun[]; slowRun?: string; checkDelay?: number
}
function server(state: State) {
  const calls: string[] = []
  const runs = state.runs ?? [force('stopped', 'STOPPED', 40), force('waiting', 'WAITING_ORACLE', 20)]
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'http://x'); const parts = url.pathname.split('/').filter(Boolean)
    calls.push(`${init?.method || 'GET'} ${url.pathname}${url.search}`)
    if (state.down) throw new TypeError('Failed to fetch')
    if (init?.method === 'POST') {
      if (state.refuse) return json({ detail: 'Password confirmation failed.' }, 403)
      if (parts.length === 3) { await sleep(state.checkDelay); return json(force('new-check', 'CHECKING', 50)) }
      return json({ ...(runs.find((row) => row.job_id === parts[3]) as ForceRun), status: 'RUNNING' })
    }
    if (parts[4] === 'items') {
      const from = Number(url.searchParams.get('cursor') || 0); await sleep(state.itemsDelay)
      return json({ rows: [item(from + 1), item(from + 2)], next_cursor: from < 8 ? from + 2 : null })
    }
    if (parts.length === 3) {
      if (url.searchParams.get('before')) { await sleep(state.olderDelay); return json({ enabled: true, rows: [force('old-1', 'COMPLETED', 12), force('old-2', 'COMPLETED', 11)], next_cursor: 3 }) }
      await sleep(state.listDelay)
      if (state.listDown) throw new TypeError('Failed to fetch')
      return json({ enabled: state.enabled ?? true, rows: state.empty ? [] : runs, next_cursor: state.empty ? null : 7 })
    }
    if (parts[3] === state.slowRun) await sleep(3000)
    return json(runs.find((row) => row.job_id === parts[3]) ?? { detail: 'This saved run does not exist.' }, runs.some((row) => row.job_id === parts[3]) ? 200 : 404)
  }))
  return calls
}
const show = () => render(<ManualForceRelease devices={[]} toast={toast} />)
const address = (run?: string) => window.history.replaceState({ idx: 4 }, '', `/attendance?view=needs-review${run ? `&force_run=${run}` : ''}`)
const lines = () => [...document.querySelectorAll('.safe-repair-history li')].map((line) => line.textContent)
const first = () => document.querySelector('.force-employee-group h4')?.textContent
let scroll: ReturnType<typeof vi.fn>
const originalScroll = Element.prototype.scrollIntoView
beforeEach(() => { vi.useFakeTimers(); scroll = vi.fn(); Element.prototype.scrollIntoView = scroll as never; address() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.clearAllMocks(); Element.prototype.scrollIntoView = originalScroll })

it('says that Stop is final and that a paused run can go on', async () => {
  address('waiting'); server({}); show(); await tick(600)
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  let dialog = screen.getByRole('dialog', { name: 'Stop this run' })
  expect(within(dialog).getByText(/^This ends the run for good\. Unlike Pause, it cannot be resumed: .* Attendance is never deleted\.$/)).toBeTruthy()
  expect(within(dialog).getByRole('button', { name: 'Confirm' }).className).toBe('button destructive')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  dialog = screen.getByRole('dialog', { name: 'Pause this run' })
  expect(within(dialog).getByText(/You can resume this run later\./)).toBeTruthy()
  expect(within(dialog).queryByText(/for good/)).toBeNull()
  expect(within(dialog).getByRole('button', { name: 'Confirm' }).className).toBe('button primary')
})

it('greys the buttons of the open run while a new check is being saved, so none of them can reach the new one', async () => {
  const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
  for (const [id, names] of [['waiting', ['Pause', 'Stop']], ['checked', [/^Force release 10/]]] as const) {
    address(id); const calls = server({ checkDelay: 2000, runs: [checkedRun(), force('waiting', 'WAITING_ORACLE', 20)] }); show(); await tick(600)
    fireEvent.click(screen.getByLabelText('All Pakistan'))
    names.forEach((name) => expect(button(name).disabled).toBe(false))
    fireEvent.click(button('Sync and check')); await tick(300)
    expect(button('Saving check…').disabled).toBe(true)
    names.forEach((name) => { expect(button(name).disabled).toBe(true); fireEvent.click(button(name)) })
    expect(screen.queryByRole('dialog')).toBeNull()
    await tick(2500)
    expect(window.location.search).toContain('force_run=new-check')
    expect(calls.filter((call) => call.startsWith('POST'))).toHaveLength(1)
    cleanup()
  }
})

it('empties the password box after a wrong password', async () => {
  address('waiting'); server({ refuse: true }); show(); await tick(600)
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  const box = screen.getByLabelText('Administrator password') as HTMLInputElement
  fireEvent.change(box, { target: { value: 'not-the-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' })); await tick(50)
  expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toBe('Password confirmation failed.')
  expect(box.value).toBe('')
})

it('says Loading until ADD has answered, and only then that the tool is not ready or that nothing is saved', async () => {
  server({ listDelay: 2000, enabled: false, empty: true }); show(); await tick(100)
  expect(screen.queryByText(/awaiting production qualification/)).toBeNull()
  expect(screen.queryByText('No saved checks yet.')).toBeNull()
  expect(screen.getAllByText('Loading…')).toHaveLength(2)
  await tick(2500)
  expect(screen.getByText('Manual force release is awaiting production qualification.')).toBeTruthy()
  expect(screen.getByText('No saved checks yet.')).toBeTruthy()
  expect(screen.queryByText('Loading…')).toBeNull()
})

it('offers Retry when force release could not be loaded', async () => {
  const state: State = { listDown: true }; server(state); show(); await tick(50)
  expect(screen.getByRole('alert').textContent).toContain('Force release could not be loaded. Check the connection and try again.')
  expect(screen.queryByText(/awaiting production qualification/)).toBeNull()
  expect(screen.queryByText('Loading…')).toBeNull()
  state.listDown = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await tick(50)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(lines()).toHaveLength(2)
})

it('shows no error after a good check when only the list of saved runs cannot be read', async () => {
  const state: State = {}; server(state); show(); await tick(50)
  fireEvent.click(screen.getByLabelText('All Pakistan')); state.listDown = true
  fireEvent.click(screen.getByRole('button', { name: 'Sync and check' })); await tick(50)
  expect(screen.getByRole('heading', { name: 'Checking punches' })).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(lines()).toHaveLength(2)
})

it('greys Older runs while it loads, and a second press lists nothing twice', async () => {
  const calls = server({ olderDelay: 800 }); show(); await tick(50)
  expect(lines()).toHaveLength(2)
  fireEvent.click(screen.getByText('Older runs')); await tick(100)
  const button = screen.getByText('Loading…')
  expect(button.getAttribute('aria-disabled')).toBe('true')
  fireEvent.click(button); await tick(2000)
  expect(calls.filter((call) => call.includes('before='))).toHaveLength(1)
  expect(lines()).toHaveLength(4)
  expect(screen.getByText('Older runs').getAttribute('aria-disabled')).toBe('false')
})

it('goes one page on after a double press on Next, and one page back with one Previous', async () => {
  address('stopped'); server({ itemsDelay: 600 }); show(); await settle()
  expect(first()).toBe('Tower 3 · Person 1')
  fireEvent.click(screen.getByText('Next')); await tick(20); fireEvent.click(screen.getByText('Next')); await settle()
  expect(first()).toBe('Tower 3 · Person 3')
  fireEvent.click(screen.getByText('Previous')); await tick(20); fireEvent.click(screen.getByText('Next')); await settle()
  expect(first()).toBe('Tower 3 · Person 1')
  fireEvent.click(screen.getByText('Next')); await settle()
  expect(first()).toBe('Tower 3 · Person 3')
})

it('takes the connection line away when a finished run is opened, and keeps it while an open run cannot be read', async () => {
  const state: State = {}; server(state); show(); await tick(50)
  fireEvent.click(screen.getByText(/Waiting for Oracle ·/)); await tick(400); state.down = true; await tick(3500)
  expect(screen.getByText(/Connection lost/)).toBeTruthy()
  await tick(7000); expect(screen.getByText(/Connection lost/)).toBeTruthy()
  fireEvent.click(screen.getByText(/· Stopped ·/)); state.down = false; await tick(7000)
  expect(screen.getByRole('heading', { name: 'Stopped' })).toBeTruthy()
  expect(screen.queryByText(/Connection lost/)).toBeNull()
})

it('keeps the line in the list the same as the run above it', async () => {
  address('checked'); const runs = [checkedRun()]; server({ runs }); show(); await tick(600)
  expect(lines()[0]).toContain('Ready to review')
  fireEvent.click(screen.getByRole('button', { name: 'Force release 10 punches' }))
  fireEvent.change(screen.getByLabelText('Reason for release'), { target: { value: 'Checked with HR' } })
  fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Approve 10 punches' })); await tick(50)
  expect(screen.getByRole('heading', { name: 'Preparing delivery' })).toBeTruthy()
  expect(lines()[0]).toContain('Preparing delivery')
  runs[0] = checkedRun({ status: 'COMPLETED' }); await tick(3100)
  expect(screen.getByRole('heading', { name: 'Finished' })).toBeTruthy()
  expect(lines()[0]).toContain('Finished')
})

it('says Check expired in the heading and in the list when a check is too old to approve', async () => {
  address('checked'); server({ runs: [checkedRun({ signature: null, expires_at: '2020-09-23T10:55:00Z' })] }); show(); await tick(600)
  expect(screen.getByRole('heading', { name: 'Check expired' })).toBeTruthy()
  expect(lines()[0]).toContain('Check expired')
  expect(screen.queryByText(/Ready to review/)).toBeNull()
  expect(screen.getByText(/Sync and check again\./)).toBeTruthy()
})

it('opens saved run links in a new tab', async () => {
  address('stopped'); server({}); const view = show(); await tick(600)
  const link = screen.getByRole('link', { name: 'Saved run link' })
  expect([link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['_blank', 'noreferrer'])
  view.unmount()
  render(<ForcedPill evidence={{ run_id: 'stopped', administrator: 'admin', reason: 'Checked', approved_at: '2026-09-23T10:00:00Z', audit_id: 1, snapshot_id: 2, sync_command_id: 3 }} />)
  fireEvent.click(screen.getByRole('button', { name: /Forced attendance/ }))
  const saved = screen.getByRole('link', { name: 'Open saved run' })
  expect([saved.getAttribute('target'), saved.getAttribute('rel')]).toEqual(['_blank', 'noreferrer'])
})

it('goes once to a run named in the address, or to the message that it does not exist, and never otherwise', async () => {
  address('waiting'); server({}); let view = show(); await tick(10000)
  expect(scroll).toHaveBeenCalledTimes(1)
  expect((scroll.mock.contexts[0] as HTMLElement).textContent).toBe('Sync and check')
  view.unmount(); scroll.mockClear()
  address('gone'); view = show(); await tick(600)
  expect(screen.getByRole('alert').textContent).toBe('This saved run does not exist.')
  expect(scroll).toHaveBeenCalledTimes(1)
  view.unmount(); scroll.mockClear()
  address(); show(); await tick(600)
  fireEvent.click(screen.getByText(/· Stopped ·/)); await tick(600)
  expect(scroll).not.toHaveBeenCalled()
})

it.each(['waiting', 'gone'])('keeps the run a person opened while the run of the address (%s) was still on its way', async (named) => {
  address(named); server({ slowRun: named }); show(); await tick(600)
  fireEvent.click(screen.getByText(/· Stopped ·/)); await tick(600)
  expect(screen.getByRole('heading', { name: 'Stopped' })).toBeTruthy()
  await tick(5000)
  expect(screen.getByRole('heading', { name: 'Stopped' })).toBeTruthy()
  expect(screen.queryByText('This saved run does not exist.')).toBeNull()
})

it('keeps the place on the page when Back shows a run again that this page has already shown', async () => {
  const memory = new Map<string, unknown>()
  const page = () => render(<PageMemory.Provider value={memory}><ManualForceRelease devices={[]} toast={toast} /></PageMemory.Provider>)
  address('waiting'); server({}); let view = page(); await tick(600)
  expect(scroll).toHaveBeenCalledTimes(1)
  view.unmount(); scroll.mockClear(); view = page(); await tick(600)
  expect(screen.getByRole('heading', { name: 'Waiting for Oracle' })).toBeTruthy()
  fireEvent.click(screen.getByText(/· Stopped ·/)); await tick(600)
  view.unmount(); page(); await tick(600)
  expect(screen.getByRole('heading', { name: 'Stopped' })).toBeTruthy()
  expect(scroll).not.toHaveBeenCalled()
})

it('keeps the place after Back when the menu was pressed on this page before the run was opened', async () => {
  const before = new Map<string, unknown>(); const after = new Map<string, unknown>()
  const page = (memory: Map<string, unknown>) => <PageMemory.Provider value={memory}><ManualForceRelease devices={[]} toast={toast} /></PageMemory.Provider>
  server({}); const view = render(page(before)); await tick(600); view.rerender(page(after))
  fireEvent.click(screen.getByText(/· Stopped ·/)); await tick(600)
  view.unmount(); render(page(after)); await tick(600)
  expect(screen.getByRole('heading', { name: 'Stopped' })).toBeTruthy()
  expect(scroll).not.toHaveBeenCalled()
})

it('shows the people of the opened run only', async () => {
  address('stopped'); server({ itemsDelay: 600 }); show(); await settle()
  expect(first()).toBe('Tower 3 · Person 1')
  fireEvent.click(screen.getByText(/Waiting for Oracle ·/)); await tick(100)
  expect(first()).toBeUndefined()
  expect(screen.getByText('Loading punches…')).toBeTruthy()
  await settle()
  expect(first()).toBe('Tower 3 · Person 1')
  fireEvent.click(document.querySelectorAll('.safe-repair-history button')[1]); await settle()
  expect(first()).toBe('Tower 3 · Person 1')
})

it('says what ADD sends by itself and what this box is for', () => {
  server({}); show()
  expect(screen.getByText('While the automatic release is on, ADD sends the held punches it is sure about by itself. Use this box to release matching punches by hand.')).toBeTruthy()
})
