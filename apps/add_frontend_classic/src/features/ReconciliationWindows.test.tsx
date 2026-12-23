import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, ReconciliationJob, ReconciliationPreflight } from '../types'
import { ReconciliationView } from './Reconciliation'

const device = {
  connector_id: 'test-connector', hardware_id: 'test-hardware', zone_id: 'ZONE-TEST', zone_name: 'Test',
  device_id: '17', display_name: 'ZONE-TEST-01', state: 'ONLINE', connected: true, firmware_family: 'zkt',
  zkt: { serial: 'TESTSERIAL1', connection_state: 'ONLINE', snapshot_complete: true },
} as unknown as Device
const hikvision = { ...device, firmware_family: 'hikvision' } as Device

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

const job = (overrides: Record<string, unknown> = {}) => ({
  job_id: 'job-one', mode: 'FULL_HISTORY_BASELINE', scope: 'ALL_RECORDS', status: 'RUNNING', phase: 'SCANNING_TERMINAL',
  wait_reason: null, error_code: null, error_message: null,
  operator_state: 'CAPTURING_SOURCE', operator_message: 'ADD is reading the machine.',
  source_exception_assurance: { total: 0, reviewed: 0, open: 0, invalid_time: 0, malformed: 0, state: 'NONE', cohort_digest: null },
  connector: { connector_id: device.connector_id, device_id: device.device_id, display_name: device.display_name, zone_id: device.zone_id, connected: true },
  terminal: { serial: 'TESTSERIAL1', generation: 1, cutoff_count: 1000, latest_count: 1000, record_size: 40, source_total_bytes: 40_000 },
  progress: {
    scanned: 500, remaining: 500, add_durable: 500, already_present: 0, terminal_duplicates: 0, blocked_identity: 0,
    quarantined: 0, oracle_target: 0, oracle_confirmed: 0, oracle_pending: 0, oracle_review_required: 0, retry_count: 0, auto_retry_count: 0,
  },
  checkpoint: { next_ordinal: 500, chain_digest: null, last_progress_at: minutesAgo(5) },
  assignment: {
    assignment_id: null, credit_start_ordinal: null, credit_end_ordinal: null, credit_committed_through: null,
    granted_at: null, expires_at: null, accepted_at: null, heartbeat_at: null,
  },
  eta: { low_seconds: null, high_seconds: null, confidence: 'UNAVAILABLE', unavailable_reason: 'COLLECTING_THROUGHPUT' },
  recovery: { operation_id: 'operation', source_epoch: 1, source_epoch_id: 'epoch', divergence: null },
  capture_certificate: null, oracle_certificate: null,
  requested_at: minutesAgo(200), started_at: minutesAgo(190), capture_certified_at: null, oracle_certified_at: null,
  completed_at: null, updated_at: minutesAgo(5), ...overrides,
}) as unknown as ReconciliationJob

const readiness = (overrides: Record<string, unknown> = {}) => ({
  eligible: true, ready_now: true, hard_blockers: [], waitable_blockers: [],
  terminal: { serial: 'TESTSERIAL1', connection_state: 'ONLINE', range_resume_verified: true },
  coverage: null, ...overrides,
}) as unknown as ReconciliationPreflight

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

