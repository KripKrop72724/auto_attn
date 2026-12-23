// The Attendance list's filters as plain data: what they are, how they are
// kept in the page address, and which request they become. Nothing here
// touches React or the network, so "the filter says X, the server got Y" can
// be tested directly.

import { formatCnic } from '../../lib/cnic'
import { bare } from '../../lib/deviceSearch'
import { humanizeStatus } from '../../status'
import type { CheckinNotificationStatus, Device } from '../../types'
import { HOLD_GROUP_ORDER, holdGroupWords, holdWords, type HoldGroup } from '../holdReasons'

export type AttendanceRange = 'latest' | 'today' | 'last24' | 'last7' | 'custom'
export type DeliveryGroup = 'sent' | 'waiting' | 'not_matched' | 'set_aside' | 'problem'
export type IdentityChoice = 'saved' | 'synced' | 'held_synced' | 'not_linked' | 'named' | 'unnamed'
export type Division = '' | 'life' | 'health'
export type ManualChoice = '' | 'only' | 'exclude'

/** One exact person: a user ID on one machine. The name is only for the chip. */
export interface PersonPick {
  connector_id: string
  user_id: string
  name?: string
  device_name?: string
}

export interface AttendanceFilters {
  /** Free text: name, user ID or UID. */
  q: string
  /** Exactly 13 digits, or empty. Kept in memory only, never in the page address. */
  cnic: string
  people: PersonPick[]
  division: Division
  device_ids: string[]
  range: AttendanceRange
  /** Custom range, as typed (Pakistan time, `2026-08-12T10:00`). */
  from_time: string
  to_time: string
  delivery_groups: DeliveryGroup[]
  /** Raw delivery codes, for the "Technical status" section. */
  ords_statuses: string[]
  identity: IdentityChoice[]
  /** Why the automatic release skipped the punch: a group key in lower case or an exact code. */
  hold: string[]
  /** Punches whose approval was sent, then stopped. */
  hold_review: boolean
  punch: string[]
  sources: string[]
  clock: string[]
  notify_statuses: CheckinNotificationStatus[]
  manual: ManualChoice
}

export const emptyFilters: AttendanceFilters = {
  q: '', cnic: '', people: [], division: '', device_ids: [], range: 'latest', from_time: '', to_time: '',
  delivery_groups: [], ords_statuses: [], identity: [], hold: [], hold_review: false,
  punch: [], sources: [], clock: [], notify_statuses: [], manual: '',
}

/** The server accepts at most this many machines, and this many people, in one request. */
export const MAX_DEVICES = 50
export const MAX_PEOPLE = 50

type Option<T extends string> = { value: T; label: string; hint?: string }

export const RANGE_OPTIONS: Array<Option<AttendanceRange>> = [
  { value: 'latest', label: 'Any date' },
  { value: 'today', label: 'Today', hint: 'Today in Pakistan Standard Time' },
  { value: 'last24', label: '24 hours' },
  { value: 'last7', label: '7 days' },
  { value: 'custom', label: 'Custom' },
]

// The server's delivery groups (attendance_groups.py), in plain words.
export const DELIVERY_GROUP_OPTIONS: Array<Option<DeliveryGroup>> = [
  { value: 'sent', label: 'Sent to Oracle', hint: 'Oracle has confirmed the punch.' },
  { value: 'waiting', label: 'Waiting to be sent', hint: 'On its way to Oracle, or being tried again.' },
  { value: 'not_matched', label: 'Held', hint: 'ADD is not yet sure whose punch it is.' },
  { value: 'set_aside', label: 'Set aside', hint: 'A wrong time or a damaged record: never sent.' },
  { value: 'problem', label: 'Refused or other problem', hint: 'Oracle refused it, or the status is not known.' },
]

export const IDENTITY_OPTIONS: Array<Option<IdentityChoice>> = [
  { value: 'saved', label: 'CNIC saved with the punch' },
  { value: 'synced', label: 'CNIC on synced user', hint: 'No CNIC on the punch, but the person on the machine has one today.' },
  { value: 'held_synced', label: 'Held · CNIC on synced user', hint: 'The same, and the punch is still held.' },
  { value: 'not_linked', label: 'CNIC not linked', hint: 'No CNIC on the punch and none on the machine user.' },
  { value: 'named', label: 'Name saved with the punch' },
  { value: 'unnamed', label: 'No name saved with the punch' },
]

export const HOLD_GROUP_KEYS = HOLD_GROUP_ORDER.map((group) => group.toLowerCase())

export const PUNCH_OPTIONS: Array<Option<string>> = [
  { value: '0', label: 'Check in' },
  { value: '1', label: 'Check out' },
]

