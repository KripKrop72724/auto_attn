import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useState } from 'react'
import { Dialog } from './App'

let now = 10_000
const scrolled: Array<{ text: string; options: unknown }> = []

function Window({ onClose, initialError = '' }: { onClose: () => void; initialError?: string }) {
  const [error, setError] = useState(initialError)
  const [inner, setInner] = useState(false)
  return <Dialog titleId="edit-title" title="Edit person" onClose={onClose}>
    <div className="dialog-body">
      <label>Full name<input defaultValue="Ayesha" /></label>
      <label>Shift worker<input type="checkbox" /></label>
      <label>Password<input type="password" /></label>
      {error && <div role="alert"><i />{error}</div>}
      <button type="button" onClick={() => setError('Password confirmation failed.')}>Refuse</button>
      <button type="button" onClick={() => setError('Type the exact phrase.')}>Refuse again</button>
      <button type="button" onClick={() => setInner(true)}>Open inner</button>
      {inner && <Dialog titleId="inner-title" title="Inner window" onClose={() => setInner(false)}><div className="dialog-body"><label>Inner reason<input /></label></div></Dialog>}
    </div>
  </Dialog>
}

const dark = (name = 'Edit person') => screen.getByRole('dialog', { name }).parentElement as HTMLElement

beforeEach(() => {
  now = 10_000
  scrolled.length = 0
  document.body.innerHTML = '<div id="root"></div><div id="overlay-root"></div>'
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value(this: HTMLElement, options: unknown) { scrolled.push({ text: this.textContent || '', options }) },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  document.body.innerHTML = ''
})

describe('a refusal in a window', () => {
  it('is brought into view when it appears and when only its words change', async () => {
    render(<Window onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Refuse' }))
    await waitFor(() => expect(scrolled).toEqual([{ text: 'Password confirmation failed.', options: { block: 'center' } }]))
    fireEvent.click(screen.getByRole('button', { name: 'Refuse again' }))
    await waitFor(() => expect(scrolled.at(-1)).toEqual({ text: 'Type the exact phrase.', options: { block: 'center' } }))
  })

  it('does not move the window for a message that is there from the start', async () => {
    render(<Window onClose={vi.fn()} initialError="Already here." />)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(scrolled).toEqual([])
  })

  it('works in a browser that cannot scroll to an element', async () => {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    render(<Window onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Refuse' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.getByRole('alert').textContent).toBe('Password confirmation failed.')
  })
})

describe('a press beside a window', () => {
  it('closes an untouched window, but not as the second press of a double click', () => {
    const onClose = vi.fn()
    render(<Window onClose={onClose} />)
    now += 180
    // The press is swallowed, so the typing place is not lost either.
    expect(fireEvent.mouseDown(dark())).toBe(false)
    expect(onClose).not.toHaveBeenCalled()
    now += 600
    fireEvent.mouseDown(dark())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['typed', () => fireEvent.input(screen.getByLabelText('Full name'), { target: { value: 'Ayesha Khan' } })],
    ['ticked', () => fireEvent.click(screen.getByLabelText('Shift worker'))],
  ])('keeps a window open once something is %s; Escape and the X still close it', (_name, change) => {
    const onClose = vi.fn()
    render(<Window onClose={onClose} />)
    now += 5_000
    change()
    fireEvent.mouseDown(dark())
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('does not count a password, which the browser often fills in by itself', () => {
    const onClose = vi.fn()
    render(<Window onClose={onClose} />)
    now += 5_000
    fireEvent.input(screen.getByLabelText('Password'), { target: { value: 'filled-by-browser' } })
    fireEvent.mouseDown(dark())
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not lock the outer window when something is typed in an inner one', () => {
    const onClose = vi.fn()
    render(<Window onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: 'Open inner' }))
    now += 5_000
    fireEvent.input(screen.getByLabelText('Inner reason'), { target: { value: 'A reason' } })
    fireEvent.mouseDown(dark('Inner window'))
    expect(screen.getByRole('dialog', { name: 'Inner window' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Inner window' })).toBeNull()
    fireEvent.mouseDown(dark())
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
