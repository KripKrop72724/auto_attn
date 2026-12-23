import { describe, expect, it } from 'vitest'
import type { Device } from '../../types'
import { holdGroupWords, holdWords } from '../holdReasons'
import {
  attendanceTimeBounds, buildAttendanceQuery, customRangeError, deviceDivision, emptyFilters, expandConnectorIds,
  filterChips, filterNotes, filtersFromSearch, filtersQueryKey, FILTER_URL_KEYS, HOLD_FILTER_NAME, onlyUnsent, panelFilterCount, sameAddress,
  searchIntent, searchText, withCustomTimes, withHold, withHoldReview, withPerson, withRange, withSearch,
  writeFiltersToSearch, type AttendanceFilters,
} from './filters'

const filters = (overrides: Partial<AttendanceFilters> = {}): AttendanceFilters => ({ ...emptyFilters, ...overrides })
const now = new Date('2026-08-12T10:00:00Z')
const query = (overrides: Partial<AttendanceFilters>, options: Parameters<typeof buildAttendanceQuery>[1] = {}) =>
  buildAttendanceQuery(filters(overrides), { now, ...options })

const everything = filters({
  q: 'hamza qadir', division: 'life', device_ids: ['connector-one', 'connector-two'],
  people: [{ connector_id: 'connector-one', user_id: '259', name: 'Hamza Qadir', device_name: 'ZONE-LAHORE-01' }],
  range: 'custom', from_time: '2026-08-12T10:00', to_time: '2026-08-12T11:00',
  delivery_groups: ['not_matched', 'waiting'], ords_statuses: ['BLOCKED_IDENTITY'],
  identity: ['held_synced', 'named'], hold: ['decide', 'CNIC_CONFLICT'],
  punch: ['0', '1'], sources: ['LIVE', 'FULL_HISTORY'], clock: ['DRIFTED'],
  notify_statuses: ['FAILED', 'NOT_SENT'], manual: 'exclude',
})

