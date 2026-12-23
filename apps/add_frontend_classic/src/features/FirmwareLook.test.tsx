import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Device, FirmwareCampaign, FirmwareDeployment, FirmwareRelease, FirmwareSection } from '../types'
import { FirmwareView } from './Firmware'
import { RollbackEvidence } from './FirmwareRetry'

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const busy = () => response({ detail: 'ADD is busy.' }, 503)
const later = <T,>() => {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const campaign = (changes: Partial<FirmwareCampaign> = {}): FirmwareCampaign => ({
  campaign_id: 'campaign-one', release_id: 'zkt-new', release_state: 'HIL_ONLY', zone_id: 'ZONE-A', zone_name: 'Zone A',
  version: '2.8.2', status: 'ACTIVE', eligible: 1, legacy_skipped: 0, counts: { PENDING: 1 }, pause_reason: null,
  actor: 'admin', reason: 'One-click firmware update', deployments: [], waiting: null,
  created_at: '2026-10-23T08:00:00Z', updated_at: '2026-10-23T08:00:00Z', archived_at: null, archived_by: null,
  ...changes,
})
const attempt = {
  deployment_id: 'try-1', connector_id: 'connector-A', display_name: 'Device A', hardware_id: '02:00:00:00:00:01',
  zone_id: 'ZONE-A', status: 'ROLLED_BACK', previous_version: 'zone-lite-2.8.1', target_version: '2.8.2', bytes_written: 0,
  attempt_count: 1, error_code: null, error_message: null, offered_at: null, completed_at: null,
  updated_at: '2026-10-23T08:00:00Z', transport_diagnostics: null, rollback_diagnosis: null,
  retry: { available: true, refusal: null, interrupted_boots: 1, limit: 2, pending_deployments: 0 }, events: [],
} as unknown as FirmwareDeployment
const release = {
  release_id: 'zkt-new', version: '2.8.2', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64),
  application_sha256: 'c'.repeat(64), image_size: 1_572_864, state: 'AVAILABLE', partition_layout: 'zone-lite-ota-v1',
  signing_key_id: 'd'.repeat(64), published_at: '2026-10-28T08:00:00Z', revoked_at: null, revoked_by: null,
  hil_target_mac: null, current: true, devices_running: 3,
} as FirmwareRelease
const devices = [{
  connector_id: 'connector-A', zone_id: 'ZONE-A', zone_name: 'Zone A', display_name: 'Device A',
  firmware_family: 'zkt', ota_state: 'OTA_READY', connected: true,
}] as unknown as Device[]

let campaigns: FirmwareCampaign[]
type Answer = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined
let answer: Answer
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const page = (section: FirmwareSection, revision = 0) => (
  <FirmwareView devices={devices} revision={revision} toast={toast} section={section} onSection={vi.fn()} />
)

