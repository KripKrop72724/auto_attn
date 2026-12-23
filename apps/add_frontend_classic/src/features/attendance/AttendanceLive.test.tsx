import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent } from '../../types'
import { AttendanceView, FULL_PAGE_REFRESH_MS, LIVE_ROW_CAP } from '../Attendance'
import { VIRTUAL_FROM } from './AttendanceList'

// The live list: when punches come in, when they wait, when they leave, and
// what the page says meanwhile. The send dialog and the release panel are
// stand-ins that record what the page hands them.
type DirectProps = { selectedIds?: number[]; selectControl?: ReactNode; refresh: () => void; emptyHint?: string }
const handed = vi.hoisted(() => ({ direct: null as unknown }))
vi.mock('../DirectOrdsSend', () => ({
  DirectOrdsSend: (props: DirectProps) => {
    handed.direct = props
    return <section aria-label="Send selected punches to Oracle">{props.selectControl}<p>{props.emptyHint}</p></section>
  },
}))
vi.mock('../UnknownSyncedRelease', () => ({ UnknownSyncedRelease: () => null }))
const direct = () => handed.direct as DirectProps

const punch = (id: number, overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id, event_uid: `punch-${id}`, device_serial: 'SN-TEST-1', uid: String(id), user_id: String(1000 + id),
  display_name: `Person ${id}`, cnic_masked: '35202-1234567-1', cnic: '3520212345671',
  device_event_time: '2026-08-12T08:00:00Z', captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z',
  source: 'LIVE', status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING',
  oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null, ...overrides,
})
const held = (id: number): AttendanceEvent => punch(id, {
  ords_status: 'BLOCKED_IDENTITY', identity_link: 'SYNCED',
  direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, current_cnic: '35202-1234567-1', punch_time_cnic: 'NONE', cnic_choice_required: true },
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** Answers like the server: newest first, ids below `cursor` and above `after`, a `next_cursor` when more remain. */
function ledger(rows: AttendanceEvent[], count: number | null = null) {
  const state = { saved: [...rows], fail: 0, hang: false, count }
  const lists: URL[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname === '/api/v1/attendance/count') return json({ count: state.count, capped: false })
    if (url.pathname !== '/api/v1/attendance') return json({ enabled: true, rows: [], next_cursor: null })
    lists.push(url)
    if (state.hang) return new Promise<Response>(() => undefined)
    if (state.fail > 0) { state.fail -= 1; return json({ detail: 'ADD is restarting.' }, 503) }
    const after = Number(url.searchParams.get('after') || 0)
    const cursor = Number(url.searchParams.get('cursor') || 0)
    const limit = Number(url.searchParams.get('limit') || 100)
    const matching = state.saved.filter((row) => row.id > after && (!cursor || row.id < cursor)).sort((left, right) => right.id - left.id)
    const page = matching.slice(0, limit)
    return json({ rows: page, next_cursor: matching.length > limit ? page[page.length - 1].id : null })
  })
  vi.stubGlobal('fetch', fetchMock)
  return Object.assign(state, { lists, send: (...ids: number[]) => { state.saved = state.saved.filter((row) => !ids.includes(row.id)) } })
}
const many = (newest: number, count: number, make: (id: number) => AttendanceEvent = punch) => Array.from({ length: count }, (_, index) => make(newest - index))
const props = { devices: [], realtimeState: 'live' as const, realtimeLastSyncAt: null }
const list = () => screen.getByLabelText('Live attendance events')
// Read straight from the page: asking for a role checks every element, which is slow for a list of hundreds.
const articles = () => Array.from(document.querySelectorAll<HTMLElement>('article.attendance-event'))
const listed = () => articles().map((item) => Number(/^Person (\d+),/.exec(item.getAttribute('aria-label') || '')?.[1]))
const row = (id: number) => {
  const found = articles().find((item) => item.getAttribute('aria-label')?.startsWith(`Person ${id},`))
  if (!found) throw new Error(`No row of person ${id}`)
  return found
}
const pill = () => document.querySelector('.attendance-new-events')?.textContent?.trim() ?? null
const spoken = () => document.querySelector('.sr-only[aria-live="polite"]')?.textContent
/** Several turns, not one long wait: on a busy computer an answer takes turns, not time. */
const settle = async () => {
  for (let turn = 0; turn < 6; turn += 1) await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 15)) })
}

