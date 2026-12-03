import { describe, expect, it } from 'vitest'
import { createWindowLoadGate, mergeWindow, windowLimit } from './pagedWindow'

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

describe('window load gate', () => {
  it('holds a refresh while Load more runs, then asks for it once', () => {
    const gate = createWindowLoadGate()
    const append = gate.begin('append')!
    expect(gate.begin('refresh')).toBeNull()
    expect(append.signal.aborted).toBe(false)
    expect(gate.settle(append)).toEqual({ current: true, rerun: true })
    const refresh = gate.begin('refresh')!
    expect(gate.settle(refresh)).toEqual({ current: true, rerun: false })
  })

  it('lets Load more and a filter change cancel a refresh', () => {
    const gate = createWindowLoadGate()
    const refresh = gate.begin('refresh')!
    const append = gate.begin('append')!
    expect(refresh.signal.aborted).toBe(true)
    expect(gate.settle(refresh)).toEqual({ current: false, rerun: false })
    // The cancelled refresh runs again after the page lands.
    expect(gate.settle(append)).toEqual({ current: true, rerun: true })
    const second = gate.begin('refresh')!
    const replace = gate.begin('replace')!
    expect(second.signal.aborted).toBe(true)
    expect(gate.settle(replace)).toEqual({ current: true, rerun: false })
  })
})
