import { deviceActivity } from './hikvisionHealth'
import {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { createBrowserRouter, RouterProvider, useLocation, useNavigate, useNavigationType, useRouteError } from 'react-router-dom'
import { api, ApiError, queryString, setCsrfToken } from './api'
import { queryClient } from './data'
import { deviceSnapshots, useDevices } from './deviceData'
import { AppShell } from './AppShell'
import { Icon } from './Icon'
import { dashboardRoute, firmwareSection, routeDeviceId, routePath } from './routing'
import { useRealtime, type RealtimeTopic } from './realtime'
import { formatCnic } from './lib/cnic'
import { closeOnPhoneBack } from './lib/phoneBack'
import { deviceMatches } from './lib/deviceSearch'
import { offlineReason, plainWords } from './lib/offlineReason'
import { useShownTab } from './lib/shownTab'
import { useThrottledRunner } from './lib/throttle'
import {
  backupsOf, countDevicesAndBackups, devicesAndBackupsLabel, groupFor, isBackup, orderWithBackups, runningOnBackup, stateWord,
} from './lib/redundancy'
import { formatMetricsTime } from './lib/metricsTime'
import { zoneBeside } from './lib/zoneText'
import { steadyTime } from './lib/steadyOrder'
import { nextStep } from './features/problemWords'
import { PageMemory, useRemembered } from './pageMemory'
import { autoReleaseHeadline, useUnknownAutoReleaseStatus } from './features/unknownAutoRelease'
import {
  firmwareLabel, humanizeStatus, isOnlineState, nextStepAfter, normalizedStatus, statusPattern, terminalLinkLabel,
  terminalLinkNeedsAttention, terminalLinkPattern, type StatusPattern,
} from './status'
import type {
  Alert,
  AlertQueueResponse,
  AttendanceEvent,
  Command,
  ConnectionEvent,
  Device,
  DeviceHealth,
  DeviceLog,
  DeviceUser,
  FirmwareCampaign,
  FirmwareRelease,
  FirmwareScopePreview,
  HistoricalIdentityCandidate,
  HistoricalIdentityReport,
  IdentityConflictGroup,
  IdentityConflictReport,
  IdentityIntegrity,
  Overview,
  ReconciliationJob,
  ReconciliationDivergenceDetail,
  ReconciliationDivergenceReveal,
  ReconciliationPreflight,
  ReconciliationScheduler,
  SourceException,
  SourceExceptionList,
  SourceExceptionReveal,
  SourceExceptionTotals,
  TerminalLink,
  RemoveDeviceResult,
  UserCommandResponse,
  UserDeletionJob,
  DashboardRoute,
} from './types'
import { CLASSIC_BASE, LOGO_SRC, newTabOr, rememberUsername, withBase } from './classic'

type View = DashboardRoute
export type DrawerTab = 'overview' | 'logs' | 'alerts' | 'control'
type ToastState = { kind: 'notice' | 'error'; text: string } | null
export type UserDialogState =
  | { mode: 'create' }
  | { mode: 'edit'; user: DeviceUser }
  | { mode: 'delete'; user: DeviceUser }
  | { mode: 'lease'; user: DeviceUser }
  | null
export type IdentityResolutionDialogState = {
  mode: 'resolve' | 'revoke'
  group: IdentityConflictGroup
} | null
export type HistoricalIdentityDialogState = {
  candidate: HistoricalIdentityCandidate
} | null
export type ReconciliationDialogState =
  | { mode: 'start' }
  | { mode: 'control'; job: ReconciliationJob; action: 'pause' | 'resume' | 'cancel' | 'retry' }
  | null

export const terminalCommandStates = new Set(['SUCCEEDED', 'FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED'])
export const drawerTabs: DrawerTab[] = ['overview', 'logs', 'alerts', 'control']
/** The tab named in the address of an open device window; without one it opens on Overview. */
const drawerTabOf = (search: string) => {
  const named = new URLSearchParams(search).get('tab')
  return drawerTabs.find((tab) => tab === named) || 'overview'
}
export { statusPattern } from './status'

export const dateTime = (value?: string | null) =>
  value
    ? new Intl.DateTimeFormat('en-PK', {
        dateStyle: 'medium',
        timeStyle: 'medium',
        timeZone: 'Asia/Karachi',
      }).format(new Date(value))
    : '—'

// Alert sentences from the server carry times like 2026-12-23T07:46:32+00:00; show them as Pakistan time.
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})/g
export const withPktTimes = (text: string) =>
  text.replace(ISO_TIME, (value) => Number.isNaN(Date.parse(value)) ? value : dateTime(value))

// `ahead` is for moments still to come (an expiry, the next try). Anything else has
// already happened: a computer clock up to 5 minutes slow must not turn it into "in 2 minutes".
export const relativeTime = (value?: string | null, ahead = false) => {
  if (!value) return 'Never seen'
  const seconds = Math.round((new Date(value).getTime() - Date.now()) / 1000)
  if (!ahead && seconds > 0 && seconds < 300) return 'now'
  const formatter = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  if (Math.abs(seconds) < 60) return formatter.format(seconds, 'second')
  const minutes = Math.round(seconds / 60)
  if (Math.abs(minutes) < 60) return formatter.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (Math.abs(hours) < 48) return formatter.format(hours, 'hour')
  return formatter.format(Math.round(hours / 24), 'day')
}

/** The end of a temporary access in words. relativeTime() is made for "last seen". */
export const leaseEnded = (expiresAt?: string | null) => Boolean(expiresAt && Date.parse(expiresAt) <= Date.now())
export const leaseEndText = (expiresAt?: string | null, state?: string) => !expiresAt
  // Revoked before the terminal answered: the access may have begun all the same, so do not say it has not.
  ? `${state === 'REVOKING' || state === 'OVERDUE' ? '' : 'Not started yet. '}Waiting for the terminal to confirm.`
  : leaseEnded(expiresAt)
    ? `Time ended ${relativeTime(expiresAt)}. Waiting for the terminal to confirm.`
    : `Expires ${relativeTime(expiresAt, true)}`

export const pktInputToUtc = (value: string) => value ? new Date(`${value}:00+05:00`).toISOString() : ''

// For the middle of a sentence: 'last contact 3 hours ago', 'last contact never'.
export const lastContact = (value?: string | null) => value ? relativeTime(value) : 'never'

export const pktTodayBounds = (now = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now)
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value || ''
  const day = `${value('year')}-${value('month')}-${value('day')}`
  return { from: `${day}T00:00`, to: `${day}T23:59` }
}

export const idempotency = (prefix: string) => {
  const id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`
  return `${prefix}:${id}`
}

export const utf8Length = (value: string) => new TextEncoder().encode(value).length

const utf8Prefix = (value: string, maxBytes: number) => {
  let output = ''
  for (const character of value) {
    if (utf8Length(output + character) > maxBytes) break
    output += character
  }
  return output
}

export function identityConflictText(user: DeviceUser) {
  const matches = user.identity_conflict_members
    .map((member) => `${member.user_id} (UID ${member.uid})`)
    .join(', ')
  const cnic = formatCnic(user.cnic_masked) || 'CNIC not readable'
  if (user.identity_conflict_resolved) {
    return matches
      ? `${cnic} · Verified same employee across user ${matches}`
      : `${cnic} · Verified same-employee terminal alias`
  }
  return matches
    ? `${cnic} · Exact CNIC also encoded on user ${matches} · correction required`
    : `${cnic} · Exact duplicate reported by terminal · correction required`
}

export function buildMachinePreview(
  displayName: string,
  cnic: string,
  shiftWorker: boolean,
  byteLimit = 24,
) {
  const canonical = displayName.trim().replace(/\s+/g, ' ')
  const suffix = `-${shiftWorker ? 'S-' : ''}${cnic}`
  return `${utf8Prefix(canonical, Math.max(0, byteLimit - utf8Length(suffix)))}${suffix}`
}

export function validateUserDraft(values: {
  displayName: string
  cnic: string
  password: string
  userIdOverride?: string
}) {
  if (!values.displayName.trim()) return 'Full name is required.'
  if (!/^\d{13}$/.test(values.cnic)) return 'CNIC must contain exactly 13 digits.'
  if (values.userIdOverride && !/^\d+$/.test(values.userIdOverride)) {
    return 'The optional employee/user ID must be numeric.'
  }
  if (!values.password) return 'Password confirmation is required.'
  return null
}

export const confirmationMatches = (value: string, user: DeviceUser) => {
  const typed = value.trim()
  return Boolean(typed) && (typed === user.display_name || typed === user.user_id)
}

export const bulkDeletionConfirmation = (count: number, machineName: string) =>
  `DELETE ${count} ${count === 1 ? 'USER' : 'USERS'} FROM ${machineName}`

export const statusIcon = {
  confirmed: 'check',
  blocked: 'alert',
  waiting: 'clock',
  notice: 'info',
} as const

export function StatusBadge({
  state,
  live = false,
  pattern: given,
}: {
  state?: string | null
  live?: boolean
  /** Colour of the box around the label, when that says more than the word alone. */
  pattern?: StatusPattern
}) {
  const status = normalizedStatus(state)
  const label = status.replaceAll('_', ' ')
  const pattern = given ?? statusPattern(status)
  return (
    <span className={`status-badge pattern-${pattern}`} data-pattern={pattern} data-state={status} aria-label={`Status: ${label}`} title={humanizeStatus(status)}>
      <Icon name={statusIcon[pattern]} />
      <span>{humanizeStatus(status)}</span>
      {live && status.toUpperCase() !== 'OFFLINE' && <i aria-hidden="true" />}
    </span>
  )
}

// The ESP lifecycle badge and this terminal-link badge are deliberately separate.
export function TerminalLinkBadge({ link }: { link: TerminalLink }) {
  const pattern = terminalLinkPattern(link.state)
  const label = terminalLinkLabel(link.state)
  return (
    <span className={`status-badge terminal-link-badge pattern-${pattern}`} data-pattern={pattern} aria-label={`Terminal link: ${humanizeStatus(link.state)}`} title={link.message || label}>
      <Icon name={statusIcon[pattern]} />
      <span>{label}</span>
    </span>
  )
}

export const showsTerminalLinkBadge = (link?: TerminalLink | null): link is TerminalLink =>
  Boolean(link && !['CONNECTED', 'UNKNOWN'].includes(normalizedStatus(link.state).toUpperCase()))

// Compact elapsed time for reason lines: '37 min', '5 h 12 min', '3 d'.
export function elapsedSince(value?: string | null, now = Date.now()) {
  const started = value ? Date.parse(value) : NaN
  if (!Number.isFinite(started)) return ''
  const minutes = Math.floor(Math.max(0, now - started) / 60_000)
  if (minutes < 1) return 'under 1 min'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`
  return `${Math.floor(hours / 24)} d`
}

// A time at the end of a reason line never breaks between a number and its unit.
const inOnePiece = (elapsed: string) => elapsed.replaceAll(' ', '\u00a0')

export const healthTierPattern = (tier: unknown): StatusPattern => {
  const value = normalizedStatus(tier).toUpperCase()
  return value === 'DEGRADED' ? 'waiting' : value === 'WARNING' ? 'notice' : statusPattern(value)
}

const tierWords: Record<string, string> = { DEGRADED: 'Degraded', WARNING: 'Warning' }