describe('attendance filters: the request', () => {
  it('sends nothing for the default filters', () => {
    expect(query({}).toString()).toBe('')
  })

  it('sends the search text trimmed, and a CNIC only when it is complete', () => {
    expect(query({ q: '  hamza  ' }).get('q')).toBe('hamza')
    expect(query({ cnic: '3520212345671' }).get('cnic')).toBe('3520212345671')
    expect(query({ cnic: '35202' }).has('cnic')).toBe(false)
  })

  it('sends each exact person as machine and user ID', () => {
    const sent = query({ people: [
      { connector_id: 'connector-one', user_id: '259', name: 'Hamza Qadir' },
      { connector_id: 'connector-two', user_id: '04048' },
    ] })
    expect(sent.getAll('person')).toEqual(['connector-one:259', 'connector-two:04048'])
  })

  it('sends several machines, the division, and the replaced boards the page worked out', () => {
    expect(query({ device_ids: ['a', 'b'] }).getAll('device_id')).toEqual(['a', 'b'])
    expect(query({ device_ids: ['a'] }, { connectorIds: ['a', 'a-old'] }).getAll('device_id')).toEqual(['a', 'a-old'])
    expect(query({ division: 'life' }).get('division')).toBe('life')
    const many = Array.from({ length: 60 }, (_, index) => `connector-${index}`)
    expect(query({ device_ids: many }).getAll('device_id')).toHaveLength(50)
  })

  it('works out each date range when the request is made', () => {
    expect(Object.fromEntries(query({ range: 'today' }))).toEqual({
      from_time: '2026-08-11T19:00:00.000Z', to_time: '2026-08-12T19:00:00.000Z', to_exclusive: 'true',
    })
    expect(Object.fromEntries(query({ range: 'last24' }))).toEqual({ from_time: '2026-08-11T10:00:00.000Z' })
    expect(Object.fromEntries(query({ range: 'last7' }))).toEqual({ from_time: '2026-08-05T10:00:00.000Z' })
    // The chosen To minute is included whole: the bound is the next minute, exclusive.
    expect(Object.fromEntries(query({ range: 'custom', from_time: '2026-08-12T10:00', to_time: '2026-08-12T11:00' }))).toEqual({
      from_time: '2026-08-12T05:00:00.000Z', to_time: '2026-08-12T06:01:00.000Z', to_exclusive: 'true',
    })
    expect(attendanceTimeBounds('latest', { from_time: '', to_time: '' })).toEqual({ from_time: undefined, to_time: undefined, to_exclusive: undefined })
  })

  it('sends plain status groups and technical statuses under their own names', () => {
    const sent = query({ delivery_groups: ['sent', 'not_matched'], ords_statuses: ['BLOCKED_IDENTITY', 'FAILED_RETRYABLE'] })
    expect(sent.getAll('delivery_group')).toEqual(['sent', 'not_matched'])
    expect(sent.getAll('ords_status')).toEqual(['BLOCKED_IDENTITY', 'FAILED_RETRYABLE'])
  })

  it('keeps the one-click held filter on the parameter every server knows, and uses identity for the rest', () => {
    const held = query({ identity: ['held_synced'] })
    expect(held.get('unknown_synced_cnic')).toBe('true')
    expect(held.has('identity')).toBe(false)
    const mixed = query({ identity: ['held_synced', 'named'] })
    expect(mixed.has('unknown_synced_cnic')).toBe(false)
    expect(mixed.getAll('identity')).toEqual(['held_synced', 'named'])
    expect(query({ identity: ['saved'] }).getAll('identity')).toEqual(['saved'])
    for (const choice of ['synced', 'not_linked', 'unnamed'] as const) {
      expect(query({ identity: [choice] }).getAll('identity')).toEqual([choice])
    }
  })

  it('sends why a punch is held as groups or exact codes, and the stopped approvals apart', () => {
    expect(query({ hold: ['decide', 'CNIC_CONFLICT'] }).getAll('auto_release_skip')).toEqual(['decide', 'CNIC_CONFLICT'])
    const review = query({ hold_review: true })
    expect(review.get('auto_release_review')).toBe('true')
    expect(review.has('auto_release_skip')).toBe(false)
  })

  it('sends punch type, capture source, clock and phone choices, each repeated', () => {
    const sent = query({ punch: ['0', '1'], sources: ['LIVE', 'FULL_HISTORY'], clock: ['OK', 'DRIFTED'], notify_statuses: ['FAILED', 'NOT_SENT'] })
    expect(sent.getAll('punch')).toEqual(['0', '1'])
    expect(sent.getAll('source')).toEqual(['LIVE', 'FULL_HISTORY'])
    expect(sent.getAll('clock_quality')).toEqual(['OK', 'DRIFTED'])
    expect(sent.getAll('notify_status')).toEqual(['FAILED', 'NOT_SENT'])
  })

  it('asks for only manual sends, or for everything but them', () => {
    expect(Object.fromEntries(query({ manual: 'only' }))).toEqual({ forced: 'true' })
    expect(Object.fromEntries(query({ manual: 'exclude' }))).toEqual({ manual: 'exclude' })
  })

  it('never sends a parameter outside the agreed list', () => {
    const allowed = new Set([
      'q', 'cnic', 'person', 'division', 'device_id', 'from_time', 'to_time', 'to_exclusive', 'delivery_group',
      'ords_status', 'identity', 'unknown_synced_cnic', 'auto_release_skip', 'auto_release_review', 'punch', 'source',
      'clock_quality', 'notify_status', 'forced', 'manual',
    ])
    const sent = [
      buildAttendanceQuery({ ...everything, cnic: '' }, { now }),
      buildAttendanceQuery({ ...emptyFilters, cnic: '3520212345671', identity: ['held_synced'], hold_review: true, manual: 'only', range: 'today' }, { now }),
    ]
    sent.forEach((params) => [...params.keys()].forEach((key) => expect(allowed.has(key), key).toBe(true)))
  })

  it('treats a new person name or a moving time window as the same query, and any real change as a new one', () => {
    const one = filters({ range: 'last24', people: [{ connector_id: 'c', user_id: '1' }] })
    expect(filtersQueryKey({ ...one, people: [{ connector_id: 'c', user_id: '1', name: 'Hamza Qadir' }] })).toBe(filtersQueryKey(one))
    expect(filtersQueryKey({ ...one, q: 'x' })).not.toBe(filtersQueryKey(one))
    expect(filtersQueryKey({ ...one, cnic: '3520212345671' })).not.toBe(filtersQueryKey(one))
  })
})

