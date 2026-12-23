import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { leaseEndText, useToast } from '../App'
import { PageMemory } from '../pageMemory'
import type { Device, DeviceUser } from '../types'
import { UsersView } from './UsersWorkspace'

const NEXT_ACTION = 'ADD cannot change people on this Hikvision machine yet. Write the name on the machine as Name-1234567890123 (CNIC without dashes), then press Sync from terminal.'

const device: Device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad',
  device_id: '1', display_name: 'ZONE-TEST-01', state: 'ONLINE', connected: true,
  firmware_version: '2.4.5', onboarding_generation: 2, last_onboarded_at: null,
  last_seen_at: '2026-08-12T10:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: {
    id: 1, serial: 'TEST0000001', expected_serial: 'TEST0000001', ip_address: '192.168.1.10',
    model: 'MB20', platform: 'ZLM60', online: true, connection_state: 'ONLINE', consecutive_failures: 0,
    consecutive_successes: 3, flap_count_15m: 0, last_transition_at: null, last_online_at: null,
    offline_since: null, stability_since: null, backoff_until: null, probe_latency_ms: 9,
    certification_state: 'CERTIFIED', certification_observations: 2,
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
    snapshot_complete: true, writes_disabled_reason: null, user_count: 2, attendance_count: 10,
    device_time: null, device_time_sampled_at: null, drift_seconds: 0, last_reconcile_at: null, next_restart_at: null,
  },
}

const user = (overrides: Partial<DeviceUser> = {}): DeviceUser => ({
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Ayesha Khan',
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, observed_at: '2026-08-12T08:00:00Z', machine_name_preview: 'Ayesha-3520212345671',
  current_command_state: null, read_only: false, ...overrides,
})

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const never = () => new Promise<Response>(() => {})
const counts = (overrides: Record<string, number> = {}) => ({
  source: 'CURRENT_COMPLETE_ZKT_SNAPSHOT', total_users: 2, with_cnic: 2, missing_cnic: 0,
  duplicate_groups: 0, duplicate_users: 0, resolved_duplicate_groups: 0,
  unresolved_duplicate_groups: 0, unresolved_duplicate_users: 0, ...overrides,
})
const history = (events = 0) => ({
  totals: { unresolved_events: events, blocked_identity: 0, quarantined_identity_reuse: 0, attributed_to_deleted_users: 0, unassigned_events: 0, actionable_event_groups: 0, candidate_users: 0 },
  rows: [], unassigned_groups: [],
})

type Routes = {
  users?: (params: URLSearchParams) => Response | Promise<Response>
  detail?: () => Response | Promise<Response>
  conflicts?: () => Response | Promise<Response>
  historical?: () => Response | Promise<Response>
  search?: () => Response | Promise<Response>
}
const page = (rows: DeviceUser[], extra: Record<string, unknown> = {}) => answer({ rows, next_cursor: null, identity_integrity: counts(), ...extra })

function stubApi(routes: Routes = {}, shown: Device = device) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname === '/api/v2/people/search') return routes.search?.() ?? answer({ rows: [{ connector_id: 'connector-one', user_id: '1007' }], limit: 20 })
    if (url.pathname === `/api/v1/devices/${shown.connector_id}`) return routes.detail?.() ?? answer(shown)
    if (url.pathname.endsWith('/identity-conflicts')) return routes.conflicts?.() ?? answer({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (url.pathname.endsWith('/historical-identities')) return routes.historical?.() ?? answer(history())
    if (url.pathname.endsWith('/user-deletion-jobs/latest')) return answer({ job: null })
    if (url.pathname.endsWith('/users')) return routes.users?.(url.searchParams) ?? page([user()])
    return answer({ rows: [] })
  })
  vi.stubGlobal('fetch', fetchMock)
  const listRequests = () => fetchMock.mock.calls
    .map(([input]) => new URL(String(input), 'https://add.test'))
    .filter((url) => url.pathname.endsWith('/users'))
  return { fetchMock, listRequests }
}

function Workspace({ devices = [device], id = 'connector-one' }: { devices?: Device[]; id?: string }) {
  const toast = useToast()
  return <>
    <UsersView devices={devices} selectedDeviceId={id} onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />
    {toast.toast && <div data-testid="toast">{toast.toast.text}</div>}
  </>
}

