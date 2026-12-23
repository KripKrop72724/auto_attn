import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import InstallerAppDownload from './InstallerAppDownload'

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'
const PHONE = 'Mozilla/5.0 (Linux; Android 15; Pixel 9)'
const HINT = 'This app runs only on a Windows or Mac computer. Open this page there to install it.'

const file = (platform: string, filename: string) => ({
  platform, arch: 'x64', kind: 'setup', filename, size: 86_123_456, sha256: 'a'.repeat(64), download_path: `/api/v1/installer/apps/1.1.0/${filename}`,
})
const published = {
  latest: { version: '1.1.0', git_sha: 'c'.repeat(40), published_at: '2026-11-04T09:30:00Z', files: [file('windows', 'Setup.exe'), file('macos', 'Setup.dmg')] },
  min_app_version: '1.0.0',
}
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })
const toast = { toast: null, notice: vi.fn(), error: vi.fn(), dismiss: vi.fn() }

function renderAs(userAgent: string, answer: () => Response | Promise<Response>, maxTouchPoints = 0) {
  vi.stubGlobal('navigator', { ...navigator, userAgent, maxTouchPoints })
  vi.stubGlobal('fetch', vi.fn(async () => answer()))
  render(<InstallerAppDownload toast={toast} />)
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Installer box hints', () => {
  it('tells phones and iPads that the app runs only on a computer, and keeps both downloads', async () => {
    for (const [agent, touch] of [[PHONE, 5], [MAC, 5]] as const) {
      renderAs(agent, () => json(published), touch)
      expect(await screen.findByText(HINT)).toBeTruthy()
      expect(screen.getByRole('link', { name: 'Download for Windows' })).toBeTruthy()
      expect(screen.getByRole('link', { name: 'Download for Mac' })).toBeTruthy()
      cleanup()
    }
  })

  it('says nothing of the kind on a computer', async () => {
    for (const agent of [WINDOWS, MAC]) {
      renderAs(agent, () => json(published))
      await screen.findByRole('link', { name: 'Download for Windows' })
      expect(screen.queryByText(HINT)).toBeNull()
      cleanup()
    }
  })

  it('says that it is looking again after Try again', async () => {
    let answer = () => {}
    const gate = new Promise<void>((resolve) => { answer = resolve })
    let calls = 0
    renderAs(WINDOWS, async () => {
      calls += 1
      if (calls === 1) return json({ rows: [] })
      await gate
      return json(published)
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(screen.getByText('Looking for the latest app…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    // The pressed button is gone; the keyboard stays on this card.
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'State Life Device Installer' }))
    answer()
    expect(await screen.findByRole('link', { name: 'Download for Windows' })).toBeTruthy()
  })
})
