import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device, FirmwareCampaign } from '../types'
import { FirmwareView } from './Firmware'

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const campaign = (changes: Partial<FirmwareCampaign> = {}): FirmwareCampaign => ({
  campaign_id: 'campaign-active',
  release_id: 'zone-lite-2.7.5',
  release_state: 'AVAILABLE',
  zone_id: 'ZONE-MULTAN-02',
  zone_name: 'Multan 02',
  version: '2.7.5',
  status: 'ACTIVE',
  eligible: 1,
  legacy_skipped: 0,
  counts: { PENDING: 1 },
  pause_reason: null,
  actor: 'StateHealthAdmin',
  reason: 'One-click firmware update',
  deployments: [],
  waiting: null,
  created_at: '2026-10-23T08:00:00Z',
  updated_at: '2026-10-23T08:00:00Z',
  archived_at: null,
  archived_by: null,
  ...changes,
})

const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const releases = () => response({ enabled: true, hil_enabled: true, rows: [], next_cursor: null, filtered_total: 0, totals: { all: 0, available: 0, hil_only: 0, revoked: 0 } })
const campaignTotals = { campaigns: { all: 60, active: 1 }, deployments: { all: 60 }, archived_campaigns: 0 }

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const requests = (fetchMock: ReturnType<typeof vi.fn>, match: (url: URL) => boolean) =>
  fetchMock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost')).filter(match)

describe('the campaign drawer follows a running rollout', () => {
  const detailServer = (statuses: string[]) => {
    let detailCalls = 0
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/v1/firmware/releases') return releases()
      if (url.pathname === '/api/v1/firmware/campaigns') {
        return response({ enabled: true, hil_enabled: true, rows: [campaign()], next_cursor: null, filtered_total: 1, totals: campaignTotals })
      }
      if (url.pathname === '/api/v1/firmware/campaigns/campaign-active') {
        const status = statuses[Math.min(detailCalls, statuses.length - 1)]
        detailCalls += 1
        return response(campaign({ status, pause_reason: status === 'PAUSED' ? 'Device failed its boot check.' : null }))
      }
      return response({ detail: `Unexpected ${url.pathname}` }, 404)
    })
  }

  it('re-reads the open campaign on a firmware realtime event without blanking it', async () => {
    const fetchMock = detailServer(['ACTIVE', 'PAUSED'])
    vi.stubGlobal('fetch', fetchMock)
    const { rerender } = render(<FirmwareView devices={[] as Device[]} revision={0} toast={toast} section="campaigns" onSection={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Inspect deployments/ }))
    const drawer = await screen.findByRole('dialog', { name: 'Firmware rollout evidence' })
    await waitFor(() => expect(within(drawer).getByRole('heading', { name: 'Active' })).toBeTruthy())
    rerender(<FirmwareView devices={[] as Device[]} revision={1} toast={toast} section="campaigns" onSection={vi.fn()} />)
    expect(await within(drawer).findByRole('heading', { name: 'Paused' })).toBeTruthy()
    expect(within(drawer).getByText('Device failed its boot check.')).toBeTruthy()
    expect(requests(fetchMock, (url) => url.pathname === '/api/v1/firmware/campaigns/campaign-active')).toHaveLength(2)
  })

  it('polls while the campaign is running', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const fetchMock = detailServer(['ACTIVE', 'ACTIVE', 'COMPLETED'])
    vi.stubGlobal('fetch', fetchMock)
    render(<FirmwareView devices={[] as Device[]} revision={0} toast={toast} section="campaigns" onSection={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Inspect deployments/ }))
    const drawer = await screen.findByRole('dialog', { name: 'Firmware rollout evidence' })
    await waitFor(() => expect(within(drawer).getByRole('heading', { name: 'Active' })).toBeTruthy())
    vi.advanceTimersByTime(5_000)
    await waitFor(() => expect(requests(fetchMock, (url) => url.pathname === '/api/v1/firmware/campaigns/campaign-active')).toHaveLength(2))
    vi.advanceTimersByTime(5_000)
    expect(await within(drawer).findByRole('heading', { name: 'Completed' })).toBeTruthy()
    // A finished campaign is no longer polled.
    vi.advanceTimersByTime(15_000)
    expect(requests(fetchMock, (url) => url.pathname === '/api/v1/firmware/campaigns/campaign-active')).toHaveLength(3)
  })
})

