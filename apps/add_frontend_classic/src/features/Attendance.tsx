import { ManualForceRelease } from './ManualForceRelease'
import { SafeAttendanceRepair } from './SafeAttendanceRepair'
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import './Attendance.css'
import { api } from '../api'
import { PageHeader, dateTime } from '../App'
import { Icon } from '../Icon'
import { pickerDevices } from '../lib/devicePickers'
import { windowLimit } from '../lib/pagedWindow'
import { OFFLINE_REASONS, notInUseYet } from '../lib/offlineReason'
import { groupFor } from '../lib/redundancy'
import { useThrottledRunner } from '../lib/throttle'
import { PageMemory, useRemembered } from '../pageMemory'
import type { RealtimeState } from '../realtime'
import type { AttendanceEvent, CheckinNotificationOverview, CheckinNotificationStatus, Device } from '../types'
import { AttendanceList, VIRTUAL_FROM } from './attendance/AttendanceList'
import { AttendanceRow } from './attendance/AttendanceRow'
import { FilterBar, type FilterUpdate } from './attendance/FilterBar'
import { FilterChips, noCount, punchCount, type MatchCount } from './attendance/FilterChips'
import {
  attendanceConnectorIds, attendanceTimeBounds, buildAttendanceQuery, cannotSendWords, emptyFilters, expandConnectorIds, filterChips,
  filterNotes, filtersFromSearch, filtersQueryKey, isMachineText, onlyUnsent, pktDay, sameAddress, writeFiltersToSearch,
  type AttendanceFilters, type FilterChip,
} from './attendance/filters'
import { canSelectRow, isConfirmed, rowCountedAs, rowNeedsLook } from './attendance/rowModel'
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
  /**
   * A filter that needs a look at each punch ran out of time before the page
   * was full: the rows are what was found so far (possibly none) and
   * `next_cursor` continues the search. Not a sign that nothing matches.
   */
  partial?: boolean
  status_options?: string[]
  // Only the first page carries the phone notification summary.
  checkin_notifications?: CheckinNotificationOverview | null
}
type Toast = { notice: (message: string) => void; error: (message: string) => void }

/** Realtime events arrive in bursts; the live list reads at most once per this interval. */
export const LIVE_REFRESH_MS = 2500
/**
 * Punches arrive from the whole fleet all the time. A live refresh reads only
 * the punches newer than the newest one listed, which is cheap whatever the
 * filters. The whole newest page is read again at most this often: it brings
 * the Oracle, release and phone state of the rows already shown up to date
 * (ADD's own Oracle deliveries send no live event), and any punch saved with a
 * lower id after the list had read past it. Refresh, a send and a release read
 * the whole page at once.
 */
export const FULL_PAGE_REFRESH_MS = 15_000
/** New punches wait behind "Show newest" while the list was used this recently, so no row moves under the mouse. */
const HANDS_ON_MS = 30_000
/** How often punches that wait are looked at again, so they come in soon after the list is left alone. */
const WAITING_CHECK_MS = 5000
/** One list read gives at most this many punches (the server's limit). */
const LIST_READ_CAP = 500
/** An automatic read that fails this fast is tried once more before the red box appears. */
const QUICK_FAILURE_MS = 15_000
/** The phone-notification summary is a heavier query; live refreshes repeat it at most this often. */
const NOTIFY_SUMMARY_REFRESH_MS = 60_000
/** The number of matching punches is counted again at most this often while punches keep arriving. */
const COUNT_REFRESH_MS = 20_000
/** After a send or a release the count is read again, but while a send runs at most this often. */
const COUNT_AFTER_ACTION_MS = 5000
/** A read that found nothing and was not finished is continued by itself this many times before the person is asked. */
export const SEARCH_ROUNDS = 4
/** A page left open keeps at most this many punches, unless the person loaded more by hand; older ones stay one "Load older events" away. */
export const LIVE_ROW_CAP = 1000
/** "Select all matching" reaches at most this many punches; the server sends no more ids than this. */
export const SELECTION_LIMIT = 5000
/** Punches that come by themselves are told to a screen reader at most this often. */
const SPEAK_NEWS_MS = 60_000
const newEvents = (count: number) => `${count.toLocaleString()} new event${count === 1 ? '' : 's'}`

