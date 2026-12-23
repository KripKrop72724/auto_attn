import { describe, expect, it } from 'vitest'
import { zoneBeside } from './zoneText'

describe('zoneBeside', () => {
  it('leaves the zone out when it only repeats the machine name', () => {
    expect(zoneBeside('ZONE-SWAT-01', 'ZONE-SWAT-01')).toBe('')
    expect(zoneBeside('Zone-Swat-01 ', 'ZONE-SWAT-01')).toBe('')
    expect(zoneBeside('Peshawar 06', null)).toBe('')
    expect(zoneBeside('Peshawar 06', '')).toBe('')
  })

  it('keeps a zone with another name', () => {
    expect(zoneBeside('Peshawar 06', 'ZONE-PESHAWAR-06')).toBe('ZONE-PESHAWAR-06')
    expect(zoneBeside(null, 'ZONE-PESHAWAR-06')).toBe('ZONE-PESHAWAR-06')
  })
})
