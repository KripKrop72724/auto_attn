import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AttendanceEvent,
  AttendanceRepairJob,
  Device,
} from '../types'
import { AttendanceView, attendanceTimeBounds, capNewest, FULL_PAGE_REFRESH_MS, LIVE_REFRESH_MS, SEARCH_ROUNDS } from './Attendance'
import { queryClient } from '../data'
import { autoReleaseQueryKey } from './unknownAutoRelease'
import { directSendDecisions, evidenceText } from './DirectOrdsSend'
import { holdWords } from './holdReasons'
import type { DirectOrdsPreviewRow } from '../types'

const device: Device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad',
  device_id: '1', display_name: 'SLICTOWER · 3rd Floor', state: 'ONLINE', connected: true,
  firmware_version: '2.4.5', onboarding_generation: 2, last_onboarded_at: null,
  last_seen_at: '2026-08-12T10:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: {
    id: 1, serial: 'ADZV211860253', expected_serial: 'ADZV211860253', ip_address: '192.168.1.10',
    model: 'MB20', platform: 'ZLM60', online: true, connection_state: 'ONLINE', consecutive_failures: 0,
    consecutive_successes: 3, flap_count_15m: 0, last_transition_at: null, last_online_at: null,
    offline_since: null, stability_since: null, backoff_until: null, probe_latency_ms: 9,
    certification_state: 'CERTIFIED', certification_observations: 2, capabilities: {}, snapshot_complete: true,
    writes_disabled_reason: null, user_count: 2, attendance_count: 10, device_time: null,
    device_time_sampled_at: null, drift_seconds: 0, last_reconcile_at: null, next_restart_at: null,
  },
}

const event = (overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id: 1, event_uid: 'event-one', device_serial: 'ADZV211860253', uid: '7', user_id: '1007',
  display_name: 'Ayesha Khan', cnic_masked: '35202-1234567-1', cnic: '3520212345671', device_event_time: '2026-08-12T08:00:00Z',
  captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z', source: 'LIVE',
  status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 2, ords_status: 'PENDING',
  oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null,
  ...overrides,
})

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

class IntersectionObserverStub {
  static instance: IntersectionObserverStub | null = null
  readonly root = null
  readonly rootMargin = '0px'
  readonly thresholds = [0.7]
  constructor(private callback: IntersectionObserverCallback) { IntersectionObserverStub.instance = this }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return [] }
  emit(isIntersecting: boolean) {
    this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
  }
}

const attendanceProps = {
  devices: [device], revision: 0, realtimeState: 'live' as const, realtimeLastSyncAt: null,
}

// The filter controls, the way a person reaches them.
const machinesDialog = () => {
  if (!screen.queryByRole('dialog', { name: 'Choose machines' })) fireEvent.click(screen.getByRole('button', { name: /^Machines:/ }))
  return screen.getByRole('dialog', { name: 'Choose machines' })
}
const chooseMachine = (name: string) => fireEvent.click(within(machinesDialog()).getByLabelText(name))
const filterPanel = () => {
  if (!screen.queryByRole('dialog', { name: 'Filter attendance' })) fireEvent.click(screen.getByText(/^Filters$/i))
  return screen.getByRole('dialog', { name: 'Filter attendance' })
}
const selectOnScreen = () => fireEvent.click(screen.getByLabelText(/^Select all on screen/))
const isList = (input: unknown) => new URL(String(input), 'https://add.test').pathname === '/api/v1/attendance'
const listUrls = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
  .filter(([input]) => isList(input))
  .map(([input]) => new URL(String(input), 'https://add.test'))

const releaseJob = (
  overrides: Partial<AttendanceRepairJob> = {},
): AttendanceRepairJob => ({
  job_id: '22222222-2222-4222-8222-222222222222',
  connector_id: device.connector_id,
  device_id: device.device_id,
  actor: 'StateHealthAdmin',
  status: 'PREPARING_SOURCE',
  release_state: 'Preparing',
  phase: 'ORACLE_CLASSIFICATION',
  workflow_version: 'EVENT_SELECTION_V2',
  selection_mode: 'EXPLICIT',
  selection_manifest_digest: 'd'.repeat(64),
  release_target_user_id: '1007',
  date_scope: { timezone: 'Asia/Karachi', start_utc: null, end_utc_exclusive: null },
  request_digest: 'a'.repeat(64),
  preview_digest: null,
  preview_expires_at: null,
  source_dependency_job_id: null,
  totals: {
    employees: 1,
    events: 1,
    selected: 1,
    safe: 1,
    ordinary: 1,
    reuse: 0,
    safe_reuse: 0,
    excluded: 0,
    completed_employees: 0,
    completed_events: 0,
    attention_events: 0,
  },
  wait_reason: null,
  error_code: null,
  error_message: null,
  cancellation_requested: false,
  preparation_attempt_count: 0,
  next_attempt_at: null,
  created_at: '2026-08-12T09:00:00Z',
  approved_at: null,
  started_at: null,
  completed_at: null,
  targets: [{
    user_key: '11111111-1111-4111-8111-111111111111',
    display_name: 'Dr Farzana',
    cnic_masked: '35202-1234567-1',
    expected_row_version: 3,
    desired_identity_digest: 'e'.repeat(64),
    status: 'FROZEN',
    event_count: 1,
    completed_event_count: 0,
    attention_event_count: 0,
  }],
  items: [],
  ...overrides,
})

