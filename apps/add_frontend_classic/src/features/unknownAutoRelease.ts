import { useQuery } from '@tanstack/react-query'
import { api, ApiError } from '../api'
import { queryClient } from '../data'
import { asHoldGroup, HOLD_GROUP_ORDER, HOLD_GROUPS_FOR_A_PERSON, holdWords, hrReleaseOffered, type HoldGroup } from './holdReasons'

// Automatic release of "Held · CNIC on synced user" punches. The
// server keeps the switch, the saved backlog count and the progress totals; a
// poll reads only those (no backlog scan), so every 10 s is cheap.
export const AUTO_RELEASE_PATH = '/api/v2/unknown-identity-auto-release'
export const autoReleaseQueryKey = ['unknown-identity-auto-release'] as const
export const AUTO_RELEASE_POLL_MS = 10_000

/** One reason ADD skipped punches for; `reason` is the server's own sentence ('' from an older ADD). */
export type AutoReleaseSkip = { code: string; reason: string; count: number; group: HoldGroup }
export type AutoReleaseSkipGroup = { group: HoldGroup; count: number }
export type AutoReleaseOutcome = 'STARTED' | 'ALREADY_RUNNING' | 'ALREADY_AUTOMATIC'

export type AutoReleaseStatus = {
  allowed: boolean
  enabled: boolean
  active: boolean
  changed_by: string | null
  changed_at: string | null
  reason: string | null
  drain_active: boolean
  drain_requested_at: string | null
  drain_requested_by: string | null
  drain_completed_at: string | null
  /** After a full pass: older held punches are read again from then (new ones meanwhile). */
  resting_until: string | null
  backlog: {
    count: number | null
    counted_at: string | null
    remaining_estimate: number | null
    /** Held punches another release run or check still holds READY; left out of remaining_estimate. */
    held_by_other_approval: number
    /** The saved count is too old to be called current. */
    old: boolean
  }
  progress: {
    ready: number
    waiting_oracle: number
    in_flight: number
    queued_total: number
    confirmed_total: number
    confirmed_last_hour: number
    skipped_total: number
    skipped_window_hours: number
    /** Punches still held, by reason. Punches that reached Oracle another way are left out. */
    skipped_by_reason: AutoReleaseSkip[]
    /** The same punches by group, in the order a person can act on them; no zero counts. */
    skipped_groups: AutoReleaseSkipGroup[]
    /** Punches whose automatic approval was sent, then stopped, and that Oracle has not confirmed. */
    needs_review: number
    /** Skipped punches are checked again from this moment ("Check skipped punches again now"). */
    retry_from: string | null
    checked_total: number
    counted_at: string | null
    /** The saved figures are too old to be called current: no "last hour" and no speed from them. */
    old: boolean
  }
  rate_per_min: number | null
  eta_minutes: number | null
  last_batch_at: string | null
  last_batch_size: number
  last_batch_job_id: string | null
  batches_created: number
  punches_submitted: number
  batch_size: number
  min_interval_seconds: number
  in_flight_limit: number
  backpressure: boolean
  last_error_code: string | null
  last_error_at: string | null
  server_time: string | null
  /**
   * This ADD offers the "HR confirmed" release for a punch with another person
   * or CNIC on record: ADD's `hr_confirmed_release_allowed`. An older ADD does
   * not send it; there it is false when ADD's own sentence for that reason says
   * the punch cannot be sent from ADD.
   */
  hr_release: boolean
  outcome?: AutoReleaseOutcome
}

type Loose = Record<string, unknown>
const record = (value: unknown): Loose => (value && typeof value === 'object' && !Array.isArray(value) ? value as Loose : {})
const text = (value: unknown) => (typeof value === 'string' && value ? value : null)
const maybeNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const count = (value: unknown) => Math.max(0, maybeNumber(value) ?? 0)

