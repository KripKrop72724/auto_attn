import type { CnicChangeAttentionItem, CnicChangeJob } from '../types'

// Words, numbers and dates for the CNIC change screens. Plain English only:
// the product is "the dashboard" and the HR database is "Oracle".

export const formatCount = (value: number) => value.toLocaleString('en-US')
export const punchCount = (count: number) => `${formatCount(count)} ${count === 1 ? 'punch' : 'punches'}`

// The same date style as dateTime() in App.tsx, so a day reads the same here
// as on the Attendance page and in the directory.
const dayStyle = new Intl.DateTimeFormat('en-PK', { dateStyle: 'medium', timeZone: 'Asia/Karachi' })
const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

/** A day in Pakistan time, written like the rest of the dashboard ("03-Mar-2026"). */
export function formatDay(value?: string | null) {
  const date = value ? new Date(value) : null
  return date && !Number.isNaN(date.getTime()) ? dayStyle.format(date) : ''
}

/** A Pakistan calendar date ("2026-03-03") as a day ("03-Mar-2026"). */
export const formatCalendarDay = (value?: string | null) =>
  value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatDay(`${value}T12:00:00+05:00`) : ''

/** Today in Pakistan as "YYYY-MM-DD": the latest start date that makes sense. */
export function pakistanToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value || ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

/** Recent moments in relative words ("5 minutes ago", "in 2 minutes"); older ones as a date. */
export function formatWhen(value?: string | null, now = Date.now()) {
  const moment = value ? Date.parse(value) : NaN
  if (Number.isNaN(moment)) return ''
  const seconds = Math.round((moment - now) / 1000)
  const distance = Math.abs(seconds)
  if (distance < 45) return seconds > 0 ? 'in a few seconds' : 'just now'
  if (distance < 3600) return relative.format(Math.round(seconds / 60), 'minute')
  if (distance < 86_400) return relative.format(Math.round(seconds / 3600), 'hour')
  if (distance < 2 * 86_400) return relative.format(Math.round(seconds / 86_400), 'day')
  return formatDay(value)
}

export type CnicChangeTone = 'active' | 'waiting' | 'confirmed' | 'notice'

const unfinishedStatuses = new Set(['AWAITING_DECISION', 'QUEUED', 'RUNNING', 'WAITING_ORACLE', 'PAUSED'])
export type CnicChangeIcon = 'alert' | 'check' | 'clock' | 'info' | 'pause' | 'refresh'

// The icon says what kind of state it is, not only its colour: a warning sign
// when the operator has something to do or to look at, a clock only while the
// dashboard itself waits for Oracle.
const statusWords: Record<string, { label: string; tone: CnicChangeTone; icon: CnicChangeIcon }> = {
  AWAITING_DECISION: { label: 'Needs your decision', tone: 'waiting', icon: 'alert' },
  QUEUED: { label: 'Waiting to start', tone: 'active', icon: 'refresh' },
  RUNNING: { label: 'Correcting', tone: 'active', icon: 'refresh' },
  WAITING_ORACLE: { label: 'Waiting for Oracle', tone: 'waiting', icon: 'clock' },
  // Not a state of its own on the server: a change that waits because of the
  // person on the machine (or the dashboard itself), not because of Oracle.
  ON_HOLD: { label: 'On hold', tone: 'waiting', icon: 'alert' },
  PAUSED: { label: 'Paused', tone: 'notice', icon: 'pause' },
  COMPLETED: { label: 'Done', tone: 'confirmed', icon: 'check' },
  COMPLETED_WITH_ATTENTION: { label: 'Done, needs a look', tone: 'waiting', icon: 'alert' },
  KEPT: { label: 'Left as it is', tone: 'notice', icon: 'info' },
  // Short, so the badge is never cut; the open row says what replaced it.
  SUPERSEDED: { label: 'Replaced', tone: 'notice', icon: 'info' },
}

type ShownJob = Pick<CnicChangeJob, 'status' | 'waiting'> & { status_text?: string | null; can?: { decide: boolean } }

// Why the dashboard holds a change back itself (zk_add/cnic_change.py): the
// person's CNIC on the machine changed again, the person left the machine,
// the CNIC is also on someone else there, or the dashboard had a fault.
const holdCodes = new Set(['CNIC_CHANGED_AGAIN', 'CNIC_CHANGE_USER_NOT_ACTIVE', 'CNIC_CHANGE_DUPLICATE_CNIC', 'DASHBOARD_ERROR'])

