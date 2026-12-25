// EC2 beyond a plain launch: purchasing options, Spot, placement groups, dedicated hosts, network interfaces, hibernation and resizing.
import { INSTANCE_TYPES, act, groupsOf, hash, ipText, launch, log, must, need, newId, parseCidr, uniqueName, wholeNumber, type Action, type Instance, type LaunchInput, type State } from '../model'

export interface SpotRequest { id: string; launch: LaunchInput; az: string; max: number; /** What AWS does to the instance when it takes the capacity back. */ onInterrupt: 'terminate' | 'stop'; persistent: boolean; state: 'open' | 'active' | 'closed' | 'cancelled'; status: string; instanceId: string; notice?: number; fleetId?: string }
export interface Pool { type: string; subnetId: string }
export type Strategy = 'lowestPrice' | 'diversified' | 'capacityOptimized' | 'priceCapacityOptimized'
export interface Fleet { id: string; name: string; target: number; onDemand: number; strategy: Strategy; pools: Pool[]; maxTotal: number; launch: LaunchInput; state: 'active' | 'cancelled'; note: string }
export interface DedicatedHost { id: string; family: string; az: string; cpus: number }
export interface CapacityReservation { id: string; type: string; az: string; count: number }
export interface Reserved { id: string; type: string; count: number; years: 1 | 3; payment: Payment; convertible: boolean; bought: number }
export interface SavingsPlan { id: string; /** Instance family such as m5, or '' for a Compute Savings Plan. */ family: string; commit: number; years: 1 | 3; payment: Payment; bought: number }
export interface PlacementGroup { id: string; name: string; strategy: 'cluster' | 'spread' | 'partition' | 'precision-time'; partitions: number }
export interface NetworkInterface { id: string; name: string; subnetId: string; groupId: string; ip: string; mac: string; instanceId: string }

/** AWS gives two minutes of notice. The simulator shortens it. */
export const NOTICE_MS = 12000, SPIKE_MS = 45000
export const STRATEGIES: Record<Strategy, string> = {
  priceCapacityOptimized: 'Price capacity optimized: the cheapest of the pools with the most spare capacity (recommended)', capacityOptimized: 'Capacity optimized: the pool with the most spare capacity', lowestPrice: 'Lowest price: the cheapest pool', diversified: 'Diversified: spread over all pools',
}
export type Payment = 'none' | 'partial' | 'all'
export const PAYMENTS: [Payment, string][] = [['none', 'No upfront'], ['partial', 'Partial upfront'], ['all', 'All upfront']]
/** Share of the On-Demand price that you still pay, close to the examples in the course. */
const SHARE = { standard: { 1: [0.62, 0.6, 0.58], 3: [0.43, 0.4, 0.37] }, flexible: { 1: [0.71, 0.69, 0.66], 3: [0.5, 0.47, 0.46] } }
export const committedShare = (flexible: boolean, years: 1 | 3, payment: Payment) => SHARE[flexible ? 'flexible' : 'standard'][years][PAYMENTS.findIndex(([p]) => p === payment)]
export const familyOf = (type: string) => type.split('.')[0]
const zoneOf = (s: State, subnetId: string) => s.subnets.find(n => n.id === subnetId)?.az ?? ''
export const zoneOfInstance = (s: State, i: Instance) => zoneOf(s, i.subnetId)
const live = (i: Instance) => i.state !== 'terminated' && i.state !== 'shutting-down'
const onHardware = (i: Instance) => ['pending', 'running', 'rebooting', 'stopping'].includes(i.state)
const last = <T>(list: T[]) => list[list.length - 1]
const setInstance = (s: State, id: string, change: Partial<Instance>): State => ({ ...s, instances: s.instances.map(i => (i.id === id ? { ...i, ...change } : i)) })

