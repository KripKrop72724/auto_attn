const firmwareBrand = (release: { release_id?: string | null; firmware_family?: string }) =>
  release.firmware_family === 'hikvision' || release.release_id?.includes('hikvision') ? 'HIK' : 'ZKT'
const firmwareName = (release: { release_id?: string | null; version?: string | null; firmware_family?: string }) =>
  `${firmwareBrand(release)} Zone Lite ${release.version || 'unknown'}`

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import './Firmware.css'
import { FirmwareTabs } from './FirmwareTabs'
import { hilAllowedTargets, hilDevice, hilScopeLabel } from './hilTargets'
import { RetryTargetDialog, RollbackEvidence, StabilityWarnings } from './FirmwareRetry'
import { api, passwordRejected, queryString } from '../api'
import { liveDevices } from '../lib/opsFleet'
import { createWindowLoadGate, mergeWindow, windowLimit } from '../lib/pagedWindow'
import { countDevicesAndBackups, devicesAndBackupsLabel } from '../lib/redundancy'
import { zoneBeside } from '../lib/zoneText'
import {
  Dialog,
  Metric,
  PageHeader,
  StatusBadge,
  StillNeeded,
  dateTime,
  doubleClickOver,
  idempotency,
  reasonGap,
  relativeTime,
  statusPattern,
  useToast,
} from '../App'
import { Icon } from '../Icon'
import { firmwareLabel, humanizeStatus, plural } from '../status'
import { useRemembered } from '../pageMemory'
import type { StatusPattern } from '../status'
import type {
  Device,
  FirmwareBulkResult,
  FirmwareBulkZoneResult,
  FirmwareCampaign,
  FirmwareCampaignTotals,
  FirmwareDeployment,
  FirmwareHistoryCleared,
  FirmwareListResponse,
  FirmwareRelease,
  FirmwareReleaseTotals,
  FirmwareSection,
} from '../types'

type Toast = ReturnType<typeof useToast>
type ReleaseResponse = FirmwareListResponse<
  FirmwareRelease,
  FirmwareReleaseTotals
>
type CampaignResponse = FirmwareListResponse<
  FirmwareCampaign,
  FirmwareCampaignTotals
>
type CampaignAction = 'pause' | 'resume' | 'cancel'
type Acting = CampaignAction | 'archive' | 'history'

const emptyReleaseTotals: FirmwareReleaseTotals = {
  all: 0,
  available: 0,
  hil_only: 0,
  revoked: 0,
}
const emptyCampaignTotals: FirmwareCampaignTotals = {
  campaigns: { all: 0 },
  deployments: { all: 0 },
}
const activeDeploymentStates = [
  'PENDING',
  'OFFERED',
  'DOWNLOADING',
  'VERIFYING',
  'READY_TO_BOOT',
  'BOOTED_PENDING',
  'RECONCILING',
]
const attentionDeploymentStates = ['FAILED', 'ROLLED_BACK', 'RELEASE_REVOKED']

const humanize = (value?: string | null) =>
  (value || 'Unknown')
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/^./, (letter) => letter.toUpperCase())

const sumStates = (counts: Record<string, number>, states: string[]) =>
  states.reduce(
    (total, state) =>
      total + (counts[state.toLowerCase()] ?? counts[state] ?? 0),
    0,
  )

// No device of this campaign is waiting or updating any more, so Resume would
// install nothing. A HIL-only campaign may still resume for a device that
// succeeded: its acceptance checks need the campaign active.
const nothingLeft = (campaign: FirmwareCampaign) =>
  !sumStates(campaign.counts, activeDeploymentStates) &&
  !(campaign.release_state === 'HIL_ONLY' && sumStates(campaign.counts, ['SUCCEEDED']))
const NOTHING_LEFT =
  'Nothing is left to install here. To try again, press Update firmware and choose this zone, or Retry in Inspect deployments if it is offered.'

const PAUSE_CAUSES: Record<string, string> = {
  BOOT_HEALTH_TIMEOUT: 'The new version started but did not pass its health check in time',
  BOOTLOADER_ROLLBACK: 'The new version was not confirmed after the restart',
  TARGET_BOOT_INTERRUPTED: 'It restarted before the new version was confirmed',
  PREVIOUS_FIRMWARE_OBSERVED: 'The cause was not reported',
  PARTITION_HASH_FAILED: 'The downloaded file was damaged and was not installed',
  IMAGE_HASH_MISMATCH: 'The downloaded file did not match this release and was not used',
  IMAGE_DESCRIPTOR_MISMATCH: 'The downloaded file did not match this release and was not used',
  IMAGE_LENGTH_MISMATCH: 'The downloaded file did not match this release and was not used',
  IMAGE_TOO_LARGE: 'This release is too big for the device',
  DOWNLOAD_BEGIN_FAILED: 'The download could not start',
  DOWNLOAD_OR_SIGNATURE_FAILED: 'The download did not finish or did not pass its check',
  DOWNLOAD_RETRIES_EXHAUSTED: 'The download stopped too many times',
  DOWNLOAD_RETRY_NOT_TAKEN: 'The download stopped and did not start again',
  STORAGE_REDO_FLOOR: 'The device needs version 2.7.6 or newer',
  BOOT_CONFIRM_CAP: 'The new version could not finish its health check within 4 hours',
}

// ADD stores "<connector id>: FAILED (CODE)" when a device's update fails or is undone.
const DEVICE_PAUSE = /^(.+?): (FAILED|ROLLED_BACK) \(([^()]*)\)$/
const pausedByHand = (campaign: FirmwareCampaign) => campaign.pause_reason === 'Paused with one click'

/** Why a campaign is paused, with the device's name; any other stored text is shown as it is. */
const pauseText = (
  campaign: FirmwareCampaign,
  devices: Array<{ connector_id: string | null; display_name: string | null }>,
) => {
  if (pausedByHand(campaign)) {
    const canResume = campaign.status === 'PAUSED' && campaign.release_state !== 'REVOKED' && !nothingLeft(campaign)
    return `Paused by hand.${canResume ? ' Press Resume to go on.' : ''}`
  }
  const [, connectorId, state, code] = DEVICE_PAUSE.exec(campaign.pause_reason || '') || []
  if (!connectorId) return campaign.pause_reason
  const device = devices.find((row) => row.connector_id === connectorId)?.display_name
  return `${device || campaign.zone_name || campaign.zone_id}: ${
    state === 'FAILED' ? 'the update failed' : 'the device went back to its old version'
  }${PAUSE_CAUSES[code] ? `. ${PAUSE_CAUSES[code]}` : ''} (${code}).`
}

