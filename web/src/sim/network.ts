// VPC networking: internet gateways, route tables, NAT, Elastic IPs, network ACLs, peering, endpoints and flow logs.
import { AZS, allows, allowsOut, groupsOf, createSubnet, createVpc, defaultAcl, ipText, log, mainTable, must, need, newId, parseCidr, wholeNumber, type Instance, type State } from '../model'
import { ACCOUNT } from './iam'

export interface InternetGateway { id: string; name: string; vpcId: string }
export interface Route { dest: string; target: string }
/** The local route is implied. Subnets without an explicit association use the main table. */
export interface RouteTable { id: string; vpcId: string; name: string; main: boolean; routes: Route[]; subnetIds: string[] }
export interface ElasticIp { id: string; address: string; /** Instance or NAT gateway ID. */ usedBy: string }
export interface NatGateway { id: string; name: string; subnetId: string; eipId: string; state: 'pending' | 'available'; since: number }
/** Ports 0 to 65535 mean all traffic. */
export interface AclRule { number: number; inbound: boolean; from: number; to: number; cidr: string; allow: boolean }
export interface NetworkAcl { id: string; vpcId: string; name: string; isDefault: boolean; rules: AclRule[]; subnetIds: string[] }
export interface Peering { id: string; name: string; from: string; to: string; state: 'pending-acceptance' | 'active' }
export interface Endpoint { id: string; vpcId: string; service: string; kind: 'gateway' | 'interface'; tableIds: string[]; subnetIds: string[]; groupId: string }
export interface FlowLog { vpcId: string; records: string[] }

export const NAT_MS = 8000
/** The address used for tests that start on the internet. */
export const TEST_IP = '203.0.113.10'
const EPHEMERAL = 50000, OUTSIDE = '192.0.2.200'
export const GATEWAY_SERVICES = ['s3', 'dynamodb'], INTERFACE_SERVICES = ['sqs', 'sns', 'kms', 'ssm', 'secretsmanager']

const number = (address: string) => parseCidr(address + '/32')!.start
const covers = (cidr: string, address: string) => { const c = parseCidr(cidr)!, n = number(address); return c.start <= n && c.end >= n }
const overlap = (a: string, b: string) => { const x = parseCidr(a)!, y = parseCidr(b)!; return x.start <= y.end && y.start <= x.end }
const vpcOf = (s: State, id: string) => must(s.vpcs, v => v.id === id, 'Choose a VPC.')
const subnetOf = (s: State, id: string) => must(s.subnets, n => n.id === id, 'Choose a subnet.')
const named = (name: string) => { need(name.trim() && name.length <= 255, 'Enter a name.'); return name.trim() }

/** Adds what older saved accounts lack. Their networks behaved as public, so they stay public. */
export function upgrade(s: State): State {
  const old = s.vpcs.filter(v => !s.routeTables.some(t => t.vpcId === v.id))
  if (!old.length) return s
  const igws = old.map(v => ({ id: newId('igw'), name: v.name + '-igw', vpcId: v.id })), ids = new Set(old.map(v => v.id))
  return {
    ...s, igws: [...s.igws, ...igws], acls: [...s.acls, ...old.map(v => defaultAcl(v.id))],
    routeTables: [...s.routeTables, ...old.map((v, n) => ({ ...mainTable(v.id), routes: [{ dest: '0.0.0.0/0', target: igws[n].id }] }))],
    subnets: s.subnets.map(n => (ids.has(n.vpcId) ? { ...n, autoPublic: true } : n)),
  }
}

