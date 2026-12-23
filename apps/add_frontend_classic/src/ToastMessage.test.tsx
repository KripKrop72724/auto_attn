import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastMessage, WorkspaceLoading } from './App'

const letters = (count: number) => 'word '.repeat(count / 5)
const wait = (time: number) => act(() => { vi.advanceTimersByTime(time) })

const show = (kind: 'notice' | 'error', text: string) => {
  const onDismiss = vi.fn()
  const message = { kind, text }
  const view = render(<ToastMessage message={message} onDismiss={onDismiss} />)
  return { onDismiss, view, box: screen.getByRole(kind === 'error' ? 'alert' : 'status') }
}
const mouse = { pointerType: 'mouse' }

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  document.getElementById('overlay-root')?.remove()
})

describe('how long a message stays', () => {
  it.each([
    ['notice', 40, 5_000],
    ['notice', 130, 9_100],
    ['notice', 400, 20_000],
    ['error', 50, 8_000],
    ['error', 200, 14_000],
  ] as const)('a %s of %i letters leaves after %i ms', (kind, count, time) => {
    const { onDismiss } = show(kind, letters(count))
    wait(time - 10)
    expect(onDismiss).not.toHaveBeenCalled()
    wait(20)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('keeps an error while the mouse rests on it and gives the full time afterwards', () => {
    const { onDismiss, box } = show('error', 'Password confirmation failed.')
    wait(7_000)
    fireEvent.pointerEnter(box, mouse)
    wait(60_000)
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.pointerLeave(box, mouse)
    wait(7_990)
    expect(onDismiss).not.toHaveBeenCalled()
    wait(20)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('keeps an error while the keyboard is on its X, which still closes it at once', () => {
    const { onDismiss } = show('error', 'Password confirmation failed.')
    const close = screen.getByRole('button', { name: 'Dismiss notification' })
    act(() => close.focus())
    wait(60_000)
    expect(onDismiss).not.toHaveBeenCalled()
    fireEvent.click(close)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('lets a success message go, also under a resting mouse', () => {
    const { onDismiss, box } = show('notice', 'Saved.')
    fireEvent.pointerEnter(box, mouse)
    wait(5_010)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it('does not close the next message when the one before it was pressed', () => {
    const { onDismiss, view, box } = show('notice', 'First.')
    fireEvent.click(box)
    expect(box.className).toContain('is-leaving')
    view.rerender(<ToastMessage message={{ kind: 'notice', text: 'Second.' }} onDismiss={onDismiss} />)
    expect(screen.getByRole('status').className).not.toContain('is-leaving')
    wait(400)
    expect(onDismiss).not.toHaveBeenCalled()
  })
})

describe('the sign while a window is loading', () => {
  it('waits a moment, then says what opens, in the corner and not as a window', () => {
    const overlay = document.createElement('div')
    overlay.id = 'overlay-root'
    document.body.append(overlay)
    render(<WorkspaceLoading floating label="Opening device" />)
    wait(170)
    expect(screen.queryByRole('status')).toBeNull()
    wait(20)
    const sign = screen.getByRole('status')
    expect(sign.textContent).toBe('Opening device…')
    expect(overlay.contains(sign)).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
