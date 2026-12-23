import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useRealtime, type RealtimeTopic } from './realtime'

class Stream extends EventTarget {
  static CLOSED = 2
  static latest: Stream
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  onerror: (() => void) | null = null
  close = vi.fn()
  constructor() { super(); Stream.latest = this }
}

const emit = (name: string, data?: unknown) =>
  Stream.latest.dispatchEvent(data === undefined ? new Event(name) : new MessageEvent(name, { data: JSON.stringify(data) }))
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms) })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('EventSource', Stream)
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('opening the live link', () => {
  it('skips only the greeting of the first link, never a later lost-news signal', () => {
    const topics = vi.fn()
    renderHook(() => useRealtime(true, topics))
    act(() => { Stream.latest.onopen?.(); emit('resync', { generation: 'g' }) })
    pass(200)
    expect(topics).not.toHaveBeenCalled()
    act(() => { emit('resync', { reason: 'overflow' }) })
    pass(200)
    expect(topics).toHaveBeenCalledExactlyOnceWith(new Set(['resync']))
  })

  it('still reloads when the link needs more than five seconds, and when it opens again', () => {
    const topics = vi.fn()
    renderHook(() => useRealtime(true, topics))
    pass(6_000)
    act(() => { Stream.latest.onopen?.() })
    pass(200)
    expect(topics).toHaveBeenCalledExactlyOnceWith(new Set(['resync']))
    act(() => { Stream.latest.onerror?.(); Stream.latest.onopen?.() })
    pass(200)
    expect(topics).toHaveBeenCalledTimes(2)
  })
})

describe('a tab nobody looks at', () => {
  it('keeps its news until it is shown, and refreshes once a minute meanwhile', () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    const topics = vi.fn()
    renderHook(() => useRealtime(true, topics))
    act(() => { Stream.latest.onopen?.() })
    for (let second = 0; second < 50; second += 1) {
      act(() => { emit('heartbeat') })
      pass(1_000)
    }
    expect(topics).not.toHaveBeenCalled()
    pass(10_200)
    expect(topics).toHaveBeenCalledTimes(1)
    expect([...topics.mock.calls[0][0]].sort()).toEqual(['device', 'resync'])

    act(() => { emit('attendance') })
    pass(1_000)
    expect(topics).toHaveBeenCalledTimes(1)
    visibility.mockReturnValue('visible')
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    // At once, without waiting for the next message.
    expect(topics).toHaveBeenCalledTimes(2)
    expect(topics).toHaveBeenLastCalledWith(new Set(['attendance']))
    pass(500)
    expect(topics).toHaveBeenCalledTimes(2)
  })
})

describe('the shown time of the last news', () => {
  it('moves on in steps of ten seconds, while a silent link is still noticed', () => {
    const { result } = renderHook(() => useRealtime(true, vi.fn()))
    act(() => { Stream.latest.onopen?.() })
    const first = result.current.lastSyncAt
    pass(3_000)
    act(() => { emit('heartbeat') })
    expect(result.current.lastSyncAt).toBe(first)
    pass(8_000)
    act(() => { emit('heartbeat') })
    expect(result.current.lastSyncAt?.getTime()).toBe((first?.getTime() ?? 0) + 11_000)
    expect(result.current.state).toBe('live')
    pass(60_000)
    expect(result.current.state).toBe('stale')
  })
})

describe('news about people', () => {
  const only = (machine: string) => (topic: RealtimeTopic, connectorId: string) =>
    (topic === 'users' || topic === 'identity') && connectorId !== machine

  it('is passed on only for the machine that is open, or when no machine is named', () => {
    const topics = vi.fn()
    const { result } = renderHook(() => useRealtime(true, topics, only('connector-one')))
    act(() => { Stream.latest.onopen?.() })
    act(() => { emit('users', { connector_id: 'connector-two' }); emit('identity_conflict', { connector_id: 'connector-two' }) })
    pass(200)
    expect(topics).not.toHaveBeenCalled()
    expect(result.current.state).toBe('live')
    act(() => { emit('user_snapshot', { connector_id: 'connector-one' }) })
    pass(200)
    expect(topics).toHaveBeenLastCalledWith(new Set(['users']))
    act(() => { emit('identity_conflict', {}) })
    pass(200)
    expect(topics).toHaveBeenLastCalledWith(new Set(['identity']))
    // Other news is never held back by the machine it names.
    act(() => { emit('attendance', { connector_id: 'connector-two' }) })
    pass(200)
    expect(topics).toHaveBeenLastCalledWith(new Set(['attendance']))
  })

  it.each([
    ['identity_alias', 'identity'],
    ['historical_directory_identity', 'identity'],
    ['historical_current_identity', 'identity'],
    ['attendance_repair', 'attendance'],
  ])('%s reaches the page', (name, topic) => {
    const topics = vi.fn()
    renderHook(() => useRealtime(true, topics))
    act(() => { Stream.latest.onopen?.(); emit(name, { connector_id: 'connector-one' }) })
    pass(200)
    expect(topics).toHaveBeenCalledExactlyOnceWith(new Set([topic]))
  })
})