describe('attendance filters: the page address', () => {
  it('writes nothing for the default filters and leaves other parameters alone', () => {
    expect(writeFiltersToSearch(emptyFilters).toString()).toBe('')
    expect(writeFiltersToSearch(emptyFilters, '?view=all-events&direct_run=abc').toString()).toBe('view=all-events&direct_run=abc')
  })

  it('round-trips every filter through the address', () => {
    const address = writeFiltersToSearch(everything, '?view=all-events')
    const back = filtersFromSearch(address)
    // The person's name is not written: only who they are.
    expect(back).toEqual({ ...everything, people: [{ connector_id: 'connector-one', user_id: '259' }] })
    expect(address.get('view')).toBe('all-events')
    expect(sameAddress(back, everything)).toBe(true)
  })

  it('reads every list back in the order it was chosen, the phone choices included', () => {
    // Ticked "Failed" first, then "Notified": the fixed order of the choices is the other way round.
    const chosen = filters({
      device_ids: ['connector-two', 'connector-one'], delivery_groups: ['waiting', 'sent'], identity: ['unnamed', 'saved'],
      punch: ['1', '0'], sources: ['LIVE_POLL', 'LIVE'], clock: ['DRIFTED', 'OK'], notify_statuses: ['FAILED', 'NOTIFIED'],
    })
    const back = filtersFromSearch(writeFiltersToSearch(chosen))
    expect(back).toEqual(chosen)
    expect(back.notify_statuses).toEqual(['FAILED', 'NOTIFIED'])
    // The page keeps what the address cannot hold (the CNIC) only while the two agree.
    expect(sameAddress({ ...chosen, cnic: '3520212345671' }, back)).toBe(true)
    expect(filtersQueryKey(back)).toBe(filtersQueryKey(chosen))
    // A status the page does not know, or one named twice, is still left out.
    expect(filtersFromSearch('?phone=FAILED&phone=NOPE&phone=FAILED&phone=PENDING').notify_statuses).toEqual(['FAILED', 'PENDING'])
  })

  it('round-trips the ranges, the stopped approvals and only manual sends', () => {
    for (const range of ['today', 'last24', 'last7'] as const) {
      expect(filtersFromSearch(writeFiltersToSearch(filters({ range }))).range).toBe(range)
    }
    const stopped = filters({ hold_review: true, manual: 'only', division: 'health' })
    expect(filtersFromSearch(writeFiltersToSearch(stopped))).toEqual(stopped)
  })

  it('replaces its own parameters and never the page\'s own', () => {
    const before = '?view=all-events&q=old&dev=gone&device_id=review-device&direct_run=run-1&force_run=run-2&release_job=job-1&user_key=key-1'
    const after = writeFiltersToSearch(filters({ q: 'new' }), before)
    expect(after.getAll('q')).toEqual(['new'])
    expect(after.has('dev')).toBe(false)
    for (const key of ['view', 'device_id', 'direct_run', 'force_run', 'release_job', 'user_key']) {
      expect(FILTER_URL_KEYS).not.toContain(key)
      expect(after.has(key), key).toBe(true)
    }
  })

  it('never writes a CNIC, or text that could be most of one', () => {
    const cnic = writeFiltersToSearch(filters({ cnic: '3520212345671', q: '' })).toString()
    expect(cnic).toBe('')
    // The owner's case: a machine name that ends in most of a CNIC.
    expect(writeFiltersToSearch(filters({ q: 'Hamza Qadir-352021234567' })).toString()).toBe('')
    expect(writeFiltersToSearch(filters({ q: '352021234' })).toString()).toBe('')
    expect(writeFiltersToSearch(filters({ people: [{ connector_id: 'c', user_id: '3520212345671' }] })).toString()).toBe('')
    // Ordinary text and user IDs are kept.
    expect(writeFiltersToSearch(filters({ q: 'hamza 259' })).get('q')).toBe('hamza 259')
    // No parameter is named after the CNIC either (reason codes aside, which are not CNICs).
    const address = writeFiltersToSearch({ ...everything, hold: ['decide'], cnic: '3520212345671' }).toString()
    expect(address).not.toMatch(/cnic/i)
    expect(address).not.toContain('3520212345671')
    expect(address).not.toContain('35202')
  })

  it('uses a CNIC found in an old address once and drops it from the address', () => {
    const read = filtersFromSearch('?q=35202-1234567-1')
    expect(read.cnic).toBe('3520212345671')
    expect(read.q).toBe('')
    expect(writeFiltersToSearch(read).toString()).toBe('')
  })

  it('ignores unknown values instead of failing', () => {
    const read = filtersFromSearch('?range=yesterday&status=sent&status=bogus&who=held_synced&who=x&div=other&clock=OK&clock=nope&phone=FAILED&phone=zzz&manual=maybe&punch=abc&punch=1&person=broken&person=c:7&code=lower&code=ACKED&why=decide&why=!')
    expect(read).toEqual(filters({
      delivery_groups: ['sent'], identity: ['held_synced'], clock: ['OK'], notify_statuses: ['FAILED'],
      punch: ['1'], people: [{ connector_id: 'c', user_id: '7' }], ords_statuses: ['ACKED'], hold: ['decide'],
    }))
  })

  it('never restores a custom range that runs backwards, or an empty one', () => {
    expect(filtersFromSearch('?range=custom&from=2026-08-12T12:00&to=2026-08-12T11:00')).toEqual(
      filters({ range: 'custom', from_time: '2026-08-12T12:00' }),
    )
    expect(filtersFromSearch('?range=custom').range).toBe('latest')
    expect(filtersFromSearch('?range=custom&from=not-a-time').range).toBe('latest')
  })
})

