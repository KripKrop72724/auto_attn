import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PublicDevice, PublicStatusSnapshot } from '../publicStatus'
import PublicStatus from './PublicStatus'

class Stream extends EventTarget {
  static latest: Stream
  close = vi.fn()
  constructor() {
    super()
    Stream.latest = this
  }
}

const device = (name: string, zone: 'life' | 'health', status: 'online' | 'offline', reason: string | null = null): PublicDevice => ({
  name, location: name, unit: null, zone, code: name, status, since: '2026-10-24T07:03:00Z',
  reason_code: reason ? 'no_internet' : null, reason, reason_detail: reason ? 'The device may be switched off.' : null,
}) as PublicDevice

const snapshotOf = (devices: PublicDevice[]): PublicStatusSnapshot => {
  const count = (rows: PublicDevice[]) => {
    const online = rows.filter((row) => row.status === 'online').length
    return { total: rows.length, online, offline: rows.length - online }
  }
  return {
    updated_at: new Date().toISOString(),
    ...count(devices),
    zones: ([['life', 'Life'], ['health', 'Health']] as const).map(([zone, name]) => ({ zone, name, ...count(devices.filter((row) => row.zone === zone)) })),
    devices,
  }
}

const usual = [device('Abbottabad', 'life', 'online'), device('Bahawalpur', 'life', 'offline', 'No internet'), device('Swat', 'health', 'online')]
let first = usual

beforeEach(() => {
  first = usual
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(snapshotOf(first)))))
  vi.stubGlobal('EventSource', Stream)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const push = (devices: PublicDevice[]) => act(() => {
  Stream.latest.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(snapshotOf(devices)) }))
})
const names = (card: HTMLElement) => within(card).getAllByRole('listitem').map((row) => row.querySelector('.ps-device-name')!.textContent)

describe('the lists of the public status page', () => {
  it('shows only the offline devices of one list, and all again', async () => {
    render(<PublicStatus />)
    const life = await screen.findByRole('region', { name: 'Life' })
    expect(names(life)).toEqual(['Abbottabad', 'Bahawalpur'])
    fireEvent.click(within(life).getByRole('button', { name: '1 offline · show only these' }))
    expect(names(life)).toEqual(['Bahawalpur'])
    expect(names(screen.getByRole('region', { name: 'Health' }))).toEqual(['Swat'])
    fireEvent.click(within(life).getByRole('button', { name: '1 offline · show all' }))
    expect(names(life)).toEqual(['Abbottabad', 'Bahawalpur'])
  })

  it('returns to the full list when the last offline device is back, and stays there', async () => {
    render(<PublicStatus />)
    const life = await screen.findByRole('region', { name: 'Life' })
    fireEvent.click(within(life).getByRole('button'))
    push([device('Abbottabad', 'life', 'online'), device('Bahawalpur', 'life', 'online'), usual[2]])
    expect(names(life)).toEqual(['Abbottabad', 'Bahawalpur'])
    expect(within(life).queryByRole('button')).toBeNull()
    push(usual)
    expect(names(life)).toEqual(['Abbottabad', 'Bahawalpur'])
  })

  it('has a link to each list with the counts of its card', async () => {
    render(<PublicStatus />)
    const links = within(await screen.findByRole('navigation', { name: 'Go to a list' })).getAllByRole('link')
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['Life 1 of 2 online', '#ps-zone-life'], ['Health 1 of 1 online', '#ps-zone-health'],
    ])
    for (const link of links) expect(document.querySelector(link.getAttribute('href')!)?.tagName).toBe('H2')
  })

  it('says that a device without a reason is coming back, and shows no green 0', async () => {
    first = [device('Bahawalpur', 'life', 'offline')]
    render(<PublicStatus />)
    const life = await screen.findByRole('region', { name: 'Life' })
    expect(within(life).getByText('Coming back online.')).toBeTruthy()
    const tile = within(screen.getByRole('region', { name: 'All devices' })).getByText('Online').parentElement!
    expect(tile.className).not.toContain('is-online')
    push(usual)
    expect(tile.className).toContain('is-online')
    expect(screen.queryByText('Coming back online.')).toBeNull()
  })
})
