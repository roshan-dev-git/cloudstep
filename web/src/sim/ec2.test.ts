import { describe, expect, it } from 'vitest'
import { AZS, act, addRule, createKeyPair, createSecurityGroup, createSubnet, createVpc, empty, removeRule, setEgress, type State } from '../model'
import { NOTICE_MS, attachEni, bill, buyReserved, buySavingsPlan, allocateHost, changeGroups, changeType, committedShare, createEni, createFleet, createPlacement, cancelSpot, detachEni, exchangeReserved, failRack, fleetInstances, launchInstances, power, requestSpot, reserveCapacity, setShortage, spikePrice, spotPrice, type FullLaunch } from './compute'
import { connectProblem, openSession, systemLog, visitInstance } from './guest'
import { createNetwork, tracePath } from './network'
import { createImage } from './storage'
import { createRole } from './iam'
import { submit, type Host } from './shell'
import { tickAll } from './tick'

const SCRIPT = '#!/bin/bash\nyum update -y\nyum install -y httpd\nsystemctl start httpd\nsystemctl enable httpd\necho "<h1>Hello World from $(hostname -f)</h1>" > /var/www/html/index.html'
/** A VPC with public and private subnets in two zones, a key pair and an open web and SSH group. */
function base(): State {
  let s = createKeyPair(createNetwork(empty(), { name: 'app', cidr: '10.0.0.0/16', zones: 2, publicSubnets: true, privateSubnets: true, nat: 'none', s3: false }, 0), 'demo', 0)
  s = createSecurityGroup(s, s.vpcs[0].id, 'web', 0)
  const g = s.groups[0].id
  return addRule(addRule(s, g, 22, '0.0.0.0/0', 0), g, 80, '0.0.0.0/0', 0)
}
const pub = (s: State, n = 0) => s.subnets.filter(x => x.autoPublic || /public/.test(x.name))[n].id
const priv = (s: State) => s.subnets.find(x => /private/.test(x.name))!.id
const input = (s: State, more: Partial<FullLaunch> = {}): FullLaunch => ({ name: 'web', type: 't3.micro', ami: 'Amazon Linux 2023', subnetId: pub(s), allowSsh: false, allowHttp: false, count: 1, groupId: s.groups[0].id, key: 'demo', autoPublic: true, ...more })
const later = (s: State, from: number, seconds: number) => { let x = s; for (let t = 0; t <= seconds; t++) x = tickAll(x, from + t * 1000); return x }
function shellOn(state: State, id: string) {
  const box = { s: state }, host: Host = { get: () => box.s, set: n => { box.s = n }, confirm: () => true }, session = openSession(host, id)
  const type = (line: string) => { const n = session.term.lines.length; submit(session.term, session.host, line); return session.term.lines.slice(n + 1).map(l => l[0]).join('\n') || session.term.lines[session.term.lines.length - 1][0] }
  return { box, type, session }
}

describe('user data and web access', () => {
  it('runs the script once, serves the page and survives a reboot because the service is enabled', () => {
    let s = base(); s = later(launchInstances(s, input(s, { userData: SCRIPT }), 0), 0, 10)
    const i = s.instances[0]
    expect(i.web).toBe(true)
    expect(visitInstance(s, i.id)).toMatchObject({ ok: true })
    expect(visitInstance(s, i.id).html).toContain('Hello World from ip-10-0-')
    expect(systemLog(s, i)).toContain('+ yum install -y httpd')
    s = later(act(s, i.id, 'reboot', 20000), 20000, 8)
    expect(s.instances[0].web).toBe(true)
  })
  it('separates a timeout from a refused connection', () => {
    let s = base(); s = later(launchInstances(s, input(s), 0), 0, 10)
    const id = s.instances[0].id
    expect(visitInstance(s, id).detail).toMatch(/^Connection refused/)
    expect(visitInstance(removeRule(s, s.groups[0].id, { port: 80, source: '0.0.0.0/0' }), id).detail).toMatch(/^Timeout/)
  })
  it('ignores a script without a shebang and fails to install without internet access', () => {
    let s = base(); s = later(launchInstances(s, input(s, { userData: 'yum install -y httpd' }), 0), 0, 10)
    expect(s.instances[0].web).toBeFalsy()
    s = base(); s = later(launchInstances(s, input(s, { userData: SCRIPT, subnetId: priv(s), autoPublic: false }), 0), 0, 10)
    expect(s.instances[0].web).toBeFalsy()
    expect(systemLog(s, s.instances[0])).toMatch(/timed out/)
  })
  it('copies software and files into an AMI', () => {
    let s = base(); s = later(launchInstances(s, input(s, { userData: SCRIPT }), 0), 0, 10)
    s = later(createImage(s, s.instances[0].id, 'golden', 11000), 11000, 10)
    s = later(launchInstances(s, input(s, { ami: s.images[0].id, name: 'copy' }), 30000), 30000, 10)
    expect(s.instances[1].web).toBe(true)
    expect(visitInstance(s, s.instances[1].id).html).toContain('Hello World')
  })
})

