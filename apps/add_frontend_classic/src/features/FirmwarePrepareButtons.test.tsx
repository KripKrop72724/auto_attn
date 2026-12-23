import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StatusBadge } from '../App'
import FirmwareProvisioning from './FirmwareProvisioning'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
const PLAIN = 'ADD sent an answer this page does not understand. Reload the page. If it happens again, tell IT.'

const capabilities = (extra: Record<string, unknown> = {}) => ({
  enabled: true, supported_platforms: ['macos-arm64'], hardware_profile: 'esp32s3-n16r8', companion_min_version: '1.0.0',
  latest_bundle: {
    firmware_family: 'zkt', bundle_id: 'zkt-2.8.3', hardware_profile: 'esp32s3-n16r8', version: '2.8.3', git_sha: 'abc1234',
    partition_layout: 'ota', manifest_sha256: 'f'.repeat(64), signing_key_ids: ['key-1'], images: [], state: 'AVAILABLE', published_at: '2026-11-30T08:00:00Z',
  },
  can_start: true, ...extra,
})
const companion = (extra: Record<string, unknown> = {}) => ({
  companion_id: 'mac-1', platform: 'macos-arm64', application_version: '1.2.0', paired: true, revoked: false, online: true,
  update_required: false, paired_operator: 'admin', paired_at: null, last_contact_at: null, ...extra,
})
const session = (id: string, state: string) => ({
  session_id: id, operator: 'admin', companion_id: 'mac-1', hardware_mac: null, hardware_classification: null, hardware_evidence: {},
  mode: null, bundle: null, zone_id: null, zone_name: null, device_id: null, preferred_ip: null, zkt_port: null,
  state, progress: 0, cancellable: true, result: {}, events: [],
  expires_at: '2026-11-30T09:00:00Z', created_at: '2026-11-30T08:00:00Z', updated_at: '2026-11-30T08:00:00Z',
})
const release = { platform: 'macos-arm64', version: '1.0.0', git_sha: 'abc1234', filename: 'companion.zip', size: 10, sha256: 'e'.repeat(64), download_url: '/download', os_signed: false }

type Answers = Record<string, () => Response | Promise<Response>>
const CAPABILITIES = 'GET /api/v1/provisioning/capabilities'
const COMPANIONS = 'GET /api/v1/provisioning/companions'
const SESSIONS = 'GET /api/v1/provisioning/sessions'
const PAIR = 'POST /api/v1/provisioning/pairings/approve'

