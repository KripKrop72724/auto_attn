import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, SESSION_CHANGED_CODE, setCsrfToken } from './api'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const csrfRefusal = () => json({ detail: 'Invalid CSRF token.' }, 403)
const sentToken = (call: unknown[]) => new Headers((call[1] as RequestInit).headers).get('X-CSRF-Token')

afterEach(() => {
  vi.unstubAllGlobals()
  setCsrfToken('')
})

describe('stale CSRF token after a sign-in in another tab', () => {
  it('reads the current session token and retries the action once', async () => {
    setCsrfToken('old-token')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(csrfRefusal())
      .mockResolvedValueOnce(json({ authenticated: true, username: 'admin', csrf_token: 'new-token' }))
      .mockResolvedValueOnce(json({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(api('/api/v1/alerts/4/acknowledge', { method: 'POST', body: '{}' })).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(sentToken(fetchMock.mock.calls[0])).toBe('old-token')
    expect(String(fetchMock.mock.calls[1][0])).toBe('/api/v1/auth/session')
    expect(fetchMock.mock.calls[2][0]).toBe('/api/v1/alerts/4/acknowledge')
    expect(sentToken(fetchMock.mock.calls[2])).toBe('new-token')
    expect((fetchMock.mock.calls[2][1] as RequestInit).body).toBe('{}')
  })

  it('says the session changed when the retry is refused too, and never retries twice', async () => {
    setCsrfToken('old-token')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(csrfRefusal())
      .mockResolvedValueOnce(json({ authenticated: true, username: 'admin', csrf_token: 'new-token' }))
      .mockResolvedValueOnce(csrfRefusal())
    vi.stubGlobal('fetch', fetchMock)
    const failure = await api('/api/v1/auth/logout', { method: 'POST', body: '{}' }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ApiError)
    expect((failure as ApiError).code).toBe(SESSION_CHANGED_CODE)
    expect((failure as ApiError).message).toBe('Your session changed in another tab — please retry.')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('does not retry other 403 refusals or reads', async () => {
    setCsrfToken('token')
    const fetchMock = vi.fn().mockResolvedValue(json({ detail: { code: 'STEP_UP_FAILED', message: 'Password incorrect.' } }, 403))
    vi.stubGlobal('fetch', fetchMock)
    const failure = await api('/api/v1/alerts/4/resolve', { method: 'POST', body: '{}' }).catch((error: unknown) => error)
    expect((failure as ApiError).code).toBe('STEP_UP_FAILED')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fetchMock.mockResolvedValue(csrfRefusal())
    await expect(api('/api/v1/alerts')).rejects.toThrow('Invalid CSRF token.')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
