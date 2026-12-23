import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '../../types'
import { AttendanceView } from '../Attendance'

const machine = (connector_id: string, display_name: string) => ({
  connector_id, hardware_id: `hw-${connector_id}`, zone_id: display_name, zone_name: display_name, device_id: connector_id,
  display_name, state: 'ONLINE', connected: true, zkt: { serial: `SN-${connector_id}` },
}) as Device
const props = { devices: [machine('connector-lahore', 'ZONE-LAHORE-01'), machine('connector-karachi', 'ZONE-KARACHI-01')], revision: 0, realtimeState: 'live' as const, realtimeLastSyncAt: null }

let count = 0
function server() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    const body = url.pathname === '/api/v1/attendance/count' ? { count, capped: false } : { enabled: true, rows: [], next_cursor: null, people: [], devices: [] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  return () => fetchMock.mock.calls.map(([input]) => new URL(String(input), 'https://add.test')).filter((url) => url.pathname === '/api/v1/attendance')
}
const pause = (milliseconds = 350) => act(async () => { await new Promise((resolve) => window.setTimeout(resolve, milliseconds)) })
const box = (name: 'From (PKT)' | 'To (PKT)') => screen.getByLabelText(name) as HTMLInputElement
const typeDate = (name: 'From (PKT)' | 'To (PKT)', value: string) => fireEvent.change(box(name), { target: { value } })
const search = () => screen.getByRole('combobox', { name: /Search by name/ }) as HTMLInputElement
const YEAR = 'Check the date: the year needs four digits.'

beforeEach(() => { count = 0; window.history.replaceState(null, '', '/attendance') })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Attendance: the two date boxes under “Custom”', () => {
  it('waits until the year is complete, and explains a short year when the box is left', async () => {
    const lists = server()
    render(<AttendanceView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
    await pause()
    const before = lists().length

    typeDate('From (PKT)', '0002-12-01T00:00')
    await pause()
    expect(lists()).toHaveLength(before)
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.blur(box('From (PKT)'))
    expect(screen.getByRole('alert').textContent).toBe(`${YEAR} The list still shows the last range.`)
    // Typing on in the other box does not hide it.
    typeDate('To (PKT)', '2027-12-01T00:00')
    expect(screen.getByRole('alert').textContent).toContain(YEAR)
    // Only the box with the short year is marked red.
    expect([box('From (PKT)'), box('To (PKT)')].map((input) => input.getAttribute('aria-invalid'))).toEqual(['true', null])

    typeDate('From (PKT)', '2026-12-01T00:00')
    expect(screen.queryByRole('alert')).toBeNull()
    await waitFor(() => expect(lists()).toHaveLength(before + 1))
    expect(lists().at(-1)?.searchParams.get('from_time')).toBe('2026-11-30T19:00:00.000Z')
  })

  it('marks both boxes when the From time is later than the To time', async () => {
    server()
    render(<AttendanceView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
    typeDate('To (PKT)', '2020-12-01T00:00')
    expect(screen.getByRole('alert').textContent).toContain('The From time must be earlier')
    expect([box('From (PKT)'), box('To (PKT)')].map((input) => input.getAttribute('aria-invalid'))).toEqual(['true', 'true'])
  })

  it('takes no year of more than four digits, and stays open when a browser sends one', async () => {
    const lists = server()
    render(<AttendanceView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
    await pause()
    const before = lists().length
    expect([box('From (PKT)').max, box('To (PKT)').max]).toEqual(['9999-12-31T23:59', '9999-12-31T23:59'])
    typeDate('To (PKT)', '202609-12-23T15:00')
    expect(screen.getByRole('alert').textContent).toContain(YEAR)
    expect([box('From (PKT)'), box('To (PKT)')].map((input) => input.getAttribute('aria-invalid'))).toEqual([null, 'true'])
    await pause()
    expect(lists()).toHaveLength(before)
    expect(screen.getByRole('button', { name: 'Custom' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('stay open when both are emptied, and take the next date', async () => {
    const lists = server()
    render(<AttendanceView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
    typeDate('From (PKT)', '')
    typeDate('To (PKT)', '')
    await pause()
    expect([box('From (PKT)').value, box('To (PKT)').value]).toEqual(['', ''])
    expect(screen.getByRole('button', { name: 'Custom' }).getAttribute('aria-pressed')).toBe('true')
    expect(window.location.search).toBe('')
    expect(lists().at(-1)?.searchParams.has('from_time')).toBe(false)
    typeDate('From (PKT)', '2026-08-12T10:00')
    await waitFor(() => expect(lists().at(-1)?.searchParams.get('from_time')).toBe('2026-08-12T05:00:00.000Z'))
    fireEvent.click(screen.getByRole('button', { name: 'Today' }))
    expect(screen.queryByLabelText('From (PKT)')).toBeNull()
  })
})

describe('Attendance: an empty list', () => {
  it('says where to choose the machine when a part of its name was searched', async () => {
    server()
    render(<AttendanceView {...props} />)
    fireEvent.focus(search())
    fireEvent.change(search(), { target: { value: 'lahore' } })
    fireEvent.keyDown(search(), { key: 'Enter' })
    const empty = (await screen.findByText('No punches match these filters')).closest('.empty-state') as HTMLElement
    const lines = [...empty.querySelectorAll('p')].map((line) => line.textContent)
    expect(lines).toEqual(['This is a machine name. Choose the machine in “All machines” to see its punches.', 'Remove a filter to see more punches.'])
    expect(within(empty).getByRole('list', { name: 'Filters in force' })).toBeTruthy()

    fireEvent.change(search(), { target: { value: 'nobody' } })
    fireEvent.keyDown(search(), { key: 'Enter' })
    await waitFor(() => expect(screen.queryByText(/This is a machine name/)).toBeNull())
  })
})

describe('Attendance: a person and another machine', () => {
  it.each([[2, false], [0, true]])('with %i punches found, the note “Nothing can match” is shown: %s', async (found, shown) => {
    count = found
    window.history.replaceState(null, '', '/attendance?person=connector-lahore%3A259&dev=connector-karachi')
    server()
    render(<AttendanceView {...props} />)
    expect((await screen.findAllByText(found === 1 ? '1 punch' : `${found} punches`)).length).toBeGreaterThan(0)
    expect(screen.queryAllByText(/Nothing can match/).length > 0).toBe(shown)
    fireEvent.click(screen.getByText(/^Filters$/))
    expect(within(screen.getByRole('dialog', { name: 'Filter attendance' })).queryAllByText(/Nothing can match/).length > 0).toBe(shown)
  })
})
