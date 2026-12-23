import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Device, FirmwareBulkZoneResult, FirmwareCampaign, FirmwareDeployment, FirmwareRelease } from '../types'
import { FirmwareView } from './Firmware'

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const later = <T,>() => {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const campaign = (changes: Partial<FirmwareCampaign> = {}): FirmwareCampaign => ({
  campaign_id: 'campaign-one', release_id: 'zkt-new', release_state: 'AVAILABLE', zone_id: 'ZONE-A', zone_name: 'Zone A',
  version: '2.8.2', status: 'PAUSED', eligible: 1, legacy_skipped: 0, counts: { FAILED: 1 }, pause_reason: null,
  actor: 'admin', reason: 'One-click firmware update', deployments: [], waiting: null,
  created_at: '2026-10-23T08:00:00Z', updated_at: '2026-10-23T08:00:00Z', archived_at: null, archived_by: null,
  ...changes,
})

const attempt = (changes: Partial<FirmwareDeployment> = {}) => ({
  deployment_id: 'try-1', connector_id: 'connector-a', display_name: 'Device A', hardware_id: '02:00:00:00:00:01',
  zone_id: 'ZONE-A', status: 'ROLLED_BACK', previous_version: '2.8.1', target_version: '2.8.2', bytes_written: 0,
  attempt_count: 1, error_code: null, error_message: null, offered_at: null, completed_at: null,
  updated_at: '2026-10-23T08:00:00Z', transport_diagnostics: null, rollback_diagnosis: null,
  retry: { available: true, refusal: null, interrupted_boots: 1, limit: 2, pending_deployments: 0 }, events: [],
  ...changes,
}) as unknown as FirmwareDeployment

const release = (changes: Partial<FirmwareRelease> = {}): FirmwareRelease => ({
  release_id: 'zkt-new', version: '2.8.2', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64),
  application_sha256: 'c'.repeat(64), image_size: 1_572_864, state: 'AVAILABLE', partition_layout: 'zone-lite-ota-v1',
  signing_key_id: 'production-key', published_at: '2026-10-28T08:00:00Z', revoked_at: null, revoked_by: null,
  hil_target_mac: null, current: true,
  ...changes,
})
const testBuild = release({ release_id: 'zkt-test', version: '2.9.0', state: 'HIL_ONLY', image_sha256: 'd'.repeat(64) })
const newest = release()
const older = release({ release_id: 'zkt-old', version: '2.8.1', image_sha256: 'e'.repeat(64) })

const devices = ['A', 'B', 'C'].map((letter) => ({
  connector_id: `connector-${letter}`, zone_id: `ZONE-${letter}`, zone_name: `Zone ${letter}`, display_name: `Device ${letter}`,
  firmware_family: 'zkt', ota_state: 'OTA_READY', connected: true,
})) as unknown as Device[]

const result = (zone: string, changes: Partial<FirmwareBulkZoneResult> = {}): FirmwareBulkZoneResult => ({
  zone_id: `ZONE-${zone}`, outcome: 'CREATED', campaign_id: `campaign-${zone}`, status: 'ACTIVE', message: null,
  stability_warnings: [], eligible: 1, fleet_hold: null, closed: [],
  ...changes,
})

type Answer = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined
let releaseRows: FirmwareRelease[] = []
let campaignRows: FirmwareCampaign[] = []

