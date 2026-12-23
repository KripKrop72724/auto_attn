import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UnknownSyncedRelease } from './UnknownSyncedRelease'

vi.mock('./UnknownIdentityAutoRelease', () => ({ UnknownIdentityAutoRelease: () => null }))
vi.mock('./unknownAutoRelease', () => ({ useUnknownAutoReleaseStatus: () => ({ data: null }) }))

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const setUp = (release: () => Response) => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
    String(input).endsWith('/quick-release') ? release() : json({ count: 0, devices: [] }))))
  const toast = { notice: vi.fn(), error: vi.fn() }
  render(<UnknownSyncedRelease active onToggle={vi.fn()} selectedIds={[1, 2, 3]} clearSelection={vi.fn()} refresh={vi.fn()} toast={toast} />)
  fireEvent.click(screen.getByRole('button', { name: 'Release 3 punches selected' }))
  return toast
}

describe('short message after a one-click release', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals() })

  it('says how many punches are queued and how many were not sent', async () => {
    const toast = setUp(() => json({ job_id: 'quick', selected: 3, ready: 2, skipped: 1, not_matching: 0, skipped_by_reason: { CNIC_CONFLICT: 1 } }, 202))
    await waitFor(() => expect(toast.notice.mock.calls).toEqual([['2 punches queued for Oracle, 1 not sent. Details are below “Automatic release to Oracle”.']]))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it.each(['The release is switched off', 'The release is switched off.'])('says that it stopped, with one full stop: %s', async (detail) => {
    const toast = setUp(() => json({ detail }, 400))
    await waitFor(() => expect(toast.error.mock.calls).toEqual([['Stopped: The release is switched off. 0 punches sent before this stay queued.']]))
    expect(toast.notice).not.toHaveBeenCalled()
    expect(screen.getByText(/^Stopped:/).textContent).toBe('Stopped: The release is switched off. Punches sent before this stay queued.')
  })
})
