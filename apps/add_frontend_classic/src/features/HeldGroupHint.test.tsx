import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { queryClient } from '../data'
import { AlertResolveDialog } from './AlertResolveDialog'
import { UnknownIdentityAutoRelease } from './UnknownIdentityAutoRelease'

const show = (reasons: Array<{ code: string; count: number }>) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    allowed: true, enabled: true, active: true, hr_release: true, drain_active: false,
    backlog: { count: 10, counted_at: '2026-11-05T13:59:20Z', remaining_estimate: 10 },
    progress: { ready: 0, waiting_oracle: 0, in_flight: 0, queued_total: 0, confirmed_total: 0, confirmed_last_hour: 0, skipped_total: 5, skipped_window_hours: 24, skipped_by_reason: reasons, needs_review: 0, retry_from: null, checked_total: 5, counted_at: '2026-11-05T13:59:30Z' },
    rate_per_min: 0, eta_minutes: null, batches_created: 0, punches_submitted: 0, batch_size: 50, min_interval_seconds: 5, in_flight_limit: 1500, backpressure: false, server_time: '2026-11-05T14:00:05Z',
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<UnknownIdentityAutoRelease onShowPunches={vi.fn()} />)
}
beforeEach(() => queryClient.clear())
afterEach(() => { cleanup(); vi.unstubAllGlobals(); queryClient.clear() })

it('says behind the heading to ask HR first only when a card asks for it', async () => {
  show([{ code: 'PUNCH_TIME_CNIC_HELD_BY_OTHER', count: 5 }])
  const heading = await screen.findByRole('heading', { name: /^You can release these now/ })
  expect(heading.textContent).toBe('You can release these now 5 punches · ask HR first where a card says so')
  cleanup(); queryClient.clear()
  show([{ code: 'CNIC_CHOICE_REQUIRED', count: 5 }])
  expect((await screen.findByRole('heading', { name: /^You can release these now/ })).textContent).toBe('You can release these now 5 punches')
})

it('does not read the letter counter aloud at every letter, but names it as the description of the box', () => {
  render(<AlertResolveDialog alert={{ id: 1, code: 'DEVICE_OFFLINE', message: 'Offline' } as Parameters<typeof AlertResolveDialog>[0]['alert']} toast={{ notice: vi.fn(), error: vi.fn() }} onClose={vi.fn()} />)
  const box = screen.getByRole('textbox')
  fireEvent.change(box, { target: { value: 'abc' } })
  const counter = screen.getByText(/^3 \/ 500/)
  expect(counter.closest('[aria-live]')).toBeNull()
  expect(box.getAttribute('aria-describedby')).toBe(counter.id)
})

it('keeps every reason counter quiet, in all windows', () => {
  const files = import.meta.glob('./*.tsx', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
  const counters = Object.values(files).flatMap((text) => text.split('\n')).filter((line) => /<p id=\{`\$\{titleId\}-reason-count`\}/.test(line))
  expect(counters.length).toBeGreaterThanOrEqual(4)
  expect(counters.filter((line) => line.includes('aria-live'))).toEqual([])
})
