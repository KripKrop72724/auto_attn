import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { dateTime, type useToast } from '../App'
import type { AlertQueueResponse } from '../types'
import { AlertsView } from './Monitoring'

type Row = AlertQueueResponse['rows'][number]
const row = (id: number, overrides: Partial<Row> = {}): Row => ({
  id, code: 'ESP_OFFLINE', severity: 'HIGH', state: 'OPEN', message: `Alert ${id}`, details: {},
  first_seen_at: '2026-12-01T08:00:00Z', last_seen_at: '2026-12-01T09:00:00Z',
  acknowledged_at: null, acknowledged_by: null, resolved_at: null, resolution: null,
  device: { connector_id: `connector-${id}`, display_name: `TEST-ZONE-${id}`, zone_id: 'TEST-ZONE', hardware_id: `aa:bb:cc:dd:ee:${id}` },
  ...overrides,
})
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const gate = () => {
  let open = () => {}
  const wait = new Promise<void>((resolve) => { open = resolve })
  return { wait, open }
}

let lists: Record<string, Row[]> = {}
let totals = { needs_action: 1102, acknowledged: 692, resolved: 39522, all: 41316 }
let nextCursor: string | null = null
let listGate: Promise<void> | null = null
let listStatus = 200
let moreStatus = 200
let saveGate: Promise<void> | null = null
let saveStatus = 200
const requests = (match: RegExp) => vi.mocked(fetch).mock.calls.map(([input]) => String(input)).filter((url) => match.test(url))
const lists_ = () => requests(/\/api\/v1\/alerts\?/)
const saves = () => requests(/\/acknowledge$/)

beforeEach(() => {
  lists = { NEEDS_ACTION: [row(1), row(2), row(3)], ACKNOWLEDGED: [], RESOLVED: [row(90, { state: 'RESOLVED', resolved_at: '2026-12-02T09:00:00Z' })], ALL: [] }
  totals = { needs_action: 1102, acknowledged: 692, resolved: 39522, all: 41316 }
  nextCursor = null
  listGate = null
  listStatus = 200
  moreStatus = 200
  saveGate = null
  saveStatus = 200
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname === '/api/v1/attendance-quarantine') return json({ totals: { all: 0, open: 0 }, filtered_total: 0, rows: [], next_cursor: null })
    const saving = /^\/api\/v1\/alerts\/(\d+)\/acknowledge$/.exec(url.pathname)
    if (saving) {
      const id = Number(saving[1])
      if (saveGate) await saveGate
      if (saveStatus !== 200) return json({ detail: 'Not saved.' }, saveStatus)
      const saved = lists.NEEDS_ACTION.find((item) => item.id === id) as Row
      lists.NEEDS_ACTION = lists.NEEDS_ACTION.filter((item) => item.id !== id)
      const { device: _device, ...answer } = saved
      return json({ ...answer, acknowledged_at: '2026-12-02T09:00:00Z', acknowledged_by: 'operator' })
    }
    const answer = lists[url.searchParams.get('queue') || 'ALL']
    if (listGate) await listGate
    if (url.searchParams.has('cursor')) return moreStatus === 200 ? json({ rows: [row(8)], next_cursor: null, totals: {}, queue_totals: totals }) : json({ detail: 'Down.' }, moreStatus)
    if (listStatus !== 200) return json({ detail: 'Down.' }, listStatus)
    return json({ rows: answer, next_cursor: nextCursor, totals: {}, queue_totals: totals })
  }))
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const toast = () => ({ notice: vi.fn(), error: vi.fn() }) as unknown as ReturnType<typeof useToast>
const view = (notices: ReturnType<typeof useToast>, revision = 0) => <AlertsView devices={[]} toast={notices} revision={revision} />
const card = (id: number) => screen.getByRole('article', { name: `Alert ${id}` })
const order = () => screen.getAllByRole('article').map((item) => within(item).getByRole('heading').textContent)
const save = (id: number) => within(card(id)).getByRole('button', { name: /Acknowledg/ }) as HTMLButtonElement
const tab = (name: RegExp) => within(screen.getByRole('group', { name: 'Alert queue' })).getByRole('button', { name })
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })

describe('numbers on the Alerts tabs', () => {
  it('shows a dash until the numbers are known, then commas, and dashes again for another severity', async () => {
    let held = gate()
    listGate = held.wait
    render(view(toast()))
    expect(tab(/^Needs action/).textContent).toBe('Needs action —')
    expect(tab(/^All/).textContent).toBe('All —')
    held.open()
    await waitFor(() => expect(tab(/^Resolved/).textContent).toBe('Resolved 39,522'))
    expect(tab(/^All/).textContent).toBe('All 41,316')
    held = gate()
    listGate = held.wait
    fireEvent.change(screen.getByLabelText('Severity'), { target: { value: 'CRITICAL' } })
    expect(tab(/^Needs action/).textContent).toBe('Needs action —')
    held.open()
    await waitFor(() => expect(tab(/^Needs action/).textContent).toBe('Needs action 1,102'))
    // Another tab has the same four numbers: they stay.
    fireEvent.click(tab(/^Resolved/))
    expect(tab(/^Needs action/).textContent).toBe('Needs action 1,102')
  })

  it('never shows 0 when the list could not be loaded', async () => {
    listStatus = 503
    render(view(toast()))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(tab(/^Needs action/).textContent).toBe('Needs action —')
  })
})

describe('places of the alert cards', () => {
  it('keeps the cards in place during a live refresh; Refresh takes the order of the server', async () => {
    const notices = toast()
    const { rerender } = render(view(notices))
    await screen.findByText('Alert 1')
    lists.NEEDS_ACTION = [row(4), row(3), row(1), row(2)]
    rerender(view(notices, 1))
    await screen.findByText('Alert 4')
    expect(order()).toEqual(['Alert 4', 'Alert 1', 'Alert 2', 'Alert 3'])
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(order()).toEqual(['Alert 4', 'Alert 3', 'Alert 1', 'Alert 2']))
  })
})

describe('Acknowledge on the Alerts page', () => {
  it('marks only the pressed card, and the card leaves before the list is read again', async () => {
    const saving = gate()
    saveGate = saving.wait
    const notices = toast()
    render(view(notices))
    await screen.findByText('Alert 1')
    fireEvent.click(save(1))
    await waitFor(() => expect(save(1).textContent).toContain('Acknowledging…'))
    expect(save(1).disabled).toBe(true)
    expect(save(2).disabled).toBe(false)
    expect((within(card(2)).getByRole('button', { name: /Resolve/ }) as HTMLButtonElement).disabled).toBe(false)
    const reading = gate()
    listGate = reading.wait
    saving.open()
    await waitFor(() => expect(screen.queryByText('Alert 1')).toBeNull())
    expect(notices.notice).toHaveBeenCalledWith('TEST-ZONE-1: alert acknowledged. It stays active until its condition clears.')
    expect(order()).toEqual(['Alert 2', 'Alert 3'])
    reading.open()
    await settle()
    expect(order()).toEqual(['Alert 2', 'Alert 3'])
  })

  it('keeps the card and its button when the answer is a refusal', async () => {
    saveStatus = 503
    const notices = toast()
    render(view(notices))
    await screen.findByText('Alert 1')
    fireEvent.click(save(1))
    await waitFor(() => expect(notices.error).toHaveBeenCalled())
    expect(save(1).disabled).toBe(false)
    expect(save(1).textContent).toContain('Acknowledge')
    expect(save(1).textContent).not.toContain('Acknowledging')
  })

  it('ignores a second press for one second after a card has left', async () => {
    render(view(toast()))
    await screen.findByText('Alert 1')
    fireEvent.click(save(1))
    await waitFor(() => expect(screen.queryByText('Alert 1')).toBeNull())
    fireEvent.click(save(2))
    expect(save(2).disabled).toBe(false)
    expect(save(2).className).toContain('is-held')
    expect(saves()).toHaveLength(1)
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_100)) })
    expect(save(2).className).not.toContain('is-held')
    fireEvent.click(save(2))
    await waitFor(() => expect(saves()).toHaveLength(2))
  })

  it('does not bring the card back with a refresh that began before the answer', async () => {
    const notices = toast()
    const { rerender } = render(view(notices))
    await screen.findByText('Alert 1')
    const reading = gate()
    listGate = reading.wait
    const before = lists_().length
    rerender(view(notices, 1))
    await waitFor(() => expect(lists_()).toHaveLength(before + 1))
    fireEvent.click(save(1))
    await waitFor(() => expect(screen.queryByText('Alert 1')).toBeNull())
    reading.open()
    await waitFor(() => expect(lists_()).toHaveLength(before + 2))
    await settle()
    expect(screen.queryByText('Alert 1')).toBeNull()
  })

  it('does not bring the card back when Refresh was pressed before the answer', async () => {
    const saving = gate()
    saveGate = saving.wait
    render(view(toast()))
    await screen.findByText('Alert 1')
    fireEvent.click(save(1))
    const refreshing = gate()
    listGate = refreshing.wait
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await settle()
    saving.open()
    await waitFor(() => expect(screen.queryByText('Alert 1')).toBeNull())
    // The answer of Refresh still holds the old card; the reading after it takes longer.
    const again = gate()
    listGate = again.wait
    const before = lists_().length
    refreshing.open()
    await waitFor(() => expect(lists_()).toHaveLength(before + 1))
    await settle()
    expect(order()).toEqual(['Alert 2', 'Alert 3'])
    again.open()
    await settle()
    expect(order()).toEqual(['Alert 2', 'Alert 3'])
  })

  it('loads the tab that is open now when the answer comes after a tab change', async () => {
    const saving = gate()
    saveGate = saving.wait
    render(view(toast()))
    await screen.findByText('Alert 1')
    fireEvent.click(save(1))
    const reading = gate()
    listGate = reading.wait
    fireEvent.click(tab(/^Resolved/))
    expect(screen.getByText('Loading alerts…')).toBeTruthy()
    saving.open()
    await settle()
    reading.open()
    expect(await screen.findByText('Alert 90')).toBeTruthy()
    await settle()
    expect(screen.queryByText('Loading alerts…')).toBeNull()
    expect(lists_().at(-1)).toContain('queue=RESOLVED')
  })
})

