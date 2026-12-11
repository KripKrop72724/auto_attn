import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FilterChips, matchCountLabel, noCount, type MatchCount } from './FilterChips'
import { emptyFilters, filterChips, type AttendanceFilters } from './filters'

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

  // The chips with real filters behind them, as on the page: removing a chip removes its filter.
  function Live({ start, focusRequest, onEmptied }: { start: AttendanceFilters; focusRequest?: number; onEmptied?: () => void }) {
    const [filters, setFilters] = useState(start)
    return (
      <>
        <input aria-label="Search" />
        <FilterChips
          chips={filterChips(filters)} notes={[]} match={noCount} focusRequest={focusRequest} onEmptied={onEmptied}
          onRemove={(chip) => setFilters((current) => chip.remove(current))} onClear={() => setFilters(emptyFilters)}
        />
      </>
    )
  }
  const removeButtons = () => screen.getAllByRole('button', { name: /^Remove filter: / })
  const focused = () => document.activeElement?.getAttribute('aria-label')

  it('keeps the keyboard in the chips when one is removed: on the chip that took its place, or the last', () => {
    render(<Live start={{ ...emptyFilters, q: 'hamza', identity: ['held_synced'], delivery_groups: ['sent'] }} />)
    // The middle chip goes: the one after it moved into its place.
    removeButtons()[1].focus()
    fireEvent.click(removeButtons()[1])
    expect(removeButtons()).toHaveLength(2)
    expect(focused()).toBe('Remove filter: Identity: Held · CNIC on synced user')
    // The last chip goes: the one before it is now the last.
    fireEvent.click(removeButtons()[1])
    expect(focused()).toBe('Remove filter: Search: “hamza”')
    expect(document.activeElement).not.toBe(document.body)
  })

  it('hands the keyboard back when the last chip is removed, and after Clear all', () => {
    const onEmptied = vi.fn(() => screen.getByLabelText('Search').focus())
    const view = render(<Live start={{ ...emptyFilters, q: 'hamza' }} onEmptied={onEmptied} />)
    fireEvent.click(removeButtons()[0])
    expect(screen.queryByRole('group', { name: 'Active attendance filters' })).toBeNull()
    expect(onEmptied).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(screen.getByLabelText('Search'))
    view.unmount()

    render(<Live start={{ ...emptyFilters, q: 'hamza', manual: 'only' }} onEmptied={onEmptied} />)
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(onEmptied).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(screen.getByLabelText('Search'))
  })

  it('takes the keyboard when a filter was removed elsewhere on the page, and never by itself', () => {
    const start = { ...emptyFilters, q: 'hamza', manual: 'only' as const }
    const view = render(<Live start={start} focusRequest={0} />)
    // Chips that only appear or change do not pull focus to themselves.
    expect(document.activeElement).toBe(document.body)
    view.rerender(<Live start={start} focusRequest={1} />)
    expect(focused()).toBe('Remove filter: Search: “hamza”')
  })
})
