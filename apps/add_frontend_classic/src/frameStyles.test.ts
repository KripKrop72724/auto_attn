import { beforeAll, describe, expect, it } from 'vitest'

// The test tool hands out style files empty, so this reads the file itself
// (the screens have no types for Node, therefore the name in a variable).
const files: string = 'node:fs/promises'
let styles = ''
beforeAll(async () => {
  const { readFile } = await import(/* @vite-ignore */ files)
  styles = await readFile(new URL(import.meta.url).pathname.replace('frameStyles.test.ts', 'styles.css'), 'utf8')
})

// The tests have no real layout, so these only guard the lines that the
// windows and messages depend on. Places are checked in a real browser.
const rule = (selector: string, from = 0) => {
  const start = styles.indexOf(`${selector} {`, from)
  expect(start, selector).toBeGreaterThanOrEqual(0)
  return styles.slice(start, styles.indexOf('}', start))
}

describe('frame styles', () => {
  it('keeps invisible texts inside the scrolling page, so ADD cannot slide off the screen', () => {
    expect(rule('.app-workspace')).toMatch(/position: relative;/)
  })

  it('gives the top bar and the phone menu a solid colour', () => {
    const phone = styles.indexOf('@media (max-width: 760px) {\n  :root')
    expect(rule('.app-header')).toMatch(/background: var\(--canvas\);/)
    expect(styles).toMatch(/\.app-header \{ padding: 0 8px 0 16px; background: var\(--surface\); \}/)
    expect(rule('  .app-sidebar', phone)).toMatch(/background: var\(--surface\);/)
    for (const bar of styles.match(/^\s*\.app-(?:header|sidebar) \{[^}]*\}/gm) || []) expect(bar).not.toMatch(/blur|rgba/)
  })

  it('stops above the button bar when a window scrolls to a box or a refusal', () => {
    expect(rule('.dialog-panel')).toMatch(/scroll-padding-bottom: 96px;/)
    expect(styles).toMatch(/\.dialog-panel \{ width: 100%;[^}]*scroll-padding-bottom: 130px; \}/)
    expect(styles).toContain('.dialog-body:has(> [role="alert"]) > :not([role="alert"]) { overflow-anchor: none; }')
  })

  it('places messages away from the buttons of a window and of the dark bar on Users', () => {
    expect(rule('#overlay-root:has(.dialog-backdrop) .toast')).toMatch(/top: 12px; bottom: auto; left: 12px; right: auto;/)
    expect(rule('#overlay-root:has(.device-drawer) .toast')).toMatch(/left: auto; right: 864px;/)
    expect(rule('body:has(.bulk-selection-bar) .toast')).toMatch(/bottom: 122px;/)
  })

  it('tightens windows on low screens after the rules it replaces', () => {
    const low = styles.indexOf('@media (min-width: 521px) and (max-height: 720px)')
    expect(low).toBeGreaterThan(styles.indexOf('.dialog-panel .dialog-body > .dialog-actions:last-child { position: sticky;'))
    expect(rule('  .dialog-panel:not(.device-drawer)', low)).toMatch(/max-height: calc\(100dvh - 16px\);/)
  })
})
