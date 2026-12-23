import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent, DirectOrdsPreviewRow } from '../types'
import { DirectOrdsSend, directSendDecisions } from './DirectOrdsSend'
import { rowHold } from './attendance/rowModel'

// Punches of a person who has left: a look at the name and the CNIC, a tick, the password.
const ROOT = '/api/v2/attendance-direct-ords'
const check = (id: number, overrides: Partial<DirectOrdsPreviewRow> = {}): DirectOrdsPreviewRow => ({
  event_id: id, zkt_device_id: 1, device_serial: 'TEST-1', user_id: '2044', display_name: 'Former Employee',
  device_event_time: '2026-10-09T04:00:00Z', exclusion: null, exclusion_reason: null, cnic_source: null,
  punch_time_cnic: null, punch_time_cnic_masked: null, punch_time_display_name: null, other_cnics_masked: [],
  evidence_signals: [], current_cnic_masked: '90000-0000001-1', uid_matches_current: true, record_position: null,
  identity_conflict_code: null, punch_time_cnic_held_by_other: false, cnic_choice_required: true,
  cnic_choices: ['CURRENT'], default_cnic_choice: null, decision_kind: 'CONFIRM_TODAY', decision_group: 'left|one', person_left: true,
  auto_release_at_next_snapshot: false, awaiting_next_snapshot: false, database_guard: 'NOT_CHECKED',
  replaces_stopped_approval: false, evidence_digest: id.toString(16).padStart(64, '0'), ...overrides,
} as DirectOrdsPreviewRow)
const today = (id: number) => check(id, { person_left: false, display_name: 'Test Person', user_id: '1034', decision_group: `today|${id}`, punch_time_cnic: 'NONE', record_position: 'NO_RECORDS' })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => window.history.replaceState(null, '', '/attendance'))
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Punches of a person who has left', () => {
  it('are sent only after a tick of their own, beside the name and the CNIC from HR', async () => {
    const saved: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input)
      if (path === `${ROOT}/preview`) return json({ rows: [check(1), check(2), today(3)], missing_event_ids: [], counts: {} })
      if (path === ROOT && init?.method === 'POST') {
        saved.push(JSON.parse(String(init.body)))
        return json({ job_id: 'run-1', status: 'RUNNING', created_at: '2026-10-21T09:00:00Z', actor: 'operator', selected: 3, ready: 2, waiting: 0, confirmed: 0, skipped: 1, attention: 0 }, 202)
      }
      return json({ rows: [], next_cursor: null })
    }))
    render(<DirectOrdsSend selected={[]} clearSelection={vi.fn()} refresh={vi.fn()} openRequest={0} toast={{ notice: vi.fn(), error: vi.fn() }} selectedIds={[1, 2, 3]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send 3 punches' }))
    const dialog = screen.getByRole('dialog')
    const left = await within(dialog).findByRole('region', { name: 'People who have left' })
    expect(left.textContent).toContain('2 punches · 1 person · 0 of 1 ticked')
    expect(within(left).queryByLabelText(/^Select all/)).toBeNull()

    // "Select all" of the other list never reaches a person who has left.
    fireEvent.click(within(within(dialog).getByRole('region', { name: "Confirm today's CNIC" })).getByLabelText(/^Select all/))
    const tick = within(left).getByLabelText(/^Use CNIC 90000-0000001-1 from HR for Former Employee · user 2044/) as HTMLInputElement
    expect(tick.checked).toBe(false)
    fireEvent.click(tick)
    fireEvent.click(within(within(dialog).getByRole('region', { name: "Confirm today's CNIC" })).getByLabelText(/^Select all/))
    expect(tick.checked).toBe(true)

    fireEvent.change(within(dialog).getByLabelText('Reason for sending'), { target: { value: 'HR confirmed these punches' } })
    fireEvent.change(within(dialog).getByLabelText('Administrator password'), { target: { value: 'test-password' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /^Approve and send/ }))
    await waitFor(() => expect(saved).toHaveLength(1))
    expect((saved[0].cnic_choices as Array<{ event_id: number; choice: string }>).map((item) => [item.event_id, item.choice])).toEqual([[1, 'CURRENT'], [2, 'CURRENT']])
  })

  it('keep the reason and password boxes open while a person who has left can still be ticked', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input) === `${ROOT}/preview`
      ? json({ rows: [check(1)], missing_event_ids: [], counts: {} }) : json({ rows: [], next_cursor: null })))
    render(<DirectOrdsSend selected={[]} clearSelection={vi.fn()} refresh={vi.fn()} openRequest={0} toast={{ notice: vi.fn(), error: vi.fn() }} selectedIds={[1]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Send 1 punch' }))
    const dialog = screen.getByRole('dialog')
    await within(dialog).findByRole('region', { name: 'People who have left' })
    expect((within(dialog).getByLabelText('Reason for sending') as HTMLTextAreaElement).disabled).toBe(false)
    expect((within(dialog).getByLabelText('Administrator password') as HTMLInputElement).disabled).toBe(false)
  })

  it('stay held and say why without the tick', () => {
    const decisions = directSendDecisions([check(1)], {}, {}, false)
    expect(decisions.confirm).toEqual([])
    expect(decisions.left).toHaveLength(1)
    expect(decisions.skippedReasons).toEqual([{ text: 'The person who has left is not ticked', count: 1 }])
  })

  it('say on the row that only a person can send them', () => {
    const row = {
      id: 1, ords_status: 'BLOCKED_IDENTITY', oracle_confirmed_at: null, cnic_masked: '90000-0000001-1', display_name: 'Former Employee',
      direct_ords_identity: { eligible: true, cnic_source: 'SAVED_PUNCH', exclusion: null, cnic_choice_required: true, person_left: true },
    } as unknown as AttendanceEvent
    expect(rowHold(row)).toMatchObject({
      why: 'This person is no longer on the machine. The name and the CNIC were saved from the HR details.',
      todo: 'Check the name and the CNIC, then press “Send to Oracle” and tick the person.',
    })
  })
})
