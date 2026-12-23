import { coveredByBackup, isBackup } from './lib/redundancy'
import { isOnlineState, normalizedStatus, statusPattern, terminalLinkNeedsAttention, terminalLinkPattern, type StatusPattern } from './status'
import type { Device } from './types'

export type FleetLocationId =
  | 'islamabad'
  | 'peshawar'
  | 'swat'
  | 'faisalabad'
  | 'lahore'
  | 'quetta'
  | 'multan'
  | 'karachi'

export interface FleetLocationDefinition {
  id: FleetLocationId
  city: string
  region: string
  latitude: number
  longitude: number
  mapX: number
  mapY: number
  labelSide: 'left' | 'right'
}

export interface FleetLocationGroup {
  definition: FleetLocationDefinition
  devices: Device[]
  pattern: StatusPattern
  total: number
  /** Backup boards at this location; not part of `total`. */
  backups: number
  online: number
  // Online devices whose tier is ONLINE_WITH_WARNINGS (also counted as online).
  warnings: number
  attention: number
  lastSeenAt: string | null
}

export interface FleetLocationResult {
  groups: FleetLocationGroup[]
  unmapped: Device[]
}

// The Natural Earth geometry was projected into a 600 × 720 source plane. The
// displayed SVG crops that plane to `0 72 600 580`, then fits it into a square
// stage. Model both transforms so markers remain tied to latitude/longitude.
const fleetMapSourceProjection = {
  west: 60.083741,
  east: 77.821388,
  north: 39.568396,
  south: 21.183557,
  width: 600,
  height: 720,
} as const

const fleetMapDisplayViewBox = {
  x: 0,
  y: 72,
  width: 600,
  height: 580,
} as const

export function projectFleetCoordinates(latitude: number, longitude: number) {
  const svgX = ((longitude - fleetMapSourceProjection.west) / (fleetMapSourceProjection.east - fleetMapSourceProjection.west)) * fleetMapSourceProjection.width
  const svgY = ((fleetMapSourceProjection.north - latitude) / (fleetMapSourceProjection.north - fleetMapSourceProjection.south)) * fleetMapSourceProjection.height
  const displayScale = Math.min(1 / fleetMapDisplayViewBox.width, 1 / fleetMapDisplayViewBox.height)
  const displayOffsetX = (1 - fleetMapDisplayViewBox.width * displayScale) / 2
  const displayOffsetY = (1 - fleetMapDisplayViewBox.height * displayScale) / 2
  return {
    mapX: (displayOffsetX + (svgX - fleetMapDisplayViewBox.x) * displayScale) * 100,
    mapY: (displayOffsetY + (svgY - fleetMapDisplayViewBox.y) * displayScale) * 100,
  }
}

const defineFleetLocation = (
  definition: Omit<FleetLocationDefinition, 'mapX' | 'mapY'>,
): FleetLocationDefinition => ({ ...definition, ...projectFleetCoordinates(definition.latitude, definition.longitude) })

export const fleetLocationDefinitions: FleetLocationDefinition[] = [
  defineFleetLocation({ id: 'swat', city: 'Swat', region: 'Khyber Pakhtunkhwa', latitude: 34.7717, longitude: 72.3602, labelSide: 'right' }),
  defineFleetLocation({ id: 'peshawar', city: 'Peshawar', region: 'Khyber Pakhtunkhwa', latitude: 34.0151, longitude: 71.5249, labelSide: 'left' }),
  defineFleetLocation({ id: 'islamabad', city: 'Islamabad', region: 'Islamabad Capital Territory', latitude: 33.6844, longitude: 73.0479, labelSide: 'left' }),
  defineFleetLocation({ id: 'faisalabad', city: 'Faisalabad', region: 'Punjab', latitude: 31.4504, longitude: 73.1350, labelSide: 'left' }),
  defineFleetLocation({ id: 'lahore', city: 'Lahore', region: 'Punjab', latitude: 31.5204, longitude: 74.3587, labelSide: 'right' }),
  defineFleetLocation({ id: 'quetta', city: 'Quetta', region: 'Balochistan', latitude: 30.1798, longitude: 66.9750, labelSide: 'right' }),
  defineFleetLocation({ id: 'multan', city: 'Multan', region: 'Punjab', latitude: 30.1575, longitude: 71.5249, labelSide: 'right' }),
  defineFleetLocation({ id: 'karachi', city: 'Karachi', region: 'Sindh', latitude: 24.8607, longitude: 67.0011, labelSide: 'right' }),
]

const definitionById = new Map(fleetLocationDefinitions.map((definition) => [definition.id, definition]))
const patternRank: Record<StatusPattern, number> = { confirmed: 0, notice: 1, waiting: 2, blocked: 3 }

export const normalizeFleetLocationText = (device: Pick<Device, 'zone_id' | 'zone_name' | 'display_name'>) =>
  `${device.zone_id} ${device.zone_name} ${device.display_name}`
    .normalize('NFKD')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()