type Answers = {
  jobs?: () => ReconciliationJob[]
  detail?: () => unknown
  preflight?: () => unknown
  enabled?: boolean
  listNeverAnswers?: boolean
}
const serve = ({ jobs = () => [job()], detail, preflight = () => readiness(), enabled = true, listNeverAnswers }: Answers = {}) =>
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://add.test').pathname
    if (path === '/api/v1/reconciliations') {
      if (listNeverAnswers) return new Promise<Response>(() => {})
      const rows = jobs()
      return json({
        enabled, rows, next_cursor: null, filtered_total: rows.length,
        scheduler: { policy: 'BOUNDED_PARALLEL_PER_DEVICE', device_concurrency: 6, active_scan_jobs: 0, waiting_scan_jobs: 0, available_scan_slots: 6 },
        totals: { all: rows.length, active: rows.length, queued_waiting: 0, paused: 0, attention: 0, completed: 0, cancelled: 0 },
      })
    }
    if (path === '/api/v1/source-exceptions')
      return json({ totals: { all: 0, open: 0, reviewed: 0, invalid_time: 0, malformed: 0, affected_terminals: 0 }, rows: [], next_cursor: null, filtered_total: 0 })
    if (path === '/api/v2/attendance-recovery/summary')
      return json({ delivery: { safe_retryable: 0, identity_held: 0, permanent_review: 0 } })
    if (path.endsWith('/reconciliations/preflight')) return json(await preflight())
    if (path === `/api/v1/devices/${device.connector_id}`) return json(device)
    if (path.startsWith('/api/v1/reconciliations/')) return json(detail?.() ?? jobs()[0])
    throw new Error(`Unexpected request: ${path}`)
  }))

function Harness({ terminal = device, revision = 0 }: { terminal?: Device; revision?: number }) {
  return <ReconciliationView devices={[terminal]} revision={revision} toast={useToast()} />
}

const choose = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Select terminal' }))
  fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[0])
}
const reconcileNow = () => screen.getByRole('button', { name: 'Reconcile now' }) as HTMLButtonElement
const card = async () => (await screen.findByRole('heading', { name: 'ZONE-TEST-01' })).closest('article') as HTMLElement
const smallLine = (article: HTMLElement) => article.querySelector('.reconciliation-job-message small') as HTMLElement

