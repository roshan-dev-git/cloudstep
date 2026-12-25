// S3: objects, versions, storage classes, lifecycle rules, replication, bucket policies, websites and presigned URLs.
import { hash, log, must, need, parseCidr, wholeNumber, type State } from '../model'
import { ACCOUNT, arnOf, decide, matches, roleArn } from './iam'
import type { Session } from './iam'

export type StorageClass = 'STANDARD' | 'INTELLIGENT_TIERING' | 'STANDARD_IA' | 'ONEZONE_IA' | 'GLACIER_IR' | 'GLACIER' | 'DEEP_ARCHIVE'
export type Encryption = 'SSE-S3' | 'SSE-KMS' | 'DSSE-KMS'
export interface ObjectVersion { body: string; modified: number; storageClass?: StorageClass; /** When a newer version replaced this one. */ since?: number }
/** Older versions are kept newest first. A deleted object in a versioned bucket keeps its versions behind a delete marker. */
export interface S3Object {
  key: string; body: string; modified: number; versions?: ObjectVersion[]; deleted?: boolean
  storageClass?: StorageClass; encryption?: Encryption
  /** A temporary copy of an archived object. */ restore?: { ready: number; until: number }
  replication?: 'PENDING' | 'COMPLETED' | 'REPLICA'; changed?: number
  /** SSE-C: only a mark of the key is kept, like AWS does. */ customerKey?: string
  /** The app encrypted the data before the upload. */ clientSide?: boolean
  acl?: 'public-read'; tags?: string
}
export interface LifecycleRule { id: string; prefix: string; transitions: { days: number; to: StorageClass }[]; /** 0 means never. */ expireDays: number; noncurrentDays: number }
export interface Bucket {
  name: string; created: number; objects: S3Object[]; versioning?: boolean; region?: string
  /** Block Public Access is on unless this is false. */ blockPublic?: boolean; /** Object Ownership: ACLs are off unless this is true. */ acls?: boolean; mfaDelete?: boolean
  policy?: string; website?: { index: string; error: string }; lifecycle?: LifecycleRule[]; encryption?: Encryption
  replication?: { to: string; prefix: string; deleteMarkers: boolean }
}

export const REGIONS = ['ap-south-1', 'ap-southeast-1', 'eu-central-1', 'us-east-1']
/** In the order that lifecycle rules may move objects. */
export const CLASSES: Record<StorageClass, { label: string; zones: string; minDays: number; access: string; use: string }> = {
  STANDARD: { label: 'Standard', zones: '3 or more', minDays: 0, access: 'Milliseconds', use: 'Data you use often' },
  INTELLIGENT_TIERING: { label: 'Intelligent-Tiering', zones: '3 or more', minDays: 0, access: 'Milliseconds', use: 'Changing or unknown access patterns' },
  STANDARD_IA: { label: 'Standard-IA', zones: '3 or more', minDays: 30, access: 'Milliseconds, with a retrieval fee', use: 'Backups and disaster recovery' },
  ONEZONE_IA: { label: 'One Zone-IA', zones: '1', minDays: 30, access: 'Milliseconds, with a retrieval fee', use: 'Data you can recreate' },
  GLACIER_IR: { label: 'Glacier Instant Retrieval', zones: '3 or more', minDays: 90, access: 'Milliseconds, with a retrieval fee', use: 'Archives read about once a quarter' },
  GLACIER: { label: 'Glacier Flexible Retrieval', zones: '3 or more', minDays: 90, access: '1 minute to 12 hours', use: 'Archives that can wait' },
  DEEP_ARCHIVE: { label: 'Glacier Deep Archive', zones: '3 or more', minDays: 180, access: '12 to 48 hours', use: 'Long-term retention at the lowest cost' },
}
const ORDER = Object.keys(CLASSES) as StorageClass[]
export const DAY = 86400000, RESTORE_MS = 10000, REPLICATE_MS = 3000
export const RETRIEVAL: Record<string, Record<string, string>> = { GLACIER: { Expedited: '1 to 5 minutes', Standard: '3 to 5 hours', Bulk: '5 to 12 hours' }, DEEP_ARCHIVE: { Standard: '12 hours', Bulk: '48 hours' } }
export const classOf = (o: { storageClass?: StorageClass }) => o.storageClass ?? 'STANDARD'
export const isArchived = (o: S3Object, now = Date.now()) => ['GLACIER', 'DEEP_ARCHIVE'].includes(classOf(o)) && !(o.restore && now >= o.restore.ready && now < o.restore.until)

