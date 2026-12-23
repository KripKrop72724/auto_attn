import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Device, FirmwareBulkZoneResult, FirmwareCampaign, FirmwareDeployment, FirmwareRelease, FirmwareSection } from '../types'
import { FirmwareView } from './Firmware'

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const later = <T,>() => {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
const NOTHING_LEFT =
  'Nothing is left to install here. To try again, press Update firmware and choose this zone, or Retry in Inspect deployments if it is offered.'

const campaign = (changes: Partial<FirmwareCampaign> = {}): FirmwareCampaign => ({
  campaign_id: 'campaign-a', release_id: 'zkt-new', release_state: 'AVAILABLE', zone_id: 'ZONE-A', zone_name: 'Zone A',
  version: '2.8.2', status: 'ACTIVE', eligible: 1, legacy_skipped: 0, counts: { PENDING: 1 }, pause_reason: null,
  actor: 'admin', reason: 'One-click firmware update', deployments: [], waiting: null,
  created_at: '2026-10-23T08:00:00Z', updated_at: '2026-10-23T08:00:00Z', archived_at: null, archived_by: null,
  ...changes,
})
const attempt = (changes: Partial<FirmwareDeployment> = {}) => ({
  deployment_id: 'try-1', connector_id: 'connector-A', display_name: 'Device A', hardware_id: '02:00:00:00:00:0a',
  zone_id: 'ZONE-A', status: 'FAILED', previous_version: '2.8.1', target_version: '2.8.2', bytes_written: 0,
  attempt_count: 1, error_code: 'BOOT_HEALTH_TIMEOUT', error_message: null, offered_at: null, completed_at: null,
  updated_at: '2026-10-23T08:00:00Z', transport_diagnostics: null, rollback_diagnosis: null, retry: null, events: [],
  ...changes,
}) as unknown as FirmwareDeployment
const release = (changes: Partial<FirmwareRelease> = {}): FirmwareRelease => ({
  release_id: 'zkt-new', version: '2.8.2', firmware_family: 'zkt', git_sha: 'a'.repeat(40), image_sha256: 'b'.repeat(64),
  application_sha256: 'c'.repeat(64), image_size: 1_572_864, state: 'AVAILABLE', partition_layout: 'zone-lite-ota-v1',
  signing_key_id: 'production-key', published_at: '2026-10-28T08:00:00Z', revoked_at: null, revoked_by: null,
  hil_target_mac: null, current: true, ...changes,
})
const device = (letter: string, changes: Partial<Device> = {}) => ({
  connector_id: `connector-${letter}`, zone_id: `ZONE-${letter}`, zone_name: `Zone ${letter}`, display_name: `Device ${letter}`,
  hardware_id: `02:00:00:00:00:0${letter.toLowerCase()}`, firmware_family: 'zkt', firmware_version: 'zone-lite-2.8.1',
  ota_state: 'OTA_READY', connected: true, ...changes,
}) as unknown as Device
const result = (zone: string, changes: Partial<FirmwareBulkZoneResult> = {}): FirmwareBulkZoneResult => ({
  zone_id: `ZONE-${zone}`, outcome: 'CREATED', campaign_id: `campaign-${zone}`, status: 'ACTIVE', message: null,
  stability_warnings: [], eligible: 1, fleet_hold: null, closed: [], ...changes,
})

type Answer = (path: string, init?: RequestInit) => Response | Promise<Response> | undefined
let campaigns: FirmwareCampaign[] = []
let releases: FirmwareRelease[] = []
let devices: Device[] = []
const LIST = '/api/v1/firmware/campaigns'
const BULK = `${LIST}/bulk`

const server = (answer: Answer = () => undefined) => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), 'http://localhost')
    const own = await answer(pathname, init)
    if (own) return own
    if (pathname === '/api/v1/firmware/releases')
      return response({ enabled: true, hil_enabled: true, rows: releases, next_cursor: null, filtered_total: releases.length, totals: { all: releases.length } })
    if (pathname === LIST)
      return response({ enabled: true, hil_enabled: true, rows: campaigns, next_cursor: null, filtered_total: campaigns.length,
        totals: { campaigns: { all: campaigns.length }, deployments: { all: 0 }, archived_campaigns: 0 } })
    return response({ detail: `Unexpected ${pathname}` }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const calls = (fetchMock: ReturnType<typeof server>, path: string) =>
  fetchMock.mock.calls.filter(([input]) => new URL(String(input), 'http://localhost').pathname === path)

const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const page = (section: FirmwareSection = 'campaigns', revision = 0) => (
  <FirmwareView devices={devices} revision={revision} toast={toast} section={section} onSection={vi.fn()} />
)
const card = async (zone: string) => (await screen.findByText(`Zone ${zone}`, { selector: '.eyebrow' })).closest('article') as HTMLElement
const inspect = async (zone: string) => {
  fireEvent.click(within(await card(zone)).getByRole('button', { name: /Inspect deployments/ }))
  const drawer = await screen.findByRole('dialog', { name: 'Firmware rollout evidence' })
  await within(drawer).findByText('Deployment state')
  return drawer
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

beforeEach(() => {
  campaigns = [campaign()]
  releases = [release()]
  devices = ['A', 'B', 'C', 'D'].map((letter) => device(letter))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('why an update is stopped', () => {
  it.each([
    ['connector-A: FAILED (BOOT_HEALTH_TIMEOUT)', 'Device A: the update failed. The new version started but did not pass its health check in time (BOOT_HEALTH_TIMEOUT).'],
    ['connector-A: ROLLED_BACK (NEW_CODE)', 'Device A: the device went back to its old version (NEW_CODE).'],
    ['connector-gone: FAILED (NEW_CODE)', 'Zone A: the update failed (NEW_CODE).'],
    ['Release revoked: bad build', 'Release revoked: bad build'],
  ])('says it on the card and in the window: %s', async (stored, text) => {
    const row = campaign({ status: 'PAUSED', counts: { FAILED: 1 }, pause_reason: stored })
    campaigns = [row]
    server((path) => (path === `${LIST}/campaign-a` ? response({ ...row, deployments: [attempt()] }) : undefined))
    render(page())
    const box = within(await card('A')).getByText('Rollout paused').closest('div') as HTMLElement
    expect(box.textContent).toBe(`Rollout paused${text}${NOTHING_LEFT}`)
    expect(box.className).toBe('firmware-campaign-alert')
    expect((await inspect('A')).querySelector('.firmware-assurance-card')?.textContent).toContain(text)
  })

  it.each([
    ['a device still waits', { counts: { PENDING: 1 } }, 'Paused by hand. Press Resume to go on.'],
    ['nothing is left', { counts: { FAILED: 1 } }, `Paused by hand.${NOTHING_LEFT}`],
    ['the release is revoked', { counts: { PENDING: 1 }, release_state: 'REVOKED' }, 'Paused by hand.'],
  ])('is calm after a pause by hand while %s', async (_name, changes, text) => {
    campaigns = [campaign({ status: 'PAUSED', pause_reason: 'Paused with one click', ...changes } as Partial<FirmwareCampaign>)]
    server()
    render(page())
    const box = within(await card('A')).getByText('Rollout paused').closest('div') as HTMLElement
    expect(box.textContent).toBe(`Rollout paused${text}`)
    expect(box.className).toBe('firmware-campaign-waiting')
  })
})

describe('the row of a failed device', () => {
  const show = (deployments: () => FirmwareDeployment[]) => {
    campaigns = [campaign({ status: 'PAUSED', counts: { FAILED: 1 } })]
    server((path) => (path === `${LIST}/campaign-a` ? response({ ...campaigns[0], deployments: deployments() }) : undefined))
  }
  const rows = (drawer: HTMLElement) => [...drawer.querySelectorAll<HTMLDetailsElement>('details.firmware-deployment')]

  it('starts open, and stays closed once somebody closed it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let bytes = 0
    show(() => [attempt({ bytes_written: bytes })])
    render(page())
    const drawer = await inspect('A')
    expect(rows(drawer).map((row) => row.open)).toEqual([true])
    rows(drawer)[0].open = false
    bytes = 77
    vi.advanceTimersByTime(5_000)
    await within(drawer).findByText('77')
    expect(rows(drawer).map((row) => row.open)).toEqual([false])
  })

  it('stays closed when the device was tried again', async () => {
    show(() => [attempt(), attempt({ deployment_id: 'try-2', status: 'DOWNLOADING', error_code: null })])
    render(page())
    expect(rows(await inspect('A')).map((row) => row.open)).toEqual([false, false])
  })

  it('opens when the update fails while the window is open', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let status = 'DOWNLOADING'
    show(() => [attempt({ status, error_code: null })])
    render(page())
    const drawer = await inspect('A')
    expect(rows(drawer).map((row) => row.open)).toEqual([false])
    status = 'FAILED'
    vi.advanceTimersByTime(5_000)
    await waitFor(() => expect(rows(drawer).map((row) => row.open)).toEqual([true]))
  })
})

describe('the cards follow what happens', () => {
  const ready = async (section: FirmwareSection = 'campaigns') => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const fetchMock = server()
    render(page(section))
    if (section === 'campaigns') await card('A')
    else await screen.findByText('Zone A')
    await settle()
    return { fetchMock, before: calls(fetchMock, LIST).length }
  }

  it.each(['campaigns', 'overview'] as const)('reads the list again every 15 seconds while an update runs (%s)', async (section) => {
    const { fetchMock, before } = await ready(section)
    vi.advanceTimersByTime(14_000)
    expect(calls(fetchMock, LIST)).toHaveLength(before)
    campaigns = [campaign({ status: 'COMPLETED', counts: { SUCCEEDED: 1 } })]
    vi.advanceTimersByTime(1_000)
    await waitFor(() => expect(calls(fetchMock, LIST).length).toBeGreaterThan(before))
    if (section === 'overview') return
    expect(await screen.findByText('100% complete')).toBeTruthy()
    await settle()
    const done = calls(fetchMock, LIST).length
    vi.advanceTimersByTime(60_000)
    expect(calls(fetchMock, LIST)).toHaveLength(done)
  })

  it('does not ask while no update runs or the page is hidden', async () => {
    campaigns = [campaign({ status: 'PAUSED' })]
    const paused = await ready()
    vi.advanceTimersByTime(60_000)
    expect(calls(paused.fetchMock, LIST)).toHaveLength(paused.before)
    cleanup()
    vi.useRealTimers()
    campaigns = [campaign()]
    const hidden = await ready()
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    vi.advanceTimersByTime(60_000)
    expect(calls(hidden.fetchMock, LIST)).toHaveLength(hidden.before)
  })

  it('keeps the error message on the screen while it asks again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let answer: () => Response | Promise<Response> | undefined = () => undefined
    const fetchMock = server((path) => (path === LIST ? answer() : undefined))
    render(page())
    await card('A')
    await settle()
    answer = () => response({ detail: 'ADD is busy.' }, 503)
    vi.advanceTimersByTime(15_000)
    const message = await screen.findByText('Latest campaign history could not be loaded')
    await settle()
    const next = later<Response>()
    answer = () => next.promise
    const before = calls(fetchMock, LIST).length
    vi.advanceTimersByTime(15_000)
    await settle()
    expect(calls(fetchMock, LIST)).toHaveLength(before + 1)
    // The same element: it did not blink and is not read aloud again.
    expect(screen.getByText('Latest campaign history could not be loaded')).toBe(message)
    next.resolve(response({ enabled: true, hil_enabled: true, rows: campaigns, next_cursor: null, filtered_total: 1, totals: { campaigns: { all: 1 }, deployments: { all: 0 } } }))
    await waitFor(() => expect(screen.queryByText('Latest campaign history could not be loaded')).toBeNull())
  })

  it('catches up when a tab is opened after it missed news', async () => {
    const fetchMock = server()
    const { rerender } = render(page('releases'))
    await waitFor(() => expect(calls(fetchMock, LIST)).toHaveLength(1))
    await settle()
    campaigns = [campaign({ status: 'PAUSED' })]
    rerender(page('releases', 1))
    await settle()
    expect(calls(fetchMock, LIST)).toHaveLength(1)
    rerender(page('campaigns', 1))
    expect(await within(await card('A')).findByText('Paused')).toBeTruthy()
    expect(calls(fetchMock, LIST)).toHaveLength(2)
    rerender(page('releases', 1))
    rerender(page('campaigns', 1))
    await settle()
    expect(calls(fetchMock, LIST)).toHaveLength(2)
  })

  it.each([
    [{ counts: { DOWNLOADING: 1 } }, '0% complete · Downloading'],
    [{ counts: { PENDING: 2, VERIFYING: 1 } }, '0% complete · Verifying'],
    [{ status: 'COMPLETED', counts: { SUCCEEDED: 1 } }, '100% complete'],
    // The yellow box already says that it waits.
    [{ waiting: { connector_id: 'connector-A', display_name: 'Device A', code: 'NATIONWIDE_TARGET_OFFLINE', message: null } }, '0% complete'],
  ])('says the step of a running update: %o', async (changes, text) => {
    campaigns = [campaign(changes as Partial<FirmwareCampaign>)]
    server()
    render(page())
    expect(within(await card('A')).getByText(/% complete/).textContent).toBe(text)
  })
})

