// Attendance page words (06-attendance ATT-6): the five status chips, the one
// short note per check-in, how it arrived, the machine clock, phone messages,
// the place name and the old release lock reasons. Codes never reach the
// screen: they stay for Technical details.
import { formatCnic } from '../../lib/cnic'
import { clock, day, dayTime } from '../../lib/time'
import { deviceName } from '../../lib/deviceNames'
import type { IconName } from '../../Icon'
import type { Tone } from '../../ui/StatusChip'
import { deliveryGroup as groupOfStatus, DELIVERY_GROUPS, type DeliveryGroup } from '../../words/attendance'
import type { CheckinNotificationStatus } from '../../types'
import type { AttendanceRow } from './types'

export { plainReason } from '../../words/attendanceReasons'

export const GROUP_ORDER: readonly DeliveryGroup[] = ['sent', 'waiting', 'not_matched', 'set_aside', 'problem']

/** One status chip per check-in. Text plus icon; never the Life or Health colours. */
export const GROUP_CHIP: Record<DeliveryGroup, { label: string; tone: Tone; icon: IconName }> = {
  sent: { label: 'Sent', tone: 'working', icon: 'check' },
  waiting: { label: 'Waiting', tone: 'neutral', icon: 'clock' },
  not_matched: { label: 'Not matched', tone: 'attention', icon: 'users' },
  set_aside: { label: 'Set aside', tone: 'neutral', icon: 'pause' },
  problem: { label: 'Problem', tone: 'offline', icon: 'alert' },
}

const isGroup = (value: unknown): value is DeliveryGroup => typeof value === 'string' && (GROUP_ORDER as readonly string[]).includes(value)

/** The server's group, or the client mirror for an older backend during a deploy. */
export function rowGroup(row: Pick<AttendanceRow, 'delivery_group' | 'ords_status'>): DeliveryGroup {
  return isGroup(row.delivery_group) ? row.delivery_group : groupOfStatus(row.ords_status)
}

export const knownDeliveryCodes = () => Object.keys(DELIVERY_GROUPS)

/** "8:02 am" today, "Yesterday, 5:12 pm", "Mon 3 Nov, 8:00 am" (Pakistan time, no seconds). */
export function rowTime(value: string | null | undefined, now: Date | number = Date.now()): string {
  const text = dayTime(value, now)
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : ''
}

const secondsFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit', second: '2-digit' })
/** "8:02:14 am" for the journey; the day is added when it is not today. */
export function journeyTime(value: string | null | undefined, now: Date | number = Date.now()): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const time = secondsFormat.format(date).replace(/\s?AM$/, ' am').replace(/\s?PM$/, ' pm')
  const short = rowTime(value, now)
  return short.includes(',') ? `${short.slice(0, short.lastIndexOf(',') + 1)} ${time}` : time
}

/** "Thu 6 Nov, 8:02 am" for the sheet header. */
export const longTime = (value: string | null | undefined, now: Date | number = Date.now()) =>
  value ? `${day(value, now)}, ${clock(value)}` : ''

/** "Check-in" / "Check-out" / "Other type (4)" / "Type not recorded". */
export function checkinKind(punch: string | number | null | undefined): string {
  if (punch === null || punch === undefined || punch === '') return 'Type not recorded'
  const value = Number(punch)
  if (value === 0) return 'Check-in'
  if (value === 1) return 'Check-out'
  return `Other type (${punch})`
}

export const displayIdentity = (row: AttendanceRow) => ({
  display_name: row.display_name || row.force_release?.approved_identity?.display_name || null,
  cnic_masked: row.cnic_masked || row.force_release?.approved_identity?.cnic_masked || null,
})

/**
 * The name to show. The server's `person_name` wins: for a check-in saved
 * without a name it is the name of the person with that Employee ID on the
 * machine today. An older server sends none, so the saved or approved name is used.
 */
export const personName = (row: AttendanceRow) => row.person_name || displayIdentity(row).display_name || 'Name not known'

/** Said under a name that was not saved with the check-in itself. */
export const NAME_FROM_MACHINE = "Name from the machine's list of people"
export const nameFromMachine = (row: AttendanceRow) => Boolean(row.person_name) && row.person_name_source === 'MACHINE_USER'

