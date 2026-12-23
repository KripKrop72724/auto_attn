import { beforeAll, describe, expect, it } from 'vitest'

// The tests have no real layout, so these only guard the lines the smallest
// screens depend on. Places and sizes are checked in a real browser.
// The style file is read from disk; see frameStyles.test.ts.
const files: string = 'node:fs/promises'
let users = ''
beforeAll(async () => {
  const { readFile } = await import(/* @vite-ignore */ files)
  users = await readFile(new URL(import.meta.url).pathname.replace('smallPhoneStyles.test.ts', 'UsersWorkspace.css'), 'utf8')
})

describe('styles for the smallest screens', () => {
  it('keeps “Sync from terminal” inside its card on a phone of 360 pixels', () => {
    const block = users.slice(users.indexOf('@media (max-width: 389px)'))
    expect(block).toMatch(/\.directory-header-actions \{ flex-wrap: wrap; gap: 6px; \}/)
    expect(block).toMatch(/\.directory-header-actions \.button \{ gap: 4px; padding: 0 8px; \}/)
  })

  it('writes the hint in the CNIC box of the Users page without dots', () => {
    expect(users).toMatch(/\n\.users-cnic-field > input \{ text-overflow: clip; \}/)
    const smallest = users.slice(users.indexOf('@media (max-width: 389px)'))
    expect(smallest).toMatch(/\.users-directory-toolbar input\[inputmode="numeric"\] \{ padding: 0 8px; \}/)
  })
})
