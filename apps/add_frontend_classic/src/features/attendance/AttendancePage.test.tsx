import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent, Device } from '../../types'
import { AttendanceView, SEARCH_ROUNDS } from '../Attendance'
import { holdGroupWords, type HoldListTarget } from '../holdReasons'
import { VIRTUAL_FROM } from './AttendanceList'

// The release panel and the send dialog belong to another part of the app and
// have their own tests. Here they are stand-ins that record what the page
// hands them, so these tests are about the page: filters, list and selection.
type DirectProps = { selected: AttendanceEvent[]; selectedIds?: number[]; selectControl?: ReactNode; clearSelection: () => void; refresh: () => void }
type SyncedProps = { active: boolean; onToggle: () => void; selectedIds: number[]; onShowPunches?: (target: HoldListTarget) => void }
const handed = vi.hoisted(() => ({ direct: null as unknown, synced: null as unknown }))
vi.mock('../DirectOrdsSend', () => ({
  DirectOrdsSend: (props: DirectProps) => {
    handed.direct = props
    return <section aria-label="Send selected punches to Oracle">{props.selectControl}</section>
  },
}))
vi.mock('../UnknownSyncedRelease', () => ({
  UnknownSyncedRelease: (props: SyncedProps) => {
    handed.synced = props
    return <button type="button" aria-pressed={props.active} onClick={props.onToggle}>Held with a CNIC on the synced user</button>
  },
}))
const direct = () => handed.direct as DirectProps
const synced = () => handed.synced as SyncedProps

const device = (connector_id: string, display_name: string, zone_name: string, serial: string, overrides: Partial<Device> = {}) => ({
  connector_id, hardware_id: `hw-${connector_id}`, zone_id: zone_name.toUpperCase(), zone_name, device_id: connector_id,
  display_name, state: 'ONLINE', connected: true, firmware_version: '2.8.3', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: '2026-08-12T10:00:00Z', current_activity: null, last_error_code: null,
  zkt: { serial }, ...overrides,
}) as Device
const lahore = device('connector-lahore', 'ZONE-LAHORE-01', 'Lahore', 'SN-LAHORE-1')
const karachi = device('connector-karachi', 'ZONE-KARACHI-01', 'Karachi', 'SN-KARACHI-1')

const punch = (id: number, overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id, event_uid: `punch-${id}`, device_serial: 'SN-LAHORE-1', uid: String(id), user_id: String(1000 + id),
  display_name: `Person ${id}`, cnic_masked: '35202-1234567-1', cnic: '3520212345671',
  device_event_time: '2026-08-12T08:00:00Z', captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z',
  source: 'LIVE', status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING',
  oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null,
  ...overrides,
})
// The owner's case: a punch saved under a machine name that ends in most of a
// CNIC, held, while today's user on the machine has the full CNIC.
const held = (id: number, overrides: Partial<AttendanceEvent> = {}) => punch(id, {
  display_name: 'Hamza Qadir-352021234567', user_id: '259', cnic_masked: null, cnic: null, ords_status: 'BLOCKED_IDENTITY',
  identity_link: 'SYNCED', person_name: 'Hamza Qadir-352021234567', person_name_source: 'PUNCH',
  direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, current_cnic: '35202-1234567-1', punch_time_cnic: 'NONE', cnic_choice_required: true },
  ...overrides,
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
type Handler = (url: URL, init?: RequestInit) => unknown | Promise<Response>

/** A stand-in server. Each route answers from a function of the request; everything else is an empty list. */
function server(routes: { list?: Handler; count?: Handler; ids?: Handler; suggest?: Handler } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    const route = ({
      '/api/v1/attendance': routes.list,
      '/api/v1/attendance/count': routes.count,
      '/api/v1/attendance/ids': routes.ids,
      '/api/v1/attendance/suggest': routes.suggest,
    } as Record<string, Handler | undefined>)[url.pathname]
    const answer = route ? await route(url, init) : { enabled: true, rows: [], next_cursor: null }
    return answer instanceof Response ? answer : json(answer)
  })
  vi.stubGlobal('fetch', fetchMock)
  const urls = (path: string) => fetchMock.mock.calls
    .map(([input]) => new URL(String(input), 'https://add.test'))
    .filter((url) => url.pathname === path)
  return {
    fetchMock,
    lists: () => urls('/api/v1/attendance'),
    counts: () => urls('/api/v1/attendance/count'),
    idRequests: () => urls('/api/v1/attendance/ids'),
  }
}
const page = (rows: AttendanceEvent[], next_cursor: number | null = null, extra: object = {}) => ({ rows, next_cursor, ...extra })
const props = { devices: [lahore, karachi], revision: 0, realtimeState: 'live' as const, realtimeLastSyncAt: null }
const search = () => screen.getByRole('combobox', { name: /Search by name/ }) as HTMLInputElement
const type = (text: string) => { fireEvent.focus(search()); fireEvent.change(search(), { target: { value: text } }) }
const chipBar = () => screen.getByRole('group', { name: 'Active attendance filters' })
const chipLabels = () => within(chipBar()).getAllByRole('button', { name: /^Remove filter: / }).map((button) => button.getAttribute('aria-label')?.replace('Remove filter: ', ''))
const filterPanel = () => {
  if (!screen.queryByRole('dialog', { name: 'Filter attendance' })) fireEvent.click(screen.getByText(/^Filters$/))
  return screen.getByRole('dialog', { name: 'Filter attendance' })
}
const list = () => screen.getByLabelText('Live attendance events')
const settle = (milliseconds = 30) => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, milliseconds)) })

let scrolled: ReturnType<typeof vi.fn>

/** Says whether the top of the list is on screen; the page shows new punches at once only when it is. */
class TopOfList {
  static current: TopOfList | null = null
  constructor(private callback: IntersectionObserverCallback) { TopOfList.current = this }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return [] }
  static scrolledAway() {
    act(() => TopOfList.current?.callback([{ isIntersecting: false } as IntersectionObserverEntry], TopOfList.current as unknown as IntersectionObserver))
  }
}