/**
 * The CNIC shown for a check-in: the one saved with it (or approved by an
 * admin), else the one this Employee ID has on the machine today. `saved` is
 * false for the second kind, so the words say where it comes from.
 */
export function rowCnic(row: AttendanceRow): { cnic: string; saved: boolean } | null {
  const saved = displayIdentity(row).cnic_masked
  if (saved) return { cnic: formatCnic(saved), saved: true }
  const current = row.direct_ords_identity?.current_cnic
  return current ? { cnic: formatCnic(current), saved: false } : null
}

/** "CNIC" for one saved with the check-in, "CNIC on the machine" for today's. */
export const cnicLabel = (saved: boolean) => (saved ? 'CNIC' : 'CNIC on the machine')

/** "Building 9 · Device 3" from the link box that delivered the check-in. */
export function placeName(row: AttendanceRow): string | null {
  const connector = row.source_connector
  if (!connector) return null
  if (connector.friendly_name) return connector.friendly_name
  const name = deviceName(connector.display_name || connector.zone_id)
  return name.unit ? `${name.location} · ${name.unit}` : name.location
}

export function placeDivision(row: AttendanceRow): 'life' | 'health' | null {
  const connector = row.source_connector
  if (!connector) return null
  if (connector.division === 'life' || connector.division === 'health') return connector.division
  return deviceName(connector.display_name || connector.zone_id).zone
}

/** The row's place line: never the device found by serial when the serial is missing. */
export function placeLine(row: AttendanceRow): string {
  const place = placeName(row)
  if (!place) return 'Place not known'
  return row.device_serial ? place : `Came through ${place}`
}

const WAITING_NOTES: Record<string, string> = {
  IN_FLIGHT: 'Sending now',
  FAILED_RETRYABLE: 'Trying again',
  RETRYING: 'Trying again',
  ACKED_FIRMWARE: 'Checking with the HR system',
  FIRMWARE_RECEIPT_UNVERIFIED: 'Checking with the HR system',
  FIRMWARE_RECEIPT_VERIFYING: 'Checking with the HR system',
  MEMBERSHIP_REVERIFYING: 'Checking with the HR system',
  MEMBERSHIP_REVERIFY_RETRY: 'Checking with the HR system',
  PENDING: 'Will be sent automatically',
}

export const NOTES = {
  wrongTime: 'Wrong time on the machine · not sent until the time is fixed',
  oldRecord: "Old record the HR system can't accept",
  someoneElse: "Someone else had this Employee ID then · can't be sent",
  askHr: 'Someone else may have had this Employee ID then · ask HR, then send by hand',
  autoStopped: 'Automatic sending stopped on this one · send it by hand',
  twoShare: 'Two people share this CNIC · fix it on the People page',
  cnicChanged: 'CNIC changed · you choose which one to send',
  cnicChangedNear: 'CNIC changed around this time · you choose which one to send',
  noCnic: 'No CNIC for this person',
  machineMatchAuto: 'Not matched · CNIC found on the machine, sending by itself',
  machineMatchPress: 'Not matched · CNIC found on the machine, press Send',
  machineNotConfirmed: 'Machine not confirmed',
  refused: 'The HR system refused it',
} as const

/** True when the row has no CNIC link (the server's answer wins). */
export const noCnic = (row: AttendanceRow) => row.cnic_not_linked ?? (row.identity_link
  ? row.identity_link === 'NOT_LINKED'
  : !displayIdentity(row).cnic_masked && !row.direct_ords_identity?.cnic_source)

/**
 * True when no CNIC was saved with the check-in but the one person with this
 * Employee ID on the machine has one: the set the "CNIC found on the machine"
 * filter and the automatic sending work on. A name saved with the check-in
 * does not matter (the server's rule since 11 Dec 2026, told by `identity_link`).
 * An older server sends no `identity_link` and never sends a named check-in by
 * itself, so there the old rule stays: only a check-in saved without a name.
 */
export const cnicOnMachine = (row: AttendanceRow) => row.identity_link
  ? row.identity_link === 'SYNCED'
  : !displayIdentity(row).display_name && row.direct_ords_identity?.cnic_source === 'SYNCED_USER'

/**
 * The one short note under the status chip (first match wins). `autoSending`
 * is the automatic sending switch: null while it is not known.
 */
