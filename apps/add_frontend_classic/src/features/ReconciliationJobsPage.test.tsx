import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, ReconciliationJob, SourceException } from '../types'
import { ReconciliationView } from './Reconciliation'

const machine = (id: string, name: string, family?: 'hikvision') =>
  ({
    connector_id: id,
    hardware_id: `${id}-hardware`,
    zone_id: 'ZONE-MULTAN-01',
    zone_name: 'Multan',
    device_id: id === 'one' ? '17' : '18',
    display_name: name,
    state: 'ONLINE',
    connected: true,
    firmware_family: family,
    firmware_version: '2.4.5',
    zkt: { serial: `SERIAL-${id}`, snapshot_complete: true },
  }) as unknown as Device

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const makeJob = (id: string, overrides: Record<string, unknown> = {}) =>
  ({
    job_id: id,
    mode: 'FULL_HISTORY_BASELINE',
    status: 'RUNNING',
    phase: 'SCANNING',
    wait_reason: null,
    error_code: null,
    error_message: null,
    operator_state: 'CAPTURING_SOURCE',
    operator_message: 'ADD is committing terminal source records.',
    review_required: false,
    source_exception_assurance: null,
    connector: { connector_id: 'one', device_id: '17', display_name: `NAME-${id}`, zone_id: 'ZONE-MULTAN-01', connected: true },
    terminal: { serial: 'SERIAL-one', generation: 1, cutoff_count: 100, latest_count: 100, record_size: 40, source_total_bytes: 4000 },
    progress: {
      scanned: 10, remaining: 90, add_durable: 10, already_present: 0, terminal_duplicates: 0, blocked_identity: 0,
      quarantined: 0, oracle_target: 0, oracle_confirmed: 0, oracle_pending: 0, oracle_review_required: 0, retry_count: 0, auto_retry_count: 0,
    },
    checkpoint: { next_ordinal: 10, chain_digest: 'b'.repeat(64), last_progress_at: minutesAgo(5) },
    assignment: { assignment_id: null, heartbeat_at: null },
    eta: { low_seconds: null, high_seconds: null, confidence: 'WAITING', unavailable_reason: null },
    recovery: { source_epoch: 1, divergence: null },
    capture_certificate: null,
    oracle_certificate: null,
    requested_at: minutesAgo(600),
    started_at: minutesAgo(590),
    capture_certified_at: null,
    oracle_certified_at: null,
    completed_at: null,
    updated_at: minutesAgo(0),
    events: [],
    ...overrides,
  }) as unknown as ReconciliationJob

const exceptionRow = {
  id: 1842, connector_id: 'one', device_id: '17', display_name: 'LEDGER ROW', zone_id: 'ZONE-MULTAN-01',
  terminal_serial: 'SERIAL-one', terminal_generation: 1, ordinal: 11842, disposition: 'INVALID_TIME',
  error_code: 'IMPLAUSIBLE_TERMINAL_TIME', raw_timestamp: 0, observed_uid: '0', observed_user_id: null,
  raw_record_digest: 'c'.repeat(64), review_state: 'OPEN', reviewed_at: null, source_committed_cursor: 11843, cursor_advanced: true,
} as unknown as SourceException

