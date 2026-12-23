import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { queryClient } from '../data'
import { AttendanceView } from './Attendance'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); queryClient.clear(); window.history.replaceState(null, '', '/attendance') })
const show = (view: string) => {
  window.history.replaceState(null, '', `/attendance?view=${view}`)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ rows: [], next_cursor: null, enabled: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<AttendanceView devices={[]} revision={0} realtimeState="live" realtimeLastSyncAt={null} />)
}

it('says under Needs review where the punches are that wait for HR', () => {
  show('needs-review')
  expect(screen.getByText('Release verified punches held for identity, and review records that need more evidence. Punches that wait for an answer from HR are under All events, in “Punches ADD could not release by itself”.')).toBeTruthy()
})

it('says under Release history where the sends and force releases of today are', () => {
  show('release-history')
  expect(screen.getByText(/“Saved Oracle send runs”\. Force releases are under Needs review, in “Saved checks and release runs”\./)).toBeTruthy()
})
