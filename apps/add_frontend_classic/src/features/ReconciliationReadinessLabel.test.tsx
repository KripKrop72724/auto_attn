import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device, ReconciliationPreflight } from '../types'
import { ReconciliationView } from './Reconciliation'

const terminal = {
  connector_id: 'hik-connector', hardware_id: 'hik-hardware', zone_id: 'ZONE-ONE', zone_name: 'Zone one', device_id: '7',
  display_name: 'ZONE-ONE-01', state: 'ONLINE', connected: true, firmware_version: '3.1.5', onboarding_generation: 1,
  last_onboarded_at: null, last_seen_at: '2026-12-01T09:00:00Z', current_activity: 'Live capture', last_error_code: null,
  firmware_family: 'hikvision', zkt: null,
} as Device

const ready = {
  eligible: true, ready_now: true, hard_blockers: [], waitable_blockers: [], terminal: null, coverage: null,
  source_protocol: 'hikvision-isapi-v1',
  active_user_history: { eligible: true, user_count: 4, reason: null },
  recent_tail: { eligible: false, ready_now: false, anchor_serial: null, begin_serial: null, reason: 'No resume point.' },
} as unknown as ReconciliationPreflight

let preflight: unknown
let jobList: Promise<Response> | null

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  jobList = null
  window.history.replaceState(null, '', '/reconciliation')
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://add.test').pathname
    if (path === '/api/v1/reconciliations') return jobList ?? json({
      enabled: true, scheduler: null, rows: [], next_cursor: null, filtered_total: 0,
      totals: { all: 0, active: 0, queued_waiting: 0, paused: 0, attention: 0, completed: 0, cancelled: 0 },
    })
    if (path.endsWith('/reconciliations/preflight')) return json(preflight)
    if (path === `/api/v1/devices/${terminal.connector_id}`) return json(terminal)
    return new Response('{}', { status: 404 })
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Page() {
  const toast = useToast()
  return <ReconciliationView devices={[terminal]} revision={0} toast={toast} />
}

const open = async () => {
  render(<Page />)
  fireEvent.click(screen.getByRole('button', { name: 'Select terminal' }))
  fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[0])
  await screen.findByRole('heading', { name: 'Readiness for ZONE-ONE-01' })
  await screen.findByText('ESP connection')
}
const label = () => document.querySelector('.reconciliation-start-actions .status-badge')?.textContent
const start = () => screen.getByRole('button', { name: /Reconcile now/ }) as HTMLButtonElement
const choose = (value: string) => fireEvent.change(screen.getByLabelText('History scope'), { target: { value } })

describe('Readiness label beside “Reconcile now”', () => {
  it('promises only what the chosen history can do', async () => {
    preflight = ready
    await open()
    await waitFor(() => expect(start().disabled).toBe(false))
    expect(label()).toBe('Ready')
    choose('RECENT_TAIL')
    expect(label()).toBe('Not available')
    expect(start().disabled).toBe(true)
    choose('ACTIVE_USERS')
    expect(label()).toBe('Ready')
    choose('ALL_RECORDS')
    expect(label()).toBe('Ready')
  })

  it('says Ready even before the job list has arrived', async () => {
    preflight = ready
    jobList = new Promise(() => {})
    await open()
    expect(label()).toBe('Ready')
  })

  it('follows the readiness of the recent tail when that history is chosen', async () => {
    preflight = {
      ...ready, ready_now: false, waitable_blockers: [{ code: 'WAITING_FOR_DEVICE', message: 'Waiting for the terminal and ESP.' }],
      recent_tail: { eligible: true, ready_now: true, anchor_serial: 20, begin_serial: 1, earlier_breaks: [], reason: null },
    }
    await open()
    await waitFor(() => expect(start().disabled).toBe(false))
    expect(label()).toBe('Waiting for safe window')
    choose('RECENT_TAIL')
    expect(label()).toBe('Ready')
    expect(start().title).toBe('Starts now.')
  })

  it.each([
    ['RECONCILIATION_ACTIVE', 'Already started'],
    ['RECONCILIATION_HELD', 'Blocked'],
  ])('says it when a job is already open (%s)', async (code, text) => {
    preflight = {
      ...ready, eligible: false, ready_now: false, hard_blockers: [{ code, message: 'Device already has active reconciliation x.' }],
      active_user_history: { eligible: true, user_count: 4, reason: null },
    }
    await open()
    expect(label()).toBe(text)
    expect(start().disabled).toBe(true)
    choose('RECENT_TAIL')
    expect(label()).toBe(text)
  })
})
