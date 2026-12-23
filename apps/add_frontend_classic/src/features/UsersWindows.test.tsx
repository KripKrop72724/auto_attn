import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandProgress, useToast } from '../App'
import type { Command, Device, DeviceUser } from '../types'
import { BulkDeletionDialog, BulkDeletionProgress, HistoricalIdentityResolutionDialog, UserOperationDialog } from './Users'
import { UsersView } from './UsersWorkspace'

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Zone One',
  device_id: '1', display_name: 'TEST-MACHINE-01', state: 'ONLINE', connected: true,
  firmware_version: '2.8.2', onboarding_generation: 2, last_onboarded_at: null,
  last_seen_at: '2026-12-04T05:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: {
    id: 1, serial: 'TEST0001', expected_serial: 'TEST0001', online: true, connection_state: 'ONLINE',
    certification_state: 'CERTIFIED', snapshot_complete: true, writes_disabled_reason: null, user_count: 2,
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true, name_bytes: 24 },
  },
} as unknown as Device
const offline = { ...device, connected: false, state: 'OFFLINE' } as Device
const silent = { ...device, zkt: { ...device.zkt!, online: false } } as Device

const user = (overrides: Partial<DeviceUser> = {}): DeviceUser => ({
  id: 1, user_key: 'user-one', uid: '7', user_id: '1034', display_name: 'Test Person',
  cnic_masked: '90000-1234567-1', cnic: '9000012345671', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, observed_at: '2026-12-04T04:00:00Z', machine_name_preview: 'Test Perso-9000012345671',
  current_command_state: null, read_only: false, ...overrides,
})
const change = (overrides: Partial<Command> = {}): Command => ({
  command_id: 'command-one', type: 'CREATE_USER', status: 'QUEUED', created_at: '2026-12-04T05:00:00Z', expires_at: null, ...overrides,
} as Command)
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

type Answer = (init: RequestInit) => Response | Promise<Response>
/** Answers every save with `answer`; the page's other questions get an empty answer. */
function stubSave(answer: Answer) {
  const saves: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method && init.method !== 'GET') {
      if (init.body) saves.push(JSON.parse(String(init.body)))
      return answer(init)
    }
    return response({})
  }))
  return saves
}

function Window({ onStale, ...props }: {
  state: Parameters<typeof UserOperationDialog>[0]['state']
  on?: Device
  blockedReason?: string
  onStale?: () => void
  onClose?: () => void
}) {
  const toast = useToast()
  return <>
    <UserOperationDialog state={props.state} device={props.on || device} blockedReason={props.blockedReason} onClose={props.onClose || (() => {})} onCommand={() => {}} onStale={onStale} toast={toast} />
    {toast.toast && <div data-testid="toast" className={toast.toast.kind}>{toast.toast.text}</div>}
  </>
}
const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const password = () => screen.getByLabelText(/administrator password/i) as HTMLInputElement
const fillNewPerson = () => {
  type('Full canonical name', 'Test Person')
  type('CNIC', '9000012345671')
  fireEvent.change(password(), { target: { value: 'test-password' } })
}
const confirm = () => fireEvent.click(screen.getByRole('button', { name: 'Confirm operation' }))
const confirmButton = () => screen.getByRole('button', { name: 'Confirm operation' }) as HTMLButtonElement

