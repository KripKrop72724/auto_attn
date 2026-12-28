import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dateTime, useToast } from '../App'
import type { Device, DeviceUser } from '../types'
import {
  CNIC_CHANGE_FINISHED_VISIBLE_MS, CNIC_CHANGE_MAX_CARDS, CNIC_CHANGE_POLL_MS, CNIC_CHANGE_WAITING_POLL_MS,
  CnicChangeProgress, CnicChangesSection, PastCnicsDialog, cnicChangePollDelay, startDateWarning, useCnicChanges,
  type CnicChangeFocus,
} from './CnicChange'
import { normalizeCnicChangeJob } from '../lib/cnicChangeApi'
import { shownStatus, statusLine } from './cnicChangeText'
import { UsersView } from './UsersWorkspace'

const ORACLE_NOT_READY = 'Oracle is not ready to correct past attendance yet. CNIC changes are still saved, and the past attendance is corrected by itself once Oracle is ready.'
const PAST_ATTENDANCE_OFF = 'Correcting past attendance is switched off on this dashboard. CNIC changes are still saved, but past attendance stays as it is until this is switched on again.'

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

const job = (overrides: Record<string, unknown> = {}) => ({
  job_id: 'job-one', connector_id: 'connector-one', device_name: 'LF-ZONE-SWAT-01', terminal_serial: 'PGB1261300035',
  user: { user_key: 'user-one', user_id: '1034', display_name: 'Hamid Khan' },
  old_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1',
  source: 'OPERATOR_EDIT', status: 'RUNNING', status_text: 'Correcting past attendance',
  detail_text: '120 of 212 punches corrected in Oracle.',
  decision: 'UPDATE', decided_by: 'StateHealthAdmin', decided_at: '2026-12-04T05:00:00Z', from_date: null,
  counts: { total: 212, updated: 118, already: 2, not_sent_yet: 3, attention: 1, remaining: 88 },
  progress_percent: 58,
  oracle: { new_cnic_in_hr: true, old_cnic_in_hr: false, old_employee_days: 0 },
  waiting: null,
  created_at: '2026-12-04T05:00:00Z', created_by: 'StateHealthAdmin', started_at: '2026-12-04T05:00:05Z',
  finished_at: null, updated_at: '2026-12-04T05:01:00Z',
  can: { decide: false, pause: true, resume: false, retry: false },
  ...overrides,
})
const finishedJob = (overrides: Record<string, unknown> = {}) => job({
  status: 'COMPLETED', status_text: 'Done', detail_text: '', progress_percent: 100, finished_at: '2026-12-04T05:02:00Z',
  counts: { total: 212, updated: 207, already: 2, not_sent_yet: 3, attention: 0, remaining: 0 },
  can: { decide: false, pause: false, resume: false, retry: false }, ...overrides,
})
const waitingJob = (overrides: Record<string, unknown> = {}) => job({
  status: 'WAITING_ORACLE', status_text: 'Waiting for Oracle', detail_text: '120 of 212 punches corrected in Oracle.',
  waiting: { code: 'ORDS_UNAVAILABLE', text: 'Oracle is not answering.', since: '2026-12-04T05:01:00Z', next_try_at: null },
  can: { decide: false, pause: true, resume: false, retry: true }, ...overrides,
})
const awaitingJob = (overrides: Record<string, unknown> = {}) => job({
  job_id: 'job-await', source: 'TERMINAL', status: 'AWAITING_DECISION', status_text: 'Waiting for your decision', detail_text: '',
  decision: 'PENDING', decided_by: null, decided_at: null, created_by: 'terminal', started_at: null, progress_percent: 0,
  user: { user_key: 'user-two', user_id: '2051', display_name: 'Sana Gul' },
  old_cnic_masked: '35202-1234111-2', new_cnic_masked: '35202-1234333-4',
  counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 },
  can: { decide: true, pause: false, resume: false, retry: false }, ...overrides,
})

type ApiState = {
  active: unknown[]
  /** Older unfinished changes, on a second page of the active list. */
  activeOlder: unknown[]
  awaiting: unknown[]
  awaitingCursor: string | null
  attention: unknown[]
  all: unknown[]
  nextCursor: string | number | null
  pageTwo: unknown[]
  summary: unknown
  details: Record<string, unknown>
  failActive: boolean
  failAll: boolean
  mutate: (path: string, body: Record<string, unknown>) => Response | undefined | Promise<Response>
}

/**
 * A small stand-in for the CNIC change API. Tests change `state` to move time
 * on. Lists are answered the way the dashboard's route does (zk_add/
 * cnic_change_api.py, docs/cnic-change.md "Answers"): {rows, next_cursor}.
 */
function stubApi(initial: Partial<ApiState> = {}, extra?: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined) {
  const state: ApiState = {
    active: [], activeOlder: [], awaiting: [], awaitingCursor: null, attention: [], all: [], nextCursor: null, pageTwo: [],
    summary: { oracle_ready: true }, details: {}, failActive: false, failAll: false, mutate: () => undefined, ...initial,
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    const url = new URL(path, 'https://add.test')
    const other = extra?.(path, init)
    if (other) return other
    if (url.pathname === '/api/v2/cnic-changes/summary') return response(state.summary)
    if (url.pathname === '/api/v2/cnic-changes') {
      const which = url.searchParams.get('state')
      if (which === 'active') {
        if (state.failActive) return response({ detail: 'down' }, 503)
        if (url.searchParams.has('cursor')) return response({ rows: state.activeOlder, next_cursor: null })
        return response({ rows: state.active, next_cursor: state.activeOlder.length ? 'older' : null })
      }
      if (which === 'awaiting') return response({ rows: state.awaiting, next_cursor: state.awaitingCursor })
      if (which === 'attention') return response({ rows: state.attention, next_cursor: null })
      if (state.failAll) return response({ detail: 'down' }, 503)
      return url.searchParams.has('cursor')
        ? response({ rows: state.pageTwo, next_cursor: null })
        : response({ rows: state.all, next_cursor: state.nextCursor })
    }
    if (url.pathname.startsWith('/api/v2/cnic-changes/')) {
      const [jobId, action] = url.pathname.slice('/api/v2/cnic-changes/'.length).split('/')
      if (action && init?.method === 'POST') {
        return state.mutate(path, JSON.parse(String(init.body))) || response({ job: state.details[jobId] || job({ job_id: jobId }) })
      }
      const detail = state.details[jobId]
      return detail ? response(detail) : response({ detail: 'CNIC_CHANGE_NOT_FOUND' }, 404)
    }
    return response({ items: [] })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { state, fetchMock }
}

const listCalls = (fetchMock: ReturnType<typeof stubApi>['fetchMock'], which: string) => fetchMock.mock.calls
  .map(([input]) => new URL(String(input), 'https://add.test'))
  .filter((url) => url.pathname === '/api/v2/cnic-changes' && url.searchParams.get('state') === which)
/** The section's own reads of a list: without the short look at the newest changes that the cards take. */
const sectionCalls = (fetchMock: ReturnType<typeof stubApi>['fetchMock'], which: string) =>
  listCalls(fetchMock, which).filter((url) => url.searchParams.get('limit') !== '5')
const summaryCalls = (fetchMock: ReturnType<typeof stubApi>['fetchMock']) =>
  fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/api/v2/cnic-changes/summary'))
const posts = (fetchMock: ReturnType<typeof stubApi>['fetchMock'], suffix: string) => fetchMock.mock.calls
  .filter(([input, init]) => String(input).endsWith(suffix) && init?.method === 'POST')
  .map(([input, init]) => ({ path: String(input), body: JSON.parse(String(init?.body)) }))

/** The words as drawn on screen: without what only a screen reader hears. */
const seen = (node: Element) => {
  const copy = node.cloneNode(true) as Element
  copy.querySelectorAll('.sr-only').forEach((part) => part.remove())
  return copy.textContent || ''
}
/** The words as a screen reader says them: without what is only drawn. */
const spoken = (node: Element) => {
  const copy = node.cloneNode(true) as Element
  copy.querySelectorAll('[aria-hidden="true"]').forEach((part) => part.remove())
  return copy.textContent || ''
}

// The real timer, kept from before a test swaps in the fake clock.
const realTimeout = globalThis.setTimeout
/** Moves the fake clock, then lets answered requests reach the screen. */
const settle = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => realTimeout(resolve, 0))
  })
}
const useFakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })

function CardsHarness({ revision = 0, connector = 'connector-one' }: { revision?: number; connector?: string }) {
  const changes = useCnicChanges(connector, revision)
  const [opened, setOpened] = useState('')
  return <>
    <CnicChangeProgress changes={changes} onOpenJob={setOpened} onOpenList={(filter) => setOpened(`list:${filter}`)} onPastCnics={() => {}} />
    <output data-testid="opened">{opened}</output>
    <output data-testid="needs-you">{`${changes.needsYou.count}${changes.needsYou.more ? '+' : ''}`}</output>
  </>
}

function SectionHarness({
  focus = null,
  onFocusApplied,
  withCards = false,
}: {
  focus?: CnicChangeFocus | null
  onFocusApplied?: () => void
  withCards?: boolean
}) {
  const changes = useCnicChanges('connector-one', 0)
  const toast = useToast()
  return <>
    {withCards && <CnicChangeProgress changes={changes} onOpenJob={() => {}} onOpenList={() => {}} onPastCnics={() => {}} />}
    <CnicChangesSection connectorId="connector-one" changes={changes} focus={focus} onFocusApplied={onFocusApplied} onPastCnics={() => {}} toast={toast} />
    {toast.toast && <div data-testid="toast" data-kind={toast.toast.kind}>{toast.toast.text}</div>}
  </>
}

/** Pretends the browser tab is hidden or back in view. */
const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(document, 'hidden')
  window.history.replaceState(null, '', '/')
})

