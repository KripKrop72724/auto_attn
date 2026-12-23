import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Device } from '../types'
import { IdentityBacklogRelease, type BacklogRun } from './IdentityBacklogRelease'

const devices = [
  { connector_id: 'k1', zone_id: 'ZONE-KHI', zone_name: 'Karachi', firmware_family: 'zkt' },
  { connector_id: 'm1', zone_id: 'ZONE-MUL', zone_name: 'Multan', firmware_family: 'zkt' },
] as unknown as Device[]
const run = (zone: string, extra: Partial<BacklogRun> = {}): BacklogRun => ({
  job_id: `run-${zone}`, zone_id: zone, status: 'RELEASING', paused: false, actor: 'admin', reason: `Reviewed ${zone}`,
  connectors: [], checked_at: null, approved: 1, released: 1, delivered: 0, waiting_oracle: 1, kept_held: 0, left_to_snapshot: 0,
  needs_review: 0, waiting_reason: null, created_at: '2026-10-21T10:05:00Z', updated_at: '2026-10-21T10:05:00Z', completed_at: null, ...extra,
})
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { notice: vi.fn(), error: vi.fn() }
const scope = { zone_id: 'ZONE-KHI', as_of: '2026-10-21T10:00:00Z', until_id: 90, window_hours: 72, connectors: ['k1'] }
const group = (age: string) => ({ connector_id: 'k1', source: 'DUMP_RECONNECT', age, held: 2, provable: 1, next_snapshot: 0 })

let runs: (zone: string) => Response | Promise<Response>
let post: (path: string) => Response
let posts: string[]
beforeEach(() => {
  runs = () => json({ rows: [] })
  post = () => json(run('ZONE-KHI', { status: 'COMPLETED' }), 202)
  posts = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (init?.method === 'POST') { posts.push(url.pathname); return post(url.pathname) }
    if (url.pathname.endsWith('/preview')) return json({
      zone_id: 'ZONE-KHI', scanned: 4, next_after_id: null, window_hours: 72, as_of: scope.as_of, until_id: 90,
      release_enabled: true, automatic_zone_enabled: false, devices: [{ connector_id: 'k1', name: 'Karachi gate' }],
      groups: [group('UP_TO_7_DAYS'), group('OLDER')], held_total: 4,
      approval: { scope, expires_at: '2099-10-21T22:00:00Z', signature: 'f'.repeat(64) },
    })
    return runs(url.searchParams.get('zone_id') || '')
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const choose = (zone: string) => fireEvent.change(screen.getByLabelText('Zone'), { target: { value: zone } })

it('shows only the release of the chosen zone when the answer for another zone comes late', async () => {
  let late!: (value: Response) => void
  runs = (zone) => zone === 'ZONE-MUL' ? new Promise<Response>((resolve) => { late = resolve }) : json({ rows: [run(zone)] })
  render(<IdentityBacklogRelease devices={devices} toast={toast} />)
  choose('ZONE-MUL')
  await waitFor(() => expect(late).toBeTruthy())
  choose('ZONE-KHI')
  expect(await screen.findByText('Reviewed ZONE-KHI')).toBeTruthy()
  await act(async () => { late(json({ rows: [run('ZONE-MUL')] })) })
  expect(screen.queryByText('Reviewed ZONE-MUL')).toBeNull()
  expect(screen.getByText('Reviewed ZONE-KHI')).toBeTruthy()
  // The box and the stop question name the zone.
  expect(screen.getByText(/^Karachi · Approved by admin/)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  expect(screen.getByRole('heading', { name: 'Stop the release of Karachi' })).toBeTruthy()
})

it('shows no release when only the answer for the zone chosen before holds one', async () => {
  let late!: (value: Response) => void
  runs = (zone) => zone === 'ZONE-MUL' ? new Promise<Response>((resolve) => { late = resolve }) : json({ rows: [] })
  render(<IdentityBacklogRelease devices={devices} toast={toast} />)
  choose('ZONE-MUL')
  await waitFor(() => expect(late).toBeTruthy())
  choose('ZONE-KHI')
  await act(async () => { late(json({ rows: [run('ZONE-MUL')] })) })
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
})

const checkAndApprove = async () => {
  render(<IdentityBacklogRelease devices={devices} toast={toast} />)
  choose('ZONE-KHI')
  fireEvent.click(screen.getByRole('button', { name: 'Check zone' }))
  await screen.findByRole('table')
  fireEvent.click(box(/Over 30 days/))
  fireEvent.click(screen.getByRole('button', { name: 'Release 1 punch' }))
  const dialog = screen.getByRole('dialog')
  fireEvent.change(within(dialog).getByLabelText('Reason for release'), { target: { value: 'Reviewed' } })
  fireEvent.change(within(dialog).getByLabelText('Type RELEASE ZONE-KHI to confirm'), { target: { value: 'RELEASE ZONE-KHI' } })
  fireEvent.change(within(dialog).getByLabelText('Administrator password'), { target: { value: 'typed' } })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Approve 1 punch' }))
  return dialog
}
const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement

it('switches off the groups that were released and leaves the others', async () => {
  await checkAndApprove()
  await screen.findByRole('heading', { name: 'Finished' })
  expect(screen.getByText('The groups you released are switched off. Press “Check zone” again for new numbers.')).toBeTruthy()
  expect(box(/Up to 7 days/).disabled).toBe(true)
  expect(box(/Up to 7 days/).checked).toBe(false)
  expect((screen.getByRole('button', { name: 'Release 0 punches' }) as HTMLButtonElement).disabled).toBe(true)
  // The group that was left out can still be released.
  fireEvent.click(box(/Over 30 days/))
  expect((screen.getByRole('button', { name: 'Release 1 punch' }) as HTMLButtonElement).disabled).toBe(false)
  // A new check brings new numbers, so every group counts again.
  fireEvent.click(screen.getByRole('button', { name: 'Check zone' }))
  await waitFor(() => expect(box(/Up to 7 days/).disabled).toBe(false))
  expect(screen.queryByText(/The groups you released are switched off/)).toBeNull()
})

it('empties the password after a wrong one and keeps the rest', async () => {
  post = () => json({ detail: 'Password confirmation failed.' }, 403)
  const dialog = await checkAndApprove()
  expect((await within(dialog).findByRole('alert')).textContent).toBe('Password confirmation failed.')
  expect((within(dialog).getByLabelText('Administrator password') as HTMLInputElement).value).toBe('')
  expect((within(dialog).getByLabelText('Reason for release') as HTMLTextAreaElement).value).toBe('Reviewed')
  expect(posts).toHaveLength(1)
})
