import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deviceSnapshots } from '../deviceData'
import type { Device } from '../types'
import FirmwareProvisioning from './FirmwareProvisioning'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'

const capabilities = (enabled = true) => ({
  enabled, supported_platforms: ['macos-arm64'], hardware_profile: 'esp32s3-n16r8', companion_min_version: '1.0.0',
  latest_bundle: {
    firmware_family: 'zkt', bundle_id: 'zkt-2.8.3', hardware_profile: 'esp32s3-n16r8', version: '2.8.3', git_sha: 'abc1234',
    partition_layout: 'ota', manifest_sha256: 'f'.repeat(64), signing_key_ids: ['key-1'], images: [], state: 'AVAILABLE', published_at: '2026-11-30T08:00:00Z',
  },
  can_start: true,
})
const companion = {
  companion_id: 'mac-1', platform: 'macos-arm64', application_version: '1.2.0', paired: true, revoked: false, online: true,
  update_required: false, paired_operator: 'admin', paired_at: null, last_contact_at: null,
}
const session = (id: string, state: string) => ({
  session_id: id, operator: 'admin', companion_id: 'mac-1', hardware_mac: null, hardware_classification: null, hardware_evidence: {},
  mode: null, bundle: null, zone_id: null, zone_name: null, device_id: null, preferred_ip: null, zkt_port: null,
  state, progress: 0, cancellable: true, result: {}, events: [],
  expires_at: '2026-11-30T09:00:00Z', created_at: '2026-11-30T08:00:00Z', updated_at: '2026-11-30T08:00:00Z',
})
const release = { platform: 'macos-arm64', version: '1.0.0', git_sha: 'abc1234', filename: 'companion.zip', size: 10, sha256: 'e'.repeat(64), download_url: '/download', os_signed: false }

type Answers = Record<string, () => Response | Promise<Response>>
const standard: Answers = {
  'GET /api/v1/provisioning/capabilities': () => json(capabilities()),
  'GET /api/v1/devices': () => json({ rows: [] }),
  'GET /api/v1/provisioning/companions': () => json({ rows: [] }),
  'GET /api/v1/provisioning/sessions': () => json({ rows: [], next_cursor: null, filtered_total: 0 }),
}

function open(answers: Answers = {}, { maxTouchPoints = 0 } = {}) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(MAC)
  Object.defineProperty(navigator, 'maxTouchPoints', { value: maxTouchPoints, configurable: true })
  const all = { ...standard, ...answers }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    return all[`${init?.method ?? 'GET'} ${url.pathname}`]?.() ?? json({ detail: 'Not found' }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
  const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
  let next: (revision: number) => void = () => {}
  function Page() {
    const [revision, setRevision] = useState(0)
    next = setRevision
    return <FirmwareProvisioning revision={revision} toast={toast} username="admin" onSection={vi.fn()} />
  }
  render(<RouterProvider router={createMemoryRouter([{ path: '/', element: <Page /> }])} />)
  return { fetchMock, toast, revise: (value: number) => act(() => next(value)) }
}

// The part beside the step list; the Installer box above has a “Try again” of its own.
const stepCards = () => document.querySelector<HTMLElement>('.provisioning-main')!

afterEach(() => {
  cleanup()
  deviceSnapshots.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'maxTouchPoints')
})