describe('CNIC change progress cards', () => {
  it('shows a running change, loaded from the API so it is the same after a reload', async () => {
    useFakeClock()
    const { fetchMock } = stubApi({ active: [job()] })
    render(<CardsHarness />)
    expect(screen.queryByRole('region', { name: 'CNIC changes in progress' })).toBeNull()
    await settle()
    expect(listCalls(fetchMock, 'active')[0].searchParams.get('connector_id')).toBe('connector-one')

    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(card.textContent).toContain('35202-1234567-8')
    expect(card.textContent).toContain('35202-1234567-1')
    const bar = within(card).getByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('58')
    expect(bar.getAttribute('aria-valuemin')).toBe('0')
    expect(bar.getAttribute('aria-valuemax')).toBe('100')
    expect(within(card).getByText('Correcting past attendance')).toBeTruthy()
    expect(within(card).getByText('120 of 212 punches corrected in Oracle.')).toBeTruthy()
    expect(within(card).getByText('118 changed in Oracle')).toBeTruthy()
    expect(within(card).getByText('2 already correct there')).toBeTruthy()
    expect(within(card).getByText('3 fixed before sending to Oracle')).toBeTruthy()
    expect(within(card).getByText('1 needs a look')).toBeTruthy()
    // "Still to do", never "left": "left" also means "left as it is" on these screens.
    expect(within(card).getByText('88 still to do')).toBeTruthy()
    // One polite live region per card, for status changes only.
    const live = within(card).getByRole('status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toBe('Hamid Khan: Correcting past attendance')
    expect(within(card).getByRole('button', { name: /Pause/ })).toBeTruthy()
    expect(within(card).queryByRole('button', { name: /Resume/ })).toBeNull()
  })

  it('formats big numbers with thousands separators', async () => {
    useFakeClock()
    stubApi({ active: [job({ detail_text: '', counts: { total: 12480, updated: 3200, already: 0, not_sent_yet: 0, attention: 0, remaining: 9280 }, progress_percent: 26 })] })
    render(<CardsHarness />)
    await settle()
    // Without a detail line from the server, the card says how far it is.
    expect(screen.getByText('3,200 of 12,480 punches checked so far.')).toBeTruthy()
    expect(screen.getByText('3,200 changed in Oracle')).toBeTruthy()
    expect(screen.getByText('9,280 still to do')).toBeTruthy()
  })

  it('polls every 3 s only while a change is being worked on', async () => {
    useFakeClock()
    const { state, fetchMock } = stubApi({ active: [job()] })
    render(<CardsHarness />)
    await settle()
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
    await settle(CNIC_CHANGE_POLL_MS - 1)
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)

    state.active = [job({ progress_percent: 80, detail_text: '170 of 212 punches corrected in Oracle.' })]
    await settle(1)
    expect(listCalls(fetchMock, 'active')).toHaveLength(2)
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('80')
    // A poll reads the active list only.
    expect(listCalls(fetchMock, 'awaiting')).toHaveLength(1)
    expect(fetchMock.mock.calls.filter(([input]) => String(input).endsWith('/summary'))).toHaveLength(1)

    // Paused: nothing moves, so nothing is polled.
    state.active = [job({ status: 'PAUSED', status_text: 'Paused', can: { decide: false, pause: false, resume: true, retry: false } })]
    await settle(CNIC_CHANGE_POLL_MS)
    expect(listCalls(fetchMock, 'active')).toHaveLength(3)
    expect(screen.getByRole('button', { name: /Resume/ })).toBeTruthy()
    await settle(30_000)
    expect(listCalls(fetchMock, 'active')).toHaveLength(3)
  })

  it('does not poll when there is nothing unfinished', async () => {
    useFakeClock()
    const { fetchMock } = stubApi()
    render(<CardsHarness />)
    await settle()
    await settle(30_000)
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
    expect(screen.queryByRole('region', { name: 'CNIC changes in progress' })).toBeNull()
  })

  it('keeps the last known state and says Reconnecting when a poll fails', async () => {
    useFakeClock()
    const { state, fetchMock } = stubApi({ active: [job()] })
    render(<CardsHarness />)
    await settle()
    state.failActive = true
    await settle(CNIC_CHANGE_POLL_MS)
    expect(listCalls(fetchMock, 'active')).toHaveLength(2)
    // Short enough for a phone, and in its own box so it can end in "…".
    const pill = screen.getByText('Reconnecting… last known progress shown.')
    expect(pill.tagName).toBe('SPAN')
    expect(pill.parentElement?.className).toBe('cnic-change-reconnecting')
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('58')
    expect(screen.queryByRole('alert')).toBeNull()

    // It keeps trying, a little later, and recovers by itself.
    state.failActive = false
    state.active = [job({ progress_percent: 90 })]
    await settle(CNIC_CHANGE_POLL_MS * 2)
    expect(listCalls(fetchMock, 'active')).toHaveLength(3)
    expect(screen.queryByText(/Reconnecting/)).toBeNull()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('90')
  })

  it('shows why a change waits and tries again now with an idempotency key', async () => {
    useFakeClock()
    const { state, fetchMock } = stubApi({ active: [waitingJob()] })
    state.mutate = () => response({ job: job() })
    render(<CardsHarness />)
    await settle()
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(within(card).getByText('Waiting for Oracle')).toBeTruthy()
    expect(within(card).getByText('Oracle is not answering.')).toBeTruthy()
    state.active = [job()]
    fireEvent.click(within(card).getByRole('button', { name: 'Try again now' }))
    await settle()
    const sent = posts(fetchMock, '/api/v2/cnic-changes/job-one/retry')
    expect(sent).toHaveLength(1)
    expect(sent[0].body.idempotency_key).toMatch(/^cnic-change-retry:/)
    expect(within(card).queryByText('Oracle is not answering.')).toBeNull()
    expect(within(card).getByText('Correcting past attendance')).toBeTruthy()
  })

  it('pauses and resumes with an idempotency key, and reuses the key when the connection drops', async () => {
    useFakeClock()
    const paused = job({ status: 'PAUSED', status_text: 'Paused', detail_text: 'Paused by StateHealthAdmin.', can: { decide: false, pause: false, resume: true, retry: false } })
    const { state, fetchMock } = stubApi({ active: [job()] })
    let drop = true
    state.mutate = (path) => {
      if (path.endsWith('/pause') && drop) { drop = false; return response({ detail: 'gateway' }, 502) }
      return response({ job: path.endsWith('/pause') ? paused : job() })
    }
    render(<CardsHarness />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    await settle()
    expect(screen.getByRole('alert').textContent).toContain('The dashboard is busy right now. Try again in a moment.')
    state.active = [paused]
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    await settle()
    const pauses = posts(fetchMock, '/api/v2/cnic-changes/job-one/pause')
    expect(pauses).toHaveLength(2)
    expect(pauses[0].body.idempotency_key).toMatch(/^cnic-change-pause:/)
    expect(pauses[1].body.idempotency_key).toBe(pauses[0].body.idempotency_key)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Paused by StateHealthAdmin.')).toBeTruthy()

    state.active = [job()]
    fireEvent.click(screen.getByRole('button', { name: /Resume/ }))
    await settle()
    const resumes = posts(fetchMock, '/api/v2/cnic-changes/job-one/resume')
    expect(resumes).toHaveLength(1)
    expect(resumes[0].body.idempotency_key).toMatch(/^cnic-change-resume:/)
    expect(screen.getByRole('button', { name: /Pause/ })).toBeTruthy()
  })

  it('says in plain words why an action was refused', async () => {
    useFakeClock()
    const { state } = stubApi({ active: [job()] })
    state.mutate = () => response({ detail: { code: 'CNIC_CHANGE_CANNOT_PAUSE', message: 'state=COMPLETED' } }, 409)
    render(<CardsHarness />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('This change is not running, so it cannot be paused.')
  })

  it('reads a refusal that arrives as a bare code', async () => {
    useFakeClock()
    const { state } = stubApi({ active: [waitingJob()] })
    state.mutate = () => response({ detail: 'CNIC_CHANGE_PAUSED' }, 409)
    render(<CardsHarness />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Try again now' }))
    await settle()
    expect(screen.getByRole('alert').textContent).toBe('This change is paused. Resume it first.')
  })

  it('shows the outcome of a change that just finished, for a minute', async () => {
    useFakeClock()
    const { state } = stubApi({ active: [job()], details: { 'job-one': { job: finishedJob(), items: [] } } })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(within(card).getByText('All 212 punches now carry the new CNIC.')).toBeTruthy()
    expect(within(card).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100')
    expect(within(card).getByRole('status').textContent).toBe('Hamid Khan: All 212 punches now carry the new CNIC.')
    expect(within(card).queryByRole('button', { name: /Pause/ })).toBeNull()
    await settle(CNIC_CHANGE_FINISHED_VISIBLE_MS - 1_000)
    expect(screen.getByRole('article', { name: 'Hamid Khan' })).toBeTruthy()
    await settle(1_000)
    expect(screen.queryByRole('article', { name: 'Hamid Khan' })).toBeNull()
  })

  it('links a finished change with punches that need a look into the section, and can be dismissed', async () => {
    useFakeClock()
    const done = finishedJob({ status: 'COMPLETED_WITH_ATTENTION', counts: { total: 212, updated: 205, already: 2, not_sent_yet: 3, attention: 2, remaining: 0 } })
    const { state } = stubApi({ active: [job()], details: { 'job-one': { job: done, items: [] } } })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    expect(screen.getByText('210 corrected, 2 need a look.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'See the 2 punches' }))
    expect(screen.getByTestId('opened').textContent).toBe('job-one')
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the finished change for Hamid Khan' }))
    expect(screen.queryByRole('article', { name: 'Hamid Khan' })).toBeNull()
  })

  it('shows a change found on the machine as waiting for a decision, without a progress bar', async () => {
    useFakeClock()
    const { fetchMock } = stubApi({ active: [], awaiting: [awaitingJob()] })
    render(<CardsHarness />)
    await settle()
    const card = screen.getByRole('article', { name: 'Sana Gul' })
    expect(within(card).getByText('Waiting for your decision')).toBeTruthy()
    expect(within(card).queryByRole('progressbar')).toBeNull()
    expect(screen.getByTestId('needs-you').textContent).toBe('1')
    fireEvent.click(within(card).getByRole('button', { name: 'Review and decide' }))
    expect(screen.getByTestId('opened').textContent).toBe('job-await')
    // Waiting for a person is not polled.
    await settle(30_000)
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
  })

  it('reads again when the users live revision changes', async () => {
    useFakeClock()
    const { state, fetchMock } = stubApi()
    const view = render(<CardsHarness revision={0} />)
    await settle()
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
    state.active = [job()]
    state.attention = [finishedJob({ job_id: 'job-old', status: 'COMPLETED_WITH_ATTENTION' })]
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    expect(listCalls(fetchMock, 'active')).toHaveLength(2)
    expect(listCalls(fetchMock, 'attention')).toHaveLength(2)
    expect(screen.getByRole('article', { name: 'Hamid Khan' })).toBeTruthy()
    expect(screen.getByTestId('needs-you').textContent).toBe('1')
  })

  it('forgets the other machine\'s changes when the machine changes', async () => {
    useFakeClock()
    const { state, fetchMock } = stubApi({ active: [job()] })
    const view = render(<CardsHarness />)
    await settle()
    expect(screen.getByRole('article', { name: 'Hamid Khan' })).toBeTruthy()
    state.active = []
    view.rerender(<CardsHarness connector="connector-two" />)
    expect(screen.queryByRole('article', { name: 'Hamid Khan' })).toBeNull()
    await settle()
    expect(listCalls(fetchMock, 'active').at(-1)?.searchParams.get('connector_id')).toBe('connector-two')
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('leaves the page of another machine alone when the answer to a button comes late', async () => {
    useFakeClock()
    let answer: (value: Response) => void = () => {}
    const paused = job({ status: 'PAUSED', status_text: 'Paused', can: { decide: false, pause: false, resume: true, retry: false } })
    let slow = false
    const { state } = stubApi(
      { active: [job()], details: { 'job-one': paused }, mutate: () => new Promise<Response>((resolve) => { answer = resolve }) },
      (path) => (slow && path.includes('state=active') ? new Promise<Response>(() => {}) : undefined),
    )
    const view = render(<CardsHarness />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    state.active = []
    view.rerender(<CardsHarness connector="connector-two" />)
    await settle()
    expect(screen.queryByRole('article')).toBeNull()
    slow = true // the next read of the list takes longer than the answer to the button
    answer(response({ job: paused }))
    await settle()
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('shows the full CNICs, and every text as the dashboard sent it', async () => {
    useFakeClock()
    stubApi({
      active: [job({
        // 13 plain digits or already dashed: both are shown as 5-7-1.
        old_cnic_masked: '3520212345678', new_cnic_masked: '35202-1234567-1',
        detail_text: 'Moving 3520212345678 to 3520212345671.',
        user: { user_key: 'user-one', user_id: '1034', display_name: 'Hamid-3520212345678' },
        waiting: { code: 'X', text: 'Oracle refused 3520212345678.', since: null, next_try_at: null },
      })],
    })
    render(<CardsHarness />)
    await settle()
    const card = screen.getByRole('article', { name: 'Hamid-3520212345678' })
    expect([...card.querySelectorAll('.cnic-change-pair code')].map((code) => code.textContent)).toEqual(['35202-1234567-8', '35202-1234567-1'])
    expect(within(card).getByText('CNIC changed from 35202-1234567-8 to 35202-1234567-1')).toBeTruthy()
    // Nothing is starred: not the CNICs, and not a number inside a name or a message.
    expect(document.body.textContent).not.toContain('*')
  })

  it('shows stars only when an older dashboard still sends them, and says so when a CNIC is not known', async () => {
    useFakeClock()
    stubApi({ active: [job({ old_cnic_masked: '*****-****567-8', new_cnic_masked: '' })] })
    render(<CardsHarness />)
    await settle()
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect([...card.querySelectorAll('.cnic-change-pair code')].map((code) => code.textContent)).toEqual(['*****-****567-8', 'not known'])
    expect(within(card).getByText('CNIC changed from *****-****567-8 to one that is not known')).toBeTruthy()
  })
})

describe('CNIC changes section', () => {
  const older = finishedJob({
    job_id: 'job-old', source: 'MANUAL', created_at: '2026-11-20T06:00:00Z', created_by: 'Asad', finished_at: '2026-11-20T06:05:00Z',
    user: { user_key: 'user-three', user_id: '3077', display_name: 'Bilal Ahmed' },
    old_cnic_masked: '35202-1234222-3', new_cnic_masked: '35202-1234444-5',
  })

  it('lists the changes newest first with where each came from, its status and counts', async () => {
    const { fetchMock } = stubApi({ all: [awaitingJob(), job(), older], active: [job()], awaiting: [awaitingJob()] })
    render(<SectionHarness />)
    const rows = await screen.findAllByRole('listitem')
    expect(rows.map((row) => within(row).getByRole('button', { expanded: false }).textContent)).toEqual([
      expect.stringContaining('Sana Gul'), expect.stringContaining('Hamid Khan'), expect.stringContaining('Bilal Ahmed'),
    ])
    const all = sectionCalls(fetchMock, 'all')[0]
    expect(all.searchParams.get('connector_id')).toBe('connector-one')
    expect(all.searchParams.get('limit')).toBe('20')

    expect(rows[0].textContent).toContain('Changed on the machine')
    expect(rows[0].textContent).toContain('Needs your decision')
    expect(rows[0].textContent).toContain('35202-1234111-2')
    expect(rows[0].textContent).toContain('35202-1234333-4')
    expect(rows[1].textContent).toContain('Changed in the dashboard')
    expect(rows[1].textContent).toContain('StateHealthAdmin')
    expect(rows[1].textContent).toContain('Correcting')
    expect(rows[1].textContent).toContain('212 punches · 88 still to do · 1 needs a look')
    expect(rows[1].textContent).toContain('User 1034')
    expect(rows[2].textContent).toContain('Started by hand')
    expect(rows[2].textContent).toContain('20-Nov-2026')
    expect(rows[2].textContent).toContain('Asad')
    expect(rows[2].textContent).toContain('Done')
  })

  it('explains what will appear when there is nothing yet', async () => {
    stubApi()
    render(<SectionHarness />)
    expect(await screen.findByText('No CNIC changes yet')).toBeTruthy()
    expect(screen.getByText('When a person’s CNIC is changed on this machine, the correction of their past attendance shows here.')).toBeTruthy()
    expect(screen.queryByText(ORACLE_NOT_READY)).toBeNull()
  })

  it('loads older changes page by page', async () => {
    const { fetchMock } = stubApi({ all: [job()], active: [job()], nextCursor: 'next-1', pageTwo: [older] })
    render(<SectionHarness />)
    await screen.findByRole('button', { name: /Hamid Khan/ })
    fireEvent.click(screen.getByRole('button', { name: 'Load older changes' }))
    expect(await screen.findByRole('button', { name: /Bilal Ahmed/ })).toBeTruthy()
    expect(listCalls(fetchMock, 'all').some((url) => url.searchParams.get('cursor') === 'next-1')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Load older changes' })).toBeNull()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('filters by what needs the operator', async () => {
    const { fetchMock } = stubApi({ all: [job(), older], active: [job()], awaiting: [awaitingJob()] })
    render(<SectionHarness />)
    await screen.findByRole('button', { name: /Bilal Ahmed/ })
    const before = listCalls(fetchMock, 'awaiting').length
    fireEvent.click(screen.getByRole('button', { name: 'Needs a decision' }))
    expect(await screen.findByRole('button', { name: /Sana Gul/, expanded: false })).toBeTruthy()
    expect(listCalls(fetchMock, 'awaiting').length).toBe(before + 1)
    expect(screen.queryByRole('button', { name: /Bilal Ahmed/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Needs a decision' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('decides a change found on the machine: same person, with an optional start date', async () => {
    const queued = awaitingJob({ status: 'QUEUED', status_text: 'Queued', decision: 'UPDATE', can: { decide: false, pause: true, resume: false, retry: false } })
    const { state, fetchMock } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()] })
    state.mutate = (_path, body) => {
      const decided = { ...queued, from_date: body.from_date }
      state.all = [decided]; state.awaiting = []; state.active = [decided]
      return response({ job: decided })
    }
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Sana Gul/, expanded: false }))
    const detail = screen.getByRole('region', { name: 'Details of the CNIC change for Sana Gul' })
    const same = within(detail).getByRole('button', { name: 'Same person: correct past attendance' })
    const different = within(detail).getByRole('button', { name: 'Different person: leave as is' })
    expect(same.className).toContain('primary')
    expect(different.className).toContain('secondary')
    // The hint says which day to pick, and cannot be read the wrong way round.
    expect(within(detail).getByText('Leave it empty to correct every punch. If this user ID belonged to someone else before, pick the first day this person used it. Older punches are left alone.')).toBeTruthy()
    fireEvent.change(within(detail).getByLabelText(/Only punches from/), { target: { value: '2026-03-01' } })
    same.focus()
    fireEvent.click(same)
    await waitFor(() => expect(posts(fetchMock, '/api/v2/cnic-changes/job-await/decision')).toHaveLength(1))
    const sent = posts(fetchMock, '/api/v2/cnic-changes/job-await/decision')[0].body
    expect(sent).toMatchObject({ action: 'UPDATE', from_date: '2026-03-01' })
    expect(sent.idempotency_key).toMatch(/^cnic-change-decision:/)
    // The toast points to where the progress always shows: the cards on the Users page.
    expect((await screen.findByTestId('toast')).textContent).toBe('Past attendance for Sana Gul will be corrected. Progress shows at the top of this page.')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Same person: correct past attendance' })).toBeNull())
    const head = screen.getByRole('button', { name: /Sana Gul/, expanded: true })
    expect(head.textContent).toContain('Waiting to start')
    // The decision box is gone: the keyboard is on the row, not lost on the page.
    await waitFor(() => expect(document.activeElement).toBe(head))
  })

  it('decides a change found on the machine: a different person, past attendance stays', async () => {
    const kept = awaitingJob({ status: 'KEPT', status_text: 'Left as it is', decision: 'KEEP', finished_at: '2026-12-04T05:03:00Z', can: { decide: false, pause: false, resume: false, retry: false } })
    const { state, fetchMock } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()] })
    state.mutate = () => {
      state.all = [kept]; state.awaiting = []
      return response({ job: kept })
    }
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Sana Gul/, expanded: false }))
    fireEvent.change(screen.getByLabelText(/Only punches from/), { target: { value: '2026-03-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Different person: leave as is' }))
    await waitFor(() => expect(posts(fetchMock, '/api/v2/cnic-changes/job-await/decision')).toHaveLength(1))
    // A start date only matters when punches are corrected.
    expect(posts(fetchMock, '/api/v2/cnic-changes/job-await/decision')[0].body).toMatchObject({ action: 'KEEP', from_date: null })
    // The row, which stays, says how to correct it in case it was a slip, and only for the same person:
    // for a different person it would move the old punches to the wrong one.
    expect((await screen.findByTestId('toast')).textContent).toBe('Past attendance for Sana Gul is left as it is. The old punches stay with the person who had this ID before.')
    await waitFor(() => expect(screen.getByRole('button', { name: /Sana Gul/, expanded: true }).textContent).toContain('Left as it is'))
    expect(within(screen.getByRole('region', { name: 'Details of the CNIC change for Sana Gul' })).getByText('The old punches stay with the person before. Same person after all? Open Past CNICs… from this person’s row in the Directory.')).toBeTruthy()
    expect(document.body.textContent).not.toContain('To correct it later')
  })

  it('shows the punches that need a look in plain words, and the note for HR', async () => {
    const attention = finishedJob({
      status: 'COMPLETED_WITH_ATTENTION', decided_by: 'Asad',
      counts: { total: 212, updated: 205, already: 2, not_sent_yet: 3, attention: 2, remaining: 0 },
      oracle: { new_cnic_in_hr: true, old_cnic_in_hr: true, old_employee_days: 3 },
    })
    const { fetchMock } = stubApi({
      all: [attention], attention: [attention],
      details: { 'job-one': { job: attention, next_cursor: null, items: [
        { event_time: '2026-03-03T04:14:05Z', punch: '0', state: 'NEEDS_REVIEW', code: 'OTHER_CNIC', text: 'Oracle holds a different CNIC for this punch.' },
        // A second punch in the same minute: common, and it must be told apart.
        { event_time: '2026-03-03T04:14:41Z', punch: '1', state: 'NEEDS_REVIEW', code: 'NOT_BIOMETRIC', text: '' },
      ] } },
    })
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Hamid Khan/, expanded: false }))
    const detail = screen.getByRole('region', { name: 'Details of the CNIC change for Hamid Khan' })
    expect(within(detail).getByText('210 corrected, 2 need a look.')).toBeTruthy()
    // The same words for HR's follow-up as in the edit form.
    expect(within(detail).getByText('The old CNIC belongs to another employee in HR. 3 of their days used these punches. Ask HR to correct those days (HR calls this a punch resync).')).toBeTruthy()
    const table = await within(detail).findByRole('table', { name: 'Punches that need a look.' })
    const cells = within(table).getAllByRole('row').slice(1).map((row) => within(row).getAllByRole('cell').map((cell) => cell.textContent))
    // Written like the Attendance page and the directory (dateTime in App.tsx), seconds included.
    expect(cells).toEqual([
      [dateTime('2026-03-03T04:14:05Z'), 'Check in', 'Oracle holds a different CNIC for this punch.'],
      [dateTime('2026-03-03T04:14:41Z'), 'Check out', 'This punch came from the phone app, so it is left alone.'],
    ])
    expect(cells[0][0]).toMatch(/^03-Mar-2026, 9:14:05/)
    expect(cells[1][0]).toMatch(/^03-Mar-2026, 9:14:41/)
    expect(within(table).getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['When', 'Punch', 'What happened'])
    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/v2/cnic-changes/job-one')).toBe(true)
    expect(detail.querySelector('.cnic-change-row-foot p')?.textContent).toBe(
      `Old CNIC 35202-1234567-8 · New CNIC 35202-1234567-1 · Recorded ${dateTime('2026-12-04T05:00:00Z')} by StateHealthAdmin · Decided by Asad on 04-Dec-2026 · Finished ${dateTime('2026-12-04T05:02:00Z')}`,
    )
    // Each number by itself, so that one click marks a whole CNIC.
    expect([...detail.querySelectorAll('.cnic-change-row-foot code')].map((node) => node.textContent)).toEqual(['35202-1234567-8', '35202-1234567-1'])
    const tiles = [...detail.querySelectorAll('.cnic-change-stats > div')].map((tile) => tile.textContent)
    expect(tiles).toEqual(['Punches212', 'Changed in Oracle205', 'Already correct2', 'Fixed before sending3', 'Need a look2'])
  })

  it('names the punches that are not done yet "Still to do"', async () => {
    stubApi({ all: [job()], active: [job()] })
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Hamid Khan/, expanded: false }))
    const detail = screen.getByRole('region', { name: 'Details of the CNIC change for Hamid Khan' })
    const tiles = [...detail.querySelectorAll('.cnic-change-stats > div')].map((tile) => tile.textContent)
    expect(tiles).toContain('Still to do88')
    expect(tiles.some((tile) => tile?.startsWith('Left'))).toBe(false)
  })

  it('offers Pause, Resume and Try again inside an open row', async () => {
    const { state, fetchMock } = stubApi({ all: [waitingJob()], active: [waitingJob()] })
    state.mutate = () => response({ job: waitingJob() })
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Hamid Khan/, expanded: false }))
    const detail = screen.getByRole('region', { name: 'Details of the CNIC change for Hamid Khan' })
    expect(within(detail).getByText('Oracle is not answering.')).toBeTruthy()
    expect(within(detail).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('58')
    fireEvent.click(within(detail).getByRole('button', { name: 'Try again now' }))
    await waitFor(() => expect(posts(fetchMock, '/api/v2/cnic-changes/job-one/retry')).toHaveLength(1))
    fireEvent.click(within(detail).getByRole('button', { name: /Pause/ }))
    await waitFor(() => expect(posts(fetchMock, '/api/v2/cnic-changes/job-one/pause')).toHaveLength(1))
    expect(posts(fetchMock, '/api/v2/cnic-changes/job-one/pause')[0].body.idempotency_key).toMatch(/^cnic-change-pause:/)
  })

  it('shows one calm banner when Oracle is not ready', async () => {
    stubApi({ all: [job()], active: [job()], summary: { oracle_ready: false } })
    render(<SectionHarness />)
    await screen.findByRole('button', { name: /Hamid Khan/ })
    const banner = await screen.findByText(ORACLE_NOT_READY)
    expect(screen.getAllByText(ORACLE_NOT_READY)).toHaveLength(1)
    expect(banner.closest('[role="note"]')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the last list and offers a retry when loading fails', async () => {
    const { state } = stubApi({ failAll: true })
    render(<SectionHarness />)
    expect((await screen.findByRole('alert')).textContent).toContain('The dashboard is busy right now. Try again in a moment.')
    state.failAll = false
    state.all = [job()]
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('button', { name: /Hamid Khan/ })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('opens the change a progress card points to, even when it is older than the first page', async () => {
    const attention = finishedJob({ job_id: 'job-far', status: 'COMPLETED_WITH_ATTENTION', counts: { total: 9, updated: 8, already: 0, not_sent_yet: 0, attention: 1, remaining: 0 } })
    stubApi({ all: [job()], active: [job()], details: { 'job-far': { job: attention, items: [{ event_time: '2026-03-03T04:14:00Z', punch: '0', state: 'NEEDS_REVIEW', code: 'SOURCE_MISMATCH', text: '' }] } } })
    render(<SectionHarness focus={{ jobId: 'job-far', token: 1 }} />)
    const detail = await screen.findByRole('region', { name: 'Details of the CNIC change for Hamid Khan' })
    expect(within(detail).getByText('8 corrected, 1 needs a look.')).toBeTruthy()
    expect(await within(detail).findByText('Oracle has this punch under a different machine or user ID.')).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('#cnic-change-row-job-far .cnic-change-row-head')))
  })

  it('shows a CNIC inside a punch that needs a look exactly as the dashboard sent it', async () => {
    const full = finishedJob({
      status: 'COMPLETED_WITH_ATTENTION', old_cnic_masked: '3520212345678', created_by: 'op-3520212345678',
      counts: { total: 2, updated: 1, already: 0, not_sent_yet: 0, attention: 1, remaining: 0 },
    })
    stubApi({
      all: [full],
      details: { 'job-one': { job: full, items: [{ event_time: '2026-03-03T04:14:00Z', punch: '3520212345678', state: 'NEEDS_REVIEW', code: 'OTHER_CNIC', text: 'Oracle holds 35202-1234567-9 for this punch.' }] } },
    })
    render(<SectionHarness />)
    const row = await screen.findByRole('button', { name: /Hamid Khan.*CNIC changed from 35202-1234567-8 to 35202-1234567-1/, expanded: false })
    fireEvent.click(row)
    expect(await screen.findByText('Oracle holds 35202-1234567-9 for this punch.')).toBeTruthy()
    expect(document.body.textContent).toContain('op-3520212345678')
    expect(document.body.textContent).not.toContain('*')
  })
})

