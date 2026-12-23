import { memo, useEffect, useRef, type MouseEvent } from 'react'
import { Icon } from '../../Icon'
import type { FilterChip } from './filters'

/** How many punches match, when the server has said. */
export type MatchCount = { status: 'off' | 'loading' | 'ready' | 'unavailable'; count: number | null; capped: boolean }
export const noCount: MatchCount = { status: 'off', count: null, capped: false }

const SECOND_PRESS_MS = 400

export const punchCount = (value: number) => `${value.toLocaleString()} ${value === 1 ? 'punch' : 'punches'}`

/** "1,284 punches", "10,000+ punches" past the server's counting limit, '' when there is nothing to say. */
export function matchCountLabel(match: MatchCount) {
  if (match.status === 'loading') return 'Counting…'
  if (match.status !== 'ready') return ''
  if (match.count == null) return 'More punches than ADD can count quickly'
  return match.capped ? `${Math.min(match.count, 10_000).toLocaleString()}+ punches` : punchCount(match.count)
}

/**
 * The filters in force, each as a chip with its own remove button, the number
 * of punches that match, and a one-line explanation for choices that cannot
 * do what they look like.
 *
 * A remove button goes away with its chip. So that the keyboard and a screen
 * reader keep their place, focus then moves to the remove button that took
 * its position (or the last one), and to the search box when no chip is left.
 */
export const FilterChips = memo(function FilterChips({ chips, notes, match, focusRequest = 0, onRemove, onClear, onEmptied }: {
  chips: FilterChip[]
  notes: string[]
  match: MatchCount
  /** Changes when a filter was removed elsewhere on the page (the empty list's own buttons): focus comes to the chips. */
  focusRequest?: number
  onRemove: (chip: FilterChip) => void
  onClear: () => void
  /** The last chip went: focus has nowhere left here. */
  onEmptied?: () => void
}) {
  const barRef = useRef<HTMLDivElement>(null)
  // The position whose remove button takes focus once the chips have changed; null when nothing was removed.
  const moveFocusTo = useRef<number | null>(null)
  // When a filter was removed with the mouse or a finger. The second press of a double click lands on what has moved under
  // the pointer: the next filter, or "Clear all". Phones do not always count presses, so the time counts too. The keyboard counts 0.
  const removedAt = useRef(-SECOND_PRESS_MS)
  const isSecondPress = (event: MouseEvent) => event.detail > 1 || (event.detail === 1 && event.timeStamp - removedAt.current < SECOND_PRESS_MS)
  const seenRequest = useRef(focusRequest)
  useEffect(() => {
    const asked = focusRequest !== seenRequest.current
    seenRequest.current = focusRequest
    const position = moveFocusTo.current ?? (asked ? 0 : null)
    moveFocusTo.current = null
    if (position === null) return
    const buttons = barRef.current?.querySelectorAll<HTMLButtonElement>('.attendance-chip > button')
    if (buttons?.length) buttons[Math.min(position, buttons.length - 1)].focus()
    else onEmptied?.()
    // `chips` is a new list whenever a filter changed: that is when a removed chip's place is taken.
  }, [chips, focusRequest, onEmptied])
  if (!chips.length) return null
  const label = matchCountLabel(match)
  return (
    <div className="attendance-chips">
      <div ref={barRef} className="attendance-chip-bar" role="group" aria-label="Active attendance filters">
        <strong className="attendance-match-count" role="status" aria-live="polite">{label}</strong>
        {chips.map((chip, index) => (
          <span className="attendance-chip" key={chip.key}>
            <span>{chip.label}</span>
            <button type="button" aria-label={`Remove filter: ${chip.label}`} title="Remove this filter" onClick={(event) => {
              if (isSecondPress(event)) return
              if (event.detail) removedAt.current = event.timeStamp
              moveFocusTo.current = index
              onRemove(chip)
            }}><Icon name="x" /></button>
          </span>
        ))}
        <button className="text-button" type="button" onClick={(event) => {
          if (isSecondPress(event)) return
          moveFocusTo.current = 0
          onClear()
        }}>Clear all</button>
      </div>
      {notes.map((note) => <p key={note} className="attendance-filter-note" role="note"><Icon name="info" /><span>{note}</span></p>)}
    </div>
  )
})
