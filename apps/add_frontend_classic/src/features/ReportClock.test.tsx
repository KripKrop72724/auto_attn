import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dateTime, relativeTime } from '../App'
import { DeviceSnapshots } from '../deviceData'
import { formatMetricsTime } from '../lib/metricsTime'
import type { Device, FirmwareDiagnostics } from '../types'
import { FirmwareHealth } from './FirmwareHealth'
import { ZktCustodyStatus, type CustodySnapshot } from './ZktCustodyStatus'

const at = (offset = 0) => new Date(Date.now() + offset).toISOString()
const snapshot = (count: number, sampled = at()): CustodySnapshot => ({
  connector_id: 'fixture-connector', enabled: true, sampled_at: sampled, oracle_completion: 'NOT_ASSERTED', missing_processing_obligation: false,
  counts: [{ state: 'WAIT_PROFILE', owner: 'ADD_PROTOCOL', count }], rows: [], next_cursor: null,
})
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const custody = (revision = 0) => <ZktCustodyStatus connectorId="fixture-connector" revision={revision} />

const diagnostics: FirmwareDiagnostics = {
  schema_version: 1, boot_id: 'current', delivery_authority: 'ADD', workers: [], queues: [],
  storage: { durability: 'HEALTHY', persistence_verified: true, recovery_complete: true },
}
const received = () => screen.getByText('Telemetry received').parentElement as HTMLElement

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('fetch', vi.fn(async () => json(snapshot(12)))) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('ADD custody while many punches arrive', () => {
  it('lets a running request finish and then asks at most every five seconds', async () => {
    let answer!: (value: Response) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const view = render(custody())
    for (let revision = 1; revision <= 10; revision += 1) {
      view.rerender(custody(revision))
      await pass(400)
    }
    expect(fetch).toHaveBeenCalledTimes(1)
    await act(async () => answer(json(snapshot(12))))
    expect(screen.getByRole('heading', { name: 'ADD custody processing' })).toBeTruthy()
    expect(screen.getByText('12')).toBeTruthy()
    vi.mocked(fetch).mockImplementation(async () => json(snapshot(7)))
    await pass(5_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(screen.getByText('7')).toBeTruthy()
    // No event, no request; an answer that is older than the shown one is left out.
    await pass(5_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    vi.mocked(fetch).mockImplementation(async () => json(snapshot(3, at(-20_000))))
    view.rerender(custody(11))
    await pass(5_000)
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(screen.getByText('7')).toBeTruthy()
  })

  it('shows on the button that it is working', async () => {
    render(custody())
    await pass(1)
    let answer!: (value: Response) => void
    vi.mocked(fetch).mockReturnValueOnce(new Promise((resolve) => { answer = resolve }))
    const button = screen.getByRole('button', { name: 'Refresh custody' }) as HTMLButtonElement
    fireEvent.click(button)
    fireEvent.click(button)
    expect(button.textContent).toBe('Refreshing…')
    expect(button.disabled).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(2)
    await act(async () => answer(json(snapshot(12))))
    expect(button.textContent).toBe('Refresh custody')
  })
})

describe('a computer with a wrong clock', () => {
  it.each([60_000, -60_000])('shows a fresh custody answer as current (server %i ms ahead)', async (skew) => {
    vi.mocked(fetch).mockImplementation(async () => json({ ...snapshot(12, at(skew)), processor: {
      schema_version: 1, instance_id: '11111111-2222-4333-8444-555555555555', sampled_at: at(skew), state: 'IDLE',
      last_completed_at: at(skew), last_progress_at: null, inspected_groups_total: 0, successful_ticks: 3, failed_ticks: 0, last_tick_ms: 8,
    } }))
    render(custody())
    await pass(1)
    expect(screen.getByRole('heading', { name: 'ADD custody processing' })).toBeTruthy()
    expect(screen.getByText('12')).toBeTruthy()
    expect(screen.getByText('Worker state')).toBeTruthy()
    vi.mocked(fetch).mockImplementation(async () => new Promise(() => undefined))
    await pass(20_000)
    expect(screen.getByText(/20 seconds ago/)).toBeTruthy()
    await pass(26_000)
    expect(screen.queryByRole('heading', { name: 'ADD custody processing' })).toBeNull()
  })

  it.each([60_000, -60_000])('does not make a fresh report stale (server %i ms ahead)', (skew) => {
    const { rerender } = render(<FirmwareHealth bootId="current" diagnostics={diagnostics} observedAt={at(skew - 10_000)} clockSkew={skew} />)
    expect(screen.getByRole('heading', { name: 'Local storage verified' })).toBeTruthy()
    expect(received().textContent).toContain('10 seconds ago')
    rerender(<FirmwareHealth bootId="current" diagnostics={diagnostics} observedAt={at(skew - 50_000)} clockSkew={skew} />)
    expect(screen.getByRole('heading', { name: 'Durability telemetry is stale' })).toBeTruthy()
  })

  it('keeps the difference of the two clocks with every device row', () => {
    const store = new DeviceSnapshots()
    store.put([{ connector_id: 'a', snapshot_at: at(-60_000) } as Device, { connector_id: 'b' } as Device])
    expect(store.get('a')?.clock_skew_ms).toBe(-60_000)
    expect(store.get('b')?.clock_skew_ms).toBe(0)
  })
})

describe('times in words', () => {
  it('writes the age of a report in days, not in seconds', () => {
    const seen = at(-54 * 86_400_000)
    render(<FirmwareHealth bootId="current" diagnostics={{ ...diagnostics, sampled_at: '2026-12-01T13:01:50Z' }} observedAt={seen} />)
    expect(received().textContent).toBe(`Telemetry received${dateTime(seen)} · 54 days ago`)
    expect(document.body.textContent).not.toMatch(/\d{3,} seconds ago/)
    // Pakistan time, whatever the computer is set to.
    expect(within(screen.getByText('Telemetry sampled').parentElement as HTMLElement).getByText(/6:01:50/)).toBeTruthy()
  })

  it('does not stop on an unreadable time', () => {
    render(<FirmwareHealth bootId="current" diagnostics={{ ...diagnostics, sampled_at: 'no clock' }} observedAt="unknown" />)
    expect(received().textContent).toBe('Telemetry receivedNot reported')
    expect(screen.getByText('no clock')).toBeTruthy()
  })

  it('says “now” for a past moment that a slow clock puts into the future', () => {
    expect(relativeTime(at(120_000))).toBe('now')
    expect(relativeTime(at(120_000), true)).toBe('in 2 minutes')
    expect(relativeTime(at(-120_000))).toBe('2 minutes ago')
    // Much more than a slightly slow clock: "now" would be wrong beside a silent machine.
    expect(relativeTime(at(8 * 3_600_000))).toBe('in 8 hours')
  })

  it('gives the time of the figures in Pakistan time', () => {
    expect(formatMetricsTime('2026-11-04T09:15:42Z')).toMatch(/^2:15:42/)
  })
})
