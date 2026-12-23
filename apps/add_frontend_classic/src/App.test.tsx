import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App, {
  buildMachinePreview,
  bulkDeletionConfirmation,
  CommandProgress,
  confirmationMatches,
  formatAlertDiagnostics,
  identityConflictText,
  metricsTime,
  pktInputToUtc,
  pktTodayBounds,
  StatusBadge,
  validateUserDraft,
} from './App'
import { api } from './api'
import { queryClient } from './data'
import type { Device, DeviceUser, Overview } from './types'

// A CNIC as it is shown (5-7-1 with dashes), and its 13 plain digits.
const shownCnic = '35202-1234567-1'
const fullCnic = '3520212345671'

const device: Device = {
  connector_id: 'connector-one',
  hardware_id: 'e0:72:a1:d6:f3:28',
  zone_id: 'ZONE-SLICTOWER-3FL',
  zone_name: 'ZONE-SLICTOWER-3FL',
  device_id: '1',
  display_name: 'SLICTOWER · 3rd Floor',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.1.0',
  onboarding_generation: 2,
  last_onboarded_at: '2026-07-13T12:00:00Z',
  last_seen_at: '2026-07-13T12:01:00Z',
  current_activity: 'Live capture',
  last_error_code: null,
  zkt: {
    id: 1,
    serial: 'ADZV211860253',
    expected_serial: 'ADZV211860253',
    ip_address: '192.168.110.137',
    model: 'MB20/ID',
    platform: 'ZLM60_TFT',
    online: true,
    connection_state: 'ONLINE',
    consecutive_failures: 0,
    consecutive_successes: 4,
    flap_count_15m: 0,
    last_transition_at: null,
    last_online_at: null,
    offline_since: null,
    stability_since: null,
    backoff_until: null,
    probe_latency_ms: 12,
    certification_state: 'CERTIFIED',
    certification_observations: 2,
    capabilities: { user_write: true, create_user: true, delete_user: true },
    snapshot_complete: true,
    writes_disabled_reason: null,
    user_count: 1,
    attendance_count: 42,
    device_time: '2026-07-13T12:01:00Z',
    device_time_sampled_at: '2026-07-13T12:01:00Z',
    drift_seconds: 0,
    last_reconcile_at: '2026-07-13T12:00:00Z',
    next_restart_at: '2026-07-13T22:00:00Z',
  },
}

const user: DeviceUser = {
  id: 1,
  user_key: 'test-user-key',
  uid: '7',
  user_id: '1007',
  display_name: 'Ayesha Fatima',
  cnic_masked: shownCnic,
  cnic: fullCnic,
  cnic_available: true,
  identity_complete: true,
  identity_conflict_code: null,
  identity_conflict_members: [],
  identity_conflict_resolved: false,
  identity_resolution_id: null,
  shift_worker: false,
  privilege: 0,
  present: true,
  lifecycle_state: 'ACTIVE',
  row_version: 3,
  observed_at: '2026-07-13T12:00:00Z',
  machine_name_preview: `Ayesha-${fullCnic}`,
  current_command_state: null,
  read_only: false,
}

const conflictedUser: DeviceUser = {
  ...user,
  identity_complete: false,
  identity_conflict_code: 'DUPLICATE_CNIC',
  identity_conflict_members: [{ user_id: '1008', uid: '8' }],
}

const deliveryAlert = {
  id: 9,
  code: 'ORDS_DELIVERY_FAILED',
  severity: 'WARNING',
  state: 'OPEN',
  message: 'Oracle attendance delivery is retrying; preserved events remain queued.',
  details: {
    failure_category: 'HTTP_503',
    http_status: 503,
    attempt_count: 4,
    response_body: `must-not-render-${fullCnic}`,
  },
  first_seen_at: '2026-07-13T12:00:00Z',
  last_seen_at: '2026-07-13T12:05:00Z',
  acknowledged_at: null,
  resolved_at: null,
}

