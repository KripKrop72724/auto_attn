import { describe, expect, it } from 'vitest'
import type { AttendanceEvent } from '../../types'
import { holdWords } from '../holdReasons'
import { CLOCK_OPTIONS, clockLabel } from './filters'
import { canSelectRow, rowCnicLine, rowCountedAs, rowHold, rowNeedsLook } from './rowModel'

const row = (overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id: 1, event_uid: 'event-one', device_serial: 'SN-1', uid: '7', user_id: '1007', display_name: 'Ayesha Khan',
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', device_event_time: '2026-08-12T08:00:00Z',
  captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z', source: 'LIVE', status: 'CAPTURED', punch: '0',
  clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING', oracle_confirmed_at: null,
  oracle_confirmation_path: null, identity_resolution_id: null, ...overrides,
})
const approval = (needs_attention: boolean): NonNullable<AttendanceEvent['force_release']> => ({
  run_id: 'run', administrator: 'admin', approved_at: '2026-08-12T09:00:00Z', reason: 'r', audit_id: 1,
  snapshot_id: null, sync_command_id: null, needs_attention,
})
const synced = (current_name: string | null | undefined, overrides: Partial<AttendanceEvent> = {}) => row({
  cnic_masked: null, cnic: null, ords_status: 'BLOCKED_IDENTITY', identity_link: 'SYNCED',
  direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null, current_cnic: '35202-1234567-1', current_name },
  ...overrides,
})

describe('the numbers above the list', () => {
  it('count a punch by the label on its row, not by its code', () => {
    const counted = (delivery_group: string) => rowCountedAs(row({ ords_status: 'FAILED_RETRYABLE', delivery_group }))
    expect(counted('sent')).toBe('confirmed')
    expect(counted('waiting')).toBe('waiting')
    for (const group of ['not_matched', 'set_aside', 'problem']) expect(counted(group)).toBe('held')
  })

  it('fall back to the code when an older server names no group', () => {
    expect(rowCountedAs(row({ ords_status: 'ACKED' }))).toBe('confirmed')
    expect(rowCountedAs(row({ ords_status: 'PENDING' }))).toBe('waiting')
    expect(rowCountedAs(row({ ords_status: 'FAILED_RETRYABLE' }))).toBe('held')
  })

  it('keep a row that says "Needs attention" among the held ones', () => {
    expect(rowCountedAs(row({ delivery_group: 'waiting', force_release: approval(true) }))).toBe('held')
    expect(rowCountedAs(row({ delivery_group: 'waiting', force_release: approval(false) }))).toBe('waiting')
  })

  it('ask for a look only at a punch with no name, no CNIC or a wrong clock', () => {
    for (const clock_quality of ['OK', 'UNKNOWN', 'OPERATOR_CORRECTED']) expect(rowNeedsLook(row({ clock_quality })), clock_quality).toBe(false)
    for (const clock_quality of ['DRIFTED', 'INVALID']) expect(rowNeedsLook(row({ clock_quality })), clock_quality).toBe(true)
    expect(rowNeedsLook(row({ display_name: null }))).toBe(true)
    expect(rowNeedsLook(row({ cnic_masked: null }))).toBe(true)
  })
})

describe('the words on a punch', () => {
  it('name the clock as the Clock filter does', () => {
    for (const option of CLOCK_OPTIONS) expect(clockLabel(option.value)).toBe(option.label)
    expect(clockLabel('INVALID')).toBe('Clock wrong')
    expect(clockLabel('SOMETHING_NEW')).toBe('Clock something new')
  })

  it('do not promise that ADD sends a refused or reassigned punch by itself', () => {
    const refused = row({ ords_status: 'QUARANTINED_ORDS_REJECTED', delivery_group: 'problem' })
    expect(canSelectRow(refused)).toBe(true)
    expect(rowHold(refused)).toMatchObject({
      code: 'QUARANTINED_ORDS_REJECTED',
      why: 'Oracle answered that it cannot accept this punch.',
      todo: 'Tell IT; the punch stays saved in ADD.',
    })
    const reused = rowHold(row({ ords_status: 'QUARANTINED_IDENTITY_REUSE', delivery_group: 'not_matched' }))
    expect(reused).toMatchObject({ code: 'QUARANTINED_IDENTITY_REUSE', why: holdWords('QUARANTINED_IDENTITY_REUSE').why })
    expect(reused?.todo).toMatch(/HR/)
    expect(rowHold(row({ ords_status: 'BLOCKED_IDENTITY' }))?.code).toBe('NOT_SENT_YET')
  })

  it('tell what to do with this one punch, not with many', () => {
    const decide = synced('Ayesha Khan')
    decide.direct_ords_identity!.cnic_choice_required = true
    expect(rowHold(decide)?.todo).toBe('Check the name, then press “Send to Oracle” and tick the CNIC if it is right.')
    // Without its own "Send to Oracle" the row keeps the shared words.
    expect(rowHold(row({ ...decide, direct_ords_identity: { ...decide.direct_ords_identity!, eligible: false } }))?.todo)
      .toBe(holdWords('CNIC_CHOICE_REQUIRED').todo)
  })

  it('say whose CNIC it is when the user ID belongs to another name today', () => {
    expect(rowCnicLine(synced('Hamza Qadir'))).toBe("User 1007 · CNIC 35202-1234567-1 on synced user · today's name: Hamza Qadir")
    const plain = 'User 1007 · CNIC 35202-1234567-1 on synced user'
    for (const same of ['Ayesha Khan', 'AYESHA  KHAN', 'ayesha.khan', '', null, undefined]) expect(rowCnicLine(synced(same)), String(same)).toBe(plain)
    // A name read from the machine user list is today's name already.
    expect(rowCnicLine(synced('Hamza Qadir', { display_name: null, person_name: 'Hamza Qadir', person_name_source: 'MACHINE_USER' }))).toBe(plain)
  })

  it('name only the way that works for a person who was removed', () => {
    const { todo } = holdWords('UNKNOWN_USER')
    expect(todo).toMatch(/^Add the person again on the machine itself with the same user ID/)
    expect(todo).not.toMatch(/or on the Users page/)
  })
})