class TopOfList {
  static current: TopOfList | null = null
  constructor(private callback: IntersectionObserverCallback, readonly options?: IntersectionObserverInit) { TopOfList.current = this }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return [] }
  static show(isIntersecting: boolean) {
    act(() => TopOfList.current?.callback([{ isIntersecting } as IntersectionObserverEntry], TopOfList.current as unknown as IntersectionObserver))
  }
}

/** Opens the page; `live` moves the clock on and reports one live event. */
async function open(toast = { notice: vi.fn(), error: vi.fn() }) {
  let revision = 0
  const element = () => <div className="app-workspace"><AttendanceView {...props} toast={toast} revision={revision} /></div>
  const view = render(element())
  await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading live attendance' })).toBeNull())
  await settle()
  return {
    toast,
    live: async (seconds = 3) => {
      vi.setSystemTime(Date.now() + seconds * 1000)
      revision += 1
      view.rerender(element())
      await settle()
    },
  }
}

vi.setConfig({ testTimeout: 30_000 })
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-08-12T10:00:00Z'))
  handed.direct = null
  window.history.replaceState(null, '', '/attendance')
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  TopOfList.current = null
  vi.stubGlobal('IntersectionObserver', TopOfList)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Live list: punches that were sent leave it', () => {
  it('takes a sent punch out of a Held list during the send, with its tick, and keeps the rest in order', async () => {
    const add = ledger(many(12, 5, held))
    window.history.replaceState(null, '', '/attendance?who=held_synced')
    await open()
    fireEvent.click(within(row(11)).getByRole('checkbox'))
    fireEvent.click(within(row(9)).getByRole('checkbox'))
    expect(direct().selectedIds).toEqual([11, 9])
    add.send(11)
    act(() => direct().refresh())
    await waitFor(() => expect(listed()).toEqual([12, 10, 9, 8]))
    expect(direct().selectedIds).toEqual([9])
  })

  it('checks every loaded row, keeps the older pages, and drops "Load older events" when nothing is left below', async () => {
    const add = ledger(many(300, 150, held))
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(listed()).toHaveLength(150))
    add.send(160)
    act(() => direct().refresh())
    await waitFor(() => expect(listed()).toHaveLength(149))
    expect(add.lists.at(-1)!.searchParams.get('limit')).toBe('150')
    expect(listed().at(-1)).toBe(151)
    expect(screen.queryByRole('button', { name: 'Load older events' })).toBeNull()
  })

  it('goes on below the punches that moved up when "Load older events" is pressed after a send', async () => {
    const add = ledger(many(400, 200, held))
    await open()
    add.send(...many(400, 97).map((item) => item.id))
    act(() => direct().refresh())
    await waitFor(() => expect(listed().at(-1)).toBe(204))
    expect(listed()).toHaveLength(100)
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(listed()).toHaveLength(103))
    expect(add.lists.at(-1)!.searchParams.get('cursor')).toBe('204')
    expect(listed().at(-1)).toBe(201)
  })

  it('keeps the punches on screen when all the many that waited were sent meanwhile', async () => {
    const add = ledger(many(12, 3, held))
    const page = await open()
    TopOfList.show(false)
    add.saved.push(...many(300, 150, held))
    await page.live(16)
    expect(pill()).toBe('More than 100 new events · Show newest')
    add.send(...many(300, 150).map((item) => item.id))
    act(() => direct().refresh())
    await waitFor(() => expect(pill()).toBeNull())
    expect(listed()).toEqual([12, 11, 10])
    TopOfList.show(true)
    await page.live(16)
    expect(listed()).toEqual([12, 11, 10])
  })

  it('does not call punches new that only moved up because others left', async () => {
    const add = ledger(many(300, 150, held))
    await open()
    TopOfList.show(false)
    add.send(300, 299, 298)
    act(() => direct().refresh())
    await waitFor(() => expect(listed()).toHaveLength(97))
    expect(pill()).toBeNull()
    expect(screen.getByRole('button', { name: 'Load older events' })).toBeTruthy()
  })

  it('never drops a row after a read of only the newer punches, but does after the next whole page', async () => {
    const add = ledger(many(12, 3, held))
    const page = await open()
    add.send(11)
    add.saved.push(held(13))
    await page.live()
    expect(add.lists.at(-1)!.searchParams.get('after')).toBe('12')
    expect(listed()).toEqual([13, 12, 11, 10])
    expect(FULL_PAGE_REFRESH_MS).toBe(15_000)
    await page.live(15)
    expect(add.lists.at(-1)!.searchParams.has('after')).toBe(false)
    expect(listed()).toEqual([13, 12, 10])
  })

  it('keeps a paused list still while a send runs: only sent punches leave, new ones wait', async () => {
    const add = ledger(many(12, 3, held))
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    add.saved.push(held(13))
    act(() => direct().refresh())
    await waitFor(() => expect(pill()).toBe('1 new event · Show newest'))
    expect(listed()).toEqual([12, 11, 10])
    fireEvent.click(screen.getByRole('button', { name: /Show newest/ }))
    expect(listed()).toEqual([13, 12, 11, 10])
  })
})

