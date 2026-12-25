import { describe, expect, it } from 'vitest'
import { createVpc, createSubnet, empty, type State } from '../model'
import { SERVICES } from '../services'
import { launchInstances } from '../sim/compute'
import { createRole } from '../sim/iam'
import { createBucket, putObject } from '../sim/s3'
import { tickAll } from '../sim/tick'
import { KIT } from './index'
import { createItem, deleteItem, kindOf, runAct, type FieldSpec, type Item, type V } from './kit'

const T = 1_800_000_000_000
const fill = (fields: FieldSpec[] = [], s: State, item?: Item): V => Object.fromEntries(fields.map(f => { const o = f.options?.(s, item) ?? []; return [f.name, f.type === 'select' ? (f.value ?? (f.none !== undefined ? '' : o[0]?.[0]) ?? '') : f.type === 'multi' ? (f.value === '*' || !f.value ? o.map(x => x[0]).join(',') : f.value) : f.value ?? ''] }))
const make = (s: State, kind: string, name: string, v: V = {}, now = T) => createItem(s, kindOf(kind)!, { ...fill(kindOf(kind)!.fields, s), name, ...v }, now)
const at = (s: State, name: string) => s.items.find(i => i.name === name)!
const act = (s: State, name: string, label: string, v: V = {}, now = T) => { const i = at(s, name), a = kindOf(i.kind)!.acts!.find(x => x.label === label)!; return runAct(s, i.id, a, { ...fill(a.fields, s, i), ...v }, now) }
function base(): State {
  let s = createVpc(empty(), 'main', '10.0.0.0/16', T); s = createVpc(s, 'other', '10.1.0.0/16', T)
  s = createSubnet(s, s.vpcs[0].id, 'a', '10.0.1.0/24', 'ap-south-1a', T); s = createSubnet(s, s.vpcs[0].id, 'b', '10.0.2.0/24', 'ap-south-1b', T)
  s = createBucket(s, 'data-bucket-1', T); s = createBucket(s, 'data-bucket-2', T); s = putObject(s, 'data-bucket-1', 'sales/a.csv', 'city,amount\nChennai,10\nDelhi,5\nChennai,7', T)
  s = createRole(s, 'fn-role', 'lambda.amazonaws.com', ['AWSLambdaBasicExecutionRole', 'AmazonDynamoDBFullAccess', 'AmazonS3FullAccess', 'AmazonSQSFullAccess'], T); s = createRole(s, 'web-role', 'cognito-identity.amazonaws.com', ['AmazonS3ReadOnlyAccess'], T); s = createRole(s, 'ssm-role', 'ec2.amazonaws.com', ['AmazonSSMManagedInstanceCore'], T)
  return launchInstances(s, { name: 'web', type: 't3.micro', ami: 'Amazon Linux 2023', subnetId: s.subnets[0].id, allowSsh: true, allowHttp: true, count: 2, role: 'ssm-role', web: true }, T)
}
const run = (s: State, from: number, seconds: number) => { for (let k = 0; k <= seconds; k++) s = tickAll(s, from + k * 1000); return s }
/** Errors written for the user are plain Error objects. Anything else is a bug. */
const safely = (what: string, fn: () => void) => { try { fn() } catch (e) { if ((e as Error).constructor !== Error) throw new Error(`${what}: ${(e as Error).stack}`); return (e as Error).message } return '' }

