import { cleanup, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { FirmwareHealth } from './FirmwareHealth'

afterEach(cleanup)

it('writes the storage of a board in KB, as the other pages do', () => {
  render(<FirmwareHealth bootId="current" observedAt={new Date().toISOString()} diagnostics={{
    schema_version: 1, boot_id: 'current', delivery_authority: 'ADD', workers: [], queues: [],
    storage: { durability: 'HEALTHY', persistence_verified: true, recovery_complete: true, used_bytes: 2048, total_bytes: 4096 },
  }} />)
  expect(within(screen.getByText('Storage used / total').parentElement!).getByText('2 KB / 4 KB')).toBeTruthy()
})
