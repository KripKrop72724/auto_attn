import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Device, FirmwareCampaign, FirmwareRelease, FirmwareSection } from '../types'
import { FirmwareView } from './Firmware'

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const campaign = {
  campaign_id: 'campaign-one', release_id: 'zone-lite-2.8.2', release_state: 'AVAILABLE', zone_id: 'ZONE-ONE', zone_name: 'Zone One',
  version: '2.8.2', status: 'COMPLETED', eligible: 1, legacy_skipped: 0, counts: { SUCCEEDED: 1 }, pause_reason: null,
  actor: 'operator', reason: 'One-click firmware update', deployments: [], waiting: null,
  created_at: '2026-12-20T08:00:00Z', updated_at: '2026-12-20T08:00:00Z', archived_at: null, archived_by: null,
} as unknown as FirmwareCampaign
const release = {
  release_id: 'zone-lite-2.8.2', version: '2.8.2', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64),
  application_sha256: 'c'.repeat(64), image_size: 1_572_864, state: 'AVAILABLE', partition_layout: 'zone-lite-ota-v1',
  signing_key_id: 'production-key', published_at: '2026-10-28T08:00:00Z', revoked_at: null, revoked_by: null, hil_target_mac: null, current: true,
} as unknown as FirmwareRelease

const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const view = (section: FirmwareSection, devices: Device[] = [], revision = 0) =>
  <FirmwareView devices={devices} revision={revision} toast={toast} section={section} onSection={vi.fn()} />
const show = (section: FirmwareSection, devices: Device[] = []) => render(view(section, devices))
let broken = true
/** The unfiltered lists work and have more pages; a list with a filter fails while `broken`. */
const server = () => {
  broken = true
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    const filtered = url.searchParams.has('status') || url.searchParams.has('state')
    if (filtered && broken) return response({ detail: 'ADD is busy.' }, 503)
    return url.pathname.endsWith('/releases')
      ? response({ enabled: true, hil_enabled: true, rows: [release], next_cursor: 24, filtered_total: filtered ? 30 : 50, totals: { all: 50, available: 50, hil_only: 0, revoked: 0 } })
      : response({ enabled: true, hil_enabled: true, rows: [campaign], next_cursor: 24, filtered_total: filtered ? 30 : 50, totals: { campaigns: { all: 50 }, deployments: { all: 50 } } })
  }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it.each([
  ['campaigns', 'Status', 'COMPLETED', 'Load older campaigns', /matching campaigns loaded/],
  ['releases', 'Channel', 'AVAILABLE', 'Load more releases', /matching releases loaded/],
] as const)('never adds rows of a failed filter below the old %s', async (section, label, value, more, counted) => {
  server()
  show(section)
  expect(await screen.findByText('50 matching')).toBeTruthy()
  const button = screen.getByRole('button', { name: more }) as HTMLButtonElement
  expect(button.disabled).toBe(false)
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
  expect(await screen.findByText('Not loaded')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('ADD is busy.')
  expect(button.disabled).toBe(true)
  expect(screen.queryByText(counted)).toBeNull()
  broken = false
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('30 matching')).toBeTruthy()
  await waitFor(() => expect(button.disabled).toBe(false))
  expect(screen.getByText(counted)).toBeTruthy()
})

it.each([
  ['campaigns', 'Load older campaigns'],
  ['releases', 'Load more releases'],
] as const)('keeps the %s that were added with the button below the list when Retry is pressed', async (section, more) => {
  let down = false
  const asked: URL[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    const catalog = url.searchParams.get('limit') === '200'
    if (!catalog) asked.push(url)
    if (down && !catalog) return response({ detail: 'ADD is busy.' }, 503)
    const start = Number(url.searchParams.get('cursor') || 0)
    const end = Math.min(60, start + Number(url.searchParams.get('limit')))
    const numbers = Array.from({ length: end - start }, (_, index) => start + index)
    const page = { enabled: true, hil_enabled: true, next_cursor: end < 60 ? end : null, filtered_total: 60 }
    return url.pathname.endsWith('/releases')
      ? response({ ...page, rows: numbers.map((n) => ({ ...release, release_id: `release-${n}` })), totals: { all: 60, available: 60, hil_only: 0, revoked: 0 } })
      : response({ ...page, rows: numbers.map((n) => ({ ...campaign, campaign_id: `campaign-${n}` })), totals: { campaigns: { all: 60 }, deployments: { all: 60 } } })
  }))
  const { rerender } = render(view(section))
  fireEvent.click(await screen.findByRole('button', { name: more }))
  expect(await screen.findByText(/^48 of 60 matching/)).toBeTruthy()
  down = true
  rerender(view(section, [], 1))
  expect((await screen.findByRole('alert')).textContent).toContain('ADD is busy.')
  down = false
  asked.length = 0
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  await waitFor(() => expect((screen.getByRole('button', { name: more }) as HTMLButtonElement).disabled).toBe(false))
  expect(screen.getByText(/^48 of 60 matching/)).toBeTruthy()
  expect(asked.at(-1)?.searchParams.get('limit')).toBe('48')
})

it('says one device in the singular', async () => {
  server()
  show('overview', [{ connector_id: 'one', zone_id: 'ZONE-ONE', zone_name: 'Zone One', display_name: 'One', state: 'ONLINE', ota_state: 'OTA_READY', ota_capable: true, firmware_family: 'zkt' } as unknown as Device])
  expect(await screen.findByRole('heading', { name: '1 device can receive signed OTA' })).toBeTruthy()
})

it('leaves room for the message above the first result where it lies at the top of the window', async () => {
  // The test tool hands out style files empty, so this reads the file itself.
  const files: string = 'node:fs/promises'
  const { readFile } = await import(/* @vite-ignore */ files)
  const styles: string = await readFile(new URL(import.meta.url).pathname.replace('FirmwareFailedFilter.test.tsx', 'Firmware.css'), 'utf8')
  expect(styles).toContain('@media (max-width: 1199px) { .firmware-update-results { scroll-margin-top: 92px; } }')
})