describe('a list that could not be loaded', () => {
  it('says beside the button that more alerts could not be loaded', async () => {
    nextCursor = 'next'
    moreStatus = 503
    const notices = toast()
    render(view(notices))
    fireEvent.click(await screen.findByRole('button', { name: 'Load more alerts' }))
    await waitFor(() => expect(notices.error).toHaveBeenCalledWith('More alerts could not be loaded. Try again.'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(order()).toEqual(['Alert 1', 'Alert 2', 'Alert 3'])
    expect((await screen.findByRole('button', { name: 'Load more alerts' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says how old the list is after two failed refreshes in a row', async () => {
    const notices = toast()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { rerender } = render(view(notices))
    await screen.findByText('Alert 1')
    const read = dateTime(new Date().toISOString()).slice(0, 11)
    const refresh = async (revision: number) => {
      const before = lists_().length
      rerender(view(notices, revision))
      await act(async () => { await vi.advanceTimersByTimeAsync(5_100) })
      expect(lists_()).toHaveLength(before + 1)
    }
    listStatus = 503
    await refresh(1)
    expect(screen.queryByRole('alert')).toBeNull()
    await refresh(2)
    const box = screen.getByRole('alert')
    expect(box.textContent).toContain(`The list could not be updated. Showing alerts from ${read}`)
    expect(order()).toEqual(['Alert 1', 'Alert 2', 'Alert 3'])
    listStatus = 200
    await refresh(3)
    expect(screen.queryByRole('alert')).toBeNull()
    listStatus = 503
    await refresh(4)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps the box about the old list when more alerts are loaded', async () => {
    nextCursor = 'next'
    const notices = toast()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { rerender } = render(view(notices))
    await screen.findByText('Alert 1')
    listStatus = 503
    for (const revision of [1, 2]) {
      rerender(view(notices, revision))
      await act(async () => { await vi.advanceTimersByTimeAsync(5_100) })
    }
    expect(screen.getByRole('alert').textContent).toContain('The list could not be updated.')
    moreStatus = 503
    fireEvent.click(screen.getByRole('button', { name: 'Load more alerts' }))
    await waitFor(() => expect(notices.error).toHaveBeenCalledWith('More alerts could not be loaded. Try again.'))
    expect(screen.getByRole('alert').textContent).toContain('The list could not be updated.')
    moreStatus = 200
    fireEvent.click(await screen.findByRole('button', { name: 'Load more alerts' }))
    await screen.findByText('Alert 8')
    expect(screen.getByRole('alert').textContent).toContain('The list could not be updated.')
    listStatus = 200
    fireEvent.click(screen.getByRole('button', { name: 'Retry queue' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})
