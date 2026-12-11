import { describe, expect, it } from 'vitest'
import {
  asHoldGroup,
  hasHoldWords,
  HOLD_CODES,
  HOLD_GROUP_ORDER,
  HOLD_GROUPS_FOR_A_PERSON,
  HOLD_REVIEW_WORDS,
  holdGroupWords,
  holdWords,
  hrReleaseOffered,
  serverSentence,
  type HoldGroup,
} from './holdReasons'

// The group table of docs/attendance-clarity.md (section 3.4), as the server groups the codes.
const CONTRACT: Record<HoldGroup, string[]> = {
  DECIDE: ['CNIC_CHOICE_REQUIRED', 'PUNCH_TIME_CNIC_HELD_BY_OTHER'],
  HR: ['CNIC_CONFLICT'],
  FIX: ['IDENTITY_CONFLICT_UNRESOLVED', 'CNIC_MISSING', 'UNKNOWN_USER'],
  WAIT: [
    'SOURCE_CHANGED', 'CNIC_CHOICE_STALE', 'AUTO_RELEASE_PENDING', 'ALREADY_DELIVERING',
    'TERMINAL_NEWEST_RECORD_UNCONFIRMED', 'PUNCH_TIME_CNIC_DIFFERS',
  ],
  NEVER: ['CLOCK_INVALID', 'TIME_IMPOSSIBLE', 'INVALID_EVENT_UID'],
  DONE: ['SUPERSEDED', 'AUTO_RELEASED', 'ALREADY_CONFIRMED'],
  TECH: [
    'PREVIOUS_POST_UNCERTAIN', 'PUNCH_TIME_RECORDS_TOO_MANY', 'PUNCH_TIME_CNIC_UNREADABLE',
    'PUNCH_TIME_NAME_MISSING', 'SOURCE_MISSING',
    // Saved by the automatic release itself (attendance_hold_reasons.CHECK_FAILED / STILL_WAITING).
    'CHECK_FAILED', 'STILL_WAITING',
  ],
}
// Codes the server has no group for, so it files them under the technical check:
// a skip without a saved reason, and what a stopped approval is recorded with.
const STOPPED_OR_UNNAMED = [
  'UNKNOWN', 'APPROVAL_PAYLOAD_UNREADABLE', 'BLOCKED_IDENTITY', 'WAITING_FOR_SNAPSHOT', 'EVIDENCE_CHANGED',
  'ORACLE_CONFLICT', 'ORACLE_REJECTED', 'LEGACY_SOURCE_MISSING', 'LEGACY_SOURCE_CONFLICT',
  'LEGACY_SOURCE_AMBIGUOUS', 'QUARANTINED_IDENTITY_CONFLICT', 'QUARANTINED_ORDS_REJECTED',
  'QUARANTINED_INVALID_DEVICE_TIME', 'QUARANTINED_MISSING_TERMINAL_PROVENANCE', 'QUARANTINED_IDENTITY_REUSE',
]
const GROUPS = Object.keys(CONTRACT) as HoldGroup[]
const TABLE = GROUPS.flatMap((group) => CONTRACT[group].map((code) => [code, group] as const))

