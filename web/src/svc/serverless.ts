import { hash, need, newId } from '../model'
import { decide, evaluatePolicies, evaluateRole } from '../sim/iam'
import { putObject } from '../sim/s3'
import { arn, area, buckets, bytes, chk, clip, int, json, many, metric, multi, n, nameOf, of, roles, sel, subnets, t, time, usd, writeLog, type Ctx, type Item, type Out, type Service, type V } from './kit'
import { receive, removeMessages, visible } from './messaging'
import { sdk } from './api'
import { SAMPLE, runOwn } from './code'
import { checkWaf } from './edge'
import { condition, runSql, updateItem } from './sql'

const LIMIT = 1000
export const CODE: Record<string, { label: string; ms: number; source: string }> = {
  own: { label: 'Run my own code (Node.js)', ms: 20, source: SAMPLE },
  echo: { label: 'Return the event', ms: 20, source: 'export const handler = async (event) => ({ received: event })' },
  total: { label: 'Work out an order total', ms: 40, source: 'export const handler = async ({ price = 10, quantity = 1 }) => ({ total: price * quantity })' },
  thumbnail: { label: 'Make a thumbnail of an S3 object', ms: 900, source: '// Reads the new object and writes thumbnails/<name> to the target bucket\nexport const handler = async (event) => { … await s3.putObject(…) }' },
  save: { label: 'Save the event in a DynamoDB table', ms: 60, source: '// Writes { id, ...event } to the target table\nexport const handler = async (event) => { … await dynamodb.putItem(…) }' },
  forward: { label: 'Send the event to SQS, SNS or SES', ms: 50, source: '// Forwards the event to the target\nexport const handler = async (event) => { … }' },
  error: { label: 'Throw an error', ms: 10, source: "export const handler = async () => { throw new Error('Something failed') }" },
  slow: { label: 'Work for 20 seconds', ms: 20000, source: 'export const handler = async () => { await sleep(20000) }' },
}
const NEEDS: Record<string, string> = { table: 'dynamodb:PutItem', queue: 'sqs:SendMessage', topic: 'sns:Publish', identity: 'ses:SendEmail' }
/** Runs a function once and returns its result. Throws the error of the function. */
export function invoke(c: Ctx, f: Item, event: any, how = 'sync'): string {
  const d = f.d, code = CODE[d.code]
  metric(c, 'Lambda', f.name + '/Invocations', 1)
  if (d.reserved === 0) { metric(c, 'Lambda', f.name + '/Throttles', 1); throw new Error('ThrottleError 429: reserved concurrency is 0, so this function cannot run') }
  const cold = !d.provisioned && (d.warm ?? 0) < c.now, init = cold ? (d.snapStart ? 180 : /java/.test(d.runtime) ? 2800 : d.memory > 1000 ? 250 : 480) : 0
  const speed = Math.max(0.3, 1024 / d.memory); let ms = Math.round(code.ms * (code.ms > 5000 ? 1 : speed))
  const lines: string[] = [], request = newId('req').slice(4), group = '/aws/lambda/' + f.name, tooLate = (x: number) => x > d.timeout * 1000
  let result = '', error = ''
  if (tooLate(ms)) error = `Task timed out after ${d.timeout}.00 seconds`
  c.patch(f.id, { warm: c.now + 60000, runs: (d.runs ?? 0) + 1 })
  if (!error) try {
    const role = c.s.roles.find(r => r.name === d.role), target = c.find(d.target), allow = (action: string, resource?: string) => { if (!role || !evaluateRole(c.s, role, action, resource).allowed) throw new Error(`AccessDeniedException: the execution role ${d.role || '(none)'} is not allowed to perform ${action}`) }
    if (d.code === 'own') {
      need(c.depth < 6, 'RecursiveInvocationException: Lambda stopped a loop between functions.'); c.depth++
      const before = c.s
      try {
        const r = runOwn(d.source || SAMPLE, event, { functionName: f.name, functionVersion: String(d.version ?? '$LATEST'), memoryLimitInMB: String(d.memory), awsRequestId: request, invokedFunctionArn: arn('lambda', 'function:' + f.name) }, d.env ?? {}, (service, op, input) => sdk(c, service, op, input, allow), d.timeout * 1000)
        ms = Math.round((20 + r.logs.length + (c.s === before ? 0 : 15)) * speed + r.waited); lines.push(...r.logs)
        if (r.error) throw new Error(r.error)
        result = JSON.stringify(r.result ?? null)
      } finally { c.depth-- }
    }
    if (d.code === 'error') throw new Error('Something failed')
    if (d.code === 'echo') result = JSON.stringify({ received: event })
    if (d.code === 'slow') result = '"done"'
    if (d.code === 'total') { const b = typeof event?.body === 'string' && event.body ? json(event.body, 'Request body') : event ?? {}; result = JSON.stringify({ total: (Number(b.price ?? b.total) || 10) * (Number(b.quantity) || 1) }) }
    if (d.code === 'thumbnail') {
      const key = event?.detail?.key ?? event?.key ?? 'photo.jpg'; allow('s3:PutObject')
      if (!d.bucket) throw new Error('No target bucket is set')
      if (String(key).startsWith('thumbnails/')) result = '"Skipped a thumbnail, so the function does not trigger itself."'
      else { c.core((s, now) => putObject(s, d.bucket, 'thumbnails/' + key, 'thumbnail of ' + key, now)); result = JSON.stringify({ written: `s3://${d.bucket}/thumbnails/${key}` }) }
    }
    if (d.code === 'save') { allow(NEEDS.table); if (target?.kind !== 'table') throw new Error('No target table is set'); const b = typeof event?.body === 'string' ? json(event.body || '{}', 'Request body') : event; putItem(c, target, { [target.d.pk]: newId('id').slice(3), ...(target.d.sk ? { [target.d.sk]: new Date(c.now).toISOString() } : {}), ...(typeof b === 'object' && !Array.isArray(b) ? b : { value: b }) }); result = JSON.stringify({ saved: true }) }
    if (d.code === 'forward') { if (!target) throw new Error('No target is set'); allow(NEEDS[target.kind] ?? 'lambda:InvokeFunction'); const out = c.deliver(target.id, event); if (out.startsWith('Failed')) throw new Error(out); result = JSON.stringify(out) }
  } catch (e) { error = (e as Error).message }
  const took = tooLate(ms) || /^Task timed out/.test(error) ? d.timeout * 1000 : ms
  c.patch(f.id, { cost: (d.cost ?? 0) + 0.0000002 + (took / 1000) * (d.memory / 1024) * 0.0000166667 })
  const role = c.s.roles.find(r => r.name === d.role)
  if (role && evaluateRole(c.s, role, 'logs:PutLogEvents').allowed) {
    writeLog(c, group, `START RequestId: ${request} Version: ${d.version ? d.version : '$LATEST'}`)
    for (const l of lines) writeLog(c, group, l)
    if (error) writeLog(c, group, `[ERROR] ${error}`)
    writeLog(c, group, `REPORT RequestId: ${request} Duration: ${took} ms Billed Duration: ${took + init} ms Memory Size: ${d.memory} MB${init ? ` Init Duration: ${init} ms` : ''}`)
  }
  c.note(f.id, `${error ? 'Error: ' + error : 'OK'} · ${took} ms${init ? ` + ${init} ms cold start` : ' (warm)'} · ${how}`)
  metric(c, 'Lambda', f.name + '/Duration', took)
  if (error) { metric(c, 'Lambda', f.name + '/Errors', 1); throw new Error(error) }
  return result
}
/** Asynchronous invocation: AWS tries three times in all, then uses the failure destination. */
function invokeAsync(c: Ctx, id: string, event: any): string {
  let last = ''
  need(c.depth < 6, 'RecursiveInvocationException: Lambda stopped a loop between functions.')
  for (let x = 1; x <= 3; x++) try { return 'Lambda returned ' + clip(invoke(c, c.get(id), event, `async, attempt ${x}`)) } catch (e) { last = (e as Error).message }
  const f = c.get(id)
  if (f.d.onFail) c.note(id, `Failed 3 times. Event sent to ${nameOf(c.s, f.d.onFail)}: ${clip(c.deliver(f.d.onFail, { requestPayload: event, error: last }), 60)}`)
  throw new Error(last)
}

