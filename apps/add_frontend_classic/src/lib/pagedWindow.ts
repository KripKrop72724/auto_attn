// Paged lists ("Load more") and background refreshes.
//
// A realtime event or the periodic resync must not throw away the pages an
// operator has already loaded. A background refresh therefore re-reads the
// loaded window (not just page 1) and merges it with the rows already shown.

/** How many rows a background refresh should ask for: the loaded window, at least one page, at most the server's cap. */
export const windowLimit = (loaded: number, page: number, cap: number) => Math.min(cap, Math.max(page, loaded))

/**
 * Merges a refreshed window into the rows already loaded. The refreshed rows
 * replace the window they cover. When the server had more rows than it
 * returned (`truncated`), rows already loaded beyond the refreshed window are
 * kept in order, so pages loaded with "Load more" never vanish. `keptTail`
 * says whether such rows were kept; the caller should then keep its current
 * "load more" cursor instead of the refreshed one.
 */
export function mergeWindow<T>(
  current: readonly T[],
  fresh: readonly T[],
  truncated: boolean,
  key: (row: T) => string | number,
): { rows: T[]; keptTail: boolean } {
  if (!truncated || !fresh.length) return { rows: [...fresh], keptTail: false }
  const freshKeys = new Set(fresh.map(key))
  const lastKey = key(fresh[fresh.length - 1])
  const boundary = current.findIndex((row) => key(row) === lastKey)
  const tail = boundary < 0 ? [] : current.slice(boundary + 1).filter((row) => !freshKeys.has(key(row)))
  return { rows: [...fresh, ...tail], keptTail: tail.length > 0 }
}

export type WindowLoadKind = 'replace' | 'append' | 'refresh'

export type WindowLoadGate = {
  /**
   * Starts a load and returns its abort controller, or null when a refresh
   * must wait. A refresh never cancels a first load, a filter change or
   * "Load more": it is remembered and runs once that load settles. "Load
   * more" may cancel a refresh in flight; the refresh then runs again after
   * it, so it covers the page the operator added.
   */
  begin: (kind: WindowLoadKind) => AbortController | null
  /**
   * Call in `finally`. `current` says this was the newest load (clear the
   * loading state); `rerun` says a refresh waited and should run now.
   */
  settle: (controller: AbortController) => { current: boolean; rerun: boolean }
  /** Cancels everything, for example on unmount. */
  abort: () => void
  /** The filter key of the rows on screen; a refresh for another key reloads page 1. */
  loadedKey: string | null
}

export function createWindowLoadGate(): WindowLoadGate {
  let kind: WindowLoadKind | null = null
  let controller: AbortController | null = null
  let deferred = false
  const gate: WindowLoadGate = {
    loadedKey: null,
    begin(next) {
      if (next === 'refresh' && kind !== null && kind !== 'refresh') {
        deferred = true
        return null
      }
      if (next === 'append' && kind === 'refresh') deferred = true
      controller?.abort()
      controller = new AbortController()
      kind = next
      return controller
    },
    settle(settled) {
      if (settled !== controller) return { current: false, rerun: false }
      controller = null
      kind = null
      const rerun = deferred
      deferred = false
      return { current: true, rerun }
    },
    abort() {
      controller?.abort()
      controller = null
      kind = null
      deferred = false
    },
  }
  return gate
}