// ---- VPCs and subnets ----
export interface WizardInput { name: string; cidr: string; zones: number; publicSubnets: boolean; privateSubnets: boolean; nat: 'none' | 'one' | 'each'; s3: boolean }
/** "VPC and more": creates the network with its subnets, gateways and routes in one step. */
export function createNetwork(state: State, x: WizardInput, now = Date.now()): State {
  const name = named(x.name), range = parseCidr(x.cidr)
  need(range && range.size >= 16 && range.size <= 24, 'Use an aligned range from /16 to /24 here, so the subnets fit.')
  wholeNumber(x.zones, 1, AZS.length, 'Availability Zones')
  need(x.nat === 'none' || (x.publicSubnets && x.privateSubnets), 'A NAT gateway needs a public subnet to sit in and private subnets to serve.')
  let s = createVpc(state, name + '-vpc', x.cidr, now)
  const vpcId = s.vpcs[s.vpcs.length - 1].id, bits = range!.size + 4, step = 2 ** (32 - bits), newest = <T,>(list: T[]) => list[list.length - 1]
  const subnets = (kind: 'public' | 'private') => Array.from({ length: x.zones }, (_, n) => {
    s = createSubnet(s, vpcId, `${name}-subnet-${kind}${n + 1}-${AZS[n]}`, `${ipText(range!.start + (n + (kind === 'private' ? 8 : 0)) * step)}/${bits}`, AZS[n], now)
    return newest(s.subnets).id
  })
  const open = x.publicSubnets ? subnets('public') : [], closed = x.privateSubnets ? subnets('private') : []
  if (open.length) {
    s = createInternetGateway(s, name + '-igw', now)
    const igw = newest(s.igws).id
    s = createRouteTable(attachInternetGateway(s, igw, vpcId, now), vpcId, name + '-rtb-public', now)
    const table = newest(s.routeTables).id
    s = addRoute(s, table, '0.0.0.0/0', igw, now)
    for (const id of open) s = setAutoPublic(associateTable(s, table, id, now), id, true, now)
  }
  const nats: string[] = []
  if (x.nat !== 'none') for (const id of x.nat === 'one' ? open.slice(0, 1) : open) { s = createNat(s, `${name}-nat-public${nats.length + 1}`, id, '', now); nats.push(newest(s.nats).id) }
  const tables = closed.map((id, n) => {
    s = createRouteTable(s, vpcId, `${name}-rtb-private${n + 1}-${AZS[n]}`, now)
    const table = newest(s.routeTables).id
    s = associateTable(s, table, id, now)
    if (nats.length) s = addRoute(s, table, '0.0.0.0/0', nats[n] ?? nats[0], now)
    return table
  })
  return x.s3 ? createEndpoint(s, { vpcId, service: 's3', tableIds: tables.length ? tables : s.routeTables.filter(t => t.vpcId === vpcId).map(t => t.id), subnetIds: [], groupId: '' }, now) : s
}
export const setAutoPublic = (s: State, id: string, autoPublic: boolean, now = Date.now()): State => log({ ...s, subnets: s.subnets.map(n => (n.id === id ? { ...n, autoPublic } : n)) }, 'ModifySubnetAttribute ' + id, now)
function subnetUsers(s: State, id: string): string[] {
  return [...s.instances.filter(i => i.subnetId === id && i.state !== 'terminated').map(i => i.name), ...s.loadBalancers.filter(l => l.subnetIds.includes(id)).map(l => l.name), ...s.nats.filter(n => n.subnetId === id).map(n => n.name),
    ...s.asgs.filter(a => a.subnetIds.includes(id)).map(a => a.name), ...s.fileSystems.filter(f => f.targets.some(t => t.subnetId === id)).map(f => f.name), ...s.endpoints.filter(e => e.subnetIds.includes(id)).map(e => e.id)]
}
export function deleteSubnet(s: State, id: string, now = Date.now()): State {
  const n = subnetOf(s, id), used = subnetUsers(s, id)
  need(!used.length, `DependencyViolation: ${used.join(', ')} still uses this subnet.`)
  const left = new Set(s.subnets.filter(x => x.vpcId === n.vpcId && x.id !== id).map(x => x.az))
  need(left.size >= 2 || !s.databases.some(d => d.vpcId === n.vpcId), 'DependencyViolation: a database in this VPC needs subnets in two Availability Zones.')
  const without = <T extends { subnetIds: string[] }>(list: T[]) => list.map(t => (t.subnetIds.includes(id) ? { ...t, subnetIds: t.subnetIds.filter(x => x !== id) } : t))
  return log({ ...s, subnets: s.subnets.filter(x => x.id !== id), routeTables: without(s.routeTables), acls: without(s.acls) }, 'DeleteSubnet ' + id, now)
}
/** Like the console, removes the subnets, tables, gateways, endpoints and security groups along with the VPC. */
export function deleteVpc(s: State, id: string, now = Date.now()): State {
  vpcOf(s, id)
  const subnets = s.subnets.filter(n => n.vpcId === id), groups = s.groups.filter(g => g.vpcId === id).map(g => g.id)
  const used = [...new Set([...subnets.flatMap(n => subnetUsers(s, n.id)).filter(x => !x.startsWith('vpce-')), ...s.databases.filter(d => d.vpcId === id).map(d => d.id), ...s.targetGroups.filter(g => g.vpcId === id).map(g => g.name),
    ...s.templates.filter(t => groups.includes(t.groupId)).map(t => t.name), ...s.zones.filter(z => z.vpcIds.includes(id)).map(z => z.name)])]
  need(!used.length, `DependencyViolation: delete these first: ${used.join(', ')}.`)
  const other = <T extends { vpcId: string }>(list: T[]) => list.filter(x => x.vpcId !== id)
  return log({ ...s, vpcs: s.vpcs.filter(v => v.id !== id), subnets: other(s.subnets), groups: other(s.groups), igws: other(s.igws), routeTables: other(s.routeTables), acls: other(s.acls), endpoints: other(s.endpoints), flowLogs: other(s.flowLogs), peerings: s.peerings.filter(p => p.from !== id && p.to !== id) }, 'DeleteVpc ' + id, now)
}