beforeEach(() => {
  handed.direct = null
  handed.synced = null
  window.history.replaceState(null, '', '/attendance')
  scrolled = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled })
  TopOfList.current = null
  vi.stubGlobal('IntersectionObserver', TopOfList)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Attendance page: filters that combine', () => {
  it('finds a held punch by the person\'s name with the held filter on, and asks for both', async () => {
    const api = server({
      list: (url) => {
        const heldOnly = url.searchParams.get('unknown_synced_cnic') === 'true'
        if (heldOnly && url.searchParams.get('q') === 'hamza') return page([held(12), held(11)])
        return page(heldOnly ? [held(12), held(11), held(10, { display_name: 'Bilal Ahmed', person_name: 'Bilal Ahmed', user_id: '300' })] : [punch(1)])
      },
      count: (url) => ({ count: url.searchParams.get('q') ? 2 : 3, capped: false }),
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1, Check in/ })

    fireEvent.click(screen.getByRole('button', { name: 'Held with a CNIC on the synced user' }))
    await screen.findByRole('article', { name: /Bilal Ahmed/ })
    expect(synced().active).toBe(true)
    type('hamza')
    await waitFor(() => expect(screen.queryByRole('article', { name: /Bilal Ahmed/ })).toBeNull())

    // The rows are there, named as saved with the punch, with today's CNIC from the machine user.
    const rows = screen.getAllByRole('article', { name: /Hamza Qadir-352021234567, Check in/ })
    expect(rows).toHaveLength(2)
    expect(within(rows[0]).getByText('User 259 · CNIC 35202-1234567-1 on synced user')).toBeTruthy()
    // The list and the count were asked for the same punches: both filters, together.
    for (const sent of [api.lists().at(-1)!, api.counts().at(-1)!]) {
      expect(sent.searchParams.get('q')).toBe('hamza')
      expect(sent.searchParams.get('unknown_synced_cnic')).toBe('true')
    }
    expect(chipLabels()).toEqual(['Search: “hamza”', 'Identity: Held · CNIC on synced user'])
    expect(await within(chipBar()).findByText('2 punches')).toBeTruthy()
    expect(window.location.search).toBe('?q=hamza&who=held_synced')
  })

  it('counts only a filtered list, and says when there are more than ADD counts', async () => {
    const api = server({ list: () => page([punch(1)]), count: () => ({ count: 10001, capped: true }) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    expect(api.counts()).toHaveLength(0)
    expect(screen.queryByRole('group', { name: 'Active attendance filters' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(await within(chipBar()).findByText('10,000+ punches')).toBeTruthy()
    expect(api.counts()).toHaveLength(1)
    expect(api.counts()[0].searchParams.get('to_exclusive')).toBe('true')
  })

  it('works without a count on a server that has none', async () => {
    server({ list: () => page([punch(1)]), count: () => json({ detail: 'Not Found' }, 404) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    await waitFor(() => expect(chipLabels()).toEqual(['Range: Last 7 days']))
    await settle()
    expect(chipBar().textContent).not.toMatch(/punch|Counting/)
  })

  it('reads several machines at once, and narrows to a division', async () => {
    const api = server({ list: () => page([punch(1)]) })
    render(<AttendanceView {...props} devices={[lahore, karachi, device('connector-life', 'LF-ZONE-MIRPUR-01', 'Mirpur', 'SN-LIFE-1')]} />)
    await screen.findByRole('article', { name: /Person 1/ })
    fireEvent.click(screen.getByRole('button', { name: /^Machines:/ }))
    const machines = screen.getByRole('dialog', { name: 'Choose machines' })
    fireEvent.click(within(machines).getByLabelText('ZONE-LAHORE-01'))
    fireEvent.click(within(machines).getByLabelText('ZONE-KARACHI-01'))
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.getAll('device_id')).toEqual(['connector-lahore', 'connector-karachi']))
    expect(chipLabels()).toEqual(['Machine: ZONE-LAHORE-01', 'Machine: ZONE-KARACHI-01'])
    expect(window.location.search).toBe('?dev=connector-lahore&dev=connector-karachi')

    fireEvent.click(within(machines).getByRole('button', { name: 'Life' }))
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.get('division')).toBe('life'))
    // A Health machine cannot be in the Life list: it is dropped rather than left to match nothing.
    expect(api.lists().at(-1)?.searchParams.has('device_id')).toBe(false)
    expect(chipLabels()).toEqual(['Life machines'])
  })

  it('picks a suggested person as the exact filter and a suggested machine into the machines', async () => {
    const api = server({
      list: (url) => page(url.searchParams.get('person') ? [held(12)] : [punch(1)]),
      suggest: () => ({
        people: [{ connector_id: 'connector-lahore', device_name: 'ZONE-LAHORE-01', zone_name: 'Lahore', user_id: '259', display_name: 'Hamza Qadir', cnic: '35202-1234567-1' }],
        devices: [],
      }),
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    type('hamza')
    fireEvent.click(await screen.findByRole('option', { name: /Hamza Qadir/ }))
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.getAll('person')).toEqual(['connector-lahore:259']))
    // The typed text is not searched as well: the person is the filter.
    expect(api.lists().at(-1)?.searchParams.has('q')).toBe(false)
    expect(chipLabels()).toEqual(['Hamza Qadir · user 259 · ZONE-LAHORE-01'])
    expect(search().value).toBe('')
    // The address names who, never the CNIC that was on the suggestion.
    expect(window.location.search).toBe('?person=connector-lahore%3A259')

    type('karachi')
    fireEvent.click(await screen.findByRole('option', { name: /ZONE-KARACHI-01/ }))
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.getAll('device_id')).toEqual(['connector-karachi']))
    expect(chipLabels()).toEqual(['Hamza Qadir · user 259 · ZONE-LAHORE-01', 'Machine: ZONE-KARACHI-01'])
  })

  it('explains choices that cannot work together in one line', async () => {
    server({ list: () => page([punch(1)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    const panel = filterPanel()
    fireEvent.click(within(panel).getByLabelText('Held · CNIC on synced user'))
    fireEvent.click(within(panel).getByLabelText('CNIC saved with the punch'))
    expect(screen.getAllByRole('note')[0].textContent).toMatch(/never fit the same punch/)
    fireEvent.click(within(panel).getByLabelText('CNIC saved with the punch'))
    fireEvent.click(within(panel).getByLabelText('Sent to Oracle'))
    expect(screen.getAllByRole('note')[0].textContent).toMatch(/“Held” status is not ticked/)

    // "Why held" and "Stopped after approval" are two lists: ticking one unticks the other.
    const decide = within(panel).getByLabelText(holdGroupWords('DECIDE').title) as HTMLInputElement
    const stopped = within(panel).getByLabelText('Stopped after approval') as HTMLInputElement
    fireEvent.click(decide)
    expect(decide.checked).toBe(true)
    fireEvent.click(stopped)
    expect([decide.checked, stopped.checked]).toEqual([false, true])
  })
})

describe('Attendance page: the list while filters change', () => {
  it('keeps the previous rows on screen until the next ones arrive', async () => {
    let release: ((value: Response) => void) | null = null
    server({
      list: (url) => url.searchParams.get('device_id')
        ? new Promise<Response>((resolve) => { release = resolve })
        : page([punch(1)]),
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    expect(list().getAttribute('aria-busy')).toBe('false')

    fireEvent.click(screen.getByRole('button', { name: /^Machines:/ }))
    fireEvent.click(screen.getByLabelText('ZONE-KARACHI-01'))
    await waitFor(() => expect(release).not.toBeNull())
    // Loading: the old row is still there, marked busy, with no placeholder in its place.
    expect(screen.getByRole('article', { name: /Person 1/ })).toBeTruthy()
    expect(list().getAttribute('aria-busy')).toBe('true')
    expect(list().classList.contains('is-loading')).toBe(true)
    expect(screen.queryByRole('status', { name: 'Loading live attendance' })).toBeNull()
    expect(screen.queryByText(/No punches match/)).toBeNull()

    await act(async () => { release!(json(page([punch(7, { display_name: 'Karachi Person', device_serial: 'SN-KARACHI-1' })]))) })
    expect(await screen.findByRole('article', { name: /Karachi Person/ })).toBeTruthy()
    expect(screen.queryByRole('article', { name: /Person 1,/ })).toBeNull()
    expect(list().getAttribute('aria-busy')).toBe('false')
  })

  it('never lets a slow answer for older filters replace a newer one', async () => {
    let releaseOld: ((value: Response) => void) | null = null
    server({
      list: (url) => {
        const groups = url.searchParams.getAll('delivery_group')
        if (groups.length === 1) return new Promise<Response>((resolve) => { releaseOld = resolve })
        if (groups.length === 2) return page([punch(9, { display_name: 'Newer Answer' })])
        return page([punch(1)])
      },
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    const panel = filterPanel()
    fireEvent.click(within(panel).getByLabelText('Held'))
    await waitFor(() => expect(releaseOld).not.toBeNull())
    fireEvent.click(within(panel).getByLabelText('Set aside'))
    expect(await screen.findByRole('article', { name: /Newer Answer/ })).toBeTruthy()

    await act(async () => { releaseOld!(json(page([punch(8, { display_name: 'Older Answer' })]))) })
    await settle()
    expect(screen.queryByRole('article', { name: /Older Answer/ })).toBeNull()
    expect(screen.getByRole('article', { name: /Newer Answer/ })).toBeTruthy()
  })

  it('shows the error, and no rows of the previous filters, when the new ones cannot be loaded', async () => {
    const api = server({
      list: (url) => url.searchParams.get('manual') === 'exclude' ? json({ detail: 'ADD is restarting.' }, 503) : page([punch(1)]),
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    fireEvent.click(within(filterPanel()).getByLabelText('Without manual sends'))
    expect((await screen.findByRole('alert')).textContent).toContain('ADD is restarting.')
    expect(screen.queryByRole('article', { name: /Person 1/ })).toBeNull()
    expect(screen.queryByText(/No punches match/)).toBeNull()
    const before = api.lists().length
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(api.lists()).toHaveLength(before + 1))
  })

  it('names the filters in play when nothing matches, and removes each from there', async () => {
    const api = server({
      list: (url) => page(url.searchParams.has('q') && url.searchParams.has('delivery_group') ? [] : [punch(1)]),
      count: () => ({ count: 0, capped: false }),
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    fireEvent.click(within(filterPanel()).getByLabelText('Sent to Oracle'))
    type('nobody')
    const empty = (await screen.findByText('No punches match these filters')).closest('.empty-state') as HTMLElement
    const offered = within(within(empty).getByRole('list', { name: 'Filters in force' })).getAllByRole('button').map((button) => button.textContent?.trim())
    expect(offered).toEqual(['Remove “Search: “nobody””', 'Remove “Status: Sent to Oracle”'])
    expect(within(chipBar()).getByText('0 punches')).toBeTruthy()

    fireEvent.click(within(empty).getByRole('button', { name: /Remove “Search/ }))
    expect(await screen.findByRole('article', { name: /Person 1/ })).toBeTruthy()
    expect(api.lists().at(-1)?.searchParams.has('q')).toBe(false)
    expect(api.lists().at(-1)?.searchParams.getAll('delivery_group')).toEqual(['sent'])
    expect(search().value).toBe('')
  })

  it('keeps only the rows near the screen once the list is long', async () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => punch(count - index))
    server({ list: (url) => page(many(url.searchParams.get('limit') === '250' ? VIRTUAL_FROM + 50 : VIRTUAL_FROM - 1), 1) })
    // The page scrolls inside the app workspace; that is what the long list measures against.
    render(<div className="app-workspace"><AttendanceView {...props} /></div>)
    await screen.findByRole('article', { name: `Person ${VIRTUAL_FROM - 1}, Check in, ${new Intl.DateTimeFormat('en-PK', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Karachi' }).format(new Date('2026-08-12T08:00:00Z'))}` })
    expect(screen.getAllByRole('article')).toHaveLength(VIRTUAL_FROM - 1)
    // A test page has no layout: give the workspace the height of a screen and each row its usual height.
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('app-workspace') ? 800 : this.classList.contains('attendance-virtual-row') ? 76 : 0
    })

    fireEvent.change(screen.getByLabelText('Rows per load'), { target: { value: '250' } })
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.getByLabelText('Loaded attendance results').textContent).toContain(`${VIRTUAL_FROM + 50} on screen`))
    const shown = screen.getAllByRole('article')
    // About eleven rows fill the screen; a few more wait just out of view.
    expect(shown.length).toBeGreaterThan(10)
    expect(shown.length).toBeLessThan(40)
    expect(document.querySelector('.attendance-rows')?.classList.contains('is-virtual')).toBe(true)
    // The newest punch is still the first row.
    expect(shown[0].getAttribute('aria-label')).toContain(`Person ${VIRTUAL_FROM + 50},`)
    height.mockRestore()
    // Hundreds of full rows are rendered here: a busy CI runner needs more than the default five seconds.
  }, 30_000)
})

describe('Attendance page: selection', () => {
  const heldPage = () => page([held(12), held(11)], 11)

  it('selects every matching punch, loaded or not, and hands all of them to the send dialog', async () => {
    const ids = Array.from({ length: 1200 }, (_, index) => 1200 - index)
    const api = server({
      list: (url) => url.searchParams.get('unknown_synced_cnic') ? page([held(1200), held(1199)], 1199) : page([punch(1)], null),
      count: () => ({ count: 1284, capped: false }),
      ids: () => ({ event_ids: ids, truncated: false }),
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    // An unfiltered list is every punch ADD has: "all matching" is not offered for it.
    expect(screen.queryByRole('button', { name: /^Select all .*matching/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Held with a CNIC on the synced user' }))
    await screen.findAllByRole('article', { name: /Hamza Qadir/ })
    expect(screen.getByLabelText('Select all on screen (2)')).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: 'Select all 1,284 matching' }))
    await waitFor(() => expect(direct().selectedIds).toHaveLength(1200))

    // Asked with the same filters as the list.
    expect(api.idRequests()).toHaveLength(1)
    expect(api.idRequests()[0].searchParams.get('unknown_synced_cnic')).toBe('true')
    expect(api.idRequests()[0].searchParams.has('limit')).toBe(false)
    // The dialog gets every id, and the loaded punches as rows, as before.
    expect(direct().selectedIds).toEqual(ids)
    expect(direct().selected.map((row) => row.id)).toEqual([1200, 1199])
    expect(synced().selectedIds).toEqual(ids)
    const note = () => screen.getByText(/punches selected/).textContent
    expect(note()).toContain('1,200 punches selected, 1,198 of them beyond the rows on screen. That is every matching punch Oracle has not confirmed.')
    expect((screen.getByLabelText('Select all on screen (2)') as HTMLInputElement).checked).toBe(true)

    // Unticking one by hand: the count follows, and the page no longer claims "every".
    fireEvent.click(within(screen.getAllByRole('article', { name: /Hamza Qadir/ })[0]).getByRole('checkbox'))
    expect(direct().selectedIds).toHaveLength(1199)
    expect(note()).toContain('1,199 punches selected, 1,198 of them beyond the rows on screen.')
    expect(note()).not.toContain('every matching punch')

    // The punches beyond the screen can be let go from the page itself.
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(direct().selectedIds).toEqual([])
    expect(screen.queryByText(/punches selected/)).toBeNull()
    act(() => direct().clearSelection())
    expect(direct().selectedIds).toEqual([])
  })

  it('says so when more match than one selection can hold', async () => {
    server({
      list: () => heldPage(),
      count: () => ({ count: 10001, capped: true }),
      ids: () => ({ event_ids: Array.from({ length: 5000 }, (_, index) => 9000 - index), truncated: true }),
    })
    window.history.replaceState(null, '', '/attendance?who=held_synced')
    render(<AttendanceView {...props} />)
    await screen.findAllByRole('article', { name: /Hamza Qadir/ })
    fireEvent.click(await screen.findByRole('button', { name: 'Select all matching' }))
    expect((await screen.findByText(/The newest 5,000 punches that match are selected/)).textContent).toContain('Send these, then select again for the rest.')
    expect(direct().selectedIds).toHaveLength(5000)
  })

  it('keeps the selection through a live refresh and clears it when the filters change', async () => {
    let reads = 0
    server({
      list: () => {
        reads += 1
        // The second read is the live refresh: one punch moved on, one new punch arrived.
        return reads === 1 ? page([held(12), held(11)]) : page([held(13), held(12, { ords_status: 'PENDING' }), held(11)])
      },
    })
    const view = render(<AttendanceView {...props} />)
    const [first] = await screen.findAllByRole('article', { name: /Hamza Qadir/ })
    fireEvent.click(within(first).getByRole('checkbox'))
    expect(direct().selectedIds).toEqual([12])
    expect(first.classList.contains('is-selected')).toBe(true)

    view.rerender(<AttendanceView {...props} revision={1} />)
    await waitFor(() => expect(screen.getAllByRole('article', { name: /Hamza Qadir/ })).toHaveLength(3))
    expect(direct().selectedIds).toEqual([12])
    // The dialog is handed the punch as it is now, not as it was when ticked.
    expect(direct().selected.map((row) => [row.id, row.ords_status])).toEqual([[12, 'PENDING']])

    fireEvent.click(screen.getByRole('button', { name: '24 hours' }))
    await waitFor(() => expect(direct().selectedIds).toEqual([]))
  })

  it('ticks every sendable row on screen with one click, and shows a part selection as such', async () => {
    server({ list: () => page([held(12), held(11), punch(5, { ords_status: 'ACKED', oracle_confirmed_at: '2026-08-12T08:05:00Z' })]) })
    render(<AttendanceView {...props} />)
    const rows = await screen.findAllByRole('article', { name: /Hamza Qadir/ })
    const all = screen.getByLabelText('Select all on screen (2)') as HTMLInputElement
    fireEvent.click(within(rows[0]).getByRole('checkbox'))
    expect([all.checked, all.indeterminate]).toEqual([false, true])
    fireEvent.click(all)
    expect(direct().selectedIds).toEqual([12, 11])
    expect([all.checked, all.indeterminate]).toEqual([true, false])
    fireEvent.click(all)
    expect(direct().selectedIds).toEqual([])
  })
})

describe('Attendance page: the release panel\'s "show these punches"', () => {
  it('lists exactly the punches of one reason, with every other filter cleared', async () => {
    const api = server({ list: (url) => page(url.searchParams.get('auto_release_skip') ? [held(12)] : [punch(1)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    type('3520212')
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.has('from_time')).toBe(true))

    act(() => synced().onShowPunches?.({ skip: 'decide' }))
    await screen.findByRole('article', { name: /Hamza Qadir/ })
    expect([...api.lists().at(-1)!.searchParams.keys()].sort()).toEqual(['auto_release_skip', 'limit'])
    expect(api.lists().at(-1)?.searchParams.getAll('auto_release_skip')).toEqual(['decide'])
    expect(chipLabels()).toEqual([`Automatic release: ${holdGroupWords('DECIDE').title}`])
    // A left-over search word would have hidden them: even text never searched is gone.
    expect(search().value).toBe('')
    expect(scrolled).toHaveBeenCalled()
    expect(window.location.search).toBe('?why=decide')
  })

  it('lists the punches whose approval stopped, or of one exact reason', async () => {
    const api = server({ list: () => page([held(12)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Hamza Qadir/ })
    act(() => synced().onShowPunches?.({ review: true }))
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.get('auto_release_review')).toBe('true'))
    expect(api.lists().at(-1)?.searchParams.has('auto_release_skip')).toBe(false)
    expect(chipLabels()).toEqual(['Automatic release: Stopped after approval'])

    act(() => synced().onShowPunches?.({ skip: 'CNIC_MISSING' }))
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.getAll('auto_release_skip')).toEqual(['CNIC_MISSING']))
    expect(api.lists().at(-1)?.searchParams.has('auto_release_review')).toBe(false)
    // The exact reason can be unticked in the panel like any other choice.
    expect((within(filterPanel()).getByLabelText('The person has no CNIC', { exact: false }) as HTMLInputElement).checked).toBe(true)
  })
})

describe('Attendance page: filters in the page address', () => {
  it('restores the filters from the address and leaves the page\'s own parameters alone', async () => {
    window.history.replaceState(null, '', '/attendance?view=all-events&direct_run=run-9&status=not_matched&dev=connector-karachi&range=last7&why=fix&punch=0')
    const api = server({ list: () => page([held(12)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Hamza Qadir/ })
    const first = api.lists()[0]
    expect(first.searchParams.getAll('delivery_group')).toEqual(['not_matched'])
    expect(first.searchParams.getAll('device_id')).toEqual(['connector-karachi'])
    expect(first.searchParams.getAll('auto_release_skip')).toEqual(['fix'])
    expect(first.searchParams.getAll('punch')).toEqual(['0'])
    expect(first.searchParams.has('from_time')).toBe(true)
    expect(chipLabels()).toEqual([
      'Machine: ZONE-KARACHI-01', 'Range: Last 7 days', 'Status: Held', `Automatic release: ${holdGroupWords('FIX').title}`, 'Punch: Check in',
    ])
    expect(screen.getByRole('button', { name: /^Machines:/ }).textContent).toContain('ZONE-KARACHI-01')
    expect(screen.getByRole('button', { name: '7 days' }).getAttribute('aria-pressed')).toBe('true')

    // Removing a chip rewrites only the filter part of the address, without a new Back step.
    const steps = window.history.length
    fireEvent.click(within(chipBar()).getByRole('button', { name: 'Remove filter: Punch: Check in' }))
    await waitFor(() => expect(window.location.search).toBe('?view=all-events&direct_run=run-9&dev=connector-karachi&range=last7&status=not_matched&why=fix'))
    expect(window.history.length).toBe(steps)
    fireEvent.click(within(chipBar()).getByRole('button', { name: 'Clear all' }))
    await waitFor(() => expect(window.location.search).toBe('?view=all-events&direct_run=run-9'))
    expect([...api.lists().at(-1)!.searchParams.keys()]).toEqual(['limit'])
  })

  it('follows Back and Forward', async () => {
    const api = server({ list: () => page([punch(1)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    window.history.replaceState(null, '', '/attendance?src=FULL_HISTORY&clock=DRIFTED')
    act(() => { window.dispatchEvent(new PopStateEvent('popstate')) })
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.getAll('source')).toEqual(['FULL_HISTORY']))
    expect(api.lists().at(-1)?.searchParams.getAll('clock_quality')).toEqual(['DRIFTED'])
    expect(chipLabels()).toEqual(['Capture: Full history', 'Clock drifted'])
  })

  it('never writes a CNIC to the address, and still keeps it across a visit to another tab', async () => {
    const api = server({ list: () => page([punch(1)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    type('35202-1234567-1')
    await waitFor(() => expect(api.lists().at(-1)?.searchParams.get('cnic')).toBe('3520212345671'))
    expect(chipLabels()).toEqual(['CNIC 35202-1234567-1'])
    expect(window.location.search).toBe('')

    fireEvent.click(screen.getByRole('tab', { name: /Needs review/ }))
    expect(window.location.search).toBe('?view=needs-review')
    const before = api.lists().length
    fireEvent.click(screen.getByRole('tab', { name: /All events/ }))
    await waitFor(() => expect(api.lists().length).toBeGreaterThan(before))
    expect(api.lists().at(-1)?.searchParams.get('cnic')).toBe('3520212345671')
    expect(search().value).toBe('35202-1234567-1')
    expect(window.location.search).toBe('?view=all-events')
    expect(`${window.location.pathname}${window.location.search}`).not.toMatch(/cnic|35202/i)
  })

  it('keeps the filters across a tab switch and does not carry a saved run to another tab', async () => {
    window.history.replaceState(null, '', '/attendance?direct_run=run-9&status=waiting')
    const api = server({ list: () => page([punch(1)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    fireEvent.click(screen.getByRole('tab', { name: /Release history/ }))
    // The run box belongs to All events; the filters wait in the address for the way back.
    expect(window.location.search).toBe('?status=waiting&view=release-history')
    const before = api.lists().length
    fireEvent.click(screen.getByRole('tab', { name: /All events/ }))
    await waitFor(() => expect(api.lists().length).toBeGreaterThan(before))
    expect(api.lists().at(-1)?.searchParams.getAll('delivery_group')).toEqual(['waiting'])
    expect(new URLSearchParams(window.location.search).get('status')).toBe('waiting')
    expect(window.location.search).not.toContain('run-9')
  })
})

describe('Attendance page: a search the server has not finished', () => {
  // Some filters need a look at each punch. The server then reads a stretch at a
  // time and answers "nothing in this stretch, more to read" with no rows, a
  // cursor and `partial: true`. That is never "nothing matches".
  const unfinished = (cursor: number) => page([], cursor, { partial: true })

  it('keeps looking by itself when the first page is empty but unfinished, and never says nothing matches', async () => {
    let release: (value: Response) => void = () => undefined
    const api = server({
      list: (url) => {
        const cursor = url.searchParams.get('cursor')
        if (!cursor) return unfinished(900_000)
        if (cursor === '900000') return new Promise<Response>((resolve) => { release = resolve })
        return page([])
      },
      count: () => ({ count: null, capped: true }),
    })
    window.history.replaceState(null, '', '/attendance?who=synced')
    render(<AttendanceView {...props} />)
    // The next stretch is asked for without a click, from where the first one stopped.
    await waitFor(() => expect(api.lists().map((url) => url.searchParams.get('cursor'))).toEqual([null, '900000']))
    expect(screen.getByRole('heading', { name: 'Still looking through older punches…' })).toBeTruthy()
    expect(screen.queryByText(/No punches match/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Remove “/ })).toBeNull()

    await act(async () => { release(json(page([held(12), held(11)], 11))) })
    expect(await screen.findAllByRole('article', { name: /Hamza Qadir/ })).toHaveLength(2)
    expect(screen.queryByText(/Still looking/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Load older events' })).toBeTruthy()
  })

  it('asks the person to keep looking after a few empty stretches, and goes on from there', async () => {
    let found = false
    const api = server({
      list: (url) => {
        const cursor = Number(url.searchParams.get('cursor') || 1_000_000)
        return found ? page([held(12)]) : unfinished(cursor - 100_000)
      },
    })
    window.history.replaceState(null, '', '/attendance?who=not_linked')
    render(<AttendanceView {...props} />)
    const keepLooking = await screen.findByRole('button', { name: 'Keep looking' })
    // The first page and a bounded number of stretches after it: the page does not ask for ever.
    expect(api.lists()).toHaveLength(SEARCH_ROUNDS + 2)
    expect(screen.getByRole('heading', { name: 'No matching punch found yet' })).toBeTruthy()
    expect(screen.getByText('ADD has not finished looking: there are older punches it has not checked yet.')).toBeTruthy()
    expect(screen.queryByText(/No punches match/)).toBeNull()
    await settle(60)
    expect(api.lists()).toHaveLength(SEARCH_ROUNDS + 2)

    found = true
    fireEvent.click(keepLooking)
    expect(await screen.findByRole('article', { name: /Hamza Qadir/ })).toBeTruthy()
    // It went on from the last stretch read, not from the start.
    expect(api.lists().at(-1)?.searchParams.get('cursor')).toBe(String(1_000_000 - 100_000 * (SEARCH_ROUNDS + 2)))
    expect(screen.queryByRole('button', { name: 'Keep looking' })).toBeNull()
    // With nothing older left, an empty list would now be a true "nothing matches"; here one punch was found.
    expect(screen.queryByText(/No punches match/)).toBeNull()
  })

  it('says a true "nothing matches" only when the server has read everything', async () => {
    server({ list: (url) => (url.searchParams.get('cursor') ? page([]) : unfinished(500)) })
    window.history.replaceState(null, '', '/attendance?who=synced')
    render(<AttendanceView {...props} />)
    expect(await screen.findByText('No punches match these filters')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Keep looking' })).toBeNull()
  })

  it('reads on by itself when Load older finds nothing in a stretch, and says so when it stops', async () => {
    let older = 0
    const api = server({
      list: (url) => {
        const cursor = Number(url.searchParams.get('cursor') || 0)
        if (!cursor) return page([held(12), held(11)], 11)
        older += 1
        // One empty stretch, then a punch; afterwards only empty stretches.
        if (older === 2) return page([held(7)], 7)
        return unfinished(cursor - 1)
      },
    })
    window.history.replaceState(null, '', '/attendance?who=synced')
    render(<AttendanceView {...props} />)
    await screen.findAllByRole('article', { name: /Hamza Qadir/ })
    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    await waitFor(() => expect(screen.getAllByRole('article', { name: /Hamza Qadir/ })).toHaveLength(3))
    expect(api.lists().map((url) => url.searchParams.get('cursor'))).toEqual([null, '11', '10'])
    expect(screen.queryByText(/No older matching punch found yet/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Load older events' }))
    // Nothing was found this time: the page says the search is not over, in words a person can see.
    const stopped = await screen.findByRole('button', { name: 'Keep looking for older events' })
    expect(screen.getAllByRole('status').some((node) => /No older matching punch found yet\. ADD has not finished looking/.test(node.textContent || ''))).toBe(true)
    expect(screen.getAllByRole('article', { name: /Hamza Qadir/ })).toHaveLength(3)
    const asked = api.lists().length
    fireEvent.click(stopped)
    await waitFor(() => expect(api.lists().length).toBeGreaterThan(asked))
  })

  it('says the search was cut short when "select all" found nothing in time, and offers to try again', async () => {
    let tries = 0
    const api = server({
      list: () => page([held(12)], 11),
      count: () => ({ count: null, capped: true }),
      ids: () => { tries += 1; return tries === 1 ? { event_ids: [], truncated: true } : { event_ids: [12, 4], truncated: false } },
    })
    window.history.replaceState(null, '', '/attendance?who=synced')
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Hamza Qadir/ })
    fireEvent.click(await screen.findByRole('button', { name: /^Select all matching/ }))
    expect((await screen.findByText(/could not finish looking for the matching punches in time/)).textContent).toContain('nothing is selected')
    expect(screen.queryByText('No matching punch is still waiting to be sent.')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(direct().selectedIds).toEqual([12, 4]))
    expect(api.idRequests()).toHaveLength(2)
  })
})

describe('Attendance page: where the page is after the list changes', () => {
  const many = (count: number, newest = count) => Array.from({ length: count }, (_, index) => punch(newest - index))

  it('goes to the newest punches at once in a long list, and with a slow scroll in a short one', async () => {
    for (const length of [VIRTUAL_FROM + 5, 3]) {
      let reads = 0
      server({ list: () => { reads += 1; return page(many(length, reads === 1 ? 1000 : 1002), 1) } })
      const view = render(<AttendanceView {...props} />)
      // A virtual list of 200 and more rows renders slowly on a busy machine: wait longer than the default second.
      await screen.findByRole('article', { name: /Person 1000,/ }, { timeout: 10_000 })
      TopOfList.scrolledAway()
      view.rerender(<AttendanceView {...props} revision={1} />)
      const show = await screen.findByRole('button', { name: /2 new events · Show newest/ }, { timeout: 10_000 })
      scrolled.mockClear()
      fireEvent.click(show)
      expect(await screen.findByRole('article', { name: /Person 1002,/ }, { timeout: 10_000 })).toBeTruthy()
      // The scroll is asked for once the new rows are in the page, on the marker above the first row.
      expect(scrolled).toHaveBeenCalledTimes(1)
      expect((scrolled.mock.contexts[0] as HTMLElement).className).toBe('attendance-top-sentinel')
      // A long list is virtual: a slow scroll over it is cut short before it arrives, so there the page jumps.
      expect(scrolled).toHaveBeenCalledWith({ block: 'start', behavior: length >= VIRTUAL_FROM ? 'instant' : 'smooth' })
      view.unmount()
      vi.unstubAllGlobals()
      vi.stubGlobal('IntersectionObserver', TopOfList)
    }
  }, 30_000)

  it('shows the top of a new result when a filter is chosen far down the old one', async () => {
    server({ list: () => page([punch(1)]) })
    render(<div className="app-workspace"><AttendanceView {...props} /></div>)
    await screen.findByRole('article', { name: /Person 1/ })
    // The page opened at its top: nothing moves.
    expect(scrolled).not.toHaveBeenCalled()

    // Far down the list the marker above the filter bar is above the screen.
    const marker = document.querySelector<HTMLElement>('.attendance-filter-top')!
    const position = vi.spyOn(marker, 'getBoundingClientRect').mockReturnValue({ top: -9000, bottom: -9000 } as DOMRect)
    fireEvent.click(screen.getByRole('button', { name: '24 hours' }))
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' }))
    expect(scrolled.mock.contexts.at(-1)).toBe(marker)

    // With the filter bar already in view a new result moves nothing.
    position.mockReturnValue({ top: 120, bottom: 120 } as DOMRect)
    scrolled.mockClear()
    fireEvent.click(screen.getByRole('button', { name: '7 days' }))
    await waitFor(() => expect(chipLabels()).toEqual(['Range: Last 7 days']))
    await settle()
    expect(scrolled).not.toHaveBeenCalled()
  })

  it('tells the stylesheet how tall the bar that follows the scroll is, so nothing stops behind it', async () => {
    server({ list: () => page([punch(1)]) })
    const computed = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element, pseudo?: string | null) => (
      element.classList.contains('attendance-sticky') ? { position: 'sticky' } as CSSStyleDeclaration : computed(element, pseudo)
    ))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: 0, bottom: 0, height: this.classList.contains('attendance-sticky') ? 136.4 : 0 } as DOMRect
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    expect(document.querySelector<HTMLElement>('.attendance-all-events')?.style.getPropertyValue('--attendance-sticky-height')).toBe('137px')
  })

  it('brings a row control the keyboard reaches out from under the bar, and leaves the page alone for a popover', async () => {
    server({ list: () => page([punch(2), punch(1)]) })
    const computed = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element: Element, pseudo?: string | null) => (
      element.classList.contains('attendance-sticky') ? { position: 'sticky' } as CSSStyleDeclaration : computed(element, pseudo)
    ))
    // The bar is stuck under the header (56 to 121); every control the test focuses sits at 80 to 100, behind it.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('attendance-sticky')) return { top: 56, bottom: 121, height: 65 } as DOMRect
      return { top: 80, bottom: 100, height: 20 } as DOMRect
    })
    render(<div className="app-workspace"><AttendanceView {...props} /></div>)
    await screen.findByRole('article', { name: /Person 2/ })
    const workspace = document.querySelector<HTMLElement>('.app-workspace')!
    const scrollBy = vi.fn()
    workspace.scrollBy = scrollBy as unknown as HTMLElement['scrollBy']

    // Reached with Tab, as a keyboard user does (the browser shows a focus ring only then).
    const tabTo = (element: HTMLElement) => {
      fireEvent.keyDown(document.body, { key: 'Tab' })
      act(() => element.focus())
      expect(element.matches(':focus-visible')).toBe(true)
    }

    // A row's tick box: the page moves up by as much as the box is under the bar, plus a little room.
    const tick = screen.getByRole('checkbox', { name: /Select punch for user 1002/ })
    tabTo(tick)
    expect(scrollBy).toHaveBeenCalledTimes(1)
    expect(scrollBy).toHaveBeenCalledWith({ top: 80 - (121 + 12), behavior: 'instant' })

    // A control in the bar itself is never under it.
    scrollBy.mockClear()
    tabTo(screen.getByRole('button', { name: '24 hours' }))
    expect(scrollBy).not.toHaveBeenCalled()

    // A click must not move what is clicked.
    const other = screen.getByRole('checkbox', { name: /Select punch for user 1001/ })
    fireEvent.mouseDown(other)
    act(() => other.focus())
    fireEvent.mouseUp(other)
    expect(other.matches(':focus-visible')).toBe(false)
    expect(scrollBy).not.toHaveBeenCalled()

    // The Filters panel is portalled out of the page; its focus still reaches the page through React, and must not move it.
    fireEvent.click(screen.getByText(/^Filters$/))
    const panel = screen.getByRole('dialog', { name: 'Filter attendance' })
    await settle()
    tabTo(within(panel).getAllByRole('checkbox')[0])
    await settle()
    expect(scrollBy).not.toHaveBeenCalled()
  })
})

describe('Attendance page: numbers that stay true', () => {
  const heldPage = () => page([held(12), held(11)], 11)

  it('counts the matching punches again after a send or a release', async () => {
    const api = server({ list: heldPage, count: () => ({ count: api.counts().length === 1 ? 1284 : 1282, capped: false }) })
    window.history.replaceState(null, '', '/attendance?who=held_synced')
    render(<AttendanceView {...props} />)
    expect(await within(chipBar()).findByText('1,284 punches')).toBeTruthy()
    expect(api.counts()).toHaveLength(1)

    // Some time later the send dialog reports that punches were sent.
    const later = Date.now() + 60_000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    act(() => direct().refresh())
    expect(await within(chipBar()).findByText('1,282 punches')).toBeTruthy()
    expect(api.counts()).toHaveLength(2)
    expect(await screen.findByRole('button', { name: 'Select all 1,282 matching' })).toBeTruthy()

    // A running send reports every few seconds: the count is not read again with each report.
    act(() => direct().refresh())
    act(() => direct().refresh())
    await settle(60)
    expect(api.counts()).toHaveLength(2)
  })

  it('stops saying "every matching punch" once a new one arrives, and lets go of punches Oracle has confirmed', async () => {
    let reads = 0
    const confirmed = { ords_status: 'ACKED', oracle_confirmed_at: '2026-08-12T09:00:00Z' }
    server({
      list: () => { reads += 1; return reads === 1 ? heldPage() : page([held(13), held(12, confirmed), held(11)], 11) },
      count: () => ({ count: 4, capped: false }),
      ids: () => ({ event_ids: [12, 11, 5, 4], truncated: false }),
    })
    window.history.replaceState(null, '', '/attendance?who=held_synced')
    const view = render(<AttendanceView {...props} />)
    await screen.findAllByRole('article', { name: /Hamza Qadir/ })
    fireEvent.click(await screen.findByRole('button', { name: 'Select all 4 matching' }))
    await waitFor(() => expect(direct().selectedIds).toEqual([12, 11, 5, 4]))
    const note = () => document.querySelector('.attendance-selection-note')?.textContent || ''
    expect(note()).toContain('4 punches selected, 2 of them beyond the rows on screen. That is every matching punch Oracle has not confirmed.')

    // A live refresh: one new held punch (not ticked), and Oracle confirmed one of the ticked ones.
    view.rerender(<AttendanceView {...props} revision={1} />)
    await waitFor(() => expect(screen.getAllByRole('article', { name: /Hamza Qadir/ })).toHaveLength(3))
    // The confirmed punch is no longer part of what will be sent or released.
    await waitFor(() => expect(direct().selectedIds).toEqual([11, 5, 4]))
    expect(synced().selectedIds).toEqual([11, 5, 4])
    expect(note()).toContain('3 punches selected, 2 of them beyond the rows on screen.')
    expect(note()).not.toContain('every matching punch')
    const boxes = screen.getAllByRole('article', { name: /Hamza Qadir/ }).map((row) => within(row).getByRole('checkbox') as HTMLInputElement)
    expect(boxes.map((box) => [box.checked, box.disabled])).toEqual([[false, false], [false, true], [true, false]])
  })

  it('lets a ticked punch be unticked even when it can no longer be sent', async () => {
    let reads = 0
    server({
      // On its way after the tick: it cannot be ticked any more, but it must not be stuck ticked.
      list: () => { reads += 1; return page([held(12, reads === 1 ? {} : { ords_status: 'IN_FLIGHT' })]) },
    })
    const view = render(<AttendanceView {...props} />)
    fireEvent.click(within(await screen.findByRole('article', { name: /Hamza Qadir/ })).getByRole('checkbox'))
    expect(direct().selectedIds).toEqual([12])
    view.rerender(<AttendanceView {...props} revision={1} />)
    await waitFor(() => expect(direct().selected.map((row) => row.ords_status)).toEqual(['IN_FLIGHT']))
    const box = within(screen.getByRole('article', { name: /Hamza Qadir/ })).getByRole('checkbox') as HTMLInputElement
    expect([box.checked, box.disabled]).toEqual([true, false])
    fireEvent.click(box)
    expect(direct().selectedIds).toEqual([])
    expect([box.checked, box.disabled]).toEqual([false, true])
  })

  it('does not leave "select all" stuck when Retry reloads the list while the punches were being found', async () => {
    let fail = false
    const api = server({
      list: () => fail ? json({ detail: 'ADD is restarting.' }, 503) : heldPage(),
      count: () => ({ count: 1284, capped: false }),
      ids: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }),
    })
    window.history.replaceState(null, '', '/attendance?who=held_synced')
    render(<AttendanceView {...props} />)
    await screen.findAllByRole('article', { name: /Hamza Qadir/ })
    fireEvent.click(await screen.findByRole('button', { name: 'Select all 1,284 matching' }))
    await waitFor(() => expect(api.idRequests()).toHaveLength(1))
    expect((screen.getByRole('button', { name: 'Finding every matching punch…' }) as HTMLButtonElement).disabled).toBe(true)

    fail = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('alert')
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    // The list is back and the button can be pressed again.
    const again = await screen.findByRole('button', { name: 'Select all 1,284 matching' }) as HTMLButtonElement
    expect(again.disabled).toBe(false)
    expect(screen.queryByRole('button', { name: 'Finding every matching punch…' })).toBeNull()
  })

  it('names no number on "select all" when sent punches are in the list, and says afterwards how many were left out', async () => {
    const api = server({
      // A name search without "Held": 112 punches match, 32 of them already in Oracle.
      list: () => page([held(12), punch(5, { ords_status: 'ACKED', oracle_confirmed_at: '2026-08-12T08:05:00Z' })], 5),
      count: () => ({ count: 112, capped: false }),
      // The punch on screen that can still be sent, and 79 beyond the screen.
      ids: () => ({ event_ids: [12, ...Array.from({ length: 79 }, (_, index) => 900 - index)], truncated: false }),
    })
    window.history.replaceState(null, '', '/attendance?q=hamza')
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Hamza Qadir/ })
    expect(await within(chipBar()).findByText('112 punches')).toBeTruthy()
    // The 112 is every match; "select all" takes the ones Oracle has not confirmed. The button promises no number.
    expect(screen.queryByRole('button', { name: /Select all 112/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Select all matching not yet in Oracle' }))
    await waitFor(() => expect(direct().selectedIds).toHaveLength(80))
    expect(api.idRequests()[0].searchParams.get('q')).toBe('hamza')
    expect(document.querySelector('.attendance-selection-note')?.textContent).toContain(
      '80 punches selected, 79 of them beyond the rows on screen. That is every matching punch Oracle has not confirmed. The other 32 of the 112 that match are already in Oracle.',
    )
  })
})

describe('Attendance page: words and the keyboard', () => {
  it('opens the Filters panel with the keyboard inside it, and keeps Tab there', async () => {
    server({ list: () => page([punch(1)]) })
    // A browser ignores focus() on a layer that is still hidden while it is being placed.
    const focus = HTMLElement.prototype.focus
    vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (this.closest<HTMLElement>('.anchored-layer')?.style.visibility === 'hidden') return
      focus.call(this, options)
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    const button = screen.getByText(/^Filters$/).closest('button')!
    button.focus()
    const panel = filterPanel()
    await settle()
    expect(document.activeElement).toBe(panel)

    // Tab from the panel goes to its first control; from its last control round to the first again.
    expect(fireEvent.keyDown(panel, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Close attendance filters' }))
    const done = within(panel).getByRole('button', { name: 'Done' })
    done.focus()
    expect(fireEvent.keyDown(done, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Close attendance filters' }))
    // The technical statuses are folded away: Shift+Tab from the first control lands on "Done", not on a hidden box.
    expect(fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(done)

    fireEvent.keyDown(done, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Filter attendance' })).toBeNull()
    expect(document.activeElement).toBe(button)
  })

  it('prints what each choice means, and names the automatic-release filter for what it lists', async () => {
    server({ list: () => page([punch(1)]) })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Person 1/ })
    const panel = filterPanel()
    // In words on the page, tied to the tick box: a tooltip cannot be read on a phone or with the keyboard.
    const described = (label: string) => {
      const box = within(panel).getByLabelText(label) as HTMLInputElement
      expect(box.closest('label')?.hasAttribute('title')).toBe(false)
      return document.getElementById(box.getAttribute('aria-describedby') || '')?.textContent
    }
    expect(described('Held')).toBe('Held: ADD is not yet sure whose punch it is.')
    expect(described('Set aside')).toBe('Set aside: A wrong time or a damaged record: never sent.')
    expect(described('CNIC on synced user')).toBe('CNIC on synced user: No CNIC on the punch, but the person on the machine has one today.')
    expect(described('CNIC not linked')).toBe('CNIC not linked: No CNIC on the punch and none on the machine user.')
    expect(described(holdGroupWords('FIX').title)).toBe(`${holdGroupWords('FIX').title}: ${holdGroupWords('FIX').summary}`)
    expect(described('Stopped after approval')).toMatch(/^Stopped after approval: ADD started sending these punches/)

    // "Why held" is the line on a row. This filter lists only what the automatic release checked.
    expect(within(panel).queryByRole('group', { name: 'Why held' })).toBeNull()
    const group = within(panel).getByRole('group', { name: 'Left held by the automatic release' })
    fireEvent.click(within(group).getByLabelText(holdGroupWords('FIX').title))
    expect(chipLabels()).toEqual([`Automatic release: ${holdGroupWords('FIX').title}`])
    expect(screen.getAllByRole('note')[0].textContent).toContain('Status “Held” with Identity “CNIC not linked”')
    // The list is short, so the reason for the count is in words a person can read.
    expect(screen.getByLabelText('Loaded attendance results').textContent).toContain('need a look (no name, no CNIC, or a clock that was not verified)')
  })

  it('says on a row what the Status filter says, and keeps the exact code under Details', async () => {
    server({
      list: () => page([
        held(12, { delivery_group: 'not_matched' }),
        punch(5, { ords_status: 'ACKED', oracle_confirmed_at: '2026-08-12T08:05:00Z', delivery_group: 'sent' }),
        punch(4, { ords_status: 'QUARANTINED_INVALID_DEVICE_TIME', delivery_group: 'set_aside', cnic_masked: null }),
        // An older server names no group: the code is shown as before.
        punch(3, { ords_status: 'FAILED_RETRYABLE' }),
      ]),
    })
    render(<AttendanceView {...props} />)
    const heldRow = await screen.findByRole('article', { name: /Hamza Qadir/ })
    expect(within(heldRow).getByLabelText('Status: Held').textContent).toBe('Held')
    expect(within(heldRow).getByText('Held by ADD')).toBeTruthy()
    expect(within(heldRow).queryByText('Confirmation pending')).toBeNull()
    expect(within(heldRow).getByRole('button', { name: 'Send to Oracle' })).toBeTruthy()
    expect(within(heldRow).getByText('Blocked identity')).toBeTruthy()
    const sentRow = screen.getByRole('article', { name: /Person 5,/ })
    expect(within(sentRow).getByLabelText('Status: Sent to Oracle').getAttribute('data-pattern')).toBe('confirmed')
    const asideRow = screen.getByRole('article', { name: /Person 4,/ })
    expect(within(asideRow).getByLabelText('Status: Set aside').getAttribute('data-pattern')).toBe('blocked')
    expect(within(asideRow).getByText('Not sent')).toBeTruthy()
    expect(within(screen.getByRole('article', { name: /Person 3,/ })).getByLabelText('Status: FAILED RETRYABLE')).toBeTruthy()
    expect(list().querySelector('.attendance-event-head')?.textContent).toBe('EmployeeEventMachineCaptureOracle delivery')
  })

  it('keeps the keyboard in the chips when a filter is removed from the empty list', async () => {
    server({ list: (url) => page(url.searchParams.has('q') ? [] : [punch(1)]), count: () => ({ count: 0, capped: false }) })
    window.history.replaceState(null, '', '/attendance?q=nobody&status=sent')
    render(<AttendanceView {...props} />)
    const empty = (await screen.findByText('No punches match these filters')).closest('.empty-state') as HTMLElement
    const remove = within(empty).getByRole('button', { name: /Remove “Search/ })
    remove.focus()
    fireEvent.click(remove)
    await screen.findByRole('article', { name: /Person 1/ })
    // The button went away with the empty list; focus is on the chip that is left, not lost to the page.
    expect(document.activeElement).toBe(within(chipBar()).getByRole('button', { name: 'Remove filter: Status: Sent to Oracle' }))

    fireEvent.click(document.activeElement!)
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Active attendance filters' })).toBeNull())
    // No chip is left: the search box takes the keyboard.
    expect(document.activeElement).toBe(search())
  })

  it('says that a typed search looks only inside the chosen person\'s punches', async () => {
    server({
      list: (url) => page(url.searchParams.has('q') ? [] : [held(12)]),
      count: () => ({ count: 0, capped: false }),
      suggest: () => ({ people: [{ connector_id: 'connector-lahore', device_name: 'ZONE-LAHORE-01', zone_name: 'Lahore', user_id: '259', display_name: 'Hamza Qadir', cnic: null }], devices: [] }),
    })
    render(<AttendanceView {...props} />)
    await screen.findByRole('article', { name: /Hamza Qadir/ })
    type('hamza')
    fireEvent.click(await screen.findByRole('option', { name: /Hamza Qadir/ }))
    await waitFor(() => expect(chipLabels()).toEqual(['Hamza Qadir · user 259 · ZONE-LAHORE-01']))
    // The box is empty again: typing the next name looks like a new search, but the chip still narrows it.
    type('sana')
    const empty = (await screen.findByText('No punches match these filters')).closest('.empty-state') as HTMLElement
    expect(empty.textContent).toContain('The search looks only inside the punches of Hamza Qadir · user 259 · ZONE-LAHORE-01. Remove that chip to search everyone.')
  })
})