// The list carries a compact primary reason; the detail response carries the
// ordered reasons, so fall back to the first one with the worst tier.
export function primaryHealthReason(health?: DeviceHealth | null) {
  if (!health) return null
  if (health.primary) return health.primary
  const reasons = health.reasons || []
  return reasons.find((reason) => normalizedStatus(reason.tier).toUpperCase() === 'DEGRADED')
    || reasons.find((reason) => normalizedStatus(reason.tier).toUpperCase() === 'WARNING')
    || null
}

export function healthReasonLine(
  reason: { code: string; tier: string | null; message: string; since: string | null; plain_title?: string | null },
  now = Date.now(),
) {
  const tier = normalizedStatus(reason.tier).toUpperCase()
  const prefix = tierWords[tier] || (reason.tier ? humanizeStatus(reason.tier) : '')
  const elapsed = elapsedSince(reason.since, now)
  const message = plainWords(reason.plain_title) || reason.message || humanizeStatus(reason.code)
  return `${prefix ? `${prefix}: ` : ''}${elapsed ? `${message.replace(/\.$/, '')} · ${inOnePiece(elapsed)}` : message}`
}

export function useToast() {
  const [toast, setToast] = useState<ToastState>(null)
  const notice = useCallback((text: string) => setToast({ kind: 'notice', text }), [])
  const error = useCallback((text: string) => setToast({ kind: 'error', text }), [])
  const dismiss = useCallback(() => setToast(null), [])
  return useMemo(() => ({ toast, notice, error, dismiss }), [dismiss, error, notice, toast])
}

/** The message in the corner. The time of an error stands still while the mouse rests on it or the keyboard is on its X. */
export function ToastMessage({ message, onDismiss }: { message: NonNullable<ToastState>; onDismiss: () => void }) {
  const failed = message.kind === 'error'
  const [held, setHeld] = useState(false)
  // A press on a success message closes it a moment later, so that the second
  // press of a double click does not reach a button that lies under it.
  const [pressed, setPressed] = useState<ToastState>(null)
  const leaving = pressed === message
  useEffect(() => {
    if (failed && held) return
    // The longer the text, the longer it stays.
    const time = leaving ? 300 : Math.min(20_000, Math.max(failed ? 8000 : 5000, message.text.length * 70))
    const timeout = window.setTimeout(onDismiss, time)
    return () => window.clearTimeout(timeout)
  }, [failed, held, leaving, message, onDismiss])
  return (
    <div
      className={`toast pattern-${failed ? 'blocked' : 'confirmed'}${leaving ? ' is-leaving' : ''}`}
      role={failed ? 'alert' : 'status'}
      aria-live={failed ? 'assertive' : 'polite'}
      onPointerEnter={(event) => { if (event.pointerType === 'mouse') setHeld(true) }}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      onClick={failed ? undefined : () => setPressed(message)}
    >
      <Icon name={failed ? 'alert' : 'check'} />
      <span>{message.text}</span>
      <button type="button" className="icon-button" onClick={onDismiss} aria-label="Dismiss notification"><Icon name="x" /></button>
    </div>
  )
}

// The second press of a double click must not reach what lies under a window that has just opened or closed.
const SECOND_PRESS_MS = 600
let windowClosedAt = -SECOND_PRESS_MS
const isSecondPress = (since: number) => performance.now() - since < SECOND_PRESS_MS
/** Keeps a button grey until a double click is over: its second press must not reach what stands at the same place next. */
export const doubleClickOver = () => new Promise<void>((resolve) => window.setTimeout(resolve, SECOND_PRESS_MS))
// The menu and "Sign out" hold back only a press at the spot of the press before it: a press somewhere else is meant.
const SAME_SPOT_PX = 40
let lastPresses: Array<{ x: number; y: number }> = []
document.addEventListener('pointerdown', (event) => { lastPresses = [...lastPresses.slice(-1), { x: event.clientX, y: event.clientY }] }, true)
const reachedBehindWindow = () => {
  const [before, now] = lastPresses
  return isSecondPress(windowClosedAt) && (!now || Math.hypot(now.x - before.x, now.y - before.y) < SAME_SPOT_PX)
}

let modalLockDepth = 0
let lockedWorkspace: HTMLElement | null = null
let lockedWorkspaceOverflow = ''
let lockedWorkspaceScrollTop = 0
let rootAriaHidden: string | null = null
let rootWasInert = false

function lockApplicationForModal() {
  const root = document.getElementById('root')
  if (modalLockDepth === 0) {
    windowClosedAt = -SECOND_PRESS_MS
    lockedWorkspace = document.querySelector<HTMLElement>('.app-workspace')
    lockedWorkspaceOverflow = lockedWorkspace?.style.overflow || ''
    lockedWorkspaceScrollTop = lockedWorkspace?.scrollTop || 0
    if (lockedWorkspace) lockedWorkspace.style.overflow = 'hidden'
    if (root) {
      rootAriaHidden = root.getAttribute('aria-hidden')
      rootWasInert = root.hasAttribute('inert')
      root.setAttribute('aria-hidden', 'true')
      root.setAttribute('inert', '')
    }
  }
  modalLockDepth += 1
  return () => {
    modalLockDepth = Math.max(0, modalLockDepth - 1)
    if (modalLockDepth > 0) return
    if (lockedWorkspace) {
      lockedWorkspace.style.overflow = lockedWorkspaceOverflow
      lockedWorkspace.scrollTop = lockedWorkspaceScrollTop
    }
    if (root) {
      if (rootAriaHidden === null) root.removeAttribute('aria-hidden')
      else root.setAttribute('aria-hidden', rootAriaHidden)
      if (!rootWasInert) root.removeAttribute('inert')
    }
    lockedWorkspace = null
    windowClosedAt = performance.now()
  }
}

// Open dialogs, innermost last: a dialog opened from another one (for example
// an operator action inside the device drawer) owns Escape and the focus trap.
const openDialogs: symbol[] = []

// Tab leaves a row of round choices as a whole, so each of them counts as the end of the window.
const sameChoice = (here: Element | null, last: HTMLElement) =>
  here instanceof HTMLInputElement && last instanceof HTMLInputElement
  && here.type === 'radio' && last.type === 'radio' && here.name === last.name

