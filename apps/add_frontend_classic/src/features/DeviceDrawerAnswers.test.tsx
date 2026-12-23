import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommandProgress, type useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Command, CommKeyState, Device, DeviceHealth, HealthReason } from '../types'
import { DeviceDrawer, DRAWER_REFRESH_MS } from './DeviceDrawer'
import { currencyLabel } from './DeviceHealthPanel'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()

const base: Device = {
  connector_id: 'connector-a',
  hardware_id: 'e0:72:a1:00:00:0a',
  zone_id: 'ZONE-A',
  zone_name: 'Zone A',
  device_id: '1',
  display_name: 'Zone A device',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.8.3',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: '2026-12-03T05:00:00Z',
  current_activity: 'Live capture',
  last_error_code: null,
  zkt: { serial: 'TEST0001', connection_state: 'ONLINE', user_count: 40, attendance_count: 900, capabilities: { protocol_restart: true } } as unknown as Device['zkt'],
}

const key: CommKeyState = {
  enabled: true, reveal_enabled: true, management_state: 'APPLIED', applied_revision: 1, desired_revision: 1,
  last_verified_at: null, verified_terminal_serial: 'TEST0001', last_error_code: null, managed: true,
  capabilities: { esp_only: true, esp_and_terminal: false, esp_and_terminal_block_reason: 'TERMINAL_MODEL_NOT_CERTIFIED', recovery_staging: false },
  active_operation: null,
}

const openAlert = { id: 7, code: 'STORAGE_LOW', severity: 'HIGH', state: 'OPEN', message: 'Storage is almost full.', details: {}, first_seen_at: ago(60), last_seen_at: ago(5), acknowledged_at: null, acknowledged_by: null, resolved_at: null, resolution: null }
const command = (updates: Partial<Command> = {}): Command => ({
  command_id: 'command-1', type: 'RESTART_ZKT', status: 'WAITING_FOR_DEVICE', created_at: new Date().toISOString(), expires_at: null, dispatched_at: null, ...updates,
})

type Handler = (path: string, init?: RequestInit) => Response | Promise<Response> | undefined
let device = base
let handler: Handler = () => undefined
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input)
  const answer = handler(path, init)
  if (answer) return answer
  if (path.includes('/alerts?') || path.includes('/logs?') || path.includes('/connectivity?')) return json({ rows: [] })
  if (path.endsWith('/comm-key')) return json(key)
  if (path.includes('/zkt-custody')) return json({}, 503)
  if (path.endsWith(`/devices/${device.connector_id}`)) return json(device)
  throw new Error(`Unexpected request: ${init?.method || 'GET'} ${path}`)
})
const asked = (part: string, method = 'GET') => fetchMock.mock.calls
  .filter(([input, init]) => String(input).includes(part) && (init?.method || 'GET') === method)

const open = (seed: Device = device) => {
  const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
  const props = { seed, onClose: vi.fn(), onManageUsers: vi.fn(), onInventoryChanged: vi.fn(async () => undefined), toast }
  const view = render(<DeviceDrawer {...props} revision={0} />)
  return { toast, view, bump: (revision: number) => view.rerender(<DeviceDrawer {...props} revision={revision} />) }
}
const tab = (name: string | RegExp) => fireEvent.click(screen.getByRole('tab', { name }))
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const card = (heading: string) => screen.getByRole('heading', { name: heading }).closest('article') as HTMLElement

