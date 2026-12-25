// A small engine for services that follow one pattern: resources with settings, a life cycle and actions.
// Each service in this folder describes its rules here. ServicePage.tsx draws all of them.
import { hash, log, need, newId, wholeNumber, type State } from '../model'
import { ACCOUNT } from '../sim/iam'

export interface Item { id: string; kind: string; name: string; created: number; /** Creating items turn active at this time. */ ready?: number; state: string; d: any; logs: string[] }
export type V = Record<string, string>
export type Pair = [value: string, label: string]
export interface FieldSpec {
  /** Starting text taken from the resource, for edit forms. */
  from?: (item: Item) => string; name: string; label: string; type: 'text' | 'number' | 'select' | 'area' | 'check' | 'multi'; value?: string; hint?: string; options?: (s: State, item?: Item) => Pair[]; none?: string }
export type Row = Record<string, string | number>
/** Text is shown as is. Rows become a table. */
export type Out = string | Row[]
export interface Act { label: string; fields?: FieldSpec[]; run: (c: Ctx, item: Item, v: V) => Out | void; /** Hides the action unless it applies. */ when?: (item: Item, s: State) => boolean; /** Permission name when it differs from the label. */ iam?: string; danger?: string }
export interface Kind {
  key: string; one: string; many: string; about: string; fields?: FieldSpec[]
  create?: (c: Ctx, v: V, name: string) => { d: any; state?: string; ms?: number } | void
  facts?: (i: Item, s: State, now: number) => [string, string | number | undefined][]
  tables?: (i: Item, s: State, now: number) => [title: string, rows: Row[], empty?: string][]
  acts?: Act[]; tick?: (c: Ctx, i: Item) => void; /** Handles an event from another service. Returns what happened. */ receive?: (c: Ctx, i: Item, event: any) => string
  /** Runs before deletion and throws when something still depends on the item. True keeps the item for now, because its deletion takes time. */ remove?: (c: Ctx, i: Item) => boolean | void
  names?: RegExp; seed?: string
}
export interface Service { key: string; name: string; group: string; about: string; prefix: string; kinds: Kind[]; notBuilt?: string }

const KINDS = new Map<string, Kind>()
export const register = (list: Service[]) => { for (const s of list) for (const k of s.kinds) KINDS.set(k.key, k); return list }
export const kindOf = (key: string) => KINDS.get(key)

/** A change in progress. If anything throws, the caller drops it and the saved state stays as it was. */
export class Ctx {
  s: State; now: number; depth = 0
  constructor(s: State, now: number) { this.s = s; this.now = now }
  list(kind: string) { return this.s.items.filter(i => i.kind === kind) }
  get(id: string, message = 'Choose a resource.'): Item { const i = this.s.items.find(x => x.id === id); if (!i) throw new Error(message); return i }
  find(id: string) { return this.s.items.find(x => x.id === id) }
  patch(id: string, d: object, state?: string) { this.s = { ...this.s, items: this.s.items.map(i => (i.id === id ? { ...i, d: { ...i.d, ...d }, state: state ?? i.state } : i)) } }
  note(id: string, text: string) { this.s = { ...this.s, items: this.s.items.map(i => (i.id === id ? { ...i, logs: [new Date(this.now).toLocaleTimeString() + ' · ' + text, ...i.logs].slice(0, 40) } : i)) } }
  add(kind: string, name: string, d: any, opts: { state?: string; ms?: number } = {}): Item {
    const item: Item = { id: newId(kind), kind, name, created: this.now, state: opts.ms ? 'creating' : opts.state ?? 'active', ready: opts.ms ? this.now + opts.ms : undefined, d, logs: [] }
    this.s = { ...this.s, items: [...this.s.items, item] }
    return item
  }
  drop(id: string) { this.s = { ...this.s, items: this.s.items.filter(i => i.id !== id) } }
  log(text: string) { this.s = log(this.s, text, this.now) }
  /** Applies a change from the core simulator, such as an S3 upload. */
  core(change: (s: State, now: number) => State) { this.s = change(this.s, this.now) }
  /** Sends an event to another service. */
  deliver(id: string, event: any): string {
    const i = this.find(id), kind = i && KINDS.get(i.kind)
    if (!i || !kind?.receive) return 'The target no longer exists'
    if (this.depth > 6) return 'Stopped: AWS detected a loop between these services'
    this.depth++
    try { return kind.receive(this, i, event) } catch (e) { return 'Failed: ' + (e as Error).message } finally { this.depth-- }
  }
}

