import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Device } from '../types'
import { ManualForceRelease, type ForceRun } from './ManualForceRelease'

const toast = { notice: vi.fn(), error: vi.fn() }
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
const counts = { checked: 1234, ready: 0, review: 0, waiting: 0, confirmed: 20, stopped: 0, skipped: 0, already_confirmed: 0, already_delivering: 0, unavailable_devices: 0 }
const force = (extra: Partial<ForceRun> = {}): ForceRun => ({
  job_id: 'one', status: 'COMPLETED', actor: 'admin', signature: null, execution_enabled: true, created_at: '2026-09-23T10:40:00Z', updated_at: '2026-09-23T10:40:00Z',
  expires_at: null, last_error: null, devices: [], counts, ...extra,
})
const device = (connector_id: string, display_name: string, serial: string) => ({
  connector_id, display_name, zone_name: display_name, zone_id: display_name, hardware_id: connector_id, connected: true, zkt: { serial },
}) as unknown as Device
// In small steps, so that each answer is drawn before the next timer begins.
const tick = async (ms: number) => { for (let left = ms; left > 0; left -= 100) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 100)) }) }
const sleep = (ms = 0) => new Promise((done) => setTimeout(done, ms))

type State = { run?: ForceRun; pages?: number[]; status?: string; attention?: boolean; itemsDown?: boolean; itemsDelay?: number; checkDelay?: number }
/** `pages` holds the number of punches on each page of the list. */
function server(state: State) {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'http://x'); const parts = url.pathname.split('/').filter(Boolean)
    calls.push(`${init?.method || 'GET'} ${url.pathname}${url.search}`)
    if (init?.method === 'POST') { await sleep(state.checkDelay); return json(force({ job_id: 'late-run', status: 'CHECKING' })) }
    if (parts[4] === 'items') {
      await sleep(state.itemsDelay)
      if (state.itemsDown) throw new TypeError('Failed to fetch')
      const pages = state.pages ?? [1]; const page = Number(url.searchParams.get('cursor') || 0)
      return json({
        rows: Array.from({ length: pages[page] }, (_, index) => ({ id: page * 100 + index + 1, status: state.status ?? 'CONFIRMED', needs_attention: state.attention, reason: 'Saved.', name: `Person ${page * 100 + index + 1}`, user_id: String(page * 100 + index + 1), device_name: 'Tower 3', device_serial: 'DEMO', time: '2026-09-23T10:00:00Z' })),
        next_cursor: page + 1 < pages.length ? page + 1 : null,
      })
    }
    return json(parts.length === 3 ? { enabled: true, rows: [state.run ?? force()], next_cursor: null } : state.run ?? force())
  }))
  return calls
}
const show = (devices: Device[] = []) => render(<ManualForceRelease devices={devices} toast={toast} />)
const address = (run?: string) => window.history.replaceState({ idx: 4 }, '', `/attendance?view=needs-review${run ? `&force_run=${run}` : ''}`)
const place = () => screen.queryByText(/^Punches [\d,]+ to /)?.textContent ?? null
beforeEach(() => { vi.useFakeTimers(); address('one') })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('says which punches of a long check are shown, and changes the words together with the list', async () => {
  const state: State = { pages: [25, 25, 7], itemsDelay: 500 }; server(state); show(); await tick(1000)
  expect(place()).toBe('Punches 1 to 25 of 1,234')
  fireEvent.click(screen.getByText('Next')); await tick(300)
  expect(place()).toBe('Punches 1 to 25 of 1,234')
  await tick(1000)
  expect(place()).toBe('Punches 26 to 50 of 1,234')
  fireEvent.click(screen.getByText('Next')); await tick(1000)
  expect(place()).toBe('Punches 51 to 57 of 1,234')
  fireEvent.click(screen.getByText('Previous')); state.itemsDown = true; await tick(1000)
  expect(place()).toBe('Punches 51 to 57 of 1,234')
  state.itemsDown = false; fireEvent.click(screen.getByText('Retry')); await tick(1000)
  expect(place()).toBe('Punches 26 to 50 of 1,234')
})

