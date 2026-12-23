import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { MachineTime, recordProblem } from './sourceRecord'

const packed = (year: number, month: number, day: number, hour = 0, minute = 0, second = 0) =>
  ((((((year - 2000) * 12 + month - 1) * 31 + day - 1) * 24 + hour) * 60 + minute) * 60) + second
const shown = (raw?: number | null) => render(<MachineTime raw={raw} />).container.textContent

describe('records a terminal saved wrongly', () => {
  afterEach(cleanup)
  it.each([
    [867065205, 'machine time 23-Dec-2026, 11:26:45 am'],
    [1214037000, 'machine time 9-Oct-2037, 8:30:00 am'],
    [4294967295, 'machine time 18-Aug-2133, 6:28:15 am'],
    [packed(2024, 5, 31, 0, 5, 9), 'machine time 31-May-2024, 12:05:09 am'],
    [packed(2024, 5, 31, 12), 'machine time 31-May-2024, 12:00:00 pm'],
    [packed(2019, 2, 31, 8, 30), 'machine time 31-Feb-2019, 8:30:00 am'],
    [0, 'no machine time saved'],
    [null, 'no machine time saved'],
  ])('reads the saved time %s like the server does', (raw, text) => expect(shown(raw)).toBe(text))
  it('names the problem in words, also for a code it does not know', () => {
    expect(recordProblem('IMPLAUSIBLE_TERMINAL_TIME')).toBe('The date is missing or wrong')
    expect(recordProblem('SOME_NEW_CODE')).toBe('Some new code')
  })
})
