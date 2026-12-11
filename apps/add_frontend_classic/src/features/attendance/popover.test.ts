import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeRoomBelow, popoverControls } from './popover'

/** A filter bar in a page: the marker that shows where the bar starts, the bar, and a button in it. */
function bar({ markerTop, barTop, buttonBottom }: { markerTop: number; barTop: number; buttonBottom: number }) {
  document.body.innerHTML = '<div class="marker"></div><div class="attendance-sticky"><button type="button">Filters</button></div>'
  const marker = document.querySelector<HTMLElement>('.marker')!
  const sticky = document.querySelector<HTMLElement>('.attendance-sticky')!
  const button = document.querySelector<HTMLButtonElement>('button')!
  const at = (top: number, bottom = top) => ({ top, bottom } as DOMRect)
  vi.spyOn(marker, 'getBoundingClientRect').mockReturnValue(at(markerTop))
  vi.spyOn(sticky, 'getBoundingClientRect').mockReturnValue(at(barTop))
  vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(at(buttonBottom - 36, buttonBottom))
  const scrolled = vi.fn()
  marker.scrollIntoView = scrolled
  return { button, scrolled }
}

afterEach(() => {
  document.body.innerHTML = ''
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Attendance popovers', () => {
  it('brings the filter bar up under the page header when a popover would get little room below its button', () => {
    vi.stubGlobal('innerHeight', 768)
    // The page is at its top: the bar sits where the page put it, 411 px down a 768 px screen.
    const low = bar({ markerTop: 375, barTop: 375, buttonBottom: 411 })
    makeRoomBelow(low.button)
    expect(low.scrolled).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' })
  })

  it('leaves the page alone when there is room, when the bar is already as high as it goes, and on a phone', () => {
    vi.stubGlobal('innerHeight', 768)
    const roomy = bar({ markerTop: 72, barTop: 72, buttonBottom: 121 })
    makeRoomBelow(roomy.button)
    expect(roomy.scrolled).not.toHaveBeenCalled()

    // A small window with the bar held under the header: its marker has scrolled past, nothing more to gain.
    vi.stubGlobal('innerHeight', 500)
    const stuck = bar({ markerTop: -3000, barTop: 56, buttonBottom: 105 })
    makeRoomBelow(stuck.button)
    expect(stuck.scrolled).not.toHaveBeenCalled()

    // A phone shows a sheet from the bottom of the screen, whatever the place of the bar.
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(max-width: 760px)' }))
    const phone = bar({ markerTop: 375, barTop: 375, buttonBottom: 411 })
    makeRoomBelow(phone.button)
    expect(phone.scrolled).not.toHaveBeenCalled()
    makeRoomBelow(null)
  })

  it('counts as reachable what the keyboard can reach: not a disabled control, not what a closed section holds', () => {
    document.body.innerHTML = `
      <div id="popover">
        <button type="button">Close</button>
        <input type="checkbox" aria-label="Held" />
        <details><summary>Technical status</summary><div><input type="checkbox" aria-label="Pending" /></div></details>
        <details open><summary>More</summary><div><input type="checkbox" aria-label="Shown" /></div></details>
        <button type="button" disabled>Clear</button>
        <button type="button">Done</button>
      </div>`
    const names = popoverControls(document.getElementById('popover')!).map((control) => control.getAttribute('aria-label') || control.textContent)
    expect(names).toEqual(['Close', 'Held', 'Technical status', 'More', 'Shown', 'Done'])
  })
})