class EventSourceStub {
  onmessage: ((event: MessageEvent) => void) | null = null
  constructor(_url: string, _options?: EventSourceInit) {}
  addEventListener() {}
  close() {}
}

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const fetchStub = (
  users: DeviceUser[] = [user],
  includeHistorical = false,
  includeEventGroup = false,
  includeActiveEnrichment = false,
  includeCurrentIdentity = false,
  fleetDevices: Device[] = [device],
  overviewOverrides: Partial<Overview> = {},
) =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.includes('/api/v1/auth/session')) {
      return response({ username: 'StateHealthAdmin', csrf_token: 'csrf' })
    }
    if (path.includes('/api/v1/overview')) {
      return response({
        total: 1,
        online: 1,
        spares: fleetDevices.filter((row) => row.is_spare).length,
        open_alerts: 1,
        active_leases: 0,
        ords_delivery: {
          backlog: 12,
          pending: 9,
          retrying: 3,
          in_flight: 0,
          blocked_identity: 2,
          quarantined: 1,
          acknowledged: 24,
          acknowledged_add: 24,
          acknowledged_check: 0,
          acknowledged_firmware: 0,
          firmware_unverified: 0,
          membership_reverify: 0,
          oldest_backlog_at: '2026-07-13T12:00:00Z',
          last_attempt_at: '2026-07-13T12:05:00Z',
        },
        ...overviewOverrides,
      })
    }
    if (path.startsWith('/api/v1/firmware/releases')) {
      return response({
        enabled: false,
        hil_enabled: true,
        filtered_total: 1,
        next_cursor: null,
        totals: { all: 1, available: 0, hil_only: 1, revoked: 0 },
        rows: [{
          release_id: 'release-2-2-4',
          version: '2.2.4',
          git_sha: 'f11f9306d7c0f01df19123dda9bea6157a68119d',
          image_sha256: 'a'.repeat(64),
          application_sha256: 'b'.repeat(64),
          image_size: 1_048_576,
          state: 'HIL_ONLY',
          partition_layout: 'ota_0/ota_1',
          signing_key_id: 'zone-lite-production',
          published_at: '2026-07-27T12:00:00Z',
          hil_target_mac: device.hardware_id,
        }],
      })
    }
    if (path.endsWith('/api/v1/firmware/campaigns/bulk') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      return response({
        release_id: body.release_id,
        created: body.zone_ids.length,
        results: body.zone_ids.map((zone_id: string) => ({
          zone_id,
          outcome: 'CREATED',
          campaign_id: 'campaign-one',
          status: 'ACTIVE',
          message: null,
          stability_warnings: [],
          eligible: 1,
          fleet_hold: null,
          closed: [],
        })),
      })
    }
    if (path.startsWith('/api/v1/firmware/campaigns') && (init?.method ?? 'GET') === 'GET') {
      return response({
        enabled: false,
        hil_enabled: true,
        rows: [],
        filtered_total: 0,
        next_cursor: null,
        totals: { campaigns: { all: 0 }, deployments: { all: 0 } },
      })
    }
    if (/\/api\/v1\/firmware\/campaigns\/[^/]+\/(pause|resume|cancel)$/.test(path)) {
      return response({ campaign_id: 'campaign-one', status: 'PAUSED' })
    }
    if (path.includes('/logs?')) return response({ rows: [] })
    if (path.includes('/connectivity?')) return response({ rows: [] })
    if (/\/api\/v1\/attendance-quarantine\/\d+\/review$/.test(path) && init?.method === 'POST') {
      return response({
        id: 91,
        review_state: 'REVIEWED',
        reviewed_by: 'StateHealthAdmin',
        review_reason: 'Confirmed malformed source evidence.',
        reviewed_at: '2026-07-13T12:06:00Z',
      })
    }
    if (/\/api\/v1\/attendance-quarantine\/\d+\/reveal$/.test(path) && init?.method === 'POST') {
      return response({
        id: 91,
        payload_digest: 'a'.repeat(64),
        error_code: 'ATTENDANCE_EVENT_STRING_PATTERN_MISMATCH',
        error_path: 'event_uid',
        payload: { terminal_value: 'protected-attendance-evidence' },
      })
    }
    if (path.startsWith('/api/v1/attendance-quarantine')) return response({
      totals: { all: 1, open: 1 },
      filtered_total: 1,
      next_cursor: null,
      rows: [{
        id: 91,
        receipt_id: '11111111-2222-3333-4444-555555555555',
        connector_id: device.connector_id,
        device_id: device.device_id,
        display_name: device.display_name,
        zone_id: device.zone_id,
        batch_id: 'safe-batch-id',
        item_index: 1,
        error_code: 'ATTENDANCE_EVENT_STRING_PATTERN_MISMATCH',
        error_path: 'event_uid',
        payload_digest: 'a'.repeat(64),
        review_state: 'OPEN',
        reviewed_by: null,
        review_reason: null,
        reviewed_at: null,
        observed_at: '2026-07-13T12:05:00Z',
        evidence_available: true,
        handling: 'QUARANTINED_NON_BLOCKING',
      }],
    })
    if (path.startsWith('/api/v1/alerts') && init?.method !== 'POST') return response({
      rows: [{ ...deliveryAlert, device: {
        connector_id: device.connector_id,
        display_name: device.display_name,
        zone_id: device.zone_id,
        hardware_id: device.hardware_id,
      } }],
      next_cursor: null,
      totals: { all: 1, open: 1, acknowledged: 0, resolved: 0 },
    })
    if (path.includes('/alerts')) return response({ rows: [deliveryAlert] })
    if (path.endsWith('/api/v1/devices/connector-one')) return response(device)
    if (path.includes('/api/v1/devices') && !path.includes('/users')) {
      return response({ rows: fleetDevices })
    }
    if (path.includes('/api/v2/devices/connector-one/identity-conflicts')) {
      const hasConflict = users.some((row) => row.identity_conflict_code)
      return response({
        evidence_scope: {
          snapshot_source: 'CURRENT_COMPLETE_ZKT_SNAPSHOT',
          terminal_attendance_count: 42,
          add_attendance_count: 4,
          attendance_coverage_percent: 9.52,
          attendance_is_immutable: true,
          terminal_users_are_unchanged: true,
        },
        raw_duplicate_groups: hasConflict ? 1 : 0,
        resolved_groups: 0,
        unresolved_groups: hasConflict ? 1 : 0,
        groups: hasConflict
          ? [{
              group_token: 'a'.repeat(64),
              cnic_masked: shownCnic,
              classification: 'POSSIBLE_NAME_VARIANT',
              status: 'UNRESOLVED',
              resolution_id: null,
              resolution_created_at: null,
              resolution_reason: null,
              recommended_action: 'HR_IDENTITY_REVIEW',
              members: [
                {
                  user_key: conflictedUser.user_key,
                  uid: conflictedUser.uid,
                  user_id: conflictedUser.user_id,
                  display_name: conflictedUser.display_name,
                  row_version: conflictedUser.row_version,
                  privilege: conflictedUser.privilege,
                  observed_at: conflictedUser.observed_at,
                  punch_evidence: { captured_count: 4, first_captured_at: null, last_captured_at: null, blocked_identity_count: 1 },
                },
                {
                  user_key: 'other-user-key',
                  uid: '8',
                  user_id: '1008',
                  display_name: 'Ayesha F.',
                  row_version: 2,
                  privilege: 0,
                  observed_at: conflictedUser.observed_at,
                  punch_evidence: { captured_count: 0, first_captured_at: null, last_captured_at: null, blocked_identity_count: 0 },
                },
              ],
            }]
          : [],
      })
    }
    if (
      path.includes('/api/v2/devices/connector-one/historical-identities/resolve-current-identity') &&
      init?.method === 'POST'
    ) {
      return response({ ok: true, repaired_events: 1 }, 201)
    }
    if (
      path.includes('/api/v2/devices/connector-one/historical-identities/resolve-event-group') &&
      init?.method === 'POST'
    ) {
      return response({ ok: true, repaired_events: 2 }, 201)
    }
    if (
      path.includes('/api/v2/devices/connector-one/historical-identities/resolve') &&
      init?.method === 'POST'
    ) {
      return response({ ok: true, repaired_events: 3 }, 201)
    }
    if (path.includes('/api/v2/devices/connector-one/historical-identities')) {
      return response({
        device_serial: device.zkt?.serial,
        snapshot_revision: 8,
        totals: {
          unresolved_events:
            (includeHistorical ? 3 : 0) +
            (includeEventGroup ? 2 : 0) +
            (includeActiveEnrichment ? 1 : 0) +
            (includeCurrentIdentity ? 1 : 0),
          blocked_identity:
            (includeHistorical ? 3 : 0) +
            (includeEventGroup ? 2 : 0) +
            (includeActiveEnrichment ? 1 : 0) +
            (includeCurrentIdentity ? 1 : 0),
          quarantined_identity_reuse: 0,
          attributed_to_deleted_users: includeHistorical ? 3 : 0,
          unassigned_events:
            (includeEventGroup ? 2 : 0) +
            (includeActiveEnrichment ? 1 : 0) +
            (includeCurrentIdentity ? 1 : 0),
          actionable_event_groups:
            includeEventGroup || includeActiveEnrichment || includeCurrentIdentity ? 1 : 0,
          candidate_users: includeHistorical ? 1 : 0,
        },
        rows: includeHistorical
          ? [{
              source_user_key: 'historical-user-key',
              uid: '33',
              user_id: 'CL04196',
              display_name: 'Dr Mehtab',
              row_version: 366,
              observed_at: '2026-07-13T12:00:00Z',
              deleted_at: '2026-07-14T12:00:00Z',
              cnic_available: false,
              identity_conflict_code: null,
              event_count: 3,
              blocked_count: 3,
              quarantined_count: 0,
              first_event_at: '2026-06-01T08:00:00Z',
              last_event_at: '2026-07-01T08:00:00Z',
              resolution_path: 'HR_DIRECTORY_EVIDENCE',
              operator_actionable: true,
            }]
          : [],
        unassigned_groups: includeCurrentIdentity
          ? [{
              source_user_key: null,
              source_kind: 'EVENT_GROUP',
              group_token: 'c'.repeat(64),
              active_user_key: user.user_key,
              active_user_row_version: user.row_version,
              uid: '',
              user_id: '03752',
              display_name: 'Ubaidullah',
              row_version: null,
              observed_at: '2026-07-01T08:00:00Z',
              deleted_at: '2026-07-01T08:00:00Z',
              cnic_available: false,
              identity_conflict_code: null,
              event_count: 1,
              blocked_count: 1,
              quarantined_count: 0,
              first_event_at: '2026-07-01T08:00:00Z',
              last_event_at: '2026-07-01T08:00:00Z',
              resolution_path: 'CURRENT_IDENTITY_EVIDENCE',
              operator_actionable: true,
            }]
          : includeActiveEnrichment
          ? [{
              source_user_key: null,
              source_kind: 'EVENT_GROUP',
              group_token: 'b'.repeat(64),
              active_user_key: user.user_key,
              uid: user.uid,
              user_id: user.user_id,
              display_name: user.display_name,
              row_version: null,
              observed_at: '2026-07-01T08:00:00Z',
              deleted_at: '2026-07-01T08:00:00Z',
              cnic_available: false,
              identity_conflict_code: null,
              event_count: 1,
              blocked_count: 1,
              quarantined_count: 0,
              first_event_at: '2026-07-01T08:00:00Z',
              last_event_at: '2026-07-01T08:00:00Z',
              resolution_path: 'ACTIVE_USER_ENRICHMENT',
              operator_actionable: true,
            }]
          : includeEventGroup
          ? [{
              source_user_key: null,
              source_kind: 'EVENT_GROUP',
              group_token: 'a'.repeat(64),
              uid: '77',
              user_id: 'CL04999',
              display_name: 'Former Employee',
              row_version: null,
              observed_at: '2026-06-01T08:00:00Z',
              deleted_at: '2026-07-01T08:00:00Z',
              cnic_available: false,
              identity_conflict_code: null,
              event_count: 2,
              blocked_count: 2,
              quarantined_count: 0,
              first_event_at: '2026-06-01T08:00:00Z',
              last_event_at: '2026-07-01T08:00:00Z',
              resolution_path: 'HR_DIRECTORY_EVENT_GROUP',
              operator_actionable: true,
            }]
          : [],
      })
    }
    if (path.includes('/api/v2/devices/connector-one/user-deletion-jobs/latest')) {
      return response({ job: null })
    }
    if (path.includes('/api/v2/devices/connector-one/users')) {
      const hasConflict = users.some((row) => row.identity_conflict_code)
      return response({
        rows: users,
        next_cursor: null,
        device,
        identity_integrity: {
          source: 'CURRENT_COMPLETE_ZKT_SNAPSHOT',
          total_users: hasConflict ? 2 : users.length,
          with_cnic: hasConflict ? 2 : users.length,
          missing_cnic: 0,
          duplicate_groups: hasConflict ? 1 : 0,
          duplicate_users: hasConflict ? 2 : 0,
          resolved_duplicate_groups: 0,
          unresolved_duplicate_groups: hasConflict ? 1 : 0,
          unresolved_duplicate_users: hasConflict ? 2 : 0,
        },
      })
    }
    return response({ rows: [] })
  })

