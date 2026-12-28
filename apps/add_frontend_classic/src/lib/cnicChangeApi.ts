import { api, ApiError, queryString, SESSION_CHANGED_CODE } from '../api'
import type {
  CnicChangeAttentionItem, CnicChangeDetail, CnicChangeJob, CnicChangeList, CnicChangeListState,
  CnicChangePreview, CnicChangeSummary, PastAttendanceChoice, PastCnicGroup, PastCnicList,
} from '../types'

export type {
  CnicChangeAttentionItem, CnicChangeCounts, CnicChangeDetail, CnicChangeJob, CnicChangeList,
  CnicChangeListState, CnicChangePreview, CnicChangeSource, CnicChangeStatus, CnicChangeSummary,
  CnicChangeWaiting, PastAttendanceChoice, PastCnicGroup, PastCnicList,
} from '../types'

// Every call for "CNIC change" lives here (contract: docs/cnic-change.md and
// docs/cnic-change-leftovers.md), so paths and field names can be adjusted in one place. Answers are read
// defensively: a missing optional field never breaks a screen. An answer whose
// shape is not known at all is an error, never an empty list: "nothing here"
// must only be said when the dashboard really said so.

const root = '/api/v2/cnic-changes'
const userPath = (connectorId: string, userKey: string) =>
  `/api/v2/devices/${encodeURIComponent(connectorId)}/users/${encodeURIComponent(userKey)}`

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
// Texts are shown exactly as the dashboard sent them, CNICs included: the
// `*_cnic_masked` fields keep their names but carry the full CNIC.
const text = (value: unknown, fallback = '') =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : fallback
const textOrNull = (value: unknown) => (typeof value === 'string' && value.trim() ? value : null)
// Identifiers are sent back to the server, so they are kept exactly as received.
const id = (value: unknown) => (typeof value === 'string' ? value : '')
const flag = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null)
const count = (value: unknown) => {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}
/** A number where 0 and "not known" are two different answers. */
const countOrNull = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null)
const time = (value: unknown) => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null)
const day = (value: unknown) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null)
const cursor = (value: unknown) => (typeof value === 'string' && value ? value : typeof value === 'number' ? value : null)
const firstDefined = (...values: unknown[]) => values.find((value) => value !== undefined && value !== null)
const unreadable = () => new ApiError(502, 'The dashboard sent an answer that could not be read.')

/**
 * The array of a list answer: the answer itself, or the one under a known key
 * (`rows` is what the dashboard's routes send; `items`, `jobs` and `groups`
 * are read too). Anything else cannot be read and is refused.
 */
function listArray(value: unknown, keys: string[]): unknown[] {
  if (Array.isArray(value)) return value
  const body = record(value)
  for (const key of keys) {
    if (Array.isArray(body[key])) return body[key] as unknown[]
  }
  throw unreadable()
}

const unfinished = new Set(['AWAITING_DECISION', 'QUEUED', 'RUNNING', 'WAITING_ORACLE', 'PAUSED'])

/** A change that has not reached its end: it may still need the operator or Oracle. */
export const isUnfinishedCnicChange = (job: Pick<CnicChangeJob, 'status'>) => unfinished.has(job.status)
/** A change the worker is busy with right now, so its numbers keep moving. */
export const isMovingCnicChange = (job: Pick<CnicChangeJob, 'status'>) =>
  job.status === 'QUEUED' || job.status === 'RUNNING' || job.status === 'WAITING_ORACLE'

