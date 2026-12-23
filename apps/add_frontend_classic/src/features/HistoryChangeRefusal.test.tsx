import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, passwordRejected, SESSION_CHANGED_CODE } from '../api'
import type { useToast } from '../App'
import { HealthCleanupDialog } from './HealthCleanupDialog'
import { ReconciliationDivergenceDrawer } from './Reconciliation'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const toastStub = () => ({ notice: vi.fn(), error: vi.fn() }) as unknown as ReturnType<typeof useToast>

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Terminal-history change', () => {
  it('keeps the reason of a refusal in the window until the next try', async () => {
    let refusing = true
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/reveal')
      ? refusing ? json({ detail: 'Password confirmation failed.' }, 403) : json({ raw_record_hex: '00ff', raw_record_b64: 'AP8=' })
      : json({ divergence_id: 'd-1', job_id: 'job-1', ordinal: 5, state: 'OPEN', old_disposition: null, new_disposition: null, old_raw_digest: 'a', new_raw_digest: 'b', observations: [], evidence_available: true })))
    const toast = toastStub()
    render(<ReconciliationDivergenceDrawer divergenceId="d-1" onClose={vi.fn()} toast={toast} />)
    const type = (password: string) => {
      fireEvent.change(screen.getByLabelText('Audited reason'), { target: { value: 'Checking a changed record' } })
      fireEvent.change(screen.getByLabelText('Administrator password'), { target: { value: password } })
      fireEvent.click(screen.getByRole('button', { name: 'Reveal protected bytes' }))
    }
    await screen.findByLabelText('Audited reason')
    type('wrong-one')
    expect((await screen.findByRole('alert')).textContent).toBe('Password confirmation failed.')
    expect(toast.error).toHaveBeenCalledWith('Password confirmation failed.')
    expect((screen.getByLabelText('Administrator password') as HTMLInputElement).value).toBe('')
    refusing = false
    type('right-one')
    expect(await screen.findByText('00ff')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('small answers in windows', () => {
  it('does not blame the search while the device list is missing', async () => {
    render(<HealthCleanupDialog devices={[]} toast={toastStub()} onClose={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Stranded alert review' })
    fireEvent.click(within(dialog).getByRole('radio', { name: /Chosen devices/ }))
    await waitFor(() => expect(within(dialog).getByText('The device list is not loaded yet.')).toBeTruthy())
  })

  it('tells a wrong password from a changed session', () => {
    expect(passwordRejected(new ApiError(403, 'Password confirmation failed.'))).toBe(true)
    expect(passwordRejected(new ApiError(403, 'x', {}, null, SESSION_CHANGED_CODE))).toBe(false)
    expect(passwordRejected(new ApiError(409, 'x'))).toBe(false)
  })
})
