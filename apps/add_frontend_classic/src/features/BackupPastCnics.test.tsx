import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, DeviceUser } from '../types'
import { UsersView } from './UsersWorkspace'

// "Past CNICs…" on the page of a -DUP backup: past punches are corrected from the main device only.

const device: Device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'LF-ZONE-SWAT-01-DUP',
  device_id: '1', display_name: 'LF-ZONE-SWAT-01-DUP', state: 'ONLINE', connected: true,
  firmware_version: '2.8.2', onboarding_generation: 2, last_onboarded_at: null,
  last_seen_at: '2026-12-12T10:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: {
    id: 1, serial: 'PGB1261300035', expected_serial: 'PGB1261300035', ip_address: '192.0.2.10',
    model: 'MB20', platform: 'ZLM60', online: true, connection_state: 'ONLINE', consecutive_failures: 0,
    consecutive_successes: 3, flap_count_15m: 0, last_transition_at: null, last_online_at: null,
    offline_since: null, stability_since: null, backoff_until: null, probe_latency_ms: 9,
    certification_state: 'CERTIFIED', certification_observations: 2,
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
    snapshot_complete: true, writes_disabled_reason: null, user_count: 1, attendance_count: 10,
    device_time: null, device_time_sampled_at: null, drift_seconds: 0, last_reconcile_at: null, next_restart_at: null,
  },
}
const person: DeviceUser = {
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Hamid Khan',
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, observed_at: '2026-12-12T08:00:00Z', machine_name_preview: 'Hamid-3520212345671',
  current_command_state: null, read_only: false,
}
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

function Harness({ shown, devices, onSelectDevice }: { shown: Device; devices: Device[]; onSelectDevice: (id: string) => void }) {
  const toast = useToast()
  return <UsersView devices={devices} selectedDeviceId="connector-one" onSelectDevice={onSelectDevice} revision={0} toast={toast} refreshFleet={async () => {}} />
}

const openMenu = async (redundancy: unknown) => {
  const shown = { ...device, redundancy } as Device
  const main = { ...device, connector_id: 'connector-main', hardware_id: 'hw-main', display_name: 'LF-ZONE-SWAT-01' } as Device
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.endsWith('/api/v1/devices/connector-one')) return response(shown)
    if (path.includes('/identity-conflicts')) return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (path.includes('/historical-identities')) return response({ totals: {}, rows: [], unassigned_groups: [] })
    if (path.includes('/cnic-changes')) return response({ rows: [], next_cursor: null })
    if (path.includes('/bulk-deletion')) return response(null)
    if (path.includes('/users')) return response({ rows: [person], next_cursor: null, total: 1 })
    return response({})
  })
  vi.stubGlobal('fetch', fetchMock)
  const onSelectDevice = vi.fn()
  render(<Harness shown={shown} devices={[shown, main]} onSelectDevice={onSelectDevice} />)
  fireEvent.click(await screen.findByLabelText('More actions for Hamid Khan'))
  const entry = screen.getByRole('button', { name: 'Past CNICs of Hamid Khan' }) as HTMLButtonElement
  return { entry, onSelectDevice, fetchMock }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('Past CNICs… on a backup ESP', () => {
  it('says that it opens the main device, and does', async () => {
    const { entry, onSelectDevice, fetchMock } = await openMenu({ role: 'BACKUP', primary_connector_id: 'connector-main' })
    expect([entry.disabled, entry.querySelector('small')?.textContent]).toEqual([false, 'Opens LF-ZONE-SWAT-01, where this is done.'])
    fireEvent.click(entry)
    expect(onSelectDevice).toHaveBeenCalledWith('connector-main')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/past-cnics'))).toBe(false)
  })

  it('is off with the reason when no main device is known', async () => {
    const { entry } = await openMenu({ role: 'BACKUP' })
    expect([entry.disabled, entry.querySelector('small')?.textContent]).toEqual([true, 'This is a backup ESP. Manage users on its main device.'])
  })

  it('opens the window as before on a machine without a backup role', async () => {
    const { entry, onSelectDevice } = await openMenu({ role: 'STANDALONE' })
    expect(entry.querySelector('small')?.textContent).toBe('Correct punches saved under an older CNIC')
    fireEvent.click(entry)
    expect(await screen.findByRole('dialog', { name: /Past CNICs of Hamid Khan/ })).toBeTruthy()
    expect(onSelectDevice).not.toHaveBeenCalled()
  })
})
