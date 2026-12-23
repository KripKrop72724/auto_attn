import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandProgress, useToast } from '../App'
import type { Command, Device, DeviceUser, HistoricalIdentityCandidate } from '../types'
import { HistoricalIdentityResolutionDialog, UserOperationDialog } from './Users'
import { UsersView } from './UsersWorkspace'

const CNIC = '3520212345671'

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad',
  device_id: '1', display_name: 'ZONE-TEST-01', state: 'ONLINE', connected: true, firmware_version: '2.8.2',
  onboarding_generation: 1, last_onboarded_at: null, last_seen_at: '2026-08-12T10:00:00Z', current_activity: null, last_error_code: null,
  zkt: {
    serial: 'TEST-0001', expected_serial: 'TEST-0001', online: true, connection_state: 'ONLINE', certification_state: 'CERTIFIED',
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
    snapshot_complete: true, writes_disabled_reason: null, user_count: 1,
  },
} as unknown as Device

const person = {
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Ayesha Khan', cnic_masked: '35202-1234567-1', cnic: CNIC,
  cnic_available: true, identity_complete: true, identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE', row_version: 3,
  observed_at: '2026-08-12T08:00:00Z', machine_name_preview: `Ayesha-${CNIC}`, current_command_state: null, read_only: false,
} as DeviceUser

const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })

function stubFetch({ search = { rows: [], limit: 20 } as unknown, groups = [] as unknown[] } = {}) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.endsWith('/api/v2/people/search')) return answer(search)
    if (path.endsWith('/admin-leases') && init?.method === 'POST') return answer({ command: { command_id: 'lease-one', type: 'GRANT_TEMP_ADMIN', status: 'QUEUED' } })
    if (path.endsWith('/api/v1/devices/connector-one')) return answer(device)
    if (path.includes('/identity-conflicts')) return answer({ unresolved_groups: groups.length, resolved_groups: 0, raw_duplicate_groups: groups.length, groups })
    if (path.includes('/historical-identities')) return answer({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
    if (path.includes('/user-deletion-jobs/latest')) return answer({ job: null })
    if (path.includes('/api/v2/devices/connector-one/users')) {
      const q = new URL(path, 'https://add.test').searchParams.get('q')
      return answer({ rows: !q || q === '1007' ? [person] : [], next_cursor: null, device })
    }
    return answer({ rows: [] })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

function Page({ devices = [device] }: { devices?: Device[] }) {
  const toast = useToast()
  return <UsersView devices={devices} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />
}

const bigBox = () => screen.getByLabelText(/Search user name, user ID, or UID/i)
const cnicBox = () => screen.getByLabelText(/Exact CNIC search/i)
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } })
const searches = (mock: ReturnType<typeof stubFetch>) => mock.mock.calls
  .filter(([input]) => String(input).endsWith('/api/v2/people/search')).map(([, init]) => JSON.parse(String(init?.body)))
const addresses = (mock: ReturnType<typeof stubFetch>) => mock.mock.calls.map(([input]) => decodeURIComponent(String(input))).join('\n')

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('CNIC search on Users', () => {
  it.each(['35202-1234567-1', CNIC, ' 35202 1234567 1 '])('finds a CNIC typed in the main search box: %s', async (typed) => {
    const mock = stubFetch({ search: { rows: [{ connector_id: 'connector-one', user_id: '1007' }], limit: 20 } })
    render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    type(bigBox(), typed)
    // The search asks only for the open machine, so a backup machine finds its own people too.
    await waitFor(() => expect(searches(mock)).toContainEqual({ q: CNIC, connector_id: 'connector-one' }))
    await waitFor(() => expect(addresses(mock)).toContain('q=1007'))
    expect(await screen.findByRole('article', { name: /Ayesha Khan/i })).toBeTruthy()
    expect(addresses(mock)).not.toMatch(/35202/)
  })

  it('never puts the CNIC into an address, also when nobody has it', async () => {
    const mock = stubFetch({ search: { rows: [], elsewhere: [], limit: 20 } })
    render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    type(bigBox(), '35202-1234567-1')
    expect(await screen.findByText('No users match this directory view.')).toBeTruthy()
    expect(screen.queryByText(/ADD did not find this CNIC/)).toBeNull()
    expect(addresses(mock)).not.toMatch(/35202/)
  })

  it('takes a user ID of 13 digits from an address as a user ID', async () => {
    window.history.replaceState(null, '', '/users?user_id=9000012345678')
    const mock = stubFetch()
    render(<Page />)
    await waitFor(() => expect(addresses(mock)).toContain('q=9000012345678'))
    expect(searches(mock)).toEqual([])
  })

  it('says on which terminal a CNIC is when it is not on this one', async () => {
    const other = { ...device, connector_id: 'connector-two', display_name: 'ZONE-TEST-02' }
    stubFetch({ search: { rows: [], elsewhere: [{ connector_id: 'connector-two', user_id: '44' }, { connector_id: 'connector-spare', user_id: '9', is_spare: true }], limit: 20 } })
    render(<Page devices={[device, other]} />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    type(cnicBox(), CNIC)
    expect((await screen.findByText(/ADD did not find this CNIC/)).textContent).toBe(
      'ADD did not find this CNIC on this terminal. It is on ZONE-TEST-02 (user 44). Press Change terminal above to go there.')
    type(cnicBox(), '')
    await waitFor(() => expect(screen.queryByText(/ADD did not find this CNIC/)).toBeNull())
  })

  it('names at most three terminals', async () => {
    stubFetch({ search: { rows: [], elsewhere: ['A', 'B', 'C', 'D'].map((name, index) => ({ connector_id: `connector-${name}`, friendly_name: `Office ${name}`, user_id: String(index + 1) })), limit: 20 } })
    render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/i })
    type(bigBox(), CNIC)
    expect((await screen.findByText(/ADD did not find this CNIC/)).textContent).toContain(
      'It is on Office A (user 1), Office B (user 2), Office C (user 3) and other terminals. Press')
  })
})