describe('Live list: new punches wait while somebody uses it', () => {
  it('holds them for half a minute after the mouse moved over the list, then lets them in', async () => {
    const add = ledger(many(12, 3))
    const page = await open()
    fireEvent.pointerMove(list())
    add.saved.push(punch(13))
    await page.live()
    expect(listed()).toEqual([12, 11, 10])
    expect(pill()).toBe('1 new event · Show newest')
    add.saved.push(punch(14))
    await page.live(31)
    expect(listed()).toEqual([14, 13, 12, 11, 10])
    expect(pill()).toBeNull()
  })

  it('puts "Show newest" below the filter labels and the send part, not over their buttons', async () => {
    const add = ledger(many(3, 3, held))
    window.history.replaceState(null, '', '/attendance?status=not_matched')
    const view = await open()
    fireEvent.pointerMove(list())
    add.saved.push(held(4))
    await view.live()
    const button = document.querySelector('.attendance-new-events')!
    expect(button.closest('.attendance-sticky')).toBeNull()
    for (const above of [document.querySelector('.attendance-chips')!, screen.getByRole('region', { name: 'Send selected punches to Oracle' })]) {
      expect(above.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    expect(button.compareDocumentPosition(list()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('lets waiting punches in by itself when the list is left alone, also when no further punch comes', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const add = ledger(many(12, 3))
    const page = await open()
    fireEvent.keyDown(list())
    add.saved.push(punch(13))
    await page.live()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(pill()).toBe('1 new event · Show newest')
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000) })
    expect(listed()).toEqual([12, 11, 10])
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000) })
    await waitFor(() => expect(listed()).toEqual([13, 12, 11, 10]))
    expect(pill()).toBeNull()
  })

  it('shows a punch at once when the list is empty: no row can move', async () => {
    const add = ledger([])
    const page = await open()
    fireEvent.pointerMove(list())
    add.saved.push(punch(13))
    await page.live()
    expect(listed()).toEqual([13])
    expect(pill()).toBeNull()
  })

  it('waits while an opened punch is on the screen, not for one far away from it', async () => {
    const add = ledger(many(12, 3))
    const page = await open()
    const details = row(11).querySelector('details')!
    act(() => { details.open = true })
    await settle()
    add.saved.push(punch(13))
    await page.live()
    expect(pill()).toBe('1 new event · Show newest')
    expect(listed()).toEqual([12, 11, 10])
    vi.spyOn(row(11), 'getBoundingClientRect').mockReturnValue({ top: 4000, bottom: 4200 } as DOMRect)
    await page.live()
    expect(listed()).toEqual([13, 12, 11, 10])
    expect(details.open).toBe(true)
  })

  it('keeps the phone window and what was typed in it while new punches arrive', async () => {
    const failed = { status: 'FAILED', reason: 'HTTP_404', detail: null, sent_at: null, attempts: 1, next_attempt_at: null, last_http_status: 404, host: null, updated_at: null, can_retry: true, manual_retry: false }
    const make = (id: number) => punch(id, { checkin_notification: failed } as Partial<AttendanceEvent>)
    const add = ledger(many(1000, 3, make))
    const page = await open()
    fireEvent.click(row(999).querySelector<HTMLButtonElement>('button[aria-haspopup], button')!)
    const reason = within(screen.getByRole('dialog')).getByLabelText('Audited reason') as HTMLTextAreaElement
    fireEvent.change(reason, { target: { value: 'The employee asked for it' } })
    add.saved.push(make(1001))
    await page.live(31)
    expect(pill()).toBe('1 new event · Show newest')
    expect(document.contains(reason)).toBe(true)
    expect(reason.value).toBe('The employee asked for it')
  })

  it('opens the details again when the list grows long and its rows are built anew', async () => {
    ledger(many(1000, VIRTUAL_FROM + 50))
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('app-workspace') ? 800 : this.tagName === 'ARTICLE' || this.classList.contains('attendance-virtual-row') ? 76 : 0
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return (this.tagName === 'ARTICLE' ? { top: 1, bottom: 77, height: 76 } : { top: 0, bottom: 0, height: 0 }) as DOMRect
    })
    await open()
    const before = row(998)
    act(() => { before.querySelector('details')!.open = true })
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(listed().length).toBeGreaterThan(0))
    fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(document.querySelector('.attendance-rows')?.classList.contains('is-virtual')).toBe(true), { timeout: 10_000 })
    expect(row(998)).not.toBe(before)
    expect(row(998).querySelector('details')!.open).toBe(true)
    expect(row(999).querySelector('details')!.open).toBe(false)
  }, 30_000)

  it('counts a list that still starts below the screen as at its top', async () => {
    ledger(many(12, 3))
    await open()
    // Far more room below than any page is long; measured in the part of the page that scrolls.
    expect(TopOfList.current?.options?.rootMargin).toBe('0px 0px 1000000px 0px')
    expect((TopOfList.current?.options?.root as HTMLElement).className).toBe('app-workspace')
  })
})

