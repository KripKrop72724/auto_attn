import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Device, RedundancyGroupState, RemovalPreview } from '../types'
import { DeviceDrawer } from './DeviceDrawer'
import { FleetMap } from './FleetMap'
import { QuarantineResolution, RedundancyCard } from './RedundancyCard'
import { claimantOutcome, RemoveDeviceDialog } from './RemoveDeviceDialog'
import { RemovedDevices } from './RemovedDevices'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const base: Device = {
  connector_id: 'connector-main', hardware_id: 'e0:72:a1:00:00:01', zone_id: 'ZONE-PESHAWAR-06', zone_name: 'Peshawar 06', device_id: '1',
  display_name: 'Peshawar 06', state: 'ONLINE', connected: true, firmware_version: '2.7.3', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: minutesAgo(0), current_activity: 'Live capture', last_error_code: null,
  zkt: { serial: 'TEST-SERIAL-1', capabilities: {} } as unknown as Device['zkt'],
}
const mainDevice: Device = {
  ...base,
  redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['connector-dup'], group_state: 'OK', dup_name: false },
}
const backupDevice: Device = {
  ...base, connector_id: 'connector-dup', hardware_id: 'e0:72:a1:00:00:02', display_name: 'Peshawar 06-DUP',
  redundancy: { role: 'BACKUP', primary_connector_id: 'connector-main', primary_display_name: 'Peshawar 06', backup_connector_ids: [], group_state: 'OK', dup_name: true },
}
const silent = (device: Device, minutes: number): Device => ({ ...device, state: 'OFFLINE', connected: false, last_seen_at: minutesAgo(minutes) })
const withGroup = (device: Device, group_state: RedundancyGroupState): Device => ({ ...device, redundancy: { ...device.redundancy!, group_state } })