beforeEach(() => { window.localStorage.clear() })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('What the windows on Users say before saving', () => {
  it('shows a digit too many instead of cutting it off, and keeps the button grey', () => {
    render(<Window state={{ mode: 'create' }} />)
    fillNewPerson()
    expect(confirmButton().disabled).toBe(false)
    type('CNIC', '90000-12345671-1')
    const field = screen.getByLabelText(/^CNIC/) as HTMLInputElement
    expect(field.value).toBe('90000123456711')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByText('This CNIC has 14 digits. It must have exactly 13.')).toBeTruthy()
    expect(screen.getByText('Enter exactly 13 digits to see the terminal name.')).toBeTruthy()
    expect(confirmButton().disabled).toBe(true)
    fireEvent.change(field, { target: { value: '9'.repeat(40) } })
    expect(screen.getByText('This CNIC has too many digits. It must have exactly 13.')).toBeTruthy()
  })

  it.each([
    [offline, 'create', 'This machine is offline. ADD keeps trying for 30 minutes, then it drops this change.'],
    [silent, 'create', 'The machine does not answer. ADD keeps trying for 30 minutes, then it drops this change.'],
    [offline, 'lease', 'This machine is offline. ADD keeps trying for 10 minutes, then it drops this change.'],
  ] as const)('says beside the buttons that the machine cannot be reached', (on, mode, words) => {
    render(<Window on={on} state={mode === 'create' ? { mode } : { mode, user: user() }} />)
    expect(within(document.querySelector('.dialog-actions') as HTMLElement).getByText(words)).toBeTruthy()
  })

  it('says nothing of the kind for a machine that answers', () => {
    render(<Window state={{ mode: 'create' }} />)
    expect(document.querySelector('.machine-away')).toBeNull()
  })

  it('says why the button is grey while the machine is busy, and frees it afterwards', () => {
    const words = 'This machine is still working on the last change. You can press the button when that is finished.'
    const view = render(<Window on={offline} state={{ mode: 'create' }} blockedReason={words} />)
    fillNewPerson()
    expect(screen.getByRole('status').textContent).toBe(words)
    expect(document.querySelectorAll('.machine-away')).toHaveLength(1)
    expect(confirmButton().disabled).toBe(true)
    view.rerender(<Window on={offline} state={{ mode: 'create' }} />)
    expect(confirmButton().disabled).toBe(false)
  })

  it('names the machine and explains the number and the shift mark in plain words', () => {
    render(<Window state={{ mode: 'create' }} />)
    expect(screen.getByText('TEST-MACHINE-01 · For this machine only.')).toBeTruthy()
    expect(screen.getByText('Leave empty and ADD gives the next free number.')).toBeTruthy()
    expect(screen.getByText('Tick for people who work in shifts. Adds -S- to the name on the terminal.')).toBeTruthy()
    expect(screen.getByText('Exact terminal name preview')).toBeTruthy()
    fillNewPerson()
    expect(screen.getByText('24 of 24 places used · after the next sync only this short name stays')).toBeTruthy()
  })

  it.each([
    ['edit', 'TEST-MACHINE-01 · Every change is checked after saving.'],
    ['delete', 'TEST-MACHINE-01 · Removes the user. Punches and history stay.'],
  ] as const)('names the machine in the window to %s a person', (mode, words) => {
    render(<Window state={{ mode, user: user() }} />)
    expect(screen.getByText(words)).toBeTruthy()
  })
})

describe('What the windows on Users say after saving', () => {
  it.each([
    [{}, 'Test Person (User ID 1035) is saved in ADD. The name appears in this list when the machine confirms it.'],
    [{ status: 'WAITING_FOR_DEVICE', expires_at: '2026-12-04T05:30:00Z' }, /^Saved in ADD, but not on the machine yet: it cannot be reached\. ADD tries until .+, then it drops this change\.$/],
    [{ status: 'SUCCEEDED' }, 'ADD already had this change. The box at the top of this page shows how it ended.'],
  ] as Array<[Partial<Command>, string | RegExp]>)('tells what happens to a new person (%o)', async (command, words) => {
    stubSave(() => response({ user: user({ user_id: '1035' }), command: change(command) }))
    render(<Window state={{ mode: 'create' }} />)
    fillNewPerson()
    confirm()
    expect(await screen.findByText(words)).toBeTruthy()
  })

  it('tells what happens to a changed name', async () => {
    stubSave(() => response({ user: user(), command: change({ type: 'UPDATE_USER' }) }))
    render(<Window state={{ mode: 'edit', user: user() }} />)
    type('Full canonical name', 'Test Persons')
    fireEvent.change(password(), { target: { value: 'test-password' } })
    confirm()
    expect((await screen.findByTestId('toast')).textContent).toBe('The change is being sent to the machine. It shows here when the machine confirms it.')
  })

  it('tells what happens to a deleted person', async () => {
    stubSave(() => response({ user: user(), command: change({ type: 'DELETE_USER' }) }))
    render(<Window state={{ mode: 'delete', user: user() }} />)
    type(/^Type/, '1034')
    fireEvent.change(password(), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: /Delete/ }))
    expect((await screen.findByTestId('toast')).textContent).toBe('Saved. The user leaves this list when the machine confirms the deletion. Attendance stays saved.')
  })
})

