import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent, CheckinNotificationOverview } from '../types'
import { CheckinNotifyPill, CheckinNotifySettingsDialog, CheckinNotifySummary } from './CheckinNotification'

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const toast = { notice: vi.fn(), error: vi.fn() }

const summary = (not_sent: number, not_sent_reasons?: Record<string, number>) => ({
  state: 'OK', configured: true, mode: 'ALL', punch_policy: 'ALL_PUNCHES', pilot_zone_count: 0, pilot_cnic_count: 0,
  last_success_at: null, preferred_host: 'PRIMARY', oldest_pending_age_seconds: 0,
  last_24h: { notified: 1, pending: 0, retrying: 0, failed: 0, not_sent, not_sent_reasons, window_hours: 24 },
}) as unknown as CheckinNotificationOverview

const settings = (overrides: Record<string, unknown> = {}) => ({
  ...summary(0, {}), mode: 'ALL', revision: 4, pilot_zone_ids: [], pilot_cnics: [], updated_by: null, updated_at: null,
  endpoint_host: null, fallback_host: null, stale_window_hours: 12, coalesce_seconds: 120, modes: ['OFF', 'PILOT', 'ALL'], ...overrides,
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the box "Phone notifications"', () => {
  const counts = (value: CheckinNotificationOverview) => {
    render(<CheckinNotifySummary summary={value} toast={toast} onChanged={vi.fn()} />)
    return screen.getByRole('list', { name: 'Last 24 hours' })
  }

  it('names the two main reasons why messages were not sent, and the rest as one number', () => {
    const list = counts(summary(42738, { NO_CNIC: 49, OLD_PUNCH: 42671, GROUPED: 11, HTTP_404: 7, DISABLED: 0 }))
    const line = within(list).getByText(/^Not sent because:/)
    expect(line.textContent).toBe('Not sent because: 42,671 old punch, 49 no CNIC, 18 other')
    // The new line is the last one: everything that stood there keeps its place.
    expect(list.lastElementChild).toBe(line.parentElement)
    expect(line.parentElement?.title).toBe([
      '42,671: Old punch: Oracle confirmed it too long after the punch time', '49: No CNIC on the punch',
      '11: Grouped with an earlier punch by the same employee', '7: The HRM service answered HTTP 404',
    ].join('\n'))
  })

  it('says nothing more when there is only one reason, and nothing at all without reasons', () => {
    expect(within(counts(summary(30, { OLD_PUNCH: 30 }))).getByText(/^Not sent because:/).textContent).toBe('Not sent because: 30 old punch')
    cleanup()
    expect(counts(summary(0, {})).children).toHaveLength(5)
    cleanup()
    // An older server sends no split.
    expect(counts(summary(30)).children).toHaveLength(5)
  })
})

describe('the window "Phone notification"', () => {
  it('names the person as the list does, not by a user number', async () => {
    const row = {
      id: 1, user_id: '5058', display_name: null, person_name: 'Hamza Qadir', person_name_source: 'SYNCED_USER',
      device_event_time: '2026-10-22T03:00:00Z',
      checkin_notification: { status: 'NOT_SENT', reason: 'OLD_PUNCH', detail: null, sent_at: null, attempts: 0, next_attempt_at: null, last_http_status: null, host: null, updated_at: null, can_retry: false, manual_retry: false },
    } as unknown as AttendanceEvent
    render(<CheckinNotifyPill row={row} toast={toast} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /Phone notification:/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Phone notification' })
    expect(dialog.textContent).toContain('Hamza Qadir · punch ')
    expect(dialog.textContent).not.toContain('User 5058')
  })
})

describe('the window "Phone notification settings"', () => {
  const show = () => render(<CheckinNotifySettingsDialog toast={toast} onClose={vi.fn()} onSaved={vi.fn()} />)
  const fill = (reason: string | null) => {
    if (reason) fireEvent.change(screen.getByLabelText('Audited reason'), { target: { value: reason } })
    fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: 'test-password' } })
    fireEvent.click(screen.getByRole('button', { name: /Save settings/ }))
  }

  it('loads the settings once more with "Try again" after a failed load', async () => {
    const answers = [response({ detail: 'Not now' }, 503), response(settings())]
    vi.stubGlobal('fetch', vi.fn(async () => answers.shift()))
    show()
    const alert = await screen.findByRole('alert')
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByRole('radio', { name: /^All zones/ })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows what a colleague saved meanwhile, keeps the typed reason, and saves with the next try', async () => {
    const loads = [settings(), settings({ mode: 'OFF', revision: 5 })]
    const saves: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'PUT') return response(loads.shift())
      saves.push(JSON.parse(String(init.body)))
      return saves.length === 1 ? response({ detail: 'The settings changed. Reload and try again.' }, 409) : response(settings({ revision: 6 }))
    }))
    show()
    await screen.findByRole('radio', { name: /^All zones/ })
    fill('Owner asked for this change')
    expect(await screen.findByText('Someone else changed these settings while this window was open. Your change was not saved.')).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('radio', { name: /^Off/ }) as HTMLInputElement).checked).toBe(true))
    expect(screen.getByText('The window now shows the saved settings. Make your change again, type the password and save.')).toBeTruthy()
    expect((screen.getByLabelText('Audited reason') as HTMLTextAreaElement).value).toBe('Owner asked for this change')

    fireEvent.click(screen.getByRole('radio', { name: /^Pilot/ }))
    fill(null)
    await waitFor(() => expect(saves).toHaveLength(2))
    expect(saves.map((body) => body.expected_revision)).toEqual([4, 5])
    expect(saves[1].mode).toBe('PILOT')
  })

  it('does not claim to show the saved settings before they have arrived', async () => {
    let arrive: (value: Response) => void = () => {}
    const loads = [Promise.resolve(response(settings())), new Promise<Response>((resolve) => { arrive = resolve })]
    vi.stubGlobal('fetch', vi.fn((_input: RequestInfo | URL, init?: RequestInit) => (
      init?.method === 'PUT' ? Promise.resolve(response({ detail: 'Changed' }, 409)) : loads.shift()
    )))
    show()
    await screen.findByRole('radio', { name: /^All zones/ })
    fill('Owner asked for this change')
    expect(await screen.findByText(/Your change was not saved/)).toBeTruthy()
    expect(screen.queryByText(/The window now shows the saved settings/)).toBeNull()
    arrive(response(settings({ mode: 'OFF', revision: 5 })))
    expect(await screen.findByText(/The window now shows the saved settings/)).toBeTruthy()
    expect((screen.getByRole('radio', { name: /^Off/ }) as HTMLInputElement).checked).toBe(true)
  })

  it('does not claim to show the saved settings when they could not be loaded after a refusal', async () => {
    const loads = [response(settings()), response({ detail: 'Not now' }, 503), response(settings({ mode: 'OFF', revision: 5 }))]
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => (
      init?.method === 'PUT' ? response({ detail: 'Changed' }, 409) : loads.shift()
    )))
    show()
    await screen.findByRole('radio', { name: /^All zones/ })
    fill('Owner asked for this change')
    const again = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByText(/Your change was not saved/)).toBeTruthy()
    expect(screen.queryByText(/The window now shows the saved settings/)).toBeNull()
    fireEvent.click(again)
    expect(await screen.findByText(/The window now shows the saved settings/)).toBeTruthy()
  })
})
