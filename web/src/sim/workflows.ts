// Guided workflow engine, moved from the original app.
import { scenarios } from '../data/workflows'
import { need } from '../model'

export type Live = Record<string, any> & { time: number; result?: string }
export interface Stage { name: string; config: string[]; rev: number; out?: any; err?: string; live?: Live }
export interface Stack { id: number; flow: number; input: string; name: string; resources: (Stage | null)[]; history: string[] }
export interface Training { seq: number; stacks: Stack[]; exercises: Record<number, { a: string; b: string; ok: boolean }> }
export const freshTraining = (): Training => ({ seq: 0, stacks: [], exercises: {} })

export const CATEGORIES = ['All', 'Compute', 'Data', 'Networking', 'Security', 'Operations', 'Storage', 'AI']
const GROUPS: Record<string, number[]> = {
  Compute: [85, 79, 64, 110, 131, 423, 465, 818, 228, 494, 119, 416, 437, 828, 846], Security: [24, 488, 622, 667, 673, 695], Networking: [207, 458, 749, 14, 138, 194, 700, 733, 746, 762],
  Storage: [268, 281, 301, 366, 94, 113, 294, 314, 353, 358, 360], AI: [563, 566, 572], Operations: [481, 578, 778, 789, 801, 833, 840, 855],
}
export const category = (page: number) => Object.keys(GROUPS).find(k => GROUPS[k].includes(page)) ?? 'Data'

const note = (z: Stack, text: string) => { z.history = [new Date().toLocaleTimeString() + ' · ' + text, ...z.history].slice(0, 35) }
/** Clears results from a stage onwards, because they depend on what changed. */
export function invalidate(z: Stack, from: number) { z.resources.slice(from).forEach(r => { if (r) { delete r.out; delete r.err } }) }
export function runStage(z: Stack, i: number) {
  const r = z.resources[i]!, step = scenarios[z.flow].steps[i], options = Object.values(step.opts)
  invalidate(z, i)
  try {
    need(i === 0 || z.resources[i - 1]?.out, 'Upstream dependency unavailable')
    r.config.forEach((v, j) => { if (/^\d+$/.test(options[j][0])) need(/^\d{1,8}$/.test(v), 'Expected non-negative whole number') })
    const out = step.fn(structuredClone(z.resources[i - 1]?.out), z.input, r.config)
    JSON.stringify(out, (_, v) => { if (typeof v === 'number') need(Number.isFinite(v), 'Check numeric input and nonzero divisors'); return v })
    r.out = out; note(z, `${step.op} · succeeded · ${r.name}`)
  } catch (e) { r.err = (e as Error).message; note(z, `${step.name} · failed · ${r.err}`) }
}
export function createStack(t: Training, flow: number, broken: boolean): Stack {
  const f = scenarios[flow], id = ++t.seq, z: Stack = { id, flow, input: f.example, name: `${f.name} ${id}`, resources: [], history: [] }
  note(z, 'Environment created')
  if (broken) {
    const bad = Math.floor(Math.random() * f.steps.length)
    f.steps.forEach((s, j) => {
      const config = Object.values(s.opts).map(o => o[0])
      if (j === bad) config[Object.keys(s.opts).indexOf(s.key)] = s.fault
      z.resources.push({ name: `lab-${id}-${j + 1}`, config, rev: 1 })
      if (j <= bad) runStage(z, j)
    })
  }
  t.stacks.push(z)
  return z
}
export function configure(z: Stack, i: number, name: string, config: string[], execute: boolean) {
  need(name && !config.includes('') && !z.resources.some((v, j) => v?.name === name && i !== j), 'Use a unique name and complete every setting.')
  const r = z.resources[i]
  if (!r || r.name !== name || JSON.stringify(r.config) !== JSON.stringify(config)) {
    invalidate(z, i)
    z.resources[i] = { name, config, live: r?.live, rev: (r?.rev ?? 0) + 1 }
    note(z, `${r ? 'Updated' : 'Created'} ${name} · ${config.join(' / ')}`)
  }
  if (execute) runStage(z, i)
}
export function injectFault(z: Stack, i: number) {
  const s = scenarios[z.flow].steps[i], r = z.resources[i]!
  r.config[Object.keys(s.opts).indexOf(s.key)] = s.fault; r.rev++
  note(z, 'Configuration drift · ' + r.name); runStage(z, i)
}
export function discard(z: Stack, i: number) { invalidate(z, i); z.resources[i] = null; note(z, 'Deleted stage ' + (i + 1)) }
export function newInput(z: Stack, input: string) { need(input, 'Enter a sample workload.'); z.input = input; invalidate(z, 0); note(z, 'Input changed · replay all operations') }
export const firstOpen = (z: Stack) => { const n = scenarios[z.flow].steps.findIndex((_, k) => !z.resources[k]?.out); return n < 0 ? scenarios[z.flow].steps.length - 1 : n }

