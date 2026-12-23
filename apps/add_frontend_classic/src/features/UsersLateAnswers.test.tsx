import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Command, Device, DeviceUser } from '../types'
import { UsersView } from './UsersWorkspace'

const machine = (connector_id: string, display_name: string, more: Record<string, unknown> = {}) => ({
  connector_id, hardware_id: `hw-${connector_id}`, zone_id: 'ZONE-ONE', zone_name: 'Islamabad', device_id: '1', display_name,
  state: 'ONLINE', connected: true, firmware_version: '2.8.2', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: '2026-08-12T10:00:00Z', current_activity: null, last_error_code: null,
  zkt: {
    serial: 'TEST-0001', expected_serial: 'TEST-0001', online: true, connection_state: 'ONLINE', certification_state: 'CERTIFIED',
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
    snapshot_complete: true, writes_disabled_reason: null, user_count: 1, ...more,
  },
}) as unknown as Device
const one = machine('connector-one', 'ZONE-TEST-01')
const two = machine('connector-two', 'ZONE-TEST-02')

const person = (more: Partial<DeviceUser> = {}) => ({
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Ayesha Khan', cnic_masked: '35202-1234567-1', cnic: '3520212345671',
  cnic_available: true, identity_complete: true, identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE', row_version: 3,
  observed_at: '2026-08-12T08:00:00Z', machine_name_preview: 'Ayesha-3520212345671', current_command_state: null, read_only: false, ...more,
}) as DeviceUser
const people: Record<string, DeviceUser> = {
  'connector-one': person(),
  'connector-two': person({ user_key: 'user-two', user_id: '2002', display_name: 'Bilal Ahmed' }),
}

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const pause = (ms: number) => act(async () => { await new Promise((resolve) => { window.setTimeout(resolve, ms) }) })

