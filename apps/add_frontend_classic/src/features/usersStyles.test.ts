import { expect, it } from 'vitest'

// Two rules of the lists that no page test can see, because the test page has no layout.
// The test tool hands out style files empty, so this reads the files themselves (name in a variable: no types for Node here).
const files: string = 'node:fs/promises'
const css = async (name: string): Promise<string> => (await import(/* @vite-ignore */ files)).readFile(new URL(import.meta.url).pathname.replace('usersStyles.test.ts', `${name}.css`), 'utf8')

it('keeps the black bar on Users off the scroll bar of the page', async () => {
  const rights = [...(await css('UsersWorkspace')).matchAll(/\.bulk-selection-bar \{[^}]*?right: ([^;]+);/g)].map((match) => match[1])
  expect(rights).toHaveLength(3)
  for (const right of rights) expect(right).toContain('var(--page-scrollbar, 0px)')
})

it.each(['UsersWorkspace', 'Attendance', 'Reconciliation'])('gives the column names to a screen reader in the wide list (%s)', async (name) => {
  expect(await css(name)).toContain('content: attr(data-label) ": "; position: absolute;')
})

it('keeps the long name of the CNIC box on one line, level with the name box', async () => {
  expect(await css('../styles')).toContain('.form-grid .cnic-box-name { width: 0; white-space: nowrap; }')
})

it('breaks a long serial number inside its card, so the badge beside it stays in', async () => {
  expect(await css('UsersWorkspace')).toContain('.capability-banner code { overflow-wrap: anywhere; }')
})
