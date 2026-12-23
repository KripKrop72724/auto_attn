import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { CommKeyState, Device, DeviceHealth } from '../types'
import { DeviceDrawer } from './DeviceDrawer'
import { DeviceHealthPanel } from './DeviceHealthPanel'
import { FirmwareHealth } from './FirmwareHealth'
import { ZktCustodyStatus } from './ZktCustodyStatus'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const now = () => new Date().toISOString()
const PASSWORD = 'Confirm administrator password'
const terminal = (updates: object = {}) => ({
  serial: 'TEST0001', confirmed_serial: 'TEST0001', connection_state: 'ONLINE', user_count: 40, attendance_count: 900,
  capabilities: { protocol_restart: true }, ...updates,
}) as unknown as Device['zkt']
const base: Device = {
  connector_id: 'connector-a', hardware_id: 'e0:72:a1:00:00:0a', zone_id: 'ZONE-A', zone_name: 'Zone A', device_id: '1',
  display_name: 'Zone A device', state: 'ONLINE', connected: true, firmware_version: '2.8.3', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: '2026-12-03T05:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: terminal(),
}
const baseKey: CommKeyState = {
  enabled: true, reveal_enabled: true, management_state: 'APPLIED', applied_revision: 1, desired_revision: 1,
  last_verified_at: null, verified_terminal_serial: 'TEST0001', last_error_code: null, managed: true,
  capabilities: { esp_only: true, esp_and_terminal: false, esp_and_terminal_block_reason: 'TERMINAL_MODEL_NOT_CERTIFIED', recovery_staging: false },
  active_operation: null,
}

let device = base
let key = baseKey
let answers: Record<string, unknown>
let onPost: (path: string) => Response | Promise<Response>
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input)
  if (init?.method === 'POST') return onPost(path)
  const known = Object.keys(answers).find((part) => path.includes(part))
  if (known) return json(answers[known])
  if (path.endsWith('/comm-key')) return json(key)
  if (path.includes('/zkt-custody')) return json({}, 503)
  if (path.endsWith('/devices/connector-a')) return json(device)
  return json({ rows: [] })
})
const sent = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
const sentBody = () => JSON.parse(String(sent()[0]?.[1]?.body))

const open = (tab?: string) => {
  const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
  render(<DeviceDrawer seed={device} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn(async () => undefined)} toast={toast} />)
  if (tab) fireEvent.click(screen.getByRole('tab', { name: tab }))
  return toast
}
const card = (heading: string) => within(screen.getByRole('heading', { name: heading }).closest('article') as HTMLElement)
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
const field = (id: string) => document.getElementById(id) as HTMLInputElement
const fill = (id: string, value: string) => fireEvent.input(field(id), { target: { value } })
const swapped = () => { device = { ...base, zkt: terminal({ serial: 'TEST0002' }) } }
const keyReady = () => screen.findByText('Break-glass reveal')

