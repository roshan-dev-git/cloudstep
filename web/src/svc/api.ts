// The AWS API of the service kit. Both the CloudShell CLI and the SDK inside Lambda functions call it.
import { must, need, newId, type State } from '../model'
import { ACCOUNT } from '../sim/iam'
import { classOf, deleteObject, putObject, readObject, type StorageClass } from '../sim/s3'
import { typedOutput, untyped } from './code'
import { execute, invoke, partiql, putItem, removeItem, transact, writeItem } from './serverless'
import { KIT } from './index'
import { arn, clip, json, kindOf, metric, writeLog, type Act, type Ctx, type FieldSpec, type Item, type Kind, type Pair, type V } from './kit'
import { publish, putEvent, putRecord, receive, removeMessages, send, visible } from './messaging'
import { condition } from './sql'

type P = Record<string, any>
type Op = (c: Ctx, p: P) => any
const last = (x: any) => String(x ?? '').split(/[/:]/).pop()!
const find = (c: Ctx, kind: string, name: any, code = 'ResourceNotFoundException') => { const n = String(name ?? ''); return must(c.list(kind), i => i.name === n || i.id === n || n.endsWith(':' + i.name) || n.endsWith('/' + i.name), `${code}: ${kindOf(kind)?.one ?? 'Resource'} ${n || '(no name given)'} does not exist.`) }
const url = (i: Item) => `https://sqs.ap-south-1.amazonaws.com/${ACCOUNT}/${i.name}`
const queue = (c: Ctx, p: P) => find(c, 'queue', p.QueueUrl ?? p.QueueName, 'QueueDoesNotExist')
const listOf = (c: Ctx, kind: string) => c.list(kind).map(i => i.name)

/** Default form values, so a command needs to give only the important settings. */
function defaults(fields: FieldSpec[] = [], s: State, item?: Item): V {
  return Object.fromEntries(fields.map(f => { const o = f.options?.(s, item) ?? []; return [f.name, item && f.from ? f.from(item) : f.type === 'select' ? f.value ?? (f.none !== undefined ? '' : o[0]?.[0] ?? '') : f.type === 'multi' ? (f.value === '*' ? o.map(x => x[0]).join(',') : f.value ?? '') : f.value ?? ''] }))
}
export function make(c: Ctx, key: string, name: string, given: V = {}): Item {
  const kind = kindOf(key)!; need(name, 'Give the resource a name.'); need(!c.list(key).some(i => i.name === name), `ResourceInUseException: ${kind.one} ${name} already exists.`)
  need((kind.names ?? /^[\w./ @+-]{1,80}$/).test(name), 'ValidationException: use a simple name with letters, digits and hyphens.')
  const v = { ...defaults(kind.fields, c.s), ...given }, made = kind.create?.(c, v, name) ?? { d: v }
  return c.add(key, name, made.d, made)
}
const act = (c: Ctx, i: Item, label: string, v: V = {}) => { const a = kindOf(i.kind)!.acts!.find(x => x.label === label)!; need(!a.when || a.when(i, c.s), 'InvalidRequestException: this does not apply to the resource now.'); return a.run(c, c.get(i.id), { ...defaults(a.fields, c.s, i), ...v }) }
const drop = (c: Ctx, i: Item) => { kindOf(i.kind)!.remove?.(c, i); c.drop(i.id); return {} }
const table = (c: Ctx, p: P) => find(c, 'table', p.TableName)
const keyMatch = (t: Item, key: P) => (x: any) => String(x[t.d.pk]) === String(key?.[t.d.pk]) && (!t.d.sk || String(x[t.d.sk]) === String(key?.[t.d.sk]))
const body = (x: any) => (typeof x === 'string' ? x : JSON.stringify(x))
const pick = (rows: any[], p: P) => { const f = rows.filter(x => !p.FilterExpression || condition(p.FilterExpression, x, p.ExpressionAttributeValues, p.ExpressionAttributeNames)), Items = f.slice(0, Number(p.Limit) || 100); return { Items, Count: Items.length, ScannedCount: rows.length } }
const setting = (p: P, k: string) => p.Attributes?.[k] === undefined ? undefined : String(p.Attributes[k])
const given = (x: Record<string, any>): V => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]))
const parameter = (i: Item, secret = false) => ({ Name: i.name, Type: i.d.type, Value: i.d.type === 'SecureString' && !secret ? 'AQICAHh' + clip(btoa(i.d.versions.at(-1)), 24) : i.d.versions.at(-1), Version: i.d.versions.length })

