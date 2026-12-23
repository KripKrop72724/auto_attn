import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device, FirmwareCampaign, FirmwareDeployment, FirmwareRollbackDiagnosis } from '../types'
import { FirmwareView } from './Firmware'
import { RollbackEvidence } from './FirmwareRetry'

const NOTHING_LEFT =
  'Nothing is left to install here. To try again, press Update firmware and choose this zone, or Retry in Inspect deployments if it is offered.'

const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const deployment = (changes: Partial<FirmwareDeployment> = {}) => ({
  deployment_id: 'deployment-1', connector_id: 'connector-1', display_name: 'Mirpur 01', hardware_id: '02:00:00:00:00:01',
  zone_id: 'ZONE-MIRPUR-01', status: 'FAILED', previous_version: '3.1.4', target_version: '3.1.7', bytes_written: 0,
  attempt_count: 1, error_code: null, error_message: null, offered_at: null, completed_at: null,
  updated_at: '2026-10-23T08:00:00Z', transport_diagnostics: null, rollback_diagnosis: null, retry: null, events: [],
  ...changes,
}) as unknown as FirmwareDeployment

const campaign = (changes: Partial<FirmwareCampaign> = {}) => ({
  campaign_id: 'campaign-1', release_id: 'zone-lite-3.1.7', release_state: 'AVAILABLE', zone_id: 'ZONE-MIRPUR-01',
  zone_name: 'Mirpur 01', version: '3.1.7', status: 'PAUSED', eligible: 1, legacy_skipped: 0, counts: { FAILED: 1 },
  pause_reason: 'Stopped after a failure.', actor: 'operator', reason: 'One-click firmware update',
  deployments: [], waiting: null, created_at: '2026-10-23T08:00:00Z', updated_at: '2026-10-23T08:00:00Z',
  archived_at: null, archived_by: null, ...changes,
}) as FirmwareCampaign

const show = (row: FirmwareCampaign, section: 'campaigns' | 'overview' = 'campaigns') => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/v1/firmware/releases') {
      return response({ enabled: true, hil_enabled: true, rows: [], next_cursor: null, filtered_total: 0, totals: { all: 0 } })
    }
    if (url.pathname === '/api/v1/firmware/campaigns') {
      return response({ enabled: true, hil_enabled: true, rows: [{ ...row, deployments: [] }], next_cursor: null, filtered_total: 1, totals: { campaigns: { all: 1 }, deployments: { all: 1 }, archived_campaigns: 0 } })
    }
    return response(row)
  }))
  const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
  return render(<FirmwareView devices={[] as Device[]} revision={0} toast={toast} section={section} onSection={vi.fn()} />)
}