export function statusNote(row: AttendanceRow, autoSending: boolean | null = true, now: Date | number = Date.now()): string {
  const group = rowGroup(row)
  const status = (row.ords_status || '').toUpperCase()
  const identity = row.direct_ords_identity
  const exclusion = identity?.exclusion
  if (group === 'sent') {
    const at = row.oracle_confirmed_at ? rowTime(row.oracle_confirmed_at, now) : ''
    if (row.force_release) return at ? `Sent by an admin · ${at}` : 'Sent by an admin'
    return at ? `Sent ${at}` : 'Sent'
  }
  if (group === 'waiting') return WAITING_NOTES[status] || 'Will be sent automatically'
  if (group === 'problem') return status === 'QUARANTINED_ORDS_REJECTED' ? NOTES.refused : 'Needs checking · see Technical details'
  if (group === 'set_aside') {
    if (status === 'QUARANTINED_INVALID_DEVICE_TIME' || exclusion === 'CLOCK_INVALID' || exclusion === 'TIME_IMPOSSIBLE') return NOTES.wrongTime
    if (status === 'QUARANTINED_INVALID_EVENT_UID') return NOTES.oldRecord
    if (status === 'QUARANTINED_MISSING_TERMINAL_PROVENANCE') return 'Machine not confirmed · set aside'
    if (status === 'QUARANTINED_IDENTITY_CONFLICT') return 'Two people share this Employee ID · set aside'
    if (status === 'QUARANTINED_SOURCE_CONFLICT') return "The machine's records don't match · set aside"
    return 'Set aside for checking'
  }
  // Not matched. Reasons that stop sending come before the ones that allow it.
  if (!row.device_serial) return NOTES.machineNotConfirmed
  if (identity?.hr_confirmation_required) return NOTES.askHr
  if (exclusion === 'CNIC_CONFLICT') return NOTES.someoneElse
  if (exclusion === 'IDENTITY_CONFLICT_UNRESOLVED') return NOTES.twoShare
  if (exclusion === 'CLOCK_INVALID' || exclusion === 'TIME_IMPOSSIBLE') return NOTES.wrongTime
  if (exclusion === 'INVALID_EVENT_UID') return NOTES.oldRecord
  if (identity?.punch_time_cnic === 'DIFFERS') return NOTES.cnicChanged
  if (identity?.punch_time_cnic === 'CHANGED_NEAR_PUNCH') return NOTES.cnicChangedNear
  if (noCnic(row)) return NOTES.noCnic
  if (status === 'QUARANTINED_IDENTITY_REUSE') return 'Someone else used this Employee ID then'
  // What the automatic sending said about it last comes before "sending by itself".
  const left = autoSkipNote(row)
  if (left) return left
  if (cnicOnMachine(row)) return autoSending === false ? NOTES.machineMatchPress : NOTES.machineMatchAuto
  return "Waiting for the person's details"
}

/** Why a check-in that is set aside or refused is never sent automatically (sheet). */
export function neverSentSentence(row: AttendanceRow): string | null {
  const group = rowGroup(row)
  if (group === 'problem') {
    return row.ords_status === 'QUARANTINED_ORDS_REJECTED'
      ? 'The HR system refused this check-in, so it is not sent again by itself. IT can see the reason under Technical details.'
      : 'This check-in has a status the dashboard does not know, so it is not sent by itself. IT can see it under Technical details.'
  }
  if (group === 'set_aside') {
    const note = statusNote(row)
    if (note === NOTES.wrongTime) return 'The machine had the wrong time, so this check-in is not sent until the time is fixed.'
    if (note === NOTES.oldRecord) return "This is an old record the HR system can't accept, so it is kept here and not sent."
    if (note.startsWith('Machine not confirmed')) return "The dashboard can't confirm which machine this came from, so it is not sent by itself."
    return 'This check-in is set aside for checking, so it is never sent automatically.'
  }
  return null
}

/** Journey line for how the check-in reached the dashboard. */
export function arrivalWords(source: string | null | undefined): string {
  const value = (source || '').toUpperCase()
  if (value === 'LIVE' || value === 'LIVE_POLL') return 'Live'
  if (value === 'DUMP_RECONNECT') return 'Collected later, after the machine came back online'
  if (value === 'DUMP_STARTUP') return 'Collected later, after the machine restarted'
  if (['FULL_HISTORY', 'CURRENT_RECONCILE', 'RECONCILE_15M'].includes(value)) return 'Collected later, read straight from the machine'
  return 'Collected later'
}