describe('When ADD refuses a change', () => {
  it.each([
    ['Device already has active command abc', 'Another change is still being sent to this machine. Nothing was changed. Wait until it is finished, then press the button again.'],
    ['Device already has an active mutating command', 'Another change is still being sent to this machine. Nothing was changed. Wait until it is finished, then press the button again.'],
    ['Device has an active user deletion job', 'People are being deleted from this machine right now. Nothing was changed. Wait until that is finished, then press the button again.'],
    ['An enrollment administrator lease is active', 'Somebody has temporary administrator access on this machine. Nothing was changed. Revoke it or wait until it ends, then press the button again.'],
    ['Some other answer', 'Some other answer'],
  ])('says it in plain words: %s', async (detail, words) => {
    stubSave(() => response({ detail }, 409))
    render(<Window state={{ mode: 'create' }} />)
    fillNewPerson()
    confirm()
    expect((await screen.findByRole('alert')).textContent).toBe(words)
    expect(password().value).toBe('test-password')
  })

  it('empties the password box after a wrong password, and keeps everything else', async () => {
    stubSave(() => response({ detail: 'Password confirmation failed' }, 403))
    render(<Window state={{ mode: 'create' }} />)
    fillNewPerson()
    confirm()
    await screen.findByRole('alert')
    expect(password().value).toBe('')
    expect((screen.getByLabelText('CNIC') as HTMLInputElement).value).toBe('9000012345671')
  })

  it('reads the list again when the person was changed meanwhile', async () => {
    const onStale = vi.fn()
    stubSave(() => response({ detail: 'User changed since it was loaded; refresh and try again' }, 409))
    render(<Window state={{ mode: 'edit', user: user() }} onStale={onStale} />)
    type('Full canonical name', 'Test Persons')
    fireEvent.change(password(), { target: { value: 'test-password' } })
    confirm()
    expect((await screen.findByRole('alert')).textContent).toBe('This person was changed in the meantime. Nothing was sent. Close this window and open it again.')
    expect(onStale).toHaveBeenCalledTimes(1)
  })

  it('sends the same request again after a lost answer, and a new one after a correction', async () => {
    const saves = stubSave(() => { throw new TypeError('Failed to fetch') })
    render(<Window state={{ mode: 'create' }} />)
    fillNewPerson()
    confirm()
    await waitFor(() => expect(saves).toHaveLength(1))
    await waitFor(() => expect(confirmButton().disabled).toBe(false))
    confirm()
    await waitFor(() => expect(saves).toHaveLength(2))
    expect(saves[1].idempotency_key).toBe(saves[0].idempotency_key)
    await waitFor(() => expect(confirmButton().disabled).toBe(false))
    type('Full canonical name', 'Test Persons')
    confirm()
    await waitFor(() => expect(saves).toHaveLength(3))
    expect(saves[2].idempotency_key).not.toBe(saves[0].idempotency_key)
  })

  it('stays open until the answer has come', async () => {
    let answer: (value: Response) => void = () => {}
    stubSave(() => new Promise<Response>((resolve) => { answer = resolve }))
    const onClose = vi.fn()
    render(<Window state={{ mode: 'create' }} onClose={onClose} />)
    fillNewPerson()
    confirm()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: /^Close/ }))
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => answer(response({ user: user(), command: change() })))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })
})