describe('Live list: Refresh, Retry and failures', () => {
  it('turns the arrow of Refresh only after a press, not for the reads ADD makes by itself', async () => {
    const add = ledger(many(12, 3))
    const page = await open()
    add.hang = true
    await page.live()
    expect(add.lists).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBeNull()
    cleanup()

    add.hang = false
    await open()
    add.hang = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    // The word stays, so the button keeps its size and "Pause" beside it does not move.
    expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBeNull()
  })

  it('turns the arrow until the last read is done when Refresh is pressed twice', async () => {
    ledger(many(3, 3))
    await open()
    const answers: Array<() => void> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(String(input), 'https://add.test').pathname !== '/api/v1/attendance') return json({ count: 3, capped: false })
      return new Promise<Response>((resolve) => { answers.push(() => resolve(json({ rows: many(3, 3), next_cursor: null }))) })
    }))
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    fireEvent.click(refresh)
    fireEvent.click(refresh)
    await waitFor(() => expect(answers).toHaveLength(1))
    answers[0]()
    await waitFor(() => expect(answers).toHaveLength(2))
    await settle()
    expect(refresh.getAttribute('aria-busy')).toBe('true')
    answers[1]()
    await waitFor(() => expect(refresh.getAttribute('aria-busy')).toBeNull())
  })

  it('keeps the punches when Retry fails too, and says "Trying…" meanwhile', async () => {
    const add = ledger(many(12, 3))
    await open()
    add.fail = 2
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const alert = await screen.findByRole('alert')
    const reads = add.lists.length
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect((within(alert).getByRole('button', { name: 'Trying…' }) as HTMLButtonElement).disabled).toBe(true)
    await waitFor(() => expect(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' })).toBeTruthy())
    expect(add.lists).toHaveLength(reads + 1)
    expect(listed()).toEqual([12, 11, 10])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(listed()).toEqual([12, 11, 10])
  })

  it('tries one failed automatic read again in silence, and shows a fault that lasts', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const add = ledger(many(12, 3))
    const page = await open()
    add.fail = 1
    add.saved.push(punch(13))
    await page.live()
    expect(add.lists).toHaveLength(2)
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await waitFor(() => expect(listed()).toEqual([13, 12, 11, 10]))
    expect(screen.queryByRole('alert')).toBeNull()

    add.fail = 2
    await page.live()
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect((await screen.findByRole('alert')).textContent).toContain('ADD is restarting.')
  })

  it('reads again after one failure during a send, also while the list is paused', async () => {
    vi.useRealTimers()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const add = ledger(many(12, 3, held))
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    add.fail = 1
    add.send(11)
    act(() => direct().refresh())
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await waitFor(() => expect(listed()).toEqual([12, 10]))
  })

  it('keeps a long list as long as it was loaded by hand, and still stops a page left open at its limit', async () => {
    const add = ledger(many(5000, 1600))
    const page = await open()
    fireEvent.change(screen.getByLabelText('Rows per load'), { target: { value: '500' } })
    const total = () => screen.getByText(/events loaded in this browser/).textContent
    await waitFor(() => expect(total()).toMatch(/^500 /))
    fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(total()).toMatch(/^1,000 /))
    // As long as a page left open may get: the oldest punch makes room for a new one.
    expect(LIVE_ROW_CAP).toBe(1000)
    add.saved.push(punch(5001))
    await page.live()
    // A long list keeps only the rows near the screen in the page, so what came in is read from the spoken line.
    await waitFor(() => expect(spoken()).toBe('1 new event added.'))
    expect(total()).toMatch(/^1,000 /)

    fireEvent.click(await screen.findByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(total()).toMatch(/^1,500 /))
    add.saved.push(punch(5002), punch(5003))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(spoken()).toBe('2 new events added.'))
    expect(total()).toMatch(/^1,500 /)
  }, 60_000)
})

