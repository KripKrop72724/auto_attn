import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PageMemory } from '../../pageMemory'
import type { AttendanceEvent } from '../../types'
import { AttendanceList, VIRTUAL_FROM } from './AttendanceList'

// After Back a long list draws only the rows near the screen. The rows above them must keep the heights
// they had, or another punch stands where the person was reading.
const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ id: 1000 - index, event_uid: `punch-${1000 - index}` }) as AttendanceEvent)
const settle = () => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 30)) })
const originalScrollTo = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTo')

/** Every row is 162 px high in a workspace that shows 800 px; the list guesses 76 px for a row it does not know. */
function layout() {
  let scrollTop = 0
  Object.defineProperty(Element.prototype, 'scrollTo', { configurable: true, writable: true, value: (options: ScrollToOptions) => { scrollTop = options?.top ?? scrollTop } })
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(function (this: Element) { return this.classList.contains('app-workspace') ? scrollTop : 0 })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('app-workspace')) return 800
    return this.tagName === 'ARTICLE' || this.classList.contains('attendance-virtual-row') ? 162 : 0
  })
}
/** The page opens with an empty list; the answer then brings all its rows at once. Tells how tall the list is. */
const visit = async (memory: Map<string, unknown>, count: number) => {
  const page = (list: AttendanceEvent[]) => (
    <PageMemory.Provider value={memory}>
      <div className="app-workspace"><AttendanceList rows={list} renderRow={(row) => <article key={row.event_uid}>{row.id}</article>} /></div>
    </PageMemory.Provider>
  )
  const view = render(page([]))
  view.rerender(page(rows(count)))
  await settle()
  return parseInt(view.container.querySelector<HTMLElement>('.attendance-rows')?.style.height || '0', 10)
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (originalScrollTo) Object.defineProperty(Element.prototype, 'scrollTo', originalScrollTo)
  else delete (Element.prototype as { scrollTo?: unknown }).scrollTo
})

it('gives every row seen before Back the height it had', async () => {
  layout()
  const memory = new Map<string, unknown>()
  await visit(memory, 100)
  cleanup()
  expect(await visit(memory, VIRTUAL_FROM)).toBe(100 * 162 + (VIRTUAL_FROM - 100) * 76)
  cleanup()
  // Kept over a second Back too, when the list was long from the start.
  expect(await visit(memory, VIRTUAL_FROM)).toBe(100 * 162 + (VIRTUAL_FROM - 100) * 76)
  cleanup()
  // Another visit knows nothing of it.
  expect(await visit(new Map(), VIRTUAL_FROM)).toBeLessThan(100 * 162 + (VIRTUAL_FROM - 100) * 76)
})
