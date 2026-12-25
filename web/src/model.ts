// Pure simulator logic: no React and no browser APIs, so it can be tested directly.
// This file holds the shared state, networking, EC2 and S3. Other services live in ./sim.
import type { AccessKey, IamGroup, IamUser, PasswordPolicy, Policy, Role, Session } from './sim/iam'
import type { FileSystem, Image, Snapshot, Volume } from './sim/storage'
import type { AutoScalingGroup, LaunchTemplate, LoadBalancer, TargetGroup } from './sim/balancing'
import type { Database, DbSnapshot } from './sim/rds'
import type { DnsRecord, HealthCheck, HostedZone } from './sim/dns'
export type InstanceState = 'pending' | 'running' | 'stopping' | 'stopped' | 'rebooting' | 'shutting-down' | 'terminated'
export type Action = 'start' | 'stop' | 'reboot' | 'terminate'
export interface Rule { port: number; source: string }
export interface Vpc { id: string; name: string; cidr: string }
export interface Subnet { id: string; vpcId: string; name: string; cidr: string; az: string }
export interface SecurityGroup { id: string; vpcId: string; name: string; rules: Rule[] }
export interface Instance {
  id: string; name: string; type: string; ami: string; subnetId: string; groupId: string
  state: InstanceState; privateIp: string; publicIp?: string
  since: number; protect: boolean
  /** True when a web server answers on port 80. */
  web?: boolean; key?: string; asg?: string
}
export interface KeyPair { id: string; name: string }
export interface ObjectVersion { body: string; modified: number }
/** Older versions are kept newest first. A deleted object in a versioned bucket keeps its versions behind a delete marker. */
export interface S3Object { key: string; body: string; modified: number; versions?: ObjectVersion[]; deleted?: boolean }
export interface Bucket { name: string; created: number; objects: S3Object[]; versioning?: boolean }
export interface Shell { files: Record<string, string>; dirs: string[]; history: string[]; done: string[] }
export interface State {
  vpcs: Vpc[]; subnets: Subnet[]; groups: SecurityGroup[]; instances: Instance[]; keyPairs: KeyPair[]; buckets: Bucket[]; events: string[]
  users: IamUser[]; userGroups: IamGroup[]; roles: Role[]; customPolicies: Policy[]; accessKeys: AccessKey[]; passwordPolicy: PasswordPolicy; session: Session | null
  volumes: Volume[]; snapshots: Snapshot[]; images: Image[]; fileSystems: FileSystem[]; binDays: number
  loadBalancers: LoadBalancer[]; targetGroups: TargetGroup[]; templates: LaunchTemplate[]; asgs: AutoScalingGroup[]
  databases: Database[]; dbSnapshots: DbSnapshot[]
  zones: HostedZone[]; records: DnsRecord[]; healthChecks: HealthCheck[]
  shell: Shell
}

export const AZS = ['ap-south-1a', 'ap-south-1b', 'ap-south-1c']
export const TYPES = ['t3.micro', 't3.small', 'm6i.large', 'c6i.large', 'c6id.large']
/** Types with a local instance store. Its data is lost when the instance stops or terminates. */
export const INSTANCE_STORE: Record<string, number> = { 'c6id.large': 118 }
export const AMIS = ['Amazon Linux 2023', 'Ubuntu Server 24.04', 'Windows Server 2022']
export const DURATION: Partial<Record<InstanceState, number>> = { pending: 8000, stopping: 8000, rebooting: 6000, 'shutting-down': 8000 }
export const CHECKS_MS = 12000
export const KEEP_TERMINATED_MS = 300000
export const SHELL_HOME = '/home/cloudshell-user'
export const empty = (): State => ({
  vpcs: [], subnets: [], groups: [], instances: [], keyPairs: [], buckets: [], events: [],
  users: [], userGroups: [], roles: [], customPolicies: [], accessKeys: [], passwordPolicy: { length: 8, upper: false, lower: false, number: false, symbol: false, expireDays: 0 }, session: { kind: 'root' },
  volumes: [], snapshots: [], images: [], fileSystems: [], binDays: 0,
  loadBalancers: [], targetGroups: [], templates: [], asgs: [],
  databases: [], dbSnapshots: [],
  zones: [], records: [], healthChecks: [],
  shell: { files: {}, dirs: [SHELL_HOME], history: [], done: [] },
})

