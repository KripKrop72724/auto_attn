import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { api, ApiError, passwordRejected, queryString } from '../api'
import { dateTime, Dialog, idempotency, reasonGap } from '../App'
import { formatCnic } from '../lib/cnic'
import { usePrinting } from '../lib/printing'
import { humanizeStatus } from '../status'
import type { AttendanceEvent, DirectOrdsCnicChoice, DirectOrdsCnicDecision, DirectOrdsPreview, DirectOrdsPreviewRow } from '../types'
import { withBase } from '../classic'
import { holdInView } from './attendance/holdInView'
import { useShownRuns } from './attendance/shownRuns'
import { hasHoldWords, holdWords, serverSentence } from './holdReasons'
import './DirectOrdsSend.css'

export type DirectRun = {
  job_id: string; status: string; created_at: string; actor: string; selected: number;
  ready: number; waiting: number; confirmed: number; skipped: number; attention: number; legacy_recheckable?: number;
}
type DirectItem = {
  item_id: string; attendance_event_id: number; status: string; reason: string | null; error_code: string | null;
  display_name?: string | null; user_id?: string; device_serial?: string | null; device_event_time?: string;
}
type ItemPage = { rows: DirectItem[]; next_cursor: number | null }
const root = '/api/v2/attendance-direct-ords'
const finished = new Set(['COMPLETED', 'COMPLETED_WITH_REVIEW'])
const HISTORY_LIMIT = 30 // the most ADD lists in one answer
const count = (value: number) => `${value.toLocaleString()} ${value === 1 ? 'punch' : 'punches'}`
// Only ADD's own answer is shown as it came. No connection, or an answer that could not be read, is said in plain words,
// never in the browser's ("Failed to fetch").
const message = (error: unknown) => error instanceof ApiError ? error.message : 'ADD did not answer. Check the connection and try again.'
const checkProblem = (error: unknown) => error instanceof ApiError ? error.message : 'ADD did not answer.'
/**
 * Whether a failed approval is known not to be saved. ADD's own refusal is;
 * no answer at all, or a gateway's 502-504, is not: the request may have
 * reached ADD, which is why the retry goes under the same key.
 */
const outcomeKnown = (failure: unknown) => failure instanceof ApiError &&
  (failure.code === 'ADD_BUSY' || ![502, 503, 504].includes(failure.status))
const previewRows = (value: Partial<DirectOrdsPreview> | null | undefined): DirectOrdsPreviewRow[] =>
  Array.isArray(value?.rows) ? value.rows.filter((row) => typeof row?.event_id === 'number') : []
const rowLabel = (row: Pick<DirectOrdsPreviewRow, 'display_name' | 'user_id' | 'device_serial' | 'device_event_time'>) =>
  `${row.display_name || `User ${row.user_id}`} · user ${row.user_id}${row.device_serial ? ` · ${row.device_serial}` : ''} · ${dateTime(row.device_event_time)}`
/** Whose punch a line of the results is. An older ADD, or a punch that is gone, leaves only the punch number. */
const itemLabel = (item: DirectItem) => item.user_id && item.device_event_time
  ? `${rowLabel({ display_name: item.display_name ?? null, user_id: item.user_id, device_serial: item.device_serial ?? null, device_event_time: item.device_event_time })} · punch ${item.attendance_event_id}`
  : `Punch ${item.attendance_event_id}`

// ADD accepts at most this many punches in one check and in one approval; a
// larger selection is checked and approved in parts, each its own saved run.
export const DIRECT_SEND_CHUNK = 500
// While ADD's worker queues earlier runs it can answer ADD_BUSY (or a proxy a
// 502-504); the very same request is sent again, and ADD returns a run it
// already saved for that key instead of saving a second one.
const BUSY_RETRIES = 5
const BUSY_DELAY_MS = 3000
const pause = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds))
export const isAddBusy = (failure: unknown) => failure instanceof ApiError &&
  (failure.code === 'ADD_BUSY' || [502, 503, 504].includes(failure.status))
/** How long to wait before the retry: ADD's own hint when it sends one. */
const busyDelay = (failure: unknown, fallback: number) => {
  const detail = failure instanceof ApiError ? failure.detail : null
  const hint = detail?.retry_after_seconds ?? detail?.retry_after
  return typeof hint === 'number' && hint > 0 ? Math.min(30, hint) * 1000 : fallback
}

/** Runs `send`; while ADD answers that it is busy, waits and runs the very same request again. */
export async function sendWithBusyRetry<T>(send: () => Promise<T>, options: {
  retries?: number; delayMs?: number; wait?: (milliseconds: number) => Promise<unknown>; onBusy?: (attempt: number) => void;
} = {}): Promise<T> {
  const { retries = BUSY_RETRIES, delayMs = BUSY_DELAY_MS, wait = pause, onBusy } = options
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send()
    } catch (failure) {
      if (attempt > retries || !isAddBusy(failure)) throw failure
      onBusy?.(attempt)
      await wait(busyDelay(failure, delayMs))
    }
  }
}

/** A selection cut into parts ADD accepts in one request, in the order it was selected. */
export function chunkIds(ids: number[], size = DIRECT_SEND_CHUNK): number[][] {
  const parts: number[][] = []
  for (let start = 0; start < ids.length; start += size) parts.push(ids.slice(start, start + size))
  return parts
}

const SIGNAL_TEXT: Record<string, string> = {
  REVOKED_RECORD: "ADD's record for the time of the punch was cancelled later",
  OTHER_UID_RECORD: 'a record at the time of the punch belongs to another person on the machine',
  CAPTURED_CNIC_DIFFERS: 'the machine sent another CNIC together with the punch',
  PREVIOUS_HOLDER_DELETED: 'a person who was deleted from the machine had this user ID',
  PUNCH_LINKED_TO_OTHER_USER: 'the punch was first saved against another person on the machine',
  UID_DIFFERS: "the punch has a different internal number on the machine than today's person",
  IDENTITY_CONFLICT_UNRESOLVED: 'this person shares a CNIC with someone else and that is not sorted out',
  CNIC_CHANGED_NEAR_PUNCH: 'a record just before or after the punch has another CNIC',
  RECORDS_TRUNCATED: 'there are too many records to check them all',
  PUNCH_TIME_CNIC_HELD_BY_OTHER: 'another person on the machine has the old CNIC today',
  PUNCH_BEFORE_FIRST_OBSERVATION: "the punch is older than ADD's first record of this user ID",
  GAP_BRIDGED_SAME_CNIC: 'no record covers the punch, but the records just before and after it are the same person with the same CNIC',
  NAME_DIFFERS: "the name saved with the punch is not today's name",
  RECORD_HOLDER_DELETED_BEFORE_PUNCH: 'the person on the record before the punch was deleted before it',
  OTHER_TERMINAL: 'the punch was made on another machine than the one connected now, where this user ID can be someone else',
}
const signalNotes = (row: DirectOrdsPreviewRow) =>
  (row.evidence_signals || []).filter((signal) => SIGNAL_TEXT[signal]).map((signal) => SIGNAL_TEXT[signal])
/** How the name saved with the punch compares with today's, when ADD says so and no other note already does. */
const nameNote = (row: DirectOrdsPreviewRow) => {
  if (row.name_check === 'SHORTER') return "the name saved with the punch is a shorter way of writing today's name"
  if (row.name_check === 'DIFFERENT' && !(row.evidence_signals || []).includes('NAME_DIFFERS')) return "the name saved with the punch is not today's name"
  return ''
}
/** What ADD's records show for one punch, in plain words. Other CNICs on record are named in full ("unreadable" for a damaged one). */
export function evidenceText(row: DirectOrdsPreviewRow) {
  const notes = signalNotes(row)
  const name = nameNote(row)
  if (name) notes.push(name)
  if (row.other_cnics_masked?.length) notes.push(`other CNIC on record: ${row.other_cnics_masked.map(formatCnic).join(', ')}`)
  if (row.punch_display_name) notes.push(`name saved with the punch: ${row.punch_display_name}`)
  return notes.join('; ')
}

/**
 * Who else ADD's records show on the user ID of a punch HR must confirm, as
 * whole sentences with the full CNICs and the dates, so an administrator can
 * read them to HR.
 */
export function hrEvidence(row: DirectOrdsPreviewRow): string[] {
  const lines: string[] = []
  const atPunch = row.punch_time_cnic_masked ? formatCnic(row.punch_time_cnic_masked) : ''
  if (atPunch) lines.push(`On record at the time of the punch: CNIC ${atPunch}${row.punch_time_display_name ? ` (${row.punch_time_display_name})` : ''}.`)
  const others = (row.other_cnics_masked || [])
    .map((value) => (value === 'unreadable' ? 'a CNIC that ADD cannot read' : formatCnic(value)))
    .filter((value) => value && value !== atPunch)
  if (others.length) lines.push(`${others.length === 1 ? 'Another CNIC' : 'Other CNICs'} on this user ID around the punch: ${others.join(', ')}.`)
  // People on record without a CNIC have no CNIC to show: their names are all ADD has of them.
  const unnamed = (row.unknown_holder_names || []).map((name) => name.trim()).filter(Boolean)
  if (unnamed.length) lines.push(`${unnamed.length === 1 ? 'Another person' : 'Other people'} on this user ID around the punch, with no CNIC in ADD: ${unnamed.join(', ')}.`)
  if (row.punch_display_name) lines.push(`Name saved with the punch: ${row.punch_display_name}.`)
  // The record after the punch can be today's CNIC or another one, and ADD does not say which here:
  // the sentence names the record, never whose it is. ADD's first record of the user ID is that same record.
  const firstIsNext = Boolean(row.first_observed_at && row.record_after_started_at &&
    Date.parse(row.first_observed_at) === Date.parse(row.record_after_started_at))
  const dates = [
    row.first_observed_at ? `ADD first saw this user ID on ${dateTime(row.first_observed_at)}` : '',
    row.record_before_ended_at ? `the record before the punch ended ${dateTime(row.record_before_ended_at)}` : '',
    row.record_after_started_at && !firstIsNext ? `the next record after the punch started ${dateTime(row.record_after_started_at)}` : '',
  ].filter(Boolean)
  if (dates.length) lines.push(`Dates: ${dates.join('; ')}.`)
  const notes = [...signalNotes(row), nameNote(row)].filter(Boolean)
  if (notes.length) lines.push(`Also: ${notes.join('; ')}.`)
  if (!lines.length) lines.push("ADD's records show another person or another CNIC on this user ID around the punch.")
  return lines
}

