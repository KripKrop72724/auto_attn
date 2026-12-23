import { describe, expect, it } from 'vitest'
import type { Device } from '../types'
import { OFFLINE_REASONS, offlineReason, plainWords } from './offlineReason'

const since = '2026-12-01T08:42:30Z'
const device = (overrides: Partial<Device>) => ({
  connector_id: 'connector-one', state: 'OFFLINE', connected: false, zkt: null,
  public_status: { status: 'offline', since, reason_code: 'no_internet' }, ...overrides,
}) as Device

describe('why a device is offline', () => {
  it('gives the words of the status page and the start time', () => {
    expect(offlineReason(device({}))).toEqual({ ...OFFLINE_REASONS.no_internet, code: 'no_internet', since })
    expect(offlineReason(device({
      state: 'ONLINE_WITH_WARNINGS', connected: true,
      terminal_link: { state: 'DISCONNECTED' } as Device['terminal_link'],
      public_status: { status: 'offline', since, reason_code: 'machine_not_responding' },
    }))?.heading).toBe('Machine not responding')
  })

  it.each([
    ['the status page has not counted it online again yet', { state: 'ONLINE', connected: true }],
    ['the line is open again and it is reconnecting', { connected: true }],
    ['it is a spare', { is_spare: true }],
    ['the reason is not known here', { public_status: { status: 'offline', since, reason_code: 'something_new' } }],
    ['the server sends no answer', { public_status: null }],
    ['the status page says online', { public_status: { status: 'online', since, reason_code: null } }],
  ] as [string, Partial<Device>][])('gives no reason when %s', (_name, overrides) => {
    expect(offlineReason(device(overrides))).toBeNull()
  })

  it('says it for a connected device that is not in use yet', () => {
    for (const reason_code of ['attendance_off', 'not_set_up']) {
      expect(offlineReason(device({ state: 'ONLINE', connected: true, public_status: { status: 'offline', since, reason_code } }))?.heading)
        .toBe(OFFLINE_REASONS[reason_code].heading)
    }
  })
})

describe('plain words of the server', () => {
  it('says ESP and names the pages of the live screens', () => {
    expect(plainWords('Link box cannot save attendance safely')).toBe('ESP cannot save attendance safely')
    expect(plainWords('Two link boxes claim the same machine')).toBe('Two ESPs claim the same machine')
    expect(plainWords('Run Recover attendance for this machine; tell IT if it happens again.'))
      .toBe('Open Reconciliation, choose this device and press “Reconcile now”; tell IT if it happens again.')
    expect(plainWords("Check the link box's power adapter and socket; try another socket.")).toBe("Check the ESP's power adapter and socket.")
    expect(plainWords(null)).toBe('')
  })

  it('says punch and ADD like every other page', () => {
    expect(plainWords("Machine records no longer match the dashboard's copy")).toBe("Machine records no longer match ADD's copy")
    expect(plainWords('The dashboard reported something this page has no words for yet.')).toBe('ADD reported something this page has no words for yet.')
    expect(plainWords('Check-ins set aside for checking')).toBe('Punches set aside for checking')
    expect(plainWords('A check-in may belong to someone else')).toBe('A punch may belong to someone else')
    expect(plainWords('3 recent check-ins may be missing')).toBe('3 recent punches may be missing')
    expect(plainWords('Check-in phone messages paused')).toBe('Phone notifications paused')
  })
})
