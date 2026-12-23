import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
const release = (changes: Partial<FirmwareRelease> = {}): FirmwareRelease => ({
  release_id: 'zone-lite-2.8.2', version: '2.8.2', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64),
  application_sha256: 'c'.repeat(64), image_size: 1_572_864, state: 'AVAILABLE', partition_layout: 'zone-lite-ota-v1',
  signing_key_id: 'production-key', published_at: '2026-10-28T08:00:00Z', revoked_at: null, revoked_by: null, hil_target_mac: null,
  current: true, ...changes,
})
const hik = (changes: Partial<FirmwareRelease>) =>
  release({ release_id: `zone-lite-hikvision-${changes.version}`, firmware_family: 'hikvision', ...changes })
const device = (id: string, changes: Record<string, unknown> = {}) =>
  ({ connector_id: id, zone_id: `ZONE-${id}`, zone_name: `Zone ${id}`, display_name: id, state: 'ONLINE', ota_state: 'OTA_READY', ota_capable: true, firmware_family: 'zkt', ...changes }) as unknown as Device

type Totals = { campaigns: Record<string, number>; deployments: Record<string, number>; archived_campaigns?: number }
const releaseList = (rows: FirmwareRelease[]) =>
  response({ enabled: true, hil_enabled: true, rows, next_cursor: null, filtered_total: rows.length, totals: { all: rows.length, available: 0, hil_only: 0, revoked: 0 } })
const campaignList = (rows: FirmwareCampaign[], totals: Totals = { campaigns: { all: rows.length }, deployments: { all: rows.length } }) =>
  response({ enabled: true, hil_enabled: true, rows, next_cursor: null, filtered_total: rows.length, totals })

const server = (answers: {
  releases?: (url: URL) => Response | Promise<Response>
  campaigns?: (url: URL) => Response | Promise<Response>
}) => {
  const mock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/v1/firmware/releases') return (answers.releases || (() => releaseList([release()])))(url)
    if (url.pathname === '/api/v1/firmware/campaigns') return (answers.campaigns || (() => campaignList([])))(url)
    return response({ detail: `Unexpected ${url.pathname}` }, 404)
  })
  vi.stubGlobal('fetch', mock)
  const campaignCalls = () =>
    mock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost')).filter((url) => url.pathname === '/api/v1/firmware/campaigns')
  return { mock, campaignCalls }
}
const held = () => {
  let open = () => {}
  const gate = new Promise<void>((resolve) => { open = resolve })
  return { gate, open }
}

