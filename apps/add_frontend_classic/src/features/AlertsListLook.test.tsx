import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatAlertDiagnostics, type useToast } from '../App'
import { humanizeStatus } from '../status'
import type { Alert, AlertQueueResponse, AttendanceQuarantineItem, Device, DeviceHealth, HealthOperatorPolicy, HealthReason } from '../types'
import { AlertCard, resolutionLine } from './AlertCard'
import { DeviceHealthPanel } from './DeviceHealthPanel'
import { HealthCleanupDialog } from './HealthCleanupDialog'
import { AlertsView } from './Monitoring'

type Row = AlertQueueResponse['rows'][number]
const row = (id: number, overrides: Partial<Row> = {}): Row => ({
  id, code: 'ESP_OFFLINE', severity: 'HIGH', state: 'OPEN', message: `Alert ${id}`, details: {},
  first_seen_at: '2026-12-01T08:00:00Z', last_seen_at: '2026-12-01T09:00:00Z',
  acknowledged_at: null, acknowledged_by: null, resolved_at: null, resolution: null,
  device: { connector_id: `connector-${id}`, display_name: `TEST-ZONE-${id}`, zone_id: `TEST-ZONE-${id}`, hardware_id: `aa:bb:cc:dd:ee:${id}` },
  ...overrides,
})
const closed = (id: number, severity: string) => row(id, { severity, state: 'RESOLVED', resolved_at: '2026-12-02T09:00:00Z' })
const quarantined = (id: number, overrides: Partial<AttendanceQuarantineItem>): AttendanceQuarantineItem => ({
  id, receipt_id: `receipt-${id}`, connector_id: 'connector-1', device_id: '1', display_name: 'TEST-ZONE-1', zone_id: 'TEST-ZONE-1',
  item_index: 0, error_code: 'ATTENDANCE_EVENT_STRING_TOO_LONG', error_path: 'user_id', payload_digest: 'a'.repeat(64),
  review_state: 'OPEN', reviewed_by: null, review_reason: null, reviewed_at: null, observed_at: '2026-12-01T08:00:00Z',
  evidence_available: true, handling: 'QUARANTINED_NON_BLOCKING', ...overrides,
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

let lists: Record<string, Row[]> = {}
let quarantine: AttendanceQuarantineItem[] = []
let listStatus = 200
let listGate: Promise<void> | null = null
let quarantineGate: Promise<void> | null = null
const requests = () => vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input), 'http://localhost')).filter((url) => url.pathname === '/api/v1/alerts')

beforeEach(() => {
  lists = { NEEDS_ACTION: [row(1), row(2)], RESOLVED: [closed(11, 'CRITICAL'), closed(12, 'HIGH'), closed(13, 'CRITICAL')] }
  quarantine = []
  listStatus = 200
  listGate = null
  quarantineGate = null
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/v1/attendance-quarantine' && quarantineGate) await quarantineGate
    if (url.pathname === '/api/v1/attendance-quarantine') return json({ totals: { all: quarantine.length, open: quarantine.length }, filtered_total: quarantine.length, rows: quarantine, next_cursor: null })
    if (listGate) await listGate
    if (listStatus !== 200) return json({ detail: 'Down.' }, listStatus)
    return json({ rows: lists[url.searchParams.get('queue') || ''] || [], next_cursor: null, totals: {}, queue_totals: { needs_action: 2, acknowledged: 0, resolved: 3, all: 5 } })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const toast = () => ({ notice: vi.fn(), error: vi.fn() }) as unknown as ReturnType<typeof useToast>
const view = (notices = toast(), revision = 0) => <AlertsView devices={[]} toast={notices} revision={revision} />
const order = () => screen.getAllByRole('article').map((item) => within(item).getByRole('heading').textContent)

describe('order of the Resolved list', () => {
  it('asks for the alert closed last first, only on Resolved', async () => {
    render(view())
    await screen.findByText('Alert 1')
    expect(requests()[0].searchParams.get('order')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Resolved/ }))
    await screen.findByText('Alert 11')
    expect(requests().at(-1)?.searchParams.get('order')).toBe('fixed_newest')
    fireEvent.click(screen.getByRole('button', { name: /^All/ }))
    await waitFor(() => expect(requests().at(-1)?.searchParams.get('queue')).toBe('ALL'))
    expect(requests().at(-1)?.searchParams.get('order')).toBeNull()
  })

  it('keeps that order when the list renews itself', async () => {
    const notices = toast()
    const { rerender } = render(view(notices))
    await screen.findByText('Alert 1')
    fireEvent.click(screen.getByRole('button', { name: /^Resolved/ }))
    await screen.findByText('Alert 11')
    lists.RESOLVED = [closed(14, 'WARNING'), ...lists.RESOLVED]
    rerender(view(notices, 1))
    await screen.findByText('Alert 14')
    expect(order()).toEqual(['Alert 14', 'Alert 11', 'Alert 12', 'Alert 13'])
  })
})

