import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'

configure({ asyncUtilTimeout: 15_000 })
vi.setConfig({ testTimeout: 60_000 })
afterAll(() => { configure({ asyncUtilTimeout: 1000 }); vi.resetConfig() })

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
let signedIn = false
let sessionAnswer: (() => Promise<Response>) | null = null
let sessionAsked = 0
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input)
  if (path.endsWith('/auth/session')) {
    sessionAsked += 1
    if (sessionAnswer) {
      const answer = sessionAnswer()
      return Promise.race([answer, new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError'))))])
    }
    return signedIn ? json({ username: 'operator', csrf_token: 'csrf' }) : json({ detail: 'Not signed in' }, 401)
  }
  if (path.endsWith('/auth/login')) { signedIn = true; return json({ username: 'operator', csrf_token: 'csrf' }) }
  if (path.endsWith('/auth/logout')) { signedIn = false; return json({}) }
  if (path.startsWith('/api/v1/overview')) return json({ total: 0, online: 0, offline: 0, open_alerts: 0, active_leases: 0 })
  return json({ rows: [] })
})
class EventSourceStub {
  static CLOSED = 2
  readyState = 1
  addEventListener() {}
  close() {}
}
const username = () => screen.findByLabelText('Username') as Promise<HTMLInputElement>
const password = () => screen.getByLabelText('Password') as HTMLInputElement
const signIn = async () => {
  fireEvent.change(await username(), { target: { value: 'operator' } })
  fireEvent.change(password(), { target: { value: 'test-only-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
}

beforeEach(() => {
  signedIn = false
  sessionAnswer = null
  sessionAsked = 0
  window.localStorage.clear()
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState(null, '', '/fleet')
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', EventSourceStub)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('sign-in page', () => {
  it('shows no name to a stranger, and the name again on a computer that has signed in', async () => {
    render(<App />)
    expect((await username()).value).toBe('')
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Username')))
    await signIn()
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }))
    expect((await username()).value).toBe('operator')
    await waitFor(() => expect(document.activeElement).toBe(password()))
    expect(password().value).toBe('')
    expect(JSON.stringify(window.localStorage)).not.toContain('test-only-password')
  })

  it('keeps the name for people who are signed in on the day of the update', async () => {
    signedIn = true
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    expect(window.localStorage.getItem('add:last-username')).toBe('operator')
  })

  it('works when the browser does not keep anything', async () => {
    const refuse = () => { throw new DOMException('no storage', 'SecurityError') }
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse)
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse)
    render(<App />)
    expect((await username()).value).toBe('')
    await signIn()
    expect(await screen.findByRole('heading', { name: 'Fleet', level: 1 })).toBeTruthy()
    read.mockRestore()
    write.mockRestore()
  })

  it('says “Hide password” while the button shows Hide', async () => {
    render(<App />)
    await username()
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }))
    expect(password().type).toBe('text')
    const hide = screen.getByRole('button', { name: 'Hide password' })
    expect(hide.textContent).toBe('Hide')
    expect(hide.hasAttribute('aria-pressed')).toBe(false)
  })
})

describe('signed in again in another tab', () => {
  it('opens ADD here when this tab is used again', async () => {
    render(<App />)
    await username()
    signedIn = true
    fireEvent.focus(window)
    expect(await screen.findByRole('heading', { name: 'Fleet', level: 1 })).toBeTruthy()
  })

  it('keeps the sign-in page and the typed text while nobody is signed in', async () => {
    render(<App />)
    fireEvent.change(await username(), { target: { value: 'half' } })
    const before = sessionAsked
    fireEvent.focus(window)
    await waitFor(() => expect(sessionAsked).toBe(before + 1))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect((await username()).value).toBe('half')
    expect(screen.queryByText(/Your sign-in has ended/)).toBeNull()
  })

  it('does not end a sign-in on this page with a late answer', async () => {
    render(<App />)
    await username()
    let answer: (response: Response) => void = () => {}
    sessionAnswer = () => new Promise((resolve) => { answer = resolve })
    fireEvent.focus(window)
    await signIn()
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    await act(async () => { answer(json({ detail: 'Not signed in' }, 401)); await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(screen.getByRole('heading', { name: 'Fleet', level: 1 })).toBeTruthy()
  })
})
