import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { confirmationMatches, Dialog, reasonGap, StillNeeded, type useToast } from '../App'
import { plural } from '../status'
import type { CheckinNotificationOverview, Device, DeviceUser, FirmwareRelease } from '../types'
import { captureLatencyLabel } from './captureLatency'
import { CheckinNotifySettingsDialog, CheckinNotifySummary } from './CheckinNotification'
import { DirectOrdsSend } from './DirectOrdsSend'
import { FirmwareView } from './Firmware'
import FirmwareProvisioning from './FirmwareProvisioning'
import { ManualForceRelease, type ForceRun } from './ManualForceRelease'
import { AlertsView } from './Monitoring'
import { ReconciliationDivergenceDrawer, ReconciliationView } from './Reconciliation'
import { UserOperationDialog } from './Users'
import { UsersView } from './UsersWorkspace'

const PASSWORD_LINE = 'Type the administrator password.'
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() } as ReturnType<typeof useToast>

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad', device_id: '1',
  display_name: 'ZONE-TEST-01', state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: '2026-11-04T09:15:42Z', current_activity: 'Live capture', last_error_code: null,
  zkt: {
    serial: 'TEST0000001', expected_serial: 'TEST0000001', online: true, snapshot_complete: true, certification_state: 'CERTIFIED', user_count: 1, attendance_count: 1,
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true }, writes_disabled_reason: null,
  },
} as unknown as Device
const user = {
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Ayesha Khan', cnic_masked: '35202-1234567-1',
  cnic: '3520212345671', cnic_available: true, identity_complete: true, identity_conflict_code: null, identity_conflict_members: [],
  identity_conflict_resolved: false, identity_resolution_id: null, shift_worker: false, privilege: 0, present: true,
  lifecycle_state: 'ACTIVE', row_version: 3, observed_at: null, machine_name_preview: 'Ayesha-3520212345671',
  current_command_state: null, read_only: false,
} as unknown as DeviceUser

/** What a browser does with Enter in a box: it presses the first sending button of the form, unless that one is grey. */
function pressEnter(box: HTMLElement) {
  const form = (box as HTMLInputElement).form
  const button = form && ([...form.elements].find((item) => item instanceof HTMLButtonElement && item.type === 'submit') as HTMLButtonElement | undefined)
  if (button && !button.disabled) fireEvent.click(button)
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const hint = () => screen.getByRole('dialog').querySelector('.actions-hint')?.textContent
const posts = (fetchMock: ReturnType<typeof vi.fn>, end: string) =>
  fetchMock.mock.calls.filter(([input, init]) => (init as RequestInit | undefined)?.method === 'POST' && String(input).endsWith(end))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(document, 'elementFromPoint')
  window.history.replaceState(null, '', '/')
})

