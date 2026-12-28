import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import { normalizeCnicChangeJob } from '../lib/cnicChangeApi'
import type { CnicChangeJob } from '../types'
import {
  CNIC_CHANGE_FINISHED_QUIET_MS, CNIC_CHANGE_FINISHED_VISIBLE_MS, CNIC_CHANGE_POLL_MS, CnicChangeProgress,
  CnicChangesSection, PastCnicsDialog, useCnicChanges, type CnicChangeFocus,
} from './CnicChange'
import { countsSummary, hrNote } from './cnicChangeText'

// What the CNIC change screens say before a decision and after the end of a
// change: how many punches, whose name, what HR still has to do, and when the
// cards come and go.

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const nothing = { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 }
const settled = { decide: false, pause: false, resume: false, retry: false }
const job = (overrides: Record<string, unknown> = {}) => ({
  job_id: 'job-one', connector_id: 'connector-one', device_name: 'LF-ZONE-SWAT-01', terminal_serial: 'PGB1261300035',
  user: { user_key: 'user-one', user_id: '1034', display_name: 'Hamid Khan' },
  old_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1',
  source: 'OPERATOR_EDIT', status: 'RUNNING', status_text: 'Correcting past attendance', detail_text: '120 of 212 punches corrected in Oracle.',
  decision: 'UPDATE', decided_by: 'admin', decided_at: '2026-12-04T05:00:00Z', from_date: null,
  counts: { total: 212, updated: 118, already: 2, not_sent_yet: 3, attention: 1, remaining: 88 }, progress_percent: 58,
  oracle: { new_cnic_in_hr: true, old_cnic_in_hr: false, old_employee_days: 0 }, waiting: null,
  created_at: '2026-12-04T05:00:00Z', created_by: 'admin', started_at: '2026-12-04T05:00:05Z',
  finished_at: null, updated_at: '2026-12-04T05:01:00Z', can: { ...settled, pause: true }, ...overrides,
})
const finishedJob = (overrides: Record<string, unknown> = {}) => job({
  status: 'COMPLETED', status_text: 'Done', detail_text: '', progress_percent: 100, finished_at: '2026-12-04T05:02:00Z',
  counts: { ...nothing, total: 212, updated: 212 }, can: settled, ...overrides,
})
const awaitingJob = (overrides: Record<string, unknown> = {}) => job({
  job_id: 'job-await', source: 'TERMINAL', status: 'AWAITING_DECISION', status_text: 'Waiting for your decision', detail_text: '',
  decision: 'PENDING', decided_by: null, decided_at: null, created_by: 'terminal', started_at: null, progress_percent: 0,
  user: { user_key: 'user-two', user_id: '2051', display_name: 'Sana Gul' },
  old_cnic_masked: '35202-1234111-2', new_cnic_masked: '35202-1234333-4',
  counts: nothing, can: { ...settled, decide: true }, ...overrides,
})
const waitingJob = (id: string, name: string) => awaitingJob({ job_id: id, user: { user_key: `key-${id}`, user_id: id, display_name: name } })
const read = (value: Record<string, unknown>) => normalizeCnicChangeJob(value) as CnicChangeJob

type State = { active: unknown[]; awaiting: unknown[]; all: unknown[]; past: unknown; pastStatus: number; failActive: boolean; job?: () => Response | Promise<Response>; retry?: () => Response; activeAnswer?: () => Promise<Response>; decide?: (body: Record<string, unknown>) => Response }

function stubApi(initial: Partial<State> = {}) {
  const state: State = { active: [], awaiting: [], all: [], past: { current_cnic_masked: null, rows: [] }, pastStatus: 200, failActive: false, ...initial }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname.endsWith('/past-cnics')) return response(state.past, state.pastStatus)
    if (url.pathname === '/api/v2/cnic-changes/summary') return response({ oracle_ready: true })
    if (url.pathname === '/api/v2/cnic-changes') {
      const which = url.searchParams.get('state')
      if (which === 'active' && state.activeAnswer) return state.activeAnswer()
      if (which === 'active' && state.failActive) return response({ detail: 'down' }, 503)
      return response({ rows: which === 'active' ? state.active : which === 'awaiting' ? state.awaiting : which === 'all' ? state.all : [], next_cursor: null })
    }
    if (url.pathname.endsWith('/decision')) return state.decide?.(JSON.parse(String(init?.body))) || response({ detail: 'down' }, 503)
    if (url.pathname.endsWith('/retry')) return state.retry?.() || response({ detail: 'down' }, 503)
    if (url.pathname.startsWith('/api/v2/cnic-changes/')) return state.job ? state.job() : response({ detail: 'CNIC_CHANGE_NOT_FOUND' }, 404)
    return response({})
  })
  vi.stubGlobal('fetch', fetchMock)
  return { state, fetchMock }
}
const asked = (fetchMock: ReturnType<typeof stubApi>['fetchMock'], part: string) => fetchMock.mock.calls.filter(([input]) => String(input).includes(part))
const decisions = (fetchMock: ReturnType<typeof stubApi>['fetchMock']) => asked(fetchMock, '/decision').map(([, init]) => JSON.parse(String(init?.body)))