export const sourceLabels: Record<string, string> = {
  LIVE: 'Live capture',
  LIVE_POLL: 'Live poll',
  FULL_HISTORY: 'Full history',
  CURRENT_RECONCILE: 'Current reconcile',
  RECONCILE_15M: 'Scheduled reconcile',
  DUMP_RECONNECT: 'Reconnect recovery',
  DUMP_STARTUP: 'Startup recovery',
  MANUAL_REPROCESS: 'Manual reprocess',
}

export const CLOCK_OPTIONS: Array<Option<string>> = [
  { value: 'OK', label: 'Clock correct' },
  { value: 'DRIFTED', label: 'Clock drifted' },
  { value: 'UNKNOWN', label: 'Clock not checked' },
  { value: 'INVALID', label: 'Clock wrong' },
  { value: 'OPERATOR_CORRECTED', label: 'Time corrected by hand' },
]

export const NOTIFY_OPTIONS: CheckinNotificationStatus[] = ['NOTIFIED', 'PENDING', 'RETRYING', 'FAILED', 'NOT_SENT']

export const MANUAL_OPTIONS: Array<Option<Exclude<ManualChoice, ''>>> = [
  { value: 'only', label: 'Only manual sends' },
  { value: 'exclude', label: 'Without manual sends' },
]

export const captureLabel = (source: string) =>
  sourceLabels[source] || source.replaceAll('_', ' ').toLowerCase().replace(/^./, (value) => value.toUpperCase())

/** The clock of a punch in the words of the Clock filter. */
export const clockLabel = (quality: string) =>
  CLOCK_OPTIONS.find((option) => option.value === quality)?.label || `Clock ${quality.replaceAll('_', ' ').toLowerCase()}`

export const punchLabel = (punch: string | null) => {
  if (punch === '0') return 'Check in'
  if (punch === '1') return 'Check out'
  return punch == null || punch === '' ? 'Punch not reported' : `Punch ${punch}`
}

const optionLabel = <T extends string>(options: Array<Option<T>>, value: string) =>
  options.find((option) => option.value === value)?.label

/**
 * The name of the filter over `auto_release_skip`. It lists only punches the
 * automatic release has checked and left held. A row's own "Why held" line
 * also comes from the send check, for punches the automatic release never
 * looks at, so this filter must not carry the row line's name.
 */
export const HOLD_FILTER_NAME = 'Left held by the automatic release'
const HOLD_CHIP_PREFIX = 'Automatic release'

/** The group a "left held" value belongs to: its own for a group key, the code's group for an exact code. */
const holdChoiceGroup = (value: string): HoldGroup | null => {
  if (value === 'any') return null
  return HOLD_GROUP_KEYS.includes(value) ? value.toUpperCase() as HoldGroup : holdWords(value).group
}

/** The words for one "left held" value: a group key ("decide"), "any", or an exact code. */
export function holdChoiceLabel(value: string) {
  if (value === 'any') return 'Any reason'
  if (HOLD_GROUP_KEYS.includes(value)) return holdGroupWords(value.toUpperCase() as HoldGroup).title
  return holdWords(value).title
}

// --- Time ------------------------------------------------------------------

/** Pakistan has no daylight saving time: it is always UTC+5. */
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/** The Pakistan calendar day (YYYY-MM-DD) at this moment. */
export const pktDay = (now: Date) => new Date(now.getTime() + PKT_OFFSET_MS).toISOString().slice(0, 10)
const pktMidnight = (day: string) => new Date(`${day}T00:00:00+05:00`)
// The same conversion as App's pktInputToUtc; repeated so this file stays free of the app shell.
const pktInputToUtc = (value: string) => value ? new Date(`${value.slice(0, 16)}:00+05:00`).toISOString() : ''
/** The end of a chosen PKT minute, as an exclusive bound, so every punch in that minute is included. */
const pktMinuteEndUtc = (value: string) => value
  ? new Date(new Date(`${value.slice(0, 16)}:00+05:00`).getTime() + 60_000).toISOString()
  : ''

export type TimeBounds = { from_time?: string; to_time?: string; to_exclusive?: boolean }

/**
 * Time bounds for one request, worked out when the request is made, so a page
 * left open keeps receiving new punches. "Today" is the Pakistan day up to the
 * next PKT midnight (exclusive); "24 hours" and "7 days" have no upper bound.
 */
export function attendanceTimeBounds(
  range: AttendanceRange,
  times: Pick<AttendanceFilters, 'from_time' | 'to_time'>,
  now = new Date(),
): TimeBounds {
  if (range === 'today') {
    const start = pktMidnight(pktDay(now))
    return { from_time: start.toISOString(), to_time: new Date(start.getTime() + DAY_MS).toISOString(), to_exclusive: true }
  }
  if (range === 'last24') return { from_time: new Date(now.getTime() - DAY_MS).toISOString() }
  if (range === 'last7') return { from_time: new Date(now.getTime() - 7 * DAY_MS).toISOString() }
  return {
    from_time: pktInputToUtc(times.from_time) || undefined,
    to_time: pktMinuteEndUtc(times.to_time) || undefined,
    to_exclusive: times.to_time ? true : undefined,
  }
}

