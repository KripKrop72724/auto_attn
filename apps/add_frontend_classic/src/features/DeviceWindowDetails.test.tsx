import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Alert, Device, FirmwareDiagnostics } from '../types'
import { DeviceDrawer } from './DeviceDrawer'
import { FirmwareHealth } from './FirmwareHealth'
import FirmwareProvisioning from './FirmwareProvisioning'
import { FleetMap } from './FleetMap'
import { RedundancyCard } from './RedundancyCard'
import { RemovedDevices } from './RemovedDevices'

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const base: Device = {
  connector_id: 'connector-karachi', hardware_id: 'e0:72:a1:00:00:01', zone_id: 'Karachi 01', zone_name: 'Karachi 01', device_id: '1',
  display_name: 'Karachi 01', state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: new Date().toISOString(), current_activity: 'Live capture', last_error_code: null, zkt: null,
}
let shown: Device = base
let openAlerts: Alert[] = []

beforeEach(() => {
  deviceSnapshots.clear()
  openAlerts = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/api/v1/removed-devices') return json({ rows: [{ connector_id: 'connector-old', display_name: 'Swat 01', removed_at: new Date().toISOString(), last_seen_at: null }] })
    if (path.endsWith('/removal-preview')) return json({ confirmation_phrase: shown.display_name })
    if (path.endsWith(`/api/v1/devices/${shown.connector_id}`)) return json(shown)
    if (path.endsWith('/comm-key')) return json({ enabled: false, capabilities: {}, active_operation: null })
    if (path.includes('queue=ACTIVE')) return json({ rows: openAlerts })
    return json({ rows: [] })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const toast = () => ({ notice: vi.fn(), error: vi.fn() }) as unknown as ReturnType<typeof useToast>
const open = (device: Device, fleet: Device[] = [device]) => {
  shown = device
  deviceSnapshots.replaceFleet(fleet)
  render(<DeviceDrawer seed={device} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn(async () => undefined)} toast={toast()} />)
}

describe('The top of the device window', () => {
  it('shows the name once and keeps the board number', async () => {
    open(base)
    const dialog = await screen.findByRole('dialog', { name: 'Karachi 01' })
    expect(within(dialog.querySelector<HTMLElement>('.dialog-header')!).getAllByText(/Karachi 01/)).toHaveLength(1)
    expect(within(dialog).getAllByText('e0:72:a1:00:00:01').length).toBeGreaterThan(0)
    fireEvent.click(await screen.findByRole('button', { name: 'Move to spare inventory' }))
    const spare = await screen.findByRole('dialog', { name: 'Move Karachi 01 to spare inventory?' })
    expect(within(spare).getByText('e0:72:a1:00:00:01')).toBeTruthy()
    fireEvent.click(within(spare).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('tab', { name: 'Controls' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove from ADD' }))
    const remove = await screen.findByRole('dialog', { name: 'Remove Karachi 01 from ADD?' })
    expect(within(remove).getByText('e0:72:a1:00:00:01')).toBeTruthy()
  })

  it('keeps a zone code that is not the name', async () => {
    open({ ...base, zone_id: 'KARACHI-SOUTH' })
    expect(await screen.findByText('KARACHI-SOUTH · e0:72:a1:00:00:01')).toBeTruthy()
  })

  it('says what the number on the Alerts tab counts', async () => {
    openAlerts = [{
      id: 41, connector_id: base.connector_id, code: 'ZKT_CLOCK_DRIFT', severity: 'WARNING', state: 'OPEN', message: 'The clock is wrong.',
      details: {}, first_seen_at: '2026-12-01T05:00:00Z', last_seen_at: '2026-12-01T05:00:00Z', acknowledged_at: null, resolved_at: null,
    } as unknown as Alert]
    open(base)
    expect(await screen.findByRole('tab', { name: /^Alerts\s*need action:\s*1$/ })).toBeTruthy()
  })
})

describe('A device that never reported', () => {
  const never: Device = { ...base, state: 'ONBOARDING', connected: false, last_seen_at: null }

  it('says “never” inside the sentences of the device window, the removed list and the map', async () => {
    open(never)
    expect(await screen.findByText(/· Last contact never$/)).toBeTruthy()
    cleanup()
    render(<RemovedDevices toast={toast()} onRestored={vi.fn(async () => undefined)} />)
    expect(await screen.findByText('Last contact never')).toBeTruthy()
    cleanup()
    render(<FleetMap devices={[never]} loading={false} onInspect={vi.fn()} onManageUsers={vi.fn()} formatRelativeTime={(value) => value || 'Never seen'} />)
    fireEvent.click(screen.getByRole('button', { name: /^Karachi, 1 device,/ }))
    expect(screen.getByText(/latest contact never$/)).toBeTruthy()
  })
})

describe('A companion program in “Prepare device”', () => {
  it('says that it has not connected yet, and for others when they last did', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    const companion = {
      companion_id: 'mac-1', platform: 'macos-arm64', application_version: '1.2.0', paired: true, revoked: false, online: false,
      update_required: false, paired_operator: 'admin', paired_at: null, last_contact_at: null,
    }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path.includes('/provisioning/companions')) return json({ rows: [companion, { ...companion, companion_id: 'mac-2', last_contact_at: new Date(Date.now() - 3 * 3_600_000).toISOString() }] })
      if (path.includes('/provisioning/capabilities')) return json({ enabled: true, supported_platforms: ['macos-arm64'], hardware_profile: 'esp32s3-n16r8', companion_min_version: '1.0.0', latest_bundle: null, can_start: true })
      if (path.includes('/provisioning/sessions')) return json({ rows: [], next_cursor: null, filtered_total: 0 })
      return new Response('{}', { status: 404 })
    }))
    const page = <FirmwareProvisioning revision={0} toast={{ ...toast(), toast: null, dismiss: vi.fn() }} username="admin" onSection={vi.fn()} />
    render(<RouterProvider router={createMemoryRouter([{ path: '/', element: page }])} />)
    expect((await screen.findByText(/mac-1/)).textContent).toMatch(/· not connected yet$/)
    expect(screen.getByText(/mac-2/).textContent).toMatch(/· last contact 3 hours ago$/)
  })
})

