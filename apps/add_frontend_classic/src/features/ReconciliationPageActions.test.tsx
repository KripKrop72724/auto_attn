import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { useToast } from '../App'
import type { Device, ReconciliationJob } from '../types'
import { ReconciliationView } from './Reconciliation'

const machine = (id: string, name: string, extra: Record<string, unknown> = {}) =>
  ({
    connector_id: id, hardware_id: `${id}-hardware`, zone_id: 'ZONE-TEST-01', zone_name: 'Test zone', device_id: '1',
    display_name: name, state: 'ONLINE', connected: true, firmware_version: '2.4.5',
    zkt: { serial: `SERIAL-${id}`, snapshot_complete: true }, ...extra,
  }) as unknown as Device

const counts = {
  scanned: 10, remaining: 90, add_durable: 10, already_present: 0, terminal_duplicates: 0, blocked_identity: 0, quarantined: 0,
  oracle_target: 0, oracle_confirmed: 0, oracle_pending: 0, oracle_review_required: 0, retry_count: 0, auto_retry_count: 0,
}
const makeJob = (id: string, overrides: Record<string, unknown> = {}) =>
  ({
    job_id: id, mode: 'FULL_HISTORY_BASELINE', status: 'RUNNING', phase: 'SCANNING', wait_reason: null, error_code: null, error_message: null,
    operator_state: 'CAPTURING_SOURCE', operator_message: 'ADD is committing terminal source records.', review_required: false,
    source_exception_assurance: null,
    connector: { connector_id: 'one', device_id: '1', display_name: `NAME-${id}`, zone_id: 'ZONE-TEST-01', connected: true },
    terminal: { serial: 'SERIAL-one', generation: 1, cutoff_count: 100, latest_count: 100, record_size: 40, source_total_bytes: 4000 },
    progress: counts,
    checkpoint: { next_ordinal: 10, chain_digest: 'b'.repeat(64), last_progress_at: null },
    assignment: { assignment_id: null, heartbeat_at: null },
    eta: { low_seconds: null, high_seconds: null, confidence: 'WAITING', unavailable_reason: null },
    recovery: { source_epoch: 1, divergence: null }, capture_certificate: null, oracle_certificate: null,
    requested_at: '2026-01-05T08:00:00Z', started_at: '2026-01-05T08:00:00Z', capture_certified_at: null, oracle_certified_at: null,
    completed_at: null, updated_at: '2026-01-05T08:00:00Z', events: [], ...overrides,
  }) as unknown as ReconciliationJob

