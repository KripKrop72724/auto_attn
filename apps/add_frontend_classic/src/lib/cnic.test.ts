import { describe, expect, it } from 'vitest'
import { cnicDigitsOf, formatCnic } from './cnic'

describe('formatCnic', () => {
  it('shows 13 digits as 5-7-1 with dashes', () => {
    expect(formatCnic('9000012345671')).toBe('90000-1234567-1')
  })

  it('leaves an already dashed CNIC as it is, so it is safe to call twice', () => {
    expect(formatCnic('90000-1234567-1')).toBe('90000-1234567-1')
    expect(formatCnic(formatCnic('9000012345671'))).toBe('90000-1234567-1')
  })

  it('reads a CNIC typed with spaces or uneven dashes', () => {
    expect(formatCnic(' 90000 1234567 1 ')).toBe('90000-1234567-1')
    expect(formatCnic('900001234567-1')).toBe('90000-1234567-1')
  })

  it('returns anything that is not a 13-digit CNIC unchanged', () => {
    // An older server still sends stars; a damaged record is named in a word.
    expect(formatCnic('*****-****567-1')).toBe('*****-****567-1')
    expect(formatCnic('unreadable')).toBe('unreadable')
    expect(formatCnic('900001234567')).toBe('900001234567')
    expect(formatCnic('90000123456711')).toBe('90000123456711')
    expect(formatCnic('Ali Raza-9000012345671')).toBe('Ali Raza-9000012345671')
  })

  it('gives an empty text for no CNIC, so "or" fallbacks still work', () => {
    expect(formatCnic(null)).toBe('')
    expect(formatCnic(undefined)).toBe('')
    expect(formatCnic('')).toBe('')
  })
})

describe('cnicDigitsOf', () => {
  it('keeps only the digits, the form a terminal name ends in', () => {
    expect(cnicDigitsOf('90000-1234567-1')).toBe('9000012345671')
    expect(cnicDigitsOf('9000012345671')).toBe('9000012345671')
  })

  it('gives the visible digits of a starred value and nothing for no value', () => {
    expect(cnicDigitsOf('*****-****567-1')).toBe('5671')
    expect(cnicDigitsOf(null)).toBe('')
    expect(cnicDigitsOf(undefined)).toBe('')
  })
})