const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`

// Releases and campaigns per page, and the server's cap on one request.
const FIRMWARE_PAGE = 24
const FIRMWARE_LIMIT_CAP = 200

// The server accepts at most this many zones per one-click request; more are sent in turn.
const BULK_ZONE_LIMIT = 30
const liveCampaignStates = ['ACTIVE', 'PAUSED']
const closedCampaignStates = ['CANCELLED', 'COMPLETED']

const publishable = (release: FirmwareRelease, enabled: boolean, hilEnabled: boolean) =>
  release.state === 'AVAILABLE' ? enabled : release.state === 'HIL_ONLY' && hilEnabled

// Superseded releases are hidden, never revoked: a device's OTA path still
// verifies its running image against them. An older ADD omits the field, so
// absence keeps the release listed.
const isCurrent = (release: FirmwareRelease) => release.current !== false

// The counter above a list gives a number only when the list was really read.
const matchingText = (total: number, rows: number, loading: boolean, error: string) =>
  loading ? 'Loading…' : error && !rows ? 'Not loaded' : `${total.toLocaleString()} matching`

// A test build for one device: say which device, not only its hardware address.
const hilTargetText = (release: FirmwareRelease, devices: Device[]) => {
  const device = release.hil_schedule || release.hil_targets ? null : hilDevice(release, devices)
  return device ? `Only for ${device.display_name} · ${hilScopeLabel(release)}` : hilScopeLabel(release)
}

// "zone-lite-2.8.2" and "2.8.2" are the same version (the server's rule); other forms never match.
const plainVersion = (version?: string | null) =>
  /^(?:zone-lite-)?(\d+\.\d+\.\d+)$/.exec((version || '').trim())?.[1]

// Zones with a device this release may reach; the server still decides each zone.
function releaseZones(release: FirmwareRelease | null, devices: Device[]) {
  if (!release) return []
  const family = release.firmware_family
  const byZone = new Map<string, Device[]>()
  devices
    .filter((device) => !device.is_spare && device.zone_id && (!family || !device.firmware_family || device.firmware_family === family))
    .forEach((device) => byZone.set(device.zone_id, [...(byZone.get(device.zone_id) || []), device]))
  let ids = [...byZone.keys()]
  if (release.state === 'HIL_ONLY') {
    const allowed = release.hil_targets
      ? hilAllowedTargets(release).map((target) => devices.find((device) => device.connector_id === target.connector_id)?.zone_id)
      : [hilDevice(release, devices)?.zone_id]
    ids = ids.filter((id) => allowed.includes(id))
  }
  const target = plainVersion(release.version)
  return ids.sort((left, right) => left.localeCompare(right)).map((id) => {
    const rows = byZone.get(id) || []
    const runs = [
      ...new Set(rows.map((device) => (device.firmware_version || '').replace(/^zone-lite-/i, '') || 'an unknown version')),
    ].join(' and ')
    const done = Boolean(target) && rows.every((device) => plainVersion(device.firmware_version) === target)
    const offline = rows.filter((device) => !device.connected).length
    return {
      id,
      name: rows[0]?.zone_name || id,
      runs,
      done,
      // What a person must know before ticking the zone.
      now: [
        done ? `already on ${runs}` : `runs ${runs}`,
        offline && (rows.length === 1 ? 'offline' : `${offline} of ${rows.length} devices offline`),
      ].filter(Boolean).join(' · '),
    }
  })
}

// There is no fleet-wide limit on simultaneous upgrades; a queued device
// waits only while it is offline or is not an approved fleet target.
const WAITING_TEXT: Record<string, string> = {
  NATIONWIDE_TARGET_OFFLINE: 'Waiting for the device to come online',
  NATIONWIDE_EXACT_TARGET_REQUIRED: 'Waiting: not an approved fleet target',
}
const waitingLabel = (code: string) => WAITING_TEXT[code] || `Waiting: ${humanize(code)}`

// Codes a healthy update sends on its way.
const REPORT_WORDS: Record<string, string> = {
  WAITING_FOR_ZKT_SAFEPOINT: 'Downloaded. Waiting for a safe moment before the restart',
  WAITING_FOR_HIK_SAFEPOINT: 'Downloaded. Waiting for a safe moment before the restart',
  WAITING_FOR_RUNTIME_HEALTH: 'Restarted on the new version. Checking that everything works',
  LOCAL_RUNTIME_HEALTHY: 'The new version passed its first checks',
  RUNTIME_HEALTHY: 'The new version passed its first checks',
}
const codeWords = (code: string) => PAUSE_CAUSES[code] || REPORT_WORDS[code]
/** Plain words first; the stored text and the code stay behind them for IT. */
const reportText = ({ status, error_code, error_message }: FirmwareDeployment) => {
  const code = error_code || ''
  if (status === 'PENDING') return `${waitingLabel(code)} (${code})`
  const words = codeWords(code)
  return [words && `${words}.`, error_message || (words ? '' : 'The device gave no further reason.'), `(${code})`]
    .filter(Boolean)
    .join(' ')
}

// Why the server refused a zone. Its own code stays behind the sentence, for support.
const NEEDS_USB = 'ADD cannot update this device over the network. It may need a technician with a USB cable.'
const REFUSED_TEXT: Record<string, string> = {
  ALREADY_ON_THIS_VERSION: 'One device here already has this version.',
  DIRECT_BOOTSTRAP_VERSION_UNQUALIFIED: 'This release cannot go directly onto the version of this device. An older device needs a release in between first.',
  BOOTSTRAP_VERSION_TOO_OLD: 'The version of this device is too old for this release. It needs a release in between first.',
  DIRECT_BOOTSTRAP_IMAGE_UNVERIFIED: 'ADD cannot confirm the firmware on this device. A technician must check it first.',
  STORAGE_REDO_FLOOR: 'This release is too old for this device. Choose 2.7.6 or newer.',
  FIRMWARE_FAMILY_MISMATCH: 'This release is for the other brand (ZKT or HIK).',
  HIL_TARGET_MISMATCH: 'This test release is only for its test devices.',
  HIL_EXACT_IDENTITY_MISMATCH: 'This test release is only for its test devices.',
  HIL_TARGET_ZONE_MISMATCH: 'This test release is only for its test devices.',
  OTA_NOT_CAPABLE: NEEDS_USB,
  SECURE_BOOT_REQUIRED: NEEDS_USB,
  ROLLBACK_REQUIRED: NEEDS_USB,
  PARTITION_LAYOUT_MISMATCH: NEEDS_USB,
}
function refusedText(message: string, runs?: string) {
  const codes = /([A-Z][A-Z0-9_]{4,}(?:, [A-Z][A-Z0-9_]{4,})*)\)?\.$/.exec(message)?.[1].split(', ') || []
  const plain = [...new Set(codes.map((code) => REFUSED_TEXT[code]))]
  // A reason this list does not know keeps the server's own sentence.
  return plain.length && plain.every(Boolean) ? `${runs ? `Runs ${runs}. ` : ''}${plain.join(' ')} (${codes.join(', ')})` : message
}

function bulkOutcome(row: FirmwareBulkZoneResult, zone?: ReturnType<typeof releaseZones>[number]): { badge: string; pattern: StatusPattern; text: string } {
  // The server closes the zone's earlier campaign first and says how it ended.
  const closed = !row.closed.length
    ? ''
    : row.closed.every((campaign) => campaign.status === 'COMPLETED')
      ? '; the finished campaign was closed'
      : '; the earlier campaign did not fully succeed and was cancelled'
  if (row.outcome === 'CREATED' && row.fleet_hold)
    return {
      badge: 'CREATED',
      pattern: 'waiting',
      text: `Created; ${waitingLabel(row.fleet_hold).toLowerCase()}${closed}.`,
    }
  if (row.outcome === 'CREATED')
    return {
      badge: 'CREATED',
      pattern: 'confirmed',
      text:
        row.message ||
        `${row.eligible} device${row.eligible === 1 ? '' : 's'} queued${closed}.`,
    }
  if (row.outcome === 'BUSY')
    return {
      badge: 'BUSY',
      pattern: 'waiting',
      text: 'An update is already running or waiting here. Open Campaigns to follow or cancel it.',
    }
  const upToDate = 'Nothing to update: this zone already runs'
  if (row.message?.startsWith(upToDate)) return { badge: 'UP_TO_DATE', pattern: 'notice', text: row.message }
  if (zone?.done) return { badge: 'UP_TO_DATE', pattern: 'notice', text: `${upToDate} ${zone.runs}.` }
  return { badge: row.outcome, pattern: 'blocked', text: refusedText(row.message || '', zone?.runs) }
}

function UpdateFirmwareDialog({
  releases,
  devices,
  campaigns,
  enabled,
  hilEnabled,
  showOlder,
  onClose,
  onDone,
  toast,
}: {
  releases: FirmwareRelease[]
  devices: Device[]
  campaigns: FirmwareCampaign[]
  enabled: boolean
  hilEnabled: boolean
  /** "Show older releases" on Signed releases also lists superseded ones here. */
  showOlder: boolean
  onClose: () => void
  onDone: () => Promise<void>
  toast: Toast
}) {
  const options = useMemo(
    () =>
      releases.filter(
        (release) => publishable(release, enabled, hilEnabled) && (showOlder || isCurrent(release)),
      ),
    [releases, enabled, hilEnabled, showOlder],
  )
  // Chosen once when the window opens; a refresh of the list never changes it.
  // The catalog is newest first: open on the newest production release, or on
  // a test build when there is no other.
  const [releaseId, setReleaseId] = useState(
    () => (options.find((row) => row.state === 'AVAILABLE') || options[0])?.release_id || '',
  )
  const [ticked, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [results, setResults] = useState<FirmwareBulkZoneResult[] | null>(null)
  // The answer is drawn below the zone list, behind the button bar: bring it into view.
  const resultsRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    if (results) resultsRef.current?.scrollIntoView?.({ block: 'start' })
  }, [results])
  // Kept until a complete answer arrives: pressing Update again after a lost
  // answer then reports what was already started instead of 'Busy'.
  const requestKey = useRef({ releaseId: '', key: '' })
  const release = options.find((row) => row.release_id === releaseId) || null
  const zones = useMemo(() => releaseZones(release, devices), [release, devices])
  // Only zones that are on the list now count.
  const selected = ticked.filter((id) => zones.some((zone) => zone.id === id))
  // Results stay readable when their release, and so its zone list, is gone.
  const zoneName = (id: string) =>
    zones.find((zone) => zone.id === id)?.name || devices.find((device) => device.zone_id === id)?.zone_name || id
  const running = new Map(
    campaigns.filter((row) => liveCampaignStates.includes(row.status)).map((row) => [row.zone_id, row]),
  )
  // The server refuses a zone whose update still runs, and a device that already has the release.
  const eligible = zones.filter(
    (zone) => !zone.done && !sumStates(running.get(zone.id)?.counts || {}, activeDeploymentStates),
  )
  const allSelected = selected.length > 0 && eligible.every((zone) => selected.includes(zone.id))
  const chooseRelease = (value: string) => {
    setReleaseId(value)
    setSelected([])
    setResults(null)
    setError('')
  }
  const toggle = (id: string) =>
    setSelected((current) => (current.includes(id) ? current.filter((value) => value !== id) : [...current, id]))
  const update = async () => {
    if (!release || !selected.length || busy) return
    setBusy(true)
    setError('')
    setResults(null)
    if (requestKey.current.releaseId !== release.release_id)
      requestKey.current = { releaseId: release.release_id, key: idempotency('firmware-bulk') }
    const collected: FirmwareBulkZoneResult[] = []
    try {
      for (let start = 0; start < selected.length; start += BULK_ZONE_LIMIT) {
        const response = await api<FirmwareBulkResult>('/api/v1/firmware/campaigns/bulk', {
          method: 'POST',
          body: JSON.stringify({
            release_id: release.release_id,
            zone_ids: selected.slice(start, start + BULK_ZONE_LIMIT),
            idempotency_key: requestKey.current.key,
          }),
        })
        collected.push(...response.results)
        setResults([...collected])
      }
      requestKey.current = { releaseId: '', key: '' }
      const created = collected.filter((row) => row.outcome === 'CREATED').length
      const summary = `${firmwareName(release)}: ${created} of ${collected.length} zone${collected.length === 1 ? '' : 's'} started.`
      if (created) toast.notice(summary)
      else toast.error(summary)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The update could not be started.')
    } finally {
      setBusy(false)
      // Started zones lose their tick, so a second press sends only the others.
      const started = collected.filter((row) => row.outcome === 'CREATED').map((row) => row.zone_id)
      setSelected((current) => current.filter((id) => !started.includes(id)))
      if (collected.length) await onDone()
    }
  }
  return (
    <Dialog
      titleId="firmware-update-title"
      title="Update firmware"
      description="Pick a release and the zones. One click starts a campaign in each zone."
      onClose={() => { if (!busy) onClose() }}
      className="firmware-update-dialog"
    >
      <div className="dialog-body firmware-update">
        {!options.length ? (
          <div className="message pattern-blocked" role="alert">
            <Icon name="alert" />
            No enabled deployable release is available.
          </div>
        ) : (
          <>
            <label>
              Release
              <select value={release?.release_id || ''} disabled={busy} onChange={(event) => chooseRelease(event.target.value)}>
                {!release && <option value="">Choose a release</option>}
                {options.map((row) => (
                  <option key={row.release_id} value={row.release_id}>
                    {firmwareName(row)} · {row.state === 'HIL_ONLY' ? 'HIL only' : 'Production'}
                  </option>
                ))}
              </select>
            </label>
            {release?.state === 'HIL_ONLY' && (
              <p className="firmware-update-hint">
                <Icon name="shield" /> {hilTargetText(release, devices)}
              </p>
            )}
            <fieldset className="firmware-zone-picker">
              <legend>
                Zones <small>{selected.length} of {zones.length} selected</small>
              </legend>
              {zones.length > 0 && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy || (!allSelected && !eligible.length)}
                  onClick={() =>
                    setSelected((current) =>
                      allSelected ? [] : [...new Set([...current, ...eligible.map((zone) => zone.id)])],
                    )
                  }
                >
                  {allSelected ? 'Clear selection' : 'Select all eligible'}
                </button>
              )}
              <div>
                {zones.map((zone) => (
                  <label key={zone.id} className="check-row">
                    <input type="checkbox" checked={selected.includes(zone.id)} disabled={busy} onChange={() => toggle(zone.id)} />
                    <span>
                      <strong>{zone.name}</strong>
                      <small>
                        {[
                          zoneBeside(zone.name, zone.id),
                          zone.now,
                          running.has(zone.id) && `${humanize(running.get(zone.id)?.status)} campaign`,
                        ].filter(Boolean).join(' · ')}
                      </small>
                    </span>
                  </label>
                ))}
              </div>
              {!zones.length && (
                <p className="firmware-update-hint" role="status">
                  {release
                    ? 'No zone has a device this release may update.'
                    : releaseId
                      ? 'The release you chose is no longer offered. Choose another one.'
                      : 'Choose a release first.'}
                </p>
              )}
            </fieldset>
          </>
        )}
        {error && (
          <div className="message pattern-blocked" role="alert">
            <Icon name="alert" />
            {error}
          </div>
        )}
        {results && (
          <ul ref={resultsRef} className="firmware-update-results" aria-label="Update results">
            {results.map((row) => {
              const outcome = bulkOutcome(row, zones.find((zone) => zone.id === row.zone_id))
              return (
                <li key={row.zone_id} className={`pattern-${outcome.pattern}`}>
                  <StatusBadge state={outcome.badge} pattern={outcome.pattern} />
                  <span>
                    <strong>{zoneName(row.zone_id)}</strong>
                    <small>{outcome.text}</small>
                    <StabilityWarnings warnings={row.stability_warnings} />
                  </span>
                </li>
              )
            })}
          </ul>
        )}
        <div className="dialog-actions">
          <button className="button secondary" disabled={busy} onClick={onClose}>
            {results ? 'Done' : 'Close'}
          </button>
          <button
            className="button primary"
            disabled={busy || !release || !selected.length}
            onClick={() => void update()}
          >
            <Icon name="power" />{' '}
            {busy ? 'Updating…' : `Update ${selected.length} zone${selected.length === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </Dialog>
  )
}

// While a campaign is live its drawer re-reads the rollout this often, in case
// a realtime event was missed.
const CAMPAIGN_DRAWER_POLL_MS = 5_000
// A device's progress sends no realtime event: while a listed campaign is
// active, the list is re-read this often.
const CAMPAIGN_LIST_POLL_MS = 15_000

