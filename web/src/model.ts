import type { Item } from './svc/kit'
// Pure simulator logic: no React and no browser APIs, so it can be tested directly.
// This file holds the shared state, VPC basics, security groups and EC2. Other services live in ./sim.
import type { AccessKey, IamGroup, IamUser, PasswordPolicy, Policy, Role, Session } from './sim/iam'
import type { FileSystem, Image, Snapshot, Volume } from './sim/storage'
import type { AutoScalingGroup, LaunchTemplate, LoadBalancer, TargetGroup } from './sim/balancing'
import type { Database, DbSnapshot } from './sim/rds'
import type { ElasticIp, Endpoint, FlowLog, InternetGateway, NatGateway, NetworkAcl, Peering, RouteTable } from './sim/network'
import type { Bucket } from './sim/s3'
import type { CapacityReservation, DedicatedHost, Fleet, NetworkInterface, PlacementGroup, Reserved, SavingsPlan, SpotRequest } from './sim/compute'
import type { Guest } from './sim/guest'
import type { DnsRecord, HealthCheck, HostedZone } from './sim/dns'
export type InstanceState = 'pending' | 'running' | 'stopping' | 'stopped' | 'rebooting' | 'shutting-down' | 'terminated'
export type Action = 'start' | 'stop' | 'reboot' | 'terminate'
export interface Rule { port: number; source: string }
export interface Vpc { id: string; name: string; cidr: string }
export interface Subnet { id: string; vpcId: string; name: string; cidr: string; az: string; /** Gives new instances a public address. */ autoPublic?: boolean }
export interface SecurityGroup { id: string; vpcId: string; name: string; rules: Rule[]; isDefault?: boolean; /** Outbound rules. Missing means the default rule, which allows everything. */ egress?: Rule[] }
export interface Instance {
  id: string; name: string; type: string; ami: string; subnetId: string; groupId: string
  state: InstanceState; privateIp: string; publicIp?: string
  since: number; protect: boolean
  /** True when a web server answers on port 80. */
  web?: boolean; key?: string; asg?: string
  /** False when the instance gets no automatic public address. */
  autoPublic?: boolean
  /** Security groups beyond the first. Their rules add up. */
  moreGroups?: string[]
  /** IAM role in the instance profile. */
  role?: string
  userData?: string
  /** The disk and software seen in a terminal session. Created at the first boot. */
  guest?: Guest
  /** Allows hibernation. It has to be chosen at launch. */
  hibernation?: boolean
  /** Stopped with its memory saved on the root volume. */
  hibernated?: boolean
  /** Spot request ID. */
  spot?: string; fleet?: string
  tenancy?: 'dedicated' | 'host'; hostId?: string
  placement?: string; partition?: number
  /** Physical rack, which decides what one hardware failure takes down. */
  rack?: string
  /** The hardware below the instance failed. Stop and start moves it to a new host. */
  impaired?: boolean
}
export interface KeyPair { id: string; name: string }
export interface Shell { files: Record<string, string>; dirs: string[]; history: string[]; done: string[] }
export interface State {
  vpcs: Vpc[]; subnets: Subnet[]; groups: SecurityGroup[]; instances: Instance[]; keyPairs: KeyPair[]; buckets: Bucket[]; events: string[]
  users: IamUser[]; userGroups: IamGroup[]; roles: Role[]; customPolicies: Policy[]; accessKeys: AccessKey[]; passwordPolicy: PasswordPolicy; session: Session | null; /** MFA on the root user. */ rootMfa?: boolean
  volumes: Volume[]; snapshots: Snapshot[]; images: Image[]; fileSystems: FileSystem[]; binDays: number
  loadBalancers: LoadBalancer[]; targetGroups: TargetGroup[]; templates: LaunchTemplate[]; asgs: AutoScalingGroup[]
  databases: Database[]; dbSnapshots: DbSnapshot[]
  igws: InternetGateway[]; routeTables: RouteTable[]; eips: ElasticIp[]; nats: NatGateway[]; acls: NetworkAcl[]; peerings: Peering[]; endpoints: Endpoint[]; flowLogs: FlowLog[]
  zones: HostedZone[]; records: DnsRecord[]; healthChecks: HealthCheck[]
  spotRequests: SpotRequest[]; fleets: Fleet[]; hosts: DedicatedHost[]; capacity: CapacityReservation[]; reserved: Reserved[]; savings: SavingsPlan[]
  placements: PlacementGroup[]; enis: NetworkInterface[]
  /** Simulated Spot price spikes: when each ends, by "type|zone". */
  spikes: Record<string, number>
  /** Zone where AWS has run out of spare capacity in the simulation, or ''. */
  shortage: string
  /** Resources of every service described in svc/. */
  items: Item[]
  shell: Shell
}

