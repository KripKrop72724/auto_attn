import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import type { Device } from './types'

const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const device = (id: string, changes: Partial<Device> = {}) => ({
  connector_id: id, hardware_id: `hardware-${id}`, zone_id: `ZONE-${id}`, zone_name: id, device_id: '1', display_name: id, state: 'ONLINE',
  connected: true, firmware_version: '2.8.2', onboarding_generation: 1, last_onboarded_at: null, last_seen_at: '2026-12-20T08:00:00Z',
  current_activity: null, last_error_code: null, zkt: null, ota_capable: true, ota_state: 'OTA_READY', ...changes,
}) as Device

beforeEach(() => {
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('EventSource', class { onmessage = null; addEventListener() {} close() {} })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  queryClient.clear()
})

it('says that the last update failed instead of calling the device blocked', async () => {
  const rows = [
    device('Failed', { ota_state: 'OTA_BLOCKED' }),
    device('Returned', { ota_state: 'ROLLBACK_REQUIRED', state: 'OFFLINE', connected: false }),
    device('Away', { state: 'OFFLINE', connected: false }),
    device('Ready'),
    device('Manual', { ota_state: 'OTA_BLOCKED', ota_capable: false }),
  ]
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.includes('/auth/session')) return response({ username: 'operator', csrf_token: 'csrf' })
    if (path.includes('/api/v1/overview')) return response({ total: 5, online: 3, spares: 0, open_alerts: 0, active_leases: 0, ords_delivery: {} })
    return response({ rows })
  }))
  render(<App />)
  fireEvent.click(await screen.findByRole('button', { name: 'List' }))
  const line = async (id: string) =>
    (await screen.findByRole('button', { name: `Inspect ${id}` })).querySelector('.device-firmware small')?.textContent
  expect(await line('Failed')).toBe('Last update failed')
  expect(await line('Returned')).toBe('Last update failed')
  expect(await line('Away')).toBe('Last known version')
  expect(await line('Ready')).toBe('OTA ready')
  expect(await line('Manual')).toBe('Manual updates')
})