export function createBucket(s: State, name: string, now = Date.now(), region = REGIONS[0]): State {
  need(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name), 'Use 3 to 63 lowercase letters, digits or hyphens.')
  need(!s.buckets.some(b => b.name === name), 'A bucket with this name already exists.')
  need(REGIONS.includes(region), 'Choose a Region.')
  return log({ ...s, buckets: [...s.buckets, { name, created: now, objects: [], region, blockPublic: true }] }, 'CreateBucket ' + name, now)
}
const inBucket = (s: State, name: string, change: (b: Bucket) => Bucket): State => {
  must(s.buckets, b => b.name === name, 'NoSuchBucket: ' + name)
  return { ...s, buckets: s.buckets.map(b => (b.name === name ? change(b) : b)) }
}
const history = (o: S3Object, now: number): ObjectVersion[] => [...(o.deleted ? [] : [{ body: o.body, modified: o.modified, storageClass: o.storageClass, since: now }]), ...(o.versions ?? [])]
/** Only new changes replicate. A replica is never replicated again. */
const outgoing = (b: Bucket, key: string, now: number, deleting = false): Partial<S3Object> => (b.replication && key.startsWith(b.replication.prefix) && (!deleting || b.replication.deleteMarkers) ? { replication: 'PENDING', changed: now } : { replication: undefined })
function store(b: Bucket, key: string, body: string, now: number, extra: Partial<S3Object>): Bucket {
  const old = b.objects.find(o => o.key === key)
  return { ...b, objects: [...b.objects.filter(o => o.key !== key), { key, body, modified: now, versions: b.versioning && old ? history(old, now) : old?.versions, encryption: b.encryption ?? 'SSE-S3', ...extra }] }
}
const mark = (b: Bucket, key: string, now: number, extra: Partial<S3Object>): Bucket => ({ ...b, objects: b.objects.flatMap(o => (o.key !== key || o.deleted ? [o] : b.versioning ? [{ ...o, deleted: true, versions: history(o, now), restore: undefined, ...extra }] : [])) })
export function putObject(s: State, bucket: string, key: string, body: string, now = Date.now(), storageClass: StorageClass = 'STANDARD'): State {
  need(key.trim(), 'Enter an object key.')
  need(body.length <= 100000, 'Keep objects under 100 KB.')
  need(ORDER.includes(storageClass), 'Choose a storage class.')
  return log(inBucket(s, bucket, b => store(b, key, body, now, { storageClass, ...outgoing(b, key, now) })), 'PutObject ' + bucket + '/' + key, now)
}
/** Versioned buckets keep the data behind a delete marker. Other buckets remove it. */
export const deleteObject = (s: State, bucket: string, key: string, now = Date.now()): State => log(inBucket(s, bucket, b => mark(b, key, now, outgoing(b, key, now, true))), 'DeleteObject ' + bucket + '/' + key, now)
/** Makes an older version current. Restoring a deleted object removes its delete marker. */
export function restoreVersion(s: State, bucket: string, key: string, index: number, now = Date.now()): State {
  const version = s.buckets.find(b => b.name === bucket)?.objects.find(o => o.key === key)?.versions?.[index]
  if (!version) throw new Error('Version not found.')
  need(!['GLACIER', 'DEEP_ARCHIVE'].includes(classOf(version)), 'InvalidObjectState: this version is archived.')
  return putObject(s, bucket, key, version.body, now, version.storageClass)
}
const guardMfa = (s: State, bucket: string) => { if (s.buckets.find(b => b.name === bucket)?.mfaDelete) rootMfa(s) }
export const purgeObject = (s: State, bucket: string, key: string, now = Date.now()): State => (guardMfa(s, bucket), log(inBucket(s, bucket, b => ({ ...b, objects: b.objects.filter(o => o.key !== key) })), 'DeleteObjectVersion ' + bucket + '/' + key, now))
export function setVersioning(s: State, bucket: string, versioning: boolean, now = Date.now()): State {
  need(versioning || !s.buckets.some(b => (b.name === bucket && b.replication) || b.replication?.to === bucket), 'InvalidBucketState: replication needs versioning. Remove the replication rule first.')
  if (!versioning) guardMfa(s, bucket)
  return log(inBucket(s, bucket, b => ({ ...b, versioning, ...(versioning ? {} : { mfaDelete: false }) })), 'PutBucketVersioning ' + bucket, now)
}
export function deleteBucket(s: State, name: string, now = Date.now()): State {
  need(!s.buckets.find(b => b.name === name)?.objects.length, 'Empty the bucket first, including deleted objects that still have versions.')
  need(!s.buckets.some(b => b.replication?.to === name), 'Another bucket replicates to this one. Remove that rule first.')
  return log({ ...s, buckets: s.buckets.filter(b => b.name !== name) }, 'DeleteBucket ' + name, now)
}

