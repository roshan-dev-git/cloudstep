import { useEffect, useSyncExternalStore } from 'react'
import { empty, tick, type State } from './model'

const KEY = 'cloudstep-web-v1'
function load(): State {
  try { return { ...empty(), ...JSON.parse(localStorage.getItem(KEY) ?? '{}') } } catch { return empty() }
}
let state = load()
const listeners = new Set<() => void>()
function set(next: State, persist = true) {
  if (next === state) return
  state = next
  if (persist) try { localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* storage unavailable: keep in memory */ }
  listeners.forEach(l => l())
}
/** Runs a change. Returns an error message, or '' on success. */
export function run(change: (s: State) => State): string {
  try { set(change(state)); return '' } catch (e) { return (e as Error).message }
}
export function useCloud(): State {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, () => state)
}
/** Advances instance states every second and follows changes made in other tabs. */
export function useClock() {
  useEffect(() => {
    const timer = setInterval(() => set(tick(state)), 1000)
    const sync = (e: StorageEvent) => { if (e.key === KEY) set(load(), false) }
    addEventListener('storage', sync)
    return () => { clearInterval(timer); removeEventListener('storage', sync) }
  }, [])
}
