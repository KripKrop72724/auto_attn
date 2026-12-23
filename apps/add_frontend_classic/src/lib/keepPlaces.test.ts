import { describe, expect, it } from 'vitest'
import { keepPlaces } from './pagedWindow'

type Row = { id: number; level: string }
const rows = (text: string): Row[] => text.split(' ').filter(Boolean).map((item) => ({ level: item[0], id: Number(item.slice(1)) }))
const order = (shown: string, next: string) =>
  keepPlaces(rows(shown), rows(next), (row) => row.id, (row) => row.level).map((row) => `${row.level}${row.id}`).join(' ')

describe('keepPlaces', () => {
  it('keeps the places when only the order of the server changed', () => {
    expect(order('c1 c2 h3 h4 h5', 'c2 c1 h5 h3 h4')).toBe('c1 c2 h3 h4 h5')
  })
  it('puts a new row first in its own group', () => {
    expect(order('c1 h3 h4', 'c1 h9 h4 h3')).toBe('c1 h9 h3 h4')
  })
  it('puts rows that slid in at the end of the page last', () => {
    expect(order('h1 h2 h3', 'h3 h1 h7 h8')).toBe('h1 h3 h7 h8')
  })
  it('leaves the others in order when a row is gone, and moves a row whose group changed', () => {
    expect(order('c1 h2 h3 h4', 'c1 h4 h2')).toBe('c1 h2 h4')
    expect(order('c1 h2 h3', 'c3 c1 h2')).toBe('c1 c3 h2')
  })
  it('works with nothing on screen and with an empty answer', () => {
    expect(order('', 'c1 h2')).toBe('c1 h2')
    expect(order('c1', '')).toBe('')
  })
})
