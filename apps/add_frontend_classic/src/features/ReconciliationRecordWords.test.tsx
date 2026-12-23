import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { AttendanceRecoverySummary } from '../types'
import { AttendanceRecovery } from './AttendanceRecovery'
import { ReconciliationView } from './Reconciliation'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const badRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 7, connector_id: 'one', device_id: '17', display_name: 'GATE ONE', zone_id: 'ZONE-ONE',
  terminal_serial: 'SERIAL-ONE', terminal_generation: 1, ordinal: 1842, source_kind: 'BASELINE', disposition: 'INVALID_TIME',
  error_code: 'IMPLAUSIBLE_TERMINAL_TIME', raw_timestamp: 4294967295, observed_uid: '3', observed_user_id: '118',
  raw_record_digest: 'c'.repeat(64), terminal_record_key: 'key-7', evidence_available: false, review_state: 'OPEN',
  reviewed_at: null, source_committed_cursor: 1900, cursor_advanced: true, reviews: [], ...overrides,
})
const hikRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 1, display_name: 'GATE TWO', terminal_serial: 'SERIAL-TWO', source_epoch: 'zone-two-20261101', source_event_id: '597801',
  eligible: false, disposition: 'SOURCE_FACT_CONFLICT', observation_sha256: 'd'.repeat(64), captured_epoch: 1_790_000_000, ...overrides,
})
const job = (id: string, observations: number) => ({
  job_id: id, mode: 'FULL_HISTORY_BASELINE', status: 'RUNNING', phase: 'SCANNING', operator_state: 'CAPTURING_SOURCE',
  operator_message: 'ADD is reading records.', review_required: false,
  connector: { connector_id: 'one', device_id: '17', display_name: 'GATE ONE', zone_id: 'ZONE-ONE', connected: true },
  terminal: { serial: 'SERIAL-ONE', generation: 1, cutoff_count: 100, latest_count: 100, record_size: 40, source_total_bytes: 4000 },
  progress: {
    scanned: 0, remaining: 100, add_durable: 0, already_present: 0, terminal_duplicates: 0, blocked_identity: 0, quarantined: 0,
    oracle_target: 0, oracle_confirmed: 0, oracle_pending: 0, oracle_review_required: 0, retry_count: 0, auto_retry_count: 0,
  },
  checkpoint: { next_ordinal: 0, chain_digest: 'b'.repeat(64), last_progress_at: '2026-12-01T09:00:00Z' },
  assignment: { assignment_id: null, heartbeat_at: null },
  eta: { low_seconds: null, high_seconds: null, confidence: 'WAITING', unavailable_reason: null },
  recovery: { source_epoch: 1, divergence: observations ? { divergence_id: 'change-1', ordinal: 12, observation_count: observations } : null },
  requested_at: '2026-12-01T08:00:00Z', updated_at: '2026-12-01T09:00:00Z',
  events: Array.from({ length: observations }, (_, index) => ({ state: 'QUEUED', created_at: `2026-12-01T09:0${index}:00Z`, details: {} })),
})

let exceptions: unknown[]
let nextCursor: number | null
let candidates: unknown[]
let jobs: unknown[]
let correctionEnabled: boolean
let held: number
let correctionAnswer: () => Response
let controlAnswer: () => Response
let calls: string[]

