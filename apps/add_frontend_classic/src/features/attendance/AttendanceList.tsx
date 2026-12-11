import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import type { AttendanceEvent } from '../../types'

/** From this many loaded punches only the rows near the screen are kept in the page. */
export const VIRTUAL_FROM = 200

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
  const virtual = rows.length >= VIRTUAL_FROM && scroller !== null
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller,
    estimateSize: () => 76,
    overscan: 12,
    scrollMargin: margin,
    enabled: virtual,
    getItemKey: (index) => rows[index]?.event_uid ?? index,
  })

  useLayoutEffect(() => {
    setScroller(hostRef.current?.closest<HTMLElement>('.app-workspace') ?? null)
  }, [])

  // Filters, chips and the release panel above the list grow and shrink; the
  // list's distance from the top of the scrolled content moves with them.
  useLayoutEffect(() => {
    const host = hostRef.current
    if (!virtual || !host || !scroller) return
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
  }, [scroller, virtual])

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
