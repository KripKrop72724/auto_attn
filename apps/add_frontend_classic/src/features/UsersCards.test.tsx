import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CommandProgress, useToast } from '../App'
import type { Command, Device, DeviceUser, UserDeletionJob } from '../types'
import { BulkDeletionProgress } from './Users'
import { UsersView } from './UsersWorkspace'

const device: Device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad',
  device_id: '1', display_name: 'Terminal One', state: 'ONLINE', connected: true,
  firmware_version: '2.4.5', onboarding_generation: 2, last_onboarded_at: null,
  last_seen_at: '2026-08-12T10:00:00Z', current_activity: 'Live capture', last_error_code: null,
  active_command: null,
  zkt: {
    id: 1, serial: 'SERIAL-ONE', expected_serial: 'SERIAL-ONE', confirmed_serial: 'SERIAL-ONE', ip_address: '192.168.1.10',
    model: 'MB20', platform: 'ZLM60', online: true, connection_state: 'ONLINE', consecutive_failures: 0,
    consecutive_successes: 3, flap_count_15m: 0, last_transition_at: null, last_online_at: null,
    offline_since: null, stability_since: null, backoff_until: null, probe_latency_ms: 9,
    certification_state: 'CERTIFIED', certification_observations: 2,
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
    snapshot_complete: true, writes_disabled_reason: null, user_count: 1, attendance_count: 10,
    device_time: null, device_time_sampled_at: null, drift_seconds: 0, last_reconcile_at: null, next_restart_at: null,
  },
}
const second: Device = {
  ...device, connector_id: 'connector-two', hardware_id: 'hw-two', device_id: '2', display_name: 'Terminal Two',
  zkt: { ...device.zkt!, id: 2, serial: 'SERIAL-TWO', expected_serial: 'SERIAL-TWO', confirmed_serial: 'SERIAL-TWO' },
}

const person: DeviceUser = {
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Ayesha Khan',
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  privilege: 0, enabled: true, shift_worker: false, row_version: 3, observed_at: '2026-08-12T08:00:00Z',
  machine_name_preview: 'Ayesha-3520212345671', current_command_state: null, read_only: false,
} as unknown as DeviceUser

const order = (overrides: Partial<Command> = {}): Command => ({
  command_id: 'abcdef12-order', type: 'UPDATE_USER', status: 'RUNNING',
  created_at: '2026-08-12T10:00:00Z', expires_at: '2026-08-12T10:30:00Z', ...overrides,
})

const item = (user_id: string, status: string, overrides: Partial<UserDeletionJob['items'][number]> = {}) => ({
  user_key: `key-${user_id}`, uid: user_id, user_id, display_name: `Person ${user_id}`, status,
  error_code: null, error_message: null, result: {}, ...overrides,
})
const deletion = (overrides: Partial<UserDeletionJob> = {}): UserDeletionJob => ({
  job_id: 'job-one', connector_id: 'connector-one', status: 'RUNNING', reason: 'Left the office',
  counts: { requested: 3, succeeded: 1, failed: 0, canceled: 0, expired: 0, pending: 2 },
  created_at: '2026-08-12T10:00:00Z', expires_at: '2026-08-13T10:00:00Z', started_at: '2026-08-12T10:00:01Z',
  completed_at: null, items: [], ...overrides,
})

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const emptyBacklog = { totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] }

