import { useLayoutEffect, useRef } from 'react'

/**
 * On a phone a row of tabs is wider than the screen. Brings the chosen tab into the row when it is
 * not fully in view. Moves only the row, never the page. `when` changes when it must look again.
 */
export function useShownTab(when: string) {
  const strip = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const row = strip.current
    const tab = row?.querySelector('[aria-selected="true"], [aria-pressed="true"]')
    if (!row || !tab) return
    const rowBox = row.getBoundingClientRect()
    const tabBox = tab.getBoundingClientRect()
    if (tabBox.left >= rowBox.left && tabBox.right <= rowBox.right) return
    row.scrollLeft += tabBox.left - rowBox.left - (rowBox.width - tabBox.width) / 2
  }, [when])
  return strip
}