export type DirectSendKind = 'CHOOSE_CNIC' | 'CONFIRM_TODAY' | 'CONFIRM_HR' | 'CONFIRM_LEFT'
export type DirectSendGroup = { key: string; kind: DirectSendKind; rows: DirectOrdsPreviewRow[] }

/** A punch ADD only sends when an administrator states that HR confirmed who made it. */
const needsHr = (row: DirectOrdsPreviewRow) => row.cnic_choices.includes('HR_CONFIRMED_CURRENT') &&
  (row.decision_kind === 'CONFIRM_HR' || row.hr_confirmation_required === true || row.cnic_choices.length === 1)
// HR confirms one punch at a time, so each punch is its own group whatever the server grouped.
const hrKey = (row: DirectOrdsPreviewRow) => `hr|${row.event_id}`
const groupOf = (row: DirectOrdsPreviewRow): [string, 'CHOOSE_CNIC' | 'CONFIRM_TODAY' | 'CONFIRM_LEFT'] => {
  // HR named this person, who is not on the machine any more: looked at one person at a time.
  if (row.person_left) return [row.decision_group || `row|${row.event_id}`, 'CONFIRM_LEFT']
  const kind = row.decision_kind === 'CHOOSE_CNIC' || row.decision_kind === 'CONFIRM_TODAY'
    ? row.decision_kind : (row.cnic_choices.includes('PUNCH_TIME') ? 'CHOOSE_CNIC' : 'CONFIRM_TODAY')
  return [row.decision_group || `row|${row.event_id}`, kind]
}

/**
 * Words for a punch the send box refuses. Where ADD offers the "HR confirmed"
 * release it asks for that tick instead of refusing, so a refused punch with
 * another person or CNIC on record can never be sent from here: its words
 * must not tell anyone to tick it.
 */
const refusedWords = (code: string | null | undefined) => holdWords(code, { hrRelease: false })

// Why a punch in the selection is not sent, in the words of the outcome line.
const SKIP_NOT_HR = 'HR confirmation not ticked'
const SKIP_NOT_CHOSEN = 'No CNIC chosen'
const SKIP_NOT_TICKED = "Today's CNIC not ticked"
const SKIP_LEFT_NOT_TICKED = 'The person who has left is not ticked'
const SKIP_AUTO_SOON = 'ADD is about to send it by itself'
const SKIP_NEEDS_FRESH_CHECK = 'ADD must check it again (close this box and open it again)'

/**
 * Decisions an administrator makes before a direct Oracle send. Punches with
 * identical evidence (one terminal user ID with no record, or the same
 * punch-time CNIC) share one decision; punches whose records disagree are
 * decided one at a time. Every group is shown; nothing is decided unseen.
 *
 * Punches HR must confirm are their own groups with their own ticks
 * (`hrConfirmed`): a tick in `confirmed` never reaches them.
 */
export function directSendDecisions(
  rows: DirectOrdsPreviewRow[], choices: Record<string, DirectOrdsCnicChoice>, confirmed: Record<string, boolean>,
  sendNow: boolean, hrConfirmed: Record<string, boolean> = {},
) {
  const sendable = rows.filter((row) => !row.exclusion)
  const hr: DirectSendGroup[] = sendable.filter(needsHr).map((row) => ({ key: hrKey(row), kind: 'CONFIRM_HR', rows: [row] }))
  const hrIds = new Set(hr.map((group) => group.rows[0].event_id))
  const groups = new Map<string, DirectSendGroup>()
  for (const row of sendable.filter((item) => !hrIds.has(item.event_id) && item.cnic_choice_required && item.cnic_choices.length)) {
    const [key, kind] = groupOf(row)
    const group = groups.get(key) || { key, kind, rows: [] }
    group.rows.push(row)
    groups.set(key, group)
  }
  const choose = [...groups.values()].filter((group) => group.kind === 'CHOOSE_CNIC')
  const confirm = [...groups.values()].filter((group) => group.kind === 'CONFIRM_TODAY')
  const left = [...groups.values()].filter((group) => group.kind === 'CONFIRM_LEFT')
  // A withheld default (another active user holds the punch-time CNIC) stays
  // unset: only an explicit click on that group's radio chooses it.
  const chosen = (group: DirectSendGroup): DirectOrdsCnicChoice | null => choices[group.key] || group.rows[0].default_cnic_choice || null
  // Each decision echoes the evidence the dialog showed; ADD skips it if that changed.
  const decision = (row: DirectOrdsPreviewRow, choice: DirectOrdsCnicChoice): DirectOrdsCnicDecision[] => row.evidence_digest
    ? [{ event_id: row.event_id, choice, evidence_digest: row.evidence_digest, held_by_other_confirmed: choice === 'PUNCH_TIME' && Boolean(row.punch_time_cnic_held_by_other) }]
    : []
  const cnicChoices = [
    ...choose.flatMap((group) => {
      const choice = chosen(group)
      return choice ? group.rows.filter((row) => row.cnic_choices.includes(choice)).flatMap((row) => decision(row, choice)) : []
    }),
    ...[...confirm, ...left].filter((group) => confirmed[group.key]).flatMap((group) => group.rows.filter((row) => row.cnic_choices.includes('CURRENT')).flatMap((row) => decision(row, 'CURRENT'))),
    ...hr.filter((group) => hrConfirmed[group.key]).flatMap((group) => decision(group.rows[0], 'HR_CONFIRMED_CURRENT')),
  ].sort((left, right) => left.event_id - right.event_id)
  const decided = new Set(cnicChoices.map((item) => item.event_id))
  const autoSoon = sendable.filter((row) => row.auto_release_at_next_snapshot || row.awaiting_next_snapshot)
  // Every punch that will not be sent, with the first reason that applies to it.
  const skips = new Map<number, string>()
  const skip = (row: DirectOrdsPreviewRow, why: string) => { if (!skips.has(row.event_id)) skips.set(row.event_id, why) }
  for (const row of rows) if (row.exclusion) skip(row, refusedWords(row.exclusion).title)
  const undecided = (group: DirectSendGroup, picked: boolean, notPicked: string) => {
    for (const row of group.rows) if (!decided.has(row.event_id)) skip(row, picked ? SKIP_NEEDS_FRESH_CHECK : notPicked)
  }
  for (const group of confirm) undecided(group, Boolean(confirmed[group.key]), SKIP_NOT_TICKED)
  for (const group of left) undecided(group, Boolean(confirmed[group.key]), SKIP_LEFT_NOT_TICKED)
  for (const group of choose) undecided(group, Boolean(chosen(group)), SKIP_NOT_CHOSEN)
  for (const group of hr) undecided(group, Boolean(hrConfirmed[group.key]), SKIP_NOT_HR)
  // A punch that needs a choice ADD offers none for.
  for (const row of sendable) if (row.cnic_choice_required && !decided.has(row.event_id)) skip(row, SKIP_NEEDS_FRESH_CHECK)
  if (!sendNow) for (const row of autoSoon) skip(row, SKIP_AUTO_SOON)
  const reasons = new Map<string, number>()
  for (const why of skips.values()) reasons.set(why, (reasons.get(why) ?? 0) + 1)
  return {
    refused: rows.filter((row) => row.exclusion), choose, confirm, left, hr, chosen, autoSoon, cnicChoices,
    sendNowIds: sendNow ? autoSoon.map((row) => row.event_id) : [], skipped: skips.size,
    replacing: sendable.filter((row) => row.replaces_stopped_approval).length,
    /** The checked punches that will really be sent. */
    sendIds: rows.filter((row) => !skips.has(row.event_id)).map((row) => row.event_id),
    /** Why each punch that will not be sent is skipped, by punch id. */
    skips,
    /** The same by reason, most punches first. */
    skippedReasons: [...reasons].map(([text, punches]) => ({ text, count: punches })).sort((left, right) => right.count - left.count),
  }
}
export type DirectSendDecisions = ReturnType<typeof directSendDecisions>

/** Ticks (or unticks) every group of one kind. A "select all" names its kind, so it can never tick another section. */
export function tickAll(groups: DirectSendGroup[], kind: DirectSendKind, checked: boolean): Record<string, boolean> {
  return Object.fromEntries(groups.filter((group) => group.kind === kind).map((group) => [group.key, checked]))
}
export function tickState(groups: DirectSendGroup[], ticked: Record<string, boolean>): 'all' | 'some' | 'none' {
  const on = groups.filter((group) => ticked[group.key]).length
  return on === 0 ? 'none' : on === groups.length ? 'all' : 'some'
}

