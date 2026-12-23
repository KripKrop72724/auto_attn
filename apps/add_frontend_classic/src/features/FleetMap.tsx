import { deviceActivity } from '../hikvisionHealth'
import { useEffect, useMemo, useState, type CSSProperties, type MouseEvent } from 'react'
import pakistanMapUrl from '../assets/pakistan-operations-map.svg'
import { deviceNeedsAttention, devicePattern, fleetDevicePattern, fleetPattern, groupFleetLocations, type FleetLocationGroup, type FleetLocationId } from '../fleetLocations'
import { offlineReason } from '../lib/offlineReason'
import { isBackup, runningOnBackup, stateWord } from '../lib/redundancy'
import { Icon } from '../Icon'
import { newTabOr } from '../classic'
import { zoneBeside } from '../lib/zoneText'
import { routePath } from '../routing'
import { firmwareLabel, humanizeStatus, statusPattern, terminalLinkLabel, type StatusPattern } from '../status'
import type { Device } from '../types'
import './fleet-map.css'

export interface FleetMapProps {
  devices: Device[]
  /** The whole active fleet; `devices` may be only the ones that match a search or state. */
  allDevices?: Device[]
  filtered?: boolean
  /** Says that the searched device is in Spares, when it is. */
  spareNote?: string
  loading: boolean
  onInspect: (device: Device) => void
  onManageUsers: (device: Device) => void
  formatRelativeTime: (value?: string | null) => string
}

const patternLabel: Record<StatusPattern, string> = {
  confirmed: 'All online',
  waiting: 'Needs attention',
  blocked: 'Critical attention',
  notice: 'Status pending',
}

// Warnings rank as 'notice'; a location whose devices are all online says so
// instead of the generic pending label used for onboarding or unknown states.
const groupLabel = (group: FleetLocationGroup) =>
  group.pattern === 'notice' && group.warnings > 0 && group.online === group.total
    ? 'Online with warnings'
    : patternLabel[group.pattern]

const patternIcon: Record<StatusPattern, Parameters<typeof Icon>[0]['name']> = {
  confirmed: 'check',
  waiting: 'clock',
  blocked: 'alert',
  notice: 'info',
}

function MapStatus({ pattern, label, id }: { pattern: StatusPattern; label?: string; id?: string }) {
  return <span id={id} className={`fleet-map-status pattern-${pattern}`}><Icon name={patternIcon[pattern]} />{label || patternLabel[pattern]}</span>
}

function DeviceRows({
  devices,
  onInspect,
  onManageUsers,
  formatRelativeTime,
  allDevices = devices,
}: Pick<FleetMapProps, 'devices' | 'onInspect' | 'onManageUsers' | 'formatRelativeTime'> & { allDevices?: Device[] }) {
  return <div className="fleet-location-devices">
    {devices.map((device) => {
      const onBackup = runningOnBackup(device, allDevices)
      const pattern = fleetDevicePattern(device, allDevices)
      const backup = isBackup(device)
      const serialLine = [device.zkt?.serial, device.firmware_version && firmwareLabel(device.firmware_version)].filter(Boolean).join(' · ')
      return <article className={`fleet-location-device pattern-${pattern} ${backup ? 'is-backup' : ''}`} key={device.connector_id}>
        <button className="fleet-location-device-main" {...newTabOr(routePath('fleet', device.connector_id), () => onInspect(device))} aria-label={`Inspect ${device.display_name}`} aria-describedby={`map-state-${device.connector_id}`}>
          <span className="fleet-location-device-copy">
            <strong>{device.display_name}{backup && <span className="device-chip">Backup</span>}</strong>
            <small>{device.zkt?.model || (device.firmware_family === 'hikvision' ? 'Hikvision terminal' : 'Awaiting terminal')} · {offlineReason(device)?.heading || deviceActivity(device)}</small>
            <span>{zoneBeside(device.display_name, device.zone_id) && `${device.zone_id} · `}{formatRelativeTime(device.last_seen_at)}</span>
          </span>
          <MapStatus id={`map-state-${device.connector_id}`} pattern={pattern} label={onBackup ? 'Running on backup' : devicePattern(device) !== statusPattern(device.state) ? terminalLinkLabel(device.terminal_link?.state) : humanizeStatus(device.state)} />
          <Icon name="chevron" />
        </button>
        <div className="fleet-location-device-actions">
          {backup
            ? <span>Backup · {stateWord(device)}</span>
            : <button className="text-button" onClick={() => onManageUsers(device)} aria-label={`Manage users on ${device.display_name}`}><Icon name="users" /> Manage users</button>}
          <span title={serialLine || undefined}>{serialLine}</span>
        </div>
      </article>
    })}
  </div>
}

