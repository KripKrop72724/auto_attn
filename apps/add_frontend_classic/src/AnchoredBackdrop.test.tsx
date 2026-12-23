import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnchoredLayer } from './AnchoredLayer'

function Harness({ onBehind }: { onBehind: () => void }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  return <>
    <button type="button" onClick={onBehind}>Sign out</button>
    <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>Open actions</button>
    {open && <AnchoredLayer anchorRef={triggerRef} mobileSheet onDismiss={() => setOpen(false)}><div role="menu">Phone menu</div></AnchoredLayer>}
  </>
}

const width = (phone: boolean) => vi.stubGlobal('matchMedia', vi.fn((query: string) => ({ matches: phone && query === '(max-width: 760px)', addEventListener: vi.fn(), removeEventListener: vi.fn() })))

describe('the dark layer behind an open phone menu', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="root"><div id="test-app"></div></div><div id="overlay-root"></div>'
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
  })

  it('takes the whole tap: it closes on the click and not before, and nothing behind it is pressed', async () => {
    width(true)
    const behind = vi.fn()
    render(<Harness onBehind={behind} />, { container: document.getElementById('test-app') as HTMLElement })
    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))
    const layer = await waitFor(() => {
      const found = document.querySelector<HTMLElement>('#overlay-root > .anchored-backdrop')
      expect(found).toBeTruthy()
      return found as HTMLElement
    })

    fireEvent.pointerDown(layer)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(layer)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.querySelector('.anchored-backdrop')).toBeNull()
    expect(behind).not.toHaveBeenCalled()
  })

  it('does not exist on a computer, where a press beside the menu closes it at once', async () => {
    width(false)
    render(<Harness onBehind={() => {}} />, { container: document.getElementById('test-app') as HTMLElement })
    fireEvent.click(screen.getByRole('button', { name: 'Open actions' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(document.querySelector('.anchored-backdrop')).toBeNull()
    fireEvent.pointerDown(document.getElementById('root') as HTMLElement)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
