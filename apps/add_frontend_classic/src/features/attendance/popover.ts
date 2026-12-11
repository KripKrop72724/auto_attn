// What the Attendance popovers (machines, filters) share. They are portalled
// to the end of the page, next to the dialogs, so the keyboard does not reach
// them by itself: focus is moved in when one opens and Tab stays inside it
// until it is closed.

import { useEffect, type RefObject } from 'react'

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'

/** The controls of a popover the keyboard can reach, in order. What a closed "details" holds is left out. */
export const popoverControls = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter((control) => !control.closest('details:not([open]) > :not(summary)'))

/**
 * Moves focus into an open popover and keeps Tab inside it.
 *
 * The layer is placed first and shown after (AnchoredLayer), and a browser
 * ignores focus() on an element that is still hidden: focus is given one turn
 * later. On a touch screen the popover itself takes focus, not a text box, so
 * the on-screen keyboard does not open over the sheet.
 */
export function usePopoverFocus(
  container: RefObject<HTMLElement | null>,
  /** The control to start on; the popover itself when there is none. */
  first?: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const touch = Boolean(window.matchMedia?.('(pointer: coarse)').matches)
      const target = (!touch && first?.current) || container.current
      target?.focus()
    }, 0)
    const onKeyDown = (event: KeyboardEvent) => {
      const popover = container.current
      if (event.key !== 'Tab' || !popover) return
      const controls = popoverControls(popover)
      if (!controls.length) return
      const current = document.activeElement
      const firstControl = controls[0]
      const lastControl = controls[controls.length - 1]
      // From the button that opened it, or from the popover itself, Tab goes to its first or last control.
      const outside = !(current instanceof Node) || !popover.contains(current) || current === popover
      if (event.shiftKey ? outside || current === firstControl : outside || current === lastControl) {
        event.preventDefault()
        ;(event.shiftKey ? lastControl : firstControl).focus()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [container, first])
}

/** A popover with this much room below its button shows enough of itself. */
const ROOM_WANTED = 520

/**
 * A popover opens below its button and gets the room that is left there. With
 * the page at its top the filter bar sits low on the screen and little is
 * left. Before a popover opens, the bar is brought up under the page header.
 * Not on a phone, where a popover is a sheet from the bottom of the screen.
 */
export function makeRoomBelow(trigger: HTMLElement | null) {
  if (!trigger || window.matchMedia?.('(max-width: 760px)').matches) return
  if (window.innerHeight - trigger.getBoundingClientRect().bottom >= ROOM_WANTED) return
  const bar = trigger.closest<HTMLElement>('.attendance-sticky')
  const marker = bar?.previousElementSibling
  // Already as high as it goes: the bar is held under the header and its marker has scrolled past it.
  if (!bar || !marker || marker.getBoundingClientRect().top < bar.getBoundingClientRect().top - 1) return
  marker.scrollIntoView?.({ block: 'start', behavior: 'instant' })
}
