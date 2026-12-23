import { beforeAll, describe, expect, it } from 'vitest'

// The test tool hands out style files empty, so this reads the files itself
// (the screens have no types for Node, therefore the name in a variable).
const files: string = 'node:fs/promises'
let styles = ''
let firstPage = ''
beforeAll(async () => {
  const { readFile } = await import(/* @vite-ignore */ files)
  const here = new URL(import.meta.url).pathname
  styles = await readFile(here.replace('lookStyles.test.ts', 'styles.css'), 'utf8')
  firstPage = await readFile(here.replace('src/lookStyles.test.ts', 'index.html'), 'utf8')
})

// The tests have no real layout, so these only guard single lines that are easy to lose. Places are checked in a real browser.
const rule = (selector: string) => {
  const start = styles.indexOf(`\n${selector} {`)
  expect(start, selector).toBeGreaterThanOrEqual(0)
  return styles.slice(start, styles.indexOf('}', start))
}
const block = (start: string) => {
  const from = styles.indexOf(start)
  expect(from, start).toBeGreaterThanOrEqual(0)
  return styles.slice(from, styles.indexOf('\n}', from))
}

describe('look of every page', () => {
  it('gives the letters of small labels their full height', () => {
    expect(rule('.status-badge')).toMatch(/height: 22px;[^}]*line-height: 1\.5;/)
  })

  it('keeps the red border of a wrong box while the mouse rests on it', () => {
    expect(styles).toContain(':where(input, select, textarea):hover:not(:disabled, [aria-invalid="true"]) { border-color: #a9b2bf; }')
  })

  it('shows the whole blue line under the chosen tab', () => {
    for (const row of ['.section-tabs', '.tabs']) {
      expect(rule(row)).toMatch(/overflow-y: hidden;/)
      expect(rule(row)).toMatch(/box-shadow: inset 0 -1px 0 var\(--border\);/)
      expect(rule(row)).not.toMatch(/border-bottom/)
      expect(rule(`${row} button`)).not.toMatch(/margin-bottom/)
    }
  })

  it('keeps the letters in boxes at 16px on phones, so an iPhone does not enlarge the page', () => {
    expect(block('@media (pointer: coarse) and (max-width: 767px)')).toMatch(/input, select, textarea \{ font-size: 16px; \}/)
  })

  it('keeps the X of a window at its full size beside a long name', () => {
    expect(rule('.dialog-header .icon-button')).toMatch(/flex: none;/)
  })

  it('gives a tick box the same keyboard frame as a button, after the rule for all boxes', () => {
    const all = styles.indexOf(':where(input, select, textarea):focus {')
    expect(all).toBeGreaterThan(0)
    expect(styles.indexOf(':where(input[type="checkbox"], input[type="radio"]):focus-visible { outline: 2px solid var(--brand);')).toBeGreaterThan(all)
  })

  it('prints whole pages, and only the window when one is open', () => {
    const paper = block('@media print')
    expect(paper).toMatch(/\.app-shell, \.app-workspace \{ display: block; height: auto; overflow: visible; \}/)
    expect(paper).toMatch(/#root\[inert\] \{ display: none; \}/)
    // Lists that scroll by themselves are not cut on the paper.
    for (const list of ['.user-directory-table', '.recovery-candidate-table', '.release-exclusions > div', '.direct-send-list', '.attendance-direct-check ul']) {
      expect(paper.split('}').some((part) => part.includes(list) && part.includes('max-height: none !important; overflow: visible !important;')), list).toBe(true)
    }
    // The only hint that more rows exist stays on the paper.
    expect(paper).not.toMatch(/load-more/)
  })

  it('says something before the program itself has arrived', () => {
    const root = firstPage.slice(firstPage.indexOf('<div id="root">'), firstPage.indexOf('<div id="overlay-root">'))
    expect(root).toContain('Opening Attendance Device Dashboard…')
    expect(root).toContain('<p class="boot-hint">If nothing happens, reload this page.</p>')
    expect(rule('.boot-hint')).toMatch(/visibility: hidden; animation: boot-hint-show 0s linear 6s forwards;/)
    // The safety rules of the page allow no style or script written into it.
    expect(root).not.toMatch(/style=|<script/)
  })
})