const realTimeout = globalThis.setTimeout
const settle = async (ms = 0) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
    for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => realTimeout(resolve, 0))
  })
}
const useFakeClock = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })

function CardsHarness() {
  const changes = useCnicChanges('connector-one', 0)
  return <CnicChangeProgress changes={changes} onOpenJob={() => {}} onOpenList={() => {}} onPastCnics={() => {}} />
}
function SectionHarness({ filter }: { filter?: CnicChangeFocus['filter'] }) {
  const [focus] = useState<CnicChangeFocus | null>(filter ? { filter, token: 1 } : null)
  const changes = useCnicChanges('connector-one', 0)
  const toast = useToast()
  return <>
    <CnicChangesSection connectorId="connector-one" changes={changes} focus={focus} onPastCnics={() => {}} toast={toast} />
    {toast.toast && <div data-testid="toast">{toast.toast.text}</div>}
  </>
}
const cards = () => screen.queryAllByRole('article')
const openRow = async (name: RegExp) => fireEvent.click(await screen.findByRole('button', { name, expanded: false }))
const countLine = () => document.querySelector('.cnic-change-decision-count')?.textContent

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the question "Is this still the same person?"', () => {
  const group = (overrides: Record<string, unknown> = {}) => ({
    group_token: 'token-one', cnic_masked: '35202-1234111-2', total: 48,
    first_at: '2026-10-09T04:00:00Z', last_at: '2026-12-23T04:00:00Z', display_name: 'Sana Gul', other_name: null, ...overrides,
  })
  it.each([
    ['the same name', group(), '48 punches are saved under the old CNIC, 09-Oct-2026 to 23-Dec-2026. Name on these punches: Sana Gul.'],
    ['another name', group({ display_name: 'Bilal Ahmed' }), '48 punches are saved under the old CNIC, 09-Oct-2026 to 23-Dec-2026. The name on these punches is Bilal Ahmed, not Sana Gul.'],
    ['two names', group({ other_name: 'Bilal Ahmed' }), '48 punches are saved under the old CNIC, 09-Oct-2026 to 23-Dec-2026. These punches carry more than one name: Bilal Ahmed and Sana Gul.'],
    ['one punch without a name', group({ total: 1, last_at: '2026-10-09T05:00:00Z', display_name: null }), '1 punch is saved under the old CNIC, 09-Oct-2026. No name on this punch.'],
    ['a group of another CNIC only', group({ cnic_masked: '35202-9999999-9' }), 'No punches are saved under the old CNIC.'],
    // Stars for a CNIC the dashboard could not read: "no punches" would not be certain.
    ['a CNIC that cannot be read', group({ cnic_masked: '*****-****111-2' }), 'The punches saved under the old CNIC could not be counted just now.'],
  ])('says how many punches, from when to when, and whose name: %s', async (_case, row, words) => {
    const { fetchMock } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()], past: { current_cnic_masked: '35202-1234333-4', rows: [row] } })
    render(<SectionHarness />)
    await openRow(/Sana Gul/)
    expect(countLine()).toBe('Counting the punches saved under the old CNIC…')
    await waitFor(() => expect(countLine()).toBe(words))
    expect(String(asked(fetchMock, '/past-cnics')[0][0])).toBe('/api/v2/devices/connector-one/users/user-two/past-cnics')
  })

  it('still lets both answers through when the punches cannot be counted', async () => {
    const { state, fetchMock } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()], pastStatus: 503 })
    state.decide = () => response({ detail: 'down' }, 503)
    render(<SectionHarness />)
    await openRow(/Sana Gul/)
    await waitFor(() => expect(countLine()).toBe('The punches saved under the old CNIC could not be counted just now.'))
    fireEvent.click(screen.getByRole('button', { name: 'Same person: correct past attendance' }))
    await waitFor(() => expect(decisions(fetchMock)).toHaveLength(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Different person: leave as is' }).getAttribute('aria-disabled')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Different person: leave as is' }))
    await waitFor(() => expect(decisions(fetchMock).map((body) => body.action)).toEqual(['UPDATE', 'KEEP']))
  })

  it('sends nothing while the start date is only half typed', async () => {
    const { fetchMock } = stubApi({ all: [awaitingJob()], awaiting: [awaitingJob()] })
    render(<SectionHarness />)
    await openRow(/Sana Gul/)
    const field = screen.getByLabelText(/Only punches from/) as HTMLInputElement
    // A browser keeps the value of a half date empty and calls the field not valid.
    let valid = false
    Object.defineProperty(field, 'validity', { configurable: true, get: () => ({ valid }) })
    const point = vi.fn(() => false)
    field.reportValidity = point
    fireEvent.click(screen.getByRole('button', { name: 'Same person: correct past attendance' }))
    expect(point).toHaveBeenCalledTimes(1)
    expect(decisions(fetchMock)).toEqual([])
    valid = true
    fireEvent.change(field, { target: { value: '2026-12-10' } })
    fireEvent.click(screen.getByRole('button', { name: 'Same person: correct past attendance' }))
    await waitFor(() => expect(decisions(fetchMock)).toHaveLength(1))
    expect(decisions(fetchMock)[0]).toMatchObject({ action: 'UPDATE', from_date: '2026-12-10' })
    expect(point).toHaveBeenCalledTimes(1)
  })

  it('takes the keyboard to the next person when an answered change leaves the list', async () => {
    const people = [waitingJob('11', 'Ali Raza'), waitingJob('12', 'Sana Gul'), waitingJob('13', 'Bilal Ahmed')]
    const { state } = stubApi({ all: people, awaiting: people })
    let last = ''
    state.decide = () => {
      state.awaiting = (state.awaiting as Array<{ job_id: string }>).filter((row) => row.job_id !== last)
      return response({ job: job({ job_id: last, status: 'QUEUED', counts: nothing }) })
    }
    render(<SectionHarness filter="awaiting" />)
    const answer = async (id: string, name: RegExp) => {
      last = id
      await openRow(name)
      const button = screen.getByRole('button', { name: 'Same person: correct past attendance' })
      button.focus()
      fireEvent.click(button)
      await waitFor(() => expect(screen.queryByRole('button', { name })).toBeNull())
    }
    await answer('12', /Sana Gul/)
    // The person who moved into the same place, not the first of the list.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Bilal Ahmed/ })))
    expect((await screen.findByTestId('toast')).textContent).toContain('will be corrected. Progress shows at the top of this page.')
    await answer('13', /Bilal Ahmed/)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: /Ali Raza/ })))
    await answer('11', /Ali Raza/)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'CNIC changes' })))
  })
})

