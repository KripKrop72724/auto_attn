// What one attendance row shows and allows, worked out from the punch alone.
// Kept apart from the row component so the rules can be tested without a page.

import { withBase } from '../../classic'
import { formatCnic } from '../../lib/cnic'
import { statusPattern } from '../../status'
import type { AttendanceEvent } from '../../types'
import { holdWords, type HoldWords } from '../holdReasons'
import { DELIVERY_GROUP_OPTIONS } from './filters'

/** A punch ADD holds for identity: the statuses a stopped approval hands it back in. */
const HELD_AGAIN = new Set(['BLOCKED_IDENTITY', 'WAITING_FOR_SNAPSHOT'])

export const isConfirmed = (row: AttendanceEvent) => Boolean(row.oracle_confirmed_at) || row.ords_status.startsWith('ACK')

/** Held or set aside, and Oracle does not have it. */
export const isHeld = (row: AttendanceEvent) => !isConfirmed(row) &&
  (Boolean(row.auto_release) || HELD_AGAIN.has(row.ords_status) || row.ords_status.startsWith('QUARANTINED'))

/** An earlier approval stopped and ADD holds the punch again: a new approval replaces the stopped one. */
export const stoppedAndHeldAgain = (row: AttendanceEvent) =>
  Boolean(row.force_release?.needs_attention) && HELD_AGAIN.has(row.ords_status)

/** A held punch nothing stands in the way of: it waits for the automatic release, or for a person to send it. */
const NOT_SENT_YET: HoldWords = {
  group: 'WAIT', title: 'Not sent yet', action: 'NONE',
  why: 'ADD has not sent this punch yet. No check stands in its way.',
  // The automatic release is on unless an administrator turned it off: only then does ADD send these by itself.
  todo: 'Nothing while the automatic release is on: it sends such punches by itself. To send it now, tick it and send.',
}

/** May this punch be ticked and sent by hand? */
export const canSelectRow = (row: AttendanceEvent) =>
  (row.direct_ords_identity?.eligible ?? Boolean(row.cnic_masked)) &&
  !row.oracle_confirmed_at && !row.ords_status.startsWith('ACK') && row.ords_status !== 'IN_FLIGHT' &&
  (!row.force_release || stoppedAndHeldAgain(row))

/** What to do, said for the one punch of a row; the shared words speak of many punches. Only for a row that has its own "Send to Oracle" link. */
const ROW_TODO: Record<string, string> = {
  CNIC_CHOICE_REQUIRED: 'Check the name, then press “Send to Oracle” and tick the CNIC if it is right.',
  CNIC_CONFLICT: 'Ask HR who punched. If it was today’s person, press “Send to Oracle” and tick “HR confirmed”.',
}

export interface RowPerson {
  /** '' when nobody is known: the row then says "Unknown identity". */
  name: string
  source: 'PUNCH' | 'APPROVAL' | 'MACHINE_USER' | null
  /** The CNIC saved with the punch (or approved for it), formatted; '' when there is none. */
  cnic: string
}

/**
 * The person a row names. A newer server sends `person_name`; an older one
 * leaves the saved name and the approved identity to be put together here.
 */
export function rowPerson(row: AttendanceEvent): RowPerson {
  const approved = row.force_release?.approved_identity
  const cnic = formatCnic(row.cnic_masked || approved?.cnic_masked)
  if (row.person_name) return { name: row.person_name, source: row.person_name_source ?? null, cnic }
  if (row.display_name) return { name: row.display_name, source: 'PUNCH', cnic }
  if (approved?.display_name) return { name: approved.display_name, source: 'APPROVAL', cnic }
  return { name: '', source: null, cnic }
}

/** Where the punch's CNIC is known from. The server's answer wins; the older hints are the fallback. */
export function rowIdentityLink(row: AttendanceEvent): 'SAVED' | 'SYNCED' | 'NOT_LINKED' {
  if (row.identity_link) return row.identity_link
  if (row.cnic_masked) return 'SAVED'
  return row.direct_ords_identity?.cnic_source === 'SYNCED_USER' ? 'SYNCED' : 'NOT_LINKED'
}

/** Whether the row carries the "CNIC not linked" badge. */
export function rowCnicNotLinked(row: AttendanceEvent, person: RowPerson) {
  if (typeof row.cnic_not_linked === 'boolean') return row.cnic_not_linked
  if (row.identity_link) return row.identity_link === 'NOT_LINKED' && !person.cnic
  return !person.cnic && !row.direct_ords_identity?.cnic_source
}

/** Capitals, spaces and dots do not make another name. */
const nameKey = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/**
 * The line under the name for a punch with no CNIC of its own. It names the
 * synced user's CNIC when the dashboard sent it (an older server does not).
 */
export function rowCnicLine(row: AttendanceEvent) {
  if (rowIdentityLink(row) !== 'SYNCED') return `User ${row.user_id} · CNIC not linked to punch`
  const cnic = formatCnic(row.direct_ords_identity?.current_cnic)
  if (!cnic) return `User ${row.user_id} · CNIC on synced user`
  // The CNIC is the one of today's user. When the punch was saved under another name, say whose CNIC it is.
  const today = row.direct_ords_identity?.current_name?.trim() ?? ''
  const saved = rowPerson(row).name
  const other = today && saved && nameKey(today) !== nameKey(saved) ? ` · today's name: ${today}` : ''
  return `User ${row.user_id} · CNIC ${cnic} on synced user${other}`
}