describe('attendance filters: search text', () => {
  it('reads 13 digits as a CNIC, with or without dashes', () => {
    expect(searchIntent('35202-1234567-1')).toEqual({ kind: 'cnic', cnic: '3520212345671' })
    expect(searchIntent(' 3520212345671 ')).toEqual({ kind: 'cnic', cnic: '3520212345671' })
  })

  it('holds back a number that may be a CNIC still being typed', () => {
    expect(searchIntent('35202-12')).toEqual({ kind: 'number', text: '35202-12' })
    expect(searchIntent('352021234567').kind).toBe('number')
    // Short numbers are user IDs; names and mixed text are plain text.
    expect(searchIntent('259')).toEqual({ kind: 'text', text: '259' })
    expect(searchIntent('04048').kind).toBe('text')
    expect(searchIntent('Hamza  Qadir')).toEqual({ kind: 'text', text: 'Hamza Qadir' })
    expect(searchIntent('Hamza Qadir-352021234567').kind).toBe('text')
    expect(searchIntent('r')).toEqual({ kind: 'short', text: 'r' })
    expect(searchIntent('   ')).toEqual({ kind: 'empty' })
  })

  it('turns a search into the text filter or the CNIC filter, never both', () => {
    const text = withSearch(filters({ cnic: '3520212345671' }), 'hamza')
    expect([text.q, text.cnic]).toEqual(['hamza', ''])
    const cnic = withSearch(filters({ q: 'hamza' }), '35202-1234567-1')
    expect([cnic.q, cnic.cnic]).toEqual(['', '3520212345671'])
    expect(searchText(cnic)).toBe('35202-1234567-1')
    expect(searchText(text)).toBe('hamza')
    const cleared = withSearch(cnic, '')
    expect([cleared.q, cleared.cnic]).toEqual(['', ''])
    // The same search again changes nothing, so the list is not reloaded.
    expect(withSearch(text, ' hamza ')).toBe(text)
  })

  it('makes a picked person the exact filter and clears the typed text', () => {
    const base = filters({ q: 'hamza', people: [{ connector_id: 'a', user_id: '1' }] })
    const picked = withPerson(base, { connector_id: 'b', user_id: '259', name: 'Hamza Qadir' })
    expect(picked.q).toBe('')
    expect(picked.people).toEqual([{ connector_id: 'b', user_id: '259', name: 'Hamza Qadir' }])
    const added = withPerson(base, { connector_id: 'b', user_id: '259' }, true)
    expect(added.people.map((person) => person.user_id)).toEqual(['1', '259'])
    // The same person twice is one filter.
    expect(withPerson(added, { connector_id: 'b', user_id: '259' }, true).people).toHaveLength(2)
  })
})

