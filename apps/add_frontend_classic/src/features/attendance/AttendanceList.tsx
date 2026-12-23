import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { PageMemory } from '../../pageMemory'
import { usePrinting } from '../../lib/printing'
import type { AttendanceEvent } from '../../types'

/** From this many loaded punches only the rows near the screen are kept in the page. */
export const VIRTUAL_FROM = 200
/** The height taken for a row nobody has seen yet: a plain desktop row. A taller row grows when it is first seen. */
const ROW_HEIGHT = 76

type KnownHeights = {
  /** Each row's height in whole pixels, by punch: the way the virtual list measures a row itself. */
  byPunch: Map<string, number>
  /** How far the rows above the screen move when their heights become whole pixels. */
  drift: number
}
const nothingKnown: KnownHeights = { byPunch: new Map(), drift: 0 }

/**
 * The heights of the rows as they stand in the page right now. Read at the
 * moment the list turns virtual: with them every row keeps the place it had,
 * so the person stays at the rows they were reading. The virtual list counts
 * in whole pixels and the page does not; `drift` is the difference that adds
 * up over the rows above the screen, so the scroll position can take it in.
 */
function measureWhole(host: HTMLElement | null, scroller: HTMLElement | null, rows: readonly AttendanceEvent[]): KnownHeights {
  if (!host || !scroller) return nothingKnown
  const screenTop = scroller.getBoundingClientRect().top
  const byPunch = new Map<string, number>()
  let drift = 0
  Array.from(host.children).forEach((child, index) => {
    const row = rows[index]
    // offsetHeight: the whole-pixel height the virtual list reads when it first places a row.
    const height = (child as HTMLElement).offsetHeight
    if (!row || !(height > 0)) return
    byPunch.set(row.event_uid, height)
    const box = child.getBoundingClientRect()
    if (box.bottom <= screenTop) drift += height - box.height
  })
  return byPunch.size ? { byPunch, drift } : nothingKnown
}

/**
 * The rows of the list. A short list is rendered whole. A long one is
 * virtual: only the rows near the screen exist, placed inside a box as tall
 * as the whole list. The page scrolls inside the app workspace, not the
 * window, so that element is the one the virtual list measures against;
 * without it (a bare test page) every row is rendered.
 */
export function AttendanceList({ rows, renderRow }: {
  rows: AttendanceEvent[]
  renderRow: (row: AttendanceEvent) => ReactNode
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [scroller, setScroller] = useState<HTMLElement | null>(null)
  // How far the first row is from the top of the scrolled content.
  const [margin, setMargin] = useState(0)
  const printing = usePrinting()
  const virtual = rows.length >= VIRTUAL_FROM && scroller !== null && !printing
  // What the page held at the last commit: whether the list was virtual, and the rows rendered whole.
  const committed = useRef<{ virtual: boolean; whole: readonly AttendanceEvent[] }>({ virtual: false, whole: [] })
  const known = useRef<KnownHeights>(nothingKnown)
  // The heights of the rows that were on screen before Back: every row stands again where it stood.
  const pageMemory = useContext(PageMemory)
  const [heights] = useState(() => (pageMemory?.get('attendance.heights') as Map<string, number> | undefined) ?? new Map<string, number>())
  // The list is turning virtual in this render. The page still holds the whole
  // rows of the last commit: their real heights are read before they go.
  if (virtual && !committed.current.virtual) known.current = measureWhole(hostRef.current, scroller, committed.current.whole)
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller,
    estimateSize: (index) => known.current.byPunch.get(rows[index]?.event_uid) ?? heights.get(rows[index]?.event_uid) ?? ROW_HEIGHT,
    overscan: 12,
    scrollMargin: margin,
    enabled: virtual,
    // The list turns virtual under a page that is already scrolled (Load older
    // sits at the bottom). It starts from where the page is, not from the top:
    // the default of 0 would scroll the page back to its very top.
    initialOffset: () => (scroller?.scrollTop ?? 0) + known.current.drift,
    getItemKey: (index) => rows[index]?.event_uid ?? index,
  })

  useLayoutEffect(() => {
    setScroller(hostRef.current?.closest<HTMLElement>('.app-workspace') ?? null)
  }, [])
  useLayoutEffect(() => {
    committed.current = { virtual, whole: virtual ? [] : rows }
  }, [rows, virtual])
  useLayoutEffect(() => {
    const host = hostRef.current
    return () => {
      known.current.byPunch.forEach((height, punch) => heights.set(punch, height))
      measureWhole(host, scroller, committed.current.whole).byPunch.forEach((height, punch) => heights.set(punch, height))
      virtualizer.takeSnapshot().forEach((item) => heights.set(String(item.key), item.size))
      pageMemory?.set('attendance.heights', heights)
    }
  }, [heights, pageMemory, scroller, virtualizer])

  // Filters, chips and the release panel above the list grow and shrink; the
  // list's distance from the top of the scrolled content moves with them. It
  // is kept up to date for a short list too, so it is right the moment the
  // list turns virtual.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host || !scroller) return
    const measure = () => {
      const next = Math.round(host.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop)
      setMargin((current) => (current === next ? current : next))
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    const panel = host.closest('.attendance-feed-panel')
    if (panel) observer?.observe(panel)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [scroller])

  return (
    <div ref={hostRef} className={`attendance-rows ${virtual ? 'is-virtual' : ''}`} style={virtual ? { height: virtualizer.getTotalSize() } : undefined}>
      {virtual
        ? virtualizer.getVirtualItems().map((item) => (
          <div key={item.key} ref={virtualizer.measureElement} data-index={item.index} className="attendance-virtual-row" style={{ transform: `translateY(${item.start - margin}px)` }}>
            {renderRow(rows[item.index])}
          </div>
        ))
        : rows.map(renderRow)}
    </div>
  )
}
