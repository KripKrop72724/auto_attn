import { useEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { Icon } from './Icon'
import type { DashboardRoute } from './types'
import type { RealtimeState } from './realtime'
import { LOGO_SRC, NEW_SCREENS_PATH, withBase } from './classic'
import { closeOnPhoneBack } from './lib/phoneBack'
import { routePath } from './routing'

const navigation = [
  { id: 'fleet', label: 'Fleet', icon: 'grid', description: 'Live device health across the national fleet' },
  { id: 'users', label: 'Users', icon: 'users', description: 'Terminal identities for one selected device' },
  { id: 'attendance', label: 'Attendance', icon: 'clock', description: 'Punches, Oracle delivery, and release reviews' },
  { id: 'reconciliation', label: 'Reconciliation', icon: 'refresh', description: 'Terminal history, recovery, and source evidence' },
  { id: 'firmware', label: 'Firmware', icon: 'terminal', description: 'Signed releases, device preparation, and campaigns' },
  { id: 'alerts', label: 'Alerts', icon: 'alert', description: 'Open device conditions and their history' },
] as const

const mobilePrimary = new Set<DashboardRoute>(['fleet', 'users', 'attendance', 'alerts'])

/** A plain click stays in this tab. Ctrl, Cmd, Shift, Alt and the middle button belong to the browser (new tab). */
const plainClick = (event: MouseEvent) => event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey

const connectionLabels: Record<RealtimeState, string> = {
  connecting: 'Connecting',
  live: 'Live transport',
  reconnecting: 'Reconnecting',
  stale: 'Updates delayed',
}

const pktTime = (value: Date) => value.toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi', hour: 'numeric', minute: '2-digit', second: '2-digit' })

export function operatorInitials(name: string) {
  const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean)
  if (!words.length) return '?'
  const letters = words.length === 1 ? words[0].slice(0, 2) : `${words[0][0]}${words[words.length - 1][0]}`
  return letters.toUpperCase()
}

