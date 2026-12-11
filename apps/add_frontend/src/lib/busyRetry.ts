// A send the server could not take right now. While the dashboard's own sender
// holds the delivery lock the server answers 503 `ADD_BUSY` (a proxy may answer
// 502 to 504) and saves nothing: the same request, with the same request key,
// is sent again a few times. The server returns a task it already saved for
// that key, so nothing is sent twice.
import { ApiError } from '../api'

/** How many times one request is sent in all. */
export const BUSY_RETRIES = 5
export const BUSY_DELAY_MS = 3000

export const retryable = (failure: unknown) => failure instanceof ApiError &&
  (failure.code === 'ADD_BUSY' || [502, 503, 504].includes(failure.status))

export const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds) })
