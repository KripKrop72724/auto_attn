import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bulkDeletionConfirmation, useToast } from '../App'
import { operatorInitials } from '../AppShell'
import type { Device, DeviceUser, UserDeletionJob } from '../types'
import { BulkDeletionDialog, BulkDeletionProgress, UserOperationDialog } from './Users'
import { UsersView } from './UsersWorkspace'

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Zone One',
  device_id: '1', display_name: 'TEST-MACHINE-01', state: 'ONLINE', connected: true, firmware_version: '2.8.2',
  onboarding_generation: 2, last_onboarded_at: null, last_seen_at: '2026-12-04T05:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: {
    id: 1, serial: 'TEST0001', expected_serial: 'TEST0001', online: true, connection_state: 'ONLINE',
    certification_state: 'CERTIFIED', snapshot_complete: true, writes_disabled_reason: null, user_count: 2,
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true, name_bytes: 24 },
  },
} as unknown as Device
const user = (overrides: Partial<DeviceUser> = {}): DeviceUser => ({
  id: 1, user_key: 'user-one', uid: '7', user_id: '1034', display_name: 'Test Person',
  cnic_masked: '90000-1234567-1', cnic: '9000012345671', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, observed_at: '2026-12-04T04:00:00Z', machine_name_preview: 'Test Perso-9000012345671',
  current_command_state: null, read_only: false, ...overrides,
})
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

function stubPage(rows: DeviceUser[], selected = device) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.endsWith('/api/v1/devices/connector-one')) return response(selected)
    if (path.includes('/identity-conflicts')) return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (path.includes('/historical-identities')) return response({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
    if (path.includes('/user-deletion-jobs/latest')) return response({ job: null })
    if (path.includes('/devices/connector-one/users')) return response({ rows, next_cursor: null, device: selected })
    return response({ rows: [] })
  }))
}
function Page({ selected = device, revision = 0 }: { selected?: Device; revision?: number }) {
  const toast = useToast()
  return <UsersView devices={[selected]} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={revision} toast={toast} refreshFleet={async () => {}} />
}
function Window({ state, on = device }: { state: Parameters<typeof UserOperationDialog>[0]['state']; on?: Device }) {
  const toast = useToast()
  return <UserOperationDialog state={state} device={on} onClose={() => {}} onCommand={() => {}} toast={toast} />
}

beforeEach(() => { window.localStorage.clear(); window.history.replaceState(null, '', '/users/connector-one') })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('The phrase to type', () => {
  it('says the name of the machine, and “user” for one person', () => {
    expect(bulkDeletionConfirmation(1, 'TEST-MACHINE-01')).toBe('DELETE 1 USER FROM TEST-MACHINE-01')
    expect(bulkDeletionConfirmation(2, 'TEST-MACHINE-01')).toBe('DELETE 2 USERS FROM TEST-MACHINE-01')
  })

  it('names the machine for a permanent administrator and ignores a space at the end', async () => {
    const saves: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) saves.push(JSON.parse(String(init.body)))
      return response({ user: user(), command: { command_id: 'c', type: 'UPDATE_USER', status: 'QUEUED' } })
    }))
    render(<Window state={{ mode: 'edit', user: user() }} />)
    type(/Terminal role/, '14')
    type('Audited elevation reason', 'Needed for the machine.')
    type(/ELEVATE 1034 ON TEST-MACHINE-01/, 'ELEVATE 1034 ON TEST-MACHINE-01 ')
    type(/Confirm administrator password/, 'test-password')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm operation' }))
    await waitFor(() => expect(saves).toHaveLength(1))
    expect(saves[0].typed_confirmation).toBe('ELEVATE 1034 ON TEST-MACHINE-01')
  })
})

describe('Deleting several people', () => {
  it('lists one person on each line with the user ID and the full CNIC', () => {
    render(<BulkDeletionDialog users={[user(), user({ user_key: 'two', user_id: '1035', display_name: '', cnic_masked: null })]} device={device} onRevalidate={async () => ({ users: [], changed: false })} onClose={() => {}} onCreated={() => {}} />)
    const lines = within(screen.getByRole('list', { name: 'People to delete' })).getAllByRole('listitem')
    expect(lines.map((line) => [...line.children].map((part) => part.textContent))).toEqual([
      ['Test Person', 'User 1034', '90000-1234567-1'], ['No name on the terminal', 'User 1035', 'No CNIC'],
    ])
  })

  const job = {
    job_id: 'job-one', connector_id: 'connector-one', status: 'RUNNING', created_at: '2026-12-04T05:00:00Z', completed_at: null, items: [],
    counts: { requested: 2, succeeded: 0, pending: 2, failed: 0, canceled: 0, expired: 0 },
  } as unknown as UserDeletionJob
  const open = (onCancel: (password: string) => Promise<void>) => {
    render(<BulkDeletionProgress job={job} onCancel={onCancel} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel untouched users' }))
    return screen.getByLabelText('Administrator password to cancel') as HTMLInputElement
  }

  it('shows a refusal beside the password, and Enter sends it', async () => {
    const cancel = vi.fn(async () => { throw new Error('The machine is busy.') })
    const field = open(cancel)
    fireEvent.change(field, { target: { value: 'test-password' } })
    fireEvent.submit(field.form as HTMLFormElement)
    expect((await screen.findByRole('alert')).textContent).toBe('The machine is busy.')
    expect(cancel).toHaveBeenCalledWith('test-password')
    expect(field.value).toBe('test-password')
  })

  it('has a way back that forgets the password', () => {
    const cancel = vi.fn(async () => undefined)
    fireEvent.change(open(cancel), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: 'Keep deleting' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel untouched users' }))
    expect((screen.getByLabelText('Administrator password to cancel') as HTMLInputElement).value).toBe('')
    expect(cancel).not.toHaveBeenCalled()
  })

  it('does not keep the box and the password open for the next deletion', async () => {
    let latest = job
    stubPage([user()])
    const others = fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => String(input).includes('/user-deletion-jobs/') ? response({ job: latest }) : others(input, init)))
    const view = render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel untouched users' }))
    fireEvent.change(screen.getByLabelText('Administrator password to cancel'), { target: { value: 'test-password' } })
    latest = { ...job, job_id: 'job-two' }
    view.rerender(<Page revision={1} />)
    expect(await screen.findByRole('button', { name: 'Cancel untouched users' }, { timeout: 4000 })).toBeTruthy()
    expect(screen.queryByLabelText('Administrator password to cancel')).toBeNull()
  })
})