const selectUserTerminal = async () => {
  let option = document.querySelector<HTMLButtonElement>('.terminal-picker-results [role="option"]')
  if (!option) {
    const trigger = await screen.findByRole('button', { name: /select terminal/i })
    if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
    option = await waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('.terminal-picker-results [role="option"]')
      expect(found).toBeTruthy()
      return found
    })
  }
  fireEvent.click(option as HTMLButtonElement)
  await screen.findByRole('heading', { name: /terminal directory/i })
  await screen.findByRole('button', { name: /^edit /i })
}

describe('State Life ADD interface', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/fleet')
    vi.stubGlobal('EventSource', EventSourceStub)
    vi.stubGlobal('fetch', fetchStub())
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    queryClient.clear()
  })

  it('builds an exact device-scoped bulk deletion confirmation', () => {
    expect(bulkDeletionConfirmation(12, 'ZONE-SWAT-01')).toBe(
      'DELETE 12 USERS FROM ZONE-SWAT-01',
    )
  })

  it('uses secure automatic onboarding language and exposes no registration control', async () => {
    render(<App />)
    expect(await screen.findByRole('heading', { name: 'Fleet', level: 1 })).toBeTruthy()
    expect(screen.getByAltText('State Life Insurance Corporation')).toBeTruthy()
    expect(screen.queryByText(/register connector/i)).toBeNull()
    expect(screen.getByText(/secure auto-onboarding enabled/i)).toBeTruthy()
    expect(screen.getByText('ORDS delivery queue')).toBeTruthy()
    expect(await screen.findByText('12')).toBeTruthy()
    expect(await screen.findByText(/12 waiting, 3 retrying · 2 identity blocked · 1 quarantined/i)).toBeTruthy()
  })

  it('shows the unknown-identity automatic release on Fleet and opens it on Attendance', async () => {
    const base = fetchStub()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/v2/unknown-identity-auto-release') {
        return response({
          allowed: true, enabled: false, active: false, changed_by: 'StateHealthAdmin',
          changed_at: '2026-11-05T12:00:05Z', reason: 'Oracle maintenance', drain_active: false,
          backlog: { count: 108000, counted_at: '2026-11-05T14:00:00Z', remaining_estimate: 108000 },
          progress: { ready: 0, waiting_oracle: 0, in_flight: 0, confirmed_total: 0, confirmed_last_hour: 0, skipped_total: 0, skipped_by_reason: [] },
          rate_per_min: 0, eta_minutes: null, in_flight_limit: 1500, server_time: '2026-11-05T14:00:05Z',
        })
      }
      return base(input, init)
    }))
    render(<App />)
    const tile = await screen.findByRole('button', { name: /Automatic release: OFF\. Turned off by StateHealthAdmin 2 h ago · 108,000 held/ })
    fireEvent.click(tile)
    await waitFor(() => expect(window.location.pathname).toBe('/attendance'))
    // Plain Attendance: the panel shows there without turning on the heavy filter.
    expect(window.location.search).toBe('')
  })

  it('opens on the Pakistan map and preserves the complete list behind an in-memory toggle', async () => {
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    expect(await screen.findByRole('region', { name: 'Pakistan device network map' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Map' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: /Islamabad, 1 device, All online/i })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    expect(await screen.findByRole('button', { name: `Inspect ${device.display_name}` })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Pakistan device network map' })).toBeNull()
    expect(Object.keys(window.localStorage)).toEqual(['add:last-username']) // only the name that signed in
    expect(window.sessionStorage.length).toBe(0)
  })

  it('keeps spare devices in a separate inventory view', async () => {
    const spareDevice: Device = {
      ...device,
      connector_id: 'connector-spare',
      hardware_id: 'e0:72:a1:d6:f3:29',
      display_name: 'Islamabad reserve device',
      state: 'OFFLINE',
      connected: false,
      is_spare: true,
    }
    vi.stubGlobal('fetch', fetchStub([user], false, false, false, false, [device, spareDevice]))
    render(<App />)

    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    expect(await screen.findByRole('tab', { name: /active fleet 1/i })).toBeTruthy()
    fireEvent.click(await screen.findByRole('tab', { name: /spares 1/i }))

    expect(await screen.findByRole('heading', { name: /spare device inventory/i })).toBeTruthy()
    expect(screen.getByText(/offline state and alerts do not affect fleet availability/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Inspect Islamabad reserve device' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: `Inspect ${device.display_name}` })).toBeNull()
    expect(screen.getByText('Spare')).toBeTruthy()
  })

  it('counts warnings as online and keeps terminal outages in the attention filter', async () => {
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000 - 5_000).toISOString()
    const warningDevice: Device = {
      ...device,
      connector_id: 'connector-warning',
      hardware_id: 'e0:72:a1:d7:05:c4',
      zone_id: 'ZONE-PESHAWAR-02',
      zone_name: 'Peshawar',
      display_name: 'Peshawar 02',
      state: 'ONLINE_WITH_WARNINGS',
      terminal_link: { state: 'CONNECTED', raw_state: 'ONLINE', since: minutesAgo(90), reason: 'LINK_UP', message: 'The terminal link is up.' },
      health: {
        mode: 'ENFORCED',
        tier: 'ONLINE_WITH_WARNINGS',
        derived_lifecycle: 'ONLINE_WITH_WARNINGS',
        last_error_code: 'ESP_DELIVERY_WORKER_FAULT',
        primary: {
          code: 'ESP_DELIVERY_WORKER_FAULT',
          error_code: 'ESP_DELIVERY_WORKER_FAULT',
          tier: 'WARNING',
          message: 'add_delivery STOPPED',
          since: minutesAgo(37),
        },
        degraded_count: 0,
        warning_count: 1,
      },
    }
    const terminalDownDevice: Device = {
      ...device,
      connector_id: 'connector-terminal-down',
      hardware_id: 'e0:72:a1:d5:08:a0',
      zone_id: 'ZONE-MULTAN-01',
      zone_name: 'Multan',
      display_name: 'Multan 01',
      state: 'ONLINE',
      terminal_link: { state: 'DISCONNECTED', raw_state: 'RETRY_WAIT', since: minutesAgo(6), reason: 'RETRY_WAIT', message: 'The terminal has been unreachable for 6 minutes (RETRY_WAIT).' },
    }
    const degradedDevice: Device = {
      ...device,
      connector_id: 'connector-degraded',
      hardware_id: 'e0:72:a1:d6:f3:31',
      zone_id: 'ZONE-SWAT-01',
      zone_name: 'Swat',
      display_name: 'Swat 01',
      state: 'DEGRADED',
      terminal_link: { state: 'CONNECTED', raw_state: 'ONLINE', since: minutesAgo(90), reason: 'LINK_UP', message: 'The terminal link is up.' },
    }
    vi.stubGlobal('fetch', fetchStub([user], false, false, false, false, [device, warningDevice, terminalDownDevice, degradedDevice], {
      total: 4,
      online: 2,
      online_with_warnings: 1,
      degraded: 1,
      open_alerts: 5,
      open_unacknowledged_alerts: 2,
      terminal_attention: 1,
    }))
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })

    expect(await screen.findByText('3 of 4 online (1 with warnings)')).toBeTruthy()
    expect(screen.getByText('75%')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Operations queue: 2. alerts · 1 device degraded or offline · 1 more link down' })).toBeTruthy()
    expect(screen.getByLabelText('2 alerts need action')).toBeTruthy()

    const filter = screen.getByRole('combobox', { name: 'Filter by state' }) as HTMLSelectElement
    expect(Array.from(filter.options).map((option) => [option.value, option.textContent])).toEqual([
      ['ALL', 'All states'],
      ['ATTENTION', 'Needs attention'],
      ['ONLINE', 'Online'],
      ['ONLINE_WITH_WARNINGS', 'Online with warnings'],
      ['DEGRADED', 'Degraded'],
      ['OFFLINE', 'Offline'],
      ['ONBOARDING', 'Onboarding'],
      ['QUARANTINED_DUPLICATE_SERIAL', 'Quarantined'],
      ['TERMINAL_LINK_DOWN', 'Terminal link down'],
    ])

    fireEvent.click(screen.getByRole('button', { name: 'List' }))
    expect(await screen.findByRole('button', { name: 'Inspect Peshawar 02' })).toBeTruthy()
    expect(screen.getByText('Warning: add_delivery STOPPED · 37 min')).toBeTruthy()
    const terminalBadge = screen.getByLabelText('Terminal link: Disconnected')
    expect(terminalBadge.getAttribute('data-pattern')).toBe('blocked')
    expect(terminalBadge.textContent).toBe('Terminal disconnected')
    expect(terminalBadge.closest('button')?.getAttribute('aria-label')).toBe('Inspect Multan 01')
    expect(screen.queryByLabelText('Terminal link: Connected')).toBeNull()
    expect(screen.getByLabelText('Status: ONLINE WITH WARNINGS').getAttribute('data-pattern')).toBe('notice')

    fireEvent.change(filter, { target: { value: 'ATTENTION' } })
    expect(screen.getByRole('button', { name: 'Inspect Multan 01' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Inspect Swat 01' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Inspect Peshawar 02' })).toBeNull()
    expect(screen.queryByRole('button', { name: `Inspect ${device.display_name}` })).toBeNull()

    fireEvent.change(filter, { target: { value: 'TERMINAL_LINK_DOWN' } })
    expect(screen.getByRole('button', { name: 'Inspect Multan 01' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Inspect Swat 01' })).toBeNull()

    fireEvent.change(filter, { target: { value: 'ONLINE_WITH_WARNINGS' } })
    expect(screen.getByRole('button', { name: 'Inspect Peshawar 02' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Inspect Multan 01' })).toBeNull()
  })

  it('shows the full CNIC and the exact terminal name in the selected-terminal users workspace', async () => {
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Users' }))
    await selectUserTerminal()
    expect(await screen.findByText(shownCnic)).toBeTruthy()
    // The terminal name ends in the 13 digits, exactly as the terminal holds it.
    expect(screen.getByText(`Ayesha-${fullCnic}`)).toBeTruthy()
    expect(document.body.textContent).not.toContain('*****')
    expect(document.body.textContent).not.toMatch(/masked cnic/i)
    expect(screen.getByRole('button', { name: /edit ayesha fatima/i })).toBeTruthy()
    fireEvent.click(screen.getByLabelText(/more actions for ayesha fatima/i))
    expect(screen.getByRole('button', { name: /delete ayesha fatima/i })).toBeTruthy()
  })

  it('marks duplicate CNIC identities with text and a non-color-only pattern', async () => {
    vi.stubGlobal('fetch', fetchStub([conflictedUser]))
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Users' }))
    await selectUserTerminal()
    const warning = await screen.findByText(/exact cnic also encoded on user 1008 \(uid 8\)/i)
    expect(warning.closest('article')?.classList.contains('identity-conflict')).toBe(true)
    expect(screen.getByRole('tab', { name: /identity review/i })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'CNIC conflict' })).toBeTruthy()
    // The duplicated CNIC is named in full, on the row and in the sentence.
    expect(warning.textContent).toBe(`${shownCnic} · Exact CNIC also encoded on user 1008 (UID 8) · correction required`)
    expect(identityConflictText(conflictedUser)).toContain('1008 (UID 8)')
    expect(identityConflictText({ ...conflictedUser, cnic_masked: fullCnic })).toContain(`${shownCnic} · `)
    expect(identityConflictText({ ...conflictedUser, identity_conflict_resolved: true })).toBe(`${shownCnic} · Verified same employee across user 1008 (UID 8)`)
    // A CNIC that cannot be read is said to be so; it is never called "masked".
    expect(identityConflictText({ ...conflictedUser, cnic_masked: null })).toBe('CNIC not readable · Exact CNIC also encoded on user 1008 (UID 8) · correction required')
    expect(identityConflictText({ ...conflictedUser, cnic_masked: null, identity_conflict_members: [] })).toBe('CNIC not readable · Exact duplicate reported by terminal · correction required')
    fireEvent.click(screen.getByRole('tab', { name: /identity review/i }))
    expect(screen.getByRole('tabpanel').querySelector('.identity-review-card strong')?.textContent).toBe(shownCnic)
    fireEvent.click(screen.getByRole('button', { name: /review same-employee alias/i }))
    expect(screen.getByRole('heading', { name: /verify same employee/i })).toBeTruthy()
    expect(screen.getByRole('heading', { name: `CNIC ${shownCnic}` })).toBeTruthy()
    expect(screen.getByText(/no zkt user, fingerprint template, uid, or attendance event is merged/i)).toBeTruthy()
    expect(screen.getByLabelText(/type “same employee”/i)).toBeTruthy()
    expect(screen.getByLabelText(/confirm administrator password/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /close dialog/i }))
    fireEvent.click(screen.getByRole('tab', { name: /directory/i }))
    fireEvent.click(screen.getByRole('button', { name: /edit ayesha fatima/i }))
    expect(
      screen.getByLabelText(/replacement cnic \(required to resolve conflict\)/i),
    ).toBeTruthy()
  })

  it('saves exact HR evidence while retaining the manual attendance hold', async () => {
    const fetchMock = fetchStub([user], true)
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Users' }))
    await selectUserTerminal()
    fireEvent.click(screen.getByRole('tab', { name: /historical backlog/i }))
    expect(await screen.findByRole('heading', { name: /historical identity backlog/i })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /enter verified hr evidence/i }))
    fireEvent.change(screen.getByLabelText(/authoritative cnic/i), {
      target: { value: fullCnic },
    })
    fireEvent.change(screen.getByLabelText(/^hr employee id/i), {
      target: { value: '5294' },
    })
    fireEvent.change(screen.getByLabelText(/audit reason/i), {
      target: { value: 'Verified against the authoritative HR directory.' },
    })
    fireEvent.change(screen.getByLabelText(/type “cl04196 -> hr 5294”/i), {
      target: { value: 'CL04196 -> HR 5294' },
    })
    fireEvent.change(screen.getByLabelText(/confirm administrator password/i), {
      target: { value: 'test-password' },
    })
    fireEvent.click(screen.getByRole('button', { name: /save verified hr evidence/i }))

    expect(await screen.findByText(/HR details saved/i)).toBeTruthy()
    const resolutionCall = fetchMock.mock.calls.find(([input, init]) =>
      String(input).includes('/historical-identities/resolve') &&
      (init as RequestInit | undefined)?.method === 'POST',
    )
    expect(resolutionCall).toBeTruthy()
    const requestBody = JSON.parse(
      String((resolutionCall?.[1] as RequestInit | undefined)?.body),
    )
    expect(requestBody).toMatchObject({
      source_user_key: 'historical-user-key',
      expected_version: 366,
      source_cnic: fullCnic,
      directory_employee_id: '5294',
      directory_service_number: 'CL04196',
      directory_employee_name: 'Dr Mehtab',
      typed_confirmation: 'CL04196 -> HR 5294',
    })
  })

  it('routes exact orphaned event cohorts through the versioned HR evidence endpoint', async () => {
    const fetchMock = fetchStub([user], false, true)
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Users' }))
    await selectUserTerminal()
    fireEvent.click(screen.getByRole('tab', { name: /historical backlog/i }))
    expect(await screen.findByText(/exact event cohort/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /enter verified hr evidence/i }))
    fireEvent.change(screen.getByLabelText(/authoritative cnic/i), {
      target: { value: fullCnic },
    })
    fireEvent.change(screen.getByLabelText(/^hr employee id/i), {
      target: { value: '5294' },
    })
    fireEvent.change(screen.getByLabelText(/audit reason/i), {
      target: { value: 'Verified exact event cohort against the HR directory.' },
    })
    fireEvent.change(screen.getByLabelText(/type “cl04999 -> hr 5294”/i), {
      target: { value: 'CL04999 -> HR 5294' },
    })
    fireEvent.change(screen.getByLabelText(/confirm administrator password/i), {
      target: { value: 'test-password' },
    })
    fireEvent.click(screen.getByRole('button', { name: /save verified hr evidence/i }))

    expect(await screen.findByText(/HR details saved/i)).toBeTruthy()
    const resolutionCall = fetchMock.mock.calls.find(([input, init]) =>
      String(input).includes('/historical-identities/resolve-event-group') &&
      (init as RequestInit | undefined)?.method === 'POST',
    )
    expect(resolutionCall).toBeTruthy()
    const requestBody = JSON.parse(
      String((resolutionCall?.[1] as RequestInit | undefined)?.body),
    )
    expect(requestBody).toMatchObject({
      group_token: 'a'.repeat(64),
      source_user_id: 'CL04999',
      source_uid: '77',
      directory_employee_id: '5294',
      directory_service_number: 'CL04999',
      directory_employee_name: 'Former Employee',
    })
  })

  it('routes linked historical cohorts to the certified current-user enrichment dialog', async () => {
    const missingIdentityUser: DeviceUser = {
      ...user,
      cnic_masked: null,
      cnic_available: false,
      identity_complete: false,
      machine_name_preview: user.display_name,
    }
    const fetchMock = fetchStub([missingIdentityUser], false, false, true)
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Users' }))
    await selectUserTerminal()
    fireEvent.click(screen.getByRole('tab', { name: /historical backlog/i }))
    fireEvent.click(await screen.findByRole('button', { name: /enrich current user/i }))
    expect(await screen.findByRole('heading', { name: /edit device user/i })).toBeTruthy()
    expect(screen.getByLabelText(/replacement cnic/i)).toBeTruthy()
  })

  it('resolves one exact legacy cohort against the unchanged current identity without an employee id', async () => {
    const currentUser: DeviceUser = {
      ...user,
      user_id: '03752',
      uid: '11',
      display_name: 'Ubaidullah',
    }
    const fetchMock = fetchStub([currentUser], false, false, false, true)
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Users' }))
    await selectUserTerminal()
    fireEvent.click(screen.getByRole('tab', { name: /historical backlog/i }))
    fireEvent.click(
      await screen.findByRole('button', { name: /verify against current identity/i }),
    )
    expect(
      screen.getByRole('heading', {
        name: /verify preserved cohort against current identity/i,
      }),
    ).toBeTruthy()
    expect(screen.queryByLabelText(/hr employee id/i)).toBeNull()
    fireEvent.change(screen.getByLabelText(/authoritative cnic/i), {
      target: { value: fullCnic },
    })
    fireEvent.change(screen.getByLabelText(/audit reason/i), {
      target: { value: 'Oracle raw capture exactly matches the current identity.' },
    })
    fireEvent.change(screen.getByLabelText(/type “03752 -> current 03752”/i), {
      target: { value: '03752 -> CURRENT 03752' },
    })
    fireEvent.change(screen.getByLabelText(/confirm administrator password/i), {
      target: { value: 'test-password' },
    })
    fireEvent.click(
      screen.getByRole('button', { name: /verify and save identity evidence/i }),
    )

    expect(await screen.findByText(/These punches now wait for your approval/i)).toBeTruthy()
    const resolutionCall = fetchMock.mock.calls.find(([input, init]) =>
      String(input).includes('/historical-identities/resolve-current-identity') &&
      (init as RequestInit | undefined)?.method === 'POST',
    )
    expect(resolutionCall).toBeTruthy()
    const requestBody = JSON.parse(
      String((resolutionCall?.[1] as RequestInit | undefined)?.body),
    )
    expect(requestBody).toMatchObject({
      group_token: 'c'.repeat(64),
      source_user_id: '03752',
      source_uid: '',
      target_user_key: user.user_key,
      expected_version: user.row_version,
      source_cnic: fullCnic,
      verified_employee_name: 'Ubaidullah',
      typed_confirmation: '03752 -> CURRENT 03752',
    })
    expect(requestBody).not.toHaveProperty('directory_employee_id')
  })

  it('communicates every state with text, icon, and border pattern', () => {
    const { container, rerender } = render(<StatusBadge state="ONLINE" />)
    expect(container.querySelector('[data-pattern="confirmed"]')).toBeTruthy()
    expect(container.querySelector('svg')).toBeTruthy()
    expect(screen.getByText('Online')).toBeTruthy()
    rerender(<StatusBadge state="WAITING_FOR_ZKT" />)
    expect(container.querySelector('[data-pattern="waiting"]')).toBeTruthy()
    expect(screen.getByText('Waiting for ZKT')).toBeTruthy()
    const badge = screen.getByLabelText('Status: WAITING FOR ZKT')
    expect(badge.getAttribute('title')).toBe('Waiting for ZKT')
  })

  it('keeps the full accessible status when a long pill label must be visually truncated', () => {
    render(<StatusBadge state="SOURCE_RECOVERY_EPOCH_ACTIVATED" />)
    const badge = screen.getByLabelText('Status: SOURCE RECOVERY EPOCH ACTIVATED')
    expect(badge.getAttribute('title')).toBe('Source recovery epoch activated')
    expect(badge.textContent).toContain('Source recovery epoch activated')
  })

  it('renders an unknown status instead of crashing on a partial API response', () => {
    const { container } = render(<StatusBadge state={undefined} />)
    expect(screen.getByText('Unknown')).toBeTruthy()
    expect(container.querySelector('[data-pattern="notice"]')).toBeTruthy()
  })

  it('maps the complete operational status taxonomy without relying on color', () => {
    const { container, rerender } = render(<StatusBadge state="COMPLETED" />)
    expect(container.querySelector('[data-pattern="confirmed"]')).toBeTruthy()
    rerender(<StatusBadge state="WARNING" />)
    expect(container.querySelector('[data-pattern="waiting"]')).toBeTruthy()
    rerender(<StatusBadge state="HIGH" />)
    expect(container.querySelector('[data-pattern="blocked"]')).toBeTruthy()
  })

  it('converts PKT attendance ranges to identical UTC bounds in every browser timezone', () => {
    expect(pktInputToUtc('2026-08-09T00:00')).toBe('2026-08-08T19:00:00.000Z')
    expect(pktInputToUtc('2026-08-09T23:59')).toBe('2026-08-09T18:59:00.000Z')
    expect(pktTodayBounds(new Date('2026-08-08T20:00:00.000Z'))).toEqual({
      from: '2026-08-09T00:00',
      to: '2026-08-09T23:59',
    })
  })

  it('updates firmware in the selected zones with one click and no password, reason or typed version', async () => {
    // Finish the lazy module's test-time transform before timing interactions.
    // The browser suite exercises route loading from the production bundle.
    await import('./features/Firmware')
    const fetchMock = fetchStub()
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Firmware' }))
    expect(await screen.findByRole('heading', { name: 'Firmware', level: 1 })).toBeTruthy()
    const update = screen.getByRole('button', { name: 'Update firmware' }) as HTMLButtonElement
    await waitFor(() => expect(update.disabled).toBe(false))
    fireEvent.click(update)

    // The newest publishable release is preselected; only its HIL target's zone is offered.
    expect((screen.getByLabelText('Release') as HTMLSelectElement).value).toBe('release-2-2-4')
    expect(screen.queryByLabelText('Administrator password')).toBeNull()
    expect(screen.queryByLabelText('Audited reason')).toBeNull()
    expect(screen.queryByLabelText(/Type exact version/)).toBeNull()
    const start = screen.getByRole('button', { name: 'Update 0 zones' }) as HTMLButtonElement
    expect(start.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Select all eligible' }))
    expect((screen.getByRole('checkbox', { name: new RegExp(device.zone_id) }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Update 1 zone' }))

    expect(await screen.findByText(/1 device queued/)).toBeTruthy()
    const bulkCalls = fetchMock.mock.calls.filter(
      ([input, init]) => String(input).endsWith('/api/v1/firmware/campaigns/bulk') && init?.method === 'POST',
    )
    expect(bulkCalls).toHaveLength(1)
    const body = JSON.parse(String(bulkCalls[0]?.[1]?.body))
    expect(body).toEqual({
      release_id: 'release-2-2-4',
      zone_ids: [device.zone_id],
      idempotency_key: expect.stringMatching(/^firmware-bulk:/),
    })
    // The old single-zone flow (preflight, then create) is not used.
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith('/campaigns/preflight'))).toBe(false)
  })

  it('shows stability warnings and a waiting offline device as information after a one-click update', async () => {
    await import('./features/Firmware')
    const base = fetchStub()
    const warning = {
      code: 'ESP_RESET_RATE_HIGH',
      connector_id: device.connector_id,
      display_name: device.display_name,
      message: `${device.display_name}: 46 ESP resets in 30 online hours on 2.6.15 over 7 days (1.53/h; the warning threshold is 0.5/h).`,
    }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/v1/firmware/campaigns/bulk')) {
        return response({
          release_id: 'release-2-2-4',
          created: 1,
          results: [{
            zone_id: device.zone_id, outcome: 'CREATED', campaign_id: 'campaign-one', status: 'ACTIVE', message: null,
            stability_warnings: [warning], eligible: 1, fleet_hold: 'NATIONWIDE_TARGET_OFFLINE', closed: [],
          }],
        })
      }
      return base(input, init)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: 'Firmware' }))
    expect(await screen.findByRole('heading', { name: 'Firmware', level: 1 })).toBeTruthy()
    const update = screen.getByRole('button', { name: 'Update firmware' }) as HTMLButtonElement
    await waitFor(() => expect(update.disabled).toBe(false))
    fireEvent.click(update)
    fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(device.zone_id) }))
    fireEvent.click(screen.getByRole('button', { name: 'Update 1 zone' }))
    expect(await screen.findByText(/46 ESP resets in 30 online hours/)).toBeTruthy()
    expect(screen.getByText(/Created; waiting for the device to come online/)).toBeTruthy()
    expect(screen.queryByLabelText(/Override the stability warnings/)).toBeNull()
  })

  it('returns to the login screen when any request reports an expired session', async () => {
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    vi.stubGlobal('fetch', vi.fn(async () => response({ detail: 'Session expired.' }, 401)))
    await api('/api/v1/protected-test').catch(() => undefined)
    expect(await screen.findByText(/sign in to the national device operations console/i)).toBeTruthy()
  })

  it('keeps command progress visible when a legacy command envelope has no status', () => {
    render(
      <CommandProgress
        command={{
          command_id: 'restart-command',
          type: 'command',
          status: undefined,
          created_at: '2026-07-23T12:00:00Z',
          expires_at: null,
        } as unknown as Parameters<typeof CommandProgress>[0]['command']}
        onCancel={async () => undefined}
      />,
    )
    expect(screen.getByRole('heading', { name: 'Unknown' })).toBeTruthy()
    expect(screen.getByText(/ADD has saved this request/i)).toBeTruthy()
  })

  it('renders only allowlisted alert diagnostics', async () => {
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: /alerts/i }))
    expect(await screen.findByText(/Category HTTP_503 · HTTP 503 · Attempt 4/i)).toBeTruthy()
    expect(await screen.findByRole('heading', { name: /attendance quarantine/i })).toBeTruthy()
    expect(screen.getByText(/ATTENDANCE_EVENT_STRING_PATTERN_MISMATCH · event_uid/i)).toBeTruthy()
    expect(screen.getByText(/valid and newer punches continue/i)).toBeTruthy()
    expect(document.body.textContent).not.toContain('must-not-render')
    expect(document.body.textContent).not.toContain(fullCnic)
    expect(formatAlertDiagnostics({ failure_category: 'unsafe detail!', secret: 'x' })).toBe('')
  })

  it('renders bounded device-health evidence, binding, latch, rejection types, and resolution', () => {
    expect(formatAlertDiagnostics({
      diagnostics_schema_version: 2,
      boot_id: '1a2b3c4d-5e6f-4a1b-8c2d-0123456789ab',
      firmware_version: '2.5.2',
      binding: 'INFERRED_PREVIOUS',
      evidence: { summary: 'add_delivery STOPPED · restarts 3', workers: [{ name: 'add_delivery', state: 'STOPPED' }] },
      latch: { kind: 'LED_LATCH_NO_IO_ERRORS', source: 'add_connector.c:3764', firmware_version: '2.6.15' },
      resolution: { kind: 'OPERATOR', actor: 'StateHealthAdmin', reason: 'Stranded by the recovery image.', at: '2026-10-10T08:00:00Z' },
    })).toBe(
      'Evidence: add_delivery STOPPED · restarts 3 · Firmware 2.5.2 · boot 1a2b3c4d · Inferred on an earlier boot · '
      + 'LED latch: no I/O errors this boot · Resolved by StateHealthAdmin',
    )
    expect(formatAlertDiagnostics({
      message_type: 'log',
      error_type: 'ValidationError',
      error_category: 'SCHEMA_INVALID',
      types: { heartbeat: { count: 2 }, queue_evidence: { count: 1 }, 'not a type!': {} },
      resolution: { kind: 'MESSAGE_ACCEPTED', at: '2026-10-10T08:00:00Z' },
    })).toBe('Rejected heartbeat, queue_evidence · Resolved: message accepted')
    expect(formatAlertDiagnostics({ message_type: 'heartbeat', error_category: 'DATABASE_UNAVAILABLE' })).toBe('Rejected heartbeat')
    expect(formatAlertDiagnostics({ message_type: 'heartbeat' })).toBe('')
    expect(formatAlertDiagnostics({ evidence: { summary: 'x'.repeat(400) } })).toBe(`Evidence: ${'x'.repeat(300)}`)
    expect(formatAlertDiagnostics({ firmware_version: '<script>', boot_id: 'bad boot', binding: 'lower', latch: 'LED' })).toBe('')
  })

  it('requires audited step-up to reveal and review attendance quarantine', async () => {
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(screen.getByRole('link', { name: /alerts/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^review$/i }))
    expect(await screen.findByRole('heading', { name: /review quarantined attendance/i })).toBeTruthy()

    const reason = screen.getByLabelText(/audited reason/i)
    const password = screen.getByLabelText(/administrator password/i)
    fireEvent.change(reason, { target: { value: 'Inspect retained malformed source evidence.' } })
    fireEvent.change(password, { target: { value: 'local-quarantine-step-up' } })
    fireEvent.click(screen.getByRole('button', { name: /reveal evidence/i }))
    expect(await screen.findByText(/protected-attendance-evidence/i)).toBeTruthy()
    const revealCall = vi.mocked(fetch).mock.calls.find(([path, init]) =>
      String(path).endsWith('/api/v1/attendance-quarantine/91/reveal') && init?.method === 'POST')
    expect(revealCall).toBeTruthy()
    expect(JSON.parse(String(revealCall?.[1]?.body)).idempotency_key).toMatch(/^attendance-quarantine-reveal:/)
    expect(document.body.textContent).not.toContain('local-quarantine-step-up')
    fireEvent.click(screen.getByRole('button', { name: /hide now/i }))
    expect(screen.queryByText(/protected-attendance-evidence/i)).toBeNull()

    fireEvent.change(reason, { target: { value: 'Confirmed malformed source evidence.' } })
    fireEvent.change(password, { target: { value: 'local-quarantine-step-up' } })
    fireEvent.click(screen.getByRole('button', { name: /mark reviewed/i }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([path, init]) =>
      String(path).endsWith('/api/v1/attendance-quarantine/91/review') && init?.method === 'POST')).toBe(true))
    const reviewCall = vi.mocked(fetch).mock.calls.find(([path, init]) =>
      String(path).endsWith('/api/v1/attendance-quarantine/91/review') && init?.method === 'POST')
    expect(JSON.parse(String(reviewCall?.[1]?.body)).idempotency_key).toMatch(/^attendance-quarantine-review:/)
    expect(screen.queryByRole('heading', { name: /review quarantined attendance/i })).toBeNull()
  })

  it('shows durable command progress without relying on hue', () => {
    const { container } = render(
      <CommandProgress
        command={{
          command_id: 'command-one',
          type: 'UPDATE_USER',
          status: 'WAITING_FOR_ZKT',
          created_at: '2026-07-13T12:00:00Z',
          expires_at: '2026-07-13T12:30:00Z',
        }}
        onCancel={async () => undefined}
      />,
    )
    expect(screen.getByRole('heading', { name: 'Waiting for ZKT' })).toBeTruthy()
    expect(screen.getByText(/ADD has saved this request/i)).toBeTruthy()
    expect(container.querySelector('.pattern-waiting')).toBeTruthy()
    expect(screen.getByRole('button', { name: /cancel before execution/i })).toBeTruthy()
  })

  it('supports semantic keyboard tabs, Escape close, and focus restoration', async () => {
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    fireEvent.click(await screen.findByRole('button', { name: /Islamabad, 1 device, All online/i }))
    const inspect = await screen.findByRole('button', { name: `Inspect ${device.display_name}` })
    // The list of the location takes the keyboard a moment after the press. Without this wait it could take it from the button.
    await waitFor(() => expect(document.activeElement?.id).toBe('fleet-location-panel'))
    inspect.focus()
    fireEvent.click(inspect)
    expect(await screen.findByRole('dialog')).toBeTruthy()
    const overview = screen.getByRole('tab', { name: 'Overview' })
    expect(overview.getAttribute('aria-controls')).toBe('device-tabpanel')
    fireEvent.keyDown(overview, { key: 'ArrowRight' })
    const logs = screen.getByRole('tab', { name: 'Live logs' })
    expect(logs.getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe('device-tab-logs')
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // The focus goes back in an effect that runs just after the dialog is gone.
    await waitFor(() => expect(document.activeElement).toBe(inspect))
  })
})