describe('filters and Refresh', () => {
  it.each([['Medium', 'MEDIUM'], ['Info', 'INFO']])('can list only %s alerts', async (word, value) => {
    render(view())
    await screen.findByText('Alert 1')
    const select = screen.getByLabelText('Severity') as HTMLSelectElement
    expect([...select.options].map((option) => option.text)).toEqual(['All severities', 'Critical', 'High', 'Warning', 'Medium', 'Info'])
    fireEvent.change(select, { target: { value: [...select.options].find((option) => option.text === word)?.value } })
    await waitFor(() => expect(requests().at(-1)?.searchParams.get('severity')).toBe(value))
  })

  it('marks the button while it works and then says that the list is up to date', async () => {
    const notices = toast()
    render(view(notices))
    await screen.findByText('Alert 1')
    let open = () => {}
    listGate = new Promise<void>((resolve) => { open = resolve })
    const button = screen.getByRole('button', { name: 'Refresh' })
    expect(button.getAttribute('aria-busy')).toBeNull()
    fireEvent.click(button)
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(button.textContent?.trim()).toBe('Refresh')
    const sent = requests().length
    fireEvent.click(button)
    expect(requests()).toHaveLength(sent)
    expect(notices.notice).not.toHaveBeenCalled()
    open()
    await waitFor(() => expect(notices.notice).toHaveBeenCalledWith('The alert list is up to date.'))
    await waitFor(() => expect(button.getAttribute('aria-busy')).toBeNull())
    expect(notices.notice).toHaveBeenCalledOnce()
  })

  it('says nothing when another tab was opened before the refresh was done', async () => {
    const notices = toast()
    render(view(notices))
    await screen.findByText('Alert 1')
    let open = () => {}
    quarantineGate = new Promise<void>((resolve) => { open = resolve })
    const sent = requests().length
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(requests()).toHaveLength(sent + 1))
    await waitFor(() => expect(document.querySelector('.alert-list')?.getAttribute('aria-busy')).toBe('false'))
    listGate = new Promise<void>(() => {})
    fireEvent.click(screen.getByRole('button', { name: /^Resolved/ }))
    open()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBeNull())
    expect(notices.notice).not.toHaveBeenCalled()
  })

  it('shows the light red box and no message when the refresh fails', async () => {
    const notices = toast()
    render(view(notices))
    await screen.findByText('Alert 1')
    listStatus = 503
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const box = await screen.findByRole('alert')
    expect(box.className.split(' ')).toContain('pattern-blocked')
    // "panel" would paint the box white.
    expect(box.className.split(' ')).not.toContain('panel')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBeNull())
    expect(notices.notice).not.toHaveBeenCalled()
  })
})

describe('Attendance quarantine in plain words', () => {
  const rowText = async (overrides: Partial<AttendanceQuarantineItem>) => {
    quarantine = [quarantined(5, overrides)]
    render(view())
    const button = await screen.findByRole('button', { name: 'Review' })
    return button.closest('article')?.querySelector('p')?.textContent
  }

  it.each([
    [{}, 'The user ID is too long · ATTENDANCE_EVENT_STRING_TOO_LONG · user_id · Batch item 1'],
    [{ item_index: 3, error_code: 'ATTENDANCE_EVENT_STRING_PATTERN_MISMATCH', error_path: 'event_uid' }, 'The record number is not allowed · ATTENDANCE_EVENT_STRING_PATTERN_MISMATCH · event_uid · Batch item 4'],
    [{ error_code: 'ATTENDANCE_EVENT_VALUE_ERROR', error_path: 'punch.str' }, 'The punch type is not allowed · ATTENDANCE_EVENT_VALUE_ERROR · punch.str · Batch item 1'],
    [{ error_code: 'ATTENDANCE_EVENT_MISSING', error_path: 'device_event_time' }, 'The punch time is missing · ATTENDANCE_EVENT_MISSING · device_event_time · Batch item 1'],
    [{ error_code: 'ATTENDANCE_EVENT_STRING_TYPE', error_path: 'boot_id' }, 'A value could not be read · ATTENDANCE_EVENT_STRING_TYPE · boot_id · Batch item 1'],
    [{ error_code: null, error_path: null }, 'The record could not be read · VALIDATION_ERROR · Batch item 1'],
    [{ item_index: -1, error_code: 'ATTENDANCE_BATCH_NOT_OBJECT', error_path: null }, 'The whole batch of records was refused · ATTENDANCE_BATCH_NOT_OBJECT'],
    [{ item_index: 0, error_code: 'ATTENDANCE_BATCH_DIGEST_MISMATCH', error_path: 'payload_digest' }, 'The whole batch of records was refused · ATTENDANCE_BATCH_DIGEST_MISMATCH · payload_digest · Batch item 1'],
    [{ item_index: -1, error_code: null, error_path: null }, 'The record could not be read · VALIDATION_ERROR · Whole batch'],
  ])('says what is wrong (%#)', async (overrides, expected) => {
    expect(await rowText(overrides)).toBe(expected)
  })

  it('says it at the top of the Review window too, and prints the name once', async () => {
    quarantine = [quarantined(5, {}), quarantined(6, { zone_id: 'OTHER-ZONE' })]
    render(view())
    const [first, second] = await screen.findAllByRole('button', { name: 'Review' })
    expect(first.closest('article')?.querySelector('strong')?.textContent).toBe('TEST-ZONE-1')
    expect(second.closest('article')?.querySelector('strong')?.textContent).toBe('TEST-ZONE-1 · OTHER-ZONE')
    fireEvent.click(first)
    const dialog = screen.getByRole('dialog', { name: 'Review quarantined attendance' })
    expect(within(dialog).getByText('TEST-ZONE-1 · batch item 1 · The user ID is too long')).toBeTruthy()
    expect(within(dialog).getByText('ATTENDANCE_EVENT_STRING_TOO_LONG')).toBeTruthy()
  })
})

