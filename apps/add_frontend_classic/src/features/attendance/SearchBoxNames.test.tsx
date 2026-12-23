import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PersonPick } from './filters'
import { SearchBox, type MachineSuggestion } from './SearchBox'

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const machines: MachineSuggestion[] = [
  { connector_id: 'connector-west', display_name: 'ZONE-LAHORE-01', zone_name: 'Lahore' },
  { connector_id: 'connector-west-dup', display_name: 'ZONE-LAHORE-01-DUP', zone_name: 'Lahore' },
]
const hamza = { connector_id: 'connector-west', device_name: 'ZONE-LAHORE-01', zone_name: 'Lahore', user_id: '259', display_name: 'Hamza Qadir', cnic: '35202-1234567-1' }

function mount(answer: (q: string) => Response = () => response({ people: [], devices: [] }), value = '') {
  const asked: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const q = JSON.parse(String(init?.body)).q as string
    asked.push(q)
    return answer(q)
  }))
  const onSearch = vi.fn<(text: string) => void>()
  const onPickPerson = vi.fn<(person: PersonPick, add: boolean) => void>()
  const onPickMachine = vi.fn<(connectorId: string) => void>()
  render(<SearchBox value={value} resetKey={0} machines={machines} onSearch={onSearch} onPickPerson={onPickPerson} onPickMachine={onPickMachine} />)
  const input = screen.getByRole('combobox', { name: /Search by name/ }) as HTMLInputElement
  const type = (text: string) => { fireEvent.focus(input); fireEvent.change(input, { target: { value: text } }) }
  return { asked, input, type, onSearch, onPickPerson, onPickMachine }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Attendance search box: machine names', () => {
  it('chooses the machine when its whole name is typed and Enter is pressed', () => {
    const { input, type, onSearch, onPickMachine } = mount()
    type('zone lahore 01')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPickMachine).toHaveBeenCalledWith('connector-west')
    expect(onSearch).not.toHaveBeenCalled()
    expect(input.value).toBe('')
    type('ZONE-LAHORE-01-DUP')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPickMachine).toHaveBeenLastCalledWith('connector-west-dup')
  })

  it('still searches any other text, and a highlighted person still wins', async () => {
    const { input, type, onSearch, onPickMachine, onPickPerson } = mount((q) => response({ people: q === 'zone-lahore-01' ? [hamza] : [], devices: [] }))
    type('hamza qadir')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSearch).toHaveBeenLastCalledWith('hamza qadir')
    type('zone-lahore')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSearch).toHaveBeenLastCalledWith('zone-lahore')
    type('zone-lahore-01')
    await screen.findByRole('option', { name: /Hamza Qadir/ })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onPickPerson).toHaveBeenCalledTimes(1)
    expect(onPickMachine).not.toHaveBeenCalled()
  })
})

describe('Attendance search box: a look-up that failed', () => {
  it('is not called “nobody matches”, also when machines are offered', async () => {
    const { type } = mount(() => response({ detail: 'ADD is restarting.' }, 503))
    type('nobody here')
    expect(await screen.findByText('ADD could not look up people just now.')).toBeTruthy()
    expect(screen.queryByText('No person or machine matches.')).toBeNull()
    expect(screen.getByText(/Press Enter to search punches for “nobody here”/)).toBeTruthy()
    type('lahore')
    expect(await screen.findByText('ADD could not look up people just now.')).toBeTruthy()
    expect(screen.getAllByRole('option')).toHaveLength(2)
  })

  it('leaves the words for an empty answer as they were', async () => {
    const { type } = mount()
    type('nobody here')
    expect(await screen.findByText('No person or machine matches.')).toBeTruthy()
    expect(screen.queryByText('ADD could not look up people just now.')).toBeNull()
  })
})

describe('Attendance search box: a pasted CNIC', () => {
  it('reads long dashes, and asks for the person with the short ones', async () => {
    const { asked, type, input } = mount()
    type('35202–1234567–1')
    expect(document.getElementById(input.getAttribute('aria-describedby') || '')?.textContent).toBe('Searching by CNIC 35202-1234567-1.')
    await waitFor(() => expect(asked).toEqual(['35202-1234567-1']))
  })

  it('says so when the number has too many digits, also after the search', () => {
    const { type, input } = mount()
    type('35202-1234567-12')
    const hint = () => document.getElementById(input.getAttribute('aria-describedby') || '')?.textContent
    expect(hint()).toBe('This CNIC has 14 digits. It must have exactly 13.')
    cleanup()
    const applied = mount(undefined, '35202-1234567-12')
    expect(document.getElementById(applied.input.getAttribute('aria-describedby') || '')?.textContent).toBe('This CNIC has 14 digits. It must have exactly 13.')
  })
})
