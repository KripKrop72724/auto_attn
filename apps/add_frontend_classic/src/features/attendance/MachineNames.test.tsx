import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '../../types'
import { DeviceMultiSelect } from './DeviceMultiSelect'
import { FilterChips, noCount } from './FilterChips'
import { emptyFilters, filterChips } from './filters'

const device = (connector_id: string, display_name: string, zone_name: string) => ({
  connector_id, display_name, zone_name, zone_id: zone_name, zkt: { serial: `SN-${connector_id}` },
}) as Device

afterEach(cleanup)

describe('machine names on the Attendance page', () => {
  it('gives a machine that is its own zone no heading with the same name, and keeps every other heading', () => {
    render(<DeviceMultiSelect
      devices={[
        device('a', 'ZONE-MULTAN-01', 'ZONE-MULTAN-01'),
        device('b', 'ZONE-LAHORE-01', 'ZONE-LAHORE-01'), device('c', 'ZONE-LAHORE-02', 'ZONE-LAHORE-01'),
        device('d', 'TOWER-3', 'Karachi'),
      ]}
      value={{ device_ids: [], division: '' }} onChange={vi.fn()}
    />)
    fireEvent.click(screen.getByRole('button', { name: /^Machines:/ }))
    const panel = screen.getByRole('dialog', { name: 'Choose machines' })
    const list = panel.querySelector('.attendance-machines-list') as HTMLElement
    expect([...list.querySelectorAll('legend')].map((legend) => legend.textContent)).toEqual(['Karachi', 'ZONE-LAHORE-01'])
    expect(within(list).getAllByText('ZONE-MULTAN-01')).toHaveLength(1)
    // The order stays.
    expect([...list.querySelectorAll('label')].map((label) => label.textContent)).toEqual(['TOWER-3', 'ZONE-LAHORE-01', 'ZONE-LAHORE-02', 'ZONE-MULTAN-01'])
  })

  it('never shows the code of a machine: "loading…" first, then its name or "removed from ADD"', () => {
    const chosen = { ...emptyFilters, device_ids: ['4f0c2d1e-code'] }
    const label = (context: Parameters<typeof filterChips>[1]) => filterChips(chosen, context)[0].label
    expect(label({ deviceName: () => undefined })).toBe('Machine: loading…')
    expect(label({ deviceName: () => undefined, devicesLoaded: true })).toBe('Machine: removed from ADD')
    expect(label({ deviceName: () => 'ZONE-LAHORE-01', devicesLoaded: true })).toBe('Machine: ZONE-LAHORE-01')
    render(<DeviceMultiSelect devices={[]} value={{ device_ids: ['4f0c2d1e-code'], division: '' }} onChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: /^Machines:/ }).textContent).toBe('Machines: 1 machine')
  })

  it('removes one filter with a double click: not the next one too, and not all of them', () => {
    const chips = filterChips({ ...emptyFilters, q: 'hamza', delivery_groups: ['sent'] })
    const [onRemove, onClear] = [vi.fn(), vi.fn()]
    render(<FilterChips chips={chips} notes={[]} match={noCount} onRemove={onRemove} onClear={onClear} />)
    const next = screen.getByRole('button', { name: /Remove filter: Status/ })
    // "Clear all" can move up under the pointer when a filter goes.
    const all = screen.getByRole('button', { name: 'Clear all' })
    const press = (button: HTMLElement, detail: number, at: number) => {
      const event = new MouseEvent('click', { bubbles: true, detail })
      Object.defineProperty(event, 'timeStamp', { value: at })
      fireEvent(button, event)
    }
    press(next, 2, 5_000)
    press(all, 2, 5_000)
    expect(onRemove).not.toHaveBeenCalled()
    press(next, 1, 6_000)
    expect(onRemove).toHaveBeenCalledTimes(1)
    // A phone can count the second tap as a first one: then the time tells.
    press(next, 1, 6_200)
    press(all, 1, 6_200)
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(onClear).not.toHaveBeenCalled()
    // The Enter key counts as click 0 and is never too quick; slow clicks work as before.
    press(next, 0, 6_250)
    expect(onRemove).toHaveBeenCalledTimes(2)
    press(next, 1, 7_000)
    expect(onRemove).toHaveBeenCalledTimes(3)
    press(all, 1, 8_000)
    expect(onClear).toHaveBeenCalledTimes(1)
  })
})
