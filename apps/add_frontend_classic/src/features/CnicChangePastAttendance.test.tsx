import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, DeviceUser } from '../types'
import {
  PAST_ATTENDANCE_CHOICE_AFTER_MS, PAST_ATTENDANCE_CLOSE_MS, PAST_ATTENDANCE_PREVIEW_DELAY_MS,
} from './CnicChangePastAttendance'
import { UserOperationDialog } from './Users'

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Swat',
  device_id: '1', display_name: 'LF-ZONE-SWAT-01', state: 'ONLINE', connected: true,
  firmware_version: '2.8.2', onboarding_generation: 2, last_onboarded_at: null,
  last_seen_at: '2026-12-04T05:00:00Z', current_activity: 'Live capture', last_error_code: null,
  zkt: { serial: 'PGB1261300035', capabilities: { user_write: true, name_bytes: 24 }, certification_state: 'CERTIFIED', snapshot_complete: true },
} as unknown as Device

const user = (overrides: Partial<DeviceUser> = {}): DeviceUser => ({
  id: 1, user_key: 'user-one', uid: '7', user_id: '1034', display_name: 'Hamid Khan',
  cnic_masked: '35202-1234567-8', cnic: '3520212345678', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, observed_at: '2026-12-04T04:00:00Z', machine_name_preview: 'Hamid Khan-3520212345678',
  current_command_state: null, read_only: false, ...overrides,
})

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const command = { command_id: 'command-one', type: 'UPDATE_USER', status: 'QUEUED', created_at: '2026-12-04T05:00:00Z', expires_at: null }
const previewAnswer = (overrides: Record<string, unknown> = {}) => ({
  total: 212, in_oracle: 208, first_at: '2026-03-03T04:10:00Z', last_at: '2026-12-01T04:00:00Z',
  new_cnic_in_hr: true, old_cnic_in_hr: false, other_devices: [], oracle_ready: true, ...overrides,
})

type Handler = (init?: RequestInit) => Response | Promise<Response>

function stubFetch({ preview, summary, patch }: { preview?: Handler; summary?: Handler; patch?: Handler } = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.endsWith('/cnic-change-preview')) return (preview || (() => response(previewAnswer())))(init)
    if (path.endsWith('/api/v2/cnic-changes/summary')) return (summary || (() => response({ oracle_ready: true })))(init)
    if (init?.method === 'PATCH' || init?.method === 'POST') return (patch || (() => response({ user: user(), command })))(init)
    return response({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const calls = (fetchMock: ReturnType<typeof stubFetch>, suffix: string) =>
  fetchMock.mock.calls.filter(([input]) => String(input).endsWith(suffix))
const bodyOf = (entry: unknown[]) => JSON.parse(String((entry[1] as RequestInit).body))

function Harness({ state }: { state: Parameters<typeof UserOperationDialog>[0]['state'] }) {
  const toast = useToast()
  return <UserOperationDialog state={state} device={device} onClose={() => {}} onCommand={() => {}} toast={toast} />
}

// The real timer, kept from before a test swaps in the fake clock.
const realTimeout = globalThis.setTimeout
/** Moves the fake clock, then lets answered requests reach the screen. */
const settle = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await new Promise((resolve) => realTimeout(resolve, 0))
    await new Promise((resolve) => realTimeout(resolve, 0))
  })
}

const NEW_CNIC = '3520212345671'
// The saved CNIC of the test person: 35202-1234567-8.
const SAVED_CNIC = '3520212345678'
const ORACLE_NOT_READY = 'Oracle is not ready to correct past attendance yet. CNIC changes are still saved, and the past attendance is corrected by itself once Oracle is ready.'
const PAST_ATTENDANCE_OFF = 'Correcting past attendance is switched off on this dashboard. CNIC changes are still saved, but past attendance stays as it is until this is switched on again.'
const PAST_ATTENDANCE_NOT_NOW = 'Past attendance cannot be corrected right now. CNIC changes are still saved.'
// Another CNIC than the saved one, with the same last four digits: a wrong digit early in the number was corrected.
const CORRECTED_CNIC = '3520112345678'
const SAME_AS_SAVED = 'This is the CNIC already saved for this person, so nothing changes.'
/** The person as a dashboard from before CNICs were shown in full sends them: stars, and no plain digits. */
const starredUser = () => user({ cnic_masked: '*****-****567-8', cnic: undefined, machine_name_preview: 'Hamid Khan-*****-****567-8' })
const radios = () => screen.queryAllByRole('radio')
/** The words as drawn on screen: without what only a screen reader hears. */
const seen = (node: Element | null | undefined) => {
  const copy = node?.cloneNode(true) as Element | undefined
  copy?.querySelectorAll('.sr-only').forEach((part) => part.remove())
  return copy?.textContent || ''
}
/** The preview as zk_add/cnic_change_api.py answers it. */
const dashboardPreview = (overrides: Record<string, unknown> = {}) => ({
  current_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1',
  punches: { total: 0, in_oracle: 0, first_at: null, last_at: null },
  oracle_ready: true, new_cnic_in_hr: true, old_cnic_in_hr: false, other_devices: [], active_job: null, ...overrides,
})
/** This person's earlier change, as the job JSON the preview carries in `active_job`. */
const earlierJob = (overrides: Record<string, unknown> = {}) => ({
  job_id: 'job-early', connector_id: 'connector-one', device_name: 'LF-ZONE-SWAT-01', terminal_serial: 'PGB1261300035',
  user: { user_key: 'user-one', user_id: '1034', display_name: 'Hamid Khan' },
  old_cnic_masked: '35202-1234111-2', new_cnic_masked: '35202-1234567-8',
  source: 'TERMINAL', status: 'AWAITING_DECISION', status_text: 'Waiting for your decision',
  detail_text: 'The CNIC was changed on the machine. Choose what to do with past attendance.',
  decision: 'PENDING', decided_by: null, decided_at: null, from_date: null,
  counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 }, progress_percent: 0,
  oracle: { new_cnic_in_hr: null, old_cnic_in_hr: null, old_employee_days: 0 }, waiting: null,
  created_at: '2026-12-04T04:00:00Z', created_by: 'terminal', started_at: null, finished_at: null, updated_at: '2026-12-04T04:00:00Z',
  can: { decide: true, pause: false, resume: false, retry: false }, ...overrides,
})
const unchangedRefusal = () => response({ detail: { code: 'CNIC_UNCHANGED', message: 'This person already has this CNIC.' } }, 409)
/** True when `first` comes before `second` on the page. */
const before = (first: Element, second: Element) => Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING)
const cnicField = () => screen.getByLabelText(/^Replacement CNIC/) as HTMLInputElement
const typeCnic = (value: string) => fireEvent.change(cnicField(), { target: { value } })
const block = () => screen.queryByRole('region', { name: 'Past attendance' })
const save = async () => {
  fireEvent.change(screen.getByLabelText('Confirm administrator password'), { target: { value: 'test-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm operation' }))
  await settle()
}