// ---- Launch with every option ----
export interface FullLaunch extends LaunchInput { moreGroups?: string[]; placement?: string; partition?: number; tenancy?: 'dedicated' | 'host'; hostId?: string }
const spareReservations = (s: State, type: string, az: string) => s.capacity.filter(c => c.type === type && c.az === az).reduce((n, c) => n + c.count, 0) - s.instances.filter(i => onHardware(i) && i.type === type && zoneOfInstance(s, i) === az && !i.spot && !i.tenancy).length
function checkCapacity(s: State, type: string, az: string, count: number, spot: boolean) {
  if (s.shortage !== az) return
  need(!spot && spareReservations(s, type, az) >= count, `InsufficientInstanceCapacity: we currently do not have sufficient ${type} capacity in ${az}. A Capacity Reservation made earlier would have kept room for you.`)
}
function checkHibernation(x: LaunchInput, encrypted: boolean) {
  const t = INSTANCE_TYPES[x.type]
  need(encrypted, 'Hibernation needs an encrypted root volume, because memory is written to it.')
  need(t.memory < 150, `Hibernation supports instances with less than 150 GiB of memory. ${x.type} has ${t.memory} GiB.`)
  need(!x.type.endsWith('.metal'), 'Hibernation is not supported on bare metal instances.')
}
function checkPlacement(s: State, x: FullLaunch, az: string): (n: number) => Partial<Instance> {
  if (!x.placement) return () => ({ rack: 'rack-' + (1 + Math.floor(Math.random() * 900)) })
  const p = must(s.placements, g => g.id === x.placement, 'Placement group not found.'), mates = s.instances.filter(i => i.placement === p.id && live(i)), here = mates.filter(i => zoneOfInstance(s, i) === az)
  const burstable = /^t\d/.test(x.type)
  if (p.strategy === 'cluster') {
    need(!burstable, 'Cluster placement groups do not support burstable types such as t3. Choose m5.large or c5.large.')
    need(here.length === mates.length, `A cluster placement group stays in one Availability Zone. This one is in ${mates[0] && zoneOfInstance(s, mates[0])}.`)
    return () => ({ placement: p.id, rack: 'rack-' + az.slice(-1) + '-cluster' })
  }
  if (p.strategy === 'spread') {
    need(here.length + x.count <= 7, 'A spread placement group holds at most 7 running instances per Availability Zone.')
    const free = [1, 2, 3, 4, 5, 6, 7].map(n => `rack-${az.slice(-1)}${n}`).filter(r => !here.some(i => i.rack === r))
    return n => ({ placement: p.id, rack: free[n] })
  }
  if (p.strategy === 'partition') {
    need(!x.partition || (Number.isInteger(x.partition) && x.partition >= 1 && x.partition <= p.partitions), `Choose a partition from 1 to ${p.partitions}.`)
    return n => { const partition = x.partition || ((here.length + n) % p.partitions) + 1; return { placement: p.id, partition, rack: `rack-${az.slice(-1)}-partition${partition}` } }
  }
  need(!burstable && !x.ami.startsWith('Windows'), 'Precision time placement here needs Linux and a type that is not burstable.')
  return () => ({ placement: p.id, rack: 'rack-' + az.slice(-1) + '-ptp' })
}
const hostUse = (s: State, id: string) => s.instances.filter(i => i.hostId === id && live(i)).reduce((n, i) => n + INSTANCE_TYPES[i.type].cpu, 0)
export { hostUse }

/** Launches with the same checks as the console: capacity, hibernation, placement and tenancy. */
export function launchInstances(state: State, x: FullLaunch, now = Date.now(), spot?: SpotRequest): State {
  need(INSTANCE_TYPES[x.type], 'Choose an instance type.')
  if (x.role) need(state.roles.some(r => r.name === x.role && r.service === 'ec2.amazonaws.com'), 'Choose a role that trusts ec2.amazonaws.com.')
  let s = launch(state, x, now)
  const made = s.instances.slice(-x.count), az = zoneOf(s, made[0].subnetId), vpcId = s.subnets.find(n => n.id === made[0].subnetId)!.vpcId
  checkCapacity(state, x.type, az, x.count, !!spot)
  if (x.hibernation) checkHibernation(x, !!last(s.volumes).encrypted)
  for (const g of x.moreGroups ?? []) need(s.groups.find(y => y.id === g)?.vpcId === vpcId, 'All security groups must be in the VPC of the subnet.')
  if (x.tenancy === 'host') {
    const h = must(state.hosts, y => y.id === x.hostId, 'Choose a Dedicated Host.')
    need(h.az === az, `This host is in ${h.az}. Choose a subnet there.`)
    need(familyOf(x.type) === h.family, `This host runs the ${h.family} family only.`)
    need(hostUse(state, h.id) + INSTANCE_TYPES[x.type].cpu * x.count <= h.cpus, `InsufficientHostCapacity: the host has ${h.cpus - hostUse(state, h.id)} vCPUs left.`)
  }
  const place = checkPlacement(state, x, az), ids = made.map(i => i.id)
  return { ...s, instances: s.instances.map(i => (ids.includes(i.id) ? { ...i, ...place(ids.indexOf(i.id)), moreGroups: x.moreGroups?.length ? x.moreGroups : undefined, tenancy: x.tenancy, hostId: x.tenancy === 'host' ? x.hostId : undefined, spot: spot?.id, fleet: spot?.fleetId, ...(x.tenancy === 'host' ? { rack: x.hostId } : {}) } : i)) }
}
/** Start, stop, reboot, terminate and hibernate, with capacity checks on start. */
export function power(s: State, id: string, action: Action | 'hibernate', now = Date.now()): State {
  const i = must(s.instances, x => x.id === id, 'Instance not found.')
  if (action === 'hibernate') {
    need(i.hibernation, 'UnsupportedHibernationConfiguration: hibernation was not enabled when this instance was launched.')
    return setInstance(act(s, id, 'stop', now), id, { hibernated: true })
  }
  if (action === 'start') checkCapacity(s, i.type, zoneOfInstance(s, i), 1, !!i.spot)
  const next = act(s, id, action, now)
  // A stopped instance usually returns on other hardware, unless a host or placement group pins it.
  return action === 'start' && !i.hostId && !i.placement ? setInstance(next, id, { rack: 'rack-' + (1 + (hash(id + now) % 900)) }) : next
}

