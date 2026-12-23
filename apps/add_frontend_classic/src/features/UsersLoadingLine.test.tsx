import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import type { Device } from '../types'
import { UsersView } from './UsersWorkspace'

const device = {
  connector_id: 'connector-one', hardware_id: 'hw-one', zone_id: 'ZONE-ONE', zone_name: 'Test', device_id: '1',
  display_name: 'ZONE-TEST-01', state: 'ONLINE', connected: true, firmware_version: '2.8.2', zkt: null,
} as unknown as Device

function Page() {
  return <UsersView devices={[device]} selectedDeviceId="connector-one" onSelectDevice={() => {}} revision={0} toast={useToast()} refreshFleet={async () => {}} />
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('says Loading users… under the grey bars until the list is there', async () => {
  let open = () => {}
  const gate = new Promise<void>((resolve) => { open = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), 'https://add.test')
    if (pathname.endsWith('/users')) await gate
    const body = pathname.endsWith('/connector-one') ? device : pathname.endsWith('/latest') ? { job: null } : { rows: [], next_cursor: null, groups: [], unassigned_groups: [] }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  render(<Page />)
  expect((await screen.findByText('Loading users…')).closest('[role="status"]')).toBeTruthy()
  open()
  await waitFor(() => expect(screen.queryByText('Loading users…')).toBeNull())
})