// The lists answer from the rows above; a test answers everything else itself.
const server = (answer: Answer = () => undefined) => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const own = await answer(url, init)
    if (own) return own
    if (url.pathname === '/api/v1/firmware/releases') {
      return response({ enabled: true, hil_enabled: true, rows: releaseRows, next_cursor: null,
        filtered_total: releaseRows.length, totals: { all: releaseRows.length, available: 1, hil_only: 0, revoked: 0 } })
    }
    if (url.pathname === '/api/v1/firmware/campaigns') {
      return response({ enabled: true, hil_enabled: true, rows: campaignRows, next_cursor: null,
        filtered_total: campaignRows.length, totals: { campaigns: { all: campaignRows.length }, deployments: { all: 0 }, archived_campaigns: 0 } })
    }
    return response({ detail: `Unexpected ${url.pathname}` }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const calls = (fetchMock: ReturnType<typeof server>, path: string) =>
  fetchMock.mock.calls.filter(([input]) => new URL(String(input), 'http://localhost').pathname === path)

const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const page = (section: 'campaigns' | 'releases', revision = 0) => (
  <FirmwareView devices={devices} revision={revision} toast={toast} section={section} onSection={vi.fn()} />
)

beforeEach(() => {
  releaseRows = [testBuild, newest, older]
  campaignRows = [campaign()]
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

const DETAIL = '/api/v1/firmware/campaigns/campaign-one'
const inspect = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /Inspect deployments/ }))
  return screen.findByRole('dialog', { name: 'Firmware rollout evidence' })
}

describe('the window of one update', () => {
  it('waits for a slow first answer instead of asking again and again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const first = later<Response>()
    const signals: Array<AbortSignal | null | undefined> = []
    const fetchMock = server((url, init) => {
      if (url.pathname !== DETAIL) return undefined
      signals.push(init?.signal)
      return first.promise
    })
    const { rerender } = render(page('campaigns'))
    const drawer = await inspect()
    vi.advanceTimersByTime(12_000)
    rerender(page('campaigns', 1))
    vi.advanceTimersByTime(5_000)
    expect(calls(fetchMock, DETAIL)).toHaveLength(1)
    expect(signals[0]?.aborted).toBe(false)
    first.resolve(response(campaign({ deployments: [attempt()] })))
    expect(await within(drawer).findByText('Device A')).toBeTruthy()
    // Once answered, the refreshes go on.
    await new Promise((resolve) => setTimeout(resolve, 0))
    vi.advanceTimersByTime(5_000)
    await waitFor(() => expect(calls(fetchMock, DETAIL)).toHaveLength(2))
  })

  it('shows only the error and the true numbers when the details cannot load', async () => {
    server((url) => (url.pathname === DETAIL ? response({ detail: 'Bad gateway' }, 502) : undefined))
    render(page('campaigns'))
    const drawer = await inspect()
    expect(await within(drawer).findByText('Campaign evidence is temporarily unavailable')).toBeTruthy()
    expect(within(drawer).getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(within(drawer).getByText('Failed', { exact: true })).toBeTruthy()
    expect(within(drawer).queryByText(/0 devices/i)).toBeNull()
    expect(within(drawer).queryByText('No deployment detail has been recorded yet.')).toBeNull()
  })

  it('still says so when an update really has no devices', async () => {
    server((url) => (url.pathname === DETAIL ? response(campaign()) : undefined))
    render(page('campaigns'))
    const drawer = await inspect()
    expect(await within(drawer).findByText('No deployment detail has been recorded yet.')).toBeTruthy()
    expect(within(drawer).getByText('0 devices')).toBeTruthy()
  })

  it('counts a device once, however often it was tried', async () => {
    let tries = [attempt(), attempt({ deployment_id: 'try-2' })]
    server((url) => (url.pathname === DETAIL ? response(campaign({ deployments: tries })) : undefined))
    const { unmount } = render(page('campaigns'))
    expect(await within(await inspect()).findByText('1 device · 2 attempts')).toBeTruthy()
    unmount()
    tries = [attempt(), attempt({ deployment_id: 'try-2', connector_id: 'connector-b' })]
    render(page('campaigns'))
    expect(await within(await inspect()).findByText('2 devices')).toBeTruthy()
  })

  it('stays as it is after a retry: the open row stays open and the new try appears', async () => {
    const refreshed = later<Response>()
    let retried = false
    server((url, init) => {
      if (url.pathname === `${DETAIL}/retry-target`) {
        if (init?.method === 'POST') {
          retried = true
          return response({ campaign_id: 'campaign-one', status: 'ACTIVE', deployment_id: 'try-2', stability_warnings_overridden: [] })
        }
        return response({ campaign_id: 'campaign-one', deployment_id: 'try-1', target_version: '2.8.2', available: true, refusal: null,
          interrupted_boots: 1, limit: 2, pending_deployments: 0, stability_warnings: [], stability_warnings_digest: null, esp_state: null })
      }
      if (url.pathname !== DETAIL) return undefined
      return retried ? refreshed.promise : response(campaign({ deployments: [attempt()] }))
    })
    render(page('campaigns'))
    const drawer = await inspect()
    const row = (await within(drawer).findByText('Device A')).closest('details') as HTMLDetailsElement
    row.open = true
    fireEvent.click(within(row).getByRole('button', { name: /Retry same target/ }))
    const retry = await screen.findByRole('dialog', { name: 'Retry same target' })
    const send = within(retry).getByRole('button', { name: 'Retry same target' }) as HTMLButtonElement
    await waitFor(() => expect(send.disabled).toBe(false))
    fireEvent.click(send)
    await waitFor(() => expect(toast.notice).toHaveBeenCalled())
    // The retry is queued: its window does not stay locked while the details load again.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Retry same target' })).toBeNull())
    expect(drawer.querySelector('.firmware-skeleton')).toBeNull()
    expect(row.isConnected).toBe(true)
    refreshed.resolve(response(campaign({ status: 'ACTIVE', deployments: [attempt(), attempt({ deployment_id: 'try-2', status: 'PENDING' })] })))
    expect(await within(drawer).findByText('1 device · 2 attempts')).toBeTruthy()
    expect(row.isConnected).toBe(true)
    expect(row.open).toBe(true)
  })
})

