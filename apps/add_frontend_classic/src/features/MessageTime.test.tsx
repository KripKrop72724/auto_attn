// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ToastMessage } from '../App'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers() })

// The longer a message is, the longer it stays: people must be able to read it to the end.
it.each([
  ['a short message', 'notice', 40, 5_000],
  ['a short problem', 'error', 40, 8_000],
  ['a long message', 'notice', 130, 9_100],
  ['a long problem', 'error', 200, 14_000],
  ['a very long message', 'notice', 400, 20_000],
] as const)('%s stays long enough to be read', (_name, kind, letters, time) => {
  const onDismiss = vi.fn()
  render(<ToastMessage message={{ kind, text: 'x'.repeat(letters) }} onDismiss={onDismiss} />)
  act(() => { vi.advanceTimersByTime(time - 1) })
  expect(onDismiss).not.toHaveBeenCalled()
  act(() => { vi.advanceTimersByTime(1) })
  expect(onDismiss).toHaveBeenCalledTimes(1)
})
