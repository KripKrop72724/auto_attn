import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { queryClient } from '../data'
import { UnknownIdentityAutoRelease } from './UnknownIdentityAutoRelease'
import { etaText, normalizeAutoReleaseStatus, type AutoReleaseStatus } from './unknownAutoRelease'

const status = (overrides: Record<string, unknown> = {}) => ({
  allowed: true, enabled: true, active: true, changed_by: null, changed_at: null, reason: null,
  drain_active: false, drain_requested_at: null, drain_requested_by: null, drain_completed_at: null,
  backlog: { count: 895, counted_at: '2026-11-05T13:59:20Z', remaining_estimate: 895 },
  progress: {
    ready: 0, waiting_oracle: 0, in_flight: 0, queued_total: 0, confirmed_total: 6090, confirmed_last_hour: 6090, skipped_total: 0, skipped_window_hours: 24,
    skipped_by_reason: [], skipped_groups: [], needs_review: 0, retry_from: null, checked_total: 0, counted_at: '2026-11-05T13:59:30Z',
  },
  rate_per_min: 101.5, eta_minutes: 9, last_batch_at: null, last_batch_size: 0, last_batch_job_id: null, batches_created: 0, punches_submitted: 0,
  batch_size: 50, min_interval_seconds: 5, in_flight_limit: 1500, backpressure: false, last_error_code: null, last_error_at: null,
  server_time: '2026-11-05T14:00:05Z', ...overrides,
})
const read = (overrides: Record<string, unknown> = {}) => normalizeAutoReleaseStatus(status(overrides)) as AutoReleaseStatus
afterEach(() => { cleanup(); vi.unstubAllGlobals(); queryClient.clear() })

it('promises a finish time only while something is being released', () => {
  expect(etaText(read())).toBe('about 9 min left')
  expect(etaText(read({ enabled: false, active: false }))).toBe('not releasing now')
  expect(etaText(read({ allowed: false, active: false }))).toBe('not releasing now')
  // "Release all now" while the switch is OFF does release.
  expect(etaText(read({ enabled: false, active: true, drain_active: true }))).toBe('about 9 min left')
  // Nothing left stays the first thing to say.
  expect(etaText(read({ enabled: false, active: false, eta_minutes: 0 }))).toMatch(/^nothing left/)
})

it('says that IT turned it off instead of "ON by default"', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(status({ allowed: false, active: false })), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<UnknownIdentityAutoRelease />)
  expect(await screen.findByText('IT has turned automatic release off for this ADD, so the switch has no effect now.')).toBeTruthy()
  expect(screen.queryByText(/ON by default/)).toBeNull()
  expect(screen.getByText('not releasing now')).toBeTruthy()
  expect(screen.getByText(/Automatic release is turned off for this ADD by IT\./)).toBeTruthy()
})
