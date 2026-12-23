import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { UnknownSyncedRelease } from './UnknownSyncedRelease'

let countedAt: string | null
vi.mock('./UnknownIdentityAutoRelease', () => ({ UnknownIdentityAutoRelease: () => <p>panel</p> }))
vi.mock('./unknownAutoRelease', () => ({ useUnknownAutoReleaseStatus: () => ({ data: { hr_release: true, backlog: { counted_at: countedAt } } }) }))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
let answer: () => Response
const view = (active: boolean) => <UnknownSyncedRelease active={active} onToggle={vi.fn()} selectedIds={[]} clearSelection={vi.fn()} refresh={vi.fn()} />
const button = () => screen.getByRole('button', { name: /^Held · CNIC on synced user/ })
const calls = () => vi.mocked(fetch).mock.calls.length
beforeEach(() => {
  countedAt = '2026-11-05T13:59:20Z'
  answer = () => json({ count: 895, devices: [] })
  vi.stubGlobal('fetch', vi.fn(async () => answer()))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('says "not counted" and gives the reason right under the button when the count fails', async () => {
  answer = () => json({ detail: 'ADD could not count in time.' }, 503)
  const page = render(view(true))
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toBe('ADD could not count in time.')
  expect(alert.previousElementSibling?.className).toBe('attendance-unknown-synced-bar')
  expect(button().textContent).toContain('not counted')
  page.rerender(view(false))
  expect(screen.queryByRole('alert')).toBeNull()
})

it('counts again when the panel below has a new count, and only while the filter is on', async () => {
  const page = render(view(true))
  await waitFor(() => expect(button().textContent).toContain('895'))
  expect(button().title).toContain('Includes punches that wait for a person.')
  page.rerender(view(true))
  expect(calls()).toBe(1)

  answer = () => json({ count: 595, devices: [] })
  countedAt = '2026-11-05T14:00:20Z'
  page.rerender(view(true))
  await waitFor(() => expect(button().textContent).toContain('595'))
  expect(calls()).toBe(2)

  page.rerender(view(false))
  countedAt = '2026-11-05T14:01:20Z'
  page.rerender(view(false))
  expect(calls()).toBe(2)
  expect(button().title).toBe('')
})

it('never lets a slow older count replace a newer one', async () => {
  const waiting: Array<(value: Response) => void> = []
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { waiting.push(resolve) })))
  const page = render(view(true))
  await waitFor(() => expect(waiting).toHaveLength(1))
  countedAt = '2026-11-05T14:00:20Z'
  page.rerender(view(true))
  await waitFor(() => expect(waiting).toHaveLength(2))
  waiting[1](json({ count: 595, devices: [] }))
  await waitFor(() => expect(button().textContent).toContain('595'))
  await act(async () => { waiting[0](json({ count: 895, devices: [] })) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  expect(button().textContent).toContain('595')
})

it('starts with "…" again when the filter is turned on after a count that failed meanwhile', async () => {
  const waiting: Array<(value: Response) => void> = []
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { waiting.push(resolve) })))
  const page = render(view(true))
  await waitFor(() => expect(waiting).toHaveLength(1))
  page.rerender(view(false))
  await act(async () => { waiting[0](json({ detail: 'ADD could not count in time.' }, 503)) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  page.rerender(view(true))
  expect(button().textContent).toContain('…')
  expect(screen.queryByRole('alert')).toBeNull()
})