/** The server's answer, or null when it is not an automatic release status at all. */
export function normalizeAutoReleaseStatus(raw: unknown): AutoReleaseStatus | null {
  const value = record(raw)
  if (typeof value.enabled !== 'boolean') return null
  const backlog = record(value.backlog)
  const progress = record(value.progress)
  const ready = count(progress.ready)
  const waiting = count(progress.waiting_oracle)
  const outcome = value.outcome
  // An older ADD sends no group: the classic words know which group a code belongs to.
  // Punches that reached Oracle another way are not waiting for anything.
  const skips: AutoReleaseSkip[] = (Array.isArray(progress.skipped_by_reason) ? progress.skipped_by_reason : [])
    .map(record)
    .filter((item) => typeof item.code === 'string' && item.code)
    .map((item) => ({
      code: String(item.code), reason: text(item.reason) || '', count: count(item.count),
      group: asHoldGroup(item.group) ?? holdWords(String(item.code)).group,
    }))
    .filter((item) => item.group !== 'DONE' && item.count > 0)
  const sentGroups = Array.isArray(progress.skipped_groups)
    ? new Map(progress.skipped_groups.map(record).flatMap((item): Array<[HoldGroup, number]> => {
      const group = asHoldGroup(item.group)
      return group ? [[group, count(item.count)]] : []
    }))
    : null
  // A group the server did not count still shows when a reason of that group is listed.
  const groupCount = (group: HoldGroup) => sentGroups?.get(group)
    ?? skips.filter((item) => item.group === group).reduce((total, item) => total + item.count, 0)
  return {
    allowed: value.allowed !== false,
    enabled: value.enabled,
    active: value.active === true,
    changed_by: text(value.changed_by),
    changed_at: text(value.changed_at),
    reason: text(value.reason),
    drain_active: value.drain_active === true,
    drain_requested_at: text(value.drain_requested_at),
    drain_requested_by: text(value.drain_requested_by),
    drain_completed_at: text(value.drain_completed_at),
    resting_until: text(value.resting_until),
    backlog: {
      count: maybeNumber(backlog.count),
      counted_at: text(backlog.counted_at),
      remaining_estimate: maybeNumber(backlog.remaining_estimate),
      held_by_other_approval: count(backlog.held_by_other_approval),
      old: backlog.old === true,
    },
    progress: {
      ready,
      waiting_oracle: waiting,
      in_flight: maybeNumber(progress.in_flight) ?? ready + waiting,
      queued_total: count(progress.queued_total),
      confirmed_total: count(progress.confirmed_total),
      confirmed_last_hour: count(progress.confirmed_last_hour),
      skipped_total: count(progress.skipped_total),
      skipped_window_hours: maybeNumber(progress.skipped_window_hours) ?? 24,
      skipped_by_reason: skips,
      skipped_groups: HOLD_GROUP_ORDER.map((group) => ({ group, count: groupCount(group) })).filter((item) => item.count > 0),
      needs_review: count(progress.needs_review),
      retry_from: text(progress.retry_from) ?? text(value.retry_from),
      checked_total: count(progress.checked_total),
      counted_at: text(progress.counted_at),
      old: progress.old === true,
    },
    rate_per_min: maybeNumber(value.rate_per_min),
    eta_minutes: maybeNumber(value.eta_minutes),
    last_batch_at: text(value.last_batch_at),
    last_batch_size: count(value.last_batch_size),
    last_batch_job_id: text(value.last_batch_job_id),
    batches_created: count(value.batches_created),
    punches_submitted: count(value.punches_submitted),
    batch_size: count(value.batch_size),
    min_interval_seconds: count(value.min_interval_seconds),
    in_flight_limit: count(value.in_flight_limit),
    backpressure: value.backpressure === true,
    last_error_code: text(value.last_error_code),
    last_error_at: text(value.last_error_at),
    server_time: text(value.server_time),
    // ADD says so itself (hr_confirmed_release_allowed); an older ADD only through its sentence for the reason.
    hr_release: typeof value.hr_confirmed_release_allowed === 'boolean'
      ? value.hr_confirmed_release_allowed
      : hrReleaseOffered(skips.find((item) => item.code === 'CNIC_CONFLICT')?.reason),
    outcome: outcome === 'STARTED' || outcome === 'ALREADY_RUNNING' || outcome === 'ALREADY_AUTOMATIC' ? outcome : undefined,
  }
}

async function fetchAutoReleaseStatus(signal?: AbortSignal) {
  try {
    return normalizeAutoReleaseStatus(await api<unknown>(AUTO_RELEASE_PATH, { signal }))
  } catch (failure) {
    // Not an administrator, or an older ADD without this switch: show nothing.
    if (failure instanceof ApiError && (failure.status === 403 || failure.status === 404)) return null
    throw failure
  }
}