export const API: Record<string, Record<string, Op>> = {
  s3: {
    PutObject: (c, p) => { c.core((s, now) => putObject(s, p.Bucket, p.Key, body(p.Body ?? ''), now, (p.StorageClass ?? 'STANDARD') as StorageClass)); return { ETag: '"' + newId('e').slice(2) + '"' } },
    GetObject: (c, p) => { const o = readObject(c.s, p.Bucket, p.Key, c.now); return { Body: { transformToString: () => o.body }, ContentLength: o.body.length, StorageClass: classOf(o) } },
    HeadObject: (c, p) => { const o = readObject(c.s, p.Bucket, p.Key, c.now); return { ContentLength: o.body.length, StorageClass: classOf(o) } },
    DeleteObject: (c, p) => { c.core((s, now) => deleteObject(s, p.Bucket, p.Key, now)); return {} },
    ListObjectsV2: (c, p) => { const b = must(c.s.buckets, x => x.name === p.Bucket, 'NoSuchBucket: ' + p.Bucket), Contents = b.objects.filter(o => !o.deleted && o.key.startsWith(p.Prefix ?? '')).map(o => ({ Key: o.key, Size: o.body.length })); return { Contents, KeyCount: Contents.length } },
    ListBuckets: c => ({ Buckets: c.s.buckets.map(b => ({ Name: b.name })) }),
  },
  dynamodb: {
    ListTables: c => ({ TableNames: listOf(c, 'table') }),
    CreateTable: (c, p) => { const key = (t: string) => (p.KeySchema ?? []).find((k: any) => k.KeyType === t)?.AttributeName; need(key('HASH'), 'ValidationException: --key-schema needs AttributeName=id,KeyType=HASH.'); const i = make(c, 'table', p.TableName, given({ pk: key('HASH'), sk: key('RANGE'), mode: p.BillingMode === 'PROVISIONED' ? 'provisioned' : 'on-demand' })); return { TableDescription: { TableName: i.name, TableStatus: 'CREATING', TableArn: arn('dynamodb', 'table/' + i.name) } } },
    DescribeTable: (c, p) => { const t = table(c, p); return { Table: { TableName: t.name, TableStatus: t.state === 'creating' ? 'CREATING' : 'ACTIVE', ItemCount: t.d.items.length, KeySchema: [{ AttributeName: t.d.pk, KeyType: 'HASH' }, ...(t.d.sk ? [{ AttributeName: t.d.sk, KeyType: 'RANGE' }] : [])], TableArn: arn('dynamodb', 'table/' + t.name) } } },
    DeleteTable: (c, p) => drop(c, table(c, p)),
    PutItem: (c, p) => { putItem(c, table(c, p), p.Item, p); return {} },
    GetItem: (c, p) => { const t = table(c, p), Item = t.d.items.find(keyMatch(t, p.Key)); return Item ? { Item } : {} },
    DeleteItem: (c, p) => { removeItem(c, table(c, p), p.Key, p); return {} },
    UpdateItem: (c, p) => ({ Attributes: writeItem(c, table(c, p), p.Key, p) }),
    Query: (c, p) => { need(p.KeyConditionExpression, 'ValidationException: a query needs KeyConditionExpression.'); const t = table(c, p), x = p.IndexName ? t.d.indexes.find((y: any) => y.name === p.IndexName) : t.d; need(x, 'ValidationException: the table does not have the index ' + p.IndexName); const rows = t.d.items.filter((y: any) => condition(p.KeyConditionExpression, y, p.ExpressionAttributeValues, p.ExpressionAttributeNames)); const names = Object.values(p.ExpressionAttributeNames ?? {}); need(p.KeyConditionExpression.includes(x.pk) || names.includes(x.pk), `ValidationException: Query condition missed key schema element: ${x.pk}`); const sorted = x.sk ? [...rows].sort((a, b) => (a[x.sk] > b[x.sk] ? 1 : -1) * (p.ScanIndexForward === false || p.ScanIndexForward === 'false' ? -1 : 1)) : rows; return pick(sorted, p) },
    Scan: (c, p) => pick(table(c, p).d.items, p),
    ExecuteStatement: (c, p) => ({ Items: partiql(c, p.Statement, p.Parameters ?? []) }),
    TransactWriteItems: (c, p) => { transact(c, p.TransactItems ?? []); return {} },
    BatchWriteItem: (c, p) => { for (const [name, list] of Object.entries<any>(p.RequestItems ?? {})) { need(list.length <= 25, 'ValidationException: at most 25 items per batch.'); for (const r of list) if (r.PutRequest) putItem(c, find(c, 'table', name), r.PutRequest.Item); else removeItem(c, find(c, 'table', name), r.DeleteRequest.Key) } return { UnprocessedItems: {} } },
  },
  sqs: {
    ListQueues: c => ({ QueueUrls: c.list('queue').map(url) }),
    CreateQueue: (c, p) => ({ QueueUrl: url(make(c, 'queue', p.QueueName, given({ type: String(p.QueueName).endsWith('.fifo') ? 'fifo' : 'standard', visibility: setting(p, 'VisibilityTimeout'), delay: setting(p, 'DelaySeconds'), wait: setting(p, 'ReceiveMessageWaitTimeSeconds'), contentDedup: setting(p, 'ContentBasedDeduplication') === 'true' ? 'on' : undefined }))) }),
    GetQueueUrl: (c, p) => ({ QueueUrl: url(queue(c, p)) }),
    GetQueueAttributes: (c, p) => { const q = queue(c, p); return { Attributes: { ApproximateNumberOfMessages: String(visible(q, c.now)), ApproximateNumberOfMessagesNotVisible: String(q.d.messages.length - visible(q, c.now)), VisibilityTimeout: String(q.d.visibility), QueueArn: arn('sqs', q.name) } } },
    SendMessage: (c, p) => { need(p.MessageBody !== undefined, 'MissingParameter: MessageBody'); const out = send(c, queue(c, p), body(p.MessageBody), p.MessageGroupId, p.MessageDeduplicationId, p.DelaySeconds === undefined ? undefined : Number(p.DelaySeconds)); return { MessageId: last(out.replace(/ /g, ':')) } },
    ReceiveMessage: (c, p) => { const got = receive(c, queue(c, p).id, Math.min(10, Number(p.MaxNumberOfMessages) || 1)); return got.length ? { Messages: got.map(m => ({ MessageId: m.id, ReceiptHandle: m.id, Body: m.body })) } : {} },
    DeleteMessage: (c, p) => { const q = queue(c, p); need(q.d.messages.some((m: any) => m.id === p.ReceiptHandle), 'ReceiptHandleIsInvalid: use the ReceiptHandle from receive-message.'); removeMessages(c, q.id, [p.ReceiptHandle]); return {} },
    PurgeQueue: (c, p) => { c.patch(queue(c, p).id, { messages: [] }); return {} }, DeleteQueue: (c, p) => drop(c, queue(c, p)),
  },
  sns: {
    ListTopics: c => ({ Topics: c.list('topic').map(i => ({ TopicArn: arn('sns', i.name) })) }),
    CreateTopic: (c, p) => ({ TopicArn: arn('sns', make(c, 'topic', p.Name, { type: String(p.Name).endsWith('.fifo') ? 'fifo' : 'standard' }).name) }),
    Subscribe: (c, p) => { const i = find(c, 'topic', p.TopicArn, 'NotFound'), kind = ({ sqs: 'queue', lambda: 'function', firehose: 'firehose' } as P)[p.Protocol], to = p.Endpoint ?? p.NotificationEndpoint; act(c, i, 'Create subscription', { protocol: p.Protocol, target: kind ? find(c, kind, to).id : '', address: kind ? '' : to, filter: '' }); return { SubscriptionArn: kind ? arn('sns', i.name + ':' + newId('sub').slice(4)) : 'pending confirmation' } },
    ListSubscriptionsByTopic: (c, p) => ({ Subscriptions: find(c, 'topic', p.TopicArn, 'NotFound').d.subs.map((x: any) => ({ Protocol: x.protocol, Endpoint: x.target ? c.find(x.target)?.name : x.address })) }),
    Publish: (c, p) => { publish(c, find(c, 'topic', p.TopicArn, 'NotFound'), p.Subject ?? '', body(p.Message ?? ''), Object.fromEntries(Object.entries<any>(p.MessageAttributes ?? {}).map(([k, v]) => [k, v?.StringValue ?? v]))); return { MessageId: newId('msg').slice(4) } },
    DeleteTopic: (c, p) => drop(c, find(c, 'topic', p.TopicArn, 'NotFound')),
  },
  lambda: {
    ListFunctions: c => ({ Functions: c.list('function').map(f => ({ FunctionName: f.name, Runtime: f.d.runtime, MemorySize: f.d.memory, Timeout: f.d.timeout })) }),
    GetFunction: (c, p) => { const f = find(c, 'function', p.FunctionName); return { Configuration: { FunctionName: f.name, FunctionArn: arn('lambda', 'function:' + f.name), Runtime: f.d.runtime, Role: f.d.role, MemorySize: f.d.memory, Timeout: f.d.timeout, State: 'Active', Environment: { Variables: f.d.env ?? {} } } } },
    CreateFunction: (c, p) => { const f = make(c, 'function', p.FunctionName, given({ runtime: p.Runtime, role: last(p.Role), code: 'own', source: p.ZipFile ?? p.Code?.ZipFile, memory: p.MemorySize, timeout: p.Timeout, env: Object.entries(p.Environment?.Variables ?? {}).map(([k, v]) => `${k}=${v}`).join('\n') })); return { FunctionName: f.name, FunctionArn: arn('lambda', 'function:' + f.name), State: 'Active' } },
    UpdateFunctionCode: (c, p) => { const f = find(c, 'function', p.FunctionName); need(p.ZipFile, 'Give --zip-file fileb://index.mjs.'); c.patch(f.id, { code: 'own', source: p.ZipFile }); return { FunctionName: f.name, LastUpdateStatus: 'Successful' } },
    Invoke: (c, p) => { const f = find(c, 'function', p.FunctionName), raw = p.Payload, event = raw === undefined || raw === '' ? {} : typeof raw === 'string' ? json(raw, 'The payload') : raw; if (p.InvocationType === 'Event') { c.deliver(f.id, event); return { StatusCode: 202 } } need(c.depth < 6, 'RecursiveInvocationException: Lambda stopped a loop.'); c.depth++; try { return { StatusCode: 200, Payload: invoke(c, f, event, 'Invoke API') } } catch (e) { return { StatusCode: 200, FunctionError: 'Unhandled', Payload: JSON.stringify({ errorMessage: (e as Error).message }) } } finally { c.depth-- } },
    DeleteFunction: (c, p) => drop(c, find(c, 'function', p.FunctionName)),
  },
  kinesis: {
    ListStreams: c => ({ StreamNames: listOf(c, 'stream') }), CreateStream: (c, p) => { make(c, 'stream', p.StreamName, given({ mode: 'provisioned', shards: p.ShardCount })); return {} },
    DescribeStream: (c, p) => { const i = find(c, 'stream', p.StreamName); return { StreamDescription: { StreamName: i.name, StreamStatus: i.state.toUpperCase(), Shards: i.d.shards.map((x: any) => ({ ShardId: x.id })) } } },
    PutRecord: (c, p) => { need(p.PartitionKey, 'ValidationException: PartitionKey is required.'); const i = find(c, 'stream', p.StreamName); return { ShardId: putRecord(c, i.id, p.PartitionKey, body(p.Data ?? '')), SequenceNumber: String(c.get(i.id).d.seq) } },
    PutRecords: (c, p) => { const i = find(c, 'stream', p.StreamName); return { FailedRecordCount: 0, Records: (p.Records ?? []).slice(0, 500).map((r: any) => ({ ShardId: putRecord(c, i.id, r.PartitionKey, body(r.Data)) })) } },
    GetShardIterator: (c, p) => { const i = find(c, 'stream', p.StreamName); need(i.d.shards.some((x: any) => x.id === p.ShardId), 'ResourceNotFoundException: the shard does not exist.'); return { ShardIterator: `${i.name}/${p.ShardId}/${p.ShardIteratorType === 'LATEST' ? i.d.seq ?? 0 : 0}` } },
    GetRecords: (c, p) => { const [name, shard, from] = String(p.ShardIterator).split('/'), i = find(c, 'stream', name), r = i.d.records.filter((x: any) => x.shard === shard && x.seq > Number(from)); return { Records: r.map((x: any) => ({ SequenceNumber: String(x.seq), PartitionKey: x.key, Data: btoa(unescape(encodeURIComponent(x.data))) })), NextShardIterator: `${name}/${shard}/${r.at(-1)?.seq ?? from}` } },
    DeleteStream: (c, p) => drop(c, find(c, 'stream', p.StreamName)),
  },
  firehose: { PutRecord: (c, p) => { c.deliver(find(c, 'firehose', p.DeliveryStreamName).id, p.Record?.Data ?? ''); return { RecordId: newId('r').slice(2) } }, ListDeliveryStreams: c => ({ DeliveryStreamNames: listOf(c, 'firehose') }) },
  events: {
    ListRules: c => ({ Rules: c.list('rule').map(r => ({ Name: r.name, State: r.d.on ? 'ENABLED' : 'DISABLED', ScheduleExpression: r.d.rate || undefined, EventPattern: r.d.pattern || undefined })) }), ListEventBuses: c => ({ EventBuses: ['default', ...listOf(c, 'event-bus')].map(Name => ({ Name })) }),
    PutEvents: (c, p) => { need(Array.isArray(p.Entries), 'Give --entries as a JSON list.'); return { FailedEntryCount: 0, Entries: p.Entries.map((e: any) => { putEvent(c, { source: e.Source, 'detail-type': e.DetailType, detail: typeof e.Detail === 'string' ? json(e.Detail, 'Detail') : e.Detail }, e.EventBusName && e.EventBusName !== 'default' ? find(c, 'event-bus', e.EventBusName).id : ''); return { EventId: newId('evt').slice(4) } }) } },
  },
  stepfunctions: {
    ListStateMachines: c => ({ stateMachines: c.list('machine').map(m => ({ name: m.name, stateMachineArn: arn('states', 'stateMachine:' + m.name) })) }),
    CreateStateMachine: (c, p) => ({ stateMachineArn: arn('states', 'stateMachine:' + make(c, 'machine', p.Name ?? p.name, { definition: body(p.Definition ?? p.definition), type: 'standard' }).name) }),
    StartExecution: (c, p) => { const m = find(c, 'machine', p.StateMachineArn ?? p.stateMachineArn), input = p.Input ?? p.input ?? '{}'; execute(c, m, typeof input === 'string' ? json(input, 'The input') : input); return { executionArn: arn('states', `execution:${m.name}:${c.now}`), status: c.get(m.id).d.runs[0].Status } },
  },
  ses: { SendEmail: (c, p) => { const from = String(p.Source ?? p.FromEmailAddress ?? ''), i = c.list('identity').find(x => from === x.name || from.endsWith('@' + x.name)); need(i, `MessageRejected: Email address is not verified: ${from}`); return { MessageId: clip(c.deliver(i!.id, { subject: p.Message?.Subject?.Data ?? '', to: p.Destination?.ToAddresses?.join(', '), body: p.Message?.Body?.Text?.Data ?? '' }), 80) } }, ListIdentities: c => ({ Identities: listOf(c, 'identity') }) },
  ssm: {
    PutParameter: (c, p) => { need(p.Name && p.Value !== undefined, 'Give --name and --value.'); const old = c.list('parameter').find(i => i.name === p.Name); if (old) { need(p.Overwrite, 'ParameterAlreadyExists: add --overwrite to make a new version.'); c.patch(old.id, { versions: [...old.d.versions, String(p.Value)] }); return { Version: old.d.versions.length + 1 } } make(c, 'parameter', p.Name, given({ value: p.Value, type: p.Type ?? 'String', tier: p.Tier })); return { Version: 1, Tier: p.Tier ?? 'Standard' } },
    GetParameter: (c, p) => ({ Parameter: parameter(find(c, 'parameter', p.Name, 'ParameterNotFound'), !!p.WithDecryption) }),
    GetParameters: (c, p) => ({ Parameters: [p.Names].flat().map(x => parameter(find(c, 'parameter', x, 'ParameterNotFound'), !!p.WithDecryption)) }),
    GetParametersByPath: (c, p) => ({ Parameters: c.list('parameter').filter(i => { const base = String(p.Path).replace(/\/?$/, '/'); return i.name.startsWith(base) && (p.Recursive || !i.name.slice(base.length).includes('/')) }).map(i => parameter(i, !!p.WithDecryption)) }),
    DescribeParameters: c => ({ Parameters: c.list('parameter').map(i => ({ Name: i.name, Type: i.d.type, Tier: i.d.tier })) }), DeleteParameter: (c, p) => drop(c, find(c, 'parameter', p.Name, 'ParameterNotFound')),
  },
  secretsmanager: {
    ListSecrets: c => ({ SecretList: c.list('secret').map(i => ({ Name: i.name, RotationEnabled: !!i.d.rotate })) }),
    CreateSecret: (c, p) => { const x = typeof p.SecretString === 'object' ? p.SecretString : (() => { try { return JSON.parse(p.SecretString) } catch { return { password: p.SecretString } } })(); make(c, 'secret', p.Name, given({ user: x.username ?? 'admin', password: x.password, rotate: 0 })); return { Name: p.Name, ARN: arn('secretsmanager', 'secret:' + p.Name) } },
    GetSecretValue: (c, p) => { const i = find(c, 'secret', p.SecretId); return { Name: i.name, SecretString: JSON.stringify({ username: i.d.user, password: i.d.value }) } },
    RotateSecret: (c, p) => { act(c, find(c, 'secret', p.SecretId), 'Rotate now'); return {} }, DeleteSecret: (c, p) => drop(c, find(c, 'secret', p.SecretId)),
  },
  kms: {
    ListKeys: c => ({ Keys: c.list('key').map(k => ({ KeyId: k.id, Alias: k.name })) }), CreateKey: (c, p) => ({ KeyMetadata: { KeyId: make(c, 'key', p.Description ? String(p.Description).replace(/[^\w-]/g, '-') : 'key-' + (c.list('key').length + 1)).id, KeyState: 'Enabled' } }),
    Encrypt: (c, p) => ({ CiphertextBlob: act(c, find(c, 'key', last(p.KeyId), 'NotFoundException'), 'Encrypt', { text: body(p.Plaintext ?? '') }) }),
    Decrypt: (c, p) => { const id = String(p.CiphertextBlob).split('.')[0]; return { KeyId: id, Plaintext: act(c, find(c, 'key', id, 'InvalidCiphertextException'), 'Decrypt', { blob: p.CiphertextBlob }) } },
    ScheduleKeyDeletion: (c, p) => { const k = find(c, 'key', last(p.KeyId), 'NotFoundException'); need(!k.d.deleteAt, 'KMSInvalidStateException: the key is already pending deletion.'); act(c, k, 'Schedule or cancel deletion'); return { KeyId: k.id, KeyState: 'PendingDeletion' } },
  },
  logs: {
    DescribeLogGroups: c => ({ logGroups: c.list('log-group').map(g => ({ logGroupName: g.name, retentionInDays: g.d.retention || undefined })) }), CreateLogGroup: (c, p) => { make(c, 'log-group', p.LogGroupName); return {} },
    FilterLogEvents: (c, p) => ({ events: find(c, 'log-group', p.LogGroupName).d.lines.filter((l: any) => !p.FilterPattern || l.text.includes(p.FilterPattern)).slice(-(Number(p.Limit) || 50)).map((l: any) => ({ timestamp: l.t, message: l.text })) }),
    PutLogEvents: (c, p) => { for (const e of [p.LogEvents].flat()) writeLog(c, p.LogGroupName, e.message); return {} }, PutRetentionPolicy: (c, p) => { c.patch(find(c, 'log-group', p.LogGroupName).id, { retention: Number(p.RetentionInDays) }); return {} }, DeleteLogGroup: (c, p) => drop(c, find(c, 'log-group', p.LogGroupName)),
  },
  cloudwatch: {
    DescribeAlarms: c => ({ MetricAlarms: c.list('alarm').map(a => ({ AlarmName: a.name, StateValue: a.d.value, Threshold: a.d.limit })) }), ListMetrics: c => ({ Metrics: c.list('metric').map(m => ({ Namespace: m.name.split('/')[0], MetricName: m.name.split('/').slice(1).join('/') })) }),
    PutMetricData: (c, p) => { for (const m of p.MetricData ?? [{ MetricName: p.MetricName, Value: p.Value }]) { need(p.Namespace && m.MetricName && !isNaN(Number(m.Value)), 'InvalidParameterValue: give Namespace, MetricName and Value.'); metric(c, p.Namespace, m.MetricName, Number(m.Value)) } return {} },
    GetMetricStatistics: (c, p) => { const v = find(c, 'metric', `${p.Namespace}/${p.MetricName}`).d.points.map((x: any) => x.v); return { Datapoints: [{ SampleCount: v.length, Average: v.reduce((a: number, b: number) => a + b, 0) / (v.length || 1), Maximum: Math.max(...v), Minimum: Math.min(...v) }] } },
    SetAlarmState: (c, p) => { act(c, find(c, 'alarm', p.AlarmName), 'Set state to ALARM for a test'); return {} }, DeleteAlarms: (c, p) => { for (const x of [p.AlarmNames].flat()) drop(c, find(c, 'alarm', x)); return {} },
  },
  cloudformation: {
    ListStacks: c => ({ StackSummaries: c.list('stack').map(i => ({ StackName: i.name, StackStatus: 'CREATE_COMPLETE' })) }),
    CreateStack: (c, p) => ({ StackId: arn('cloudformation', 'stack/' + make(c, 'stack', p.StackName, given({ template: body(p.TemplateBody), role: p.RoleARN?.split('/').pop(), params: (p.Parameters ?? []).map((x: P) => `${x.ParameterKey}=${x.ParameterValue}`).join('\n') })).name) }),
    DescribeStacks: (c, p) => ({ Stacks: c.list('stack').filter(i => !p.StackName || i.name === p.StackName).map(i => ({ StackName: i.name, StackStatus: 'CREATE_COMPLETE', Outputs: i.d.outputs })) }), DeleteStack: (c, p) => drop(c, find(c, 'stack', p.StackName, 'ValidationError')),
    DescribeStackResources: (c, p) => ({ StackResources: (find(c, 'stack', p.StackName, 'ValidationError').d.made ?? []).map((m: any) => ({ LogicalResourceId: m.logical, ResourceType: m.type, PhysicalResourceId: m.name })) }),
  },
  apigatewaymanagementapi: { PostToConnection: (c, p) => { const api = c.list('api').find(a => a.d.clients?.some((x: any) => x.id === p.ConnectionId)); need(api, 'GoneException: the connection does not exist any more.'); c.patch(api!.id, { clients: api!.d.clients.map((x: any) => (x.id === p.ConnectionId ? { ...x, inbox: [...x.inbox, body(p.Data)].slice(-20) } : x)) }); return {} } },
}
/** Other names of a list command → kind. Everything else has the name of its page in the console. */
const LISTS: Record<string, string> = { 'ecs list-clusters': 'ecs-cluster', 'ecs list-services': 'ecs-service', 'ecs list-task-definitions': 'task-def', 'ecr describe-repositories': 'repository', 'eks list-clusters': 'eks-cluster', 'cloudfront list-distributions': 'distribution', 'apigateway get-rest-apis': 'api', 'elasticache describe-cache-clusters': 'cache', 'glue get-tables': 'glue-table', 'cognito-idp list-user-pools': 'pool', 'acm list-certificates': 'certificate', 'backup list-backup-vaults': 'vault', 'backup list-backup-plans': 'backup-plan', 'organizations list-accounts': 'org-account', 'cloudtrail describe-trails': 'trail', 'wafv2 list-web-acls': 'web-acl', 'redshift describe-clusters': 'warehouse', 'sagemaker list-endpoints': 'model', 'guardduty list-detectors': 'detector' }
/** CLI name of a service → permission prefix, when they differ. */
const PREFIX: Record<string, string> = { stepfunctions: 'states', elbv2: 'elasticloadbalancing', route53: 'route53resolver', logs: 'logs', opensearch: 'es', emr: 'elasticmapreduce' }
export const prefixOf = (svc: string) => PREFIX[svc] ?? svc
const kebab = (x: string) => x.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/[^A-Za-z0-9]+/g, '-').toLowerCase().replace(/^-|-$/g, '')
const pascal = (x: string) => x.split('-').map(w => w && w[0].toUpperCase() + w.slice(1)).join('')
const permission = (a: Act) => a.iam ?? a.label.split(' ').map(w => w[0].toUpperCase() + w.slice(1)).join('').replace(/[^A-Za-z0-9]/g, '')
const kindsOf = (svc: string): Kind[] => KIT.filter(x => x.prefix === prefixOf(svc) || x.key === svc).flatMap(x => x.kinds)
/** Services that the CLI reaches through this file. */
export const cliServices = () => [...new Set([...Object.keys(API).filter(x => !['s3', 'apigatewaymanagementapi'].includes(x)), ...KIT.map(x => Object.keys(PREFIX).find(k => PREFIX[k] === x.prefix) ?? x.prefix)])].filter(x => !['s3', 'ec2', 'iam', 'sts', 'rds', 'elasticloadbalancing', 'route53resolver', 'support', 'ce', 'drs'].includes(x)).sort()
export function cliOperations(svc: string): string[] {
  return [...new Set([...Object.keys(API[svc] ?? {}).map(kebab), ...Object.keys(LISTS).filter(k => k.startsWith(svc + ' ')).map(k => k.split(' ')[1]), ...kindsOf(svc).flatMap(k => [`create-${kebab(k.one)}`, `list-${kebab(k.many)}`, `describe-${kebab(k.one)}`, `delete-${kebab(k.one)}`, ...(k.acts ?? []).map(a => kebab(a.label))])])].sort()
}
/** Turns AttributeName=id,KeyType=HASH into an object, and JSON text into its value. */
export function shorthand(x: string): any {
  if (/^\s*[[{]/.test(x)) return json(x, 'The value')
  if (/^\w+=[^,]*(,\w+=[^,]*)*$/.test(x)) return Object.fromEntries(x.split(',').map(p => { const k = p.indexOf('='); return [p.slice(0, k), p.slice(k + 1)] }))
  return x
}
const RAW = ['MessageBody', 'Message', 'Payload', 'Data', 'SecretString', 'TemplateBody', 'Definition', 'Input', 'Value', 'Plaintext', 'CiphertextBlob', 'ZipFile', 'KeyConditionExpression', 'FilterExpression', 'ConditionExpression', 'UpdateExpression', 'Statement', 'Subject']
const LISTED = ['KeySchema', 'AttributeDefinitions', 'Entries', 'TransactItems', 'Parameters', 'Names', 'AlarmNames', 'LogEvents', 'MetricData', 'Records']
/** Runs one command, such as aws sqs send-message. Returns the output and the permission it needs through `allow`. */
export function cli(c: Ctx, svc: string, op: string, flags: Map<string, string[]>, allow: (action: string) => void): any {
  const own = API[svc], name = Object.keys(own ?? {}).find(k => kebab(k) === op)
  const kinds = kindsOf(svc), listed = LISTS[`${svc} ${op}`]
  if (name) {
    allow(`${prefixOf(svc)}:${name}`)
    const p: P = {}
    for (const [k, v] of flags) { const key = pascal(k); p[key] = !v.length ? true : RAW.includes(key) ? v.join(' ') : LISTED.includes(key) || v.length > 1 ? (v.length === 1 && /^\s*\[/.test(v[0]) ? json(v[0], '--' + k) : v.map(shorthand)) : /^(Name|Path|LogGroupName)$/.test(key) ? v[0] : shorthand(v[0]) }
    if (svc !== 'dynamodb') return own[name](c, p)
    const values = (x: any) => (x ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, untyped(v)])) : x)
    for (const k of ['Item', 'Key', 'ExpressionAttributeValues']) if (p[k]) p[k] = values(p[k])
    if (p.TransactItems) p.TransactItems = p.TransactItems.map((t: any) => Object.fromEntries(Object.entries<any>(t).map(([k, x]) => [k, { ...x, Item: values(x.Item), Key: values(x.Key), ExpressionAttributeValues: values(x.ExpressionAttributeValues) }])))
    if (p.Parameters) p.Parameters = p.Parameters.map(untyped)
    return typedOutput(own[name](c, p))
  }
  const view = (i: Item) => ({ Name: i.name, Id: i.id, State: i.state, ...Object.fromEntries((kindOf(i.kind)!.facts?.(i, c.s, c.now) ?? []).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k.replace(/\s+/g, ''), v])) })
  const list = kinds.find(k => `list-${kebab(k.many)}` === op) ?? (listed ? kindOf(listed) : undefined)
  if (list) { allow(`${prefixOf(svc)}:List${pascal(kebab(list.many))}`); return { [pascal(kebab(list.many))]: c.list(list.key).map(view) } }
  const given = flags.get('name')?.[0] ?? ''
  /** Form values from flags. A choice accepts its value, its label or the name of the resource. */
  const read = (fields: FieldSpec[] = [], item?: Item): V => {
    const v = defaults(fields, c.s, item)
    for (const [k, x] of flags) { if (k === 'name') continue; const f = fields.find(y => kebab(y.name) === k); need(f, `Unknown option --${k}. This command takes: ${['name', ...fields.map(y => kebab(y.name))].map(y => '--' + y).join(' ')}`); const o = f!.options?.(c.s, item), one = (y: string) => { if (!o) return y; const hit = o.find(([a, l]: Pair) => a === y || l === y) ?? o.find(([a, l]: Pair) => l.startsWith(y) || c.find(a)?.name === y); need(hit, `Invalid value for --${k}. Choose: ${o.map(([a]) => c.find(a)?.name ?? a).join(', ') || 'none available'}`); return hit![0] }; v[f!.name] = f!.type === 'check' ? (x[0] === 'false' ? '' : 'on') : f!.type === 'multi' ? x.flatMap(y => y.split(',')).map(one).join(',') : one(x.join(' ')) }
    return v
  }
  for (const k of kinds) {
    if (op === `create-${kebab(k.one)}`) { allow(`${prefixOf(svc)}:Create${k.one.replace(/[^A-Za-z0-9]/g, '')}`); need(given, `Missing --name. This command takes: ${['name', ...(k.fields ?? []).map(y => kebab(y.name))].map(y => '--' + y).join(' ')}`); return view(make(c, k.key, given, read(k.fields))) }
    const mine = () => (given ? find(c, k.key, given) : must(c.list(k.key), x => x === c.list(k.key).at(-1), `There is no ${k.one.toLowerCase()} yet.`))
    if (op === `describe-${kebab(k.one)}`) { allow(`${prefixOf(svc)}:Describe${k.one.replace(/[^A-Za-z0-9]/g, '')}`); return view(mine()) }
    if (op === `delete-${kebab(k.one)}`) { allow(`${prefixOf(svc)}:Delete${k.one.replace(/[^A-Za-z0-9]/g, '')}`); need(given, 'Missing --name.'); return drop(c, mine()) }
    const a = k.acts?.find(x => kebab(x.label) === op)
    if (a) { allow(`${prefixOf(svc)}:${permission(a)}`); const i = mine(); need(!a.when || a.when(i, c.s), 'This command does not apply to the resource now.'); return a.run(c, i, read(a.fields, i)) ?? {} }
  }
  throw new Error(`Unsupported operation. Try aws ${svc} help`)
}
/** SDK calls from inside a Lambda function. The execution role must allow each one. */
export function sdk(c: Ctx, service: string, op: string, input: P, allow: (action: string, resource?: string) => void): any {
  const run = API[service]?.[op]; need(run, `${op} is not available in the simulator for ${service}. It has ${Object.keys(API[service] ?? {}).join(', ')}.`)
  const action = service === 's3' && op === 'ListObjectsV2' ? 's3:ListBucket' : service === 's3' && op === 'HeadObject' ? 's3:GetObject' : service === 'lambda' && op === 'Invoke' ? 'lambda:InvokeFunction' : service === 'apigatewaymanagementapi' ? 'execute-api:ManageConnections' : `${prefixOf(service)}:${op}`
  allow(action, service === 's3' && input.Bucket ? `arn:aws:s3:::${input.Bucket}${input.Key ? '/' + input.Key : ''}` : undefined)
  return run(c, input)
}
