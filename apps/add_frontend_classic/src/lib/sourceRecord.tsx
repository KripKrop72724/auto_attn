// Plain words for a record that a ZKT terminal saved wrongly.
import { humanizeStatus } from '../status'

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (value: number) => String(value).padStart(2, '0')
const inOnePiece = { whiteSpace: 'nowrap' } as const

/**
 * The terminal packs its clock (Pakistan time) into one number; same steps as
 * decode_time in zkt_decode.py. Written out by hand, not with Date, so a day
 * that does not exist (31 Feb) is shown the way the terminal saved it.
 */
export function MachineTime({ raw }: { raw?: number | null }) {
  if (!raw) return <span title={`Saved by the machine as ${raw ?? 'nothing'}`}>no machine time saved</span>
  let rest = raw
  const [second, minute, hour, day, month] = [60, 60, 24, 31, 12].map((size) => {
    const part = rest % size
    rest = Math.floor(rest / size)
    return part
  })
  return (
    <span title={`Saved by the machine as ${raw}`}>
      machine time <span style={inOnePiece}>{day + 1}-{months[month]}-{2000 + rest},</span>{' '}
      <span style={inOnePiece}>{hour % 12 || 12}:{two(minute)}:{two(second)} {hour < 12 ? 'am' : 'pm'}</span>
    </span>
  )
}

// Every code that the ESP software and ADD save on such a record.
const problems: Record<string, string> = {
  IMPLAUSIBLE_TERMINAL_TIME: 'The date is missing or wrong',
  UNPARSEABLE_TERMINAL_RECORD: 'The record cannot be read completely',
  HISTORICAL_IDENTITY_EVIDENCE_REQUIRED: 'No user number saved, person not known',
  TERMINAL_NEWEST_RECORD_UNCONFIRMED: 'Newest record, not confirmed yet',
}

export const recordProblem = (code: string) => problems[code] || humanizeStatus(code)