// ---- Changes to an instance ----
export function changeType(s: State, id: string, type: string, now = Date.now()): State {
  const i = must(s.instances, x => x.id === id, 'Instance not found.')
  need(i.state === 'stopped', 'IncorrectInstanceState: stop the instance before you change its type.')
  need(!i.hibernated, 'This instance is hibernated. Start it, then stop it normally first.')
  need(INSTANCE_TYPES[type], 'Choose an instance type.')
  need(!i.spot, 'You cannot change the type of a Spot Instance.')
  if (i.hibernation) checkHibernation({ ...({} as LaunchInput), type }, true)
  return log(setInstance(s, id, { type }), `ModifyInstanceAttribute ${id} type ${type}`, now)
}
export function changeGroups(s: State, id: string, groups: string[], now = Date.now()): State {
  const i = must(s.instances, x => x.id === id, 'Instance not found.'), vpcId = s.subnets.find(n => n.id === i.subnetId)?.vpcId
  need(groups.length, 'An instance needs at least one security group.')
  need(groups.length <= 5, 'An instance can have up to 5 security groups by default.')
  need(groups.every(g => s.groups.find(x => x.id === g)?.vpcId === vpcId), 'Choose security groups in the same VPC.')
  return log(setInstance(s, id, { groupId: groups[0], moreGroups: groups.length > 1 ? groups.slice(1) : undefined }), 'ModifyInstanceAttribute ' + id + ' groups', now)
}
export function changeUserData(s: State, id: string, userData: string, now = Date.now()): State {
  need(s.instances.find(i => i.id === id)?.state === 'stopped', 'IncorrectInstanceState: stop the instance before you edit user data.')
  return log(setInstance(s, id, { userData: userData || undefined }), `ModifyInstanceAttribute ${id} userData`, now)
}
export function changeRole(s: State, id: string, role: string, now = Date.now()): State {
  need(!role || s.roles.some(r => r.name === role && r.service === 'ec2.amazonaws.com'), 'Choose a role that trusts ec2.amazonaws.com.')
  return log(setInstance(s, id, { role: role || undefined }), `AssociateIamInstanceProfile ${id} ${role || 'none'}`, now)
}
export const setProtection = (s: State, id: string, protect: boolean, now = Date.now()): State => log(setInstance(s, id, { protect }), `ModifyInstanceAttribute ${id} termination protection ${protect ? 'on' : 'off'}`, now)

// ---- Spot ----
const wave = (key: string, now: number, period: number) => Math.sin((now / period) + (hash(key) % 628) / 100)
/** Spot price per hour. It drifts slowly, differs by type and zone, and rises above On-Demand during a spike. */
export function spotPrice(s: State, type: string, az: string, now = Date.now()): number {
  const od = INSTANCE_TYPES[type].price, key = type + '|' + az, end = s.spikes[key] ?? 0
  if (end > now && end - SPIKE_MS <= now) return round(od * 1.15)
  return round(od * (0.3 + (hash(key) % 12) / 100 + 0.04 * wave(key, now, 60000)))
}
const round = (n: number) => Math.round(n * 10000) / 10000
/** Spare Spot capacity from 1 (little) to 10 (plenty). */
export const spareCapacity = (type: string, az: string, now = Date.now()) => Math.round(1 + 4.5 * (1 + 0.7 * wave(az + type, now, 300000) + ((hash(az + type) % 30) / 100)) * 0.95)
export const spikePrice = (s: State, type: string, az: string, now = Date.now()): State => log({ ...s, spikes: { ...s.spikes, [type + '|' + az]: now + SPIKE_MS } }, `Simulation: Spot price spike for ${type} in ${az}`, now)

