import { act, allows, groupsOf, hash, log, must, need, newId, uniqueName, wholeNumber, type Instance, type State } from '../model'
import { launchInstances } from './compute'
import { aclBlock, isPublic } from './network'

export interface Target { instanceId: string; since: number; /** When draining started. */ draining?: number }
export interface TargetGroup { id: string; name: string; vpcId: string; protocol: 'HTTP' | 'TCP'; port: number; path: string; sticky: boolean; delay: number; targets: Target[] }
/** An empty path or host matches anything. */
export interface ListenerRule { id: string; path: string; host: string; groupId: string }
export interface Listener { port: number; protocol: 'HTTP' | 'HTTPS' | 'TCP'; certificate?: string; /** Target group ID, or 'redirect' to send clients to HTTPS. */ action: string; rules: ListenerRule[] }
export interface LoadBalancer { id: string; name: string; type: 'application' | 'network'; scheme: 'internet-facing' | 'internal'; vpcId: string; subnetIds: string[]; groupId: string; crossZone: boolean; dns: string; state: 'provisioning' | 'active'; since: number; listeners: Listener[] }
export interface LaunchTemplate { id: string; name: string; ami: string; type: string; groupId: string; web: boolean; userData?: string; key?: string; role?: string }
export interface AutoScalingGroup {
  id: string; name: string; templateId: string; subnetIds: string[]; targetGroupId: string; min: number; max: number; desired: number
  health: 'EC2' | 'ELB'; /** Target average CPU, or 0 when there is no scaling policy. */ target: number
  /** Simulated demand. Each instance is at 100% CPU when it serves 100 requests per second. */ load: number
  cooldownUntil: number; activity: string[]; deleting?: boolean
}
export const PROVISION_MS = 8000, HEALTH_MS = 6000, GRACE_MS = 25000, COOLDOWN_MS = 20000
export const PATHS = ['/', '/health', '/index.html']

