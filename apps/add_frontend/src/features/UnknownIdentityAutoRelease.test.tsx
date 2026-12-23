import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../data'
import { expectPlainText } from '../words/testing'
import { findPlainWordProblems } from '../words/glossary'
import { skipGroups, UnknownIdentityAutoRelease } from './UnknownIdentityAutoRelease'
import {
  autoReleaseHeadline,
  etaText,
  formatDuration,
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
      { code: 'CNIC_CONFLICT', reason: 'Another CNIC or person is on record.', count: 9000 },
      { code: 'CLOCK_INVALID', reason: 'The terminal clock is invalid.', count: 3000 },
    ],
    needs_review: 12, checked_total: 45000, counted_at: '2026-11-05T13:59:30Z',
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

describe('automatic release of held punches with a CNIC on the synced user', () => {
  beforeEach(() => queryClient.clear())
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    queryClient.clear()
  })

  it('shows ON by default with backlog age, Oracle queue, confirmations, skips and ETA', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status())))
    render(<UnknownIdentityAutoRelease />)
    const control = await screen.findByRole('switch', { name: /Send automatically/i })
    expect(control.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByText(/On \(the normal setting\)/)).toBeTruthy()
    expect(screen.getByText('On · sending by itself')).toBeTruthy()
    expect(screen.getByText('75,000')).toBeTruthy()
    expect(screen.getByText('counted 45 s ago')).toBeTruthy()
    expect(screen.queryByText(/in another sending task or check/)).toBeNull()
    expect(screen.getByText('1,500')).toBeTruthy()
    expect(screen.getByText(/40 waiting · 1,460 waiting for the HR system to confirm/)).toBeTruthy()
    expect(screen.getByText('31,000')).toBeTruthy()
    expect(screen.getByText('1,800 in the last hour')).toBeTruthy()
    expect(screen.getByText('30/min')).toBeTruthy()
    expect(screen.getByText('about 41 h 40 min left')).toBeTruthy()
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('29')
    // An older server sends only codes: they are still grouped by what to do, in the order to act on.
    const skips = screen.getByRole('region', { name: 'Why 12,000 check-ins were not sent, and what to do' })
    const groups = within(skips).getAllByRole('listitem')
    expect(groups.map((item) => item.querySelector('p')?.textContent)).toEqual(['9,000 · Ask HR who checked in', "3,000 · Can't be sent"])
    // An older server has no "HR confirmed" tick: nothing here tells the admin to tick or to send these.
    expect(groups[0].textContent).toContain("These check-ins can't be sent from the dashboard. Ask HR who checked in and give HR's answer to IT.")
    expect(groups[0].textContent).not.toMatch(/tick that HR confirmed/)
    expect(within(groups[0]).getByText('9,000 someone else had this Employee ID')).toBeTruthy()
    expect(within(groups[1]).getByText('3,000 wrong time on the machine')).toBeTruthy()
    // It cannot list them by cause or check them again on request, so neither is offered.
    expect(within(skips).queryByRole('button')).toBeNull()
    expect(screen.getByText(/12 check-ins were approved by automatic sending, then stopped before the HR system confirmed them\. Open them and use Send by hand\./)).toBeTruthy()
    expect(screen.getByText(/Last sent 10 s ago: 50/)).toBeTruthy()
    // ON: nothing to click, so no one-shot button.
    expect(screen.queryByRole('button', { name: /Send all now/i })).toBeNull()
  })

  // A server of today: it groups the reasons and says whether it offers the "HR confirmed" tick (on by default).
  const grouped = (hrRelease: boolean | undefined = true) => status({
    ...(hrRelease === undefined ? {} : { hr_confirmed_release_allowed: hrRelease }),
    progress: {
      ...status().progress, skipped_total: 337, needs_review: 1, retry_from: null,
      skipped_by_reason: [
        { code: 'CNIC_CHOICE_REQUIRED', reason: 'Choose which CNIC to send.', count: 140, group: 'DECIDE' },
        { code: 'SOURCE_CHANGED', reason: 'Saved punch or employee changed before delivery.', count: 20, group: 'WAIT' },
        { code: 'CNIC_CONFLICT', reason: 'Another CNIC or person is on record.', count: 120, group: 'HR' },
        { code: 'IDENTITY_CONFLICT_UNRESOLVED', reason: 'Two active users share this CNIC.', count: 52, group: 'FIX' },
        { code: 'SOMETHING_NEW', reason: 'A reason this page has no words for yet.', count: 5, group: 'TECH' },
      ],
      skipped_groups: [{ group: 'DECIDE', count: 140 }, { group: 'HR', count: 120 }, { group: 'FIX', count: 52 }, { group: 'TECH', count: 5 }, { group: 'WAIT', count: 20 }],
    },
  })

  it('says in plain words why check-ins were not sent and what to do, by group, and opens each group', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(grouped())))
    const show = vi.fn()
    const { container } = render(<UnknownIdentityAutoRelease onShowSkipped={show} />)
    const skips = await screen.findByRole('region', { name: 'Why 337 check-ins were not sent, and what to do' })
    const groups = within(skips).getAllByRole('listitem')
    expect(groups.map((item) => item.querySelector('p')?.textContent)).toEqual([
      '140 · Waiting for your choice', '120 · Ask HR who checked in', '52 · Fix the person on the People page first', '5 · Needs a check by IT', '20 · Nothing to do',
    ])
    expect(groups[0].textContent).toContain("The dashboard didn't choose a CNIC by itself for these check-ins. Open them, check the names, select all and send them by hand.")
    // This server offers the "HR confirmed" tick.
    expect(groups[1].textContent).toContain("Ask HR who checked in. Then open them: where a check-in can be chosen, tick that HR confirmed it and send it by hand; where it can't, give HR's answer to IT.")
    expect(groups[2].textContent).toContain('Correct the person on the People page. Their check-ins are then sent by themselves.')
    expect(within(groups[2]).getByText('52 two people share the CNIC')).toBeTruthy()
    // A code with no words of its own still reads as a sentence, never as the code.
    expect(within(groups[3]).getByText('5 not sent for safety')).toBeTruthy()
    expect(skips.textContent).not.toMatch(/SOMETHING_NEW|Source Changed/)
    fireEvent.click(within(skips).getByRole('button', { name: 'Show these check-ins: Waiting for your choice' }))
    fireEvent.click(within(skips).getByRole('button', { name: 'Show these check-ins: Ask HR who checked in' }))
    expect(show.mock.calls).toEqual([['decide'], ['hr']])
    // Nothing to do means nothing to open.
    expect(within(skips).queryByRole('button', { name: 'Show these check-ins: Nothing to do' })).toBeNull()
    expect(screen.getByText(/1 check-in was approved by automatic sending, then stopped before the HR system confirmed it\. Open it and use Send by hand\./)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show these check-ins: automatic sending stopped' }))
    expect(show).toHaveBeenLastCalledWith('review')
    expectPlainText(container)
  })

  it('says plainly the HR group cannot be sent from the dashboard when the server has the HR tick switched off', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(grouped(false))))
    const show = vi.fn()
    const { container } = render(<UnknownIdentityAutoRelease onShowSkipped={show} />)
    const skips = await screen.findByRole('region', { name: 'Why 337 check-ins were not sent, and what to do' })
    const hr = within(skips).getAllByRole('listitem')[1]
    expect(hr.querySelector('p')?.textContent).toBe('120 · Ask HR who checked in')
    expect(hr.textContent).toContain("These check-ins can't be sent from the dashboard. Ask HR who checked in and give HR's answer to IT.")
    // Nothing promises a tick that is not there.
    expect(hr.textContent).not.toMatch(/tick|send it by hand|send them by hand/)
    // The admin can still see which check-ins to ask HR about.
    fireEvent.click(within(hr).getByRole('button', { name: 'Show these check-ins: Ask HR who checked in' }))
    expect(show).toHaveBeenLastCalledWith('hr')
    // The other groups keep their own words.
    expect(within(skips).getAllByRole('listitem')[0].textContent).toContain('select all and send them by hand')
    expectPlainText(container)
  })

  it('asks the server to check everything not sent again now, in one click', async () => {
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => {
      if (String(path) === `${PATH}/retry-skipped` && init?.method === 'POST') {
        return response(status({ progress: { ...grouped().progress, retry_from: '2026-11-05T14:00:06Z' } }), 202)
      }
      return response(grouped())
    })
    vi.stubGlobal('fetch', fetchMock)
    const notices = toast()
    render(<UnknownIdentityAutoRelease toast={notices} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Check these again now' }))
    await waitFor(() => expect(notices.notice).toHaveBeenCalledWith('Checking these again now. The figures update within a minute.'))
    const post = fetchMock.mock.calls.find(([path, init]) => String(path) === `${PATH}/retry-skipped` && init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body))
    expect(Object.keys(body)).toEqual(['idempotency_key'])
    expect(body.idempotency_key).toMatch(/^unknown-retry-skipped:/)
    expect(screen.queryByLabelText('Your password')).toBeNull()
  })

  it.each([
    ['off', { enabled: false, active: false, drain_active: false }, 'Saved. These are checked again as soon as automatic sending is turned on or Send all now is pressed.'],
    ['off while Send all now runs', { enabled: false, active: true, drain_active: true }, 'Checking these again now. The figures update within a minute.'],
  ])('confirms only what really happens when the check is asked for while automatic sending is %s', async (_state, switches, said) => {
    // The server saves the request in every state; it checks nothing until sending runs.
    const current = status({
      ...switches,
      progress: {
        ...grouped().progress, skipped_total: 6, needs_review: 0,
        skipped_by_reason: [{ code: 'CHECK_FAILED', reason: 'ADD could not finish checking this punch because of an unexpected error.', count: 6, group: 'TECH' }],
        skipped_groups: [{ group: 'TECH', count: 6 }],
      },
    })
    const fetchMock = vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => (
      String(path) === `${PATH}/retry-skipped` && init?.method === 'POST' ? response({ ...current, outcome: 'STARTED' }, 202) : response(current)
    ))
    vi.stubGlobal('fetch', fetchMock)
    const notices = toast()
    const { container } = render(<UnknownIdentityAutoRelease toast={notices} />)
    const skips = await screen.findByRole('region', { name: 'Why 6 check-ins were not sent, and what to do' })
    // The new code has its own words: the check stopped, nothing was "not sent for safety".
    expect(within(skips).getByText("6 the check couldn't be finished")).toBeTruthy()
    expect(skips.textContent).not.toMatch(/not sent for safety/)
    fireEvent.click(within(skips).getByRole('button', { name: 'Check these again now' }))
    await waitFor(() => expect(notices.notice).toHaveBeenCalledTimes(1))
    expect(notices.notice).toHaveBeenCalledWith(said)
    expect(fetchMock.mock.calls.filter(([path, init]) => String(path) === `${PATH}/retry-skipped` && init?.method === 'POST')).toHaveLength(1)
    expectPlainText(container)
    expect(findPlainWordProblems(said)).toEqual([])
  })

  it('says plainly when the check could not be started', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: RequestInfo | URL, init?: RequestInit) => (
      String(path) === `${PATH}/retry-skipped` && init?.method === 'POST' ? response({ detail: 'down' }, 500) : response(grouped())
    )))
    const { container } = render(<UnknownIdentityAutoRelease />)
    fireEvent.click(await screen.findByRole('button', { name: 'Check these again now' }))
    expect(await screen.findByText(/Couldn't start the check\./)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Check these again now' }) as HTMLButtonElement).disabled).toBe(false)
    expectPlainText(container)
  })

  it('says how many another sending task or check has, not counted in Still to send', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({
      backlog: { count: 7482, counted_at: '2026-11-05T13:59:20Z', remaining_estimate: 20, held_by_other_approval: 7462 },
    }))))
    render(<UnknownIdentityAutoRelease />)
    const line = await screen.findByText('+ 7,462 in another sending task or check (not counted above)')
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
    const control = await screen.findByRole('switch', { name: /Send automatically/i })
    expect(control.getAttribute('aria-checked')).toBe('false')
    expect(screen.getByText(/turned off by StateHealthAdmin/)).toBeTruthy()
    expect(screen.getByText('Oracle maintenance window')).toBeTruthy()
    expect(screen.getByText(/dashboard was busy 2 min ago/)).toBeTruthy()
    // Backpressure only matters while something is releasing.
    expect(screen.queryByText(/Paused for a moment/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Send all now/i }))
    await waitFor(() => expect(notices.notice).toHaveBeenCalledWith(expect.stringMatching(/Sending all now/)))
    const post = fetchMock.mock.calls.find(([path, init]) => String(path) === `${PATH}/release-all` && init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body))
    expect(Object.keys(body)).toEqual(['idempotency_key'])
    expect(body.idempotency_key).toMatch(/^unknown-release-all:/)
    expect(changed).toHaveBeenCalled()
    expect(await screen.findByText('Off · sending all now')).toBeTruthy()
    expect(screen.getByText(/Paused for a moment: 1,500 check-ins are already on the way/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Send all now/i })).toBeNull()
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
    expect(await screen.findByText('Off · sending all now')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Stop sending all/ }))
    const dialog = screen.getByRole('dialog', { name: 'Stop sending all' })
    expect(dialog.textContent).toMatch(/This stops Send all now/)
    expect(dialog.textContent).toMatch(/Automatic sending stays off/)
    expect(dialog.textContent).toMatch(/can't be taken back/)
    const submit = within(dialog).getByRole('button', { name: /Stop sending all/ })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Why?'), { target: { value: 'Oracle is slow today' } })
    fireEvent.change(within(dialog).getByLabelText(/Your password/), { target: { value: 'right-password' } })
    fireEvent.click(submit)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(notices.notice).toHaveBeenCalledWith('Stopped sending all. Automatic sending stays off.')
    const post = fetchMock.mock.calls.find(([path, init]) => String(path) === `${PATH}/control` && init?.method === 'POST')
    const body = JSON.parse(String(post?.[1]?.body))
    expect(body.enabled).toBe(false)
    expect(body.reason).toBe('Oracle is slow today')
    // The switch itself still offers only Turn on.
    fireEvent.click(screen.getByRole('switch', { name: /Send automatically/i }))
    expect(screen.getByRole('dialog', { name: 'Turn on automatic sending' })).toBeTruthy()
  })

  it('says when every punch has been checked and the next full read is due', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({ resting_until: '2026-11-05T14:15:00Z' }))))
    render(<UnknownIdentityAutoRelease />)
    expect(await screen.findByText(/Every such check-in has been tried/)).toBeTruthy()
    expect(screen.getByText(/new ones are still picked up/)).toBeTruthy()
  })

  it('says when the deployment blocks automatic release', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({ allowed: false, enabled: false, active: false }))))
    render(<UnknownIdentityAutoRelease />)
    expect(await screen.findByText(/Automatic sending is switched off for now/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Send all now/i })).toBeNull()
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
    fireEvent.click(await screen.findByRole('switch', { name: /Send automatically/i }))
    const dialog = screen.getByRole('dialog', { name: 'Turn off automatic sending' })
    expect(dialog.textContent).toMatch(/No new check-ins start sending/)
    expect(dialog.textContent).toMatch(/Check-ins already on the way \(1,500 check-ins now\) still reach the HR system/)
    expect(dialog.textContent).toMatch(/can't be taken back/)
    const submit = within(dialog).getByRole('button', { name: /Turn off/ })
    expect(submit.hasAttribute('disabled')).toBe(true)

    fireEvent.change(within(dialog).getByLabelText('Why?'), { target: { value: '  ok ' } })
    fireEvent.change(within(dialog).getByLabelText(/Your password/), { target: { value: 'wrong' } })
    expect(within(dialog).getByText('2 of 3')).toBeTruthy()
    expect(submit.hasAttribute('disabled')).toBe(true)

    fireEvent.change(within(dialog).getByLabelText('Why?'), { target: { value: 'Oracle maintenance window' } })
    expect(submit.hasAttribute('disabled')).toBe(false)
    fireEvent.click(submit)
    expect(await within(dialog).findByRole('alert')).toBeTruthy()
    expect((within(dialog).getByLabelText(/Your password/) as HTMLInputElement).value).toBe('')

    fireEvent.change(within(dialog).getByLabelText(/Your password/), { target: { value: 'right-password' } })
    fireEvent.click(within(dialog).getByRole('button', { name: /Turn off/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(notices.notice).toHaveBeenCalledWith('Automatic sending is now off.')
    const posts = fetchMock.mock.calls.filter(([path, init]) => String(path) === `${PATH}/control` && init?.method === 'POST')
    expect(posts).toHaveLength(2)
    const bodies = posts.map(([, init]) => JSON.parse(String(init?.body)))
    expect(bodies[1]).toEqual({ enabled: false, reason: 'Oracle maintenance window', password: 'right-password', idempotency_key: bodies[0].idempotency_key })
    expect(bodies[1].idempotency_key).toMatch(/^unknown-auto-release-switch:/)
  })

  it('also asks for a reason and password to turn it back ON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(status({ enabled: false, active: false, changed_by: 'StateHealthAdmin', changed_at: '2026-11-05T12:00:00Z' }))))
    render(<UnknownIdentityAutoRelease />)
    fireEvent.click(await screen.findByRole('switch', { name: /Send automatically/i }))
    const dialog = screen.getByRole('dialog', { name: 'Turn on automatic sending' })
    expect(dialog.textContent).toMatch(/Every check-in still passes the same checks as Send by hand/)
    expect(within(dialog).getByLabelText('Why?')).toBeTruthy()
    expect(within(dialog).getByLabelText(/Your password/)).toBeTruthy()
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

describe('automatic release helpers', () => {
  it("groups the causes: the server's totals win, an older server's codes are added up", () => {
    const progress = (value: Record<string, unknown>) => (normalizeAutoReleaseStatus(status({ progress: { ...status().progress, ...value } })) as AutoReleaseStatus).progress
    // New server: its group totals and order of importance; a group it adds later needs a check by IT.
    const fresh = progress({
      skipped_by_reason: [{ code: 'CNIC_CONFLICT', reason: 'x', count: 7, group: 'HR' }, { code: 'CLOCK_INVALID', reason: 'x', count: 2, group: 'NEVER' }],
      skipped_groups: [{ group: 'NEVER', count: 2 }, { group: 'HR', count: 9 }, { group: 'LATER', count: 4 }],
      retry_from: null,
    })
    expect(fresh.retry_supported).toBe(true)
    expect(skipGroups(fresh).map((entry) => [entry.group, entry.count, entry.items.map((item) => item.code)])).toEqual([
      ['HR', 9, ['CNIC_CONFLICT']], ['TECH', 4, []], ['NEVER', 2, ['CLOCK_INVALID']],
    ])
    // Older server: no groups at all, and it still counts check-ins that were sent another way.
    const old = progress({
      skipped_by_reason: [
        { code: 'ALREADY_CONFIRMED', reason: 'x', count: 3 }, { code: 'CNIC_CHOICE_REQUIRED', reason: 'x', count: 5 },
        { code: 'PUNCH_TIME_CNIC_HELD_BY_OTHER', reason: 'x', count: 1 }, { code: 'UNKNOWN', reason: 'x', count: 2 },
      ],
    })
    expect(old.retry_supported).toBe(false)
    expect(old.skipped_groups).toBeNull()
    expect(skipGroups(old).map((entry) => [entry.group, entry.count])).toEqual([['DECIDE', 6], ['TECH', 2], ['DONE', 3]])
    expect(skipGroups(progress({ skipped_by_reason: [] }))).toEqual([])
  })

  it('reads whether the server offers the "HR confirmed" tick, and assumes not when an older server does not say', () => {
    const read = (value: Record<string, unknown>) => (normalizeAutoReleaseStatus(value) as AutoReleaseStatus).hr_release
    expect(read(status({ hr_confirmed_release_allowed: true }))).toBe(true)
    expect(read(status({ hr_confirmed_release_allowed: false }))).toBe(false)
    // The server's own answer wins over any sentence.
    const ticking = { code: 'CNIC_CONFLICT', count: 1, reason: 'Ask HR who punched, then send the punch by hand and tick that HR confirmed it.' }
    expect(read(status({ hr_confirmed_release_allowed: false, progress: { ...status().progress, skipped_by_reason: [ticking] } }))).toBe(false)
    // No answer: only the server's own sentence for that reason can say the tick is offered.
    const older = (reason?: string) => status({ progress: { ...status().progress, skipped_by_reason: reason === undefined ? [] : [{ code: 'CNIC_CONFLICT', count: 1, reason }] } })
    expect(read(older(ticking.reason))).toBe(true)
    expect(read(older('It is never sent by hand; confirm with HR who punched.'))).toBe(false)
    expect(read(older('It cannot be sent from ADD; ask HR who punched and give the answer to IT.'))).toBe(false)
    expect(read(older('Another CNIC or person is on record.'))).toBe(false)
    expect(read(older())).toBe(false)
  })

  it('ignores answers that are not a status', () => {
    expect(normalizeAutoReleaseStatus({ rows: [] })).toBeNull()
    expect(normalizeAutoReleaseStatus(null)).toBeNull()
    // An older ADD without the held count reads as none held.
    expect(normalizeAutoReleaseStatus(status())?.backlog.held_by_other_approval).toBe(0)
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
    expect(etaText(on)).toBe('nothing left here · 7,462 in another sending task or check')
    expect(autoReleaseHeadline(on).detail).toBe(
      '0 left here · 7,462 in another sending task or check · 1,500 waiting for Oracle · 1,800 confirmed last hour',
    )
    const off = normalizeAutoReleaseStatus(status({ backlog, eta_minutes: 0, enabled: false })) as AutoReleaseStatus
    expect(autoReleaseHeadline(off).detail).toBe('Turned off · 0 held · 7,462 in another sending task or check')
    const none = normalizeAutoReleaseStatus(status({ backlog: { ...backlog, held_by_other_approval: 0 }, eta_minutes: 0 })) as AutoReleaseStatus
    expect(etaText(none)).toBe('nothing left to send')
  })
})