/** With no max, AWS caps the price at the On-Demand rate. */
export function requestSpot(s: State, x: FullLaunch, opts: { max?: number; persistent: boolean; onInterrupt: 'terminate' | 'stop'; fleetId?: string }, now = Date.now()): State {
  need(INSTANCE_TYPES[x.type], 'Choose an instance type.')
  const max = opts.max || INSTANCE_TYPES[x.type].price, az = zoneOf(s, x.subnetId)
  need(max > 0, 'Enter a maximum price above 0.')
  need(opts.onInterrupt === 'terminate' || opts.persistent, 'Stopping on interruption needs a persistent request.')
  need(!x.hibernation && !x.tenancy, 'In this simulator Spot Instances use default tenancy and cannot hibernate.')
  need(az, 'Choose a subnet for a Spot request.')
  launchInstances({ ...s, shortage: '' }, { ...x, count: 1 }, now) // Rejects bad settings now rather than later.
  const made = Array.from({ length: x.count }, (_, n): SpotRequest => ({ id: newId('sir'), launch: { ...x, count: 1, name: x.name + (x.count > 1 ? '-' + (n + 1) : '') }, az, max, onInterrupt: opts.onInterrupt, persistent: opts.persistent, state: 'open', status: 'pending-evaluation', instanceId: '', fleetId: opts.fleetId }))
  return log({ ...s, spotRequests: [...s.spotRequests, ...made] }, 'RequestSpotInstances ' + made.map(r => r.id).join(', '), now)
}
const setRequest = (s: State, id: string, change: Partial<SpotRequest>): State => ({ ...s, spotRequests: s.spotRequests.map(r => (r.id === id ? { ...r, ...change } : r)) })
/** Cancelling a request never terminates its instance. */
export function cancelSpot(s: State, id: string, now = Date.now()): State {
  const r = must(s.spotRequests, x => x.id === id, 'Spot request not found.')
  need(r.state === 'open' || r.state === 'active', 'Only open and active requests can be cancelled.')
  return log(setRequest(s, id, { state: 'cancelled', status: r.instanceId ? 'request-canceled-and-instance-running' : 'canceled-before-fulfillment', notice: undefined }), 'CancelSpotInstanceRequests ' + id, now)
}
function stepSpot(state: State, r: SpotRequest, now: number): State {
  const price = spotPrice(state, r.launch.type, r.az, now), i = state.instances.find(x => x.id === r.instanceId), say = (status: string) => (r.status === status ? state : setRequest(state, r.id, { status }))
  if (r.state === 'open') {
    if (price > r.max) return say('price-too-low')
    if (state.shortage === r.az) return say('capacity-not-available')
    if (i?.state === 'stopped') return setRequest(act(state, i.id, 'start', now), r.id, { state: 'active', status: 'fulfilled' })
    if (i && i.state === 'stopping') return state
    try {
      const s = launchInstances(state, r.launch as FullLaunch, now, r), id = last(s.instances).id
      return setRequest(s, r.id, { state: 'active', status: 'fulfilled', instanceId: id })
    } catch (e) { return say((e as Error).message) }
  }
  if (r.state !== 'active') return state
  if (!i || i.state === 'terminated' || i.state === 'shutting-down') return setRequest(state, r.id, r.persistent ? { state: 'open', status: 'pending-evaluation', instanceId: '', notice: undefined } : { state: 'closed', status: 'instance-terminated-by-user', notice: undefined })
  if (price <= r.max && state.shortage !== r.az) return r.notice ? setRequest(state, r.id, { notice: undefined, status: 'fulfilled' }) : state
  if (i.state !== 'running') return state
  if (!r.notice) return log(setRequest(state, r.id, { notice: now, status: `marked-for-${r.onInterrupt === 'stop' ? 'stop' : 'termination'}` }), `Spot interruption notice for ${i.id}: ${price > r.max ? `price $${price} is above your maximum of $${r.max}` : 'AWS needs the capacity back'}`, now)
  if (now - r.notice < NOTICE_MS) return state
  const s = act(setInstance(state, i.id, { protect: false }), i.id, r.onInterrupt, now)
  return setRequest(s, r.id, { notice: undefined, state: r.persistent ? 'open' : 'closed', status: price > r.max ? 'instance-terminated-by-price' : 'instance-terminated-no-capacity', instanceId: r.onInterrupt === 'stop' ? i.id : '' })
}

