// Why a punch is held and what to do about it, in plain words for office staff.
//
// One dictionary for the automatic-release panel, the attendance rows and the
// send dialog, so the same reason never reads three different ways. The codes
// are the skip and exclusion codes ADD's direct send checks answer with; the
// groups match attendance_hold_reasons.py on the server.
//
// Wording rules: a short title, one sentence for why the punch is held and one
// sentence for what to do now. No code names and no technical words: say
// punch, machine, ADD, Oracle, HR and the Users page.

export type HoldGroup = 'DECIDE' | 'HR' | 'FIX' | 'WAIT' | 'NEVER' | 'TECH' | 'DONE'
export type HoldAction = 'SHOW_PUNCHES' | 'OPEN_USERS' | 'NONE'

export interface HoldWords {
  group: HoldGroup
  /** A short name for the reason. */
  title: string
  /** One sentence: why the punch is held. */
  why: string
  /** One sentence: what to do now. */
  todo: string
  action: HoldAction
}

export interface HoldGroupWords {
  group: HoldGroup
  title: string
  summary: string
  todo: string
  action: HoldAction
  actionLabel: string
}

/** What the ledger should show when a panel button is pressed. */
export interface HoldListTarget {
  /** A group key in lower case ("decide", "hr", "fix", "wait", "never", "tech", "any") or an exact code. */
  skip?: string
  /** Punches whose automatic approval was sent, then stopped. */
  review?: boolean
}

/**
 * `hrRelease: false` asks for the words of an ADD that does not offer the
 * "HR confirmed" release (it is switched off, or it is an older ADD): there a
 * punch with another person or CNIC on record cannot be sent from ADD at all.
 */
export interface HoldWordOptions {
  hrRelease?: boolean
}

/** The order groups are shown in: what a person can act on first. */
export const HOLD_GROUP_ORDER: HoldGroup[] = ['DECIDE', 'HR', 'FIX', 'TECH', 'NEVER', 'WAIT']

/** The groups where a punch waits for a person, not for ADD. */
export const HOLD_GROUPS_FOR_A_PERSON: HoldGroup[] = ['DECIDE', 'HR', 'FIX', 'TECH']

const GROUPS: Record<HoldGroup, HoldGroupWords> = {
  DECIDE: {
    group: 'DECIDE', title: 'You can release these now',
    summary: 'ADD did not choose a CNIC by itself for these punches.',
    todo: 'Open them, check the names, press Select all, choose a CNIC where the send box asks for one, and send them.',
    action: 'SHOW_PUNCHES', actionLabel: 'Review and release these',
  },
  HR: {
    group: 'HR', title: 'Ask HR who punched, then release',
    summary: 'ADD\'s records show another person or another CNIC on the same user ID around the punch.',
    todo: 'Ask HR who punched, then open them, tick "HR confirmed" and send them.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show these punches',
  },
  FIX: {
    group: 'FIX', title: 'Fix the person on the Users page first',
    summary: 'The person on the machine has no CNIC, or shares a CNIC with someone else.',
    todo: 'Correct the person on the Users page; ADD then sends these punches by itself.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show these punches',
  },
  TECH: {
    group: 'TECH', title: 'Needs a technical check',
    summary: 'ADD could not read everything it needs to be sure about these punches.',
    todo: 'Tell IT; the punches stay saved in ADD.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show',
  },
  NEVER: {
    group: 'NEVER', title: 'Can never be sent',
    summary: 'These punches have a wrong time, or a punch number Oracle refuses.',
    todo: 'Nothing to release; they are kept in ADD for the record.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show',
  },
  WAIT: {
    group: 'WAIT', title: 'Nothing to do',
    summary: 'Something changed while ADD was checking these punches.',
    todo: 'Nothing to do: ADD checks them again by itself.',
    action: 'NONE', actionLabel: 'Show',
  },
  DONE: {
    group: 'DONE', title: 'Already sent',
    summary: 'Oracle already has these punches, or they are on their way.',
    todo: 'Nothing to do.',
    action: 'NONE', actionLabel: 'Show',
  },
}

