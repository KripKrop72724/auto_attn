import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Command, Device, DeviceUser, UserDeletionJob } from '../types'
import { UsersView } from './UsersWorkspace'

const REMOVED = 'This device was removed from ADD, so its users cannot be changed here. To change them, restore it first: Fleet, tab Removed, Restore.'
const DELETING = 'A deletion is running. People can be selected again when it ends.'

const device: Device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Islamabad',
  device_id: '1', display_name: 'ZONE-TEST-01', state: 'ONLINE', connected: true,
  firmware_version: '2.4.5', onboarding_generation: 2, last_onboarded_at: null,
  last_seen_at: '2026-08-12T10:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: {
    id: 1, serial: 'TEST0000001', expected_serial: 'TEST0000001', ip_address: '192.168.1.10',
    model: 'MB20', platform: 'ZLM60', online: true, connection_state: 'ONLINE', consecutive_failures: 0,
    consecutive_successes: 3, flap_count_15m: 0, last_transition_at: null, last_online_at: null,
    offline_since: null, stability_since: null, backoff_until: null, probe_latency_ms: 9,
    certification_state: 'CERTIFIED', certification_observations: 2,
    capabilities: { create_user: true, user_write: true, admin_lease: true, delete_user: true },
    snapshot_complete: true, writes_disabled_reason: null, user_count: 2, attendance_count: 10,
    device_time: null, device_time_sampled_at: null, drift_seconds: 0, last_reconcile_at: null, next_restart_at: null,
  },
}
const named = (connector_id: string, display_name: string): Device => ({ ...device, connector_id, display_name })
const readOnly: Device = { ...device, zkt: { ...device.zkt!, certification_state: 'READ_ONLY', writes_disabled_reason: 'DUPLICATE_SERIAL' } }

const user = (overrides: Partial<DeviceUser> = {}): DeviceUser => ({
  id: 1, user_key: 'user-one', uid: '7', user_id: '1007', display_name: 'Ayesha Khan',
  cnic_masked: '35202-1234567-1', cnic: '3520212345671', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, observed_at: '2026-08-12T08:00:00Z', machine_name_preview: 'Ayesha-3520212345671',
  current_command_state: null, read_only: false, ...overrides,
})
const command = (overrides: Partial<Command> = {}): Command => ({
  command_id: 'command-one', type: 'UPDATE_USER', status: 'QUEUED', user_id: '1007',
  created_at: '2026-08-12T10:00:00Z', expires_at: null, ...overrides,
})
const deletion: UserDeletionJob = {
  job_id: 'job-one', connector_id: 'connector-one', status: 'RUNNING', reason: 'Left the office',
  counts: { requested: 2, succeeded: 0, failed: 0, canceled: 0, expired: 0, pending: 2 },
  created_at: '2026-08-12T10:00:00Z', expires_at: '2026-08-13T10:00:00Z', started_at: null, completed_at: null, items: [],
}

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const later = () => {
  let send: (value: Response) => void = () => {}
  const promise = new Promise<Response>((resolve) => { send = resolve })
  return { promise, send: (value: Response) => act(async () => { send(value) }) }
}
type Reply = Response | Promise<Response> | undefined

/** `special` answers first; everything it leaves is a quiet machine with the given people. */
function stubApi(special: (path: string, method: string, params: URLSearchParams) => Reply = () => undefined, people: DeviceUser[] = [user()], shown: Device = device) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    const reply = special(url.pathname, init?.method || 'GET', url.searchParams)
    if (reply) return reply
    if (url.pathname === `/api/v1/devices/${shown.connector_id}`) return answer(shown)
    if (url.pathname.endsWith('/identity-conflicts')) return answer({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
    if (url.pathname.endsWith('/historical-identities')) return answer({ totals: { unresolved_events: 0 }, rows: [], unassigned_groups: [] })
    if (url.pathname.endsWith('/user-deletion-jobs/latest')) return answer({ job: null })
    if (url.pathname.endsWith('/users')) return answer({ rows: people, next_cursor: null })
    return answer({ rows: [] })
  })
  vi.stubGlobal('fetch', fetchMock)
  const calls = (part: string, method = 'GET') => fetchMock.mock.calls
    .filter(([input, init]) => String(input).includes(part) && (init?.method || 'GET') === method).length
  return { fetchMock, calls }
}

