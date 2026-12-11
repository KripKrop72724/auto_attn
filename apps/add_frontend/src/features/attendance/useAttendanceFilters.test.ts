import { act, cleanup, renderHook } from '@testing-library/react'
import { createElement, type ReactNode } from 'react'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it } from 'vitest'
import { carriesDigitRun, readUrlValues, TYPING_DEBOUNCE_MS, writeUrlValues } from '../../lib/urlState'
import { msUntilNextPktMidnight, pktPresetRange } from '../../lib/pktDates'
import { CLEARED, FILTER_SCHEMA, listParams, moreFiltersCount, narrowed, readView, rewriteLegacySearch, summaryParams, urlSearchText, useAttendanceFilters, type FilterValues } from './useAttendanceFilters'

const base = readUrlValues(FILTER_SCHEMA, '') as FilterValues
// Node's TZ (no @types/node in this project): changing it changes the zone for new Dates.
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env
const originalTz = env.TZ

describe('attendance filters in the address', () => {
  afterEach(() => { env.TZ = originalTz })

  it('round-trips every filter through the URL and keeps other keys', () => {
    const filters: FilterValues = {
      ...base, when: 'custom', from: '2026-11-01', to: '2026-11-04', device: ['a', 'b'], status: ['not_matched', 'waiting'],
      type: 'in', by_admin: true, phone: ['failed'], time: 'wrong', arrived: 'later', no_id: true, machine_match: true, why: 'hr', event: 12,
    }
    const search = writeUrlValues(FILTER_SCHEMA, '?division=life&force_run=x', filters)
    expect(search).not.toMatch(/cnic|password|reason|confirmation/i)
    expect(readUrlValues(FILTER_SCHEMA, search)).toEqual(filters)
    expect(new URLSearchParams(search).get('division')).toBe('life')
    expect(new URLSearchParams(search).get('force_run')).toBe('x')
    // Defaults are not written; unknown values read as the default.
    expect(writeUrlValues(FILTER_SCHEMA, '', base)).toBe('')
    expect(readUrlValues(FILTER_SCHEMA, '?status=bogus,sent&when=24h').status).toEqual(['sent'])
    expect(readUrlValues(FILTER_SCHEMA, '?when=24h').when).toBe('today')
    // The cause filter takes a group only: never a code, a name or digits.
    expect(readUrlValues(FILTER_SCHEMA, '?why=review&when=all')).toMatchObject({ why: 'review', when: 'all' })
    expect(readUrlValues(FILTER_SCHEMA, '?why=CNIC_CONFLICT').why).toBe('')
    expect(writeUrlValues(FILTER_SCHEMA, '?why=fix', { why: '' })).toBe('')
  })

  it('rewrites old links once and reads the tab and tool', () => {
    expect(rewriteLegacySearch('?view=all-events&direct_run=r')).toBe('?view=checkins&direct_run=r')
    expect(rewriteLegacySearch('?view=needs-review&device_id=c&user_key=u&force_run=f')).toBe('?view=fix-tools&device_id=c&force_run=f&tool=held-staff')
    expect(rewriteLegacySearch('?view=release-history&release_job=j')).toBe('?view=fix-tools&release_job=j&tool=history&kind=old-release')
    expect(rewriteLegacySearch('?view=fix-tools&tool=history')).toBeNull()
    expect(readView('?view=needs-review')).toEqual({ view: 'fix-tools', tool: 'held-staff' })
    expect(readView('?view=fix-tools&tool=nope')).toEqual({ view: 'fix-tools', tool: '' })
    expect(readView('')).toEqual({ view: 'checkins', tool: '' })
  })

  it('sends a 13-digit search as a CNIC and anything else as text', () => {
    const now = Date.parse('2026-11-06T05:00:00Z')
    const cnic = listParams(base, 'all', '35202-1234567-1', now)
    expect(cnic.get('cnic')).toBe('3520212345671')
    expect(cnic.get('q')).toBeNull()
    const short = listParams(base, 'all', '1007', now)
    expect(short.get('q')).toBe('1007')
    expect(short.get('cnic')).toBeNull()
    // Spaces instead of dashes are still a CNIC; 12 digits are not.
    expect(listParams(base, 'all', ' 35202 1234567 1 ', now).get('cnic')).toBe('3520212345671')
    const cut = listParams(base, 'all', '352021234567', now)
    expect(cut.get('cnic')).toBeNull()
    expect(cut.get('q')).toBe('352021234567')
  })

  it('sends a name search and the CNIC-on-the-machine flag together, unchanged', () => {
    const now = Date.parse('2026-11-06T05:00:00Z')
    const sent = listParams({ ...base, machine_match: true }, 'all', 'Zain Qadir', now)
    expect(sent.get('q')).toBe('Zain Qadir')
    expect(sent.get('unknown_synced_cnic')).toBe('true')
    // The flag alone adds nothing else (no status the server would have to square with it).
    expect(sent.getAll('ords_status')).toEqual([])
    expect(sent.getAll('delivery_group')).toEqual([])
    expect(listParams(base, 'all', 'Zain Qadir', now).has('unknown_synced_cnic')).toBe(false)
  })

  it('asks for the check-ins of one cause by its group, and the stopped ones by their own flag', () => {
    const now = Date.parse('2026-11-06T05:00:00Z')
    const decide = listParams({ ...base, why: 'decide' }, 'all', '', now)
    expect(decide.getAll('auto_release_skip')).toEqual(['decide'])
    expect(decide.has('auto_release_review')).toBe(false)
    const review = listParams({ ...base, why: 'review' }, 'all', '', now)
    expect(review.get('auto_release_review')).toBe('true')
    expect(review.has('auto_release_skip')).toBe(false)
    const none = listParams(base, 'all', '', now)
    expect(none.has('auto_release_skip') || none.has('auto_release_review')).toBe(false)
    expect(moreFiltersCount({ ...base, why: 'decide', machine_match: true })).toBe(2)
    expect(narrowed({ ...base, why: 'wait' }, '')).toBe(true)
    expect(CLEARED.why).toBe('')
  })

  it('sends no dates at all for All dates, and never asks for all-time totals', () => {
    const now = Date.parse('2026-11-06T05:00:00Z')
    const all = listParams({ ...base, when: 'all' }, 'health', '', now)
    expect(all.has('from_time')).toBe(false)
    expect(all.has('to_time')).toBe(false)
    expect(all.has('to_exclusive')).toBe(false)
    expect(all.get('division')).toBe('health')
    expect(all.get('limit')).toBe('100')
    const range = pktPresetRange('all', now)
    expect(range.label).toBe('All dates')
    // Over the 31-day limit, so the page shows its "pick a shorter range" note instead of totals.
    expect(range.days).toBeGreaterThan(31)
    expect(summaryParams({ ...base, when: 'all' }, 'all', now).has('from_time')).toBe(false)
  })

  it('sends Today with only a start, Yesterday and picked dates with an exclusive end', () => {
    const now = Date.parse('2026-11-06T05:00:00Z')
    const today = listParams(base, 'life', '', now)
    expect(today.get('from_time')).toBe('2026-11-05T19:00:00.000Z')
    expect(today.get('to_time')).toBeNull()
    expect(today.get('division')).toBe('life')
    expect(today.get('notify_summary')).toBe('false')
    const yesterday = listParams({ ...base, when: 'yesterday' }, 'all', '', now)
    expect(yesterday.get('from_time')).toBe('2026-11-04T19:00:00.000Z')
    expect(yesterday.get('to_time')).toBe('2026-11-05T19:00:00.000Z')
    expect(yesterday.get('to_exclusive')).toBe('true')
    const picked = summaryParams({ ...base, when: 'custom', from: '2026-11-01', to: '2026-11-04', device: ['a'] }, 'all', now)
    expect(picked.get('from_time')).toBe('2026-10-31T19:00:00.000Z')
    expect(picked.get('to_time')).toBe('2026-11-04T19:00:00.000Z')
    expect(picked.getAll('device_id')).toEqual(['a'])
    expect(pktPresetRange('7d', now).label).toBe('31 Oct – 6 Nov')
    expect(pktPresetRange('custom', now, '2026-10-01', '2026-11-04').days).toBe(35)
  })

  it.each(['UTC', 'America/New_York', 'Asia/Karachi'])('moves Today at Pakistan midnight whatever the browser time zone (%s)', (zone) => {
    env.TZ = zone
    // 23:59 in Pakistan on 6 Nov is 18:59 UTC.
    const beforeMidnight = Date.parse('2026-11-06T18:59:00Z')
    expect(pktPresetRange('today', beforeMidnight).from_time).toBe('2026-11-05T19:00:00.000Z')
    expect(msUntilNextPktMidnight(beforeMidnight)).toBe(60_000)
    const after = beforeMidnight + 60_000
    expect(pktPresetRange('today', after).from_time).toBe('2026-11-06T19:00:00.000Z')
    expect(pktPresetRange('today', after).label).toMatch(/^Today · Sat 7 Nov$/)
  })
})

