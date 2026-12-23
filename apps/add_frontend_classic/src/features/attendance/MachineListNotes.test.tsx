import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '../../types'
import { DeviceMultiSelect } from './DeviceMultiSelect'

const board = (connector_id: string, serial: string, is_spare = false) => ({
  connector_id, display_name: `ZONE-${serial}`, zone_name: serial, zone_id: serial, is_spare, zkt: { serial },
}) as Device
const ids = (count: number) => Array.from({ length: count }, (_, index) => `m-${index}`)
const fleet = ids(60).map((id, index) => board(id, `T${index}`))
const open = (devices: Device[], device_ids: string[] = []) => {
  render(<DeviceMultiSelect devices={devices} value={{ device_ids, division: '' }} onChange={() => undefined} />)
  fireEvent.click(screen.getByRole('button', { name: /^Machines:/ }))
  return within(screen.getByRole('dialog', { name: 'Choose machines' }))
}

afterEach(cleanup)

describe('“All machines”: replaced boards', () => {
  const withOldBoards = [...fleet, board('old-0', 'T0', true), board('old-1', 'T1', true), board('old-2', 'T2', true)]

  it('says how many are left out when the list has no room for them', () => {
    expect(open(withOldBoards, ids(48)).getByRole('status').textContent).toBe('48 chosen. 1 of their replaced boards is left out: 50 is the most one list can combine.')
    cleanup()
    expect(open(withOldBoards, ids(49)).getByRole('status').textContent).toBe('49 chosen. 2 of their replaced boards are left out: 50 is the most one list can combine.')
    cleanup()
    expect(open(withOldBoards, ids(50)).getByRole('status').textContent).toBe('50 machines is the most one list can combine. Their replaced boards are left out.')
  })

  it('promises them when all of them fit', () => {
    expect(open(withOldBoards, ids(47)).getByRole('status').textContent).toBe('47 chosen. Their replaced boards are included.')
    cleanup()
    expect(open(fleet, ids(50)).getByRole('status').textContent).toBe('50 machines is the most one list can combine.')
  })

  it('does not call a machine too many a replaced board', () => {
    // The search box can add one more machine to a full list.
    expect(open(fleet, ids(51)).getByRole('status').textContent).toBe('50 machines is the most one list can combine.')
  })

  it('takes away only the machine that is unticked, also when two are too many', () => {
    const onChange = vi.fn()
    render(<DeviceMultiSelect devices={fleet} value={{ device_ids: ids(52), division: '' }} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: /^Machines:/ }))
    fireEvent.click(screen.getByLabelText('ZONE-T0'))
    expect(onChange).toHaveBeenLastCalledWith({ device_ids: ids(52).slice(1), division: '' })
  })
})

describe('“All machines”: before the machines have arrived', () => {
  it('says that they are loading, not that none matches', () => {
    const panel = open([])
    expect(panel.getByText('Loading machines…')).toBeTruthy()
    expect(panel.queryByText('No machine matches this search.')).toBeNull()
  })

  it('still says so when a search finds none', () => {
    const panel = open(fleet)
    expect(panel.queryByText('Loading machines…')).toBeNull()
    fireEvent.change(panel.getByLabelText('Search machine or zone'), { target: { value: 'no such machine' } })
    expect(panel.getByText('No machine matches this search.')).toBeTruthy()
  })
})
