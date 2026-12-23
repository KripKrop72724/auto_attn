// CNICs are shown in full everywhere in the dashboard. The server sends them
// as `90000-1234567-1`; an older server may still send stars, and one list can
// carry the word "unreadable" for a damaged record.

/**
 * A CNIC the way it is shown: `9000012345671` or `90000-1234567-1` becomes
 * `90000-1234567-1`. Anything that is not exactly 13 digits (stars from an
 * older server, "unreadable") is returned as it came; nothing gives ''.
 */
export const formatCnic = (value: string | null | undefined): string => {
  const text = value || ''
  const digits = text.replace(/[\s-]/g, '')
  return /^\d{13}$/.test(digits) ? `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}` : text
}

/**
 * Only the digits of a CNIC, the way it is written at the end of a terminal
 * name and sent to the server (`90000-1234567-1` gives `9000012345671`).
 */
export const cnicDigitsOf = (value: string | null | undefined): string => (value || '').replace(/\D/g, '')

/**
 * The digits a CNIC box keeps. It is never cut to 13: a digit too many must be
 * seen, or it silently becomes the CNIC of somebody else.
 */
export const typedCnicDigits = (value: string): string => cnicDigitsOf(value).slice(0, 20)

/** Said under a CNIC box that holds too many digits, else ''. */
export const cnicTooLong = (digits: string): string => digits.length > 13 ? `This CNIC has ${digits.length >= 20 ? 'too many' : digits.length} digits. It must have exactly 13.` : ''
