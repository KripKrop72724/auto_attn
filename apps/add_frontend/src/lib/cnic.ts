// CNICs are shown in full everywhere in the dashboard. The server sends them
// as `61101-7654321-9`; an older server may still send stars, and one list can
// carry the word "unreadable" for a damaged record.

/**
 * A CNIC the way it is shown: `6110176543219` or `61101-7654321-9` becomes
 * `61101-7654321-9`. Anything that is not exactly 13 digits (stars from an
 * older server, "unreadable") is returned as it came; nothing gives ''.
 */
export const formatCnic = (value: string | null | undefined): string => {
  const text = value || ''
  const digits = text.replace(/[\s-]/g, '')
  return /^\d{13}$/.test(digits) ? `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}` : text
}

/**
 * Only the digits of a CNIC, the way it is written at the end of the name on
 * the machine and sent to the server (`61101-7654321-9` gives `6110176543219`).
 */
export const cnicDigitsOf = (value: string | null | undefined): string => (value || '').replace(/\D/g, '')