/** Options of a write, with the names of the DynamoDB API. */
interface Write { ConditionExpression?: string; ExpressionAttributeValues?: any; ExpressionAttributeNames?: any; UpdateExpression?: string }
const check = (w: Write | undefined, old: any) => need(!w?.ConditionExpression || condition(w.ConditionExpression, old, w.ExpressionAttributeValues, w.ExpressionAttributeNames), 'ConditionalCheckFailedException: The conditional request failed')
const byKey = (i: Item, key: any) => { need(key?.[i.d.pk] !== undefined && (!i.d.sk || key[i.d.sk] !== undefined), 'ValidationException: The provided key element does not match the schema'); return i.d.items.find((x: any) => String(x[i.d.pk]) === String(key[i.d.pk]) && (!i.d.sk || String(x[i.d.sk]) === String(key[i.d.sk]))) }
export function removeItem(c: Ctx, i: Item, key: any, w?: Write) {
  const old = byKey(i, key); check(w, old); if (!old) return
  c.patch(i.id, { items: i.d.items.filter((x: any) => x !== old) }); stream(c, c.get(i.id), 'REMOVE', undefined, old)
}
/** UpdateItem: changes some attributes, or creates the item. */
export function writeItem(c: Ctx, i: Item, key: any, w: Write): any {
  const old = byKey(i, key); check(w, old); need(w.UpdateExpression, 'ValidationException: UpdateExpression is required.')
  const next = updateItem(w.UpdateExpression!, old ?? { ...key }, w.ExpressionAttributeValues, w.ExpressionAttributeNames)
  need(next[i.d.pk] === (old ?? key)[i.d.pk], `ValidationException: Cannot update attribute ${i.d.pk}. This attribute is part of the key`)
  putItem(c, i, next); return next
}
/** All writes happen, or none. The caller drops the state when this throws. */
export function transact(c: Ctx, list: any[]) {
  need(Array.isArray(list) && list.length && list.length <= 100, 'ValidationException: a transaction has 1 to 100 actions.')
  const table = (name: string) => { const t = c.list('table').find(x => x.name === name); need(t, `ResourceNotFoundException: Table ${name} does not exist.`); return t! }
  list.forEach((step, n) => {
    try { if (step.Put) putItem(c, table(step.Put.TableName), step.Put.Item, step.Put); else if (step.Delete) removeItem(c, table(step.Delete.TableName), step.Delete.Key, step.Delete); else if (step.Update) writeItem(c, table(step.Update.TableName), step.Update.Key, step.Update); else { need(step.ConditionCheck, 'Use Put, Update, Delete or ConditionCheck.'); check(step.ConditionCheck, byKey(table(step.ConditionCheck.TableName), step.ConditionCheck.Key)) } }
    catch (e) { throw new Error(`TransactionCanceledException: action ${n + 1} failed, so nothing was written. ${(e as Error).message}`) }
  })
}
/** PartiQL: SQL for DynamoDB. */
export function partiql(c: Ctx, text: string, params: any[] = []): any[] {
  const r = runSql(text, Object.fromEntries(c.list('table').map(x => [x.name, x.d.items])), { strict: false, params: Object.fromEntries(params.map((v, n) => ['?' + n, v])) })
  if (!r.write) return r.rows
  need(!/^\s*(create|drop)/i.test(text), 'ValidationException: PartiQL cannot create or drop DynamoDB tables.')
  const t = c.list('table').find(x => x.name === r.table)!, old = t.d.items, next = r.tables[r.table!]
  const same = (a: any, b: any) => a[t.d.pk] === b[t.d.pk] && (!t.d.sk || a[t.d.sk] === b[t.d.sk])
  for (const x of next) if (!old.includes(x)) { need(!/^\s*insert/i.test(text) || !old.some((y: any) => same(x, y)), 'DuplicateItemException: Duplicate primary key exists in table'); putItem(c, c.get(t.id), x) }
  for (const x of old) if (!next.some(y => same(x, y))) removeItem(c, c.get(t.id), x)
  return []
}
export function putItem(c: Ctx, i: Item, item: any, w?: Write) {
  const { pk, sk } = i.d
  need(item && typeof item === 'object' && !Array.isArray(item), 'An item is a JSON object.')
  need(item[pk] !== undefined && item[pk] !== '', `ValidationException: missing the key ${pk} in the item.`); need(!sk || item[sk] !== undefined, `ValidationException: missing the key ${sk} in the item.`)
  need(bytes(JSON.stringify(item)) <= 409600, 'ValidationException: item size has exceeded the maximum allowed size of 400 KB.')
  const same = (x: any) => x[pk] === item[pk] && (!sk || x[sk] === item[sk]), old = i.d.items.find(same)
  check(w, old)
  c.patch(i.id, { items: [...i.d.items.filter((x: any) => !same(x)), item].slice(-500) }); stream(c, i, old ? 'MODIFY' : 'INSERT', item, old)
  return `${old ? 'Replaced' : 'Added'} 1 item. Used ${Math.ceil(bytes(JSON.stringify(item)) / 1024)} write units.`
}
function stream(c: Ctx, i: Item, eventName: string, now?: any, old?: any) {
  if (!i.d.stream) return
  const r = { eventName, eventSource: 'aws:dynamodb', dynamodb: { NewImage: now, OldImage: old } }
  c.patch(i.id, { changes: [{ Time: time(c.now), Event: eventName, Item: clip(now ?? old, 90) }, ...(c.get(i.id).d.changes ?? [])].slice(0, 30) })
  if (i.d.stream !== 'on') c.note(i.id, `Stream record ${eventName} to ${nameOf(c.s, i.d.stream)}: ${clip(c.deliver(i.d.stream, r), 80)}`)
}
const rowsOf = (list: any[], i: Item, consistent?: boolean): Out => {
  if (!list.length) return 'No items found.'
  const keys = [...new Set(list.flatMap(x => Object.keys(x)))].slice(0, 6), size = bytes(JSON.stringify(list))
  return list.slice(0, 50).map((x, k) => ({ ...Object.fromEntries(keys.map(y => [y, x[y] === undefined ? '–' : clip(x[y], 60)])), ...(k === 0 && i ? { 'Read units': Math.ceil(size / 4096) * (consistent ? 1 : 0.5) } : { 'Read units': '' }) }))
}

