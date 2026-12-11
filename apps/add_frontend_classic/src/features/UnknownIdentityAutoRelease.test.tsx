import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../data'
import { UnknownIdentityAutoRelease } from './UnknownIdentityAutoRelease'
import { skippedLines, UnknownSyncedRelease } from './UnknownSyncedRelease'
import {
  autoReleaseHeadline,
  etaText,
  formatDuration,
  heldSummary,
  normalizeAutoReleaseStatus,
  type AutoReleaseStatus,
} from './unknownAutoRelease'

const PATH = '/api/v2/unknown-identity-auto-release'

const status = (overrides: Record<string, unknown> = {}) => ({
  allowed: true, enabled: true, active: true,
  changed_by: null, changed_at: null, reason: null,
  drain_active: false, drain_requested_at: null, drain_requested_by: null, drain_completed_at: null,
  backlog: { count: 108000, counted_at: '2026-11-05T13:59:20Z', remaining_estimate: 75000 },
  progress: {
    ready: 40, waiting_oracle: 1460, in_flight: 1500,
    queued_total: 33000, confirmed_total: 31000, confirmed_last_hour: 1800,
    skipped_total: 12000, skipped_window_hours: 24,
    skipped_by_reason: [
      { code: 'CNIC_CONFLICT', reason: 'Another CNIC or person is on record.', count: 9000, group: 'HR' },
      { code: 'CLOCK_INVALID', reason: 'The terminal clock is invalid.', count: 3000, group: 'NEVER' },
    ],
    skipped_groups: [{ group: 'HR', count: 9000 }, { group: 'NEVER', count: 3000 }],
    needs_review: 12, retry_from: null, checked_total: 45000, counted_at: '2026-11-05T13:59:30Z',
  },
  rate_per_min: 30, eta_minutes: 2500,
  last_batch_at: '2026-11-05T13:59:55Z', last_batch_size: 50, last_batch_job_id: 'job-1',
  batches_created: 900, punches_submitted: 45000,
  batch_size: 50, min_interval_seconds: 5, in_flight_limit: 1500, backpressure: false,
  last_error_code: null, last_error_at: null,
  server_time: '2026-11-05T14:00:05Z',
  ...overrides,
})

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

const toast = () => ({ notice: vi.fn(), error: vi.fn() })

// A status whose progress carries these skips; `extra` overrides other progress fields.
const withSkips = (
  reasons: Array<{ code: string; count: number; group?: string; reason?: string }>,
  extra: Record<string, unknown> = {},
  top: Record<string, unknown> = {},
) => {
  const base = status()
  return status({ progress: { ...base.progress, skipped_by_reason: reasons, skipped_groups: undefined, needs_review: 0, ...extra }, ...top })
}
const guide = () => screen.getByRole('region', { name: /Punches ADD could not release by itself/ })
const card = (title: string) => screen.getByText(title).closest('li') as HTMLElement
const groupNames = () => within(guide()).getAllByRole('region').map((item) => item.getAttribute('aria-label'))

