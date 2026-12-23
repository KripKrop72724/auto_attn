import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Device } from '../types'
import { IdentityBacklogRelease } from './IdentityBacklogRelease'

const devices = [{ connector_id: 'k1', zone_id: 'ZONE-KHI', zone_name: 'Karachi', firmware_family: 'zkt' }] as unknown as Device[]
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { notice: vi.fn(), error: vi.fn() }
const scope = { zone_id: 'ZONE-KHI', as_of: '2026-10-21T10:00:00Z', until_id: 90, window_hours: 72, connectors: ['k1'] }
const page = (next: number | null) => json({
  zone_id: 'ZONE-KHI', scanned: 600, next_after_id: next, window_hours: 72, as_of: scope.as_of, until_id: 90, release_enabled: true, automatic_zone_enabled: false,
  devices: [{ connector_id: 'k1', name: 'Karachi gate' }], groups: [{ connector_id: 'k1', source: 'DUMP_RECONNECT', age: 'OLDER', held: 2, provable: 1, next_snapshot: 0 }],
  held_total: 1000, approval: { scope, expires_at: '2099-10-21T22:00:00Z', signature: 'f'.repeat(64) },
})
const busy = () => json({ detail: { code: 'PREVIEW_BUSY', message: 'Another zone check is running.' } }, 409)
const run = {
  job_id: 'run-1', zone_id: 'ZONE-KHI', status: 'RELEASING', paused: false, actor: 'admin', reason: 'Reviewed', connectors: [], checked_at: null, approved: 9, released: 1,
  delivered: 0, waiting_oracle: 1, kept_held: 0, left_to_snapshot: 0, needs_review: 0, waiting_reason: null, created_at: scope.as_of, updated_at: scope.as_of, completed_at: null,
}
let previews: Array<(value: Response) => void>
let runs: unknown[]
let progress: () => Response
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const answer = async (value: Response) => { const give = previews.shift()!; give(value); await tick() }
const zone = () => screen.getByLabelText('Zone') as HTMLSelectElement
const start = async () => { fireEvent.click(screen.getByRole('button', { name: 'Check zone' })); await tick() }
beforeEach(() => {
  vi.useFakeTimers()
  previews = []; runs = []; progress = () => json(run)
  toast.notice.mockReset()
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://add.test').pathname
    if (path.endsWith('/preview')) return new Promise<Response>((resolve) => { previews.push(resolve) })
    return Promise.resolve(path.endsWith('/releases') ? json({ rows: runs }) : progress())
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })
const show = async () => {
  render(<IdentityBacklogRelease devices={devices} toast={toast} />)
  fireEvent.change(zone(), { target: { value: 'ZONE-KHI' } })
  await tick()
}

it('starts each check with "Counting…" and locks the zone until it is through', async () => {
  await show()
  await start()
  expect(screen.getByRole('button', { name: 'Counting…' })).toBeTruthy()
  expect(zone().disabled).toBe(true)
  await answer(page(41))
  expect(screen.getByRole('button', { name: 'Checking 600 of 1,000' })).toBeTruthy()
  await answer(page(null))
  expect(zone().disabled).toBe(false)
  expect(screen.getByRole('table')).toBeTruthy()
  // The next check does not start with the numbers of the one before.
  await start()
  expect(screen.getByRole('button', { name: 'Counting…' })).toBeTruthy()
  expect(toast.notice).not.toHaveBeenCalled()
})

it('says that it waits for another check, and stops without an error', async () => {
  await show()
  await start()
  await answer(busy())
  expect(screen.getByRole('button', { name: 'Another check is running, waiting…' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Stop checking' }))
  await tick(1500)
  expect(previews).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Check zone' })).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(toast.notice.mock.calls).toEqual([['Check stopped. Nothing was released.']])
})

it('says that the connection is lost while a release runs, until ADD answers again', async () => {
  runs = [run]
  progress = () => json({ detail: 'down' }, 502)
  await show()
  expect(screen.queryByText(/Connection lost/)).toBeNull()
  await tick(3000)
  expect(screen.getByText('Connection lost. Your run is saved and continues on ADD. Reconnecting…')).toBeTruthy()
  progress = () => json(run)
  await tick(3000)
  expect(screen.queryByText(/Connection lost/)).toBeNull()
})
