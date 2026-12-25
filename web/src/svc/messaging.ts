import { need, newId, type State } from '../model'
import { putObject } from '../sim/s3'
import { arn, area, buckets, bytes, chance, chk, clip, instances, int, json, matchPattern, metric, n, nameOf, of, sel, t, time, type Ctx, type Item, type Service } from './kit'

const DAY = 86400
const body = (e: any) => (typeof e === 'string' ? e : JSON.stringify(e))
/** Queue length without messages in flight. */
export const visible = (q: Item, now: number) => q.d.messages.filter((m: any) => m.at <= now).length

export function send(c: Ctx, q: Item, text: string, group = '', dedup = '', delay?: number): string {
  need(bytes(text) <= 1048576, 'A message can be at most 1 MiB. For larger data, store it in S3 and send a link.')
  if (q.d.fifo) {
    need(group, 'MissingParameter: a FIFO queue needs a message group ID.')
    const key = dedup || (q.d.contentDedup ? text : '')
    need(key, 'InvalidParameterValue: send a deduplication ID, or turn on content-based deduplication.')
    if ((q.d.seen ?? []).some((x: any) => x.key === key && c.now - x.t < 300000)) return 'Accepted but not added: the same deduplication ID was sent in the last 5 minutes.'
    c.patch(q.id, { seen: [...(q.d.seen ?? []).filter((x: any) => c.now - x.t < 300000), { key, t: c.now }] })
  }
  const m = { id: newId('msg'), body: text, group, sent: c.now, at: c.now + (delay ?? q.d.delay) * 1000, receives: 0 }
  c.patch(q.id, { messages: [...c.get(q.id).d.messages, m].slice(-500), sent: (c.get(q.id).d.sent ?? 0) + 1 })
  return 'Message sent. ID ' + m.id
}
/** Takes messages and hides them for the visibility timeout. Messages read too often go to the dead-letter queue. */
export function receive(c: Ctx, id: string, max: number): any[] {
  const taken: any[] = []
  for (const m of c.get(id).d.messages) {
    const q = c.get(id)
    if (taken.length >= max || m.at > c.now) continue
    // Order inside a FIFO group: a later message waits while an earlier one is in flight.
    if (q.d.fifo && q.d.messages.some((x: any) => x.group === m.group && x.at > c.now && !taken.some(y => y.id === x.id) && q.d.messages.indexOf(x) < q.d.messages.findIndex((y: any) => y.id === m.id))) continue
    if (q.d.dlq && m.receives >= q.d.maxReceives) {
      c.patch(id, { messages: q.d.messages.filter((x: any) => x.id !== m.id) })
      const dead = c.find(q.d.dlq)
      if (dead) { c.patch(dead.id, { messages: [...dead.d.messages, { ...m, at: c.now, receives: 0, from: id }] }); c.note(id, `Message ${m.id} moved to the dead-letter queue after ${m.receives} receives`) }
      continue
    }
    const next = { ...m, receives: m.receives + 1, at: c.now + q.d.visibility * 1000 }
    c.patch(id, { messages: q.d.messages.map((x: any) => (x.id === m.id ? next : x)) }); taken.push(next)
  }
  return taken
}
export const removeMessages = (c: Ctx, id: string, ids: string[]) => c.patch(id, { messages: c.get(id).d.messages.filter((m: any) => !ids.includes(m.id)) })
const messages = (_s: State, i?: Item): [string, string][] => (i?.d.messages ?? []).map((m: any) => [m.id, `${m.id.slice(0, 12)} · ${clip(m.body, 40)}`])

const shardOf = (key: string, shards: any[]) => { const h = chance(key + 'k'); return shards.find(s => h >= s.from && h < s.to) ?? shards[0] }
export function putRecord(c: Ctx, id: string, key: string, data: string) {
  const i = c.get(id), shard = shardOf(key, i.d.shards), seq = (i.d.seq ?? 0) + 1
  c.patch(id, { seq, records: [...i.d.records, { seq, shard: shard.id, key, data, t: c.now }].slice(-300) })
  return shard.id
}
/** Hands an event to a rule's bus and returns the names of the rules that matched. */
export function putEvent(c: Ctx, event: any, bus = ''): string[] {
  const full = { version: '0', id: newId('evt').slice(4), account: '123456789012', region: 'ap-south-1', time: new Date(c.now).toISOString(), ...event }, hit: string[] = []
  for (const r of c.list('rule')) if (r.d.on && r.d.pattern && (r.d.bus || '') === bus && matchPattern(JSON.parse(r.d.pattern), full)) { hit.push(r.name); fire(c, r, full) }
  for (const a of c.list('event-archive')) if ((a.d.bus || '') === bus) c.patch(a.id, { events: [...a.d.events, full].slice(-100) })
  for (const x of c.list('schema')) if (x.d.source === full.source) c.patch(x.id, { seen: x.d.seen + 1 })
  return hit
}
function fire(c: Ctx, r: Item, event: any) {
  const out = c.deliver(r.d.target, r.d.input ? json(r.d.input, 'Constant input') : event)
  c.patch(r.id, { runs: (r.d.runs ?? 0) + 1, last: c.now }); c.note(r.id, `Sent to ${nameOf(c.s, r.d.target)}: ${clip(out)}`)
}
const RATE: Record<string, number> = { minute: 60, hour: 3600, day: DAY }
const TARGETS = of('function', 'queue', 'topic', 'stream', 'firehose', 'machine', 'ecs-service', 'job-queue', 'run-document', 'api-destination')