const readyCheck = {
  eligible: true, ready_now: true, hard_blockers: [] as unknown[], waitable_blockers: [] as unknown[],
  terminal: null, coverage: null, source_protocol: 'hikvision-isapi-v1',
  recent_tail: undefined as unknown,
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A small ADD server. Each list can fail, or hold its answers until the test releases them. */
function fakeServer() {
  const totals = { all: 49, active: 20, queued_waiting: 6, paused: 4, attention: 2, completed: 10, cancelled: 7 }
  const server = {
    jobs: [makeJob('a')],
    jobsFiltered: 49,
    jobsNext: null as number | null,
    jobsFail: false,
    jobsHeld: false,
    jobTotals: totals,
    exceptions: [exceptionRow],
    exceptionTotals: { all: 1500, open: 666, reviewed: 834, invalid_time: 970, malformed: 336, affected_terminals: 9, identity_unresolved: 194 } as Record<string, number>,
    exceptionsNext: null as number | null,
    exceptionsFail: false,
    exceptionsHeld: false,
    recoveryFail: false,
    checkFail: false,
    checkHeld: false,
    check: readyCheck as Record<string, unknown>,
    detail: null as ReconciliationJob | null,
    jobCalls: [] as { query: URLSearchParams; signal?: AbortSignal | null; answer: () => void }[],
    exceptionCalls: [] as { query: URLSearchParams; signal?: AbortSignal | null; answer: () => void }[],
    recoveryCalls: 0,
  }
  const held = (
    calls: typeof server.jobCalls, hold: boolean, query: URLSearchParams, signal: AbortSignal | null | undefined, reply: () => Response,
  ) => new Promise<Response>((resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    const call = { query, signal, answer: () => resolve(reply()) }
    calls.push(call)
    if (!hold) call.answer()
  })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname === '/api/v1/reconciliations')
      return held(server.jobCalls, server.jobsHeld, url.searchParams, init?.signal, () => server.jobsFail
        ? json({ detail: 'Server is busy' }, 502)
        : json({
            enabled: true,
            scheduler: {
              policy: 'BOUNDED_PARALLEL_PER_DEVICE', device_concurrency: 6, active_scan_jobs: 5, waiting_scan_jobs: 8,
              available_scan_slots: 1, history_backlog: 77, history_backlog_limit: 10000,
            },
            rows: server.jobs, next_cursor: server.jobsNext, filtered_total: server.jobsFiltered, totals: server.jobTotals,
          }))
    if (url.pathname === '/api/v1/source-exceptions')
      return held(server.exceptionCalls, server.exceptionsHeld, url.searchParams, init?.signal, () => server.exceptionsFail
        ? json({ detail: 'Server is busy' }, 502)
        : json({ totals: server.exceptionTotals, rows: server.exceptions, next_cursor: server.exceptionsNext, filtered_total: server.exceptions.length ? 1500 : 0 }))
    if (url.pathname === '/api/v2/attendance-recovery/summary') {
      server.recoveryCalls += 1
      return server.recoveryFail
        ? json({ detail: 'Server is busy' }, 502)
        : json({ delivery: { safe_retryable: 4, identity_held: 2, permanent_review: 1 }, source: { zkt_invalid_time: 9337 } })
    }
    if (url.pathname === '/api/v2/source-corrections/candidates') return json({ rows: [] })
    if (url.pathname.endsWith('/reconciliations/preflight') && server.checkHeld)
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))))
    if (url.pathname.endsWith('/reconciliations/preflight'))
      return server.checkFail ? json({ detail: 'Request failed' }, 502) : json(server.check)
    if (url.pathname.startsWith('/api/v1/reconciliations/')) return json(server.detail || server.jobs[0])
    if (url.pathname.startsWith('/api/v1/devices/')) return json({})
    return json({})
  }))
  return server
}

function Page({ devices = [machine('one', 'FIRST'), machine('two', 'SECOND')], revision = 0 }: { devices?: Device[]; revision?: number }) {
  const toast = useToast()
  return <ReconciliationView devices={devices} revision={revision} toast={toast} />
}

const tile = (label: string) => screen.getByText(label).closest('article') as HTMLElement
const card = (name: string) => screen.getByRole('heading', { name }).closest('article') as HTMLElement
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const chooseMachine = (name: RegExp) => {
  fireEvent.click(screen.getByRole('button', { name: /Select terminal|Change terminal/ }))
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name }))
}

