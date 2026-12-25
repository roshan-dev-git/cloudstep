// Pure simulator logic: no React and no browser APIs, so it can be tested directly.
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
}
export interface S3Object { key: string; body: string; modified: number }
export interface Bucket { name: string; created: number; objects: S3Object[] }
export interface Statement { effect: 'Allow' | 'Deny'; action: string }
export interface Policy { name: string; statements: Statement[]; managed: boolean }
export interface IamUser { name: string; created: number; groups: string[]; policies: string[]; console: boolean; mfa: boolean }
export interface IamGroup { name: string; policies: string[] }
export interface Role { name: string; service: string; policies: string[] }
export interface State { vpcs: Vpc[]; subnets: Subnet[]; groups: SecurityGroup[]; instances: Instance[]; buckets: Bucket[]; events: string[]; users: IamUser[]; userGroups: IamGroup[]; roles: Role[]; customPolicies: Policy[] }

export const AZS = ['ap-south-1a', 'ap-south-1b', 'ap-south-1c']
export const TYPES = ['t3.micro', 't3.small', 'm6i.large', 'c6i.large']
export const AMIS = ['Amazon Linux 2023', 'Ubuntu Server 24.04', 'Windows Server 2022']
export const DURATION: Partial<Record<InstanceState, number>> = { pending: 8000, stopping: 8000, rebooting: 6000, 'shutting-down': 8000 }
export const CHECKS_MS = 12000
export const KEEP_TERMINATED_MS = 300000
export const empty = (): State => ({ vpcs: [], subnets: [], groups: [], instances: [], buckets: [], events: [], users: [], userGroups: [], roles: [], customPolicies: [] })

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

const log = (s: State, text: string, now: number): State => ({ ...s, events: [new Date(now).toLocaleString() + ' · ' + text, ...s.events].slice(0, 100) })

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

export interface LaunchInput { name: string; type: string; ami: string; subnetId: string; allowSsh: boolean; allowHttp: boolean; count: number }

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
  const groupId = newId('sg')
  const group = { id: groupId, vpcId: subnet.vpcId, name: 'launch-wizard-' + (s.groups.length + 1), rules }
  const made: Instance[] = free.map((privateIp, n) => ({
    id: newId('i'), name: input.name.trim() + (input.count > 1 ? '-' + (n + 1) : ''), type: input.type, ami: input.ami,
    subnetId, groupId, state: 'pending', privateIp, since: now, protect: false,
  }))
  return log({ ...s, groups: [...s.groups, group], instances: [...s.instances, ...made] }, 'RunInstances ' + made.map(i => i.id).join(', '), now)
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

/** Advances timed transitions. Returns the same object when nothing changed. */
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
  return changed ? { ...s, instances } : s
}

export function createBucket(s: State, name: string, now = Date.now()): State {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) throw new Error('Use 3 to 63 lowercase letters, digits or hyphens.')
  if (s.buckets.some(b => b.name === name)) throw new Error('A bucket with this name already exists.')
  return log({ ...s, buckets: [...s.buckets, { name, created: now, objects: [] }] }, 'CreateBucket ' + name, now)
}
export function putObject(s: State, bucket: string, key: string, body: string, now = Date.now()): State {
  if (!key.trim()) throw new Error('Enter an object key.')
  if (body.length > 100000) throw new Error('Keep objects under 100 KB.')
  return log({ ...s, buckets: s.buckets.map(b => (b.name === bucket ? { ...b, objects: [...b.objects.filter(o => o.key !== key), { key, body, modified: now }] } : b)) }, 'PutObject ' + bucket + '/' + key, now)
}
export function deleteObject(s: State, bucket: string, key: string, now = Date.now()): State {
  return log({ ...s, buckets: s.buckets.map(b => (b.name === bucket ? { ...b, objects: b.objects.filter(o => o.key !== key) } : b)) }, 'DeleteObject ' + bucket + '/' + key, now)
}
export function deleteBucket(s: State, name: string, now = Date.now()): State {
  if (s.buckets.find(b => b.name === name)?.objects.length) throw new Error('Empty the bucket first.')
  return log({ ...s, buckets: s.buckets.filter(b => b.name !== name) }, 'DeleteBucket ' + name, now)
}

