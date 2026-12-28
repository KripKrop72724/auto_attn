import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api'
import type { AttendanceEvent, DirectOrdsPreviewRow } from '../types'
import {
  chunkIds,
  DIRECT_SEND_CHUNK,
  DirectOrdsSend,
  directSendDecisions,
  directSendParts,
  evidenceText,
  hrEvidence,
  isAddBusy,
  recommendedChoices,
  sendWithBusyRetry,
  tickAll,
  tickState,
} from './DirectOrdsSend'

const ROOT = '/api/v2/attendance-direct-ords'
const TODAY = '35202-5550001-1'
const OLD = '35202-5550002-3'
const OTHER = '35202-5550003-5'

// One preview row as ADD answers it. Names and CNICs here are invented.
const check = (overrides: Partial<DirectOrdsPreviewRow> = {}): DirectOrdsPreviewRow => ({
  event_id: 0, zkt_device_id: 1, device_serial: 'TEST-3FL', user_id: '1', display_name: 'Sana Tariq',
  device_event_time: '2026-10-09T04:00:00Z', exclusion: null, exclusion_reason: null, cnic_source: null,
  punch_time_cnic: null, punch_time_cnic_masked: null, punch_time_display_name: null, other_cnics_masked: [],
  evidence_signals: [], current_cnic_masked: TODAY, uid_matches_current: true,
  identity_conflict_code: null, punch_time_cnic_held_by_other: false, cnic_choice_required: false,
  cnic_choices: [], default_cnic_choice: null, decision_kind: null, decision_group: null,
  auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED',
  replaces_stopped_approval: false, evidence_digest: 'e'.repeat(64), ...overrides,
})
const digest = (id: number) => id.toString(16).padStart(64, '0')
/** Punches with no record at punch time: one "Confirm today's CNIC" group per person. */
const noRecord = (id: number, user: string, name: string, group = `today|${user}`) => check({
  event_id: id, user_id: user, display_name: name, punch_time_cnic: 'NONE', record_position: 'NO_RECORDS',
  cnic_choice_required: true, cnic_choices: ['CURRENT'], decision_kind: 'CONFIRM_TODAY', decision_group: group,
  evidence_digest: digest(id),
})
/** Punches whose records name another CNIC: a "CNIC changed" group, recommended unless another user holds the old CNIC. */
const changed = (id: number, user: string, name: string, recommended = true) => check({
  event_id: id, user_id: user, display_name: name, punch_time_cnic: 'DIFFERS', punch_time_cnic_masked: OLD,
  punch_time_cnic_held_by_other: !recommended, cnic_choice_required: true, cnic_choices: ['PUNCH_TIME', 'CURRENT'],
  default_cnic_choice: recommended ? 'PUNCH_TIME' : null, decision_kind: 'CHOOSE_CNIC', decision_group: `choose|${user}`,
  evidence_digest: digest(id),
})
/** A punch whose records show another person or CNIC: only sent when HR confirmed today's person made it. */
const hrPunch = (id: number, user: string, name: string, overrides: Partial<DirectOrdsPreviewRow> = {}) => check({
  event_id: id, user_id: user, display_name: name, punch_time_cnic: 'CONFLICT', other_cnics_masked: [OTHER],
  evidence_signals: ['PREVIOUS_HOLDER_DELETED'], cnic_choice_required: true, cnic_choices: ['HR_CONFIRMED_CURRENT'],
  decision_kind: 'CONFIRM_HR', decision_group: `row|${id}`, hr_confirmation_required: true, evidence_digest: digest(id),
  ...overrides,
})

