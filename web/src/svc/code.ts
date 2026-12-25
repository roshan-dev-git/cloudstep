// Runs the user's own Lambda code in the browser. The code sees a small Node.js: console, process.env,
// the AWS SDK (which talks to this simulator), node:crypto and timers. It runs synchronously, so async and
// await are removed first. Every loop has a guard, so an endless loop ends with a timeout and not a frozen page.
import { need, newId } from '../model'

export const SAMPLE = `import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb'

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}))

export const handler = async (event, context) => {
  console.log('event', event)
  const total = (event.price ?? 10) * (event.quantity ?? 1)

  // Set the environment variable TABLE=your-table to save each order.
  if (process.env.TABLE) {
    await db.send(new PutCommand({
      TableName: process.env.TABLE,
      Item: { userId: event.user ?? 'amy', total },
    }))
  }
  return { statusCode: 200, body: JSON.stringify({ total }) }
}`

/** Splits code into words, strings and other characters, so keywords inside strings and comments stay as they are. */
const PIECES = /\/\/[^\n]*|\/\*[^]*?\*\/|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`|[\w$]+|\s+|[^]/g
export function prepare(source: string): string {
  const p = source.match(PIECES) ?? [], word = (n: number) => { while (p[n] !== undefined && /^(\s+|\/\/.*|\/\*[^]*)$/.test(p[n])) n++; return n }
  /** Index of the bracket that closes the one at n. */
  const close = (n: number) => { let depth = 0; for (; n < p.length; n++) { if (p[n] === '(') depth++; if (p[n] === ')' && --depth === 0) return n } throw new Error('SyntaxError: a bracket is missing') }
  for (let n = 0; n < p.length; n++) {
    if (p[n][0] === '`') p[n] = p[n].replace(/\$\{([^}]*)\}/g, (_m, x: string) => '${' + x.replace(/\bawait\s+/g, '') + '}')
    if (p[n - 1] === '.') continue
    if (p[n] === 'async' && p[word(n + 1)] !== ':' && p[word(n + 1)] !== '=') p[n] = ''
    else if (p[n] === 'await') p[n] = ''
    else if (p[n] === 'while' && p[word(n + 1)] === '(') { const a = word(n + 1), b = close(a); p[a] = '(__guard() && ('; p[b] = '))' }
    else if (p[n] === 'for') {
      const a = word(n + 1); if (p[a] === 'await') { p[a] = ''; n--; continue }
      if (p[a] !== '(') continue
      const b = close(a), semi: number[] = []; let depth = 0
      for (let k = a + 1; k < b; k++) { if ('([{'.includes(p[k])) depth++; if (')]}'.includes(p[k])) depth--; if (p[k] === ';' && !depth) semi.push(k) }
      if (semi.length === 2) { const empty = word(semi[0] + 1) === semi[1]; p[semi[0]] = '; __guard() && ('; p[semi[1]] = empty ? 'true);' : ');' }
    }
  }
  return p.join('')
    .replace(/^[ \t]*import\s+([^'"]+?)\s+from\s+(['"][^'"]+['"])[ \t]*;?/gm, (_m, what: string, from: string) => {
      const named = /\{([^}]*)\}/.exec(what)?.[1], rest = what.replace(/\{[^}]*\}/, '').replace(/^\*\s+as\s+/, '').replace(/,/g, '').trim()
      return [rest && `const ${rest} = require(${from});`, named && `const {${named.replace(/\s+as\s+/g, ': ')}} = require(${from});`].filter(Boolean).join(' ')
    })
    .replace(/^[ \t]*export\s+default\s+/gm, 'const handler = ').replace(/^[ \t]*export\s+(?=const|let|var|function|class)/gm, '')
}

