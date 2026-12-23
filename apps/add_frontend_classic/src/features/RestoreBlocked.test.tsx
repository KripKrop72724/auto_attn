import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import type { RemovedDevice } from '../types'
import { RemovedDevices } from './RemovedDevices'

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const removed: RemovedDevice = {
  connector_id: 'connector-old',
  display_name: 'ZONE-SWAT-01',
  zone_name: 'ZONE-SWAT-01',
  original_hardware_id: 'a4:e5:e8:00:00:52',
  terminal_serial: 'AEH2232460004',
  removed_at: '2026-11-27T05:00:00Z',
  removed_by: 'operator',
  removed_reason: 'Board replaced',
  last_seen_at: '2026-11-26T05:00:00Z',
}

const restore = async (answer: unknown, row = removed) => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input) === '/api/v1/removed-devices' ? json({ rows: [row] }) : json(answer)))
  const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
  render(<RemovedDevices toast={toast} onRestored={vi.fn(async () => undefined)} />)
  fireEvent.click(await screen.findByRole('button', { name: `Restore ${row.display_name}` }))
  fireEvent.change(await screen.findByLabelText('Why are you restoring it?'), { target: { value: 'Removed by mistake' } })
  fireEvent.click(screen.getByRole('button', { name: 'Restore device' }))
  return toast
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('after a restore', () => {
  it('says in red that both boards are blocked when another board reads the same terminal', async () => {
    const toast = await restore({ connector_id: 'connector-old', duplicate_serial_quarantine: true })
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('ZONE-SWAT-01 is back, but another board reads the same terminal. User changes and restarts are now blocked on both until one is removed or they are linked as a pair. Open ZONE-SWAT-01 to choose.')
    expect(toast.notice).not.toHaveBeenCalled()
  })

  it('stays with the green message when nothing is blocked', async () => {
    const toast = await restore({ connector_id: 'connector-old', duplicate_serial_quarantine: false })
    await waitFor(() => expect(toast.notice).toHaveBeenCalledWith('ZONE-SWAT-01 is back in ADD.'))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('prints the zone in the Restore window only when it differs from the name', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ rows: [removed, { ...removed, connector_id: 'other', display_name: 'Swat LF 52', zone_name: 'Swat' }] })))
    render(<RemovedDevices toast={{ notice: vi.fn(), error: vi.fn() }} onRestored={vi.fn(async () => undefined)} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Restore ZONE-SWAT-01' }))
    expect((await screen.findByRole('dialog')).textContent?.split('ZONE-SWAT-01')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore Swat LF 52' }))
    expect(within(await screen.findByRole('dialog')).getByText('Swat')).toBeTruthy()
  })

  it('prints the name of a removed device once and keeps a zone with another name', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ rows: [removed, { ...removed, connector_id: 'other', display_name: 'Swat LF 52', zone_name: 'Swat' }] })))
    render(<RemovedDevices toast={{ notice: vi.fn(), error: vi.fn() }} onRestored={vi.fn(async () => undefined)} />)
    expect(await screen.findAllByText(/ZONE-SWAT-01/)).toHaveLength(1)
    expect(screen.getByText('MAC a4:e5:e8:00:00:52 · Terminal AEH2232460004')).toBeTruthy()
    expect(screen.getByText('Swat · MAC a4:e5:e8:00:00:52 · Terminal AEH2232460004')).toBeTruthy()
  })
})