beforeEach(() => window.history.replaceState(null, '', '/reconciliation'))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Slow answers while punches arrive', () => {
  it('shows a slow refresh: more punches do not cancel it, and one refresh follows', async () => {
    const server = fakeServer()
    const view = render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    server.jobsHeld = true
    view.rerender(<Page revision={1} />)
    await waitFor(() => expect(server.jobCalls).toHaveLength(2))
    for (let revision = 2; revision <= 13; revision += 1) {
      await pause(500)
      view.rerender(<Page revision={revision} />)
    }
    expect(server.jobCalls).toHaveLength(2)
    expect(server.jobCalls[1].signal?.aborted).toBe(false)
    // A quiet live update never makes the list pale or changes the number to a word.
    expect(document.querySelector('.reconciliation-job-list.is-loading')).toBeNull()
    expect(screen.getByText('49 jobs, 32 open')).toBeTruthy()
    server.jobsFiltered = 50
    server.jobCalls[1].answer()
    await screen.findByText('50 jobs, 32 open')
    await waitFor(() => expect(server.jobCalls).toHaveLength(3))
  }, 30_000)

  it('Refresh keeps the answer on its way, reads once more, and says so until that answer is in', async () => {
    const server = fakeServer()
    const view = render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    server.jobsHeld = true
    view.rerender(<Page revision={1} />)
    await waitFor(() => expect(server.jobCalls).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Refreshing…' }))
    expect(server.jobCalls).toHaveLength(2)
    expect(server.jobCalls[1].signal?.aborted).toBe(false)
    server.jobCalls[1].answer()
    await waitFor(() => expect(server.jobCalls).toHaveLength(3))
    await pause(50)
    expect(screen.getByRole('button', { name: 'Refreshing…' }).getAttribute('aria-busy')).toBe('true')
    server.jobCalls[2].answer()
    expect(await screen.findByRole('button', { name: 'Refresh' })).toBeTruthy()
    await pause(50)
    expect(server.jobCalls).toHaveLength(3)
  }, 30_000)

  it('Refresh on Recovery says so until both reads are done', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=recovery')
    const server = fakeServer()
    render(<Page />)
    await waitFor(() => expect(tile('Safe delivery').textContent).toContain('4'))
    server.exceptionsHeld = true
    const before = server.exceptionCalls.length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(server.exceptionCalls).toHaveLength(before + 1))
    expect(screen.getByRole('button', { name: 'Refreshing…' })).toBeTruthy()
    server.exceptionCalls[before].answer()
    expect(await screen.findByRole('button', { name: 'Refresh' })).toBeTruthy()
  })

  it('reads a tab again when it opens, and keeps its rows meanwhile', async () => {
    const server = fakeServer()
    render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    await waitFor(() => expect(server.exceptionCalls).toHaveLength(1))
    server.exceptionsHeld = true
    fireEvent.click(screen.getByRole('tab', { name: /Source exceptions/ }))
    await waitFor(() => expect(server.exceptionCalls).toHaveLength(2))
    expect(screen.getByText('LEDGER ROW')).toBeTruthy()
    server.exceptionTotals = { ...server.exceptionTotals, open: 123 }
    server.exceptionCalls[1].answer()
    expect(await screen.findByRole('tab', { name: /Source exceptions\s*123/ })).toBeTruthy()
  })
})

