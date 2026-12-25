import { act, allows, groupsOf, hash, log, must, need, newId, parseCidr, uniqueName, wholeNumber, type Instance, type State } from '../model'
import { launchInstances } from './compute'
import { aclBlock, isPublic, offices, tracePath } from './network'

export interface Target { instanceId: string; since: number; /** When draining started. */ draining?: number }
export interface TargetGroup { id: string; name: string; vpcId: string; protocol: 'HTTP' | 'TCP' | 'UDP'; port: number; path: string; sticky: boolean; delay: number; targets: Target[]; /** Missing means instances. For the others, instanceId holds an IP address, a function ID or a load balancer ID. */ kind?: 'ip' | 'lambda' | 'alb' }
/** An empty path or host matches anything. */
export interface ListenerRule { id: string; path: string; host: string; groupId: string }
export interface Listener { port: number; protocol: 'HTTP' | 'HTTPS' | 'TCP' | 'UDP' | 'TLS'; /** One or more domains, separated by commas. SNI picks the right one. */ certificate?: string; /** Cognito user pool that signs users in first. */ auth?: string; /** Target group ID, or 'redirect' to send clients to HTTPS. */ action: string; rules: ListenerRule[] }
export interface LoadBalancer { id: string; name: string; type: 'application' | 'network'; scheme: 'internet-facing' | 'internal'; vpcId: string; subnetIds: string[]; groupId: string; crossZone: boolean; dns: string; state: 'provisioning' | 'active'; since: number; listeners: Listener[] }
export interface LaunchTemplate { id: string; name: string; ami: string; type: string; groupId: string; web: boolean; userData?: string; key?: string; role?: string }
export interface AutoScalingGroup {
  id: string; name: string; templateId: string; subnetIds: string[]; targetGroupId: string; min: number; max: number; desired: number
  health: 'EC2' | 'ELB'; /** Target average CPU, or 0 when there is no scaling policy. */ target: number
  /** Simulated demand. Each instance is at 100% CPU when it serves 100 requests per second. */ load: number
  cooldownUntil: number; activity: string[]; deleting?: boolean; policies?: ScalingPolicy[]
  /** Load over time, for predictive scaling. */ history?: { at: number; load: number }[]
  /** Instance refresh: replaces everything launched before this time, one by one. */ refresh?: number
}
export interface ScalingPolicy {
  id: string; name: string; type: 'step' | 'scheduled' | 'predictive'
  /** Step scaling: add or remove instances by average CPU. */ steps?: { above?: number; below?: number; change: number }[]
  /** Scheduled action. */ at?: number; daily?: boolean; min?: number; max?: number; desired?: number
  /** Predictive scaling: CPU to plan for. */ target?: number
}
/** One practice day for predictive scaling. */
export const DAY_MS = 120000, AHEAD_MS = 20000
export const PROVISION_MS = 8000, HEALTH_MS = 6000, GRACE_MS = 25000, COOLDOWN_MS = 20000
export const PATHS = ['/', '/health', '/index.html']

