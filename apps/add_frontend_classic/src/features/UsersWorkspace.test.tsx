import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, DeviceUser, IdentityConflictGroup } from '../types'
import { UsersView } from './UsersWorkspace'
import { IdentityResolutionDialog, UserOperationDialog } from './Users'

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

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

const command = {
  command_id: 'command-one', type: 'REFRESH_USERS', status: 'QUEUED', created_at: '2026-08-12T10:00:00Z', expires_at: null,
}

function workspaceFetch({
  rows = [user()],
  selectedDevice = device,
  nextCursor = null as number | null,
  failIdentity = false,
  pageRows = [] as DeviceUser[],
  detailDevice = undefined as Device | undefined,
  historical = undefined as unknown,
  cnicMatches = [{ connector_id: 'connector-one', user_id: '1007' }],
  validation = undefined as DeviceUser[] | undefined,
} = {}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.includes('/users/refresh') && init?.method === 'POST') return response(command)
    if (path.endsWith('/api/v2/people/search') && init?.method === 'POST') return response({ rows: cnicMatches, limit: 20 })
    if (path.includes('/users/validate-selection') && init?.method === 'POST') {
      const keys: string[] = JSON.parse(String(init.body)).user_keys
      const known = validation || rows
      return response({ rows: known.filter((row) => keys.includes(row.user_key)), missing_user_keys: keys.filter((key) => !known.some((row) => row.user_key === key)) })
    }
    if (path.includes('/api/v2/commands/')) return response({ ...command, status: 'RUNNING' })
    if (path.endsWith('/api/v1/devices/connector-one')) return response(detailDevice || selectedDevice)
    if (path.includes('/identity-conflicts')) {
      if (failIdentity) return response({ detail: 'Identity evidence is temporarily unavailable.' }, 503)
      return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    }
    if (path.includes('/historical-identities') && historical) return response(historical)
    if (path.includes('/historical-identities')) return response({
      totals: { unresolved_events: 0, blocked_identity: 0, quarantined_identity_reuse: 0, attributed_to_deleted_users: 0, unassigned_events: 0, actionable_event_groups: 0, candidate_users: 0 },
      rows: [], unassigned_groups: [],
    })
    if (path.includes('/user-deletion-jobs/latest')) return response({ job: null })
    if (path.includes('/api/v2/devices/connector-one/users')) {
      const params = new URL(path, 'https://add.test').searchParams
      const isPage = params.has('cursor')
      const q = params.get('q')
      const visible = q && /^\d+$/.test(q) ? rows.filter((row) => row.user_id.includes(q)) : rows
      return response({
        rows: isPage ? pageRows : visible,
        next_cursor: isPage ? null : nextCursor,
        device: selectedDevice,
        identity_integrity: {
          source: 'CURRENT_COMPLETE_ZKT_SNAPSHOT', total_users: 2, with_cnic: 1, missing_cnic: 1,
          duplicate_groups: 0, duplicate_users: 0, resolved_duplicate_groups: 0,
          unresolved_duplicate_groups: 0, unresolved_duplicate_users: 0,
        },
      })
    }
    return response({ rows: [] })
  })
}

function UsersHarness({ selectedDevice = device, revision = 0, devices, onSelectDevice = () => {} }: { selectedDevice?: Device; rows?: DeviceUser[]; revision?: number; devices?: Device[]; onSelectDevice?: (id: string) => void }) {
  const toast = useToast()
  return <><UsersView devices={devices || [selectedDevice]} selectedDeviceId={selectedDevice.connector_id} onSelectDevice={onSelectDevice} revision={revision} toast={toast} refreshFleet={async () => {}} />{toast.toast && <div role={toast.toast.kind === 'error' ? 'alert' : 'status'}>{toast.toast.text}</div>}</>
}