export const AZS = ['ap-south-1a', 'ap-south-1b', 'ap-south-1c']
export interface InstanceType { family: string; cpu: number; memory: number; network: string; /** Local instance store in GB. */ store?: number; /** Illustrative On-Demand price in US dollars per hour. */ price: number; enis: number }
const type = (family: string, cpu: number, memory: number, price: number, network: string, enis: number, store?: number): InstanceType => ({ family, cpu, memory, price, network, enis, store })
/** A small part of the AWS catalog. Prices are rounded examples, not a quote. */
export const INSTANCE_TYPES: Record<string, InstanceType> = {
  't3.micro': type('General purpose', 2, 1, 0.0104, 'Up to 5 Gbps', 2), 't2.micro': type('General purpose', 1, 1, 0.0116, 'Low to moderate', 2), 't3.small': type('General purpose', 2, 2, 0.0208, 'Up to 5 Gbps', 3), 't3.medium': type('General purpose', 2, 4, 0.0416, 'Up to 5 Gbps', 3), 't2.xlarge': type('General purpose', 4, 16, 0.1856, 'Moderate', 3),
  'm5.large': type('General purpose', 2, 8, 0.096, 'Up to 10 Gbps', 3), 'm6i.large': type('General purpose', 2, 8, 0.096, 'Up to 12.5 Gbps', 3), 'm5.2xlarge': type('General purpose', 8, 32, 0.384, 'Up to 10 Gbps', 4), 'm5.8xlarge': type('General purpose', 32, 128, 1.536, '10 Gbps', 8), 'm5.metal': type('General purpose', 96, 384, 4.608, '25 Gbps', 15),
  'c5.large': type('Compute optimized', 2, 4, 0.085, 'Up to 10 Gbps', 3), 'c6i.large': type('Compute optimized', 2, 4, 0.085, 'Up to 12.5 Gbps', 3), 'c6id.large': type('Compute optimized', 2, 4, 0.1008, 'Up to 12.5 Gbps', 3, 118), 'c5d.4xlarge': type('Compute optimized', 16, 32, 0.768, 'Up to 10 Gbps', 8, 400),
  'r5.large': type('Memory optimized', 2, 16, 0.126, 'Up to 10 Gbps', 3), 'r5.16xlarge': type('Memory optimized', 64, 512, 4.032, '20 Gbps', 15), 'x1e.xlarge': type('Memory optimized', 4, 122, 0.834, 'Up to 10 Gbps', 3, 120),
  'i3.large': type('Storage optimized', 2, 15, 0.156, 'Up to 10 Gbps', 3, 475), 'd3.xlarge': type('Storage optimized', 4, 32, 0.499, 'Up to 15 Gbps', 4, 5940),
  'g4dn.xlarge': type('Accelerated computing', 4, 16, 0.526, 'Up to 25 Gbps', 3, 125), 'p3.2xlarge': type('Accelerated computing', 8, 61, 3.06, 'Up to 10 Gbps', 4), 'hpc6a.48xlarge': type('HPC optimized', 96, 384, 2.88, '100 Gbps', 2),
}
export const TYPES = Object.keys(INSTANCE_TYPES)
/** Types with a local instance store. Its data is lost when the instance stops or terminates. */
export const INSTANCE_STORE: Record<string, number> = Object.fromEntries(Object.entries(INSTANCE_TYPES).flatMap(([k, v]) => (v.store ? [[k, v.store]] : [])))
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
  igws: [], routeTables: [], eips: [], nats: [], acls: [], peerings: [], endpoints: [], flowLogs: [],
  zones: [], records: [], healthChecks: [],
  spotRequests: [], fleets: [], hosts: [], capacity: [], reserved: [], savings: [], placements: [], enis: [], spikes: {}, shortage: '', items: [],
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
export const ipText = (n: number) => [24, 16, 8, 0].map(s => Math.floor(n / 2 ** s) % 256).join('.')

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

