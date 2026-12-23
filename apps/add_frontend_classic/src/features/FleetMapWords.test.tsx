import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '../types'
import { FleetMap } from './FleetMap'

const makeDevice = (overrides: Partial<Device> = {}): Device => ({
  connector_id: 'peshawar-six',
  hardware_id: 'e0:72:a1:00:00:06',
  zone_id: 'ZONE-PESHAWAR-06',
  zone_name: 'ZONE-PESHAWAR-06',
  device_id: '1',
  display_name: 'ZONE-PESHAWAR-06',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.7.3',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: '2026-12-03T05:00:00Z',
  current_activity: 'LIVE_CAPTURE',
  last_error_code: null,
  zkt: null,
  ...overrides,
})
const nowhere = makeDevice({ connector_id: 'nowhere', zone_id: 'ZONE-XYZ-01', zone_name: 'ZONE-XYZ-01', display_name: 'ZONE-XYZ-01' })
const link = (state: string) => ({ state, raw_state: state, since: null, reason: null, message: null }) as unknown as Device['terminal_link']
const props = { loading: false, onInspect: vi.fn(), onManageUsers: vi.fn(), formatRelativeTime: () => '4 seconds ago' }

afterEach(cleanup)

describe('FleetMap device labels', () => {
  const badge = () => document.querySelector('.fleet-location-device .fleet-map-status') as HTMLElement

  it.each([
    ['ONLINE_WITH_WARNINGS', 'DISCONNECTED', 'Terminal disconnected', 'pattern-blocked'],
    ['DEGRADED', 'DISCONNECTED', 'Terminal disconnected', 'pattern-blocked'],
    ['ONLINE', 'FLAPPING', 'Terminal flapping', 'pattern-waiting'],
    ['ONLINE_WITH_WARNINGS', 'CONNECTED', 'Online with warnings', 'pattern-notice'],
    ['OFFLINE', 'UNKNOWN', 'Offline', 'pattern-blocked'],
    ['OFFLINE', 'DISCONNECTED', 'Offline', 'pattern-blocked'],
  ])('a box that is %s with a terminal link that is %s says "%s"', (state, linkState, words, pattern) => {
    render(<FleetMap {...props} devices={[{ ...nowhere, state, terminal_link: link(linkState) }]} />)
    expect(badge().textContent).toBe(words)
    expect(badge().className).toContain(pattern)
  })

  it('prints the name once and keeps a zone with another name', () => {
    const { rerender } = render(<FleetMap {...props} devices={[nowhere]} />)
    expect(screen.getAllByText(/ZONE-XYZ-01/)).toHaveLength(1)
    expect(screen.getByText('4 seconds ago')).toBeTruthy()
    rerender(<FleetMap {...props} devices={[{ ...nowhere, display_name: 'Branch 9' }]} />)
    expect(screen.getByText('ZONE-XYZ-01 · 4 seconds ago')).toBeTruthy()
  })

  it('gives the serial and firmware line a mouse-over text', () => {
    render(<FleetMap {...props} devices={[{ ...nowhere, zkt: { serial: 'CKPG221260408' } as Device['zkt'] }]} />)
    expect(screen.getByTitle('CKPG221260408 · 2.7.3').textContent).toBe('CKPG221260408 · 2.7.3')
  })
})