/** Polls the switch and its progress every 10 s while `enabled` (paused in a hidden tab). */
export function useUnknownAutoReleaseStatus(enabled = true) {
  return useQuery({
    queryKey: autoReleaseQueryKey,
    queryFn: ({ signal }) => fetchAutoReleaseStatus(signal),
    enabled,
    refetchInterval: AUTO_RELEASE_POLL_MS,
    staleTime: 5_000,
  }, queryClient)
}

export const storeAutoReleaseStatus = (status: AutoReleaseStatus | null) => {
  if (status) queryClient.setQueryData(autoReleaseQueryKey, status)
}

// Ages are measured against the server's clock, so a skewed PC clock cannot
// make a fresh count look old.
export function secondsSince(value: string | null, now: string | null) {
  if (!value) return null
  const end = now ? Date.parse(now) : Date.now()
  const start = Date.parse(value)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null
  return Math.max(0, Math.round((end - start) / 1000))
}

export function formatAgo(seconds: number | null) {
  if (seconds === null) return 'not yet'
  if (seconds < 5) return 'just now'
  if (seconds < 60) return `${seconds} s ago`
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`
  if (seconds < 48 * 3600) return `${Math.round(seconds / 3600)} h ago`
  return `${Math.round(seconds / 86_400)} days ago`
}

export function formatDuration(minutes: number) {
  if (minutes < 1) return 'under a minute'
  if (minutes < 60) return `${Math.round(minutes)} min`
  const totalMinutes = Math.round(minutes)
  const hours = Math.floor(totalMinutes / 60)
  if (hours < 48) {
    const rest = totalMinutes % 60
    return rest ? `${hours} h ${rest} min` : `${hours} h`
  }
  const days = Math.floor(hours / 24)
  const restHours = hours % 24
  return restHours ? `${days} days ${restHours} h` : `${days} days`
}

export const punchCount = (value: number) => `${value.toLocaleString()} ${value === 1 ? 'punch' : 'punches'}`

export type HeldGroupView = { group: HoldGroup; count: number; reasons: AutoReleaseSkip[] }
export type HeldSummary = {
  /** One entry per group that has punches, in the order a person can act on them. */
  groups: HeldGroupView[]
  /** Approvals that were sent, then stopped. */
  stopped: number
  /** Everything ADD could not release by itself: every group plus the stopped approvals. */
  total: number
  /** The part of it that waits for a person (not for ADD, and not kept only for the record). */
  forPerson: number
  /** The part a person can release right now from the send box. */
  canRelease: number
}

/** What the panel shows under "Punches ADD could not release by itself". */
export function heldSummary(status: AutoReleaseStatus): HeldSummary {
  const { skipped_by_reason: skips, skipped_groups: counts, needs_review: stopped } = status.progress
  const groups = counts.map(({ group, count: total }) => ({
    group, count: total,
    reasons: skips.filter((item) => item.group === group).sort((left, right) => right.count - left.count || left.code.localeCompare(right.code)),
  }))
  const sum = (wanted: HoldGroup[]) => groups.filter((item) => wanted.includes(item.group)).reduce((total, item) => total + item.count, 0)
  return {
    groups, stopped,
    total: groups.reduce((total, item) => total + item.count, 0) + stopped,
    forPerson: sum(HOLD_GROUPS_FOR_A_PERSON) + stopped,
    canRelease: sum(['DECIDE']),
  }
}

/**
 * Where "Check skipped punches again now" (or a new ADD version, which asks
 * the same) stands. While it is not DONE the list of skipped punches is not
 * complete: a punch shows there again only once ADD has looked at it again.
 */
export type Recheck =
  | { kind: 'NONE' }
  /** ADD is going through the punches; `left` is how many it has not looked at yet, null until it has counted. */
  | { kind: 'CHECKING'; since: string; left: number | null }
  /** Punches are still to check and nothing is checking them: automatic release is OFF or blocked. */
  | { kind: 'STOPPED'; since: string; left: number | null }
  | { kind: 'DONE'; since: string }

/**
 * Read from what ADD reports, never guessed from the clock:
 * - a rest after a full pass means every punch was looked at since the request
 *   (the request ends any earlier rest);
 * - otherwise ADD's own count of punches it has not checked since the request
 *   decides: "Still to release" without what already waits for Oracle. A count
 *   from before the request says nothing yet.
 * A request older than the retry window changes nothing any more.
 */
export function recheckState(status: AutoReleaseStatus): Recheck {
  const { retry_from: since, skipped_window_hours: hours, counted_at: counted, in_flight: waiting } = status.progress
  const age = secondsSince(since, status.server_time)
  if (!since || age === null || age >= hours * 3600) return { kind: 'NONE' }
  if (status.resting_until) return { kind: 'DONE', since }
  const countedAt = Date.parse(counted ?? status.backlog.counted_at ?? '')
  const estimate = status.backlog.remaining_estimate
  const left = Number.isFinite(countedAt) && countedAt >= Date.parse(since) && estimate !== null
    ? Math.max(0, estimate - waiting) : null
  if (left === 0) return { kind: 'DONE', since }
  return { kind: status.active ? 'CHECKING' : 'STOPPED', since, left }
}

/** What is still to release: the server's estimate, else the raw held count. */
export const remainingOf = (status: AutoReleaseStatus) => status.backlog.remaining_estimate ?? status.backlog.count

/** Held punches another release run or check holds: theirs to send, not counted in what is left here. */
export function elsewhereText(status: AutoReleaseStatus) {
  const held = status.backlog.held_by_other_approval
  return held > 0 ? `${held.toLocaleString()} in another release run or check` : null
}

/** "last counted 10 h ago" once the saved figures are too old to be called current, else null. */
export function countedLongAgo(status: AutoReleaseStatus) {
  const from = status.progress.old ? status.progress.counted_at : status.backlog.old ? status.backlog.counted_at : null
  return from ? `last counted ${formatAgo(secondsSince(from, status.server_time))}` : null
}

export function etaText(status: AutoReleaseStatus) {
  const old = countedLongAgo(status)
  if (old) return `${status.rate_per_min === null ? 'speed' : 'time left'} not known · ${old}`
  const remaining = remainingOf(status)
  if (remaining === 0 || status.eta_minutes === 0) {
    const elsewhere = elsewhereText(status)
    return elsewhere ? `nothing left here · ${elsewhere}` : 'nothing left for ADD to release'
  }
  if (!status.active) return 'not releasing now'
  if (status.eta_minutes === null) return status.rate_per_min === null ? 'speed is measured after the first count' : 'no confirmations in the last hour yet'
  return `about ${formatDuration(status.eta_minutes)} left`
}

export type AutoReleaseTone = 'positive' | 'warning' | 'neutral'

/** One line for the Fleet tile: state, tone and the few numbers that matter. */
export function autoReleaseHeadline(status: AutoReleaseStatus): { value: string; tone: AutoReleaseTone; detail: string } {
  const remaining = remainingOf(status)
  const elsewhere = elsewhereText(status)
  const left = remaining === null ? 'counting' : `${remaining.toLocaleString()} left${elsewhere ? ` here · ${elsewhere}` : ''}`
  const flow = `${status.progress.in_flight.toLocaleString()} waiting for Oracle · ${countedLongAgo(status) ?? `${status.progress.confirmed_last_hour.toLocaleString()} confirmed last hour`}`
  if (!status.allowed) {
    return { value: 'Blocked', tone: 'warning', detail: 'Turned off for this ADD by IT; nothing is released automatically.' }
  }
  if (status.enabled) {
    return { value: 'ON', tone: 'positive', detail: `${left} · ${flow}${status.eta_minutes ? ` · ${etaText(status)}` : ''}` }
  }
  if (status.drain_active) {
    return { value: 'Releasing all', tone: 'neutral', detail: `Switch OFF, one-time release running · ${left} · ${flow}` }
  }
  const since = status.changed_at ? ` ${formatAgo(secondsSince(status.changed_at, status.server_time))}` : ''
  return {
    value: 'OFF',
    tone: 'warning',
    detail: `Turned off${status.changed_by ? ` by ${status.changed_by}` : ''}${since} · ${remaining === null ? 'backlog not counted yet' : `${remaining.toLocaleString()} held${elsewhere ? ` · ${elsewhere}` : ''}`}`,
  }
}
