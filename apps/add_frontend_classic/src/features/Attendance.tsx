import { ManualForceRelease } from './ManualForceRelease'
import { SafeAttendanceRepair } from './SafeAttendanceRepair'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import './Attendance.css'
import { api } from '../api'
import { PageHeader, statusPattern } from '../App'
import { Icon } from '../Icon'
import { pickerDevices } from '../lib/devicePickers'
import { useThrottledRunner } from '../lib/throttle'
import type { RealtimeState } from '../realtime'
import type { AttendanceEvent, CheckinNotificationOverview, CheckinNotificationStatus, Device } from '../types'
import { AttendanceList } from './attendance/AttendanceList'
import { AttendanceRow } from './attendance/AttendanceRow'
import { FilterBar, type FilterUpdate } from './attendance/FilterBar'
import { FilterChips, noCount, punchCount, type MatchCount } from './attendance/FilterChips'
import {
  attendanceConnectorIds, attendanceTimeBounds, buildAttendanceQuery, emptyFilters, expandConnectorIds, filterChips,
  filterNotes, filtersFromSearch, filtersQueryKey, pktDay, sameAddress, writeFiltersToSearch,
  type AttendanceFilters, type FilterChip,
} from './attendance/filters'
import { canSelectRow, isConfirmed, rowPerson } from './attendance/rowModel'
import { AttendanceReleaseHistory } from './AttendanceRelease'
import { CheckinNotifySummary, notifyStatusLabels } from './CheckinNotification'
import { DirectOrdsSend } from './DirectOrdsSend'
import type { HoldListTarget } from './holdReasons'
import { IdentityBacklogRelease } from './IdentityBacklogRelease'
import { UnknownSyncedRelease } from './UnknownSyncedRelease'

// The time and machine rules live with the filter model; they stay importable
// from here, where the rest of the app and its tests have always found them.
export { attendanceConnectorIds, attendanceTimeBounds, pktDay }

type AttendanceViewMode = 'all-events' | 'needs-review' | 'release-history'
type AttendanceResponse = {
  rows: AttendanceEvent[]
  next_cursor: number | null
  status_options?: string[]
  // Only the first page carries the phone notification summary.
  checkin_notifications?: CheckinNotificationOverview | null
}
type Toast = { notice: (message: string) => void; error: (message: string) => void }

/** Realtime events arrive in bursts; the live list reads at most once per this interval. */
export const LIVE_REFRESH_MS = 2500
/** The phone-notification summary is a heavier query; live refreshes repeat it at most this often. */
const NOTIFY_SUMMARY_REFRESH_MS = 60_000
/** The number of matching punches is counted again at most this often while punches keep arriving. */
const COUNT_REFRESH_MS = 20_000
/** A page left open keeps at most this many punches; older ones stay one "Load older events" away. */
export const LIVE_ROW_CAP = 1000
/** "Select all matching" reaches at most this many punches; the server sends no more ids than this. */
export const SELECTION_LIMIT = 5000

const mergeByEventUid = (...lists: AttendanceEvent[][]) => {
  const rows = new Map<string, AttendanceEvent>()
  lists.flat().forEach((row) => {
    if (!rows.has(row.event_uid)) rows.set(row.event_uid, row)
  })
  return [...rows.values()]
}

/**
 * The punch to keep after a refresh: the fresh one when anything changed,
 * else the one already shown, so an unchanged row is not rendered again.
 */
const freshest = (shown: AttendanceEvent, fresh: AttendanceEvent | undefined) =>
  fresh && JSON.stringify(fresh) !== JSON.stringify(shown) ? fresh : shown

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

const reducedMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)

type SelectAll = { status: 'idle' | 'loading' | 'done' | 'failed'; total: number; truncated: boolean; message: string }
const selectAllIdle: SelectAll = { status: 'idle', total: 0, truncated: false, message: '' }

