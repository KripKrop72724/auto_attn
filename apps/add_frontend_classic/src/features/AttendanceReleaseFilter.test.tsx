import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AttendanceRepairJob } from '../types'
import { AttendanceReleaseHistory } from './AttendanceRelease'

const job = (id: string, name: string) => ({
  job_id: id, connector_id: 'connector-one', device_id: '1', actor: 'operator', status: 'COMPLETED', phase: 'DONE',
  created_at: '2026-12-20T09:00:00Z', totals: { events: 1, excluded: 0 }, targets: [{ display_name: name }],
}) as unknown as AttendanceRepairJob
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('dims the rows of the old filter, but never during a live refresh', async () => {
  const waiting: Array<() => void> = []
  let calls = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    calls += 1
    if (calls > 1) await new Promise<void>((resolve) => waiting.push(resolve))
    const rows = [url.searchParams.get('status') ? job('two', 'New Person') : job('one', 'Old Person')]
    return new Response(JSON.stringify({ preview_enabled: true, execution_enabled: true, rows, next_cursor: null, totals: { all: 1 }, worker: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  const page = (revision: number) => <AttendanceReleaseHistory devices={[]} revision={revision} toast={toast} />
  const { container, rerender } = render(page(0))
  await screen.findByText('Old Person')
  const list = container.querySelector('.release-history-list') as HTMLElement

  rerender(page(1))
  await waitFor(() => expect(waiting).toHaveLength(1))
  expect(list.getAttribute('aria-busy')).toBe('true')
  expect(list.classList.contains('is-loading')).toBe(false)
  waiting[0]()
  await waitFor(() => expect(list.getAttribute('aria-busy')).toBe('false'))

  fireEvent.change(screen.getByLabelText('Filter release history by status'), { target: { value: 'CANCELLED' } })
  await waitFor(() => expect(list.classList.contains('is-loading')).toBe(true))
  await waitFor(() => expect(waiting).toHaveLength(2))
  waiting[1]()
  expect(await screen.findByText('New Person')).toBeTruthy()
  expect(list.classList.contains('is-loading')).toBe(false)
})
