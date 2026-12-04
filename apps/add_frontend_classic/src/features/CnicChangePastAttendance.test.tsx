import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, DeviceUser } from '../types'
import { PAST_ATTENDANCE_PREVIEW_DELAY_MS } from './CnicChangePastAttendance'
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
  cnic_masked: '*****-****567-8', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, observed_at: '2026-12-04T04:00:00Z', machine_name_preview: 'Hamid Khan-*****-****567-8',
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

    expect(block()?.textContent).toContain('212 punches are saved under the current CNIC, the first on 3 Mar 2026. 208 are already in Oracle.')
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
    expect(block()?.textContent).toContain('The dashboard is busy right now. Try again in a moment. You can still save.')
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
    expect(screen.getByText(/The current CNIC belongs to another employee in HR\. HR will need to re-check that employee’s days\./)).toBeTruthy()
    expect(block()?.textContent).toContain('Also change it on: LF-ZONE-SWAT-02, BLD9-01.')
  })

  it('offers the choice as two radio cards and sends the chosen value with the edit', async () => {
    const fetchMock = stubFetch()
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    // The choice is there before the answer arrives.
    const same = screen.getByRole('radio', { name: 'Same person. Also correct past attendance' }) as HTMLInputElement
    const different = screen.getByRole('radio', { name: 'A different person now uses this ID. Leave past attendance as it is' }) as HTMLInputElement
    expect(same.checked).toBe(true)
    expect(different.checked).toBe(false)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText('The 212 punches move to the new CNIC, in the dashboard and in Oracle.')).toBeTruthy()

    fireEvent.click(different)
    expect(different.checked).toBe(true)
    await save()
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') as unknown[]
    expect(String(patch[0])).toBe('/api/v2/devices/connector-one/users/user-one')
    expect(bodyOf(patch)).toMatchObject({ cnic: NEW_CNIC, past_attendance: 'KEEP', display_name: 'Hamid Khan', expected_version: 3 })
  })

  it('sends UPDATE by default, even when saved before the answer arrives', async () => {
    const fetchMock = stubFetch()
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await save()
    expect(calls(fetchMock, '/cnic-change-preview')).toHaveLength(0)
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

  it('collapses to one quiet line when no punches are saved under the current CNIC', async () => {
    stubFetch({ preview: () => response(previewAnswer({ total: 0, in_oracle: 0, first_at: null, last_at: null })) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getByText(/No punches are saved under the current CNIC, so there is no past attendance to correct\./)).toBeTruthy()
    expect(block()).toBeNull()
    expect(screen.queryAllByRole('radio')).toHaveLength(0)
  })

  it('shows a small note and keeps the default when the preview fails; saving still works', async () => {
    const fetchMock = stubFetch({ preview: () => response({ detail: 'Request failed' }, 503) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('The dashboard is busy right now. Try again in a moment. You can still save.')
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
    const text = 'Past attendance cannot be corrected in Oracle yet. Changes are saved and will be corrected automatically once it is ready.'
    expect(screen.getAllByText(text)).toHaveLength(1)
    view.unmount()

    // The preview itself can say it too.
    stubFetch({ preview: () => response(previewAnswer({ oracle_ready: false })), summary: () => response({}, 500) })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getAllByText(text)).toHaveLength(1)
  })

  it('never shows a full CNIC that came back in an answer', async () => {
    stubFetch({
      preview: () => response(previewAnswer({
        other_devices: [{ connector_id: 'c2', device_name: 'Hamid-3520299999991' }, '35202-9999999-2'],
      })),
    })
    render(<Harness state={{ mode: 'edit', user: user() }} />)
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(block()?.textContent).toContain('Hamid-*****-****999-1')
    expect(block()?.textContent).toContain('*****-****999-2')
    // Only what the operator typed may appear in full (the terminal name preview repeats it).
    const shown = (document.body.textContent || '').replaceAll(NEW_CNIC, '')
    expect(shown).not.toMatch(/\d{13}/)
    expect(shown).not.toMatch(/\d{5}-\d{7}-\d/)
  })
})
