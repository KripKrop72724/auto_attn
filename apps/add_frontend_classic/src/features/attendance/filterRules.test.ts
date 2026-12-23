import { describe, expect, it } from 'vitest'
import { bare } from '../../lib/deviceSearch'
import {
  customRangeError, emptyFilters, filterNotes, filtersFromSearch, isMachineText, sameAddress, searchIntent, writeFiltersToSearch,
  yearUnfinished, type AttendanceFilters,
} from './filters'

const filters = (values: Partial<AttendanceFilters> = {}): AttendanceFilters => ({ ...emptyFilters, ...values })

describe('typed dates', () => {
  it('names a date whose year is too long instead of using it', () => {
    expect(customRangeError('2026-12-23T00:00', '202609-12-23T15:00')).toMatch(/four digits/)
    expect(customRangeError('202609-12-23T15:00', '')).toMatch(/four digits/)
    expect(customRangeError('2026-12-23T00:00', '2026-12-23T15:00')).toBe('')
    expect(customRangeError('', '')).toBe('')
  })

  it('knows a year that is still being typed', () => {
    expect(['0002-12-01T00:00', '0020-12-01T00:00', '0202-12-01T00:00'].every(yearUnfinished)).toBe(true)
    expect(['', '2026-12-01T00:00', '1999-12-01T00:00', '202609-12-01T00:00'].some(yearUnfinished)).toBe(false)
  })

  it('writes no address for a custom range with both boxes empty, so nothing else is lost when it is read back', () => {
    const open = filters({ range: 'custom', q: 'sana' })
    expect(writeFiltersToSearch(open).toString()).toBe('q=sana')
    expect(sameAddress(open, filtersFromSearch(writeFiltersToSearch(open)))).toBe(true)
    expect(writeFiltersToSearch(filters({ range: 'custom', from_time: '2026-08-12T10:00' })).get('range')).toBe('custom')
  })
})

describe('a pasted CNIC', () => {
  it('is understood with long dashes and with the word CNIC in front', () => {
    for (const text of ['35202–1234567–1', '35202—1234567—1', '35202‑1234567‑1', '35202−1234567−1', 'CNIC: 35202-1234567-1', 'cnic no. 35202-1234567-1', 'CNIC Number 3520212345671', 'CNIC#35202–1234567–1']) {
      expect(searchIntent(text)).toEqual({ kind: 'cnic', cnic: '3520212345671' })
    }
    expect(searchIntent('CNIC 35202–12345')).toEqual({ kind: 'number', text: '35202-12345' })
  })

  it('leaves every other text as it was typed', () => {
    expect(searchIntent('CNIC')).toEqual({ kind: 'text', text: 'CNIC' })
    expect(searchIntent('cnic 123')).toEqual({ kind: 'text', text: 'cnic 123' })
    expect(searchIntent('Hamza – Qadir')).toEqual({ kind: 'text', text: 'Hamza – Qadir' })
    expect(searchIntent('35202-1234567-12')).toEqual({ kind: 'text', text: '35202-1234567-12' })
  })
})

describe('text that is a machine name', () => {
  const machine = { display_name: 'LF-ZONE-SAHIWALI-02', zone_name: 'Punjab South' }

  it('is known by any part of the name, whatever the spaces and dashes', () => {
    for (const text of ['LF-ZONE-SAHIWALI-02', 'sahiwali 02', 'sahi', 'zone_sahiwali', 'sahiwali02', 'punjab']) expect(isMachineText(machine, text)).toBe(true)
    expect(bare('LF-ZONE SAHIWALI_02')).toBe('lfzonesahiwali02')
  })

  it('is not a person whose name is inside another word, a user ID, or one letter', () => {
    for (const text of ['ali', 'wali', '02', 's', '', '-', 'sahiwali 03']) expect(isMachineText(machine, text)).toBe(false)
  })
})

describe('the yellow notes', () => {
  const hamza = { connector_id: 'connector-one', user_id: '259', name: 'Hamza Qadir' }

  it('say “Nothing can match” only when the count found nothing', () => {
    const chosen = filters({ people: [hamza], device_ids: ['connector-one-backup'] })
    expect(filterNotes(chosen)).toEqual([])
    expect(filterNotes(chosen, true)[0]).toMatch(/Nothing can match: remove one of the two/)
  })

  it('give no advice about a missing CNIC for people who share one', () => {
    expect(filterNotes(filters({ hold: ['IDENTITY_CONFLICT_UNRESOLVED'] }))).toEqual([])
    expect(filterNotes(filters({ hold: ['IDENTITY_CONFLICT_UNRESOLVED', 'CNIC_MISSING'] }))[0]).toContain('no CNIC')
  })

  it('say that a machine too many is left out of the list', () => {
    const chosen = (count: number) => filters({ device_ids: Array.from({ length: count }, (_, index) => `m-${index}`) })
    expect(filterNotes(chosen(50))).toEqual([])
    expect(filterNotes(chosen(51))).toEqual(['One list can combine 50 machines at most. The machine you chose last is left out. To see its punches, untick another machine in the machine list.'])
    expect(filterNotes(chosen(53))).toEqual(['One list can combine 50 machines at most. The last 3 machines you chose are left out. To see their punches, untick another machine in the machine list.'])
  })
})
