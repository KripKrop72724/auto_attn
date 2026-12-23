import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StatusBadge } from '../App'
import { statusPattern } from '../status'
import type { Device, FirmwareRelease } from '../types'
import { FirmwareView } from './Firmware'

const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
const release = {
  release_id: 'zkt-new', version: '2.8.2', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64),
  application_sha256: 'c'.repeat(64), image_size: 1_572_864, state: 'AVAILABLE', partition_layout: 'zone-lite-ota-v1',
  signing_key_id: 'production-key', published_at: '2026-10-28T08:00:00Z', revoked_at: null, revoked_by: null, hil_target_mac: null, current: true,
} as unknown as FirmwareRelease
const devices = ['A', 'B', 'C', 'D'].map((letter) => ({
  connector_id: `connector-${letter}`, zone_id: `ZONE-${letter}`, zone_name: `Zone ${letter}`, display_name: `Device ${letter}`,
  firmware_family: 'zkt', ota_state: 'OTA_READY', connected: true,
})) as unknown as Device[]
const zone = (letter: string, outcome: string, fleet_hold: string | null = null) => ({
  zone_id: `ZONE-${letter}`, outcome, campaign_id: null, status: null, message: outcome === 'CREATED' ? null : `Answer for ${letter}`,
  stability_warnings: [], eligible: 1, fleet_hold, closed: [],
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the colour of small labels', () => {
  it('shows a failure in red, and a longer code that only contains the word as before', () => {
    expect(statusPattern('ROLLED_BACK')).toBe('blocked')
    expect(statusPattern('DISABLED')).toBe('blocked')
    expect(statusPattern('CLEANUP_DISABLED')).toBe('notice')
  })

  it('takes the colour of the box around it when that is given', () => {
    render(<><StatusBadge state="BUSY" /><StatusBadge state="NOT READY" pattern="blocked" /></>)
    expect(screen.getByLabelText('Status: BUSY').getAttribute('data-pattern')).toBe('notice')
    expect(screen.getByLabelText('Status: NOT READY').className).toContain('pattern-blocked')
  })

  it('gives every result of “Update firmware” one colour, box and label', async () => {
    const results = [zone('A', 'BUSY'), zone('B', 'BLOCKED'), zone('C', 'CREATED'), zone('D', 'CREATED', 'WAITING_FOR_CONNECTOR')]
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname
      if (path.endsWith('/campaigns/bulk')) return answer({ release_id: 'zkt-new', results, created: 2 })
      const list = path.endsWith('/releases') ? [release] : []
      return answer({ enabled: true, hil_enabled: true, rows: list, next_cursor: null, filtered_total: list.length,
        totals: path.endsWith('/releases') ? { all: 1, available: 1, hil_only: 0, revoked: 0 } : { campaigns: { all: 0 }, deployments: { all: 0 }, archived_campaigns: 0 } })
    }))
    render(<FirmwareView devices={devices} revision={0} toast={{ toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }} section="campaigns" onSection={vi.fn()} />)
    const button = await screen.findByRole('button', { name: 'Update firmware' }) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    await screen.findByRole('dialog', { name: 'Update firmware' })
    for (const row of results) fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(row.zone_id) }))
    fireEvent.click(screen.getByRole('button', { name: 'Update 4 zones' }))
    const rows = within(await screen.findByRole('list', { name: 'Update results' })).getAllByRole('listitem')
    expect(rows.map((row) => [row.className, row.querySelector('.status-badge')?.getAttribute('data-pattern')])).toEqual([
      ['pattern-waiting', 'waiting'], ['pattern-blocked', 'blocked'], ['pattern-confirmed', 'confirmed'], ['pattern-waiting', 'waiting'],
    ])
  })
})
