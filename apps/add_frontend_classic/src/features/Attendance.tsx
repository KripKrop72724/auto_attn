import { ManualForceRelease, ForcedPill } from './ManualForceRelease'
import { SafeAttendanceRepair } from './SafeAttendanceRepair'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import './Attendance.css'
import { api, queryString } from '../api'
import {
  Metric, PageHeader, StatusBadge, dateTime, pktInputToUtc, pktTodayBounds,
  relativeTime, statusPattern,
} from '../App'
import { Icon } from '../Icon'
import { formatCnic } from '../lib/cnic'
import { deviceOptionLabel, pickerDevices } from '../lib/devicePickers'
import { useThrottledRunner } from '../lib/throttle'
import { humanizeStatus } from '../status'
import type { RealtimeState } from '../realtime'
import type { AttendanceEvent, CheckinNotificationOverview, CheckinNotificationStatus, Device } from '../types'
import { AttendanceReleaseHistory } from './AttendanceRelease'
import { CheckinNotifyPill, CheckinNotifySummary, notifyStatusLabels } from './CheckinNotification'
import { DirectOrdsSend } from './DirectOrdsSend'
import { IdentityBacklogRelease } from './IdentityBacklogRelease'
import { UnknownSyncedRelease } from './UnknownSyncedRelease'

type AttendanceRange = 'latest' | 'today' | 'last24' | 'custom'
type AttendanceViewMode = 'all-events' | 'needs-review' | 'release-history'
type AttendanceFilters = {
  device_id: string
  q: string
  cnic: string
  punch: string
  clock_quality: string
  source: string
  from_time: string
  to_time: string
  forced: string
  ords_statuses: string[]
  notify_statuses: CheckinNotificationStatus[]
  cnic_presence: string
  unknown_synced: string
}
type AttendanceResponse = {
  rows: AttendanceEvent[]
  next_cursor: number | null
  status_options?: string[]
  // Only the first page carries the phone notification summary.
  checkin_notifications?: CheckinNotificationOverview | null
}

const emptyFilters: AttendanceFilters = {
  device_id: '', q: '', cnic: '', punch: '', clock_quality: '', source: '',
  from_time: '', to_time: '', forced: '',
  ords_statuses: [], notify_statuses: [], cnic_presence: '', unknown_synced: '',
}

const notifyFilterOptions: CheckinNotificationStatus[] = ['NOTIFIED', 'PENDING', 'RETRYING', 'FAILED', 'NOT_SENT']
type Toast = { notice: (message: string) => void; error: (message: string) => void }

const sourceLabels: Record<string, string> = {
  LIVE: 'Live capture',
  LIVE_POLL: 'Live poll',
  FULL_HISTORY: 'Full history',
  CURRENT_RECONCILE: 'Current reconcile',
  RECONCILE_15M: 'Scheduled reconcile',
  DUMP_RECONNECT: 'Reconnect recovery',
  DUMP_STARTUP: 'Startup recovery',
}

const punchLabel = (punch: string | null) => {
  if (punch === '0') return 'Check in'
  if (punch === '1') return 'Check out'
  return punch == null || punch === '' ? 'Punch not reported' : `Punch ${punch}`
}

const captureLabel = (source: string) =>
  sourceLabels[source] || source.replaceAll('_', ' ').toLowerCase().replace(/^./, (value) => value.toUpperCase())

// `cnic_masked` keeps its name but is the full CNIC; '' when the punch has none.
const displayIdentity = (row: AttendanceEvent) => ({
  display_name: row.display_name || row.force_release?.approved_identity?.display_name,
  cnic_masked: formatCnic(row.cnic_masked || row.force_release?.approved_identity?.cnic_masked),
})

/**
 * The line for a punch with no CNIC of its own whose CNIC is on the synced
 * terminal user. It names that CNIC when the dashboard sent it
 * (`direct_ords_identity.current_cnic`; an older server does not).
 */
const syncedUserCnicLine = (row: AttendanceEvent) => {
  const cnic = formatCnic(row.direct_ords_identity?.current_cnic)
  return cnic ? `User ${row.user_id} · CNIC ${cnic} on synced user` : `User ${row.user_id} · CNIC on synced user`
}

/** Pakistan has no daylight saving time: it is always UTC+5. */
const PKT_OFFSET_MS = 5 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** Realtime events arrive in bursts; the live list reads at most once per this interval. */
export const LIVE_REFRESH_MS = 2500
/** The phone-notification summary is a heavier query; live refreshes repeat it at most this often. */
const NOTIFY_SUMMARY_REFRESH_MS = 60_000
/** A page left open keeps at most this many punches; older ones stay one "Load older events" away. */
export const LIVE_ROW_CAP = 1000

/** The Pakistan calendar day (YYYY-MM-DD) at this moment. */
export const pktDay = (now: Date) => new Date(now.getTime() + PKT_OFFSET_MS).toISOString().slice(0, 10)
const pktMidnight = (day: string) => new Date(`${day}T00:00:00+05:00`)
/** The end of a chosen PKT minute, as an exclusive bound, so every punch in that minute is included. */
const pktMinuteEndUtc = (value: string) => value
  ? new Date(new Date(`${value.slice(0, 16)}:00+05:00`).getTime() + 60_000).toISOString()
  : ''

type TimeBounds = { from_time?: string; to_time?: string; to_exclusive?: boolean }
/**
 * Time bounds for one request, worked out when the request is made, so a page
 * left open keeps receiving new punches. "Today" is the Pakistan day up to the
 * next PKT midnight (exclusive); "24 hours" has no upper bound.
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
  return {
    from_time: pktInputToUtc(times.from_time) || undefined,
    to_time: pktMinuteEndUtc(times.to_time) || undefined,
    to_exclusive: times.to_time ? true : undefined,
  }
}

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
  return [chosenId, ...replaced.map((device) => device.connector_id)].slice(0, 50)
}

const mergeByEventUid = (...lists: AttendanceEvent[][]) => {
  const rows = new Map<string, AttendanceEvent>()
  lists.flat().forEach((row) => {
    if (!rows.has(row.event_uid)) rows.set(row.event_uid, row)
  })
  return [...rows.values()]
}

/**
 * Keeps the newest `cap` punches. The cursor reaches every punch that was
 * dropped (the backend reads ids below the cursor), so nothing is lost: it is
 * one "Load older events" away.
 */
