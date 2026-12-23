import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PageMemory } from '../../pageMemory'
import type { AttendanceEvent } from '../../types'
import { AttendanceView } from '../Attendance'

// Back to Attendance: the memory of one Back step is handed in by the app (PageMemory).
vi.mock('../DirectOrdsSend', () => ({ DirectOrdsSend: () => null }))
vi.mock('../UnknownSyncedRelease', () => ({ UnknownSyncedRelease: () => null }))

const punch = (id: number): AttendanceEvent => ({
  id, event_uid: `punch-${id}`, device_serial: 'SN-TEST-1', uid: String(id), user_id: String(1000 + id),
  display_name: `Person ${id}`, cnic_masked: '35202-1234567-1', cnic: '3520212345671',
  device_event_time: '2026-08-12T08:00:00Z', captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z',
  source: 'LIVE', status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING',
  oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null,
} as AttendanceEvent)
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** 600 saved punches, newest first; `newest` moves up as punches come in. */
function ledger() {
  const state = { newest: 600, fail: 0, lists: [] as URL[] }
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname !== '/api/v1/attendance') return json({ rows: [], count: 1, capped: false })
    state.lists.push(url)
    if (state.fail > 0) { state.fail -= 1; return json({ detail: 'ADD is restarting.' }, 503) }
    const below = Number(url.searchParams.get('cursor') || state.newest + 1)
    const above = Number(url.searchParams.get('after') || 0)
    const limit = Number(url.searchParams.get('limit'))
    const ids = Array.from({ length: below - 1 - above }, (_, index) => below - 1 - index).slice(0, limit)
    return json({ rows: ids.map(punch), next_cursor: ids.length === limit ? ids[ids.length - 1] : null })
  }))
  return state
}

class TopOfList {
  static current: TopOfList | null = null
  constructor(private callback: IntersectionObserverCallback) { TopOfList.current = this }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return [] }
  static show(isIntersecting: boolean) {
    act(() => TopOfList.current?.callback([{ isIntersecting } as IntersectionObserverEntry], TopOfList.current as unknown as IntersectionObserver))
  }
}
const props = { devices: [], realtimeState: 'live' as const, realtimeLastSyncAt: null, revision: 0 }
const open = async (memory: Map<string, unknown>) => {
  render(<PageMemory.Provider value={memory}><AttendanceView {...props} /></PageMemory.Provider>)
  await waitFor(() => expect(document.querySelectorAll('article').length).toBeGreaterThan(0))
}
const listed = () => Array.from(document.querySelectorAll('article')).map((row) => Number(/^Person (\d+),/.exec(row.getAttribute('aria-label') || '')?.[1]))
const pill = () => document.querySelector('.attendance-new-events')?.textContent?.trim()

vi.setConfig({ testTimeout: 30_000 })
beforeEach(() => {
  window.history.replaceState(null, '', '/attendance')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  vi.stubGlobal('IntersectionObserver', TopOfList)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/attendance')
})

describe('Back to Attendance', () => {
  const readFar = async (memory: Map<string, unknown>) => {
    await open(memory)
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(listed()).toHaveLength(200))
    TopOfList.show(false)
    cleanup()
  }

  it('opens the same punches again, and newer ones wait behind "Show newest"', async () => {
    const add = ledger()
    const memory = new Map<string, unknown>()
    await readFar(memory)
    add.newest = 603
    await open(memory)
    expect(add.lists.at(-1)?.searchParams.get('limit')).toBe('300')
    expect(listed()[0]).toBe(600)
    expect(listed()).toHaveLength(297)
    expect(pill()).toBe('3 new events · Show newest')
    fireEvent.click(screen.getByRole('button', { name: /Show newest/ }))
    expect(listed().slice(0, 4)).toEqual([603, 602, 601, 600])
    // The list goes on where it ends.
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(add.lists.at(-1)?.searchParams.get('cursor')).toBe('304'))
  })

  it('still finds them with Retry when the first read after Back failed', async () => {
    const add = ledger()
    const memory = new Map<string, unknown>()
    await readFar(memory)
    add.fail = 1
    render(<PageMemory.Provider value={memory}><AttendanceView {...props} /></PageMemory.Provider>)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(listed()).toHaveLength(300))
  })

  it('reads the newest page as always from the menu, or when the list was left at its start', async () => {
    const add = ledger()
    await readFar(new Map())
    await open(new Map())
    expect(add.lists.at(-1)?.searchParams.get('limit')).toBe('100')
    cleanup()

    const memory = new Map<string, unknown>()
    await open(memory)
    TopOfList.show(true)
    cleanup()
    add.newest = 605
    await open(memory)
    expect(add.lists.at(-1)?.searchParams.get('limit')).toBe('100')
    expect(listed()[0]).toBe(605)
    expect(pill()).toBeUndefined()
  })

  it('brings a CNIC search back, which is never in the address', async () => {
    const add = ledger()
    const memory = new Map<string, unknown>()
    await open(memory)
    fireEvent.change(screen.getByRole('combobox', { name: /Search by name/ }), { target: { value: '90000-1234567-1' } })
    await waitFor(() => expect(add.lists.at(-1)?.searchParams.get('cnic')).toBeTruthy(), { timeout: 3000 })
    const asked = add.lists.at(-1)?.searchParams.get('cnic')
    cleanup()
    await open(memory)
    expect(add.lists.at(-1)?.searchParams.get('cnic')).toBe(asked)
    expect(screen.queryByText(/The CNIC search is gone/)).toBeNull()
    expect(window.location.href).not.toMatch(/90000/)
  })
})
