import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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

it('keeps the chosen tab in view on a phone when the count of a tab before it arrives late', async () => {
  let open = () => {}
  const gate = new Promise<void>((resolve) => { open = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), 'https://add.test')
    const history = pathname.endsWith('/historical-identities')
    if (history) await gate
    const body = pathname.endsWith('/connector-one') ? device : pathname.endsWith('/latest') ? { job: null }
      : { rows: [], next_cursor: null, groups: [], unassigned_groups: [], ...(history ? { totals: { unresolved_events: 25_814 } } : {}) }
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }))
  render(<Page />)
  const tab = await screen.findByRole('tab', { name: /CNIC changes/ })
  fireEvent.click(tab)
  await waitFor(() => expect(tab.getAttribute('aria-selected')).toBe('true'))
  await new Promise((resolve) => window.requestAnimationFrame(resolve))

  // The row is 358 px wide and was moved to its end. The longer count pushes the last tab 34 px out.
  const strip = screen.getByRole('tablist')
  let scrolled = 200
  Object.defineProperty(strip, 'scrollLeft', { configurable: true, get: () => scrolled, set: (value: number) => { scrolled = value } })
  const box = (left: number, width: number) => ({ left, width, right: left + width, top: 0, bottom: 40, height: 40, x: left, y: 0, toJSON: () => ({}) })
  strip.getBoundingClientRect = () => box(16, 358)
  tab.getBoundingClientRect = () => box((screen.getByRole('tab', { name: /Historical backlog/ }).textContent?.includes('25,814') ? 464 : 430) - scrolled, 144)
  open()
  await waitFor(() => expect(screen.getByRole('tab', { name: /Historical backlog/ }).textContent).toContain('25,814'))
  expect(tab.getBoundingClientRect().right).toBeLessThanOrEqual(strip.getBoundingClientRect().right)
  expect(tab.getBoundingClientRect().left).toBeGreaterThanOrEqual(strip.getBoundingClientRect().left)
})
