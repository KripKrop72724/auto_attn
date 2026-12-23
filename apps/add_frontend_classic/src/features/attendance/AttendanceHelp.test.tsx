import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent } from '../../types'
import { AttendanceView } from '../Attendance'
import { VIRTUAL_FROM } from './AttendanceList'

// What the page says and does for the person at the list: the way to it, a
// failed or finished read, a lost CNIC, a pause, and what stays in view. The
// send bar and the release panel are stand-ins.
type DirectProps = { selectedIds?: number[]; selectControl?: ReactNode }
vi.mock('../DirectOrdsSend', () => ({
  DirectOrdsSend: (props: DirectProps) => (
    <section className={`attendance-direct-send ${props.selectedIds?.length ? 'has-selection' : ''}`} aria-label="Send selected punches to Oracle">
      <div className="attendance-direct-toolbar">{props.selectControl}<button type="button">Send now</button></div>
    </section>
  ),
}))
const synced = vi.hoisted(() => ({ last: null as unknown }))
vi.mock('../UnknownSyncedRelease', () => ({ UnknownSyncedRelease: (props: unknown) => { synced.last = props; return null } }))
vi.mock('../ManualForceRelease', async (original) => ({ ...(await original<object>()), ManualForceRelease: () => <p>Review machines</p> }))
vi.mock('../IdentityBacklogRelease', () => ({ IdentityBacklogRelease: () => null }))

const punch = (id: number, overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id, event_uid: `punch-${id}`, device_serial: 'SN-TEST-1', uid: String(id), user_id: String(1000 + id),
  display_name: `Person ${id}`, cnic_masked: '35202-1234567-1', cnic: '3520212345671',
  device_event_time: '2026-08-12T08:00:00Z', captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z',
  source: 'LIVE', status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING',
  oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null, ...overrides,
})
const many = (newest: number, count: number) => Array.from({ length: count }, (_, index) => punch(newest - index))
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
type Answer = unknown | Response | Promise<Response>

function server(list: (url: URL) => Answer) {
  const lists: URL[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname === '/api/v1/attendance/count') return json({ count: 1, capped: false })
    if (url.pathname !== '/api/v1/attendance') return json({ rows: [], next_cursor: null })
    lists.push(url)
    const answer = await list(url)
    return answer instanceof Response ? answer : json(answer)
  }))
  return lists
}
const props = { devices: [], realtimeState: 'live' as const, realtimeLastSyncAt: null, revision: 0 }
const person = (id: number) => screen.findByRole('article', { name: new RegExp(`Person ${id},`) })
const settle = () => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 30)) })
const search = () => screen.getByRole('combobox', { name: /Search by name/ }) as HTMLInputElement
const messages = () => ({ notice: vi.fn(), error: vi.fn() })

let scrolledTo: Element[] = []
beforeEach(() => {
  window.history.replaceState(null, '', '/attendance')
  scrolledTo = []
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: function (this: Element) { scrolledTo.push(this) } })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/attendance')
})

describe('Attendance: the way to the punches', () => {
  it('goes to the filter bar above the list from the heading, which keeps its own words', async () => {
    server(() => ({ rows: [punch(1)], next_cursor: null }))
    render(<AttendanceView {...props} />)
    await person(1)
    scrolledTo = []
    fireEvent.click(screen.getByRole('button', { name: 'Go to the punches' }))
    expect(scrolledTo.map((element) => element.className)).toEqual(['attendance-filter-top'])
    expect(screen.getByRole('heading', { name: 'Live attendance' })).toBeTruthy()
  })

  it('tells the held button whether the list shows only its punches', async () => {
    server(() => ({ rows: [punch(1)], next_cursor: null }))
    window.history.replaceState(null, '', '/attendance?who=held_synced')
    render(<AttendanceView {...props} />)
    await person(1)
    expect(synced.last).toMatchObject({ active: true, onlyThese: true })
    cleanup()
    // Joined with "or", another Identity choice brings more punches into the list.
    window.history.replaceState(null, '', '/attendance?who=held_synced&who=unnamed')
    render(<AttendanceView {...props} />)
    await person(1)
    expect(synced.last).toMatchObject({ active: true, onlyThese: false })
  })

  it('keeps the place of the phone box while the first answer is on its way', async () => {
    let answer: (value: Response) => void = () => undefined
    server(() => new Promise<Response>((resolve) => { answer = resolve }))
    render(<AttendanceView {...props} />)
    const box = (await screen.findByText('Phone notifications')).closest('section') as HTMLElement
    expect(box.className).toContain('is-waiting')
    expect(box.textContent).toContain('Loading…')
    await settle()
    // An answer without phone numbers: the box goes away and does not wait for ever.
    await act(async () => { answer(json({ rows: [punch(1)], next_cursor: null })) })
    await person(1)
    expect(screen.queryByText('Phone notifications')).toBeNull()
  })
})