export function AppShell({
  children,
  username,
  route,
  openAlertCount,
  onNavigate,
  onLogout,
  realtimeState,
  lastSyncAt,
  workspaceRef,
}: {
  children: ReactNode
  username: string
  route: DashboardRoute
  openAlertCount: number
  onNavigate: (route: DashboardRoute) => void
  onLogout: () => Promise<void>
  realtimeState: RealtimeState
  lastSyncAt: Date | null
  workspaceRef: RefObject<HTMLElement | null>
}) {
  const [moreOpen, setMoreOpen] = useState(false)
  const [leaving, setLeaving] = useState(false)
  const signOut = async () => {
    setLeaving(true)
    try { await onLogout() } finally { setLeaving(false) }
  }
  const [scrolled, setScrolled] = useState(false)
  const moreTriggerRef = useRef<HTMLButtonElement>(null)
  const moreSheetRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const workspace = workspaceRef.current
    if (!workspace) return
    const update = () => setScrolled(workspace.scrollTop > 56)
    update()
    workspace.addEventListener('scroll', update, { passive: true })
    return () => workspace.removeEventListener('scroll', update)
  }, [workspaceRef])
  useEffect(() => {
    if (!moreOpen) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const focusableSelector = 'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
    const focusable = () => Array.from(moreSheetRef.current?.querySelectorAll<HTMLElement>(focusableSelector) || [])
    focusable()[0]?.focus()
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMoreOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const controls = focusable()
      if (!controls.length) return
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    // Back and Forward change the page behind the menu; above 760 px the phone menu does not exist.
    const close = () => setMoreOpen(false)
    const stopBack = closeOnPhoneBack(close)
    const wide = window.matchMedia?.('(min-width: 761px)')
    document.addEventListener('keydown', handleKeyDown)
    window.addEventListener('popstate', close)
    wide?.addEventListener('change', close)
    return () => {
      stopBack()
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('popstate', close)
      wide?.removeEventListener('change', close)
      ;(previousFocus || moreTriggerRef.current)?.focus()
    }
  }, [moreOpen])
  const connectionLabel = connectionLabels[realtimeState]
  const current = navigation.find((item) => item.id === route) || navigation[0]
  const secondaryActive = !mobilePrimary.has(route)
  const syncDetail = realtimeState === 'stale'
    ? 'New numbers arrive late at the moment. ADD keeps asking for them by itself.'
    : lastSyncAt ? `Last news from ADD at ${pktTime(lastSyncAt)} PKT.` : 'Connecting to live operations'
  return (
    <div className="app-shell">
      <aside className="app-sidebar">
        <a
          className="app-brand"
          href={withBase('/fleet')}
          onClick={(event) => {
            if (!plainClick(event)) return
            event.preventDefault()
            onNavigate('fleet')
          }}
        >
          <img src={LOGO_SRC} alt="State Life Insurance Corporation" />
          <span><strong>State Life</strong><small>Attendance devices</small></span>
        </a>
        <nav aria-label="Primary navigation">
          {navigation.map((item) => (
            <a
              key={item.id}
              href={withBase(routePath(item.id))}
              draggable={false}
              className={`${route === item.id ? 'active' : ''} ${mobilePrimary.has(item.id) ? 'mobile-primary' : 'mobile-secondary'}`}
              aria-current={route === item.id ? 'page' : undefined}
              title={item.label}
              onClick={(event) => { if (!plainClick(event)) return; event.preventDefault(); onNavigate(item.id) }}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
              {item.id === 'alerts' && openAlertCount > 0 && (
                <span className="nav-count" aria-label={`${openAlertCount} alert${openAlertCount === 1 ? '' : 's'} need${openAlertCount === 1 ? 's' : ''} action`}>{openAlertCount > 999 ? '999+' : openAlertCount}</span>
              )}
            </a>
          ))}
        </nav>
        <div className="sidebar-footer" title="All times are shown in PKT"><strong>Pakistan Standard Time</strong><span>All times are shown in PKT</span><a className="new-screens-link" href={NEW_SCREENS_PATH}>Try the new screens (preview)</a></div>
        <button ref={moreTriggerRef} className={`mobile-more-trigger ${moreOpen || secondaryActive ? 'active' : ''}`} onClick={() => setMoreOpen(true)} aria-haspopup="dialog" aria-expanded={moreOpen}><Icon name="menu" /><span>More</span></button>
      </aside>
      <section ref={workspaceRef} className="app-workspace" tabIndex={-1}>
        <header className={`app-header ${scrolled ? 'is-scrolled' : ''}`} role="banner">
          <div className="app-header-context">
            <img src={LOGO_SRC} alt="" />
            <strong>{current.label}</strong>
          </div>
          <div className="operator-area">
            <span className={`live-sync connection-${realtimeState}`} role="status" title={syncDetail}><i aria-hidden="true" /><span>{connectionLabel}</span></span>
            <span className="operator">
              <span className="operator-avatar" aria-hidden="true">{operatorInitials(username)}</span>
              <span><strong>{username}</strong><small>State Life operator</small></span>
            </span>
            <button className={leaving ? 'icon-button is-loading' : 'icon-button'} disabled={leaving} onClick={() => void signOut()} aria-label={leaving ? 'Signing out' : 'Sign out'} title="Sign out"><Icon name={leaving ? 'refresh' : 'logout'} /></button>
          </div>
        </header>
        <main className="page-content">{children}</main>
      </section>
      {moreOpen && <div className="mobile-more-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setMoreOpen(false) }}>
        <section ref={moreSheetRef} className="mobile-more-sheet" role="dialog" aria-modal="true" aria-labelledby="mobile-more-title">
          <header><h2 id="mobile-more-title">More operations</h2><button className="icon-button" aria-label="Close more navigation" onClick={() => setMoreOpen(false)}><Icon name="x" /></button></header>
          {navigation.filter((item) => !mobilePrimary.has(item.id)).map((item) => <button key={item.id} className={route === item.id ? 'active' : ''} aria-current={route === item.id ? 'page' : undefined} onClick={() => { onNavigate(item.id); setMoreOpen(false) }}><Icon name={item.icon} /><span><strong>{item.label}</strong><small>{item.description}</small></span><Icon name="chevron" /></button>)}
          <a className="new-screens-link" href={NEW_SCREENS_PATH}>Try the new screens (preview)</a>
          <p className="mobile-more-note">All times are shown in PKT.</p>
        </section>
      </div>}
    </div>
  )
}