describe('stopping updates', () => {
  it('says which devices go on after Cancel', async () => {
    campaignRows = [campaign({ status: 'ACTIVE', counts: { READY_TO_BOOT: 1, PENDING: 2 } })]
    server((url) => (url.pathname === `${DETAIL}/cancel` ? response({}) : undefined))
    render(page('campaigns'))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel campaign for Zone A' }))
    await waitFor(() =>
      expect(toast.notice).toHaveBeenCalledWith('Zone A: campaign cancelled. 1 device already installing will go on.'))
  })

  it('says beside the button that Clear firmware history stops open updates', async () => {
    server()
    render(page('campaigns'))
    const words = await screen.findByText('Clear firmware history also stops open updates.')
    expect(words.closest('.panel-header')?.querySelector('.destructive-outline')?.textContent).toContain('Clear firmware history')
  })
})

describe('the Update firmware window', () => {
  const BULK = '/api/v1/firmware/campaigns/bulk'
  const open = async () => {
    const button = (await screen.findByRole('button', { name: 'Update firmware' })) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    return screen.findByRole('dialog', { name: 'Update firmware' })
  }
  const list = () => within(screen.getByRole('dialog')).getByLabelText('Release') as HTMLSelectElement
  const tick = (zone: string) => screen.getByRole('checkbox', { name: new RegExp(`ZONE-${zone}`) }) as HTMLInputElement
  const answer = async (results: FirmwareBulkZoneResult[]) => {
    releaseRows = [newest, older]
    server((url) => (url.pathname === BULK ? response({ release_id: 'zkt-new', results, created: 0 }) : undefined))
    render(page('campaigns'))
    await open()
    results.forEach((row) => fireEvent.click(tick(row.zone_id.slice(-1))))
    fireEvent.click(screen.getByRole('button', { name: /^Update \d+ zones?$/ }))
    return screen.findByRole('list', { name: 'Update results' })
  }

  it('opens on the newest normal version and keeps the test version in the list', async () => {
    server()
    render(page('campaigns'))
    await open()
    expect(list().value).toBe('zkt-new')
    expect(Array.from(list().options).map((option) => option.value)).toEqual(['zkt-test', 'zkt-new', 'zkt-old'])
  })

  it('opens on a test version when there is no other', async () => {
    releaseRows = [testBuild]
    server()
    render(page('campaigns'))
    await open()
    expect(list().value).toBe('zkt-test')
  })

  it('never changes the chosen version by itself', async () => {
    releaseRows = [newest, older]
    server()
    const { rerender } = render(page('campaigns'))
    await open()
    fireEvent.click(tick('A'))
    // A newer version is published: the choice and the tick stay.
    releaseRows = [release({ release_id: 'zkt-newer', version: '2.8.3' }), testBuild, newest, older]
    rerender(page('campaigns', 1))
    await waitFor(() => expect(list().options).toHaveLength(4))
    expect(list().value).toBe('zkt-new')
    expect(tick('A').checked).toBe(true)
    // The chosen version is withdrawn: nothing else is chosen instead.
    releaseRows = [testBuild, { ...newest, state: 'REVOKED' }, older]
    rerender(page('campaigns', 2))
    expect(await screen.findByText('The release you chose is no longer offered. Choose another one.')).toBeTruthy()
    expect(list().value).toBe('')
    expect(screen.getByText('0 of 0 selected')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Update 0 zones' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(list(), { target: { value: 'zkt-old' } })
    expect(screen.getByText('0 of 3 selected')).toBeTruthy()
    expect(screen.queryByRole('option', { name: 'Choose a release' })).toBeNull()
  })

  it('stays open and locked while ADD is sending, then shows the refusal', async () => {
    releaseRows = [newest, older]
    const sent = later<Response>()
    const fetchMock = server((url) => (url.pathname === BULK ? sent.promise : undefined))
    render(page('campaigns'))
    const dialog = await open()
    fireEvent.click(tick('A'))
    fireEvent.click(screen.getByRole('button', { name: 'Update 1 zone' }))
    expect(await screen.findByRole('button', { name: 'Updating…' })).toBeTruthy()
    const locked = () => [list(), tick('A'), tick('B'), screen.getByRole('button', { name: /Select all eligible/ }),
      screen.getByRole('button', { name: 'Close' })].map((control) => (control as HTMLButtonElement).disabled)
    expect(locked()).toEqual([true, true, true, true, true])
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    fireEvent.mouseDown(dialog.parentElement as HTMLElement)
    expect(dialog.isConnected).toBe(true)
    sent.resolve(response({ detail: 'Firmware updates are switched off.' }, 409))
    expect(await screen.findByText('Firmware updates are switched off.')).toBeTruthy()
    expect(locked()).toEqual([false, false, false, false, false])
    expect(tick('A').checked).toBe(true)
    expect(calls(fetchMock, BULK)).toHaveLength(1)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(dialog.isConnected).toBe(false)
  })

  it('brings the results into view and takes the tick from the zones that started', async () => {
    const scrolled = vi.fn()
    Element.prototype.scrollIntoView = function (this: Element, options?: unknown) {
      scrolled(this.getAttribute('aria-label'), options)
    }
    await answer([result('A'), result('B', { outcome: 'BUSY', campaign_id: null, status: null, message: 'Busy.' })])
    await waitFor(() => expect(scrolled).toHaveBeenCalledWith('Update results', { block: 'start' }))
    await waitFor(() => expect(toast.notice).toHaveBeenCalledWith('ZKT Zone Lite 2.8.2: 1 of 2 zones started.'))
    await waitFor(() => expect(tick('A').checked).toBe(false))
    expect(tick('B').checked).toBe(true)
    expect(screen.getByRole('button', { name: 'Update 1 zone' })).toBeTruthy()
  })

  it('reports it as a failure when no zone started', async () => {
    await answer([result('A', { outcome: 'BUSY', message: 'Busy.' }), result('B', { outcome: 'BLOCKED', message: 'Refused.' })])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('ZKT Zone Lite 2.8.2: 0 of 2 zones started.'))
    expect(toast.notice).not.toHaveBeenCalled()
  })

  it('says honestly how the earlier update of a zone ended', async () => {
    const results = await answer([
      result('A', { closed: [{ campaign_id: 'old-a', status: 'COMPLETED' }] }),
      result('B', { closed: [{ campaign_id: 'old-b', status: 'CANCELLED' }] }),
      result('C', { closed: [{ campaign_id: 'old-c', status: 'CANCELLED' }], fleet_hold: 'NATIONWIDE_TARGET_OFFLINE' }),
    ])
    expect(within(results).getByText('1 device queued; the finished campaign was closed.')).toBeTruthy()
    expect(within(results).getByText('1 device queued; the earlier campaign did not fully succeed and was cancelled.')).toBeTruthy()
    expect(within(results).getByText(
      'Created; waiting for the device to come online; the earlier campaign did not fully succeed and was cancelled.')).toBeTruthy()
  })
})