beforeEach(() => window.history.replaceState(null, '', '/reconciliation'))
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('Readiness panel', () => {
  it.each([
    { label: 'ZKT', terminal: device },
    { label: 'Hikvision', terminal: hikvision },
  ])('calls a job that is already open "Already started", not a fault ($label)', async ({ terminal }) => {
    serve({ preflight: () => readiness({
      eligible: false, ready_now: false,
      hard_blockers: [{ code: 'RECONCILIATION_ACTIVE', message: 'Device already has active reconciliation job-one.' }],
    }) })
    render(<Harness terminal={terminal} />)
    choose()
    expect(await screen.findByLabelText('Status: ALREADY STARTED')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Already started' }).closest('section')?.className).toBe('pattern-notice')
    expect(screen.getByText('This machine already has an open job. See it in the list below.')).toBeTruthy()
    expect(screen.queryByText('Hard blockers')).toBeNull()
    expect(reconcileNow().disabled).toBe(true)
    expect(reconcileNow().title).toBe('This machine already has an open job. See it in the list below.')
  })

  it('keeps the red box for a job that a person must look at', async () => {
    serve({ preflight: () => readiness({
      eligible: false, ready_now: false,
      hard_blockers: [{ code: 'RECONCILIATION_HELD', message: 'It is held for review.' }],
    }) })
    render(<Harness />)
    choose()
    expect(await screen.findByLabelText('Status: BLOCKED')).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Hard blockers' })).toBeTruthy()
    expect(screen.queryByText('Already started')).toBeNull()
  })

  it('lets the sign follow the chosen history', async () => {
    serve({ preflight: () => readiness({
      ready_now: false,
      waitable_blockers: [{ code: 'WAITING_FOR_DEVICE', message: 'Waiting for the terminal and ESP.' }],
      recent_tail: { eligible: true, ready_now: true, anchor_serial: 20, begin_serial: 10, reason: null },
      active_user_history: { eligible: false, user_count: null, reason: 'No complete user list.' },
    }) })
    render(<Harness terminal={hikvision} />)
    choose()
    expect(await screen.findByLabelText('Status: WAITING FOR SAFE WINDOW')).toBeTruthy()
    expect(screen.getByText('Safe-window waits')).toBeTruthy()
    const scope = screen.getByLabelText('History scope')
    fireEvent.change(scope, { target: { value: 'RECENT_TAIL' } })
    expect(screen.getByLabelText('Status: READY')).toBeTruthy()
    expect(reconcileNow().title).toBe('Starts now.')
    expect(screen.queryByText('Safe-window waits')).toBeNull()
    fireEvent.change(scope, { target: { value: 'ACTIVE_USERS' } })
    expect(screen.getByLabelText('Status: NOT AVAILABLE')).toBeTruthy()
    expect(reconcileNow().disabled).toBe(true)
  })

  const lines = async () => {
    const esp = (await screen.findByText('ESP connection')).closest('article') as HTMLElement
    const machine = screen.getByText('ZKT terminal').closest('article') as HTMLElement
    return { esp, machine, icon: (row: HTMLElement) => row.querySelector('svg')?.getAttribute('data-icon') }
  }

  it('does not call the machine online while its ESP is offline', async () => {
    serve()
    render(<Harness terminal={{ ...device, state: 'OFFLINE', connected: false }} />)
    choose()
    const { esp, machine, icon } = await lines()
    expect(esp.textContent).toContain('Offline; job will wait safely')
    expect(machine.textContent).toContain('Not known while the ESP is offline · TESTSERIAL1')
    expect(machine.textContent).not.toContain('ONLINE')
    expect(icon(machine)).toBe('clock')
  })

  it('treats a box that never connected as offline', async () => {
    serve()
    render(<Harness terminal={{ ...device, state: 'ONBOARDING', connected: false }} />)
    choose()
    const { esp, machine } = await lines()
    expect(esp.textContent).toContain('Offline; job will wait safely')
    expect(machine.textContent).toContain('Not known while the ESP is offline')
  })

  it.each(['ONLINE', 'STABLE'])('gives the tick to a machine that is %s behind a connected ESP', async (state) => {
    serve({ preflight: () => readiness({ terminal: { serial: 'TESTSERIAL1', connection_state: state, range_resume_verified: true } }) })
    render(<Harness />)
    choose()
    const { esp, machine, icon } = await lines()
    expect(esp.textContent).toContain('Online and authenticated')
    expect(machine.textContent).toContain(`${state} · TESTSERIAL1`)
    expect(icon(machine)).toBe('check')
  })

  it('can start as soon as the machine is ready, also while the job list still loads', async () => {
    serve({ listNeverAnswers: true })
    render(<Harness />)
    choose()
    await waitFor(() => expect(reconcileNow().disabled).toBe(false))
    expect(reconcileNow().title).toBe('Starts now.')
  })

  it('stays grey and says why when reconciliation is switched off', async () => {
    serve({ enabled: false })
    render(<Harness />)
    choose()
    await waitFor(() => expect(reconcileNow().title).toBe('Reconciliation is not enabled on this server.'))
    expect(reconcileNow().disabled).toBe(true)
  })

  it('finishes a check that takes longer than the pause between two updates', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    let slowMs = 6400
    const seen = { started: 0, cut: 0, done: 0 }
    serve()
    const quick = fetch
    const slow = async (count: boolean, input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await quick(input, init)
      return new Promise<Response>((resolve, reject) => {
        let over = false
        if (count) seen.started += 1
        const timer = setTimeout(() => { over = true; if (count) seen.done += 1; resolve(answer) }, slowMs)
        init?.signal?.addEventListener('abort', () => {
          if (over) return
          clearTimeout(timer)
          if (count) seen.cut += 1
          reject(new DOMException('cut', 'AbortError'))
        })
      })
    }
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'https://add.test').pathname
      return path.startsWith('/api/v1/devices/') ? slow(path.endsWith('/preflight'), input, init) : quick(input, init)
    }))
    let revision = 0
    const view = render(<Harness revision={0} />)
    const run = async (seconds: number) => {
      for (let second = 0; second < seconds; second += 1) {
        revision += 1
        view.rerender(<Harness revision={revision} />)
        await act(() => vi.advanceTimersByTimeAsync(1000))
      }
    }
    choose()
    await run(30)
    expect(screen.queryByText('ESP connection')).toBeTruthy()
    expect(reconcileNow().disabled).toBe(false)
    expect(seen.cut).toBe(0)
    expect(seen.done).toBeGreaterThanOrEqual(4) // the first one and the refreshes after it
    expect(seen.started - seen.done).toBeLessThanOrEqual(1) // one at a time
    // Quick answers keep the pace: at most one check per 5 s.
    slowMs = 300
    await run(8)
    const before = seen.started
    await run(20)
    expect(seen.started - before).toBeGreaterThanOrEqual(3)
    expect(seen.started - before).toBeLessThanOrEqual(5)
    expect(seen.cut).toBe(0)
  }, 60_000)
})