describe('FleetMap heading', () => {
  const offline = makeDevice({ connector_id: 'peshawar-two', zone_id: 'ZONE-PESHAWAR-02', display_name: 'ZONE-PESHAWAR-02', state: 'OFFLINE', connected: false })

  it('speaks about the whole fleet while a state or search is chosen', () => {
    render(<FleetMap {...props} devices={[makeDevice()]} allDevices={[makeDevice(), offline]} filtered />)
    expect(screen.getByRole('heading', { name: '1 location shown' })).toBeTruthy()
    expect(screen.getByText('1 of 2 devices needs attention')).toBeTruthy()
    expect(screen.queryByText('Network healthy')).toBeNull()
  })

  it('says when the found devices stand only below the map', () => {
    const second = { ...nowhere, connector_id: 'nowhere-2', zone_id: 'ZONE-XYZ-02', display_name: 'ZONE-XYZ-02' }
    const { rerender } = render(<FleetMap {...props} devices={[nowhere]} allDevices={[nowhere, second, offline]} filtered />)
    expect(screen.getByRole('heading', { name: '0 locations shown' })).toBeTruthy()
    expect(screen.getByText('1 matching device is listed below the map.')).toBeTruthy()
    rerender(<FleetMap {...props} devices={[nowhere, second]} allDevices={[nowhere, second, offline]} filtered />)
    expect(screen.getByText('2 matching devices are listed below the map.')).toBeTruthy()
    rerender(<FleetMap {...props} devices={[]} allDevices={[nowhere, second, offline]} filtered />)
    expect(screen.getByText('No devices match these filters')).toBeTruthy()
    expect(screen.queryByText('Awaiting devices')).toBeNull()
    expect(screen.getByText('1 of 3 devices needs attention')).toBeTruthy()
  })

  it('counts a device and its backup below the map as one device, like the box there', () => {
    const backup = { ...nowhere, connector_id: 'nowhere-dup', zone_id: 'ZONE-XYZ-01-DUP', display_name: 'ZONE-XYZ-01-DUP',
      redundancy: { role: 'BACKUP', primary_connector_id: 'nowhere', primary_display_name: 'ZONE-XYZ-01', backup_connector_ids: [], group_state: 'OK', dup_name: true } } as Device
    const { rerender } = render(<FleetMap {...props} devices={[nowhere, backup]} allDevices={[nowhere, backup]} filtered />)
    expect(screen.getByText('1 matching device is listed below the map.')).toBeTruthy()
    expect(screen.getByText('1 device without a map location')).toBeTruthy()
    rerender(<FleetMap {...props} devices={[backup]} allDevices={[nowhere, backup]} filtered />)
    expect(screen.getByText('1 matching device is listed below the map.')).toBeTruthy()
    // Never "0 devices" above a card.
    expect(screen.getByText('1 backup without a map location')).toBeTruthy()
    const second = { ...backup, connector_id: 'nowhere-dup-2', display_name: 'ZONE-XYZ-02-DUP' }
    rerender(<FleetMap {...props} devices={[backup, second]} allDevices={[nowhere, backup, second]} filtered />)
    expect(screen.getByText('2 backups without a map location')).toBeTruthy()
  })

  it('keeps "Running on backup" when the backup itself is filtered out', () => {
    const main = { ...offline, redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['dup'], group_state: 'OK', dup_name: false } } as Device
    const dup = makeDevice({ connector_id: 'dup', zone_id: 'ZONE-PESHAWAR-02-DUP', display_name: 'ZONE-PESHAWAR-02-DUP',
      redundancy: { role: 'BACKUP', primary_connector_id: 'peshawar-two', primary_display_name: 'ZONE-PESHAWAR-02', backup_connector_ids: [], group_state: 'OK', dup_name: true } as Device['redundancy'] })
    render(<FleetMap {...props} devices={[main]} allDevices={[main, dup]} filtered />)
    fireEvent.click(screen.getByRole('button', { name: /Peshawar, 1 device, Needs attention/ }))
    expect(screen.getByText('Running on backup')).toBeTruthy()
  })

  it('shows no zero while the devices are loading', () => {
    render(<FleetMap {...props} devices={[]} loading />)
    expect(screen.getByRole('heading', { name: 'Operating locations' })).toBeTruthy()
    expect(screen.getByText('Loading…')).toBeTruthy()
    expect(screen.queryByText(/^0 /)).toBeNull()
    expect(screen.queryByText('Awaiting devices')).toBeNull()
  })
})