export const newId = (prefix: string) => prefix + '-0' + Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('')

export function parseCidr(text: string): { start: number; end: number; size: number } | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(text)
  if (!m) return null
  const parts = m.slice(1, 5).map(Number), bits = Number(m[5])
  if (bits > 32 || parts.some(p => p > 255)) return null
  const start = parts.reduce((n, p) => n * 256 + p, 0), size = 2 ** (32 - bits)
  return start % size ? null : { start, end: start + size - 1, size: bits }
}
const ip = (n: number) => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.')

export const need = (ok: unknown, message: string): void => { if (!ok) throw new Error(message) }
/** Finds an item or throws, so callers never act on something that was deleted in another tab. */
export function must<T>(list: T[], test: (item: T) => boolean, message: string): T {
  const item = list.find(test)
  if (!item) throw new Error(message)
  return item
}
export const uniqueName = (name: string, list: { name: string }[], pattern = /^[\w-]{1,32}$/) => {
  need(pattern.test(name), 'Use up to 32 letters, digits or hyphens for the name.')
  need(!list.some(x => x.name === name), name + ' already exists.')
}
export const wholeNumber = (n: number, min: number, max: number, label: string) => need(Number.isInteger(n) && n >= min && n <= max, `${label} must be a whole number from ${min} to ${max}.`)
/** Stable number for a string, used wherever the simulator needs a repeatable made-up value. */
export const hash = (text: string) => [...text].reduce((n, c) => (Math.imul(n, 31) + c.charCodeAt(0)) >>> 0, 7)
export const actor = (s: State) => (!s.session || s.session.kind === 'root' ? '' : ' · by ' + s.session.name)
export const log = (s: State, text: string, now: number): State => ({ ...s, events: [new Date(now).toLocaleString() + ' · ' + text + actor(s), ...s.events].slice(0, 100) })

export function createVpc(s: State, name: string, cidr: string, now = Date.now()): State {
  const c = parseCidr(cidr)
  if (!name.trim()) throw new Error('Enter a name.')
  if (!c || c.size < 16 || c.size > 28) throw new Error('Use an aligned IPv4 range from /16 to /28, for example 10.0.0.0/16.')
  const vpc = { id: newId('vpc'), name: name.trim(), cidr }
  return log({ ...s, vpcs: [...s.vpcs, vpc] }, 'CreateVpc ' + vpc.id, now)
}

export function createSubnet(s: State, vpcId: string, name: string, cidr: string, az: string, now = Date.now()): State {
  const vpc = s.vpcs.find(v => v.id === vpcId), c = parseCidr(cidr)
  if (!vpc) throw new Error('Choose a VPC.')
  if (!name.trim()) throw new Error('Enter a name.')
  const outer = parseCidr(vpc.cidr)!
  if (!c || c.size > 28 || c.start < outer.start || c.end > outer.end) throw new Error('The subnet must be /28 or larger and sit inside ' + vpc.cidr + '.')
  if (s.subnets.some(n => { const o = parseCidr(n.cidr)!; return n.vpcId === vpcId && o.start <= c.end && o.end >= c.start })) throw new Error('This range overlaps another subnet.')
  const subnet = { id: newId('subnet'), vpcId, name: name.trim(), cidr, az }
  return log({ ...s, subnets: [...s.subnets, subnet] }, 'CreateSubnet ' + subnet.id, now)
}