const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const page = (section: FirmwareSection, devices: Device[] = [], devicesLoaded = true) => (
  <FirmwareView devices={devices} devicesLoaded={devicesLoaded} revision={0} toast={toast} section={section} onSection={vi.fn()} />
)
const tile = (label: string) => screen.getAllByText(label).map((node) => node.closest('article')).find(Boolean) as HTMLElement
const quiet = 'No active firmware rollout requires attention.'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('Overview before and without an answer', () => {
  it('shows dashes and Loading, never Disabled, None or zeros, while the lists are on their way', async () => {
    const wait = held()
    server({
      releases: async () => { await wait.gate; return releaseList([release()]) },
      campaigns: async () => { await wait.gate; return campaignList([], { campaigns: { all: 3, paused: 1 }, deployments: { all: 3, pending: 2 } }) },
    })
    const view = render(page('overview', [], false))
    await new Promise((resolve) => setTimeout(resolve, 300))
    for (const text of ['Disabled', 'None', '0/0', quiet, 'No candidate', 'No production release available']) expect(screen.queryByText(text)).toBeNull()
    expect(screen.queryByText(/campaign creation is blocked/)).toBeNull()
    for (const label of ['Production release', 'OTA-ready fleet', 'Active deployments', 'Needs attention']) expect(tile(label).textContent).toContain('—')
    expect(tile('Active deployments').textContent).toContain('Loading…')
    expect(screen.getByRole('button', { name: 'Update firmware' }).title).toBe('Loading releases…')

    wait.open()
    view.rerender(page('overview', [device('a')]))
    await waitFor(() => expect(tile('Production release').textContent).toContain('v2.8.2'))
    expect(screen.getAllByText('Enabled')).toHaveLength(2)
    await waitFor(() => expect(tile('Active deployments').textContent).toContain('2'))
    expect(tile('Active deployments').textContent).toContain('Waiting, running or paused')
    expect(tile('Needs attention').textContent).toContain('1')
    expect(tile('OTA-ready fleet').textContent).toContain('1/1')
  })

  it('says that the campaigns could not be loaded and offers Retry', async () => {
    let broken = true
    server({ campaigns: () => (broken ? response({ detail: 'ADD is busy.' }, 503) : campaignList([])) })
    render(page('overview'))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('The latest firmware campaigns could not be loaded')
    expect(tile('Active deployments').textContent).toMatch(/—\s*Could not be loaded/)
    expect(tile('Needs attention').textContent).toContain('—')
    expect(screen.queryByText(quiet)).toBeNull()
    broken = false
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(quiet)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the error of the release catalog when the other list answers well', async () => {
    server({ releases: (url) => (url.searchParams.get('limit') === '200' ? response({ detail: 'ADD is busy.' }, 503) : releaseList([release()])) })
    render(page('overview'))
    expect(await screen.findByText(quiet)).toBeTruthy()
    expect(screen.getByRole('alert').textContent).toContain('The latest firmware releases could not be loaded')
    expect(tile('Production release').textContent).toMatch(/—\s*Could not be loaded/)
  })

  it('takes the catalog error away when Retry is pressed and shows that it is working', async () => {
    const wait = held()
    let hold = false
    server({ releases: async (url) => {
      if (url.searchParams.get('limit') !== '200') return releaseList([release()])
      if (hold) { await wait.gate; return releaseList([release()]) }
      return response({ detail: 'ADD is busy.' }, 503)
    } })
    render(page('overview'))
    const retry = within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' })
    await screen.findByText(quiet)
    hold = true
    fireEvent.click(retry)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Refreshing…' }).getAttribute('aria-disabled')).toBe('true')
    wait.open()
    expect(await screen.findByRole('button', { name: 'Refresh' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not let a late failure of an older catalog load replace a newer good answer', async () => {
    const wait = held()
    let catalogCalls = 0
    server({ releases: async (url) => {
      if (url.searchParams.get('limit') !== '200') return releaseList([release()])
      catalogCalls += 1
      if (catalogCalls === 1) { await wait.gate; return response({ detail: 'ADD is busy.' }, 503) }
      return releaseList([release()])
    } })
    render(page('overview'))
    await screen.findByText(quiet)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText('v2.8.2')).toBeTruthy()
    wait.open()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(tile('Production release').textContent).toContain('v2.8.2')
  })
})

describe('Overview works with every open campaign', () => {
  const totals = { campaigns: { all: 5, active: 1, completed: 4 }, deployments: { all: 5 } }

  it('asks for the open campaigns that the list does not hold', async () => {
    const { campaignCalls } = server({
      campaigns: (url) => {
        const status = url.searchParams.get('status')
        if (status === 'ACTIVE') return campaignList([campaign({ zone_name: 'Hidden Zone' })], totals)
        if (status === 'PAUSED') return campaignList([], totals)
        return campaignList([campaign({ campaign_id: 'done', status: 'COMPLETED', zone_name: 'Done Zone' })], totals)
      },
    })
    const view = render(page('campaigns'))
    await screen.findByText('Done Zone')
    expect(campaignCalls().every((url) => !url.searchParams.get('status'))).toBe(true)
    view.rerender(page('overview'))
    expect(await screen.findByText('Loading open campaigns…')).toBeTruthy()
    expect(await screen.findByText('Hidden Zone')).toBeTruthy()
    expect(screen.queryByText(quiet)).toBeNull()
  })

  it('says so when the open campaigns cannot be read', async () => {
    server({
      campaigns: (url) => (url.searchParams.get('status') ? response({ detail: 'ADD is busy.' }, 503) : campaignList([], totals)),
    })
    render(page('overview'))
    expect(await screen.findByText('Open campaigns could not be loaded. Press Refresh.')).toBeTruthy()
    expect(screen.queryByText(quiet)).toBeNull()
  })

  it('marks busy zones in the Update window while the Campaigns list is filtered', async () => {
    server({
      campaigns: (url) => {
        const status = url.searchParams.get('status')
        return campaignList(status === 'ACTIVE' ? [campaign({ zone_id: 'ZONE-a' })] : [], totals)
      },
    })
    render(page('campaigns', [device('a'), device('b')]))
    const update = screen.getByRole('button', { name: 'Update firmware' }) as HTMLButtonElement
    await waitFor(() => expect(update.disabled).toBe(false))
    fireEvent.click(update)
    const dialog = within(screen.getByRole('dialog'))
    expect(await dialog.findByText('ZONE-a · runs an unknown version · offline · Active campaign')).toBeTruthy()
    expect(dialog.getByText('ZONE-b · runs an unknown version · offline')).toBeTruthy()
  })

  it('says how many open campaigns there are when only four are shown', async () => {
    const rows = Array.from({ length: 5 }, (_, index) => campaign({ campaign_id: `c-${index}`, zone_name: `Row ${index}`, status: index ? 'ACTIVE' : 'PAUSED' }))
    server({ campaigns: () => campaignList(rows, { campaigns: { all: 5, active: 4, paused: 1 }, deployments: { all: 5 } }) })
    render(page('overview'))
    expect(await screen.findByText('Showing 4 of 5 active and paused campaigns, newest first.')).toBeTruthy()
    expect(screen.getAllByText(/^Row \d$/)).toHaveLength(4)
  })
})

describe('Overview numbers', () => {
  const show = async (devices: Device[], totals: Totals) => {
    server({ campaigns: () => campaignList([], totals) })
    render(page('overview', devices))
    await waitFor(() => expect(tile('Active deployments').textContent).toContain('Waiting, running or paused'))
  }
  const value = (label: string) => tile(label).querySelector('strong')?.textContent

  it('counts one stopped campaign once, although its device failed too', async () => {
    const totals = { campaigns: { all: 1, paused: 1 }, deployments: { all: 1, failed: 1 } }
    await show([device('a', { ota_state: 'OTA_BLOCKED' })], totals)
    expect(value('Needs attention')).toBe('1')
    // It can take a new update at once, so it is ready and not blocked.
    expect(value('OTA-ready fleet')).toBe('1/1')
    expect(screen.getByText(/0 blocked/)).toBeTruthy()
  })

  it('counts a board that really cannot be updated as blocked', async () => {
    const totals = { campaigns: { all: 1, paused: 1 }, deployments: { all: 1, failed: 1 } }
    await show([device('a', { ota_state: 'OTA_BLOCKED' }), device('b', { ota_state: 'OTA_BLOCKED', ota_capable: false })], totals)
    expect(value('Needs attention')).toBe('2')
    expect(value('OTA-ready fleet')).toBe('1/2')
    expect(screen.getByText(/1 blocked/)).toBeTruthy()
  })

  it('names backups and offline devices under the fleet number', async () => {
    await show([device('a'), device('a-DUP', { state: 'OFFLINE', redundancy: { role: 'BACKUP' } })], { campaigns: { all: 0 }, deployments: { all: 0 } })
    expect(value('OTA-ready fleet')).toBe('2/2')
    expect(tile('OTA-ready fleet').textContent).toContain('1 device · 1 backup · 1 offline')
  })
})

describe('Overview names both brands', () => {
  it('shows the ZKT and the HIK version', async () => {
    server({
      releases: () => releaseList([
        hik({ version: '3.2.0', state: 'HIL_ONLY' }), hik({ version: '3.1.7' }),
        release({ version: '2.9.0', release_id: 'zone-lite-2.9.0', state: 'HIL_ONLY' }), release(),
      ]),
    })
    render(page('overview'))
    expect(await screen.findByText('v2.8.2 · v3.1.7')).toBeTruthy()
    expect(tile('Production release').textContent).toMatch(/ZKT .+ · HIK .+/)
    expect(screen.getByRole('heading', { name: 'ZKT 2.8.2 · HIK 3.1.7' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'ZKT 2.9.0 · HIK 3.2.0' })).toBeTruthy()
  })

  it('keeps the full name when only one brand has a release', async () => {
    server({})
    render(page('overview'))
    expect(await screen.findByText('v2.8.2')).toBeTruthy()
    expect(tile('Production release').textContent).toContain('Published ')
    expect(screen.getByRole('heading', { name: 'ZKT Zone Lite 2.8.2' })).toBeTruthy()
  })

  it('says HIK or ZKT on the campaign rows, the cards and in the details window', async () => {
    const row = campaign({ release_id: 'zone-lite-hikvision-3.1.7', version: '3.1.7' })
    server({ campaigns: () => campaignList([row], { campaigns: { all: 1, active: 1 }, deployments: { all: 1 } }) })
    const view = render(page('overview'))
    fireEvent.click(await screen.findByRole('button', { name: /Zone One.*HIK Zone Lite 3\.1\.7/ }))
    expect(within(await screen.findByRole('dialog')).getByText('Zone One · HIK Zone Lite 3.1.7')).toBeTruthy()
    view.rerender(page('campaigns'))
    expect(screen.getByRole('heading', { name: 'HIK Zone Lite 3.1.7' })).toBeTruthy()
  })
})

describe('Refresh', () => {
  it('says that it is working and starts only once', async () => {
    const wait = held()
    let hold = false
    const { campaignCalls } = server({ campaigns: async () => { if (hold) await wait.gate; return campaignList([]) } })
    render(page('overview'))
    await screen.findByText(quiet)
    const before = campaignCalls().length
    hold = true
    const button = screen.getByRole('button', { name: 'Refresh' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(button.textContent).toContain('Refreshing…')
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(campaignCalls()).toHaveLength(before + 1)
    wait.open()
    await waitFor(() => expect(button.textContent).not.toContain('Refreshing…'))
    expect(button.getAttribute('aria-disabled')).toBeNull()
  })
})