describe('user-operation safety rules', () => {
  it('builds a valid UTF-8 24-byte machine-name projection', () => {
    const preview = buildMachinePreview('زارا State Life Employee', fullCnic, true)
    expect(new TextEncoder().encode(preview).length).toBeLessThanOrEqual(24)
    expect(preview.endsWith(`-S-${fullCnic}`)).toBe(true)
  })

  it('validates CNIC, numeric override, password, and typed deletion confirmation', () => {
    expect(
      validateUserDraft({
        displayName: 'Ayesha',
        cnic: '123',
        password: 'secret',
      }),
    ).toMatch(/13 digits/)
    expect(
      validateUserDraft({
        displayName: 'Ayesha',
        cnic: fullCnic,
        password: 'secret',
        userIdOverride: 'employee-seven',
      }),
    ).toMatch(/numeric/)
    expect(confirmationMatches('Ayesha Fatima', user)).toBe(true)
    expect(confirmationMatches('1007', user)).toBe(true)
    expect(confirmationMatches('Ayesha', user)).toBe(false)
  })
})

// Captures realtime listeners so a test can emit topics like the server does.
class CapturingEventSource {
  static latest: CapturingEventSource | null = null
  static CLOSED = 2
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: (() => void) | null = null
  listeners = new Map<string, Array<() => void>>()
  constructor(_url: string, _options?: EventSourceInit) {
    CapturingEventSource.latest = this
  }
  addEventListener(name: string, listener: () => void) {
    this.listeners.set(name, [...(this.listeners.get(name) || []), listener])
  }
  close() {}
  emit(name: string) {
    this.listeners.get(name)?.forEach((listener) => listener())
  }
}

