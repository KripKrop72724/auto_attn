import { useEffect, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'

/** True while the browser prints. Paper needs every loaded row, so a list that draws only the rows near the screen is drawn whole then.
 * A list that scrolls by itself loses its place on paper; `scroller` gets it back afterwards. */
export function usePrinting(scroller?: RefObject<HTMLElement | null>) {
  const [printing, setPrinting] = useState(false)
  useEffect(() => {
    // flushSync: the browser takes its picture of the page as soon as this event is over.
    let place = 0
    const start = () => {
      place = scroller?.current?.scrollTop ?? 0
      flushSync(() => setPrinting(true))
    }
    const end = () => {
      flushSync(() => setPrinting(false))
      if (scroller?.current) scroller.current.scrollTop = place
    }
    window.addEventListener('beforeprint', start)
    window.addEventListener('afterprint', end)
    return () => {
      window.removeEventListener('beforeprint', start)
      window.removeEventListener('afterprint', end)
    }
  }, [scroller])
  return printing
}
