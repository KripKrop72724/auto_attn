import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SearchBox } from './SearchBox'

const mount = (value: string) => {
  render(<SearchBox value={value} resetKey={0} machines={[]} onSearch={vi.fn()} onPickPerson={vi.fn()} onPickMachine={vi.fn()} />)
  const input = screen.getByRole('combobox', { name: /Search by name/ }) as HTMLInputElement
  fireEvent.focus(input)
  return input
}

describe('the hint under the attendance search box', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ people: [], devices: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  })
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('goes away once the search is in force, and comes back for other text', () => {
    const input = mount('a')
    expect(screen.queryByText(/press Enter to search/)).toBeNull()
    fireEvent.change(input, { target: { value: 'b' } })
    expect(screen.getByText('Type one more letter, or press Enter to search.')).toBeTruthy()
  })

  it('says that the list already shows the punches for the typed word', () => {
    const input = mount('352021')
    expect(screen.queryByText(/Keep typing/)).toBeNull()
    expect(screen.getByText('The list shows the punches for “352021”.')).toBeTruthy()
    fireEvent.change(input, { target: { value: '3520212' } })
    expect(screen.getByText('Press Enter to search punches for “3520212”.')).toBeTruthy()
  })

  it('keeps saying that a number is too long, also while its search is in force', () => {
    mount('35202123456712')
    expect(screen.getAllByText('This CNIC has 14 digits. It must have exactly 13.').length).toBeGreaterThan(0)
  })
})