// ---- Step Functions ----
type Trace = { Step: string; Type: string; Result: string }
function runStates(c: Ctx, def: any, input: any, trace: Trace[], depth = 0): any {
  let name = def.StartAt, data = input
  const pick = (path: string) => path.replace(/^\$\.?/, '').split('.').filter(Boolean).reduce((v, k) => v?.[k], data)
  for (let guard = 0; guard < 50; guard++) {
    const st = def.States?.[name]; need(st && depth < 5, `The state "${name}" does not exist.`)
    let next = st.Next
    if (st.Type === 'Pass') { data = st.Result ?? data; trace.push({ Step: name, Type: 'Pass', Result: clip(data, 90) }) }
    else if (st.Type === 'Wait') trace.push({ Step: name, Type: 'Wait', Result: `Waited ${st.Seconds ?? 0} s (skipped here)` })
    else if (st.Type === 'Task') {
      const target = c.s.items.find(i => i.name === String(st.Resource).split(':').pop()); need(target, `Task "${name}": no resource is named ${st.Resource}.`)
      const tries = 1 + (st.Retry?.[0]?.MaxAttempts ?? 0); let err = ''
      for (let x = 1; x <= tries; x++) { try { const out = target!.kind === 'function' ? invoke(c, c.get(target!.id), data, 'Step Functions') : c.deliver(target!.id, data); if (out.startsWith('Failed')) throw new Error(out); try { data = JSON.parse(out) } catch { data = out } err = ''; trace.push({ Step: name, Type: 'Task', Result: clip(out, 90) }); break } catch (e) { err = (e as Error).message; trace.push({ Step: name, Type: `Task, attempt ${x}`, Result: 'Error: ' + clip(err, 80) }) } }
      if (err) { if (!st.Catch?.[0]) throw new Error(err); next = st.Catch[0].Next; data = { Error: err } }
    } else if (st.Type === 'Choice') {
      const hit = (st.Choices ?? []).find((x: any) => { const v = pick(x.Variable); return 'StringEquals' in x ? v === x.StringEquals : 'NumericGreaterThan' in x ? v > x.NumericGreaterThan : 'NumericLessThan' in x ? v < x.NumericLessThan : 'NumericEquals' in x ? v === x.NumericEquals : 'BooleanEquals' in x ? v === x.BooleanEquals : false })
      next = hit?.Next ?? st.Default; need(next, `States.NoChoiceMatched in "${name}".`); trace.push({ Step: name, Type: 'Choice', Result: 'Go to ' + next })
    } else if (st.Type === 'Parallel') { data = st.Branches.map((b: any) => runStates(c, b, data, trace, depth + 1)); trace.push({ Step: name, Type: 'Parallel', Result: `${data.length} branches finished` }) }
    else if (st.Type === 'Map') { const list = st.ItemsPath ? pick(st.ItemsPath) : data; need(Array.isArray(list), `Map "${name}" needs a list.`); data = list.slice(0, 20).map((x: any) => runStates(c, st.ItemProcessor ?? st.Iterator, x, trace, depth + 1)); trace.push({ Step: name, Type: 'Map', Result: `${data.length} items finished` }) }
    else if (st.Type === 'Succeed') { trace.push({ Step: name, Type: 'Succeed', Result: '' }); return data }
    else if (st.Type === 'Fail') { trace.push({ Step: name, Type: 'Fail', Result: st.Cause ?? '' }); throw new Error(st.Error ?? st.Cause ?? 'Failed') }
    else throw new Error(`The state type ${st.Type} is not supported.`)
    if (st.End || !next) return data
    name = next
  }
  throw new Error('Stopped after 50 steps.')
}
export function execute(c: Ctx, i: Item, input: any): Out {
  const trace: Trace[] = []; let status = 'SUCCEEDED'
  try { runStates(c, JSON.parse(i.d.definition), input, trace) } catch (e) { status = 'FAILED'; trace.push({ Step: 'Execution', Type: 'FAILED', Result: (e as Error).message }) }
  c.patch(i.id, { runs: [{ Time: time(c.now), Status: status, Steps: trace.length }, ...(i.d.runs ?? [])].slice(0, 20) })
  return trace
}
const MACHINE = JSON.stringify({ StartAt: 'IsLarge', States: { IsLarge: { Type: 'Choice', Choices: [{ Variable: '$.total', NumericGreaterThan: 100, Next: 'AskApproval' }], Default: 'Accept' }, AskApproval: { Type: 'Wait', Seconds: 60, Next: 'Accept' }, Accept: { Type: 'Pass', Result: { status: 'accepted' }, Next: 'Done' }, Done: { Type: 'Succeed' } } }, null, 2)

const envOf = (text = ''): Record<string, string> => Object.fromEntries(text.split('\n').map(x => x.trim()).filter(Boolean).map(l => { const m = /^([A-Za-z]\w*)=(.*)$/.exec(l); need(m, `Write environment variables as NAME=value, not "${clip(l, 30)}".`); need(!/^AWS_/.test(m![1]), 'InvalidParameterValueException: names that start with AWS_ are reserved.'); return [m![1], m![2]] }))
const codeFor = (v: V) => { if (v.code !== 'own') return v.source ?? ''; need(/nodejs/.test(v.runtime), 'Your own code runs only with a Node.js runtime here.'); need(v.source?.trim(), 'Enter the code of the function.'); need(bytes(v.source) <= 50000, 'Keep the code under 50 KB.'); return v.source }

// ---- API Gateway ----
/** A Lambda proxy answer { statusCode, body } becomes an HTTP response. */
const httpAnswer = (out: string) => { let x: any; try { x = JSON.parse(out) } catch { return '200 OK\n' + out } if (!x || typeof x !== 'object' || !('statusCode' in x)) return '200 OK\n' + out; return `${x.statusCode} ${({ 200: 'OK', 201: 'Created', 400: 'Bad Request', 404: 'Not Found', 500: 'Internal Server Error' } as any)[x.statusCode] ?? ''}\n${Object.entries(x.headers ?? {}).map(([k, h]) => `${k}: ${h}\n`).join('')}${typeof x.body === 'string' ? x.body : JSON.stringify(x.body ?? '')}` }
/** A small part of the mapping language: $input.path('$.a'), $input.params('id'), $input.body and $stageVariables.x. */
function mapBody(template: string, body: string, params: Record<string, string>, vars: Record<string, string>): string {
  let doc: any = {}; try { doc = JSON.parse(body || '{}') } catch { /* The template may not need the body. */ }
  const get = (p: string) => p.replace(/^\$\.?/, '').split('.').filter(Boolean).reduce((x, k) => x?.[k], doc), plain = (x: any) => (x === undefined ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x))
  return template.replace(/\$input\.path\('([^']+)'\)/g, (_m, p) => plain(get(p))).replace(/\$input\.params\('([^']+)'\)/g, (_m, p) => params[p] ?? '').replace(/\$input\.body/g, body).replace(/\$stageVariables\.(\w+)/g, (_m, k) => vars[k] ?? '')
}
/** WebSocket: the message goes to the route named in its "action" field. */
function socket(c: Ctx, i: Item, client: string, message: string): Out {
  const me = i.d.clients?.find((x: any) => x.id === client); need(me, 'Connect a client first.')
  let action = '$default'; try { action = JSON.parse(message).action ?? '$default' } catch { /* Not JSON: use the default route. */ }
  const r = i.d.routes.find((x: any) => x.path === action) ?? i.d.routes.find((x: any) => x.path === '$default')
  if (!r) return `{"message": "Forbidden"} · there is no route for ${action} and no $default route`
  const f = c.find(r.target); let out = '(no answer)'
  if (f?.kind === 'function') try { out = invoke(c, f, { requestContext: { connectionId: client, routeKey: r.path, eventType: 'MESSAGE' }, body: message }, 'WebSocket') } catch (e) { out = 'Internal server error: ' + (e as Error).message }
  c.patch(i.id, { total: (i.d.total ?? 0) + 1 })
  return `Route: ${r.path}\nAnswer: ${out}\n\nMessages that the server pushed are in the table of connected clients.`
}
function callApi(c: Ctx, i: Item, v: V): Out {
  need(i.d.type !== 'WebSocket', 'This is a WebSocket API. Connect a client and send a message.')
  const stage = v.stage ? i.d.stages?.[v.stage] : undefined; need(!v.stage || stage, 'Choose a stage.')
  const canary = stage?.canary && (stage.calls ?? 0) % 100 < stage.canary.percent
  const d = stage ? { ...i.d, routes: canary ? stage.canary.routes : stage.routes, rate: stage.rate ?? i.d.rate } : i.d, waf = checkWaf(c, i.id, { path: v.path, ip: v.ip || '198.51.100.7', country: 'IN', body: v.body })
  if (waf) return '403 Forbidden · blocked by ' + waf
  const r = d.routes.find((x: any) => (x.method === 'ANY' || x.method === v.method) && new RegExp('^' + x.path.replace(/\{[^}]+\}/g, '[^/]+') + '$').test(v.path))
  if (!r) return `403 {"message":"Missing Authentication Token"} · there is no route for ${v.method} ${v.path}`
  if (d.auth === 'iam') { const x = decide(c.s, c.s.session, 'execute-api:Invoke'); if (!x.allowed) return '403 Forbidden · ' + x.reason }
  if (d.auth.startsWith('pool')) { const pool = c.find(d.auth); if (!pool?.d.tokens?.some((x: any) => x.token === v.token && x.until > c.now)) return '401 Unauthorized · send a valid ID token from the user pool' }
  if (d.auth === 'lambda' && v.token !== 'allow') return '401 Unauthorized · the Lambda authorizer accepts only the token "allow"'
  if (stage) c.patch(i.id, { stages: { ...c.get(i.id).d.stages, [v.stage]: { ...stage, calls: (stage.calls ?? 0) + 1 } } })
  if (d.needKey) {
    const k = d.keys?.find((x: any) => x.key === v.apiKey); if (!k) return '403 {"message":"Forbidden"} · send a valid x-api-key'
    const today = Math.floor(c.now / 86400000), used = k.day === today ? k.used : 0; if (used >= k.quota) return `429 {"message":"Limit Exceeded"} · the usage plan of ${k.name} allows ${k.quota} requests per day`
    c.patch(i.id, { keys: c.get(i.id).d.keys.map((x: any) => (x.key === k.key ? { ...x, day: today, used: used + 1 } : x)) })
  }
  const params: Record<string, string> = Object.fromEntries([...r.path.matchAll(/\{(\w+)\+?\}/g)].map((m: any, n: number) => [m[1], new RegExp('^' + r.path.replace(/\{\w+\+\}/g, '(.+)').replace(/\{[^}]+\}/g, '([^/]+)') + '$').exec(v.path)?.[n + 1] ?? '']))
  if (r.required && v.method !== 'GET') { let b: any = {}; try { b = JSON.parse(v.body || '{}') } catch { return '400 {"message":"Invalid request body"}' } const miss = r.required.split(',').map((x: string) => x.trim()).filter((x: string) => b?.[x] === undefined); if (miss.length) return `400 {"message":"Invalid request body"} · missing: ${miss.join(', ')}. Your backend was not called.` }
  const input = r.template ? mapBody(r.template, v.body, params, stage?.vars ?? {}) : v.body
  const recent = (d.calls ?? []).filter((x: number) => c.now - x < 1000)
  if (recent.length >= d.rate) return '429 Too Many Requests · the stage throttle is ' + d.rate + ' requests per second'
  c.patch(i.id, { calls: [...recent, c.now], total: (d.total ?? 0) + 1 })
  const key = v.method + v.path, old = d.cached?.[key]
  if (d.cache && v.method === 'GET' && old?.until > c.now) return `200 OK · from the API cache for ${Math.ceil((old.until - c.now) / 1000)} s more\n${old.out}`
  let out = '{"message":"mock"}'
  if (r.target) {
    const x = c.find(r.target)
    try { if (x?.kind === 'function') out = invoke(c, x, r.template ? json(input, 'The mapped body') : { httpMethod: v.method, path: v.path, resource: r.path, pathParameters: params, stageVariables: stage?.vars ?? {}, body: v.body, user: v.token ? 'signed-in' : undefined }, 'API Gateway'); else if (x?.kind === 'table') out = v.method === 'GET' ? JSON.stringify(x.d.items) : JSON.stringify(putItem(c, x, json(input, 'Request body'))); else { out = c.deliver(r.target, { body: input, path: v.path }); if (out.startsWith('Failed')) throw new Error(out) } }
    catch (e) { return `${/timed out/.test((e as Error).message) ? '504 Gateway Timeout · API Gateway waits at most 29 seconds by default' : '502 Bad Gateway'} · ${(e as Error).message}` }
  }
  if (d.cache && v.method === 'GET') c.patch(i.id, { cached: { ...d.cached, [key]: { out, until: c.now + 300000 } } })
  return httpAnswer(out) + (stage ? `\n\nStage: ${v.stage}${canary ? ' (canary release)' : ''}` : '\n\nTest of the working copy. Clients see only what you deploy to a stage.')
}