beforeEach(() => {
  exceptions = [badRecord()]
  nextCursor = null
  candidates = []
  jobs = [job('job-one', 1)]
  correctionEnabled = true
  held = 1
  correctionAnswer = () => json({ detail: 'ADD could not check the time.' }, 422)
  controlAnswer = () => json({ detail: 'The job has already finished.' }, 409)
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://add.test').pathname
    calls.push(path)
    if (path === '/api/v1/source-exceptions')
      return json({
        rows: exceptions, totals: { all: exceptions.length, open: 665, reviewed: 0, invalid_time: 1, malformed: 0, affected_terminals: 1 },
        filtered_total: 665, next_cursor: nextCursor,
      })
    if (path === '/api/v1/source-exceptions/7') return json(exceptions[0])
    if (path === '/api/v2/source-corrections/candidates') return json({ rows: candidates })
    if (path === '/api/v2/source-corrections/preview') return correctionAnswer()
    if (path === '/api/v2/source-corrections/jobs')
      return json({
        job_id: 'fix-1', action: 'CORRECT_TIMESTAMP', status: 'QUEUED', updated_at: '2026-12-01T09:00:00Z', candidate_digest: 'e'.repeat(64),
        progress: { succeeded: 0, failed: 0, skipped: 0, requested: 1 }, items: [],
      })
    if (path.endsWith('/control')) return controlAnswer()
    if (path === '/api/v2/attendance-recovery/summary')
      return json({
        schema_version: '1', preview_enabled: true, execution_enabled: true, correction_enabled: correctionEnabled,
        delivery: { safe_retryable: 0, missing_outbox: 0, stale_in_flight: 0, identity_held: held, permanent_review: 0, status_counts: {} },
        source: { zkt_invalid_time: 1, zkt_malformed: 0, hikvision: {} },
      } as AttendanceRecoverySummary)
    if (path === '/api/v1/reconciliations')
      return json({ enabled: true, rows: jobs, next_cursor: null, filtered_total: jobs.length, totals: { all: 1, active: 1, queued_waiting: 0, paused: 0, attention: 0, completed: 0, cancelled: 0 } })
    if (path === '/api/v1/reconciliation-divergences/change-1')
      return json({
        divergence_id: 'change-1', job_id: 'job-one', ordinal: 12, state: 'OPEN', old_raw_digest: 'a'.repeat(64), new_raw_digest: 'b'.repeat(64),
        old_disposition: 'INVALID_TIME', new_disposition: 'VALID_PUNCH', evidence_available: false, created_at: '2026-12-01T09:00:00Z', resolved_at: null,
        observations: [{ raw_record_digest: 'b'.repeat(64), disposition: 'VALID_PUNCH', observed_at: '2026-12-01T09:00:00Z', kind: 'FRESH_BUFFER' }],
      })
    if (path.startsWith('/api/v1/reconciliations/')) return json(jobs[0])
    return json({})
  }))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const showRecovery = () => render(<AttendanceRecovery revision={0} toast={toast} />)
function Page() {
  return <ReconciliationView devices={[]} revision={0} toast={useToast()} />
}
const showPage = (tab: string) => {
  window.history.replaceState(null, '', `/reconciliation?tab=${tab}`)
  return render(<Page />)
}
const correctionPanel = () => screen.getByRole('heading', { name: 'Correct eligible terminal timestamps' }).closest('section') as HTMLElement
const wrongTimePreview = () => json({
  confirmation: 'CORRECT 1 TIMESTAMP', counts: { eligible: 1, rejected: 0 }, candidate_digest: 'e'.repeat(64),
  preview_expires_at: '2026-12-01T10:00:00Z', preview_signature: 's', rejected: [],
})
const askPreview = async () => {
  fireEvent.click(await screen.findByRole('checkbox', { name: /GATE ONE/ }))
  fireEvent.change(screen.getByLabelText(/Corrected time for ordinal 1842/), { target: { value: '2026-12-01T09:00' } })
  fireEvent.click(screen.getByRole('button', { name: /Preview timestamp corrections/ }))
}
const firstFillIn = 'First fill in “Audit reason” (at least 10 letters) and “Administrator password” higher up on this page.'