// ---- Fleets ----
export function createFleet(s: State, x: Omit<Fleet, 'id' | 'state' | 'note'>, now = Date.now()): State {
  uniqueName(x.name, s.fleets)
  wholeNumber(x.target, 1, 20, 'Target capacity')
  wholeNumber(x.onDemand, 0, x.target, 'On-Demand base')
  need(x.pools.length, 'Choose at least one instance type and one subnet.')
  need(x.maxTotal > 0, 'Enter a maximum hourly cost above 0.')
  for (const p of x.pools) need(INSTANCE_TYPES[p.type] && s.subnets.some(n => n.id === p.subnetId), 'Choose valid launch pools.')
  need(new Set(x.pools.map(p => s.subnets.find(n => n.id === p.subnetId)?.vpcId)).size === 1, 'All subnets must be in the same VPC.')
  return log({ ...s, fleets: [...s.fleets, { ...x, id: newId('sfr'), state: 'active', note: '' }] }, 'RequestSpotFleet ' + x.name, now)
}
export const fleetInstances = (s: State, id: string) => s.instances.filter(i => i.fleet === id && live(i))
export const poolScore = (s: State, p: Pool, now = Date.now()) => ({ price: spotPrice(s, p.type, zoneOf(s, p.subnetId), now), spare: spareCapacity(p.type, zoneOf(s, p.subnetId), now) })
export function choosePool(s: State, f: Fleet, now = Date.now()): Pool {
  const list = f.pools.map(pool => ({ pool, ...poolScore(s, pool, now), used: fleetInstances(s, f.id).filter(i => i.spot && i.type === pool.type && i.subnetId === pool.subnetId).length + s.spotRequests.filter(r => r.fleetId === f.id && r.state === 'open' && r.launch.type === pool.type && r.launch.subnetId === pool.subnetId).length }))
  const cheap = (a: typeof list[number], b: typeof list[number]) => a.price - b.price, roomy = (a: typeof list[number], b: typeof list[number]) => b.spare - a.spare
  if (f.strategy === 'lowestPrice') return list.sort(cheap)[0].pool
  if (f.strategy === 'capacityOptimized') return list.sort(roomy)[0].pool
  if (f.strategy === 'diversified') return list.sort((a, b) => a.used - b.used || cheap(a, b))[0].pool
  return list.sort(roomy).slice(0, Math.max(1, Math.ceil(list.length / 2))).sort(cheap)[0].pool
}
export const fleetCost = (s: State, id: string, now = Date.now()) => round(fleetInstances(s, id).reduce((n, i) => n + (i.spot ? spotPrice(s, i.type, zoneOfInstance(s, i), now) : INSTANCE_TYPES[i.type].price), 0))
export function cancelFleet(s: State, id: string, terminate: boolean, now = Date.now()): State {
  let next: State = { ...s, fleets: s.fleets.map(f => (f.id === id ? { ...f, state: 'cancelled', note: terminate ? 'Cancelled with its instances' : 'Cancelled. Its instances keep running.' } : f)), spotRequests: s.spotRequests.map(r => (r.fleetId === id && (r.state === 'open' || r.state === 'active') ? { ...r, state: 'cancelled' as const, status: 'fleet-cancelled' } : r)) }
  if (terminate) for (const i of fleetInstances(next, id)) next = act(setInstance(next, i.id, { protect: false }), i.id, 'terminate', now)
  return log(next, 'CancelSpotFleetRequests ' + id, now)
}
function stepFleet(state: State, f: Fleet, now: number): State {
  if (f.state !== 'active') return state
  let s = state
  const note = (text: string) => { if (s.fleets.find(x => x.id === f.id)?.note !== text) s = { ...s, fleets: s.fleets.map(x => (x.id === f.id ? { ...x, note: text } : x)) } }
  const running = fleetInstances(s, f.id), waiting = s.spotRequests.filter(r => r.fleetId === f.id && r.state === 'open')
  const base = { ...f.launch, name: f.name, count: 1 }
  try {
    for (let n = running.filter(i => !i.spot).length; n < f.onDemand; n++) {
      s = launchInstances(s, { ...base, type: f.pools[0].type, subnetId: f.pools[n % f.pools.length].subnetId }, now)
      s = setInstance(s, last(s.instances).id, { fleet: f.id })
    }
    let have = running.filter(i => i.spot).length + waiting.length, cost = fleetCost(s, f.id, now) + waiting.length * 0.01
    for (; have < f.target - f.onDemand; have++) {
      const pool = choosePool(s, f, now), { price } = poolScore(s, pool, now)
      if (cost + price > f.maxTotal) { note(`Stopped at ${have + f.onDemand} of ${f.target}: one more would pass the maximum of $${f.maxTotal} per hour.`); return s }
      cost += price
      s = requestSpot(s, { ...base, ...pool }, { persistent: false, onInterrupt: 'terminate', fleetId: f.id }, now)
    }
    note('Target capacity is met or on its way.')
  } catch (e) { note((e as Error).message) }
  return s
}

