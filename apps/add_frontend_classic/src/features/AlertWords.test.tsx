import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dateTime, withPktTimes } from '../App'
import type { Alert, HealthOperatorPolicy } from '../types'
import { AlertCard } from './AlertCard'
import { AlertResolveDialog } from './AlertResolveDialog'

const raw = '2026-12-23T07:46:32.287433+00:00'
const alert = (overrides: Partial<Alert> = {}): Alert => ({
  id: 7, code: 'TERMINAL_DISCONNECTED', severity: 'CRITICAL', state: 'OPEN',
  message: `The ZKT terminal has been unreachable since ${raw} (CONNECTING).`,
  details: {}, first_seen_at: '2026-12-23T07:50:00Z', last_seen_at: '2026-12-23T08:50:00Z',
  acknowledged_at: null, resolved_at: null, ...overrides,
})
const plain = {
  plain_title: 'Link box cannot save attendance safely',
  plain_detail: 'Its memory has a problem, so check-ins could be lost if the power or internet goes off.',
  next_step: 'Do not switch the link box off. Call IT. Do not unplug it, even if another card says so.',
}
const current: HealthOperatorPolicy = { resolvable: false, refusal_code: 'ALERT_CONDITION_CURRENT', refusal: 'Not over yet.' }
const line = (card: HTMLElement) => within(card).getByText(/First seen/).textContent || ''

afterEach(cleanup)

describe('alert sentences', () => {
  it('writes times inside a sentence as Pakistan time', () => {
    expect(withPktTimes(`since ${raw} (CONNECTING).`)).toBe(`since ${dateTime(raw)} (CONNECTING).`)
    expect(withPktTimes('since 2026-12-23T07:46:32Z')).toBe(`since ${dateTime('2026-12-23T07:46:32Z')}`)
    expect(withPktTimes('No time in here, HTTP 503.')).toBe('No time in here, HTTP 503.')
    expect(withPktTimes('since 2026-99-99T07:46:32Z')).toBe('since 2026-99-99T07:46:32Z')
    render(<AlertCard alert={alert()} />)
    const heading = screen.getByRole('heading')
    expect(heading.textContent).toContain(dateTime(raw))
    expect(heading.textContent).not.toContain('T07:46')
  })

  it('starts with the simple title and what to do, and keeps the full sentence in the small line', () => {
    render(<AlertCard alert={alert(plain)} />)
    const card = screen.getByRole('article', { name: 'ESP cannot save attendance safely' })
    const step = within(card).getByText('What to do:').closest('p') as HTMLElement
    expect(step.className).toBe('alert-next')
    expect(step.textContent).toBe('What to do: Do not switch the ESP off. Call IT. Do not unplug it, even if another card says so.')
    expect(line(card)).toContain(`The ZKT terminal has been unreachable since ${dateTime(raw)} (CONNECTING). · TERMINAL_DISCONNECTED · First seen `)
    expect(card.textContent).not.toMatch(/link box/i)
  })

  it('has no advice on a resolved alert', () => {
    render(<AlertCard alert={alert({ ...plain, state: 'RESOLVED', resolved_at: '2026-12-23T09:00:00Z' })} />)
    expect(screen.queryByText('What to do:')).toBeNull()
  })

  it('says that a problem is not over, but only for an open alert that is still checked', () => {
    const { rerender } = render(<AlertCard alert={alert()} operator={current} />)
    expect(line(screen.getByRole('article'))).toMatch(/· Not cleared yet \(last recorded .+\)$/)
    expect(screen.getByRole('article').querySelector('time')?.title).toBe(dateTime('2026-12-23T08:50:00Z'))
    rerender(<AlertCard alert={alert({ state: 'ACKNOWLEDGED' })} operator={current} />)
    expect(line(screen.getByRole('article'))).toContain('· Last seen ')
    rerender(<AlertCard alert={alert()} operator={{ resolvable: true, refusal_code: null, refusal: null }} />)
    expect(line(screen.getByRole('article'))).toContain('· Last seen ')
    expect(line(screen.getByRole('article'))).not.toContain('Not cleared yet')
  })

  it('shows the same title, the explanation and the full sentence in the Resolve window', () => {
    render(<AlertResolveDialog alert={alert(plain)} toast={{ notice: vi.fn(), error: vi.fn() }} onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Resolve alert with reason' })
    expect(within(dialog).getByRole('heading', { name: 'ESP cannot save attendance safely' })).toBeTruthy()
    expect(within(dialog).getByText('Its memory has a problem, so punches could be lost if the power or internet goes off.')).toBeTruthy()
    expect(within(dialog).getByText(`The ZKT terminal has been unreachable since ${dateTime(raw)} (CONNECTING).`)).toBeTruthy()
  })
})
