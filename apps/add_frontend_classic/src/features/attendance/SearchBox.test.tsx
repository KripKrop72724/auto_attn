import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PersonPick } from './filters'
import { SEARCH_DEBOUNCE_MS, SUGGEST_DEBOUNCE_MS, SearchBox, type MachineSuggestion } from './SearchBox'

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const pause = (milliseconds: number) => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, milliseconds)) })

const hamza = { connector_id: 'connector-west', device_name: 'ZONE-LAHORE-01', zone_name: 'Lahore', user_id: '259', display_name: 'Hamza Qadir', cnic: '35202-1234567-1' }
const namesake = { connector_id: 'connector-east', device_name: 'ZONE-LAHORE-02', zone_name: 'Lahore', user_id: '77', display_name: 'Hamza Qadri', cnic: null }
const machines: MachineSuggestion[] = [
  { connector_id: 'connector-west', display_name: 'ZONE-LAHORE-01', zone_name: 'Lahore' },
  { connector_id: 'connector-ham', display_name: 'HAMZA-TOWER-01', zone_name: 'Karachi' },
]

type Asked = { q: string; signal: AbortSignal | null | undefined }

/** A suggestion server: answers by typed text, and remembers what it was asked. */
function suggestServer(answers: Record<string, unknown | Promise<Response>> = {}) {
  const asked: Asked[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe('/api/v1/attendance/suggest')
    expect(init?.method).toBe('POST')
    const q = JSON.parse(String(init?.body)).q as string
    asked.push({ q, signal: init?.signal })
    const answer = answers[q] ?? { people: [], devices: [] }
    return answer instanceof Promise ? answer : response(answer)
  })
  vi.stubGlobal('fetch', fetchMock)
  return { asked, fetchMock }
}

