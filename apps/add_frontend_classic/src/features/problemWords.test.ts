import { describe, expect, it } from 'vitest'
import { nextStep } from './problemWords'

describe('what to do about a problem', () => {
  it.each(['ADD_SOURCE_TAIL_STALE_GENERATION', 'ESP_DELIVERY_WORKER_FAULT', 'ESP_FATAL', 'ESP_LOCAL_FAILURE', 'HEARTBEAT_STALE'])(
    '%s sends people to IT and never asks them to unplug the ESP', (code) => {
      expect(nextStep({ code, next_step: 'Ask someone at the place to unplug the small link box next to the machine, wait 10 seconds and plug it back in.' }))
        .toBe('Call IT. Do not unplug the ESP.')
    })

  it('uses the names of the live screens', () => {
    expect(nextStep({ code: 'USER_CNIC_FORMAT_SUSPECT', next_step: 'Confirm each CNIC with HR and enter it in People.' }))
      .toBe('Confirm each CNIC with HR and enter it on the Users page.')
  })

  it('keeps the sentence of the server for an unknown code and has none without it', () => {
    expect(nextStep({ code: 'SOMETHING_NEW', next_step: 'Open the device for details.' })).toBe('Open the device for details.')
    expect(nextStep({ code: 'SOMETHING_NEW' })).toBeNull()
  })
})