// ---- Security groups ----
export function createSecurityGroup(s: State, vpcId: string, name: string, now = Date.now()): State {
  must(s.vpcs, v => v.id === vpcId, 'Choose a VPC.')
  need(name.trim() && name.length <= 255, 'Enter a group name.')
  need(!s.groups.some(g => g.vpcId === vpcId && g.name === name), 'This VPC already has a security group with that name.')
  const group: SecurityGroup = { id: newId('sg'), vpcId, name, rules: [] }
  return log({ ...s, groups: [...s.groups, group] }, 'CreateSecurityGroup ' + group.id, now)
}
/** The source is an IPv4 range or the ID of another security group in the same VPC. */
export function addRule(s: State, groupId: string, port: number, source: string, now = Date.now()): State {
  const group = must(s.groups, g => g.id === groupId, 'Security group not found.')
  wholeNumber(port, 1, 65535, 'The port')
  need(parseCidr(source) || s.groups.some(g => g.id === source && g.vpcId === group.vpcId), 'The source must be an aligned IPv4 range or a security group in the same VPC.')
  need(!group.rules.some(r => r.port === port && r.source === source), 'This rule already exists.')
  return log({ ...s, groups: s.groups.map(g => (g.id === groupId ? { ...g, rules: [...g.rules, { port, source }] } : g)) }, 'AuthorizeSecurityGroupIngress ' + groupId, now)
}
export function removeRule(s: State, groupId: string, rule: Rule, now = Date.now()): State {
  return log({ ...s, groups: s.groups.map(g => (g.id === groupId ? { ...g, rules: g.rules.filter(r => r.port !== rule.port || r.source !== rule.source) } : g)) }, 'RevokeSecurityGroupIngress ' + groupId, now)
}
export function deleteSecurityGroup(s: State, groupId: string, now = Date.now()): State {
  const used = s.instances.some(i => i.groupId === groupId && i.state !== 'terminated') || s.loadBalancers.some(l => l.groupId === groupId) || s.databases.some(d => d.groupId === groupId)
    || s.templates.some(t => t.groupId === groupId) || s.fileSystems.some(f => f.targets.some(t => t.groupId === groupId)) || s.groups.some(g => g.id !== groupId && g.rules.some(r => r.source === groupId))
  need(!used, 'DependencyViolation: another resource still uses this security group.')
  return log({ ...s, groups: s.groups.filter(g => g.id !== groupId) }, 'DeleteSecurityGroup ' + groupId, now)
}
/** True when the group lets traffic in on this port from an address range or from a member of another group. */
export function allows(s: State, groupId: string, port: number, from: { cidr?: string; groupId?: string }): boolean {
  const inner = from.cidr ? parseCidr(from.cidr) : null
  return !!s.groups.find(g => g.id === groupId)?.rules.some(r => {
    if (r.port !== port) return false
    const outer = parseCidr(r.source)
    return outer ? !!inner && outer.start <= inner.start && outer.end >= inner.end : r.source === from.groupId
  })
}
export function createKeyPair(s: State, name: string, now = Date.now()): State {
  uniqueName(name, s.keyPairs, /^[\w.-]{1,64}$/)
  return log({ ...s, keyPairs: [...s.keyPairs, { id: newId('key'), name }] }, 'CreateKeyPair ' + name, now)
}

export interface LaunchInput { name: string; type: string; ami: string; subnetId: string; allowSsh: boolean; allowHttp: boolean; count: number; groupId?: string; web?: boolean; key?: string; asg?: string }