// ---- Commitments and reservations ----
const span = (years: number, payment: Payment) => { need(years === 1 || years === 3, 'Choose 1 or 3 years.'); need(PAYMENTS.some(([p]) => p === payment), 'Choose a payment option.') }
export function buyReserved(s: State, x: Omit<Reserved, 'id' | 'bought'>, now = Date.now()): State {
  need(INSTANCE_TYPES[x.type], 'Choose an instance type.'); wholeNumber(x.count, 1, 20, 'Quantity'); span(x.years, x.payment)
  return log({ ...s, reserved: [...s.reserved, { ...x, id: newId('ri'), bought: now }] }, `PurchaseReservedInstancesOffering ${x.count} × ${x.type}`, now)
}
/** Only convertible reservations can change type, and the new one must be worth at least as much. */
export function exchangeReserved(s: State, id: string, type: string, now = Date.now()): State {
  const r = must(s.reserved, x => x.id === id, 'Reservation not found.')
  need(r.convertible, 'Only Convertible Reserved Instances can change the instance type.')
  need(INSTANCE_TYPES[type] && INSTANCE_TYPES[type].price >= INSTANCE_TYPES[r.type].price, 'Exchange for a type of equal or higher value.')
  return log({ ...s, reserved: s.reserved.map(x => (x.id === id ? { ...x, type } : x)) }, `AcceptReservedInstancesExchangeQuote ${id}`, now)
}
export function buySavingsPlan(s: State, x: Omit<SavingsPlan, 'id' | 'bought'>, now = Date.now()): State {
  need(x.commit >= 0.001 && x.commit <= 100, 'Commit between $0.001 and $100 per hour.'); span(x.years, x.payment)
  return log({ ...s, savings: [...s.savings, { ...x, id: newId('sp'), bought: now }] }, 'CreateSavingsPlan', now)
}
export function allocateHost(s: State, family: string, az: string, now = Date.now()): State {
  need(['m5', 'c5', 'r5'].includes(family), 'Choose a host family.')
  return log({ ...s, hosts: [...s.hosts, { id: newId('h'), family, az, cpus: 96 }] }, 'AllocateHosts ' + family, now)
}
export function releaseHost(s: State, id: string, now = Date.now()): State {
  need(!s.instances.some(i => i.hostId === id && live(i)), 'Terminate the instances on this host first.')
  return log({ ...s, hosts: s.hosts.filter(h => h.id !== id) }, 'ReleaseHosts ' + id, now)
}
export function reserveCapacity(s: State, type: string, az: string, count: number, now = Date.now()): State {
  need(INSTANCE_TYPES[type], 'Choose an instance type.'); wholeNumber(count, 1, 20, 'Quantity')
  need(s.shortage !== az, `InsufficientInstanceCapacity: ${az} has no spare capacity now. Reserve before you need it.`)
  return log({ ...s, capacity: [...s.capacity, { id: newId('cr'), type, az, count }] }, `CreateCapacityReservation ${count} × ${type}`, now)
}
export const cancelCapacity = (s: State, id: string, now = Date.now()): State => log({ ...s, capacity: s.capacity.filter(c => c.id !== id) }, 'CancelCapacityReservation ' + id, now)
export const capacityUsed = (s: State, c: CapacityReservation) => Math.min(c.count, s.instances.filter(i => onHardware(i) && i.type === c.type && zoneOfInstance(s, i) === c.az && !i.spot && !i.tenancy).length)
export const setShortage = (s: State, shortage: string, now = Date.now()): State => log({ ...s, shortage }, shortage ? 'Simulation: capacity shortage in ' + shortage : 'Simulation: capacity shortage ended', now)

