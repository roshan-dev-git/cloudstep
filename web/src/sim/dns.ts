import { hash, log, must, need, newId, parseCidr, wholeNumber, type State } from '../model'
import { targetHealth } from './balancing'

export type RecordType = 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS'
export type Routing = 'simple' | 'weighted' | 'latency' | 'failover' | 'geolocation' | 'multivalue' | 'ip'
export const ROUTING: Record<Routing, string> = { simple: 'Simple', weighted: 'Weighted', latency: 'Latency', failover: 'Failover', geolocation: 'Geolocation', multivalue: 'Multivalue answer', ip: 'IP-based' }
export interface HostedZone { id: string; name: string; vpcIds: string[]; isPrivate: boolean }
export interface DnsRecord {
  id: string; zoneId: string; name: string; type: RecordType; values: string[]; /** Load balancer ID for an alias record. */ alias?: string; ttl: number
  routing: Routing; /** Weight, Region, PRIMARY/SECONDARY, location or CIDR, depending on the routing policy. */ key: string; healthCheckId?: string
}
export interface HealthCheck { id: string; name: string; kind: 'endpoint' | 'calculated'; target: string; children: string[]; threshold: number; /** Endpoint status, set by hand to practise failover. */ up: boolean }

export const CLIENTS = [
  { name: 'Mumbai, India', ip: '203.0.113.25', country: 'IN', continent: 'AS', latency: { 'ap-south-1': 8, 'ap-southeast-1': 62, 'eu-central-1': 122, 'us-east-1': 190 } },
  { name: 'Singapore', ip: '192.0.2.10', country: 'SG', continent: 'AS', latency: { 'ap-south-1': 60, 'ap-southeast-1': 5, 'eu-central-1': 160, 'us-east-1': 230 } },
  { name: 'Berlin, Germany', ip: '192.0.2.140', country: 'DE', continent: 'EU', latency: { 'ap-south-1': 125, 'ap-southeast-1': 165, 'eu-central-1': 10, 'us-east-1': 95 } },
  { name: 'New York, USA', ip: '198.51.100.77', country: 'US', continent: 'NA', latency: { 'ap-south-1': 195, 'ap-southeast-1': 225, 'eu-central-1': 88, 'us-east-1': 9 } },
] as { name: string; ip: string; country: string; continent: string; latency: Record<string, number> }[]
export const REGIONS = Object.keys(CLIENTS[0].latency)
export const LOCATIONS: Record<string, string> = { default: 'Default', AS: 'Asia', EU: 'Europe', NA: 'North America', IN: 'India', SG: 'Singapore', DE: 'Germany', US: 'United States' }