describe('Past CNICs with two names on the punches', () => {
  it('shows both names and asks to go on only for the same person', async () => {
    stubApi({ past: { current_cnic_masked: '35202-1234567-1', rows: [
      { group_token: 'token-one', cnic_masked: '35202-1234567-8', total: 54, first_at: '2026-03-03T04:10:00Z', last_at: '2026-11-28T11:00:00Z', display_name: 'Hamid Khan', other_name: 'Bilal Ahmed' },
    ] } })
    render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={{ user_key: 'user-one', user_id: '1034', display_name: 'Hamid Khan', cnic_masked: '35202-1234567-1' }} onClose={() => {}} onStarted={() => {}} />)
    const [item] = await screen.findAllByRole('listitem')
    expect(item.textContent).toContain('More than one name on these punches: Bilal Ahmed and Hamid Khan')
    fireEvent.click(within(item).getByRole('button', { name: /Correct these punches/ }))
    expect(screen.getByRole('dialog').textContent).toContain('These punches carry more than one name: Bilal Ahmed and Hamid Khan. Go on only if it is the same person, or pick a start date below.')
  })
})

describe('what HR still has to do', () => {
  const work = { new_cnic_in_hr: false, old_cnic_in_hr: true, old_employee_days: 3 }
  const oldCnic = 'HR has an employee with the old CNIC (3 days used these punches). Another person? Ask HR for a punch resync. Same person? Check the new CNIC.'
  const newCnic = 'On 04-Dec-2026 HR did not have the new CNIC. The corrected punches wait in Oracle until HR adds it.'

  it('says it on the finished card, which then stays until it is closed', async () => {
    useFakeClock()
    const { state } = stubApi({ active: [job()] })
    render(<CardsHarness />)
    await settle()
    state.job = () => response({ job: finishedJob({ oracle: work }), items: [] })
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    expect(screen.getAllByRole('note').map((note) => note.textContent)).toEqual([oldCnic, newCnic])
    await settle(CNIC_CHANGE_FINISHED_VISIBLE_MS * 3)
    expect(cards()).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the finished change for Hamid Khan' }))
    expect(cards()).toHaveLength(0)
  })

  it('names the day in the row of a finished change, and says "yet" only while a change runs', async () => {
    stubApi({ all: [finishedJob({ oracle: work }), job({ job_id: 'job-two', user: { user_key: 'user-three', user_id: '3077', display_name: 'Bilal Ahmed' }, oracle: { ...work, old_cnic_in_hr: false } })] })
    render(<SectionHarness />)
    await openRow(/Hamid Khan/)
    expect(screen.getByText(newCnic)).toBeTruthy()
    expect(screen.getByText(oldCnic)).toBeTruthy()
    await openRow(/Bilal Ahmed/)
    expect(screen.getByText('HR does not have the new CNIC yet. The corrected punches wait in Oracle until HR adds this CNIC.')).toBeTruthy()
  })

  it('calls the owner of the old CNIC another employee only when HR has both CNICs', () => {
    const note = (oracle: Record<string, unknown>) => hrNote(read(finishedJob({ oracle })))
    expect(note({ ...work, new_cnic_in_hr: true })).toContain('The old CNIC belongs to another employee in HR.')
    for (const unknown of [false, null]) {
      expect(note({ ...work, new_cnic_in_hr: unknown })).toBe(oldCnic)
      expect(note({ ...work, new_cnic_in_hr: unknown, old_employee_days: 1 })).toContain('(1 day used these punches)')
      expect(note({ ...work, new_cnic_in_hr: unknown, old_employee_days: 0 })).toBe('HR has an employee with the old CNIC (no day used these punches so far). Same person? Check the new CNIC.')
    }
    expect(note({ ...work, old_cnic_in_hr: false })).toBe('')
  })
})