describe('the search box and the page address', () => {
  afterEach(cleanup)
  const now = Date.parse('2026-11-06T05:00:00Z')
  const typing = () => renderHook(() => ({ page: useAttendanceFilters(), location: useLocation() }), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(MemoryRouter, { initialEntries: ['/attendance?when=all&machine_match=1'] }, children),
  })
  const type = async (hook: ReturnType<typeof typing>, value: string) => {
    act(() => hook.result.current.page.setSearch(value))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, TYPING_DEBOUNCE_MS + 60)) })
  }

  // A name as it is saved on a machine, with a CNIC (whole or cut off) typed onto it.
  it.each([
    'Zain Qadir-611017654321',
    'Zain Qadir 61101-7654321-9',
    'zain 6110176543219',
    '61101.7654321.9',
    '61101  7654321  9',
    'Zain Qadir S61101/76543',
    '611017654321',
  ])('searches "%s" on the server but keeps it out of the page address', async (typed) => {
    const hook = typing()
    await type(hook, typed)
    const address = hook.result.current.location.search
    expect(address).toBe('?when=all&machine_match=1')
    expect(address).not.toMatch(/\d{3}|cnic/i)
    // The box keeps the text and the list request still carries it.
    expect(hook.result.current.page.search).toBe(typed)
    const sent = listParams(hook.result.current.page.filters, 'all', hook.result.current.page.search, now)
    expect(sent.get('q')).toBe(typed.trim())
    expect(sent.get('unknown_synced_cnic')).toBe('true')
  })

  it('still keeps a name, an Employee ID or a place in the address', async () => {
    const hook = typing()
    for (const [typed, written] of [['Zain Qadir', 'q=Zain+Qadir'], ['Zain 10072', 'q=Zain+10072'], ['1007', 'q=1007'], ['Building 9 Device 3', 'q=Building+9+Device+3']]) {
      await type(hook, typed)
      expect(hook.result.current.location.search).toContain(written)
    }
    // Typing digits onto a name that is already in the address takes the name out again.
    await type(hook, 'Zain Qadir')
    expect(hook.result.current.location.search).toContain('q=Zain+Qadir')
    await type(hook, 'Zain Qadir-611017654321')
    expect(hook.result.current.location.search).toBe('?when=all&machine_match=1')
    expect(hook.result.current.page.search).toBe('Zain Qadir-611017654321')
  })

  it('knows which search text may be kept', () => {
    expect(urlSearchText('  Zain Qadir ')).toBe('Zain Qadir')
    expect(urlSearchText('Zain 10072')).toBe('Zain 10072')
    expect(urlSearchText('Zain Qadir-611017654321')).toBe('')
    expect(urlSearchText('35202-1234567-1')).toBe('')
    expect(urlSearchText('35202 1234567 1')).toBe('')
    expect(urlSearchText('')).toBe('')
    // Six digits or more, with anything but letters between them.
    expect(carriesDigitRun('Zain 61101-76')).toBe(true)
    expect(carriesDigitRun('61101.7654321.9')).toBe(true)
    expect(carriesDigitRun('Zain 10072')).toBe(false)
    expect(carriesDigitRun('Building 9 Device 3, floor 12, room 4')).toBe(false)
  })
})
