import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import type { CleanupPreview, CleanupPreviewRow, Device } from '../types'
import { HealthCleanupDialog, PESHAWAR_FIRST_SCOPE } from './HealthCleanupDialog'

const [FIRST, SECOND] = PESHAWAR_FIRST_SCOPE

const device = (connectorId: string, name: string): Device => ({
  connector_id: connectorId,
  hardware_id: '02:00:00:00:00:01',
  zone_id: name.toUpperCase().replace(' ', '-'),
  zone_name: 'Zone',
  device_id: '1',
  display_name: name,
  state: 'DEGRADED',
  connected: true,
  firmware_version: '2.5.2',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: '2026-10-10T08:00:00Z',
  current_activity: 'LIVE_CAPTURE',
  last_error_code: null,
  zkt: null,
})
const devices = [device(FIRST, 'First device'), device(SECOND, 'Second device'), device('connector-third', 'Third device')]

const row = (alertId: number, overrides: Partial<CleanupPreviewRow> = {}): CleanupPreviewRow => ({
  alert_id: alertId, connector_id: FIRST, code: 'ESP_DELIVERY_WORKER_FAULT', state: 'OPEN', class: 'STRANDED_DIAGNOSTICS', default_selected: true,
  rationale: 'Raised on an earlier boot.', evidence: null,
  raising_firmware: '2.6.27', raising_boot_id: null, current_firmware: '2.5.2', current_boot_id: null,
  last_seen_at: '2026-10-08T10:00:00Z', ...overrides,
})
const effect = (connectorId: string, errorFix = false) => ({
  connector_id: connectorId, display_name: devices.find((item) => item.connector_id === connectorId)?.display_name || connectorId,
  lifecycle_state: 'DEGRADED', derived_lifecycle_before: 'DEGRADED', derived_lifecycle_after: 'ONLINE',
  last_error_before: 'DEVICE_MESSAGE_REJECTED', last_error_after: null, error_fix: errorFix, hold_effects: [], residuals: [],
})
const previewOf = (overrides: Partial<CleanupPreview> = {}): CleanupPreview => ({
  digest: 'd'.repeat(64),
  expires_at: '2099-10-10T08:15:00Z',
  signature: 's'.repeat(64),
  typed_confirmation: 'RESOLVE 2 ALERTS ON 2 DEVICES',
  suggested_first_scope: [FIRST, SECOND],
  rows: [row(501), row(601, { connector_id: SECOND })],
  connectors: [effect(FIRST), effect(SECOND)],
  blocked: [],
  skipped: [],
  counts: { rows: 2, selected: 2, blocked: 0, skipped: 0 },
  ...overrides,
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
let currentPreview: CleanupPreview
let applyAnswer: () => Response | Promise<Response>
let previewAnswer: () => Response | Promise<Response>

const applied = () => vi.mocked(fetch).mock.calls
  .filter(([input]) => String(input).endsWith('/cleanup/apply'))
  .map(([, init]) => JSON.parse(String(init?.body)))

const openWindow = () => {
  const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
  render(<HealthCleanupDialog devices={devices} toast={toast} onClose={vi.fn()} />)
  const dialog = screen.getByRole('dialog', { name: 'Stranded alert review' })
  fireEvent.click(within(dialog).getByRole('radio', { name: /Peshawar 02/ }))
  return dialog
}
const runPreview = async (dialog: HTMLElement) => {
  fireEvent.click(within(dialog).getByRole('button', { name: /Preview stranded alerts|Run the preview again/ }))
  await within(dialog).findByRole('heading', { name: '2. Review the preview' })
}
const applyButton = (dialog: HTMLElement) => within(dialog).getByRole('button', { name: 'Apply cleanup' }) as HTMLButtonElement
const fill = (dialog: HTMLElement, phrase: string) => {
  fireEvent.change(within(dialog).getByLabelText('Audited reason'), { target: { value: 'Old alerts, checked with IT.' } })
  fireEvent.change(within(dialog).getByLabelText(/^Type RESOLVE/), { target: { value: phrase } })
  fireEvent.change(within(dialog).getByLabelText('Administrator password'), { target: { value: 'local-step-up' } })
}
const selectedText = (dialog: HTMLElement) => dialog.querySelector('#health-cleanup-preview-title + p')?.textContent || ''

describe('Stranded alert review window', () => {
  beforeEach(() => {
    currentPreview = previewOf()
    previewAnswer = () => json(currentPreview)
    applyAnswer = () => json({ request_id: 'device-health-cleanup:applied', resolved_alert_ids: [501, 601], residual_alert_ids: [] })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path.endsWith('/cleanup/preview')) return previewAnswer()
      if (path.endsWith('/cleanup/apply')) return applyAnswer()
      throw new Error(`Unexpected request: ${path}`)
    }))
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('asks for a phrase that counts the ticked alerts, not the ones the server suggested', async () => {
    currentPreview = previewOf({
      typed_confirmation: 'RESOLVE 3 ALERTS ON 2 DEVICES',
      rows: [row(501), row(502, { code: 'ESP_DURABILITY_FAULT' }), row(601, { connector_id: SECOND })],
    })
    const dialog = openWindow()
    await runPreview(dialog)
    expect((within(dialog).getByRole('checkbox', { name: /Resolve alert 502/ }) as HTMLInputElement).checked).toBe(false)
    expect(within(dialog).getByLabelText('Type RESOLVE 2 ALERTS ON 2 DEVICES')).toBeTruthy()
    fill(dialog, 'RESOLVE 2 ALERTS ON 2 DEVICES')
    fireEvent.click(applyButton(dialog))
    expect(await within(dialog).findByText(/Cleanup applied/)).toBeTruthy()
    expect(applied()[0]).toMatchObject({ alert_ids: [501, 601], typed_confirmation: 'RESOLVE 2 ALERTS ON 2 DEVICES' })
  })

  it('accepts the phrase with a space before or after it', async () => {
    const dialog = openWindow()
    await runPreview(dialog)
    fill(dialog, ' RESOLVE 2 ALERTS ON 2 DEVICES ')
    expect(applyButton(dialog).disabled).toBe(false)
    fireEvent.click(applyButton(dialog))
    await within(dialog).findByText(/Cleanup applied/)
    expect(applied()[0].typed_confirmation).toBe('RESOLVE 2 ALERTS ON 2 DEVICES')
    cleanup()
    const again = openWindow()
    await runPreview(again)
    fill(again, 'RESOLVE 2 ALERTS ON 2  DEVICES')
    expect(applyButton(again).disabled).toBe(true)
  })

  it('says a refusal only once', async () => {
    applyAnswer = () => json({ detail: { code: 'CONFIRMATION_MISMATCH', message: 'The typed confirmation does not match the selection.' } }, 409)
    const dialog = openWindow()
    await runPreview(dialog)
    fill(dialog, 'RESOLVE 2 ALERTS ON 2 DEVICES')
    fireEvent.click(applyButton(dialog))
    const refusal = await within(dialog).findByRole('alert')
    expect(refusal.textContent).toBe('The typed confirmation does not match the selection. Nothing was changed. Type the phrase exactly as shown.')
  })

  it('ticks only the first 200 alerts, says so, and names the rest after the clean-up', async () => {
    currentPreview = previewOf({ rows: Array.from({ length: 201 }, (_item, index) => row(index + 1)), connectors: [effect(FIRST)] })
    const dialog = openWindow()
    await runPreview(dialog)
    expect((dialog.querySelector('[aria-label^="Resolve alert 200 "]') as HTMLInputElement).checked).toBe(true)
    expect((dialog.querySelector('[aria-label^="Resolve alert 201 "]') as HTMLInputElement).checked).toBe(false)
    const note = '201 alerts are ready for clean-up. ADD takes at most 200 at one time and has ticked the first 200. Apply these, then run the preview again for the rest.'
    // Above the list, and again beside the button.
    expect(within(dialog).getAllByText(note)).toHaveLength(2)
    fill(dialog, 'RESOLVE 200 ALERTS ON 1 DEVICE')
    expect(applyButton(dialog).disabled).toBe(false)
    fireEvent.click(applyButton(dialog))
    expect(await within(dialog).findByText('Run the preview again for the rest.')).toBeTruthy()
    expect(applied()[0].alert_ids).toHaveLength(200)
    expect(within(dialog).queryByText(note)).toBeNull()
  }, 20_000)

  it('ticks only the first 50 device errors and says so', async () => {
    currentPreview = previewOf({ rows: [], connectors: Array.from({ length: 51 }, (_item, index) => effect(`connector-${index}`, true)) })
    const dialog = openWindow()
    await runPreview(dialog)
    expect(within(dialog).getAllByText(/^51 device errors are ready\. ADD takes at most 50 at one time/)).toHaveLength(2)
    expect(within(dialog).getByLabelText('Type RESOLVE 0 ALERTS ON 50 DEVICES')).toBeTruthy()
  })

  it('does not speak of a rest when everything fits', async () => {
    const dialog = openWindow()
    await runPreview(dialog)
    expect(within(dialog).queryByText(/at one time/)).toBeNull()
    fill(dialog, 'RESOLVE 2 ALERTS ON 2 DEVICES')
    fireEvent.click(applyButton(dialog))
    await within(dialog).findByText(/Cleanup applied/)
    expect(within(dialog).queryByText('Run the preview again for the rest.')).toBeNull()
  })

  it('blocks the clean-up while the list belongs to devices chosen before', async () => {
    const dialog = openWindow()
    await runPreview(dialog)
    fill(dialog, 'RESOLVE 2 ALERTS ON 2 DEVICES')
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Resolve alert 601/ }))
    fireEvent.change(within(dialog).getByLabelText(/^Type RESOLVE/), { target: { value: 'RESOLVE 1 ALERT ON 1 DEVICE' } })
    expect(applyButton(dialog).disabled).toBe(false)
    const note = 'This list is for the devices you chose before. Run the preview again to see the new choice.'
    fireEvent.click(within(dialog).getByRole('radio', { name: /All devices/ }))
    expect(applyButton(dialog).disabled).toBe(true)
    expect(within(dialog).getAllByText(note)).toHaveLength(2)
    // Back to the first choice: the list and its ticks are still there.
    fireEvent.click(within(dialog).getByRole('radio', { name: /Peshawar 02/ }))
    expect(within(dialog).queryByText(note)).toBeNull()
    expect(applyButton(dialog).disabled).toBe(false)
    expect((within(dialog).getByRole('checkbox', { name: /Resolve alert 601/ }) as HTMLInputElement).checked).toBe(false)
  })

  it('notices one more or one less chosen device, in whatever order they are ticked', async () => {
    const dialog = openWindow()
    fireEvent.click(within(dialog).getByRole('radio', { name: /Chosen devices/ }))
    const pick = (name: RegExp) => fireEvent.click(within(dialog).getByRole('checkbox', { name }))
    pick(/^First device/)
    pick(/^Second device/)
    await runPreview(dialog)
    fill(dialog, 'RESOLVE 2 ALERTS ON 2 DEVICES')
    expect(applyButton(dialog).disabled).toBe(false)
    pick(/^Third device/)
    expect(applyButton(dialog).disabled).toBe(true)
    pick(/^Third device/)
    pick(/^First device/)
    expect(applyButton(dialog).disabled).toBe(true)
    pick(/^First device/)
    expect(applyButton(dialog).disabled).toBe(false)
  })

  it('notices a choice that changed while the preview was loading', async () => {
    let answer: (value: Response) => void = () => undefined
    previewAnswer = () => new Promise<Response>((resolve) => { answer = resolve })
    const dialog = openWindow()
    fireEvent.click(within(dialog).getByRole('button', { name: /Preview stranded alerts/ }))
    fireEvent.click(within(dialog).getByRole('radio', { name: /All devices/ }))
    answer(json(currentPreview))
    expect((await within(dialog).findAllByText(/This list is for the devices you chose before/)).length).toBe(2)
    expect(applyButton(dialog).disabled).toBe(true)
  })

  it('switches the list off during and after the clean-up, and on again with the next preview', async () => {
    let answer: (value: Response) => void = () => undefined
    applyAnswer = () => new Promise<Response>((resolve) => { answer = resolve })
    currentPreview = previewOf({ connectors: [effect(FIRST, true), effect(SECOND)] })
    const dialog = openWindow()
    await runPreview(dialog)
    const box = () => within(dialog).getByRole('checkbox', { name: /Resolve alert 501/ }) as HTMLInputElement
    const fix = () => within(dialog).getByRole('checkbox', { name: /Set the stored device error on First device/ }) as HTMLInputElement
    expect([box().disabled, fix().disabled]).toEqual([false, false])
    expect(selectedText(dialog)).toContain('· 2 selected ·')
    fill(dialog, 'RESOLVE 2 ALERTS ON 2 DEVICES')
    fireEvent.click(applyButton(dialog))
    await waitFor(() => expect([box().disabled, fix().disabled]).toEqual([true, true]))
    answer(json({ request_id: 'device-health-cleanup:applied', resolved_alert_ids: [501, 601] }))
    await within(dialog).findByText(/Cleanup applied/)
    expect([box().disabled, fix().disabled]).toEqual([true, true])
    expect(selectedText(dialog)).not.toContain('selected')
    expect(selectedText(dialog)).toContain('2 devices · 0 blocked · 0 skipped')
    fireEvent.click(within(dialog).getByRole('button', { name: /Run the preview again/ }))
    await waitFor(() => expect(box().disabled).toBe(false))
    expect(selectedText(dialog)).toContain('· 2 selected ·')
  })
})
