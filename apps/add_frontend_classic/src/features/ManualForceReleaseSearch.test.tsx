import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Device } from '../types'
import { ManualForceRelease } from './ManualForceRelease'

const device = (id: string, name: string) =>
  ({ connector_id: id, hardware_id: id, display_name: name, connected: true, zkt: { serial: `SERIAL-${id}` } }) as unknown as Device
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('says how many ticked devices the search hides, and finds words in any order', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ enabled: true, rows: [], next_cursor: null }), { headers: { 'Content-Type': 'application/json' } })))
  render(<ManualForceRelease devices={[device('one', 'North Gate'), device('two', 'South Gate')]} toast={{ notice: vi.fn(), error: vi.fn() }} />)
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
  fireEvent.click(screen.getByRole('checkbox', { name: /North Gate/ }))
  fireEvent.click(screen.getByRole('checkbox', { name: /South Gate/ }))
  expect(screen.getByText('2 devices selected')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Find a device'), { target: { value: ' gate  south ' } })
  expect(screen.queryByRole('checkbox', { name: /North Gate/ })).toBeNull()
  expect(screen.getByText('2 devices selected (1 not shown)')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('Find a device'), { target: { value: 'nowhere' } })
  expect(screen.getByText('No device matches this search.')).toBeTruthy()
  expect(screen.getByText('2 devices selected (2 not shown)')).toBeTruthy()
})