// ---- Internet gateways ----
export const createInternetGateway = (s: State, name: string, now = Date.now()): State => { const g = { id: newId('igw'), name: named(name), vpcId: '' }; return log({ ...s, igws: [...s.igws, g] }, 'CreateInternetGateway ' + g.id, now) }
export function attachInternetGateway(s: State, id: string, vpcId: string, now = Date.now()): State {
  const g = must(s.igws, x => x.id === id, 'Choose an internet gateway.')
  vpcOf(s, vpcId)
  need(!g.vpcId, 'Resource.AlreadyAssociated: detach this gateway from its VPC first.')
  need(!s.igws.some(x => x.vpcId === vpcId), 'InvalidParameterValue: this VPC already has an internet gateway. A VPC can have only one.')
  return log({ ...s, igws: s.igws.map(x => (x.id === id ? { ...x, vpcId } : x)) }, `AttachInternetGateway ${id} ${vpcId}`, now)
}
export function detachInternetGateway(s: State, id: string, now = Date.now()): State {
  const g = must(s.igws, x => x.id === id, 'Internet gateway not found.'), inside = (subnetId: string) => s.subnets.find(n => n.id === subnetId)?.vpcId === g.vpcId
  need(!s.instances.some(i => inside(i.subnetId) && i.publicIp) && !s.nats.some(n => inside(n.subnetId)), 'DependencyViolation: the VPC still has mapped public addresses. Stop the instances or delete the NAT gateways first.')
  return log({ ...s, igws: s.igws.map(x => (x.id === id ? { ...x, vpcId: '' } : x)) }, 'DetachInternetGateway ' + id, now)
}
export function deleteInternetGateway(s: State, id: string, now = Date.now()): State {
  need(!s.igws.find(x => x.id === id)?.vpcId, 'DependencyViolation: detach the internet gateway first.')
  return log({ ...s, igws: s.igws.filter(x => x.id !== id) }, 'DeleteInternetGateway ' + id, now)
}

// ---- Route tables ----
export function createRouteTable(s: State, vpcId: string, name: string, now = Date.now()): State {
  vpcOf(s, vpcId)
  const table: RouteTable = { ...mainTable(vpcId), name: named(name), main: false }
  return log({ ...s, routeTables: [...s.routeTables, table] }, 'CreateRouteTable ' + table.id, now)
}
const inTable = (s: State, id: string, next: (t: RouteTable) => RouteTable): State => ({ ...s, routeTables: s.routeTables.map(t => (t.id === id ? next(t) : t)) })
export function addRoute(s: State, id: string, dest: string, target: string, now = Date.now()): State {
  const t = must(s.routeTables, x => x.id === id, 'Route table not found.'), vpc = vpcOf(s, t.vpcId), range = parseCidr(dest)
  need(range, 'Enter an aligned destination such as 0.0.0.0/0.')
  need(!t.routes.some(r => r.dest === dest), 'RouteAlreadyExists: delete the existing route for this destination first.')
  need(dest !== vpc.cidr && !(covers(vpc.cidr, ipText(range!.start)) && range!.size >= parseCidr(vpc.cidr)!.size), 'The local route already covers addresses inside the VPC.')
  const ok = target.startsWith('igw-') ? s.igws.some(g => g.id === target && g.vpcId === vpc.id)
    : target.startsWith('nat-') ? s.nats.some(n => n.id === target && s.subnets.find(x => x.id === n.subnetId)?.vpcId === vpc.id)
      : s.peerings.some(p => p.id === target && p.state === 'active' && [p.from, p.to].includes(vpc.id))
  need(ok, 'Choose a target that belongs to this VPC: an attached internet gateway, a NAT gateway or an active peering connection.')
  return log(inTable(s, id, x => ({ ...x, routes: [...x.routes, { dest, target }] })), `CreateRoute ${id} ${dest}`, now)
}
export const removeRoute = (s: State, id: string, dest: string, now = Date.now()): State => log(inTable(s, id, t => ({ ...t, routes: t.routes.filter(r => r.dest !== dest) })), `DeleteRoute ${id} ${dest}`, now)
/** Associates a subnet with a table. The main table takes back subnets that have no explicit association. */
export function associateTable(s: State, id: string, subnetId: string, now = Date.now()): State {
  const t = must(s.routeTables, x => x.id === id, 'Choose a route table.')
  need(subnetOf(s, subnetId).vpcId === t.vpcId, 'The route table and subnet must be in the same VPC.')
  return log({ ...s, routeTables: s.routeTables.map(x => ({ ...x, subnetIds: [...x.subnetIds.filter(n => n !== subnetId), ...(x.id === id && !x.main ? [subnetId] : [])] })) }, `AssociateRouteTable ${id} ${subnetId}`, now)
}
export function deleteRouteTable(s: State, id: string, now = Date.now()): State {
  const t = must(s.routeTables, x => x.id === id, 'Route table not found.')
  need(!t.main, 'The main route table cannot be deleted.')
  need(!t.subnetIds.length, 'DependencyViolation: this route table still has subnet associations.')
  return log({ ...s, routeTables: s.routeTables.filter(x => x.id !== id), endpoints: s.endpoints.map(e => ({ ...e, tableIds: e.tableIds.filter(x => x !== id) })) }, 'DeleteRouteTable ' + id, now)
}
export const tableOf = (s: State, subnetId: string) => s.routeTables.find(t => t.subnetIds.includes(subnetId)) ?? s.routeTables.find(t => t.main && t.vpcId === s.subnets.find(n => n.id === subnetId)?.vpcId)
/** A route whose target was deleted or detached drops traffic. */
export const routeWorks = (s: State, t: RouteTable, r: Route) => (r.target.startsWith('igw-') ? s.igws.some(g => g.id === r.target && g.vpcId === t.vpcId) : r.target.startsWith('nat-') ? s.nats.some(n => n.id === r.target && n.state === 'available') : s.peerings.some(p => p.id === r.target && p.state === 'active'))
/** The most specific matching route wins. */
function routeTo(s: State, subnetId: string, address: string): { table: RouteTable; route?: Route } {
  const table = tableOf(s, subnetId)!
  return { table, route: table.routes.filter(r => covers(r.dest, address)).sort((a, b) => parseCidr(b.dest)!.size - parseCidr(a.dest)!.size)[0] }
}
/** A public subnet sends internet traffic to a working internet gateway. */
export function isPublic(s: State, subnetId: string): boolean {
  if (!tableOf(s, subnetId)) return false
  const { table, route } = routeTo(s, subnetId, OUTSIDE)
  return !!route?.target.startsWith('igw-') && routeWorks(s, table, route)
}

