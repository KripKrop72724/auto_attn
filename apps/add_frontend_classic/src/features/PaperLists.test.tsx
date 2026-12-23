import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AttendanceEvent, Device, DeviceUser } from '../types'
import { AttendanceList, VIRTUAL_FROM } from './attendance/AttendanceList'
import { UsersView } from './UsersWorkspace'

const print = (step: 'beforeprint' | 'afterprint') => act(() => { window.dispatchEvent(new Event(step)) })
const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('long lists on paper', () => {
  it('draws every loaded punch while the browser prints and is short again afterwards', () => {
    const rows = Array.from({ length: VIRTUAL_FROM }, (_, index) => ({ id: 1000 - index, event_uid: `punch-${1000 - index}` }) as AttendanceEvent)
    const { container } = render(<div className="app-workspace"><AttendanceList rows={rows} renderRow={(row) => <article key={row.event_uid}>{row.id}</article>} /></div>)
    expect(container.querySelector('.is-virtual')).not.toBeNull()
    print('beforeprint')
    expect(container.querySelector('.is-virtual')).toBeNull()
    expect(container.querySelectorAll('article')).toHaveLength(VIRTUAL_FROM)
    print('afterprint')
    expect(container.querySelector('.is-virtual')).not.toBeNull()
  })

  it('draws every loaded person on Users while the browser prints', async () => {
    const people = Array.from({ length: 200 }, (_, index) => ({
      id: index, user_key: `key-${index}`, uid: String(index), user_id: String(1000 + index), display_name: `Person ${index}`,
      cnic_masked: null, cnic: null, cnic_available: false, identity_complete: false, identity_conflict_code: null, identity_conflict_members: [],
      identity_conflict_resolved: false, identity_resolution_id: null, shift_worker: false, privilege: 0, present: true, lifecycle_state: 'ACTIVE',
      row_version: 1, observed_at: '2026-08-12T08:00:00Z', machine_name_preview: `Person ${index}`, current_command_state: null, read_only: false,
    }) as unknown as DeviceUser)
    const device = { connector_id: 'connector-one', display_name: 'Zone 10 01', zone_id: 'ZONE-10', zone_name: 'Zone 10', device_id: '1', state: 'ONLINE', connected: true, zkt: null } as unknown as Device
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'https://add.test').pathname
      if (path === '/api/v1/devices/connector-one') return answer(device)
      if (path.endsWith('/identity-conflicts')) return answer({ unresolved_groups: 0, resolved_groups: 0, raw_duplicate_groups: 0, groups: [] })
      if (path.endsWith('/user-deletion-jobs/latest')) return answer({ job: null })
      if (path.endsWith('/users')) return answer({ rows: people, next_cursor: null, identity_integrity: null })
      return answer({ rows: [] })
    }))
    const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
    const { container } = render(<UsersView devices={[device]} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={0} toast={toast} refreshFleet={async () => {}} />)
    await waitFor(() => expect(container.querySelector('.virtual-user-rows')).not.toBeNull())
    const table = container.querySelector('.user-directory-table')!
    table.scrollTop = 5000
    print('beforeprint')
    // On paper the table does not scroll, so the browser puts it back to the top.
    table.scrollTop = 0
    expect(container.querySelector('.virtual-user-rows')).toBeNull()
    expect(screen.getAllByRole('article', { name: /^Person \d+, user/ })).toHaveLength(200)
    print('afterprint')
    expect(container.querySelector('.virtual-user-rows')).not.toBeNull()
    expect(table.scrollTop).toBe(5000)
  })
})
