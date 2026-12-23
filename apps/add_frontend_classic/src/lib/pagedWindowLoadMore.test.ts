import { expect, it } from 'vitest'
import { createWindowLoadGate } from './pagedWindow'

it('does not let "Load more" cancel a first load or a new filter', () => {
  const gate = createWindowLoadGate()
  const filter = gate.begin('replace')!
  expect(gate.begin('append')).toBeNull()
  expect(filter.signal.aborted).toBe(false)
  expect(gate.settle(filter)).toEqual({ current: true, rerun: false })
  expect(gate.begin('append')).not.toBeNull()
})
