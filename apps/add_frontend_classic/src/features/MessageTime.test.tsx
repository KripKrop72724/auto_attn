// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useToast } from '../App'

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
  const { result } = renderHook(() => useToast())
  act(() => result.current[kind]('x'.repeat(letters)))
  act(() => { vi.advanceTimersByTime(time - 1) })
  expect(result.current.toast?.text).toHaveLength(letters)
  act(() => { vi.advanceTimersByTime(1) })
  expect(result.current.toast).toBeNull()
})