describe('Same CNIC on several people', () => {
  const group = (classification: string, recommended_action: string) => ({
    group_token: classification, cnic_masked: '35202-1234567-1', classification, recommended_action, status: 'UNRESOLVED',
    resolution_id: null, resolution_created_at: null, resolution_reason: null, members: [],
  })

  it('says how alike the names are and leaves the decision to HR', async () => {
    stubFetch({ groups: [
      group('EXACT_NAME_MATCH', 'CONFIRM_SAME_EMPLOYEE'), group('POSSIBLE_NAME_VARIANT', 'HR_IDENTITY_REVIEW'),
      group('MIXED_NAMES_HIGH_RISK', 'HR_IDENTITY_REVIEW'),
    ] })
    render(<Page />)
    fireEvent.click(await screen.findByRole('tab', { name: /Identity Review3/i }))
    const cards = [...screen.getByRole('tabpanel').querySelectorAll('.identity-review-card')].map((card) =>
      [card.querySelector('header small')?.textContent, card.querySelector('footer small')?.textContent])
    expect(cards).toEqual([
      ['Same name', 'Probably one person added twice. If HR agrees, confirm it.'],
      ['Names look alike. Check with HR', 'Ask HR whose CNIC this is, then correct the wrong one.'],
      ['Different names. Check with HR first', 'Ask HR whose CNIC this is, then correct the wrong one.'],
    ])
  })
})

describe('Windows of Users', () => {
  function HrForm({ name }: { name: string }) {
    const toast = useToast()
    const candidate = {
      source_user_key: null, source_kind: 'EVENT_GROUP', group_token: 'a'.repeat(64), uid: '77', user_id: '4900', display_name: name,
      row_version: null, event_count: 2, first_event_at: null, last_event_at: null, resolution_path: 'HR_DIRECTORY_EVENT_GROUP', operator_actionable: true,
    } as unknown as HistoricalIdentityCandidate
    return <HistoricalIdentityResolutionDialog state={{ candidate }} device={device} onClose={() => {}} onComplete={async () => {}} toast={toast} />
  }

  it('leaves the HR name empty when ADD knows no name, and asks for it', () => {
    const mock = stubFetch()
    render(<HrForm name="Unknown historical user" />)
    expect((screen.getByLabelText('HR employee name') as HTMLInputElement).value).toBe('')
    type(screen.getByLabelText('Authoritative CNIC'), CNIC)
    type(screen.getByLabelText('HR employee ID'), '5294')
    fireEvent.click(screen.getByRole('button', { name: 'Save verified HR evidence' }))
    expect(screen.getByRole('alert').textContent).toContain('HR employee name is required.')
    expect(mock).not.toHaveBeenCalled()
  })

  it('still fills in a name the punches carry', () => {
    render(<HrForm name="Former Employee" />)
    expect((screen.getByLabelText('HR employee name') as HTMLInputElement).value).toBe('Former Employee')
  })

  it('sends the user ID with the request for enrollment access', async () => {
    const mock = stubFetch()
    function Lease() {
      const toast = useToast()
      return <UserOperationDialog state={{ mode: 'lease', user: person }} device={device} onClose={() => {}} onCommand={() => {}} toast={toast} />
    }
    render(<Lease />)
    type(screen.getByLabelText(/password/i), 'test-password')
    fireEvent.submit(screen.getByRole('dialog').querySelector('form')!)
    await waitFor(() => expect(mock.mock.calls.some(([input]) => String(input).endsWith('/admin-leases'))).toBe(true))
    const sent = mock.mock.calls.find(([input]) => String(input).endsWith('/admin-leases'))
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ uid: '7', user_id: '1007' })
  })
})

describe('Box of one deletion inside a deletion of several people', () => {
  const hint = 'To stop the others too, press “Cancel untouched users” on the Users page.'
  const box = (status: string, bulk_deletion?: boolean) => {
    const command = { command_id: 'command-one', type: 'DELETE_USER', status, created_at: '2026-08-12T10:00:00Z', expires_at: null, bulk_deletion } as Command
    return within(render(<CommandProgress command={command} onCancel={async () => {}} />).container)
  }

  it('says beside its Cancel how to stop the others', () => {
    expect(box('WAITING_FOR_DEVICE', true).getByText(hint)).toBeTruthy()
  })

  it('says nothing when it cannot be cancelled any more or is a single deletion', () => {
    expect(box('RUNNING', true).queryByText(hint)).toBeNull()
    expect(box('SUCCEEDED', true).queryByText(hint)).toBeNull()
    expect(box('WAITING_FOR_DEVICE', false).queryByText(hint)).toBeNull()
    expect(box('WAITING_FOR_DEVICE').queryByText(hint)).toBeNull()
  })
})