describe('automatic release of unknown-identity punches', () => {
  beforeEach(() => queryClient.clear())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    queryClient.clear()
  })

  it('shows ON by default with backlog age, Oracle queue, confirmations, skips and ETA', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status())))
    render(<UnknownIdentityAutoRelease />)
    const control = await screen.findByRole('switch', { name: /Automatic release/i })
    expect(control.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(/ON by default/)).toBeTruthy()
    expect(screen.getByText('ON · releasing automatically')).toBeTruthy()
    expect(screen.getByText('75,000')).toBeTruthy()
    expect(screen.getByText('counted 45 s ago')).toBeTruthy()
    expect(screen.queryByText(/in another release run or check/)).toBeNull()
    expect(screen.getByText('1,500')).toBeTruthy()
    expect(screen.getByText(/40 queued · 1,460 sent, awaiting confirmation/)).toBeTruthy()
    expect(screen.getByText('31,000')).toBeTruthy()
    expect(screen.getByText('1,800 in the last hour')).toBeTruthy()
    expect(screen.getByText('30/min')).toBeTruthy()
    expect(screen.getByText('about 41 h 40 min left')).toBeTruthy()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('29')
    // The reasons are always open, in plain words, and the old folded list is gone.
    expect(screen.getByRole('heading', { name: 'Punches ADD could not release by itself (12,012)' })).toBeTruthy()
    expect(screen.queryByText(/were skipped/)).toBeNull()
    expect(screen.queryByText(/need a person to review in Direct ORDS/)).toBeNull()
    expect(document.querySelector('details')).toBeNull()
    expect(within(card('Another person or CNIC shows on this user ID')).getByText('9,000')).toBeTruthy()
    // The tile counts what waits for a person: HR's 9,000 and the 12 stopped approvals, not the 3,000 kept for the record.
    const tile = screen.getByText('Waiting for a person').closest('div') as HTMLElement
    expect(within(tile).getByText('9,012')).toBeTruthy()
    expect(within(tile).getByText('see below what to do')).toBeTruthy()
    expect(screen.queryByText(/Skipped \(last/)).toBeNull()
    expect(screen.getByText(/Last batch 10 s ago: 50 punches/)).toBeTruthy()
    // ON: nothing to click, so no one-shot button.
    expect(screen.queryByRole('button', { name: /Release all now/i })).toBeNull()
  })

  it('says how many held punches another release run or check holds, not counted in Still to release', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({
      backlog: { count: 7482, counted_at: '2026-11-05T13:59:20Z', remaining_estimate: 20, held_by_other_approval: 7462 },
    }))))
    render(<UnknownIdentityAutoRelease />)
    const line = await screen.findByText('+ 7,462 in another release run or check (not counted above)')
    expect(line.closest('dd')?.querySelector('strong')?.textContent).toBe('20')
  })

  it('shows a counting state before the worker’s first count', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({
      backlog: { count: null, counted_at: null, remaining_estimate: null }, rate_per_min: null, eta_minutes: null,
    }))))
    render(<UnknownIdentityAutoRelease />)
    expect(await screen.findByText(/counting · the first count arrives within a minute/)).toBeTruthy()
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByText(/speed is measured after the first count/)).toBeTruthy()
  })

  it('shows who turned it OFF and why, backpressure and errors, and starts Release all with one click', async () => {
    const off = status({
      enabled: false, active: false, changed_by: 'StateHealthAdmin', changed_at: '2026-11-05T12:00:00Z',
      reason: 'Oracle maintenance window', backpressure: true, last_error_code: 'ADD_BUSY', last_error_at: '2026-11-05T13:58:05Z',
    })
    let current: Record<string, unknown> = off
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (String(path) === `${PATH}/release-all` && init?.method === 'POST') {
        current = { ...off, active: true, drain_active: true, drain_requested_by: 'StateHealthAdmin', drain_requested_at: '2026-11-05T14:00:06Z' }
        return response({ ...current, outcome: 'STARTED' }, 202)
      }
      return response(current)
    })
    vi.stubGlobal('fetch', fetchMock)
    const notices = toast()
    const changed = vi.fn()
    render(<UnknownIdentityAutoRelease toast={notices} onChanged={changed} />)
    const control = await screen.findByRole('switch', { name: /Automatic release/i })
    expect(control.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/turned off by StateHealthAdmin/)).toBeTruthy()
    expect(screen.getByText('Oracle maintenance window')).toBeTruthy()
    expect(screen.getByText(/database was busy 2 min ago/)).toBeTruthy()
    // Backpressure only matters while something is releasing.
    expect(screen.queryByText(/Paused for Oracle/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Release all now/i }))
    await waitFor(() => expect(notices.notice).toHaveBeenCalledWith(expect.stringMatching(/Release all started/)))
    const post = fetchMock.mock.calls.find(([path, init]) => String(path) === `${PATH}/release-all` && init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body))
    expect(Object.keys(body)).toEqual(['idempotency_key'])
    expect(body.idempotency_key).toMatch(/^unknown-release-all:/)
    expect(changed).toHaveBeenCalled()
    expect(await screen.findByText('OFF · Release all running')).toBeTruthy()
    expect(screen.getByText(/Paused for Oracle: 1,500 punches are already waiting/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Release all now/i })).toBeNull()
  })

  it('lets an administrator stop a running Release all while the switch stays OFF', async () => {
    const draining = status({
      enabled: false, active: true, drain_active: true, changed_by: 'StateHealthAdmin', changed_at: '2026-11-05T12:00:00Z',
      drain_requested_by: 'Operator', drain_requested_at: '2026-11-05T13:00:00Z',
    })
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (String(path) === `${PATH}/control` && init?.method === 'POST') {
        return response(status({ enabled: false, active: false, drain_active: false, changed_by: 'StateHealthAdmin', changed_at: '2026-11-05T14:00:10Z' }))
      }
      return response(draining)
    })
    vi.stubGlobal('fetch', fetchMock)
    const notices = toast()
    render(<UnknownIdentityAutoRelease toast={notices} />)
    expect(await screen.findByText('OFF · Release all running')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Stop Release all/ }))
    const dialog = screen.getByRole('dialog', { name: 'Stop Release all now' })
    expect(dialog.textContent).toMatch(/stops the Release all now that is running/)
    expect(dialog.textContent).toMatch(/Automatic release stays OFF/)
    expect(dialog.textContent).toMatch(/cannot be unsent/)
    const submit = within(dialog).getByRole('button', { name: /Stop Release all/ })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(dialog).getByLabelText(/Audited reason/), { target: { value: 'Oracle is slow today' } })
    fireEvent.change(within(dialog).getByLabelText(/Administrator password/), { target: { value: 'right-password' } })
    fireEvent.click(submit)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(notices.notice).toHaveBeenCalledWith('Release all stopped; automatic release stays OFF. The change was audited.')
    const post = fetchMock.mock.calls.find(([path, init]) => String(path) === `${PATH}/control` && init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body))
    expect(body.enabled).toBe(false)
    expect(body.reason).toBe('Oracle is slow today')
    // The switch itself still offers only Turn ON.
    fireEvent.click(screen.getByRole('switch', { name: /Automatic release/i }))
    expect(screen.getByRole('dialog', { name: 'Turn automatic release ON' })).toBeTruthy()
  })

  it('says when every punch has been checked and the next full read is due', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({ resting_until: '2026-11-05T14:15:00Z' }))))
    render(<UnknownIdentityAutoRelease />)
    expect(await screen.findByText(/Every such punch has been checked/)).toBeTruthy()
    expect(screen.getByText(/new punches are still picked up/)).toBeTruthy()
  })

  it('says when the deployment blocks automatic release', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({ allowed: false, enabled: false, active: false }))))
    render(<UnknownIdentityAutoRelease />)
    expect(await screen.findByText(/blocked for this ADD deployment/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Release all now/i })).toBeNull()
  })

  it('requires a reason and the password to turn it OFF, explains queued punches still finish, and audits', async () => {
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (String(path) === `${PATH}/control` && init?.method === 'POST') {
        const sent = JSON.parse(String(init.body))
        if (sent.password !== 'right-password') return response({ detail: 'Step-up authentication failed' }, 403)
        return response(status({ enabled: false, active: false, changed_by: 'StateHealthAdmin', changed_at: '2026-11-05T14:00:10Z', reason: sent.reason }))
      }
      return response(status())
    })
    vi.stubGlobal('fetch', fetchMock)
    const notices = toast()
    render(<UnknownIdentityAutoRelease toast={notices} />)
    fireEvent.click(await screen.findByRole('switch', { name: /Automatic release/i }))
    const dialog = screen.getByRole('dialog', { name: 'Turn automatic release OFF' })
    expect(dialog.textContent).toMatch(/stops creating new release batches/)
    expect(dialog.textContent).toMatch(/Punches already queued \(1,500 punches now\) still go to Oracle/)
    expect(dialog.textContent).toMatch(/cannot be unsent/)
    const submit = within(dialog).getByRole('button', { name: /Turn OFF/ })
    expect(submit.hasAttribute('disabled')).toBe(true)

    fireEvent.change(within(dialog).getByLabelText(/Audited reason/), { target: { value: '  ok ' } })
    fireEvent.change(within(dialog).getByLabelText(/Administrator password/), { target: { value: 'wrong' } })
    expect(within(dialog).getByText(/2 \/ 500 characters · 1 more needed/)).toBeTruthy()
    expect(submit.hasAttribute('disabled')).toBe(true)

    fireEvent.change(within(dialog).getByLabelText(/Audited reason/), { target: { value: 'Oracle maintenance window' } })
    expect(submit.hasAttribute('disabled')).toBe(false)
    fireEvent.click(submit)
    expect(await within(dialog).findByRole('alert')).toBeTruthy()
    expect((within(dialog).getByLabelText(/Administrator password/) as HTMLInputElement).value).toBe('')

    fireEvent.change(within(dialog).getByLabelText(/Administrator password/), { target: { value: 'right-password' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /Turn OFF/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(notices.notice).toHaveBeenCalledWith('Automatic release is now OFF. The change was audited.')
    const posts = fetchMock.mock.calls.filter(([path, init]) => String(path) === `${PATH}/control` && init?.method === 'POST')
    expect(posts).toHaveLength(2)
    const bodies = posts.map(([, init]) => JSON.parse(String(init?.body)))
    expect(bodies[1]).toEqual({ enabled: false, reason: 'Oracle maintenance window', password: 'right-password', idempotency_key: bodies[0].idempotency_key })
    expect(bodies[1].idempotency_key).toMatch(/^unknown-auto-release-switch:/)
  })

  it('also asks for a reason and password to turn it back ON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({ enabled: false, active: false, changed_by: 'StateHealthAdmin', changed_at: '2026-11-05T12:00:00Z' }))))
    render(<UnknownIdentityAutoRelease />)
    fireEvent.click(await screen.findByRole('switch', { name: /Automatic release/i }))
    const dialog = screen.getByRole('dialog', { name: 'Turn automatic release ON' })
    expect(dialog.textContent).toMatch(/Every punch still passes the Direct ORDS checks/)
    expect(within(dialog).getByLabelText(/Audited reason/)).toBeTruthy()
    expect(within(dialog).getByLabelText(/Administrator password/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('renders nothing for a non-administrator', async () => {
    const fetchMock = vi.fn(async () => response({ detail: 'Forbidden' }, 403))
    vi.stubGlobal('fetch', fetchMock)
    const view = render(<UnknownIdentityAutoRelease />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    await waitFor(() => expect(view.container.textContent).toBe(''))
  })
})

describe('punches ADD could not release by itself', () => {
  beforeEach(() => queryClient.clear())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    queryClient.clear()
  })

  const everyGroup = () => withSkips([
    { code: 'SOURCE_CHANGED', count: 7, group: 'WAIT' },
    { code: 'CLOCK_INVALID', count: 4, group: 'NEVER' },
    { code: 'PREVIOUS_POST_UNCERTAIN', count: 3, group: 'TECH' },
    { code: 'CNIC_MISSING', count: 6, group: 'FIX' },
    { code: 'IDENTITY_CONFLICT_UNRESOLVED', count: 17, group: 'FIX' },
    { code: 'CNIC_CONFLICT', count: 50, group: 'HR' },
    { code: 'PUNCH_TIME_CNIC_HELD_BY_OTHER', count: 2, group: 'DECIDE' },
    { code: 'CNIC_CHOICE_REQUIRED', count: 40, group: 'DECIDE' },
    { code: 'CNIC_CHOICE_STALE', count: 5, group: 'WAIT' },
  ], {
    skipped_total: 134, needs_review: 31,
    skipped_groups: [
      { group: 'DECIDE', count: 42 }, { group: 'HR', count: 50 }, { group: 'FIX', count: 23 },
      { group: 'TECH', count: 3 }, { group: 'NEVER', count: 4 }, { group: 'WAIT', count: 12 },
    ],
  })

  it('says first that nothing is lost, then one section per group in the order a person can act', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(everyGroup())))
    render(<UnknownIdentityAutoRelease onShowPunches={vi.fn()} />)
    expect(await screen.findByRole('heading', { name: 'Punches ADD could not release by itself (165)' })).toBeTruthy()
    const text = guide().textContent || ''
    expect(text).toMatch(/These punches are safe in ADD and nothing is lost\./)
    expect(text.indexOf('safe in ADD')).toBeLessThan(text.indexOf('You can release these now'))
    expect(groupNames()).toEqual([
      'You can release these now: 42 punches',
      'Ask HR who punched, then release: 50 punches',
      'Fix the person on the Users page first: 23 punches',
      'Sent, then stopped: 31 punches',
      'Needs a technical check: 3 punches',
      'Can never be sent: 4 punches',
      'Nothing to do: 12 punches',
    ])
    // No code name and no technical sentence from the server reaches the screen.
    expect(text).not.toMatch(/[A-Z]{3,}_[A-Z]/)
    expect(text).not.toMatch(/Source Changed|terminal|Direct ORDS/)
  })

  it('shows each reason as a card: how many, a title, why it is held and what to do now', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(everyGroup())))
    render(<UnknownIdentityAutoRelease onShowPunches={vi.fn()} />)
    const conflict = within(await waitFor(() => card('Another person or CNIC shows on this user ID')))
    expect(conflict.getByText('50')).toBeTruthy()
    expect(conflict.getByText(/Why it is held:/).parentElement?.textContent)
      .toBe("Why it is held: Around the time of the punch, ADD's records show another CNIC or another person on this user ID.")
    expect(conflict.getByText(/What to do now:/).parentElement?.textContent)
      .toBe('What to do now: Ask HR who punched; if it was today\'s person, open the punches, tick "HR confirmed" and send them.')
    // Within a group the biggest reason comes first.
    const decide = within(guide()).getByRole('region', { name: /You can release these now/ })
    expect(within(decide).getAllByRole('listitem').map((item) => item.querySelector('.held-card-title')?.textContent)).toEqual([
      'Needs your OK on the CNIC', 'The old CNIC is now on another person',
    ])
    const tile = screen.getByText('Waiting for a person').closest('div') as HTMLElement
    // 42 + 50 + 23 + 3 and the 31 stopped approvals; not the 4 that can never be sent or the 12 ADD retries itself.
    expect(within(tile).getByText('149')).toBeTruthy()
    expect(within(tile).getByText('42 you can release now · see below')).toBeTruthy()
  })

  it('asks the ledger for exactly the punches of the card whose button is pressed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(everyGroup())))
    const show = vi.fn()
    render(<UnknownIdentityAutoRelease onShowPunches={show} />)
    const press = (title: string, name: RegExp) => {
      show.mockClear()
      fireEvent.click(within(card(title)).getByRole('button', { name }))
      return show.mock.calls
    }
    await waitFor(() => card('Needs your OK on the CNIC'))
    expect(press('Needs your OK on the CNIC', /^Review and release these/)).toEqual([[{ skip: 'CNIC_CHOICE_REQUIRED' }]])
    expect(press('The old CNIC is now on another person', /^Review and release these/)).toEqual([[{ skip: 'PUNCH_TIME_CNIC_HELD_BY_OTHER' }]])
    expect(press('Another person or CNIC shows on this user ID', /^Show these punches/)).toEqual([[{ skip: 'CNIC_CONFLICT' }]])
    expect(press('Two people have the same CNIC', /^Show these punches/)).toEqual([[{ skip: 'IDENTITY_CONFLICT_UNRESOLVED' }]])
    expect(press('The person has no CNIC', /^Show these punches/)).toEqual([[{ skip: 'CNIC_MISSING' }]])
    expect(press('May already be in Oracle under another person', /^Show:/)).toEqual([[{ skip: 'PREVIOUS_POST_UNCERTAIN' }]])
    expect(press('Wrong time on the machine', /^Show:/)).toEqual([[{ skip: 'CLOCK_INVALID' }]])
    expect(press('Sent, then stopped', /^Show these punches/)).toEqual([[{ review: true }]])
    // One button for the whole group a person can release.
    show.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Review and release all 42' }))
    expect(show.mock.calls).toEqual([[{ skip: 'decide' }]])
    // The technical and never-sent cards get a quiet link, not a call to action.
    expect(within(card('Wrong time on the machine')).getByRole('button').className).toBe('text-button')
    expect(within(card('Needs your OK on the CNIC')).getByRole('button').className).toContain('primary')
    // Fixing a person happens on the Users page.
    expect(screen.getByRole('link', { name: 'Open the Users page' }).getAttribute('href')).toBe('/users')
  })

  it('keeps what needs nothing from a person last, small, and without a button', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(everyGroup())))
    render(<UnknownIdentityAutoRelease onShowPunches={vi.fn()} />)
    const waiting = within(await waitFor(() => guide())).getByRole('region', { name: /Nothing to do/ })
    // Two codes that read the same are one line.
    expect(waiting.textContent).toBe('Nothing to do for 12 punches. ADD checks them again by itself. 12 · Changed while ADD was checking.')
    expect(within(waiting).queryByRole('button')).toBeNull()
    expect(within(waiting).queryByRole('listitem')).toBeNull()
    expect(guide().lastElementChild).toBe(waiting)
  })

  it('offers no card buttons when nothing can list the punches', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(everyGroup())))
    render(<UnknownIdentityAutoRelease />)
    await waitFor(() => card('Needs your OK on the CNIC'))
    expect(within(guide()).getAllByRole('button').map((item) => item.textContent?.trim())).toEqual(['Check skipped punches again now'])
    expect(within(card('Needs your OK on the CNIC')).getByText(/What to do now:/)).toBeTruthy()
  })

  it('gives a code it has no words for the technical-check words, never the code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(withSkips([
      { code: 'BRAND_NEW_REASON', count: 5, reason: 'Brand New Reason' },
      { code: 'OTHER_NEW_REASON', count: 2, group: 'TECH', reason: 'ADD found something it has not seen before.' },
    ]))))
    const show = vi.fn()
    render(<UnknownIdentityAutoRelease onShowPunches={show} />)
    await waitFor(() => guide())
    expect(groupNames()).toEqual(['Needs a technical check: 7 punches'])
    const cards = within(guide()).getAllByRole('listitem')
    expect(cards).toHaveLength(2)
    for (const item of cards) {
      expect(within(item).getByText('Needs a technical check')).toBeTruthy()
      expect(item.textContent).toMatch(/Why it is held: ADD could not be sure about this punch\./)
      expect(item.textContent).toMatch(/What to do now: Tell IT; the punch stays saved in ADD\./)
    }
    expect(guide().textContent).not.toMatch(/BRAND_NEW_REASON|Brand New Reason|OTHER_NEW_REASON/)
    // A real sentence from the server is kept as a note for IT; a code written out as words is not.
    expect(cards[0].textContent).not.toMatch(/ADD's note/)
    expect(cards[1].textContent).toMatch(/ADD's note: ADD found something it has not seen before\./)
    fireEvent.click(within(cards[0]).getByRole('button', { name: /^Show:/ }))
    expect(show).toHaveBeenCalledWith({ skip: 'BRAND_NEW_REASON' })
  })

  it('files a code it has no words for where the server says, with that group\'s words', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(withSkips([
      { code: 'NEW_FIXABLE_REASON', count: 8, group: 'FIX', reason: 'The employee record is incomplete.' },
    ]))))
    const show = vi.fn()
    render(<UnknownIdentityAutoRelease onShowPunches={show} />)
    await waitFor(() => guide())
    expect(groupNames()).toEqual(['Fix the person on the Users page first: 8 punches'])
    const [only] = within(guide()).getAllByRole('listitem')
    expect(only.textContent).toMatch(/Other punches of this kind/)
    expect(only.textContent).toMatch(/What to do now: Correct the person on the Users page; ADD then sends these punches by itself\./)
    expect(only.textContent).not.toMatch(/Tell IT/)
    fireEvent.click(within(only).getByRole('button', { name: /^Show these punches/ }))
    expect(show).toHaveBeenCalledWith({ skip: 'NEW_FIXABLE_REASON' })
  })

  it('groups an older ADD\'s answer by its own words and leaves out punches that already reached Oracle', async () => {
    // Before this release: no group, no group totals, no retry time, and reasons that are codes written out.
    const old = status()
    const progress: Record<string, unknown> = {
      ...old.progress, skipped_total: 74, needs_review: 31,
      skipped_by_reason: [
        { code: 'CNIC_CONFLICT', reason: 'It is never sent by hand; confirm with HR who punched.', count: 50 },
        { code: 'IDENTITY_CONFLICT_UNRESOLVED', reason: 'Two active terminal users have this CNIC.', count: 17 },
        { code: 'SOURCE_CHANGED', reason: 'Source Changed', count: 4 },
        { code: 'ALREADY_CONFIRMED', reason: 'Already Confirmed', count: 3 },
      ],
    }
    delete progress.skipped_groups
    delete progress.retry_from
    vi.stubGlobal('fetch', vi.fn(async () => response({ ...old, progress })))
    const show = vi.fn()
    render(<UnknownIdentityAutoRelease onShowPunches={show} />)
    // 50 + 17 + 4 still held, plus the 31 stopped approvals; the 3 already in Oracle are not waiting for anything.
    expect(await screen.findByRole('heading', { name: 'Punches ADD could not release by itself (102)' })).toBeTruthy()
    expect(groupNames()).toEqual([
      'Ask HR who punched, then release: 50 punches',
      'Fix the person on the Users page first: 17 punches',
      'Sent, then stopped: 31 punches',
      'Nothing to do: 4 punches',
    ])
    expect(guide().textContent).not.toMatch(/Source Changed|Already Confirmed|Already in Oracle|never sent by hand/)
    expect(screen.queryByText(/ADD is checking the skipped punches again/)).toBeNull()
    fireEvent.click(within(card('Two people have the same CNIC')).getByRole('button'))
    expect(show).toHaveBeenCalledWith({ skip: 'IDENTITY_CONFLICT_UNRESOLVED' })
    const tile = screen.getByText('Waiting for a person').closest('div') as HTMLElement
    expect(within(tile).getByText('98')).toBeTruthy()
  })

  it('shows the group\'s own words when the server counted a group without listing its reasons', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(withSkips([], { skipped_groups: [{ group: 'DECIDE', count: 9 }, { group: 'WAIT', count: 2 }, { group: 'NOT_A_GROUP', count: 5 }] }))))
    const show = vi.fn()
    render(<UnknownIdentityAutoRelease onShowPunches={show} />)
    expect(await screen.findByRole('heading', { name: 'Punches ADD could not release by itself (11)' })).toBeTruthy()
    const decide = within(guide()).getByRole('region', { name: 'You can release these now: 9 punches' })
    expect(decide.textContent).toMatch(/What to do now: Open them, check the names, press Select all in the send box and send them\./)
    fireEvent.click(within(decide).getByRole('button', { name: /^Review and release these/ }))
    expect(show).toHaveBeenCalledWith({ skip: 'decide' })
    expect(within(guide()).getByRole('region', { name: 'Nothing to do: 2 punches' }).textContent)
      .toBe('Nothing to do for 2 punches. ADD checks them again by itself.')
  })

  it('says so plainly when nothing is waiting', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(withSkips([]))))
    render(<UnknownIdentityAutoRelease onShowPunches={vi.fn()} />)
    expect(await screen.findByRole('heading', { name: 'Punches ADD could not release by itself (0)' })).toBeTruthy()
    expect(guide().textContent).toMatch(/None right now: ADD has not had to leave any punch for a person\./)
    expect(within(guide()).queryByRole('button')).toBeNull()
    const tile = screen.getByText('Waiting for a person').closest('div') as HTMLElement
    expect(within(tile).getByText('nothing needs you now')).toBeTruthy()
  })

  it('checks the skipped punches again on one click and shows the refreshed numbers', async () => {
    const before = everyGroup()
    const after = withSkips([{ code: 'CNIC_CONFLICT', count: 50, group: 'HR' }], {
      skipped_total: 50, needs_review: 0, skipped_groups: [{ group: 'HR', count: 50 }], retry_from: '2026-11-05T14:00:04Z',
    })
    let current: Record<string, unknown> = before
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (String(path) === `${PATH}/retry-skipped` && init?.method === 'POST') {
        current = after
        return response(after, 202)
      }
      return response(current)
    })
    vi.stubGlobal('fetch', fetchMock)
    const notices = toast()
    const changed = vi.fn()
    render(<UnknownIdentityAutoRelease toast={notices} onChanged={changed} onShowPunches={vi.fn()} />)
    await screen.findByRole('heading', { name: 'Punches ADD could not release by itself (165)' })
    expect(guide().textContent).toMatch(/ADD also checks them again by itself every 24 hours\./)
    fireEvent.click(screen.getByRole('button', { name: /Check skipped punches again now/ }))
    expect(await screen.findByRole('heading', { name: 'Punches ADD could not release by itself (50)' })).toBeTruthy()
    expect(screen.getByText(/ADD is checking the skipped punches again \(asked just now\)\. The numbers here change by themselves as it goes\./)).toBeTruthy()
    expect(notices.notice).toHaveBeenCalledWith(expect.stringMatching(/checking the skipped punches again/))
    expect(notices.error).not.toHaveBeenCalled()
    expect(changed).toHaveBeenCalled()
    const posts = fetchMock.mock.calls.filter(([path, init]) => String(path) === `${PATH}/retry-skipped` && init?.method === 'POST')
    expect(posts).toHaveLength(1)
    const body = JSON.parse(String(posts[0][1]?.body))
    // No reason and no password: only the key that makes a repeated click harmless.
    expect(Object.keys(body)).toEqual(['idempotency_key'])
    expect(body.idempotency_key).toMatch(/^unknown-retry-skipped:/)
  })

  it('says when the second look is finished, and stops saying it once the request is old', async () => {
    const asked = (retry_from: string, top: Record<string, unknown> = {}) => withSkips(
      [{ code: 'CNIC_CONFLICT', count: 50, group: 'HR' }], { retry_from }, top,
    )
    vi.stubGlobal('fetch', vi.fn(async () => response(asked('2026-11-05T13:00:05Z', { resting_until: '2026-11-05T14:15:00Z' }))))
    const view = render(<UnknownIdentityAutoRelease />)
    expect(await screen.findByText(/ADD has looked at every skipped punch again since .+\. What is listed here still needs the step on its card\./)).toBeTruthy()
    view.unmount()
    queryClient.clear()
    // Switch OFF: the request is saved, and ADD starts when it is allowed to release again.
    vi.stubGlobal('fetch', vi.fn(async () => response(asked('2026-11-05T13:59:05Z', { enabled: false, active: false }))))
    const off = render(<UnknownIdentityAutoRelease />)
    expect(await screen.findByText(/A new check was asked for 1 min ago\. ADD starts it as soon as automatic release is ON or Release all now is pressed\./)).toBeTruthy()
    off.unmount()
    queryClient.clear()
    // Two days ago is outside the 24 hour window: ADD has been through them since anyway.
    vi.stubGlobal('fetch', vi.fn(async () => response(asked('2026-11-03T14:00:05Z'))))
    render(<UnknownIdentityAutoRelease />)
    await screen.findByRole('heading', { name: 'Punches ADD could not release by itself (50)' })
    expect(screen.queryByText(/skipped punches again \(asked|every skipped punch again since|A new check was asked/)).toBeNull()
  })

  it('tells the operator in a toast when the check could not be started, and keeps the numbers', async () => {
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (String(path) === `${PATH}/retry-skipped` && init?.method === 'POST') {
        return response({ detail: { code: 'ADD_BUSY', message: 'ADD is busy delivering earlier punches. Try again shortly.' } }, 503)
      }
      return response(everyGroup())
    })
    vi.stubGlobal('fetch', fetchMock)
    const notices = toast()
    render(<UnknownIdentityAutoRelease toast={notices} />)
    fireEvent.click(await screen.findByRole('button', { name: /Check skipped punches again now/ }))
    await waitFor(() => expect(notices.error).toHaveBeenCalledWith('ADD is busy delivering earlier punches. Try again shortly.'))
    expect(notices.notice).not.toHaveBeenCalled()
    expect(screen.getByRole('heading', { name: 'Punches ADD could not release by itself (165)' })).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: /Check skipped punches again now/ }) as HTMLButtonElement).disabled).toBe(false))
    expect(within(guide()).queryByRole('alert')).toBeNull()
  })

  it('shows the failure on the panel itself when there is no toast, and explains an ADD without this button', async () => {
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (String(path) === `${PATH}/retry-skipped` && init?.method === 'POST') return response({ detail: 'Not Found' }, 404)
      return response(everyGroup())
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<UnknownIdentityAutoRelease />)
    fireEvent.click(await screen.findByRole('button', { name: /Check skipped punches again now/ }))
    const alert = await within(guide()).findByRole('alert')
    expect(alert.textContent).toBe('This ADD cannot check skipped punches again on request yet. It still checks them by itself.')
  })

  it('does not offer the check while the deployment blocks automatic release', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(withSkips(
      [{ code: 'CNIC_CONFLICT', count: 50, group: 'HR' }], {}, { allowed: false, enabled: false, active: false },
    ))))
    render(<UnknownIdentityAutoRelease />)
    expect((await screen.findByRole('button', { name: /Check skipped punches again now/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('held punches with a CNIC on the synced user', () => {
  beforeEach(() => queryClient.setQueryData(['unknown-identity-auto-release'], null))
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    queryClient.clear()
  })

  it('says skipped punches by reason in the same plain words as the panel', () => {
    expect(skippedLines({ CNIC_CONFLICT: 2, SOURCE_CHANGED: 3, CNIC_CHOICE_STALE: 1, SOMETHING_NEW: 4 })).toEqual([
      { title: 'Another person or CNIC shows on this user ID', count: 2, todo: 'Ask HR who punched; if it was today\'s person, open the punches, tick "HR confirmed" and send them.' },
      { title: 'Changed while ADD was checking', count: 4, todo: 'Nothing to do: ADD checks it again by itself.' },
      { title: 'Needs a technical check', count: 4, todo: 'Tell IT; the punch stays saved in ADD.' },
    ])
    expect(skippedLines({})).toEqual([])
  })

  it('names the filter for what it lists, passes panel buttons through, and words the outcome plainly', async () => {
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      const url = String(path)
      if (url.endsWith('/quick-release') && init?.method === 'POST') {
        return response({ job_id: 'quick-one', selected: 5, ready: 2, skipped: 2, not_matching: 1, skipped_by_reason: { CNIC_CONFLICT: 1, RARE_NEW_CODE: 1 } }, 202)
      }
      if (url === PATH) return response(withSkips([{ code: 'CNIC_CONFLICT', count: 50, group: 'HR' }]))
      return response({ count: 5, devices: [], event_ids: [], truncated: false })
    })
    vi.stubGlobal('fetch', fetchMock)
    queryClient.removeQueries({ queryKey: ['unknown-identity-auto-release'] })
    const show = vi.fn()
    render(<UnknownSyncedRelease active onToggle={vi.fn()} selectedIds={[5, 4, 3, 2, 1]} clearSelection={vi.fn()} refresh={vi.fn()} onShowPunches={show} />)
    const toggle = screen.getByRole('button', { name: /^Held · CNIC on synced user/ })
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText(/Unknown identity/)).toBeNull()
    // A button on a panel card reaches the ledger through this component.
    fireEvent.click(within(await waitFor(() => card('Another person or CNIC shows on this user ID'))).getByRole('button'))
    expect(show).toHaveBeenCalledWith({ skip: 'CNIC_CONFLICT' })

    fireEvent.click(screen.getByRole('button', { name: 'Release 5 punches selected' }))
    const outcome = (await screen.findByText(/queued for Oracle/)).closest('[role="status"]') as HTMLElement
    // "Not matching" covers both a punch released meanwhile and one that is no longer of this kind.
    expect(outcome.textContent).toMatch(/1 left out: already released, or no longer held this way/)
    expect(outcome.textContent).not.toMatch(/1 already released/)
    expect(outcome.textContent).toMatch(/Skipped punches are safe in ADD and nothing is lost\. Why, and what to do now:/)
    const lines = within(outcome).getAllByRole('listitem').map((item) => item.textContent)
    expect(lines).toEqual([
      '1 punch · Another person or CNIC shows on this user ID. Ask HR who punched; if it was today\'s person, open the punches, tick "HR confirmed" and send them.',
      '1 punch · Needs a technical check. Tell IT; the punch stays saved in ADD.',
    ])
    expect(outcome.textContent).not.toMatch(/RARE_NEW_CODE|rare new code/i)
  })
})

