/** Sort time for live lists. Rows heard within `within` ms of the newest row count as equally new, so the list keeps its order; older rows keep their own time. */
export function steadyTime<T>(rows: readonly T[], time: (row: T) => string | null | undefined, within: number) {
  const at = (row: T) => Date.parse(time(row) || '') || 0
  const newest = rows.reduce((latest, row) => Math.max(latest, at(row)), 0)
  return (row: T) => (newest - at(row) <= within ? newest : at(row))
}
