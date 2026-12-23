import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceRecoverySummary } from '../types'
import { AttendanceRecovery } from './AttendanceRecovery'

const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
const summary: AttendanceRecoverySummary = {
  schema_version: '1',
  preview_enabled: true,
  execution_enabled: true,
  delivery: {
    safe_retryable: 4, missing_outbox: 0, stale_in_flight: 0, identity_held: 4070, permanent_review: 65, status_counts: {},
  },
  source: { zkt_invalid_time: 9337, zkt_malformed: 0, hikvision: {} },
}
const respond = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const show = (summaryAnswer: () => Response | Promise<Response> = () => respond(summary)) => {
  const paths: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://add.test').pathname
    paths.push(path)
    if (path === '/api/v2/attendance-recovery/summary') return summaryAnswer()
    if (path === '/api/v1/source-exceptions')
      return respond({ rows: [], totals: { open: 0 }, filtered_total: 0, next_cursor: null })
    return respond({ rows: [] })
  }))
  render(<AttendanceRecovery revision={0} toast={toast} />)
  return paths
}

describe('Recovery tab words', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('says that the bulk form is retired, sends nothing from it and links to the right page', async () => {
    const paths = show()
    expect(screen.getByLabelText('Status: RETIRED').textContent).toBe('Retired')
    expect(screen.getByText('Retired. Nothing can be sent from here.')).toBeTruthy()
    expect(screen.getByText('Sent again automatically')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Force release attendance' }).getAttribute('href')).toMatch(/\/attendance\?view=needs-review$/)
    // The same promise as the box about held punches: only the ones ADD is sure about.
    expect(screen.getByText(/ADD sends these punches again by itself, and the held punches it is sure about when the person has a CNIC on the machine\./)).toBeTruthy()
    // The boxes stay usable: the time corrections need them.
    const reason = screen.getByLabelText('Audit reason') as HTMLTextAreaElement
    const password = screen.getByLabelText('Administrator password') as HTMLInputElement
    fireEvent.change(reason, { target: { value: 'Correct the wrong clock' } })
    expect(reason.disabled).toBe(false)
    expect(password.disabled).toBe(false)
    expect(screen.getByText(/The reason and password boxes below are still used for time corrections/)).toBeTruthy()
    const button = screen.getByRole('button', { name: /Preview filtered rows/ }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    await waitFor(() => expect(screen.getByText('4,070')).toBeTruthy())
    expect(paths).not.toContain('/api/v2/attendance-recovery/preview')
  })

  it('says that ADD sends held punches by itself and asks for no needless approval', async () => {
    show()
    expect(screen.queryByText('MANUAL APPROVAL REQUIRED')).toBeNull()
    expect(screen.getByText('HELD PUNCHES')).toBeTruthy()
    expect(screen.getByText(/ADD sends the punches it is sure about by itself while the automatic release is on/)).toBeTruthy()
    expect(await screen.findByText('4,070 identity-held event(s) remain saved for review.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open force release' })).toBeTruthy()
  })

  it('says what the red number under Source review counts', async () => {
    let answer: (response: Response) => void = () => {}
    show(() => new Promise<Response>((resolve) => { answer = resolve }))
    // No made-up zero before the figures are known.
    expect(screen.getByText('Punches to check. Invalid ZKT times so far: —')).toBeTruthy()
    answer(respond(summary))
    expect(await screen.findByText('Punches to check. Invalid ZKT times so far: 9,337')).toBeTruthy()
    expect(screen.getByText('65')).toBeTruthy()
  })
})
