import { describe, expect, it } from 'vitest'
import { recoveryCard } from './recover'

describe('a started recovery that waits for its turn', () => {
  it('says that it waits, not that it reads the machine', () => {
    const job = { status: 'RUNNING', operator_state: 'WAITING_FOR_ITS_TURN', phase: 'WAITING_FOR_SAFE_WINDOW' }
    const words = recoveryCard({ ...job, wait_reason: 'COMMAND_ACTIVE' })
    expect(words).toMatchObject({ chip: 'Waiting for its turn', stage: 'waiting', live: false, action: 'pause' })
    expect(words.sentence).toBe('Waiting for another task on this device.')
    expect(recoveryCard(job).sentence).toBe('Continues by itself when it is its turn.')
  })
})