// ---- Live controls ----
const TYPES: Record<string, string> = { SQS: 'queue', RDS: 'database', Aurora: 'database', DynamoDB: 'table', CloudFront: 'cache', 'EC2 Auto Scaling': 'fleet', 'Route 53': 'dns', Lambda: 'lambda', 'Kinesis Data Streams': 'stream' }
export const liveType = (service: string): string | undefined => TYPES[service]
export interface Panel { hint: string; fields: [id: string, label: string, value: string][]; actions: [action: string, label: string][]; view: unknown }
const CLOCK: Panel['fields'][number] = ['advance', 'Seconds to advance', '60'], ADVANCE: Panel['actions'][number] = ['advance', 'Advance clock']
export function livePanel(type: string, r: Stage): Panel {
  const l: Live = r.live ?? { time: 0 }, now = l.time
  switch (type) {
    case 'queue': return { hint: 'Send a message, receive it and let the visibility timeout expire. Receive again to inspect the new handle. Keep retrying without deleting to move it to the dead-letter queue.', fields: [['msg', 'Message body', 'order-101'], ['handle', 'Receipt handle', l.receipt ?? ''], CLOCK], actions: [['send', 'Send message'], ['receive', 'Receive next'], ['ack', 'Delete by receipt'], ['redrive', 'Redrive DLQ'], ADVANCE], view: { messages: (l.messages ?? []).map((m: any) => ({ ...m, state: m.until > now ? 'in flight' : 'visible' })), deadLetters: l.dead ?? [] } }
    case 'database': case 'table': {
      const sql = type === 'database'
      return { hint: sql ? 'Write a record, snapshot the writer, overwrite the value, then fail over. The new writer retains the overwrite. Restore the earlier snapshot to a separate copy and compare.' : 'Write an item, read it, then attempt a conditional duplicate. Inspect the stream after a delete. Apply a TTL, advance the clock and run the simulated cleanup pass.',
        fields: [['recordKey', sql ? 'Row ID' : 'Partition key value', '42'], ['recordValue', 'Value', 'paid'], ...(sql ? [] : [['expire', 'TTL in seconds · 0 keeps item', '120'] as Panel['fields'][number], CLOCK])],
        actions: [['write', 'Write'], ['read', 'Read'], ['erase', 'Delete'], ['conditional', 'Insert if absent'], ['snapshot', 'Snapshot'], ['restore', 'Restore copy'], ...(sql ? [['promote', 'Fail over'] as Panel['actions'][number]] : [['ttl', 'Run TTL cleanup'] as Panel['actions'][number], ADVANCE])],
        view: { endpoint: l.writer ?? r.out.writer ?? 'table', current: l.rows ?? [], snapshot: l.backup, restoredCopy: l.copy, changes: l.stream } }
    }
    case 'cache': case 'dns': return { hint: 'Fetch twice. Change the origin value, then fetch before expiry and after expiry. Compare the cached and current values.', fields: [['originValue', type === 'dns' ? 'Authoritative answer' : 'Origin version', type === 'dns' ? '192.0.2.44' : 'v3'], ['cacheTtl', 'TTL seconds', type === 'dns' ? r.config[1] : '120'], CLOCK], actions: [['origin', 'Update source'], ['fetch', type === 'dns' ? 'Resolve' : 'Fetch'], ['purge', type === 'dns' ? 'Flush local resolver' : 'Invalidate'], ADVANCE], view: { source: l.origin ?? r.out.address ?? r.out.etag, cached: l.cached, expires: l.expires, hits: l.hits ?? 0 } }
    case 'fleet': return { hint: 'Apply 600 requests per second. Each target serves 100. Terminate one node, reconcile the fleet, and inspect unmet demand when the configured maximum is reached.', fields: [['demand', 'Requests per second', '600']], actions: [['scale', 'Apply demand'], ['kill', 'Terminate one'], ['heal', 'Reconcile']], view: { running: l.nodes ?? +r.config[0], desired: l.goal ?? +r.config[0], max: +r.config[1], shortfall: l.shortfall } }
    case 'lambda': return { hint: 'Invoke until concurrency is exhausted. Advance the clock to free slots. Try a duration longer than the function timeout.', fields: [['duration', 'Runtime seconds', '40'], ['eventJson', 'Event JSON', '{"id":42}'], CLOCK], actions: [['invoke', 'Invoke'], ADVANCE], view: { reserved: +r.config[2], invocations: (l.jobs ?? []).map((x: any) => ({ ...x, state: x.until > now ? 'Running' : x.final })) } }
    default: return { hint: 'Append records and poll twice. Set the cursor to zero and poll again to see how replay differs from queue deletion. This view models one partition.', fields: [['msg', 'Record', 'event-1'], ['cursor', 'Sequence index', '0']], actions: [['append', 'Put record'], ['poll', 'Get records'], ['seek', 'Seek']], view: { records: l.records ?? [], nextIndex: l.cursor ?? 0 } }
  }
}
export function operate(t: Training, z: Stack, stage: number, action: string, value: (id: string) => string) {
  const r = z.resources[stage]!, s = scenarios[z.flow].steps[stage], type = liveType(s.name)!, [a, b, c] = r.config, l: Live = (r.live ??= { time: 0 }), n = l.time
  const num = (id: string) => { need(/^\d{1,7}$/.test(value(id)), 'Use nonnegative whole numbers'); return Number(value(id)) }
  const perform = (): string => {
    if (action === 'advance') { l.time += num('advance'); return `Clock advanced to ${l.time}s` }
    if (type === 'queue') {
      const q: any[] = (l.messages ??= []), dead: any[] = (l.dead ??= [])
      if (action === 'send') { need(value('msg'), 'Enter a message'); const id = ++t.seq; q.push({ id, body: value('msg'), until: 0, receives: 0 }); return 'Sent ' + id }
      if (action === 'receive') {
        const m = q.find(x => x.until <= n)
        need(m, 'No visible messages')
        if (m.receives >= +b) { dead.push(...q.splice(q.indexOf(m), 1)); return `Moved ${m.id} to DLQ` }
        m.receives++; m.until = n + +a; m.handle = 'receipt-' + ++t.seq; l.receipt = m.handle
        return `${m.body} · received ${m.receives} times`
      }
      if (action === 'ack') { const j = q.findIndex(x => x.handle && x.handle === value('handle') && x.until > n); need(j >= 0, 'Expired or stale receipt handle'); q.splice(j, 1); l.receipt = ''; return 'Message deleted' }
      need(dead.length, 'DLQ empty'); q.push(...dead.splice(0).map(x => ({ ...x, until: 0, receives: 0, handle: '' }))); return 'Messages returned to source queue'
    }
    if (type === 'table' || type === 'database') {
      const rows: any[] = (l.rows ??= []), key = value('recordKey'), at = rows.findIndex(x => x.key === key), v = value('recordValue')
      if (action === 'snapshot') { l.backup = structuredClone(rows); return 'Snapshot created' }
      if (action === 'restore') { need(l.backup, 'Create a snapshot first'); l.copy = structuredClone(l.backup); return 'Restored to a separate copy' }
      if (action === 'promote') { l.writer = String(l.writer ?? r.out.writer).endsWith('-b') ? 'db-a' : 'db-b'; return `Reconnected to ${l.writer} · committed changes retained` }
      if (action === 'ttl') { l.rows = rows.filter(x => !x.expires || x.expires > n); return `Removed ${rows.length - l.rows.length} expired items` }
      need(key, 'Enter an ID')
      if (action === 'read') { need(at >= 0, 'No matching record'); return `${key} = ${rows[at].value}` }
      if (action === 'erase') { need(at >= 0, 'No matching record'); rows.splice(at, 1) }
      else {
        need(action !== 'conditional' || at < 0, 'ConditionalCheckFailed · item already exists')
        const ttl = type === 'table' ? num('expire') : 0
        rows[at < 0 ? rows.length : at] = { key, value: v, expires: ttl ? n + ttl : null }
      }
      if (type === 'table') l.stream = [{ event: action === 'erase' ? 'REMOVE' : at < 0 ? 'INSERT' : 'MODIFY', key, value: action === 'erase' || c === 'KEYS_ONLY' ? undefined : v }, ...(l.stream ?? [])].slice(0, 20)
      return `${action === 'erase' ? 'Deleted' : 'Committed'} ${key}`
    }
    if (action === 'origin') { need(value('originValue'), 'Enter a source value'); l.origin = value('originValue'); return 'Updated source. Cache unchanged.' }
    if (action === 'purge') { delete l.cached; delete l.expires; return 'Cleared local entry' }
    if (action === 'fetch') { if (l.cached && n < l.expires) { l.hits = (l.hits ?? 0) + 1; return 'HIT · ' + l.cached } l.expires = n + num('cacheTtl'); l.cached = l.origin ?? r.out.address ?? r.out.etag; return 'MISS · ' + l.cached }
    if (type === 'fleet') {
      l.nodes ??= +a; l.goal ??= +a
      if (action === 'scale') { const demand = num('demand'); l.goal = Math.min(+b, Math.ceil(demand / 100)); l.nodes = l.goal; l.shortfall = Math.max(0, demand - l.nodes * 100); return 'Scaling policy applied' }
      if (action === 'kill') { need(l.nodes > 0, 'Fleet empty'); l.nodes--; return 'Node lost' }
      l.nodes = Math.min(l.goal, +b); return 'Capacity reconciled'
    }
    if (action === 'invoke') { const jobs: any[] = (l.jobs ??= []), duration = num('duration'); need(jobs.filter(x => x.until > n).length < +c, 'TooManyRequests · concurrency exhausted'); const event = JSON.parse(value('eventJson')); jobs.push({ event, until: n + Math.min(duration, +a), final: duration > +a ? 'Timed out' : 'Succeeded' }); return 'Invocation accepted' }
    const records: string[] = (l.records ??= [])
    l.cursor ??= 0
    if (action === 'append') { records.push(value('msg')); return 'Appended at ' + (records.length - 1) }
    if (action === 'seek') { const pos = num('cursor'); need(pos <= records.length, 'Index out of range'); l.cursor = pos; return 'Position updated' }
    const values = records.slice(l.cursor); l.cursor = records.length; return values.join(' · ') || 'No new records'
  }
  try { l.result = perform() } catch (e) { l.result = (e as Error).message }
  note(z, `${s.name} · ${l.result}`)
}