// ---- Storage classes ----
const live = (s: State, bucket: string, key: string) => must(must(s.buckets, b => b.name === bucket, 'NoSuchBucket: ' + bucket).objects, o => o.key === key && !o.deleted, 'NoSuchKey: ' + key)
const inObject = (s: State, bucket: string, key: string, change: Partial<S3Object>) => inBucket(s, bucket, b => ({ ...b, objects: b.objects.map(o => (o.key === key ? { ...o, ...change } : o)) }))
export function readObject(s: State, bucket: string, key: string, now = Date.now()): S3Object {
  const o = live(s, bucket, key)
  need(!isArchived(o, now), `InvalidObjectState: the object is in ${CLASSES[classOf(o)].label}. Restore it before you read it.`)
  return o
}
/** Copies the object onto itself in another class, as AWS does. */
export function changeClass(s: State, bucket: string, key: string, to: StorageClass, now = Date.now()): State {
  const o = readObject(s, bucket, key, now)
  need(classOf(o) !== to, 'The object is already in this storage class.')
  return putObject(s, bucket, key, o.body, now, to)
}
export function restoreObject(s: State, bucket: string, key: string, tier: string, days: number, now = Date.now()): State {
  const o = live(s, bucket, key), tiers = RETRIEVAL[classOf(o)]
  need(tiers, 'InvalidObjectState: only Glacier Flexible Retrieval and Deep Archive objects need a restore.')
  need(tiers[tier], `${tier} retrieval is not available for ${CLASSES[classOf(o)].label}.`)
  need(isArchived(o, now) && !(o.restore && now < o.restore.ready), 'RestoreAlreadyInProgress: a restored copy exists or is on its way.')
  wholeNumber(days, 1, 365, 'Days')
  return log(inObject(s, bucket, key, { restore: { ready: now + RESTORE_MS, until: now + RESTORE_MS + days * DAY } }), `RestoreObject ${bucket}/${key} · ${tier}`, now)
}

