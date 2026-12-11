import { describe, expect, it } from 'vitest'
import { findPlainWordProblems } from '../words/glossary'
import { cnicDigitsOf, formatCnic } from './cnic'

describe('formatCnic', () => {
  it('shows 13 digits as 5-7-1 with dashes', () => {
    expect(formatCnic('6110176543219')).toBe('61101-7654321-9')
  })

  it('leaves an already dashed CNIC as it is, so it is safe to call twice', () => {
    expect(formatCnic('61101-7654321-9')).toBe('61101-7654321-9')
    expect(formatCnic(formatCnic('6110176543219'))).toBe('61101-7654321-9')
  })

  it('reads a CNIC typed with spaces or uneven dashes', () => {
    expect(formatCnic(' 61101 7654321 9 ')).toBe('61101-7654321-9')
    expect(formatCnic('611017654321-9')).toBe('61101-7654321-9')
  })

  it('returns anything that is not a 13-digit CNIC unchanged', () => {
    // An older server still sends stars; a damaged record is named in a word.
    expect(formatCnic('*****-****567-1')).toBe('*****-****567-1')
    expect(formatCnic('unreadable')).toBe('unreadable')
    expect(formatCnic('611017654321')).toBe('611017654321')
    expect(formatCnic('61101765432191')).toBe('61101765432191')
    expect(formatCnic('Zain Qadir-6110176543219')).toBe('Zain Qadir-6110176543219')
  })

  it('gives an empty text for no CNIC, so "or" fallbacks still work', () => {
    expect(formatCnic(null)).toBe('')
    expect(formatCnic(undefined)).toBe('')
    expect(formatCnic('')).toBe('')
  })

  it('reads as plain words on a page, with or without dashes', () => {
    expect(findPlainWordProblems(`CNIC ${formatCnic('6110176543219')}`)).toEqual([])
    expect(findPlainWordProblems('CNIC 6110176543219')).toEqual([])
  })
})

describe('cnicDigitsOf', () => {
  it('keeps only the digits, the form the name on the machine ends in', () => {
    expect(cnicDigitsOf('61101-7654321-9')).toBe('6110176543219')
    expect(cnicDigitsOf('6110176543219')).toBe('6110176543219')
  })

  it('gives the visible digits of a starred value and nothing for no value', () => {
    expect(cnicDigitsOf('*****-****567-1')).toBe('5671')
    expect(cnicDigitsOf(null)).toBe('')
    expect(cnicDigitsOf(undefined)).toBe('')
  })
})