type Call = (service: string, operation: string, input: any) => any
/** SDK package → service in the simulator. */
const PACKAGES: Record<string, string> = { s3: 's3', dynamodb: 'dynamodb', sqs: 'sqs', sns: 'sns', lambda: 'lambda', eventbridge: 'events', ses: 'ses', 'secrets-manager': 'secretsmanager', ssm: 'ssm', kinesis: 'kinesis', sfn: 'stepfunctions', kms: 'kms', cloudwatch: 'cloudwatch', firehose: 'firehose', 'apigatewaymanagementapi': 'apigatewaymanagementapi' }
export const typed = (x: any): any => (typeof x === 'string' ? { S: x } : typeof x === 'number' ? { N: String(x) } : typeof x === 'boolean' ? { BOOL: x } : x === null || x === undefined ? { NULL: true } : Array.isArray(x) ? { L: x.map(typed) } : { M: Object.fromEntries(Object.entries(x).map(([k, v]) => [k, typed(v)])) })
export const untyped = (x: any): any => { if (!x || typeof x !== 'object') return x; const [k, v]: [string, any] = Object.entries(x)[0] ?? ['', undefined]; return k === 'N' ? Number(v) : k === 'L' ? v.map(untyped) : k === 'M' ? Object.fromEntries(Object.entries(v).map(([a, b]) => [a, untyped(b)])) : k === 'NULL' ? null : v }
const mapOf = (x: any, f: (v: any) => any) => (x ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, f(v)])) : x)
/** Turns { id: { S: 'a' } } into { id: 'a' } in every place where DynamoDB uses typed values. */
export const plainInput = (p: any): any => ({ ...p, ...(p.Item ? { Item: mapOf(p.Item, untyped) } : {}), ...(p.Key ? { Key: mapOf(p.Key, untyped) } : {}), ...(p.ExpressionAttributeValues ? { ExpressionAttributeValues: mapOf(p.ExpressionAttributeValues, untyped) } : {}), ...(p.TransactItems ? { TransactItems: p.TransactItems.map((t: any) => mapOf(t, plainInput)) } : {}), ...(p.Parameters ? { Parameters: p.Parameters.map(untyped) } : {}) })
export const typedOutput = (o: any): any => ({ ...o, ...(o?.Item ? { Item: mapOf(o.Item, typed) } : {}), ...(o?.Items ? { Items: o.Items.map((x: any) => mapOf(x, typed)) } : {}), ...(o?.Attributes ? { Attributes: mapOf(o.Attributes, typed) } : {}) })