describe('Past CNICs dialog', () => {
  const person = { user_key: 'user-one', user_id: '1034', display_name: 'Hamid Khan', cnic_masked: '35202-1234567-1' }
  const groups = {
    current_cnic_masked: '35202-1234567-1',
    rows: [
      { group_token: 'token-old-a', cnic_masked: '35202-1234567-8', count: 1212, first_at: '2026-03-03T04:10:00Z', last_at: '2026-11-28T11:00:00Z', display_name: 'Hamid Khan' },
      { group_token: 'token-old-b', cnic_masked: '35202-1234900-4', count: 1, first_at: '2025-01-09T04:10:00Z', last_at: '2025-01-09T04:10:00Z', display_name: 'Rashid Ali' },
    ],
  }
  const pastApi = (list: unknown = groups, start?: () => Response) => stubApi({}, (path, init) => {
    if (path.endsWith('/past-cnics')) return typeof list === 'function' ? (list as () => Response)() : response(list)
    if (path.endsWith('/users/user-one/cnic-changes') && init?.method === 'POST') return (start || (() => response({ job: job({ source: 'MANUAL', status: 'QUEUED', status_text: 'Queued' }) })))()
    return undefined
  })

  it('lists older CNICs with their punches, dates and names, and says which to leave alone', async () => {
    const { fetchMock } = pastApi()
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    expect(screen.getByRole('dialog', { name: 'Past CNICs of Hamid Khan' })).toBeTruthy()
    expect(screen.getByText('A CNIC listed here may belong to someone who used this user ID before. Leave those punches as they are.')).toBeTruthy()
    const items = await screen.findAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('35202-1234567-8')
    expect(items[0].textContent).toContain('1,212 punches')
    expect(items[0].textContent).toContain('03-Mar-2026 to 28-Nov-2026')
    expect(items[0].textContent).toContain('Name on these punches: Hamid Khan')
    expect(items[1].textContent).toContain('1 punch')
    expect(items[1].textContent).toContain('09-Jan-2025')
    expect(items[1].textContent).toContain('Name on these punches: Rashid Ali')
    // Each button is named by its CNIC in full, and the number is read out as a CNIC.
    expect(within(items[1]).getByRole('button').getAttribute('aria-label')).toBe('Correct these punches: 1 punch under CNIC 35202-1234900-4')
    expect(spoken(items[0])).toContain('CNIC 35202-1234567-8')
    expect(items[0].querySelector('code')?.getAttribute('aria-hidden')).toBeNull()
    expect(items[0].textContent).not.toContain('*')
    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/v2/devices/connector-one/users/user-one/past-cnics')).toBe(true)
  })

  it('confirms in plain words, then starts a change by hand', async () => {
    const { fetchMock } = pastApi()
    const onStarted = vi.fn()
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={onStarted} />)
    const first = (await screen.findAllByRole('listitem'))[0]
    fireEvent.click(within(first).getByRole('button', { name: /Correct these punches/ }))
    // Nothing is started by the first click.
    expect(posts(fetchMock, '/users/user-one/cnic-changes')).toHaveLength(0)
    const dialog = screen.getByRole('dialog', { name: 'Correct 1,212 punches?' })
    // The step that moves a person's punches names the person.
    expect(dialog.textContent).toContain('Hamid Khan · User 1034 on LF-ZONE-SWAT-01')
    const sentence = 'The 1,212 punches saved under CNIC 35202-1234567-8 move to this person’s current CNIC 35202-1234567-1, in the dashboard and in Oracle.'
    expect(seen(dialog)).toContain(sentence)
    // Read out exactly as drawn: both CNICs in full.
    expect(spoken(dialog)).toContain(sentence)
    expect(dialog.textContent).toContain('HR’s attendance then picks them up for the current CNIC, like punches that arrived late.')
    expect(dialog.textContent).toContain('No punch is deleted, and no punch time is changed.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Correct 1,212 punches' }))
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
    const sent = posts(fetchMock, '/users/user-one/cnic-changes')
    expect(sent).toHaveLength(1)
    expect(sent[0].path).toBe('/api/v2/devices/connector-one/users/user-one/cnic-changes')
    expect(sent[0].body).toMatchObject({ group_token: 'token-old-a', from_date: null })
    expect(sent[0].body.idempotency_key).toMatch(/^cnic-change-manual:/)
    expect(onStarted.mock.calls[0][0]).toMatchObject({ job_id: 'job-one', source: 'MANUAL', status: 'QUEUED' })
    // No warning: the change runs with what was asked.
    expect(onStarted.mock.calls[0][1]).toBe('')
  })

  it('names the start date, not a punch count the date can change, once a date is picked', async () => {
    const { fetchMock } = pastApi(groups, () => response({ job: job({ source: 'MANUAL', status: 'QUEUED', from_date: '2026-06-01' }) }))
    const onStarted = vi.fn()
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={onStarted} />)
    fireEvent.click(within((await screen.findAllByRole('listitem'))[0]).getByRole('button', { name: /Correct these punches/ }))
    fireEvent.change(screen.getByLabelText(/Only punches from/), { target: { value: '2026-06-01' } })
    const dialog = screen.getByRole('dialog', { name: 'Correct punches from 01-Jun-2026?' })
    expect(dialog.textContent).not.toContain('1,212')
    expect(seen(dialog)).toContain('The punches from 01-Jun-2026 saved under CNIC 35202-1234567-8 move to this person’s current CNIC 35202-1234567-1, in the dashboard and in Oracle. Older punches are left alone.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Correct punches from 01-Jun-2026' }))
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
    expect(posts(fetchMock, '/users/user-one/cnic-changes')[0].body).toMatchObject({ group_token: 'token-old-a', from_date: '2026-06-01' })
    expect(onStarted.mock.calls[0][1]).toBe('')
  })

  it('warns when the name on the punches is someone else, and lets the operator go back', async () => {
    pastApi()
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    const second = (await screen.findAllByRole('listitem'))[1]
    fireEvent.click(within(second).getByRole('button', { name: /Correct these punches/ }))
    const dialog = screen.getByRole('dialog', { name: 'Correct 1 punch?' })
    // One punch is spoken of as one punch.
    expect(dialog.textContent).toContain('The name on this punch is Rashid Ali, not Hamid Khan. Go on only if it is the same person.')
    expect(seen(dialog)).toContain('The 1 punch saved under CNIC 35202-1234900-4 moves to this person’s current CNIC 35202-1234567-1')
    expect(dialog.textContent).toContain('HR’s attendance then picks it up for the current CNIC, like a punch that arrived late.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('dialog', { name: 'Past CNICs of Hamid Khan' })).toBeTruthy()
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('keeps the keyboard inside the dialog on each step and says the step out loud', async () => {
    pastApi()
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    const second = (await screen.findAllByRole('listitem'))[1]
    const pick = within(second).getByRole('button', { name: /Correct these punches/ })
    pick.focus()
    fireEvent.click(pick)
    // The confirm step: on the start date, the one thing to fill in.
    expect(document.activeElement).toBe(screen.getByLabelText(/Only punches from/))
    expect(screen.getByRole('status').textContent).toBe('Correct 1 punch?')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    // Back: on the button that was pressed for that CNIC, not at the top of the page.
    const again = within(screen.getAllByRole('listitem')[1]).getByRole('button', { name: /Correct these punches/ })
    expect(document.activeElement).toBe(again)
    expect(document.activeElement).not.toBe(document.body)
  })

  it('says why the change could not be started and stays open', async () => {
    const onStarted = vi.fn()
    pastApi(groups, () => response({ detail: { code: 'CNIC_CHANGE_TOKEN_EXPIRED', message: 'expired 1764830000' } }, 409))
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={onStarted} />)
    fireEvent.click(within((await screen.findAllByRole('listitem'))[0]).getByRole('button', { name: /Correct these punches/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Correct 1,212 punches' }))
    expect((await screen.findByRole('alert')).textContent).toBe('This list is out of date. Close it and open Past CNICs again.')
    expect(onStarted).not.toHaveBeenCalled()
  })

  it('uses a new idempotency key when the start date is changed after a lost answer', async () => {
    // The first request reaches the server but its answer is lost.
    let lost = true
    const { fetchMock } = pastApi(groups, () => {
      if (lost) { lost = false; return response({ detail: 'gateway timeout' }, 504) }
      // The server answers with the change it already started: for every punch.
      return response({ job: job({ source: 'MANUAL', status: 'RUNNING', from_date: null }) })
    })
    const onStarted = vi.fn()
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={onStarted} />)
    fireEvent.click(within((await screen.findAllByRole('listitem'))[0]).getByRole('button', { name: /Correct these punches/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Correct 1,212 punches' }))
    expect((await screen.findByRole('alert')).textContent).toBe('The dashboard is busy right now. Try again in a moment.')

    // Pressing again with nothing changed is the same request: the same key.
    lost = true
    fireEvent.click(screen.getByRole('button', { name: 'Correct 1,212 punches' }))
    await waitFor(() => expect(posts(fetchMock, '/users/user-one/cnic-changes')).toHaveLength(2))
    await screen.findByRole('alert')

    fireEvent.change(screen.getByLabelText(/Only punches from/), { target: { value: '2026-05-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Correct punches from 01-May-2026' }))
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
    const sent = posts(fetchMock, '/users/user-one/cnic-changes').map((entry) => entry.body)
    expect(sent.map((body) => body.from_date)).toEqual([null, null, '2026-05-01'])
    expect(sent[1].idempotency_key).toBe(sent[0].idempotency_key)
    // Another start date is another request.
    expect(sent[2].idempotency_key).not.toBe(sent[0].idempotency_key)
    // The change runs without the date: that is said, not called a success.
    expect(onStarted.mock.calls[0][1]).toBe('The change for Hamid Khan had already started for every punch, so the start date 01-May-2026 was not used. Pause the change if punches before that day belong to someone else.')
  })

  it('shows an error, not "No older CNICs", when the list cannot be read', async () => {
    pastApi({ groups_by_cnic: [{ group_token: 't', cnic_masked: '35202-1234567-8', count: 4 }] })
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    expect((await screen.findByRole('alert')).textContent).toContain('The dashboard is busy right now. Try again in a moment.')
    expect(screen.queryByText('No older CNICs')).toBeNull()
  })

  it('reads the list the way the dashboard sends it: a bare list with a total for each CNIC', async () => {
    pastApi([{ group_token: '1764830000.abc', cnic_masked: '35202-1234567-8', total: 40, first_at: '2026-03-03T04:10:00Z', last_at: '2026-11-28T11:00:00Z', display_name: 'Hamid Khan' }])
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    const item = (await screen.findAllByRole('listitem'))[0]
    expect(item.textContent).toContain('40 punches')
    expect(item.textContent).toContain('35202-1234567-8')
  })

  it('says so when no older CNIC is left, and retries a failed load', async () => {
    let fail = true
    pastApi(() => {
      if (fail) { fail = false; return response({ detail: 'down' }, 503) }
      return response([])
    })
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    expect((await screen.findByRole('alert')).textContent).toContain('The dashboard is busy right now. Try again in a moment.')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No older CNICs')).toBeTruthy()
    expect(screen.getByText('The dashboard knows no punch of this person under an older CNIC. If there is one, look for it below.')).toBeTruthy()
  })

  it('shows an older CNIC in full however the dashboard wrote it, and the name on its punches as it is', async () => {
    pastApi({ rows: [{ group_token: 't', cnic_masked: '3520212345678', count: 4, first_at: '2026-03-03T04:10:00Z', last_at: '2026-03-04T04:10:00Z', display_name: 'Hamid-3520212345678' }] })
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    const item = (await screen.findAllByRole('listitem'))[0]
    expect(item.querySelector('code')?.textContent).toBe('35202-1234567-8')
    expect(item.textContent).toContain('Name on these punches: Hamid-3520212345678')
    fireEvent.click(within(item).getByRole('button', { name: 'Correct these punches: 4 punches under CNIC 35202-1234567-8' }))
    // No current CNIC came with this list: the person's own row gives it.
    expect(document.body.textContent).toContain('The 4 punches saved under CNIC 35202-1234567-8 move to this person’s current CNIC 35202-1234567-1, in the dashboard and in Oracle.')
    expect(document.body.textContent).not.toContain('*')
  })

  it('says "an older CNIC" when the dashboard could not name it', async () => {
    pastApi({ rows: [{ group_token: 't', cnic_masked: '', count: 4, first_at: '2026-03-03T04:10:00Z', last_at: '2026-03-04T04:10:00Z', display_name: null }] })
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={person} onClose={() => {}} onStarted={() => {}} />)
    const item = (await screen.findAllByRole('listitem'))[0]
    expect(item.querySelector('code')?.textContent).toBe('CNIC not known')
    fireEvent.click(within(item).getByRole('button', { name: 'Correct these punches: 4 punches under an older CNIC' }))
    expect(document.body.textContent).toContain('The 4 punches saved under the older CNIC move to this person’s current CNIC 35202-1234567-1, in the dashboard and in Oracle.')
  })
})

describe('CNIC changes in the Users workspace', () => {
  const device = {
    connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Swat',
    device_id: '1', display_name: 'LF-ZONE-SWAT-01', state: 'ONLINE', connected: true,
    firmware_version: '2.8.2', onboarding_generation: 2, last_onboarded_at: null,
    last_seen_at: '2026-12-04T05:00:00Z', current_activity: 'Live capture', last_error_code: null,
    zkt: {
      id: 1, serial: 'PGB1261300035', expected_serial: 'PGB1261300035', ip_address: '192.168.1.10', model: 'MB460',
      online: true, connection_state: 'ONLINE', certification_state: 'CERTIFIED',
      capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
      snapshot_complete: true, writes_disabled_reason: null, user_count: 1, attendance_count: 10,
    },
  } as unknown as Device
  const person: DeviceUser = {
    id: 1, user_key: 'user-one', uid: '7', user_id: '1034', display_name: 'Hamid Khan',
    cnic_masked: '35202-1234567-1', cnic_available: true, identity_complete: true,
    identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
    identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
    row_version: 3, observed_at: '2026-12-04T04:00:00Z', machine_name_preview: 'Hamid Khan-35202-1234567-1',
    current_command_state: null, read_only: false,
  }
  const workspaceRoutes = (rows: DeviceUser[] = [person], onStart?: (started: unknown) => void) => (path: string, init?: RequestInit) => {
    if (path.endsWith('/past-cnics')) {
      return response({ rows: [{ group_token: 'token-old-a', cnic_masked: '35202-1234567-8', count: 212, first_at: '2026-03-03T04:10:00Z', last_at: '2026-11-28T11:00:00Z', display_name: 'Hamid Khan' }] })
    }
    if (path.endsWith('/users/user-one/cnic-changes') && init?.method === 'POST') {
      const started = job({ source: 'MANUAL', status: 'QUEUED', status_text: 'Queued', detail_text: '212 punches are waiting to be corrected.', progress_percent: 0, counts: { total: 212, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 212 } })
      onStart?.(started)
      return response({ job: started })
    }
    if (path.endsWith('/api/v1/devices/connector-one')) return response(device)
    if (path.includes('/identity-conflicts')) return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (path.includes('/historical-identities')) return response({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
    if (path.includes('/user-deletion-jobs/latest')) return response({ job: null })
    if (new URL(path, 'https://add.test').pathname === '/api/v2/devices/connector-one/users') {
      return response({ rows, next_cursor: null, device, identity_integrity: { total_users: 1, with_cnic: 1, missing_cnic: 0, unresolved_duplicate_users: 0 } })
    }
    return undefined
  }

  function Workspace() {
    const toast = useToast()
    return <>
      <UsersView devices={[device]} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />
      {toast.toast && <div data-testid="toast">{toast.toast.text}</div>}
    </>
  }

  it('puts the progress card above the directory and a counted CNIC changes tab after History', async () => {
    const attention = finishedJob({ job_id: 'job-old', status: 'COMPLETED_WITH_ATTENTION', counts: { total: 9, updated: 8, already: 0, not_sent_yet: 0, attention: 1, remaining: 0 } })
    stubApi({ active: [job({ status: 'PAUSED', status_text: 'Paused', can: { decide: false, pause: false, resume: true, retry: false } })], awaiting: [awaitingJob()], attention: [attention], all: [awaitingJob(), job(), attention] }, workspaceRoutes())
    render(<Workspace />)
    const cards = await screen.findByRole('region', { name: 'CNIC changes in progress' })
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent?.replace(/[\d,+–]+$/, ''))).toEqual(['Directory', 'Identity review', 'Historical backlog', 'CNIC changes'])
    // One waits for a decision, one needs a look.
    await waitFor(() => expect(tabs[3].textContent).toBe('CNIC changes2'))
    const directory = await screen.findByRole('article', { name: /Hamid Khan, user 1034/ })
    expect(cards.compareDocumentPosition(directory) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(within(cards).getByRole('button', { name: 'Review and decide' }))
    expect(tabs[3].getAttribute('aria-selected')).toBe('true')
    const detail = await screen.findByRole('region', { name: 'Details of the CNIC change for Sana Gul' })
    expect(within(detail).getByRole('button', { name: 'Same person: correct past attendance' })).toBeTruthy()
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('users-tab-cnic')
  })

  it('shows no count on the tab when nothing needs the operator', async () => {
    stubApi({}, workspaceRoutes())
    render(<Workspace />)
    await screen.findByRole('article', { name: /Hamid Khan, user 1034/ })
    expect(screen.getByRole('tab', { name: 'CNIC changes' }).textContent).toBe('CNIC changes')
    expect(screen.queryByRole('region', { name: 'CNIC changes in progress' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'CNIC changes' }))
    expect(await screen.findByText('No CNIC changes yet')).toBeTruthy()
  })

  it('starts a change by hand from the row menu and jumps to its progress card', async () => {
    // From then on the server lists the new change as unfinished.
    const api = stubApi({}, workspaceRoutes([person], (started) => { api.state.active = [started] }))
    const { fetchMock } = api
    render(<Workspace />)
    await screen.findByRole('article', { name: /Hamid Khan, user 1034/ })
    fireEvent.click(screen.getByLabelText('More actions for Hamid Khan'))
    const menu = screen.getByRole('group', { name: 'Actions for Hamid Khan' })
    expect(within(menu).getByText('Past CNICs…')).toBeTruthy()
    fireEvent.click(within(menu).getByRole('button', { name: 'Past CNICs of Hamid Khan' }))
    const dialog = screen.getByRole('dialog', { name: 'Past CNICs of Hamid Khan' })
    fireEvent.click(await within(dialog).findByRole('button', { name: /Correct these punches/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Correct 212 punches' }))

    const cards = await screen.findByRole('region', { name: 'CNIC changes in progress' })
    expect(within(cards).getByText('212 punches are waiting to be corrected.')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(cards))
    // The cards sit at the top of the page, above the tabs: the toast says where.
    expect(screen.getByTestId('toast').textContent).toBe('Those punches will be corrected. Progress shows at the top of this page.')
    expect(posts(fetchMock, '/users/user-one/cnic-changes')[0].body).toMatchObject({ group_token: 'token-old-a', from_date: null })
  })

  it('keeps the Past CNICs window of a card, and what is typed in it, when a newer card takes its place', async () => {
    const left = finishedJob({
      status_text: 'Corrected, more left in Oracle', finished_at: new Date().toISOString(),
      oracle: { new_cnic_in_hr: true, old_cnic_in_hr: false, old_employee_days: 0, left_rows: 141 },
    })
    const { state } = stubApi({ all: [left] }, workspaceRoutes())
    render(<Workspace />)
    const cards = await screen.findByRole('region', { name: 'CNIC changes in progress' })
    fireEvent.click(within(cards).getByRole('button', { name: 'Past CNICs of Hamid Khan' }))
    const field = await screen.findByRole('textbox', { name: 'Look for another CNIC' }) as HTMLInputElement
    fireEvent.change(field, { target: { value: '35202' } })
    // Another change of this machine finishes: there is one finished card, and it is that one now.
    state.all = [finishedJob({ job_id: 'job-newer', finished_at: new Date().toISOString(), user: { user_key: 'user-two', user_id: '2051', display_name: 'Sana Gul' } }), left]
    act(() => setHidden(false))
    expect(await within(cards).findByRole('article', { name: 'Sana Gul' })).toBeTruthy()
    expect(within(cards).queryByRole('article', { name: 'Hamid Khan' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Past CNICs of Hamid Khan' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Look for another CNIC' })).toBe(field)
    expect(field.value).toBe('35202')
  })

  it('switches Past CNICs off for a person who has no CNIC yet', async () => {
    stubApi({}, workspaceRoutes([{ ...person, cnic_available: false, cnic_masked: null, identity_complete: false }]))
    render(<Workspace />)
    await screen.findByRole('article', { name: /Hamid Khan, user 1034/ })
    fireEvent.click(screen.getByLabelText('More actions for Hamid Khan'))
    const entry = screen.getByRole('button', { name: 'Past CNICs of Hamid Khan' }) as HTMLButtonElement
    expect(entry.disabled).toBe(true)
    expect(entry.textContent).toContain('Add a CNIC for this person first.')
  })
})

describe('CNIC change cards: what each one shows', () => {
  const settled = { decide: false, pause: false, resume: false, retry: false }

  it.each([
    ['left as it is', finishedJob({ status: 'KEPT', decision: 'KEEP', progress_percent: 0, counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 } }),
      'The old punches stay with the person before. Same person after all? Open Past CNICs… from this person’s row in the Directory.'],
    ['replaced after 12 of 30 punches', finishedJob({ status: 'SUPERSEDED', progress_percent: 40, counts: { total: 30, updated: 12, already: 0, not_sent_yet: 0, attention: 0, remaining: 18 } }),
      'A newer CNIC change for this person replaced this one.'],
    ['finished with no punches to correct', finishedJob({ status: 'COMPLETED', progress_percent: 100, counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 } }),
      'There were no past punches to correct.'],
  ])('draws no progress bar on a finished card for a change that was %s', async (_name, done, words) => {
    useFakeClock()
    const { state } = stubApi({ active: [job()], details: { 'job-one': { job: done, items: [] } } })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(within(card).getByText(words)).toBeTruthy()
    // A full bar would say the opposite of the sentence beside it.
    expect(within(card).queryByRole('progressbar')).toBeNull()
    expect(card.textContent).not.toContain('100%')
  })

  it('keeps the full bar for a change whose punches were really gone through', async () => {
    useFakeClock()
    const done = finishedJob({ status: 'COMPLETED_WITH_ATTENTION', progress_percent: 97, counts: { total: 212, updated: 205, already: 2, not_sent_yet: 3, attention: 2, remaining: 0 } })
    const { state } = stubApi({ active: [job()], details: { 'job-one': { job: done, items: [] } } })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('100')
  })

  it('marks what needs the operator with a warning sign and keeps the clock for waiting on Oracle', async () => {
    useFakeClock()
    const paused = job({ job_id: 'job-paused', status: 'PAUSED', status_text: 'Paused', can: { ...settled, resume: true } })
    stubApi({ active: [waitingJob(), paused], awaiting: [awaitingJob()] })
    render(<CardsHarness />)
    await settle()
    const symbol = (name: string, index = 0) => screen.getAllByRole('article', { name })[index].querySelector('.command-symbol svg')?.getAttribute('data-icon')
    expect(symbol('Sana Gul')).toBe('alert')
    const hamid = screen.getAllByRole('article', { name: 'Hamid Khan' })
    const byStatus = Object.fromEntries(hamid.map((card) => [
      within(card).queryByRole('button', { name: /Resume/ }) ? 'PAUSED' : 'WAITING_ORACLE',
      card.querySelector('.command-symbol svg')?.getAttribute('data-icon'),
    ]))
    expect(byStatus).toEqual({ WAITING_ORACLE: 'clock', PAUSED: 'pause' })
  })

  it('shows the start date a change runs with', async () => {
    useFakeClock()
    stubApi({ active: [job({ from_date: '2026-06-01' })] })
    render(<CardsHarness />)
    await settle()
    expect(within(screen.getByRole('article', { name: 'Hamid Khan' })).getByText('Only punches from 01-Jun-2026')).toBeTruthy()
  })

  it('reads as separate words and says both CNICs in full, once', async () => {
    useFakeClock()
    stubApi({ active: [job()] })
    render(<CardsHarness />)
    await settle()
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    // What a screen reader speaks and what copy and paste gives.
    expect(card.querySelector('.cnic-change-status')?.textContent).toBe('Correcting past attendance 120 of 212 punches corrected in Oracle.')
    expect(within(card).getByText('CNIC changed from 35202-1234567-8 to 35202-1234567-1')).toBeTruthy()
    const codes = [...card.querySelectorAll('.cnic-change-pair code')]
    expect(codes.map((code) => code.textContent)).toEqual(['35202-1234567-8', '35202-1234567-1'])
    // The sentence above already says them; the drawn pair with its arrow is not read a second time.
    expect(codes.every((code) => code.getAttribute('aria-hidden') === 'true')).toBe(true)
  })

  it('offers "Try these punches again" on a finished change the dashboard can reopen', async () => {
    useFakeClock()
    const done = finishedJob({
      status: 'COMPLETED_WITH_ATTENTION', can: { ...settled, retry: true },
      counts: { total: 212, updated: 205, already: 2, not_sent_yet: 3, attention: 2, remaining: 0 },
    })
    const { state, fetchMock } = stubApi({ active: [job()], details: { 'job-one': { job: done, items: [] } } })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(within(card).getByRole('button', { name: 'See the 2 punches' })).toBeTruthy()
    const reopened = job({ status: 'QUEUED', status_text: 'Waiting to start', detail_text: 'Past attendance will be corrected shortly.' })
    state.mutate = () => { state.active = [reopened]; return response({ job: reopened }) }
    fireEvent.click(within(card).getByRole('button', { name: 'Try these punches again' }))
    await settle()
    expect(posts(fetchMock, '/api/v2/cnic-changes/job-one/retry')).toHaveLength(1)
    expect(within(screen.getByRole('article', { name: 'Hamid Khan' })).getByText('Past attendance will be corrected shortly.')).toBeTruthy()
  })
})

describe('CNIC change cards: many changes at once', () => {
  const person = (index: number) => ({ user_key: `user-${index}`, user_id: String(3000 + index), display_name: `Person ${index}` })
  const awaitingMany = (count: number) => Array.from({ length: count }, (_, index) => awaitingJob({
    job_id: `await-${index}`, user: person(index), created_at: `2026-12-04T05:${String(10 + index).padStart(2, '0')}:00Z`,
  }))
  const queued = (index: number) => job({
    job_id: `queued-${index}`, status: 'QUEUED', status_text: 'Waiting to start', detail_text: 'Past attendance will be corrected shortly.',
    user: person(100 + index), created_at: `2026-12-04T04:${String(10 + index).padStart(2, '0')}:00Z`, progress_percent: 0,
    counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 },
  })

  it('gives up to two waiting changes a card each', async () => {
    useFakeClock()
    stubApi({ awaiting: awaitingMany(2) })
    render(<CardsHarness />)
    await settle()
    expect(screen.getAllByRole('article').map((card) => within(card).getByRole('heading').textContent)).toEqual(['Person 1', 'Person 0'])
    expect(screen.getAllByRole('button', { name: 'Review and decide' })).toHaveLength(2)
  })

  it('folds more than two changes that wait for a decision into one card', async () => {
    useFakeClock()
    stubApi({ awaiting: awaitingMany(21) })
    render(<CardsHarness />)
    await settle()
    const cards = screen.getAllByRole('article')
    expect(cards).toHaveLength(1)
    expect(within(cards[0]).getByRole('heading').textContent).toBe('21 CNIC changes on this machine need your decision')
    expect(cards[0].querySelector('.command-symbol svg')?.getAttribute('data-icon')).toBe('alert')
    expect(screen.getByTestId('needs-you').textContent).toBe('21')
    // One button opens the section on the changes that need a decision.
    fireEvent.click(within(cards[0]).getByRole('button', { name: 'Review and decide' }))
    expect(screen.getByTestId('opened').textContent).toBe('list:awaiting')
  })

  it('says "more than" when not every waiting change could be counted', async () => {
    useFakeClock()
    stubApi({ awaiting: awaitingMany(3), awaitingCursor: 'more' })
    render(<CardsHarness />)
    await settle()
    expect(screen.getByRole('heading', { name: 'More than 3 CNIC changes on this machine need your decision' })).toBeTruthy()
    expect(screen.getByTestId('needs-you').textContent).toBe('3+')
  })

  it('never stacks more than three cards: the rest are one click away in CNIC changes', async () => {
    useFakeClock()
    // 21 wait for a decision; one is being corrected and six wait to start.
    const running = job({ created_at: '2026-12-04T04:00:00Z' })
    stubApi({ active: [...[5, 4, 3, 2, 1, 0].map(queued), running], awaiting: awaitingMany(21) })
    render(<CardsHarness />)
    await settle()
    const cards = screen.getAllByRole('article')
    expect(cards).toHaveLength(CNIC_CHANGE_MAX_CARDS)
    expect(cards.map((card) => within(card).getByRole('heading').textContent)).toEqual([
      '21 CNIC changes on this machine need your decision',
      // The change being corrected keeps its card although six newer ones wait to start.
      'Person 105', 'Hamid Khan',
    ])
    expect(within(screen.getByRole('article', { name: 'Hamid Khan' })).getByRole('progressbar')).toBeTruthy()
    const more = screen.getByText('And 5 more changes are not finished.')
    fireEvent.click(within(more.parentElement as HTMLElement).getByRole('button', { name: 'See all in CNIC changes' }))
    expect(screen.getByTestId('opened').textContent).toBe('list:active')
  })

  it('finds a change that is being corrected behind a full first page of newer ones', async () => {
    useFakeClock()
    // The newest unfinished changes fill the first page; the running one is on the next.
    const { fetchMock } = stubApi({ active: awaitingMany(4), activeOlder: [job({ created_at: '2026-12-04T04:00:00Z' })], awaiting: awaitingMany(4) })
    render(<CardsHarness />)
    await settle()
    expect(listCalls(fetchMock, 'active').map((url) => url.searchParams.get('cursor'))).toEqual([null, 'older'])
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(within(card).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('58')
    expect(within(card).getByRole('button', { name: /Pause/ })).toBeTruthy()
    // It is being corrected, so the cards keep polling.
    await settle(CNIC_CHANGE_POLL_MS)
    expect(listCalls(fetchMock, 'active')).toHaveLength(4)
  })
})

describe('CNIC change cards: keyboard focus', () => {
  it('keeps the focus on the same button when Pause turns into Resume and back', async () => {
    useFakeClock()
    const paused = job({ status: 'PAUSED', status_text: 'Paused', detail_text: 'Paused by StateHealthAdmin.', can: { decide: false, pause: false, resume: true, retry: false } })
    const { state } = stubApi({ active: [job()] })
    state.mutate = (path) => {
      const next = path.endsWith('/pause') ? paused : job()
      state.active = [next]
      return response({ job: next })
    }
    render(<CardsHarness />)
    await settle()
    const button = screen.getByRole('button', { name: 'Pause the change for Hamid Khan' })
    button.focus()
    fireEvent.click(button)
    await settle()
    expect(screen.getByRole('button', { name: 'Resume the change for Hamid Khan' })).toBe(button)
    expect(document.activeElement).toBe(button)
    fireEvent.click(button)
    await settle()
    expect(screen.getByRole('button', { name: 'Pause the change for Hamid Khan' })).toBe(button)
    expect(document.activeElement).toBe(button)
  })

  it('ignores a second press while the first is still being sent', async () => {
    useFakeClock()
    const { state, fetchMock } = stubApi({ active: [job()] })
    let answer: (value: Response) => void = () => {}
    state.mutate = () => new Promise<Response>((resolve) => { answer = resolve })
    render(<CardsHarness />)
    await settle()
    const button = screen.getByRole('button', { name: /Pause/ })
    fireEvent.click(button)
    await settle()
    // Still focusable, marked as busy, and a second press does nothing.
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect((button as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(button)
    await settle()
    expect(posts(fetchMock, '/api/v2/cnic-changes/job-one/pause')).toHaveLength(1)
    answer(response({ job: job() }))
    await settle()
    expect(button.hasAttribute('aria-disabled')).toBe(false)
  })

  it('moves the focus to the card when "Try again now" clears the wait and its button goes away', async () => {
    useFakeClock()
    const { state } = stubApi({ active: [waitingJob()] })
    state.mutate = () => { state.active = [job()]; return response({ job: job() }) }
    render(<CardsHarness />)
    await settle()
    const retry = screen.getByRole('button', { name: 'Try again now' })
    retry.focus()
    fireEvent.click(retry)
    await settle()
    expect(screen.queryByRole('button', { name: 'Try again now' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('article', { name: 'Hamid Khan' }))
  })

  it('keeps the focus with the cards when the finished one is dismissed', async () => {
    useFakeClock()
    const other = job({ job_id: 'job-two', user: { user_key: 'user-three', user_id: '3077', display_name: 'Bilal Ahmed' } })
    const { state } = stubApi({ active: [job(), other], details: { 'job-one': { job: finishedJob(), items: [] } } })
    render(<CardsHarness />)
    await settle()
    state.active = [other]
    await settle(CNIC_CHANGE_POLL_MS)
    const dismiss = screen.getByRole('button', { name: 'Dismiss the finished change for Hamid Khan' })
    dismiss.focus()
    fireEvent.click(dismiss)
    expect(screen.queryByRole('article', { name: 'Hamid Khan' })).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'CNIC changes in progress' }))
  })
})

describe('CNIC change cards: when they are read', () => {
  const soon = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()
  const read = (overrides: Record<string, unknown>) => normalizeCnicChangeJob(job(overrides))!

  it('works out the next read from what the changes are doing', () => {
    const now = Date.parse('2026-12-04T05:00:00Z')
    const waiting = (nextTry: string | null) => read({ status: 'WAITING_ORACLE', waiting: { code: 'ORDS_UNAVAILABLE', text: 'Oracle is not answering.', since: null, next_try_at: nextTry } })
    // Punches are being corrected: every 3 s.
    expect(cnicChangePollDelay([read({ status: 'RUNNING' })], now)).toBe(CNIC_CHANGE_POLL_MS)
    expect(cnicChangePollDelay([read({ status: 'QUEUED' })], now)).toBe(CNIC_CHANGE_POLL_MS)
    expect(cnicChangePollDelay([waiting('2026-12-04T05:10:00Z'), read({ status: 'RUNNING' })], now)).toBe(CNIC_CHANGE_POLL_MS)
    // Only waiting: when the next try is due, between 3 s and 30 s.
    expect(cnicChangePollDelay([waiting('2026-12-04T05:10:00Z')], now)).toBe(CNIC_CHANGE_WAITING_POLL_MS)
    expect(cnicChangePollDelay([waiting('2026-12-04T05:00:08Z')], now)).toBe(9_000)
    // Due just now: read soon. Long overdue (clocks differ, or no try happened): the slow rate.
    expect(cnicChangePollDelay([waiting('2026-12-04T04:59:55Z')], now)).toBe(CNIC_CHANGE_POLL_MS)
    expect(cnicChangePollDelay([waiting('2026-12-04T04:59:00Z')], now)).toBe(CNIC_CHANGE_WAITING_POLL_MS)
    expect(cnicChangePollDelay([waiting(null)], now)).toBe(CNIC_CHANGE_WAITING_POLL_MS)
    // Waiting to start while the Oracle side is not ready is waiting too.
    expect(cnicChangePollDelay([read({ status: 'QUEUED', waiting: { code: 'ORACLE_SIDE_NOT_INSTALLED', text: 'Not installed yet.', since: null, next_try_at: null } })], now)).toBe(CNIC_CHANGE_WAITING_POLL_MS)
    // Nothing moves by itself: no polling.
    expect(cnicChangePollDelay([read({ status: 'PAUSED' }), read({ status: 'AWAITING_DECISION' })], now)).toBeNull()
    expect(cnicChangePollDelay([], now)).toBeNull()
  })

  it('reads a change that only waits for Oracle slowly, not every 3 s', async () => {
    useFakeClock()
    const { fetchMock } = stubApi({ active: [waitingJob({ waiting: { code: 'ORDS_UNAVAILABLE', text: 'Oracle is not answering.', since: null, next_try_at: soon(3600) } })] })
    render(<CardsHarness />)
    await settle()
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
    await settle(CNIC_CHANGE_WAITING_POLL_MS - 1)
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
    await settle(1)
    expect(listCalls(fetchMock, 'active')).toHaveLength(2)
    await settle(CNIC_CHANGE_WAITING_POLL_MS)
    // Two reads in a minute, where there used to be twenty.
    expect(listCalls(fetchMock, 'active')).toHaveLength(3)
  })

  it('does not poll while the page is hidden, and reads once when it is shown again', async () => {
    useFakeClock()
    const { fetchMock } = stubApi({ active: [job()] })
    render(<CardsHarness />)
    await settle()
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
    act(() => setHidden(true))
    await settle(60_000)
    expect(listCalls(fetchMock, 'active')).toHaveLength(1)
    act(() => setHidden(false))
    await settle()
    expect(listCalls(fetchMock, 'active')).toHaveLength(2)
    // In view again: back to every 3 s.
    await settle(CNIC_CHANGE_POLL_MS)
    expect(listCalls(fetchMock, 'active')).toHaveLength(3)
  })

  it('makes a new idempotency key for a later press of the same button, once the change has moved on', async () => {
    useFakeClock()
    const paused = job({ status: 'PAUSED', status_text: 'Paused', can: { decide: false, pause: false, resume: true, retry: false } })
    const { state, fetchMock } = stubApi({ active: [job()] })
    let drop = true
    state.mutate = (path) => {
      if (path.endsWith('/pause')) {
        state.active = [paused]
        // The first pause reaches the server, but its answer is lost.
        if (drop) { drop = false; return response({ detail: 'gateway' }, 502) }
        return response({ job: paused })
      }
      state.active = [job()]
      return response({ job: job() })
    }
    render(<CardsHarness />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    await settle()
    expect(screen.getByRole('alert')).toBeTruthy()
    // The next read shows it did pause.
    await settle(CNIC_CHANGE_POLL_MS * 2)
    fireEvent.click(screen.getByRole('button', { name: /Resume/ }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    await settle()
    const pauses = posts(fetchMock, '/api/v2/cnic-changes/job-one/pause')
    expect(pauses).toHaveLength(2)
    // A second, separate pause: it must not be taken for a repeat of the first.
    expect(pauses[1].body.idempotency_key).not.toBe(pauses[0].body.idempotency_key)
    expect(screen.getByRole('button', { name: /Resume/ })).toBeTruthy()
  })

  it('says when a change already runs with another start date than the one asked for', () => {
    const running = (fromDate: string | null) => read({ from_date: fromDate })
    expect(startDateWarning(running(null), null)).toBe('')
    expect(startDateWarning(running('2026-05-01'), '2026-05-01')).toBe('')
    expect(startDateWarning(null, '2026-05-01')).toBe('')
    expect(startDateWarning(running(null), '2026-05-01')).toBe('The change for Hamid Khan had already started for every punch, so the start date 01-May-2026 was not used. Pause the change if punches before that day belong to someone else.')
    expect(startDateWarning(running('2026-03-01'), '2026-05-01')).toBe('The change for Hamid Khan had already started with the start date 01-Mar-2026. The date 01-May-2026 was not used. Pause the change if that is wrong.')
    expect(startDateWarning(running('2026-03-01'), null)).toBe('The change for Hamid Khan had already started with the start date 01-Mar-2026. Punches before that day are left alone. Pause the change if that is wrong.')
  })
})

describe('CNIC changes section: staying true to the dashboard', () => {
  const settled = { decide: false, pause: false, resume: false, retry: false }

  it('shows an error, not "No CNIC changes yet", when the list cannot be read', async () => {
    // An answer under a key this screen does not know must not read as an empty list.
    stubApi({}, (path) => (path.includes('state=all') ? response({ changes: [job()], next_cursor: null }) : undefined))
    render(<SectionHarness />)
    expect((await screen.findByRole('alert')).textContent).toContain('The dashboard is busy right now. Try again in a moment.')
    expect(screen.queryByText('No CNIC changes yet')).toBeNull()
  })

  it('shows each status with its own label and sign, and who made the change on a line of its own', async () => {
    const replaced = finishedJob({ job_id: 'job-replaced', status: 'SUPERSEDED', status_text: 'Replaced by a newer change' })
    const attention = finishedJob({ job_id: 'job-attention', status: 'COMPLETED_WITH_ATTENTION', counts: { total: 9, updated: 8, already: 0, not_sent_yet: 0, attention: 1, remaining: 0 } })
    const queued = job({ job_id: 'job-queued', status: 'QUEUED', status_text: 'Waiting to start' })
    stubApi({ all: [awaitingJob(), waitingJob(), queued, attention, replaced], active: [waitingJob(), queued], awaiting: [awaitingJob()] })
    render(<SectionHarness />)
    const rows = await screen.findAllByRole('listitem')
    const badge = (row: HTMLElement) => {
      const node = row.querySelector('.status-badge') as HTMLElement
      return [node.textContent, node.querySelector('svg')?.getAttribute('data-icon')]
    }
    expect(rows.map(badge)).toEqual([
      ['Needs your decision', 'alert'],
      ['Waiting for Oracle', 'clock'],
      ['Waiting to start', 'refresh'],
      ['Done, needs a look', 'alert'],
      // Short, so it is never cut; the open row says what replaced it.
      ['Replaced', 'info'],
    ])
    expect([...rows[1].querySelectorAll('.cnic-change-row-origin > *')].map((node) => node.textContent)).toEqual([
      'Changed in the dashboard', expect.any(String), 'StateHealthAdmin',
    ])
    // The row is named by the CNICs in full.
    const name = rows[1].querySelector('.cnic-change-row-head')?.getAttribute('aria-label')
    expect(name).toBeNull()
    expect(screen.getByRole('button', { name: /Hamid Khan.*CNIC changed from 35202-1234567-8 to 35202-1234567-1.*Waiting for Oracle/ })).toBe(rows[1].querySelector('.cnic-change-row-head'))
    expect(screen.queryByRole('button', { name: /\*{3}/ })).toBeNull()
    fireEvent.click(within(rows[4]).getByRole('button', { expanded: false }))
    expect(within(rows[4]).getByText('A newer CNIC change for this person replaced this one.')).toBeTruthy()
  })

  it('offers "Try these punches again" in the row of a finished change the dashboard can reopen', async () => {
    const attention = finishedJob({
      status: 'COMPLETED_WITH_ATTENTION', can: { ...settled, retry: true },
      counts: { total: 9, updated: 8, already: 0, not_sent_yet: 0, attention: 1, remaining: 0 },
    })
    const { state, fetchMock } = stubApi({ all: [attention], attention: [attention], details: { 'job-one': { job: attention, items: [] } } })
    const reopened = job({ status: 'QUEUED', status_text: 'Waiting to start', detail_text: 'Past attendance will be corrected shortly.' })
    state.mutate = () => { state.all = [reopened]; state.active = [reopened]; return response({ job: reopened }) }
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Hamid Khan/, expanded: false }))
    const detail = screen.getByRole('region', { name: 'Details of the CNIC change for Hamid Khan' })
    const again = within(detail).getByRole('button', { name: 'Try these punches again' })
    again.focus()
    fireEvent.click(again)
    await waitFor(() => expect(posts(fetchMock, '/api/v2/cnic-changes/job-one/retry')).toHaveLength(1))
    expect(posts(fetchMock, '/api/v2/cnic-changes/job-one/retry')[0].body.idempotency_key).toMatch(/^cnic-change-retry:/)
    await waitFor(() => expect(within(detail).getByText('Past attendance will be corrected shortly.')).toBeTruthy())
    // A change without the dashboard's say-so gets no such button.
    expect(within(detail).queryByRole('button', { name: 'Try these punches again' })).toBeNull()
    // The button is gone: the keyboard is on the row.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Hamid Khan/, expanded: true })))
  })

  it('does not call it a success when the change was already decided with another start date', async () => {
    // The first decision reached the server (for every punch) but its answer was lost.
    const running = awaitingJob({ status: 'RUNNING', status_text: 'Correcting past attendance', decision: 'UPDATE', from_date: null, can: { ...settled, pause: true } })
    const { state, fetchMock } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()] })
    let lost = true
    state.mutate = () => {
      if (lost) { lost = false; return response({ detail: 'gateway timeout' }, 504) }
      state.all = [running]; state.awaiting = []; state.active = [running]
      return response({ job: running })
    }
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Sana Gul/, expanded: false }))
    fireEvent.click(screen.getByRole('button', { name: 'Same person: correct past attendance' }))
    expect((await screen.findByRole('alert')).textContent).toBe('The dashboard is busy right now. Try again in a moment.')
    fireEvent.change(screen.getByLabelText(/Only punches from/), { target: { value: '2026-05-01' } })
    fireEvent.click(screen.getByRole('button', { name: 'Same person: correct past attendance' }))
    const toast = await screen.findByTestId('toast')
    expect(toast.getAttribute('data-kind')).toBe('error')
    expect(toast.textContent).toBe('The change for Sana Gul had already started for every punch, so the start date 01-May-2026 was not used. Pause the change if punches before that day belong to someone else.')
    const sent = posts(fetchMock, '/api/v2/cnic-changes/job-await/decision').map((entry) => entry.body)
    expect(sent.map((body) => body.from_date)).toEqual([null, '2026-05-01'])
    expect(sent[1].idempotency_key).not.toBe(sent[0].idempotency_key)
  })

  it('does not call it a success when the change was already decided the other way', async () => {
    const running = awaitingJob({ status: 'RUNNING', status_text: 'Correcting past attendance', decision: 'UPDATE', can: { ...settled, pause: true } })
    const { state } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()] })
    state.mutate = () => {
      state.all = [running]; state.awaiting = []; state.active = [running]
      return response({ job: running })
    }
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Sana Gul/, expanded: false }))
    fireEvent.click(screen.getByRole('button', { name: 'Different person: leave as is' }))
    const toast = await screen.findByTestId('toast')
    expect(toast.getAttribute('data-kind')).toBe('error')
    expect(toast.textContent).toBe('Past attendance for Sana Gul is already being corrected: this change was decided before. Pause the change if that is wrong.')
  })

  it('names Past CNICs only for the same person when the change was already left as it is', async () => {
    const kept = awaitingJob({ status: 'KEPT', status_text: 'Left as it is', decision: 'KEEP', finished_at: '2026-12-04T05:03:00Z', can: settled })
    const { state } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()] })
    state.mutate = () => {
      state.all = [kept]; state.awaiting = []
      return response({ job: kept })
    }
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Sana Gul/, expanded: false }))
    fireEvent.click(screen.getByRole('button', { name: 'Same person: correct past attendance' }))
    const toast = await screen.findByTestId('toast')
    expect(toast.getAttribute('data-kind')).toBe('error')
    expect(toast.textContent).toBe('Past attendance for Sana Gul was already left as it is. If it is the same person, open Past CNICs… from this person’s row in the Directory.')
  })

  it('keeps a change opened from a card up to date after it is decided and its card is gone', async () => {
    useFakeClock()
    // Older than the first page of the list, so it is read by itself and shown first.
    const waiting = awaitingJob({ job_id: 'job-far' })
    const kept = awaitingJob({ job_id: 'job-far', status: 'KEPT', status_text: 'Left as it is', decision: 'KEEP', finished_at: '2026-12-04T05:03:00Z', can: settled })
    const { state } = stubApi({ all: [job()], active: [job()], awaiting: [waiting], details: { 'job-far': { job: waiting, items: [] } } })
    state.mutate = () => {
      state.awaiting = []
      state.details['job-far'] = { job: kept, items: [] }
      return response({ job: kept })
    }
    const applied = vi.fn()
    render(<SectionHarness focus={{ jobId: 'job-far', token: 1 }} onFocusApplied={applied} />)
    await settle()
    const head = () => document.querySelector('#cnic-change-row-job-far .cnic-change-row-head') as HTMLElement
    expect(head().textContent).toContain('Needs your decision')
    expect(document.activeElement).toBe(head())
    // The section took the request over, once.
    expect(applied).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Different person: leave as is' }))
    await settle()
    expect(head().textContent).toContain('Left as it is')

    // The finished card times out: the row must not fall back to its old copy.
    await settle(CNIC_CHANGE_FINISHED_VISIBLE_MS + 1_000)
    expect(head().textContent).toContain('Left as it is')
    expect(head().textContent).not.toContain('Needs your decision')
    expect(screen.queryByRole('button', { name: 'Different person: leave as is' })).toBeNull()
    expect(screen.queryByText('Is this still the same person?')).toBeNull()
    expect(applied).toHaveBeenCalledTimes(1)
  })

  it('reads a change opened from a card again when the list is refreshed', async () => {
    useFakeClock()
    const attention = finishedJob({ job_id: 'job-far', status: 'COMPLETED_WITH_ATTENTION', counts: { total: 9, updated: 8, already: 0, not_sent_yet: 0, attention: 1, remaining: 0 } })
    const { state } = stubApi({ all: [job()], active: [job()], details: { 'job-far': { job: attention, items: [] } } })
    render(<SectionHarness focus={{ jobId: 'job-far', token: 1 }} />)
    await settle()
    const head = () => document.querySelector('#cnic-change-row-job-far .cnic-change-row-head') as HTMLElement
    expect(head().textContent).toContain('Done, needs a look')
    // Someone else changed this person's CNIC again: the old change was replaced.
    state.details['job-far'] = { job: { ...attention, status: 'SUPERSEDED' }, items: [] }
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await settle()
    expect(head().textContent).toContain('Replaced')
  })

  it('opens on the filter a card asks for', async () => {
    const { fetchMock } = stubApi({ all: [job()], active: [job()], awaiting: [awaitingJob()] })
    const view = render(<SectionHarness focus={{ filter: 'awaiting', token: 1 }} />)
    expect(await screen.findByRole('button', { name: /Sana Gul/, expanded: false })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Needs a decision' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('button', { name: /Hamid Khan/ })).toBeNull()
    expect(sectionCalls(fetchMock, 'all')).toHaveLength(0)
    // While the section is open, another card can ask for another list.
    view.rerender(<SectionHarness focus={{ filter: 'active', token: 2 }} />)
    expect(await screen.findByRole('button', { name: /Hamid Khan/, expanded: false })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Not finished' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('drops a late "Load older changes" answer that belongs to another filter', async () => {
    let late: (value: Response) => void = () => {}
    const older = finishedJob({ job_id: 'job-old', user: { user_key: 'user-three', user_id: '3077', display_name: 'Bilal Ahmed' } })
    const { fetchMock } = stubApi({ all: [job()], active: [job()], nextCursor: 'cursor-55' }, (path) => (
      path.includes('state=all') && path.includes('cursor=cursor-55') ? new Promise<Response>((resolve) => { late = resolve }) : undefined
    ))
    render(<SectionHarness />)
    await screen.findByRole('button', { name: /Hamid Khan/ })
    fireEvent.click(screen.getByRole('button', { name: 'Load older changes' }))
    expect(screen.getByRole('button', { name: 'Loading more…' })).toBeTruthy()
    // The operator picks another list before the answer arrives.
    fireEvent.click(screen.getByRole('button', { name: 'Needs a decision' }))
    expect(await screen.findByText('Nothing here')).toBeTruthy()
    await act(async () => {
      late(response({ rows: [older], next_cursor: 'cursor-12' }))
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    // Neither its rows nor its cursor reach the list that is on screen now.
    expect(screen.queryByRole('button', { name: /Bilal Ahmed/ })).toBeNull()
    expect(screen.getByText('Nothing here')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Load older changes' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Loading more…' })).toBeNull()
    expect(listCalls(fetchMock, 'awaiting').some((url) => url.searchParams.has('cursor'))).toBe(false)
  })
})