// ---- Bucket settings ----
export const setEncryption = (s: State, bucket: string, encryption: Encryption, now = Date.now()): State => log(inBucket(s, bucket, b => ({ ...b, encryption })), 'PutBucketEncryption ' + bucket, now)
export function setWebsite(s: State, bucket: string, website: Bucket['website'], now = Date.now()): State {
  if (website) need(website.index && !website.index.includes('/'), 'Enter an index document such as index.html.')
  return log(inBucket(s, bucket, b => ({ ...b, website })), 'PutBucketWebsite ' + bucket, now)
}
export function addLifecycleRule(s: State, bucket: string, rule: LifecycleRule, now = Date.now()): State {
  const b = must(s.buckets, x => x.name === bucket, 'NoSuchBucket: ' + bucket), steps = [...rule.transitions].sort((x, y) => x.days - y.days)
  need(rule.id.trim(), 'Name the rule.')
  need(!b.lifecycle?.some(r => r.id === rule.id), 'A rule with this name already exists.')
  need(steps.length || rule.expireDays || rule.noncurrentDays, 'Choose at least one action.')
  steps.forEach((t, n) => {
    wholeNumber(t.days, 0, 36500, 'Transition days')
    need(t.to !== 'STANDARD' && ORDER.includes(t.to), 'Choose a storage class other than Standard.')
    need(!['STANDARD_IA', 'ONEZONE_IA'].includes(t.to) || t.days >= 30, `Objects must be at least 30 days old before they move to ${CLASSES[t.to].label}.`)
    const before = steps[n - 1]
    if (!before) return
    need(ORDER.indexOf(t.to) > ORDER.indexOf(before.to), `A lifecycle rule cannot move objects from ${CLASSES[before.to].label} to ${CLASSES[t.to].label}. Transitions only go down to colder classes.`)
    need(!['STANDARD_IA', 'ONEZONE_IA'].includes(before.to) || t.days >= before.days + 30, `Keep objects in ${CLASSES[before.to].label} for at least 30 days before the next move.`)
  })
  wholeNumber(rule.expireDays, 0, 36500, 'Expiration days')
  wholeNumber(rule.noncurrentDays, 0, 36500, 'Noncurrent version days')
  need(!rule.expireDays || !steps.length || rule.expireDays > steps[steps.length - 1].days, 'Expiration must come after the last transition.')
  return log(inBucket(s, bucket, x => ({ ...x, lifecycle: [...(x.lifecycle ?? []), { ...rule, id: rule.id.trim(), transitions: steps }] })), 'PutBucketLifecycleConfiguration ' + bucket, now)
}
export const removeLifecycleRule = (s: State, bucket: string, id: string, now = Date.now()): State => log(inBucket(s, bucket, b => ({ ...b, lifecycle: b.lifecycle?.filter(r => r.id !== id) })), 'PutBucketLifecycleConfiguration ' + bucket, now)
/** Applies the rules by object age. Returns the same bucket when nothing is due. */
function runLifecycle(b: Bucket, now: number): Bucket {
  let next = b
  for (const rule of b.lifecycle ?? []) for (const o of next.objects.filter(x => x.key.startsWith(rule.prefix))) {
    const age = (now - o.modified) / DAY, change: Partial<S3Object> = {}
    if (rule.noncurrentDays && o.versions?.some(v => now - (v.since ?? v.modified) >= rule.noncurrentDays * DAY)) change.versions = o.versions.filter(v => now - (v.since ?? v.modified) < rule.noncurrentDays * DAY)
    const to = o.deleted ? undefined : rule.transitions.filter(t => age >= t.days).pop()?.to
    if (to && ORDER.indexOf(to) > ORDER.indexOf(classOf(o))) change.storageClass = to
    if (Object.keys(change).length) next = { ...next, objects: next.objects.map(x => (x.key === o.key ? { ...x, ...change } : x)) }
    if (!o.deleted && rule.expireDays && age >= rule.expireDays) next = mark(next, o.key, now, { replication: undefined })
  }
  return next
}
/** Makes everything in the bucket older, so lifecycle rules can be watched without waiting for months. */
export function ageBucket(s: State, bucket: string, days: number, now = Date.now()): State {
  wholeNumber(days, 1, 3650, 'Days')
  const back = days * DAY, older = <T extends ObjectVersion>(v: T): T => ({ ...v, modified: v.modified - back, ...(v.since === undefined ? {} : { since: v.since - back }) })
  return log(inBucket(s, bucket, b => runLifecycle({ ...b, objects: b.objects.map(o => ({ ...older(o), versions: o.versions?.map(older), restore: o.restore && { ready: o.restore.ready - back, until: o.restore.until - back } })) }, now)), `Simulated ${days} days in ${bucket}`, now)
}
export function setReplication(s: State, bucket: string, rule: Bucket['replication'], now = Date.now()): State {
  if (rule) {
    const from = must(s.buckets, b => b.name === bucket, 'NoSuchBucket: ' + bucket), to = must(s.buckets, b => b.name === rule.to, 'Choose a destination bucket.')
    need(from !== to, 'Choose a different destination bucket.')
    need(from.versioning && to.versioning, 'InvalidRequest: versioning must be enabled on both the source and the destination bucket.')
  }
  return log(inBucket(s, bucket, b => ({ ...b, replication: rule })), 'PutBucketReplication ' + bucket, now)
}
/** S3 Batch Replication: queues objects that existed before the rule. */
export function replicateExisting(s: State, bucket: string, now = Date.now()): State {
  const rule = must(s.buckets, b => b.name === bucket, 'NoSuchBucket: ' + bucket).replication
  need(rule, 'Create a replication rule first.')
  return log(inBucket(s, bucket, b => ({ ...b, objects: b.objects.map(o => (!o.deleted && !o.replication && !isArchived(o, now) && o.key.startsWith(rule!.prefix) ? { ...o, replication: 'PENDING' as const, changed: now } : o)) })), 'CreateJob · batch replication for ' + bucket, now)
}
export function tickS3(s: State, now = Date.now()): State {
  let buckets = s.buckets
  for (const b of s.buckets) {
    const due = b.replication ? b.objects.filter(o => o.replication === 'PENDING' && now - (o.changed ?? 0) >= REPLICATE_MS) : []
    if (due.length) {
      const keys = new Set(due.map(o => o.key))
      buckets = buckets.map(x => (x.name === b.replication!.to ? due.reduce((to, o) => (o.deleted ? mark(to, o.key, now, { replication: 'REPLICA' }) : store(to, o.key, o.body, now, { storageClass: o.storageClass, replication: 'REPLICA' })), x)
        : x.name === b.name ? { ...x, objects: x.objects.map(o => (keys.has(o.key) ? { ...o, replication: 'COMPLETED' as const } : o)) } : x))
    }
  }
  const after = buckets.map(b => (b.lifecycle?.length ? runLifecycle(b, now) : b))
  return after.every((b, n) => b === s.buckets[n]) ? s : { ...s, buckets: after }
}