const posts = vi.fn()
let preview: Partial<RemovalPreview> = {}
beforeEach(() => {
  deviceSnapshots.clear()
  posts.mockClear()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (init?.method === 'POST') { posts(path, JSON.parse(String(init.body))); return json({ device: base }) }
    if (path.endsWith('/removal-preview')) return json(preview)
    if (path === '/api/v1/removed-devices') return json({ rows: [{ connector_id: 'connector-old', display_name: 'Swat 01', removed_at: minutesAgo(90) }] })
    throw new Error(`Unexpected request: ${path}`)
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const card = (device: Device, devices: Device[]) => {
  const toast = { notice: vi.fn(), error: vi.fn() }
  render(<RedundancyCard device={device} devices={devices} toast={toast} onOpenDevice={vi.fn()} onChanged={async () => undefined} />)
  return toast
}

describe('Backup ESP card', () => {
  it('uses the word of the badge for a connected device with a problem, and does not say it is offline', () => {
    const degraded: Device = { ...mainDevice, state: 'DEGRADED' }
    card(degraded, [degraded, backupDevice])
    expect(screen.queryByText(/Running on backup/)).toBeNull()
    cleanup()
    card(backupDevice, [degraded, backupDevice])
    expect(screen.getByText(/^Main device:/).textContent).toMatch(/— Degraded · last contact/)
    cleanup()
    const degradedBackup: Device = { ...backupDevice, state: 'DEGRADED' }
    card(mainDevice, [mainDevice, degradedBackup])
    expect(screen.getByText(/^Backup ESP:/).textContent).toMatch(/— Degraded, reading the same terminal · last contact/)
  })

  it('says that a main device is offline when it really is', () => {
    const offline = silent(mainDevice, 30)
    card(offline, [offline, backupDevice])
    expect(screen.getByText(/Running on backup: this device is offline/)).toBeTruthy()
  })

  it('does not say that an offline backup reads the terminal', () => {
    const offline = silent(backupDevice, 54 * 24 * 60)
    card(mainDevice, [mainDevice, offline])
    expect(screen.getByText(/^Backup ESP:/).textContent).toMatch(/— Offline, set up for the same terminal · last contact 54 days ago\.$/)
    cleanup()
    const never: Device = { ...offline, last_seen_at: null }
    card(mainDevice, [mainDevice, never])
    expect(screen.getByText(/^Backup ESP:/).textContent).toMatch(/last contact never\.$/)
  })

  it('leaves the terminal out when the two boards report different ones', () => {
    const main = withGroup(mainDevice, 'SERIAL_DIFFERS')
    card(main, [main, backupDevice])
    expect(screen.queryByText(/reading the same terminal/)).toBeNull()
    expect(screen.getByText(/This backup reads a different terminal/)).toBeTruthy()
  })

  it('does not advise promoting a backup that is offline too, and warns in the window', async () => {
    const offlineMain = silent(mainDevice, 30)
    const offlineBackup = silent(backupDevice, 40)
    card(offlineBackup, [offlineMain, offlineBackup])
    expect(screen.getByText(/This backup is offline too/)).toBeTruthy()
    expect(screen.queryByText(/make this backup the main device/)).toBeNull()
    const promote = screen.getByRole('button', { name: 'Make this the main device' })
    expect(promote.className).toContain('secondary')
    fireEvent.click(promote)
    const dialog = await screen.findByRole('dialog', { name: 'Make this the main device?' })
    expect(within(dialog).getByText(/Peshawar 06-DUP is offline now \(last contact 40 minutes ago\)\. User changes cannot reach the terminal while it is offline\./)).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Make main device' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says nothing about offline while a healthy backup reconnects', async () => {
    const offlineMain = silent(mainDevice, 30)
    const reconnecting: Device = { ...backupDevice, connected: false }
    card(reconnecting, [offlineMain, reconnecting])
    expect(screen.getByText(/make this backup the main device/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Make this the main device' }))
    const dialog = await screen.findByRole('dialog', { name: 'Make this the main device?' })
    expect(within(dialog).queryByText(/is offline now/)).toBeNull()
  })

  it('says in the Unlink window that both boards are blocked, but not when they read different terminals', async () => {
    card(backupDevice, [mainDevice, backupDevice])
    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }))
    let dialog = await screen.findByRole('dialog', { name: 'Unlink this backup?' })
    expect(within(dialog).getByText(/blocks both of them as duplicates until one is removed or they are linked again/)).toBeTruthy()
    expect(within(dialog).getByText(/Attendance is still received\./)).toBeTruthy()
    cleanup()
    const differs = withGroup(backupDevice, 'SERIAL_DIFFERS')
    card(differs, [mainDevice, differs])
    fireEvent.click(screen.getByRole('button', { name: 'Unlink' }))
    dialog = await screen.findByRole('dialog', { name: 'Unlink this backup?' })
    expect(within(dialog).getByText('Peshawar 06-DUP stops being the backup for Peshawar 06.')).toBeTruthy()
  })

  it('says when ADD found more than one possible main device, and chooses none', async () => {
    const orphan = withGroup({ ...backupDevice, redundancy: { ...backupDevice.redundancy!, primary_connector_id: null } }, 'AMBIGUOUS_PRIMARY')
    const second: Device = { ...base, connector_id: 'connector-second' }
    card(orphan, [base, second, orphan])
    expect(screen.getByRole('heading', { name: 'Named as a backup, but ADD found more than one possible main device' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Link to main device…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Link to main device' })
    expect(within(dialog).getAllByRole('option', { name: 'Peshawar 06 · Online · same terminal' })).toHaveLength(2)
    expect((within(dialog).getByLabelText('Main device') as HTMLSelectElement).value).toBe('')
    expect((within(dialog).getByRole('button', { name: 'Link as backup' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('Keep both', () => {
  const blockedCard = (device: Device, devices: Device[]) => {
    const toast = { notice: vi.fn(), error: vi.fn() }
    render(<QuarantineResolution device={device} devices={devices} toast={toast} onOpenDevice={vi.fn()} onRemoveDevice={vi.fn()} onChanged={async () => undefined} />)
    return toast
  }

  it.each(['STANDALONE', 'BACKUP'] as const)('keeps the working device as the main device (free -DUP board, %s)', async (role) => {
    const working: Device = { ...base, state: 'QUARANTINED_DUPLICATE_SERIAL', redundancy: { role: 'STANDALONE', primary_connector_id: null, primary_display_name: null, backup_connector_ids: [], group_state: 'OK', dup_name: false } }
    const dup: Device = { ...working, connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP', connected: false, redundancy: { ...working.redundancy!, role, group_state: role === 'BACKUP' ? 'NO_PRIMARY' : 'OK', dup_name: true } }
    const toast = blockedCard(working, [working, dup])
    expect(screen.getByText(/Peshawar 06-DUP becomes the backup for this board/)).toBeTruthy()
    expect(screen.getByText('Peshawar 06-DUP').closest('p')!.textContent).toMatch(/— Quarantined duplicate serial, last contact/)
    fireEvent.click(screen.getByRole('button', { name: 'Keep both: link as backup' }))
    const link = await screen.findByRole('dialog', { name: 'Keep both boards?' })
    expect(within(link).getByText(/user changes go through Peshawar 06\./)).toBeTruthy()
    fireEvent.click(within(link).getByRole('button', { name: 'Link as backup' }))
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1))
    expect(posts.mock.calls[0][0]).toMatch(/\/connector-dup\/redundancy$/)
    expect(posts.mock.calls[0][1]).toMatchObject({ action: 'LINK', primary_connector_id: 'connector-main' })
    await waitFor(() => expect(toast.notice).toHaveBeenCalledWith('Peshawar 06-DUP is now the backup for Peshawar 06.'))
  })

  it('gives the same result in the window of the -DUP board', async () => {
    const working: Device = { ...base, state: 'QUARANTINED_DUPLICATE_SERIAL' }
    const dup: Device = { ...working, connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP', redundancy: { role: 'STANDALONE', primary_connector_id: null, primary_display_name: null, backup_connector_ids: [], group_state: 'OK', dup_name: true } }
    blockedCard(dup, [working, dup])
    fireEvent.click(screen.getByRole('button', { name: 'Keep both: link as backup' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Keep both boards?' })).getByRole('button', { name: 'Link as backup' }))
    await waitFor(() => expect(posts).toHaveBeenCalledTimes(1))
    expect(posts.mock.calls[0][0]).toMatch(/\/connector-dup\/redundancy$/)
    expect(posts.mock.calls[0][1]).toMatchObject({ primary_connector_id: 'connector-main' })
  })

  it('does not take a -DUP board away from the main device it already has', () => {
    const newBoard: Device = { ...base, connector_id: 'connector-new', display_name: 'Peshawar 06 new', state: 'QUARANTINED_DUPLICATE_SERIAL' }
    blockedCard(newBoard, [mainDevice, backupDevice, newBoard])
    expect(screen.getByText('Peshawar 06-DUP is already a backup, so it cannot be a main device.')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'Keep both: link as backup' }).map((button) => (button as HTMLButtonElement).disabled)).toEqual([false, true])
  })
})

describe('Remove and Restore windows', () => {
  const pairPreview: Partial<RemovalPreview> = {
    confirmation_phrase: 'Peshawar 06', connected: true, last_seen_at: minutesAgo(0), warnings: [], will_cancel: { commands: 2 },
    undelivered_punches: 14, identity_held_punches: 3, open_alerts: 0,
    serial_also_claimed_by: [{ connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP', linked_partner: true, quarantined: false, quarantine_lifted_by_removal: false }],
    redundancy: { role: 'PRIMARY', backups: [], promote_on_remove: { connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP' } },
  }
  const openRemove = async () => {
    render(<RemoveDeviceDialog device={mainDevice} onClose={vi.fn()} onRemoved={vi.fn()} />)
    const dialog = await screen.findByRole('dialog', { name: 'Remove Peshawar 06 from ADD?' })
    await within(dialog).findByText('ADD stops accepting this board.')
    return dialog
  }

  it('says that the backup is offline and sends no attendance', async () => {
    preview = pairPreview
    deviceSnapshots.replaceFleet([mainDevice, silent(backupDevice, 30 * 24 * 60)])
    const dialog = await openRemove()
    expect(within(dialog).getByText('Its backup Peshawar 06-DUP becomes the main device.').closest('li')!.textContent)
      .toBe('Its backup Peshawar 06-DUP becomes the main device. It is offline now (last contact 30 days ago). It sends no attendance until it is back.')
    expect(within(dialog).getByText('Peshawar 06-DUP is its linked backup, but it is offline now.')).toBeTruthy()
    expect(within(dialog).queryByText(/keeps working/)).toBeNull()
  })

  it('never tells people to unplug the board, and speaks of one held punch as one', async () => {
    preview = { ...pairPreview, identity_held_punches: 1 }
    const dialog = await openRemove()
    expect(within(dialog).getByText(/^It keeps running after you remove it/).textContent)
      .toBe('It keeps running after you remove it, but it will stop sending attendance to ADD. Ask IT to take it away or to set it up again. Do not unplug it yourself.')
    expect(within(dialog).getByText(/^1 punch is held/).textContent)
      .toBe('1 punch is held for a missing identity. It stays held and can still be released in Attendance.')
  })

  it.each([['online', backupDevice], ['degraded', { ...backupDevice, state: 'DEGRADED' }], ['reconnecting', { ...backupDevice, connected: false }]] as [string, Device][])(
    'keeps its words when the backup is %s', async (_name, backup) => {
      preview = pairPreview
      deviceSnapshots.replaceFleet([mainDevice, backup])
      const dialog = await openRemove()
      expect(within(dialog).queryByText(/offline now/)).toBeNull()
      expect(within(dialog).getByText('Peshawar 06-DUP is its linked backup and keeps working.')).toBeTruthy()
    })

  it('names the silent partner by the role of the board being removed', () => {
    const partner = { connector_id: 'x', display_name: 'X', linked_partner: true }
    expect(claimantOutcome(partner, 'PRIMARY', true)).toBe(' is its linked backup, but it is offline now.')
    expect(claimantOutcome(partner, 'BACKUP', true)).toBe(' is its linked main device, but it is offline now.')
  })

  const warnings: RemovalPreview['warnings'] = [
    { code: 'SEEN_RECENTLY', message: 'This board talked to ADD less than a minute ago.' },
    { code: 'UNSENT_ON_BOARD', message: 'At its last contact this board still held records.' },
    { code: 'UNDELIVERED_PUNCHES', message: '14 punches are still waiting.' },
    { code: 'IDENTITY_HELD_PUNCHES', message: '3 punches are held.' },
    { code: 'SAFE_REPAIR_CONTINUES', message: '1 safe repair check keeps running.' },
    { code: 'WORK_CANCELLED', message: 'These will be stopped.' },
    { code: 'QUARANTINE_LIFTED', message: 'Removing it frees the terminal.' },
    { code: 'BACKUP_PROMOTED', message: 'Its backup will become the main device.' },
    'A warning without a code.',
  ]
  const yellowBox = (dialog: HTMLElement) => within(within(dialog).getByText('A warning without a code.').closest('ul')!).getAllByRole('listitem').map((item) => item.textContent)

  it('repeats nothing in the yellow box that stands above it', async () => {
    preview = { ...pairPreview, warnings }
    const dialog = await openRemove()
    expect(yellowBox(dialog)).toEqual(['At its last contact this board still held records.', '1 safe repair check keeps running.', 'A warning without a code.'])
    expect(within(dialog).getByText('The attendance ADD already has, and its history, are kept.')).toBeTruthy()
    expect(within(dialog).getByText(/can still be released in Attendance\./)).toBeTruthy()
    expect(within(dialog).getByText('14 punches still waiting for Oracle will still be sent.')).toBeTruthy()
  })

  it('keeps the last contact warning when nothing above says that the board is online', async () => {
    preview = { ...pairPreview, connected: false, warnings }
    expect(yellowBox(await openRemove())[0]).toBe('This board talked to ADD less than a minute ago.')
  })

  it('says before a restore that both boards are blocked', async () => {
    render(<RemovedDevices toast={{ notice: vi.fn(), error: vi.fn() }} onRestored={async () => undefined} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Swat 01' }))
    const dialog = await screen.findByRole('dialog', { name: 'Restore Swat 01?' })
    expect(within(dialog).getByText(/blocks both of them as duplicates until one is removed or they are linked as a pair/)).toBeTruthy()
    expect(within(dialog).getByText(/Its own backup \(-DUP\) is linked again by itself\.$/)).toBeTruthy()
  })
})

describe('Fleet map', () => {
  it('uses the word of the badge for a connected backup with a problem, and keeps the colour of the main device', () => {
    const degradedMain: Device = { ...mainDevice, state: 'DEGRADED' }
    const props = { loading: false, onInspect: vi.fn(), onManageUsers: vi.fn(), formatRelativeTime: () => 'just now' }
    const { rerender } = render(<FleetMap {...props} devices={[mainDevice, { ...backupDevice, state: 'DEGRADED' }]} />)
    fireEvent.click(screen.getByRole('button', { name: /Peshawar, 1 device,/ }))
    expect(screen.getByText('Backup · Degraded')).toBeTruthy()
    rerender(<FleetMap {...props} devices={[degradedMain, backupDevice]} />)
    expect(screen.queryByText('Running on backup')).toBeNull()
    expect(screen.getByText('Degraded').className).toContain('pattern-waiting')
  })
})

describe('Refusals in the device window', () => {
  it('shows a refused user reread and a refused COMM Key change without the code at the end', async () => {
    const refusal = { detail: { code: 'WRITE_IN_PROGRESS', message: 'A user change is running. Wait for it to finish, then try again (WRITE_IN_PROGRESS)' } }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (init?.method === 'POST') { posts(path); return json(refusal, 409) }
      if (path.endsWith('/comm-key')) return json({ enabled: true, reveal_enabled: false, management_state: 'APPLIED', applied_revision: 1, desired_revision: 1, last_verified_at: null, verified_terminal_serial: null, last_error_code: null, managed: false, capabilities: { esp_only: true, esp_and_terminal: false, esp_and_terminal_block_reason: null, recovery_staging: false }, active_operation: null })
      return json(/\/devices\/[^/?]+$/.test(path) ? base : { rows: [] })
    }))
    const error = vi.fn()
    render(<DeviceDrawer seed={base} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn()} toast={{ notice: vi.fn(), error } as unknown as ReturnType<typeof useToast>} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Controls' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Request verified reread' }))
    await waitFor(() => expect(error).toHaveBeenLastCalledWith('A user change is running. Wait for it to finish, then try again.'))
    error.mockClear()
    const change = screen.getByRole('button', { name: 'Queue secure recovery' }) as HTMLButtonElement
    await waitFor(() => expect(change.disabled).toBe(false))
    const form = within(change.closest('.comm-key-controls') as HTMLElement)
    fireEvent.change(form.getByLabelText('New COMM Key'), { target: { value: '12345' } })
    fireEvent.change(form.getByLabelText(/^Type /), { target: { value: 'typed-here' } })
    fireEvent.change(form.getByLabelText('Confirm administrator password'), { target: { value: 'test-step-up' } })
    fireEvent.click(change)
    await waitFor(() => expect(posts).toHaveBeenLastCalledWith(expect.stringMatching(/\/comm-key\/changes$/)))
    await waitFor(() => expect(error).toHaveBeenLastCalledWith('A user change is running. Wait for it to finish, then try again.'))
  })
})
