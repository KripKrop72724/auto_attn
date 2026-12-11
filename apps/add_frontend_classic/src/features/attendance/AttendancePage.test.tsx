import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent, Device } from '../../types'
import { AttendanceView } from '../Attendance'
import { holdGroupWords, type HoldListTarget } from '../holdReasons'
import { VIRTUAL_FROM } from './AttendanceList'

// The release panel and the send dialog belong to another part of the app and
// have their own tests. Here they are stand-ins that record what the page
// hands them, so these tests are about the page: filters, list and selection.
type DirectProps = { selected: AttendanceEvent[]; selectedIds?: number[]; selectControl?: ReactNode; clearSelection: () => void }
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
const page = (rows: AttendanceEvent[], next_cursor: number | null = null) => ({ rows, next_cursor })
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

beforeEach(() => {
  handed.direct = null
  handed.synced = null
  window.history.replaceState(null, '', '/attendance')
  scrolled = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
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
  })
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
    expect(chipLabels()).toEqual([`Why held: ${holdGroupWords('DECIDE').title}`])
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
    expect(chipLabels()).toEqual(['Why held: Stopped after approval'])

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
      'Machine: ZONE-KARACHI-01', 'Range: Last 7 days', 'Status: Held', `Why held: ${holdGroupWords('FIX').title}`, 'Punch: Check in',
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