describe('Job card', () => {
  const eta = (minutes: number) => ({ low_seconds: 60, high_seconds: minutes * 60, confidence: 'HIGH', unavailable_reason: null })
  const noEta = (reason: string) => ({ low_seconds: null, high_seconds: null, confidence: 'UNAVAILABLE', unavailable_reason: reason })

  it.each([
    ['minutes', { eta: eta(57) }, 'Updated 5 minutes ago · About 57 min left'],
    ['hours', { eta: eta(950) }, 'Updated 5 minutes ago · About 16 h left'],
    ['days', { eta: eta(6138) }, 'Updated 5 minutes ago · About 4 days left'],
    ['no figures yet', {}, 'Updated 5 minutes ago · Time left not known yet'],
    ['checking Oracle', { operator_state: 'VERIFYING_ORACLE', eta: noEta('ORACLE_PROGRESS_RATE_UNAVAILABLE') }, 'Updated 5 minutes ago · Checking Oracle'],
    ['a queued job that never started', { status: 'QUEUED', started_at: null }, 'Updated 5 minutes ago · Not started yet'],
    ['a queued job that already read records', { status: 'QUEUED' }, 'Updated 5 minutes ago'],
    ['a job that waits for its box', { operator_state: 'WAITING_FOR_DEVICE', checkpoint: { last_progress_at: minutesAgo(300) } }, 'Updated 5 hours ago'],
    ['a finished job', { status: 'COMPLETED', operator_state: 'COMPLETED', eta: noEta('COMPLETED') }, 'Updated 5 minutes ago · Finished'],
    ['a cancelled job', { status: 'CANCELLED', operator_state: 'CANCELLED', eta: noEta('CANCELLED') }, 'Updated 5 minutes ago · Stopped'],
    ['a paused job', { status: 'PAUSED', operator_state: 'PAUSED', eta: noEta('PAUSED') }, 'Updated 5 minutes ago · Paused'],
    ['a recent tail', { scope: 'RECENT_TAIL', operator_state: 'FOLLOWING_TERMINAL_TAIL', eta: noEta('SCOPE_UNKNOWN') }, 'Updated 5 minutes ago · Keeps reading new punches'],
    ['a running job without progress', { checkpoint: { last_progress_at: minutesAgo(120) } }, 'No progress for 2 h'],
  ])('says the time left in normal words: %s', async (_, overrides, text) => {
    serve({ jobs: () => [job(overrides)] })
    render(<Harness />)
    expect(smallLine(await card()).textContent).toBe(text)
  })

  it.each([
    [null, '99%', '99'],
    [minutesAgo(5), '100%', '100'],
  ])('says 100%% for the terminal capture only when the reading is certified (%s)', async (certified, text, value) => {
    serve({ jobs: () => [job({ capture_certified_at: certified, progress: { ...job().progress, scanned: 1000 } })] })
    render(<Harness />)
    await card()
    const bar = screen.getByRole('progressbar', { name: 'Terminal capture progress' })
    expect(bar.getAttribute('aria-valuenow')).toBe(value)
    expect(bar.closest('section')?.textContent).toContain(text)
  })

  const tail = {
    mode: 'HIKVISION_SERIAL_HISTORY', scope: 'RECENT_TAIL', operator_state: 'FOLLOWING_TERMINAL_TAIL',
    recent_tail: { begin_serial: 10, last_serial: 30, anchor_serial: 20, records: 10, overlap_records: 10, caught_up: true },
  }

  it('says "Not counted" instead of false Oracle zeros on a recent tail', async () => {
    serve({ jobs: () => [job(tail)] })
    render(<Harness />)
    await card()
    const bar = screen.getByRole('progressbar', { name: 'Oracle assurance progress' })
    expect(bar.getAttribute('aria-valuetext')).toBe('Not counted')
    const section = bar.closest('section') as HTMLElement
    expect(within(section).getByText('Not counted')).toBeTruthy()
    expect(within(section).getByText('Oracle deliveries are not counted for a recent tail.')).toBeTruthy()
    expect(section.textContent).not.toContain('0 confirmed')
    expect(within(section).getByRole('link', { name: 'Check all saved attendance' })).toBeTruthy()
    expect(screen.queryByText(/identity held/)).toBeNull()
  })

  it('shows the Oracle numbers of a recent tail as soon as there are any, and those of other jobs always', async () => {
    serve({ jobs: () => [
      job({ ...tail, progress: { ...job().progress, oracle_target: 4, oracle_confirmed: 1, oracle_pending: 3 } }),
      job({ job_id: 'job-two' }),
    ] })
    render(<Harness />)
    expect(await screen.findByText(/^1 confirmed · 3 pending/)).toBeTruthy()
    expect(screen.getByText(/^0 confirmed · 0 pending/)).toBeTruthy()
    expect(screen.queryByText('Not counted')).toBeNull()
  })
})