// ---- Elastic IPs and NAT gateways ----
export function allocateAddress(s: State, now = Date.now()): State {
  need(s.eips.length < 5, 'AddressLimitExceeded: an account gets 5 Elastic IPs per Region by default.')
  let n = 150
  while (s.eips.some(e => e.address === '192.0.2.' + n)) n++
  return log({ ...s, eips: [...s.eips, { id: newId('eipalloc'), address: '192.0.2.' + n, usedBy: '' }] }, 'AllocateAddress 192.0.2.' + n, now)
}
export function associateAddress(s: State, id: string, instanceId: string, now = Date.now()): State {
  const e = must(s.eips, x => x.id === id, 'Elastic IP not found.'), i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
  need(!e.usedBy, 'Resource.AlreadyAssociated: disassociate this address first.')
  need(['running', 'stopped'].includes(i.state), 'Wait until the instance is running or stopped.')
  need(!s.eips.some(x => x.usedBy === instanceId), 'This instance already has an Elastic IP.')
  need(s.igws.some(g => g.vpcId === s.subnets.find(n => n.id === i.subnetId)?.vpcId), 'Gateway.NotAttached: the VPC has no internet gateway.')
  return log({ ...s, eips: s.eips.map(x => (x.id === id ? { ...x, usedBy: instanceId } : x)), instances: s.instances.map(x => (x.id === instanceId ? { ...x, publicIp: e.address } : x)) }, `AssociateAddress ${e.address} ${instanceId}`, now)
}
export function disassociateAddress(s: State, id: string, now = Date.now()): State {
  const e = must(s.eips, x => x.id === id, 'Elastic IP not found.')
  need(!e.usedBy.startsWith('nat-'), 'A NAT gateway uses this address. Delete the NAT gateway to free it.')
  return log({ ...s, eips: s.eips.map(x => (x.id === id ? { ...x, usedBy: '' } : x)), instances: s.instances.map(x => (x.id === e.usedBy ? { ...x, publicIp: undefined } : x)) }, 'DisassociateAddress ' + e.address, now)
}
export function releaseAddress(s: State, id: string, now = Date.now()): State {
  need(!s.eips.find(x => x.id === id)?.usedBy, 'InvalidIPAddress.InUse: disassociate the address first.')
  return log({ ...s, eips: s.eips.filter(x => x.id !== id) }, 'ReleaseAddress ' + id, now)
}
/** With no eipId, allocates a new address. */
export function createNat(state: State, name: string, subnetId: string, eipId: string, now = Date.now()): State {
  subnetOf(state, subnetId)
  const s = eipId ? state : allocateAddress(state, now), e = eipId ? must(s.eips, x => x.id === eipId, 'Choose an Elastic IP.') : s.eips[s.eips.length - 1]
  need(!e.usedBy, 'This Elastic IP is already in use.')
  const nat: NatGateway = { id: newId('nat'), name: named(name), subnetId, eipId: e.id, state: 'pending', since: now }
  return log({ ...s, nats: [...s.nats, nat], eips: s.eips.map(x => (x === e ? { ...x, usedBy: nat.id } : x)) }, 'CreateNatGateway ' + nat.id, now)
}
/** The Elastic IP stays in the account, and keeps costing money in AWS until it is released. */
export const deleteNat = (s: State, id: string, now = Date.now()): State => log({ ...s, nats: s.nats.filter(n => n.id !== id), eips: s.eips.map(e => (e.usedBy === id ? { ...e, usedBy: '' } : e)) }, 'DeleteNatGateway ' + id, now)

