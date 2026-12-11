// Why a punch is held and what to do about it, in plain words for office staff.
//
// One dictionary for the automatic-release panel, the attendance rows and the
// send dialog, so the same reason never reads three different ways. The codes
// are the skip and exclusion codes ADD's direct send checks answer with; the
// groups match attendance_hold_reasons.py on the server.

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

/** The order groups are shown in: what a person can act on first. */
export const HOLD_GROUP_ORDER: HoldGroup[] = ['DECIDE', 'HR', 'FIX', 'TECH', 'NEVER', 'WAIT']

const GROUPS: Record<HoldGroup, HoldGroupWords> = {
  DECIDE: {
    group: 'DECIDE', title: 'You can release these now',
    summary: 'ADD did not pick a CNIC by itself for these punches.',
    todo: 'Open them, check the names, select all and send.',
    action: 'SHOW_PUNCHES', actionLabel: 'Review and release these',
  },
  HR: {
    group: 'HR', title: 'Ask HR who punched, then release',
    summary: 'ADD\'s records show another person or CNIC on this user ID around the punch.',
    todo: 'Ask HR who punched. Then open them, tick "HR confirmed" and send.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show these punches',
  },
  FIX: {
    group: 'FIX', title: 'Fix the person in Users first',
    summary: 'The person on the machine is missing a CNIC or shares one with someone else.',
    todo: 'Correct the person in Users. ADD then sends these punches by itself.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show these punches',
  },
  TECH: {
    group: 'TECH', title: 'Needs a technical check',
    summary: 'ADD could not read everything it needs to be sure about these punches.',
    todo: 'Tell IT. The punches stay saved in ADD.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show these punches',
  },
  NEVER: {
    group: 'NEVER', title: 'Cannot be sent',
    summary: 'These punches have a wrong time or a number Oracle refuses.',
    todo: 'Nothing to release. They are kept for the record.',
    action: 'SHOW_PUNCHES', actionLabel: 'Show',
  },
  WAIT: {
    group: 'WAIT', title: 'Nothing to do',
    summary: 'Something changed while ADD was checking these punches.',
    todo: 'ADD checks them again by itself.',
    action: 'NONE', actionLabel: 'Show',
  },
  DONE: {
    group: 'DONE', title: 'Already sent',
    summary: 'Oracle already has these punches, or they are on their way.',
    todo: 'Nothing to do.',
    action: 'NONE', actionLabel: 'Show',
  },
}

const word = (group: HoldGroup, title: string, why: string, todo: string, action: HoldAction = 'SHOW_PUNCHES'): HoldWords => (
  { group, title, why, todo, action }
)

