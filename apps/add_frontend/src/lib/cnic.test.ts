import { describe, expect, it } from 'vitest'
import { findPlainWordProblems } from '../words/glossary'
import { cnicDigitsOf, formatCnic } from './cnic'

describe('formatCnic', () => {
  it('shows 13 digits as 5-7-1 with dashes', () => {
    expect(formatCnic('3660223692539')).toBe('36602-2369253-9')
  })

  it('leaves an already dashed CNIC as it is, so it is safe to call twice', () => {
    expect(formatCnic('36602-2369253-9')).toBe('36602-2369253-9')
    expect(formatCnic(formatCnic('3660223692539'))).toBe('36602-2369253-9')
  })

  it('reads a CNIC typed with spaces or uneven dashes', () => {
    expect(formatCnic(' 36602 2369253 9 ')).toBe('36602-2369253-9')
    expect(formatCnic('366022369253-9')).toBe('36602-2369253-9')
  })

  it('returns anything that is not a 13-digit CNIC unchanged', () => {
    // An older server still sends stars; a damaged record is named in a word.
    expect(formatCnic('*****-****567-1')).toBe('*****-****567-1')
    expect(formatCnic('unreadable')).toBe('unreadable')
    expect(formatCnic('366022369253')).toBe('366022369253')
    expect(formatCnic('36602236925391')).toBe('36602236925391')
    expect(formatCnic('Rao Junaid-3660223692539')).toBe('Rao Junaid-3660223692539')
  })

  it('gives an empty text for no CNIC, so "or" fallbacks still work', () => {
    expect(formatCnic(null)).toBe('')
    expect(formatCnic(undefined)).toBe('')
    expect(formatCnic('')).toBe('')
  })

  it('reads as plain words on a page, with or without dashes', () => {
    expect(findPlainWordProblems(`CNIC ${formatCnic('3660223692539')}`)).toEqual([])
    expect(findPlainWordProblems('CNIC 3660223692539')).toEqual([])
  })
})

describe('cnicDigitsOf', () => {
  it('keeps only the digits, the form the name on the machine ends in', () => {
    expect(cnicDigitsOf('36602-2369253-9')).toBe('3660223692539')
    expect(cnicDigitsOf('3660223692539')).toBe('3660223692539')
  })

  it('gives the visible digits of a starred value and nothing for no value', () => {
    expect(cnicDigitsOf('*****-****567-1')).toBe('5671')
    expect(cnicDigitsOf(null)).toBe('')
    expect(cnicDigitsOf(undefined)).toBe('')
  })
})