describe('realtime refresh budget', () => {
  const calls = (fetchMock: ReturnType<typeof fetchStub>, path: string) =>
    fetchMock.mock.calls.filter(([input]) => String(input) === path).length

  beforeEach(() => {
    // A request still in flight from an earlier test must not satisfy this one.
    queryClient.clear()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    window.history.replaceState({}, '', '/fleet')
    vi.stubGlobal('EventSource', CapturingEventSource)
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    CapturingEventSource.latest = null
  })

  it('refreshes devices on device events at most every 3 s and never refetches the overview for punches', async () => {
    const fetchMock = fetchStub()
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    await waitFor(() => expect(calls(fetchMock, '/api/v1/devices')).toBe(1))
    expect(calls(fetchMock, '/api/v1/overview')).toBe(1)
    const stream = await waitFor(() => {
      expect(CapturingEventSource.latest).toBeTruthy()
      return CapturingEventSource.latest as CapturingEventSource
    })

    // A force release streams thousands of attendance batches.
    for (let index = 0; index < 40; index += 1) {
      stream.emit('attendance_batch')
      stream.emit('attendance')
      await vi.advanceTimersByTimeAsync(150)
    }
    expect(calls(fetchMock, '/api/v1/overview')).toBe(1)
    expect(calls(fetchMock, '/api/v1/devices')).toBe(1)

    // Ten heartbeats and command updates in 1.5 s: one immediate device-list
    // read and one trailing read for the rest, never one per event.
    for (let index = 0; index < 10; index += 1) {
      stream.emit(index % 2 ? 'heartbeat' : 'command_update')
      await vi.advanceTimersByTimeAsync(150)
    }
    expect(calls(fetchMock, '/api/v1/devices')).toBe(2)
    // Device events also refresh the overview, but only once the 15 s Fleet
    // interval since the first overview read has passed.
    expect(calls(fetchMock, '/api/v1/overview')).toBe(1)
    await vi.advanceTimersByTimeAsync(3000)
    await waitFor(() => expect(calls(fetchMock, '/api/v1/devices')).toBe(3))
    await vi.advanceTimersByTimeAsync(6000)
    expect(calls(fetchMock, '/api/v1/devices')).toBe(3)
    // One trailing overview read for all ten events, never one per event.
    await waitFor(() => expect(calls(fetchMock, '/api/v1/overview')).toBe(2))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(calls(fetchMock, '/api/v1/overview')).toBe(2)
    // The list never falls back to its loading state during a background refresh.
    expect(screen.queryByText(/loading live fleet/i)).toBeNull()
  })

  it('refreshes the overview for alerts at most every 15 s on the Fleet page', async () => {
    const fetchMock = fetchStub()
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    await waitFor(() => expect(calls(fetchMock, '/api/v1/overview')).toBe(1))
    const stream = CapturingEventSource.latest as CapturingEventSource
    const start = Date.now()

    stream.emit('alert')
    await vi.advanceTimersByTimeAsync(500)
    stream.emit('alert')
    await vi.advanceTimersByTimeAsync(Math.max(0, start + 13_000 - Date.now()))
    expect(calls(fetchMock, '/api/v1/overview')).toBe(1)
    await vi.advanceTimersByTimeAsync(Math.max(0, start + 15_500 - Date.now()))
    await waitFor(() => expect(calls(fetchMock, '/api/v1/overview')).toBe(2))
    // Alerts do not re-read the device list.
    expect(calls(fetchMock, '/api/v1/devices')).toBe(1)
  })

  it('refreshes the Fleet tiles on device events, throttled to 15 s (classic-integration-3)', async () => {
    const fetchMock = fetchStub()
    vi.stubGlobal('fetch', fetchMock)
    render(<App />)
    await screen.findByRole('heading', { name: 'Fleet', level: 1 })
    await waitFor(() => expect(calls(fetchMock, '/api/v1/overview')).toBe(1))
    const stream = CapturingEventSource.latest as CapturingEventSource
    const start = Date.now()

    // A board goes offline: the server sends a heartbeat/device event, not 'alert'.
    for (let index = 0; index < 20; index += 1) {
      stream.emit('heartbeat')
      await vi.advanceTimersByTimeAsync(500)
    }
    await vi.advanceTimersByTimeAsync(Math.max(0, start + 13_000 - Date.now()))
    expect(calls(fetchMock, '/api/v1/overview')).toBe(1)
    await vi.advanceTimersByTimeAsync(Math.max(0, start + 15_500 - Date.now()))
    await waitFor(() => expect(calls(fetchMock, '/api/v1/overview')).toBe(2))
    await vi.advanceTimersByTimeAsync(Math.max(0, start + 29_000 - Date.now()))
    expect(calls(fetchMock, '/api/v1/overview')).toBe(2)
  })
})

describe('overview metrics time', () => {
  it('formats the server computation time and stays silent when the backend omits it', () => {
    const base: Overview = { total: 1, open_alerts: 0, active_leases: 0 }
    expect(metricsTime(base)).toBeNull()
    expect(metricsTime({ ...base, metrics_computed_at: 'not-a-date' } as Overview)).toBeNull()
    expect(metricsTime({ ...base, metrics_computed_at: '2026-11-04T09:15:42Z' } as Overview))
      .toBe(new Date('2026-11-04T09:15:42Z').toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit', second: '2-digit' }))
  })
})