const PKT_INPUT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/
const validPktInput = (value: string) => PKT_INPUT.test(value) && !Number.isNaN(new Date(`${value}:00+05:00`).getTime())
/** The date box reports a whole date after the first digit of the year: 0002, 0020, 0202, then 2026. */
export const yearUnfinished = (value: string) => Boolean(value) && value < '1000'
export const YEAR_ERROR = 'Check the date: the year needs four digits.'

/** A typed PKT time the way a chip shows it: "12 Aug 2026, 10:00". */
export function pktInputLabel(value: string) {
  if (!validPktInput(value)) return value
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Karachi',
  }).format(new Date(`${value}:00+05:00`))
}

/** Why a typed custom range cannot be used; '' when it can. */
export function customRangeError(from: string, to: string) {
  if ([from, to].some((value) => value && !validPktInput(value))) return YEAR_ERROR
  return from && to && from > to ? 'The From time must be earlier than or equal to the To time.' : ''
}

// --- Search text -----------------------------------------------------------

export type SearchIntent =
  | { kind: 'empty' }
  /** Exactly 13 digits: searched as a CNIC. */
  | { kind: 'cnic'; cnic: string }
  /** 6 to 12 digits: probably a CNIC still being typed. Searched only when the person presses Enter. */
  | { kind: 'number'; text: string }
  /** A single character: too little to search while typing. */
  | { kind: 'short'; text: string }
  | { kind: 'text'; text: string }