// ---- Network ACLs ----
export function createAcl(s: State, vpcId: string, name: string, now = Date.now()): State {
  vpcOf(s, vpcId)
  const acl: NetworkAcl = { id: newId('acl'), vpcId, name: named(name), isDefault: false, rules: [], subnetIds: [] }
  return log({ ...s, acls: [...s.acls, acl] }, 'CreateNetworkAcl ' + acl.id, now)
}
const inAcl = (s: State, id: string, next: (a: NetworkAcl) => NetworkAcl): State => ({ ...s, acls: s.acls.map(a => (a.id === id ? next(a) : a)) })
export function addAclRule(s: State, id: string, rule: AclRule, now = Date.now()): State {
  const a = must(s.acls, x => x.id === id, 'Network ACL not found.')
  wholeNumber(rule.number, 1, 32766, 'The rule number')
  wholeNumber(rule.from, 0, 65535, 'The first port')
  wholeNumber(rule.to, rule.from, 65535, 'The last port')
  need(parseCidr(rule.cidr), 'Enter an aligned IPv4 range such as 0.0.0.0/0. A network ACL cannot refer to a security group.')
  need(!a.rules.some(r => r.number === rule.number && r.inbound === rule.inbound), 'NetworkAclEntryAlreadyExists: this rule number is taken.')
  return log(inAcl(s, id, x => ({ ...x, rules: [...x.rules, rule].sort((p, q) => p.number - q.number) })), `CreateNetworkAclEntry ${id} ${rule.number}`, now)
}
export const removeAclRule = (s: State, id: string, n: number, inbound: boolean, now = Date.now()): State => log(inAcl(s, id, a => ({ ...a, rules: a.rules.filter(r => r.number !== n || r.inbound !== inbound) })), `DeleteNetworkAclEntry ${id} ${n}`, now)
export function associateAcl(s: State, id: string, subnetId: string, now = Date.now()): State {
  const a = must(s.acls, x => x.id === id, 'Choose a network ACL.')
  need(subnetOf(s, subnetId).vpcId === a.vpcId, 'The network ACL and subnet must be in the same VPC.')
  return log({ ...s, acls: s.acls.map(x => ({ ...x, subnetIds: [...x.subnetIds.filter(n => n !== subnetId), ...(x.id === id && !x.isDefault ? [subnetId] : [])] })) }, `ReplaceNetworkAclAssociation ${id} ${subnetId}`, now)
}
export function deleteAcl(s: State, id: string, now = Date.now()): State {
  const a = must(s.acls, x => x.id === id, 'Network ACL not found.')
  need(!a.isDefault, 'The default network ACL cannot be deleted.')
  need(!a.subnetIds.length, 'DependencyViolation: this network ACL still has subnet associations.')
  return log({ ...s, acls: s.acls.filter(x => x.id !== id) }, 'DeleteNetworkAcl ' + id, now)
}
export const aclOf = (s: State, subnetId: string) => s.acls.find(a => a.subnetIds.includes(subnetId)) ?? s.acls.find(a => a.isDefault && a.vpcId === s.subnets.find(n => n.id === subnetId)?.vpcId)
/** Rules run in number order and the first match decides. Nothing matching means deny. */
function aclAllows(s: State, subnetId: string, inbound: boolean, port: number, address: string): { ok: boolean; text: string } {
  const a = aclOf(s, subnetId), way = inbound ? 'inbound' : 'outbound'
  if (!a) return { ok: true, text: '' }
  const rule = a.rules.find(r => r.inbound === inbound && r.from <= port && r.to >= port && covers(r.cidr, address)), what = port === EPHEMERAL ? 'reply traffic on ephemeral ports (1024-65535)' : 'port ' + port
  return { ok: !!rule?.allow, text: `Network ACL ${a.name}: ${way} rule ${rule ? rule.number : '*'} ${rule?.allow ? 'allows' : 'denies'} ${what}.` }
}
/** Checks the network ACLs for a request and its reply between two subnets. Returns the blocking rule, or ''. */
export function aclBlock(s: State, from: string, to: string, port: number): string {
  if (from === to) return ''
  const host = (id: string) => ipText(parseCidr(subnetOf(s, id).cidr)!.start + 10), a = host(from), b = host(to)
  return [aclAllows(s, from, false, port, b), aclAllows(s, to, true, port, a), aclAllows(s, to, false, EPHEMERAL, a), aclAllows(s, from, true, EPHEMERAL, b)].find(x => !x.ok)?.text ?? ''
}

