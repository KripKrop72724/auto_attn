import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeCnicChangeJob } from '../lib/cnicChangeApi'
import type { CnicChangeJob } from '../types'
import { CnicChangeProgress, PastCnicsDialog, useCnicChanges } from './CnicChange'
import { PastAttendanceBlock } from './CnicChangePastAttendance'
import { countsInWords, countsSummary, elsewhereWords, shownStatus } from './cnicChangeText'

// The punches a CNIC correction left behind (docs/cnic-change-leftovers.md):
// groups of other machines, a typed CNIC, and what a finished card says.

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const LEFT = 'All 212 corrected in Oracle. Oracle still has 141 punches under the old CNIC. Open Past CNICs… to correct the ones the dashboard knows.'
const job = (overrides: Record<string, unknown> = {}) => ({
  job_id: 'job-one', connector_id: 'connector-one', device_name: 'LF-ZONE-SWAT-01', terminal_serial: 'PGB1261300035',
  user: { user_key: 'user-one', user_id: '1034', display_name: 'Hamid Khan' },
  old_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1', source: 'OPERATOR_EDIT', decision: 'UPDATE', from_date: null,
  status: 'COMPLETED', status_text: 'Past attendance corrected', detail_text: 'All 212 corrected in Oracle.', progress_percent: 100,
  counts: { total: 212, updated: 212, already: 0, not_sent_yet: 0, attention: 0, remaining: 0, checking: 0 },
  oracle: { new_cnic_in_hr: true, old_cnic_in_hr: false, old_employee_days: 0, left_rows: null, left_checked_at: null },
  waiting: null, created_at: '2026-12-04T05:00:00Z', created_by: 'admin', finished_at: new Date().toISOString(),
  can: { decide: false, pause: false, resume: false, retry: false }, ...overrides,
})
const leftJob = (overrides: Record<string, unknown> = {}) => job({
  status_text: 'Corrected, more left in Oracle', detail_text: LEFT,
  oracle: { new_cnic_in_hr: true, old_cnic_in_hr: false, old_employee_days: 0, left_rows: 141, left_checked_at: '2026-12-04T05:03:00Z' }, ...overrides,
})
const read = (value: Record<string, unknown>) => normalizeCnicChangeJob(value) as CnicChangeJob

const group = (overrides: Record<string, unknown> = {}) => ({
  group_token: 'token-here', cnic_masked: '35202-1234567-8', total: 212, first_at: '2026-03-03T04:10:00Z', last_at: '2026-11-28T11:00:00Z',
  display_name: 'Hamid Khan', other_name: null, kind: 'THIS_MACHINE', machine: { serial: 'PGB1261300035', device_name: 'LF-ZONE-SWAT-01', connector_id: 'connector-one' },
  user_id: '1034', released: 0, asks_oracle: true, oracle_rows: null, blocked: null, confirm: null, ...overrides,
})
const other = (overrides: Record<string, unknown> = {}) => group({
  group_token: 'token-other', total: 141, kind: 'OTHER_MACHINE', machine: { serial: 'ABC123', device_name: 'LF-ZONE-X-01', connector_id: 'c2' }, ...overrides,
})

function stub({ rows = [], found, all = [], start }: {
  rows?: unknown[]
  found?: () => Response
  all?: unknown[]
  start?: () => Response
} = {}) {
  const state: { all: unknown[]; active: unknown[] } = { all, active: [] }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'https://add.test')
    if (url.pathname.endsWith('/past-cnics')) return response({ current_cnic_masked: '35202-1234567-1', rows })
    if (url.pathname.endsWith('/past-cnics/lookup')) return (found || (() => response({ current_cnic_masked: '35202-1234567-1', rows: [] })))()
    if (url.pathname.endsWith('/users/user-one/cnic-changes') && init?.method === 'POST') {
      if (start) return start()
      state.active = [job({ job_id: 'job-two', source: 'MANUAL', status: 'QUEUED', status_text: 'Queued', finished_at: null })]
      return response({ job: state.active[0] })
    }
    if (url.pathname === '/api/v2/cnic-changes') {
      const which = url.searchParams.get('state')
      return response({ rows: which === 'all' ? state.all : which === 'active' ? state.active : [], next_cursor: null })
    }
    return response({ oracle_ready: true })
  })
  vi.stubGlobal('fetch', fetchMock)
  const sent = (suffix: string) => fetchMock.mock.calls.filter(([input]) => String(input).endsWith(suffix)).map(([, init]) => JSON.parse(String(init?.body)))
  return { state, fetchMock, sent }
}

