import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { queryClient } from '../data'
import { UnknownIdentityAutoRelease } from './UnknownIdentityAutoRelease'
import { UnknownSyncedRelease } from './UnknownSyncedRelease'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const sentence = 'The list below now shows only these punches.'
const props = { onToggle: vi.fn(), selectedIds: [], clearSelection: vi.fn(), refresh: vi.fn() }

beforeEach(() => queryClient.clear())
afterEach(() => { cleanup(); vi.unstubAllGlobals(); queryClient.clear() })

describe('beside “Held · CNIC on synced user”', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async (path: RequestInfo | URL) => (
    String(path).endsWith('/unknown-synced') ? json({ count: 5, devices: [] }) : json({ detail: 'Forbidden' }, 403)))))

  it('says that the list below shows only these punches, while the filter is on and nothing is ticked', async () => {
    const view = render(<UnknownSyncedRelease {...props} active />)
    expect(screen.getByText(sentence).previousElementSibling?.textContent).toContain('Held · CNIC on synced user')
    await waitFor(() => expect(screen.getByRole('button').textContent).toContain('5'))
    view.rerender(<UnknownSyncedRelease {...props} active selectedIds={[1]} />)
    expect(screen.queryByText(sentence)).toBeNull()
    view.rerender(<UnknownSyncedRelease {...props} active={false} />)
    expect(screen.queryByText(sentence)).toBeNull()
    // With another Identity choice ticked too, the list shows more than these punches.
    view.rerender(<UnknownSyncedRelease {...props} active onlyThese={false} />)
    expect(screen.queryByText(sentence)).toBeNull()
  })
})

describe('place of the automatic release box', () => {
  const frame = () => screen.queryByRole('region', { name: 'Automatic release to Oracle' })

  it('is kept free with its title while the first answer is on its way', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)))
    render(<UnknownIdentityAutoRelease />)
    expect(frame()?.className).toContain('is-waiting')
    expect(screen.getByRole('status').textContent).toBe('Loading automatic release…')
  })

  it('holds the red message after a failed first read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ detail: 'Bad gateway' }, 502)))
    render(<UnknownIdentityAutoRelease />)
    const message = await screen.findByRole('alert', {}, { timeout: 8000 })
    expect(message.textContent).toContain('It is retried every 10 seconds.')
    expect(frame()?.contains(message)).toBe(true)
    expect(screen.queryByText('Loading automatic release…')).toBeNull()
  }, 12_000)
})