describe('connecting', () => {
  it('needs the key permissions, the right user and an open port for ssh', () => {
    let s = base(); s = later(launchInstances(s, input(s), 0), 0, 10)
    const ip = s.instances[0].publicIp, { type, session } = shellOn(s, '')
    expect(type(`ssh -i demo.pem ec2-user@${ip}`)).toMatch(/UNPROTECTED/)
    type('chmod 400 demo.pem')
    expect(type(`ssh -i demo.pem ubuntu@${ip}`)).toMatch(/user name for this AMI is ec2-user/)
    type(`ssh -i demo.pem ec2-user@${ip}`)
    expect(session.at()).toBe(s.instances[0].id)
    expect(type('whoami')).toBe('ec2-user')
    expect(type('echo hi > /var/www/html/index.html')).toMatch(/Permission denied/)
    type('exit'); expect(session.at()).toBe('')
  })
  it('reaches a private instance through a bastion only', () => {
    let s = base(); s = launchInstances(launchInstances(s, input(s, { name: 'bastion' }), 0), input(s, { name: 'inside', subnetId: priv(s), autoPublic: false }), 0); s = later(s, 0, 10)
    const inside = s.instances[1]
    expect(connectProblem(s, inside.id, 'connect')).toMatch(/no public IPv4/)
    const { type, session } = shellOn(s, s.instances[0].id)
    type(`ssh -i demo.pem ec2-user@${inside.privateIp}`)
    expect(session.at()).toBe(inside.id)
  })
  it('installs and serves by hand, and forgets a service that was not enabled', () => {
    let s = base(); s = later(launchInstances(s, input(s), 0), 0, 10)
    const id = s.instances[0].id, { box, type } = shellOn(s, id)
    expect(type('yum install -y httpd')).toMatch(/Permission denied/)
    type('sudo yum install -y httpd'); type('sudo systemctl start httpd')
    expect(type('curl localhost')).toMatch(/It works/)
    s = later(act(box.s, id, 'reboot', 20000), 20000, 8)
    expect(s.instances[0].web).toBe(false)
  })
  it('answers metadata with a token and calls AWS through the role', () => {
    let s = createRole(base(), 'reader', 'ec2.amazonaws.com', ['IAMReadOnlyAccess']); s = later(launchInstances(s, input(s), 0), 0, 10)
    const id = s.instances[0].id, { box, type } = shellOn(s, id)
    expect(type('curl http://169.254.169.254/latest/meta-data/instance-id')).toMatch(/401/)
    type('TOKEN=$(curl -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")')
    expect(type('curl -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id')).toBe(id)
    expect(type('aws iam list-users')).toMatch(/Unable to locate credentials/)
    box.s = { ...box.s, instances: box.s.instances.map(i => ({ ...i, role: 'reader' })) }
    expect(type('aws iam list-users')).toMatch(/"Users"/)
    expect(type('aws s3 ls')).toMatch(/not authorized/)
    expect(box.s.session).toEqual({ kind: 'root' })
  })
  it('allows Session Manager with a role and no inbound rule', () => {
    let s = createRole(base(), 'ssm', 'ec2.amazonaws.com', ['AmazonSSMManagedInstanceCore']); s = later(launchInstances(s, input(s, { role: 'ssm' }), 0), 0, 10)
    s = { ...s, groups: s.groups.map(g => ({ ...g, rules: [] })) }
    expect(connectProblem(s, s.instances[0].id, 'session-manager')).toBe('')
    expect(connectProblem(s, s.instances[0].id, 'connect')).toMatch(/timed out/)
  })
})

