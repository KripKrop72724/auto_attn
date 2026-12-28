import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device } from '../types'
import { CnicChangeProgress, CnicChangesSection, useCnicChanges } from './CnicChange'
import { shownStatus } from './cnicChangeText'

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const none = { decide: false, pause: false, resume: false, retry: false }
const job = (overrides: Record<string, unknown> = {}) => ({
  job_id: 'job-1', connector_id: 'connector-one', device_name: 'LF-ZONE-SWAT-01', terminal_serial: 'PGB1261300035',
  user: { user_key: 'user-1', user_id: '1', display_name: 'Person 1' },
  old_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1',
  source: 'OPERATOR_EDIT', status: 'COMPLETED', status_text: 'Done', detail_text: '', decision: 'UPDATE', decided_by: null, decided_at: null, from_date: null,
  counts: { total: 2, updated: 2, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 }, progress_percent: 100,
  oracle: { new_cnic_in_hr: true, old_cnic_in_hr: false, old_employee_days: 0 }, waiting: null,
  created_at: '2026-12-04T05:00:00Z', created_by: 'Operator', started_at: null, finished_at: '2026-12-04T05:02:00Z', updated_at: '2026-12-04T05:02:00Z',
  can: none, ...overrides,
})
const many = (count: number, first = 1) => Array.from({ length: count }, (_, index) => {
  const number = first + index
  return job({ job_id: `job-${number}`, user: { user_key: `user-${number}`, user_id: String(number), display_name: `Person ${number}` } })
})
const waiting = (id: string, connectorId: string) => job({
  job_id: id, connector_id: connectorId, source: 'TERMINAL', status: 'AWAITING_DECISION', status_text: 'Waiting for your decision',
  decision: 'PENDING', finished_at: null, counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 },
  progress_percent: 0, can: { ...none, decide: true },
})

type Answer = Response | Promise<Response> | undefined
/** Answers the lists by limit and cursor, as the dashboard does. `special` answers first. */
function serve({ all = [], awaiting = [], here = [], details = {}, special }: {
  all?: unknown[]
  /** Changes that wait, on every machine. */
  awaiting?: unknown[]
  /** Those of them on the open machine. */
  here?: unknown[]
  details?: Record<string, unknown>
  special?: (url: URL) => Answer
}) {
  const state = { all }
  const reads: URL[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'https://add.test')
    reads.push(url)
    const own = special?.(url)
    if (own) return own
    if (url.pathname.endsWith('/summary')) return response({ oracle_ready: true, counts: { total: 0, active: 0, awaiting: awaiting.length, attention: 0 } })
    if (url.pathname === '/api/v2/cnic-changes') {
      const which = url.searchParams.get('state')
      if (which === 'awaiting') return response({ rows: url.searchParams.has('connector_id') ? here : awaiting, next_cursor: null })
      if (which !== 'all') return response({ rows: [], next_cursor: null })
      const start = Number(url.searchParams.get('cursor') || 0)
      const end = start + Number(url.searchParams.get('limit'))
      return response({ rows: state.all.slice(start, end), next_cursor: end < state.all.length ? String(end) : null })
    }
    return response(details[url.pathname.split('/').pop() || ''] || {})
  }))
  /** The section's own reads of the list, as "limit/cursor". The cards look at the newest 5 only. */
  const listReads = () => reads.filter((url) => url.searchParams.get('state') === 'all' && url.searchParams.get('limit') !== '5')
    .map((url) => `${url.searchParams.get('limit')}/${url.searchParams.get('cursor') || ''}`)
  return { state, reads, listReads }
}

function Section({ devices, onSelectDevice, cards = false }: { devices?: Device[]; onSelectDevice?: (id: string) => void; cards?: boolean }) {
  const changes = useCnicChanges('connector-one', 0)
  const toast = useToast()
  return <>
    {cards && <CnicChangeProgress changes={changes} onOpenJob={() => {}} onOpenList={() => {}} onPastCnics={() => {}} />}
    <CnicChangesSection connectorId="connector-one" devices={devices} onSelectDevice={onSelectDevice} changes={changes} focus={null} onPastCnics={() => {}} toast={toast} />
  </>
}

