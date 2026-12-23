import { describe, expect, it } from 'vitest'
import { deviceActivity } from './hikvisionHealth'
import type { Device } from './types'

const zkt = { firmware_family: 'zkt', state: 'ONLINE', connected: true, current_activity: 'LIVE_CAPTURE' } as Device
const link = (state: string) => ({ state }) as Device['terminal_link']

describe('Activity of a device that ADD or the terminal has lost', () => {
  it('does not promise live capture for an offline device', () => {
    expect(deviceActivity({ ...zkt, state: 'OFFLINE', connected: false })).toBe('Not connected')
    expect(deviceActivity({ ...zkt, state: 'OFFLINE', connected: true })).toBe('Reconnecting')
  })

  it('says that nothing is captured while the terminal does not answer', () => {
    expect(deviceActivity({ ...zkt, terminal_link: link('DISCONNECTED') })).toBe('No live capture')
    expect(deviceActivity({ ...zkt, terminal_link: link('ERROR') })).toBe('No live capture')
    expect(deviceActivity({ ...zkt, terminal_link: link('CONNECTED') })).toBe('Live capture')
  })

  it('stays calm during a short reconnect of an online device', () => {
    expect(deviceActivity({ ...zkt, connected: false })).toBe('Live capture')
  })

  it('keeps the connection words of Hikvision devices', () => {
    const hikvision = { ...zkt, firmware_family: 'hikvision', state: 'OFFLINE' } as Device
    expect(deviceActivity({ ...hikvision, connected: false })).toBe('ESP disconnected from ADD')
    expect(deviceActivity({ ...hikvision, connected: true })).toBe('Reconnecting')
  })
})