export function normalizeCnicChangeJob(value: unknown): CnicChangeJob | null {
  const row = record(value)
  if (typeof row.job_id !== 'string' || !row.job_id) return null
  const status = text(row.status, 'QUEUED').toUpperCase()
  const user = record(row.user)
  const counts = record(row.counts)
  const oracle = record(row.oracle)
  const total = count(counts.total)
  const updated = count(counts.updated)
  const already = count(counts.already)
  const notSentYet = count(counts.not_sent_yet)
  const attention = count(counts.attention)
  const remaining = counts.remaining === undefined || counts.remaining === null
    ? Math.max(0, total - updated - already - notSentYet - attention)
    : count(counts.remaining)
  const reported = typeof row.progress_percent === 'number' && Number.isFinite(row.progress_percent)
    ? row.progress_percent
    : total ? ((total - remaining) * 100) / total : unfinished.has(status) ? 0 : 100
  const waiting = row.waiting && typeof row.waiting === 'object' ? record(row.waiting) : null
  // `can` says what the server will accept. Without it, go by the status.
  const can = row.can && typeof row.can === 'object' ? record(row.can) : null
  return {
    job_id: row.job_id,
    connector_id: id(row.connector_id),
    device_name: text(row.device_name),
    terminal_serial: textOrNull(row.terminal_serial),
    user: {
      user_key: id(user.user_key),
      user_id: text(user.user_id),
      display_name: text(user.display_name),
    },
    old_cnic_masked: text(row.old_cnic_masked),
    new_cnic_masked: text(row.new_cnic_masked),
    source: text(row.source).toUpperCase(),
    status,
    status_text: text(row.status_text),
    detail_text: text(row.detail_text),
    decision: textOrNull(row.decision),
    decided_by: textOrNull(row.decided_by),
    decided_at: time(row.decided_at),
    from_date: day(row.from_date),
    counts: { total, updated, already, not_sent_yet: notSentYet, attention, remaining, checking: count(counts.checking) },
    progress_percent: Math.min(100, Math.max(0, Math.round(reported))),
    oracle: {
      new_cnic_in_hr: flag(oracle.new_cnic_in_hr),
      old_cnic_in_hr: flag(oracle.old_cnic_in_hr),
      old_employee_days: count(oracle.old_employee_days),
      left_rows: countOrNull(oracle.left_rows),
      left_checked_at: time(oracle.left_checked_at),
    },
    waiting: waiting ? {
      code: text(waiting.code),
      text: text(waiting.text),
      since: time(waiting.since),
      next_try_at: time(waiting.next_try_at),
    } : null,
    created_at: time(row.created_at),
    created_by: textOrNull(row.created_by),
    started_at: time(row.started_at),
    finished_at: time(row.finished_at),
    updated_at: time(row.updated_at),
    can: can ? {
      decide: can.decide === true, pause: can.pause === true, resume: can.resume === true, retry: can.retry === true,
    } : {
      decide: status === 'AWAITING_DECISION',
      pause: status === 'QUEUED' || status === 'RUNNING' || status === 'WAITING_ORACLE',
      resume: status === 'PAUSED',
      retry: status === 'WAITING_ORACLE',
    },
  }
}

const jobRows = (value: unknown): CnicChangeJob[] =>
  (Array.isArray(value) ? value : [])
    .map(normalizeCnicChangeJob)
    .filter((job): job is CnicChangeJob => Boolean(job))

export function normalizeCnicChangeList(value: unknown): CnicChangeList {
  return { rows: jobRows(listArray(value, ['rows', 'items', 'jobs'])), next_cursor: cursor(record(value).next_cursor) }
}

function normalizeItem(value: unknown): CnicChangeAttentionItem {
  const row = record(value)
  return {
    event_time: time(row.event_time),
    punch: textOrNull(row.punch),
    state: text(row.state, 'NEEDS_REVIEW'),
    code: textOrNull(row.code),
    text: text(row.text),
  }
}

/** Reads `{job, items}` or a job with its `items` beside the other fields. */
function normalizeDetail(value: unknown): CnicChangeDetail | null {
  const body = record(value)
  const job = normalizeCnicChangeJob(body.job) || normalizeCnicChangeJob(body)
  if (!job) return null
  const items = firstDefined(body.items, record(body.job).items)
  return {
    job,
    items: (Array.isArray(items) ? items : []).map(normalizeItem),
    next_cursor: cursor(body.next_cursor),
  }
}

/** Mutations answer with the job, alone or wrapped as `{job}`. */
const jobFromResponse = (value: unknown) => normalizeCnicChangeJob(record(value).job) || normalizeCnicChangeJob(value)

/**
 * Reads the summary: `{enabled, oracle: {ready, code, text}, counts}` is what
 * the dashboard sends; the flat `oracle_ready` / `oracle_text` are read too.
 */
