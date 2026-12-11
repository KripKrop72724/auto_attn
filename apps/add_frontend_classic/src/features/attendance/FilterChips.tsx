import { memo } from 'react'
import { Icon } from '../../Icon'
import type { FilterChip } from './filters'

/** How many punches match, when the server has said. */
export type MatchCount = { status: 'off' | 'loading' | 'ready' | 'unavailable'; count: number | null; capped: boolean }
export const noCount: MatchCount = { status: 'off', count: null, capped: false }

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
 */
export const FilterChips = memo(function FilterChips({ chips, notes, match, onRemove, onClear }: {
  chips: FilterChip[]
  notes: string[]
  match: MatchCount
  onRemove: (chip: FilterChip) => void
  onClear: () => void
}) {
  if (!chips.length) return null
  const count = matchCountLabel(match)
  return (
    <div className="attendance-chips">
      <div className="attendance-chip-bar" role="group" aria-label="Active attendance filters">
        <strong className="attendance-match-count" role="status" aria-live="polite">{count}</strong>
        {chips.map((chip) => (
          <span className="attendance-chip" key={chip.key}>
            <span>{chip.label}</span>
            <button type="button" aria-label={`Remove filter: ${chip.label}`} title="Remove this filter" onClick={() => onRemove(chip)}><Icon name="x" /></button>
          </span>
        ))}
        <button className="text-button" type="button" onClick={onClear}>Clear all</button>
      </div>
      {notes.map((note) => <p key={note} className="attendance-filter-note" role="note"><Icon name="info" /><span>{note}</span></p>)}
    </div>
  )
})
