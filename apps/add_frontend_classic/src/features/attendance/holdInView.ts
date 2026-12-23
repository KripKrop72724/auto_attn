/** Longest time a part of the page is held in view while the parts above it are still loading. */
export const HOLD_IN_VIEW_MS = 8000

/**
 * Brings `element` to the top of the page and keeps it there while the parts
 * above it are still loading and would push it down again. It lets go as soon
 * as the person scrolls, presses or types, and after a few seconds at the
 * latest. The seconds count only while the page is on the screen: a page opened
 * in a background tab is laid out when somebody looks at it. Returns the
 * function that lets go.
 */
export function holdInView(element: HTMLElement | null): () => void {
  const show = () => element?.scrollIntoView?.({ block: 'start', behavior: 'instant' })
  show()
  if (!element || typeof ResizeObserver === 'undefined') return () => undefined
  const observer = new ResizeObserver(show)
  for (let node: HTMLElement | null = element; node; node = node.parentElement) observer.observe(node)
  const moves = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
  let timer: ReturnType<typeof setTimeout> | undefined
  const count = () => { if (!document.hidden && timer === undefined) timer = setTimeout(stop, HOLD_IN_VIEW_MS) }
  const stop = () => {
    observer.disconnect()
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', count)
    moves.forEach((name) => window.removeEventListener(name, stop, true))
  }
  count()
  document.addEventListener('visibilitychange', count)
  moves.forEach((name) => window.addEventListener(name, stop, { capture: true, passive: true }))
  return stop
}
