import { useEffect, useState } from 'react'
import {
  devicesInZone,
  formatDuration,
  formatSince,
  PUBLIC_STATUS_PATH,
  PUBLIC_STATUS_STREAM_PATH,
  type PublicDevice,
  type PublicStatusSnapshot,
  type PublicZone,
} from '../publicStatus'
import './PublicStatus.css'
import { LOGO_SRC } from '../lib/appBase'

// A snapshot older than this means updates have stopped arriving.
const STALE_MS = 2 * 60_000
const POLL_MS = 30_000
// ADD repeats itself every 30 s. After 45 s of silence the page asks by itself;
// after 75 s, or when the browser has closed the line for good (any error
// answer does that, such as 502 while ADD restarts), it opens a new line.
const QUIET_MS = 45_000
const REOPEN_MS = 75_000

function usePublicStatus() {
  const [snapshot, setSnapshot] = useState<PublicStatusSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  // Server clock minus this computer's clock, so a wrong PC clock changes nothing.
  const [offset, setOffset] = useState(0)

  useEffect(() => {
    let cancelled = false
    let source: EventSource | null = null
    let openedAt = 0
    let heardAt = 0
    let clockOffset = 0
    const accept = (body: PublicStatusSnapshot) => {
      if (cancelled) return
      setSnapshot(body)
      setFailed(false)
    }
    const load = async () => {
      try {
        const response = await fetch(PUBLIC_STATUS_PATH, { cache: 'no-store' })
        if (!response.ok) throw new Error(`Status request failed (${response.status})`)
        const serverTime = Date.parse(response.headers.get('Date') ?? '')
        if (!cancelled && !Number.isNaN(serverTime)) {
          clockOffset = serverTime - Date.now()
          setOffset(clockOffset)
        }
        accept(await response.json() as PublicStatusSnapshot)
      } catch {
        if (!cancelled) setFailed(true)
      }
    }
    const connect = () => {
      source?.close()
      source = null
      if (typeof EventSource === 'undefined') return
      openedAt = Date.now()
      source = new EventSource(PUBLIC_STATUS_STREAM_PATH)
      source.addEventListener('status', (event) => {
        try {
          const body = JSON.parse((event as MessageEvent<string>).data) as PublicStatusSnapshot
          accept(body)
          heardAt = Date.now()
          // Fresh news that looks old or from the future: this computer's clock
          // was corrected while the page was open, so ask for ADD's time again.
          if (Math.abs(heardAt + clockOffset - Date.parse(body.updated_at)) > STALE_MS) void load()
        } catch {
          // A malformed frame is skipped; the next one replaces it.
        }
      })
    }
    void load()
    connect()
    const timer = window.setInterval(() => {
      const now = Date.now()
      if (Math.abs(now - heardAt) < QUIET_MS) return // also when the clock was set back
      void load()
      if (!source || source.readyState === EventSource.CLOSED || now - Math.max(heardAt, openedAt) >= REOPEN_MS) connect()
    }, POLL_MS)
    return () => {
      cancelled = true
      source?.close()
      window.clearInterval(timer)
    }
  }, [])

  return { snapshot, failed, offset }
}

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

function LiveBadge({ snapshot, stale, now }: { snapshot: PublicStatusSnapshot | null; stale: boolean; now: Date }) {
  // The label is about the numbers on the page, not about the line they came by.
  const state = !snapshot ? 'waiting' : stale ? 'delayed' : 'live'
  const label = { live: 'Live', delayed: 'Updates delayed', waiting: 'Connecting' }[state]
  return (
    <div className={`ps-live is-${state}`}>
      <span className="ps-live-dot" aria-hidden="true" />
      <span className="ps-live-label" role="status" aria-live="polite">{label}</span>
      {snapshot && <span className="ps-live-time">Updated {formatSince(snapshot.updated_at, now)}</span>}
    </div>
  )
}

function Summary({ snapshot }: { snapshot: PublicStatusSnapshot }) {
  return (
    <section className="ps-summary" aria-label="All devices">
      <div className="ps-tile">
        <span className="ps-tile-label">Devices</span>
        <span className="ps-tile-value">{snapshot.total}</span>
      </div>
      <div className={`ps-tile ${snapshot.online ? 'is-online' : ''}`}>
        <span className="ps-tile-label">Online</span>
        <span className="ps-tile-value">{snapshot.online}</span>
      </div>
      <div className={`ps-tile ${snapshot.offline ? 'is-offline' : ''}`}>
        <span className="ps-tile-label">Offline</span>
        <span className="ps-tile-value">{snapshot.offline}</span>
      </div>
    </section>
  )
}