describe('every service', () => {
  it('has unique keys that match no other page', () => {
    const kinds = KIT.flatMap(s => s.kinds.map(k => k.key)); expect(new Set(kinds).size).toBe(kinds.length)
    const keys = SERVICES.map(s => s.key); expect(new Set(keys).size).toBe(keys.length); expect(keys).not.toContain('learn')
  })
  it('creates each resource, runs each action and shows each page without a crash', () => {
    let s = run(base(), T, 12); const failed: string[] = []; let now = T + 20000
    const first = ['queue', 'topic', 'table', 'pool', 'ou', 'org-account', 'task-def', 'ecs-cluster', 'access-point', 'vault', 'glue-table', 'stream', 'function', 'dx', 'alarm', 'event-bus', 'secret', 'aurora-cluster', 'directory', 'web-acl', 'vpn']
    const kinds = KIT.flatMap(x => x.kinds).sort((a, b) => (first.indexOf(a.key) + 1 || 99) - (first.indexOf(b.key) + 1 || 99))
    s = { ...s, buckets: s.buckets.map(b => ({ ...b, versioning: true })) }
    for (const k of kinds) for (const n of [1, 2]) {
      const sfx = k.key === 'directory' || k.key === 'certificate' || k.key === 'identity' || k.key === 'domain-name' ? `n${n}.example.com` : `test-${n}`
      const v: V = k.key === 'vpn' ? { cidr: `192.168.${n}.0/24` } : k.key === 'dx' ? { cidr: `172.30.${n}.0/24`, speed: '1 Gbit/s' } : k.key === 'web-acl' || k.key === 'composite' ? {} : k.key === 'stack' && n === 2 ? { template: '{"Resources":{"Q":{"Type":"AWS::SQS::Queue"}}}' } : k.key === 'pipe' ? { target: s.items.find(i => i.kind === 'topic')?.id ?? '' } : k.key === 'receipt-rule' ? { bucket: 'data-bucket-1' } : k.key === 'access-log' ? { target: 'data-bucket-2' } : k.key === 'sync' ? { from: 'data-bucket-1', to: 'data-bucket-2' } : k.key === 'fw-policy' ? { acl: s.items.find(i => i.kind === 'web-acl')?.id ?? '' } : k.key === 'mirror' ? { target: s.instances[1].id } : {}
      const name = /example/.test(sfx) ? sfx : k.key === 'glue-table' ? 'sales_' + n : `${k.key}-${sfx}`
      const e = safely(k.key, () => { s = make(s, k.key, name, v, now) }); if (e && n === 1) failed.push(k.key + ': ' + e)
      now += 100
    }
    expect(failed).toEqual([])
    now += 15000; s = run(s, now, 5); now += 6000
    const messages: string[] = []
    for (const i of s.items) { const k = kindOf(i.kind)!; for (const a of k.acts ?? []) { const cur = s.items.find(x => x.id === i.id); if (!cur || (a.when && !a.when(cur, s))) continue
      const e = safely(`${k.key} ${a.label}`, () => { s = runAct(s, i.id, a, fill(a.fields, s, cur), now).state }); if (e) messages.push(`${k.key} · ${a.label}: ${e}`)
      const next = s.items.find(x => x.id === i.id)!; k.facts?.(next, s, now); k.tables?.(next, s, now); now += 50 } }
    s = run(s, now, 25); JSON.stringify(s)
    for (const i of s.items) { const k = kindOf(i.kind)!; k.facts?.(i, s, now); k.tables?.(i, s, now); safely('delete ' + k.key, () => { s = deleteItem(s, i.id, now) }) }
    expect(messages.length).toBeLessThan(80); if ((globalThis as any).SHOW_ERRORS) console.log(messages.join('\n'))
  })
})