export const serverless: Service[] = [
  { key: 'lambda', name: 'Lambda', group: 'Compute', about: 'Run code without servers', prefix: 'lambda', notBuilt: 'your own Python, Java or .NET code. Your own Node.js code does run, in this browser. Promises work with await, not with then().', kinds: [{
    key: 'function', one: 'Function', many: 'Functions', about: 'A function runs when an event arrives. You pay per request and per GB-second. More memory also gives more CPU.',
    fields: [sel('runtime', 'Runtime', ['nodejs22.x', 'python3.13', 'java21', 'dotnet8', 'provided.al2023', 'container image']), sel('code', 'What the code does', Object.entries(CODE).map(([k, x]) => [k, x.label])), sel('role', 'Execution role', roles('lambda.amazonaws.com'), 'Add AWSLambdaBasicExecutionRole for logs, and access to the target.', 'No role'), sel('target', 'Target table, queue, topic or email identity', of('table', 'queue', 'topic', 'identity'), undefined, 'None'), sel('bucket', 'Target bucket for thumbnails', buckets, undefined, 'None'), area('source', 'Your code (index.mjs)', SAMPLE, 'Used with “Run my own code”. It runs in your browser with a simulated AWS SDK.'), area('env', 'Environment variables', '', 'One per line, such as TABLE=orders.'), n('memory', 'Memory (MB)', 128, '128 to 10240.'), n('timeout', 'Timeout (seconds)', 3, '1 to 900, which is 15 minutes.'), sel('subnet', 'VPC subnet', subnets, 'For private resources such as RDS. A function in a VPC needs a NAT gateway to reach the internet.', 'Not in a VPC')],
    create: (_c, v) => ({ d: { ...v, env: envOf(v.env), source: codeFor(v), memory: int(v.memory, 128, 10240, 'Memory'), timeout: int(v.timeout, 1, 900, 'Timeout'), sources: [], reserved: null, provisioned: 0 } }), names: /^[\w-]{1,64}$/,
    facts: (i, s) => [['Runtime', i.d.runtime], ['Environment variables', Object.keys(i.d.env ?? {}).join(', ')], ['Code', CODE[i.d.code].label], ['Runs', i.d.runs ?? 0], ['Memory', i.d.memory + ' MB'], ['Timeout', i.d.timeout + ' s'], ['Execution role', i.d.role || 'None'], ['Network', i.d.subnet ? nameOf(s, i.d.subnet) : 'AWS network, not in your VPC'], ['Reserved concurrency', i.d.reserved ?? 'None, shares ' + LIMIT], ['Provisioned concurrency', i.d.provisioned], ['SnapStart', i.d.snapStart ? 'On' : 'Off'], ['Version', i.d.version ?? '$LATEST'], ['On failure', nameOf(s, i.d.onFail)], ['Cost so far', '$' + (i.d.cost ?? 0).toFixed(8)], ['Function URL', i.d.url]],
    tables: (i, s) => [['Triggers', i.d.sources.map((x: any) => ({ Source: nameOf(s, x.id), Kind: s.items.find(y => y.id === x.id)?.kind ?? 'removed', 'Batch size': x.batch })), 'No queue or stream triggers. SNS, S3 and EventBridge triggers are set in those services.']],
    acts: [
      { label: 'Test', iam: 'InvokeFunction', fields: [area('event', 'Event (JSON)', '{"price": 20, "quantity": 2}')], run: (c, i, v) => { const event = json(v.event, 'The event'); try { return invoke(c, i, event) } catch (e) { return `{"errorMessage": "${(e as Error).message}"}` } } },
      { label: 'Edit code', iam: 'UpdateFunctionCode', fields: [{ ...area('source', 'Code (index.mjs)'), from: i => i.d.source || (i.d.code === 'own' ? SAMPLE : SAMPLE) }], run: (c, i, v) => { c.patch(i.id, { code: 'own', source: codeFor({ ...v, code: 'own', runtime: i.d.runtime }) }); return 'Saved. The next run uses this code. console.log lines go to CloudWatch Logs.' } },
      { label: 'Edit environment variables', iam: 'UpdateFunctionConfiguration', fields: [{ ...area('env', 'Environment variables'), from: i => Object.entries(i.d.env ?? {}).map(([k, x]) => `${k}=${x}`).join('\n') }], run: (c, i, v) => c.patch(i.id, { env: envOf(v.env) }) },
      { label: 'Add trigger', iam: 'CreateEventSourceMapping', fields: [sel('source', 'Queue or stream', of('queue', 'stream')), n('batch', 'Batch size', 10)], run: (c, i, v) => { const src = c.get(v.source, 'Create a queue or a data stream first.'); need(src.kind !== 'queue' || src.d.visibility >= i.d.timeout, 'InvalidParameterValueException: the queue visibility timeout must not be shorter than the function timeout.'); c.patch(i.id, { sources: [...i.d.sources, { id: v.source, batch: int(v.batch, 1, 1000, 'Batch size'), read: src.d.seq ?? 0 }] }) } },
      { label: 'Send many requests at once', iam: 'InvokeFunction', fields: [n('count', 'Requests at the same time', 1500)], run: (c, i, v) => { const count = int(v.count, 1, 100000, 'Requests'), kept = c.list('function').filter(f => f.id !== i.id).reduce((a, f) => a + (f.d.reserved ?? 0), 0), cap = i.d.reserved ?? LIMIT - kept, ok = Math.min(cap, count); metric(c, 'Lambda', i.name + '/Throttles', count - ok); return [{ Result: 'Ran', Requests: ok, Note: `${Math.min(ok, i.d.provisioned)} without a cold start` }, { Result: 'Throttled (429)', Requests: count - ok, Note: i.d.reserved === null ? `This function could use all ${cap} and starve other functions. Set a reserved concurrency.` : `Reserved concurrency is ${cap}` }] } },
      { label: 'Edit configuration', iam: 'UpdateFunctionConfiguration', fields: [sel('code', 'What the code does', Object.entries(CODE).map(([k, x]) => [k, x.label]), undefined, 'No change'), n('memory', 'Memory (MB)', 512), n('timeout', 'Timeout (seconds)', 30), t('reserved', 'Reserved concurrency', '', 'Empty for none. 0 stops the function.'), n('provisioned', 'Provisioned concurrency', 0), chk('snapStart', 'SnapStart (Java, Python and .NET)'), sel('onFail', 'On-failure destination', of('queue', 'topic'), undefined, 'None')], run: (c, i, v) => { need(!v.snapStart || /java|python|dotnet/.test(i.d.runtime), 'SnapStart does not support this runtime.'); need(!v.snapStart || !Number(v.provisioned), 'SnapStart and provisioned concurrency cannot be used together.'); c.patch(i.id, { code: v.code || i.d.code, memory: int(v.memory, 128, 10240, 'Memory'), timeout: int(v.timeout, 1, 900, 'Timeout'), reserved: v.reserved === '' ? null : int(v.reserved, 0, 900, 'Reserved concurrency'), provisioned: int(v.provisioned, 0, 900, 'Provisioned concurrency'), snapStart: !!v.snapStart, onFail: v.onFail }) } },
      { label: 'View code', iam: 'GetFunction', run: (_c, i) => (i.d.code === 'own' ? i.d.source : CODE[i.d.code].source) }, { label: 'Publish version', run: (c, i) => { c.patch(i.id, { version: (i.d.version ?? 0) + 1 }) } },
      { label: 'Create alias', fields: [t('alias', 'Alias', 'live'), n('version', 'Version', 1), n('next', 'Second version', 0, '0 for none. Used for canary releases.'), n('weight', 'Traffic to the second version (%)', 10)], run: (c, i, v) => { need(Number(v.version) >= 1 && Number(v.version) <= (i.d.version ?? 0) && Number(v.next) <= (i.d.version ?? 0), 'Publish that version first.'); c.patch(i.id, { aliases: { ...i.d.aliases, [v.alias]: { version: Number(v.version), next: Number(v.next), weight: Number(v.next) ? int(v.weight, 0, 100, 'Weight') : 0 } } }); return `${v.alias} points to version ${v.version}${Number(v.next) ? `, and ${v.weight}% of requests go to version ${v.next}` : ''}. Clients use the alias, so you can change versions without changing them.` } },
      { label: 'Create function URL', iam: 'CreateFunctionUrlConfig', when: i => !i.d.url, fields: [sel('auth', 'Auth type', [['none', 'NONE: public'], ['iam', 'AWS_IAM: only signed requests']]), t('origin', 'Allowed CORS origin', '*')], run: (c, i, v) => c.patch(i.id, { url: `https://${hash(i.id).toString(36)}.lambda-url.ap-south-1.on.aws/`, urlAuth: v.auth, cors: v.origin }) },
      { label: 'Call function URL', iam: 'InvokeFunctionUrl', when: i => !!i.d.url, fields: [area('body', 'Body', '{"price": 5}'), chk('signed', 'Sign the request with IAM')], run: (c, i, v) => { if (i.d.urlAuth === 'iam') { need(v.signed, '403 Forbidden: the function URL needs a signed request.'); const x = decide(c.s, c.s.session, 'lambda:InvokeFunctionUrl'); need(x.allowed, '403 Forbidden: ' + x.reason) } try { return httpAnswer(invoke(c, i, { requestContext: { http: { method: 'POST' } }, rawPath: '/', body: v.body, ...(i.d.code === 'own' ? {} : json(v.body || '{}', 'The body')) }, 'function URL')) } catch (e) { return '502 Bad Gateway · ' + (e as Error).message } } },
      { label: 'Estimate price', iam: 'GetFunction', fields: [n('requests', 'Requests per month', 3000000), n('ms', 'Milliseconds each', 200)], run: (_c, i, v) => { const r = Number(v.requests), gb = r * (Number(v.ms) / 1000) * (i.d.memory / 1024), a = Math.max(0, r - 1e6) * 2e-7, b = Math.max(0, gb - 400000) * 0.0000166667; return [{ Item: 'Requests', Used: r, 'After free tier': usd(a) }, { Item: 'GB-seconds', Used: Math.round(gb), 'After free tier': usd(b) }, { Item: 'Total per month', Used: '', 'After free tier': usd(a + b) }] } },
    ],
    receive: (c, i, e) => invokeAsync(c, i.id, e),
    tick: (c, i) => { for (const src of i.d.sources) { const q = c.find(src.id); if (!q) continue
      if (q.kind === 'queue' && visible(q, c.now)) { const got = receive(c, q.id, Math.min(10, src.batch)); if (got.length) try { invoke(c, c.get(i.id), { Records: got.map(m => ({ messageId: m.id, body: m.body })) }, 'SQS batch of ' + got.length); removeMessages(c, q.id, got.map(m => m.id)) } catch { /* Messages come back after the visibility timeout. */ } }
      if (q.kind === 'stream' && (q.d.seq ?? 0) > src.read) { const got = q.d.records.filter((r: any) => r.seq > src.read).slice(0, src.batch); const read = got.at(-1)?.seq ?? q.d.seq; c.patch(i.id, { sources: c.get(i.id).d.sources.map((x: any) => (x.id === src.id ? { ...x, read } : x)) }); try { invoke(c, c.get(i.id), { Records: got }, 'Kinesis batch of ' + got.length) } catch { /* shown in the activity list */ } } } },
  }] },
  { key: 'dynamodb', name: 'DynamoDB', group: 'Database', about: 'Fast NoSQL tables', prefix: 'dynamodb', kinds: [
    { key: 'table', one: 'Table', many: 'Tables', about: 'A serverless NoSQL table with replicas in three zones. Items can have different attributes. The key decides how you can query.',
      fields: [t('pk', 'Partition key', 'userId'), t('sk', 'Sort key', '', 'Optional.'), sel('mode', 'Capacity mode', [['on-demand', 'On-demand: pay per request'], ['provisioned', 'Provisioned: planned units with auto scaling']]), n('rcu', 'Read units', 5), n('wcu', 'Write units', 5), sel('class', 'Table class', ['Standard', 'Standard-IA'])],
      create: (_c, v) => { need(/^\w+$/.test(v.pk), 'Enter a partition key name.'); need(v.pk !== v.sk, 'The two keys need different names.'); return { ms: 2500, d: { ...v, rcu: int(v.rcu, 1, 40000, 'Read units'), wcu: int(v.wcu, 1, 40000, 'Write units'), items: [], indexes: [], replicas: ['ap-south-1'] } } }, names: /^[\w.-]{3,255}$/,
      facts: (i, s) => [['Keys', i.d.pk + (i.d.sk ? ' + ' + i.d.sk : '')], ['Items', i.d.items.length], ['Mode', i.d.mode === 'provisioned' ? `${i.d.rcu} read, ${i.d.wcu} write units` : 'On-demand'], ['Indexes', i.d.indexes.map((x: any) => x.name).join(', ')], ['Stream', i.d.stream ? (i.d.stream === 'on' ? 'On' : 'To ' + nameOf(s, i.d.stream)) : 'Off'], ['Time to live', i.d.ttl], ['Replicas', i.d.replicas.join(', ')], ['DAX', i.d.dax ? 'On, answers in microseconds' : 'Off'], ['Point-in-time recovery', i.d.pitr ? 'On, last 35 days' : 'Off'], ['Table class', i.d.class]],
      tables: i => [['Items', rowsOf(i.d.items, i) as any, 'No items.'], ...(i.d.changes ? [['Stream records', i.d.changes] as [string, any]] : [])].map(([a, b, c]: any) => [a, Array.isArray(b) ? b.map(({ 'Read units': _r, ...x }: any) => x) : [], c]),
      acts: [
        { label: 'Put item', fields: [area('item', 'Item (JSON)', '{"userId": "amy", "score": 42}'), t('condition', 'Condition expression', '', 'Optional, such as attribute_not_exists(userId).'), area('values', 'Expression values (JSON)', '', 'Such as {":min": 10}.')], run: (c, i, v) => putItem(c, i, json(v.item, 'The item'), { ConditionExpression: v.condition, ExpressionAttributeValues: v.values ? json(v.values, 'Expression values') : {} }) },
        { label: 'Update item', fields: [area('key', 'Key (JSON)', '{"userId": "amy"}'), t('update', 'Update expression', 'SET score = if_not_exists(score, :zero) + :one'), t('condition', 'Condition expression'), area('values', 'Expression values (JSON)', '{":one": 1, ":zero": 0}')], run: (c, i, v) => JSON.stringify(writeItem(c, i, json(v.key, 'The key'), { UpdateExpression: v.update, ConditionExpression: v.condition, ExpressionAttributeValues: json(v.values || '{}', 'Expression values') }), null, 2) },
        { label: 'Run PartiQL', iam: 'PartiQLSelect', fields: [{ ...area('text', 'Statement'), from: i => `SELECT * FROM "${i.name}" WHERE ${i.d.pk} = 'amy'` }], run: (c, i, v) => { const before = c.get(i.id).d.items, rows = partiql(c, v.text); return /^\s*select/i.test(v.text) ? rowsOf(rows, i) : `Done. The table has ${c.get(i.id).d.items.length} items (it had ${before.length}).` } },
        { label: 'Write a transaction', iam: 'TransactWriteItems', fields: [{ ...area('list', 'Actions (JSON)', '', 'All succeed or none. A transaction uses twice the write units.'), from: i => JSON.stringify([{ Put: { TableName: i.name, Item: { [i.d.pk]: 'order-1', ...(i.d.sk ? { [i.d.sk]: 'a' } : {}), total: 40 }, ConditionExpression: `attribute_not_exists(${i.d.pk})` } }, { Update: { TableName: i.name, Key: { [i.d.pk]: 'amy', ...(i.d.sk ? { [i.d.sk]: 'a' } : {}) }, UpdateExpression: 'ADD orders :one', ExpressionAttributeValues: { ':one': 1 } } }], null, 2) }], run: (c, _i, v) => { const list = json(v.list, 'The list'); transact(c, list); return `${list.length} actions were written together.` } },
        { label: 'Query', fields: [sel('index', 'Index', (_s, i) => (i?.d.indexes ?? []).map((x: any) => [x.name, x.name]), undefined, 'Table keys'), t('pk', 'Partition key value', 'amy'), t('sk', 'Sort key starts with'), chk('consistent', 'Strongly consistent read')], run: (_c, i, v) => { const x = i.d.indexes.find((y: any) => y.name === v.index), key = x?.pk ?? i.d.pk; need(!(x && v.consistent), 'A global secondary index supports only eventually consistent reads.'); need(v.pk, 'A query needs the partition key value. Use a scan to read everything.'); return rowsOf(i.d.items.filter((y: any) => String(y[key]) === v.pk && (!v.sk || String(y[x ? x.sk : i.d.sk] ?? '').startsWith(v.sk))), i, !!v.consistent) } },
        { label: 'Scan', fields: [t('attribute', 'Filter attribute'), t('equals', 'Equals')], run: (_c, i, v) => rowsOf(i.d.items.filter((x: any) => !v.attribute || String(x[v.attribute]) === v.equals), i) },
        { label: 'Delete item', fields: [t('pk', 'Partition key value'), t('sk', 'Sort key value')], run: (c, i, v) => { const x = i.d.items.find((y: any) => String(y[i.d.pk]) === v.pk && (!i.d.sk || String(y[i.d.sk]) === v.sk)); need(x, 'No item has that key.'); c.patch(i.id, { items: i.d.items.filter((y: any) => y !== x) }); stream(c, i, 'REMOVE', undefined, x) } },
        { label: 'Create global secondary index', iam: 'UpdateTable', fields: [t('name', 'Index name', 'by-city'), t('pk', 'Partition key', 'city'), t('sk', 'Sort key')], run: (c, i, v) => { need(v.name && v.pk, 'Enter a name and a partition key.'); c.patch(i.id, { indexes: [...i.d.indexes, v] }) } },
        { label: 'Turn on stream', iam: 'UpdateTable', fields: [sel('target', 'Send changes to', of('function', 'stream', 'firehose'), undefined, 'Keep in the stream only')], run: (c, i, v) => c.patch(i.id, { stream: v.target || 'on', changes: i.d.changes ?? [] }) },
        { label: 'Set time to live', iam: 'UpdateTimeToLive', fields: [t('ttl', 'Attribute', 'expires', 'Holds a time in seconds since 1970. Items are removed after it. No write units are used.')], run: (c, i, v) => c.patch(i.id, { ttl: v.ttl }) },
        { label: 'Test load', iam: 'GetItem', fields: [n('reads', 'Reads per second', 50), n('writes', 'Writes per second', 20)], run: (_c, i, v) => { const row = (k: string, want: number, cap: number) => { const ok = i.d.mode === 'provisioned' ? Math.min(want, cap) : want; return { Operation: k, Wanted: want, Served: ok, Throttled: want - ok } }; return [row('Reads of 4 KB, eventually consistent', Number(v.reads), i.d.dax ? 1e9 : i.d.rcu * 2), row('Writes of 1 KB', Number(v.writes), i.d.wcu)] } },
        { label: 'Add replica Region', iam: 'CreateGlobalTable', fields: [sel('region', 'Region', ['eu-central-1', 'us-east-1', 'ap-southeast-1'])], run: (c, i, v) => { need(i.d.stream, 'Turn on the stream first. Global tables use it to copy changes.'); need(!i.d.replicas.includes(v.region), 'That Region already has a replica.'); c.patch(i.id, { replicas: [...i.d.replicas, v.region] }); return 'Applications can now read and write in both Regions (active-active).' } },
        { label: 'Turn DAX on or off', iam: 'CreateCluster', run: (c, i) => c.patch(i.id, { dax: !i.d.dax }) }, { label: 'Turn point-in-time recovery on or off', iam: 'UpdateContinuousBackups', run: (c, i) => c.patch(i.id, { pitr: !i.d.pitr }) },
        { label: 'Create backup', fields: [t('backup', 'Backup name', 'before-change')], run: (c, i, v) => { need(v.backup, 'Enter a name.'); c.add('table-backup', v.backup, { table: i.name, pk: i.d.pk, sk: i.d.sk, items: i.d.items }) } },
        { label: 'Export to S3', iam: 'ExportTableToPointInTime', fields: [sel('bucket', 'Bucket', buckets)], run: (c, i, v) => { need(i.d.pitr, 'PointInTimeRecoveryUnavailableException: turn on point-in-time recovery first.'); need(v.bucket, 'Choose a bucket.'); const key = `dynamodb/${i.name}/${c.now}.json`; c.core((s, now) => putObject(s, v.bucket, key, i.d.items.map((x: any) => JSON.stringify(x)).join('\n'), now)); return `Exported to s3://${v.bucket}/${key} without using read units.` } },
      ],
      receive: (c, i, e) => putItem(c, i, { [i.d.pk]: newId('id'), ...(i.d.sk ? { [i.d.sk]: String(c.now) } : {}), ...e }),
      tick: (c, i) => { if (!i.d.ttl) return; const old = i.d.items.filter((x: any) => Number(x[i.d.ttl]) > 0 && Number(x[i.d.ttl]) * 1000 < c.now); if (!old.length) return; c.patch(i.id, { items: i.d.items.filter((x: any) => !old.includes(x)) }); for (const x of old) stream(c, c.get(i.id), 'REMOVE', undefined, x); c.note(i.id, `${old.length} items expired`) } },
    { key: 'table-backup', one: 'Backup', many: 'Backups', about: 'On-demand backups stay until you delete them. A restore always makes a new table.', fields: [sel('table', 'Table', of('table'))], create: (c, v) => { const x = c.get(v.table, 'Create a table first.'); return { d: { table: x.name, pk: x.d.pk, sk: x.d.sk, items: x.d.items } } }, facts: i => [['Table', i.d.table], ['Items', i.d.items.length]],
      acts: [{ label: 'Restore to new table', iam: 'RestoreTableFromBackup', fields: [t('to', 'New table name', 'restored')], run: (c, i, v) => { need(v.to && !c.list('table').some(x => x.name === v.to), 'Enter a table name that is not in use.'); c.add('table', v.to, { pk: i.d.pk, sk: i.d.sk, mode: 'on-demand', rcu: 5, wcu: 5, class: 'Standard', items: i.d.items, indexes: [], replicas: ['ap-south-1'] }, { ms: 3000 }) } }] },
  ] },
  { key: 'apigateway', name: 'API Gateway', group: 'Networking', about: 'Build REST, HTTP and WebSocket APIs', prefix: 'apigateway', kinds: [{
    key: 'api', one: 'API', many: 'APIs', about: 'API Gateway receives HTTP requests, checks who sends them, limits their rate, can cache answers, and passes them to Lambda or another service.',
    fields: [sel('type', 'Type', ['REST', 'HTTP', 'WebSocket']), sel('endpoint', 'Endpoint type', [['edge', 'Edge-optimized: requests enter at CloudFront locations'], ['regional', 'Regional'], ['private', 'Private: only from your VPC through an interface endpoint']]), sel('auth', 'Authorization', s => [['none', 'None'], ['iam', 'IAM, for internal applications'], ['lambda', 'Lambda authorizer'], ...of('pool')(s).map(([v, l]): [string, string] => [v, 'Cognito user pool: ' + l])]), n('rate', 'Requests per second', 10), chk('cache', 'Cache GET answers for 300 seconds')],
    create: (_c, v) => { need(!v.cache || v.type === 'REST', 'Only REST APIs have a cache.'); return { d: { ...v, rate: int(v.rate, 1, 10000, 'Rate'), routes: [] } } }, facts: (i, s) => [['Type', i.d.type], ['Endpoint', i.d.endpoint], ['Authorization', i.d.auth.startsWith('pool') ? 'Cognito: ' + nameOf(s, i.d.auth) : i.d.auth], ['Requests', i.d.total ?? 0], ['Throttle', i.d.rate + ' per second'], ['Cache', i.d.cache ? 'On' : 'Off'], ['API keys', i.d.needKey ? 'Required' : 'Not required'], ['Invoke URL', `${i.d.type === 'WebSocket' ? 'wss' : 'https'}://${hash(i.id).toString(36)}.execute-api.ap-south-1.amazonaws.com/${Object.keys(i.d.stages ?? {})[0] ?? '(deploy to a stage first)'}`]],
    tables: (i, s) => [['Routes', i.d.routes.map((r: any) => ({ Method: r.method, Path: r.path, Integration: r.target ? nameOf(s, r.target) : 'Mock response', Mapping: r.template ? 'Yes' : '–', 'Required fields': r.required || '–' })), 'No routes.'], ...(i.d.type === 'WebSocket' ? [['Connected clients', (i.d.clients ?? []).map((x: any) => ({ Connection: x.id, 'Messages received': x.inbox.join(' | ') || '–' })), 'No clients.'] as [string, any[], string]] : [['Stages', Object.entries<any>(i.d.stages ?? {}).map(([Stage, x]) => ({ Stage, Routes: x.routes.length, Variables: Object.entries(x.vars).map(([k, y]) => `${k}=${y}`).join(', ') || '–', Canary: x.canary ? x.canary.percent + '%' : '–', Deployments: x.version })), 'Not deployed.'] as [string, any[], string], ['API keys and usage plans', (i.d.keys ?? []).map((k: any) => ({ Customer: k.name, Key: k.key, 'Used today': k.used, 'Quota per day': k.quota }))] as [string, any[]]])],
    acts: [
      { label: 'Create route', iam: 'PUT', fields: [sel('method', 'Method', ['GET', 'POST', 'PUT', 'DELETE', 'ANY']), t('path', 'Path', '/orders', 'For a WebSocket API, use a route key such as sendMessage or $default. {id} is a path parameter.'), area('template', 'Mapping template', '', `Optional. Changes the request, for example {"id": "$input.params('id')", "qty": $input.path('$.quantity')}.`), t('required', 'Required body fields', '', 'Optional. The API answers 400 when one is missing.'), sel('target', 'Integration', of('function', 'queue', 'stream', 'table', 'machine', 'topic'), undefined, 'Mock response')], run: (c, i, v) => { need(i.d.type === 'WebSocket' ? /^\$?\w+$/.test(v.path) : /^\/[\w\-/{}+]*$/.test(v.path), i.d.type === 'WebSocket' ? 'Use a route key such as sendMessage or $default.' : 'A path starts with /.'); c.patch(i.id, { routes: [...i.d.routes.filter((r: any) => r.method + r.path !== v.method + v.path), v] }) } },
      { label: 'Deploy to stage', iam: 'POST', when: i => i.d.type !== 'WebSocket', fields: [t('stage', 'Stage', 'prod'), t('vars', 'Stage variables', '', 'Such as alias=live, env=prod.'), n('canary', 'Canary: share of traffic (%)', 0, '0 replaces the stage for everyone.')], run: (c, i, v) => { need(/^\w{1,30}$/.test(v.stage), 'Use a simple stage name.'); need(i.d.routes.length, 'Create a route first.'); const old = i.d.stages?.[v.stage], percent = int(v.canary, 0, 100, 'Canary'), vars = v.vars ? Object.fromEntries(v.vars.split(',').map(x => x.split('=').map(y => y.trim()))) : old?.vars ?? {}; need(!percent || old, 'Deploy the stage once before you use a canary.'); c.patch(i.id, { stages: { ...i.d.stages, [v.stage]: percent ? { ...old, vars, canary: { percent, routes: i.d.routes } } : { routes: i.d.routes, vars, calls: 0, version: (old?.version ?? 0) + 1 } } }); return percent ? `${percent}% of requests to ${v.stage} now use the new routes. Deploy again with 0 to finish.` : `Deployed. Later changes to routes stay private until you deploy again.` } },
      { label: 'Create API key and usage plan', iam: 'POST', when: i => i.d.type === 'REST', fields: [t('customer', 'Customer', 'partner-a'), n('quota', 'Requests per day', 5)], run: (c, i, v) => { const key = 'key-' + newId('k').slice(2); c.patch(i.id, { needKey: true, keys: [...(i.d.keys ?? []), { name: v.customer, key, quota: int(v.quota, 1, 1e6, 'Quota'), used: 0 }] }); return `x-api-key: ${key}\n\nEvery request now needs a key. A key identifies a customer. It is not a sign-in.` } },
      { label: 'Connect client', iam: 'GET', when: i => i.d.type === 'WebSocket', run: (c, i) => { const id = 'c-' + newId('ws').slice(3, 11); c.patch(i.id, { clients: [...(i.d.clients ?? []), { id, inbox: [] }].slice(-10) }); return `Connected. Connection ID: ${id}. The connection stays open, so the server can push messages at any time.` } },
      { label: 'Send WebSocket message', iam: 'POST', when: i => i.d.type === 'WebSocket', fields: [sel('client', 'From client', (_s, i) => (i?.d.clients ?? []).map((x: any) => [x.id, x.id])), area('message', 'Message', '{"action": "sendMessage", "text": "hello"}')], run: (c, i, v) => socket(c, i, v.client, v.message) },
      { label: 'Broadcast to all clients', iam: 'POST', when: i => !!i.d.clients?.length, fields: [t('text', 'Message', 'A new price is available')], run: (c, i, v) => { c.patch(i.id, { clients: i.d.clients.map((x: any) => ({ ...x, inbox: [...x.inbox, v.text].slice(-20) })) }); return 'The backend sent a POST to each @connections URL.' } },
      { label: 'Send request', iam: 'GET', when: i => i.d.type !== 'WebSocket', fields: [sel('stage', 'Stage', (_s, i) => Object.keys(i?.d.stages ?? {}).map((x): [string, string] => [x, x]), undefined, 'Test the working copy'), t('apiKey', 'x-api-key'), sel('method', 'Method', ['GET', 'POST', 'PUT', 'DELETE']), t('path', 'Path', '/orders'), area('body', 'Body', '{"price": 20, "quantity": 3}'), t('token', 'Authorization token'), t('ip', 'Client IP address', '198.51.100.7')], run: callApi },
      { label: 'Clear cache', iam: 'DELETE', when: i => !!i.d.cache, run: (c, i) => c.patch(i.id, { cached: {} }) },
    ],
  }] },
  { key: 'states', name: 'Step Functions', group: 'Application Integration', about: 'Visual workflows for functions', prefix: 'states', kinds: [{
    key: 'machine', one: 'State machine', many: 'State machines', about: 'A workflow runs steps in order or in parallel, with waits, choices, retries and error handling. In a Task, put the name of a function, queue, topic or job queue in Resource.',
    fields: [sel('type', 'Type', [['standard', 'Standard: up to one year, exactly once'], ['express', 'Express: up to five minutes, very high rate']]), area('definition', 'Definition (Amazon States Language)', MACHINE)], create: (_c, v) => { const x = json(v.definition, 'The definition'); need(x.States?.[x.StartAt], 'StartAt must name one of the States.'); return { d: v } }, facts: i => [['Type', i.d.type], ['States', Object.keys(JSON.parse(i.d.definition).States).length], ['Executions', i.d.runs?.length ?? 0]], tables: i => [['Executions', i.d.runs ?? []]],
    acts: [{ label: 'Start execution', fields: [area('input', 'Input (JSON)', '{"total": 150}')], run: (c, i, v) => execute(c, i, json(v.input, 'The input')) }, { label: 'Edit definition', iam: 'UpdateStateMachine', fields: [{ ...area('definition', 'Definition'), from: i => typeof i.d.definition === 'string' ? i.d.definition : JSON.stringify(i.d.definition ?? i.d.def, null, 2) }], run: (c, i, v) => { const x = json(v.definition, 'The definition'); need(x.States?.[x.StartAt], 'StartAt must name one of the States.'); c.patch(i.id, { definition: v.definition }) } }, { label: 'View definition', iam: 'DescribeStateMachine', run: (_c, i) => i.d.definition }],
    receive: (c, i, e) => { execute(c, i, e); return 'Execution ' + c.get(i.id).d.runs[0].Status },
  }] },
  { key: 'cognito', name: 'Cognito', group: 'Security', about: 'Sign-in for web and mobile users', prefix: 'cognito-idp', kinds: [
    { key: 'pool', one: 'User pool', many: 'User pools', about: 'A user pool is a directory for the users of your application. After sign-in, the user gets a token that API Gateway or a load balancer can check.', fields: [chk('mfa', 'Require multi-factor authentication'), multi('social', 'Also allow sign-in with', ['Google', 'Facebook', 'SAML', 'OpenID Connect'])],
      create: (_c, v) => ({ d: { mfa: !!v.mfa, social: v.social, users: [], tokens: [] } }), facts: i => [['Users', i.d.users.length], ['MFA', i.d.mfa ? 'Required' : 'Off'], ['Other providers', i.d.social]], tables: i => [['Users', i.d.users.map((u: any) => ({ User: u.name, Status: u.ok ? 'Confirmed' : 'Unconfirmed', 'Email code': u.ok ? '–' : u.code, Provider: u.from ?? 'Cognito' }))]],
      acts: [
        { label: 'Sign up', fields: [t('user', 'Email', 'amy@example.com'), t('password', 'Practice password', 'Practice-123')], run: (c, i, v) => { need(/@/.test(v.user), 'Enter an email address.'); need(v.password.length >= 8 && /\d/.test(v.password) && /[A-Z]/.test(v.password), 'InvalidPasswordException: use 8 characters, a number and an uppercase letter.'); need(!i.d.users.some((u: any) => u.name === v.user), 'UsernameExistsException.'); c.patch(i.id, { users: [...i.d.users, { name: v.user, check: hash(v.password), ok: false, code: String(100000 + (hash(v.user) % 900000)) }] }); return 'A confirmation code was emailed. You can read it in the user list.' } },
        { label: 'Confirm sign-up', fields: [t('user', 'Email', 'amy@example.com'), t('code', 'Code')], run: (c, i, v) => { const u = i.d.users.find((x: any) => x.name === v.user); need(u && u.code === v.code, 'CodeMismatchException: the code is wrong.'); c.patch(i.id, { users: i.d.users.map((x: any) => (x === u ? { ...x, ok: true } : x)) }) } },
        { label: 'Hosted sign-in with another provider', iam: 'InitiateAuth', when: i => !!i.d.social, fields: [sel('provider', 'Continue with', (_s, i) => many(i?.d.social).map((x): [string, string] => [x, x])), t('user', 'Practice email', 'ben@example.com')], run: (c, i, v) => { need(/@/.test(v.user), 'Enter an email address.'); const token = 'eyJ' + newId('t').slice(2) + hash(v.user).toString(36), old = i.d.users.find((u: any) => u.name === v.user); c.patch(i.id, { users: old ? i.d.users : [...i.d.users, { name: v.user, ok: true, from: v.provider }], tokens: [...i.d.tokens, { token, user: v.user, until: c.now + 3600000 }].slice(-20) }); return [`1. The app opens https://${i.name}.auth.ap-south-1.amazoncognito.com/login`, `2. The user picks ${v.provider} and signs in there. ${v.provider} never shows the password to your app.`, '3. The provider sends the user back to Cognito, and Cognito sends a code to your app.', `4. The app exchanges the code for tokens.${old ? '' : ' Cognito also created a user for this email.'}`, '', 'ID token, valid for 1 hour:', token, '', 'This is a simulation. No real provider is contacted.'].join('\n') } },
        { label: 'Sign in', iam: 'InitiateAuth', fields: [t('user', 'Email', 'amy@example.com'), t('password', 'Practice password', 'Practice-123')], run: (c, i, v) => { const u = i.d.users.find((x: any) => x.name === v.user); need(u && u.check === hash(v.password), 'NotAuthorizedException: wrong user name or password.'); need(u.ok, 'UserNotConfirmedException: confirm the sign-up first.'); const token = 'eyJ' + newId('t').slice(2) + hash(v.user).toString(36); c.patch(i.id, { tokens: [...i.d.tokens, { token, user: v.user, until: c.now + 3600000 }].slice(-20) }); return `ID token, valid for 1 hour:\n${token}\n\nPaste it into the token field of an API that uses this pool.` } },
      ] },
    { key: 'idpool', one: 'Identity pool', many: 'Identity pools', about: 'An identity pool exchanges a sign-in token for short-lived AWS credentials, so a mobile app can use S3 or DynamoDB directly. Its IAM role limits what each user can reach.', fields: [sel('pool', 'User pool', of('pool')), sel('role', 'Role for signed-in users', roles('cognito-identity.amazonaws.com')), chk('guest', 'Allow guests with no permissions')], create: (c, v) => { c.get(v.pool, 'Create a user pool first.'); need(v.role, 'Create an IAM role for cognito-identity.amazonaws.com first.'); return { d: v } }, facts: (i, s) => [['User pool', nameOf(s, i.d.pool)], ['Role', i.d.role], ['Guests', i.d.guest ? 'Allowed' : 'Not allowed']],
      acts: [{ label: 'Get credentials', iam: 'GetCredentialsForIdentity', fields: [t('token', 'ID token'), t('action', 'Then try this action', 's3:GetObject')], run: (c, i, v) => { const tk = c.find(i.d.pool)?.d.tokens.find((x: any) => x.token === v.token && x.until > c.now); need(tk || i.d.guest, 'NotAuthorizedException: the token is not valid.'); if (!tk) return 'Guest credentials were issued. They have no permissions here.'; const role = c.s.roles.find(r => r.name === i.d.role), r = evaluatePolicies(c.s, role?.policies ?? [], v.action); return `Temporary credentials for ${tk.user} through STS, valid for 1 hour.\nRole: ${i.d.role}\n${v.action}: ${r.allowed ? 'allowed' : 'denied'} (${r.reason})` } }] },
  ] },
]


