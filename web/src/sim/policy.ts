// Policy evaluation shared by IAM, S3, VPC endpoints and Organizations. No imports from other services, so anything can use it.
import { need } from '../model'

export interface Ask { action: string; resource: string; context: Record<string, string> }
export const matches = (pattern: string, value: string, flags = '') => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', flags).test(value)
const listOf = (x: any): string[] => [x ?? []].flat().map(String)
const OPERATORS = /^(ForAnyValue:|ForAllValues:)?(String(Not)?(Equals|Like)(IgnoreCase)?|Arn(Not)?(Equals|Like)|Numeric(Not)?(Equals|LessThan(Equals)?|GreaterThan(Equals)?)|Date(Not)?(Equals|LessThan(Equals)?|GreaterThan(Equals)?)|Bool|(Not)?IpAddress|Null)(IfExists)?$/
export function checkConditions(cond: any) {
  need(cond && typeof cond === 'object' && !Array.isArray(cond), 'Condition must be an object such as {"StringEquals": {"aws:RequestedRegion": "ap-south-1"}}.')
  for (const [op, body] of Object.entries(cond)) { need(OPERATORS.test(op), `${op} is not a condition operator.`); need(body && typeof body === 'object' && Object.keys(body as object).every(k => /^[\w-]+:[\w/-]+$/.test(k)), `${op} needs keys such as aws:SourceIp.`) }
}
const ip = (x: string) => x.split('.').reduce((p, q) => p * 256 + Number(q), 0)
export function conditionOk(cond: any, ctx: Record<string, string>): boolean {
  return Object.entries(cond ?? {}).every(([op, body]) => Object.entries(body as any).every(([key, want]) => {
    const k = Object.keys(ctx).find(x => x.toLowerCase() === key.toLowerCase()), have = k ? ctx[k] : undefined, w = listOf(want), o = op.replace(/IfExists$/, '').replace(/^For\w+:/, '')
    if (o === 'Null') return (have === undefined) === (w[0] === 'true')
    if (have === undefined) return /IfExists$/.test(op) || /Not/.test(o)
    const not = /Not/.test(o), test = (x: string): boolean => {
      if (/IpAddress/.test(o)) { const [a, bits = '32'] = x.split('/'), size = 2 ** (32 - Number(bits)); return Math.floor(ip(have) / size) === Math.floor(ip(a) / size) }
      if (/^(Numeric|Date)/.test(o)) { const f = (y: string) => (o.startsWith('Date') ? Date.parse(y) : Number(y)), a = f(have), b = f(x); return /LessThanEquals/.test(o) ? a <= b : /LessThan/.test(o) ? a < b : /GreaterThanEquals/.test(o) ? a >= b : /GreaterThan/.test(o) ? a > b : a === b }
      return /Like|^Arn/.test(o) ? matches(x, have) : /IgnoreCase|^Bool/.test(o) ? x.toLowerCase() === have.toLowerCase() : x === have
    }
    return w.some(test) !== not
  }))
}
export function judgePolicy(text: string, ask: Ask): 'Allow' | 'Deny' | 'None' {
  let out: 'Allow' | 'None' = 'None', doc: any
  try { doc = JSON.parse(text) } catch { throw new Error('A policy is not valid JSON.') }
  for (const x of [doc.Statement ?? []].flat()) {
    const act = x.NotAction ? !listOf(x.NotAction).some(a => matches(a, ask.action, 'i')) : listOf(x.Action).some(a => matches(a, ask.action, 'i')), res = x.NotResource ? !listOf(x.NotResource).some(r => matches(r, ask.resource)) : !x.Resource || listOf(x.Resource).some(r => matches(r, ask.resource))
    if (act && res && conditionOk(x.Condition, ask.context)) { if (x.Effect === 'Deny') return 'Deny'; out = 'Allow' }
  }
  return out
}
export const doc = (...s: object[]) => JSON.stringify({ Version: '2012-10-17', Statement: s }, null, 2)

// ---- Service control policies ----
export const SCPS: Record<string, [string, string]> = {
  full: ['FullAWSAccess', doc({ Effect: 'Allow', Action: '*', Resource: '*' })], region: ['Only Mumbai', doc({ Effect: 'Deny', NotAction: ['iam:*', 'sts:*', 'support:*'], Resource: '*', Condition: { StringNotEquals: { 'aws:RequestedRegion': 'ap-south-1' } } })],
  trail: ['Protect CloudTrail', doc({ Effect: 'Deny', Action: ['cloudtrail:StopLogging', 'cloudtrail:DeleteTrail'], Resource: '*' })], small: ['Only t3 instances', doc({ Effect: 'Deny', Action: 'ec2:RunInstances', Resource: '*', Condition: { StringNotLike: { 'ec2:InstanceType': 't3.*' } } })], s3: ['Allow only EC2 and CloudWatch', doc({ Effect: 'Allow', Action: ['ec2:*', 'cloudwatch:*'], Resource: '*' })],
  nos3delete: ['Never delete buckets', doc({ Effect: 'Deny', Action: 's3:DeleteBucket', Resource: '*' })],
}
interface Node { id: string; kind: string; name: string; d: any }
/** Every SCP level from the root to the account must allow the action, and none may deny it. */
export function scpCheck(items: Node[], account: Node, ask: Ask): string {
  const find = (id: string) => items.find(x => x.id === id), chain: [string, string[]][] = [['Account ' + account.name, account.d.scps ?? ['full']]]
  for (let ou = find(account.d.ou), k = 0; ou && k < 6; ou = find(ou.d.parent), k++) chain.push(['OU ' + ou.name, ou.d.scps ?? ['full']])
  for (const [where, list] of chain.reverse()) { const r = list.map(x => judgePolicy(SCPS[x][1], ask)); if (r.includes('Deny')) return `Denied by an SCP on ${where}.`; if (!r.includes('Allow')) return `Not allowed: no SCP on ${where} allows it.` }
  return ''
}