describe('Bad records in plain words', () => {
  it('says what is wrong and when, and keeps the exact code on hover and in Inspect', async () => {
    showPage('source-exceptions')
    const row = await screen.findByRole('listitem')
    expect(within(row).getByText('The date is missing or wrong').title).toBe('IMPLAUSIBLE_TERMINAL_TIME')
    const identity = within(row).getByText(/^User 118/)
    expect(identity.textContent).toBe('User 118 · machine time 18-Aug-2133, 6:28:15 am')
    expect(within(identity).getByTitle('Saved by the machine as 4294967295')).toBeTruthy()

    fireEvent.click(within(row).getByRole('button', { name: `Inspect GATE ONE, ordinal ${(1842).toLocaleString()}` }))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('The date is missing or wrong (IMPLAUSIBLE_TERMINAL_TIME)')).toBeTruthy()
    expect(within(dialog).getByText(/Attendance UID 3/).textContent).toBe('Attendance UID 3 · User 118 · machine time 18-Aug-2133, 6:28:15 am')
    expect(within(dialog).getByText('Marking it reviewed means you accept that this record stays out of attendance. The saved record itself never changes.')).toBeTruthy()
  })

  it('names the kinds of a changed record in words and counts one observation as one', async () => {
    showPage('jobs')
    const card = (await screen.findByRole('heading', { name: 'GATE ONE' })).closest('article') as HTMLElement
    // Reading software hears the machine together with the buttons.
    fireEvent.click(within(within(card).getByRole('group', { name: 'GATE ONE' })).getByRole('button', { name: /Inspect evidence/ }))
    expect(await screen.findByText(/has 1 independent observation\.$/)).toBeTruthy()
    expect(screen.getByText('1 event')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Inspect source-change evidence' }))
    expect(await screen.findByText('Invalid time')).toBeTruthy()
    expect(screen.getByText('Valid punch')).toBeTruthy()
    expect(screen.getByText('1 observation')).toBeTruthy()
  })

  it('writes more than one as many', async () => {
    jobs = [job('job-one', 2)]
    showPage('jobs')
    fireEvent.click(await screen.findByRole('button', { name: /Inspect evidence/ }))
    expect(await screen.findByText(/has 2 independent observations\.$/)).toBeTruthy()
    expect(screen.getByText('2 events')).toBeTruthy()
  })
})

