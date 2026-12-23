import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '../../types'
import { DeviceMultiSelect, machineSummary, type MachineChoice } from './DeviceMultiSelect'

const device = (connector_id: string, display_name: string, zone_name: string, overrides: Partial<Device> = {}) => ({
  connector_id, display_name, zone_name, zone_id: zone_name.toUpperCase(), zkt: { serial: `SN-${connector_id}` }, ...overrides,
}) as Device

const fleet = [
  device('khi-1', 'ZONE-KARACHI-01', 'Karachi'),
  device('lhr-1', 'ZONE-LAHORE-01', 'Lahore'),
  device('lhr-2', 'ZONE-LAHORE-02', 'Lahore'),
  device('life-1', 'LF-ZONE-MIRPUR-01', 'Mirpur'),
  device('spare-1', 'ZONE-LAHORE-OLD', 'Lahore', { is_spare: true }),
]

function Harness({ devices = fleet, initial = { device_ids: [], division: '' }, onChange }: {
  devices?: Device[]; initial?: MachineChoice; onChange?: (next: MachineChoice) => void
}) {
  const [value, setValue] = useState<MachineChoice>(initial)
  return <DeviceMultiSelect devices={devices} value={value} onChange={(next) => { setValue(next); onChange?.(next) }} />
}

const trigger = () => screen.getByRole('button', { name: /^Machines:/ })
const open = () => { fireEvent.click(trigger()); return screen.getByRole('dialog', { name: 'Choose machines' }) }
const ticked = (panel: HTMLElement) => within(panel).getAllByRole('checkbox')
  .filter((box) => (box as HTMLInputElement).checked && box.closest('fieldset'))
  .map((box) => box.closest('label')?.textContent)

// Focus is given one turn after the panel opens (see usePopoverFocus).
const settle = () => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 5)) })

/**
 * A browser ignores focus() on an element that is not shown yet, and a
 * popover's layer is hidden until it has been placed. A test page does not
 * know that rule; this teaches it, so a focus() that comes too early is lost
 * here exactly as it is in a real browser.
 */