// Words office staff do not use. "terminal" is "machine" on these screens.
const JARGON = /\b(evidence|snapshot|provenance|digest|uid|terminal|payload|idempoten\w*|quarantin\w*|ords|ack(ed)?|sync(ed)? cnic)\b/i
const RAW_CODE = /[A-Z][A-Z0-9]*_[A-Z0-9_]+/
const sentences = (text: string) => text.split(/(?<=[.!?])\s+(?=[A-Z"'])/).filter(Boolean)

const expectPlain = (text: string, where: string) => {
  expect(text.trim(), where).toBe(text)
  expect(text.length, where).toBeGreaterThan(0)
  expect(text, where).not.toContain('_')
  expect(text, where).not.toMatch(RAW_CODE)
  expect(text, where).not.toMatch(JARGON)
}

describe('plain words for held punches', () => {
  it.each(TABLE)('%s has its own words in group %s', (code, group) => {
    expect(hasHoldWords(code)).toBe(true)
    expect(HOLD_CODES).toContain(code)
    expect(holdWords(code).group).toBe(group)
  })

  it.each(STOPPED_OR_UNNAMED)('%s has its own words and stays a technical check, as on the server', (code) => {
    expect(hasHoldWords(code)).toBe(true)
    expect(holdWords(code).group).toBe('TECH')
  })

  it('says each reason in a short title, one sentence why and one sentence what to do', () => {
    for (const code of HOLD_CODES) {
      const words = holdWords(code)
      expectPlain(words.title, `${code} title`)
      expectPlain(words.why, `${code} why`)
      expectPlain(words.todo, `${code} todo`)
      expect(words.title.length, `${code} title`).toBeLessThanOrEqual(50)
      expect(words.title, `${code} title`).not.toMatch(/[.!?]$/)
      expect(sentences(words.why), `${code} why`).toHaveLength(1)
      expect(sentences(words.todo), `${code} todo`).toHaveLength(1)
      expect(words.why, `${code} why`).toMatch(/\.$/)
      expect(words.todo, `${code} todo`).toMatch(/\.$/)
      expect(words.why.length, `${code} why`).toBeLessThanOrEqual(130)
      expect(words.todo.length, `${code} todo`).toBeLessThanOrEqual(130)
    }
  })

  it('never offers a button for a reason that needs nothing from a person', () => {
    for (const code of [...CONTRACT.WAIT, ...CONTRACT.DONE]) {
      expect(holdWords(code).action, code).toBe('NONE')
      expect(holdWords(code).todo, code).toMatch(/^Nothing to do/)
    }
    for (const code of CONTRACT.FIX) expect(holdWords(code).action, code).toBe('OPEN_USERS')
    for (const code of [...CONTRACT.DECIDE, ...CONTRACT.HR]) expect(holdWords(code).action, code).toBe('SHOW_PUNCHES')
  })

  it('gives an unknown or missing code the technical-check words', () => {
    const fallback = holdWords('SOMETHING_NEW')
    expect(fallback.group).toBe('TECH')
    expect(fallback.title).toBe('Needs a technical check')
    expectPlain(fallback.why, 'fallback why')
    expectPlain(fallback.todo, 'fallback todo')
    expect(holdWords(null)).toEqual(fallback)
    expect(holdWords(undefined)).toEqual(fallback)
    expect(holdWords('')).toEqual(fallback)
    // A property every object has is not a code.
    expect(holdWords('constructor')).toEqual(fallback)
    expect(holdWords('toString')).toEqual(fallback)
    expect(hasHoldWords('SOMETHING_NEW')).toBe(false)
    expect(hasHoldWords('constructor')).toBe(false)
  })

  it('has plain words and a button label for every group, shown in the order a person can act', () => {
    expect(HOLD_GROUP_ORDER).toEqual(['DECIDE', 'HR', 'FIX', 'TECH', 'NEVER', 'WAIT'])
    expect(HOLD_GROUPS_FOR_A_PERSON).toEqual(['DECIDE', 'HR', 'FIX', 'TECH'])
    for (const group of GROUPS) {
      const words = holdGroupWords(group)
      expect(words.group).toBe(group)
      expectPlain(words.title, `${group} title`)
      expectPlain(words.summary, `${group} summary`)
      expectPlain(words.todo, `${group} todo`)
      expectPlain(words.actionLabel, `${group} button`)
      expect(sentences(words.summary), `${group} summary`).toHaveLength(1)
      expect(sentences(words.todo), `${group} todo`).toHaveLength(1)
    }
    expect(holdGroupWords('DECIDE').actionLabel).toBe('Review and release these')
    expect(holdGroupWords('HR').actionLabel).toBe('Show these punches')
    expect(holdGroupWords('FIX').actionLabel).toBe('Show these punches')
    expect(holdGroupWords('TECH').actionLabel).toBe('Show')
    expect(holdGroupWords('NEVER').actionLabel).toBe('Show')
    expect(holdGroupWords('WAIT').action).toBe('NONE')
    expect(holdGroupWords('nonsense' as HoldGroup).group).toBe('TECH')
  })

  it('tells the same steps for a punch a person can release as the send box asks for', () => {
    // The send box has Select all only where today's CNIC is confirmed; where the CNIC changed it asks per person.
    for (const todo of [holdGroupWords('DECIDE').todo, holdWords('CNIC_CHOICE_REQUIRED').todo]) {
      expect(todo).toMatch(/check the names, press Select all, choose a CNIC where the send box asks for one, and send them\.$/)
      expect(todo).not.toMatch(/HR/)
    }
  })

  it('never promises the "HR confirmed" tick on an ADD that does not offer that release', () => {
    const here = holdWords('CNIC_CONFLICT')
    const notHere = holdWords('CNIC_CONFLICT', { hrRelease: false })
    expect(here.todo).toMatch(/tick "HR confirmed" and send them\.$/)
    expect(holdWords('CNIC_CONFLICT', { hrRelease: true })).toEqual(here)
    expect(holdWords('CNIC_CONFLICT', {})).toEqual(here)
    // The same reason under the same name, so lists that group by title stay one line.
    expect(notHere).toMatchObject({ group: 'HR', title: here.title, why: here.why, action: 'SHOW_PUNCHES' })
    expect(notHere.todo).toBe('Ask HR who punched and give the answer to IT; ADD cannot send these punches from here.')
    expect(notHere.todo).not.toMatch(/tick|HR confirmed|open/i)
    expectPlain(notHere.todo, 'conflict without the HR release')
    expect(sentences(notHere.todo)).toHaveLength(1)

    const group = holdGroupWords('HR', { hrRelease: false })
    expect(group).toMatchObject({ group: 'HR', title: 'Ask HR who punched', action: 'SHOW_PUNCHES', actionLabel: 'Show these punches' })
    expect(group.todo).toBe(notHere.todo)
    expect(group.title).not.toMatch(/release/)
    expect(holdGroupWords('HR', { hrRelease: true })).toEqual(holdGroupWords('HR'))
    // No other reason or group changes with it.
    for (const code of HOLD_CODES.filter((item) => item !== 'CNIC_CONFLICT')) expect(holdWords(code, { hrRelease: false }), code).toEqual(holdWords(code))
    for (const other of GROUPS.filter((item) => item !== 'HR')) expect(holdGroupWords(other, { hrRelease: false }), other).toEqual(holdGroupWords(other))
    expect(holdWords('SOMETHING_NEW', { hrRelease: false })).toEqual(holdWords('SOMETHING_NEW'))
  })

  it('reads from ADD\'s own sentence whether the "HR confirmed" release is offered', () => {
    // Switched off: ADD says the punch cannot be sent from ADD.
    expect(hrReleaseOffered("ADD's records show another CNIC or another person on this user ID around the time of the punch, so ADD cannot tell who punched. It cannot be sent from ADD; ask HR who punched and give the answer to IT.")).toBe(false)
    // An ADD from before the release existed.
    expect(hrReleaseOffered('It is never sent by hand; confirm with HR who punched. The punch stays saved and held in ADD.')).toBe(false)
    // Offered: ADD's default.
    expect(hrReleaseOffered('Ask HR who punched, then send the punch by hand and tick that HR confirmed it.')).toBe(true)
    expect(hrReleaseOffered('')).toBe(true)
    expect(hrReleaseOffered(null)).toBe(true)
    expect(hrReleaseOffered(undefined)).toBe(true)
  })

  it('keeps a real server sentence for a code without words, and never a code written out as words', () => {
    expect(serverSentence('NEW_CODE', 'ADD found something it has not seen before.')).toBe('ADD found something it has not seen before.')
    // An older ADD answers an unknown code with the code in title case.
    expect(serverSentence('SOURCE_GONE', 'Source Gone')).toBe('')
    expect(serverSentence('SOURCE_GONE', 'Source gone.')).toBe('')
    expect(serverSentence('NEW_CODE', 'Unfinished')).toBe('')
    expect(serverSentence('NEW_CODE', '')).toBe('')
    expect(serverSentence('NEW_CODE', null)).toBe('')
    // A code with words never needs the server's sentence.
    expect(serverSentence('CNIC_CONFLICT', 'It is never sent by hand; confirm with HR who punched.')).toBe('')
  })

  it('accepts only the server group names it knows', () => {
    for (const group of GROUPS) expect(asHoldGroup(group)).toBe(group)
    expect(asHoldGroup('decide')).toBeNull()
    expect(asHoldGroup('constructor')).toBeNull()
    expect(asHoldGroup(undefined)).toBeNull()
    expect(asHoldGroup(7)).toBeNull()
  })

  it('has plain words for an approval that was sent, then stopped', () => {
    expect(HOLD_REVIEW_WORDS.title).toBe('Sent, then stopped')
    expectPlain(HOLD_REVIEW_WORDS.why, 'review why')
    expectPlain(HOLD_REVIEW_WORDS.todo, 'review todo')
    expect(sentences(HOLD_REVIEW_WORDS.why)).toHaveLength(1)
    expect(sentences(HOLD_REVIEW_WORDS.todo)).toHaveLength(1)
  })
})