describe('Words on Users', () => {
  it('says that a person without a CNIC needs one now', () => {
    render(<Window state={{ mode: 'edit', user: user({ cnic_masked: null, cnic: null, cnic_available: false, identity_complete: false }) }} />)
    expect(screen.getByText('This person has no CNIC yet. Type the CNIC from the ID card.')).toBeTruthy()
    cleanup()
    render(<Window state={{ mode: 'edit', user: user() }} />)
    expect(screen.queryByText(/This person has no CNIC yet/)).toBeNull()
  })

  it('says what enrollment access does', () => {
    render(<Window state={{ mode: 'lease', user: user() }} />)
    expect(screen.getByText('Enrollment access: Test Person becomes administrator only on TEST-MACHINE-01. The access ends by itself after 10 minutes, even if ADD is offline.')).toBeTruthy()
  })

  it.each([
    ['FULL_USER_SNAPSHOT_REQUIRED', 'ADD has not read all users of this machine yet. Press Sync from terminal. If this text stays, tell IT.'],
    ['DUPLICATE_SERIAL', 'Another device in ADD already uses this serial number. Open this device in Fleet to see what to do.'],
    ['SOMETHING_NEW', 'ADD has not finished checking this machine yet. Try again in a few minutes. If this text stays, tell IT.'],
  ])('says what to do when users cannot be changed (%s)', async (code, words) => {
    const blocked = { ...device, zkt: { ...device.zkt!, certification_state: 'READ_ONLY', writes_disabled_reason: code, capabilities: {} } } as Device
    stubPage([user()], blocked)
    render(<Page selected={blocked} />)
    await screen.findByRole('article', { name: /Test Person/ })
    expect(screen.getAllByText(words, { exact: false }).length).toBeGreaterThan(0)
    expect(document.body.textContent).toContain('Users of this machine cannot be changed from ADD right now.')
  })

  it('uses the words of the list on the chip of the CNIC filter', async () => {
    stubPage([user()])
    render(<Page />)
    await screen.findByRole('article', { name: /Test Person/ })
    const select = [...document.querySelectorAll('select')].find((item) => within(item).queryByRole('option', { name: 'CNIC missing or unresolved' })) as HTMLSelectElement
    fireEvent.change(select, { target: { value: 'MISSING' } })
    expect(await screen.findByRole('button', { name: /Identity: CNIC missing or unresolved/ })).toBeTruthy()
  })

  it('tells a screen reader that a search found no terminal', async () => {
    stubPage([user()])
    render(<Page />)
    await screen.findByRole('article', { name: /Test Person/ })
    fireEvent.click(document.querySelector('.terminal-picker [aria-haspopup="listbox"]') as HTMLElement)
    expect(await screen.findByRole('listbox', { name: 'Authorized terminals' })).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Search terminals'), { target: { value: 'no such machine' } })
    expect(await screen.findByRole('status', { name: 'Authorized terminals' })).toBeTruthy()
    expect(screen.queryByRole('listbox', { name: 'Authorized terminals' })).toBeNull()
  })

  it('makes the initials from the first and last name', () => {
    expect(operatorInitials('Test Person')).toBe('TP')
    expect(operatorInitials('T.Person-')).toBe('TP')
    expect(operatorInitials('(Test) Person')).toBe('TP')
    expect(operatorInitials('Émile Ünal')).toBe('ÉÜ')
    expect(operatorInitials('Test')).toBe('TE')
    expect(operatorInitials('')).toBe('?')
    stubPage([user(), user({ id: 2, user_key: 'two', user_id: '1035', display_name: '' })])
    render(<Page />)
    return waitFor(() => expect([...document.querySelectorAll('.user-directory-row .avatar')].map((item) => item.textContent)).toEqual(['TP', '?']))
  })
})