const box = (label: string) => within(screen.getByLabelText('Selected terminal user indicators')).getByText(label).closest('article') as HTMLElement
const selectAll = () => screen.getByLabelText('Select eligible users in this view') as HTMLInputElement
const cnicBox = () => screen.getByLabelText(/Exact CNIC search/) as HTMLInputElement

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('numbers that ADD does not know yet', () => {
  it('shows a dash and “Loading”, never 0 and a green “Resolved”', async () => {
    stubApi({ users: never, conflicts: never, historical: never })
    render(<Workspace />)
    await waitFor(() => expect(screen.getByRole('tab', { name: /Historical backlog\s*–/ })).toBeTruthy())
    expect(screen.getByRole('tab', { name: /Identity review\s*–/ })).toBeTruthy()
    for (const label of ['CNIC complete', 'Identity attention', 'Preserved backlog']) {
      expect(box(label).textContent).toContain('–')
      expect(box(label).className).toContain('metric-neutral')
    }
    expect(box('CNIC complete').textContent).toContain('Not loaded yet')

    fireEvent.click(screen.getByRole('tab', { name: /Historical backlog/ }))
    expect(await screen.findByText('Counting the punches that wait…')).toBeTruthy()
    expect(screen.getByText('Loading')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /Identity review/ }))
    expect(screen.getByText('Loading')).toBeTruthy()
    expect(screen.queryByText('Resolved')).toBeNull()
  })

  it('says “Not loaded” after a failure', async () => {
    const down = () => answer({ detail: 'ADD could not read this.' }, 503)
    stubApi({ conflicts: down, historical: down })
    render(<Workspace />)
    fireEvent.click(screen.getByRole('tab', { name: /Historical backlog/ }))
    expect(await screen.findByText('Not loaded')).toBeTruthy()
    expect(screen.getByText('The number of waiting punches could not be loaded.')).toBeTruthy()
    expect(screen.queryByText('No preserved attendance awaits identity evidence.')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /Identity review/ }))
    expect(screen.getByText('Not loaded')).toBeTruthy()
    expect(screen.queryByText('Resolved')).toBeNull()
    expect(screen.queryByText('No exact-CNIC groups need review.')).toBeNull()
  })

  it('keeps the green “Resolved” for a loaded 0 and names a loaded number', async () => {
    stubApi()
    const first = render(<Workspace />)
    fireEvent.click(screen.getByRole('tab', { name: /Historical backlog/ }))
    expect((await screen.findByText('Resolved')).closest('.status-badge')?.className).toContain('pattern-confirmed')
    expect(box('Preserved backlog').className).toContain('metric-positive')
    first.unmount()

    stubApi({ historical: () => answer(history(1)) })
    render(<Workspace />)
    fireEvent.click(screen.getByRole('tab', { name: /Historical backlog/ }))
    expect(await screen.findByText('1 punch is held until it is clear whose it is.')).toBeTruthy()
    expect(screen.getByText('Punches held')).toBeTruthy()
  })

  it.each([
    ['unsolved doubles', { total_users: 60, with_cnic: 55, missing_cnic: 5, unresolved_duplicate_users: 2 }, '88%', '53 of 60 identities', 'metric-warning'],
    ['one person missing', { total_users: 300, with_cnic: 299, missing_cnic: 1 }, '99%', '299 of 300 identities', 'metric-warning'],
    ['nobody missing', { total_users: 300, with_cnic: 300 }, '100%', '300 of 300 identities', 'metric-positive'],
    ['a machine without people', { total_users: 0, with_cnic: 0 }, '–', '0 of 0 identities', 'metric-neutral'],
  ])('counts only complete people in “CNIC complete”: %s', async (_case, integrity, value, detail, tone) => {
    stubApi({ users: () => page([], { identity_integrity: counts(integrity) }) })
    render(<Workspace />)
    await waitFor(() => expect(box('CNIC complete').textContent).toContain(detail))
    expect(within(box('CNIC complete')).getByText(value)).toBeTruthy()
    expect(box('CNIC complete').className).toContain(tone)
  })
})