describe('decisions before a send', () => {
  it('ticks every "Confirm today\'s CNIC" group with one select all, and unticks them again', () => {
    const rows = [noRecord(1, '101', 'Sana Tariq'), noRecord(2, '101', 'Sana Tariq'), noRecord(3, '102', 'Imran Yousaf'), noRecord(4, '103', 'Nadia Farooq', 'row|4')]
    const none = directSendDecisions(rows, {}, {}, false)
    expect(none.confirm.map((group) => group.rows.length)).toEqual([2, 1, 1])
    expect(tickState(none.confirm, {})).toBe('none')
    expect(none.sendIds).toEqual([])
    expect(none.skippedReasons).toEqual([{ text: "Today's CNIC not ticked", count: 4 }])

    const all = tickAll(none.confirm, 'CONFIRM_TODAY', true)
    expect(tickState(none.confirm, all)).toBe('all')
    const sent = directSendDecisions(rows, {}, all, false)
    expect(sent.cnicChoices).toEqual([1, 2, 3, 4].map((id) => ({ event_id: id, choice: 'CURRENT', evidence_digest: digest(id), held_by_other_confirmed: false })))
    expect(sent.sendIds).toEqual([1, 2, 3, 4])
    expect(sent.skipped).toBe(0)

    expect(tickState(none.confirm, { ...all, 'today|102': false })).toBe('some')
    const off = tickAll(none.confirm, 'CONFIRM_TODAY', false)
    expect(tickState(none.confirm, off)).toBe('none')
    expect(directSendDecisions(rows, {}, off, false).cnicChoices).toEqual([])
  })

  it('uses the recommended CNIC for every group that has one and leaves the others to a person', () => {
    const rows = [changed(1, '201', 'Sana Tariq'), changed(2, '201', 'Sana Tariq'), changed(3, '202', 'Imran Yousaf'), changed(4, '203', 'Nadia Farooq', false)]
    const start = directSendDecisions(rows, {}, {}, false)
    // The recommendation is already the starting choice; the group without one is not decided.
    expect(start.cnicChoices.map((item) => [item.event_id, item.choice])).toEqual([[1, 'PUNCH_TIME'], [2, 'PUNCH_TIME'], [3, 'PUNCH_TIME']])
    expect(start.skippedReasons).toEqual([{ text: 'No CNIC chosen', count: 1 }])

    // The operator changed two groups by hand, then asks for the recommendation everywhere.
    const byHand = { 'choose|201': 'CURRENT', 'choose|202': 'CURRENT' } as const
    expect(directSendDecisions(rows, byHand, {}, false).cnicChoices.map((item) => item.choice)).toEqual(['CURRENT', 'CURRENT', 'CURRENT'])
    const recommended = recommendedChoices(start.choose, byHand)
    expect(recommended).toEqual({ 'choose|201': 'PUNCH_TIME', 'choose|202': 'PUNCH_TIME' })
    const after = directSendDecisions(rows, recommended, {}, false)
    expect(after.cnicChoices.map((item) => item.choice)).toEqual(['PUNCH_TIME', 'PUNCH_TIME', 'PUNCH_TIME'])
    expect(after.chosen(after.choose[2])).toBeNull()
    expect(after.skips.get(4)).toBe('No CNIC chosen')

    // A choice a person made where ADD recommends nothing is kept.
    expect(recommendedChoices(start.choose, { 'choose|203': 'CURRENT' })).toEqual({
      'choose|201': 'PUNCH_TIME', 'choose|202': 'PUNCH_TIME', 'choose|203': 'CURRENT',
    })
    const explicit = directSendDecisions(rows, { 'choose|203': 'PUNCH_TIME' }, {}, false)
    expect(explicit.cnicChoices.find((item) => item.event_id === 4)).toEqual({ event_id: 4, choice: 'PUNCH_TIME', evidence_digest: digest(4), held_by_other_confirmed: true })
  })

  it('never ticks a punch HR must confirm through the general select all', () => {
    // Both HR punches carry the same server group: each is still its own decision.
    const rows = [
      noRecord(1, '101', 'Sana Tariq'), noRecord(2, '102', 'Imran Yousaf'),
      hrPunch(3, '301', 'Nadia Farooq', { decision_group: 'shared' }), hrPunch(4, '301', 'Nadia Farooq', { decision_group: 'shared' }),
    ]
    const start = directSendDecisions(rows, {}, {}, false)
    expect(start.confirm.map((group) => group.key)).toEqual(['today|101', 'today|102'])
    expect(start.hr.map((group) => [group.key, group.kind, group.rows.length])).toEqual([['hr|3', 'CONFIRM_HR', 1], ['hr|4', 'CONFIRM_HR', 1]])
    expect(start.skippedReasons).toEqual([{ text: "Today's CNIC not ticked", count: 2 }, { text: 'HR confirmation not ticked', count: 2 }])

    // Select all names its section, so even handed every group it ticks only its own.
    const general = tickAll([...start.confirm, ...start.hr], 'CONFIRM_TODAY', true)
    expect(Object.keys(general)).toEqual(['today|101', 'today|102'])
    let result = directSendDecisions(rows, {}, general, false)
    expect(result.cnicChoices.map((item) => [item.event_id, item.choice])).toEqual([[1, 'CURRENT'], [2, 'CURRENT']])
    // Not even a tick map that names the HR punches reaches them.
    result = directSendDecisions(rows, {}, { ...general, 'hr|3': true, 'hr|4': true, shared: true, 'row|3': true }, false)
    expect(result.cnicChoices.some((item) => item.choice === 'HR_CONFIRMED_CURRENT')).toBe(false)
    expect(result.sendIds).toEqual([1, 2])
    expect(result.skips.get(3)).toBe('HR confirmation not ticked')

    // Only the HR section's own ticks send them, one punch at a time.
    result = directSendDecisions(rows, {}, {}, false, { 'hr|4': true })
    expect(result.cnicChoices).toEqual([{ event_id: 4, choice: 'HR_CONFIRMED_CURRENT', evidence_digest: digest(4), held_by_other_confirmed: false }])
    result = directSendDecisions(rows, {}, general, false, tickAll(start.hr, 'CONFIRM_HR', true))
    expect(result.cnicChoices.map((item) => item.choice)).toEqual(['CURRENT', 'CURRENT', 'HR_CONFIRMED_CURRENT', 'HR_CONFIRMED_CURRENT'])
    expect(result.skipped).toBe(0)
  })

  it('recognises an HR punch however the server marks it, and never sends one without its evidence', () => {
    const marks: Array<Partial<DirectOrdsPreviewRow>> = [
      { decision_kind: 'CONFIRM_HR', hr_confirmation_required: undefined },
      { decision_kind: null, hr_confirmation_required: true },
      { decision_kind: null, hr_confirmation_required: undefined },
      // Not said to need a choice: it still needs HR's tick.
      { cnic_choice_required: false },
    ]
    marks.forEach((mark, index) => {
      const row = hrPunch(10 + index, '301', 'Nadia Farooq', mark)
      const result = directSendDecisions([row], {}, { [`row|${row.event_id}`]: true }, false)
      expect(result.hr, JSON.stringify(mark)).toHaveLength(1)
      expect(result.confirm).toEqual([])
      expect(result.sendIds).toEqual([])
    })
    const noEvidence = hrPunch(20, '301', 'Nadia Farooq', { evidence_digest: null })
    const result = directSendDecisions([noEvidence], {}, {}, false, { 'hr|20': true })
    expect(result.cnicChoices).toEqual([])
    expect(result.skips.get(20)).toBe('ADD must check it again (close this box and open it again)')
    // An ADD without the HR option (or with it switched off) still refuses the punch.
    const refused = check({ event_id: 21, punch_time_cnic: 'CONFLICT', exclusion: 'CNIC_CONFLICT', exclusion_reason: 'Refused.' })
    const older = directSendDecisions([refused], {}, {}, false, { 'hr|21': true })
    expect(older.hr).toEqual([])
    expect(older.refused).toHaveLength(1)
    expect(older.skips.get(21)).toBe('Another person or CNIC shows on this user ID')
  })

  it('says in plain words why each punch is skipped, and counts only what will really be sent', () => {
    const rows = [
      check({ event_id: 1 }),
      check({ event_id: 2, exclusion: 'CLOCK_INVALID', exclusion_reason: 'The terminal clock was invalid for this punch.' }),
      check({ event_id: 3, exclusion: 'CLOCK_INVALID', exclusion_reason: 'The terminal clock was invalid for this punch.' }),
      check({ event_id: 4, exclusion: 'BRAND_NEW_CODE', exclusion_reason: 'Brand New Code' }),
      check({ event_id: 5, auto_release_at_next_snapshot: true }),
      noRecord(6, '101', 'Sana Tariq'),
      changed(7, '203', 'Nadia Farooq', false),
    ]
    let result = directSendDecisions(rows, {}, {}, false)
    expect(result.sendIds).toEqual([1])
    expect(result.skipped).toBe(6)
    expect(result.skippedReasons).toEqual([
      { text: 'Wrong time on the machine', count: 2 },
      { text: 'Needs a technical check', count: 1 },
      { text: "Today's CNIC not ticked", count: 1 },
      { text: 'No CNIC chosen', count: 1 },
      { text: 'ADD is about to send it by itself', count: 1 },
    ])
    for (const { text } of result.skippedReasons) expect(text).not.toMatch(/[A-Z]{2,}_[A-Z]/)
    result = directSendDecisions(rows, { 'choose|203': 'CURRENT' }, { 'today|101': true }, true)
    expect(result.sendIds).toEqual([1, 5, 6, 7])
    expect(result.sendNowIds).toEqual([5])
    expect(result.skipped).toBe(3)
  })

  it('plans 1,201 punches as three requests, each with its own punches and decisions', () => {
    const ids = Array.from({ length: 1201 }, (_, index) => 5000 - index)
    expect(DIRECT_SEND_CHUNK).toBe(500)
    expect(chunkIds(ids).map((part) => part.length)).toEqual([500, 500, 201])
    expect(chunkIds(ids).flat()).toEqual(ids)
    expect(chunkIds([])).toEqual([])
    expect(chunkIds([1, 2, 3], 2)).toEqual([[1, 2], [3]])

    // First part: a person to confirm. Second part: every punch refused. Third: one punch soon released by ADD, one ADD no longer has.
    const rows = ids.map((id, index) => {
      if (index < 3) return noRecord(id, '101', 'Sana Tariq')
      if (index >= 500 && index < 1000) return check({ event_id: id, exclusion: 'CLOCK_INVALID', exclusion_reason: 'Refused.' })
      if (index === 1000) return check({ event_id: id, auto_release_at_next_snapshot: true })
      return check({ event_id: id })
    }).filter((row) => row.event_id !== ids[1200])
    const decisions = directSendDecisions(rows, {}, { 'today|101': true }, true)
    const parts = directSendParts(ids, decisions, new Set([ids[1200]]))
    expect(parts.map((part) => [part.index, part.event_ids.length, part.cnic_choices.length, part.send_now_event_ids.length, part.sending])).toEqual([
      [0, 500, 3, 0, 500],
      [1, 500, 0, 0, 0],
      [2, 200, 0, 1, 200],
    ])
    // Each part knows how many punches were selected for it, with the one ADD no longer has.
    expect(parts.map((part) => part.selected)).toEqual([500, 500, 201])
    expect(parts[0].cnic_choices.map((item) => item.event_id).sort((left, right) => right - left)).toEqual(ids.slice(0, 3))
    expect(parts[2].send_now_event_ids).toEqual([ids[1000]])
    expect(parts[2].event_ids).not.toContain(ids[1200])
    // Every decision is in exactly the request that names its punch.
    for (const part of parts) {
      expect(part.event_ids.length).toBeLessThanOrEqual(500)
      for (const choice of part.cnic_choices) expect(part.event_ids).toContain(choice.event_id)
      for (const id of part.send_now_event_ids) expect(part.event_ids).toContain(id)
    }
    // Without the tick the three punches are still named (ADD saves them as skipped) but not counted as sent.
    const unticked = directSendParts(ids, directSendDecisions(rows, {}, {}, false), new Set([ids[1200]]))
    expect(unticked.map((part) => part.sending)).toEqual([497, 0, 199])
    expect(unticked[0].event_ids).toHaveLength(500)
  })

  it('sends the very same request again while ADD is busy, and gives up on anything else at once', async () => {
    const busy = () => new ApiError(503, 'ADD is busy delivering earlier punches. Retrying shortly.', {}, null, 'ADD_BUSY', { code: 'ADD_BUSY' })
    expect(isAddBusy(busy())).toBe(true)
    expect(isAddBusy(new ApiError(502, 'Bad gateway'))).toBe(true)
    expect(isAddBusy(new ApiError(409, 'Conflict', {}, null, 'IDEMPOTENCY_CONFLICT'))).toBe(false)
    expect(isAddBusy(new Error('offline'))).toBe(false)

    const request = { idempotency_key: 'direct-ords:test-part-1' } // gitleaks:allow -- test idempotency key, not a secret
    const seen: string[] = []
    const waits: number[] = []
    const attempts: number[] = []
    let calls = 0
    const send = vi.fn(async () => {
      seen.push(request.idempotency_key)
      calls += 1
      if (calls < 3) throw busy()
      return 'saved'
    })
    const wait = async (milliseconds: number) => { waits.push(milliseconds) }
    expect(await sendWithBusyRetry(send, { wait, onBusy: (attempt) => attempts.push(attempt) })).toBe('saved')
    expect(send).toHaveBeenCalledTimes(3)
    expect(new Set(seen).size).toBe(1)
    expect(waits).toEqual([3000, 3000])
    expect(attempts).toEqual([1, 2])

    // ADD's own hint decides the wait when it sends one.
    const hinted = vi.fn()
      .mockRejectedValueOnce(new ApiError(503, 'Busy', {}, null, 'ADD_BUSY', { code: 'ADD_BUSY', retry_after_seconds: 7 }))
      .mockResolvedValueOnce('saved')
    waits.length = 0
    await sendWithBusyRetry(hinted, { wait })
    expect(waits).toEqual([7000])

    const refused = vi.fn(async () => { throw new ApiError(403, 'Password confirmation failed.') })
    await expect(sendWithBusyRetry(refused, { wait })).rejects.toThrow('Password confirmation failed.')
    expect(refused).toHaveBeenCalledTimes(1)

    const always = vi.fn(async () => { throw busy() })
    await expect(sendWithBusyRetry(always, { wait, retries: 2 })).rejects.toThrow(/busy/)
    expect(always).toHaveBeenCalledTimes(3)
  })

  it('reads the evidence for HR as whole sentences with full CNICs and dates', () => {
    const row = hrPunch(1, '301', 'Nadia Farooq', {
      punch_time_cnic_masked: '3520255500023', punch_time_display_name: 'Kamran Sheikh', punch_display_name: 'K Sheikh',
      other_cnics_masked: [OLD, OTHER, 'unreadable'], record_before_ended_at: '2026-10-08T04:00:00Z',
      evidence_signals: ['PREVIOUS_HOLDER_DELETED', 'NAME_DIFFERS'],
    })
    const lines = hrEvidence(row)
    expect(lines[0]).toBe(`On record at the time of the punch: CNIC ${OLD} (Kamran Sheikh).`)
    // The CNIC already named is not repeated; a damaged one is said in words.
    expect(lines[1]).toBe(`Other CNICs on this user ID around the punch: ${OTHER}, a CNIC that ADD cannot read.`)
    expect(lines[2]).toBe('Name saved with the punch: K Sheikh.')
    expect(lines[3]).toMatch(/^Dates: the record before the punch ended .*2026.*\.$/)
    expect(lines[4]).toBe("Also: a person who was deleted from the machine had this user ID; the name saved with the punch is not today's name.")
    for (const line of lines) expect(line).not.toMatch(/terminal|UID|evidence|snapshot|[A-Z]{3,}_[A-Z]/)
    expect(hrEvidence(hrPunch(2, '301', 'Nadia Farooq', { other_cnics_masked: [], evidence_signals: [] })))
      .toEqual(["ADD's records show another person or another CNIC on this user ID around the punch."])
    // A person on record whose CNIC ADD never had is named, so HR can be asked about them too.
    expect(hrEvidence(hrPunch(3, '301', 'Nadia Farooq', { other_cnics_masked: [], evidence_signals: [], unknown_holder_names: ['Bushra Anjum', 'name not kept'] })))
      .toEqual(['Other people on this user ID around the punch, with no CNIC in ADD: Bushra Anjum, name not kept.'])
    expect(hrEvidence(hrPunch(4, '301', 'Nadia Farooq', { other_cnics_masked: [OTHER], unknown_holder_names: [' Bushra Anjum '] })))
      .toContain('Another person on this user ID around the punch, with no CNIC in ADD: Bushra Anjum.')
  })

  it('never says whose record follows the punch: for an HR punch it can be another CNIC', () => {
    // The record before the punch ended 1 March and another record started 5 March. ADD refused the punch
    // because a record beside it has another CNIC, so 5 March may be the day the OTHER CNIC was first recorded.
    const between = hrEvidence(hrPunch(1, '301', 'Nadia Farooq', {
      record_position: 'BETWEEN_RECORDS', evidence_signals: ['CNIC_CHANGED_NEAR_PUNCH'],
      record_before_ended_at: '2026-03-01T04:00:00Z', record_after_started_at: '2026-03-05T04:00:00Z',
    }))
    const dates = between.find((line) => line.startsWith('Dates: ')) || ''
    expect(dates).toMatch(/^Dates: the record before the punch ended 01-Mar-2026, .+; the next record after the punch started 05-Mar-2026, .+\.$/)
    expect(between.join(' ')).not.toMatch(/today's CNIC was first recorded/)
    expect(between.join(' ')).not.toMatch(/today's CNIC/)

    // A punch older than ADD's first record: that first record is the record after the punch.
    // One date, said once, and not as the day today's CNIC was recorded (the user ID may have held the other CNIC then).
    const first = hrEvidence(hrPunch(2, '301', 'Nadia Farooq', {
      record_position: 'BEFORE_FIRST_RECORD', evidence_signals: ['CNIC_CHANGED_NEAR_PUNCH'],
      first_observed_at: '2026-03-05T04:00:00Z', record_after_started_at: '2026-03-05T04:00:00.000Z',
    }))
    expect(first.find((line) => line.startsWith('Dates: '))).toMatch(/^Dates: ADD first saw this user ID on 05-Mar-2026, [^;]+\.$/)
    expect(first.join(' ')).not.toMatch(/today's CNIC/)
  })

  it('words a refused punch with another person or CNIC on record as one that cannot be sent from here', () => {
    // ADD refuses it only where it does not offer the "HR confirmed" tick; the skip keeps the reason's name.
    const refused = check({ event_id: 5, punch_time_cnic: 'CONFLICT', exclusion: 'CNIC_CONFLICT', exclusion_reason: 'Refused.' })
    expect(directSendDecisions([refused], {}, {}, false).skippedReasons).toEqual([{ text: 'Another person or CNIC shows on this user ID', count: 1 }])
  })

  it('says how the saved name compares with today\'s when ADD tells it', () => {
    const base = noRecord(1, '101', 'Sana Tariq')
    expect(evidenceText({ ...base, name_check: 'SHORTER' })).toBe("the name saved with the punch is a shorter way of writing today's name")
    expect(evidenceText({ ...base, name_check: 'SAME' })).toBe('')
    expect(evidenceText({ ...base, name_check: 'DIFFERENT', punch_display_name: 'Someone Else' }))
      .toBe("the name saved with the punch is not today's name; name saved with the punch: Someone Else")
    // Said once when the evidence note already says it.
    expect(evidenceText({ ...base, name_check: 'DIFFERENT', evidence_signals: ['NAME_DIFFERS'], punch_display_name: 'Someone Else' }))
      .toBe("the name saved with the punch is not today's name; name saved with the punch: Someone Else")
  })
})

const event = (overrides: Partial<AttendanceEvent> = {}): AttendanceEvent => ({
  id: 1, event_uid: 'event-one', device_serial: 'TEST-3FL', uid: '7', user_id: '101',
  display_name: 'Sana Tariq', cnic_masked: null, device_event_time: '2026-10-09T04:00:00Z',
  captured_at: '2026-10-09T04:00:01Z', received_at: '2026-10-09T04:00:02Z', source: 'LIVE',
  status: 'CAPTURED', punch: '0', clock_quality: 'OK', clock_drift_seconds: 2, ords_status: 'BLOCKED_IDENTITY',
  oracle_confirmed_at: null, oracle_confirmation_path: null, identity_resolution_id: null,
  ...overrides,
})
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const savedRun = (job_id: string, selected: number, overrides: Record<string, unknown> = {}) => ({
  job_id, status: 'RUNNING', created_at: '2026-10-21T09:00:00Z', actor: 'operator',
  selected, ready: selected, waiting: 0, confirmed: 0, skipped: 0, attention: 0, ...overrides,
})

type Call = { path: string; method: string; body: Record<string, unknown> }
/**
 * A stand-in ADD: `preview` answers the checks for the ids asked, `approve`
 * answers each approval (by default a saved run), everything else is empty.
 */
function stubAdd(options: {
  preview?: (ids: number[], call: number) => Response | DirectOrdsPreviewRow[]
  approve?: (body: Record<string, unknown>, call: number) => Response | null
} = {}) {
  const calls: Call[] = []
  let previews = 0
  let approvals = 0
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const method = init?.method || 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}
    calls.push({ path, method, body })
    if (path === `${ROOT}/preview`) {
      const ids = body.event_ids as number[]
      previews += 1
      const answer = options.preview ? options.preview(ids, previews) : ids.map((id) => check({ event_id: id }))
      return answer instanceof Response ? answer : response({ rows: answer, missing_event_ids: [], counts: {} })
    }
    if (path === ROOT && method === 'POST') {
      approvals += 1
      const answer = options.approve?.(body, approvals)
      return answer || response(savedRun(`run-${approvals}`, (body.event_ids as number[]).length), 202)
    }
    if (path.startsWith(`${ROOT}?`)) return response({ rows: [savedRun('by-hand', 2, { status: 'COMPLETED', confirmed: 2 })] })
    if (path.includes('/items')) return response({ rows: [], next_cursor: null })
    if (path.startsWith(`${ROOT}/`)) return response(savedRun(path.slice(ROOT.length + 1), 1))
    return response({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return {
    calls,
    previews: () => calls.filter((call) => call.path === `${ROOT}/preview`),
    approvals: () => calls.filter((call) => call.path === ROOT && call.method === 'POST'),
  }
}

const props = () => ({ clearSelection: vi.fn(), refresh: vi.fn(), openRequest: 0 })
const dialog = () => screen.getByRole('dialog')
const approveButton = () => within(dialog()).getByRole('button', { name: /pprove and send|Saving|trying again/ }) as HTMLButtonElement
const outcome = () => within(dialog()).getByText(/will be sent ·/).closest('[role="status"]') as HTMLElement
const fillApproval = () => {
  fireEvent.change(within(dialog()).getByLabelText('Reason for sending'), { target: { value: 'HR confirmed these punches' } })
  fireEvent.change(within(dialog()).getByLabelText('Administrator password'), { target: { value: 'test-password' } })
}
const openSend = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }))
const region = (name: string) => within(dialog()).findByRole('region', { name })

describe('the send dialog', () => {
  beforeEach(() => window.history.replaceState(null, '', '/attendance'))
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    window.history.replaceState(null, '', '/attendance')
  })

  it('confirms today\'s CNIC for everyone with one Select all, showing people and punch counts', async () => {
    const rows = [noRecord(1, '101', 'Sana Tariq'), noRecord(2, '101', 'Sana Tariq'), noRecord(3, '102', 'Imran Yousaf'), hrPunch(4, '301', 'Nadia Farooq')]
    const add = stubAdd({ preview: () => rows })
    const page = props()
    render(<DirectOrdsSend {...page} selected={rows.map((row) => event({ id: row.event_id, event_uid: `e-${row.event_id}` }))} />)
    openSend('Send 4 punches')
    const confirm = await region("Confirm today's CNIC")
    expect(confirm.textContent).toMatch(/3 punches · 2 people · 0 of 2 ticked/)
    // The same rule as the panel's card: check the names; HR only when in doubt.
    expect(confirm.textContent).toMatch(/Tick only when the same person had this user ID at the time of the punch: check the names, and ask HR when you are not sure\./)
    expect(confirm.textContent).not.toMatch(/Tick only after HR confirmed/)
    const all = within(confirm).getByLabelText(/^Select all/) as HTMLInputElement
    expect(all.checked).toBe(false)
    expect(all.indeterminate).toBe(false)
    expect(outcome().textContent).toMatch(/0 punches will be sent · 4 punches will be skipped/)
    expect(approveButton().textContent).toBe('Approve and send 0 punches')

    // One group by hand: the select all shows a mixed state.
    fireEvent.click(within(confirm).getByLabelText(/Use today's CNIC .* for Imran Yousaf/))
    expect(all.indeterminate).toBe(true)
    expect(all.checked).toBe(false)
    expect(confirm.textContent).toMatch(/1 of 2 ticked/)

    fireEvent.click(all)
    expect(all.checked).toBe(true)
    expect(all.indeterminate).toBe(false)
    expect(within(confirm).getAllByRole('checkbox').every((box) => (box as HTMLInputElement).checked)).toBe(true)
    expect(confirm.textContent).toMatch(/2 of 2 ticked/)
    // The HR punch is in its own section and stays unticked.
    const hr = await region('HR must confirm who punched')
    expect(within(hr).getAllByRole('checkbox').some((box) => (box as HTMLInputElement).checked)).toBe(false)
    expect(outcome().textContent).toMatch(/3 punches will be sent · 1 punch will be skipped/)
    expect(outcome().textContent).toMatch(/1 punch: HR confirmation not ticked/)

    fillApproval()
    expect(approveButton().textContent).toBe('Approve and send 3 punches')
    fireEvent.click(approveButton())
    await screen.findByText('Preparing delivery')
    const [sent] = add.approvals()
    expect(sent.body.event_ids).toEqual([1, 2, 3, 4])
    expect(sent.body.cnic_choices).toEqual([1, 2, 3].map((id) => ({ event_id: id, choice: 'CURRENT', evidence_digest: digest(id), held_by_other_confirmed: false })))
    expect(Object.keys(sent.body).sort()).toEqual(['cnic_choices', 'event_ids', 'idempotency_key', 'password', 'reason', 'send_now_event_ids'])
    expect(page.clearSelection).toHaveBeenCalled()

    // Unticking through Select all clears every group again.
    openSend('Send 4 punches')
    const again = await region("Confirm today's CNIC")
    fireEvent.click(within(again).getByLabelText(/^Select all/))
    fireEvent.click(within(again).getByLabelText(/^Select all/))
    expect(within(again).getAllByRole('checkbox').some((box) => (box as HTMLInputElement).checked)).toBe(false)
  })

  it('chooses nothing when the older CNIC was corrected since, and says what to check', async () => {
    const rows = [{ ...changed(1, '201', 'Sana Tariq'), punch_time_cnic_corrected: true, default_cnic_choice: null }]
    expect(directSendDecisions(rows, {}, {}, false).cnicChoices).toEqual([])
    stubAdd({ preview: () => rows })
    render(<DirectOrdsSend {...props()} selected={rows.map((row) => event({ id: row.event_id, event_uid: `e-${row.event_id}` }))} />)
    openSend('Send 1 punch')
    const sana = within(await region('CNIC changed since the punch')).getByRole('group', { name: /Sana Tariq/ })
    expect(within(sana).getAllByRole('radio').some((box) => (box as HTMLInputElement).checked)).toBe(false)
    expect(sana.textContent).not.toMatch(/recommended/)
    expect(sana.textContent).toMatch(/was corrected since, so nothing is chosen for you\. Check the name first/)
    fireEvent.click(within(sana).getByLabelText(/Today's CNIC/))
    expect((within(sana).getByLabelText(/Today's CNIC/) as HTMLInputElement).checked).toBe(true)
  })

  it('shows the name saved with every corrected punch, so that groups of one user ID can be told apart', async () => {
    const corrected = (id: number, overrides: Partial<DirectOrdsPreviewRow>) => ({
      ...changed(id, '201', 'Hamid Khan'), punch_time_cnic_corrected: true, default_cnic_choice: null, punch_time_display_name: 'Bilal Aslam',
      decision_group: `choose|${id}`, ...overrides,
    })
    const rows = [
      corrected(1, { punch_display_name: 'Bilal Aslam', name_check: 'DIFFERENT', evidence_signals: ['NAME_DIFFERS'] }),
      corrected(2, { punch_display_name: 'Hamid Khan', name_check: 'SAME' }),
      corrected(3, { punch_display_name: null, name_check: null, cnic_choices: ['PUNCH_TIME'] }),
      corrected(4, { punch_display_name: 'Hamid', name_check: 'SHORTER', punch_time_cnic: 'CHANGED_NEAR_PUNCH' }),
    ]
    stubAdd({ preview: () => rows })
    render(<DirectOrdsSend {...props()} selected={rows.map((row) => event({ id: row.event_id, event_uid: `e-${row.event_id}` }))} />)
    openSend('Send 4 punches')
    const [bilal, hamid, unnamed, shorter] = within(await region('CNIC changed since the punch')).getAllByRole('group').map((group) => group.textContent || '')
    expect(bilal).toMatch(/Name saved with the punch: Bilal Aslam \(not today's name\)/)
    expect(hamid).toMatch(/Name saved with the punch: Hamid Khan \(today's name\)/)
    expect(unnamed).toMatch(/No name was saved with this punch\. Ask HR who had the user ID then\./)
    expect(unnamed).toMatch(/Today's CNIC can't be chosen here\. Choose the older CNIC only if HR confirmed it\./)
    expect(hamid).not.toMatch(/can't be chosen here/)
    expect(shorter.match(/saved with the punch/g)).toHaveLength(1)
    expect(shorter).toMatch(/Hamid \(a shorter way of writing today's name\)/)
  })

  it('applies the recommended CNIC to every group that has one and counts what still needs a choice', async () => {
    const rows = [changed(1, '201', 'Sana Tariq'), changed(2, '201', 'Sana Tariq'), changed(3, '202', 'Imran Yousaf'), changed(4, '203', 'Nadia Farooq', false)]
    const add = stubAdd({ preview: () => rows })
    render(<DirectOrdsSend {...props()} selected={rows.map((row) => event({ id: row.event_id, event_uid: `e-${row.event_id}` }))} />)
    openSend('Send 4 punches')
    const section = await region('CNIC changed since the punch')
    expect(section.textContent).toMatch(/4 punches · 3 people/)
    const status = within(section).getByRole('status')
    expect(status.textContent).toBe('The recommended CNIC is chosen for 3 punches of 3 punches that have one. 1 punch still needs your choice.')

    const sana = within(section).getByRole('group', { name: /Sana Tariq/ })
    fireEvent.click(within(sana).getByLabelText(/Today's CNIC/))
    expect(status.textContent).toMatch(/chosen for 1 punch of 3 punches that have one/)
    fireEvent.click(within(section).getByRole('button', { name: 'Use the recommended CNIC for all' }))
    expect(status.textContent).toMatch(/chosen for 3 punches of 3 punches that have one\. 1 punch still needs your choice\./)
    expect((within(sana).getByLabelText(/CNIC at punch time/) as HTMLInputElement).checked).toBe(true)
    // The group ADD recommends nothing for is still not chosen.
    const nadia = within(section).getByRole('group', { name: /Nadia Farooq/ })
    expect(within(nadia).getAllByRole('radio').some((radio) => (radio as HTMLInputElement).checked)).toBe(false)
    expect(outcome().textContent).toMatch(/3 punches will be sent · 1 punch will be skipped/)
    expect(outcome().textContent).toMatch(/1 punch: No CNIC chosen/)

    fillApproval()
    fireEvent.click(approveButton())
    await screen.findByText('Preparing delivery')
    expect((add.approvals()[0].body.cnic_choices as Array<{ event_id: number; choice: string }>).map((item) => [item.event_id, item.choice]))
      .toEqual([[1, 'PUNCH_TIME'], [2, 'PUNCH_TIME'], [3, 'PUNCH_TIME']])
  })

  it('lets an administrator release punches HR confirmed, each with the evidence in plain words', async () => {
    const rows = [
      hrPunch(1, '301', 'Nadia Farooq', { punch_display_name: 'K Sheikh', evidence_signals: ['NAME_DIFFERS'] }),
      hrPunch(2, '301', 'Nadia Farooq', { other_cnics_masked: ['3520255500035'] }),
      hrPunch(3, '302', 'Bushra Anwar', { other_cnics_masked: [], evidence_signals: [] }),
    ]
    const add = stubAdd({ preview: () => rows })
    render(<DirectOrdsSend {...props()} selected={rows.map((row) => event({ id: row.event_id, event_uid: `e-${row.event_id}` }))} />)
    openSend('Send 3 punches')
    const hr = await region('HR must confirm who punched')
    expect(hr.textContent).toMatch(/3 punches · 2 people · 0 of 3 ticked/)
    expect(hr.textContent).toMatch(/Tick a punch only after HR confirmed that today's person made it/)
    expect(hr.textContent).toMatch(/Unticked punches are skipped and stay held\./)
    // Who else the records show, with the full CNIC, for the administrator to read to HR.
    expect(hr.textContent).toContain(`Another CNIC on this user ID around the punch: ${OTHER}.`)
    expect(hr.textContent).toContain('Name saved with the punch: K Sheikh.')
    expect(hr.textContent).toContain(`HR confirmed: Nadia Farooq, CNIC ${TODAY}, made this punch`)
    expect(hr.textContent).not.toMatch(/terminal|UID|[A-Z]{3,}_[A-Z]/)
    // Nothing is sent, and nothing can be approved, until someone ticks.
    expect(within(dialog()).queryByRole('region', { name: 'Punches that cannot be sent' })).toBeNull()
    expect(outcome().textContent).toMatch(/0 punches will be sent · 3 punches will be skipped/)
    fillApproval()
    expect(approveButton().disabled).toBe(true)

    const boxes = within(hr).getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes).toHaveLength(4)
    fireEvent.click(boxes[3])
    expect(boxes[0].indeterminate).toBe(true)
    expect(approveButton().textContent).toBe('Approve and send 1 punch')
    expect(approveButton().disabled).toBe(false)
    fireEvent.click(within(hr).getByLabelText(/^Select all \(HR confirmed every one\)/))
    expect(boxes.every((box) => box.checked)).toBe(true)
    expect(approveButton().textContent).toBe('Approve and send 3 punches')
    fireEvent.click(boxes[1])
    fireEvent.click(approveButton())
    await screen.findByText('Preparing delivery')
    expect(add.approvals()[0].body.cnic_choices).toEqual([2, 3].map((id) => ({ event_id: id, choice: 'HR_CONFIRMED_CURRENT', evidence_digest: digest(id), held_by_other_confirmed: false })))
    expect(add.approvals()[0].body.event_ids).toEqual([1, 2, 3])
  })

  it('shows what will happen before approving and will not approve a send of nothing', async () => {
    const rows = [
      check({ event_id: 1, exclusion: 'TIME_IMPOSSIBLE', exclusion_reason: 'The punch time is impossible.' }),
      check({ event_id: 2, exclusion: 'CNIC_CONFLICT', exclusion_reason: 'Another CNIC or person.', other_cnics_masked: [OTHER], display_name: 'Bushra Anwar' }),
      check({ event_id: 3, exclusion: 'CNIC_CONFLICT', exclusion_reason: 'Another CNIC or person.', display_name: 'Bushra Anwar' }),
      check({ event_id: 4, exclusion: 'FRESH_NEW_CODE', exclusion_reason: 'ADD has not seen this before.' }),
      check({ event_id: 5, auto_release_at_next_snapshot: true, display_name: 'Imran Yousaf' }),
      // An older ADD names an unknown refusal by its code in title case.
      check({ event_id: 6, exclusion: 'OLD_STYLE_CODE', exclusion_reason: 'Old Style Code' }),
    ]
    stubAdd({ preview: () => rows })
    render(<DirectOrdsSend {...props()} selected={rows.map((row) => event({ id: row.event_id, event_uid: `e-${row.event_id}` }))} />)
    openSend('Send 6 punches')
    // Until ADD answered, the button names the selection and cannot be pressed.
    expect(approveButton().textContent).toBe('Approve and send 6 punches')
    expect(approveButton().disabled).toBe(true)
    const refused = await region('Punches that cannot be sent')
    expect(refused.textContent).toMatch(/5 punches cannot be sent/)
    // By reason, in the words of the panel: why, and what to do now.
    const reasons = Array.from(refused.querySelectorAll(':scope > ul > li')).map((item) => item.querySelector('strong')?.textContent)
    // Two refusals without words here read the same, so they are one reason.
    expect(reasons).toEqual(['2 punches · Another person or CNIC shows on this user ID', '2 punches · Needs a technical check', '1 punch · Impossible punch time'])
    // ADD refused these, so it offers no "HR confirmed" tick for them: the words must not ask for one.
    expect(refused.textContent).toMatch(/Ask HR who punched and give the answer to IT; ADD cannot send these punches from here\./)
    expect(refused.textContent).not.toMatch(/tick|HR confirmed/)
    expect(refused.textContent).toContain(`other CNIC on record: ${OTHER}`)
    // Each reason's own list scrolls, and can be reached and scrolled with the keyboard.
    const lists = Array.from(refused.querySelectorAll(':scope > ul > li > ul'))
    expect(lists.map((list) => [list.getAttribute('tabindex'), list.getAttribute('aria-label')])).toEqual([
      ['0', 'Punches: Another person or CNIC shows on this user ID'], ['0', 'Punches: Needs a technical check'], ['0', 'Punches: Impossible punch time'],
    ])
    expect(refused.textContent).toMatch(/ADD's note: ADD has not seen this before\./)
    expect(refused.textContent).not.toMatch(/FRESH_NEW_CODE|Fresh New Code|OLD_STYLE_CODE|Old Style Code/)

    expect(outcome().textContent).toMatch(/0 punches will be sent · 6 punches will be skipped/)
    const why = within(outcome()).getByRole('list', { name: 'Why punches are skipped' })
    expect(why.getAttribute('tabindex')).toBe('0')
    expect(within(why).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '2 punches: Another person or CNIC shows on this user ID',
      '2 punches: Needs a technical check',
      '1 punch: Impossible punch time',
      '1 punch: ADD is about to send it by itself',
    ])
    fillApproval()
    expect(approveButton().textContent).toBe('Approve and send 0 punches')
    expect(approveButton().disabled).toBe(true)

    fireEvent.click(within(dialog()).getByLabelText(/Send 1 punch now anyway/))
    expect(outcome().textContent).toMatch(/1 punch will be sent · 5 punches will be skipped/)
    expect(approveButton().textContent).toBe('Approve and send 1 punch')
    expect(approveButton().disabled).toBe(false)
    // The outcome sits with the buttons, not above the long lists.
    expect(outcome().parentElement).toBe(approveButton().closest('footer'))
  })

  it('checks and approves more than 500 punches in parts, with one reason, one password and one key per part', async () => {
    const ids = Array.from({ length: 1201 }, (_, index) => 9000 - index)
    const add = stubAdd()
    const page = props()
    // The ledger has loaded only two of the selected punches.
    render(<DirectOrdsSend {...page} selected={[event({ id: 9000 }), event({ id: 8999, event_uid: 'e-2' })]} selectedIds={ids} />)
    expect(screen.getByText('1,201 punches selected')).toBeTruthy()
    expect(screen.getByText(/ADD checks and saves them in parts of 500/)).toBeTruthy()
    openSend('Send 1,201 punches')
    expect(within(dialog()).getByRole('heading', { name: 'Send 1,201 punches to Oracle' })).toBeTruthy()
    expect(within(dialog()).getByText(/of 1,201 checked\./)).toBeTruthy()
    await waitFor(() => expect(outcome().textContent).toMatch(/1,201 punches will be sent · 0 punches will be skipped/))
    expect(add.previews().map((call) => (call.body.event_ids as number[]).length)).toEqual([500, 500, 201])
    expect(add.previews().flatMap((call) => call.body.event_ids as number[])).toEqual(ids)
    expect(outcome().textContent).toMatch(/Sent in 3 parts of up to 500 punches, with this one reason and password\./)

    fillApproval()
    fireEvent.click(approveButton())
    expect(await screen.findByText('Saved in 3 parts of up to 500 punches. The numbers are all parts together.')).toBeTruthy()
    const sent = add.approvals()
    expect(sent.map((call) => (call.body.event_ids as number[]).length)).toEqual([500, 500, 201])
    expect(sent.flatMap((call) => call.body.event_ids as number[])).toEqual(ids)
    expect(new Set(sent.map((call) => call.body.reason))).toEqual(new Set(['HR confirmed these punches']))
    expect(new Set(sent.map((call) => call.body.password))).toEqual(new Set(['test-password']))
    const keys = sent.map((call) => String(call.body.idempotency_key))
    expect(new Set(keys).size).toBe(3)
    for (const key of keys) expect(key).toMatch(/^direct-ords:/)

    // One card with the parts together, and each part can be opened on its own.
    expect(screen.queryByRole('dialog')).toBeNull()
    const card = screen.getByText('Preparing delivery').closest('[role="status"]') as HTMLElement
    expect(card.textContent).toMatch(/1,201 preparing/)
    expect(within(card).getAllByRole('button', { name: /^Part \d · / }).map((item) => item.textContent)).toEqual([
      'Part 1 · 500 punches · 0 confirmed · 0 skipped', 'Part 2 · 500 punches · 0 confirmed · 0 skipped', 'Part 3 · 201 punches · 0 confirmed · 0 skipped',
    ])
    expect(within(card).getAllByRole('link', { name: 'Saved run link' }).map((link) => link.getAttribute('href'))).toEqual([
      '/attendance?view=all-events&direct_run=run-1', '/attendance?view=all-events&direct_run=run-2', '/attendance?view=all-events&direct_run=run-3',
    ])
    expect(card.textContent).toMatch(/A large send takes a while; you can leave this page/)
    expect(page.clearSelection).toHaveBeenCalledTimes(1)
    expect(window.location.search).toContain('direct_run=run-1')
    fireEvent.click(within(card).getByRole('button', { name: /^Part 3 · / }))
    expect(window.location.search).toContain('direct_run=run-3')
  })

  it('retries a busy part with the same key and carries on', async () => {
    const ids = Array.from({ length: 501 }, (_, index) => index + 1)
    const add = stubAdd({
      // ADD is busy for the first try of the first part; its hint keeps the wait short.
      approve: (_body, call) => (call === 1
        ? response({ detail: { code: 'ADD_BUSY', message: 'ADD is busy delivering earlier punches. Retrying shortly.', retry_after_seconds: 0.02 } }, 503)
        : null),
    })
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={ids} />)
    openSend('Send 501 punches')
    await waitFor(() => expect(outcome().textContent).toMatch(/501 punches will be sent/))
    fillApproval()
    fireEvent.click(approveButton())
    expect(await screen.findByText('Saved in 2 parts of up to 500 punches. The numbers are all parts together.')).toBeTruthy()
    const sent = add.approvals()
    expect(sent.map((call) => (call.body.event_ids as number[]).length)).toEqual([500, 500, 1])
    // The busy answer saved nothing, so the same request goes again under the same key.
    expect(sent[1].body).toEqual(sent[0].body)
    expect(sent[2].body.idempotency_key).not.toBe(sent[0].body.idempotency_key)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports a part that was not saved without losing the others, and tries only that part again', async () => {
    const ids = Array.from({ length: 1201 }, (_, index) => index + 1)
    let refuseSecond = true
    const add = stubAdd({
      approve: (body) => ((body.event_ids as number[])[0] === 501 && refuseSecond
        ? response({ detail: { code: 'SOURCE_MISSING', message: 'One of the selected punches is no longer saved.' } }, 409)
        : null),
    })
    const page = props()
    render(<DirectOrdsSend {...page} selected={[]} selectedIds={ids} />)
    openSend('Send 1,201 punches')
    await waitFor(() => expect(outcome().textContent).toMatch(/1,201 punches will be sent/))
    fillApproval()
    fireEvent.click(approveButton())
    const alert = await within(dialog()).findByRole('alert')
    expect(alert.textContent).toMatch(/Part 2 of 3 was not saved \(500 punches\)\. One of the selected punches is no longer saved\./)
    expect(alert.textContent).toMatch(/701 punches in 2 other parts are saved and keep going to Oracle\./)
    expect(alert.textContent).toMatch(/ADD never saves a part twice\./)
    // The other two parts were still sent, are on screen behind the dialog, and the selection is kept.
    expect(add.approvals().map((call) => (call.body.event_ids as number[])[0])).toEqual([1, 501, 1001])
    expect(screen.getByText('Saved in 2 parts of up to 500 punches. The numbers are all parts together.')).toBeTruthy()
    expect(page.clearSelection).not.toHaveBeenCalled()
    expect(outcome().textContent).toMatch(/500 punches will be sent · 0 punches will be skipped/)
    expect(outcome().textContent).toMatch(/701 punches already saved in this send\./)
    expect(approveButton().textContent).toBe('Try again: approve and send 500 punches')

    refuseSecond = false
    fireEvent.click(approveButton())
    expect(await screen.findByText('Saved in 3 parts of up to 500 punches. The numbers are all parts together.')).toBeTruthy()
    const sent = add.approvals()
    // Only the part that failed goes again, unchanged and under the key it had.
    expect(sent).toHaveLength(4)
    expect(sent[3].body).toEqual(sent[1].body)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(page.clearSelection).toHaveBeenCalledTimes(1)
  })

  it('stops at once when the password is refused, instead of repeating it for every part', async () => {
    const ids = Array.from({ length: 1201 }, (_, index) => index + 1)
    const add = stubAdd({ approve: () => response({ detail: 'Password confirmation failed.' }, 403) })
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={ids} />)
    openSend('Send 1,201 punches')
    await waitFor(() => expect(outcome().textContent).toMatch(/1,201 punches will be sent/))
    fillApproval()
    fireEvent.click(approveButton())
    const alert = await within(dialog()).findByRole('alert')
    expect(alert.textContent).toMatch(/Part 1 of 3 was not saved \(500 punches\)\. Password confirmation failed\./)
    expect(add.approvals()).toHaveLength(1)
    expect(approveButton().textContent).toBe('Approve and send 1,201 punches')
    expect(screen.queryByText(/Saved in/)).toBeNull()
  })

  it('leaves out punches whose check failed or that ADD no longer has, and can check again', async () => {
    const ids = Array.from({ length: 502 }, (_, index) => index + 1)
    let failSecond = true
    const add = stubAdd({
      preview: (asked) => {
        if (asked.includes(501) && failSecond) return response({ detail: 'The database timed out.' }, 500)
        const rows = asked.filter((id) => id !== 7).map((id) => check({ event_id: id }))
        return response({ rows, missing_event_ids: asked.includes(7) ? [7] : [], counts: {} })
      },
    })
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={ids} />)
    openSend('Send 502 punches')
    const alert = await within(dialog()).findByRole('alert')
    expect(alert.textContent).toMatch(/ADD could not check 2 punches \(The database timed out\.\)\. They are left out of this send and stay as they are\./)
    expect(outcome().textContent).toMatch(/499 punches will be sent · 3 punches will be skipped/)
    expect(outcome().textContent).toMatch(/1 punch: No longer in ADD/)
    expect(outcome().textContent).toMatch(/2 punches: ADD could not check these; they are left out/)
    fillApproval()
    fireEvent.click(approveButton())
    await screen.findByText('Preparing delivery')
    // One request: the punch ADD lost is not named (ADD would refuse the whole request), nor is the unchecked part.
    expect(add.approvals()).toHaveLength(1)
    const sentIds = add.approvals()[0].body.event_ids as number[]
    expect(sentIds).toHaveLength(499)
    expect(sentIds).not.toContain(7)
    expect(sentIds).not.toContain(501)

    // The same trouble on the next open; this time ADD answers when asked again.
    openSend('Send 502 punches')
    const again = await within(dialog()).findByRole('button', { name: 'Check again' })
    failSecond = false
    fireEvent.click(again)
    await waitFor(() => expect(outcome().textContent).toMatch(/501 punches will be sent · 1 punch will be skipped/))
    expect(within(dialog()).queryByRole('alert')).toBeNull()
  })

  it('checks only the unchecked punches again, keeps every tick and choice, and never drops the focus', async () => {
    const ids = Array.from({ length: 502 }, (_, index) => index + 1)
    let failSecond = true
    const add = stubAdd({
      preview: (asked) => {
        if (asked.includes(501) && failSecond) return response({ detail: 'The database timed out.' }, 500)
        return asked.map((id) => (id <= 3 ? hrPunch(id, '301', 'Nadia Farooq') : id === 4 ? changed(4, '203', 'Imran Yousaf', false) : check({ event_id: id })))
      },
    })
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={ids} />)
    openSend('Send 502 punches')
    const hr = await region('HR must confirm who punched')
    expect(outcome().textContent).toMatch(/496 punches will be sent · 6 punches will be skipped/)
    // Decisions made on the part that was checked.
    fireEvent.click(within(hr).getByLabelText(/^Select all/))
    const imran = within(await region('CNIC changed since the punch')).getByRole('group', { name: /Imran Yousaf/ })
    fireEvent.click(within(imran).getByLabelText(/Today's CNIC/))
    expect(outcome().textContent).toMatch(/500 punches will be sent · 2 punches will be skipped/)
    expect(within(dialog()).getByRole('alert').textContent).toMatch(/Your ticks and choices are kept\./)
    const sizes = () => add.previews().map((call) => (call.body.event_ids as number[]).length)
    expect(sizes()).toEqual([500, 2])

    // ADD still cannot check them: the button stays where it is and keeps the keyboard focus.
    const again = within(dialog()).getByRole('button', { name: 'Check again' })
    again.focus()
    fireEvent.click(again)
    expect(again.textContent).toBe('Checking again…')
    expect(again.getAttribute('aria-disabled')).toBe('true')
    expect(approveButton().disabled).toBe(true)
    // A second press while it is checking asks nothing more.
    fireEvent.click(again)
    await waitFor(() => expect(again.textContent).toBe('Check again'))
    expect(sizes()).toEqual([500, 2, 2])
    expect(again.isConnected).toBe(true)
    expect(document.activeElement).toBe(again)
    expect(outcome().textContent).toMatch(/500 punches will be sent · 2 punches will be skipped/)

    // Now ADD answers: only the two punches were asked again, and nothing that was decided is lost.
    failSecond = false
    fireEvent.click(again)
    await waitFor(() => expect(outcome().textContent).toMatch(/502 punches will be sent · 0 punches will be skipped/))
    expect(sizes()).toEqual([500, 2, 2, 2])
    expect(add.previews()[3].body.event_ids).toEqual([501, 502])
    expect(within(hr).getAllByRole('checkbox').every((box) => (box as HTMLInputElement).checked)).toBe(true)
    expect((within(imran).getByLabelText(/Today's CNIC/) as HTMLInputElement).checked).toBe(true)
    // The message with the button is gone; what happened is said where the focus now is, not lost to the page.
    expect(within(dialog()).queryByRole('alert')).toBeNull()
    const said = within(dialog()).getByText('ADD has now checked those 2 punches. Your ticks and choices are as you left them.')
    expect(document.activeElement).toBe(said)
    expect(dialog().contains(document.activeElement)).toBe(true)

    fillApproval()
    fireEvent.click(approveButton())
    expect(await screen.findByText('Saved in 2 parts of up to 500 punches. The numbers are all parts together.')).toBeTruthy()
    const sent = add.approvals()
    expect(sent.map((call) => (call.body.event_ids as number[]).length)).toEqual([500, 2])
    expect((sent[0].body.cnic_choices as Array<{ event_id: number; choice: string }>).map((item) => [item.event_id, item.choice])).toEqual([
      [1, 'HR_CONFIRMED_CURRENT'], [2, 'HR_CONFIRMED_CURRENT'], [3, 'HR_CONFIRMED_CURRENT'], [4, 'CURRENT'],
    ])
  })

  it('closes the punches of a saved part: a tick made afterwards is never counted as saved', async () => {
    const ids = Array.from({ length: 1201 }, (_, index) => index + 1)
    let refuseSecond = true
    const add = stubAdd({
      // One HR punch and one unconfirmed punch of the same person in the first part, and again in the second.
      preview: (asked) => asked.map((id) => (id === 1 || id === 501 ? hrPunch(id, '301', 'Nadia Farooq')
        : id === 2 || id === 502 ? noRecord(id, '101', 'Sana Tariq') : check({ event_id: id }))),
      approve: (body) => ((body.event_ids as number[])[0] === 501 && refuseSecond
        ? response({ detail: { code: 'SOURCE_MISSING', message: 'One of the selected punches is no longer saved.' } }, 409)
        : null),
    })
    const page = props()
    render(<DirectOrdsSend {...page} selected={[]} selectedIds={ids} />)
    openSend('Send 1,201 punches')
    await waitFor(() => expect(outcome().textContent).toMatch(/1,197 punches will be sent · 4 punches will be skipped/))
    fillApproval()
    fireEvent.click(approveButton())
    expect((await within(dialog()).findByRole('alert')).textContent).toMatch(/Part 2 of 3 was not saved \(498 punches\)\./)
    // Parts 1 and 3 are saved as they were approved: 498 + 201 sent, punches 1 and 2 skipped.
    expect(outcome().textContent).toMatch(/498 punches will be sent · 2 punches will be skipped/)
    expect(outcome().textContent).toMatch(/699 punches already saved in this send, and 2 punches skipped with them\. A tick made now does not change a saved part; select a skipped punch again after this send\./)
    // Only what can still be decided is offered. Punch 1 and punch 2 are closed: no tick is left that could look like it sends them.
    const hr = await region('HR must confirm who punched')
    expect(hr.textContent).toMatch(/1 punch · 1 person · 0 of 1 ticked/)
    const confirm = await region("Confirm today's CNIC")
    expect(confirm.textContent).toMatch(/1 punch · 1 person · 0 of 1 ticked/)
    expect(confirm.textContent).toMatch(/Use today's CNIC .* for Sana Tariq · user 101 · TEST-3FL · 1 punch/)

    // Ticking everything that is left changes the part still to send, and nothing else.
    fireEvent.click(within(hr).getByLabelText(/^Select all/))
    fireEvent.click(within(confirm).getByLabelText(/^Select all/))
    expect(outcome().textContent).toMatch(/500 punches will be sent · 0 punches will be skipped/)
    expect(outcome().textContent).toMatch(/699 punches already saved in this send, and 2 punches skipped with them\./)
    expect(approveButton().textContent).toBe('Try again: approve and send 500 punches')

    // The full list says the same per punch. (The page has no layout in a test: give the list its height so its first lines are drawn.)
    const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('direct-send-punches') ? 288 : 0
    })
    try {
      const summary = within(dialog()).getByText('All 1,201 punches in this send')
      fireEvent.click(summary)
      const details = summary.closest('details') as HTMLDetailsElement
      if (!details.open) { details.open = true; fireEvent(details, new Event('toggle')) }
      const list = await within(dialog()).findByRole('list', { name: 'Selected punches' })
      const notes = (await within(list).findAllByRole('listitem')).slice(0, 3).map((item) => item.querySelector('small')?.textContent)
      expect(notes).toEqual(['Saved as skipped · HR confirmation not ticked', "Saved as skipped · Today's CNIC not ticked", 'Already saved in this send'])
      details.open = false; fireEvent(details, new Event('toggle'))
    } finally { height.mockRestore() }

    refuseSecond = false
    fireEvent.click(approveButton())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const sent = add.approvals()
    // The saved parts are not sent again; the part that failed goes with the two decisions made since.
    expect(sent.map((call) => (call.body.event_ids as number[])[0])).toEqual([1, 501, 1001, 501])
    expect(sent[0].body.cnic_choices).toEqual([])
    expect((sent[3].body.cnic_choices as Array<{ event_id: number; choice: string }>).map((item) => [item.event_id, item.choice]))
      .toEqual([[501, 'HR_CONFIRMED_CURRENT'], [502, 'CURRENT']])
    expect(page.clearSelection).toHaveBeenCalledTimes(1)
  })

  it('speaks of one saved punch as one', async () => {
    stubAdd({ approve: (body) => ((body.event_ids as number[])[0] === 1
      ? response({ detail: { code: 'SOURCE_MISSING', message: 'One of the selected punches is no longer saved.' } }, 409) : null) })
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={Array.from({ length: 501 }, (_, index) => index + 1)} />)
    openSend('Send 501 punches')
    await waitFor(() => expect(outcome().textContent).toMatch(/501 punches will be sent/))
    fillApproval()
    fireEvent.click(approveButton())
    const alert = await within(dialog()).findByRole('alert')
    expect(alert.textContent).toMatch(/1 punch in the other part is saved and keeps going to Oracle\./)
  })

  it('does not claim a part was not saved when ADD did not answer, and never shows the browser\'s own words', async () => {
    const ids = Array.from({ length: 1201 }, (_, index) => index + 1)
    let lost = true
    const add = stubAdd({
      approve: (body) => {
        // The connection drops during the second part: the request may or may not have reached ADD.
        if ((body.event_ids as number[])[0] === 501 && lost) throw new TypeError('Failed to fetch')
        return null
      },
    })
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={ids} />)
    openSend('Send 1,201 punches')
    await waitFor(() => expect(outcome().textContent).toMatch(/1,201 punches will be sent/))
    fillApproval()
    fireEvent.click(approveButton())
    const alert = await within(dialog()).findByRole('alert')
    expect(alert.textContent).toMatch(/ADD did not answer for part 2 of 3 \(500 punches\)\. It may or may not be saved\./)
    expect(alert.textContent).toMatch(/500 punches in the other part are saved and keep going to Oracle\. Press the button below to try again; ADD never saves a part twice\./)
    expect(alert.textContent).not.toMatch(/Failed to fetch|was not saved/)
    // Without a connection the third part is not tried.
    expect(add.approvals().map((call) => (call.body.event_ids as number[])[0])).toEqual([1, 501])

    lost = false
    fireEvent.click(approveButton())
    expect(await screen.findByText('Saved in 3 parts of up to 500 punches. The numbers are all parts together.')).toBeTruthy()
    const sent = add.approvals()
    expect(sent.map((call) => (call.body.event_ids as number[])[0])).toEqual([1, 501, 501, 1001])
    // The very same request under the same key: if ADD had saved it the first time, it answers with that run.
    expect(sent[2].body).toEqual(sent[1].body)
  })

  it('says the same for a send of one part, and for a check ADD did not answer', async () => {
    let lost = true
    const add = stubAdd({
      preview: (asked) => {
        if (lost) throw new TypeError('Failed to fetch')
        return asked.map((id) => check({ event_id: id }))
      },
      approve: () => { if (lost) throw new TypeError('Failed to fetch'); return null },
    })
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={[1, 2]} />)
    openSend('Send 2 punches')
    const unchecked = await within(dialog()).findByRole('alert')
    expect(unchecked.textContent).toMatch(/ADD could not check 2 punches \(ADD did not answer\.\)\./)
    expect(unchecked.textContent).not.toMatch(/Failed to fetch/)
    lost = false
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Check again' }))
    await waitFor(() => expect(outcome().textContent).toMatch(/2 punches will be sent · 0 punches will be skipped/))

    lost = true
    fillApproval()
    fireEvent.click(approveButton())
    const alert = await within(dialog()).findByRole('alert')
    expect(alert.textContent).toBe('ADD did not answer, so it is not known whether this approval was saved. Press the button to try again; ADD never saves the same approval twice.')
    lost = false
    fireEvent.click(approveButton())
    await screen.findByText('Preparing delivery')
    const sent = add.approvals()
    expect(sent).toHaveLength(2)
    expect(sent[1].body).toEqual(sent[0].body)
  })

  it('opens the full list of selected punches, naming punches beyond the loaded rows from ADD\'s answer', async () => {
    const rows = [
      noRecord(1, '101', 'Sana Tariq'),
      check({ event_id: 2, user_id: '777', display_name: 'Zubair Qazi', exclusion: 'CLOCK_INVALID', exclusion_reason: 'Refused.' }),
      check({ event_id: 3, user_id: '778', display_name: 'Maryam Lodhi' }),
    ]
    // Only punch 1 is a loaded row; 2 and 3 were selected beyond it. A punch named twice counts once.
    const add = stubAdd({ preview: () => rows })
    render(<DirectOrdsSend {...props()} selected={[event({ id: 1 })]} selectedIds={[1, 2, 3, 2]} />)
    openSend('Send 3 punches')
    await waitFor(() => outcome())
    expect(add.previews()[0].body.event_ids).toEqual([1, 2, 3])
    const summary = within(dialog()).getByText('All 3 punches in this send')
    expect(within(dialog()).queryByRole('list', { name: 'Selected punches' })).toBeNull()
    fireEvent.click(summary)
    const details = summary.closest('details') as HTMLDetailsElement
    if (!details.open) { details.open = true; fireEvent(details, new Event('toggle')) }
    const list = await within(dialog()).findByRole('list', { name: 'Selected punches' })
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent?.replace(/ · [^·]*2026[^·A-Z]*/, ' · ')).map((text) => text?.replace(/\s+/g, ' '))).toEqual([
      "Sana Tariq · user 101 · TEST-3FL · Skipped · Today's CNIC not ticked",
      'Zubair Qazi · user 777 · TEST-3FL · Skipped · Wrong time on the machine',
      'Maryam Lodhi · user 778 · TEST-3FL · Will be sent',
    ])
    // The list follows the decisions.
    fireEvent.click(within(await region("Confirm today's CNIC")).getByLabelText(/^Select all/))
    expect(within(list).getAllByRole('listitem')[0].textContent).toMatch(/Will be sent$/)
  })

  it('keeps a list of thousands light: only the lines on screen are in the page', async () => {
    const ids = Array.from({ length: 1201 }, (_, index) => index + 1)
    stubAdd()
    render(<DirectOrdsSend {...props()} selected={[]} selectedIds={ids} />)
    openSend('Send 1,201 punches')
    await waitFor(() => expect(outcome().textContent).toMatch(/1,201 punches will be sent/))
    const summary = within(dialog()).getByText('All 1,201 punches in this send')
    fireEvent.click(summary)
    const details = summary.closest('details') as HTMLDetailsElement
    if (!details.open) { details.open = true; fireEvent(details, new Event('toggle')) }
    const list = await within(dialog()).findByRole('list', { name: 'Selected punches' })
    const shown = within(list).queryAllByRole('listitem')
    expect(shown.length).toBeLessThan(100)
    // No line in it can take the focus, so the scrolling box itself does: the keyboard can scroll it.
    const scroller = within(dialog()).getByRole('group', { name: 'All punches in this send' })
    expect(scroller.getAttribute('tabindex')).toBe('0')
    expect(scroller.contains(list)).toBe(true)
    // The list is as tall as all its lines, and each line knows its place among all of them.
    expect(list.style.height).toBe(`${1201 * 36}px`)
    for (const item of shown) expect(item.getAttribute('aria-setsize')).toBe('1201')
  })

  it('sends one punch from its own row without touching the selection', async () => {
    const add = stubAdd({ preview: (asked) => asked.map((id) => check({ event_id: id })) })
    const page = props()
    const row = event({ id: 44, event_uid: 'e-44' })
    const view = render(<DirectOrdsSend {...page} selected={[event({ id: 1 })]} selectedIds={[1, 2, 3]} single={row} />)
    view.rerender(<DirectOrdsSend {...page} openRequest={1} selected={[event({ id: 1 })]} selectedIds={[1, 2, 3]} single={row} />)
    expect(within(dialog()).getByRole('heading', { name: 'Send 1 punch to Oracle' })).toBeTruthy()
    await waitFor(() => expect(outcome().textContent).toMatch(/1 punch will be sent · 0 punches will be skipped/))
    expect(add.previews()[0].body.event_ids).toEqual([44])
    fillApproval()
    fireEvent.click(approveButton())
    await screen.findByText('Preparing delivery')
    expect(add.approvals()[0].body.event_ids).toEqual([44])
    expect(page.clearSelection).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Send 3 punches' })).toBeTruthy()
  })

  it('lists only runs a person approved, and names skipped punches in plain words', async () => {
    const add = stubAdd()
    render(<DirectOrdsSend {...props()} selected={[]} />)
    expect((screen.getByRole('button', { name: 'Send selected punches' }) as HTMLButtonElement).disabled).toBe(true)
    const summary = screen.getByText('Saved Oracle send runs')
    fireEvent.click(summary)
    const details = summary.closest('details') as HTMLDetailsElement
    if (!details.open) { details.open = true; fireEvent(details, new Event('toggle')) }
    const saved = await screen.findByRole('button', { name: /2 punches · 2 confirmed/ })
    // The automatic releaser's own runs would crowd this list out.
    expect(add.calls.filter((call) => call.path.startsWith(`${ROOT}?`)).map((call) => call.path)).toEqual([`${ROOT}?exclude_automatic=true&limit=30`])

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).includes('/items')
      ? response({ rows: [
        { item_id: 'a', attendance_event_id: 5, status: 'SKIPPED', reason: 'Source Changed', error_code: 'SOURCE_CHANGED' },
        { item_id: 'b', attendance_event_id: 6, status: 'SKIPPED', reason: 'Kept exactly as ADD saved it.', error_code: 'CODE_WITHOUT_WORDS' },
        { item_id: 'c', attendance_event_id: 7, status: 'CONFIRMED', reason: null, error_code: null },
      ], next_cursor: null })
      : response(savedRun('by-hand', 3, { status: 'COMPLETED', confirmed: 1, skipped: 2, ready: 0 })))))
    fireEvent.click(saved)
    const results = (await screen.findByText('See punch results')).closest('details') as HTMLElement
    expect(within(results).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Punch 5: Skipped · Changed while ADD was checking',
      'Punch 6: Skipped · Kept exactly as ADD saved it.',
      'Punch 7: Confirmed',
    ])
  })
})