// ---- Form helpers ----
export const t = (name: string, label: string, value = '', hint?: string): FieldSpec => ({ name, label, type: 'text', value, hint })
export const n = (name: string, label: string, value: number, hint?: string): FieldSpec => ({ name, label, type: 'number', value: String(value), hint })
export const area = (name: string, label: string, value = '', hint?: string): FieldSpec => ({ name, label, type: 'area', value, hint })
export const chk = (name: string, label: string, on = false): FieldSpec => ({ name, label, type: 'check', value: on ? 'on' : '' })
type Opts = (string | Pair)[] | ((s: State, item?: Item) => Pair[])
const pairs = (o: Opts) => (typeof o === 'function' ? o : () => o.map((x): Pair => (typeof x === 'string' ? [x, x] : x)))
export const sel = (name: string, label: string, options: Opts, hint?: string, none?: string): FieldSpec => ({ name, label, type: 'select', options: pairs(options), hint, none })
export const multi = (name: string, label: string, options: Opts, value = '', hint?: string): FieldSpec => ({ name, label, type: 'multi', options: pairs(options), value, hint })
export const of = (...kinds: string[]) => (s: State): Pair[] => s.items.filter(i => kinds.includes(i.kind)).map(i => [i.id, `${i.name}${kinds.length > 1 ? ' · ' + (KINDS.get(i.kind)?.one ?? '') : ''}`])
export const buckets = (s: State): Pair[] => s.buckets.map(b => [b.name, b.name])
export const subnets = (s: State): Pair[] => s.subnets.map(x => [x.id, `${x.name} · ${x.az}`])
export const vpcs = (s: State): Pair[] => s.vpcs.map(x => [x.id, `${x.name} · ${x.cidr}`])
export const instances = (s: State): Pair[] => s.instances.filter(i => i.state !== 'terminated').map(i => [i.id, `${i.name} · ${i.state}`])
export const balancers = (s: State): Pair[] => s.loadBalancers.map(l => [l.id, l.name])
export const databases = (s: State): Pair[] => s.databases.map(d => [d.id, d.id])
export const roles = (...service: string[]) => (s: State): Pair[] => s.roles.filter(r => !service.length || service.includes(r.service)).map(r => [r.name, r.name])

export const int = (v: string, min: number, max: number, label: string) => { const x = v === '' || v === undefined ? NaN : Number(v); wholeNumber(x, min, max, label); return x }
export const many = (v?: string) => (v ? v.split(',').map(x => x.trim()).filter(Boolean) : [])
export const arn = (service: string, name: string) => `arn:aws:${service}:ap-south-1:${ACCOUNT}:${name}`
export const json = (text: string, what = 'The text'): any => { try { return JSON.parse(text) } catch { throw new Error(what + ' is not valid JSON.') } }
export const nameOf = (s: State, id?: string) => s.items.find(i => i.id === id)?.name ?? s.loadBalancers.find(l => l.id === id)?.name ?? s.instances.find(i => i.id === id)?.name ?? s.vpcs.find(x => x.id === id)?.name ?? s.subnets.find(x => x.id === id)?.name ?? (id || '–')
/** Repeatable number from 0 to 1 for a text. */
export const chance = (text: string) => (Math.imul(hash(text) ^ 0x9e3779b9, 0x85ebca6b) >>> 0) / 2 ** 32
export const clip = (x: any, size = 160) => { const v = typeof x === 'string' ? x : JSON.stringify(x); return v.length > size ? v.slice(0, size) + '…' : v }
export const usd = (x: number) => '$' + x.toFixed(x < 1 ? 4 : 2)
export const time = (ms: number) => new Date(ms).toLocaleTimeString()
/** Matches an event against a pattern like {"source":["orders"],"detail":{"total":[{"numeric":[">",100]}]}}. */
export function matchPattern(pattern: any, event: any): boolean {
  return Object.entries(pattern ?? {}).every(([k, want]) => {
    const have = event?.[k]
    if (!Array.isArray(want)) return typeof want === 'object' && have !== undefined && matchPattern(want, have)
    return want.some(w => {
      if (w === null || typeof w !== 'object') return [have].flat().includes(w)
      if ('prefix' in w) return typeof have === 'string' && have.startsWith(w.prefix)
      if ('suffix' in w) return typeof have === 'string' && have.endsWith(w.suffix)
      if ('exists' in w) return (have !== undefined) === w.exists
      if ('anything-but' in w) return have !== undefined && ![w['anything-but']].flat().includes(have)
      if ('numeric' in w) { for (let i = 0; i < w.numeric.length; i += 2) { const [op, x] = [w.numeric[i], w.numeric[i + 1]]; if (!(op === '>' ? have > x : op === '>=' ? have >= x : op === '<' ? have < x : op === '<=' ? have <= x : have === x)) return false } return true }
      return false
    })
  })
}