export function normalizeCnicChangeSummary(value: unknown): CnicChangeSummary {
  const body = record(value)
  const oracle = record(body.oracle)
  const counts = record(body.counts)
  return {
    enabled: flag(body.enabled),
    oracle_ready: flag(firstDefined(body.oracle_ready, oracle.ready)),
    oracle_code: textOrNull(firstDefined(body.oracle_code, oracle.code)),
    oracle_text: textOrNull(firstDefined(body.oracle_text, oracle.text)),
    counts: {
      active: count(firstDefined(counts.active, body.active)),
      awaiting: count(firstDefined(counts.awaiting, body.awaiting, body.awaiting_decision)),
      attention: count(firstDefined(counts.attention, body.attention)),
    },
  }
}

export function normalizeCnicChangePreview(value: unknown): CnicChangePreview {
  const body = record(value)
  const punches = record(body.punches)
  const oracle = record(body.oracle)
  const elsewhere = record(body.elsewhere)
  const others = Array.isArray(body.other_devices) ? body.other_devices : []
  // Without a punch count the answer says nothing: reading it as "no punches"
  // would hide the choice about past attendance.
  if (typeof firstDefined(body.total, punches.total) !== 'number') throw unreadable()
  return {
    total: count(firstDefined(body.total, punches.total)),
    in_oracle: count(firstDefined(body.in_oracle, punches.in_oracle)),
    first_at: time(firstDefined(body.first_at, punches.first_at)),
    last_at: time(firstDefined(body.last_at, punches.last_at)),
    new_cnic_in_hr: flag(firstDefined(body.new_cnic_in_hr, oracle.new_cnic_in_hr)),
    old_cnic_in_hr: flag(firstDefined(body.old_cnic_in_hr, oracle.old_cnic_in_hr)),
    other_devices: others
      .map((item) => {
        if (typeof item === 'string') return { connector_id: null, device_name: item }
        const row = record(item)
        return {
          connector_id: id(row.connector_id) || null,
          device_name: text(firstDefined(row.device_name, row.display_name, row.name)),
        }
      })
      .filter((item) => item.device_name),
    taken_by: (Array.isArray(body.new_cnic_taken_by) ? body.new_cnic_taken_by : [])
      .map((item) => ({ user_id: text(record(item).user_id), display_name: text(record(item).display_name) }))
      .filter((item) => item.user_id),
    oracle_ready: flag(firstDefined(body.oracle_ready, oracle.ready)),
    same_cnic: flag(body.same_cnic),
    active_job: normalizeCnicChangeJob(body.active_job),
    elsewhere: count(elsewhere.punches) ? { punches: count(elsewhere.punches), machines: count(elsewhere.machines) } : null,
  }
}

/** The answer for the CNIC that is already saved: nothing would change, so there is nothing to count. */
const unchangedCnicPreview = (): CnicChangePreview => ({
  total: 0, in_oracle: 0, first_at: null, last_at: null, new_cnic_in_hr: null, old_cnic_in_hr: null,
  taken_by: [], other_devices: [], oracle_ready: null, same_cnic: true, active_job: null, elsewhere: null,
})

// Whatever is sent for `blocked` or `confirm`, other than nothing, holds the
// group back: a reason that cannot be read never makes it free to start.
const blockedReason = (value: unknown): PastCnicGroup['blocked'] => {
  if (value === undefined || value === null || value === false) return null
  const code = text(record(value).code)
  return { code, text: text(record(value).text) || refusals[code] || 'These punches cannot be moved from here.' }
}
const confirmReason = (value: unknown): PastCnicGroup['confirm'] => {
  if (value === undefined || value === null || value === false) return null
  const { reasons } = record(value)
  return {
    reasons: (Array.isArray(reasons) ? reasons : []).filter((reason): reason is string => typeof reason === 'string'),
    text: text(record(value).text),
  }
}

export function normalizePastCnics(value: unknown): PastCnicList {
  const rows = listArray(value, ['rows', 'items', 'groups'])
  return {
    current_cnic_masked: textOrNull(record(value).current_cnic_masked),
    rows: rows
      .map((item): PastCnicGroup => {
        const row = record(item)
        const machine = record(row.machine)
        return {
          group_token: id(row.group_token),
          cnic_masked: text(row.cnic_masked),
          count: count(firstDefined(row.count, row.total, row.punches)),
          first_at: time(firstDefined(row.first_at, row.first_event_at)),
          last_at: time(firstDefined(row.last_at, row.last_event_at)),
          display_name: textOrNull(firstDefined(row.display_name, row.name)),
          other_name: textOrNull(row.other_name),
          kind: row.kind === 'OTHER_MACHINE' ? 'OTHER_MACHINE' : 'THIS_MACHINE',
          machine: row.machine && typeof row.machine === 'object' ? { serial: text(machine.serial), device_name: text(machine.device_name) } : null,
          user_id: text(row.user_id),
          released: count(row.released),
          asks_oracle: row.asks_oracle === true,
          oracle_rows: countOrNull(row.oracle_rows),
          also_change_there: Boolean(row.also_change_there),
          blocked: blockedReason(row.blocked),
          confirm: confirmReason(row.confirm),
        }
      })
      // A blocked group is shown with its reason, also when it came without a token.
      .filter((row) => row.group_token || row.blocked),
  }
}