/**
 * The punch's place among the Status filter's choices, with that choice's
 * words. Null from an older server, which does not say: the row then shows
 * the delivery code as before.
 */
export function rowDelivery(row: AttendanceEvent): { group: string; label: string } | null {
  const option = DELIVERY_GROUP_OPTIONS.find((item) => item.value === row.delivery_group)
  return option ? { group: option.value, label: option.label } : null
}

/**
 * How the line above the list counts a punch: by the label on its row, so the
 * two never contradict each other. Without a group (an older server) the
 * delivery code decides, as before.
 */
export function rowCountedAs(row: AttendanceEvent): 'confirmed' | 'waiting' | 'held' {
  if (row.force_release?.needs_attention && !isConfirmed(row)) return 'held'
  const group = rowDelivery(row)?.group
  if (group) return group === 'sent' ? 'confirmed' : group === 'waiting' ? 'waiting' : 'held'
  if (isConfirmed(row)) return 'confirmed'
  return statusPattern(row.ords_status) === 'blocked' ? 'held' : 'waiting'
}

/** "Need a look": no name, no CNIC on the punch, or a wrong clock. A clock nobody checked is no fault. */
export const rowNeedsLook = (row: AttendanceEvent, person = rowPerson(row)) =>
  !person.name || !person.cnic || row.clock_quality === 'DRIFTED' || row.clock_quality === 'INVALID'

export interface RowHold {
  code: string
  words: HoldWords
  /** Why the punch is held, one sentence. */
  why: string
  /** What to do now, one sentence. */
  todo: string
}

/**
 * Why a held punch is held and what to do, in the shared plain words. The
 * reason is the automatic release's own, else the send check's, else "ask
 * HR" when only an HR-confirmed send is open, else "needs your OK" when the
 * send would ask which CNIC to use. A held punch that carries none of these
 * still gets a line: nothing stands in its way and ADD has just not sent it
 * yet; or, when it cannot be ticked either, the words for the status it
 * stands in. Null only for a punch that is not held, or that is already
 * handled another way.
 */
export function rowHold(row: AttendanceEvent): RowHold | null {
  if (!isHeld(row)) return null
  const hint = row.direct_ords_identity
  // Sent by a newer server for a punch whose records show another person or
  // CNIC: it can be ticked, but only with HR's word.
  const askHr = Boolean(hint?.hr_confirmation_required)
  // The send check still refuses such a punch outright: this ADD does not offer
  // the "HR confirmed" release (it is switched off, or the ADD is older), so the
  // line must not tell anyone to tick it.
  const options = hint?.exclusion === 'CNIC_CONFLICT' ? { hrRelease: false } : undefined
  const known = row.auto_release?.code || hint?.exclusion || (askHr ? 'CNIC_CONFLICT' : null)
  const code = known || (hint?.cnic_choice_required ? 'CNIC_CHOICE_REQUIRED' : null)
  if (!code) {
    // The punch could be sent as it is: no check stands in its way.
    // A punch set aside (refused by Oracle, or its user ID given to somebody else) is never sent by the automatic release.
    if (canSelectRow(row) && !row.ords_status.startsWith('QUARANTINED')) return { code: 'NOT_SENT_YET', words: NOT_SENT_YET, why: NOT_SENT_YET.why, todo: NOT_SENT_YET.todo }
    // No reason on record. A punch set aside is explained by its status; for
    // any other the technical-check words stand in (the dictionary's words for
    // a held status describe an approval that stopped, which this is not).
    const fallback = holdWords(row.ords_status.startsWith('QUARANTINED') ? row.ords_status : null)
    return { code: row.ords_status, words: fallback, why: fallback.why, todo: fallback.todo }
  }
  const words = holdWords(code, options)
  // HR gave the details of a person who has left: only a person sends these punches.
  if (hint?.person_left && hint.eligible) {
    return {
      code: 'CNIC_CHOICE_REQUIRED', words: holdWords('CNIC_CHOICE_REQUIRED'),
      why: 'This person is no longer on the machine. The name and the CNIC were saved from the HR details.',
      todo: 'Check the name and the CNIC, then press “Send to Oracle” and tick the person.',
    }
  }
  if (words.group === 'DONE') return null
  // The general words say ADD has no record for the day of the punch. When it
  // has one and the CNIC changed, say that instead.
  if (!known && (hint?.punch_time_cnic === 'DIFFERS' || hint?.punch_time_cnic === 'CHANGED_NEAR_PUNCH')) {
    return {
      code, words,
      why: hint.punch_time_cnic === 'DIFFERS'
        ? 'The CNIC on this user ID changed since this punch.'
        : 'The CNIC on this user ID changed near the time of this punch.',
      todo: 'Press “Send to Oracle” and choose which CNIC to send.',
    }
  }
  return { code, words, why: words.why, todo: (canSelectRow(row) && ROW_TODO[code]) || words.todo }
}

/** The Users screen opened on one person of one machine. */
export const usersLink = (connectorId: string, userId: string) =>
  withBase(`/users/${encodeURIComponent(connectorId)}?user_id=${encodeURIComponent(userId)}`)
