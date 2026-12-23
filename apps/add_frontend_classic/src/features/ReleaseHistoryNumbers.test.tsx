import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AttendanceRepairJob, Device } from '../types'
import { AttendanceReleaseHistory } from './AttendanceRelease'

const device = { connector_id: 'connector-one', device_id: '1', display_name: 'Tower · 3rd Floor', state: 'ONLINE', connected: true } as unknown as Device
const job = (id: string, connector: string) => ({
  job_id: id, connector_id: connector, device_id: '1', actor: 'admin', status: 'COMPLETED', phase: 'DONE', targets: [{ display_name: `Person ${id}` }],
  totals: { employees: 1, events: 2, excluded: 0, completed_employees: 1, completed_events: 2, attention_events: 0 },
  wait_reason: null, created_at: '2026-08-12T09:00:00Z', approved_at: null, started_at: null, completed_at: null, preparation_attempt_count: 0, items: [],
}) as unknown as AttendanceRepairJob
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const answer = (rows: AttendanceRepairJob[], all = rows.length) => ({
  preview_enabled: true, execution_enabled: true, rows, next_cursor: null, totals: { all, active: 4, attention: 3 },
  worker: { heartbeat: { state: 'IDLE' }, waiting_downstream_items: 5 },
})
const show = () => render(<AttendanceReleaseHistory devices={[device]} revision={0} toast={{ notice: vi.fn(), error: vi.fn() }} />)
const boxes = () => within(screen.getByRole('region', { name: 'Release history totals' }))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('shows a dash in every box and says Loading until the real numbers are there', async () => {
  let release: (value: Response) => void = () => undefined
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((done) => { release = done })))
  show()
  expect(boxes().getAllByText('—')).toHaveLength(4)
  expect(boxes().queryByText('0')).toBeNull()
  expect(boxes().queryByText('Unknown')).toBeNull()
  expect(boxes().getByText('Loading…')).toBeTruthy()
  expect(screen.getByText('Loading releases…')).toBeTruthy()
  expect(screen.queryByText('No old releases found.')).toBeNull()
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  release(json(answer([], 14)))
  expect(await boxes().findByText('14')).toBeTruthy()
  expect(boxes().getByText('Ready')).toBeTruthy()
  expect(boxes().getByText('5 waiting downstream')).toBeTruthy()
  expect(boxes().queryByText('—')).toBeNull()
  expect(screen.getByText('No old releases found.')).toBeTruthy()
  expect(screen.queryByText('Loading releases…')).toBeNull()
})

it('keeps the dashes after a failure and does not say that there are no releases', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'ADD is busy.' }, 503)))
  show()
  expect((await screen.findByRole('alert')).textContent).toBe('ADD is busy.')
  expect(boxes().getAllByText('—')).toHaveLength(4)
  expect(boxes().getByText('Could not be loaded')).toBeTruthy()
  expect(screen.queryByText('No old releases found.')).toBeNull()
  expect(screen.queryByText('Loading releases…')).toBeNull()
})

it('names the machine of an opened release, also when it was removed', async () => {
  const jobs = [job('one', 'connector-one'), job('two', 'removed')]
  vi.stubGlobal('fetch', vi.fn(async (path: string) => json(jobs.find((row) => path.endsWith(`/${row.job_id}`)) ?? answer(jobs))))
  show()
  fireEvent.click(await screen.findByRole('button', { name: /Person one/ }))
  expect(await screen.findByText(/^Tower · 3rd Floor · created .* by admin$/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /Person two/ }))
  expect(await screen.findByText(/^Terminal 1 · created .* by admin$/)).toBeTruthy()
})
