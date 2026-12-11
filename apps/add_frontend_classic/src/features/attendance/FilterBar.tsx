import { memo, useEffect, useId, useRef, useState } from 'react'
import { AnchoredLayer } from '../../AnchoredLayer'
import { pktTodayBounds } from '../../App'
import { Icon } from '../../Icon'
import { humanizeStatus } from '../../status'
import type { Device } from '../../types'
import { notifyStatusLabels } from '../CheckinNotification'
import { holdGroupWords, type HoldGroup } from '../holdReasons'
import { DeviceMultiSelect } from './DeviceMultiSelect'
import {
  CLOCK_OPTIONS, DELIVERY_GROUP_OPTIONS, HOLD_GROUP_KEYS, IDENTITY_OPTIONS, MANUAL_OPTIONS, NOTIFY_OPTIONS,
  PUNCH_OPTIONS, RANGE_OPTIONS, customRangeError, filterNotes, holdChoiceLabel, panelFilterCount, searchText, sourceLabels,
  toggled, withCustomTimes, withHold, withHoldReview, withPerson, withRange, withSearch, type AttendanceFilters,
} from './filters'
import { SEARCH_DEBOUNCE_MS, SearchBox, type MachineSuggestion } from './SearchBox'

export type FilterUpdate = (current: AttendanceFilters) => AttendanceFilters

/**
 * The typed From and To of a custom range. Half-typed or backwards times stay
 * here and are never applied, so the list keeps showing the last good range.
 */
function CustomRange({ from, to, onCommit }: { from: string; to: string; onCommit: (from: string, to: string) => void }) {
  const [draft, setDraft] = useState({ from, to })
  const committed = useRef({ from, to })
  const timer = useRef<number | null>(null)
  const cancel = () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }
  // The range changed elsewhere (a chip removed, Back pressed): show what is in force.
  useEffect(() => {
    if (from === committed.current.from && to === committed.current.to) return
    cancel()
    committed.current = { from, to }
    setDraft({ from, to })
  }, [from, to])
  useEffect(() => cancel, [])
  const error = customRangeError(draft.from, draft.to)
  const change = (next: { from: string; to: string }) => {
    setDraft(next)
    cancel()
    if (customRangeError(next.from, next.to)) return
    timer.current = window.setTimeout(() => {
      committed.current = next
      onCommit(next.from, next.to)
    }, SEARCH_DEBOUNCE_MS)
  }
  return (
    <div className="attendance-custom-range">
      <label>From (PKT)<input type="datetime-local" value={draft.from} aria-invalid={error ? true : undefined} onChange={(event) => change({ ...draft, from: event.target.value })} /></label>
      <label>To (PKT)<input type="datetime-local" value={draft.to} aria-invalid={error ? true : undefined} onChange={(event) => change({ ...draft, to: event.target.value })} /></label>
      {error && <p className="field-error" role="alert">{error} The list still shows the last range.</p>}
    </div>
  )
}

function Choices<T extends string>({ legend, hint, compact, options, chosen, onToggle }: {
  legend: string
  hint?: string
  /** A short group: it shares its row with the next one. */
  compact?: boolean
  options: Array<{ value: T; label: string; hint?: string }>
  chosen: readonly string[]
  onToggle: (value: T, on: boolean) => void
}) {
  return (
    <fieldset className={`attendance-status-filter ${compact ? 'is-compact' : ''}`}>
      <legend>{legend}</legend>
      <div>{options.map((option) => (
        <label key={option.value} title={option.hint}>
          <input type="checkbox" checked={chosen.includes(option.value)} onChange={(event) => onToggle(option.value, event.target.checked)} />{option.label}
        </label>
      ))}</div>
      {hint && <small>{hint}</small>}
    </fieldset>
  )
}