function Workspace({ devices = [device], id = 'connector-one', onSelect = () => {} }: { devices?: Device[]; id?: string; onSelect?: (id: string) => void }) {
  const toast = useToast()
  return <>
    <UsersView devices={devices} selectedDeviceId={id} onSelectDevice={onSelect} revision={0} toast={toast} refreshFleet={async () => {}} />
    {toast.toast && <div data-testid="toast">{toast.toast.text}</div>}
  </>
}

const row = (name: RegExp = /Ayesha Khan/) => screen.findByRole('article', { name })
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const pause = (ms: number) => act(async () => { await new Promise((resolve) => { window.setTimeout(resolve, ms) }) })
const selectionLine = () => document.querySelector('.users-selection-row > small')?.textContent

async function saveEdit() {
  fireEvent.click(button('Edit Ayesha Khan'))
  fireEvent.change(await screen.findByLabelText('Full canonical name'), { target: { value: 'Ayesha Noor' } })
  fireEvent.change(screen.getByLabelText(/Confirm administrator password/), { target: { value: 'test-password' } })
  fireEvent.click(button('Confirm operation'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

describe('after a change was saved', () => {
  it('marks the row at once and takes the mark away when the machine has answered', { timeout: 15_000 }, async () => {
    let status = 'RUNNING'
    const { calls } = stubApi((path, method) => {
      if (method === 'PATCH') return answer({ command: command(), user: user() })
      if (path.endsWith('/commands/command-one')) return answer(command({ status }))
      return undefined
    })
    render(<Workspace />)
    expect((await row()).textContent).not.toContain('Pending')
    const reads = calls('/users?')
    await saveEdit()
    expect((await row()).textContent).toContain('Pending')
    expect(button('Edit Ayesha Khan').disabled).toBe(true)
    expect(calls('/users?')).toBe(reads)
    status = 'SUCCEEDED'
    await waitFor(async () => expect((await row()).textContent).not.toContain('Pending'), { timeout: 6000 })
    expect(button('Edit Ayesha Khan').disabled).toBe(false)
  })

  it('leaves the row alone when the saved order is already finished', async () => {
    stubApi((_path, method) => method === 'PATCH' ? answer({ command: command({ status: 'SUCCEEDED' }), user: user() }) : undefined)
    render(<Workspace />)
    await row()
    await saveEdit()
    expect((await row()).textContent).not.toContain('Pending')
  })

  it('names the person in the message, before the list is read again', { timeout: 15_000 }, async () => {
    const list = later()
    let finished = false
    stubApi((path, method) => {
      if (method === 'PATCH') return answer({ command: command(), user: user() })
      if (path.endsWith('/commands/command-one')) { finished = true; return answer(command({ status: 'SUCCEEDED' })) }
      if (finished && path.endsWith('/users')) return list.promise
      return undefined
    })
    render(<Workspace />)
    await row()
    await saveEdit()
    await waitFor(() => expect(screen.getByTestId('toast').textContent).toBe('Update user (User 1007) is done. The machine confirmed it.'), { timeout: 6000 })
    await list.send(answer({ rows: [user()], next_cursor: null }))
  })
})

describe('Back while a change is still being saved', () => {
  async function saveAndHold() {
    fireEvent.change(await screen.findByLabelText('Full canonical name'), { target: { value: 'Ayesha Noor' } })
    fireEvent.change(screen.getByLabelText(/Confirm administrator password/), { target: { value: 'test-password' } })
    fireEvent.click(button('Confirm operation'))
  }

  it('leaves the address of the page that is open by then alone', async () => {
    window.history.replaceState(null, '', '/users/connector-one?user_id=1007')
    const saved = later()
    stubApi((_path, method) => method === 'PATCH' ? saved.promise : undefined)
    const view = render(<Workspace />)
    await saveAndHold()
    view.unmount()
    window.history.replaceState(null, '', '/attendance?user_id=1007&view=needs-review')
    await saved.send(answer({ command: command(), user: user() }))
    await pause(50)
    expect(`${window.location.pathname}${window.location.search}`).toBe('/attendance?user_id=1007&view=needs-review')
  })

  it('neither closes a window nor shows its card on the page of another machine', async () => {
    const saved = later()
    stubApi((_path, method) => method === 'PATCH' ? saved.promise : undefined)
    const two = named('connector-two', 'ZONE-TEST-02')
    const view = render(<Workspace devices={[device, two]} />)
    await row()
    fireEvent.click(button('Edit Ayesha Khan'))
    await saveAndHold()
    view.rerender(<Workspace devices={[device, two]} id="connector-two" />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await row()
    fireEvent.click(button('Edit Ayesha Khan'))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    await saved.send(answer({ command: command(), user: user() }))
    await pause(50)
    expect(screen.queryByRole('dialog')).toBeTruthy()
    expect(document.querySelector('.command-progress')).toBeNull()
    expect((await row()).textContent).not.toContain('Pending')
  })
})

describe('buttons that show their work', () => {
  it('says “Refreshing…” only after a press and cannot be pressed twice', async () => {
    const list = later()
    let held = false
    stubApi((path) => held && path.endsWith('/users') ? list.promise : undefined)
    render(<Workspace />)
    await row()
    held = true
    fireEvent.click(button('Refresh view'))
    expect(button('Refreshing…').disabled).toBe(true)
    expect(button('Refreshing…').getAttribute('aria-busy')).toBe('true')
    await list.send(answer({ rows: [user()], next_cursor: null }))
    await waitFor(() => expect(button('Refresh view').disabled).toBe(false))
  })

  it('sends one sync for two presses, and keeps its card off the page of another machine', async () => {
    const sync = later()
    const { calls } = stubApi((path) => path.endsWith('/users/refresh') ? sync.promise : undefined)
    const two = named('connector-two', 'ZONE-TEST-02')
    const view = render(<Workspace devices={[device, two]} />)
    await row()
    fireEvent.click(button('Sync from terminal'))
    fireEvent.click(button('Starting the sync…'))
    expect(button('Starting the sync…').disabled).toBe(true)
    view.rerender(<Workspace devices={[device, two]} id="connector-two" />)
    expect(await screen.findByRole('button', { name: 'Sync from terminal' })).toBeTruthy()
    await sync.send(answer(command({ type: 'REFRESH_USERS', user_id: null })))
    await pause(50)
    expect(document.querySelector('.command-progress')).toBeNull()
    expect(calls('/users/refresh', 'POST')).toBe(1)
  })

  it('sends one cancel for two presses, and keeps its card off the page of another machine', async () => {
    const cancelled = later()
    const running = { ...device, active_command: command() }
    const { calls } = stubApi((path) => path.endsWith('/cancel') ? cancelled.promise : undefined, [user()], running)
    const two = named('connector-two', 'ZONE-TEST-02')
    const view = render(<Workspace devices={[running, two]} />)
    await row()
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel before execution' }))
    fireEvent.click(button('Cancelling…'))
    expect(calls('/cancel', 'POST')).toBe(1)
    view.rerender(<Workspace devices={[running, two]} id="connector-two" />)
    await cancelled.send(answer(command({ status: 'CANCELLED' })))
    await pause(50)
    expect(document.querySelector('.command-progress')).toBeNull()
  })
})

describe('the line above the list', () => {
  it('says the order, and why the sync is off while the machine is offline', async () => {
    stubApi()
    const view = render(<Workspace />)
    await row()
    expect(document.getElementById('directory-note')?.textContent).toBe('1 loaded · changes apply only to ZONE-TEST-01 · in the order they were added')
    view.unmount()
    const offline = { ...device, state: 'OFFLINE', connected: false }
    stubApi(undefined, [user()], offline)
    render(<Workspace devices={[offline]} />)
    await row()
    expect(document.getElementById('directory-note')?.textContent).toContain('in the order they were added · Sync is off: the terminal is not connected.')
    expect(button('Sync from terminal').getAttribute('aria-describedby')).toBe('directory-note')
  })
})

describe('the reason of grey boxes and buttons', () => {
  const openMenu = async () => {
    fireEvent.click(button('More actions for Ayesha Khan'))
    return screen.findByRole('group', { name: 'Actions for Ayesha Khan' })
  }

  it('gives the reason of the machine, not of the person, and says it once more nowhere', async () => {
    stubApi(undefined, [user({ read_only: true })], readOnly)
    render(<Workspace devices={[readOnly]} />)
    const person = await row()
    const reason = 'Another device in ADD already uses this serial number. Open this device in Fleet to see what to do.'
    expect(button('Edit Ayesha Khan').title).toBe(reason)
    expect((person.querySelector('.user-select-hit') as HTMLElement).title).toBe(reason)
    expect(selectionLine()).toBe(reason)
    const menu = await openMenu()
    expect(within(menu).getByRole('button', { name: 'Delete Ayesha Khan' }).textContent).toContain(reason)
    expect(within(menu).queryByText(/Edit is off/)).toBeNull()
    expect(screen.queryByText('This record is read-only.')).toBeNull()
  })

  it('says in the menu why Edit is off when nothing else there says it', async () => {
    const noEdit = { ...device, zkt: { ...device.zkt!, capabilities: { create_user: true, user_write: false, admin_lease: true, delete_user: true } } }
    stubApi(undefined, [user()], noEdit)
    render(<Workspace devices={[noEdit]} />)
    await row()
    expect(within(await openMenu()).getByText(/^Edit is off\. /).textContent).toBe(`Edit is off. ${button('Edit Ayesha Khan').title}`)
  })

  it('says that a deletion is running instead of “0 selected of …”', async () => {
    stubApi((path) => path.includes('/user-deletion-jobs') ? answer({ job: deletion }) : undefined)
    render(<Workspace />)
    await row()
    await waitFor(() => expect(selectionLine()).toBe(DELETING))
    expect(within(await openMenu()).getByRole('button', { name: 'Delete Ayesha Khan' }).textContent).toContain('Users are being deleted on this machine right now.')
  })

  it('still counts where people can be ticked', async () => {
    stubApi()
    render(<Workspace />)
    await row()
    expect(selectionLine()).toContain('0 selected of 1 eligible')
    expect((await row()).querySelector('.user-select-hit')?.hasAttribute('title')).toBe(false)
  })
})

describe('a removed machine', () => {
  it.each([
    ['', {}],
    [' that was a backup', { redundancy: { role: 'BACKUP', primary: { connector_id: 'connector-two', display_name: 'ZONE-TEST-02' } } }],
    [' whose serial number was never confirmed', { zkt: { ...device.zkt!, terminal_binding_state: 'SERIAL_CONFIRMATION_REQUIRED', writes_disabled_reason: 'TERMINAL_SERIAL_CONFIRMATION_REQUIRED' } }],
  ])('switches changes off and says how to bring it back%s', async (_case, extra) => {
    const removed = { ...device, connected: false, state: 'OFFLINE', removed_at: '2026-08-11T10:00:00Z', ...extra } as Device
    stubApi(undefined, [user()], removed)
    render(<Workspace devices={[]} />)
    await row()
    expect(button(/Add user/).disabled).toBe(true)
    expect(button('Edit Ayesha Khan').disabled).toBe(true)
    expect(button('Edit Ayesha Khan').title).toBe(REMOVED)
    const note = screen.getByText('Users of this machine cannot be changed from ADD right now.').closest('.capability-banner') as HTMLElement
    expect(note.textContent).toContain(REMOVED)
    expect(within(note).getByText('Removed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Confirm terminal serial/ })).toBeNull()
  })

  it('says it in a window that was already open', async () => {
    let shown: Device = device
    stubApi((path) => path === '/api/v1/devices/connector-one' ? answer(shown) : undefined)
    const view = render(<Workspace />)
    await row()
    fireEvent.click(button('Edit Ayesha Khan'))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).not.toContain(REMOVED)
    shown = { ...device, removed_at: '2026-08-11T10:00:00Z' }
    fireEvent.click(button('Refresh view'))
    await waitFor(() => expect(dialog.textContent).toContain(REMOVED))
    view.unmount()
  })
})

describe('a person without a name', () => {
  it('has words in the row and asks only for the user ID before deleting', async () => {
    stubApi(undefined, [user({ display_name: '', user_id: '2' })])
    render(<Workspace />)
    const person = await row(/No name on the terminal, user 2/)
    expect(within(person).getByText('No name on the terminal')).toBeTruthy()
    expect(person.querySelector('.avatar')?.textContent).toBe('?')
    fireEvent.click(button('More actions for user 2'))
    fireEvent.click(await screen.findByRole('button', { name: 'Delete user 2' }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByRole('heading', { name: 'No name on the terminal' })).toBeTruthy()
    expect(within(dialog).getByLabelText('Type “2”')).toBeTruthy()
  })
})

describe('the link from Attendance', () => {
  it('stays closed after a reload once the window was closed, and keeps the list', async () => {
    window.history.replaceState({ idx: 3 }, '', '/users/connector-one?user_id=1007')
    stubApi()
    const view = render(<Workspace />)
    await screen.findByRole('dialog')
    fireEvent.click(button('Cancel'))
    expect(window.location.search).toBe('')
    expect(window.location.pathname).toBe('/users/connector-one')
    expect(window.history.state).toEqual({ idx: 3 })
    view.rerender(<Workspace />)
    await pause(350)
    expect((screen.getByLabelText(/Search user name/) as HTMLInputElement).value).toBe('1007')
    expect(await row()).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    view.unmount()
    render(<Workspace />)
    await row()
    await pause(50)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('brings the right person into view, once', async () => {
    const scrolled: Element[] = []
    const before = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    try {
      window.history.replaceState(null, '', '/users/connector-one?user_id=100')
      stubApi(undefined, [user({ read_only: true }), user({ id: 2, user_key: 'user-two', user_id: '100', display_name: 'Bilal Dar', read_only: true })])
      const view = render(<Workspace />)
      expect((await screen.findByTestId('toast')).textContent).toContain('The CNIC for Bilal Dar cannot be added right now.')
      view.rerender(<Workspace />)
      expect(scrolled.map((element) => element.getAttribute('aria-label'))).toEqual(['Bilal Dar, user 100'])
    } finally {
      if (before) Element.prototype.scrollIntoView = before
      else delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })
})

describe('a click on a tab', () => {
  async function scrollsAfterClick(panelTop: number) {
    const scrolled: Element[] = []
    const before = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = this.id.startsWith('users-panel-') ? panelTop : 56
      return { top, bottom: top + 45, left: 0, right: 100, width: 100, height: 45, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
    try {
      stubApi()
      render(<Workspace />)
      await row()
      fireEvent.click(screen.getByRole('tab', { name: /Identity review/ }))
      await pause(60)
      return scrolled.map((element) => element.id)
    } finally {
      if (before) Element.prototype.scrollIntoView = before
      else delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  }

  it('leaves the page where it is', async () => {
    expect(await scrollsAfterClick(117)).toEqual([])
  })

  it('moves only when the top of the new part is hidden behind the tabs', async () => {
    expect(await scrollsAfterClick(-200)).toEqual(['users-panel-identity'])
  })
})

describe('notes when ADD could not read something', () => {
  it('says that a link leads to no machine', async () => {
    stubApi((path) => path === '/api/v1/devices/connector-one' ? answer({ detail: 'Device not found.' }, 404) : undefined)
    const two = named('connector-two', 'ZONE-TEST-02')
    const view = render(<Workspace devices={[two]} />)
    const text = 'ADD has no device at that link. Choose another terminal.'
    expect((await screen.findByRole('alert')).textContent).toBe(text)
    expect(screen.getByRole('heading', { name: 'Choose a terminal to manage its users' })).toBeTruthy()
    view.rerender(<Workspace devices={[two]} id="connector-two" />)
    await waitFor(() => expect(screen.queryByText(text)).toBeNull())
  })

  it('says when it could not check for a running deletion, with one Retry', async () => {
    let failing = true
    stubApi((path) => failing && path.endsWith('/user-deletion-jobs/latest') ? answer({ detail: 'Try later.' }, 503) : undefined)
    render(<Workspace />)
    const text = 'ADD could not check if people are being deleted from this machine.'
    expect(await screen.findByText(text)).toBeTruthy()
    failing = false
    fireEvent.click(button('Retry'))
    await pause(100)
    expect(screen.queryByText(text)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shows one note, not two, when the machine status fails too', async () => {
    stubApi((path) => path.endsWith('/user-deletion-jobs/latest') || path === '/api/v1/devices/connector-one' ? answer({ detail: 'Try later.' }, 503) : undefined)
    render(<Workspace />)
    expect(await screen.findByText('Live terminal status is temporarily unavailable.')).toBeTruthy()
    await pause(50)
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
  })
})

/** A browser ignores focus() on something that is not shown yet; a test page does not know that rule. */
function ignoreFocusOnHiddenLayers() {
  const focus = HTMLElement.prototype.focus
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    if (this.closest<HTMLElement>('.anchored-layer')?.style.visibility === 'hidden') return
    focus.call(this, options)
  })
}
const touchScreen = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)', addEventListener: () => {}, removeEventListener: () => {} }))

describe('the machine list with the keyboard', () => {
  const machines = [named('main', 'ZONE-TEST-01'), named('backup', 'ZONE-TEST-01-DUP'), named('other', 'ZONE-HALL-09')]
  const searchBox = () => screen.getByPlaceholderText('Search terminal, zone, or serial') as HTMLInputElement
  const type = (value: string) => { fireEvent.change(searchBox(), { target: { value } }); fireEvent.keyDown(searchBox(), { key: 'Enter' }) }

  it('has the cursor in the search box when the list opens by itself', async () => {
    ignoreFocusOnHiddenLayers()
    stubApi()
    render(<Workspace devices={machines} id="" />)
    await waitFor(() => expect(document.activeElement).toBe(searchBox()))
  })

  it('on a touch screen only the button puts the cursor there', async () => {
    ignoreFocusOnHiddenLayers()
    touchScreen()
    stubApi()
    render(<Workspace devices={machines} id="" />)
    await pause(30)
    expect(document.activeElement).not.toBe(searchBox())
    fireEvent.click(button('Select terminal'))
    fireEvent.click(button('Select terminal'))
    await waitFor(() => expect(document.activeElement).toBe(searchBox()))
  })

  it('opens the only one left with Enter and goes back to the button', async () => {
    const onSelect = vi.fn()
    stubApi()
    render(<Workspace devices={machines} id="" onSelect={onSelect} />)
    type('')
    expect(onSelect).not.toHaveBeenCalled()
    type('hall')
    expect(onSelect.mock.calls).toEqual([['other']])
    expect(screen.queryByRole('listbox')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(button('Select terminal')))
  })

  it('takes the full name, also when a backup has nearly the same one', () => {
    const onSelect = vi.fn()
    stubApi()
    render(<Workspace devices={machines} id="" onSelect={onSelect} />)
    type(' zone-test-01 ')
    expect(onSelect.mock.calls).toEqual([['main']])
  })

  it('only goes into the list when several are left', async () => {
    const onSelect = vi.fn()
    stubApi()
    render(<Workspace devices={machines} id="" onSelect={onSelect} />)
    await pause(20)
    type('zone-test')
    expect(onSelect).not.toHaveBeenCalled()
    const options = screen.getAllByRole('option')
    expect(document.activeElement).toBe(options[0])
    fireEvent.click(options[1])
    expect(onSelect.mock.calls).toEqual([['backup']])
    await waitFor(() => expect(document.activeElement).toBe(button('Select terminal')))
  })
})

describe('the “…” menu with the keyboard', () => {
  it('starts on its first usable entry, keeps Tab inside and gives the place back', async () => {
    ignoreFocusOnHiddenLayers()
    stubApi(undefined, [user({ privilege: 14 })])
    render(<Workspace />)
    await row()
    const more = button('More actions for Ayesha Khan')
    fireEvent.click(more)
    const past = await screen.findByRole('button', { name: 'Past CNICs of Ayesha Khan' })
    await waitFor(() => expect(document.activeElement).toBe(past))
    fireEvent.keyDown(past, { key: 'Tab' })
    expect(document.activeElement).toBe(past)
    fireEvent.keyDown(past, { key: 'Escape' })
    expect(screen.queryByRole('group', { name: 'Actions for Ayesha Khan' })).toBeNull()
    expect(document.activeElement).toBe(more)
  })

  it('goes round between the first and the last entry', async () => {
    stubApi()
    render(<Workspace />)
    await row()
    fireEvent.click(button('More actions for Ayesha Khan'))
    const first = await screen.findByRole('button', { name: 'Enrollment access for Ayesha Khan' })
    const last = button('Delete Ayesha Khan')
    await waitFor(() => expect(document.activeElement).toBe(first))
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
  })
})
