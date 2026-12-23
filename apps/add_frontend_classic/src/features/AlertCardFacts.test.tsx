import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { dateTime, formatAlertDiagnostics } from '../App'
import type { Alert, AlertPunch } from '../types'
import { AlertCard, resolutionLine } from './AlertCard'

afterEach(cleanup)

const alert = (overrides: Partial<Alert> = {}): Alert => ({
  id: 7, code: 'TERMINAL_NEWEST_RECORD_CHANGED', severity: 'CRITICAL', state: 'OPEN', message: 'HR must verify it.', details: {},
  first_seen_at: '2026-12-01T08:00:00Z', last_seen_at: '2026-12-01T09:00:00Z', acknowledged_at: null, resolved_at: null, ...overrides,
})
const punch = (index: number, overrides: Partial<AlertPunch> = {}): AlertPunch => ({
  event_id: index, display_name: `Test Person ${index}`, user_id: String(700 + index),
  device_event_time: `2026-12-01T08:${String(index).padStart(2, '0')}:00Z`, in_oracle: false, ...overrides,
})
const punches = (count: number) => Array.from({ length: count }, (_, index) => punch(index + 1))

describe('facts on an alert card', () => {
  it('names the punch HR must check and says whether Oracle has it', () => {
    const { rerender } = render(<AlertCard alert={alert({ punches: { total: 1, rows: [punch(1)] } })} />)
    expect(screen.getByText(`Punch to check: Test Person 1, user ID 701, ${dateTime('2026-12-01T08:01:00Z')}, not in Oracle yet`)).toBeTruthy()
    rerender(<AlertCard alert={alert({ punches: { total: 1, rows: [punch(1, { display_name: null, in_oracle: true })] } })} />)
    expect(screen.getByText(/^Punch to check: No name, user ID 701, .+, already in Oracle$/)).toBeTruthy()
    rerender(<AlertCard alert={alert()} />)
    expect(screen.queryByText(/to check/)).toBeNull()
  })

  it('shows five punches and keeps the others behind one click', () => {
    const { container, rerender } = render(<AlertCard alert={alert({ punches: { total: 13, rows: punches(13) } })} />)
    const first = screen.getByText(/^Punches to check: /)
    expect(first.textContent).toContain('Test Person 5')
    expect(first.textContent).not.toContain('Test Person 6')
    const rest = container.querySelector('details') as HTMLDetailsElement
    expect(within(rest).getByText('and 8 more')).toBeTruthy()
    expect(rest.open).toBe(false)
    expect(rest.textContent).toContain('Test Person 13')
    expect(rest.textContent).not.toContain('not listed')
    rerender(<AlertCard alert={alert({ punches: { total: 60, rows: punches(50) } })} />)
    expect((container.querySelector('details') as HTMLElement).textContent).toMatch(/^and 55 more.*10 more are not listed$/)
    rerender(<AlertCard alert={alert({ punches: { total: 51, rows: punches(50) } })} />)
    expect((container.querySelector('details') as HTMLElement).textContent).toMatch(/1 more is not listed$/)
  })

  it('shows the exact last time when the mouse rests on it', () => {
    const { container } = render(<AlertCard alert={alert()} />)
    expect(container.querySelector('time')?.title).toBe(dateTime('2026-12-01T09:00:00Z'))
  })

  it('does not repeat the code or the sentence of the card', () => {
    const details = { failure_category: 'ESP_LOCAL_FAILURE', evidence: { summary: 'LED LOCAL_FAILURE' }, http_status: 503 }
    expect(formatAlertDiagnostics(details)).toBe('Category ESP_LOCAL_FAILURE · HTTP 503 · Evidence: LED LOCAL_FAILURE')
    expect(formatAlertDiagnostics(details, { code: 'ESP_LOCAL_FAILURE', message: 'Fault: LED LOCAL_FAILURE.' })).toBe('HTTP 503')
    expect(formatAlertDiagnostics(details, { code: 'ESP_FATAL', message: 'Another sentence.' })).toContain('Category ESP_LOCAL_FAILURE')
    render(<AlertCard alert={alert({ details: { failure_category: 'TERMINAL_NEWEST_RECORD_CHANGED' } })} />)
    expect(screen.queryByText(/Category/)).toBeNull()
  })

  it('shows the time an alert was really closed, not the time in an older note', () => {
    const resolution = { kind: null, actor: null, reason: 'ROLE_CHANGED', at: '2026-12-01T08:00:00Z' } as unknown as Alert['resolution']
    expect(resolutionLine(alert({ state: 'RESOLVED', resolved_at: '2026-12-01T10:00:00Z', resolution }))).toContain(dateTime('2026-12-01T10:00:00Z'))
    expect(resolutionLine(alert({ state: 'RESOLVED', resolution }))).toContain(dateTime('2026-12-01T08:00:00Z'))
  })
})
