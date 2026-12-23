import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HOLD_IN_VIEW_MS, holdInView } from './holdInView'

let grow: () => void
let watching: boolean
const element = () => {
  const node = document.body.appendChild(document.createElement('section'))
  node.scrollIntoView = vi.fn()
  return node
}
beforeEach(() => {
  vi.useFakeTimers()
  watching = false
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { grow = () => { if (watching) callback() } }
    observe() { watching = true }
    disconnect() { watching = false }
  })
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren() })

it('brings the part back when something above it loads later, and lets go after a few seconds', () => {
  const node = element(); holdInView(node)
  expect(node.scrollIntoView).toHaveBeenCalledTimes(1)
  grow(); expect(node.scrollIntoView).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(HOLD_IN_VIEW_MS); grow()
  expect(node.scrollIntoView).toHaveBeenCalledTimes(2)
})

it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])('never pulls the page back after the person used it (%s)', (name) => {
  const node = element(); holdInView(node)
  window.dispatchEvent(new Event(name)); grow()
  expect(node.scrollIntoView).toHaveBeenCalledTimes(1)
})

it('lets go when the page is left', () => {
  const node = element(); const stop = holdInView(node)
  stop(); grow()
  expect(node.scrollIntoView).toHaveBeenCalledTimes(1)
})

it('waits for a page in a background tab until somebody looks at it', () => {
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const node = element(); holdInView(node)
  vi.advanceTimersByTime(HOLD_IN_VIEW_MS * 5)
  hidden.mockReturnValue(false); document.dispatchEvent(new Event('visibilitychange')); grow()
  expect(node.scrollIntoView).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(HOLD_IN_VIEW_MS); grow()
  expect(node.scrollIntoView).toHaveBeenCalledTimes(2)
})
