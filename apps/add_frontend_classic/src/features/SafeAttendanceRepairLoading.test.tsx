import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SafeAttendanceRepair } from './SafeAttendanceRepair'

const toast = { notice: vi.fn(), error: vi.fn() }
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
const row = (n: number) => ({ job_id: `r${n}`, status: 'COMPLETED', actor: 'admin', counts: { checked: 1, ready: 0, waiting: 0, confirmed: n, review: 0, stopped: 0 }, check_complete: true, created_at: '2026-09-22T10:00:00Z', updated_at: '2026-09-22T10:00:00Z', expires_at: null, signature: null, last_error: null, execution_enabled: false, eligible_at_check: 0, devices: [] })
const punch = (id: number, name: string) => ({ id, name, reason: 'Kept.', time: '2026-09-22T10:00:00Z' })
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const show = () => render(<SafeAttendanceRepair devices={[]} toast={toast} />)
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('says Loading until ADD has answered, and only then that nothing was recorded', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { await sleep(1000); return json({ rows: [], next_cursor: null }) }))
  show(); await tick(100)
  expect(screen.getByText('Loading…')).toBeTruthy()
  expect(screen.queryByText('No earlier repair runs were recorded.')).toBeNull()
  await tick(1000)
  expect(screen.queryByText('Loading…')).toBeNull()
  expect(screen.getByText('No earlier repair runs were recorded.')).toBeTruthy()
})

it('offers Retry when the list could not be loaded', async () => {
  let down = true
  vi.stubGlobal('fetch', vi.fn(async () => { if (down) throw new TypeError('Failed to fetch'); return json({ rows: [row(1)], next_cursor: null }) }))
  show(); await tick(10)
  expect(screen.getByRole('alert').textContent).not.toContain('TypeError')
  expect(screen.queryByText('No earlier repair runs were recorded.')).toBeNull()
  down = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' })); await tick(10)
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByRole('button', { name: /1 confirmed/ })).toBeTruthy()
})

it('lists nothing twice after a second press on Older history or More records', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path, 'http://x'); const more = url.searchParams.get('before') || url.searchParams.get('cursor')
    if (more) await sleep(800)
    if (path.includes('/items')) return json({ rows: more ? [punch(3, 'C'), punch(4, 'D')] : [punch(1, 'A'), punch(2, 'B')], next_cursor: more ? null : 2 })
    return json({ rows: more ? [row(3), row(4)] : [row(1), row(2)], next_cursor: more ? null : 2 })
  }))
  show(); await tick(50)
  const pressTwice = async (name: string) => {
    fireEvent.click(screen.getByText(name)); await tick(100)
    const again = screen.getByText('Loading…')
    expect(again.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(again); await tick(2500)
  }
  await pressTwice('Older history')
  expect(document.querySelectorAll('.safe-repair-history li')).toHaveLength(4)
  fireEvent.click(screen.getByText(/1 confirmed/)); await tick(50)
  await pressTwice('More records')
  expect(document.querySelectorAll('.safe-repair-items li')).toHaveLength(4)
})

it('never shows the punches of another run', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    if (path.includes('/r1/items')) { await sleep(2000); return json({ rows: [punch(1, 'First run')], next_cursor: null }) }
    if (path.includes('/r2/items')) return json({ rows: [punch(2, 'Second run')], next_cursor: null })
    return json({ rows: [row(1), row(2)], next_cursor: null })
  }))
  show(); await tick(50)
  fireEvent.click(screen.getByText(/1 confirmed/)); await tick(50)
  fireEvent.click(screen.getByText(/2 confirmed/)); await tick(3000)
  expect(screen.getByText(/Second run/)).toBeTruthy()
  expect(screen.queryByText(/First run/)).toBeNull()
})
