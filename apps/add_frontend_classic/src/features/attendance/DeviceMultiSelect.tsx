import { useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { AnchoredLayer } from '../../AnchoredLayer'
import { Icon } from '../../Icon'
import { isSpareDevice, spareDeviceCount } from '../../lib/devicePickers'
import { deviceNameMatches } from '../../lib/deviceSearch'
import { zoneBeside } from '../../lib/zoneText'
import type { Device } from '../../types'
import { attendanceConnectorIds, deviceDivision, expandConnectorIds, MAX_DEVICES, type Division } from './filters'
import { makeRoomBelow, usePopoverFocus } from './popover'

export type MachineChoice = { device_ids: string[]; division: Division }

/** The text on the button: what is chosen, in a few words. */
export function machineSummary(devices: readonly Device[], { device_ids, division }: MachineChoice) {
  const side = division === 'life' ? 'Life' : division === 'health' ? 'Health' : ''
  if (!device_ids.length) return side ? `${side} machines` : 'All machines'
  const first = devices.find((device) => device.connector_id === device_ids[0])?.display_name || '1 machine'
  const chosen = device_ids.length === 1 ? first : `${device_ids.length} machines`
  return side ? `${side} · ${chosen}` : chosen
}

/** The open panel. Typing starts at once (the list is long) and Tab stays inside until it is closed. */
function MachinesPanel({ id, searchRef, children }: { id: string; searchRef: RefObject<HTMLInputElement | null>; children: ReactNode }) {
  const panelRef = useRef<HTMLDivElement>(null)
  usePopoverFocus(panelRef, searchRef)
  return <div ref={panelRef} id={id} className="attendance-popover attendance-machines-panel" role="dialog" aria-label="Choose machines" tabIndex={-1}>{children}</div>
}

/**
 * Chooses the machines whose punches are listed: any number of them, found
 * by typing, grouped by zone, or a whole division (Life or Health) at once.
 * Spare boards are reserve stock and stay hidden unless asked for; a chosen
 * machine's replaced boards are read with it by the page.
 */
export function DeviceMultiSelect({ devices, value, onChange }: {
  devices: readonly Device[]
  value: MachineChoice
  onChange: (next: MachineChoice) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [showSpares, setShowSpares] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const panelId = useId()
  const chosen = useMemo(() => new Set(value.device_ids), [value.device_ids])
  const spares = spareDeviceCount(devices)
  const hasBothDivisions = useMemo(() => {
    const sides = new Set(devices.filter((device) => !isSpareDevice(device)).map(deviceDivision))
    return sides.size > 1
  }, [devices])

  // Active machines in fleet order; spares only when asked for or already chosen.
  const listed = useMemo(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    return devices.filter((device) => {
      if (isSpareDevice(device) && !showSpares && !chosen.has(device.connector_id)) return false
      if (value.division && deviceDivision(device) !== value.division) return false
      const haystack = `${device.display_name} ${device.zone_name || ''} ${device.zkt?.serial || ''}`.toLowerCase()
      return words.every((word) => haystack.includes(word)) || deviceNameMatches(device, query)
    })
  }, [chosen, devices, query, showSpares, value.division])
  const zones = useMemo(() => {
    const groups = new Map<string, Device[]>()
    listed.forEach((device) => {
      const zone = device.zone_name || device.zone_id || 'No zone'
      groups.set(zone, [...(groups.get(zone) || []), device])
    })
    return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right))
  }, [listed])

  const close = (returnFocus: boolean) => {
    setOpen(false)
    setQuery('')
    if (returnFocus) triggerRef.current?.focus()
  }
  const setIds = (ids: string[]) => onChange({ ...value, device_ids: ids.slice(0, MAX_DEVICES) })
  const toggle = (id: string, on: boolean) => {
    if (on) setIds([...value.device_ids.filter((item) => item !== id), id])
    // Only this machine goes: a list that is still too long keeps the others, and the line under the filters goes on naming them.
    else onChange({ ...value, device_ids: value.device_ids.filter((item) => item !== id) })
  }
  const setDivision = (division: Division) => onChange({
    division,
    // A machine of the other division could never match: it is dropped with the switch.
    device_ids: division
      ? value.device_ids.filter((id) => {
        const device = devices.find((item) => item.connector_id === id)
        return !device || deviceDivision(device) === division
      })
      : value.device_ids,
  })
  const full = value.device_ids.length >= MAX_DEVICES
  const unchosen = listed.filter((device) => !chosen.has(device.connector_id))
  const room = Math.max(0, MAX_DEVICES - value.device_ids.length)
  // Everything listed, with nothing typed, is every machine there is (of the
  // chosen division): that is what "nothing ticked" already means, so more
  // machines than one list can combine never ends as a part of them.
  const everyMachine = !query.trim() && unchosen.length > room
  const selectShown = () => {
    if (everyMachine) { setIds([]); return }
    setIds([...value.device_ids, ...unchosen.slice(0, room).map((device) => device.connector_id)])
  }
  const selectLabel = everyMachine
    ? `Include every machine (${listed.length.toLocaleString()})`
    : unchosen.length > room
      // More match the search than still fit: the button says how many it will tick.
      ? `Select the first ${room.toLocaleString()} shown`
      : `Select all shown (${listed.length.toLocaleString()})`
  const summary = machineSummary(devices, value)
  // Replaced boards the request has no room for (expandConnectorIds stops at the limit): the note must not promise them.
  const leftOut = new Set(value.device_ids.slice(0, MAX_DEVICES).flatMap((id) => attendanceConnectorIds(devices, id))).size
    - expandConnectorIds(devices, value.device_ids).length

  return (
    <div className="attendance-machines">
      <button
        ref={triggerRef}
        className={`button secondary attendance-machines-trigger ${value.device_ids.length || value.division ? 'has-value' : ''}`}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          if (open) { close(false); return }
          makeRoomBelow(triggerRef.current)
          setOpen(true)
        }}
      >
        <Icon name="server" /><span className="sr-only">Machines: </span><span className="attendance-machines-summary">{summary}</span><Icon name="chevron" className="attendance-caret" />
      </button>
      {open && (
        <AnchoredLayer anchorRef={triggerRef} className="attendance-popover-layer" matchAnchor mobileSheet preferredWidth={380} onDismiss={(reason) => close(reason === 'escape')}>
          <MachinesPanel id={panelId} searchRef={searchRef}>
            <header>
              <label className="search-field"><span className="sr-only">Search machine or zone</span><Icon name="search" /><input ref={searchRef} type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search machine or zone" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></label>
              {hasBothDivisions && (
                <div className="segmented-control" role="group" aria-label="Division">
                  {([['', 'All'], ['life', 'Life'], ['health', 'Health']] as Array<[Division, string]>).map(([division, label]) => (
                    <button key={label} type="button" className={value.division === division ? 'active' : ''} aria-pressed={value.division === division} onClick={() => setDivision(division)}>{label}</button>
                  ))}
                </div>
              )}
              <div className="attendance-machines-actions">
                <button className="text-button" type="button" disabled={everyMachine ? !value.device_ids.length : !unchosen.length || full} onClick={selectShown}>{selectLabel}</button>
                <button className="text-button" type="button" disabled={!value.device_ids.length} onClick={() => setIds([])}>Clear</button>
              </div>
              <p className="attendance-machines-note" role="status">
                {full
                  ? `${MAX_DEVICES} machines is the most one list can combine.${leftOut > 0 ? ' Their replaced boards are left out.' : ''}`
                  : value.device_ids.length
                    ? `${value.device_ids.length.toLocaleString()} chosen. ${leftOut > 0 ? `${leftOut} of their replaced boards ${leftOut === 1 ? 'is' : 'are'} left out: ${MAX_DEVICES} is the most one list can combine.` : 'Their replaced boards are included.'}`
                    : value.division ? `Every ${value.division === 'life' ? 'Life' : 'Health'} machine is included. Tick machines to narrow it down.` : 'Nothing ticked means every machine.'}
              </p>
            </header>
            <div className="attendance-machines-list">
              {zones.map(([zone, members]) => (
                <fieldset key={zone}>
                  {/* A machine that is its own zone needs no heading with the same name. */}
                  {members.some((device) => zoneBeside(device.display_name, zone)) && <legend>{zone}</legend>}
                  {members.map((device) => {
                    const ticked = chosen.has(device.connector_id)
                    return (
                      <label key={device.connector_id} className={ticked ? 'is-ticked' : ''}>
                        <input type="checkbox" checked={ticked} disabled={!ticked && full} onChange={(event) => toggle(device.connector_id, event.target.checked)} />
                        <span>{device.display_name}{isSpareDevice(device) && <small> spare</small>}</span>
                      </label>
                    )
                  })}
                </fieldset>
              ))}
              {!devices.length
                ? <div className="empty-state compact is-loading"><Icon name="refresh" /><p>Loading machines…</p></div>
                : !listed.length && <div className="empty-state compact"><Icon name="search" /><p>No machine matches this search.</p></div>}
            </div>
            <footer>
              {spares > 0 && <label className="attendance-machines-spares"><input type="checkbox" checked={showSpares} onChange={(event) => setShowSpares(event.target.checked)} /> Show spare devices ({spares.toLocaleString()})</label>}
              <button className="button primary small" type="button" onClick={() => close(true)}>Done</button>
            </footer>
          </MachinesPanel>
        </AnchoredLayer>
      )}
    </div>
  )
}
