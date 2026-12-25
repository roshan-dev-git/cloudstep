import { describe, expect, it } from 'vitest'
import { act, addRule, createSecurityGroup, createSubnet, createVpc, empty, launch, tick, type State } from '../model'
import { tickAll } from './tick'
import * as net from './network'
import * as iam from './iam'
import * as st from './storage'
import * as lb from './balancing'
import * as rds from './rds'
import * as dns from './dns'
import { LABS, execute, newTerm, submit, type Host } from './shell'
import { scenarios } from '../data/workflows'

const last = <T,>(x: T[]) => x[x.length - 1]
/** Runs the one-second clock between two moments. */
function wait(s: State, from: number, to: number) { for (let t = from; t <= to; t += 1000) s = tickAll(s, t); return s }
function network(): State {
  let s = createVpc(empty(), 'v', '10.0.0.0/16', 0)
  const id = s.vpcs[0].id
  s = createSubnet(s, id, 'a', '10.0.1.0/24', 'ap-south-1a', 0)
  s = createSubnet(s, id, 'b', '10.0.2.0/24', 'ap-south-1b', 0)
  s = net.createInternetGateway(s, 'igw', 0)
  s = net.addRoute(net.attachInternetGateway(s, s.igws[0].id, id, 0), s.routeTables[0].id, '0.0.0.0/0', s.igws[0].id, 0)
  s = createSecurityGroup(s, id, 'lb', 0)
  s = createSecurityGroup(s, id, 'web', 0)
  return s
}
const start = (s: State, subnet: number, extra = {}, now = 0) => launch(s, { name: 'web', type: 't3.micro', ami: 'Amazon Linux 2023', subnetId: s.subnets[subnet].id, allowSsh: false, allowHttp: false, count: 1, groupId: s.groups[1].id, web: true, ...extra }, now)

