import { describe, expect, it } from 'vitest'
import { ApiError } from '../api'
import { lastContact } from '../App'
import { explainOperatorError } from '../features/AlertResolveDialog'
import { fleetDevicePattern } from '../fleetLocations'
import type { Device, DeviceRedundancy } from '../types'
import { explainLifecycleError, lifecycleErrorText } from './deviceLifecycleApi'
import { groupProblem, isDeviceConnected, runningOnBackup, stateWord } from './redundancy'

const pair = (role: DeviceRedundancy['role'], extra: Partial<DeviceRedundancy> = {}): DeviceRedundancy => ({
  role, primary_connector_id: null, primary_display_name: null, backup_connector_ids: [], group_state: 'OK', dup_name: false, ...extra,
})
const main = {
  connector_id: 'main', display_name: 'main', state: 'OFFLINE', connected: false, redundancy: pair('PRIMARY', { backup_connector_ids: ['dup'] }),
} as unknown as Device
const dup = {
  connector_id: 'dup', display_name: 'dup', state: 'ONLINE', connected: true, redundancy: pair('BACKUP', { primary_connector_id: 'main' }),
} as unknown as Device
const refused = (status: number, message: string, code: string | null = null) => new ApiError(status, message, {}, null, code)

describe('the word for a board and its connection', () => {
  it('does not call a connected device with a problem offline', () => {
    const degraded = { ...main, state: 'DEGRADED', connected: true } as Device
    expect(isDeviceConnected(degraded)).toBe(true)
    expect(runningOnBackup(degraded, [degraded, dup])).toBe(false)
    expect(stateWord(degraded)).toBe('Degraded')
    // The map keeps its amber colour for a main device whose backup is online.
    expect(fleetDevicePattern({ ...degraded, state: 'QUARANTINED_DUPLICATE_SERIAL' } as Device, [degraded, dup])).toBe('waiting')
  })

  it('calls a silent device offline, and a healthy one online while it reconnects for some seconds', () => {
    expect(isDeviceConnected(main)).toBe(false)
    expect(runningOnBackup(main, [main, dup])).toBe(true)
    expect(stateWord(main)).toBe('Offline')
    expect(isDeviceConnected({ ...dup, connected: false } as Device)).toBe(true)
    expect(isDeviceConnected({ ...main, connected: true } as Device)).toBe(false)
    expect(stateWord({ ...dup, state: 'ONLINE_WITH_WARNINGS' } as Device)).toBe('Online')
  })

  it('says "never" in the middle of a sentence', () => {
    expect(lastContact(null)).toBe('never')
    expect(lastContact(new Date(Date.now() - 3 * 3_600_000).toISOString())).toBe('3 hours ago')
  })

  it('does not ask for a rename that ADD cannot do', () => {
    expect(groupProblem('NAME_MISMATCH')).toMatch(/nothing needs to be done/)
    expect(groupProblem('NAME_MISMATCH')).not.toMatch(/Rename/)
  })
})

describe('refusal messages', () => {
  it('leaves out the code at the end of a sentence', () => {
    const text = (message: string) => explainLifecycleError(refused(409, message, 'SOMETHING_ELSE'), 'x').summary
    expect(text('Wait for it to finish, then try again (WRITE_IN_PROGRESS)')).toBe('Wait for it to finish, then try again.')
    expect(text('Unlink the board. (WRITE_IN_PROGRESS).')).toBe('Unlink the board.')
    expect(text('Both devices must read the same kind of machine (ZKTeco or Hikvision)')).toBe('Both devices must read the same kind of machine (ZKTeco or Hikvision)')
    expect(lifecycleErrorText(refused(409, 'SOMETHING_ELSE'), 'Refresh could not be queued.')).toBe('Refresh could not be queued.')
  })

  it('keeps the second sentence only when it names something new', () => {
    const holder = 'This board has been set up again as Swat 02. Remove that device first if you want this one back.'
    expect(explainLifecycleError(refused(409, holder, 'MAC_REUSED'), 'x').details).toEqual([holder])
    expect(explainLifecycleError(refused(409, 'This device is the main device for other backups. Unlink them first (UNLINK_FIRST)', 'UNLINK_FIRST'), 'x').details)
      .toEqual(['This device is the main device for other backups. Unlink them first.'])
    expect(explainLifecycleError(refused(409, 'A device cannot be its own backup (SELF_LINK)', 'SELF_LINK'), 'x').details).toEqual([])
  })

  it('names the right step for a broken main device', () => {
    const text = lifecycleErrorText(refused(409, 'UNLINK_FIRST'), 'x')
    expect(text).toMatch(/use Controls › Remove from ADD/)
    expect(text).toMatch(/open the backup and press Unlink there/)
  })

  it('says that ADD closes a workflow alert by itself, once', () => {
    const known = 'This alert cannot be closed by hand here. ADD closes it by itself when its cause is settled.'
    for (const general of ['Its own review workflow resolves this alert.', 'Closes by itself when it is over. If it stays, tell IT.']) {
      expect(explainOperatorError(refused(409, general, 'ALERT_WORKFLOW_OWNED'), 'x')).toMatchObject({ summary: known, details: [] })
    }
    expect(explainOperatorError(refused(409, 'Not over yet. ADD closes it by itself when it is over.', 'ALERT_CONDITION_CURRENT'), 'x').details).toEqual([])
    const specific = 'Another device may still be using this same terminal. Settle that first.'
    expect(explainOperatorError(refused(409, specific, 'ALERT_CONDITION_CURRENT'), 'x').details).toEqual([specific])
  })
})
