import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RemovedDevice } from '../types'
import { RemovedDevices } from './RemovedDevices'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const row: RemovedDevice = {
  connector_id: 'connector-old', display_name: 'ZONE-SWAT-01', zone_name: 'ZONE-SWAT-01', original_hardware_id: '02:00:00:00:00:52',
  terminal_serial: 'TEST0001', removed_at: '2026-11-27T05:00:00Z', removed_by: 'operator', removed_reason: 'Board replaced', last_seen_at: '2026-11-26T05:00:00Z',
}
const show = () => render(<RemovedDevices toast={{ notice: vi.fn(), error: vi.fn() }} onRestored={vi.fn(async () => undefined)} />)

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('says that it works while “Refresh” waits, and asks only once', async () => {
  const waiting: Array<(answer: Response) => void> = []
  const ask = vi.fn(() => new Promise<Response>((resolve) => { waiting.push(resolve) }))
  vi.stubGlobal('fetch', ask)
  show()
  waiting[0](json({ rows: [row] }))
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }))
  const button = screen.getByRole('button', { name: 'Refreshing…' })
  expect(button.getAttribute('aria-busy')).toBe('true')
  expect((button as HTMLButtonElement).disabled).toBe(false)
  fireEvent.click(button)
  expect(ask).toHaveBeenCalledTimes(2)
  waiting[1](json({ rows: [row] }))
  expect((await screen.findByRole('button', { name: 'Refresh' })).getAttribute('aria-busy')).toBeNull()
})

it('is ready again after a failed answer', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Not now' }, 500)))
  show()
  await screen.findByText('Removed devices could not be loaded')
  expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy()
})

it('turns “Restore device” off after ADD said that the board is in use, until the window opens again', async () => {
  let answer = json({ detail: { code: 'MAC_REUSED', message: 'This board is in use as ZONE-SWAT-02.' } }, 409)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input) === '/api/v1/removed-devices' ? json({ rows: [row] }) : answer))
  show()
  const open = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Restore ZONE-SWAT-01' }))
    fireEvent.change(await screen.findByLabelText('Why are you restoring it?'), { target: { value: 'Removed by mistake' } })
    return screen.getByRole('button', { name: 'Restore device' }) as HTMLButtonElement
  }
  fireEvent.click(await open())
  await screen.findByRole('alert')
  expect((screen.getByRole('button', { name: 'Restore device' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect((await open()).disabled).toBe(false)

  // Any other refusal can be tried again.
  answer = json({ detail: 'Not now' }, 500)
  fireEvent.click(screen.getByRole('button', { name: 'Restore device' }))
  await screen.findByRole('alert')
  await waitFor(() => expect((screen.getByRole('button', { name: 'Restore device' }) as HTMLButtonElement).disabled).toBe(false))
})
