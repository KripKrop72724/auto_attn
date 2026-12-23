import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent } from '../../types'
import { AttendanceRow } from './AttendanceRow'

const punch = (overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id: 1, event_uid: 'event-one', device_serial: 'SN-1', uid: '7', user_id: '1007', display_name: 'Ayesha Khan',
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', device_event_time: '2026-08-12T08:00:00Z',
  captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z', source: 'LIVE', status: 'CAPTURED', punch: '0',
  clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING', oracle_confirmed_at: null,
  oracle_confirmation_path: null, identity_resolution_id: null, ...overrides,
})
const show = (row: AttendanceEvent, terminalName?: string) => {
  render(<AttendanceRow
    row={row} terminalName={terminalName} selected={false} selectionFull={false} minute={0}
    onToggle={vi.fn()} onSend={vi.fn()} onReviewMachine={vi.fn()} onNotifyChanged={vi.fn()} toast={{ notice: vi.fn(), error: vi.fn() }}
    openedDetails={new Set()}
  />)
  return screen.getByRole('article')
}
const note = (article: HTMLElement) => article.querySelector('.attendance-clock-note')?.textContent ?? null
afterEach(cleanup)

describe('words on a punch', () => {
  it.each([['DRIFTED', 'Clock drifted'], ['INVALID', 'Clock wrong'], ['OK', null], ['UNKNOWN', null], ['OPERATOR_CORRECTED', null]])(
    'says beside the time what is wrong with the clock, for windows without the Capture column (%s)', (clock_quality, words) => {
      expect(note(show(punch({ clock_quality })))).toBe(words)
    })

  it('names the ADD device of a machine that is on no device today', () => {
    const source_connector = { connector_id: 'connector-one', display_name: 'ZONE-TEST-01', zone_id: 'ZONE-TEST', zone_name: 'Test' }
    const terminal_provenance = { state: 'VERIFIED', serial: 'SN-1', confidence: 'HIGH', explanation: 'Terminal serial was bound to this connector at capture time.' } as unknown as AttendanceEvent['terminal_provenance']
    const article = show(punch({ source_connector, terminal_provenance }))
    expect(within(article).getByText('SN-1')).toBeTruthy()
    const small = within(article).getByText('ADD device: ZONE-TEST-01')
    expect(small.className).not.toContain('attention-copy')
    expect(small.getAttribute('title')).toBe('Terminal serial was bound to this connector at capture time.')
    expect(article.textContent).not.toMatch(/provenance|connector/i)
    cleanup()
    expect(within(show(punch({ source_connector: null }))).getByText('ADD device not known')).toBeTruthy()
    cleanup()
    // A named machine keeps its serial below the name.
    const named = show(punch({ source_connector, terminal_provenance }), 'ZONE-TEST-01')
    expect(within(named).getByText('SN-1').getAttribute('title')).toBeNull()
    expect(within(named).queryByText(/ADD device/)).toBeNull()
  })

  it('keeps the CNIC of a held punch in one piece', () => {
    const article = show(punch({
      cnic: null, cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', identity_link: 'SYNCED', user_id: '259',
      direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, current_cnic: '90000-1234567-1' },
    }))
    expect(article.querySelector('.attendance-cnic')?.textContent).toBe('90000-1234567-1')
    expect(article.textContent).toContain('User 259 · CNIC 90000-1234567-1 on synced user')
  })
})