export function Dialog({
  titleId,
  title,
  description,
  onClose,
  children,
  className = '',
  returnFocusRef,
}: {
  titleId: string
  title: string
  description?: string
  onClose: () => void
  children: ReactNode
  className?: string
  returnFocusRef?: RefObject<HTMLElement | null>
}) {
  const panel = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const openedAt = useRef(0)
  // Set once something is typed or ticked in this window: a press beside it then no longer closes it.
  // A password alone does not count: the browser often fills it in by itself.
  const edited = useRef(false)
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const releaseModalLock = lockApplicationForModal()
    const token = Symbol('dialog')
    openDialogs.push(token)
    openedAt.current = performance.now()
    const node = panel.current
    const focusable = () =>
      Array.from(
        node?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
        ) || [],
      )
    const focusFrame = window.requestAnimationFrame(() => {
      // On a computer the first empty text box in sight is ready for typing. Phones keep the X, so no keyboard jumps up.
      // While a list above the boxes still loads (data-loading), the X keeps it too: the box would slide out of sight.
      const box = window.matchMedia?.('(pointer: fine)').matches && !node?.querySelector('.dialog-body [data-loading]')
        ? Array.from(node?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
            '.dialog-body input:not([type=checkbox]):not([type=radio]):not([type=file]), .dialog-body textarea',
          ) || []).find((field) => {
            if (field.disabled || field.readOnly || field.value) return false
            const { left, top, width, height } = field.getBoundingClientRect()
            return document.elementFromPoint(left + width / 2, top + height / 2) === field
          })
        : undefined
      ;(box || focusable()[0])?.focus({ preventScroll: true })
    })
    const handle = (event: KeyboardEvent) => {
      if (openDialogs[openDialogs.length - 1] !== token) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
      }
      if (event.key === 'Tab') {
        const items = focusable()
        if (!items.length) return
        const first = items[0]
        const last = items[items.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && (document.activeElement === last || sameChoice(document.activeElement, last))) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', handle)
    const stopBack = closeOnPhoneBack(() => {
      if (openDialogs[openDialogs.length - 1] === token) closeRef.current()
    })
    // A refusal appears at the end of the window, often behind its button bar: bring it into view.
    const refusals = new MutationObserver((changes) => {
      for (const change of changes) {
        // A second refusal often only changes the words of the message that is already there.
        const places: Array<Node | null> = change.type === 'characterData' ? [change.target.parentElement] : Array.from(change.addedNodes)
        for (const place of places) {
          if (!(place instanceof HTMLElement)) continue
          const message = place.closest<HTMLElement>('[role="alert"]') || place.querySelector<HTMLElement>('[role="alert"]')
          if (message?.closest('.dialog-body')) message.scrollIntoView?.({ block: 'center' })
        }
      }
    })
    if (node) refusals.observe(node, { childList: true, characterData: true, subtree: true })
    return () => {
      stopBack()
      refusals.disconnect()
      const position = openDialogs.indexOf(token)
      if (position >= 0) openDialogs.splice(position, 1)
      window.cancelAnimationFrame(focusFrame)
      document.removeEventListener('keydown', handle)
      releaseModalLock()
      ;(returnFocusRef?.current || previous)?.focus()
    }
  }, [returnFocusRef])
  return createPortal(
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault() // the typing place stays where it is
        if (!isSecondPress(openedAt.current) && !edited.current) onClose()
      }}
    >
      <div
        ref={panel}
        onInput={(event) => {
          const field = event.target as HTMLInputElement
          if (field.type !== 'password' && panel.current?.contains(field)) edited.current = true
        }}
        onClickCapture={(event) => {
          // While sending, the pressed button gets shorter words: keep its width, so Cancel beside it does not jump.
          const button = event.target instanceof Element ? event.target.closest<HTMLElement>('.dialog-actions .button') : null
          if (button && window.innerWidth > 520) button.style.minWidth = `${button.offsetWidth}px`
        }}
        className={`dialog-panel ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? `${titleId}-description` : undefined}
      >
        <header className="dialog-header">
          <div>
            <h2 id={titleId}>{title}</h2>
            {description && <p id={`${titleId}-description`}>{description}</p>}
          </div>
          <button className="icon-button" type="button" onClick={onClose} aria-label="Close dialog">
            <Icon name="x" />
          </button>
        </header>
        {children}
      </div>
    </div>,
    document.getElementById('overlay-root') || document.body,
  )
}

/** One quiet line in a button bar: the first thing that is still missing. Empty when nothing is missing. */
export function StillNeeded({ list }: { list: Array<string | false | null | undefined> }) {
  const text = list.find(Boolean) || ''
  // A line that counts letters or digits is not read aloud: it would be spoken again at every key.
  return <p className="actions-hint" aria-live={/ \d+ (more letter|of 13 digits)/.test(text) ? 'off' : 'polite'}>{text}</p>
}

export const reasonGap = (text: string, min = 10) => {
  const missing = min - text.trim().length
  return missing > 0 && `The reason needs ${missing} more letter${missing === 1 ? '' : 's'}.`
}

const Login = lazy(() => import('./features/Login'))
const FleetMap = lazy(() => import('./features/FleetMap').then((module) => ({ default: module.FleetMap })))

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <header className="page-header">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {action}
    </header>
  )
}

export type MetricTone = 'neutral' | 'positive' | 'warning' | 'critical'

export function Metric({ label, value, detail, icon, tone = 'neutral', title, onClick }: { label: string; value: string | number; detail: string; icon: Parameters<typeof Icon>[0]['name']; tone?: MetricTone; title?: string; onClick?: () => void }) {
  const content = <div>
      <p><Icon name={icon} />{label}</p>
      <strong>{typeof value === 'number' ? value.toLocaleString() : value}</strong>
      <small>{detail}</small>
    </div>
  return onClick
    ? <button type="button" className={`metric-card metric-${tone} metric-link`} title={title} onClick={onClick} aria-label={`${label}: ${value}. ${detail}`}>{content}</button>
    : <article className={`metric-card metric-${tone}`} title={title}>{content}</article>
}

// The server may serve cached overview metrics; say how old they are. Older
// backends omit the field and nothing is shown.
export function metricsTime(overview: Overview) {
  return formatMetricsTime(overview.metrics_computed_at)
}

// Availability is only calm when nearly every connector is online.
export const availabilityTone = (percent: number, total: number): MetricTone =>
  !total ? 'neutral' : percent >= 95 ? 'positive' : percent >= 80 ? 'warning' : 'critical'

// The owner's automatic release of held punches (CNIC on synced user), at a glance. It
// polls its own small status (saved counts only) and hides for non-admins.
function UnknownReleaseMetric({ onOpen }: { onOpen: () => void }) {
  const { data, errorUpdateCount } = useUnknownAutoReleaseStatus(true)
  if (data === null) return null
  // The box keeps its place while its answer is on the way, so the others do not jump aside.
  // After a failure the words stay until an answer comes, also while ADD asks again every few seconds.
  if (!data) return <Metric label="Automatic release" value="—" detail={errorUpdateCount ? 'Not available right now' : 'Loading…'} icon="refresh" />
  const headline = autoReleaseHeadline(data)
  return <Metric label="Automatic release" value={headline.value} detail={headline.detail} icon="refresh" tone={headline.tone} onClick={onOpen} />
}

const nameOrder = new Intl.Collator(undefined, { numeric: true })
const byName = (left: Device, right: Device) => nameOrder.compare(left.display_name, right.display_name)
// Worst first. A state this screen does not know stands with the devices being set up.
const STATE_ORDER = ['QUARANTINED_DUPLICATE_SERIAL', 'OFFLINE', 'DEGRADED', 'FLAPPING', 'ONBOARDING', 'ONLINE_WITH_WARNINGS', 'ONLINE']
const stateRank = (state: string) => { const at = STATE_ORDER.indexOf(state); return at < 0 ? STATE_ORDER.indexOf('ONBOARDING') : at }

export type FleetLoadError = { devices?: string; overview?: string }

const RemovedDevices = lazy(() => import('./features/RemovedDevices').then((module) => ({ default: module.RemovedDevices })))

function FleetView({
  devices,
  overview,
  loading,
  error = {},
  onRetry,
  toast,
  onInspect,
  onManageUsers,
  onNavigateAlerts,
  onNavigateReconciliation,
  onNavigateUnknownRelease,
}: {
  devices: Device[]
  /** Null until the first overview response arrives. */
  overview: Overview | null
  loading: boolean
  error?: FleetLoadError
  onRetry: () => Promise<void>
  toast: Pick<ReturnType<typeof useToast>, 'notice' | 'error'>
  onInspect: (device: Device) => void
  onManageUsers: (device: Device) => void
  onNavigateAlerts: () => void
  onNavigateReconciliation: () => void
  onNavigateUnknownRelease: () => void
}) {
  const [query, setQuery] = useRemembered('fleet.query', '')
  const [filter, setFilter] = useRemembered('fleet.filter', 'ALL')
  const [sort, setSort] = useRemembered<'name' | 'last-contact' | 'state'>('fleet.sort', 'last-contact')
  const [mode, setMode] = useRemembered<'map' | 'list'>('fleet.mode', 'map')
  const [inventory, setInventory] = useRemembered<'fleet' | 'spares' | 'removed'>('fleet.inventory', 'fleet')
  const devicesPanel = useRef<HTMLElement>(null)
  const [retrying, setRetrying] = useState(false)
  const retry = async () => {
    setRetrying(true)
    try { await onRetry() } finally { setRetrying(false) }
  }
  const activeDevices = devices.filter((device) => !device.is_spare)
  const spareDevices = devices.filter((device) => device.is_spare)
  const inventoryDevices = inventory === 'fleet' ? activeDevices : inventory === 'spares' ? spareDevices : []
  const activeCounts = countDevicesAndBackups(activeDevices)
  const needle = query.trim().toLowerCase()
  // Online with warnings is still online. A terminal link that is down needs
  // attention even while the ESP itself is online.
  const terminalDown = (device: Device) => terminalLinkNeedsAttention(device.terminal_link?.state)
  const matchesState = (device: Device) => inventory === 'spares' || filter === 'ALL'
    || (filter === 'ATTENTION' ? !isOnlineState(device.state) || terminalDown(device)
      : filter === 'TERMINAL_LINK_DOWN' ? terminalDown(device)
        : filter === 'RUNNING_ON_BACKUP' ? runningOnBackup(device, devices)
          : device.state === filter)
  const matchesSearch = (device: Device) => deviceMatches(device, query)
  // Devices heard within the last two minutes keep their places, so no row slides under the mouse.
  const contact = steadyTime(inventoryDevices, (device) => device.last_seen_at, 120_000)
  const sorted = inventoryDevices.filter(
    (device) => matchesState(device) && matchesSearch(device),
  ).sort((left, right) => sort === 'name'
    ? byName(left, right)
    : sort === 'state'
      ? stateRank(left.state) - stateRank(right.state) || byName(left, right)
      : contact(right) - contact(left) || byName(left, right))
  // Each backup sits directly after its main device, whatever the sort.
  const shown = orderWithBackups(sorted)
  // The device may have been moved to Spares: say so instead of only "no devices".
  const spareMatches = inventory === 'fleet' && needle && !shown.length ? spareDevices.filter(matchesSearch).length : 0
  const spareNote = !spareMatches ? '' : spareMatches === 1 ? '1 matching device is in Spares.' : `${spareMatches} matching devices are in Spares.`
  // Server counts: total, online and offline do not include backups.
  const total = overview?.total ?? 0
  const withWarnings = overview?.online_with_warnings || 0
  const online = (overview?.online || 0) + withWarnings
  // The status page counts a place as online while its attendance arrives, also through its backup.
  const publicKnown = activeDevices.some((device) => device.public_status)
  const publicOnline = activeDevices.filter((device) => !isBackup(device)
    && [device, ...backupsOf(device, activeDevices)].some((row) => row.public_status?.status === 'online')).length
  const availability = total ? Math.round((online / total) * 100) : 0
  const attention =
    (overview?.offline || 0) +
    (overview?.degraded || 0) +
    (overview?.flapping || 0) +
    (overview?.quarantined_duplicate_serial || 0)
  const terminalAttention = overview?.terminal_attention || 0
  // Acknowledged alerts stay OPEN; the queue counts only those still needing action.
  const needsAction = overview ? overview.open_unacknowledged_alerts ?? overview.open_alerts : 0
  // Online boxes whose terminal link is down; the degraded and offline ones are already counted in attention.
  const terminalOnly = activeDevices.filter((device) => !isBackup(device) && isOnlineState(device.state) && terminalDown(device)).length
  const shownCounts = countDevicesAndBackups(shown)
  const inventoryCounts = countDevicesAndBackups(inventoryDevices)
  // The choice “Online” lists only devices without a warning; say how many more are online.
  const moreOnline = inventory === 'fleet' && filter === 'ONLINE'
    ? activeDevices.filter((device) => !isBackup(device) && device.state === 'ONLINE_WITH_WARNINGS' && matchesSearch(device)).length
    : 0
  const delivery = overview?.ords_delivery
  const recovery = overview?.attendance_recovery?.delivery
  // Red only when a live punch has waited more than 15 minutes; held punches and old history may be old by design.
  const sendingLate = Boolean(delivery?.oldest_live_waiting_at
    && +new Date(overview?.metrics_computed_at || Date.now()) - +new Date(delivery.oldest_live_waiting_at) > 15 * 60_000)
  const waitingToSend = (delivery?.pending ?? 0) + (delivery?.retrying ?? 0) + (delivery?.in_flight ?? 0)
  const metricsAsOf = overview ? metricsTime(overview) : null
  const backupsTotal = overview?.backups_total ?? activeCounts.backups
  const backupsOnline = overview?.backups_online
  // Counted with the rule of the list, so the box and the list it opens always show the same sites.
  const sitesOnBackup = overview ? activeDevices.filter((device) => runningOnBackup(device, devices)).length : 0
  // Until the first overview arrives (or while it fails) the tiles show a
  // dash instead of made-up zeros.
  const metricsPending = !overview
  // The live counts can come before the delivery figures.
  const deliveryPending = !delivery
  const pendingDetail = error.overview ? 'Metrics unavailable · use Try again below' : 'Loading…'
  const devicesFailed = Boolean(error.devices) && !devices.length
  // Before the first answer, and after a failed first load, the number of devices is not known: never show 0.
  const countsUnknown = !devices.length && (loading || devicesFailed)
  // Look again when the numbers arrive: they push the tabs to the right.
  const inventoryStrip = useShownTab(`${inventory} ${countsUnknown}`)
  const filtered = inventory !== 'removed' && (Boolean(needle) || (inventory === 'fleet' && filter !== 'ALL'))
  const clearFilters = () => { setQuery(''); setFilter('ALL') }
  // The tile counts the whole fleet, so an old search must not hide devices. On a phone or a low
  // window the list opens below the visible part: bring it into view, as the Users page does.
  const showState = (state: string) => {
    setInventory('fleet')
    setQuery('')
    setFilter(state)
    setMode('list')
    window.requestAnimationFrame(() => {
      const list = devicesPanel.current?.querySelector('.device-list')
      if (list && list.getBoundingClientRect().top > window.innerHeight - 170) devicesPanel.current?.scrollIntoView?.({ block: 'start' })
    })
  }
  const showAttention = () => showState('ATTENTION')
  const spareHint = 'When a spare is in use at a zone, open it and press “Return to active fleet”. Until then ADD does not report its problems.'
  return (
    <>
      <PageHeader
        title={inventory === 'fleet' ? 'Fleet' : inventory === 'spares' ? 'Spare device inventory' : 'Removed devices'}
        description={inventory === 'fleet'
          ? 'Live health of every Zone Lite connector and its attendance terminal.'
          : inventory === 'spares'
            ? 'Reserve devices, kept apart from fleet health, outages, and the operations queue.'
            : 'Boards taken out of ADD. Their attendance and history are kept, and they can be restored.'}
        action={inventory === 'fleet' && metricsAsOf
          ? <span className="fleet-toolbar-note" title="Time the server computed these fleet metrics"><Icon name="clock" /> Metrics as of {metricsAsOf}</span>
          : undefined}
      />
      <div ref={inventoryStrip} className="section-tabs fleet-inventory-tabs" role="tablist" aria-label="Device inventory" onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return
        const order = ['fleet', 'spares', 'removed'] as const
        const at = order.indexOf(inventory)
        const next = event.key === 'ArrowRight' ? (at + 1) % 3 : event.key === 'ArrowLeft' ? (at + 2) % 3 : event.key === 'Home' ? 0 : event.key === 'End' ? 2 : -1
        if (next < 0) return
        event.preventDefault()
        setInventory(order[next])
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
      }}>
        <button role="tab" aria-selected={inventory === 'fleet'} className={inventory === 'fleet' ? 'active' : ''} onClick={() => setInventory('fleet')}><Icon name="grid" /> <span className="tab-word" data-word="Active fleet">Active fleet</span> <span className="tab-count">{countsUnknown ? '—' : <><span className="tab-count-long">{devicesAndBackupsLabel(activeCounts.devices, activeCounts.backups)}</span><span className="tab-count-short" aria-hidden="true">{activeCounts.devices}{activeCounts.backups ? ` + ${activeCounts.backups}` : ''}</span></>}</span></button>
        <button role="tab" aria-selected={inventory === 'spares'} className={inventory === 'spares' ? 'active' : ''} onClick={() => setInventory('spares')}><Icon name="server" /> <span className="tab-word" data-word="Spares">Spares</span> <span className="tab-count">{countsUnknown ? '—' : spareDevices.length}</span></button>
        <button role="tab" aria-selected={inventory === 'removed'} className={inventory === 'removed' ? 'active' : ''} onClick={() => setInventory('removed')}><Icon name="trash" /> <span className="tab-word" data-word="Removed">Removed</span></button>
      </div>
      {inventory === 'removed' ? <Suspense fallback={<WorkspaceLoading label="Opening removed devices" />}><RemovedDevices toast={toast} onRestored={onRetry} fleetSize={devices.length} /></Suspense> : <>
      {inventory === 'fleet' ? <section className="metric-grid level-metrics" aria-label="Fleet key indicators">
        <Metric label="Fleet availability" value={metricsPending ? '—' : `${availability}%`} detail={metricsPending ? pendingDetail : `${online} of ${total} online${withWarnings ? ` (${withWarnings} with warnings)` : ''}${publicKnown ? ` · ${publicOnline} on status page` : ''}${backupsTotal ? ` · ${backupsTotal} backup${backupsTotal === 1 ? '' : 's'}${backupsOnline != null ? `, ${backupsOnline} online` : ''}` : ''}`} icon="pulse" tone={metricsPending ? 'neutral' : availabilityTone(availability, total)} title="Fleet counts devices whose ESP works. The status page counts devices whose attendance reaches ADD." onClick={!metricsPending && (attention || terminalAttention || online < total) ? showAttention : undefined} />
        {sitesOnBackup > 0 && <Metric label="Sites running on backup" value={sitesOnBackup} detail="Main device offline; its backup is still sending attendance" icon="server" tone="warning" onClick={() => showState('RUNNING_ON_BACKUP')} />}
        <Metric label="Operations queue" value={metricsPending ? '—' : needsAction} detail={metricsPending ? pendingDetail : `${needsAction === 1 ? 'alert' : 'alerts'} · ${attention} device${attention === 1 ? '' : 's'} degraded or offline${terminalOnly ? ` · ${terminalOnly} more link${terminalOnly === 1 ? '' : 's'} down` : ''}`} icon="alert" tone={needsAction ? 'warning' : 'neutral'} onClick={onNavigateAlerts} />
        <Metric
          label="ORDS delivery queue"
          value={deliveryPending ? '—' : delivery?.backlog ?? 0}
          detail={deliveryPending ? pendingDetail : `${waitingToSend.toLocaleString()} waiting${delivery?.retrying ? `, ${delivery.retrying.toLocaleString()} retrying` : ''} · ${(delivery?.blocked_identity ?? 0).toLocaleString()} identity blocked · ${(delivery?.quarantined ?? 0).toLocaleString()} quarantined`}
          icon="clock"
          tone={sendingLate ? 'critical' : 'neutral'}
        />
        <Metric
          label="Attendance recovery"
          value={deliveryPending ? '—' : recovery?.safe_retryable ?? 0}
          detail={deliveryPending ? pendingDetail : `waiting · ${(recovery?.identity_held ?? 0).toLocaleString()} held for identity · ${(recovery?.permanent_review ?? 0).toLocaleString()} for review`}
          icon="refresh"
          tone={sendingLate || (recovery?.missing_outbox ?? 0) > 0 || (recovery?.stale_in_flight ?? 0) > 0 ? 'warning' : 'neutral'}
          onClick={onNavigateReconciliation}
        />
        <UnknownReleaseMetric onOpen={onNavigateUnknownRelease} />
        <Metric label="Enrollment leases" value={metricsPending ? '—' : overview.active_leases} detail={overview?.active_lease_devices?.length ? `Temporary access on ${overview.active_lease_devices.slice(0, 2).join(', ')}${overview.active_lease_devices.length > 2 ? ' and more' : ''}` : 'Temporary administrator access'} icon="shield" />
      </section> : <section className="spare-inventory-banner" aria-label="Spare inventory monitoring policy">
        <span className="spare-inventory-icon"><Icon name="shield" /></span>
        <div><h2>Ready when the active fleet needs a replacement</h2><p>Spare devices keep their telemetry and management access, but their offline state and alerts do not affect fleet availability or the operations queue.</p></div>
        <div className="spare-inventory-count"><strong>{countsUnknown ? '—' : spareDevices.length}</strong><span>Spare device{spareDevices.length === 1 ? '' : 's'}</span></div>
      </section>}
      {(error.devices || error.overview) && !devicesFailed && <div className="message pattern-waiting fleet-load-error" role="alert">
        <Icon name="alert" />
        <div><strong>{error.devices ? 'Showing the last loaded devices. The latest refresh failed.' : !overview ? 'Fleet metrics could not be loaded.' : deliveryPending ? 'Some numbers could not be loaded.' : 'Showing the last loaded numbers. The latest refresh failed.'}</strong><p>{error.devices || error.overview}</p></div>
        <button type="button" className="button secondary small" disabled={retrying} onClick={() => void retry()}>{retrying ? 'Trying…' : 'Try again'}</button>
      </div>}
      <section className="panel" ref={devicesPanel}>
        <header className="panel-header">
          <div>
            <h2>{inventory === 'fleet' ? 'Devices' : 'Spare devices'}</h2>
            <p>{countsUnknown ? (devicesFailed ? 'Not available · use Try again below' : 'Loading devices…') : filtered ? `${shownCounts.devices} of ${inventoryCounts.devices} device${inventoryCounts.devices === 1 ? '' : 's'}${shownCounts.backups ? ` · ${shownCounts.backups} backup${shownCounts.backups === 1 ? '' : 's'}` : ''} shown${moreOnline ? ` · ${moreOnline} more ${moreOnline === 1 ? 'is' : 'are'} online with warnings` : ''}${inventory === 'spares' ? ` · ${spareHint}` : ''}` : inventory === 'fleet' ? `${devicesAndBackupsLabel(activeCounts.devices, activeCounts.backups)} · open a device for live logs and controls` : spareHint}</p>
          </div>
          <div className="fleet-panel-actions">
            {inventory === 'fleet' && <span className="fleet-toolbar-note"><Icon name="shield" /> Secure auto-onboarding enabled</span>}
            {inventory === 'fleet' && <div className="segmented-control fleet-view-toggle" role="group" aria-label="Fleet view">
              <button type="button" className={mode === 'map' ? 'active' : ''} aria-pressed={mode === 'map'} onClick={() => setMode('map')}><Icon name="map" /> Map</button>
              <button type="button" className={mode === 'list' ? 'active' : ''} aria-pressed={mode === 'list'} onClick={() => setMode('list')}><Icon name="list" /> List</button>
            </div>}
          </div>
        </header>
        <div className="toolbar">
          <label className="search-field">
            <span className="sr-only">{inventory === 'fleet' ? 'Search active fleet' : 'Search spare devices'}</span>
            <Icon name="search" />
            <input
              type="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
              placeholder={inventory === 'fleet' ? 'Search name, zone, MAC, or serial' : 'Search spare devices'}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {inventory === 'fleet' && <label>
            <span className="sr-only">Filter by state</span>
            <select value={filter} onChange={(event) => setFilter(event.target.value)}>
              <option value="ALL">All states</option>
              <option value="ATTENTION">Needs attention</option>
              <option value="ONLINE">Online</option>
              <option value="ONLINE_WITH_WARNINGS">Online with warnings</option>
              <option value="DEGRADED">Degraded</option>
              <option value="OFFLINE">Offline</option>
              <option value="ONBOARDING">Onboarding</option>
              <option value="QUARANTINED_DUPLICATE_SERIAL">Quarantined</option>
              <option value="TERMINAL_LINK_DOWN">Terminal link down</option>
              {(sitesOnBackup > 0 || filter === 'RUNNING_ON_BACKUP') && <option value="RUNNING_ON_BACKUP">Running on backup</option>}
            </select>
          </label>}
          <label><span className="sr-only">Sort fleet</span><select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}><option value="last-contact">Newest contact first</option><option value="name">Device name</option><option value="state">Operational state</option></select></label>
        </div>
        {devicesFailed ? (
          <div className="empty-state" role="alert">
            <Icon name="alert" />
            <h3>Could not load devices</h3>
            <p>{error.devices}</p>
            <button type="button" className="button secondary small" disabled={retrying} onClick={() => void retry()}>{retrying ? 'Trying…' : 'Try again'}</button>
          </div>
        ) : inventory === 'fleet' && mode === 'map' ? (
          <Suspense fallback={<div className="fleet-map-fallback" role="status"><Icon name="refresh" /> Preparing national map…</div>}>
            <FleetMap
              devices={shown}
              allDevices={activeDevices}
              filtered={filtered}
              spareNote={spareNote}
              loading={loading && !devices.length}
              onInspect={onInspect}
              onManageUsers={onManageUsers}
              formatRelativeTime={relativeTime}
            />
          </Suspense>
        ) : (
          <div className="device-list" aria-busy={loading}>
            {loading && !shown.length && <div className="empty-state is-loading" role="status"><Icon name="refresh" /><h3>Loading live fleet…</h3></div>}
            {shown.length > 0 && <div className="device-list-head" aria-hidden="true"><span>Device</span><span>Terminal</span><span>Activity</span><span>Firmware</span><span>Status</span></div>}
            {shown.map((device) => {
              const primary = !device.is_spare && device.health?.mode === 'ENFORCED' ? primaryHealthReason(device.health) : null
              const reason = offlineReason(device)
              const backup = isBackup(device)
              const backups = backup ? [] : backupsOf(device, devices)
              const onBackup = !device.is_spare && runningOnBackup(device, devices)
              const cardPattern = device.is_spare ? 'notice' : onBackup ? 'waiting' : statusPattern(device.state)
              return <article className={`device-card ${device.is_spare ? 'spare-device-card' : ''} ${backup ? 'is-backup' : ''} pattern-${cardPattern}`} key={device.connector_id}>
                <button className="device-card-main" {...newTabOr(routePath('fleet', device.connector_id), () => onInspect(device))} aria-label={`Inspect ${device.display_name}`} aria-describedby={`state-${device.connector_id}${reason || primary ? ` why-${device.connector_id}` : ''}`}>
                  <span className="device-identity">
                    <strong>{device.display_name}{backup && <span className="device-chip">Backup</span>}</strong>
                    <small>{zoneBeside(device.display_name, device.zone_id) && `${device.zone_id} · `}{device.hardware_id}</small>
                    {backups.map((row) => <small key={row.connector_id} className="device-backup-line">Backup: {row.display_name} · {stateWord(row)}</small>)}
                  </span>
                  <span className="device-terminal" title={[device.zkt?.model, device.zkt?.ip_address, device.zkt?.serial].filter(Boolean).join(' · ') || undefined}><strong>{device.zkt?.model || (device.firmware_family === 'hikvision' ? 'Hikvision terminal' : 'Awaiting terminal')}</strong><small>{[device.zkt?.ip_address, device.zkt?.serial].filter(Boolean).join(' · ') || 'Identity pending'}</small></span>
                  <span className="device-activity" title={device.is_spare ? undefined : deviceActivity(device)}><strong>{device.is_spare ? ((device.connected || isOnlineState(device.state)) ? 'Online now' : 'Reserve inventory') : deviceActivity(device)}</strong><small>{relativeTime(device.last_seen_at)}</small></span>
                  <span className="device-firmware"><strong>{device.firmware_version ? firmwareLabel(device.firmware_version) : 'Firmware unknown'}</strong><small>{!device.ota_capable ? 'Manual updates' : ['OTA_BLOCKED', 'ROLLBACK_REQUIRED'].includes(device.ota_state || '') ? 'Last update failed' : normalizedStatus(device.state).toUpperCase() === 'OFFLINE' && (device.ota_state || 'OTA_READY') === 'OTA_READY' ? 'Last known version' : humanizeStatus(device.ota_state || 'OTA_READY')}</small></span>
                  <span className="device-status-stack" id={`state-${device.connector_id}`}>
                    <StatusBadge state={device.is_spare ? 'SPARE' : onBackup ? 'RUNNING_ON_BACKUP' : device.state} live={!device.is_spare && device.connected} />
                    {!device.is_spare && showsTerminalLinkBadge(device.terminal_link) && <TerminalLinkBadge link={device.terminal_link} />}
                  </span>
                  <Icon name="chevron" />
                  {(reason || primary) && <span id={`why-${device.connector_id}`} className={`device-health-line pattern-${reason ? 'blocked' : healthTierPattern(primary!.tier)}`} title={primary ? [reason && plainWords(primary.plain_title), plainWords(primary.plain_detail), nextStep(primary), `${primary.code}: ${primary.message}`].filter(Boolean).join('\n') : undefined}>{reason ? [`${reason.heading}. ${reason.sentence.replace(/\.$/, '')}`, inOnePiece(elapsedSince(reason.since))].filter(Boolean).join(' · ') : healthReasonLine(primary!)}</span>}
                </button>
                <div className="device-card-actions">
                  {!backup && <button className="icon-button" onClick={() => onManageUsers(device)} aria-label={`Manage users on ${device.display_name}`} title="Manage users"><Icon name="users" /><small>Users</small></button>}
                </div>
              </article>
            })}
            {!loading && !shown.length && (
              <div className="empty-state">
                <Icon name={filtered ? 'search' : 'server'} />
                <h3>{inventoryDevices.length ? 'No devices match these filters' : inventory === 'spares' ? 'No spare devices yet' : 'Waiting for the first device'}</h3>
                <p>{inventoryDevices.length ? (inventory === 'spares' ? 'Try a different search.' : spareNote || 'Try a different search or state.') : inventory === 'spares' ? 'Open any active device and move it to spare inventory when it is taken out of service.' : 'A securely flashed Zone Lite ESP appears here automatically after signed onboarding.'}</p>
                {filtered && inventoryDevices.length > 0 && <button type="button" className="button secondary small" onClick={clearFilters}>Clear filters</button>}
              </div>
            )}
          </div>
        )}
      </section>
      </>}
    </>
  )
}

// Changes of a person. ADD drops them when the machine cannot be reached in time.
export const USER_CHANGES = new Set(['CREATE_USER', 'UPDATE_USER', 'DELETE_USER', 'GRANT_TEMP_ADMIN'])

/**
 * What became of a request whose time ran out. The box and the short message
 * use the same words: never sent means that nothing was done; sent means that
 * the machine may still have done it.
 */
export function outOfTimeText(command: Command) {
  const type = normalizedStatus(command.type)
  if (!command.dispatched_at) {
    if (!USER_CHANGES.has(type)) return 'The machine could not be reached in time. Nothing was done.'
    return 'The machine could not be reached in time, so ADD dropped this change. Nothing was changed on the machine. Do it again when it is online.'
  }
  if (USER_CHANGES.has(type)) return 'The machine did not confirm in time, so ADD stopped. Check the person in the list and do it again if needed.'
  if (type === 'REFRESH_USERS') return 'The machine did not answer in time. The list can still arrive. Try again only if it has not come after some minutes.'
  return 'The machine did not answer in time. Check the machine before you try again.'
}

// What the box says about a change. The first line that fits wins.
function commandNote(command: Command) {
  const status = normalizedStatus(command.status)
  const reference = `Reference ${command.command_id.slice(0, 8)}`
  // A cancelled request never ran (server and ESP both check that), so this is always true.
  if (['CANCELLED', 'CANCELED'].includes(status)) return `Nothing was changed on the machine. ${reference}`
  if (command.error_code === 'COMMAND_EXPIRED') return outOfTimeText(command)
  const reason = command.error_message || (command.error_code ? humanizeStatus(command.error_code) : '')
  if (['WAITING_FOR_DEVICE', 'WAITING_FOR_ZKT'].includes(status)) {
    const why = status === 'WAITING_FOR_DEVICE' ? 'The machine is offline.' : reason || 'The machine does not answer.'
    const until = command.expires_at ? `ADD tries until ${dateTime(command.expires_at)}, then it stops trying.` : ''
    return [/[.!?]$/.test(why) ? why : `${why}.`, 'ADD has saved this request.', until].filter(Boolean).join(' ')
  }
  // The server keeps the last error of an order until the order ends.
  if (reason && ['QUEUED', 'DISPATCHED', 'ACKNOWLEDGED', 'RUNNING'].includes(status)) return 'There was a problem before. ADD is trying again now.'
  if (reason) return reason
  if (status === 'ACKNOWLEDGED') return 'The machine has received the order. It is not finished yet.'
  if (status === 'SUCCEEDED') return `The machine confirmed it.${nextStepAfter(normalizedStatus(command.type))} ${reference}`
  if (['FAILED', 'EXPIRED'].includes(status)) return `No reason was given. ${reference}`
  return `ADD has saved this request and follows it. ${reference}`
}

export function CommandProgress({
  command,
  onCancel,
  onDismiss,
}: {
  command: Command
  onCancel: (command: Command) => Promise<void>
  onDismiss?: () => void
}) {
  const status = normalizedStatus(command.status)
  const commandType = normalizedStatus(command.type)
  const canCancel = !['RUNNING', 'CANCEL_REQUESTED', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED'].includes(status)
  // Received is not finished: only this box shows it in yellow, alerts use the same word for something else.
  const pattern = status === 'ACKNOWLEDGED' ? 'waiting' : statusPattern(status)
  const finished = terminalCommandStates.has(status)
  const about = [
    command.user_id ? `User ${command.user_id}` : '',
    finished && command.completed_at ? `Finished ${dateTime(command.completed_at)}` : '',
  ].filter(Boolean).join(' · ')
  const [cancelling, setCancelling] = useState(false)
  return (
    <section className={`command-progress pattern-${pattern}${finished && onDismiss ? ' can-dismiss' : ''}`} aria-live="polite">
      <span className="command-symbol"><Icon name={status === 'SUCCEEDED' ? 'check' : status === 'FAILED' ? 'alert' : statusIcon[pattern]} /></span>
      <div>
        <p className="eyebrow">{commandType.replaceAll('_', ' ')}</p>
        <h3>{humanizeStatus(status)}</h3>
        <p>{commandNote(command)}</p>
        {command.bulk_deletion && canCancel && <p><strong>To stop the others too, press “Cancel untouched users” on the Users page.</strong></p>}
        {about && <p>{about}</p>}
      </div>
      {finished && onDismiss && <button className="icon-button" type="button" aria-label="Close this finished change" title="Close" onClick={onDismiss}><Icon name="x" /></button>}
      {canCancel && <button className="button secondary" disabled={cancelling} onClick={() => { setCancelling(true); void onCancel(command).finally(() => setCancelling(false)) }}>{cancelling ? 'Cancelling…' : 'Cancel before execution'}</button>}
    </section>
  )
}

const UsersView = lazy(() => import('./features/UsersWorkspace').then((module) => ({ default: module.UsersView })))

const ReconciliationView = lazy(() => import('./features/Reconciliation').then((module) => ({ default: module.ReconciliationView })))
const FirmwareView = lazy(() => import('./features/Firmware').then((module) => ({ default: module.FirmwareView })))
const FirmwareProvisioning = lazy(() => import('./features/FirmwareProvisioning'))

const AttendanceView = lazy(() => import('./features/Attendance').then((module) => ({ default: module.AttendanceView })))
const AlertsView = lazy(() => import('./features/Monitoring').then((module) => ({ default: module.AlertsView })))

// `shown` is what the card already prints; those facts are not printed a second time.
export function formatAlertDiagnostics(details: Record<string, unknown>, shown: { code?: string; message?: string } = {}): string {
  const facts: string[] = []
  const category = details.failure_category
  if (typeof category === 'string' && category !== shown.code && /^[A-Z0-9_]{1,80}$/.test(category)) {
    facts.push(`Category ${category}`)
  }
  const httpStatus = details.http_status
  if (typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599) {
    facts.push(`HTTP ${httpStatus}`)
  }
  const attemptCount = details.attempt_count
  if (typeof attemptCount === 'number' && Number.isInteger(attemptCount) && attemptCount >= 0) {
    facts.push(`Attempt ${attemptCount}`)
  }
  const affectedUsers = details.affected_users
  if (typeof affectedUsers === 'number' && Number.isInteger(affectedUsers) && affectedUsers >= 0) {
    facts.push(`${affectedUsers} affected user${affectedUsers === 1 ? '' : 's'}`)
  }
  const evidence = record(details.evidence)
  const summary = typeof evidence?.summary === 'string' ? evidence.summary.trim().slice(0, 300) : ''
  if (summary && !shown.message?.includes(summary)) facts.push(`Evidence: ${summary}`)
  const firmware = token(details.firmware_version, /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/)
  const boot = token(details.boot_id, /^[A-Za-z0-9-]{1,64}$/)
  if (firmware || boot) facts.push([firmware && `Firmware ${firmware}`, boot && `boot ${boot.slice(0, 8)}`].filter(Boolean).join(' · '))
  const binding = token(details.binding, /^[A-Z_]{1,40}$/)
  if (binding) facts.push(bindingLabels[binding] || `Binding ${binding}`)
  const latch = token(record(details.latch)?.kind, /^[A-Z_]{1,60}$/)
  if (latch) facts.push(latchLabels[latch] || `Latch ${latch}`)
  // Rejection alerts keep one entry per message type; legacy rows carry one type.
  const types = record(details.types)
  const legacyRejection = typeof details.error_category === 'string' || typeof details.error_type === 'string'
  const candidates: unknown[] = types ? Object.keys(types) : legacyRejection ? [details.message_type] : []
  const messageTypes = candidates
    .filter((value): value is string => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value))
    .slice(0, 16)
  if (messageTypes.length) facts.push(`Rejected ${messageTypes.join(', ')}`)
  const resolution = record(details.resolution)
  const kind = token(resolution?.kind, /^[A-Z_]{1,40}$/)
  if (kind) facts.push(resolutionSummary(kind, token(resolution?.actor, /^[\w.@-]{1,80}$/)))
  return facts.join(' · ')
}

const record = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const token = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value) ? value : null
const bindingLabels: Record<string, string> = {
  OBSERVED: 'Observed on its boot',
  INFERRED_CURRENT: 'Inferred on the current boot',
  INFERRED_PREVIOUS: 'Inferred on an earlier boot',
}
const latchLabels: Record<string, string> = {
  LED_LATCH_NO_IO_ERRORS: 'LED latch: no I/O errors this boot',
  LED_LATCH_STORAGE_VERIFIED: 'LED latch: storage verified this boot',
}
const resolutionLabels: Record<string, string> = {
  VERIFIED: 'Resolved on verified evidence',
  CONDITION_CLEARED: 'Resolved: condition cleared',
  MESSAGE_ACCEPTED: 'Resolved: message accepted',
  DEPLOYMENT_SUCCEEDED: 'Resolved: later deployment succeeded',
  BOOT_ENDED: 'Resolved: its boot ended',
  OPERATOR: 'Resolved by an operator',
  CLEANUP: 'Resolved by stranded-alert cleanup',
  EVIDENCE_HELD: 'Resolved: ADD already holds this record',
  CURRENT_GENERATION_TAIL_COMMITTED: 'Resolved: the device sends its newest records again',
  NEWEST_RECORD_SLOTS_ACCOUNTED: 'Resolved: every punch of this alert is accounted for',
  NEWEST_RECORD_PUNCHES_NO_LONGER_HELD: 'Resolved: these punches are no longer held',
}

// Resolution kinds come from alert details.resolution.kind.
export function resolutionSummary(kind: string, actor?: string | null) {
  if (kind === 'OPERATOR' && actor) return `Resolved by ${actor}`
  const label = resolutionLabels[kind] || `Resolved: ${humanizeStatus(kind).toLowerCase()}`
  return actor ? `${label} (${actor})` : label
}

// Realtime refresh bounds. Heartbeats and command updates refresh the device
// list. Device events (outages, device-raised alerts), alerts and resyncs also
// refresh the heavier overview, throttled to once per FLEET_OVERVIEW_REFRESH_MS
// on the Fleet page and once per BACKGROUND_OVERVIEW_REFRESH_MS elsewhere.
export const DEVICE_REFRESH_MS = 3_000
// Other pages only show names and states, so their list may be a little older.
export const BACKGROUND_DEVICE_REFRESH_MS = 15_000
export const FLEET_OVERVIEW_REFRESH_MS = 15_000
export const BACKGROUND_OVERVIEW_REFRESH_MS = 60_000

const DeviceDrawer = lazy(() => import('./features/DeviceDrawer').then((module) => ({ default: module.DeviceDrawer })))

function DashboardApp() {
  const location = useLocation()
  const navigate = useNavigate()
  const navigationType = useNavigationType()
  const workspaceRef = useRef<HTMLElement>(null)
  const workspaceScrollPositions = useRef(new Map<string, number>())
  const previousScrollContext = useRef<{ key: string; context: string } | null>(null)
  const [authState, setAuthState] = useState<'loading' | 'anonymous' | 'authenticated'>('loading')
  const [username, setUsername] = useState('')
  const [openingNote, setOpeningNote] = useState('Opening Attendance Device Dashboard…')
  // True from a confirmed sign-in until the person signs out or ADD ends the session.
  const signedIn = useRef(false)
  const [signInNote, setSignInNote] = useState('')
  const devices = useDevices()
  const deviceRequest = useRef(0)
  const overviewRequest = useRef(0)
  const [overview, setOverview] = useState<Overview | null>(null)
  const fullOverviewLoaded = useRef(false)
  const lastOpenAlerts = useRef<number | null>(null)
  const [fleetError, setFleetError] = useState<FleetLoadError>({})
  const [devicesLoaded, setDevicesLoaded] = useState(false)
  // Ids this tab removed itself: it already said so, the list effect stays quiet.
  const removedHere = useRef(new Set<string>())
  const [loading, setLoading] = useState(true)
  const [revisions, setRevisions] = useState<Record<RealtimeTopic, number>>({
    attendance: 0, alert: 0, users: 0, reconciliation: 0, command: 0, log: 0,
    identity: 0, firmware: 0, provisioning: 0, device: 0, backend_error: 0, resync: 0,
  })
  const [selectedDeviceId, setSelectedDeviceId] = useState('')
  const selectedDeviceRef = useRef(selectedDeviceId)
  selectedDeviceRef.current = selectedDeviceId
  const [drawer, setDrawer] = useState<Device | null>(null)
  const toast = useToast()
  const view = dashboardRoute(location.pathname)
  useEffect(() => { windowClosedAt = -SECOND_PRESS_MS }, [])
  // Name of the browser tab and of its line in the Back list, for example "Karachi 02 · Users · State Life Attendance".
  const openDeviceId = routeDeviceId(location.pathname, 'fleet') || routeDeviceId(location.pathname, 'users')
  const openDeviceName = devices.find((device) => device.connector_id === openDeviceId)?.display_name
  const tabName = authState === 'authenticated'
    ? `${openDeviceName ? `${openDeviceName} · ` : ''}${view.charAt(0).toUpperCase()}${view.slice(1)} · State Life Attendance`
    : 'State Life · Attendance Device Dashboard'
  useEffect(() => { document.title = tabName }, [tabName])
  // Search and filters per Back step, beside the scroll place. Emptied at sign-out.
  const pageMemories = useRef(new Map<string, Map<string, unknown>>())
  const lastPage = useRef<{ view: View; memory: Map<string, unknown> } | null>(null)
  // The tabs of Firmware and of Attendance are one page: another tab must not empty the filters of the others.
  const pageMemory = pageMemories.current.get(location.key)
    ?? new Map<string, unknown>((view === 'firmware' || view === 'attendance') && lastPage.current?.view === view ? lastPage.current.memory : [])
  pageMemories.current.set(location.key, pageMemory)
  lastPage.current = { view, memory: pageMemory }
  // The step that is being left: a shorter new tab moves the page before the address changes, and that is not the person's place.
  const leavingStep = useRef<string | null>(null)
  const rememberWorkspaceScroll = useCallback(() => {
    const workspace = workspaceRef.current
    if (!workspace) return
    workspaceScrollPositions.current.set(location.key, workspace.scrollTop)
    leavingStep.current = location.key
  }, [location.key])
  const setView = useCallback((next: View) => {
    const target = routePath(next)
    const samePage = location.pathname === target
    const open = new URLSearchParams(window.location.search)
    // Already on the first tab of this page: only the keyboard goes to the page, and no extra Back step.
    if (samePage && [null, 'all-events', 'overview'].includes(open.get('view') ?? open.get('tab'))) {
      workspaceRef.current?.focus({ preventScroll: true })
      return
    }
    rememberWorkspaceScroll()
    navigate(target)
    // These two pages hold their tab themselves and read the address again on this event. Never send it on
    // Firmware: during a board write the router would answer it by loading the whole page again.
    if (samePage && (next === 'attendance' || next === 'reconciliation')) window.dispatchEvent(new PopStateEvent('popstate'))
    // The page stays, so the step that gives it the keyboard after a change of page does not run.
    if (samePage) workspaceRef.current?.focus({ preventScroll: true })
  }, [location.pathname, navigate, rememberWorkspaceScroll])
  // Attendance and Reconciliation write their tab into the address through the router, so it can count the Back steps.
  const writeSearch = useCallback((search: string) => {
    const marks = window.history.state
    rememberWorkspaceScroll()
    navigate({ search })
    // What a page noted in this Back entry goes along to the next one.
    window.history.replaceState({ ...marks, ...window.history.state }, '')
  }, [navigate, rememberWorkspaceScroll])
  const scrollContext = useMemo(() => {
    if (view === 'fleet') return 'fleet'
    if (view === 'users') return `users:${routeDeviceId(location.pathname, 'users') || 'picker'}`
    if (view === 'firmware') return `firmware:${firmwareSection(location.search)}`
    if (view === 'reconciliation') {
      return `reconciliation:${new URLSearchParams(location.search).get('tab') || 'jobs'}`
    }
    return view
  }, [location.pathname, location.search, view])

  useLayoutEffect(() => {
    const workspace = workspaceRef.current
    if (!workspace) return
    leavingStep.current = null
    const previous = previousScrollContext.current
    const sameFleetCanvas = previous?.context === 'fleet' && scrollContext === 'fleet'
    const contextChanged = previous !== null && previous.context !== scrollContext
    let target = workspace.scrollTop
    let shouldRestore = false
    if (!sameFleetCanvas && navigationType === 'POP') {
      target = workspaceScrollPositions.current.get(location.key) || 0
      shouldRestore = true
    } else if (!sameFleetCanvas && (previous === null || contextChanged)) {
      target = 0
      shouldRestore = true
    }

    let restorationComplete = !shouldRestore
    let resizeObserver: ResizeObserver | null = null
    const delayed: number[] = []
    const stopRestoring = () => {
      restorationComplete = true
      resizeObserver?.disconnect()
    }
    // A long list arrives after the page: hold the place until the person takes over.
    const applyTarget = () => {
      if (restorationComplete) return
      workspace.scrollTop = Math.min(target, Math.max(0, workspace.scrollHeight - workspace.clientHeight))
      if (target === 0) stopRestoring()
    }
    applyTarget()
    const frame = window.requestAnimationFrame(() => applyTarget())
    if (!restorationComplete) {
      ;[80, 250, 600].forEach((delay) => { delayed.push(window.setTimeout(applyTarget, delay)) })
      delayed.push(window.setTimeout(stopRestoring, 15_000))
    }
    const content = workspace.querySelector<HTMLElement>('.page-content')
    resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => applyTarget())
    if (!restorationComplete && content) resizeObserver?.observe(content)
    previousScrollContext.current = { key: location.key, context: scrollContext }

    const remember = () => {
      if (restorationComplete && leavingStep.current !== location.key) workspaceScrollPositions.current.set(location.key, workspace.scrollTop)
    }
    if (!shouldRestore) remember()
    // A sideways wheel movement is only the tail of a swipe back.
    const takeOver = (event: Event) => {
      if (event instanceof WheelEvent && Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return
      stopRestoring()
    }
    const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown']
    inputs.forEach((name) => window.addEventListener(name, takeOver, { passive: true }))
    workspace.addEventListener('scroll', remember, { passive: true })
    return () => {
      window.cancelAnimationFrame(frame)
      delayed.forEach((timer) => window.clearTimeout(timer))
      resizeObserver?.disconnect()
      inputs.forEach((name) => window.removeEventListener(name, takeOver))
      workspace.removeEventListener('scroll', remember)
    }
  }, [authState, location.key, navigationType, scrollContext])

  // Keys scroll only what holds the keyboard. After opening ADD and after a press in the menu, hand it to the page;
  // never take it from a field or a window.
  useEffect(() => {
    if (authState !== 'authenticated') return
    const active = document.activeElement
    if (!active || active === document.body || active.closest('.app-sidebar')) workspaceRef.current?.focus({ preventScroll: true })
  }, [authState, view])

  useEffect(() => {
    const legacy = window.location.hash.replace(/^#/, '') as View
    if (legacy && ['fleet', 'users', 'attendance', 'reconciliation', 'firmware', 'alerts'].includes(legacy)) {
      navigate(routePath(legacy), { replace: true })
      window.history.replaceState(null, '', withBase(routePath(legacy)))
      return
    }
    if (location.pathname === '/') {
      navigate('/fleet', { replace: true })
    } else if (authState === 'authenticated' && dashboardRoute(location.pathname) !== location.pathname.split('/').filter(Boolean)[0]) {
      // A message is drawn only after sign-in, so wait for it. Until then Fleet is already the page for an unknown address.
      navigate('/fleet', { replace: true })
      toast.error('ADD has no page at that address. Fleet is shown.')
    }
  }, [authState, location.pathname, navigate, toast.error])

  useEffect(() => {
    const userDevice = routeDeviceId(location.pathname, 'users')
    if (userDevice && userDevice !== selectedDeviceId) setSelectedDeviceId(userDevice)
    else if (location.pathname === '/users' && selectedDeviceId) setSelectedDeviceId('')
  }, [location.pathname, selectedDeviceId])

  const notifyNotice = toast.notice
  const notifyError = toast.error
  const missingHandled = useRef<string | null>(null)
  // The device whose window was just closed. Its address goes a moment later, with the Back step.
  const closedDevice = useRef<string | null>(null)
  useEffect(() => {
    // The address has already changed and this page follows a moment later. Going by the old one
    // would take the window away and draw it again, and ask ADD for everything twice.
    if (window.location.pathname !== withBase(location.pathname)) return
    const fleetDevice = routeDeviceId(location.pathname, 'fleet')
    if (fleetDevice && fleetDevice === closedDevice.current) return
    closedDevice.current = null
    if (!fleetDevice) {
      missingHandled.current = null
      if (drawer) setDrawer(null)
      return
    }
    const match = devices.find((device) => device.connector_id === fleetDevice)
    if (match) {
      if (drawer?.connector_id !== match.connector_id) setDrawer(match)
      return
    }
    // Only a completed device load can prove a device is gone.
    if (!devicesLoaded || loading || missingHandled.current === fleetDevice) return
    // Once per missing id: the route changes a moment after navigate().
    missingHandled.current = fleetDevice
    const wasOpen = drawer?.connector_id === fleetDevice
    setDrawer(null)
    navigate('/fleet', { replace: true })
    if (removedHere.current.has(fleetDevice)) return
    if (wasOpen) notifyNotice('This device was removed from ADD.')
    else notifyError('ADD has no device at that link. It may have been removed.')
  }, [devices, devicesLoaded, drawer, loading, location.pathname, navigate, notifyError, notifyNotice])

  // Devices and overview refresh apart: heartbeats and commands only change the
  // device list, while the overview aggregates the whole attendance and ORDS
  // backlog and is far heavier on a busy server. Background refreshes never
  // touch the loading state, so a live page does not flicker.
  // One message when an outage starts. After that the top bar and the yellow
  // box on Fleet carry it, until a load works again.
  const outageTold = useRef(false)
  const reportFleetError = useCallback((reason: unknown) => {
    if (reason instanceof ApiError && reason.status === 401) { setAuthState('anonymous'); return }
    if (outageTold.current) return
    outageTold.current = true
    toast.error(reason instanceof Error ? reason.message : 'Unable to refresh fleet.')
  }, [toast.error])
  useEffect(() => {
    if (!fleetError.devices && !fleetError.overview) outageTold.current = false
  }, [fleetError])

  const refreshDevices = useCallback(async () => {
    const request = ++deviceRequest.current
    try {
      const fleet = await queryClient.fetchQuery({ queryKey: ['devices'], queryFn: ({ signal }) => api<{ rows: Device[] }>('/api/v1/devices', { signal }), staleTime: 0 })
      if (request !== deviceRequest.current) return
      // Removed devices never belong in the live list, even from a backend
      // that still returns them.
      deviceSnapshots.replaceFleet(fleet.rows.filter((row) => !row.removed_at))
      setDevicesLoaded(true)
      setFleetError((current) => current.devices ? { ...current, devices: undefined } : current)
    } catch (reason) {
      if (request === deviceRequest.current) {
        reportFleetError(reason)
        if (!(reason instanceof ApiError && reason.status === 401)) {
          setFleetError((current) => ({ ...current, devices: reason instanceof Error ? reason.message : 'Unable to load devices.' }))
        }
      }
    } finally {
      if (request === deviceRequest.current) setLoading(false)
    }
  }, [reportFleetError])

  const refreshOverview = useCallback(async () => {
    const request = ++overviewRequest.current
    // The full answer waits for the delivery figures and can be refused. Until it has
    // come once, the live counts alone fill the Alerts number and the device tiles.
    if (!fullOverviewLoaded.current) {
      void api<Overview>('/api/v1/overview?sections=fleet')
        .then((counts) => { if (request === overviewRequest.current && !fullOverviewLoaded.current) setOverview(counts) })
        .catch(() => undefined)
    }
    try {
      const counts = await queryClient.fetchQuery({ queryKey: ['overview'], queryFn: ({ signal }) => api<Overview>('/api/v1/overview', { signal }), staleTime: 0 })
      if (request !== overviewRequest.current) return
      fullOverviewLoaded.current = true
      setOverview(counts)
      // The Alerts list must not stay behind the red number in the menu.
      const openAlerts = counts.open_unacknowledged_alerts ?? counts.open_alerts ?? 0
      if (lastOpenAlerts.current !== null && lastOpenAlerts.current !== openAlerts) {
        setRevisions((current) => ({ ...current, alert: current.alert + 1 }))
      }
      lastOpenAlerts.current = openAlerts
      setFleetError((current) => current.overview ? { ...current, overview: undefined } : current)
    } catch (reason) {
      if (request === overviewRequest.current) {
        reportFleetError(reason)
        if (!(reason instanceof ApiError && reason.status === 401)) {
          setFleetError((current) => ({ ...current, overview: reason instanceof Error ? reason.message : 'Unable to load fleet metrics.' }))
        }
      }
    }
  }, [reportFleetError])

  // Only the Fleet page shows the overview metrics; elsewhere the shell needs
  // just the alert count, so the overview refreshes at most once a minute.
  const viewRef = useRef(view)
  viewRef.current = view
  const deviceRefresh = useThrottledRunner(
    refreshDevices,
    () => viewRef.current === 'fleet' ? DEVICE_REFRESH_MS : BACKGROUND_DEVICE_REFRESH_MS,
  )
  const overviewRefresh = useThrottledRunner(
    refreshOverview,
    () => viewRef.current === 'fleet' ? FLEET_OVERVIEW_REFRESH_MS : BACKGROUND_OVERVIEW_REFRESH_MS,
  )

  const invalidateFleetRequests = useCallback(() => {
    ++deviceRequest.current
    ++overviewRequest.current
    deviceRefresh.cancel()
    overviewRefresh.cancel()
  }, [deviceRefresh, overviewRefresh])

  // Explicit refresh after an operator action: both at once, never overlapping
  // a request already in flight.
  const refreshFleet = useCallback(async () => {
    await Promise.all([deviceRefresh.runNow(), overviewRefresh.runNow()])
  }, [deviceRefresh, overviewRefresh])

  const handleRealtimeTopics = useCallback((topics: ReadonlySet<RealtimeTopic>) => {
    // A device message alone changes no counter that a page reads; the device list is refreshed below.
    if (topics.size > 1 || !topics.has('device')) setRevisions((current) => {
      const next = { ...current }
      topics.forEach((topic) => {
        next[topic] += 1
        if (topic === 'resync') {
          ;(['attendance', 'alert', 'users', 'reconciliation', 'command', 'log', 'identity', 'firmware', 'provisioning', 'device'] as RealtimeTopic[])
            .forEach((name) => { next[name] += 1 })
        }
      })
      return next
    })
    // Attendance never refreshes the overview directly: a punch release emits
    // thousands of batches, and the periodic resync picks the backlog up.
    // Device events do: outages and device-raised alerts reach the browser as
    // 'device', so the Fleet tiles and the Alerts badge follow the list. The
    // runner bounds this to one overview read per 15 s on Fleet, 60 s elsewhere.
    if (topics.has('device') || topics.has('command') || topics.has('resync')) deviceRefresh.schedule()
    // A person acknowledged or resolved an alert: the number moves together with the list. Fleet keeps its 15 s limit.
    if (topics.has('alert') && viewRef.current !== 'fleet') void overviewRefresh.runNow()
    else if (topics.has('alert') || topics.has('resync') || topics.has('device')) overviewRefresh.schedule()
  }, [deviceRefresh, overviewRefresh])
  // Messages about people and identity only concern the Users page of that machine. A main device
  // and its backup read one machine: the page of each also shows the CNIC changes of the other.
  const skipOtherMachine = useCallback((topic: RealtimeTopic, connectorId: string) => {
    if ((topic !== 'users' && topic !== 'identity') || connectorId === selectedDeviceRef.current) return false
    const open = devices.find((device) => device.connector_id === selectedDeviceRef.current)
    if (!open) return true
    const { main, backups } = groupFor(open, devices)
    return ![main, ...backups].some((device) => device?.connector_id === connectorId)
  }, [devices])
  const realtime = useRealtime(authState === 'authenticated', handleRealtimeTopics, skipOtherMachine)

  // Every good sign-in ends here: the first check, the sign-in page and a sign-in in another tab.
  const enterSession = useCallback((session: { username: string; csrf_token: string }) => {
    signedIn.current = true
    setSignInNote('')
    setCsrfToken(session.csrf_token)
    setUsername(session.username)
    rememberUsername(session.username)
    setAuthState('authenticated')
  }, [])

  // Only after a real sign out or when ADD has ended the session.
  const leaveSession = useCallback(() => {
    signedIn.current = false
    setCsrfToken('')
    setAuthState('anonymous')
    invalidateFleetRequests()
    deviceSnapshots.clear()
    // The cleared list proves nothing: keep the missing-device check off
    // until a fresh load after sign-in.
    setDevicesLoaded(false)
    setOverview(null)
    setFleetError({})
    fullOverviewLoaded.current = false
    lastOpenAlerts.current = null
    queryClient.clear()
    pageMemories.current.clear()
    lastPage.current = null
  }, [invalidateFleetRequests])

  // Only ADD's own answer 'not signed in' (401) leads to the sign-in page.
  // While ADD restarts or is slow, the opening screen stays and asks again.
  useEffect(() => {
    let stopped = false
    let retry = 0
    const slow = window.setTimeout(() => setOpeningNote('Still opening. ADD is slow to answer…'), 10_000)
    const check = () => {
      api<{ username: string; csrf_token: string }>('/api/v1/auth/session')
        .then((session) => {
          if (stopped) return
          window.clearTimeout(slow)
          enterSession(session)
        })
        .catch((reason: unknown) => {
          if (stopped) return
          window.clearTimeout(slow)
          if (reason instanceof ApiError && reason.status === 401) { setAuthState('anonymous'); return }
          setOpeningNote('ADD is not answering yet. Trying again…')
          retry = window.setTimeout(check, 3_000)
        })
    }
    check()
    return () => { stopped = true; window.clearTimeout(slow); window.clearTimeout(retry) }
  }, [enterSession])

  // Signed in again in another tab: the sign-in is shared, so open ADD here too when this tab is used again.
  useEffect(() => {
    if (authState !== 'anonymous') return
    // Stopped by a sign-in on this page, so that a late answer cannot end that sign-in.
    const stop = new AbortController()
    let asking = false
    const check = () => {
      if (asking || document.visibilityState !== 'visible') return
      asking = true
      api<{ username: string; csrf_token: string }>('/api/v1/auth/session', { signal: stop.signal })
        .then((session) => { if (!stop.signal.aborted) enterSession(session) })
        .catch(() => undefined) // not signed in, or no connection: the sign-in page stays
        .finally(() => { asking = false })
    }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      stop.abort()
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [authState, enterSession])

  useEffect(() => {
    const handleSessionExpired = () => {
      // The same event also fires on a first visit, on a wrong password and after Sign out: no note then.
      if (signedIn.current) setSignInNote('Your sign-in has ended. Sign in again to go on where you were. Anything not saved must be entered again.')
      leaveSession()
      setDrawer(null)
    }
    window.addEventListener('add:session-expired', handleSessionExpired)
    return () => window.removeEventListener('add:session-expired', handleSessionExpired)
  }, [leaveSession])

  // An alert action on the Alerts page (track C): bring the nav Alerts badge
  // up to date now instead of at the next background overview refresh.
  useEffect(() => {
    const handleAlertsChanged = () => { void overviewRefresh.runNow() }
    window.addEventListener('add:alerts-changed', handleAlertsChanged)
    return () => window.removeEventListener('add:alerts-changed', handleAlertsChanged)
  }, [overviewRefresh])

  useEffect(() => {
    if (authState !== 'authenticated') return
    setLoading(true)
    void refreshFleet()
  }, [authState, refreshFleet])

  // Returning to the Fleet page brings its devices and metrics up to date
  // (immediately when the last answer is older than the Fleet interval).
  const previousView = useRef(view)
  useEffect(() => {
    if (previousView.current === view) return
    previousView.current = view
    if (authState !== 'authenticated' || view !== 'fleet') return
    deviceRefresh.schedule()
    overviewRefresh.schedule()
  }, [authState, deviceRefresh, overviewRefresh, view])

  const login = async (loginUsername: string, password: string) => {
    const response = await api<{ username: string; csrf_token: string }>('/api/v1/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: loginUsername, password }),
    })
    enterSession(response)
  }

  const logout = async () => {
    // The person leaves on purpose: an ended session needs no note now.
    signedIn.current = false
    try { await api('/api/v1/auth/logout', { method: 'POST', body: '{}' }) } catch (reason) {
      // 401: the session had already ended. Anything else: still signed in.
      if (!(reason instanceof ApiError && reason.status === 401)) {
        signedIn.current = true
        toast.error('Sign out did not work. You are still signed in. Try again.')
        return
      }
    }
    leaveSession()
  }

  const manageUsers = (device: Device) => {
    setSelectedDeviceId(device.connector_id)
    setDrawer(null)
    navigate(routePath('users', device.connector_id))
  }

  const inspectDevice = (device: Device) => {
    // Read from the browser: a busy computer brings two presses before the page is drawn again,
    // and then only the address knows that a device is already open.
    const address = window.location.pathname
    const again = address.startsWith(withBase('/fleet/'))
    closedDevice.current = null
    setDrawer(device)
    // A second press, also one on another device, must not add a second Back step. The entry keeps
    // what it says about where it was opened from: a saved link has no Fleet to go back to.
    navigate(routePath('fleet', device.connector_id), { state: again && address === withBase(location.pathname) ? location.state : { fromFleet: true }, replace: again })
  }

  // Opened from the fleet or from an alert: step back to that entry, so the history
  // holds one of it and Back after closing neither reopens the drawer nor stalls.
  // Opened from a deep link: replace, so Back does not reopen it either.
  const leaveDrawer = () => {
    closedDevice.current = routeDeviceId(location.pathname, 'fleet')
    const opened = location.state as { fromFleet?: boolean; from?: string } | null
    if (opened?.fromFleet || opened?.from) navigate(-1)
    else navigate('/fleet', { replace: true })
  }
  const closeDevice = () => {
    setDrawer(null)
    leaveDrawer()
  }

  // Switching between a main device and its backup replaces the entry too.
  const openDeviceById = (connectorId: string) => {
    const match = deviceSnapshots.get(connectorId)
    if (match) setDrawer(match)
    navigate({ pathname: routePath('fleet', connectorId), search: location.search }, { replace: true, state: location.state })
  }
  // Reload, Back and the switch to the main device keep the open tab. Replace, so
  // tabs do not fill the Back history; the state stays, so closing works as before.
  const rememberDrawerTab = (tab: DrawerTab) => {
    // The window stands a moment before this page has followed the new address. Writing the old one
    // back would close the window with the next device list; then only the address does not note the tab.
    if (window.location.pathname !== withBase(location.pathname)) return
    navigate({ pathname: location.pathname, search: tab === 'overview' ? '' : `?tab=${tab}` }, { replace: true, state: location.state })
  }

  const deviceRemoved = async (device: Device, result: RemoveDeviceResult) => {
    removedHere.current.add(device.connector_id)
    setDrawer(null)
    leaveDrawer()
    deviceSnapshots.remove(device.connector_id)
    toast.notice(`${device.display_name} was removed from ADD${result.promoted?.display_name ? `. ${result.promoted.display_name} is now the main device` : ''}.`)
    await refreshFleet()
  }

  const selectUserDevice = (id: string) => {
    // The address alone decides which machine is open. Setting it here too made Users start over
    // twice, and the closed machine list opened again for a moment and took the keyboard with it.
    navigate(id ? routePath('users', id) : '/users')
  }

  // The sign-in page shows no messages: an old one must not come up after the next sign-in.
  useEffect(() => {
    if (authState === 'anonymous' && toast.toast) toast.dismiss()
  }, [authState, toast])

  if (authState === 'loading') return <main className="boot-screen"><img src={LOGO_SRC} alt="State Life Insurance Corporation" /><p role="status">{openingNote}</p><p aria-hidden="true">&nbsp;</p></main>
  if (authState === 'anonymous') return <Suspense fallback={<main className="boot-screen"><img src={LOGO_SRC} alt="State Life Insurance Corporation" /><p>Opening secure sign in…</p><p aria-hidden="true">&nbsp;</p></main>}><Login onLogin={login} notice={signInNote} /></Suspense>

  return (
    <>
      <PageMemory.Provider value={pageMemory}>
      <AppShell workspaceRef={workspaceRef} username={username} route={view} openAlertCount={overview ? overview.open_unacknowledged_alerts ?? overview.open_alerts : 0} onNavigate={(next) => { if (!reachedBehindWindow()) setView(next) }} onLogout={async () => { if (!reachedBehindWindow()) await logout() }} realtimeState={fleetError.devices && realtime.state === 'live' ? 'stale' : realtime.state} lastSyncAt={realtime.lastSyncAt}>
        {view === 'fleet' && <FleetView devices={devices} overview={overview} loading={loading} error={fleetError} onRetry={refreshFleet} toast={toast} onInspect={inspectDevice} onManageUsers={manageUsers} onNavigateAlerts={() => navigate('/alerts')} onNavigateReconciliation={() => navigate('/reconciliation?tab=recovery')} onNavigateUnknownRelease={() => navigate('/attendance')} />}
        {view === 'users' && <Suspense fallback={<WorkspaceLoading label="Opening users" />}><UsersView devices={devices} selectedDeviceId={routeDeviceId(location.pathname, 'users') || selectedDeviceId} onSelectDevice={selectUserDevice} revision={revisions.users + revisions.identity + revisions.command} toast={toast} refreshFleet={refreshFleet} /></Suspense>}
        {view === 'attendance' && <Suspense fallback={<WorkspaceLoading label="Opening attendance" />}><AttendanceView devices={devices} revision={revisions.attendance} realtimeState={realtime.state} realtimeLastSyncAt={realtime.lastSyncAt} toast={toast} onAddress={writeSearch} /></Suspense>}
        {view === 'reconciliation' && <Suspense fallback={<WorkspaceLoading label="Opening reconciliation" />}><ReconciliationView devices={devices} revision={revisions.reconciliation + revisions.attendance} toast={toast} onAddress={writeSearch} /></Suspense>}
        {view === 'firmware' && <Suspense fallback={<WorkspaceLoading label="Opening firmware" />}>{firmwareSection(location.search) === 'prepare' ? <FirmwareProvisioning revision={revisions.provisioning} toast={toast} username={username} onSection={(section) => navigate(`/firmware?tab=${section}`)} /> : <FirmwareView devices={devices} devicesLoaded={devicesLoaded} revision={revisions.firmware} toast={toast} section={firmwareSection(location.search)} onSection={(section) => navigate(`/firmware?tab=${section}`)} />}</Suspense>}
        {view === 'alerts' && <Suspense fallback={<WorkspaceLoading label="Opening alerts" />}><AlertsView devices={devices.filter((device) => !device.is_spare)} toast={toast} revision={revisions.alert} /></Suspense>}
      </AppShell>
      </PageMemory.Provider>
      {drawer && <Suspense fallback={<WorkspaceLoading floating label="Opening device" />}><DeviceDrawer key={drawer.connector_id} seed={drawer} revision={revisions.resync + revisions.command + revisions.alert} logRevision={revisions.log} custodyRevision={revisions.attendance + revisions.reconciliation} onClose={closeDevice} onManageUsers={manageUsers} onInventoryChanged={refreshFleet} onRemoved={deviceRemoved} onOpenDevice={openDeviceById} initialTab={drawerTabOf(location.search)} onTabChange={rememberDrawerTab} toast={toast} /></Suspense>}
      {toast.toast && createPortal(<ToastMessage message={toast.toast} onDismiss={toast.dismiss} />, document.getElementById('overlay-root') || document.body)}
    </>
  )
}

// Waits briefly so a fast lazy chunk never flashes a loading state.
export function WorkspaceLoading({ label, floating = false }: { label: string; floating?: boolean }) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 180)
    return () => window.clearTimeout(timer)
  }, [])
  if (!visible) return null
  if (floating) return createPortal(<div className="toast is-loading" role="status"><Icon name="refresh" /><span>{label}…</span></div>, document.getElementById('overlay-root') || document.body)
  return <div className="panel empty-state is-loading" role="status"><Icon name="refresh" /><h3>{label}…</h3></div>
}

// After an ADD update the page files this open tab still asks for are gone.
const MISSING_PAGE_FILE = /dynamically imported module|importing a module script failed|unable to preload css/i

function RouteErrorBoundary() {
  const error = useRouteError()
  const message = error instanceof Error ? error.message : ''
  const fileMissing = MISSING_PAGE_FILE.test(message)
  useEffect(() => {
    // Load the same address again, once: the mark lives in this history entry, so it cannot loop.
    const entry = (window.history.state ?? {}) as Record<string, unknown>
    if (!fileMissing || entry.addReloadedOnce) return
    let here = true
    let timer: number | undefined
    // Ask ADD first: without an answer a reload would only show the browser's own error page.
    // While ADD is away, ask again until it is back.
    const ask = () => {
      fetch(window.location.href, { cache: 'no-store' }).then((page) => page.ok, () => false).then((back) => {
        if (!here) return
        if (!back) {
          timer = window.setTimeout(ask, 5000)
          return
        }
        window.history.replaceState({ ...entry, addReloadedOnce: true }, '')
        window.location.reload()
      })
    }
    ask()
    return () => { here = false; window.clearTimeout(timer) }
  }, [fileMissing])
  return (
    <main className="boot-screen route-error">
      <img src={LOGO_SRC} alt="State Life Insurance Corporation" />
      <h1>{fileMissing ? 'This page could not be loaded' : 'This workspace could not be opened'}</h1>
      <p role="alert">{fileMissing ? 'ADD may have been updated. Press “Return to Fleet” to go on.' : message || 'The requested route is unavailable.'}</p>
      <a className="button primary" href={withBase('/fleet')}>Return to Fleet</a>
    </main>
  )
}

export default function App() {
  const router = useMemo(() => createBrowserRouter([{
    path: '*',
    element: <DashboardApp />,
    errorElement: <RouteErrorBoundary />,
  }], { basename: CLASSIC_BASE || '/' }), [])
  return <RouterProvider router={router} />
}