describe('Returning a spare', () => {
  const spare: Device = { ...base, connector_id: 'connector-spare', hardware_id: 'e0:72:a1:00:00:09', is_spare: true }
  const warning = /The active fleet already has a device called Karachi 01\. If you return this board now, two devices have this name\./

  it('warns when an active device already has the name, and the button still works', async () => {
    open(spare, [spare, base])
    expect(await screen.findByText(warning)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Return to active fleet' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says nothing when only another spare, or nobody, has the name', async () => {
    open(spare, [spare, { ...base, is_spare: true }])
    expect(await screen.findByRole('button', { name: 'Return to active fleet' })).toBeTruthy()
    expect(screen.queryByText(warning)).toBeNull()
  })

  it('says nothing for a device in service', async () => {
    open(base, [base, { ...base, connector_id: 'connector-twin' }])
    expect(await screen.findByRole('button', { name: 'Move to spare inventory' })).toBeTruthy()
    expect(screen.queryByText(warning)).toBeNull()
  })
})

describe('Backup ESP card right after a swap', () => {
  const paired = (role: 'PRIMARY' | 'BACKUP', device: Partial<Device>, ids: string[] = []): Device => ({
    ...base, ...device,
    redundancy: { role, primary_connector_id: role === 'BACKUP' ? base.connector_id : null, primary_display_name: null, backup_connector_ids: ids, group_state: 'OK', dup_name: false },
  })
  const main = paired('PRIMARY', {}, ['connector-dup'])
  const card = (devices: Device[]) => render(<RedundancyCard device={main} devices={devices} toast={toast()} onOpenDevice={vi.fn()} onChanged={async () => undefined} />)

  it('says that the backup is loading while the list still has its old role', async () => {
    const { rerender } = card([main, paired('PRIMARY', { connector_id: 'connector-dup', display_name: 'Karachi 01-DUP' }, [base.connector_id])])
    expect(screen.getByText('Loading its backup…')).toBeTruthy()
    rerender(<RedundancyCard device={main} devices={[main, paired('BACKUP', { connector_id: 'connector-dup', display_name: 'Karachi 01-DUP' })]} toast={toast()} onOpenDevice={vi.fn()} onChanged={async () => undefined} />)
    await waitFor(() => expect(screen.getByText(/^Backup ESP:/)).toBeTruthy())
    expect(screen.queryByText('Loading its backup…')).toBeNull()
  })

  it('still says when the backup is really not in the list', () => {
    card([main])
    expect(screen.getByText('Its backup is not in the device list right now.')).toBeTruthy()
  })
})

describe('The card “Attendance preservation”', () => {
  const value = (name: string) => screen.getByText(name).parentElement!.querySelector('dd')!.textContent
  const show = (more: Partial<FirmwareDiagnostics>) => render(<FirmwareHealth bootId="current" observedAt={new Date().toISOString()} diagnostics={{
    schema_version: 1, boot_id: 'current', delivery_authority: 'ADD', workers: [], queues: [],
    storage: { durability: 'DEGRADED', persistence_verified: true, recovery_complete: true }, ...more,
  }} />)

  it('writes long numbers with commas', () => {
    show({
      storage: { durability: 'DEGRADED', persistence_verified: true, recovery_complete: true, read_failures: 1202074, write_failures: 80696, legacy_read_faults: 0 },
      ota_runtime: { boot_health_checks: 23036, boot_health_last_ready: true },
    })
    expect(value('Read failures')).toBe('1,202,074')
    expect(value('Write failures')).toBe('80,696')
    expect(value('Active legacy read faults')).toBe('0')
    expect(value('Persistence probe failures')).toBe('Not reported')
    expect(value('Local boot checks')).toBe('23,036 · Last check ready')
  })

  it('writes states in normal letters', () => {
    show({ ota_runtime: { state: 'READY_TO_BOOT', last_error: 'DOWNLOAD_INCOMPLETE' }, reconciliation_mode: 'APPEND_TAIL_ASSURANCE' })
    expect(value('Reported OTA state')).toBe('Ready to boot')
    expect(value('Reported OTA error')).toBe('Download incomplete')
    expect(value('Active reconciliation mode')).toBe('Append tail assurance')
  })

  it('says when a state was not reported', () => {
    show({})
    expect(value('Reported OTA state')).toBe('Not reported')
    expect(value('Active reconciliation mode')).toBe('Not reported')
  })
})