const openDialog = (onStarted = vi.fn()) => {
  render(<PastCnicsDialog connectorId="connector-one" deviceName="LF-ZONE-SWAT-01" user={{ user_key: 'user-one', user_id: '1034', display_name: 'Hamid Khan', cnic_masked: '35202-1234567-1' }} onClose={() => {}} onStarted={onStarted} />)
  return onStarted
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Past CNICs: other machines', () => {
  it('lists this machine first, then the other machines, with where the punches were made', async () => {
    stub({ rows: [other({ released: 22, also_change_there: true }), group()] })
    openDialog()
    const here = await screen.findByRole('list', { name: 'This machine' })
    const others = screen.getByRole('list', { name: 'Other machines' })
    expect(here.compareDocumentPosition(others) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Other machines' })).toBeTruthy()
    expect(here.textContent).toContain('LF-ZONE-SWAT-01 · serial PGB1261300035 · user ID 1034')
    expect(here.textContent).not.toContain('released later')
    for (const words of [
      '35202-1234567-8', '141 punches', '22 of them were held first and released later', '03-Mar-2026 to 28-Nov-2026',
      'LF-ZONE-X-01 · serial ABC123 · user ID 1034', 'Name on these punches: Hamid Khan',
      'Also change the CNIC on that machine, or new punches there will use the old one.',
    ]) expect(others.textContent).toContain(words)
    expect(within(others).getByRole('button').getAttribute('aria-label'))
      .toBe('Correct these punches: 141 punches under CNIC 35202-1234567-8, LF-ZONE-X-01 · serial ABC123 · user ID 1034')
  })

  it('shows why a group is blocked and gives it no button', async () => {
    stub({ rows: [other({ group_token: null, blocked: { code: 'OLD_CNIC_IN_HR', text: 'HR has an employee with this CNIC.' }, confirm: { reasons: ['NAME_DIFFERS'], text: 'Check it.' } })] })
    openDialog()
    const item = await screen.findByRole('listitem')
    expect(item.textContent).toContain('HR has an employee with this CNIC.')
    expect(within(item).queryByRole('button')).toBeNull()
  })

  it('starts a group that has to be confirmed only after the box is ticked', async () => {
    const { sent } = stub({ rows: [other({ display_name: 'Rashid Ali', confirm: { reasons: ['NAME_DIFFERS'], text: 'The name on these punches is Rashid Ali.' } })] })
    const onStarted = openDialog()
    fireEvent.click(await screen.findByRole('button', { name: /Correct these punches/ }))
    const dialog = screen.getByRole('dialog', { name: 'Correct 141 punches?' })
    expect(dialog.textContent).toContain('The name on these punches is Rashid Ali.')
    expect(dialog.textContent).toContain('They were made on another machine: LF-ZONE-X-01 · serial ABC123 · user ID 1034. Name on these punches: Rashid Ali.')
    const start = within(dialog).getByRole('button', { name: 'Correct 141 punches' }) as HTMLButtonElement
    const box = () => screen.getByRole('checkbox', { name: 'I checked: this is the same person' }) as HTMLInputElement
    expect(start.disabled).toBe(true)
    fireEvent.submit(start.form as HTMLFormElement)
    expect(sent('/users/user-one/cnic-changes')).toHaveLength(0)
    // The tick is for one look at the group: going back takes it away.
    fireEvent.click(box())
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    fireEvent.click(screen.getByRole('button', { name: /Correct these punches/ }))
    expect(box().checked).toBe(false)
    fireEvent.click(box())
    fireEvent.click(screen.getByRole('button', { name: 'Correct 141 punches' }))
    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
    expect(sent('/users/user-one/cnic-changes')).toMatchObject([{ group_token: 'token-other', confirmed_same_person: true }])
  })

  it('sends no confirmation nobody gave, and says when another correction still runs', async () => {
    const { sent } = stub({ rows: [group()], start: () => response({ detail: { code: 'CNIC_CHANGE_RUNNING', message: 'x' } }, 409) })
    openDialog()
    fireEvent.click(await screen.findByRole('button', { name: /Correct these punches/ }))
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Correct 212 punches' }))
    expect((await screen.findByRole('alert')).textContent).toBe('Another correction of this person is still running. Wait until it has finished.')
    expect(sent('/users/user-one/cnic-changes')[0]).not.toHaveProperty('confirmed_same_person')
  })
})