export const mainTable = (vpcId: string): RouteTable => ({ id: newId('rtb'), vpcId, name: 'main', main: true, routes: [], subnetIds: [] })
/** The default network ACL allows everything both ways. */
export const defaultAcl = (vpcId: string): NetworkAcl => ({ id: newId('acl'), vpcId, name: 'default', isDefault: true, subnetIds: [], rules: [true, false].map(inbound => ({ number: 100, inbound, from: 0, to: 65535, cidr: '0.0.0.0/0', allow: true })) })
/** Members of the default group reach each other on every port, and nothing else gets in. */
export const defaultGroup = (vpcId: string): SecurityGroup => { const id = newId('sg'); return { id, vpcId, name: 'default', isDefault: true, rules: [{ port: ANY_PORT, source: id }] } }
/** Default groups stay at the end of the list. */
const withGroup = (list: SecurityGroup[], g: SecurityGroup) => [...list.filter(x => !x.isDefault), g, ...list.filter(x => x.isDefault)]
/** A new VPC comes with a main route table and a default network ACL, but no way to the internet. */
export function createVpc(s: State, name: string, cidr: string, now = Date.now()): State {
  const c = parseCidr(cidr)
  if (!name.trim()) throw new Error('Enter a name.')
  if (!c || c.size < 16 || c.size > 28) throw new Error('Use an aligned IPv4 range from /16 to /28, for example 10.0.0.0/16.')
  const vpc = { id: newId('vpc'), name: name.trim(), cidr }
  return log({ ...s, vpcs: [...s.vpcs, vpc], routeTables: [...s.routeTables, mainTable(vpc.id)], acls: [...s.acls, defaultAcl(vpc.id)], groups: [...s.groups, defaultGroup(vpc.id)] }, 'CreateVpc ' + vpc.id, now)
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
  return log({ ...s, groups: withGroup(s.groups, group) }, 'CreateSecurityGroup ' + group.id, now)
}
/** The source is an IPv4 range or the ID of another security group in the same VPC. */
export function addRule(s: State, groupId: string, port: number, source: string, now = Date.now()): State {
  const group = must(s.groups, g => g.id === groupId, 'Security group not found.')
  wholeNumber(port, 0, 65535, 'The port')
  need(source === ANY_V6 || parseCidr(source) || s.groups.some(g => g.id === source && g.vpcId === group.vpcId), 'The source must be an aligned IPv4 range or a security group in the same VPC.')
  need(!group.rules.some(r => r.port === port && r.source === source), 'This rule already exists.')
  return log({ ...s, groups: s.groups.map(g => (g.id === groupId ? { ...g, rules: [...g.rules, { port, source }] } : g)) }, 'AuthorizeSecurityGroupIngress ' + groupId, now)
}
export function removeRule(s: State, groupId: string, rule: Rule, now = Date.now()): State {
  return log({ ...s, groups: s.groups.map(g => (g.id === groupId ? { ...g, rules: g.rules.filter(r => r.port !== rule.port || r.source !== rule.source) } : g)) }, 'RevokeSecurityGroupIngress ' + groupId, now)
}
export function deleteSecurityGroup(s: State, groupId: string, now = Date.now()): State {
  const used = s.instances.some(i => groupsOf(i).includes(groupId) && i.state !== 'terminated') || s.enis.some(e => e.groupId === groupId) || s.loadBalancers.some(l => l.groupId === groupId) || s.databases.some(d => d.groupId === groupId)
    || s.templates.some(t => t.groupId === groupId) || s.endpoints.some(e => e.groupId === groupId) || s.fileSystems.some(f => f.targets.some(t => t.groupId === groupId)) || s.groups.some(g => g.id !== groupId && g.rules.some(r => r.source === groupId))
  need(!s.groups.find(g => g.id === groupId)?.isDefault, 'CannotDelete: the default security group is deleted together with its VPC.')
  need(!used, 'DependencyViolation: another resource still uses this security group.')
  return log({ ...s, groups: s.groups.filter(g => g.id !== groupId) }, 'DeleteSecurityGroup ' + groupId, now)
}
/** True when the group lets traffic in on this port from an address range or from a member of another group. */
export function allows(s: State, groupId: string | string[], port: number, from: { cidr?: string; groupId?: string | string[]; v6?: boolean }): boolean {
  return s.groups.some(g => [groupId].flat().includes(g.id) && g.rules.some(r => matchesRule(r, port, from)))
}
function matchesRule(r: Rule, port: number, end: { cidr?: string; groupId?: string | string[]; v6?: boolean }) {
  if (r.port !== port && r.port !== ANY_PORT) return false
  if (end.v6) return r.source === ANY_V6
  const inner = end.cidr ? parseCidr(end.cidr) : null, outer = parseCidr(r.source)
  return outer ? !!inner && outer.start <= inner.start && outer.end >= inner.end : [end.groupId ?? []].flat().includes(r.source)
}
/** Port 0 in an outbound rule means every port. */
export const ANY_PORT = 0
/** Everything on the internet over IPv6. */
export const ANY_V6 = '::/0'
export const groupsOf = (i: Instance) => [i.groupId, ...(i.moreGroups ?? [])]
/** True when an outbound rule lets traffic leave. A new group allows everything out. */
export const allowsOut = (s: State, i: Instance, port: number, to: { cidr?: string; groupId?: string[] }) => s.groups.some(g => groupsOf(i).includes(g.id) && (!g.egress || g.egress.some(r => matchesRule(r, port, to))))
/** Replaces the default outbound rule with a list. Null puts the default rule back. */
export function setEgress(s: State, groupId: string, egress: Rule[] | null, now = Date.now()): State {
  for (const r of egress ?? []) { wholeNumber(r.port, 0, 65535, 'The port'); need(parseCidr(r.source) || s.groups.some(g => g.id === r.source), 'The destination must be an aligned IPv4 range or a security group.') }
  return log({ ...s, groups: s.groups.map(g => (g.id === groupId ? { ...g, egress: egress ?? undefined } : g)) }, 'ModifySecurityGroupEgress ' + groupId, now)
}
export function createKeyPair(s: State, name: string, now = Date.now()): State {
  uniqueName(name, s.keyPairs, /^[\w.-]{1,64}$/)
  return log({ ...s, keyPairs: [...s.keyPairs, { id: newId('key'), name }] }, 'CreateKeyPair ' + name, now)
}

