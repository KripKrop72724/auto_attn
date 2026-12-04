import type { CnicChangeAttentionItem, CnicChangeJob } from '../types'

// Words, numbers and dates for the CNIC change screens. Plain English only:
// the product is "the dashboard" and the HR database is "Oracle".

export const formatCount = (value: number) => value.toLocaleString('en-US')
export const punchCount = (count: number) => `${formatCount(count)} ${count === 1 ? 'punch' : 'punches'}`

const dayParts = new Intl.DateTimeFormat('en-US', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Karachi',
})
const clock = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Karachi',
})
const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })

/** "3 Mar 2026", in Pakistan time. */
export function formatDay(value?: string | null) {
  const date = value ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) return ''
  const parts = dayParts.formatToParts(date)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value || ''
  return `${part('day')} ${part('month')} ${part('year')}`
}

/** "3 Mar 2026, 09:14", in Pakistan time. */
export function formatDayTime(value?: string | null) {
  const dayText = formatDay(value)
  return dayText && value ? `${dayText}, ${clock.format(new Date(value))}` : ''
}

/** A Pakistan calendar date ("2026-03-03") as "3 Mar 2026". */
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

const statusWords: Record<string, { label: string; tone: CnicChangeTone }> = {
  AWAITING_DECISION: { label: 'Needs your decision', tone: 'waiting' },
  QUEUED: { label: 'Queued', tone: 'active' },
  RUNNING: { label: 'Correcting', tone: 'active' },
  WAITING_ORACLE: { label: 'Waiting for Oracle', tone: 'waiting' },
  PAUSED: { label: 'Paused', tone: 'notice' },
  COMPLETED: { label: 'Done', tone: 'confirmed' },
  COMPLETED_WITH_ATTENTION: { label: 'Done, needs a look', tone: 'waiting' },
  KEPT: { label: 'Left as it is', tone: 'notice' },
  SUPERSEDED: { label: 'Replaced by a newer change', tone: 'notice' },
}

const sentenceCase = (value: string) => {
  const words = value.replaceAll('_', ' ').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export const statusLabel = (status: string) => statusWords[status]?.label || sentenceCase(status)
export const statusTone = (status: string): CnicChangeTone => statusWords[status]?.tone || 'notice'

const sourceWords: Record<string, string> = {
  OPERATOR_EDIT: 'Changed in the dashboard',
  TERMINAL: 'Changed on the machine',
  MANUAL: 'Started by hand',
}
/** Where a change came from, in words. */
export const sourceLabel = (source: string) => sourceWords[source] || 'Changed'

/** The server's own status line, or our words for the status when it sent none. */
export const statusLine = (job: CnicChangeJob) => job.status_text || statusLabel(job.status)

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
  if (remaining) parts.push(`${formatCount(remaining)} left`)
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
    // Left as it is, or replaced: the punches were never counted.
    return job.status === 'KEPT' || job.status === 'SUPERSEDED' ? '' : 'Counting the punches'
  }
  const parts = [punchCount(total)]
  if (remaining) parts.push(`${formatCount(remaining)} left`)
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
  if (job.status === 'KEPT') return 'Past attendance was left as it is.'
  if (job.status === 'SUPERSEDED') return 'A newer CNIC change for this person replaced this one.'
  return ''
}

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

/** The note for HR when the old CNIC belongs to another employee there. */
export function hrNote(job: CnicChangeJob) {
  if (job.oracle.old_cnic_in_hr !== true) return ''
  const days = job.oracle.old_employee_days
  const lead = 'The old CNIC belongs to another employee in HR.'
  if (!days) return `${lead} None of their days used these punches so far.`
  return days === 1
    ? `${lead} 1 of their days used these punches. Ask HR to resync that day.`
    : `${lead} ${formatCount(days)} of their days used these punches. Ask HR to resync those days.`
}