/**
 * What correcting past attendance would touch. The CNIC travels in the body,
 * never in a URL. The dashboard refuses the CNIC the person already has (409
 * CNIC_UNCHANGED); that is not a failure, it is the answer "the same CNIC".
 * So `same_cnic` is always said here: the dashboard answers only for a CNIC
 * that is not the saved one, and an answer that does not say is read as that.
 */
export const previewCnicChange = (connectorId: string, userKey: string, cnic: string, signal?: AbortSignal) =>
  api<unknown>(`${userPath(connectorId, userKey)}/cnic-change-preview`, {
    method: 'POST', body: JSON.stringify({ cnic }), signal,
  }).then((answer): CnicChangePreview => {
    const preview = normalizeCnicChangePreview(answer)
    return preview.same_cnic === null ? { ...preview, same_cnic: false } : preview
  }, (error: unknown) => {
    if (cnicChangeErrorCode(error) === 'CNIC_UNCHANGED') return unchangedCnicPreview()
    throw error
  })

export const listCnicChanges = (
  { connectorId, state = 'all', limit, cursor: after, signal }: {
    /** Left out: the changes of every machine. */
    connectorId?: string
    state?: CnicChangeListState
    limit?: number
    cursor?: string | number | null
    signal?: AbortSignal
  },
) => api<unknown>(`${root}${queryString({ connector_id: connectorId, state, limit, cursor: after })}`, { signal })
  .then(normalizeCnicChangeList)

export const fetchCnicChangeSummary = (signal?: AbortSignal) =>
  api<unknown>(`${root}/summary`, { signal }).then(normalizeCnicChangeSummary)

/** One change and the punches of it that need attention. */
export const fetchCnicChange = async (
  jobId: string,
  { cursor: after, signal }: { cursor?: string | number | null; signal?: AbortSignal } = {},
) => {
  const detail = normalizeDetail(await api<unknown>(`${root}/${encodeURIComponent(jobId)}${queryString({ cursor: after })}`, { signal }))
  if (!detail) throw unreadable()
  return detail
}

const post = (path: string, body: Record<string, unknown>) =>
  api<unknown>(path, { method: 'POST', body: JSON.stringify(body) }).then(jobFromResponse)

export const decideCnicChange = (
  jobId: string,
  body: { action: PastAttendanceChoice; from_date: string | null; idempotency_key: string },
) => post(`${root}/${encodeURIComponent(jobId)}/decision`, body)

export const pauseCnicChange = (jobId: string, idempotencyKey: string) =>
  post(`${root}/${encodeURIComponent(jobId)}/pause`, { idempotency_key: idempotencyKey })

export const resumeCnicChange = (jobId: string, idempotencyKey: string) =>
  post(`${root}/${encodeURIComponent(jobId)}/resume`, { idempotency_key: idempotencyKey })

export const retryCnicChange = (jobId: string, idempotencyKey: string) =>
  post(`${root}/${encodeURIComponent(jobId)}/retry`, { idempotency_key: idempotencyKey })

/** Older CNICs that are still on this user's punches. */
export const listPastCnics = (connectorId: string, userKey: string, signal?: AbortSignal) =>
  api<unknown>(`${userPath(connectorId, userKey)}/past-cnics`, { signal }).then(normalizePastCnics)

/**
 * The punches of a CNIC the operator typed, on every machine. Like in the
 * preview, the CNIC travels in the body, never in a URL.
 */
export const lookUpPastCnic = (connectorId: string, userKey: string, cnic: string, signal?: AbortSignal) =>
  api<unknown>(`${userPath(connectorId, userKey)}/past-cnics/lookup`, {
    method: 'POST', body: JSON.stringify({ cnic }), signal,
  }).then(normalizePastCnics)