it('leaves the total out with a choice, a search or a check that still runs, and says nothing for one short page', async () => {
  server({ pages: [25, 3] }); let view = show(); await tick(600)
  fireEvent.change(screen.getByLabelText('Show punches'), { target: { value: 'CONFIRMED' } }); await tick(600)
  expect(place()).toBe('Punches 1 to 25')
  fireEvent.change(screen.getByLabelText('Show punches'), { target: { value: '' } })
  fireEvent.change(screen.getByLabelText('Find an employee'), { target: { value: 'Person' } }); await tick(600)
  expect(place()).toBe('Punches 1 to 25')
  view.unmount()
  server({ pages: [25, 3], run: force({ status: 'CHECKING' }) }); view = show(); await tick(600)
  expect(place()).toBe('Punches 1 to 25')
  view.unmount()
  server({ pages: [4] }); show(); await tick(600)
  expect(screen.getByText(/Person 4/)).toBeTruthy()
  expect(place()).toBeNull()
})

it('gives the total only for rows of the whole check, also when the list of the next choice cannot be loaded', async () => {
  const state: State = { pages: [25, 3] }; server(state); show(); await tick(600)
  fireEvent.change(screen.getByLabelText('Show punches'), { target: { value: 'CONFIRMED' } }); await tick(600)
  expect(place()).toBe('Punches 1 to 25')
  state.itemsDown = true
  fireEvent.change(screen.getByLabelText('Show punches'), { target: { value: '' } }); await tick(600)
  // The rows of the choice are still on screen, so they do not count as part of all 1,234.
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(place()).toBe('Punches 1 to 25')
  state.itemsDown = false; fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await tick(600)
  expect(place()).toBe('Punches 1 to 25 of 1,234')
})

it('says once where to look for what to do with punches that cannot be released', async () => {
  server({ pages: [3], status: 'NEEDS_REVIEW' }); const view = show(); await tick(600)
  expect(screen.getAllByText('Force release cannot send the punches marked “Cannot release”. To see what to do, look the person up under All events.')).toHaveLength(1)
  view.unmount()
  // Oracle refused these after the approval: they are marked “Needs attention”, not “Cannot release”.
  server({ pages: [3], status: 'NEEDS_REVIEW', attention: true }); const refused = show(); await tick(600)
  expect(screen.getAllByText('Needs attention')).toHaveLength(3)
  expect(screen.queryByText(/look the person up under All events/)).toBeNull()
  refused.unmount()
  server({ pages: [3] }); show(); await tick(600)
  expect(screen.queryByText(/look the person up under All events/)).toBeNull()
})

it('offers Retry when the punches of a finished run could not be loaded', async () => {
  const state: State = { itemsDown: true }; server(state); show(); await tick(600)
  expect(screen.getByRole('alert').textContent).toContain('The punches of this run could not be loaded.')
  expect(screen.queryByText('No punches in this view yet.')).toBeNull()
  expect(screen.queryByText('Loading punches…')).toBeNull()
  state.itemsDown = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await tick(20)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('Loading punches…')).toBeTruthy()
  await tick(600)
  expect(screen.getByText(/Person 1/)).toBeTruthy()
})

it('lets Next ask again for a page that could not be loaded, without counting it twice', async () => {
  const state: State = { pages: [25, 25, 7] }; server(state); show(); await tick(600)
  state.itemsDown = true; fireEvent.click(screen.getByText('Next')); await tick(600)
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.getByText('Next').getAttribute('aria-disabled')).toBe('false')
  fireEvent.click(screen.getByText('Next')); await tick(600)
  expect(place()).toBe('Punches 1 to 25 of 1,234')
  state.itemsDown = false; fireEvent.click(screen.getByText('Next')); await tick(600)
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  expect(place()).toBe('Punches 26 to 50 of 1,234')
  fireEvent.click(screen.getByText('Previous')); await tick(600)
  expect(place()).toBe('Punches 1 to 25 of 1,234')
})

it('lists the stopped punches with the last choice of Show punches', async () => {
  const calls = server({}); show(); await tick(600)
  const choice = screen.getByLabelText('Show punches') as HTMLSelectElement
  expect([...choice.options].map((option) => option.textContent)).toEqual([
    'All results', 'Ready to release', 'Cannot release', 'Skipped after recheck', 'Excluded', 'Waiting for Oracle', 'Confirmed by Oracle', 'Stopped',
  ])
  fireEvent.change(choice, { target: { value: 'STOPPED' } }); await tick(600)
  expect(calls.some((call) => call.includes('state=STOPPED'))).toBe(true)
})

