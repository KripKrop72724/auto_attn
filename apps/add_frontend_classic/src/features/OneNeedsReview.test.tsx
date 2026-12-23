import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SavedAttendanceCoverage } from './SavedAttendanceCoverage'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it.each([[1, '1 needs review.'], [2, '2 need review.'], [0, '0 need review.']])('counts %i saved punches for review in normal English', async (review, words) => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ total: 9, confirmed: 4, identity_held: 1, pending: 3, review, observed_at: '2026-12-01T09:00:00Z' }))))
  const { container } = render(<SavedAttendanceCoverage />)
  await waitFor(() => expect(container.textContent).toContain(words))
})