// ---- Peering and endpoints ----
export function createPeering(s: State, name: string, from: string, to: string, now = Date.now()): State {
  const a = vpcOf(s, from), b = vpcOf(s, to)
  need(from !== to, 'Choose two different VPCs.')
  need(!overlap(a.cidr, b.cidr), `VPC peering needs ranges that do not overlap. ${a.cidr} and ${b.cidr} do.`)
  need(!s.peerings.some(p => [p.from, p.to].includes(from) && [p.from, p.to].includes(to)), 'These VPCs are already peered.')
  const p: Peering = { id: newId('pcx'), name: named(name), from, to, state: 'pending-acceptance' }
  return log({ ...s, peerings: [...s.peerings, p] }, 'CreateVpcPeeringConnection ' + p.id, now)
}
export const acceptPeering = (s: State, id: string, now = Date.now()): State => log({ ...s, peerings: s.peerings.map(p => (p.id === id ? { ...p, state: 'active' } : p)) }, 'AcceptVpcPeeringConnection ' + id, now)
export const deletePeering = (s: State, id: string, now = Date.now()): State => log({ ...s, peerings: s.peerings.filter(p => p.id !== id) }, 'DeleteVpcPeeringConnection ' + id, now)
export function createEndpoint(s: State, x: Omit<Endpoint, 'id' | 'kind'>, now = Date.now()): State {
  vpcOf(s, x.vpcId)
  const kind = GATEWAY_SERVICES.includes(x.service) ? 'gateway' : 'interface'
  need(kind === 'gateway' || INTERFACE_SERVICES.includes(x.service), 'Choose a service.')
  need(!s.endpoints.some(e => e.vpcId === x.vpcId && e.service === x.service), 'This VPC already has an endpoint for this service.')
  if (kind === 'gateway') need(x.tableIds.length && x.tableIds.every(id => s.routeTables.some(t => t.id === id && t.vpcId === x.vpcId)), 'Choose at least one route table in this VPC. A gateway endpoint works through routes.')
  else {
    const subnets = x.subnetIds.map(id => subnetOf(s, id))
    need(subnets.length && subnets.every(n => n.vpcId === x.vpcId), 'Choose at least one subnet in this VPC. An interface endpoint puts a network interface there.')
    need(new Set(subnets.map(n => n.az)).size === subnets.length, 'Choose one subnet per Availability Zone.')
    need(s.groups.some(g => g.id === x.groupId && g.vpcId === x.vpcId), 'Choose a security group in this VPC.')
  }
  const e: Endpoint = { id: newId('vpce'), kind, vpcId: x.vpcId, service: x.service, tableIds: kind === 'gateway' ? x.tableIds : [], subnetIds: kind === 'interface' ? x.subnetIds : [], groupId: kind === 'interface' ? x.groupId : '' }
  return log({ ...s, endpoints: [...s.endpoints, e] }, 'CreateVpcEndpoint ' + e.id, now)
}
export const deleteEndpoint = (s: State, id: string, now = Date.now()): State => log({ ...s, endpoints: s.endpoints.filter(e => e.id !== id) }, 'DeleteVpcEndpoints ' + id, now)

