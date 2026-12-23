import { useEffect, useRef, useState } from 'react'
import { api, queryString } from '../api'
import { dateTime } from '../App'
import { Icon } from '../Icon'
import { humanizeStatus } from '../status'
import type { Device } from '../types'
import './SafeAttendanceRepair.css'

type Counts = { checked: number; ready: number; waiting: number; confirmed: number; review: number; stopped: number }
export type RepairRun = {
  automatic?: boolean; job_id: string; status: string; actor: string; counts: Counts; check_complete: boolean
  created_at: string; updated_at: string; expires_at: string | null; signature: string | null
  last_error: string | null; execution_enabled: boolean; eligible_at_check: number
  devices: Array<{ connector_id: string; name: string; serial: string | null; checked: number; status: string }>
}

const message = (error: unknown) => error instanceof Error ? error.message : 'Could not reach ADD. Please try again.'

/** Previous policy remains readable, without admission or approval controls. */
export function SafeAttendanceRepair(_props: { devices: Device[]; toast: { notice: (text: string) => void; error: (text: string) => void } }) {
  const [rows, setRows] = useState<RepairRun[] | null>(null)
  const [cursor, setCursor] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [run, setRun] = useState<RepairRun | null>(null)
  const [items, setItems] = useState<Array<{ id: number; name: string; reason: string; time: string }>>([])
  const [itemCursor, setItemCursor] = useState<number | null>(null)
  const [loadingRuns, setLoadingRuns] = useState(false); const [loadingItems, setLoadingItems] = useState(false)
  const shown = useRef<string | null>(null)
  const load = async (before?: number) => {
    const page = await api<{ rows: RepairRun[]; next_cursor: number | null }>('/api/v2/attendance-recovery/checks' + queryString({ before }))
    setError(''); setRows(old => before ? [...(old ?? []), ...page.rows] : page.rows); setCursor(page.next_cursor)
  }
  const readList = () => { setError(''); void load().catch(err => setError(message(err))) }
  useEffect(() => { readList() }, [])
  const show = async (value: RepairRun, after?: number) => {
    shown.current = value.job_id; setRun(value); setError('')
    if (!after) { setItems([]); setItemCursor(null) }
    try {
      const page = await api<{ rows: typeof items; next_cursor: number | null }>(`/api/v2/attendance-recovery/jobs/${value.job_id}/items` + queryString({ cursor: after, limit: 25 }))
      if (shown.current !== value.job_id) return
      setItems(old => after ? [...old, ...page.rows] : page.rows); setItemCursor(page.next_cursor)
    } catch (err) { if (shown.current === value.job_id) setError(message(err)) }
  }
  return <section className="panel safe-repair" aria-label="Previous repair history"><header className="safe-repair-header"><div><h2>Previous repair history</h2><p>This policy is retired. New releases use Force release attendance.</p></div></header><div className="safe-repair-body">{error && <div className="message pattern-blocked operational-error" role="alert"><Icon name="alert" /><span>{error}</span>{!rows?.length && <button className="button secondary" type="button" onClick={readList}>Retry</button>}</div>}{!rows && !error && <p className="safe-repair-empty" role="status">Loading…</p>}{rows && !rows.length && !error && <p className="safe-repair-empty">No earlier repair runs were recorded.</p>}<ul className="safe-repair-history">{(rows ?? []).map(row => <li key={row.job_id}><button className="button secondary" onClick={() => void show(row)}>{dateTime(row.created_at)} · {humanizeStatus(row.status)} · {row.counts.confirmed.toLocaleString()} confirmed</button></li>)}</ul>{cursor && <button className="button secondary" aria-disabled={loadingRuns} onClick={() => { if (loadingRuns) return; setLoadingRuns(true); void load(cursor).catch(err => setError(message(err))).finally(() => setLoadingRuns(false)) }}>{loadingRuns ? 'Loading…' : 'Older history'}</button>}{run && <div className="safe-repair-run"><h3>{dateTime(run.created_at)} · {run.actor}</h3><p>{run.counts.confirmed.toLocaleString()} confirmed · {run.counts.waiting.toLocaleString()} waiting · {run.counts.review.toLocaleString()} {run.counts.review === 1 ? 'needs' : 'need'} review</p><ul className="safe-repair-items">{items.map(item => <li key={item.id}><span>{item.name} · {dateTime(item.time)}</span><span>{item.reason}</span></li>)}</ul>{itemCursor && <button className="button secondary" aria-disabled={loadingItems} onClick={() => { if (loadingItems) return; setLoadingItems(true); void show(run, itemCursor).finally(() => setLoadingItems(false)) }}>{loadingItems ? 'Loading…' : 'More records'}</button>}</div>}</div></section>
}