/** Journey line for the machine clock. Never shown on the row. */
export function clockWords(quality: string | null | undefined, driftSeconds?: number | null): string {
  const value = (quality || '').toUpperCase()
  if (value === 'OK') return 'Machine time correct'
  if (value === 'DRIFTED') {
    const minutes = driftSeconds == null ? null : Math.max(1, Math.round(Math.abs(driftSeconds) / 60))
    return minutes === null ? 'Machine time was off' : `Machine time was off by ${minutes} min`
  }
  if (value === 'INVALID') return 'Wrong time on the machine'
  if (value === 'OPERATOR_CORRECTED') return 'Time corrected by an admin'
  return 'Machine time not checked'
}

// Phone messages -------------------------------------------------------------

export const PHONE_STATUS_WORDS: Record<CheckinNotificationStatus, string> = {
  NOTIFIED: 'Delivered',
  PENDING: 'Waiting',
  RETRYING: 'Trying again',
  FAILED: 'Failed',
  NOT_SENT: 'Not sent',
}

/** URL value ⇄ server value for the phone message filter. */
export const PHONE_FILTERS = {
  delivered: 'NOTIFIED',
  waiting: 'PENDING',
  trying_again: 'RETRYING',
  failed: 'FAILED',
  not_sent: 'NOT_SENT',
} as const satisfies Record<string, CheckinNotificationStatus>
export type PhoneFilter = keyof typeof PHONE_FILTERS

// Old release lock reasons (Technical details › "Old release state" only) ----

const LOCK_WORDS: Record<string, string> = {
  TARGET_CNIC_MISSING: "Add the person's CNIC first",
  TARGET_NOT_ACTIVE: "The person isn't on the machine any more",
  TARGET_SNAPSHOT_UNSTABLE: "The machine's people list is still changing",
  IDENTITY_SNAPSHOT_UNSTABLE: "The machine's people list is still changing",
  TARGET_DUPLICATE_CNIC_UNRESOLVED: 'Two people share this CNIC',
  CLOCK_NOT_OK: 'Wrong time on the machine',
  QUARANTINED_INVALID_DEVICE_TIME: 'Wrong time on the machine',
  QUARANTINED_INVALID_EVENT_UID: "Old record the HR system can't accept",
  QUARANTINED_ORDS_REJECTED: 'The HR system refused it',
  SOURCE_RECERTIFICATION_REQUIRED: 'The machine needs a full check first',
  TERMINAL_RELEASE_IN_PROGRESS: 'Another sending task is running for this machine',
}

export const explainReleaseLock = (code: string | null | undefined) =>
  (code && LOCK_WORDS[code]) || "Can't be sent (see code)"

/** Old release tasks (Attendance › History, read only): task states. */
export const OLD_RELEASE_STATUS: Record<string, { label: string; tone: 'working' | 'attention' | 'offline' | 'neutral' | 'info' }> = {
  PREPARING_SOURCE: { label: 'Getting ready', tone: 'neutral' },
  AWAITING_APPROVAL: { label: 'Waiting for approval', tone: 'attention' },
  QUEUED: { label: 'Waiting', tone: 'neutral' },
  RUNNING: { label: 'Working', tone: 'neutral' },
  WAITING_ORACLE: { label: 'Waiting for the HR system', tone: 'neutral' },
  WAITING_DOWNSTREAM: { label: 'Waiting for the HR system', tone: 'neutral' },
  PAUSED: { label: 'Paused', tone: 'attention' },
  NEEDS_ATTENTION: { label: 'Waiting for you', tone: 'attention' },
  COMPLETED: { label: 'Done', tone: 'working' },
  COMPLETED_WITH_ATTENTION: { label: 'Done — some waiting for you', tone: 'attention' },
  CANCELLED: { label: 'Stopped', tone: 'neutral' },
}
export const oldReleaseStatus = (code: string | null | undefined) =>
  (code && OLD_RELEASE_STATUS[code]) || { label: 'In progress', tone: 'neutral' as const }