function mount(overrides: Partial<Parameters<typeof SearchBox>[0]> = {}) {
  const onSearch = vi.fn<(text: string) => void>()
  const onPickPerson = vi.fn<(person: PersonPick, add: boolean) => void>()
  const onPickMachine = vi.fn<(connectorId: string) => void>()
  const props = { value: '', resetKey: 0, machines, onSearch, onPickPerson, onPickMachine, ...overrides }
  const view = render(<SearchBox {...props} />)
  const input = screen.getByRole('combobox', { name: /Search by name/ }) as HTMLInputElement
  const type = (text: string) => { fireEvent.focus(input); fireEvent.change(input, { target: { value: text } }) }
  return { input, type, onSearch, onPickPerson, onPickMachine, props, view }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Attendance search box', () => {
  it('suggests people and machines for the typed text, with the CNIC in full', async () => {
    const { asked } = suggestServer({ hamza: { people: [hamza, namesake], devices: [] } })
    const { input, type } = mount()
    expect(input.getAttribute('aria-expanded')).toBe('false')
    type('hamza')
    // A machine the browser already knows is offered at once, before the server answers.
    expect(screen.getByRole('option', { name: /HAMZA-TOWER-01/ })).toBeTruthy()
    const person = await screen.findByRole('option', { name: /Hamza Qadir/ })
    expect(person.textContent).toContain('user 259 · ZONE-LAHORE-01 · Lahore')
    expect(person.textContent).toContain('35202-1234567-1')
    expect(screen.getAllByRole('option')).toHaveLength(3)
    expect(input.getAttribute('aria-expanded')).toBe('true')
    expect(input.getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id)
    expect(asked.map((item) => item.q)).toEqual(['hamza'])
  })

  it('moves through the suggestions with the arrow keys and picks with Enter', async () => {
    suggestServer({ hamza: { people: [hamza, namesake], devices: [] } })
    const { input, type, onPickPerson, onSearch } = mount()
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadir/ })
    expect(input.hasAttribute('aria-activedescendant')).toBe(false)

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    const options = screen.getAllByRole('option')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id)
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id)
    // The keys wrap round at both ends.
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(input.getAttribute('aria-activedescendant')).toBe(options[2].id)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id)

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPickPerson).toHaveBeenCalledWith({ connector_id: 'connector-west', user_id: '259', name: 'Hamza Qadir', device_name: 'ZONE-LAHORE-01' }, false)
    // The pick replaces the typed text: the box empties and the text is never searched.
    expect(input.value).toBe('')
    expect(screen.queryByRole('listbox')).toBeNull()
    await pause(SEARCH_DEBOUNCE_MS + 80)
    expect(onSearch).not.toHaveBeenCalled()
  })

  it('picks with a click, adds a person with Shift, and adds a machine to the machines', async () => {
    suggestServer({ hamza: { people: [hamza], devices: [{ connector_id: 'connector-ham', display_name: 'HAMZA-TOWER-01', zone_name: 'Karachi' }] } })
    const { type, onPickPerson, onPickMachine } = mount()
    type('hamza')
    fireEvent.click(await screen.findByRole('option', { name: /Hamza Qadir/ }), { shiftKey: true })
    expect(onPickPerson).toHaveBeenCalledWith(expect.objectContaining({ user_id: '259' }), true)

    type('hamza')
    // The server's machine and the one known here are the same machine: listed once.
    expect(await screen.findAllByRole('option', { name: /HAMZA-TOWER-01/ })).toHaveLength(1)
    fireEvent.click(screen.getByRole('option', { name: /HAMZA-TOWER-01/ }))
    expect(onPickMachine).toHaveBeenCalledWith('connector-ham')
  })

  it('searches the typed text after a short pause, and at once on Enter', async () => {
    suggestServer()
    const { input, type, onSearch } = mount()
    type('ha')
    type('hamza')
    expect(onSearch).not.toHaveBeenCalled()
    await waitFor(() => expect(onSearch).toHaveBeenCalledTimes(1))
    expect(onSearch).toHaveBeenLastCalledWith('hamza')

    type('hamza qadir')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSearch).toHaveBeenLastCalledWith('hamza qadir')
    expect(screen.queryByRole('listbox')).toBeNull()
    await pause(SEARCH_DEBOUNCE_MS + 80)
    // Enter already searched: the pause does not search the same text again.
    expect(onSearch).toHaveBeenCalledTimes(2)
  })

  it('holds back a CNIC still being typed, then searches the complete one', async () => {
    suggestServer()
    const { input, type, onSearch } = mount()
    type('35202-12345')
    expect(screen.getAllByText(/A CNIC has 13 digits/).length).toBeGreaterThan(0)
    await pause(SEARCH_DEBOUNCE_MS + 80)
    // Nothing is searched while the number is incomplete (an earlier search is dropped).
    expect(onSearch.mock.calls.every(([text]) => text === '')).toBe(true)

    type('35202-1234567-1')
    expect(screen.getAllByText('Searching by CNIC 35202-1234567-1.').length).toBeGreaterThan(0)
    await waitFor(() => expect(onSearch).toHaveBeenLastCalledWith('35202-1234567-1'))

    // Enter searches an incomplete number as it is: it may be a long user ID.
    type('352021')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSearch).toHaveBeenLastCalledWith('352021')
  })

  it('clears the search at once when the box is emptied', async () => {
    suggestServer()
    const { input, type, onSearch } = mount({ value: 'hamza' })
    expect(input.value).toBe('hamza')
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(onSearch).toHaveBeenLastCalledWith('')
    expect(input.value).toBe('')
    type('r')
    expect(screen.getByText(/Type one more letter/)).toBeTruthy()
  })

  it('cancels the request of an older text and never shows its late answer', async () => {
    let releaseOld: ((value: Response) => void) | null = null
    const { asked } = suggestServer({
      ham: new Promise<Response>((resolve) => { releaseOld = resolve }),
      hamza: { people: [hamza], devices: [] },
    })
    const { type } = mount({ machines: [] })
    type('ham')
    await waitFor(() => expect(asked).toHaveLength(1))
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadir/ })
    expect(asked[0].signal?.aborted).toBe(true)
    expect(asked[1].signal?.aborted).toBe(false)

    await act(async () => { releaseOld!(response({ people: [namesake], devices: [] })) })
    await pause(30)
    expect(screen.queryByRole('option', { name: /Hamza Qadri/ })).toBeNull()
    expect(screen.getByRole('option', { name: /Hamza Qadir/ })).toBeTruthy()
  })

  it('never offers a person of an earlier text under text they do not match', async () => {
    suggestServer({
      hamza: { people: [hamza], devices: [] },
      // Its answer is slow: it has not come by the end of this test.
      bilal: new Promise<Response>(() => undefined),
    })
    const { input, type, onPickPerson, onSearch } = mount()
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadir/ })

    // Other text. Hamza does not match "bilal": he is not offered while its own answer is awaited.
    type('bilal')
    expect(screen.queryByRole('option', { name: /Hamza Qadir/ })).toBeNull()
    await pause(SUGGEST_DEBOUNCE_MS + 120)
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByRole('status').textContent).toBe('Looking…')
    // So the arrow keys and Enter cannot pick him for text he does not match: Enter searches the text.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPickPerson).not.toHaveBeenCalled()
    expect(onSearch).toHaveBeenLastCalledWith('bilal')
  })

  it('keeps the people who still fit while a name is typed on, and drops them when the box is emptied', async () => {
    let answerLonger: (value: Response) => void = () => undefined
    suggestServer({
      hamza: { people: [hamza, namesake], devices: [] },
      'hamza qadir': new Promise<Response>((resolve) => { answerLonger = resolve }),
    })
    const { type } = mount()
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadri/ })

    // One more word: "Hamza Qadir" still fits and stays (no empty flash); "Hamza Qadri" no longer does.
    type('hamza qadir')
    expect(screen.getByRole('option', { name: /Hamza Qadir/ })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /Hamza Qadri/ })).toBeNull()
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true')
    await pause(SUGGEST_DEBOUNCE_MS + 60)
    await act(async () => { answerLonger(response({ people: [hamza], devices: [] })) })
    await waitFor(() => expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('false'))

    // The user ID and (from four digits) the CNIC fit as well as the name.
    type('259')
    expect(screen.getByRole('option', { name: /Hamza Qadir/ })).toBeTruthy()
    type('1234567')
    expect(screen.getByRole('option', { name: /Hamza Qadir/ })).toBeTruthy()
    // Emptied and typed anew: nobody from before is listed under text they do not match.
    type('')
    type('zo')
    expect(screen.queryByRole('option', { name: /Hamza/ })).toBeNull()
  })

  it('drops the highlight when the options change, even to as many others', async () => {
    suggestServer({
      hamza: { people: [hamza], devices: [] },
      hamz: { people: [namesake], devices: [] },
    })
    const { input, type, onPickPerson } = mount({ machines: [] })
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadir/ })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(input.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: /Hamza Qadir/ }).id)

    // One option before, one option after, but another person: Enter must not pick him unseen.
    type('hamz')
    await screen.findByRole('option', { name: /Hamza Qadri/ })
    expect(screen.queryByRole('option', { name: /Hamza Qadir/ })).toBeNull()
    expect(input.hasAttribute('aria-activedescendant')).toBe(false)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPickPerson).not.toHaveBeenCalled()
  })

  it('keeps the highlighted option in sight as the arrow keys move down a long list', async () => {
    const scrolled = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrolled })
    suggestServer({ hamza: { people: [hamza, namesake], devices: [] } })
    const { input, type } = mount()
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadri/ })
    expect(scrolled).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(scrolled).toHaveBeenCalledTimes(2)
    expect(scrolled).toHaveBeenLastCalledWith({ block: 'nearest' })
    expect(scrolled.mock.contexts.at(-1)).toBe(screen.getByRole('option', { name: /Hamza Qadri/ }))
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('asks for each text once and does not ask while the person is still typing', async () => {
    const { asked } = suggestServer({ hamza: { people: [hamza], devices: [] }, hamz: { people: [namesake], devices: [] } })
    const { type } = mount({ machines: [] })
    // Fast typing: only the text the person stopped on is asked for.
    type('ha')
    type('ham')
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadir/ })
    expect(asked.map((item) => item.q)).toEqual(['hamza'])

    type('hamz')
    await screen.findByRole('option', { name: /Hamza Qadri/ })
    type('hamza')
    // The answer for "hamza" is remembered: it shows at once, with no new request.
    expect(screen.getByRole('option', { name: /Hamza Qadir/ })).toBeTruthy()
    await pause(250)
    expect(asked.map((item) => item.q)).toEqual(['hamza', 'hamz'])
  })

  it('closes with Escape or a click outside, keeps the text, and opens again on typing', async () => {
    suggestServer({ hamza: { people: [hamza], devices: [] } })
    const { input, type } = mount()
    type('hamza')
    await screen.findByRole('option', { name: /Hamza Qadir/ })
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(input.value).toBe('hamza')
    expect(input.getAttribute('aria-expanded')).toBe('false')

    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('listbox')).toBeTruthy()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('listbox')).toBeNull()
    type('hamza ')
    expect(screen.getByRole('listbox')).toBeTruthy()
  })

  it('still offers machines, and says so plainly, when the server has no suggestions', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ detail: 'Not Found' }, 404)))
    const { type } = mount()
    type('zone-lahore')
    expect(await screen.findByRole('option', { name: /ZONE-LAHORE-01/ })).toBeTruthy()
    type('zzzz')
    expect(await screen.findByText('ADD could not look up people just now.')).toBeTruthy()
    expect(screen.getByText(/Enter to search punches for “zzzz”/)).toBeTruthy()
  })

  it('focuses the box when "/" is pressed outside a field', () => {
    suggestServer()
    const { input } = mount()
    const other = document.createElement('input')
    document.body.appendChild(other)
    fireEvent.keyDown(other, { key: '/' })
    expect(document.activeElement).not.toBe(input)
    fireEvent.keyDown(document.body, { key: '/' })
    expect(document.activeElement).toBe(input)
    other.remove()
  })

  it('shows the search in force, follows a change made elsewhere, and empties on a reset', async () => {
    suggestServer()
    const { input, type, props, view, onSearch } = mount({ value: 'hamza' })
    expect(input.value).toBe('hamza')
    // A chip was removed, or Back was pressed.
    view.rerender(<SearchBox {...props} value="" />)
    expect(input.value).toBe('')

    // Text that was typed but never searched goes too when every filter is cleared.
    type('3520212')
    await pause(SEARCH_DEBOUNCE_MS + 80)
    view.rerender(<SearchBox {...props} value="" resetKey={1} />)
    expect(input.value).toBe('')
    await pause(SEARCH_DEBOUNCE_MS + 80)
    expect(onSearch.mock.calls.every(([text]) => text === '')).toBe(true)
  })
})