/**
 * "Use the recommended CNIC for all": every group ADD has a recommendation
 * for gets it; a group without one keeps whatever was (or was not) chosen.
 */
export function recommendedChoices(groups: DirectSendGroup[], current: Record<string, DirectOrdsCnicChoice> = {}): Record<string, DirectOrdsCnicChoice> {
  const next = { ...current }
  for (const group of groups) {
    const recommended = group.kind === 'CHOOSE_CNIC' ? group.rows[0].default_cnic_choice : null
    if (recommended) next[group.key] = recommended
  }
  return next
}

export type DirectSendPart = {
  index: number
  event_ids: number[]
  cnic_choices: DirectOrdsCnicDecision[]
  send_now_event_ids: number[]
  /** How many selected punches fall in this part, with those that are left out of its request. */
  selected: number
  /** How many of this part's punches will really be sent. A part with none is not sent at all. */
  sending: number
}

/**
 * One request per part of at most 500 selected punches, each with its own
 * decisions. `leftOut` are punches that are never put in a request: ADD no
 * longer has them, or their check failed (ADD refuses a whole request that
 * names a punch it does not have).
 */
export function directSendParts(
  ids: number[], decisions: Pick<DirectSendDecisions, 'cnicChoices' | 'sendNowIds' | 'skips'>,
  leftOut: ReadonlySet<number> = new Set(), size = DIRECT_SEND_CHUNK,
): DirectSendPart[] {
  return chunkIds(ids, size).map((slice, index) => {
    const event_ids = slice.filter((id) => !leftOut.has(id))
    const inPart = new Set(event_ids)
    return {
      index, event_ids, selected: slice.length,
      cnic_choices: decisions.cnicChoices.filter((item) => inPart.has(item.event_id)),
      send_now_event_ids: decisions.sendNowIds.filter((id) => inPart.has(id)),
      sending: event_ids.filter((id) => !decisions.skips.has(id)).length,
    }
  })
}

const span = (rows: DirectOrdsPreviewRow[]) => {
  const times = rows.map((row) => row.device_event_time).sort()
  return times.length === 1 ? dateTime(times[0]) : `${dateTime(times[0])} – ${dateTime(times[times.length - 1])}`
}
const groupLabel = (group: DirectSendGroup) => {
  const row = group.rows[0]
  return `${row.display_name || `User ${row.user_id}`} · user ${row.user_id}${row.device_serial ? ` · ${row.device_serial}` : ''} · ${count(group.rows.length)} · ${span(group.rows)}`
}
const punchesIn = (groups: DirectSendGroup[]) => groups.reduce((total, group) => total + group.rows.length, 0)
/** How many different people (one user ID on one machine) a set of groups covers. */
const peopleIn = (groups: DirectSendGroup[]) => new Set(groups.flatMap((group) => group.rows.map((row) => `${row.zkt_device_id ?? row.device_serial ?? ''}|${row.user_id}`))).size
const people = (value: number) => `${value.toLocaleString()} ${value === 1 ? 'person' : 'people'}`
/** When the records around an uncovered punch end and start; never which one is "nearest". */
const recordEdges = (row: DirectOrdsPreviewRow) => [
  row.record_before_ended_at ? `the old CNIC's record ended ${dateTime(row.record_before_ended_at)}` : '',
  row.record_after_started_at ? `today's CNIC was first recorded ${dateTime(row.record_after_started_at)}` : '',
].filter(Boolean).join('; ')
const confirmReason = (row: DirectOrdsPreviewRow, punches = 1) => {
  if (row.punch_time_cnic === 'CHANGED_NEAR_PUNCH') {
    const edges = recordEdges(row)
    return `No record covers the punch time; the CNIC changed around it${edges ? ` (${edges}, punch ${dateTime(row.device_event_time)})` : ''}. Only a record within 30 minutes of the punch is offered.`
  }
  if (row.punch_time_cnic !== 'NONE') return "ADD's records at the punch time do not prove today's CNIC."
  if (row.record_position === 'BEFORE_FIRST_RECORD') {
    return `${punches === 1 ? 'This punch is' : 'These punches are'} older than ADD's first record of this user ID${row.first_observed_at ? ` (${dateTime(row.first_observed_at)})` : ''}; a user ID reused before then cannot be detected.`
  }
  if (row.record_position === 'BETWEEN_RECORDS') return "ADD has no record at the time of the punch, and the records before and after it are not the same person with today's CNIC."
  if (row.record_position === 'AFTER_LAST_RECORD') return "The punch is after ADD's last record of this user ID."
  return 'ADD has no record of who used this user ID at the time of the punch.'
}
/** The name to compare with today's gets a line of its own. */
const savedNameLine = (row: DirectOrdsPreviewRow) => {
  if (!row.punch_display_name) return ''
  const differs = row.name_check === 'DIFFERENT' || (row.evidence_signals || []).includes('NAME_DIFFERS')
  return `Name saved with the punch: ${row.punch_display_name}${differs ? " (not today's name)" : row.name_check === 'SHORTER' ? " (a shorter way of writing today's name)" : row.name_check === 'SAME' ? " (today's name)" : ''}`
}
/** A CNIC that was corrected since: whose punch it is, only the name saved with it can tell. */
const correctedSince = (row: DirectOrdsPreviewRow, punches: number) => {
  const one = punches === 1
  return <>
    <small>The older CNIC was corrected since, so nothing is chosen for you. Check the name first: the user ID may have been another person's when {one ? 'this punch was' : 'these punches were'} made.</small>
    <small><strong>{savedNameLine(row) || `No name was saved with ${one ? 'this punch' : 'these punches'}. Ask HR who had the user ID then.`}</strong></small>
    {!row.cnic_choices.includes('CURRENT') && <small>Today's CNIC can't be chosen here. Choose the older CNIC only if HR confirmed it.</small>}
  </>
}
/** The other notes of that card, without what the saved-name line and the reason already say. */
const confirmNotes = (row: DirectOrdsPreviewRow) => evidenceText({
  ...row,
  ...(row.punch_display_name ? { punch_display_name: null, name_check: null } : {}),
  evidence_signals: (row.evidence_signals || []).filter((signal) =>
    !(signal === 'NAME_DIFFERS' && row.punch_display_name) &&
    !(signal === 'PUNCH_BEFORE_FIRST_OBSERVATION' && row.punch_time_cnic === 'NONE' && row.record_position === 'BEFORE_FIRST_RECORD')),
})
const otherCnicLabel = (row: DirectOrdsPreviewRow) => row.punch_time_cnic_basis === 'RECORD_BEFORE_PUNCH'
  ? `CNIC on today's terminal user record until ${row.record_before_ended_at ? dateTime(row.record_before_ended_at) : 'just before the punch'}`
  : row.punch_time_cnic_basis === 'BRIDGED_GAP'
    ? 'CNIC at punch time (records before and after it)' : 'CNIC at punch time'
const todayLabel = (row: DirectOrdsPreviewRow) => row.punch_time_cnic === 'CHANGED_NEAR_PUNCH' && row.record_after_started_at
  ? `Today's CNIC ${formatCnic(row.current_cnic_masked)} (recorded from ${dateTime(row.record_after_started_at)})`
  : `Today's CNIC ${formatCnic(row.current_cnic_masked)}`

/**
 * Refused punches by reason, in the words of the automatic-release panel, most
 * punches first. Codes that read the same are one reason; `note` is the
 * server's own sentence for a refusal this dashboard has no words for.
 */
function refusedByReason(rows: DirectOrdsPreviewRow[]) {
  const reasons = new Map<string, { words: ReturnType<typeof holdWords>; rows: DirectOrdsPreviewRow[]; note: string }>()
  for (const row of rows) {
    const words = refusedWords(row.exclusion)
    const reason = reasons.get(words.title) || { words, rows: [], note: '' }
    reason.rows.push(row)
    reason.note ||= serverSentence(row.exclusion, row.exclusion_reason)
    reasons.set(words.title, reason)
  }
  return [...reasons.values()].sort((left, right) => right.rows.length - left.rows.length)
}

type PunchLine = { id: number; label: string; note: string; sent: boolean | null }
// A long list keeps only the lines on screen in the page, so thousands of selected punches open at once.
const VIRTUAL_FROM = 60
const LINE_HEIGHT = 36

function SelectedPunches({ lines }: { lines: PunchLine[] }) {
  const scroller = useRef<HTMLDivElement>(null)
  const printing = usePrinting(scroller)
  const virtual = lines.length > VIRTUAL_FROM && !printing
  const virtualizer = useVirtualizer({
    count: lines.length, getScrollElement: () => scroller.current, estimateSize: () => LINE_HEIGHT, overscan: 12, enabled: virtual,
  })
  const line = (item: PunchLine, position: number, style?: CSSProperties) => (
    <li key={item.id} style={style} aria-posinset={position + 1} aria-setsize={lines.length} className={item.sent === false ? 'is-skipped' : ''}>
      <span title={item.label}>{item.label}</span>
      <small title={item.note}>{item.note}</small>
    </li>
  )
  return (
    <div ref={scroller} className="direct-send-punches" role="group" aria-label="All punches in this send" tabIndex={0}>
      {virtual
        ? <ul aria-label="Selected punches" style={{ height: virtualizer.getTotalSize() }}>{virtualizer.getVirtualItems().map((item) => line(lines[item.index], item.index, {
          position: 'absolute', top: 0, left: 0, width: '100%', height: item.size, transform: `translateY(${item.start}px)`,
        }))}</ul>
        : <ul aria-label="Selected punches">{lines.map((item, position) => line(item, position))}</ul>}
    </div>
  )
}

