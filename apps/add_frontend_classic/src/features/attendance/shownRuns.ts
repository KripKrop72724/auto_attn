import { useContext, useMemo, useRef } from 'react'
import { PageMemory } from '../../pageMemory'

const reloaded = () => (performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload'

/**
 * Which saved runs this page has already shown. Only a link to a run brings the
 * page to it. The run also stays in the address after a send, so Back from
 * another page and loading the page again must not move the page to it.
 */
export function useShownRuns() {
  const page = useContext(PageMemory)
  // The menu can start a new Back step while this page stays open: always the memory of the step that is on screen.
  const memory = useRef(page)
  memory.current = page
  return useMemo(() => ({
    isNew: (id: string) => !reloaded() && !memory.current?.has(`attendance.run.${id}`),
    add: (id: string) => { memory.current?.set(`attendance.run.${id}`, true) },
  }), [])
}
