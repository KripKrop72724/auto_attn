import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { api } from '../../api'
import { AnchoredLayer } from '../../AnchoredLayer'
import { Icon } from '../../Icon'
import { cnicTooLong, formatCnic } from '../../lib/cnic'
import { bare, deviceNameMatches } from '../../lib/deviceSearch'
import { zoneBeside } from '../../lib/zoneText'
import { searchIntent, type PersonPick } from './filters'

export interface PersonSuggestion {
  connector_id: string
  device_name: string
  zone_name?: string | null
  user_id: string
  display_name: string | null
  /** The person's CNIC, formatted in full. */
  cnic?: string | null
}
export interface MachineSuggestion {
  connector_id: string
  display_name: string
  zone_name?: string | null
  friendly_name?: string | null
}
type Suggestions = { people: PersonSuggestion[]; devices: MachineSuggestion[] }
type Option =
  | { kind: 'person'; key: string; person: PersonSuggestion }
  | { kind: 'machine'; key: string; machine: MachineSuggestion }

/** Typed text is searched this long after the last keystroke. */
export const SEARCH_DEBOUNCE_MS = 250
/** Suggestions are asked for sooner: they are a small lookup, and the person is waiting for them. */
export const SUGGEST_DEBOUNCE_MS = 150
const MAX_PEOPLE = 8
const MAX_MACHINES = 6
const CACHE_LIMIT = 60

const normalized = (text: string) => text.trim().replace(/\s+/g, ' ')
/** The text the page reports back once a search is in force (see `searchText`). */
const appliedForm = (text: string) => {
  const intent = searchIntent(text)
  if (intent.kind === 'empty') return ''
  return intent.kind === 'cnic' ? formatCnic(intent.cnic) : intent.text
}
const isPerson = (value: unknown): value is PersonSuggestion => {
  const item = value as PersonSuggestion | null
  return Boolean(item && typeof item.connector_id === 'string' && item.connector_id && typeof item.user_id === 'string' && item.user_id)
}
/** Whether every typed word is in the person's name or user ID, or (four digits and more) in their CNIC. */
const personFits = (person: PersonSuggestion, words: readonly string[]) => {
  const text = `${person.display_name || ''} ${person.user_id}`.toLowerCase()
  const cnic = (person.cnic || '').replace(/\D/g, '')
  return words.every((word) => text.includes(word) || (/^\d{4,}$/.test(word) && cnic.includes(word)))
}
const isMachine = (value: unknown): value is MachineSuggestion => {
  const item = value as MachineSuggestion | null
  return Boolean(item && typeof item.connector_id === 'string' && item.connector_id && typeof item.display_name === 'string')
}

/**
 * Suggestions for the typed text. Each text is asked once (answers are kept),
 * a newer text cancels the request of an older one, and machines the browser
 * already knows are offered at once while the server looks for people.
 */
