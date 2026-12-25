import { describe, expect, it } from 'vitest'
import { act, addRule, createSecurityGroup, createSubnet, createVpc, deleteSecurityGroup, empty, launch, type State } from '../model'
import * as lb from './balancing'
import * as net from './network'
import { tickAll } from './tick'

const wait = (s: State, from: number, to: number) => { for (let t = from; t <= to; t += 1000) s = tickAll(s, t); return s }
/** One public and one private subnet per zone, with one instance in each of the first zone's subnets. */
function build(nat: 'none' | 'one' | 'each' = 'one', s3 = true): State {
  let s = net.createNetwork(empty(), { name: 'p', cidr: '10.0.0.0/16', zones: 2, publicSubnets: true, privateSubnets: true, nat, s3 }, 0)
  s = createSecurityGroup(s, s.vpcs[0].id, 'web', 0)
  s = addRule(addRule(s, s.groups[0].id, 80, '0.0.0.0/0'), s.groups[0].id, 443, '10.0.0.0/16')
  return wait(add(add(s, 0, 'pub'), 2, 'priv'), 0, 12000)
}
const add = (s: State, subnet: number, name: string, extra = {}) => launch(s, { name, type: 't3.micro', ami: 'Amazon Linux 2023', subnetId: s.subnets[subnet].id, allowSsh: false, allowHttp: false, count: 1, groupId: s.groups.find(g => g.vpcId === s.subnets[subnet].vpcId)!.id, web: true, ...extra }, 0)
const id = (s: State, name: string) => s.instances.find(i => i.name === name)!.id
const trace = (s: State, from: string, to: string, port = 80) => net.tracePath(s, s.instances.some(i => i.name === from) ? id(s, from) : from, s.instances.some(i => i.name === to) ? id(s, to) : to, port)
const why = (p: net.Path) => p.steps.filter(x => !x.ok).map(x => x.text).join(' ')