describe('Live list: what it says', () => {
  it('shows dashes above the list until the numbers are known, and a real 0 for an empty list', async () => {
    const add = ledger(many(12, 3))
    add.hang = true
    render(<AttendanceView {...props} revision={0} />)
    expect(screen.getByLabelText('Loaded attendance results').textContent).toMatch(/^— on screen— confirmed by Oracle— on the way— held or set aside— need a look/)
    cleanup()
    add.hang = false
    add.fail = 1
    await open()
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByLabelText('Loaded attendance results').textContent).toMatch(/^— on screen/)
    add.saved = []
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByLabelText('Loaded attendance results').textContent).toMatch(/^0 on screen/))
  })

  it('tells a screen reader how many punches wait in all, at most once a minute', async () => {
    const add = ledger(many(12, 3))
    const page = await open()
    TopOfList.show(false)
    add.saved.push(punch(13))
    await page.live()
    expect(spoken()).toBe('1 new event is ready to review.')
    add.saved.push(punch(14))
    await page.live()
    expect(pill()).toBe('2 new events · Show newest')
    expect(spoken()).toBe('1 new event is ready to review.')
    add.saved.push(punch(15))
    await page.live(61)
    expect(spoken()).toBe('3 new events are ready to review.')
    // A press is always answered.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(spoken()).toBe('3 new events added.'))
  })

  it('greys "Select all … matching" and says why when no punch of the list can be sent', async () => {
    const locked = (id: number) => punch(id, {
      ords_status: 'BLOCKED_IDENTITY', cnic: null, cnic_masked: null, identity_link: 'NOT_LINKED',
      direct_ords_identity: { eligible: false, cnic_source: null, exclusion: 'CNIC_MISSING' },
    } as Partial<AttendanceEvent>)
    const add = ledger(many(200, 120, locked), 120)
    window.history.replaceState(null, '', '/attendance?why=fix')
    await open()
    const button = await screen.findByRole('button', { name: 'Select all 120 matching' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(direct().emptyHint).toBe('These punches cannot be sent from here. The box under each punch says what to do.')
    expect(row(200).querySelector('.attendance-row-select')?.getAttribute('title')).toBe('Cannot be sent from here: see “Why held” under this punch')

    // One punch that can be sent: the button works again.
    add.saved.push(held(201))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(row(201)).toBeTruthy())
    expect((screen.getByRole('button', { name: 'Select all 120 matching' }) as HTMLButtonElement).disabled).toBe(false)
    expect(direct().emptyHint).toBe('')
  })
})