const WORDS: Record<string, HoldWords> = {
  CNIC_CHOICE_REQUIRED: word('DECIDE', 'Needs your OK on the CNIC',
    'ADD has no saved record of who had this user ID on the day of the punch, so it did not pick a CNIC by itself.',
    'Check the name, then select the punches and send them with today\'s CNIC.'),
  PUNCH_TIME_CNIC_HELD_BY_OTHER: word('DECIDE', 'The old CNIC now belongs to another user',
    'The CNIC this user ID had on the day of the punch is on a different user today.',
    'Ask HR who punched. Then open the punch, choose the CNIC and send.'),
  CNIC_CONFLICT: word('HR', 'Another person or CNIC appears on this user ID',
    'Around the time of the punch, ADD\'s records show a different CNIC or a different person on this user ID.',
    'Ask HR who punched. If it was today\'s person, tick "HR confirmed" and send.'),
  IDENTITY_CONFLICT_UNRESOLVED: word('FIX', 'Two users have the same CNIC',
    'Two users on the same machine share one CNIC, so ADD cannot tell whose punch it is.',
    'Open Users for that machine and correct the CNIC, or confirm they are the same person.', 'OPEN_USERS'),
  CNIC_MISSING: word('FIX', 'The person has no CNIC',
    'The person on the machine has no CNIC that ADD can read.',
    'Add the CNIC in Users. ADD then sends these punches by itself.', 'OPEN_USERS'),
  UNKNOWN_USER: word('FIX', 'The person is not on the machine',
    'This user ID is not on the machine now, so ADD does not know whose punch it is.',
    'Add the person again on the machine or in Users.', 'OPEN_USERS'),
  SOURCE_CHANGED: word('WAIT', 'Changed while ADD was checking',
    'The punch or the person\'s details changed between the check and the send.',
    'Nothing to do. ADD checks it again by itself.', 'NONE'),
  CNIC_CHOICE_STALE: word('WAIT', 'Changed while ADD was checking',
    'ADD\'s records for this punch changed after the check.',
    'Nothing to do. ADD checks it again by itself.', 'NONE'),
  AUTO_RELEASE_PENDING: word('WAIT', 'ADD is about to send it',
    'ADD\'s normal check will release this punch at the next user sync.',
    'Nothing to do.', 'NONE'),
  ALREADY_DELIVERING: word('WAIT', 'On its way to Oracle',
    'This punch is being sent to Oracle now.',
    'Nothing to do.', 'NONE'),
  TERMINAL_NEWEST_RECORD_UNCONFIRMED: word('WAIT', 'The machine has not confirmed this punch yet',
    'It was read from the machine\'s newest record, which may not be final.',
    'Nothing to do. ADD sends it once the machine confirms it.', 'NONE'),
  PUNCH_TIME_CNIC_DIFFERS: word('WAIT', 'Changed while ADD was checking',
    'New information about this user ID arrived after the check.',
    'Nothing to do. ADD checks it again by itself.', 'NONE'),
  CLOCK_INVALID: word('NEVER', 'Wrong time on the machine',
    'The machine clock was wrong, so the punch time cannot be true.',
    'Nothing to release. Tell IT so the machine clock is fixed.'),
  TIME_IMPOSSIBLE: word('NEVER', 'Impossible punch time',
    'The punch time is before 2010 or later than the moment it was read.',
    'Nothing to release. Tell IT so the machine clock is fixed.'),
  INVALID_EVENT_UID: word('NEVER', 'Old punch number Oracle cannot accept',
    'This punch has an old kind of number that Oracle refuses.',
    'Nothing to do here. It is kept for IT to repair.'),
  SUPERSEDED: word('DONE', 'Already sent', 'A later approval sent this punch.', 'Nothing to do.', 'NONE'),
  AUTO_RELEASED: word('DONE', 'Already sent', 'ADD\'s normal check sent this punch.', 'Nothing to do.', 'NONE'),
  ALREADY_CONFIRMED: word('DONE', 'Already sent', 'Oracle already has this punch.', 'Nothing to do.', 'NONE'),
  PREVIOUS_POST_UNCERTAIN: word('TECH', 'May already be in Oracle under another person',
    'An earlier try may have reached Oracle with a different CNIC.',
    'Ask IT to check the Oracle record first.'),
  PUNCH_TIME_RECORDS_TOO_MANY: word('TECH', 'Too many records to check',
    'ADD holds too many records for this user ID at the punch time to check them all.',
    'Tell IT. The punch stays saved.'),
  PUNCH_TIME_CNIC_UNREADABLE: word('TECH', 'A saved CNIC cannot be read',
    'ADD cannot read the CNIC it saved for the punch time.',
    'Tell IT. The punch stays saved.'),
  PUNCH_TIME_NAME_MISSING: word('TECH', 'No name for the CNIC',
    'ADD has no name for the CNIC it saved for the punch time.',
    'Tell IT. The punch stays saved.'),
  SOURCE_MISSING: word('TECH', 'The machine record is missing',
    'ADD no longer has the machine this punch came from.',
    'Tell IT. The punch stays saved.'),
}

const FALLBACK: HoldWords = word('TECH', 'Needs a technical check',
  'ADD could not be sure about this punch.', 'Tell IT. The punch stays saved.')

/** Words for one skip / exclusion code; unknown codes get the technical-check words. */
export function holdWords(code: string | null | undefined): HoldWords {
  return (code && WORDS[code]) || FALLBACK
}

export function holdGroupWords(group: HoldGroup): HoldGroupWords {
  return GROUPS[group] || GROUPS.TECH
}

/** Every code this dictionary has its own words for. */
export const HOLD_CODES = Object.keys(WORDS)
