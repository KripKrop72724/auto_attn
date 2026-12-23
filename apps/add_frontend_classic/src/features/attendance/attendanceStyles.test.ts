import { beforeAll, describe, expect, it } from 'vitest'

// The tests have no real layout, so these only guard the lines the attendance
// list depends on. Places and sizes are checked in a real browser.
// The style file is read from disk; see frameStyles.test.ts.
const files: string = 'node:fs/promises'
let styles = ''
beforeAll(async () => {
  const { readFile } = await import(/* @vite-ignore */ files)
  styles = await readFile(new URL(import.meta.url).pathname.replace('attendance/attendanceStyles.test.ts', 'Attendance.css'), 'utf8')
})
const rule = (selector: string) => {
  const start = styles.indexOf(`\n${selector} {`)
  expect(start, selector).toBeGreaterThanOrEqual(0)
  return styles.slice(start, styles.indexOf('}', start))
}
/** The style block of a media rule that holds `line`. */
const mediaOf = (line: string) => {
  const at = styles.indexOf(line)
  expect(at, line).toBeGreaterThanOrEqual(0)
  return styles.slice(styles.lastIndexOf('\n@media', at) + 1, styles.indexOf('{', styles.lastIndexOf('\n@media', at))).trim()
}

describe('attendance styles', () => {
  it('shows long names and serial numbers in full inside their own column', () => {
    expect(rule('.attendance-event-cell strong')).toMatch(/overflow-wrap: anywhere/)
    expect(rule('.attendance-event-cell strong')).not.toMatch(/ellipsis|nowrap|hidden/)
    expect(rule('.attendance-event-cell small')).toMatch(/overflow-wrap: anywhere/)
    expect(rule('.attendance-cnic')).toMatch(/white-space: nowrap/)
  })

  it('lets a “Remove …” button of the empty list grow in height, not past the edge of a phone', () => {
    expect(rule('.attendance-empty')).toMatch(/grid-template-columns: minmax\(0, 1fr\)/)
    expect(rule('.attendance-empty .button.small')).toMatch(/white-space: normal; overflow-wrap: anywhere/)
  })

  it('lets the send bar wrap below 1024 pixels only, and follow the scroll from there on', () => {
    expect(rule('.attendance-direct-toolbar')).toMatch(/flex-wrap: wrap/)
    expect(mediaOf('  .attendance-direct-toolbar { flex-wrap: nowrap; }')).toBe('@media (min-width: 1024px)')
    expect(mediaOf('  .attendance-direct-send.has-selection > .attendance-direct-toolbar { position: sticky;')).toBe('@media (min-width: 1024px) and (min-height: 561px)')
  })

  it('keeps the blue of the send part around its progress box and red message while punches are ticked', () => {
    expect(mediaOf('  .attendance-direct-send.has-selection > :is(.attendance-direct-progress, .message) { box-shadow: 0 0 0 40px var(--accent-subtle);')).toBe('@media (min-width: 1024px) and (min-height: 561px)')
  })

  it('makes the box under a held punch lower with a mouse only', () => {
    expect(mediaOf('  .attendance-hold { display: block; position: relative;')).toBe('@media (pointer: fine)')
  })

  it('shows the clock note only where the Capture column is hidden', () => {
    expect(rule('.attendance-event > .attendance-event-cell > small.attendance-clock-note')).toMatch(/display: none/)
    expect(mediaOf('  .attendance-event > .attendance-event-cell > small.attendance-clock-note { display: block; }')).toBe('@media (min-width: 981px) and (max-width: 1439px)')
  })

  it('keeps the arrow of an opened punch in its row on wide windows', () => {
    expect(mediaOf('    .attendance-event-details[open] > summary { grid-column: -2 / -1; grid-row: 1;')).toBe('@media (min-width: 981px)')
  })

  it('gives “Show newest” a place that follows the scroll below the bars', () => {
    expect(rule('.attendance-new-events-place')).toMatch(/position: sticky; .*top: calc\(var\(--app-header-height\) \+ var\(--attendance-sticky-height, 0px\)\); height: 0;/)
    expect(mediaOf('  .attendance-direct-send.has-selection ~ .attendance-new-events-place { top: calc(')).toBe('@media (min-width: 1024px) and (min-height: 561px)')
  })
})
