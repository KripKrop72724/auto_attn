import { describe, expect, it } from 'vitest'
import { mergeWindow, windowLimit } from './pagedWindow'

const id = (row: { id: number }) => row.id
const rows = (...ids: number[]) => ids.map((value) => ({ id: value }))

describe('paged window refresh', () => {
  it('asks for the loaded window, at least one page and at most the cap', () => {
    expect(windowLimit(0, 100, 500)).toBe(100)
    expect(windowLimit(250, 100, 500)).toBe(250)
    expect(windowLimit(900, 100, 500)).toBe(500)
  })

  it('replaces the list when the refresh covers everything', () => {
    expect(mergeWindow(rows(5, 4, 3), rows(6, 5, 4), false, id)).toEqual({ rows: rows(6, 5, 4), keptTail: false })
  })

  it('keeps loaded rows beyond a capped refresh, in order and without duplicates', () => {
    expect(mergeWindow(rows(5, 4, 3, 2, 1), rows(6, 5, 4), true, id)).toEqual({ rows: rows(6, 5, 4, 3, 2, 1), keptTail: true })
  })

  it('keeps nothing extra when the refreshed window already covers the loaded rows', () => {
    expect(mergeWindow(rows(3, 2), rows(4, 3, 2), true, id)).toEqual({ rows: rows(4, 3, 2), keptTail: false })
  })
})