const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const held = () => {
  let answer: (value: Response) => void = () => {}
  const promise = new Promise<Response>((resolve) => { answer = resolve })
  return { promise, answer: (value: Response) => act(async () => { answer(value) }) }
}
const busy = () => response({ detail: 'down' }, 503)

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('CNIC changes: reading the list', () => {
  it('keeps more than 100 loaded changes after a refresh', async () => {
    const { listReads } = serve({ all: many(130) })
    render(<Section />)
    for (let shown = 20; shown < 130; shown += 20) {
      await screen.findByText(`${shown} shown, newest first`)
      // By its words: looking for a role among so many rows is slow.
      fireEvent.click(screen.getByText('Load older changes'))
    }
    await screen.findByText('130 shown, newest first')
    const before = listReads().length
    fireEvent.click(screen.getByText('Refresh'))
    await waitFor(() => expect(listReads().slice(before)).toEqual(['100/', '30/100']))
    expect(await screen.findByText('130 shown, newest first')).toBeTruthy()
    expect(document.querySelectorAll('.cnic-change-row')).toHaveLength(130)
  })

  it('brings the older changes when a refresh comes in between', async () => {
    const older = held()
    const { listReads } = serve({ all: many(25), special: (url) => (url.searchParams.get('cursor') === '20' && url.searchParams.get('limit') === '20' ? older.promise : undefined) })
    render(<Section />)
    await screen.findByText('20 shown, newest first')
    press('Load older changes')
    press('Refresh')
    expect(await screen.findByText('25 shown, newest first')).toBeTruthy()
    expect(listReads()).toContain('40/')
    // The late answer changes nothing.
    await older.answer(response({ rows: many(5, 21), next_cursor: null }))
    expect(screen.getByText('25 shown, newest first')).toBeTruthy()
  })

  it('says beside the button that older changes could not be loaded, and takes it away when they come', async () => {
    let down = true
    const { listReads } = serve({ all: many(25), special: (url) => (down && url.searchParams.has('cursor') ? busy() : undefined) })
    render(<Section />)
    await screen.findByText('20 shown, newest first')
    press('Load older changes')
    const alert = await screen.findByRole('alert')
    expect(alert.closest('.load-more')).toBeTruthy()
    expect(screen.queryByText(/Showing the last loaded list/)).toBeNull()
    // Pressing again and again does not make a later refresh longer than one more page.
    press('Load older changes')
    await waitFor(() => expect(listReads().filter((read) => read === '20/20')).toHaveLength(2))
    await screen.findByRole('alert')
    down = false
    press('Load older changes')
    expect(await screen.findByText('25 shown, newest first')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('brings the chosen filter into view on a phone', async () => {
    // A row of 300 px; "Not finished" stands from 320 to 410, outside of it.
    const boxes = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const [left, right] = this.classList.contains('segmented-control') ? [0, 300] : this.textContent === 'Not finished' ? [320, 410] : [10, 60]
      return { left, right, width: right - left, top: 0, bottom: 40, height: 40, x: left, y: 0, toJSON: () => ({}) }
    })
    try {
      serve({ all: many(1) })
      render(<Section />)
      await screen.findByText('1 shown, newest first')
      const strip = screen.getByRole('group', { name: 'Show changes' })
      expect(strip.scrollLeft).toBe(0)
      press('Not finished')
      expect(strip.scrollLeft).toBe(215)
      await screen.findByText('Nothing here')
    } finally {
      boxes.mockRestore()
    }
  })

  it('shows that Refresh works until the list itself was read again', async () => {
    const list = held()
    let hold = false
    const { state } = serve({ all: many(1), special: (url) => (hold && url.searchParams.get('state') === 'all' && url.searchParams.get('limit') === '20' ? list.promise : undefined) })
    render(<Section />)
    await screen.findByText('1 shown, newest first')
    const button = screen.getByRole('button', { name: 'Refresh' })
    expect(button.getAttribute('aria-busy')).toBeNull()
    hold = true
    state.all = many(2)
    press('Refresh')
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(button.textContent?.trim()).toBe('Refresh')
    expect(screen.getByText('Refreshing…')).toBeTruthy()
    await list.answer(response({ rows: many(2), next_cursor: null }))
    expect(await screen.findByText('2 shown, newest first')).toBeTruthy()
    expect(button.getAttribute('aria-busy')).toBeNull()
  })

  it('ends the sign of Refresh also when the list could not be read', async () => {
    let down = false
    serve({ all: many(1), special: (url) => (down && url.searchParams.get('limit') === '20' ? busy() : undefined) })
    render(<Section />)
    await screen.findByText('1 shown, newest first')
    down = true
    press('Refresh')
    expect((await screen.findByRole('alert')).textContent).toContain('Showing the last loaded list.')
    expect(screen.queryByText('Refreshing…')).toBeNull()
    expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBeNull()
  })
})

describe('CNIC changes: the punches that need a look', () => {
  const odd = job({ status: 'COMPLETED_WITH_ATTENTION', counts: { total: 3, updated: 1, already: 0, not_sent_yet: 0, attention: 2, remaining: 0 } })
  const punch = (text: string) => ({ event_time: '2026-03-03T04:14:05Z', punch: '0', state: 'NEEDS_REVIEW', code: 'OTHER_CNIC', text })

  it('says how to load them again when the first reading failed', async () => {
    let down = true
    serve({ all: [odd], details: { 'job-1': { job: odd, items: [punch('First reason.')], next_cursor: null } }, special: (url) => (down && url.pathname.endsWith('/job-1') ? busy() : undefined) })
    render(<Section />)
    const head = await screen.findByRole('button', { name: /Person 1/ })
    fireEvent.click(head)
    expect((await screen.findByRole('alert')).textContent).toBe('The punches that need a look could not be loaded. Close this change and open it again.')
    down = false
    fireEvent.click(head)
    fireEvent.click(head)
    // The old message does not stay while they are read again.
    expect(screen.queryByRole('alert')).toBeNull()
    expect(await screen.findByText('First reason.')).toBeTruthy()
  })

  it('says beside "Show more punches" that more could not be loaded', async () => {
    let down = true
    serve({
      all: [odd],
      details: { 'job-1': { job: odd, items: [punch('First reason.')], next_cursor: 7 } },
      special: (url) => (!url.searchParams.has('cursor') || !url.pathname.endsWith('/job-1') ? undefined
        : down ? busy() : response({ job: odd, items: [punch('Second reason.')], next_cursor: null })),
    })
    render(<Section />)
    fireEvent.click(await screen.findByRole('button', { name: /Person 1/ }))
    await screen.findByText('First reason.')
    press('Show more punches')
    const alert = await screen.findByRole('alert')
    expect(alert.nextElementSibling).toBe(screen.getByRole('button', { name: 'Show more punches' }))
    expect(alert.textContent).not.toContain('Close this change')
    down = false
    press('Show more punches')
    expect(await screen.findByText('Second reason.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('CNIC changes: a decision that cannot be made yet', () => {
  it('is called "On hold" on the card and in the list; the button keeps its name', async () => {
    const blocked = { ...waiting('job-1', 'connector-one'), detail_text: 'This CNIC is also on another person on this machine. Fix that on the machine first.', can: none }
    serve({ all: [blocked], awaiting: [blocked], here: [blocked] })
    render(<Section cards />)
    const card = await screen.findByRole('article', { name: 'Person 1' })
    expect(card.querySelector('.cnic-change-status strong')?.textContent).toBe('On hold')
    expect(within(card).getByRole('button', { name: 'Review and decide' })).toBeTruthy()
    expect(await screen.findByLabelText('Status: On hold')).toBeTruthy()
    expect(screen.queryByText('Waiting for your decision')).toBeNull()
  })

  it('keeps the usual words when the dashboard allows the decision or does not say', () => {
    expect(shownStatus({ status: 'AWAITING_DECISION', waiting: null, can: { decide: false } })).toBe('ON_HOLD')
    expect(shownStatus({ status: 'AWAITING_DECISION', waiting: null, can: { decide: true } })).toBe('AWAITING_DECISION')
    expect(shownStatus({ status: 'AWAITING_DECISION', waiting: null })).toBe('AWAITING_DECISION')
  })
})

describe('CNIC changes waiting on other machines', () => {
  const machine = (id: string, name: string, backupFor?: string) => ({
    connector_id: id, zone_id: name, display_name: name, state: 'ONLINE',
    redundancy: backupFor ? { role: 'BACKUP', primary_connector_id: backupFor } : { role: 'STANDALONE', primary_connector_id: null },
  }) as unknown as Device
  const devices = [machine('connector-one', 'SWAT-01'), machine('c2', 'SWAT-02'), machine('c3', 'SWAT-03')]
  const line = () => document.querySelector('.cnic-change-elsewhere')
  /** The reads that ask for every machine. */
  const everywhere = (reads: URL[]) => reads.filter((url) => url.pathname === '/api/v2/cnic-changes' && !url.searchParams.has('connector_id'))

  it('names the machines that can be opened, the most first, and opens one', async () => {
    serve({ awaiting: [waiting('a', 'c2'), waiting('b', 'c3'), waiting('c', 'c3'), waiting('d', 'removed'), waiting('e', 'connector-one')] })
    const open = vi.fn()
    render(<Section devices={devices} onSelectDevice={open} />)
    await waitFor(() => expect(line()?.textContent).toBe('Waiting for a decision on other machines: SWAT-03 (2), SWAT-02 (1).'))
    press('SWAT-02 (1)')
    expect(open).toHaveBeenCalledWith('c2')
  })

  it('names at most six machines and says that there are more', async () => {
    const lots = Array.from({ length: 8 }, (_, index) => machine(`m${index}`, `ZONE-${index}`))
    serve({ awaiting: lots.map((item, index) => waiting(`w${index}`, item.connector_id)) })
    render(<Section devices={lots} onSelectDevice={() => {}} />)
    await waitFor(() => expect(line()?.querySelectorAll('button')).toHaveLength(6))
    expect(line()?.textContent).toMatch(/ and more\.$/)
  })

  it('counts a change of a backup for its main device, and not at all when that one is open', async () => {
    const { reads } = serve({ awaiting: [waiting('a', 'dup-one')] })
    const { unmount } = render(<Section devices={[...devices, machine('dup-one', 'SWAT-01-DUP', 'connector-one')]} onSelectDevice={() => {}} />)
    await waitFor(() => expect(everywhere(reads)).toHaveLength(1))
    await screen.findByText('No CNIC changes yet')
    expect(line()).toBeNull()
    unmount()
    serve({ awaiting: [waiting('a', 'dup-two')] })
    render(<Section devices={[...devices, machine('dup-two', 'SWAT-02-DUP', 'c2')]} onSelectDevice={() => {}} />)
    await waitFor(() => expect(line()?.textContent).toBe('Waiting for a decision on other machines: SWAT-02 (1).'))
  })

  it('asks nothing and shows nothing while no change waits', async () => {
    const { reads } = serve({})
    render(<Section devices={devices} onSelectDevice={() => {}} />)
    await screen.findByText('No CNIC changes yet')
    await waitFor(() => expect(reads.some((url) => url.pathname.endsWith('/summary'))).toBe(true))
    expect(everywhere(reads)).toHaveLength(0)
    expect(line()).toBeNull()
  })
})