// Phones and small tablets show the two lists one under the other, so the
// second list needs a way in from the top. Hidden from 900 px (PublicStatus.css).
function ZoneLinks({ zones }: { zones: PublicZone[] }) {
  return (
    <nav className="ps-jump" aria-label="Go to a list">
      {zones.map((zone) => (
        <a key={zone.zone} href={`#ps-zone-${zone.zone}`}>{zone.name} {zone.online} of {zone.total} online</a>
      ))}
    </nav>
  )
}

function DeviceRow({ device, now, asOf }: { device: PublicDevice; now: Date; asOf: Date }) {
  const online = device.status === 'online'
  return (
    <li className={`ps-device is-${device.status}`} title={device.code}>
      <span className="ps-dot" aria-hidden="true" />
      <span className="ps-device-text">
        <span className="ps-device-name">{device.name}</span>
        <span className="ps-device-since">
          Since {formatSince(device.since, now)} ·{' '}
          <span className="ps-device-duration">{formatDuration(device.since, asOf)}</span>
        </span>
        {!online && (
          <span className="ps-device-reason">
            {device.reason ? <><strong>{device.reason}.</strong> {device.reason_detail}</> : 'Coming back online.'}
          </span>
        )}
      </span>
      <span className="ps-pill">{online ? 'Online' : 'Offline'}</span>
    </li>
  )
}

function ZoneCard({ zone, devices, now, asOf }: { zone: PublicZone; devices: PublicDevice[]; now: Date; asOf: Date }) {
  const percent = zone.total ? Math.round((zone.online / zone.total) * 100) : 0
  const headingId = `ps-zone-${zone.zone}`
  const [onlyOffline, setOnlyOffline] = useState(false)
  // Everything is back: the full list returns, and the next outage hides nothing.
  if (onlyOffline && !zone.offline) setOnlyOffline(false)
  const shown = onlyOffline ? devices.filter((device) => device.status === 'offline') : devices
  return (
    <section className="ps-zone" aria-labelledby={headingId}>
      <header className="ps-zone-head">
        <div>
          <h2 id={headingId}>{zone.name}</h2>
          <p className="ps-zone-count">{zone.online} of {zone.total} online</p>
        </div>
        {zone.total > 0 && (zone.offline ? (
          <button type="button" className="ps-zone-flag is-offline" onClick={() => setOnlyOffline(!onlyOffline)}>
            <span>{zone.offline} offline</span> · {onlyOffline ? 'show all' : 'show only these'}
          </button>
        ) : (
          <span className="ps-zone-flag is-online">All online</span>
        ))}
      </header>
      <div className="ps-meter" role="presentation">
        <span className="ps-meter-fill" style={{ width: `${percent}%` }} />
      </div>
      {shown.length
        ? <ul className="ps-list">{shown.map((device, index) => <DeviceRow key={`${device.code}:${index}`} device={device} now={now} asOf={asOf} />)}</ul>
        : <p className="ps-empty">No devices in this zone.</p>}
    </section>
  )
}

export default function PublicStatus() {
  const { snapshot, failed, offset } = usePublicStatus()
  const now = new Date(+useNow(15_000) + offset)
  const updatedAt = snapshot ? new Date(snapshot.updated_at) : now
  const stale = +now - +updatedAt > STALE_MS

  useEffect(() => {
    document.title = 'Attendance Device Status · State Life'
  }, [])

  return (
    <div className="public-status">
      <header className="ps-header">
        <div className="ps-header-inner">
          <div className="ps-brand">
            <img src={LOGO_SRC} alt="" width="44" height="44" />
            <div>
              <p className="ps-org">State Life Insurance Corporation of Pakistan</p>
              <h1>Attendance Device Status</h1>
            </div>
          </div>
          <LiveBadge snapshot={snapshot} stale={stale} now={now} />
        </div>
      </header>
      <main className="ps-main">
        {snapshot ? (
          <>
            {stale && (
              <p className="ps-stale" role="alert">
                No new information since {formatSince(snapshot.updated_at, now)}. The figures below may be out of date.
              </p>
            )}
            <p className="sr-only" aria-live="polite">{snapshot.offline} of {snapshot.total} devices are offline.</p>
            <Summary snapshot={snapshot} />
            <ZoneLinks zones={snapshot.zones} />
            <div className="ps-zones">
              {snapshot.zones.map((zone) => (
                <ZoneCard key={zone.zone} zone={zone} devices={devicesInZone(snapshot, zone.zone)} now={now} asOf={stale ? updatedAt : now} />
              ))}
            </div>
          </>
        ) : (
          <p className="ps-message" role={failed ? 'alert' : undefined}>
            {failed ? 'Device status is unavailable right now. This page will keep trying.' : 'Loading device status…'}
          </p>
        )}
      </main>
      <footer className="ps-footer">
        A device is online when its attendance is reaching the system. For an offline device, the time is when its attendance stopped and the reason is the latest one found. Times are Pakistan time.
      </footer>
    </div>
  )
}