describe('Attendance: a read that failed or finished', () => {
  it('says at the button that older punches could not be loaded, and tries the same page again', async () => {
    let fail = true
    const lists = server((url) => {
      if (!url.searchParams.has('cursor')) return { rows: [punch(9), punch(8)], next_cursor: 8 }
      if (fail) return json({ detail: 'Bad gateway' }, 502)
      return { rows: [punch(7)], next_cursor: null }
    })
    render(<AttendanceView {...props} />)
    await person(9)
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    const line = await screen.findByText('Older punches could not be loaded. Press “Load older events” to try again.')
    expect(line.getAttribute('role')).toBe('alert')
    expect(line.closest('.attendance-pagination')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getAllByRole('article')).toHaveLength(2)

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await person(7)
    expect(screen.queryByText(/could not be loaded/)).toBeNull()
    expect(lists.at(-1)?.searchParams.get('cursor')).toBe('8')
  })

  it('says after a press on Refresh that the list is up to date, but not when the read failed or nobody pressed', async () => {
    let fail = false
    server(() => (fail ? json({ detail: 'ADD is restarting.' }, 503) : { rows: [punch(1)], next_cursor: null }))
    const toast = messages()
    const view = render(<AttendanceView {...props} toast={toast} />)
    await person(1)
    view.rerender(<AttendanceView {...props} toast={toast} revision={1} />)
    await settle()
    expect(toast.notice).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(toast.notice.mock.calls).toEqual([['The punch list is up to date.']]))

    fail = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(toast.notice).toHaveBeenCalledTimes(1)
  })
})

