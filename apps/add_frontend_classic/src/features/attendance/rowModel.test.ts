import { describe, expect, it } from 'vitest'
import type { AttendanceEvent } from '../../types'
import { holdWords } from '../holdReasons'
import { canSelectRow, isHeld, rowCnicLine, rowCnicNotLinked, rowDelivery, rowHold, rowIdentityLink, rowPerson, stoppedAndHeldAgain, usersLink } from './rowModel'

const row = (overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id: 1, event_uid: 'event-one', device_serial: 'SN-1', uid: '7', user_id: '1007', display_name: 'Ayesha Khan',
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', device_event_time: '2026-08-12T08:00:00Z',
  captured_at: '2026-08-12T08:00:01Z', received_at: '2026-08-12T08:00:02Z', source: 'LIVE', status: 'CAPTURED', punch: '0',
  clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING', oracle_confirmed_at: null,
  oracle_confirmation_path: null, identity_resolution_id: null, ...overrides,
})
const hint = (overrides: Partial<NonNullable<AttendanceEvent['direct_ords_identity']>> = {}) => ({
  eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null, ...overrides,
})
const approval = (needs_attention: boolean): NonNullable<AttendanceEvent['force_release']> => ({
  run_id: 'run', administrator: 'admin', approved_at: '2026-08-12T09:00:00Z', reason: 'r', audit_id: 1,
  snapshot_id: null, sync_command_id: null, needs_attention,
})

