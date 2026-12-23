import { describe, expect, it } from 'vitest'
import { cannotSendWords, emptyFilters, type AttendanceFilters } from './filters'

const words = (overrides: Partial<AttendanceFilters>) => cannotSendWords({ ...emptyFilters, ...overrides })
const NOT_FROM_HERE = 'These punches cannot be sent from here. The box under each punch says what to do.'

describe('what the send bar says about filters whose punches cannot be sent', () => {
  it('names lists of punches that are sent, need the person fixed first, or can never be sent', () => {
    expect(words({ delivery_groups: ['sent'] })).toBe('These punches are already in Oracle.')
    for (const hold of [['fix'], ['never'], ['fix', 'never'], ['CNIC_MISSING']]) expect(words({ hold })).toBe(NOT_FROM_HERE)
    expect(words({ identity: ['not_linked'] })).toBe(NOT_FROM_HERE)
  })

  it('says nothing where some of the punches may be sent', () => {
    expect(words({})).toBe('')
    for (const hold of [['tech'], ['decide'], ['fix', 'decide'], ['any']]) expect(words({ hold })).toBe('')
    expect(words({ delivery_groups: ['sent', 'not_matched'] })).toBe('')
    expect(words({ identity: ['held_synced', 'not_linked'] })).toBe('')
  })
})
