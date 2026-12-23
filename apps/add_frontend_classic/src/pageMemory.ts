import { createContext, useContext, useEffect, useState } from 'react'

/** What a person typed or chose on a page, one set per Back step. In memory only: never in the address, never in the browser's storage. */
export const PageMemory = createContext<Map<string, unknown> | null>(null)

/** Like useState, but Back brings the page's last value back. Without PageMemory around it (one page alone in a test) it is a plain useState. */
export function useRemembered<T>(name: string, initial: T) {
  const memory = useContext(PageMemory)
  const state = useState<T>(() => (memory?.has(name) ? (memory.get(name) as T) : initial))
  const value = state[0]
  useEffect(() => { memory?.set(name, value) }, [memory, name, value])
  return state
}
