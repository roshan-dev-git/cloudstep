import { describe, expect, it } from 'vitest'
import { KIT } from './index'
import { createSubnet, createVpc, empty, type State } from '../model'
import { launchInstances } from '../sim/compute'
import { createDatabase } from '../sim/rds'
import { createBucket, putObject } from '../sim/s3'
import { createFileSystem } from '../sim/storage'
import { tickAll } from '../sim/tick'
import { createItem, deleteItem, kindOf, runAct, type FieldSpec, type Item, type V } from './kit'
import { band, calculate } from './monitoring'
import { SOLUTIONS } from './compare'

const T = 1_800_000_000_000
const fill = (fields: FieldSpec[] = [], s: State, item?: Item): V => Object.fromEntries(fields.map(f => { const o = f.options?.(s, item) ?? []; return [f.name, f.type === 'select' ? (f.value ?? (f.none !== undefined ? '' : o[0]?.[0]) ?? '') : f.type === 'multi' ? (f.value === '*' || !f.value ? o.map(x => x[0]).join(',') : f.value) : f.from && item ? String(f.from(item)) : f.value ?? ''] }))
let now = T
const make = (s: State, kind: string, name: string, v: V = {}) => createItem(s, kindOf(kind)!, { ...fill(kindOf(kind)!.fields, s), name, ...v }, now)
const at = (s: State, name: string) => s.items.find(i => i.name === name)!
const act = (s: State, name: string, label: string, v: V = {}) => { const i = at(s, name), a = kindOf(i.kind)!.acts!.find(x => x.label === label)!; return runAct(s, i.id, a, { ...fill(a.fields, s, i), ...v }, now) }
const wait = (s: State, seconds: number) => { for (let k = 0; k < seconds; k++) s = tickAll(s, now += 1000); return s }
const fact = (s: State, name: string, label: string) => kindOf(at(s, name).kind)!.facts!(at(s, name), s, now).find(x => x[0] === label)?.[1]
const base = () => { now = T; let s = createVpc(empty(), 'main', '10.0.0.0/16', T); s = createSubnet(s, s.vpcs[0].id, 'a', '10.0.1.0/24', 'ap-south-1a', T); s = createSubnet(s, s.vpcs[0].id, 'b', '10.0.2.0/24', 'ap-south-1b', T); return createBucket(s, 'data-bucket-1', T) }

