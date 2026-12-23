import type { Device } from '../types'

type Named = Pick<Device, 'display_name'> & { zone_name?: string | null; zone_id?: string | null; friendly_name?: string | null }

/** Capitals, spaces and dashes do not matter: "LF-ZONE-BWP-02" is "lfzonebwp02". */
export const bare = (value?: string | null) => (value || '').toLowerCase().replace(/[\s_\-:·&]+/g, '')
const withoutZeros = (value?: string | null) => (value || '').replace(/(^|\D)0+(?=\d)/g, '$1')

/** The names of a machine, typed the everyday way: "bwp 02", "bwp02", "bwp2" and the name on the status page all find LF-ZONE-BWP-02. */
export function deviceNameMatches(device: Named, typed: string): boolean {
  const names = [device.display_name, device.zone_name, device.zone_id, device.friendly_name]
  const short = bare(typed)
  if (short.length >= 4 && names.some((name) => bare(name).includes(short) || bare(withoutZeros(name)).includes(short))) return true
  const words = typed.toLowerCase().split(/[\s·,]+/).filter(Boolean)
  const text = names.map((name) => name || '').join(' ').toLowerCase()
  return words.length > 0 && words.every((word) => text.includes(word))
}

/** The Fleet search: also the MAC (with or without colons) and the serial number. Not the address: "192" would list every machine. */
export function deviceMatches(device: Device, typed: string): boolean {
  const text = `${device.display_name} ${device.zone_name} ${device.zone_id} ${device.hardware_id} ${device.zkt?.serial || ''} ${device.friendly_name || ''}`.toLowerCase()
  if (text.includes(typed.trim().toLowerCase())) return true
  const short = bare(typed)
  return (short.length >= 4 && bare(device.hardware_id).includes(short)) || deviceNameMatches(device, typed)
}