function ignoreFocusOnHiddenLayers() {
  const focus = HTMLElement.prototype.focus
  return vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    if (this.closest<HTMLElement>('.anchored-layer')?.style.visibility === 'hidden') return
    focus.call(this, options)
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Attendance machine picker', () => {
  it('lists active machines grouped by zone and lets several be ticked', () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    expect(trigger().textContent).toContain('All machines')
    const panel = open()
    expect(within(panel).getAllByRole('group').map((group) => group.querySelector('legend')?.textContent).filter(Boolean)).toEqual(['Karachi', 'Lahore', 'Mirpur'])
    // A spare board is reserve stock: not offered until asked for.
    expect(within(panel).queryByLabelText(/ZONE-LAHORE-OLD/)).toBeNull()

    fireEvent.click(within(panel).getByLabelText('ZONE-LAHORE-01'))
    fireEvent.click(within(panel).getByLabelText('ZONE-KARACHI-01'))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: ['lhr-1', 'khi-1'], division: '' })
    expect(trigger().textContent).toContain('2 machines')
    fireEvent.click(within(panel).getByLabelText('ZONE-LAHORE-01'))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: ['khi-1'], division: '' })
    expect(trigger().textContent).toContain('ZONE-KARACHI-01')
  })

  it('finds machines by name or zone, selects everything shown, and clears', async () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    const panel = open()
    const search = within(panel).getByLabelText('Search machine or zone')
    await settle()
    expect(document.activeElement).toBe(search)
    fireEvent.change(search, { target: { value: 'lahore' } })
    expect(within(panel).queryByLabelText('ZONE-KARACHI-01')).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'Select all shown (2)' }))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: ['lhr-1', 'lhr-2'], division: '' })
    expect(ticked(panel)).toEqual(['ZONE-LAHORE-01', 'ZONE-LAHORE-02'])

    // Select all adds to what is already ticked; it never unticks a machine out of view.
    fireEvent.change(search, { target: { value: 'karachi' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Select all shown (1)' }))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: ['lhr-1', 'lhr-2', 'khi-1'], division: '' })
    fireEvent.change(search, { target: { value: 'nowhere' } })
    expect(within(panel).getByText('No machine matches this search.')).toBeTruthy()

    fireEvent.click(within(panel).getByRole('button', { name: 'Clear' }))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: [], division: '' })
    expect(trigger().textContent).toContain('All machines')
  })

  it('narrows to Life or Health with one click and drops machines of the other side', () => {
    const onChange = vi.fn()
    render(<Harness initial={{ device_ids: ['lhr-1', 'life-1'], division: '' }} onChange={onChange} />)
    const panel = open()
    const division = within(panel).getByRole('group', { name: 'Division' })
    fireEvent.click(within(division).getByRole('button', { name: 'Life' }))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: ['life-1'], division: 'life' })
    expect(within(panel).queryByLabelText('ZONE-LAHORE-01')).toBeNull()
    expect(within(panel).getByLabelText('LF-ZONE-MIRPUR-01')).toBeTruthy()
    expect(trigger().textContent).toContain('Life · LF-ZONE-MIRPUR-01')

    fireEvent.click(within(division).getByRole('button', { name: 'Health' }))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: [], division: 'health' })
    expect(trigger().textContent).toContain('Health machines')
    expect(within(panel).getByText(/Every Health machine is included/)).toBeTruthy()
    fireEvent.click(within(division).getByRole('button', { name: 'All' }))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: [], division: '' })
  })

  it('offers no division picks when every machine is on one side', () => {
    render(<Harness devices={fleet.filter((item) => item.connector_id !== 'life-1')} />)
    expect(within(open()).queryByRole('group', { name: 'Division' })).toBeNull()
  })

  it('shows spare boards only when asked for, and keeps a chosen one in view', () => {
    render(<Harness initial={{ device_ids: [], division: '' }} />)
    const panel = open()
    fireEvent.click(within(panel).getByLabelText('Show spare devices (1)'))
    fireEvent.click(within(panel).getByLabelText(/ZONE-LAHORE-OLD/))
    fireEvent.click(within(panel).getByLabelText('Show spare devices (1)'))
    // Ticked, so it stays listed: a choice is never hidden from the person who made it.
    expect((within(panel).getByLabelText(/ZONE-LAHORE-OLD/) as HTMLInputElement).checked).toBe(true)
  })

  it('closes with Escape, a click outside or Done, and gives the focus back', () => {
    render(<Harness />)
    open()
    fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger())
    expect(trigger().getAttribute('aria-expanded')).toBe('false')

    open()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(within(open()).getByRole('button', { name: 'Done' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger())
  })

  it('takes the keyboard into the panel once it is shown, where typing starts at once', async () => {
    const focus = ignoreFocusOnHiddenLayers()
    render(<Harness />)
    trigger().focus()
    const panel = open()
    await settle()
    // Not lost on a layer that was still hidden, and not left on the button behind the panel.
    expect(document.activeElement).toBe(within(panel).getByLabelText('Search machine or zone'))
    expect(focus).toHaveBeenCalled()
  })

  it('focuses the panel, not its text box, on a touch screen, so the keyboard does not cover the sheet', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)', addEventListener: () => undefined, removeEventListener: () => undefined }))
    render(<Harness />)
    const panel = open()
    await settle()
    expect(document.activeElement).toBe(panel)
    vi.unstubAllGlobals()
  })

  it('keeps Tab inside the open panel, round from the last control to the first and back', async () => {
    render(<Harness />)
    const panel = open()
    await settle()
    const search = within(panel).getByLabelText('Search machine or zone')
    const done = within(panel).getByRole('button', { name: 'Done' })
    // The panel sits at the end of the page: without this, Tab from "Done" would leave it for the page behind.
    done.focus()
    expect(fireEvent.keyDown(done, { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(search)
    expect(fireEvent.keyDown(search, { key: 'Tab', shiftKey: true })).toBe(false)
    expect(document.activeElement).toBe(done)
    // Between two controls of the panel Tab is the browser's own.
    search.focus()
    expect(fireEvent.keyDown(search, { key: 'Tab' })).toBe(true)
    // From the button that opened it, Tab goes into the panel, not on down the page.
    trigger().focus()
    expect(fireEvent.keyDown(trigger(), { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(search)

    // Closed, Tab is left alone again.
    fireEvent.click(done)
    expect(fireEvent.keyDown(trigger(), { key: 'Tab' })).toBe(true)
  })

  it('never ticks a part of the machines when asked for all of them', () => {
    const many = Array.from({ length: 55 }, (_, index) => device(`m-${index}`, `ZONE-TEST-${String(index).padStart(2, '0')}`, index < 30 ? 'North' : 'South'))
    const onChange = vi.fn()
    render(<Harness devices={many} initial={{ device_ids: ['m-3'], division: '' }} onChange={onChange} />)
    const panel = open()
    // More machines than one list can combine, and nothing typed: "all of them" is what nothing ticked means.
    expect(within(panel).queryByRole('button', { name: /^Select all shown/ })).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'Include every machine (55)' }))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: [], division: '' })
    expect(trigger().textContent).toContain('All machines')
    expect(within(panel).getByText('Nothing ticked means every machine.')).toBeTruthy()
    // Already every machine: there is nothing for the button to do.
    expect((within(panel).getByRole('button', { name: 'Include every machine (55)' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('says how many it will tick when more match a search than still fit, and stops at the limit', () => {
    const many = Array.from({ length: 80 }, (_, index) => device(`m-${index}`, `ZONE-${index < 60 ? 'NORTH' : 'SOUTH'}-${String(index).padStart(2, '0')}`, index < 60 ? 'North' : 'South'))
    const onChange = vi.fn()
    render(<Harness devices={many} onChange={onChange} />)
    const panel = open()
    const search = within(panel).getByLabelText('Search machine or zone')
    fireEvent.change(search, { target: { value: 'south' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Select all shown (20)' }))
    expect(onChange.mock.lastCall?.[0].device_ids).toHaveLength(20)

    // 60 match, 30 still fit: the button does not promise "all shown".
    fireEvent.change(search, { target: { value: 'north' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Select the first 30 shown' }))
    expect(onChange.mock.lastCall?.[0].device_ids).toHaveLength(50)
    expect(onChange.mock.lastCall?.[0].device_ids.slice(-1)).toEqual(['m-29'])
    expect(within(panel).getByText('50 machines is the most one list can combine.')).toBeTruthy()
    // The rest cannot be added, but a ticked one can still be unticked.
    expect((within(panel).getByLabelText('ZONE-NORTH-59') as HTMLInputElement).disabled).toBe(true)
    expect((within(panel).getByLabelText('ZONE-NORTH-00') as HTMLInputElement).disabled).toBe(false)
  })

  it('names the choice in a few words', () => {
    expect(machineSummary(fleet, { device_ids: [], division: '' })).toBe('All machines')
    expect(machineSummary(fleet, { device_ids: ['lhr-1'], division: '' })).toBe('ZONE-LAHORE-01')
    expect(machineSummary(fleet, { device_ids: ['lhr-1', 'khi-1', 'lhr-2'], division: '' })).toBe('3 machines')
    expect(machineSummary(fleet, { device_ids: [], division: 'life' })).toBe('Life machines')
    expect(machineSummary(fleet, { device_ids: ['gone'], division: '' })).toBe('1 machine')
  })
})