export const messaging: Service[] = [
  { key: 'sqs', name: 'SQS', group: 'Application Integration', about: 'Managed message queues', prefix: 'sqs', kinds: [{
    key: 'queue', one: 'Queue', many: 'Queues', about: 'Producers send messages and consumers pull them. A consumer must delete each message after it finishes, or the message comes back.',
    fields: [sel('type', 'Type', [['standard', 'Standard: at least once, best-effort order, no throughput limit'], ['fifo', 'FIFO: exactly once, in order, name ends in .fifo']]), n('visibility', 'Visibility timeout (seconds)', 30, 'How long a received message stays hidden. 0 seconds to 12 hours.'), n('wait', 'Receive wait time (seconds)', 0, '1 to 20 turns on long polling, which means fewer empty calls.'), n('delay', 'Delivery delay (seconds)', 0), n('retention', 'Retention (days)', 4, '1 to 14 days.'),
      sel('dlq', 'Dead-letter queue', of('queue'), undefined, 'None'), n('maxReceives', 'Maximum receives before the dead-letter queue', 3), chk('contentDedup', 'Content-based deduplication (FIFO)'), sel('policy', 'Access policy', [['owner', 'Only this account'], ['services', 'Also allow SNS topics and S3 events to send']])],
    create: (c, v, name) => {
      const fifo = v.type === 'fifo'
      need(fifo === name.endsWith('.fifo'), fifo ? 'The name of a FIFO queue must end with .fifo.' : 'Only a FIFO queue name can end with .fifo.')
      need(!v.dlq || !!c.get(v.dlq).d.fifo === fifo, 'The dead-letter queue must have the same type, standard or FIFO.')
      return { d: { fifo, visibility: int(v.visibility, 0, 43200, 'Visibility timeout'), wait: int(v.wait, 0, 20, 'Wait time'), delay: int(v.delay, 0, 900, 'Delay'), retention: int(v.retention, 1, 14, 'Retention'), dlq: v.dlq, maxReceives: int(v.maxReceives, 1, 1000, 'Maximum receives'), contentDedup: !!v.contentDedup, policy: v.policy, messages: [] } }
    },
    facts: (i, s, now) => [['Available', visible(i, now)], ['In flight or delayed', i.d.messages.length - visible(i, now)], ['Type', i.d.fifo ? 'FIFO' : 'Standard'], ['Visibility timeout', i.d.visibility + ' s'], ['Polling', i.d.wait ? `Long, ${i.d.wait} s` : 'Short'], ['Retention', i.d.retention + ' days'], ['Dead-letter queue', i.d.dlq && `${nameOf(s, i.d.dlq)} after ${i.d.maxReceives} receives`], ['Access policy', i.d.policy === 'services' ? 'Account, SNS and S3' : 'Account only'], ['Encryption', 'SSE-SQS'], ['URL', `https://sqs.ap-south-1.amazonaws.com/123456789012/${i.name}`]],
    tables: (i, _s, now) => [['Messages', i.d.messages.slice(0, 20).map((m: any) => ({ ID: m.id.slice(0, 12), Body: clip(m.body, 90), Group: m.group || '–', Receives: m.receives, State: m.at <= now ? 'available' : `hidden for ${Math.ceil((m.at - now) / 1000)} s` })), 'The queue is empty.']],
    acts: [
      { label: 'Send message', fields: [area('body', 'Message body', '{"order": 1, "total": 40}'), n('count', 'How many copies', 1), t('group', 'Message group ID', '', 'FIFO only.'), t('dedup', 'Deduplication ID', '', 'FIFO only.')], run: (c, i, v) => { const count = int(v.count, 1, 100, 'Copies'); let out = ''; for (let x = 0; x < count; x++) out = send(c, c.get(i.id), count > 1 ? v.body + ' #' + (x + 1) : v.body, v.group, v.dedup && count > 1 ? v.dedup + x : v.dedup); return out } },
      { label: 'Receive messages', fields: [n('max', 'Maximum messages', 10, '1 to 10 per call.')], run: (c, i, v) => { const got = receive(c, i.id, int(v.max, 1, 10, 'Maximum')); return got.length ? got.map(m => ({ ID: m.id, Body: clip(m.body), 'Receive count': m.receives })) : i.d.wait ? `No message arrived during the ${i.d.wait}-second long poll. One call instead of many.` : 'Empty response. Short polling returns at once, and you still pay for the call.' } },
      { label: 'Delete message', fields: [sel('id', 'Message', messages)], run: (c, i, v) => { need(v.id, 'Choose a message.'); removeMessages(c, i.id, [v.id]) } },
      { label: 'Change message visibility', fields: [sel('id', 'Message', messages), n('seconds', 'New timeout (seconds)', 60)], run: (c, i, v) => { need(v.id, 'Choose a message.'); const sec = int(v.seconds, 0, 43200, 'Timeout'); c.patch(i.id, { messages: i.d.messages.map((m: any) => (m.id === v.id ? { ...m, at: c.now + sec * 1000 } : m)) }) } },
      { label: 'Start redrive', when: i => i.d.messages.some((m: any) => m.from), run: (c, i) => { const back = i.d.messages.filter((m: any) => m.from && c.find(m.from)); for (const m of back) c.patch(m.from, { messages: [...c.get(m.from).d.messages, { ...m, from: undefined }] }); removeMessages(c, i.id, back.map((m: any) => m.id)); return `${back.length} messages went back to their source queue.` } },
      { label: 'Purge', danger: 'Delete every message in this queue?', run: (c, i) => c.patch(i.id, { messages: [] }) },
    ],
    receive: (c, i, e) => { if (e?.via && i.d.policy !== 'services') throw new Error(`the access policy of ${i.name} does not allow ${e.via} to send`); const { via: _v, ...rest } = typeof e === 'object' ? e : { body: e }; return send(c, i, body(rest), 'events', newId('d')) },
    tick: (c, i) => { const keep = i.d.messages.filter((m: any) => c.now - m.sent < i.d.retention * DAY * 1000); if (keep.length < i.d.messages.length) c.patch(i.id, { messages: keep }) },
  }] },
  { key: 'sns', name: 'SNS', group: 'Application Integration', about: 'Publish once, deliver to many', prefix: 'sns', notBuilt: 'real delivery. Email, SMS and push messages are shown here and never sent.', kinds: [{
    key: 'topic', one: 'Topic', many: 'Topics', about: 'A publisher sends one message to the topic, and every subscriber gets a copy. Messages are not stored after delivery.',
    fields: [sel('type', 'Type', [['standard', 'Standard'], ['fifo', 'FIFO: ordered, only SQS subscribers, name ends in .fifo']])],
    create: (_c, v, name) => { const fifo = v.type === 'fifo'; need(fifo === name.endsWith('.fifo'), 'A FIFO topic name must end with .fifo, and a standard one must not.'); return { d: { fifo, subs: [], inbox: [] } } },
    facts: i => [['Type', i.d.fifo ? 'FIFO' : 'Standard'], ['Subscriptions', i.d.subs.length], ['Published', i.d.count ?? 0], ['ARN', arn('sns', i.name)]],
    tables: (i, s) => [['Subscriptions', i.d.subs.map((x: any) => ({ Protocol: x.protocol, Endpoint: x.target ? nameOf(s, x.target) : x.address, Status: x.confirmed ? 'Confirmed' : 'Pending confirmation', Filter: x.filter || 'All messages' })), 'No subscriptions.'], ['Email and SMS delivered', i.d.inbox]],
    acts: [
      { label: 'Create subscription', iam: 'Subscribe', fields: [sel('protocol', 'Protocol', [['sqs', 'Amazon SQS'], ['lambda', 'AWS Lambda'], ['firehose', 'Amazon Data Firehose'], ['email', 'Email'], ['sms', 'SMS'], ['https', 'HTTPS'], ['application', 'Mobile push']]), sel('target', 'Queue, function, Firehose stream or push platform', of('queue', 'function', 'firehose', 'push-app'), undefined, 'Not used'), t('address', 'Email, phone or URL'), area('filter', 'Filter policy (JSON)', '', 'Example: {"state":["placed"]}. It checks message attributes.')], run: (c, i, v) => {
        const wants: Record<string, string> = { sqs: 'queue', lambda: 'function', firehose: 'firehose', application: 'push-app' }, needs = wants[v.protocol]
        need(!i.d.fifo || v.protocol === 'sqs', 'A FIFO topic can deliver only to SQS queues.')
        if (needs) { const x = c.get(v.target, 'Choose the resource to deliver to.'); need(x.kind === needs, 'That resource does not match the protocol.') } else need(v.address, 'Enter an address.')
        if (v.filter) json(v.filter, 'Filter policy')
        c.patch(i.id, { subs: [...i.d.subs, { protocol: v.protocol, target: needs ? v.target : '', address: v.address, filter: v.filter, confirmed: !!needs || v.protocol === 'sms' }] })
      } },
      { label: 'Confirm subscriptions', when: i => i.d.subs.some((x: any) => !x.confirmed), run: (c, i) => { c.patch(i.id, { subs: i.d.subs.map((x: any) => ({ ...x, confirmed: true })) }); return 'You opened the link in the confirmation message.' } },
      { label: 'Remove all subscriptions', when: i => i.d.subs.length > 0, danger: 'Remove all subscriptions?', iam: 'Unsubscribe', run: (c, i) => c.patch(i.id, { subs: [] }) },
      { label: 'Publish message', iam: 'Publish', fields: [t('subject', 'Subject', 'Order update'), area('message', 'Message', '{"order": 7}'), area('attributes', 'Message attributes (JSON)', '{"state": "placed"}')], run: (c, i, v) => publish(c, i, v.subject, v.message, v.attributes ? json(v.attributes, 'Message attributes') : {}) },
    ],
    receive: (c, i, e) => { publish(c, i, e?.subject ?? e?.['detail-type'] ?? 'AWS notification', body(e), {}); return 'Published to ' + i.name },
  }, {
    key: 'push-app', one: 'Platform application', many: 'Mobile push', about: 'Sends notifications to phones through the service of the phone maker: Apple (APNs), Google (Firebase) or Amazon (ADM). Each device gives a token, and SNS makes an endpoint for it.', fields: [sel('platform', 'Platform', ['Apple iOS (APNs)', 'Google Firebase (FCM)', 'Amazon Device Messaging (ADM)'])], create: (_c, v) => ({ d: { platform: v.platform, devices: [], sent: [] } }), facts: i => [['Platform', i.d.platform], ['Devices', i.d.devices.length], ['ARN', arn('sns', 'app/' + i.name)]], tables: i => [['Devices', i.d.devices.map((x: any) => ({ User: x.user, Token: x.token, Enabled: x.on ? 'Yes' : 'No' })), 'No devices.'], ['Notifications on the phones', i.d.sent, 'Nothing yet.']],
    acts: [{ label: 'Register device', iam: 'CreatePlatformEndpoint', fields: [t('user', 'User', 'amy')], run: (c, i, v) => { need(v.user, 'Enter a user.'); c.patch(i.id, { devices: [...i.d.devices, { user: v.user, token: newId('tok').slice(4), on: true }].slice(-50) }) } }, { label: 'Send notification', iam: 'Publish', fields: [t('text', 'Text', 'Your order is on the way')], run: (c, i, v) => push(c, i, v.text) }, { label: 'App was removed from the newest device', iam: 'SetEndpointAttributes', when: i => i.d.devices.length > 0, run: (c, i) => { c.patch(i.id, { devices: i.d.devices.map((x: any, k: number) => (k === i.d.devices.length - 1 ? { ...x, on: false } : x)) }); return 'The platform reported an invalid token, so SNS disabled this endpoint.' } }],
    receive: (c, i, e) => push(c, i, e?.Message ?? body(e)),
  }] },
  { key: 'events', name: 'EventBridge', group: 'Application Integration', about: 'React to events and run schedules', prefix: 'events', kinds: [
    { key: 'rule', one: 'Rule', many: 'Rules', about: 'A rule matches events with a pattern, or runs on a schedule, and sends them to a target. Every API call in this account also arrives on the default bus as an aws.cloudtrail event.',
      fields: [sel('bus', 'Event bus', of('event-bus'), undefined, 'default'), sel('kind', 'Rule type', [['pattern', 'Event pattern'], ['schedule', 'Schedule']]), area('pattern', 'Event pattern', '{"source": ["aws.cloudtrail"], "detail": {"eventName": ["TerminateInstances"]}}'), t('rate', 'Schedule', 'rate(1 minute)', 'rate(1 minute), rate(2 hours) or cron(0 8 * * ? *).'), sel('target', 'Target', TARGETS), area('input', 'Constant input (JSON)', '', 'Optional. Replaces the event.')],
      create: (c, v) => {
        const plan = v.kind === 'schedule'; need(v.target, 'Choose a target. Create a function, queue or topic first.')
        if (plan) { need(!v.bus, 'Schedules run only on the default event bus.'); need(/^rate\(\d+ (minute|hour|day)s?\)$|^cron\((\S+ ){5}\S+\)$/.test(v.rate), 'Use rate(5 minutes) or a cron expression with six fields.') } else json(v.pattern, 'Event pattern')
        if (v.input) json(v.input, 'Constant input'); c.get(v.target)
        return { d: { bus: v.bus, pattern: plan ? '' : v.pattern, rate: plan ? v.rate : '', target: v.target, input: v.input, on: true, seen: c.s.events[0], next: plan ? c.now + every(v.rate) : 0 } }
      },
      facts: (i, s, now) => [['Trigger', i.d.rate || clip(i.d.pattern, 60)], ['Target', nameOf(s, i.d.target)], ['Runs', i.d.runs ?? 0], ['Bus', nameOf(s, i.d.bus) === '–' ? 'default' : nameOf(s, i.d.bus)], ['Enabled', i.d.on ? 'Yes' : 'No'], ['Next run', i.d.rate && i.d.on ? `in ${Math.max(0, Math.ceil((i.d.next - now) / 1000))} s` : '']],
      acts: [{ label: 'Enable or disable', iam: 'DisableRule', run: (c, i) => c.patch(i.id, { on: !i.d.on }) }, { label: 'Run now', when: i => !!i.d.rate, iam: 'PutEvents', run: (c, i) => { fire(c, i, { source: 'aws.scheduler', 'detail-type': 'Scheduled Event' }); return c.get(i.id).logs[0] } }],
      tick: (c, i) => {
        if (i.d.rate) { if (i.d.on && c.now >= i.d.next) { c.patch(i.id, { next: c.now + every(i.d.rate) }); fire(c, i, { source: 'aws.scheduler', 'detail-type': 'Scheduled Event', time: new Date(c.now).toISOString() }) } return }
        if (i.d.bus || c.s.events[0] === i.d.seen) return
        const end = c.s.events.indexOf(i.d.seen), fresh = c.s.events.slice(0, end < 0 ? 20 : end).reverse()
        c.patch(i.id, { seen: c.s.events[0] })
        for (const line of fresh) { const text = line.split(' · ')[1] ?? '', e = { source: 'aws.cloudtrail', 'detail-type': 'AWS API Call via CloudTrail', detail: { eventName: text.split(' ')[0], request: text } }; if (i.d.on && matchPattern(JSON.parse(i.d.pattern), e)) fire(c, c.get(i.id), e) }
      } },
    { key: 'event-bus', one: 'Event bus', many: 'Event buses', about: 'The default bus gets AWS events. Create a custom bus for your own applications. A resource policy can let other accounts send to it.', fields: [t('allow', 'Allow another account to send events', '', 'A 12-digit account ID, or empty.')],
      create: (_c, v) => { need(!v.allow || /^\d{12}$/.test(v.allow), 'An account ID has 12 digits.'); return { d: v } }, facts: i => [['Other account allowed', i.d.allow || 'None'], ['ARN', arn('events', 'event-bus/' + i.name)]],
      acts: [{ label: 'Send events', iam: 'PutEvents', fields: [t('source', 'Source', 'my.orders'), t('type', 'Detail type', 'OrderPlaced'), area('detail', 'Detail (JSON)', '{"total": 120}')], run: (c, i, v) => { const hit = putEvent(c, { source: v.source, 'detail-type': v.type, detail: json(v.detail, 'Detail') }, i.id); return hit.length ? 'Matched rules: ' + hit.join(', ') : 'The bus accepted the event, but no rule matched it.' } }],
      remove: (c, i) => need(!c.list('rule').some(r => r.d.bus === i.id), 'Delete the rules on this bus first.') },
    { key: 'event-archive', one: 'Archive', many: 'Archives', about: 'An archive keeps events so you can replay them later, for example after you fix a bug.', fields: [sel('bus', 'Event bus', of('event-bus'))], create: (c, v) => { c.get(v.bus, 'Create an event bus first.'); return { d: { bus: v.bus, events: [] } } }, facts: (i, s) => [['Bus', nameOf(s, i.d.bus)], ['Events kept', i.d.events.length]],
      acts: [{ label: 'Replay', iam: 'StartReplay', run: (c, i) => { const old = i.d.events; const hits = old.map((e: any) => putEvent(c, { ...e, 'replay-name': i.name }, i.d.bus).length); c.patch(i.id, { events: old }); return `${old.length} events replayed. Rules matched ${hits.reduce((a: number, b: number) => a + b, 0)} times.` } }] },
    { key: 'pipe', one: 'Pipe', many: 'Pipes', about: 'A pipe connects one source to one target without code: read, filter, enrich, send. A rule can have many targets, and a pipe keeps the order of the source.', fields: [sel('source', 'Source', of('queue', 'stream')), area('filter', 'Filter pattern', '{"total": [{"numeric": [">", 50]}]}', 'Optional. It checks the JSON of the message.'), sel('enrich', 'Enrichment', of('function'), undefined, 'None'), sel('target', 'Target', TARGETS)],
      create: (c, v) => { const src = c.get(v.source, 'Choose a source.'); need(v.target && v.target !== v.source, 'Choose a target that is not the source.'); if (v.filter) json(v.filter, 'Filter pattern'); return { ms: 2000, d: { ...v, on: true, seq: src.d.seq ?? 0, sent: 0, dropped: 0 } } }, facts: (i, s) => [['Source', nameOf(s, i.d.source)], ['Enrichment', nameOf(s, i.d.enrich)], ['Target', nameOf(s, i.d.target)], ['Sent', i.d.sent], ['Filtered out', i.d.dropped], ['Running', i.d.on ? 'Yes' : 'No']],
      acts: [{ label: 'Start or stop', iam: 'StopPipe', run: (c, i) => c.patch(i.id, { on: !i.d.on }) }],
      tick: (c, i) => {
        const src = c.find(i.d.source); if (!i.d.on || !src || c.now - (i.d.last ?? 0) < 1500) return
        const got: { id?: string; text: string }[] = src.kind === 'queue' ? (src.d.messages.length ? receive(c, src.id, 10).map((m: any) => ({ id: m.id, text: m.body })) : []) : src.d.records.filter((r: any) => r.seq > i.d.seq).slice(0, 10).map((r: any) => ({ text: r.data, seq: r.seq }))
        if (!got.length) return
        let sent = 0; const rule = i.d.filter ? JSON.parse(i.d.filter) : undefined
        for (const g of got) { let e: any = g.text; try { e = JSON.parse(g.text) } catch { /* Plain text. */ } if (rule && !matchPattern(rule, e)) continue; if (i.d.enrich) { const out = c.deliver(i.d.enrich, e); try { e = JSON.parse(out) } catch { e = out } } c.note(i.id, `Sent to ${nameOf(c.s, i.d.target)}: ${clip(c.deliver(i.d.target, e), 100)}`); sent++ }
        if (src.kind === 'queue') removeMessages(c, src.id, got.map(g => g.id!))
        c.patch(i.id, { last: c.now, sent: i.d.sent + sent, dropped: i.d.dropped + got.length - sent, seq: src.kind === 'queue' ? 0 : Math.max(i.d.seq, ...got.map((g: any) => g.seq)) })
      } },
    { key: 'api-destination', one: 'API destination', many: 'API destinations', about: 'Lets a rule or a pipe call any HTTP API, with a sign-in that EventBridge keeps in Secrets Manager and a limit on calls per second. No request leaves this page.', fields: [t('url', 'URL', 'https://api.example.com/orders'), sel('method', 'Method', ['POST', 'PUT', 'GET']), sel('auth', 'Sign-in', ['API key', 'Basic', 'OAuth client credentials']), n('rate', 'Calls per second', 10)], create: (_c, v) => { need(/^https:\/\/[^\s/]+/.test(v.url), 'Enter a URL that starts with https://.'); return { d: { ...v, rate: int(v.rate, 1, 300, 'Calls'), calls: [] } } }, facts: i => [['URL', i.d.url], ['Sign-in', i.d.auth], ['Rate', i.d.rate + ' per second']], tables: i => [['Calls (simulated)', i.d.calls, 'None yet.']],
      receive: (c, i, e) => { c.patch(i.id, { calls: [{ Time: time(c.now), Request: `${i.d.method} ${i.d.url}`, Body: clip(body(e), 120), Answer: '200 OK' }, ...i.d.calls].slice(0, 30) }); return '200 OK' } },
    { key: 'partner-source', one: 'Partner source', many: 'Partner event sources', about: 'Software companies can send events straight to a bus in your account, for example a new support ticket. You accept the source, and it gets its own event bus.', fields: [sel('from', 'Partner', ['Zendesk', 'Datadog', 'Auth0', 'Shopify'])], create: (_c, v) => ({ d: { from: v.from, bus: '', n: 0 } }), facts: (i, s) => [['Partner', i.d.from], ['Status', i.d.bus ? 'Active' : 'Pending: accept it'], ['Event bus', nameOf(s, i.d.bus)], ['Events', i.d.n]],
      acts: [{ label: 'Associate with event bus', iam: 'CreateEventBus', when: i => !i.d.bus, run: (c, i) => { const x = c.add('event-bus', `partner-${i.d.from.toLowerCase()}-${i.name}`.slice(0, 60), { allow: '' }); c.patch(i.id, { bus: x.id }); return `Created event bus ${x.name}. Create a rule on it to use the events.` } }, { label: 'Receive partner event', iam: 'PutPartnerEvents', when: i => !!i.d.bus, run: (c, i) => { need(c.find(i.d.bus), 'The event bus was deleted.'); c.patch(i.id, { n: i.d.n + 1 }); const kind = ({ Zendesk: 'Ticket Created', Datadog: 'Monitor Alert', Auth0: 'User Login', Shopify: 'Order Created' } as any)[i.d.from], hit = putEvent(c, { source: `aws.partner/${i.d.from.toLowerCase()}.com/${i.name}`, 'detail-type': kind, detail: { id: 100 + i.d.n } }, i.d.bus); return `${kind}. ${hit.length ? 'Matched rules: ' + hit.join(', ') : 'No rule on this bus matched.'}` } }] },
    { key: 'schema', one: 'Schema', many: 'Schema registry', about: 'The registry stores the structure of events, so you can generate code for them.', fields: [t('source', 'Event source', 'my.orders'), area('sample', 'Sample detail (JSON)', '{"total": 120, "customer": "amy"}')], create: (_c, v) => ({ d: { source: v.source, shape: json(v.sample, 'Sample'), seen: 0 } }), facts: i => [['Source', i.d.source], ['Events seen', i.d.seen], ['Version', 1]],
      acts: [{ label: 'Generate code', iam: 'GetCodeBindingSource', run: (_c, i) => `export interface ${i.name.replace(/\W/g, '')} {\n${Object.entries(i.d.shape).map(([k, v]) => `  ${k}: ${Array.isArray(v) ? 'unknown[]' : typeof v}`).join('\n')}\n}` }] },
  ] },
  { key: 'kinesis', name: 'Kinesis Data Streams', group: 'Analytics', about: 'Collect real-time streaming data', prefix: 'kinesis', kinds: [{
    key: 'stream', one: 'Data stream', many: 'Data streams', about: 'Records stay in the stream for 1 to 365 days, so consumers can read them again. Records with the same partition key keep their order because they go to the same shard.',
    fields: [sel('mode', 'Capacity mode', [['provisioned', 'Provisioned: you choose the shards'], ['on-demand', 'On-demand: scales with the last 30 days']]), n('shards', 'Shards', 2, 'Each shard takes 1 MB/s or 1,000 records/s in and gives 2 MB/s out.'), n('retention', 'Retention (days)', 1, '1 to 365.')],
    create: (_c, v) => { const k = v.mode === 'on-demand' ? 4 : int(v.shards, 1, 20, 'Shards'); return { ms: 3000, d: { mode: v.mode, retention: int(v.retention, 1, 365, 'Retention'), records: [], next: k, shards: Array.from({ length: k }, (_, x) => ({ id: 'shard-' + x, from: x / k, to: (x + 1) / k })) } } },
    facts: i => [['Mode', i.d.mode], ['Shards', i.d.shards.length], ['Records', i.d.records.length], ['Write capacity', `${i.d.shards.length} MB/s or ${i.d.shards.length * 1000} records/s`], ['Read capacity', i.d.shards.length * 2 + ' MB/s'], ['Retention', i.d.retention + ' days']],
    tables: i => [['Shards', i.d.shards.map((x: any) => ({ Shard: x.id, 'Hash range': `${x.from.toFixed(3)} to ${x.to.toFixed(3)}`, Records: i.d.records.filter((r: any) => r.shard === x.id).length }))]],
    acts: [
      { label: 'Put records', fields: [t('key', 'Partition key', 'truck-1', 'Use * to give every record its own key.'), t('data', 'Data', '{"speed": 62}'), n('count', 'Records in one second', 1)], run: (c, i, v) => {
        const count = int(v.count, 1, 100000, 'Records'), load: Record<string, number> = {}; need(v.key, 'Enter a partition key.')
        for (let x = 0; x < Math.min(count, 200); x++) { const shard = shardOf(v.key === '*' ? 'k' + x : v.key, i.d.shards).id; load[shard] = (load[shard] ?? 0) + 1 }
        const factor = count / Math.min(count, 200); let lost = 0
        const rows = Object.entries(load).map(([Shard, k]) => { const sent = Math.round(k * factor), ok = Math.min(1000, sent); lost += sent - ok; return { Shard, Sent: sent, Accepted: ok, Throttled: sent - ok } })
        for (let x = 0; x < Math.min(count, 50); x++) putRecord(c, i.id, v.key === '*' ? 'k' + x : v.key, v.data)
        if (lost) c.note(i.id, `ProvisionedThroughputExceededException for ${lost} records. Use a better partition key, retry with backoff, or add shards.`)
        return rows
      } },
      { label: 'Get records', fields: [sel('shard', 'Shard', (_s, i) => (i?.d.shards ?? []).map((x: any) => [x.id, x.id])), sel('from', 'Start at', [['TRIM_HORIZON', 'Oldest record'], ['LATEST', 'Last 10 seconds']])], run: (c, i, v) => i.d.records.filter((r: any) => r.shard === v.shard && (v.from !== 'LATEST' || c.now - r.t < 10000)).slice(0, 50).map((r: any) => ({ Sequence: r.seq, Key: r.key, Data: clip(r.data, 80), Time: time(r.t) })) },
      { label: 'Compare consumer types', iam: 'RegisterStreamConsumer', fields: [n('consumers', 'Consumer applications', 4)], run: (_c, i, v) => { const k = int(v.consumers, 1, 20, 'Consumers'), s = i.d.shards.length; return [{ Type: 'Shared (classic) fan-out, pull with GetRecords', 'Speed for each consumer': `${((2 * s) / k).toFixed(2)} MB/s, because ${k} share 2 MB/s per shard`, Delay: `about ${200 * k} ms`, Cost: 'Lower' }, { Type: 'Enhanced fan-out, push with SubscribeToShard', 'Speed for each consumer': `${2 * s} MB/s each`, Delay: 'about 70 ms', Cost: 'Higher' }] } },
      { label: 'Split shard', fields: [sel('shard', 'Hot shard', (_s, i) => (i?.d.shards ?? []).map((x: any) => [x.id, x.id]))], when: i => i.d.mode === 'provisioned', run: (c, i, v) => c.patch(i.id, { next: i.d.next + 2, shards: i.d.shards.flatMap((x: any) => (x.id === v.shard ? [{ id: 'shard-' + i.d.next, from: x.from, to: (x.from + x.to) / 2 }, { id: 'shard-' + (i.d.next + 1), from: (x.from + x.to) / 2, to: x.to }] : [x])) }) },
      { label: 'Merge first two shards', iam: 'MergeShards', when: i => i.d.mode === 'provisioned' && i.d.shards.length > 1, run: (c, i) => { const [a, b, ...rest] = i.d.shards; c.patch(i.id, { next: i.d.next + 1, shards: [{ id: 'shard-' + i.d.next, from: a.from, to: b.to }, ...rest] }) } },
    ],
    receive: (c, i, e) => 'Record in ' + putRecord(c, i.id, e?.key ?? newId('k'), body(e)),
  }, {
    key: 'kinesis-agent', one: 'Agent', many: 'Kinesis Agent', about: 'A program on your Linux servers that watches log files and sends each new line to a stream or to Firehose. Write to the file in EC2 > Connect and see the records arrive.', fields: [sel('instance', 'Instance', instances), t('file', 'File to watch', '/tmp/app.log'), sel('to', 'Send to', of('stream', 'firehose'))], create: (c, v) => { const x = c.s.instances.find(y => y.id === v.instance); need(x, 'Choose an instance.'); need(x!.role, 'The instance has no IAM role, so the agent cannot send data. Attach a role first.'); need(v.file.startsWith('/'), 'Enter a full path.'); c.get(v.to, 'Create a data stream or Firehose stream first.'); return { d: { ...v, seen: 0 } } }, facts: (i, s) => [['Instance', nameOf(s, i.d.instance)], ['File', i.d.file], ['Destination', nameOf(s, i.d.to)], ['Lines sent', i.d.seen], ['Try it', `echo "GET /home" >> ${i.d.file}`]],
    tick: (c, i) => { const x = c.s.instances.find(y => y.id === i.d.instance), text = x?.state === 'running' && x.guest?.files[i.d.file]; if (!text || !c.find(i.d.to)) return; const all = text.split('\n').filter(Boolean); if (all.length < i.d.seen) return c.patch(i.id, { seen: 0 }); if (all.length === i.d.seen) return; for (const l of all.slice(i.d.seen, i.d.seen + 50)) c.deliver(i.d.to, { key: x!.id, host: x!.name, line: l }); c.patch(i.id, { seen: Math.min(all.length, i.d.seen + 50) }) },
  }] },
  { key: 'firehose', name: 'Data Firehose', group: 'Analytics', about: 'Load streaming data into S3 and others', prefix: 'firehose', kinds: [{
    key: 'firehose', one: 'Firehose stream', many: 'Firehose streams', about: 'Firehose collects records, can transform them with Lambda, and writes them in batches. It is near real time, fully managed, and keeps no data to replay.',
    fields: [sel('source', 'Source', of('stream'), undefined, 'Direct PUT'), sel('dest', 'Destination', [['s3', 'Amazon S3'], ['redshift', 'Amazon Redshift (through S3)'], ['opensearch', 'Amazon OpenSearch'], ['splunk', 'Splunk, Datadog or an HTTP endpoint']]), sel('bucket', 'S3 bucket', buckets, 'The destination, or the backup bucket.'), sel('fn', 'Transform with Lambda', of('function'), undefined, 'No transformation'), n('seconds', 'Buffer interval (seconds)', 10), sel('format', 'Convert format', ['JSON', 'Parquet', 'ORC'])],
    create: (c, v) => { need(v.bucket, 'Choose a bucket. Create one in S3 first.'); return { d: { ...v, seconds: int(v.seconds, 0, 900, 'Buffer interval'), buffer: [], read: v.source ? c.get(v.source).d.seq ?? 0 : 0, files: 0 } } },
    facts: (i, s) => [['Source', i.d.source ? nameOf(s, i.d.source) : 'Direct PUT'], ['Destination', `${i.d.dest} · ${i.d.bucket}`], ['Waiting in buffer', i.d.buffer.length], ['Batches delivered', i.d.files], ['Buffer interval', i.d.seconds + ' s'], ['Format', i.d.format]],
    acts: [{ label: 'Put record', when: i => !i.d.source, fields: [t('data', 'Data', '{"click": "/home"}'), n('count', 'Copies', 5)], run: (c, i, v) => c.patch(i.id, { buffer: [...i.d.buffer, ...Array.from({ length: int(v.count, 1, 200, 'Copies') }, () => v.data)], since: i.d.since ?? c.now }) }],
    receive: (c, i, e) => { c.patch(i.id, { buffer: [...i.d.buffer, body(e)].slice(-500), since: i.d.since ?? c.now }); return 'Buffered' },
    tick: (c, i) => {
      const src = i.d.source && c.find(i.d.source)
      if (src && (src.d.seq ?? 0) > i.d.read) c.patch(i.id, { read: src.d.seq, buffer: [...i.d.buffer, ...src.d.records.filter((r: any) => r.seq > i.d.read).map((r: any) => r.data)], since: i.d.since ?? c.now })
      const d = c.get(i.id).d
      if (!d.buffer.length || c.now - d.since < d.seconds * 1000) return
      const how = d.fn ? ' · transformed by ' + nameOf(c.s, d.fn) + ': ' + clip(c.deliver(d.fn, { records: d.buffer.length }), 60) : '', key = `${d.dest}/${new Date(c.now).toISOString().slice(0, 13).replace(/[-T]/g, '/')}/${i.name}-${c.now}.${d.format.toLowerCase()}`
      c.patch(i.id, { buffer: [], since: undefined, files: d.files + 1 })
      c.core((s, now) => putObject(s, d.bucket, key, d.buffer.join('\n'), now)); c.note(i.id, `Wrote ${d.buffer.length} records to s3://${d.bucket}/${key}${how}`)
    },
  }] },
  { key: 'mq', name: 'Amazon MQ', group: 'Application Integration', about: 'Managed RabbitMQ and ActiveMQ', prefix: 'mq', kinds: [{
    key: 'broker', one: 'Broker', many: 'Brokers', about: 'Use Amazon MQ to move an application that speaks open protocols (MQTT, AMQP, STOMP, OpenWire) without a rewrite. It runs on servers and scales less than SQS and SNS.',
    fields: [sel('engine', 'Engine', ['RabbitMQ', 'ActiveMQ']), sel('mode', 'Deployment', [['single', 'Single instance'], ['multi-az', 'Active/standby in two zones, with shared EFS storage']])], create: (_c, v) => ({ ms: 6000, d: { ...v, active: 'ap-south-1a', queues: {} } }),
    facts: i => [['Engine', i.d.engine], ['Deployment', i.d.mode], ['Active zone', i.d.active], ['Endpoint', `amqps://${i.id}.mq.ap-south-1.amazonaws.com:5671`]], tables: i => [['Queues', Object.entries(i.d.queues).map(([Queue, m]: any) => ({ Queue, Messages: m.length, Next: m[0] ?? '–' }))]],
    acts: [
      { label: 'Send', fields: [t('queue', 'Queue', 'orders'), t('body', 'Message', 'hello')], run: (c, i, v) => { need(v.queue, 'Enter a queue.'); c.patch(i.id, { queues: { ...i.d.queues, [v.queue]: [...(i.d.queues[v.queue] ?? []), v.body] } }) } },
      { label: 'Receive', fields: [t('queue', 'Queue', 'orders')], run: (c, i, v) => { const [first, ...rest] = i.d.queues[v.queue] ?? []; if (!first) return 'The queue is empty.'; c.patch(i.id, { queues: { ...i.d.queues, [v.queue]: rest } }); return first } },
      { label: 'Simulate zone failure', iam: 'RebootBroker', run: (c, i) => { if (i.d.mode === 'single') { c.patch(i.id, { queues: {} }); return 'The only broker failed. Clients cannot connect until AWS replaces it, and its messages are lost in this example.' } const active = i.d.active.endsWith('a') ? 'ap-south-1b' : 'ap-south-1a'; c.patch(i.id, { active }); return `The standby in ${active} took over. Messages are safe because both brokers share EFS storage.` } },
    ],
  }] },
  { key: 'ses', name: 'SES', group: 'Business Applications', about: 'Send and receive email at scale', prefix: 'ses', notBuilt: 'real email. Nothing leaves this page.', kinds: [{
    key: 'identity', one: 'Identity', many: 'Verified identities', about: 'Verify a domain or address before you send from it. New accounts start in a sandbox and can send only to verified addresses.', seed: 'hello@example.com',
    create: (_c, _v, name) => { need(/^([^@\s]+@)?[\w-]+(\.[\w-]+)+$/.test(name), 'Enter a domain or an email address.'); return { d: { verified: false, sandbox: true, mails: [] } } }, facts: i => [['Verified', i.d.verified ? 'Yes' : 'No'], ['Sandbox', i.d.sandbox ? 'Yes' : 'No'], ['Emails', i.d.mails.length], ['DKIM and SPF', i.d.verified ? 'Set up' : 'Waiting for DNS records']], tables: i => [['Sent email', i.d.mails]],
    acts: [
      { label: 'Verify', iam: 'VerifyEmailIdentity', when: i => !i.d.verified, run: (c, i) => { c.patch(i.id, { verified: true }); return i.name.includes('@') ? 'You opened the link in the verification email.' : 'The DNS records for DKIM were found.' } },
      { label: 'Request production access', iam: 'PutAccountDetails', when: i => i.d.sandbox, run: (c, i) => c.patch(i.id, { sandbox: false }) },
      { label: 'Send email', fields: [t('to', 'To', 'amy@example.com'), t('subject', 'Subject', 'Welcome'), area('body', 'Body', 'Thanks for signing up.')], run: (c, i, v) => sendMail(c, i, v.to, v.subject, v.body) },
    ],
    receive: (c, i, e) => sendMail(c, i, e?.to ?? e?.email ?? 'amy@example.com', 'Automatic email', body(e)),
  }] },
  { key: 'ses-more', name: 'SES receiving and addresses', group: 'Business Applications', about: 'Incoming email and your own sending addresses', prefix: 'ses', kinds: [{
    key: 'receipt-rule', one: 'Receipt rule', many: 'Email receiving', about: 'SES can receive email for a domain. Point the MX record to SES, then a rule keeps the message in S3, calls Lambda, tells SNS or rejects it.', fields: [t('recipient', 'Recipient', 'support@example.com', 'An address, or a domain for every address in it.'), sel('bucket', 'Save to S3 bucket', buckets, undefined, 'No'), sel('then', 'Then send to', of('function', 'topic', 'queue'), undefined, 'Nothing'), chk('scan', 'Reject spam and viruses', true)], create: (_c, v) => { need(v.recipient, 'Enter a recipient.'); need(v.bucket || v.then, 'Choose at least one action.'); return { d: { ...v, got: [] } } }, facts: (i, s) => [['Recipient', i.d.recipient], ['Bucket', i.d.bucket], ['Then', nameOf(s, i.d.then)], ['Spam scan', i.d.scan ? 'On' : 'Off'], ['MX record', '10 inbound-smtp.ap-south-1.amazonaws.com']], tables: i => [['Received', i.d.got, 'No email yet.']],
    acts: [{ label: 'Receive email', iam: 'DescribeReceiptRule', fields: [t('from', 'From', 'ben@example.com'), t('to', 'To', 'support@example.com'), t('subject', 'Subject', 'Where is my order?'), area('text', 'Text', 'Order 42 did not arrive.')], run: (c, i, v) => {
      const hit = v.to === i.d.recipient || v.to.endsWith('@' + i.d.recipient); if (!hit) return '550 5.1.1 Mailbox does not exist. No receipt rule matches this address.'
      if (i.d.scan && /viagra|lottery|winner|free money/i.test(v.subject + v.text)) return 'The spam scan rejected this message.'
      const out: string[] = []; if (i.d.bucket) { const key = `inbox/${c.now}.eml`; c.core((s, now) => putObject(s, i.d.bucket, key, `From: ${v.from}\nTo: ${v.to}\nSubject: ${v.subject}\n\n${v.text}`, now)); out.push(`Saved to s3://${i.d.bucket}/${key}`) }
      if (i.d.then) out.push(`${nameOf(c.s, i.d.then)}: ${clip(c.deliver(i.d.then, { from: v.from, to: v.to, subject: v.subject, text: v.text }), 100)}`)
      c.patch(i.id, { got: [{ Time: time(c.now), From: v.from, Subject: v.subject }, ...i.d.got].slice(0, 30) }); return out.join('\n') } }],
  }, {
    key: 'ip-pool', one: 'Dedicated IP pool', many: 'Dedicated IP addresses', about: 'With shared addresses, other customers also affect your sender reputation. With dedicated addresses only your own email counts, but a new address must warm up slowly.', fields: [n('ips', 'Addresses', 2), sel('mode', 'Type', ['Managed: SES warms them up', 'Standard: you control them'])], create: (_c, v) => ({ d: { ips: int(v.ips, 1, 50, 'Addresses'), mode: v.mode, day: 1, reputation: 100 } }), facts: i => [['Addresses', i.d.ips], ['Type', i.d.mode], ['Warm-up day', `${i.d.day} of 45`], ['Safe emails per day', Math.min(50000, 50 * 2 ** Math.min(i.d.day - 1, 10)) * i.d.ips], ['Reputation', i.d.reputation + '%']],
    acts: [{ label: 'Wait days', iam: 'PutDedicatedIpWarmupAttributes', fields: [n('days', 'Days', 7)], run: (c, i, v) => c.patch(i.id, { day: Math.min(45, i.d.day + int(v.days, 1, 45, 'Days')) }) }, { label: 'Send emails today', iam: 'SendBulkEmail', fields: [n('count', 'Emails', 1000)], run: (c, i, v) => { const k = int(v.count, 1, 1e7, 'Emails'), safe = Math.min(50000, 50 * 2 ** Math.min(i.d.day - 1, 10)) * i.d.ips; if (k <= safe) return `All ${k} emails were accepted by the inboxes.`; c.patch(i.id, { reputation: Math.max(0, i.d.reputation - 20) }); return `Too many for warm-up day ${i.d.day}. Inbox providers put about ${k - safe} emails in spam, and the reputation fell.` } }],
  }] },
  { key: 'pinpoint', name: 'Pinpoint', group: 'Business Applications', about: 'Marketing messages in two directions', prefix: 'mobiletargeting', notBuilt: 'real messages. AWS ended support for Pinpoint on 30 October 2026, but the course still covers it.', kinds: [{
    key: 'campaign', one: 'Campaign', many: 'Campaigns', about: 'Pinpoint manages templates, schedules and target groups for campaigns by email, SMS, push and voice. With SNS or SES, your own application does that work.',
    fields: [sel('channel', 'Channel', ['Email', 'SMS', 'Push', 'Voice', 'In-app']), t('segment', 'Segment', 'Customers in India'), n('size', 'People in the segment', 1000), t('message', 'Message', 'Hello {{name}}, 10% off today')], create: (_c, v) => ({ d: { ...v, size: int(v.size, 1, 1e8, 'People') } }), facts: i => [['Channel', i.d.channel], ['Segment', i.d.segment], ['People', i.d.size], ['Message', i.d.message]],
    acts: [{ label: 'Receive a reply', iam: 'SendMessages', when: i => i.d.channel === 'SMS', fields: [t('text', 'The customer writes', 'STOP'), sel('to', 'Send replies to', of('topic', 'function'), 'Two-way SMS needs a topic.', 'Only show')], run: (c, i, v) => { if (/^(stop|unsubscribe)$/i.test(v.text.trim())) { c.patch(i.id, { size: Math.max(0, i.d.size - 1), out: (i.d.out ?? 0) + 1 }); return 'The customer is opted out and gets no more messages.' } return v.to ? c.deliver(v.to, { channel: 'SMS', text: v.text }) : 'Reply received: ' + v.text } }, { label: 'Run journey', iam: 'CreateJourney', fields: [n('wait', 'Days between steps', 2)], run: (_c, i, v) => { const a = i.d.size, open = Math.round(a * 0.31), buy = Math.round(open * 0.12); return [{ Step: '1. Send the first message', People: a }, { Step: `2. Wait ${v.wait} days, then check who opened it`, People: open }, { Step: '3. Opened: send an offer', People: open }, { Step: '4. Not opened: send a reminder by another channel', People: a - open }, { Step: '5. Bought something: leave the journey', People: buy }] } }, { label: 'Send campaign', iam: 'CreateCampaign', run: (_c, i) => { const ok = Math.round(i.d.size * (0.93 + chance(i.name) * 0.05)); return [{ Event: 'Sent', People: i.d.size }, { Event: 'Delivered', People: ok }, { Event: 'Opened', People: Math.round(ok * 0.31) }, { Event: 'Clicked', People: Math.round(ok * 0.06) }] } }],
  }] },
  { key: 'appflow', name: 'AppFlow', group: 'Application Integration', about: 'Move data between SaaS apps and AWS', prefix: 'appflow', kinds: [{
    key: 'flow', one: 'Flow', many: 'Flows', about: 'AppFlow copies data from apps such as Salesforce to S3 or Redshift without code. Data is encrypted and can stay off the public internet with PrivateLink.',
    fields: [sel('source', 'Source', ['Salesforce', 'SAP', 'Zendesk', 'Slack', 'ServiceNow']), sel('bucket', 'Destination bucket', buckets), sel('trigger', 'Trigger', ['On demand', 'On schedule', 'On event']), t('filter', 'Filter', 'country = India'), t('mask', 'Field to mask', 'email')], create: (_c, v) => { need(v.bucket, 'Choose a bucket. Create one in S3 first.'); return { d: v } }, facts: i => [['Source', i.d.source], ['Destination', i.d.bucket], ['Trigger', i.d.trigger], ['Filter', i.d.filter], ['Masked field', i.d.mask]],
    acts: [{ label: 'Run flow', iam: 'StartFlow', run: (c, i) => { const key = `appflow/${i.name}/${c.now}.json`; c.core((s, now) => putObject(s, i.d.bucket, key, JSON.stringify([{ id: 1, name: 'Amy', country: 'India', [i.d.mask || 'email']: '*****' }]), now)); return `Wrote s3://${i.d.bucket}/${key}` } }],
  }] },
]
function sendMail(c: Ctx, i: Item, to: string, subject: string, text: string) {
  need(i.d.verified, 'MessageRejected: the sender identity is not verified.')
  need(!i.d.sandbox || c.list('identity').some(x => x.d.verified && (x.name === to || to.endsWith('@' + x.name))), `MessageRejected: ${to} is not verified, and this account is in the SES sandbox.`)
  c.patch(i.id, { mails: [{ Time: time(c.now), To: to, Subject: subject, Body: clip(text, 80) }, ...i.d.mails].slice(0, 30) })
  return 'Email to ' + to + ' accepted (simulated).'
}
const push = (c: Ctx, i: Item, text: string) => { const to = i.d.devices.filter((x: any) => x.on); c.patch(i.id, { sent: [...to.map((x: any) => ({ Time: time(c.now), Phone: x.user, Notification: clip(text, 100) })), ...i.d.sent].slice(0, 30) }); return `Sent to ${to.length} devices${i.d.devices.length > to.length ? `. ${i.d.devices.length - to.length} endpoints are disabled` : ''}.` }
export function publish(c: Ctx, i: Item, subject: string, message: string, attributes: any): string {
  const out: string[] = []
  const wrap = Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, v]))
  for (const x of i.d.subs) {
    const who = x.target ? nameOf(c.s, x.target) : x.address
    if (!x.confirmed) out.push(`${who}: skipped, not confirmed`)
    else if (x.filter && !matchPattern(JSON.parse(x.filter), wrap)) out.push(`${who}: filtered out`)
    else if (x.target) out.push(`${who}: ${clip(c.deliver(x.target, { via: 'SNS', Type: 'Notification', Subject: subject, Message: message, MessageAttributes: attributes }), 90)}`)
    else { c.patch(i.id, { inbox: [{ Time: time(c.now), To: who, Subject: subject, Message: clip(message, 80) }, ...c.get(i.id).d.inbox].slice(0, 30) }); out.push(who + ': delivered (simulated)') }
  }
  c.patch(i.id, { count: (i.d.count ?? 0) + 1 }); metric(c, 'SNS', i.name + '/NumberOfMessagesPublished', 1); c.note(i.id, `Published "${subject}" to ${out.length} subscriptions`)
  return out.length ? out.join('\n') : 'Published, but the topic has no subscriptions, so the message is gone.'
}
/** Milliseconds between runs. A cron rule runs once a minute here so you can see it work. */
const every = (rate: string) => { const m = /^rate\((\d+) (minute|hour|day)/.exec(rate); return m ? Number(m[1]) * RATE[m[2]] * 1000 : 60000 }
