import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, DeviceUser } from '../types'
import { PAST_ATTENDANCE_CHOICE_AFTER_MS, PAST_ATTENDANCE_PREVIEW_DELAY_MS } from './CnicChangePastAttendance'
import { UserOperationDialog } from './Users'

const device = {
  connector_id: 'connector-one', display_name: 'TEST-MACHINE-01', state: 'ONLINE', connected: true,
  zkt: { serial: 'TEST0001', online: true, capabilities: { user_write: true, name_bytes: 24 }, certification_state: 'CERTIFIED', snapshot_complete: true },
} as unknown as Device
const person = {
  id: 1, user_key: 'user-one', uid: '7', user_id: '1034', display_name: 'Test Person',
  cnic_masked: '90000-1234567-8', cnic: '9000012345678', cnic_available: true, identity_complete: true,
  identity_conflict_code: null, identity_conflict_members: [], identity_conflict_resolved: false,
  identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
  row_version: 3, machine_name_preview: 'Test Perso-9000012345678', current_command_state: null, read_only: false,
} as unknown as DeviceUser
const NEW_CNIC = '9000012345671'
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const punches = (total: number) => ({ total, in_oracle: total, first_at: '2026-03-03T04:10:00Z', last_at: '2026-12-01T04:00:00Z', new_cnic_in_hr: true, old_cnic_in_hr: false, other_devices: [], oracle_ready: true })

function stubFetch(preview: () => Response | Promise<Response>) {
  const saved: Array<Record<string, unknown>> = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/cnic-change-preview')) return preview()
    if (init?.method === 'PATCH') {
      saved.push(JSON.parse(String(init.body)))
      return response({ user: person, command: { command_id: 'command-one', type: 'UPDATE_USER', status: 'QUEUED', created_at: '2026-12-04T05:00:00Z', expires_at: null } })
    }
    return response({ oracle_ready: true })
  }))
  return saved
}
function Harness() {
  const toast = useToast()
  return <><UserOperationDialog state={{ mode: 'edit', user: person }} device={device} onClose={() => {}} onCommand={() => {}} toast={toast} />{toast.toast && <p data-testid="toast">{toast.toast.text}</p>}</>
}
const realTimeout = globalThis.setTimeout
const settle = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    await new Promise((resolve) => realTimeout(resolve, 0))
    await new Promise((resolve) => realTimeout(resolve, 0))
  })
}
const typeCnic = (value: string) => fireEvent.change(screen.getByLabelText(/^Replacement CNIC/), { target: { value } })
const button = () => screen.getByRole('button', { name: 'Confirm operation' }) as HTMLButtonElement
const press = async () => { fireEvent.click(button()); await settle(20) }
const open = () => {
  render(<Harness />)
  // The password is there first, as when the browser fills it in.
  fireEvent.change(screen.getByLabelText('Confirm administrator password'), { target: { value: 'test-password' } })
}

describe('A new CNIC is saved only after the question about past attendance was seen', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

  it('opens the button when the count is slow, with the question on the form', async () => {
    const saved = stubFetch(() => new Promise<Response>(() => {}))
    open()
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(button().disabled).toBe(true)
    await settle(PAST_ATTENDANCE_CHOICE_AFTER_MS)
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(button().disabled).toBe(false)
    await press()
    expect(saved[0].past_attendance).toBe('UPDATE')
  })

  it('opens the button when the count fails', async () => {
    stubFetch(() => response({ detail: 'down' }, 503))
    open()
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(button().disabled).toBe(false)
  })

  it('asks the question also when the old CNIC has no punches', async () => {
    const saved = stubFetch(() => response(punches(0)))
    open()
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    expect(button().disabled).toBe(false)
    fireEvent.click(screen.getByRole('radio', { name: /different person/i }))
    await press()
    expect(saved).toHaveLength(1)
    expect(saved[0].past_attendance).toBe('KEEP')
  })

  it('shows the question first when it is still below the buttons, and saves with the next press', async () => {
    const saved = stubFetch(() => response(punches(212)))
    // It stays below the buttons here: the second press must save all the same.
    const places = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = this.classList.contains('cnic-change-choices') ? 900 : this.classList.contains('dialog-actions') ? 600 : 0
      return { top, bottom: top + 100 } as DOMRect
    })
    const scrolledTo: Element[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolledTo.push(this) }
    try {
      open()
      typeCnic(NEW_CNIC)
      await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
      await press()
      expect(saved).toHaveLength(0)
      expect(screen.getByRole('alert').textContent).toBe('Check the answer about past attendance above. Then press Confirm operation again.')
      expect(scrolledTo.at(-1)?.classList.contains('cnic-change-choices')).toBe(true)
      // The second press of a double click is no answer.
      await press()
      expect(saved).toHaveLength(0)
      expect(screen.getByRole('alert')).toBeTruthy()
      await settle(600)
      await press()
      expect(saved[0].past_attendance).toBe('UPDATE')
    } finally {
      places.mockRestore()
      Element.prototype.scrollIntoView = original
    }
  })

  it.each([
    [false, 'The change is being sent to the machine. When the machine confirms the new CNIC, any past punches move to it too. Progress shows at the top of this page.'],
    [true, 'The change is being sent to the machine. When the machine confirms the new CNIC, only new punches use it. The old punches stay as they are.'],
  ])('says after saving what happens to the past punches (a different person: %s)', async (different, words) => {
    stubFetch(() => response(punches(212)))
    open()
    typeCnic(NEW_CNIC)
    await settle(PAST_ATTENDANCE_PREVIEW_DELAY_MS)
    if (different) fireEvent.click(screen.getByRole('radio', { name: /different person/i }))
    await press()
    expect(screen.getByTestId('toast').textContent).toBe(words)
  })
})