describe('Past CNICs: a typed CNIC', () => {
  const look = async (cnic: string) => {
    fireEvent.change(await screen.findByRole('textbox', { name: 'Look for another CNIC' }), { target: { value: cnic } })
    fireEvent.click(screen.getByRole('button', { name: 'Look' }))
  }

  it('lists its groups and says what Oracle has, without the CNIC in an address', async () => {
    const { fetchMock, sent } = stub({
      found: () => response({ current_cnic_masked: '35202-1234567-1', rows: [
        group({ cnic_masked: '35202-1234900-4', total: 0, first_at: null, last_at: null, display_name: null, oracle_rows: 12 }),
        other({ cnic_masked: '35202-1234900-4', total: 7, oracle_rows: 12 }),
      ] }),
    })
    openDialog()
    await look('35202-1234900-4')
    expect(await screen.findByText('Oracle has 12 punches under this CNIC on all machines together.')).toBeTruthy()
    expect(sent('/past-cnics/lookup')).toEqual([{ cnic: '3520212349004' }])
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('1234900'))).toBe(false)
    expect(screen.getByRole('list', { name: 'Other machines' }).textContent).toContain('7 punches')
    // The dashboard knows none here, but Oracle may: it is asked about each punch.
    const here = screen.getByRole('list', { name: 'This machine' })
    expect(here.textContent).toContain('No punches known in the dashboard')
    fireEvent.click(within(here).getByRole('button', { name: 'Check in Oracle: under CNIC 35202-1234900-4' }))
    expect(screen.getByRole('dialog', { name: 'Correct the punches in Oracle?' }).textContent)
      .toContain('Oracle is asked about every punch of this person on this machine. The ones it has under CNIC 35202-1234900-4 move to this person’s current CNIC')
    // Back: what was found is still there. Typing another CNIC takes it away.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText(/Oracle has 12 punches/)).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Look for another CNIC' }), { target: { value: '35202' } })
    expect(screen.queryByText(/Oracle has 12 punches/)).toBeNull()
  })

  it('offers nothing to start when neither the dashboard nor Oracle has a punch under it', async () => {
    stub({ found: () => response({ rows: [group({ total: 0, first_at: null, last_at: null, display_name: null, oracle_rows: 0 })] }) })
    openDialog()
    await look('3520212349004')
    expect(await screen.findByText('Oracle has no punches under this CNIC on all machines together.')).toBeTruthy()
    expect(within(screen.getByRole('listitem')).queryByRole('button')).toBeNull()
  })

  it('asks for all 13 digits first, and says why a CNIC is refused', async () => {
    const { sent } = stub({ found: () => response({ detail: { code: 'CNIC_UNCHANGED', message: 'x' } }, 409) })
    openDialog()
    await look('35202')
    expect(screen.getByRole('alert').textContent).toBe('Type all 13 digits of the CNIC.')
    expect(sent('/past-cnics/lookup')).toHaveLength(0)
    await look('3520212345671')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This is the CNIC already saved for this person, so nothing changes.'))
  })
})