export interface LaunchInput { name: string; type: string; ami: string; subnetId: string; allowSsh: boolean; allowHttp: boolean; count: number; groupId?: string; web?: boolean; key?: string; asg?: string; /** Overrides the subnet's setting. */ autoPublic?: boolean; userData?: string; role?: string; hibernation?: boolean; root?: { size?: number; type?: 'gp3' | 'gp2' | 'io2'; encrypted?: boolean; keep?: boolean }; protect?: boolean }

/** Launches instances. With no subnetId it also creates a default VPC, which is public like the one in AWS. */
export function launch(state: State, input: LaunchInput, now = Date.now()): State {
  let s = state
  if (!input.name.trim()) throw new Error('Enter a name.')
  if (!Number.isInteger(input.count) || input.count < 1 || input.count > 10) throw new Error('Launch between 1 and 10 instances.')
  let subnetId = input.subnetId
  if (!subnetId) {
    let vpc = s.vpcs.find(v => v.name === 'default')
    if (!vpc) { s = createVpc(s, 'default', '172.31.0.0/16', now); vpc = s.vpcs[s.vpcs.length - 1]
      const vpcId = vpc.id, igw = { id: newId('igw'), name: 'default-igw', vpcId }
      s = { ...s, igws: [...s.igws, igw], routeTables: s.routeTables.map(t => (t.vpcId === vpcId ? { ...t, routes: [{ dest: '0.0.0.0/0', target: igw.id }] } : t)) }
    }
    let subnet = s.subnets.find(n => n.vpcId === vpc.id)
    if (!subnet) { s = createSubnet(s, vpc.id, 'default-a', '172.31.0.0/20', AZS[0], now); subnet = { ...s.subnets[s.subnets.length - 1], autoPublic: true }; s = { ...s, subnets: [...s.subnets.slice(0, -1), subnet] } }
    subnetId = subnet.id
  }
  const subnet = s.subnets.find(n => n.id === subnetId)
  if (!subnet) throw new Error('Choose a subnet.')
  const range = parseCidr(subnet.cidr)!
  const used = new Set([...s.instances.filter(i => i.subnetId === subnetId && i.state !== 'terminated').map(i => i.privateIp), ...s.enis.map(e => e.ip)])
  need(INSTANCE_TYPES[input.type], 'Choose an instance type.')
  const free: string[] = []
  for (let n = range.start + 4; n < range.end && free.length < input.count; n++) if (!used.has(ipText(n))) free.push(ipText(n))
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
  const groups = input.groupId ? s.groups : withGroup(s.groups, { id: groupId, vpcId: subnet.vpcId, name: 'launch-wizard-' + wizard, rules })
  const made: Instance[] = free.map((privateIp, n) => ({
    id: newId('i'), name: input.name.trim() + (input.count > 1 ? '-' + (n + 1) : ''), type: input.type, ami: input.ami,
    subnetId, groupId, state: 'pending', privateIp, since: now, protect: !!input.protect,
    web: input.web || custom?.web, key: input.key, asg: input.asg, autoPublic: input.autoPublic ?? !!subnet.autoPublic,
    userData: input.userData || undefined, role: input.role || undefined, hibernation: input.hibernation || undefined, guest: custom?.disk && { ...custom.disk, bootedAt: 0, imaged: true },
  }))
  const smallest = source?.size ?? (input.ami.startsWith('Windows') ? 30 : 8), size = input.root?.size || smallest
  wholeNumber(size, smallest, 16384, 'Root volume size in GiB')
  const roots: Volume[] = made.map(i => ({
    id: newId('vol'), name: i.name + '-root', az: subnet.az, type: input.root?.type ?? 'gp3', size, iops: input.root?.type === 'gp2' ? Math.max(100, size * 3) : 3000, encrypted: !!source?.encrypted || !!input.root?.encrypted, multiAttach: false,
    state: 'in-use', since: now, snapshotId: source?.id, attachments: [{ instanceId: i.id, device: '/dev/xvda', deleteOnTermination: !input.root?.keep }],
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
  const next: Instance = { ...target, state: NEXT[action], since: now, impaired: action === 'start' || action === 'terminate' ? undefined : target.impaired, publicIp: action === 'reboot' || (action === 'stop' && s.eips.some(e => e.usedBy === id)) ? target.publicIp : undefined }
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
    const elastic = s.eips.find(e => e.usedBy === i.id)?.address
    const publicIp = state === 'terminated' ? undefined : elastic ?? (state !== 'running' ? undefined : i.publicIp ?? (i.autoPublic === false ? undefined : '198.51.100.' + (1 + (parseInt(i.id.slice(-4), 16) % 250))))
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
  const eips = s.eips.map(e => (gone.has(e.usedBy) ? { ...e, usedBy: '' } : e))
  const enis = s.enis.some(e => gone.has(e.instanceId)) ? s.enis.map(e => (gone.has(e.instanceId) ? { ...e, instanceId: '' } : e)) : s.enis
  return { ...s, instances, volumes, targetGroups, fileSystems, eips, enis }
}