describe('the Revoke window', () => {
  const REVOKE = '/api/v1/firmware/releases/zkt-new/revoke'
  const open = async (version: string) => {
    const card = (await screen.findByRole('heading', { name: `ZKT Zone Lite ${version}` })).closest('article') as HTMLElement
    fireEvent.click(within(card).getByRole('button', { name: /Revoke release/ }))
    return screen.findByRole('dialog', { name: `Revoke ZKT Zone Lite ${version}` })
  }
  const reason = () => screen.getByLabelText('Audited revocation reason') as HTMLTextAreaElement
  const password = () => screen.getByLabelText('Administrator password') as HTMLInputElement
  const fill = () => {
    fireEvent.change(reason(), { target: { value: 'Fails its boot check' } })
    fireEvent.change(password(), { target: { value: 'typed-in-test' } })
  }
  const send = () => screen.getByRole('button', { name: 'Revoke signed release' }) as HTMLButtonElement

  it('opens empty for every release and says that it is final', async () => {
    server()
    render(page('releases'))
    const dialog = await open('2.8.2')
    expect(within(dialog).getByRole('heading', { name: /This cannot be undone\.$/ })).toBeTruthy()
    fill()
    expect(send().disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Keep release available' }))
    expect(dialog.isConnected).toBe(false)
    await open('2.8.1')
    expect(reason().value).toBe('')
    expect(password().value).toBe('')
    expect(send().disabled).toBe(true)
  })

  it('is free for the next release while the lists still load after a revoke', async () => {
    let revoked = false
    server((url) => {
      if (url.pathname === REVOKE) {
        revoked = true
        return response({})
      }
      return revoked ? later<Response>().promise : undefined
    })
    render(page('releases'))
    const first = await open('2.8.2')
    fill()
    fireEvent.click(send())
    await waitFor(() => expect(first.isConnected).toBe(false))
    const next = await open('2.8.1')
    fill()
    expect(send().disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Keep release available' }))
    expect(next.isConnected).toBe(false)
  })

  it('cannot be closed while ADD is sending and empties only a wrong password', async () => {
    let sent = later<Response>()
    server((url) => (url.pathname === REVOKE ? sent.promise : undefined))
    render(page('releases'))
    const dialog = await open('2.8.2')
    fill()
    fireEvent.click(send())
    const keep = screen.getByRole('button', { name: 'Keep release available' }) as HTMLButtonElement
    expect(keep.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))
    expect(dialog.isConnected).toBe(true)
    sent.resolve(response({ detail: 'ADD is busy. Try again.' }, 503))
    expect(await screen.findByText('ADD is busy. Try again.')).toBeTruthy()
    expect(password().value).toBe('typed-in-test')
    expect(keep.disabled).toBe(false)

    sent = later<Response>()
    fireEvent.click(send())
    sent.resolve(response({ detail: 'Password confirmation failed.' }, 403))
    expect(await screen.findByText('Password confirmation failed.')).toBeTruthy()
    expect(password().value).toBe('')
    expect(reason().value).toBe('Fails its boot check')
  })
})