const assurance = (overrides: Record<string, unknown>) => ({
  total: 5, reviewed: 0, open: 0, invalid_time: 5, malformed: 0, state: 'REVIEWED_EXCLUSIONS', cohort_digest: null, ...overrides,
})
const exceptionRow = {
  id: 77, connector_id: 'one', device_id: '1', display_name: 'LEDGER ROW', zone_id: 'ZONE-TEST-01', terminal_serial: 'SERIAL-one',
  terminal_generation: 1, ordinal: 12, disposition: 'INVALID_TIME', error_code: 'IMPLAUSIBLE_TERMINAL_TIME', raw_timestamp: 0,
  observed_uid: '0', observed_user_id: null, raw_record_digest: 'c'.repeat(64), review_state: 'OPEN', reviewed_at: null,
  source_committed_cursor: 13, cursor_advanced: true,
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A small ADD server. `holdLists` keeps every later list answer back; `answers` replaces single addresses. */
function fakeServer() {
  const server = {
    jobs: [makeJob('a')],
    exceptions: [exceptionRow] as Record<string, unknown>[],
    holdLists: false,
    answers: {} as Record<string, () => Promise<Response> | Response>,
    calls: [] as { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }[],
  }
  const later = (reply: () => Response) => (server.holdLists ? new Promise<Response>(() => undefined) : reply())
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    const path = url.pathname
    server.calls.push({ method: init?.method || 'GET', path, query: url.searchParams, body: init?.body ? JSON.parse(String(init.body)) : {} })
    if (server.answers[path]) return server.answers[path]()
    if (path === '/api/v1/reconciliations') {
      const start = Number(url.searchParams.get('cursor') || 0)
      const limit = Number(url.searchParams.get('limit') || 40)
      const rows = server.jobs.slice(start, start + limit)
      return later(() => json({
        enabled: true,
        scheduler: { policy: 'BOUNDED_PARALLEL_PER_DEVICE', device_concurrency: 6, active_scan_jobs: 0, waiting_scan_jobs: 0, available_scan_slots: 6, history_backlog: 0, history_backlog_limit: 10000 },
        rows, next_cursor: start + rows.length < server.jobs.length ? start + rows.length : null, filtered_total: server.jobs.length,
        totals: { all: server.jobs.length, active: server.jobs.length, queued_waiting: 0, paused: 0, attention: 0, completed: 0, cancelled: 0 },
      }))
    }
    if (path === '/api/v1/source-exceptions') {
      const start = Number(url.searchParams.get('cursor') || 0)
      const rows = server.exceptions.slice(start, start + Number(url.searchParams.get('limit') || 50))
      return later(() => json({
        totals: { all: 1, open: 1, reviewed: 0, invalid_time: 1, malformed: 0, affected_terminals: 1, identity_unresolved: 0 },
        rows, next_cursor: start + rows.length < server.exceptions.length ? start + rows.length : null, filtered_total: server.exceptions.length,
      }))
    }
    if (path.startsWith('/api/v1/source-exceptions/')) return json(server.exceptions[0])
    if (path === '/api/v2/attendance-recovery/summary')
      return json({ delivery: { safe_retryable: 0, identity_held: 0, permanent_review: 0 }, source: { zkt_invalid_time: 0 } })
    if (path === '/api/v2/source-corrections/candidates') return json({ rows: [] })
    if (path.endsWith('/reconciliations/preflight'))
      return json({ eligible: true, ready_now: true, hard_blockers: [], waitable_blockers: [], terminal: null, coverage: null })
    if (path.startsWith('/api/v1/reconciliations/')) return json(server.jobs.find((job) => path.split('/')[4] === job.job_id) || server.jobs[0])
    return json({})
  }))
  return server
}

const notes: string[] = []
function Page({ devices = [machine('one', 'FIRST'), machine('two', 'SECOND')], onAddress }: { devices?: Device[]; onAddress?: (search: string) => void }) {
  const toast = useToast()
  return <div className="app-workspace">
    <ReconciliationView
      devices={devices} revision={0} onAddress={onAddress}
      toast={{ ...toast, notice: (text) => { notes.push(text) }, error: (text) => { notes.push(`error: ${text}`) } }}
    />
  </div>
}

const card = (name: string) => screen.getByRole('heading', { name }).closest('article') as HTMLElement
const openTab = (name: RegExp) => fireEvent.click(screen.getByRole('tab', { name }))
const openBulk = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Bulk reconcile' }))
  return document.querySelector('.reconciliation-bulk') as HTMLElement
}
const picker = async () => {
  fireEvent.click(screen.getByRole('button', { name: /Select terminal|Change terminal/ }))
  const search = document.querySelector<HTMLInputElement>('.anchored-layer input') as HTMLInputElement
  await waitFor(() => expect(document.activeElement).toBe(search))
  return search
}

beforeEach(() => { notes.length = 0; window.history.replaceState(null, '', '/reconciliation') })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView') })

