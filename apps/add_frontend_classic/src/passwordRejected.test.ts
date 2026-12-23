import { describe, expect, it } from 'vitest'
import { ApiError, passwordRejected, SESSION_CHANGED_CODE, SESSION_CHANGED_MESSAGE } from './api'

describe('passwordRejected', () => {
  it('is true only when the typed password was wrong', () => {
    expect(passwordRejected(new ApiError(403, 'Password confirmation failed.'))).toBe(true)
    expect(passwordRejected(new ApiError(403, SESSION_CHANGED_MESSAGE, {}, null, SESSION_CHANGED_CODE))).toBe(false)
    expect(passwordRejected(new ApiError(409, 'Device already has an active command.'))).toBe(false)
    expect(passwordRejected(new TypeError('Failed to fetch'))).toBe(false)
  })
})