function LocationSummary({ group, onSelect, selected = false }: { group: FleetLocationGroup; onSelect: (event: MouseEvent) => void; selected?: boolean }) {
  return <button
    className={`fleet-map-location-summary pattern-${group.pattern} ${selected ? 'selected' : ''}`}
    onClick={onSelect}
    aria-label={`Open ${group.definition.city} location, ${group.total} device${group.total === 1 ? '' : 's'}`}
    aria-pressed={selected}
    title={`${group.definition.region} · ${groupLabel(group)}`}
  >
    <Icon name={patternIcon[group.pattern]} />
    <strong>{group.definition.city}</strong>
    <span>{group.total}</span>
  </button>
}

export function FleetMap({ devices, allDevices = devices, filtered = false, spareNote = '', loading, onInspect, onManageUsers, formatRelativeTime }: FleetMapProps) {
  const { groups, unmapped } = useMemo(() => groupFleetLocations(devices, allDevices), [devices, allDevices])
  const [selectedId, setSelectedId] = useState<FleetLocationId | null>(null)
  const selected = groups.find((group) => group.definition.id === selectedId) || null

  useEffect(() => {
    if (selectedId && !groups.some((group) => group.definition.id === selectedId)) setSelectedId(null)
  }, [groups, selectedId])

  // Bring the details into view; on a low window at least the city name and the X.
  const showDetails = () => {
    const panel = document.getElementById('fleet-location-panel')
    panel?.scrollIntoView?.({ block: 'nearest' })
    panel?.querySelector('header')?.scrollIntoView?.({ block: 'nearest' })
  }
  useEffect(() => {
    if (selectedId) showDetails()
  }, [selectedId])

  // Opened with the keyboard (a key press has detail 0): go on inside the city box.
  const choose = (id: FleetLocationId, event: MouseEvent) => {
    if (id === selectedId) showDetails()
    setSelectedId(id)
    if (event.detail === 0) requestAnimationFrame(() => document.getElementById('fleet-location-panel')?.focus({ preventScroll: true }))
  }

  // The headline counts the whole fleet, mapped or not and also while a search
  // or state is chosen, with the list's ATTENTION rule. Backups are not devices
  // of their own.
  const counted = allDevices.filter((device) => !isBackup(device))
  const attention = counted.filter(deviceNeedsAttention).length
  const unmappedAttention = unmapped.filter((device) => !isBackup(device) && deviceNeedsAttention(device)).length
  const unmappedCount = unmapped.filter((device) => !isBackup(device)).length
  // The same count as the box below the map; only backups found: count those.
  const foundBelow = unmappedCount || unmapped.length
  // Same predicate and pattern rule as each location, so the headline and the
  // markers agree; a site running on its backup is a warning, not critical.
  const nationalPattern: StatusPattern = attention
    ? fleetPattern(counted, allDevices)
    : counted.length ? 'confirmed' : 'notice'
  const markerStyle = (group: FleetLocationGroup) => ({
    '--marker-x': `${group.definition.mapX}%`,
    '--marker-y': `${group.definition.mapY}%`,
  }) as CSSProperties

  return <section className={`fleet-map-layout ${selected ? 'has-selection' : ''}`} aria-label="Pakistan device network map" aria-busy={loading} onKeyDown={(event) => { if (event.key === 'Escape') setSelectedId(null) }}>
    <div className="fleet-map-surface">
      <div className="fleet-map-canvas">
        <header className="fleet-map-overview">
          <h3>{loading ? 'Operating locations' : `${groups.length} ${filtered ? 'location' : 'operating location'}${groups.length === 1 ? '' : 's'}${filtered ? ' shown' : ''}`}</h3>
          <MapStatus pattern={nationalPattern} label={loading ? 'Loading…' : attention ? `${attention} of ${counted.length} device${counted.length === 1 ? '' : 's'} need${attention === 1 ? 's' : ''} attention` : counted.length ? 'Network healthy' : 'Awaiting devices'} />
        </header>
        <div className="fleet-map-stage">
          <img src={pakistanMapUrl} alt="" aria-hidden="true" />
          {groups.map((group) => {
            const selectedMarker = selectedId === group.definition.id
            return <button
              key={group.definition.id}
              className={`fleet-map-marker location-${group.definition.id} label-${group.definition.labelSide} pattern-${group.pattern} ${selectedMarker ? 'selected' : ''}`}
              style={markerStyle(group)}
              onClick={(event) => choose(group.definition.id, event)}
              aria-label={`${group.definition.city}, ${group.total} device${group.total === 1 ? '' : 's'}, ${groupLabel(group)}`}
              aria-pressed={selectedMarker}
              aria-controls={selectedMarker ? 'fleet-location-panel' : undefined}
            >
              <span className="fleet-map-marker-ripple" aria-hidden="true" />
              <span className="fleet-map-marker-core" aria-hidden="true"><i /><strong>{group.total}</strong></span>
              <span className="fleet-map-marker-label" aria-hidden="true"><strong>{group.definition.city}</strong><small>{groupLabel(group)}</small></span>
            </button>
          })}
        </div>

        {loading && <div className="fleet-map-loading" role="status"><Icon name="refresh" /> Synchronizing national fleet…</div>}
        {!loading && !groups.length && <div className="fleet-map-loading"><Icon name={filtered && !devices.length ? 'search' : 'map'} /> {filtered && foundBelow ? (foundBelow === 1 ? '1 matching device is listed below the map.' : `${foundBelow} matching devices are listed below the map.`) : filtered ? `No devices match these filters${spareNote && `. ${spareNote}`}` : 'No mapped devices match this view.'}</div>}

        {selected && <aside className="fleet-location-sheet" id="fleet-location-panel" key={selected.definition.id} tabIndex={-1} aria-label={`${selected.definition.city} devices`}>
          <header className="fleet-location-sheet-head">
            <div>
              <h3>{selected.definition.city}</h3>
              <span>{selected.definition.region} · latest contact {selected.lastSeenAt ? formatRelativeTime(selected.lastSeenAt) : 'never'}</span>
            </div>
            <button className="icon-button" onClick={() => setSelectedId(null)} aria-label={`Close ${selected.definition.city} details`}><Icon name="x" /></button>
          </header>
          <div className="fleet-location-metrics">
            <span><strong>{selected.total}</strong><small>Devices</small></span>
            <span><strong>{selected.online}</strong><small>Online</small></span>
            <span className={selected.attention ? 'needs-attention' : ''}><strong>{selected.attention}</strong><small>Attention</small></span>
          </div>
          <DeviceRows devices={selected.devices} allDevices={allDevices} onInspect={onInspect} onManageUsers={onManageUsers} formatRelativeTime={formatRelativeTime} />
        </aside>}

        <footer className="fleet-map-legend" aria-label="Map health legend">
          <span className="pattern-confirmed"><i />Online</span>
          <span className="pattern-waiting"><i />Attention</span>
          <span className="pattern-blocked"><i />Critical</span>
          <span className="pattern-notice"><i />Warnings</span>
        </footer>
      </div>

      <nav className="fleet-map-location-index" aria-label="Mapped location index">
        <div className="fleet-map-location-list">
          {groups.map((group) => <LocationSummary key={group.definition.id} group={group} onSelect={(event) => choose(group.definition.id, event)} selected={selectedId === group.definition.id} />)}
        </div>
      </nav>
    </div>

    {unmapped.length > 0 && <section className="fleet-unmapped">
      <header><Icon name="map" /><div><strong>Location not mapped</strong><span>{foundBelow} {unmappedCount ? 'device' : 'backup'}{foundBelow === 1 ? '' : 's'} without a map location{unmappedAttention ? ` · ${unmappedAttention} need${unmappedAttention === 1 ? 's' : ''} attention` : ''}</span></div></header>
      <DeviceRows devices={unmapped} allDevices={allDevices} onInspect={onInspect} onManageUsers={onManageUsers} formatRelativeTime={formatRelativeTime} />
    </section>}
  </section>
}
