import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Device } from '../types'
import { DeviceDrawer } from './DeviceDrawer'

const device: Device = {
  connector_id: 'connector-quetta',
  hardware_id: '00:17:61:12:03:32',
  zone_id: 'QUETTA',
  zone_name: 'Quetta',
  device_id: '1',
  display_name: 'Quetta device',
  state: 'ONLINE',
  connected: true,
  firmware_version: 'zone-lite-2.5.0',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: '2026-08-25T05:00:00Z',
  current_activity: 'LIVE_CAPTURE',
  last_error_code: null,
  zkt: null,
}

const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
let activeDevice = device

const open = (seed: Device) => {
  activeDevice = seed
  const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
  render(<DeviceDrawer seed={seed} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn(async () => undefined)} toast={toast} />)
  return toast
}

beforeEach(() => {
  deviceSnapshots.clear()
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.endsWith('/spare') && init?.method === 'PATCH') {
      activeDevice = { ...activeDevice, is_spare: JSON.parse(String(init.body)).spare }
      return response(activeDevice)
    }
    if (path.endsWith('/api/v1/devices/connector-quetta')) return response(activeDevice)
    if (path.endsWith('/comm-key')) return response({ enabled: false, capabilities: {}, active_operation: null })
    return response({ rows: [] })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Move to spare', () => {
  it('moves to spare even when a colleague has already done it, and never the other way', async () => {
    const toast = open(device)
    fireEvent.click(await screen.findByRole('button', { name: 'Move to spare inventory' }))
    const confirm = await screen.findByRole('dialog', { name: 'Move Quetta device to spare inventory?' })
    // The colleague was faster: the live update arrives while the question is still open.
    activeDevice = { ...activeDevice, is_spare: true }
    act(() => { deviceSnapshots.put([activeDevice]) })
    await screen.findByText(/excluded from fleet health and alerts/i)
    fireEvent.click(within(confirm).getByRole('button', { name: 'Move to spare' }))
    await waitFor(() => expect(toast.notice).toHaveBeenCalledWith(expect.stringMatching(/moved to spare inventory/i)))
    const sent = vi.mocked(fetch).mock.calls.filter(([input, init]) => String(input).endsWith('/spare') && init?.method === 'PATCH')
    expect(sent.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ spare: true }])
    expect(screen.getByRole('button', { name: 'Return to active fleet' })).toBeTruthy()
  })
})

describe('Connection card while a device comes back', () => {
  it.each([
    ['OFFLINE', true, 'Reconnecting to ADD'],
    ['OFFLINE', false, 'Not currently connected'],
    ['ONLINE', true, 'Connected to ADD'],
  ])('%s with the line open: %s says “%s”', async (state, connected, heading) => {
    open({ ...device, state, connected })
    expect(await screen.findByRole('heading', { name: heading })).toBeTruthy()
  })
})