it('leaves the address alone when a check is answered after its page was left, and writes it while it is open', async () => {
  address(); server({ checkDelay: 2000 }); const view = show(); await tick(50)
  fireEvent.click(screen.getByLabelText('All Pakistan')); fireEvent.click(screen.getByText('Sync and check')); await tick(100)
  view.unmount(); window.history.replaceState({ idx: 5 }, '', '/attendance?view=all-events'); await tick(4000)
  expect(window.location.search).toBe('?view=all-events')
  address(); show(); await tick(50)
  fireEvent.click(screen.getByLabelText('All Pakistan')); fireEvent.click(screen.getByText('Sync and check')); await tick(4000)
  expect(window.location.search).toContain('force_run=late-run')
  expect(window.history.state).toEqual({ idx: 4 })
})

it('finds a device whatever spaces are typed, and says when there is none', async () => {
  address(); server({}); show([device('a', 'LF-ZONE-MARDAN-01', 'AAA1'), device('b', 'LF-ZONE-SAHIWAL-01', 'BBB1')]); await tick(50)
  const box = screen.getByLabelText('Find a device')
  const picker = screen.getByRole('group', { name: 'Select devices' })
  const found = () => within(picker).queryAllByRole('checkbox').map((tickBox) => tickBox.closest('label')?.querySelector('strong')?.textContent)
  for (const [typed, name] of [['mardan 01', 'LF-ZONE-MARDAN-01'], [' sahiwal ', 'LF-ZONE-SAHIWAL-01'], ['01  mardan', 'LF-ZONE-MARDAN-01'], ['bbb1', 'LF-ZONE-SAHIWAL-01'], ['mardan-01', 'LF-ZONE-MARDAN-01']]) {
    fireEvent.change(box, { target: { value: typed } })
    expect(found()).toEqual([name])
  }
  fireEvent.click(within(picker).getByRole('checkbox'))
  expect(screen.getByText('1 device selected')).toBeTruthy()
  fireEvent.change(box, { target: { value: 'zzz' } })
  expect(found()).toEqual([])
  expect(within(picker).getByText('No device matches this search.')).toBeTruthy()
  expect(screen.getByText('1 device selected (1 not shown)')).toBeTruthy()
  fireEvent.change(box, { target: { value: '  ' } })
  expect(found()).toHaveLength(2)
  expect(within(picker).queryByText('No device matches this search.')).toBeNull()
})

it('writes one punch and one device as one, and big numbers with a comma', async () => {
  const devices = [{ connector_id: 'a', name: 'Tower 3', serial: 'DEMO', status: 'CHECKED', checked: 2, ready: 1, synced_at: null, error: null }]
  server({ run: force({ status: 'CHECKED', signature: 'a'.repeat(64), expires_at: '2099-09-23T10:55:00Z', devices, counts: { ...counts, ready: 1, review: 1, unavailable_devices: 1, already_delivering: 1 } }) })
  const view = show(); await tick(600)
  expect(screen.getByText('1 punch already has a delivery in progress and will not be sent again.')).toBeTruthy()
  expect(document.querySelector('.safe-repair-history')?.textContent).toMatch(/· 1 device$/)
  fireEvent.click(screen.getByRole('button', { name: 'Force release 1 punch' }))
  expect(within(screen.getByRole('dialog')).getByText('1 ready device. 1 punch cannot be released; 1 device is unavailable.')).toBeTruthy()
  view.unmount()
  server({ run: force({ counts: { ...counts, confirmed: 1200, attention: 1, already_delivering: 1100 } }) }); show(); await tick(600)
  expect(screen.getByText(/^1,200 confirmed · .* · 1 needs attention$/)).toBeTruthy()
  expect(screen.getByText('1,100 punches already have a delivery in progress and will not be sent again.')).toBeTruthy()
})

it('says only once that a paused run refreshes the terminals first', async () => {
  server({ run: force({ status: 'PAUSED' }) }); show(); await tick(600)
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
  expect(within(screen.getByRole('dialog')).getAllByText(/terminals/)).toHaveLength(1)
})