// The same group on an ADD without the "HR confirmed" release: nothing here promises a tick that is not offered.
const HR_GROUP_NOT_HERE: HoldGroupWords = {
  ...GROUPS.HR, title: 'Ask HR who punched',
  todo: 'Ask HR who punched and give the answer to IT; ADD cannot send these punches from here.',
}

const word = (group: HoldGroup, title: string, why: string, todo: string, action: HoldAction = 'SHOW_PUNCHES'): HoldWords => (
  { group, title, why, todo, action }
)

const AGAIN = 'Nothing to do: ADD checks it again by itself.'
const TELL_IT = 'Tell IT; the punch stays saved in ADD.'
const TRY_LATER = 'Nothing to do now: ADD tries it again later; tell IT if it stays here.'
const SEND_AGAIN = 'Open the punch and send it again; if it cannot be ticked, tell IT.'
const CLOCK = 'Nothing to release; tell IT so the clock of the machine is corrected.'

const stopped = word('TECH', 'Sent, then stopped',
  'ADD started sending this punch, then the details of the person changed, so it stopped and kept the punch.', SEND_AGAIN)
const oracleDiffers = word('TECH', 'Oracle has this punch with other details',
  'Oracle already holds this punch with details that are different from ADD.',
  'Ask IT to compare the Oracle record with ADD before anything is sent again.')
const oracleRefused = word('TECH', 'Oracle refused the punch',
  'Oracle answered that it cannot accept this punch.', TELL_IT)
const oldNumber = word('TECH', 'Old punch number needs repair',
  'This punch has an old kind of number, and ADD could not match it to one record in Oracle.',
  'Tell IT; the punch is kept in ADD for repair.')

