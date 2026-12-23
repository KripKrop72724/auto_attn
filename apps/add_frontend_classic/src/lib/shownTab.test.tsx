import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useShownTab } from './shownTab'

// A test page has no layout: the row is 328 px wide and every tab stands where `places` says.
const places: Record<string, [number, number]> = {}
const layout = () => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
  const [left, right] = this.getAttribute('role') === 'tablist' ? [0, 328] : places[this.textContent || ''] || [0, 0]
  return { left, right, width: right - left, top: 0, bottom: 0, height: 0, x: left, y: 0, toJSON: () => ({}) } as DOMRect
})

function Tabs({ chosen, when = chosen }: { chosen: string; when?: string }) {
  const strip = useShownTab(when)
  return <div ref={strip} role="tablist">{Object.keys(places).map((name) => <button key={name} role="tab" aria-selected={name === chosen}>{name}</button>)}</div>
}
const row = () => screen.getByRole('tablist')

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  for (const name of Object.keys(places)) delete places[name]
})

describe('the chosen tab on a phone', () => {
  it('slides the row until the chosen tab stands in its middle', () => {
    Object.assign(places, { Overview: [0, 90], Campaigns: [340, 440] })
    layout()
    render(<Tabs chosen="Campaigns" />)
    expect(row().scrollLeft).toBe(226)
  })

  it('leaves the row alone while the chosen tab is fully in view', () => {
    Object.assign(places, { Overview: [0, 90], Campaigns: [340, 440] })
    layout()
    render(<Tabs chosen="Overview" />)
    expect(row().scrollLeft).toBe(0)
  })

  it('looks again only when it is told to, so a row pushed by hand stays', () => {
    Object.assign(places, { Jobs: [0, 90], Recovery: [240, 320] })
    layout()
    const view = render(<Tabs chosen="Recovery" when="recovery 1" />)
    expect(row().scrollLeft).toBe(0)
    places.Recovery = [300, 400]
    view.rerender(<Tabs chosen="Recovery" when="recovery 1" />)
    expect(row().scrollLeft).toBe(0)
    view.rerender(<Tabs chosen="Recovery" when="recovery 5" />)
    expect(row().scrollLeft).toBe(186)
  })
})