/** Launches instances. With no subnetId it also creates a default VPC and subnet. */
export function launch(state: State, input: LaunchInput, now = Date.now()): State {
  let s = state
  if (!input.name.trim()) throw new Error('Enter a name.')
  if (!Number.isInteger(input.count) || input.count < 1 || input.count > 10) throw new Error('Launch between 1 and 10 instances.')
  let subnetId = input.subnetId
  if (!subnetId) {
    let vpc = s.vpcs.find(v => v.name === 'default')
    if (!vpc) { s = createVpc(s, 'default', '172.31.0.0/16', now); vpc = s.vpcs[s.vpcs.length - 1] }
    let subnet = s.subnets.find(n => n.vpcId === vpc.id)
    if (!subnet) { s = createSubnet(s, vpc.id, 'default-a', '172.31.0.0/20', AZS[0], now); subnet = s.subnets[s.subnets.length - 1] }
    subnetId = subnet.id
  }
  const subnet = s.subnets.find(n => n.id === subnetId)
  if (!subnet) throw new Error('Choose a subnet.')
  const range = parseCidr(subnet.cidr)!
  const used = new Set(s.instances.filter(i => i.subnetId === subnetId && i.state !== 'terminated').map(i => i.privateIp))
  const free: string[] = []
  for (let n = range.start + 4; n < range.end && free.length < input.count; n++) if (!used.has(ip(n))) free.push(ip(n))
  if (free.length < input.count) throw new Error('Not enough free addresses in this subnet.')
  const rules: Rule[] = [...(input.allowSsh ? [{ port: 22, source: '203.0.113.10/32' }] : []), ...(input.allowHttp ? [{ port: 80, source: '0.0.0.0/0' }] : [])]
  if (input.groupId) need(s.groups.some(g => g.id === input.groupId && g.vpcId === subnet.vpcId), 'The security group and subnet must be in the same VPC.')
  if (input.key) must(s.keyPairs, k => k.name === input.key, 'Key pair not found.')
  const custom = s.images.find(m => m.id === input.ami)
  if (!custom) need(AMIS.includes(input.ami), 'Choose an AMI.')
  if (custom) need(custom.state === 'available', 'This AMI is still pending.')
  const source = custom && must(s.snapshots, x => x.id === custom.snapshotId, 'The snapshot behind this AMI was deleted.')
  const groupId = input.groupId || newId('sg')
  let wizard = 1
  while (s.groups.some(g => g.vpcId === subnet.vpcId && g.name === 'launch-wizard-' + wizard)) wizard++
  const groups = input.groupId ? s.groups : [...s.groups, { id: groupId, vpcId: subnet.vpcId, name: 'launch-wizard-' + wizard, rules }]
  const made: Instance[] = free.map((privateIp, n) => ({
    id: newId('i'), name: input.name.trim() + (input.count > 1 ? '-' + (n + 1) : ''), type: input.type, ami: input.ami,
    subnetId, groupId, state: 'pending', privateIp, since: now, protect: false,
    web: input.web || custom?.web, key: input.key, asg: input.asg,
  }))
  const roots: Volume[] = made.map(i => ({
    id: newId('vol'), name: i.name + '-root', az: subnet.az, type: 'gp3', size: source?.size ?? (input.ami.startsWith('Windows') ? 30 : 8), iops: 3000, encrypted: !!source?.encrypted, multiAttach: false,
    state: 'in-use', since: now, snapshotId: source?.id, attachments: [{ instanceId: i.id, device: '/dev/xvda', deleteOnTermination: true }],
  }))
  return log({ ...s, groups, instances: [...s.instances, ...made], volumes: [...s.volumes, ...roots] }, 'RunInstances ' + made.map(i => i.id).join(', '), now)
}

const ALLOWED: Record<Action, InstanceState[]> = { start: ['stopped'], stop: ['running'], reboot: ['running'], terminate: ['pending', 'running', 'stopping', 'stopped', 'rebooting'] }
const NEXT: Record<Action, InstanceState> = { start: 'pending', stop: 'stopping', reboot: 'rebooting', terminate: 'shutting-down' }
export const canDo = (i: Instance, a: Action) => ALLOWED[a].includes(i.state)

export function act(s: State, id: string, action: Action, now = Date.now()): State {
  const target = s.instances.find(i => i.id === id)
  if (!target) throw new Error('Instance not found.')
  if (!canDo(target, action)) throw new Error(`Cannot ${action} an instance that is ${target.state}.`)
  if (action === 'terminate' && target.protect) throw new Error('Turn off termination protection first.')
  const next: Instance = { ...target, state: NEXT[action], since: now, publicIp: action === 'reboot' ? target.publicIp : undefined }
  return log({ ...s, instances: s.instances.map(i => (i.id === id ? next : i)) }, action + ' ' + id, now)
}