const WORDS: Record<string, HoldWords> = {
  // You can release these now.
  CNIC_CHOICE_REQUIRED: word('DECIDE', 'Needs your OK on the CNIC',
    'ADD cannot prove by itself who used this user ID on the day of the punch, so it did not choose a CNIC.',
    'Open these punches, check the names, press Select all, choose a CNIC where the send box asks for one, and send them.'),
  PUNCH_TIME_CNIC_HELD_BY_OTHER: word('DECIDE', 'The old CNIC is now on another person',
    'On the day of the punch this user ID had a CNIC that another person on the machine has today.',
    'Ask HR who punched, then open the punch, choose the right CNIC and send it.'),

  // Ask HR who punched.
  CNIC_CONFLICT: word('HR', 'Another person or CNIC shows on this user ID',
    'Around the time of the punch, ADD\'s records show another CNIC or another person on this user ID.',
    'Ask HR who punched; if it was today\'s person, open the punches, tick "HR confirmed" and send them.'),

  // Fix the person first.
  IDENTITY_CONFLICT_UNRESOLVED: word('FIX', 'Two people have the same CNIC',
    'Two people on the same machine have one CNIC, so ADD cannot tell whose punch it is.',
    'On the Users page, correct the CNIC or confirm they are the same person; ADD then sends the punches by itself.', 'OPEN_USERS'),
  CNIC_MISSING: word('FIX', 'The person has no CNIC',
    'The person on the machine has no CNIC that ADD can read.',
    'Add the CNIC on the Users page; ADD then sends the punches by itself.', 'OPEN_USERS'),
  UNKNOWN_USER: word('FIX', 'The person is not on the machine',
    'This user ID is not on the machine now, or two people share it, so ADD does not know whose punch it is.',
    'Add the person again on the machine itself with the same user ID and sync; if the person has left, use Users, Historical backlog.', 'OPEN_USERS'),

  // Nothing to do: ADD tries again by itself.
  SOURCE_CHANGED: word('WAIT', 'Changed while ADD was checking',
    'The punch or the details of the person changed between the check and the send.', AGAIN, 'NONE'),
  CNIC_CHOICE_STALE: word('WAIT', 'Changed while ADD was checking',
    'ADD\'s records for this punch changed after the check.', AGAIN, 'NONE'),
  AUTO_RELEASE_PENDING: word('WAIT', 'ADD is about to send it',
    'ADD\'s normal check sends this punch the next time it reads the people from the machine.',
    'Nothing to do: it goes by itself, normally within 15 minutes.', 'NONE'),
  ALREADY_DELIVERING: word('WAIT', 'Another approval has this punch',
    'Another approval already has this punch: it may be on its way to Oracle, or that approval has not finished yet.',
    AGAIN, 'NONE'),
  TERMINAL_NEWEST_RECORD_UNCONFIRMED: word('WAIT', 'The machine has not confirmed this punch yet',
    'It is the newest punch read from the machine, and the machine may still change it.',
    'Nothing to do: ADD sends it once the machine confirms it, unless an alert asks HR to check it.', 'NONE'),
  PUNCH_TIME_CNIC_DIFFERS: word('WAIT', 'New information arrived',
    'After ADD approved this punch, new information about this user ID arrived, so ADD stopped to be safe.', AGAIN, 'NONE'),

  // Can never be sent.
  CLOCK_INVALID: word('NEVER', 'Wrong time on the machine',
    'The clock of the machine was wrong, so the time of the punch cannot be trusted.', CLOCK),
  TIME_IMPOSSIBLE: word('NEVER', 'Impossible punch time',
    'The punch time is impossible: it is before 2010, or later than the moment ADD read it.', CLOCK),
  INVALID_EVENT_UID: word('NEVER', 'Old punch number Oracle cannot accept',
    'This punch has an old kind of number that Oracle refuses.',
    'Nothing to do here; the punch is kept in ADD for IT to repair.'),

  // Already handled another way.
  SUPERSEDED: word('DONE', 'Already sent', 'A later approval by a person sent this punch.', 'Nothing to do.', 'NONE'),
  AUTO_RELEASED: word('DONE', 'Already sent', 'ADD\'s normal check sent this punch.', 'Nothing to do.', 'NONE'),
  ALREADY_CONFIRMED: word('DONE', 'Already in Oracle', 'Oracle already has this punch.', 'Nothing to do.', 'NONE'),

  // Needs a technical check.
  PREVIOUS_POST_UNCERTAIN: word('TECH', 'May already be in Oracle under another person',
    'An earlier try may have reached Oracle with a different CNIC.',
    'Ask IT to check the Oracle record before anything is sent again.'),
  PUNCH_TIME_RECORDS_TOO_MANY: word('TECH', 'Too many records to check',
    'ADD holds too many records for this user ID around the punch time to check them all.', TELL_IT),
  PUNCH_TIME_CNIC_UNREADABLE: word('TECH', 'A saved CNIC cannot be read',
    'ADD cannot read the CNIC it saved for the time of the punch.', TELL_IT),
  PUNCH_TIME_NAME_MISSING: word('TECH', 'No name for the CNIC',
    'ADD has no name for the CNIC it saved for the time of the punch.', TELL_IT),
  SOURCE_MISSING: word('TECH', 'The machine is missing in ADD',
    'ADD no longer has the machine this punch came from.', TELL_IT),
  // Saved by the automatic release itself: its own check of the punch stopped on an error,
  // or a reason that normally clears by itself did not clear after several checks.
  CHECK_FAILED: word('TECH', 'ADD could not finish the check',
    'An unexpected error stopped ADD while it was checking this punch.', TRY_LATER),
  STILL_WAITING: word('TECH', 'Still waiting after several checks',
    'ADD checked this punch several times and each time it was still waiting for something that normally clears by itself.',
    TRY_LATER),
  UNKNOWN: word('TECH', 'No reason was saved',
    'ADD skipped this punch and did not save why.', TELL_IT),

  // An approval that was sent, then stopped. ADD records these with the
  // state the punch went back to, or with what Oracle answered.
  APPROVAL_PAYLOAD_UNREADABLE: word('TECH', 'The saved approval cannot be read',
    'ADD cannot read the approval it saved for this punch.', SEND_AGAIN),
  BLOCKED_IDENTITY: stopped,
  WAITING_FOR_SNAPSHOT: stopped,
  EVIDENCE_CHANGED: oracleDiffers,
  ORACLE_CONFLICT: oracleDiffers,
  QUARANTINED_IDENTITY_CONFLICT: oracleDiffers,
  ORACLE_REJECTED: oracleRefused,
  QUARANTINED_ORDS_REJECTED: oracleRefused,
  LEGACY_SOURCE_MISSING: oldNumber,
  LEGACY_SOURCE_CONFLICT: oldNumber,
  LEGACY_SOURCE_AMBIGUOUS: oldNumber,
  QUARANTINED_INVALID_DEVICE_TIME: word('TECH', 'Stopped for a wrong punch time',
    'ADD stopped this punch because its time cannot be right.',
    'Tell IT so the clock of the machine is checked.'),
  QUARANTINED_MISSING_TERMINAL_PROVENANCE: word('TECH', 'ADD is not sure which machine it came from',
    'ADD could not confirm which machine recorded this punch.', TELL_IT),
  QUARANTINED_IDENTITY_REUSE: word('TECH', 'The user ID may belong to another person now',
    'ADD saw signs that this user ID was given to a different person.',
    'Ask HR who used this user ID on that day, then tell IT.'),
}