describe('VPC networking', () => {
  it('builds a network whose public and private subnets behave differently', () => {
    const s = build()
    expect(s.subnets.map(n => net.isPublic(s, n.id))).toEqual([true, true, false, false])
    expect(s.subnets.map(n => n.cidr)).toEqual(['10.0.0.0/20', '10.0.16.0/20', '10.0.128.0/20', '10.0.144.0/20'])
    expect(s.instances.map(i => !!i.publicIp)).toEqual([true, false])
    expect(trace(s, 'internet', 'pub').summary).toBe('Connected')
    expect(why(trace(s, 'internet', 'priv'))).toMatch(/no public IPv4/)
    expect(trace(s, 'priv', 'internet', 443)).toMatchObject({ ok: true })
    expect(trace(s, 'priv', 's3', 443).summary).toMatch(/privately/)
    expect(net.createNetwork(empty(), { name: 'p', cidr: '10.0.0.0/16', zones: 3, publicSubnets: true, privateSubnets: true, nat: 'each', s3: false }, 0).nats).toHaveLength(3)
  })
  it('needs a gateway, a route and a public address to reach the internet', () => {
    let s = createVpc(empty(), 'v', '10.0.0.0/16', 0)
    const vpc = s.vpcs[0].id, table = s.routeTables[0].id
    s = createSecurityGroup(createSubnet(s, vpc, 'a', '10.0.1.0/24', 'ap-south-1a', 0), vpc, 'web', 0)
    s = wait(add(s, 0, 'one'), 0, 10000)
    expect(why(trace(s, 'one', 'internet'))).toMatch(/no route/)
    s = net.createInternetGateway(s, 'igw', 0)
    expect(() => net.addRoute(s, table, '0.0.0.0/0', s.igws[0].id)).toThrow(/target/)
    s = net.addRoute(net.attachInternetGateway(s, s.igws[0].id, vpc), table, '0.0.0.0/0', s.igws[0].id)
    expect(why(trace(s, 'one', 'internet'))).toMatch(/no public IPv4/)
    s = net.allocateAddress(s)
    s = net.associateAddress(s, s.eips[0].id, id(s, 'one'))
    expect(trace(s, 'one', 'internet').ok).toBe(true)
    expect(() => net.detachInternetGateway(s, s.igws[0].id)).toThrow(/mapped public/)
    expect(() => net.deleteVpc(s, vpc)).toThrow(/one/)
  })
  it('keeps an Elastic IP across a stop and frees it on termination', () => {
    let s = net.allocateAddress(build())
    const eip = s.eips[s.eips.length - 1]
    s = net.associateAddress(s, eip.id, id(s, 'pub'))
    s = wait(act(s, id(s, 'pub'), 'stop', 13000), 13000, 25000)
    expect(s.instances[0]).toMatchObject({ state: 'stopped', publicIp: eip.address })
    s = wait(act(s, id(s, 'pub'), 'start', 26000), 26000, 38000)
    expect(s.instances[0]).toMatchObject({ state: 'running', publicIp: eip.address })
    s = wait(act(s, id(s, 'pub'), 'terminate', 40000), 40000, 52000)
    expect(s.eips.find(e => e.id === eip.id)!.usedBy).toBe('')
    for (let n = s.eips.length; n < 5; n++) s = net.allocateAddress(s)
    expect(() => net.allocateAddress(s)).toThrow(/AddressLimitExceeded/)
  })
  it('shows a black hole when the NAT gateway is gone', () => {
    let s = build('one', false)
    s = net.deleteNat(s, s.nats[0].id)
    expect(s.eips[0].usedBy).toBe('')
    expect(why(trace(s, 'priv', 'internet'))).toMatch(/black hole/)
  })
  it('applies network ACLs statelessly and in number order', () => {
    let s = build()
    s = net.createAcl(s, s.vpcs[0].id, 'strict')
    const acl = s.acls[1].id, rule = (number: number, inbound: boolean, from: number, to: number, allow = true) => { s = net.addAclRule(s, acl, { number, inbound, from, to, cidr: '0.0.0.0/0', allow }) }
    s = net.setFlowLog(net.associateAcl(s, acl, s.subnets[0].id), s.vpcs[0].id, true)
    expect(why(trace(s, 'internet', 'pub'))).toMatch(/inbound rule \* denies port 80/)
    rule(100, true, 80, 80)
    expect(why(trace(s, 'internet', 'pub'))).toMatch(/outbound rule \* denies reply/)
    s = net.recordFlows(s, trace(s, 'internet', 'pub'), 0)
    expect(s.flowLogs[0].records.map(r => r.split(' ')[12])).toEqual(['ACCEPT', 'REJECT'])
    rule(100, false, 1024, 65535)
    expect(trace(s, 'internet', 'pub').ok).toBe(true)
    rule(90, true, 80, 80, false)
    expect(why(trace(s, 'internet', 'pub'))).toMatch(/rule 90 denies/)
    expect(() => rule(90, true, 1, 2)).toThrow(/taken/)
    expect(() => net.deleteAcl(s, acl)).toThrow(/associations/)
  })
  it('peers two VPCs with routes on both sides, not transitively', () => {
    let s = build()
    s = createVpc(s, 'data', '10.1.0.0/16', 0); s = createVpc(s, 'far', '10.2.0.0/16', 0); s = createVpc(s, 'clash', '10.0.0.0/20', 0)
    const [a, b, c, clash] = s.vpcs.map(v => v.id), main = (v: string) => s.routeTables.find(t => t.main && t.vpcId === v)!.id
    s = createSecurityGroup(createSubnet(s, b, 'db', '10.1.1.0/24', 'ap-south-1a', 0), b, 'db', 0)
    s = addRule(s, s.groups[1].id, 80, '10.0.0.0/16')
    s = wait(add(s, 4, 'db'), 12000, 24000)
    expect(() => net.createPeering(s, 'x', a, clash)).toThrow(/overlap/)
    s = net.createPeering(net.createPeering(s, 'ab', a, b), 'bc', b, c)
    const table = net.tableOf(s, s.subnets[0].id)!.id, [ab, bc] = s.peerings.map(p => p.id)
    expect(() => net.addRoute(s, table, '10.1.0.0/16', ab)).toThrow(/active/)
    s = net.acceptPeering(net.acceptPeering(s, ab), bc)
    s = net.addRoute(s, table, '10.1.0.0/16', ab)
    expect(why(trace(s, 'pub', 'db'))).toMatch(/Both VPCs/)
    s = net.addRoute(s, main(b), '10.0.0.0/16', ab)
    expect(trace(s, 'pub', 'db').ok).toBe(true)
    s = net.addRoute(s, main(b), '0.0.0.0/0', ab)
    expect(why(trace(s, 'db', 'internet'))).toMatch(/does not share/)
  })
  it('checks the security group of an interface endpoint', () => {
    let s = build('none', false)
    expect(why(trace(s, 'priv', 'sqs', 443))).toMatch(/no endpoint/)
    s = net.createEndpoint(s, { vpcId: s.vpcs[0].id, service: 'sqs', tableIds: [], subnetIds: [s.subnets[2].id], groupId: s.groups[0].id })
    expect(trace(s, 'priv', 'sqs', 443).summary).toMatch(/privately/)
    s = { ...s, groups: s.groups.map(g => ({ ...g, rules: [] })) }
    expect(why(trace(s, 'priv', 'sqs', 443))).toMatch(/does not allow/)
  })
  it('protects resources in use and removes the rest with the VPC', () => {
    let s = build()
    expect(() => net.deleteSubnet(s, s.subnets[0].id)).toThrow(/DependencyViolation/)
    expect(() => net.deleteVpc(s, s.vpcs[0].id)).toThrow(/pub, p-nat-public1, priv/)
    s = net.deleteNat(s, s.nats[0].id)
    for (const n of ['pub', 'priv']) s = act(s, id(s, n), 'terminate', 13000)
    s = net.deleteVpc(wait(s, 13000, 25000), s.vpcs[0].id)
    expect([s.vpcs, s.subnets, s.igws, s.routeTables, s.acls, s.endpoints, s.groups].map(x => x.length)).toEqual([0, 0, 0, 0, 0, 0, 0])
  })
  it('refuses an internet-facing load balancer without a gateway and explains private subnets', () => {
    let s = build()
    s = lb.createTargetGroup(s, { name: 'tg', vpcId: s.vpcs[0].id, protocol: 'HTTP', port: 80, path: '/' }, 0)
    const make = (state: State, from: number) => lb.createLoadBalancer(state, { name: 'web', type: 'application', scheme: 'internet-facing', subnetIds: state.subnets.slice(from, from + 2).map(n => n.id), groupId: state.groups[0].id, targetGroupId: state.targetGroups[0].id }, 0)
    expect(() => make({ ...s, igws: [] }, 0)).toThrow(/internet gateway/)
    const send = (from: number) => { const x = wait(make(lb.registerTarget(s, s.targetGroups[0].id, id(s, 'priv'), 0), from), 0, 30000); return JSON.stringify(lb.sendRequests(x, x.loadBalancers[0].id, { port: 80, host: 'x.example.com', path: '/', count: 4, client: 'a' }, 30000)) }
    expect(send(0)).toMatch(/200/)
    expect(send(2)).toMatch(/no working route to an internet gateway/)
  })
  it('keeps networks from older saved data public, once', () => {
    const old = createVpc(empty(), 'old', '10.0.0.0/16', 0)
    const s = net.upgrade({ ...createSubnet(old, old.vpcs[0].id, 'a', '10.0.1.0/24', 'ap-south-1a', 0), routeTables: [], acls: [] })
    expect([net.isPublic(s, s.subnets[0].id), s.subnets[0].autoPublic, s.acls.length]).toEqual([true, true, 1])
    expect(net.upgrade(s)).toBe(s)
    expect(net.isPublic(old, 'missing')).toBe(false)
  })
})