// ---- Bucket policies ----
interface BucketStatement { effect: 'Allow' | 'Deny'; principals: string[]; actions: string[]; resources: string[]; secure?: boolean; ip?: string[]; notIp?: string[] }
interface Caller { /** Empty for an anonymous visitor. */ arns: string[]; secure: boolean; ip: string }
const HOME_IP = '203.0.113.10'
/** Reads a bucket policy. Elements the simulator does not evaluate are rejected, never ignored. */
export function parseBucketPolicy(bucket: string, text: string): BucketStatement[] {
  let doc: any
  try { doc = JSON.parse(text) } catch { throw new Error('This is not valid JSON. Check quotes, commas and brackets.') }
  need(doc?.Version === '2012-10-17', 'Set Version to "2012-10-17".')
  const list = [doc.Statement].flat(), arn = 'arn:aws:s3:::' + bucket
  need(list.length && list.every(t => t && typeof t === 'object'), 'Add at least one statement.')
  return list.map((t: any): BucketStatement => {
    const extra = Object.keys(t).find(k => !['Sid', 'Effect', 'Principal', 'Action', 'Resource', 'Condition'].includes(k))
    need(!extra, `${extra} is not supported in this simulator.`)
    need(t.Effect === 'Allow' || t.Effect === 'Deny', 'Effect must be Allow or Deny.')
    need(t.Principal !== undefined, 'MalformedPolicy: a bucket policy needs a Principal, because it is attached to a resource.')
    const principals = [typeof t.Principal === 'string' ? t.Principal : t.Principal?.AWS].flat(), actions = [t.Action].flat(), resources = [t.Resource].flat()
    need((typeof t.Principal === 'string' || Object.keys(t.Principal ?? {}).join() === 'AWS') && principals.length && principals.every(p => p === '*' || (typeof p === 'string' && /^arn:aws:iam::(123456789012|210987654321):/.test(p))), `Principal must be "*" or {"AWS": "arn:aws:iam::${ACCOUNT}:user/name"}. Account 210987654321 is the practice partner.`)
    need(actions.length && actions.every(a => typeof a === 'string' && /^s3:[A-Za-z*?]+$/.test(a)), 'MalformedPolicy: actions must be S3 actions such as s3:GetObject.')
    need(resources.length && resources.every(r => r === arn || (typeof r === 'string' && r.startsWith(arn + '/'))), `MalformedPolicy: Resource must be ${arn} or ${arn}/*.`)
    for (const a of actions) if (!/[*?]/.test(a)) need(resources.some(r => (r !== arn) === /Object/.test(a)), `MalformedPolicy: ${a} does not apply to any resource in the statement. ${/Object/.test(a) ? `Use ${arn}/* for object actions.` : `Use ${arn} for bucket actions.`}`)
    const out: BucketStatement = { effect: t.Effect, principals, actions, resources }
    for (const [operator, tests] of Object.entries(t.Condition ?? {})) for (const [key, value] of Object.entries(tests as object)) {
      if (operator === 'Bool' && key === 'aws:SecureTransport') out.secure = String(value) === 'true'
      else if (['IpAddress', 'NotIpAddress'].includes(operator) && key === 'aws:SourceIp') {
        const ranges = [value].flat().map(v => (String(v).includes('/') ? String(v) : v + '/32'))
        need(ranges.every(parseCidr), 'aws:SourceIp needs IPv4 addresses or aligned ranges.')
        out[operator === 'IpAddress' ? 'ip' : 'notIp'] = ranges
      } else throw new Error(`The condition ${operator} ${key} is not simulated. Use Bool aws:SecureTransport, or IpAddress or NotIpAddress with aws:SourceIp.`)
    }
    return out
  })
}
const isPublicPolicy = (list: BucketStatement[]) => list.some(t => t.effect === 'Allow' && t.principals.includes('*') && !t.ip)
export function setBucketPolicy(s: State, bucket: string, text: string, now = Date.now()): State {
  const b = must(s.buckets, x => x.name === bucket, 'NoSuchBucket: ' + bucket)
  const list = text.trim() ? parseBucketPolicy(bucket, text) : []
  need(b.blockPublic === false || !isPublicPolicy(list), 'AccessDenied: public policies are blocked by the BlockPublicPolicy setting in S3 Block Public Access.')
  return log(inBucket(s, bucket, x => ({ ...x, policy: text.trim() || undefined })), (text.trim() ? 'PutBucketPolicy ' : 'DeleteBucketPolicy ') + bucket, now)
}
export const setBlockPublic = (s: State, bucket: string, blockPublic: boolean, now = Date.now()): State => log(inBucket(s, bucket, b => ({ ...b, blockPublic })), 'PutPublicAccessBlock ' + bucket, now)
const inside = (ranges: string[], ip: string) => { const n = parseCidr(ip + '/32')!.start; return ranges.some(r => { const c = parseCidr(r)!; return c.start <= n && c.end >= n }) }
function verdict(b: Bucket, caller: Caller, action: string, resource: string): 'Allow' | 'Deny' | undefined {
  const list = b.policy ? parseBucketPolicy(b.name, b.policy) : []
  if (!caller.arns.length && b.blockPublic !== false && isPublicPolicy(list)) return undefined
  const hits = list.filter(t => (t.principals.includes('*') || t.principals.some(p => caller.arns.includes(p))) && t.actions.some(a => matches(a, action, 'i')) && t.resources.some(r => matches(r, resource))
    && (t.secure === undefined || t.secure === caller.secure) && (!t.ip || inside(t.ip, caller.ip)) && (!t.notIp || !inside(t.notIp, caller.ip)))
  return hits.some(t => t.effect === 'Deny') ? 'Deny' : hits.length ? 'Allow' : undefined
}
export const isPublicBucket = (b: Bucket) => b.blockPublic === false && !!b.policy && isPublicPolicy(parseBucketPolicy(b.name, b.policy))
/** What a bucket's own policy says about a signed-in identity. Called by the IAM decision. */
export function bucketDecision(s: State, who: Session, action: string, resource: string): 'Allow' | 'Deny' | undefined {
  const b = s.buckets.find(x => x.name === resource.slice('arn:aws:s3:::'.length).split('/')[0])
  // The root user can always repair a policy that locks everyone out.
  if (!b?.policy || (who.kind === 'root' && /^s3:(Get|Put|Delete)BucketPolicy$/.test(action))) return undefined
  return verdict(b, { arns: [arnOf(who), ...(who.kind === 'role' ? [roleArn(who.name)] : [])], secure: true, ip: HOME_IP }, action, resource)
}

// ---- URLs ----
export const objectUrl = (b: Bucket, key: string) => `https://${b.name}.s3.${b.region ?? REGIONS[0]}.amazonaws.com/${key.split('/').map(encodeURIComponent).join('/')}`
export const websiteUrl = (b: Bucket) => `http://${b.name}.s3-website.${b.region ?? REGIONS[0]}.amazonaws.com/`
const keyMark = (key: string) => hash('sse-c:' + key).toString(16)
export interface UploadOptions { /** SSE-C key, sent with every request. */ key?: string; /** Encrypt in the app before the upload. */ clientKey?: string; acl?: 'public-read' }
/** A simple cipher, so the stored text is unreadable. Real apps use AES-256. */
const scramble = (text: string, key: string, back = false) => {
  const code = (n: number) => hash(key + n) % 95
  return [...text].map((c, n) => { const x = c.charCodeAt(0); return x < 32 || x > 126 ? c : String.fromCharCode(32 + ((x - 32 + (back ? 95 - code(n) : code(n))) % 95)) }).join('')
}
export function uploadObject(s: State, bucket: string, key: string, body: string, storageClass: StorageClass, extra: UploadOptions, now = Date.now()): State {
  const b = must(s.buckets, x => x.name === bucket, 'NoSuchBucket: ' + bucket)
  need(!extra.key || extra.key.length === 32, 'InvalidArgument: an SSE-C key has 256 bits. Enter exactly 32 characters.')
  need(!extra.acl || b.acls, 'AccessControlListNotSupported: the bucket does not allow ACLs. Object Ownership is "Bucket owner enforced".')
  need(!extra.acl || b.blockPublic === false, 'AccessDenied: public ACLs are blocked by S3 Block Public Access.')
  const next = putObject(s, bucket, key, extra.clientKey ? scramble(body, extra.clientKey) : body, now, storageClass)
  return inObject(next, bucket, key, { ...(extra.key ? { customerKey: keyMark(extra.key), encryption: undefined } : {}), ...(extra.clientKey ? { clientSide: true } : {}), ...(extra.acl ? { acl: extra.acl } : {}) })
}
export const openClientSide = (body: string, key: string) => scramble(body, key, true)
export const isLocked = (o: S3Object, key: string) => !!o.customerKey && keyMark(key) !== o.customerKey
export function setAcls(s: State, bucket: string, acls: boolean, now = Date.now()): State { return log(inBucket(s, bucket, b => ({ ...b, acls })), 'PutBucketOwnershipControls ' + bucket, now) }
export function setObjectAcl(s: State, bucket: string, key: string, acl: 'public-read' | undefined, now = Date.now()): State {
  const b = must(s.buckets, x => x.name === bucket, 'NoSuchBucket: ' + bucket); live(s, bucket, key)
  need(b.acls, 'AccessControlListNotSupported: turn on ACLs under Permissions, Object Ownership.')
  need(!acl || b.blockPublic === false, 'AccessDenied: public ACLs are blocked by S3 Block Public Access.')
  return log(inObject(s, bucket, key, { acl }), `PutObjectAcl ${bucket}/${key}`, now)
}
const rootMfa = (s: State) => need(s.session?.kind === 'root' && s.rootMfa, 'AccessDenied: only the root user with MFA can do this. Turn on root MFA on the IAM dashboard first.')
export function setMfaDelete(s: State, bucket: string, mfaDelete: boolean, now = Date.now()): State {
  need(must(s.buckets, b => b.name === bucket, 'NoSuchBucket: ' + bucket).versioning, 'Turn on versioning first.')
  rootMfa(s)
  return log(inBucket(s, bucket, b => ({ ...b, mfaDelete })), 'PutBucketVersioning ' + bucket + ' · MFA Delete', now)
}
/** Byte-range fetch, such as bytes=0-99 or bytes=-50. */
export function readRange(o: S3Object, range: string): { part: string; header: string } {
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim()), size = o.body.length
  need(m && (m[1] || m[2]), 'Use a range such as bytes=0-99, bytes=100- or bytes=-50.')
  const from = m![1] ? Number(m![1]) : Math.max(0, size - Number(m![2])), to = m![1] && m![2] ? Math.min(size - 1, Number(m![2])) : size - 1
  need(from <= to, `InvalidRange: the object has ${size} bytes.`)
  return { part: o.body.slice(from, to + 1), header: `206 Partial Content · Content-Range: bytes ${from}-${to}/${size}` }
}
const signature = (url: string) => (hash(url) * 7919).toString(16)
/** A presigned URL carries the permissions of the identity that made it. */
export function presign(s: State, bucket: string, key: string, seconds: number, now = Date.now(), who = s.session): string {
  live(s, bucket, key)
  wholeNumber(seconds, 1, 604800, 'Expiry in seconds (up to 7 days)')
  need(who, 'Sign in first.')
  const b = s.buckets.find(x => x.name === bucket)!, url = `${objectUrl(b, key)}?X-Amz-Credential=${encodeURIComponent(who!.kind === 'root' ? 'root' : who!.kind + '/' + who!.name)}&X-Amz-Date=${now}&X-Amz-Expires=${seconds}`
  return url + '&X-Amz-Signature=' + signature(url)
}
export interface Page { status: number; code: string; detail: string; body?: string }
/** Opens a bucket URL the way a visitor's browser would, with no AWS sign-in. */
export function visit(s: State, text: string, now = Date.now(), ip = HOME_IP): Page {
  const m = /^(https?):\/\/([a-z0-9-]+)\.s3(-website)?\.([a-z0-9-]+)\.amazonaws\.com(\/[^?]*)?(?:\?(.*))?$/.exec(text.trim())
  if (!m) throw new Error('Paste an object URL, a website URL or a presigned URL from this simulator.')
  const [, scheme, name, site, region, path = '/', query] = m, b = s.buckets.find(x => x.name === name), secure = scheme === 'https'
  let key: string
  try { key = decodeURIComponent(path.slice(1)) } catch { throw new Error('This URL has a broken % code.') }
  const fail = (status: number, code: string, detail: string, body?: string): Page => ({ status, code, detail, body })
  if (site && secure) return fail(0, 'Connection failed', 'S3 website endpoints do not support HTTPS. Put CloudFront in front of the bucket.')
  if (!b) return fail(404, 'NoSuchBucket', 'The bucket does not exist.')
  if ((b.region ?? REGIONS[0]) !== region) return fail(301, 'PermanentRedirect', `This bucket is in ${b.region}. Use that Region’s endpoint.`)
  const open = (k: string): Page => {
    const arn = `arn:aws:s3:::${name}/${k}`, params = new URLSearchParams(query)
    if (params.has('X-Amz-Signature')) {
      const [kind, user] = (params.get('X-Amz-Credential') ?? '').split('/'), made = Number(params.get('X-Amz-Date')), life = Number(params.get('X-Amz-Expires'))
      if (params.get('X-Amz-Signature') !== signature(text.trim().replace(/&X-Amz-Signature=.*$/, ''))) return fail(403, 'SignatureDoesNotMatch', 'The URL was changed after it was signed.')
      if (now >= made + life * 1000) return fail(403, 'AccessDenied', 'Request has expired.')
      const who: Session = kind === 'root' ? { kind: 'root' } : { kind, name: user, from: '', mfa: false, expires: 0 } as Session
      if (!decide(s, who, 's3:GetObject', arn).allowed) return fail(403, 'AccessDenied', 'The identity that signed this URL is not allowed to read the object.')
    } else {
      const answer = verdict(b, { arns: [], secure, ip }, 's3:GetObject', arn)
      const byAcl = answer !== 'Deny' && b.acls && b.blockPublic === false && b.objects.some(x => x.key === k && !x.deleted && x.acl)
      if (answer !== 'Allow' && !byAcl) return fail(403, 'AccessDenied', answer === 'Deny' ? 'The bucket policy denies this request.' : b.blockPublic !== false ? 'The bucket is private, and Block Public Access is on.' : 'No bucket policy allows public reads.')
    }
    const o = b.objects.find(x => x.key === k && !x.deleted)
    if (!o) return !query && verdict(b, { arns: [], secure, ip }, 's3:ListBucket', 'arn:aws:s3:::' + name) !== 'Allow' && !site ? fail(403, 'AccessDenied', 'The object does not exist. S3 answers 403 because the visitor may not list the bucket.') : fail(404, 'NoSuchKey', `There is no object named ${k}.`)
    if (isArchived(o, now)) return fail(403, 'InvalidObjectState', 'The object is archived. Restore it first.')
    if (o.customerKey) return fail(400, 'InvalidRequest', 'The object was stored with SSE-C. Send the key in the request headers. A browser link cannot do that.')
    if (/KMS/.test(o.encryption ?? '') && !query) return fail(400, 'InvalidArgument', 'Anonymous visitors cannot read objects encrypted with a KMS key, because the request must be signed.')
    return { status: 200, code: 'OK', detail: `${CLASSES[classOf(o)].label} · ${o.encryption ?? 'SSE-S3'}`, body: o.body }
  }
  if (!site) return key ? open(key) : fail(403, 'AccessDenied', 'Add an object key to the URL.')
  if (!b.website) return fail(404, 'NoSuchWebsiteConfiguration', 'Static website hosting is off for this bucket.')
  const page = open(!key || key.endsWith('/') ? key + b.website.index : key)
  if (page.status === 200 || !b.website.error) return page
  const error = open(b.website.error)
  return error.status === 200 ? { ...page, body: error.body, detail: page.detail + ' The error document is shown.' } : page
}