describe('Buttons on a job card', () => {
  it('say what they do, and are free again without waiting for the slow list', async () => {
    const server = fakeServer()
    let release: (value: Response) => void = () => undefined
    server.answers['/api/v1/reconciliations/a/pause'] = () => new Promise((resolve) => { release = resolve })
    render(<Page />)
    const box = within(await waitFor(() => card('NAME-a')))
    fireEvent.click(box.getByRole('button', { name: 'Pause' }))
    expect(await box.findByRole('button', { name: 'Pausing…' })).toBeTruthy()
    server.holdLists = true
    release(json({ ...makeJob('a'), status: 'PAUSED' }))
    const resume = await box.findByRole('button', { name: 'Resume' })
    await waitFor(() => expect((resume as HTMLButtonElement).disabled).toBe(false), { timeout: 5000 })
    expect(notes).toContain('Job paused for NAME-a.')
  })

  it('keep the second press of a double click away from the next card and from the new button', async () => {
    const server = fakeServer()
    server.jobs = [makeJob('a'), makeJob('b')]
    server.answers['/api/v1/reconciliations/a/cancel-and-archive'] = () => json({})
    server.answers['/api/v1/reconciliations/b/pause'] = () => json({ ...makeJob('b'), status: 'PAUSED' })
    const button = (name: string) => within(card('NAME-b')).getByRole('button', { name }) as HTMLButtonElement
    const free = (name: string) => waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 5000 })
    render(<Page />)
    const first = within(await waitFor(() => card('NAME-a'))).getByRole('button', { name: 'Cancel & archive' })
    server.holdLists = true
    fireEvent.click(first)
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'NAME-a' })).toBeNull())
    fireEvent.click(button('Cancel & archive'))
    await free('Pause')
    fireEvent.click(button('Pause'))
    await waitFor(() => expect(button('Resume').disabled).toBe(true))
    fireEvent.click(button('Resume'))
    await free('Resume')
    expect(server.calls.filter((call) => call.method === 'POST' && /reconciliations\/[ab]\//.test(call.path)).map((call) => call.path))
      .toEqual(['/api/v1/reconciliations/a/cancel-and-archive', '/api/v1/reconciliations/b/pause'])
  })

  it('never fills the panel of another terminal with the readiness of the one that was started', async () => {
    const server = fakeServer()
    let started: (value: Response) => void = () => undefined
    server.answers['/api/v1/devices/one/reconciliations/full-history'] = () => new Promise((resolve) => { started = resolve })
    const checks = (id: string) => server.calls.filter((call) => call.path === `/api/v1/devices/${id}/reconciliations/preflight`).length
    render(<Page />)
    await waitFor(() => card('NAME-a'))
    await picker()
    fireEvent.click(screen.getByRole('option', { name: /FIRST/ }))
    const start = await screen.findByRole('button', { name: 'Reconcile now' }) as HTMLButtonElement
    await waitFor(() => expect(start.disabled).toBe(false))
    fireEvent.click(start)
    await screen.findByRole('button', { name: 'Starting…' })
    await picker()
    fireEvent.click(screen.getByRole('option', { name: /SECOND/ }))
    await waitFor(() => expect(checks('two')).toBe(1))
    server.answers['/api/v1/devices/one/reconciliations/preflight'] = () =>
      json({ eligible: false, ready_now: false, hard_blockers: [{ code: 'RECONCILIATION_ACTIVE', message: 'open' }], waitable_blockers: [], terminal: null, coverage: null })
    started(json(makeJob('b')))
    await waitFor(() => expect(notes.some((note) => note.startsWith('Full terminal reconciliation queued'))).toBe(true))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Reconcile now' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.getByRole('heading', { name: 'Readiness for SECOND' })).toBeTruthy()
    expect(screen.queryByText('Already started')).toBeNull()
    expect(checks('one')).toBe(1)
  })

  it('read the list of the filter that is chosen when a late answer arrives, not of the one before', async () => {
    const server = fakeServer()
    let release: (value: Response) => void = () => undefined
    server.answers['/api/v1/reconciliations/a/pause'] = () => new Promise((resolve) => { release = resolve })
    render(<Page />)
    fireEvent.click(within(await waitFor(() => card('NAME-a'))).getByRole('button', { name: 'Pause' }))
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'PAUSED' } })
    const asked = () => server.calls.filter((call) => call.path === '/api/v1/reconciliations').map((call) => call.query.get('status_group'))
    await waitFor(() => expect(asked().at(-1)).toBe('PAUSED'))
    const before = asked().length
    release(json({ ...makeJob('a'), status: 'PAUSED' }))
    await waitFor(() => expect(asked().length).toBeGreaterThan(before))
    expect(asked().slice(before)).toEqual(['PAUSED'])
  })

  it('shows the button that cancels and archives in red', async () => {
    fakeServer()
    render(<Page />)
    const box = within(await waitFor(() => card('NAME-a')))
    expect(box.getByRole('button', { name: 'Cancel & archive' }).className).toContain('destructive-outline')
  })
})