describe('A search shows that ADD is working', () => {
  it('makes the old jobs pale and says Loading… until the answer is in', async () => {
    const server = fakeServer()
    render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    server.jobsHeld = true
    server.jobsFiltered = 3
    fireEvent.change(screen.getByLabelText('Search reconciliation jobs'), { target: { value: 'second' } })
    expect(await screen.findByText('Loading…')).toBeTruthy()
    expect(document.querySelector('.reconciliation-job-list')?.className).toContain('is-loading')
    await waitFor(() => expect(server.jobCalls).toHaveLength(2))
    server.jobCalls[1].answer()
    expect(await screen.findByText('3 matching')).toBeTruthy()
    expect(document.querySelector('.reconciliation-job-list')?.className).not.toContain('is-loading')
  })

  it('does the same for source exceptions', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    const server = fakeServer()
    render(<Page />)
    await screen.findByText('1,500 rows, 666 open')
    server.exceptionsHeld = true
    fireEvent.change(screen.getByLabelText('Review state'), { target: { value: 'OPEN' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    expect(await screen.findByText('Loading…')).toBeTruthy()
    expect(document.querySelector('.reconciliation-exception-list')?.className).toContain('is-loading')
    server.exceptionCalls.at(-1)?.answer()
    expect(await screen.findByText('1,500 matching')).toBeTruthy()
    expect(document.querySelector('.reconciliation-exception-list')?.className).not.toContain('is-loading')
  })
})

describe('A search that failed', () => {
  it('never gives the number of the old list as the result, on both lists', async () => {
    const server = fakeServer()
    const view = render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    server.jobsFail = true
    fireEvent.change(screen.getByLabelText('Search reconciliation jobs'), { target: { value: 'second' } })
    expect(await screen.findByText('Not loaded')).toBeTruthy()
    expect(screen.getByText(/Existing rows remain visible/)).toBeTruthy()
    expect(screen.queryByText('49 matching')).toBeNull()
    // The next live update asks again: still no number of the old list, then the real one.
    server.jobsFail = false
    server.jobsHeld = true
    server.jobsFiltered = 3
    const before = server.jobCalls.length
    view.rerender(<Page revision={1} />)
    await waitFor(() => expect(server.jobCalls).toHaveLength(before + 1))
    // The red box stays until the answer is in, so the sign beside the heading says the same.
    expect(screen.getByText('Not loaded')).toBeTruthy()
    expect(screen.queryByText('49 matching')).toBeNull()
    server.jobCalls[before].answer()
    expect(await screen.findByText('3 matching')).toBeTruthy()

    fireEvent.click(screen.getByRole('tab', { name: /Source exceptions/ }))
    await screen.findByText('1,500 rows, 666 open')
    server.exceptionsFail = true
    fireEvent.change(screen.getByLabelText('Review state'), { target: { value: 'OPEN' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    expect(await screen.findByText('Not loaded')).toBeTruthy()
    expect(screen.queryByText('1,500 matching')).toBeNull()
  })
})

describe('Older rows after a search that failed', () => {
  it('are not added below the rows of the old search, on both lists', async () => {
    const server = fakeServer()
    server.jobsNext = 7
    server.exceptionsNext = 8
    render(<Page />)
    await screen.findByText('1 of 49 matching jobs loaded')
    server.jobsFail = true
    fireEvent.change(screen.getByLabelText('Search reconciliation jobs'), { target: { value: 'second' } })
    await screen.findByText('Not loaded')
    const olderJobs = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Load older jobs' })
    expect(olderJobs().disabled).toBe(true)
    expect(screen.queryByText('1 of 49 matching jobs loaded')).toBeNull()
    server.jobsFail = false
    server.jobsFiltered = 3
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('1 of 3 matching jobs loaded')).toBeTruthy()
    expect(olderJobs().disabled).toBe(false)

    fireEvent.click(screen.getByRole('tab', { name: /Source exceptions/ }))
    await screen.findByText('1 of 1,500 matching exceptions loaded')
    server.exceptionsFail = true
    fireEvent.change(screen.getByLabelText('Review state'), { target: { value: 'OPEN' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    await screen.findByText('Not loaded')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Load older exceptions' }).disabled).toBe(true)
    expect(screen.queryByText('1 of 1,500 matching exceptions loaded')).toBeNull()
  })

  it('can still be loaded after a live update of the same search failed', async () => {
    const server = fakeServer()
    server.jobsNext = 7
    const view = render(<Page />)
    await screen.findByText('1 of 49 matching jobs loaded')
    server.jobsFail = true
    view.rerender(<Page revision={1} />)
    await screen.findByText(/Existing rows remain visible/)
    expect(screen.getByText('49 jobs, 32 open')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Load older jobs' }).disabled).toBe(false)
  })
})

describe('Numbers that are not known yet', () => {
  it('shows dashes while the page loads and after an error, never a made-up zero', async () => {
    const server = fakeServer()
    server.jobsHeld = true
    server.jobsFail = true
    server.exceptionsFail = true
    server.recoveryFail = true
    render(<Page />)
    const expectDashes = () => {
      for (const label of ['Active terminal scans', 'Queued and waiting', 'Available scan slots', 'Oracle history backlog'])
        expect(tile(label).querySelector('strong')?.textContent).toBe('—')
      expect(tile('Oracle history backlog').textContent).toContain('Safe limit —')
      expect(tile('Available scan slots').className).toContain('metric-neutral')
      for (const tab of screen.getAllByRole('tab')) expect(tab.textContent).toMatch(/—$/)
      expect(screen.queryByText('No open or recent reconciliation jobs')).toBeNull()
    }
    expect(screen.getByText('Loading…')).toBeTruthy()
    expectDashes()
    await waitFor(() => expect(server.jobCalls).toHaveLength(1))
    server.jobCalls[0].answer()
    expect(await screen.findByText('Not loaded')).toBeTruthy()
    expectDashes()
    server.jobsFail = false
    server.jobsHeld = false
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('49 jobs, 32 open')).toBeTruthy()
    expect(tile('Available scan slots').textContent).toContain('1/6')
    expect(screen.getByRole('tab', { name: /Jobs\s*32/ })).toBeTruthy()
  })

  it('shows five dashes and no empty message on Source exceptions after an error', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    fakeServer().exceptionsFail = true
    render(<Page />)
    expect(await screen.findByText('Not loaded')).toBeTruthy()
    for (const label of ['Open exceptions', 'Invalid timestamps', 'Malformed rows', 'Affected terminals', 'Missing identity references']) {
      expect(tile(label).querySelector('strong')?.textContent).toBe('—')
      expect(tile(label).className).toContain('metric-neutral')
    }
    expect(screen.queryByText('No source exceptions have been recorded.')).toBeNull()
  })

  it('shows dashes on Recovery until its figures are there', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=recovery')
    const server = fakeServer()
    server.recoveryFail = true
    server.exceptionsFail = true
    render(<Page />)
    await screen.findAllByRole('alert')
    for (const label of ['Safe delivery', 'Missing outbox', 'Active in-flight', 'Identity held', 'Source review']) {
      expect(tile(label).querySelector('strong')?.textContent).toBe('—')
      expect(tile(label).className).toContain('metric-neutral')
    }
    expect(screen.getByText('— identity-held events remain saved for review.')).toBeTruthy()
    server.recoveryFail = false
    server.exceptionsFail = false
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('Punches to check. Invalid ZKT times so far: 9,337')).toBeTruthy()
    expect(await screen.findByText('666 open')).toBeTruthy()
  })

  it('keeps the last Recovery number when a later count fails', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const server = fakeServer()
      render(<Page />)
      await screen.findByRole('tab', { name: /Recovery\s*7/ })
      server.recoveryFail = true
      await vi.advanceTimersByTimeAsync(61_000)
      expect(server.recoveryCalls).toBeGreaterThan(1)
      expect(screen.getByRole('tab', { name: /Recovery\s*7/ })).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('What the numbers mean', () => {
  it('explains each tab number and says which boxes also count reviewed records', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    const server = fakeServer()
    render(<Page />)
    await screen.findByText('1,500 rows, 666 open')
    expect(screen.getByRole('tab', { name: /Jobs/ }).title).toBe('Open jobs: running, waiting, paused or needing attention')
    expect(screen.getByRole('tab', { name: /Source/ }).title).toBe('Source exceptions still waiting for review')
    expect(screen.getByRole('tab', { name: /Recovery/ }).title).toBe('Saved punches not confirmed in Oracle yet')
    expect(tile('Open exceptions').textContent).not.toContain('Open and reviewed')
    for (const label of ['Invalid timestamps', 'Malformed rows', 'Missing identity references'])
      expect(tile(label).textContent).toContain('Open and reviewed')
    expect(tile('Invalid timestamps').className).toContain('metric-warning')
    server.exceptionTotals = { ...server.exceptionTotals, open: 0, identity_unresolved: 0 }
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByText('1,500 rows, 0 open')
    expect(document.querySelector('.metric-warning')).toBeNull()
  })

  it('says beside the button that clearing the history also stops open jobs', async () => {
    fakeServer()
    render(<Page />)
    expect(screen.getByText(/Clear reconcile history also stops jobs that are still open\./)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: /Source exceptions/ }))
    expect(screen.queryByText(/also stops jobs that are still open/)).toBeNull()
    await screen.findByText('LEDGER ROW')
  })

  it('names the button that brings the records back when the filters find nothing', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    fakeServer().exceptions = []
    render(<Page />)
    expect(await screen.findByText('Valid terminal rows remain in the immutable attendance ledger.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Review state'), { target: { value: 'REVIEWED' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    expect(await screen.findByText('Press Clear all to see all records again.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(await screen.findByText('Valid terminal rows remain in the immutable attendance ledger.')).toBeTruthy()
  })
})

describe('Job cards', () => {
  const eta = (high_seconds: number) => ({ low_seconds: 1, high_seconds, confidence: 'HIGH', unavailable_reason: null })
  it('says since when a running job made no progress, and stops the moving dot', async () => {
    const old = { next_ordinal: 0, chain_digest: null, last_progress_at: minutesAgo(125) }
    fakeServer().jobs = [
      makeJob('stuck', { checkpoint: old }),
      makeJob('oracle', { checkpoint: old, operator_state: 'VERIFYING_ORACLE', capture_certified_at: minutesAgo(300) }),
      makeJob('never', { checkpoint: null, started_at: minutesAgo(45) }),
      makeJob('tail', { scope: 'RECENT_TAIL', checkpoint: old, operator_state: 'FOLLOWING_TERMINAL_TAIL' }),
      makeJob('turn', { checkpoint: { ...old, last_progress_at: minutesAgo(300) }, operator_state: 'WAITING_FOR_ITS_TURN' }),
      makeJob('fresh', { eta: eta(6138 * 60) }),
      makeJob('queued', { status: 'QUEUED', started_at: null, updated_at: minutesAgo(300) }),
    ]
    render(<Page />)
    await screen.findByRole('heading', { name: 'NAME-stuck' })
    const line = (id: string) => card(`NAME-${id}`).querySelector('.reconciliation-job-message small') as HTMLElement
    const dot = (id: string) => card(`NAME-${id}`).querySelector('header .status-badge > i')
    expect(line('stuck').textContent).toBe('No progress for 2 h 5 min')
    expect(line('stuck').className).toBe('is-stalled')
    expect(dot('stuck')).toBeNull()
    expect(line('oracle').textContent).toBe('No progress for 2 h 5 min')
    expect(line('never').textContent).toBe('No progress for 45 min')
    expect(line('tail').textContent).toBe('Updated 2 hours ago · Keeps reading new punches')
    expect(dot('tail')).not.toBeNull()
    expect(line('turn').textContent).toBe('Updated 5 hours ago')
    expect(line('turn').className).toBe('')
    expect(line('fresh').textContent).toBe('Updated 5 minutes ago · About 4 days left')
    expect(dot('fresh')).not.toBeNull()
    expect(line('queued').textContent).toBe('Updated 5 hours ago · Not started yet')
  })

  it.each([
    ['RECENT_TAIL', 'RUNNING', 'Not for a recent tail'],
    ['ALL_RECORDS', 'CANCELLED', 'Not certified'],
    ['ALL_RECORDS', 'RUNNING', 'Pending'],
  ])('writes the right word for a missing certificate (%s, %s)', async (scope, status, word) => {
    const server = fakeServer()
    server.jobs = [makeJob('a', { scope, status, operator_state: status === 'RUNNING' ? 'CAPTURING_SOURCE' : status })]
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect evidence' }))
    const evidence = await screen.findByRole('dialog')
    const facts = await within(evidence).findByText('Capture certified')
    expect(facts.nextElementSibling?.textContent).toBe(word)
    expect(within(evidence).getByText('Oracle certified').nextElementSibling?.textContent).toBe(word)
    expect([...evidence.querySelectorAll('pre')].every((pre) => pre.textContent?.includes(word))).toBe(true)
  })
})

describe('Readiness of the chosen machine', () => {
  const sign = () => document.querySelector('.reconciliation-start-actions .status-badge')?.textContent
  const start = () => screen.getByRole('button', { name: 'Reconcile now' }) as HTMLButtonElement
  const hikvision = [machine('one', 'FIRST', 'hikvision'), machine('two', 'SECOND', 'hikvision')]

  it('says Not checked with a Retry button when the check fails', async () => {
    const server = fakeServer()
    server.checkFail = true
    const view = render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    chooseMachine(/FIRST/)
    expect(sign()).toBe('Checking')
    const box = await screen.findByRole('alert')
    expect(sign()).toBe('Not checked')
    expect(box.textContent).toContain('Readiness could not be checked')
    expect(start().title).toBe('Readiness could not be checked. Press Retry.')
    server.checkFail = false
    fireEvent.click(within(box).getByRole('button', { name: 'Retry' }))
    expect(sign()).toBe('Checking')
    await waitFor(() => expect(sign()).toBe('Ready'))
    expect(screen.queryByRole('alert')).toBeNull()
    // A later failed check leaves the loaded panel alone.
    server.checkFail = true
    view.rerender(<Page revision={1} />)
    await pause(100)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await pause(100)
    expect(sign()).toBe('Ready')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says so too when a refresh cut the first check and then failed', async () => {
    const server = fakeServer()
    server.checkHeld = true
    render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    chooseMachine(/FIRST/)
    expect(sign()).toBe('Checking')
    server.checkHeld = false
    server.checkFail = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const box = await screen.findByRole('alert')
    expect(within(box).getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(sign()).toBe('Not checked')
  })

  it('starts every newly chosen machine with Full history', async () => {
    fakeServer()
    render(<Page devices={hikvision} />)
    await screen.findByText('49 jobs, 32 open')
    chooseMachine(/FIRST/)
    const scope = () => screen.getByLabelText('History scope') as HTMLSelectElement
    fireEvent.change(scope(), { target: { value: 'RECENT_TAIL' } })
    expect(scope().value).toBe('RECENT_TAIL')
    chooseMachine(/SECOND/)
    await waitFor(() => expect(scope().value).toBe('ALL_RECORDS'))
  })

  it('says Ready for a recent tail that can start although the full history waits', async () => {
    fakeServer().check = {
      ...readyCheck,
      ready_now: false,
      waitable_blockers: [{ code: 'WAITING_FOR_DEVICE', message: 'Waiting for the terminal and ESP.' }],
      recent_tail: { eligible: true, ready_now: true, anchor_serial: 5, begin_serial: 1, reason: null },
    }
    render(<Page devices={hikvision} />)
    await screen.findByText('49 jobs, 32 open')
    chooseMachine(/FIRST/)
    await waitFor(() => expect(sign()).toBe('Waiting for safe window'))
    expect(screen.getByText('Safe-window waits')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('History scope'), { target: { value: 'RECENT_TAIL' } })
    expect(sign()).toBe('Ready')
    expect(start().title).toBe('Starts now.')
    expect(screen.queryByText('Safe-window waits')).toBeNull()
    fireEvent.change(screen.getByLabelText('History scope'), { target: { value: 'ALL_RECORDS' } })
    expect(sign()).toBe('Waiting for safe window')
    expect(screen.getByText('Safe-window waits')).toBeTruthy()
  })

  it('never says Ready for a recent tail when a job is already open or the tail is refused', async () => {
    const server = fakeServer()
    server.check = {
      ...readyCheck,
      eligible: false,
      ready_now: false,
      hard_blockers: [{ code: 'RECONCILIATION_ACTIVE', message: 'Device already has active reconciliation x.' }],
      recent_tail: { eligible: true, ready_now: true, anchor_serial: 5, begin_serial: 1, reason: null },
    }
    render(<Page devices={hikvision} />)
    await screen.findByText('49 jobs, 32 open')
    chooseMachine(/FIRST/)
    await waitFor(() => expect(sign()).toBe('Already started'))
    fireEvent.change(screen.getByLabelText('History scope'), { target: { value: 'RECENT_TAIL' } })
    expect(sign()).toBe('Already started')
    expect(start().disabled).toBe(true)
    server.check = { ...readyCheck, recent_tail: { eligible: false, anchor_serial: null, begin_serial: null, reason: 'No resume point.' } }
    chooseMachine(/SECOND/)
    await waitFor(() => expect(sign()).toBe('Ready'))
    fireEvent.change(screen.getByLabelText('History scope'), { target: { value: 'RECENT_TAIL' } })
    expect(sign()).toBe('Not available')
    expect(start().disabled).toBe(true)
  })
})

describe('Source exceptions', () => {
  it('closes Advanced after Apply filters and with Escape, and keeps the keyboard place', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    fakeServer()
    render(<Page />)
    await screen.findByText('LEDGER ROW')
    const box = document.querySelector('details.reconciliation-advanced-filters') as HTMLDetailsElement
    const button = box.querySelector('summary') as HTMLElement
    button.tabIndex = 0
    const field = screen.getByLabelText('Exact ordinal')
    box.open = true
    field.focus()
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    expect(box.open).toBe(false)
    expect(document.activeElement).toBe(button)
    box.open = true
    field.focus()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(box.open).toBe(false)
    expect(document.activeElement).toBe(button)
  })

  it('keeps the history changes box when somebody searched on Jobs, and follows the chosen machine', async () => {
    const changed = (id: string, connector: string) => makeJob(id, {
      connector: { connector_id: connector, device_id: '1', display_name: `NAME-${id}`, zone_id: 'ZONE-MULTAN-01', connected: true },
      recovery: { source_epoch: 1, divergence: { divergence_id: `d-${id}`, ordinal: 1200, observation_count: 2 } },
    })
    const server = fakeServer()
    server.jobs = [changed('a', 'one'), changed('b', 'two')]
    render(<Page />)
    await screen.findByText('49 jobs, 32 open')
    server.jobs = []
    fireEvent.change(screen.getByLabelText('Search reconciliation jobs'), { target: { value: 'nothing' } })
    await screen.findByText('No reconciliation jobs match these filters')
    fireEvent.click(screen.getByRole('tab', { name: /Source exceptions/ }))
    const links = () => [...document.querySelectorAll('.reconciliation-change-links button')].map((link) => link.textContent)
    expect(links()).toEqual(['NAME-a · ordinal 1,200', 'NAME-b · ordinal 1,200'])
    expect(screen.getByText(/returned a different record than the one ADD saved/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Device'), { target: { value: 'two' } })
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    await waitFor(() => expect(links()).toEqual(['NAME-b · ordinal 1,200']))
    await screen.findByText('1,500 matching')
  })
})
