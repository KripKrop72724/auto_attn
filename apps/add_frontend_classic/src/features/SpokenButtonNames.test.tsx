import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dateTime } from '../App'
import type { Alert, AttendanceEvent } from '../types'
import { AlertCard } from './AlertCard'
import { AttendanceRow } from './attendance/AttendanceRow'

const alert = (changes: Partial<Alert> = {}): Alert => ({
  id: 7, code: 'ESP_DELIVERY_WORKER_FAULT', severity: 'HIGH', state: 'OPEN', message: 'The delivery worker stopped.', details: {},
  first_seen_at: '2026-12-20T08:00:00Z', last_seen_at: '2026-12-20T09:00:00Z', acknowledged_at: null, resolved_at: null, ...changes,
}) as Alert
const device = { connector_id: 'one', display_name: 'ZONE-TEST-01', zone_id: 'ZONE-TEST' }
const show = (props: Partial<Parameters<typeof AlertCard>[0]> = {}) =>
  render(<AlertCard alert={alert()} device={device} onAcknowledge={vi.fn()} onResolve={vi.fn()} {...props} />)

afterEach(cleanup)

describe('what a reading program says for the buttons of an alert', () => {
  it('names the alert and its device; the words on the screen stay', () => {
    show()
    expect(screen.getByRole('button', { name: 'Acknowledge ESP delivery worker fault on ZONE-TEST-01' }).textContent).toBe(' Acknowledge')
    expect(screen.getByRole('button', { name: 'Resolve ESP delivery worker fault on ZONE-TEST-01' }).textContent).toBe(' Resolve…')
  })

  it('uses the plain title, and says that ADD is saving', () => {
    show({ alert: alert({ plain_title: 'The box could not send punches' }), busy: true })
    expect(screen.getByRole('button', { name: 'Acknowledging The box could not send punches on ZONE-TEST-01' }).textContent).toBe(' Acknowledging…')
  })

  it('keeps the short name where the window itself is about one device', () => {
    show({ device: null })
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Resolve…' })).toBeTruthy()
  })
})

it('says the time of the punch on its Details arrow, because one person has many', () => {
  const at = '2026-08-12T08:00:00Z'
  const row = {
    id: 1, event_uid: 'event-one', device_serial: 'SN-1', uid: '7', user_id: '1007', display_name: 'Ayesha Khan', cnic_masked: null, cnic: null,
    device_event_time: at, captured_at: at, received_at: at, source: 'LIVE', status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 0,
    ords_status: 'PENDING', oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null,
  } as AttendanceEvent
  render(<AttendanceRow
    row={row} usersConnectorId="one" selected={false} selectionFull={false} minute={0} openedDetails={new Set()}
    onToggle={vi.fn()} onSend={vi.fn()} onReviewMachine={vi.fn()} onNotifyChanged={vi.fn()} toast={{ notice: vi.fn(), error: vi.fn() }}
  />)
  expect(screen.getByLabelText(`View event details for Ayesha Khan at ${dateTime(at)}`).tagName).toBe('SUMMARY')
})