beforeEach(() => {
  campaigns = [campaign()]
  answer = () => undefined
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const own = await answer(url, init)
    if (own) return own
    if (url.pathname === '/api/v1/firmware/releases')
      return response({ enabled: true, hil_enabled: true, rows: [release], next_cursor: null, filtered_total: 1,
        totals: { all: 1, available: 1, hil_only: 0, revoked: 0 } })
    if (url.pathname === '/api/v1/firmware/campaigns')
      return response({ enabled: true, hil_enabled: true, rows: campaigns, next_cursor: null, filtered_total: campaigns.length,
        totals: { campaigns: { all: campaigns.length, active: campaigns.length }, deployments: { all: 1 }, archived_campaigns: 0 } })
    return response({ detail: `Unexpected ${url.pathname}` }, 404)
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('the red box of a list', () => {
  // The catalog behind both lists is asked with limit=200; only the list itself fails here.
  const lists: Array<[FirmwareSection, string, string]> = [
    ['campaigns', '/api/v1/firmware/campaigns', 'Zone A'],
    ['releases', '/api/v1/firmware/releases', 'ZKT Zone Lite 2.8.2'],
  ]
  it.each(lists)('stays still on %s while ADD tries again, and goes when the list loads', async (section, path, row) => {
    const isList = (url: URL) => url.pathname === path && url.searchParams.get('limit') !== '200'
    const { rerender } = render(page(section))
    expect((await screen.findAllByText(row)).length).toBeGreaterThan(0)

    answer = (url) => (isList(url) ? busy() : undefined)
    rerender(page(section, 1))
    const box = await screen.findByRole('alert')
    expect(box.textContent).toContain('ADD is busy.')

    const slow = later<undefined>()
    let asked = 0
    answer = (url) => { if (!isList(url)) return undefined; asked += 1; return slow.promise as unknown as undefined }
    rerender(page(section, 2))
    await waitFor(() => expect(asked).toBe(1))
    expect(screen.getByRole('alert')).toBe(box)
    slow.resolve(undefined)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })

  it.each<FirmwareSection>(['campaigns', 'releases', 'overview'])('goes away on %s as soon as a person presses Retry', async (section) => {
    answer = busy
    render(page(section))
    const retry = within(await screen.findByRole('alert')).getByRole('button', { name: 'Retry' })
    const slow = later<undefined>()
    answer = () => slow.promise as unknown as undefined
    await waitFor(() => expect(screen.queryByText('Refreshing…')).toBeNull())
    fireEvent.click(retry)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    slow.resolve(undefined)
  })
})

describe('words on the Firmware pages', () => {
  it('says what is loading in the window of one update', async () => {
    const detail = later<Response>()
    answer = (url) => (url.pathname.endsWith('/campaign-one') ? detail.promise : undefined)
    render(page('campaigns'))
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect deployments for Zone A' }))
    const line = await screen.findByText('Loading this campaign…')
    expect(line.closest('[role="status"]')).toBeTruthy()
    detail.resolve(response(campaign({ deployments: [attempt] })))
    await waitFor(() => expect(screen.queryByText('Loading this campaign…')).toBeNull())
    const drawer = within(screen.getByRole('dialog', { name: 'Firmware rollout evidence' }))
    expect(drawer.getByText('ZKT Zone Lite 2.8.2 · HIL only')).toBeTruthy()
    expect(drawer.getByText('Zone Lite 2.8.1 → 2.8.2')).toBeTruthy()
  })

  it('says deployment for one and deployments for more', async () => {
    const { unmount } = render(page('overview'))
    expect(await screen.findByText('deployment in progress')).toBeTruthy()
    unmount()
    campaigns = [campaign({ counts: { PENDING: 2 } })]
    render(page('overview'))
    expect(await screen.findByText('deployments in progress')).toBeTruthy()
  })

  it('says Starting… while the retry is on its way', async () => {
    campaigns = [campaign({ status: 'PAUSED', counts: { ROLLED_BACK: 1 }, deployments: [attempt] })]
    answer = (url, init) => {
      if (url.pathname.endsWith('/campaign-one')) return response(campaigns[0])
      if (!url.pathname.endsWith('/retry-target')) return undefined
      if (init?.method === 'POST') return new Promise<Response>(() => {})
      return response({ available: true, refusal: null, kind: 'TARGET_BOOT_INTERRUPTED', limit: 2, pending_deployments: 0,
        stability_warnings: [], stability_warnings_digest: null,
        esp_state: { connected: true, firmware_version: 'zone-lite-2.8.1', storage_reported: false, storage_durability: null,
          storage_io_faults: null, outbox_depth: null, last_heartbeat_at: null } })
    }
    render(page('campaigns'))
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect deployments for Zone A' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Retry same target', hidden: true }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Retry same target' }))
    expect(dialog.getByText('Device A · Zone Lite 2.8.1 → 2.8.2')).toBeTruthy()
    expect(await dialog.findByText('Online · Zone Lite 2.8.1')).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'Retry same target' }))
    expect(await dialog.findByRole('button', { name: 'Starting…' })).toBeTruthy()
  })

  it('writes the previous firmware the same way in the rollback evidence', () => {
    const target_boot = { estimated_lifetime_seconds: { min: 1, max: 9 }, last_progress_at: null, last_progress_state: null, last_progress_code: null,
      progress_reports: 0, failure_reports: [], logs_received: 0, telemetry_received: 0 }
    const resets = { resets: 3, boot_ids: 3, online_hours: 24, reset_rate_per_online_hour: 0.1, days: 7 }
    const { rerender } = render(<RollbackEvidence diagnosis={{ classification: 'UNCLASSIFIED', target_boot, previous_version: 'zone-lite-2.8.1', previous_firmware_resets: resets }} />)
    expect(screen.getByText('Resets on Zone Lite 2.8.1')).toBeTruthy()
    rerender(<RollbackEvidence diagnosis={{ classification: 'UNCLASSIFIED', target_boot, previous_firmware_resets: resets }} />)
    expect(screen.getByText('Resets on the previous firmware')).toBeTruthy()
  })

  it('keeps the number and manual-only together', async () => {
    render(page('overview'))
    await screen.findByText('deployment in progress')
    expect(screen.getByText('0 manual-only').tagName).toBe('SPAN')
  })
})