export function resolveFleetLocation(device: Pick<Device, 'zone_id' | 'zone_name' | 'display_name'>): FleetLocationDefinition | null {
  const value = ` ${normalizeFleetLocationText(device)} `
  if (/\bSLICTOWER\b|\bSLIC\s+TOWER\b|\bTOWER\d+[A-Z]*\b|\bBLD\d*ISB\b|\bISLAMABAD\b|\bISB(?:EAST|WEST|NORTH|SOUTH|CENTRAL|MAIN)?\b/.test(value)) return definitionById.get('islamabad') || null
  if (/KARACHI|\bKHI(?:EAST|WEST|NORTH|SOUTH|CENTRAL|MAIN)?\b|\bP?BLD\d+\b/.test(value)) return definitionById.get('karachi') || null
  if (/\bPESHAWAR\b|\bPESH\b/.test(value)) return definitionById.get('peshawar') || null
  if (/\bSWAT\b|\bSAWAT\b/.test(value)) return definitionById.get('swat') || null
  if (/\bFAISALABAD\b|\bFSD[A-Z]*\b/.test(value)) return definitionById.get('faisalabad') || null
  if (/\bLAHORE\b|\bLHE\b|\bLHR[A-Z]*\b/.test(value)) return definitionById.get('lahore') || null
  if (/\bQUETTA\b/.test(value)) return definitionById.get('quetta') || null
  if (/\bMULTAN\b|\bMLT\b/.test(value)) return definitionById.get('multan') || null
  return null
}

// The worse of the ESP state and a terminal link that is down: an online ESP
// whose terminal is disconnected still needs attention.
export function devicePattern(device: Pick<Device, 'state' | 'terminal_link'>): StatusPattern {
  const own = statusPattern(device.state)
  if (!terminalLinkNeedsAttention(device.terminal_link?.state)) return own
  const link = terminalLinkPattern(device.terminal_link?.state)
  return patternRank[link] > patternRank[own] ? link : own
}

/** The list's ATTENTION rule: not online, or its terminal link is down. */
export const deviceNeedsAttention = (device: Pick<Device, 'state' | 'terminal_link'>) =>
  !isOnlineState(device.state) || terminalLinkNeedsAttention(device.terminal_link?.state)

/**
 * The pattern the fleet shows for one device. A main device that is down while
 * its backup still sends attendance is a warning, not a critical outage.
 */
export const fleetDevicePattern = (device: Device, devices: readonly Device[]): StatusPattern =>
  coveredByBackup(device, devices) ? 'waiting' : devicePattern(device)

/**
 * Worst pattern of the counted (non-backup) devices, using the same ATTENTION
 * rule as the counts: a device that needs attention is never shown calmer than
 * 'waiting', whatever its state maps to.
 */
export function fleetPattern(counted: readonly Device[], devices: readonly Device[]): StatusPattern {
  return counted.reduce<StatusPattern>((worst, device) => {
    let current = fleetDevicePattern(device, devices)
    if (deviceNeedsAttention(device) && patternRank[current] < patternRank.waiting) current = 'waiting'
    return patternRank[current] > patternRank[worst] ? current : worst
  }, 'confirmed')
}

const newestContact = (devices: Device[]) => devices.reduce<string | null>((latest, device) => {
  if (!device.last_seen_at) return latest
  if (!latest || +new Date(device.last_seen_at) > +new Date(latest)) return device.last_seen_at
  return latest
}, null)

export function groupFleetLocations(devices: Device[], allDevices: readonly Device[] = devices): FleetLocationResult {
  const grouped = new Map<FleetLocationId, Device[]>()
  const unmapped: Device[] = []
  for (const device of devices) {
    const definition = resolveFleetLocation(device)
    if (!definition) {
      unmapped.push(device)
      continue
    }
    const rows = grouped.get(definition.id) || []
    rows.push(device)
    grouped.set(definition.id, rows)
  }

  const groups = fleetLocationDefinitions.flatMap((definition) => {
    const rows = grouped.get(definition.id)
    if (!rows?.length) return []
    // Backup (-DUP) boards ride along with their main device: they are listed,
    // but are not counted as devices of their own.
    const mains = rows.filter((device) => !isBackup(device))
    // A search or state can leave only backups of a city. Then those are counted, never "0"; a backup that is down is no outage.
    const counted = mains.length ? mains : rows
    const worst = fleetPattern(counted, allDevices)
    const pattern = worst === 'blocked' && !mains.length ? 'waiting' : worst
    return [{
      definition,
      devices: rows,
      pattern,
      total: counted.length,
      backups: rows.length - mains.length,
      online: counted.filter((device) => isOnlineState(device.state)).length,
      warnings: counted.filter((device) => normalizedStatus(device.state).toUpperCase() === 'ONLINE_WITH_WARNINGS').length,
      // The headline's rule: online with warnings never counts as attention.
      attention: counted.filter(deviceNeedsAttention).length,
      lastSeenAt: newestContact(rows),
    }]
  })

  return { groups, unmapped }
}