/** What typed search text means. Dashes and spaces inside a number are ignored, as on a CNIC card. */
export function searchIntent(raw: string): SearchIntent {
  const text = raw.trim().replace(/\s+/g, ' ')
  if (!text) return { kind: 'empty' }
  // Word and WhatsApp write long dashes, and people paste the word CNIC together with the number.
  const number = text.replace(/[\u2010-\u2015\u2212]/g, '-').replace(/^cnic\s*(?:number|no\.?)?\s*[:#-]?\s*/i, '')
  if (/^[\d\s-]+$/.test(number)) {
    const digits = number.replace(/\D/g, '')
    if (digits.length === 13) return { kind: 'cnic', cnic: digits }
    if (digits.length >= 6 && digits.length <= 12) return { kind: 'number', text: number }
    if (digits.length > 13) return { kind: 'text', text: number }
  }
  return text.length < 2 ? { kind: 'short', text } : { kind: 'text', text }
}

/** The filters after a search: 13 digits become the CNIC filter, anything else the text filter. */
export function withSearch(filters: AttendanceFilters, raw: string): AttendanceFilters {
  const intent = searchIntent(raw)
  if (intent.kind === 'empty') return filters.q || filters.cnic ? { ...filters, q: '', cnic: '' } : filters
  if (intent.kind === 'cnic') return filters.cnic === intent.cnic && !filters.q ? filters : { ...filters, q: '', cnic: intent.cnic }
  return filters.q === intent.text && !filters.cnic ? filters : { ...filters, q: intent.text, cnic: '' }
}

/** The text the search box shows for the filters in force. */
export const searchText = (filters: Pick<AttendanceFilters, 'q' | 'cnic'>) => filters.cnic ? formatCnic(filters.cnic) : filters.q

/**
 * Whether searched text reads as a machine's name or a part of it: every typed
 * word starts a word of the name ("lahore 01"), or the name was typed without
 * its dashes ("bwp02"). A word inside another one does not count: "ali" is a
 * person, not LF-ZONE-SAHIWALI. Nor does a bare number: that is a user ID.
 */
export function isMachineText(machine: { display_name: string; zone_name?: string | null }, text: string): boolean {
  const spaced = (value: string) => value.toLowerCase().replace(/[\s_\-:·&]+/g, ' ').trim()
  const typed = spaced(text)
  if (typed.length < 2 || !/\p{L}/u.test(typed)) return false
  const name = ` ${spaced(`${machine.display_name} ${machine.zone_name || ''}`)}`
  return typed.split(' ').every((word) => name.includes(` ${word}`))
    || (/\d/.test(typed) && bare(text).length >= 4 && bare(machine.display_name).includes(bare(text)))
}

// --- Small list helpers ----------------------------------------------------

export function toggled<T>(list: readonly T[], value: T, on = !list.includes(value)): T[] {
  if (on) return list.includes(value) ? [...list] : [...list, value]
  return list.filter((item) => item !== value)
}

const personKey = (person: Pick<PersonPick, 'connector_id' | 'user_id'>) => `${person.connector_id}:${person.user_id}`

/** Adds a person, or makes them the only person filter. */
export function withPerson(filters: AttendanceFilters, person: PersonPick, add = false): AttendanceFilters {
  const others = add ? filters.people.filter((item) => personKey(item) !== personKey(person)) : []
  return { ...filters, q: '', cnic: '', people: [...others, person].slice(-MAX_PEOPLE) }
}

/** "Why held" and "stopped after approval" are two different lists: choosing one clears the other. */
export function withHold(filters: AttendanceFilters, value: string, on: boolean): AttendanceFilters {
  return { ...filters, hold: toggled(filters.hold, value, on), hold_review: on ? false : filters.hold_review }
}
export function withHoldReview(filters: AttendanceFilters, on: boolean): AttendanceFilters {
  return { ...filters, hold_review: on, hold: on ? [] : filters.hold }
}

/** Choosing a range: the presets carry no typed times; "Custom" starts from the given day. */
export function withRange(filters: AttendanceFilters, range: AttendanceRange, today: { from: string; to: string }): AttendanceFilters {
  if (range !== 'custom') return { ...filters, range, from_time: '', to_time: '' }
  if (filters.from_time || filters.to_time) return { ...filters, range }
  return { ...filters, range, from_time: today.from, to_time: today.to }
}

/** Typed custom times. With neither left the range is "Any date" again, so no empty "Custom" stays pressed. */
export function withCustomTimes(filters: AttendanceFilters, from: string, to: string): AttendanceFilters {
  if (!from && !to) return { ...filters, range: 'latest', from_time: '', to_time: '' }
  return { ...filters, range: 'custom', from_time: from, to_time: to }
}

// --- Machines --------------------------------------------------------------

/** Life or Health, by the same name rule the status page uses: "LF-…" is Life. */
export const deviceDivision = (device: Pick<Device, 'display_name' | 'zone_id'>): Exclude<Division, ''> =>
  /^LF[\s_-]+/i.test((device.display_name || device.zone_id || '').trim()) ? 'life' : 'health'

/**
 * Connectors whose punches belong under one device choice. A replaced board
 * stays in ADD as a spare with the same terminal serial, or the same name in the
 * same zone; its punches from before the swap are still this terminal's punches.
 */
export function attendanceConnectorIds(devices: readonly Device[], chosenId: string): string[] {
  if (!chosenId) return []
  const chosen = devices.find((device) => device.connector_id === chosenId)
  if (!chosen || chosen.is_spare) return [chosenId]
  const serial = chosen.zkt?.serial
  const replaced = devices.filter((device) => device.connector_id !== chosenId && device.is_spare && (
    (serial && device.zkt?.serial === serial) ||
    (device.zone_id === chosen.zone_id && device.display_name === chosen.display_name)
  ))
  return [chosenId, ...replaced.map((device) => device.connector_id)].slice(0, MAX_DEVICES)
}

/**
 * The connector ids to ask for: every chosen machine, then their replaced
 * boards while the server's limit allows. The chosen machines always come first.
 */
export function expandConnectorIds(devices: readonly Device[], chosenIds: readonly string[]): string[] {
  const chosen = [...new Set(chosenIds)].slice(0, MAX_DEVICES)
  const ids = new Set(chosen)
  for (const id of chosen) {
    for (const extra of attendanceConnectorIds(devices, id)) {
      if (ids.size >= MAX_DEVICES) break
      ids.add(extra)
    }
  }
  return [...ids]
}

// --- The request -----------------------------------------------------------

/**
 * The filter part of every attendance request (list, count, ids). The caller
 * adds what belongs to one request only: cursor, limit, notify_summary.
 */
export function buildAttendanceQuery(
  filters: AttendanceFilters,
  options: { now?: Date; connectorIds?: readonly string[] } = {},
): URLSearchParams {
  const params = new URLSearchParams()
  const q = filters.q.trim()
  if (q) params.set('q', q)
  if (/^\d{13}$/.test(filters.cnic)) params.set('cnic', filters.cnic)
  filters.people.slice(0, MAX_PEOPLE).forEach((person) => params.append('person', personKey(person)))
  if (filters.division) params.set('division', filters.division)
  ;(options.connectorIds ?? filters.device_ids).slice(0, MAX_DEVICES).forEach((id) => params.append('device_id', id))
  const bounds = attendanceTimeBounds(filters.range, filters, options.now)
  if (bounds.from_time) params.set('from_time', bounds.from_time)
  if (bounds.to_time) params.set('to_time', bounds.to_time)
  if (bounds.to_exclusive) params.set('to_exclusive', 'true')
  filters.delivery_groups.forEach((group) => params.append('delivery_group', group))
  filters.ords_statuses.forEach((status) => params.append('ords_status', status))
  // "Held · CNIC on synced user" alone is the one-click filter: it keeps the
  // parameter every server version knows. Any other choice uses `identity`.
  if (filters.identity.length === 1 && filters.identity[0] === 'held_synced') params.set('unknown_synced_cnic', 'true')
  else filters.identity.forEach((choice) => params.append('identity', choice))
  filters.hold.forEach((value) => params.append('auto_release_skip', value))
  if (filters.hold_review) params.set('auto_release_review', 'true')
  filters.punch.forEach((value) => params.append('punch', value))
  filters.sources.forEach((value) => params.append('source', value))
  filters.clock.forEach((value) => params.append('clock_quality', value))
  filters.notify_statuses.forEach((value) => params.append('notify_status', value))
  // `forced=true` is the older name of "only manual sends"; every server version knows it.
  if (filters.manual === 'only') params.set('forced', 'true')
  if (filters.manual === 'exclude') params.set('manual', 'exclude')
  return params
}

/**
 * What decides which punches belong in the list. Names on person chips and
 * the moving edge of "24 hours" are not part of it.
 */
export function filtersQueryKey(filters: AttendanceFilters): string {
  return JSON.stringify({ ...filters, people: filters.people.map(personKey) })
}

// --- The page address ------------------------------------------------------

// Names chosen so they never meet the page's own parameters (view, device_id,
// user_key, release_job, direct_run, force_run). There is no key for the CNIC.
const URL_KEYS = {
  q: 'q', division: 'div', device: 'dev', person: 'person', range: 'range', from: 'from', to: 'to',
  group: 'status', code: 'code', identity: 'who', hold: 'why', review: 'stopped', punch: 'punch',
  source: 'src', clock: 'clock', notify: 'phone', manual: 'manual',
} as const
export const FILTER_URL_KEYS: readonly string[] = Object.values(URL_KEYS)

const digitCount = (value: string) => value.replace(/\D/g, '').length
/** Text with nine or more digits may be most of a CNIC: it is kept out of the page address. */
const addressSafe = (value: string) => digitCount(value) < 9

const oneOf = <T extends string>(options: Array<Option<T>>, values: string[]): T[] => {
  const allowed = new Set<string>(options.map((option) => option.value))
  return [...new Set(values)].filter((value): value is T => allowed.has(value))
}
const clean = (values: string[], pattern: RegExp, limit: number) =>
  [...new Set(values.map((value) => value.trim()))].filter((value) => pattern.test(value)).slice(0, limit)

/** Reads the filters from a page address. Anything unknown or badly formed is left out. */
export function filtersFromSearch(search: string | URLSearchParams): AttendanceFilters {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search
  const all = (key: string) => params.getAll(key)
  const filters: AttendanceFilters = { ...emptyFilters }
  // A CNIC that reached the address some other way is used once and then dropped from it.
  const typed = withSearch(filters, params.get(URL_KEYS.q) || '')
  filters.q = typed.q.slice(0, 100)
  filters.cnic = typed.cnic
  filters.people = clean(all(URL_KEYS.person), /^[^:]+:.+$/, MAX_PEOPLE).map((value) => {
    const cut = value.indexOf(':')
    return { connector_id: value.slice(0, cut), user_id: value.slice(cut + 1) }
  })
  const division = params.get(URL_KEYS.division)
  filters.division = division === 'life' || division === 'health' ? division : ''
  filters.device_ids = clean(all(URL_KEYS.device), /^\S{1,100}$/, MAX_DEVICES)
  const from = params.get(URL_KEYS.from) || ''
  const to = params.get(URL_KEYS.to) || ''
  const range = oneOf(RANGE_OPTIONS, [params.get(URL_KEYS.range) || ''])[0]
  if (range === 'custom' || (!range && (from || to))) {
    filters.from_time = validPktInput(from) ? from : ''
    filters.to_time = validPktInput(to) && !customRangeError(filters.from_time, to) ? to : ''
    filters.range = filters.from_time || filters.to_time ? 'custom' : 'latest'
  } else if (range) filters.range = range
  filters.delivery_groups = oneOf(DELIVERY_GROUP_OPTIONS, all(URL_KEYS.group))
  filters.ords_statuses = clean(all(URL_KEYS.code), /^[A-Z][A-Z0-9_]{1,39}$/, 30)
  filters.identity = oneOf(IDENTITY_OPTIONS, all(URL_KEYS.identity))
  filters.hold_review = params.get(URL_KEYS.review) === '1'
  filters.hold = filters.hold_review ? [] : clean(all(URL_KEYS.hold), /^[A-Za-z][A-Za-z0-9_]{1,59}$/, 20)
  filters.punch = clean(all(URL_KEYS.punch), /^\d{1,3}$/, 10)
  filters.sources = clean(all(URL_KEYS.source), /^[A-Z][A-Z0-9_]{1,39}$/, 10)
  filters.clock = oneOf(CLOCK_OPTIONS, all(URL_KEYS.clock))
  // In the order of the address, like every other list: read back and written
  // again, the filters must come out the same, or a tab switch drops what the
  // address cannot hold (the CNIC).
  filters.notify_statuses = [...new Set(all(URL_KEYS.notify))]
    .filter((value): value is CheckinNotificationStatus => (NOTIFY_OPTIONS as string[]).includes(value))
  const manual = params.get(URL_KEYS.manual)
  filters.manual = manual === 'only' || manual === 'exclude' ? manual : ''
  return filters
}

/**
 * The page address for these filters: `base` with the filter parameters
 * replaced, every other parameter left as it is. The CNIC is never written,
 * and neither is text or a user ID that could be most of one.
 */
export function writeFiltersToSearch(filters: AttendanceFilters, base: string | URLSearchParams = ''): URLSearchParams {
  const params = new URLSearchParams(typeof base === 'string' ? base : base.toString())
  FILTER_URL_KEYS.forEach((key) => params.delete(key))
  const many = (key: string, values: readonly string[]) => values.forEach((value) => params.append(key, value))
  const q = filters.q.trim()
  if (q && addressSafe(q)) params.set(URL_KEYS.q, q)
  many(URL_KEYS.person, filters.people.filter((person) => addressSafe(person.user_id)).map(personKey))
  if (filters.division) params.set(URL_KEYS.division, filters.division)
  many(URL_KEYS.device, filters.device_ids)
  // "Custom" with both boxes empty lists every date and is read back as "Any date": it is not written.
  if (filters.range !== 'latest' && (filters.range !== 'custom' || filters.from_time || filters.to_time)) params.set(URL_KEYS.range, filters.range)
  if (filters.range === 'custom') {
    if (filters.from_time) params.set(URL_KEYS.from, filters.from_time)
    if (filters.to_time) params.set(URL_KEYS.to, filters.to_time)
  }
  many(URL_KEYS.group, filters.delivery_groups)
  many(URL_KEYS.code, filters.ords_statuses)
  many(URL_KEYS.identity, filters.identity)
  many(URL_KEYS.hold, filters.hold)
  if (filters.hold_review) params.set(URL_KEYS.review, '1')
  many(URL_KEYS.punch, filters.punch)
  many(URL_KEYS.source, filters.sources)
  many(URL_KEYS.clock, filters.clock)
  many(URL_KEYS.notify, filters.notify_statuses)
  if (filters.manual) params.set(URL_KEYS.manual, filters.manual)
  return params
}

/** True when both hold the same filters as far as the page address can tell. */
export const sameAddress = (left: AttendanceFilters, right: AttendanceFilters) =>
  writeFiltersToSearch(left).toString() === writeFiltersToSearch(right).toString()

// --- Chips and one-line explanations ---------------------------------------

export interface FilterChip {
  key: string
  label: string
  /** The filters without this chip. */
  remove: (filters: AttendanceFilters) => AttendanceFilters
}

export interface ChipContext {
  deviceName?: (connectorId: string) => string | undefined
  /** True once the machine list has arrived: only then does "no name" mean that the machine is gone. */
  devicesLoaded?: boolean
  /** How many replaced boards are read together with a chosen machine. */
  replacedBoards?: (connectorId: string) => number
  notifyLabel?: (status: CheckinNotificationStatus) => string
}

const without = <K extends keyof AttendanceFilters>(key: K, value: AttendanceFilters[K] extends Array<infer Item> ? Item : never) =>
  (filters: AttendanceFilters): AttendanceFilters => ({ ...filters, [key]: (filters[key] as unknown[]).filter((item) => item !== value) })

/** Above this many machines one chip names the count instead of each machine. */
const DEVICE_CHIP_LIMIT = 4

export const personLabel = (person: PersonPick, deviceName?: string) => {
  const place = person.device_name || deviceName
  return [person.name || '', `${person.name ? 'user' : 'User'} ${person.user_id}`, place || ''].filter(Boolean).join(' · ')
}

/** Every filter in force as a readable chip, in the order the controls appear. */
export function filterChips(filters: AttendanceFilters, context: ChipContext = {}): FilterChip[] {
  const chips: FilterChip[] = []
  const name = (id: string) => context.deviceName?.(id) || (context.devicesLoaded ? 'removed from ADD' : 'loading…')
  if (filters.q) chips.push({ key: 'q', label: `Search: “${filters.q}”`, remove: (current) => ({ ...current, q: '' }) })
  if (filters.cnic) chips.push({ key: 'cnic', label: `CNIC ${formatCnic(filters.cnic)}`, remove: (current) => ({ ...current, cnic: '' }) })
  filters.people.forEach((person) => chips.push({
    key: `person:${personKey(person)}`,
    label: personLabel(person, context.deviceName?.(person.connector_id)),
    remove: (current) => ({ ...current, people: current.people.filter((item) => personKey(item) !== personKey(person)) }),
  }))
  if (filters.division) chips.push({
    key: 'division', label: filters.division === 'life' ? 'Life machines' : 'Health machines',
    remove: (current) => ({ ...current, division: '' }),
  })
  if (filters.device_ids.length > DEVICE_CHIP_LIMIT) {
    chips.push({ key: 'devices', label: `${filters.device_ids.length} machines`, remove: (current) => ({ ...current, device_ids: [] }) })
  } else {
    filters.device_ids.forEach((id) => {
      const replaced = context.replacedBoards?.(id) || 0
      chips.push({
        key: `device:${id}`,
        label: `Machine: ${name(id)}${replaced ? ` and ${replaced} replaced board${replaced === 1 ? '' : 's'}` : ''}`,
        remove: without('device_ids', id),
      })
    })
  }
  const rangeWords = { today: 'Today (Pakistan time)', last24: 'Last 24 hours', last7: 'Last 7 days' } as Record<string, string>
  if (rangeWords[filters.range]) chips.push({
    key: 'range', label: `Range: ${rangeWords[filters.range]}`, remove: (current) => ({ ...current, range: 'latest' }),
  })
  if (filters.range === 'custom') {
    if (filters.from_time) chips.push({
      key: 'from', label: `From ${pktInputLabel(filters.from_time)} PKT`, remove: (current) => withCustomTimes(current, '', current.to_time),
    })
    if (filters.to_time) chips.push({
      key: 'to', label: `To ${pktInputLabel(filters.to_time)} PKT`, remove: (current) => withCustomTimes(current, current.from_time, ''),
    })
  }
  filters.delivery_groups.forEach((group) => chips.push({
    key: `group:${group}`, label: `Status: ${optionLabel(DELIVERY_GROUP_OPTIONS, group) || group}`, remove: without('delivery_groups', group),
  }))
  filters.ords_statuses.forEach((status) => chips.push({
    key: `code:${status}`, label: `Technical status: ${humanizeStatus(status)}`, remove: without('ords_statuses', status),
  }))
  filters.identity.forEach((choice) => chips.push({
    key: `identity:${choice}`, label: `Identity: ${optionLabel(IDENTITY_OPTIONS, choice) || choice}`, remove: without('identity', choice),
  }))
  filters.hold.forEach((value) => chips.push({
    key: `hold:${value}`, label: `${HOLD_CHIP_PREFIX}: ${holdChoiceLabel(value)}`, remove: without('hold', value),
  }))
  if (filters.hold_review) chips.push({
    key: 'review', label: `${HOLD_CHIP_PREFIX}: Stopped after approval`, remove: (current) => ({ ...current, hold_review: false }),
  })
  filters.punch.forEach((value) => chips.push({ key: `punch:${value}`, label: `Punch: ${punchLabel(value)}`, remove: without('punch', value) }))
  filters.sources.forEach((value) => chips.push({ key: `source:${value}`, label: `Capture: ${captureLabel(value)}`, remove: without('sources', value) }))
  filters.clock.forEach((value) => chips.push({
    key: `clock:${value}`, label: optionLabel(CLOCK_OPTIONS, value) || `Clock: ${humanizeStatus(value)}`, remove: without('clock', value),
  }))
  filters.notify_statuses.forEach((status) => chips.push({
    key: `notify:${status}`, label: `Phone: ${context.notifyLabel?.(status) || humanizeStatus(status)}`, remove: without('notify_statuses', status),
  }))
  if (filters.manual) chips.push({
    key: 'manual', label: optionLabel(MANUAL_OPTIONS, filters.manual) || filters.manual, remove: (current) => ({ ...current, manual: '' }),
  })
  return chips
}

/** How many of the filters in force live inside the "Filters" panel. */
export const panelFilterCount = (filters: AttendanceFilters) =>
  filters.delivery_groups.length + filters.ords_statuses.length + filters.identity.length + filters.hold.length +
  (filters.hold_review ? 1 : 0) + filters.punch.length + filters.sources.length + filters.clock.length +
  filters.notify_statuses.length + (filters.manual ? 1 : 0)

const HELD_CODES = ['BLOCKED_IDENTITY', 'WAITING_FOR_SNAPSHOT']

/**
 * One plain line for each combination that cannot do what it looks like. The
 * request is still sent as chosen; the line says why the list may be empty.
 * `noneFound`: the count says that no punch matches. Only then is the last note true: for the server a machine and its
 * backups or old boards are one place, although their ids differ.
 */
export function filterNotes(filters: AttendanceFilters, noneFound = false): string[] {
  const notes: string[] = []
  const identity = new Set(filters.identity)
  if (identity.has('held_synced') && identity.has('saved')) {
    notes.push('“Held · CNIC on synced user” and “CNIC saved with the punch” never fit the same punch. The list shows punches that match either one.')
  } else if (identity.has('held_synced') && identity.has('synced')) {
    notes.push('“CNIC on synced user” already includes the held ones, so “Held · CNIC on synced user” adds nothing here.')
  } else if (identity.has('named') && identity.has('unnamed')) {
    notes.push('“Name saved” and “No name saved” together match every punch.')
  } else if (identity.size > 1) {
    notes.push('Identity choices are joined with “or”: a punch is shown when it fits any ticked choice.')
  }
  const onlyHeld = filters.hold.length > 0 || filters.hold_review || (identity.size === 1 && identity.has('held_synced'))
  const what = filters.hold.length > 0 || filters.hold_review ? `“${HOLD_FILTER_NAME}”` : '“Held · CNIC on synced user”'
  if (onlyHeld && filters.delivery_groups.length > 0 && !filters.delivery_groups.includes('not_matched')) {
    notes.push(`${what} only fits punches that are still held, but the “Held” status is not ticked. Nothing can match.`)
  } else if (onlyHeld && filters.ords_statuses.length > 0 && !filters.ords_statuses.some((status) => HELD_CODES.includes(status))) {
    notes.push(`${what} only fits punches that are still held, but the ticked technical status is not a held one. Nothing can match.`)
  } else if (filters.delivery_groups.length > 0 && filters.ords_statuses.length > 0) {
    notes.push('A status and a technical status are both ticked: a punch must fit both.')
  }
  // The automatic release checks only held punches whose machine user has a
  // CNIC. Most punches that wait for a fix in Users were never checked by it,
  // although their rows say the same "Why held".
  // People who share a CNIC all have one: the automatic release does check their punches.
  const fix = filters.hold.find((value) => holdChoiceGroup(value) === 'FIX' && value !== 'IDENTITY_CONFLICT_UNRESOLVED')
  if (fix) {
    notes.push(`“${holdChoiceLabel(fix)}” lists only the punches the automatic release has checked. To list every held punch of a person with no CNIC, tick Status “${optionLabel(DELIVERY_GROUP_OPTIONS, 'not_matched')}” with Identity “${optionLabel(IDENTITY_OPTIONS, 'not_linked')}” instead.`)
  }
  // A person chip stays when new text is searched, and the two are joined with "and".
  if (filters.people.length > 0 && (filters.q || filters.cnic)) {
    const who = filters.people.length === 1 ? personLabel(filters.people[0]) : `${filters.people.length} chosen people`
    notes.push(`The search looks only inside the punches of ${who}. Remove that chip to search everyone.`)
  }
  if (noneFound && filters.people.length > 0 && filters.device_ids.length > 0 && !filters.people.some((person) => filters.device_ids.includes(person.connector_id))) {
    notes.push(`${filters.people.length === 1 ? personLabel(filters.people[0]) : 'The chosen people'} ${filters.people.length === 1 ? 'is' : 'are'} on another machine than the ${filters.device_ids.length === 1 ? 'one' : 'ones'} chosen. Nothing can match: remove one of the two.`)
  }
  // The search box can add one more machine to a full list: the request holds only the first ones.
  const tooMany = filters.device_ids.length - MAX_DEVICES
  if (tooMany > 0) {
    notes.push(`One list can combine ${MAX_DEVICES} machines at most. ${tooMany === 1 ? 'The machine you chose last is' : `The last ${tooMany} machines you chose are`} left out. To see ${tooMany === 1 ? 'its' : 'their'} punches, untick another machine in the machine list.`)
  }
  return notes
}

/**
 * True when the filters leave no punch in the list that Oracle has already
 * confirmed: every match can still be sent, so the number of matches is also
 * the number "select all" takes.
 */
export const onlyUnsent = (filters: AttendanceFilters) =>
  filters.hold.length > 0 || filters.hold_review ||
  (filters.identity.length === 1 && filters.identity[0] === 'held_synced') ||
  (filters.delivery_groups.length > 0 && !filters.delivery_groups.includes('sent'))

/**
 * What to say when no punch of these filters can be sent from this page, or
 * '' when one may be. Technical reasons are left out: some of those punches
 * can be sent again.
 */
export const cannotSendWords = (filters: AttendanceFilters) => {
  if (filters.delivery_groups.length > 0 && filters.delivery_groups.every((group) => group === 'sent')) return 'These punches are already in Oracle.'
  const held = filters.hold.length > 0 && filters.hold.every((value) => ['FIX', 'NEVER'].includes(holdChoiceGroup(value) ?? ''))
  const noCnic = filters.identity.length > 0 && filters.identity.every((kind) => kind === 'not_linked')
  return held || noCnic ? 'These punches cannot be sent from here. The box under each punch says what to do.' : ''
}