// Why the automatic sending left a check-in ---------------------------------
// Every reason code belongs to one group (the server's `group`; the same table
// is kept here for an older server, and a code it does not list needs a check
// by IT). A group says what a person can do.

export type SkipGroup = 'DECIDE' | 'HR' | 'FIX' | 'TECH' | 'NEVER' | 'WAIT' | 'DONE'

/** The order groups are shown in: what a person can act on first. DONE is never listed. */
export const SKIP_GROUP_ORDER: readonly SkipGroup[] = ['DECIDE', 'HR', 'FIX', 'TECH', 'NEVER', 'WAIT']

export const SKIP_GROUP_WORDS: Record<SkipGroup, { title: string; why: string; todo: string; note: string }> = {
  DECIDE: {
    title: 'Waiting for your choice',
    why: "The dashboard didn't choose a CNIC by itself for these check-ins.",
    todo: 'Open them, check the names, select all and send them by hand.',
    note: 'Waiting for your choice · select it and send by hand',
  },
  HR: {
    title: 'Ask HR who checked in',
    why: 'The records show another person or another CNIC on this Employee ID around the check-in time.',
    todo: "Ask HR who checked in. Then open them: where a check-in can be chosen, tick that HR confirmed it and send it by hand; where it can't, give HR's answer to IT.",
    note: NOTES.askHr,
  },
  FIX: {
    title: 'Fix the person on the People page first',
    why: "The person has no CNIC on the machine, shares a CNIC with someone else, or isn't on the machine any more.",
    todo: 'Correct the person on the People page. Their check-ins are then sent by themselves.',
    note: 'Fix this person on the People page first',
  },
  TECH: {
    title: 'Needs a check by IT',
    why: "The dashboard couldn't read everything it needs to be sure about these check-ins.",
    todo: 'Tell IT. The check-ins stay saved.',
    note: 'Needs a check by IT',
  },
  NEVER: {
    title: "Can't be sent",
    why: "These check-ins have a wrong time, or a record number the HR system can't accept.",
    todo: 'Nothing to send. They are kept for the record.',
    note: "Can't be sent · kept for the record",
  },
  WAIT: {
    title: 'Nothing to do',
    why: 'Something changed while the dashboard was checking these check-ins.',
    todo: 'They are tried again by themselves.',
    note: 'Will be tried again by itself',
  },
  DONE: {
    title: 'Already sent',
    why: 'The HR system already has these check-ins, or they are on their way.',
    todo: 'Nothing to do.',
    note: 'Already sent or on its way',
  },
}

/**
 * What to do with the HR group when the server offers no "HR confirmed" tick
 * (switched off, or an older server): its check-ins can't be sent from the dashboard at all.
 */
export const HR_TODO_NO_TICK = "These check-ins can't be sent from the dashboard. Ask HR who checked in and give HR's answer to IT."

/** The HR group's "what to do": the tick-and-send steps only where the server offers the tick. */
export const hrGroupTodo = (hrRelease: boolean) => (hrRelease ? SKIP_GROUP_WORDS.HR.todo : HR_TODO_NO_TICK)

const SKIP_GROUP_OF: Record<string, SkipGroup> = {
  CNIC_CHOICE_REQUIRED: 'DECIDE',
  PUNCH_TIME_CNIC_HELD_BY_OTHER: 'DECIDE',
  CNIC_CONFLICT: 'HR',
  IDENTITY_CONFLICT_UNRESOLVED: 'FIX',
  CNIC_MISSING: 'FIX',
  UNKNOWN_USER: 'FIX',
  SOURCE_CHANGED: 'WAIT',
  CNIC_CHOICE_STALE: 'WAIT',
  AUTO_RELEASE_PENDING: 'WAIT',
  ALREADY_DELIVERING: 'WAIT',
  TERMINAL_NEWEST_RECORD_UNCONFIRMED: 'WAIT',
  PUNCH_TIME_CNIC_DIFFERS: 'WAIT',
  CLOCK_INVALID: 'NEVER',
  TIME_IMPOSSIBLE: 'NEVER',
  INVALID_EVENT_UID: 'NEVER',
  SUPERSEDED: 'DONE',
  AUTO_RELEASED: 'DONE',
  ALREADY_CONFIRMED: 'DONE',
}

const isSkipGroup = (value: unknown): value is SkipGroup => typeof value === 'string' && value in SKIP_GROUP_WORDS

