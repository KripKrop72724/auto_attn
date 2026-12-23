import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useToast } from '../App'
import { ReconciliationView } from './Reconciliation'
import { UsersView } from './UsersWorkspace'

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined))) })
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function Users() {
  return <UsersView devices={[]} selectedDeviceId="" onSelectDevice={() => undefined} revision={0} refreshFleet={async () => undefined} toast={useToast()} />
}
function Reconcile() {
  return <ReconciliationView devices={[]} revision={0} toast={useToast()} />
}

it('Users: the terminal list says that the terminals are loading, not that none matches', async () => {
  render(<Users />)
  const list = within(await screen.findByRole('listbox', { name: 'Authorized terminals' }))
  expect(list.getByText('Loading terminals…')).toBeTruthy()
  expect(list.queryByText(/No authorized terminals match/)).toBeNull()
})

it('Reconciliation: the terminal list and “Bulk reconcile” say so too, without a number', async () => {
  render(<Reconcile />)
  fireEvent.click(screen.getByRole('button', { name: 'Select terminal' }))
  const list = within(await screen.findByRole('listbox', { name: 'Authorized terminals' }))
  expect(list.getByText('Loading terminals…')).toBeTruthy()
  expect(list.queryByText(/No authorized terminals match/)).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: /Bulk reconcile/ }))
  const bulk = within(screen.getByRole('region', { name: 'Reconcile several terminals' }))
  expect(bulk.getByText('Loading terminals…')).toBeTruthy()
  expect(bulk.queryByText('No terminals match this filter.')).toBeNull()
  expect(bulk.getByText(/^Select all/).textContent).toBe('Select all')
})