/**
 * A change the dashboard holds back for a reason that is not Oracle's. The
 * server keeps it in WAITING_ORACLE and calls it "On hold" in its status line.
 */
export const isOnHold = (job: ShownJob) =>
  job.status === 'WAITING_ORACLE' && (job.status_text === 'On hold' || holdCodes.has(job.waiting?.code || ''))

// Waits for a decision, but the CNIC is also on someone else on the machine:
// nothing can be decided before that is put right there.
const cannotDecideYet = (job: ShownJob) => job.status === 'AWAITING_DECISION' && job.can?.decide === false

const sentenceCase = (value: string) => {
  const words = value.replaceAll('_', ' ').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export const statusLabel = (status: string) => statusWords[status]?.label || sentenceCase(status)
export const statusTone = (status: string): CnicChangeTone => statusWords[status]?.tone || 'notice'
export const statusIcon = (status: string): CnicChangeIcon => statusWords[status]?.icon || 'info'

/**
 * The state a change is shown in: its badge, icon and colour. While Oracle is
 * not ready the dashboard keeps a change "waiting to start" or "correcting",
 * fills `waiting` and calls it "Waiting for Oracle" in its status line. The
 * badge then says the same, so it never reads "Correcting" beside it.
 */
export const shownStatus = (job: ShownJob) => {
  if (isOnHold(job) || cannotDecideYet(job)) return 'ON_HOLD'
  return job.waiting && (job.status === 'QUEUED' || job.status === 'RUNNING') ? 'WAITING_ORACLE' : job.status
}

const sourceWords: Record<string, string> = {
  OPERATOR_EDIT: 'Changed in the dashboard',
  TERMINAL: 'Changed on the machine',
  MANUAL: 'Started by hand',
}
/** Where a change came from, in words. */
export const sourceLabel = (source: string) => sourceWords[source] || 'Changed'

/** The server's own status line, or our words for the state it is shown in when it sent none. */
export const statusLine = (job: CnicChangeJob) => (cannotDecideYet(job) ? '' : job.status_text) || statusLabel(shownStatus(job))

/** How much an unfinished change still has to do. Empty when its punches were not counted yet. */
export function stillToCorrect(job: CnicChangeJob) {
  const { total, remaining } = job.counts
  if (!total || !remaining) return ''
  return `${formatCount(remaining)} of its ${punchCount(total)} ${remaining === 1 ? 'is' : 'are'} still to be corrected.`
}

/** When Oracle is tried again. A time that has passed means the try is due any moment. */
export function nextTryWords(value?: string | null, now = Date.now()) {
  const moment = value ? Date.parse(value) : NaN
  if (Number.isNaN(moment)) return ''
  return moment - now < 45_000 ? 'Trying again any moment.' : `Next try ${formatWhen(value, now)}.`
}

/** How far a change is, as short phrases. Zero counts are left out. */
export function countsInWords(job: CnicChangeJob): string[] {
  const { total, updated, already, not_sent_yet: notSentYet, attention, remaining } = job.counts
  if (!total) return []
  const parts: string[] = []
  if (updated) parts.push(`${formatCount(updated)} changed in Oracle`)
  if (already) parts.push(`${formatCount(already)} already correct there`)
  if (notSentYet) parts.push(`${formatCount(notSentYet)} fixed before sending to Oracle`)
  if (attention) parts.push(`${formatCount(attention)} ${attention === 1 ? 'needs' : 'need'} a look`)
  // "Still to do", never "left": "left" also means "left as it is" on these screens.
  if (remaining) parts.push(`${formatCount(remaining)} still to do`)
  return parts
}

/** How many punches were gone through, for when the server sent no detail line. */
export function checkedSoFar(job: CnicChangeJob) {
  const { total, remaining } = job.counts
  return total ? `${formatCount(total - remaining)} of ${punchCount(total)} checked so far.` : ''
}

/** A one-line count for a list row. */
export function countsSummary(job: CnicChangeJob) {
  const { total, attention, remaining } = job.counts
  if (!total) {
    if (job.status === 'AWAITING_DECISION') return 'Not started'
    if (job.status === 'COMPLETED') return 'No past punches'
    // Paused before the start, or Oracle is not ready: nothing was counted, and nothing is being counted.
    if (job.status === 'PAUSED' || shownStatus(job) === 'WAITING_ORACLE') return 'Not started'
    // Left as it is, replaced, or on hold: the punches are not being counted.
    return job.status === 'KEPT' || job.status === 'SUPERSEDED' || isOnHold(job) ? '' : 'Counting the punches'
  }
  const parts = [punchCount(total)]
  // A change that ended early (replaced, or left as it is) does no more work.
  if (remaining) parts.push(`${formatCount(remaining)} ${unfinishedStatuses.has(job.status) ? 'still to do' : 'not corrected'}`)
  if (attention) parts.push(`${formatCount(attention)} ${attention === 1 ? 'needs' : 'need'} a look`)
  return parts.join(' · ')
}

/** What a finished change achieved. Empty while it is still unfinished. */
export function outcomeWords(job: CnicChangeJob) {
  const { total, attention } = job.counts
  if (job.status === 'COMPLETED') {
    if (!total) return 'There were no past punches to correct.'
    return total === 1 ? 'The 1 punch now carries the new CNIC.' : `All ${formatCount(total)} punches now carry the new CNIC.`
  }
  if (job.status === 'COMPLETED_WITH_ATTENTION') {
    return `${formatCount(Math.max(0, total - attention))} corrected, ${formatCount(attention)} ${attention === 1 ? 'needs' : 'need'} a look.`
  }
  // Past CNICs moves the old punches to the person who has the ID now, so it
  // is only named for the case that the answer was a slip. The cards of the
  // changes it stopped say “Do not use Past CNICs”: never say the opposite.
  if (job.status === 'KEPT') return 'The old punches stay with the person before. Same person after all? Open Past CNICs… from this person’s row in the Directory.'
  if (job.status === 'SUPERSEDED') return replacedWords(job)[0]
  return ''
}

/**
 * A replaced change in the dashboard's own words (its detail line): first
 * what replaced it, then what became of its punches and what to do about
 * them. Only the dashboard knows that: whether the newer change took the
 * punches over, or they stay under the old CNIC, and whether Past CNICs is
 * the way to correct them.
 */
function replacedWords(job: CnicChangeJob): [string, string] {
  const text = (job.detail_text || '').trim()
  if (!text) return ['A newer CNIC change for this person replaced this one.', '']
  const end = text.indexOf('. ')
  return end < 0 ? [text, ''] : [text.slice(0, end + 1), text.slice(end + 2)]
}

/** What a finished change says under its outcome: for a replaced change, what became of its punches. */
export const outcomeDetail = (job: CnicChangeJob) => (job.status === 'SUPERSEDED' ? replacedWords(job)[1] : '')

const attentionWords: Record<string, string> = {
  OTHER_CNIC: 'Oracle holds a different CNIC for this punch.',
  SOURCE_MISMATCH: 'Oracle has this punch under a different machine or user ID.',
  NOT_BIOMETRIC: 'This punch came from the phone app, so it is left alone.',
}
/** Why a punch needs a look: the server's words first, ours for a known code otherwise. */
export const attentionReason = (item: CnicChangeAttentionItem) =>
  item.text || (item.code && attentionWords[item.code]) || 'Oracle could not correct this punch.'

/** The kind of punch, in the same words as the Attendance page. */
export const punchLabel = (punch?: string | null) => {
  if (punch === '0') return 'Check in'
  if (punch === '1') return 'Check out'
  if (!punch) return 'Punch'
  return /^\d+$/.test(punch) ? `Punch ${punch}` : punch
}

/** The note for HR when HR has an employee with the old CNIC. */
export function hrNote(job: CnicChangeJob) {
  if (job.oracle.old_cnic_in_hr !== true) return ''
  const days = job.oracle.old_employee_days
  // HR only says that it has a CNIC, not whose it is. Two employees are certain only when it has both.
  if (job.oracle.new_cnic_in_hr !== true) {
    const same = 'Same person? Check the new CNIC.'
    return days
      ? `HR has an employee with the old CNIC (${formatCount(days)} ${days === 1 ? 'day' : 'days'} used these punches). Another person? Ask HR for a punch resync. ${same}`
      : `HR has an employee with the old CNIC (no day used these punches so far). ${same}`
  }
  const lead = 'The old CNIC belongs to another employee in HR.'
  if (!days) return `${lead} None of their days used these punches so far.`
  return days === 1
    ? `${lead} 1 of their days used these punches. Ask HR to correct that day (HR calls this a punch resync).`
    : `${lead} ${formatCount(days)} of their days used these punches. Ask HR to correct those days (HR calls this a punch resync).`
}