function CampaignDetailDrawer({
  seed,
  revision,
  onClose,
  onControl,
  onArchive,
  acting,
  toast,
}: {
  seed: FirmwareCampaign
  revision: number
  onClose: () => void
  onControl: (campaign: FirmwareCampaign, action: CampaignAction) => Promise<boolean>
  onArchive: (campaign: FirmwareCampaign) => Promise<boolean>
  acting: Acting | undefined
  toast: Toast
}) {
  const [campaign, setCampaign] = useState<FirmwareCampaign | null>(null)
  const [retryTarget, setRetryTarget] = useState<FirmwareDeployment | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const requestRef = useRef<AbortController | null>(null)
  // A quiet load refreshes what is on screen: no skeleton, and a failure keeps
  // the last evidence shown.
  const load = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    if (!quiet) {
      setLoading(true)
      setError('')
    }
    try {
      const fresh = await api<FirmwareCampaign>(
        `/api/v1/firmware/campaigns/${seed.campaign_id}`,
        { signal: controller.signal },
      )
      if (requestRef.current !== controller) return
      setCampaign(fresh)
      setError('')
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      if (requestRef.current !== controller) return
      setError(
        reason instanceof Error
          ? reason.message
          : 'Campaign evidence could not be loaded.',
      )
    } finally {
      if (requestRef.current === controller) {
        requestRef.current = null
        setLoading(false)
      }
    }
  }, [seed.campaign_id])
  useEffect(() => {
    void load()
    return () => requestRef.current?.abort()
  }, [load])
  // Firmware realtime events (and the resync) refresh the open drawer.
  const seenRevision = useRef(revision)
  useEffect(() => {
    if (seenRevision.current === revision) return
    seenRevision.current = revision
    // A refresh never cancels a request that is still running: the first answer
    // may take longer than one poll.
    if (!requestRef.current) void load({ quiet: true })
  }, [load, revision])
  const status = (campaign || seed).status
  const live = liveCampaignStates.includes(status)
  useEffect(() => {
    if (!live) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden' || requestRef.current) return
      void load({ quiet: true })
    }, CAMPAIGN_DRAWER_POLL_MS)
    return () => window.clearInterval(timer)
  }, [live, load])
  // One click; the drawer re-reads the campaign once the action succeeded.
  // The pressed button keeps its word until the new state is on the screen.
  const [working, setWorking] = useState<Acting>()
  const act = async (action: Acting, run: () => Promise<boolean>) => {
    setWorking(action)
    try {
      if (await run()) await load({ quiet: true })
    } finally {
      setWorking(undefined)
    }
  }
  const doing = working || acting
  const row = campaign || seed
  // A failure that was not tried again starts open: its reason and Retry are inside.
  // It stays marked, so a retry or a refresh never closes a row somebody is reading.
  const startsOpen = useRef(new Set<string>())
  const deviceOf = (item: FirmwareDeployment) => item.connector_id || item.deployment_id
  row.deployments.forEach((deployment, index) => {
    if (
      attentionDeploymentStates.includes(deployment.status) &&
      !row.deployments.slice(index + 1).some((later) => deviceOf(later) === deviceOf(deployment))
    )
      startsOpen.current.add(deployment.deployment_id)
  })
  // A retry adds a second row for the same device: count devices, not tries.
  const deviceCount = new Set(row.deployments.map(deviceOf)).size
  return (
    <Dialog
      titleId="firmware-campaign-detail-title"
      title="Firmware rollout evidence"
      description={`${row.zone_name || row.zone_id} · ${firmwareName(row)}`}
      onClose={onClose}
      className="device-drawer firmware-campaign-drawer"
    >
      <div className="drawer-status">
        <StatusBadge state={row.status} />
        <span>
          {row.release_state === 'HIL_ONLY'
            ? 'Exact-MAC HIL quarantine'
            : 'Signed sequential zone rollout'}
        </span>
      </div>
      <div className="drawer-content firmware-campaign-detail">
        {loading && (
          <div className="firmware-skeleton" role="status">
            <i />
            <i />
            <i />
            <p>Loading this campaign…</p>
          </div>
        )}
        {error && (
          <div className="firmware-inline-error pattern-blocked" role="alert">
            <Icon name="alert" />
            <div>
              <strong>Campaign evidence is temporarily unavailable</strong>
              <p>{error}</p>
            </div>
            <button className="button secondary" onClick={() => void load()}>
              Retry
            </button>
          </div>
        )}
        {!loading && (
          <>
            <article
              className={`firmware-assurance-card pattern-${statusPattern(row.status)}`}
            >
              <Icon name="shield" />
              <div>
                <p className="eyebrow">ROLLOUT POSTURE</p>
                <h3>{humanize(row.status)}</h3>
                <p>
                  {pauseText(row, row.deployments) ||
                    `${row.eligible} eligible device${row.eligible === 1 ? '' : 's'} · ${row.legacy_skipped} excluded by the signed scope`}
                  {row.status === 'PAUSED' && nothingLeft(row) && <><br />{NOTHING_LEFT}</>}
                </p>
              </div>
            </article>
            <dl className="firmware-detail-facts">
              <div>
                <dt>Campaign</dt>
                <dd>
                  <code>{row.campaign_id}</code>
                </dd>
              </div>
              <div>
                <dt>Release</dt>
                <dd>
                  {firmwareName(row)} ·{' '}
                  {humanizeStatus(row.release_state)}
                </dd>
              </div>
              <div>
                <dt>Zone</dt>
                <dd>{row.zone_name || row.zone_id}</dd>
              </div>
              <div>
                <dt>Operator</dt>
                <dd>{row.actor}</dd>
              </div>
              <div>
                <dt>Created</dt>
                <dd>{dateTime(row.created_at)}</dd>
              </div>
              <div>
                <dt>Updated</dt>
                <dd>{dateTime(row.updated_at)}</dd>
              </div>
              <div className="wide">
                <dt>Audited reason</dt>
                <dd>{row.reason}</dd>
              </div>
            </dl>
            <section className="firmware-deployment-summary">
              <div className="panel-header">
                <div>
                  <h3>Deployment state</h3>
                  <p>
                    Each connector advances only after its predecessor completes
                    safely.
                  </p>
                </div>
                {campaign && (
                  <StatusBadge
                    state={`${plural(deviceCount, 'device')}${row.deployments.length > deviceCount ? ` · ${row.deployments.length} attempts` : ''}`}
                  />
                )}
              </div>
              <div className="firmware-count-pills">
                {Object.entries(row.counts).map(([state, count]) => (
                  <span key={state}>
                    <strong>{count}</strong>
                    {humanize(state)}
                  </span>
                ))}
              </div>
            </section>
            <section className="firmware-deployment-list">
              {row.deployments.map((deployment) => (
                <details
                  key={deployment.deployment_id}
                  open={startsOpen.current.has(deployment.deployment_id)}
                  className={`firmware-deployment pattern-${statusPattern(deployment.status)}`}
                >
                  <summary>
                    <span>
                      <strong>
                        {deployment.display_name ||
                          deployment.connector_id ||
                          'Unknown connector'}
                      </strong>
                      <small>
                        {deployment.hardware_id || deployment.deployment_id}
                      </small>
                    </span>
                    <StatusBadge state={deployment.status} />
                    <Icon name="chevron" />
                  </summary>
                  <div>
                    <dl>
                      <div>
                        <dt>Version</dt>
                        <dd>
                          {firmwareLabel(deployment.previous_version)} →{' '}
                          {deployment.target_version}
                        </dd>
                      </div>
                      <div>
                        <dt>Bytes written</dt>
                        <dd>{deployment.bytes_written.toLocaleString()}</dd>
                      </div>
                      <div>
                        <dt>Attempts</dt>
                        <dd>{deployment.attempt_count}</dd>
                      </div>
                      <div>
                        <dt>Last update</dt>
                        <dd>{dateTime(deployment.updated_at)}</dd>
                      </div>
                      {deployment.error_code && (
                        <div className="wide">
                          <dt>
                            {deployment.status === 'PENDING'
                              ? 'Hold'
                              : deployment.error_code === 'DOWNLOAD_INTERRUPTED'
                                ? 'Last interruption'
                                : activeDeploymentStates.includes(deployment.status)
                                  ? 'Last report'
                                  : 'Failure'}
                          </dt>
                          <dd>{reportText(deployment)}</dd>
                        </div>
                      )}
                      {deployment.transport_diagnostics && (
                        <>
                          <div className="wide">
                            <dt>Download endpoint</dt>
                            <dd>
                              {deployment.transport_diagnostics.download_grants
                                .endpoint_reached
                                ? `Reached ADD${
                                    deployment.transport_diagnostics
                                      .download_grants.last_reached_at
                                      ? ` · ${dateTime(
                                          deployment.transport_diagnostics
                                            .download_grants.last_reached_at,
                                        )}`
                                      : ''
                                  }`
                                : deployment.transport_diagnostics
                                      .download_grants.issued_count > 0
                                  ? 'Not reached by the ESP'
                                  : 'No download grant issued'}
                            </dd>
                          </div>
                          <div>
                            <dt>Signed grants</dt>
                            <dd>
                              {
                                deployment.transport_diagnostics.download_grants
                                  .reached_count
                              }{' '}
                              reached /{' '}
                              {
                                deployment.transport_diagnostics.download_grants
                                  .issued_count
                              }{' '}
                              issued
                            </dd>
                          </div>
                          <div>
                            <dt>Attempt telemetry</dt>
                            <dd>
                              {plural(deployment.transport_diagnostics.telemetry.sample_count, 'sample')}
                            </dd>
                          </div>
                          <div>
                            <dt>Minimum free heap</dt>
                            <dd>
                              {deployment.transport_diagnostics.telemetry
                                .minimum_free_heap === null
                                ? 'Unavailable'
                                : `${deployment.transport_diagnostics.telemetry.minimum_free_heap.toLocaleString()} bytes`}
                            </dd>
                          </div>
                          <div>
                            <dt>Weakest Wi-Fi</dt>
                            <dd>
                              {deployment.transport_diagnostics.telemetry
                                .weakest_rssi === null
                                ? 'Unavailable'
                                : `${deployment.transport_diagnostics.telemetry.weakest_rssi} dBm`}
                            </dd>
                          </div>
                          <div className="wide">
                            <dt>Latest ESP telemetry</dt>
                            <dd>
                              {deployment.transport_diagnostics.telemetry.latest
                                ? `${
                                    deployment.transport_diagnostics.telemetry
                                      .latest.free_heap === null
                                      ? 'heap unavailable'
                                      : `${deployment.transport_diagnostics.telemetry.latest.free_heap.toLocaleString()} bytes free`
                                  } · ${
                                    deployment.transport_diagnostics.telemetry
                                      .latest.rssi === null
                                      ? 'RSSI unavailable'
                                      : `${deployment.transport_diagnostics.telemetry.latest.rssi} dBm`
                                  } · ${dateTime(
                                    deployment.transport_diagnostics.telemetry
                                      .latest.created_at,
                                  )}`
                                : 'Unavailable'}
                            </dd>
                          </div>
                        </>
                      )}
                    </dl>
                    {deployment.rollback_diagnosis && (
                      <RollbackEvidence diagnosis={deployment.rollback_diagnosis} />
                    )}
                    {deployment.retry && (
                      <div className="firmware-retry-target">
                        {deployment.retry.available && row.status === 'PAUSED' ? (
                          <button
                            className="button primary"
                            onClick={() => setRetryTarget(deployment)}
                          >
                            <Icon name="refresh" /> Retry same target
                          </button>
                        ) : (
                          <p>
                            <Icon name="info" />{' '}
                            {deployment.retry.refusal || 'Retry is not available.'}
                          </p>
                        )}
                      </div>
                    )}
                    {deployment.events.length > 0 && (
                      <ol>
                        {deployment.events.map((event, index) => (
                          <li key={`${event.created_at}-${index}`}>
                            <time>{dateTime(event.created_at)}</time>
                            <StatusBadge state={event.state} />
                            {event.details.error_code ? (
                              <code>{String(event.details.error_code)}</code>
                            ) : (
                              <span />
                            )}
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                </details>
              ))}
              {campaign && !row.deployments.length && (
                <div className="empty-state compact">
                  <Icon name="clock" />
                  <p>No deployment detail has been recorded yet.</p>
                </div>
              )}
            </section>
            {liveCampaignStates.includes(row.status) && (
              <footer className="firmware-drawer-actions">
                {row.status === 'ACTIVE' ? (
                  <button
                    className="button secondary"
                    disabled={Boolean(doing)}
                    onClick={() => void act('pause', () => onControl(row, 'pause'))}
                  >
                    <Icon name="pause" /> {doing === 'pause' ? 'Pausing…' : 'Pause rollout'}
                  </button>
                ) : (
                  <button
                    className="button primary"
                    disabled={Boolean(doing) || row.release_state === 'REVOKED' || nothingLeft(row)}
                    title={
                      row.release_state === 'REVOKED'
                        ? 'A revoked release cannot resume.'
                        : nothingLeft(row)
                          ? NOTHING_LEFT
                          : undefined
                    }
                    onClick={() => void act('resume', () => onControl(row, 'resume'))}
                  >
                    <Icon name="refresh" /> {doing === 'resume' ? 'Resuming…' : 'Resume rollout'}
                  </button>
                )}
                <button
                  className="button destructive"
                  disabled={Boolean(doing)}
                  onClick={() => void act('cancel', () => onControl(row, 'cancel'))}
                >
                  <Icon name="x" /> {doing === 'cancel' ? 'Cancelling…' : 'Cancel campaign'}
                </button>
              </footer>
            )}
            {closedCampaignStates.includes(row.status) && !row.archived_at && (
              <footer className="firmware-drawer-actions">
                <button
                  className="button secondary"
                  disabled={Boolean(doing)}
                  onClick={() => void act('archive', () => onArchive(row))}
                >
                  <Icon name="archive" /> {doing === 'archive' ? 'Archiving…' : 'Archive campaign'}
                </button>
              </footer>
            )}
          </>
        )}
      </div>
      {retryTarget && (
        <RetryTargetDialog
          campaign={row}
          deployment={retryTarget}
          onClose={() => setRetryTarget(null)}
          onChanged={() => load({ quiet: true })}
          toast={toast}
        />
      )}
    </Dialog>
  )
}

export function FirmwareView({
  devices,
  devicesLoaded = true,
  revision,
  toast,
  section,
  onSection,
}: {
  devices: Device[]
  devicesLoaded?: boolean
  revision: number
  toast: Toast
  section: FirmwareSection
  onSection: (section: FirmwareSection) => void
}) {
  const [catalogReleases, setCatalogReleases] = useState<FirmwareRelease[]>([])
  // Until a list has answered its numbers are unknown: a dash, never a made-up zero.
  const [catalogLoaded, setCatalogLoaded] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [campaignsLoaded, setCampaignsLoaded] = useState(false)
  const [releaseRows, setReleaseRows] = useState<FirmwareRelease[]>([])
  const [releaseTotals, setReleaseTotals] =
    useState<FirmwareReleaseTotals>(emptyReleaseTotals)
  const [releaseFilteredTotal, setReleaseFilteredTotal] = useState(0)
  const [releaseCursor, setReleaseCursor] = useState<number | null>(null)
  const [releaseQuery, setReleaseQuery] = useRemembered('firmware.releaseQuery', '')
  const [releaseState, setReleaseState] = useRemembered('firmware.releaseState', '')
  // Off by default: only releases still in use or next in line are listed.
  const [showOlderReleases, setShowOlderReleases] = useRemembered('firmware.showOlderReleases', false)
  const [releaseLoading, setReleaseLoading] = useState(true)
  const [releaseLoadingMore, setReleaseLoadingMore] = useState(false)
  const [releaseError, setReleaseError] = useState('')
  const [campaignRows, setCampaignRows] = useState<FirmwareCampaign[]>([])
  const [campaignTotals, setCampaignTotals] =
    useState<FirmwareCampaignTotals>(emptyCampaignTotals)
  const [campaignFilteredTotal, setCampaignFilteredTotal] = useState(0)
  const [campaignCursor, setCampaignCursor] = useState<number | null>(null)
  const [campaignQuery, setCampaignQuery] = useRemembered('firmware.campaignQuery', '')
  const [campaignStatus, setCampaignStatus] = useRemembered('firmware.campaignStatus', '')
  const [campaignZone, setCampaignZone] = useRemembered('firmware.campaignZone', '')
  const [campaignRelease, setCampaignRelease] = useRemembered('firmware.campaignRelease', '')
  const [campaignLoading, setCampaignLoading] = useState(true)
  const [campaignLoadingMore, setCampaignLoadingMore] = useState(false)
  const [campaignError, setCampaignError] = useState('')
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [hilEnabled, setHilEnabled] = useState<boolean | null>(null)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [campaignDrawer, setCampaignDrawer] = useState<FirmwareCampaign | null>(
    null,
  )
  const [showArchived, setShowArchived] = useRemembered('firmware.showArchived', false)
  // The one-click action running for a campaign, or for 'all' (the buttons above the list).
  const [acting, setActing] = useState<Record<string, Acting | undefined>>({})
  const mark = (key: string, action?: Acting) => setActing((current) => ({ ...current, [key]: action }))
  const anyActing = Object.values(acting).some(Boolean)
  const [historyResult, setHistoryResult] = useState<FirmwareHistoryCleared | null>(null)
  const [revokeRelease, setRevokeRelease] = useState<FirmwareRelease | null>(
    null,
  )
  const [revokeReason, setRevokeReason] = useState('')
  const [revokePassword, setRevokePassword] = useState('')
  const [revokeBusy, setRevokeBusy] = useState(false)
  const [revokeError, setRevokeError] = useState('')
  // A live refresh never cancels a first load, a filter change or "Load more".
  const [releaseGate] = useState(createWindowLoadGate)
  const [campaignGate] = useState(createWindowLoadGate)
  // OTA counts cover the live fleet: spare and removed boards are not offered
  // firmware, so counting them would make a healthy fleet look short.
  const fleetDevices = useMemo(() => liveDevices(devices), [devices])
  // What is loaded now, so a quiet refresh can re-read the same window.
  const releaseWindowRef = useRef({ rows: [] as FirmwareRelease[], cursor: null as number | null })
  releaseWindowRef.current = { rows: releaseRows, cursor: releaseCursor }
  const campaignWindowRef = useRef({ rows: [] as FirmwareCampaign[], cursor: null as number | null })
  campaignWindowRef.current = { rows: campaignRows, cursor: campaignCursor }
  const zones = useMemo(
    () =>
      [
        ...new Set(devices.map((device) => device.zone_id).filter(Boolean)),
      ].sort(),
    [devices],
  )

  // A revoked release always counts as an older one: the Revoked filter lists them without the tick.
  const olderListed = showOlderReleases || releaseState === 'REVOKED'
  // Catalog loads can overlap: a late answer or error of an older one never
  // replaces what a newer one has already shown.
  const catalogRequest = useRef(0)
  const catalogAnswered = useRef(0)
  const loadCatalog = useCallback(async () => {
    const request = ++catalogRequest.current
    try {
      const response = await api<ReleaseResponse>(
        '/api/v1/firmware/releases?limit=200',
      )
      if (request < catalogAnswered.current) return
      catalogAnswered.current = request
      setCatalogReleases(response.rows)
      setEnabled(response.enabled)
      setHilEnabled(response.hil_enabled)
      setReleaseTotals(response.totals || emptyReleaseTotals)
      setCatalogLoaded(true)
      setCatalogError('')
    } catch (reason) {
      if (request < catalogAnswered.current) return
      setCatalogError(
        reason instanceof Error
          ? reason.message
          : 'Signed release catalog could not be loaded.',
      )
    }
  }, [])
  const loadReleases = useCallback(
    async ({
      cursor,
      append = false,
      quiet = false,
      refresh = false,
    }: { cursor?: number; append?: boolean; quiet?: boolean; refresh?: boolean } = {}) => {
      const key = JSON.stringify([releaseQuery.trim(), releaseState, showOlderReleases])
      const controller = releaseGate.begin(append ? 'append' : refresh ? 'refresh' : 'replace')
      if (!controller) return
      if (append) setReleaseLoadingMore(true)
      else if (!quiet || releaseGate.loadedKey !== key) setReleaseLoading(true)
      if (!quiet) setReleaseError('')
      // A refresh re-reads the loaded window in place, so rows added with
      // "Load more" stay.
      const loaded = releaseWindowRef.current
      const inPlace = refresh && releaseGate.loadedKey === key && loaded.rows.length > 0
      const limit = inPlace ? windowLimit(loaded.rows.length, FIRMWARE_PAGE, FIRMWARE_LIMIT_CAP) : FIRMWARE_PAGE
      try {
        const response = await api<ReleaseResponse>(
          `/api/v1/firmware/releases${queryString({ q: releaseQuery.trim() || undefined, state: releaseState || undefined, scope: olderListed ? undefined : 'current', cursor, limit })}`,
          { signal: controller.signal },
        )
        let nextCursor = response.next_cursor
        let nextRows = response.rows
        if (append) {
          nextRows = [
            ...new Map(
              [...releaseWindowRef.current.rows, ...response.rows].map((row) => [
                row.release_id,
                row,
              ]),
            ).values(),
          ]
        } else if (inPlace) {
          const merged = mergeWindow(loaded.rows, response.rows, response.next_cursor != null, (row) => row.release_id)
          if (merged.keptTail) nextCursor = loaded.cursor
          nextRows = merged.rows
        }
        if (!append) releaseGate.loadedKey = key
        // The window ref moves now, so a refresh that waited for this load
        // reads the window it produced.
        releaseWindowRef.current = { rows: nextRows, cursor: nextCursor }
        setReleaseRows(nextRows)
        setReleaseError('')
        setReleaseTotals(response.totals || emptyReleaseTotals)
        setReleaseFilteredTotal(response.filtered_total)
        setReleaseCursor(nextCursor)
        setEnabled(response.enabled)
        setHilEnabled(response.hil_enabled)
      } catch (reason) {
        if (!(reason instanceof DOMException && reason.name === 'AbortError'))
          setReleaseError(
            reason instanceof Error
              ? reason.message
              : 'Signed releases could not be loaded.',
          )
      } finally {
        const settled = releaseGate.settle(controller)
        if (settled.current) {
          setReleaseLoading(false)
          setReleaseLoadingMore(false)
        }
        if (settled.rerun) void loadReleasesRef.current({ quiet: true, refresh: true })
      }
    },
    [releaseQuery, releaseState, showOlderReleases], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const loadReleasesRef = useRef(loadReleases)
  loadReleasesRef.current = loadReleases
  const loadCampaigns = useCallback(
    async ({
      cursor,
      append = false,
      quiet = false,
      refresh = false,
    }: { cursor?: number; append?: boolean; quiet?: boolean; refresh?: boolean } = {}) => {
      const key = JSON.stringify([campaignQuery.trim(), campaignStatus, campaignZone, campaignRelease, showArchived])
      const controller = campaignGate.begin(append ? 'append' : refresh ? 'refresh' : 'replace')
      if (!controller) return
      if (append) setCampaignLoadingMore(true)
      else if (!quiet || campaignGate.loadedKey !== key) setCampaignLoading(true)
      // A quiet refresh keeps the message until ADD answers: it must not blink every 15 seconds.
      if (!quiet) setCampaignError('')
      const loaded = campaignWindowRef.current
      const inPlace = refresh && campaignGate.loadedKey === key && loaded.rows.length > 0
      const limit = inPlace ? windowLimit(loaded.rows.length, FIRMWARE_PAGE, FIRMWARE_LIMIT_CAP) : FIRMWARE_PAGE
      try {
        const response = await api<CampaignResponse>(
          `/api/v1/firmware/campaigns${queryString({ view: 'summary', q: campaignQuery.trim() || undefined, status: campaignStatus || undefined, zone_id: campaignZone || undefined, release_id: campaignRelease || undefined, include_archived: showArchived || undefined, cursor, limit })}`,
          { signal: controller.signal },
        )
        let nextCursor = response.next_cursor
        let nextRows = response.rows
        if (append) {
          nextRows = [
            ...new Map(
              [...campaignWindowRef.current.rows, ...response.rows].map((row) => [
                row.campaign_id,
                row,
              ]),
            ).values(),
          ]
        } else if (inPlace) {
          const merged = mergeWindow(loaded.rows, response.rows, response.next_cursor != null, (row) => row.campaign_id)
          if (merged.keptTail) nextCursor = loaded.cursor
          nextRows = merged.rows
        }
        if (!append) campaignGate.loadedKey = key
        // The window ref moves now, so a refresh that waited for this load
        // reads the window it produced.
        campaignWindowRef.current = { rows: nextRows, cursor: nextCursor }
        setCampaignRows(nextRows)
        setCampaignError('')
        setCampaignTotals(response.totals || emptyCampaignTotals)
        setCampaignFilteredTotal(response.filtered_total)
        setCampaignsLoaded(true)
        setCampaignCursor(nextCursor)
        setEnabled(response.enabled)
        setHilEnabled(response.hil_enabled)
      } catch (reason) {
        if (!(reason instanceof DOMException && reason.name === 'AbortError'))
          setCampaignError(
            reason instanceof Error
              ? reason.message
              : 'Firmware campaigns could not be loaded.',
          )
      } finally {
        const settled = campaignGate.settle(controller)
        if (settled.current) {
          setCampaignLoading(false)
          setCampaignLoadingMore(false)
        }
        if (settled.rerun) void loadCampaignsRef.current({ quiet: true, refresh: true })
      }
    },
    [campaignQuery, campaignStatus, campaignZone, campaignRelease, showArchived], // eslint-disable-line react-hooks/exhaustive-deps
  )
  const loadCampaignsRef = useRef(loadCampaigns)
  loadCampaignsRef.current = loadCampaigns

  useEffect(() => {
    void loadCatalog()
  }, [loadCatalog, revision])
  useEffect(() => {
    const timer = window.setTimeout(() => void loadReleases(), 250)
    return () => window.clearTimeout(timer)
  }, [loadReleases])
  useEffect(() => {
    const timer = window.setTimeout(() => void loadCampaigns(), 250)
    return () => window.clearTimeout(timer)
  }, [loadCampaigns])
  // Revisions refresh in place. The debounced loads above are the mount's
  // first load, so a refresh never races them (or a quick 'Load more').
  // Each list keeps the last revision it has shown: a tab opened later catches up.
  const shownRevision = useRef({ releases: revision, campaigns: revision })
  useEffect(() => {
    const list = section === 'releases' ? 'releases' : 'campaigns'
    if (shownRevision.current[list] === revision) return
    shownRevision.current[list] = revision
    void (list === 'releases' ? loadReleases : loadCampaigns)({ quiet: true, refresh: true })
  }, [revision, section]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () => () => {
      releaseGate.abort()
      campaignGate.abort()
    },
    [],
  )

  const revoke = async () => {
    if (!revokeRelease || revokeReason.trim().length < 10 || !revokePassword)
      return
    setRevokeBusy(true)
    setRevokeError('')
    try {
      await api(
        `/api/v1/firmware/releases/${revokeRelease.release_id}/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({
            reason: revokeReason.trim(),
            password: revokePassword,
          }),
        },
      )
      toast.notice(
        `Release ${revokeRelease.version} is revoked and active campaigns are paused.`,
      )
      setRevokePassword('')
      setRevokeReason('')
      setRevokeRelease(null)
    } catch (reason) {
      if (passwordRejected(reason)) setRevokePassword('')
      setRevokeError(
        reason instanceof Error
          ? reason.message
          : 'Firmware release could not be revoked.',
      )
      return
    } finally {
      setRevokeBusy(false)
    }
    // Only now: a window opened for the next release is not locked while the lists load.
    await Promise.all([
      loadCatalog(),
      loadReleasesRef.current({ quiet: true, refresh: true }),
      loadCampaignsRef.current({ quiet: true, refresh: true }),
    ])
  }
  // The one way to close the window: never while ADD is answering, and the
  // reason and password are typed again for every release.
  const closeRevoke = () => {
    if (revokeBusy) return
    setRevokeRelease(null)
    setRevokeReason('')
    setRevokePassword('')
    setRevokeError('')
  }
  // The card follows the server's answer at once; the list is re-read after it.
  const patchCampaign = (id: string, changes: Partial<FirmwareCampaign>) => {
    const patch = (rows: FirmwareCampaign[]) => rows.map((row) => (row.campaign_id === id ? { ...row, ...changes } : row))
    setCampaignRows(patch)
    // The refresh that follows keeps the rows beyond its window from here.
    campaignWindowRef.current = { ...campaignWindowRef.current, rows: patch(campaignWindowRef.current.rows) }
  }
  // The filter can change while ADD answers: after an action the list that is chosen now is read.
  // One click each: the server checks the campaign's state (409 otherwise).
  const controlCampaign = async (campaign: FirmwareCampaign, action: CampaignAction) => {
    mark(campaign.campaign_id, action)
    try {
      const { status } = await api<{ status: string }>(`/api/v1/firmware/campaigns/${campaign.campaign_id}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      patchCampaign(campaign.campaign_id, { status, pause_reason: action === 'pause' ? 'Paused with one click' : null })
      // Cancel stops only devices that still wait or download; the others go on.
      const installing = action === 'cancel'
        ? sumStates(campaign.counts, ['VERIFYING', 'READY_TO_BOOT', 'BOOTED_PENDING', 'RECONCILING'])
        : 0
      toast.notice(
        `${campaign.zone_name || campaign.zone_id}: campaign ${action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'cancelled'}.${installing ? ` ${plural(installing, 'device')} already installing will go on.` : ''}`,
      )
      void loadCampaignsRef.current({ quiet: true, refresh: true })
      // "Pause" is now "Resume".
      await doubleClickOver()
      return true
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : 'Campaign control failed.')
      return false
    } finally {
      mark(campaign.campaign_id)
    }
  }
  const archiveCampaign = async (campaign: FirmwareCampaign) => {
    mark(campaign.campaign_id, 'archive')
    try {
      const { archived_at } = await api<{ archived_at: string }>(`/api/v1/firmware/campaigns/${campaign.campaign_id}/archive`, { method: 'POST' })
      patchCampaign(campaign.campaign_id, { archived_at })
      toast.notice(`${campaign.zone_name || campaign.zone_id}: campaign archived.`)
      void loadCampaignsRef.current({ quiet: true, refresh: true })
      return true
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : 'The campaign could not be archived.')
      return false
    } finally {
      mark(campaign.campaign_id)
    }
  }
  const archiveAllClosed = async () => {
    mark('all', 'archive')
    try {
      const result = await api<{ archived: number }>('/api/v1/firmware/campaigns/archive-cancelled', {
        method: 'POST',
      })
      toast.notice(
        result.archived
          ? `${result.archived} cancelled or completed campaign${result.archived === 1 ? '' : 's'} archived.`
          : 'No cancelled or completed campaign to archive.',
      )
      await loadCampaignsRef.current({ quiet: true, refresh: true })
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : 'Campaigns could not be archived.')
    } finally {
      mark('all')
    }
  }
  const clearHistory = async () => {
    mark('all', 'history')
    try {
      const result = await api<FirmwareHistoryCleared>('/api/v1/firmware/campaigns/clear-history', {
        method: 'POST',
      })
      setHistoryResult(result)
      toast.notice(
        `Firmware history cleared: ${result.cancelled} cancelled, ${result.deleted} removed, ${result.archived} archived.`,
      )
      await Promise.all([loadCatalog(), loadCampaignsRef.current({ quiet: true, refresh: true })])
    } catch (reason) {
      toast.error(reason instanceof Error ? reason.message : 'Firmware history could not be cleared.')
    } finally {
      mark('all')
    }
  }
  // One refresh at a time: a second press would cancel the lists on their way and start again.
  const refreshAll = async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await Promise.all([
        loadCatalog(),
        loadReleases({ quiet: true, refresh: true }),
        loadCampaigns({ quiet: true, refresh: true }),
      ])
    } finally {
      setRefreshing(false)
    }
  }
  const copy = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      toast.notice(`${label} copied.`)
    } catch {
      toast.error(`${label} could not be copied.`)
    }
  }

  // Each brand has its own line of releases: the newest ZKT one and the newest HIK one.
  const newestPerBrand = (state: string) =>
    ['ZKT', 'HIK'].flatMap(
      (brand) => catalogReleases.find((release) => release.state === state && firmwareBrand(release) === brand) || [],
    )
  const productionReleases = newestPerBrand('AVAILABLE')
  const hilReleases = newestPerBrand('HIL_ONLY')
  const releaseNames = (rows: FirmwareRelease[]) =>
    rows.length === 1 ? firmwareName(rows[0]) : rows.map((row) => `${firmwareBrand(row)} ${row.version}`).join(' · ')
  // One text for one brand as before; with two brands each part names its brand.
  const perBrand = (rows: FirmwareRelease[], text: (row: FirmwareRelease) => string, between: string, after = ' ') =>
    rows.length === 1 ? text(rows[0]) : rows.map((row) => `${firmwareBrand(row)}${after}${text(row)}`).join(between)
  // A failed update leaves its mark on the board until it restarts, but ADD
  // accepts a new update for it at once: ota_capable decides, not the mark.
  const failedMark = (device: Device) => ['ROLLBACK_REQUIRED', 'OTA_BLOCKED'].includes(device.ota_state || '')
  const otaReady = fleetDevices.filter(
    (device) => device.ota_state === 'OTA_READY' || (device.ota_capable && failedMark(device)),
  ).length
  const otaBlocked = fleetDevices.filter((device) => !device.ota_capable && failedMark(device)).length
  // An offline device keeps the last OTA state it reported, so say how many are
  // offline (same rule as the Fleet filter) and name the backups in the total.
  const offlineNow = fleetDevices.filter((device) => device.state === 'OFFLINE').length
  const offlineNote = offlineNow ? ` · ${offlineNow} offline` : ''
  const fleetCounts = countDevicesAndBackups(fleetDevices)
  const activeDeployments = sumStates(
    campaignTotals.deployments,
    activeDeploymentStates,
  )
  // One count per decision: a failed or undone update has already paused its
  // campaign, and its board keeps the mark until it restarts. Only a board that
  // cannot take updates at all is added.
  const attentionItems = (campaignTotals.campaigns.paused || 0) + otaBlocked
  const canCreate = catalogReleases.some((release) =>
    release.state === 'AVAILABLE'
      ? enabled
      : release.state === 'HIL_ONLY' && hilEnabled,
  )
  // After a failed filter the old cards stay: their number is not the new result,
  // and older cards of the new filter must not be added below them.
  const releasesOfOtherFilter =
    releaseGate.loadedKey !== JSON.stringify([releaseQuery.trim(), releaseState, showOlderReleases])
  const campaignsOfOtherFilter =
    campaignGate.loadedKey !== JSON.stringify([campaignQuery.trim(), campaignStatus, campaignZone, campaignRelease, showArchived])
  const releaseFilterCount =
    Number(Boolean(releaseQuery.trim())) + Number(Boolean(releaseState))
  const hiddenReleases = releaseTotals.hidden ?? 0
  const campaignFilterCount =
    Number(Boolean(campaignQuery.trim())) +
    Number(Boolean(campaignStatus)) +
    Number(Boolean(campaignZone)) +
    Number(Boolean(campaignRelease))
  // Overview and the Update window need every open campaign, also those that a
  // filter, a search or the page size keeps off the Campaigns list.
  const listedOpen = campaignRows.filter((campaign) => liveCampaignStates.includes(campaign.status))
  const openTotal = (campaignTotals.campaigns.active || 0) + (campaignTotals.campaigns.paused || 0)
  const openMissing = listedOpen.length < openTotal
  const loadOpen = openMissing && (section === 'overview' || updateOpen)
  const [openRows, setOpenRows] = useState<FirmwareCampaign[]>([])
  const [openFailed, setOpenFailed] = useState(false)
  useEffect(() => {
    if (!loadOpen) return
    const controller = new AbortController()
    setOpenFailed(false)
    void Promise.all(
      liveCampaignStates.map((status) =>
        api<CampaignResponse>(
          `/api/v1/firmware/campaigns${queryString({ view: 'summary', status, limit: FIRMWARE_LIMIT_CAP })}`,
          { signal: controller.signal },
        ),
      ),
    )
      .then((pages) => {
        if (!controller.signal.aborted)
          setOpenRows(
            pages
              .flatMap((page) => page.rows)
              .sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at)),
          )
      })
      .catch(() => {
        // The next refresh asks again.
        if (!controller.signal.aborted) setOpenFailed(true)
      })
    return () => controller.abort()
  }, [campaignTotals, loadOpen])
  const activeCampaigns = openMissing && openRows.length ? openRows : listedOpen
  const shownCampaigns = activeCampaigns.slice(0, 4)
  const followed = section === 'overview' ? activeCampaigns : section === 'campaigns' ? campaignRows : []
  const followCampaigns = followed.some((campaign) => campaign.status === 'ACTIVE')
  useEffect(() => {
    if (!followCampaigns) return
    let reading = false
    const timer = window.setInterval(() => {
      if (reading || document.visibilityState === 'hidden') return
      reading = true
      void loadCampaignsRef.current({ quiet: true, refresh: true }).finally(() => { reading = false })
    }, CAMPAIGN_LIST_POLL_MS)
    return () => window.clearInterval(timer)
  }, [followCampaigns])
  const pending = (failed: string) => (failed ? 'Could not be loaded' : 'Loading…')
  const pendingState = catalogError ? 'UNKNOWN' : 'CHECKING'
  const attentionKnown = campaignsLoaded && devicesLoaded

  return (
    <div className="firmware-workspace">
      <PageHeader
        title="Firmware"
        description="Signed releases, device preparation, and audited rollouts to exact device scopes."
        action={
          <div className="page-actions">
            <button
              className="button secondary"
              aria-disabled={refreshing || undefined}
              onClick={() => void refreshAll()}
            >
              <Icon name="refresh" /> {refreshing ? 'Refreshing…' : 'Refresh'}
            </button>
            <button
              className="button primary"
              disabled={!canCreate}
              title={
                canCreate
                  ? undefined
                  : catalogLoaded
                    ? 'No enabled deployable release channel is available.'
                    : catalogError
                      ? 'Releases could not be loaded. Press Refresh.'
                      : 'Loading releases…'
              }
              onClick={() => setUpdateOpen(true)}
            >
              <Icon name="power" /> Update firmware
            </button>
          </div>
        }
      />
      <FirmwareTabs
        section={section}
        onChange={onSection}
      />
      {section !== 'prepare' && <section className="firmware-channel-strip" aria-label="OTA channels">
        <article className={`pattern-${enabled === null ? 'notice' : enabled ? 'confirmed' : 'blocked'}`}>
          <Icon name="shield" />
          <span>
            <strong>National production OTA</strong>
            <small>
              {enabled === null
                ? pending(catalogError)
                : enabled
                  ? 'Available releases may target an exact zone'
                  : 'Disabled; production campaign creation is blocked'}
            </small>
          </span>
          <StatusBadge state={enabled === null ? pendingState : enabled ? 'ENABLED' : 'DISABLED'} />
        </article>
        <article className={`pattern-${hilEnabled === null ? 'notice' : hilEnabled ? 'confirmed' : 'blocked'}`}>
          <Icon name="terminal" />
          <span>
            <strong>Quarantined HIL OTA</strong>
            <small>
              {hilEnabled === null
                ? pending(catalogError)
                : hilEnabled
                  ? 'HIL-only bytes remain bound to one exact MAC'
                  : 'Disabled; HIL campaigns cannot start'}
            </small>
          </span>
          <StatusBadge state={hilEnabled === null ? pendingState : hilEnabled ? 'ENABLED' : 'DISABLED'} />
        </article>
      </section>}
      {section === 'overview' && (
        <div role="tabpanel" id="firmware-overview-panel">
          {(catalogError || campaignError) && (
            <div className="firmware-inline-error pattern-blocked" role="alert">
              <Icon name="alert" />
              <div>
                <strong>
                  {campaignError ? 'The latest firmware campaigns could not be loaded' : 'The latest firmware releases could not be loaded'}
                </strong>
                <p>{campaignError || catalogError}</p>
              </div>
              <button
                className="button secondary"
                aria-disabled={refreshing || undefined}
                onClick={() => {
                  if (refreshing) return
                  setCatalogError('')
                  setCampaignError('')
                  void refreshAll()
                }}
              >
                Retry
              </button>
            </div>
          )}
          <section className="metric-grid firmware-metrics">
            <Metric
              label="Production release"
              value={
                productionReleases.map((release) => `v${release.version}`).join(' · ') || (catalogLoaded ? 'None' : '—')
              }
              detail={
                productionReleases.length
                  ? `${productionReleases.length === 1 ? 'Published ' : ''}${perBrand(productionReleases, (row) => relativeTime(row.published_at), ' · ')}`
                  : catalogLoaded
                    ? 'No production release available'
                    : pending(catalogError)
              }
              icon="shield"
              tone={productionReleases.length ? 'positive' : catalogLoaded ? 'warning' : 'neutral'}
            />
            <Metric
              label="OTA-ready fleet"
              value={devicesLoaded ? `${otaReady}/${fleetDevices.length}` : '—'}
              detail={
                devicesLoaded && fleetDevices.length
                  ? `${devicesAndBackupsLabel(fleetCounts.devices, fleetCounts.backups)}${offlineNote}`
                  : 'Devices reporting OTA ready'
              }
              icon="server"
              tone={
                !devicesLoaded
                  ? 'neutral'
                  : otaReady === fleetDevices.length && fleetDevices.length
                    ? 'positive'
                    : 'warning'
              }
            />
            <Metric
              label="Active deployments"
              value={campaignsLoaded ? activeDeployments.toLocaleString() : '—'}
              detail={campaignsLoaded ? 'Waiting, running or paused' : pending(campaignError)}
              icon="refresh"
              tone={activeDeployments ? 'positive' : 'neutral'}
            />
            <Metric
              label="Needs attention"
              value={attentionKnown ? attentionItems.toLocaleString() : '—'}
              detail={!campaignsLoaded && campaignError ? 'Could not be loaded' : 'Paused, failed, rolled back, or blocked'}
              icon="alert"
              tone={!attentionKnown ? 'neutral' : attentionItems ? 'critical' : 'positive'}
            />
          </section>
          <section className="firmware-overview-grid">
            <article className="firmware-release-hero">
              <div>
                <p className="eyebrow">NATIONAL PRODUCTION CHANNEL</p>
                <h2>
                  {releaseNames(productionReleases) ||
                    (catalogLoaded ? 'No production release available' : pending(catalogError))}
                </h2>
                <p>
                  {productionReleases.length
                    ? <>Signed by <code>{[...new Set(productionReleases.map((row) => row.signing_key_id))].join(', ')}</code> · {[...new Set(productionReleases.map((row) => row.partition_layout))].join(', ')} · {perBrand(productionReleases, (row) => dateTime(row.published_at), ' · ')}</>
                    : catalogLoaded
                      ? 'Production rollout remains blocked until a protected workflow publishes and promotes signed bytes.'
                      : '\u00a0'}
                </p>
                <div className="page-actions">
                  <button
                    className="button primary"
                    onClick={() => onSection('prepare')}
                  >
                    <Icon name="plus" /> Prepare an ESP32
                  </button>
                  <button
                    className="button secondary"
                    onClick={() => onSection('releases')}
                  >
                    Review release inventory <Icon name="chevron" />
                  </button>
                </div>
              </div>
              <Icon name="shield" />
            </article>
            <article className="firmware-channel-card">
              <p className="eyebrow">HIL QUARANTINE</p>
              <h3>
                {releaseNames(hilReleases) || (catalogLoaded ? 'No active HIL candidate' : pending(catalogError))}
              </h3>
              <p>
                {hilReleases.length
                  ? `${perBrand(hilReleases, (row) => hilTargetText(row, devices), '. ', ': ')}. Restricted to HIL devices.`
                  : catalogLoaded
                    ? 'HIL publishing remains a protected external workflow.'
                    : '\u00a0'}
              </p>
              <StatusBadge state={hilReleases[0]?.state || (catalogLoaded ? 'NO CANDIDATE' : pendingState)} />
            </article>
            <article className="firmware-channel-card">
              <p className="eyebrow">FLEET READINESS</p>
              <h3>
                {devicesLoaded ? plural(otaReady, 'device') : '— devices'} can receive signed OTA
              </h3>
              <div className="firmware-readiness-bar">
                <i
                  style={{
                    width: `${fleetDevices.length ? Math.round((otaReady / fleetDevices.length) * 100) : 0}%`,
                  }}
                />
              </div>
              <p>
                {devicesLoaded
                  ? fleetDevices.filter((device) => device.ota_state === 'UPDATING')
                      .length
                  : '—'}{' '}
                updating ·{' '}
                {devicesLoaded ? otaBlocked : '—'}{' '}
                blocked ·{' '}
                <span>
                  {devicesLoaded
                    ? fleetDevices.filter(
                        (device) => device.ota_state === 'LEGACY_MANUAL_UPDATE',
                      ).length
                    : '—'}{' '}
                  manual-only
                </span>
              </p>
            </article>
            <section className="panel firmware-active-rollouts">
              <div className="panel-header">
                <div>
                  <h2>Active rollout posture</h2>
                  <p>
                    {shownCampaigns.length > 0 && openTotal > shownCampaigns.length
                      ? `Showing ${shownCampaigns.length} of ${openTotal.toLocaleString()} active and paused campaigns, newest first.`
                      : 'Most recent active and paused campaigns, ordered by server history.'}
                  </p>
                </div>
                <button
                  className="button secondary"
                  onClick={() => onSection('campaigns')}
                >
                  View all campaigns
                </button>
              </div>
              {shownCampaigns.map((campaign) => (
                <button
                  key={campaign.campaign_id}
                  onClick={() => setCampaignDrawer(campaign)}
                >
                  <span>
                    <strong>{campaign.zone_name || campaign.zone_id}</strong>
                    <small>
                      {firmwareName(campaign)} ·{' '}
                      {dateTime(campaign.updated_at)}
                    </small>
                  </span>
                  <span>
                    <strong>
                      {sumStates(campaign.counts, activeDeploymentStates)}
                    </strong>
                    <small>
                      {campaign.status === 'ACTIVE' && campaign.waiting
                        ? waitingLabel(campaign.waiting.code).toLowerCase()
                        : sumStates(campaign.counts, activeDeploymentStates) === 1
                          ? 'deployment in progress'
                          : 'deployments in progress'}
                    </small>
                  </span>
                  <StatusBadge state={campaign.status} />
                  <Icon name="chevron" />
                </button>
              ))}
              {campaignsLoaded && !campaignLoading && !activeCampaigns.length && (
                <div className="empty-state compact">
                  <Icon name="shield" />
                  <p>
                    {!openTotal
                      ? 'No active firmware rollout requires attention.'
                      : openFailed
                        ? 'Open campaigns could not be loaded. Press Refresh.'
                        : 'Loading open campaigns…'}
                  </p>
                </div>
              )}
            </section>
          </section>
        </div>
      )}
      {section === 'releases' && (
        <section
          className="panel firmware-inventory"
          role="tabpanel"
          id="firmware-releases-panel"
        >
          <div className="panel-header">
            <div>
              <h2>Signed release inventory</h2>
              <p>
                {olderListed
                  ? 'Production, HIL-only, and revoked releases with their signing evidence.'
                  : 'Releases devices run, live campaigns use, the newest production release, and newer HIL candidates. Older releases are hidden, not revoked.'}
              </p>
            </div>
            <div className="firmware-history-actions">
              {!olderListed && hiddenReleases > 0 && (
                <small>{plural(hiddenReleases, 'older release')} hidden</small>
              )}
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={showOlderReleases}
                  onChange={(event) => setShowOlderReleases(event.target.checked)}
                />{' '}
                Show older releases
              </label>
              <span className="badge">
                {matchingText(releaseFilteredTotal, releasesOfOtherFilter ? 0 : releaseRows.length, releaseLoading, releaseError)}
              </span>
            </div>
          </div>
          <div className="firmware-toolbar">
            <label className="search-field">
              <span className="sr-only">Search signed releases</span>
              <Icon name="search" />
              <input
                type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                value={releaseQuery}
                maxLength={120}
                onChange={(event) => setReleaseQuery(event.target.value)}
                placeholder="Search version, release ID, Git SHA, signing key, or hash"
              />
            </label>
            <label>
              <span className="sr-only">Channel</span>
              <select
                value={releaseState}
                onChange={(event) => setReleaseState(event.target.value)}
              >
                <option value="">All channels</option>
                <option value="AVAILABLE">Production</option>
                <option value="HIL_ONLY">HIL only</option>
                <option value="REVOKED">Revoked</option>
              </select>
            </label>
            {releaseFilterCount > 0 && (
              <button
                className="button secondary"
                onClick={() => {
                  setReleaseQuery('')
                  setReleaseState('')
                }}
              >
                Clear filters
              </button>
            )}
          </div>
          {(releaseError || catalogError) && (
            <div className="firmware-inline-error pattern-blocked" role="alert">
              <Icon name="alert" />
              <div>
                <strong>Latest release inventory could not be loaded</strong>
                <p>
                  {releaseError || catalogError}
                  {releaseRows.length
                    ? ' Existing results remain visible.'
                    : ''}
                </p>
              </div>
              <button
                className="button secondary"
                onClick={() => {
                  setCatalogError('')
                  // Cards added with "Load more" stay.
                  void Promise.all([loadCatalog(), loadReleases({ refresh: true })])
                }}
              >
                Retry
              </button>
            </div>
          )}
          {releaseLoading && !releaseRows.length && (
            <div className="firmware-skeleton">
              <i />
              <i />
              <i />
            </div>
          )}
          <div className={`firmware-release-list ${releaseLoading && releaseRows.length ? 'is-loading' : ''}`} aria-busy={releaseLoading}>
            {releaseRows.map((release) => (
              <article
                key={release.release_id}
                className={`firmware-release-card pattern-${statusPattern(release.state)}`}
              >
                <header>
                  <span>
                    <p className="eyebrow">
                      {release.state === 'AVAILABLE'
                        ? 'PRODUCTION RELEASE'
                        : release.state === 'HIL_ONLY'
                          ? 'EXACT-MAC HIL CANDIDATE'
                          : 'REVOKED RELEASE'}
                    </p>
                    <h3>{firmwareName(release)}</h3>
                    <small>{release.release_id}</small>
                  </span>
                  <span className="firmware-campaign-badges">
                    {typeof release.devices_running === 'number' && (
                      <span
                        className="badge"
                        title="Devices that report this firmware version, spare boards included"
                      >
                        {plural(release.devices_running, 'device')}
                      </span>
                    )}
                    <StatusBadge state={release.state} />
                  </span>
                </header>
                <div className="firmware-release-primary">
                  <span>
                    <small>Published</small>
                    <strong>{dateTime(release.published_at)}</strong>
                  </span>
                  <span>
                    <small>Signing key</small>
                    <strong title={release.signing_key_id}>{release.signing_key_id}</strong>
                  </span>
                  <span>
                    <small>Image size</small>
                    <strong title={`${release.image_size.toLocaleString()} bytes`}>{formatBytes(release.image_size)}</strong>
                  </span>
                  <span>
                    <small>Partition</small>
                    <strong>{release.partition_layout}</strong>
                  </span>
                </div>
                {release.state === 'HIL_ONLY' && (
                  <div className="firmware-release-quarantine">
                    <Icon name="shield" />
                    <span>
                      <strong>Quarantined target</strong>
                      <small>
                        {hilTargetText(release, devices)}
                      </small>
                    </span>
                  </div>
                )}
                <details>
                  <summary>Cryptographic identity and provenance</summary>
                  <dl>
                    <div>
                      <dt>Git commit</dt>
                      <dd>
                        <code>{release.git_sha}</code>
                        <button
                          aria-label={`Copy Git commit for Zone Lite ${release.version}`}
                          onClick={() =>
                            void copy('Git commit', release.git_sha)
                          }
                        >
                          <Icon name="copy" />
                        </button>
                      </dd>
                    </div>
                    <div>
                      <dt>Image SHA-256</dt>
                      <dd>
                        <code>{release.image_sha256}</code>
                        <button
                          aria-label={`Copy image hash for Zone Lite ${release.version}`}
                          onClick={() =>
                            void copy('Image SHA-256', release.image_sha256)
                          }
                        >
                          <Icon name="copy" />
                        </button>
                      </dd>
                    </div>
                    <div>
                      <dt>Application SHA-256</dt>
                      <dd>
                        <code>
                          {release.application_sha256 || 'Unavailable'}
                        </code>
                        {release.application_sha256 && (
                          <button
                            aria-label={`Copy application hash for Zone Lite ${release.version}`}
                            onClick={() =>
                              void copy(
                                'Application SHA-256',
                                release.application_sha256 || '',
                              )
                            }
                          >
                            <Icon name="copy" />
                          </button>
                        )}
                      </dd>
                    </div>
                    {release.revoked_at && (
                      <div>
                        <dt>Revoked</dt>
                        <dd>
                          {dateTime(release.revoked_at)} by{' '}
                          {release.revoked_by || 'an administrator'}
                        </dd>
                      </div>
                    )}
                  </dl>
                </details>
                {release.state !== 'REVOKED' && (
                  <footer>
                    <button
                      className="button destructive-outline"
                      aria-label={`Revoke release ${firmwareName(release)}`}
                      onClick={() => {
                        setRevokeRelease(release)
                        setRevokeError('')
                      }}
                    >
                      <Icon name="alert" /> Revoke release
                    </button>
                  </footer>
                )}
              </article>
            ))}
            {!releaseLoading && !releaseError && !releaseRows.length && (
              <div className="empty-state">
                <Icon name="terminal" />
                <h3>
                  {releaseFilterCount
                    ? 'No signed releases match these filters.'
                    : !showOlderReleases && hiddenReleases > 0
                      ? 'No current signed releases. Older releases are hidden.'
                      : 'No signed firmware releases are published.'}
                </h3>
                <p>
                  {!releaseFilterCount
                    ? 'Signing, key custody, binary upload, and promotion remain protected workflows outside ADD.'
                    : !olderListed && hiddenReleases > 0
                      ? 'Older releases are hidden. Tick Show older releases to search them too.'
                      : 'Clear the filters or search for something else.'}
                </p>
              </div>
            )}
          </div>
          {releaseCursor && (
            <div className="load-more">
              <button
                className="button secondary"
                disabled={releaseLoadingMore || releaseLoading || releasesOfOtherFilter}
                onClick={() =>
                  void loadReleases({
                    cursor: releaseCursor,
                    append: true,
                    quiet: true,
                  })
                }
              >
                {releaseLoadingMore
                  ? 'Loading more releases…'
                  : 'Load more releases'}
              </button>
              {!(releaseError && releasesOfOtherFilter) && <small>
                {releaseRows.length.toLocaleString()} of{' '}
                {releaseFilteredTotal.toLocaleString()} matching releases loaded
              </small>}
            </div>
          )}
        </section>
      )}
      {section === 'campaigns' && (
        <section
          className="panel firmware-campaigns"
          role="tabpanel"
          id="firmware-campaigns-panel"
        >
          <div className="panel-header">
            <div>
              <h2>Campaign operations</h2>
              <p>
                Sequential rollouts, newest first. Open a campaign for its
                per-device evidence.
              </p>
              <p>Clear firmware history also stops open updates.</p>
            </div>
            <div className="firmware-history-actions">
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={showArchived}
                  onChange={(event) => setShowArchived(event.target.checked)}
                />{' '}
                Show archived{!campaignsLoaded ? ' (—)' : campaignTotals.archived_campaigns ? ` (${campaignTotals.archived_campaigns.toLocaleString()})` : ''}
              </label>
              <button
                className="button secondary"
                disabled={anyActing}
                title="Hides every cancelled and completed campaign. Tick Show archived to see them again."
                onClick={(event) => { event.currentTarget.style.minWidth = `${event.currentTarget.offsetWidth}px`; void archiveAllClosed() }}
              >
                <Icon name="archive" /> {acting.all === 'archive' ? 'Archiving…' : 'Archive all cancelled'}
              </button>
              <button
                className="button destructive-outline"
                disabled={anyActing}
                title="Cancels every campaign that is not mid-install, then removes never-offered attempts and archives the rest. Evidence the OTA checks read is kept."
                onClick={(event) => { event.currentTarget.style.minWidth = `${event.currentTarget.offsetWidth}px`; void clearHistory() }}
              >
                <Icon name="trash" /> {acting.all === 'history' ? 'Clearing…' : 'Clear firmware history'}
              </button>
              <span className="badge">
                {matchingText(campaignFilteredTotal, campaignsOfOtherFilter ? 0 : campaignRows.length, campaignLoading, campaignError)}
              </span>
            </div>
          </div>
          {historyResult && (
            <div className="message pattern-confirmed firmware-history-result" role="status">
              <Icon name="check" />
              <div>
                <strong>Firmware history cleared</strong>
                <p>
                  {historyResult.completed} completed · {historyResult.cancelled} cancelled ·{' '}
                  {historyResult.deleted} removed · {historyResult.archived} archived
                  {historyResult.more ? ' · more remain, clear again' : ''}
                </p>
                {historyResult.kept_running.length > 0 && (
                  <p>
                    Still installing, kept running:{' '}
                    {historyResult.kept_running
                      .map((row) => {
                        const name = row.connector || row.connector_id || 'device'
                        return `${[zoneBeside(name, row.zone_id), name].filter(Boolean).join(' · ')} (${humanize(row.state).toLowerCase()})`
                      })
                      .join('; ')}
                  </p>
                )}
              </div>
              <button className="button text-button" onClick={() => setHistoryResult(null)}>
                Dismiss
              </button>
            </div>
          )}
          <div className="firmware-campaign-toolbar">
            <label className="search-field">
              <span className="sr-only">Search firmware campaigns</span>
              <Icon name="search" />
              <input
                type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                value={campaignQuery}
                maxLength={120}
                onChange={(event) => setCampaignQuery(event.target.value)}
                placeholder="Search campaign, zone, release, or operator"
              />
            </label>
            <label>
              <span className="sr-only">Status</span>
              <select
                value={campaignStatus}
                onChange={(event) => setCampaignStatus(event.target.value)}
              >
                <option value="">All statuses</option>
                <option value="ACTIVE">Active</option>
                <option value="PAUSED">Paused</option>
                <option value="COMPLETED">Completed</option>
                <option value="CANCELLED">Cancelled</option>
              </select>
            </label>
            <label>
              <span className="sr-only">Zone</span>
              <select
                value={campaignZone}
                onChange={(event) => setCampaignZone(event.target.value)}
              >
                <option value="">All zones</option>
                {zones.map((zone) => (
                  <option key={zone}>{zone}</option>
                ))}
              </select>
            </label>
            <label>
              <span className="sr-only">Release</span>
              <select
                value={campaignRelease}
                onChange={(event) => setCampaignRelease(event.target.value)}
              >
                <option value="">All releases</option>
                {catalogReleases.map((release) => (
                  <option key={release.release_id} value={release.release_id}>
                    {firmwareName(release)}
                  </option>
                ))}
              </select>
            </label>
            {campaignFilterCount > 0 && (
              <button
                className="button secondary"
                onClick={() => {
                  setCampaignQuery('')
                  setCampaignStatus('')
                  setCampaignZone('')
                  setCampaignRelease('')
                }}
              >
                Clear filters
              </button>
            )}
          </div>
          {campaignError && (
            <div className="firmware-inline-error pattern-blocked" role="alert">
              <Icon name="alert" />
              <div>
                <strong>Latest campaign history could not be loaded</strong>
                <p>
                  {campaignError}
                  {campaignRows.length
                    ? ' Existing results remain visible.'
                    : ''}
                </p>
              </div>
              <button
                className="button secondary"
                onClick={() => void loadCampaigns({ refresh: true })}
              >
                Retry
              </button>
            </div>
          )}
          {campaignLoading && !campaignRows.length && (
            <div className="firmware-skeleton">
              <i />
              <i />
              <i />
            </div>
          )}
          <div className={`firmware-campaign-list ${campaignLoading && campaignRows.length ? 'is-loading' : ''}`} aria-busy={campaignLoading}>
            {campaignRows.map((campaign) => {
              const inProgress = sumStates(
                campaign.counts,
                activeDeploymentStates,
              )
              const succeeded =
                campaign.counts.SUCCEEDED || campaign.counts.succeeded || 0
              // The first try of a retried device stays failed; a completed campaign needs nobody.
              const attention =
                campaign.status === 'COMPLETED' ? 0 : sumStates(campaign.counts, attentionDeploymentStates)
              const progress = campaign.eligible
                ? Math.min(
                    100,
                    Math.round((succeeded / campaign.eligible) * 100),
                  )
                : 0
              const waiting = campaign.status === 'ACTIVE' && campaign.waiting
              // One device per zone updates at a time: its step, else the waiting one's.
              // The yellow box below already says why a device waits.
              const step = waiting
                ? undefined
                : activeDeploymentStates.filter((state) => sumStates(campaign.counts, [state])).at(-1)
              const busy = acting[campaign.campaign_id] || acting.all
              return (
                <article
                  key={campaign.campaign_id}
                  className={`firmware-campaign-card pattern-${statusPattern(campaign.status)}`}
                >
                  <header>
                    <span>
                      <p className="eyebrow">
                        {campaign.zone_name || campaign.zone_id}
                      </p>
                      <h3>{firmwareName(campaign)}</h3>
                      <small>{campaign.campaign_id}</small>
                    </span>
                    <span className="firmware-campaign-badges">
                      <StatusBadge state={campaign.status} />
                      {campaign.archived_at && <StatusBadge state="ARCHIVED" />}
                    </span>
                  </header>
                  <div className="firmware-campaign-progress">
                    <div>
                      <strong>{progress}% complete{step ? ` · ${humanize(step)}` : ''}</strong>
                      <span>
                        {succeeded} succeeded · {inProgress} active ·{' '}
                        {attention} attention
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label={`Campaign progress for ${campaign.zone_name || campaign.zone_id}`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={progress}
                    >
                      <i style={{ width: `${progress}%` }} />
                    </div>
                  </div>
                  <dl>
                    <div>
                      <dt>Eligible scope</dt>
                      <dd>{campaign.eligible}</dd>
                    </div>
                    <div>
                      <dt>Safely excluded</dt>
                      <dd>{campaign.legacy_skipped}</dd>
                    </div>
                    <div>
                      <dt>Operator</dt>
                      <dd>{campaign.actor}</dd>
                    </div>
                    <div>
                      <dt>Last update</dt>
                      <dd>{relativeTime(campaign.updated_at)}</dd>
                    </div>
                  </dl>
                  {waiting && (
                    <div className="firmware-campaign-waiting">
                      <Icon name="clock" />
                      <span>
                        <strong>{waitingLabel(waiting.code)}</strong>
                        {[waiting.display_name || waiting.connector_id, waiting.message]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>
                  )}
                  {campaign.pause_reason && liveCampaignStates.includes(campaign.status) && (
                    <div className={pausedByHand(campaign) ? 'firmware-campaign-waiting' : 'firmware-campaign-alert'}>
                      <Icon name={pausedByHand(campaign) ? 'pause' : 'alert'} />
                      <span>
                        <strong>Rollout paused</strong>
                        {pauseText(campaign, devices)}
                        {campaign.status === 'PAUSED' && nothingLeft(campaign) && <span>{NOTHING_LEFT}</span>}
                      </span>
                    </div>
                  )}
                  <footer>
                    <button
                      className="button secondary"
                      aria-label={`Inspect deployments for ${campaign.zone_name || campaign.zone_id}`}
                      onClick={() => setCampaignDrawer(campaign)}
                    >
                      <Icon name="search" /> Inspect deployments
                    </button>
                    {campaign.status === 'ACTIVE' && (
                      <button
                        className="button secondary"
                        disabled={Boolean(busy)}
                        aria-label={`${busy === 'pause' ? 'Pausing' : 'Pause'} campaign for ${campaign.zone_name || campaign.zone_id}`}
                        onClick={() => void controlCampaign(campaign, 'pause')}
                      >
                        <Icon name="pause" /> {busy === 'pause' ? 'Pausing…' : 'Pause'}
                      </button>
                    )}
                    {campaign.status === 'PAUSED' && (
                      <button
                        className="button primary"
                        disabled={Boolean(busy) || campaign.release_state === 'REVOKED' || nothingLeft(campaign)}
                        title={
                          campaign.release_state === 'REVOKED'
                            ? 'A revoked release cannot resume.'
                            : nothingLeft(campaign)
                              ? NOTHING_LEFT
                              : undefined
                        }
                        aria-label={`${busy === 'resume' ? 'Resuming' : 'Resume'} campaign for ${campaign.zone_name || campaign.zone_id}`}
                        onClick={() => void controlCampaign(campaign, 'resume')}
                      >
                        <Icon name="refresh" /> {busy === 'resume' ? 'Resuming…' : 'Resume'}
                      </button>
                    )}
                    {liveCampaignStates.includes(campaign.status) && (
                      <button
                        className="button destructive-outline"
                        disabled={Boolean(busy)}
                        aria-label={`${busy === 'cancel' ? 'Cancelling' : 'Cancel'} campaign for ${campaign.zone_name || campaign.zone_id}`}
                        onClick={() => void controlCampaign(campaign, 'cancel')}
                      >
                        <Icon name="x" /> {busy === 'cancel' ? 'Cancelling…' : 'Cancel'}
                      </button>
                    )}
                    {closedCampaignStates.includes(campaign.status) && !campaign.archived_at && (
                      <button
                        className="button secondary"
                        disabled={Boolean(busy)}
                        aria-label={`${busy === 'archive' ? 'Archiving' : 'Archive'} campaign for ${campaign.zone_name || campaign.zone_id}`}
                        onClick={() => void archiveCampaign(campaign)}
                      >
                        <Icon name="archive" /> {busy === 'archive' ? 'Archiving…' : 'Archive'}
                      </button>
                    )}
                  </footer>
                </article>
              )
            })}
            {!campaignLoading && !campaignError && !campaignRows.length && (
              <div className="empty-state">
                <Icon name="shield" />
                <h3>
                  {campaignFilterCount
                    ? 'No campaigns match these filters.'
                    : !showArchived && campaignTotals.archived_campaigns
                      ? 'All campaigns are archived. Tick Show archived to see them.'
                      : 'No firmware campaigns have been started.'}
                </h3>
                <p>
                  {campaignFilterCount
                    ? 'Clear the filters or search for something else.'
                    : 'Use Update firmware to start one-click campaigns from an enabled signed release.'}
                </p>
              </div>
            )}
          </div>
          {campaignCursor && (
            <div className="load-more">
              <button
                className="button secondary"
                disabled={campaignLoadingMore || campaignLoading || campaignsOfOtherFilter}
                onClick={() =>
                  void loadCampaigns({
                    cursor: campaignCursor,
                    append: true,
                    quiet: true,
                  })
                }
              >
                {campaignLoadingMore
                  ? 'Loading older campaigns…'
                  : 'Load older campaigns'}
              </button>
              {!(campaignError && campaignsOfOtherFilter) && <small>
                {campaignRows.length.toLocaleString()} of{' '}
                {campaignFilteredTotal.toLocaleString()} matching campaigns
                loaded
              </small>}
            </div>
          )}
        </section>
      )}
      {updateOpen && (
        <UpdateFirmwareDialog
          releases={catalogReleases}
          devices={devices}
          campaigns={activeCampaigns}
          enabled={enabled === true}
          hilEnabled={hilEnabled === true}
          showOlder={showOlderReleases}
          onClose={() => setUpdateOpen(false)}
          onDone={async () => {
            await Promise.all([loadCatalog(), loadCampaignsRef.current({ quiet: true, refresh: true })])
          }}
          toast={toast}
        />
      )}
      {campaignDrawer && (
        <CampaignDetailDrawer
          seed={campaignDrawer}
          revision={revision}
          onClose={() => setCampaignDrawer(null)}
          onControl={controlCampaign}
          onArchive={archiveCampaign}
          acting={acting[campaignDrawer.campaign_id] || acting.all}
          toast={toast}
        />
      )}
      {revokeRelease && (
        <Dialog
          titleId="revoke-firmware-title"
          title={`Revoke ${firmwareName(revokeRelease)}`}
          description="Revocation blocks new offers and pauses active campaigns for these exact signed bytes."
          onClose={closeRevoke}
        >
          <form
            className="dialog-body"
            onSubmit={(event) => {
              event.preventDefault()
              void revoke()
            }}
          >
            <div className="destructive-copy pattern-blocked">
              <Icon name="alert" />
              <div>
                <h3>This release will no longer be deployable. This cannot be undone.</h3>
                <p>
                  Devices already applying signed bytes continue according to
                  their durable safety state and require explicit review.
                </p>
              </div>
            </div>
            <label>
              Audited revocation reason
              <textarea
                value={revokeReason}
                onChange={(event) => setRevokeReason(event.target.value)}
                maxLength={200}
                rows={3}
              />
            </label>
            <label>
              Administrator password
              <input
                type="password"
                autoComplete="current-password"
                value={revokePassword}
                onChange={(event) => setRevokePassword(event.target.value)}
              />
            </label>
            {revokeError && (
              <div className="message pattern-blocked" role="alert">
                <Icon name="alert" />
                {revokeError}
              </div>
            )}
            <div className="dialog-actions">
              {!revokeBusy && <StillNeeded list={[reasonGap(revokeReason), !revokePassword && 'Type the administrator password.']} />}
              <button
                className="button secondary"
                type="button"
                disabled={revokeBusy}
                onClick={closeRevoke}
              >
                Keep release available
              </button>
              <button
                className="button destructive"
                type="submit"
                disabled={
                  revokeBusy ||
                  revokeReason.trim().length < 10 ||
                  !revokePassword
                }
              >
                {revokeBusy ? 'Revoking…' : 'Revoke signed release'}
              </button>
            </div>
          </form>
        </Dialog>
      )}
    </div>
  )
}