beforeEach(() => {
  deviceSnapshots.clear()
  fetchMock.mockClear()
  device = base
  handler = () => undefined
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('parts of the device window that did not load', () => {
  it('says that the open alerts could not be loaded and loads them again', async () => {
    let failing = true
    handler = (path) => path.includes('queue=ACTIVE') ? failing ? json({}, 503) : json({ rows: [openAlert] }) : undefined
    open()
    tab(/^Alerts/)
    const section = screen.getByRole('heading', { name: /^Needs action/ }).closest('section') as HTMLElement
    expect(within(section).getByText('Loading…')).toBeTruthy()
    expect(await within(section).findByText(/Could not load this\./)).toBeTruthy()
    expect(within(section).getByText('—')).toBeTruthy()
    expect(screen.queryByText('Nothing on this device needs action.')).toBeNull()
    // The part that did load says what it knows.
    expect(screen.getByText('No resolved alerts yet.')).toBeTruthy()
    failing = false
    const again = within(section).getByRole('button', { name: 'Try again' })
    again.focus()
    fireEvent.click(again)
    expect(await within(section).findByText('Storage is almost full.')).toBeTruthy()
    // The button is gone: the keyboard stays in the window, on the open tab.
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: /^Alerts/ }))
    expect(within(section).getByText('1')).toBeTruthy()
  })

  it('says “Loading…” in the connection history until its answer is there', async () => {
    let answer!: (value: Response) => void
    handler = (path) => path.includes('/connectivity?') ? new Promise((resolve) => { answer = resolve }) : undefined
    open()
    expect(within(card('Bounded reconnect and anti-flap state')).getByText('Loading…')).toBeTruthy()
    expect(screen.queryByText('No connectivity transitions recorded yet.')).toBeNull()
    await act(async () => answer(json({ rows: [] })))
    expect(await screen.findByText('No connectivity transitions recorded yet.')).toBeTruthy()
  })

  it('says in the log itself that the lines could not be loaded', async () => {
    let failing = true
    const line = { id: 1, level: 'INFO', subsystem: 'net', code: null, message: 'Link is up.', device_time: null, received_at: ago(5) }
    handler = (path) => path.includes('/logs?') ? failing ? json({}, 503) : json({ rows: [line] }) : undefined
    open()
    tab('Live logs')
    expect(await screen.findByText('The logs could not be loaded. Press “Refresh” to try again.')).toBeTruthy()
    const refresh = () => screen.getByRole('button', { name: 'Refresh' })
    failing = false
    fireEvent.click(refresh())
    expect(await screen.findByText('Link is up.')).toBeTruthy()
    failing = true
    await waitFor(() => expect(refresh()).toBeTruthy())
    fireEvent.click(refresh())
    expect(await screen.findByText('The newest lines could not be loaded. Press “Refresh” to try again.')).toBeTruthy()
    expect(screen.getByText('Link is up.')).toBeTruthy()
  })

  it('does not invent COMM key revisions while the answer is missing', async () => {
    handler = (path) => path.endsWith('/comm-key') ? json({}, 503) : undefined
    open()
    tab('Controls')
    expect(await within(card('COMM Key recovery')).findByText(/Could not load this\./)).toBeTruthy()
    expect(within(card('COMM Key recovery')).queryByText(/key version in use 0/)).toBeNull()
    expect(screen.getByText('ADD does not know yet if the COMM Key on the terminal itself can be changed from here.')).toBeTruthy()
  })

  it('says how old the details are after two failed refreshes in a row', async () => {
    vi.useFakeTimers()
    let failing = false
    handler = (path) => failing && (path.includes('queue=ACTIVE') || path.endsWith('/devices/connector-a')) ? json({}, 503) : undefined
    const { bump } = open()
    await pass(1)
    failing = true
    bump(1)
    await pass(DRAWER_REFRESH_MS)
    expect(asked('queue=ACTIVE')).toHaveLength(2)
    expect(screen.queryByText(/Details are from/)).toBeNull()
    bump(2)
    await pass(DRAWER_REFRESH_MS)
    expect(asked('queue=ACTIVE')).toHaveLength(3)
    expect(screen.getByText('Details are from 10 seconds ago')).toBeTruthy()
    failing = false
    bump(3)
    await pass(DRAWER_REFRESH_MS)
    expect(screen.queryByText(/Details are from/)).toBeNull()
  })
})

