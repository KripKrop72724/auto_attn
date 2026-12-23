import { beforeAll, describe, expect, it } from 'vitest'

// The test tool hands out style files empty, so this reads the files itself
// (the screens have no types for Node, therefore the name in a variable).
const files: string = 'node:fs/promises'
let users = ''
let styles = ''
let map = ''
let recon = ''
beforeAll(async () => {
  const { readFile } = await import(/* @vite-ignore */ files)
  const here = new URL(import.meta.url).pathname.replace('phoneStyles.test.ts', '')
  users = await readFile(`${here}features/UsersWorkspace.css`, 'utf8')
  map = await readFile(`${here}features/fleet-map.css`, 'utf8')
  recon = await readFile(`${here}features/Reconciliation.css`, 'utf8')
  styles = await readFile(`${here}styles.css`, 'utf8')
})

// The tests have no real layout, so these only guard the lines that phones
// depend on. Places are checked in a real browser.
describe('phone styles', () => {
  it('leaves room under the end of the Users page while the dark selection bar is there', () => {
    const phone = users.indexOf('@media (max-width: 760px)')
    const rooms = [...users.matchAll(/\.users-workspace:has\(> \.bulk-selection-bar\) \{ padding-bottom: (\d+)px; \}/g)]
    expect(rooms).toHaveLength(2)
    expect(rooms[0].index).toBeLessThan(phone)
    expect(rooms[1].index).toBeGreaterThan(phone)
    // On a tablet the bar reaches up to 114px when it says that too many are selected.
    expect(Number(rooms[0][1])).toBeGreaterThanOrEqual(48)
    // The bar is about 137px high on phones and stands 12px above the menu.
    expect(Number(rooms[1][1])).toBeGreaterThanOrEqual(120)
  })

  it('stops the password box above the higher button bar of a window for an offline machine', () => {
    const usual = styles.search(/\.dialog-panel \{ width: 100%;[^}]*scroll-padding-bottom: 130px; \}/)
    const away = styles.indexOf('.dialog-panel:has(.dialog-actions > .machine-away) { scroll-padding-bottom: 185px; }')
    expect(usual).toBeGreaterThan(0)
    expect(away).toBeGreaterThan(usual)
  })

  it('shows the reason and the last contact on a map card in full', () => {
    const phone = map.indexOf('@media (max-width: 760px)')
    // The reason on every screen: the city box is as narrow on a computer as on a phone.
    expect(map.slice(0, phone)).toMatch(/\.fleet-location-device-copy small \{[^}]*white-space: normal;/)
    const contact = map.indexOf('.fleet-location-device-copy > span { white-space: normal; }')
    expect(phone).toBeGreaterThan(0)
    expect(contact).toBeGreaterThan(phone)
    expect(contact).toBeLessThan(map.indexOf('@media (max-width: 480px)'))
  })

  it('keeps room for the machine name on a map card beside a long status word', () => {
    const narrow = map.slice(map.indexOf('@media (max-width: 480px)'))
    const status = narrow.match(/\.fleet-location-device-main > \.fleet-map-status \{([^}]*)\}/)?.[1] ?? ''
    expect(status).toContain('white-space: normal')
    expect(status).toContain('height: auto')
    expect(Number(status.match(/max-width: (\d+)px/)?.[1])).toBeLessThanOrEqual(120)
    expect(map).toMatch(/\.fleet-location-device-copy small \{[^}]*-webkit-line-clamp: 4;/)
  })

  it('never cuts the state of a backup on a map card', () => {
    expect(map).toContain('.fleet-location-device-actions > span:first-child { flex: none; }')
  })

  it('shows the zone and the MAC address in the Fleet list in full', () => {
    const line = styles.indexOf('.device-card .device-identity > small { white-space: normal; overflow-wrap: anywhere; }')
    const phone = styles.lastIndexOf('@media', line)
    expect(line).toBeGreaterThan(styles.indexOf('.device-card strong, .device-card small {'))
    expect(styles.slice(phone, phone + 25)).toBe('@media (max-width: 760px)')
  })

  it('keeps a long machine name inside its box at the top of Fleet', () => {
    expect(styles).toMatch(/\.metric-card small \{[^}]*overflow-wrap: anywhere;/)
  })

  it('keeps room for the machine name in the list of Reconciliation', () => {
    const wide = recon.indexOf('.reconciliation-terminal-results > button { width: 100%;')
    const phone = recon.indexOf('.reconciliation-terminal-results > button > span:nth-child(2) small { max-width: 132px; text-align: right; }')
    expect(wide).toBeGreaterThan(0)
    expect(phone).toBeGreaterThan(recon.indexOf('@media (max-width: 760px)', wide))
  })
})
