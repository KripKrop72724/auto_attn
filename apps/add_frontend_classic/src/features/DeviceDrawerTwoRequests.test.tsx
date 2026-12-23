import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Command, CommKeyState, Device } from '../types'
import { DeviceDrawer, DRAWER_REFRESH_MS } from './DeviceDrawer'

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

const boxes = () => [...document.querySelectorAll<HTMLElement>('.command-progress')]

it('shows a restart in its own box while an older reread still waits', async () => {
  vi.useFakeTimers()
  const reread = command({ command_id: 'command-0', type: 'REFRESH_USERS', created_at: ago(600) })
  const restart = command()
  let ended = false
  const cancelled: string[] = []
  device = { ...base, state: 'OFFLINE', connected: false, active_command: reread }
  handler = (path, init) => {
    if (path.endsWith('/restart') && init?.method === 'POST') return json(restart, 202)
    if (path.endsWith('/cancel')) { cancelled.push(path); return json({ ...reread, status: 'CANCELLED' }) }
    if (path.endsWith('/commands/command-1')) return json(ended ? { ...restart, status: 'EXPIRED', error_code: 'COMMAND_EXPIRED' } : restart)
    return undefined
  }
  const { bump } = open()
  await pass(1)
  tab('Controls')
  expect(boxes()).toHaveLength(1)
  fireEvent.change(within(card('Restart ZKT terminal')).getByLabelText('Confirm administrator password'), { target: { value: 'typed-here' } })
  fireEvent.click(screen.getByRole('button', { name: 'Restart terminal' }))
  await pass(1)
  expect(boxes()).toHaveLength(2)
  expect(within(boxes()[0]).getByText('Refresh users', { exact: false })).toBeTruthy()
  expect(within(boxes()[1]).getByText('Restart ZKT', { exact: false })).toBeTruthy()

  ended = true
  await pass(3_000)
  expect(within(boxes()[1]).getByText('The machine could not be reached in time. Nothing was done.')).toBeTruthy()
  fireEvent.click(within(boxes()[0]).getByRole('button', { name: 'Cancel before execution' }))
  await pass(1)
  expect(cancelled).toEqual(['/api/v2/commands/command-0/cancel'])

  device = { ...device, active_command: null }
  bump(1)
  await pass(DRAWER_REFRESH_MS)
  expect(boxes()).toHaveLength(1)
  expect(within(boxes()[0]).getByRole('heading', { name: 'Expired' })).toBeTruthy()
})
