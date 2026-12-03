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

const isMutation = (init: RequestInit) => Boolean(init.method && init.method.toUpperCase() !== 'GET')

const send = (path: string, init: RequestInit) => {
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  if (isMutation(init) && csrfToken) headers.set('X-CSRF-Token', csrfToken)
  return fetch(path, { ...init, headers, credentials: 'include' })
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

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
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
    let message = `Request failed (${response.status})`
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

export function queryString(values: Record<string, string | number | boolean | null | undefined>) {
  const params = new URLSearchParams()
  Object.entries(values).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value))
  })
  const value = params.toString()
  return value ? `?${value}` : ''
}