/** The group of a reason code. The server's own answer wins; a code nobody knows needs a check by IT. */
export function skipGroup(code: string | null | undefined, serverGroup?: string | null): SkipGroup {
  const sent = typeof serverGroup === 'string' ? serverGroup.toUpperCase() : null
  if (isSkipGroup(sent)) return sent
  return SKIP_GROUP_OF[code ?? ''] ?? 'TECH'
}

// Why some were not sent, per code (short, read as "N check-ins {reason}").
export const SKIP_WORDS: Record<string, string> = {
  CNIC_CHOICE_REQUIRED: 'are waiting for you to choose the CNIC',
  PUNCH_TIME_CNIC_HELD_BY_OTHER: 'the old CNIC now belongs to someone else',
  CNIC_CONFLICT: 'someone else had this Employee ID',
  IDENTITY_CONFLICT_UNRESOLVED: 'two people share the CNIC',
  CNIC_MISSING: 'no CNIC on the machine',
  UNKNOWN_USER: 'person not on the machine',
  SOURCE_CHANGED: 'changed while being checked',
  CNIC_CHOICE_STALE: 'the records changed while being checked',
  AUTO_RELEASE_PENDING: 'about to be sent by the normal check',
  ALREADY_DELIVERING: 'already being sent',
  TERMINAL_NEWEST_RECORD_UNCONFIRMED: "the machine hasn't confirmed its newest record yet",
  PUNCH_TIME_CNIC_DIFFERS: 'new details arrived while being checked',
  CLOCK_INVALID: 'wrong time on the machine',
  TIME_IMPOSSIBLE: 'impossible time',
  INVALID_EVENT_UID: "old record the HR system can't accept",
  SUPERSEDED: 'sent by a later approval',
  AUTO_RELEASED: 'sent by the normal check',
  ALREADY_CONFIRMED: 'already sent',
  PREVIOUS_POST_UNCERTAIN: 'may already be in the HR system under another person',
  PUNCH_TIME_RECORDS_TOO_MANY: 'too many records to check',
  PUNCH_TIME_CNIC_UNREADABLE: "a saved CNIC can't be read",
  PUNCH_TIME_NAME_MISSING: 'no name for the saved CNIC',
  SOURCE_MISSING: "the machine's record is missing",
  CHECK_FAILED: "the check couldn't be finished",
  STILL_WAITING: 'still waiting after several checks',
  UNKNOWN: 'no cause was recorded',
}
export const skipWords = (code: string) => SKIP_WORDS[code] || 'not sent for safety'

/** The row note for a check-in the automatic sending tried and left (the server's `auto_release`). */
function autoSkipNote(row: AttendanceRow): string | null {
  const last = row.auto_release
  if (!last) return null
  if (last.status === 'NEEDS_REVIEW') return NOTES.autoStopped
  const group = skipGroup(last.code, last.group)
  return group === 'DONE' ? null : SKIP_GROUP_WORDS[group].note
}

/** URL value of the "Why not sent" filter ⇄ the list's group (`review`: automatic sending stopped). */
export const WHY_FILTERS = ['decide', 'hr', 'fix', 'tech', 'never', 'wait', 'review'] as const
export type WhyFilter = '' | typeof WHY_FILTERS[number]
export const whyFilterLabel = (value: Exclude<WhyFilter, ''>) =>
  value === 'review' ? 'Automatic sending stopped' : SKIP_GROUP_WORDS[value.toUpperCase() as SkipGroup].title

export const checkins = (count: number) => `${count.toLocaleString('en-PK')} ${count === 1 ? 'check-in' : 'check-ins'}`

/** Plain sentence for a failed request; never "ApiError: …". */
export function plainError(error: unknown, fallback = "Couldn't do this. Try again."): string {
  const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : null
  const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : null
  if (code === 'ADD_BUSY') return 'Busy · trying again…'
  if (status === 502 || status === 503 || status === 504) return "The server didn't answer. Try again in a minute."
  if (status === 401 || code === 'STEP_UP_FAILED' || code === 'INVALID_PASSWORD') return "That password isn't right."
  const plain = (error as { plainMessage?: unknown })?.plainMessage
  if (typeof plain === 'string' && plain) return plain
  return fallback
}
