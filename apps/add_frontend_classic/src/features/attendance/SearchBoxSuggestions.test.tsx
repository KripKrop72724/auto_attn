import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SearchBox, type MachineSuggestion } from './SearchBox'

const CUT = /There may be more\. Type more letters to find them\./
const machines = (count: number): MachineSuggestion[] => Array.from({ length: count }, (_, index) => ({
  connector_id: `m-${index}`, display_name: `ZONE-NORTH-${index}`, zone_name: `ZONE-NORTH-${index}`,
}))
const people = (count: number) => Array.from({ length: count }, (_, index) => ({
  connector_id: 'm-0', device_name: 'ZONE-NORTH-0', zone_name: index ? 'North' : 'ZONE-NORTH-0', user_id: String(100 + index), display_name: `Hamza ${index}`,
}))

function mount(known: MachineSuggestion[], answer: { people: unknown[]; devices: unknown[] } = { people: [], devices: [] }) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(answer), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<SearchBox value="" resetKey={0} machines={known} onSearch={vi.fn()} onPickPerson={vi.fn()} onPickMachine={vi.fn()} />)
  const input = screen.getByRole('combobox', { name: 'Search by name, user ID, CNIC or machine' }) as HTMLInputElement
  const type = (text: string) => { input.focus(); fireEvent.change(input, { target: { value: text } }) }
  return { input, type }
}
const list = () => screen.queryByRole('listbox')

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('the small list under the attendance search box', () => {
  it('says that there may be more only when machines were left out', () => {
    const { type } = mount(machines(7))
    type('zone')
    expect(screen.getAllByRole('option')).toHaveLength(6)
    const foot = screen.getByText(CUT)
    expect(foot.textContent).toMatch(/^There may be more\. Type more letters to find them\. Pick a person or a machine/)
    cleanup()
    mount(machines(6)).type('zone')
    expect(screen.getAllByRole('option')).toHaveLength(6)
    expect(screen.queryByText(CUT)).toBeNull()
  })

  it('says that there may be more when the server sent as many people as it ever sends', async () => {
    mount([], { people: people(8), devices: [] }).type('hamza')
    await screen.findByRole('option', { name: /Hamza 7/ })
    expect(screen.getByText(CUT)).toBeTruthy()
    cleanup()
    mount([], { people: people(2), devices: [] }).type('hamza')
    await screen.findByRole('option', { name: /Hamza 1/ })
    expect(screen.queryByText(CUT)).toBeNull()
  })

  it('says that there may be more when the server found machines by a name only it knows', async () => {
    const named = Array.from({ length: 6 }, (_, index) => ({ connector_id: `m-${index}`, display_name: `ZONE-NORTH-${index}`, zone_name: null }))
    mount(machines(9), { people: [], devices: named }).type('building')
    expect(await screen.findAllByRole('option')).toHaveLength(6)
    expect(screen.getByText(CUT)).toBeTruthy()
    cleanup()
    mount(machines(9), { people: [], devices: named.slice(0, 5) }).type('building')
    expect(await screen.findAllByRole('option')).toHaveLength(5)
    expect(screen.queryByText(CUT)).toBeNull()
  })

  it('names a zone only when it is not the name of the machine', async () => {
    mount([...machines(1), { connector_id: 'other', display_name: 'ZONE-EAST-01', zone_name: 'North' }], { people: people(2), devices: [] }).type('north')
    expect(screen.getByRole('option', { name: /ZONE-NORTH-0/ }).textContent).toBe('ZONE-NORTH-0Machine')
    expect(screen.getByRole('option', { name: /ZONE-EAST-01/ }).textContent).toBe('ZONE-EAST-01Machine · North')
    expect((await screen.findByRole('option', { name: /Hamza 0/ })).textContent).toBe('Hamza 0user 100 · ZONE-NORTH-0')
    expect(screen.getByRole('option', { name: /Hamza 1/ }).textContent).toBe('Hamza 1user 101 · ZONE-NORTH-0 · North')
  })

  it('opens again with a click into the box after Enter and after Escape', () => {
    const { input, type } = mount(machines(2))
    type('zone')
    for (const key of ['Enter', 'Escape']) {
      fireEvent.keyDown(input, { key })
      expect(list()).toBeNull()
      fireEvent.click(input)
      expect(list()).toBeTruthy()
    }
  })

  it('stays closed when somebody comes back from another program, and opens with a click', () => {
    const { input, type } = mount(machines(2))
    type('zone')
    fireEvent.keyDown(input, { key: 'Enter' })
    // The whole window is left: the box loses the focus but stays the active element of the page.
    fireEvent.blur(input)
    expect(document.activeElement).toBe(input)
    fireEvent.focus(input)
    expect(list()).toBeNull()
    fireEvent.click(input)
    expect(list()).toBeTruthy()

    // An open list is open again after coming back, as before.
    fireEvent.blur(input)
    expect(list()).toBeNull()
    fireEvent.focus(input)
    expect(list()).toBeTruthy()
  })

  it('opens as before when the box is entered again from another place on the page', () => {
    const { input, type } = mount(machines(2))
    type('zone')
    fireEvent.keyDown(input, { key: 'Enter' })
    // Away to another program and back first: that must not be remembered for the next visit.
    fireEvent.blur(input)
    fireEvent.focus(input)
    expect(list()).toBeNull()
    const other = document.body.appendChild(document.createElement('button'))
    act(() => other.focus())
    act(() => input.focus())
    expect(list()).toBeTruthy()
    other.remove()
  })
})