describe('Spot', () => {
  it('interrupts when the price passes the maximum, after a notice', () => {
    let s = base(); const az = AZS[0]
    s = later(requestSpot(s, input(s, { type: 'm5.large' }), { max: 0.09, persistent: false, onInterrupt: 'terminate' }, 0), 0, 10)
    expect(s.instances[0]).toMatchObject({ state: 'running', spot: s.spotRequests[0].id })
    expect(spotPrice(s, 'm5.large', az, 0)).toBeLessThan(0.05)
    s = later(spikePrice(s, 'm5.large', az, 11000), 11000, 3)
    expect(s.spotRequests[0].notice).toBeTruthy(); expect(s.instances[0].state).toBe('running')
    s = later(s, 15000, NOTICE_MS / 1000 + 12)
    expect(s.instances[0].state).toBe('terminated'); expect(s.spotRequests[0].state).toBe('closed')
  })
  it('replaces an instance until a persistent request is cancelled', () => {
    let s = base(); s = later(requestSpot(s, input(s), { persistent: true, onInterrupt: 'terminate' }, 0), 0, 10)
    s = later(act(s, s.instances[0].id, 'terminate', 11000), 11000, 20)
    expect(s.instances.filter(i => i.state === 'running')).toHaveLength(1)
    s = cancelSpot(s, s.spotRequests[0].id, 32000)
    const id = s.instances.find(i => i.state === 'running')!.id
    s = later(s, 33000, 3); expect(s.instances.find(i => i.id === id)!.state).toBe('running')
    s = later(act(s, id, 'terminate', 37000), 37000, 20)
    expect(s.instances.some(i => i.state === 'running')).toBe(false)
  })
  it('fills a fleet with an On-Demand base and respects the maximum cost', () => {
    let s = base(); const { subnetId: _, type: __, ...rest } = input(s), launch = { ...rest, type: '', subnetId: '' }
    const pools = ['m5.large', 'c5.large'].flatMap(type => [pub(s), pub(s, 1)].map(subnetId => ({ type, subnetId })))
    s = later(createFleet(s, { name: 'batch', target: 5, onDemand: 1, strategy: 'diversified', pools, maxTotal: 1, launch }, 0), 0, 12)
    expect(fleetInstances(s, s.fleets[0].id)).toHaveLength(5)
    expect(new Set(fleetInstances(s, s.fleets[0].id).filter(i => i.spot).map(i => i.type + i.subnetId)).size).toBe(4)
    let t = base(); t = later(createFleet(t, { name: 'small', target: 10, onDemand: 0, strategy: 'lowestPrice', pools: pools.map((p, n) => ({ ...p, subnetId: pub(t, n % 2) })), maxTotal: 0.1, launch: { ...launch, groupId: t.groups[0].id } }, 0), 0, 12)
    expect(fleetInstances(t, t.fleets[0].id).length).toBeLessThan(5); expect(t.fleets[0].note).toMatch(/maximum/)
  })
})

describe('placement, hosts and capacity', () => {
  it('enforces each strategy', () => {
    let s = createPlacement(createPlacement(createPlacement(base(), 'fast', 'cluster', 0), 'safe', 'spread', 0), 'kafka', 'partition', 3)
    const [c, sp, pa] = s.placements.map(p => p.id)
    expect(() => launchInstances(s, input(s, { placement: c }), 0)).toThrow(/burstable/)
    s = launchInstances(s, input(s, { placement: c, type: 'c5.large' }), 0)
    expect(() => launchInstances(s, input(s, { placement: c, type: 'c5.large', subnetId: pub(s, 1) }), 0)).toThrow(/one Availability Zone/)
    s = launchInstances(s, input(s, { placement: sp, count: 7 }), 0)
    expect(new Set(s.instances.filter(i => i.placement === sp).map(i => i.rack)).size).toBe(7)
    expect(() => launchInstances(s, input(s, { placement: sp }), 0)).toThrow(/at most 7/)
    s = later(launchInstances(s, input(s, { placement: pa, count: 6 }), 0), 0, 10)
    s = failRack(s, s.instances.find(i => i.placement === pa)!.rack!)
    expect(s.instances.filter(i => i.impaired)).toHaveLength(2)
    const bad = s.instances.find(i => i.impaired)!
    expect(tracePath(s, 'internet', bad.id, 22).ok).toBe(false)
    s = later(act(s, bad.id, 'stop', 20000), 20000, 9); s = later(power(s, bad.id, 'start', 30000), 30000, 9)
    expect(s.instances.find(i => i.id === bad.id)!.impaired).toBeUndefined()
  })
  it('keeps room for reserved capacity during a shortage', () => {
    let s = reserveCapacity(base(), 't3.micro', AZS[0], 1)
    s = setShortage(s, AZS[0])
    expect(() => launchInstances(s, input(s, { type: 't3.small' }), 0)).toThrow(/InsufficientInstanceCapacity/)
    s = launchInstances(s, input(s), 0)
    expect(() => launchInstances(s, input(s), 0)).toThrow(/InsufficientInstanceCapacity/)
    let h = allocateHost(base(), 'm5', AZS[0])
    expect(() => launchInstances(h, input(h, { tenancy: 'host', hostId: h.hosts[0].id }), 0)).toThrow(/m5 family/)
    h = launchInstances(h, input(h, { type: 'm5.8xlarge', tenancy: 'host', hostId: h.hosts[0].id, count: 3 }), 0)
    expect(() => launchInstances(h, input(h, { type: 'm5.large', tenancy: 'host', hostId: h.hosts[0].id }), 0)).toThrow(/InsufficientHostCapacity/)
  })
})