const openDrawer = async () => {
  fireEvent.click(await screen.findByRole('button', { name: /Inspect deployments/ }))
  const drawer = await screen.findByRole('dialog', { name: 'Firmware rollout evidence' })
  await within(drawer).findByText('Deployment state')
  return drawer
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Resume on a stopped update', () => {
  it('is grey, with the reason in the red box, when no device is left to update', async () => {
    show(campaign())
    const resume = await screen.findByRole('button', { name: 'Resume campaign for Mirpur 01' }) as HTMLButtonElement
    expect(resume.disabled).toBe(true)
    expect(resume.title).toBe(NOTHING_LEFT)
    const box = screen.getByText('Rollout paused').parentElement as HTMLElement
    expect(box.textContent).toBe(`Rollout pausedStopped after a failure.${NOTHING_LEFT}`)
    expect((screen.getByRole('button', { name: /Cancel campaign/ }) as HTMLButtonElement).disabled).toBe(false)
    const drawer = await openDrawer()
    expect((within(drawer).getByRole('button', { name: 'Resume rollout' }) as HTMLButtonElement).disabled).toBe(true)
    expect(within(drawer).getByText(/Stopped after a failure\./).textContent).toContain(NOTHING_LEFT)
  })

  it.each([
    ['a device still waits', { counts: { FAILED: 1, PENDING: 1 } }],
    ['a test release still needs its checks', { counts: { FAILED: 1, SUCCEEDED: 1 }, release_state: 'HIL_ONLY' }],
  ])('stays usable while %s', async (_name, changes) => {
    show(campaign(changes as Partial<FirmwareCampaign>))
    expect((await screen.findByRole('button', { name: 'Resume campaign for Mirpur 01' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByText(NOTHING_LEFT)).toBeNull()
  })
})

describe('the numbers of an update after a retry', () => {
  it('asks for no attention once the update is completed', async () => {
    show(campaign({ status: 'COMPLETED', pause_reason: null, counts: { FAILED: 1, SUCCEEDED: 1 } }))
    expect(await screen.findByText('1 succeeded · 0 active · 0 attention')).toBeTruthy()
  })

  it('still counts a failure while the update is open', async () => {
    show(campaign())
    expect(await screen.findByText('0 succeeded · 0 active · 1 attention')).toBeTruthy()
  })
})

it('says on the card and in the window that an update waits for an offline device', async () => {
  const code = 'NATIONWIDE_TARGET_OFFLINE'
  show(campaign({
    status: 'ACTIVE', pause_reason: null, counts: { PENDING: 1 },
    waiting: { connector_id: 'connector-1', display_name: 'Mirpur 01', code, message: null },
    deployments: [deployment({ status: 'PENDING', error_code: code })],
  }))
  expect(await screen.findByText('Waiting for the device to come online')).toBeTruthy()
  const drawer = await openDrawer()
  expect(within(drawer).getByText('Hold').nextElementSibling?.textContent).toBe(
    `Waiting for the device to come online (${code})`)
})

describe('why an update failed', () => {
  it.each([
    [{ error_code: 'BOOT_HEALTH_TIMEOUT' }, 'Failure',
      'The new version started but did not pass its health check in time. (BOOT_HEALTH_TIMEOUT)'],
    [{ error_code: 'BOOT_HEALTH_TIMEOUT', error_message: 'storage exception REFUSED: X' }, 'Failure',
      'The new version started but did not pass its health check in time. storage exception REFUSED: X (BOOT_HEALTH_TIMEOUT)'],
    [{ error_code: 'IMAGE_LENGTH_MISMATCH' }, 'Failure',
      'The downloaded file did not match this release and was not used. (IMAGE_LENGTH_MISMATCH)'],
    [{ error_code: 'BOOT_CONFIRM_CAP' }, 'Failure',
      'The new version could not finish its health check within 4 hours. (BOOT_CONFIRM_CAP)'],
    [{ error_code: 'NEW_CODE' }, 'Failure', 'The device gave no further reason. (NEW_CODE)'],
    [{ error_code: 'NEW_CODE', error_message: 'Stored text.' }, 'Failure', 'Stored text. (NEW_CODE)'],
    [{ error_code: 'WAITING_FOR_HIK_SAFEPOINT', status: 'READY_TO_BOOT' }, 'Last report',
      'Downloaded. Waiting for a safe moment before the restart. (WAITING_FOR_HIK_SAFEPOINT)'],
  ])('puts plain words before the code: %o', async (changes, label, text) => {
    show(campaign({ deployments: [deployment(changes as Partial<FirmwareDeployment>)] }))
    const drawer = await openDrawer()
    expect(within(drawer).getByText(label).nextElementSibling?.textContent).toBe(text)
  })

  it('says that the device went back, and keeps the details for IT', () => {
    render(<RollbackEvidence diagnosis={{
      classification: 'UNCLASSIFIED', unclassified_reasons: ['FAILURE_REPORT_RECEIVED', 'NO_BOOT_EVIDENCE'],
    } as unknown as FirmwareRollbackDiagnosis} />)
    expect(screen.getByText("The device went back to its previous version. The line “Failure” above says what is known. For IT: failure report received, no boot evidence.")).toBeTruthy()
  })
})
