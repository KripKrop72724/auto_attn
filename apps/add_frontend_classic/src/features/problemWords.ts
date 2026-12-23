import { plainWords } from '../lib/offlineReason'

// The server's advice for these problems is to unplug the ESP for 10 seconds.
// IT has not agreed to that yet: a power cut at a bad moment can harm its memory.
const CALL_IT_FIRST = [
  'ADD_SOURCE_TAIL_STALE_GENERATION', 'ESP_DELIVERY_WORKER_FAULT', 'ESP_FATAL', 'ESP_LOCAL_FAILURE', 'HEARTBEAT_STALE',
]

/** What to do about a problem, in the names of the live screens. Null when the server has no advice. */
export function nextStep(problem: { code: string; next_step?: string | null }) {
  if (CALL_IT_FIRST.includes(problem.code)) return 'Call IT. Do not unplug the ESP.'
  return plainWords(problem.next_step) || null
}