describe('Attendance: searching', () => {
  const findKeys = (target: Parameters<typeof fireEvent>[0], keys: object) => {
    const event = createEvent.keyDown(target, { key: 'f', ...keys })
    fireEvent(target, event)
    return event
  }

  it('points to its own search box when Ctrl+F is pressed in a list that keeps only the rows on the screen', async () => {
    const toast = messages()
    server(() => ({ rows: many(500, VIRTUAL_FROM - 1), next_cursor: null }))
    render(<AttendanceView {...props} toast={toast} />)
    await waitFor(() => expect(document.querySelectorAll('article').length).toBeGreaterThan(0))
    findKeys(window, { ctrlKey: true })
    expect(toast.notice).not.toHaveBeenCalled()
    cleanup()

    server(() => ({ rows: many(500, VIRTUAL_FROM + 50), next_cursor: null }))
    render(<AttendanceView {...props} toast={toast} />)
    await waitFor(() => expect(document.querySelectorAll('article').length).toBeGreaterThan(0))
    findKeys(window, {})
    findKeys(window, { ctrlKey: true, shiftKey: true })
    expect(toast.notice).not.toHaveBeenCalled()
    // The browser's own search still opens.
    expect(findKeys(window, { ctrlKey: true }).defaultPrevented).toBe(false)
    findKeys(window, { metaKey: true, key: 'F' })
    expect(toast.notice.mock.calls).toEqual(Array(2).fill(['The browser search sees only the rows on the screen. To find a person in all punches, use the search box above the list.']))
  }, 30_000)

  it('says once that the CNIC search is gone after the page was opened again, and keeps the number nowhere', async () => {
    server(() => ({ rows: [punch(1)], next_cursor: null }))
    render(<AttendanceView {...props} />)
    await person(1)
    expect(screen.queryByText(/The CNIC search is gone/)).toBeNull()
    fireEvent.change(search(), { target: { value: '90000-1234567-1' } })
    await waitFor(() => expect(window.history.state).toMatchObject({ cnicSearched: true }), { timeout: 3000 })
    expect(JSON.stringify(window.history.state) + window.location.href).not.toMatch(/90000|1234567/)
    expect(screen.queryByText(/The CNIC search is gone/)).toBeNull()
    cleanup()

    // A reload: the same history entry, nothing remembered in the page.
    render(<AttendanceView {...props} />)
    await person(1)
    expect(screen.getByText('The CNIC search is gone, because this page was opened again. Type the CNIC again to see only that person.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    await waitFor(() => expect(screen.queryByText(/The CNIC search is gone/)).toBeNull())
    cleanup()
    render(<AttendanceView {...props} />)
    await person(1)
    expect(screen.queryByText(/The CNIC search is gone/)).toBeNull()
  })

  it('says nothing about a lost CNIC when the person took it away and goes back over the tabs', async () => {
    server(() => ({ rows: [punch(1)], next_cursor: null }))
    render(<AttendanceView {...props} />)
    await person(1)
    fireEvent.change(search(), { target: { value: '90000-1234567-1' } })
    await waitFor(() => expect(window.history.state).toMatchObject({ cnicSearched: true }), { timeout: 3000 })
    fireEvent.click(screen.getByRole('tab', { name: 'Needs review' }))
    await screen.findByText('Review machines')
    fireEvent.click(screen.getByRole('tab', { name: 'All events' }))
    await person(1)
    fireEvent.click(screen.getByRole('button', { name: /^Remove filter: CNIC/ }))
    await waitFor(() => expect(window.history.state).toMatchObject({ cnicSearched: false }))
    act(() => window.history.back())
    await screen.findByText('Review machines')
    act(() => window.history.back())
    await person(1)
    expect(screen.queryByText(/The CNIC search is gone/)).toBeNull()
  })

  it.each([['a mouse', false], ['a touch screen', true]])('gives the keyboard a place without opening a phone keyboard when the last filter goes away on %s', async (_, touch) => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: touch && query === '(pointer: coarse)', addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    server(() => ({ rows: [punch(1)], next_cursor: null }))
    window.history.replaceState(null, '', '/attendance?status=sent')
    render(<AttendanceView {...props} />)
    await person(1)
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Status: Sent to Oracle' }))
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Active attendance filters' })).toBeNull())
    expect(document.activeElement).toBe(touch ? document.querySelector('.attendance-filters-trigger') : search())
  })
})

describe('Attendance: what stays', () => {
  it('stays paused after a look at another tab', async () => {
    server(() => ({ rows: [punch(1)], next_cursor: null }))
    render(<AttendanceView {...props} />)
    await person(1)
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Needs review' }))
    await screen.findByText('Review machines')
    fireEvent.click(screen.getByRole('tab', { name: 'All events' }))
    await person(1)
    expect(screen.getByText('Updates paused')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Needs review' }))
    fireEvent.click(screen.getByRole('tab', { name: 'All events' }))
    await person(1)
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy()
  })

  it('brings a control the keyboard reaches out from under the row with the Send button, and tells the styles its height', async () => {
    const scrollBy = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollBy', { configurable: true, value: scrollBy })
    const computed = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => (
      element.matches('.attendance-sticky, .has-selection > .attendance-direct-toolbar') ? { position: 'sticky' } as CSSStyleDeclaration : computed(element, pseudo)
    ))
    // The bar ends at 121, the row with the Send button below it at 177; every control of the list sits at 140 to 160.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('attendance-sticky')) return { top: 56, bottom: 121, height: 65 } as DOMRect
      if (this.classList.contains('attendance-direct-toolbar')) return { top: 121, bottom: 177, height: 55.6 } as DOMRect
      return { top: 140, bottom: 160, height: 20 } as DOMRect
    })
    server(() => ({ rows: [punch(2), punch(1)], next_cursor: null }))
    render(<div className="app-workspace"><AttendanceView {...props} /></div>)
    const box = within(await person(1)).getByRole('checkbox')
    const other = within(await person(2)).getByRole('checkbox')
    const tabTo = (element: HTMLElement) => { fireEvent.keyDown(document.body, { key: 'Tab' }); act(() => element.focus()) }
    tabTo(box)
    expect(scrollBy).not.toHaveBeenCalled()

    fireEvent.click(box)
    expect(document.querySelector<HTMLElement>('.attendance-all-events')?.style.getPropertyValue('--attendance-send-height')).toBe('56px')
    tabTo(other)
    expect(scrollBy.mock.calls).toEqual([[{ top: 140 - 177 - 12, behavior: 'instant' }]])
    // The Send button stands in that row and never under it.
    tabTo(screen.getByRole('button', { name: 'Send now' }))
    expect(scrollBy).toHaveBeenCalledTimes(1)
    delete (Element.prototype as { scrollBy?: unknown }).scrollBy
  })
})