describe('Past attendance in the edit user form', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('appears only when a full replacement CNIC is typed for a person who already has one', async () => {
    const fetchMock = stubFetch()
    const view = render(<Harness state={{ mode: 'edit', user: user() }} />)
    expect(block()).toBeNull()
    typeCnic('352021234567')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()).toBeNull()
    expect(calls(fetchMock, '/cnic-change-preview')).toHaveLength(0)
    typeCnic(NEW_CNIC)
    expect(block()).not.toBeNull()
    view.unmount()

    // A first CNIC is not a change: those punches were never sent.
    render(<Harness state={{ mode: 'edit', user: user({ cnic_available: false, cnic_masked: null, identity_complete: false }) }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()).toBeNull()
    cleanup()

    render(<Harness state={{ mode: 'create' }} />)
    fireEvent.change(screen.getByLabelText('CNIC'), { target: { value: NEW_CNIC } })
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()).toBeNull()
    expect(calls(fetchMock, '/cnic-change-preview')).toHaveLength(0)
  })

  it('waits for typing to pause, asks once, and keeps the CNIC out of the address', async () => {
    const fetchMock = stubFetch()
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic('3520212345670')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS - 100)
    expect(calls(fetchMock, '/cnic-change-preview')).toHaveLength(0)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS - 100)
    expect(calls(fetchMock, '/cnic-change-preview')).toHaveLength(0)
    await settle(100)
    const sent = calls(fetchMock, '/cnic-change-preview')
    expect(sent).toHaveLength(1)
    expect(String(sent[0][0])).toBe('/api/v2/devices/connector-one/users/user-one/cnic-change-preview')
    expect((sent[0][1] as RequestInit).method).toBe('POST')
    expect(bodyOf(sent[0])).toEqual({ cnic: NEW_CNIC })
    expect(fetchMock.mock.calls.some(([input]) => /\d{13}/.test(String(input)))).toBe(false)

    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC, the first on 03-Mar-2026. 208 are already in Oracle.')
    expect(screen.getByText('HR already has the new CNIC.')).toBeTruthy()
    await settle(2_000)
    expect(calls(fetchMock, '/cnic-change-preview')).toHaveLength(1)
  })

  it('drops the answer for a CNIC that was typed over', async () => {
    const answers: Array<(value: Response) => void> = []
    const signals: AbortSignal[] = []
    stubFetch({
      preview: (init) => new Promise<Response>((resolve) => {
        signals.push(init?.signal as AbortSignal)
        answers.push(resolve)
      }),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic('3520212345670')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(signals).toHaveLength(1)
    typeCnic(NEW_CNIC)
    expect(signals[0].aborted).toBe(true)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(signals).toHaveLength(2)
    answers[1](response(previewAnswer({ total: 7, in_oracle: 7 })))
    await settle()
    answers[0](response(previewAnswer({ total: 999, in_oracle: 1 })))
    await settle()
    expect(block()?.textContent).toContain('7 punches are saved under the current CNIC')
    expect(block()?.textContent).not.toContain('999')
  })

  it('keeps the punch count on screen while another typed CNIC is checked, and when that check fails', async () => {
    let fail = false
    stubFetch({ preview: () => (fail ? response({ detail: 'down' }, 503) : response(previewAnswer())) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic('3520212345670')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC')
    fail = true
    typeCnic(NEW_CNIC)
    // The count belongs to the current CNIC, so it stays; only the HR check starts again.
    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC')
    expect(screen.getByText('Checking the new CNIC…')).toBeTruthy()
    expect(screen.queryByText('HR already has the new CNIC.')).toBeNull()
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC')
    expect(block()?.textContent).toContain('The new CNIC could not be checked right now. You can still save.')
    expect(screen.queryByText('Checking the new CNIC…')).toBeNull()
  })

  it('warns, without blocking, when HR does not know the new CNIC', async () => {
    const fetchMock = stubFetch({ preview: () => response(previewAnswer({ new_cnic_in_hr: false })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    const warning = screen.getByText('HR does not have the new CNIC yet.').closest('[role="note"]')
    expect(warning?.textContent).toContain('The punches will wait in Oracle until HR adds this CNIC. You can still save.')
    expect(warning?.className).toContain('pattern-waiting')
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[]).past_attendance).toBe('UPDATE')
  })

  it('says so calmly when Oracle could not be asked', async () => {
    stubFetch({ preview: () => response(previewAnswer({ new_cnic_in_hr: null, old_cnic_in_hr: null })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText(/Oracle could not be asked just now, so it is not known yet whether HR has the new CNIC\. You can still save\./)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/belongs to another employee/)).toBeNull()
  })

  it('tells about the other employee in HR and the other machines', async () => {
    stubFetch({
      preview: () => response(previewAnswer({
        old_cnic_in_hr: true,
        other_devices: [{ connector_id: 'c2', device_name: 'LF-ZONE-SWAT-02' }, { connector_id: 'c3', device_name: 'BLD9-01' }],
      })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('Also change it on: LF-ZONE-SWAT-02, BLD9-01.')
    // The warning sits right above the choice and says which answer fits which case.
    const warning = screen.getByText('The current CNIC belongs to another employee in HR.').closest('[role="note"]') as HTMLElement
    expect(warning.className).toContain('pattern-waiting')
    expect(warning.textContent).toBe('The current CNIC belongs to another employee in HR. If that employee used this user ID before, choose “A different person now uses this ID”. If the old CNIC was simply typed wrong, keep “Same person”; HR then has to correct that employee’s days (HR calls this a punch resync).')
    expect(warning.nextElementSibling).toBe(screen.getByRole('group', { name: 'Is this still the same person?' }))
    // The default stays as it is: the warning informs, it does not decide.
    expect((screen.getByRole('radio', { name: 'Same person. Also correct past attendance' }) as HTMLInputElement).checked).toBe(true)
  })

  it('keeps the other-employee warning while another CNIC is checked and when Oracle cannot be asked again', async () => {
    let oracleDown = false
    stubFetch({ preview: () => response(previewAnswer(oracleDown ? { old_cnic_in_hr: null, new_cnic_in_hr: null } : { old_cnic_in_hr: true })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic('3520212345670')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText('The current CNIC belongs to another employee in HR.')).toBeTruthy()
    oracleDown = true
    typeCnic(NEW_CNIC)
    expect(screen.getByText('The current CNIC belongs to another employee in HR.')).toBeTruthy()
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    // It is a fact about the current CNIC, which did not change. Whether HR has both
    // CNICs is not known now, so nobody is called another employee.
    expect(screen.getByText('HR has an employee with the current CNIC.')).toBeTruthy()
    expect(screen.queryByText(/another employee/)).toBeNull()
  })

  it('offers the choice as two radio cards and sends the chosen value with the edit', async () => {
    const fetchMock = stubFetch()
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    const same = screen.getByRole('radio', { name: 'Same person. Also correct past attendance' }) as HTMLInputElement
    const different = screen.getByRole('radio', { name: 'A different person now uses this ID. Leave past attendance as it is' }) as HTMLInputElement
    expect(same.checked).toBe(true)
    expect(different.checked).toBe(false)
    expect(screen.getByText('The 212 punches move to the new CNIC, in the dashboard and in Oracle.')).toBeTruthy()

    fireEvent.click(different)
    expect(different.checked).toBe(true)
    await save()
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[]
    expect(String(patch[0])).toBe('/api/v2/devices/connector-one/users/user-one')
    expect(bodyOf(patch)).toMatchObject({ cnic: NEW_CNIC, past_attendance: 'KEEP', display_name: 'Hamid Khan', expected_version: 3 })
  })

  it('saves a new CNIC only once the question about past attendance is on the form, and sends UPDATE by default', async () => {
    const fetchMock = stubFetch()
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    // The password is there first, as when the browser fills it in.
    fireEvent.change(screen.getByLabelText('Confirm administrator password'), { target: { value: 'test-password' } })
    typeCnic(NEW_CNIC)
    const confirm = screen.getByRole('button', { name: 'Confirm operation' }) as HTMLButtonElement
    expect(radios()).toHaveLength(0)
    expect(confirm.disabled).toBe(true)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(radios()).toHaveLength(2)
    expect(confirm.disabled).toBe(false)
    fireEvent.click(confirm)
    await settle()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[]).past_attendance).toBe('UPDATE')
  })

  it('leaves past_attendance out when the CNIC is not being replaced', async () => {
    const fetchMock = stubFetch()
    const view = render(<Harness state={{ mode: 'edit', user: user() }} />)
    fireEvent.change(screen.getByLabelText('Full canonical name'), { target: { value: 'Hamid A. Khan' } })
    await save()
    let sent = bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])
    expect(sent).not.toHaveProperty('past_attendance')
    expect(sent).not.toHaveProperty('cnic')
    view.unmount()
    fetchMock.mockClear()

    render(<Harness state={{ mode: 'edit', user: user({ cnic_available: false, cnic_masked: null, identity_complete: false }) }} />)
    typeCnic(NEW_CNIC)
    await save()
    sent = bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])
    expect(sent.cnic).toBe(NEW_CNIC)
    expect(sent).not.toHaveProperty('past_attendance')
  })

  it('opens with the count still loading, then shows the choice with the answer, and never moves it afterwards', async () => {
    const answers: Array<(value: Response) => void> = []
    stubFetch({ preview: () => new Promise<Response>((resolve) => { answers.push(resolve) }) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic('3520212345670')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    // While the punches are counted: the heading and a placeholder, no choice yet.
    expect(block()).not.toBeNull()
    expect(screen.getByText('Counting the punches saved under the current CNIC…')).toBeTruthy()
    expect(radios()).toHaveLength(0)

    answers[0](response(previewAnswer({ new_cnic_in_hr: false, other_devices: ['LF-ZONE-SWAT-02'] })))
    await settle()
    expect(radios()).toHaveLength(2)
    const choice = screen.getByRole('group', { name: 'Is this still the same person?' })
    // What is known about the current CNIC is above the choice…
    expect(before(screen.getByText(/are saved under the current CNIC/), choice)).toBe(true)
    expect(before(screen.getByText(/Also change it on:/), choice)).toBe(true)
    // …and what changes with every typed CNIC is below it, so it cannot push the choice.
    expect(before(choice, screen.getByText('HR does not have the new CNIC yet.'))).toBe(true)

    typeCnic(NEW_CNIC)
    // Another CNIC is being checked: the choice and the count stay where they are.
    expect(radios()).toHaveLength(2)
    expect(screen.getByRole('group', { name: 'Is this still the same person?' })).toBe(choice)
    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC')
    expect(before(choice, screen.getByText('Checking the new CNIC…'))).toBe(true)
    expect(screen.queryByText('HR does not have the new CNIC yet.')).toBeNull()
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    answers[1](response(previewAnswer()))
    await settle()
    expect(before(choice, screen.getByText('HR already has the new CNIC.'))).toBe(true)
    expect(screen.queryByText('Checking the new CNIC…')).toBeNull()
  })

  it('does not keep the choice back when the count is slow', async () => {
    const fetchMock = stubFetch({ preview: () => new Promise<Response>(() => {}) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS + PAST_ATTENDANCE_CHOICE_AFTER_MS - 1)
    expect(radios()).toHaveLength(0)
    await settle(1)
    expect(radios()).toHaveLength(2)
    expect((screen.getByRole('radio', { name: 'Same person. Also correct past attendance' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText('Counting the punches saved under the current CNIC…')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'A different person now uses this ID. Leave past attendance as it is' }))
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[]).past_attendance).toBe('KEEP')
  })

  it('closes with its content still in place, hidden from assistive technology, then removes it', async () => {
    stubFetch()
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(radios()).toHaveLength(2)
    typeCnic(NEW_CNIC.slice(0, 12))
    // Still drawn for the closing animation, but out of reach.
    expect(block()).toBeNull()
    expect(radios()).toHaveLength(0)
    const inner = document.querySelector('.cnic-change-block-inner') as HTMLElement
    expect(inner.getAttribute('aria-hidden')).toBe('true')
    expect(inner.hasAttribute('inert')).toBe(true)
    expect(inner.querySelector('.cnic-change-past')).not.toBeNull()
    expect(document.querySelector('.cnic-change-block')?.className).not.toContain('is-open')
    await settle(PAST_ATTENDANCE_CLOSE_MS)
    expect(inner.querySelector('.cnic-change-past')).toBeNull()
    // Typing the digit again opens it at once, with what was known.
    typeCnic(NEW_CNIC)
    expect(radios()).toHaveLength(2)
    expect(inner.hasAttribute('inert')).toBe(false)
  })

  it('still warns about a new CNIC that HR does not know, and names the other machines, when no punches are saved', async () => {
    stubFetch({
      preview: () => response(previewAnswer({
        total: 0, in_oracle: 0, first_at: null, last_at: null, new_cnic_in_hr: false, other_devices: ['LF-ZONE-SWAT-02'],
      })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText('No punches are saved under the current CNIC on this machine, so nothing moves now.')).toBeTruthy()
    // The one check that catches a mistyped CNIC is not dropped.
    const warning = screen.getByText('HR does not have the new CNIC yet.').closest('[role="note"]')
    expect(warning?.textContent).toContain('New punches will wait in Oracle until HR adds this CNIC. You can still save.')
    expect(warning?.className).toContain('pattern-waiting')
    expect(block()?.textContent).toContain('Also change it on: LF-ZONE-SWAT-02.')
    expect(radios()).toHaveLength(2)
  })

  it('does not claim "no punches" for the CNIC already saved when an answer says so in a field of its own', async () => {
    // The dashboard refuses the saved CNIC outright (409; see the test further
    // down). An answer that carries `same_cnic` instead is read the same way.
    const fetchMock = stubFetch({ preview: () => response(previewAnswer({ total: 0, in_oracle: 0, first_at: null, last_at: null, same_cnic: true, new_cnic_in_hr: false })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(SAVED_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText('This is the CNIC already saved for this person, so there is no past attendance to correct.')).toBeTruthy()
    expect(screen.queryByText(/^No punches are saved under the current CNIC/)).toBeNull()
    expect(screen.queryByText('HR does not have the new CNIC yet.')).toBeNull()
    expect(radios()).toHaveLength(0)
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])).not.toHaveProperty('past_attendance')
  })

  it('takes another CNIC that ends in the same four digits for the change it is: every answer is about a CNIC that is not the saved one', async () => {
    // The answer of zk_add/cnic_change_api.py: it never says `same_cnic`,
    // because it refuses the saved CNIC before it counts anything.
    const fetchMock = stubFetch({
      preview: () => response(dashboardPreview({ punches: { total: 40, in_oracle: 40, first_at: '2026-11-01T04:10:00Z', last_at: '2026-12-01T04:00:00Z' } })),
    })
    const view = render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(CORRECTED_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('40 punches are saved under the current CNIC')
    expect(radios()).toHaveLength(2)
    expect(screen.getByText('HR already has the new CNIC.')).toBeTruthy()
    // Nothing about "the same CNIC": the dashboard has ruled that out.
    expect(screen.queryByText(SAME_AS_SAVED)).toBeNull()
    expect(document.querySelector('.cnic-change-block')?.textContent).not.toMatch(/last four digits|same CNIC|CNIC already saved/)
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])).toMatchObject({ cnic: CORRECTED_CNIC, past_attendance: 'UPDATE' })
    view.unmount()

    // No punches under the current CNIC: said outright, not as "either… or…".
    stubFetch({ preview: () => response(dashboardPreview({ new_cnic_in_hr: null, old_cnic_in_hr: null })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(CORRECTED_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText('No punches are saved under the current CNIC on this machine, so nothing moves now.')).toBeTruthy()
    expect(document.querySelector('.cnic-change-block')?.textContent).not.toMatch(/last four digits|same CNIC|CNIC already saved/)
    // It is a new CNIC, so what is known about it in HR is still said.
    expect(screen.getByText(/Oracle could not be asked just now, so it is not known yet whether HR has the new CNIC\./)).toBeTruthy()
    expect(radios()).toHaveLength(2)
  })

  it('knows the saved CNIC itself: when the dashboard could not be asked, only that exact CNIC is called "already saved"', async () => {
    let fail = true
    stubFetch({ preview: () => (fail ? response({ detail: 'down' }, 503) : response(previewAnswer())) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    // The same last four digits, but another CNIC: it is a change, and nothing says otherwise.
    typeCnic(CORRECTED_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(radios()).toHaveLength(2)
    expect(block()?.textContent).toContain('You can still save.')
    expect(document.querySelector('.cnic-change-block')?.textContent).not.toMatch(/last four digits|same CNIC|CNIC already saved/)
    // The saved CNIC typed again: said outright, without guessing from its last digits.
    typeCnic(SAVED_CNIC)
    expect(screen.queryByText(SAME_AS_SAVED)).toBeNull()
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText(SAME_AS_SAVED)).toBeTruthy()
    expect(document.querySelector('.cnic-change-block')?.textContent).not.toMatch(/last four digits/)
    // Once the dashboard answers again, its answer is the only thing said.
    fail = false
    typeCnic(CORRECTED_CNIC)
    expect(screen.getByText('Checking the new CNIC…')).toBeTruthy()
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText('HR already has the new CNIC.')).toBeTruthy()
    expect(screen.queryByText(SAME_AS_SAVED)).toBeNull()
  })

  it('never guesses from the last four digits: with an older dashboard that still sends stars, nothing is said about "the same CNIC"', async () => {
    stubFetch({ preview: () => response({ detail: 'down' }, 503) })
    render(<Harness state={{ mode: 'edit', user: starredUser() }} />)
    for (const typed of [CORRECTED_CNIC, SAVED_CNIC]) {
      typeCnic(typed)
      await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
      // The choice still shows and saving still works; the dashboard decides at save time.
      expect(radios()).toHaveLength(2)
      expect(block()?.textContent).toContain('You can still save.')
      expect(document.querySelector('.cnic-change-block')?.textContent).not.toMatch(/last four digits|same CNIC|CNIC already saved/)
    }
  })

  it('never reuses a "no punches" answer for the next CNIC: a failed count shows the note and the choice', async () => {
    let mode: 'none' | 'fail' | 'count' = 'none'
    const fetchMock = stubFetch({
      preview: () => (mode === 'fail'
        ? response({ detail: 'gateway' }, 502)
        : response(previewAnswer(mode === 'none' ? { total: 0, in_oracle: 0, first_at: null, last_at: null } : {}))),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(CORRECTED_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('No punches are saved')
    expect(radios()).toHaveLength(2)

    mode = 'fail'
    typeCnic(NEW_CNIC)
    // Nothing is known about this CNIC yet: the earlier sentence is gone at once.
    expect(block()?.textContent).not.toContain('No punches are saved')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).not.toContain('No punches are saved')
    expect(block()?.textContent).toContain('The new CNIC could not be checked right now. You can still save. Past attendance is corrected unless you choose otherwise above.')
    // The operator sees the choice before the edit is sent with its default.
    expect(radios()).toHaveLength(2)
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])).toMatchObject({ cnic: NEW_CNIC, past_attendance: 'UPDATE' })
  })

  it('keeps a real punch count, not the later answer for the CNIC already saved, while the next CNIC is checked', async () => {
    stubFetch({
      preview: (init) => (JSON.parse(String(init?.body)).cnic === SAVED_CNIC ? unchangedRefusal() : response(previewAnswer())),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC')
    typeCnic(SAVED_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText(/no past attendance to correct/)).toBeTruthy()
    expect(radios()).toHaveLength(0)
    typeCnic('3520212345670')
    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC')
    expect(radios()).toHaveLength(2)
    expect(screen.queryByText(/no past attendance to correct/)).toBeNull()
  })

  it('asks who it is also when no punches are saved under the current CNIC, and sends the answer', async () => {
    // The answer also decides about punches that are still held, come later, or were made on another machine.
    const fetchMock = stubFetch({ preview: () => response(previewAnswer({ total: 0, in_oracle: 0, first_at: null, last_at: null })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByRole('group', { name: 'Is this still the same person?' })).toBeTruthy()
    expect(screen.getByText('No punches are saved under the current CNIC on this machine, so nothing moves now.')).toBeTruthy()
    expect(screen.queryByText(/no past attendance to correct/)).toBeNull()
    expect(radios()).toHaveLength(2)
    fireEvent.click(screen.getByRole('radio', { name: 'A different person now uses this ID. Leave past attendance as it is' }))
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])).toMatchObject({ cnic: NEW_CNIC, past_attendance: 'KEEP' })
  })

  it('shows a small note and keeps the default when the preview fails; saving still works', async () => {
    const fetchMock = stubFetch({ preview: () => response({ detail: 'Request failed' }, 503) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('The new CNIC could not be checked right now. You can still save.')
    expect(screen.queryByRole('alert')).toBeNull()
    expect((screen.getByRole('radio', { name: 'Same person. Also correct past attendance' }) as HTMLInputElement).checked).toBe(true)
    // Typing is never held up.
    expect(cnicField().disabled).toBe(false)
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])).toMatchObject({ cnic: NEW_CNIC, past_attendance: 'UPDATE' })
  })

  it('says once, calmly, when Oracle is not ready to correct past attendance', async () => {
    stubFetch({ summary: () => response({ oracle_ready: false }) })
    const view = render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    const text = ORACLE_NOT_READY
    expect(screen.getAllByText(text)).toHaveLength(1)
    // Below the choice, so it cannot push the choice when it arrives.
    expect(before(screen.getByRole('group', { name: 'Is this still the same person?' }), screen.getByText(text))).toBe(true)
    view.unmount()

    // The preview itself can say it too: Oracle did not answer it, and the
    // dashboard (correcting is switched on) has no reason of its own yet.
    stubFetch({
      preview: () => response(previewAnswer({ oracle_ready: false, new_cnic_in_hr: null, old_cnic_in_hr: null })),
      summary: () => response({
        enabled: true, oracle: { ready: null, checked_at: null, code: null, text: null },
        awaiting_decision: 0, active: 0, attention: 0, counts: { active: 0, awaiting: 0, attention: 0, total: 0 },
      }),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getAllByText(text)).toHaveLength(1)
  })

  it('does not promise that past attendance is corrected by itself while the dashboard has not said why it is held up', async () => {
    // Correcting is switched off. The preview only says "not ready"; the answer
    // that says why (the summary) did not arrive.
    let summaryDown = true
    const off = {
      enabled: false, oracle: { ready: false, checked_at: null, code: 'CNIC_CHANGE_DISABLED', text: 'Correcting past attendance is switched off.' },
      awaiting_decision: 0, active: 0, attention: 0, counts: { active: 0, awaiting: 0, attention: 0, total: 0 },
    }
    const fetchMock = stubFetch({
      summary: () => (summaryDown ? response({ detail: 'down' }, 503) : response(off)),
      preview: () => response(dashboardPreview({
        punches: { total: 40, in_oracle: 40, first_at: '2026-11-01T04:10:00Z', last_at: '2026-12-01T04:00:00Z' },
        oracle_ready: false, new_cnic_in_hr: null, old_cnic_in_hr: null,
      })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(calls(fetchMock, '/api/v2/cnic-changes/summary')).toHaveLength(1)
    expect(radios()).toHaveLength(2)
    expect(screen.getAllByText(PAST_ATTENDANCE_NOT_NOW)).toHaveLength(1)
    expect(screen.getByText(PAST_ATTENDANCE_NOT_NOW).closest('[role="note"]')).toBeTruthy()
    // Nothing is corrected "by itself" while correcting is switched off, and the form cannot tell.
    expect(block()?.textContent).not.toContain('by itself')
    expect(screen.queryByText(ORACLE_NOT_READY)).toBeNull()

    // The reason is asked for again with the next CNIC; once it is known, it is said.
    summaryDown = false
    typeCnic('3520212345670')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(calls(fetchMock, '/api/v2/cnic-changes/summary')).toHaveLength(2)
    expect(screen.getAllByText(PAST_ATTENDANCE_OFF)).toHaveLength(1)
    expect(screen.queryByText(PAST_ATTENDANCE_NOT_NOW)).toBeNull()
    expect(block()?.textContent).not.toContain('by itself')
  })

  it('does not promise to move the punches of an earlier change that still waits for a decision', async () => {
    // The CNIC was changed on the machine (111-2 to 567-8) and nobody decided yet.
    // Nobody said those punches belong to this person: the dashboard never
    // moves them with a later change. Saving only closes the open question.
    const fetchMock = stubFetch({ preview: () => response(dashboardPreview({ active_job: earlierJob() })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    // Not the quiet "nothing to correct" line: the open question is closed by saving, and that is said.
    expect(screen.queryByText(/no past attendance to correct/)).toBeNull()
    expect(block()).not.toBeNull()
    expect(block()?.textContent).toContain('No punches are saved under the current CNIC on this machine.')
    const note = screen.getByText('An earlier CNIC change for this person still waits for a decision').closest('[role="note"]')
    expect(seen(note)).toBe('An earlier CNIC change for this person still waits for a decision (from 35202-1234111-2 to 35202-1234567-8). Saving a new CNIC closes that question. Its punches are not moved: they stay under the older CNIC.')
    // Read out exactly as drawn: both CNICs in full, nothing kept for a screen reader only.
    expect(note?.textContent).toBe(seen(note))
    expect(note?.querySelector('code[aria-hidden]')).toBeNull()
    expect(note?.className).toContain('pattern-waiting')
    const choice = screen.getByRole('group', { name: 'Is this still the same person?' })
    expect(before(note as Element, choice)).toBe(true)
    expect(radios()).toHaveLength(2)
    // Nothing on screen says the earlier change's punches move.
    expect(block()?.textContent).not.toContain('Your choice below covers its punches too')
    expect(block()?.textContent).not.toContain('the earlier change has not moved yet')
    expect(block()?.textContent).not.toContain('the earlier change stops')
    expect(screen.getByText('No punches are saved under the current CNIC on this machine, so nothing moves now. The punches of the earlier change stay where they are. Only if they are this person’s, open Past CNICs… from this person’s row in the Directory afterwards to correct them.')).toBeTruthy()
    expect(screen.getByText('The old punches stay with the previous person. Only new punches use the new CNIC.')).toBeTruthy()
    // The operator can say "a different person", and that is what is sent.
    fireEvent.click(screen.getByRole('radio', { name: 'A different person now uses this ID. Leave past attendance as it is' }))
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])).toMatchObject({ cnic: NEW_CNIC, past_attendance: 'KEEP' })
  })

  it('offers the choice when an earlier correction is under way, even with no punches under the current CNIC', async () => {
    // The operator decided to correct 111-2 to 567-8 and it has not started yet.
    // No punch carries 567-8, but a new change takes that correction over with its punches.
    const queued = earlierJob({
      source: 'OPERATOR_EDIT', status: 'QUEUED', status_text: 'Waiting to start', decision: 'UPDATE',
      can: { decide: false, pause: true, resume: false, retry: false },
    })
    stubFetch({ preview: () => response(dashboardPreview({ active_job: queued })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    // Never "nothing to correct": the earlier CNIC's punches would move without a word.
    expect(screen.queryByText(/no past attendance to correct/)).toBeNull()
    const note = screen.getByText('An earlier CNIC change for this person is not finished yet').closest('[role="note"]')
    expect(seen(note)).toBe('An earlier CNIC change for this person is not finished yet (from 35202-1234111-2 to 35202-1234567-8). Your choice below covers its punches too.')
    expect(radios()).toHaveLength(2)
    expect(screen.getByText('The punches the earlier change has not moved yet move to the new CNIC, in the dashboard and in Oracle.')).toBeTruthy()
    expect(screen.getByText('The old punches stay as they are, and the earlier change stops. Only new punches use the new CNIC.')).toBeTruthy()
  })

  it('says that a paused earlier correction is replaced, not carried on', async () => {
    // The operator paused the correction. A new change does not finish it behind their back.
    const paused = earlierJob({
      source: 'OPERATOR_EDIT', status: 'PAUSED', status_text: 'Paused', decision: 'UPDATE',
      counts: { total: 212, updated: 120, already: 2, not_sent_yet: 2, attention: 0, remaining: 88 }, progress_percent: 58,
      can: { decide: false, pause: false, resume: true, retry: false },
    })
    stubFetch({
      preview: () => response(dashboardPreview({
        punches: { total: 40, in_oracle: 40, first_at: '2026-11-01T04:10:00Z', last_at: '2026-12-01T04:00:00Z' },
        active_job: paused,
      })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    const note = screen.getByText('An earlier CNIC change for this person is paused').closest('[role="note"]')
    expect(seen(note)).toBe('An earlier CNIC change for this person is paused (from 35202-1234111-2 to 35202-1234567-8). 88 of its 212 punches are still to be corrected. Saving a new CNIC replaces it. The punches it has not moved stay under the older CNIC.')
    expect(screen.getByText('The 40 punches move to the new CNIC, in the dashboard and in Oracle. The punches of the earlier change stay where they are. Only if they are this person’s, open Past CNICs… from this person’s row in the Directory afterwards to correct them.')).toBeTruthy()
    expect(screen.getByText('The old punches stay with the previous person. Only new punches use the new CNIC.')).toBeTruthy()
    expect(block()?.textContent).not.toContain('Your choice below covers its punches too')
  })

  it('says how much an unfinished earlier change still has to do, and that the count shown is not everything', async () => {
    const underWay = earlierJob({
      source: 'OPERATOR_EDIT', status: 'WAITING_ORACLE', status_text: 'Waiting for Oracle', decision: 'UPDATE',
      counts: { total: 212, updated: 120, already: 2, not_sent_yet: 2, attention: 0, remaining: 88 }, progress_percent: 58,
      can: { decide: false, pause: true, resume: false, retry: true },
    })
    let withEarlier = true
    stubFetch({
      preview: () => response(dashboardPreview({
        punches: { total: 40, in_oracle: 40, first_at: '2026-11-01T04:10:00Z', last_at: '2026-12-01T04:00:00Z' },
        active_job: withEarlier ? underWay : null,
      })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic('3520212345670')
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('40 punches are saved under the current CNIC')
    const note = () => screen.queryByText('An earlier CNIC change for this person is not finished yet')?.closest('[role="note"]')
    expect(seen(note())).toBe('An earlier CNIC change for this person is not finished yet (from 35202-1234111-2 to 35202-1234567-8). 88 of its 212 punches are still to be corrected. Your choice below covers its punches too.')
    // Not "The 40 punches move": more than those 40 would move.
    expect(screen.queryByText('The 40 punches move to the new CNIC, in the dashboard and in Oracle.')).toBeNull()
    expect(screen.getByText('The punches saved under the current CNIC, and the ones the earlier change has not moved yet, move to the new CNIC, in the dashboard and in Oracle.')).toBeTruthy()

    // It is about the person, so it stays while another typed CNIC is checked…
    withEarlier = false
    typeCnic(NEW_CNIC)
    expect(note()).toBeTruthy()
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    // …and goes once the dashboard says the earlier change is finished.
    expect(note()).toBeFalsy()
    expect(screen.getByText('The 40 punches move to the new CNIC, in the dashboard and in Oracle.')).toBeTruthy()
  })

  it('shows the quiet "already saved" line, with no choice, when the dashboard refuses the CNIC as unchanged', async () => {
    // What the dashboard really does for the CNIC already saved: 409 CNIC_UNCHANGED.
    const fetchMock = stubFetch({
      preview: (init) => (JSON.parse(String(init?.body)).cnic === SAVED_CNIC ? unchangedRefusal() : response(previewAnswer())),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(SAVED_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText('This is the CNIC already saved for this person, so there is no past attendance to correct.')).toBeTruthy()
    expect(block()).toBeNull()
    expect(radios()).toHaveLength(0)
    // Not a failure, and nothing that asks for a choice.
    expect(document.querySelector('.cnic-change-block')?.textContent).not.toContain('You can still save')
    expect(document.querySelector('.cnic-change-block')?.textContent).not.toContain('This person already has this CNIC')
    expect(screen.queryByText(/Oracle could not be asked/)).toBeNull()
    // The CNIC is not being changed, so no choice about past attendance is sent.
    await save()
    const unchanged = bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])
    expect(unchanged).not.toHaveProperty('past_attendance')

    // Another CNIC typed afterwards is a real change again.
    fetchMock.mockClear()
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(radios()).toHaveLength(2)
    await save()
    expect(bodyOf(fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[])).toMatchObject({ cnic: NEW_CNIC, past_attendance: 'UPDATE' })
  })

  it('says why Oracle is not ready in the dashboard\'s own words', async () => {
    stubFetch({
      summary: () => response({
        enabled: true, oracle: { ready: false, checked_at: '2026-12-04T05:00:00Z', code: 'ORACLE_SIDE_NOT_INSTALLED', text: 'The Oracle side of CNIC change is not installed yet.' },
        awaiting_decision: 0, active: 0, attention: 0, counts: { active: 0, awaiting: 0, attention: 0, total: 0 },
      }),
      preview: () => response(previewAnswer({ oracle_ready: false })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    const text = 'The Oracle side of CNIC change is not installed yet. CNIC changes are still saved, and the past attendance is corrected by itself once Oracle is ready.'
    expect(screen.getAllByText(text)).toHaveLength(1)
    expect(screen.queryByText(ORACLE_NOT_READY)).toBeNull()
    expect(before(screen.getByRole('group', { name: 'Is this still the same person?' }), screen.getByText(text))).toBe(true)
  })

  it('says plainly that correcting past attendance is switched off, without promising it happens by itself', async () => {
    stubFetch({
      summary: () => response({
        enabled: false, oracle: { ready: false, checked_at: null, code: 'CNIC_CHANGE_DISABLED', text: 'Correcting past attendance is switched off.' },
        awaiting_decision: 0, active: 0, attention: 0, counts: { active: 0, awaiting: 0, attention: 0, total: 0 },
      }),
      preview: () => response(previewAnswer({ oracle_ready: false, new_cnic_in_hr: null, old_cnic_in_hr: null })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getAllByText(PAST_ATTENDANCE_OFF)).toHaveLength(1)
    expect(screen.getByText(PAST_ATTENDANCE_OFF).closest('[role="note"]')).toBeTruthy()
    expect(block()?.textContent).not.toContain('by itself')
    expect(screen.queryByText(ORACLE_NOT_READY)).toBeNull()
  })

  it('shows every name in an answer as the dashboard sent it, a CNIC inside it included', async () => {
    stubFetch({
      preview: () => response(previewAnswer({
        other_devices: [{ connector_id: 'c2', device_name: 'Hamid-3520299999991' }, '35202-9999999-2'],
      })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('Also change it on: Hamid-3520299999991, 35202-9999999-2.')
    expect(document.body.textContent).not.toContain('*')
  })

  it('shows the CNIC the person has now beside the empty replacement field', async () => {
    stubFetch()
    const view = render(<Harness state={{ mode: 'edit', user: user() }} />)
    // The field stays empty (a value in it would replace the CNIC); the saved CNIC is text beside it.
    expect(cnicField().value).toBe('')
    expect(cnicField().closest('label')?.textContent).toContain('Current CNIC 35202-1234567-8')
    expect(block()).toBeNull()
    expect((screen.getByRole('button', { name: 'Confirm operation' }) as HTMLButtonElement).disabled).toBe(true)
    view.unmount()

    // No CNIC saved yet: there is nothing to show.
    render(<Harness state={{ mode: 'edit', user: user({ cnic_available: false, cnic_masked: null, cnic: null, identity_complete: false }) }} />)
    expect(document.body.textContent).not.toContain('Current CNIC')
  })
})