describe('Live attendance workspace', () => {
  beforeEach(() => {
    // The automatic-release panel always shows on this page and has its own
    // tests; a saved "no status" keeps these fetch counts about the ledger.
    queryClient.setQueryData(autoReleaseQueryKey, null)
    window.history.replaceState(null, '', '/attendance')
    IntersectionObserverStub.instance = null
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub)
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    queryClient.clear()
  })

  it('defaults to an all-source live chronology with a loaded-result summary and human labels', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => response({ rows: [event({
      ords_status: 'ACKNOWLEDGED', oracle_confirmed_at: '2026-08-12T08:00:05Z',
      oracle_confirmation_path: 'ADD_EVENT_UID',
    })], next_cursor: null }))
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)

    const row = await screen.findByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(row).getByText('SLICTOWER · 3rd Floor')).toBeTruthy()
    expect(within(row).getByText('Live capture')).toBeTruthy()
    expect(within(row).getByText('Clock correct')).toBeTruthy()
    expect(within(row).getByLabelText('Status: ACKNOWLEDGED')).toBeTruthy()
    const loaded = screen.getByLabelText('Loaded attendance results').textContent
    expect(loaded).toContain('1 on screen')
    expect(loaded).toContain('1 confirmed by Oracle')
    expect(loaded).toContain('0 held or set aside')
    expect(loaded).toContain('0 need a look')
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('source=')

    fireEvent.click(within(row).getByLabelText(/view event details/i))
    expect(within(row).getByText('event-one')).toBeTruthy()
  })

  it('shows retained connector and zone custody without inventing a terminal serial', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows: [event({
      device_serial: null,
      source_connector: {
        connector_id: 'karachi-connector', display_name: 'ZONE-KARACHI-01',
        zone_id: 'ZONE-KARACHI', zone_name: 'Karachi',
      },
      terminal_provenance: {
        state: 'MISSING_TERMINAL_PROVENANCE', serial: null, confidence: 'REVIEW_REQUIRED',
        explanation: 'The saved punch has no verified terminal serial.',
      },
      source: 'DUMP_RECONNECT', ords_status: 'BLOCKED_IDENTITY',
    })], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)

    const row = await screen.findByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(row).getByText('ADD device: ZONE-KARACHI-01')).toBeTruthy()
    expect(within(row).getByText('Zone today: Karachi')).toBeTruthy()
    expect(within(row).queryByText('Zone: Karachi')).toBeNull()
    const warning = within(row).getByText('Machine serial not saved with this punch')
    expect(warning.getAttribute('title')).toBe('The saved punch has no verified terminal serial.')
    expect(warning.classList.contains('attention-copy')).toBe(true)
    expect(within(row).queryByText(device.display_name)).toBeNull()
    expect(within(row).queryByText(device.zkt!.serial!)).toBeNull()
    expect(within(row).getByLabelText('Status: BLOCKED IDENTITY')).toBeTruthy()
  })

  it('offers only active devices in the device filter but still names punches from a spare', async () => {
    const spare: Device = { ...device, connector_id: 'connector-spare', display_name: 'Reserve board', is_spare: true, zkt: { ...device.zkt!, serial: 'SPARE0001' } }
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows: [event({ device_serial: 'SPARE0001' })], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} devices={[spare, device]} />)

    const row = await screen.findByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(row).getByText('Reserve board')).toBeTruthy()
    const machines = machinesDialog()
    expect(within(machines).getByLabelText('SLICTOWER · 3rd Floor')).toBeTruthy()
    expect(within(machines).queryByLabelText(/Reserve board/)).toBeNull()
    // Spares are reserve stock: listed only when asked for.
    fireEvent.click(within(machines).getByLabelText(/Show spare devices \(1\)/))
    expect(within(machines).getByLabelText(/Reserve board/)).toBeTruthy()
  })

  it('keeps the provenance warning when connector custody is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({
      rows: [event({ device_serial: null, source_connector: null })], next_cursor: null,
    })))
    render(<AttendanceView {...attendanceProps} />)

    const row = await screen.findByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(row).getByText('Machine not known')).toBeTruthy()
    expect(within(row).getByText('Machine serial not saved with this punch')).toBeTruthy()
    expect(within(row).queryByText(device.display_name)).toBeNull()
  })

  it('updates delivery state in place and queues unseen events when the reader is away from the top', async () => {
    const first = event()
    const second = event({ id: 2, event_uid: 'event-two', display_name: 'Bilal Ahmed', user_id: '1008', uid: '8', punch: '1' })
    let request = 0
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL) => response({
      rows: request++ === 0 ? [first] : [second, { ...first, ords_status: 'ACKNOWLEDGED', oracle_confirmed_at: '2026-08-12T08:01:00Z' }],
      next_cursor: null,
    })))
    const view = render(<AttendanceView {...attendanceProps} />)
    const ayesha = await screen.findByRole('article', { name: /Ayesha Khan, Check in/i })

    act(() => IntersectionObserverStub.instance?.emit(false))
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)

    expect(await screen.findByRole('button', { name: /1 new event · show newest/i })).toBeTruthy()
    expect(within(ayesha).getByLabelText('Status: ACKNOWLEDGED')).toBeTruthy()
    expect(screen.queryByRole('article', { name: /Bilal Ahmed/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /1 new event · show newest/i }))
    expect(await screen.findByRole('article', { name: /Bilal Ahmed, Check out/i })).toBeTruthy()
    expect(screen.getAllByRole('article', { name: /Ayesha Khan|Bilal Ahmed/i })).toHaveLength(2)
  })

  it('preserves loaded older rows and an exhausted pagination cursor during live reconciliation', async () => {
    const first = event()
    const older = event({ id: 3, event_uid: 'event-old', display_name: 'Older Event', user_id: '900', uid: '9' })
    let newestRequests = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.searchParams.get('cursor') === '10') return response({ rows: [older], next_cursor: null })
      newestRequests += 1
      return response({
        rows: newestRequests === 1 ? [first] : [{ ...first, ords_status: 'ACKNOWLEDGED', oracle_confirmed_at: '2026-08-12T08:01:00Z' }],
        next_cursor: 10,
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })

    fireEvent.click(screen.getByRole('button', { name: /Load older events/i }))
    expect(await screen.findByRole('article', { name: /Older Event/i })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Load older events/i })).toBeNull()

    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    await waitFor(() => expect(screen.getByLabelText('Status: ACKNOWLEDGED')).toBeTruthy())
    expect(screen.getByRole('article', { name: /Older Event/i })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Load older events/i })).toBeNull()
  })

  it('performs no revision fetch while paused and reconciles immediately on resume', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => response({ rows: [event()], next_cursor: null }))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    await new Promise((resolve) => window.setTimeout(resolve, 350))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Updates paused')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(screen.getByText('Realtime connected')).toBeTruthy()
  })

  it('searches a complete CNIC only, keeps it out of the page address, and never applies a backwards range', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => response({ rows: [event()], next_cursor: null }))
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    const search = screen.getByRole('combobox', { name: /Search by name/ })

    // A CNIC still being typed is not searched: the list stays live and no chip claims a filter.
    fireEvent.change(search, { target: { value: '35202-12' } })
    expect(await screen.findByText(/A CNIC has 13 digits/)).toBeTruthy()
    await new Promise((resolve) => window.setTimeout(resolve, 350))
    expect(listUrls(fetchMock)).toHaveLength(1)
    expect(screen.queryByLabelText('Active attendance filters')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.change(search, { target: { value: '35202-1234567-1' } })
    await waitFor(() => expect(listUrls(fetchMock).at(-1)?.searchParams.get('cnic')).toBe('3520212345671'))
    expect(listUrls(fetchMock).at(-1)?.searchParams.has('q')).toBe(false)
    // The filter chip names the CNIC the way it is shown everywhere else.
    expect(screen.getByLabelText('Active attendance filters').textContent).toContain('CNIC 35202-1234567-1')
    expect(window.location.search).toBe('')

    fireEvent.click(within(filterPanel()).getByLabelText('Full history'))
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
    fireEvent.change(screen.getByLabelText('From (PKT)'), { target: { value: '2026-08-12T10:00' } })
    fireEvent.change(screen.getByLabelText('To (PKT)'), { target: { value: '2026-08-12T11:00' } })
    await waitFor(() => expect(listUrls(fetchMock).at(-1)?.searchParams.get('to_time')).toBe('2026-08-12T06:01:00.000Z'))
    const sent = listUrls(fetchMock).at(-1)!
    expect(sent.searchParams.get('cnic')).toBe('3520212345671')
    expect(sent.searchParams.get('source')).toBe('FULL_HISTORY')
    expect(sent.searchParams.get('from_time')).toBe('2026-08-12T05:00:00.000Z')
    // The chosen To minute is included whole: the bound is the next minute, exclusive.
    expect(sent.searchParams.get('to_exclusive')).toBe('true')
    expect(window.location.search).toContain('range=custom')
    expect(window.location.search).not.toMatch(/cnic|3520212345671/i)

    // A From later than the To is explained beside the fields and never sent.
    const before = listUrls(fetchMock).length
    fireEvent.change(screen.getByLabelText('From (PKT)'), { target: { value: '2026-08-12T12:00' } })
    expect((await screen.findByRole('alert')).textContent).toMatch(/from time must be earlier/i)
    await new Promise((resolve) => window.setTimeout(resolve, 350))
    expect(listUrls(fetchMock)).toHaveLength(before)
    expect(screen.getByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
  })

  it('combines status groups, technical statuses and identity choices, and removes each from its chip', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => response({
      rows: [event()], next_cursor: null,
      status_options: ['BLOCKED_IDENTITY', 'FAILED_RETRYABLE', 'ACKED', 'CNIC_NOT_LINKED'],
    }))
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    const panel = filterPanel()
    fireEvent.click(within(panel).getByLabelText('Held'))
    fireEvent.click(within(panel).getByText(/^Technical status/))
    fireEvent.click(within(panel).getByLabelText('Blocked identity'))
    fireEvent.click(within(panel).getByLabelText('Failed retryable'))
    fireEvent.click(within(panel).getByLabelText('CNIC on synced user'))
    fireEvent.click(within(panel).getByLabelText('CNIC not linked'))
    await waitFor(() => {
      const sent = listUrls(fetchMock).at(-1)!
      expect(sent.searchParams.getAll('delivery_group')).toEqual(['not_matched'])
      expect(sent.searchParams.getAll('ords_status')).toEqual(['BLOCKED_IDENTITY', 'FAILED_RETRYABLE'])
      expect(sent.searchParams.getAll('identity')).toEqual(['synced', 'not_linked'])
    })
    // "CNIC not linked" is an identity choice, never a delivery code.
    expect(within(panel).getAllByLabelText('CNIC not linked')).toHaveLength(1)
    expect(screen.getByText('Filters').textContent).toContain('5')
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Technical status: Blocked identity' }))
    await waitFor(() => expect(listUrls(fetchMock).at(-1)?.searchParams.getAll('ords_status')).toEqual(['FAILED_RETRYABLE']))
    fireEvent.click(within(screen.getByLabelText('Active attendance filters')).getByRole('button', { name: 'Clear all' }))
    await waitFor(() => expect([...listUrls(fetchMock).at(-1)!.searchParams.keys()]).toEqual(['limit']))
    expect(screen.queryByLabelText('Active attendance filters')).toBeNull()
  })

  it('changes rows per load without reloading the list or losing the selection', async () => {
    const second = event({ id: 2, event_uid: 'event-two', user_id: '1008', display_name: 'Bilal Ahmed' })
    const older = event({ id: 0, event_uid: 'event-old', user_id: '900', display_name: 'Older Event' })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.searchParams.get('cursor') === '1') return response({ rows: [older], next_cursor: null })
      return response({ rows: [second, event()], next_cursor: 1 })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Bilal Ahmed/i })
    selectOnScreen()
    expect(screen.getByRole('button', { name: 'Send 2 punches' })).toBeTruthy()

    // Fewer rows per load: nothing is read again.
    fireEvent.change(screen.getByLabelText('Rows per load'), { target: { value: '50' } })
    await new Promise((resolve) => window.setTimeout(resolve, 50))
    expect(listUrls(fetchMock)).toHaveLength(1)
    // More rows per load: the list is filled from where it ends, and stays as it is above.
    fireEvent.change(screen.getByLabelText('Rows per load'), { target: { value: '250' } })
    expect(await screen.findByRole('article', { name: /Older Event/i })).toBeTruthy()
    expect(listUrls(fetchMock)).toHaveLength(2)
    expect(listUrls(fetchMock)[1].searchParams.get('cursor')).toBe('1')
    expect(listUrls(fetchMock)[1].searchParams.get('limit')).toBe('248')
    expect(screen.getByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Send 2 punches' })).toBeTruthy()
  })

  it('lets an administrator select a held punch when the synced user has a CNIC', async () => {
    const held = event({
      cnic_masked: null, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null },
    })
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows: [held], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    const row = await screen.findByRole('article', { name: /Ayesha Khan/i })
    // An older dashboard does not say which CNIC that is: the line stays as it was.
    expect(within(row).getByText('User 1007 · CNIC on synced user')).toBeTruthy()
    expect(within(row).queryByLabelText('Status: CNIC NOT LINKED')).toBeNull()
    fireEvent.click(within(row).getByRole('button', { name: 'Send to Oracle' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toMatch(/compares the CNIC the terminal held for this user ID at punch time/i)
    expect(dialog.textContent).toMatch(/does not prove who owned the terminal user ID/i)
  })

  it('lists unknown identities with a synced CNIC, shows the server-side automatic release and releases a selection without a reason or password', async () => {
    queryClient.removeQueries({ queryKey: autoReleaseQueryKey })
    const unknown = (id: number) => event({
      id, event_uid: `unknown-${id}`, display_name: null, cnic_masked: null, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, punch_time_cnic: 'NONE', cnic_choice_required: true },
    })
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      const url = String(path)
      if (url === '/api/v2/attendance-direct-ords/unknown-synced') {
        return response({ count: 3, devices: [{ connector_id: device.connector_id, display_name: device.display_name, zone_id: 'ZONE-ONE', count: 3 }], event_ids: [], truncated: false })
      }
      if (url === '/api/v2/unknown-identity-auto-release') {
        return response({
          allowed: true, enabled: true, active: true, changed_by: null, changed_at: null, reason: null, drain_active: false,
          backlog: { count: 3, counted_at: '2026-08-12T10:00:00Z', remaining_estimate: 3 },
          progress: { ready: 0, waiting_oracle: 0, in_flight: 0, confirmed_total: 0, confirmed_last_hour: 0, skipped_total: 0, skipped_window_hours: 24, skipped_by_reason: [], needs_review: 0 },
          rate_per_min: 0, eta_minutes: null, batch_size: 50, min_interval_seconds: 5, in_flight_limit: 1500, backpressure: false,
          server_time: '2026-08-12T10:00:30Z',
        })
      }
      if (url === '/api/v2/attendance-direct-ords/quick-release' && init?.method === 'POST') {
        const ids = JSON.parse(String(init.body)).event_ids as number[]
        return response({ job_id: 'quick-one', selected: ids.length, ready: ids.length - 1, skipped: 1, not_matching: 0, skipped_by_reason: { CNIC_CONFLICT: 1 } }, 202)
      }
      return response({ rows: url.includes('unknown_synced_cnic=true') ? [unknown(12), unknown(11), unknown(10)] : [event()], next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    // Releasing all of them is server-side now: the switch and its progress
    // show without the heavy filter (they read the worker's saved counts).
    const control = await screen.findByRole('switch', { name: /Automatic release/i })
    expect(control.getAttribute('aria-checked')).toBe('true')
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes('unknown-synced'))).toBe(false)
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes('unknown_synced_cnic=true'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /Held · CNIC on synced user/i }))
    expect(screen.queryByRole('button', { name: /Release all \d/ })).toBeNull()
    await waitFor(() => expect(fetchMock.mock.calls.some(([path]) => String(path).includes('unknown_synced_cnic=true'))).toBe(true))
    const rows = await screen.findAllByRole('article', { name: /Unknown identity/i })
    expect(rows).toHaveLength(3)
    expect(screen.getByText(/SLICTOWER · 3rd Floor: 3/)).toBeTruthy()
    expect(fetchMock.mock.calls.some(([path]) => String(path) === '/api/v2/attendance-direct-ords/quick-release')).toBe(false)

    fireEvent.click(within(rows[0]).getByRole('checkbox'))
    fireEvent.click(within(rows[1]).getByRole('checkbox'))
    fireEvent.click(await screen.findByRole('button', { name: 'Release 2 punches selected' }))
    expect(await screen.findByText(/queued for Oracle/i)).toBeTruthy()
    const post = fetchMock.mock.calls.find(([path, init]) => String(path) === '/api/v2/attendance-direct-ords/quick-release' && init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body))
    expect(body.event_ids).toEqual([12, 11])
    expect(body.idempotency_key).toMatch(/^quick-release/)
    expect(Object.keys(body).sort()).toEqual(['event_ids', 'idempotency_key'])
    expect(screen.getByText(/1 punch · Another person or CNIC shows on this user ID/)).toBeTruthy()
    expect(screen.queryByLabelText(/Administrator password/i)).toBeNull()
  })

  it('retries a busy one-click release of a selection with the same key', async () => {
    const unknown = event({
      id: 21, event_uid: 'unknown-21', display_name: null, cnic_masked: null, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, punch_time_cnic: 'NONE', cnic_choice_required: true },
    })
    let attempts = 0
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      const url = String(path)
      if (url === '/api/v2/attendance-direct-ords/unknown-synced') {
        return response({ count: 1, devices: [], event_ids: [21], truncated: false })
      }
      if (url === '/api/v2/attendance-direct-ords/quick-release' && init?.method === 'POST') {
        attempts += 1
        if (attempts === 1) return response({ detail: { code: 'ADD_BUSY', message: 'ADD is busy delivering earlier punches. Retrying shortly.' } }, 503)
        return response({ job_id: 'quick-busy', selected: 1, ready: 1, skipped: 0, not_matching: 0, skipped_by_reason: {} }, 202)
      }
      return response({ rows: [unknown], next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    fireEvent.click(await screen.findByRole('button', { name: /Held · CNIC on synced user/i }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([path]) => String(path).includes('unknown_synced_cnic=true'))).toBe(true))
    const [row] = await screen.findAllByRole('article', { name: /Unknown identity/i })
    fireEvent.click(within(row).getByRole('checkbox'))
    fireEvent.click(await screen.findByRole('button', { name: 'Release 1 punch selected' }))
    expect(await screen.findByText(/queued for Oracle/i, undefined, { timeout: 8000 })).toBeTruthy()
    const posts = fetchMock.mock.calls.filter(([path, init]) => String(path) === '/api/v2/attendance-direct-ords/quick-release' && init?.method === 'POST')
    expect(posts).toHaveLength(2)
    const keys = posts.map(([, init]) => JSON.parse(String(init?.body)).idempotency_key)
    expect(keys[0]).toBe(keys[1])
    expect(screen.queryByText(/Stopped:/)).toBeNull()
  }, 15000)

  it('says on each held row why it is held and what to do, in the shared plain words', async () => {
    const invalid = event({
      ords_status: 'BLOCKED_IDENTITY', clock_quality: 'INVALID',
      direct_ords_identity: { eligible: false, cnic_source: 'SAVED_PUNCH', exclusion: 'CLOCK_INVALID', punch_time_cnic: null, cnic_choice_required: false },
    })
    const changed = event({
      id: 2, event_uid: 'changed-cnic', display_name: 'Toheed', user_id: '3980', cnic_masked: null,
      ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, punch_time_cnic: 'DIFFERS', cnic_choice_required: true },
    })
    // The automatic release's own reason wins over the send check's.
    const skipped = event({
      id: 3, event_uid: 'skipped', display_name: 'Nadia Hussain', user_id: '512', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, punch_time_cnic: 'NONE', cnic_choice_required: true },
      auto_release: { status: 'SKIPPED', code: 'CNIC_CONFLICT', group: 'HR', at: '2026-08-12T09:00:00Z' },
    })
    const noCnic = event({
      id: 4, event_uid: 'no-cnic', display_name: 'Imran Sheikh', user_id: '77', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY',
      source_connector: { connector_id: 'connector one/2', display_name: 'ZONE-KARACHI-01', zone_id: 'ZONE-KARACHI', zone_name: 'Karachi' },
      device_serial: null,
      direct_ords_identity: { eligible: false, cnic_source: null, exclusion: 'CNIC_MISSING' },
    })
    const sent = event({
      id: 5, event_uid: 'sent', display_name: 'Sana Tariq', user_id: '9', ords_status: 'ACKED', oracle_confirmed_at: '2026-08-12T08:01:00Z',
      direct_ords_identity: { eligible: false, cnic_source: 'SAVED_PUNCH', exclusion: 'ALREADY_CONFIRMED' },
    })
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows: [invalid, changed, skipped, noCnic, sent], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    const invalidRow = await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect(within(invalidRow).getByText(holdWords('CLOCK_INVALID').why)).toBeTruthy()
    expect(within(invalidRow).getByText(holdWords('CLOCK_INVALID').todo)).toBeTruthy()
    expect(within(invalidRow).getByRole('checkbox').hasAttribute('disabled')).toBe(true)
    expect(within(invalidRow).queryByRole('button', { name: 'Send to Oracle' })).toBeNull()
    expect(within(invalidRow).queryByRole('link', { name: 'Open this person in Users' })).toBeNull()

    const changedRow = screen.getByRole('article', { name: /Toheed/i })
    expect(within(changedRow).getByText(/CNIC on this user ID changed since this punch/)).toBeTruthy()
    expect(within(changedRow).getByText(/choose which CNIC to send/)).toBeTruthy()
    expect(within(changedRow).getByRole('button', { name: 'Send to Oracle' })).toBeTruthy()

    const skippedRow = screen.getByRole('article', { name: /Nadia Hussain/i })
    expect(within(skippedRow).getByText(holdWords('CNIC_CONFLICT').why)).toBeTruthy()
    expect(within(skippedRow).queryByText(holdWords('CNIC_CHOICE_REQUIRED').why)).toBeNull()

    // A person to fix in Users gets the way there: the machine and the user ID, nothing else.
    const fixRow = screen.getByRole('article', { name: /Imran Sheikh/i })
    expect(within(fixRow).getByText(holdWords('CNIC_MISSING').why)).toBeTruthy()
    expect(within(fixRow).getByRole('link', { name: 'Open this person in Users' }).getAttribute('href')).toBe('/users/connector%20one%2F2?user_id=77')

    // A punch Oracle has is not held: it carries no such line.
    expect(screen.getByRole('article', { name: /Sana Tariq/i }).textContent).not.toMatch(/Why held/)
  })

  it('names the person from the server, says when the name is from the machine list, and always shows the user ID', async () => {
    const rows = [
      event({ id: 1, event_uid: 'machine-name', display_name: null, cnic_masked: null, cnic: null, user_id: '259', ords_status: 'BLOCKED_IDENTITY', person_name: 'Hamza Qadir', person_name_source: 'MACHINE_USER', identity_link: 'SYNCED', direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, current_cnic: '35202-1234609-2' } }),
      event({ id: 2, event_uid: 'saved-name', display_name: 'Ayesha Khan', person_name: 'Ayesha Khan', person_name_source: 'PUNCH', identity_link: 'SAVED' }),
      // The server's linkage decides the line even when the older hint is missing.
      event({ id: 3, event_uid: 'not-linked', display_name: null, cnic_masked: null, cnic: null, user_id: '300', person_name: null, person_name_source: null, identity_link: 'NOT_LINKED', direct_ords_identity: null }),
    ]
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows, next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    const machine = await screen.findByRole('article', { name: /Hamza Qadir, Check in/i })
    expect(within(machine).getByText('from the machine user list')).toBeTruthy()
    expect(machine.textContent).toContain('User 259 · CNIC 35202-1234609-2 on synced user')
    const saved = screen.getByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(saved).queryByText('from the machine user list')).toBeNull()
    expect(within(saved).getByText('35202-1234567-1')).toBeTruthy()
    expect(saved.textContent).toContain('User 1007')
    const unknown = screen.getByRole('article', { name: /Unknown identity, Check in/i })
    expect(within(unknown).getByText('User 300 · CNIC not linked to punch')).toBeTruthy()
    expect(within(unknown).getByLabelText('Status: CNIC NOT LINKED')).toBeTruthy()
  })

  it('lets a punch whose earlier approval stopped be ticked and sent again', async () => {
    const approval: NonNullable<AttendanceEvent['force_release']> = {
      run_id: 'stopped-run', policy: 'manual-direct-ords-v1', administrator: 'StateHealthAdmin',
      approved_at: '2026-08-12T09:00:00Z', reason: 'First try', audit_id: 21, snapshot_id: null, sync_command_id: null,
      needs_attention: true,
    }
    const hint = { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null }
    const rows = [
      // Stopped, and ADD holds the punch again: a new approval replaces the stopped one.
      event({ id: 1, event_uid: 'stopped-held', display_name: 'Stopped Held', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', force_release: approval, direct_ords_identity: hint }),
      // Stopped while it may still be on its way: left alone.
      event({ id: 2, event_uid: 'stopped-pending', display_name: 'Stopped Pending', cnic_masked: null, ords_status: 'PENDING', force_release: approval, direct_ords_identity: hint }),
      // An approval that is running normally is never replaced from here.
      event({ id: 3, event_uid: 'running', display_name: 'Running Approval', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', force_release: { ...approval, needs_attention: false }, direct_ords_identity: hint }),
    ]
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows, next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    const held = await screen.findByRole('article', { name: /Stopped Held/i })
    expect(within(held).getByRole('checkbox').hasAttribute('disabled')).toBe(false)
    expect(within(held).getByRole('button', { name: 'Send to Oracle' })).toBeTruthy()
    for (const name of [/Stopped Pending/i, /Running Approval/i]) {
      const row = screen.getByRole('article', { name })
      expect(within(row).getByRole('checkbox').hasAttribute('disabled')).toBe(true)
      expect(within(row).queryByRole('button', { name: 'Send to Oracle' })).toBeNull()
    }
    expect(screen.getByLabelText('Select all on screen (1)')).toBeTruthy()
  })

  it('asks which CNIC to send, defaults to the punch-time CNIC and confirms imminent automatic releases', async () => {
    const rows = [
      event({ id: 11, event_uid: 'refused', display_name: 'Dr Farzana', user_id: '48384' }),
      event({ id: 12, event_uid: 'toheed-9', display_name: 'Toheed', user_id: '3980', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null, punch_time_cnic: 'DIFFERS' as const, cnic_choice_required: true } }),
      event({ id: 13, event_uid: 'saleem', display_name: 'A.Saleem', user_id: '04048', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, punch_time_cnic: 'NONE', cnic_choice_required: true } }),
      event({ id: 14, event_uid: 'auto-soon', display_name: 'Bilal', user_id: '1008', ords_status: 'BLOCKED_IDENTITY' }),
    ]
    const check = (overrides: Record<string, unknown>) => ({
      event_id: 0, user_id: '1', display_name: 'Someone', device_event_time: '2026-10-09T04:00:00Z',
      exclusion: null, exclusion_reason: null, cnic_source: 'SAVED_PUNCH', punch_time_cnic: null,
      punch_time_cnic_masked: null, punch_time_display_name: null, current_cnic_masked: '35202-1234609-2',
      uid_matches_current: true, cnic_choice_required: false, cnic_choices: [], default_cnic_choice: null,
      auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED',
      ...overrides,
    })
    const preview = { rows: [
      check({ event_id: 11, user_id: '48384', display_name: 'Dr Farzana', exclusion: 'TIME_IMPOSSIBLE', exclusion_reason: 'The punch time is impossible. It is never sent to Oracle.' }),
      check({ event_id: 12, user_id: '3980', display_name: 'Toheed', cnic_source: null, punch_time_cnic: 'DIFFERS', punch_time_cnic_masked: '35202-1234609-0', cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'], default_cnic_choice: 'PUNCH_TIME', decision_kind: 'CHOOSE_CNIC', decision_group: 'choose|0f3a', evidence_digest: '1'.repeat(64) }),
      check({ event_id: 13, user_id: '04048', display_name: 'A.Saleem', cnic_source: null, punch_time_cnic: 'NONE', record_position: 'NO_RECORDS', cnic_choice_required: true, cnic_choices: ['CURRENT'], decision_kind: 'CONFIRM_TODAY', decision_group: 'today|5be1', evidence_digest: '2'.repeat(64) }),
      check({ event_id: 14, user_id: '1008', display_name: 'Bilal', auto_release_at_next_snapshot: true, database_guard: 'ACCEPTED' }),
    ], missing_event_ids: [], counts: { selected: 4, refused: 1, cnic_choice_required: 2, auto_release_soon: 1 } }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === '/api/v2/attendance-direct-ords/preview') return response(preview)
      if (path === '/api/v2/attendance-direct-ords' && init?.method === 'POST') return response({
        job_id: 'checked-run', status: 'RUNNING', created_at: '2026-10-21T09:00:00Z', actor: 'operator',
        selected: 4, ready: 2, waiting: 0, confirmed: 0, skipped: 2, attention: 0,
      }, 202)
      if (path.includes('/api/v2/attendance-direct-ords')) return response({ rows: [], next_cursor: null })
      return response({ rows, next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Toheed/i })
    selectOnScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Send 4 punches' }))
    const dialog = screen.getByRole('dialog')
    expect((screen.getByRole('button', { name: 'Approve and send 4 punches' }) as HTMLButtonElement).disabled).toBe(true)
    const refused = await within(dialog).findByRole('region', { name: 'Punches that cannot be sent' })
    expect(refused.textContent).toMatch(/Impossible punch time.*Dr Farzana/)
    const changed = within(dialog).getByRole('region', { name: 'CNIC changed since the punch' })
    const punchTime = within(changed).getByLabelText(/CNIC at punch time 35202-1234609-0/) as HTMLInputElement
    const today = within(changed).getByLabelText(/Today's CNIC 35202-1234609-2/) as HTMLInputElement
    expect(punchTime.checked).toBe(true)
    expect(today.checked).toBe(false)
    expect(dialog.textContent).toMatch(/1 punch will be sent · 3 punches will be skipped/)
    fireEvent.change(screen.getByLabelText('Reason for sending'), { target: { value: 'HR confirmed identities' } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })

    const submitted = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Approve and send 3 punches' }))
      await waitFor(() => expect(fetchMock.mock.calls.some(([path, init]) => String(path) === '/api/v2/attendance-direct-ords' && init?.method === 'POST')).toBe(true))
      const call = fetchMock.mock.calls.find(([path, init]) => String(path) === '/api/v2/attendance-direct-ords' && init?.method === 'POST')
      return JSON.parse(String(call?.[1]?.body))
    }
    fireEvent.click(within(dialog).getByLabelText(/Use today's CNIC 35202-1234609-2 for A\.Saleem · user 04048 · 1 punch/))
    fireEvent.click(within(dialog).getByLabelText(/Send 1 punch now anyway/))
    fireEvent.click(today)
    const body = await submitted()
    expect(body.event_ids).toEqual([11, 12, 13, 14])
    // Each choice echoes the evidence the dialog showed.
    expect(body.cnic_choices).toEqual([
      { event_id: 12, choice: 'CURRENT', evidence_digest: '1'.repeat(64), held_by_other_confirmed: false },
      { event_id: 13, choice: 'CURRENT', evidence_digest: '2'.repeat(64), held_by_other_confirmed: false },
    ])
    expect(body.send_now_event_ids).toEqual([14])
  })

  it('sends the punch-time CNIC by default and leaves unconfirmed punches for ADD to skip', async () => {
    const rows = [event({ id: 12, event_uid: 'toheed-9', display_name: 'Toheed', user_id: '3980', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null, punch_time_cnic: 'DIFFERS' as const, cnic_choice_required: true } })]
    const preview = { rows: [{
      event_id: 12, user_id: '3980', display_name: 'Toheed', device_event_time: '2026-10-09T04:00:00Z',
      exclusion: null, exclusion_reason: null, cnic_source: null, punch_time_cnic: 'DIFFERS',
      punch_time_cnic_masked: '35202-1234609-0', punch_time_display_name: 'Toheed', current_cnic_masked: '35202-1234609-2',
      uid_matches_current: true, cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'], default_cnic_choice: 'PUNCH_TIME',
      auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED',
      evidence_digest: '1'.repeat(64),
    }], missing_event_ids: [], counts: { selected: 1, refused: 0, cnic_choice_required: 1, auto_release_soon: 0 } }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === '/api/v2/attendance-direct-ords/preview') return response(preview)
      if (path === '/api/v2/attendance-direct-ords' && init?.method === 'POST') return response({
        job_id: 'punch-time-run', status: 'RUNNING', created_at: '2026-10-21T09:00:00Z', actor: 'operator',
        selected: 1, ready: 1, waiting: 0, confirmed: 0, skipped: 0, attention: 0,
      }, 202)
      if (path.includes('/api/v2/attendance-direct-ords')) return response({ rows: [], next_cursor: null })
      return response({ rows, next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    const row = await screen.findByRole('article', { name: /Toheed/i })
    fireEvent.click(within(row).getByRole('button', { name: 'Send to Oracle' }))
    const approve = screen.getByRole('button', { name: 'Approve and send 1 punch' }) as HTMLButtonElement
    await screen.findByRole('region', { name: 'CNIC changed since the punch' })
    fireEvent.change(screen.getByLabelText('Reason for sending'), { target: { value: 'Punch-time identity' } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })
    expect(approve.disabled).toBe(false)
    fireEvent.click(approve)
    await screen.findByText('Preparing delivery')
    const call = fetchMock.mock.calls.find(([path, init]) => String(path) === '/api/v2/attendance-direct-ords' && init?.method === 'POST')
    const body = JSON.parse(String(call?.[1]?.body))
    expect(body.cnic_choices).toEqual([{ event_id: 12, choice: 'PUNCH_TIME', evidence_digest: '1'.repeat(64), held_by_other_confirmed: false }])
    expect(body.send_now_event_ids).toEqual([])
  })

  const previewRow = (overrides: Partial<DirectOrdsPreviewRow>): DirectOrdsPreviewRow => ({
    event_id: 0, zkt_device_id: 1, device_serial: 'KHI-3FL', user_id: '1', display_name: 'Someone',
    device_event_time: '2026-10-09T04:00:00Z', exclusion: null, exclusion_reason: null, cnic_source: null,
    punch_time_cnic: null, punch_time_cnic_masked: null, punch_time_display_name: null, other_cnics_masked: [],
    evidence_signals: [], current_cnic_masked: '35202-1234609-2', uid_matches_current: true,
    identity_conflict_code: null, punch_time_cnic_held_by_other: false, cnic_choice_required: false,
    cnic_choices: [], default_cnic_choice: null, decision_kind: null, decision_group: null,
    auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED',
    replaces_stopped_approval: false, evidence_digest: 'e'.repeat(64), ...overrides,
  })

  it('decides per group of identical evidence and never decides a punch unseen', () => {
    const toheed = Array.from({ length: 60 }, (_, index) => previewRow({
      event_id: 100 + index, user_id: '3980', display_name: 'Toheed', punch_time_cnic: 'DIFFERS',
      punch_time_cnic_masked: '35202-1234609-0', cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'],
      default_cnic_choice: 'PUNCH_TIME', decision_kind: 'CHOOSE_CNIC', decision_group: 'choose|1|3980|aaaa|0',
    }))
    const colleague = previewRow({
      event_id: 200, user_id: '4001', punch_time_cnic: 'DIFFERS', punch_time_cnic_masked: '35202-1234111-1',
      punch_time_cnic_held_by_other: true, cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'],
      default_cnic_choice: null, decision_kind: 'CHOOSE_CNIC', decision_group: 'choose|1|4001|bbbb|1',
    })
    const saleem = [301, 302].map((event_id) => previewRow({
      event_id, user_id: '04048', punch_time_cnic: 'NONE', cnic_choice_required: true, cnic_choices: ['CURRENT'],
      decision_kind: 'CONFIRM_TODAY', decision_group: 'today|1|04048',
    }))
    const gap = previewRow({
      event_id: 400, user_id: '3980', punch_time_cnic: 'CHANGED_NEAR_PUNCH', cnic_choice_required: true,
      cnic_choices: ['CURRENT'], other_cnics_masked: ['35202-1234609-0'], evidence_signals: ['CNIC_CHANGED_NEAR_PUNCH'],
      decision_kind: 'CONFIRM_TODAY', decision_group: 'row|400',
    })
    const conflict = previewRow({ event_id: 500, punch_time_cnic: 'CONFLICT', exclusion: 'CNIC_CONFLICT', exclusion_reason: 'Another CNIC.' })
    const rows = [...toheed, colleague, ...saleem, gap, conflict]
    let result = directSendDecisions(rows, {}, {}, false)
    expect(result.choose.map((group) => group.rows.length)).toEqual([60, 1])
    expect(result.confirm.map((group) => group.key)).toEqual(['today|1|04048', 'row|400'])
    expect(result.cnicChoices).toHaveLength(60)
    expect(result.cnicChoices.every((item) => item.choice === 'PUNCH_TIME')).toBe(true)
    expect(result.skipped).toBe(5)  // the colleague's punch, A.Saleem's two, the gap and the conflict
    result = directSendDecisions(rows, { 'choose|1|4001|bbbb|1': 'CURRENT' }, { 'today|1|04048': true }, false)
    expect(result.cnicChoices.filter((item) => item.choice === 'CURRENT').map((item) => item.event_id)).toEqual([200, 301, 302])
    expect(result.skipped).toBe(2)
  })

  it('shows refused identities with the other CNIC and asks before using a CNIC another user holds', async () => {
    // The ledger's hints were loaded earlier; the dialog's checks are current.
    const hint = { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null, punch_time_cnic: 'NONE' as const, cnic_choice_required: true }
    const rows = [
      event({ id: 21, event_uid: 'conflict', display_name: 'Babar', user_id: '100', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: hint }),
      event({ id: 22, event_uid: 'colleague', display_name: 'Toheed', user_id: '3980', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: hint }),
      event({ id: 23, event_uid: 'gap', display_name: 'Toheed', user_id: '3980', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: hint }),
    ]
    const preview = { rows: [
      previewRow({ event_id: 21, user_id: '100', display_name: 'Babar', punch_time_cnic: 'CONFLICT', exclusion: 'CNIC_CONFLICT', exclusion_reason: "ADD's records show another CNIC or another person for this terminal user ID at punch time.", other_cnics_masked: ['35202-1234777-1'], evidence_signals: ['OTHER_UID_RECORD'] }),
      previewRow({ event_id: 22, user_id: '3980', display_name: 'Toheed', punch_time_cnic: 'DIFFERS', punch_time_cnic_masked: '35202-1234609-0', punch_time_cnic_held_by_other: true, evidence_signals: ['PUNCH_TIME_CNIC_HELD_BY_OTHER'], cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'], default_cnic_choice: null, decision_kind: 'CHOOSE_CNIC', decision_group: 'choose|1|3980|aaaa|1' }),
      previewRow({ event_id: 23, user_id: '3980', display_name: 'Toheed', punch_time_cnic: 'CHANGED_NEAR_PUNCH', other_cnics_masked: ['35202-1234609-0'], evidence_signals: ['CNIC_CHANGED_NEAR_PUNCH'], record_before_ended_at: '2026-09-25T09:00:00Z', record_after_started_at: '2026-10-19T08:01:00Z', cnic_choice_required: true, cnic_choices: ['CURRENT'], decision_kind: 'CONFIRM_TODAY', decision_group: 'row|23' }),
    ], missing_event_ids: [], counts: { selected: 3, refused: 1, cnic_choice_required: 2, auto_release_soon: 0 } }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === '/api/v2/attendance-direct-ords/preview') return response(preview)
      if (path === '/api/v2/attendance-direct-ords' && init?.method === 'POST') return response({
        job_id: 'conflict-run', status: 'RUNNING', created_at: '2026-10-21T09:00:00Z', actor: 'operator',
        selected: 3, ready: 1, waiting: 0, confirmed: 0, skipped: 2, attention: 0,
      }, 202)
      if (path.includes('/api/v2/attendance-direct-ords')) return response({ rows: [], next_cursor: null })
      return response({ rows, next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Babar/i })
    selectOnScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Send 3 punches' }))
    const dialog = screen.getByRole('dialog')
    const refused = await within(dialog).findByRole('region', { name: 'Punches that cannot be sent' })
    expect(refused.textContent).toMatch(/another CNIC or another person.*Babar.*35202-1234777-1/)
    const changed = within(dialog).getByRole('region', { name: 'CNIC changed since the punch' })
    expect(changed.textContent).toMatch(/Another active terminal user has the punch-time CNIC today/)
    expect((within(changed).getByLabelText(/CNIC at punch time/) as HTMLInputElement).checked).toBe(false)
    expect((within(changed).getByLabelText(/Today's CNIC/) as HTMLInputElement).checked).toBe(false)
    const confirm = within(dialog).getByRole('region', { name: "Confirm today's CNIC" })
    // The old record ended weeks before the punch: only today's CNIC is offered, with both edges shown.
    expect(confirm.textContent).toMatch(/CNIC changed around it \(the old CNIC's record ended .+; today's CNIC was first recorded .+\)\. Only a record within 30 minutes of the punch is offered\..*other CNIC on record: 35202-1234609-0/)
    expect(dialog.textContent).not.toMatch(/nearest/i)
    expect(dialog.textContent).toMatch(/0 punches will be sent · 3 punches will be skipped/)
    fireEvent.click(within(changed).getByLabelText(/CNIC at punch time/))
    fireEvent.change(screen.getByLabelText('Reason for sending'), { target: { value: 'HR confirmed Toheed punched' } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve and send 1 punch' }))
    await screen.findByText('Preparing delivery')
    const call = fetchMock.mock.calls.find(([path, init]) => String(path) === '/api/v2/attendance-direct-ords' && init?.method === 'POST')
    const body = JSON.parse(String(call?.[1]?.body))
    // Choosing the punch-time CNIC another user holds is the explicit confirmation ADD requires.
    expect(body.cnic_choices).toEqual([{ event_id: 22, choice: 'PUNCH_TIME', evidence_digest: 'e'.repeat(64), held_by_other_confirmed: true }])
  })

  it('asks per punch, with nothing preselected, when the records around a punch disagree', () => {
    const gap = previewRow({
      event_id: 600, user_id: '3980', display_name: 'Toheed', punch_time_cnic: 'CHANGED_NEAR_PUNCH',
      punch_time_cnic_masked: '35202-1234609-0', punch_time_cnic_basis: 'RECORD_BEFORE_PUNCH', record_position: 'BETWEEN_RECORDS',
      cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'], default_cnic_choice: null,
      decision_kind: 'CHOOSE_CNIC', decision_group: 'row|600', evidence_digest: '6'.repeat(64),
    })
    let result = directSendDecisions([gap], {}, {}, false)
    expect(result.choose).toHaveLength(1)
    expect(result.cnicChoices).toEqual([])
    expect(result.skipped).toBe(1)
    result = directSendDecisions([gap], { 'row|600': 'PUNCH_TIME' }, {}, false)
    expect(result.cnicChoices).toEqual([{ event_id: 600, choice: 'PUNCH_TIME', evidence_digest: '6'.repeat(64), held_by_other_confirmed: false }])
  })

  it('labels a CNIC change around a punch by when each record ended and started, with nothing selected', async () => {
    const hint = { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null, punch_time_cnic: 'CHANGED_NEAR_PUNCH' as const, cnic_choice_required: true }
    const rows = [event({ id: 41, event_uid: 'edited', display_name: 'Toheed', user_id: '3980', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: hint })]
    const preview = { rows: [previewRow({
      event_id: 41, user_id: '3980', display_name: 'Toheed', device_event_time: '2026-10-19T08:00:00Z',
      punch_time_cnic: 'CHANGED_NEAR_PUNCH', punch_time_cnic_masked: '35202-1234609-0', punch_time_cnic_basis: 'RECORD_BEFORE_PUNCH',
      record_position: 'BETWEEN_RECORDS', record_before_ended_at: '2026-10-19T07:57:00Z', record_after_started_at: '2026-10-19T08:10:00Z',
      current_cnic_masked: '35202-1234609-2', cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'], default_cnic_choice: null,
      decision_kind: 'CHOOSE_CNIC', decision_group: 'row|41',
    })], missing_event_ids: [], counts: { selected: 1, refused: 0, cnic_choice_required: 1, auto_release_soon: 0 } }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path === '/api/v2/attendance-direct-ords/preview') return response(preview)
      if (path.includes('/api/v2/attendance-direct-ords')) return response({ rows: [], next_cursor: null })
      return response({ rows, next_cursor: null })
    }))
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Toheed/i })
    selectOnScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 punch' }))
    const changed = await within(screen.getByRole('dialog')).findByRole('region', { name: 'CNIC changed since the punch' })
    const old = within(changed).getByLabelText(/CNIC on today's terminal user record until/) as HTMLInputElement
    const today = within(changed).getByLabelText(/Today's CNIC 35202-1234609-2 \(recorded from /) as HTMLInputElement
    expect(old.checked).toBe(false)
    expect(today.checked).toBe(false)
    expect(changed.textContent).toMatch(/the old CNIC's record ended .+; today's CNIC was first recorded .+, punch /)
    expect(changed.textContent).not.toMatch(/nearest/i)
  })

  it('never sends a choice without the evidence it was made on', () => {
    const old = previewRow({
      event_id: 700, user_id: '04048', punch_time_cnic: 'NONE', cnic_choice_required: true, cnic_choices: ['CURRENT'],
      decision_kind: 'CONFIRM_TODAY', decision_group: 'today|aa', evidence_digest: null,
    })
    const result = directSendDecisions([old], {}, { 'today|aa': true }, false)
    expect(result.cnicChoices).toEqual([])
    expect(result.skipped).toBe(1)
  })

  it('explains punches older than ADD\'s first record and confirms them apart', async () => {
    const hint = { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null, punch_time_cnic: 'NONE' as const, cnic_choice_required: true }
    const rows = [
      event({ id: 31, event_uid: 'early', display_name: 'A.Saleem', user_id: '04048', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: hint }),
      event({ id: 32, event_uid: 'named', display_name: 'A.Saleem', user_id: '04048', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: hint }),
    ]
    const preview = { rows: [
      previewRow({ event_id: 31, user_id: '04048', display_name: 'A.Saleem', punch_time_cnic: 'NONE', record_position: 'BEFORE_FIRST_RECORD', first_observed_at: '2026-10-21T06:00:00Z', evidence_signals: ['PUNCH_BEFORE_FIRST_OBSERVATION'], cnic_choice_required: true, cnic_choices: ['CURRENT'], decision_kind: 'CONFIRM_TODAY', decision_group: 'today|early' }),
      previewRow({ event_id: 32, user_id: '04048', display_name: 'A.Saleem', punch_time_cnic: 'NONE', record_position: 'BETWEEN_RECORDS', evidence_signals: ['NAME_DIFFERS'], punch_display_name: 'Someone Else', cnic_choice_required: true, cnic_choices: ['CURRENT'], decision_kind: 'CONFIRM_TODAY', decision_group: 'row|32' }),
    ], missing_event_ids: [], counts: { selected: 2, refused: 0, cnic_choice_required: 2, auto_release_soon: 0 } }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path === '/api/v2/attendance-direct-ords/preview') return response(preview)
      if (path.includes('/api/v2/attendance-direct-ords')) return response({ rows: [], next_cursor: null })
      return response({ rows, next_cursor: null })
    }))
    render(<AttendanceView {...attendanceProps} />)
    await screen.findAllByRole('article', { name: /A\.Saleem/i })
    selectOnScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 punches' }))
    const confirm = await within(screen.getByRole('dialog')).findByRole('region', { name: "Confirm today's CNIC" })
    expect(within(confirm).getAllByRole('checkbox')).toHaveLength(3)
    expect(confirm.textContent).toMatch(/older than ADD's first record of this user ID/)
    expect(confirm.textContent).toMatch(/Name saved with the punch: Someone Else \(not today's name\)/)
  })

  it('keeps a punch without a usable current user CNIC out of manual selection', async () => {
    const held = event({
      cnic_masked: null, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: false, cnic_source: null, exclusion: 'CNIC_MISSING' },
    })
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows: [held], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    const row = await screen.findByRole('article', { name: /Ayesha Khan/i })
    const delivery = row.querySelector('[data-label="Oracle delivery"]') as HTMLElement
    expect(within(delivery).getByLabelText('Status: BLOCKED IDENTITY')).toBeTruthy()
    expect(within(delivery).getByLabelText('Status: CNIC NOT LINKED').getAttribute('data-pattern')).toBe('blocked')
    expect(within(delivery).getByText('CNIC not linked')).toBeTruthy()
    expect(within(row).queryByRole('button', { name: 'Send to Oracle' })).toBeNull()
    expect(within(row).getByRole('checkbox').hasAttribute('disabled')).toBe(true)
  })

  it('uses server CNIC linkage for delivery pills and filters by it as an identity choice', async () => {
    const missing = event({
      display_name: 'Unlinked Employee', user_id: '14', cnic_masked: null,
      cnic_not_linked: true, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: false, cnic_source: null, exclusion: 'CNIC_MISSING' },
    })
    const synced = event({
      id: 2, event_uid: 'synced-user', display_name: 'Synced Employee', user_id: '11',
      cnic_masked: null, cnic_not_linked: false, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null },
    })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://add.test')
      const identity = url.searchParams.getAll('identity')
      return response({
        rows: identity.length === 1 && identity[0] === 'not_linked' ? [missing] : [missing, synced],
        next_cursor: null,
        status_options: ['ACKED', 'BLOCKED_IDENTITY', 'CNIC_NOT_LINKED'],
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    const missingRow = await screen.findByRole('article', { name: /Unlinked Employee/i })
    const syncedRow = screen.getByRole('article', { name: /Synced Employee/i })
    expect(within(missingRow).getByLabelText('Status: CNIC NOT LINKED')).toBeTruthy()
    expect(within(syncedRow).queryByLabelText('Status: CNIC NOT LINKED')).toBeNull()

    const panel = filterPanel()
    fireEvent.click(within(panel).getByLabelText('CNIC not linked'))
    await waitFor(() => {
      expect(listUrls(fetchMock).at(-1)?.searchParams.getAll('identity')).toEqual(['not_linked'])
      expect(screen.queryByRole('article', { name: /Synced Employee/i })).toBeNull()
    })
    expect(screen.getByRole('article', { name: /Unlinked Employee/i })).toBeTruthy()
    // With a technical status as well, a punch must fit both: the two narrow each other.
    fireEvent.click(within(panel).getByLabelText('Blocked identity'))
    await waitFor(() => {
      const sent = listUrls(fetchMock).at(-1)!
      expect(sent.searchParams.getAll('identity')).toEqual(['not_linked'])
      expect(sent.searchParams.getAll('ords_status')).toEqual(['BLOCKED_IDENTITY'])
    })
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Identity: CNIC not linked' }))
    await waitFor(() => {
      const sent = listUrls(fetchMock).at(-1)!
      expect(sent.searchParams.has('identity')).toBe(false)
      expect(sent.searchParams.getAll('ords_status')).toEqual(['BLOCKED_IDENTITY'])
      expect(screen.getByRole('article', { name: /Synced Employee/i })).toBeTruthy()
    })
  })

  it('names the synced user\'s CNIC in full on a punch that has no CNIC of its own', async () => {
    const synced = (id: number, current_cnic: string | null | undefined, user_id: string) => event({
      id, event_uid: `synced-${id}`, user_id, display_name: null, cnic_masked: null, cnic: null, ords_status: 'BLOCKED_IDENTITY',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, current_cnic },
    })
    const rows = [
      synced(1, '90000-1234567-1', '259'),
      // 13 plain digits are shown the same way.
      synced(2, '9000012345671', '260'),
      // No CNIC named (null, or a dashboard that does not send the field): the line without a number.
      synced(3, null, '261'),
      synced(4, undefined, '262'),
      // A CNIC saved with the punch is the one shown; the synced user's is not added to it.
      event({ id: 5, event_uid: 'saved-5', user_id: '263', direct_ords_identity: { eligible: true, cnic_source: 'SAVED_PUNCH', exclusion: null, current_cnic: '90000-1234567-1' } }),
      // No synced user at all: today's CNIC is not offered as this punch's.
      event({ id: 6, event_uid: 'unlinked-6', user_id: '264', display_name: null, cnic_masked: null, cnic: null, direct_ords_identity: { eligible: false, cnic_source: null, exclusion: 'UNKNOWN_USER', current_cnic: null } }),
    ]
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows, next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    await screen.findAllByRole('article', { name: /Unknown identity, Check in/i })
    expect(document.body.textContent).toContain('User 259 · CNIC 90000-1234567-1 on synced user')
    expect(document.body.textContent).toContain('User 260 · CNIC 90000-1234567-1 on synced user')
    expect(screen.getByText('User 261 · CNIC on synced user')).toBeTruthy()
    expect(screen.getByText('User 262 · CNIC on synced user')).toBeTruthy()
    const saved = screen.getByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(saved).getByText('35202-1234567-1')).toBeTruthy()
    expect(saved.textContent).not.toContain('90000-1234567-1')
    expect(screen.getByText('User 264 · CNIC not linked to punch')).toBeTruthy()
    // Nothing on the page is starred.
    expect(document.body.textContent).not.toContain('*')
  })

  it('shows the CNIC saved with a punch in full, whether it came dashed or as 13 digits', async () => {
    const rows = [
      event({ id: 1, event_uid: 'dashed', display_name: 'Dashed Employee', cnic_masked: '90000-1234567-1', cnic: '9000012345671' }),
      event({ id: 2, event_uid: 'plain', display_name: 'Plain Employee', cnic_masked: '9000012345682' }),
      // An older dashboard still sends stars: they are shown as they came.
      event({ id: 3, event_uid: 'starred', display_name: 'Starred Employee', cnic_masked: '*****-****254-1' }),
    ]
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows, next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    expect(within(await screen.findByRole('article', { name: /Dashed Employee/i })).getByText('90000-1234567-1')).toBeTruthy()
    expect(within(screen.getByRole('article', { name: /Plain Employee/i })).getByText('90000-1234568-2')).toBeTruthy()
    expect(within(screen.getByRole('article', { name: /Starred Employee/i })).getByText('*****-****254-1')).toBeTruthy()
  })

  it('names other CNICs on record in full, and keeps the word for one that cannot be read', () => {
    const base = { evidence_signals: [], identity_conflict_code: null, punch_display_name: null } as unknown as DirectOrdsPreviewRow
    expect(evidenceText({ ...base, other_cnics_masked: ['90000-1234567-1', '9000012345682', 'unreadable'] }))
      .toBe('other CNIC on record: 90000-1234567-1, 90000-1234568-2, unreadable')
    // An older dashboard still sends stars: they are passed on as they came.
    expect(evidenceText({ ...base, other_cnics_masked: ['*****-****254-1'] })).toBe('other CNIC on record: *****-****254-1')
    expect(evidenceText({ ...base, other_cnics_masked: [] })).toBe('')
  })

  it('shows audited approved identity for an unnamed punch without inventing identity for unapproved punches', async () => {
    const approvedIdentity = { display_name: 'Approved Employee', cnic_masked: '35202-1234123-1' }
    const approval: NonNullable<AttendanceEvent['force_release']> = {
      run_id: 'approved-send', policy: 'manual-direct-ords-v1', administrator: 'StateHealthAdmin',
      approved_at: '2026-08-12T09:00:00Z', reason: 'Identified this punch', audit_id: 17,
      snapshot_id: null, sync_command_id: null, approved_identity: approvedIdentity,
    }
    const approved = event({
      display_name: null, cnic_masked: null, cnic_not_linked: false, force_release: approval,
      ords_status: 'ACKED', oracle_confirmed_at: '2026-08-12T09:01:00Z',
    })
    const unapproved = event({
      id: 2, event_uid: 'unapproved-punch', display_name: null, cnic_masked: null,
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null },
    })
    const captured = event({ id: 3, event_uid: 'captured-identity', force_release: approval })
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows: [approved, unapproved, captured], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    const approvedRow = await screen.findByRole('article', { name: /Approved Employee, Check in/i })
    expect(within(approvedRow).getByText(approvedIdentity.cnic_masked)).toBeTruthy()
    expect(within(approvedRow).queryByLabelText('Status: CNIC NOT LINKED')).toBeNull()
    expect(within(approvedRow).getByLabelText('Status: ACKED')).toBeTruthy()
    const unknownRow = screen.getByRole('article', { name: /Unknown identity, Check in/i })
    expect(within(unknownRow).getByText('User 1007 · CNIC on synced user')).toBeTruthy()
    expect(within(unknownRow).queryByText('Approved Employee')).toBeNull()
    const capturedRow = screen.getByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(capturedRow).getByText('35202-1234567-1')).toBeTruthy()
    expect(within(capturedRow).queryByText(approvedIdentity.cnic_masked)).toBeNull()
    expect(screen.getByLabelText('Loaded attendance results').textContent).toContain('1 needs a look')
    fireEvent.click(within(approvedRow).getByRole('button', { name: /Forced attendance/i }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Administrator Oracle send')).toBeTruthy()
    expect(within(dialog).getByText('Audit 17')).toBeTruthy()
    expect(approved.display_name).toBeNull()
    expect(approved.cnic_masked).toBeNull()
  })

  it.each([true, false, undefined])('keeps server CNIC linkage classification authoritative after approval (%s)', async (cnicNotLinked) => {
    const approved = event({
      display_name: null, cnic_masked: null, cnic_not_linked: cnicNotLinked,
      ords_status: 'ACKED', oracle_confirmed_at: '2026-08-12T09:01:00Z',
      force_release: {
        run_id: 'approved-send', policy: 'manual-direct-ords-v1', administrator: 'StateHealthAdmin',
        approved_at: '2026-08-12T09:00:00Z', reason: 'Identified this punch', audit_id: 17,
        snapshot_id: null, sync_command_id: null,
        approved_identity: { display_name: 'Approved employee', cnic_masked: '35202-1234123-1' },
      },
    })
    vi.stubGlobal('fetch', vi.fn(async () => response({ rows: [approved], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    const row = await screen.findByRole('article', { name: /Approved employee, Check in/i })
    expect(within(row).getByText('35202-1234123-1')).toBeTruthy()
    const missingCnicBadge = within(row).queryByLabelText('Status: CNIC NOT LINKED')
    if (cnicNotLinked) expect(missingCnicBadge).toBeTruthy()
    else expect(missingCnicBadge).toBeNull()
  })

  it('saves one administrator approval for a multi-punch Oracle send and shows durable progress', async () => {
    const second = event({ id: 2, event_uid: 'event-two', user_id: '1008', display_name: 'Bilal Ahmed' })
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === '/api/v2/attendance-direct-ords' && init?.method === 'POST') return response({
        job_id: 'saved-direct-run', status: 'RUNNING', created_at: '2026-08-12T09:00:00Z', actor: 'operator',
        selected: 2, ready: 2, waiting: 0, confirmed: 0, skipped: 0, attention: 0,
      }, 202)
      if (path === '/api/v2/attendance-direct-ords') return response({ rows: [] })
      if (path.includes('/api/v2/attendance-direct-ords/')) return response({ rows: [], next_cursor: null })
      return response({ rows: [event(), second], next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Bilal Ahmed/i })
    selectOnScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Send 2 punches' }))
    expect(screen.getByRole('dialog').textContent).toMatch(/older damaged punch IDs are checked against records already in Oracle/i)
    fireEvent.change(screen.getByLabelText('Reason for sending'), { target: { value: 'Verified by administrator' } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })
    // Approval waits until ADD has returned its read-only punch checks.
    const approve = screen.getByRole('button', { name: 'Approve and send 2 punches' }) as HTMLButtonElement
    await waitFor(() => expect(approve.disabled).toBe(false))
    fireEvent.click(approve)
    await screen.findByText('Preparing delivery')
    const call = fetchMock.mock.calls.find(([path, init]) => String(path) === '/api/v2/attendance-direct-ords' && init?.method === 'POST')
    const body = JSON.parse(String(call?.[1]?.body))
    expect(body.event_ids).toEqual([1, 2])
    expect(body.password).toBe('test-password')
    expect(body.reason).toBe('Verified by administrator')
    expect(body.idempotency_key).toMatch(/^direct-ords:/)
    expect(window.location.search).toContain('direct_run=saved-direct-run')
  })

  it('rechecks a saved damaged-ID run without offering another Oracle insert', async () => {
    window.history.replaceState(null, '', '/attendance?direct_run=saved-direct-run')
    const finished = {
      job_id: 'saved-direct-run', status: 'COMPLETED_WITH_REVIEW', created_at: '2026-08-12T09:00:00Z',
      actor: 'operator', selected: 5, ready: 0, waiting: 0, confirmed: 0, skipped: 0,
      attention: 5, legacy_recheckable: 5,
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path.endsWith('/saved-direct-run/recheck') && init?.method === 'POST') {
        return response({ ...finished, status: 'WAITING_ORACLE', waiting: 5, attention: 0, legacy_recheckable: 0 }, 202)
      }
      if (path.endsWith('/saved-direct-run')) return response(finished)
      if (path.includes('/saved-direct-run/items')) return response({ rows: [], next_cursor: null })
      return response({ rows: [event()], next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Check 5 punches already in Oracle' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toMatch(/will not insert another Oracle punch/i)
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Check Oracle records' }))
    await screen.findByText('Waiting for Oracle')
    const call = fetchMock.mock.calls.find(([path, init]) => String(path).endsWith('/saved-direct-run/recheck') && init?.method === 'POST')
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ password: 'test-password' })
  })

  it('keeps the original hold visible beside the downstream-verified release state', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({
      rows: [event({
        ords_status: 'BLOCKED_IDENTITY',
        release_state: 'RELEASED',
        release_state_label: 'Released · Oracle verified',
        effective_identity_confirmed_at: '2026-08-12T08:05:00Z',
        effective_identity_downstream_confirmed_at: '2026-08-12T08:06:00Z',
        latest_release_job_id: '22222222-2222-4222-8222-222222222222',
      })],
      next_cursor: null,
    })))
    render(<AttendanceView {...attendanceProps} />)

    const row = await screen.findByRole('article', { name: /Ayesha Khan, Check in/i })
    expect(within(row).getByLabelText('Status: BLOCKED IDENTITY')).toBeTruthy()
    expect(within(row).getByText('Released · Oracle verified')).toBeTruthy()
    expect(within(row).getByText(/Oracle and downstream verified/i)).toBeTruthy()
    fireEvent.click(within(row).getByLabelText(/view event details/i))
    expect(within(row).getAllByText(/blocked identity/i).length).toBeGreaterThan(1)
    expect(within(row).getByText(/job 22222222/i)).toBeTruthy()
  })

  it('describes completed release-history punches as verified rather than unsafe', async () => {
    const completed = releaseJob({
      status: 'COMPLETED',
      release_state: 'Released',
      phase: 'CERTIFIED',
      started_at: '2026-08-12T09:01:00Z',
      completed_at: '2026-08-12T09:02:00Z',
      totals: {
        employees: 1,
        events: 1,
        selected: 1,
        safe: 1,
        ordinary: 1,
        reuse: 0,
        safe_reuse: 0,
        excluded: 0,
        completed_employees: 1,
        completed_events: 1,
        attention_events: 0,
      },
      items: [{
        event_uid: 'release-event-one',
        user_key: '11111111-1111-4111-8111-111111111111',
        event_time: '2026-08-12T08:00:00Z',
        punch: '0',
        capture_source: 'FULL_HISTORY',
        source_ords_status: 'BLOCKED_IDENTITY',
        risk_class: 'ORDINARY_BLOCKED',
        selection_origin: 'EXPLICIT',
        state: 'COMPLETE',
        oracle_classification: 'MISSING',
        outcome: 'INSERTED_DOWNSTREAM_VERIFIED',
        attempt_count: 1,
        oracle_attempt_count: 1,
        downstream_attempt_count: 1,
        next_attempt_at: null,
        error_code: null,
        error_message: null,
        operation_id: '33333333-3333-4333-8333-333333333333',
        oracle_receipt_id: '33333333-3333-4333-8333-333333333333',
        downstream_status: 'VERIFIED',
        downstream_verified_at: '2026-08-12T09:02:00Z',
      }],
    })
    window.history.replaceState(
      null,
      '',
      `/attendance?view=release-history&release_job=${completed.job_id}`,
    )
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.pathname === `/api/v2/attendance-releases/${completed.job_id}`)
        return response(completed)
      if (url.pathname === '/api/v2/attendance-releases')
        return response({
          preview_enabled: true,
          execution_enabled: true,
          rows: [completed],
          next_cursor: null,
          totals: { all: 1, active: 0, attention: 0 },
          worker: {},
        })
      throw new Error(`Unexpected request ${url.pathname}`)
    }))

    render(<AttendanceView {...attendanceProps} />)

    expect(await screen.findByText('Oracle content and downstream attendance are verified.')).toBeTruthy()
    expect(screen.queryByText('This punch cannot be released safely.')).toBeNull()
  })

  it('supports keyboard navigation across all three Attendance views and URL restoration', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.pathname === '/api/v1/attendance')
        return response({ rows: [], next_cursor: null })
      if (['/api/v2/attendance-force-releases', '/api/v2/attendance-recovery/checks'].includes(url.pathname)) return response({ enabled: true, rows: [], next_cursor: null })
      if (url.pathname === '/api/v2/attendance-releases')
        return response({
          preview_enabled: true,
          execution_enabled: true,
          rows: [],
          next_cursor: null,
          totals: { all: 0, active: 0, attention: 0 },
          worker: {},
        })
      throw new Error(`Unexpected request ${url.pathname}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)

    const allTab = screen.getByRole('tab', { name: /All events/i })
    const reviewTab = screen.getByRole('tab', { name: /Needs review/i })
    const historyTab = screen.getByRole('tab', { name: /Release history/i })
    expect(allTab.getAttribute('aria-selected')).toBe('true')

    fireEvent.keyDown(allTab, { key: 'ArrowRight' })
    expect(reviewTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(reviewTab)
    expect(window.location.search).toBe('?view=needs-review')
    expect(await screen.findByRole('heading', { name: 'Force release attendance' })).toBeTruthy()

    fireEvent.keyDown(reviewTab, { key: 'End' })
    expect(historyTab.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(historyTab)
    expect(window.location.search).toBe('?view=release-history')
    expect(await screen.findByRole('heading', { name: 'Previous repair history' })).toBeTruthy()

    window.history.replaceState(null, '', '/attendance?view=needs-review')
    window.dispatchEvent(new PopStateEvent('popstate'))
    await waitFor(() => expect(reviewTab.getAttribute('aria-selected')).toBe('true'))
  })

  it('opens the manual workflow instead of the retired release controls', async () => {
    window.history.replaceState(null, '', '/attendance?view=needs-review')
    vi.stubGlobal('fetch', vi.fn(async () => response({ enabled: true, rows: [], next_cursor: null })))
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('heading', { name: 'Force release attendance' })
    expect(screen.queryByRole('button', { name: /Prepare.*punches|Start repair/ })).toBeNull()
    expect((screen.getByRole('button', { name: 'Sync and check' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('Live attendance feed under realtime load', () => {
  const zonePunch = event({ id: 5, event_uid: 'zone-5', display_name: 'Zone Person', user_id: '2001', uid: '21' })
  const isFeed = (input: RequestInfo | URL) => new URL(String(input), 'https://add.test').pathname === '/api/v1/attendance'
  const feedUrls = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls
    .filter(([input]) => isFeed(input as RequestInfo))
    .map(([input]) => new URL(String(input), 'https://add.test'))
  const other = () => Promise.resolve(response({ rows: [], next_cursor: null }))
  const list = () => screen.getByLabelText('Live attendance events')

  beforeEach(() => {
    queryClient.setQueryData(autoReleaseQueryKey, null)
    window.history.replaceState(null, '', '/attendance')
    IntersectionObserverStub.instance = null
    vi.stubGlobal('IntersectionObserver', IntersectionObserverStub)
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    queryClient.clear()
  })

  it('finishes a device filter load when a live event arrives mid-load, never mixes in the old rows, then reads once more', async () => {
    let releaseDevice: ((value: Response) => void) | null = null
    const latePunch = event({ id: 6, event_uid: 'zone-6', display_name: 'Late Zone Person', user_id: '2002', uid: '22' })
    let filtered = 0
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!isFeed(input)) return other()
      const url = new URL(String(input), 'https://add.test')
      if (url.searchParams.get('device_id')) {
        filtered += 1
        if (filtered === 1) return new Promise<Response>((resolve) => { releaseDevice = resolve })
        // The punch saved after the server read the first page.
        return Promise.resolve(response({ rows: [latePunch, zonePunch], next_cursor: null }))
      }
      return Promise.resolve(response({ rows: [event()], next_cursor: null }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })

    chooseMachine(device.display_name)
    await waitFor(() => expect(releaseDevice).not.toBeNull())
    const before = feedUrls(fetchMock).length
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    view.rerender(<AttendanceView {...attendanceProps} revision={2} />)
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 50)) })
    // No refresh cancels the filter load while it is in flight.
    expect(feedUrls(fetchMock)).toHaveLength(before)

    await act(async () => { releaseDevice!(response({ rows: [zonePunch], next_cursor: null })) })
    expect(await screen.findByRole('article', { name: /^Zone Person/i })).toBeTruthy()
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()
    // The skipped live events are not lost: exactly one follow-up read of the filtered list.
    // It still respects the throttle window, so it can take up to one window.
    expect(await screen.findByRole('article', { name: /Late Zone Person/i }, { timeout: LIVE_REFRESH_MS + 2000 })).toBeTruthy()
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 50)) })
    expect(feedUrls(fetchMock)).toHaveLength(before + 1)
    expect(feedUrls(fetchMock).at(-1)?.searchParams.get('device_id')).toBe(device.connector_id)
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()
    expect(list().getAttribute('aria-busy')).toBe('false')
    expect(screen.queryByRole('status', { name: 'Loading live attendance' })).toBeNull()
  })

  it('ignores a live refresh answer that arrives after the filter changed', async () => {
    let releaseRefresh: ((value: Response) => void) | null = null
    let unfiltered = 0
    const stranger = event({ id: 9, event_uid: 'other-9', display_name: 'Other Device Person', user_id: '3001' })
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!isFeed(input)) return other()
      const url = new URL(String(input), 'https://add.test')
      if (url.searchParams.get('device_id')) return Promise.resolve(response({ rows: [zonePunch], next_cursor: null }))
      unfiltered += 1
      if (unfiltered === 2) return new Promise<Response>((resolve) => { releaseRefresh = resolve })
      return Promise.resolve(response({ rows: [event()], next_cursor: null }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    await waitFor(() => expect(releaseRefresh).not.toBeNull())

    chooseMachine(device.display_name)
    await screen.findByRole('article', { name: /Zone Person/i })
    await act(async () => { releaseRefresh!(response({ rows: [stranger, event()], next_cursor: null })) })
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 20)) })
    expect(screen.queryByRole('article', { name: /Other Device Person/i })).toBeNull()
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()
    expect(screen.getByRole('article', { name: /Zone Person/i })).toBeTruthy()
  })

  it('reads at most once per throttle window during a burst and still picks up the last event', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const fetchMock = vi.fn((input: RequestInfo | URL) => isFeed(input)
      ? Promise.resolve(response({ rows: [event()], next_cursor: null }))
      : other())
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect(feedUrls(fetchMock)).toHaveLength(1)

    for (let revision = 1; revision <= 10; revision += 1) {
      view.rerender(<AttendanceView {...attendanceProps} revision={revision} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    }
    // One leading refresh for ten events, and it skips the phone-notification summary.
    expect(feedUrls(fetchMock)).toHaveLength(2)
    expect(feedUrls(fetchMock)[1].searchParams.get('notify_summary')).toBe('false')
    expect(feedUrls(fetchMock)[0].searchParams.get('notify_summary')).toBeNull()

    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    await waitFor(() => expect(feedUrls(fetchMock)).toHaveLength(3))
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(feedUrls(fetchMock)).toHaveLength(3)
    // Refresh stays usable during a burst.
    expect((screen.getByRole('button', { name: /Refresh/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('still loads filter changes while paused, keeps the list on a page-size change, and resumes without mixing queries', async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!isFeed(input)) return other()
      const url = new URL(String(input), 'https://add.test')
      return Promise.resolve(response({ rows: url.searchParams.get('device_id') ? [zonePunch] : [event()], next_cursor: null }))
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))

    chooseMachine(device.display_name)
    expect(await screen.findByRole('article', { name: /Zone Person/i })).toBeTruthy()
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()

    // Rows per load is the same list: nothing is read again, and the next read uses the new size.
    const loads = feedUrls(fetchMock).length
    fireEvent.change(screen.getByLabelText('Rows per load'), { target: { value: '50' } })
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 50)) })
    expect(feedUrls(fetchMock)).toHaveLength(loads)
    expect(screen.getByRole('article', { name: /Zone Person/i })).toBeTruthy()
    expect(screen.queryByText('No attendance events yet')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    await waitFor(() => expect(feedUrls(fetchMock).length).toBe(loads + 1))
    expect(feedUrls(fetchMock).at(-1)?.searchParams.get('limit')).toBe('50')
    expect(feedUrls(fetchMock).at(-1)?.searchParams.get('device_id')).toBe(device.connector_id)
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()
  })

  const burst = [
    event({ id: 40, event_uid: 'burst-40', display_name: 'Burst Forty', user_id: '40' }),
    event({ id: 39, event_uid: 'burst-39', display_name: 'Burst ThirtyNine', user_id: '39' }),
  ]
  const gapFetch = () => {
    let newest = 0
    return vi.fn((input: RequestInfo | URL) => {
      if (!isFeed(input)) return other()
      const url = new URL(String(input), 'https://add.test')
      if (url.searchParams.get('cursor') === '39') return Promise.resolve(response({ rows: [event()], next_cursor: null }))
      newest += 1
      return Promise.resolve(response(newest === 1 ? { rows: [event()], next_cursor: null } : { rows: burst, next_cursor: 39 }))
    })
  }

  it('never joins a full page of new punches onto old rows as if nothing was in between', async () => {
    const fetchMock = gapFetch()
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect(screen.queryByRole('button', { name: /Load older events/i })).toBeNull()

    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    expect(await screen.findByRole('article', { name: /Burst Forty/i })).toBeTruthy()
    // The older row is not shown directly under the burst: the punches in between come first.
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Load older events/i }))
    expect(await screen.findByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
    expect(feedUrls(fetchMock).at(-1)?.searchParams.get('cursor')).toBe('39')
  })

  it('offers a burst found while scrolled down as more new punches instead of a silent gap', async () => {
    vi.stubGlobal('fetch', gapFetch())
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    act(() => IntersectionObserverStub.instance?.emit(false))
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)

    const show = await screen.findByRole('button', { name: /More than 2 new events · Show newest/i })
    expect(screen.getByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
    fireEvent.click(show)
    expect(await screen.findByRole('article', { name: /Burst Forty/i })).toBeTruthy()
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()
    expect(screen.getByRole('button', { name: /Load older events/i })).toBeTruthy()
  })

  /**
   * A ledger that answers like the server: newest first, `limit` rows, ids
   * below `cursor` and above `after`, and a `next_cursor` when more remain.
   * Tests save new punches and change saved ones in `saved`.
   */
  const ledger = (rows: AttendanceEvent[]) => {
    const saved = [...rows]
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!isFeed(input)) return other()
      const url = new URL(String(input), 'https://add.test')
      const after = Number(url.searchParams.get('after') || 0)
      const cursor = Number(url.searchParams.get('cursor') || 0)
      const limit = Number(url.searchParams.get('limit') || 100)
      const matching = saved.filter((row) => row.id > after && (!cursor || row.id < cursor)).sort((left, right) => right.id - left.id)
      const rowsOut = matching.slice(0, limit)
      return Promise.resolve(response({ rows: rowsOut, next_cursor: matching.length > limit ? rowsOut.at(-1)!.id : null }))
    })
    return { saved, fetchMock }
  }
  const bilal = event({ id: 2, event_uid: 'event-two', display_name: 'Bilal Ahmed', user_id: '1008', uid: '8', punch: '1' })
  const ayeshaConfirmed = event({ ords_status: 'ACKNOWLEDGED', oracle_confirmed_at: '2026-08-12T08:01:00Z' })

  it('reads only the punches newer than the newest one listed on a live event, and the whole newest page on Refresh', async () => {
    const { saved, fetchMock } = ledger([event()])
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    const ayesha = await screen.findByRole('article', { name: /Ayesha Khan/i })

    // A new punch is saved and Oracle confirms the one on screen.
    saved.push(bilal)
    saved[0] = ayeshaConfirmed
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    expect(await screen.findByRole('article', { name: /Bilal Ahmed, Check out/i })).toBeTruthy()
    const live = feedUrls(fetchMock).at(-1)!
    expect(live.searchParams.get('after')).toBe('1')
    expect(live.searchParams.has('cursor')).toBe(false)
    expect(feedUrls(fetchMock)).toHaveLength(2)
    expect(screen.getAllByRole('article', { name: /Ayesha Khan|Bilal Ahmed/i })).toHaveLength(2)
    // The row already shown is brought up to date by the next whole page, not by every live event.
    expect(within(ayesha).queryByLabelText('Status: ACKNOWLEDGED')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    await waitFor(() => expect(within(ayesha).getByLabelText('Status: ACKNOWLEDGED')).toBeTruthy())
    const full = feedUrls(fetchMock).at(-1)!
    expect(full.searchParams.has('after')).toBe(false)
    expect(full.searchParams.has('cursor')).toBe(false)
    expect(screen.getAllByRole('article', { name: /Ayesha Khan|Bilal Ahmed/i })).toHaveLength(2)
  })

  it('reads the whole newest page again now and then while punches keep arriving, so statuses still change', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-12T10:00:00Z'))
    const { saved, fetchMock } = ledger([event()])
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    const ayesha = await screen.findByRole('article', { name: /Ayesha Khan/i })

    saved.push(bilal)
    saved[0] = ayeshaConfirmed
    vi.setSystemTime(new Date('2026-08-12T10:00:10Z'))
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    expect(await screen.findByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
    expect(feedUrls(fetchMock).at(-1)!.searchParams.get('after')).toBe('1')
    expect(within(ayesha).queryByLabelText('Status: ACKNOWLEDGED')).toBeNull()

    vi.setSystemTime(new Date(Date.parse('2026-08-12T10:00:00Z') + FULL_PAGE_REFRESH_MS + 1000))
    view.rerender(<AttendanceView {...attendanceProps} revision={2} />)
    await waitFor(() => expect(within(ayesha).getByLabelText('Status: ACKNOWLEDGED')).toBeTruthy())
    expect(feedUrls(fetchMock)).toHaveLength(3)
    expect(feedUrls(fetchMock).at(-1)!.searchParams.has('after')).toBe(false)
  })

  it('reads the whole newest page when the new punches fill a page, and never joins them onto old rows', async () => {
    const { saved, fetchMock } = ledger([event()])
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.change(screen.getByLabelText('Rows per load'), { target: { value: '25' } })

    // Exactly one page of new punches: the next one may be just behind them.
    saved.push(...Array.from({ length: 25 }, (_, index) => event({
      id: 100 + index, event_uid: `new-${100 + index}`, display_name: `Person ${100 + index}`, user_id: String(100 + index),
    })))
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    expect(await screen.findByRole('article', { name: /Person 124/i })).toBeTruthy()
    const [live, full] = feedUrls(fetchMock).slice(-2)
    expect(live.searchParams.get('after')).toBe('1')
    expect(live.searchParams.get('limit')).toBe('25')
    expect(full.searchParams.has('after')).toBe(false)
    expect(full.searchParams.get('limit')).toBe('25')
    expect(feedUrls(fetchMock)).toHaveLength(3)
    // The whole page is all new with more behind it: the older row is one Load older away, not joined on.
    expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Load older events/i }))
    expect(await screen.findByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
    expect(feedUrls(fetchMock).at(-1)!.searchParams.get('cursor')).toBe('100')
  })

  it('does not repeat an unfinished search on every live event while nothing is listed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-12T10:00:00Z'))
    // Every read runs out of the server's budget with nothing found.
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!isFeed(input)) return other()
      const cursor = Number(new URL(String(input), 'https://add.test').searchParams.get('cursor') || 1000)
      return Promise.resolve(response({ rows: [], next_cursor: cursor - 100, partial: true }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    expect(await screen.findByRole('button', { name: 'Keep looking' })).toBeTruthy()
    // The first page and the stretches read by themselves.
    expect(feedUrls(fetchMock)).toHaveLength(SEARCH_ROUNDS + 2)

    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 50)) })
    expect(feedUrls(fetchMock)).toHaveLength(SEARCH_ROUNDS + 2)

    vi.setSystemTime(new Date(Date.parse('2026-08-12T10:00:00Z') + FULL_PAGE_REFRESH_MS + 1000))
    view.rerender(<AttendanceView {...attendanceProps} revision={2} />)
    await waitFor(() => expect(feedUrls(fetchMock)).toHaveLength(SEARCH_ROUNDS + 3))
    const full = feedUrls(fetchMock).at(-1)!
    expect(full.searchParams.has('after')).toBe(false)
    expect(full.searchParams.has('cursor')).toBe(false)
  })

  it('drops a Load older answer when Show newest replaced the list while it was loading', async () => {
    const page = (from: number, count: number) => Array.from({ length: count }, (_, index) => event({
      id: from - index, event_uid: `row-${from - index}`, display_name: `Person ${from - index}`, user_id: String(from - index),
    }))
    let releaseOlder: ((value: Response) => void) | null = null
    let newest = 0
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (!isFeed(input)) return other()
      const url = new URL(String(input), 'https://add.test')
      if (url.searchParams.get('cursor') === '500') return new Promise<Response>((resolve) => { releaseOlder = resolve })
      newest += 1
      return Promise.resolve(response(newest === 1
        ? { rows: page(600, 2), next_cursor: 500 }
        : { rows: page(1000, 2), next_cursor: 975 }))
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Person 600/i })
    fireEvent.click(screen.getByRole('button', { name: /Load older events/i }))
    await waitFor(() => expect(releaseOlder).not.toBeNull())

    act(() => IntersectionObserverStub.instance?.emit(false))
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    fireEvent.click(await screen.findByRole('button', { name: /More than 2 new events · Show newest/i }))
    expect(await screen.findByRole('article', { name: /Person 1000/i })).toBeTruthy()

    await act(async () => { releaseOlder!(response({ rows: page(499, 2), next_cursor: 474 })) })
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 20)) })
    expect(screen.queryByRole('article', { name: /Person 499/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Load older events/i }))
    await waitFor(() => expect(feedUrls(fetchMock).at(-1)?.searchParams.get('cursor')).toBe('975'))
  })

  it('keeps a multi-selection when one row is sent on its own, and clears it when the filter changes', async () => {
    const second = event({ id: 2, event_uid: 'event-two', user_id: '1008', display_name: 'Bilal Ahmed' })
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => isFeed(input)
      ? Promise.resolve(response({ rows: [event(), second], next_cursor: null }))
      : other()))
    render(<AttendanceView {...attendanceProps} />)
    const bilal = await screen.findByRole('article', { name: /Bilal Ahmed/i })
    selectOnScreen()
    expect(screen.getByRole('button', { name: 'Send 2 punches' })).toBeTruthy()

    fireEvent.click(within(bilal).getByRole('button', { name: 'Send to Oracle' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'Send 1 punch to Oracle' })).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Send 2 punches' })).toBeTruthy()

    chooseMachine(device.display_name)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Send 2 punches' })).toBeNull())
    expect((screen.getByRole('button', { name: 'Send selected punches' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('includes punches from a replaced board when filtering by the active board', async () => {
    const replaced: Device = { ...device, connector_id: 'connector-old', hardware_id: 'hw-old', is_spare: true, zkt: { ...device.zkt!, serial: null } }
    const fetchMock = vi.fn((input: RequestInfo | URL) => isFeed(input)
      ? Promise.resolve(response({ rows: [event()], next_cursor: null }))
      : other())
    vi.stubGlobal('fetch', fetchMock)
    render(<AttendanceView {...attendanceProps} devices={[device, replaced]} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    // The replaced board is a spare: it is not offered, its punches come with the active board.
    expect(within(machinesDialog()).getAllByRole('checkbox').filter((box) => box.closest('fieldset'))).toHaveLength(1)

    chooseMachine(device.display_name)
    await waitFor(() => expect(feedUrls(fetchMock).at(-1)?.searchParams.getAll('device_id')).toEqual([device.connector_id, 'connector-old']))
    expect(screen.getByRole('button', { name: /Machine: SLICTOWER · 3rd Floor and 1 replaced board/ })).toBeTruthy()
  })

  it('works out Today in Pakistan time at request time, includes 23:59 punches and rolls over at PKT midnight', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-12T18:59:30Z')) // 23:59:30 PKT
    const fetchMock = vi.fn((input: RequestInfo | URL) => isFeed(input)
      ? Promise.resolve(response({ rows: [event()], next_cursor: null }))
      : other())
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })

    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    await waitFor(() => expect(feedUrls(fetchMock).at(-1)?.searchParams.get('from_time')).toBe('2026-08-11T19:00:00.000Z'))
    const today = feedUrls(fetchMock).at(-1)!
    expect(today.searchParams.get('to_time')).toBe('2026-08-12T19:00:00.000Z')
    expect(today.searchParams.get('to_exclusive')).toBe('true')
    expect(screen.getByRole('button', { name: /Range: Today \(Pakistan time\)/ })).toBeTruthy()

    vi.setSystemTime(new Date('2026-08-12T19:00:30Z')) // 00:00:30 PKT, the next day
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    await waitFor(() => expect(feedUrls(fetchMock).at(-1)?.searchParams.get('from_time')).toBe('2026-08-12T19:00:00.000Z'))
    expect(feedUrls(fetchMock).at(-1)?.searchParams.get('to_time')).toBe('2026-08-13T19:00:00.000Z')
  })

  it('keeps 24 hours open-ended so later punches keep arriving', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-12T10:00:00Z'))
    const fetchMock = vi.fn((input: RequestInfo | URL) => isFeed(input)
      ? Promise.resolve(response({ rows: [event()], next_cursor: null }))
      : other())
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<AttendanceView {...attendanceProps} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('button', { name: '24 hours' }))
    await waitFor(() => expect(feedUrls(fetchMock).at(-1)?.searchParams.get('from_time')).toBe('2026-08-11T10:00:00.000Z'))
    expect(feedUrls(fetchMock).at(-1)?.searchParams.has('to_time')).toBe(false)

    vi.setSystemTime(new Date('2026-08-12T10:05:00Z'))
    view.rerender(<AttendanceView {...attendanceProps} revision={1} />)
    await waitFor(() => expect(feedUrls(fetchMock).at(-1)?.searchParams.get('from_time')).toBe('2026-08-11T10:05:00.000Z'))
    expect(feedUrls(fetchMock).at(-1)?.searchParams.has('to_time')).toBe(false)
  })

  it('bounds custom ranges in Pakistan time and keeps the whole To minute', () => {
    expect(attendanceTimeBounds('custom', { from_time: '2026-08-12T00:00', to_time: '2026-08-12T23:59' })).toEqual({
      from_time: '2026-08-11T19:00:00.000Z', to_time: '2026-08-12T19:00:00.000Z', to_exclusive: true,
    })
    expect(attendanceTimeBounds('latest', { from_time: '', to_time: '' })).toEqual({ from_time: undefined, to_time: undefined, to_exclusive: undefined })
  })

  it('caps a long-open list at the newest punches and keeps the rest one page away', () => {
    const rows = [1, 5, 3, 2, 4].map((id) => event({ id, event_uid: `cap-${id}` }))
    const capped = capNewest(rows, 3)
    expect(capped.rows.map((row) => row.id)).toEqual([5, 4, 3])
    // The backend reads ids below the cursor: 2 and 1 stay reachable.
    expect(capped.cursor).toBe(3)
    expect(capNewest(rows, 10)).toEqual({ rows, cursor: null })
  })

  it('reloads release history at most once per throttle window during a punch burst and ignores stale answers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    window.history.replaceState(null, '', '/attendance?view=release-history')
    const paused = releaseJob({ job_id: 'paused-job', status: 'PAUSED', targets: [{ ...releaseJob().targets[0], display_name: 'Paused Person' }] })
    const stale = releaseJob({ job_id: 'stale-job', targets: [{ ...releaseJob().targets[0], display_name: 'Stale Person' }] })
    let calls = 0
    let releaseFirst: ((value: Response) => void) | null = null
    const listBody = (rows: AttendanceRepairJob[]) => ({ preview_enabled: true, execution_enabled: true, rows, next_cursor: null, totals: { all: rows.length, active: 0, attention: 0 }, worker: {} })
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.pathname !== '/api/v2/attendance-releases') return other()
      calls += 1
      if (calls === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve })
      return Promise.resolve(response(listBody(url.searchParams.get('status') ? [paused] : [])))
    }))
    const view = render(<AttendanceView {...attendanceProps} />)
    await waitFor(() => expect(calls).toBe(1))
    fireEvent.change(screen.getByLabelText('Filter release history by status'), { target: { value: 'PAUSED' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    expect(await screen.findByText('Paused Person')).toBeTruthy()
    await act(async () => { releaseFirst!(response(listBody([stale]))) })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(screen.queryByText('Stale Person')).toBeNull()

    const settled = calls
    for (let revision = 1; revision <= 10; revision += 1) {
      view.rerender(<AttendanceView {...attendanceProps} revision={revision} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    }
    // Revisions every 100 ms no longer reset a timer forever: one leading load now, one trailing load later.
    expect(calls).toBe(settled + 1)
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    await waitFor(() => expect(calls).toBe(settled + 2))
    expect(screen.getByText('Paused Person')).toBeTruthy()
  })
})