const alert = (overrides: Partial<Alert> = {}): Alert => ({ ...row(7), ...overrides })
const device = { connector_id: 'connector-7', display_name: 'TEST-ZONE-7', zone_id: 'TEST-ZONE-7' }
const refused: HealthOperatorPolicy = { resolvable: false, refusal_code: 'ALERT_CONDITION_CURRENT', refusal: 'ADD closes this alert by itself.' }

describe('device name on an alert', () => {
  it('stands there once, with another zone behind it, and opens the device', () => {
    const { rerender } = render(<AlertCard alert={alert()} device={device} />)
    expect(screen.getByRole('link', { name: 'TEST-ZONE-7' }).getAttribute('href')).toMatch(/\/fleet\/connector-7$/)
    rerender(<AlertCard alert={alert()} device={{ ...device, zone_id: 'OTHER-ZONE' }} />)
    expect(screen.getByRole('link', { name: 'TEST-ZONE-7 · OTHER-ZONE' })).toBeTruthy()
  })

  it('is no link when the device was removed from ADD', () => {
    render(<AlertCard alert={alert({ state: 'RESOLVED', resolved_at: '2026-12-02T09:00:00Z' })} device={{ ...device, removed: true }} />)
    expect(screen.getByText('TEST-ZONE-7 (removed)')).toBeTruthy()
    expect(screen.queryByRole('link')).toBeNull()
  })
})

describe('link to the Users page', () => {
  const link = () => screen.queryByRole('link', { name: 'Open Users' })
  it.each(['DUPLICATE_USER_CNIC', 'HISTORY_BACKFILL_BLOCKED', 'USER_CNIC_FORMAT_SUSPECT'])('stands at the end of the advice of %s', (code) => {
    render(<AlertCard alert={alert({ code, next_step: 'Correct the CNIC with HR.' })} device={device} operator={refused} />)
    expect(screen.getAllByRole('link', { name: 'Open Users' })).toHaveLength(1)
    expect(link()?.getAttribute('href')).toMatch(/\/users\/connector-7$/)
    expect(link()?.closest('p')?.textContent).toBe('What to do: Correct the CNIC with HR. Open Users')
  })

  it('stands behind the grey sentence when there is no advice', () => {
    render(<AlertCard alert={alert({ code: 'DUPLICATE_USER_CNIC' })} device={device} operator={refused} />)
    expect(link()?.closest('p')?.className).toBe('alert-refusal')
  })

  it('is missing on other alerts, on resolved ones and in the device window', () => {
    const { rerender } = render(<AlertCard alert={alert({ next_step: 'Check the cable.' })} device={device} operator={refused} />)
    expect(link()).toBeNull()
    rerender(<AlertCard alert={alert({ code: 'DUPLICATE_USER_CNIC', state: 'RESOLVED', next_step: 'Correct it.' })} device={device} />)
    expect(link()).toBeNull()
    rerender(<AlertCard alert={alert({ code: 'DUPLICATE_USER_CNIC', next_step: 'Correct it.' })} operator={refused} />)
    expect(link()).toBeNull()
  })
})