function Cards({ revision = 0 }: { revision?: number }) {
  return <CnicChangeProgress changes={useCnicChanges('connector-one', revision)} onOpenJob={() => {}} onOpenList={() => {}} />
}

describe('CNIC change cards: what is left in Oracle', () => {
  it('says it on the finished card once it is known, and opens Past CNICs for that person', async () => {
    const { state } = stub({ all: [job()], rows: [other()] })
    const view = render(<Cards />)
    expect(await screen.findByText('All 212 punches now carry the new CNIC.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Past CNICs of Hamid Khan' })).toBeNull()
    // Oracle was asked after the change finished: the same card is read again.
    state.all = [leftJob()]
    view.rerender(<Cards revision={1} />)
    const button = await screen.findByRole('button', { name: 'Past CNICs of Hamid Khan' }, { timeout: 7_000 })
    expect(screen.getByRole('article').textContent).toContain(`Corrected, more left in Oracle ${LEFT}`)
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog', { name: 'Past CNICs of Hamid Khan' })
    fireEvent.click(await within(dialog).findByRole('button', { name: /Correct these punches/ }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Correct 141 punches' })) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // The change that was started gets its own card.
    expect(screen.getAllByRole('article').some((card) => card.textContent?.includes('Queued'))).toBe(true)
  }, 12_000)

  it('says nothing when HR has an employee with the old CNIC, or it is not known', () => {
    const oracle = { new_cnic_in_hr: true, old_employee_days: 0, left_rows: 141, left_checked_at: null }
    expect(shownStatus(read(leftJob()))).toBe('LEFT_IN_ORACLE')
    expect(shownStatus(read(job({ oracle: { ...oracle, old_cnic_in_hr: true } })))).toBe('COMPLETED')
    expect(shownStatus(read(job({ oracle: { ...oracle, old_cnic_in_hr: null } })))).toBe('COMPLETED')
    expect(shownStatus(read(job()))).toBe('COMPLETED')
  })

  it('says how many punches Oracle is still asked about', () => {
    const counts = { total: 212, updated: 212, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 }
    expect(countsInWords(read(job({ status: 'RUNNING', counts: { ...counts, checking: 40 } })))).toEqual(['212 changed in Oracle', 'Checking 40 more punches in Oracle'])
    const only = read(job({ status: 'RUNNING', counts: { ...counts, total: 0, updated: 0, checking: 1 } }))
    expect(countsInWords(only)).toEqual(['Checking 1 punch in Oracle'])
    expect(countsSummary(only)).toBe('Checking 1 punch in Oracle')
  })
})

describe('Edit form: punches on other machines', () => {
  const show = async (value: 'UPDATE' | 'KEEP', total = 3) => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => response(String(input).endsWith('/cnic-change-preview')
      ? { punches: { total, in_oracle: total }, new_cnic_in_hr: true, old_cnic_in_hr: false, oracle_ready: true, other_devices: [], elsewhere: { punches: 141, machines: 2 } }
      : { oracle_ready: true })))
    render(<PastAttendanceBlock connectorId="connector-one" userKey="user-one" cnic="3520212345671" savedCnic="3520212345678" value={value} onChange={() => {}} />)
    return (await screen.findByText(/141 more punches/)).textContent
  }
  const same = '141 more punches under this CNIC are on other machines. This change does not move them: open Past CNICs… afterwards.'

  it('says that this change does not move them, also when none are saved here', async () => {
    expect(await show('UPDATE')).toBe(same)
    cleanup()
    expect(await show('UPDATE', 0)).toBe(same)
  })

  it('never names Past CNICs for a different person: it would move the punches to them', async () => {
    expect(await show('KEEP')).toBe('141 more punches under this CNIC are on other machines. This change does not move them.')
    expect(elsewhereWords({ punches: 1, machines: 1 }, true)).toBe('1 more punch under this CNIC is on another machine. This change does not move it: open Past CNICs… afterwards.')
  })
})
