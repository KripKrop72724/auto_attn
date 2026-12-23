import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ManualForceRelease, type ForceRun } from './ManualForceRelease'
import { SafeAttendanceRepair } from './SafeAttendanceRepair'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { notice: vi.fn(), error: vi.fn() }
const answers = new Map<string, (value: Response) => void>()
/** Rows of a run are answered only when the test says so. */
const give = (id: string, value: Response) => act(async () => { answers.get(id)!(value); answers.delete(id) })
let list: () => Response
beforeEach(() => {
  answers.clear()
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://add.test').pathname
    const id = /([^/]+)\/items$/.exec(path)?.[1]
    if (id) return new Promise<Response>((resolve) => { answers.set(id, resolve) })
    return Promise.resolve(list())
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/attendance?view=needs-review') })

const forceRun = (id: string, connectors: number): ForceRun => ({
  job_id: id, status: 'COMPLETED', actor: 'admin', signature: null, execution_enabled: true, last_error: null,
  counts: { checked: 1, ready: 0, review: 0, waiting: 0, confirmed: 1, stopped: 0, skipped: 0, already_confirmed: 0, already_delivering: 0, unavailable_devices: 0 },
  created_at: '2026-09-22T10:00:00Z', updated_at: '2026-09-22T10:00:00Z', expires_at: null,
  devices: Array.from({ length: connectors }, (_, index) => ({ connector_id: `${id}-${index}`, name: `Gate ${index}`, serial: 'S', status: 'DONE', checked: 1, ready: 0, synced_at: null, error: null })),
})
const forceItems = (name: string, next: number | null = null) => json({ rows: [{ id: 1, status: 'CONFIRMED', reason: 'ok', name, user_id: '7', device_name: 'Gate', device_serial: 'S', time: '2026-09-22T10:00:00Z' }], next_cursor: next })
const line = (devices: number) => screen.getByRole('button', { name: new RegExp(`${devices} devices$`) })

it('shows no person of the run opened before while the next saved run loads', async () => {
  list = () => json({ enabled: true, rows: [forceRun('a', 2), forceRun('b', 3)], next_cursor: null })
  render(<ManualForceRelease devices={[]} toast={toast} />)
  await screen.findByRole('button', { name: /2 devices$/ })
  fireEvent.click(line(2))
  await waitFor(() => expect(answers.has('a')).toBe(true))
  await give('a', forceItems('Ayesha Khan'))
  expect(screen.getByText(/Ayesha Khan/)).toBeTruthy()

  fireEvent.click(line(3))
  expect(screen.queryByText(/Ayesha Khan/)).toBeNull()
  expect(screen.getByText('Loading punches…')).toBeTruthy()
  expect(screen.queryByText('No punches in this view yet.')).toBeNull()
  await waitFor(() => expect(answers.has('b')).toBe(true))
  await give('b', forceItems('Bilal Ahmed'))
  expect(screen.getByText(/Bilal Ahmed/)).toBeTruthy()
  expect(screen.queryByText('Loading punches…')).toBeNull()

  // The same run once more: nothing asks for its rows again, so they stay.
  fireEvent.click(line(3))
  expect(screen.getByText(/Bilal Ahmed/)).toBeTruthy()
})

it('leaves no names behind when the rows of the next run cannot be loaded', async () => {
  list = () => json({ enabled: true, rows: [forceRun('a', 2), forceRun('b', 3)], next_cursor: null })
  render(<ManualForceRelease devices={[]} toast={toast} />)
  await screen.findByRole('button', { name: /2 devices$/ })
  fireEvent.click(line(2))
  await waitFor(() => expect(answers.has('a')).toBe(true))
  await give('a', forceItems('Ayesha Khan'))
  fireEvent.click(line(3))
  await waitFor(() => expect(answers.has('b')).toBe(true))
  await give('b', json({ detail: 'ADD is busy.' }, 503))
  expect(screen.getByRole('alert').textContent).toContain('The punches of this run could not be loaded.')
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
  expect(screen.queryByText(/Ayesha Khan/)).toBeNull()
  expect(screen.queryByText('Loading punches…')).toBeNull()
})

const repair = (id: string, confirmed: number) => ({
  job_id: id, status: 'COMPLETED', actor: `admin ${id}`, counts: { checked: 1, ready: 0, waiting: 0, confirmed, review: 0, stopped: 0 },
  check_complete: true, created_at: '2026-09-22T10:00:00Z', updated_at: '2026-09-22T10:00:00Z', expires_at: null, signature: null,
  last_error: null, execution_enabled: true, eligible_at_check: 1, devices: [],
})
const repairItems = (name: string) => json({ rows: [{ id: 1, name, reason: 'ok', time: '2026-09-22T10:00:00Z' }], next_cursor: null })

it('keeps the people of the repair run that was opened last', async () => {
  list = () => json({ rows: [repair('a', 1), repair('b', 2)], next_cursor: null })
  render(<SafeAttendanceRepair devices={[]} toast={toast} />)
  fireEvent.click(await screen.findByRole('button', { name: /1 confirmed/ }))
  await waitFor(() => expect(answers.has('a')).toBe(true))
  fireEvent.click(screen.getByRole('button', { name: /2 confirmed/ }))
  await waitFor(() => expect(answers.has('b')).toBe(true))
  await give('b', repairItems('Bilal Ahmed'))
  await give('a', repairItems('Ayesha Khan'))
  expect(screen.getByText(/Bilal Ahmed/)).toBeTruthy()
  expect(screen.queryByText(/Ayesha Khan/)).toBeNull()
  // Opening another one takes the names away at once.
  fireEvent.click(screen.getByRole('button', { name: /1 confirmed/ }))
  expect(screen.queryByText(/Bilal Ahmed/)).toBeNull()
})

it('offers Retry when the repair history could not be loaded', async () => {
  list = () => json({ detail: 'ADD is busy.' }, 503)
  render(<SafeAttendanceRepair devices={[]} toast={toast} />)
  expect((await screen.findByRole('alert')).textContent).toContain('ADD is busy.')
  expect(screen.queryByText('No earlier repair runs were recorded.')).toBeNull()
  list = () => json({ rows: [repair('a', 1)], next_cursor: null })
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByRole('button', { name: /1 confirmed/ })).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
})