type Route = (path: string, init?: RequestInit) => Response | Promise<Response> | undefined
const stubFetch = (route: Route = () => undefined, shown: () => Device = () => device) => {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const special = await route(path, init)
    if (special) return special
    if (path.endsWith('/api/v1/devices/connector-one')) return response(shown())
    if (path.endsWith('/api/v1/devices/connector-two')) return response(second)
    if (path.includes('/identity-conflicts')) return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (path.includes('/historical-identities')) return response(emptyBacklog)
    if (path.includes('/user-deletion-jobs/latest')) return response({ job: null })
    if (path.includes('/devices/connector-one/users')) return response({ rows: [person], next_cursor: null })
    return response({ rows: [] })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

function Page({ shown = device, revision = 0 }: { shown?: Device; revision?: number }) {
  const toast = useToast()
  return <>
    <UsersView devices={[device, second]} selectedDeviceId={shown.connector_id} onSelectDevice={() => {}} revision={revision} toast={toast} refreshFleet={async () => {}} />
    {toast.toast && <div data-testid="message" className={toast.toast.kind}>{toast.toast.text}</div>}
    <button type="button" onClick={toast.dismiss}>Dismiss message</button>
  </>
}
const pause = (ms: number) => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, ms)) })
const box = () => document.querySelector<HTMLElement>('.command-progress:not(.bulk-deletion-progress)')
const deletionBox = () => document.querySelector<HTMLElement>('.bulk-deletion-progress')
const closeChange = () => screen.queryByRole('button', { name: 'Close this finished change' })
const closeDeletion = () => screen.queryByRole('button', { name: 'Close this finished deletion' })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
  window.history.replaceState(null, '', '/')
})

