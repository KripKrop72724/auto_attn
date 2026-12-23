export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public fieldErrors: Record<string, string[]> = {},
    public requestId: string | null = null,
    // Structured refusals arrive as {"detail": {"code", "message", ...extra}}.
    public code: string | null = null,
    public detail: Record<string, unknown> | null = null,
  ) {
    super(message)
    this.name = 'ApiError'
  }

  get retryable() {
    return this.status === 408 || this.status === 429 || this.status >= 500
  }
}

let csrfToken = ''

export function setCsrfToken(value: string) {
  csrfToken = value
}

// The server's refusal when the X-CSRF-Token header does not match the
// session cookie. A sign-in in another tab (for example /new beside this
// one) replaces the cookie's session, so this tab's token goes stale.
const CSRF_REFUSAL = 'Invalid CSRF token.'
export const SESSION_CHANGED_CODE = 'SESSION_CHANGED'
export const SESSION_CHANGED_MESSAGE = 'Your session changed in another tab — please retry.'
/** True when the typed administrator password was wrong. A changed session is also a 403, but then the password was never checked. */
export const passwordRejected = (error: unknown) =>
  error instanceof ApiError && error.status === 403 && error.code !== SESSION_CHANGED_CODE

const isMutation = (init: RequestInit) => Boolean(init.method && init.method.toUpperCase() !== 'GET')

// These send data but only read or sign in: pressing again is always safe.
const READS_ONLY = /\/auth\/|preview$|\/(query|search|suggest|validate-selection|reveal)$/
// After an action without an answer nobody can say whether it was done.
const noAnswer = (path: string, init: RequestInit, text: string) =>
  isMutation(init) && !READS_ONLY.test(path.split('?')[0])
    ? 'ADD did not answer. It may still have done this. Look at the page before you press again.'
    : text

const send = async (path: string, init: RequestInit) => {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  if (isMutation(init) && csrfToken) headers.set('X-CSRF-Token', csrfToken)
  try {
    return await fetch(path, { ...init, headers, credentials: 'include' })
  } catch (error) {
    // No answer reached the browser. It stays a TypeError, because callers test
    // for that. An abort is a DOMException and passes unchanged.
    if (error instanceof TypeError) throw new TypeError(noAnswer(path, init, 'ADD cannot be reached. Check your internet connection and try again.'))
    throw error
  }
}

async function isCsrfRefusal(response: Response) {
  if (response.status !== 403) return false
  try {
    const body = await response.clone().json()
    return body?.detail === CSRF_REFUSAL
  } catch {
    return false
  }
}

// Reads this browser's current session token. False when there is none.
async function refreshCsrfToken(signal?: AbortSignal | null) {
  try {
    const response = await fetch('/api/v1/auth/session', { credentials: 'include', signal: signal ?? undefined })
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('add:session-expired'))
      return false
    }
    if (!response.ok) return false
    const session = await response.json()
    if (typeof session?.csrf_token !== 'string' || !session.csrf_token) return false
    csrfToken = session.csrf_token
    return true
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    return false
  }
}

async function request<T>(path: string, init: RequestInit): Promise<T> {
  let response = await send(path, init)
  if (isMutation(init) && await isCsrfRefusal(response)) {
    // The server refuses a bad token before any handler runs, so the first
    // attempt changed nothing: read the current token and retry once.
    const refreshed = await refreshCsrfToken(init.signal)
    if (refreshed) response = await send(path, init)
    if (!refreshed || await isCsrfRefusal(response)) {
      throw new ApiError(403, SESSION_CHANGED_MESSAGE, {}, response.headers.get('x-request-id') || response.headers.get('x-correlation-id'), SESSION_CHANGED_CODE)
    }
  }
  if (!response.ok) {
    if (response.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('add:session-expired'))
    }
    let message = [502, 503, 504].includes(response.status)
      ? noAnswer(path, init, 'ADD is not answering right now. Try again in a minute.')
      : response.status === 500
        ? 'ADD could not do this. Try again. If it happens again, tell IT (error 500).'
        : `Request failed (${response.status})`
    let fieldErrors: Record<string, string[]> = {}
    let code: string | null = null
    let detail: Record<string, unknown> | null = null
    try {
      const body = await response.json()
      if (typeof body.detail === 'string') message = body.detail
      else if (body.detail && typeof body.detail === 'object' && !Array.isArray(body.detail)) {
        detail = body.detail
        if (typeof body.detail.code === 'string') code = body.detail.code
        if (typeof body.detail.message === 'string') message = body.detail.message
      } else if (Array.isArray(body.detail)) {
        const grouped: Record<string, string[]> = {}
        body.detail.forEach((item: { loc?: unknown[]; msg?: string }) => {
          const key = Array.isArray(item.loc) ? String(item.loc.at(-1) || 'form') : 'form'
          grouped[key] = [...(grouped[key] || []), item.msg || 'Invalid value']
        })
        fieldErrors = grouped
        message = Object.values(grouped).flat()[0] || message
      }
    } catch {
      // Preserve the status-based message when an upstream proxy returns HTML.
    }
    throw new ApiError(
      response.status,
      message,
      fieldErrors,
      response.headers.get('x-request-id') || response.headers.get('x-correlation-id'),
      code,
      detail,
    )
  }
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

// The web server gives up after 60 s. An answer that is not here after 90 s will not come.
const READ_LIMIT_MS = 90_000

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  // An action has no limit: nobody could tell whether ADD did it, and nothing may be sent twice.
  if (isMutation(init)) return request<T>(path, init)
  const caller = init.signal
  const limit = new AbortController()
  let late = false
  const timer = setTimeout(() => { late = true; limit.abort() }, READ_LIMIT_MS)
  const cancel = () => { clearTimeout(timer); limit.abort(caller?.reason) }
  if (caller?.aborted) cancel()
  else caller?.addEventListener('abort', cancel, { once: true })
  try {
    return await request<T>(path, { ...init, signal: limit.signal })
  } catch (error) {
    if (late) throw new TypeError('ADD did not answer. Check the connection and try again.')
    throw error
  } finally {
    clearTimeout(timer)
    caller?.removeEventListener('abort', cancel)
  }
}

export function queryString(values: Record<string, string | number | boolean | null | undefined>) {
  const params = new URLSearchParams()
  Object.entries(values).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  })
  const value = params.toString()
  return value ? `?${value}` : ''
}
