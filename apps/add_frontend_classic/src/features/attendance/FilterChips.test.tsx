import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FilterChips, matchCountLabel, noCount, type MatchCount } from './FilterChips'
import { emptyFilters, filterChips } from './filters'

afterEach(cleanup)

const ready = (count: number | null, capped = false): MatchCount => ({ status: 'ready', count, capped })

describe('Attendance filter chips', () => {
  it('words the number of matching punches', () => {
    expect(matchCountLabel(ready(1284))).toBe('1,284 punches')
    expect(matchCountLabel(ready(1))).toBe('1 punch')
    expect(matchCountLabel(ready(0))).toBe('0 punches')
    // Past the server's counting limit the number is a floor, not a count.
    expect(matchCountLabel(ready(10001, true))).toBe('10,000+ punches')
    expect(matchCountLabel(ready(null, true))).toBe('More punches than ADD can count quickly')
    expect(matchCountLabel({ status: 'loading', count: null, capped: false })).toBe('Counting…')
    expect(matchCountLabel(noCount)).toBe('')
    expect(matchCountLabel({ status: 'unavailable', count: null, capped: false })).toBe('')
  })

  it('shows nothing when no filter is in force', () => {
    const { container } = render(<FilterChips chips={[]} notes={[]} match={noCount} onRemove={vi.fn()} onClear={vi.fn()} />)
    expect(container.innerHTML).toBe('')
  })

  it('gives every filter its own remove button, one Clear all, the count and the explanations', () => {
    const chips = filterChips({ ...emptyFilters, q: 'hamza', identity: ['held_synced'], delivery_groups: ['sent'] })
    const onRemove = vi.fn()
    const onClear = vi.fn()
    render(<FilterChips chips={chips} notes={['Nothing can match.']} match={ready(12)} onRemove={onRemove} onClear={onClear} />)
    const bar = screen.getByRole('group', { name: 'Active attendance filters' })
    expect(within(bar).getByRole('status').textContent).toBe('12 punches')
    expect(within(bar).getAllByRole('button').map((button) => button.getAttribute('aria-label') || button.textContent)).toEqual([
      'Remove filter: Search: “hamza”', 'Remove filter: Status: Sent to Oracle', 'Remove filter: Identity: Held · CNIC on synced user', 'Clear all',
    ])
    fireEvent.click(within(bar).getByRole('button', { name: 'Remove filter: Status: Sent to Oracle' }))
    expect(onRemove).toHaveBeenCalledWith(chips[1])
    fireEvent.click(within(bar).getByRole('button', { name: 'Clear all' }))
    expect(onClear).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('note').textContent).toBe('Nothing can match.')
  })
})