function AllAttendanceEvents({
  devices,
  revision,
  realtimeState,
  realtimeLastSyncAt,
  onReviewMachine,
  toast,
  memory,
}: {
  devices: Device[]
  revision: number
  realtimeState: RealtimeState
  realtimeLastSyncAt: Date | null
  onReviewMachine: (row: AttendanceEvent) => void
  toast: Toast
  /** The filters as they were when this tab was last open, the CNIC included (it is never in the address). */
  memory: RefObject<AttendanceFilters | null>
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
  // The filters come from the page address. What the address cannot hold (the
  // CNIC, a person's name) comes back from this visit's memory when it still fits.
  const [filters, setFilters] = useState<AttendanceFilters>(() => {
    const fromAddress = filtersFromSearch(window.location.search)
    return memory.current && sameAddress(memory.current, fromAddress) ? memory.current : fromAddress
  })
  const [resetKey, setResetKey] = useState(0)
  const [pageSize, setPageSize] = useState(100)
  const pageSizeRef = useRef(pageSize)
  // Every ticked punch by id: the loaded ones and, after "Select all matching", the ones beyond them.
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [selectAll, setSelectAll] = useState<SelectAll>(selectAllIdle)
  const [singleSend, setSingleSend] = useState<AttendanceEvent | null>(null)
  const [singleSendRequest, setSingleSendRequest] = useState(0)
  const [statusOptions, setStatusOptions] = useState<string[]>([])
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
  const [error, setError] = useState('')
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null)
  const [announcement, setAnnouncement] = useState('Live attendance is starting.')
  const [match, setMatch] = useState<MatchCount>(noCount)
  // Moves once a minute so "received 3 minutes ago" stays true on rows nothing else changes.
  const [minute, setMinute] = useState(0)
  // One query owns the list. Every new query bumps the generation; a response
  // from an older generation is never applied.
  const generation = useRef(0)
  const firstPageLoading = useRef(true)
  const firstPageRequest = useRef<AbortController | null>(null)
  const refreshRequest = useRef<AbortController | null>(null)
  const pageRequest = useRef<AbortController | null>(null)
  const countRequest = useRef<AbortController | null>(null)
  const idsRequest = useRef<AbortController | null>(null)
  // A live event that arrived while a first page was loading: read once more after it lands.
  const refreshAfterFirstPage = useRef(false)
  const lastSummaryAt = useRef(0)
  const lastCountAt = useRef(0)
  const revealNext = useRef(false)
  const summaryNext = useRef(false)
  const topSentinel = useRef<HTMLDivElement>(null)
  const filterTop = useRef<HTMLDivElement>(null)
  const initialRevision = useRef(revision)
  const rowCap = Math.max(LIVE_ROW_CAP, pageSize * 2)

  // Every answer repeats the same status list. Keeping the one already held
  // spares the filter bar a re-render with each live refresh.
  const keepStatusOptions = (next: string[]) => setStatusOptions((current) => (
    current.length === next.length && current.every((status, index) => status === next[index]) ? current : next
  ))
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

  const connectorIds = useMemo(() => expandConnectorIds(devices, filters.device_ids), [devices, filters.device_ids])
  const connectorKey = connectorIds.join('|')
  // Everything that decides which punches belong in the list. "24 hours" moves
  // with time but is the same query; "Today" becomes a new query at PKT midnight.
  // The page size is not part of it: more rows per load is the same list.
  const queryKey = JSON.stringify([filtersQueryKey(filters), filters.range === 'today' ? today : '', connectorKey])

  /** The filter part of every request for the current query: list, count and ids ask for the same punches. */
  const queryParams = useCallback(
    () => buildAttendanceQuery(filters, { connectorIds: connectorKey ? connectorKey.split('|') : [] }),
    [connectorKey, filters],
  )
  const queryParamsRef = useRef(queryParams)
  queryParamsRef.current = queryParams
  const requestPath = (cursor?: number, summary = true, limit = pageSizeRef.current) => {
    const params = queryParamsRef.current()
    if (cursor) params.set('cursor', String(cursor))
    params.set('limit', String(limit))
    if (!summary && !cursor) params.set('notify_summary', 'false')
    return `/api/v1/attendance?${params.toString()}`
  }

  const chips = useMemo(() => filterChips(filters, {
    deviceName: (id) => devices.find((device) => device.connector_id === id)?.display_name,
    replacedBoards: (id) => Math.max(0, attendanceConnectorIds(devices, id).length - 1),
    notifyLabel: (status: CheckinNotificationStatus) => notifyStatusLabels[status],
  }), [devices, filters])
  const notes = useMemo(() => filterNotes(filters), [filters])
  const filtered = chips.length > 0
  const filteredRef = useRef(filtered)
  filteredRef.current = filtered

  /**
   * Counts the punches that match the filters. Without a filter the answer
   * would only ever be "more than ADD counts", so it is not asked for.
   */
  const loadCount = (owner: number, fresh: boolean) => {
    countRequest.current?.abort()
    countRequest.current = null
    if (!filteredRef.current) { setMatch(noCount); return }
    const controller = new AbortController()
    countRequest.current = controller
    lastCountAt.current = Date.now()
    if (fresh) setMatch({ status: 'loading', count: null, capped: false })
    api<{ count?: number | null; capped?: boolean }>(`/api/v1/attendance/count?${queryParamsRef.current().toString()}`, { signal: controller.signal })
      .then((value) => {
        if (owner !== generation.current || controller.signal.aborted) return
        if (typeof value?.count === 'number') setMatch({ status: 'ready', count: value.count, capped: Boolean(value.capped) })
        else if (value?.capped === true) setMatch({ status: 'ready', count: null, capped: true })
        else setMatch({ status: 'unavailable', count: null, capped: false })
      })
      .catch(() => {
        // An older server has no count: the list works without it.
        if (owner === generation.current && !controller.signal.aborted) setMatch({ status: 'unavailable', count: null, capped: false })
      })
  }

  /** Starts a new query: older responses are dropped and live merges wait for its first page. */
  const beginQuery = () => {
    generation.current += 1
    firstPageRequest.current?.abort()
    refreshRequest.current?.abort()
    pageRequest.current?.abort()
    idsRequest.current?.abort()
    firstPageLoading.current = true
    refreshAfterFirstPage.current = false
    // Punches queued for the old query are not this query's news.
    commitPending([], null)
    setLoading(true)
    setLoadingMore(false)
    return generation.current
  }

  const loadFirstPage = async (owner: number) => {
    if (owner !== generation.current) return
    const controller = new AbortController()
    firstPageRequest.current = controller
    setError('')
    try {
      // The rows of the previous query stay on screen until this answer arrives.
      const response = await api<AttendanceResponse>(requestPath(), { signal: controller.signal })
      if (owner !== generation.current) return
      lastSummaryAt.current = Date.now()
      commitRows(response.rows)
      commitNextCursor(response.next_cursor ?? null)
      commitPending([], null)
      if (response.status_options) keepStatusOptions(response.status_options)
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
      // The rows on screen answer the previous query. With no answer for this
      // one they would be wrong, so none are shown beside the error.
      commitRows([])
      commitNextCursor(null)
      commitPending([], null)
      setError(reason instanceof Error ? reason.message : 'Attendance could not be loaded.')
    } finally {
      if (owner === generation.current) {
        firstPageLoading.current = false
        setLoading(false)
      }
    }
  }

  const replaceFeed = () => {
    const owner = beginQuery()
    loadCount(owner, true)
    void loadFirstPage(owner)
  }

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
    if (filters.range === 'today' && pktDay(new Date()) !== today) {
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
      const response = await api<AttendanceResponse>(requestPath(undefined, summary), { signal: controller.signal })
      if (owner !== generation.current || controller.signal.aborted) return
      setError('')
      if (summary) lastSummaryAt.current = Date.now()
      if (response.status_options) keepStatusOptions(response.status_options)
      if (response.checkin_notifications) setNotifySummary(response.checkin_notifications)
      const added = mergeRefresh(response, reveal || topVisibleRef.current)
      setLastUpdatedAt(new Date())
      // New punches changed how many match; an explicit refresh always counts again.
      if (wantSummary || (added && Date.now() - lastCountAt.current >= COUNT_REFRESH_MS)) loadCount(owner, false)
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

  /** Merges a newest page into the list. Answers whether it brought punches the list did not know. */
  const mergeRefresh = (response: AttendanceResponse, showNow: boolean) => {
    const current = rowsRef.current
    const queued = pendingRef.current
    const known = new Set([...current, ...queued].map((row) => row.event_uid))
    const unseen = response.rows.filter((row) => !known.has(row.event_uid))
    const newestById = new Map(response.rows.map((row) => [row.event_uid, row]))
    const refreshedCurrent = current.map((row) => freshest(row, newestById.get(row.event_uid)))
    const refreshedQueued = queued.map((row) => freshest(row, newestById.get(row.event_uid)))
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
      return true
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
    return unseen.length > 0
  }

  const refreshRunner = useThrottledRunner(refreshTask, LIVE_REFRESH_MS)
  /** An explicit refresh: runs now (or right after the one in flight). */
  const refreshNow = useCallback((options: { reveal?: boolean; summary?: boolean } = {}) => {
    if (options.reveal) revealNext.current = true
    if (options.summary) summaryNext.current = true
    return refreshRunner.runNow()
  }, [refreshRunner])

  const loadOlder = async (limit = pageSizeRef.current) => {
    const cursor = nextCursorRef.current
    if (!cursor || firstPageLoading.current) return
    pageRequest.current?.abort()
    const owner = generation.current
    const controller = new AbortController()
    pageRequest.current = controller
    setLoadingMore(true)
    setError('')
    try {
      const response = await api<AttendanceResponse>(requestPath(cursor, true, limit), { signal: controller.signal })
      if (owner !== generation.current || pageRequest.current !== controller || nextCursorRef.current !== cursor) return
      pageRequest.current = null
      setLoadingMore(false)
      commitRows(mergeByEventUid(rowsRef.current, response.rows))
      commitNextCursor(response.next_cursor ?? null)
      if (response.status_options) keepStatusOptions(response.status_options)
      setAnnouncement(`${response.rows.length} older attendance events loaded.`)
    } catch (reason) {
      if (owner !== generation.current || (reason instanceof DOMException && reason.name === 'AbortError')) return
      setError(reason instanceof Error ? reason.message : 'Older attendance could not be loaded.')
    } finally {
      if (pageRequest.current === controller) setLoadingMore(false)
    }
  }

  /**
   * More rows per load is the same list: nothing is reloaded and the
   * selection stays. A larger size fills the list up to it at once, from
   * where the list ends; every later read uses the new size.
   */
  const changePageSize = (next: number) => {
    const larger = next > pageSizeRef.current
    pageSizeRef.current = next
    setPageSize(next)
    const missing = next - rowsRef.current.length
    if (larger && missing > 0 && nextCursorRef.current != null) void loadOlder(missing)
  }

  // A new query always loads, live or paused, and at once: typed text has
  // already waited in its own box. Selected punches belong to the old query,
  // so the selection is cleared rather than sent unseen.
  useEffect(() => {
    const owner = beginQuery()
    setSelected(new Set())
    setSelectAll(selectAllIdle)
    // The count goes first, so the list read is the newest request of the two.
    loadCount(owner, true)
    void loadFirstPage(owner)
    // beginQuery and loadFirstPage read refs; the query key is the only trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey])

  useEffect(() => () => {
    generation.current += 1
    firstPageRequest.current?.abort()
    refreshRequest.current?.abort()
    pageRequest.current?.abort()
    countRequest.current?.abort()
    idsRequest.current?.abort()
  }, [])

  // The filters live in the page address, so Reload, Back and a link keep
  // them. replaceState: choosing filters does not fill the Back history. The
  // page's own parameters (view, direct_run and the rest) are left as they are.
  useEffect(() => {
    memory.current = filters
    const search = writeFiltersToSearch(filters, window.location.search).toString()
    const next = `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(window.history.state, '', next)
    }
  }, [filters, memory])
  useEffect(() => {
    const restore = () => setFilters((current) => {
      const fromAddress = filtersFromSearch(window.location.search)
      return sameAddress(current, fromAddress) ? current : fromAddress
    })
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])

  useEffect(() => {
    if (revision === initialRevision.current) return
    initialRevision.current = revision
    if (liveRef.current) refreshRunner.schedule()
  }, [refreshRunner, revision])

  useEffect(() => {
    if (filters.range !== 'today') return
    // "Today" is the Pakistan day at this moment, not the day the page was opened.
    setToday(pktDay(new Date()))
    const timer = window.setInterval(() => setToday(pktDay(new Date())), 30_000)
    return () => window.clearInterval(timer)
  }, [filters.range])

  useEffect(() => {
    const timer = window.setInterval(() => setMinute((value) => value + 1), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!topSentinel.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setTopVisible(entry.isIntersecting), { threshold: 0.7 })
    observer.observe(topSentinel.current)
    return () => observer.disconnect()
  }, [])

  const updateFilters = useCallback((update: FilterUpdate) => setFilters(update), [])
  const clearFilters = useCallback(() => {
    setFilters(emptyFilters)
    setResetKey((value) => value + 1)
  }, [])
  const removeChip = useCallback((chip: FilterChip) => setFilters((current) => chip.remove(current)), [])
  // To the filter bar, not the first row: the chip that says what is listed must be in view too.
  const scrollToList = () => filterTop.current?.scrollIntoView?.({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' })

  /** A button in the release panel: list exactly those punches, with nothing else narrowing the list. */
  const showPunches = useCallback((target: HoldListTarget) => {
    setFilters({
      ...emptyFilters,
      hold_review: Boolean(target.review),
      hold: target.review ? [] : [target.skip || 'any'],
    })
    setResetKey((value) => value + 1)
    scrollToList()
  }, [])
  const heldSynced = filters.identity.includes('held_synced')
  const toggleHeldSynced = useCallback(() => setFilters((current) => ({
    ...current,
    identity: current.identity.includes('held_synced')
      ? current.identity.filter((choice) => choice !== 'held_synced')
      : [...current.identity, 'held_synced'],
  })), [])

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

  // The machine that holds a serial today names its punches. A board in
  // service wins over a spare that once read the same terminal.
  const terminals = useMemo(() => {
    const bySerial = new Map<string, Device>()
    devices.forEach((device) => {
      const serial = device.zkt?.serial
      if (!serial) return
      const known = bySerial.get(serial)
      if (!known || (known.is_spare && !device.is_spare)) bySerial.set(serial, device)
    })
    return bySerial
  }, [devices])
  const machines = useMemo(
    () => pickerDevices(devices).map(({ connector_id, display_name, zone_name }) => ({ connector_id, display_name, zone_name })),
    [devices],
  )

  const selectableRows = useMemo(() => rows.filter(canSelectRow), [rows])
  const selectedRows = useMemo(() => rows.filter((row) => selected.has(row.id)), [rows, selected])
  const selectedIds = useMemo(() => [...selected], [selected])
  const clearSelection = useCallback(() => {
    idsRequest.current?.abort()
    setSelected(new Set())
    setSelectAll(selectAllIdle)
  }, [])
  const toggleSelection = useCallback((row: AttendanceEvent) => {
    // While a new query loads, the rows on screen are the old query's.
    if (firstPageLoading.current) return
    // Changed by hand, the selection is no longer "every matching punch".
    setSelectAll((current) => (current.status === 'done' ? selectAllIdle : current))
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(row.id)) next.delete(row.id)
      else if (next.size < SELECTION_LIMIT) next.add(row.id)
      return next
    })
  }, [])
  const allOnScreen = selectableRows.length > 0 && selectableRows.every((row) => selected.has(row.id))
  const someOnScreen = !allOnScreen && selectableRows.some((row) => selected.has(row.id))
  const toggleOnScreen = (on: boolean) => {
    setSelectAll((current) => (current.status === 'done' ? selectAllIdle : current))
    setSelected((current) => {
      const next = new Set(current)
      selectableRows.forEach((row) => {
        if (!on) next.delete(row.id)
        else if (next.size < SELECTION_LIMIT) next.add(row.id)
      })
      return next
    })
  }
  /** Ticks every matching punch Oracle has not confirmed, loaded or not; the send dialog works through them in parts. */
  const selectAllMatching = async () => {
    idsRequest.current?.abort()
    const owner = generation.current
    const controller = new AbortController()
    idsRequest.current = controller
    setSelectAll({ ...selectAllIdle, status: 'loading' })
    try {
      const answer = await api<{ event_ids?: number[]; truncated?: boolean }>(`/api/v1/attendance/ids?${queryParamsRef.current().toString()}`, { signal: controller.signal })
      if (owner !== generation.current || controller.signal.aborted) return
      const ids = (Array.isArray(answer?.event_ids) ? answer.event_ids : []).filter((id) => typeof id === 'number').slice(0, SELECTION_LIMIT)
      setSelected(new Set(ids))
      setSelectAll({ status: 'done', total: ids.length, truncated: Boolean(answer?.truncated), message: '' })
    } catch (reason) {
      if (owner !== generation.current || controller.signal.aborted) return
      setSelectAll({ ...selectAllIdle, status: 'failed', message: reason instanceof Error ? reason.message : 'ADD could not list the matching punches.' })
    }
  }
  const sendOne = useCallback((row: AttendanceEvent) => {
    setSingleSend(row)
    setSingleSendRequest((value) => value + 1)
  }, [])
  const refreshDirectProgress = useCallback(() => { void refreshNow({ reveal: true }) }, [refreshNow])
  const refreshNotifications = useCallback(() => { void refreshNow({ reveal: true, summary: true }) }, [refreshNow])

  const loaded = useMemo(() => {
    let confirmed = 0
    let held = 0
    let attention = 0
    rows.forEach((row) => {
      const person = rowPerson(row)
      if (isConfirmed(row)) confirmed += 1
      else if (statusPattern(row.ords_status) === 'blocked') held += 1
      if (!person.name || !person.cnic || row.clock_quality !== 'OK') attention += 1
    })
    return { confirmed, held, waiting: rows.length - confirmed - held, attention }
  }, [rows])
  // More match than the screen holds: offer every one of them, but only for a
  // filtered list. Without a filter that would be every unsent punch ADD has.
  const moreMatch = nextCursor != null || (match.status === 'ready' && (match.count == null || match.count > rows.length))
  const offerAll = filtered && moreMatch && !loading
  const matchWords = match.status === 'ready' && match.count != null && !match.capped ? ` ${match.count.toLocaleString()}` : ''
  const offScreen = selected.size - selectedRows.length
  const connectionLabel = {
    connecting: 'Connecting', live: 'Realtime connected', reconnecting: 'Reconnecting', stale: 'Cached connection',
  }[realtimeState]

  const pktClock = (value: Date) => value.toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit' })

  const renderRow = (row: AttendanceEvent) => {
    const terminal = row.device_serial ? terminals.get(row.device_serial) : undefined
    return (
      <AttendanceRow
        key={row.event_uid}
        row={row}
        terminalName={terminal?.display_name}
        usersConnectorId={terminal?.connector_id || row.source_connector?.connector_id || row.release_connector_id || undefined}
        selected={selected.has(row.id)}
        selectionFull={selected.size >= SELECTION_LIMIT}
        minute={minute}
        onToggle={toggleSelection}
        onSend={sendOne}
        onReviewMachine={onReviewMachine}
        onNotifyChanged={refreshNotifications}
        toast={toast}
      />
    )
  }

  const selectControl = (
    <div className="attendance-select-controls">
      <label className="attendance-select-all">
        <input
          type="checkbox"
          ref={(node) => { if (node) node.indeterminate = someOnScreen }}
          checked={allOnScreen}
          disabled={!selectableRows.length || loading || (selected.size >= SELECTION_LIMIT && !allOnScreen)}
          onChange={(event) => toggleOnScreen(event.target.checked)}
        /> Select all on screen ({selectableRows.length.toLocaleString()})
      </label>
      {offerAll && <button className="text-button" type="button" disabled={selectAll.status === 'loading'} onClick={() => void selectAllMatching()}>{selectAll.status === 'loading' ? 'Finding every matching punch…' : `Select all${matchWords} matching`}</button>}
    </div>
  )

  return (
    <div className="attendance-all-events">
      <section className="panel attendance-feed-panel">
        <header className="panel-header attendance-feed-header">
          <div><h2>Live attendance</h2><p>{live ? lastUpdatedAt ? `Latest received first · updated ${pktClock(lastUpdatedAt)} PKT` : 'Latest received first · connecting' : 'Paused · new punches wait until you resume'}. Punch facts never change.</p></div>
          <div className="attendance-live-actions">
            <span className={`attendance-live-state ${live ? 'is-live' : 'is-paused'}`} title={realtimeLastSyncAt ? `Realtime last synchronized ${realtimeLastSyncAt.toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })} PKT` : connectionLabel}><i /> {live ? connectionLabel : 'Updates paused'}</span>
            <button className="button secondary" type="button" onClick={toggleLive}><Icon name={live ? 'pause' : 'pulse'} /> {live ? 'Pause' : 'Resume'}</button>
            <button className="button secondary" type="button" onClick={() => void refreshNow({ reveal: true, summary: true })}><Icon name="refresh" /> {refreshing ? 'Refreshing…' : 'Refresh'}</button>
          </div>
        </header>

        {/* What ADD is doing by itself comes first; then the filters, the chips, the selection and the
            list follow each other with nothing in between, and the bar stays in reach while the list scrolls. */}
        {notifySummary && <CheckinNotifySummary summary={notifySummary} toast={toast} onChanged={refreshNotifications} />}
        <UnknownSyncedRelease active={heldSynced} onToggle={toggleHeldSynced} selectedIds={selectedIds} clearSelection={clearSelection} refresh={refreshDirectProgress} toast={toast} onShowPunches={showPunches} />
        {/* A sticky bar has no fixed place to scroll to; this marks where it starts. */}
        <div ref={filterTop} className="attendance-filter-top" aria-hidden="true" />
        <div className="attendance-sticky">
          <FilterBar filters={filters} devices={devices} machines={machines} statusOptions={statusOptions} resetKey={resetKey} onChange={updateFilters} onClear={clearFilters} />
          {pendingRows.length > 0 && <button className="attendance-new-events" type="button" onClick={revealPending}><Icon name="pulse" /> {pendingCursor != null ? `More than ${pendingRows.length.toLocaleString()} new events` : `${pendingRows.length.toLocaleString()} new event${pendingRows.length === 1 ? '' : 's'}`} · Show newest</button>}
        </div>
        <FilterChips chips={chips} notes={notes} match={match} onRemove={removeChip} onClear={clearFilters} />

        {error && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{error}</span><button className="button secondary" type="button" onClick={replaceFeed}>Retry</button></div>}
        <DirectOrdsSend selected={selectedRows} selectedIds={selectedIds} single={singleSend} clearSelection={clearSelection} refresh={refreshDirectProgress} openRequest={singleSendRequest} selectControl={selectControl} />
        {(selectAll.status === 'done' || selectAll.status === 'failed' || offScreen > 0) && (
          <p className={`attendance-selection-note ${selectAll.status === 'failed' ? 'attention-copy' : ''}`} role="status">
            {selectAll.status === 'failed'
              ? `The matching punches could not be listed: ${selectAll.message}`
              : selectAll.status === 'done' && selectAll.total === 0
                ? 'No matching punch is still waiting to be sent.'
                : selectAll.status === 'done' && selectAll.truncated
                  ? `The newest ${punchCount(selected.size)} that match are selected. Send these, then select again for the rest.`
                  : `${punchCount(selected.size)} selected${offScreen > 0 ? `, ${offScreen.toLocaleString()} of them beyond the rows on screen` : ''}.${selectAll.status === 'done' ? ' That is every matching punch Oracle has not confirmed.' : ''}`}
            {/* Punches beyond the screen cannot be unticked one by one: this lets all of them go. */}
            {selected.size > 0 && <button className="text-button" type="button" onClick={clearSelection}>Clear selection</button>}
          </p>
        )}
        <div className="sr-only" aria-live="polite">{announcement}</div>
        <div ref={topSentinel} className="attendance-top-sentinel" aria-hidden="true" />

        <section className="attendance-loaded" aria-label="Loaded attendance results">
          <span><strong>{rows.length.toLocaleString()}</strong> on screen</span>
          <span><strong>{loaded.confirmed.toLocaleString()}</strong> confirmed by Oracle</span>
          <span><strong>{loaded.waiting.toLocaleString()}</strong> on the way</span>
          <span><strong>{loaded.held.toLocaleString()}</strong> held or set aside</span>
          <span className={loaded.attention ? 'attention-copy' : undefined} title="Rows with no name, no CNIC, or a clock that was not verified"><strong>{loaded.attention.toLocaleString()}</strong> need a look</span>
        </section>
        <div className={`attendance-event-list ${loading && rows.length ? 'is-loading' : ''}`} aria-busy={loading || refreshing} aria-label="Live attendance events">
          <div className="attendance-event-head" aria-hidden="true"><span /><span>Employee</span><span>Event</span><span>Terminal</span><span>Capture</span><span>Oracle delivery</span><span /></div>
          {loading && !rows.length && <AttendanceSkeleton />}
          <AttendanceList rows={rows} renderRow={renderRow} />
          {!loading && !rows.length && !error && (
            <div className="empty-state attendance-empty">
              <Icon name={filtered ? 'search' : 'clock'} />
              <h3>{filtered ? 'No punches match these filters' : 'No attendance events yet'}</h3>
              {filtered
                ? <>
                  <p>{notes[0] || 'Remove a filter to see more punches.'}</p>
                  <ul aria-label="Filters in force">{chips.map((chip) => <li key={chip.key}><button className="button secondary small" type="button" onClick={() => removeChip(chip)}><Icon name="x" /> Remove “{chip.label}”</button></li>)}</ul>
                  <button className="button secondary" type="button" onClick={clearFilters}>Clear all filters</button>
                </>
                : <p>Live events will appear here without changing terminal history.</p>}
            </div>
          )}
        </div>
        <div className="load-more attendance-pagination"><label>Rows per load<select value={pageSize} onChange={(event) => changePageSize(Number(event.target.value))}><option value="25">25</option><option value="50">50</option><option value="100">100</option><option value="250">250</option><option value="500">500</option></select></label>{nextCursor != null && !loading && <button className="button secondary" type="button" disabled={loadingMore} onClick={() => void loadOlder()}>{loadingMore ? 'Loading older events…' : 'Load older events'}</button>}<small>{rows.length.toLocaleString()} events loaded in this browser</small></div>
      </section>
    </div>
  )
}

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
  // The All events filters, kept while this page stays open: a visit to
  // another tab and back finds them as they were.
  const filterMemory = useRef<AttendanceFilters | null>(null)
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])
  const tabs = [
    { id: 'all-events', label: 'All events', icon: 'pulse' },
    { id: 'needs-review', label: 'Needs review', icon: 'shield' },
    { id: 'release-history', label: 'Release history', icon: 'list' },
  ] as const

  const navigateMode = useCallback((
    next: AttendanceViewMode,
    values?: { connectorId?: string | null; jobId?: string | null },
  ) => {
    const params = new URLSearchParams(window.location.search)
    params.set('view', next)
    params.delete('device_id')
    params.delete('user_key')
    params.delete('release_job')
    // A saved run belongs to the tab that shows it. Carried to another tab and
    // back, it would open the old run's box again.
    if (next !== 'all-events') params.delete('direct_run')
    if (next !== 'needs-review') params.delete('force_run')
    if (values?.connectorId) params.set('device_id', values.connectorId)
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

  // Needs review works one machine at a time: it opens with this punch's machine ticked.
  const reviewMachine = useCallback((row: AttendanceEvent) => {
    navigateMode('needs-review', { connectorId: row.release_connector_id })
  }, [navigateMode])

  const descriptions: Record<AttendanceViewMode, string> = {
    'all-events': 'Every punch from every terminal, latest received first, with its Oracle delivery outcome.',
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
        {mode === 'all-events' && <AllAttendanceEvents devices={devices} revision={revision} realtimeState={realtimeState} realtimeLastSyncAt={realtimeLastSyncAt} onReviewMachine={reviewMachine} toast={safeToast} memory={filterMemory} />}
        {mode === 'needs-review' && <ManualForceRelease devices={devices} toast={safeToast} initialConnectorId={reviewConnectorId} />}
        {mode === 'needs-review' && <IdentityBacklogRelease devices={devices} toast={safeToast} />}
        {mode === 'release-history' && <AttendanceReleaseHistory devices={devices} revision={revision} toast={safeToast} initialJobId={releaseJobId} />}
        {mode === 'release-history' && <SafeAttendanceRepair devices={devices} toast={safeToast} />}
      </div>
    </div>
  )
}