/**
 * Starts a change by hand for one older CNIC picked from `listPastCnics` or
 * `lookUpPastCnic`. `confirmed_same_person` is sent only when the operator
 * ticked that box.
 */
export const startManualCnicChange = (
  connectorId: string,
  userKey: string,
  body: { group_token: string; from_date: string | null; idempotency_key: string; confirmed_same_person?: true },
) => post(`${userPath(connectorId, userKey)}/cnic-changes`, body)

const SAVED_UNTIL_ORACLE_IS_READY = 'CNIC changes are still saved, and the past attendance is corrected by itself once Oracle is ready.'
/** Said when Oracle is not ready and the dashboard gave no reason of its own. */
export const ORACLE_NOT_READY_TEXT = `Oracle is not ready to correct past attendance yet. ${SAVED_UNTIL_ORACLE_IS_READY}`
/** Said when correcting past attendance is switched off: nothing is corrected by itself then. */
export const PAST_ATTENDANCE_OFF_TEXT = 'Correcting past attendance is switched off on this dashboard. CNIC changes are still saved, but past attendance stays as it is until this is switched on again.'
/**
 * Said in the edit form when its preview says "not ready" and the dashboard has
 * not said why. Correcting may be switched off, so nothing is promised.
 */
export const PAST_ATTENDANCE_NOT_NOW_TEXT = 'Past attendance cannot be corrected right now. CNIC changes are still saved.'

/**
 * Why past attendance is not being corrected right now, in one plain line, or
 * '' when nothing holds it up. The dashboard's own reason is used when it sent
 * one (the sign-in was refused, the Oracle side is not installed, ...).
 * `summary` is null while the dashboard has not said (not asked yet, or the
 * request failed). `previewNotReady`: the preview of the edit form said Oracle
 * is not ready. The preview gives no reason, and it says the same when
 * correcting is switched off, so without the summary "it is corrected by
 * itself once Oracle is ready" is not promised.
 */
export function oracleNotReadyWords(
  summary: Pick<CnicChangeSummary, 'enabled' | 'oracle_ready' | 'oracle_code' | 'oracle_text'> | null,
  previewNotReady = false,
): string {
  if (!summary) return previewNotReady ? PAST_ATTENDANCE_NOT_NOW_TEXT : ''
  if (summary.enabled === false || summary.oracle_code === 'CNIC_CHANGE_DISABLED') return PAST_ATTENDANCE_OFF_TEXT
  const notReady = summary.oracle_ready === false
  if (!notReady && !previewNotReady) return ''
  const reason = notReady ? (summary.oracle_text || '').trim() : ''
  if (!reason) return ORACLE_NOT_READY_TEXT
  return `${/[.!?]$/.test(reason) ? reason : `${reason}.`} ${SAVED_UNTIL_ORACLE_IS_READY}`
}

const LIST_OUT_OF_DATE = 'This list is out of date. Close it and open Past CNICs again.'
const ORACLE_NOT_ANSWERING = 'Oracle is not answering right now. The dashboard keeps trying by itself.'