describe('one click works on one update', () => {
  const grey = (element: HTMLElement) =>
    within(element).getAllByRole<HTMLButtonElement>('button').filter((button) => button.disabled).map((button) => button.textContent?.trim())

  it.each([
    ['pause', 'Pause', 'Pausing', { status: 'ACTIVE' }, { status: 'PAUSED' }, 'Resume campaign for Zone A'],
    ['resume', 'Resume', 'Resuming', { status: 'PAUSED' }, { status: 'ACTIVE' }, 'Pause campaign for Zone A'],
    ['cancel', 'Cancel', 'Cancelling', { status: 'ACTIVE' }, { status: 'CANCELLED' }, 'Archive campaign for Zone A'],
    ['archive', 'Archive', 'Archiving', { status: 'CANCELLED' }, { archived_at: '2026-10-23T09:00:00Z' }, null],
  ])('%s says what it does and shows the answer before the list is read again', async (action, word, doing, start, answer, next) => {
    campaigns = [campaign(start as Partial<FirmwareCampaign>), campaign({ campaign_id: 'campaign-b', zone_id: 'ZONE-B', zone_name: 'Zone B' })]
    const sent = later<Response>()
    let pressed = false
    server((path) => {
      if (path === `${LIST}/campaign-a/${action}`) { pressed = true; return sent.promise }
      return path === LIST && pressed ? new Promise<Response>(() => {}) : undefined
    })
    render(page())
    fireEvent.click(within(await card('A')).getByRole('button', { name: `${word} campaign for Zone A` }))
    const busy = within(await card('A')).getByRole('button', { name: `${doing} campaign for Zone A` })
    expect(busy.textContent?.trim()).toBe(`${doing}…`)
    expect(grey(await card('A'))).toContain(`${doing}…`)
    expect(grey(await card('B'))).toEqual([])
    sent.resolve(response(answer))
    // The second press of a double click must not reach the button that now stands at the same place.
    if (next) await waitFor(async () => expect((within(await card('A')).getByRole('button', { name: next }) as HTMLButtonElement).disabled).toBe(true))
    await waitFor(async () => expect(grey(await card('A'))).toEqual([]), { timeout: 5000 })
    if (next) expect(within(await card('A')).getByRole('button', { name: next })).toBeTruthy()
    else expect(within(await card('A')).queryByRole('button', { name: /Archive/ })).toBeNull()
  })

  it('keeps the answer on a card that the next reading of the list no longer covers', async () => {
    const other = (letter: string) => campaign({ campaign_id: `campaign-${letter}`, zone_id: `ZONE-${letter}`, zone_name: `Zone ${letter}` })
    campaigns = [other('B'), campaign()]
    server((path) => {
      if (path === `${LIST}/campaign-a/pause`) { campaigns = [other('C'), other('B')]; return response({ status: 'PAUSED' }) }
      if (path !== LIST || campaigns[0].campaign_id !== 'campaign-C') return undefined
      return response({ enabled: true, hil_enabled: true, rows: campaigns, next_cursor: 7, filtered_total: 3, totals: { campaigns: { all: 3 }, deployments: { all: 0 } } })
    })
    render(page())
    fireEvent.click(within(await card('A')).getByRole('button', { name: 'Pause campaign for Zone A' }))
    await card('C')
    expect(within(await card('A')).getByRole('button', { name: 'Resume campaign for Zone A' })).toBeTruthy()
  })

  it('leaves the card as it was when ADD refuses', async () => {
    server((path) => (path === `${LIST}/campaign-a/pause` ? response({ detail: 'Already paused.' }, 409) : undefined))
    render(page())
    fireEvent.click(within(await card('A')).getByRole('button', { name: 'Pause campaign for Zone A' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Already paused.'))
    const again = within(await card('A')).getByRole('button', { name: 'Pause campaign for Zone A' }) as HTMLButtonElement
    expect(again.disabled).toBe(false)
  })

  it('says Archiving on the button that archives, and leaves the red one as it is', async () => {
    server((path) => (path === `${LIST}/archive-cancelled` ? new Promise<Response>(() => {}) : undefined))
    render(page())
    await card('A')
    fireEvent.click(screen.getByRole('button', { name: 'Archive all cancelled' }))
    expect((screen.getByRole('button', { name: 'Archiving…' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Clear firmware history' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('keeps the word on the button of the window until the new state is there', async () => {
    const detail = later<Response>()
    let paused = false
    server((path) => {
      if (path === `${LIST}/campaign-a/pause`) { paused = true; return response({ status: 'PAUSED' }) }
      if (path !== `${LIST}/campaign-a`) return undefined
      return paused ? detail.promise : response(campaign())
    })
    render(page())
    const drawer = await inspect('A')
    fireEvent.click(within(drawer).getByRole('button', { name: 'Pause rollout' }))
    await waitFor(() => expect(toast.notice).toHaveBeenCalled())
    await settle()
    expect((within(drawer).getByRole('button', { name: 'Pausing…' }) as HTMLButtonElement).disabled).toBe(true)
    detail.resolve(response(campaign({ status: 'PAUSED' })))
    expect(((await within(drawer).findByRole('button', { name: 'Resume rollout' })) as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('the Update firmware window', () => {
  const open = async () => {
    const button = (await screen.findByRole('button', { name: 'Update firmware' })) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    fireEvent.click(button)
    return screen.findByRole('dialog', { name: 'Update firmware' })
  }
  const box = (zone: string) => screen.getByRole('checkbox', { name: new RegExp(`Zone ${zone}`) }) as HTMLInputElement
  const line = (zone: string) => box(zone).closest('label')?.querySelector('small')?.textContent
  const press = () => fireEvent.click(screen.getByRole('button', { name: /^Update \d+ zones?$/ }))

  it('says version, offline and running update, and selects only what can be updated', async () => {
    devices = [
      device('A', { firmware_version: 'zone-lite-2.8.2' }), device('B'), device('C', { connected: false }), device('D'), device('E'),
      device('F', { firmware_version: null }), device('G', { zone_id: 'Zone G' }), device('H', { zone_id: 'Zone G', zone_name: 'Zone G', connected: false, firmware_version: '2.8.2' }),
    ]
    campaigns = [
      campaign({ campaign_id: 'd', zone_id: 'ZONE-D' }),
      campaign({ campaign_id: 'e', zone_id: 'ZONE-E', status: 'PAUSED', counts: { FAILED: 1 } }),
    ]
    server()
    render(page())
    await screen.findAllByText(/% complete/)
    await open()
    expect('ABCDEFG'.split('').map(line)).toEqual([
      'ZONE-A · already on 2.8.2', 'ZONE-B · runs 2.8.1', 'ZONE-C · runs 2.8.1 · offline', 'ZONE-D · runs 2.8.1 · Active campaign',
      'ZONE-E · runs 2.8.1 · Paused campaign', 'ZONE-F · runs an unknown version',
      // The name is not printed twice, and two boxes in one zone are both counted.
      'runs 2.8.1 and 2.8.2 · 1 of 2 devices offline',
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Select all eligible' }))
    expect('ABCDEFG'.split('').filter((zone) => box(zone).checked).join('')).toBe('BCEFG')
    // Everything can still be ticked by hand.
    fireEvent.click(box('D'))
    expect(box('D').checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(screen.getByText('0 of 7 selected')).toBeTruthy()
  })

  it('says in plain words why a zone was refused', async () => {
    devices = [device('A'), device('B', { firmware_version: 'zone-lite-2.4.12' }), device('C', { firmware_version: 'zone-lite-2.8.2' }), device('D'), device('E'), device('F')]
    const refused = (codes: string) => ({ outcome: 'BLOCKED', message: `No device in this zone is eligible for this release (${codes}).` }) as const
    server((path) => (path === BULK ? response({ release_id: 'zkt-new', created: 0, results: [
      result('A', { outcome: 'BUSY', message: 'Zone ZONE-A already runs campaign 0123abcd (1 device queued or updating).' }),
      result('B', refused('DIRECT_BOOTSTRAP_VERSION_UNQUALIFIED')),
      result('C', refused('DIRECT_BOOTSTRAP_VERSION_UNQUALIFIED')),
      result('D', refused('OTA_NOT_CAPABLE, STORAGE_REDO_FLOOR')),
      result('E', refused('STORAGE_CONTRACT_INVALID')),
      result('F', { outcome: 'BLOCKED', message: 'Nothing to update: this zone already runs 2.8.2.' }),
    ] }) : undefined))
    render(page())
    await open()
    fireEvent.click(box('B'))
    press()
    const rows = within(await screen.findByRole('list', { name: 'Update results' })).getAllByRole('listitem')
    expect(rows.map((row) => [row.className, row.querySelector('small')?.textContent])).toEqual([
      ['pattern-waiting', 'An update is already running or waiting here. Open Campaigns to follow or cancel it.'],
      ['pattern-blocked', 'Runs 2.4.12. This release cannot go directly onto the version of this device. An older device needs a release in between first. (DIRECT_BOOTSTRAP_VERSION_UNQUALIFIED)'],
      ['pattern-notice', 'Nothing to update: this zone already runs 2.8.2.'],
      ['pattern-blocked', 'Runs 2.8.1. ADD cannot update this device over the network. It may need a technician with a USB cable. This release is too old for this device. Choose 2.7.6 or newer. (OTA_NOT_CAPABLE, STORAGE_REDO_FLOOR)'],
      ['pattern-blocked', 'No device in this zone is eligible for this release (STORAGE_CONTRACT_INVALID).'],
      ['pattern-notice', 'Nothing to update: this zone already runs 2.8.2.'],
    ])
    expect(within(rows[2]).getByText('Up to date')).toBeTruthy()
  })

  it('sends the same key again after a lost answer, and a new one after a good answer or for another release', async () => {
    releases = [release(), release({ release_id: 'zkt-old', version: '2.8.0', image_sha256: 'e'.repeat(64) })]
    const keys: string[] = []
    let lost = true
    server((path, init) => {
      if (path !== BULK) return undefined
      keys.push(JSON.parse(String(init?.body)).idempotency_key)
      return lost ? response({ detail: 'Gateway timeout' }, 504) : response({ release_id: 'zkt-new', created: 0, results: [result('B', { outcome: 'BLOCKED', message: 'Refused.' })] })
    })
    render(page())
    await open()
    const send = async () => {
      const before = keys.length
      press()
      await waitFor(() => expect(keys).toHaveLength(before + 1))
      await waitFor(() => expect((screen.getByRole('button', { name: /^Update \d+ zones?$/ }) as HTMLButtonElement).disabled).toBe(false))
    }
    fireEvent.click(box('B'))
    await send()
    lost = false
    await send()
    await send()
    lost = true
    await send()
    fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('Release'), { target: { value: 'zkt-old' } })
    fireEvent.click(box('B'))
    await send()
    expect(keys.every((key) => key.startsWith('firmware-bulk:'))).toBe(true)
    expect(keys[1]).toBe(keys[0])
    expect(new Set(keys).size).toBe(4)
  })
})

describe('names instead of numbers', () => {
  it('names the device of a test version in all three places, and keeps the number', async () => {
    releases = [release({ release_id: 'zkt-test', version: '2.9.0', state: 'HIL_ONLY', hil_target_mac: '02:00:00:00:00:0b' })]
    server()
    const text = 'Only for Device B · 02:00:00:00:00:0b'
    const { rerender } = render(page('releases'))
    expect(await screen.findByText(text)).toBeTruthy()
    rerender(page('overview'))
    expect(await screen.findByText(`${text}. Restricted to HIL devices.`)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Update firmware' }))
    expect(within(await screen.findByRole('dialog')).getByText(text)).toBeTruthy()
  })

  it('shows only the number when the device is not in ADD', async () => {
    releases = [release({ state: 'HIL_ONLY', hil_target_mac: '02:00:00:00:00:99' })]
    server()
    render(page('releases'))
    expect(await screen.findByText('02:00:00:00:00:99')).toBeTruthy()
  })

  it('prints a name once in the result of Clear firmware history', async () => {
    server((path) => (path === `${LIST}/clear-history` ? response({ completed: 0, cancelled: 0, deleted: 0, archived: 0, more: false, kept_running: [
      { campaign_id: 'x', zone_id: 'ZONE-A', connector: 'ZONE-A', connector_id: 'connector-A', state: 'VERIFYING' },
      { campaign_id: 'y', zone_id: 'ZONE-B', connector: 'Device B', connector_id: 'connector-B', state: 'VERIFYING' },
    ] }) : undefined))
    render(page())
    await card('A')
    fireEvent.click(screen.getByRole('button', { name: 'Clear firmware history' }))
    expect(await screen.findByText('Still installing, kept running: ZONE-A (verifying); ZONE-B · Device B (verifying)')).toBeTruthy()
  })
})