// ---- Path tests and flow logs ----
export interface Step { ok: boolean; text: string }
interface Flow { vpcId: string; eni: string; src: string; dst: string; sport: number; dport: number; action: 'ACCEPT' | 'REJECT' }
export interface Path { ok: boolean; summary: string; steps: Step[]; flows: Flow[] }
/** Follows a TCP connection hop by hop. Ends are an instance ID, "internet" or an AWS service such as "s3". */
export function tracePath(s: State, from: string, to: string, port: number): Path {
  wholeNumber(port, 1, 65535, 'The port')
  need(from !== to, 'Choose two different ends.')
  const steps: Step[] = [], flows: Flow[] = []
  const say = (ok: boolean, text: string) => { steps.push({ ok, text }); return ok }
  const end = (summary: string): Path => ({ ok: steps.every(x => x.ok), summary, steps, flows })
  const acl = (subnetId: string, inbound: boolean, p: number, address: string) => { const r = aclAllows(s, subnetId, inbound, p, address); return say(r.ok, r.text) }
  const flow = (i: Instance, src: string, dst: string, sport: number, dport: number, ok: boolean) => { flows.push({ vpcId: subnetOf(s, i.subnetId).vpcId, eni: 'eni-0' + i.id.slice(-8), src, dst, sport, dport, action: ok ? 'ACCEPT' : 'REJECT' }); return ok }
  const find = (id: string) => must(s.instances, i => i.id === id, 'Choose an instance.')
  const running = (i: Instance) => say(i.state === 'running' && !i.impaired, i.impaired ? `${i.name} fails its status checks, so it does not answer.` : `${i.name} is ${i.state}.`)
  /** Request into an instance and its reply out. Network ACLs apply only when traffic crosses a subnet boundary. */
  const arrive = (i: Instance, src: string, groupId: string[] | undefined, crosses: boolean) => {
    const group = s.groups.find(g => g.id === i.groupId), allowed = allows(s, groupsOf(i), port, { cidr: src + '/32', groupId })
    const ok = (!crosses || acl(i.subnetId, true, port, src)) && say(allowed, `Security group ${group?.name} ${allowed ? 'allows' : 'has no inbound rule for'} port ${port} from ${src}.`)
    if (!flow(i, src, i.privateIp, EPHEMERAL, port, ok)) return false
    return flow(i, i.privateIp, src, port, EPHEMERAL, !crosses || acl(i.subnetId, false, EPHEMERAL, src))
  }
  const listens = (i: Instance) => (port === 80 ? say(!!i.web, i.web ? 'The web server answers.' : 'Connection refused: no web server is running on port 80.') : say(true, `The packet reaches ${i.name}. The simulator does not run a service on port ${port}.`))

  if (from === 'internet') {
    const b = to === 'internet' ? undefined : find(to)
    need(b, 'Choose an instance as the destination.')
    if (!running(b!) || !say(!!b!.publicIp, b!.publicIp ? `${b!.name} has the public address ${b!.publicIp}.` : `${b!.name} has no public IPv4 address, so nothing on the internet can address it.`)) return end('Timed out')
    if (!say(isPublic(s, b!.subnetId), isPublic(s, b!.subnetId) ? `Route table ${tableOf(s, b!.subnetId)!.name} sends internet traffic to the internet gateway.` : `Route table ${tableOf(s, b!.subnetId)!.name} has no working route to an internet gateway, so this is a private subnet.`)) return end('Timed out')
    return arrive(b!, TEST_IP, undefined, true) ? end(listens(b!) ? 'Connected' : 'Connection refused') : end('Timed out')
  }

  const a = find(from), subnet = subnetOf(s, a.subnetId)
  if (!running(a)) return end('No request sent')
  const target = s.instances.find(i => i.id === to), out = allowsOut(s, a, port, { cidr: (target?.privateIp ?? OUTSIDE) + '/32', groupId: target && groupsOf(target) })
  if (!say(out, out ? 'The outbound rules allow this traffic. Security groups are stateful, so the reply is allowed too.' : `The outbound rules of ${a.name} do not allow port ${port} to this destination.`)) return end('Timed out')
  if (target) {
    const there = subnetOf(s, target.subnetId), crosses = there.id !== subnet.id
    if (!running(target)) return end('Timed out')
    if (there.vpcId === subnet.vpcId) say(true, 'The local route carries traffic inside the VPC.')
    else for (const [n, address] of [[subnet, target.privateIp], [there, a.privateIp]] as const) {
      const { table, route } = routeTo(s, n.id, address), peer = s.peerings.find(p => p.id === route?.target)
      const ok = !!peer && routeWorks(s, table, route!) && [peer.from, peer.to].includes(there.vpcId) && [peer.from, peer.to].includes(subnet.vpcId)
      if (!say(ok, ok ? `Route table ${table.name} sends ${address} through peering ${peer!.name}.` : `Route table ${table.name} has no peering route to ${address}. Both VPCs need one, and peering is not transitive.`)) return end('Timed out')
    }
    if (crosses && !acl(subnet.id, false, port, target.privateIp)) return end('Timed out')
    if (!arrive(target, a.privateIp, there.vpcId === subnet.vpcId ? groupsOf(a) : undefined, crosses) || (crosses && !acl(subnet.id, true, EPHEMERAL, target.privateIp))) return end('Timed out')
    return end(listens(target) ? 'Connected' : 'Connection refused')
  }

  const service = to === 'internet' ? '' : to, endpoint = s.endpoints.find(e => e.vpcId === subnet.vpcId && e.service === service)
  need(!service || [...GATEWAY_SERVICES, ...INTERFACE_SERVICES].includes(service), 'Choose a destination.')
  need(!service || port === 443, 'AWS services answer on port 443.')
  if (endpoint?.kind === 'interface') {
    const near = subnetOf(s, endpoint.subnetIds.find(id => subnetOf(s, id).az === subnet.az) ?? endpoint.subnetIds[0]), ok = allows(s, endpoint.groupId, 443, { cidr: a.privateIp + '/32', groupId: groupsOf(a) })
    say(true, `Private DNS sends ${service} requests to the interface endpoint in ${near.name}.`)
    if (!say(ok, `The endpoint’s security group ${ok ? 'allows' : 'does not allow'} port 443 from ${a.name}.`)) return end('Timed out')
    const block = aclBlock(s, subnet.id, near.id, 443)
    return end(say(!block, block || 'Network ACLs allow the request and the reply.') ? 'Connected privately, without the internet' : 'Timed out')
  }
  const leave = () => acl(subnet.id, false, port, OUTSIDE) && acl(subnet.id, true, EPHEMERAL, OUTSIDE)
  if (endpoint?.tableIds.includes(tableOf(s, subnet.id)!.id)) {
    say(true, `Route table ${tableOf(s, subnet.id)!.name} sends ${service} addresses to the gateway endpoint.`)
    return end(leave() ? 'Connected privately, without the internet' : 'Timed out')
  }
  const { table, route } = routeTo(s, subnet.id, OUTSIDE)
  if (!route) { say(false, `Route table ${table.name} has no route to the internet${service ? ' and no endpoint for ' + service : ''}.`); return end('Timed out') }
  if (!routeWorks(s, table, route)) { say(false, `The route to ${route.target} in ${table.name} is a black hole. Its target is gone or not ready.`); return end('Timed out') }
  if (route.target.startsWith('pcx-')) { say(false, 'The route goes to a peering connection. A peered VPC does not share its internet gateway or NAT gateway.'); return end('Timed out') }
  if (route.target.startsWith('igw-')) {
    say(true, `Route table ${table.name} sends internet traffic to the internet gateway.`)
    if (!say(!!a.publicIp, a.publicIp ? `The gateway maps ${a.privateIp} to ${a.publicIp}.` : `${a.name} has no public IPv4 address, so the internet gateway cannot translate its traffic.`)) return end('Timed out')
  } else {
    const nat = must(s.nats, n => n.id === route.target, 'NAT gateway not found.'), address = s.eips.find(e => e.id === nat.eipId)?.address
    say(true, `Route table ${table.name} sends internet traffic to NAT gateway ${nat.name}.`)
    if (!say(isPublic(s, nat.subnetId), isPublic(s, nat.subnetId) ? `The NAT gateway is in a public subnet and sends traffic from ${address}.` : 'The NAT gateway is in a private subnet, so it cannot reach the internet. Put it in a public subnet.')) return end('Timed out')
    const block = aclBlock(s, subnet.id, nat.subnetId, port) || [aclAllows(s, nat.subnetId, false, port, OUTSIDE), aclAllows(s, nat.subnetId, true, EPHEMERAL, OUTSIDE)].find(x => !x.ok)?.text
    if (block) { say(false, block); return end('Timed out') }
  }
  const ok = leave()
  flow(a, a.privateIp, OUTSIDE, EPHEMERAL, port, ok)
  return end(ok ? 'Connected over the internet' : 'Timed out')
}
export const setFlowLog = (s: State, vpcId: string, on: boolean, now = Date.now()): State => log({ ...s, flowLogs: [...s.flowLogs.filter(f => f.vpcId !== vpcId), ...(on ? [{ vpcId, records: [] }] : [])] }, `${on ? 'CreateFlowLogs' : 'DeleteFlowLogs'} ${vpcId}`, now)
/** Writes the records that flow logs would capture for a test. */
export function recordFlows(s: State, path: Path, now = Date.now()): State {
  const time = Math.floor(now / 1000)
  return { ...s, flowLogs: s.flowLogs.map(f => ({ ...f, records: [...path.flows.filter(x => x.vpcId === f.vpcId).map(x => `2 ${ACCOUNT} ${x.eni} ${x.src} ${x.dst} ${x.sport} ${x.dport} 6 4 240 ${time} ${time + 60} ${x.action} OK`), ...f.records].slice(0, 50) })) }
}

export function tickNetwork(s: State, now = Date.now()): State {
  return s.nats.some(n => n.state === 'pending' && now - n.since >= NAT_MS) ? { ...s, nats: s.nats.map(n => (n.state === 'pending' && now - n.since >= NAT_MS ? { ...n, state: 'available', since: now } : n)) } : s
}
