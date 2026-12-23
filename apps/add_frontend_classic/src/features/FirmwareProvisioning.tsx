import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react'
import { useBlocker } from 'react-router-dom'
import { z } from 'zod'
import './Firmware.css'
import './FirmwareProvisioning.css'
import { api, ApiError } from '../api'
import {
  Dialog,
  PageHeader,
  StatusBadge,
  dateTime,
  idempotency,
  relativeTime,
  type useToast,
} from '../App'
import { Icon } from '../Icon'
import type { FirmwareSection } from '../types'
import { withBase } from '../classic'
import { useDevices } from '../deviceData'
import { FirmwareTabs } from './FirmwareTabs'

type Toast = ReturnType<typeof useToast>

// Its own chunk: the Prepare page's bundle budget has no room for the card.
const InstallerAppDownload = lazy(() => import('./InstallerAppDownload'))

const bundleSchema = z.object({
  firmware_family: z.enum(['zkt', 'hikvision']).default('zkt'),
  bundle_id: z.string(),
  hardware_profile: z.string(),
  version: z.string(),
  git_sha: z.string(),
  partition_layout: z.string(),
  manifest_sha256: z.string(),
  signing_key_ids: z.array(z.string()),
  images: z.array(
    z.object({
      name: z.string().nullish(),
      offset: z.number().nullish(),
      size: z.number().nullish(),
      sha256: z.string().nullish(),
    }),
  ),
  state: z.string(),
  published_at: z.string(),
})
const capabilitiesSchema = z.object({
  enabled: z.boolean(),
  supported_platforms: z.array(z.string()),
  hardware_profile: z.string(),
  companion_min_version: z.string(),
  latest_bundle: bundleSchema.nullable(),
  can_start: z.boolean(),
})
const companionSchema = z.object({
  companion_id: z.string(),
  platform: z.string(),
  application_version: z.string(),
  paired: z.boolean(),
  revoked: z.boolean(),
  online: z.boolean(),
  update_required: z.boolean(),
  paired_operator: z.string().nullable(),
  paired_at: z.string().nullable(),
  last_contact_at: z.string().nullable(),
})
const companionReleaseSchema = z.object({
  platform: z.string(),
  version: z.string(),
  filename: z.string(),
  sha256: z.string(),
  size: z.number(),
  git_sha: z.string(),
  download_url: z.string(),
  os_signed: z.boolean(),
})
const eventSchema = z.object({
  sequence: z.number(),
  state: z.string(),
  progress: z.number(),
  source: z.string(),
  details: z.record(z.string(), z.unknown()),
  created_at: z.string(),
})
const sessionSchema = z.object({
  session_id: z.string(),
  operator: z.string(),
  companion_id: z.string().nullable(),
  hardware_mac: z.string().nullable(),
  hardware_classification: z.string().nullable(),
  hardware_evidence: z.record(z.string(), z.unknown()),
  mode: z.string().nullable(),
  bundle: bundleSchema.nullable(),
  zone_id: z.string().nullable(),
  zone_name: z.string().nullable(),
  device_id: z.string().nullable(),
  preferred_ip: z.string().nullable(),
  zkt_port: z.number().nullable(),
  state: z.string(),
  progress: z.number(),
  cancellable: z.boolean(),
  result: z.record(z.string(), z.unknown()),
  expires_at: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  events: z.array(eventSchema).optional(),
  terminal: z
    .object({
      observed_serial: z.string().nullable(),
      model: z.string().nullable(),
      ip_address: z.string().nullable(),
      binding_state: z.string(),
      certification_state: z.string(),
      writes_disabled_reason: z.string().nullable(),
    })
    .nullable()
    .optional(),
})
type ProvisioningSession = z.infer<typeof sessionSchema>

const sessionListSchema = z.object({
  rows: z.array(sessionSchema),
  next_cursor: z.number().nullable().optional(),
  filtered_total: z.number().optional(),
})

const utf8 = (value: string) => new TextEncoder().encode(value).length
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export const provisioningConfigurationSchema = z.object({
  wifi_ssid: z
    .string()
    .refine(
      (value) => utf8(value) >= 1 && utf8(value) <= 32,
      'Use 1–32 UTF-8 bytes.',
    ),
  wifi_password: z
    .string()
    .refine(
      (value) =>
        /^[0-9a-fA-F]{64}$/.test(value) ||
        (utf8(value) >= 8 && utf8(value) <= 63),
      'Use 8–63 UTF-8 bytes or a 64-digit hex PSK.',
    ),
  communication_key: z
    .string()
    .refine((value) => /^\d+$/.test(value), 'Enter an unsigned whole number.')
    .refine(
      (value) => /^\d+$/.test(value) && BigInt(value) <= 4_294_967_295n,
      'Maximum is 4294967295.',
    ),
  zkt_port: z
    .string()
    .regex(/^\d+$/, 'Enter a TCP port.')
    .refine(
      (value) => Number(value) >= 1 && Number(value) <= 65535,
      'Use a port from 1 to 65535.',
    ),
  preferred_ip: z.string().refine((value) => {
    if (value === '0.0.0.0') return true
    const parts = value.split('.').map(Number)
    if (
      parts.length !== 4 ||
      parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
    )
      return false
    return (
      parts[0] === 10 ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168)
    )
  }, 'Use 0.0.0.0 or an RFC1918 private IPv4 address.'),
  device_id: z
    .string()
    .refine(
      (value) =>
        value.length >= 1 && value.length <= 31 && identifier.test(value),
      'Use 1–31 letters, digits, dots, dashes or underscores.',
    ),
  zone_id: z
    .string()
    .refine(
      (value) =>
        value.length >= 1 && value.length <= 64 && identifier.test(value),
      'Use 1–64 letters, digits, dots, dashes or underscores.',
    ),
  zone_name: z
    .string()
    .refine(
      (value) =>
        value === value.trim() &&
        utf8(value) >= 1 &&
        utf8(value) <= 120 &&
        !/[\u0000-\u001f\u007f]/.test(value),
      'Use 1–120 UTF-8 bytes with no leading, trailing or control characters.',
    ),
})
export const hikvisionConfigurationSchema = provisioningConfigurationSchema.extend({
  communication_key: z.string(),
  hik_host: provisioningConfigurationSchema.shape.preferred_ip.refine(value => value !== '0.0.0.0', 'Enter the terminal address.'),
  hik_port: provisioningConfigurationSchema.shape.zkt_port,
  hik_transport: z.enum(['https', 'http_digest']),
  hik_username: z.string().min(1).max(63),
  hik_password: z.string().min(1).max(127),
  hik_expected_serial: z.string().min(1).max(119),
  hik_profile: z.string().min(1).max(79),
  hik_source_epoch: z.string().min(1).max(64),
  hik_ca_pem: z.string().max(4095),
})
const initialHikvision = {
  hik_host: '', hik_port: '443', hik_transport: 'https' as 'https' | 'http_digest',
  hik_username: '', hik_password: '', hik_expected_serial: '',
  hik_profile: '', hik_source_epoch: '', hik_ca_pem: '',
}
type Configuration = z.infer<typeof provisioningConfigurationSchema>

const terminalStates = new Set([
  'VERIFIED_ONLINE',
  'SITE_VALIDATION_PENDING',
  'RECOVERY_REQUIRED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
])
const writingStates = new Set([
  'EFUSE_BURNING',
  'EFUSE_VERIFIED',
  'FLASHING',
  'READBACK_VERIFYING',
])
const steps = [
  'Environment',
  'Connect',
  'Configure',
  'Authorize',
  'Flash & verify',
  'Complete',
] as const
const elapsed = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
const humanizeProvisioningState = (state: string) =>
  state
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/^./, (letter) => letter.toUpperCase())
const relativeProvisioningTime = relativeTime
// An answer in an unexpected form, for example while ADD is being updated, must not print program text.
const failure = (error: unknown, fallback: string) =>
  error instanceof z.ZodError
    ? 'ADD sent an answer this page does not understand. Reload the page. If it happens again, tell IT.'
    : error instanceof Error
      ? error.message
      : fallback
// The card of a failed first load says what ADD answered; a line that is down gives no answer.
const loadProblem = (error: unknown) =>
  error instanceof ApiError || error instanceof z.ZodError
    ? (failure(error, '').trim() || 'ADD could not answer this.').replace(/([^.!?])$/, '$1.')
    : 'ADD did not answer.'

export function provisioningActiveStep(state?: string) {
  if (!state || state === 'WAITING_FOR_COMPANION') return 0
  if (['WAITING_FOR_DEVICE', 'INSPECTING'].includes(state)) return 1
  if (['CONFIGURING', 'PREFLIGHT_READY'].includes(state)) return 2
  if (state === 'AWAITING_AUTHORIZATION') return 3
  if (terminalStates.has(state)) return 5
  return 4
}

function platformChoice() {
  const ua = navigator.userAgent
  if (/Windows/i.test(ua)) return 'windows-x64'
  if (/Macintosh/i.test(ua) && !/iPhone|iPad/i.test(ua)) return 'macos-arm64'
  return null
}

