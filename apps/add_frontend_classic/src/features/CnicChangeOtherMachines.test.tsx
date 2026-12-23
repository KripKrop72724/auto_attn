import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PastAttendanceBlock } from './CnicChangePastAttendance'

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
const show = (preview: () => Response) => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
    String(input).endsWith('/cnic-change-preview') ? preview() : response({ oracle_ready: true })
  )))
  render(<PastAttendanceBlock connectorId="connector-one" userKey="user-one" cnic="3520212345671" savedCnic="3520212345678" value="UPDATE" onChange={() => {}} />)
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('opens a named machine in a second tab, so what is typed stays', async () => {
  show(() => response({
    total: 3, in_oracle: 3, first_at: '2026-03-03T04:10:00Z', last_at: '2026-12-01T04:00:00Z', new_cnic_in_hr: true, old_cnic_in_hr: false, oracle_ready: true,
    other_devices: [{ connector_id: 'c2', device_name: 'LF-ZONE-SWAT-02' }, { connector_id: null, device_name: 'BLD9-01' }],
  }))
  const link = await screen.findByRole('link', { name: 'LF-ZONE-SWAT-02' })
  expect(link.getAttribute('href')).toBe('/users/c2')
  expect(link.getAttribute('target')).toBe('_blank')
  expect(screen.queryByRole('link', { name: 'BLD9-01' })).toBeNull()
  expect(link.closest('.cnic-change-fact')?.textContent).toBe('Also change it on: LF-ZONE-SWAT-02, BLD9-01. Each machine keeps its own copy of the CNIC.')
  // Pressing it leaves this form as it is.
  link.addEventListener('click', (event) => event.preventDefault())
  fireEvent.click(link)
  expect(screen.getByRole('radio', { name: /Same person/ })).toBeTruthy()
})

it('still shows the dashboard\'s own reason when it refused the check', async () => {
  show(() => response({ detail: { code: 'CNIC_CHANGE_USER_NOT_FOUND', message: 'This person was not found on this machine.' } }, 404))
  expect(await screen.findByText(/This person was not found on this machine\./)).toBeTruthy()
  expect(screen.queryByText(/could not be checked right now/)).toBeNull()
})
