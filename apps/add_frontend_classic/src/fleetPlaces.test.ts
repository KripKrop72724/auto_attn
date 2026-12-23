import { describe, expect, it } from 'vitest'
import { groupFleetLocations, resolveFleetLocation } from './fleetLocations'
import type { Device } from './types'

const place = (name: string) => resolveFleetLocation({ zone_id: name, zone_name: name, display_name: name })?.city ?? null

describe('places with short codes', () => {
  it.each([
    ['ZONE-BLD9-01', 'Karachi'],
    ['LF-ZONE-G&PBLD8-01', 'Karachi'],
    ['LF-GPKARACHIZONE1', 'Karachi'],
    ['LF-KARACHISOUTHZONE1', 'Karachi'],
    ['LF-ZONE-KHIEAST-01', 'Karachi'],
    ['ZONE-TOWER3RDFLOOR-001', 'Islamabad'],
    ['LF-ZONE-ISBWEST-01', 'Islamabad'],
    ['ZONE-BLD9ISB-01', 'Islamabad'],
    ['LF-ZONE-FSDEAST-01', 'Faisalabad'],
    ['LF-ZONE-LHRCENTRAL-01', 'Lahore'],
    ['LF-ZONE-LHR-WEST-01', 'Lahore'],
    ['LF-ZONE-MLT-GF-001', 'Multan'],
    ['LF-ZINE-SAWAT-001', 'Swat'],
  ])('puts %s in %s', (name, city) => {
    expect(place(name)).toBe(city)
  })

  it.each(['LF-REGION-SOUTH-01', 'LF-ZONE-RWP-01'])('leaves %s without a place', (name) => {
    expect(place(name)).toBeNull()
  })

  it('counts a problem device with a short code in the circle of its city', () => {
    const device = (name: string, state: string) => ({
      connector_id: name, zone_id: name, zone_name: name, display_name: name, state, last_seen_at: null,
    }) as Device
    const { groups, unmapped } = groupFleetLocations([
      device('ZONE-KARACHI-01', 'ONLINE'), device('ZONE-BLD9-01', 'OFFLINE'), device('LF-ZONE-KHIEAST-01', 'ONLINE'),
    ])
    expect(unmapped).toEqual([])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ total: 3, attention: 1, pattern: 'blocked' })
  })
})