/** A tick box that shows a dash when only some of its groups are ticked. */
function SelectAll({ state, onChange, title, detail }: { state: 'all' | 'some' | 'none'; onChange: (checked: boolean) => void; title: string; detail: string }) {
  return (
    <label className="check-field direct-send-all">
      <input
        type="checkbox"
        ref={(node) => { if (node) node.indeterminate = state === 'some' }}
        checked={state === 'all'}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span><strong>{title}</strong><small>{detail}</small></span>
    </label>
  )
}

type Checks = {
  rows: DirectOrdsPreviewRow[]
  /** Selected punches ADD no longer has. */
  missing: number[]
  /** Selected punches whose check failed; they are left out of the send. */
  unchecked: number[]
}
/** A part ADD saved, as it was saved. Nothing ticked or chosen afterwards can change it. */
type SavedPart = { run: DirectRun; sending: number; skipped: number; skips: Map<number, string> }
/** `known` is false when ADD did not answer: the part may or may not be saved. */
type PartFailure = { index: number; punches: number; message: string; known: boolean }
const NO_ROWS: DirectOrdsPreviewRow[] = []
const NOT_KNOWN = 'ADD did not answer, so it is not known whether this approval was saved. Press the button to try again; ADD never saves the same approval twice.'
/** A later check of the punches that could not be checked, added to what ADD already answered. */
const mergeChecks = (before: Checks, fresh: Checks): Checks => {
  const again = new Set(fresh.rows.map((row) => row.event_id))
  return {
    rows: [...before.rows.filter((row) => !again.has(row.event_id)), ...fresh.rows],
    missing: [...new Set([...before.missing, ...fresh.missing])],
    unchecked: fresh.unchecked,
  }
}
/** These punches and ADD's answer about them, word for word: a tick is kept only while this stays the same. */
const decisionBasis = (ids: number[], checks: Checks) =>
  JSON.stringify([ids, [...checks.rows].sort((left, right) => left.event_id - right.event_id)])
const STILL_BUSY = 'ADD stayed busy with earlier punches, so nothing of this was saved. Wait a minute and try again.'
/** A refusal every part would get too (wrong password, signed out, no connection): stop instead of repeating it. */
const stopsEveryPart = (failure: unknown) => !(failure instanceof ApiError) || failure.status === 401 || failure.status === 403 || isAddBusy(failure)
const runTotals = (runs: DirectRun[]) => runs.reduce((total, item) => ({
  selected: total.selected + item.selected, ready: total.ready + item.ready, waiting: total.waiting + item.waiting,
  confirmed: total.confirmed + item.confirmed, skipped: total.skipped + item.skipped, attention: total.attention + item.attention,
}), { selected: 0, ready: 0, waiting: 0, confirmed: 0, skipped: 0, attention: 0 })