export default function FirmwareProvisioning({
  revision,
  toast,
  username,
  onSection,
}: {
  revision: number
  toast: Toast
  username: string
  onSection: (section: FirmwareSection) => void
}) {
  const [capabilities, setCapabilities] = useState<z.infer<
    typeof capabilitiesSchema
  > | null>(null)
  const [companions, setCompanions] = useState<
    z.infer<typeof companionSchema>[]
  >([])
  const [companionRelease, setCompanionRelease] = useState<z.infer<
    typeof companionReleaseSchema
  > | null>(null)
  const [sessions, setSessions] = useState<ProvisioningSession[]>([])
  const [sessionCursor, setSessionCursor] = useState<number | null>(null)
  const [sessionTotal, setSessionTotal] = useState(0)
  const [historyLoading, setHistoryLoading] = useState(false)
  // The list ADD already holds; asking for it again held up the whole page.
  const devices = useDevices()
  const zoneSuggestions = useMemo(
    () => Array.from(new Map(devices.map((item) => [item.zone_id, item])).values()),
    [devices],
  )
  const [current, setCurrent] = useState<ProvisioningSession | null>(null)
  const [newSessionRequested, setNewSessionRequested] = useState(false)
  const [loading, setLoading] = useState(true)
  // Why the last load failed, in one sentence; empty when it worked.
  const [loadFailed, setLoadFailed] = useState('')
  const [releaseCheck, setReleaseCheck] = useState<'checking' | 'none' | 'failed'>('checking')
  // The button that was pressed last, until ADD has answered.
  const [action, setAction] = useState('')
  const busy = action !== ''
  const [refreshing, setRefreshing] = useState(false)
  const [liveRefreshFailed, setLiveRefreshFailed] = useState(false)
  const [clock, setClock] = useState(() => Date.now())
  const [pairingCode, setPairingCode] = useState('')
  const [pairingPassword, setPairingPassword] = useState('')
  // The answer to the last 'Pair companion' press; it stays under the boxes.
  const [pairingResult, setPairingResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [selectedCompanionId, setSelectedCompanionId] = useState('')
  const [companionQuery, setCompanionQuery] = useState('')
  const [revokeCompanionId, setRevokeCompanionId] = useState<string | null>(
    null,
  )
  const [revokeCompanionPassword, setRevokeCompanionPassword] = useState('')
  const [adminPassword, setAdminPassword] = useState('')
  const [terminalPassword, setTerminalPassword] = useState('')
  const [typedMac, setTypedMac] = useState('')
  const [labelAcknowledged, setLabelAcknowledged] = useState(false)
  const [firmwareFamily, setFirmwareFamily] = useState<'zkt' | 'hikvision'>('zkt')
  // The bundle and can_start depend on the terminal vendor. This records which
  // vendor the capabilities on screen belong to, so a vendor change shows
  // "Checking bundle…" until that vendor's answer arrives.
  const [capabilitiesFamily, setCapabilitiesFamily] = useState<'zkt' | 'hikvision' | null>(null)
  // The vendor whose capabilities request last failed; cleared on success.
  const [capabilitiesFailedFamily, setCapabilitiesFailedFamily] = useState<'zkt' | 'hikvision' | null>(null)
  const [capabilitiesRetry, setCapabilitiesRetry] = useState(0)
  const familyRef = useRef(firmwareFamily)
  familyRef.current = firmwareFamily
  const [hikvision, setHikvision] = useState(initialHikvision)
  const family = current?.bundle?.firmware_family ?? firmwareFamily
  const [showWifi, setShowWifi] = useState(false)
  const [showCommKey, setShowCommKey] = useState(false)
  const [ipMode, setIpMode] = useState<'automatic' | 'fixed'>('automatic')
  const [draft, setDraft] = useState<Configuration>({
    wifi_ssid: '',
    wifi_password: '',
    communication_key: '',
    zkt_port: '4370',
    preferred_ip: '0.0.0.0',
    device_id: '',
    zone_id: '',
    zone_name: '',
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [appRefresh, setAppRefresh] = useState(0)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const [receiptOpened, setReceiptOpened] = useState(0)
  const platform = useMemo(platformChoice, [])
  const physicalUnsupported =
    platform === null || /Mobi|iPhone|iPad|Android/i.test(navigator.userAgent)
  // An iPad presents itself as a Mac; only a Mac has no touch screen.
  const onTablet = platform === 'macos-arm64' && (navigator.maxTouchPoints || 0) > 1
  const navigationBlocker = useBlocker(
    Boolean(current && writingStates.has(current.state)),
  )

  const load = useCallback(async (background = false) => {
    setLoadFailed('')
    try {
      const [rawCapabilities, rawCompanions, rawSessions] =
        await Promise.all([
          api<unknown>(`/api/v1/provisioning/capabilities?firmware_family=${firmwareFamily}`),
          api<unknown>('/api/v1/provisioning/companions'),
          api<unknown>('/api/v1/provisioning/sessions?mine_only=true&limit=25'),
        ])
      const nextCapabilities = capabilitiesSchema.parse(rawCapabilities)
      const nextCompanions = z
        .object({ rows: z.array(companionSchema) })
        .parse(rawCompanions).rows
      const sessionResponse = sessionListSchema.parse(rawSessions)
      const nextSessions = sessionResponse.rows
      // The first good answer opens the page, also after a failed one: a running
      // set-up that is read below belongs to the opening and must not move it.
      if (capabilities === null) setLoading(true)
      // A vendor change while this was loading has its own request.
      if (familyRef.current === firmwareFamily) {
        setCapabilities(nextCapabilities)
        setCapabilitiesFamily(firmwareFamily)
        setCapabilitiesFailedFamily(null)
      }
      setLiveRefreshFailed(false)
      setCompanions(nextCompanions)
      setSessions(nextSessions)
      setSessionCursor(sessionResponse.next_cursor ?? null)
      setSessionTotal(sessionResponse.filtered_total ?? nextSessions.length)
      if (platform && nextCapabilities.enabled) {
        try {
          setCompanionRelease(
            companionReleaseSchema.parse(
              await api<unknown>(
                `/api/v1/provisioning/companion-releases/latest?platform=${platform}`,
              ),
            ),
          )
        } catch (error) {
          // A package already on show stays unless ADD says there is none.
          const missing = error instanceof ApiError && error.status === 404
          if (missing) setCompanionRelease(null)
          setReleaseCheck(missing ? 'none' : 'failed')
        }
      }
      const active = nextSessions.find(
        (row) => row.operator === username && !terminalStates.has(row.state),
      )
      if (active && !newSessionRequested) {
        try {
          const detail = sessionSchema.parse(
            await api<unknown>(
              `/api/v1/provisioning/sessions/${active.session_id}`,
            ),
          )
          setCurrent(detail)
          if (detail.companion_id) setSelectedCompanionId(detail.companion_id)
        } catch (error) {
          // The list already says that this set-up runs: never look as if nothing
          // were running. The reading every 5 seconds brings the rest.
          setCurrent((shown) => shown?.session_id === active.session_id ? shown : active)
          setLiveRefreshFailed(true)
          throw error
        }
      }
    } catch (error) {
      setLoadFailed(loadProblem(error))
      // A reload that ADD started by itself uses the yellow note on this page.
      if (background) setLiveRefreshFailed(true)
      else toast.error(failure(error, 'Provisioning status could not be loaded.'))
    } finally {
      setLoading(false)
    }
  }, [capabilities, current, newSessionRequested, platform, toast, username, firmwareFamily])

  const refreshCurrent = useCallback(async () => {
    if (!current) return
    try {
      const [rawCompanions, rawSession] = await Promise.all([
        api<unknown>('/api/v1/provisioning/companions'),
        api<unknown>(`/api/v1/provisioning/sessions/${current.session_id}`),
      ])
      setCompanions(
        z.object({ rows: z.array(companionSchema) }).parse(rawCompanions).rows,
      )
      setCurrent(sessionSchema.parse(rawSession))
      setLiveRefreshFailed(false)
    } catch {
      setLiveRefreshFailed(true)
    }
  }, [current?.session_id]) // eslint-disable-line react-hooks/exhaustive-deps

  const loadedRevision = useRef(revision)
  useEffect(() => {
    const background = loadedRevision.current !== revision
    loadedRevision.current = revision
    void load(background)
  }, [revision]) // eslint-disable-line react-hooks/exhaustive-deps
  // Choosing another terminal vendor re-reads that vendor's capabilities.
  // A failed request never leaves the previous vendor's bundle on show as
  // current: the card says the check failed and Connect stays disabled.
  const loadedFamily = useRef(`${firmwareFamily}:0`)
  useEffect(() => {
    const key = `${firmwareFamily}:${capabilitiesRetry}`
    if (loadedFamily.current === key) return
    loadedFamily.current = key
    let cancelled = false
    setCapabilitiesFamily(null)
    setCapabilitiesFailedFamily(null)
    api<unknown>(`/api/v1/provisioning/capabilities?firmware_family=${firmwareFamily}`)
      .then((raw) => {
        if (cancelled) return
        setCapabilities(capabilitiesSchema.parse(raw))
        setCapabilitiesFamily(firmwareFamily)
      })
      .catch(() => {
        if (cancelled) return
        setCapabilitiesFailedFamily(firmwareFamily)
      })
    return () => { cancelled = true }
  }, [firmwareFamily, capabilitiesRetry]) // eslint-disable-line react-hooks/exhaustive-deps
  const vendorName = firmwareFamily === 'hikvision' ? 'Hikvision' : 'ZKT'
  const bundleCurrent = capabilitiesFamily === firmwareFamily
  // Nothing is known yet: the page says "Checking", never "switched off".
  const unknown = capabilities === null
  const firstLoadFailed = unknown && loadFailed !== ''
  const bundleCheckFailed =
    !bundleCurrent && (firstLoadFailed || capabilitiesFailedFamily === firmwareFamily)
  const checkingBundle = !bundleCurrent && !bundleCheckFailed
  useEffect(() => {
    if (!current || terminalStates.has(current.state)) return
    // SSE drives normal updates. This narrow fallback polls only live companion
    // and session state, avoiding repeated firmware-catalog hashing and fleet reads.
    const timer = window.setInterval(() => void refreshCurrent(), 5_000)
    return () => window.clearInterval(timer)
  }, [current?.session_id, current?.state, refreshCurrent])
  // Opening the page never moves it. Only a new step or an opened old set-up does.
  const stepKey = `${provisioningActiveStep(current?.state)}:${receiptOpened}`
  const shownStep = useRef<string | null>(null)
  const triedAgain = useRef(false)
  useEffect(() => {
    if (loading || unknown) return
    if (shownStep.current !== null && shownStep.current !== stepKey) headingRef.current?.focus()
    // After “Try again” the keyboard stood on the card that is gone now.
    else if (triedAgain.current && document.activeElement === document.body) headingRef.current?.focus({ preventScroll: true })
    triedAgain.current = false
    shownStep.current = stepKey
  }, [loading, unknown, stepKey])
  useEffect(() => {
    const critical = Boolean(current && writingStates.has(current.state))
    if (!critical) return
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', protect)
    return () => window.removeEventListener('beforeunload', protect)
  }, [current?.state])
  useEffect(() => {
    if (!current || provisioningActiveStep(current.state) !== 4) return
    setClock(Date.now())
    const timer = window.setInterval(() => setClock(Date.now()), 1_000)
    return () => window.clearInterval(timer)
  }, [current?.session_id, current?.state])
  useEffect(
    () => () => {
      setDraft((value) => ({
        ...value,
        wifi_password: '',
        communication_key: '',
      }))
      setHikvision(value => ({ ...value, hik_password: '' }))
      setAdminPassword('')
      setPairingPassword('')
      setTerminalPassword('')
    },
    [],
  )

  const readyCompanions = companions.filter(
    (item) =>
      item.paired &&
      item.online &&
      !item.revoked &&
      !item.update_required &&
      item.paired_operator === username,
  )
  const shownCompanions = companions.filter((item) =>
    `${item.platform} ${item.application_version} ${item.companion_id} ${item.paired_operator || ''}`
      .toLowerCase()
      .includes(companionQuery.trim().toLowerCase()),
  )
  const online =
    readyCompanions.find((item) => item.companion_id === selectedCompanionId) ||
    null
  useEffect(() => {
    if (current?.companion_id) {
      setSelectedCompanionId(current.companion_id)
      return
    }
    if (!selectedCompanionId && readyCompanions.length === 1)
      setSelectedCompanionId(readyCompanions[0].companion_id)
  }, [current?.companion_id, readyCompanions, selectedCompanionId])
  // Once a companion is ready the old answer must not come back later.
  const companionReady = readyCompanions.length > 0
  useEffect(() => {
    if (companionReady) setPairingResult(null)
  }, [companionReady, pairingResult])
  const tryAgain = () => {
    // The button goes away while ADD answers: keep the keyboard on the card, without moving the page.
    headingRef.current?.focus({ preventScroll: true })
    triedAgain.current = true
    setLoading(true)
    void load()
  }
  // One refresh at a time. The button stays in reach of the keyboard meanwhile.
  const refreshAll = () => {
    if (refreshing) return
    setAppRefresh((value) => value + 1)
    setRefreshing(true)
    void load().finally(() => setRefreshing(false))
  }
  const start = async () => {
    if (!online) return
    setAction('start')
    try {
      const result = sessionSchema.parse(
        await api<unknown>('/api/v1/provisioning/sessions', {
          method: 'POST',
          body: JSON.stringify({
            companion_id: online.companion_id,
            firmware_family: firmwareFamily,
            idempotency_key: idempotency('provisioning-session'),
          }),
        }),
      )
      setNewSessionRequested(false)
      setCurrent(result)
      toast.notice('Companion is inspecting the connected ESP32-S3.')
    } catch (error) {
      toast.error(failure(error, 'Session could not start.'))
    } finally {
      setAction('')
    }
  }

  const pair = async (event: FormEvent) => {
    event.preventDefault()
    setAction('pair')
    setPairingResult(null)
    try {
      await api('/api/v1/provisioning/pairings/approve', {
        method: 'POST',
        body: JSON.stringify({ code: pairingCode, password: pairingPassword }),
      })
      setPairingCode('')
      setPairingPassword('')
      setPairingResult({
        ok: true,
        text: 'Companion paired. It connects by itself in a few seconds. If it does not, open the companion program on this computer.',
      })
      toast.notice('Companion paired. It will connect automatically.')
      await load()
    } catch (error) {
      setPairingPassword('')
      const message = error instanceof Error ? error.message : 'Pairing failed.'
      setPairingResult({ ok: false, text: message })
      toast.error(message)
    } finally {
      setAction('')
    }
  }

  const configure = async (event: FormEvent) => {
    event.preventDefault()
    const parsed = (family === 'hikvision' ? hikvisionConfigurationSchema : provisioningConfigurationSchema).safeParse({
      ...draft,
      ...hikvision,
      preferred_ip: ipMode === 'automatic' ? '0.0.0.0' : draft.preferred_ip,
    })
    if (!parsed.success) {
      const next: Record<string, string> = {}
      parsed.error.issues.forEach((issue) => {
        next[String(issue.path[0])] ??= issue.message
      })
      setErrors(next)
      document.getElementById(`provision-${Object.keys(next)[0]}`)?.focus()
      return
    }
    if (!current) return
    setAction('review')
    setErrors({})
    try {
      const result = sessionSchema.parse(
        await api<unknown>(
          `/api/v1/provisioning/sessions/${current.session_id}/preflight`,
          {
            method: 'POST',
            body: JSON.stringify({
              ...parsed.data,
              firmware_family: family,
              ...(family === 'hikvision' ? { ...hikvision, hik_port: Number(hikvision.hik_port) } : {}),
              communication_key: family === 'hikvision' ? null : Number(parsed.data.communication_key),
              zkt_port: Number(parsed.data.zkt_port),
            }),
          },
        ),
      )
      setDraft((value) => ({
        ...value,
        wifi_password: '',
        communication_key: '',
      }))
      setHikvision(value => ({ ...value, hik_password: '' }))
      setCurrent(result)
    } catch (error) {
      if (error instanceof ApiError && Object.keys(error.fieldErrors).length)
        setErrors(
          Object.fromEntries(
            Object.entries(error.fieldErrors).map(([key, value]) => [
              key,
              value[0],
            ]),
          ),
        )
      toast.error(failure(error, 'Preflight failed.'))
    } finally {
      setAction('')
    }
  }

  const authorize = async (event: FormEvent) => {
    event.preventDefault()
    if (!current) return
    setAction('authorize')
    try {
      const result = sessionSchema.parse(
        await api<unknown>(
          `/api/v1/provisioning/sessions/${current.session_id}/authorize`,
          {
            method: 'POST',
            body: JSON.stringify({
              password: adminPassword,
              typed_mac: typedMac,
              physical_label_acknowledged: labelAcknowledged,
            }),
          },
        ),
      )
      setCurrent(result)
      setAdminPassword('')
      setTypedMac('')
      setLabelAcknowledged(false)
    } catch (error) {
      setAdminPassword('')
      toast.error(failure(error, 'Authorization failed.'))
    } finally {
      setAction('')
    }
  }

  const cancel = async () => {
    if (!current?.cancellable) return
    setAction('cancel')
    try {
      setCurrent(
        sessionSchema.parse(
          await api<unknown>(
            `/api/v1/provisioning/sessions/${current.session_id}/cancel`,
            { method: 'POST', body: '{}' },
          ),
        ),
      )
    } catch (error) {
      toast.error(failure(error, 'Session could not be cancelled.'))
    } finally {
      setAction('')
    }
  }

  const revokeCompanion = async () => {
    if (!revokeCompanionId || !revokeCompanionPassword) return
    setAction('revoke')
    try {
      await api(`/api/v1/provisioning/companions/${revokeCompanionId}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ password: revokeCompanionPassword }),
      })
      setRevokeCompanionPassword('')
      setRevokeCompanionId(null)
      if (selectedCompanionId === revokeCompanionId) setSelectedCompanionId('')
      toast.notice('Provisioning companion revoked with an audit entry.')
      await load()
    } catch (error) {
      setRevokeCompanionPassword('')
      toast.error(
        error instanceof Error
          ? error.message
          : 'Companion could not be revoked.',
      )
    } finally {
      setAction('')
    }
  }

  const openHistory = async (sessionId: string) => {
    setHistoryLoading(true)
    try {
      setCurrent(
        sessionSchema.parse(
          await api<unknown>(`/api/v1/provisioning/sessions/${sessionId}`),
        ),
      )
      setNewSessionRequested(false)
      setReceiptOpened((value) => value + 1)
    } catch (error) {
      toast.error(failure(error, 'Provisioning receipt could not be loaded.'))
    } finally {
      setHistoryLoading(false)
    }
  }

  const loadOlderHistory = async () => {
    if (!sessionCursor) return
    setHistoryLoading(true)
    try {
      const response = z
        .object({
          rows: z.array(sessionSchema),
          next_cursor: z.number().nullable().optional(),
          filtered_total: z.number().optional(),
        })
        .parse(
          await api<unknown>(
            `/api/v1/provisioning/sessions?mine_only=true&cursor=${sessionCursor}&limit=25`,
          ),
        )
      setSessions((rows) => [
        ...new Map(
          [...rows, ...response.rows].map((row) => [row.session_id, row]),
        ).values(),
      ])
      setSessionCursor(response.next_cursor ?? null)
      setSessionTotal(response.filtered_total ?? sessionTotal)
    } catch (error) {
      toast.error(failure(error, 'Older provisioning history could not be loaded.'))
    } finally {
      setHistoryLoading(false)
    }
  }

  const confirmTerminal = async (event: FormEvent) => {
    event.preventDefault()
    if (!current?.terminal?.observed_serial) return
    setAction('confirm')
    try {
      await api(
        `/api/v1/provisioning/sessions/${current.session_id}/terminal-binding/confirm`,
        {
          method: 'POST',
          body: JSON.stringify({
            observed_serial: current.terminal.observed_serial,
            password: terminalPassword,
          }),
        },
      )
      setTerminalPassword('')
      toast.notice(
        'Terminal serial pinning was sent to the ESP32. Writes remain read-only until heartbeat verification.',
      )
      await load()
    } catch (error) {
      setTerminalPassword('')
      toast.error(
        error instanceof Error
          ? error.message
          : 'Terminal serial could not be confirmed.',
      )
    } finally {
      setAction('')
    }
  }

  // A card at the top and its label always have the same colour.
  const gatePattern = unknown ? 'notice' : capabilities.enabled ? 'confirmed' : 'blocked'
  const bundlePattern = checkingBundle ? 'notice' : capabilities?.latest_bundle && !bundleCheckFailed ? 'confirmed' : 'blocked'
  const companionPattern = unknown ? 'notice' : online ? 'confirmed' : readyCompanions.length ? 'waiting' : 'blocked'
  const step = provisioningActiveStep(current?.state)
  const irreversible =
    current?.hardware_classification === 'BLANK_NEW' ||
    current?.hardware_classification === 'KNOWN_LEGACY'
  const currentAssignment = current?.hardware_evidence.current_assignment as
    | { zone_id?: string; device_id?: string; zone_name?: string }
    | undefined
  const latestTransfer = [...(current?.events || [])]
    .reverse()
    .find(
      (event) =>
        typeof event.details.bytes_completed === 'number' &&
        typeof event.details.bytes_total === 'number',
    )
  const operationStartedAt = (current?.events || []).find(
    (event) => event.state === 'PACKAGE_PREPARING',
  )?.created_at
  const elapsedSeconds = operationStartedAt
    ? Math.max(0, Math.floor((clock - Date.parse(operationStartedAt)) / 1_000))
    : 0
  const updateDraft = (key: keyof Configuration, value: string) =>
    setDraft((currentValue) => ({ ...currentValue, [key]: value }))
  const fieldError = (key: keyof Configuration | keyof typeof initialHikvision) =>
    errors[key] ? (
      <small id={`provision-${key}-error`} className="field-error">
        {errors[key]}
      </small>
    ) : null
  const beginAnother = () => {
    setHikvision(initialHikvision)
    setNewSessionRequested(true)
    setCurrent(null)
    setErrors({})
    setTypedMac('')
    setAdminPassword('')
    setTerminalPassword('')
    setDraft((value) => ({
      ...value,
      wifi_password: '',
      communication_key: '',
    }))
  }

  return (
    <div className="firmware-workspace firmware-provisioning-workspace" data-platform={platform ?? undefined}>
      <PageHeader
        title="Firmware"
        description="Signed releases, device preparation, and audited rollouts to exact device scopes."
        action={
          <button
            className="button secondary"
            aria-disabled={refreshing || undefined}
            onClick={refreshAll}
          >
            <Icon name="refresh" /> {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        }
      />
      <FirmwareTabs section="prepare" onChange={onSection} />
      <Suspense fallback={<section className="provisioning-card installer-app-card" aria-busy="true" />}>
        <InstallerAppDownload toast={toast} refreshKey={appRefresh} />
      </Suspense>
      <p className="firmware-prepare-intro">
        Prepare a Zone Lite ESP32 over USB. ADD applies the approved signed
        firmware, writes encrypted site settings, verifies every range, and
        onboards the device automatically.
      </p>
      <section
        className="firmware-provisioning-readiness"
        aria-label="Provisioning readiness"
      >
        <article
          className={`pattern-${gatePattern}`}
        >
          <Icon name="power" />
          <span>
            <strong>Provisioning gate</strong>
            <small>
              {unknown
                ? firstLoadFailed ? 'Could not be checked' : 'Checking…'
                : capabilities.enabled
                  ? 'Enabled for guarded physical work'
                  : 'Disabled by production policy'}
            </small>
          </span>
          <StatusBadge state={unknown ? firstLoadFailed ? 'UNKNOWN' : 'CHECKING' : capabilities.enabled ? 'ENABLED' : 'DISABLED'} pattern={gatePattern} />
        </article>
        <article
          className={`pattern-${physicalUnsupported || onTablet ? 'waiting' : 'confirmed'}`}
        >
          <Icon name="terminal" />
          <span>
            <strong>Operator platform</strong>
            <small>
              {physicalUnsupported || onTablet
                ? 'Use Windows x64 or Apple-Silicon macOS'
                : platform === 'windows-x64'
                  ? 'Windows 10/11 x64 supported'
                  : 'Apple-Silicon macOS supported'}
            </small>
          </span>
          <StatusBadge
            state={physicalUnsupported || onTablet ? 'VIEW ONLY' : 'SUPPORTED'}
          />
        </article>
        <article
          className={`pattern-${bundlePattern}`}
        >
          <Icon name="shield" />
          <span>
            <strong>Approved factory bundle</strong>
            <small role={bundleCheckFailed ? 'alert' : undefined}>
              {bundleCheckFailed
                ? `The bundle for ${vendorName} could not be checked.`
                : checkingBundle
                  ? 'Checking bundle…'
                  : capabilities?.latest_bundle
                    ? `Zone Lite ${capabilities.latest_bundle.version} (${vendorName}) · signed manifest`
                    : 'No available signed bundle'}
            </small>
          </span>
          {bundleCheckFailed ? (
            <button
              type="button"
              className="button secondary"
              onClick={() => unknown ? tryAgain() : setCapabilitiesRetry((value) => value + 1)}
            >
              Retry
            </button>
          ) : (
            <StatusBadge
              state={checkingBundle ? 'CHECKING' : capabilities?.latest_bundle?.state || 'UNAVAILABLE'}
              pattern={bundlePattern}
            />
          )}
        </article>
        <article
          className={`pattern-${companionPattern}`}
        >
          <Icon name="wifi" />
          <span>
            <strong>Provisioning companion</strong>
            <small>
              {unknown
                ? firstLoadFailed ? 'Could not be checked' : 'Looking for a companion that is ready…'
                : online
                  ? `${online.platform} ${online.application_version} selected`
                  : readyCompanions.length
                    ? 'Choose an online paired companion'
                    : 'No operator-owned companion is ready'}
            </small>
          </span>
          <StatusBadge state={unknown ? firstLoadFailed ? 'UNKNOWN' : 'CHECKING' : online ? 'READY' : 'NOT READY'} pattern={companionPattern} />
        </article>
      </section>
      <p className="sr-only" aria-live="polite">
        {current
          ? `Provisioning state ${humanizeProvisioningState(current.state)}, ${current.progress} percent complete.`
          : 'No active provisioning session.'}
      </p>
      {liveRefreshFailed && !unknown && (
        <div className="info-copy pattern-waiting" role="status">
          <Icon name="alert" />
          <div>
            <strong>Live ADD updates are temporarily unavailable</strong>
            <p>
              No new write will start without ADD. An already authorized local
              write can finish its safety checks; server verification resumes
              after reconnect.
            </p>
          </div>
        </div>
      )}
      {current?.state === 'AWAITING_AUTHORIZATION' && current.bundle && (
        <details className="panel provisioning-bundle-evidence">
          <summary>Review signed file hashes and flash ranges</summary>
          <ul>
            {current.bundle.images.map((image) => (
              <li key={image.name || image.sha256}>
                <strong>{image.name}</strong>
                <code>{image.sha256}</code>
                <span>
                  {image.offset == null
                    ? 'No offset'
                    : `0x${image.offset.toString(16)}`}{' '}
                  · {image.size?.toLocaleString() ?? '—'} bytes
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div id="firmware-prepare-panel" className="provisioning-layout" aria-busy={loading || busy}>
        <ol className="provisioning-stepper" aria-label="Provisioning progress">
          {steps.map((label, index) => (
            <li
              key={label}
              className={index < step ? 'done' : index === step ? 'active' : ''}
              aria-current={index === step ? 'step' : undefined}
            >
              <span>{index < step ? <Icon name="check" /> : index + 1}</span>
              <strong>{label}</strong>
            </li>
          ))}
        </ol>
        <div className="provisioning-main">
          {unknown && (
            <section
              className={`provisioning-state pattern-${firstLoadFailed ? 'blocked' : 'notice'}`}
              role={firstLoadFailed ? 'alert' : 'status'}
            >
              <Icon name={firstLoadFailed ? 'alert' : 'clock'} />
              <div>
                <h2 tabIndex={-1} ref={headingRef}>
                  {firstLoadFailed ? 'This page could not be loaded' : 'Checking…'}
                </h2>
                <p>
                  {firstLoadFailed
                    ? `${loadFailed} Nothing was changed.`
                    : 'ADD is checking whether boards can be prepared here.'}
                </p>
                {firstLoadFailed && (
                  <button type="button" className="button secondary" onClick={tryAgain}>
                    <Icon name="refresh" /> Try again
                  </button>
                )}
              </div>
            </section>
          )}
          {capabilities && !capabilities.enabled && (
            <section className="provisioning-state pattern-blocked">
              <Icon name="shield" />
              <div>
                <p className="eyebrow">CONTROLLED ROLLOUT</p>
                <h2 tabIndex={-1} ref={headingRef}>
                  Physical provisioning is disabled
                </h2>
                <p>
                  Preparing boards from this page is switched off on this server.
                  Ask IT.
                </p>
              </div>
            </section>
          )}
          {capabilities?.enabled && physicalUnsupported && (
            <section className="provisioning-state pattern-waiting">
              <Icon name="terminal" />
              <div>
                <p className="eyebrow">DESKTOP COMPANION REQUIRED</p>
                <h2 tabIndex={-1} ref={headingRef}>
                  Open ADD on a supported computer
                </h2>
                <p>
                  Physical flashing supports Windows 10/11 x64 and Apple-Silicon
                  macOS. This screen remains available for history and receipts.
                </p>
              </div>
            </section>
          )}
          {capabilities?.enabled &&
            !physicalUnsupported &&
            !current &&
            companions.length > 0 && (
              <section className="provisioning-card firmware-companion-picker">
                <div className="panel-header">
                  <div>
                    <p className="eyebrow">OPERATOR-OWNED USB BRIDGE</p>
                    <h2>Select a provisioning companion</h2>
                    <p>
                      Only an online, current, non-revoked companion paired to{' '}
                      {username} can start a session.
                    </p>
                  </div>
                  <StatusBadge state={`${readyCompanions.length} READY`} pattern={readyCompanions.length ? 'confirmed' : undefined} />
                </div>
                <label className="search-field">
                  <span className="sr-only">
                    Search provisioning companions
                  </span>
                  <Icon name="search" />
                  <input
                    type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                    value={companionQuery}
                    onChange={(event) => setCompanionQuery(event.target.value)}
                    placeholder="Search platform, version, ID, or operator"
                  />
                </label>
                <div role="group" aria-label="Provisioning companions">
                  {shownCompanions.map((companion) => {
                    const ready =
                      companion.paired &&
                      companion.online &&
                      !companion.revoked &&
                      !companion.update_required &&
                      companion.paired_operator === username
                    return (
                      <article
                        key={companion.companion_id}
                        className={`pattern-${ready ? 'confirmed' : companion.revoked ? 'blocked' : 'waiting'}`}
                      >
                        <button
                          type="button"
                          aria-pressed={
                            companion.companion_id === selectedCompanionId
                          }
                          disabled={!ready}
                          onClick={() =>
                            setSelectedCompanionId(companion.companion_id)
                          }
                        >
                          <Icon name="terminal" />
                          <span>
                            <strong>
                              {companion.platform} ·{' '}
                              {companion.application_version}
                            </strong>
                            <small>
                              {companion.companion_id} ·{' '}
                              {companion.paired_operator || 'unpaired'} ·{' '}
                              {companion.online
                                ? 'online'
                                : companion.last_contact_at
                                  ? `last contact ${relativeProvisioningTime(companion.last_contact_at)}`
                                  : 'not connected yet'}
                            </small>
                          </span>
                          <StatusBadge
                            state={
                              companion.revoked
                                ? 'REVOKED'
                                : companion.update_required
                                  ? 'UPDATE REQUIRED'
                                  : companion.online
                                    ? 'ONLINE'
                                    : 'OFFLINE'
                            }
                            pattern={!companion.revoked && companion.update_required ? 'waiting' : undefined}
                          />
                        </button>
                        {companion.paired_operator === username &&
                          !companion.revoked && (
                            <button
                              type="button"
                              className="button text-button"
                              onClick={() =>
                                setRevokeCompanionId(companion.companion_id)
                              }
                            >
                              Revoke
                            </button>
                          )}
                      </article>
                    )
                  })}
                  {!shownCompanions.length && (
                    <div className="empty-state compact">
                      <Icon name="search" />
                      <p>No companions match this search.</p>
                    </div>
                  )}
                </div>
              </section>
            )}
          {capabilities?.enabled &&
            !physicalUnsupported &&
            readyCompanions.length === 0 && (
              <section className="provisioning-card">
                <p className="eyebrow">STEP 1 · ENVIRONMENT</p>
                <h2 tabIndex={-1} ref={headingRef}>
                  Connect the provisioning companion
                </h2>
                <p>
                  Only for IT staff who prepare a board from this page. Everyone
                  else: use the State Life Device Installer above.
                </p>
                <div className="companion-install">
                  <Icon name="terminal" />
                  <div>
                    <strong>
                      {platform === 'windows-x64'
                        ? 'Windows 10/11 x64'
                        : 'macOS Apple Silicon'}
                      {companionRelease ? ` · ${companionRelease.version}` : ''}
                    </strong>
                    {companionRelease && (
                      <p>To check the downloaded file, compare its SHA-256 with this code.</p>
                    )}
                    {(companionRelease || releaseCheck === 'checking') && (
                      <code>{companionRelease?.sha256 ?? 'Checking…'}</code>
                    )}
                    {onTablet && <p>This program runs only on a Windows or Mac computer. Open this page there to install it.</p>}
                  </div>
                  {companionRelease ? (
                    <a
                      className="button primary"
                      href={companionRelease.download_url}
                    >
                      <Icon name="download" /> Download verified package
                    </a>
                  ) : (
                    <button className="button primary" disabled>
                      {releaseCheck === 'checking'
                        ? 'Checking package…'
                        : releaseCheck === 'failed'
                          ? 'Package could not be checked'
                          : 'No verified package'}
                    </button>
                  )}
                </div>
                <details>
                  <summary>Unsigned installation instructions</summary>
                  <p>
                    {platform === 'windows-x64'
                      ? 'In SmartScreen, choose More info, verify the publisher warning and SHA-256 shown by ADD, then choose Run anyway.'
                      : 'Compare the SHA-256 of the downloaded file with the one shown by ADD. Open the file and move the app to Applications. Open the app. If the Mac says it was not opened, click Done. Go to System Settings > Privacy & Security, scroll down, click Open Anyway and confirm.'}
                  </p>
                </details>
                <form
                  className="pairing-form"
                  onSubmit={(event) => void pair(event)}
                >
                  <label>
                    Six-digit pairing code
                    <input
                      inputMode="numeric"
                      pattern="[0-9]{6}"
                      value={pairingCode}
                      onChange={(event) =>
                        setPairingCode(event.target.value.replace(/\D/g, '').slice(0, 6))
                      }
                    />
                  </label>
                  <label>
                    Administrator password
                    <input
                      type="password"
                      autoComplete="current-password"
                      value={pairingPassword}
                      onChange={(event) =>
                        setPairingPassword(event.target.value)
                      }
                    />
                  </label>
                  <button
                    className="button primary"
                    disabled={
                      pairingCode.length !== 6 || !pairingPassword || busy
                    }
                  >
                    {action === 'pair' ? 'Pairing…' : 'Pair companion'}
                  </button>
                  {pairingResult && (
                    <small
                      className={pairingResult.ok ? undefined : 'field-error'}
                      style={{ gridColumn: '1 / -1' }}
                    >
                      {pairingResult.text}
                    </small>
                  )}
                </form>
              </section>
            )}
          {capabilities?.enabled &&
            !physicalUnsupported &&
            readyCompanions.length > 0 &&
            !current && (
              <section className="provisioning-card connect-card">
                <div className="board-illustration">
                  <Icon name="terminal" />
                  <span className="usb-line" />
                </div>
                <p className="eyebrow">STEP 2 · CONNECT</p>
                <label>Terminal vendor
                  <select value={firmwareFamily} onChange={event => setFirmwareFamily(event.target.value as 'zkt' | 'hikvision')}>
                    <option value="zkt">ZKT</option><option value="hikvision">Hikvision</option>
                  </select>
                </label>
                <h2 tabIndex={-1} ref={headingRef}>
                  {online
                    ? 'Plug in one ESP32-S3'
                    : 'Choose a ready companion above'}
                </h2>
                <p>
                  Use a data-capable USB cable. Close ESP-IDF, Arduino IDE, and
                  every serial monitor.
                </p>
                <ul>
                  <li>The selected companion inspects one USB device.</li>
                  <li>
                    Wrong chips and hardware profiles are rejected before
                    writing.
                  </li>
                  <li>The approved bundle is selected server-side.</li>
                </ul>
                <button
                  className="button primary large"
                  disabled={!online || !capabilities.can_start || busy || !bundleCurrent}
                  onClick={() => void start()}
                >
                  <Icon name="terminal" />{' '}
                  {action === 'start'
                    ? 'Connecting…'
                    : online
                      ? `Connect through ${online.platform}`
                      : 'Select a companion first'}
                </button>
              </section>
            )}
          {current &&
            [
              'WAITING_FOR_COMPANION',
              'WAITING_FOR_DEVICE',
              'INSPECTING',
            ].includes(current.state) && (
              <section className="provisioning-card">
                <p className="eyebrow">DEVICE INSPECTION</p>
                <h2 tabIndex={-1} ref={headingRef}>
                  {current.state === 'WAITING_FOR_COMPANION' || !online
                    ? 'Reconnect the paired companion'
                    : 'Looking for one ESP32-S3…'}
                </h2>
                <p>
                  ADD is reading the chip identity, Wi-Fi MAC, flash size, eFuse
                  purposes and Secure Boot evidence. Nothing is written during
                  inspection.
                </p>
                <div className="calm-loader">
                  <span />
                  <span />
                  <span />
                </div>
                {current.cancellable && (
                  <button
                    className="button secondary"
                    disabled={busy}
                    onClick={() => void cancel()}
                  >
                    {action === 'cancel' ? 'Cancelling…' : 'Cancel safely'}
                  </button>
                )}
              </section>
            )}
          {current?.state === 'CONFIGURING' && (
            <form
              className="provisioning-form"
              onSubmit={(event) => void configure(event)}
              noValidate
            >
              <p className="eyebrow">STEP 3 · CONFIGURE</p>
              <h2 tabIndex={-1} ref={headingRef}>
                Set the destination and terminal identity
              </h2>
              {Object.keys(errors).length > 0 && (
                <div className="form-error-summary" role="alert">
                  <strong>
                    Check {Object.keys(errors).length} field
                    {Object.keys(errors).length === 1 ? '' : 's'}.
                  </strong>
                  <ul>
                    {Object.entries(errors).map(([key, value]) => (
                      <li key={key}>
                        <a href={`#provision-${key}`}>{value}</a>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <fieldset>
                <legend>Destination Wi-Fi</legend>
                <label>
                  Wi-Fi network (SSID)
                  <input
                    id="provision-wifi_ssid"
                    autoComplete="off"
                    value={draft.wifi_ssid}
                    onChange={(event) =>
                      updateDraft('wifi_ssid', event.target.value)
                    }
                    aria-invalid={Boolean(errors.wifi_ssid)}
                    aria-describedby={
                      errors.wifi_ssid ? 'provision-wifi_ssid-error' : undefined
                    }
                  />
                  <small>
                    Preserved exactly · {utf8(draft.wifi_ssid)}/32 bytes
                  </small>
                  {fieldError('wifi_ssid')}
                </label>
                <label>
                  Wi-Fi password
                  <span className="secret-input">
                    <input
                      id="provision-wifi_password"
                      type={showWifi ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={draft.wifi_password}
                      onChange={(event) =>
                        updateDraft('wifi_password', event.target.value)
                      }
                      aria-invalid={Boolean(errors.wifi_password)}
                      aria-describedby={
                        errors.wifi_password
                          ? 'provision-wifi_password-error'
                          : undefined
                      }
                    />
                    <button
                      type="button"
                      aria-pressed={showWifi}
                      aria-label={`${showWifi ? 'Hide' : 'Show'} Wi-Fi password`}
                      onClick={() => setShowWifi((value) => !value)}
                    >
                      {showWifi ? 'Hide' : 'Show'}
                    </button>
                  </span>
                  {fieldError('wifi_password')}
                </label>
              </fieldset>
              {family === 'hikvision' ? <fieldset>
                <legend>Hikvision terminal</legend>
                <p>Use the terminal's device account. Polling runs every five seconds.</p>
                <label>Transport
                  <select value={hikvision.hik_transport} onChange={event => setHikvision(value => ({ ...value, hik_transport: event.target.value as 'https' | 'http_digest', hik_port: event.target.value === 'https' ? '443' : '80' }))}>
                    <option value="https">HTTPS</option><option value="http_digest">HTTP Digest — trusted LAN only</option>
                  </select>
                </label>
                {([
                  ['hik_host', 'Terminal IPv4 address'], ['hik_port', 'Terminal port'],
                  ['hik_username', 'Device username'], ['hik_password', 'Device password'],
                  ['hik_expected_serial', 'Expected terminal serial'],
                  ['hik_profile', 'Qualified installation profile'],
                  ['hik_source_epoch', 'Verified history epoch'],
                ] as const).map(([key, label]) => <label key={key}>{label}
                  <input id={`provision-${key}`} type={key === 'hik_password' ? 'password' : 'text'} autoComplete="off" value={hikvision[key]} onChange={event => setHikvision(value => ({ ...value, [key]: event.target.value }))} aria-invalid={Boolean(errors[key])} />
                  {fieldError(key)}
                </label>)}
                {hikvision.hik_transport === 'https' && <label>Terminal CA certificate (PEM, if private)
                  <textarea value={hikvision.hik_ca_pem} onChange={event => setHikvision(value => ({ ...value, hik_ca_pem: event.target.value }))} />
                </label>}
              </fieldset> : <fieldset>
                <legend>ZKT terminal</legend>
                <label>
                  Communication key
                  <span className="secret-input">
                    <input
                      id="provision-communication_key"
                      type={showCommKey ? 'text' : 'password'}
                      inputMode="numeric"
                      autoComplete="off"
                      value={draft.communication_key}
                      onChange={(event) =>
                        updateDraft(
                          'communication_key',
                          event.target.value.replace(/\D/g, ''),
                        )
                      }
                      aria-invalid={Boolean(errors.communication_key)}
                      aria-describedby={
                        errors.communication_key
                          ? 'provision-communication_key-error'
                          : undefined
                      }
                    />
                    <button
                      type="button"
                      aria-pressed={showCommKey}
                      aria-label={`${showCommKey ? 'Hide' : 'Show'} communication key`}
                      onClick={() => setShowCommKey((value) => !value)}
                    >
                      {showCommKey ? 'Hide' : 'Show'}
                    </button>
                  </span>
                  {fieldError('communication_key')}
                </label>
                <label>
                  ZKT TCP port
                  <input
                    id="provision-zkt_port"
                    inputMode="numeric"
                    value={draft.zkt_port}
                    onChange={(event) =>
                      updateDraft(
                        'zkt_port',
                        event.target.value.replace(/\D/g, ''),
                      )
                    }
                    aria-invalid={Boolean(errors.zkt_port)}
                    aria-describedby={
                      errors.zkt_port ? 'provision-zkt_port-error' : undefined
                    }
                  />
                  {fieldError('zkt_port')}
                </label>
                <div className="ip-choice">
                  <label>
                    <input
                      type="radio"
                      checked={ipMode === 'automatic'}
                      onChange={() => {
                        setIpMode('automatic')
                        updateDraft('preferred_ip', '0.0.0.0')
                      }}
                    />{' '}
                    Automatic discovery <small>0.0.0.0 · recommended</small>
                  </label>
                  <label>
                    <input
                      type="radio"
                      checked={ipMode === 'fixed'}
                      onChange={() => setIpMode('fixed')}
                    />{' '}
                    Known private IPv4
                  </label>
                </div>
                {ipMode === 'fixed' && (
                  <label>
                    Preferred private IPv4
                    <input
                      id="provision-preferred_ip"
                      value={
                        draft.preferred_ip === '0.0.0.0'
                          ? ''
                          : draft.preferred_ip
                      }
                      onChange={(event) =>
                        updateDraft('preferred_ip', event.target.value)
                      }
                      aria-invalid={Boolean(errors.preferred_ip)}
                      aria-describedby={
                        errors.preferred_ip
                          ? 'provision-preferred_ip-error'
                          : undefined
                      }
                    />
                    {fieldError('preferred_ip')}
                  </label>
                )}
              </fieldset>}
              <fieldset>
                <legend>Site identity</legend>
                <div className="form-grid">
                  <label>
                    Device ID
                    <input
                      id="provision-device_id"
                      value={draft.device_id}
                      onChange={(event) =>
                        updateDraft('device_id', event.target.value)
                      }
                      aria-invalid={Boolean(errors.device_id)}
                      aria-describedby={
                        errors.device_id
                          ? 'provision-device_id-error'
                          : undefined
                      }
                    />
                    {fieldError('device_id')}
                  </label>
                  <label>
                    Zone ID
                    <input
                      id="provision-zone_id"
                      list="provision-zone-options"
                      value={draft.zone_id}
                      onChange={(event) => {
                        const value = event.target.value
                        const match = zoneSuggestions.find(
                          (item) => item.zone_id === value,
                        )
                        setDraft((currentValue) => ({
                          ...currentValue,
                          zone_id: value,
                          zone_name: match?.zone_name || '',
                        }))
                      }}
                      aria-invalid={Boolean(errors.zone_id)}
                      aria-describedby={
                        errors.zone_id ? 'provision-zone_id-error' : undefined
                      }
                    />
                    <datalist id="provision-zone-options">
                      {zoneSuggestions.map((item) => (
                        <option key={item.zone_id} value={item.zone_id}>
                          {item.zone_name}
                        </option>
                      ))}
                    </datalist>
                    {fieldError('zone_id')}
                  </label>
                  <label className="wide">
                    Zone name
                    <input
                      id="provision-zone_name"
                      list="provision-zone-name-options"
                      value={draft.zone_name}
                      onChange={(event) =>
                        updateDraft('zone_name', event.target.value)
                      }
                      aria-invalid={Boolean(errors.zone_name)}
                      aria-describedby={
                        errors.zone_name
                          ? 'provision-zone_name-error'
                          : undefined
                      }
                    />
                    <datalist id="provision-zone-name-options">
                      {zoneSuggestions.map((item) => (
                        <option key={item.zone_id} value={item.zone_name}>
                          {item.zone_id}
                        </option>
                      ))}
                    </datalist>
                    <small>{utf8(draft.zone_name)}/120 bytes</small>
                    {fieldError('zone_name')}
                  </label>
                </div>
              </fieldset>
              <details>
                <summary>Managed defaults</summary>
                <p>
                  ADD supplies the signed onboarding endpoint, ORDS credentials,
                  encrypted-NVS and Secure Boot policy. ZKT recovery is
                  disabled. Secret values are never displayed here.
                </p>
              </details>
              <div className="provisioning-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void cancel()}
                >
                  {action === 'cancel' ? 'Cancelling…' : 'Cancel'}
                </button>
                <button className="button primary" disabled={busy}>
                  {action === 'review' ? 'Checking…' : 'Review secure preparation'}
                </button>
              </div>
            </form>
          )}
          {current?.state === 'AWAITING_AUTHORIZATION' && (
            <form
              className="provisioning-card review-card"
              onSubmit={(event) => void authorize(event)}
            >
              <p className="eyebrow">STEP 4 · REVIEW AND AUTHORIZE</p>
              <h2 tabIndex={-1} ref={headingRef}>
                {irreversible
                  ? `Authorize security fuses for ${current.hardware_mac}`
                  : `Flash and provision ${current.hardware_mac}`}
              </h2>
              {irreversible && (
                <div className="irreversible-warning pattern-blocked">
                  <Icon name="alert" />
                  <div>
                    <strong>Irreversible security step</strong>
                    <p>
                      This one-time operation installs the device-bound HMAC
                      protection and signed-boot trust. It cannot be undone.
                    </p>
                  </div>
                </div>
              )}
              {currentAssignment &&
                (currentAssignment.zone_id !== current.zone_id ||
                  currentAssignment.device_id !== current.device_id) && (
                  <div className="info-copy pattern-waiting">
                    <Icon name="alert" />
                    <div>
                      <strong>Managed transfer</strong>
                      <p>
                        This MAC is currently assigned to{' '}
                        {currentAssignment.zone_name ||
                          currentAssignment.zone_id}{' '}
                        / {currentAssignment.device_id}. Authorization will move
                        it to the assignment below.
                      </p>
                    </div>
                  </div>
                )}
              <dl className="review-facts">
                <div>
                  <dt>Detected MAC</dt>
                  <dd>
                    <code>{current.hardware_mac}</code>
                  </dd>
                </div>
                <div>
                  <dt>Mode</dt>
                  <dd>{current.mode?.replaceAll('_', ' ')}</dd>
                </div>
                <div>
                  <dt>Firmware</dt>
                  <dd>Zone Lite {current.bundle?.version}</dd>
                </div>
                <div>
                  <dt>Source</dt>
                  <dd>
                    <code>{current.bundle?.git_sha}</code>
                  </dd>
                </div>
                <div>
                  <dt>Assignment</dt>
                  <dd>
                    {current.zone_id} / {current.device_id}
                  </dd>
                </div>
                <div>
                  <dt>Preferred IP</dt>
                  <dd>{current.preferred_ip}</dd>
                </div>
                <div>
                  <dt>Wi-Fi password</dt>
                  <dd>••••••••</dd>
                </div>
                <div>
                  <dt>Communication key</dt>
                  <dd>••••••••</dd>
                </div>
              </dl>
              {irreversible && (
                <>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={labelAcknowledged}
                      onChange={(event) =>
                        setLabelAcknowledged(event.target.checked)
                      }
                    />{' '}
                    I verified the MAC on the physical device label.
                  </label>
                  <label>
                    Type the exact detected MAC
                    <input
                      autoComplete="off"
                      value={typedMac}
                      onChange={(event) => setTypedMac(event.target.value)}
                      placeholder={current.hardware_mac || ''}
                    />
                  </label>
                </>
              )}
              <label>
                Administrator password
                <input
                  type="password"
                  autoComplete="current-password"
                  value={adminPassword}
                  onChange={(event) => setAdminPassword(event.target.value)}
                />
              </label>
              <div className="provisioning-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={busy}
                  onClick={() => void cancel()}
                >
                  {action === 'cancel' ? 'Cancelling…' : 'Cancel'}
                </button>
                <button
                  className="button primary"
                  disabled={
                    busy ||
                    !adminPassword ||
                    Boolean(
                      irreversible &&
                        (!labelAcknowledged ||
                          typedMac.toLowerCase() !== current.hardware_mac),
                    )
                  }
                >
                  {action === 'authorize'
                    ? 'Authorizing…'
                    : irreversible
                      ? 'Authorize security fuses and flash'
                      : 'Flash and provision device'}
                </button>
              </div>
            </form>
          )}
          {current?.state === 'WAITING_FOR_TERMINAL_CONFIRMATION' && (
            <form
              className="provisioning-card terminal-confirmation"
              onSubmit={(event) => void confirmTerminal(event)}
            >
              <p className="eyebrow">AUTHENTICATED TERMINAL DISCOVERED</p>
              <h2 tabIndex={-1} ref={headingRef}>
                Confirm the physical ZKT terminal
              </h2>
              <p>
                The ESP32 remains read-only until you confirm and it persists
                this exact authenticated serial in encrypted NVS.
              </p>
              {current.terminal?.observed_serial ? (
                <dl className="review-facts">
                  <div>
                    <dt>Model</dt>
                    <dd>{current.terminal.model || 'Unknown model'}</dd>
                  </div>
                  <div>
                    <dt>Observed serial</dt>
                    <dd>
                      <code>{current.terminal.observed_serial}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>IP address</dt>
                    <dd>{current.terminal.ip_address || 'Not reported'}</dd>
                  </div>
                  <div>
                    <dt>Write policy</dt>
                    <dd>Read-only until confirmed</dd>
                  </div>
                </dl>
              ) : (
                <div className="info-copy pattern-waiting">
                  <Icon name="refresh" />
                  <div>
                    <strong>Waiting for authenticated ZKT discovery</strong>
                    <p>
                      ADD will show the observed model, serial and IP after the
                      device reaches its destination network.
                    </p>
                  </div>
                </div>
              )}
              {current.terminal?.observed_serial && (
                <>
                  <label>
                    Administrator password
                    <input
                      type="password"
                      autoComplete="current-password"
                      value={terminalPassword}
                      onChange={(event) =>
                        setTerminalPassword(event.target.value)
                      }
                    />
                  </label>
                  <button
                    className="button primary"
                    disabled={!terminalPassword || busy}
                  >
                    {action === 'confirm'
                      ? 'Confirming…'
                      : `Confirm and pin serial ${current.terminal.observed_serial}`}
                  </button>
                </>
              )}
            </form>
          )}
          {current &&
            step === 4 &&
            current.state !== 'WAITING_FOR_TERMINAL_CONFIRMATION' && (
              <section className="provisioning-card flashing-card">
                <p className="eyebrow">AUTOMATIC SECURE PREPARATION</p>
                <h2 tabIndex={-1} ref={headingRef}>
                  {current.state
                    .replaceAll('_', ' ')
                    .toLowerCase()
                    .replace(/^./, (value) => value.toUpperCase())}
                </h2>
                <p>Keep this window open and the USB cable connected.</p>
                <div
                  className="progress-track"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={current.progress}
                  aria-label="Provisioning progress"
                >
                  <span style={{ width: `${current.progress}%` }} />
                </div>
                <strong className="progress-value">{current.progress}%</strong>
                <p className="transfer-progress">
                  Elapsed {elapsed(elapsedSeconds)}
                  {latestTransfer && (
                    <>
                      {' '}
                      ·{' '}
                      {Math.round(
                        Number(latestTransfer.details.bytes_completed) / 1024,
                      ).toLocaleString()}{' '}
                      KB of{' '}
                      {Math.round(
                        Number(latestTransfer.details.bytes_total) / 1024,
                      ).toLocaleString()}{' '}
                      KB flash work complete
                    </>
                  )}
                </p>
                <ol className="event-timeline">
                  {(current.events || []).slice(-8).map((event) => (
                    <li
                      key={event.sequence}
                      className={
                        event.state === current.state ? 'active' : 'done'
                      }
                    >
                      <Icon
                        name={
                          event.state === current.state ? 'refresh' : 'check'
                        }
                      />
                      <span>
                        <strong>{event.state.replaceAll('_', ' ')}</strong>
                        <small>{dateTime(event.created_at)}</small>
                      </span>
                    </li>
                  ))}
                </ol>
                <details>
                  <summary>View redacted technical details</summary>
                  <pre>
                    {JSON.stringify(
                      (current.events || [])
                        .slice(-5)
                        .map(
                          ({ sequence, state, progress, source, details }) => ({
                            sequence,
                            state,
                            progress,
                            source,
                            transfer:
                              typeof details.bytes_completed === 'number'
                                ? {
                                    bytes_completed: details.bytes_completed,
                                    bytes_total: details.bytes_total,
                                  }
                                : undefined,
                          }),
                        ),
                      null,
                      2,
                    )}
                  </pre>
                </details>
              </section>
            )}
          {current && step === 5 && (
            <section
              className={`provisioning-card completion-card pattern-${current.state === 'VERIFIED_ONLINE' ? 'confirmed' : current.state === 'SITE_VALIDATION_PENDING' ? 'waiting' : 'blocked'}`}
            >
              <Icon
                name={
                  current.state === 'VERIFIED_ONLINE'
                    ? 'check'
                    : current.state === 'SITE_VALIDATION_PENDING'
                      ? 'clock'
                      : 'alert'
                }
              />
              <p className="eyebrow">PROVISIONING RECEIPT</p>
              <h2 tabIndex={-1} ref={headingRef}>
                {current.state === 'VERIFIED_ONLINE'
                  ? 'ESP32 online and verified'
                  : current.state === 'SITE_VALIDATION_PENDING'
                    ? 'Flash verified — site validation pending'
                    : current.state.replaceAll('_', ' ')}
              </h2>
              <p>
                {current.state === 'VERIFIED_ONLINE'
                  ? 'Signed onboarding, heartbeat, terminal serial binding, authentication and stability checks passed.'
                  : current.state === 'SITE_VALIDATION_PENDING'
                    ? 'The firmware and encrypted settings are verified. ADD will complete onboarding automatically when the destination network is available.'
                    : 'The device is not approved for deployment. Review the redacted evidence before retrying.'}
              </p>
              <div className="provisioning-actions">
                {current.state === 'VERIFIED_ONLINE' && (
                  <a
                    className="button primary"
                    href={withBase(`/fleet/${current.result.connector_id || ''}`)}
                  >
                    View device
                  </a>
                )}
                <a
                  className="button secondary"
                  href={`/api/v1/provisioning/sessions/${current.session_id}/receipt`}
                  download
                >
                  Download redacted receipt
                </a>
                <button className="button secondary" onClick={beginAnother}>
                  Flash another ESP
                </button>
              </div>
            </section>
          )}
        </div>
        <aside className="provisioning-evidence">
          <p className="eyebrow">LIVE EVIDENCE</p>
          <h3>{current?.hardware_mac || 'No device selected'}</h3>
          <StatusBadge
            state={
              current?.hardware_classification ||
              (unknown ? firstLoadFailed ? 'UNKNOWN' : 'CHECKING' : online ? 'COMPANION READY' : 'COMPANION OFFLINE')
            }
            pattern={!current?.hardware_classification && online ? 'confirmed' : undefined}
          />
          <dl>
            <div>
              <dt>Companion</dt>
              <dd>
                {online
                  ? `${online.platform} · ${online.application_version}`
                  : unknown ? '—' : 'Not connected'}
              </dd>
            </div>
            <div>
              <dt>Approved release</dt>
              <dd>
                {current?.bundle?.version ||
                  capabilities?.latest_bundle?.version ||
                  (unknown ? firstLoadFailed ? '—' : 'Checking…' : 'Unavailable')}
              </dd>
            </div>
            <div>
              <dt>Git SHA</dt>
              <dd>
                <code>
                  {current?.bundle?.git_sha ||
                    capabilities?.latest_bundle?.git_sha ||
                    '—'}
                </code>
              </dd>
            </div>
            <div>
              <dt>Manifest</dt>
              <dd>
                <code>
                  {current?.bundle?.manifest_sha256 ||
                    capabilities?.latest_bundle?.manifest_sha256 ||
                    '—'}
                </code>
              </dd>
            </div>
            <div>
              <dt>Session</dt>
              <dd>
                <code>{current?.session_id || '—'}</code>
              </dd>
            </div>
          </dl>
        </aside>
      </div>
      {sessions.length > 0 && (
        <section className="panel provisioning-history">
          <div className="panel-header">
            <div>
              <h2>Provisioning history</h2>
              <p>
                {sessionTotal.toLocaleString()} durable redacted receipt
                {sessionTotal === 1 ? '' : 's'}; credentials are never retained.
              </p>
            </div>
            <StatusBadge state={`${sessions.length} LOADED`} />
          </div>
          {sessions.map((row) => (
            <button
              key={row.session_id}
              disabled={historyLoading}
              onClick={() => void openHistory(row.session_id)}
            >
              <span>
                <strong>{row.hardware_mac || 'Awaiting device'}</strong>
                <small>
                  {row.zone_id || 'No assignment'} · {dateTime(row.created_at)}{' '}
                  ·{' '}
                  {row.operator === username
                    ? 'Your session'
                    : `Operator ${row.operator}`}
                </small>
              </span>
              <StatusBadge state={row.state} pattern={row.state === 'RECOVERY_REQUIRED' ? 'blocked' : undefined} />
            </button>
          ))}
          {sessionCursor && (
            <div className="load-more">
              <button
                className="button secondary"
                disabled={historyLoading}
                onClick={() => void loadOlderHistory()}
              >
                {historyLoading
                  ? 'Loading older sessions…'
                  : 'Load older sessions'}
              </button>
              <small>
                {sessions.length.toLocaleString()} of{' '}
                {sessionTotal.toLocaleString()} sessions loaded
              </small>
            </div>
          )}
        </section>
      )}
      {revokeCompanionId && (
        <Dialog
          titleId="revoke-provisioning-companion-title"
          title="Revoke provisioning companion"
          description="End this companion's ability to start or continue ADD provisioning work."
          onClose={() => {
            setRevokeCompanionId(null)
            setRevokeCompanionPassword('')
          }}
        >
          <form
            className="dialog-body"
            onSubmit={(event) => {
              event.preventDefault()
              void revokeCompanion()
            }}
          >
            <div className="destructive-copy pattern-blocked">
              <Icon name="alert" />
              <div>
                <h3>Revoke {revokeCompanionId}</h3>
                <p>
                  The native application must be paired again before it can
                  operate USB through ADD.
                </p>
              </div>
            </div>
            <label>
              Administrator password
              <input
                type="password"
                autoComplete="current-password"
                value={revokeCompanionPassword}
                onChange={(event) =>
                  setRevokeCompanionPassword(event.target.value)
                }
              />
            </label>
            <div className="dialog-actions">
              <button
                className="button secondary"
                type="button"
                onClick={() => setRevokeCompanionId(null)}
              >
                Keep companion
              </button>
              <button
                className="button destructive"
                type="submit"
                disabled={!revokeCompanionPassword || busy}
              >
                {action === 'revoke' ? 'Revoking…' : 'Revoke companion'}
              </button>
            </div>
          </form>
        </Dialog>
      )}
      {navigationBlocker.state === 'blocked' && (
        <Dialog
          titleId="provisioning-navigation-block-title"
          title="Secure write is still in progress"
          description="Leaving now hides live status while the authorized local safety operation continues."
          onClose={() => navigationBlocker.reset?.()}
        >
          <div className="dialog-body">
            <div className="info-copy pattern-blocked">
              <Icon name="alert" />
              <div>
                <h3>
                  {current
                    ? humanizeProvisioningState(current.state)
                    : 'Irreversible work active'}
                </h3>
                <p>
                  Keep this page open until flash and readback verification
                  reach a safe terminal state.
                </p>
              </div>
            </div>
            <div className="dialog-actions">
              <button
                className="button primary"
                onClick={() => navigationBlocker.reset?.()}
              >
                Stay with secure write
              </button>
              <button
                className="button destructive"
                onClick={() => navigationBlocker.proceed?.()}
              >
                Leave and continue locally
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  )
}
