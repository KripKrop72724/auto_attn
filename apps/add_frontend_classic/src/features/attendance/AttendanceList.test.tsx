import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent } from '../../types'
import { AttendanceList, VIRTUAL_FROM } from './AttendanceList'

// Newest first; a longer list keeps the same first rows and adds older ones at its end, as "Load older events" does.
const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ id: 1000 - index, event_uid: `punch-${1000 - index}` }) as AttendanceEvent)
const renderRow = (row: AttendanceEvent) => <article key={row.event_uid} data-punch={row.id}>{row.id}</article>
const settle = () => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 30)) })

/**
 * A test page has no layout. This gives the workspace a screen 800 px high,
 * scrolled to `top`, and every row a height: `wholeHeight` in the page (a
 * fraction, as a browser lays rows out) and the same in whole pixels to
 * offsetHeight, which is what the virtual list reads.
 */
const originalScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo')
function layout({ top, wholeHeight }: { top: number; wholeHeight: number }) {
  let scrollTop = top
  const scrollTo = vi.fn((options: ScrollToOptions) => { if (typeof options?.top === 'number') scrollTop = options.top })
  Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, writable: true, value: scrollTo })
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('app-workspace') ? scrollTop : 0
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('app-workspace')) return 800
    return this.tagName === 'ARTICLE' || this.classList.contains('attendance-virtual-row') ? Math.round(wholeHeight) : 0
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    // Whole rows follow each other from the top of the list, which starts where the scrolled content starts.
    const whole = this.tagName === 'ARTICLE' && this.parentElement?.classList.contains('attendance-rows')
    const index = whole ? Array.from(this.parentElement!.children).indexOf(this) : -1
    const y = whole ? index * wholeHeight - scrollTop : this.classList.contains('attendance-rows') ? -scrollTop : 0
    const height = whole ? wholeHeight : 0
    return { x: 0, y, top: y, bottom: y + height, left: 0, right: 0, width: 0, height, toJSON: () => ({}) } as DOMRect
  })
  return { scrollTo, scrollTop: () => scrollTop }
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (originalScrollTo) Object.defineProperty(Element.prototype, 'scrollTo', originalScrollTo)
  else delete (Element.prototype as { scrollTo?: unknown }).scrollTo
})

describe('Attendance list: turning virtual under a scrolled page', () => {
  it('keeps the page where it is when the list reaches the size from which it is virtual', async () => {
    const page = layout({ top: 9000, wholeHeight: 76 })
    const view = render(<div className="app-workspace"><AttendanceList rows={rows(100)} renderRow={renderRow} /></div>)
    expect(view.container.querySelectorAll('article')).toHaveLength(100)

    // "Load older events" sits at the bottom of the list: the page is scrolled when the next hundred arrive.
    view.rerender(<div className="app-workspace"><AttendanceList rows={rows(VIRTUAL_FROM)} renderRow={renderRow} /></div>)
    await settle()
    expect(view.container.querySelector('.attendance-rows')?.classList.contains('is-virtual')).toBe(true)
    // The virtual list starts from where the page is. It never sends the page back to its top.
    expect(page.scrollTo).toHaveBeenCalled()
    for (const [options] of page.scrollTo.mock.calls) expect(options.top).toBe(9000)
    expect(page.scrollTop()).toBe(9000)
    // The rows around that place are the ones in the page, not the first rows of the list.
    const shown = Array.from(view.container.querySelectorAll<HTMLElement>('.attendance-virtual-row')).map((row) => Number(row.dataset.index))
    expect(Math.min(...shown)).toBeGreaterThan(90)
    expect(shown).toContain(118)
  })

  it('places every row it has already shown at the height it really has, so the same rows stay on screen', async () => {
    // Rows with a "Why held" line are far taller than the plain 76 px the list assumes for a row it has not seen.
    const page = layout({ top: 12000, wholeHeight: 161.6 })
    const view = render(<div className="app-workspace"><AttendanceList rows={rows(100)} renderRow={renderRow} /></div>)
    // At 12,000 px the row on screen is number 74 (74 x 161.6 = 11,958).
    view.rerender(<div className="app-workspace"><AttendanceList rows={rows(VIRTUAL_FROM)} renderRow={renderRow} /></div>)
    await settle()

    const placed = (index: number) => {
      const row = view.container.querySelector<HTMLElement>(`.attendance-virtual-row[data-index="${index}"]`)
      return row ? Number(/translateY\(([-\d.]+)px\)/.exec(row.style.transform)?.[1]) : null
    }
    // In whole pixels, as the virtual list counts: 74 rows of 162 px.
    expect(placed(74)).toBe(74 * 162)
    // The 0.4 px each of the 74 rows above gained is taken into the scroll position: row 74 stays where it was on screen.
    expect(page.scrollTo.mock.calls.at(-1)?.[0].top).toBeCloseTo(12000 + 74 * 0.4, 5)
    expect(placed(74)! - page.scrollTop()).toBeCloseTo(74 * 161.6 - 12000, 5)
    // The list is as tall as its seen rows really are, plus the plain height for the hundred not seen yet.
    expect(view.container.querySelector<HTMLElement>('.attendance-rows')?.style.height).toBe(`${100 * 162 + 100 * 76}px`)
  })

  it('does the same again each time a list that shrank grows long once more', async () => {
    const page = layout({ top: 5000, wholeHeight: 76 })
    const view = render(<div className="app-workspace"><AttendanceList rows={rows(VIRTUAL_FROM)} renderRow={renderRow} /></div>)
    await settle()
    view.rerender(<div className="app-workspace"><AttendanceList rows={rows(120)} renderRow={renderRow} /></div>)
    await settle()
    expect(view.container.querySelectorAll('article')).toHaveLength(120)
    page.scrollTo.mockClear()

    view.rerender(<div className="app-workspace"><AttendanceList rows={rows(VIRTUAL_FROM + 20)} renderRow={renderRow} /></div>)
    await settle()
    expect(page.scrollTo).toHaveBeenCalled()
    for (const [options] of page.scrollTo.mock.calls) expect(options.top).toBe(5000)
  })

  it('renders every row of a short list, and of any list on a page with no workspace to scroll in', () => {
    const short = render(<div className="app-workspace"><AttendanceList rows={rows(VIRTUAL_FROM - 1)} renderRow={renderRow} /></div>)
    expect(short.container.querySelectorAll('article')).toHaveLength(VIRTUAL_FROM - 1)
    expect(short.container.querySelector('.is-virtual')).toBeNull()
    short.unmount()
    const bare = render(<AttendanceList rows={rows(VIRTUAL_FROM + 5)} renderRow={renderRow} />)
    expect(bare.container.querySelectorAll('article')).toHaveLength(VIRTUAL_FROM + 5)
  })
})