// Plain words for the dashboard's refusal codes (zk_add/cnic_change.py). They
// are used when a refusal arrives as a bare code; a refusal that carries its
// own sentence for a code not listed here shows that sentence. So does
// CNIC_CHANGE_RUNNING: only the dashboard knows what that correction waits for.
const refusals: Record<string, string> = {
  CNIC_CHANGE_NOT_FOUND: 'This CNIC change is no longer in the dashboard. Refresh the list.',
  CNIC_CHANGE_NOT_AWAITING_DECISION: 'This change is not waiting for a decision any more.',
  CNIC_CHANGE_INVALID_ACTION: 'Choose to correct past attendance or to leave it as it is.',
  CNIC_CHANGE_INVALID_DATE: 'Pick a start date from the year 2000 up to today.',
  CNIC_CHANGE_CANNOT_PAUSE: 'This change is not running, so it cannot be paused.',
  CNIC_CHANGE_CANNOT_RESUME: 'This change is not paused, so there is nothing to resume.',
  CNIC_CHANGE_CANNOT_RETRY: 'This change cannot be tried again.',
  CNIC_CHANGE_PAUSED: 'This change is paused. Resume it first.',
  CNIC_CHANGE_NOTHING_TO_RETRY: 'Nothing in this change can be tried again.',
  CNIC_CHANGE_NEWER_CHANGE: 'This person’s CNIC was changed again later. Use the newer change.',
  CNIC_CHANGE_USER_NOT_ACTIVE: 'This person is no longer on this machine. Refresh the list.',
  CNIC_CHANGE_NO_CNIC: 'This person has no CNIC saved yet, so there is no past attendance to correct.',
  CNIC_INVALID: 'A CNIC has exactly 13 digits.',
  CNIC_UNCHANGED: 'This is the CNIC already saved for this person, so nothing changes.',
  CNIC_CHANGE_NO_MACHINE: 'This device has no attendance machine yet, so it has no people to change.',
  CNIC_CHANGE_USER_NOT_FOUND: 'This person was not found on this machine. Refresh the list.',
  CNIC_CHANGE_BUSY: 'The dashboard is busy with this change right now. Try again in a few seconds.',
  CNIC_CHANGE_TOKEN_INVALID: LIST_OUT_OF_DATE,
  CNIC_CHANGE_TOKEN_EXPIRED: LIST_OUT_OF_DATE,
  CNIC_CHANGE_NOT_RECORDED: 'The dashboard could not start this change. Try again.',
  CNIC_CHANGE_SIGNING_UNAVAILABLE: 'The dashboard cannot start a change by hand right now. Try again later.',
  CNIC_CHANGE_DISABLED: 'Correcting past attendance is switched off on this dashboard.',
  ORACLE_SIDE_NOT_INSTALLED: ORACLE_NOT_READY_TEXT,
  ORACLE_SIDE_NOT_READY: ORACLE_NOT_READY_TEXT,
  NOT_READY: ORACLE_NOT_READY_TEXT,
  ORDS_UNAVAILABLE: ORACLE_NOT_ANSWERING,
  ORDS_BUSY: ORACLE_NOT_ANSWERING,
  BACKUP_READ_ONLY: 'This is a backup device. Make this change on its main device.',
  CNIC_CHANGE_RUNNING: 'Another correction of this person is still running. Wait until it has finished.',
  CNIC_CHANGE_CONFIRM_REQUIRED: 'First check that this is the same person. Close this list, open Past CNICs again and tick the box.',
  OLD_CNIC_IN_HR: 'HR has an employee with this CNIC. The punches may be that employee’s own, so they are not moved.',
  OLD_CNIC_IN_USE: 'Another person has this CNIC on a machine. The punches may be theirs, so they are not moved.',
  DIFFERENT_PERSON: 'It was answered before that a different person used this user ID, so these punches are not moved.',
  ORACLE_NOT_ASKED: 'Oracle could not be asked just now, so it is not known whose punches these are. Try again later.',
  IDEMPOTENCY_KEY_REUSED: 'This request was already used for a different action. Try again.',
}

const looksLikeCode = (value: string) => /^[A-Z][A-Z0-9_]{2,}$/.test(value)

/** The code of a refusal, whether it came as `{code}` or as the whole detail. */
export const cnicChangeErrorCode = (error: unknown) =>
  error instanceof ApiError ? error.code || (looksLikeCode(error.message) ? error.message : null) : null

/** One plain sentence for anything that can go wrong in a CNIC change call. */
export function explainCnicChangeError(error: unknown, fallback = 'The dashboard could not do that. Try again.'): string {
  if (!(error instanceof ApiError)) {
    // fetch() itself failed: no answer reached the browser.
    return error instanceof TypeError || !(error instanceof Error) || !error.message
      ? 'The dashboard could not be reached. Check the connection and try again.'
      : error.message
  }
  const code = cnicChangeErrorCode(error)
  const said = error.message && error.message !== code && !/^Request failed \(\d+\)$/.test(error.message)
  if (code === 'CNIC_CHANGE_RUNNING' && said) return error.message
  if (code && refusals[code]) return refusals[code]
  if (code === SESSION_CHANGED_CODE) return error.message
  if (error.status === 401) return 'You are signed out. Sign in again, then retry.'
  if (error.status === 404) return 'This is no longer in the dashboard. Refresh and try again.'
  if (error.retryable) return 'The dashboard is busy right now. Try again in a moment.'
  return said ? error.message : fallback
}
