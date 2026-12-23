import { describe, expect, it } from 'vitest'
import { steadyTime } from './steadyOrder'

const now = Date.parse('2026-12-01T10:00:00Z')
const row = (secondsAgo: number) => ({ seen: new Date(now - secondsAgo * 1000).toISOString() as string | null })
const seen = (item: { seen: string | null }) => item.seen

describe('steadyTime', () => {
  it('gives every row heard within the window the same sort time', () => {
    const rows = [row(0), row(5), row(90), row(120)]
    const at = steadyTime(rows, seen, 120_000)
    expect(new Set(rows.map(at))).toEqual(new Set([now]))
  })

  it('leaves older rows their own time and puts rows without a time last', () => {
    const rows = [row(0), row(121), { seen: null }, { seen: 'not a date' }]
    const at = steadyTime(rows, seen, 120_000)
    expect(rows.map(at)).toEqual([now, now - 121_000, 0, 0])
  })

  it('measures from the newest row, and works with an empty list', () => {
    // The whole fleet was silent for an hour: the newest contact stays the reference.
    const rows = [row(3600), row(3660), row(3800)]
    const at = steadyTime(rows, seen, 120_000)
    expect(rows.map(at)).toEqual([now - 3_600_000, now - 3_600_000, now - 3_800_000])
    expect(steadyTime([], seen, 120_000)({ seen: null })).toBe(0)
  })
})
