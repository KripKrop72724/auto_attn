import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device, FirmwareCampaign, FirmwareRelease, FirmwareSection } from '../types'
import { FirmwareView } from './Firmware'

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const campaign = (changes: Partial<FirmwareCampaign> = {}): FirmwareCampaign => ({
  campaign_id: 'campaign-one', release_id: 'zone-lite-2.8.2', release_state: 'AVAILABLE', zone_id: 'ZONE-ONE', zone_name: 'Zone One',
  version: '2.8.2', status: 'ACTIVE', eligible: 1, legacy_skipped: 0, counts: { PENDING: 1 }, pause_reason: null,
  actor: 'operator', reason: 'One-click firmware update', deployments: [], waiting: null,
  created_at: '2026-12-20T08:00:00Z', updated_at: '2026-12-20T08:00:00Z', archived_at: null, archived_by: null,
  ...changes,
})
const revoked: FirmwareRelease = {
  release_id: 'zone-lite-2.8.0', version: '2.8.0', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64),
  application_sha256: 'c'.repeat(64), image_size: 1_572_864, state: 'REVOKED', partition_layout: 'zone-lite-ota-v1',
  signing_key_id: 'production-key', published_at: '2026-10-28T08:00:00Z', revoked_at: null, revoked_by: null, hil_target_mac: null, current: false,
}
const releaseList = (rows: FirmwareRelease[] = []) =>
  response({ enabled: true, hil_enabled: true, rows, next_cursor: null, filtered_total: rows.length, totals: { all: 3, available: 0, hil_only: 0, revoked: 1, hidden: 2 } })
const campaignList = (rows: FirmwareCampaign[], changes: Record<string, unknown> = {}, archived = 0) =>
  response({ enabled: true, hil_enabled: true, rows, next_cursor: null, filtered_total: rows.length,
    totals: { campaigns: { all: rows.length }, deployments: { all: rows.length }, archived_campaigns: archived }, ...changes })