export interface BillLine { key: string; what: string; how: string; hourly: number }
/** Hourly cost of what runs now. Reserved Instances apply first, then Savings Plans, then On-Demand. */
export function bill(s: State, now = Date.now()): { lines: BillLine[]; hourly: number; onDemand: number } {
  const lines: BillLine[] = [], running = s.instances.filter(i => i.state === 'running' || i.state === 'rebooting')
  const left = s.reserved.map(r => ({ r, n: r.count })), plans = s.savings.map(p => ({ p, room: p.commit }))
  let onDemand = 0
  for (const i of running) {
    const od = INSTANCE_TYPES[i.type].price, add = (how: string, hourly: number) => lines.push({ key: i.id, what: `${i.name} · ${i.type}`, how, hourly: round(hourly) })
    onDemand += od
    if (i.spot) { add('Spot', spotPrice(s, i.type, zoneOfInstance(s, i), now)); continue }
    if (i.hostId) { add('Included in the Dedicated Host', 0); continue }
    const ri = left.find(x => x.n > 0 && x.r.type === i.type)
    if (ri && !i.tenancy) { ri.n--; add('Covered by a Reserved Instance', 0); continue }
    let rest = od * (i.tenancy ? 1.1 : 1), covered = false
    for (const x of plans.filter(x => !x.p.family || x.p.family === familyOf(i.type))) {
      const share = committedShare(!x.p.family, x.p.years, x.p.payment), use = Math.min(x.room, rest * share)
      if (use <= 0) continue
      x.room -= use; rest -= use / share; covered = true
    }
    add(covered ? (rest > 0.00005 ? 'Savings Plan, then On-Demand for the rest' : 'Covered by a Savings Plan') : i.tenancy ? 'On-Demand, dedicated hardware' : 'On-Demand', Math.max(0, rest))
  }
  for (const r of s.reserved) lines.push({ key: r.id, what: `${r.count} × ${r.type} ${r.convertible ? 'convertible ' : ''}reservation`, how: `${r.years} year, billed whether used or not`, hourly: round(r.count * INSTANCE_TYPES[r.type].price * committedShare(r.convertible, r.years, r.payment)) })
  for (const p of s.savings) lines.push({ key: p.id, what: p.family ? `EC2 Savings Plan (${p.family})` : 'Compute Savings Plan', how: `${p.years} year commitment, billed whether used or not`, hourly: p.commit })
  for (const h of s.hosts) lines.push({ key: h.id, what: `Dedicated Host ${h.family}`, how: 'Whole server, per host', hourly: round(INSTANCE_TYPES[h.family + '.large'].price * 48 * 1.1) })
  for (const c of s.capacity) { const spare = c.count - capacityUsed(s, c); if (spare) lines.push({ key: c.id, what: `${spare} unused ${c.type} reserved capacity`, how: 'On-Demand rate even when idle', hourly: round(spare * INSTANCE_TYPES[c.type].price) }) }
  const gib = s.volumes.reduce((n, v) => n + v.size, 0), ips = running.filter(i => i.publicIp).length + s.eips.filter(e => !running.some(i => i.id === e.usedBy)).length
  if (gib) lines.push({ key: 'ebs', what: `EBS volumes, ${gib} GiB`, how: 'Billed even when instances are stopped', hourly: round((gib * 0.08) / 730) })
  if (ips) lines.push({ key: 'ipv4', what: `${ips} public IPv4 address${ips > 1 ? 'es' : ''}`, how: 'Includes Elastic IPs that nothing uses', hourly: round(ips * 0.005) })
  return { lines, hourly: round(lines.reduce((n, l) => n + l.hourly, 0)), onDemand: round(onDemand) }
}

// ---- Placement groups ----
export function createPlacement(s: State, name: string, strategy: PlacementGroup['strategy'], partitions: number, now = Date.now()): State {
  uniqueName(name, s.placements)
  if (strategy === 'partition') wholeNumber(partitions, 1, 7, 'Partitions')
  return log({ ...s, placements: [...s.placements, { id: newId('pg'), name, strategy, partitions: strategy === 'partition' ? partitions : 0 }] }, `CreatePlacementGroup ${name} (${strategy})`, now)
}
export function deletePlacement(s: State, id: string, now = Date.now()): State {
  need(!s.instances.some(i => i.placement === id && live(i)), 'InvalidPlacementGroup.InUse: terminate its instances first.')
  return log({ ...s, placements: s.placements.filter(p => p.id !== id) }, 'DeletePlacementGroup ' + id, now)
}
/** Breaks one rack. Everything on it fails its status checks until it is stopped and started, which moves it. */
export function failRack(s: State, rack: string, now = Date.now()): State {
  const hit = s.instances.filter(i => i.rack === rack && i.state === 'running')
  need(hit.length, 'No running instance is on this hardware.')
  return log({ ...s, instances: s.instances.map(i => (hit.includes(i) ? { ...i, impaired: true } : i)) }, `Simulation: ${rack} failed and took down ${hit.length} instance${hit.length > 1 ? 's' : ''}`, now)
}

