import { describe, expect, it } from 'vitest'
import { fleetLocationDefinitions, groupFleetLocations, projectFleetCoordinates, resolveFleetLocation } from './fleetLocations'
import type { Device } from './types'

const device = (overrides: Partial<Device> = {}): Device => ({
  connector_id: 'connector-one',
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

describe('fleet location resolution', () => {
  it.each([
    ['ZONE-KARACHI-01', 'Karachi'],
    ['ZONE-PESHAWAR-02', 'Peshawar'],
    ['ZONE-PESH-01', 'Peshawar'],
    ['ZONE-SWAT-01', 'Swat'],
    ['ZONE-FAISALABAD-01', 'Faisalabad'],
    ['ZONE-FSD-02', 'Faisalabad'],
    ['ZONE-LAHORE-01', 'Lahore'],
    ['ZONE-LHE-02', 'Lahore'],
    ['ZONE-QUETTA-01', 'Quetta'],
    ['ZONE-MULTAN-01', 'Multan'],
    ['Multan Regional Office', 'Multan'],
    ['ZONE-SLICTOWER-13FL', 'Islamabad'],
    ['SLIC-TOWER-11-FLOOR', 'Islamabad'],
    ['Slic Tower Head Office', 'Islamabad'],
    ['ZONE-BLD9ISB-01', 'Islamabad'],
  ])('maps %s to %s', (zoneId, city) => {
    expect(resolveFleetLocation({ zone_id: zoneId, zone_name: zoneId, display_name: zoneId })?.city).toBe(city)
  })

  it('keeps unknown locations explicit', () => {
    expect(resolveFleetLocation({ zone_id: 'ZONE-UNKNOWN-01', zone_name: 'Punjab', display_name: 'Branch 1' })).toBeNull()
  })

  it('projects the actual city centers onto the bundled Pakistan vector', () => {
    const expected = {
      swat: { mapX: 69.21, mapY: 20.98 },
      peshawar: { mapX: 64.50, mapY: 25.91 },
      islamabad: { mapX: 73.09, mapY: 28.07 },
      faisalabad: { mapX: 73.58, mapY: 42.65 },
      lahore: { mapX: 80.48, mapY: 42.20 },
      quetta: { mapX: 38.85, mapY: 50.95 },
      multan: { mapX: 64.50, mapY: 51.09 },
      karachi: { mapX: 39.00, mapY: 85.67 },
    }
    for (const definition of fleetLocationDefinitions) {
      expect(definition.mapX).toBeCloseTo(expected[definition.id].mapX, 1)
      expect(definition.mapY).toBeCloseTo(expected[definition.id].mapY, 1)
      expect(projectFleetCoordinates(definition.latitude, definition.longitude)).toEqual({ mapX: definition.mapX, mapY: definition.mapY })
    }
  })
})

describe('fleet location aggregation', () => {
  it('groups co-located devices and uses the worst operational state', () => {
    const result = groupFleetLocations([
      device({ connector_id: 'tower-3', zone_id: 'ZONE-SLICTOWER-3FL', state: 'ONLINE' }),
      device({ connector_id: 'tower-13', zone_id: 'ZONE-SLICTOWER-13FL', state: 'DEGRADED', last_seen_at: null }),
      device({ connector_id: 'peshawar', zone_id: 'ZONE-PESHAWAR-02', zone_name: 'Peshawar', display_name: 'Peshawar', state: 'OFFLINE' }),
      device({ connector_id: 'multan-one', zone_id: 'ZONE-MULTAN-01', zone_name: 'Multan', display_name: 'ZONE-MULTAN-01', state: 'ONLINE' }),
      device({ connector_id: 'multan-two', zone_id: 'ZONE-MULTAN-02', zone_name: 'Multan', display_name: 'ZONE-MULTAN-02', state: 'ONLINE' }),
      device({ connector_id: 'faisalabad-one', zone_id: 'ZONE-FAISALABAD-01', zone_name: 'Faisalabad', display_name: 'ZONE-FAISALABAD-01', state: 'ONLINE' }),
      device({ connector_id: 'faisalabad-two', zone_id: 'ZONE-FAISALABAD-02', zone_name: 'Faisalabad', display_name: 'ZONE-FAISALABAD-02', state: 'ONLINE' }),
      device({ connector_id: 'lahore-one', zone_id: 'ZONE-LAHORE-01', zone_name: 'Lahore', display_name: 'ZONE-LAHORE-01', state: 'ONLINE' }),
      device({ connector_id: 'lahore-two', zone_id: 'ZONE-LAHORE-02', zone_name: 'Lahore', display_name: 'ZONE-LAHORE-02', state: 'ONLINE' }),
      device({ connector_id: 'quetta', zone_id: 'ZONE-QUETTA-01', zone_name: 'Quetta', display_name: 'ZONE-QUETTA-01', state: 'ONLINE' }),
    ])
    const islamabad = result.groups.find((group) => group.definition.id === 'islamabad')
    const peshawar = result.groups.find((group) => group.definition.id === 'peshawar')
    const multan = result.groups.find((group) => group.definition.id === 'multan')
    const faisalabad = result.groups.find((group) => group.definition.id === 'faisalabad')
    const lahore = result.groups.find((group) => group.definition.id === 'lahore')
    const quetta = result.groups.find((group) => group.definition.id === 'quetta')
    expect(islamabad).toMatchObject({ total: 2, online: 1, attention: 1, pattern: 'waiting' })
    expect(islamabad?.lastSeenAt).toBe('2026-08-10T10:00:00Z')
    expect(peshawar).toMatchObject({ total: 1, online: 0, attention: 1, pattern: 'blocked' })
    expect(multan).toMatchObject({ total: 2, online: 2, attention: 0, pattern: 'confirmed' })
    expect(faisalabad).toMatchObject({ total: 2, online: 2, attention: 0, pattern: 'confirmed' })
    expect(lahore).toMatchObject({ total: 2, online: 2, attention: 0, pattern: 'confirmed' })
    expect(quetta).toMatchObject({ total: 1, online: 1, attention: 0, pattern: 'confirmed' })
  })

  it('counts online with warnings as online, never as attention', () => {
    const result = groupFleetLocations([
      device({ connector_id: 'peshawar-two', zone_id: 'ZONE-PESHAWAR-02', zone_name: 'Peshawar', display_name: 'Peshawar 02', state: 'ONLINE_WITH_WARNINGS' }),
      device({ connector_id: 'peshawar-six', zone_id: 'ZONE-PESHAWAR-06', zone_name: 'Peshawar', display_name: 'Peshawar 06', state: 'ONLINE' }),
      device({ connector_id: 'tower-13', zone_id: 'ZONE-SLICTOWER-13FL', state: 'ONLINE_WITH_WARNINGS' }),
      device({ connector_id: 'tower-3', zone_id: 'ZONE-SLICTOWER-3FL', state: 'DEGRADED' }),
    ])
    const peshawar = result.groups.find((group) => group.definition.id === 'peshawar')
    const islamabad = result.groups.find((group) => group.definition.id === 'islamabad')
    expect(peshawar).toMatchObject({ total: 2, online: 2, warnings: 1, attention: 0, pattern: 'notice' })
    expect(islamabad).toMatchObject({ total: 2, online: 1, warnings: 1, attention: 1, pattern: 'waiting' })
  })

  it('shows a main device running on its backup as a warning, not critical', () => {
    const main = device({ connector_id: 'main', zone_id: 'ZONE-PESHAWAR-06', zone_name: 'Peshawar', display_name: 'Peshawar 06', state: 'OFFLINE', connected: false,
      redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['dup'], group_state: 'OK', dup_name: false } })
    const dup = device({ connector_id: 'dup', zone_id: 'ZONE-PESHAWAR-06-DUP', zone_name: 'Peshawar', display_name: 'Peshawar 06-DUP',
      redundancy: { role: 'BACKUP', primary_connector_id: 'main', primary_display_name: 'Peshawar 06', backup_connector_ids: [], group_state: 'OK', dup_name: true } })
    const peshawar = groupFleetLocations([main, dup]).groups.find((group) => group.definition.id === 'peshawar')
    expect(peshawar).toMatchObject({ total: 1, backups: 1, online: 0, attention: 1, pattern: 'waiting' })
    // With the backup also down, the site is a critical outage again.
    const down = groupFleetLocations([main, { ...dup, state: 'OFFLINE', connected: false }]).groups.find((group) => group.definition.id === 'peshawar')
    expect(down).toMatchObject({ attention: 1, pattern: 'blocked' })
  })

  it('counts the backups when a search or state leaves only them, and never calls that an outage', () => {
    const main = device({ connector_id: 'main', zone_id: 'ZONE-QUETTA-01', zone_name: 'Quetta', display_name: 'Quetta 01',
      redundancy: { role: 'PRIMARY', primary_connector_id: null, primary_display_name: null, backup_connector_ids: ['dup'], group_state: 'OK', dup_name: false } })
    const dup = device({ connector_id: 'dup', zone_id: 'ZONE-QUETTA-01-DUP', zone_name: 'Quetta', display_name: 'Quetta 01-DUP', state: 'OFFLINE', connected: false,
      redundancy: { role: 'BACKUP', primary_connector_id: 'main', primary_display_name: 'Quetta 01', backup_connector_ids: [], group_state: 'OK', dup_name: true } })
    expect(groupFleetLocations([dup], [main, dup]).groups[0]).toMatchObject({ total: 1, backups: 1, online: 0, attention: 1, pattern: 'waiting' })
    const online = { ...dup, state: 'ONLINE', connected: true }
    expect(groupFleetLocations([online], [main, online]).groups[0]).toMatchObject({ total: 1, online: 1, attention: 0, pattern: 'confirmed' })
    expect(groupFleetLocations([main, dup]).groups[0]).toMatchObject({ total: 1, backups: 1, online: 1, attention: 0, pattern: 'confirmed' })
  })

  it('counts attention with the headline rule: an unknown state needs attention', () => {
    const result = groupFleetLocations([
      device({ connector_id: 'peshawar-two', zone_id: 'ZONE-PESHAWAR-02', zone_name: 'Peshawar', display_name: 'Peshawar 02', state: 'UNKNOWN' }),
    ])
    expect(result.groups[0]).toMatchObject({ total: 1, online: 0, attention: 1, pattern: 'waiting' })
  })

  it('preserves unknown and nullable device data without inventing a pin', () => {
    const result = groupFleetLocations([
      device({ connector_id: 'unknown', zone_id: 'ZONE-UNKNOWN', zone_name: '', display_name: 'New branch', state: 'UNEXPECTED', last_seen_at: null }),
    ])
    expect(result.groups).toEqual([])
    expect(result.unmapped.map((row) => row.connector_id)).toEqual(['unknown'])
  })
})
