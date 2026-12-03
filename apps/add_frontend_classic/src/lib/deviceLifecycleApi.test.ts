import { describe, expect, it } from 'vitest'
import { ApiError } from '../api'
import { deviceFromResponse, explainLifecycleError, warningText } from './deviceLifecycleApi'

describe('device lifecycle errors', () => {
  it('maps structured and plain-string codes to plain words', () => {
    expect(explainLifecycleError(new ApiError(409, 'busy', {}, null, 'BACKUP_READ_ONLY'), 'x').summary).toMatch(/Use the main device/)
    expect(explainLifecycleError(new ApiError(409, 'NOT_IN_SERVICE'), 'x').summary).toMatch(/not in service/)
    expect(explainLifecycleError(new ApiError(409, 'UNLINK_FIRST'), 'x').summary).toMatch(/Unlink it first/)
    expect(explainLifecycleError(new ApiError(409, 'MAC_REUSED'), 'x').summary)
      .toBe('This board has already been set up again as a new device, so it cannot be restored.')
    expect(explainLifecycleError(new ApiError(404, 'Not Found'), 'x').summary).toBe('This device is no longer in ADD.')
    expect(explainLifecycleError(new ApiError(500, 'SOMETHING_NEW'), 'Fallback').summary).toBe('Fallback')
    expect(explainLifecycleError(new Error('offline'), 'Fallback').summary).toBe('offline')
  })

  it('says DEVICE_BUSY is a short wait for the row lock, not a running job', () => {
    const serverText = 'ADD is busy with this device right now (it is sending data or another change is running). Try again in a few seconds.'
    const failure = explainLifecycleError(new ApiError(409, serverText, {}, null, 'DEVICE_BUSY'), 'x')
    expect(failure.summary).toBe('ADD is busy with this device right now. Try again in a few seconds.')
    expect(failure.summary).not.toMatch(/Wait for it to finish|cannot be stopped/)
    expect(failure.details).toEqual([serverText])
    expect(explainLifecycleError(new ApiError(409, 'DEVICE_BUSY'), 'x').details).toEqual([])
  })

  it('reads devices and warnings defensively', () => {
    expect(deviceFromResponse({ connector_id: 'a' })).toMatchObject({ connector_id: 'a' })
    expect(deviceFromResponse({ device: { connector_id: 'b' } })).toMatchObject({ connector_id: 'b' })
    expect(deviceFromResponse(undefined)).toBeNull()
    expect(warningText('plain')).toBe('plain')
    expect(warningText({ message: 'object' })).toBe('object')
  })
})