describe('Prepare page while it loads', () => {
  it('says that it is checking, never that preparing is switched off', async () => {
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    open({ 'GET /api/v1/provisioning/capabilities': async () => { await gate; return json(capabilities()) } })
    expect(await screen.findByRole('heading', { name: 'Checking…' })).toBeTruthy()
    expect(screen.queryByText('Physical provisioning is disabled')).toBeNull()
    expect(screen.queryByText('Disabled by production policy')).toBeNull()
    expect(screen.queryByText('No available signed bundle')).toBeNull()
    expect(screen.queryByText('Not connected')).toBeNull()
    expect(screen.queryByText('Unavailable')).toBeNull()
    answer()
    expect(await screen.findByRole('heading', { name: 'Connect the provisioning companion' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Checking…' })).toBeNull()
  })

  it('says so when the first loading fails and loads with Try again', async () => {
    let fails = true
    const { toast, revise } = open({
      'GET /api/v1/provisioning/sessions': () => fails ? json({ detail: 'Server error' }, 500) : json({ rows: [], next_cursor: null, filtered_total: 0 }),
    })
    expect(await screen.findByRole('heading', { name: 'This page could not be loaded' })).toBeTruthy()
    expect(screen.queryByText('Physical provisioning is disabled')).toBeNull()
    expect(toast.error).toHaveBeenCalledTimes(1)
    // A reload by itself fails too: the card already says it, nothing is added.
    revise(1)
    expect(await screen.findByRole('heading', { name: 'This page could not be loaded' })).toBeTruthy()
    expect(screen.queryByText('Live ADD updates are temporarily unavailable')).toBeNull()
    expect(toast.error).toHaveBeenCalledTimes(1)
    fails = false
    fireEvent.click(within(stepCards()).getByRole('button', { name: 'Try again' }))
    // The button is gone while ADD answers; the keyboard stays on the card.
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Checking…' }))
    // The card is gone; the keyboard goes on at the card that took its place.
    const next = await screen.findByRole('heading', { name: 'Connect the provisioning companion' })
    await waitFor(() => expect(document.activeElement).toBe(next))
  })

  it('keeps the keyboard on the card after Retry in the tile of the bundle, without moving the page', async () => {
    let fails = true
    open({ 'GET /api/v1/provisioning/companions': () => fails ? json({ detail: 'Away' }, 502) : json({ rows: [] }) })
    await screen.findByRole('heading', { name: 'This page could not be loaded' })
    fails = false
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    const retry = screen.getByRole('button', { name: 'Retry' })
    fireEvent.click(retry)
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Checking…' }))
    const next = await screen.findByRole('heading', { name: 'Connect the provisioning companion' })
    await waitFor(() => expect(document.activeElement).toBe(next))
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }], [{ preventScroll: true }]])
  })

  it('leaves the keyboard alone when it went elsewhere after Try again', async () => {
    let fails = true
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    open({ 'GET /api/v1/provisioning/companions': async () => { if (fails) return json({ detail: 'Away' }, 502); await gate; return json({ rows: [] }) } })
    await screen.findByRole('heading', { name: 'This page could not be loaded' })
    fails = false
    fireEvent.click(within(stepCards()).getByRole('button', { name: 'Try again' }))
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    refresh.focus()
    answer()
    await screen.findByRole('heading', { name: 'Connect the provisioning companion' })
    await waitFor(() => expect(document.querySelector('.provisioning-layout')!.getAttribute('aria-busy')).toBe('false'))
    expect(document.activeElement).toBe(refresh)
  })

  it('says in the card what ADD answered, and only without an answer that there was none', async () => {
    const card = async () => (await screen.findByRole('heading', { name: 'This page could not be loaded' })).closest('section')!.textContent
    open({ 'GET /api/v1/provisioning/sessions': () => json({ detail: 'ADD is busy at the moment. Try again in a few seconds.' }, 503) })
    expect(await card()).toContain('ADD is busy at the moment. Try again in a few seconds. Nothing was changed.')
    expect(await card()).not.toContain('did not answer')
    cleanup()
    open({ 'GET /api/v1/provisioning/sessions': () => json({ detail: 'You are not allowed to see this' }, 403) })
    expect(await card()).toContain('You are not allowed to see this. Nothing was changed.')
    cleanup()
    open({ 'GET /api/v1/provisioning/capabilities': () => json({}) })
    expect(await card()).toContain('ADD sent an answer this page does not understand. Reload the page. If it happens again, tell IT. Nothing was changed.')
    cleanup()
    // A refusal without words must not leave the card at “Checking…” for good.
    open({ 'GET /api/v1/provisioning/sessions': () => json({ detail: '' }, 409) })
    expect(await card()).toContain('ADD could not answer this. Nothing was changed.')
    cleanup()
    open({ 'GET /api/v1/provisioning/sessions': () => Promise.reject(new TypeError('Failed to fetch')) })
    expect(await card()).toContain('ADD did not answer. Nothing was changed.')
  })

  it('still says when preparing is really switched off', async () => {
    open({ 'GET /api/v1/provisioning/capabilities': () => json(capabilities(false)) })
    expect(await screen.findByRole('heading', { name: 'Physical provisioning is disabled' })).toBeTruthy()
    expect(screen.getByText('Preparing boards from this page is switched off on this server. Ask IT.')).toBeTruthy()
    expect(within(stepCards()).queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('uses only the yellow note when a reload that ADD started fails', async () => {
    let fails = false
    const { toast, revise } = open({ 'GET /api/v1/provisioning/companions': () => fails ? json({ detail: 'Away' }, 502) : json({ rows: [] }) })
    await screen.findByRole('heading', { name: 'Connect the provisioning companion' })
    fails = true
    revise(1)
    expect(await screen.findByText('Live ADD updates are temporarily unavailable')).toBeTruthy()
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Connect the provisioning companion' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
  })

  it('tells a package that could not be checked from one that does not exist', async () => {
    open({ 'GET /api/v1/provisioning/companion-releases/latest': () => json({ detail: 'Companion release signature is invalid.' }, 503) })
    expect(await screen.findByRole('button', { name: 'Package could not be checked' })).toBeTruthy()
    cleanup()
    open()
    expect(await screen.findByRole('button', { name: 'No verified package' })).toBeTruthy()
    expect(screen.queryByText(/compare its SHA-256/)).toBeNull()
  })
})

describe('Prepare page', () => {
  it('takes the zone names from the device list ADD already holds', async () => {
    deviceSnapshots.replaceFleet([
      { connector_id: 'a', zone_id: 'ZONE-ONE', zone_name: 'Zone One' },
      { connector_id: 'b', zone_id: 'ZONE-TWO', zone_name: 'Zone Two' },
      { connector_id: 'c', zone_id: 'ZONE-TWO', zone_name: 'Zone Two' },
    ] as Device[])
    const running = { ...session('s-1', 'CONFIGURING'), hardware_mac: '02:00:00:00:00:01' }
    const { fetchMock } = open({
      'GET /api/v1/provisioning/companions': () => json({ rows: [companion] }),
      'GET /api/v1/provisioning/sessions': () => json({ rows: [running], next_cursor: null, filtered_total: 1 }),
      'GET /api/v1/provisioning/sessions/s-1': () => json(running),
    })
    await waitFor(() => expect(document.querySelectorAll('datalist option[value="ZONE-TWO"]')).toHaveLength(1))
    expect(document.querySelectorAll('datalist option[value="ZONE-ONE"]')).toHaveLength(1)
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/v1/devices'))).toBe(false)
  })

  it('stays at its top when it opens and moves only for a new step', async () => {
    let started = false
    const { revise } = open({
      'GET /api/v1/provisioning/companions': () => json({ rows: [companion] }),
      'POST /api/v1/provisioning/sessions': () => { started = true; return json(session('s-1', 'WAITING_FOR_DEVICE')) },
      'GET /api/v1/provisioning/sessions': () => json({ rows: started ? [session('s-1', 'WAITING_FOR_DEVICE')] : [], next_cursor: null, filtered_total: 0 }),
      'GET /api/v1/provisioning/sessions/s-1': () => json(session('s-1', 'WAITING_FOR_DEVICE')),
    })
    const connect = await screen.findByRole('button', { name: /Connect through/ }) as HTMLButtonElement
    await waitFor(() => expect(connect.disabled).toBe(false))
    expect(document.activeElement).toBe(document.body)
    fireEvent.click(connect)
    const heading = await screen.findByRole('heading', { name: 'Looking for one ESP32-S3…' })
    await waitFor(() => expect(document.activeElement).toBe(heading))
    // A refresh in the background never moves the page.
    act(() => heading.blur())
    revise(1)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
    expect(document.activeElement).toBe(document.body)
  })

  it('stays at its top when a set-up is already running', async () => {
    open({
      'GET /api/v1/provisioning/companions': () => json({ rows: [companion] }),
      'GET /api/v1/provisioning/sessions': () => json({ rows: [session('s-1', 'WAITING_FOR_DEVICE')], next_cursor: null, filtered_total: 1 }),
      'GET /api/v1/provisioning/sessions/s-1': () => json(session('s-1', 'WAITING_FOR_DEVICE')),
    })
    await screen.findByRole('heading', { name: 'Looking for one ESP32-S3…' })
    expect(document.activeElement).toBe(document.body)
  })

  it('shows a running set-up also when its details are refused', async () => {
    const { toast, revise } = open({
      'GET /api/v1/provisioning/companions': () => json({ rows: [companion] }),
      'GET /api/v1/provisioning/sessions': () => json({ rows: [session('s-1', 'WAITING_FOR_DEVICE')], next_cursor: null, filtered_total: 1 }),
      'GET /api/v1/provisioning/sessions/s-1': () => json({ detail: 'ADD is busy at the moment.' }, 503),
    })
    expect(await screen.findByRole('heading', { name: 'Looking for one ESP32-S3…' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Connect through/ })).toBeNull()
    expect(screen.getByText('Live ADD updates are temporarily unavailable')).toBeTruthy()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('ADD is busy at the moment.')
    expect(document.activeElement).toBe(document.body)
    // A later reading by ADD itself adds no second message.
    revise(1)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('heading', { name: 'Looking for one ESP32-S3…' })).toBeTruthy()
  })

  it('stays where it is when a failed first load heals by itself and a set-up is running', async () => {
    let fails = true
    const { revise } = open({
      'GET /api/v1/provisioning/companions': () => fails ? json({ detail: 'Away' }, 502) : json({ rows: [companion] }),
      'GET /api/v1/provisioning/sessions': () => json({ rows: [session('s-1', 'WAITING_FOR_DEVICE')], next_cursor: null, filtered_total: 1 }),
      // The set-up itself is asked for last and comes a moment after the rest of the page.
      'GET /api/v1/provisioning/sessions/s-1': async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
        return json(session('s-1', 'WAITING_FOR_DEVICE'))
      },
    })
    await screen.findByRole('heading', { name: 'This page could not be loaded' })
    fails = false
    revise(1)
    await screen.findByRole('heading', { name: 'Looking for one ESP32-S3…' })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
    expect(document.activeElement).toBe(document.body)
  })

  it('goes to an old set-up at every press in the history', async () => {
    const rows = [session('s-1', 'CANCELLED'), session('s-2', 'CANCELLED')]
    open({
      'GET /api/v1/provisioning/companions': () => json({ rows: [companion] }),
      'GET /api/v1/provisioning/sessions': () => json({ rows, next_cursor: null, filtered_total: 2 }),
      'GET /api/v1/provisioning/sessions/s-1': () => json(rows[0]),
      'GET /api/v1/provisioning/sessions/s-2': () => json(rows[1]),
    })
    const history = (await screen.findByRole('heading', { name: 'Provisioning history' })).closest('section')!
    const lines = within(history).getAllByRole('button')
    for (const line of [lines[0], lines[1], lines[1]]) {
      line.focus()
      fireEvent.click(line)
      await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'))
      await waitFor(() => expect((line as HTMLButtonElement).disabled).toBe(false))
    }
  })

  it('says who the second program is for', async () => {
    open({ 'GET /api/v1/provisioning/companion-releases/latest': () => json(release) })
    expect(await screen.findByText('Only for IT staff who prepare a board from this page. Everyone else: use the State Life Device Installer above.')).toBeTruthy()
    expect(await screen.findByText('To check the downloaded file, compare its SHA-256 with this code.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Download verified package' })).toBeTruthy()
    expect(screen.queryByText(/runs only on a Windows or Mac computer/)).toBeNull()
  })

  it('tells an iPad that the program does not run there, and hides nothing', async () => {
    open({ 'GET /api/v1/provisioning/companion-releases/latest': () => json(release) }, { maxTouchPoints: 5 })
    expect(await screen.findByText('This program runs only on a Windows or Mac computer. Open this page there to install it.')).toBeTruthy()
    expect(screen.getByText('Use Windows x64 or Apple-Silicon macOS')).toBeTruthy()
    expect(await screen.findByRole('link', { name: 'Download verified package' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Pair companion' })).toBeTruthy()
  })
})
