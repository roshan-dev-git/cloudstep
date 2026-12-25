import { describe, expect, it } from 'vitest'
import { empty, type State } from '../model'
import * as iam from './iam'
import * as s3 from './s3'
import { tickAll } from './tick'

const bucket = (s = empty(), name = 'site', region?: string) => s3.createBucket(s, name, 0, region)
const policy = (statement: object) => JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::site/*', ...statement }] })
const get = (s: State, key = 'site') => s.buckets.find(b => b.name === key)!
const url = 'https://site.s3.ap-south-1.amazonaws.com/a.txt', web = 'http://site.s3-website.ap-south-1.amazonaws.com/'
const pub = (s: State) => s3.setBucketPolicy(s3.setBlockPublic(s, 'site', false, 0), 'site', policy({}), 0)

describe('S3', () => {
  it('blocks public access until both the setting and the policy allow it', () => {
    let s = s3.putObject(bucket(), 'site', 'a.txt', 'hi', 0)
    expect(s3.visit(s, url, 1)).toMatchObject({ status: 403 })
    expect(() => s3.setBucketPolicy(s, 'site', policy({}))).toThrow(/BlockPublicPolicy/)
    s = pub(s)
    expect(s3.visit(s, url, 1)).toMatchObject({ status: 200, body: 'hi' })
    expect(s3.visit(s, url.replace('a.txt', 'none'), 1).status).toBe(403)
    expect(s3.visit(s3.setBlockPublic(s, 'site', true), url, 1).status).toBe(403)
    expect(s3.visit(s, url.replace('ap-south-1', 'us-east-1'), 1).status).toBe(301)
    s = s3.setBucketPolicy(s, 'site', policy({ Condition: { Bool: { 'aws:SecureTransport': 'true' } } }))
    expect([s3.visit(s, url, 1).status, s3.visit(s, url.replace('https', 'http'), 1).status]).toEqual([200, 403])
  })
  it('rejects malformed bucket policies', () => {
    const set = (x: object) => () => s3.setBucketPolicy(s3.setBlockPublic(bucket(), 'site', false), 'site', policy(x))
    expect(set({ Principal: undefined })).toThrow(/Principal/)
    expect(set({ Resource: 'arn:aws:s3:::site' })).toThrow(/does not apply/)
    expect(set({ Resource: 'arn:aws:s3:::other/*' })).toThrow(/Resource must be/)
    expect(set({ Condition: { StringEquals: { 'aws:PrincipalOrgID': 'o-1' } } })).toThrow(/not simulated/)
  })
  it('evaluates bucket policies together with IAM', () => {
    let s = iam.createUser(s3.putObject(bucket(), 'site', 'a.txt', 'hi', 0), 'dev', true, 0)
    const who = { kind: 'user', name: 'dev', from: '', mfa: false, expires: 9e15 } as iam.Session, may = (action: string) => iam.decide(s, who, action, 'arn:aws:s3:::site/a.txt').allowed
    expect(may('s3:GetObject')).toBe(false)
    s = s3.setBucketPolicy(s, 'site', policy({ Principal: { AWS: iam.userArn('dev') } }))
    expect([may('s3:GetObject'), may('s3:DeleteObject')]).toEqual([true, false])
    s = iam.updateUser(s, 'dev', { policies: ['AmazonS3FullAccess'] })
    expect(may('s3:DeleteObject')).toBe(true)
    s = s3.setBucketPolicy(s, 'site', policy({ Effect: 'Deny', Action: 's3:*', Resource: ['arn:aws:s3:::site', 'arn:aws:s3:::site/*'] }))
    expect(may('s3:DeleteObject')).toBe(false)
    expect(iam.decide(s, { kind: 'root' } as iam.Session, 's3:DeleteBucketPolicy', 'arn:aws:s3:::site').allowed).toBe(true)
  })
  it('presigns a private object until expiry and detects changes', () => {
    const s = s3.putObject(bucket(), 'site', 'a.txt', 'hi', 0), link = s3.presign(s, 'site', 'a.txt', 60, 1000)
    expect(s3.visit(s, link, 2000)).toMatchObject({ status: 200, body: 'hi' })
    expect(s3.visit(s, link, 61000).detail).toMatch(/expired/)
    expect(s3.visit(s, link.replace('Expires=60', 'Expires=600'), 61000).code).toBe('SignatureDoesNotMatch')
    expect(() => s3.presign(s, 'site', 'a.txt', 700000)).toThrow(/7 days/)
  })
  it('serves a website with an error page over HTTP only', () => {
    let s = pub(s3.putObject(s3.putObject(bucket(), 'site', 'index.html', '<h1>Home</h1>', 0), 'site', 'error.html', 'Oops', 0))
    expect(s3.visit(s, web, 1).code).toBe('NoSuchWebsiteConfiguration')
    s = s3.setWebsite(s, 'site', { index: 'index.html', error: 'error.html' })
    expect(s3.visit(s, web, 1)).toMatchObject({ status: 200, body: '<h1>Home</h1>' })
    expect(s3.visit(s, web + 'missing', 1)).toMatchObject({ status: 404, body: 'Oops' })
    expect(s3.visit(s, web.replace('http', 'https'), 1).status).toBe(0)
  })
  it('archives objects and restores them for a while', () => {
    let s = s3.putObject(bucket(), 'site', 'a.txt', 'hi', 0, 'DEEP_ARCHIVE')
    expect(() => s3.readObject(s, 'site', 'a.txt', 0)).toThrow(/InvalidObjectState/)
    expect(() => s3.restoreObject(s, 'site', 'a.txt', 'Expedited', 1, 0)).toThrow(/not available/)
    s = s3.restoreObject(s, 'site', 'a.txt', 'Bulk', 1, 0)
    expect(() => s3.readObject(s, 'site', 'a.txt', 5000)).toThrow()
    expect(s3.readObject(s, 'site', 'a.txt', 11000).body).toBe('hi')
    expect(() => s3.readObject(s, 'site', 'a.txt', 2 * s3.DAY)).toThrow()
  })
  it('moves, expires and cleans up objects by lifecycle rule', () => {
    const rule = (x: Partial<s3.LifecycleRule>): s3.LifecycleRule => ({ id: 'r', prefix: 'logs/', transitions: [{ days: 30, to: 'STANDARD_IA' }, { days: 90, to: 'GLACIER' }], expireDays: 365, noncurrentDays: 10, ...x })
    const base = s3.setVersioning(bucket(), 'site', true)
    expect(() => s3.addLifecycleRule(base, 'site', rule({ transitions: [{ days: 5, to: 'STANDARD_IA' }] }))).toThrow(/at least 30/)
    expect(() => s3.addLifecycleRule(base, 'site', rule({ transitions: [{ days: 30, to: 'GLACIER' }, { days: 90, to: 'STANDARD_IA' }] }))).toThrow(/cannot move/)
    expect(() => s3.addLifecycleRule(base, 'site', rule({ expireDays: 60 }))).toThrow(/after the last/)
    let s = s3.addLifecycleRule(base, 'site', rule({}))
    for (const [key, body] of [['logs/a', '1'], ['logs/a', '2'], ['keep', 'x']]) s = s3.putObject(s, 'site', key, body, 0)
    const log = () => get(s).objects.find(o => o.key === 'logs/a')!
    s = s3.ageBucket(s, 'site', 30, 0)
    expect([log().storageClass, log().versions!.length, get(s).objects.find(o => o.key === 'keep')!.storageClass]).toEqual(['STANDARD_IA', 0, 'STANDARD'])
    s = s3.ageBucket(s, 'site', 60, 0)
    expect(log().storageClass).toBe('GLACIER')
    s = s3.ageBucket(s, 'site', 300, 0)
    expect(log().deleted).toBe(true)
  })
  it('replicates new objects only, without chaining', () => {
    let s = bucket(bucket(bucket(), 'copy', 'eu-central-1'), 'third')
    expect(() => s3.setReplication(s, 'site', { to: 'copy', prefix: '', deleteMarkers: false })).toThrow(/versioning/)
    for (const b of ['site', 'copy', 'third']) s = s3.setVersioning(s, b, true)
    s = s3.putObject(s, 'site', 'old', 'x', 0)
    s = s3.setReplication(s3.setReplication(s, 'site', { to: 'copy', prefix: '', deleteMarkers: false }), 'copy', { to: 'third', prefix: '', deleteMarkers: false })
    s = s3.putObject(s, 'site', 'new', 'y', 0)
    s = tickAll(tickAll(s, 4000), 9000)
    expect(get(s, 'copy').objects.map(o => [o.key, o.replication])).toEqual([['new', 'REPLICA']])
    expect(get(s, 'third').objects).toHaveLength(0)
    s = tickAll(s3.deleteObject(s, 'site', 'new', 10000), 15000)
    expect(get(s, 'copy').objects[0].deleted).toBeFalsy()
    s = tickAll(s3.replicateExisting(s, 'site', 16000), 20000)
    expect(get(s, 'copy').objects.map(o => o.key)).toEqual(['new', 'old'])
    expect(() => s3.setVersioning(s, 'site', false)).toThrow(/replication/)
    expect(tickAll(s, 20000)).toBe(s)
  })
})
