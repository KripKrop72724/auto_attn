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
const held = (overrides: Partial<AttendanceEvent> = {}) => punch({
  cnic_masked: null, cnic: null, ords_status: 'BLOCKED_IDENTITY', delivery_group: 'not_matched', identity_link: 'SYNCED',
  direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, current_cnic: '35202-1234567-1' },
  release_state: 'LOCKED', release_state_label: 'Locked', ...overrides,
})
const show = (row: AttendanceEvent) => {
  render(<AttendanceRow
    row={row} usersConnectorId="connector-one" selected={false} selectionFull={false} minute={0}
    onToggle={vi.fn()} onSend={vi.fn()} onReviewMachine={vi.fn()} onNotifyChanged={vi.fn()} toast={{ notice: vi.fn(), error: vi.fn() }}
    openedDetails={new Set()}
  />)
  return screen.getByRole('article')
}
const marked = (article: HTMLElement) => article.className.includes('attendance-event-attention')
const detail = (article: HTMLElement, heading: string) => within(article).getByText(heading).parentElement?.textContent

afterEach(cleanup)

describe('one punch in the attendance list', () => {
  it.each(['PREVIEW_DISABLED', 'CONNECTOR_REMOVED', 'BACKUP_READ_ONLY'])('does not call a held punch locked when only the old review is closed (%s)', (release_lock_reason) => {
    const article = show(held({ release_lock_reason }))
    expect(within(article).queryByText('Locked')).toBeNull()
    expect(article.textContent).not.toMatch(/preview disabled|connector removed|backup read only/i)
    expect(within(article).getByText('Held by ADD')).toBeTruthy()
    expect(within(article).getByRole('button', { name: 'Send to Oracle' })).toBeTruthy()
    expect(detail(article, 'Release')).toBe('ReleaseNot released')
    expect(marked(article)).toBe(true)
  })

  it('keeps "Locked" and its reason on a punch that really is locked', () => {
    const article = show(held({
      ords_status: 'QUARANTINED_INVALID_DEVICE_TIME', delivery_group: 'set_aside', clock_quality: 'INVALID',
      release_lock_reason: 'QUARANTINED_INVALID_DEVICE_TIME', direct_ords_identity: null,
    }))
    expect(within(article).getByLabelText('Status: Locked')).toBeTruthy()
    expect(within(article).getByText('Invalid terminal time remains locked')).toBeTruthy()
    expect(detail(article, 'Release')).toBe('ReleaseLocked')
  })

  it('does not show the time of the daily Oracle check as the first confirmation', () => {
    const sent = { ords_status: 'ACKED', delivery_group: 'sent', oracle_confirmed_at: '2026-08-13T08:00:00Z' }
    expect(show(punch({ ...sent, oracle_confirmation_path: 'PERIODIC_MEMBERSHIP_REVERIFY' })).textContent).toMatch(/Checked again .* ago/)
    cleanup()
    expect(show(punch({ ...sent, oracle_confirmation_path: 'ADD_DELIVERY' })).textContent).toMatch(/Confirmed .* ago/)
  })

  it('says of a waiting punch that it is not confirmed yet, without an orange edge when ADD tries again by itself', () => {
    const article = show(punch({ ords_status: 'FAILED_RETRYABLE', delivery_group: 'waiting' }))
    expect(within(article).getByText('Not confirmed yet')).toBeTruthy()
    expect(marked(article)).toBe(false)
  })

  it('shows no orange edge for a sent punch whose clock nobody checked, and one for a wrong clock', () => {
    const sent = { ords_status: 'ACKED', delivery_group: 'sent', oracle_confirmed_at: '2026-08-13T08:00:00Z' }
    const unchecked = show(punch({ ...sent, clock_quality: 'UNKNOWN', clock_drift_seconds: null }))
    expect(marked(unchecked)).toBe(false)
    expect(within(unchecked).getAllByText('Clock not checked')).toHaveLength(2)
    cleanup()
    const wrong = show(punch({ ...sent, clock_quality: 'INVALID', clock_drift_seconds: 12.4 }))
    expect(marked(wrong)).toBe(true)
    expect(detail(wrong, 'Clock')).toBe('ClockClock wrong · 12 s difference')
  })

  it('uses the words of the label for the mouse, and keeps the exact code under Details', () => {
    const article = show(held({ release_lock_reason: 'PREVIEW_DISABLED' }))
    expect(within(article).getByLabelText('Status: Held').getAttribute('title')).toBe('Held')
    expect(detail(article, 'Technical status')).toBe('Technical statusBlocked identity')
  })

  it('opens the person in a new tab, so the list keeps its place and its ticks', () => {
    const article = show(held({ direct_ords_identity: { eligible: false, cnic_source: null, exclusion: 'UNKNOWN_USER' } }))
    const link = within(article).getByRole('link', { name: 'Open this person in Users' })
    expect(link.getAttribute('href')).toBe('/users/connector-one?user_id=1007')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noreferrer')
  })
})