describe('Inspect evidence', () => {
  it('follows the job list and keeps an opened entry open', async () => {
    const events = [
      { state: 'QUEUED', details: { note: 'first entry' }, created_at: minutesAgo(200) },
      { state: 'RUNNING', details: { note: 'second entry' }, created_at: minutesAgo(190) },
    ]
    let now = job({ events })
    serve({ jobs: () => [now] })
    const view = render(<Harness revision={0} />)
    fireEvent.click(within(await card()).getByRole('button', { name: 'Inspect evidence' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: /Queued/ }))
    expect(within(dialog).getByText(/"note": "first entry"/)).toBeTruthy()

    now = job({
      status: 'PAUSED', operator_state: 'PAUSED', updated_at: minutesAgo(0),
      events: [...events, { state: 'PAUSED', details: {}, created_at: minutesAgo(0) }],
    })
    view.rerender(<Harness revision={1} />)
    expect(await within(dialog).findByRole('heading', { name: 'Paused' })).toBeTruthy()
    expect(within(dialog).getByText(/"note": "first entry"/)).toBeTruthy()
    expect(within(dialog).queryByLabelText('Loading reconciliation evidence')).toBeNull()
  })

  it('keeps the newest facts when a later reading fails or an older answer comes last', async () => {
    let list = job({ updated_at: minutesAgo(5) })
    let answer: () => unknown = () => list
    serve({ jobs: () => [list], detail: () => answer() })
    const view = render(<Harness revision={0} />)
    fireEvent.click(within(await card()).getByRole('button', { name: 'Inspect evidence' }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByRole('heading', { name: 'Capturing source' })).toBeTruthy()
    const readings = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).endsWith('/reconciliations/job-one')).length

    // The list moves on, but the reading of the job brings an older state.
    let before = readings()
    answer = () => job({ operator_state: 'RECOVERING', updated_at: minutesAgo(60) })
    list = job({ updated_at: minutesAgo(3) })
    view.rerender(<Harness revision={1} />)
    await waitFor(() => expect(readings()).toBe(before + 1), { timeout: 8000 })
    await act(async () => { await new Promise((done) => setTimeout(done, 50)) })
    expect(within(dialog).getByRole('heading', { name: 'Capturing source' })).toBeTruthy()

    before = readings()
    answer = () => { throw new Error('offline') }
    list = job({ updated_at: minutesAgo(1) })
    view.rerender(<Harness revision={2} />)
    await waitFor(() => expect(readings()).toBe(before + 1), { timeout: 8000 })
    await act(async () => { await new Promise((done) => setTimeout(done, 50)) })
    expect(within(dialog).getByRole('heading', { name: 'Capturing source' })).toBeTruthy()
    expect(within(dialog).queryByRole('alert')).toBeNull()
  }, 25_000)
})