describe('a filter that is typed or cannot be loaded', () => {
  it('empties the list when a new filter fails, but keeps it when the same view cannot be refreshed', async () => {
    let failing: 'none' | 'filter' | 'all' = 'none'
    stubApi({ users: (params) => {
      if (failing === 'all' || (failing === 'filter' && params.get('identity') === 'MISSING')) return Promise.reject(new TypeError('Failed to fetch'))
      return page([user()])
    } })
    render(<Workspace />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })

    failing = 'all'
    fireEvent.click(screen.getByRole('button', { name: /Refresh view/ }))
    expect(await screen.findByRole('button', { name: 'Retry directory' })).toBeTruthy()
    expect(screen.getByRole('article', { name: /Ayesha Khan/ })).toBeTruthy()
    expect(selectAll().disabled).toBe(false)

    failing = 'filter'
    fireEvent.change(screen.getByLabelText('Identity completeness'), { target: { value: 'MISSING' } })
    await waitFor(() => expect(screen.queryByRole('article', { name: /Ayesha Khan/ })).toBeNull())
    expect(screen.getByRole('button', { name: 'Retry directory' })).toBeTruthy()
    expect(selectAll().disabled).toBe(true)
  })

  it('only counts while a CNIC is typed; other filters go on and red waits until the box is left', async () => {
    const { listRequests, fetchMock } = stubApi()
    render(<Workspace />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })

    fireEvent.focus(cnicBox())
    fireEvent.change(cnicBox(), { target: { value: '35202' } })
    expect(screen.getByText('5 of 13 digits')).toBeTruthy()
    expect(cnicBox().getAttribute('aria-invalid')).toBe('false')
    expect(selectAll().disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('User role'), { target: { value: '14' } })
    await waitFor(() => expect(listRequests().some((url) => url.searchParams.get('privilege') === '14')).toBe(true))
    expect(screen.queryByRole('button', { name: 'Retry directory' })).toBeNull()
    expect(screen.queryByText(/must contain 13 digits/)).toBeNull()
    expect(screen.queryByText(/Exact CNIC: /)).toBeNull()
    fireEvent.blur(cnicBox())
    expect(cnicBox().getAttribute('aria-invalid')).toBe('true')
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/people/search'))).toBe(false)
  })

  it('keeps a 14th digit and shows it as wrong', async () => {
    const { fetchMock } = stubApi()
    render(<Workspace />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    fireEvent.change(cnicBox(), { target: { value: '35202-1234567-12' } })
    expect(cnicBox().value).toBe('35202123456712')
    expect(screen.getByText('14 of 13 digits')).toBeTruthy()
    expect(selectAll().disabled).toBe(true)
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 350)) })
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/people/search'))).toBe(false)
  })

  it('shows the whole list again when a digit of a complete CNIC is deleted', async () => {
    stubApi({ users: (params) => page(params.get('q') === '1007' ? [user()] : [user(), user({ id: 2, user_key: 'user-two', user_id: '1008', display_name: 'Bilal Ahmed' })]) })
    render(<Workspace />)
    await screen.findByRole('article', { name: /Bilal Ahmed/ })
    fireEvent.change(cnicBox(), { target: { value: '3520212345671' } })
    await waitFor(() => expect(screen.queryByRole('article', { name: /Bilal Ahmed/ })).toBeNull())
    expect(screen.queryByText(/of 13 digits/)).toBeNull()
    await waitFor(() => expect(selectAll().disabled).toBe(false))
    fireEvent.change(cnicBox(), { target: { value: '352021234567' } })
    expect(await screen.findByRole('article', { name: /Bilal Ahmed/ })).toBeTruthy()
  })

  it('says how many people are loaded while more can be loaded', async () => {
    stubApi({ users: () => page([user()], { next_cursor: 10, identity_integrity: counts({ total_users: 700, with_cnic: 700 }) }) })
    const first = render(<Workspace />)
    expect(await screen.findByText(/^0 selected of 1 eligible · up to 500 per deletion job · only 1 of 700 people are loaded$/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('User role'), { target: { value: '0' } })
    expect(await screen.findByText(/ · more people are not loaded yet$/)).toBeTruthy()
    first.unmount()

    stubApi()
    render(<Workspace />)
    expect(await screen.findByText(/^0 selected of 1 eligible · up to 500 per deletion job$/)).toBeTruthy()
  })
})

