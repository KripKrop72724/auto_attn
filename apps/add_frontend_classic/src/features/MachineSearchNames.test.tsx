import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device } from '../types'
import { DeviceMultiSelect } from './attendance/DeviceMultiSelect'
import { SearchBox } from './attendance/SearchBox'
import { HealthCleanupDialog } from './HealthCleanupDialog'
import { ManualForceRelease } from './ManualForceRelease'
import { ReconciliationView } from './Reconciliation'
import { UsersView } from './UsersWorkspace'

// "bwp 02" and "bwp02" must find LF-ZONE-BWP-02 in every list of machines, not only on Fleet.
const device = (id: string, name: string, friendly_name: string): Device => ({
  connector_id: id, hardware_id: `mac-${id}`, zone_id: name, zone_name: name, device_id: '1', display_name: name, friendly_name,
  state: 'ONLINE', connected: true, firmware_family: 'zkt', firmware_version: '2.8.2', onboarding_generation: 1, last_onboarded_at: null,
  last_seen_at: '2026-10-10T08:00:00Z', current_activity: 'LIVE_CAPTURE', last_error_code: null,
  zkt: { serial: `TEST-${id}`, connection_state: 'ONLINE', snapshot_complete: true },
}) as unknown as Device
const devices = [device('one', 'LF-ZONE-BWP-01', 'Bwp · Device 1'), device('two', 'LF-ZONE-BWP-02', 'Bwp · Device 2'), device('three', 'ZONE-SWAT-02', 'Swat · Device 2')]
const TYPED = ['bwp-02', 'bwp 02', 'bwp02', 'bwp2', 'Bwp · Device 2']

const toast = { notice: vi.fn(), error: vi.fn() } as unknown as ReturnType<typeof useToast>
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } })
const names = (rows: HTMLElement[]) => rows.map((row) => devices.find((item) => row.closest('label, [role="option"]')?.textContent?.includes(item.display_name))?.display_name)

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input)
    const body = path.startsWith('/api/v1/reconciliations')
      ? { enabled: true, rows: [], next_cursor: null, filtered_total: 0, totals: { all: 0, active: 0, queued_waiting: 0, paused: 0, attention: 0, completed: 0, cancelled: 0 } }
      : path.startsWith('/api/v1/source-exceptions') ? { totals: { all: 0, open: 0, reviewed: 0, invalid_time: 0, malformed: 0, affected_terminals: 0 }, rows: [], next_cursor: null, filtered_total: 0 }
        : { enabled: true, people: [], devices: [], rows: [], next_cursor: null }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Machine names typed the everyday way', () => {
  it('Users: list of machines', () => {
    render(<UsersView devices={devices} selectedDeviceId="" onSelectDevice={vi.fn()} revision={0} toast={toast} refreshFleet={async () => undefined} />)
    if (!screen.queryByLabelText('Search terminals')) fireEvent.click(screen.getByRole('button', { name: /terminal/i }))
    for (const typed of TYPED) {
      type(screen.getByLabelText('Search terminals'), typed)
      expect(names(screen.getAllByRole('option')), typed).toEqual(['LF-ZONE-BWP-02'])
    }
    type(screen.getByLabelText('Search terminals'), 'TEST-three')
    expect(names(screen.getAllByRole('option'))).toEqual(['ZONE-SWAT-02'])
  })

  it('Reconciliation: choose a terminal and Bulk reconcile', async () => {
    render(<ReconciliationView devices={devices} revision={0} toast={toast} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select terminal' }))
    const picker = screen.getByPlaceholderText('Search name, zone, ID, MAC, or serial')
    for (const typed of TYPED) {
      type(picker, typed)
      expect(names(within(screen.getByRole('listbox')).getAllByRole('option')), typed).toEqual(['LF-ZONE-BWP-02'])
    }
    fireEvent.keyDown(picker, { key: 'Escape' })
    fireEvent.click(await screen.findByRole('button', { name: /^Bulk reconcile/ }))
    const panel = document.querySelector('.reconciliation-bulk-zones') as HTMLElement
    const search = panel.parentElement?.querySelector('input:not([type="checkbox"])') as HTMLElement
    for (const typed of TYPED) {
      type(search, typed)
      expect(within(panel).getAllByRole('group'), typed).toHaveLength(1)
      expect(panel.textContent).toContain('LF-ZONE-BWP-02')
    }
  })

  it('Stranded alert review: chosen devices', () => {
    render(<HealthCleanupDialog devices={devices} toast={toast} onClose={vi.fn()} />)
    fireEvent.click(screen.getByRole('radio', { name: /Chosen devices/ }))
    for (const typed of TYPED) {
      type(screen.getByLabelText('Find devices'), typed)
      expect(names(screen.getAllByRole('checkbox')), typed).toEqual(['LF-ZONE-BWP-02'])
    }
  })

  it('Attendance: list of machines and search box', () => {
    render(<DeviceMultiSelect devices={devices} value={{ device_ids: [], division: '' }} onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /^Machines:/ }))
    for (const typed of TYPED) {
      type(screen.getByLabelText('Search machine or zone'), typed)
      expect(screen.getByRole('button', { name: 'Select all shown (1)' }), typed).toBeTruthy()
      expect(screen.getByLabelText('LF-ZONE-BWP-02')).toBeTruthy()
    }
    cleanup()
    render(<SearchBox value="" resetKey={0} machines={devices} onSearch={vi.fn()} onPickPerson={vi.fn()} onPickMachine={vi.fn()} />)
    const input = screen.getByRole('combobox', { name: /Search by name/ })
    fireEvent.focus(input)
    for (const typed of TYPED) {
      type(input, typed)
      expect(names(screen.getAllByRole('option')), typed).toEqual(['LF-ZONE-BWP-02'])
    }
    // Letters without a number are the name of a person, not a machine without its dashes.
    type(input, 'zonebwp')
    expect(screen.queryAllByRole('option')).toHaveLength(0)
  })

  it('Needs review: find a device, with a word when there is none and a count of hidden ticks', () => {
    render(<ManualForceRelease devices={devices} toast={toast} />)
    const box = screen.getByLabelText('Find a device')
    const list = screen.getByRole('group', { name: 'Select devices' })
    for (const typed of [...TYPED, ' bwp-02 ', 'TEST-two']) {
      type(box, typed)
      expect(names(within(list).getAllByRole('checkbox')), typed).toEqual(['LF-ZONE-BWP-02'])
    }
    fireEvent.click(within(list).getByRole('checkbox'))
    expect(screen.getByText('1 device selected')).toBeTruthy()
    type(box, 'zzz')
    expect(within(list).getByText('No device matches this search.')).toBeTruthy()
    expect(screen.getByText('1 device selected (1 not shown)')).toBeTruthy()
  })
})