const DOMAIN = /^([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/, HOST = /^(\*\.)?([a-z0-9_-]{1,63}\.)+[a-z]{2,63}$/
const isIp = (v: string) => /^\d+\.\d+\.\d+\.\d+$/.test(v) && !!parseCidr(v + '/32')

export function createZone(s: State, name: string, vpcIds: string[], isPrivate: boolean, now = Date.now()): State {
  need(DOMAIN.test(name), 'Enter a domain name such as example.com.')
  need(!isPrivate || vpcIds.length, 'A private hosted zone needs at least one VPC.')
  need(!s.zones.some(z => z.name === name && z.isPrivate === isPrivate), 'You already have this hosted zone.')
  const zone: HostedZone = { id: 'Z' + newId('x').slice(3, 16).toUpperCase(), name, isPrivate, vpcIds: isPrivate ? vpcIds : [] }
  const ns = [1, 2, 3, 4].map(n => `ns-${hash(name + n) % 2048}.awsdns-${String(hash(name + n) % 64).padStart(2, '0')}.${['com', 'net', 'org', 'co.uk'][n - 1]}`)
  const record: DnsRecord = { id: newId('rr'), zoneId: zone.id, name, type: 'NS', values: ns, ttl: 172800, routing: 'simple', key: '' }
  return log({ ...s, zones: [...s.zones, zone], records: [...s.records, record] }, 'CreateHostedZone ' + name, now)
}
export function deleteZone(s: State, id: string, now = Date.now()): State {
  need(!s.records.some(r => r.zoneId === id && r.type !== 'NS'), 'HostedZoneNotEmpty: delete its records first.')
  return log({ ...s, zones: s.zones.filter(z => z.id !== id), records: s.records.filter(r => r.zoneId !== id) }, 'DeleteHostedZone ' + id, now)
}

export type RecordInput = Omit<DnsRecord, 'id' | 'name'> & { sub: string }
export function createRecord(s: State, input: RecordInput, now = Date.now()): State {
  const zone = must(s.zones, z => z.id === input.zoneId, 'Hosted zone not found.')
  const name = (input.sub.trim() ? input.sub.trim().toLowerCase() + '.' : '') + zone.name, { type, routing, key } = input
  const values = input.alias ? [] : input.values.map(v => v.trim()).filter(Boolean)
  need(HOST.test(name), 'Enter a valid record name.')
  need(type !== 'NS', 'Route 53 created the name servers for you. This simulator does not change them.')
  need(type !== 'CNAME' || name !== zone.name, `A CNAME is not allowed at the zone apex (${zone.name}). Use an A record with an alias instead.`)
  if (input.alias) {
    need(type === 'A' || type === 'AAAA', 'An alias to a load balancer uses type A or AAAA.')
    must(s.loadBalancers, l => l.id === input.alias, 'Choose a load balancer.')
  } else {
    need(values.length, 'Enter a value.')
    wholeNumber(input.ttl, 0, 604800, 'TTL')
    if (type === 'A') need(values.every(isIp), 'An A record needs IPv4 addresses.')
    if (type === 'AAAA') need(values.every(v => /^[0-9a-f:]{2,39}$/i.test(v) && v.includes(':')), 'An AAAA record needs IPv6 addresses.')
    if (type === 'CNAME') need(values.length === 1 && HOST.test(values[0]), 'A CNAME needs exactly one host name.')
    if (type === 'MX') need(values.every(v => /^\d+ [a-z0-9.-]+$/i.test(v)), 'Write MX values as priority and server, for example 10 mail.example.com.')
  }
  const same = s.records.filter(r => r.zoneId === zone.id && r.name === name)
  need(!same.some(r => (r.type === 'CNAME') !== (type === 'CNAME')), 'A CNAME cannot share its name with other records.')
  const set = same.filter(r => r.type === type)
  need(!set.length || (routing !== 'simple' && set.every(r => r.routing === routing)), routing === 'simple' ? 'This record already exists. Use another routing policy to add more than one.' : `Records with this name and type already use ${ROUTING[set[0]?.routing]} routing.`)
  need(routing === 'multivalue' || !set.some(r => r.key === key && routing !== 'weighted'), 'There is already a record for this ' + (routing === 'failover' ? 'failover type.' : 'value.'))
  if (routing === 'weighted') wholeNumber(Number(key), 0, 255, 'Weight')
  if (routing === 'latency') need(REGIONS.includes(key), 'Choose a Region.')
  if (routing === 'failover') need(['PRIMARY', 'SECONDARY'].includes(key), 'Choose primary or secondary.')
  if (routing === 'geolocation') need(LOCATIONS[key], 'Choose a location.')
  if (routing === 'ip') need(key === '*' || parseCidr(key), 'Enter an aligned CIDR block such as 203.0.113.0/24, or * for the default.')
  if (routing === 'multivalue') need(!input.alias && values.length === 1, 'Enter one value per multivalue record. Aliases are not supported.')
  if (routing === 'simple') need(!input.healthCheckId, 'Simple routing cannot use a health check.')
  if (routing === 'failover' && key === 'PRIMARY' && !input.alias) need(input.healthCheckId, 'A primary failover record needs a health check.')
  if (input.healthCheckId) must(s.healthChecks, h => h.id === input.healthCheckId, 'Health check not found.')
  const { sub: _, ...rest } = input
  return log({ ...s, records: [...s.records, { ...rest, values, name, id: newId('rr') }] }, `ChangeResourceRecordSets CREATE ${name} ${type}`, now)
}
export const deleteRecord = (s: State, id: string, now = Date.now()): State => log({ ...s, records: s.records.filter(r => r.id !== id) }, 'ChangeResourceRecordSets DELETE', now)
/** Changes the values or TTL. Resolvers keep the old answer until its TTL ends. */
export function editRecord(s: State, id: string, values: string[], ttl: number, now = Date.now()): State {
  const r = must(s.records, x => x.id === id, 'Record not found.'), zone = must(s.zones, z => z.id === r.zoneId, 'Hosted zone not found.')
  const without = { ...s, records: s.records.filter(x => x.id !== id) }
  const next = createRecord(without, { ...r, sub: r.name === zone.name ? '' : r.name.slice(0, -zone.name.length - 1), values, ttl }, now)
  return { ...next, records: next.records.map((x, n) => (n === next.records.length - 1 ? { ...x, id } : x)) }
}

// ---- Health checks ----
export function createHealthCheck(s: State, input: Pick<HealthCheck, 'name' | 'kind' | 'target' | 'children' | 'threshold'>, now = Date.now()): State {
  need(input.name.trim() && !s.healthChecks.some(h => h.name === input.name.trim()), 'Enter a unique name.')
  if (input.kind === 'endpoint') need(isIp(input.target) || HOST.test(input.target), 'Enter an IPv4 address or host name to check.')
  else {
    need(input.children.length && input.children.every(c => s.healthChecks.some(h => h.id === c)), 'Choose the health checks to combine.')
    wholeNumber(input.threshold, 1, input.children.length, 'The number that must be healthy')
  }
  return log({ ...s, healthChecks: [...s.healthChecks, { ...input, name: input.name.trim(), id: newId('hc'), up: true }] }, 'CreateHealthCheck ' + input.name, now)
}
export const setEndpoint = (s: State, id: string, up: boolean, now = Date.now()): State => log({ ...s, healthChecks: s.healthChecks.map(h => (h.id === id ? { ...h, up } : h)) }, `Endpoint ${up ? 'recovered' : 'failed'} · ${id}`, now)
export function deleteHealthCheck(s: State, id: string, now = Date.now()): State {
  need(!s.records.some(r => r.healthCheckId === id) && !s.healthChecks.some(h => h.children.includes(id)), 'A record or a calculated health check still uses this health check.')
  return log({ ...s, healthChecks: s.healthChecks.filter(h => h.id !== id) }, 'DeleteHealthCheck ' + id, now)
}
export function checkHealthy(s: State, id: string): boolean {
  const h = s.healthChecks.find(x => x.id === id)
  if (!h) return true
  return h.kind === 'endpoint' ? h.up : h.children.filter(c => checkHealthy(s, c)).length >= h.threshold
}
export function aliasHealthy(s: State, id: string, now = Date.now()) {
  const lb = s.loadBalancers.find(l => l.id === id)
  if (!lb || lb.state !== 'active') return false
  const ids = lb.listeners.flatMap(l => [l.action, ...l.rules.map(r => r.groupId)])
  return s.targetGroups.some(g => ids.includes(g.id) && g.targets.some(t => targetHealth(s, g, t, now).state === 'healthy'))
}

// ---- Resolver ----
export interface Answer { values: string[]; ttl: number; note: string; type: string }
const balancerIp = (id: string, n: number) => '198.51.100.' + (1 + (hash(id + n) % 250))
export function resolve(s: State, query: string, type: RecordType, client: { index: number; vpcId?: string }, now = Date.now(), random = Math.random(), depth = 0): Answer {
  const name = query.trim().toLowerCase().replace(/\.$/, ''), none = (note: string): Answer => ({ values: [], ttl: 0, note, type })
  const zones = s.zones.filter(z => (name === z.name || name.endsWith('.' + z.name)) && (!z.isPrivate || (client.vpcId && z.vpcIds.includes(client.vpcId))))
    .sort((a, b) => Number(b.isPrivate) - Number(a.isPrivate) || b.name.length - a.name.length)
  const zone = zones[0]
  if (!zone) return none(s.zones.some(z => z.isPrivate && (name === z.name || name.endsWith('.' + z.name))) ? 'NXDOMAIN: this name exists only in a private hosted zone. Query it from an associated VPC.' : 'NXDOMAIN: no hosted zone here answers for this name.')
  const inZone = s.records.filter(r => r.zoneId === zone.id)
  let named = inZone.filter(r => r.name === name)
  if (!named.length) named = inZone.filter(r => r.name.startsWith('*.') && name.endsWith(r.name.slice(1)))
  if (!named.length) return none('NXDOMAIN: the hosted zone has no record with this name.')
  let set = named.filter(r => r.type === type)
  if (!set.length && type !== 'CNAME') {
    set = named.filter(r => r.type === 'CNAME')
    if (set.length && depth > 5) return none('SERVFAIL: the CNAME chain is too long.')
  }
  if (!set.length) return none(`NODATA: the name exists, but it has no ${type} record.`)
  const healthy = (r: DnsRecord) => (!r.healthCheckId || checkHealthy(s, r.healthCheckId)) && (!r.alias || r.routing === 'simple' || aliasHealthy(s, r.alias, now))
  const up = set.filter(healthy), pool = up.length ? up : set, place = CLIENTS[client.index], routing = set[0].routing
  const lost = up.length ? '' : ' Every record is unhealthy, so Route 53 treats them all as healthy.'
  let pick: DnsRecord | undefined, note = ROUTING[routing] + ' routing.'
  if (routing === 'weighted') {
    const total = pool.reduce((n, r) => n + Number(r.key), 0)
    let at = random * total
    pick = total ? pool.find(r => (at -= Number(r.key)) < 0) : pool[Math.floor(random * pool.length)]
    if (pick) note = `Weighted routing: weight ${pick.key} of ${total}.`
  } else if (routing === 'latency') {
    pick = [...pool].sort((a, b) => place.latency[a.key] - place.latency[b.key])[0]
    note = `Latency routing: ${pick.key} is ${place.latency[pick.key]} ms from ${place.name}.`
  } else if (routing === 'failover') {
    pick = up.find(r => r.key === 'PRIMARY') ?? up[0] ?? set.find(r => r.key === 'PRIMARY') ?? set[0]
    note = `Failover routing: ${pick.key.toLowerCase()} record.`
  } else if (routing === 'geolocation') {
    pick = [place.country, place.continent, 'default'].map(k => pool.find(r => r.key === k)).find(Boolean)
    if (!pick) return none(`NODATA: no record matches ${place.name} and there is no default location.`)
    note = `Geolocation routing: matched ${LOCATIONS[pick.key]}.`
  } else if (routing === 'ip') {
    const here = parseCidr(place.ip + '/32')!
    pick = pool.filter(r => { const c = parseCidr(r.key); return c && c.start <= here.start && c.end >= here.end }).sort((a, b) => parseCidr(b.key)!.size - parseCidr(a.key)!.size)[0] ?? pool.find(r => r.key === '*')
    if (!pick) return none(`NODATA: no CIDR block contains ${place.ip} and there is no default.`)
    note = `IP-based routing: ${place.ip} matched ${pick.key}.`
  } else if (routing === 'multivalue') {
    const eight = pool.slice(0, 8)
    return { values: eight.flatMap(r => r.values), ttl: Math.min(...eight.map(r => r.ttl)), type, note: `Multivalue routing: ${eight.length} healthy of ${set.length}.` + lost }
  } else pick = set[0]
  if (!pick) return none('No answer.')
  if (pick.alias) {
    const lb = s.loadBalancers.find(l => l.id === pick!.alias)
    if (!lb) return none('The alias target was deleted.')
    if (type === 'AAAA') return none('NODATA: this load balancer has IPv4 addresses only.')
    return { values: lb.subnetIds.map((_, n) => balancerIp(lb.id, n)), ttl: 60, type, note: `${note} Alias to ${lb.name}. AWS sets the TTL.` + lost }
  }
  if (pick.type === 'CNAME' && type !== 'CNAME') {
    const target = pick.values[0], lb = s.loadBalancers.find(l => l.dns === target)
    const next: Answer = lb ? { values: lb.subnetIds.map((_, n) => balancerIp(lb.id, n)), ttl: 60, type, note: `${lb.name}.` } : resolve(s, target, type, client, now, random, depth + 1)
    return { ...next, ttl: Math.min(pick.ttl, next.ttl || pick.ttl), note: `${note}${lost} CNAME to ${target}. ${next.note}` }
  }
  return { values: pick.values, ttl: pick.ttl, type: pick.type, note: note + lost }
}
