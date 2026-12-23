import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { queryClient } from './data'
import { deviceSnapshots } from './deviceData'
import type { Overview } from './types'

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })

const computedAt = '2026-12-01T09:00:00Z'
const minutesBefore = (minutes: number) => new Date(Date.parse(computedAt) - minutes * 60_000).toISOString()

const delivery: NonNullable<Overview['ords_delivery']> = {
  backlog: 425102, pending: 140, retrying: 3, in_flight: 2, blocked_identity: 424957, quarantined: 2415,
  acknowledged: 0, acknowledged_add: 0, acknowledged_check: 0, acknowledged_firmware: 0,
  firmware_unverified: 0, membership_reverify: 0,
  // A punch held for weeks: old on purpose, never a reason for a colour.
  oldest_backlog_at: '2026-10-01T00:00:00Z', last_attempt_at: computedAt, oldest_live_waiting_at: null,
}
const recovery = {
  safe_retryable: 1174, identity_held: 424957, permanent_review: 2415, missing_outbox: 0, stale_in_flight: 0,
}

let overview: unknown

class EventSourceStub {
  addEventListener() {}
  close() {}
}

beforeEach(() => {
  deviceSnapshots.clear()
  queryClient.clear()
  window.history.replaceState({}, '', '/fleet')
  vi.stubGlobal('EventSource', EventSourceStub)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path.includes('/api/v1/auth/session')) return json({ username: 'admin', csrf_token: 'csrf' })
    if (path.startsWith('/api/v1/overview')) return json(overview)
    if (path.includes('unknown-identity-auto-release')) return new Response('{}', { status: 404 })
    return json({ rows: [] })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  queryClient.clear()
})

const show = async (
  deliveryChange: Partial<typeof delivery> | null = {},
  recoveryChange: Partial<typeof recovery> = {},
) => {
  overview = {
    total: 2, online: 2, offline: 0, open_alerts: 0, active_leases: 0, metrics_computed_at: computedAt,
    ...(deliveryChange && {
      ords_delivery: { ...delivery, ...deliveryChange },
      attendance_recovery: { delivery: { ...recovery, ...recoveryChange } },
    }),
  }
  render(<App />)
  await screen.findByText(/2 of 2 online/)
  const tile = (label: string) => screen.getByText(label).closest('.metric-card') as HTMLElement
  return { sending: tile('ORDS delivery queue'), recovering: tile('Attendance recovery') }
}

describe('Fleet delivery boxes', () => {
  it('says first how many punches really wait, and stays calm while only held punches are old', async () => {
    const { sending, recovering } = await show()
    expect(sending.textContent).toContain('425,102')
    expect(sending.textContent).toContain('145 waiting, 3 retrying · 424,957 identity blocked · 2,415 quarantined')
    expect(recovering.textContent).toContain('waiting · 424,957 held for identity · 2,415 for review')
    expect(sending.className).toContain('metric-neutral')
    expect(recovering.className).toContain('metric-neutral')
  })

  it('leaves out the retry word when nothing is retried', async () => {
    const { sending } = await show({ retrying: 0 })
    expect(sending.textContent).toContain('142 waiting · 424,957 identity blocked')
  })

  it('turns red when a new punch waits longer than 15 minutes', async () => {
    const { sending, recovering } = await show({ oldest_live_waiting_at: minutesBefore(20) })
    expect(sending.className).toContain('metric-critical')
    expect(recovering.className).toContain('metric-warning')
  })

  it('stays calm for a punch that has just begun to wait', async () => {
    const { sending } = await show({ oldest_live_waiting_at: minutesBefore(10) })
    expect(sending.className).toContain('metric-neutral')
  })

  it('marks the recovery box when punches never reached the queue', async () => {
    const { sending, recovering } = await show({}, { missing_outbox: 1 })
    expect(sending.className).toContain('metric-neutral')
    expect(recovering.className).toContain('metric-warning')
  })

  it('shows a dash, never a false 0, before the delivery figures arrive', async () => {
    const { sending, recovering } = await show(null)
    for (const tile of [sending, recovering]) expect(tile.textContent).toContain('—Loading…')
  })
})
