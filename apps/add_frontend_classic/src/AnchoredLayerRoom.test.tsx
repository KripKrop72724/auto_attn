import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { AnchoredLayer } from './AnchoredLayer'

function Harness() {
  const button = useRef<HTMLButtonElement>(null)
  return <><button ref={button} type="button">All machines</button><AnchoredLayer anchorRef={button} onDismiss={vi.fn()}><div>List</div></AnchoredLayer></>
}

describe('a list whose button was scrolled out of the window', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
  })

  it.each([['above', -300], ['below', 1000]])('keeps the whole list in the window: button %s', (_where, top) => {
    vi.stubGlobal('innerWidth', 800)
    vi.stubGlobal('innerHeight', 700)
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false })))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => (
      { x: 100, y: top, top, bottom: top + 40, left: 100, right: 270, width: 170, height: 40, toJSON: () => ({}) }
    ))
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 900 })
    render(<Harness />)
    fireEvent(window, new Event('resize'))
    const layer = screen.getByText('List').closest('.anchored-layer') as HTMLElement
    expect(layer.style.top).toBe('12px')
    expect(layer.style.getPropertyValue('--anchored-max-height')).toBe('676px')
  })
})