describe('Time corrections on Recovery', () => {
  it('lets only wrong times be ticked and says which record each row is', async () => {
    exceptions = [
      badRecord(),
      badRecord({ id: 8, display_name: 'UNREADABLE', disposition: 'MALFORMED', error_code: 'UNPARSEABLE_TERMINAL_RECORD', raw_timestamp: null }),
      badRecord({ id: 9, display_name: 'OTHER TIME FAULT', disposition: 'MALFORMED', error_code: 'BAD_TIME_FIELD' }),
      badRecord({ id: 10, display_name: 'NO NUMBER', disposition: 'IDENTITY_UNRESOLVED', error_code: 'HISTORICAL_IDENTITY_EVIDENCE_REQUIRED' }),
      badRecord({ id: 11, display_name: 'UNWRITTEN', source_condition: 'TERMINAL_NEWEST_RECORD_UNSETTLED' }),
    ]
    candidates = [hikRecord(), hikRecord({ id: 2, source_epoch: 'f'.repeat(64), source_event_id: '597802' })]
    showRecovery()
    const tick = async (name: RegExp) => (await screen.findByRole('checkbox', { name })) as HTMLInputElement
    const line = (box: HTMLInputElement) => box.closest('.recovery-correction-row')?.querySelector('small')?.textContent
    expect((await tick(/GATE ONE/)).disabled).toBe(false)
    expect((await tick(/OTHER TIME FAULT/)).disabled).toBe(false)
    expect(line(await tick(/GATE ONE/))).toBe('The date is missing or wrong · machine time 18-Aug-2133, 6:28:15 am · UID 3 · source cccccccccccc…')
    expect((await tick(/UNREADABLE/)).disabled).toBe(true)
    expect(line(await tick(/UNREADABLE/))).toBe('The record cannot be read completely · no machine time saved · Not a time fault, cannot be corrected here · UID 3 · source cccccccccccc…')
    expect((await tick(/NO NUMBER/)).disabled).toBe(true)
    expect((await tick(/UNWRITTEN/)).disabled).toBe(true)
    expect(line(await tick(/UNWRITTEN/))).toContain('Not a punch, cannot be corrected here')

    const hik = await tick(/GATE TWO · SERIAL-TWO · epoch zone-two-20261101$/)
    expect(line(hik)).toBe('Source fact conflict · cannot be corrected here · record 597801 · digest dddddddddddd…')
    expect(line(await tick(/GATE TWO · SERIAL-TWO · epoch ffffffffffff…$/))).toContain('record 597802')
  })

  it('shows a refused correction beside its button, not at the top of the page', async () => {
    showRecovery()
    await askPreview()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('ADD could not check the time.')
    expect(alert.closest('.dialog-actions')?.contains(screen.getByRole('button', { name: /Preview timestamp corrections/ }))).toBe(true)
    expect(correctionPanel().contains(alert)).toBe(true)

    // The next press starts without the old answer.
    correctionAnswer = wrongTimePreview
    fireEvent.click(screen.getByRole('button', { name: /Preview timestamp corrections/ }))
    expect(await screen.findByLabelText('Type the confirmation text')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('names the boxes that are still empty while the approval button is grey', async () => {
    correctionAnswer = wrongTimePreview
    showRecovery()
    await askPreview()
    expect(await screen.findByText(firstFillIn)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Approve timestamp corrections' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('Audit reason'), { target: { value: 'The clock was wrong' } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-only' } })
    expect(screen.queryByText(firstFillIn)).toBeNull()
    expect((screen.getByRole('button', { name: 'Approve timestamp corrections' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('names only the switch while time corrections are off', async () => {
    correctionEnabled = false
    correctionAnswer = wrongTimePreview
    showRecovery()
    await askPreview()
    expect(await screen.findByText(/Timestamp correction remains disabled/)).toBeTruthy()
    expect(screen.queryByText(firstFillIn)).toBeNull()
  })

  it('answers Pause beside the button, also when the password box is empty', async () => {
    correctionAnswer = wrongTimePreview
    showRecovery()
    await askPreview()
    await screen.findByLabelText('Type the confirmation text')
    fireEvent.change(screen.getByLabelText('Audit reason'), { target: { value: 'The clock was wrong' } })
    const password = screen.getByLabelText('Administrator password')
    fireEvent.change(password, { target: { value: 'test-only' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve timestamp corrections' }))
    fireEvent.change(await screen.findByLabelText(/Type the exact phrase/), { target: { value: 'PAUSE fix-1' } })
    fireEvent.change(password, { target: { value: '' } })
    const button = screen.getByRole('button', { name: 'Pause' })
    fireEvent.click(button)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(firstFillIn)
    expect(alert.parentElement).toBe(button.parentElement)
    expect(calls.some((path) => path.endsWith('/control'))).toBe(false)

    fireEvent.change(password, { target: { value: 'test-only' } })
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The job has already finished.'))
  })

  it('uses the right word for one and for many held events', async () => {
    showRecovery()
    expect(await screen.findByText('1 identity-held event remains saved for review.')).toBeTruthy()
    cleanup()
    held = 2
    showRecovery()
    expect(await screen.findByText('2 identity-held events remain saved for review.')).toBeTruthy()
  })
})

describe('The message above the job list', () => {
  it('goes away after one minute', async () => {
    showPage('jobs')
    const button = await screen.findByRole('button', { name: 'Pause' })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    fireEvent.click(button)
    const line = document.querySelector('.reconciliation-live-status') as HTMLElement
    await waitFor(() => expect(line.textContent).toContain('GATE ONE'))
    await act(async () => { await vi.advanceTimersByTimeAsync(58_000) })
    expect(line.textContent).not.toBe('')
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(line.textContent).toBe('')
    expect(line.getAttribute('aria-live')).toBe('polite')
  })
})
