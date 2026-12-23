import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Device, RemovalPreview, RemovedDevice } from '../types'
import { DeviceDrawer, DRAWER_REFRESH_MS } from './DeviceDrawer'
import { claimantOutcome, RemoveDeviceDialog } from './RemoveDeviceDialog'
import { RemovedDevices } from './RemovedDevices'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
})

const base: Device = {
  connector_id: 'connector-main',
  hardware_id: 'e0:72:a1:00:00:01',
  zone_id: 'ZONE-PESHAWAR-06',
  zone_name: 'Peshawar 06',
  device_id: '1',
  display_name: 'Peshawar 06',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.7.3',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: '2026-12-03T05:00:00Z',
  current_activity: 'Live capture',
  last_error_code: null,
  zkt: { serial: 'CKPG221260408', capabilities: {} } as unknown as Device['zkt'],
}

const preview: RemovalPreview = {
  confirmation_phrase: 'Peshawar 06',
  connected: true,
  last_seen_at: '2026-12-03T05:00:00Z',
  warnings: ['A firmware update is waiting for this board.', { message: 'History check paused.' }],
  will_cancel: { commands: 2, reconciliations: 1, user_deletions: 0, comm_key_operations: 0, admin_leases: 1, firmware_updates: 0, repairs: 0, force_release_checks: 0 },
  undelivered_punches: 14,
  identity_held_punches: 3,
  open_alerts: 2,
  serial_also_claimed_by: [{ connector_id: 'connector-new', display_name: 'Peshawar 06 new board', friendly_name: 'Peshawar 06 new board', linked_partner: false, quarantined: true, quarantine_lifted_by_removal: true }],
  redundancy: { role: 'PRIMARY', backups: [{ connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP' }], promote_on_remove: { connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP' } },
}

type Handler = (path: string, init?: RequestInit) => Response | Promise<Response> | undefined
let handler: Handler = () => undefined
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input)
  const answer = await handler(path, init)
  if (answer) return answer
  throw new Error(`Unexpected request: ${init?.method || 'GET'} ${path}`)
})
const posts = (suffix: string) => fetchMock.mock.calls
  .filter(([input, init]) => String(input).endsWith(suffix) && init?.method === 'POST')
  .map(([, init]) => JSON.parse(String(init?.body)))

const toastStub = () => ({ notice: vi.fn(), error: vi.fn() }) as unknown as ReturnType<typeof useToast>