describe('when the cards come and go', () => {
  it('lets the finished card leave only when the page has rested for 5 seconds', async () => {
    useFakeClock()
    const { state } = stubApi({ active: [job()] })
    render(<CardsHarness />)
    await settle()
    state.job = () => response({ job: finishedJob(), items: [] })
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    expect(screen.getByText('CNIC change finished')).toBeTruthy()
    await settle(CNIC_CHANGE_FINISHED_VISIBLE_MS - 1_000)
    fireEvent.pointerMove(window)
    await settle(1_000)
    expect(cards()).toHaveLength(1)
    await settle(CNIC_CHANGE_FINISHED_QUIET_MS - 1_001)
    expect(cards()).toHaveLength(1)
    await settle(1)
    expect(cards()).toHaveLength(0)
  })

  it('turns the working card into the finished card, asks once, and a closed card stays closed', async () => {
    useFakeClock()
    const answers: Array<(value: Response) => void> = []
    const { state } = stubApi({ active: [job()], job: () => new Promise<Response>((resolve) => { answers.push(resolve) }) })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    // The answer is still on its way: the working card is there, and only that one.
    expect(cards()).toHaveLength(1)
    expect(screen.queryByText('CNIC change finished')).toBeNull()
    await settle(CNIC_CHANGE_POLL_MS * 2 + 100)
    expect(answers).toHaveLength(1)
    answers[0](response({ job: finishedJob(), items: [] }))
    await settle()
    expect(cards()).toHaveLength(1)
    expect(screen.getByText('CNIC change finished')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss the finished change for Hamid Khan' }))
    await settle(CNIC_CHANGE_POLL_MS * 2)
    expect(cards()).toHaveLength(0)
  })

  it.each(['here', 'in another window'])('shows how a change ended a second time when its punches are tried again %s', async (where) => {
    useFakeClock()
    const attention = finishedJob({
      status: 'COMPLETED_WITH_ATTENTION', status_text: 'Finished, some punches need a look', can: { ...settled, retry: true },
      counts: { ...nothing, total: 212, updated: 210, attention: 2 }, oracle: { new_cnic_in_hr: false, old_cnic_in_hr: false, old_employee_days: 0 },
    })
    const { state } = stubApi({ active: [job()], job: () => response({ job: attention, items: [] }) })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    expect(screen.getByText('CNIC change finished')).toBeTruthy()
    const again = job({ counts: { ...nothing, total: 212, updated: 210, remaining: 2 }, updated_at: '2026-12-04T05:09:00Z' })
    state.active = [again]
    if (where === 'here') {
      state.retry = () => response({ job: again })
      fireEvent.click(screen.getByRole('button', { name: 'Try these punches again' }))
      await settle()
    } else {
      // Nothing moves on this page: the next live update or return to the page reads it.
      act(() => { document.dispatchEvent(new Event('visibilitychange')) })
      await settle()
    }
    expect([cards().length, screen.queryByText('CNIC change finished')]).toEqual([1, null])
    // The second end is read again; the card of the first one does not come back.
    state.job = () => response({ job: finishedJob(), items: [] })
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    expect(cards()).toHaveLength(1)
    expect(screen.getByText('CNIC change finished')).toBeTruthy()
    expect(cards()[0].textContent).toContain('All 212 punches now carry the new CNIC.')
  })

  it('keeps the card, and the keyboard on it, when a list read before the second try arrives after it', async () => {
    useFakeClock()
    const attention = finishedJob({
      status: 'COMPLETED_WITH_ATTENTION', status_text: 'Finished, some punches need a look', can: { ...settled, retry: true },
      counts: { ...nothing, total: 212, updated: 210, attention: 2 },
    })
    const { state } = stubApi({ active: [job()], job: () => response({ job: attention, items: [] }) })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    // A live update reads the list; its answer is still on its way when the button is pressed.
    const lists: Array<(value: Response) => void> = []
    state.activeAnswer = () => new Promise<Response>((resolve) => { lists.push(resolve) })
    act(() => { document.dispatchEvent(new Event('visibilitychange')) })
    await settle()
    const again = job({ counts: { ...nothing, total: 212, updated: 210, remaining: 2 } })
    state.retry = () => response({ job: again })
    state.job = () => response({ job: again, items: [] })
    const button = screen.getByRole('button', { name: 'Try these punches again' })
    button.focus()
    fireEvent.click(button)
    await settle()
    expect(document.activeElement).toBe(cards()[0])
    lists[0](response({ rows: [], next_cursor: null }))
    await settle()
    // The next list is not there yet.
    expect(lists).toHaveLength(2)
    expect([cards().length, screen.queryByText('CNIC change finished')]).toEqual([1, null])
    expect(document.activeElement).toBe(cards()[0])
    lists[1](response({ rows: [again], next_cursor: null }))
    await settle()
    expect(cards()).toHaveLength(1)
  })

  it('takes the card away when it cannot be read how the change ended', async () => {
    useFakeClock()
    const { state } = stubApi({ active: [job()] })
    render(<CardsHarness />)
    await settle()
    state.active = []
    await settle(CNIC_CHANGE_POLL_MS)
    expect(cards()).toHaveLength(0)
  })

  it('tries again soon after a failed reading, also when nothing is being corrected', async () => {
    useFakeClock()
    const { state, fetchMock } = stubApi({ active: [awaitingJob()], awaiting: [awaitingJob()], failActive: true })
    const reads = () => asked(fetchMock, 'state=active').length
    render(<CardsHarness />)
    await settle()
    expect([reads(), cards().length]).toEqual([1, 0])
    state.failActive = false
    await settle(CNIC_CHANGE_POLL_MS * 2)
    expect(screen.getByRole('article', { name: 'Sana Gul' })).toBeTruthy()
    expect(reads()).toBe(2)
    await settle(30_000)
    expect(reads()).toBe(2)
  })
})

describe('the count of a change in the list', () => {
  const words = (overrides: Record<string, unknown>) => countsSummary(read(job({ counts: nothing, ...overrides })))
  it('says "Not started" while nothing is being counted', () => {
    expect(words({ status: 'PAUSED' })).toBe('Not started')
    const waiting = { code: 'ORACLE_SIDE_NOT_READY', text: 'Not ready yet.', since: null, next_try_at: null }
    expect(words({ status: 'QUEUED', waiting })).toBe('Not started')
    expect(words({ status: 'QUEUED' })).toBe('Counting the punches')
    expect(words({ status: 'PAUSED', counts: { ...nothing, total: 5, remaining: 5 } })).toBe('5 punches · 5 still to do')
  })
})