const mergeByEventUid = (...lists: AttendanceEvent[][]) => {
  const rows = new Map<string, AttendanceEvent>()
  lists.flat().forEach((row) => {
    if (!rows.has(row.event_uid)) rows.set(row.event_uid, row)
  })
  // Newest first, as the server lists them.
  return [...rows.values()].sort((left, right) => right.id - left.id)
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

/** True when the element has been scrolled up past the place where the page would bring it into view. */
function scrolledAbove(element: HTMLElement) {
  const scroller = element.closest<HTMLElement>('.app-workspace')
  const edge = scroller ? scroller.getBoundingClientRect().top + (parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0) : 0
  return element.getBoundingClientRect().top < edge - 1
}

/** The list as the person left it, for Back: its filters, how many punches, the newest of them. */
type ListBefore = { query: string; rows: number; newest: number }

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
  listBefore,
  paused,
}: {
  devices: Device[]
  revision: number
  realtimeState: RealtimeState
  realtimeLastSyncAt: Date | null
  onReviewMachine: (row: AttendanceEvent) => void
  toast: Toast
  /** The filters as they were when this tab was last open, the CNIC included (it is never in the address). */
  memory: RefObject<AttendanceFilters | null>
  /** The list as it stood when this page was left. Used once, by the first list after Back. */
  listBefore: RefObject<ListBefore | undefined>
  /** Whether the list was paused when this tab was last open. */
  paused: RefObject<boolean>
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
  // The CNIC is never in the address, so a reload drops it. The history entry of this tab
  // remembers only that there was one (never the number), so the page can say it once.
  // Filters from this visit's memory are complete: there the person took the CNIC away, and nothing is lost.
  const [cnicDropped] = useState(() => (!filters.cnic && filters !== memory.current && window.history.state?.cnicSearched ? filters : null))
  const pageMemory = useContext(PageMemory)
  const [resetKey, setResetKey] = useState(0)
  const [pageSize, setPageSize] = useRemembered('attendance.rows', 100)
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
  // The last read for older punches found none and the server had not finished looking.
  const [searchPaused, setSearchPaused] = useState(false)
  // The last press on "Load older events" failed: said at the button, where the person is.
  const [olderFailed, setOlderFailed] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const lastPress = useRef(0)
  const [live, setLive] = useState(() => !paused.current)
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
  const lastFullPageAt = useRef(0)
  const lastCountAt = useRef(0)
  const lastNewsAt = useRef(0)
  const countTimer = useRef<number | null>(null)
  const revealNext = useRef(false)
  // A send or release in progress: the rows on screen are brought up to date, but new punches wait as they do for a live event.
  const followNext = useRef(false)
  const summaryNext = useRef(false)
  // Only the Refresh button says that it worked.
  const sayNext = useRef(false)
  const handsOnAt = useRef(0)
  const failedRefreshes = useRef(0)
  const topSentinel = useRef<HTMLDivElement>(null)
  const filterTop = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef<HTMLDivElement>(null)
  // The punches whose details are open. A long list takes rows out of the page and builds them again: these open again.
  const [openedDetails] = useState(() => new Set<string>())
  // Scrolling waits for the rows it scrolls to: each is asked for here and done once they are in the page.
  const [newestRequest, setNewestRequest] = useState(0)
  const [landedQuery, setLandedQuery] = useState(0)
  const [chipFocusRequest, setChipFocusRequest] = useState(0)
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
  /** The highest id on screen or waiting behind "Show newest"; null when nothing is listed. */
  const newestListedId = () => {
    let newest = 0
    for (const row of rowsRef.current) if (row.id > newest) newest = row.id
    for (const row of pendingRef.current) if (row.id > newest) newest = row.id
    return newest > 0 ? newest : null
  }
  // A Load older read belongs to the cursor it started from: when the list moves
  // to another cursor, that read is dropped so it cannot open a silent gap.
  const cancelOlder = () => {
    pageRequest.current?.abort()
    pageRequest.current = null
    setLoadingMore(false)
    setSearchPaused(false)
    setOlderFailed(false)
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
  const requestPath = (cursor?: number, summary = true, limit = pageSizeRef.current, after?: number) => {
    const params = queryParamsRef.current()
    if (cursor) params.set('cursor', String(cursor))
    if (after != null) params.set('after', String(after))
    params.set('limit', String(limit))
    if (!summary && !cursor) params.set('notify_summary', 'false')
    return `/api/v1/attendance?${params.toString()}`
  }

  const chips = useMemo(() => filterChips(filters, {
    deviceName: (id) => devices.find((device) => device.connector_id === id)?.display_name,
    devicesLoaded: devices.length > 0,
    replacedBoards: (id) => Math.max(0, attendanceConnectorIds(devices, id).length - 1),
    notifyLabel: (status: CheckinNotificationStatus) => notifyStatusLabels[status],
  }), [devices, filters])
  const noneFound = match.status === 'ready' && match.count === 0
  const notes = useMemo(() => filterNotes(filters, noneFound), [filters, noneFound])
  const filtered = chips.length > 0
  const filteredRef = useRef(filtered)
  filteredRef.current = filtered

  /**
   * Counts the punches that match the filters. Without a filter the answer
   * would only ever be "more than ADD counts", so it is not asked for.
   */
  const loadCount = (owner: number, fresh: boolean) => {
    if (countTimer.current !== null) window.clearTimeout(countTimer.current)
    countTimer.current = null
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

  /**
   * A send or a release just changed how many punches match: count again. A
   * running send reports every few seconds, so the count is read at once only
   * when the last one is not that fresh, and otherwise as soon as it is due.
   */
  const countAfterAction = (owner: number) => {
    const wait = COUNT_AFTER_ACTION_MS - (Date.now() - lastCountAt.current)
    if (wait <= 0) { loadCount(owner, false); return }
    if (countTimer.current !== null) return
    countTimer.current = window.setTimeout(() => {
      countTimer.current = null
      if (owner === generation.current) loadCount(owner, false)
    }, wait)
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
    failedRefreshes.current = 0
    // Punches queued for the old query are not this query's news.
    commitPending([], null)
    setLoading(true)
    setLoadingMore(false)
    setSearchPaused(false)
    setOlderFailed(false)
    // Its answer was dropped with the old query: the button must not stay "Finding…".
    setSelectAll((current) => (current.status === 'loading' ? selectAllIdle : current))
    return generation.current
  }

  const loadFirstPage = async (owner: number) => {
    if (owner !== generation.current) return
    const controller = new AbortController()
    firstPageRequest.current = controller
    setError('')
    let keepLooking = false
    const before = listBefore.current?.query === queryKey ? listBefore.current : undefined
    // After Back: as many punches as were open, and some room for the ones that came meanwhile.
    const limit = before && Math.min(LIST_READ_CAP, Math.max(pageSizeRef.current, before.rows + 100))
    try {
      // The rows of the previous query stay on screen until this answer arrives.
      const response = await api<AttendanceResponse>(requestPath(undefined, true, limit), { signal: controller.signal })
      if (owner !== generation.current) return
      lastSummaryAt.current = Date.now()
      lastFullPageAt.current = lastSummaryAt.current
      listBefore.current = undefined
      // The punches the person was reading; newer ones wait behind "Show newest", as if the page had stayed open.
      const same = before ? response.rows.filter((row) => row.id <= before.newest) : []
      commitRows(same.length ? same : response.rows)
      commitNextCursor(response.next_cursor ?? null)
      commitPending(same.length ? response.rows.filter((row) => row.id > (before?.newest ?? 0)) : [], null)
      if (response.status_options) keepStatusOptions(response.status_options)
      if (response.checkin_notifications) setNotifySummary(response.checkin_notifications)
      setLastUpdatedAt(new Date())
      setAnnouncement(`${response.rows.length} attendance events loaded.`)
      // The rows of another query are gone: show the top of this one, not the middle.
      if (!same.length) setLandedQuery((value) => value + 1)
      // No row yet and the server had not finished looking: that is not "nothing matches".
      keepLooking = response.rows.length === 0 && response.next_cursor != null
      if (refreshAfterFirstPage.current) {
        // A punch can be saved after the server read this page: read what is new once more.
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
    if (keepLooking && owner === generation.current) void loadOlder()
  }

  const replaceFeed = () => {
    const owner = beginQuery()
    loadCount(owner, true)
    void loadFirstPage(owner)
  }

  /**
   * Reads what is new in the current query and merges it without losing or
   * skipping punches. A live event reads only the punches above the newest one
   * listed; the whole newest page is read on Refresh, during a send or a
   * release, when nothing is listed to read above, and otherwise once it is
   * FULL_PAGE_REFRESH_MS old.
   */
  const refreshTask = async () => {
    const reveal = revealNext.current
    const follow = followNext.current
    const wantSummary = summaryNext.current
    const say = sayNext.current
    revealNext.current = false
    followNext.current = false
    summaryNext.current = false
    sayNext.current = false
    // Paused: only an explicit refresh or a send in progress reads. A first page in flight is not
    // cancelled; the refresh waits and runs once that page has landed.
    if (!liveRef.current && !reveal && !follow) return
    if (firstPageLoading.current) {
      refreshAfterFirstPage.current = true
      if (reveal) revealNext.current = true
      if (follow) followNext.current = true
      if (wantSummary) summaryNext.current = true
      return
    }
    if (filters.range === 'today' && pktDay(new Date()) !== today) {
      // The Pakistan day changed: "Today" is now a new day and a new query.
      setToday(pktDay(new Date()))
      return
    }
    const owner = generation.current
    const now = Date.now()
    // Only a whole newest page carries the phone summary: when it is due, so is the page.
    const summary = wantSummary || now - lastSummaryAt.current >= NOTIFY_SUMMARY_REFRESH_MS
    const fullDue = summary || now - lastFullPageAt.current >= FULL_PAGE_REFRESH_MS
    const newest = newestListedId()
    // Nothing listed and ADD had not finished looking: there is no newest punch
    // to read above, and the whole page is a search to the end of the server's
    // budget. A live event does not start one before it is due.
    if (!reveal && !follow && !fullDue && newest == null && nextCursorRef.current != null) return
    let full = reveal || follow || fullDue || newest == null
    // A person asked, or a send is running: read as many punches as are loaded, so every loaded row is checked.
    const limit = reveal || follow ? windowLimit(rowsRef.current.length, pageSizeRef.current, LIST_READ_CAP) : pageSizeRef.current
    const controller = new AbortController()
    refreshRequest.current = controller
    try {
      const read = (after?: number) => api<AttendanceResponse>(requestPath(undefined, summary, limit, after), { signal: controller.signal })
      let response = await read(full ? undefined : newest ?? undefined)
      if (owner !== generation.current || controller.signal.aborted) return
      if (!full && (response.rows.length >= limit || response.next_cursor != null || response.partial)) {
        // More new punches than one page, or ADD did not finish looking above
        // the newest one: read the whole newest page, which never joins a gap.
        full = true
        response = await read()
        if (owner !== generation.current || controller.signal.aborted) return
      }
      setError('')
      failedRefreshes.current = 0
      if (full) lastFullPageAt.current = Date.now()
      if (summary) lastSummaryAt.current = Date.now()
      if (response.status_options) keepStatusOptions(response.status_options)
      if (response.checkin_notifications) setNotifySummary(response.checkin_notifications)
      // New punches go in only while the list runs, its start is in view (or still below the screen) and nobody is using it.
      const showNow = reveal || (liveRef.current && topVisibleRef.current && !handsOnList())
      const added = mergeRefresh(response, showNow, full && (showNow || follow), reveal)
      setLastUpdatedAt(new Date())
      if (say) toast.notice('The punch list is up to date.')
      // The Refresh button always counts again. So does the refresh a send or a
      // release asks for: it changed how many match. New punches count again now and then.
      if (wantSummary) loadCount(owner, false)
      else if (reveal || follow) countAfterAction(owner)
      else if (added && Date.now() - lastCountAt.current >= COUNT_REFRESH_MS) loadCount(owner, false)
    } catch (reason) {
      if (owner !== generation.current || (reason instanceof DOMException && reason.name === 'AbortError')) return
      failedRefreshes.current += 1
      // One automatic read that failed quickly is tried again in a moment. A lasting fault, or a refresh somebody pressed, is shown.
      if (!reveal && failedRefreshes.current === 1 && Date.now() - now < QUICK_FAILURE_MS) {
        if (follow) followNext.current = true
        refreshRunner.schedule()
        return
      }
      setError(reason instanceof Error ? reason.message : 'Live attendance could not be refreshed.')
    } finally {
      if (refreshRequest.current === controller) refreshRequest.current = null
    }
  }

  /** A window is open, or an opened punch is on the screen: somebody reads, so no row may move now. */
  const somebodyReads = () => document.querySelector('.dialog-panel') !== null
    || Array.from(rootRef.current?.querySelectorAll('.attendance-event-details[open]') ?? []).some((details) => {
      // The row, not the details: details laid out with display: contents have no box of their own.
      const row = (details.closest('.attendance-event') ?? details).getBoundingClientRect()
      return row.bottom >= 0 && row.top <= window.innerHeight
    })
  const handsOn = () => { handsOnAt.current = Date.now() }
  /** Somebody used the list in the last half minute, or reads an opened punch or a window: no row may move now. */
  const handsOnList = () => Date.now() - handsOnAt.current < HANDS_ON_MS || somebodyReads()

  /** News that nobody asked for is spoken now and then, not with every punch. */
  const speakNews = (text: string) => {
    if (Date.now() - lastNewsAt.current < SPEAK_NEWS_MS) return
    lastNewsAt.current = Date.now()
    setAnnouncement(text)
  }

  /**
   * Merges a newest page into the list. Answers whether it brought punches the list did not know.
   * `drop`: this is the whole newest page. It holds every matching punch down to its cursor, so a
   * listed punch it leaves out was sent or changed and no longer belongs in this list.
   * `asked`: a person asked for it, so the result is always spoken.
   */
  const mergeRefresh = (response: AttendanceResponse, reveal: boolean, drop: boolean, asked: boolean) => {
    const inPage = new Set(response.rows.map((row) => row.event_uid))
    const stays = (row: AttendanceEvent) => !drop || inPage.has(row.event_uid) || (response.next_cursor != null && row.id < response.next_cursor)
    const current = rowsRef.current.filter(stays)
    const queued = pendingRef.current.filter(stays)
    const gone = new Set(rowsRef.current.filter((row) => !stays(row)).map((row) => row.id))
    if (gone.size) setSelected((ticked) => ([...ticked].some((id) => gone.has(id)) ? new Set([...ticked].filter((id) => !gone.has(id))) : ticked))
    // Nothing is left on screen that could move: show the page at once.
    const showNow = reveal || !current.length
    if (drop && pendingCursorRef.current != null) {
      // Where waiting punches left, the page reaches further down. Once it meets the punches on screen
      // (or the end of all), nothing is missing between them and the queue any more.
      const met = response.next_cursor == null || current.some((row) => inPage.has(row.event_uid))
      pendingCursorRef.current = met ? null : Math.min(pendingCursorRef.current, response.next_cursor ?? 0)
    }
    const known = new Set([...current, ...queued].map((row) => row.event_uid))
    const unseen = response.rows.filter((row) => !known.has(row.event_uid))
    // A new punch that can still be sent is not ticked: the selection is no longer "every matching punch".
    if (unseen.some((row) => !isConfirmed(row))) setSelectAll((current) => (current.status === 'done' ? selectAllIdle : current))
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
        speakNews(`More than ${newEvents(response.rows.length)} are ready to review.`)
      }
      return true
    }
    if (showNow) {
      if (pendingCursorRef.current != null) {
        // The queue already does not join the list: show the queue and page back from it.
        commitRows(mergeByEventUid(unseen, refreshedQueued))
        commitNextCursor(pendingCursorRef.current)
      } else {
        const capped = capNewest(mergeByEventUid(unseen, refreshedQueued, refreshedCurrent), Math.max(rowCap, current.length))
        commitRows(capped.rows)
        if (capped.cursor != null) commitNextCursor(capped.cursor)
        else if (drop) {
          // Where punches left, older ones moved up into the page: "Load older events" goes on below them.
          const end = response.next_cursor
          if (end == null) commitNextCursor(null)
          else if (!pageRequest.current && nextCursorRef.current != null && end < nextCursorRef.current) commitNextCursor(end)
        }
      }
      const added = unseen.length + refreshedQueued.length
      commitPending([], null)
      const text = added ? `${newEvents(added)} added.` : 'Live attendance is up to date.'
      if (asked) setAnnouncement(text)
      else if (added) speakNews(text)
    } else {
      commitRows(refreshedCurrent)
      // Punches below the list's end only moved up because others left: they are under Load older events, not new.
      const end = nextCursorRef.current
      const news = end == null ? unseen : unseen.filter((row) => row.id >= end)
      const capped = capNewest(mergeByEventUid(news, refreshedQueued), rowCap)
      const cursor = capped.cursor ?? pendingCursorRef.current
      commitPending(capped.rows, cursor)
      const waiting = capped.rows.length
      if (waiting) speakNews(`${cursor == null ? '' : 'More than '}${newEvents(waiting)} ${waiting === 1 ? 'is' : 'are'} ready to review.`)
    }
    return unseen.length > 0
  }

  const refreshRunner = useThrottledRunner(refreshTask, LIVE_REFRESH_MS)
  /** An explicit refresh: runs now (or right after the one in flight). */
  const refreshNow = useCallback((options: { reveal?: boolean; follow?: boolean; summary?: boolean; say?: boolean } = {}) => {
    if (options.reveal) revealNext.current = true
    if (options.follow) followNext.current = true
    if (options.summary) summaryNext.current = true
    if (options.say) sayNext.current = true
    return refreshRunner.runNow()
  }, [refreshRunner])
  /** The Refresh button. Only a press turns its arrow and brings a message: the live reads every few seconds stay silent. */
  const pressRefresh = () => {
    const press = ++lastPress.current
    setRefreshing(true)
    // A second press reads once more: the arrow turns until the last of them is done.
    void refreshNow({ reveal: true, summary: true, say: true }).finally(() => { if (press === lastPress.current) setRefreshing(false) })
  }
  /** "Retry" in the red box. With punches on screen it reads again like Refresh, so a second failure leaves them there. */
  const retryList = () => {
    if (!rowsRef.current.length) { replaceFeed(); return }
    // As with a new list: "Finding every matching punch…" must not stay on for ever.
    idsRequest.current?.abort()
    setSelectAll((current) => (current.status === 'loading' ? selectAllIdle : current))
    pressRefresh()
  }

  const loadOlder = async (limit = pageSizeRef.current) => {
    const from = nextCursorRef.current
    if (!from || firstPageLoading.current) return
    let cursor: number = from
    pageRequest.current?.abort()
    const owner = generation.current
    const controller = new AbortController()
    pageRequest.current = controller
    setLoadingMore(true)
    setSearchPaused(false)
    setOlderFailed(false)
    setError('')
    try {
      for (let round = 0; ; round += 1) {
        const response: AttendanceResponse = await api<AttendanceResponse>(requestPath(cursor, true, limit), { signal: controller.signal })
        if (owner !== generation.current || pageRequest.current !== controller || nextCursorRef.current !== cursor) return
        const next: number | null = response.next_cursor ?? null
        // Some filters need a look at each punch, and the server reads a stretch
        // at a time. "None in this stretch, more to read" is not the end of the
        // list: the next stretch is read by itself, a few times over.
        const unfinished = response.rows.length === 0 && next != null && next < cursor
        if (unfinished && round < SEARCH_ROUNDS) {
          // The same read goes on from the new place: nothing is cancelled.
          cursor = next
          nextCursorRef.current = next
          setNextCursor(next)
          continue
        }
        pageRequest.current = null
        setLoadingMore(false)
        commitRows(mergeByEventUid(rowsRef.current, response.rows))
        commitNextCursor(next)
        setSearchPaused(unfinished)
        if (response.status_options) keepStatusOptions(response.status_options)
        setAnnouncement(unfinished
          ? 'No older matching punch found yet. ADD has not finished looking.'
          : `${response.rows.length} older attendance events loaded.`)
        return
      }
    } catch (reason) {
      if (owner !== generation.current || (reason instanceof DOMException && reason.name === 'AbortError')) return
      if (rowsRef.current.length) setOlderFailed(true)
      else setError(reason instanceof Error ? reason.message : 'Older attendance could not be loaded.')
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
  useEffect(() => {
    if (loading) return
    pageMemory?.set('attendance.list', topVisible || !rows.length ? undefined : { query: queryKey, rows: rows.length, newest: rows[0].id } satisfies ListBefore)
  }, [loading, pageMemory, queryKey, rows, topVisible])

  useEffect(() => () => {
    generation.current += 1
    firstPageRequest.current?.abort()
    refreshRequest.current?.abort()
    pageRequest.current?.abort()
    countRequest.current?.abort()
    idsRequest.current?.abort()
    if (countTimer.current !== null) window.clearTimeout(countTimer.current)
  }, [])

  // The filters live in the page address, so Reload, Back and a link keep
  // them. replaceState: choosing filters does not fill the Back history. The
  // page's own parameters (view, direct_run and the rest) are left as they are.
  useEffect(() => {
    memory.current = filters
    pageMemory?.set('attendance.filters', filters)
    const search = writeFiltersToSearch(filters, window.location.search).toString()
    const next = `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(window.history.state, '', next)
    }
    if (Boolean(window.history.state?.cnicSearched) !== Boolean(filters.cnic)) {
      window.history.replaceState({ ...window.history.state, cnicSearched: Boolean(filters.cnic) }, '')
    }
  }, [filters, memory, pageMemory])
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
    // The list start still below the screen counts as "at the top": nobody reads the rows yet, so new punches may go straight in.
    const observer = new IntersectionObserver(([entry]) => setTopVisible(entry.isIntersecting), {
      root: topSentinel.current.closest('.app-workspace'), rootMargin: '0px 0px 1000000px 0px', threshold: 0.7,
    })
    observer.observe(topSentinel.current)
    return () => observer.disconnect()
  }, [])

  // Punches that waited while somebody used the list come in soon after, also when no further punch arrives.
  const punchesWait = pendingRows.length > 0
  useEffect(() => {
    if (!punchesWait || !live || !topVisible) return
    const timer = window.setInterval(() => { if (!handsOnList()) refreshRunner.schedule() }, WAITING_CHECK_MS)
    return () => window.clearInterval(timer)
    // handsOnList reads refs and the page itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [punchesWait, live, topVisible, refreshRunner])

  // "Show newest": once the new rows are in the page, go to them. A long list
  // is virtual and places its rows as the page moves, which cuts a slow scroll
  // short before it arrives: there the page jumps.
  useLayoutEffect(() => {
    if (!newestRequest) return
    const jump = rowsRef.current.length >= VIRTUAL_FROM || reducedMotion()
    topSentinel.current?.scrollIntoView?.({ block: 'start', behavior: jump ? 'instant' : 'smooth' })
  }, [newestRequest])
  // The first page of another query replaced the rows. The page keeps its
  // scroll position, which would now show the middle of the new list with
  // nothing to say so: bring the filter bar and the newest rows back.
  useLayoutEffect(() => {
    const marker = filterTop.current
    if (landedQuery && marker && scrolledAbove(marker)) marker.scrollIntoView?.({ block: 'start', behavior: 'instant' })
  }, [landedQuery])
  // The bar that follows the scroll covers what is under it. Its height is
  // handed to the stylesheet, so a control reached with the keyboard, and the
  // newest rows after "Show newest", stop below the bar and not behind it.
  useLayoutEffect(() => {
    const root = rootRef.current
    const bar = stickyRef.current
    if (!root || !bar) return
    const measure = () => {
      const follows = getComputedStyle(bar).position === 'sticky'
      root.style.setProperty('--attendance-sticky-height', `${follows ? Math.ceil(bar.getBoundingClientRect().height) : 0}px`)
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(bar)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])
  // The same for the row with the Send button, which follows the scroll while punches are ticked.
  const anyTicked = selected.size > 0
  useLayoutEffect(() => {
    const root = rootRef.current
    const row = root?.querySelector<HTMLElement>('.attendance-direct-send.has-selection > .attendance-direct-toolbar')
    if (!anyTicked || !root || !row) return
    const measure = () => root.style.setProperty('--attendance-send-height', `${Math.ceil(row.getBoundingClientRect().height)}px`)
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(row)
    return () => observer?.disconnect()
  }, [anyTicked])
  /**
   * A browser brings a control into view when the keyboard reaches it, but it
   * does not know about the bar: a control under the bar counts as in view.
   * Moving up the list with Shift+Tab, that control is brought out from under
   * the bar here. Only for the keyboard: a click must not move what is clicked.
   */
  const revealFocused = (event: FocusEvent<HTMLElement>) => {
    const bar = stickyRef.current
    const target = event.target
    // A popover or a dialog is portalled out of the page, but its focus events
    // still reach here through React: it is not under the bar and must not move the page.
    if (!event.currentTarget.contains(target) || target.closest('.attendance-new-events')) return
    if (!bar || !(bar.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) || bar.contains(target)) return
    if (getComputedStyle(bar).position !== 'sticky') return
    let keyboard = true
    try { keyboard = target.matches(':focus-visible') } catch { /* an engine without the selector: take it for the keyboard */ }
    if (!keyboard) return
    // While punches are ticked, the row with the Send button follows the scroll under the bar and covers the list too.
    const sendRow = rootRef.current?.querySelector<HTMLElement>('.attendance-direct-send.has-selection > .attendance-direct-toolbar')
    if (sendRow?.contains(target)) return
    const sendRowEnd = sendRow && getComputedStyle(sendRow).position === 'sticky' ? sendRow.getBoundingClientRect().bottom : 0
    const edge = Math.max(bar.getBoundingClientRect().bottom, sendRowEnd) + 12
    const box = target.getBoundingClientRect()
    if (box.top < edge && box.bottom > bar.getBoundingClientRect().top) {
      target.closest<HTMLElement>('.app-workspace')?.scrollBy?.({ top: box.top - edge, behavior: 'instant' })
    }
  }
  // A ticked punch that Oracle has confirmed since is sent: it leaves the selection, so "Send N" stays true.
  useEffect(() => {
    setSelected((current) => {
      if (!current.size) return current
      const sent = rows.filter((row) => current.has(row.id) && isConfirmed(row))
      if (!sent.length) return current
      const next = new Set(current)
      sent.forEach((row) => next.delete(row.id))
      return next
    })
  }, [rows])

  const updateFilters = useCallback((update: FilterUpdate) => setFilters(update), [])
  const clearFilters = useCallback(() => {
    setFilters(emptyFilters)
    setResetKey((value) => value + 1)
  }, [])
  const removeChip = useCallback((chip: FilterChip) => setFilters((current) => chip.remove(current)), [])
  // On a touch screen the keyboard would open over the list: there the Filters button takes the focus, not a text box (as in popover.ts).
  const focusSearch = useCallback(() => {
    const touch = Boolean(window.matchMedia?.('(pointer: coarse)').matches)
    rootRef.current?.querySelector<HTMLElement>(touch ? '.attendance-filters-trigger' : '.attendance-search-field input')?.focus()
  }, [])
  // A long list keeps only the rows near the screen in the page (VIRTUAL_FROM): the browser's own search cannot find the others.
  useEffect(() => {
    const onKey = (event: WindowEventMap['keydown']) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key?.toLowerCase() !== 'f') return
      if (rowsRef.current.length >= VIRTUAL_FROM) toast.notice('The browser search sees only the rows on the screen. To find a person in all punches, use the search box above the list.')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toast])
  // A "Remove" button of the empty state goes away with its filter: the keyboard moves to the chips that are left.
  const removeFromEmptyState = (chip: FilterChip | null) => {
    if (chip) removeChip(chip)
    else clearFilters()
    setChipFocusRequest((value) => value + 1)
  }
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
      const capped = capNewest(mergeByEventUid(queued, rowsRef.current), Math.max(rowCap, rowsRef.current.length))
      commitRows(capped.rows)
      if (capped.cursor != null) commitNextCursor(capped.cursor)
    }
    setAnnouncement(`${newEvents(queued.length)} added.`)
    commitPending([], null)
    setNewestRequest((value) => value + 1)
  }

  const toggleLive = () => {
    paused.current = live
    if (live) {
      // Pause stops live merges only; filter and page-size changes still load.
      liveRef.current = false
      sayNext.current = false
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
    () => pickerDevices(devices).map(({ connector_id, display_name, zone_name, friendly_name }) => ({ connector_id, display_name, zone_name, friendly_name })),
    [devices],
  )
  // The text search never looks at machine names: the empty list says so when the typed text is one.
  const typedMachineName = useMemo(
    () => machines.some((machine) => !filters.device_ids.includes(machine.connector_id) && isMachineText(machine, filters.q)),
    [filters.device_ids, filters.q, machines],
  )
  // Chosen machines that cannot send now: the main device and every backup are offline.
  const offlineNotes = useMemo(() => {
    const until = attendanceTimeBounds(filters.range, filters).to_time
    const offline = filters.device_ids.flatMap((id) => {
      const device = devices.find((row) => row.connector_id === id)
      if (!device) return []
      const { main, backups } = groupFor(device, devices)
      const boards = main ? [main, ...backups] : backups
      if (!boards.every((board) => board.public_status?.status === 'offline')) return []
      // A board that is not in use yet does not say since when the place is offline.
      const used = boards.filter((board) => !notInUseYet(board.public_status?.reason_code))
      const since = (used.length ? used : boards).map((board) => board.public_status?.since || '').sort().at(-1) || ''
      // A past range that ended before the machine went offline is not empty because of that.
      if (since && until && Date.parse(until) <= Date.parse(since)) return []
      const reason = used.length ? '' : boards[0].public_status?.reason_code || ''
      return [{ name: device.display_name, since, reason }]
    })
    const names = (list: typeof offline) => `${list.slice(0, 3).map((machine) => machine.name).join(', ')}${list.length > 3 ? ` and ${list.length - 3} more` : ''}`
    const down = offline.filter((machine) => !machine.reason)
    const notes = down.length === 1
      ? [`${down[0].name} is offline${down[0].since ? ` since ${dateTime(down[0].since)}` : ''}, so ADD has no newer punches from it yet.`]
      : down.length ? [`${names(down)} are offline, so ADD has no newer punches from them yet.`] : []
    // Not in use yet: the sentence of the status page instead.
    for (const code of new Set(offline.map((machine) => machine.reason).filter(Boolean))) {
      notes.push(`${names(offline.filter((machine) => machine.reason === code))}: ${OFFLINE_REASONS[code].sentence}`)
    }
    return notes
  }, [devices, filters])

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
  // A send in progress brings the rows on screen up to date; it does not put waiting punches in.
  const refreshDirectProgress = useCallback(() => { void refreshNow({ follow: true }) }, [refreshNow])
  const refreshNotifications = useCallback(() => { void refreshNow({ reveal: true, summary: true }) }, [refreshNow])

  const loaded = useMemo(() => {
    let confirmed = 0
    let held = 0
    let attention = 0
    rows.forEach((row) => {
      const counted = rowCountedAs(row)
      if (counted === 'confirmed') confirmed += 1
      else if (counted === 'held') held += 1
      if (rowNeedsLook(row)) attention += 1
    })
    return { confirmed, held, waiting: rows.length - confirmed - held, attention }
  }, [rows])
  // Nothing has been read yet, or the read failed: a zero would look like a fact.
  const countsUnknown = rows.length === 0 && (loading || Boolean(error))
  const shown = (value: number) => (countsUnknown ? '—' : value.toLocaleString())
  // More match than the screen holds: offer every one of them, but only for a
  // filtered list. Without a filter that would be every unsent punch ADD has.
  const moreMatch = nextCursor != null || (match.status === 'ready' && (match.count == null || match.count > rows.length))
  const offerAll = filtered && moreMatch && !loading
  const matchKnown = match.status === 'ready' && match.count != null && !match.capped ? match.count : null
  // The count is of every matching punch; "select all" takes the ones Oracle
  // has not confirmed. The button names the number only when the filters leave
  // no sent punch in the list, so the two cannot differ.
  const matchWords = !onlyUnsent(filters) ? ' matching not yet in Oracle' : matchKnown != null ? ` ${matchKnown.toLocaleString()} matching` : ' matching'
  // Nothing in this list can be ticked: the button stays in its place, grey, and the send bar says why.
  const cannotSend = loading || !rows.length || selectableRows.length ? '' : matchKnown === 0 ? 'No matching punch is left to send.' : cannotSendWords(filters)
  const offScreen = selected.size - selectedRows.length
  const inOracle = selectAll.status === 'done' && matchKnown != null ? matchKnown - selected.size : 0
  const connectionLabel = {
    connecting: 'Connecting', live: 'Realtime connected', reconnecting: 'Reconnecting', stale: 'Updates delayed',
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
        openedDetails={openedDetails}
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
      {offerAll && <button className="text-button" type="button" disabled={selectAll.status === 'loading' || !!cannotSend} onClick={() => void selectAllMatching()}>{selectAll.status === 'loading' ? 'Finding every matching punch…' : `Select all${matchWords}`}</button>}
    </div>
  )

  return (
    <div ref={rootRef} className="attendance-all-events">
      <section className="panel attendance-feed-panel" onFocus={revealFocused}>
        <header className="panel-header attendance-feed-header">
          <div><div className="attendance-feed-title"><h2>Live attendance</h2><button className="text-button attendance-go-to-list" type="button" onClick={scrollToList}>Go to the punches</button></div><p>{error
            ? <span className="attention-copy">ADD could not read the punches just now{rows.length > 0 && lastUpdatedAt ? ` · last updated ${pktClock(lastUpdatedAt)} PKT` : ''}.</span>
            : <>{live ? lastUpdatedAt ? `Latest received first · updated ${pktClock(lastUpdatedAt)} PKT` : 'Latest received first · connecting' : 'Paused · new punches wait until you resume'}. Punch facts never change.</>}</p></div>
          <div className="attendance-live-actions">
            <span className={`attendance-live-state ${!live ? 'is-paused' : realtimeState === 'live' ? 'is-live' : 'is-waiting'}`} title={realtimeLastSyncAt ? `Realtime last synchronized ${realtimeLastSyncAt.toLocaleString('en-PK', { timeZone: 'Asia/Karachi' })} PKT` : connectionLabel}><i /> {live ? connectionLabel : 'Updates paused'}</span>
            <button className="button secondary" type="button" onClick={toggleLive}><Icon name={live ? 'pause' : 'pulse'} /> {live ? 'Pause' : 'Resume'}</button>
            <button className="button secondary" type="button" aria-busy={refreshing || undefined} onClick={pressRefresh}><Icon name="refresh" /> Refresh</button>
          </div>
        </header>

        {/* What ADD is doing by itself comes first; then the filters, the chips, the selection and the
            list follow each other with nothing in between, and the bar stays in reach while the list scrolls. */}
        {notifySummary
          ? <CheckinNotifySummary summary={notifySummary} toast={toast} onChanged={refreshNotifications} />
          : !lastUpdatedAt && !error && <section className="notify-summary is-waiting"><div className="notify-summary-title"><Icon name="pulse" /><span><strong>Phone notifications</strong><small>Loading…</small></span></div></section>}
        <UnknownSyncedRelease active={heldSynced} onlyThese={filters.identity.length === 1} onToggle={toggleHeldSynced} selectedIds={selectedIds} clearSelection={clearSelection} refresh={refreshDirectProgress} toast={toast} onShowPunches={showPunches} />
        {/* A sticky bar has no fixed place to scroll to; this marks where it starts. */}
        <div ref={filterTop} className="attendance-filter-top" aria-hidden="true" />
        <div ref={stickyRef} className="attendance-sticky">
          <FilterBar filters={filters} noneFound={noneFound} devices={devices} machines={machines} statusOptions={statusOptions} resetKey={resetKey} onChange={updateFilters} onClear={clearFilters} />
        </div>
        <FilterChips chips={chips} notes={notes} match={match} focusRequest={chipFocusRequest} onRemove={removeChip} onClear={clearFilters} onEmptied={focusSearch} />
        {cnicDropped === filters && <div className="attendance-chips"><p className="attendance-filter-note" role="status"><Icon name="info" /><span>The CNIC search is gone, because this page was opened again. Type the CNIC again to see only that person.</span></p></div>}

        {error && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{error}</span><button className="button secondary" type="button" disabled={refreshing} onClick={retryList}>{refreshing ? 'Trying…' : 'Retry'}</button></div>}
        <DirectOrdsSend selected={selectedRows} selectedIds={selectedIds} single={singleSend} clearSelection={clearSelection} refresh={refreshDirectProgress} openRequest={singleSendRequest} selectControl={selectControl} emptyHint={cannotSend} toast={toast} />
        {(selectAll.status === 'done' || selectAll.status === 'failed' || offScreen > 0) && (
          <p className={`attendance-selection-note ${selectAll.status === 'failed' ? 'attention-copy' : ''}`} role="status">
            {selectAll.status === 'failed'
              ? `The matching punches could not be listed: ${selectAll.message}`
              : selectAll.status === 'done' && selectAll.total === 0 && selectAll.truncated
                // The server stopped looking before it found one: not the same as "there is none".
                ? 'ADD could not finish looking for the matching punches in time, so nothing is selected. Try again, or narrow the list with a machine or a date range.'
                : selectAll.status === 'done' && selectAll.total === 0
                  ? 'No matching punch is still waiting to be sent.'
                  : selectAll.status === 'done' && selectAll.truncated
                    ? `The newest ${punchCount(selected.size)} that match are selected. Send these, then select again for the rest.`
                    : `${punchCount(selected.size)} selected${offScreen > 0 ? `, ${offScreen.toLocaleString()} of them beyond the rows on screen` : ''}.${selectAll.status === 'done' ? ` That is every matching punch Oracle has not confirmed.${inOracle > 0 ? ` The other ${inOracle.toLocaleString()} of the ${(matchKnown ?? 0).toLocaleString()} that match are already in Oracle.` : ''}` : ''}`}
            {selectAll.status === 'done' && selectAll.total === 0 && selectAll.truncated && <button className="text-button" type="button" onClick={() => void selectAllMatching()}>Try again</button>}
            {/* Punches beyond the screen cannot be unticked one by one: this lets all of them go. */}
            {selected.size > 0 && <button className="text-button" type="button" onClick={clearSelection}>Clear selection</button>}
          </p>
        )}
        <div className="sr-only" aria-live="polite">{announcement}</div>
        {/* Below the filter labels and the send part, so the pill never lies over their buttons; it follows the scroll like the bar. */}
        <div className="attendance-new-events-place">
          {pendingRows.length > 0 && <button className="attendance-new-events" type="button" onClick={revealPending}><Icon name="pulse" /> {pendingCursor != null ? `More than ${pendingRows.length.toLocaleString()} new events` : `${pendingRows.length.toLocaleString()} new event${pendingRows.length === 1 ? '' : 's'}`} · Show newest</button>}
        </div>
        <div ref={topSentinel} className="attendance-top-sentinel" aria-hidden="true" />

        <section className="attendance-loaded" aria-label="Loaded attendance results">
          <span><strong>{shown(rows.length)}</strong> on screen</span>
          <span><strong>{shown(loaded.confirmed)}</strong> confirmed by Oracle</span>
          <span><strong>{shown(loaded.waiting)}</strong> on the way</span>
          <span><strong>{shown(loaded.held)}</strong> held or set aside</span>
          <span className={loaded.attention ? 'attention-copy' : undefined}><strong>{shown(loaded.attention)}</strong> {!countsUnknown && loaded.attention === 1 ? 'needs' : 'need'} a look <small>(no name, no CNIC on the punch, or a wrong clock)</small></span>
        </section>
        <div className={`attendance-event-list ${loading && rows.length ? 'is-loading' : ''}`} aria-busy={loading || refreshing} aria-label="Live attendance events" onPointerMove={handsOn} onPointerDown={handsOn} onWheel={handsOn} onKeyDown={handsOn}>
          <div className="attendance-event-head" aria-hidden="true"><span /><span>Employee</span><span>Event</span><span>Machine</span><span>Capture</span><span>Oracle delivery</span><span /></div>
          {loading && !rows.length && <AttendanceSkeleton />}
          <AttendanceList rows={rows} renderRow={renderRow} />
          {!loading && !rows.length && !error && nextCursor != null && (
            // Nothing found so far, and the server has more to read: never "No punches match".
            <div className="empty-state attendance-empty" role="status">
              <Icon name="search" />
              <h3>{loadingMore ? 'Still looking through older punches…' : 'No matching punch found yet'}</h3>
              <p>{loadingMore
                ? 'These filters need a look at each punch, so this takes a little longer.'
                : 'ADD has not finished looking: there are older punches it has not checked yet.'}</p>
              {!loadingMore && <button className="button secondary" type="button" onClick={() => void loadOlder()}>Keep looking</button>}
            </div>
          )}
          {!loading && !rows.length && !error && nextCursor == null && (
            <div className="empty-state attendance-empty">
              <Icon name={filtered ? 'search' : 'clock'} />
              <h3>{filtered ? 'No punches match these filters' : 'No attendance events yet'}</h3>
              {filtered
                ? <>
                  {typedMachineName && <p>This is a machine name. Choose the machine in “All machines” to see its punches.</p>}
                  {offlineNotes.map((note) => <p key={note}>{note}</p>)}
                  <p>{notes[0] || 'Remove a filter to see more punches.'}</p>
                  <ul aria-label="Filters in force">{chips.map((chip) => <li key={chip.key}><button className="button secondary small" type="button" onClick={() => removeFromEmptyState(chip)}><Icon name="x" /> Remove “{chip.label.replace(/[“”]/g, '')}”</button></li>)}</ul>
                  <button className="button secondary" type="button" onClick={() => removeFromEmptyState(null)}>Clear all filters</button>
                </>
                : <p>Live events will appear here without changing terminal history.</p>}
            </div>
          )}
        </div>
        <div className="load-more attendance-pagination"><label>Rows per load<select value={pageSize} onChange={(event) => changePageSize(Number(event.target.value))}><option value="25">25</option><option value="50">50</option><option value="100">100</option><option value="250">250</option><option value="500">500</option></select></label>{nextCursor != null && !loading && rows.length > 0 && <button className="button secondary" type="button" disabled={loadingMore} onClick={() => void loadOlder()}>{loadingMore ? 'Loading older events…' : searchPaused ? 'Keep looking for older events' : 'Load older events'}</button>}<small>{rows.length.toLocaleString()} {rows.length === 1 ? 'event' : 'events'} loaded in this browser</small>{searchPaused && rows.length > 0 && <p className="attendance-search-paused" role="status">No older matching punch found yet. ADD has not finished looking: there are older punches it has not checked.</p>}{olderFailed && rows.length > 0 && <p className="attendance-search-paused attendance-older-failed attention-copy" role="alert">Older punches could not be loaded. Press “Load older events” to try again.</p>}</div>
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
  onAddress,
}: {
  devices: Device[]
  revision: number
  realtimeState: RealtimeState
  realtimeLastSyncAt: Date | null
  toast?: { notice: (message: string) => void; error: (message: string) => void }
  /** Writes the tab into the address through the app's router, so Back steps stay countable. */
  onAddress?: (search: string) => void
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
  const pageMemory = useContext(PageMemory)
  // The All events filters, kept while this page stays open and for Back: a visit
  // to another tab or another page and back finds them as they were.
  const filterMemory = useRef((pageMemory?.get('attendance.filters') as AttendanceFilters | undefined) ?? null)
  const listBefore = useRef(mode === 'all-events' ? pageMemory?.get('attendance.list') as ListBefore | undefined : undefined)
  const pausedMemory = useRef(false)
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
    if (onAddress) onAddress(`?${params}`)
    else window.history.pushState(window.history.state, '', `${window.location.pathname}?${params}`)
    setReviewConnectorId(values?.connectorId || null)
    setReleaseJobId(values?.jobId || null)
    setMode(next)
  }, [onAddress])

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
    'needs-review': 'Release verified punches held for identity, and review records that need more evidence. Punches that wait for an answer from HR are under All events, in “Punches ADD could not release by itself”.',
    'release-history': 'Old releases only. What you send by hand is under All events, in “Saved Oracle send runs”. Force releases are under Needs review, in “Saved checks and release runs”.',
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
            <Icon name={tab.icon} /> <span className="tab-word" data-word={tab.label}>{tab.label}</span>
          </button>
        ))}
      </nav>
      <div
        id={`attendance-${mode}-panel`}
        role="tabpanel"
        aria-labelledby={`attendance-${mode}-tab`}
      >
        {mode === 'all-events' && <AllAttendanceEvents devices={devices} revision={revision} realtimeState={realtimeState} realtimeLastSyncAt={realtimeLastSyncAt} onReviewMachine={reviewMachine} toast={safeToast} memory={filterMemory} listBefore={listBefore} paused={pausedMemory} />}
        {mode === 'needs-review' && <ManualForceRelease devices={devices} toast={safeToast} initialConnectorId={reviewConnectorId} />}
        {mode === 'needs-review' && <IdentityBacklogRelease devices={devices} toast={safeToast} />}
        {mode === 'release-history' && <AttendanceReleaseHistory devices={devices} revision={revision} toast={safeToast} initialJobId={releaseJobId} />}
        {mode === 'release-history' && <SafeAttendanceRepair devices={devices} toast={safeToast} />}
      </div>
    </div>
  )
}