describe('Words on a job card', () => {
  it('writes names as elsewhere, a fault once, and the zone only when the name does not hold it', async () => {
    const server = fakeServer()
    server.jobs = [
      makeJob('a', { status: 'FAILED', error_code: 'ZKT_READ_FAILED', error_message: 'The terminal closed the line.', operator_message: 'Stopped: The terminal closed the line.' }),
      makeJob('b', { phase: 'VERIFYING_ORACLE', operator_state: 'VERIFYING_ORACLE', connector: { connector_id: 'one', device_id: '1', display_name: 'ZONE-TEST-01', zone_id: 'ZONE-TEST-01', connected: true } }),
    ]
    render(<Page />)
    const failed = await waitFor(() => card('NAME-a'))
    expect(failed.textContent?.match(/The terminal closed the line\./g)).toHaveLength(1)
    expect(within(failed).getByText('ZKT read failed')).toBeTruthy()
    expect(within(failed).getByText('ZONE-TEST-01')).toBeTruthy()
    const same = card('ZONE-TEST-01')
    expect(within(same).getAllByText('ZONE-TEST-01')).toHaveLength(1)
    expect(same.textContent).toContain('Verifying Oracle')
  })

  it('tells corrected and self-settled records apart from reviewed ones', async () => {
    const server = fakeServer()
    server.jobs = [
      makeJob('a', { source_exception_assurance: assurance({ state: 'CORRECTED_DERIVED_EVENTS', corrected: 4, reviewed: 1 }) }),
      makeJob('b', { source_exception_assurance: assurance({ reviewed: 2 }) }),
    ]
    render(<Page />)
    const corrected = await waitFor(() => card('NAME-a'))
    expect(within(corrected).getByText('Wrong times corrected')).toBeTruthy()
    expect(corrected.textContent).toContain('4 of 5 wrong times corrected, 1 reviewed. The original records are kept.')
    expect(corrected.textContent).not.toContain('certified exceptions reviewed')
    expect(card('NAME-b').textContent).toContain('3 settled by ADD itself, no review needed.')
  })

  it('shows what each step was in the evidence window', async () => {
    const server = fakeServer()
    server.jobs = [makeJob('a', { events: [
      { state: 'QUEUED', created_at: '2026-01-05T08:00:00Z', details: { job_id: 'a', wait_reason: 'WAITING_FOR_ESP', records: 1200 } },
      { state: 'SAFETY_HOLD', created_at: '2026-01-05T08:01:00Z', details: { code: 'X', message: 'The terminal closed the line.' } },
      { state: 'SOURCE_CHECKED', created_at: '2026-01-05T08:02:00Z', details: { rows: [1, 2] } },
    ] })]
    render(<Page />)
    fireEvent.click(within(await waitFor(() => card('NAME-a'))).getByRole('button', { name: 'Inspect evidence' }))
    const dialog = within(await screen.findByRole('dialog'))
    expect(await dialog.findByText('Wait reason: Waiting for ESP · Records: 1,200')).toBeTruthy()
    expect(dialog.getByText('The terminal closed the line.')).toBeTruthy()
    expect(dialog.getByText('Open this step to see the details')).toBeTruthy()
  })
})