describe('gateways from other pages', () => {
  const item = (kind: string, d: object, id = kind + '-1') => ({ id, kind, name: kind, created: 0, state: 'active', logs: [], d }) as any
  const two = () => {
    let s = wait(net.createNetwork(empty(), { name: 'a', cidr: '10.0.0.0/16', zones: 1, publicSubnets: true, privateSubnets: true, nat: 'one', s3: false }, 0), 0, 9000)
    s = net.createNetwork(s, { name: 'b', cidr: '10.1.0.0/16', zones: 1, publicSubnets: false, privateSubnets: true, nat: 'none', s3: false }, 0)
    s = createSecurityGroup(createSecurityGroup(s, s.vpcs[0].id, 'x', 0), s.vpcs[1].id, 'y', 0)
    s = { ...s, groups: s.groups.map(g => (g.isDefault ? g : { ...g, rules: [{ port: 80, source: '10.0.0.0/8' }, { port: 80, source: '192.168.0.0/24' }] })) }
    const go = (t: State, name: string, subnet: number, g: number) => launch(t, { name, type: 't3.micro', ami: 'Amazon Linux 2023', subnetId: t.subnets[subnet].id, allowSsh: false, allowHttp: false, count: 1, groupId: t.groups[g].id, web: true }, 0)
    return wait(go(go(s, 'one', 1, 0), 'two', 2, 1), 0, 12000)
  }
  it('routes between VPCs and to a shared NAT through a transit gateway', () => {
    let s = two(); const [a, b] = s.vpcs.map(v => v.id), ta = net.tableOf(s, s.subnets[1].id)!.id, tb = net.tableOf(s, s.subnets[2].id)!.id
    expect(() => net.addRoute(s, tb, '10.0.0.0/16', 'tgw-1')).toThrow(/target/)
    s = { ...s, items: [item('tgw', { links: `${a},${b}`, isolated: '' })] }
    expect(trace(s, 'one', 'two').ok).toBe(false)
    s = net.addRoute(net.addRoute(s, ta, '10.1.0.0/16', 'tgw-1', 0), tb, '10.0.0.0/16', 'tgw-1', 0)
    expect(trace(s, 'one', 'two').summary).toBe('Connected')
    s = net.addRoute(s, tb, '0.0.0.0/0', 'tgw-1', 0)
    expect(trace(s, 'two', 'internet', 443).steps.at(-1)!.text).toMatch(/egress VPC/)
    s = { ...s, items: [{ ...s.items[0], d: { ...s.items[0].d, egress: a } }] }
    expect(trace(s, 'two', 'internet', 443).ok).toBe(true)
    expect(trace({ ...s, items: [{ ...s.items[0], d: { ...s.items[0].d, isolated: b } }] }, 'one', 'two').ok).toBe(false)
  })
  it('reaches a VPC from the office only with a route back', () => {
    let s = two(); const vpn = (d: object) => item('vpn', { vpc: s.vpcs[1].id, cidr: '192.168.0.0/24', propagate: false, tunnels: ['UP', 'UP'], ...d })
    s = { ...s, items: [vpn({})] }
    expect(trace(s, 'office:192.168.0.0/24', 'two').steps.at(-1)!.text).toMatch(/propagation/)
    s = { ...s, items: [vpn({ propagate: true })] }
    expect(trace(s, 'office:192.168.0.0/24', 'two').summary).toBe('Connected')
    expect(trace({ ...s, items: [vpn({ propagate: true, tunnels: ['DOWN', 'DOWN'] })] }, 'office:192.168.0.0/24', 'two').ok).toBe(false)
  })
  it('gives IPv6 addresses and blocks inbound traffic at an egress-only gateway', () => {
    let s = two(); const i = s.instances[0], vpc = s.vpcs[0].id, table = net.tableOf(s, i.subnetId)!.id
    expect(net.ipv6Of(s, i)).toBe('')
    s = { ...s, items: [item('ipv6', { vpc, block: '2406:da1a:1:100::/56' })] }
    s = net.addRoute(s, table, '::/0', net.eigwOf(vpc), 0)
    expect(net.ipv6Of(s, i)).toMatch(/^2406:da1a:1:100::/)
    expect(net.traceIpv6(s, i.id, false, 443).ok).toBe(true)
    expect(net.traceIpv6(s, i.id, true, 80).steps.at(-1)!.text).toMatch(/nothing in/)
  })
  it('protects the default security group and applies endpoint policies', () => {
    let s = two(); const group = s.groups.find(g => g.isDefault)!
    expect(() => deleteSecurityGroup(s, group.id)).toThrow(/default/)
    const i = s.instances[1], table = net.tableOf(s, i.subnetId)!.id
    s = net.createEndpoint(s, { vpcId: s.vpcs[1].id, service: 's3', tableIds: [table], subnetIds: [], groupId: '' }, 0)
    expect(net.endpointBlocks(s, i.id, 's3', 's3:PutObject', 'arn:aws:s3:::x/y')).toBe('')
    s = net.setEndpointPolicy(s, s.endpoints[0].id, '{"Statement":[{"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"*"}]}', 0)
    expect(net.endpointBlocks(s, i.id, 's3', 's3:PutObject', 'arn:aws:s3:::x/y')).toMatch(/does not allow/)
  })
})