describe('IAM sessions and access keys', () => {
  it('signs in with MFA, enforces policies and expires', () => {
    let s = iam.updateUser(iam.createUser(empty(), 'dev', true, 0), 'dev', { mfa: true, policies: ['AmazonS3ReadOnlyAccess'] }, 0)
    const password = s.users[0].password!
    expect(() => iam.signIn(s, iam.ACCOUNT, 'dev', 'wrong', '', 0)).toThrow(/incorrect/)
    expect(() => iam.signIn(s, iam.ACCOUNT, 'dev', password, '', 0)).toThrow(/MFA/)
    s = iam.signIn(s, iam.ACCOUNT, 'dev', password, iam.mfaCode('dev', 0), 0)
    expect(() => iam.authorize(s, 's3:GetObject')).not.toThrow()
    expect(() => iam.authorize(s, 's3:DeleteObject')).toThrow(/not authorized to perform: s3:DeleteObject/)
    expect(tickAll(s, 13 * 3600000).session).toBeNull()
  })
  it('switches roles only with trust and sts:AssumeRole', () => {
    let s = iam.createUser(empty(), 'dev', true, 0)
    s = iam.createRole(iam.createRole(s, 'admin', iam.THIS_ACCOUNT, ['AmazonEC2FullAccess'], 0), 'app', 'ec2.amazonaws.com', [], 0)
    expect(() => iam.switchRole(s, 'admin', 0)).toThrow(/root/)
    s = iam.signIn(s, iam.ACCOUNT, 'dev', s.users[0].password!, '', 0)
    expect(() => iam.switchRole(s, 'admin', 0)).toThrow(/sts:AssumeRole/)
    s = iam.createPolicyJson(s, 'assume', JSON.stringify({ Version: '2012-10-17', Statement: { Effect: 'Allow', Action: 'sts:AssumeRole', Resource: iam.roleArn('admin') } }), 0)
    s = iam.updateUser(s, 'dev', { policies: ['assume'] }, 0)
    expect(() => iam.switchRole(s, 'app', 0)).toThrow(/trust policy/)
    s = iam.switchRole(s, 'admin', 0)
    expect(iam.decide(s, s.session, 'ec2:RunInstances').allowed).toBe(true)
    expect(iam.decide(s, s.session, 's3:GetObject').allowed).toBe(false)
    expect(tickAll(s, 3700000).session).toMatchObject({ kind: 'user', name: 'dev' })
  })
  it('evaluates resources and MFA conditions, and rejects what it cannot evaluate', () => {
    let s = iam.createUser(empty(), 'dev', false, 0)
    s = iam.createPolicyJson(s, 'p', JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:*', Resource: 'arn:aws:s3:::logs/*' }, { Effect: 'Deny', Action: 's3:DeleteObject', Resource: '*', Condition: { BoolIfExists: { 'aws:MultiFactorAuthPresent': 'false' } } }] }), 0)
    s = iam.updateUser(s, 'dev', { policies: ['p'] }, 0)
    expect(iam.evaluate(s, 'dev', 's3:GetObject', 'arn:aws:s3:::logs/a').allowed).toBe(true)
    expect(iam.evaluate(s, 'dev', 's3:GetObject', 'arn:aws:s3:::other/a').allowed).toBe(false)
    expect(iam.evaluate(s, 'dev', 's3:DeleteObject', 'arn:aws:s3:::logs/a', false).allowed).toBe(false)
    expect(iam.evaluate(s, 'dev', 's3:DeleteObject', 'arn:aws:s3:::logs/a', true).allowed).toBe(true)
    expect(() => iam.parsePolicy('{"Version":"2012-10-17","Statement":[{"Effect":"Allow","NotPrincipal":"*","Action":"s3:*","Resource":"*"}]}')).toThrow(/NotPrincipal/)
    expect(() => iam.parsePolicy('{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:*","Resource":"*","Condition":{"IpMatches":{"aws:SourceIp":"1.2.3.4/32"}}}]}')).toThrow(/not a condition operator/)
  })
  it('applies NotAction, conditions, permissions boundaries and SCPs to users', () => {
    let s = iam.createUser(empty(), 'dev', false, 0)
    const add = (name: string, statement: object) => { s = iam.createPolicyJson(s, name, JSON.stringify({ Version: '2012-10-17', Statement: [statement] }), 0) }
    add('office', { Effect: 'Allow', NotAction: 'iam:*', Resource: '*', Condition: { IpAddress: { 'aws:SourceIp': '203.0.113.0/24' } } })
    add('limit', { Effect: 'Allow', Action: ['s3:*', 'ec2:*'], Resource: '*' })
    s = iam.updateUser(s, 'dev', { policies: ['office'] }, 0)
    expect(iam.evaluate(s, 'dev', 'sqs:SendMessage').allowed).toBe(true)
    expect(iam.evaluate(s, 'dev', 'iam:CreateUser').allowed).toBe(false)
    expect(iam.evaluate(s, 'dev', 's3:GetObject', '*', false, { 'aws:SourceIp': '198.51.100.1' }).allowed).toBe(false)
    s = iam.updateUser(s, 'dev', { boundary: 'limit' }, 0)
    expect(iam.evaluate(s, 'dev', 'sqs:SendMessage').reason).toMatch(/boundary/)
    expect(() => iam.deletePolicy(s, 'limit', 0)).toThrow(/DeleteConflict/)
    s = { ...s, items: [{ id: 'self', kind: 'org-self', name: 'this-account', created: 0, state: 'active', logs: [], d: { scps: ['full', 'small'], ou: '' } }] }
    const root = { kind: 'root', name: 'root' } as any
    expect(iam.decide(s, root, 'ec2:RunInstances', '*', { 'ec2:InstanceType': 'm5.large' }).reason).toMatch(/SCP/)
    expect(iam.decide(s, root, 'ec2:RunInstances', '*', { 'ec2:InstanceType': 't3.micro' }).allowed).toBe(true)
  })
  it('limits, checks and disables access keys', () => {
    let s = iam.createUser(empty(), 'cli', false, 0)
    const a = iam.createAccessKey(s, 'cli', 0)
    expect(JSON.stringify(a.state)).not.toContain(a.secret)
    s = iam.createAccessKey(a.state, 'cli', 0).state
    expect(() => iam.createAccessKey(s, 'cli', 0)).toThrow(/two access keys/)
    expect(iam.keyIdentity(s, a.id, a.secret)).toMatchObject({ name: 'cli' })
    expect(() => iam.keyIdentity(s, a.id, 'simulated-x')).toThrow(/Signature/)
    expect(() => iam.deleteAccessKey(s, a.id)).toThrow(/Deactivate/)
    s = iam.setKeyActive(s, a.id, false)
    expect(() => iam.keyIdentity(s, a.id, a.secret)).toThrow(/InvalidClientTokenId/)
    expect(() => iam.deleteUser(s, 'cli')).toThrow(/access keys/)
  })
  it('makes passwords that satisfy the policy', () => {
    const p = { length: 20, upper: true, lower: true, number: true, symbol: true, expireDays: 1 }
    const s = iam.createUser(iam.setPasswordPolicy(empty(), p, 0), 'u', true, 0)
    expect(iam.passwordProblems(p, s.users[0].password!)).toEqual([])
    expect(() => iam.signIn(s, iam.ACCOUNT, 'u', s.users[0].password!, '', 2 * 86400000)).toThrow(/expired/)
  })
})

describe('EC2 storage', () => {
  const vol = { name: 'd', type: 'gp3' as const, size: 10, iops: 3000, az: 'ap-south-1a', encrypted: false, multiAttach: false }
  it('keeps volumes in their zone and follows delete on termination', () => {
    let s = tick(start(start(network(), 0), 1), 8000)
    const [a, b] = s.instances
    s = wait(st.createVolume(s, vol, 8000), 8000, 13000)
    const id = last(s.volumes).id
    expect(() => st.attachVolume(s, id, b.id)).toThrow(/ZoneMismatch/)
    s = st.attachVolume(s, id, a.id, 13000)
    expect(() => st.deleteVolume(s, id)).toThrow(/InUse/)
    s = wait(act(s, a.id, 'terminate', 14000), 14000, 23000)
    expect(s.volumes.find(v => v.id === id)).toMatchObject({ state: 'available', attachments: [] })
    expect(s.volumes.filter(v => v.name === 'web-root')).toHaveLength(1)
  })
  it('checks type limits and Multi-Attach', () => {
    expect(() => st.checkVolume('st1', 100, 0)).toThrow(/125/)
    expect(() => st.checkVolume('io1', 10, 1000)).toThrow(/100 to 500/)
    expect(st.checkVolume('gp2', 1000, 0)).toBe(3000)
    expect(() => st.createVolume(empty(), { ...vol, multiAttach: true })).toThrow(/io1 or io2/)
    let s = tick(start(start(network(), 0), 0), 8000)
    s = wait(st.createVolume(s, { ...vol, type: 'io2', multiAttach: true }, 8000), 8000, 13000)
    for (const i of s.instances) s = st.attachVolume(s, last(s.volumes).id, i.id)
    expect(last(s.volumes).attachments).toHaveLength(2)
    expect(() => st.modifyVolume(s, last(s.volumes).id, 'io2', 5, 1000)).toThrow(/only grow/)
  })
  it('encrypts through a snapshot copy, archives, and recovers from the recycle bin', () => {
    let s = wait(st.createVolume(empty(), vol, 0), 0, 5000)
    s = wait(st.createSnapshot(s, s.volumes[0].id, 'x', 5000), 5000, 14000)
    s = wait(st.copySnapshot(s, s.snapshots[0].id, true, 14000), 14000, 23000)
    s = st.createVolume(s, { ...vol, az: 'ap-south-1b', snapshotId: s.snapshots[1].id }, 23000)
    expect(last(s.volumes)).toMatchObject({ encrypted: true, az: 'ap-south-1b' })
    s = st.archiveSnapshot(s, s.snapshots[0].id, 23000)
    expect(() => st.createVolume(s, { ...vol, snapshotId: s.snapshots[0].id })).toThrow(/archive/)
    s = wait(st.restoreTier(s, s.snapshots[0].id, 24000), 24000, 40000)
    expect(s.snapshots[0].tier).toBe('standard')
    s = st.deleteSnapshot(st.setRecycleBin(s, 7), s.snapshots[0].id, 40000)
    expect(s.snapshots[0].deleted).toBe(40000)
    expect(st.recoverSnapshot(s, s.snapshots[0].id).snapshots[0].deleted).toBeUndefined()
    expect(tickAll(s, 40000 + 8 * 86400000).snapshots).toHaveLength(1)
  })
  it('launches from a custom AMI', () => {
    let s = tick(start(network(), 0), 8000)
    s = st.createImage(s, s.instances[0].id, 'golden', 8000)
    expect(() => start(s, 1, { ami: s.images[0].id, web: false })).toThrow(/pending/)
    s = wait(s, 8000, 17000)
    s = start(s, 1, { ami: s.images[0].id, web: false }, 17000)
    expect(last(s.instances).web).toBe(true)
    expect(() => st.deleteSnapshot(s, s.snapshots[0].id)).toThrow(/InUse/)
  })
  it('mounts EFS across zones only when NFS is allowed', () => {
    let s = tick(start(start(network(), 0), 1), 8000)
    s = st.createFileSystem(s, { name: 'shared', oneZone: '', performance: 'generalPurpose', throughput: 'elastic', encrypted: true, iaDays: 30 })
    const fs = s.fileSystems[0].id, [a, b] = s.instances
    expect(() => st.mountFileSystem(s, fs, a.id)).toThrow(/No mount target/)
    s = st.addMountTarget(st.addMountTarget(s, fs, s.subnets[0].id, s.groups[0].id), fs, s.subnets[1].id, s.groups[0].id)
    expect(() => st.mountFileSystem(s, fs, a.id)).toThrow(/2049/)
    s = addRule(s, s.groups[0].id, 2049, s.groups[1].id)
    s = st.mountFileSystem(st.mountFileSystem(s, fs, a.id), fs, b.id)
    s = st.writeSharedFile(s, fs, a.id, 'a.txt')
    expect(s.fileSystems[0]).toMatchObject({ mounts: [a.id, b.id], files: [{ name: 'a.txt', by: a.id }] })
  })
})

function balanced(type: 'application' | 'network' = 'application', counts = [1, 1]) {
  let s = network()
  counts.forEach((n, z) => { s = start(s, z, { count: n }) })
  s = lb.createTargetGroup(s, { name: 'tg', vpcId: s.vpcs[0].id, protocol: type === 'application' ? 'HTTP' : 'TCP', port: 80, path: '/' }, 0)
  for (const i of s.instances) s = lb.registerTarget(s, s.targetGroups[0].id, i.id, 0)
  s = lb.createLoadBalancer(s, { name: 'web', type, scheme: 'internet-facing', subnetIds: s.subnets.map(n => n.id), groupId: s.groups[0].id, targetGroupId: s.targetGroups[0].id }, 0)
  return s
}
const ask = { port: 80, host: 'www.example.com', path: '/', count: 100, client: 'me' }

describe('load balancing', () => {
  it('follows both security groups and spreads requests', () => {
    let s = wait(balanced(), 0, 15000)
    const id = s.loadBalancers[0].id
    expect(lb.sendRequests(s, id, ask, 15000)).toMatchObject({ status: 'Timed out' })
    s = addRule(s, s.groups[0].id, 80, '0.0.0.0/0')
    expect(lb.sendRequests(s, id, ask, 15000)).toMatchObject({ status: '504' })
    s = addRule(s, s.groups[1].id, 80, s.groups[0].id)
    expect(Object.values(lb.sendRequests(s, id, ask, 15000).hits)).toEqual([50, 50])
    s = lb.setWebServer(s, s.instances[0].id, false)
    expect(lb.sendRequests(s, id, ask, 15000).hits).toEqual({ [s.instances[1].id]: 100 })
    s = lb.setWebServer(s, s.instances[1].id, false)
    expect(lb.sendRequests(s, id, ask, 15000).status).toBe('502')
    s = lb.deregisterTarget(lb.deregisterTarget(s, s.targetGroups[0].id, s.instances[0].id, 15000), s.targetGroups[0].id, s.instances[1].id, 15000)
    expect(lb.sendRequests(s, id, ask, 16000).status).toBe('503')
    expect(tickAll(s, 26000).targetGroups[0].targets).toHaveLength(0)
  })
  it('matches path and host rules, TLS names and redirects', () => {
    let s = wait(balanced(), 0, 15000)
    const id = s.loadBalancers[0].id
    s = addRule(addRule(addRule(s, s.groups[0].id, 80, '0.0.0.0/0'), s.groups[0].id, 443, '0.0.0.0/0'), s.groups[1].id, 80, s.groups[0].id)
    s = lb.createTargetGroup(s, { name: 'api', vpcId: s.vpcs[0].id, protocol: 'HTTP', port: 80, path: '/health' })
    s = lb.addListenerRule(s, id, 80, { path: '/api/*', host: '', groupId: s.targetGroups[1].id })
    expect(lb.sendRequests(s, id, { ...ask, path: '/api/x' }, 15000)).toMatchObject({ status: '503', group: 'api' })
    expect(() => lb.addListener(s, id, { port: 443, protocol: 'HTTPS', action: s.targetGroups[0].id })).toThrow(/certificate/)
    s = lb.addListener(s, id, { port: 443, protocol: 'HTTPS', certificate: '*.example.com', action: s.targetGroups[0].id })
    expect(lb.sendRequests(s, id, { ...ask, port: 443 }, 15000).status).toBe('200')
    expect(lb.sendRequests(s, id, { ...ask, port: 443, host: 'other.org' }, 15000).status).toBe('TLS error')
    s = lb.addListener(lb.removeListener(s, id, 80), id, { port: 80, protocol: 'HTTP', action: 'redirect' })
    expect(lb.sendRequests(s, id, ask, 15000).status).toBe('301')
  })
  it('shows the cross-zone example from the slides and sticky sessions', () => {
    let s = wait(balanced('network', [2, 8]), 0, 15000)
    const id = s.loadBalancers[0].id
    s = addRule(s, s.groups[1].id, 80, '0.0.0.0/0')
    expect(Object.values(lb.sendRequests(s, id, { ...ask, count: 160 }, 15000).hits)).toEqual([40, 40, ...Array(8).fill(10)])
    expect(new Set(Object.values(lb.sendRequests(lb.setCrossZone(s, id, true), id, { ...ask, count: 160 }, 15000).hits))).toEqual(new Set([16]))
    expect(Object.values(lb.sendRequests(lb.updateTargetGroup(s, s.targetGroups[0].id, { sticky: true }), id, ask, 15000).hits)).toEqual([100])
  })
  it('needs two zones for an Application Load Balancer', () => {
    const s = balanced()
    expect(() => lb.createLoadBalancer(s, { name: 'x', type: 'application', scheme: 'internal', subnetIds: [s.subnets[0].id], groupId: s.groups[0].id, targetGroupId: s.targetGroups[0].id })).toThrow(/two Availability Zones/)
  })
})

describe('auto scaling', () => {
  function fleet(change = {}) {
    let s = network()
    s = addRule(addRule(s, s.groups[0].id, 80, '0.0.0.0/0'), s.groups[1].id, 80, s.groups[0].id)
    s = lb.createTargetGroup(s, { name: 'tg', vpcId: s.vpcs[0].id, protocol: 'HTTP', port: 80, path: '/' }, 0)
    s = lb.createLoadBalancer(s, { name: 'web', type: 'application', scheme: 'internet-facing', subnetIds: s.subnets.map(n => n.id), groupId: s.groups[0].id, targetGroupId: s.targetGroups[0].id }, 0)
    s = lb.createTemplate(s, { name: 'lt', ami: 'Amazon Linux 2023', type: 't3.micro', groupId: s.groups[1].id, web: true }, 0)
    return lb.createAsg(s, { name: 'asg', templateId: s.templates[0].id, subnetIds: s.subnets.map(n => n.id), targetGroupId: s.targetGroups[0].id, min: 1, max: 4, desired: 2, health: 'ELB', target: 50, ...change }, 0)
  }
  it('balances zones, replaces terminated and unhealthy instances', () => {
    let s = wait(fleet({ target: 0 }), 0, 20000)
    expect(s.instances.map(i => s.subnets.find(n => n.id === i.subnetId)!.az).sort()).toEqual(['ap-south-1a', 'ap-south-1b'])
    s = wait(act(s, s.instances[0].id, 'terminate', 20000), 20000, 40000)
    expect(lb.members(s, s.asgs[0])).toHaveLength(2)
    const sick = lb.members(s, s.asgs[0])[0].id
    s = wait(lb.setWebServer(s, sick, false), 40000, 70000)
    expect(lb.members(s, s.asgs[0]).map(i => i.id)).not.toContain(sick)
    expect(lb.members(s, s.asgs[0])).toHaveLength(2)
    s = wait(lb.deleteAsg(s, s.asgs[0].id, 70000), 70000, 90000)
    expect(s.asgs).toHaveLength(0)
  })
  it('tracks the CPU target out and back in, within its limits', () => {
    let s = wait(fleet(), 0, 15000)
    s = wait(lb.updateAsg(s, s.asgs[0].id, { load: 180 }, 15000), 15000, 80000)
    expect(s.asgs[0].desired).toBe(4)
    expect(lb.averageCpu(s, s.asgs[0])).toBe(45)
    s = wait(lb.updateAsg(s, s.asgs[0].id, { load: 10 }, 80000), 80000, 130000)
    expect(s.asgs[0].desired).toBe(1)
    expect(lb.members(s, s.asgs[0])).toHaveLength(1)
  })
  it('scales in steps, on a schedule and by forecast, and refreshes instances', () => {
    let s = wait(fleet(), 0, 15000); const id = s.asgs[0].id
    s = wait(lb.updateAsg(s, id, { target: 0, max: 6 }, 15000), 15000, 40000)
    s = lb.putScalingPolicy(s, id, { name: 'steps', type: 'step', steps: [{ above: 60, change: 1 }, { above: 90, change: 3 }] }, 40000)
    const had = s.asgs[0].desired
    s = wait(lb.updateAsg(s, id, { load: 500 }, 40000), 40000, 42000)
    expect(s.asgs[0].desired).toBe(had + 3)
    s = lb.removeScalingPolicy(lb.updateAsg(s, id, { load: 0 }, 42000), id, s.asgs[0].policies![0].id, 42000)
    s = wait(lb.putScalingPolicy(s, id, { name: 'night', type: 'scheduled', at: 60000, min: 1, desired: 1, max: 6 }, 42000), 42000, 80000)
    expect(s.asgs[0]).toMatchObject({ desired: 1, policies: [] })
    s = lb.putScalingPolicy(s, id, { name: 'learn', type: 'predictive', target: 50 }, 60000)
    s = wait(lb.updateAsg(lb.updateAsg(s, id, { load: 200 }, 100000), id, { load: 0 }, 110000), 110000, 205000)
    expect(s.asgs[0].activity.some(x => /Predictive scaling learn: 500/.test(x))).toBe(true)
    const before = lb.members(s, s.asgs[0]).map(i => i.id)
    s = wait(lb.startRefresh(s, id, 260000), 260000, 340000)
    expect(lb.members(s, s.asgs[0]).some(i => before.includes(i.id))).toBe(false)
    expect(s.asgs[0].refresh).toBeUndefined()
  })
})

describe('RDS', () => {
  const db = (s: State) => ({ id: 'orders', engine: 'MySQL', size: 'db.t3.micro', storage: 20, maxStorage: 0, multiAz: true, vpcId: s.vpcs[0].id, groupId: s.groups[0].id, isPublic: false, encrypted: false, backupDays: 7, protect: false })
  const ready = () => { const s = network(); return wait(rds.createDatabase(s, db(s), 0), 0, 13000) }
  it('fails over without changing the endpoint or the data', () => {
    let s = rds.insertRow(ready(), 'orders', 'first', 14000)
    const before = s.databases[0]
    s = wait(rds.rebootDatabase(s, 'orders', true, 15000), 15000, 22000)
    expect(s.databases[0]).toMatchObject({ az: before.standbyAz, standbyAz: before.az, endpoint: before.endpoint, state: 'available' })
    expect(rds.visibleRows(s, s.databases[0], 22000)).toHaveLength(1)
  })
  it('replicates with a delay, refuses writes to a replica and promotes it', () => {
    let s = wait(rds.createReplica(ready(), 'orders', 'orders-read', 'ap-south-1b', 13000), 13000, 26000)
    s = rds.insertRow(s, 'orders', 'new', 30000)
    const replica = () => s.databases[1]
    expect(rds.visibleRows(s, replica(), 31000)).toHaveLength(0)
    expect(rds.visibleRows(s, replica(), 36000)).toHaveLength(1)
    expect(() => rds.insertRow(s, 'orders-read', 'x', 36000)).toThrow(/read-only/)
    expect(() => rds.modifyDatabase(s, 'orders', { backupDays: 0 })).toThrow(/replicas/)
    s = wait(rds.promoteReplica(s, 'orders-read', 36000), 36000, 45000)
    s = rds.insertRow(rds.insertRow(s, 'orders-read', 'mine', 46000), 'orders', 'theirs', 46000)
    expect(rds.visibleRows(s, replica(), 60000).map(r => r.text)).toEqual(['new', 'mine'])
  })
  it('restores to a point in time as a new database', () => {
    let s = rds.insertRow(ready(), 'orders', 'keep me', 14000)
    s = rds.removeRow(s, 'orders', 1, 20000)
    s = wait(rds.restoreToTime(s, 'orders', 'orders-restored', 19000, 21000), 21000, 34000)
    expect(rds.visibleRows(s, s.databases[0], 34000)).toHaveLength(0)
    expect(rds.visibleRows(s, s.databases[1], 34000).map(r => r.text)).toEqual(['keep me'])
    expect(s.databases[1].endpoint).not.toBe(s.databases[0].endpoint)
  })
  it('encrypts through a snapshot copy, grows storage and checks the network path', () => {
    let s = wait(rds.createDbSnapshot(ready(), 'orders', 'snap', 13000), 13000, 20000)
    s = wait(rds.copyDbSnapshot(s, 'snap', 'snap-enc', true, 20000), 20000, 27000)
    expect(last(rds.restoreSnapshot(s, 'snap-enc', 'secure', 27000).databases).encrypted).toBe(true)
    expect(() => rds.importData(s, 'orders', 50)).toThrow(/full/)
    s = rds.modifyDatabase(s, 'orders', { maxStorage: 100 }, 27000)
    expect(rds.importData(s, 'orders', 50).databases[0].storage).toBeGreaterThan(51)
    s = tick(start(s, 0, {}, 27000), 36000)
    expect(() => rds.testConnection(s, 'orders', s.instances[0].id)).toThrow(/3306/)
    expect(rds.testConnection(addRule(s, s.groups[0].id, 3306, s.groups[1].id), 'orders', s.instances[0].id)).toMatch(/Connected/)
  })
  it('needs subnets in two zones', () => {
    let s = createVpc(empty(), 'v', '10.0.0.0/16')
    s = createSecurityGroup(createSubnet(s, s.vpcs[0].id, 'a', '10.0.1.0/24', 'ap-south-1a'), s.vpcs[0].id, 'db')
    expect(() => rds.createDatabase(s, db(s))).toThrow(/two Availability Zones/)
  })
})

describe('Route 53', () => {
  const zone = () => dns.createZone(empty(), 'example.com', [], false, 0)
  const rec = (s: State, x: Partial<dns.RecordInput>) => dns.createRecord(s, { zoneId: s.zones[0].id, sub: 'www', type: 'A', values: ['192.0.2.1'], ttl: 300, routing: 'simple', key: '', ...x })
  const get = (s: State, index = 0, random = 0, name = 'www.example.com') => dns.resolve(s, name, 'A', { index }, 0, random)
  it('refuses a CNAME at the apex and follows one elsewhere', () => {
    expect(() => rec(zone(), { sub: '', type: 'CNAME', values: ['a.example.com'] })).toThrow(/apex/)
    const s = rec(rec(zone(), {}), { sub: 'app', type: 'CNAME', values: ['www.example.com'], ttl: 60 })
    expect(get(s, 0, 0, 'app.example.com')).toMatchObject({ values: ['192.0.2.1'], ttl: 60 })
    expect(get(s, 0, 0, 'none.example.com').note).toMatch(/NXDOMAIN/)
    expect(() => rec(s, {})).toThrow(/already exists/)
  })
  it('routes by weight, latency, location, address and health', () => {
    let s = rec(rec(zone(), { routing: 'weighted', key: '70' }), { routing: 'weighted', key: '30', values: ['192.0.2.2'] })
    expect([get(s, 0, 0.69).values[0], get(s, 0, 0.71).values[0]]).toEqual(['192.0.2.1', '192.0.2.2'])
    s = rec(rec(zone(), { routing: 'latency', key: 'us-east-1' }), { routing: 'latency', key: 'eu-central-1', values: ['192.0.2.2'] })
    expect([get(s, 3).values[0], get(s, 2).values[0]]).toEqual(['192.0.2.1', '192.0.2.2'])
    s = rec(rec(zone(), { routing: 'geolocation', key: 'AS' }), { routing: 'geolocation', key: 'IN', values: ['192.0.2.2'] })
    expect([get(s, 0).values[0], get(s, 1).values[0], get(s, 2).values.length]).toEqual(['192.0.2.2', '192.0.2.1', 0])
    s = rec(rec(zone(), { routing: 'ip', key: '203.0.113.0/24' }), { routing: 'ip', key: '*', values: ['192.0.2.2'] })
    expect([get(s, 0).values[0], get(s, 1).values[0]]).toEqual(['192.0.2.1', '192.0.2.2'])
  })
  it('fails over, returns healthy multivalue answers and supports calculated checks', () => {
    let s = dns.createHealthCheck(zone(), { name: 'one', kind: 'endpoint', target: '192.0.2.1', children: [], threshold: 0 })
    const id = s.healthChecks[0].id
    s = dns.createHealthCheck(s, { name: 'any', kind: 'calculated', target: '', children: [id], threshold: 1 })
    expect(() => rec(s, { routing: 'failover', key: 'PRIMARY' })).toThrow(/health check/)
    s = rec(rec(s, { routing: 'failover', key: 'PRIMARY', healthCheckId: s.healthChecks[1].id }), { routing: 'failover', key: 'SECONDARY', values: ['192.0.2.2'] })
    s = rec(rec(s, { sub: 'm', routing: 'multivalue', healthCheckId: id }), { sub: 'm', routing: 'multivalue', values: ['192.0.2.2'] })
    expect([get(s).values[0], get(s, 0, 0, 'm.example.com').values.length]).toEqual(['192.0.2.1', 2])
    s = dns.setEndpoint(s, id, false)
    expect([get(s).values[0], get(s, 0, 0, 'm.example.com').values]).toEqual(['192.0.2.2', ['192.0.2.2']])
  })
  it('answers private names only inside the VPC and aliases to load balancers', () => {
    let s = balanced()
    s = dns.createZone(s, 'corp.internal', [s.vpcs[0].id], true)
    s = dns.createRecord(s, { zoneId: s.zones[0].id, sub: '', type: 'A', values: [], alias: s.loadBalancers[0].id, ttl: 0, routing: 'simple', key: '' })
    expect(dns.resolve(s, 'corp.internal', 'A', { index: 0 }).note).toMatch(/private hosted zone/)
    expect(dns.resolve(s, 'corp.internal', 'A', { index: 0, vpcId: s.vpcs[0].id }).values).toHaveLength(2)
    expect(() => lb.deleteLoadBalancer(s, s.loadBalancers[0].id)).toThrow(/Route 53/)
  })
})

describe('CloudShell', () => {
  function box(state = empty()) { let s = state; const host: Host = { get: () => s, set: n => { s = n }, confirm: () => true }; return { host, term: newTerm(), state: () => s } }
  it('runs every practice lab', () => {
    const b = box()
    for (const line of Object.values(LABS).flat()) {
      // Real use has a pause between commands, so let volumes and snapshots settle.
      b.host.set(tickAll(b.state(), Date.now() + 60000))
      submit(b.term, b.host, line)
      expect(b.term.code, line + ' → ' + last(b.term.lines)[0]).toBe(0)
    }
    expect(b.state().shell.done).toHaveLength(new Set(Object.values(LABS).flat()).size)
    expect(b.state().instances).toHaveLength(1)
  })
  it('supports pipes, files, variables and exit codes', () => {
    const { term, host } = box(), run = (l: string) => execute(term, host, l)
    run('mkdir -p a/b; echo one > a/b/x.txt; echo two >> a/b/x.txt')
    expect(run('cat a/b/x.txt | grep two')).toBe('two')
    expect(run('wc -l a/b/x.txt')).toBe('2')
    expect(run("echo '$HOME' \"$USER\"").trim()).toBe('$HOME cloudshell-user')
    expect(() => run('cat ../../etc/passwd')).toThrow(/limited/)
    expect(() => run('curl example.com')).toThrow(/not available/)
  })
  it('acts as the access key user and never keeps the secret in history', () => {
    let s = iam.updateUser(iam.createUser(empty(), 'cli', false), 'cli', { policies: ['AmazonS3ReadOnlyAccess'] })
    const key = iam.createAccessKey(s, 'cli')
    const b = box(key.state), run = (l: string) => { submit(b.term, b.host, l); return last(b.term.lines)[0] }
    run('aws configure set aws_access_key_id ' + key.id); run('aws configure set aws_secret_access_key ' + key.secret)
    expect(run('aws sts get-caller-identity')).toContain('user/cli')
    expect(run('aws s3 mb s3://my-new-bucket')).toMatch(/not authorized to perform: s3:CreateBucket/)
    expect(b.state().accessKeys[0].lastService).toBe('s3')
    expect(JSON.stringify([b.state(), b.term.lines])).not.toContain(key.secret)
    expect(run('export AWS_ACCESS_KEY_ID=AKIA' + 'ABCDEFGHIJKLMNOP')).toMatch(/Never type real/)
  })
})

describe('guided workflows', () => {
  it('passes with the reference settings and fails with each injected fault', () => {
    for (const f of scenarios) {
      let up: unknown
      for (const step of f.steps) {
        const good = Object.values(step.opts).map(o => o[0]), bad = [...good]
        bad[Object.keys(step.opts).indexOf(step.key)] = step.fault
        const before = structuredClone(up)
        up = step.fn(up, f.example, good)
        expect(up, f.name + ' / ' + step.name).toBeTruthy()
        let result: unknown
        try { result = step.fn(before, f.example, bad) } catch { result = 'failed' }
        expect(JSON.stringify(result), f.name + ' / ' + step.name + ' fault').not.toBe(JSON.stringify(up))
      }
    }
  })
})