/** Everything that is not on the bar itself: status, identity, why held, and the rest. */
function FilterPanel({ id, filters, statusOptions, onChange, onClear, onClose }: {
  id: string
  filters: AttendanceFilters
  statusOptions: readonly string[]
  onChange: (update: FilterUpdate) => void
  onClear: () => void
  onClose: () => void
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  // "CNIC not linked" is an identity choice here, not a delivery code.
  const codes = [...new Set([...statusOptions, ...filters.ords_statuses])].filter((status) => status !== 'CNIC_NOT_LINKED')
  const [technicalOpen, setTechnicalOpen] = useState(filters.ords_statuses.length > 0)
  const holdValues = [...new Set([...HOLD_GROUP_KEYS, ...filters.hold])]
  const notes = filterNotes(filters)
  // Keyboard users land inside the panel; Escape brings them back to the button.
  useEffect(() => { panelRef.current?.focus() }, [])
  const list = <K extends 'delivery_groups' | 'ords_statuses' | 'identity' | 'punch' | 'sources' | 'clock' | 'notify_statuses'>(key: K) =>
    (value: AttendanceFilters[K][number], on: boolean) => onChange((current) => ({ ...current, [key]: toggled(current[key] as string[], value, on) }))
  return (
    <div ref={panelRef} id={id} className="attendance-popover attendance-filter-panel" role="dialog" aria-label="Filter attendance" tabIndex={-1}>
      <header><h3>Filter attendance</h3><button className="icon-button" type="button" aria-label="Close attendance filters" onClick={onClose}><Icon name="x" /></button></header>
      <div className="attendance-filter-groups">
        {notes.map((note) => <p key={note} className="attendance-filter-note" role="note"><Icon name="info" /><span>{note}</span></p>)}
        <fieldset className="attendance-status-filter">
          <legend>Status</legend>
          <div>{DELIVERY_GROUP_OPTIONS.map((option) => (
            <label key={option.value} title={option.hint}>
              <input type="checkbox" checked={filters.delivery_groups.includes(option.value)} onChange={(event) => list('delivery_groups')(option.value, event.target.checked)} />{option.label}
            </label>
          ))}</div>
          <details className="attendance-technical" open={technicalOpen} onToggle={(event) => setTechnicalOpen(event.currentTarget.open)}>
            <summary>Technical status{filters.ords_statuses.length > 0 ? ` (${filters.ords_statuses.length})` : ''}</summary>
            <div>{codes.map((status) => (
              <label key={status}>
                <input type="checkbox" checked={filters.ords_statuses.includes(status)} onChange={(event) => list('ords_statuses')(status, event.target.checked)} />{humanizeStatus(status)}
              </label>
            ))}</div>
            {!codes.length && <small>Status choices will appear after attendance loads.</small>}
          </details>
        </fieldset>
        <Choices legend="Identity" hint="A punch is shown when it fits any ticked choice." options={IDENTITY_OPTIONS} chosen={filters.identity} onToggle={list('identity')} />
        <fieldset className="attendance-status-filter">
          <legend>Why held</legend>
          <div>
            {holdValues.map((value) => (
              <label key={value} title={HOLD_GROUP_KEYS.includes(value) ? holdGroupWords(value.toUpperCase() as HoldGroup).summary : undefined}>
                <input type="checkbox" checked={filters.hold.includes(value)} onChange={(event) => onChange((current) => withHold(current, value, event.target.checked))} />{holdChoiceLabel(value)}
              </label>
            ))}
            <label title="ADD started sending these punches after an approval, then stopped.">
              <input type="checkbox" checked={filters.hold_review} onChange={(event) => onChange((current) => withHoldReview(current, event.target.checked))} />Stopped after approval
            </label>
          </div>
          <small>Punches the automatic release looked at and left held. “Stopped after approval” is a list of its own.</small>
        </fieldset>
        <Choices legend="Capture source" options={Object.entries(sourceLabels).map(([value, label]) => ({ value, label }))} chosen={filters.sources} onToggle={list('sources')} />
        <Choices compact legend="Punch type" hint="Hikvision machines do not say check in or check out: choosing one hides their punches." options={PUNCH_OPTIONS} chosen={filters.punch} onToggle={list('punch')} />
        <Choices compact legend="Clock" options={CLOCK_OPTIONS} chosen={filters.clock} onToggle={list('clock')} />
        <Choices compact legend="Phone notification" options={NOTIFY_OPTIONS.map((value) => ({ value, label: notifyStatusLabels[value] }))} chosen={filters.notify_statuses} onToggle={list('notify_statuses')} />
        <fieldset className="attendance-status-filter is-compact">
          <legend>Manual sends</legend>
          <div>{MANUAL_OPTIONS.filter((option) => option.value).map((option) => (
            <label key={option.value}>
              {/* One or the other: ticking one unticks the other, unticking it shows both again. */}
              <input type="checkbox" checked={filters.manual === option.value} onChange={(event) => onChange((current) => ({ ...current, manual: event.target.checked ? option.value : '' }))} />{option.label}
            </label>
          ))}</div>
          <small>Punches an administrator sent to Oracle by hand.</small>
        </fieldset>
      </div>
      <footer><button className="button secondary" type="button" onClick={onClear}><Icon name="x" /> Clear all</button><button className="button primary" type="button" onClick={onClose}>Done</button></footer>
    </div>
  )
}

/**
 * The filter bar: search, machines, date range and the "Filters" panel. Every
 * change applies at once (typed text after a short pause). It is memoised and
 * given stable callbacks, so live punches arriving below never re-render it.
 */
export const FilterBar = memo(function FilterBar({ filters, devices, machines, statusOptions, resetKey, onChange, onClear }: {
  filters: AttendanceFilters
  devices: readonly Device[]
  machines: readonly MachineSuggestion[]
  statusOptions: readonly string[]
  resetKey: number
  onChange: (update: FilterUpdate) => void
  onClear: () => void
}) {
  const [panelOpen, setPanelOpen] = useState(false)
  const filtersButton = useRef<HTMLButtonElement>(null)
  const panelId = useId()
  const inPanel = panelFilterCount(filters)
  const closePanel = (returnFocus: boolean) => {
    setPanelOpen(false)
    if (returnFocus) filtersButton.current?.focus()
  }
  return (
    <div className="attendance-filter-bar">
      <SearchBox
        value={searchText(filters)}
        resetKey={resetKey}
        machines={machines}
        onSearch={(text) => onChange((current) => withSearch(current, text))}
        onPickPerson={(person, add) => onChange((current) => withPerson(current, person, add))}
        onPickMachine={(connectorId) => onChange((current) => ({
          ...current, q: '', cnic: '', division: '', device_ids: toggled(current.device_ids, connectorId, true),
        }))}
      />
      <DeviceMultiSelect devices={devices} value={{ device_ids: filters.device_ids, division: filters.division }} onChange={(next) => onChange((current) => ({ ...current, ...next }))} />
      <div className="segmented-control attendance-range" role="group" aria-label="Attendance range">
        {RANGE_OPTIONS.map((option) => (
          <button key={option.value} type="button" className={filters.range === option.value ? 'active' : ''} aria-pressed={filters.range === option.value} title={option.hint} onClick={() => onChange((current) => withRange(current, option.value, pktTodayBounds()))}>{option.label}</button>
        ))}
      </div>
      <button ref={filtersButton} className="button secondary attendance-filters-trigger" type="button" aria-haspopup="dialog" aria-expanded={panelOpen} aria-controls={panelOpen ? panelId : undefined} onClick={() => setPanelOpen((value) => !value)}>
        <Icon name="list" /> Filters {inPanel > 0 && <span className="attendance-filter-count">{inPanel}</span>}
      </button>
      {filters.range === 'custom' && <CustomRange from={filters.from_time} to={filters.to_time} onCommit={(from, to) => onChange((current) => withCustomTimes(current, from, to))} />}
      {panelOpen && (
        <AnchoredLayer anchorRef={filtersButton} className="attendance-popover-layer" mobileSheet preferredWidth={680} onDismiss={(reason) => closePanel(reason === 'escape')}>
          <FilterPanel id={panelId} filters={filters} statusOptions={statusOptions} onChange={onChange} onClear={() => { onClear(); closePanel(true) }} onClose={() => closePanel(true)} />
        </AnchoredLayer>
      )}
    </div>
  )
})