describe('Selected-terminal users workspace', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
  })

  it.each([true, false])('explains whole-profile deletion according to firmware capability: %s', (allCredentials) => {
    const hik: Device = { ...device, firmware_family: 'hikvision', zkt: {
      ...device.zkt!, capabilities: { delete_user: true, delete_all_credentials: allCredentials },
    } }
    function DialogHarness() {
      const toast = useToast()
      return <UserOperationDialog state={{ mode: 'delete', user: user() }} device={hik} onClose={() => {}} onCommand={() => {}} toast={toast} />
    }
    render(<DialogHarness />)
    expect(screen.getByText(allCredentials ? /all enrolled fingerprints, PIN\/password, cards, and faces/ : /older firmware that restricts deletion/)).toBeTruthy()
    if (allCredentials) expect(screen.getByText(/Attendance and identity history are retained/)).toBeTruthy()
  })

  it('distinguishes confirmed Hikvision binding from unavailable profile writes', async () => {
    const hik: Device = { ...device, firmware_family: 'hikvision', zkt: {
      ...device.zkt!, model: null, terminal_binding_state: 'CONFIRMED',
      certification_state: 'READ_ONLY', writes_disabled_reason: 'HIKVISION_WRITE_QUALIFICATION_PENDING',
      capabilities: { read_users: true, user_write: false, create_user: false, delete_user: false, admin_lease: false },
    } }
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: hik }))
    render(<UsersHarness selectedDevice={hik} />)
    expect(await screen.findByRole('region', { name: 'Terminal identity verified' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Confirm terminal serial/i })).toBeNull()
    expect(screen.getAllByText(/ADD cannot change people on this Hikvision machine yet/i).length).toBeGreaterThan(0)
    expect((screen.getByRole('button', { name: /Add user/i }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(/Hikvision terminal/)).toBeTruthy()
  })

  it.each([
    { permanent: false, pending: false, title: 'Temporary write exception' },
    { permanent: false, pending: true, title: 'Permanent write approval · firmware update pending' },
    { permanent: true, pending: false, title: 'Permanent device write exception' },
  ])('shows the actual exception lifetime without claiming qualification: $title', async ({ permanent, pending, title }) => {
    const hik: Device = { ...device, firmware_family: 'hikvision', zkt: {
      ...device.zkt!, terminal_binding_state: 'CONFIRMED',
      certification_state: 'PROFILE_EXCEPTION', writes_disabled_reason: null,
      capabilities: { user_write: true, create_user: true, delete_user: true, user_role_write: false, admin_lease: false, write_exception_expires_at: permanent ? null : '2026-10-15T16:00:00Z', write_exception_permanent: permanent, write_exception_pending_firmware: pending },
    } }
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: hik }))
    render(<UsersHarness selectedDevice={hik} />)
    const banner = await screen.findByRole('region', { name: 'Terminal write exception' })
    expect(within(banner).getByText(title)).toBeTruthy()
    if (permanent) {
      expect(banner.textContent).toContain('No automatic expiry')
      expect(banner.textContent).not.toContain('Expires')
    } else {
      expect(banner.textContent).toContain('Expires')
    }
    if (pending) expect(banner.textContent).toContain('Install BLD1 permanent firmware')
    expect(screen.getByText(/This model is not qualified/)).toBeTruthy()
    expect((screen.getByRole('button', { name: /Add user/i }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('disables role changes while allowing exception profile edits', () => {
    const hik: Device = { ...device, firmware_family: 'hikvision', zkt: {
      ...device.zkt!, certification_state: 'PROFILE_EXCEPTION',
      capabilities: { user_write: true, user_role_write: false },
    } }
    function DialogHarness() {
      const toast = useToast()
      return <UserOperationDialog state={{ mode: 'edit', user: user() }} device={hik} onClose={() => {}} onCommand={() => {}} toast={toast} />
    }
    render(<DialogHarness />)
    expect((screen.getByLabelText(/Terminal role/) as HTMLSelectElement).disabled).toBe(true)
  })

  it('keeps a suspect CNIC suffix out of the name when an administrator sets the CNIC', async () => {
    const saleem = user({
      user_id: '04048', uid: '55', display_name: 'A.Saleem-A4230111028815', cnic_masked: null,
      cnic_available: false, identity_complete: false, machine_name_preview: 'A.Saleem-A4230111028815',
      cnic_format_suspect: true, cnic_format_suspect_reason: 'LETTER_BEFORE_DIGITS',
      suggested_display_name: 'A.Saleem',
    })
    const fetchMock = vi.fn(async () => response({ command }))
    vi.stubGlobal('fetch', fetchMock)
    function DialogHarness() {
      const toast = useToast()
      return <UserOperationDialog state={{ mode: 'edit', user: saleem }} device={device} onClose={() => {}} onCommand={() => {}} toast={toast} />
    }
    render(<DialogHarness />)
    expect(screen.getByRole('note').textContent).toMatch(/ADD never uses those digits/)
    expect((screen.getByLabelText('Full canonical name') as HTMLInputElement).value).toBe('A.Saleem')
    fireEvent.change(screen.getByLabelText(/^Replacement CNIC \(required for missing CNIC\)/), { target: { value: '4230111028815' } })
    expect(screen.getByText('A.Saleem-4230111028815')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Confirm administrator password'), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm operation' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))
    expect(body.display_name).toBe('A.Saleem')
    expect(body.cnic).toBe('4230111028815')
  })

  it('keeps the shift-worker marker of a suspect name when the CNIC is set', async () => {
    const ali = user({
      user_id: '04050', uid: '57', display_name: 'Ali-S-A4230111028815', cnic_masked: null,
      cnic_available: false, identity_complete: false, machine_name_preview: 'Ali-S-A4230111028815',
      cnic_format_suspect: true, cnic_format_suspect_reason: 'LETTER_BEFORE_DIGITS',
      suggested_display_name: 'Ali', suggested_shift_worker: true, shift_worker: false,
    })
    const fetchMock = vi.fn(async () => response({ command }))
    vi.stubGlobal('fetch', fetchMock)
    function DialogHarness() {
      const toast = useToast()
      return <UserOperationDialog state={{ mode: 'edit', user: ali }} device={device} onClose={() => {}} onCommand={() => {}} toast={toast} />
    }
    render(<DialogHarness />)
    expect((screen.getByLabelText(/Shift worker/) as HTMLInputElement).checked).toBe(true)
    fireEvent.change(screen.getByLabelText(/^Replacement CNIC \(required for missing CNIC\)/), { target: { value: '4230111028815' } })
    expect(screen.getByText('Ali-S-4230111028815')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Confirm administrator password'), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm operation' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))
    expect(body.display_name).toBe('Ali')
    expect(body.shift_worker).toBe(true)
  })

  it('opens the exact missing-CNIC employee from an attendance review deep link', async () => {
    const missingCnic = user({
      id: 10,
      user_key: 'user-ten',
      user_id: '1010',
      display_name: 'Dr Farzana',
      cnic_masked: null,
      cnic_available: false,
      identity_complete: false,
      machine_name_preview: null,
    })
    const fetchMock = workspaceFetch({ rows: [missingCnic] })
    vi.stubGlobal('fetch', fetchMock)
    window.history.replaceState(null, '', '/users/connector-one?user_id=1010')

    render(<UsersHarness rows={[missingCnic]} />)

    expect(await screen.findByRole('heading', { name: 'Edit device user' })).toBeTruthy()
    const cnic = screen.getByLabelText(
      /^Replacement CNIC \(required for missing CNIC\)/,
    ) as HTMLInputElement
    expect(cnic.required).toBe(true)
    expect(
      fetchMock.mock.calls.some(([input]) =>
        new URL(String(input), 'https://add.test').searchParams.get('q') === '1010'),
    ).toBe(true)
  })

  it('shows trusted metrics, counted tabs, per-row command state, and action-specific capability reasons', async () => {
    const limitedDevice: Device = {
      ...device,
      zkt: { ...device.zkt!, capabilities: { user_write: true } },
    }
    const busyUser = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed', current_command_state: 'RUNNING' })
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: limitedDevice, rows: [user(), busyUser] }))
    render(<UsersHarness selectedDevice={limitedDevice} rows={[user(), busyUser]} />)

    await screen.findByRole('article', { name: /Ayesha Khan, user 1007/i })
    const metrics = screen.getByLabelText('Selected terminal user indicators')
    expect(within(metrics).getByText('CNIC complete').closest('article')?.textContent).toContain('50%')
    expect(within(metrics).getByText('Identity attention').closest('article')?.textContent).toContain('1')
    expect(screen.getByRole('tab', { name: /Directory2/i })).toBeTruthy()
    expect(await screen.findByRole('tab', { name: /Identity Review0/i })).toBeTruthy()
    expect(screen.getByText('Running')).toBeTruthy()

    const add = screen.getByRole('button', { name: 'Add user' }) as HTMLButtonElement
    expect(add.disabled).toBe(true)
    expect(screen.getByText(/ADD cannot add users on this machine/i)).toBeTruthy()
    expect((screen.getByRole('button', { name: /Edit Ayesha/i }) as HTMLButtonElement).disabled).toBe(false)
    expect((screen.getByRole('button', { name: /Edit Bilal/i }) as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(screen.getByLabelText(/More actions for Ayesha/i))
    const menu = screen.getByRole('group', { name: /Actions for Ayesha/i })
    expect(menu.closest('.panel')).toBeNull()
    expect((within(menu).getByRole('button', { name: /Enrollment access/i }) as HTMLButtonElement).disabled).toBe(true)
    expect((within(menu).getByRole('button', { name: /Delete Ayesha/i }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(menu).getByText(/ADD cannot give temporary administrator access on this machine/i)).toBeTruthy()
    expect(within(menu).getByText(/ADD cannot delete users on this machine/i)).toBeTruthy()
  })

  it('keeps loaded rows through pagination and separates general search from exact CNIC', async () => {
    const older = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed' })
    const fetchMock = workspaceFetch({ nextCursor: 10, pageRows: [older] })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })

    fireEvent.click(screen.getByRole('button', { name: /Load more terminal users/i }))
    expect(screen.getByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
    expect(await screen.findByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()

    fireEvent.change(screen.getByLabelText(/Search user name, user ID, or UID/i), { target: { value: 'Ayesha' } })
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => new URL(String(input), 'https://add.test').searchParams.get('q') === 'Ayesha')).toBe(true))
    fireEvent.change(screen.getByLabelText(/Exact CNIC search/i), { target: { value: '3520212345671' } })
    // The CNIC travels only in a POST body, never in a URL (access logs).
    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => String(input).endsWith('/api/v2/people/search') && JSON.parse(String(init?.body)).q === '3520212345671')).toBe(true))
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => new URL(String(input), 'https://add.test').searchParams.get('q') === '1007')).toBe(true))
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('3520212345671'))).toBe(false)
    expect(screen.getByLabelText('Active user filters').textContent).toMatch(/Search: Ayesha/i)
    expect(screen.getByLabelText('Active user filters').textContent).toMatch(/Exact CNIC: 35202-1234567-1/i)
    fireEvent.click(within(screen.getByLabelText('Active user filters')).getByRole('button', { name: 'Clear all' }))
    expect((screen.getByLabelText(/Exact CNIC search/i) as HTMLInputElement).value).toBe('')
  })

  it('preserves terminal-scoped multi-selection across searches and only toggles the current view', async () => {
    const ayesha = user()
    const bilal = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed' })
    const baseFetch = workspaceFetch({ rows: [ayesha, bilal] })
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.pathname === '/api/v2/devices/connector-one/users') {
        const visibleRows = url.searchParams.get('q') === 'Bilal' ? [bilal] : [ayesha, bilal]
        return Promise.resolve(response({
          rows: visibleRows,
          next_cursor: null,
          device,
          identity_integrity: {
            source: 'CURRENT_COMPLETE_ZKT_SNAPSHOT', total_users: 2, with_cnic: 2, missing_cnic: 0,
            duplicate_groups: 0, duplicate_users: 0, resolved_duplicate_groups: 0,
            unresolved_duplicate_groups: 0, unresolved_duplicate_users: 0,
          },
        }))
      }
      return baseFetch(input, init)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness />)

    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByLabelText(/Select Ayesha Khan for bulk deletion/i))
    expect(screen.getByText('1 user selected')).toBeTruthy()

    fireEvent.change(screen.getByLabelText(/Search user name, user ID, or UID/i), { target: { value: 'Bilal' } })
    await waitFor(() => expect(screen.queryByRole('article', { name: /Ayesha Khan/i })).toBeNull())
    expect(screen.getByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
    expect(screen.getByText('1 user selected')).toBeTruthy()
    expect(screen.getByText(/0 selected of 1 eligible in view · 1 total/i)).toBeTruthy()

    fireEvent.click(screen.getByLabelText(/Select Bilal Ahmed for bulk deletion/i))
    expect(screen.getByText('2 users selected')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: /Select eligible users in this view/i }))
    expect(screen.getByText('1 user selected')).toBeTruthy()

    fireEvent.change(screen.getByLabelText(/Search user name, user ID, or UID/i), { target: { value: '' } })
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect((screen.getByLabelText(/Select Ayesha Khan for bulk deletion/i) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText(/Select Bilal Ahmed for bulk deletion/i) as HTMLInputElement).checked).toBe(false)
  })

  it('revalidates the exact selection before opening and again before submitting', async () => {
    const ayesha = user()
    const bilal = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed' })
    const baseFetch = workspaceFetch({ rows: [ayesha, bilal] })
    let validationCalls = 0
    let creationCalls = 0
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.pathname.endsWith('/users/validate-selection')) {
        validationCalls += 1
        return Promise.resolve(response({
          rows: validationCalls === 1 ? [ayesha, bilal] : [bilal],
          missing_user_keys: validationCalls === 1 ? [] : [ayesha.user_key],
        }))
      }
      if (url.pathname.endsWith('/user-deletion-jobs') && init?.method === 'POST') {
        creationCalls += 1
      }
      return baseFetch(input, init)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness rows={[ayesha, bilal]} />)

    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByLabelText(/Select Ayesha Khan for bulk deletion/i))
    fireEvent.click(screen.getByLabelText(/Select Bilal Ahmed for bulk deletion/i))
    fireEvent.click(screen.getByRole('button', { name: /Delete selected/i }))

    expect(await screen.findByRole('heading', { name: /Delete 2 terminal users/i })).toBeTruthy()
    expect(validationCalls).toBe(1)
    fireEvent.change(screen.getByLabelText(/Audit reason/i), { target: { value: 'Remove obsolete terminal identities' } })
    fireEvent.change(screen.getByLabelText(/Type “DELETE 2 USERS FROM SLICTOWER · 3rd Floor”/), { target: { value: 'DELETE 2 USERS FROM SLICTOWER · 3rd Floor' } })
    fireEvent.change(screen.getByLabelText(/Confirm administrator password/i), { target: { value: 'correct-password' } })
    fireEvent.click(screen.getByRole('button', { name: /Delete 2 users safely/i }))

    expect(await screen.findByText(/selected users changed while this confirmation was open/i)).toBeTruthy()
    expect(screen.getByRole('heading', { name: /Delete 1 terminal user$/i })).toBeTruthy()
    expect(within(screen.getByRole('dialog')).queryByText(/Ayesha Khan/)).toBeNull()
    expect(within(screen.getByRole('dialog')).getByText(/Bilal Ahmed/)).toBeTruthy()
    expect(validationCalls).toBe(2)
    expect(creationCalls).toBe(0)
  })

  it('submits the refreshed row version after selection validation', async () => {
    const ayesha = user()
    const refreshed = user({ row_version: 4, display_name: 'Ayesha Khan Updated' })
    const baseFetch = workspaceFetch({ rows: [ayesha] })
    const creationBodies: Array<{ targets?: Array<{ user_key: string; expected_version: number }> }> = []
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.pathname.endsWith('/users/validate-selection')) {
        return Promise.resolve(response({ rows: [refreshed], missing_user_keys: [] }))
      }
      if (url.pathname.endsWith('/user-deletion-jobs') && init?.method === 'POST') {
        creationBodies.push(JSON.parse(String(init.body)))
        return Promise.resolve(response({
          job: {
            job_id: 'job-one', connector_id: device.connector_id, status: 'SUCCEEDED',
            reason: 'Remove obsolete terminal identity',
            counts: { requested: 1, succeeded: 1, failed: 0, canceled: 0, expired: 0, pending: 0 },
            created_at: '2026-08-12T10:00:00Z', expires_at: '2026-08-13T10:00:00Z',
            started_at: '2026-08-12T10:00:01Z', completed_at: '2026-08-12T10:00:02Z', items: [],
          },
        }, 202))
      }
      return baseFetch(input, init)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness rows={[ayesha]} />)

    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByLabelText(/Select Ayesha Khan for bulk deletion/i))
    fireEvent.click(screen.getByRole('button', { name: /Delete selected/i }))
    expect(await screen.findByText(/Ayesha Khan Updated/)).toBeTruthy()

    fireEvent.change(screen.getByLabelText(/Audit reason/i), { target: { value: 'Remove obsolete terminal identity' } })
    fireEvent.change(screen.getByLabelText(/Type “DELETE 1 USER FROM SLICTOWER · 3rd Floor”/), { target: { value: 'DELETE 1 USER FROM SLICTOWER · 3rd Floor' } })
    fireEvent.change(screen.getByLabelText(/Confirm administrator password/i), { target: { value: 'correct-password' } })
    fireEvent.click(screen.getByRole('button', { name: /Delete 1 user safely/i }))

    await waitFor(() => expect(creationBodies).toHaveLength(1))
    expect(creationBodies[0]?.targets).toEqual([{ user_key: ayesha.user_key, expected_version: 4 }])
  })

  it('uses one bounded virtualized directory from the first full page through pagination', async () => {
    const firstPage = Array.from({ length: 200 }, (_, index) => user({
      id: index + 1,
      user_key: `user-${index + 1}`,
      uid: `${index + 1}`,
      user_id: `${10_000 + index}`,
      display_name: `Operator ${index + 1}`,
    }))
    const finalUser = user({ id: 201, user_key: 'user-201', uid: '201', user_id: '10200', display_name: 'Operator 201' })
    vi.stubGlobal('fetch', workspaceFetch({ rows: firstPage, nextCursor: 200, pageRows: [finalUser] }))
    render(<UsersHarness rows={firstPage} />)

    await waitFor(() => expect(document.querySelector<HTMLElement>('.user-directory-table')?.classList.contains('is-virtualized')).toBe(true))
    const directory = document.querySelector<HTMLElement>('.user-directory-table')

    fireEvent.click(screen.getByRole('button', { name: /Load more terminal users/i }))
    await waitFor(() => expect(document.querySelector('.user-directory-panel > .panel-header p')?.textContent).toContain('201 loaded'))
    expect(document.querySelector<HTMLElement>('.user-directory-table')).toBe(directory)
    expect(directory?.classList.contains('is-virtualized')).toBe(true)
  })

  it('resets filters, dialogs, selections, and the active section when the terminal changes', async () => {
    const secondDevice: Device = {
      ...device,
      connector_id: 'connector-two',
      hardware_id: 'hw-two',
      device_id: '2',
      display_name: 'Islamabad Zone Office',
      zkt: { ...device.zkt!, id: 2, serial: 'SERIAL-TWO', expected_serial: 'SERIAL-TWO' },
    }
    vi.stubGlobal('fetch', workspaceFetch())
    const view = render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.change(screen.getByLabelText(/Search user name/i), { target: { value: 'Ayesha' } })
    fireEvent.change(screen.getByLabelText(/Identity completeness/i), { target: { value: 'MISSING' } })
    fireEvent.click(screen.getByLabelText(/Select Ayesha Khan for bulk deletion/i))
    expect(screen.getByText('1 user selected')).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /Identity Review/i }))
    fireEvent.click(screen.getByRole('tab', { name: /Directory/i }))
    fireEvent.click(screen.getByRole('button', { name: /Edit Ayesha/i }))
    expect(screen.getByRole('heading', { name: /Edit device user/i })).toBeTruthy()

    view.rerender(<UsersHarness selectedDevice={secondDevice} />)
    expect((screen.getByLabelText(/Search user name/i) as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText(/Identity completeness/i) as HTMLSelectElement).value).toBe('ALL')
    expect(screen.getByRole('tab', { name: /Directory/i }).getAttribute('aria-selected')).toBe('true')
    expect(screen.queryByRole('heading', { name: /Edit device user/i })).toBeNull()
    expect(screen.queryByText('1 user selected')).toBeNull()
  })

  it('retains the directory during diagnostic failure, exposes active lease revocation, and distinguishes terminal sync', async () => {
    const leasedDevice: Device = {
      ...device,
      active_lease: {
        lease_id: 'lease-one', state: 'ACTIVE', requested_at: '2026-08-12T09:55:00Z', granted_at: '2026-08-12T09:56:00Z',
        expires_at: '2026-08-12T10:06:00Z', revoked_at: null, last_error: null,
      },
    }
    const fetchMock = workspaceFetch({ selectedDevice: leasedDevice, failIdentity: true })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness selectedDevice={leasedDevice} />)
    expect(await screen.findByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
    expect(screen.getByText(/temporary enrollment access/i)).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: /Identity Review/i }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/identity evidence is temporarily unavailable/i)
    fireEvent.click(screen.getByRole('button', { name: /Revoke access/i }))
    expect(screen.getByRole('heading', { name: /Revoke enrollment access/i })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('tab', { name: /Directory/i }))

    fireEvent.click(screen.getByRole('button', { name: /Sync from terminal/i }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => String(input).includes('/users/refresh') && init?.method === 'POST')).toBe(true))
    expect(await screen.findByText(/Asked the machine for its user list/i)).toBeTruthy()
  })

  it('lets an ADD administrator confirm an initial terminal serial from the selected device', async () => {
    const awaitingDevice: Device = {
      ...device,
      state: 'OFFLINE',
      connected: false,
      zkt: {
        ...device.zkt!,
        serial: 'ANM4261301077',
        expected_serial: null,
        confirmed_serial: null,
        terminal_binding_state: 'SERIAL_CONFIRMATION_REQUIRED',
        certification_state: 'READ_ONLY',
        writes_disabled_reason: 'TERMINAL_SERIAL_CONFIRMATION_REQUIRED',
        online: false,
        connection_state: 'OFFLINE',
        capabilities: { create_user: false, user_write: false, admin_lease: false, delete_user: false },
      },
    }
    const pendingDevice: Device = {
      ...awaitingDevice,
      zkt: {
        ...awaitingDevice.zkt!,
        expected_serial: 'ANM4261301077',
        confirmed_serial: 'ANM4261301077',
        terminal_binding_state: 'PENDING_DEVICE_ACK',
        writes_disabled_reason: 'TERMINAL_SERIAL_PENDING_DEVICE_ACK',
      },
    }
    const baseFetch = workspaceFetch({ selectedDevice: awaitingDevice })
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/terminal-binding/confirm') && init?.method === 'POST') {
        return Promise.resolve(response({
          device: pendingDevice,
          command: { ...command, type: 'PIN_TERMINAL_SERIAL', status: 'WAITING_FOR_DEVICE' },
        }, 202))
      }
      return baseFetch(input, init)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness selectedDevice={awaitingDevice} />)

    expect(await screen.findByRole('heading', { name: 'Confirm this physical terminal' })).toBeTruthy()
    expect(screen.getByText('ANM4261301077')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Confirm terminal serial/i }))
    expect(screen.getByRole('heading', { name: 'Confirm physical terminal' })).toBeTruthy()
    expect(screen.getByText(/authorization remains queued for up to 10 minutes/i)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('ADD administrator password'), { target: { value: 'correct-password' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Confirm terminal serial' }))

    await waitFor(() => expect(fetchMock.mock.calls.some(([input, init]) => {
      if (!String(input).includes('/terminal-binding/confirm') || init?.method !== 'POST') return false
      const body = JSON.parse(String(init.body))
      return body.observed_serial === 'ANM4261301077'
        && body.password === 'correct-password'
        && String(body.idempotency_key).startsWith('terminal-serial-confirmation:')
    })).toBe(true))
    expect(await screen.findByRole('heading', { name: 'Waiting for device acknowledgement' })).toBeTruthy()
    expect(screen.getByText(/will continue when the ADD device reconnects/i)).toBeTruthy()
  })

  it('offers authenticated repinning for a migrated terminal with no expected serial', async () => {
    const legacyDevice: Device = {
      ...device,
      zkt: {
        ...device.zkt!,
        expected_serial: null,
        confirmed_serial: device.zkt!.serial,
        terminal_binding_state: 'CONFIRMED',
        serial_confirmed_by: 'MIGRATED_PREEXISTING',
      },
    }
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: legacyDevice }))
    render(<UsersHarness selectedDevice={legacyDevice} />)

    expect(await screen.findByRole('heading', { name: 'Confirm this physical terminal' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Confirm terminal serial/i }))
    expect(screen.getByRole('heading', { name: 'Verify migrated terminal binding' })).toBeTruthy()
  })

  it('ignores a superseded directory response and requires an actual edit before enabling submit', async () => {
    let resolveSlow: ((value: Response) => void) | null = null
    const fetchMock = workspaceFetch()
    const routedFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'https://add.test')
      if (url.pathname.includes('/api/v2/devices/connector-one/users') && url.searchParams.get('q') === 'slow') {
        return new Promise<Response>((resolve) => { resolveSlow = resolve })
      }
      if (url.pathname.includes('/api/v2/devices/connector-one/users') && url.searchParams.get('q') === 'fast') {
        return Promise.resolve(response({
          rows: [user({ display_name: 'Fast Result' })], next_cursor: null, device,
          identity_integrity: { source: 'CURRENT_COMPLETE_ZKT_SNAPSHOT', total_users: 1, with_cnic: 1, missing_cnic: 0, duplicate_groups: 0, duplicate_users: 0, resolved_duplicate_groups: 0, unresolved_duplicate_groups: 0, unresolved_duplicate_users: 0 },
        }))
      }
      return fetchMock(input, init)
    })
    vi.stubGlobal('fetch', routedFetch)
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    const search = screen.getByLabelText(/Search user name/i)
    fireEvent.change(search, { target: { value: 'slow' } })
    await waitFor(() => expect(resolveSlow).toBeTruthy())
    fireEvent.change(search, { target: { value: 'fast' } })
    expect(await screen.findByRole('article', { name: /Fast Result/i })).toBeTruthy()
    await act(async () => resolveSlow?.(response({
      rows: [user({ display_name: 'Stale Result' })], next_cursor: null, device,
      identity_integrity: { source: 'CURRENT_COMPLETE_ZKT_SNAPSHOT', total_users: 1, with_cnic: 1, missing_cnic: 0, duplicate_groups: 0, duplicate_users: 0, resolved_duplicate_groups: 0, unresolved_duplicate_groups: 0, unresolved_duplicate_users: 0 },
    })))
    expect(screen.queryByRole('article', { name: /Stale Result/i })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Edit Fast Result/i }))
    fireEvent.change(screen.getByLabelText(/Confirm administrator password/i), { target: { value: 'password' } })
    expect((screen.getByRole('button', { name: 'Confirm operation' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText(/Full canonical name/i), { target: { value: 'Fast Result Updated' } })
    expect((screen.getByRole('button', { name: 'Confirm operation' }) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('Users workspace regressions', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
  })

  const usersUrls = (fetchMock: ReturnType<typeof workspaceFetch>) => fetchMock.mock.calls
    .map(([input]) => new URL(String(input), 'https://add.test'))
    .filter((url) => url.pathname === '/api/v2/devices/connector-one/users')

  it('keeps loaded pages when a live update arrives, with one light request (users-1)', async () => {
    const older = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed' })
    // The server cursor is the id of the last row on the page.
    const fetchMock = workspaceFetch({ nextCursor: 1, pageRows: [older] })
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<UsersHarness revision={0} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('button', { name: /Load more terminal users/i }))
    expect(await screen.findByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
    const before = usersUrls(fetchMock).length

    view.rerender(<UsersHarness revision={1} />)
    // A live update reads only the first page and merges it by id.
    await waitFor(() => expect(usersUrls(fetchMock).length).toBe(before + 1))
    expect(usersUrls(fetchMock).slice(before).every((url) => !url.searchParams.has('cursor'))).toBe(true)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(usersUrls(fetchMock).length).toBe(before + 1)
    expect(screen.getByText(/2 loaded · changes apply/)).toBeTruthy()
    expect(screen.getByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
    expect(screen.getByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
  })

  it('re-reads every loaded page when the operator presses Refresh view (users-1)', async () => {
    const older = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed' })
    const fetchMock = workspaceFetch({ nextCursor: 1, pageRows: [older] })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('button', { name: /Load more terminal users/i }))
    expect(await screen.findByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
    const before = usersUrls(fetchMock).length
    fireEvent.click(screen.getByRole('button', { name: /Refresh view/i }))
    await waitFor(() => expect(usersUrls(fetchMock).length).toBeGreaterThanOrEqual(before + 2))
    await waitFor(() => expect(screen.getByText(/2 loaded · changes apply/)).toBeTruthy())
    expect(screen.getByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
  })

  const hangingLoadMore = (base: ReturnType<typeof workspaceFetch>, release?: { current: (() => void) | null }) => vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname === '/api/v2/devices/connector-one/users' && url.searchParams.has('cursor')) {
      return new Promise<Response>((resolve, reject) => {
        if (release) release.current = () => { void base(input, init).then(resolve) }
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      })
    }
    return base(input, init)
  })

  it('frees "Load more" when a search replaces a page that is still loading', async () => {
    const older = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed' })
    vi.stubGlobal('fetch', hangingLoadMore(workspaceFetch({ nextCursor: 1, pageRows: [older] })))
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('button', { name: /Load more terminal users/i }))
    expect(await screen.findByRole('button', { name: /Loading more users/i })).toBeTruthy()
    fireEvent.change(screen.getByLabelText(/Search user name, user ID, or UID/i), { target: { value: 'Ay' } })
    expect(await screen.findByRole('button', { name: /Load more terminal users/i }, { timeout: 2000 })).toBeTruthy()
  })

  it('runs a refresh asked for during "Load more" once that page arrives', async () => {
    const older = user({ id: 2, user_key: 'user-two', uid: '8', user_id: '1008', display_name: 'Bilal Ahmed' })
    const base = workspaceFetch({ nextCursor: 1, pageRows: [older] })
    const release: { current: (() => void) | null } = { current: null }
    const fetchMock = hangingLoadMore(base, release)
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('button', { name: /Load more terminal users/i }))
    await screen.findByRole('button', { name: /Loading more users/i })
    const before = usersUrls(base).length
    fireEvent.click(screen.getByRole('button', { name: /Refresh view/i }))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    // Nothing is cancelled and no directory read starts while the page loads.
    expect(usersUrls(base).length).toBe(before)
    await act(async () => { release.current?.() })
    expect(await screen.findByRole('article', { name: /Bilal Ahmed/i })).toBeTruthy()
    await waitFor(() => expect(usersUrls(base).length).toBeGreaterThan(before + 1))
  })

  it('keeps the running command and its card when the slim directory answer lands last (users-2)', async () => {
    const running = { ...command, status: 'RUNNING' }
    const fetchMock = workspaceFetch({ detailDevice: { ...device, active_command: running } })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    await waitFor(() => expect(document.querySelector('.command-progress')).toBeTruthy())
    // The directory answer (no active_command) has merged by now.
    await waitFor(() => expect(usersUrls(fetchMock).length).toBeGreaterThan(0))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)) })
    expect(document.querySelector('.command-progress')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Sync from terminal/i }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('opens backlog enrichment for a user outside the loaded page (users-3)', async () => {
    const far = user({ id: 900, user_key: 'user-far', uid: '900', user_id: '9000', display_name: 'Far Away', cnic_available: false, cnic_masked: null, identity_complete: false })
    const historical = {
      device_serial: 'ADZV211860253', snapshot_revision: 1,
      totals: { unresolved_events: 4, blocked_identity: 4, quarantined_identity_reuse: 0, attributed_to_deleted_users: 0, unassigned_events: 0, candidate_users: 1 },
      rows: [{
        source_user_key: 'user-far', active_user_key: 'user-far', uid: '900', user_id: '9000', display_name: 'Far Away',
        row_version: 3, observed_at: null, deleted_at: null, cnic_available: false, identity_conflict_code: null,
        event_count: 4, blocked_count: 4, quarantined_count: 0, first_event_at: null, last_event_at: null,
        resolution_path: 'ACTIVE_USER_ENRICHMENT', operator_actionable: true,
      }],
      unassigned_groups: [],
    }
    const fetchMock = workspaceFetch({ historical, validation: [far] })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('tab', { name: /Historical backlog/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Enrich current user/i }))
    expect(await screen.findByRole('heading', { name: 'Edit device user' })).toBeTruthy()
    expect((screen.getByLabelText('Full canonical name') as HTMLInputElement).value).toBe('Far Away')
    expect(fetchMock.mock.calls.some(([input, init]) => String(input).includes('/users/validate-selection') && JSON.parse(String(init?.body)).user_keys[0] === 'user-far')).toBe(true)
  })

  it('says plainly when the backlog user is no longer on the terminal (users-3)', async () => {
    const historical = {
      device_serial: null, snapshot_revision: 1,
      totals: { unresolved_events: 1, blocked_identity: 1, quarantined_identity_reuse: 0, attributed_to_deleted_users: 0, unassigned_events: 0, candidate_users: 1 },
      rows: [{
        source_user_key: 'gone', active_user_key: 'gone', uid: '5', user_id: '5005', display_name: 'Gone User',
        row_version: 1, observed_at: null, deleted_at: null, cnic_available: false, identity_conflict_code: null,
        event_count: 1, blocked_count: 1, quarantined_count: 0, first_event_at: null, last_event_at: null,
        resolution_path: 'ACTIVE_USER_ENRICHMENT', operator_actionable: true,
      }],
    }
    vi.stubGlobal('fetch', workspaceFetch({ historical, validation: [] }))
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByRole('tab', { name: /Historical backlog/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Enrich current user/i }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Gone User \(user 5005\) is no longer on this terminal/)
    expect(screen.queryByText(/Refresh and retry/)).toBeNull()
  })

  it('caps bulk selection at 500 users and explains the limit (users-5)', async () => {
    const many = Array.from({ length: 501 }, (_, index) => user({ id: index + 1, user_key: `user-${index}`, uid: String(index + 1), user_id: String(5000 + index), display_name: `Person ${index}` }))
    const fetchMock = workspaceFetch({ rows: many })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersHarness />)
    await waitFor(() => expect(screen.getByText(/501 loaded · changes apply/)).toBeTruthy())
    fireEvent.click(screen.getByLabelText('Select eligible users in this view'))
    expect(screen.getByText(/500 selected of 501 eligible/)).toBeTruthy()
    expect(screen.getAllByText(/up to 500 per deletion job/).length).toBeGreaterThan(0)
    expect((await screen.findByRole('alert')).textContent).toMatch(/1 more user was not selected\. One deletion job can remove at most 500 users/)
    fireEvent.click(screen.getByRole('button', { name: /Delete selected/i }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/users/validate-selection'))).toBe(true))
    const body = JSON.parse(String((fetchMock.mock.calls.find(([input]) => String(input).includes('/users/validate-selection')) as unknown as [string, RequestInit])[1].body))
    expect(body.user_keys).toHaveLength(500)
  })

  it('turns a 422 from selection validation into plain words (users-5)', async () => {
    const base = workspaceFetch()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input).includes('/users/validate-selection')
      ? response({ detail: [{ loc: ['body', 'user_keys'], msg: 'List should have at most 500 items after validation, not 600' }] }, 422)
      : base(input, init)))
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.click(screen.getByLabelText(/Select Ayesha Khan for bulk deletion/i))
    fireEvent.click(screen.getByRole('button', { name: /Delete selected/i }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toMatch(/The selection could not be checked\. Clear the selection, refresh the view and select the users again\. Nothing was deleted\./)
    expect(alert.textContent).not.toMatch(/at most 500/)
    expect(alert.textContent).not.toMatch(/List should have/)
  })

  it('does not open the edit form from an Attendance link when the user cannot be edited (users-8)', async () => {
    const busy = user({ user_id: '1010', user_key: 'user-ten', cnic_available: false, cnic_masked: null, current_command_state: 'RUNNING' })
    vi.stubGlobal('fetch', workspaceFetch({ rows: [busy] }))
    window.history.replaceState(null, '', '/users/connector-one?user_id=1010')
    render(<UsersHarness />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/cannot be added right now\. Another change \(running\) is still running/i)
    expect(screen.queryByRole('heading', { name: 'Edit device user' })).toBeNull()
  })

  it('explains an Attendance link for a user who is not on the terminal (users-8)', async () => {
    vi.stubGlobal('fetch', workspaceFetch({ rows: [user()] }))
    window.history.replaceState(null, '', '/users/connector-one?user_id=4242')
    render(<UsersHarness />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/User 4242 is not on SLICTOWER · 3rd Floor/)
    // ADD refuses a user ID that was used before, so the only way named is the one that works.
    expect(screen.getByRole('alert').textContent).toMatch(/add the person again on the machine itself with user ID 4242, then press Sync from terminal/)
    expect(screen.queryByRole('heading', { name: 'Edit device user' })).toBeNull()
  })

  it('marks a backup ESP read-only and offers its main device', async () => {
    const main: Device = { ...device, connector_id: 'connector-main', hardware_id: 'hw-main', display_name: 'SLICTOWER · Main' }
    const backup: Device = {
      ...device,
      redundancy: {
        role: 'BACKUP', primary_connector_id: 'connector-main', primary_display_name: 'SLICTOWER · Main',
        backup_connector_ids: [], group_state: 'OK', dup_name: true,
      },
    }
    const onSelectDevice = vi.fn()
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: backup }))
    render(<UsersHarness selectedDevice={backup} devices={[backup, main]} onSelectDevice={onSelectDevice} />)
    const note = await screen.findByRole('note', { name: 'Backup ESP' })
    expect(note.textContent).toContain('This is a backup ESP. Manage users on its main device SLICTOWER · Main.')
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect((screen.getByRole('button', { name: 'Add user' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: /Edit Ayesha/i }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByLabelText(/Select Ayesha Khan for bulk deletion/i) as HTMLInputElement).disabled).toBe(true)
    fireEvent.click(within(note).getByRole('button', { name: /Open main device/i }))
    expect(onSelectDevice).toHaveBeenCalledWith('connector-main')
  })

  it('explains a former backup that is still read-only without calling it a backup (contract-4)', async () => {
    const former = {
      ...device,
      redundancy: { role: 'STANDALONE', primary_connector_id: null, primary_display_name: null, backup_connector_ids: [], group_state: 'OK', dup_name: false },
      zkt: { ...device.zkt, certification_state: 'READ_ONLY', writes_disabled_reason: 'REDUNDANT_BACKUP' },
    } as Device
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: former }))
    render(<UsersHarness selectedDevice={former} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    expect(screen.queryByRole('note', { name: 'Backup ESP' })).toBeNull()
    expect((screen.getByRole('button', { name: 'Add user' }) as HTMLButtonElement).disabled).toBe(true)
    const text = 'This device was a backup and is still read-only. User changes come back after its next status report.'
    expect(screen.getAllByText(text).length).toBeGreaterThan(0)
    expect(screen.queryByText(/ADD has not finished checking this machine yet/)).toBeNull()
  })

  it('names the main device from primary_display_name and drops the name when unknown', async () => {
    const named = { ...device, redundancy: { role: 'BACKUP', primary_connector_id: 'connector-gone', primary_display_name: 'Quetta · Main' } } as Device
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: named }))
    const view = render(<UsersHarness selectedDevice={named} />)
    expect((await screen.findByRole('note', { name: 'Backup ESP' })).textContent).toContain('Manage users on its main device Quetta · Main.')
    view.unmount()
    const unnamed = { ...device, redundancy: { role: 'BACKUP' } } as Device
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: unnamed }))
    render(<UsersHarness selectedDevice={unnamed} />)
    const note = await screen.findByRole('note', { name: 'Backup ESP' })
    expect(note.textContent).toContain('This is a backup ESP. Manage users on its main device.')
    expect(note.textContent).not.toMatch(/device \./)
    expect(within(note).queryByRole('button', { name: /Open main device/i })).toBeNull()
  })

  it('warns when the capped CNIC search may have missed this terminal', async () => {
    const elsewhere = Array.from({ length: 20 }, (_, index) => ({ connector_id: `connector-${index + 10}`, user_id: String(index) }))
    vi.stubGlobal('fetch', workspaceFetch({ cnicMatches: elsewhere }))
    render(<UsersHarness />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    fireEvent.change(screen.getByLabelText(/Exact CNIC search/i), { target: { value: '3520212345671' } })
    expect((await screen.findByText(/This CNIC is on many devices and the search may be incomplete/)).textContent).toMatch(/Search by name or user ID instead\./)
    fireEvent.change(screen.getByLabelText(/Exact CNIC search/i), { target: { value: '' } })
    await waitFor(() => expect(screen.queryByText(/This CNIC is on many devices/)).toBeNull())
  })

  function EditDialogHarness({ target }: { target: DeviceUser }) {
    const toast = useToast()
    return <UserOperationDialog state={{ mode: 'edit', user: target }} device={device} onClose={() => {}} onCommand={() => {}} toast={toast} />
  }

  it('rebuilds the terminal-name preview from the new name and shift choice, with the saved CNIC in full (users-6)', () => {
    render(<EditDialogHarness target={user({ display_name: 'ALI KHAN', cnic_masked: '35202-1234567-1', cnic: '3520212345671', machine_name_preview: 'ALI KHAN-3520212345671' })} />)
    // Before anything is typed: the exact name the terminal holds, and the saved CNIC beside the empty field.
    expect(screen.getByText('ALI KHAN-3520212345671')).toBeTruthy()
    expect(screen.getByText(/^22 of 24 places used · stored CNIC kept$/)).toBeTruthy()
    const cnicField = screen.getByLabelText(/^Replacement CNIC \(leave blank to preserve\)/) as HTMLInputElement
    expect(cnicField.value).toBe('')
    expect(cnicField.closest('label')?.textContent).toContain('Current CNIC 35202-1234567-1')
    fireEvent.change(screen.getByLabelText('Full canonical name'), { target: { value: 'MUHAMMAD ALI KHAN NIAZI' } })
    fireEvent.click(screen.getByLabelText(/Shift worker/))
    // 24 bytes: 8 for the name, "-S-" and the 13 digits of the CNIC (never its dashes).
    expect(screen.getByText('MUHAMMAD-S-3520212345671')).toBeTruthy()
    expect(screen.getByText(/24 of 24 places used · stored CNIC kept · after the next sync only this short name stays/)).toBeTruthy()
    expect(screen.queryByText('ALI KHAN-3520212345671')).toBeNull()
    // Nothing says the CNIC is hidden, and nothing is starred.
    expect(document.body.textContent).not.toMatch(/masked|write-only|never returned|\*/i)
  })

  it('builds the preview from the dashed CNIC when the plain digits are not sent', () => {
    render(<EditDialogHarness target={user({ display_name: 'ALI KHAN', cnic_masked: '35202-1234567-1', cnic: undefined, machine_name_preview: 'ALI KHAN-3520212345671' })} />)
    fireEvent.click(screen.getByLabelText(/Shift worker/))
    expect(screen.getByText('ALI KHAN-S-3520212345671')).toBeTruthy()
    expect(screen.getByText(/^24 of 24 places used · stored CNIC kept$/)).toBeTruthy()
  })

  it('keeps the name an older dashboard sent when the saved CNIC still comes behind stars', () => {
    render(<EditDialogHarness target={user({ display_name: 'ALI KHAN', cnic_masked: '*****-****567-1', cnic: undefined, machine_name_preview: 'ALI KHAN-*****-****567-1' })} />)
    fireEvent.change(screen.getByLabelText('Full canonical name'), { target: { value: 'MUHAMMAD ALI KHAN NIAZI' } })
    // The four visible digits are never taken for the whole CNIC.
    expect(screen.getByText('ALI KHAN-*****-****567-1')).toBeTruthy()
    expect(screen.getByText('Stored CNIC kept.')).toBeTruthy()
    expect(document.body.textContent).not.toContain('-5671')
  })

  it('names a same-CNIC group by its CNIC in full', () => {
    const group = {
      group_token: 'group-one', cnic_masked: '3520212345671', classification: 'EXACT_NAME_MATCH', status: 'UNRESOLVED',
      recommended_action: 'CONFIRM_SAME_EMPLOYEE', resolution_id: null, resolution_created_at: null, resolution_reason: null,
      members: [{ user_key: 'user-one', user_id: '1007', uid: '7', display_name: 'Ayesha Khan', row_version: 3 }],
    } as unknown as IdentityConflictGroup
    function ResolutionHarness({ target }: { target: IdentityConflictGroup }) {
      const toast = useToast()
      return <IdentityResolutionDialog state={{ mode: 'resolve', group: target }} device={device} onClose={() => {}} onComplete={() => {}} toast={toast} />
    }
    const view = render(<ResolutionHarness target={group} />)
    expect(screen.getByRole('heading', { name: 'CNIC 35202-1234567-1' })).toBeTruthy()
    view.unmount()
    render(<ResolutionHarness target={{ ...group, cnic_masked: null }} />)
    expect(screen.getByRole('heading', { name: 'Same-CNIC group' })).toBeTruthy()
  })
})