export function DirectOrdsSend({ selected, single, clearSelection, refresh, openRequest, selectControl, selectedIds, emptyHint, toast }: {
  selected: AttendanceEvent[];
  /** One punch to send from its own row. It never replaces or clears the bulk selection. */
  single?: AttendanceEvent | null;
  clearSelection: () => void; refresh: () => void; openRequest: number; selectControl?: ReactNode;
  /** Every selected punch by id, including punches beyond the rows loaded in the ledger. */
  selectedIds?: number[];
  /** Said in place of "Tick the punches to send…" when none of them can be ticked. */
  emptyHint?: string;
  /** Short messages at the edge of the screen: this section can be many screens away from the row that was sent. */
  toast?: { notice: (message: string) => void; error: (message: string) => void };
}) {
  const notice = toast?.notice
  const [open, setOpen] = useState(false)
  // The punches the open dialog sends: one row's own punch, or (null) the selection.
  const [target, setTarget] = useState<AttendanceEvent[] | null>(null)
  // The selection by id is the truth; `selected` only has the rows the ledger has loaded.
  // Each punch counts once: ADD refuses a request that names a punch twice.
  const selectedCount = selectedIds ? new Set(selectedIds).size : selected.length
  const liveKey = [...new Set(target ? target.map((row) => row.id) : selectedIds ?? selected.map((row) => row.id))].join(',')
  // The open box keeps the punches it was opened with. A punch that Oracle confirms meanwhile leaves the
  // selection, but it must not empty the ticks: ADD skips it when the send is saved.
  const openedWith = useRef({ open: false, key: '' })
  if (!open || !openedWith.current.open) openedWith.current = { open, key: liveKey }
  const selectionKey = openedWith.current.key
  const ids = useMemo(() => (selectionKey ? selectionKey.split(',').map(Number) : []), [selectionKey])
  const [reason, setReason] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // The saved runs on screen: one, or the parts of one large approval.
  const [runs, setRuns] = useState<DirectRun[]>([])
  const [focus, setFocus] = useState<string | null>(null)
  const run = runs.find((item) => item.job_id === focus) || runs[0] || null
  const [history, setHistory] = useState<DirectRun[] | null>(null)
  const [historyFailed, setHistoryFailed] = useState(false)
  const [items, setItems] = useState<ItemPage>({ rows: [], next_cursor: null })
  const [cursor, setCursor] = useState(0)
  const [itemsFailed, setItemsFailed] = useState(false)
  const [itemsTry, setItemsTry] = useState(0)
  const [disconnected, setDisconnected] = useState(false)
  const [recheckOpen, setRecheckOpen] = useState(false)
  const [recheckPassword, setRecheckPassword] = useState('')
  const [rechecking, setRechecking] = useState(false)
  const [checks, setChecks] = useState<Checks | null>(null)
  const [checked, setChecked] = useState(0)
  const [checksError, setChecksError] = useState('')
  // "Check again" asks only for the punches that could not be checked and keeps every decision made so far.
  const [checkingAgain, setCheckingAgain] = useState(false)
  const [rechecked, setRechecked] = useState<number | null>(null)
  const recheckedNote = useRef<HTMLParagraphElement>(null)
  // The check that is running now: closing the dialog or changing the selection stops it.
  const checking = useRef<AbortController | null>(null)
  const [choices, setChoices] = useState<Record<string, DirectOrdsCnicChoice>>({})
  const [confirmed, setConfirmed] = useState<Record<string, boolean>>({})
  const [hrConfirmed, setHrConfirmed] = useState<Record<string, boolean>>({})
  const [sendNow, setSendNow] = useState(false)
  const [listOpen, setListOpen] = useState(false)
  // A large approval is saved part by part: what is saved stays saved when a later part fails.
  const [savedParts, setSavedParts] = useState<Map<number, SavedPart>>(new Map())
  const [partFailures, setPartFailures] = useState<PartFailure[]>([])
  const [sendProgress, setSendProgress] = useState<{ part: number; parts: number; waiting: boolean } | null>(null)
  // One request key per part, kept while that part's content is unchanged, so a retry can never save it twice.
  const partKeys = useRef(new Map<number, { signature: string; key: string }>())
  // A second click before the button is redrawn as busy must not start a second send.
  const approving = useRef(false)
  // What the ticks and choices were made on: these punches and ADD's answer about them, word for word.
  const decidedOn = useRef('')
  const activeId = useRef<string | null>(null)
  // A run opened from the address is far below the top of the page: bring it, or its message, into view once.
  const fromAddress = useRef(false)
  const sectionRef = useRef<HTMLElement>(null)
  const letGo = useRef<() => void>(() => undefined)
  // False once this panel has left the screen: a late answer must not write its run into the address of another page.
  const onScreen = useRef(true)
  useEffect(() => { onScreen.current = true; return () => { onScreen.current = false } }, [])
  const shownRuns = useShownRuns()
  // The punches of a part ADD already saved are closed: that part is never sent again, so nothing
  // on screen may look as if it could still change them. Only what is left can be decided.
  const closedIds = useMemo(
    () => new Set(chunkIds(ids).flatMap((slice, index) => (savedParts.has(index) ? slice : []))),
    [ids, savedParts],
  )
  const rows = useMemo(() => {
    const all = checks?.rows ?? NO_ROWS
    return closedIds.size ? all.filter((row) => !closedIds.has(row.event_id)) : all
  }, [checks, closedIds])
  const decisions = useMemo(() => directSendDecisions(rows, choices, confirmed, sendNow, hrConfirmed), [rows, choices, confirmed, sendNow, hrConfirmed])
  const leftOut = useMemo(() => new Set([...(checks?.missing ?? []), ...(checks?.unchecked ?? [])]), [checks])
  const parts = useMemo(() => directSendParts(ids, decisions, leftOut), [ids, decisions, leftOut])
  const pending = parts.filter((part) => part.sending > 0 && !savedParts.has(part.index))
  const willSend = pending.reduce((total, part) => total + part.sending, 0)
  // What was saved is counted as it was saved, not as the ticks stand now.
  const alreadySaved = [...savedParts.values()].reduce((total, part) => total + part.sending, 0)
  const savedSkipped = [...savedParts.values()].reduce((total, part) => total + part.skipped, 0)
  const willSkip = ids.length - closedIds.size - willSend
  // ADD refused every punch and there is nothing left to tick or to choose: a reason or a password would change nothing.
  const nothingToSend = checks !== null && !checks.unchecked.length && !savedParts.size && willSend === 0 &&
    ![decisions.confirm, decisions.left, decisions.choose, decisions.hr, decisions.autoSoon].some((open) => open.length > 0)
  // Why the send button is still grey. The two boxes are below a long list, behind the bottom bar: a press on the line goes to the empty one.
  const reasonBox = useRef<HTMLTextAreaElement>(null)
  const passwordBox = useRef<HTMLInputElement>(null)
  const reasonMissing = reasonGap(reason, 3)
  const stillNeeded = busy || checkingAgain ? '' : reasonMissing || (password ? '' : 'Type the administrator password.')
  const showNeeded = () => {
    const box = reasonMissing ? reasonBox.current : passwordBox.current
    box?.scrollIntoView?.({ block: 'center' })
    box?.focus({ preventScroll: true })
  }
  const singleRef = useRef(single)
  singleRef.current = single
  useEffect(() => {
    if (!openRequest) return
    setTarget(singleRef.current ? [singleRef.current] : null); setOpen(true); setError('')
  }, [openRequest])
  /** ADD's checks for these punches, part by part; null when the dialog closed or the selection changed meanwhile. */
  const readChecks = useCallback(async (wanted: number[], controller: AbortController) => {
    const result: Checks = { rows: [], missing: [], unchecked: [] }
    let failure = ''
    for (const part of chunkIds(wanted)) {
      try {
        const answer = await sendWithBusyRetry(() => api<DirectOrdsPreview>(`${root}/preview`, {
          method: 'POST', body: JSON.stringify({ event_ids: part }), signal: controller.signal,
        }), { retries: 2 })
        result.rows.push(...previewRows(answer))
        if (Array.isArray(answer?.missing_event_ids)) result.missing.push(...answer.missing_event_ids.filter((id) => typeof id === 'number'))
      } catch (problem) {
        if (controller.signal.aborted) return null
        // The other parts are still checked; this part is left out of the send.
        result.unchecked.push(...part)
        failure = checkProblem(problem)
      }
      if (controller.signal.aborted) return null
      setChecked((current) => current + part.length)
    }
    return { result, failure }
  }, [])
  useEffect(() => {
    // Every open re-reads the server's checks. Ticks and choices stay only for the same punches with the same
    // answer from ADD (Escape, a click beside the box); anything else starts without a tick.
    setChecks(null); setChecksError(''); setChecked(0)
    setSavedParts(new Map()); setPartFailures([]); setListOpen(false); partKeys.current = new Map()
    setCheckingAgain(false); setRechecked(null)
    if (!open || !ids.length) return
    const controller = new AbortController()
    checking.current = controller
    void readChecks(ids, controller).then((answer) => {
      if (!answer) return
      const basis = decisionBasis(ids, answer.result)
      if (basis !== decidedOn.current) {
        decidedOn.current = basis
        setChoices({}); setConfirmed({}); setHrConfirmed({}); setSendNow(false)
      }
      setChecks(answer.result); setChecksError(answer.failure)
    })
    return () => { controller.abort(); checking.current?.abort() }
  }, [open, ids, readChecks])
  // Only the punches that could not be checked are asked again. What ADD already answered stays, and so
  // does every tick and choice: each is bound to the evidence it was made on, so a stale one is skipped by ADD.
  const checkAgain = async () => {
    const unchecked = checks?.unchecked ?? []
    if (checkingAgain || busy || !unchecked.length) return
    const controller = new AbortController()
    checking.current = controller
    setCheckingAgain(true); setRechecked(null)
    const answer = await readChecks(unchecked, controller)
    if (!answer) return
    setCheckingAgain(false)
    setChecks((current) => (current ? mergeChecks(current, answer.result) : current))
    // Ticks made from now on also rest on this answer.
    if (checks) decidedOn.current = decisionBasis(ids, mergeChecks(checks, answer.result))
    setChecksError(answer.failure)
    // The message with the button goes away once every punch is checked; the result takes the focus it had.
    if (!answer.failure) setRechecked(unchecked.length)
  }
  useEffect(() => { if (rechecked !== null) recheckedNote.current?.focus() }, [rechecked])

  const loadHistory = useCallback(async () => {
    // The automatic releaser saves a run every few seconds; this list is for runs a person approved.
    const response = await api<{ rows: DirectRun[] }>(`${root}${queryString({ exclude_automatic: true, limit: HISTORY_LIMIT })}`)
    setHistory(Array.isArray(response.rows) ? response.rows.filter((row) => row.job_id && typeof row.selected === 'number') : [])
    setHistoryFailed(false)
  }, [])
  const readHistory = () => { setHistoryFailed(false); void loadHistory().catch(() => setHistoryFailed(true)) }
  const focusRun = useCallback((value: DirectRun) => {
    if (!onScreen.current) return
    activeId.current = value.job_id
    shownRuns.add(value.job_id)
    setFocus(value.job_id); setCursor(0); setItems({ rows: [], next_cursor: null })
    setItemsFailed(false); setItemsTry((value) => value + 1)
    const url = new URL(window.location.href)
    url.searchParams.set('direct_run', value.job_id)
    url.searchParams.set('view', 'all-events')
    window.history.replaceState(window.history.state, '', url)
  }, [shownRuns])
  const showRuns = useCallback((values: DirectRun[]) => {
    if (!values.length) return
    setRuns(values)
    focusRun(values[0])
  }, [focusRun])
  const openRun = useCallback((value: DirectRun) => showRuns([value]), [showRuns])
  /** Puts a finished run away. It stays in "Saved Oracle send runs". */
  const hideRuns = () => {
    activeId.current = null
    setRuns([]); setFocus(null); setItems({ rows: [], next_cursor: null }); setCursor(0); setError('')
    const url = new URL(window.location.href)
    url.searchParams.delete('direct_run')
    window.history.replaceState(window.history.state, '', url)
    // The button goes away with the box: the keyboard goes on at the list that keeps the run.
    sectionRef.current?.querySelector<HTMLElement>('.attendance-direct-history > summary')?.focus({ preventScroll: true })
  }
  useEffect(() => {
    const restore = (back?: PopStateEvent) => {
      const id = new URLSearchParams(window.location.search).get('direct_run')
      if (id && id !== activeId.current) {
        fromAddress.current = !back && shownRuns.isNew(id)
        void api<DirectRun>(`${root}/${encodeURIComponent(id)}`).then(openRun).catch((failure) => { shownRuns.add(id); setError(message(failure)) })
      }
    }
    restore()
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [openRun, shownRuns])
  useEffect(() => {
    if (!fromAddress.current || (!run && !error)) return
    fromAddress.current = false
    letGo.current = holdInView(sectionRef.current)
  }, [run, error])
  useEffect(() => () => letGo.current(), [])
  const unfinished = runs.filter((item) => !finished.has(item.status)).map((item) => item.job_id).join(',')
  useEffect(() => {
    if (!unfinished) return
    const jobIds = unfinished.split(',')
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const fresh = await Promise.all(jobIds.map((id) => api<DirectRun>(`${root}/${encodeURIComponent(id)}`)))
        if (!cancelled) {
          // A run that is no longer on screen is simply not in the list to update.
          setRuns((current) => current.map((item) => fresh.find((value) => value.job_id === item.job_id) || item))
          setDisconnected(false); refresh()
          if (fresh.every((value) => finished.has(value.status))) {
            const sum = runTotals(runs.map((item) => fresh.find((value) => value.job_id === item.job_id) || item))
            notice?.(`Sending finished: ${sum.confirmed.toLocaleString()} confirmed, ${sum.skipped.toLocaleString()} skipped, ${sum.attention.toLocaleString()} ${sum.attention === 1 ? 'needs' : 'need'} attention.`)
          }
        }
      } catch { if (!cancelled) setDisconnected(true) }
      if (!cancelled) timer = setTimeout(poll, 2500)
    }
    timer = setTimeout(poll, 2500)
    return () => { cancelled = true; clearTimeout(timer); setDisconnected(false) }
    // `runs` is left out on purpose: the effect starts again whenever a run finishes.
  }, [unfinished, refresh, notice])
  useEffect(() => {
    if (!run) return
    const controller = new AbortController()
    void api<ItemPage>(`${root}/${encodeURIComponent(run.job_id)}/items${queryString({ cursor, limit: 50 })}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) { setItems(result); setItemsFailed(false) } })
      .catch(() => { if (!controller.signal.aborted) setItemsFailed(true) })
    return () => controller.abort()
  }, [run?.job_id, run?.ready, run?.waiting, run?.confirmed, run?.skipped, run?.attention, cursor, itemsTry])

  const approve = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || approving.current || checkingAgain || !ids.length || checks === null || !pending.length) return
    approving.current = true
    const sentSelection = target === null
    const saved = new Map(savedParts)
    const failures: PartFailure[] = []
    setBusy(true); setError(''); setPartFailures([])
    for (const part of pending) {
      const signature = JSON.stringify([part.event_ids, reason.trim(), part.cnic_choices, part.send_now_event_ids])
      const known = partKeys.current.get(part.index)
      const key = known?.signature === signature ? known.key : idempotency('direct-ords')
      partKeys.current.set(part.index, { signature, key })
      const progress = { part: part.index + 1, parts: parts.length, waiting: false }
      setSendProgress(progress)
      try {
        const run = await sendWithBusyRetry(() => api<DirectRun>(root, { method: 'POST', body: JSON.stringify({
          event_ids: part.event_ids, reason: reason.trim(), password,
          idempotency_key: key,
          cnic_choices: part.cnic_choices, send_now_event_ids: part.send_now_event_ids,
        }) }), { onBusy: () => setSendProgress({ ...progress, waiting: true }) })
        // Kept as it was saved: how many go to Oracle, and why each of the others was skipped.
        saved.set(part.index, {
          run, sending: part.sending, skipped: part.selected - part.sending,
          skips: new Map(part.event_ids.flatMap((id): Array<[number, string]> => {
            const why = decisions.skips.get(id)
            return why ? [[id, why]] : []
          })),
        })
      } catch (failure) {
        // ADD refuses a key it saved for another selection; the next try gets a new one.
        if (failure instanceof ApiError && failure.code === 'IDEMPOTENCY_CONFLICT') partKeys.current.delete(part.index)
        const known = outcomeKnown(failure)
        failures.push({
          index: part.index, punches: part.sending, known,
          message: !known ? NOT_KNOWN : failure instanceof ApiError && failure.code === 'ADD_BUSY' ? STILL_BUSY : message(failure),
        })
        if (passwordRejected(failure)) setPassword('')
        if (stopsEveryPart(failure)) break
      }
    }
    approving.current = false
    setSendProgress(null); setBusy(false)
    const savedRuns = parts.flatMap((part) => saved.get(part.index)?.run ?? [])
    try {
      if (!failures.length) {
        decidedOn.current = ''
        showRuns(savedRuns); setOpen(false); setTarget(null); setPassword(''); setReason('')
        if (sentSelection) clearSelection()
        partKeys.current = new Map()
        const sum = runTotals(savedRuns)
        notice?.(`${count(sum.selected - sum.skipped)} accepted for sending${sum.skipped ? `, ${sum.skipped.toLocaleString()} skipped` : ''}. Progress is shown above the list.`)
      } else {
        // The dialog stays open on what is left; the saved parts already show their progress behind it.
        setSavedParts(saved); setPartFailures(failures)
        if (parts.length === 1) setError(failures[0].message)
        showRuns(savedRuns)
      }
      if (savedRuns.length) void loadHistory().catch(() => undefined)
      refresh()
    } catch (failure) { setError(message(failure)) }
  }
  const close = () => { if (!busy) { setOpen(false); setTarget(null); setPassword(''); setError('') } }
  const recheck = async (event: FormEvent) => {
    event.preventDefault()
    if (!run || rechecking) return
    setRechecking(true); setError('')
    try {
      const saved = await api<DirectRun>(`${root}/${encodeURIComponent(run.job_id)}/recheck`, {
        method: 'POST', body: JSON.stringify({ password: recheckPassword }),
      })
      setRuns((current) => current.map((item) => (item.job_id === saved.job_id ? saved : item)))
      focusRun(saved); setRecheckOpen(false); setRecheckPassword(''); refresh()
    } catch (failure) { if (passwordRejected(failure)) setRecheckPassword(''); setError(message(failure)) }
    finally { setRechecking(false) }
  }

  // The sections only change with the checks and the decisions, not with every key typed in the reason.
  const sections = useMemo(() => {
    if (checks === null) return null
    const confirmPunches = punchesIn(decisions.confirm)
    const confirmTicked = decisions.confirm.filter((group) => confirmed[group.key]).length
    const choosePunches = punchesIn(decisions.choose)
    const recommended = decisions.choose.filter((group) => group.rows[0].default_cnic_choice)
    const onRecommended = recommended.filter((group) => decisions.chosen(group) === group.rows[0].default_cnic_choice)
    const needChoice = punchesIn(decisions.choose.filter((group) => !decisions.chosen(group)))
    const hrTicked = decisions.hr.filter((group) => hrConfirmed[group.key]).length
    return <>
      {decisions.confirm.length > 0 && <section className="attendance-direct-check pattern-waiting" aria-label="Confirm today's CNIC">
        <header className="direct-send-head"><strong>Confirm today's CNIC</strong><span>{count(confirmPunches)} · {people(peopleIn(decisions.confirm))} · {confirmTicked.toLocaleString()} of {decisions.confirm.length.toLocaleString()} ticked</span></header>
        <small>Tick only when the same person had this user ID at the time of the punch: check the names, and ask HR when you are not sure. Unticked punches are skipped and stay held.</small>
        <SelectAll
          state={tickState(decisions.confirm, confirmed)}
          onChange={(value) => setConfirmed((current) => ({ ...current, ...tickAll(decisions.confirm, 'CONFIRM_TODAY', value) }))}
          title="Select all"
          detail={`Use today's CNIC for ${confirmPunches === 1 ? '' : 'all '}${count(confirmPunches)} of ${people(peopleIn(decisions.confirm))} in this list.`}
        />
        <div className="direct-send-list">{decisions.confirm.map((group) => { const row = group.rows[0]; const notes = confirmNotes(row); const savedName = savedNameLine(row); return <label key={group.key} className="check-field"><input type="checkbox" checked={Boolean(confirmed[group.key])} onChange={(event) => { const value = event.target.checked; setConfirmed((current) => ({ ...current, [group.key]: value })) }} /><span><strong>Use today's CNIC {formatCnic(row.current_cnic_masked)} for {groupLabel(group)}</strong>{savedName && <strong>{savedName}</strong>}<small>{confirmReason(row, group.rows.length)}{notes ? ` What ADD's records show: ${notes}.` : ''}</small></span></label> })}</div>
      </section>}
      {decisions.left.length > 0 && <section className="attendance-direct-check pattern-waiting" aria-label="People who have left">
        <header className="direct-send-head"><strong>People who have left</strong><span>{count(punchesIn(decisions.left))} · {people(peopleIn(decisions.left))} · {decisions.left.filter((group) => confirmed[group.key]).length.toLocaleString()} of {decisions.left.length.toLocaleString()} ticked</span></header>
        <small>These people are no longer on the machine. Their name and CNIC were saved from the HR details. Check both, then tick the person. Unticked punches are skipped and stay held.</small>
        <div className="direct-send-list">{decisions.left.map((group) => <label key={group.key} className="check-field"><input type="checkbox" checked={Boolean(confirmed[group.key])} onChange={(event) => { const value = event.target.checked; setConfirmed((current) => ({ ...current, [group.key]: value })) }} /><span><strong>Use CNIC {formatCnic(group.rows[0].current_cnic_masked)} from HR for {groupLabel(group)}</strong><small>Tick only when the name and the CNIC are right.</small></span></label>)}</div>
      </section>}
      {decisions.choose.length > 0 && <section className="attendance-direct-check pattern-waiting" aria-label="CNIC changed since the punch">
        <header className="direct-send-head"><strong>CNIC changed since {choosePunches === 1 ? 'this punch' : 'these punches'}</strong><span>{count(choosePunches)} · {people(peopleIn(decisions.choose))}</span></header>
        <small>The machine had a different CNIC for this user ID at or near the time of the punch. ADD sends that older CNIC unless you choose today's. If the older CNIC was corrected since, ADD sends neither until you choose. Today's CNIC is offered only when it is the same person's record. Where no record covers the punch, only a record within 30 minutes of it is offered and nothing is chosen for you.</small>
        <div className="direct-send-bulk">
          {recommended.length > 0 && <button className="button secondary small" type="button" onClick={() => setChoices((current) => recommendedChoices(decisions.choose, current))}>Use the recommended CNIC for all</button>}
          <small role="status">{recommended.length > 0 ? `The recommended CNIC is chosen for ${count(punchesIn(onRecommended))} of ${count(punchesIn(recommended))} that have one.` : 'ADD has no recommendation for these.'}{needChoice > 0 ? ` ${count(needChoice)} still ${needChoice === 1 ? 'needs' : 'need'} your choice.` : ''}</small>
        </div>
        <div className="direct-send-list">{decisions.choose.map((group) => { const row = group.rows[0]; const choice = decisions.chosen(group); const notes = row.punch_time_cnic_corrected ? confirmNotes(row) : evidenceText(row); return <fieldset key={group.key}><legend>{groupLabel(group)}</legend>{row.punch_time_cnic_held_by_other && <small className="attention-copy">Another active terminal user has the punch-time CNIC today. Choosing it confirms that HR verified this employee, not that user, punched.</small>}{row.punch_time_cnic_corrected && correctedSince(row, group.rows.length)}{row.punch_time_cnic === 'CHANGED_NEAR_PUNCH' && <small>{confirmReason(row)}{notes ? ` What ADD's records show: ${notes}.` : ''}</small>}{row.cnic_choices.includes('PUNCH_TIME') && <label><input type="radio" name={`cnic-${group.key}`} checked={choice === 'PUNCH_TIME'} onChange={() => setChoices((current) => ({ ...current, [group.key]: 'PUNCH_TIME' }))} /> {otherCnicLabel(row)} {formatCnic(row.punch_time_cnic_masked)}{row.punch_time_display_name ? ` (${row.punch_time_display_name})` : ''}{row.default_cnic_choice === 'PUNCH_TIME' ? ' · recommended' : ''}</label>}{row.cnic_choices.includes('CURRENT') && <label><input type="radio" name={`cnic-${group.key}`} checked={choice === 'CURRENT'} onChange={() => setChoices((current) => ({ ...current, [group.key]: 'CURRENT' }))} /> {todayLabel(row)}</label>}{!choice && <small>No CNIC chosen; {group.rows.length === 1 ? 'this punch is' : 'these punches are'} skipped.</small>}</fieldset> })}</div>
      </section>}
      {decisions.hr.length > 0 && <section className="attendance-direct-check pattern-waiting" aria-label="HR must confirm who punched">
        <header className="direct-send-head"><strong>HR must confirm who punched</strong><span>{count(decisions.hr.length)} · {people(peopleIn(decisions.hr))} · {hrTicked.toLocaleString()} of {decisions.hr.length.toLocaleString()} ticked</span></header>
        <small>ADD's records show another person or another CNIC on the same user ID around these punches, so ADD does not decide. Tick a punch only after HR confirmed that today's person made it; ADD then sends it with today's name and CNIC. Unticked punches are skipped and stay held.{peopleIn(decisions.hr) > 1 && ' If HR has answered for one person only, close this window, search for that person and send only those punches.'}</small>
        <SelectAll
          state={tickState(decisions.hr, hrConfirmed)}
          onChange={(value) => setHrConfirmed(tickAll(decisions.hr, 'CONFIRM_HR', value))}
          title="Select all (HR confirmed every one)"
          detail={decisions.hr.length === 1 ? 'Only when HR checked this punch.' : `Only when HR checked each of these ${count(decisions.hr.length)}.`}
        />
        <div className="direct-send-list">{decisions.hr.map((group) => { const row = group.rows[0]; return <label key={group.key} className="check-field"><input type="checkbox" checked={Boolean(hrConfirmed[group.key])} onChange={(event) => { const value = event.target.checked; setHrConfirmed((current) => ({ ...current, [group.key]: value })) }} /><span><strong>HR confirmed: {row.display_name || `User ${row.user_id}`}, CNIC {formatCnic(row.current_cnic_masked)}, made this punch</strong><small>{rowLabel(row)}</small>{hrEvidence(row).map((line) => <small key={line}>{line}</small>)}</span></label> })}</div>
      </section>}
      {decisions.autoSoon.length > 0 && <label className="check-field attendance-direct-check"><input type="checkbox" checked={sendNow} onChange={(event) => setSendNow(event.target.checked)} /><span><strong>Send {count(decisions.autoSoon.length)} now anyway</strong><small>ADD releases {decisions.autoSoon.filter((row) => row.auto_release_at_next_snapshot).length.toLocaleString()} of these by itself the next time it reads the people from the machine and checks {decisions.autoSoon.filter((row) => !row.auto_release_at_next_snapshot).length.toLocaleString()} again then (normally within 15 minutes). Unticked punches are skipped and keep waiting for that.</small></span></label>}
      {decisions.refused.length > 0 && <section className="attendance-direct-check pattern-blocked" aria-label="Punches that cannot be sent">
        <header className="direct-send-head"><strong>{count(decisions.refused.length)} cannot be sent</strong><span>They are skipped and stay safe in ADD.</span></header>
        <ul className="direct-send-refused">{refusedByReason(decisions.refused).map(({ rows: list, words, note }) => <li key={words.title}>
          <strong>{count(list.length)} · {words.title}</strong>
          <small>{words.why} {words.todo}{note ? ` ADD's note: ${note}` : ''}</small>
          <ul aria-label={`Punches: ${words.title}`} tabIndex={0}>{list.slice(0, 50).map((row) => <li key={row.event_id}>{rowLabel(row)}{row.exclusion === 'CNIC_CONFLICT' && evidenceText(row) ? ` (${evidenceText(row)})` : ''}</li>)}</ul>
          {list.length > 50 && <small>And {count(list.length - 50)} more.</small>}
        </li>)}</ul>
      </section>}
      {decisions.replacing > 0 && <p className="message pattern-waiting">{count(decisions.replacing)} {decisions.replacing === 1 ? 'replaces' : 'replace'} an earlier approval that stopped before anything was sent to Oracle.</p>}
    </>
  }, [checks, decisions, confirmed, hrConfirmed, sendNow])

  // Every selected punch with what will happen to it; built only while the list is open.
  const lines = useMemo<PunchLine[]>(() => {
    if (!listOpen) return []
    const preview = new Map((checks?.rows ?? NO_ROWS).map((row) => [row.event_id, row]))
    const loaded = new Map((target ?? selected).map((row) => [row.id, row]))
    const missing = new Set(checks?.missing ?? [])
    const unchecked = new Set(checks?.unchecked ?? [])
    const savedSkips = new Map([...savedParts.values()].flatMap((part) => [...part.skips]))
    return ids.map((id) => {
      const row = preview.get(id)
      const known = loaded.get(id)
      // A punch beyond the loaded rows is named from the check's own answer.
      const label = row ? rowLabel(row)
        : known ? `${known.display_name || `User ${known.user_id}`} · user ${known.user_id}${known.device_serial ? ` · ${known.device_serial}` : ''} · ${dateTime(known.device_event_time)}`
          : `Punch ${id}`
      if (checks === null) return { id, label, note: 'Checking…', sent: null }
      if (missing.has(id)) return { id, label, note: 'Skipped · No longer in ADD', sent: false }
      if (unchecked.has(id)) return { id, label, note: 'Left out · ADD could not check it', sent: false }
      if (closedIds.has(id)) {
        const saved = savedSkips.get(id)
        return saved ? { id, label, note: `Saved as skipped · ${saved}`, sent: false } : { id, label, note: 'Already saved in this send', sent: true }
      }
      const why = decisions.skips.get(id)
      return why ? { id, label, note: `Skipped · ${why}`, sent: false } : { id, label, note: 'Will be sent', sent: true }
    })
    // `selected` is a new array on every ledger render; its rows only name punches the checks have not named yet.
  }, [listOpen, ids, checks, decisions, target, selected, closedIds, savedParts])

  // Of the punches that can still be decided; what a saved part skipped is counted with that part.
  const stillOpen = (list: number[] | undefined) => (list ?? []).filter((id) => !closedIds.has(id)).length
  const skippedReasons = [
    ...decisions.skippedReasons,
    ...(stillOpen(checks?.missing) ? [{ text: 'No longer in ADD', count: stillOpen(checks?.missing) }] : []),
    ...(stillOpen(checks?.unchecked) ? [{ text: 'ADD could not check these; they are left out', count: stillOpen(checks?.unchecked) }] : []),
  ]
  const totals = runTotals(runs)
  const heading = runs.some((item) => item.status === 'RUNNING') ? 'Preparing delivery'
    : runs.some((item) => item.status === 'WAITING_ORACLE') ? 'Waiting for Oracle'
      : totals.attention || totals.skipped ? 'Finished with items to review' : 'Finished'
  const runLink = (item: DirectRun) => <a href={withBase(`/attendance?view=all-events&direct_run=${encodeURIComponent(item.job_id)}`)} target="_blank" rel="noreferrer">Saved run link</a>
  const approveLabel = busy
    ? sendProgress && sendProgress.parts > 1
      ? `${sendProgress.waiting ? 'ADD is busy, trying again' : 'Saving'} part ${sendProgress.part} of ${sendProgress.parts}…`
      : sendProgress?.waiting ? 'ADD is busy, trying again…' : 'Saving approval…'
    : checks === null ? `Approve and send ${count(ids.length)}`
      : `${savedParts.size ? 'Try again: approve' : 'Approve'} and send ${count(willSend)}`

  return <section ref={sectionRef} className={`attendance-direct-send ${selectedCount ? 'has-selection' : ''}`} aria-label="Send selected punches to Oracle">
    <div className="attendance-direct-toolbar">
      {selectControl}
      <div className="attendance-direct-summary"><strong>{selectedCount ? `${count(selectedCount)} selected` : 'Send saved punches to Oracle'}</strong><small>{selectedCount > DIRECT_SEND_CHUNK ? `ADD checks and saves them in parts of ${DIRECT_SEND_CHUNK}; Oracle confirmation decides the final status.` : selectedCount ? 'ADD saves one audited run; Oracle confirmation decides the final status.' : emptyHint || 'Tick the punches to send. ADD checks every punch again before it goes to Oracle.'}</small></div>
      <div className="attendance-direct-actions">{selectedCount > 0 && <button className="button secondary" type="button" onClick={clearSelection}>Clear selection</button>}<button className="button primary" type="button" disabled={!selectedCount} onClick={() => { setTarget(null); setOpen(true); setError('') }}>Send {selectedCount ? count(selectedCount) : 'selected punches'}</button></div>
    </div>
    {run && <div className="attendance-direct-progress" role="status" aria-live="polite">
      <div className="attendance-direct-heading"><strong>{heading}</strong><span>{!unfinished && <button className="text-button" type="button" onClick={hideRuns}>Hide</button>}{runs.length === 1 && runLink(run)}</span></div>
      <p>{dateTime(run.created_at)} · {run.actor} · {count(totals.selected)}</p>
      {runs.length > 1 && <p>Saved in {runs.length} parts of up to {DIRECT_SEND_CHUNK} punches. The numbers are all parts together.</p>}
      <div className="attendance-direct-counts"><span><strong>{totals.ready.toLocaleString()}</strong> preparing</span><span><strong>{totals.waiting.toLocaleString()}</strong> waiting</span><span><strong>{totals.confirmed.toLocaleString()}</strong> confirmed</span><span><strong>{totals.skipped.toLocaleString()}</strong> skipped</span><span><strong>{totals.attention.toLocaleString()}</strong> {totals.attention === 1 ? 'needs' : 'need'} attention</span></div>
      {runs.length > 1 && <ul className="direct-send-parts">{runs.map((item, index) => <li key={item.job_id}><button className="text-button" type="button" aria-pressed={item.job_id === run.job_id} onClick={() => focusRun(item)}>Part {index + 1} · {count(item.selected)} · {item.confirmed.toLocaleString()} confirmed · {item.skipped.toLocaleString()} skipped</button> {runLink(item)}</li>)}</ul>}
      {disconnected && <p>Connection lost. Your run is saved and continues on ADD. Reconnecting…</p>}
      {totals.waiting + totals.ready > 100 && <p>Oracle takes forced punches in small batches so live punches are never delayed. A large send takes a while; you can leave this page and it keeps going.</p>}
      {finished.has(run.status) && !!run.legacy_recheckable && <button className="button secondary" type="button" onClick={() => { setRecheckOpen(true); setError('') }}>Check {count(run.legacy_recheckable)} already in Oracle</button>}
      {totals.skipped > 0 && <p>Skipped punches stay safe in ADD.{items.rows.length > 0 ? ' Open “See punch results” below for the reason of each one.' : ''}</p>}
      {itemsFailed && <p role="status">The punch results could not be loaded. <button className="text-button" type="button" onClick={() => setItemsTry((value) => value + 1)}>Try again</button></p>}
      {items.rows.length > 0 && <details><summary>See punch results{runs.length > 1 ? ` of part ${runs.indexOf(run) + 1}` : ''}</summary><ul>{items.rows.map((item) => <li key={item.item_id}>{itemLabel(item)}: <strong>{humanizeStatus(item.status)}</strong>{hasHoldWords(item.error_code) ? ` · ${holdWords(item.error_code).title}` : item.reason ? ` · ${item.reason}` : ''}</li>)}</ul><div className="attendance-direct-pages"><button className="button secondary" type="button" disabled={!cursor} onClick={() => setCursor(0)}>First</button><button className="button secondary" type="button" disabled={!items.next_cursor} onClick={() => setCursor(items.next_cursor || 0)}>Next</button></div></details>}
    </div>}
    {error && !open && <p className="message pattern-blocked" role="alert">{error}</p>}
    <details className="attendance-direct-history" onToggle={(event) => { if (event.currentTarget.open) readHistory() }}><summary>Saved Oracle send runs</summary><ul>{(history ?? []).map((item) => <li key={item.job_id}><button className="text-button" type="button" aria-current={item.job_id === run?.job_id ? 'true' : undefined} onClick={() => openRun(item)}>{dateTime(item.created_at)} · {count(item.selected)} · {item.confirmed.toLocaleString()} confirmed</button></li>)}</ul>{history?.length === HISTORY_LIMIT && <p>The newest {HISTORY_LIMIT} runs are shown.</p>}{historyFailed ? <p role="alert">The saved runs could not be loaded. <button className="text-button" type="button" onClick={readHistory}>Retry</button></p> : history === null ? <p>Loading…</p> : !history.length && <p>No saved runs yet.</p>}</details>
    {open && <Dialog titleId="direct-ords-title" title={`Send ${count(ids.length)} to Oracle`} description="ADD will submit these saved punches under your administrator decision and show actual Oracle results." className="direct-send-panel" onClose={close}><form className="dialog-body direct-send" onSubmit={approve}>
      <details className="direct-send-rules"><summary>How ADD decides which CNIC is sent</summary><p>ADD uses a CNIC saved with the punch when available. Otherwise it compares the CNIC the terminal held for this user ID at punch time with today's CNIC, and asks you when they differ or when it has no record: today's CNIC alone does not prove who owned the terminal user ID when an older punch happened. A punch whose records show another CNIC or person is never sent on your choice alone: HR must confirm who punched. Punches with a wrong clock or an impossible date are never sent. Punches of a person who is not on the terminal now, or who has no CNIC, are skipped. If the person has left and the details from HR are saved, ADD shows the name and the CNIC and you can send them. Older damaged punch IDs are checked against records already in Oracle; they are never sent as new punches. Any other reason ADD was holding a punch for is set aside by your approval. Oracle may still refuse a punch, or flag one that does not match what it has; punches Oracle has confirmed, or that are on their way, are not sent twice.</p></details>
      {checks === null && <p className="message pattern-waiting" role="status" data-loading>Checking punch times, CNICs and automatic releases…{ids.length > DIRECT_SEND_CHUNK ? ` ${Math.min(checked, ids.length).toLocaleString()} of ${ids.length.toLocaleString()} checked.` : ''}</p>}
      {checksError && <div className="message pattern-blocked" role="alert"><span>ADD could not check {count(checks?.unchecked.length ?? 0)} ({checksError}). They are left out of this send and stay as they are. Your ticks and choices are kept.</span><button className="button secondary small" type="button" aria-disabled={checkingAgain || busy} onClick={() => void checkAgain()}>{checkingAgain ? 'Checking again…' : 'Check again'}</button></div>}
      {rechecked !== null && <p ref={recheckedNote} className="message pattern-confirmed" role="status" tabIndex={-1}>ADD has now checked {rechecked === 1 ? 'that 1 punch' : `those ${count(rechecked)}`}. Your ticks and choices are as you left them.</p>}
      {sections}
      <details className="attendance-direct-review" open={listOpen} onToggle={(event) => setListOpen(event.currentTarget.open)}><summary>{ids.length === 1 ? 'The punch in this send' : `All ${count(ids.length)} in this send`}</summary>{listOpen && <SelectedPunches lines={lines} />}</details>
      <label>Reason for sending<textarea ref={reasonBox} required disabled={nothingToSend} minLength={3} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} /></label>
      <label>Administrator password<input ref={passwordBox} type="password" required disabled={nothingToSend} autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} /></label>
      {error && <p className="message pattern-blocked" role="alert">{error}</p>}
      {parts.length > 1 && partFailures.length > 0 && <div className="message pattern-blocked" role="alert"><div>
        {partFailures.map((failure) => <p key={failure.index}>{failure.known
          ? <><strong>Part {failure.index + 1} of {parts.length} was not saved ({count(failure.punches)}).</strong> {failure.message}</>
          : <><strong>ADD did not answer for part {failure.index + 1} of {parts.length} ({count(failure.punches)}).</strong> It may or may not be saved.</>}</p>)}
        <p>{savedParts.size > 0 ? `${count(alreadySaved)} in ${savedParts.size === 1 ? 'the other part' : `${savedParts.size} other parts`} ${alreadySaved === 1 ? 'is saved and keeps' : 'are saved and keep'} going to Oracle. ` : ''}Press the button below to try again; ADD never saves a part twice.</p>
      </div></div>}
      <footer className="direct-send-footer">
        {checks !== null && <div className="direct-send-outcome" role="status" aria-live="polite">
          <strong>{count(willSend)} will be sent · {count(willSkip)} will be skipped</strong>
          {alreadySaved > 0 && <small>{count(alreadySaved)} already saved in this send{savedSkipped > 0 ? `, and ${count(savedSkipped)} skipped with them. A tick made now does not change a saved part; select a skipped punch again after this send` : ''}.</small>}
          {skippedReasons.length > 0 && <ul aria-label="Why punches are skipped" tabIndex={0}>{skippedReasons.map((item) => <li key={item.text}>{count(item.count)}: {item.text}</li>)}</ul>}
          {pending.length > 1 && <small>Sent in {pending.length} parts of up to {DIRECT_SEND_CHUNK} punches, with this one reason and password. ADD saves one run per part.</small>}
        </div>}
        <div className="dialog-actions">{checks !== null && willSend > 0 && <button className={`text-button actions-hint direct-send-needed${stillNeeded ? '' : ' is-complete'}`} type="button" onClick={showNeeded}>{stillNeeded}</button>}<button className="button secondary" type="button" disabled={busy} onClick={close}>Cancel</button><button className="button primary" disabled={busy || checkingAgain || checks === null || willSend === 0 || !password || reason.trim().length < 3}>{approveLabel}</button></div>
      </footer>
    </form></Dialog>}
    {recheckOpen && run && <Dialog titleId="direct-ords-recheck-title" title="Check saved Oracle punches" description="ADD will compare the approved punches with rows already in Oracle. It will not insert another Oracle punch." onClose={() => { if (!rechecking) { setRecheckOpen(false); setRecheckPassword('') } }}><form className="dialog-body" onSubmit={recheck}>
      <p>Check {count(run.legacy_recheckable || 0)} from this saved run. Only an exact match of machine, employee, time, CNIC, punch and original ID can become confirmed. Anything else stays for review.</p>
      <label>Administrator password<input type="password" required autoComplete="current-password" value={recheckPassword} onChange={(event) => setRecheckPassword(event.target.value)} /></label>
      {error && <p className="message pattern-blocked" role="alert">{error}</p>}
      <footer className="dialog-actions"><button className="button secondary" type="button" disabled={rechecking} onClick={() => { setRecheckOpen(false); setRecheckPassword('') }}>Cancel</button><button className="button primary" disabled={rechecking || !recheckPassword}>{rechecking ? 'Saving check…' : 'Check Oracle records'}</button></footer>
    </form></Dialog>}
  </section>
}
