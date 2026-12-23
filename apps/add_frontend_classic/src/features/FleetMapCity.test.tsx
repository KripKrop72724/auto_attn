import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Device } from '../types'
import { FleetMap } from './FleetMap'

const makeDevice = (overrides: Partial<Device> = {}): Device => ({
  connector_id: 'peshawar-six',
  hardware_id: 'e0:72:a1:00:00:06',
  zone_id: 'ZONE-PESHAWAR-06',
  zone_name: 'ZONE-PESHAWAR-06',
  device_id: '1',
  display_name: 'ZONE-PESHAWAR-06',
  state: 'ONLINE',
  connected: true,
  firmware_version: '2.7.3',
  onboarding_generation: 1,
  last_onboarded_at: null,
  last_seen_at: '2026-12-03T05:00:00Z',
  current_activity: 'LIVE_CAPTURE',
  last_error_code: null,
  zkt: null,
  ...overrides,
})
const lahore = makeDevice({ connector_id: 'lahore-one', zone_id: 'ZONE-LAHORE-01', zone_name: 'Lahore', display_name: 'ZONE-LAHORE-01' })
const props = { loading: false, onInspect: vi.fn(), onManageUsers: vi.fn(), formatRelativeTime: () => '4 seconds ago' }
const panel = () => document.getElementById('fleet-location-panel')
const circle = (city: string) => screen.getByRole('button', { name: new RegExp(`^${city}, `) })
const cityButton = (city: string) => screen.getByRole('button', { name: new RegExp(`^Open ${city} location`) })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

describe('the details of a city on the map', () => {
  it('come into view after a press on a city and never on live updates', () => {
    const scrolled: string[] = []
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: function (this: Element, options: unknown) { scrolled.push(`${this.tagName} ${JSON.stringify(options)}`) },
    })
    const both = ['ASIDE {"block":"nearest"}', 'HEADER {"block":"nearest"}']
    const { rerender } = render(<FleetMap {...props} devices={[makeDevice(), lahore]} />)
    expect(scrolled).toEqual([])
    fireEvent.click(cityButton('Lahore'), { detail: 1 })
    expect(scrolled).toEqual(both)
    rerender(<FleetMap {...props} devices={[makeDevice(), { ...lahore, last_seen_at: '2026-12-03T05:00:09Z' }]} />)
    expect(scrolled).toEqual(both)
    // Scrolled away and pressed once more: the open details come back.
    fireEvent.click(circle('Lahore'), { detail: 1 })
    expect(scrolled).toEqual([...both, ...both])
  })

  it.each([['circle', circle], ['button below the map', cityButton]])('get the keyboard when the %s is pressed with a key, not with the mouse', async (_, find) => {
    render(<FleetMap {...props} devices={[makeDevice(), lahore]} />)
    fireEvent.click(find('Peshawar'), { detail: 1 })
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(panel()).toBeTruthy()
    expect(document.activeElement).not.toBe(panel())
    fireEvent.click(find('Lahore'), { detail: 0 })
    await waitFor(() => expect(document.activeElement).toBe(panel()))
    expect(panel()!.getAttribute('aria-label')).toBe('Lahore devices')
  })

  it('close with the Esc key, from the circle and from inside, and are not read aloud at every update', () => {
    render(<FleetMap {...props} devices={[lahore]} />)
    fireEvent.click(circle('Lahore'), { detail: 1 })
    expect(panel()!.hasAttribute('aria-live')).toBe(false)
    fireEvent.keyDown(circle('Lahore'), { key: 'Escape' })
    expect(panel()).toBeNull()
    fireEvent.click(circle('Lahore'), { detail: 1 })
    fireEvent.keyDown(panel()!, { key: 'a' })
    expect(panel()).toBeTruthy()
    fireEvent.keyDown(panel()!, { key: 'Escape' })
    expect(panel()).toBeNull()
  })
})

describe('the map and its cards', () => {
  it('tell a screen reader the state of each device', () => {
    render(<FleetMap {...props} devices={[lahore, makeDevice({ connector_id: 'nowhere', zone_id: 'ZONE-XYZ-01', zone_name: '', display_name: 'ZONE-XYZ-01', state: 'OFFLINE', connected: false })]} />)
    fireEvent.click(circle('Lahore'), { detail: 1 })
    const state = (name: string) => document.getElementById(screen.getByRole('button', { name: `Inspect ${name}` }).getAttribute('aria-describedby')!)?.textContent
    expect(state('ZONE-LAHORE-01')).toBe('Online')
    expect(state('ZONE-XYZ-01')).toBe('Offline')
  })

  it('open a device in a new tab with Ctrl or the middle button', () => {
    const openTab = vi.fn()
    const inspect = vi.fn()
    vi.stubGlobal('open', openTab)
    render(<FleetMap {...props} onInspect={inspect} devices={[lahore]} />)
    fireEvent.click(circle('Lahore'), { detail: 1 })
    const card = screen.getByRole('button', { name: 'Inspect ZONE-LAHORE-01' })
    fireEvent.click(card, { ctrlKey: true })
    fireEvent(card, new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(openTab.mock.calls).toEqual([['/fleet/lahore-one', '_blank', 'noopener'], ['/fleet/lahore-one', '_blank', 'noopener']])
    expect(inspect).not.toHaveBeenCalled()
    fireEvent.click(card)
    expect(inspect).toHaveBeenCalledWith(lahore)
  })

  it('explain all four colours below the map', () => {
    render(<FleetMap {...props} devices={[lahore]} />)
    const legend = screen.getByLabelText('Map health legend')
    expect(Array.from(legend.children).map((entry) => [entry.className, entry.textContent])).toEqual([
      ['pattern-confirmed', 'Online'], ['pattern-waiting', 'Attention'], ['pattern-blocked', 'Critical'], ['pattern-notice', 'Warnings'],
    ])
  })

  it('open the name tag of Lahore to the right, away from Faisalabad', () => {
    render(<FleetMap {...props} devices={[lahore]} />)
    expect(circle('Lahore').classList.contains('label-right')).toBe(true)
  })
})