describe('services that work together', () => {
  it('sends S3 events through SNS to two queues, then Lambda saves them in DynamoDB', () => {
    let s = run(base(), T, 1)
    s = make(s, 'queue', 'q1', { policy: 'services' }); s = make(s, 'queue', 'q2', { policy: 'owner' }); s = make(s, 'topic', 'news'); s = make(s, 'table', 'saved', { pk: 'id' })
    s = act(s, 'news', 'Create subscription', { target: at(s, 'q1').id }).state; s = act(s, 'news', 'Create subscription', { target: at(s, 'q2').id }).state
    s = make(s, 'function', 'saver', { code: 'save', role: 'fn-role', target: at(s, 'saved').id }); s = act(s, 'saver', 'Add trigger', { source: at(s, 'q1').id }).state
    s = make(s, 's3-event', 'up', { bucket: 'data-bucket-1', target: at(s, 'news').id, suffix: '.jpg' })
    s = putObject(s, 'data-bucket-1', 'cat.jpg', 'x', T + 1000); s = putObject(s, 'data-bucket-1', 'note.txt', 'x', T + 1000); s = run(s, T + 4000, 4)
    expect(at(s, 'up').d.sent).toBe(1); expect(at(s, 'q2').d.messages).toHaveLength(0); expect(at(s, 'q1').d.messages).toHaveLength(0); expect(at(s, 'saved').d.items).toHaveLength(1)
    expect(s.items.some(i => i.name === '/aws/lambda/saver' && i.d.lines.length > 1)).toBe(true)
  })
  it('hides received messages, orders FIFO groups and uses the dead-letter queue', () => {
    let s = make(base(), 'queue', 'dead'); s = make(s, 'queue', 'work', { dlq: at(s, 'dead').id, maxReceives: '1', visibility: '10' })
    s = act(s, 'work', 'Send message', { body: 'a' }).state; let r = act(s, 'work', 'Receive messages'); expect(r.out).toHaveLength(1); s = r.state
    expect(act(s, 'work', 'Receive messages').out).toMatch(/Empty/); s = act(s, 'work', 'Receive messages', {}, T + 11000).state; expect(at(s, 'dead').d.messages).toHaveLength(1)
    s = make(s, 'queue', 'x.fifo', { type: 'fifo' }); s = act(s, 'x.fifo', 'Send message', { body: '1', group: 'g', dedup: '1' }).state; s = act(s, 'x.fifo', 'Send message', { body: '2', group: 'g', dedup: '2' }).state
    expect(act(s, 'x.fifo', 'Send message', { body: '1', group: 'g', dedup: '1' }).out).toMatch(/not added/)
    r = act(s, 'x.fifo', 'Receive messages', { max: '1' }); expect((r.out as any)[0].Body).toBe('1'); expect(act(r.state, 'x.fifo', 'Receive messages').out).toMatch(/Empty/)
  })
  it('denies a function without permission and retries asynchronous calls', () => {
    let s = make(base(), 'table', 't-1'); s = make(s, 'function', 'f', { code: 'save', target: at(s, 't-1').id }); expect(act(s, 'f', 'Test').out).toMatch(/AccessDenied/)
    s = make(s, 'function', 'bad', { code: 'error' }); s = make(s, 'topic', 'tt'); s = act(s, 'tt', 'Create subscription', { protocol: 'lambda', target: at(s, 'bad').id }).state; s = act(s, 'tt', 'Publish message').state; expect(at(s, 'bad').d.runs).toBe(3)
  })
  it('creates a stack, rolls back a broken one and deletes the resources', () => {
    let s = make(base(), 'stack', 'shop'); expect(at(s, 'shop-orders').d.visibility).toBe(45); expect(s.buckets.some(b => b.name === 'shop-files-123')).toBe(true)
    expect(() => make(s, 'stack', 'again')).toThrow(/ROLLBACK/); expect(s.items.filter(i => i.kind === 'stack')).toHaveLength(1)
    s = deleteItem(s, at(s, 'shop').id, T); expect(s.items.some(i => i.name === 'shop-orders')).toBe(false); expect(s.buckets.some(b => b.name === 'shop-files-123')).toBe(false)
  })
  it('queries S3 with Athena, caches at CloudFront and blocks with WAF', () => {
    let s = make(base(), 'glue-table', 'sales', { bucket: 'data-bucket-1', prefix: 'sales/' }); s = make(s, 'workgroup', 'wg', { results: 'data-bucket-2' })
    expect(act(s, 'wg', 'Run query', { sql: 'SELECT city, sum(amount) AS total FROM sales GROUP BY city ORDER BY total DESC' }).out).toEqual([{ city: 'Chennai', total: 17 }, { city: 'Delhi', total: 5 }])
    s = make(s, 'distribution', 'cdn', { origin: 'data-bucket-1' }); let r = act(s, 'cdn', 'Request a page', { path: '/sales/a.csv' }); expect((r.out as any)[0]['X-Cache']).toMatch(/Miss/); r = act(r.state, 'cdn', 'Request a page', { path: '/sales/a.csv' }); expect((r.out as any)[0]['X-Cache']).toMatch(/Hit/)
    s = make(r.state, 'web-acl', 'acl'); s = act(s, 'acl', 'Add rule', { type: 'sqli' }).state; s = act(s, 'acl', 'Associate resource', { target: at(s, 'cdn').id }).state
    expect((act(s, 'cdn', 'Request a page', { path: "/x?q=' OR 1=1" }).out as any)[0].Status).toBe('403')
  })
  it('stops an instance from an alarm and evaluates boundaries and SCPs', () => {
    let s = run(base(), T, 20); const id = s.instances[0].id; s = make(s, 'alarm', 'low', { metric: 'cpu:' + id, op: '>', limit: '-1', seconds: '0', action: 'stop' }, T + 21000); s = run(s, T + 22000, 1); expect(s.instances[0].state).toBe('stopping')
    s = make(s, 'policy-test', 'p'); const res = (action: string, ctx = '{"aws:PrincipalOrgID":"o-example"}') => (act(s, 'p', 'Evaluate', { action, context: ctx }).out as any).at(-1).Result
    expect(res('s3:GetObject')).toBe('ALLOW'); expect(res('ec2:RunInstances')).toMatch(/needed allow/); expect(res('s3:GetObject', '{}')).toMatch(/Resource policy/)
  })
  it('scales ECS on a queue and runs commands through Systems Manager', () => {
    let s = run(base(), T, 20); s = make(s, 'queue', 'jobs', { policy: 'owner' }); s = make(s, 'task-def', 'td'); s = make(s, 'ecs-cluster', 'cl'); s = make(s, 'ecs-service', 'worker', { desired: '1', scale: 'sqs', queue: at(s, 'jobs').id })
    s = act(s, 'jobs', 'Send message', { count: '40' }).state; s = run(s, T + 21000, 3); expect(at(s, 'worker').d.desired).toBeGreaterThan(3); s = run(s, T + 25000, 40); expect(at(s, 'jobs').d.messages).toHaveLength(0); expect(at(s, 'worker').d.done).toBe(40)
    s = make(s, 'run-document', 'doc', { script: 'whoami' }); expect(act(s, 'doc', 'Run command', { targets: s.instances[0].id }, T + 70000).out).toMatch(/Success\n[\s\S]*root/)
  })
})