describe('automatic release helpers', () => {
  it('ignores answers that are not a status', () => {
    expect(normalizeAutoReleaseStatus({ rows: [] })).toBeNull()
    expect(normalizeAutoReleaseStatus(null)).toBeNull()
    // An older ADD without the held count reads as none held.
    expect(normalizeAutoReleaseStatus(status())?.backlog.held_by_other_approval).toBe(0)
  })

  it('reads the groups, group totals and retry time when sent, and works them out when not', () => {
    const sent = normalizeAutoReleaseStatus(status()) as AutoReleaseStatus
    expect(sent.progress.skipped_by_reason).toEqual([
      { code: 'CNIC_CONFLICT', reason: 'Another CNIC or person is on record.', count: 9000, group: 'HR' },
      { code: 'CLOCK_INVALID', reason: 'The terminal clock is invalid.', count: 3000, group: 'NEVER' },
    ])
    expect(sent.progress.skipped_groups).toEqual([{ group: 'HR', count: 9000 }, { group: 'NEVER', count: 3000 }])
    expect(sent.progress.retry_from).toBeNull()
    expect(heldSummary(sent)).toMatchObject({ stopped: 12, total: 12012, forPerson: 9012, canRelease: 0 })

    const base = status()
    const older = normalizeAutoReleaseStatus({ ...base, retry_from: '2026-11-05T13:00:00Z', progress: {
      ...base.progress, skipped_groups: 'nonsense', retry_from: undefined,
      skipped_by_reason: [
        { code: 'CLOCK_INVALID', count: 3 },
        { code: 'CNIC_CHOICE_REQUIRED', count: 5, group: 'NOT_A_GROUP' },
        { code: 'SUPERSEDED', count: 9 },
        { code: 'MYSTERY', reason: null, count: 2 },
        { code: 'CNIC_MISSING', count: 0 },
        { code: 7, count: 4 },
        'CNIC_CONFLICT',
      ],
    } }) as AutoReleaseStatus
    // A missing reason is never replaced by the code; zero counts and already-sent punches are dropped.
    expect(older.progress.skipped_by_reason).toEqual([
      { code: 'CLOCK_INVALID', reason: '', count: 3, group: 'NEVER' },
      { code: 'CNIC_CHOICE_REQUIRED', reason: '', count: 5, group: 'DECIDE' },
      { code: 'MYSTERY', reason: '', count: 2, group: 'TECH' },
    ])
    expect(older.progress.skipped_groups).toEqual([
      { group: 'DECIDE', count: 5 }, { group: 'TECH', count: 2 }, { group: 'NEVER', count: 3 },
    ])
    // The retry time is read wherever the server put it.
    expect(older.progress.retry_from).toBe('2026-11-05T13:00:00Z')
    expect(heldSummary(older)).toMatchObject({ total: 22, forPerson: 19, canRelease: 5 })

    // The server's group wins over this dashboard's, and a group it left out of its totals still shows.
    const moved = normalizeAutoReleaseStatus({ ...base, progress: {
      ...base.progress, needs_review: 0,
      skipped_by_reason: [{ code: 'CLOCK_INVALID', count: 3, group: 'WAIT' }, { code: 'CNIC_CONFLICT', count: 4, group: 'HR' }],
      skipped_groups: [{ group: 'WAIT', count: 3 }],
    } }) as AutoReleaseStatus
    expect(moved.progress.skipped_groups).toEqual([{ group: 'HR', count: 4 }, { group: 'WAIT', count: 3 }])
    expect(heldSummary(moved).groups.map((item) => [item.group, item.reasons.map((reason) => reason.code)])).toEqual([
      ['HR', ['CNIC_CONFLICT']], ['WAIT', ['CLOCK_INVALID']],
    ])
  })

  it('formats durations and the Fleet headline', () => {
    expect(formatDuration(0.5)).toBe('under a minute')
    expect(formatDuration(45)).toBe('45 min')
    expect(formatDuration(120)).toBe('2 h')
    expect(formatDuration(60 * 24 * 3 + 60)).toBe('3 days 1 h')
    const on = normalizeAutoReleaseStatus(status()) as AutoReleaseStatus
    expect(autoReleaseHeadline(on)).toEqual({
      value: 'ON', tone: 'positive',
      detail: '75,000 left · 1,500 waiting for Oracle · 1,800 confirmed last hour · about 41 h 40 min left',
    })
    const off = normalizeAutoReleaseStatus(status({ enabled: false, changed_by: 'StateHealthAdmin', changed_at: '2026-11-05T13:00:05Z' })) as AutoReleaseStatus
    expect(autoReleaseHeadline(off)).toEqual({ value: 'OFF', tone: 'warning', detail: 'Turned off by StateHealthAdmin 1 h ago · 75,000 held' })
    const blocked = normalizeAutoReleaseStatus(status({ allowed: false })) as AutoReleaseStatus
    expect(autoReleaseHeadline(blocked).value).toBe('Blocked')
  })

  it('never says nothing is left while another release run or check holds punches', () => {
    const backlog = { count: 7462, counted_at: '2026-11-05T13:59:20Z', remaining_estimate: 0, held_by_other_approval: 7462 }
    const on = normalizeAutoReleaseStatus(status({ backlog, eta_minutes: 0 })) as AutoReleaseStatus
    expect(etaText(on)).toBe('nothing left here · 7,462 in another release run or check')
    expect(autoReleaseHeadline(on).detail).toBe(
      '0 left here · 7,462 in another release run or check · 1,500 waiting for Oracle · 1,800 confirmed last hour',
    )
    const off = normalizeAutoReleaseStatus(status({ backlog, eta_minutes: 0, enabled: false })) as AutoReleaseStatus
    expect(autoReleaseHeadline(off).detail).toBe('Turned off · 0 held · 7,462 in another release run or check')
    const none = normalizeAutoReleaseStatus(status({ backlog: { ...backlog, held_by_other_approval: 0 }, eta_minutes: 0 })) as AutoReleaseStatus
    expect(etaText(none)).toBe('nothing left to release')
  })
})