export function capNewest(list: AttendanceEvent[], cap: number): { rows: AttendanceEvent[]; cursor: number | null } {
  if (list.length <= cap) return { rows: list, cursor: null }
  const sorted = [...list].sort((left, right) => right.id - left.id)
  const dropped = sorted.slice(cap)
  return { rows: sorted.slice(0, cap), cursor: Math.max(...dropped.map((row) => row.id)) + 1 }
}

function AttendanceSkeleton() {
  return (
    <div className="attendance-skeleton" role="status" aria-label="Loading live attendance">
      {Array.from({ length: 6 }, (_, index) => (
        <span key={index}><i /><i /><i /></span>
      ))}
    </div>
  )
}

function AllAttendanceEvents({
  devices,
  revision,
  realtimeState,
  realtimeLastSyncAt,
  onReviewEmployee,
  toast,
}: {
  devices: Device[]
  revision: number
  realtimeState: RealtimeState
  realtimeLastSyncAt: Date | null
  onReviewEmployee: (row: AttendanceEvent) => void
  toast: Toast
}) {
  const [rows, setRows] = useState<AttendanceEvent[]>([])
  const [notifySummary, setNotifySummary] = useState<CheckinNotificationOverview | null>(null)
  const rowsRef = useRef(rows)
  const [pendingRows, setPendingRows] = useState<AttendanceEvent[]>([])
  const pendingRef = useRef(pendingRows)
  // Set when the queued punches do not join up with the list: revealing them
  // replaces the list, and this cursor reaches the punches in between.
  const [pendingCursor, setPendingCursor] = useState<number | null>(null)
  const pendingCursorRef = useRef(pendingCursor)
  const [nextCursor, setNextCursor] = useState<number | null>(null)
  const nextCursorRef = useRef(nextCursor)
  const [filters, setFilters] = useState<AttendanceFilters>(emptyFilters)
  const [pageSize, setPageSize] = useState(100)
  const [selected, setSelected] = useState<Map<number, AttendanceEvent>>(new Map())
  const [singleSend, setSingleSend] = useState<AttendanceEvent | null>(null)
  const [singleSendRequest, setSingleSendRequest] = useState(0)
  const [statusOptions, setStatusOptions] = useState<string[]>([])
  const [range, setRange] = useState<AttendanceRange>('latest')
  const [today, setToday] = useState(() => pktDay(new Date()))
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [live, setLive] = useState(true)
  const liveRef = useRef(live)
  liveRef.current = live
  const [topVisible, setTopVisible] = useState(true)
  const topVisibleRef = useRef(topVisible)
  topVisibleRef.current = topVisible
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [error, setError] = useState('')
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null)
  const [announcement, setAnnouncement] = useState('Live attendance is starting.')
  // One query owns the list. Every new query bumps the generation; a response
  // from an older generation is never applied.
  const generation = useRef(0)
  const firstPageLoading = useRef(true)
  const firstPageRequest = useRef<AbortController | null>(null)
  const refreshRequest = useRef<AbortController | null>(null)
  const pageRequest = useRef<AbortController | null>(null)
  // A live event that arrived while a first page was loading: read once more after it lands.
  const refreshAfterFirstPage = useRef(false)
  const lastSummaryAt = useRef(0)
  const revealNext = useRef(false)
  const summaryNext = useRef(false)
  const topSentinel = useRef<HTMLDivElement>(null)
  const initialRevision = useRef(revision)
  const rowCap = Math.max(LIVE_ROW_CAP, pageSize * 2)

  // State and its ref change together, so back-to-back refreshes never read a stale list.
  const commitRows = (next: AttendanceEvent[]) => { rowsRef.current = next; setRows(next) }
  const commitPending = (next: AttendanceEvent[], cursor: number | null) => {
    pendingRef.current = next; setPendingRows(next)
    pendingCursorRef.current = cursor; setPendingCursor(cursor)
  }
  // A Load older read belongs to the cursor it started from: when the list moves
  // to another cursor, that read is dropped so it cannot open a silent gap.
  const cancelOlder = () => {
    pageRequest.current?.abort()
    pageRequest.current = null
    setLoadingMore(false)
  }
  const commitNextCursor = (next: number | null) => {
    if (next !== nextCursorRef.current) cancelOlder()
    nextCursorRef.current = next
    setNextCursor(next)
  }

  const validationError = useMemo(() => {
    if (filters.cnic && !/^\d{13}$/.test(filters.cnic)) return 'Enter an exact 13-digit CNIC before querying.'
    if (filters.from_time && filters.to_time && filters.from_time > filters.to_time) {
      return 'The From time must be earlier than or equal to the To time.'
    }
    return ''
  }, [filters.cnic, filters.from_time, filters.to_time])
  const validationRef = useRef(validationError)
  validationRef.current = validationError

  const connectorIds = useMemo(() => attendanceConnectorIds(devices, filters.device_id), [devices, filters.device_id])
  const connectorKey = connectorIds.join('|')
  const replacedBoards = Math.max(0, connectorIds.length - 1)
  // Everything that decides which punches belong in the list. "24 hours" moves
  // with time but is the same query; "Today" becomes a new query at PKT midnight.
  const queryKey = JSON.stringify([filters, pageSize, range, range === 'today' ? today : '', connectorKey])

  const requestPath = useCallback((cursor?: number, summary = true) => {
    const {
      ords_statuses, notify_statuses, cnic_presence, unknown_synced,
      device_id: _device, from_time: _from, to_time: _to, ...singleFilters
    } = filters
    const params = new URLSearchParams(queryString({
      ...singleFilters,
      ...attendanceTimeBounds(range, filters),
      cursor,
      limit: pageSize,
    }).slice(1))
    connectorKey.split('|').filter(Boolean).forEach((id) => params.append('device_id', id))
    ords_statuses.forEach((status) => params.append('ords_status', status))
    notify_statuses.forEach((status) => params.append('notify_status', status))
    if (cnic_presence) params.set('cnic_present', String(cnic_presence === 'present'))
    if (unknown_synced) params.set('unknown_synced_cnic', 'true')
    if (!summary && !cursor) params.set('notify_summary', 'false')
    return `/api/v1/attendance?${params.toString()}`
  }, [connectorKey, filters, pageSize, range])
  const requestPathRef = useRef(requestPath)
  requestPathRef.current = requestPath

  /** Starts a new query: older responses are dropped and live merges wait for its first page. */
  const beginQuery = () => {
    generation.current += 1
    firstPageRequest.current?.abort()
    refreshRequest.current?.abort()
    pageRequest.current?.abort()
    firstPageLoading.current = true
    refreshAfterFirstPage.current = false
    setLoading(true)
    setLoadingMore(false)
    return generation.current
  }

  const loadFirstPage = async (owner: number) => {
    if (owner !== generation.current) return
    if (validationRef.current) {
      firstPageLoading.current = false
      setLoading(false)
      setError(validationRef.current)
      return
    }
    const controller = new AbortController()
    firstPageRequest.current = controller
    setError('')
    commitRows([])
    commitNextCursor(null)
    commitPending([], null)
    try {
      const response = await api<AttendanceResponse>(requestPathRef.current(), { signal: controller.signal })
      if (owner !== generation.current) return
      lastSummaryAt.current = Date.now()
      commitRows(response.rows)
      commitNextCursor(response.next_cursor ?? null)
      if (response.status_options) setStatusOptions(response.status_options)
      if (response.checkin_notifications) setNotifySummary(response.checkin_notifications)
      setLastUpdatedAt(new Date())
      setAnnouncement(`${response.rows.length} attendance events loaded.`)
      if (refreshAfterFirstPage.current) {
        // A punch can be saved after the server read this page: read the newest page once more.
        refreshAfterFirstPage.current = false
        firstPageLoading.current = false
        refreshRunner.schedule()
      }
    } catch (reason) {
      if (owner !== generation.current || (reason instanceof DOMException && reason.name === 'AbortError')) return
      setError(reason instanceof Error ? reason.message : 'Attendance could not be loaded.')
    } finally {
      if (owner === generation.current) {
        firstPageLoading.current = false
        setLoading(false)
      }
    }
  }

  const replaceFeed = () => { void loadFirstPage(beginQuery()) }

  /** Reads the newest page of the current query and merges it without losing or skipping punches. */
  const refreshTask = async () => {
    const reveal = revealNext.current
    const wantSummary = summaryNext.current
    revealNext.current = false
    summaryNext.current = false
    // Paused: only an explicit refresh reads. A first page in flight is not
    // cancelled; the refresh waits and runs once that page has landed.
    if (!liveRef.current && !reveal) return
    if (firstPageLoading.current) {
      refreshAfterFirstPage.current = true
      if (reveal) revealNext.current = true
      if (wantSummary) summaryNext.current = true
      return
    }
    if (validationRef.current) return
    if (range === 'today' && pktDay(new Date()) !== today) {
      // The Pakistan day changed: "Today" is now a new day and a new query.
      setToday(pktDay(new Date()))
      return
    }
    const owner = generation.current
    const summary = wantSummary || Date.now() - lastSummaryAt.current >= NOTIFY_SUMMARY_REFRESH_MS
    const controller = new AbortController()
    refreshRequest.current = controller
    setRefreshing(true)
    try {
      const response = await api<AttendanceResponse>(requestPathRef.current(undefined, summary), { signal: controller.signal })
      if (owner !== generation.current || controller.signal.aborted) return
      setError('')
      if (summary) lastSummaryAt.current = Date.now()
      if (response.status_options) setStatusOptions(response.status_options)
      if (response.checkin_notifications) setNotifySummary(response.checkin_notifications)
      mergeRefresh(response, reveal || topVisibleRef.current)
      setLastUpdatedAt(new Date())
    } catch (reason) {
      if (owner !== generation.current || (reason instanceof DOMException && reason.name === 'AbortError')) return
      setError(reason instanceof Error ? reason.message : 'Live attendance could not be refreshed.')
    } finally {
      if (refreshRequest.current === controller) {
        refreshRequest.current = null
        setRefreshing(false)
      }
    }
  }

  const mergeRefresh = (response: AttendanceResponse, showNow: boolean) => {
    const current = rowsRef.current
    const queued = pendingRef.current
    const known = new Set([...current, ...queued].map((row) => row.event_uid))
    const unseen = response.rows.filter((row) => !known.has(row.event_uid))
    const newestById = new Map(response.rows.map((row) => [row.event_uid, row]))
    const refreshedCurrent = current.map((row) => newestById.get(row.event_uid) || row)
    const refreshedQueued = queued.map((row) => newestById.get(row.event_uid) || row)
    // Every punch on the newest page is new and there are more: punches between
    // this page and the list were not read. Never join them as if there were no gap.
    const gap = response.next_cursor != null && response.rows.length > 0 && unseen.length === response.rows.length
    if (gap) {
      if (showNow) {
        commitRows(response.rows)
        commitNextCursor(response.next_cursor)
        commitPending([], null)
        setAnnouncement(`Showing the newest ${response.rows.length} attendance events. Earlier ones are under Load older events.`)
      } else {
        commitRows(refreshedCurrent)
        commitPending(response.rows, response.next_cursor)
        setAnnouncement(`More than ${response.rows.length} new attendance events are ready to review.`)
      }
      return
    }
    if (showNow) {
      if (pendingCursorRef.current != null) {
        // The queue already does not join the list: show the queue and page back from it.
        commitRows(mergeByEventUid(unseen, refreshedQueued))
        commitNextCursor(pendingCursorRef.current)
      } else {
        const capped = capNewest(mergeByEventUid(unseen, refreshedQueued, refreshedCurrent), rowCap)
        commitRows(capped.rows)
        if (capped.cursor != null) commitNextCursor(capped.cursor)
      }
      const added = unseen.length + refreshedQueued.length
      commitPending([], null)
      setAnnouncement(added ? `${added} new attendance events added.` : 'Live attendance is up to date.')
    } else {
      commitRows(refreshedCurrent)
      const capped = capNewest(mergeByEventUid(unseen, refreshedQueued), rowCap)
      commitPending(capped.rows, capped.cursor ?? pendingCursorRef.current)
      setAnnouncement(unseen.length ? `${unseen.length} new attendance events are ready to review.` : 'Live attendance is up to date.')
    }
  }

  const refreshRunner = useThrottledRunner(refreshTask, LIVE_REFRESH_MS)
  /** An explicit refresh: runs now (or right after the one in flight). */
  const refreshNow = useCallback((options: { reveal?: boolean; summary?: boolean } = {}) => {
    if (options.reveal) revealNext.current = true
    if (options.summary) summaryNext.current = true
    return refreshRunner.runNow()
  }, [refreshRunner])

  const loadOlder = async () => {
    const cursor = nextCursorRef.current
    if (!cursor || validationError || firstPageLoading.current) return
    pageRequest.current?.abort()
    const owner = generation.current
    const controller = new AbortController()
    pageRequest.current = controller
    setLoadingMore(true)
    setError('')
    try {
      const response = await api<AttendanceResponse>(requestPath(cursor), { signal: controller.signal })
      if (owner !== generation.current || pageRequest.current !== controller || nextCursorRef.current !== cursor) return
      pageRequest.current = null
      setLoadingMore(false)
      commitRows(mergeByEventUid(rowsRef.current, response.rows))
      commitNextCursor(response.next_cursor ?? null)
      if (response.status_options) setStatusOptions(response.status_options)
      setAnnouncement(`${response.rows.length} older attendance events loaded.`)
    } catch (reason) {
      if (owner !== generation.current || (reason instanceof DOMException && reason.name === 'AbortError')) return
      setError(reason instanceof Error ? reason.message : 'Older attendance could not be loaded.')
    } finally {
      if (pageRequest.current === controller) setLoadingMore(false)
    }
  }

  // A new query always loads, live or paused. Selected punches belong to the
  // old query, so the selection is cleared rather than sent unseen.
  useEffect(() => {
    const owner = beginQuery()
    setSelected(new Map())
    const timeout = window.setTimeout(() => void loadFirstPage(owner), 300)
    return () => window.clearTimeout(timeout)
    // beginQuery and loadFirstPage read refs; the query key is the only trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey])

  useEffect(() => () => {
    generation.current += 1
    firstPageRequest.current?.abort()
    refreshRequest.current?.abort()
    pageRequest.current?.abort()
  }, [])

  useEffect(() => {
    if (revision === initialRevision.current) return
    initialRevision.current = revision
    if (liveRef.current) refreshRunner.schedule()
  }, [refreshRunner, revision])

  useEffect(() => {
    if (range !== 'today') return
    const timer = window.setInterval(() => setToday(pktDay(new Date())), 30_000)
    return () => window.clearInterval(timer)
  }, [range])

  useEffect(() => {
    if (!topSentinel.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setTopVisible(entry.isIntersecting), { threshold: 0.7 })
    observer.observe(topSentinel.current)
    return () => observer.disconnect()
  }, [])

  const setRangePreset = (value: AttendanceRange) => {
    setRange(value)
    if (value === 'latest' || value === 'today' || value === 'last24') {
      // Presets are worked out when each request is made, never frozen at the click.
      if (value === 'today') setToday(pktDay(new Date()))
      setFilters((current) => ({ ...current, from_time: '', to_time: '' }))
    } else if (!filters.from_time && !filters.to_time) {
      const bounds = pktTodayBounds()
      setFilters((current) => ({ ...current, from_time: bounds.from, to_time: bounds.to }))
    }
  }

  const resetFilters = () => {
    setRange('latest')
    setFilters(emptyFilters)
    setAdvancedOpen(false)
  }

  const removeFilter = (key: keyof AttendanceFilters) => {
    setFilters((current) => ({ ...current, [key]: '' }))
    if (key === 'from_time' || key === 'to_time') setRange('custom')
  }

  const revealPending = () => {
    const queued = pendingRef.current
    if (pendingCursorRef.current != null) {
      commitRows(queued)
      commitNextCursor(pendingCursorRef.current)
    } else {
      const capped = capNewest(mergeByEventUid(queued, rowsRef.current), rowCap)
      commitRows(capped.rows)
      if (capped.cursor != null) commitNextCursor(capped.cursor)
    }
    setAnnouncement(`${queued.length} new attendance events added.`)
    commitPending([], null)
    topSentinel.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  const toggleLive = () => {
    if (live) {
      // Pause stops live merges only; filter and page-size changes still load.
      liveRef.current = false
      refreshRunner.cancel()
      refreshRequest.current?.abort()
      setRefreshing(false)
      setLive(false)
      setAnnouncement('Live attendance updates paused.')
    } else {
      liveRef.current = true
      setLive(true)
      setAnnouncement('Live attendance resumed.')
      void refreshNow()
    }
  }

  const deviceBySerial = useMemo(
    () => new Map(devices.flatMap((device) => device.zkt?.serial ? [[device.zkt.serial, device] as const] : [])),
    [devices],
  )
  const canSelect = (row: AttendanceEvent) => (row.direct_ords_identity?.eligible ?? Boolean(row.cnic_masked)) &&
    !row.oracle_confirmed_at && !row.ords_status.startsWith('ACK') &&
    row.ords_status !== 'IN_FLIGHT' && !row.force_release
  const selectableRows = useMemo(() => rows.filter(canSelect), [rows])
  const toggleSelection = (row: AttendanceEvent) => setSelected((current) => {
    const next = new Map(current)
    if (next.has(row.id)) next.delete(row.id)
    else if (next.size < 500) next.set(row.id, row)
    return next
  })
  const refreshDirectProgress = useCallback(() => { void refreshNow({ reveal: true }) }, [refreshNow])
  const refreshNotifications = useCallback(() => { void refreshNow({ reveal: true, summary: true }) }, [refreshNow])
  const { confirmed, dataQualityAttention } = useMemo(() => ({
    confirmed: rows.filter((row) => Boolean(row.oracle_confirmed_at) || row.ords_status.startsWith('ACK')).length,
    dataQualityAttention: rows.filter((row) => {
      const identity = displayIdentity(row)
      return !identity.display_name || !identity.cnic_masked || row.clock_quality !== 'OK'
    }).length,
  }), [rows])
  const filtered = Object.entries(filters).filter(([key, value]) => key !== 'ords_statuses' && key !== 'notify_statuses' && Boolean(value)) as Array<[keyof AttendanceFilters, string]>
  const rangeLabel = range === 'today' ? 'Today (Pakistan time)' : range === 'last24' ? 'Last 24 hours' : ''
  const activeFilterCount = filtered.length + filters.ords_statuses.length + filters.notify_statuses.length + (rangeLabel ? 1 : 0)
  const filterLabels: Partial<Record<keyof AttendanceFilters, string>> = {
    device_id: 'Device', q: 'Search', cnic: 'Exact CNIC', punch: 'Punch',
    clock_quality: 'Clock', source: 'Capture', from_time: 'From', to_time: 'To',
    forced: 'Forced attendance',
    cnic_presence: 'CNIC',
    unknown_synced: 'Unknown identity',
  }
  const connectionLabel = {
    connecting: 'Connecting', live: 'Realtime connected', reconnecting: 'Reconnecting', stale: 'Cached connection',
  }[realtimeState]

  const pktClock = (value: Date) => value.toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit' })

  return (
    <div className="attendance-all-events">
      <section className="metric-grid attendance-metrics" aria-label="Loaded attendance results">
        <Metric label="Events loaded" value={rows.length.toLocaleString()} detail="In this browser view" icon="clock" />
        <Metric label="Oracle confirmed" value={confirmed.toLocaleString()} detail="Within loaded results" icon="check" />
        <Metric label="Awaiting confirmation" value={(rows.length - confirmed).toLocaleString()} detail="Within loaded results" icon="refresh" />
        <Metric label="Data-quality attention" value={dataQualityAttention.toLocaleString()} detail="Missing identity, CNIC, or clock concern" icon="alert" tone={dataQualityAttention ? 'warning' : 'neutral'} />
      </section>

      <section className="panel attendance-feed-panel">
        <header className="panel-header attendance-feed-header">
          <div><h2>Live attendance</h2><p>{live ? lastUpdatedAt ? `Newest first · updated ${pktClock(lastUpdatedAt)} PKT` : 'Newest first · connecting' : 'Paused · new punches wait until you resume'}. Punch facts never change.</p></div>
          <div className="attendance-live-actions">
            <span className={`attendance-live-state ${live ? 'is-live' : 'is-paused'}`} title={realtimeLastSyncAt ? `Realtime last synchronized ${realtimeLastSyncAt.toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })} PKT` : connectionLabel}><i /> {live ? connectionLabel : 'Updates paused'}</span>
            <button className="button secondary" type="button" onClick={toggleLive}><Icon name={live ? 'pause' : 'pulse'} /> {live ? 'Pause' : 'Resume'}</button>
            <button className="button secondary" type="button" onClick={() => void refreshNow({ reveal: true, summary: true })}><Icon name="refresh" /> {refreshing ? 'Refreshing…' : 'Refresh'}</button>
          </div>
        </header>

        <div className="attendance-primary-filters">
          <label className="search-field"><span className="sr-only">Search employee name, user ID, or UID</span><Icon name="search" /><input type="search" value={filters.q} onChange={(event) => setFilters({ ...filters, q: event.target.value })} placeholder="Search employee, user ID, or UID" /></label>
          <label><span className="sr-only">Attendance device</span><select value={filters.device_id} onChange={(event) => setFilters({ ...filters, device_id: event.target.value })}><option value="">All devices</option>{pickerDevices(devices, { keepId: filters.device_id }).map((device) => <option key={device.connector_id} value={device.connector_id}>{deviceOptionLabel(device)}</option>)}</select></label>
          <div className="segmented-control attendance-range" role="group" aria-label="Attendance range">
            {([
              ['latest', 'Latest'], ['today', 'Today'], ['last24', '24 hours'], ['custom', 'Custom'],
            ] as Array<[AttendanceRange, string]>).map(([value, label]) => (
              <button key={value} type="button" className={range === value ? 'active' : ''} aria-pressed={range === value} title={value === 'today' ? 'Today in Pakistan Standard Time' : undefined} onClick={() => setRangePreset(value)}>{label}</button>
            ))}
          </div>
          <details className="attendance-advanced" open={advancedOpen} onToggle={(event) => {
            const { open } = event.currentTarget
            setAdvancedOpen(open)
            if (!open) return
            // Keep the whole popover, including "View results", on screen.
            // The mobile bottom sheet is fixed and already fully visible.
            const body = event.currentTarget.querySelector<HTMLElement>('.attendance-advanced-body')
            if (!body || getComputedStyle(body).position === 'fixed') return
            const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
            window.requestAnimationFrame(() => body.scrollIntoView?.({ block: 'nearest', behavior: smooth ? 'smooth' : 'auto' }))
          }}>
            <summary><Icon name="list" /> Filters {activeFilterCount > 0 && <span>{activeFilterCount}</span>}</summary>
            <div className="attendance-advanced-body">
              <header><h3>Filter attendance</h3><button className="icon-button" type="button" aria-label="Close attendance filters" onClick={() => setAdvancedOpen(false)}><Icon name="x" /></button></header>
              <div className="attendance-advanced-grid">
                <label>Manual release<select value={filters.forced} onChange={event => setFilters({ ...filters, forced: event.target.value })}><option value="">All attendance</option><option value="true">Forced attendance</option></select></label>
                <label>CNIC availability<select value={filters.cnic_presence} onChange={event => setFilters({ ...filters, cnic_presence: event.target.value })}><option value="">Any CNIC</option><option value="present">CNIC present</option><option value="missing">CNIC missing</option></select></label>
                <label>Exact CNIC<input inputMode="numeric" autoComplete="off" value={filters.cnic} onChange={(event) => setFilters({ ...filters, cnic: event.target.value.replace(/\D/g, '').slice(0, 13) })} placeholder="13 digits" /></label>
                <fieldset className="attendance-status-filter"><legend>Phone notification</legend><div>{notifyFilterOptions.map((status) => <label key={status}><input type="checkbox" checked={filters.notify_statuses.includes(status)} onChange={(event) => setFilters({ ...filters, notify_statuses: event.target.checked ? [...filters.notify_statuses, status] : filters.notify_statuses.filter((item) => item !== status) })} />{notifyStatusLabels[status]}</label>)}</div></fieldset>
                <fieldset className="attendance-status-filter"><legend>Oracle delivery status</legend><div>{statusOptions.map((status) => <label key={status}><input type="checkbox" checked={filters.ords_statuses.includes(status)} onChange={(event) => setFilters({ ...filters, ords_statuses: event.target.checked ? [...filters.ords_statuses, status] : filters.ords_statuses.filter((item) => item !== status) })} />{humanizeStatus(status)}</label>)}</div>{!statusOptions.length && <small>Status choices will appear after attendance loads.</small>}</fieldset>
                <label>Punch<select value={filters.punch} onChange={(event) => setFilters({ ...filters, punch: event.target.value })}><option value="">All punches</option><option value="0">Check in</option><option value="1">Check out</option></select></label>
                <label>Clock quality<select value={filters.clock_quality} onChange={(event) => setFilters({ ...filters, clock_quality: event.target.value })}><option value="">Any quality</option><option value="OK">OK</option><option value="DRIFTED">Drifted</option><option value="UNKNOWN">Unknown</option></select></label>
                <label>Capture source<select value={filters.source} onChange={(event) => setFilters({ ...filters, source: event.target.value })}><option value="">All sources</option>{Object.entries(sourceLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
                <label>From (PKT)<input type="datetime-local" value={filters.from_time} onChange={(event) => { setRange('custom'); setFilters({ ...filters, from_time: event.target.value }) }} /></label>
                <label>To (PKT)<input type="datetime-local" value={filters.to_time} onChange={(event) => { setRange('custom'); setFilters({ ...filters, to_time: event.target.value }) }} /></label>
              </div>
              <footer><button className="button secondary" type="button" onClick={resetFilters}><Icon name="x" /> Clear all</button><button className="button primary" type="button" onClick={() => setAdvancedOpen(false)}>View results</button></footer>
            </div>
          </details>
        </div>

        {activeFilterCount > 0 && (
          <div className="active-filter-bar" aria-label="Active attendance filters">
            <span>{activeFilterCount} active</span>
            {rangeLabel && <button type="button" onClick={() => setRangePreset('latest')}>Range: {rangeLabel}<Icon name="x" /></button>}
            {filtered.map(([key, value]) => <button type="button" key={key} onClick={() => removeFilter(key)}>{filterLabels[key]}: {key === 'device_id' ? `${devices.find((device) => device.connector_id === value)?.display_name || value}${replacedBoards ? ` and ${replacedBoards} replaced board${replacedBoards === 1 ? '' : 's'}` : ''}` : key === 'source' ? captureLabel(value) : key === 'punch' ? punchLabel(value) : key === 'cnic_presence' ? value === 'missing' ? 'Missing' : 'Present' : key === 'unknown_synced' ? 'CNIC on synced user' : key === 'cnic' ? formatCnic(value) : value}<Icon name="x" /></button>)}
            {filters.ords_statuses.map((status) => <button type="button" key={status} onClick={() => setFilters({ ...filters, ords_statuses: filters.ords_statuses.filter((item) => item !== status) })}>Oracle: {humanizeStatus(status)}<Icon name="x" /></button>)}
            {filters.notify_statuses.map((status) => <button type="button" key={`notify-${status}`} onClick={() => setFilters({ ...filters, notify_statuses: filters.notify_statuses.filter((item) => item !== status) })}>Phone: {notifyStatusLabels[status]}<Icon name="x" /></button>)}
            <button className="text-button" type="button" onClick={resetFilters}>Clear all</button>
          </div>
        )}

        {notifySummary && <CheckinNotifySummary summary={notifySummary} toast={toast} onChanged={refreshNotifications} />}
        {(error || validationError) && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{validationError || error}</span><button className="button secondary" type="button" onClick={replaceFeed}>Retry</button></div>}
        <UnknownSyncedRelease active={Boolean(filters.unknown_synced)} onToggle={() => { setSelected(new Map()); setFilters((current) => ({ ...current, unknown_synced: current.unknown_synced ? '' : 'true' })) }} selectedIds={[...selected.keys()]} clearSelection={() => setSelected(new Map())} refresh={refreshDirectProgress} toast={toast} />
        <DirectOrdsSend selected={[...selected.values()]} single={singleSend} clearSelection={() => setSelected(new Map())} refresh={refreshDirectProgress} openRequest={singleSendRequest} selectControl={<label className="attendance-select-all"><input type="checkbox" checked={selectableRows.length > 0 && selectableRows.every((row) => selected.has(row.id))} disabled={!selectableRows.length || selected.size >= 500 && !selectableRows.every((row) => selected.has(row.id))} onChange={(event) => setSelected((current) => { const next = new Map(current); selectableRows.forEach((row) => { if (event.target.checked && next.size < 500) next.set(row.id, row); else if (!event.target.checked) next.delete(row.id) }); return next })} /> Select loaded punches</label>} />
        <div className="sr-only" aria-live="polite">{announcement}</div>
        <div ref={topSentinel} className="attendance-top-sentinel" aria-hidden="true" />
        {pendingRows.length > 0 && <button className="attendance-new-events" type="button" onClick={revealPending}><Icon name="pulse" /> {pendingCursor != null ? `More than ${pendingRows.length.toLocaleString()} new events` : `${pendingRows.length.toLocaleString()} new event${pendingRows.length === 1 ? '' : 's'}`} · Show newest</button>}

        <div className="attendance-event-list" aria-busy={loading || refreshing} aria-label="Live attendance events">
          <div className="attendance-event-head" aria-hidden="true"><span /><span>Employee</span><span>Event</span><span>Terminal</span><span>Capture</span><span>Oracle delivery</span><span /></div>
          {loading && !rows.length && <AttendanceSkeleton />}
          {rows.map((row) => {
            const terminal = row.device_serial ? deviceBySerial.get(row.device_serial) : undefined
            const identity = displayIdentity(row)
            const rowAttention = !identity.display_name || !identity.cnic_masked || row.clock_quality !== 'OK' || statusPattern(row.ords_status) === 'blocked' || row.release_state === 'LOCKED'
            return (
              <article className={`attendance-event ${rowAttention ? 'attendance-event-attention' : ''}`} key={row.event_uid} aria-label={`${identity.display_name || 'Unknown identity'}, ${punchLabel(row.punch)}, ${dateTime(row.device_event_time)}`}>
                <label className="attendance-row-select"><input type="checkbox" aria-label={`Select punch for user ${row.user_id} at ${dateTime(row.device_event_time)}`} checked={selected.has(row.id)} disabled={!canSelect(row) || selected.size >= 500 && !selected.has(row.id)} onChange={() => toggleSelection(row)} /></label>
                <div className="attendance-event-cell attendance-person" data-label="Employee"><span className="avatar">{(identity.display_name || '?').slice(0, 2).toUpperCase()}</span><span><strong>{identity.display_name || 'Unknown identity'}</strong><small>{identity.cnic_masked || (row.direct_ords_identity?.cnic_source === 'SYNCED_USER' ? syncedUserCnicLine(row) : `User ${row.user_id} · CNIC not linked to punch`)}</small></span></div>
                <div className="attendance-event-cell" data-label="Event"><strong>{punchLabel(row.punch)}</strong><small>{dateTime(row.device_event_time)}<span className="attendance-received"> · received {relativeTime(row.received_at)}</span></small></div>
                <div className="attendance-event-cell" data-label="Terminal">
                  <strong>{terminal?.display_name || row.device_serial || (row.source_connector ? `Source connector: ${row.source_connector.display_name}` : 'Source connector unavailable')}</strong>
                  {!row.device_serial && row.source_connector && <small>Current connector zone: {row.source_connector.zone_name || row.source_connector.zone_id}</small>}
                  <small className={row.device_serial ? undefined : 'attention-copy'} title={!row.device_serial ? row.terminal_provenance?.explanation : undefined}>{!row.device_serial ? 'Terminal provenance unavailable' : terminal ? row.device_serial : row.terminal_provenance?.explanation || 'Terminal provenance requires review'}</small>
                </div>
                <div className="attendance-event-cell attendance-status-stack" data-label="Capture"><StatusBadge state={captureLabel(row.source)} /><small title={row.clock_quality === 'UNKNOWN' ? 'No contemporaneous terminal clock sample exists for this punch. A current sample cannot verify historical clock accuracy.' : undefined} className={row.clock_quality === 'OK' ? '' : 'attention-copy'}>{row.clock_quality === 'OK' ? 'Clock verified' : `Clock ${row.clock_quality.toLowerCase()}`}</small></div>
                <div className="attendance-event-cell attendance-status-stack" data-label="Oracle delivery">
                  <StatusBadge state={row.force_release?.needs_attention ? 'Needs attention' : row.force_release && ['PENDING', 'IN_FLIGHT', 'FAILED_RETRYABLE'].includes(row.ords_status) ? 'Waiting for Oracle' : row.ords_status} />
                  {(row.cnic_not_linked ?? (!identity.cnic_masked && !row.direct_ords_identity?.cnic_source)) && <StatusBadge state="CNIC_NOT_LINKED" />}
                  {row.force_release && <ForcedPill evidence={row.force_release} />}
                  <CheckinNotifyPill row={row} toast={toast} onChanged={refreshNotifications} />
                  {row.release_state && row.release_state !== 'NOT_APPLICABLE' && <StatusBadge state={row.release_state_label || row.release_state} />}
                  <small>{row.release_state === 'RELEASED' && row.effective_identity_downstream_confirmed_at ? `Oracle and downstream verified ${relativeTime(row.effective_identity_downstream_confirmed_at)}` : row.oracle_confirmed_at ? `${row.release_state && row.release_state !== 'NOT_APPLICABLE' ? 'Original disposition confirmed' : 'Confirmed'} ${relativeTime(row.oracle_confirmed_at)}` : row.release_lock_reason ? explainReleaseLock(row.release_lock_reason) : 'Confirmation pending'}</small>
                  {row.release_state === 'ELIGIBLE' && row.release_target_user_key && row.release_connector_id && <button className="text-button" type="button" onClick={() => onReviewEmployee(row)}>Review employee</button>}
                  {canSelect(row) && <button className="text-button" type="button" onClick={() => { setSingleSend(row); setSingleSendRequest((value) => value + 1) }}>Send to ORDS</button>}
                  {row.direct_ords_identity?.exclusion === 'INVALID_EVENT_UID' && !row.oracle_confirmed_at && <small className="attention-copy">Older punch ID needs repair before Oracle can accept it.</small>}
                  {(row.direct_ords_identity?.exclusion === 'CLOCK_INVALID' || row.direct_ords_identity?.exclusion === 'TIME_IMPOSSIBLE') && !row.oracle_confirmed_at && <small className="attention-copy">Invalid punch time; it is never sent to Oracle.</small>}
                  {row.direct_ords_identity?.punch_time_cnic === 'DIFFERS' && !row.oracle_confirmed_at && <small className="attention-copy">CNIC changed since this punch; sending asks which CNIC to use.</small>}
                  {row.direct_ords_identity?.exclusion === 'CNIC_CONFLICT' && !row.oracle_confirmed_at && <small className="attention-copy">Another CNIC or person held this user ID at or near punch time; it cannot be sent by hand.</small>}
                  {row.direct_ords_identity?.exclusion === 'IDENTITY_CONFLICT_UNRESOLVED' && !row.oracle_confirmed_at && <small className="attention-copy">Duplicate CNIC not resolved; resolve it in ADD Users before sending.</small>}
                  {row.direct_ords_identity?.punch_time_cnic === 'CHANGED_NEAR_PUNCH' && !row.oracle_confirmed_at && <small className="attention-copy">CNIC changed near this punch; sending asks which CNIC to use.</small>}
                </div>
                <details className="attendance-event-details"><summary aria-label={`View event details for ${identity.display_name || `user ${row.user_id}`}`} title="Event details"><Icon name="chevron" /><span>Details</span></summary><div><span><small>Terminal IDs</small><strong>UID {row.uid || '—'} · User {row.user_id}</strong></span><span><small>Captured / received</small><strong>{dateTime(row.captured_at)} / {dateTime(row.received_at)}</strong></span><span><small>Clock evidence</small><strong>{row.clock_drift_seconds == null ? humanizeStatus(row.clock_quality) : `${Math.round(row.clock_drift_seconds)}s drift · ${humanizeStatus(row.clock_quality)}`}</strong></span><span><small>Event UID</small><code>{row.event_uid}</code></span><span><small>Original Oracle disposition</small><strong>{humanizeStatus(row.ords_status)}</strong></span><span><small>Effective release state</small><strong>{row.release_state_label || 'Not released'}{row.latest_release_job_id ? ` · job ${row.latest_release_job_id}` : ''}</strong></span></div></details>
              </article>
            )
          })}
          {!loading && !rows.length && !error && !validationError && <div className="empty-state"><Icon name={activeFilterCount ? 'search' : 'clock'} /><h3>{activeFilterCount ? 'No attendance matches these filters' : 'No attendance events yet'}</h3><p>{activeFilterCount ? 'Remove filters or choose a wider PKT range.' : 'Live events will appear here without changing terminal history.'}</p>{activeFilterCount > 0 && <button className="button secondary" type="button" onClick={resetFilters}>Clear filters</button>}</div>}
        </div>
        <div className="load-more attendance-pagination"><label>Rows per load<select value={pageSize} onChange={(event) => setPageSize(Number(event.target.value))}><option value="25">25</option><option value="50">50</option><option value="100">100</option><option value="250">250</option><option value="500">500</option></select></label>{nextCursor != null && !loading && <button className="button secondary" type="button" disabled={loadingMore} onClick={() => void loadOlder()}>{loadingMore ? 'Loading older events…' : 'Load older events'}</button>}<small>{rows.length.toLocaleString()} events loaded in this browser</small></div>
      </section>
    </div>
  )
}

const explainReleaseLock = (code: string) =>
  ({
    TARGET_CNIC_MISSING: 'Add a valid CNIC before release',
    TARGET_NOT_ACTIVE: 'Employee is not active',
    TARGET_SNAPSHOT_UNSTABLE: 'Terminal employee snapshot is unstable',
    IDENTITY_SNAPSHOT_UNSTABLE: 'Terminal employee snapshot is unstable',
    TARGET_DUPLICATE_CNIC_UNRESOLVED: 'Duplicate CNIC conflict must be resolved',
    CLOCK_NOT_OK: 'Invalid terminal time remains locked',
    QUARANTINED_INVALID_DEVICE_TIME: 'Invalid terminal time remains locked',
    QUARANTINED_INVALID_EVENT_UID: 'Invalid event UID remains locked',
    QUARANTINED_ORDS_REJECTED: 'Oracle-rejected punch remains locked',
    SOURCE_RECERTIFICATION_REQUIRED: 'Fresh terminal source certificate required',
    TERMINAL_RELEASE_IN_PROGRESS: 'Another release is active on this terminal',
  } as Record<string, string>)[code] || code.replaceAll('_', ' ').toLowerCase()

export function AttendanceView({
  devices,
  revision,
  realtimeState,
  realtimeLastSyncAt,
  toast,
}: {
  devices: Device[]
  revision: number
  realtimeState: RealtimeState
  realtimeLastSyncAt: Date | null
  toast?: { notice: (message: string) => void; error: (message: string) => void }
}) {
  const initial = useMemo(() => new URLSearchParams(window.location.search), [])
  const initialMode = initial.get('view')
  const [mode, setMode] = useState<AttendanceViewMode>(
    initialMode === 'needs-review' || initialMode === 'release-history'
      ? initialMode
      : 'all-events',
  )
  const [reviewConnectorId, setReviewConnectorId] = useState(initial.get('device_id'))
  const [releaseJobId, setReleaseJobId] = useState(initial.get('release_job'))
  const safeToast = useMemo(
    () => toast || { notice: () => undefined, error: () => undefined },
    [toast],
  )
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const tabs = [
    { id: 'all-events', label: 'All events', icon: 'pulse' },
    { id: 'needs-review', label: 'Needs review', icon: 'shield' },
    { id: 'release-history', label: 'Release history', icon: 'list' },
  ] as const

  const navigateMode = useCallback((
    next: AttendanceViewMode,
    values?: { connectorId?: string | null; userKey?: string | null; jobId?: string | null },
  ) => {
    const params = new URLSearchParams(window.location.search)
    params.set('view', next)
    params.delete('device_id')
    params.delete('user_key')
    params.delete('release_job')
    if (values?.connectorId) params.set('device_id', values.connectorId)
    if (values?.userKey) params.set('user_key', values.userKey)
    if (values?.jobId) params.set('release_job', values.jobId)
    window.history.pushState(null, '', `${window.location.pathname}?${params}`)
    setReviewConnectorId(values?.connectorId || null)
    setReleaseJobId(values?.jobId || null)
    setMode(next)
  }, [])

  useEffect(() => {
    const synchronizeFromLocation = () => {
      const params = new URLSearchParams(window.location.search)
      const requested = params.get('view')
      const next: AttendanceViewMode =
        requested === 'needs-review' || requested === 'release-history'
          ? requested
          : 'all-events'
      setReviewConnectorId(params.get('device_id'))
      setReleaseJobId(params.get('release_job'))
      setMode(next)
    }
    window.addEventListener('popstate', synchronizeFromLocation)
    return () => window.removeEventListener('popstate', synchronizeFromLocation)
  }, [])

  const moveTab = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft')
      next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    navigateMode(tabs[next].id)
    tabRefs.current[next]?.focus()
  }

  const reviewEmployee = (row: AttendanceEvent) => {
    navigateMode('needs-review', {
      connectorId: row.release_connector_id,
      userKey: row.release_target_user_key,
    })
  }

  const descriptions: Record<AttendanceViewMode, string> = {
    'all-events': 'Every punch from every terminal, newest first, with its Oracle delivery outcome.',
    'needs-review': 'Release verified punches held for identity, and review records that need more evidence.',
    'release-history': 'Approvals, Oracle receipts, retries, downstream proof, and every per-punch outcome.',
  }

  return (
    <div className="attendance-workspace">
      <PageHeader title="Attendance" description={descriptions[mode]} />
      <nav className="section-tabs attendance-view-tabs" role="tablist" aria-label="Attendance views">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(node) => { tabRefs.current[index] = node }}
            type="button"
            role="tab"
            id={`attendance-${tab.id}-tab`}
            aria-controls={`attendance-${tab.id}-panel`}
            aria-selected={mode === tab.id}
            className={mode === tab.id ? 'active' : ''}
            tabIndex={mode === tab.id ? 0 : -1}
            onKeyDown={(event) => moveTab(event, index)}
            onClick={() => navigateMode(tab.id)}
          >
            <Icon name={tab.icon} /> {tab.label}
          </button>
        ))}
      </nav>
      <div
        id={`attendance-${mode}-panel`}
        role="tabpanel"
        aria-labelledby={`attendance-${mode}-tab`}
      >
        {mode === 'all-events' && <AllAttendanceEvents devices={devices} revision={revision} realtimeState={realtimeState} realtimeLastSyncAt={realtimeLastSyncAt} onReviewEmployee={reviewEmployee} toast={safeToast} />}
        {mode === 'needs-review' && <ManualForceRelease devices={devices} toast={safeToast} initialConnectorId={reviewConnectorId} />}
        {mode === 'needs-review' && <IdentityBacklogRelease devices={devices} toast={safeToast} />}
        {mode === 'release-history' && <AttendanceReleaseHistory devices={devices} revision={revision} toast={safeToast} initialJobId={releaseJobId} />}
        {mode === 'release-history' && <SafeAttendanceRepair devices={devices} toast={safeToast} />}
      </div>
    </div>
  )
}