describe('buttons and boxes of the lists', () => {
  it('takes only as much search text as the server accepts', async () => {
    const { unmount } = render(page('releases'))
    expect((screen.getByLabelText('Search signed releases') as HTMLInputElement).maxLength).toBe(120)
    unmount()
    render(page('campaigns'))
    expect((screen.getByLabelText('Search firmware campaigns') as HTMLInputElement).maxLength).toBe(120)
  })

  it('names the place or the release on every button', async () => {
    campaigns = [campaign(), campaign({ campaign_id: 'campaign-two', zone_id: 'ZONE-B', zone_name: null, status: 'PAUSED' })]
    const { unmount } = render(page('campaigns'))
    expect((await screen.findByRole('button', { name: 'Pause campaign for Zone A' })).textContent).toContain('Pause')
    expect(screen.getByRole('button', { name: 'Resume campaign for ZONE-B' }).textContent).toContain('Resume')
    expect(screen.getByRole('button', { name: 'Inspect deployments for ZONE-B' })).toBeTruthy()
    unmount()
    render(page('releases'))
    expect((await screen.findByRole('button', { name: 'Revoke release ZKT Zone Lite 2.8.2' })).textContent).toContain('Revoke release')
  })

  it('shows the whole signing key and what the device number counts under the mouse', async () => {
    render(page('releases'))
    expect((await screen.findByText(release.signing_key_id)).title).toBe(release.signing_key_id)
    expect(screen.getByText('3 devices').title).toBe('Devices that report this firmware version, spare boards included')
  })

  it('draws a box, not a download arrow, on the archive buttons', async () => {
    campaigns = [campaign({ status: 'CANCELLED' })]
    answer = (url) => (url.pathname.endsWith('/campaign-one') ? response(campaigns[0]) : undefined)
    render(page('campaigns'))
    const icon = (name: string) => screen.getByRole('button', { name }).querySelector('svg')?.getAttribute('data-icon')
    await screen.findByRole('button', { name: 'Archive campaign for Zone A' })
    expect([icon('Archive campaign for Zone A'), icon('Archive all cancelled')]).toEqual(['archive', 'archive'])
    fireEvent.click(screen.getByRole('button', { name: 'Inspect deployments for Zone A' }))
    await screen.findByRole('button', { name: 'Archive campaign' })
    expect(icon('Archive campaign')).toBe('archive')
  })

  it('keeps the width of the red button while it clears', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(200)
    answer = (url) => (url.pathname.endsWith('/clear-history') ? new Promise<Response>(() => {}) : undefined)
    render(page('campaigns'))
    await screen.findByText('1 matching')
    fireEvent.click(screen.getByRole('button', { name: 'Clear firmware history' }))
    expect((await screen.findByRole('button', { name: 'Clearing…' })).style.minWidth).toBe('200px')
  })
})
