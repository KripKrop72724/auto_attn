import { describe, expect, it } from 'vitest'
import groupsFixture from './deliveryGroups.fixture.json'
import { findPlainWordProblems } from '../../words/glossary'
import {
  arrivalWords, checkinKind, clockWords, cnicLabel, cnicOnMachine, explainReleaseLock, GROUP_CHIP, GROUP_ORDER, HR_TODO_NO_TICK, hrGroupTodo, knownDeliveryCodes, nameFromMachine,
  NAME_FROM_MACHINE, neverSentSentence, NOTES, personName, PHONE_STATUS_WORDS, plainError, plainReason, rowCnic, rowGroup, rowTime, SKIP_GROUP_ORDER, SKIP_GROUP_WORDS,
  SKIP_WORDS, skipGroup, skipWords, statusNote, WHY_FILTERS, whyFilterLabel,
} from './attendanceWords'
import type { AttendanceRow } from './types'

const row = (overrides: Partial<AttendanceRow> = {}): AttendanceRow => ({
  id: 1, event_uid: 'e', device_serial: 'S1', uid: '7', user_id: '1007', display_name: 'Ayesha Khan', cnic_masked: '35202-1234567-1',
  device_event_time: '2026-11-06T03:02:00Z', captured_at: '2026-11-06T03:02:01Z', received_at: '2026-11-06T03:02:02Z',
  source: 'LIVE', status: '0', punch: '0', clock_quality: 'OK', clock_drift_seconds: 0, ords_status: 'PENDING',
  oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null, ...overrides,
})

const plain = (text: string) => expect(findPlainWordProblems(text), text).toEqual([])

