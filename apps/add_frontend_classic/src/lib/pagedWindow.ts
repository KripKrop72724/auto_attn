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
