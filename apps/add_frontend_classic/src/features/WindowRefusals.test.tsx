import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { ApiError, passwordRejected, SESSION_CHANGED_CODE } from '../api'
import type { useToast } from '../App'
import type {
  Device, DeviceUser, FirmwareCampaign, FirmwareDeployment, HistoricalIdentityCandidate, IdentityConflictGroup, UserDeletionJob,
} from '../types'
import { AttendanceRecovery } from './AttendanceRecovery'
import { DeviceDrawer } from './DeviceDrawer'
import { RetryTargetDialog } from './FirmwareRetry'
import {
  BulkDeletionDialog, BulkDeletionProgress, HistoricalIdentityResolutionDialog, IdentityResolutionDialog, UserOperationDialog,
} from './Users'
import { UsersView } from './UsersWorkspace'

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad', device_id: '1',
  display_name: 'Islamabad 01', state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: '2026-11-04T09:15:42Z', current_activity: 'Live capture', last_error_code: null,
  zkt: null,
} as Device
const user = {
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Ayesha Khan', cnic_masked: '35202-1234567-1',
  cnic: '3520212345671', cnic_available: true, identity_complete: true, identity_conflict_code: null, identity_conflict_members: [],
  identity_conflict_resolved: false, identity_resolution_id: null, shift_worker: false, privilege: 0, present: true,
  lifecycle_state: 'ACTIVE', row_version: 3, observed_at: null, machine_name_preview: 'Ayesha-3520212345671',
  current_command_state: null, read_only: false,
} as unknown as DeviceUser
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() } as ReturnType<typeof useToast>

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const refusal = () => json({ detail: 'Password confirmation failed.' }, 403)

// Every request that changes something waits until the test answers it; the rest gets `read`.
function heldServer(read: (path: string) => unknown = () => ({ rows: [] })) {
  const waiting: Array<(value: Response) => void> = []
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    init?.method && init.method !== 'GET'
      ? new Promise<Response>((resolve) => waiting.push(resolve))
      : Promise.resolve(json(read(String(input))))))
  return {
    waiting,
    refuse: async () => { await act(async () => { waiting.splice(0).forEach((answer) => answer(refusal())) }) },
  }
}

const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })
const box = (label: string) => screen.getByLabelText(label) as HTMLInputElement
const PASSWORD = 'Confirm administrator password'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('passwordRejected', () => {
  it('is true only for a password the server checked and refused', () => {
    expect(passwordRejected(new ApiError(403, 'Password confirmation failed.'))).toBe(true)
    expect(passwordRejected(new ApiError(403, 'Your session changed.', {}, null, SESSION_CHANGED_CODE))).toBe(false)
    expect(passwordRejected(new ApiError(409, 'Device already has an active command.'))).toBe(false)
    expect(passwordRejected(new Error('offline'))).toBe(false)
  })
})

const group = {
  group_token: 'group-one', cnic_masked: '35202-1234567-1', classification: 'EXACT_NAME_MATCH', status: 'UNRESOLVED', resolution_id: null,
  members: [{ user_key: 'user-one', row_version: 3, display_name: 'Ayesha Khan', user_id: '1007', uid: '7' }],
} as unknown as IdentityConflictGroup
const candidate = {
  source_user_key: 'old-user', uid: '7', user_id: '1007', display_name: 'Ayesha Khan', row_version: 2, event_count: 4,
  first_event_at: null, last_event_at: null, resolution_path: 'HR_DIRECTORY_EVIDENCE', operator_actionable: true,
} as unknown as HistoricalIdentityCandidate

const windows: Array<[string, (onClose: () => void) => ReactNode, () => void, string]> = [
  ['Edit device user', (onClose) => <UserOperationDialog state={{ mode: 'edit', user }} device={device} onClose={onClose} onCommand={vi.fn()} toast={toast} />,
    () => { type('Full canonical name', 'Ayesha K') }, 'Confirm operation'],
  ['Verify same employee', (onClose) => <IdentityResolutionDialog state={{ mode: 'resolve', group }} device={device} onClose={onClose} onComplete={vi.fn()} toast={toast} />,
    () => { type('Audit reason', 'Checked with HR today'); type(/SAME EMPLOYEE/, 'SAME EMPLOYEE') }, 'Approve same employee'],
  ['Verify employee details', (onClose) => <HistoricalIdentityResolutionDialog simple state={{ candidate }} device={device} onClose={onClose} onComplete={async () => undefined} toast={toast} />,
    () => {
      type('Verified CNIC', '3520212345671')
      type('HR employee ID', '42')
      type('How did you verify this?', 'Checked with HR today')
      fireEvent.click(screen.getByLabelText(/I verified these details/))
    }, 'Save verified HR evidence'],
  ['Delete 1 terminal user', (onClose) => <BulkDeletionDialog users={[user]} device={device} onRevalidate={async () => ({ users: [user], changed: false })} onClose={onClose} onCreated={vi.fn()} />,
    () => { type('Audit reason', 'Left the office'); type(/^Type/, screen.getByText(/^Type “/).textContent!.match(/“(.*)”/)![1]) }, 'Delete 1 user safely'],
]