const FALLBACK: HoldWords = word('TECH', 'Needs a technical check',
  'ADD could not be sure about this punch.', TELL_IT)

// Another person or CNIC on record, on an ADD without the "HR confirmed" release.
const HR_NOT_HERE: HoldWords = {
  ...WORDS.CNIC_CONFLICT,
  todo: 'Ask HR who punched and give the answer to IT; ADD cannot send these punches from here.',
}

/** Words for one skip / exclusion code; unknown codes get the technical-check words. */
export function holdWords(code: string | null | undefined, options?: HoldWordOptions): HoldWords {
  if (code === 'CNIC_CONFLICT' && options?.hrRelease === false) return HR_NOT_HERE
  return (code && Object.hasOwn(WORDS, code) && WORDS[code]) || FALLBACK
}

export function holdGroupWords(group: HoldGroup, options?: HoldWordOptions): HoldGroupWords {
  if (group === 'HR' && options?.hrRelease === false) return HR_GROUP_NOT_HERE
  return GROUPS[group] || GROUPS.TECH
}

/**
 * Whether this ADD offers the "HR confirmed" release, read from its own
 * sentence for a punch with another person or CNIC on record. With the option
 * switched off ADD says the punch cannot be sent from ADD; an ADD from before
 * the option says it is never sent by hand. Any other sentence, or none, means
 * the option is offered (ADD's default).
 */
export const hrReleaseOffered = (sentence: string | null | undefined): boolean => (
  !/cannot be sent from ADD|never sent by hand/i.test(sentence || '')
)

/** Every code this dictionary has its own words for. */
export const HOLD_CODES = Object.keys(WORDS)

/** True when the dictionary has its own words for the code (not the fallback). */
export const hasHoldWords = (code: string | null | undefined): boolean => Boolean(code && Object.hasOwn(WORDS, code))

/**
 * A sentence the server sent for a code this dictionary has no words for,
 * shown beside the technical-check words as a note for IT. Empty for a code
 * that has words, and for a "sentence" that is only the code written out
 * ("Source Changed"), which an older ADD sends.
 */
export function serverSentence(code: string | null | undefined, sentence: string | null | undefined): string {
  const text = (sentence || '').trim()
  if (hasHoldWords(code) || !/\s/.test(text) || !/[.!?]$/.test(text)) return ''
  return text.replace(/[.!?]$/, '').replace(/\s+/g, '_').toUpperCase() === code ? '' : text
}

/** A group name the server sent, or null when it is not one of ours. */
export const asHoldGroup = (value: unknown): HoldGroup | null => (
  typeof value === 'string' && Object.hasOwn(GROUPS, value) ? value as HoldGroup : null
)

/** The automatic approval that was sent, then stopped: its own card in the panel. */
export const HOLD_REVIEW_WORDS: { title: string; why: string; todo: string } = {
  title: 'Sent, then stopped',
  why: 'ADD started sending these punches, then something changed or Oracle answered differently, so it stopped.',
  todo: 'Open them; if a punch can be ticked, send it again, and if not, tell IT.',
}