// ---- Target groups ----
export function createTargetGroup(s: State, input: Pick<TargetGroup, 'name' | 'vpcId' | 'protocol' | 'port' | 'path' | 'kind'>, now = Date.now()): State {
  uniqueName(input.name, s.targetGroups)
  must(s.vpcs, v => v.id === input.vpcId, 'Choose a VPC.')
  wholeNumber(input.port, 1, 65535, 'The port')
  need(input.kind !== 'lambda' || input.protocol === 'HTTP', 'Lambda targets work only behind an Application Load Balancer, so choose HTTP.')
  need(input.kind !== 'alb' || input.protocol === 'TCP', 'A load balancer as a target works only behind a Network Load Balancer, so choose TCP.')
  need(input.protocol !== 'HTTP' || input.path.startsWith('/'), 'The health check path must start with /.')
  const group: TargetGroup = { ...input, id: newId('tg'), sticky: false, delay: 10, targets: [] }
  return log({ ...s, targetGroups: [...s.targetGroups, group] }, 'CreateTargetGroup ' + group.name, now)
}
const inGroup = (s: State, id: string, next: (g: TargetGroup) => TargetGroup): State => ({ ...s, targetGroups: s.targetGroups.map(g => (g.id === id ? next(g) : g)) })
export function updateTargetGroup(s: State, id: string, change: Partial<Pick<TargetGroup, 'path' | 'sticky' | 'delay'>>, now = Date.now()): State {
  if (change.path !== undefined) need(change.path.startsWith('/'), 'The health check path must start with /.')
  if (change.delay !== undefined) wholeNumber(change.delay, 0, 3600, 'Deregistration delay')
  return log(inGroup(s, id, g => ({ ...g, ...change })), 'ModifyTargetGroup ' + id, now)
}
export function registerTarget(s: State, id: string, instanceId: string, now = Date.now()): State {
  const g = must(s.targetGroups, x => x.id === id, 'Target group not found.')
  if (g.kind) {
    need(!g.targets.some(t => t.instanceId === instanceId && !t.draining), 'Already registered.')
    if (g.kind === 'ip') need(parseCidr(instanceId + '/32') && /^(10|172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(instanceId), 'Enter a private IPv4 address. Public addresses cannot be targets.')
    if (g.kind === 'lambda') { must(s.items, x => x.id === instanceId && x.kind === 'function', 'Choose a Lambda function.'); need(!g.targets.length, 'A Lambda target group holds one function.') }
    if (g.kind === 'alb') { const lb = must(s.loadBalancers, x => x.id === instanceId, 'Choose a load balancer.'); need(lb.type === 'application' && lb.vpcId === g.vpcId, 'Choose an Application Load Balancer in the same VPC.') }
    return log(inGroup(s, id, x => ({ ...x, targets: [...x.targets.filter(t => t.instanceId !== instanceId), { instanceId, since: now }] })), `RegisterTargets ${g.name} ${instanceId}`, now)
  }
  const i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
  need(i.state !== 'terminated' && i.state !== 'shutting-down', 'This instance is terminated.')
  need(s.subnets.find(n => n.id === i.subnetId)?.vpcId === g.vpcId, 'InvalidTarget: the instance is in another VPC.')
  need(!g.targets.some(t => t.instanceId === instanceId && !t.draining), 'Already registered.')
  return log(inGroup(s, id, x => ({ ...x, targets: [...x.targets.filter(t => t.instanceId !== instanceId), { instanceId, since: now }] })), `RegisterTargets ${g.name} ${instanceId}`, now)
}
export function deregisterTarget(s: State, id: string, instanceId: string, now = Date.now()): State {
  return log(inGroup(s, id, g => ({ ...g, targets: g.targets.map(t => (t.instanceId === instanceId && !t.draining ? { ...t, draining: now } : t)) })), `DeregisterTargets ${instanceId}`, now)
}
export function deleteTargetGroup(s: State, id: string, now = Date.now()): State {
  need(!balancersOf(s, id).length, 'ResourceInUse: a listener or rule forwards to this target group.')
  need(!s.asgs.some(a => a.targetGroupId === id), 'ResourceInUse: an Auto Scaling group uses this target group.')
  return log({ ...s, targetGroups: s.targetGroups.filter(g => g.id !== id) }, 'DeleteTargetGroup ' + id, now)
}
export const balancersOf = (s: State, groupId: string) => s.loadBalancers.filter(l => l.listeners.some(x => x.action === groupId || x.rules.some(r => r.groupId === groupId)))

export interface Health { state: 'healthy' | 'unhealthy' | 'initial' | 'unused' | 'draining'; reason: string }
export function targetHealth(s: State, g: TargetGroup, t: Target, now = Date.now()): Health {
  const i = machineOf(s, g, t), lb = balancersOf(s, g.id)[0]
  if (t.draining) return { state: 'draining', reason: 'Finishing open requests' }
  if (!lb) return { state: 'unused', reason: 'No load balancer uses this target group' }
  if (g.kind && !(g.kind === 'ip' && i)) { const bad = otherTarget(s, g, t); return now - t.since < HEALTH_MS || lb.state === 'provisioning' ? { state: 'initial', reason: 'Health checks in progress' } : bad ? { state: 'unhealthy', reason: bad } : { state: 'healthy', reason: '' } }
  if (!i || (i.state !== 'running' && i.state !== 'pending' && i.state !== 'rebooting')) return { state: 'unused', reason: 'The instance is not running' }
  if (lb.state === 'provisioning' || i.state === 'pending' || now - Math.max(t.since, i.since) < HEALTH_MS) return { state: 'initial', reason: 'Health checks in progress' }
  const failure = connect(s, g, lb, i)
  return failure ? { state: 'unhealthy', reason: failure.reason } : { state: 'healthy', reason: '' }
}
/** The instance behind a target. An IP target can also be an instance address. */
export const machineOf = (s: State, g: TargetGroup, t: Target) => s.instances.find(x => (g.kind === 'ip' ? x.privateIp === t.instanceId && x.state !== 'terminated' && s.subnets.find(n => n.id === x.subnetId)?.vpcId === g.vpcId : x.id === t.instanceId))
/** Problem with a target that is not an instance, or ''. */
function otherTarget(s: State, g: TargetGroup, t: Target): string {
  if (g.kind === 'lambda') return s.items.some(x => x.id === t.instanceId) ? '' : 'The function was deleted'
  if (g.kind === 'alb') { const lb = s.loadBalancers.find(x => x.id === t.instanceId); return !lb ? 'The load balancer was deleted' : lb.listeners.some(l => l.port === g.port) ? '' : `The load balancer has no listener on port ${g.port}` }
  const at = parseCidr(t.instanceId + '/32')!.start, office = offices(s).find(r => { const c = parseCidr(r)!; return c.start <= at && c.end >= at })
  if (!office) return 'No server has this address'
  const probe = s.instances.find(x => x.state === 'running' && s.subnets.find(n => n.id === x.subnetId)?.vpcId === g.vpcId)
  return !probe || tracePath(s, probe.id, 'office:' + office, g.port).ok ? '' : 'Request timed out. The VPC has no working route to the office network'
}
function connect(s: State, g: TargetGroup, lb: LoadBalancer, i: Instance): { code: number; reason: string } | null {
  const fromBalancer = allows(s, groupsOf(i), g.port, { groupId: lb.groupId || undefined }) || lb.subnetIds.every(id => allows(s, groupsOf(i), g.port, { cidr: s.subnets.find(n => n.id === id)?.cidr }))
  if (!fromBalancer) return { code: 504, reason: `Request timed out. The instance’s security group does not allow port ${g.port} from the load balancer` }
  const block = lb.subnetIds.map(id => aclBlock(s, id, i.subnetId, g.port)).find(Boolean)
  if (block) return { code: 504, reason: 'Request timed out. ' + block }
  if (i.impaired) return { code: 504, reason: 'Request timed out. The instance fails its status checks' }
  if (g.protocol === 'UDP') return i.state === 'running' ? null : { code: 504, reason: 'The instance is not running' }
  if (i.state !== 'running' || !i.web || g.port !== 80) return { code: 502, reason: `Connection refused. Nothing listens on port ${g.port}` }
  if (g.protocol === 'HTTP' && !PATHS.includes(g.path)) return { code: 200, reason: `Health check to ${g.path} returned 404` }
  return null
}
export const setWebServer = (s: State, id: string, web: boolean, now = Date.now()): State => log({ ...s, instances: s.instances.map(i => (i.id === id ? { ...i, web, guest: i.guest && web && !i.guest.packages.includes('httpd') ? { ...i.guest, packages: [...i.guest.packages, 'httpd'] } : i.guest } : i)) }, (web ? 'Start' : 'Stop') + ' web server on ' + id, now)

// ---- Load balancers ----
export interface BalancerInput { name: string; type: LoadBalancer['type']; scheme: LoadBalancer['scheme']; subnetIds: string[]; groupId: string; targetGroupId: string }
export function createLoadBalancer(s: State, input: BalancerInput, now = Date.now()): State {
  uniqueName(input.name, s.loadBalancers)
  const subnets = input.subnetIds.map(id => must(s.subnets, n => n.id === id, 'Subnet not found.')), alb = input.type === 'application'
  need(subnets.length, 'Choose at least one subnet.')
  need(new Set(subnets.map(n => n.vpcId)).size === 1, 'All subnets must be in the same VPC.')
  need(new Set(subnets.map(n => n.az)).size === subnets.length, 'Choose one subnet per Availability Zone.')
  need(!alb || subnets.length >= 2, 'An Application Load Balancer needs subnets in at least two Availability Zones.')
  const vpcId = subnets[0].vpcId
  need(input.scheme === 'internal' || s.igws.some(g => g.vpcId === vpcId), 'InvalidSubnet: the VPC has no internet gateway. Attach one, or create an internal load balancer.')
  if (alb) need(s.groups.some(g => g.id === input.groupId && g.vpcId === vpcId), 'Choose a security group in the same VPC.')
  const lb: LoadBalancer = {
    id: newId('lb'), name: input.name, type: input.type, scheme: input.scheme, vpcId, subnetIds: input.subnetIds, groupId: alb ? input.groupId : '', crossZone: alb,
    dns: `${input.scheme === 'internal' ? 'internal-' : ''}${input.name.toLowerCase()}-${hash(input.name + now) % 1000000000}.ap-south-1.elb.amazonaws.com`, state: 'provisioning', since: now, listeners: [],
  }
  return addListener(log({ ...s, loadBalancers: [...s.loadBalancers, lb] }, 'CreateLoadBalancer ' + lb.name, now), lb.id, { port: 80, protocol: alb ? 'HTTP' : s.targetGroups.find(g => g.id === input.targetGroupId)?.protocol === 'UDP' ? 'UDP' : 'TCP', action: input.targetGroupId }, now)
}
const inBalancer = (s: State, id: string, next: (l: LoadBalancer) => LoadBalancer): State => ({ ...s, loadBalancers: s.loadBalancers.map(l => (l.id === id ? next(l) : l)) })
function checkGroup(s: State, lb: LoadBalancer, groupId: string) {
  const g = must(s.targetGroups, x => x.id === groupId, 'Choose a target group.')
  need(g.vpcId === lb.vpcId, 'The target group must be in the same VPC.')
  need((g.protocol === 'HTTP') === (lb.type === 'application'), lb.type === 'application' ? 'An Application Load Balancer needs an HTTP target group.' : 'A Network Load Balancer needs a TCP or UDP target group.')
}
export const certificates = (l: { certificate?: string }) => (l.certificate ?? '').split(',').map(x => x.trim()).filter(Boolean)
export function addListener(s: State, id: string, input: Omit<Listener, 'rules'>, now = Date.now()): State {
  const lb = must(s.loadBalancers, l => l.id === id, 'Load balancer not found.')
  wholeNumber(input.port, 1, 65535, 'The port')
  need(!lb.listeners.some(l => l.port === input.port), 'DuplicateListener: this port already has a listener.')
  const layer4 = ['TCP', 'UDP', 'TLS'].includes(input.protocol)
  need(lb.type === 'network' ? layer4 : !layer4, lb.type === 'network' ? 'A Network Load Balancer listens on TCP, UDP or TLS.' : 'An Application Load Balancer listens on HTTP or HTTPS.')
  if (input.protocol === 'HTTPS' || input.protocol === 'TLS') need(certificates(input).length && certificates(input).every(x => /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(x)), `An ${input.protocol} listener needs a certificate, for example www.example.com. Separate several with commas.`)
  if (input.auth) need(input.protocol === 'HTTPS', 'A listener can sign users in only over HTTPS.')
  if (input.action === 'redirect') need(input.protocol === 'HTTP', 'Only an HTTP listener can redirect to HTTPS.')
  else { checkGroup(s, lb, input.action); if (lb.type === 'network') need((s.targetGroups.find(g => g.id === input.action)!.protocol === 'UDP') === (input.protocol === 'UDP'), 'A UDP listener forwards to a UDP target group, and TCP or TLS to a TCP one.') }
  return log(inBalancer(s, id, l => ({ ...l, listeners: [...l.listeners, { ...input, rules: [] }] })), `CreateListener ${lb.name}:${input.port}`, now)
}
export function removeListener(s: State, id: string, port: number, now = Date.now()): State {
  return log(inBalancer(s, id, l => ({ ...l, listeners: l.listeners.filter(x => x.port !== port) })), `DeleteListener ${id}:${port}`, now)
}
export function addListenerRule(s: State, id: string, port: number, rule: Omit<ListenerRule, 'id'>, now = Date.now()): State {
  const lb = must(s.loadBalancers, l => l.id === id, 'Load balancer not found.')
  need(lb.type === 'application', 'Only an Application Load Balancer can route on paths and host names.')
  need(rule.path || rule.host, 'Enter a path or a host name.')
  need(!rule.path || rule.path.startsWith('/'), 'A path pattern starts with /, for example /api/*.')
  checkGroup(s, lb, rule.groupId)
  return log(inBalancer(s, id, l => ({ ...l, listeners: l.listeners.map(x => (x.port === port ? { ...x, rules: [...x.rules, { ...rule, id: newId('rule') }] } : x)) })), `CreateRule ${lb.name}:${port}`, now)
}
export function removeListenerRule(s: State, id: string, port: number, ruleId: string, now = Date.now()): State {
  return log(inBalancer(s, id, l => ({ ...l, listeners: l.listeners.map(x => (x.port === port ? { ...x, rules: x.rules.filter(r => r.id !== ruleId) } : x)) })), 'DeleteRule ' + ruleId, now)
}
export const setCrossZone = (s: State, id: string, crossZone: boolean, now = Date.now()): State => log(inBalancer(s, id, l => ({ ...l, crossZone })), 'ModifyLoadBalancerAttributes ' + id, now)
export function deleteLoadBalancer(s: State, id: string, now = Date.now()): State {
  need(!s.records.some(r => r.alias === id), 'A Route 53 alias record points to this load balancer.')
  return log({ ...s, loadBalancers: s.loadBalancers.filter(l => l.id !== id) }, 'DeleteLoadBalancer ' + id, now)
}

const glob = (pattern: string, text: string) => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$').test(text)
export interface Reply { status: string; ok: boolean; detail: string; group?: string; hits: Record<string, number> }
/** Sends test requests from the internet and shows which instances answered. */
export function sendRequests(s: State, id: string, req: { port: number; host: string; path: string; count: number; client: string; token?: string }, now = Date.now()): Reply {
  const lb = must(s.loadBalancers, l => l.id === id, 'Load balancer not found.')
  wholeNumber(req.count, 1, 1000, 'Requests')
  need(req.path.startsWith('/'), 'The path must start with /.')
  const fail = (status: string, detail: string, group?: string): Reply => ({ status, ok: false, detail, group, hits: {} })
  if (lb.state !== 'active') return fail('No answer', 'The load balancer is still provisioning.')
  if (lb.scheme === 'internal') return fail('Timed out', 'An internal load balancer cannot be reached from the internet.')
  const hidden = lb.subnetIds.find(x => !isPublic(s, x))
  if (hidden) return fail('Timed out', `Subnet ${s.subnets.find(n => n.id === hidden)?.name} has no working route to an internet gateway. Visitors sent to the load balancer node there get no answer. Use public subnets.`)
  if (lb.groupId && !allows(s, lb.groupId, req.port, { cidr: '0.0.0.0/0' })) return fail('Timed out', `The load balancer’s security group does not allow port ${req.port} from the internet.`)
  const listener = lb.listeners.find(l => l.port === req.port)
  if (!listener) return fail('Connection refused', `No listener on port ${req.port}.`)
  const shown = listener.protocol === 'HTTPS' ? certificates(listener).find(x => glob(x, req.host)) : ''
  if (shown === undefined) return fail('TLS error', `The certificate is for ${listener.certificate}, not ${req.host || 'an empty host name'}.`)
  if (listener.auth && !s.items.find(i => i.id === listener.auth)?.d.tokens.some((t: any) => t.token === req.token && t.until > now)) return { ...fail('302', 'Redirect to the Cognito sign-in page. Sign in to the user pool and send its token.'), ok: true }
  if (listener.action === 'redirect' && !listener.rules.length) return { ...fail('301', `Redirect to https://${req.host || lb.dns}${req.path}`), ok: true }
  const rule = listener.rules.find(r => (!r.path || glob(r.path, req.path)) && (!r.host || glob(r.host, req.host)))
  if (!rule && listener.action === 'redirect') return { ...fail('301', `Redirect to https://${req.host || lb.dns}${req.path}`), ok: true }
  const g = must(s.targetGroups, x => x.id === (rule?.groupId ?? listener.action), 'Target group not found.')
  const usable = g.targets.filter(t => ['healthy', 'unhealthy'].includes(targetHealth(s, g, t, now).state))
  if (!usable.length) return fail(lb.type === 'network' ? 'Timed out' : '503', 'The target group has no targets ready to take traffic.', g.name)
  const healthy = usable.filter(t => targetHealth(s, g, t, now).state === 'healthy')
  const azOf = (t: Target) => s.subnets.find(n => n.id === machineOf(s, g, t)?.subnetId)?.az ?? ''
  const zones = lb.subnetIds.map(x => s.subnets.find(n => n.id === x)?.az ?? '')
  // With no healthy target the load balancer fails open and tries them all.
  let pool = (healthy.length ? healthy : usable).filter(t => !azOf(t) || zones.includes(azOf(t)))
  if (!pool.length) return fail(lb.type === 'network' ? 'Timed out' : '503', 'The targets are in Availability Zones that the load balancer does not cover.', g.name)
  if (g.sticky) pool = [pool[hash(req.client) % pool.length]]
  const hits: Record<string, number> = {}
  const spread = (targets: Target[], n: number) => targets.forEach((t, k) => { hits[t.instanceId] = (hits[t.instanceId] ?? 0) + Math.floor(n / targets.length) + (k < n % targets.length ? 1 : 0) })
  if (lb.crossZone || g.sticky) spread(pool, req.count)
  else {
    // Each zone's node gets an equal share and only uses its own zone.
    const nodes = zones.map(z => pool.filter(t => !azOf(t) || azOf(t) === z)).filter(x => x.length)
    nodes.forEach((x, k) => spread(x, Math.floor(req.count / nodes.length) + (k < req.count % nodes.length ? 1 : 0)))
  }
  if (!healthy.length) {
    const box = machineOf(s, g, pool[0]), problem = box ? connect(s, g, lb, box)! : { code: 502, reason: otherTarget(s, g, pool[0]) }
    if (problem.code !== 200) return { ...fail(lb.type === 'network' ? 'Timed out' : String(problem.code), `No healthy targets, so the load balancer tried them all. ${problem.reason}.`, g.name) }
    return { status: '200', ok: true, detail: 'No target passes its health check, so the load balancer sends traffic to all of them. Fix the health check path.', group: g.name, hits }
  }
  return { status: lb.type === 'network' ? 'Connected' : '200', ok: true, detail: (rule ? `Matched rule ${rule.host}${rule.path}` : 'Default action') + (shown && certificates(listener).length > 1 ? `. SNI chose the certificate ${shown}` : ''), group: g.name, hits }
}

// ---- Auto Scaling ----
export function createTemplate(s: State, input: Omit<LaunchTemplate, 'id'>, now = Date.now()): State {
  uniqueName(input.name, s.templates)
  must(s.groups, g => g.id === input.groupId, 'Choose a security group.')
  return log({ ...s, templates: [...s.templates, { ...input, id: newId('lt') }] }, 'CreateLaunchTemplate ' + input.name, now)
}
export function deleteTemplate(s: State, id: string, now = Date.now()): State {
  need(!s.asgs.some(a => a.templateId === id), 'An Auto Scaling group uses this launch template.')
  return log({ ...s, templates: s.templates.filter(t => t.id !== id) }, 'DeleteLaunchTemplate ' + id, now)
}
function checkSizes(min: number, max: number, desired: number) {
  wholeNumber(max, 0, 20, 'Maximum')
  wholeNumber(min, 0, max, 'Minimum')
  wholeNumber(desired, min, max, 'Desired capacity')
}
export type AsgInput = Pick<AutoScalingGroup, 'name' | 'templateId' | 'subnetIds' | 'targetGroupId' | 'min' | 'max' | 'desired' | 'health' | 'target'>
export function createAsg(s: State, input: AsgInput, now = Date.now()): State {
  uniqueName(input.name, s.asgs)
  checkSizes(input.min, input.max, input.desired)
  wholeNumber(input.target, 0, 90, 'Target CPU')
  const template = must(s.templates, t => t.id === input.templateId, 'Choose a launch template.')
  const vpcId = s.groups.find(g => g.id === template.groupId)?.vpcId
  need(input.subnetIds.length && input.subnetIds.every(id => s.subnets.find(n => n.id === id)?.vpcId === vpcId), 'Choose subnets in the VPC of the template’s security group.')
  if (input.targetGroupId) need(s.targetGroups.find(g => g.id === input.targetGroupId)?.vpcId === vpcId, 'The target group must be in the same VPC.')
  need(input.health === 'EC2' || input.targetGroupId, 'ELB health checks need a target group.')
  return log({ ...s, asgs: [...s.asgs, { ...input, id: newId('asg'), load: 0, cooldownUntil: 0, activity: [] }] }, 'CreateAutoScalingGroup ' + input.name, now)
}
export function updateAsg(s: State, id: string, change: Partial<Pick<AutoScalingGroup, 'min' | 'max' | 'desired' | 'target' | 'load' | 'health'>>, now = Date.now()): State {
  const old = must(s.asgs, a => a.id === id, 'Auto Scaling group not found.'), a = { ...old, ...change }
  if (change.desired === undefined) a.desired = Math.min(a.max, Math.max(a.min, a.desired))
  checkSizes(a.min, a.max, a.desired)
  wholeNumber(a.target, 0, 90, 'Target CPU')
  wholeNumber(a.load, 0, 5000, 'Requests per second')
  need(a.health === 'EC2' || a.targetGroupId, 'ELB health checks need a target group.')
  if (change.load !== undefined) a.history = [...(a.history ?? []), { at: now, load: change.load }].slice(-60)
  return log({ ...s, asgs: s.asgs.map(x => (x.id === id ? a : x)) }, 'UpdateAutoScalingGroup ' + a.name, now)
}
export function putScalingPolicy(s: State, id: string, input: Omit<ScalingPolicy, 'id'>, now = Date.now()): State {
  const a = must(s.asgs, x => x.id === id, 'Auto Scaling group not found.')
  need(input.name.trim() && !a.policies?.some(p => p.name === input.name), 'Enter a policy name that is not in use.')
  if (input.type === 'step') need(input.steps?.length && input.steps.every(x => Number.isInteger(x.change) && x.change !== 0), 'Add at least one step with a change in capacity.')
  if (input.type === 'scheduled') { need(input.at && input.at >= now, 'Choose a time in the future.'); checkSizes(input.min!, input.max!, input.desired!) }
  if (input.type === 'predictive') wholeNumber(input.target ?? 0, 10, 90, 'Target CPU')
  return log({ ...s, asgs: s.asgs.map(x => (x.id === id ? { ...x, policies: [...(x.policies ?? []), { ...input, id: newId('pol') }] } : x)) }, (input.type === 'scheduled' ? 'PutScheduledUpdateGroupAction ' : 'PutScalingPolicy ') + input.name, now)
}
export const removeScalingPolicy = (s: State, id: string, policy: string, now = Date.now()): State => log({ ...s, asgs: s.asgs.map(x => (x.id === id ? { ...x, policies: x.policies?.filter(p => p.id !== policy) } : x)) }, 'DeletePolicy ' + policy, now)
export const startRefresh = (s: State, id: string, now = Date.now()): State => log({ ...s, asgs: s.asgs.map(x => (x.id === id ? { ...x, refresh: now } : x)) }, 'StartInstanceRefresh ' + id, now)
/** The load expected shortly, from the same time one practice day ago. */
export function forecast(a: AutoScalingGroup, now: number): number | undefined {
  const then = now + AHEAD_MS - DAY_MS, before = (a.history ?? []).filter(h => h.at <= then)
  return before.length ? before.at(-1)!.load : undefined
}
/** Terminates the group's instances, then removes the group. */
export const deleteAsg = (s: State, id: string, now = Date.now()): State => log({ ...s, asgs: s.asgs.map(a => (a.id === id ? { ...a, deleting: true, min: 0, desired: 0 } : a)) }, 'DeleteAutoScalingGroup ' + id, now)
export const members = (s: State, a: AutoScalingGroup) => s.instances.filter(i => i.asg === a.id && i.state !== 'terminated' && i.state !== 'shutting-down')
export function averageCpu(s: State, a: AutoScalingGroup) {
  const n = members(s, a).filter(i => i.state === 'running').length
  return n ? Math.min(100, Math.round(a.load / n)) : 0
}

function stepAsg(state: State, asg: AutoScalingGroup, now: number): State {
  let s = state, a = asg
  const note = (text: string) => { a = { ...a, activity: [new Date(now).toLocaleTimeString() + ' · ' + text, ...a.activity].slice(0, 30) } }
  const commit = (): State => (a === asg ? s : { ...s, asgs: s.asgs.map(x => (x.id === a.id ? a : x)) })
  const end = (id: string) => {
    s = { ...s, instances: s.instances.map(i => (i.id === id ? { ...i, protect: false } : i)) }
    if (a.targetGroupId && s.targetGroups.find(g => g.id === a.targetGroupId)?.targets.some(t => t.instanceId === id && !t.draining)) s = deregisterTarget(s, a.targetGroupId, id, now)
    s = act(s, id, 'terminate', now)
  }
  if (a.deleting && !s.instances.some(i => i.asg === a.id && i.state !== 'terminated')) return { ...s, asgs: s.asgs.filter(x => x.id !== a.id) }

  const group = s.targetGroups.find(g => g.id === a.targetGroupId)
  for (const i of members(s, a)) {
    const t = group?.targets.find(x => x.instanceId === i.id)
    const sick = i.state === 'stopped' || i.state === 'stopping' || (a.health === 'ELB' && group && t && now - i.since > GRACE_MS && targetHealth(s, group, t, now).state === 'unhealthy')
    if (sick) { note(`Terminating ${i.id}: ${i.state === 'running' ? 'failed the ELB health check' : 'the instance is ' + i.state}`); end(i.id) }
  }

  const all = members(s, a), running = all.filter(i => i.state === 'running')
  if (a.target && !a.deleting && now >= a.cooldownUntil && running.length && running.length === a.desired && all.length === a.desired) {
    const cpu = averageCpu(s, a)
    // Scale out as soon as the target is passed. Scale in only when the smaller group would still be under it.
    const wanted = cpu > a.target ? Math.ceil((running.length * cpu) / a.target) : Math.max(1, Math.ceil(a.load / a.target))
    const next = Math.min(a.max, Math.max(a.min, wanted))
    if (cpu > a.target ? next > a.desired : next < a.desired) {
      note(`Target tracking: average CPU is ${cpu}% with a target of ${a.target}%. Desired capacity ${a.desired} → ${next}`)
      a = { ...a, desired: next, cooldownUntil: now + COOLDOWN_MS }
    }
  }

  if (!a.deleting) for (const p of a.policies ?? []) {
    if (p.type === 'scheduled' && now >= p.at!) {
      note(`Scheduled action ${p.name}: minimum ${p.min}, desired ${p.desired}, maximum ${p.max}`)
      a = { ...a, min: p.min!, max: p.max!, desired: p.desired!, policies: p.daily ? a.policies!.map(x => (x.id === p.id ? { ...x, at: p.at! + 86400000 } : x)) : a.policies!.filter(x => x.id !== p.id) }
    }
    const steady = now >= a.cooldownUntil && running.length > 0 && running.length === a.desired && all.length === a.desired
    if (p.type === 'step' && steady) {
      const cpu = averageCpu(s, a), up = p.steps!.filter(x => x.above !== undefined && cpu > x.above).sort((x, y) => y.above! - x.above!)[0], down = p.steps!.filter(x => x.below !== undefined && cpu < x.below).sort((x, y) => x.below! - y.below!)[0], step = up ?? down
      const next = step ? Math.min(a.max, Math.max(a.min, a.desired + step.change)) : a.desired
      if (next !== a.desired) { note(`Step scaling ${p.name}: average CPU is ${cpu}%, ${up ? 'above ' + up.above : 'below ' + down.below}%. Desired capacity ${a.desired} → ${next}`); a = { ...a, desired: next, cooldownUntil: now + COOLDOWN_MS } }
    }
    if (p.type === 'predictive') {
      const load = forecast(a, now), next = load === undefined ? 0 : Math.min(a.max, Math.max(a.min, Math.ceil(load / p.target!)))
      if (next > a.desired) { note(`Predictive scaling ${p.name}: ${load} requests per second expected soon. Desired capacity ${a.desired} → ${next}`); a = { ...a, desired: next, cooldownUntil: now + AHEAD_MS + COOLDOWN_MS } }
    }
  }
  if (a.refresh && !a.deleting && running.length === a.desired && all.length === a.desired) {
    const old = running.filter(i => i.since < a.refresh! && s.instances.includes(i))[0]
    if (old) { note(`Instance refresh: replacing ${old.id}`); end(old.id) } else { note('Instance refresh finished'); a = { ...a, refresh: undefined } }
  }

  const azCount = (subnetId: string) => members(s, a).filter(i => i.subnetId === subnetId).length
  const template = s.templates.find(t => t.id === a.templateId)
  let have = members(s, a).length
  for (; template && have < a.desired; have++) {
    const subnetId = [...a.subnetIds].sort((x, y) => azCount(x) - azCount(y))[0]
    try {
      s = launchInstances(s, { name: a.name, type: template.type, ami: template.ami, subnetId, allowSsh: false, allowHttp: false, count: 1, groupId: template.groupId, web: template.web, asg: a.id, userData: template.userData, key: template.key, role: template.role }, now)
      const id = s.instances[s.instances.length - 1].id
      if (a.targetGroupId) s = registerTarget(s, a.targetGroupId, id, now)
      note(`Launching ${id} in ${s.subnets.find(n => n.id === subnetId)?.az}`)
    } catch (e) {
      const text = 'Launch failed: ' + (e as Error).message
      if (!a.activity[0]?.endsWith(text)) note(text)
      break
    }
  }
  for (; have > a.desired; have--) {
    // Keep zones balanced, then remove the oldest instance.
    const i = [...members(s, a)].sort((x, y) => azCount(y.subnetId) - azCount(x.subnetId) || x.since - y.since)[0]
    note(`Terminating ${i.id} to reduce capacity to ${a.desired}`)
    end(i.id)
  }
  return commit()
}

export function tickBalancing(state: State, now = Date.now()): State {
  let s = state
  if (s.loadBalancers.some(l => l.state === 'provisioning' && now - l.since >= PROVISION_MS)) s = { ...s, loadBalancers: s.loadBalancers.map(l => (l.state === 'provisioning' && now - l.since >= PROVISION_MS ? { ...l, state: 'active' } : l)) }
  const done = (g: TargetGroup, t: Target) => !!t.draining && now - t.draining >= g.delay * 1000
  if (s.targetGroups.some(g => g.targets.some(t => done(g, t)))) s = { ...s, targetGroups: s.targetGroups.map(g => ({ ...g, targets: g.targets.filter(t => !done(g, t)) })) }
  for (const a of s.asgs) s = stepAsg(s, a, now)
  return s
}