describe('firmware lists and counts', () => {
  it('keeps older campaigns loaded through a live refresh', async () => {
    const all = Array.from({ length: 60 }, (_, index) => campaign({ campaign_id: `c-${index}`, zone_id: `ZONE-${index}`, zone_name: `Zone ${index}`, status: 'COMPLETED' }))
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/v1/firmware/releases') return releases()
      if (url.pathname === '/api/v1/firmware/campaigns') {
        const start = Number(url.searchParams.get('cursor') || 0)
        const end = Math.min(all.length, start + Number(url.searchParams.get('limit')))
        return response({ enabled: true, hil_enabled: true, rows: all.slice(start, end), next_cursor: end < all.length ? end : null, filtered_total: all.length, totals: campaignTotals })
      }
      return response({ detail: `Unexpected ${url.pathname}` }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)
    const { rerender } = render(<FirmwareView devices={[] as Device[]} revision={0} toast={toast} section="campaigns" onSection={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Load older campaigns' }))
    expect(await screen.findByText(/48 of 60 matching campaigns/)).toBeTruthy()
    rerender(<FirmwareView devices={[] as Device[]} revision={1} toast={toast} section="campaigns" onSection={vi.fn()} />)
    await waitFor(() => expect(requests(fetchMock, (url) => url.pathname === '/api/v1/firmware/campaigns').at(-1)?.searchParams.get('limit')).toBe('48'))
    expect(await screen.findByText(/48 of 60 matching campaigns/)).toBeTruthy()
  })

  it('lets Load older campaigns finish when a live refresh arrives, then refreshes the whole window', async () => {
    const all = Array.from({ length: 60 }, (_, index) => campaign({ campaign_id: `c-${index}`, zone_id: `ZONE-${index}`, zone_name: `Zone ${index}`, status: 'COMPLETED' }))
    let releasePage = () => {}
    const pageGate = new Promise<void>((resolve) => { releasePage = resolve })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/v1/firmware/releases') return releases()
      if (url.pathname === '/api/v1/firmware/campaigns') {
        if (url.searchParams.get('cursor')) await pageGate
        const start = Number(url.searchParams.get('cursor') || 0)
        const end = Math.min(all.length, start + Number(url.searchParams.get('limit')))
        return response({ enabled: true, hil_enabled: true, rows: all.slice(start, end), next_cursor: end < all.length ? end : null, filtered_total: all.length, totals: campaignTotals })
      }
      return response({ detail: `Unexpected ${url.pathname}` }, 404)
    })
    vi.stubGlobal('fetch', fetchMock)
    const campaignCalls = () => requests(fetchMock, (url) => url.pathname === '/api/v1/firmware/campaigns')
    const { rerender } = render(<FirmwareView devices={[] as Device[]} revision={0} toast={toast} section="campaigns" onSection={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Load older campaigns' }))
    await waitFor(() => expect(campaignCalls().at(-1)?.searchParams.get('cursor')).toBe('24'))
    const before = campaignCalls().length
    rerender(<FirmwareView devices={[] as Device[]} revision={1} toast={toast} section="campaigns" onSection={vi.fn()} />)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(campaignCalls().length).toBe(before)
    releasePage()
    expect(await screen.findByText(/48 of 60 matching campaigns/)).toBeTruthy()
    await waitFor(() => expect(campaignCalls().length).toBe(before + 1))
    expect(campaignCalls().at(-1)?.searchParams.get('limit')).toBe('48')
    expect(await screen.findByText(/48 of 60 matching campaigns/)).toBeTruthy()
  })

  it('counts OTA readiness over the live fleet only', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/v1/firmware/releases') return releases()
      return response({ enabled: true, hil_enabled: true, rows: [], next_cursor: null, filtered_total: 0, totals: { campaigns: { all: 0 }, deployments: { all: 0 }, archived_campaigns: 0 } })
    }))
    const devices = [
      { connector_id: 'live', zone_id: 'Z1', display_name: 'Live', ota_state: 'OTA_READY' },
      { connector_id: 'spare', zone_id: 'Z2', display_name: 'Spare', ota_state: 'OTA_BLOCKED', is_spare: true },
      { connector_id: 'gone', zone_id: 'Z3', display_name: 'Gone', ota_state: null, removed_at: '2026-11-27T10:00:00Z' },
    ] as unknown as Device[]
    render(<FirmwareView devices={devices} revision={0} toast={toast} section="overview" onSection={vi.fn()} />)
    expect(await screen.findByText('1/1')).toBeTruthy()
  })
})