describe('Start many terminals', () => {
  const fleet = [
    machine('one', 'ALPHA'), machine('two', 'BETA'),
    machine('three', 'ALPHA-DUP', { redundancy: { role: 'BACKUP', primary_connector_id: 'one' } }),
  ]
  it('says how many ticked terminals the search hides, and leaves backups out', async () => {
    fakeServer()
    render(<Page devices={fleet} />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const panel = within(openBulk())
    const backup = panel.getByRole('checkbox', { name: /ALPHA-DUP/ }) as HTMLInputElement
    expect(backup.disabled).toBe(true)
    expect(backup.closest('label')?.textContent).toContain('Backup')
    fireEvent.click(panel.getByRole('checkbox', { name: /Test zone/ }))
    expect(panel.getByRole('button', { name: 'Reconcile 2 selected' })).toBeTruthy()
    expect(panel.queryByText(/not shown/)).toBeNull()
    fireEvent.change(panel.getByLabelText('Filter terminals for bulk reconcile'), { target: { value: 'beta' } })
    expect(panel.getByRole('status').textContent).toBe('1 ticked terminal is not shown and will be started too.')
  })

  it('marks a partly ticked zone', async () => {
    fakeServer()
    render(<Page devices={fleet} />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const panel = within(openBulk())
    const zone = panel.getByRole('checkbox', { name: /Test zone/ }) as HTMLInputElement
    fireEvent.click(panel.getByRole('checkbox', { name: /BETA/ }))
    expect(zone.indeterminate).toBe(true)
    fireEvent.click(panel.getByRole('checkbox', { name: /SERIAL-one/ }))
    expect([zone.indeterminate, zone.checked]).toEqual([false, true])
  })

  it('brings the result into view and keeps only the blocked ones ticked', async () => {
    const server = fakeServer()
    const scrolled = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrolled
    const row = (id: string, outcome: string) => ({ connector_id: id, display_name: id, zone_id: null, outcome, job_id: null, status: null, message: null })
    server.answers['/api/v1/reconciliations/bulk'] = () => json({ created: 1, results: [row('one', 'CREATED'), row('two', 'BLOCKED')] })
    render(<Page devices={fleet} />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const panel = within(openBulk())
    fireEvent.click(panel.getByRole('checkbox', { name: /Test zone/ }))
    fireEvent.click(panel.getByRole('button', { name: 'Reconcile 2 selected' }))
    expect(await panel.findByText(/already had a job/)).toBeTruthy()
    expect(server.calls.find((call) => call.path.endsWith('/bulk'))?.body.connector_ids).toEqual(['one', 'two'])
    await waitFor(() => expect((panel.getByRole('checkbox', { name: /SERIAL-one/ }) as HTMLInputElement).checked).toBe(false))
    expect((panel.getByRole('checkbox', { name: /BETA/ }) as HTMLInputElement).checked).toBe(true)
    expect(scrolled).toHaveBeenCalledTimes(1)
    // The same result is not brought into view again when the tab opens again.
    openTab(/Source exceptions/)
    openTab(/^Jobs/)
    await screen.findByText(/already had a job/)
    expect(scrolled).toHaveBeenCalledTimes(1)
  })
})

describe('Choosing a terminal by keyboard', () => {
  it('Enter takes the only match and puts the focus back on the button', async () => {
    fakeServer()
    render(<Page />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const search = await picker()
    fireEvent.change(search, { target: { value: 'secon' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: 'Readiness for SECOND' })).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.textContent).toMatch(/Change terminal/))
  })

  it('Enter with several matches goes to the first row and chooses nothing; an exact name wins', async () => {
    fakeServer()
    render(<Page devices={[machine('one', 'NORTH'), machine('two', 'NORTH-2')]} />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const search = await picker()
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(document.activeElement).toBe(search)
    fireEvent.change(search, { target: { value: 'nort' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(document.activeElement?.getAttribute('role')).toBe('option')
    expect(screen.queryByRole('heading', { name: /Readiness for/ })).toBeNull()
    fireEvent.change(search, { target: { value: 'North' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(await screen.findByRole('heading', { name: 'Readiness for NORTH' })).toBeTruthy()
  })
})

describe('Filters of the source exceptions', () => {
  const filterCalls = (server: ReturnType<typeof fakeServer>) => server.calls.filter((call) => call.path === '/api/v1/source-exceptions')

  it('stand in the address, and a page opened with that address uses them', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions&device_id=one&review_state=OPEN&disposition=MALFORMED')
    const server = fakeServer()
    render(<Page />)
    await screen.findByText('LEDGER ROW')
    expect(Object.fromEntries(filterCalls(server)[0].query)).toMatchObject({ review_state: 'OPEN', disposition: 'MALFORMED' })
    const chips = document.querySelector('.reconciliation-filter-chips') as HTMLElement
    expect(chips.textContent).toContain('Device: FIRST')
    expect(chips.textContent).toContain('Disposition: Malformed record')
    fireEvent.click(within(chips).getByRole('button', { name: /Disposition/ }))
    expect(window.location.search).toBe('?tab=source-exceptions&device_id=one&review_state=OPEN')
  })

  it('say when a choice is not applied yet', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    fakeServer()
    render(<Page />)
    await screen.findByText('LEDGER ROW')
    expect(screen.queryByText('Not applied yet')).toBeNull()
    fireEvent.change(screen.getByLabelText('Review state'), { target: { value: 'OPEN' } })
    expect(screen.getByText('Not applied yet')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }))
    expect(screen.queryByText('Not applied yet')).toBeNull()
    expect(window.location.search).toBe('?tab=source-exceptions&review_state=OPEN')
  })

  it('go through the router when the app gives its own way, and follow Back', async () => {
    fakeServer()
    const addresses: string[] = []
    render(<Page onAddress={(search) => { addresses.push(search) }} />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    openTab(/Source exceptions/)
    openTab(/Source exceptions/)
    expect(addresses).toEqual(['?tab=source-exceptions'])
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions&error_code=BAD')
    fireEvent(window, new PopStateEvent('popstate'))
    expect(await screen.findByText(/Error code: BAD/)).toBeTruthy()
  })

  it('name a spare in the device list', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    fakeServer()
    render(<Page devices={[machine('one', 'FIRST'), machine('two', 'SHELF', { is_spare: true })]} />)
    await screen.findByText('LEDGER ROW')
    const names = [...(screen.getByLabelText('Device') as HTMLSelectElement).options].map((option) => option.textContent)
    expect(names).toEqual(expect.arrayContaining(['FIRST', 'SHELF (spare)']))
  })
})

describe('Opening a tab', () => {
  it('starts at the top of the page, also from a job card', async () => {
    const server = fakeServer()
    server.jobs = [makeJob('a', { source_exception_assurance: assurance({ state: 'REVIEW_REQUIRED', open: 5 }) })]
    render(<Page />)
    await waitFor(() => card('NAME-a'))
    const workspace = document.querySelector('.app-workspace') as HTMLElement
    workspace.scrollTop = 900
    openTab(/Recovery/)
    await waitFor(() => expect(workspace.scrollTop).toBe(0))
    openTab(/^Jobs/)
    await waitFor(() => expect(card('NAME-a')).toBeTruthy())
    workspace.scrollTop = 900
    fireEvent.click(within(card('NAME-a')).getByRole('button', { name: /^Review/ }))
    await waitFor(() => expect(workspace.scrollTop).toBe(0))
    expect(window.location.search).toBe('?tab=source-exceptions&job_id=a&device_id=one')
  })

  it('does not jump when the open tab is pressed again', async () => {
    fakeServer()
    render(<Page />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const workspace = document.querySelector('.app-workspace') as HTMLElement
    const steps = window.history.length
    workspace.scrollTop = 900
    openTab(/^Jobs/)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect([workspace.scrollTop, window.history.length]).toEqual([900, steps])
  })
})

describe('Links to the other page', () => {
  it('open inside the app instead of loading everything again', async () => {
    fakeServer()
    render(<MemoryRouter initialEntries={['/reconciliation']}><Routes>
      <Route path="/reconciliation" element={<Page />} />
      <Route path="/attendance" element={<p>Attendance page</p>} />
    </Routes></MemoryRouter>)
    fireEvent.click(within(await waitFor(() => card('NAME-a'))).getByRole('link', { name: 'Check all saved attendance' }))
    expect(await screen.findByText('Attendance page')).toBeTruthy()
  })

  it('open force release inside the app too', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=recovery')
    fakeServer()
    render(<MemoryRouter initialEntries={['/reconciliation']}><Routes>
      <Route path="/reconciliation" element={<Page />} />
      <Route path="/attendance" element={<p>Attendance page</p>} />
    </Routes></MemoryRouter>)
    fireEvent.click(await screen.findByRole('link', { name: 'Open force release' }))
    expect(await screen.findByText('Attendance page')).toBeTruthy()
  })
})

describe('The zone beside a machine name', () => {
  it('stands only where it says something new', async () => {
    const server = fakeServer()
    server.exceptions = [{ ...exceptionRow, display_name: 'ZONE-A-01', zone_id: 'ZONE-A-01' }]
    render(<Page devices={[
      machine('one', 'ZONE-A-01', { zone_id: 'ZONE-A-01', zone_name: 'ZONE-A-01' }),
      machine('two', 'OTHER', { zone_id: 'ZONE-B-01', zone_name: 'Zone B' }),
    ]} />)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const legends = [...openBulk().querySelectorAll('legend small')].map((node) => node.textContent)
    expect(legends).toEqual(['1 terminal', 'ZONE-B-01 · 1 terminal'])
    fireEvent.click(screen.getByRole('button', { name: 'Close bulk reconcile' }))
    const search = await picker()
    expect([...document.querySelectorAll('[role="option"] small:first-of-type')].map((node) => node.textContent)).toEqual(
      expect.arrayContaining(['SERIAL-one', 'Zone B · SERIAL-two']),
    )
    fireEvent.change(search, { target: { value: 'zone-a' } })
    fireEvent.keyDown(search, { key: 'Enter' })
    const readiness = (await screen.findByRole('heading', { name: 'Readiness for ZONE-A-01' })).parentElement
    expect(readiness?.querySelector('p')?.textContent).toBe('connector one · device 1')
    openTab(/Source exceptions/)
    expect(await screen.findByText('generation 1 · ordinal 12')).toBeTruthy()
  })
})

describe('Reviewing one source record', () => {
  const openRecord = async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions')
    const server = fakeServer()
    render(<Page />)
    fireEvent.click(await screen.findByRole('button', { name: /^Inspect/ }))
    await screen.findByRole('button', { name: 'Mark reviewed' })
    return server
  }
  const fill = () => {
    fireEvent.change(screen.getByLabelText('Audited reason'), { target: { value: 'Reviewed on the bench with the supplier.' } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'made-up' } })
  }

  it('says what is missing, names the running step and keeps the reason after Reveal', async () => {
    const server = await openRecord()
    expect(screen.getByText('The reason needs 10 more letters.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Audited reason'), { target: { value: 'Reviewed on the bench.' } })
    expect(screen.getByText('Type the administrator password.')).toBeTruthy()
    fill()
    expect(screen.queryByText('Type the administrator password.')).toBeNull()
    let release: (value: Response) => void = () => undefined
    server.answers['/api/v1/source-exceptions/77/reveal'] = () => new Promise((resolve) => { release = resolve })
    fireEvent.click(screen.getByRole('button', { name: 'Reveal protected bytes' }))
    expect(await screen.findByRole('button', { name: 'Opening…' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeTruthy()
    release(json({ ...exceptionRow, raw_record_hex: '00' }))
    await screen.findByRole('button', { name: 'Reveal protected bytes' })
    expect((screen.getByLabelText('Audited reason') as HTMLTextAreaElement).value).toBe('Reviewed on the bench with the supplier.')
    expect((screen.getByLabelText('Administrator password') as HTMLInputElement).value).toBe('')
  })

  it('keeps a refusal beside the buttons and the typed reason', async () => {
    const server = await openRecord()
    server.answers['/api/v1/source-exceptions/77/review'] = () => json({ detail: 'This record was already reviewed.' }, 409)
    fill()
    fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }))
    expect((await screen.findByRole('alert')).textContent).toContain('This record was already reviewed.')
    expect((screen.getByLabelText('Audited reason') as HTMLTextAreaElement).value).toContain('Reviewed on the bench')
  })

  it('is done as soon as the review is saved, whatever the lists do', async () => {
    const server = await openRecord()
    server.answers['/api/v1/source-exceptions/77/review'] = () => json({ ...exceptionRow, review_state: 'REVIEWED' })
    fill()
    server.holdLists = true
    fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }))
    expect(((await screen.findByRole('button', { name: 'Reviewed' })) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('A long list of jobs', () => {
  it('keeps every loaded job after a review', async () => {
    const server = fakeServer()
    server.jobs = Array.from({ length: 45 }, (_, index) => makeJob(`row${index}`, { status: 'COMPLETED' }))
    server.answers['/api/v1/source-exceptions/77/review'] = () => json({ ...exceptionRow, review_state: 'REVIEWED' })
    render(<Page />)
    const shown = () => document.querySelectorAll('.reconciliation-job').length
    await waitFor(() => expect(shown()).toBe(40), { timeout: 20_000 })
    fireEvent.click(screen.getByRole('button', { name: 'Load older jobs' }))
    await waitFor(() => expect(shown()).toBe(45), { timeout: 20_000 })
    openTab(/Source exceptions/)
    fireEvent.click(await screen.findByRole('button', { name: /^Inspect/ }))
    fireEvent.change(await screen.findByLabelText('Audited reason'), { target: { value: 'Reviewed on the bench.' } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'made-up' } })
    const lists = () => server.calls.filter((call) => call.path === '/api/v1/reconciliations')
    const before = lists().length
    fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }))
    await waitFor(() => expect(lists().length).toBeGreaterThan(before))
    expect(Number(lists().at(-1)?.query.get('limit'))).toBeGreaterThanOrEqual(45)
    fireEvent.click(screen.getByLabelText('Close dialog'))
    openTab(/^Jobs/)
    await waitFor(() => expect(shown()).toBe(45), { timeout: 20_000 })
  }, 60_000)

  it('keeps every loaded job after Retry', async () => {
    const server = fakeServer()
    server.jobs = Array.from({ length: 45 }, (_, index) => makeJob(`row${index}`, { status: 'COMPLETED' }))
    render(<Page />)
    const shown = () => document.querySelectorAll('.reconciliation-job').length
    await waitFor(() => expect(shown()).toBe(40), { timeout: 20_000 })
    fireEvent.click(screen.getByRole('button', { name: 'Load older jobs' }))
    await waitFor(() => expect(shown()).toBe(45), { timeout: 20_000 })
    server.answers['/api/v1/reconciliations'] = () => json({ detail: 'ADD is busy.' }, 503)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const retry = await screen.findByRole('button', { name: 'Retry' })
    delete server.answers['/api/v1/reconciliations']
    fireEvent.click(retry)
    await waitFor(() => expect(screen.queryByText('Latest job data could not be loaded')).toBeNull())
    await waitFor(() => expect(document.querySelector('.reconciliation-job-list')?.getAttribute('aria-busy')).toBe('false'))
    expect(shown()).toBe(45)
  }, 60_000)
})

describe('A long list of source exceptions', () => {
  it('keeps every loaded row after Retry, and when Back opens the tab again', async () => {
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions&review_state=OPEN')
    const server = fakeServer()
    server.exceptions = Array.from({ length: 60 }, (_, index) => ({ ...exceptionRow, id: 100 + index, ordinal: index }))
    render(<Page />)
    const shown = () => document.querySelectorAll('.reconciliation-exception-row').length
    const settled = () => waitFor(() => expect(document.querySelector('.reconciliation-exception-list')?.getAttribute('aria-busy')).toBe('false'))
    await waitFor(() => expect(shown()).toBe(50), { timeout: 20_000 })
    fireEvent.click(screen.getByRole('button', { name: /^Load older/ }))
    await waitFor(() => expect(shown()).toBe(60), { timeout: 20_000 })
    server.answers['/api/v1/source-exceptions'] = () => json({ detail: 'ADD is busy.' }, 503)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const retry = await screen.findByRole('button', { name: 'Retry' })
    delete server.answers['/api/v1/source-exceptions']
    fireEvent.click(retry)
    await waitFor(() => expect(screen.queryByText('Latest source evidence could not be loaded')).toBeNull())
    await settled()
    expect(shown()).toBe(60)
    openTab(/^Jobs/)
    await screen.findByRole('heading', { name: 'NAME-a' })
    const limits = () => server.calls.filter((call) => call.path === '/api/v1/source-exceptions').map((call) => call.query.get('limit'))
    const before = limits().length
    window.history.replaceState(null, '', '/reconciliation?tab=source-exceptions&review_state=OPEN')
    fireEvent(window, new PopStateEvent('popstate'))
    await waitFor(() => expect(limits().length).toBeGreaterThan(before))
    await settled()
    expect(limits().slice(before)).toEqual(['60'])
    expect(shown()).toBe(60)
  }, 60_000)
})
