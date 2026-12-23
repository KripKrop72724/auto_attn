import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../data'
import { UnknownIdentityAutoRelease } from './UnknownIdentityAutoRelease'
import { autoReleaseHeadline, countedLongAgo, etaText, normalizeAutoReleaseStatus, type AutoReleaseStatus } from './unknownAutoRelease'

const fresh = '2026-11-05T13:59:20Z'
const tenHoursAgo = '2026-11-05T04:00:05Z'
type Overrides = { backlog?: Record<string, unknown>; progress?: Record<string, unknown>; [key: string]: unknown }
const answer = ({ backlog, progress, ...top }: Overrides = {}) => ({
  allowed: true, enabled: true, active: true,
  backlog: { count: 895, counted_at: fresh, remaining_estimate: 895, old: false, ...backlog },
  progress: {
    ready: 0, waiting_oracle: 0, in_flight: 0, queued_total: 395032, confirmed_total: 395032, confirmed_last_hour: 6090,
    skipped_total: 0, skipped_window_hours: 24, skipped_by_reason: [], needs_review: 0, retry_from: null,
    checked_total: 395032, counted_at: fresh, old: false, ...progress,
  },
  rate_per_min: 101.5, eta_minutes: 9, last_batch_at: fresh, last_batch_size: 50, batches_created: 900, punches_submitted: 45000,
  batch_size: 50, min_interval_seconds: 5, in_flight_limit: 1500, last_error_code: null, last_error_at: null,
  server_time: '2026-11-05T14:00:05Z', ...top,
})
const read = (overrides?: Overrides) => normalizeAutoReleaseStatus(answer(overrides)) as AutoReleaseStatus
const allOld: Overrides = {
  backlog: { counted_at: tenHoursAgo, old: true }, progress: { counted_at: tenHoursAgo, old: true, confirmed_last_hour: 0 },
  rate_per_min: null, eta_minutes: null, last_error_code: 'COUNT_BUSY', last_error_at: '2026-11-05T13:58:05Z',
}
const show = (overrides?: Overrides) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(answer(overrides)), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<UnknownIdentityAutoRelease />)
}

describe('automatic release numbers', () => {
  beforeEach(() => queryClient.clear())
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); queryClient.clear() })

  it('says how old the numbers are when no count has succeeded for hours', async () => {
    show(allOld)
    expect(await screen.findByText('ADD was too busy to count the punches 2 min ago, so the numbers below were last counted 10 h ago; it counts again by itself.')).toBeTruthy()
    expect(screen.getByText('last hour not known · last counted 10 h ago')).toBeTruthy()
    expect(screen.queryByText(/in the last hour/)).toBeNull()
    expect(screen.getByText('speed not known · last counted 10 h ago')).toBeTruthy()
    expect(screen.queryByText('0/min')).toBeNull()
  })

  it('names the one old number when the others are fresh', async () => {
    show({ backlog: { counted_at: tenHoursAgo, old: true }, eta_minutes: null, last_error_code: 'COUNT_BUSY', last_error_at: '2026-11-05T13:58:05Z' })
    expect(await screen.findByText(/so the number still to release was last counted 10 h ago; it counts again by itself\./)).toBeTruthy()
    expect(screen.getByText('6,090 in the last hour')).toBeTruthy()
    expect(screen.getByText('101.5/min')).toBeTruthy()
    expect(screen.getByText('time left not known · last counted 10 h ago')).toBeTruthy()
  })

  it('shows nothing about age while the numbers are fresh, also from an older server', async () => {
    show({ backlog: { old: undefined }, progress: { old: undefined } })
    expect(await screen.findByText('6,090 in the last hour')).toBeTruthy()
    expect(screen.queryByText(/last counted/)).toBeNull()
    expect(countedLongAgo(read())).toBeNull()
  })

  it('keeps the order under Speed: old numbers, nothing left, not releasing now, finish time', () => {
    const none = { count: 0, remaining_estimate: 0 }
    const off = { enabled: false, active: false }
    expect(etaText(read({ ...allOld, ...off, backlog: { ...allOld.backlog, ...none } }))).toBe('speed not known · last counted 10 h ago')
    expect(etaText(read({ ...off, backlog: none, eta_minutes: 0 }))).toBe('nothing left for ADD to release')
    expect(etaText(read(off))).toBe('not releasing now')
    expect(etaText(read())).toBe('about 9 min left')
  })

  it('does not call an old figure the last hour on Fleet', () => {
    expect(autoReleaseHeadline(read(allOld)).detail).toBe('895 left · 0 waiting for Oracle · last counted 10 h ago')
  })

  it('reaches 100% only when nothing is left', async () => {
    show()
    expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('99')
    expect(screen.getByText(/^99% confirmed in Oracle · 395,032 of 395,927/)).toBeTruthy()
    cleanup(); queryClient.clear()
    show({ backlog: { count: 0, remaining_estimate: 0 }, eta_minutes: 0 })
    expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('100')
  })

  it('says whom it counts and where to add the CNIC', async () => {
    show()
    const words = await screen.findByText('only people with a CNIC')
    expect(words.closest('div')?.querySelector('dt')?.textContent).toBe('Still to release')
    expect(screen.getByText(/not counted: people not on the machine or without a CNIC \(add it on the Users page\)/)).toBeTruthy()
  })
})