describe('words on an alert card', () => {
  it('gives the reason of a role change in plain words and leaves typed reasons alone', () => {
    const line = (reason: string) => resolutionLine(alert({ state: 'RESOLVED', resolved_at: '2026-12-02T09:00:00Z', resolution: { kind: null, actor: null, reason, at: null } as unknown as Alert['resolution'] }))
    expect(line('ROLE_CHANGED')).toMatch(/Reason: the main and the backup device changed roles, so a new alert took its place$/)
    expect(line('SOME_NEW_CODE')).toMatch(/Reason: some new code$/)
    expect(line('CHECKED WITH IT')).toMatch(/Reason: CHECKED WITH IT$/)
    expect(line('Cable changed.')).toMatch(/Reason: Cable changed\.$/)
  })

  it.each([
    ['EVIDENCE_HELD', 'Resolved: ADD already holds this record'],
    ['CURRENT_GENERATION_TAIL_COMMITTED', 'Resolved: the device sends its newest records again'],
    ['NEWEST_RECORD_SLOTS_ACCOUNTED', 'Resolved: every punch of this alert is accounted for'],
    ['NEWEST_RECORD_PUNCHES_NO_LONGER_HELD', 'Resolved: these punches are no longer held'],
  ])('says in plain words how it ended: %s', (kind, words) => {
    expect(formatAlertDiagnostics({ resolution: { kind } })).toBe(words)
  })

  it('counts one user and two users correctly', () => {
    expect(formatAlertDiagnostics({ affected_users: 1 })).toBe('1 affected user')
    expect(formatAlertDiagnostics({ affected_users: 2 })).toBe('2 affected users')
    expect(formatAlertDiagnostics({ affected_users: 0 })).toBe('0 affected users')
  })
})

describe('the mark of a Critical alert', () => {
  // styles.css draws the dark outline from this mark, on cards without "pattern-confirmed" and on the Overview tab.
  it('is on the label of the card and of the Overview tab', () => {
    const { container, rerender } = render(<AlertCard alert={alert({ severity: 'CRITICAL' })} />)
    const marked = () => container.querySelectorAll('.alert-card:not(.pattern-confirmed) .alert-meta .status-badge[data-state="CRITICAL"], .device-health-reason .device-health-pill[data-state="CRITICAL"]')
    expect(marked()).toHaveLength(1)
    rerender(<AlertCard alert={alert({ severity: 'HIGH' })} />)
    expect(marked()).toHaveLength(0)
    rerender(<AlertCard alert={alert({ severity: 'CRITICAL', state: 'RESOLVED' })} />)
    expect(marked()).toHaveLength(0)
    const reason = {
      code: 'TERMINAL_NEWEST_RECORD_CHANGED', error_code: null, tier: null, currency: 'CURRENT', gating: false, severity: 'CRITICAL', message: 'HR must verify it.',
      since: null, last_seen_at: null, alert_id: 7, alert_state: 'OPEN', acknowledged_at: null, acknowledged_by: null, boot_id: null, firmware_version: null,
      binding: null, latch: null, evidence_summary: null, clear_condition: null, operator: null,
    } as unknown as HealthReason
    const health = {
      mode: 'ENFORCED', tier: 'ONLINE', derived_lifecycle: 'ONLINE', last_error_code: null, primary: null, degraded_count: 0, warning_count: 0,
      reasons: [], other_active_alerts: [reason], coverage: [], terminal_link: null, device_error: null,
    } as unknown as DeviceHealth
    rerender(<DeviceHealthPanel device={{ ...device, state: 'ONLINE', connected: true, zkt: null } as unknown as Device} health={health} />)
    expect(marked()).toHaveLength(1)
    expect(marked()[0].textContent).toBe('Critical')
  })
})

describe('Stranded alert review', () => {
  it('prints the device name once in the list of devices', () => {
    const picked = (name: string, zone: string) => ({ connector_id: `connector-${name}`, display_name: name, zone_id: zone, hardware_id: '02:00:00:00:00:01', state: 'ONLINE', connected: true, zkt: null }) as unknown as Device
    render(<HealthCleanupDialog devices={[picked('TEST-ZONE-1', 'TEST-ZONE-1'), picked('TEST-ZONE-2', 'OTHER-ZONE')]} toast={toast()} onClose={vi.fn()} onApplied={vi.fn()} />)
    fireEvent.click(screen.getByRole('radio', { name: /Chosen devices/ }))
    expect(screen.getByText('TEST-ZONE-1').nextElementSibling?.textContent).toBe('02:00:00:00:00:01')
    expect(screen.getByText('TEST-ZONE-2').nextElementSibling?.textContent).toBe('OTHER-ZONE · 02:00:00:00:00:01')
  })
})

it('writes Hikvision in full', () => {
  expect(humanizeStatus('HIK_CAPTURE_UNHEALTHY')).toBe('Hikvision capture unhealthy')
  expect(humanizeStatus('HIK Zone Lite 3.1.5')).toBe('HIK Zone Lite 3.1.5')
})