describe('the line that says what is still missing', () => {
  it('counts the missing letters without reading every letter aloud', () => {
    expect(reasonGap('123456789')).toBe('The reason needs 1 more letter.')
    expect(reasonGap('  ab  ', 3)).toBe('The reason needs 1 more letter.')
    expect(reasonGap('')).toBe('The reason needs 10 more letters.')
    expect(reasonGap('long enough now')).toBe(false)

    const { rerender, container } = render(<StillNeeded list={[reasonGap('123'), PASSWORD_LINE]} />)
    const line = container.querySelector('.actions-hint')!
    expect(line.textContent).toBe('The reason needs 7 more letters.')
    expect(line.getAttribute('aria-live')).toBe('off')
    rerender(<StillNeeded list={[reasonGap('long enough now'), PASSWORD_LINE]} />)
    expect(line.textContent).toBe(PASSWORD_LINE)
    expect(line.getAttribute('aria-live')).toBe('polite')
    rerender(<StillNeeded list={[false, '', null]} />)
    expect(line.textContent).toBe('')
  })

  const userWindow = (state: Parameters<typeof UserOperationDialog>[0]['state'], blockedReason = '') => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    render(<UserOperationDialog state={state} device={device} blockedReason={blockedReason} onClose={vi.fn()} onCommand={vi.fn()} toast={toast} />)
  }
  const confirm = () => screen.getByRole('button', { name: /Confirm operation|Delete user safely/ }) as HTMLButtonElement

  it('Add user names the first missing thing, one after the other', () => {
    userWindow({ mode: 'create' })
    expect(hint()).toBe('Type the full name.')
    type('Full canonical name', 'Test Person')
    expect(hint()).toBe('Type the 13-digit CNIC.')
    type(/^CNIC/, '35202-123456')
    expect(hint()).toBe('The CNIC has 11 of 13 digits.')
    type(/^CNIC/, '35202-1234567-12')
    expect(hint()).toBe('The CNIC has too many digits.')
    type(/^CNIC/, '35202-1234567-1')
    expect(hint()).toBe(PASSWORD_LINE)
    expect(confirm().disabled).toBe(true)
    type('Confirm administrator password', 'typed-in-test')
    expect(hint()).toBe('')
    expect(confirm().disabled).toBe(false)
  })

  it('Edit user says that nothing is changed, and asks to wait while the new CNIC is checked', () => {
    userWindow({ mode: 'edit', user })
    expect(hint()).toBe('Nothing is changed yet.')
    fireEvent.change(screen.getByPlaceholderText('13 digits'), { target: { value: '9000012345672' } })
    type('Confirm administrator password', 'typed-in-test')
    expect(confirm().disabled).toBe(true)
    expect(hint()).toBe('Checking the new CNIC…')
  })

  it('stays quiet while the note about a busy machine gives the reason', () => {
    userWindow({ mode: 'create' }, 'This machine is still working on the last change. You can press the button when that is finished.')
    expect(hint()).toBe('')
    expect(screen.getByText(/still working on the last change/)).toBeTruthy()
  })

  it('Delete user ignores a space at the end and says when the name does not match', () => {
    userWindow({ mode: 'delete', user })
    const name = screen.getByLabelText(/^Type “Ayesha Khan”/) as HTMLInputElement
    type('Confirm administrator password', 'typed-in-test')
    expect(hint()).toBe('Type the name or the user ID exactly as shown.')
    fireEvent.change(name, { target: { value: 'ayesha khan' } })
    expect(hint()).toBe('This does not match yet. Type it exactly as shown, with the same capital letters.')
    expect(confirm().disabled).toBe(true)
    fireEvent.change(name, { target: { value: 'Ayesha Khan ' } })
    expect(hint()).toBe('')
    expect(confirm().disabled).toBe(false)
  })

  it('the typed name must still be exact', () => {
    expect(confirmationMatches('Ayesha Khan ', user)).toBe(true)
    expect(confirmationMatches(' 1007 ', user)).toBe(true)
    expect(confirmationMatches(' ', user)).toBe(false)
    expect(confirmationMatches('ayesha khan', user)).toBe(false)
    // A person without a name: an empty box is not a match.
    expect(confirmationMatches('', { ...user, display_name: '' })).toBe(false)
  })

  it('phone notification settings names the CNIC, the reason and the password', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      configured: true, mode: 'PILOT', punch_policy: 'ALL_PUNCHES', pilot_zone_ids: [], pilot_cnics: [], revision: 1,
      endpoint_host: null, fallback_host: null, stale_window_hours: 12, coalesce_seconds: 120, modes: ['OFF', 'PILOT', 'ALL'], punch_policies: ['ALL_PUNCHES'],
    })))
    render(<CheckinNotifySettingsDialog toast={toast} onClose={vi.fn()} onSaved={vi.fn()} />)
    await screen.findByLabelText('Audited reason')
    expect(hint()).toBe('The reason needs 10 more letters.')
    type('Add employee CNIC', '35202')
    expect(hint()).toBe('Correct the employee CNIC.')
    type('Add employee CNIC', '')
    type('Audited reason', 'Owner approved it')
    expect(hint()).toBe(PASSWORD_LINE)
    type('Administrator password', 'typed-in-test')
    expect(hint()).toBe('')
    for (const [label, words] of [['Off', 'switched off'], ['Pilot', 'on for the pilot only']] as const) {
      fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${label}`) }))
      type('Administrator password', 'typed-in-test')
      fireEvent.click(screen.getByRole('button', { name: /Save settings/ }))
      await waitFor(() => expect(toast.notice).toHaveBeenLastCalledWith(`Phone notifications are now ${words}. The change was audited.`))
    }
  })

  it('“Sync and check” says what to choose, and Stop asks for the password', async () => {
    const run = {
      job_id: 'run-1', status: 'RUNNING', actor: 'admin', signature: null, execution_enabled: true, created_at: '2026-09-23T10:00:00Z',
      updated_at: '2026-09-23T10:00:00Z', expires_at: null, last_error: null, devices: [],
      counts: { checked: 1, ready: 0, review: 0, waiting: 1, confirmed: 0, stopped: 0, skipped: 0, already_confirmed: 0, already_delivering: 0, unavailable_devices: 0 },
    } as ForceRun
    let answerList = () => {}
    const gate = new Promise<void>((resolve) => { answerList = resolve })
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path.includes('/items')) return json({ rows: [], next_cursor: null })
      if (path.includes('/run-1')) return json(run)
      await gate
      return json({ enabled: true, rows: [run], next_cursor: null })
    }))
    window.history.replaceState(null, '', '/attendance?view=needs-review&force_run=run-1')
    render(<ManualForceRelease devices={[]} toast={toast} />)
    expect(screen.queryByText('Tick at least one device first.')).toBeNull()
    answerList()
    expect(await screen.findByText('Tick at least one device first.')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('All Pakistan'))
    expect(screen.queryByText('Tick at least one device first.')).toBeNull()
    fireEvent.click(screen.getByLabelText('All saved dates'))
    expect(screen.getByText('Choose the From date and time.')).toBeTruthy()
    type('From (PKT)', '2026-12-02T10:00')
    expect(screen.getByText('Choose the Before date and time.')).toBeTruthy()
    type('Before (PKT)', '2026-12-01T10:00')
    expect(screen.getByText('Before must be later than From.')).toBeTruthy()
    type('Before (PKT)', '2026-12-03T10:00')
    expect(screen.queryByText('Before must be later than From.')).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: 'Stop' }))
    expect(hint()).toBe(PASSWORD_LINE)
  })

  it('in the send window a press on the line goes to the empty box', async () => {
    const row = {
      event_id: 1, event_uid: 'e-1', exclusion: null, legacy: false, device_serial: 'DEMO', display_name: 'Ayesha Khan', user_id: '1007',
      device_event_time: '2026-10-20T09:00:00Z', punch_time_cnic: 'SAME_AS_CURRENT', cnic_choices: [], needs_confirmation: null, default_cnic_choice: null,
      current_cnic_masked: '35202-1234567-1', punch_time_cnic_masked: '35202-1234567-1',
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/preview') ? json({ rows: [row], missing_event_ids: [], counts: {} }) : json({ rows: [] })))
    const event = { id: 1, event_uid: 'e-1', user_id: '1007', display_name: 'Ayesha Khan', device_event_time: row.device_event_time, device_serial: 'DEMO' }
    render(<DirectOrdsSend selected={[event] as never} clearSelection={vi.fn()} refresh={vi.fn()} openRequest={0} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 punch' }))
    const dialog = within(screen.getByRole('dialog'))
    const line = await dialog.findByRole('button', { name: 'The reason needs 3 more letters.' })
    fireEvent.click(line)
    expect(document.activeElement).toBe(dialog.getByLabelText('Reason for sending'))
    type('Reason for sending', 'HR said yes')
    expect(line.textContent).toBe(PASSWORD_LINE)
    fireEvent.click(line)
    expect(document.activeElement).toBe(dialog.getByLabelText('Administrator password'))
    type('Administrator password', 'typed-in-test')
    expect(line.className).toContain('is-complete')
    expect((dialog.getByRole('button', { name: 'Approve and send 1 punch' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('when ADD refused every punch, both boxes of the send window are closed and no line asks for them', async () => {
    const row = {
      event_id: 1, event_uid: 'e-1', exclusion: 'TIME_IMPOSSIBLE', legacy: false, device_serial: 'DEMO', display_name: 'Ayesha Khan', user_id: '1007',
      device_event_time: '2026-10-20T09:00:00Z', punch_time_cnic: 'SAME_AS_CURRENT', cnic_choices: [], needs_confirmation: null, default_cnic_choice: null,
      current_cnic_masked: '35202-1234567-1', punch_time_cnic_masked: '35202-1234567-1',
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith('/preview') ? json({ rows: [row], missing_event_ids: [], counts: {} }) : json({ rows: [] })))
    const event = { id: 1, event_uid: 'e-1', user_id: '1007', display_name: 'Ayesha Khan', device_event_time: row.device_event_time, device_serial: 'DEMO' }
    render(<DirectOrdsSend selected={[event] as never} clearSelection={vi.fn()} refresh={vi.fn()} openRequest={0} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 punch' }))
    const reason = screen.getByLabelText('Reason for sending') as HTMLTextAreaElement
    expect(reason.disabled).toBe(false)
    await waitFor(() => expect(reason.disabled).toBe(true))
    expect((screen.getByLabelText('Administrator password') as HTMLInputElement).disabled).toBe(true)
    expect(hint()).toBeUndefined()
  })

  it('the source exception window and the quarantine window say how many letters the reason still needs', async () => {
    const row = {
      id: 5, job_id: 'job-1', connector_id: 'connector-one', zone_id: 'ZONE-ONE', display_name: 'ZONE-TEST-01', terminal_serial: 'TEST0000001', ordinal: 7,
      disposition: 'INVALID_TIME', source_condition: null, cursor_advanced: false, source_committed_cursor: 6, review_state: 'OPEN', reviews: [],
      raw_record_digest: 'a'.repeat(64), evidence_available: true, observed_at: '2026-10-10T08:00:00Z', parsed_fields: {},
    }
    const quarantined = {
      id: 91, receipt_id: 'receipt-91', connector_id: 'connector-one', device_id: '1', display_name: 'ZONE-TEST-01', zone_id: 'ZONE-ONE', item_index: 1,
      error_code: 'VALIDATION_ERROR', error_path: null, payload_digest: 'a'.repeat(64), review_state: 'OPEN', observed_at: '2026-10-10T08:00:00Z', evidence_available: true,
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path === '/api/v1/source-exceptions/5') return json(row)
      if (path === '/api/v1/source-exceptions') return json({ rows: [row], next_cursor: null, filtered_total: 1, totals: { all: 1, open: 1, reviewed: 0, invalid_time: 1, malformed: 0, affected_terminals: 1 } })
      if (path === '/api/v1/attendance-quarantine') return json({ rows: [quarantined], totals: { all: 1, open: 1 }, filtered_total: 1, next_cursor: null })
      if (path === '/api/v1/alerts') return json({ rows: [], next_cursor: null, totals: { all: 0, open: 0, acknowledged: 0, resolved: 0 } })
      return json({ detail: 'Not found' }, 404)
    }))
    const check = () => {
      type('Audited reason', 'Seen it')
      type('Administrator password', 'typed-in-test')
      expect(hint()).toBe('The reason needs 3 more letters.')
      type('Audited reason', 'Seen it today')
      expect(hint()).toBe('')
    }
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    render(<ReconciliationView devices={[device]} revision={0} toast={toast} />)
    expect(await screen.findByText(/Rows with a wrong time or damaged data can be marked as reviewed\./)).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: /^Inspect / }))
    await screen.findByLabelText('Audited reason')
    check()
    cleanup()
    render(<AlertsView devices={[]} toast={toast} revision={0} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Review' }))
    check()
  })
})

describe('Enter does the same as the button', () => {
  it('Revoke signed release: Enter sends it once, a short reason and “Keep” send nothing', async () => {
    const release = {
      release_id: 'zkt-new', version: '2.8.2', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64), application_sha256: 'c'.repeat(64),
      image_size: 1_572_864, state: 'AVAILABLE', partition_layout: 'zone-lite-ota-v1', signing_key_id: 'production-key', published_at: '2026-10-28T08:00:00Z',
      revoked_at: null, revoked_by: null, hil_target_mac: null, current: true,
    } as FirmwareRelease
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') return new Promise<Response>(() => {})
      const list = String(input).includes('/campaigns')
      return json({ enabled: true, hil_enabled: true, rows: list ? [] : [release], next_cursor: null, filtered_total: list ? 0 : 1,
        totals: list ? { campaigns: { all: 0 }, deployments: { all: 0 }, archived_campaigns: 0 } : { all: 1, available: 1, hil_only: 0, revoked: 0 } })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<FirmwareView devices={[]} revision={0} toast={toast} section="releases" onSection={vi.fn()} />)
    const open = async () => {
      fireEvent.click((await screen.findAllByRole('button', { name: /Revoke release/ }))[0])
      return screen.getByRole('dialog', { name: /^Revoke ZKT/ })
    }
    await open()
    type('Audited revocation reason', 'Too short')
    type('Administrator password', 'typed-in-test')
    expect(hint()).toBe('The reason needs 1 more letter.')
    pressEnter(screen.getByLabelText('Administrator password'))
    expect(posts(fetchMock, '/revoke')).toHaveLength(0)
    type('Audited revocation reason', 'Fails its boot check')
    fireEvent.click(screen.getByRole('button', { name: 'Keep release available' }))
    expect(posts(fetchMock, '/revoke')).toHaveLength(0)
    await open()
    type('Audited revocation reason', 'Fails its boot check')
    type('Administrator password', 'typed-in-test')
    pressEnter(screen.getByLabelText('Administrator password'))
    expect(posts(fetchMock, '/revoke')).toHaveLength(1)
    expect((screen.getByRole('button', { name: 'Revoking…' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('Revoke companion: Enter sends it, “Keep companion” does not', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    const companion = {
      companion_id: 'mac-1', platform: 'macos-arm64', application_version: '1.2.0', paired: true, revoked: false, online: true,
      update_required: false, paired_operator: 'admin', paired_at: null, last_contact_at: null,
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (init?.method === 'POST') return new Promise<Response>(() => {})
      if (path.includes('/capabilities')) return json({ enabled: true, supported_platforms: ['macos-arm64'], hardware_profile: 'esp32s3-n16r8', companion_min_version: '1.0.0', latest_bundle: null, can_start: false })
      if (path.includes('/companions')) return json({ rows: [companion] })
      if (path.includes('/sessions')) return json({ rows: [], next_cursor: null, filtered_total: 0 })
      return json({ detail: 'Not found' }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)
    const router = createMemoryRouter([{ path: '/', element: <FirmwareProvisioning revision={0} toast={toast} username="admin" onSection={vi.fn()} /> }])
    render(<RouterProvider router={router} />)
    const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
    await open()
    type('Administrator password', 'typed-in-test')
    fireEvent.click(screen.getByRole('button', { name: 'Keep companion' }))
    expect(posts(fetchMock, '/revoke')).toHaveLength(0)
    await open()
    type('Administrator password', 'typed-in-test')
    pressEnter(screen.getByLabelText('Administrator password'))
    expect(posts(fetchMock, '/revoke')).toHaveLength(1)
  })

  it('Reveal protected bytes: Enter asks once, not before the reason is long enough', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/reveal')
      ? new Promise<Response>(() => {})
      : json({ divergence_id: 'd-1', job_id: 'job-1', ordinal: 5, state: 'OPEN', old_disposition: null, new_disposition: null, old_raw_digest: 'a', new_raw_digest: 'b', observations: [], evidence_available: true }))
    vi.stubGlobal('fetch', fetchMock)
    render(<ReconciliationDivergenceDrawer divergenceId="d-1" onClose={vi.fn()} toast={toast} />)
    await screen.findByLabelText('Audited reason')
    type('Administrator password', 'typed-in-test')
    pressEnter(screen.getByLabelText('Administrator password'))
    expect(posts(fetchMock, '/reveal')).toHaveLength(0)
    expect(hint()).toBe('The reason needs 10 more letters.')
    type('Audited reason', 'Checking a changed record')
    pressEnter(screen.getByLabelText('Administrator password'))
    expect(posts(fetchMock, '/reveal')).toHaveLength(1)
  })
})

describe('Users page', { timeout: 20_000 }, () => {
  const show = (changes: Partial<Device> = {}, rows = [user]) => {
    const row = { ...device, ...changes } as Device
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (init?.method === 'POST') return new Promise<Response>(() => {})
      return json(path.endsWith('/devices/connector-one') ? row
        : path.endsWith('/historical-identities') ? { totals: { unresolved_events: 0, candidate_users: 0 }, rows: [], unassigned_groups: [] }
          : path.endsWith('/identity-conflicts') ? { unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] }
            : path.endsWith('/user-deletion-jobs/latest') ? { job: null } : { rows, next_cursor: null })
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<UsersView devices={[row]} selectedDeviceId="connector-one" onSelectDevice={vi.fn()} revision={0} toast={toast} refreshFleet={async () => undefined} />)
    return fetchMock
  }

  it('Revoke access: the phone writes capitals, a space at the end is fine and Enter sends it', async () => {
    const fetchMock = show({ active_lease: { lease_id: 'lease-one', state: 'ACTIVE', expires_at: '2099-11-04T09:25:42Z' } as unknown as Device['active_lease'] })
    fireEvent.click(await screen.findByRole('button', { name: /^Revoke/ }))
    const phrase = screen.getByLabelText(/REVOKE ACCESS/)
    expect(phrase.getAttribute('autocapitalize')).toBe('characters')
    expect(phrase.getAttribute('autocorrect')).toBe('off')
    pressEnter(phrase)
    expect(posts(fetchMock, '/revoke')).toHaveLength(0)
    fireEvent.change(phrase, { target: { value: 'REVOKE ACCESS ' } })
    pressEnter(phrase)
    expect(posts(fetchMock, '/revoke')).toHaveLength(1)
  })

  it('says why “Sync from terminal” is grey only while the machine is not connected', async () => {
    show({ connected: false, state: 'OFFLINE' })
    const sync = await screen.findByRole('button', { name: /Sync from terminal/ })
    expect(document.getElementById(sync.getAttribute('aria-describedby')!)?.textContent).toMatch(/Sync is off: the terminal is not connected\.$/)
    cleanup()
    show()
    expect((await screen.findByRole('button', { name: /Sync from terminal/ })).getAttribute('aria-describedby')).toBeNull()
    expect(screen.queryByText(/Sync is off/)).toBeNull()
  })

  it('“Clear selection” gives the keyboard back to the box above the list', async () => {
    show()
    fireEvent.click(await screen.findByRole('checkbox', { name: /Ayesha Khan/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByLabelText('Select eligible users in this view'))
  })

  it('the search boxes can be emptied with the small cross and are not corrected by a phone', async () => {
    show()
    const search = await screen.findByRole('searchbox', { name: /Search user name, user ID, or UID/i })
    expect(search.getAttribute('autocorrect')).toBe('off')
    expect(search.getAttribute('autocapitalize')).toBe('none')
    const cnic = screen.getByRole('searchbox', { name: /Exact CNIC search/ })
    expect(cnic.getAttribute('inputmode')).toBe('numeric')
    fireEvent.click(screen.getByRole('button', { name: /Change terminal/ }))
    const machines = await screen.findByRole('searchbox', { name: 'Search terminals' })
    fireEvent.keyDown(machines, { key: 'Escape' })
    expect(screen.queryByRole('searchbox', { name: 'Search terminals' })).toBeNull()
  })
})

describe('the shared window', () => {
  const frame = () => act(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()) }))
  const show = (fine: boolean, loading = false) => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: fine && query === '(pointer: fine)' })))
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: (x: number) =>
      [...document.querySelectorAll('input, textarea')].find((item) => item.getBoundingClientRect().left === x) || null })
    render(<Dialog titleId="t" title="Test" onClose={vi.fn()}><form className="dialog-body">{loading && <p data-loading>Checking…</p>}
      <input aria-label="Tick" type="checkbox" /><select aria-label="Role"><option>One</option></select>
      <input aria-label="Filled" defaultValue="Ayesha" /><input aria-label="Grey" disabled />
      <input aria-label="Below the edge" /><input aria-label="Empty" />
      <footer className="dialog-actions"><button className="button" type="button">Send</button></footer>
    </form></Dialog>)
    // Every box has its own place; one of them is behind the button bar.
    document.querySelectorAll<HTMLElement>('input, textarea').forEach((item, index) => {
      item.getBoundingClientRect = () => ({ left: item.getAttribute('aria-label') === 'Below the edge' ? NaN : index + 1, top: 0, width: 0, height: 0 }) as DOMRect
    })
  }

  it('on a computer the first empty box in sight is ready for typing', async () => {
    show(true)
    await frame()
    expect(document.activeElement).toBe(screen.getByLabelText('Empty'))
  })

  it('while a list above the boxes still loads, the box that will slide away is not chosen', async () => {
    show(true, true)
    await frame()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close dialog' }))
  })

  it('on a phone the X keeps the keyboard, as before', async () => {
    show(false)
    await frame()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close dialog' }))
  })

  it('a pressed button keeps its width, so “Cancel” beside it stays in place', () => {
    show(false)
    const button = screen.getByRole('button', { name: 'Send' })
    Object.defineProperty(button, 'offsetWidth', { configurable: true, value: 150 })
    fireEvent.click(button)
    expect(button.style.minWidth).toBe('150px')
  })
})

it('phone notifications: “none sent yet” until the first one', () => {
  const summary = {
    mode: 'ALL', state: 'OK', pilot_zone_count: 0, pilot_cnic_count: 0, punch_policy: 'ALL_PUNCHES', last_success_at: null, oldest_pending_age_seconds: 0,
    preferred_host: 'PRIMARY', last_24h: { notified: 0, pending: 0, retrying: 0, failed: 0, not_sent: 0 },
  } as unknown as CheckinNotificationOverview
  render(<CheckinNotifySummary summary={summary} toast={toast} onChanged={vi.fn()} />)
  expect(screen.getByText('Last 24 h · none sent yet')).toBeTruthy()
})

it('writes one and many correctly, with commas in long numbers', () => {
  expect(plural(0, 'user')).toBe('0 users')
  expect(plural(1, 'user')).toBe('1 user')
  expect(plural(1234, 'user')).toBe('1,234 users')
  const buckets = [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  expect(captureLatencyLabel({ schema_version: 1, samples: 1, max_ms: 4, saturated: false, buckets } as Parameters<typeof captureLatencyLabel>[0])).toBe('p99 ≤ 4 ms · 1 complete sample')
})
