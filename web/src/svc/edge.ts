import { hash, need } from '../model'
import { sendRequests } from '../sim/balancing'
import { balancers, bucketsAnd, chk, clip, instances, int, many, metric, multi, n, nameOf, of, sel, t, type Ctx, type Item, type Out, type Pair, type Service } from './kit'
import { putRecord } from './messaging'

export const EDGES: [string, string, number][] = [['Mumbai', 'IN', 0], ['Singapore', 'SG', 55], ['Frankfurt', 'DE', 110], ['London', 'GB', 120], ['New York', 'US', 190], ['São Paulo', 'BR', 300]]
const places: Pair[] = EDGES.map(([city, code]) => [code, city])
interface Req { path: string; ip: string; country: string; body?: string }
const inRange = (ip: string, cidr: string) => { const [a, bits = '32'] = cidr.split('/'), v = (x: string) => x.split('.').reduce((p, q) => p * 256 + Number(q), 0), size = 2 ** (32 - Number(bits)); return Math.floor(v(ip) / size) === Math.floor(v(a) / size) }
/** Runs the web ACL attached to a resource. Returns the name of the rule that blocked the request, or an empty text. */
export function checkWaf(c: Ctx, target: string, r: Req): string {
  const acl = c.list('web-acl').find(i => i.d.targets?.includes(target))
  return acl ? judge(c, acl, r) : ''
}
function judge(c: Ctx, acl: Item, r: Req): string {
  const text = decodeURIComponent((r.path + ' ' + (r.body ?? '')).replace(/%(?![0-9a-f]{2})/gi, '')), hits = [...(acl.d.hits ?? []).filter((x: any) => c.now - x.t < 60000), { ip: r.ip, t: c.now }]
  c.patch(acl.id, { hits: hits.slice(-300) })
  for (const x of acl.d.rules) {
    const match = x.type === 'ip' ? many(x.value).some(v => inRange(r.ip, v)) : x.type === 'geo' ? many(x.value).includes(r.country) : x.type === 'sqli' ? /('|%27)\s*(or|and|union)|union\s+select|;\s*drop\s/i.test(text) : x.type === 'xss' ? /<script|javascript:|onerror\s*=/i.test(text) : x.type === 'string' ? text.includes(x.value) : hits.filter((h: any) => h.ip === r.ip).length > Number(x.value)
    if (match) { c.note(acl.id, `${x.action} · ${x.name} · ${r.ip} ${clip(r.path, 50)}`); metric(c, 'WAF', acl.name + '/' + (x.action === 'Block' ? 'Blocked' : 'Allowed') + 'Requests', 1); return x.action === 'Block' ? `AWS WAF rule "${x.name}"` : '' }
  }
  return acl.d.action === 'Block' ? 'the default action of the web ACL' : ''
}
const attachable = (s: any): Pair[] => [...balancers(s), ...of('distribution', 'api', 'pool')(s)]

/** Gets an object from the origin of a distribution. */
function origin(c: Ctx, id: string, path: string, oac: boolean): { code: number; body: string } {
  const b = c.s.buckets.find(x => x.name === id)
  if (b) { const key = path.replace(/^\//, '') || 'index.html', o = b.objects.find((x: any) => x.key === key); return !oac && b.blockPublic !== false ? { code: 403, body: 'AccessDenied: the bucket is private. Turn on origin access control.' } : o ? { code: 200, body: (o as any).body ?? '' } : { code: 404, body: 'NoSuchKey: ' + key } }
  const l = c.s.loadBalancers.find(x => x.id === id)
  if (l) { const r = sendRequests(c.s, id, { port: l.listeners[0]?.port ?? 80, host: 'example.com', path, count: 1, client: 'cloudfront' }, c.now); return { code: r.ok ? 200 : Number(r.status.slice(0, 3)) || 502, body: r.detail } }
  const i = c.s.instances.find(x => x.id === id)
  return i?.state === 'running' && i.publicIp && i.web ? { code: 200, body: i.name + ' answered' } : { code: 502, body: 'The origin did not answer. An EC2 origin needs a public address and a web server.' }
}
const FN: Record<string, string> = { header: 'Add a security header', redirect: 'Redirect /old to /new', auth: 'Require a valid token header' }

export const edge: Service[] = [
  { key: 'cloudfront', name: 'CloudFront', group: 'Networking', about: 'Content delivery close to users', prefix: 'cloudfront', notBuilt: 'field-level encryption and custom cache behaviors for each path.', kinds: [{
    key: 'distribution', one: 'Distribution', many: 'Distributions', about: 'CloudFront caches content at edge locations around the world, so users get it faster and the origin does less work.',
    fields: [sel('origin', 'Origin', bucketsAnd(balancers, instances)), chk('oac', 'Origin access control: only CloudFront can read the bucket', true), sel('backup', 'Second origin for failover', bucketsAnd(balancers), undefined, 'None'), n('ttl', 'Cache time (seconds)', 300), sel('geo', 'Geographic restriction', [['', 'None'], ['allow', 'Allow only these countries'], ['block', 'Block these countries']]), multi('countries', 'Countries', places), chk('https', 'Redirect HTTP to HTTPS', true), sel('fn', 'CloudFront Function on viewer request', Object.entries(FN) as Pair[], undefined, 'None'), sel('lambda', 'Lambda@Edge on origin request', of('function'), undefined, 'None'), chk('signed', 'Require signed URLs'), sel('logs', 'Real-time logs to Kinesis', of('stream'), undefined, 'Off'), sel('price', 'Price class', ['All edge locations', 'Class 200: without the most expensive', 'Class 100: only the cheapest'])],
    create: (_c, v) => { need(v.origin, 'Choose an origin. Create a bucket or a load balancer first.'); return { ms: 6000, d: { ...v, ttl: int(v.ttl, 0, 31536000, 'Cache time'), cache: {}, hits: 0, misses: 0 } } },
    facts: (i, s) => [['Origin', nameOf(s, i.d.origin)], ['Domain', hash(i.id).toString(36) + '.cloudfront.net'], ['Hit rate', i.d.hits + i.d.misses ? Math.round((i.d.hits / (i.d.hits + i.d.misses)) * 100) + '%' : '–'], ['Cache time', i.d.ttl + ' s'], ['Origin access control', i.d.oac ? 'On' : 'Off'], ['Countries', i.d.geo ? `${i.d.geo} ${i.d.countries}` : 'All'], ['Second origin', nameOf(s, i.d.backup)], ['Edge code', [i.d.fn && FN[i.d.fn], i.d.lambda && nameOf(s, i.d.lambda)].filter(Boolean).join(', ')], ['Price class', i.d.price]],
    tables: (i, _s, now) => [['Cached at edge locations', Object.entries(i.d.cache).filter(([, x]: any) => x.until > now).map(([k, x]: any) => ({ Edge: EDGES.find(e => e[1] === k.split(' ')[0])?.[0] ?? '', Path: k.split(' ')[1], 'Expires in': Math.ceil((x.until - now) / 1000) + ' s' }))]],
    acts: [
      { label: 'Request a page', iam: 'GetDistribution', fields: [t('path', 'Path', '/index.html'), sel('country', 'User near', places), sel('protocol', 'Protocol', ['https', 'http']), t('token', 'Signature or token', '', 'Any text when the distribution needs one.')], run: (c, i, v): Out => {
        const d = i.d, far = EDGES.find(e => e[1] === v.country)!, ip = '198.51.100.' + ((hash(v.country) >>> 0) % 250), row = (code: string, x: string, ms: number, text: string) => [{ Status: code, 'X-Cache': x, Edge: far[0], Time: ms + ' ms', Body: clip(text) }]
        need(v.path.startsWith('/'), 'A path starts with /.')
        if (d.https && v.protocol === 'http') return row('301', 'Redirect', 8, 'Go to https')
        if (d.geo && (d.geo === 'allow') !== many(d.countries).includes(v.country)) return row('403', 'Error from cloudfront', 8, 'Your country is blocked by a geographic restriction.')
        const waf = checkWaf(c, i.id, { path: v.path, ip, country: v.country }); if (waf) return row('403', 'Error from cloudfront', 8, 'Blocked by ' + waf)
        if (d.signed && !v.token) return row('403', 'Error from cloudfront', 8, 'MissingKey: use a signed URL or signed cookies.')
        if (d.fn === 'redirect' && v.path === '/old') return row('302', 'FunctionGeneratedResponse', 6, 'Location: /new')
        if (d.fn === 'auth' && !v.token) return row('401', 'FunctionGeneratedResponse', 6, 'No token')
        const key = v.country + ' ' + v.path, old = d.cache[key]
        if (d.logs && c.find(d.logs)) putRecord(c, d.logs, ip, v.path)
        if (old?.until > c.now) { c.patch(i.id, { hits: d.hits + 1 }); return row('200', 'Hit from cloudfront', 12, old.body) }
        if (d.lambda) c.note(i.id, 'Lambda@Edge: ' + clip(c.deliver(d.lambda, { uri: v.path }), 80))
        let r = origin(c, d.origin, v.path, !!d.oac), from = 'origin'
        if (r.code >= 400 && d.backup) { r = origin(c, d.backup, v.path, !!d.oac); from = 'second origin' }
        c.patch(i.id, { misses: d.misses + 1, cache: r.code === 200 ? { ...d.cache, [key]: { body: clip(r.body, 400), until: c.now + d.ttl * 1000 } } : d.cache })
        return row(String(r.code), `Miss from cloudfront (${from})`, 40 + far[2], r.body)
      } },
      { label: 'Create invalidation', fields: [t('paths', 'Paths', '/*', 'Use /* for everything, or /images/*.')], run: (c, i, v) => { const test = many(v.paths).map(p => new RegExp('^' + p.replace(/[.+?^$()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')); const keep = Object.fromEntries(Object.entries(i.d.cache).filter(([k]) => !test.some(x => x.test(k.split(' ')[1])))); c.patch(i.id, { cache: keep }); return `${Object.keys(i.d.cache).length - Object.keys(keep).length} cached copies removed. The next request goes to the origin.` } },
    ],
  }] },
  { key: 'globalaccelerator', name: 'Global Accelerator', group: 'Networking', about: 'Two fixed anycast addresses for your app', prefix: 'globalaccelerator', kinds: [{
    key: 'accelerator', one: 'Accelerator', many: 'Accelerators', about: 'Two static addresses lead users to the nearest edge location, and then traffic travels on the AWS network. Nothing is cached. It suits TCP and UDP, fixed addresses and fast failover.',
    fields: [multi('regions', 'Endpoint Regions', ['ap-south-1', 'eu-central-1', 'us-east-1'], 'ap-south-1,us-east-1'), sel('port', 'Listener', ['TCP 80 and 443', 'UDP 5000 (gaming)', 'TCP 1883 (IoT)'])], create: (c, v) => { need(v.regions, 'Choose at least one Region.'); const k = hash(c.now + '') >>> 0; return { ms: 4000, d: { ...v, ips: [`75.2.${k % 250}.${k % 97}`, `99.83.${k % 199}.${k % 89}`], down: [], dial: {} } } },
    facts: i => [['Static addresses', i.d.ips.join(', ')], ['Listener', i.d.port], ['Regions', i.d.regions]], tables: i => [['Endpoint groups', many(i.d.regions).map(r => ({ Region: r, Health: i.d.down.includes(r) ? 'unhealthy' : 'healthy', 'Traffic dial': (i.d.dial[r] ?? 100) + '%' }))]],
    acts: [
      { label: 'Connect from', iam: 'DescribeAccelerator', fields: [sel('country', 'User near', places)], run: (_c, i, v) => { const base: Record<string, Record<string, number>> = { 'ap-south-1': { IN: 10, SG: 60, DE: 115, GB: 120, US: 190, BR: 300 }, 'eu-central-1': { IN: 115, SG: 160, DE: 8, GB: 15, US: 85, BR: 200 }, 'us-east-1': { IN: 190, SG: 220, DE: 90, GB: 75, US: 8, BR: 115 } }, up = many(i.d.regions).filter(r => !i.d.down.includes(r) && (i.d.dial[r] ?? 100) > 0).sort((a, b) => base[a][v.country] - base[b][v.country]); return up.length ? [{ 'Edge location': EDGES.find(e => e[1] === v.country)![0], Address: i.d.ips[0], 'Sent to': up[0], Latency: Math.round(base[up[0]][v.country] * 0.7) + ' ms', 'Over the internet': base[up[0]][v.country] + ' ms' }] : 'No healthy endpoint is available.' } },
      { label: 'Break or repair a Region', iam: 'UpdateEndpointGroup', fields: [sel('region', 'Region', (_s, i) => many(i?.d.regions).map(r => [r, r]))], run: (c, i, v) => { const down = i.d.down.includes(v.region); c.patch(i.id, { down: down ? i.d.down.filter((r: string) => r !== v.region) : [...i.d.down, v.region] }); return down ? v.region + ' is healthy again.' : `${v.region} failed its health check. Traffic moves in less than a minute, and the addresses stay the same.` } },
      { label: 'Set traffic dial', iam: 'UpdateEndpointGroup', fields: [sel('region', 'Region', (_s, i) => many(i?.d.regions).map(r => [r, r])), n('dial', 'Percent', 50)], run: (c, i, v) => c.patch(i.id, { dial: { ...i.d.dial, [v.region]: int(v.dial, 0, 100, 'Percent') } }) },
    ],
  }] },
  { key: 'waf', name: 'WAF and Shield', group: 'Security', about: 'Filter web requests and stop attacks', prefix: 'wafv2', notBuilt: 'bot control and paid Marketplace rules.', kinds: [
    { key: 'web-acl', one: 'Web ACL', many: 'Web ACLs', about: 'A web ACL filters HTTP requests (layer 7). Attach it to an Application Load Balancer, API Gateway, CloudFront or Cognito. A Network Load Balancer cannot use it.', fields: [sel('action', 'Default action', ['Allow', 'Block'])], create: (_c, v) => ({ d: { ...v, rules: [], targets: [] } }),
      facts: (i, s) => [['Default action', i.d.action], ['Rules', i.d.rules.length], ['Protects', i.d.targets.map((x: string) => nameOf(s, x)).join(', ')], ['Capacity', i.d.rules.length * 50 + ' of 1500 units']], tables: i => [['Rules, first match wins', i.d.rules.map((r: any, k: number) => ({ Priority: k, Name: r.name, Type: r.type, Value: r.value || '–', Action: r.action }))]],
      acts: [
        { label: 'Add rule', iam: 'UpdateWebACL', fields: [t('name', 'Rule name', 'block-sql-injection'), sel('type', 'Type', [['sqli', 'SQL injection'], ['xss', 'Cross-site scripting'], ['ip', 'IP set'], ['geo', 'Country codes'], ['rate', 'Requests per minute from one address'], ['string', 'Request contains text']]), t('value', 'Value', '', 'Addresses such as 203.0.113.0/24, countries such as IN,US, a number, or text.'), sel('action', 'Action', ['Block', 'Allow'])], run: (c, i, v) => { need(v.value || ['sqli', 'xss'].includes(v.type), 'This rule needs a value.'); need(v.type !== 'ip' || many(v.value).every(x => /^\d+(\.\d+){3}(\/\d+)?$/.test(x)), 'Enter IPv4 addresses or ranges.'); if (v.type === 'rate') int(v.value, 10, 2e9, 'Rate'); c.patch(i.id, { rules: [...i.d.rules, v] }) } },
        { label: 'Associate resource', iam: 'AssociateWebACL', fields: [sel('target', 'Resource', attachable)], run: (c, i, v) => { need(v.target, 'Choose a resource.'); const lb = c.s.loadBalancers.find(l => l.id === v.target); need(!lb || lb.type === 'application', 'WAF works at layer 7, so it cannot protect a Network Load Balancer.'); need(!c.list('web-acl').some(a => a.d.targets.includes(v.target)), 'That resource already has a web ACL.'); c.patch(i.id, { targets: [...i.d.targets, v.target] }) } },
        { label: 'Test request', iam: 'GetSampledRequests', fields: [t('path', 'Path and query', "/search?q=' OR 1=1"), t('ip', 'Client IP address', '203.0.113.9'), sel('country', 'Country', places), t('body', 'Body')], run: (c, i, v) => { const why = judge(c, i, v as any); return why ? '403 Forbidden · blocked by ' + why : '200 OK · allowed' } },
        { label: 'Remove all rules', iam: 'UpdateWebACL', when: i => i.d.rules.length > 0, danger: 'Remove all rules?', run: (c, i) => c.patch(i.id, { rules: [] }) },
      ], remove: (_c, i) => need(!i.d.targets.length, 'WAFAssociatedItemException: this web ACL still protects a resource.') },
    { key: 'shield', one: 'Protection', many: 'Shield protections', about: 'Shield Standard is free and always on against common layer 3 and 4 attacks. Shield Advanced costs about $3,000 a month per organization, and adds a response team, layer 7 help and protection from attack bills.', fields: [sel('target', 'Resource', s => [...attachable(s), ...of('accelerator')(s)])], create: (_c, v) => { need(v.target, 'Choose a resource to protect.'); return { d: v } }, facts: (i, s) => [['Resource', nameOf(s, i.d.target)], ['Plan', 'Shield Advanced']],
      acts: [{ label: 'Simulate attack', iam: 'DescribeAttack', fields: [sel('type', 'Attack', ['SYN flood', 'UDP reflection', 'HTTP flood'])], run: (c, i, v) => { const text = `${v.type} against ${nameOf(c.s, i.d.target)}: peak 1.2 million packets/s. ${v.type === 'HTTP flood' ? 'Shield Advanced created a WAF rule for it.' : 'Dropped at the AWS edge.'} Users noticed nothing.`; c.note(i.id, text); return text } }] },
    { key: 'fw-policy', one: 'Policy', many: 'Firewall Manager policies', about: 'Firewall Manager applies the same security rules to every account of an organization. New resources get the rules by themselves.', fields: [sel('type', 'Policy type', ['WAF', 'Shield Advanced', 'Security groups', 'Network Firewall', 'Route 53 Resolver DNS Firewall']), sel('acl', 'Web ACL for WAF policies', of('web-acl'), undefined, 'None')], create: (c, v) => { need(c.list('org-account').length, 'Firewall Manager needs AWS Organizations. Create an account there first.'); need(v.type !== 'WAF' || v.acl, 'Choose a web ACL.'); return { d: v } }, facts: (i, s) => [['Type', i.d.type], ['Web ACL', nameOf(s, i.d.acl)], ['Accounts covered', s.items.filter(x => x.kind === 'org-account').length + 1]],
      acts: [{ label: 'Apply now', iam: 'PutPolicy', run: (c, i) => { if (i.d.type !== 'WAF') return 'Applied to every account.'; const acl = c.get(i.d.acl), all = c.list('web-acl').flatMap(a => a.d.targets), free = attachable(c.s).map(([id]) => id).filter(id => !all.includes(id) && c.s.loadBalancers.find(l => l.id === id)?.type !== 'network'); c.patch(acl.id, { targets: [...acl.d.targets, ...free] }); return `${free.length} unprotected resources now use ${acl.name}.` } }] },
  ] },
]