// ---- Network interfaces ----
const subnetIp = (s: State, subnetId: string) => {
  const c = parseCidr(s.subnets.find(n => n.id === subnetId)!.cidr)!, used = new Set([...s.instances.filter(i => i.subnetId === subnetId && i.state !== 'terminated').map(i => i.privateIp), ...s.enis.map(e => e.ip)])
  for (let n = c.start + 4; n < c.end; n++) if (!used.has(ipText(n))) return ipText(n)
  throw new Error('InsufficientFreeAddressesInSubnet')
}
export const macOf = (id: string) => '06:' + (hash(id).toString(16) + '0a1b2c3d4e').slice(0, 10).match(/../g)!.join(':')
export function createEni(s: State, name: string, subnetId: string, groupId: string, now = Date.now()): State {
  const n = must(s.subnets, x => x.id === subnetId, 'Choose a subnet.')
  need(s.groups.find(g => g.id === groupId)?.vpcId === n.vpcId, 'Choose a security group in the VPC of the subnet.')
  const id = newId('eni')
  return log({ ...s, enis: [...s.enis, { id, name: name.trim(), subnetId, groupId, ip: subnetIp(s, subnetId), mac: macOf(id), instanceId: '' }] }, 'CreateNetworkInterface ' + id, now)
}
export function attachEni(s: State, id: string, instanceId: string, now = Date.now()): State {
  const e = must(s.enis, x => x.id === id, 'Network interface not found.'), i = must(s.instances, x => x.id === instanceId, 'Choose an instance.')
  need(!e.instanceId, 'InvalidNetworkInterface.InUse: detach the interface first.')
  need(i.state === 'running' || i.state === 'stopped', 'The instance must be running or stopped.')
  need(zoneOf(s, e.subnetId) === zoneOfInstance(s, i), `A network interface is tied to its Availability Zone, ${zoneOf(s, e.subnetId)}. This instance is in ${zoneOfInstance(s, i)}.`)
  need(s.enis.filter(x => x.instanceId === instanceId).length + 1 < INSTANCE_TYPES[i.type].enis, `AttachmentLimitExceeded: ${i.type} supports ${INSTANCE_TYPES[i.type].enis} interfaces, including the primary one.`)
  return log({ ...s, enis: s.enis.map(x => (x === e ? { ...x, instanceId } : x)) }, `AttachNetworkInterface ${id} to ${instanceId}`, now)
}
export const detachEni = (s: State, id: string, now = Date.now()): State => log({ ...s, enis: s.enis.map(e => (e.id === id ? { ...e, instanceId: '' } : e)) }, 'DetachNetworkInterface ' + id, now)
export function deleteEni(s: State, id: string, now = Date.now()): State {
  need(!s.enis.find(e => e.id === id)?.instanceId, 'InvalidNetworkInterface.InUse: detach the interface first.')
  return log({ ...s, enis: s.enis.filter(e => e.id !== id) }, 'DeleteNetworkInterface ' + id, now)
}
/** Every interface of an instance, with the primary one first. */
export const interfacesOf = (s: State, i: Instance) => [{ id: 'eni-0' + i.id.slice(-8), device: 'eth0', ip: i.privateIp, publicIp: i.publicIp, mac: macOf(i.id), groups: groupsOf(i) }, ...s.enis.filter(e => e.instanceId === i.id).map((e, n) => ({ id: e.id, device: 'eth' + (n + 1), ip: e.ip, publicIp: undefined, mac: e.mac, groups: [e.groupId] }))]

export function tickCompute(state: State, now = Date.now()): State {
  let s = state
  for (const f of s.fleets) s = stepFleet(s, f, now)
  for (const r of s.spotRequests) if (r.state === 'open' || r.state === 'active') s = stepSpot(s, r, now)
  if (Object.values(s.spikes).some(end => end <= now)) s = { ...s, spikes: Object.fromEntries(Object.entries(s.spikes).filter(([, end]) => end > now)) }
  return s
}