// ---- Entry points for the pages ----
const NAMES = /^[\w./ @+-]{1,80}$/
export function createItem(s: State, kind: Kind, v: V, now = Date.now()): State {
  const c = new Ctx(s, now), name = (v.name ?? kind.seed ?? kind.one).trim()
  need((kind.names ?? NAMES).test(name), 'Use a simple name with letters, digits and hyphens.')
  need(!c.list(kind.key).some(i => i.name === name), `${name} already exists.`)
  const made = kind.create?.(c, v, name) ?? { d: v }
  const { name: _, ...rest } = made.d
  c.add(kind.key, name, rest, made)
  c.log(`Create${kind.one.replace(/[^A-Za-z0-9]/g, '')} ${name}`)
  return c.s
}
export function runAct(s: State, id: string, act: Act, v: V, now = Date.now()): { state: State; out?: Out } {
  const c = new Ctx(s, now), item = c.get(id, 'This resource no longer exists.')
  need(!act.when || act.when(item, s), 'This action does not apply now.')
  need(item.state !== 'deleting', 'This resource is being deleted.')
  const before = c.s, out = act.run(c, item, v) ?? undefined
  if (c.s !== before) c.log(`${act.label.replace(/[^A-Za-z0-9]/g, '')} ${item.name}`)
  return { state: c.s, out }
}
export function deleteItem(s: State, id: string, now = Date.now()): State {
  const c = new Ctx(s, now), i = c.get(id), kind = KINDS.get(i.kind)
  if (!kind?.remove?.(c, i)) c.drop(id)
  c.log(`Delete${kind?.one.replace(/[^A-Za-z0-9]/g, '')} ${i.name}`)
  return c.s
}
export function tickItems(s: State, now = Date.now()): State {
  if (!s.items.length) return s
  const c = new Ctx(s, now)
  if (s.items.some(i => i.ready && i.ready <= now)) c.s = { ...c.s, items: c.s.items.map(i => (i.ready && i.ready <= now ? { ...i, ready: undefined, state: 'active' } : i)) }
  for (const { id, kind } of s.items) { const k = KINDS.get(kind), i = k?.tick && c.find(id); if (i && i.state !== 'creating') try { k!.tick!(c, i) } catch { /* one broken resource must not stop the clock */ } }
  return c.s
}

// ---- Shared by many services: CloudWatch Logs, metrics, S3 and IAM ----
export function writeLog(c: Ctx, group: string, line: string) {
  const g = c.list('log-group').find(i => i.name === group) ?? c.add('log-group', group, { retention: 0, lines: [], filters: [] })
  const next = c.get(g.id), filters = next.d.filters.map((f: any) => (line.includes(f.pattern) ? { ...f, hits: f.hits + 1 } : f))
  c.patch(g.id, { lines: [...next.d.lines, { t: c.now, text: line }].slice(-200), filters })
  for (const f of next.d.filters) if (line.includes(f.pattern)) { metric(c, 'LogMetrics', f.name, 1); if (f.target) c.deliver(f.target, { source: 'aws.logs', detail: { group, line } }) }
}
/** Adds one data point to a CloudWatch metric. */
export function metric(c: Ctx, space: string, name: string, value: number) {
  const full = `${space}/${name}`, m = c.list('metric').find(i => i.name === full) ?? c.add('metric', full, { points: [] })
  c.patch(m.id, { points: [...c.get(m.id).d.points, { t: c.now, v: value }].slice(-120) })
}
export const bytes = (text: string) => new TextEncoder().encode(text).length
export const bucketsAnd = (...more: ((s: State) => Pair[])[]) => (s: State): Pair[] => [...buckets(s).map(([id]): Pair => [id, 'S3 bucket: ' + id]), ...more.flatMap(f => f(s))]
/** A step-by-step change shown as a table. */
export const steps = (...list: string[]): Row[] => list.map((x, k) => ({ Step: k + 1, What: x }))