function useSuggestions(text: string, wanted: boolean, machines: readonly MachineSuggestion[]) {
  const cache = useRef(new Map<string, Suggestions>())
  const [answer, setAnswer] = useState<{ key: string; data: Suggestions; failed?: boolean } | null>(null)
  const [loading, setLoading] = useState(false)
  const key = normalized(text).toLowerCase()
  const usable = wanted && key.length >= 2 && key.length <= 100

  useEffect(() => {
    if (!usable) { setLoading(false); return }
    const cached = cache.current.get(key)
    if (cached) { setAnswer({ key, data: cached }); setLoading(false); return }
    const controller = new AbortController()
    setLoading(true)
    const timer = window.setTimeout(() => {
      // A POST, so a typed CNIC never lands in an access log.
      api<Partial<Suggestions>>('/api/v1/attendance/suggest', {
        method: 'POST', body: JSON.stringify({ q: appliedForm(text) }), signal: controller.signal,
      }).then((value) => {
        if (controller.signal.aborted) return
        const data: Suggestions = {
          people: Array.isArray(value?.people) ? value.people.filter(isPerson).slice(0, MAX_PEOPLE) : [],
          devices: Array.isArray(value?.devices) ? value.devices.filter(isMachine).slice(0, MAX_MACHINES) : [],
        }
        if (cache.current.size >= CACHE_LIMIT) cache.current.delete(cache.current.keys().next().value as string)
        cache.current.set(key, data)
        setAnswer({ key, data })
        setLoading(false)
      }).catch(() => {
        // An older server has no suggestions: the machines known here still show.
        if (controller.signal.aborted) return
        setAnswer({ key, data: { people: [], devices: [] }, failed: true })
        setLoading(false)
      })
    }, SUGGEST_DEBOUNCE_MS)
    return () => { window.clearTimeout(timer); controller.abort() }
    // `text` only differs from `key` by case and spacing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, usable])

  return useMemo(() => {
    if (!usable) return { options: [] as Option[], loading: false, failed: false, more: false }
    const words = key.split(' ')
    const local = machines.filter((machine) => {
      const haystack = `${machine.display_name} ${machine.zone_name || ''}`.toLowerCase()
      // "bwp02" is a machine too. Only with a digit: the name of a person has none.
      return words.every((word) => haystack.includes(word)) || (/\d/.test(key) && deviceNameMatches(machine, key))
    })
    // The options always belong to the text in the box. Until this text's own
    // answer arrives, people of the last answer stay only when they fit the new
    // text too (a name being typed on), so the list neither flashes empty nor
    // offers somebody the typed text does not match.
    const own = answer?.key === key ? answer.data : null
    const people = own ? own.people : (answer?.data.people || []).filter((person) => personFits(person, words))
    const seen = new Set<string>()
    const found = [...(own ? own.devices : []), ...local].filter((machine) => {
      if (seen.has(machine.connector_id)) return false
      seen.add(machine.connector_id)
      return true
    })
    const devices = found.slice(0, MAX_MACHINES)
    const options: Option[] = [
      ...people.map((person) => ({ kind: 'person' as const, key: `p:${person.connector_id}:${person.user_id}`, person })),
      ...devices.map((machine) => ({ kind: 'machine' as const, key: `m:${machine.connector_id}`, machine })),
    ]
    // The list is cut: the foot says so. The server sends no more than MAX_PEOPLE people, and no more than MAX_MACHINES
    // machines: it also knows them by other names, so its full answer can be cut although nothing more is known here.
    const serverCut = own !== null && own.devices.length >= MAX_MACHINES && own.devices.some((machine) => !local.some((known) => known.connector_id === machine.connector_id))
    return { options, loading, failed: Boolean(own && answer?.failed), more: people.length >= MAX_PEOPLE || found.length > MAX_MACHINES || serverCut }
  }, [answer, key, loading, machines, usable])
}

/**
 * The one search box of the Attendance list. Its text lives here, so typing
 * re-renders this box and not the list. Typing searches after a short pause;
 * Enter searches at once. Picking a suggested person makes them the exact
 * person filter; picking a machine adds it to the machines.
 */
export function SearchBox({ value, resetKey, machines, onSearch, onPickPerson, onPickMachine }: {
  /** The search in force, as text (the page's `searchText`). */
  value: string
  /** Changes when the page cleared every filter: the box empties even if its text was never searched. */
  resetKey: number
  /** Machines the browser already knows, offered without waiting for the server. */
  machines: readonly MachineSuggestion[]
  /** Search this text ('' clears the search). */
  onSearch: (text: string) => void
  onPickPerson: (person: PersonPick, add: boolean) => void
  onPickMachine: (connectorId: string) => void
}) {
  const [text, setText] = useState(value)
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [active, setActive] = useState(-1)
  const fieldRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  // The whole window was left with the cursor in this box: coming back is not a new start.
  const windowLeft = useRef(false)
  const timer = useRef<number | null>(null)
  // What this box last asked the page to search, in the form the page reports it back.
  const sent = useRef(value)
  const baseId = useId()
  const listId = `${baseId}-suggestions`
  const hintId = `${baseId}-hint`
  const intent = searchIntent(text)
  const open = focused && !dismissed && normalized(text).length >= 2
  const { options, loading, failed, more } = useSuggestions(text, open, machines)

  const cancelPending = () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }
  const search = (next: string) => {
    cancelPending()
    sent.current = appliedForm(next)
    onSearch(next)
  }

  // A search changed elsewhere (a chip removed, Back pressed): show what is in force.
  useEffect(() => {
    if (value === sent.current) return
    cancelPending()
    sent.current = value
    setText(value)
  }, [value])
  const firstReset = useRef(resetKey)
  useEffect(() => {
    if (resetKey === firstReset.current) return
    firstReset.current = resetKey
    cancelPending()
    sent.current = ''
    setText('')
  }, [resetKey])
  useEffect(() => cancelPending, [])
  // The highlight belongs to one option: when the options change, even to as many others, it is dropped.
  const optionKeys = options.map((option) => option.key).join('|')
  useEffect(() => { setActive(-1) }, [optionKeys, text])

  // "/" jumps to the search box from anywhere on the page, as in most lists.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return
      if (document.querySelector('[aria-modal="true"]')) return
      event.preventDefault()
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const change = (next: string) => {
    setText(next)
    setDismissed(false)
    cancelPending()
    const kind = searchIntent(next).kind
    if (kind === 'empty') { search(''); return }
    // One letter, or a number that may be a CNIC still being typed, is not
    // searched while typing: an earlier search is dropped, so a chip never
    // shows text the box no longer holds.
    const live = kind === 'text' || kind === 'cnic' ? next : ''
    timer.current = window.setTimeout(() => search(live), SEARCH_DEBOUNCE_MS)
  }

  const pick = (option: Option, add: boolean) => {
    cancelPending()
    sent.current = ''
    setText('')
    setDismissed(true)
    if (option.kind === 'person') {
      const { connector_id, user_id, display_name, device_name } = option.person
      onPickPerson({ connector_id, user_id, name: display_name || undefined, device_name: device_name || undefined }, add)
    } else onPickMachine(option.machine.connector_id)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!open) { setDismissed(false); return }
      if (!options.length) return
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActive((current) => current < 0 ? (step > 0 ? 0 : options.length - 1) : (current + step + options.length) % options.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      // The whole name of a machine: its punches are wanted. The text search never looks at machine names.
      const typed = bare(text)
      const named = typed ? machines.find((machine) => bare(machine.display_name) === typed) : undefined
      if (open && active >= 0 && options[active]) pick(options[active], event.shiftKey)
      else if (named) pick({ kind: 'machine', key: `m:${named.connector_id}`, machine: named }, false)
      else { search(text); setDismissed(true) }
    } else if (event.key === 'Tab') setDismissed(true)
  }

  // Once this search is in force, do not ask for it again.
  const applied = Boolean(value) && appliedForm(text) === value
  // A number with too many digits is searched as text by itself, so its line stays when the search is in force.
  const tooLong = intent.kind === 'text' && /^[\d\s-]+$/.test(intent.text) ? cnicTooLong(intent.text.replace(/\D/g, '')) : ''
  const hint = intent.kind === 'cnic'
    ? `Searching by CNIC ${formatCnic(intent.cnic)}.`
    : tooLong || (applied ? ''
      : intent.kind === 'number'
        ? 'A CNIC has 13 digits. Keep typing, or press Enter to search for this number as it is.'
        : intent.kind === 'short' ? 'Type one more letter, or press Enter to search.' : '')
  const firstMachine = options.findIndex((option) => option.kind === 'machine')
  const optionId = (index: number) => `${baseId}-option-${index}`
  // The list scrolls inside its box: the highlighted option is kept in sight, so Enter never picks one that cannot be seen.
  useEffect(() => {
    if (active >= 0) document.getElementById(`${baseId}-option-${active}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [active, baseId])

  return (
    <div className="attendance-search">
      <div ref={fieldRef} className="search-field attendance-search-field">
        <Icon name="search" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          inputMode="search"
          enterKeyHint="search"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={100}
          aria-label="Search by name, user ID, CNIC or machine"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
          aria-describedby={hint ? hintId : undefined}
          placeholder="Name, ID, CNIC, machine"
          value={text}
          onChange={(event) => change(event.target.value)}
          onKeyDown={onKeyDown}
          onFocus={() => { setFocused(true); if (!windowLeft.current) setDismissed(false); windowLeft.current = false }}
          onClick={() => setDismissed(false)}
          onBlur={(event) => { setFocused(false); windowLeft.current = document.activeElement === event.currentTarget }}
        />
        {text
          ? <button className="attendance-search-clear" type="button" aria-label="Clear search" onMouseDown={(event) => event.preventDefault()} onClick={() => { change(''); inputRef.current?.focus() }}><Icon name="x" /></button>
          : <kbd className="attendance-search-key" aria-hidden="true">/</kbd>}
      </div>
      <p id={hintId} className="attendance-search-hint" aria-live="polite">{hint}</p>
      {open && (
        <AnchoredLayer anchorRef={fieldRef} className="attendance-suggest-layer" matchAnchor preferredWidth={420} onDismiss={() => setDismissed(true)}>
          {/* The mouse must not take focus from the input: the keyboard keeps working after a click. */}
          <div className="attendance-suggest" onMouseDown={(event) => event.preventDefault()}>
            {hint && <p className="attendance-suggest-hint" aria-hidden="true">{hint}</p>}
            <div id={listId} role="listbox" aria-label="People and machines" aria-busy={loading}>
              {options.map((option, index) => (
                <div key={option.key} role="presentation">
                  {index === 0 && option.kind === 'person' && <div className="attendance-suggest-heading" role="presentation">People</div>}
                  {index === firstMachine && <div className="attendance-suggest-heading" role="presentation">Machines</div>}
                  <div
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === active}
                    className={`attendance-suggest-option ${index === active ? 'is-active' : ''}`}
                    onMouseMove={() => { if (active !== index) setActive(index) }}
                    onClick={(event) => pick(option, event.shiftKey || event.metaKey || event.ctrlKey)}
                  >
                    <Icon name={option.kind === 'person' ? 'users' : 'server'} />
                    {option.kind === 'person'
                      ? <span><strong>{option.person.display_name || `User ${option.person.user_id}`}</strong><small>user {option.person.user_id} · {option.person.device_name}{zoneBeside(option.person.device_name, option.person.zone_name) && ` · ${option.person.zone_name}`}</small></span>
                      : <span><strong>{option.machine.display_name}</strong><small>Machine{zoneBeside(option.machine.display_name, option.machine.zone_name) && ` · ${option.machine.zone_name}`}</small></span>}
                    {option.kind === 'person' && option.person.cnic && <small className="attendance-suggest-cnic">{formatCnic(option.person.cnic)}</small>}
                  </div>
                </div>
              ))}
            </div>
            {(failed || !options.length) && <p className="attendance-suggest-empty" role="status">{loading ? 'Looking…' : failed ? 'ADD could not look up people just now.' : 'No person or machine matches.'}</p>}
            <p className="attendance-suggest-foot">
              {more && 'There may be more. Type more letters to find them. '}
              {applied
                ? <>{options.length > 0 ? 'Pick a person or a machine. ' : ''}The list shows the punches for “{normalized(text)}”.</>
                : <>{options.length > 0 ? 'Pick a person or a machine, or press' : 'Press'} Enter to search punches for “{normalized(text)}”.</>}
              {/* A keyboard hint: hidden on a touch screen, which has no Shift key. */}
              {options.some((option) => option.kind === 'person') && <span className="attendance-suggest-shift"> Hold Shift to add a person to the ones already chosen.</span>}
            </p>
          </div>
        </AnchoredLayer>
      )}
    </div>
  )
}
