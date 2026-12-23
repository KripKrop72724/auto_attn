import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceRepairJob, Device } from '../types'
import { AttendanceReleaseHistory } from './AttendanceRelease'

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const devices = [
  { connector_id: 'c1', display_name: 'Tower 3', zkt: { serial: 'A1' } },
  { connector_id: 'c2', display_name: 'North gate', zkt: { serial: 'B2' } },
] as unknown as Device[]
const release = (id: string, name: string, connector: string, extra: Record<string, unknown> = {}) => ({
  job_id: id, status: 'PAUSED', release_state: 'Paused', phase: 'PAUSED', connector_id: connector, device_id: '1', actor: 'admin',
  created_at: '2026-08-12T09:00:00Z', targets: [{ display_name: name }], items: [], items_next_cursor: null,
  totals: { events: 1, selected: 1, safe: 1, excluded: 0, completed_events: 0, attention_events: 0 },
  preparation_attempt_count: 0, ...extra,
}) as unknown as AttendanceRepairJob
const first = release('job-1', 'Ayesha Khan', 'c1')
const second = release('job-2', 'Bilal Ahmed', 'c2')
const toast = { notice: vi.fn(), error: vi.fn() }

type Answer = Response | Promise<Response>
let list: () => Answer
let details: Record<string, () => Answer>
let posts: Array<{ path: string; body: Record<string, unknown> }>
let control: () => Answer
/** An answer that comes only when the test says so. */
const held = () => {
  let give!: (value: Response) => void
  const answer = new Promise<Response>((resolve) => { give = resolve })
  return { answer, give: (value: Response) => act(async () => { give(value) }) }
}
const page = (rows: AttendanceRepairJob[]) => json({ rows, next_cursor: null, totals: { all: rows.length, active: 0, attention: 0 }, worker: {} })
const heading = () => document.querySelector('.release-history-detail h2')?.textContent ?? null
const row = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) })
const show = (props: { initialJobId?: string } = {}) => render(<AttendanceReleaseHistory devices={devices} revision={0} toast={toast} {...props} />)