function modules(name: string, call: Call): any {
  const id = name.replace(/^node:/, '')
  if (id === 'crypto') return { randomUUID: () => newId('u').slice(2) + '-4000-8000', default: { randomUUID: () => newId('u').slice(2) } }
  if (id === '@aws-sdk/util-dynamodb') return { marshall: (x: any) => mapOf(x, typed), unmarshall: (x: any) => mapOf(x, untyped) }
  const key = id === '@aws-sdk/lib-dynamodb' ? 'dynamodb' : /^@aws-sdk\/client-(.+)$/.exec(id)?.[1] ?? '', service = PACKAGES[key], doc = id === '@aws-sdk/lib-dynamodb'
  need(service, `Runtime.ImportModuleError: Error: Cannot find module '${name}'. The simulator has the AWS SDK for ${Object.keys(PACKAGES).join(', ')}. Real Lambda takes other packages from your zip file or a layer.`)
  class Client {
    static from(x: any) { return x }
    send(command: any) { need(command?.__op, 'send() needs a command, such as new GetObjectCommand({ … }).'); const p = command.__typed ? plainInput(command.input) : command.input, out = call(command.__service, command.__op, p ?? {}) ?? {}; return command.__typed ? typedOutput(out) : out }
  }
  const DOC: Record<string, string> = { Put: 'PutItem', Get: 'GetItem', Update: 'UpdateItem', Delete: 'DeleteItem', TransactWrite: 'TransactWriteItems', BatchWrite: 'BatchWriteItem', BatchGet: 'BatchGetItem' }
  return new Proxy({}, { get: (_t, k) => {
    if (typeof k !== 'string') return undefined
    if (k.endsWith('Client')) return Client
    if (!k.endsWith('Command')) return undefined
    const op = k.slice(0, -7)
    return class { input: any; __service = service; __op = (doc && DOC[op]) || op; __typed = service === 'dynamodb' && !doc; constructor(input: any) { this.input = input } }
  } })
}
export interface Run { result: any; error?: string; waited: number; logs: string[] }
const text = (x: any): string => { if (typeof x === 'string') return x; if (x instanceof Error) return `${x.name}: ${x.message}`; try { return JSON.stringify(x) ?? String(x) } catch { return String(x) } }
export function runOwn(source: string, event: any, context: any, env: Record<string, string>, call: Call, limitMs: number): Run {
  const logs: string[] = []; let steps = 0, waited = 0, failure: unknown
  const started = Date.now(), log = (...a: any[]) => { if (logs.length < 100) logs.push(a.map(text).join(' ').slice(0, 2000)) }
  const late = () => new Error(`Task timed out after ${(limitMs / 1000).toFixed(2)} seconds`)
  const wait = (ms = 0) => { waited += Math.max(0, Number(ms) || 0); if (waited > limitMs) throw late() }
  // A timer runs at once, and its delay is added to the billed time.
  const setTimeout = (f: any, ms?: number, ...a: any[]) => { wait(ms); if (typeof f === 'function') f(...a); return 1 }
  // Without await there is only the settled value, so a promise is the value itself.
  const Promised: any = function (f: any) { let out: any, bad: any; f((x: any) => { out = x }, (x: any) => { bad = x instanceof Error ? x : new Error(text(x)) }); if (bad) throw bad; return out && typeof out === 'object' ? out : {} }
  Object.assign(Promised, { resolve: (x: any) => x, reject: (x: any) => { throw x }, all: (x: any) => [...x], allSettled: (x: any) => [...x].map(value => ({ status: 'fulfilled', value })) })
  const blocked = (name: string) => () => { throw new Error(`${name} is not available: the simulator never calls the internet`) }
  const scope: Record<string, any> = {
    __guard: () => { if (++steps % 5000 === 0 && Date.now() - started > 400) throw late(); return true },
    require: (name: string) => modules(name, call), console: { log, info: log, warn: log, error: log, debug: log }, process: { env: { AWS_REGION: 'ap-south-1', AWS_LAMBDA_FUNCTION_NAME: context.functionName, ...env } },
    setTimeout, Promise: Promised, fetch: blocked('fetch'), exports: {}, module: { exports: {} }, event: undefined,
    Buffer: { from: (x: any, how?: string) => ({ toString: (to?: string) => { const plain = how === 'base64' ? decodeURIComponent(escape(atob(x))) : String(x); return to === 'base64' ? btoa(unescape(encodeURIComponent(plain))) : plain } }) },
  }
  for (const k of ['window', 'document', 'self', 'globalThis', 'localStorage', 'sessionStorage', 'indexedDB', 'location', 'navigator', 'history', 'parent', 'top', 'opener', 'frames', 'alert', 'confirm', 'prompt', 'open', 'XMLHttpRequest', 'WebSocket', 'Worker', 'EventSource', 'setInterval', 'requestAnimationFrame', 'postMessage', 'Function']) scope[k] = undefined
  scope.global = {}
  try {
    const names = Object.keys(scope)
    const load = new Function(...names, `"use strict";\n${prepare(source)}\n;return typeof handler === 'function' ? handler : exports.handler ?? module.exports.handler`)
    const handler = load(...names.map(k => scope[k]))
    need(typeof handler === 'function', 'Runtime.HandlerNotFound: index.handler is undefined or not exported')
    let done: any; const result = handler(event, { ...context, getRemainingTimeInMillis: () => limitMs - waited }, (e: any, r: any) => { if (e) throw e; done = r })
    return { result: result === undefined ? done : result, waited, logs }
  } catch (e) { failure = e }
  const error = failure instanceof Error ? (failure.name === 'Error' ? failure.message : `${failure.name}: ${failure.message}`) : text(failure)
  return { result: undefined, error, waited, logs }
}