describe('containers', () => {
  it('runs kubectl, helm and manifests', () => {
    let s = wait(make(base(), 'eks-cluster', 'k'), 15)
    let r = act(s, 'k', 'Run kubectl or helm'); expect(r.out).toContain('deployment.apps/blog created'); expect(r.out).toContain('LoadBalancer'); s = r.state
    r = act(s, 'k', 'Run kubectl or helm', { lines: 'kubectl scale deployment blog --replicas=999\nkubectl set image deployment/blog blog=nginx:2\nkubectl rollout undo deployment/blog\nkubectl get deploy -o yaml\nhelm install w bitnami/nginx\nhelm list\nkubectl get nope' }); s = r.state
    expect(r.out).toContain('too many pods'); expect(r.out).toContain('image: nginx:1.29'); expect(r.out).toContain('deployed'); expect(r.out).toContain("doesn't have a resource type")
    r = act(s, 'k', 'Apply manifest'); expect(r.out).toBe('deployment.apps/shop created\nservice/shop created'); expect(act(r.state, 'k', 'Apply manifest').out).toContain('configured')
  })
  it('creates and removes the real servers of a Beanstalk environment', () => {
    let s = base(); const before = s.vpcs.length
    s = make(s, 'environment', 'shop', { real: 'on', mode: 'ha', count: '2' }); s = wait(s, 40)
    expect(s.loadBalancers).toHaveLength(1); expect(s.instances.filter(i => i.state === 'running')).toHaveLength(2)
    s = wait(deleteItem(s, at(s, 'shop').id, now), 90); expect(s.loadBalancers).toHaveLength(0); expect(s.items.some(i => i.kind === 'stack')).toBe(false); expect(s.asgs).toHaveLength(0); expect(s.vpcs).toHaveLength(before)
  })
})
describe('data', () => {
  it('restores tables, file systems, volumes, databases and servers from a backup', () => {
    let s = base(); s = launchInstances(s, { name: 'web', type: 't3.micro', ami: 'Amazon Linux 2023', subnetId: s.subnets[0].id, allowSsh: true, allowHttp: true, count: 1, web: true }, now)
    s = createDatabase(s, { id: 'shop-db', engine: 'MySQL', size: 'db.t3.micro', storage: 20, maxStorage: 0, backupDays: 1, vpcId: s.vpcs[0].id, groupId: s.groups[0].id } as any, now)
    s = createFileSystem(s, { name: 'files', oneZone: '', performance: 'General Purpose', throughput: 'Elastic', encrypted: true, iaDays: 0 } as any, now); s = make(s, 'table', 'orders'); s = act(s, 'orders', 'Put item').state; s = wait(s, 20)
    s = make(s, 'vault', 'safe'); s = make(s, 'backup-plan', 'plan', { what: 'ec2,ebs,rds,ddb,efs' }); const button = kindOf('backup-plan')!.acts![0].label; s = wait(act(s, 'plan', button).state, 20)
    const points: any[] = at(s, 'safe').d.points; expect(new Set(points.map(p => p.Service))).toEqual(new Set(['EC2', 'EBS', 'RDS', 'DynamoDB', 'EFS']))
    points.forEach((p, k) => { expect(p.copy.failed, p.Service).toBeUndefined(); const r = act(s, 'safe', 'Restore recovery point', { point: String(k), name: 'back-' + k }); s = r.state; expect(r.out).toBeTruthy() })
    const k = points.findIndex(p => p.Service === 'DynamoDB'); expect(at(s, 'back-' + k).d.items).toHaveLength(at(s, 'orders').d.items.length); expect(s.databases).toHaveLength(2); expect(s.fileSystems).toHaveLength(2); expect(s.volumes).toHaveLength(2)
  })
  it('copies real rows with DMS and applies later changes', () => {
    let s = base(); s = createDatabase(s, { id: 'shop-db', engine: 'MySQL', size: 'db.t3.micro', storage: 20, maxStorage: 0, backupDays: 1, vpcId: s.vpcs[0].id, groupId: s.groups[0].id } as any, now); s = wait(make(s, 'table', 'copy'), 20)
    s = make(s, 'migration', 'm', { from: 'shop-db', into: at(s, 'copy').id, type: 'cdc', sct: 'on' }); s = wait(act(s, 'm', 'Start task').state, 5); expect(at(s, 'copy').d.items.length).toBe(s.databases[0].rows.length)
  })
  it('asks questions, draws charts and transforms with SQL', () => {
    let s = putObject(base(), 'data-bucket-1', 'sales/a.csv', 'city,amount\nChennai,10\nDelhi,5\nChennai,7', T); s = make(s, 'glue-table', 'sales', { prefix: 'sales/', bucket: 'data-bucket-1', columns: 'city string, amount int' })
    s = make(s, 'dashboard', 'd', { table: at(s, 'sales').id, group: 'city', value: 'amount', chart: 'share' }); const tables = kindOf('dashboard')!.tables!(at(s, 'd'), s, now); expect(tables[0][1][0]).toMatchObject({ city: 'Chennai', Percent: '77%' })
    expect(act(s, 'd', 'Ask a question (Amazon Q)', { q: 'top 1 city by amount' }).out).toMatchObject([{ city: 'Chennai', answer: 17 }, {}]); expect(act(s, 'd', 'Ask a question (Amazon Q)', { q: 'how many rows' }).out).toMatchObject([{ answer: 3 }, {}])
  })
  it('asks Redis for the password', () => {
    const s = wait(make(base(), 'cache', 'c', { auth: 'on' }), 10); expect(act(s, 'c', 'Run redis-cli').out).toContain('"hello"'); expect(act(s, 'c', 'Run redis-cli', { lines: 'GET greeting' }).out).toContain('NOAUTH'); expect(act(s, 'c', 'Run redis-cli', { lines: 'AUTH no\nGET x' }).out).toContain('WRONGPASS')
  })
})
describe('events and monitoring', () => {
  it('calculates metric math and an expected range', () => {
    expect(calculate('100 * m1 / MAX(m2, 1)', 5, 50)).toBe(10); expect(() => calculate('alert(1)', 1, 1)).toThrow(/Use m1/); expect(band([1, 2], 2)).toBeUndefined(); const [lo, hi] = band(Array(20).fill(10), 2)!; expect(lo).toBeLessThan(10); expect(hi).toBeGreaterThan(10)
  })
  it('moves filtered messages through a pipe', () => {
    let s = make(base(), 'queue', 'in'); s = make(s, 'queue', 'out'); s = make(s, 'pipe', 'p', { source: at(s, 'in').id, target: at(s, 'out').id, filter: '{"total": [{"numeric": [">", 50]}]}' }); s = wait(s, 3)
    const send = kindOf('queue')!.acts![0].label; for (const x of ['{"total": 90}', '{"total": 10}']) s = act(s, 'in', send, { body: x }).state
    s = wait(s, 5); expect(at(s, 'out').d.messages.map((m: any) => m.body)).toEqual(['{"total":90}']); expect(fact(s, 'p', 'Filtered out')).toBe(1)
  })
})
describe('foundations', () => {
  it('chooses Regions by law, delay and price', () => {
    let s = make(base(), 'region-plan', 'r', { law: 'Europe', users: 'India', goal: 'speed' }); expect(fact(s, 'r', 'Best Region')).toMatch(/eu-west-3/); s = make(s, 'region-plan', 'q', { law: '', users: 'India', goal: 'price' }); expect(fact(s, 'q', 'Best Region')).toMatch(/us-east-1/)
  })
  it('steps through every architecture and answers every quiz', () => {
    for (const which of Object.keys(SOLUTIONS)) { let s = make(base(), 'solution', 'x', { which }); s = act(s, 'x', 'Show all steps').state; expect(at(s, 'x').d.step).toBe(SOLUTIONS[which].steps.length) }
    for (const [which] of kindOf('comparison')!.fields![0].options!(base())) { let s = make(base(), 'comparison', 'x', { which }); for (let k = 0; k < 12; k++) { const f = kindOf('comparison')!.acts![0].fields!, options = f[1].options!(s, at(s, 'x')).map(o => o[0]); const right = options.filter(answer => String(act(s, 'x', 'Quiz me', { answer }).out).startsWith('Right')); expect(right.length, which + k).toBeGreaterThan(0); s = act(s, 'x', 'Quiz me', { answer: right[0] }).state } }
  })
  it('loses RAID 0 but not RAID 1 with one bad disk', () => {
    let s = make(base(), 'raid', 'zero', { level: '0' }); s = make(s, 'raid', 'one', { level: '1' }); for (const n of ['zero', 'one']) s = act(s, n, 'Break one volume').state
    expect(fact(s, 'zero', 'State')).toBe('Lost'); expect(fact(s, 'one', 'Files')).toBe('data.db'); expect(fact(s, 'zero', 'IOPS')).toBe(6000)
  })
  it('runs an SDK script, docker commands and a canvas', () => {
    let s = make(base(), 'sdk-script', 'js'); let r = act(s, 'js', 'Run script'); expect(r.out).toContain('data-bucket-1'); s = r.state; expect(at(s, 'from-sdk').d.messages).toHaveLength(1)
    s = make(s, 'docker-lab', 'pc'); r = act(s, 'pc', 'Run docker commands'); expect(r.out).toContain('0.0.0.0:8080'); expect(act(r.state, 'pc', 'Run docker commands', { lines: 'docker run -d -p 8080:80 --name b nginx' }).out).toContain('already allocated')
    s = make(s, 'canvas', 'cv', { parts: 'queue,table,fn', ordered: 'on' }); s = act(s, 'cv', 'Create stack from canvas').state; expect(at(s, 'from-canvas').d.made.length).toBe(3)
  })
  it('stops an attack only with the right layers', () => {
    let s = make(base(), 'ddos-design', 'd', { use: 'asg' }); s = act(s, 'd', 'Simulate attack', { type: 'l7', size: '500' }).state; expect(at(s, 'd').d.log[0].Result).toBe('Down')
    s = act(s, 'd', 'Change layers', { use: 'cloudfront,waf,asg' }).state; s = act(s, 'd', 'Simulate attack', { type: 'l7', size: '500' }).state; expect(at(s, 'd').d.log[0].Result).toBe('Survived')
  })
  it('groups resources and runs notebooks', () => {
    let s = make(base(), 'resource-group', 'g', { text: 'data' }); expect(fact(s, 'g', 'Resources')).toBe(1); s = make(s, 'notebook', 'n'); expect(act(s, 'n', 'Run all cells').out).toMatch(/Result: 7\d/); expect(KIT.length).toBeGreaterThan(90)
  })
})
