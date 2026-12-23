import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useRealtime } from './realtime'

class Stream extends EventTarget {
  static CLOSED = 2
  static instances: Stream[] = []
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  onerror: (() => void) | null = null
  close = vi.fn(() => { this.readyState = Stream.CLOSED })
  constructor() { super(); Stream.instances.push(this) }
  refuse() { this.readyState = Stream.CLOSED; this.onerror?.() }
}
const latest = () => Stream.instances[Stream.instances.length - 1]

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); Stream.instances = [] })

it('tries a refused link again at every timer round, also when a round comes a moment early', () => {
  vi.useFakeTimers()
  vi.stubGlobal('EventSource', Stream)
  const { result } = renderHook(() => useRealtime(true, vi.fn()))
  act(() => { latest().onopen?.(); latest().refuse() })
  act(() => { vi.advanceTimersByTime(30_000) })
  expect(Stream.instances).toHaveLength(2)
  act(() => { latest().refuse() })
  // The next round comes 5 ms early by the clock.
  vi.setSystemTime(Date.now() - 5)
  act(() => { vi.advanceTimersByTime(30_000) })
  expect(Stream.instances).toHaveLength(3)
  act(() => { latest().onopen?.() })
  expect(result.current.state).toBe('live')
  // Coming back to the window again and again opens no further link.
  act(() => { latest().refuse(); for (let i = 0; i < 5; i += 1) window.dispatchEvent(new Event('focus')) })
  expect(Stream.instances).toHaveLength(3)
})