/** Advances instance states. Returns the same object when nothing changed. The other services advance in sim/tick.ts. */
export function tick(s: State, now = Date.now()): State {
  let changed = false
  const instances = s.instances.flatMap(i => {
    if (i.state === 'terminated' && now - i.since >= KEEP_TERMINATED_MS) { changed = true; return [] }
    const ms = DURATION[i.state]
    if (ms === undefined || now - i.since < ms) return [i]
    changed = true
    const state: InstanceState = i.state === 'stopping' ? 'stopped' : i.state === 'shutting-down' ? 'terminated' : 'running'
    // 198.51.100.0/24 is reserved for documentation, so it never points at a real host.
    const publicIp = state === 'running' ? i.publicIp ?? '198.51.100.' + (1 + (parseInt(i.id.slice(-4), 16) % 250)) : undefined
    return [{ ...i, state, since: now, publicIp }]
  })
  if (!changed) return s
  // Volumes leave with a terminated instance when "delete on termination" is set and stay available otherwise.
  const gone = new Set(instances.filter(i => i.state === 'terminated').map(i => i.id))
  const volumes = s.volumes.flatMap(v => {
    const lost = v.attachments.filter(a => gone.has(a.instanceId))
    if (!lost.length) return [v]
    const attachments = v.attachments.filter(a => !gone.has(a.instanceId))
    return !attachments.length && lost.some(a => a.deleteOnTermination) ? [] : [{ ...v, attachments, state: attachments.length ? v.state : 'available' as const }]
  })
  const targetGroups = s.targetGroups.map(g => (g.targets.some(t => gone.has(t.instanceId)) ? { ...g, targets: g.targets.filter(t => !gone.has(t.instanceId)) } : g))
  const fileSystems = s.fileSystems.map(f => (f.mounts.some(m => gone.has(m)) ? { ...f, mounts: f.mounts.filter(m => !gone.has(m)) } : f))
  return { ...s, instances, volumes, targetGroups, fileSystems }
}

export function createBucket(s: State, name: string, now = Date.now()): State {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) throw new Error('Use 3 to 63 lowercase letters, digits or hyphens.')
  if (s.buckets.some(b => b.name === name)) throw new Error('A bucket with this name already exists.')
  return log({ ...s, buckets: [...s.buckets, { name, created: now, objects: [] }] }, 'CreateBucket ' + name, now)
}
const inBucket = (s: State, name: string, change: (b: Bucket) => Bucket): State => {
  must(s.buckets, b => b.name === name, 'NoSuchBucket: ' + name)
  return { ...s, buckets: s.buckets.map(b => (b.name === name ? change(b) : b)) }
}
export function putObject(s: State, bucket: string, key: string, body: string, now = Date.now()): State {
  if (!key.trim()) throw new Error('Enter an object key.')
  if (body.length > 100000) throw new Error('Keep objects under 100 KB.')
  return log(inBucket(s, bucket, b => {
    const old = b.objects.find(o => o.key === key)
    const versions = b.versioning && old ? [...(old.deleted ? [] : [{ body: old.body, modified: old.modified }]), ...(old.versions ?? [])] : old?.versions
    return { ...b, objects: [...b.objects.filter(o => o.key !== key), { key, body, modified: now, versions }] }
  }), 'PutObject ' + bucket + '/' + key, now)
}
/** Versioned buckets keep the data behind a delete marker. Other buckets remove it. */
export function deleteObject(s: State, bucket: string, key: string, now = Date.now()): State {
  return log(inBucket(s, bucket, b => ({ ...b, objects: b.objects.flatMap(o => (o.key !== key ? [o] : b.versioning ? [{ ...o, deleted: true, versions: [{ body: o.body, modified: o.modified }, ...(o.versions ?? [])] }] : [])) })), 'DeleteObject ' + bucket + '/' + key, now)
}
/** Makes an older version current. Restoring a deleted object removes its delete marker. */
export function restoreVersion(s: State, bucket: string, key: string, index: number, now = Date.now()): State {
  const version = s.buckets.find(b => b.name === bucket)?.objects.find(o => o.key === key)?.versions?.[index]
  if (!version) throw new Error('Version not found.')
  return putObject(s, bucket, key, version.body, now)
}
export function purgeObject(s: State, bucket: string, key: string, now = Date.now()): State {
  return log(inBucket(s, bucket, b => ({ ...b, objects: b.objects.filter(o => o.key !== key) })), 'DeleteObjectVersion ' + bucket + '/' + key, now)
}
export function setVersioning(s: State, bucket: string, versioning: boolean, now = Date.now()): State {
  return log(inBucket(s, bucket, b => ({ ...b, versioning })), 'PutBucketVersioning ' + bucket, now)
}
export function deleteBucket(s: State, name: string, now = Date.now()): State {
  if (s.buckets.find(b => b.name === name)?.objects.length) throw new Error('Empty the bucket first, including deleted objects that still have versions.')
  return log({ ...s, buckets: s.buckets.filter(b => b.name !== name) }, 'DeleteBucket ' + name, now)
}
