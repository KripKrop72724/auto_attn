import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { useToast } from '../App'
import type { CleanupPreview, CleanupPreviewRow, Device } from '../types'
import { AlertResolveDialog } from './AlertResolveDialog'
import { HealthCleanupDialog, cleanupConfirmation } from './HealthCleanupDialog'

const device = {
  connector_id: 'connector-a', hardware_id: '02:00:00:00:00:01', zone_id: 'TEST-ZONE', zone_name: 'Test zone', device_id: 'a',
  display_name: 'First device', state: 'ONLINE', connected: true, last_seen_at: '2026-12-01T08:00:00Z', zkt: null,
} as unknown as Device

const row: CleanupPreviewRow = {
  alert_id: 501, connector_id: 'connector-a', code: 'ESP_DELIVERY_WORKER_FAULT', state: 'ACKNOWLEDGED', class: 'STRANDED_DIAGNOSTICS', default_selected: true,
  rationale: 'Left over from an earlier start.', evidence: null, raising_firmware: '2.6.27', raising_boot_id: null, current_firmware: '2.7.8', current_boot_id: null,
  last_seen_at: '2026-12-01T08:00:00Z',
}
const preview = (): CleanupPreview => ({
  digest: 'd'.repeat(64), expires_at: '2099-10-10T08:15:00Z', signature: 's'.repeat(64), typed_confirmation: 'RESOLVE 1 ALERT ON 1 DEVICE',
  suggested_first_scope: [], rows: [row],
  connectors: [{
    connector_id: 'connector-a', display_name: 'First device', lifecycle_state: 'DEGRADED', derived_lifecycle_before: 'DEGRADED', derived_lifecycle_after: 'ONLINE',
    last_error_before: null, last_error_after: null, error_fix: false, hold_effects: [], residuals: [],
  }],
  blocked: [{ connector_id: 'connector-b', reason: 'HIL_OBSERVING' }],
  skipped: [
    { alert_id: 603, connector_id: 'connector-a', code: 'ESP_OFFLINE', reason: 'DEVICE_OFFLINE' },
    { alert_id: 604, connector_id: 'connector-a', code: 'ESP_OFFLINE', reason: 'SOME_NEW_CODE' },
  ],
  counts: {},
})

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const toast = () => ({ notice: vi.fn(), error: vi.fn() }) as unknown as ReturnType<typeof useToast>
const posts = (suffix: string) => vi.mocked(fetch).mock.calls
  .filter(([input]) => String(input).endsWith(suffix)).map(([, init]) => JSON.parse(String(init?.body)))

const openWindow = (onClose = vi.fn()) => {
  render(<HealthCleanupDialog devices={[device]} toast={toast()} onClose={onClose} />)
  return screen.getByRole('dialog', { name: 'Stranded alert review' })
}
const previewAll = async (dialog: HTMLElement) => {
  fireEvent.click(within(dialog).getByRole('radio', { name: /All devices/ }))
  fireEvent.click(within(dialog).getByRole('button', { name: /Preview stranded alerts/ }))
  await within(dialog).findByRole('heading', { name: '3. Apply' })
}
const hint = (dialog: HTMLElement) => dialog.querySelector('.health-cleanup-form .dialog-actions .actions-hint')?.textContent
const type = (dialog: HTMLElement, name: string | RegExp, value: string) => fireEvent.change(within(dialog).getByLabelText(name), { target: { value } })

