import { useEffect, useRef, type KeyboardEvent } from 'react'
import { useShownTab } from '../lib/shownTab'
import type { FirmwareSection } from '../types'

const tabs: Array<{ id: FirmwareSection; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'prepare', label: 'Prepare device' },
  { id: 'releases', label: 'Signed releases' },
  { id: 'campaigns', label: 'Campaigns' },
]

// 'Prepare device' is a page of its own and draws its own row. After an arrow
// key the row that shows the new tab takes the keyboard.
let focusOpenTab: FirmwareSection | null = null

export function FirmwareTabs({
  section,
  onChange,
}: {
  section: FirmwareSection
  onChange: (section: FirmwareSection) => void
}) {
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  const strip = useShownTab(section)
  useEffect(() => {
    const wanted = focusOpenTab === section
    focusOpenTab = null
    if (wanted) refs.current[tabs.findIndex((tab) => tab.id === section)]?.focus({ preventScroll: true })
  }, [section])
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft')
      next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    if (next === index) return
    focusOpenTab = tabs[next].id
    onChange(tabs[next].id)
  }
  return (
    <div
      ref={strip}
      className="section-tabs firmware-workspace-tabs"
      role="tablist"
      aria-label="Firmware sections"
    >
      {tabs.map((tab, index) => (
        <button
          key={tab.id}
          ref={(node) => {
            refs.current[index] = node
          }}
          type="button"
          role="tab"
          aria-selected={section === tab.id}
          aria-controls={`firmware-${tab.id}-panel`}
          tabIndex={section === tab.id ? 0 : -1}
          className={section === tab.id ? 'active' : ''}
          onKeyDown={(event) => move(event, index)}
          onClick={() => onChange(tab.id)}
        >
          <span className="tab-word" data-word={tab.label}>{tab.label}</span>
        </button>
      ))}
    </div>
  )
}