describe('the end of a restart or reread', () => {
  const restart = async () => {
    fireEvent.change(within(card('Restart ZKT terminal')).getByLabelText('Confirm administrator password'), { target: { value: 'typed-here' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restart terminal' }))
    await pass(1)
  }

  it.each([
    [{ status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', error_message: 'Command expired before verified completion.' }, 'error', 'Restart ZKT: The machine could not be reached in time. Nothing was done.', 'The machine could not be reached in time. Nothing was done.'],
    [{ status: 'EXPIRED', error_code: 'COMMAND_EXPIRED', error_message: 'Command expired before verified completion.', dispatched_at: ago(100) }, 'error', 'Restart ZKT: The machine did not answer in time. Check the machine before you try again.', 'The machine did not answer in time. Check the machine before you try again.'],
    [{ status: 'FAILED', error_code: 'TERMINAL_BUSY', error_message: 'The terminal refused.' }, 'error', 'Restart ZKT did not work: The terminal refused.', 'The terminal refused.'],
    [{ status: 'CANCELLED' }, 'notice', 'Restart ZKT was cancelled. Nothing was changed on the machine.', null],
  ] as const)('says how a restart ended and keeps its box: %o', async (end, kind, message, box) => {
    vi.useFakeTimers()
    let ended = false
    handler = (path, init) => path.endsWith('/restart') && init?.method === 'POST' ? json(command(), 202)
      : path.endsWith('/commands/command-1') ? json(command(ended ? end : {})) : undefined
    const { toast } = open()
    await pass(1)
    tab('Controls')
    await restart()
    expect(screen.getByText('Waiting for device')).toBeTruthy()
    await pass(3_000)
    expect(screen.getByText('Waiting for device')).toBeTruthy()
    ended = true
    await pass(3_000)
    expect(toast[kind]).toHaveBeenLastCalledWith(message)
    const state = screen.getByRole('heading', { name: end.status.charAt(0) + end.status.slice(1).toLowerCase() })
    if (box) expect(within(state.parentElement as HTMLElement).getByText(box)).toBeTruthy()
    const polls = asked('/commands/command-1').length
    await pass(30_000)
    expect(asked('/commands/command-1')).toHaveLength(polls)
  })

  it('says that a reread is done, and stops asking when the window is closed', async () => {
    vi.useFakeTimers()
    let status = 'WAITING_FOR_DEVICE'
    handler = (path, init) => path.endsWith('/users/refresh') && init?.method === 'POST' ? json(command({ type: 'REFRESH_USERS' }), 202)
      : path.endsWith('/commands/command-1') ? json(command({ type: 'REFRESH_USERS', status })) : undefined
    const { toast, view } = open()
    await pass(1)
    tab('Controls')
    fireEvent.click(screen.getByRole('button', { name: 'Request verified reread' }))
    await pass(1)
    status = 'SUCCEEDED'
    await pass(3_000)
    expect(toast.notice).toHaveBeenLastCalledWith('Refresh users is done. The machine confirmed it.')
    expect(screen.getByRole('heading', { name: 'Succeeded' })).toBeTruthy()
    status = 'WAITING_FOR_DEVICE'
    fireEvent.click(screen.getByRole('button', { name: 'Request verified reread' }))
    await pass(1)
    view.unmount()
    const polls = asked('/commands/command-1').length
    await pass(20_000)
    expect(asked('/commands/command-1')).toHaveLength(polls)
  })

  it('keeps a cancelled restart cancelled when an older answer arrives late', async () => {
    vi.useFakeTimers()
    let late!: (value: Response) => void
    handler = (path, init) => path.endsWith('/restart') && init?.method === 'POST' ? json(command(), 202)
      : path.endsWith('/cancel') ? json(command({ status: 'CANCELLED' }))
        : path.endsWith('/commands/command-1') ? new Promise((resolve) => { late = resolve }) : undefined
    open()
    await pass(1)
    tab('Controls')
    await restart()
    await pass(3_000)
    expect(asked('/commands/command-1')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel before execution' }))
    await pass(1)
    expect(screen.getByRole('heading', { name: 'Cancelled' })).toBeTruthy()
    await act(async () => late(json(command())))
    expect(screen.getByRole('heading', { name: 'Cancelled' })).toBeTruthy()
    expect(screen.queryByText('Waiting for device')).toBeNull()
  })

  it('keeps the end of a restart in its box while ADD does something by itself, until another request is started', async () => {
    vi.useFakeTimers()
    handler = (path, init) => path.endsWith('/restart') && init?.method === 'POST' ? json(command({ created_at: ago(60) }), 202)
      : path.endsWith('/users/refresh') ? json(command({ command_id: 'command-3', type: 'REFRESH_USERS' }), 202)
        : path.endsWith('/commands/command-1') ? json(command({ created_at: ago(60), status: 'SUCCEEDED' })) : undefined
    const { bump } = open()
    await pass(1)
    tab('Controls')
    await restart()
    await pass(3_000)
    expect(screen.getByRole('heading', { name: 'Succeeded' })).toBeTruthy()
    device = { ...base, active_command: command({ command_id: 'command-2', type: 'APPLY_CONFIG' }) }
    bump(1)
    await pass(DRAWER_REFRESH_MS)
    expect([...document.querySelectorAll('.command-progress h3')].map((item) => item.textContent)).toEqual(['Succeeded', 'Waiting for device'])
    device = { ...base, active_command: null }
    bump(2)
    await pass(DRAWER_REFRESH_MS)
    expect([...document.querySelectorAll('.command-progress h3')].map((item) => item.textContent)).toEqual(['Succeeded'])
    fireEvent.click(screen.getByRole('button', { name: 'Request verified reread' }))
    await pass(1)
    expect(screen.queryByRole('heading', { name: 'Succeeded' })).toBeNull()
    expect([...document.querySelectorAll('.command-progress h3')].map((item) => item.textContent)).toEqual(['Waiting for device'])
  })

  it('says beforehand that the restart of an offline device is dropped', async () => {
    device = { ...base, state: 'OFFLINE', connected: false }
    open()
    tab('Controls')
    expect(await screen.findByText('This ESP is offline: the restart is dropped if it does not come back within 2 minutes.')).toBeTruthy()
    cleanup()
    deviceSnapshots.clear()
    device = base
    open()
    tab('Controls')
    expect(screen.queryByText(/the restart is dropped/)).toBeNull()
  })
})

describe('buttons that are working', () => {
  it('sends one reread for two presses', async () => {
    let answer!: (value: Response) => void
    handler = (path, init) => path.endsWith('/users/refresh') && init?.method === 'POST' ? new Promise((resolve) => { answer = resolve }) : undefined
    open()
    tab('Controls')
    const button = screen.getByRole('button', { name: 'Request verified reread' }) as HTMLButtonElement
    fireEvent.click(button)
    fireEvent.click(button)
    expect(button.disabled).toBe(true)
    expect(asked('/users/refresh', 'POST')).toHaveLength(1)
    await act(async () => answer(json({ detail: 'Device already has an active command.' }, 409)))
    await waitFor(() => expect(button.disabled).toBe(false))
  })

  it('cancels a waiting command once and says so on the button', async () => {
    let done!: () => void
    const onCancel = vi.fn(() => new Promise<void>((resolve) => { done = resolve }))
    render(<CommandProgress command={command()} onCancel={onCancel} />)
    const button = screen.getByRole('button', { name: 'Cancel before execution' }) as HTMLButtonElement
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(button.textContent).toBe('Cancelling…')
    await act(async () => done())
    expect(button.textContent).toBe('Cancel before execution')
    expect(button.disabled).toBe(false)
  })
})

describe('an offline device', () => {
  const fault: HealthReason = {
    code: 'ESP_DURABILITY_FAULT', error_code: 'ESP_DURABILITY_FAULT', tier: 'DEGRADED', currency: 'CURRENT', gating: true, severity: 'HIGH',
    message: 'Storage durability is DEGRADED.', since: ago(90_000), last_seen_at: ago(80_000), alert_id: 42, alert_state: 'OPEN', acknowledged_at: null, acknowledged_by: null,
    boot_id: null, firmware_version: null, binding: 'OBSERVED', latch: null, evidence_summary: null, clear_condition: null,
    operator: { resolvable: true, refusal_code: null, refusal: null },
  }

  it('shows its last values as old, never as the present state', async () => {
    const link = { state: 'UNKNOWN', raw_state: 'ONLINE', since: null, reason: 'ESP_OFFLINE', message: null } as unknown as Device['terminal_link']
    const health = {
      mode: 'ENFORCED', tier: 'OFFLINE', derived_lifecycle: 'OFFLINE', last_error_code: null, primary: null, degraded_count: 1, warning_count: 0,
      evaluated_at: ago(5), lifecycle_state: 'OFFLINE', reasons: [{ ...fault, code: 'ESP_OFFLINE', alert_id: 43 }, fault], other_active_alerts: [], terminal_link: link, coverage: [], device_error: null,
    } as unknown as DeviceHealth
    device = { ...base, state: 'OFFLINE', connected: false, last_seen_at: ago(3 * 86_400), terminal_link: link, health }
    open()
    await screen.findByRole('heading', { name: 'Why this device is offline' })
    expect(screen.queryByLabelText('Status: ONLINE')).toBeNull()
    expect(within(card('Bounded reconnect and anti-flap state')).getByText('Terminal unknown')).toBeTruthy()
    expect(screen.getByText('CAPTURE HEALTH · AS OF 3 DAYS AGO')).toBeTruthy()
    expect(screen.getByText('Last reported state')).toBeTruthy()
    const row = await screen.findByRole('listitem', { name: 'ESP durability fault' })
    expect(within(row).getByText('At last report')).toBeTruthy()
    expect(within(screen.getByRole('listitem', { name: 'ESP offline' })).getByText('Current')).toBeTruthy()
  })

  it('keeps “Current” for the outage itself and for devices that report', () => {
    expect(currencyLabel(fault)).toBe('Current')
    expect(currencyLabel(fault, true)).toBe('At last report')
    expect(currencyLabel({ ...fault, code: 'ESP_OFFLINE' }, true)).toBe('Current')
    expect(currencyLabel({ ...fault, code: 'BACKUP_OFFLINE' }, true)).toBe('Current')
  })

  it.each([
    ['poll', false, 'Last reported: 2-second polling'],
    ['poll', true, '2-second polling'],
    ['stream', false, 'Last reported: Live event stream'],
  ] as const)('names the Hikvision capture mode (%s, connected %s)', async (capture_mode, connected, text) => {
    device = { ...base, firmware_family: 'hikvision', connected, state: connected ? 'ONLINE' : 'OFFLINE', hikvision: {
      capture_mode, poll_interval_seconds: 2, last_poll_interval_ms: 2100, qualification_state: 'NOT_QUALIFIED', poll_error: 0, source_queue_depth: 0,
    } }
    open()
    expect(await screen.findByRole('heading', { name: text })).toBeTruthy()
  })
})

describe('refusals and tabs of the device window', () => {
  it('opens every tab at its top and keeps what was typed', async () => {
    open()
    const panel = () => screen.getByRole('tabpanel')
    panel().scrollTop = 500
    tab('Controls')
    expect(panel().scrollTop).toBe(0)
    fireEvent.change(within(card('Restart ZKT terminal')).getByLabelText('Reason'), { target: { value: 'The screen is frozen' } })
    tab('Overview')
    tab('Controls')
    expect((within(card('Restart ZKT terminal')).getByLabelText('Reason') as HTMLInputElement).value).toBe('The screen is frozen')
  })

  it('keeps a refused restart on its card until the next try, with an empty password box', async () => {
    let refusing = true
    handler = (path, init) => path.endsWith('/restart') && init?.method === 'POST'
      ? refusing ? json({ detail: 'Password confirmation failed.' }, 403) : json(command(), 202) : undefined
    const { toast } = open()
    tab('Controls')
    const box = () => within(card('Restart ZKT terminal')).getByLabelText('Confirm administrator password') as HTMLInputElement
    fireEvent.change(box(), { target: { value: 'wrong-one' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restart terminal' }))
    expect((await within(card('Restart ZKT terminal')).findByRole('alert')).textContent).toBe('Password confirmation failed.')
    expect(toast.error).toHaveBeenCalledWith('Password confirmation failed.')
    expect(box().value).toBe('')
    tab('Overview')
    tab('Controls')
    expect(screen.getByRole('alert').textContent).toBe('Password confirmation failed.')
    refusing = false
    fireEvent.change(box(), { target: { value: 'right-one' } })
    fireEvent.click(screen.getByRole('button', { name: 'Restart terminal' }))
    await waitFor(() => expect(toast.notice).toHaveBeenCalled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([
    ['COMM Key recovery', 'Queue secure recovery', '/comm-key/changes', 409, 'Another change is running.'],
    // The server gives the reason of a refused reveal together with a 404.
    ['Break-glass reveal', 'Reveal for 15 seconds', '/comm-key/reveal', 404, 'No managed key is stored.'],
  ])('keeps the refusal of %s beside its button', async (_name, buttonName, path, status, reason) => {
    handler = (asking, init) => asking.endsWith(path) && init?.method === 'POST' ? json({ detail: reason }, status) : undefined
    open()
    tab('Controls')
    await screen.findByText('Break-glass reveal')
    fireEvent.change(screen.getByLabelText('New COMM Key'), { target: { value: '1234' } })
    screen.getAllByLabelText(/^Type /).forEach((input) => fireEvent.change(input, { target: { value: 'typed-here' } }))
    within(card('COMM Key recovery')).getAllByLabelText('Confirm administrator password')
      .forEach((input) => fireEvent.change(input, { target: { value: 'typed-here' } }))
    fireEvent.click(screen.getByRole('button', { name: buttonName }))
    expect((await screen.findByRole('alert')).textContent).toBe(reason)
    // Only a wrong password empties the box.
    within(card('COMM Key recovery')).getAllByLabelText('Confirm administrator password')
      .forEach((input) => expect((input as HTMLInputElement).value).toBe('typed-here'))
  })

  it('keeps the refusal of a terminal replacement on its card and empties only a wrong password', async () => {
    let answer = json({ detail: 'Password confirmation failed.' }, 403)
    handler = (path, init) => path.endsWith('/terminal-binding/replace') && init?.method === 'POST' ? answer : undefined
    device = { ...base, zkt: { ...base.zkt, serial: 'TEST0002', confirmed_serial: 'TEST0001' } as Device['zkt'] }
    const { toast } = open()
    tab('Controls')
    const own = () => within(card('Replace terminal binding'))
    const box = () => own().getByLabelText('Confirm administrator password') as HTMLInputElement
    fireEvent.change(own().getByLabelText(/^Type /), { target: { value: 'typed-here' } })
    fireEvent.change(box(), { target: { value: 'wrong-one' } })
    fireEvent.click(own().getByRole('button', { name: 'Replace binding' }))
    expect((await own().findByRole('alert')).textContent).toBe('Password confirmation failed.')
    expect(toast.error).toHaveBeenCalledWith('Password confirmation failed.')
    expect(box().value).toBe('')
    answer = json({ detail: 'The terminal changed again.' }, 409)
    fireEvent.change(box(), { target: { value: 'right-one' } })
    fireEvent.click(own().getByRole('button', { name: 'Replace binding' }))
    await waitFor(() => expect(own().getByRole('alert').textContent).toBe('The terminal changed again.'))
    expect(box().value).toBe('right-one')
  })

  it('keeps the refusal in the spare window, and starts without it the next time', async () => {
    handler = (path, init) => path.endsWith('/spare') && init?.method === 'PATCH' ? json({ detail: 'ADD could not do this now.' }, 409) : undefined
    const { toast } = open()
    const spare = () => screen.getByRole('dialog', { name: 'Move Zone A device to spare inventory?' })
    fireEvent.click(await screen.findByRole('button', { name: 'Move to spare inventory' }))
    fireEvent.click(within(spare()).getByRole('button', { name: 'Move to spare' }))
    expect((await within(spare()).findByRole('alert')).textContent).toBe('ADD could not do this now.')
    expect(toast.error).toHaveBeenCalledWith('ADD could not do this now.')
    fireEvent.click(within(spare()).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move to spare inventory' }))
    expect(within(spare()).queryByRole('alert')).toBeNull()
  })
})