describe('changes, interfaces and cost', () => {
  it('hibernates only when it was set up at launch, and keeps memory', () => {
    let s = base()
    expect(() => launchInstances(s, input(s, { hibernation: true }), 0)).toThrow(/encrypted/)
    expect(() => launchInstances(s, input(s, { hibernation: true, root: { encrypted: true }, type: 'r5.16xlarge' }), 0)).toThrow(/150/)
    s = later(launchInstances(s, input(s, { hibernation: true, root: { encrypted: true }, userData: SCRIPT }), 0), 0, 10)
    const { id, guest } = s.instances[0]
    s = later(power(s, id, 'hibernate', 20000), 20000, 9)
    expect(s.instances[0]).toMatchObject({ state: 'stopped', hibernated: true })
    s = later(power(s, id, 'start', 40000), 40000, 10)
    expect(s.instances[0].hibernated).toBeUndefined(); expect(s.instances[0].guest!.up).toBe(guest!.up)
  })
  it('changes the type of a stopped instance only', () => {
    let s = base(); s = later(launchInstances(s, input(s), 0), 0, 10); const id = s.instances[0].id
    expect(() => changeType(s, id, 't3.small')).toThrow(/stop the instance/)
    s = later(act(s, id, 'stop', 11000), 11000, 9)
    expect(changeType(s, id, 't3.small').instances[0].type).toBe('t3.small')
  })
  it('adds up several security groups and honours outbound rules', () => {
    let s = base(); s = later(launchInstances(s, input(s), 0), 0, 10); const id = s.instances[0].id
    s = createSecurityGroup(s, s.vpcs[0].id, 'ssh-only'); s = addRule(s, s.groups[1].id, 443, '0.0.0.0/0')
    expect(tracePath(s, 'internet', id, 443).ok).toBe(false)
    s = changeGroups(s, id, [s.groups[0].id, s.groups[1].id])
    expect(tracePath(s, 'internet', id, 443).ok).toBe(true)
    expect(tracePath(s, id, 'internet', 443).ok).toBe(true)
    s = setEgress(setEgress(s, s.groups[0].id, []), s.groups[1].id, [{ port: 80, source: '0.0.0.0/0' }])
    expect(tracePath(s, id, 'internet', 443).ok).toBe(false); expect(tracePath(s, id, 'internet', 80).ok).toBe(true)
  })
  it('moves an interface between instances in one zone, with the same address', () => {
    let s = base(); s = launchInstances(launchInstances(s, input(s, { count: 2, name: 'a' }), 0), input(s, { name: 'far', subnetId: pub(s, 1) }), 0); s = later(s, 0, 10)
    s = createEni(s, 'float', pub(s), s.groups[0].id); const { id, ip } = s.enis[0]
    s = attachEni(s, id, s.instances[0].id)
    expect(() => attachEni(s, id, s.instances[1].id)).toThrow(/detach/)
    s = attachEni(detachEni(s, id), id, s.instances[1].id)
    expect(s.enis[0]).toMatchObject({ ip, instanceId: s.instances[1].id })
    expect(() => attachEni(detachEni(s, id), id, s.instances[2].id)).toThrow(/Availability Zone/)
  })
  it('applies reservations and savings plans to the bill', () => {
    let s = base(); s = later(launchInstances(s, input(s, { type: 'm5.large', count: 2 }), 0), 0, 10)
    const compute = (x: State) => bill(x, 11000).lines.filter(l => !['ebs', 'ipv4'].includes(l.key)).reduce((n, l) => n + l.hourly, 0)
    expect(compute(s)).toBeCloseTo(0.192, 3)
    const ri = buyReserved(s, { type: 'm5.large', count: 1, years: 3, payment: 'all', convertible: false })
    expect(compute(ri)).toBeCloseTo(0.096 + 0.096 * 0.37, 3)
    expect(() => exchangeReserved(ri, ri.reserved[0].id, 'm5.2xlarge')).toThrow(/Convertible/)
    const sp = buySavingsPlan(s, { family: 'm5', commit: 0.192 * committedShare(false, 1, 'none'), years: 1, payment: 'none' })
    expect(compute(sp)).toBeCloseTo(0.192 * 0.62, 3)
  })
  it('keeps custom subnets working for a plain VPC', () => { let s = createVpc(empty(), 'v', '10.0.0.0/16'); s = createSubnet(s, s.vpcs[0].id, 'a', '10.0.0.0/24', AZS[0]); expect(launchInstances(s, { ...input(base()), subnetId: s.subnets[0].id, groupId: undefined, key: undefined }, 0).instances).toHaveLength(1) })
})