describe('attendance row rules', () => {
  it('names the person from the newest source the server gives, and falls back for an older server', () => {
    expect(rowPerson(row({ person_name: 'Hamza Qadir', person_name_source: 'MACHINE_USER', display_name: null }))).toEqual({
      name: 'Hamza Qadir', source: 'MACHINE_USER', cnic: '35202-1234567-1',
    })
    expect(rowPerson(row())).toEqual({ name: 'Ayesha Khan', source: 'PUNCH', cnic: '35202-1234567-1' })
    const approved = row({ display_name: null, cnic_masked: null, force_release: { ...approval(false), approved_identity: { display_name: 'Approved Person', cnic_masked: '3520212341231' } } })
    expect(rowPerson(approved)).toEqual({ name: 'Approved Person', source: 'APPROVAL', cnic: '35202-1234123-1' })
    expect(rowPerson(row({ display_name: null, cnic_masked: null }))).toEqual({ name: '', source: null, cnic: '' })
  })

  it('takes the CNIC link from the server and works it out from the older hints otherwise', () => {
    expect(rowIdentityLink(row({ identity_link: 'NOT_LINKED' }))).toBe('NOT_LINKED')
    expect(rowIdentityLink(row())).toBe('SAVED')
    expect(rowIdentityLink(row({ cnic_masked: null, direct_ords_identity: hint() }))).toBe('SYNCED')
    expect(rowIdentityLink(row({ cnic_masked: null, direct_ords_identity: hint({ cnic_source: null }) }))).toBe('NOT_LINKED')
    const synced = row({ cnic_masked: null, user_id: '259', direct_ords_identity: hint({ current_cnic: '3520212345671' }) })
    expect(rowCnicLine(synced)).toBe('User 259 · CNIC 35202-1234567-1 on synced user')
    expect(rowCnicLine(row({ cnic_masked: null, user_id: '259', direct_ords_identity: hint() }))).toBe('User 259 · CNIC on synced user')
    expect(rowCnicLine(row({ cnic_masked: null, user_id: '259', identity_link: 'NOT_LINKED' }))).toBe('User 259 · CNIC not linked to punch')
    // The server's own flag decides the badge; without it the link does.
    const none = { name: '', source: null, cnic: '' }
    expect(rowCnicNotLinked(row({ cnic_masked: null, cnic_not_linked: false, identity_link: 'NOT_LINKED' }), none)).toBe(false)
    expect(rowCnicNotLinked(row({ cnic_masked: null, identity_link: 'NOT_LINKED' }), none)).toBe(true)
    expect(rowCnicNotLinked(row({ cnic_masked: null, identity_link: 'SYNCED' }), none)).toBe(false)
    expect(rowCnicNotLinked(row({ cnic_masked: null, direct_ords_identity: hint({ cnic_source: null }) }), none)).toBe(true)
  })

  it('lets a punch be ticked when it can still be sent, and again after its approval stopped', () => {
    expect(canSelectRow(row())).toBe(true)
    expect(canSelectRow(row({ cnic_masked: null }))).toBe(false)
    expect(canSelectRow(row({ direct_ords_identity: hint({ eligible: false, exclusion: 'CNIC_MISSING' }) }))).toBe(false)
    expect(canSelectRow(row({ ords_status: 'ACKED' }))).toBe(false)
    expect(canSelectRow(row({ oracle_confirmed_at: '2026-08-12T09:00:00Z' }))).toBe(false)
    expect(canSelectRow(row({ ords_status: 'IN_FLIGHT' }))).toBe(false)
    // An approval that is still working owns the punch; one that stopped, with the punch held again, does not.
    expect(canSelectRow(row({ ords_status: 'BLOCKED_IDENTITY', force_release: approval(false) }))).toBe(false)
    expect(canSelectRow(row({ ords_status: 'PENDING', force_release: approval(true) }))).toBe(false)
    const again = row({ ords_status: 'BLOCKED_IDENTITY', force_release: approval(true), direct_ords_identity: hint() })
    expect(stoppedAndHeldAgain(again)).toBe(true)
    expect(canSelectRow(again)).toBe(true)
    expect(canSelectRow({ ...again, ords_status: 'WAITING_FOR_SNAPSHOT' })).toBe(true)
    expect(canSelectRow({ ...again, direct_ords_identity: hint({ eligible: false, exclusion: 'CNIC_CONFLICT' }) })).toBe(false)
  })

  it('explains a held punch by the automatic release\'s reason, then the send check\'s, then the CNIC decision', () => {
    const heldRow = (overrides: Partial<AttendanceEvent>) => row({ ords_status: 'BLOCKED_IDENTITY', cnic_masked: null, ...overrides })
    const skipped = heldRow({
      auto_release: { status: 'SKIPPED', code: 'SOURCE_CHANGED' }, direct_ords_identity: hint({ exclusion: 'CNIC_MISSING', cnic_choice_required: true }),
    })
    expect(rowHold(skipped)?.code).toBe('SOURCE_CHANGED')
    expect(rowHold(skipped)?.why).toBe(holdWords('SOURCE_CHANGED').why)
    const excluded = heldRow({ direct_ords_identity: hint({ eligible: false, exclusion: 'UNKNOWN_USER', cnic_choice_required: true }) })
    expect(rowHold(excluded)?.code).toBe('UNKNOWN_USER')
    expect(rowHold(excluded)?.words.group).toBe('FIX')
    const decide = heldRow({ direct_ords_identity: hint({ cnic_choice_required: true, punch_time_cnic: 'NONE' }) })
    expect(rowHold(decide)).toMatchObject({ code: 'CNIC_CHOICE_REQUIRED', why: holdWords('CNIC_CHOICE_REQUIRED').why, todo: 'Check the name, then press “Send to Oracle” and tick the CNIC if it is right.' })
    // When ADD does have a record and the CNIC changed, the line says that instead of "no record".
    const changed = heldRow({ direct_ords_identity: hint({ cnic_choice_required: true, punch_time_cnic: 'CHANGED_NEAR_PUNCH' }) })
    expect(rowHold(changed)?.code).toBe('CNIC_CHOICE_REQUIRED')
    expect(rowHold(changed)?.why).toMatch(/changed near the time of this punch/)
    // Only an HR-confirmed send is open: the line says to ask HR, not to check the name.
    const askHr = heldRow({ direct_ords_identity: hint({ cnic_choice_required: true, hr_confirmation_required: true }) })
    expect(rowHold(askHr)).toMatchObject({ code: 'CNIC_CONFLICT', why: holdWords('CNIC_CONFLICT').why, todo: 'Ask HR who punched. If it was today’s person, press “Send to Oracle” and tick “HR confirmed”.' })
    expect(rowHold(askHr)?.todo).toMatch(/HR confirmed/)
    // The send check still refuses the conflict (that release is switched off, or an older ADD):
    // the line never tells anyone to tick "HR confirmed", whoever named the reason first.
    const refused = hint({ eligible: false, exclusion: 'CNIC_CONFLICT' })
    const notHere = holdWords('CNIC_CONFLICT', { hrRelease: false })
    expect(rowHold(heldRow({ direct_ords_identity: refused }))).toMatchObject({ code: 'CNIC_CONFLICT', todo: notHere.todo })
    expect(rowHold(heldRow({ auto_release: { status: 'SKIPPED', code: 'CNIC_CONFLICT', group: 'HR' }, direct_ords_identity: refused }))?.todo).toBe(notHere.todo)
    expect(notHere.todo).not.toMatch(/HR confirmed/)
    // A reason no dictionary knows still gets words.
    expect(rowHold(heldRow({ auto_release: { status: 'NEEDS_REVIEW', code: 'SOMETHING_NEW' } }))?.words.group).toBe('TECH')
  })

  it('has no hold line for a punch that is not held, or is already sent', () => {
    expect(rowHold(row({ direct_ords_identity: hint({ cnic_choice_required: true }) }))).toBeNull()
    expect(isHeld(row({ ords_status: 'QUARANTINED_INVALID_DEVICE_TIME' }))).toBe(true)
    expect(isHeld(row({ ords_status: 'BLOCKED_IDENTITY', oracle_confirmed_at: '2026-08-12T09:00:00Z' }))).toBe(false)
    expect(rowHold(row({ ords_status: 'ACKED', direct_ords_identity: hint({ eligible: false, exclusion: 'ALREADY_CONFIRMED' }) }))).toBeNull()
    expect(rowHold(row({ ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: hint({ eligible: false, exclusion: 'ALREADY_CONFIRMED' }) }))).toBeNull()
  })

  it('gives a held punch with no reason on record a line too: never a held row without a why and a what-to-do', () => {
    // Nothing stands in its way (the CNIC on the machine user matches ADD's records): it only has not been sent yet.
    const waiting = rowHold(row({ ords_status: 'BLOCKED_IDENTITY', cnic_masked: null, direct_ords_identity: hint() }))
    expect(waiting).toMatchObject({ code: 'NOT_SENT_YET' })
    expect(waiting?.words.group).toBe('WAIT')
    expect(waiting?.why).toMatch(/has not sent this punch yet/)
    expect(waiting?.todo).toMatch(/tick it and send/)
    // ADD sends it by itself only while the automatic release is on: the line never promises more.
    expect(waiting?.todo).toMatch(/^Nothing while the automatic release is on/)
    // The same for a held punch with a CNIC saved with it, from a server that sends no send hint.
    expect(rowHold(row({ ords_status: 'WAITING_FOR_SNAPSHOT' }))?.code).toBe('NOT_SENT_YET')
    // It cannot be ticked and nothing says why: the technical-check words, not silence.
    const unknown = rowHold(row({ ords_status: 'BLOCKED_IDENTITY', cnic_masked: null }))
    expect(unknown).toMatchObject({ why: holdWords(null).why, todo: holdWords(null).todo })
    expect(unknown?.words.group).toBe('TECH')
    // A punch set aside is explained by its status.
    const aside = rowHold(row({ ords_status: 'QUARANTINED_INVALID_DEVICE_TIME', cnic_masked: null }))
    expect(aside).toMatchObject({ code: 'QUARANTINED_INVALID_DEVICE_TIME', why: holdWords('QUARANTINED_INVALID_DEVICE_TIME').why })
  })

  it('puts a row in the Status filter\'s own group and words when the server says which', () => {
    expect(rowDelivery(row({ ords_status: 'BLOCKED_IDENTITY', delivery_group: 'not_matched' }))).toEqual({ group: 'not_matched', label: 'Held' })
    expect(rowDelivery(row({ ords_status: 'ACKED', delivery_group: 'sent' }))?.label).toBe('Sent to Oracle')
    // An older server does not say: the row falls back to the delivery code.
    expect(rowDelivery(row({ ords_status: 'ACKED' }))).toBeNull()
    expect(rowDelivery(row({ ords_status: 'ACKED', delivery_group: 'something_new' }))).toBeNull()
  })

  it('links to one person on one machine in Users, with nothing but the two ids', () => {
    expect(usersLink('connector one/2', '04048')).toBe('/users/connector%20one%2F2?user_id=04048')
  })
})