describe('The box of one change', () => {
  const show = (command: Command, onDismiss?: () => void) =>
    render(<CommandProgress command={command} onCancel={async () => undefined} onDismiss={onDismiss} />).container

  it('names the user ID and the time of a finished change and can be closed', () => {
    const close = vi.fn()
    const view = show(order({ status: 'SUCCEEDED', user_id: '1003', completed_at: '2026-08-12T10:01:00Z' }), close)
    expect(view.textContent).toMatch(/User 1003 · Finished 12-Aug-2026/)
    fireEvent.click(closeChange()!)
    expect(close).toHaveBeenCalledOnce()
  })

  it('keeps a running change open: user ID, no time, no close button', () => {
    const view = show(order({ user_id: '1003' }), () => undefined)
    expect(view.textContent).toContain('User 1003')
    expect(view.textContent).not.toContain('Finished')
    expect(closeChange()).toBeNull()
  })

  it('has no close button where the page gives none', () => {
    show(order({ status: 'SUCCEEDED' }))
    expect(closeChange()).toBeNull()
  })

  it('shows a received order as not finished yet', () => {
    const received = show(order({ status: 'ACKNOWLEDGED' }))
    expect(screen.getByRole('heading', { name: 'Acknowledged' })).toBeTruthy()
    expect(received.textContent).toContain('The machine has received the order. It is not finished yet.')
    expect(received.querySelector('.pattern-waiting')).toBeTruthy()
    expect(received.querySelector('.pattern-confirmed')).toBeNull()
    cleanup()
    expect(show(order({ status: 'SUCCEEDED' })).querySelector('.pattern-confirmed')).toBeTruthy()
  })

  it.each(['QUEUED', 'DISPATCHED', 'ACKNOWLEDGED', 'RUNNING'])('hides the old error while ADD tries again (%s)', (status) => {
    const view = show(order({ status, error_code: 'ZKT_BUSY', error_message: 'Terminal was busy.' }))
    expect(view.textContent).toContain('There was a problem before. ADD is trying again now.')
    expect(view.textContent).not.toContain('Terminal was busy.')
  })

  it.each(['RETRYING', 'WAITING_FOR_ZKT', 'FAILED'])('still shows the reason in the state %s', (status) => {
    expect(show(order({ status, error_code: 'ZKT_BUSY', error_message: 'Terminal was busy.' })).textContent).toContain('Terminal was busy.')
  })

  it('says after a finished add that the face or fingerprint is still missing', () => {
    const told = (type: string, status: string) => {
      const text = show(order({ type, status })).textContent || ''
      cleanup()
      return text.includes('Now add the face or fingerprint at the machine. Until then this person cannot punch.')
    }
    expect(told('CREATE_USER', 'SUCCEEDED')).toBe(true)
    expect(told('CREATE_USER', 'QUEUED')).toBe(false)
    expect(told('CREATE_USER', 'FAILED')).toBe(false)
    expect(told('UPDATE_USER', 'SUCCEEDED')).toBe(false)
  })

  it('tells a dropped change from one the machine did not confirm', () => {
    const ended = { status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', error_message: 'Command expired before verified completion.' }
    expect(show(order(ended)).textContent).toContain('ADD dropped this change. Nothing was changed on the machine.')
    cleanup()
    expect(show(order({ ...ended, dispatched_at: '2026-08-12T10:00:02Z' })).textContent).toContain('Check the person in the list')
    cleanup()
    expect(show(order({ ...ended, type: 'RESTART_ZKT' })).textContent).toContain('could not be reached in time. Nothing was done.')
    cleanup()
    expect(show(order({ status: 'CANCELLED' })).textContent).toContain('Nothing was changed on the machine.')
    cleanup()
    expect(show(order({ status: 'WAITING_FOR_DEVICE' })).textContent).toMatch(/The machine is offline\. ADD has saved this request\. ADD tries until .+, then it stops trying\./)
  })

  it('explains the Cancel button only for one step of a bulk deletion', () => {
    const sentence = 'To stop the others too, press “Cancel untouched users” on the Users page.'
    expect(show(order({ type: 'DELETE_USER', status: 'QUEUED', bulk_deletion: true })).textContent).toContain(sentence)
    cleanup()
    expect(show(order({ type: 'DELETE_USER', status: 'RUNNING', bulk_deletion: true })).textContent).not.toContain(sentence)
    cleanup()
    expect(show(order({ type: 'DELETE_USER', status: 'QUEUED' })).textContent).not.toContain(sentence)
  })
})

describe('The box of a deletion of several people', () => {
  it('lists everybody who was not deleted, with the reason', () => {
    render(<BulkDeletionProgress onCancel={async () => undefined} job={deletion({
      status: 'PARTIAL', completed_at: '2026-08-12T10:05:00Z',
      counts: { requested: 5, succeeded: 1, failed: 2, canceled: 1, expired: 1, pending: 0 },
      items: [
        item('7001', 'SUCCEEDED'),
        item('7002', 'FAILED', { error_code: 'USER_PRECONDITION_CHANGED', error_message: 'The selected user is no longer active.' }),
        item('7003', 'EXPIRED', { error_code: 'JOB_EXPIRED', display_name: '' }),
        item('7004', 'CANCELED'),
        item('7005', 'FAILED', { error_code: 'OTHER', error_message: 'User not found on terminal.' }),
      ],
    })} />)
    const rows = screen.getAllByRole('listitem').map((row) => row.textContent)
    expect(rows).toEqual([
      'Person 7002 (User 7002): This person changed or left the machine after you selected the name. Press Sync from terminal, then check the list.',
      'No name on the terminal (User 7003): The machine did not do it within 24 hours.',
      'Person 7004 (User 7004): The deletion was stopped before this person was deleted.',
      'Person 7005 (User 7005): User not found on terminal.',
    ])
    expect(deletionBox()?.textContent).toMatch(/Finished 12-Aug-2026/)
    expect(closeDeletion()).toBeNull()
  })

  it('shows no list when everybody was deleted, and no close button while it runs', () => {
    const view = render(<BulkDeletionProgress onCancel={async () => undefined} onDismiss={() => undefined} job={deletion({ items: [item('7001', 'SUCCEEDED'), item('7002', 'PENDING')] })} />)
    expect(screen.queryByRole('list')).toBeNull()
    expect(closeDeletion()).toBeNull()
    view.rerender(<BulkDeletionProgress onCancel={async () => undefined} onDismiss={() => undefined} job={deletion({ status: 'SUCCEEDED', items: [item('7001', 'SUCCEEDED')] })} />)
    expect(screen.queryByRole('list')).toBeNull()
    expect(closeDeletion()).toBeTruthy()
  })
})

describe('Boxes on the Users page', () => {
  it('keeps a closed deletion closed after the page reads again, and shows a newer one', async () => {
    let job = deletion({ status: 'SUCCEEDED', completed_at: '2026-08-12T10:05:00Z' })
    stubFetch((path) => path.includes('/user-deletion-jobs/latest') ? response({ job }) : undefined)
    const view = render(<Page />)
    await waitFor(() => expect(closeDeletion()).toBeTruthy())
    fireEvent.click(closeDeletion()!)
    expect(deletionBox()).toBeNull()
    view.unmount()

    const again = render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    await pause(100)
    expect(deletionBox()).toBeNull()
    again.unmount()

    job = { ...job, job_id: 'job-two' }
    render(<Page />)
    await waitFor(() => expect(deletionBox()).toBeTruthy())
  })

  it('keeps a dropped change closed after a reload, also when a sync is closed later', async () => {
    const dropped = order({ command_id: 'dropped-one', type: 'CREATE_USER', user_id: '1009', status: 'EXPIRED', error_code: 'COMMAND_EXPIRED' })
    stubFetch((path, init) => {
      if (path.includes('/users/refresh') && init?.method === 'POST') return response(order({ command_id: 'sync-one', type: 'REFRESH_USERS', status: 'SUCCEEDED' }))
      return undefined
    }, () => ({ ...device, ended_user_command: dropped }))
    const view = render(<Page />)
    await waitFor(() => expect(box()?.textContent).toContain('User 1009'))
    fireEvent.click(closeChange()!)
    expect(box()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Sync from terminal/ }))
    await waitFor(() => expect(box()?.textContent).toContain('REFRESH USERS'))
    fireEvent.click(closeChange()!)
    expect(box()).toBeNull()
    view.unmount()

    render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    await pause(100)
    expect(box()).toBeNull()
  })

  it.each(['RUNNING', 'SUCCEEDED', 'no answer'])('keeps a late deletion answer (%s) of the previous terminal off the next one', async (status) => {
    let answer: (value: Response) => void = () => {}
    let asked = 0
    stubFetch((path) => {
      if (path.endsWith('/devices/connector-one/user-deletion-jobs/latest')) return response({ job: deletion() })
      if (path.endsWith('/user-deletion-jobs/job-one')) { asked += 1; return new Promise<Response>((resolve) => { answer = resolve }) }
      return undefined
    })
    const view = render(<Page />)
    await waitFor(() => expect(asked).toBe(1), { timeout: 4000 })
    view.rerender(<Page shown={second} />)
    await waitFor(() => expect(deletionBox()).toBeNull())
    await pause(600)
    await act(async () => { answer(status === 'no answer' ? response({ detail: 'Server error' }, 500) : response({ job: deletion({ status }) })) })
    await pause(300)
    expect(deletionBox()).toBeNull()
    expect(screen.queryByTestId('message')).toBeNull()
    expect(screen.queryByRole('article', { name: /Ayesha Khan/ })).toBeNull()
  })

  it('keeps an answer to a new deletion off the page of another terminal', async () => {
    let answer: (value: Response) => void = () => {}
    stubFetch((path, init) => {
      if (path.includes('/users/validate-selection')) return response({ rows: [person], missing_user_keys: [] })
      if (path.endsWith('/user-deletion-jobs') && init?.method === 'POST') return new Promise<Response>((resolve) => { answer = resolve })
      return undefined
    })
    const view = render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    fireEvent.click(screen.getByLabelText(/Select Ayesha Khan for bulk deletion/))
    fireEvent.click(screen.getByRole('button', { name: /Delete selected/ }))
    fireEvent.change(await screen.findByLabelText('Audit reason'), { target: { value: 'Left the office in July.' } })
    fireEvent.change(screen.getByLabelText(/^Type “/), { target: { value: 'DELETE 1 USER FROM Terminal One' } })
    fireEvent.change(screen.getByLabelText(/Confirm administrator password/), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: /^Delete 1 user/ }))
    await pause(100)
    view.rerender(<Page shown={second} />)
    await act(async () => { answer(response({ job: deletion() })) })
    await pause(100)
    expect(deletionBox()).toBeNull()
  })

  it('tells a failed deletion check once, keeps asking and then goes on', { timeout: 15_000 }, async () => {
    let asked = 0
    stubFetch((path) => {
      if (path.includes('/user-deletion-jobs/latest')) return response({ job: deletion() })
      if (path.endsWith('/user-deletion-jobs/job-one')) {
        asked += 1
        return asked < 3 ? response({ detail: 'ADD is away.' }, 502)
          : response({ job: deletion({ counts: { requested: 3, succeeded: 2, failed: 0, canceled: 0, expired: 0, pending: 1 } }) })
      }
      return undefined
    })
    render(<Page />)
    expect((await screen.findByTestId('message', {}, { timeout: 4000 })).textContent).toBe('ADD is away.')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }))
    await waitFor(() => expect(asked).toBe(2), { timeout: 6000 })
    await pause(50)
    expect(screen.queryByTestId('message')).toBeNull()
    await waitFor(() => expect(deletionBox()?.textContent).toContain('2 deleted'), { timeout: 9000 })
    expect(screen.queryByTestId('message')).toBeNull()
  })

  it('still tells the end of a deletion after a long outage, while live updates keep coming', { timeout: 20_000 }, async () => {
    vi.useFakeTimers()
    try {
      let away = true
      stubFetch((path) => {
        if (path.includes('/user-deletion-jobs/latest')) return away ? response({ detail: 'ADD is away.' }, 502) : response({ job: deletion() })
        if (path.endsWith('/user-deletion-jobs/job-one')) {
          return away ? response({ detail: 'ADD is away.' }, 502)
            : response({ job: deletion({ status: 'SUCCEEDED', counts: { requested: 3, succeeded: 3, failed: 0, canceled: 0, expired: 0, pending: 0 } }) })
        }
        return undefined
      })
      // Small steps: the page takes over new state only at the end of each step.
      const wait = async (ms: number) => {
        for (let left = ms; left > 0; left -= 400) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(left, 400)) })
      }
      away = false
      const view = render(<Page />)
      await wait(300)
      expect(deletionBox()).toBeTruthy()
      away = true
      await wait(30_000)
      away = false
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss message' }))
      // Live updates read the running deletion again every 10 seconds.
      for (let revision = 1; revision <= 3; revision += 1) {
        view.rerender(<Page revision={revision} />)
        await wait(10_000)
      }
      expect(screen.getByTestId('message').textContent).toContain('Every selected user was deleted')
    } finally {
      vi.useRealTimers()
    }
  })

  it('says how many were deleted and where the other names are', async () => {
    stubFetch((path) => {
      if (path.includes('/user-deletion-jobs/latest')) return response({ job: deletion() })
      if (path.endsWith('/user-deletion-jobs/job-one')) return response({ job: deletion({ status: 'PARTIAL', counts: { requested: 3, succeeded: 2, failed: 1, canceled: 0, expired: 0, pending: 0 } }) })
      return undefined
    })
    render(<Page />)
    const message = await screen.findByTestId('message', {}, { timeout: 4000 })
    expect(message.textContent).toBe('2 of 3 users were deleted. The names of the others are in the box at the top of this page.')
    expect(message.className).toBe('error')
  })

  it('speaks of one person who was not deleted as one', async () => {
    stubFetch((path) => {
      if (path.includes('/user-deletion-jobs/latest')) return response({ job: deletion() })
      if (path.endsWith('/user-deletion-jobs/job-one')) return response({ job: deletion({ status: 'FAILED', counts: { requested: 1, succeeded: 0, failed: 1, canceled: 0, expired: 0, pending: 0 } }) })
      return undefined
    })
    render(<Page />)
    const message = await screen.findByTestId('message', {}, { timeout: 4000 })
    expect(message.textContent).toBe('The user was not deleted. The name is in the box at the top of this page.')
    expect(message.className).toBe('error')
  })

  it.each([
    ['SUCCEEDED', 'notice', /Create user is done\. The machine confirmed it\. Now add the face or fingerprint at the machine/],
    ['CANCELLED', 'notice', /Create user was cancelled\. Nothing was changed on the machine\./],
    ['FAILED', 'error', /Create user did not work\./],
  ])('tells the end of an added person in plain words (%s)', async (status, kind, text) => {
    stubFetch((path) => path.includes('/api/v2/commands/') ? response(order({ type: 'CREATE_USER', status })) : undefined,
      () => ({ ...device, active_command: order({ type: 'CREATE_USER' }) }))
    render(<Page />)
    const message = await screen.findByTestId('message', {}, { timeout: 4000 })
    expect(message.textContent).toMatch(text)
    expect(message.className).toBe(kind)
  })

  const ended = order({ status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', error_message: 'Command expired before verified completion.', dispatched_at: '2026-08-12T10:00:01Z' })
  it.each([
    ['a new complete list', 'REFRESH_USERS', '2026-08-12T10:02:10Z', true, 'Succeeded'],
    ['only the older list', 'REFRESH_USERS', '2026-08-12T09:00:00Z', true, 'Expired'],
    ['an incomplete list', 'REFRESH_USERS', '2026-08-12T10:02:10Z', false, 'Expired'],
    ['a change of a person', 'UPDATE_USER', '2026-08-12T10:02:10Z', true, 'Expired'],
  ])('shows a sync that ran out of time as done only when the list arrived: %s', async (_name, type, received, complete, heading) => {
    stubFetch((path, init) => path.includes('/users/refresh') && init?.method === 'POST' ? response({ ...ended, type }) : undefined,
      () => ({ ...device, zkt: { ...device.zkt!, snapshot_complete: complete, identity_snapshot_received_at: received } }))
    render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    fireEvent.click(screen.getByRole('button', { name: /Sync from terminal/ }))
    await waitFor(() => expect(box()?.querySelector('h3')?.textContent).toBe(heading))
  })
})