beforeEach(() => {
  deviceSnapshots.clear()
  fetchMock.mockClear()
  device = base
  key = baseKey
  answers = {}
  onPost = () => json({ detail: 'Not possible now.' }, 409)
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a missing box on Controls', () => {
  const marks = (id: string, text: string) => {
    expect(sent()).toHaveLength(0)
    expect(document.activeElement).toBe(field(id))
    expect(field(id).getAttribute('aria-invalid')).toBe('true')
    const note = document.getElementById(field(id).getAttribute('aria-describedby') as string)
    expect(note?.textContent).toBe(text)
    expect(document.querySelectorAll('.field-error')).toHaveLength(1)
  }

  it('is marked when Restart is pressed without it, and the mark goes away while typing', () => {
    const toast = open('Controls')
    fireEvent.click(button('Restart terminal'))
    marks('restart-password', 'Type the administrator password.')
    expect(toast.error).not.toHaveBeenCalled()
    fill('restart-password', 't')
    expect(document.querySelector('.field-error')).toBeNull()
    expect(field('restart-password').getAttribute('aria-invalid')).toBeNull()
    fill('restart-reason', 'ab')
    fireEvent.click(button('Restart terminal'))
    marks('restart-reason', 'Write a reason of at least 3 letters.')
  })

  it('takes the place of an older refusal', async () => {
    open('Controls')
    fill('restart-password', 'typed-here')
    fireEvent.click(button('Restart terminal'))
    expect((await screen.findByRole('alert')).textContent).toBe('Not possible now.')
    await waitFor(() => expect(button('Restart terminal').disabled).toBe(false))
    fill('restart-password', '')
    fireEvent.click(button('Restart terminal'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Type the administrator password.')).toBeTruthy()
  })

  it('is asked for one after the other when a machine is replaced', () => {
    swapped()
    open('Controls')
    fill('replace-reason', 'short')
    fireEvent.click(button('Replace binding'))
    marks('replace-reason', 'Write a reason of at least 10 letters.')
    fill('replace-reason', 'The old machine is broken')
    fireEvent.click(button('Replace binding'))
    marks('replace-phrase', 'Type the bold words above this box.')
    fill('replace-phrase', 'typed')
    fireEvent.click(button('Replace binding'))
    marks('replace-password', 'Type the administrator password.')
  })

  it('is asked for one after the other for a new COMM Key', async () => {
    open('Controls')
    await keyReady()
    const press = () => fireEvent.click(button('Queue secure recovery'))
    press()
    marks('key-new', 'Type the new COMM Key: only digits, not starting with 0, at most 4294967295.')
    fill('key-new', '1234')
    fill('key-serial', '')
    press()
    marks('key-serial', 'Type the serial number of the terminal.')
    fill('key-serial', 'TEST0001')
    fill('key-reason', 'short')
    press()
    marks('key-reason', 'Write a reason of at least 10 letters.')
    fill('key-reason', 'The key was changed at the machine')
    press()
    marks('key-phrase', 'Type the bold words above this box.')
    fill('key-phrase', 'typed')
    press()
    marks('key-password', 'Type the administrator password.')
  })

  it('is asked for one after the other when the COMM Key is shown', async () => {
    open('Controls')
    await keyReady()
    fill('reveal-reason', 'short')
    fireEvent.click(button('Reveal for 15 seconds'))
    marks('reveal-reason', 'Write a reason of at least 10 letters.')
    fill('reveal-reason', 'The machine must be set up again')
    fireEvent.click(button('Reveal for 15 seconds'))
    marks('reveal-phrase', 'Type the bold words above this box.')
    fill('reveal-phrase', 'typed')
    fireEvent.click(button('Reveal for 15 seconds'))
    marks('reveal-password', 'Type the administrator password.')
  })
})

describe('the Enter key on Controls', () => {
  it('sends the step once from the password box, and not from another box', async () => {
    onPost = () => new Promise<Response>(() => undefined)
    open('Controls')
    fill('restart-password', 'typed-here')
    fireEvent.keyDown(field('restart-reason'), { key: 'Enter' })
    expect(sent()).toHaveLength(0)
    fireEvent.keyDown(field('restart-password'), { key: 'Enter' })
    fireEvent.keyDown(field('restart-password'), { key: 'Enter' })
    expect(sent()).toHaveLength(1)
    expect(String(sent()[0][0])).toContain('/devices/connector-a/restart')
  })

  it('that is held down does not send again or hide the refusal', async () => {
    onPost = () => json({ detail: 'Password confirmation failed.' }, 403)
    open('Controls')
    fill('restart-password', 'typed-here')
    fireEvent.keyDown(field('restart-password'), { key: 'Enter' })
    const refusal = await screen.findByRole('alert')
    await waitFor(() => expect(button('Restart terminal').disabled).toBe(false))
    fireEvent.keyDown(field('restart-password'), { key: 'Enter', repeat: true })
    expect(sent()).toHaveLength(1)
    expect(refusal.isConnected).toBe(true)
    expect(document.querySelector('.field-error')).toBeNull()
  })

  it.each([
    ['replace', 'REPLACE Zone A device TEST0001 TEST0002', '/terminal-binding/replace'],
    ['key', 'CHANGE Zone A device TEST0001', '/comm-key/changes'],
    ['reveal', 'REVEAL Zone A device', '/comm-key/reveal'],
  ])('works in the password box of %s, with the device name in the words to type', async (step, phrase, path) => {
    if (step === 'replace') swapped()
    open('Controls')
    await keyReady()
    if (step === 'key') fill('key-new', '1234')
    expect(field(`${step}-phrase`).closest('label')?.querySelector('strong')?.textContent).toBe(phrase)
    expect(field(`${step}-phrase`).getAttribute('autocapitalize')).toBe('characters')
    fill(`${step}-phrase`, phrase)
    fill(`${step}-password`, 'typed-here')
    fireEvent.keyDown(field(`${step}-password`), { key: 'Enter' })
    await screen.findByRole('alert')
    expect(sent()).toHaveLength(1)
    expect(String(sent()[0][0])).toContain(path)
    expect(sentBody().typed_confirmation).toBe(phrase)
  })
})

describe('Restart terminal', () => {
  it('works for a confirmed machine, also when it is offline', () => {
    device = { ...base, state: 'OFFLINE', connected: false }
    open('Controls')
    expect(button('Restart terminal').disabled).toBe(false)
    expect(screen.queryByText(/ADD cannot restart this terminal/)).toBeNull()
    expect(screen.getByText(/This ESP is offline: the restart is dropped/)).toBeTruthy()
    expect(screen.getByText(/Not possible while somebody has temporary administrator access\./)).toBeTruthy()
  })

  it.each([
    ['is not confirmed yet', { zkt: terminal({ capabilities: { protocol_restart: false } }) }, /because ADD has not confirmed the terminal yet/],
    ['has not reported anything', { zkt: null }, /because ADD has not confirmed the terminal yet/],
    ['is not confirmed and offline', { zkt: terminal({ capabilities: {} }), state: 'OFFLINE', connected: false }, /because ADD has not confirmed the terminal yet/],
    ['is blocked as a duplicate', { zkt: terminal({ capabilities: { protocol_restart: false } }), state: 'QUARANTINED_DUPLICATE_SERIAL' }, /^ADD cannot restart this terminal while it is blocked as a duplicate\. See the Overview tab\.$/],
  ])('is off when the machine %s, and the card says why', (_case, updates, text) => {
    device = { ...base, ...updates } as Device
    open('Controls')
    const why = screen.getByText(text)
    expect(button('Restart terminal').disabled).toBe(true)
    expect(button('Restart terminal').getAttribute('aria-describedby')).toBe(why.id)
    expect(field('restart-reason').disabled).toBe(true)
    expect(field('restart-password').disabled).toBe(true)
    expect(screen.queryByText(/This ESP is offline: the restart is dropped/)).toBeNull()
  })
})

describe('buttons on Controls while a step runs', () => {
  it('only the pressed button changes its words, all wait', async () => {
    swapped()
    let answer!: (value: Response) => void
    onPost = () => new Promise<Response>((resolve) => { answer = resolve })
    open('Controls')
    await keyReady()
    fill('restart-password', 'typed-here')
    fireEvent.click(button('Restart terminal'))
    expect(button('Queuing…').disabled).toBe(true)
    for (const name of ['Replace binding', 'Queue secure recovery', 'Reveal for 15 seconds']) expect(button(name).disabled).toBe(true)
    await act(async () => answer(json({ detail: 'Not possible now.' }, 409)))
    expect(button('Restart terminal').disabled).toBe(false)
    expect(button('Replace binding').disabled).toBe(false)
  })

  it.each([
    ['key', 'Queue secure recovery'],
    ['reveal', 'Reveal for 15 seconds'],
  ])('the button of %s says that it is sending', async (step, name) => {
    onPost = () => new Promise<Response>(() => undefined)
    open('Controls')
    await keyReady()
    if (step === 'key') fill('key-new', '1234')
    fill(`${step}-phrase`, 'typed')
    fill(`${step}-password`, 'typed-here')
    fireEvent.click(button(name))
    expect(button('Sending…').disabled).toBe(true)
    expect(button('Restart terminal').disabled).toBe(true)
  })
})

describe('COMM Key recovery', () => {
  it.each([
    ['COMM_KEY_OPERATION_EXPIRED', 'Last failure: the change ran out of time.'],
    ['SOMETHING_NEW_HAPPENED', 'Last failure: Something new happened.'],
  ])('says in plain words what happened: %s', async (code, text) => {
    key = { ...baseKey, management_state: 'EXPIRED', applied_revision: 0, last_error_code: code }
    open('Controls')
    expect(await screen.findByText(text)).toBeTruthy()
    const words = card('COMM Key recovery').getByText(/^State:/).textContent
    expect(words).toContain('State: Expired · key version in use 0 · key version requested 1.')
  })

  it('says why the key on the machine cannot be changed', async () => {
    key = { ...baseKey, capabilities: { ...baseKey.capabilities, esp_and_terminal_block_reason: 'FIRMWARE_UPDATE_REQUIRED' } }
    open('Controls')
    expect(await screen.findByText('The COMM Key on the terminal itself cannot be changed from ADD now: the ESP needs newer firmware first.')).toBeTruthy()
  })

  it('does not show an unknown reason as a code', async () => {
    key = { ...baseKey, capabilities: { ...baseKey.capabilities, esp_and_terminal_block_reason: 'SOMETHING_NEW' } }
    open('Controls')
    expect(await screen.findByText('The COMM Key on the terminal itself cannot be changed from ADD now.')).toBeTruthy()
  })

  it('names the running change in plain words', async () => {
    key = { ...baseKey, active_operation: { operation_id: 'one', requested_revision: 2, mode: 'ESP_ONLY', status: 'QUEUED', expires_at: '2026-12-03T05:00:00Z' } as unknown as CommKeyState['active_operation'] }
    open('Controls')
    expect(await screen.findByText(/^Key version 2 · ESP connector only · expires /)).toBeTruthy()
  })

  it('switches its boxes off when the step is switched off, and says to ask IT', async () => {
    key = { ...baseKey, enabled: false }
    open('Controls')
    expect(await screen.findByText(/This is switched off on this server\. Ask IT to switch it on first\./)).toBeTruthy()
    const mode = screen.getByLabelText('Recovery mode') as HTMLSelectElement
    for (const box of [mode, ...['key-new', 'key-serial', 'key-reason', 'key-phrase', 'key-password'].map(field)]) expect(box.disabled).toBe(true)
    expect(button('Queue secure recovery').disabled).toBe(true)
    // Showing the stored key has its own switch.
    expect(field('reveal-reason').disabled).toBe(false)
  })

  it('leaves its boxes on when the step is switched on, and shows the typed key on request', async () => {
    open('Controls')
    await keyReady()
    for (const id of ['key-new', 'key-serial', 'key-reason', 'key-phrase', 'key-password']) expect(field(id).disabled).toBe(false)
    const box = screen.getByLabelText('New COMM Key') as HTMLInputElement
    expect(box.type).toBe('password')
    fireEvent.click(button('Show new COMM Key'))
    expect(box.type).toBe('text')
    fireEvent.click(button('Hide new COMM Key'))
    expect(box.type).toBe('password')
  })
})

describe('ready reasons on Controls', () => {
  it('are marked as a whole when the box is entered', async () => {
    swapped()
    open('Controls')
    await keyReady()
    for (const id of ['replace-reason', 'key-reason', 'reveal-reason', 'restart-reason']) {
      act(() => field(id).focus())
      expect(field(id).value.length).toBeGreaterThan(10)
      expect([field(id).selectionStart, field(id).selectionEnd]).toEqual([0, field(id).value.length])
    }
  })

  it('are not marked when somebody wrote another reason and comes back to the box', () => {
    open('Controls')
    const written = 'The machine hangs since this morning'
    fill('restart-reason', written)
    field('restart-reason').setSelectionRange(written.length, written.length)
    act(() => field('restart-reason').focus())
    expect(field('restart-reason').selectionStart).toBe(written.length)
  })
})

describe('the live log', () => {
  const lines = (count: number) => ({ rows: Array.from({ length: count }, (_, id) => ({ id, level: 'CRITICAL', subsystem: 'reconcile', code: null, message: `Line ${id}.`, device_time: null, received_at: now() })) })
  it.each([[250, true], [249, false]])('says that older lines exist only when it is full: %s lines', async (count, full) => {
    answers = { '/logs?limit=250': lines(count) }
    open('Live logs')
    expect(await screen.findByText('Line 0.')).toBeTruthy()
    expect(Boolean(screen.queryByText('Only the newest 250 lines are shown.'))).toBe(full)
  })

  it('can be reached with the Tab key', () => {
    open('Live logs')
    expect(screen.getByRole('region', { name: 'Log lines' }).tabIndex).toBe(0)
  })
})

describe('the Overview tab', () => {
  const change = (id: number) => ({ id, from_state: 'ONLINE', to_state: 'OFFLINE', reason: `reason ${id}`, consecutive_failures: 1, flap_count_15m: 0, observed_at: now() })
  it('opens all loaded connection changes and closes them again', async () => {
    answers = { '/connectivity?': { rows: Array.from({ length: 40 }, (_, id) => change(id)) } }
    open()
    fireEvent.click(await screen.findByRole('button', { name: 'Show the newest 40' }))
    expect(screen.getAllByText(/^reason \d+ ·/)).toHaveLength(40)
    fireEvent.click(button('Show fewer'))
    expect(screen.getAllByText(/^reason \d+ ·/)).toHaveLength(12)
  })

  it('has no such button when every change is on the list', async () => {
    answers = { '/connectivity?': { rows: Array.from({ length: 12 }, (_, id) => change(id)) } }
    open()
    expect(await screen.findAllByText(/^reason \d+ ·/)).toHaveLength(12)
    expect(screen.queryByRole('button', { name: /Show the newest/ })).toBeNull()
  })

  const shortHealth = { mode: 'ENFORCED', tier: 'ONLINE', derived_lifecycle: 'ONLINE', degraded_count: 0, warning_count: 0, evaluated_at: now() } as unknown as DeviceHealth
  it.each([['good', 200], ['bad', 503]])('says that the health details are loading until the first %s answer', async (_kind, status) => {
    let answer!: (value: Response) => void
    device = { ...base, health: shortHealth }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith('/devices/connector-a')
      ? new Promise<Response>((resolve) => { answer = resolve }) : fetchMock(input, init)))
    open()
    expect(screen.getByText('Loading the details…')).toBeTruthy()
    await act(async () => answer(json(status === 200 ? { ...device, health: { ...shortHealth, reasons: [] } } : {}, status)))
    await waitFor(() => expect(screen.queryByText('Loading the details…')).toBeNull())
  })

  it('does not say it when the full reasons are already there', () => {
    render(<DeviceHealthPanel device={base} health={{ ...shortHealth, reasons: [] }} loading />)
    expect(screen.queryByText('Loading the details…')).toBeNull()
  })

  it('says a Hikvision machine\'s activity at the top and beside “Polling status”, not a third time', () => {
    device = { ...base, firmware_family: 'hikvision', state: 'OFFLINE', connected: false }
    open()
    const status = screen.getByText('Polling status').nextElementSibling?.textContent as string
    const all = document.querySelector('.device-drawer')?.textContent as string
    expect(all.split(status).length - 1).toBe(2)
    expect(screen.getByText('HIKVISION CAPTURE HEALTH').closest('article')?.className).toBe('detail-card wide')
  })

  it('gives the capture card of a ZKT machine the whole row', () => {
    open()
    expect(screen.getByText('CAPTURE HEALTH').closest('article')?.className).toBe('detail-card wide')
  })

  it('names every stored list in plain words', () => {
    const queues = ['live', 'bulk', 'ords', 'blocked', 'receipts', 'evidence'].map((name) => `segmented_${name}`).concat('hikvision_source')
      .map((name) => ({ name, count_known: true, records: 3, bytes: 1024 }))
    const { container } = render(<FirmwareHealth bootId="current" observedAt={now()} diagnostics={{
      schema_version: 1, boot_id: 'current', delivery_authority: 'ADD', workers: [], queues,
      storage: { durability: 'HEALTHY', persistence_verified: true, recovery_complete: true },
    } as unknown as Parameters<typeof FirmwareHealth>[0]['diagnostics']} />)
    expect(screen.getByText(/^Stored live attendance: 3 pending/)).toBeTruthy()
    expect(screen.getByText(/^Stored terminal records: 3 pending/)).toBeTruthy()
    expect(container.textContent).not.toMatch(/segmented_|hikvision_source/)
  })

  it('says that the worker numbers are for all devices, only when there are numbers', async () => {
    const custody = (processor?: object) => ({
      connector_id: 'connector-a', enabled: true, sampled_at: now(), oracle_completion: 'NOT_ASSERTED', missing_processing_obligation: false,
      counts: [], rows: [], next_cursor: null, processor,
    })
    const text = 'These numbers are for all ZKT devices together, not only for this one.'
    answers = { '/zkt-custody': custody({
      schema_version: 1, instance_id: '11111111-2222-4333-8444-555555555555', sampled_at: now(), state: 'IDLE',
      last_completed_at: now(), last_progress_at: null, inspected_groups_total: 0, successful_ticks: 3, failed_ticks: 1, last_tick_ms: 8,
    }) }
    render(<ZktCustodyStatus connectorId="connector-a" revision={0} />)
    expect(await screen.findByText(text)).toBeTruthy()
    cleanup()
    answers = { '/zkt-custody': custody() }
    render(<ZktCustodyStatus connectorId="connector-a" revision={0} />)
    expect(await screen.findByText('Worker progress evidence is unavailable.')).toBeTruthy()
    expect(screen.queryByText(text)).toBeNull()
  })
})
