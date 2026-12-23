import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import { cnicTooLong, typedCnicDigits } from '../lib/cnic'
import type { Device } from '../types'
import { CheckinNotifySettingsDialog } from './CheckinNotification'
import { UsersView } from './UsersWorkspace'

const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('keeps the digits of a pasted CNIC and says how many are too many', () => {
  expect(typedCnicDigits('90000-1234567-1')).toBe('9000012345671')
  expect(cnicTooLong('9000012345671')).toBe('')
  expect(cnicTooLong(typedCnicDigits('90000-12234567-1'))).toBe('This CNIC has 14 digits. It must have exactly 13.')
})

it('does not search for a shortened CNIC on Users', async () => {
  const device = {
    connector_id: 'connector-one', device_id: '1', display_name: 'TEST-MACHINE-01', state: 'ONLINE', connected: true,
    zkt: { serial: 'TEST0001', online: true, certification_state: 'CERTIFIED', snapshot_complete: true, capabilities: {} },
  } as unknown as Device
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.endsWith('/api/v1/devices/connector-one')) return response(device)
    if (path.includes('/identity-conflicts')) return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (path.includes('/historical-identities')) return response({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
    if (path.includes('/user-deletion-jobs/latest')) return response({ job: null })
    return response({ rows: [], next_cursor: null, device, identity_integrity: null })
  })
  vi.stubGlobal('fetch', fetchMock)
  function Page() {
    return <UsersView devices={[device]} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={0} toast={useToast()} refreshFleet={async () => {}} />
  }
  render(<Page />)
  const box = await screen.findByPlaceholderText('Exact 13-digit CNIC') as HTMLInputElement
  fireEvent.change(box, { target: { value: '90000-12234567-1' } })
  expect(box.value).toBe('90000122345671')
  expect(screen.getByText('14 of 13 digits')).toBeTruthy()
  fireEvent.blur(box)
  expect(box.getAttribute('aria-invalid')).toBe('true')
  // Longer than the page waits before it asks for a new filter.
  await new Promise((resolve) => window.setTimeout(resolve, 400))
  expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/people/search'))).toBe(false)
})

it('says it in the phone notification settings too', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => response({
    revision: 4, mode: 'PILOT', punch_policy: 'ALL_PUNCHES', pilot_zone_ids: [], pilot_cnics: [], updated_by: null,
    updated_at: null, endpoint_host: null, fallback_host: null, cnic_json_type: 'number', stale_window_hours: 12,
    coalesce_seconds: 120, retry_window_hours: 6, modes: ['OFF', 'PILOT', 'ALL'], punch_policies: ['ALL_PUNCHES'],
  })))
  render(<CheckinNotifySettingsDialog toast={{ notice: vi.fn(), error: vi.fn() }} onClose={() => {}} onSaved={() => {}} />)
  fireEvent.change(await screen.findByLabelText('Add employee CNIC'), { target: { value: '90000-12234567-1' } })
  expect(screen.getByText('This CNIC has 14 digits. It must have exactly 13.')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Add employee CNIC'), { target: { value: '90000' } })
  expect(screen.getByText('Enter all 13 digits of the CNIC.')).toBeTruthy()
})
