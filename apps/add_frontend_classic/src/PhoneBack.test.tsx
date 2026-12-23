import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnchoredLayer } from './AnchoredLayer'
import { Dialog } from './App'
import { AppShell } from './AppShell'

/** Stands in for the part of Android browsers that hears the phone's Back. The newest open one gets it. */
class WatcherStub {
  static open: WatcherStub[] = []
  onclose: (() => void) | null = null
  constructor() { WatcherStub.open.push(this) }
  destroy() { WatcherStub.open = WatcherStub.open.filter((item) => item !== this) }
}
const phoneBack = () => act(async () => {
  const top = WatcherStub.open.at(-1)
  top?.destroy()
  top?.onclose?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
})

function Windows({ busy = false }: { busy?: boolean }) {
  const [first, setFirst] = useState(false)
  const [second, setSecond] = useState(false)
  return <>
    <button type="button" onClick={() => setFirst(true)}>Open first</button>
    {first && <Dialog titleId="first" title="First" onClose={() => { if (!busy) setFirst(false) }}><button type="button" onClick={() => setSecond(true)}>Open second</button></Dialog>}
    {second && <Dialog titleId="second" title="Second" onClose={() => setSecond(false)}><p>Text</p></Dialog>}
  </>
}
function List() {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  return <>
    <button ref={anchor} type="button" onClick={() => setOpen(true)}>Filters</button>
    {open && <AnchoredLayer anchorRef={anchor} mobileSheet onDismiss={() => setOpen(false)}><p>Sheet</p></AnchoredLayer>}
  </>
}

describe('Back on an Android phone', () => {
  beforeEach(() => {
    WatcherStub.open = []
    vi.stubGlobal('CloseWatcher', WatcherStub)
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('closes only the window on top', async () => {
    render(<Windows />)
    fireEvent.click(screen.getByRole('button', { name: 'Open first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open second' }))
    await phoneBack()
    expect(screen.queryByRole('dialog', { name: 'Second' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'First' })).toBeTruthy()
    await phoneBack()
    expect(screen.queryByRole('dialog', { name: 'First' })).toBeNull()
    expect(WatcherStub.open).toEqual([])
  })

  it('is heard again when a window refuses to close while it is sending', async () => {
    const view = render(<Windows busy />)
    fireEvent.click(screen.getByRole('button', { name: 'Open first' }))
    await phoneBack()
    expect(screen.getByRole('dialog', { name: 'First' })).toBeTruthy()
    expect(WatcherStub.open).toHaveLength(1)
    view.rerender(<Windows />)
    await phoneBack()
    expect(screen.queryByRole('dialog', { name: 'First' })).toBeNull()
  })

  it('stops listening when the window is closed with the X', () => {
    render(<Windows />)
    fireEvent.click(screen.getByRole('button', { name: 'Open first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(WatcherStub.open).toEqual([])
  })

  it('closes a list or the Filters sheet', async () => {
    render(<List />)
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }))
    expect(screen.getByText('Sheet')).toBeTruthy()
    await phoneBack()
    expect(screen.queryByText('Sheet')).toBeNull()
    expect(WatcherStub.open).toEqual([])
  })

  it('closes the More menu', async () => {
    const workspaceRef = { current: null }
    render(<AppShell workspaceRef={workspaceRef} username="operator" route="fleet" openAlertCount={0} onNavigate={() => undefined} onLogout={async () => undefined} realtimeState="live" lastSyncAt={null}><p>Page</p></AppShell>)
    fireEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(screen.getByRole('dialog', { name: 'More operations' })).toBeTruthy()
    await phoneBack()
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'More operations' })).toBeNull())
    expect(WatcherStub.open).toEqual([])
  })

  it('changes nothing in browsers without this feature', () => {
    vi.stubGlobal('CloseWatcher', undefined)
    render(<Windows />)
    fireEvent.click(screen.getByRole('button', { name: 'Open first' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'First' })).toBeNull()
  })
})