it('names the box as it is labelled when the CNIC is too short', () => {
  render(<HistoricalIdentityResolutionDialog simple state={{ candidate }} device={device} onClose={vi.fn()} onComplete={async () => undefined} toast={toast} />)
  type('Verified CNIC', '35202')
  fireEvent.submit(screen.getByLabelText('Verified CNIC').closest('form')!)
  expect(screen.getByRole('alert').textContent).toBe('Verified CNIC must contain exactly 13 digits.')
})

describe('a window while ADD is still sending', () => {
  it.each(windows)('%s stays open until the answer, shows the refusal and empties a wrong password', async (title, element, fill, button) => {
    const server = heldServer()
    const onClose = vi.fn()
    render(<>{element(onClose)}</>)
    const dialog = within(screen.getByRole('dialog', { name: title }))
    fill()
    type(PASSWORD, 'wrong-password')
    fireEvent.click(dialog.getByRole('button', { name: button }))
    await waitFor(() => expect(server.waiting).toHaveLength(1))

    const cancel = dialog.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    expect(cancel.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(dialog.getByRole('button', { name: 'Close dialog' }))
    expect(onClose).not.toHaveBeenCalled()

    await server.refuse()
    expect(dialog.getByRole('alert').textContent).toBe('Password confirmation failed.')
    expect(box(PASSWORD).value).toBe('')
    if (title === 'Edit device user') expect(box('Full canonical name').value).toBe('Ayesha K')
    expect(cancel.disabled).toBe(false)
    fireEvent.click(cancel)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the password after another refusal', async () => {
    const server = heldServer()
    render(<>{windows[0][1](vi.fn())}</>)
    windows[0][2]()
    type(PASSWORD, 'right-password')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm operation' }))
    await waitFor(() => expect(server.waiting).toHaveLength(1))
    await act(async () => { server.waiting[0](json({ detail: 'This user was changed meanwhile.' }, 409)) })
    expect(screen.getByRole('alert').textContent).toBe('This user was changed meanwhile.')
    expect(box(PASSWORD).value).toBe('right-password')
  })

  it('Retry same target stays open until the answer', async () => {
    const deployment = { deployment_id: 'deployment-one', connector_id: 'connector-one', display_name: 'Islamabad 01', target_version: '2.7.5', previous_version: '2.6.15' } as unknown as FirmwareDeployment
    const server = heldServer(() => ({ available: true, stability_warnings: [], pending_deployments: 0, esp_state: null }))
    const onClose = vi.fn()
    render(<RetryTargetDialog campaign={{ campaign_id: 'campaign-one' } as FirmwareCampaign} deployment={deployment} onClose={onClose} onChanged={async () => undefined} toast={toast} />)
    const retry = screen.getByRole('button', { name: 'Retry same target' }) as HTMLButtonElement
    await waitFor(() => expect(retry.disabled).toBe(false))
    fireEvent.click(retry)
    const keep = screen.getByRole('button', { name: 'Keep paused' }) as HTMLButtonElement
    expect(keep.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { server.waiting[0](json({ detail: 'The review changed.' }, 409)) })
    expect(screen.getByRole('alert').textContent).toBe('The review changed.')
    expect(keep.disabled).toBe(false)
  })
})

describe('windows of the Users page', { timeout: 20_000 }, () => {
  const show = (changes: Partial<Device>) => {
    const row = { ...device, ...changes } as Device
    const server = heldServer((path) => path.endsWith('/devices/connector-one') ? row
      : path.includes('/historical-identities') ? { totals: { unresolved_events: 0, candidate_users: 0 }, rows: [], unassigned_groups: [] }
        : path.includes('/identity-conflicts') ? { unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] }
          : path.includes('/user-deletion-jobs/latest') ? { job: null } : { rows: [], next_cursor: null, device: row })
    render(<UsersView devices={[row]} selectedDeviceId="connector-one" onSelectDevice={vi.fn()} revision={0} toast={toast} refreshFleet={async () => undefined} />)
    return server
  }

  it('Revoke enrollment access stays open until the answer', async () => {
    const server = show({ active_lease: { lease_id: 'lease-one', state: 'ACTIVE', expires_at: '2026-11-04T09:25:42Z' } as unknown as Device['active_lease'] })
    fireEvent.click(await screen.findByRole('button', { name: /^Revoke/ }, { timeout: 8_000 }))
    const dialog = within(screen.getByRole('dialog', { name: 'Revoke enrollment access' }))
    fireEvent.change(dialog.getByLabelText(/REVOKE ACCESS/), { target: { value: 'REVOKE ACCESS' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Revoke access' }))
    expect((dialog.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'Revoke enrollment access' })).toBeTruthy()
    await server.refuse()
    expect(dialog.getByRole('alert').textContent).toContain('Password confirmation failed.')
  })

  it('Confirm physical terminal stays open until the answer and empties a wrong password', async () => {
    const server = show({ zkt: { serial: 'TEST0001', confirmed_serial: null, expected_serial: null, terminal_binding_state: 'SERIAL_CONFIRMATION_REQUIRED', capabilities: {} } as unknown as Device['zkt'] })
    fireEvent.click(await screen.findByRole('button', { name: /Confirm terminal serial/i }, { timeout: 8_000 }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.change(dialog.getByLabelText('ADD administrator password'), { target: { value: 'wrong-password' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Confirm terminal serial' }))
    expect((dialog.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBeTruthy()
    await server.refuse()
    expect(dialog.getByRole('alert').textContent).toContain('Password confirmation failed.')
    expect((dialog.getByLabelText('ADD administrator password') as HTMLInputElement).value).toBe('')
  })
})

describe('other password boxes after a wrong password', () => {
  it('empties the box for cancelling a bulk deletion', async () => {
    const job = { job_id: 'job-one', status: 'RUNNING', counts: { requested: 2, succeeded: 0, failed: 0, canceled: 0, expired: 0, pending: 2 }, items: [] } as unknown as UserDeletionJob
    render(<BulkDeletionProgress job={job} onCancel={async () => { throw new ApiError(403, 'Password confirmation failed.') }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel untouched users' }))
    type('Administrator password to cancel', 'wrong-password')
    fireEvent.click(screen.getByRole('button', { name: 'Confirm cancel' }))
    await waitFor(() => expect(box('Administrator password to cancel').value).toBe(''))
  })

  it('empties the box beside Restart terminal in the device window', async () => {
    const confirmed = { ...device, zkt: { serial: 'TEST0001', capabilities: { protocol_restart: true } } as unknown as Device['zkt'] }
    const server = heldServer((path) => path.endsWith('/devices/connector-one') ? confirmed : path.endsWith('/comm-key') ? { enabled: false, capabilities: {}, active_operation: null } : { rows: [] })
    render(<DeviceDrawer seed={confirmed} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn()} toast={toast} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Controls' }))
    const card = within(screen.getByRole('heading', { name: 'Restart ZKT terminal' }).closest('article') as HTMLElement)
    fireEvent.change(card.getByLabelText(PASSWORD), { target: { value: 'wrong-password' } })
    fireEvent.click(card.getByRole('button', { name: 'Restart terminal' }))
    await waitFor(() => expect(server.waiting).toHaveLength(1))
    await server.refuse()
    expect(toast.error).toHaveBeenCalled()
    expect((card.getByLabelText(PASSWORD) as HTMLInputElement).value).toBe('')
  })
})

describe('Recovery', () => {
  const delivery = { safe_retryable: 1, missing_outbox: 0, stale_in_flight: 0, identity_held: 0, permanent_review: 0, status_counts: {} }
  const summary = { schema_version: '1', preview_enabled: true, execution_enabled: true, delivery, source: { zkt_invalid_time: 0, zkt_malformed: 0, hikvision: {} }, metrics_computed_at: '2026-11-04T09:15:42Z' }
  const preview = { candidate_digest: 'a'.repeat(64), preview_expires_at: '2026-11-04T09:25:42Z', confirmation: 'RETRY 1', counts: { eligible: 1, excluded: 0, identity_held: 0, permanent_review: 0 }, rows: [], excluded_rows: [], preview_signature: 'signed' }

  it('keeps the place of "Figures as of" free while the figures load, and drops it when they fail', async () => {
    let answer: (value: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => String(input).includes('/summary')
      ? new Promise<Response>((resolve) => { answer = resolve })
      : Promise.resolve(json({ rows: [], totals: { open: 0 } }))))
    render(<AttendanceRecovery revision={0} toast={toast} />)
    const line = document.querySelector('.recovery-metrics-note') as HTMLElement
    expect(line.style.visibility).toBe('hidden')
    expect(line.textContent?.trim()).toBe('')
    await act(async () => { answer(json(summary)) })
    expect(await screen.findByText(/Figures as of/)).toBe(line)
    expect(line.style.visibility).toBe('')
    cleanup()

    render(<AttendanceRecovery revision={0} toast={toast} />)
    await act(async () => { answer(json({ detail: 'Recovery figures are not available.' }, 422)) })
    await screen.findByText('Recovery figures are not available.')
    expect(document.querySelector('.recovery-metrics-note')).toBeNull()
  })
})