function open(answers: Answers = {}, userAgent = MAC) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent)
  const all: Answers = {
    [CAPABILITIES]: () => json(capabilities()),
    [COMPANIONS]: () => json({ rows: [] }),
    [SESSIONS]: () => json({ rows: [], next_cursor: null, filtered_total: 0 }),
    ...answers,
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    return all[`${init?.method ?? 'GET'} ${url.pathname}`]?.() ?? json({ detail: 'Not found' }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
  const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
  const onSection = vi.fn()
  render(<RouterProvider router={createMemoryRouter([{ path: '/', element: <FirmwareProvisioning revision={0} toast={toast} username="admin" onSection={onSection} /> }])} />)
  const asked = (path: string) => fetchMock.mock.calls.filter(([input]) => String(input).includes(path)).length
  return { toast, onSection, asked }
}
const held = () => {
  let answer = () => {}
  const gate = new Promise<void>((resolve) => { answer = resolve })
  return { gate, answer: () => answer() }
}
const fillPairing = async (code = '123456') => {
  fireEvent.change(await screen.findByLabelText('Six-digit pairing code'), { target: { value: code } })
  fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'made-up' } })
}
const label = (within_: HTMLElement, words: string) => within(within_).getByText(words).closest('.status-badge')!.getAttribute('data-pattern')
const tile = (name: string) => screen.getByText(name).closest('article')!

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Prepare page buttons say that ADD is working', () => {
  it('shows Refreshing… and loads only once', async () => {
    let wait: Promise<void> | null = null
    const { asked } = open({ [COMPANIONS]: async () => { await wait; return json({ rows: [] }) } })
    await screen.findByRole('heading', { name: 'Connect the provisioning companion' })
    expect(asked('/provisioning/companions')).toBe(1)
    const { gate, answer } = held()
    wait = gate
    const button = screen.getByRole('button', { name: 'Refresh' })
    button.focus()
    fireEvent.click(button)
    expect(button.textContent).toContain('Refreshing…')
    expect(button.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(button)
    fireEvent.click(button)
    expect(asked('/provisioning/companions')).toBe(2)
    // The keyboard keeps its place on the button.
    expect(document.activeElement).toBe(button)
    answer()
    await waitFor(() => expect(button.textContent).not.toContain('Refreshing…'))
    expect(button.getAttribute('aria-disabled')).toBeNull()
  })

  it('shows Pairing… until ADD has answered', async () => {
    const { gate, answer } = held()
    open({ [PAIR]: async () => { await gate; return json({ detail: 'Pairing code is invalid or expired.' }, 409) } })
    await fillPairing()
    fireEvent.click(screen.getByRole('button', { name: 'Pair companion' }))
    expect((screen.getByRole('button', { name: 'Pairing…' }) as HTMLButtonElement).disabled).toBe(true)
    answer()
    expect(await screen.findByRole('button', { name: 'Pair companion' })).toBeTruthy()
  })

  it('names only the pressed button of a set-up', async () => {
    const { gate, answer } = held()
    const { toast } = open({
      [COMPANIONS]: () => json({ rows: [companion()] }),
      [SESSIONS]: () => json({ rows: [session('s-1', 'CONFIGURING')], next_cursor: null, filtered_total: 1 }),
      'GET /api/v1/provisioning/sessions/s-1': () => json(session('s-1', 'CONFIGURING')),
      'POST /api/v1/provisioning/sessions/s-1/cancel': async () => { await gate; return json({ detail: 'Too late.' }, 409) },
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Review secure preparation' }) as HTMLButtonElement).disabled).toBe(true)
    answer()
    expect(await screen.findByRole('button', { name: 'Cancel' })).toBeTruthy()
    expect(toast.error).toHaveBeenCalledWith('Too late.')
  })
})

describe('Prepare page pairing', () => {
  it('keeps the reason under the boxes until the next try', async () => {
    let good = false
    open({ [PAIR]: () => good ? json({ ok: true }) : json({ detail: 'Pairing code is invalid or expired.' }, 409) })
    await fillPairing()
    fireEvent.click(screen.getByRole('button', { name: 'Pair companion' }))
    const reason = await screen.findByText('Pairing code is invalid or expired.')
    expect(reason.className).toBe('field-error')
    good = true
    await fillPairing()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Pair companion' }) as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'Pair companion' }))
    expect(await screen.findByText(/^Companion paired\. It connects by itself/)).toBeTruthy()
    expect(screen.queryByText('Pairing code is invalid or expired.')).toBeNull()
  })

  it('does not bring an old answer back when the companion goes away again', async () => {
    let online = false
    const { gate, answer } = held()
    open({
      [COMPANIONS]: () => json({ rows: online ? [companion()] : [] }),
      [PAIR]: async () => { await gate; return json({ ok: true }) },
    })
    await fillPairing()
    fireEvent.click(screen.getByRole('button', { name: 'Pair companion' }))
    // The companion is there before ADD has answered the press.
    online = true
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByRole('heading', { name: 'Select a provisioning companion' })
    answer()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-disabled')).toBeNull())
    await waitFor(() => expect(document.querySelector('.provisioning-layout')!.getAttribute('aria-busy')).toBe('false'))
    online = false
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByLabelText('Six-digit pairing code')
    expect(screen.queryByText(/^Companion paired/)).toBeNull()
  })

  it('takes a pasted code with spaces completely', async () => {
    open()
    const box = await screen.findByLabelText('Six-digit pairing code') as HTMLInputElement
    expect(box.hasAttribute('maxlength')).toBe(false)
    fireEvent.change(box, { target: { value: '1 2 3 4 5 6' } })
    expect(box.value).toBe('123456')
    fireEvent.change(box, { target: { value: '123 456 789' } })
    expect(box.value).toBe('123456')
  })

  it('tells a Mac the steps that work today', async () => {
    open()
    expect(await screen.findByText(/click Done\. Go to System Settings > Privacy & Security, scroll down, click Open Anyway/)).toBeTruthy()
    expect(screen.queryByText(/Control-click/)).toBeNull()
  })

  it('shows the download arrow on the download', async () => {
    open({ 'GET /api/v1/provisioning/companion-releases/latest': () => json(release) })
    const link = await screen.findByRole('link', { name: 'Download verified package' })
    // The same picture as in the Installer box above, which comes a moment later.
    await waitFor(() => expect(document.querySelector('.installer-app-heading > svg')?.innerHTML).toBe(link.querySelector('svg')!.innerHTML))
  })
})

describe('Prepare page messages', () => {
  it('never shows program text for an answer it does not know', async () => {
    const { toast } = open({ [CAPABILITIES]: () => json({}) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(PLAIN))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('keeps the words of a real refusal', async () => {
    const { toast } = open({ [SESSIONS]: () => json({ detail: 'Not allowed here.' }, 403) })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed here.'))
  })

  it('asks to reconnect a companion that did not get the order', async () => {
    open({
      [COMPANIONS]: () => json({ rows: [companion({ online: false })] }),
      [SESSIONS]: () => json({ rows: [session('s-1', 'WAITING_FOR_DEVICE')], next_cursor: null, filtered_total: 1 }),
      'GET /api/v1/provisioning/sessions/s-1': () => json(session('s-1', 'WAITING_FOR_DEVICE')),
    })
    expect(await screen.findByRole('heading', { name: 'Reconnect the paired companion' })).toBeTruthy()
    expect(screen.queryByText('Looking for one ESP32-S3…')).toBeNull()
  })
})

describe('Prepare page label colours', () => {
  it('lets the box decide the colour of its label', () => {
    render(<><StatusBadge state="RECOVERY_REQUIRED" pattern="blocked" /><StatusBadge state="RECOVERY_REQUIRED" /></>)
    expect(screen.getAllByText('Recovery required').map((item) => item.closest('.status-badge')!.getAttribute('data-pattern'))).toEqual(['blocked', 'notice'])
  })

  it('shows bad states red and good states green', async () => {
    open({
      [CAPABILITIES]: () => json(capabilities({ latest_bundle: null, can_start: false })),
      [SESSIONS]: () => json({ rows: [session('s-9', 'RECOVERY_REQUIRED')], next_cursor: null, filtered_total: 1 }),
    })
    const history = (await screen.findByRole('heading', { name: 'Provisioning history' })).closest('section')!
    expect(label(tile('Approved factory bundle'), 'Unavailable')).toBe('blocked')
    expect(label(tile('Provisioning companion'), 'Not ready')).toBe('blocked')
    expect(label(history, 'Recovery required')).toBe('blocked')
    cleanup()
    open({ [COMPANIONS]: () => json({ rows: [companion(), companion({ companion_id: 'mac-2', update_required: true })] }) })
    const picker = (await screen.findByRole('heading', { name: 'Select a provisioning companion' })).closest('section')!
    expect(label(picker, '1 ready')).toBe('confirmed')
    expect(label(picker, 'Update required')).toBe('waiting')
    await waitFor(() => expect(label(document.querySelector('aside')!, 'Companion ready')).toBe('confirmed'))
    expect(label(tile('Approved factory bundle'), 'Available')).toBe('confirmed')
  })

  it('stays neutral while it checks, and View only stays grey', async () => {
    const { gate } = held()
    open({ [CAPABILITIES]: async () => { await gate; return json(capabilities()) } }, 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile')
    await screen.findByRole('heading', { name: 'Checking…' })
    for (const name of ['Provisioning gate', 'Approved factory bundle', 'Provisioning companion']) expect(label(tile(name), 'Checking')).toBe('notice')
    expect(label(tile('Operator platform'), 'View only')).toBe('notice')
  })
})

describe('Prepare page for the keyboard and for reading programs', () => {
  it('moves between the Firmware tabs with the arrow keys', async () => {
    const { onSection } = open()
    const tab = screen.getByRole('tab', { name: 'Prepare device' })
    expect(tab.getAttribute('aria-selected')).toBe('true')
    expect(document.getElementById(tab.getAttribute('aria-controls')!)).toBeTruthy()
    for (const [key, section] of [['ArrowRight', 'releases'], ['ArrowLeft', 'overview'], ['Home', 'overview'], ['End', 'campaigns']]) {
      fireEvent.keyDown(tab, { key })
      expect(onSection).toHaveBeenLastCalledWith(section)
    }
    expect(onSection).toHaveBeenCalledTimes(4)
    await screen.findByRole('heading', { name: 'Connect the provisioning companion' })
  })

  it('calls the companions buttons and has no second main area or empty stop', async () => {
    open({ [COMPANIONS]: () => json({ rows: [companion()] }) })
    const list = await screen.findByRole('group', { name: 'Provisioning companions' })
    await waitFor(() => expect(within(list).getByRole('button', { name: /macos-arm64 · 1\.2\.0/, pressed: true })).toBeTruthy())
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.queryByRole('main')).toBeNull()
    expect(screen.getByRole('list', { name: 'Provisioning progress' }).hasAttribute('tabindex')).toBe(false)
  })
})

describe('Prepare page Installer box', () => {
  it('keeps room for the whole box from the first moment', async () => {
    open({}, WINDOWS)
    const card = document.querySelector('.installer-app-card')!
    expect(card.getAttribute('aria-busy')).toBe('true')
    expect(document.querySelector('.firmware-provisioning-workspace')!.getAttribute('data-platform')).toBe('windows-x64')
    await screen.findByRole('heading', { name: 'Connect the provisioning companion' })
  })
})
