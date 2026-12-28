import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../api'
import {
  decideCnicChange, explainCnicChangeError, fetchCnicChange, fetchCnicChangeSummary, listCnicChanges,
  listPastCnics, normalizeCnicChangeJob, normalizeCnicChangeList, normalizeCnicChangePreview, normalizeCnicChangeSummary,
  normalizePastCnics, ORACLE_NOT_READY_TEXT, oracleNotReadyWords, PAST_ATTENDANCE_NOT_NOW_TEXT, PAST_ATTENDANCE_OFF_TEXT, pauseCnicChange,
  lookUpPastCnic, previewCnicChange, resumeCnicChange, retryCnicChange, startManualCnicChange,
} from './cnicChangeApi'

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})

function stubFetch(body: unknown = {}) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response(body))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}
const call = (fetchMock: ReturnType<typeof stubFetch>, index = 0) => {
  const [input, init] = fetchMock.mock.calls[index]
  return { path: String(input), method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined }
}

describe('CNIC change API', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('reads every text exactly as the dashboard sent it: a CNIC is never starred here', () => {
    const job = normalizeCnicChangeJob({
      job_id: 'job-one', status: 'RUNNING', device_name: 'LF-ZONE-SWAT-01', terminal_serial: 'CQZ7230760001',
      old_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1',
      status_text: 'Moving the punches of 35202-1234567-8', detail_text: 'Hamid-3520212345678 (old)',
      decided_by: 'admin', created_by: 'admin',
      user: { user_key: 'user-1', user_id: '1034', display_name: 'Hamid-3520212345678' },
      waiting: { code: 'ORDS_BUSY', text: 'Oracle is busy with 3520212345678.' },
    })
    expect(job).toMatchObject({
      terminal_serial: 'CQZ7230760001',
      old_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1',
      status_text: 'Moving the punches of 35202-1234567-8', detail_text: 'Hamid-3520212345678 (old)',
      user: { user_id: '1034', display_name: 'Hamid-3520212345678' },
      waiting: { code: 'ORDS_BUSY', text: 'Oracle is busy with 3520212345678.' },
    })
    expect(JSON.stringify(job)).not.toContain('*')
    // An older server still sends stars: they are passed on as they came, too.
    expect(normalizeCnicChangeJob({ job_id: 'job-two', old_cnic_masked: '*****-****567-8' })?.old_cnic_masked).toBe('*****-****567-8')
    // A machine named as a bare text in the preview keeps its digits.
    expect(normalizeCnicChangePreview({ total: 1, other_devices: ['BLD9-3520212345678'] }).other_devices)
      .toEqual([{ connector_id: null, device_name: 'BLD9-3520212345678' }])
  })

  it('reads a job that has only its id, and works out what it can do from the status', () => {
    const job = normalizeCnicChangeJob({ job_id: 'job-one', status: 'WAITING_ORACLE' })
    expect(job).toMatchObject({
      job_id: 'job-one', status: 'WAITING_ORACLE', status_text: '', waiting: null, from_date: null,
      counts: { total: 0, updated: 0, already: 0, not_sent_yet: 0, attention: 0, remaining: 0 },
      oracle: { new_cnic_in_hr: null, old_cnic_in_hr: null, old_employee_days: 0 },
      can: { decide: false, pause: true, resume: false, retry: true },
    })
    expect(normalizeCnicChangeJob({ status: 'RUNNING' })).toBeNull()
    expect(normalizeCnicChangeJob(null)).toBeNull()
  })

  it('keeps the server\'s own permissions, bounds the progress and keeps the full CNIC in every text', () => {
    const job = normalizeCnicChangeJob({
      job_id: 'job-one', status: 'RUNNING', progress_percent: 140, old_cnic_masked: '35202-1234567-8',
      detail_text: 'Moving 3520212345678', user: { user_key: 'user-1', user_id: '1034', display_name: 'Hamid 3520212345678' },
      counts: { total: 10, updated: 4 }, can: { pause: false },
    })
    expect(job?.progress_percent).toBe(100)
    expect(job?.can).toEqual({ decide: false, pause: false, resume: false, retry: false })
    expect(job?.counts.remaining).toBe(6)
    expect(job?.old_cnic_masked).toBe('35202-1234567-8')
    expect(job?.detail_text).toBe('Moving 3520212345678')
    expect(job?.user.display_name).toBe('Hamid 3520212345678')
  })

  it('reads the preview whether its numbers are flat or grouped', () => {
    const flat = normalizeCnicChangePreview({
      total: 212, in_oracle: 208, first_at: '2026-03-03T04:00:00Z', last_at: '2026-12-01T04:00:00Z',
      new_cnic_in_hr: false, old_cnic_in_hr: null, oracle_ready: true,
      other_devices: [{ connector_id: 'c2', device_name: 'LF-ZONE-SWAT-02' }, 'BLD9-01', { connector_id: 'c3' }],
    })
    expect(flat).toMatchObject({ total: 212, in_oracle: 208, new_cnic_in_hr: false, old_cnic_in_hr: null, oracle_ready: true })
    expect(flat.other_devices.map((item) => item.device_name)).toEqual(['LF-ZONE-SWAT-02', 'BLD9-01'])
    const grouped = normalizeCnicChangePreview({
      punches: { total: 3, in_oracle: 1, first_at: '2026-03-03T04:00:00Z' }, oracle: { new_cnic_in_hr: true, ready: false },
    })
    expect(grouped).toMatchObject({ total: 3, in_oracle: 1, new_cnic_in_hr: true, oracle_ready: false, other_devices: [], same_cnic: null })
    // What the dashboard sends today: the machines as plain names, and no same_cnic.
    const today = normalizeCnicChangePreview({
      total: 0, in_oracle: 0, first_at: null, last_at: null, new_cnic_in_hr: null, old_cnic_in_hr: null,
      other_devices: ['LF-ZONE-SWAT-02'], oracle_ready: true,
    })
    expect(today).toMatchObject({ total: 0, same_cnic: null, other_devices: [{ connector_id: null, device_name: 'LF-ZONE-SWAT-02' }] })
    expect(normalizeCnicChangePreview({ total: 0, same_cnic: true }).same_cnic).toBe(true)
  })

  it('refuses a preview without a punch count: it must never read as "no punches"', () => {
    expect(() => normalizeCnicChangePreview(undefined)).toThrow(ApiError)
    expect(() => normalizeCnicChangePreview({ ok: true })).toThrow(ApiError)
    expect(() => normalizeCnicChangePreview({ total: '0' })).toThrow(ApiError)
  })

  it('reads a list under the key the dashboard sends (rows, with next_cursor), and under items or jobs', () => {
    const one = { job_id: 'job-one', status: 'RUNNING' }
    // The route (zk_add/cnic_change_api.py) answers {rows, next_cursor}; the
    // engine behind it (cnic_change.py list_jobs) names the same list `items`.
    expect(normalizeCnicChangeList({ rows: [one, { nope: true }], next_cursor: '41' })).toEqual({ rows: [expect.objectContaining({ job_id: 'job-one' })], next_cursor: '41' })
    expect(normalizeCnicChangeList({ items: [one, { nope: true }], next_cursor: '41' })).toMatchObject({ rows: [{ job_id: 'job-one' }], next_cursor: '41' })
    expect(normalizeCnicChangeList({ rows: [one] }).rows).toHaveLength(1)
    expect(normalizeCnicChangeList({ jobs: [one] }).rows).toHaveLength(1)
    expect(normalizeCnicChangeList([one]).rows).toHaveLength(1)
    expect(normalizeCnicChangeList({ items: [], next_cursor: null })).toEqual({ rows: [], next_cursor: null })
  })

  it('refuses a list it cannot read: an unknown shape is an error, never "nothing here"', async () => {
    expect(() => normalizeCnicChangeList({ changes: [{ job_id: 'job-one' }] })).toThrow(ApiError)
    expect(() => normalizeCnicChangeList({ items: 'none' })).toThrow(ApiError)
    expect(() => normalizeCnicChangeList(null)).toThrow(ApiError)
    expect(() => normalizePastCnics({ groups_by_cnic: [] })).toThrow(ApiError)
    expect(() => normalizePastCnics('nothing')).toThrow(ApiError)

    stubFetch({ data: [{ job_id: 'job-one', status: 'RUNNING' }] })
    await expect(listCnicChanges({ connectorId: 'connector-one' })).rejects.toMatchObject({ status: 502 })
    await expect(listPastCnics('connector-one', 'user-one')).rejects.toMatchObject({ status: 502 })
  })

  it('reads the unfinished earlier change the preview carries (active_job)', () => {
    // The preview answer of zk_add/cnic_change_api.py.
    const answer = {
      current_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-1',
      punches: { total: 0, in_oracle: 0, first_at: null, last_at: null },
      oracle_ready: true, new_cnic_in_hr: true, old_cnic_in_hr: false, other_devices: [],
      active_job: {
        job_id: 'job-early', status: 'PAUSED', old_cnic_masked: '35202-1234111-2', new_cnic_masked: '35202-1234567-8',
        counts: { total: 212, updated: 120, already: 2, not_sent_yet: 2, attention: 0, remaining: 88 },
      },
    }
    const preview = normalizeCnicChangePreview(answer)
    expect(preview.total).toBe(0)
    expect(preview.active_job).toMatchObject({
      job_id: 'job-early', status: 'PAUSED', old_cnic_masked: '35202-1234111-2', new_cnic_masked: '35202-1234567-8',
      counts: { total: 212, remaining: 88 },
    })
    expect(normalizeCnicChangePreview({ ...answer, active_job: null }).active_job).toBeNull()
    expect(normalizeCnicChangePreview({ total: 3 }).active_job).toBeNull()
    // Something that is not a job is not taken for one.
    expect(normalizeCnicChangePreview({ total: 3, active_job: { status: 'PAUSED' } }).active_job).toBeNull()
  })

  it('reads the refusal of the CNIC already saved (409 CNIC_UNCHANGED) as "the same CNIC", not as a failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ detail: { code: 'CNIC_UNCHANGED', message: 'This person already has this CNIC.' } }, 409)))
    await expect(previewCnicChange('connector-one', 'user-one', '3520212345678')).resolves.toEqual({
      total: 0, in_oracle: 0, first_at: null, last_at: null, new_cnic_in_hr: null, old_cnic_in_hr: null,
      taken_by: [], other_devices: [], oracle_ready: null, same_cnic: true, active_job: null, elsewhere: null,
    })
    // Every other refusal is still a refusal.
    vi.stubGlobal('fetch', vi.fn(async () => response({ detail: { code: 'CNIC_INVALID', message: 'A CNIC has exactly 13 digits.' } }, 422)))
    await expect(previewCnicChange('connector-one', 'user-one', '35202')).rejects.toMatchObject({ status: 422, code: 'CNIC_INVALID' })
    vi.stubGlobal('fetch', vi.fn(async () => response({ detail: 'down' }, 503)))
    await expect(previewCnicChange('connector-one', 'user-one', '3520212345671')).rejects.toMatchObject({ status: 503 })
  })

  it('reads every answered preview as "not the CNIC already saved": the dashboard refuses that one before it counts', async () => {
    // The preview answer of zk_add/cnic_change_api.py: no `same_cnic` in it.
    const answer = {
      current_cnic_masked: '35202-1234567-8', new_cnic_masked: '35202-1234567-8',
      punches: { total: 0, in_oracle: 0, first_at: null, last_at: null },
      oracle_ready: true, new_cnic_in_hr: true, old_cnic_in_hr: false, other_devices: [], active_job: null,
    }
    stubFetch(answer)
    await expect(previewCnicChange('connector-one', 'user-one', '3520112345678')).resolves.toMatchObject({ total: 0, same_cnic: false })
    stubFetch({ ...answer, punches: { total: 40, in_oracle: 40, first_at: '2026-11-01T04:10:00Z', last_at: '2026-12-01T04:00:00Z' } })
    await expect(previewCnicChange('connector-one', 'user-one', '3520112345678')).resolves.toMatchObject({ total: 40, same_cnic: false })
    // An answer that does say is believed, either way.
    stubFetch({ ...answer, same_cnic: true })
    await expect(previewCnicChange('connector-one', 'user-one', '3520212345678')).resolves.toMatchObject({ same_cnic: true })
    stubFetch({ ...answer, same_cnic: false })
    await expect(previewCnicChange('connector-one', 'user-one', '3520112345678')).resolves.toMatchObject({ same_cnic: false })
    // Reading an answer on its own stays tolerant: what it does not say is not known.
    expect(normalizeCnicChangePreview(answer).same_cnic).toBeNull()
  })

  it('reads whether correcting is switched on and why Oracle is not ready from the summary', () => {
    // The summary answer of zk_add/cnic_change_api.py.
    const summary = normalizeCnicChangeSummary({
      enabled: true,
      oracle: { ready: false, checked_at: '2026-12-04T05:00:00Z', code: 'ORDS_AUTHENTICATION_FAILED', text: "Oracle did not accept the dashboard's sign-in." },
      awaiting_decision: 1, active: 2, attention: 0, counts: { active: 2, awaiting: 1, attention: 0, total: 14 },
    })
    expect(summary).toEqual({
      enabled: true, oracle_ready: false, oracle_code: 'ORDS_AUTHENTICATION_FAILED',
      oracle_text: "Oracle did not accept the dashboard's sign-in.", counts: { active: 2, awaiting: 1, attention: 0 },
    })
    expect(normalizeCnicChangeSummary({ enabled: false, oracle: { ready: false, code: 'CNIC_CHANGE_DISABLED', text: 'Correcting past attendance is switched off.' } }))
      .toMatchObject({ enabled: false, oracle_ready: false, oracle_code: 'CNIC_CHANGE_DISABLED' })
    // Oracle was not asked yet: not known, which is not "not ready".
    expect(normalizeCnicChangeSummary({ enabled: true, oracle: { ready: null, code: null, text: null }, awaiting_decision: 3 }))
      .toEqual({ enabled: true, oracle_ready: null, oracle_code: null, oracle_text: null, counts: { active: 0, awaiting: 3, attention: 0 } })
    expect(normalizeCnicChangeSummary({ oracle_ready: false })).toMatchObject({ enabled: null, oracle_ready: false, oracle_text: null })
  })

  it('says why past attendance is not being corrected in the dashboard\'s own words', () => {
    const tail = 'CNIC changes are still saved, and the past attendance is corrected by itself once Oracle is ready.'
    const summary = (enabled: boolean | null, ready: boolean | null, code: string | null = null, text: string | null = null) =>
      ({ enabled, oracle_ready: ready, oracle_code: code, oracle_text: text })
    // Each reason the dashboard gives reads as itself, not as one fixed sentence.
    expect(oracleNotReadyWords(summary(true, false, 'ORDS_AUTHENTICATION_FAILED', "Oracle did not accept the dashboard's sign-in.")))
      .toBe(`Oracle did not accept the dashboard's sign-in. ${tail}`)
    expect(oracleNotReadyWords(summary(true, false, 'ORDS_NOT_CONFIGURED', 'The dashboard has no Oracle address or sign-in for CNIC changes.')))
      .toBe(`The dashboard has no Oracle address or sign-in for CNIC changes. ${tail}`)
    expect(oracleNotReadyWords(summary(true, false, 'ORACLE_SIDE_NOT_INSTALLED', 'The Oracle side of CNIC change is not installed yet')))
      .toBe(`The Oracle side of CNIC change is not installed yet. ${tail}`)
    // Switched off: nothing is corrected by itself, so that is not promised.
    const off = oracleNotReadyWords(summary(false, false, 'CNIC_CHANGE_DISABLED', 'Correcting past attendance is switched off.'))
    expect(off).toBe(PAST_ATTENDANCE_OFF_TEXT)
    expect(off).toBe('Correcting past attendance is switched off on this dashboard. CNIC changes are still saved, but past attendance stays as it is until this is switched on again.')
    expect(off).not.toContain('by itself')
    expect(oracleNotReadyWords(summary(null, false, 'CNIC_CHANGE_DISABLED'))).toBe(PAST_ATTENDANCE_OFF_TEXT)
    // No reason given: the fixed sentence.
    expect(oracleNotReadyWords(summary(true, false))).toBe(ORACLE_NOT_READY_TEXT)
    expect(oracleNotReadyWords(summary(true, true), true)).toBe(ORACLE_NOT_READY_TEXT)
    expect(oracleNotReadyWords(summary(true, null), true)).toBe(ORACLE_NOT_READY_TEXT)
    // The edit form's preview says "not ready" but the dashboard has not said
    // why: it may be switched off, so "corrected by itself" is not promised.
    expect(oracleNotReadyWords(null, true)).toBe(PAST_ATTENDANCE_NOT_NOW_TEXT)
    expect(PAST_ATTENDANCE_NOT_NOW_TEXT).toBe('Past attendance cannot be corrected right now. CNIC changes are still saved.')
    expect(PAST_ATTENDANCE_NOT_NOW_TEXT).not.toContain('by itself')
    // Ready, or not known: nothing to say.
    expect(oracleNotReadyWords(summary(true, true))).toBe('')
    expect(oracleNotReadyWords(summary(true, null))).toBe('')
    expect(oracleNotReadyWords(null)).toBe('')
  })

  it('sends the typed CNIC in the body of the preview, never in the address', async () => {
    const fetchMock = stubFetch({ total: 1 })
    await previewCnicChange('connector-one', 'user-one', '3520212345671')
    const sent = call(fetchMock)
    expect(sent.path).toBe('/api/v2/devices/connector-one/users/user-one/cnic-change-preview')
    expect(sent.method).toBe('POST')
    expect(sent.body).toEqual({ cnic: '3520212345671' })
  })

  it('lists, pages and reads changes on the documented routes', async () => {
    const fetchMock = stubFetch({ rows: [{ job_id: 'job-one', status: 'RUNNING' }, { nope: true }], next_cursor: 41 })
    const list = await listCnicChanges({ connectorId: 'connector-one', state: 'active', limit: 20, cursor: 60 })
    expect(call(fetchMock).path).toBe('/api/v2/cnic-changes?connector_id=connector-one&state=active&limit=20&cursor=60')
    expect(list.rows.map((job) => job.job_id)).toEqual(['job-one'])
    expect(list.next_cursor).toBe(41)

    await listCnicChanges({ connectorId: 'connector-one' })
    expect(call(fetchMock, 1).path).toBe('/api/v2/cnic-changes?connector_id=connector-one&state=all')

    await fetchCnicChangeSummary()
    expect(call(fetchMock, 2).path).toBe('/api/v2/cnic-changes/summary')
  })

  it('reads one change with its punches, wrapped or flat', async () => {
    const item = { event_time: '2026-03-03T04:14:00Z', punch: '0', state: 'NEEDS_REVIEW', code: 'OTHER_CNIC', text: 'Oracle holds a different CNIC for this punch.' }
    const fetchMock = stubFetch({ job: { job_id: 'job-one', status: 'COMPLETED_WITH_ATTENTION' }, items: [item], next_cursor: 'abc' })
    const wrapped = await fetchCnicChange('job-one', { cursor: 'p2' })
    expect(call(fetchMock).path).toBe('/api/v2/cnic-changes/job-one?cursor=p2')
    expect(wrapped.job.status).toBe('COMPLETED_WITH_ATTENTION')
    expect(wrapped.items).toEqual([item])
    expect(wrapped.next_cursor).toBe('abc')

    stubFetch({ job_id: 'job-two', status: 'RUNNING', items: [item] })
    const flat = await fetchCnicChange('job-two')
    expect(flat.job.job_id).toBe('job-two')
    expect(flat.items).toHaveLength(1)

    stubFetch({ ok: true })
    await expect(fetchCnicChange('job-three')).rejects.toBeInstanceOf(ApiError)
  })

  it('posts decisions and controls with an idempotency key', async () => {
    const fetchMock = stubFetch({ job: { job_id: 'job-one', status: 'QUEUED' } })
    const decided = await decideCnicChange('job-one', { action: 'UPDATE', from_date: '2026-03-01', idempotency_key: 'key-1' })
    expect(decided?.status).toBe('QUEUED')
    expect(call(fetchMock)).toEqual({
      path: '/api/v2/cnic-changes/job-one/decision', method: 'POST',
      body: { action: 'UPDATE', from_date: '2026-03-01', idempotency_key: 'key-1' },
    })
    await pauseCnicChange('job-one', 'key-2')
    await resumeCnicChange('job-one', 'key-3')
    await retryCnicChange('job-one', 'key-4')
    expect([1, 2, 3].map((index) => call(fetchMock, index))).toEqual([
      { path: '/api/v2/cnic-changes/job-one/pause', method: 'POST', body: { idempotency_key: 'key-2' } },
      { path: '/api/v2/cnic-changes/job-one/resume', method: 'POST', body: { idempotency_key: 'key-3' } },
      { path: '/api/v2/cnic-changes/job-one/retry', method: 'POST', body: { idempotency_key: 'key-4' } },
    ])
  })

  it('lists past CNICs and starts a change by hand for one of them', async () => {
    const fetchMock = stubFetch({
      current_cnic_masked: '35202-1234567-1',
      rows: [
        { group_token: 'signed-token-1764830000000', cnic_masked: '35202-1234567-8', count: 212, first_at: '2026-03-03T04:00:00Z', last_at: '2026-11-28T04:00:00Z', display_name: 'Hamid Khan' },
        { cnic_masked: 'no token' },
      ],
    })
    const past = await listPastCnics('connector-one', 'user-one')
    expect(call(fetchMock).path).toBe('/api/v2/devices/connector-one/users/user-one/past-cnics')
    // An older dashboard says nothing of other machines: then a group is this machine's, and free to start.
    const olderDashboard = {
      kind: 'THIS_MACHINE', machine: null, user_id: '', released: 0, asks_oracle: false, oracle_rows: null,
      also_change_there: false, blocked: null, confirm: null,
    }
    // The signed token goes back exactly as it came.
    expect(past.rows).toEqual([{
      group_token: 'signed-token-1764830000000', cnic_masked: '35202-1234567-8', count: 212,
      first_at: '2026-03-03T04:00:00Z', last_at: '2026-11-28T04:00:00Z', display_name: 'Hamid Khan', other_name: null, ...olderDashboard,
    }])
    expect(past.current_cnic_masked).toBe('35202-1234567-1')

    // What the dashboard sends today: a bare list, with the number of punches as `total`.
    const bare = normalizePastCnics([
      { group_token: '1764830000.abc', cnic_masked: '35202-1234567-8', total: 40, first_at: '2026-03-03T04:00:00Z', last_at: '2026-11-28T04:00:00Z', display_name: null },
    ])
    expect(bare).toEqual({
      current_cnic_masked: null,
      rows: [{ group_token: '1764830000.abc', cnic_masked: '35202-1234567-8', count: 40, first_at: '2026-03-03T04:00:00Z', last_at: '2026-11-28T04:00:00Z', display_name: null, other_name: null, ...olderDashboard }],
    })
    expect(normalizePastCnics({ items: [{ group_token: 't', cnic_masked: '35202-1234567-8', count: 2 }] }).rows).toHaveLength(1)
    expect(normalizePastCnics([])).toEqual({ current_cnic_masked: null, rows: [] })

    await startManualCnicChange('connector-one', 'user-one', { group_token: 'signed-token-1764830000000', from_date: null, idempotency_key: 'key-5' })
    expect(call(fetchMock, 1)).toEqual({
      path: '/api/v2/devices/connector-one/users/user-one/cnic-changes', method: 'POST',
      body: { group_token: 'signed-token-1764830000000', from_date: null, idempotency_key: 'key-5' },
    })
  })

  it('looks a typed CNIC up in the body of the request, never in the address', async () => {
    const group = {
      group_token: 'token-other', cnic_masked: '35202-1234900-4', total: 141, first_at: '2026-03-03T04:00:00Z', last_at: '2026-11-28T04:00:00Z',
      display_name: 'Hamid Khan', kind: 'OTHER_MACHINE', machine: { serial: 'ABC123', device_name: null, connector_id: null }, user_id: '1034',
      released: 22, asks_oracle: true, oracle_rows: 0, also_change_there: true, blocked: null,
      confirm: { reasons: ['NAME_DIFFERS', 7], text: 'The name is another one.' },
    }
    const fetchMock = stubFetch({ current_cnic_masked: '35202-1234567-1', rows: [group] })
    const found = await lookUpPastCnic('connector-one', 'user-one', '3520212349004')
    expect(call(fetchMock)).toEqual({
      path: '/api/v2/devices/connector-one/users/user-one/past-cnics/lookup', method: 'POST', body: { cnic: '3520212349004' },
    })
    expect(found.rows[0]).toMatchObject({
      count: 141, kind: 'OTHER_MACHINE', machine: { serial: 'ABC123', device_name: '' }, user_id: '1034', released: 22,
      // 0 is an answer of Oracle; "not asked" is null.
      asks_oracle: true, oracle_rows: 0, also_change_there: true, blocked: null,
      confirm: { reasons: ['NAME_DIFFERS'], text: 'The name is another one.' },
    })
  })

  it('never takes a group for free to start when its reason cannot be read', () => {
    const read = (extra: Record<string, unknown>) => normalizePastCnics([{ group_token: 't', cnic_masked: '35202-1234567-8', total: 2, ...extra }]).rows[0]
    expect(read({ blocked: true }).blocked).toEqual({ code: '', text: 'These punches cannot be moved from here.' })
    expect(read({ blocked: { code: 'OLD_CNIC_IN_HR' } }).blocked?.text).toBe('HR has an employee with this CNIC. The punches may be that employee’s own, so they are not moved.')
    expect(read({ confirm: {} }).confirm).toEqual({ reasons: [], text: '' })
    // A blocked group is still shown when it came without a token.
    expect(normalizePastCnics([{ group_token: null, cnic_masked: '35202-1234567-8', blocked: { code: 'X', text: 'No.' } }]).rows).toHaveLength(1)
  })

  it('reads what is still being checked, what is left in Oracle, and the punches on other machines', () => {
    const job = normalizeCnicChangeJob({ job_id: 'job-one', status: 'COMPLETED', counts: { total: 2, checking: 5 }, oracle: { left_rows: 0, left_checked_at: '2026-12-04T05:00:00Z' } })
    expect(job?.counts.checking).toBe(5)
    expect(job?.oracle).toMatchObject({ left_rows: 0, left_checked_at: '2026-12-04T05:00:00Z' })
    const older = normalizeCnicChangeJob({ job_id: 'job-one', status: 'COMPLETED' })
    expect(older?.counts.checking).toBe(0)
    expect(older?.oracle).toMatchObject({ left_rows: null, left_checked_at: null })
    expect(normalizeCnicChangePreview({ total: 3, elsewhere: { punches: 141, machines: 1 } }).elsewhere).toEqual({ punches: 141, machines: 1 })
    expect(normalizeCnicChangePreview({ total: 3, elsewhere: { punches: 0, machines: 0 } }).elsewhere).toBeNull()
    expect(normalizeCnicChangePreview({ total: 3 }).elsewhere).toBeNull()
  })

  it('turns refusals into plain sentences', () => {
    const refusal = (status: number, message: string, code: string | null = null) => new ApiError(status, message, {}, null, code)
    expect(explainCnicChangeError(refusal(409, 'whatever', 'CNIC_CHANGE_NOT_AWAITING_DECISION'))).toBe('This change is not waiting for a decision any more.')
    // FastAPI may send the code as the whole detail.
    expect(explainCnicChangeError(refusal(409, 'CNIC_CHANGE_CANNOT_RESUME'))).toBe('This change is not paused, so there is nothing to resume.')
    expect(explainCnicChangeError(refusal(409, 'x', 'ORACLE_SIDE_NOT_READY'))).toBe(ORACLE_NOT_READY_TEXT)
    expect(explainCnicChangeError(refusal(409, 'The start date is before the first punch.', 'SOMETHING_NEW'))).toBe('The start date is before the first punch.')
    expect(explainCnicChangeError(refusal(409, 'SOMETHING_NEW'), 'Could not save.')).toBe('Could not save.')
    expect(explainCnicChangeError(refusal(404, 'Not Found'))).toBe('This is no longer in the dashboard. Refresh and try again.')
    expect(explainCnicChangeError(refusal(503, 'Request failed (503)'))).toBe('The dashboard is busy right now. Try again in a moment.')
    expect(explainCnicChangeError(new TypeError('Failed to fetch'))).toBe('The dashboard could not be reached. Check the connection and try again.')
    // The dashboard's own sentence is shown as it came, a CNIC in it included.
    expect(explainCnicChangeError(refusal(400, 'CNIC 3520212345678 is not valid.'))).toBe('CNIC 3520212345678 is not valid.')
    expect(explainCnicChangeError(new Error('CNIC 35202-1234567-8 could not be saved.'))).toBe('CNIC 35202-1234567-8 could not be saved.')
  })

  it('has plain words for every refusal code the dashboard sends, even as a bare code', () => {
    // Every code of zk_add/cnic_change.py (ERROR_TEXT) and of the routes in
    // zk_add/cnic_change_api.py. Sent bare, without their sentence, each must
    // still read as more than "could not do that".
    const codes = [
      'CNIC_CHANGE_NOT_FOUND', 'CNIC_CHANGE_NOT_AWAITING_DECISION', 'CNIC_CHANGE_INVALID_ACTION', 'CNIC_CHANGE_INVALID_DATE',
      'CNIC_CHANGE_CANNOT_PAUSE', 'CNIC_CHANGE_CANNOT_RESUME', 'CNIC_CHANGE_CANNOT_RETRY', 'CNIC_CHANGE_PAUSED',
      'CNIC_CHANGE_NOTHING_TO_RETRY', 'CNIC_CHANGE_NEWER_CHANGE', 'CNIC_CHANGE_USER_NOT_ACTIVE', 'CNIC_CHANGE_NO_CNIC',
      'CNIC_INVALID', 'CNIC_UNCHANGED', 'CNIC_CHANGE_NO_MACHINE', 'CNIC_CHANGE_USER_NOT_FOUND', 'CNIC_CHANGE_BUSY',
      'IDEMPOTENCY_KEY_REUSED', 'CNIC_CHANGE_TOKEN_INVALID', 'CNIC_CHANGE_TOKEN_EXPIRED', 'CNIC_CHANGE_NOT_RECORDED',
      'CNIC_CHANGE_SIGNING_UNAVAILABLE', 'CNIC_CHANGE_RUNNING', 'CNIC_CHANGE_CONFIRM_REQUIRED', 'OLD_CNIC_IN_HR',
      'OLD_CNIC_IN_USE', 'DIFFERENT_PERSON', 'ORACLE_NOT_ASKED',
    ]
    const fallback = 'The dashboard could not do that. Try again.'
    codes.forEach((code) => {
      const bare = explainCnicChangeError(new ApiError(409, code))
      expect(bare, code).not.toBe(fallback)
      expect(bare, code).not.toContain(code)
      expect(explainCnicChangeError(new ApiError(409, 'server words', {}, null, code)), code)
        .toBe(code === 'CNIC_CHANGE_RUNNING' ? 'server words' : bare)
    })
    expect(explainCnicChangeError(new ApiError(409, 'CNIC_CHANGE_PAUSED'))).toBe('This change is paused. Resume it first.')
    expect(explainCnicChangeError(new ApiError(409, 'CNIC_CHANGE_TOKEN_EXPIRED'))).toBe('This list is out of date. Close it and open Past CNICs again.')
    expect(explainCnicChangeError(new ApiError(409, 'This person already has this CNIC.', {}, null, 'CNIC_UNCHANGED')))
      .toBe('This is the CNIC already saved for this person, so nothing changes.')
    expect(explainCnicChangeError(new ApiError(409, 'x', {}, null, 'CNIC_CHANGE_NO_MACHINE')))
      .toBe('This device has no attendance machine yet, so it has no people to change.')
    // Sent with 404: the plain reason, not the general "no longer in the dashboard".
    expect(explainCnicChangeError(new ApiError(404, 'x', {}, null, 'CNIC_CHANGE_USER_NOT_FOUND')))
      .toBe('This person was not found on this machine. Refresh the list.')
    expect(explainCnicChangeError(new ApiError(409, 'x', {}, null, 'CNIC_CHANGE_BUSY')))
      .toBe('The dashboard is busy with this change right now. Try again in a few seconds.')
    // A start date before the year 2000 is refused too: "today or earlier" would send the operator the wrong way.
    expect(explainCnicChangeError(new ApiError(422, 'Choose a start date from the year 2000 up to today.', {}, null, 'CNIC_CHANGE_INVALID_DATE')))
      .toBe('Pick a start date from the year 2000 up to today.')
  })
})
