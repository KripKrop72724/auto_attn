import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from './api'

const page = (status: number, body = '<html>Bad gateway</html>', type = 'text/html') =>
  new Response(body, { status, headers: { 'Content-Type': type } })
const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('it worked') }, (error: unknown) => error as Error)
const post = { method: 'POST', body: '{}' }
const UNKNOWN = 'ADD did not answer. It may still have done this. Look at the page before you press again.'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('words when ADD gives no answer', () => {
  it('tells a lost read or sign-in apart from a lost action', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    for (const [path, init] of [['/api/v1/alerts', undefined], ['/api/v1/auth/login', post], ['/api/v2/attendance-direct-ords/preview', post]] as const) {
      const error = await failure(api(path, init))
      expect(error).toBeInstanceOf(TypeError)
      expect(error.message).toBe('ADD cannot be reached. Check your internet connection and try again.')
    }
    const action = await failure(api('/api/v1/alerts/4/acknowledge', post))
    expect(action).toBeInstanceOf(TypeError)
    expect(action.message).toBe(UNKNOWN)
  })

  it('leaves a cancelled request as it is', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('gone', 'AbortError')))
    expect(await failure(api('/api/v1/alerts'))).toMatchObject({ name: 'AbortError', message: 'gone' })
  })

  it.each([502, 503, 504])('explains a bare %i', async (status) => {
    vi.stubGlobal('fetch', vi.fn(async () => page(status)))
    const read = await failure(api('/api/v1/alerts'))
    expect(read).toBeInstanceOf(ApiError)
    expect((read as ApiError).status).toBe(status)
    expect(read.message).toBe('ADD is not answering right now. Try again in a minute.')
    expect((await failure(api('/api/v1/alerts/4/acknowledge', post))).message).toBe(UNKNOWN)
  })

  it('explains a bare 500, and keeps the words ADD itself sends', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => page(500, 'Internal Server Error')))
    expect((await failure(api('/api/v1/alerts'))).message).toBe('ADD could not do this. Try again. If it happens again, tell IT (error 500).')
    vi.stubGlobal('fetch', vi.fn(async () => page(503, JSON.stringify({ detail: 'Delivery figures are not ready.' }), 'application/json')))
    expect((await failure(api('/api/v1/overview'))).message).toBe('Delivery figures are not ready.')
  })
})

describe('time limit of a read', () => {
  // Like a browser: no answer, until the request is cancelled.
  const silent = () => vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  }))

  it('ends after 90 seconds with a sentence, not before', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', silent())
    let ended: Error | null = null
    void failure(api('/api/v1/attendance')).then((error) => { ended = error })
    await vi.advanceTimersByTimeAsync(89_999)
    expect(ended).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(ended).toBeInstanceOf(TypeError)
    expect((ended as unknown as Error).message).toBe('ADD did not answer. Check the connection and try again.')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('ends an answer that stops half way', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init: RequestInit) => ({
      ok: true, status: 200,
      json: () => new Promise((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
    })))
    const ended = failure(api('/api/v1/devices'))
    await vi.advanceTimersByTimeAsync(90_000)
    expect((await ended).message).toBe('ADD did not answer. Check the connection and try again.')
  })

  it('cancels at once when the page asks for it and leaves no clock behind', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', silent())
    const caller = new AbortController()
    const ended = failure(api('/api/v1/attendance', { signal: caller.signal }))
    await vi.advanceTimersByTimeAsync(10)
    caller.abort()
    expect(vi.getTimerCount()).toBe(0)
    expect((await ended).name).toBe('AbortError')
  })

  it('never ends an action and never sends it twice', async () => {
    vi.useFakeTimers()
    const fetchMock = silent()
    vi.stubGlobal('fetch', fetchMock)
    let settled = false
    void api('/api/v1/alerts/4/acknowledge', post).then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(600_000)
    expect(settled).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
