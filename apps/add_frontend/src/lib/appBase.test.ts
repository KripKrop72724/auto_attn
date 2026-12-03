import { describe, expect, it } from 'vitest'
import { APP_BASE, LOGO_SRC, appHref } from './appBase'

describe('appHref', () => {
  it('adds the /new base to page addresses', () => {
    expect(appHref('/home', '/new')).toBe('/new/home')
    expect(appHref('/devices/abc?tab=summary', '/new')).toBe('/new/devices/abc?tab=summary')
    expect(appHref('/attendance?status=problem', '/new')).toBe('/new/attendance?status=problem')
  })

  it('leaves server addresses, the status page and other links alone', () => {
    expect(appHref('/api/v1/provisioning/sessions/1/receipt', '/new')).toBe('/api/v1/provisioning/sessions/1/receipt')
    expect(appHref('/events/public/v1/status', '/new')).toBe('/events/public/v1/status')
    expect(appHref('/health/ui', '/new')).toBe('/health/ui')
    expect(appHref('/status', '/new')).toBe('/status')
    expect(appHref('/status/', '/new')).toBe('/status/')
    expect(appHref('#provision-mac', '/new')).toBe('#provision-mac')
    expect(appHref('https://example.test/x', '/new')).toBe('https://example.test/x')
    expect(appHref('//example.test/x', '/new')).toBe('//example.test/x')
    expect(appHref('/new/home', '/new')).toBe('/new/home')
  })

  it('keeps page names that only start like a server address', () => {
    expect(appHref('/apis', '/new')).toBe('/new/apis')
    expect(appHref('/statuses', '/new')).toBe('/new/statuses')
  })

  it('changes nothing at the root (unit tests)', () => {
    expect(APP_BASE).toBe('')
    expect(appHref('/home')).toBe('/home')
    expect(LOGO_SRC).toBe('/state-life-logo.png')
  })
})
