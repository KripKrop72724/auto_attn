/** The zone, or '' when it only repeats the machine name (nearly every machine is its own zone). */
export const zoneBeside = (name?: string | null, zone?: string | null) =>
  zone && zone.trim().toUpperCase() !== (name || '').trim().toUpperCase() ? zone : ''
