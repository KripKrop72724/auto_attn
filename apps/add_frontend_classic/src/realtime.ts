import { useEffect, useRef, useState } from 'react'

export type RealtimeState = 'connecting' | 'live' | 'reconnecting' | 'stale'
export type RealtimeTopic =
  | 'attendance'
  | 'alert'
  | 'users'
  | 'reconciliation'
  | 'command'
  | 'log'
  | 'identity'
  | 'firmware'
  | 'provisioning'
  | 'device'
  | 'backend_error'
  | 'resync'

const serverEvents = [
  'attendance', 'alert', 'users', 'reconciliation', 'command', 'log', 'firmware', 'provisioning', 'device',
  'identity_snapshot', 'identity_conflict', 'historical_identity',
  'historical_event_group_identity', 'backend_error', 'resync',
  'identity_alias', 'historical_directory_identity', 'historical_current_identity', 'attendance_repair',
  // Mixed-version deployment: recognize wire names until every ADD instance
  // publishes canonical topics.
  'heartbeat', 'attendance_batch', 'command_update', 'user_snapshot',
  'queue_evidence', 'oracle_receipt_batch', 'source_tail_chunk', 'source_probe_result',
  'reconcile_anchor', 'reconcile_chunk', 'reconcile_source_manifest', 'reconcile_assignment_release',
  'hikvision_profile_page', 'hikvision_history_page', 'hikvision_observation',
  // A CNIC change moved on (decided, progressed, finished): the Users page re-reads it.
  'cnic_change',
] as const

export const normalizeTopic = (name: string): RealtimeTopic => {
  if (name === 'heartbeat') return 'device'
  if (['attendance_batch', 'oracle_receipt_batch', 'hikvision_observation', 'attendance_repair'].includes(name)) return 'attendance'
  if (name === 'command_update') return 'command'
  if (['user_snapshot', 'hikvision_profile_page', 'cnic_change'].includes(name)) return 'users'
  if (name.startsWith('reconcile_') || name.startsWith('source_') || ['queue_evidence', 'hikvision_history_page'].includes(name)) return 'reconciliation'
  if (name.startsWith('identity') || name.startsWith('historical')) return 'identity'
  if (name === 'backend_error') return 'backend_error'
  return name as RealtimeTopic
}

// A healthy stream delivers every change as a named event, so the timer and
// window focus only add a 'resync' (which refreshes every screen) as a safety
// net for missed events: at most once a minute, or every 30 s while the stream
// is stale. A resync on every tick made paged lists and panels reload all the
// time.
export const RESYNC_SAFETY_NET_MS = 60_000
const STALE_AFTER_MS = 30_000
// lastSyncAt is read only in two hover texts, and every new value redraws the
// open page, so it moves on in steps. The stale check keeps its own lastSuccess.
const SHOWN_TIME_STEP_MS = 10_000

/** The machine a message names, or '' when it names none. */
const messageMachine = (event: Event) => {
  try {
    const value = JSON.parse(String((event as MessageEvent).data)) as { connector_id?: unknown } | null
    return typeof value?.connector_id === 'string' ? value.connector_id : ''
  } catch {
    return ''
  }
}

