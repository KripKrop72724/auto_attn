import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dateTime } from '../App'
import type { Device, DeviceHealth, HealthReason } from '../types'
import { DeviceHealthPanel } from './DeviceHealthPanel'

const since = '2026-12-01T08:42:30Z'
const device = (overrides: Partial<Device> = {}) => ({
  connector_id: 'connector-one', display_name: 'ZONE-LAHORE-01', state: 'ONLINE', connected: true,
  firmware_version: '2.8.3', last_seen_at: '2026-12-01T08:42:00Z', last_error_code: null, zkt: null, ...overrides,
}) as Device
const reason = (overrides: Partial<HealthReason> = {}): HealthReason => ({
  code: 'ESP_DURABILITY_FAULT', error_code: null, tier: 'DEGRADED', currency: 'CURRENT', gating: true, severity: 'CRITICAL',
  message: 'Attendance preservation needs recovery: storage FULL.', since, last_seen_at: since, alert_id: 42, alert_state: 'OPEN',
  acknowledged_at: null, acknowledged_by: null, boot_id: null, firmware_version: null, binding: null, latch: null,
  evidence_summary: 'storage FULL', clear_condition: null,
  operator: { resolvable: true, refusal_code: null, refusal: null }, ...overrides,
})
const health = (overrides: Partial<DeviceHealth> = {}) => ({
  mode: 'ENFORCED', tier: 'ONLINE', derived_lifecycle: 'ONLINE', last_error_code: null, primary: null, degraded_count: 0,
  warning_count: 0, reasons: [], other_active_alerts: [], coverage: [], terminal_link: null, device_error: null, ...overrides,
}) as DeviceHealth
const offline = { state: 'OFFLINE', connected: false } as const
const offlineHealth = (overrides: Partial<DeviceHealth> = {}) => health({ tier: 'OFFLINE', derived_lifecycle: 'OFFLINE', ...overrides })
const box = () => screen.getByRole('article').textContent || ''

afterEach(cleanup)

describe('device health in plain words', () => {
  it('explains a fault with a title, a sentence and what to do, and keeps the engineer text as the last line', () => {
    const onResolve = vi.fn()
    const words = {
      plain_title: 'Link box cannot save attendance safely',
      plain_detail: 'Its memory has a problem.',
      next_step: 'Do not switch the link box off. Call IT.',
    }
    render(<DeviceHealthPanel device={device()} health={health({ reasons: [reason(words)] })} onResolve={onResolve} />)
    const row = screen.getByRole('listitem', { name: 'ESP cannot save attendance safely' })
    expect(within(row).getByText('Its memory has a problem.')).toBeTruthy()
    expect(within(row).getByText('What to do:').closest('p')?.textContent).toBe('What to do: Do not switch the ESP off. Call IT.')
    expect(row.lastElementChild?.textContent).toBe('ESP durability fault · Attendance preservation needs recovery: storage FULL.')
    fireEvent.click(within(row).getByRole('button', { name: 'Resolve with reason' }))
    expect(onResolve).toHaveBeenCalledWith({
      id: 42, code: 'ESP_DURABILITY_FAULT', message: 'Attendance preservation needs recovery: storage FULL.',
      plain_title: words.plain_title, plain_detail: words.plain_detail,
    })
  })

  it('writes the same fault sentence only once', () => {
    render(<DeviceHealthPanel device={device()} health={health({
      reasons: [reason()],
      device_error: { code: 'ESP_DURABILITY_FAULT', message: 'Attendance preservation needs recovery: storage FULL.', derived_code: 'ESP_DURABILITY_FAULT', backed: true, backing_alert_ids: [42, 43] },
    })} />)
    expect(screen.getAllByText('Attendance preservation needs recovery: storage FULL.')).toHaveLength(1)
    expect(screen.queryByText('Evidence')).toBeNull()
    expect(screen.getByText('It clears together with the alerts above (#42, #43).')).toBeTruthy()
  })

  it('gives an alert without a health level the word and colour of the Alerts tab', () => {
    const critical = reason({ code: 'TERMINAL_NEWEST_RECORD_CHANGED', tier: null })
    const { rerender } = render(<DeviceHealthPanel device={device()} health={health({ other_active_alerts: [critical] })} />)
    const row = () => within(screen.getByRole('region', { name: 'Other open items' })).getByRole('listitem')
    expect(within(row()).getByText('Critical').closest('[data-pattern]')?.getAttribute('data-pattern')).toBe('blocked')
    expect(row().className).toContain('pattern-blocked')
    expect(within(row()).getByText('Problem last seen')).toBeTruthy()
    expect(screen.queryByText('No health effect')).toBeNull()
    rerender(<DeviceHealthPanel device={device()} health={health({ other_active_alerts: [{ ...critical, acknowledged_at: since }] })} />)
    expect(within(row()).getByText('Critical').closest('[data-pattern]')?.getAttribute('data-pattern')).toBe('blocked')
    expect(row().className).toContain('pattern-notice')
  })
})

describe('why this device is offline', () => {
  it('gives the reason of the status page and since when', () => {
    render(<DeviceHealthPanel device={device({ ...offline, public_status: { status: 'offline', since, reason_code: 'no_internet' } })} health={offlineHealth()} />)
    expect(box()).toContain(`No internet since ${dateTime(since)} (`)
    expect(box()).toContain('The device may be switched off, or the internet at this place is not working.')
    expect(box()).not.toMatch(/No active health reasons|No health problem found|No contact since/)
  })

  it('gives the last contact when the reason is not known, and neither while the device reconnects', () => {
    const { rerender } = render(<DeviceHealthPanel device={device(offline)} health={offlineHealth()} />)
    expect(box()).toContain(`No contact since ${dateTime('2026-12-01T08:42:00Z')} (`)
    rerender(<DeviceHealthPanel device={device({ ...offline, connected: true, public_status: { status: 'offline', since, reason_code: 'no_internet' } })} health={offlineHealth()} />)
    expect(box()).not.toMatch(/No contact since|No internet/)
  })

  it('says when nothing is wrong, and points to other open items', () => {
    const { rerender } = render(<DeviceHealthPanel device={device()} health={health()} />)
    expect(screen.getByText('No health problem found.')).toBeTruthy()
    rerender(<DeviceHealthPanel device={device()} health={health({ other_active_alerts: [reason({ tier: null })] })} />)
    expect(screen.getByText('No health problem found. See the other open items below.')).toBeTruthy()
  })

  it('says that the attendance of a connected machine is not switched on yet', () => {
    render(<DeviceHealthPanel device={device({ public_status: { status: 'offline', since, reason_code: 'attendance_off' } })} health={health()} />)
    expect(box()).toContain('Attendance not switched on yet. The machine is connected, but its attendance is not taken in yet.')
    expect(box()).not.toContain('No health problem found')
  })
})