describe('attendance words', () => {
  it('maps every stored status to the same group as the server (shared fixture)', () => {
    for (const item of groupsFixture.rows as Array<{ ords_status: string | null; delivery_group: string }>) {
      expect(rowGroup({ ords_status: item.ords_status ?? '', delivery_group: null }), String(item.ords_status)).toBe(item.delivery_group)
    }
    expect(rowGroup({ ords_status: 'SOMETHING_NEW', delivery_group: null })).toBe('problem')
    // The server's own group wins when it is sent.
    expect(rowGroup({ ords_status: 'PENDING', delivery_group: 'sent' })).toBe('sent')
    expect(GROUP_ORDER).toEqual(groupsFixture.groups)
  })

  it('gives every status, arrival, clock and phone state plain words', () => {
    for (const code of [...knownDeliveryCodes(), 'UNKNOWN_CODE']) {
      const value = row({ ords_status: code, delivery_group: null })
      plain(GROUP_CHIP[rowGroup(value)].label)
      plain(statusNote(value, true))
      plain(statusNote(value, false))
      const never = neverSentSentence(value)
      if (never) plain(never)
    }
    for (const exclusion of ['CNIC_CONFLICT', 'IDENTITY_CONFLICT_UNRESOLVED', 'CLOCK_INVALID', 'TIME_IMPOSSIBLE', 'INVALID_EVENT_UID', 'CNIC_MISSING'] as const) {
      plain(statusNote(row({ ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: { eligible: false, cnic_source: null, exclusion } })))
    }
    for (const source of ['LIVE', 'LIVE_POLL', 'DUMP_RECONNECT', 'DUMP_STARTUP', 'FULL_HISTORY', 'CURRENT_RECONCILE', 'RECONCILE_15M', 'OTHER']) plain(arrivalWords(source))
    for (const quality of ['OK', 'DRIFTED', 'UNKNOWN', 'INVALID', 'OPERATOR_CORRECTED', '']) plain(clockWords(quality, 125))
    Object.values(PHONE_STATUS_WORDS).forEach(plain)
    Object.values(SKIP_WORDS).forEach(plain)
    Object.values(NOTES).forEach(plain)
    plain(NAME_FROM_MACHINE)
    for (const code of ['TARGET_CNIC_MISSING', 'CLOCK_NOT_OK', 'SOURCE_RECERTIFICATION_REQUIRED', 'NEW_CODE']) plain(explainReleaseLock(code))
    expect(explainReleaseLock('NEW_CODE')).toBe("Can't be sent (see code)")
  })

  it('writes the status notes from the plan', () => {
    const now = Date.parse('2026-11-06T05:00:00Z')
    expect(statusNote(row({ ords_status: 'ACKED', oracle_confirmed_at: '2026-11-06T03:03:00Z' }), true, now)).toBe('Sent 8:03 am')
    expect(statusNote(row({ ords_status: 'IN_FLIGHT' }))).toBe('Sending now')
    expect(statusNote(row({ ords_status: 'FAILED_RETRYABLE' }))).toBe('Trying again')
    expect(statusNote(row({ ords_status: 'ACKED_FIRMWARE' }))).toBe('Checking with the HR system')
    expect(statusNote(row({ ords_status: 'PENDING' }))).toBe('Will be sent automatically')
    const synced = row({ display_name: null, cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', direct_ords_identity: { eligible: true, cnic_source: 'SYNCED_USER', exclusion: null } })
    expect(statusNote(synced, true)).toBe('Not matched · CNIC found on the machine, sending by itself')
    expect(statusNote(synced, false)).toBe('Not matched · CNIC found on the machine, press Send')
    expect(statusNote(row({ ords_status: 'QUARANTINED_INVALID_DEVICE_TIME' }))).toBe('Wrong time on the machine · not sent until the time is fixed')
    expect(statusNote(row({ ords_status: 'QUARANTINED_ORDS_REJECTED' }))).toBe('The HR system refused it')
    expect(statusNote(row({ ords_status: 'BLOCKED_IDENTITY', device_serial: null }))).toBe('Machine not confirmed')
  })

  // The server's table (contract 3.4, zk_add/attendance_hold_reasons.py): every code is in exactly one group.
  const GROUPS: Record<string, string[]> = {
    DECIDE: ['CNIC_CHOICE_REQUIRED', 'PUNCH_TIME_CNIC_HELD_BY_OTHER'],
    HR: ['CNIC_CONFLICT'],
    FIX: ['IDENTITY_CONFLICT_UNRESOLVED', 'CNIC_MISSING', 'UNKNOWN_USER'],
    WAIT: ['SOURCE_CHANGED', 'CNIC_CHOICE_STALE', 'AUTO_RELEASE_PENDING', 'ALREADY_DELIVERING', 'TERMINAL_NEWEST_RECORD_UNCONFIRMED', 'PUNCH_TIME_CNIC_DIFFERS'],
    NEVER: ['CLOCK_INVALID', 'TIME_IMPOSSIBLE', 'INVALID_EVENT_UID'],
    DONE: ['SUPERSEDED', 'AUTO_RELEASED', 'ALREADY_CONFIRMED'],
    TECH: ['PREVIOUS_POST_UNCERTAIN', 'PUNCH_TIME_RECORDS_TOO_MANY', 'PUNCH_TIME_CNIC_UNREADABLE', 'PUNCH_TIME_NAME_MISSING', 'SOURCE_MISSING', 'CHECK_FAILED', 'STILL_WAITING'],
  }

  it('gives every code its own plain words and the same group as the server', () => {
    for (const [group, codes] of Object.entries(GROUPS)) {
      for (const code of codes) {
        expect(skipGroup(code), code).toBe(group)
        // Its own words, not the catch-all.
        expect(SKIP_WORDS[code], code).toBeTruthy()
        expect(skipWords(code)).not.toBe('not sent for safety')
        plain(`12 check-ins ${skipWords(code)}`)
      }
    }
    // The server's own group wins, in any letter case; one it does not know yet needs a check by IT.
    expect(skipGroup('CNIC_CONFLICT', 'DECIDE')).toBe('DECIDE')
    expect(skipGroup('SOMETHING_NEW', 'wait')).toBe('WAIT')
    expect(skipGroup('SOMETHING_NEW', 'LATER')).toBe('TECH')
    expect(skipGroup('SOMETHING_NEW')).toBe('TECH')
    expect(skipGroup(null)).toBe('TECH')
    expect(skipWords('SOMETHING_NEW')).toBe('not sent for safety')
    plain(`1 check-in ${skipWords('UNKNOWN')}`)
    // The check itself stopped on an error: nothing was "not sent for safety", and the task's own list says the same.
    expect(skipWords('CHECK_FAILED')).toBe("the check couldn't be finished")
    const failed = plainReason('direct', 'CHECK_FAILED')
    expect(failed.unknown).toBe(false)
    expect(failed.sentence).toMatch(/couldn't finish checking this one\. It stays saved and is tried again/)
    plain(failed.sentence)
    // A cause that normally clears by itself and did not, after several checks: a check by IT, said honestly.
    expect(skipWords('STILL_WAITING')).toBe('still waiting after several checks')
    const waiting = plainReason('direct', 'STILL_WAITING')
    expect(waiting.unknown).toBe(false)
    expect(waiting.sentence).toMatch(/several times .* still waiting .* tell IT if it stays here\.$/)
    plain(waiting.sentence)
  })

  it('never says a check-in with someone else on the Employee ID is never sent by hand', () => {
    // Left unticked in the HR section it is saved under this code: ticking "HR confirmed" is how it is sent.
    const conflict = plainReason('direct', 'CNIC_CONFLICT').sentence
    expect(conflict).toBe('Another CNIC or person used this Employee ID around that time. It is not sent by itself; ask HR who checked in. It stays saved.')
    expect(conflict).not.toMatch(/never sent/)
    plain(conflict)
  })

  it('says for every group why it was not sent and what to do, in plain words', () => {
    expect(SKIP_GROUP_ORDER).toEqual(['DECIDE', 'HR', 'FIX', 'TECH', 'NEVER', 'WAIT'])
    expect(Object.keys(SKIP_GROUP_WORDS).sort()).toEqual(Object.keys(GROUPS).sort())
    for (const words of Object.values(SKIP_GROUP_WORDS)) {
      for (const text of [words.title, words.why, words.todo, words.note]) plain(text)
      // A title is a label; why and what to do are sentences.
      expect(words.title).not.toMatch(/\.$/)
      expect(words.why).toMatch(/\.$/)
      expect(words.todo).toMatch(/\.$/)
    }
    expect(SKIP_GROUP_WORDS.DECIDE.todo).toMatch(/select all and send/)
    expect(SKIP_GROUP_WORDS.HR.todo).toMatch(/^Ask HR who checked in\./)
    // Where the server offers the HR tick: tick where a check-in can be chosen, else IT gets the answer.
    expect(SKIP_GROUP_WORDS.HR.todo).toMatch(/where a check-in can be chosen, tick that HR confirmed it and send it by hand; where it can't, give HR's answer to IT\./)
    expect(hrGroupTodo(true)).toBe(SKIP_GROUP_WORDS.HR.todo)
    // The tick switched off, or an older server without it: it says plainly they can't be sent, and nothing tells the admin to tick or send.
    expect(hrGroupTodo(false)).toBe(HR_TODO_NO_TICK)
    expect(HR_TODO_NO_TICK).toBe("These check-ins can't be sent from the dashboard. Ask HR who checked in and give HR's answer to IT.")
    expect(HR_TODO_NO_TICK).not.toMatch(/tick|send them|send it/)
    plain(HR_TODO_NO_TICK)
    expect(SKIP_GROUP_WORDS.FIX.todo).toMatch(/People page/)
    // The list filter offers every group a person can look at, and the stopped ones.
    expect(WHY_FILTERS).toEqual(['decide', 'hr', 'fix', 'tech', 'never', 'wait', 'review'])
    for (const value of WHY_FILTERS) plain(whyFilterLabel(value))
    expect(whyFilterLabel('hr')).toBe('Ask HR who checked in')
    expect(whyFilterLabel('review')).toBe('Automatic sending stopped')
  })

  it('writes the same note for a named and an unnamed check-in whose CNIC is on the machine', () => {
    const hint = { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null }
    // The server says the CNIC is on the machine (`identity_link`): the saved name does not matter.
    const named = row({ display_name: 'Zain Qadir-611017654321', cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', identity_link: 'SYNCED', direct_ords_identity: hint })
    const unnamed = row({ display_name: null, cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', identity_link: 'SYNCED', direct_ords_identity: hint })
    for (const value of [named, unnamed]) {
      expect(cnicOnMachine(value)).toBe(true)
      expect(statusNote(value, true)).toBe(NOTES.machineMatchAuto)
      expect(statusNote(value, false)).toBe(NOTES.machineMatchPress)
      expect(statusNote(value, null)).toBe(NOTES.machineMatchAuto)
    }
    // An older server sends no link answer and never sends a named check-in by itself: no such promise there.
    const oldNamed = { ...named, identity_link: undefined }
    const oldUnnamed = { ...unnamed, identity_link: undefined }
    expect(cnicOnMachine(oldNamed)).toBe(false)
    expect(statusNote(oldNamed, true)).toBe("Waiting for the person's details")
    expect(statusNote(oldNamed, false)).toBe("Waiting for the person's details")
    expect(cnicOnMachine(oldUnnamed)).toBe(true)
    expect(statusNote(oldUnnamed, true)).toBe(NOTES.machineMatchAuto)
    expect(statusNote(oldUnnamed, false)).toBe(NOTES.machineMatchPress)
    // The server's link answer wins over the older hint, both ways.
    expect(statusNote({ ...named, identity_link: 'SYNCED', direct_ords_identity: { ...hint, cnic_source: null } })).toBe(NOTES.machineMatchAuto)
    expect(statusNote({ ...named, identity_link: 'SAVED' })).toBe("Waiting for the person's details")
    expect(statusNote({ ...named, identity_link: 'NOT_LINKED', cnic_not_linked: true, direct_ords_identity: { eligible: false, cnic_source: null, exclusion: 'CNIC_MISSING' } })).toBe(NOTES.noCnic)
    // A check-in set aside because the Employee ID changed hands is never "sending by itself".
    expect(statusNote({ ...unnamed, ords_status: 'QUARANTINED_IDENTITY_REUSE' })).toBe('Someone else used this Employee ID then')
  })

  it('says what automatic sending last decided, before promising to send by itself', () => {
    const hint = { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null }
    const left = (auto_release: AttendanceRow['auto_release'], extra: Partial<AttendanceRow> = {}) =>
      statusNote(row({ cnic_masked: null, ords_status: 'BLOCKED_IDENTITY', identity_link: 'SYNCED', direct_ords_identity: hint, auto_release, ...extra }))
    const at = '2026-11-06T03:00:00Z'
    expect(left({ status: 'SKIPPED', code: 'CNIC_CHOICE_REQUIRED', group: 'DECIDE', at })).toBe(SKIP_GROUP_WORDS.DECIDE.note)
    expect(left({ status: 'SKIPPED', code: 'IDENTITY_CONFLICT_UNRESOLVED', group: 'FIX', at })).toBe(SKIP_GROUP_WORDS.FIX.note)
    expect(left({ status: 'SKIPPED', code: 'SOURCE_MISSING', group: 'TECH', at })).toBe(SKIP_GROUP_WORDS.TECH.note)
    expect(left({ status: 'SKIPPED', code: 'SOURCE_CHANGED', group: 'WAIT', at })).toBe(SKIP_GROUP_WORDS.WAIT.note)
    // No group from the server: the code's own group is used.
    expect(left({ status: 'SKIPPED', code: 'CNIC_CONFLICT' })).toBe(NOTES.askHr)
    expect(left({ status: 'NEEDS_REVIEW', code: 'BLOCKED_IDENTITY', group: 'TECH', at })).toBe(NOTES.autoStopped)
    // Handled another way, or never tried: the usual note.
    expect(left({ status: 'SKIPPED', code: 'AUTO_RELEASED', group: 'DONE', at })).toBe(NOTES.machineMatchAuto)
    expect(left(null)).toBe(NOTES.machineMatchAuto)
    // A more exact note still comes first.
    expect(left({ status: 'SKIPPED', code: 'CNIC_CHOICE_REQUIRED', group: 'DECIDE', at }, { direct_ords_identity: { ...hint, punch_time_cnic: 'DIFFERS' } })).toBe(NOTES.cnicChanged)
    // The server lets an admin send it once HR confirmed who checked in.
    expect(left(null, { direct_ords_identity: { ...hint, hr_confirmation_required: true, cnic_choice_required: true } })).toBe(NOTES.askHr)
    // An older server refuses the same check-in outright.
    expect(left(null, { direct_ords_identity: { eligible: false, cnic_source: 'SYNCED_USER', exclusion: 'CNIC_CONFLICT' } })).toBe(NOTES.someoneElse)
  })

  it("shows the server's name for a check-in, and knows when it is not the saved one", () => {
    expect(personName(row())).toBe('Ayesha Khan')
    expect(personName(row({ display_name: null }))).toBe('Name not known')
    const machine = row({ display_name: null, person_name: 'Hina Baig', person_name_source: 'MACHINE_USER' })
    expect(personName(machine)).toBe('Hina Baig')
    expect(nameFromMachine(machine)).toBe(true)
    expect(nameFromMachine(row({ person_name: 'Ayesha Khan', person_name_source: 'PUNCH' }))).toBe(false)
    expect(nameFromMachine(row({ display_name: null, person_name: null, person_name_source: 'MACHINE_USER' }))).toBe(false)
    // An older server sends no name of its own: the saved or approved one is used, as before.
    const approval = { run_id: 'r', administrator: 'a', approved_at: '2026-11-06T03:03:00Z', reason: 'x', audit_id: 1, snapshot_id: null, sync_command_id: null }
    expect(personName(row({ display_name: null, force_release: { ...approval, approved_identity: { display_name: 'Approved Employee', cnic_masked: null } } }))).toBe('Approved Employee')
  })

  it('picks the CNIC to show: saved with the check-in, approved by an admin, else the one on the machine', () => {
    expect(rowCnic(row())).toEqual({ cnic: '35202-1234567-1', saved: true })
    // 13 plain digits are shown with dashes; stars from an older server are left as they came.
    expect(rowCnic(row({ cnic_masked: '3520212345671' }))?.cnic).toBe('35202-1234567-1')
    expect(rowCnic(row({ cnic_masked: '*****-****567-1' }))?.cnic).toBe('*****-****567-1')
    const approval = { run_id: 'r', administrator: 'a', approved_at: '2026-11-06T03:03:00Z', reason: 'x', audit_id: 1, snapshot_id: null, sync_command_id: null }
    expect(rowCnic(row({ cnic_masked: null, force_release: { ...approval, approved_identity: { display_name: 'Ayesha Khan', cnic_masked: '35202-1234123-1' } } })))
      .toEqual({ cnic: '35202-1234123-1', saved: true })
    const hint = { eligible: true, cnic_source: 'SYNCED_USER' as const, exclusion: null }
    expect(rowCnic(row({ cnic_masked: null, direct_ords_identity: { ...hint, current_cnic: '61101-7654321-9' } })))
      .toEqual({ cnic: '61101-7654321-9', saved: false })
    // The CNIC saved with the check-in wins over today's.
    expect(rowCnic(row({ direct_ords_identity: { ...hint, cnic_source: 'SAVED_PUNCH', current_cnic: '61101-7654321-9' } })))
      .toEqual({ cnic: '35202-1234567-1', saved: true })
    // An older server sends no current CNIC: nothing to show, nothing invented.
    expect(rowCnic(row({ cnic_masked: null, direct_ords_identity: hint }))).toBeNull()
    expect(rowCnic(row({ cnic_masked: null, direct_ords_identity: { ...hint, current_cnic: null } }))).toBeNull()
    expect(cnicLabel(true)).toBe('CNIC')
    expect(cnicLabel(false)).toBe('CNIC on the machine')
    plain(`Employee ID 1007 · ${cnicLabel(false)} 61101-7654321-9 (not saved with this check-in)`)
  })

  it('writes times and kinds the way people read them', () => {
    const now = Date.parse('2026-11-06T05:00:00Z')
    expect(rowTime('2026-11-06T03:02:00Z', now)).toBe('8:02 am')
    expect(rowTime('2026-11-05T12:12:00Z', now)).toBe('Yesterday, 5:12 pm')
    expect(rowTime('2026-11-03T03:00:00Z', now)).toBe('Tue 3 Nov, 8:00 am')
    expect(checkinKind('0')).toBe('Check-in')
    expect(checkinKind('1')).toBe('Check-out')
    expect(checkinKind('4')).toBe('Other type (4)')
    expect(checkinKind(null)).toBe('Type not recorded')
    expect(clockWords('DRIFTED', 125)).toBe('Machine time was off by 2 min')
  })

  it('never shows a raw error', () => {
    expect(plainError({ status: 503 })).toBe("The server didn't answer. Try again in a minute.")
    expect(plainError({ status: 409, code: 'ADD_BUSY' })).toBe('Busy · trying again…')
    expect(plainError(new Error('ApiError: boom'))).toBe("Couldn't do this. Try again.")
  })
})