describe('attendance filters: choices that depend on each other', () => {
  it('keeps "why held" and "stopped after approval" apart', () => {
    const skipped = withHold(filters({ hold_review: true }), 'decide', true)
    expect([skipped.hold, skipped.hold_review]).toEqual([['decide'], false])
    const stopped = withHoldReview(skipped, true)
    expect([stopped.hold, stopped.hold_review]).toEqual([[], true])
    expect(withHold(skipped, 'decide', false).hold).toEqual([])
  })

  it('starts a custom range from today and never leaves an empty one selected', () => {
    const today = { from: '2026-08-12T00:00', to: '2026-08-12T23:59' }
    const custom = withRange(filters({ range: 'today' }), 'custom', today)
    expect([custom.range, custom.from_time, custom.to_time]).toEqual(['custom', today.from, today.to])
    expect(withRange(custom, 'last7', today)).toEqual(filters({ range: 'last7' }))
    const half = withCustomTimes(custom, '', today.to)
    expect([half.range, half.from_time, half.to_time]).toEqual(['custom', '', today.to])
    expect(withCustomTimes(half, '', '').range).toBe('latest')
    expect(customRangeError('2026-08-12T12:00', '2026-08-12T11:00')).toMatch(/From time must be earlier/)
    expect(customRangeError('2026-08-12T10:00', '')).toBe('')
  })

  it('explains choices that cannot fit together, in one line each', () => {
    expect(filterNotes(emptyFilters)).toEqual([])
    expect(filterNotes(filters({ identity: ['held_synced'] }))).toEqual([])
    expect(filterNotes(filters({ identity: ['held_synced', 'saved'] }))[0]).toMatch(/never fit the same punch/)
    expect(filterNotes(filters({ identity: ['synced', 'held_synced'] }))[0]).toMatch(/already includes the held ones/)
    expect(filterNotes(filters({ identity: ['named', 'unnamed'] }))[0]).toMatch(/match every punch/)
    expect(filterNotes(filters({ identity: ['saved', 'named'] }))[0]).toMatch(/joined with “or”/)
    expect(filterNotes(filters({ identity: ['held_synced'], delivery_groups: ['sent'] }))[0]).toMatch(/“Held” status is not ticked/)
    expect(filterNotes(filters({ identity: ['held_synced'], delivery_groups: ['sent', 'not_matched'] }))).toEqual([])
    expect(filterNotes(filters({ hold: ['decide'], ords_statuses: ['ACKED'] }))).toEqual([
      `“${HOLD_FILTER_NAME}” only fits punches that are still held, but the ticked technical status is not a held one. Nothing can match.`,
    ])
    expect(filterNotes(filters({ hold_review: true, ords_statuses: ['BLOCKED_IDENTITY'] }))).toEqual([])
    expect(filterNotes(filters({ delivery_groups: ['sent'], ords_statuses: ['ACKED'] }))[0]).toMatch(/must fit both/)
  })
})