describe('Stranded alert review: choice, reasons and buttons', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path.endsWith('/cleanup/preview')) return json(preview())
      if (path.endsWith('/cleanup/apply')) return json({ request_id: 'device-health-cleanup:applied', resolved_alert_ids: [501], residual_alert_ids: [] })
      if (path.endsWith('/alerts/41/resolve')) return json({ device_state: 'OFFLINE', residual_alert_id: null })
      throw new Error(`Unexpected request: ${path}`)
    }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('opens with nothing marked and waits for a choice', async () => {
    const dialog = openWindow()
    const start = within(dialog).getByRole('button', { name: /Preview stranded alerts/ }) as HTMLButtonElement
    expect(within(dialog).getAllByRole('radio').map((radio) => (radio as HTMLInputElement).checked)).toEqual([false, false, false])
    expect(start.disabled).toBe(true)
    fireEvent.click(within(dialog).getByRole('radio', { name: /All devices/ }))
    expect(start.disabled).toBe(false)
    fireEvent.click(start)
    await waitFor(() => expect(posts('/cleanup/preview')).toEqual([{ connector_ids: null }]))
  })

  it('keeps the Tab key inside the window while nothing is marked', () => {
    const dialog = openWindow()
    // The grey button cannot be reached, so the three choices are the last stop.
    for (const radio of within(dialog).getAllByRole('radio')) {
      radio.focus()
      fireEvent.keyDown(radio, { key: 'Tab' })
      expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close dialog' }))
    }
    fireEvent.click(within(dialog).getByRole('radio', { name: /All devices/ }))
    const all = within(dialog).getByRole('radio', { name: /All devices/ })
    all.focus()
    fireEvent.keyDown(all, { key: 'Tab' })
    expect(document.activeElement).toBe(all)
  })

  it('says in plain words why an alert or a device is left out', async () => {
    const dialog = openWindow()
    await previewAll(dialog)
    expect(within(dialog).getByText(/#603 · the device is offline, so ADD cannot check it now$/)).toBeTruthy()
    expect(within(dialog).getByText(/a firmware test is running on this device, so ADD leaves it alone$/)).toBeTruthy()
    expect(within(dialog).getByText(/#604 · some new code$/)).toBeTruthy()
    expect(dialog.textContent).not.toMatch(/DEVICE_OFFLINE|HIL_OBSERVING/)
  })

  it('writes the phrase in correct English', () => {
    expect(cleanupConfirmation(1, 1)).toBe('RESOLVE 1 ALERT ON 1 DEVICE')
    expect(cleanupConfirmation(2, 1)).toBe('RESOLVE 2 ALERTS ON 1 DEVICE')
    expect(cleanupConfirmation(0, 2)).toBe('RESOLVE 0 ALERTS ON 2 DEVICES')
  })

  it('names the first thing that is still missing beside the grey button', async () => {
    const dialog = openWindow()
    await previewAll(dialog)
    const apply = within(dialog).getByRole('button', { name: 'Apply cleanup' }) as HTMLButtonElement
    expect(hint(dialog)).toBe('The reason needs 10 more letters.')
    type(dialog, 'Audited reason', 'Old alert')
    expect(hint(dialog)).toBe('The reason needs 1 more letter.')
    type(dialog, 'Audited reason', 'Old alerts, checked with IT.')
    type(dialog, 'Administrator password', 'local-step-up')
    type(dialog, 'Type RESOLVE 1 ALERT ON 1 DEVICE', 'resolve 1 alert on 1 device')
    expect(hint(dialog)).toBe('Type the words exactly as shown, in capital letters.')
    expect(apply.disabled).toBe(true)
    type(dialog, 'Type RESOLVE 1 ALERT ON 1 DEVICE', ' RESOLVE 1 ALERT ON 1 DEVICE ')
    expect(hint(dialog)).toBe('')
    expect(apply.disabled).toBe(false)
    type(dialog, 'Administrator password', '')
    expect(hint(dialog)).toBe('Type the administrator password.')
    // Nothing is ticked: the line above the boxes says it already.
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Resolve alert 501/ }))
    expect(hint(dialog)).toBeUndefined()
    expect(within(dialog).getByText('Select at least one alert or device error.')).toBeTruthy()
  })

  it('keeps a Close button after the clean-up', async () => {
    const onClose = vi.fn()
    const dialog = openWindow(onClose)
    await previewAll(dialog)
    expect(within(dialog).getAllByRole('button', { name: 'Close' })).toHaveLength(1)
    type(dialog, 'Audited reason', 'Old alerts, checked with IT.')
    type(dialog, /^Type RESOLVE/, 'RESOLVE 1 ALERT ON 1 DEVICE')
    type(dialog, 'Administrator password', 'local-step-up')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apply cleanup' }))
    await within(dialog).findByText(/Cleanup applied/)
    const close = within(dialog).getByRole('button', { name: 'Close' })
    expect(close.parentElement).toBe(dialog.querySelector('.dialog-body')?.lastElementChild)
    fireEvent.click(close)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('gives the state of the device after resolving, not as a result of the click', async () => {
    const notices = toast()
    render(<AlertResolveDialog alert={{ id: 41, code: 'ESP_OFFLINE', message: 'Offline.' }} toast={notices} onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Resolve alert with reason' })
    type(dialog, 'Audited reason', 'Checked with IT on site.')
    type(dialog, 'Administrator password', 'local-step-up')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Resolve alert' }))
    await waitFor(() => expect(notices.notice).toHaveBeenCalledWith('Alert resolved with an audit entry. Device state: offline.'))
  })
})