type Answer = (url: URL) => Response | Promise<Response>
const server = (answers: { releases?: Answer; campaigns?: Answer; pause?: Answer }) => {
  const mock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/v1/firmware/releases') return (answers.releases || (() => releaseList()))(url)
    if (url.pathname === '/api/v1/firmware/campaigns') return (answers.campaigns || (() => campaignList([])))(url)
    if (answers.pause && url.pathname === '/api/v1/firmware/campaigns/campaign-one/pause') return answers.pause(url)
    return response({ detail: `Unexpected ${url.pathname}` }, 404)
  })
  vi.stubGlobal('fetch', mock)
  return () => mock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost'))
}
const held = () => {
  let open = () => {}
  const gate = new Promise<void>((resolve) => { open = resolve })
  return { gate, open }
}
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const show = (section: FirmwareSection) =>
  render(<FirmwareView devices={[] as Device[]} revision={0} toast={toast} section={section} onSection={vi.fn()} />)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('the campaign list', () => {
  it('dims the old cards and stops "Load older" while a new filter loads', async () => {
    const wait = held()
    server({
      campaigns: async (url) => {
        if (url.searchParams.get('status')) { await wait.gate; return campaignList([campaign({ zone_name: 'Paused Zone', status: 'PAUSED' })]) }
        return campaignList([campaign()], { next_cursor: 24, filtered_total: 50 })
      },
    })
    const { container } = show('campaigns')
    expect(await screen.findByText('50 matching')).toBeTruthy()
    const list = container.querySelector('.firmware-campaign-list') as HTMLElement
    const older = screen.getByRole('button', { name: 'Load older campaigns' }) as HTMLButtonElement
    expect(older.disabled).toBe(false)
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'PAUSED' } })
    expect(await screen.findByText('Loading…')).toBeTruthy()
    expect(list.classList.contains('is-loading')).toBe(true)
    expect(older.disabled).toBe(true)
    expect(screen.getByText('Zone One')).toBeTruthy()
    wait.open()
    expect(await screen.findByText('Paused Zone')).toBeTruthy()
    expect(screen.getByText('1 matching')).toBeTruthy()
    expect(list.classList.contains('is-loading')).toBe(false)
  })

  it('reads the filter that is chosen when a late answer to a button arrives, not the one before', async () => {
    const wait = held()
    const calls = server({
      campaigns: () => campaignList([campaign()]),
      pause: async () => { await wait.gate; return response({ status: 'PAUSED' }) },
    })
    show('campaigns')
    fireEvent.click(await screen.findByRole('button', { name: /^Pause/ }))
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'PAUSED' } })
    const asked = () => calls().filter((url) => url.pathname === '/api/v1/firmware/campaigns' && url.searchParams.get('view')).map((url) => url.searchParams.get('status'))
    await waitFor(() => expect(asked().at(-1)).toBe('PAUSED'))
    const before = asked().length
    wait.open()
    await waitFor(() => expect(asked().length).toBeGreaterThan(before))
    expect(asked().slice(before)).toEqual(['PAUSED'])
  })

  it('says Not loaded after a failed first load, and shows the grey bars while it tries again', async () => {
    const wait = held()
    let broken = true
    server({ campaigns: async () => { if (broken) return response({ detail: 'ADD is busy.' }, 503); await wait.gate; return campaignList([]) } })
    const { container } = show('campaigns')
    expect(await screen.findByText('Not loaded')).toBeTruthy()
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.queryByText('No firmware campaigns have been started.')).toBeNull()
    broken = false
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(container.querySelector('.firmware-skeleton')).toBeTruthy())
    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(screen.queryByText('No firmware campaigns have been started.')).toBeNull()
    wait.open()
    expect(await screen.findByText('No firmware campaigns have been started.')).toBeTruthy()
  })

  it('says when everything is archived, and how to clear a filter that finds nothing', async () => {
    server({ campaigns: () => campaignList([], {}, 3) })
    show('campaigns')
    expect(await screen.findByText('All campaigns are archived. Tick Show archived to see them.')).toBeTruthy()
    expect(screen.queryByText('No firmware campaigns have been started.')).toBeNull()
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'PAUSED' } })
    expect(await screen.findByText('No campaigns match these filters.')).toBeTruthy()
    expect(await screen.findByText('Clear the filters or search for something else.')).toBeTruthy()
  })

  it('tells the real order of the list and what Archive all cancelled hides', async () => {
    server({})
    show('campaigns')
    expect(await screen.findByText(/^Sequential rollouts, newest first\./)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Archive all cancelled' }).title)
      .toBe('Hides every cancelled and completed campaign. Tick Show archived to see them again.')
  })
})

describe('the release list', () => {
  it('says Not loaded after a failed first load instead of "no releases"', async () => {
    server({ releases: () => response({ detail: 'ADD is busy.' }, 503) })
    show('releases')
    expect(await screen.findByText('Not loaded')).toBeTruthy()
    expect(screen.queryByText(/No signed firmware releases are published|No current signed releases/)).toBeNull()
  })

  it('finds revoked releases without the tick for older ones', async () => {
    const calls = server({ releases: (url) => releaseList(url.searchParams.get('state') === 'REVOKED' && !url.searchParams.get('scope') ? [revoked] : []) })
    show('releases')
    expect(await screen.findByText('2 older releases hidden')).toBeTruthy()
    const last = () => calls().filter((url) => url.pathname.endsWith('/releases') && url.searchParams.get('limit') !== '200').at(-1)
    fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'REVOKED' } })
    expect(await screen.findByRole('heading', { name: 'ZKT Zone Lite 2.8.0' })).toBeTruthy()
    expect(last()?.searchParams.has('scope')).toBe(false)
    expect(screen.queryByText('2 older releases hidden')).toBeNull()
    fireEvent.change(screen.getByLabelText('Channel'), { target: { value: '' } })
    await waitFor(() => expect(last()?.searchParams.get('scope')).toBe('current'))
  })

  it('points to the hidden older releases when a search finds nothing', async () => {
    server({})
    show('releases')
    await screen.findByText('2 older releases hidden')
    fireEvent.change(screen.getByLabelText('Channel'), { target: { value: 'AVAILABLE' } })
    expect(await screen.findByText('Older releases are hidden. Tick Show older releases to search them too.')).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show older releases' }))
    expect(await screen.findByText('Clear the filters or search for something else.')).toBeTruthy()
  })
})