/** `special` answers first; everything it leaves is a quiet machine with one person. */
function stubFetch(special: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined = () => undefined, machines = [one, two]) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'https://add.test').pathname
    const reply = special(path, init)
    if (reply) return reply
    const found = machines.find((device) => path === `/api/v1/devices/${device.connector_id}`)
    if (found) return answer(found)
    if (path.endsWith('/identity-conflicts')) return answer({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (path.endsWith('/historical-identities')) return answer({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
    if (path.endsWith('/user-deletion-jobs/latest')) return answer({ job: null })
    if (path.endsWith('/users')) return answer({ rows: [people[path.split('/')[4]]], next_cursor: null })
    return answer({ rows: [] })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

function Page({ id = 'connector-one', machines = [one, two] }: { id?: string; machines?: Device[] }) {
  const toast = useToast()
  return <>
    <UsersView devices={machines} selectedDeviceId={id} onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />
    {toast.toast && <div data-testid="toast" className={toast.toast.kind}>{toast.toast.text}</div>}
  </>
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/') })

it('turns the red “did not answer” into the good news when the list arrives after the time limit', { timeout: 15_000 }, async () => {
  const sync = { command_id: 'sync-one', type: 'REFRESH_USERS', created_at: '2026-12-04T05:00:00Z', expires_at: null } as unknown as Command
  let status = 'RUNNING'
  let received: string | null = null
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  stubFetch((path) => {
    if (path.endsWith('/users/refresh')) return answer({ ...sync, status })
    if (path.endsWith('/commands/sync-one')) {
      status = 'EXPIRED'
      return answer({ ...sync, status, error_code: 'COMMAND_EXPIRED', dispatched_at: '2026-12-04T05:00:10Z' })
    }
    if (path !== '/api/v1/devices/connector-one' || status !== 'EXPIRED') return undefined
    return held.then(() => { received = '2026-12-04T05:09:00Z'; return answer(machine('connector-one', 'ZONE-TEST-01', { identity_snapshot_received_at: received })) })
  })
  render(<Page />)
  await screen.findByRole('article', { name: /Ayesha Khan/ })
  fireEvent.click(screen.getByRole('button', { name: /Sync from terminal/ }))
  await waitFor(() => expect(screen.getByTestId('toast').textContent).toContain('did not answer in time'), { timeout: 5000 })
  expect(screen.getByTestId('toast').className).toBe('error')
  await act(async () => { release() })
  await waitFor(() => expect(screen.getByTestId('toast').textContent).toBe('Refresh users is done. The machine confirmed it.'))
  expect(screen.getByTestId('toast').className).toBe('notice')
})

it('never puts the people of the machine before on the page of another machine', async () => {
  let refuse: (value: Response) => void = () => {}
  const mock = stubFetch((_path, init) => init?.method === 'PATCH' ? new Promise<Response>((resolve) => { refuse = resolve }) : undefined)
  const view = render(<Page />)
  await screen.findByRole('article', { name: /Ayesha Khan/ })
  fireEvent.click(screen.getByRole('button', { name: 'Edit Ayesha Khan' }))
  fireEvent.change(await screen.findByLabelText('Full canonical name'), { target: { value: 'Ayesha Noor' } })
  fireEvent.change(screen.getByLabelText(/Confirm administrator password/), { target: { value: 'test-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm operation' }))
  view.rerender(<Page id="connector-two" />)
  await screen.findByRole('article', { name: /Bilal Ahmed/ })
  const before = mock.mock.calls.length
  // This refusal reads the list of the first machine again.
  await act(async () => { refuse(answer({ detail: 'User changed since it was loaded. Refresh and retry.' }, 409)) })
  await pause(100)
  expect(screen.queryByRole('article', { name: /Ayesha Khan/ })).toBeNull()
  expect(screen.getByRole('article', { name: /Bilal Ahmed/ })).toBeTruthy()
  expect(mock.mock.calls.slice(before).filter(([input]) => String(input).includes('connector-one'))).toHaveLength(0)
})

it('keeps the card of a late revoke off the page of another machine', async () => {
  const lent = { ...one, active_lease: { lease_id: 'lease-one', user_id: '1007', user_display_name: 'Ayesha Khan', state: 'ACTIVE', expires_at: '2099-01-01T00:00:00Z' } } as unknown as Device
  let send: (value: Response) => void = () => {}
  stubFetch((path) => path.endsWith('/revoke') ? new Promise<Response>((resolve) => { send = resolve }) : undefined, [lent, two])
  const view = render(<Page machines={[lent, two]} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke access' }))
  fireEvent.change(screen.getByLabelText(/REVOKE ACCESS/), { target: { value: 'REVOKE ACCESS' } })
  fireEvent.submit(document.querySelector('.dialog-panel form') as HTMLFormElement)
  view.rerender(<Page id="connector-two" machines={[lent, two]} />)
  await screen.findByRole('article', { name: /Bilal Ahmed/ })
  await act(async () => { send(answer({ command: { command_id: 'revoke-one', type: 'REVOKE_TEMP_ADMIN', status: 'QUEUED', created_at: '2026-12-04T05:00:00Z', expires_at: null } })) })
  await pause(50)
  expect(document.querySelector('.command-progress')).toBeNull()
})

it('says so when the two search boxes hold two different CNICs', async () => {
  stubFetch((path) => path.endsWith('/people/search') ? answer({ rows: [], limit: 20 }) : undefined)
  render(<Page />)
  await screen.findByRole('article', { name: /Ayesha Khan/ })
  const big = screen.getByLabelText(/Search user name, user ID, or UID/i)
  fireEvent.change(big, { target: { value: '35202-1234567-1' } })
  const small = screen.getByLabelText(/Exact CNIC search/i)
  fireEvent.change(small, { target: { value: '3520212345671' } })
  expect(screen.queryByText(/Two different CNICs/)).toBeNull()
  fireEvent.change(small, { target: { value: '3520212345689' } })
  expect(screen.getByText('Two different CNICs are typed. The list shows only 35202-1234568-9.')).toBeTruthy()
  fireEvent.change(big, { target: { value: 'Ayesha' } })
  expect(screen.queryByText(/Two different CNICs/)).toBeNull()
})

it('keeps “Delete user safely” grey for a person without a name until the user ID is typed', async () => {
  stubFetch((path) => path === '/api/v2/devices/connector-one/users' ? answer({ rows: [person({ display_name: '' })], next_cursor: null }) : undefined)
  render(<Page />)
  await screen.findByRole('article', { name: /No name on the terminal/ })
  fireEvent.click(screen.getByRole('button', { name: 'More actions for user 1007' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete user 1007' }))
  const box = await screen.findByLabelText('Type “1007”')
  fireEvent.change(screen.getByLabelText(/Confirm administrator password/), { target: { value: 'test-password' } })
  const button = screen.getByRole('button', { name: 'Delete user safely' }) as HTMLButtonElement
  expect(button.disabled).toBe(true)
  fireEvent.change(box, { target: { value: ' ' } })
  expect(button.disabled).toBe(true)
  fireEvent.change(box, { target: { value: '1007' } })
  expect(button.disabled).toBe(false)
})

it('shows the people of the newest search when a request ends after the search was changed', { timeout: 15_000 }, async () => {
  const sync = { command_id: 'sync-two', type: 'REFRESH_USERS', created_at: '2026-12-04T05:00:00Z', expires_at: null } as unknown as Command
  let finish: (value: Response) => void = () => {}
  let checks = 0
  stubFetch((path) => {
    if (path.endsWith('/users/refresh')) return answer({ ...sync, status: 'RUNNING' })
    if (path.endsWith('/commands/sync-two')) { checks += 1; return new Promise<Response>((resolve) => { finish = resolve }) }
    return undefined
  })
  const plain = globalThis.fetch
  const both = [person(), person({ id: 2, user_key: 'user-three', user_id: '1008', display_name: 'Bilal Ahmed' })]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname !== '/api/v2/devices/connector-one/users') return plain(input, init)
    const q = url.searchParams.get('q')?.toLowerCase() || ''
    return answer({ rows: both.filter((row) => row.display_name.toLowerCase().includes(q)), next_cursor: null })
  }))
  render(<Page />)
  await screen.findByRole('article', { name: /Ayesha Khan/ })
  fireEvent.click(screen.getByRole('button', { name: /Sync from terminal/ }))
  await waitFor(() => expect(checks).toBe(1), { timeout: 5000 })
  // The question about the request is still on its way while somebody searches.
  fireEvent.change(screen.getByLabelText(/Search user name, user ID, or UID/i), { target: { value: 'Bilal' } })
  await waitFor(() => expect(screen.queryByRole('article', { name: /Ayesha Khan/ })).toBeNull(), { timeout: 3000 })
  await act(async () => { finish(answer({ ...sync, status: 'SUCCEEDED' })) })
  await pause(100)
  expect(screen.getByRole('article', { name: /Bilal Ahmed/ })).toBeTruthy()
  expect(screen.queryByRole('article', { name: /Ayesha Khan/ })).toBeNull()
})

it('switches “Load more” off while another list is on its way', async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let lists = 0
  stubFetch((path) => {
    if (path !== '/api/v2/devices/connector-one/users') return undefined
    lists += 1
    const reply = answer({ rows: [person()], next_cursor: 1 })
    return lists === 1 ? reply : held.then(() => reply)
  })
  render(<Page />)
  const more = await screen.findByRole('button', { name: 'Load more terminal users' }) as HTMLButtonElement
  expect(more.disabled).toBe(false)
  fireEvent.change(screen.getByLabelText('User role'), { target: { value: '0' } })
  await waitFor(() => expect(lists).toBe(2))
  expect(more.disabled).toBe(true)
  await act(async () => { release() })
  await waitFor(() => expect((screen.getByRole('button', { name: 'Load more terminal users' }) as HTMLButtonElement).disabled).toBe(false))
})

it('leaves a running deletion on its page when the late answer belongs to another machine', async () => {
  const job = (id: string, connector_id: string) => ({
    job_id: id, connector_id, status: 'RUNNING', reason: 'Left the office', created_at: '2026-12-04T05:00:00Z', completed_at: null,
    counts: { requested: 1, succeeded: 0, pending: 1, failed: 0, canceled: 0, expired: 0 }, items: [],
  })
  let cancelled: (value: Response) => void = () => {}
  stubFetch((path) => {
    if (path.endsWith('/user-deletion-jobs/latest')) return answer({ job: path.includes('connector-one') ? job('job-one', 'connector-one') : job('job-two', 'connector-two') })
    if (path.endsWith('/job-one/cancel')) return new Promise<Response>((resolve) => { cancelled = resolve })
    if (path.includes('/user-deletion-jobs/job-')) return new Promise<Response>(() => {})
    return undefined
  })
  const view = render(<Page />)
  const open = await screen.findByRole('button', { name: 'Cancel untouched users' })
  // “Keep deleting” goes away with its own box: the keyboard goes back to the button that opened it.
  fireEvent.click(open)
  fireEvent.click(screen.getByRole('button', { name: 'Keep deleting' }))
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel untouched users' }))
  fireEvent.click(screen.getByRole('button', { name: 'Cancel untouched users' }))
  fireEvent.change(screen.getByLabelText('Administrator password to cancel'), { target: { value: 'test-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }))
  view.rerender(<Page id="connector-two" />)
  await screen.findByRole('article', { name: /Bilal Ahmed/ })
  await screen.findByRole('button', { name: 'Cancel untouched users' })
  await act(async () => { cancelled(answer({ job: { ...job('job-one', 'connector-one'), status: 'CANCEL_REQUESTED' } })) })
  await pause(50)
  expect(screen.getByRole('button', { name: 'Cancel untouched users' })).toBeTruthy()
})