describe('Confirming a terminal again', () => {
  const pending = (overrides: Partial<Device> = {}, zkt: Partial<NonNullable<Device['zkt']>> = {}): Device => ({
    ...device, firmware_family: 'hikvision', ...overrides,
    zkt: {
      ...device.zkt!, terminal_binding_state: 'PENDING_DEVICE_ACK', certification_state: 'READ_ONLY',
      writes_disabled_reason: 'TERMINAL_SERIAL_PENDING_DEVICE_ACK', ...zkt,
    } as Device['zkt'],
  })
  const button = () => screen.queryByRole('button', { name: /Confirm terminal serial/ })
  const waiting = () => screen.queryByRole('heading', { name: 'Waiting for device acknowledgement' })
  const open = async (shown: Device) => {
    stubFetch((path) => path.includes('/api/v2/commands/') ? response(shown.active_command) : undefined, () => shown)
    render(<Page />)
    await screen.findByRole('article', { name: /Ayesha Khan/ })
  }

  it('offers the button again when no confirmation is on its way', async () => {
    await open(pending())
    await waitFor(() => expect(button()).toBeTruthy())
    expect(waiting()).toBeNull()
  })

  it.each(['TERMINAL_SERIAL_PENDING_DEVICE_ACK', 'TERMINAL_SERIAL_CONFIRMATION_REQUIRED'])('shows the waiting card while one is on its way (%s)', async (writes_disabled_reason) => {
    await open(pending({ active_command: order({ type: 'PIN_TERMINAL_SERIAL', status: 'WAITING_FOR_DEVICE' }) }, { writes_disabled_reason }))
    await waitFor(() => expect(waiting()).toBeTruthy())
    expect(button()).toBeNull()
  })

  it('offers it again after a replacement, where no serial number is confirmed yet', async () => {
    await open(pending({}, { confirmed_serial: null }))
    await waitFor(() => expect(button()).toBeTruthy())
  })

  it('does not offer it for another serial number, which the server would refuse', async () => {
    await open(pending({}, { confirmed_serial: 'SERIAL-OTHER' }))
    await waitFor(() => expect(waiting()).toBeTruthy())
    expect(button()).toBeNull()
  })
})

