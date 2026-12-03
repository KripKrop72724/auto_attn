import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import FirmwareProvisioning from './FirmwareProvisioning'

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

const bundle = (family: 'zkt' | 'hikvision', version: string) => ({
  firmware_family: family, bundle_id: `${family}-${version}`, hardware_profile: 'esp32s3-n16r8', version, git_sha: 'abc1234',
  partition_layout: 'ota', manifest_sha256: 'f'.repeat(64), signing_key_ids: ['key-1'], images: [], state: 'AVAILABLE', published_at: '2026-11-30T08:00:00Z',
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Prepare page terminal vendor', () => {
  it('reloads the provisioning capabilities for the chosen vendor', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    let releaseHikvision = () => {}
    const hikvisionGate = new Promise<void>((resolve) => { releaseHikvision = resolve })
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/v1/provisioning/capabilities') {
        const family = url.searchParams.get('firmware_family') === 'hikvision' ? 'hikvision' : 'zkt'
        if (family === 'hikvision') await hikvisionGate
        return json({
          enabled: true, supported_platforms: ['macos-arm64'], hardware_profile: 'esp32s3-n16r8', companion_min_version: '1.0.0',
          latest_bundle: family === 'hikvision' ? bundle('hikvision', '3.1.5') : bundle('zkt', '2.8.3'),
          can_start: family === 'zkt',
        })
      }
      if (url.pathname === '/api/v1/provisioning/companions') {
        return json({ rows: [{ companion_id: 'mac-1', platform: 'macos-arm64', application_version: '1.2.0', paired: true, revoked: false, online: true, update_required: false, paired_operator: 'admin', paired_at: null, last_contact_at: null }] })
      }
      if (url.pathname === '/api/v1/provisioning/sessions') return json({ rows: [], next_cursor: null, filtered_total: 0 })
      if (url.pathname === '/api/v1/devices') return json({ rows: [] })
      if (url.pathname === '/api/v1/provisioning/companion-releases/latest') throw new Error('not needed')
      return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
    const router = createMemoryRouter([{ path: '/', element: <FirmwareProvisioning revision={0} toast={toast} username="admin" onSection={vi.fn()} /> }])
    render(<RouterProvider router={router} />)
    expect(await screen.findByText(/Zone Lite 2\.8\.3 \(ZKT\)/)).toBeTruthy()
    const vendor = await screen.findByLabelText('Terminal vendor')
    fireEvent.change(vendor, { target: { value: 'hikvision' } })
    expect(await screen.findByText('Checking bundle…')).toBeTruthy()
    const connect = screen.getByRole('button', { name: /Connect through/ }) as HTMLButtonElement
    expect(connect.disabled).toBe(true)
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).includes('firmware_family=hikvision'))).toBe(true))
    releaseHikvision()
    expect(await screen.findByText(/Zone Lite 3\.1\.5 \(Hikvision\)/)).toBeTruthy()
    expect(connect.disabled).toBe(true)
  })

  it('never shows the previous vendor bundle as current when the check fails', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    let hikvisionFails = true
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname === '/api/v1/provisioning/capabilities') {
        const family = url.searchParams.get('firmware_family') === 'hikvision' ? 'hikvision' : 'zkt'
        if (family === 'hikvision' && hikvisionFails) {
          return new Response(JSON.stringify({ detail: 'Server error' }), { status: 500, headers: { 'Content-Type': 'application/json' } })
        }
        return json({
          enabled: true, supported_platforms: ['macos-arm64'], hardware_profile: 'esp32s3-n16r8', companion_min_version: '1.0.0',
          latest_bundle: family === 'hikvision' ? bundle('hikvision', '3.1.5') : bundle('zkt', '2.8.3'),
          can_start: true,
        })
      }
      if (url.pathname === '/api/v1/provisioning/companions') {
        return json({ rows: [{ companion_id: 'mac-1', platform: 'macos-arm64', application_version: '1.2.0', paired: true, revoked: false, online: true, update_required: false, paired_operator: 'admin', paired_at: null, last_contact_at: null }] })
      }
      if (url.pathname === '/api/v1/provisioning/sessions') return json({ rows: [], next_cursor: null, filtered_total: 0 })
      if (url.pathname === '/api/v1/devices') return json({ rows: [] })
      return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }
    const router = createMemoryRouter([{ path: '/', element: <FirmwareProvisioning revision={0} toast={toast} username="admin" onSection={vi.fn()} /> }])
    render(<RouterProvider router={router} />)
    expect(await screen.findByText(/Zone Lite 2\.8\.3 \(ZKT\)/)).toBeTruthy()
    const connect = (await screen.findByRole('button', { name: /Connect through/ })) as HTMLButtonElement
    await waitFor(() => expect(connect.disabled).toBe(false))
    fireEvent.change(await screen.findByLabelText('Terminal vendor'), { target: { value: 'hikvision' } })
    expect(await screen.findByText('The bundle for Hikvision could not be checked.')).toBeTruthy()
    expect(screen.queryByText(/Zone Lite 2\.8\.3/)).toBeNull()
    expect(connect.disabled).toBe(true)
    hikvisionFails = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText(/Zone Lite 3\.1\.5 \(Hikvision\)/)).toBeTruthy()
    await waitFor(() => expect(connect.disabled).toBe(false))
  })
})
