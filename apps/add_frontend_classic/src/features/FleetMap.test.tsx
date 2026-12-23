import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '../types'
import { FleetMap } from './FleetMap'

const makeDevice = (overrides: Partial<Device> = {}): Device => ({
  connector_id: 'tower-three',
  hardware_id: 'e0:72:a1:d6:f3:28',
  zone_id: 'ZONE-SLICTOWER-3FL',
  zone_name: 'SLICTOWER',
  device_id: '1',
  display_name: 'SLICTOWER · 3rd Floor',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.4.5',
  onboarding_generation: 2,
  last_onboarded_at: null,
  last_seen_at: '2026-08-10T10:00:00Z',
  current_activity: 'LIVE_CAPTURE',
  last_error_code: null,
  zkt: null,
  ...overrides,
})

afterEach(cleanup)

describe('FleetMap', () => {
  it('selects a location, exposes device actions, and keeps unknown locations explicit', () => {
    const inspect = vi.fn()
    const manageUsers = vi.fn()
    const tower = makeDevice()
    const multan = makeDevice({
      connector_id: 'multan-one',
      zone_id: 'ZONE-MULTAN-01',
      zone_name: 'Multan',
      display_name: 'ZONE-MULTAN-01',
    })
    const faisalabadOne = makeDevice({
      connector_id: 'faisalabad-one',
      zone_id: 'ZONE-FAISALABAD-01',
      zone_name: 'Faisalabad',
      display_name: 'ZONE-FAISALABAD-01',
    })
    const faisalabadTwo = makeDevice({
      connector_id: 'faisalabad-two',
      zone_id: 'ZONE-FAISALABAD-02',
      zone_name: 'Faisalabad',
      display_name: 'ZONE-FAISALABAD-02',
    })
    const quetta = makeDevice({
      connector_id: 'quetta-one',
      zone_id: 'ZONE-QUETTA-01',
      zone_name: 'Quetta',
      display_name: 'ZONE-QUETTA-01',
    })
    const unknown = makeDevice({
      connector_id: 'unknown-location',
      zone_id: 'ZONE-UNKNOWN-01',
      zone_name: '',
      display_name: 'New branch connector',
      last_seen_at: null,
      current_activity: null,
    })
    render(
      <FleetMap
        devices={[tower, multan, faisalabadOne, faisalabadTwo, quetta, unknown]}
        loading={false}
        onInspect={inspect}
        onManageUsers={manageUsers}
        formatRelativeTime={(value) => value || 'Never seen'}
      />,
    )

    expect(screen.getByRole('heading', { name: '4 operating locations' })).toBeTruthy()
    expect(screen.getByText('Location not mapped')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open Islamabad location, 1 device' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open Multan location, 1 device' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open Faisalabad location, 2 devices' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open Quetta location, 1 device' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Faisalabad, 2 devices/i }).classList.contains('label-left')).toBe(true)
    expect(screen.getByRole('button', { name: /Quetta, 1 device/i }).classList.contains('label-right')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /Islamabad, 1 device, All online/i }))
    expect(screen.getByRole('heading', { name: 'Islamabad' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: `Inspect ${tower.display_name}` }))
    expect(inspect).toHaveBeenCalledWith(tower)
    fireEvent.click(screen.getByRole('button', { name: `Manage users on ${tower.display_name}` }))
    expect(manageUsers).toHaveBeenCalledWith(tower)
    fireEvent.click(screen.getByRole('button', { name: 'Close Islamabad details' }))
    expect(screen.queryByRole('heading', { name: 'Islamabad' })).toBeNull()
  })

  it('ranks online-with-warnings locations as notices without counting attention', () => {
    render(
      <FleetMap
        devices={[
          makeDevice({ connector_id: 'peshawar-two', zone_id: 'ZONE-PESHAWAR-02', zone_name: 'Peshawar', display_name: 'Peshawar 02', state: 'ONLINE_WITH_WARNINGS' }),
          makeDevice({ connector_id: 'peshawar-six', zone_id: 'ZONE-PESHAWAR-06', zone_name: 'Peshawar', display_name: 'Peshawar 06' }),
        ]}
        loading={false}
        onInspect={vi.fn()}
        onManageUsers={vi.fn()}
        formatRelativeTime={() => 'just now'}
      />,
    )
    const marker = screen.getByRole('button', { name: 'Peshawar, 2 devices, Online with warnings' })
    expect(marker.classList.contains('pattern-notice')).toBe(true)
    expect(screen.getByText('Network healthy')).toBeTruthy()
    fireEvent.click(marker)
    expect(screen.getByText('Attention', { selector: 'small' }).previousElementSibling?.textContent).toBe('0')
    expect(screen.getByText('Online', { selector: 'small' }).previousElementSibling?.textContent).toBe('2')
    expect(screen.getByText('Online with warnings', { selector: '.fleet-map-status' })).toBeTruthy()
  })

  it('never says the network is healthy while a device is offline, unmapped, or its terminal link is down', () => {
    const props = { loading: false, onInspect: vi.fn(), onManageUsers: vi.fn(), formatRelativeTime: () => 'just now' }
    const healthy = makeDevice({ connector_id: 'peshawar-six', zone_id: 'ZONE-PESHAWAR-06', zone_name: 'Peshawar', display_name: 'Peshawar 06' })
    const unmappedOffline = makeDevice({ connector_id: 'nowhere', zone_id: 'ZONE-XYZ-01', zone_name: 'Unknown', display_name: 'Unknown site', state: 'OFFLINE', connected: false })
    const { rerender } = render(<FleetMap {...props} devices={[healthy, unmappedOffline]} />)
    expect(screen.queryByText('Network healthy')).toBeNull()
    expect(screen.getByText('1 of 2 devices needs attention')).toBeTruthy()
    expect(screen.getByText('1 device without a map location · 1 needs attention')).toBeTruthy()
    expect(screen.queryByText(/remain fully available/)).toBeNull()

    const linkDown = { ...healthy, terminal_link: { state: 'DISCONNECTED', raw_state: 'OFFLINE', since: null, reason: 'LINK_DOWN', message: 'Terminal unreachable' } }
    rerender(<FleetMap {...props} devices={[linkDown]} />)
    expect(screen.queryByText('Network healthy')).toBeNull()
    expect(screen.getByRole('button', { name: /Peshawar, 1 device, Critical attention/ })).toBeTruthy()
  })

  it('does not count a backup as a device of its own', () => {
    const props = { loading: false, onInspect: vi.fn(), onManageUsers: vi.fn(), formatRelativeTime: () => 'just now' }
    const main = makeDevice({ connector_id: 'main', zone_id: 'ZONE-PESHAWAR-06', zone_name: 'Peshawar', display_name: 'Peshawar 06', state: 'OFFLINE', connected: false,
      redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['dup'], group_state: 'OK', dup_name: false } })
    const dup = makeDevice({ connector_id: 'dup', zone_id: 'ZONE-PESHAWAR-06-DUP', zone_name: 'Peshawar', display_name: 'Peshawar 06-DUP',
      redundancy: { role: 'BACKUP', primary_connector_id: 'main', primary_display_name: 'Peshawar 06', backup_connector_ids: [], group_state: 'OK', dup_name: true } })
    render(<FleetMap {...props} devices={[main, dup]} />)
    fireEvent.click(screen.getByRole('button', { name: /Peshawar, 1 device,/ }))
    expect(screen.getByText('Running on backup')).toBeTruthy()
    expect(screen.getByText('Backup · Online')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /Manage users/ })).toHaveLength(1)
    // Marker and headline agree with the row: a warning, never critical red.
    expect(screen.getByRole('button', { name: /Peshawar, 1 device, Needs attention/ })).toBeTruthy()
    const headline = screen.getByText('1 of 1 device needs attention')
    expect(headline.className).toContain('pattern-waiting')
    expect(headline.className).not.toContain('pattern-blocked')
  })

  it('renders safe loading and empty states', () => {
    const props = {
      devices: [] as Device[],
      onInspect: vi.fn(),
      onManageUsers: vi.fn(),
      formatRelativeTime: () => 'Never seen',
    }
    const { rerender } = render(<FleetMap {...props} loading />)
    expect(screen.getByText('Synchronizing national fleet…')).toBeTruthy()
    rerender(<FleetMap {...props} loading={false} />)
    expect(screen.getByText('No mapped devices match this view.')).toBeTruthy()
    expect(screen.getByText('Awaiting devices')).toBeTruthy()
  })
})