export function useRealtime(
  enabled: boolean,
  onTopics: (topics: ReadonlySet<RealtimeTopic>) => void,
  /** True for a message about a machine the open page does not show: it then refreshes nothing. */
  skip?: (topic: RealtimeTopic, connectorId: string) => boolean,
) {
  const [state, setState] = useState<RealtimeState>('connecting')
  const [lastSyncAt, setLastSyncAt] = useState<Date | null>(null)
  const callbackRef = useRef(onTopics)
  callbackRef.current = onTopics
  const skipRef = useRef(skip)
  skipRef.current = skip

  useEffect(() => {
    if (!enabled) return
    let active = true
    let lastSuccess = Date.now()
    let lastAttempt = lastSuccess
    // The screens load themselves when they open; the first safety-net
    // resync is due a minute later.
    let lastResync = lastSuccess
    // Because of that, the very first answer of the live link adds no second round.
    const startedAt = lastSuccess
    let opened = false
    let greeting = false
    let shownAt = -Infinity
    let flushTimer = 0
    let stream: EventSource | null = null
    const pending = new Set<RealtimeTopic>()

    const flush = () => {
      window.clearTimeout(flushTimer)
      flushTimer = 0
      if (!active || !pending.size) return
      // Nobody looks at a hidden tab: keep its news until it is shown again. The once-a-minute
      // safety refresh ('resync') still runs, so the sign-in stays alive as before.
      if (document.visibilityState === 'hidden' && !pending.has('resync')) return
      callbackRef.current(new Set(pending))
      pending.clear()
    }
    const enqueue = (topic: RealtimeTopic) => {
      pending.add(topic)
      if (!flushTimer) flushTimer = window.setTimeout(flush, 120)
    }
    const connect = () => {
      lastAttempt = Date.now()
      stream?.close()
      stream = null
      if (typeof EventSource === 'undefined') return
      try {
        const candidate = new EventSource('/events/v1/stream', { withCredentials: true })
        stream = candidate
        const markHealthy = (topic?: RealtimeTopic) => {
          // A closed stream can still have queued callbacks. Only the current
          // connection may update transport evidence or schedule a refresh.
          if (!active || stream !== candidate) return
          lastSuccess = Date.now()
          if (Math.abs(lastSuccess - shownAt) >= SHOWN_TIME_STEP_MS) {
            shownAt = lastSuccess
            setLastSyncAt(new Date(lastSuccess))
          }
          setState('live')
          if (topic === 'resync') lastResync = lastSuccess
          if (topic) enqueue(topic)
        }
        candidate.onopen = () => {
          greeting = !opened && Date.now() - startedAt < 5_000
          opened = true
          markHealthy(greeting ? undefined : 'resync')
        }
        candidate.onmessage = () => markHealthy('resync')
        serverEvents.forEach((eventName) => {
          candidate.addEventListener(eventName, (event) => {
            const topic = normalizeTopic(eventName)
            // The server greets every new link with 'resync'. Only that greeting is skipped,
            // never a later one: a later 'resync' means that news was lost.
            const greeted = greeting && eventName === 'resync'
            greeting = false
            const machine = messageMachine(event)
            markHealthy(greeted || (machine && skipRef.current?.(topic, machine)) ? undefined : topic)
          })
        })
        candidate.addEventListener('keepalive', () => markHealthy())
        candidate.onerror = () => {
          if (!active || stream !== candidate) return
          setState(Date.now() - lastSuccess >= STALE_AFTER_MS ? 'stale' : 'reconnecting')
        }
      } catch {
        // A browser that cannot construct EventSource must retain the polling
        // fallback. Retry on the same bounded schedule as a closed connection.
        setState('stale')
      }
    }
    const resync = () => {
      const now = Date.now()
      const stale = now - lastSuccess >= STALE_AFTER_MS
      if (stale) setState('stale')
      if (stale || now - lastResync >= RESYNC_SAFETY_NET_MS) {
        lastResync = now
        enqueue('resync')
      }
      // Native EventSource retries transient errors. Replace a permanently
      // CLOSED connection after 30 s, or a silent OPEN/CONNECTING one after
      // 60 s. Focus events cannot create a rapid reconnect loop. The timer can come a moment
      // early, so a second is allowed: else a whole round is missed and ADD is back unnoticed for a minute.
      if (now - lastAttempt < 29_000) return
      if (!stream || stream.readyState === EventSource.CLOSED || now - Math.max(lastSuccess, lastAttempt) >= 60_000) connect()
    }
    setState('connecting')
    setLastSyncAt(null)
    connect()
    const onVisible = () => { if (document.visibilityState === 'visible') { resync(); flush() } }
    window.addEventListener('focus', resync)
    document.addEventListener('visibilitychange', onVisible)
    const staleTimer = window.setInterval(() => {
      // OPEN alone cannot prove a functioning stream. Poll even when OPEN;
      // this also works with old servers that send invisible comment pings.
      resync()
    }, 30_000)

    return () => {
      active = false
      stream?.close()
      window.removeEventListener('focus', resync)
      document.removeEventListener('visibilitychange', onVisible)
      window.clearInterval(staleTimer)
      window.clearTimeout(flushTimer)
    }
  }, [enabled])

  return { state, lastSyncAt }
}
