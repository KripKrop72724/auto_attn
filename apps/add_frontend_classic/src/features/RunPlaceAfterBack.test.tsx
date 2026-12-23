import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PageMemory } from '../pageMemory'
import { DirectOrdsSend } from './DirectOrdsSend'
import { ManualForceRelease } from './ManualForceRelease'

const toast = { notice: vi.fn(), error: vi.fn() }
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const wait = () => act(async () => { await vi.advanceTimersByTimeAsync(600) })
let scroll: ReturnType<typeof vi.fn>
const originalScroll = Element.prototype.scrollIntoView

const sendRun = { job_id: 'run-1', status: 'COMPLETED', selected: 1, ready: 0, waiting: 0, confirmed: 1, skipped: 0, attention: 0, created_at: '2026-09-23T10:00:00Z' }
const releaseRun = {
  job_id: 'run-1', status: 'COMPLETED', actor: 'admin', signature: null, execution_enabled: true, created_at: '2026-09-23T10:00:00Z', updated_at: '2026-09-23T10:00:00Z',
  expires_at: null, last_error: null, devices: [],
  counts: { checked: 1, ready: 0, review: 0, waiting: 0, confirmed: 1, stopped: 0, skipped: 0, already_confirmed: 0, already_delivering: 0, unavailable_devices: 0 },
}
beforeEach(() => {
  vi.useFakeTimers()
  scroll = vi.fn()
  Element.prototype.scrollIntoView = scroll as never
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.includes('/items')) return json({ rows: [], next_cursor: null })
    if (path.includes('/run-1')) return json(path.includes('direct') ? sendRun : releaseRun)
    return json({ enabled: true, rows: [], next_cursor: null })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  Element.prototype.scrollIntoView = originalScroll
})

// The page jumps to a run that a link opened. After Back it stands where the person left it.
it.each([
  ['send', '/attendance?view=all-events&direct_run=run-1', () => <DirectOrdsSend selected={[]} single={null} clearSelection={() => undefined} refresh={() => undefined} openRequest={0} />],
  ['release', '/attendance?view=needs-review&force_run=run-1', () => <ManualForceRelease devices={[]} toast={toast} />],
])('jumps to a %s run from a link, but not again after Back', async (_name, address, part) => {
  window.history.replaceState({}, '', address)
  const memory = new Map<string, unknown>()
  const open = () => render(<PageMemory.Provider value={memory}>{part()}</PageMemory.Provider>)
  const first = open()
  await wait()
  expect(scroll).toHaveBeenCalledTimes(1)
  first.unmount()
  scroll.mockClear()
  open()
  await wait()
  expect(scroll).not.toHaveBeenCalled()
})