describe('temporary administrator access', () => {
  const leased = (lease: Partial<NonNullable<Device['active_lease']>>): Device => ({ ...device, active_lease: {
    lease_id: 'lease-one', state: 'ACTIVE', requested_at: '2026-08-12T09:55:00Z', granted_at: null,
    expires_at: null, revoked_at: null, last_error: null, user_id: '1007', user_display_name: 'Ayesha', ...lease,
  } })
  const show = async (shown: Device) => {
    stubApi({}, shown)
    render(<Workspace devices={[shown]} />)
    const banner = (await screen.findByText('TEMPORARY ENROLLMENT ACCESS')).closest('.active-lease-banner') as HTMLElement
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    return banner
  }
  const minutes = (count: number) => new Date(Date.now() + count * 60_000 + (count > 0 ? 5_000 : -5_000)).toISOString()

  it('names the person in the box and in the window, and says when it has not started', async () => {
    const banner = await show(leased({ state: 'GRANTING' }))
    expect(banner.textContent).toContain('Ayesha (User 1007) · Not started yet. Waiting for the terminal to confirm.')
    fireEvent.click(within(banner).getByRole('button', { name: 'Revoke access' }))
    const dialog = screen.getByRole('dialog', { name: 'Revoke enrollment access' })
    expect(dialog.textContent).toContain('Ayesha (User 1007) · Lease state GRANTING · Not started yet.')
    expect(dialog.textContent).not.toContain('Never seen')
  })

  it('prints nothing extra when an older server sends no person', async () => {
    const banner = await show(leased({ user_id: undefined, user_display_name: undefined, expires_at: minutes(8) }))
    expect(banner.querySelectorAll('p')[1].textContent).toMatch(/^Expires in 8 minutes · /)
  })

  it('is no longer green when the time is over', async () => {
    const banner = await show(leased({ expires_at: minutes(-2) }))
    expect(within(banner).getByRole('heading').textContent).toBe('Revoking')
    expect(banner.className).not.toContain('pattern-confirmed')
    expect(banner.textContent).toContain('Time ended 2 minutes ago. Waiting for the terminal to confirm.')
    // The button follows the state the server sent.
    expect((within(banner).getByRole('button', { name: 'Revoke access' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says that the access is still active after a failed revoke', async () => {
    const banner = await show(leased({ state: 'OVERDUE', expires_at: minutes(8) }))
    expect(within(banner).getByRole('heading').textContent).toBe('Still active, the revoke did not work')
    cleanup()
    const ended = await show(leased({ state: 'OVERDUE', expires_at: minutes(-2) }))
    expect(within(ended).getByRole('heading').textContent).toBe('Overdue')
  })

  it.each(['REVOKING', 'OVERDUE'])('does not say “not started” when the access was revoked before the terminal answered: %s', async (state) => {
    const banner = await show(leased({ state }))
    expect(banner.textContent).toContain('Ayesha (User 1007) · Waiting for the terminal to confirm.')
    expect(banner.textContent).not.toContain('Not started yet')
  })

  it('counts the last minutes instead of saying “now”', () => {
    expect(leaseEndText(minutes(3))).toBe('Expires in 3 minutes')
  })
})

describe('the card of the chosen machine', () => {
  const card = () => screen.getByRole('region', { name: 'Selected terminal' })

  it('says that it is loading while a chosen machine has not arrived', async () => {
    let arrive: (value: Response) => void = () => {}
    stubApi({ detail: () => new Promise<Response>((resolve) => { arrive = resolve }), users: never })
    render(<Workspace devices={[]} />)
    expect(await screen.findByRole('heading', { name: 'Loading this terminal…' })).toBeTruthy()
    expect(within(card()).getByRole('button', { name: /Change terminal/ })).toBeTruthy()
    expect(within(card()).getByText('Loading the chosen terminal…')).toBeTruthy()
    expect(screen.queryByText(/Choose a terminal/)).toBeNull()
    await act(async () => { arrive(answer(device)) })
    expect(await within(card()).findByText('ZONE-TEST-01')).toBeTruthy()
    expect(screen.queryByText('Loading this terminal…')).toBeNull()
  })

  it('asks to choose a machine when ADD does not know the chosen one', async () => {
    stubApi({ detail: () => answer({ detail: 'Device not found.' }, 404), users: never })
    render(<Workspace devices={[]} />)
    expect(await screen.findByRole('heading', { name: 'Choose a terminal to manage its users' })).toBeTruthy()
    expect(screen.queryByText('Loading this terminal…')).toBeNull()
  })

  it.each([
    ['the list is newer', '2026-08-12T10:00:00Z', '2026-08-12T10:00:05Z', true],
    ['the full answer is newer', '2026-08-12T10:00:05Z', '2026-08-12T10:00:00Z', false],
  ])('shows the newest status: %s', async (_case, detailAt, listAt, offline) => {
    const full = { ...device, snapshot_at: detailAt }
    stubApi({ detail: () => answer(full) }, full)
    render(<Workspace devices={[{ ...device, state: 'OFFLINE', connected: false, snapshot_at: listAt }]} />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    await waitFor(() => expect(within(card()).getByText(offline ? 'Offline' : 'Online')).toBeTruthy())
    expect((screen.getByRole('button', { name: /Sync from terminal/ }) as HTMLButtonElement).disabled).toBe(offline)
  })

  it('prints the name once when the zone has the same name', async () => {
    const same = { ...device, zone_name: 'ZONE-TEST-01' }
    const backup = { ...device, connector_id: 'connector-two', display_name: 'ZONE-TEST-01-DUP', zone_name: 'ZONE-TEST-01' }
    stubApi({}, same)
    render(<Workspace devices={[same, backup]} />)
    expect(within(card()).getAllByText(/ZONE-TEST-01/)).toHaveLength(1)
    expect(within(card()).getByText('ZONE-TEST-01').title).toBe('ZONE-TEST-01')
    fireEvent.click(within(card()).getByRole('button', { name: /Change terminal/ }))
    const [first, second] = within(screen.getByRole('listbox', { name: 'Authorized terminals' })).getAllByRole('option')
    expect(first.querySelector('small')?.textContent).toBe('TEST0000001')
    expect(second.querySelector('small')?.textContent).toBe('ZONE-TEST-01 · TEST0000001')
  })
})

describe('a Hikvision machine that ADD can only read', () => {
  const hik: Device = { ...device, firmware_family: 'hikvision', zkt: {
    ...device.zkt!, model: null, terminal_binding_state: 'CONFIRMED', certification_state: 'READ_ONLY',
    writes_disabled_reason: 'HIKVISION_WRITE_QUALIFICATION_PENDING',
    capabilities: { read_users: true, user_write: false, create_user: false, delete_user: false, admin_lease: false },
  } }

  it('tells what to do on the machine when a held punch links to a person', async () => {
    window.history.replaceState(null, '', '/users/connector-one?user_id=1007')
    stubApi({ users: () => page([user({ read_only: true, cnic_masked: null, cnic_available: false, identity_complete: false })]) }, hik)
    render(<Workspace devices={[hik]} />)
    expect((await screen.findByTestId('toast')).textContent).toBe(`The CNIC for Ayesha Khan cannot be added right now. ${NEXT_ACTION}`)
    const confirmed = screen.getByRole('region', { name: 'Terminal identity verified' })
    expect(confirmed.textContent).toContain('Serial TEST0000001 is confirmed.')
    expect(screen.queryByText(/repeating serial verification|No further terminal confirmation/)).toBeNull()
  })
})

describe('what Back brings to Users', () => {
  const remembered = (memory: Map<string, unknown>, id = 'connector-one') =>
    <PageMemory.Provider value={memory}><Workspace id={id} devices={[device, { ...device, connector_id: 'connector-two', display_name: 'ZONE-TEST-02' }]} /></PageMemory.Provider>

  it('keeps the search and the filters, also for the first request', async () => {
    const memory = new Map<string, unknown>()
    stubApi()
    const first = render(remembered(memory))
    fireEvent.change(screen.getByLabelText(/Search user name/), { target: { value: 'Dar' } })
    fireEvent.change(cnicBox(), { target: { value: '35202' } })
    fireEvent.change(screen.getByLabelText('Identity completeness'), { target: { value: 'COMPLETE' } })
    first.unmount()

    const { listRequests } = stubApi()
    render(remembered(memory))
    expect((screen.getByLabelText(/Search user name/) as HTMLInputElement).value).toBe('Dar')
    expect(cnicBox().value).toBe('35202')
    await waitFor(() => expect(listRequests().length).toBeGreaterThan(0))
    expect(listRequests()[0].searchParams.get('q')).toBe('Dar')
    expect(listRequests()[0].searchParams.get('identity')).toBe('COMPLETE')
    expect(window.location.href).not.toContain('35202')
  })

  it('starts empty on another machine', async () => {
    stubApi()
    const view = render(remembered(new Map()))
    fireEvent.change(screen.getByLabelText(/Search user name/), { target: { value: 'Dar' } })
    fireEvent.change(cnicBox(), { target: { value: '35202' } })
    fireEvent.change(screen.getByLabelText('User role'), { target: { value: '14' } })
    view.rerender(remembered(new Map(), 'connector-two'))
    await waitFor(() => expect((screen.getByLabelText(/Search user name/) as HTMLInputElement).value).toBe(''))
    expect(cnicBox().value).toBe('')
    expect((screen.getByLabelText('User role') as HTMLSelectElement).value).toBe('ALL')
  })

  it('does not open the person of an Attendance link a second time', async () => {
    window.history.replaceState(null, '', '/users/connector-one?user_id=1007')
    const memory = new Map<string, unknown>()
    stubApi()
    const first = render(remembered(memory))
    expect(await screen.findByRole('heading', { name: 'Edit device user' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.change(screen.getByLabelText(/Search user name/), { target: { value: 'Bilal' } })
    first.unmount()

    stubApi({ users: () => page([user({ user_id: '1008', display_name: 'Bilal Ahmed' })]) })
    render(remembered(memory))
    await screen.findByRole('article', { name: /Bilal Ahmed/ })
    expect((screen.getByLabelText(/Search user name/) as HTMLInputElement).value).toBe('Bilal')
    expect(screen.queryByTestId('toast')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Edit device user' })).toBeNull()
  })
})
