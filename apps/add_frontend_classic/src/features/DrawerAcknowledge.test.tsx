import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Alert, Device } from '../types'
import { DeviceDrawer } from './DeviceDrawer'

const device = {
  connector_id: 'connector-test', hardware_id: 'aa:bb:cc:dd:ee:01', zone_id: 'TEST-ZONE', zone_name: 'Test', device_id: '1',
  display_name: 'TEST-ZONE-01', state: 'ONLINE', connected: true, firmware_version: '2.8.0', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: '2026-12-01T09:00:00Z', current_activity: 'ONLINE', last_error_code: null, zkt: null,
} as Device
const alert = (id: number): Alert => ({
  id, code: 'ESP_OFFLINE', severity: 'HIGH', state: 'OPEN', message: `Alert ${id}`, details: {},
  first_seen_at: '2026-12-01T08:00:00Z', last_seen_at: '2026-12-01T09:00:00Z', acknowledged_at: null, resolved_at: null,
})
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
let open: Alert[] = []
let saveGate: Promise<void> | null = null

beforeEach(() => {
  deviceSnapshots.clear()
  open = [alert(1), alert(2)]
  saveGate = null
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    const saving = /\/api\/v1\/alerts\/(\d+)\/acknowledge$/.exec(path)
    if (saving) {
      if (saveGate) await saveGate
      open = open.map((row) => row.id === Number(saving[1]) ? { ...row, acknowledged_at: '2026-12-01T10:00:00Z', acknowledged_by: 'operator' } : row)
      return json(open.find((row) => row.id === Number(saving[1])))
    }
    if (path.includes('/alerts?queue=ACTIVE')) return json({ rows: open })
    if (path.endsWith(`/devices/${device.connector_id}`)) return json(device)
    if (path.endsWith('/comm-key')) return new Response('{}', { status: 404 })
    return json({ rows: [] })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const saves = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).endsWith('/acknowledge')).length
const button = (id: number) => within(screen.getByRole('article', { name: `Alert ${id}` })).getByRole('button', { name: /Acknowledg/ }) as HTMLButtonElement

it('marks only the pressed alert of the device window and ignores a second press for one second', async () => {
  let answer = () => {}
  saveGate = new Promise<void>((resolve) => { answer = resolve })
  const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
  render(<DeviceDrawer seed={device} toast={toast} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn(async () => undefined)} />)
  fireEvent.click(await screen.findByRole('tab', { name: /^Alerts/ }))
  await screen.findByRole('article', { name: 'Alert 1' })
  fireEvent.click(button(1))
  await waitFor(() => expect(button(1).textContent).toContain('Acknowledging…'))
  expect(button(1).disabled).toBe(true)
  expect(button(2).disabled).toBe(false)
  answer()
  const waiting = screen.getByRole('region', { name: /^Needs action/ })
  await waitFor(() => expect(within(waiting).queryByRole('article', { name: 'Alert 1' })).toBeNull())
  expect(toast.notice).toHaveBeenCalledWith('TEST-ZONE-01: alert acknowledged. It stays active until its condition clears.')
  fireEvent.click(button(2))
  expect(saves()).toBe(1)
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)) })
  fireEvent.click(button(2))
  await waitFor(() => expect(saves()).toBe(2))
})