describe('CNIC changes in the Users workspace: getting to the section', () => {
  const device = {
    connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Swat',
    device_id: '1', display_name: 'LF-ZONE-SWAT-01', state: 'ONLINE', connected: true,
    firmware_version: '2.8.2', onboarding_generation: 2, last_onboarded_at: null,
    last_seen_at: '2026-12-04T05:00:00Z', current_activity: 'Live capture', last_error_code: null,
    zkt: {
      id: 1, serial: 'PGB1261300035', expected_serial: 'PGB1261300035', ip_address: '192.168.1.10', model: 'MB460',
      online: true, connection_state: 'ONLINE', certification_state: 'CERTIFIED',
      capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
      snapshot_complete: true, writes_disabled_reason: null, user_count: 1, attendance_count: 10,
    },
  } as unknown as Device
  const routes = (path: string) => {
    if (path.endsWith('/api/v1/devices/connector-one')) return response(device)
    if (path.includes('/identity-conflicts')) return response({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (path.includes('/historical-identities')) return response({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
    if (path.includes('/user-deletion-jobs/latest')) return response({ job: null })
    if (new URL(path, 'https://add.test').pathname === '/api/v2/devices/connector-one/users') {
      return response({ rows: [], next_cursor: null, device, identity_integrity: { total_users: 0, with_cnic: 0, missing_cnic: 0, unresolved_duplicate_users: 0 } })
    }
    return undefined
  }
  function Workspace() {
    const toast = useToast()
    return <UsersView devices={[device]} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />
  }
  const many = Array.from({ length: 5 }, (_, index) => awaitingJob({
    job_id: `await-${index}`, user: { user_key: `user-${index}`, user_id: String(3000 + index), display_name: `Person ${index}` },
  }))

  it('opens the changes that need a decision from the shared card, with the tab brought into view', async () => {
    stubApi({ awaiting: many, all: many }, routes)
    render(<Workspace />)
    const cards = await screen.findByRole('region', { name: 'CNIC changes in progress' })
    expect(within(cards).getAllByRole('article')).toHaveLength(1)
    await waitFor(() => expect(screen.getByRole('tab', { name: /CNIC changes/ }).textContent).toBe('CNIC changes5'))

    // A narrow screen: the strip is 313 px wide and the fourth tab starts beyond its right edge.
    const strip = screen.getByRole('tablist')
    const tab = screen.getByRole('tab', { name: /CNIC changes/ })
    const box = (left: number, width: number) => () => ({ left, width, right: left + width, top: 0, bottom: 40, height: 40, x: left, y: 0, toJSON: () => ({}) })
    strip.getBoundingClientRect = box(16, 313)
    tab.getBoundingClientRect = box(472, 144)
    let scrolledTo = 0
    Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => scrolledTo, set: (value: number) => { scrolledTo = value } })

    fireEvent.click(within(cards).getByRole('button', { name: 'Review and decide' }))
    expect(tab.getAttribute('aria-selected')).toBe('true')
    // The selected tab is moved to the middle of the strip, not left off screen.
    await waitFor(() => expect(scrolledTo).toBe(472 - 16 - (313 - 144) / 2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Needs a decision' }).getAttribute('aria-pressed')).toBe('true'))
    expect(await screen.findAllByRole('listitem')).toHaveLength(5)
  })

  it('keeps the chosen tab in view when a number of another tab arrives late and makes the row wider', async () => {
    let answer = (_: Response) => {}
    stubApi({ awaiting: many, all: many }, (path) => (path.includes('/historical-identities')
      ? new Promise<Response>((resolve) => { answer = resolve }) : routes(path)))
    render(<Workspace />)
    const tab = await screen.findByRole('tab', { name: /CNIC changes/ })
    await waitFor(() => expect(tab.textContent).toBe('CNIC changes5'))
    fireEvent.click(tab)
    const strip = screen.getByRole('tablist')
    const box = (left: number, width: number) => () => ({ left, width, right: left + width, top: 0, bottom: 40, height: 40, x: left, y: 0, toJSON: () => ({}) })
    strip.getBoundingClientRect = box(16, 313)
    tab.getBoundingClientRect = box(230, 144)
    await new Promise((resolve) => window.requestAnimationFrame(resolve))
    strip.scrollLeft = 0
    answer(response({ totals: { unresolved_events: 1234 }, rows: [], unassigned_groups: [] }))
    await waitFor(() => expect(screen.getByRole('tab', { name: /Historical backlog/ }).textContent).toContain('1,234'))
    expect(strip.scrollLeft).toBe(230 - 16 - (313 - 144) / 2)
  })

  it('opens a change from its card once: coming back to the tab later does not open or focus it again', async () => {
    stubApi({ awaiting: [awaitingJob()], all: [awaitingJob()] }, routes)
    render(<Workspace />)
    const cards = await screen.findByRole('region', { name: 'CNIC changes in progress' })
    fireEvent.click(within(cards).getByRole('button', { name: 'Review and decide' }))
    const detail = await screen.findByRole('region', { name: 'Details of the CNIC change for Sana Gul' })
    expect(detail).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(document.querySelector('#cnic-change-row-job-await .cnic-change-row-head')))

    fireEvent.click(screen.getByRole('tab', { name: /Directory/ }))
    const tab = screen.getByRole('tab', { name: /CNIC changes/ })
    tab.focus()
    fireEvent.click(tab)
    expect(await screen.findByRole('button', { name: /Sana Gul/, expanded: false })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Details of the CNIC change for Sana Gul' })).toBeNull()
    expect(document.activeElement).toBe(tab)
  })
})

describe('CNIC changes section: a change that ended early', () => {
  it('does not call the punches of a replaced change "still to do"', async () => {
    const replaced = finishedJob({ status: 'SUPERSEDED', progress_percent: 40, counts: { total: 30, updated: 12, already: 0, not_sent_yet: 0, attention: 0, remaining: 18 } })
    stubApi({ all: [replaced] })
    render(<SectionHarness />)
    const head = await screen.findByRole('button', { name: /Hamid Khan/, expanded: false })
    // Nothing more is done by this change: the newer one took over.
    expect(head.textContent).toContain('30 punches · 18 not corrected')
    fireEvent.click(head)
    const detail = screen.getByRole('region', { name: 'Details of the CNIC change for Hamid Khan' })
    expect([...detail.querySelectorAll('.cnic-change-stats > div')].map((tile) => tile.textContent)).toEqual(['Punches30', 'Changed in Oracle12', 'Not corrected18'])
    expect(within(detail).queryByRole('progressbar')).toBeNull()
  })
})

describe('CNIC change cards: a kept idempotency key', () => {
  it('is dropped when the change is seen to have moved on, even without another action here', async () => {
    useFakeClock()
    const paused = job({ status: 'PAUSED', status_text: 'Paused', can: { decide: false, pause: false, resume: true, retry: false } })
    const { state, fetchMock } = stubApi({ active: [job()] })
    let drop = true
    state.mutate = () => {
      // The first pause reaches the server, but its answer is lost.
      if (drop) { drop = false; return response({ detail: 'gateway' }, 502) }
      return response({ job: paused })
    }
    const view = render(<CardsHarness revision={0} />)
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    await settle()
    expect(screen.getByRole('alert')).toBeTruthy()
    // The next read shows it paused; later someone else resumes it.
    state.active = [paused]
    await settle(CNIC_CHANGE_POLL_MS * 2)
    expect(screen.getByRole('button', { name: /Resume/ })).toBeTruthy()
    state.active = [job()]
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    fireEvent.click(screen.getByRole('button', { name: /Pause/ }))
    await settle()
    const pauses = posts(fetchMock, '/api/v2/cnic-changes/job-one/pause')
    expect(pauses).toHaveLength(2)
    expect(pauses[1].body.idempotency_key).not.toBe(pauses[0].body.idempotency_key)
  })
})

describe('CNIC changes: agreeing with what the dashboard sends', () => {
  const settled = { decide: false, pause: false, resume: false, retry: false }
  const NOW = '2026-12-04T06:00:00Z'
  /** A moment this many milliseconds before the (fake) present. */
  const ago = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString()
  const quick = (overrides: Record<string, unknown> = {}) => finishedJob({
    job_id: 'job-quick', created_at: ago(9_000), started_at: ago(8_000), finished_at: ago(6_000), updated_at: ago(6_000),
    detail_text: '12 punches corrected in Oracle.',
    counts: { total: 12, updated: 12, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 }, ...overrides,
  })
  /** The summary as zk_add/cnic_change_api.py answers it. */
  const dashboardSummary = (enabled: boolean, ready: boolean | null, code: string | null = null, text: string | null = null) => ({
    enabled, oracle: { ready, checked_at: ready === null ? null : NOW, code, text },
    awaiting_decision: 0, active: 1, attention: 0, counts: { active: 1, awaiting: 0, attention: 0, total: 1 },
  })

  it('gives a change that finished between two reads its card: once, and it can be dismissed', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    const old = finishedJob({ job_id: 'job-old', finished_at: ago(3_600_000) })
    const { state, fetchMock } = stubApi({ all: [old] })
    const view = render(<CardsHarness />)
    await settle()
    // The newest few changes are read with every full read.
    const recent = listCalls(fetchMock, 'all')
    expect(recent).toHaveLength(1)
    expect(recent[0].searchParams.get('limit')).toBe('5')
    expect(recent[0].searchParams.get('connector_id')).toBe('connector-one')
    // A change that finished an hour ago gets no card.
    expect(screen.queryByRole('article')).toBeNull()

    // An edit is confirmed by the machine and its 12 punches are corrected
    // within seconds: the change was never seen unfinished.
    state.all = [quick(), old]
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(within(card).getByText('CNIC change finished')).toBeTruthy()
    expect(within(card).getByText('All 12 punches now carry the new CNIC.')).toBeTruthy()
    expect(screen.getAllByRole('article')).toHaveLength(1)

    // Dismissed: the next reads do not bring it back, although it is still recent.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the finished change for Hamid Khan' }))
    expect(screen.queryByRole('article')).toBeNull()
    view.rerender(<CardsHarness revision={2} />)
    await settle(5_000)
    expect(listCalls(fetchMock, 'all')).toHaveLength(3)
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('shows that card after a reload too, and takes it away after a minute for good', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    const kept = quick({ status: 'KEPT', status_text: 'Past attendance left as it is', decision: 'KEEP', counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 } })
    stubApi({ all: [kept] })
    const view = render(<CardsHarness />)
    await settle()
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(within(card).getByText(/^The old punches stay with the person before\./)).toBeTruthy()
    await settle(CNIC_CHANGE_FINISHED_VISIBLE_MS)
    expect(screen.queryByRole('article')).toBeNull()
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('still gives that card when the clocks of the browser and the dashboard differ', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    // This browser's clock runs ten minutes ahead of the dashboard's.
    const behind = (ms: number) => ago(600_000 + ms)
    const old = finishedJob({ job_id: 'job-old', finished_at: behind(3_600_000) })
    const done = quick({ created_at: behind(9_000), started_at: behind(8_000), finished_at: behind(6_000), updated_at: behind(6_000) })
    const { state } = stubApi({ all: [old] })
    const view = render(<CardsHarness />)
    await settle()
    expect(screen.queryByRole('article')).toBeNull()
    // It was not there at the read a few seconds ago, so it is new, whatever its finish time says.
    state.all = [done, old]
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    expect(within(screen.getByRole('article', { name: 'Hamid Khan' })).getByText('All 12 punches now carry the new CNIC.')).toBeTruthy()
    // The older change was there before: it stays without a card.
    expect(screen.getAllByRole('article')).toHaveLength(1)
  })

  it('shows the latest one when a change it was following and one it never saw finish together', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    const followed = finishedJob({ finished_at: ago(20_000) })
    const { state } = stubApi({ active: [job()], details: { 'job-one': { job: followed, items: [] } } })
    const view = render(<CardsHarness />)
    await settle()
    state.active = []
    state.all = [quick({ user: { user_key: 'user-two', user_id: '2051', display_name: 'Sana Gul' } }), followed]
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    // One card, for the change that finished last.
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(within(screen.getByRole('article', { name: 'Sana Gul' })).getByText('All 12 punches now carry the new CNIC.')).toBeTruthy()
    // The next read does not swap it for the other one.
    view.rerender(<CardsHarness revision={2} />)
    await settle(5_000)
    expect(screen.getAllByRole('article')).toHaveLength(1)
    expect(screen.getByRole('article', { name: 'Sana Gul' })).toBeTruthy()
  })

  it('gives no such card to a change that is still listed as unfinished, or that was replaced', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    // The two lists are read at the same moment and may disagree for an instant.
    stubApi({
      active: [job()],
      all: [
        finishedJob({ finished_at: ago(2_000) }),
        finishedJob({ job_id: 'job-replaced', status: 'SUPERSEDED', status_text: 'Replaced by a newer change', finished_at: ago(2_000) }),
      ],
    })
    render(<CardsHarness />)
    await settle()
    const cards = screen.getAllByRole('article')
    expect(cards).toHaveLength(1)
    expect(within(cards[0]).queryByText('CNIC change finished')).toBeNull()
    expect(within(cards[0]).getByText('Correcting past attendance')).toBeTruthy()
  })

  it('gives the card to the change that took over, not to the one it replaced, when both ended at the same moment', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    // A change found on the machine waits for a decision.
    const earlier = awaitingJob()
    const { state } = stubApi({ active: [earlier], awaiting: [earlier] })
    const view = render(<CardsHarness />)
    await settle()
    expect(within(screen.getByRole('article', { name: 'Sana Gul' })).getByText('Waiting for your decision')).toBeTruthy()

    // The operator saves another CNIC for this person with "A different person
    // now uses this ID". The dashboard ends the earlier change as replaced and
    // records the new one as left as it is, both with the very same finish time.
    const at = ago(2_000)
    const replaced = awaitingJob({
      status: 'SUPERSEDED', status_text: 'Replaced by a newer change', detail_text: 'A newer CNIC change for this person took over.',
      finished_at: at, updated_at: at, can: settled,
    })
    const kept = awaitingJob({
      job_id: 'job-kept', source: 'OPERATOR_EDIT', status: 'KEPT', status_text: 'Past attendance left as it is',
      detail_text: 'Past attendance stays under the old CNIC.', decision: 'KEEP', decided_by: 'StateHealthAdmin', decided_at: at,
      old_cnic_masked: '35202-1234333-4', new_cnic_masked: '35202-1234555-6',
      created_at: at, created_by: 'StateHealthAdmin', finished_at: at, updated_at: at, can: settled,
    })
    state.active = []
    state.awaiting = []
    state.all = [kept, replaced]
    state.details['job-await'] = { job: replaced, items: [] }
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    // One card, and it is the new change's: what the operator just chose.
    const cards = screen.getAllByRole('article')
    expect(cards).toHaveLength(1)
    expect(within(cards[0]).getByText('CNIC change finished')).toBeTruthy()
    expect(within(cards[0]).getByText(/^The old punches stay with the person before\./)).toBeTruthy()
    expect(seen(cards[0])).toContain('35202-1234333-4')
    expect(seen(cards[0])).toContain('35202-1234555-6')
    expect(screen.queryByText('A newer CNIC change for this person replaced this one.')).toBeNull()
    // Dismissed: the replaced change is not brought up in its place.
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the finished change for Sana Gul' }))
    view.rerender(<CardsHarness revision={2} />)
    await settle(5_000)
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('still says that a change was replaced when the change that took over is not finished and has its own card', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    const earlier = awaitingJob()
    const { state } = stubApi({ active: [earlier], awaiting: [earlier] })
    const view = render(<CardsHarness />)
    await settle()
    const at = ago(2_000)
    const replaced = awaitingJob({ status: 'SUPERSEDED', status_text: 'Replaced by a newer change', finished_at: at, updated_at: at, can: settled })
    const taking = job({
      job_id: 'job-new', status: 'QUEUED', status_text: 'Waiting to start', detail_text: '', progress_percent: 0,
      user: { user_key: 'user-two', user_id: '2051', display_name: 'Sana Gul' },
      old_cnic_masked: '35202-1234333-4', new_cnic_masked: '35202-1234555-6', created_at: at, started_at: null, updated_at: at,
      counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 },
    })
    state.active = [taking]
    state.awaiting = []
    state.all = [taking, replaced]
    state.details['job-await'] = { job: replaced, items: [] }
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    const cards = screen.getAllByRole('article')
    expect(cards).toHaveLength(2)
    expect(within(cards[0]).getByText('Waiting to start')).toBeTruthy()
    expect(within(cards[1]).getByText('A newer CNIC change for this person replaced this one.')).toBeTruthy()
  })

  it('does not bring a dismissed card back when another machine is picked and this one is picked again', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    // Only the first machine has a change.
    stubApi({ all: [quick()] }, (path) => (
      new URL(path, 'https://add.test').searchParams.get('connector_id') === 'connector-two' ? response({ rows: [], next_cursor: null }) : undefined
    ))
    const view = render(<CardsHarness />)
    await settle()
    expect(within(screen.getByRole('article', { name: 'Hamid Khan' })).getByText('All 12 punches now carry the new CNIC.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the finished change for Hamid Khan' }))
    expect(screen.queryByRole('article')).toBeNull()

    view.rerender(<CardsHarness connector="connector-two" />)
    await settle()
    expect(screen.queryByRole('article')).toBeNull()
    // Back within the minute: the change is still among the newest, and it was dismissed.
    view.rerender(<CardsHarness connector="connector-one" />)
    await settle()
    expect(screen.queryByRole('article')).toBeNull()
    view.rerender(<CardsHarness connector="connector-one" revision={1} />)
    await settle(5_000)
    expect(screen.queryByRole('article')).toBeNull()
  })

  it('shows a finished card again that was only left behind, not dismissed, when its machine is picked again', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    stubApi({ all: [quick()] }, (path) => (
      new URL(path, 'https://add.test').searchParams.get('connector_id') === 'connector-two' ? response({ rows: [], next_cursor: null }) : undefined
    ))
    const view = render(<CardsHarness />)
    await settle()
    expect(screen.getByRole('article', { name: 'Hamid Khan' })).toBeTruthy()
    view.rerender(<CardsHarness connector="connector-two" />)
    await settle()
    expect(screen.queryByRole('article')).toBeNull()
    view.rerender(<CardsHarness connector="connector-one" />)
    await settle()
    expect(screen.getByRole('article', { name: 'Hamid Khan' })).toBeTruthy()
  })

  it('shows the cards without waiting for the answer about Oracle, which can take seconds', async () => {
    useFakeClock()
    let answer: (value: Response) => void = () => {}
    const { fetchMock } = stubApi({ all: [job()], active: [job()] }, (path) => (
      path.endsWith('/api/v2/cnic-changes/summary') ? new Promise<Response>((resolve) => { answer = resolve }) : undefined
    ))
    render(<SectionHarness withCards />)
    await settle()
    // Oracle hangs: the card is there all the same.
    expect(screen.getByRole('article', { name: 'Hamid Khan' })).toBeTruthy()
    expect(summaryCalls(fetchMock)).toHaveLength(1)
    expect(screen.queryByText(ORACLE_NOT_READY)).toBeNull()
    // More full reads do not pile up requests while the first is still out…
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await settle()
    expect(listCalls(fetchMock, 'awaiting')).toHaveLength(3)
    expect(summaryCalls(fetchMock)).toHaveLength(1)
    // …and what was asked meanwhile is asked once when it has answered.
    answer(response(dashboardSummary(true, true)))
    await settle()
    expect(summaryCalls(fetchMock)).toHaveLength(2)
    expect(screen.queryByText(ORACLE_NOT_READY)).toBeNull()
    // The newer answer is the one shown. No reason given: the fixed sentence.
    answer(response(dashboardSummary(true, false)))
    await settle()
    expect(summaryCalls(fetchMock)).toHaveLength(2)
    expect(screen.getAllByText(ORACLE_NOT_READY)).toHaveLength(1)
  })

  it('says why Oracle is not ready in the dashboard\'s own words, and "switched off" when that is why', async () => {
    const { state } = stubApi({
      all: [job()], active: [job()],
      summary: dashboardSummary(true, false, 'ORDS_AUTHENTICATION_FAILED', "Oracle did not accept the dashboard's sign-in."),
    })
    render(<SectionHarness />)
    const refused = "Oracle did not accept the dashboard's sign-in. CNIC changes are still saved, and the past attendance is corrected by itself once Oracle is ready."
    const banner = await screen.findByText(refused)
    expect(banner.closest('[role="note"]')).toBeTruthy()
    expect(screen.queryByText(ORACLE_NOT_READY)).toBeNull()

    state.summary = dashboardSummary(false, false, 'CNIC_CHANGE_DISABLED', 'Correcting past attendance is switched off.')
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText(PAST_ATTENDANCE_OFF)).toBeTruthy()
    expect(screen.queryByText(refused)).toBeNull()
    // Nothing is corrected by itself while it is off, so that is not promised.
    expect(document.querySelector('.cnic-change-oracle-note')?.textContent).not.toContain('by itself')

    // Oracle was not asked yet (ready is null): no banner.
    state.summary = dashboardSummary(true, null)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(document.querySelector('.cnic-change-oracle-note')).toBeNull())
  })

  it('keeps badge, sign and colour in step with the status line while a queued or running change waits for Oracle', async () => {
    // What the dashboard sends while Oracle is not ready: the status stays
    // QUEUED or RUNNING, the status line says "Waiting for Oracle" and `waiting` is filled.
    const shared = { code: 'ORACLE_SIDE_NOT_INSTALLED', text: 'The Oracle side of CNIC change is not installed yet.', since: '2026-12-04T05:01:00Z', next_try_at: null }
    const running = job({ status: 'RUNNING', status_text: 'Waiting for Oracle', waiting: shared, can: { ...settled, pause: true, retry: true } })
    const queued = job({
      job_id: 'job-queued', status: 'QUEUED', status_text: 'Waiting for Oracle', detail_text: 'Past attendance will be corrected when Oracle is ready.',
      user: { user_key: 'user-two', user_id: '2051', display_name: 'Sana Gul' }, started_at: null, progress_percent: 0,
      counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 },
      waiting: shared, can: { ...settled, pause: true, retry: true },
    })
    stubApi({ all: [running, queued], active: [running, queued] })
    render(<SectionHarness withCards />)
    await screen.findByRole('button', { name: /Sana Gul/, expanded: false })
    const rows = [...document.querySelectorAll<HTMLElement>('.cnic-change-row')]
    const badge = (row: HTMLElement) => {
      const node = row.querySelector('.status-badge') as HTMLElement
      return [node.textContent, node.querySelector('svg')?.getAttribute('data-icon'), node.className.includes('pattern-waiting')]
    }
    // Not "Correcting" or "Waiting to start" beside "Waiting for Oracle".
    expect(rows.map(badge)).toEqual([['Waiting for Oracle', 'clock', true], ['Waiting for Oracle', 'clock', true]])
    for (const name of ['Hamid Khan', 'Sana Gul']) {
      const card = await screen.findByRole('article', { name })
      expect(card.className).toContain('pattern-waiting')
      expect(card.className).not.toContain('cnic-change-tone-active')
      expect(card.querySelector('.command-symbol svg')?.getAttribute('data-icon')).toBe('clock')
      expect(card.querySelector('.cnic-change-status strong')?.textContent).toBe('Waiting for Oracle')
    }
    fireEvent.click(within(rows[0]).getByRole('button', { expanded: false }))
    expect(rows[0].querySelector('.cnic-change-row-progress')?.className).toContain('pattern-waiting')
  })

  it('works out the state a change is shown in from its status and whether it waits', () => {
    const waiting = { code: 'ORDS_UNAVAILABLE', text: 'Oracle is not answering.', since: null, next_try_at: null }
    expect(shownStatus({ status: 'RUNNING', waiting })).toBe('WAITING_ORACLE')
    expect(shownStatus({ status: 'QUEUED', waiting })).toBe('WAITING_ORACLE')
    expect(shownStatus({ status: 'RUNNING', waiting: null })).toBe('RUNNING')
    expect(shownStatus({ status: 'WAITING_ORACLE', waiting })).toBe('WAITING_ORACLE')
    // A change that is paused, waits for a decision or is finished keeps its own state.
    expect(shownStatus({ status: 'PAUSED', waiting })).toBe('PAUSED')
    expect(shownStatus({ status: 'AWAITING_DECISION', waiting })).toBe('AWAITING_DECISION')
    expect(shownStatus({ status: 'COMPLETED', waiting })).toBe('COMPLETED')
    // Without a status line from the dashboard, the headline uses the same state as the badge.
    const bare = normalizeCnicChangeJob({ job_id: 'job-one', status: 'QUEUED', waiting })
    expect(bare && statusLine(bare)).toBe('Waiting for Oracle')
  })

  it('calls the list of every unfinished change "Not finished", not "In progress"', async () => {
    const paused = job({ job_id: 'job-paused', status: 'PAUSED', status_text: 'Paused', can: { ...settled, resume: true } })
    const { state, fetchMock } = stubApi({ all: [awaitingJob(), paused], active: [awaitingJob(), paused], awaiting: [awaitingJob()] })
    render(<SectionHarness />)
    await screen.findAllByRole('listitem')
    expect(screen.queryByRole('button', { name: 'In progress' })).toBeNull()
    const before = sectionCalls(fetchMock, 'active').length
    fireEvent.click(screen.getByRole('button', { name: 'Not finished' }))
    await waitFor(() => expect(sectionCalls(fetchMock, 'active').length).toBe(before + 1))
    // The dashboard's "active" list holds what waits for a decision and what is paused too.
    const rows = await screen.findAllByRole('listitem')
    expect(rows.map((row) => row.querySelector('.status-badge')?.textContent)).toEqual(['Needs your decision', 'Paused'])

    state.active = []
    state.awaiting = []
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('Every change on this machine is finished.')).toBeTruthy()
    expect(screen.queryByText('No change is being worked on right now.')).toBeNull()
  })

  it('does not say "nothing was changed" over punches that need a look: for some, Oracle was corrected', async () => {
    const attention = finishedJob({
      status: 'COMPLETED_WITH_ATTENTION', can: { ...settled, retry: true },
      counts: { total: 212, updated: 211, already: 0, not_sent_yet: 0, attention: 1, remaining: 0 },
    })
    stubApi({
      all: [attention], attention: [attention],
      details: { 'job-one': { job: attention, next_cursor: null, items: [{
        event_time: '2026-03-03T04:14:05Z', punch: '0', state: 'NEEDS_REVIEW', code: 'LOCAL_UPDATE_FAILED',
        text: 'Oracle was corrected, but the dashboard could not save the new CNIC on this punch. Try again.',
      }] } },
    })
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Hamid Khan/, expanded: false }))
    const table = await screen.findByRole('table', { name: 'Punches that need a look.' })
    expect(within(table).getByText('Oracle was corrected, but the dashboard could not save the new CNIC on this punch. Try again.')).toBeTruthy()
    expect(table.textContent).not.toContain('Nothing was changed')
  })
})