describe('Historical backlog and Identity review', () => {
  const candidate = (user_id: string, resolution_path: string, operator_actionable: boolean) => ({
    source_user_key: `old-${user_id}`, uid: user_id, user_id, display_name: `Person ${user_id}`, row_version: 1,
    observed_at: null, deleted_at: null, cnic_available: false, identity_conflict_code: null, event_count: 2,
    blocked_count: 2, quarantined_count: 0, first_event_at: null, last_event_at: null, resolution_path, operator_actionable,
  })
  const openTab = async (name: RegExp) => {
    await screen.findByRole('article', { name: /Ayesha Khan/ })
    fireEvent.click(screen.getByRole('tab', { name }))
  }

  it('says on each card what happens to its punches', async () => {
    stubFetch((path) => path.includes('/historical-identities') ? response({
      totals: { unresolved_events: 8 }, unassigned_groups: [], rows: [
        candidate('1', 'IDENTITY_CONFLICT_REVIEW', false), candidate('2', 'ACTIVE_USER_ENRICHMENT', true),
        candidate('3', 'CURRENT_IDENTITY_EVIDENCE', true), candidate('4', 'HR_DIRECTORY_EVIDENCE', true),
      ],
    }) : undefined)
    render(<Page />)
    await openTab(/Historical backlog/)
    await waitFor(() => expect(document.querySelectorAll('.historical-review-card')).toHaveLength(4))
    expect([...document.querySelectorAll('.historical-review-card > p')].map((row) => row.textContent)).toEqual([
      'Nothing to press here. ADD sends these punches by itself when it is sure whose they are.',
      'This person has no CNIC yet. Add the CNIC; ADD then sends these punches by itself.',
      'This person has a CNIC now, so ADD sends these punches by itself. If you confirm them here, they wait for your approval first.',
      'Only HR can say whose punches these are. After saving they stay held until you send them by hand on the Attendance page.',
    ])
    expect(screen.getByText('8 punches are held until it is clear whose they are.')).toBeTruthy()
    expect(screen.getByText('Punches held')).toBeTruthy()
  })

  it.each([
    [/Identity review/, '/identity-conflicts', 'No exact-CNIC groups need review.'],
    [/Historical backlog/, '/historical-identities', 'No preserved attendance awaits identity evidence.'],
  ])('keeps the text of an empty page in place during a live update (%s)', async (tab, address, text) => {
    let asked = 0
    stubFetch((path) => {
      if (!path.includes(address)) return undefined
      asked += 1
      return asked > 1 ? new Promise<Response>(() => {}) : undefined
    })
    const view = render(<Page />)
    await openTab(tab)
    expect(await screen.findByText(text)).toBeTruthy()
    view.rerender(<Page revision={1} />)
    await waitFor(() => expect(asked).toBe(2))
    await pause(50)
    expect(screen.getByText(text)).toBeTruthy()
  })

  it.each([
    [/Identity review/, '/identity-conflicts', 'Retry review', 'No exact-CNIC groups need review.', { groups: [] }],
    [/Historical backlog/, '/historical-identities', 'Retry backlog', 'No preserved attendance awaits identity evidence.', emptyBacklog],
  ])('keeps the red note until a good answer, and Retry takes it away at once (%s)', async (tab, address, retry, text, good) => {
    let asked = 0
    let answer: (value: Response) => void = () => {}
    stubFetch((path) => {
      if (!path.includes(address)) return undefined
      asked += 1
      return asked === 1 ? response({ detail: 'Not now.' }, 503) : new Promise<Response>((resolve) => { answer = resolve })
    })
    const view = render(<Page />)
    await openTab(tab)
    expect((await screen.findByRole('alert')).textContent).toContain('Not now.')
    expect(screen.getByText('Not loaded')).toBeTruthy()
    view.rerender(<Page revision={1} />)
    await waitFor(() => expect(asked).toBe(2))
    await pause(50)
    expect(screen.getByRole('alert').textContent).toContain('Not now.')
    expect(screen.getByText('Not loaded')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: retry }))
    await waitFor(() => expect(asked).toBe(3))
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { answer(response(good)) })
    expect(await screen.findByText(text)).toBeTruthy()
  })
})