beforeEach(() => {
  deviceSnapshots.clear()
  fetchMock.mockClear()
  handler = () => undefined
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('RemoveDeviceDialog', () => {
  const fill = (name: string, reason: string) => {
    fireEvent.change(screen.getByLabelText(/Type the device name to confirm/), { target: { value: name } })
    fireEvent.change(screen.getByLabelText('Why are you removing it?'), { target: { value: reason } })
  }

  it('explains the removal from the preview and enables the button only for the exact name and a reason', async () => {
    handler = (path) => path.endsWith('/removal-preview') ? json(preview) : undefined
    render(<RemoveDeviceDialog device={base} onClose={vi.fn()} onRemoved={vi.fn()} />)
    const dialog = await screen.findByRole('dialog', { name: 'Remove Peshawar 06 from ADD?' })
    await within(dialog).findByText(/This board is online now/)
    expect(within(dialog).getByText(/it will stop sending attendance to ADD/)).toBeTruthy()
    expect(within(dialog).getByText('ADD stops accepting this board.')).toBeTruthy()
    expect(within(dialog).getByText('14 punches still waiting for Oracle will still be sent.')).toBeTruthy()
    expect(within(dialog).getByText(/its MAC is freed/i)).toBeTruthy()
    expect(within(dialog).getByText(/restore it later from Fleet › Removed/)).toBeTruthy()
    expect(within(dialog).getByText('Its backup Peshawar 06-DUP becomes the main device.')).toBeTruthy()
    expect(within(dialog).getByText('2 queued commands')).toBeTruthy()
    expect(within(dialog).getByText('1 history check job')).toBeTruthy()
    expect(within(dialog).getByText('1 temporary admin access')).toBeTruthy()
    expect(within(dialog).queryByText(/user deletion/)).toBeNull()
    expect(within(dialog).getByText(/Peshawar 06 new board will stop being blocked as a duplicate/)).toBeTruthy()
    expect(within(dialog).getByText('History check paused.')).toBeTruthy()
    expect(within(dialog).getByText(/board keeps running until it is unplugged/)).toBeTruthy()

    const submit = within(dialog).getByRole('button', { name: 'Remove from ADD' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fill('Peshawar 0', 'Board replaced on site')
    expect(submit.disabled).toBe(true)
    fill('Peshawar 06', 'gone')
    expect(submit.disabled).toBe(true)
    fill('peshawar 06', 'Board replaced on site')
    expect(submit.disabled).toBe(false)
    fill('Peshawar 06', 'Board replaced on site')
    expect(submit.disabled).toBe(false)
  })

  it('removes with one idempotency key and maps refusals to plain words', async () => {
    let attempt = 0
    handler = (path, init) => {
      if (path.endsWith('/removal-preview')) return json(preview)
      if (path.endsWith('/remove') && init?.method === 'POST') {
        attempt += 1
        if (attempt === 1) return json({ detail: { code: 'DEVICE_BUSY', message: 'DEVICE_BUSY' } }, 409)
        if (attempt === 2) return json({ detail: 'CONFIRMATION_MISMATCH' }, 409)
        return json({ device: { ...base, removed_at: '2026-12-03T06:00:00Z' }, promoted: { connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP' }, cancelled: {}, cleared_quarantine: [{ connector_id: 'connector-new', display_name: 'Peshawar 06 new board', friendly_name: 'Peshawar 06 new board' }] })
      }
      return undefined
    }
    const onRemoved = vi.fn()
    render(<RemoveDeviceDialog device={base} onClose={vi.fn()} onRemoved={onRemoved} />)
    await screen.findByText(/This board is online now/)
    fill('Peshawar 06', '  Board replaced on site  ')
    fireEvent.click(screen.getByRole('button', { name: 'Remove from ADD' }))
    expect(await screen.findByText(/ADD is busy with this device right now\. Try again in a few seconds\./)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove from ADD' }))
    expect(await screen.findByText(/name you typed does not match/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove from ADD' }))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(onRemoved.mock.calls[0][0]).toMatchObject({ promoted: { display_name: 'Peshawar 06-DUP' } })
    const bodies = posts('/connector-main/remove')
    expect(bodies).toHaveLength(3)
    expect(bodies[0]).toMatchObject({ typed_confirmation: 'Peshawar 06', reason: 'Board replaced on site' })
    expect(bodies[0]).not.toHaveProperty('password')
    expect(new Set(bodies.map((body) => body.idempotency_key)).size).toBe(1)
  })

  it('words each board on the terminal from the backend flags and labels every backend work key', async () => {
    const backupPreview: RemovalPreview = {
      ...preview,
      confirmation_phrase: 'Peshawar 06-DUP',
      warnings: [],
      will_cancel: { commands: 0, reconciliations: 1, user_deletions: 1, comm_key_operations: 2, admin_leases: 0, firmware_updates: 1, repairs: 1, force_release_checks: 1 },
      serial_also_claimed_by: [
        { connector_id: 'connector-main', display_name: 'Peshawar 06', linked_partner: true, quarantined: false, quarantine_lifted_by_removal: false },
        { connector_id: 'connector-third', display_name: 'Peshawar 06 third board', linked_partner: false, quarantined: true, quarantine_lifted_by_removal: false },
        { connector_id: 'connector-spare', display_name: 'Peshawar 06 spare', linked_partner: false, quarantined: false, quarantine_lifted_by_removal: false },
      ],
      redundancy: { role: 'BACKUP', backups: [], promote_on_remove: null },
    }
    handler = (path) => path.endsWith('/removal-preview') ? json(backupPreview) : undefined
    render(<RemoveDeviceDialog device={{ ...base, connector_id: 'connector-dup', display_name: 'Peshawar 06-DUP' }} onClose={vi.fn()} onRemoved={vi.fn()} />)
    const dialog = await screen.findByRole('dialog', { name: 'Remove Peshawar 06-DUP from ADD?' })
    expect(await within(dialog).findByText('Peshawar 06 is its linked main device and keeps working.')).toBeTruthy()
    expect(within(dialog).getByText('Peshawar 06 third board stays blocked: another board still reads this terminal.')).toBeTruthy()
    expect(within(dialog).getByText('Peshawar 06 spare also reads this terminal.')).toBeTruthy()
    expect(within(dialog).queryByText(/stop being blocked as a duplicate\./)).toBeNull()
    for (const label of ['1 history check job', '1 user deletion job', '2 COMM Key changes', '1 firmware update', '1 repair job', '1 force release check']) {
      expect(within(dialog).getByText(label)).toBeTruthy()
    }
    expect(within(dialog).queryByText(/reconciliations|user deletions|firmware updates|repairs/)).toBeNull()
  })

  it('names the linked partner by the role of the board being removed', () => {
    const partner = { connector_id: 'x', display_name: 'X', linked_partner: true, quarantined: false, quarantine_lifted_by_removal: false }
    expect(claimantOutcome(partner, 'PRIMARY')).toBe(' is its linked backup and keeps working.')
    expect(claimantOutcome(partner, 'BACKUP')).toBe(' is its linked main device and keeps working.')
    expect(claimantOutcome(partner, null)).toBe(' is its linked main device or backup and keeps working.')
    expect(claimantOutcome({ ...partner, linked_partner: false, quarantined: true, quarantine_lifted_by_removal: true })).toBe(' will stop being blocked as a duplicate.')
    expect(claimantOutcome({ connector_id: 'y', display_name: 'Y' })).toBe(' also reads this terminal.')
  })

  it('keeps the button disabled and offers a retry when the preview fails', async () => {
    let calls = 0
    handler = (path) => {
      if (!path.endsWith('/removal-preview')) return undefined
      calls += 1
      return calls === 1 ? json({ detail: 'boom' }, 500) : json(preview)
    }
    render(<RemoveDeviceDialog device={base} onClose={vi.fn()} onRemoved={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Try again/ }))
    expect(await screen.findByText(/This board is online now/)).toBeTruthy()
  })
})

describe('RemovedDevices', () => {
  const removed: RemovedDevice = {
    connector_id: 'connector-old',
    display_name: 'Swat LF 52',
    zone_name: 'Swat',
    original_hardware_id: 'a4:e5:e8:00:00:52',
    terminal_serial: 'AEH2232460004',
    removed_at: '2026-11-27T05:00:00Z',
    removed_by: 'StateHealthAdmin',
    removed_reason: 'Board replaced',
    last_seen_at: '2026-11-26T05:00:00Z',
  }

  it('lists removed devices and restores one with a reason', async () => {
    let restored = false
    handler = (path, init) => {
      if (path === '/api/v1/removed-devices') return json({ rows: restored ? [] : [removed] })
      if (path.endsWith('/connector-old/restore') && init?.method === 'POST') { restored = true; return json({ device: base }) }
      return undefined
    }
    const toast = toastStub()
    const onRestored = vi.fn(async () => undefined)
    render(<RemovedDevices toast={toast} onRestored={onRestored} />)
    expect(await screen.findByText('Swat LF 52')).toBeTruthy()
    expect(screen.getByText(/MAC a4:e5:e8:00:00:52 · Terminal AEH2232460004/)).toBeTruthy()
    expect(screen.getByText(/by StateHealthAdmin/)).toBeTruthy()
    expect(screen.getByText('Why: Board replaced')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Restore Swat LF 52' }))
    const dialog = await screen.findByRole('dialog', { name: 'Restore Swat LF 52?' })
    const submit = within(dialog).getByRole('button', { name: 'Restore device' }) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Why are you restoring it?'), { target: { value: 'Removed by mistake' } })
    fireEvent.click(submit)
    await waitFor(() => expect(toast.notice).toHaveBeenCalledWith('Swat LF 52 is back in ADD.'))
    expect(onRestored).toHaveBeenCalled()
    expect(posts('/connector-old/restore')[0]).toMatchObject({ reason: 'Removed by mistake' })
    expect(await screen.findByText('No removed devices')).toBeTruthy()
  })

  it('explains a board that was already set up again', async () => {
    handler = (path, init) => {
      if (path === '/api/v1/removed-devices') return json([removed])
      if (path.endsWith('/restore') && init?.method === 'POST') return json({ detail: { code: 'MAC_REUSED', message: 'MAC reused' } }, 409)
      return undefined
    }
    render(<RemovedDevices toast={toastStub()} onRestored={vi.fn(async () => undefined)} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Swat LF 52' }))
    fireEvent.change(await screen.findByLabelText('Why are you restoring it?'), { target: { value: 'Removed by mistake' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restore device' }))
    expect(await screen.findByText('This board has already been set up again as a new device, so it cannot be restored now.')).toBeTruthy()
  })

  it('shows an error with a retry instead of an empty list when loading fails', async () => {
    let calls = 0
    handler = (path) => {
      if (path !== '/api/v1/removed-devices') return undefined
      calls += 1
      return calls === 1 ? json({ detail: 'Database unavailable' }, 503) : json({ rows: [] })
    }
    render(<RemovedDevices toast={toastStub()} onRestored={vi.fn(async () => undefined)} />)
    expect(await screen.findByText('Removed devices could not be loaded')).toBeTruthy()
    expect(screen.queryByText('No removed devices')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No removed devices')).toBeTruthy()
  })
})

describe('DeviceDrawer lifecycle and pairing', () => {
  const backupDevice: Device = {
    ...base,
    connector_id: 'connector-dup',
    hardware_id: 'e0:72:a1:00:00:02',
    display_name: 'Peshawar 06-DUP',
    redundancy: { role: 'BACKUP', primary_connector_id: 'connector-main', primary_display_name: 'Peshawar 06', backup_connector_ids: [], group_state: 'OK', dup_name: true },
  }
  const mainDevice: Device = {
    ...base,
    redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['connector-dup'], group_state: 'OK', dup_name: false },
  }
  let details: Record<string, Device> = {}

  const serve: Handler = (path, init) => {
    if (path.includes('/alerts?')) return json({ rows: [] })
    if (path.includes('/logs?') || path.includes('/connectivity?')) return json({ rows: [] })
    if (path.endsWith('/comm-key')) return json({ enabled: false, reveal_enabled: false, management_state: 'APPLIED', applied_revision: 1, desired_revision: 1, last_verified_at: null, verified_terminal_serial: null, last_error_code: null, managed: false, capabilities: { esp_only: true, esp_and_terminal: false, esp_and_terminal_block_reason: null, recovery_staging: false }, active_operation: null })
    if (path.endsWith('/removal-preview')) return json({ ...preview, confirmation_phrase: path.includes('connector-new') ? 'Peshawar 06 new board' : 'Peshawar 06' })
    if (path.endsWith('/redundancy') && init?.method === 'POST') return json({ device: base })
    if (path.endsWith('/remove') && init?.method === 'POST') return json({ device: null, promoted: null, cancelled: {}, cleared_quarantine: [] })
    const id = path.match(/\/api\/v1\/devices\/([^/?]+)$/)?.[1]
    if (id && details[id]) return json(details[id])
    return undefined
  }

  const open = (seed: Device) => {
    const props = {
      seed,
      revision: 0,
      onClose: vi.fn(),
      onManageUsers: vi.fn(),
      onInventoryChanged: vi.fn(async () => undefined),
      onRemoved: vi.fn(),
      onOpenDevice: vi.fn(),
      toast: toastStub(),
    }
    const view = render(<DeviceDrawer {...props} />)
    return { ...props, view }
  }

  beforeEach(() => {
    details = { 'connector-main': mainDevice, 'connector-dup': backupDevice }
    handler = serve
  })

  it('removes the device from the Controls danger card', async () => {
    deviceSnapshots.replaceFleet([base])
    details = { 'connector-main': base }
    const { onRemoved } = open(base)
    fireEvent.click(await screen.findByRole('tab', { name: 'Controls' }))
    const card = screen.getByRole('heading', { name: 'Remove from ADD' }).closest('article') as HTMLElement
    fireEvent.click(within(card).getByRole('button', { name: 'Remove from ADD' }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove Peshawar 06 from ADD?' })
    await within(dialog).findByText('ADD stops accepting this board.')
    fireEvent.change(within(dialog).getByLabelText(/Type the device name to confirm/), { target: { value: 'Peshawar 06' } })
    fireEvent.change(within(dialog).getByLabelText('Why are you removing it?'), { target: { value: 'Board stolen' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove from ADD' }))
    await waitFor(() => expect(onRemoved).toHaveBeenCalledTimes(1))
    expect(onRemoved.mock.calls[0][0]).toMatchObject({ connector_id: 'connector-main' })
  })

  it('offers removal next to Return to active fleet for a spare', async () => {
    const spare = { ...base, is_spare: true }
    deviceSnapshots.replaceFleet([spare])
    details = { 'connector-main': spare }
    open(spare)
    expect(await screen.findByRole('button', { name: 'Return to active fleet' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove from ADD' }))
    expect(await screen.findByRole('dialog', { name: 'Remove Peshawar 06 from ADD?' })).toBeTruthy()
  })

  it('shows the backup of a main device and opens it', async () => {
    deviceSnapshots.replaceFleet([mainDevice, backupDevice])
    const { onOpenDevice } = open(mainDevice)
    expect(await screen.findByText(/Online, reading the same terminal/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Open Peshawar 06-DUP' }))
    expect(onOpenDevice).toHaveBeenCalledWith('connector-dup')
  })

  it('makes a backup read-only and promotes it, emphasised when the main device is long offline', async () => {
    const offlineMain = { ...mainDevice, state: 'OFFLINE' as const, connected: false, last_seen_at: new Date(Date.now() - 30 * 60_000).toISOString() }
    deviceSnapshots.replaceFleet([offlineMain, backupDevice])
    const { onManageUsers } = open(backupDevice)
    expect(await screen.findByRole('heading', { name: 'Backup for Peshawar 06' })).toBeTruthy()
    expect(screen.getByText('It sends attendance only; user changes go through the main device.')).toBeTruthy()
    expect(screen.getByText(/offline for more than 10 minutes/)).toBeTruthy()
    const promote = screen.getByRole('button', { name: 'Make this the main device' })
    expect(promote.className).toContain('primary')
    fireEvent.click(promote)
    const dialog = await screen.findByRole('dialog', { name: 'Make this the main device?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make main device' }))
    await waitFor(() => expect(posts('/connector-dup/redundancy')).toHaveLength(1))
    expect(posts('/connector-dup/redundancy')[0]).toMatchObject({ action: 'PROMOTE' })
    expect(posts('/connector-dup/redundancy')[0].idempotency_key).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: 'Controls' }))
    expect(screen.queryByRole('button', { name: 'Open Users workspace' })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Restart ZKT terminal' })).toBeNull()
    expect(screen.getByText(/Use the main device, Peshawar 06, for user changes/)).toBeTruthy()
    expect(onManageUsers).not.toHaveBeenCalled()
  })

  it('links a backup that has lost its main device, same zone first', async () => {
    const orphan: Device = { ...backupDevice, redundancy: { ...backupDevice.redundancy!, primary_connector_id: null, group_state: 'NO_PRIMARY' } }
    const elsewhere: Device = { ...base, connector_id: 'connector-far', display_name: 'Abbottabad 01', zone_id: 'ZONE-ABBOTTABAD-01', zkt: { serial: 'OTHER-1', capabilities: {} } as unknown as Device['zkt'] }
    const spare: Device = { ...base, connector_id: 'connector-spare', display_name: 'Reserve', is_spare: true }
    deviceSnapshots.replaceFleet([elsewhere, base, spare, orphan])
    details = { 'connector-dup': orphan }
    open(orphan)
    expect(await screen.findByRole('heading', { name: 'Named as a backup, but not linked to a main device' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Link to main device…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Link to main device' })
    const options = within(dialog).getAllByRole('option').map((option) => option.textContent)
    expect(options.slice(1)).toEqual(['Peshawar 06 · Online · same terminal', 'Abbottabad 01 · Peshawar 06 · Online'])
    const submit = within(dialog).getByRole('button', { name: 'Link as backup' }) as HTMLButtonElement
    expect((within(dialog).getByLabelText('Main device') as HTMLSelectElement).value).toBe('connector-main')
    fireEvent.click(submit)
    await waitFor(() => expect(posts('/connector-dup/redundancy')[0]).toMatchObject({ action: 'LINK', primary_connector_id: 'connector-main' }))
  })

  it('maps a backup refusal on the spare toggle to plain words', async () => {
    deviceSnapshots.replaceFleet([mainDevice, backupDevice])
    const base409 = serve
    handler = (path, init) => path.endsWith('/spare') && init?.method === 'PATCH'
      ? json({ detail: { code: 'UNLINK_FIRST', message: 'UNLINK_FIRST' } }, 409)
      : base409(path, init)
    const { toast } = open(mainDevice)
    fireEvent.click(await screen.findByRole('button', { name: 'Move to spare inventory' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Move to spare' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/press Unlink there/)))
  })

  it('names the device that reads the same terminal and offers both fixes', async () => {
    const blocked: Device = { ...base, connector_id: 'connector-new', display_name: 'Peshawar 06 new board', state: 'QUARANTINED_DUPLICATE_SERIAL' }
    deviceSnapshots.replaceFleet([base, blocked])
    details = { 'connector-new': blocked, 'connector-main': base }
    const { onRemoved, toast } = open(blocked)
    const card = (await screen.findByText('BLOCKED AS A DUPLICATE')).closest('article') as HTMLElement
    expect(within(card).getByText('Peshawar 06')).toBeTruthy()
    expect(within(card).getByText(/Removing it ends the block on this board/)).toBeTruthy()
    expect(within(card).getByText(/This board becomes the backup for Peshawar 06/)).toBeTruthy()
    expect(screen.getByText(/Moving to spare does not free the terminal/)).toBeTruthy()

    fireEvent.click(within(card).getByRole('button', { name: 'Keep both: link as backup' }))
    const link = await screen.findByRole('dialog', { name: 'Keep both boards?' })
    fireEvent.click(within(link).getByRole('button', { name: 'Link as backup' }))
    await waitFor(() => expect(posts('/connector-new/redundancy')[0]).toMatchObject({ action: 'LINK', primary_connector_id: 'connector-main' }))

    fireEvent.click(within(card).getByRole('button', { name: 'Remove the old board from ADD' }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove Peshawar 06 from ADD?' })
    await within(dialog).findByText('ADD stops accepting this board.')
    fireEvent.change(within(dialog).getByLabelText(/Type the device name to confirm/), { target: { value: 'Peshawar 06' } })
    fireEvent.change(within(dialog).getByLabelText('Why are you removing it?'), { target: { value: 'Old board taken off site' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove from ADD' }))
    await waitFor(() => expect(toast.notice).toHaveBeenCalledWith('Peshawar 06 was removed from ADD.'))
    expect(posts('/connector-main/remove')).toHaveLength(1)
    // Removing the other board keeps this drawer open and drops the other row.
    expect(onRemoved).not.toHaveBeenCalled()
    expect(deviceSnapshots.get('connector-main')).toBeUndefined()
  })

  it('says why linking is not possible when the other board is a spare', async () => {
    const spare: Device = { ...base, is_spare: true }
    const blocked: Device = { ...base, connector_id: 'connector-new', display_name: 'Peshawar 06 new board', state: 'QUARANTINED_DUPLICATE_SERIAL' }
    deviceSnapshots.replaceFleet([spare, blocked])
    details = { 'connector-new': blocked, 'connector-main': spare }
    open(blocked)
    const card = (await screen.findByText('BLOCKED AS A DUPLICATE')).closest('article') as HTMLElement
    const link = within(card).getByRole('button', { name: 'Keep both: link as backup' }) as HTMLButtonElement
    expect(link.disabled).toBe(true)
    const reason = within(card).getByText('Peshawar 06 is a spare. Return it to the active fleet first.')
    expect(link.getAttribute('aria-describedby')).toBe(reason.id)
  })

  it('names the other board from the server when it is not in the device list', async () => {
    const blocked: Device = { ...base, connector_id: 'connector-new', display_name: 'Peshawar 06 new board', state: 'QUARANTINED_DUPLICATE_SERIAL' }
    deviceSnapshots.replaceFleet([blocked])
    details = { 'connector-new': blocked }
    handler = (path, init) => path.endsWith('/connector-new/removal-preview')
      ? json({ ...preview, confirmation_phrase: 'Peshawar 06 new board', serial_also_claimed_by: [{ connector_id: 'connector-old', display_name: 'Peshawar 06 old board', linked_partner: false, quarantined: true, quarantine_lifted_by_removal: true }] })
      : serve(path, init)
    open(blocked)
    const card = (await screen.findByText('BLOCKED AS A DUPLICATE')).closest('article') as HTMLElement
    expect(await within(card).findByText('Peshawar 06 old board')).toBeTruthy()
    expect(within(card).queryByRole('button', { name: 'Remove this board from ADD' })).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Remove the old board from ADD' }))
    expect(await screen.findByRole('dialog', { name: 'Remove Peshawar 06 old board from ADD?' })).toBeTruthy()
  })

  it('offers to check again, not only to remove this board, when ADD cannot find the other board', async () => {
    const blocked: Device = { ...base, connector_id: 'connector-new', display_name: 'Peshawar 06 new board', state: 'QUARANTINED_DUPLICATE_SERIAL' }
    deviceSnapshots.replaceFleet([blocked])
    details = { 'connector-new': blocked }
    handler = (path, init) => path.endsWith('/connector-new/removal-preview')
      ? json({ ...preview, confirmation_phrase: 'Peshawar 06 new board', serial_also_claimed_by: [] })
      : serve(path, init)
    const { onInventoryChanged } = open(blocked)
    const card = (await screen.findByText('BLOCKED AS A DUPLICATE')).closest('article') as HTMLElement
    expect(await within(card).findByText(/ADD could not find the other device that reads this terminal/)).toBeTruthy()
    expect(within(card).queryByText(/may be a spare/)).toBeNull()
    expect(within(card).getByText(/A removed board cannot send attendance any more/)).toBeTruthy()
    const previews = () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/connector-new/removal-preview')).length
    const before = previews()
    fireEvent.click(within(card).getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(onInventoryChanged).toHaveBeenCalled())
    await waitFor(() => expect(previews()).toBeGreaterThan(before))
  })
})

describe('DeviceDrawer refresh budget', () => {
  const other: Device = { ...base, connector_id: 'connector-other', display_name: 'Other', zone_id: 'ZONE-OTHER' }
  const detailCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/v1/devices/connector-main')).length

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    handler = (path) => {
      if (path.includes('/alerts?') || path.includes('/logs?') || path.includes('/connectivity?')) return json({ rows: [] })
      if (path.endsWith('/comm-key')) return json({ enabled: false, capabilities: {}, active_operation: null })
      if (path.endsWith('/api/v1/devices/connector-main')) return json(base)
      return undefined
    }
  })

  it('reloads only for its own device changes, at most once per interval', async () => {
    deviceSnapshots.replaceFleet([base, other])
    render(<DeviceDrawer seed={base} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn(async () => undefined)} toast={toastStub()} />)
    await waitFor(() => expect(detailCalls()).toBe(1))
    // Logs are read only on the Live logs tab.
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/logs?'))).toBe(false)

    // Heartbeats from another device do not touch this drawer.
    for (let index = 1; index <= 5; index += 1) {
      act(() => deviceSnapshots.put([{ ...other, last_seen_at: `2026-12-03T05:0${index}:00Z` }]))
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(DRAWER_REFRESH_MS * 2) })
    expect(detailCalls()).toBe(1)

    // Its own heartbeat (only last contact changes) does not reload either.
    act(() => deviceSnapshots.put([{ ...base, last_seen_at: '2026-12-03T05:09:00Z' }]))
    await act(async () => { await vi.advanceTimersByTimeAsync(DRAWER_REFRESH_MS * 2) })
    expect(detailCalls()).toBe(1)

    // A real change on this device reloads once, even after several changes.
    act(() => deviceSnapshots.put([{ ...base, state: 'OFFLINE', connected: false, last_seen_at: '2026-12-03T05:10:00Z' }]))
    act(() => deviceSnapshots.put([{ ...base, state: 'DEGRADED', last_seen_at: '2026-12-03T05:10:01Z' }]))
    await act(async () => { await vi.advanceTimersByTimeAsync(DRAWER_REFRESH_MS * 2) })
    expect(detailCalls()).toBe(2)
  })
})