describe('CNIC changes: saying what the dashboard says about a change', () => {
  const settled = { decide: false, pause: false, resume: false, retry: false }
  const NOW = '2026-12-04T06:00:00Z'
  const ago = (ms: number) => new Date(Date.parse(NOW) - ms).toISOString()
  const none = { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 }
  const NOT_DECIDED = 'A newer CNIC change for this person replaced this one before it was decided. Its punches stay under the old CNIC. Use Past CNICs to correct them.'
  const DIFFERENT_PERSON = 'A newer CNIC change says a different person now uses this ID, so this one stopped. 3 punches stay under the old CNIC. Oracle may already hold the new CNIC for some of them. They belong to the person who had this ID before. Do not use Past CNICs for them: it would move them to the person who has the ID now. Ask IT to correct them for the person who had this ID before, in the dashboard and in Oracle.'

  it('says in the open row what became of the punches of a replaced change', async () => {
    // Two changes on the machine in a row; the operator said "Same person" on the newer one.
    const newer = finishedJob({ job_id: 'job-newer', source: 'TERMINAL', detail_text: 'No past punches needed correcting.', counts: none })
    const replaced = awaitingJob({ status: 'SUPERSEDED', status_text: 'Replaced by a newer change', detail_text: NOT_DECIDED, finished_at: '2026-12-04T05:02:00Z', can: settled })
    stubApi({ all: [newer, replaced] })
    render(<SectionHarness />)
    const rows = await screen.findAllByRole('listitem')
    expect(rows[1].querySelector('.status-badge')?.textContent).toBe('Replaced')
    fireEvent.click(within(rows[1]).getByRole('button', { expanded: false }))
    const line = rows[1].querySelector('.cnic-change-row-detail .cnic-change-status')
    // Not only "replaced": the punches stay under the old CNIC, and where to correct them.
    expect(line?.textContent).toBe(NOT_DECIDED)
    expect(line?.querySelector('strong')?.textContent).toBe('A newer CNIC change for this person replaced this one before it was decided.')
    // The newer change's own row does not claim anything about them.
    fireEvent.click(within(rows[0]).getByRole('button', { expanded: false }))
    expect(rows[0].querySelector('.cnic-change-row-detail .cnic-change-status')?.textContent).toBe('There were no past punches to correct.')
  })

  it('never sends the operator to Past CNICs for a change stopped by "a different person"', async () => {
    const stopped = finishedJob({
      status: 'SUPERSEDED', status_text: 'Replaced by a newer change', detail_text: DIFFERENT_PERSON, progress_percent: 40,
      counts: { total: 5, updated: 2, already: 0, not_sent_yet: 0, attention: 0, remaining: 3 },
    })
    // The dashboard lists it under "needs a look", although no single punch is flagged.
    stubApi({ all: [stopped], attention: [stopped] })
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Hamid Khan/, expanded: false }))
    const detail = screen.getByRole('region', { name: 'Details of the CNIC change for Hamid Khan' })
    expect(detail.querySelector('.cnic-change-status')?.textContent).toBe(DIFFERENT_PERSON)
    expect(detail.textContent).not.toContain('Use Past CNICs')
    expect(within(detail).queryByRole('table')).toBeNull()
  })

  it('shows the dashboard\'s words on the finished card of a replaced change', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    const earlier = awaitingJob()
    const { state } = stubApi({ active: [earlier], awaiting: [earlier] })
    const view = render(<CardsHarness />)
    await settle()
    const at = ago(2_000)
    const replaced = awaitingJob({ status: 'SUPERSEDED', status_text: 'Replaced by a newer change', detail_text: NOT_DECIDED, finished_at: at, updated_at: at, can: settled })
    state.active = []
    state.awaiting = []
    state.all = [replaced]
    state.details['job-await'] = { job: replaced, items: [] }
    view.rerender(<CardsHarness revision={1} />)
    await settle(5_000)
    const card = screen.getByRole('article', { name: 'Sana Gul' })
    expect(card.querySelector('.cnic-change-status')?.textContent).toBe(NOT_DECIDED)
    expect(card.querySelector('.cnic-change-status strong')?.textContent).toBe('A newer CNIC change for this person replaced this one before it was decided.')
  })

  it('calls a change that is on hold "On hold", not "Waiting for Oracle", and says the reason once', async () => {
    const reason = 'This person\'s CNIC on the machine is no longer the one this change corrects to.'
    const held = job({
      status: 'WAITING_ORACLE', status_text: 'On hold',
      detail_text: `${reason} Past attendance is not corrected meanwhile. The dashboard checks again by itself.`,
      waiting: { code: 'CNIC_CHANGED_AGAIN', text: reason, since: '2026-12-04T05:01:00Z', next_try_at: null },
      counts: none, progress_percent: 0, started_at: null, can: { ...settled, pause: true, retry: true },
    })
    stubApi({ all: [held], active: [held] })
    render(<SectionHarness withCards />)
    const [row] = await screen.findAllByRole('listitem')
    const badge = row.querySelector('.status-badge') as HTMLElement
    // The reason is on the machine, not in Oracle; and no punches are being counted.
    expect([badge.textContent, badge.getAttribute('aria-label'), badge.querySelector('svg')?.getAttribute('data-icon')])
      .toEqual(['On hold', 'Status: On hold', 'alert'])
    expect(row.querySelector('.cnic-change-row-state small')?.textContent).toBe('')
    const card = screen.getByRole('article', { name: 'Hamid Khan' })
    expect(card.querySelector('.cnic-change-status strong')?.textContent).toBe('On hold')
    expect(seen(card).split(reason)).toHaveLength(2)
    expect(within(card).getByRole('button', { name: 'Try again now' })).toBeTruthy()
    fireEvent.click(within(row).getByRole('button', { expanded: false }))
    expect(seen(row).split(reason)).toHaveLength(2)
    // The state it is shown in, whether the dashboard names it or only gives the code.
    expect(shownStatus({ status: 'WAITING_ORACLE', status_text: 'On hold', waiting: null })).toBe('ON_HOLD')
    for (const code of ['CNIC_CHANGED_AGAIN', 'CNIC_CHANGE_USER_NOT_ACTIVE', 'CNIC_CHANGE_DUPLICATE_CNIC', 'DASHBOARD_ERROR']) {
      expect(shownStatus({ status: 'WAITING_ORACLE', waiting: { code, text: '', since: null, next_try_at: null } }), code).toBe('ON_HOLD')
    }
    // A change that really waits for Oracle keeps its own words.
    expect(shownStatus(waitingJob() as never)).toBe('WAITING_ORACLE')
  })

  it('says a wait for Oracle once, with when the next try is', async () => {
    useFakeClock()
    vi.setSystemTime(new Date(NOW))
    // After two minutes of HR's job running, the next try is minutes away.
    const waiting = waitingJob({
      waiting: { code: 'ORACLE_HR_SYNC_RUNNING', text: 'HR\'s attendance job is running in Oracle.', since: ago(180_000), next_try_at: new Date(Date.parse(NOW) + 320_000).toISOString() },
    })
    stubApi({ active: [waiting] })
    render(<CardsHarness />)
    await settle()
    const box = screen.getByRole('article', { name: 'Hamid Khan' }).querySelector('.cnic-change-waiting span')
    expect(box?.textContent).toBe('HR\'s attendance job is running in Oracle. Next try in 5 minutes.')
    expect(box?.textContent).not.toContain('a few seconds')
  })

  it('shows in the decision box what the dashboard says about the change', async () => {
    const carried = 'The CNIC was changed on the machine. Choose what to do with past attendance. An earlier correction for this person was not finished. Choosing the same person also finishes it.'
    const waiting = awaitingJob({ detail_text: carried })
    const { state } = stubApi({ all: [waiting], awaiting: [waiting], active: [waiting] })
    const view = render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Sana Gul/, expanded: false }))
    const words = () => screen.getByText('Is this still the same person?').closest('.cnic-change-decision')?.querySelector('p')?.textContent
    // "Same person" would also finish the earlier correction: said where the decision is taken.
    expect(words()).toBe(`${carried} Past attendance stays as it is until you decide.`)
    // A start date before the year 2000 cannot be picked.
    const date = screen.getByLabelText(/Only punches from/)
    expect(date.getAttribute('min')).toBe('2000-01-01')
    expect(date.getAttribute('max')).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    view.unmount()

    // A change the dashboard asks about because the edit carried no choice.
    const noChoice = awaitingJob({
      source: 'OPERATOR_EDIT', created_by: 'StateHealthAdmin',
      detail_text: 'The CNIC was changed in the dashboard without a choice for past attendance. Choose what to do with past attendance.',
    })
    state.all = [noChoice]; state.awaiting = [noChoice]; state.active = [noChoice]
    render(<SectionHarness />)
    fireEvent.click(await screen.findByRole('button', { name: /Sana Gul/, expanded: false }))
    expect(words()).toBe('The CNIC was changed in the dashboard without a choice for past attendance. Choose what to do with past attendance. Past attendance stays as it is until you decide.')
    expect(words()).not.toContain('on the machine')
    view.unmount()
  })
})