describe('Deleting several people', () => {
  function Bulk({ people, blockedReason, on = device }: { people: DeviceUser[]; blockedReason?: string; on?: Device }) {
    return <BulkDeletionDialog users={people} device={on} blockedReason={blockedReason} onRevalidate={async () => ({ users: people, changed: false })} onClose={() => {}} onCreated={() => {}} />
  }

  it('counts one person as one user, and the phrase to type names the machine', () => {
    render(<Bulk people={[user()]} on={offline} />)
    expect(screen.getByRole('heading', { name: 'Delete 1 terminal user' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Delete 1 user safely' })).toBeTruthy()
    expect(document.body.textContent).toContain('DELETE 1 USER FROM TEST-MACHINE-01')
    expect(screen.getByText('This machine is offline. ADD keeps trying for 24 hours, then it drops this change.')).toBeTruthy()
  })

  it('keeps the button grey while the machine is busy, and says why', () => {
    render(<Bulk people={[user(), user({ user_key: 'user-two', user_id: '1035' })]} blockedReason="Busy right now." />)
    expect((screen.getByRole('button', { name: 'Delete 2 users safely' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByRole('status').textContent).toBe('Busy right now.')
  })

  it.each([['PARTIAL', 'Partly done'], ['CANCEL_REQUESTED', 'Cancel requested']])('shows the state %s as words', (status, words) => {
    render(<BulkDeletionProgress job={{
      job_id: 'job-one', connector_id: 'connector-one', status, created_at: '2026-12-04T05:00:00Z', completed_at: null, items: [],
      counts: { requested: 5, succeeded: 1, pending: 1, failed: 1, canceled: 1, expired: 1 },
    } as unknown as Parameters<typeof BulkDeletionProgress>[0]['job']} onCancel={async () => {}} />)
    expect(screen.getByRole('heading', { name: words })).toBeTruthy()
    expect(document.querySelector('.bulk-deletion-progress p:not(.eyebrow)')?.textContent).toBe('1 deleted · 1 waiting · 1 failed · 1 cancelled · 1 ran out of time')
  })
})

describe('The HR window names the box that is wrong', () => {
  function Hr({ path = 'HR_DIRECTORY_EVIDENCE', onClose = () => {}, onComplete = async () => {} }: { path?: string; onClose?: () => void; onComplete?: () => Promise<void> }) {
    const toast = useToast()
    return <HistoricalIdentityResolutionDialog state={{ candidate: {
      source_user_key: 'user-one', group_token: null, display_name: 'Test Person', user_id: '1034', uid: '7', row_version: 1,
      event_count: 2, blocked_count: 2, quarantined_count: 0, resolution_path: path, operator_actionable: true,
    } } as unknown as Parameters<typeof HistoricalIdentityResolutionDialog>[0]['state']} device={device} onClose={onClose} onComplete={onComplete} toast={toast} />
  }

  it('closes as soon as it is saved, also when the page behind it takes long to load again', async () => {
    stubSave(() => response({}))
    const onClose = vi.fn(), onComplete = vi.fn(() => new Promise<void>(() => {}))
    render(<Hr onClose={onClose} onComplete={onComplete} />)
    type(/CNIC/, '9000012345671')
    type('HR employee ID', '55')
    type(/service number/i, 'A5')
    fireEvent.change(screen.getByLabelText('HR employee name'), { target: { value: 'Test Person' } })
    type(/reason/i, 'Checked with the HR record')
    fireEvent.change(password(), { target: { value: 'typed-in-test' } })
    type(/^Type “1034 -> HR 55”/, '1034 -> HR 55')
    fireEvent.submit(document.querySelector('form') as HTMLFormElement)
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(onComplete).toHaveBeenCalledTimes(1)
  })

  it('asks for the HR service number when it is empty', async () => {
    stubSave(() => response({}))
    render(<Hr />)
    type(/CNIC/, '9000012345671')
    type('HR employee ID', '55')
    type(/service number/i, '')
    fireEvent.submit(document.querySelector('form') as HTMLFormElement)
    expect((await screen.findByRole('alert')).textContent).toBe('HR service number is required.')
    type(/service number/i, 'A5')
    fireEvent.change(screen.getByLabelText('HR employee name'), { target: { value: ' ' } })
    fireEvent.submit(document.querySelector('form') as HTMLFormElement)
    expect(screen.getByRole('alert').textContent).toBe('HR employee name is required.')
  })
})

describe('The box about a change', () => {
  const box = (overrides: Partial<Command>) => {
    render(<CommandProgress command={change(overrides)} onCancel={async () => {}} />)
    return document.querySelector('.command-progress')?.textContent || ''
  }
  it.each([
    ['cancelled', { status: 'CANCELED' }, 'Nothing was changed on the machine.'],
    ['dropped before it was sent', { status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', error_message: 'Command expired' }, 'The machine could not be reached in time, so ADD dropped this change. Nothing was changed on the machine. Do it again when it is online.'],
    ['sent but not confirmed', { type: 'UPDATE_USER', status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', dispatched_at: '2026-12-04T05:01:00Z' }, 'The machine did not confirm in time, so ADD stopped. Check the person in the list and do it again if needed.'],
    ['a restart without an answer', { type: 'RESTART_ZKT', status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', dispatched_at: '2026-12-04T05:01:00Z' }, 'The machine did not answer in time. Check the machine before you try again.'],
    ['waiting for an offline machine', { status: 'WAITING_FOR_DEVICE', expires_at: '2026-12-04T05:30:00Z' }, 'The machine is offline. ADD has saved this request. ADD tries until '],
    ['trying again after a problem', { status: 'RUNNING', error_message: 'ZKT busy' }, 'There was a problem before. ADD is trying again now.'],
    ['a new person', { status: 'SUCCEEDED' }, 'The machine confirmed it. Now add the face or fingerprint at the machine. Until then this person cannot punch.'],
    ['failed without a reason', { status: 'FAILED' }, 'No reason was given.'],
    ['on its way', { status: 'QUEUED' }, 'ADD has saved this request and follows it. Reference command-'],
  ] as Array<[string, Partial<Command>, string]>)('says what became of it: %s', (_name, overrides, words) => {
    expect(box(overrides)).toContain(words)
  })

  it('does not say that a typed number is used up: ADD takes the number of a dropped add again', () => {
    const words = box({ type: 'CREATE_USER', status: 'EXPIRED', error_code: 'COMMAND_EXPIRED' })
    expect(words).toContain('Do it again when it is online.')
    expect(words).not.toMatch(/same ID|leave the box empty/)
  })
})

describe('The Users page around a change', () => {
  const page = (selected: Device, { rows = [user()], polled = change({ status: 'RUNNING' }) as Command } = {}) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path.includes('/api/v2/commands/')) return response(polled)
      if (path.endsWith('/api/v1/devices/connector-one')) return response(selected)
      if (path.includes('/identity-conflicts')) return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
      if (path.includes('/historical-identities')) return response({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
      if (path.includes('/user-deletion-jobs/latest')) return response({ job: null })
      if (path.includes('/api/v2/devices/connector-one/users') && init?.method !== 'POST') return response({ rows, next_cursor: null, device: selected, identity_integrity: null })
      return response({ rows: [] })
    }))
    function Page() {
      const toast = useToast()
      return <><UsersView devices={[selected]} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />{toast.toast && <div data-testid="toast" className={toast.toast.kind}>{toast.toast.text}</div>}</>
    }
    return render(<Page />)
  }
  const dropped = change({ command_id: 'dropped-one', type: 'UPDATE_USER', status: 'EXPIRED', error_code: 'COMMAND_EXPIRED' })

  it('still shows a dropped change after a reload, until it is closed on this computer', async () => {
    const selected = { ...device, active_command: null, ended_user_command: dropped } as Device
    const view = page(selected)
    expect(await screen.findByText(/so ADD dropped this change/)).toBeTruthy()
    // It is told, but it does not hold anything up.
    fireEvent.click(screen.getByRole('button', { name: /Add user/ }))
    expect(document.querySelector('.dialog-actions .machine-away')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close this finished change' }))
    expect(screen.queryByText(/so ADD dropped this change/)).toBeNull()
    view.unmount()
    const again = page(selected)
    await screen.findAllByText('Test Person')
    expect(screen.queryByText(/so ADD dropped this change/)).toBeNull()
    again.unmount()
    // A newer one shows again.
    page({ ...selected, ended_user_command: { ...dropped, command_id: 'dropped-two' } } as Device)
    expect(await screen.findByText(/so ADD dropped this change/)).toBeTruthy()
  })

  it('says in the open window that the machine is still working, and below an empty list that the new person is coming', async () => {
    page({ ...device, active_command: change({ status: 'RUNNING' }) } as Device, { rows: [] })
    expect(await screen.findByText('A person you just added appears here after the machine has confirmed.')).toBeTruthy()
    expect((screen.getByRole('button', { name: /Sync from terminal/ }) as HTMLButtonElement).title).toBe('This machine is still working. Wait until that is finished.')
    fireEvent.click(screen.getByRole('button', { name: /Add user/ }))
    expect(within(document.querySelector('.dialog-actions') as HTMLElement).getByRole('status').textContent)
      .toBe('This machine is still working on the last change. You can press the button when that is finished.')
  })

  it.each([
    ['SUCCEEDED', {}, 'notice', 'Create user is done. The machine confirmed it. Now add the face or fingerprint at the machine. Until then this person cannot punch.'],
    ['CANCELED', {}, 'notice', 'Create user was cancelled. Nothing was changed on the machine.'],
    ['FAILED', { error_message: 'The machine is full' }, 'error', 'Create user did not work. The machine is full. Press Sync from terminal and check before you try again.'],
    ['EXPIRED', { error_code: 'COMMAND_EXPIRED', dispatched_at: '2026-12-04T05:01:00Z' }, 'error', 'Create user: The machine did not confirm in time, so ADD stopped. Check the person in the list and do it again if needed.'],
  ] as Array<[string, Partial<Command>, string, string]>)('tells the end of a change in plain words: %s', async (status, overrides, kind, words) => {
    page({ ...device, active_command: change({ status: 'RUNNING' }) } as Device, { polled: change({ status, ...overrides }) })
    const toast = await screen.findByTestId('toast', {}, { timeout: 5000 })
    expect(toast.textContent).toBe(words)
    expect(toast.className).toBe(kind)
  })

  it('takes a list that came after the time limit as a finished sync', async () => {
    const late = change({ type: 'REFRESH_USERS', status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', dispatched_at: '2026-12-04T05:00:10Z' })
    page({ ...device, active_command: late, zkt: { ...device.zkt!, identity_snapshot_received_at: '2026-12-04T05:09:00Z' } } as unknown as Device)
    const box = await waitFor(() => {
      const found = document.querySelector('.command-progress')
      expect(found?.textContent).toContain('The machine confirmed it.')
      return found
    })
    expect(box?.textContent).not.toContain('did not answer in time')
  })
})