describe('Users terminal picker spare devices', () => {
  const spare: Device = {
    ...device, connector_id: 'connector-spare', hardware_id: 'hw-spare', display_name: 'Reserve board', state: 'OFFLINE', connected: false,
    is_spare: true, zkt: { ...device.zkt!, serial: 'SPARE0001' },
  }

  function PickerHarness({ devices, selectedDeviceId = '' }: { devices: Device[]; selectedDeviceId?: string }) {
    const toast = useToast()
    return <UsersView devices={devices} selectedDeviceId={selectedDeviceId} onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />
  }

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/')
  })

  it('offers active devices by default and shows spares last with a Spare badge only when asked', async () => {
    vi.stubGlobal('fetch', workspaceFetch())
    // With no terminal chosen yet the picker opens by itself.
    render(<PickerHarness devices={[spare, device]} />)
    const listbox = await screen.findByRole('listbox', { name: 'Authorized terminals' })
    expect(within(listbox).getAllByRole('option').map((option) => option.textContent)).toEqual([expect.stringContaining('SLICTOWER · 3rd Floor')])
    const toggle = screen.getByRole('checkbox', { name: 'Show spare devices (1)' }) as HTMLInputElement
    expect(toggle.checked).toBe(false)

    fireEvent.click(toggle)
    const options = within(listbox).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([expect.stringContaining('SLICTOWER · 3rd Floor'), expect.stringContaining('Reserve board')])
    expect(within(options[1]).getByLabelText('Status: SPARE').textContent).toContain('Spare')
    expect(within(options[1]).queryByLabelText('Status: OFFLINE')).toBeNull()

    fireEvent.click(toggle)
    expect(within(listbox).getAllByRole('option')).toHaveLength(1)
  })

  it('says when a search only matches hidden spare devices', async () => {
    vi.stubGlobal('fetch', workspaceFetch())
    render(<PickerHarness devices={[spare, device]} />)
    const listbox = await screen.findByRole('listbox', { name: 'Authorized terminals' })
    fireEvent.change(screen.getByPlaceholderText('Search terminal, zone, or serial'), { target: { value: 'SPARE0001' } })
    expect(within(listbox).queryAllByRole('option')).toHaveLength(0)
    expect(within(listbox).getByText('No active terminals match. 1 spare device matches: tick Show spare devices to see it.')).toBeTruthy()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show spare devices (1)' }))
    expect(within(listbox).getAllByRole('option').map((option) => option.textContent)).toEqual([expect.stringContaining('Reserve board')])

    fireEvent.change(screen.getByPlaceholderText('Search terminal, zone, or serial'), { target: { value: 'no such terminal' } })
    expect(within(listbox).getByText('No authorized terminals match this search.')).toBeTruthy()
  })

  it('has no spare toggle when there are no spares', async () => {
    vi.stubGlobal('fetch', workspaceFetch())
    render(<PickerHarness devices={[device]} />)
    await screen.findByRole('listbox', { name: 'Authorized terminals' })
    expect(screen.queryByRole('checkbox', { name: /Show spare devices/ })).toBeNull()
  })

  it('keeps an already selected spare listed and marked as a spare', async () => {
    const selectedSpare: Device = { ...device, is_spare: true }
    const active: Device = { ...device, connector_id: 'connector-two', hardware_id: 'hw-two', display_name: 'Lahore Davis Road', zkt: { ...device.zkt!, serial: 'ACTIVE0002' } }
    vi.stubGlobal('fetch', workspaceFetch({ selectedDevice: selectedSpare }))
    render(<PickerHarness devices={[selectedSpare, active, spare]} selectedDeviceId="connector-one" />)
    const current = screen.getByRole('region', { name: 'Selected terminal' })
    await waitFor(() => expect(within(current).getAllByLabelText('Status: SPARE').length).toBeGreaterThan(0))
    fireEvent.click(within(current).getByRole('button', { name: /Change terminal/i }))
    const listbox = await screen.findByRole('listbox', { name: 'Authorized terminals' })
    const options = within(listbox).getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual([expect.stringContaining('Lahore Davis Road'), expect.stringContaining('SLICTOWER · 3rd Floor')])
    expect(options[1].getAttribute('aria-selected')).toBe('true')
    expect(within(options[1]).getByLabelText('Status: SPARE')).toBeTruthy()
  })
})
