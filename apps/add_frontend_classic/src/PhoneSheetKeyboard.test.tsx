import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useRef } from 'react'
import { AnchoredLayer } from './AnchoredLayer'

function Sheet() {
  const anchor = useRef<HTMLButtonElement>(null)
  return <><button ref={anchor} type="button">Choose</button><AnchoredLayer anchorRef={anchor} mobileSheet onDismiss={() => undefined}><input aria-label="Search" /></AnchoredLayer></>
}
const viewport = (height: number) =>
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: { offsetTop: 0, offsetLeft: 0, width: 390, height, addEventListener: vi.fn(), removeEventListener: vi.fn() },
  })
beforeEach(() => {
  document.body.innerHTML = '<div id="overlay-root"></div>'
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(window, 'visualViewport'); document.body.innerHTML = '' })

const layer = () => waitFor(() => {
  const node = document.querySelector<HTMLElement>('.anchored-layer')
  expect(node?.style.visibility).toBe('visible')
  return node as HTMLElement
})

it('stands above the phone keyboard', async () => {
  viewport(508)
  render(<Sheet />)
  const node = await layer()
  expect(node.style.getPropertyValue('--anchored-bottom')).toBe('336px')
  expect(node.style.getPropertyValue('--anchored-max-height')).toBe('422px')
})

it('stays at the bottom without a keyboard, and fits a very low screen', async () => {
  viewport(844)
  render(<Sheet />)
  expect((await layer()).style.getPropertyValue('--anchored-bottom')).toBe('0px')
  cleanup()
  viewport(160)
  render(<Sheet />)
  expect((await layer()).style.getPropertyValue('--anchored-max-height')).toBe('152px')
})
