import { useEffect, useState, useSyncExternalStore } from 'react'
import { empty, type State } from './model'
import { authorize, decide, markUsed, type Context } from './sim/iam'
import { upgrade } from './sim/network'
import { tickAll } from './sim/tick'

const KEY = 'cloudstep-web-v1'
/** A value that components can subscribe to. */
export function createStore<T>(initial: T, onSet?: (value: T) => void) {
  let value = initial
  const listeners = new Set<() => void>()
  const get = () => value
  const set = (next: T) => { if (next !== value) { value = next; onSet?.(value); listeners.forEach(l => l()) } }
  return { get, set, use: () => useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, get) }
}

function load(): State {
  try { return upgrade({ ...empty(), ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }) } catch { return empty() }
}
let persist = true
const cloud = createStore<State>(load(), s => {
  if (persist) try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* storage unavailable: keep in memory */ }
})
export const useCloud = cloud.use, getCloud = cloud.get, setCloud = cloud.set

export interface Flash { id: number; text: string; bad: boolean }
const flashes = createStore<Flash[]>([])
export const useFlashes = flashes.use
export const dismiss = (id: number) => flashes.set(flashes.get().filter(f => f.id !== id))
let flashId = 0
/** Shows one success message at a time, for 8 seconds. Errors stay until dismissed or the page changes. */
export function notify(text: string, bad = false) {
  const id = ++flashId
  flashes.set([{ id, text, bad }, ...flashes.get().filter(f => f.bad)].slice(0, 3))
  if (!bad) setTimeout(() => dismiss(id), 8000)
}
export const clearErrors = () => flashes.set(flashes.get().filter(f => !f.bad))
export const clearFlashes = () => flashes.set([])

/** Runs a change as the signed-in identity. Returns an error message, or '' on success. */
export function run(change: (s: State) => State, action?: string, resource?: string, extra?: Context): string {
  try {
    const s = cloud.get()
    if (action) authorize(s, action, resource, s.session, extra)
    cloud.set(change(action ? markUsed(s, action) : s))
    return ''
  } catch (e) { return (e as Error).message }
}
/** Like run, but reports the result in the notification bar. */
export function perform(done: string, change: (s: State) => State, action?: string, resource?: string): boolean {
  const error = run(change, action, resource)
  notify(error || done, !!error)
  return !error
}
export const can = (s: State, action: string, resource?: string) => decide(s, s.session, action, resource).allowed
export function resetCloud() { cloud.set({ ...empty() }) }

/** Advances every service each second and follows changes made in other tabs. */
export function useClock() {
  useEffect(() => {
    const step = () => cloud.set(tickAll(cloud.get()))
    step()
    const timer = setInterval(step, 1000)
    const sync = (e: StorageEvent) => { if (e.key === KEY) { persist = false; cloud.set(load()); persist = true } }
    addEventListener('storage', sync)
    return () => { clearInterval(timer); removeEventListener('storage', sync) }
  }, [])
}
/** The current time, refreshed each second. */
export function useNow() {
  const [now, setNow] = useState(Date.now)
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  return now
}
