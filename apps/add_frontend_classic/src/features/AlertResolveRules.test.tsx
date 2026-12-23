import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, passwordRejected, SESSION_CHANGED_CODE } from '../api'
import type { useToast } from '../App'
import { deviceSnapshots } from '../deviceData'
import type { Alert, Device } from '../types'
import { AlertCard } from './AlertCard'
import { explainOperatorError } from './AlertResolveDialog'
import { DeviceDrawer } from './DeviceDrawer'

const device: Device = {
  connector_id: 'connector-one',
  hardware_id: '02:00:00:00:00:01',
  zone_id: 'ZONE-ONE',
  zone_name: 'Zone One',
  device_id: '1',
  display_name: 'First device',
  state: 'ONLINE',
  connected: true,
  firmware_version: 'zone-lite-2.5.0',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: '2026-10-10T08:00:00Z',
  current_activity: 'ONLINE',
  last_error_code: null,
  zkt: null,
}

const reason = 'Closes by itself when it is over. If it stays, tell IT.'
const oldAlert: Alert = {
  id: 71,
  code: 'ORDS_DELIVERY_FAILED',
  severity: 'HIGH',
  state: 'ACKNOWLEDGED',
  message: 'Oracle did not accept the punches.',
  details: {},
  first_seen_at: '2026-10-01T08:00:00Z',
  last_seen_at: '2026-10-01T09:00:00Z',
  acknowledged_at: '2026-10-01T10:00:00Z',
  resolved_at: null,
  operator: { resolvable: false, refusal_code: 'ALERT_WORKFLOW_OWNED', refusal: reason },
}

const refusal = (code: string, message: string, extra: Record<string, unknown> = {}) =>
  explainOperatorError(new ApiError(409, message, {}, null, code, { code, message, ...extra }), 'Not done.')

describe('rules for closing an alert by hand', () => {
  beforeEach(() => {
    deviceSnapshots.clear()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      const body = path.includes('/alerts?queue=ACTIVE') ? { rows: [oldAlert] }
        : path.includes('?') ? { rows: [] }
          : path.endsWith(`/devices/${device.connector_id}`) ? device : {}
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('locks Resolve in the device window when the server already says no', async () => {
    const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
    // The health answer of this device does not list old acknowledged alerts.
    render(<DeviceDrawer seed={device} revision={0} onClose={vi.fn()} onManageUsers={vi.fn()} onInventoryChanged={vi.fn(async () => undefined)} toast={toast} />)
    fireEvent.click(await screen.findByRole('tab', { name: /^Alerts/ }))
    const card = await screen.findByRole('article', { name: oldAlert.message })
    const resolve = within(card).getByRole('button', { name: 'Resolve…' }) as HTMLButtonElement
    expect(resolve.disabled).toBe(true)
    expect(within(card).getByText(reason)).toBeTruthy()
  })

  it('gives the reason when the mouse rests on the grey button, and nothing on a usable one', () => {
    render(<AlertCard alert={oldAlert} operator={oldAlert.operator} onResolve={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Resolve…' }).getAttribute('title')).toBe(reason)
    cleanup()
    render(<AlertCard alert={oldAlert} operator={{ resolvable: true, refusal_code: null, refusal: null }} onResolve={vi.fn()} />)
    const button = screen.getByRole('button', { name: 'Resolve…' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
    expect(button.hasAttribute('title')).toBe(false)
  })

  it('repeats the server only when its sentence says something new', () => {
    const closedByAdd = 'This alert cannot be closed by hand here. ADD closes it by itself when its cause is settled.'
    expect(refusal('ALERT_WORKFLOW_OWNED', reason)).toMatchObject({ summary: closedByAdd, details: [] })
    expect(refusal('ALERT_CONDITION_CURRENT', 'Not over yet. ADD closes it by itself when it is over.', { clear_condition: 'Clears when the link is back.' }).details)
      .toEqual(['Clears when the link is back.'])
    const other = 'Another device may still be using this same terminal. Settle that first.'
    expect(refusal('ALERT_CONDITION_CURRENT', other).details).toEqual([other])
    expect(refusal('ALERT_NOT_ACTIVE', 'The alert is not active.').details).toEqual([])
  })

  it('knows a wrong password from a changed session', () => {
    expect(passwordRejected(new ApiError(403, 'Password confirmation failed.'))).toBe(true)
    expect(passwordRejected(new ApiError(403, 'Session changed.', {}, null, SESSION_CHANGED_CODE))).toBe(false)
    expect(passwordRejected(new ApiError(409, 'Busy.'))).toBe(false)
    expect(passwordRejected(new Error('offline'))).toBe(false)
  })
})