describe('attendance filters: what a filter can and cannot list', () => {
  it('names the automatic-release filter for what it lists, never with the words of a row\'s own line', () => {
    const labels = filterChips(filters({ hold: ['fix', 'CNIC_MISSING'], hold_review: false })).map((chip) => chip.label)
    expect(labels).toEqual([`Automatic release: ${holdGroupWords('FIX').title}`, `Automatic release: ${holdWords('CNIC_MISSING').title}`])
    expect(labels.join(' ')).not.toMatch(/Why held/)
    expect(HOLD_FILTER_NAME).not.toMatch(/Why held/i)
  })

  it('says where every punch that waits for a fix in Users is listed, when the automatic-release filter is asked for them', () => {
    // The automatic release never checks a punch whose machine user has no CNIC: its filter cannot list them.
    for (const value of ['fix', 'CNIC_MISSING', 'UNKNOWN_USER']) {
      const [note] = filterNotes(filters({ hold: [value] }))
      expect(note).toContain('lists only the punches the automatic release has checked')
      expect(note).toContain('Status “Held” with Identity “CNIC not linked”')
    }
    expect(filterNotes(filters({ hold: ['decide'] }))).toEqual([])
    expect(filterNotes(filters({ hold: ['any'] }))).toEqual([])
    expect(filterNotes(filters({ hold_review: true }))).toEqual([])
  })

  it('says so when a person chip narrows a typed search, or sits on another machine than the ones chosen', () => {
    const hamza = { connector_id: 'connector-one', user_id: '259', name: 'Hamza Qadir', device_name: 'ZONE-LAHORE-01' }
    expect(filterNotes(filters({ people: [hamza] }))).toEqual([])
    expect(filterNotes(filters({ people: [hamza], q: 'sana' }))).toEqual([
      'The search looks only inside the punches of Hamza Qadir · user 259 · ZONE-LAHORE-01. Remove that chip to search everyone.',
    ])
    expect(filterNotes(filters({ people: [hamza], cnic: '3520212345671' }))[0]).toMatch(/Remove that chip to search everyone/)
    expect(filterNotes(filters({ people: [hamza, { connector_id: 'connector-two', user_id: '7' }], q: 'sana' }))[0]).toContain('of 2 chosen people')
    expect(filterNotes(filters({ people: [hamza], device_ids: ['connector-two'] }), true)).toEqual([
      'Hamza Qadir · user 259 · ZONE-LAHORE-01 is on another machine than the one chosen. Nothing can match: remove one of the two.',
    ])
    expect(filterNotes(filters({ people: [hamza], device_ids: ['connector-two', 'connector-one'] }), true)).toEqual([])
  })

  it('knows when no sent punch can be in the list, so the count is also what "select all" takes', () => {
    expect(onlyUnsent(emptyFilters)).toBe(false)
    expect(onlyUnsent(filters({ q: 'hamza' }))).toBe(false)
    expect(onlyUnsent(filters({ identity: ['held_synced'] }))).toBe(true)
    expect(onlyUnsent(filters({ identity: ['held_synced', 'named'] }))).toBe(false)
    expect(onlyUnsent(filters({ hold: ['decide'] }))).toBe(true)
    expect(onlyUnsent(filters({ hold_review: true }))).toBe(true)
    expect(onlyUnsent(filters({ delivery_groups: ['not_matched', 'waiting'] }))).toBe(true)
    expect(onlyUnsent(filters({ delivery_groups: ['not_matched', 'sent'] }))).toBe(false)
  })
})