// ---- Target groups ----
export function createTargetGroup(s: State, input: Pick<TargetGroup, 'name' | 'vpcId' | 'protocol' | 'port' | 'path'>, now = Date.now()): State {
  uniqueName(input.name, s.targetGroups)
  must(s.vpcs, v => v.id === input.vpcId, 'Choose a VPC.')
  wholeNumber(input.port, 1, 65535, 'The port')
  need(input.protocol === 'TCP' || input.path.startsWith('/'), 'The health check path must start with /.')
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
  const g = must(s.targetGroups, x => x.id === id, 'Target group not found.'), i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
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
  const i = s.instances.find(x => x.id === t.instanceId), lb = balancersOf(s, g.id)[0]
  if (t.draining) return { state: 'draining', reason: 'Finishing open requests' }
  if (!lb) return { state: 'unused', reason: 'No load balancer uses this target group' }
  if (!i || (i.state !== 'running' && i.state !== 'pending' && i.state !== 'rebooting')) return { state: 'unused', reason: 'The instance is not running' }
  if (lb.state === 'provisioning' || i.state === 'pending' || now - Math.max(t.since, i.since) < HEALTH_MS) return { state: 'initial', reason: 'Health checks in progress' }
  const failure = connect(s, g, lb, i)
  return failure ? { state: 'unhealthy', reason: failure.reason } : { state: 'healthy', reason: '' }
}
function connect(s: State, g: TargetGroup, lb: LoadBalancer, i: Instance): { code: number; reason: string } | null {
  const fromBalancer = allows(s, groupsOf(i), g.port, { groupId: lb.groupId || undefined }) || lb.subnetIds.every(id => allows(s, groupsOf(i), g.port, { cidr: s.subnets.find(n => n.id === id)?.cidr }))
  if (!fromBalancer) return { code: 504, reason: `Request timed out. The instance’s security group does not allow port ${g.port} from the load balancer` }
  const block = lb.subnetIds.map(id => aclBlock(s, id, i.subnetId, g.port)).find(Boolean)
  if (block) return { code: 504, reason: 'Request timed out. ' + block }
  if (i.impaired) return { code: 504, reason: 'Request timed out. The instance fails its status checks' }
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
  return addListener(log({ ...s, loadBalancers: [...s.loadBalancers, lb] }, 'CreateLoadBalancer ' + lb.name, now), lb.id, { port: 80, protocol: alb ? 'HTTP' : 'TCP', action: input.targetGroupId }, now)
}
const inBalancer = (s: State, id: string, next: (l: LoadBalancer) => LoadBalancer): State => ({ ...s, loadBalancers: s.loadBalancers.map(l => (l.id === id ? next(l) : l)) })
function checkGroup(s: State, lb: LoadBalancer, groupId: string) {
  const g = must(s.targetGroups, x => x.id === groupId, 'Choose a target group.')
  need(g.vpcId === lb.vpcId, 'The target group must be in the same VPC.')
  need((g.protocol === 'HTTP') === (lb.type === 'application'), lb.type === 'application' ? 'An Application Load Balancer needs an HTTP target group.' : 'A Network Load Balancer needs a TCP target group.')
}
export function addListener(s: State, id: string, input: Omit<Listener, 'rules'>, now = Date.now()): State {
  const lb = must(s.loadBalancers, l => l.id === id, 'Load balancer not found.')
  wholeNumber(input.port, 1, 65535, 'The port')
  need(!lb.listeners.some(l => l.port === input.port), 'DuplicateListener: this port already has a listener.')
  need(lb.type === 'network' ? input.protocol === 'TCP' : input.protocol !== 'TCP', lb.type === 'network' ? 'This simulator gives a Network Load Balancer TCP listeners only.' : 'An Application Load Balancer listens on HTTP or HTTPS.')
  if (input.protocol === 'HTTPS') need(input.certificate && /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/.test(input.certificate), 'An HTTPS listener needs a certificate, for example www.example.com.')
  if (input.action === 'redirect') need(input.protocol === 'HTTP', 'Only an HTTP listener can redirect to HTTPS.')
  else checkGroup(s, lb, input.action)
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
export function sendRequests(s: State, id: string, req: { port: number; host: string; path: string; count: number; client: string }, now = Date.now()): Reply {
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
  if (listener.protocol === 'HTTPS' && !glob(listener.certificate!, req.host)) return fail('TLS error', `The certificate is for ${listener.certificate}, not ${req.host || 'an empty host name'}.`)
  if (listener.action === 'redirect' && !listener.rules.length) return { ...fail('301', `Redirect to https://${req.host || lb.dns}${req.path}`), ok: true }
  const rule = listener.rules.find(r => (!r.path || glob(r.path, req.path)) && (!r.host || glob(r.host, req.host)))
  if (!rule && listener.action === 'redirect') return { ...fail('301', `Redirect to https://${req.host || lb.dns}${req.path}`), ok: true }
  const g = must(s.targetGroups, x => x.id === (rule?.groupId ?? listener.action), 'Target group not found.')
  const usable = g.targets.filter(t => ['healthy', 'unhealthy'].includes(targetHealth(s, g, t, now).state))
  if (!usable.length) return fail(lb.type === 'network' ? 'Timed out' : '503', 'The target group has no targets ready to take traffic.', g.name)
  const healthy = usable.filter(t => targetHealth(s, g, t, now).state === 'healthy')
  const azOf = (t: Target) => s.subnets.find(n => n.id === s.instances.find(i => i.id === t.instanceId)?.subnetId)?.az ?? ''
  const zones = lb.subnetIds.map(x => s.subnets.find(n => n.id === x)?.az ?? '')
  // With no healthy target the load balancer fails open and tries them all.
  let pool = (healthy.length ? healthy : usable).filter(t => zones.includes(azOf(t)))
  if (!pool.length) return fail(lb.type === 'network' ? 'Timed out' : '503', 'The targets are in Availability Zones that the load balancer does not cover.', g.name)
  if (g.sticky) pool = [pool[hash(req.client) % pool.length]]
  const hits: Record<string, number> = {}
  const spread = (targets: Target[], n: number) => targets.forEach((t, k) => { hits[t.instanceId] = (hits[t.instanceId] ?? 0) + Math.floor(n / targets.length) + (k < n % targets.length ? 1 : 0) })
  if (lb.crossZone || g.sticky) spread(pool, req.count)
  else {
    // Each zone's node gets an equal share and only uses its own zone.
    const nodes = zones.map(z => pool.filter(t => azOf(t) === z)).filter(x => x.length)
    nodes.forEach((x, k) => spread(x, Math.floor(req.count / nodes.length) + (k < req.count % nodes.length ? 1 : 0)))
  }
  if (!healthy.length) {
    const problem = connect(s, g, lb, s.instances.find(i => i.id === pool[0].instanceId)!)!
    if (problem.code !== 200) return { ...fail(lb.type === 'network' ? 'Timed out' : String(problem.code), `No healthy targets, so the load balancer tried them all. ${problem.reason}.`, g.name) }
    return { status: '200', ok: true, detail: 'No target passes its health check, so the load balancer sends traffic to all of them. Fix the health check path.', group: g.name, hits }
  }
  return { status: lb.type === 'network' ? 'Connected' : '200', ok: true, detail: rule ? `Matched rule ${rule.host}${rule.path}` : 'Default action', group: g.name, hits }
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
  return log({ ...s, asgs: s.asgs.map(x => (x.id === id ? a : x)) }, 'UpdateAutoScalingGroup ' + a.name, now)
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