// ---- IAM ----
const managed = (name: string, ...actions: string[]): Policy => ({ name, managed: true, statements: actions.map(action => ({ effect: 'Allow', action })) })
export const MANAGED: Policy[] = [
  managed('AdministratorAccess', '*'), managed('AmazonEC2FullAccess', 'ec2:*'), managed('AmazonEC2ReadOnlyAccess', 'ec2:Describe*'),
  managed('AmazonS3FullAccess', 's3:*'), managed('AmazonS3ReadOnlyAccess', 's3:Get*', 's3:List*'), managed('IAMFullAccess', 'iam:*'),
]
export const policies = (s: State) => [...MANAGED, ...s.customPolicies]
const IAM_NAME = /^[\w+=,.@-]{1,64}$/
function checkName(name: string, existing: { name: string }[]) {
  if (!IAM_NAME.test(name)) throw new Error('Use up to 64 letters, digits or + = , . @ _ - and no spaces.')
  if (existing.some(x => x.name.toLowerCase() === name.toLowerCase())) throw new Error(name + ' already exists.')
}
export function createUser(s: State, name: string, console: boolean, now = Date.now()): State {
  checkName(name, s.users)
  return log({ ...s, users: [...s.users, { name, created: now, groups: [], policies: [], console, mfa: false }] }, 'CreateUser ' + name, now)
}
export function deleteUser(s: State, name: string, now = Date.now()): State {
  return log({ ...s, users: s.users.filter(u => u.name !== name) }, 'DeleteUser ' + name, now)
}
export function updateUser(s: State, name: string, change: Partial<Pick<IamUser, 'groups' | 'policies' | 'mfa' | 'console'>>, now = Date.now()): State {
  return log({ ...s, users: s.users.map(u => (u.name === name ? { ...u, ...change } : u)) }, 'UpdateUser ' + name, now)
}
export function createGroup(s: State, name: string, attached: string[], now = Date.now()): State {
  checkName(name, s.userGroups)
  return log({ ...s, userGroups: [...s.userGroups, { name, policies: attached }] }, 'CreateGroup ' + name, now)
}
export function deleteGroup(s: State, name: string, now = Date.now()): State {
  return log({ ...s, userGroups: s.userGroups.filter(g => g.name !== name), users: s.users.map(u => ({ ...u, groups: u.groups.filter(g => g !== name) })) }, 'DeleteGroup ' + name, now)
}
export function createRole(s: State, name: string, service: string, attached: string[], now = Date.now()): State {
  checkName(name, s.roles)
  return log({ ...s, roles: [...s.roles, { name, service, policies: attached }] }, 'CreateRole ' + name, now)
}
export function deleteRole(s: State, name: string, now = Date.now()): State {
  return log({ ...s, roles: s.roles.filter(r => r.name !== name) }, 'DeleteRole ' + name, now)
}
export function createPolicy(s: State, name: string, effect: Statement['effect'], action: string, now = Date.now()): State {
  checkName(name, policies(s))
  if (!/^(\*|[a-z0-9-]+:[A-Za-z*]+)$/.test(action)) throw new Error('Write an action such as s3:DeleteObject, s3:* or *.')
  return log({ ...s, customPolicies: [...s.customPolicies, { name, managed: false, statements: [{ effect, action }] }] }, 'CreatePolicy ' + name, now)
}
/** AWS evaluation order for identity policies: explicit Deny wins, then Allow, otherwise implicit deny. */
export function evaluate(s: State, userName: string, action: string): { allowed: boolean; reason: string } {
  const user = s.users.find(u => u.name === userName)
  if (!user) throw new Error('Choose a user.')
  const names = [...user.policies, ...s.userGroups.filter(g => user.groups.includes(g.name)).flatMap(g => g.policies)]
  const matches = (pattern: string) => new RegExp('^' + pattern.replace(/\*/g, '.*') + '$', 'i').test(action)
  const hits = policies(s).filter(p => names.includes(p.name)).flatMap(p => p.statements.filter(t => matches(t.action)).map(t => ({ policy: p.name, effect: t.effect })))
  const deny = hits.find(h => h.effect === 'Deny'), allow = hits.find(h => h.effect === 'Allow')
  if (deny) return { allowed: false, reason: 'Explicit deny in ' + deny.policy }
  return allow ? { allowed: true, reason: 'Allowed by ' + allow.policy } : { allowed: false, reason: 'Implicit deny: no policy allows it' }
}