describe('attendance filters: chips', () => {
  const context = {
    deviceName: (id: string) => ({ 'connector-one': 'ZONE-LAHORE-01', 'connector-two': 'ZONE-LAHORE-02' } as Record<string, string>)[id],
    replacedBoards: (id: string) => id === 'connector-one' ? 1 : 0,
    notifyLabel: (status: string) => status === 'FAILED' ? 'Failed' : 'Not sent',
  }

  it('names every filter in force in plain words', () => {
    const labels = filterChips({ ...everything, cnic: '' }, context).map((chip) => chip.label)
    expect(labels).toEqual([
      'Search: “hamza qadir”',
      'Hamza Qadir · user 259 · ZONE-LAHORE-01',
      'Life machines',
      'Machine: ZONE-LAHORE-01 and 1 replaced board',
      'Machine: ZONE-LAHORE-02',
      'From 12 Aug 2026, 10:00 PKT',
      'To 12 Aug 2026, 11:00 PKT',
      'Status: Held',
      'Status: Waiting to be sent',
      'Technical status: Blocked identity',
      'Identity: Held · CNIC on synced user',
      'Identity: Name saved with the punch',
      `Automatic release: ${holdGroupWords('DECIDE').title}`,
      `Automatic release: ${holdWords('CNIC_CONFLICT').title}`,
      'Punch: Check in',
      'Punch: Check out',
      'Capture: Live capture',
      'Capture: Full history',
      'Clock drifted',
      'Phone: Failed',
      'Phone: Not sent',
      'Without manual sends',
    ])
    expect(panelFilterCount(everything)).toBe(15)
  })

  it('shows the CNIC in full, a person without a known name, and many machines as one chip', () => {
    expect(filterChips(filters({ cnic: '3520212345671' })).map((chip) => chip.label)).toEqual(['CNIC 35202-1234567-1'])
    expect(filterChips(filters({ people: [{ connector_id: 'connector-two', user_id: '7' }] }), context)[0].label).toBe('User 7 · ZONE-LAHORE-02')
    const many = filterChips(filters({ device_ids: ['a', 'b', 'c', 'd', 'e'] }))
    expect(many.map((chip) => chip.label)).toEqual(['5 machines'])
    expect(many[0].remove(filters({ device_ids: ['a', 'b', 'c', 'd', 'e'] })).device_ids).toEqual([])
    expect(filterChips(filters({ range: 'today' }))[0].label).toBe('Range: Today (Pakistan time)')
    expect(filterChips(filters({ hold_review: true, manual: 'only', hold: [] })).map((chip) => chip.label)).toEqual([
      'Automatic release: Stopped after approval', 'Only manual sends',
    ])
    expect(filterChips(filters({ hold: ['any'] }))[0].label).toBe('Automatic release: Any reason')
  })

  it('removes exactly its own filter', () => {
    let current = { ...everything, cnic: '' }
    const start = filterChips(current, context).length
    for (let left = start; left > 0; left -= 1) {
      const chips = filterChips(current, context)
      expect(chips).toHaveLength(left)
      current = chips[0].remove(current)
    }
    expect(current).toEqual(emptyFilters)
  })
})

describe('attendance filters: machines', () => {
  const device = (connector_id: string, overrides: Partial<Device> = {}) => ({
    connector_id, display_name: connector_id.toUpperCase(), zone_id: 'ZONE', zkt: { serial: `SN-${connector_id}` }, ...overrides,
  }) as Device

  it('reads Life and Health from the machine name', () => {
    expect(deviceDivision({ display_name: 'LF-ZONE-MIRPUR-01', zone_id: 'x' })).toBe('life')
    expect(deviceDivision({ display_name: 'lf_zone_swat_02', zone_id: 'x' })).toBe('life')
    expect(deviceDivision({ display_name: 'ZONE-LAHORE-01', zone_id: 'x' })).toBe('health')
    expect(deviceDivision({ display_name: 'LFT-TOWER', zone_id: 'x' })).toBe('health')
  })

  it('adds replaced boards to the chosen machines without ever passing the limit', () => {
    const fleet = [
      device('a'), device('a-old', { is_spare: true, zkt: { serial: 'SN-a' } as Device['zkt'] }),
      device('b'), device('b-old', { is_spare: true, display_name: 'B', zkt: null }),
    ]
    expect(expandConnectorIds(fleet, ['a', 'b'])).toEqual(['a', 'b', 'a-old', 'b-old'])
    expect(expandConnectorIds(fleet, [])).toEqual([])
    const many = Array.from({ length: 50 }, (_, index) => device(`m${index}`))
    const chosen = many.map((item) => item.connector_id)
    const spare = device('m0-old', { is_spare: true, zkt: { serial: 'SN-m0' } as Device['zkt'] })
    // Fifty chosen machines fill the request: no replaced board pushes a chosen one out.
    expect(expandConnectorIds([...many, spare], chosen)).toEqual(chosen)
  })
})
