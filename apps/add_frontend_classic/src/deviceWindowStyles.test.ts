import { beforeAll, describe, expect, it } from 'vitest'

// The test tool hands out style files empty, so this reads the file itself
// (the screens have no types for Node, therefore the name in a variable).
const files: string = 'node:fs/promises'
let styles = ''
let phone = ''
beforeAll(async () => {
  const { readFile } = await import(/* @vite-ignore */ files)
  styles = await readFile(new URL(import.meta.url).pathname.replace('deviceWindowStyles.test.ts', 'styles.css'), 'utf8')
  phone = styles.slice(styles.indexOf('@media (max-width: 760px) {\n  :root'))
})

// The tests have no real layout, so these only guard the lines that the
// device window depends on. Places are checked in a real browser.
describe('device window styles', () => {
  it('gives the last contact its own line on phones', () => {
    expect(phone).toContain('.device-status-line { flex-wrap: wrap;')
  })

  it('shows the reason of a lost connection and the area of a log line on every screen', () => {
    expect(styles).toContain('.connection-list > div > span:last-child { grid-column: 1 / -1; overflow-wrap: anywhere; }')
    expect(styles).not.toMatch(/\.(connection-list|terminal-view)[^{}]*\{ display: none/)
  })

  it('leaves room for the word CRITICAL', () => {
    expect(styles).toMatch(/\n\.terminal-view p \{[^}]*grid-template-columns: 124px 64px 112px minmax\(0, 1fr\);/)
    expect(phone).toContain('.terminal-view p { grid-template-columns: max-content minmax(0, 1fr) 64px; }')
  })

  it('keeps a missing box red under the mouse', () => {
    expect(styles).toContain('.control-card input[aria-invalid="true"] { border-color: var(--critical); }')
  })

  it('scrolls the log in one box only, which is never very low', () => {
    expect(styles).toMatch(/\n\.terminal-view > div \{[^}]*min-height: 240px;/)
    expect(styles).toContain('@media (min-width: 761px) { .drawer-content:has(> .terminal-view) { padding-bottom: 34px; } }')
  })
})

it('lets a long device name on a button of the backup card go on to the next line', () => {
  expect(styles).toContain(':is(.redundancy-card, .quarantine-resolution) :is(.button, .text-button) { white-space: normal; }')
})