describe('release history', () => {
  beforeEach(() => {
    list = () => page([first, second])
    details = { 'job-1': () => json(first), 'job-2': () => json(second) }
    posts = []
    control = () => json({ ...first, status: 'CANCELLED', release_state: 'Cancelled' })
    toast.notice.mockReset()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'https://add.test').pathname
      if (init?.method === 'POST') {
        posts.push({ path, body: JSON.parse(String(init.body)) })
        return control()
      }
      if (path === '/api/v2/attendance-releases') return list()
      return details[path.split('/').at(-1)!]()
    }))
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('says that it is loading until the first answer, then that there are no old releases', async () => {
    const slow = held()
    list = () => slow.answer
    const view = show()
    expect(screen.getByText('Loading releases…')).toBeTruthy()
    expect(screen.queryByText(/No old releases found|No releases recorded/)).toBeNull()
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled())
    expect(screen.getByText('Loading releases…')).toBeTruthy()
    await slow.give(page([]))
    expect(screen.getByText('No old releases found.')).toBeTruthy()
    expect(screen.getByText('New sends and releases are not added here.')).toBeTruthy()
    expect(screen.queryByText('Loading releases…')).toBeNull()
    // The sentence does not blink while the list is read again.
    const again = held()
    list = () => again.answer
    const calls = vi.mocked(fetch).mock.calls.length
    view.rerender(<AttendanceReleaseHistory devices={devices} revision={1} toast={toast} />)
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThan(calls), { timeout: 5000 })
    expect(screen.getByText('No old releases found.')).toBeTruthy()
    await again.give(page([]))
  }, 15000)

  it('says nothing about old releases beside a failed load', async () => {
    list = () => json({ detail: 'ADD is busy.' }, 503)
    show()
    expect((await screen.findByRole('alert')).textContent).toContain('ADD is busy.')
    expect(screen.queryByText('Loading releases…')).toBeNull()
    expect(screen.queryByText('No old releases found.')).toBeNull()
  })

  it('stays on the release that was clicked last when an earlier answer comes late', async () => {
    const slow = held()
    details['job-1'] = () => slow.answer
    show()
    fireEvent.click(await screen.findByRole('button', { name: /^Ayesha Khan/ }))
    fireEvent.click(row('Bilal Ahmed'))
    await waitFor(() => expect(heading()).toBe('Bilal Ahmed'))
    expect(document.querySelector('.release-history-detail .panel-header')?.textContent).toContain('North gate · created')
    await slow.give(json(first))
    expect(heading()).toBe('Bilal Ahmed')
  })

  it('does not open a release again that was closed while it was loading', async () => {
    show()
    fireEvent.click(await screen.findByRole('button', { name: /^Bilal Ahmed/ }))
    await waitFor(() => expect(heading()).toBe('Bilal Ahmed'))
    const slow = held()
    details['job-1'] = () => slow.answer
    fireEvent.click(row('Ayesha Khan'))
    fireEvent.click(screen.getByRole('button', { name: 'Close release details' }))
    await slow.give(json(first))
    expect(heading()).toBeNull()
  })

  it('ignores a late refresh and late outcomes of a release that is no longer open', async () => {
    details['job-1'] = () => json({ ...first, status: 'RUNNING', items_next_cursor: 5 })
    show()
    fireEvent.click(await screen.findByRole('button', { name: /^Ayesha Khan/ }))
    const more = await screen.findByRole('button', { name: 'Load more outcomes' })
    const outcomes = held()
    details['job-1'] = () => outcomes.answer
    fireEvent.click(more)
    // The refresh every three seconds asks for the same release and waits as well.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 3200)) })
    fireEvent.click(row('Bilal Ahmed'))
    await waitFor(() => expect(heading()).toBe('Bilal Ahmed'))
    await outcomes.give(json({ ...first, status: 'RUNNING' }))
    expect(heading()).toBe('Bilal Ahmed')
  }, 15000)

  it('acts on the release whose button was pressed, and names it', async () => {
    show()
    fireEvent.click(await screen.findByRole('button', { name: /^Ayesha Khan/ }))
    await waitFor(() => expect(heading()).toBe('Ayesha Khan'))
    const slow = held()
    details['job-2'] = () => slow.answer
    fireEvent.click(row('Bilal Ahmed'))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel uncommitted' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('Ayesha Khan · Tower 3.')
    await slow.give(json(second))
    expect(heading()).toBe('Bilal Ahmed')
    expect(dialog.textContent).toContain('Ayesha Khan · Tower 3.')
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'Approved by mistake' } })
    fireEvent.change(within(dialog).getByLabelText('Current administrator password'), { target: { value: 'secret' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel uncommitted work' }))
    await waitFor(() => expect(toast.notice).toHaveBeenCalled())
    expect(posts.map((post) => post.path)).toEqual(['/api/v2/attendance-releases/job-1/cancel'])
  })

  it('empties the password after a wrong one and keeps the reason', async () => {
    control = () => json({ detail: 'Password confirmation failed.' }, 403)
    show()
    fireEvent.click(await screen.findByRole('button', { name: /^Ayesha Khan/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel uncommitted' }))
    const dialog = screen.getByRole('dialog')
    const password = within(dialog).getByLabelText('Current administrator password') as HTMLInputElement
    fireEvent.change(within(dialog).getByLabelText('Reason'), { target: { value: 'Approved by mistake' } })
    fireEvent.change(password, { target: { value: 'wrong' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel uncommitted work' }))
    await waitFor(() => expect(password.value).toBe(''))
    expect((within(dialog).getByLabelText('Reason') as HTMLTextAreaElement).value).toBe('Approved by mistake')
    expect(posts).toHaveLength(1)
  })
})
